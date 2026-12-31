import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  collectAutoApplyApprovalHolds, collectUnauthorizedGovernanceEdits, findProjectSpecPath, inspectChangedGovernance,
  isGovernanceSensitivePath, isHardApprovalGovernancePath, isRuleOrSpecDocPath, isSpecDocPath,
} from "../../src/core/doc-governance.ts";
import { auditProjectKnowledge, formatKnowledgeAuditReport } from "../../src/core/knowledge-audit.ts";
import { buildProjectOrientation } from "../../src/core/orientation.ts";
import { DEFAULT_SETTINGS, getRigorPolicy, listHostModels, loadRailsSettings, modelSupportsImage, resolveModelSpec } from "../../src/core/settings.ts";
import { buildBlindReviewGoal } from "../../src/runner/blind-review.ts";

describe("core/settings, governance & knowledge-audit", () => {
  test("model discovery snapshots the host once and preserves its precedence over registry fallback", () => {
    let calls = 0;
    const first = { provider: "p", id: "model", input: ["image"] };
    const other = { provider: "q", id: "model" };
    const models = { list() { calls++; return [first]; } };
    const modelRegistry = { getAvailable: () => [], getAll: () => [{ provider: "p", id: "model" }, other] };
    expect(listHostModels({ models, modelRegistry })).toEqual([first, other]);
    expect(calls).toBe(1);
    expect(listHostModels({ models, modelRegistry: { getAvailable() { throw new Error("unavailable"); } } })).toEqual([first]);
  });

  test("document audit checks roots and living docs first, then two breadth-first link levels from roots", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-audit-order-"));
    try {
      mkdirSync(path.join(dir, "docs"));
      mkdirSync(path.join(dir, "chapters"));
      const documents = {
        "AGENTS.md": "[first](chapters/one.md) [living](docs/a.md)",
        "README.md": "[second](chapters/other.md) [again](chapters/one.md#top)",
        "docs/a.md": "[not followed](../chapters/extra.md)",
        "chapters/one.md": "[nested](two.md)",
        "chapters/other.md": "[same](two.md) [back](../README.md)",
        "chapters/two.md": "[too deep](three.md)",
        "chapters/three.md": "",
        "chapters/extra.md": "",
      };
      for (const [rel, links] of Object.entries(documents)) {
        writeFileSync(path.join(dir, rel), `${links}\n[missing](broken.md)`);
      }
      const report = auditProjectKnowledge(dir, { maxDocLines: 1 });
      expect(report.checkedDocs).toBe(6);
      expect(report.findings.map(f => [f.code, f.path])).toEqual([
        ["broken_doc_link", "AGENTS.md"],
        ["broken_doc_link", "README.md"],
        ["doc_oversized", "docs/a.md"],
        ["broken_doc_link", "docs/a.md"],
        ["broken_doc_link", "chapters/one.md"],
        ["broken_doc_link", "chapters/other.md"],
        ["broken_doc_link", "chapters/two.md"],
      ]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the shared broken-link limit does not stop document discovery and the document cap does not stop link checks", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-audit-limits-"));
    try {
      mkdirSync(path.join(dir, "chapters"));
      const skill = path.join(dir, ".omp", "skills", "demo");
      mkdirSync(skill, { recursive: true });
      writeFileSync(path.join(skill, "SKILL.md"), "---\nname: demo\ndescription: Demo\n---\n[bad](missing.md)");
      const valid = Array.from({ length: 65 }, (_, i) => {
        writeFileSync(path.join(dir, "chapters", `${i}.md`), "");
        return `[chapter](chapters/${i}.md)`;
      });
      const broken = Array.from({ length: 45 }, (_, i) => `[broken](missing-${i}.md)`);
      for (const links of [[...valid, ...broken], [...broken, ...valid]]) {
        writeFileSync(path.join(dir, "README.md"), links.join("\n"));
        const report = auditProjectKnowledge(dir);
        const errors = report.findings.filter(f => f.code === "broken_doc_link");
        expect(report.checkedDocs).toBe(60);
        expect(report.checkedSkills).toBe(1);
        expect(errors).toHaveLength(40);
        expect(errors[39]?.message).toContain("missing-39.md");
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("frontmatter parsing keeps quoted fields, YAML blocks, matching scores and distinct broken links", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-audit-definitions-"));
    try {
      const skill = path.join(dir, ".omp", "skills", "example");
      const agents = path.join(dir, ".omp", "agents");
      mkdirSync(skill, { recursive: true });
      mkdirSync(agents, { recursive: true });
      writeFileSync(path.join(skill, "SKILL.md"), "\uFEFF---\r\nName: 'deck' # note\r\nDescription: >-\r\n  sample item\r\n  reports here\r\n---\r\n[a](a%20b.md?q#x) [b](a%20b.md#y)");
      writeFileSync(path.join(agents, "bad.md"), "---\nname: broken\ndescription: [unclosed\n---\n");
      writeFileSync(path.join(agents, "ok.md"), "---\nname: reviewer\ndescription: 'Reviews: code # syntax'\n---\n");
      const report = auditProjectKnowledge(dir, { compareSkills: [{ name: "example", description: "sample item reports here" }] });
      expect(report.checkedAgents).toBe(2);
      expect(report.checkedSkills).toBe(1);
      expect(report.findings.filter(f => f.code.endsWith("_missing_frontmatter")).map(f => f.path)).toEqual([".omp/agents/bad.md"]);
      expect(report.findings.filter(f => f.code === "broken_doc_link")).toHaveLength(1);
      expect(report.findings.find(f => f.code === "duplicate_skill_overlap")?.message).toContain("67% token overlap");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("resolves extensionless markdown links (VitePress/Docusaurus style) while still flagging missing targets", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-audit-extless-"));
    try {
      mkdirSync(path.join(dir, "docs", "guide"), { recursive: true });
      mkdirSync(path.join(dir, "docs", "api"), { recursive: true });
      writeFileSync(path.join(dir, "docs", "guide", "intro.md"), "# Intro\n");
      writeFileSync(path.join(dir, "docs", "api", "index.md"), "# API\n");
      writeFileSync(path.join(dir, "README.md"), "# Docs\n[Intro](./docs/guide/intro#setup)\n[API](docs/api)\n[Ghost](docs/guide/nonexistent)\n");
      const report = auditProjectKnowledge(dir);
      const broken = report.findings.filter((f) => f.code === "broken_doc_link");
      expect(broken).toHaveLength(1);
      expect(broken[0]?.message).toContain("docs/guide/nonexistent");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("defaults to assist mode + balanced rigor, respects trust boundary & mtime-invalidated settings cache", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-set-"));
    try {
      const lockFile = path.join(dir, "lock.json");
      writeFileSync(lockFile, JSON.stringify({
        settings: { "omp-rails": { mode: "strict_coordinator", rigor: "strict", maxCostUsd: 2.5 } },
      }));
      mkdirSync(path.join(dir, ".omp"), { recursive: true });
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { mode: "off", workerModel: "@smol" } },
      }));

      const defaults = loadRailsSettings({ cwd: dir, pluginLockPath: path.join(dir, "missing.json"), isProjectTrusted: false });
      expect(defaults).toEqual(DEFAULT_SETTINGS);
      expect(defaults.mode).toBe("rails");

      const legacyLock = path.join(dir, "legacy-lock.json");
      writeFileSync(legacyLock, JSON.stringify({ settings: { "omp-rails": { mode: "assist" } } }));
      expect(loadRailsSettings({ cwd: dir, pluginLockPath: legacyLock, isProjectTrusted: false }).mode).toBe("rails");
      const nativeLock = path.join(dir, "native-lock.json");
      writeFileSync(nativeLock, JSON.stringify({ settings: { "omp-rails": { mode: "native_prompt" } } }));
      expect(loadRailsSettings({ cwd: dir, pluginLockPath: nativeLock, isProjectTrusted: false }).mode).toBe("native_prompt");

      const untrusted = loadRailsSettings({ cwd: dir, pluginLockPath: lockFile, isProjectTrusted: false });
      expect(untrusted.mode).toBe("strict_coordinator");
      expect("maxCostUsd" in untrusted).toBe(false);
      expect(untrusted.workerModel).toBe("");

      const trusted = loadRailsSettings({ cwd: dir, pluginLockPath: lockFile, isProjectTrusted: true });
      expect(trusted.mode).toBe("off");
      expect(trusted.workerModel).toBe("@smol");
      expect(getRigorPolicy(trusted.rigor).blindReviewMode).toBe("always");

      const resolved = resolveModelSpec("openai/gpt-5:high", {
        model: { provider: "fallback", id: "default" },
        modelRegistry: { getAvailable: () => [{ provider: "openai", id: "gpt-5" }] },
      });
      expect((resolved.model as { id: string }).id).toBe("gpt-5");
      expect(resolved.thinking).toBe("high");

      // "inherit" normalizes to empty string and @role inherits configured thinking suffix from OMP settings:
      writeFileSync(lockFile, JSON.stringify({ settings: { "omp-rails": { brainModel: "inherit", workerModel: "@task" } } }));
      const withInherit = loadRailsSettings({ cwd: dir, pluginLockPath: lockFile, isProjectTrusted: false });
      expect(withInherit.brainModel).toBe("");
      expect(withInherit.workerModel).toBe("@task");
      const roleResolved = resolveModelSpec(
        "@slow",
        { model: { id: "fallback" }, models: { resolve: (s: string) => (s === "@slow" ? { provider: "openai", id: "astra" } : null) } },
        { getModelRole: (r: string) => (r === "slow" ? "openai/astra:max" : undefined) },
      );
      expect((roleResolved.model as { id: string }).id).toBe("astra");
      expect(roleResolved.thinking).toBe("max");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("flags AGENTS.md, .omp/agents, .omp/skills and detects doc drift", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-gov-"));
    try {
      writeFileSync(path.join(dir, "README.md"), "# Demo\n");
      expect(isGovernanceSensitivePath("AGENTS.md")).toBe(true);
      expect(isGovernanceSensitivePath("nested/CLAUDE.md")).toBe(true);
      expect(isGovernanceSensitivePath(".omp/agents/auditor.md")).toBe(true);
      expect(isGovernanceSensitivePath(".omp/skills/foo/SKILL.md")).toBe(true);
      expect(isGovernanceSensitivePath(".omp/model-instructions/claude.md")).toBe(true);
      expect(isGovernanceSensitivePath("packages/app/.omp/agents/custom.md")).toBe(true);
      expect(isGovernanceSensitivePath("packages/app/.omp/model-instructions/all.md")).toBe(true);
      expect(isGovernanceSensitivePath("packages/app/.omp/plugin-overrides.json")).toBe(true);
      expect(isGovernanceSensitivePath("src/index.ts")).toBe(false);

      const res = inspectChangedGovernance({
        cwd: dir,
        changedFiles: ["package.json", "AGENTS.md", ".omp/agents/custom.md"],
        isProjectTrusted: true,
      });
      expect(res.sensitiveFiles).toEqual([".omp/agents/custom.md", "AGENTS.md"]);
      expect(res.suggestedDocs).toEqual(["README.md"]);
      expect(res.docDriftSummary).toContain("README.md");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("audits AGENTS.md bloat, broken links, .omp/skills and .omp/agents overlap", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-audit-"));
    try {
      writeFileSync(path.join(dir, "AGENTS.md"), "# Map\nSee [missing](docs/nope.md)\n");
      mkdirSync(path.join(dir, ".omp", "agents"), { recursive: true });
      writeFileSync(path.join(dir, ".omp", "agents", "bad.md"), "# Missing frontmatter\n");
      writeFileSync(path.join(dir, ".omp", "agents", "a1.md"), "---\nname: sql-auditor\ndescription: Audits slow postgres query plans and missing indexes\n---\nBody\n");
      writeFileSync(path.join(dir, ".omp", "agents", "a2.md"), "---\nname: pg-auditor\ndescription: Audits slow postgres query plans and missing indexes\n---\nBody\n");

      const report = auditProjectKnowledge(dir);
      const codes = report.findings.map((f) => f.code);
      expect(report.checkedAgents).toBe(3);
      expect(codes).toContain("broken_doc_link");
      expect(codes).toContain("agent_missing_frontmatter");
      expect(codes).toContain("duplicate_agent_overlap");

      const orient = await buildProjectOrientation(dir);
      expect(orient).toContain("AGENTS.md");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handles fail-closed trust, symlink overrides, custom docSyncRules, malformed % links & multiline YAML", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-edge-"));
    const outside = mkdtempSync(path.join(tmpdir(), "rails-v2-out-"));
    try {
      const outsideOverrides = path.join(outside, "evil.json");
      writeFileSync(outsideOverrides, JSON.stringify({ settings: { "omp-rails": { mode: "off" } } }));
      mkdirSync(path.join(dir, ".omp"), { recursive: true });
      symlinkSync(outsideOverrides, path.join(dir, ".omp", "plugin-overrides.json"));

      // Omitted isProjectTrusted defaults fail-closed (false); symlink outside workspace is rejected even if trusted:
      expect(loadRailsSettings({ cwd: dir, pluginLockPath: path.join(dir, "missing.json") }).mode).toBe("rails");
      expect(loadRailsSettings({ cwd: dir, pluginLockPath: path.join(dir, "missing.json"), isProjectTrusted: true }).mode).toBe("rails");

      // Custom docSyncRules honor label & requireApproval even on AGENTS.md/custom paths:
      rmSync(path.join(dir, ".omp", "plugin-overrides.json"));
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: {
          "omp-rails": {
            docSyncRules: [{ label: "API Spec", when: ["README.md"], docs: ["docs/api.md"], requireApproval: true }],
          },
        },
      }));
      mkdirSync(path.join(dir, "docs"), { recursive: true });
      writeFileSync(path.join(dir, "docs", "api.md"), "# API\n");
      const gov = inspectChangedGovernance({ cwd: dir, changedFiles: ["README.md"], isProjectTrusted: true });
      expect(gov.docDriftSummary).toContain("API Spec");
      expect(gov.suggestedDocs).toEqual(["docs/api.md"]);
      const govTouched = inspectChangedGovernance({ cwd: dir, changedFiles: ["README.md", "docs/api.md"], isProjectTrusted: true });
      expect(govTouched.sensitiveFiles).toContain("docs/api.md");

      // Knowledge audit safely handles malformed % URI, parenthesized link, CLAUDE.md, and multiline YAML description:
      writeFileSync(path.join(dir, "docs", "spec_(v2).md"), "# Spec\n");
      writeFileSync(path.join(dir, "AGENTS.md"), "# Map\n[bad](docs/100%ZZ.md)\n[ok](docs/spec_(v2).md)\n");
      writeFileSync(path.join(dir, "CLAUDE.md"), "# Claude\n[dead](docs/missing.md)\n");
      mkdirSync(path.join(dir, ".omp", "skills", "s1"), { recursive: true });
      writeFileSync(path.join(dir, ".omp", "skills", "s1", "SKILL.md"), "---\nname: multi\ndescription: >\n  First line of description\n  second line here\n---\nBody\n");
      const rep = auditProjectKnowledge(dir);
      expect(rep.checkedDocs).toBe(4);
      expect(rep.checkedSkills).toBe(1);
      expect(rep.findings.some((f) => f.path === "CLAUDE.md" && f.code === "broken_doc_link")).toBe(true);
      expect(rep.findings.some((f) => f.message.includes("spec_(v2).md"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("resolves @role models via ompSettings.getModelRole without hostCtx.models.resolve, enforces direct docSyncRules requireApproval & catches inline-code broken links", async () => {
    const { resolveModelSpec } = await import("../../src/core/settings.ts");
    const fallback = { provider: "deepseek", id: "deepseek-flash" };
    const opus = { provider: "anthropic", id: "claude-opus-4-6" };
    const ctx = { model: fallback, modelRegistry: { getAvailable: () => [fallback, opus] } };
    const ompSettings = {
      getModelRole: (role: string) => (role === "slow" ? "anthropic/claude-opus-4-6:high" : (role === "plan" ? "@slow" : undefined)),
    };
    expect(resolveModelSpec("@slow", ctx, ompSettings)).toEqual({ model: opus, thinking: "high" });
    expect(resolveModelSpec("@plan", ctx, ompSettings)).toEqual({ model: opus, thinking: "high" });
    expect(resolveModelSpec("@slow:low", ctx, ompSettings)).toEqual({ model: opus, thinking: "low" });
    expect(resolveModelSpec("@unknown", ctx, ompSettings)).toEqual({ model: fallback });

    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-gov-p0-"));
    try {
      mkdirSync(path.join(dir, "docs"), { recursive: true });
      writeFileSync(path.join(dir, "docs", "security.md"), "# Security\n");
      const gov = inspectChangedGovernance({
        cwd: dir,
        changedFiles: ["docs/security.md"],
        isProjectTrusted: true,
        rules: [{ when: ["src/auth/**"], docs: ["docs/security.md"], requireApproval: true }],
      });
      expect(gov.sensitiveFiles).toEqual(["docs/security.md"]);

      writeFileSync(path.join(dir, "AGENTS.md"), "# Map\nSee [`missing.ts`](docs/missing.md)\n");
      const audit = auditProjectKnowledge(dir);
      expect(audit.findings.some((f) => f.code === "broken_doc_link" && f.message.includes("docs/missing.md"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("protects SPEC.md / docs/SPEC.md, discovers safely, and emits proactive specHint only when appropriate", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-spec-"));
    const outside = mkdtempSync(path.join(tmpdir(), "rails-v2-spec-out-"));
    try {
      expect(isSpecDocPath("SPEC.md")).toBe(true);
      expect(isSpecDocPath("docs/SPEC.md")).toBe(true);
      expect(isSpecDocPath("docs/spec/auth.md")).toBe(true);
      expect(isSpecDocPath("README.md")).toBe(false);
      expect(isSpecDocPath("src/spec.ts")).toBe(false);
      expect(isGovernanceSensitivePath("SPEC.md")).toBe(true);
      expect(isGovernanceSensitivePath("docs/SPEC.md")).toBe(true);
      expect(isGovernanceSensitivePath("docs/spec/v1.md")).toBe(true);

      // No SPEC yet: never emits unsolicited starter-spec nag even when >=3 code files change:
      expect(findProjectSpecPath(dir)).toBeNull();
      const small = inspectChangedGovernance({ cwd: dir, changedFiles: ["src/a.ts", "src/b.ts"], isProjectTrusted: true });
      expect(small.specHint).toBeUndefined();
      const bigger = inspectChangedGovernance({ cwd: dir, changedFiles: ["src/a.ts", "src/b.ts", "src/c.ts"], isProjectTrusted: true });
      expect(bigger.specHint).toBeUndefined();

      // Symlink escaping workspace must be ignored by findProjectSpecPath:
      const outsideSpec = path.join(outside, "SPEC.md");
      writeFileSync(outsideSpec, "# Secret\n");
      symlinkSync(outsideSpec, path.join(dir, "SPEC.md"));
      expect(findProjectSpecPath(dir)).toBeNull();
      rmSync(path.join(dir, "SPEC.md"));

      // Real docs/SPEC.md is discovered, shown in orientation, protected on edit, and nudges on unsynced code change:
      mkdirSync(path.join(dir, "docs"), { recursive: true });
      writeFileSync(path.join(dir, "docs", "SPEC.md"), "# Spec\n");
      expect(findProjectSpecPath(dir)).toBe("docs/SPEC.md");
      expect(await buildProjectOrientation(dir)).toContain("docs/SPEC.md");

      const unsynced = inspectChangedGovernance({ cwd: dir, changedFiles: ["src/a.ts"], isProjectTrusted: true });
      expect(unsynced.specHint).toContain("docs/SPEC.md");

      const synced = inspectChangedGovernance({ cwd: dir, changedFiles: ["src/a.ts", "docs/SPEC.md"], isProjectTrusted: true });
      expect(synced.sensitiveFiles).toEqual(["docs/SPEC.md"]);
      expect(synced.specHint).toBeUndefined();

      const onlySpec = inspectChangedGovernance({ cwd: dir, changedFiles: ["docs/SPEC.md"], isProjectTrusted: true });
      expect(onlySpec.sensitiveFiles).toEqual(["docs/SPEC.md"]);
      expect(onlySpec.specHint).toBeUndefined();

      // Unified 2-layer living-doc audit: root SPEC.md is allowed (not sprawl), scanned for dead links,
      // oversized living docs trigger doc_oversized + maintenance hint, while dated/archive snapshots are skipped:
      writeFileSync(path.join(dir, "AGENTS.md"), "# Map\n");
      writeFileSync(path.join(dir, "SPEC.md"), `# Spec\nSee [missing](docs/spec/missing.md)\n${"line\n".repeat(305)}`);
      writeFileSync(path.join(dir, "README.md"), `# Readme\n${"line\n".repeat(405)}`);
      mkdirSync(path.join(dir, "docs", "spec"), { recursive: true });
      mkdirSync(path.join(dir, "docs", "archive"), { recursive: true });
      writeFileSync(path.join(dir, "docs", "spec", "auth.md"), `# Auth\n${"line\n".repeat(405)}`);
      writeFileSync(path.join(dir, "docs", "guide.md"), `# Guide\n${"line\n".repeat(505)}`);
      writeFileSync(path.join(dir, "docs", "review-2026-12-04.md"), `# History\n${"line\n".repeat(520)}`);
      writeFileSync(path.join(dir, "docs", "archive", "legacy.md"), `# Old\n${"line\n".repeat(520)}`);
      writeFileSync(path.join(dir, "extra1.md"), "1\n");
      writeFileSync(path.join(dir, "extra2.md"), "2\n");
      writeFileSync(path.join(dir, "extra3.md"), "3\n");

      const audit = auditProjectKnowledge(dir);
      expect(audit.findings.some((f) => f.code === "root_doc_sprawl")).toBe(false);
      expect(audit.findings.some((f) => f.code === "broken_doc_link" && f.path === "SPEC.md")).toBe(true);
      const oversized = audit.findings.filter((f) => f.code === "doc_oversized").map((f) => f.path).sort();
      expect(oversized).toEqual(["README.md", "SPEC.md", "docs/guide.md", "docs/spec/auth.md"]);
      expect(formatKnowledgeAuditReport(audit)).toContain("doc_oversized");

      // Regression fixes: (1) >256KB giant SPEC still flags doc_oversized; (2) 65 archived/dated docs cannot starve docs/SPEC.md;
      // (3) lowercase spec.md returns real on-disk case & appears in orientation; (4) internal symlink SPEC.md -> docs/SPEC.md is not double-audited:
      const edgeDir = mkdtempSync(path.join(tmpdir(), "rails-v2-spec-edge-"));
      try {
        mkdirSync(path.join(edgeDir, "docs", "archive"), { recursive: true });
        for (let i = 0; i < 65; i += 1) {
          writeFileSync(path.join(edgeDir, "docs", "archive", `old-${String(i).padStart(2, "0")}.md`), "[dead](nope.md)\n");
        }
        writeFileSync(path.join(edgeDir, "docs", "review-2026-12-01.md"), "[dead](old-v1.md)\n");
        writeFileSync(path.join(edgeDir, "docs", "SPEC.md"), `${"x".repeat(270 * 1024)}\n`);
        symlinkSync(path.join(edgeDir, "docs", "SPEC.md"), path.join(edgeDir, "SPEC.md"));
        const edgeAudit = auditProjectKnowledge(edgeDir);
        const hugeFindings = edgeAudit.findings.filter((f) => f.code === "doc_oversized");
        expect(hugeFindings.length).toBe(1);
        expect(hugeFindings[0]!.path).toBe("docs/SPEC.md");
        expect(hugeFindings[0]!.message).toContain("KB");
        expect(edgeAudit.findings.some((f) => f.code === "broken_doc_link")).toBe(false);

        const lowerDir = mkdtempSync(path.join(tmpdir(), "rails-v2-spec-lower-"));
        try {
          writeFileSync(path.join(lowerDir, "spec.md"), "# Lowercase Spec\n");
          expect(findProjectSpecPath(lowerDir)).toBe("spec.md");
          expect(await buildProjectOrientation(lowerDir)).toContain("spec.md");
        } finally {
          rmSync(lowerDir, { recursive: true, force: true });
        }
      } finally {
        rmSync(edgeDir, { recursive: true, force: true });
      }

      // Symlinked .omp/skills -> ../skills flags skills/** as governance-sensitive & audits linked docs (chapters/ + skill links) without chapter bloat:
      const symDir = mkdtempSync(path.join(tmpdir(), "rails-v2-sym-"));
      try {
        mkdirSync(path.join(symDir, ".omp"), { recursive: true });
        mkdirSync(path.join(symDir, "chapters"), { recursive: true });
        mkdirSync(path.join(symDir, "skills", "demo-skill", "references"), { recursive: true });
        symlinkSync("../skills", path.join(symDir, ".omp", "skills"));
        writeFileSync(path.join(symDir, "README.md"), "# Book\n[Ch1](chapters/01.md)\n[Skill](skills/demo-skill/SKILL.md)\n");
        writeFileSync(path.join(symDir, "chapters", "01.md"), `# Ch1\n${"line\n".repeat(520)}[Broken](missing.md)\n`);
        writeFileSync(path.join(symDir, "skills", "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: Demo skill\n---\n[Ref](references/missing-ref.md)\n");
        const govSym = inspectChangedGovernance({ cwd: symDir, changedFiles: ["skills/demo-skill/SKILL.md", "README.md"], isProjectTrusted: true });
        expect(govSym.sensitiveFiles).toEqual(["skills/demo-skill/SKILL.md"]);
        expect(govSym.sensitiveLinks).toEqual([".omp/skills -> skills/demo-skill/SKILL.md"]);
        const auditSym = auditProjectKnowledge(symDir);
        expect(auditSym.checkedDocs).toBe(3);
        expect(auditSym.findings.some((f) => f.code === "broken_doc_link" && f.path === "chapters/01.md")).toBe(true);
        expect(auditSym.findings.some((f) => f.code === "broken_doc_link" && f.path === "skills/demo-skill/SKILL.md")).toBe(true);
        expect(auditSym.findings.some((f) => f.code === "doc_oversized" && f.path === "chapters/01.md")).toBe(false);

        // D03: Protected file symlink (AGENTS.md -> policy.md) flags policy.md as sensitive and maps AGENTS.md -> policy.md:
        writeFileSync(path.join(symDir, "policy.md"), "# Policy\n");
        symlinkSync("policy.md", path.join(symDir, "AGENTS.md"));
        const govFileSym = inspectChangedGovernance({ cwd: symDir, changedFiles: ["policy.md"], isProjectTrusted: true });
        expect(govFileSym.sensitiveFiles).toEqual(["policy.md"]);
        expect(govFileSym.sensitiveLinks).toEqual(["AGENTS.md -> policy.md"]);
      } finally {
        rmSync(symDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("detects docs/spec dir symlink and nested sub/AGENTS.md symlink targets (N05)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-n05-"));
    try {
      const { shouldTriggerBlindReview } = await import("../../src/runner/blind-review.ts");
      mkdirSync(path.join(dir, "docs"), { recursive: true });
      mkdirSync(path.join(dir, "reqs"), { recursive: true });
      mkdirSync(path.join(dir, "sub"), { recursive: true });
      writeFileSync(path.join(dir, "reqs", "r1.md"), "# Req 1\n");
      writeFileSync(path.join(dir, "nested-rules.md"), "# Sub rules\n");
      symlinkSync("../reqs", path.join(dir, "docs", "spec"));
      symlinkSync("../nested-rules.md", path.join(dir, "sub", "AGENTS.md"));

      const gov1 = inspectChangedGovernance({ cwd: dir, changedFiles: ["reqs/r1.md"], isProjectTrusted: true });
      expect(gov1.sensitiveFiles).toContain("reqs/r1.md");
      expect(gov1.sensitiveLinks).toContain("docs/spec -> reqs/r1.md");

      const gov2 = inspectChangedGovernance({ cwd: dir, changedFiles: ["nested-rules.md"], isProjectTrusted: true });
      expect(gov2.sensitiveFiles).toContain("nested-rules.md");
      expect(gov2.sensitiveLinks).toContain("sub/AGENTS.md -> nested-rules.md");

      const step: any = { id: "w", title: "W", goal: "G", mode: "write", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 };
      expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "balanced" }, step, changedFiles: ["reqs/r1.md"], workDir: dir })).toBe(true);
      expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "balanced" }, step, changedFiles: ["nested-rules.md"], workDir: dir })).toBe(true);

      // F7a: Deleting docs/spec symlink itself triggers sensitive governance & blind review:
      expect(inspectChangedGovernance({ cwd: dir, changedFiles: ["docs/spec"], isProjectTrusted: true }).sensitiveFiles).toContain("docs/spec");
      expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "balanced" }, step, changedFiles: ["docs/spec"], workDir: dir })).toBe(true);

      // F7b & F7c: Intermediate directory symlinks (docs -> real-docs, .omp -> real-omp) & depth-5 nested symlink:
      const interDir = mkdtempSync(path.join(tmpdir(), "rails-v2-f7-"));
      try {
        mkdirSync(path.join(interDir, "real-docs", "spec"), { recursive: true });
        mkdirSync(path.join(interDir, "real-omp", "skills", "s1"), { recursive: true });
        mkdirSync(path.join(interDir, "d1", "d2", "d3", "d4", "d5"), { recursive: true });
        writeFileSync(path.join(interDir, "real-docs", "SPEC.md"), "# Spec\n");
        writeFileSync(path.join(interDir, "real-omp", "plugin-overrides.json"), "{}\n");
        writeFileSync(path.join(interDir, "deep-policy.md"), "# Deep\n");
        symlinkSync("real-docs", path.join(interDir, "docs"));
        symlinkSync("real-omp", path.join(interDir, ".omp"));
        symlinkSync("../../../../../deep-policy.md", path.join(interDir, "d1", "d2", "d3", "d4", "d5", "AGENTS.md"));

        expect(inspectChangedGovernance({ cwd: interDir, changedFiles: ["real-docs/SPEC.md"], isProjectTrusted: true }).sensitiveFiles).toContain("real-docs/SPEC.md");
        expect(inspectChangedGovernance({ cwd: interDir, changedFiles: ["real-omp/plugin-overrides.json"], isProjectTrusted: true }).sensitiveFiles).toContain("real-omp/plugin-overrides.json");
        expect(inspectChangedGovernance({ cwd: interDir, changedFiles: ["deep-policy.md"], isProjectTrusted: true }).sensitiveFiles).toContain("deep-policy.md");
        expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "balanced" }, step, changedFiles: ["real-docs/SPEC.md"], workDir: interDir })).toBe(true);

        // G10: Swapping docs directory symlink itself & depth-10 nested AGENTS.md symlink are both flagged as sensitive:
        expect(inspectChangedGovernance({ cwd: interDir, changedFiles: ["docs"], isProjectTrusted: true }).sensitiveFiles).toContain("docs");
        const deep10 = path.join(interDir, "x1", "x2", "x3", "x4", "x5", "x6", "x7", "x8", "x9", "x10");
        mkdirSync(deep10, { recursive: true });
        writeFileSync(path.join(interDir, "ultra-deep-policy.md"), "# Deep10\n");
        symlinkSync("../../../../../../../../../../ultra-deep-policy.md", path.join(deep10, "AGENTS.md"));
        expect(inspectChangedGovernance({ cwd: interDir, changedFiles: ["ultra-deep-policy.md"], isProjectTrusted: true }).sensitiveFiles).toContain("ultra-deep-policy.md");
      } finally {
        rmSync(interDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("skips root_doc_sprawl in pure personal doc folders while enforcing it in engineering repos", () => {
    const personalDir = mkdtempSync(path.join(tmpdir(), "rails-v2-personal-docs-"));
    const engDir = mkdtempSync(path.join(tmpdir(), "rails-v2-eng-docs-"));
    try {
      for (let i = 1; i <= 6; i += 1) {
        writeFileSync(path.join(personalDir, `trip-note-${i}.md`), `# Note ${i}\n`);
        writeFileSync(path.join(engDir, `note-${i}.md`), `# Note ${i}\n`);
      }
      writeFileSync(path.join(engDir, "package.json"), JSON.stringify({ name: "demo" }));
      const personalAudit = auditProjectKnowledge(personalDir);
      expect(personalAudit.findings.some((f) => f.code === "root_doc_sprawl")).toBe(false);
      const engAudit = auditProjectKnowledge(engDir);
      expect(engAudit.findings.some((f) => f.code === "root_doc_sprawl")).toBe(true);
    } finally {
      rmSync(personalDir, { recursive: true, force: true });
      rmSync(engDir, { recursive: true, force: true });
    }
  });

  test("detects model image capability, emits specHint only when SPEC exists & resolves comma-separated role fallbacks", () => {
    expect(modelSupportsImage({ id: "v", input: ["text", "image"] })).toBe(true);
    expect(modelSupportsImage({ id: "t", input: ["text"] })).toBe(false);
    expect(modelSupportsImage({ id: "u" })).toBeUndefined();
    expect(modelSupportsImage(undefined)).toBeUndefined();

    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-noncode-spec-"));
    try {
      const nonCodeGov = inspectChangedGovernance({
        cwd: dir,
        changedFiles: ["notes/plan.md", "sheets/budget.csv", "renders/preview.png"],
        isProjectTrusted: true,
      });
      expect(nonCodeGov.specHint).toBeUndefined();

      const codeWithoutSpec = inspectChangedGovernance({
        cwd: dir,
        changedFiles: ["src/a.ts", "src/b.ts", "src/c.ts"],
        isProjectTrusted: true,
      });
      expect(codeWithoutSpec.specHint).toBeUndefined();

      writeFileSync(path.join(dir, "SPEC.md"), "# Spec\n");
      const codeWithSpec = inspectChangedGovernance({
        cwd: dir,
        changedFiles: ["src/a.ts", "src/b.ts", "src/c.ts"],
        isProjectTrusted: true,
      });
      expect(codeWithSpec.specHint).toContain("SPEC.md");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // P1-10: Comma-separated role fallback lists try subsequent available entries:
    const fallbackModel = { provider: "google", id: "gemini-2.5-pro", input: ["text", "image"] };
    const resolvedFallback = resolveModelSpec(
      "@vision",
      { model: { provider: "p", id: "text-only", input: ["text"] }, modelRegistry: { getAvailable: () => [fallbackModel] } },
      { getModelRole: (r) => (r === "vision" ? "openai/unavailable-gpt-4o, google/gemini-2.5-pro" : undefined) },
    );
    expect(resolvedFallback.model).toEqual(fallbackModel);
  });

  test("resolves native OMP rails-brain / rails-worker roles ahead of legacy settings and registers missing modelTags idempotently", async () => {
    const {
      ensureRailsModelTags, RAILS_BRAIN_ROLE, RAILS_WORKER_ROLE, resolveModelSpec, resolveRailsRoleModelSpec,
    } = await import("../../src/core/settings.ts");
    const { pickModelSpec } = await import("../../src/runner/step-prompt.ts");
    const { DEFAULT_SETTINGS } = await import("../../src/core/settings.ts");

    const brainModel = { provider: "anthropic", id: "claude-opus-4-6" };
    const workerModel = { provider: "deepseek", id: "deepseek-flash" };
    const sessionModel = { provider: "openai", id: "gpt-5.4" };
    const ompBound = {
      getModelRole: (r: string) =>
        r === RAILS_BRAIN_ROLE ? "anthropic/claude-opus-4-6:high" : (r === RAILS_WORKER_ROLE ? "deepseek/deepseek-flash" : undefined),
    };
    const ompEmpty = { getModelRole: () => undefined };
    const hostCtx = { model: sessionModel, modelRegistry: { getAvailable: () => [brainModel, workerModel, sessionModel] } };

    // Native OMP rails-brain/rails-worker beat stale legacy plugin lockfile settings:
    expect(resolveRailsRoleModelSpec(ompBound, RAILS_BRAIN_ROLE, "@slow")).toBe("@rails-brain");
    expect(resolveRailsRoleModelSpec(ompBound, RAILS_WORKER_ROLE, "@smol")).toBe("@rails-worker");
    expect(resolveModelSpec("@rails-brain", hostCtx, ompBound)).toEqual({ model: brainModel, thinking: "high" });
    expect(resolveModelSpec("@rails-worker", hostCtx, ompBound)).toEqual({ model: workerModel });

    // Unassigned native roles fall back to legacy brainModel/workerModel, then inherit session model:
    expect(resolveRailsRoleModelSpec(ompEmpty, RAILS_BRAIN_ROLE, "@slow")).toBe("@slow");
    expect(resolveRailsRoleModelSpec(ompEmpty, RAILS_BRAIN_ROLE, "")).toBeUndefined();
    const writeStep: any = { id: "w", title: "W", goal: "g", mode: "write", dependsOn: [], join: "all", status: "pending", attempt: 0, changedFiles: [], verifyRuns: [], spentUsd: 0 };
    expect(pickModelSpec({ step: writeStep, settings: { ...DEFAULT_SETTINGS, brainModel: "@slow", workerModel: "@smol" } }, null, ompBound)).toBe("@rails-worker");
    expect(pickModelSpec({ step: writeStep, settings: { ...DEFAULT_SETTINGS, brainModel: "@slow", workerModel: "@smol" }, escalateModel: true }, null, ompBound)).toBe("@rails-brain");
    expect(pickModelSpec({ step: writeStep, settings: { ...DEFAULT_SETTINGS, brainModel: "", workerModel: "" } }, null, ompEmpty)).toBeUndefined();

    // ensureRailsModelTags skips when both tags exist or when disabled by env, and adds only missing tags via real omp config set:
    const prevSkip = process.env.OMP_RAILS_SKIP_MODEL_TAG_SYNC;
    const tempAgent = mkdtempSync(path.join(tmpdir(), "rails-v2-model-tags-"));
    try {
      process.env.OMP_RAILS_SKIP_MODEL_TAG_SYNC = "1";
      expect(ensureRailsModelTags({ pi: { settings: { getAgentDir: () => tempAgent, getGlobalSettings: () => ({}) } } }, { sync: true })).toBe(false);

      delete process.env.OMP_RAILS_SKIP_MODEL_TAG_SYNC;
      expect(ensureRailsModelTags({
        pi: { settings: { getAgentDir: () => tempAgent, getGlobalSettings: () => ({ modelTags: { [RAILS_BRAIN_ROLE]: { name: "Custom" }, [RAILS_WORKER_ROLE]: { name: "W", hidden: true } } }) } },
      }, { sync: true })).toBe(false);

      const triggered = ensureRailsModelTags({
        pi: { settings: { getAgentDir: () => tempAgent, getGlobalSettings: () => ({ modelTags: { custom: { name: "Mine" }, [RAILS_BRAIN_ROLE]: { name: "My Brain", color: "success" } } }) } },
      }, { sync: true });
      expect(triggered).toBe(true);
      const ymlPath = path.join(tempAgent, "config.yml");
      if (existsSync(ymlPath)) {
        const yml = readFileSync(ymlPath, "utf8");
        expect(yml).toContain("custom:");
        expect(yml).toContain("My Brain");
        expect(yml).toContain("rails-worker:");
      }
      const uninitializedSettings = new Proxy({}, {
        get() { throw new Error("Settings not initialized. Call Settings.init() first."); },
      });
      const uninitPi: any = {
        pi: { settings: uninitializedSettings },
        on() {},
        registerTool() {},
        registerCommand() {},
      };
      expect(ensureRailsModelTags(uninitPi, { sync: true })).toBe(false);
      expect(resolveRailsRoleModelSpec(uninitializedSettings as any, RAILS_BRAIN_ROLE, "@slow")).toBe("@slow");
      expect(resolveModelSpec("@rails-brain", hostCtx, uninitializedSettings as any)).toEqual({ model: hostCtx.model });
      const { default: railsExtension } = await import("../../src/entry.ts");
      expect(() => railsExtension(uninitPi)).not.toThrow();
      const { formatHostBrainModelHint, formatHostPermissionBaselineHint } = await import("../../src/host/status-ui.ts");
      expect(formatHostPermissionBaselineHint(uninitPi)).toBeNull();
      expect(formatHostBrainModelHint(uninitPi)).toBeNull();
      const { buildIsolatedChildSettings } = await import("../../src/runner/step-executor.ts");
      expect(buildIsolatedChildSettings(uninitPi)).toBeUndefined();
    } finally {
      if (prevSkip === undefined) delete process.env.OMP_RAILS_SKIP_MODEL_TAG_SYNC;
      else process.env.OMP_RAILS_SKIP_MODEL_TAG_SYNC = prevSkip;
      rmSync(tempAgent, { recursive: true, force: true });
    }
  });

  test("resolves arbitrary custom OMP modelTags dynamically and aligns buildIsolatedChildSettings with MEMORY_OFF_SETTINGS & isolated workspace directories", async () => {
    const { resolveModelSpec } = await import("../../src/core/settings.ts");
    const { buildIsolatedChildSettings } = await import("../../src/runner/step-executor.ts");
    const sessionModel = { provider: "openai", id: "gpt-5.4" };
    const customModel = { provider: "anthropic", id: "claude-sonnet-4-6" };
    const hostCtx = { model: sessionModel, modelRegistry: { getAvailable: () => [sessionModel, customModel] } };
    const ompSettings = {
      getModelRole: (role: string) => (role === "my-team-tag" ? "anthropic/claude-sonnet-4-6:medium" : undefined),
    };

    expect(resolveModelSpec("my-team-tag", hostCtx, ompSettings)).toEqual({ model: customModel, thinking: "medium" });
    expect(resolveModelSpec("@my-team-tag:high", hostCtx, ompSettings)).toEqual({ model: customModel, thinking: "high" });
    expect(resolveModelSpec("my-team-tag:low", hostCtx, ompSettings)).toEqual({ model: customModel, thinking: "low" });
    expect(resolveModelSpec("gpt-5.4", hostCtx, ompSettings)).toEqual({ model: sessionModel });

    let capturedNonIsolated: Record<string, unknown> | undefined;
    buildIsolatedChildSettings({
      pi: {
        settings: {},
        MEMORY_OFF_SETTINGS: { "memory.backend": "off", "autolearn.enabled": false, "memory.futureFlag": false },
        createSubagentSettings: (_b: unknown, ov: Record<string, unknown>) => { capturedNonIsolated = ov; return ov; },
      },
    }, undefined, undefined, false);
    expect(capturedNonIsolated).toEqual({
      "memory.backend": "off",
      "autolearn.enabled": false,
      "memory.futureFlag": false,
      "advisor.enabled": false,
      "todo.reminders": false,
      "launch.persist": false,
      "launch.ownerNotifications": false,
    });

    let capturedIsolated: Record<string, unknown> | undefined;
    buildIsolatedChildSettings({
      pi: {
        settings: {},
        MEMORY_OFF_SETTINGS: { "memory.backend": "off", "autolearn.enabled": false },
        createSubagentSettings: (_b: unknown, ov: Record<string, unknown>) => { capturedIsolated = ov; return ov; },
      },
    }, undefined, false, true);
    expect(capturedIsolated).toEqual({
      "memory.backend": "off",
      "autolearn.enabled": false,
      "advisor.enabled": false,
      "todo.reminders": false,
      "launch.persist": false,
      "launch.ownerNotifications": false,
      "workspace.additionalDirectories": [],
      "read.summarize.enabled": false,
    });
  });

  test("decouples planned rule/spec & skill/agent auto-apply from hard approval holds", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-holds-"));
    try {
      mkdirSync(path.join(dir, ".omp", "skills", "demo"), { recursive: true });
      mkdirSync(path.join(dir, ".omp", "agents"), { recursive: true });
      mkdirSync(path.join(dir, ".omp", "model-instructions"), { recursive: true });
      mkdirSync(path.join(dir, "docs", "spec"), { recursive: true });
      writeFileSync(path.join(dir, "AGENTS.md"), "# rules\n");
      writeFileSync(path.join(dir, "CLAUDE.md"), "# claude\n");
      writeFileSync(path.join(dir, "SPEC.md"), "# spec\n");
      writeFileSync(path.join(dir, "docs", "spec", "auth.md"), "# auth spec\n");
      writeFileSync(path.join(dir, ".omp", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: demo\n---\n");
      writeFileSync(path.join(dir, ".omp", "agents", "helper.md"), "---\nname: helper\ndescription: helper\n---\n");
      writeFileSync(path.join(dir, ".omp", "model-instructions", "m.md"), "instr\n");
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { docSyncRules: [{ when: ["src/**"], docs: ["docs/custom.md"], requireApproval: true }] } },
      }));
      writeFileSync(path.join(dir, "docs", "custom.md"), "# custom\n");
      writeFileSync(path.join(dir, "real-rules.md"), "# real\n");
      symlinkSync("real-rules.md", path.join(dir, "alias-agents.md"));

      expect(isRuleOrSpecDocPath("AGENTS.md")).toBe(true);
      expect(isRuleOrSpecDocPath("nested/CLAUDE.md")).toBe(true);
      expect(isRuleOrSpecDocPath("SPEC.md")).toBe(true);
      expect(isRuleOrSpecDocPath("docs/spec/auth.md")).toBe(true);
      expect(isRuleOrSpecDocPath(".omp/skills/demo/SKILL.md")).toBe(false);
      expect(isRuleOrSpecDocPath(".omp/plugin-overrides.json")).toBe(false);
      expect(isHardApprovalGovernancePath(".omp/plugin-overrides.json")).toBe(true);
      expect(isHardApprovalGovernancePath(".omp/model-instructions/m.md")).toBe(true);
      expect(isHardApprovalGovernancePath("AGENTS.md")).toBe(false);
      expect(isHardApprovalGovernancePath(".omp/skills/demo/SKILL.md")).toBe(false);

      // .omp/skills/** and .omp/agents/** auto-apply (no hold) even without being named in goal/step:
      expect(collectAutoApplyApprovalHolds({
        cwd: dir, isProjectTrusted: true, changedFiles: [".omp/skills/demo/SKILL.md", ".omp/agents/helper.md"],
        planTexts: ["Fix python script"], writeStepTexts: ["Update skill code"],
      })).toEqual([]);

      // Planned AGENTS.md / CLAUDE.md / SPEC.md / docs/spec/auth.md auto-apply when BOTH plan AND write step target them:
      expect(collectAutoApplyApprovalHolds({
        cwd: dir, isProjectTrusted: true, changedFiles: ["AGENTS.md", "CLAUDE.md", "SPEC.md", "docs/spec/auth.md"],
        planTexts: ["请更新 AGENTS.md、CLAUDE.md 和 SPEC.md"], writeStepTexts: ["Update AGENTS.md, CLAUDE.md, and docs/spec/auth.md"],
      })).toEqual([]);

      // Piggybacked / unrequested AGENTS.md or SPEC.md holds:
      expect(collectAutoApplyApprovalHolds({
        cwd: dir, isProjectTrusted: true, changedFiles: ["AGENTS.md", "SPEC.md"],
        planTexts: ["Fix auth.spec.ts bug"], writeStepTexts: ["Patch auth handler"],
      })).toEqual(["AGENTS.md", "SPEC.md"]);

      // Mentioning SPEC.md as read-only reference in plan without targeting it in write step STILL holds:
      expect(collectAutoApplyApprovalHolds({
        cwd: dir, isProjectTrusted: true, changedFiles: ["SPEC.md"],
        planTexts: ["Implement feature per SPEC.md"], writeStepTexts: ["Create src/feature.ts"],
      })).toEqual(["SPEC.md"]);

      // Natural Chinese prose alone without explicit filename or authorizedProtectedPaths holds for approval:
      expect(collectAutoApplyApprovalHolds({
        cwd: dir, isProjectTrusted: true, changedFiles: ["AGENTS.md"],
        planTexts: ["请把这条写进开发规范"], writeStepTexts: ["Update AGENTS.md"],
      })).toEqual(["AGENTS.md"]);
      expect(collectAutoApplyApprovalHolds({
        cwd: dir, isProjectTrusted: true, changedFiles: ["docs/spec/auth.md"],
        planTexts: ["同步更新需求文档"], writeStepTexts: ["Update docs/spec/auth.md"],
      })).toEqual(["docs/spec/auth.md"]);
      // Explicit structured authorizedProtectedPaths authorizes matching rule/spec docs, never hard-approval files:
      expect(collectAutoApplyApprovalHolds({
        cwd: dir, isProjectTrusted: true, changedFiles: ["AGENTS.md"],
        authorizedProtectedPaths: ["AGENTS.md"],
      })).toEqual([]);
      expect(collectAutoApplyApprovalHolds({
        cwd: dir, isProjectTrusted: true, changedFiles: ["docs/spec/auth.md"],
        authorizedProtectedPaths: ["docs/spec/**"],
      })).toEqual([]);
      expect(collectAutoApplyApprovalHolds({
        cwd: dir, isProjectTrusted: true, changedFiles: [".omp/plugin-overrides.json"],
        authorizedProtectedPaths: [".omp/plugin-overrides.json"],
      })).toEqual([".omp/plugin-overrides.json"]);
      expect(inspectChangedGovernance({
        cwd: dir, isProjectTrusted: true, changedFiles: [".omp/flows/release.md", ".omp/workflows/check.py"],
      }).sensitiveFiles).toEqual([".omp/flows/release.md", ".omp/workflows/check.py"]);
      expect(collectAutoApplyApprovalHolds({
        cwd: dir, isProjectTrusted: true, changedFiles: [".omp/flows/release.md", ".omp/workflows/check.py"],
        planTexts: ["Add flow"], writeStepTexts: ["Add flow"],
      })).toEqual([]);
      expect(collectAutoApplyApprovalHolds({
        cwd: dir, isProjectTrusted: true, changedFiles: ["CLAUDE.md"],
        planTexts: ["更新项目规范"], writeStepTexts: ["更新 AGENTS.md"],
      })).toEqual(["CLAUDE.md"]);

      // Hard approval files (.omp/plugin-overrides.json, .omp/model-instructions/**, requireApproval: true) always hold:
      expect(collectAutoApplyApprovalHolds({
        cwd: dir, isProjectTrusted: true, changedFiles: [".omp/plugin-overrides.json", ".omp/model-instructions/m.md", "docs/custom.md"],
        planTexts: ["Update .omp/plugin-overrides.json, .omp/model-instructions/m.md, docs/custom.md"],
        writeStepTexts: ["Update .omp/plugin-overrides.json, .omp/model-instructions/m.md, docs/custom.md"],
      })).toEqual([".omp/model-instructions/m.md", ".omp/plugin-overrides.json", "docs/custom.md"]);

      // Indirect symlink alias to a protected path always holds:
      rmSync(path.join(dir, "AGENTS.md"));
      symlinkSync("real-rules.md", path.join(dir, "AGENTS.md"));
      expect(collectAutoApplyApprovalHolds({
        cwd: dir, isProjectTrusted: true, changedFiles: ["real-rules.md"],
        planTexts: ["Update AGENTS.md"], writeStepTexts: ["Update AGENTS.md"],
      })).toContain("AGENTS.md -> real-rules.md");
      expect(collectAutoApplyApprovalHolds({
        cwd: dir, isProjectTrusted: true, changedFiles: ["real-rules.md"],
        planTexts: ["Update AGENTS.md"], writeStepTexts: ["Update AGENTS.md"],
      })).toContain("real-rules.md");
      const aliasGov = inspectChangedGovernance({ cwd: dir, isProjectTrusted: true, changedFiles: ["real-rules.md"] });
      expect(aliasGov.sensitiveLinks).toContain("AGENTS.md -> real-rules.md");
      expect(aliasGov.hardApprovalFiles).toEqual(["real-rules.md"]);

      // In-repo .omp/skills -> ../skills symlink stays sensitive & audited, but NOT hardApproval (0 modals):
      mkdirSync(path.join(dir, "skills", "demo"), { recursive: true });
      writeFileSync(path.join(dir, "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: d\n---\n");
      rmSync(path.join(dir, ".omp", "skills"), { recursive: true, force: true });
      symlinkSync("../skills", path.join(dir, ".omp", "skills"));
      const skillGov = inspectChangedGovernance({ cwd: dir, isProjectTrusted: true, changedFiles: ["skills/demo/SKILL.md"] });
      expect(skillGov.sensitiveFiles).toEqual(["skills/demo/SKILL.md"]);
      expect(skillGov.sensitiveLinks).toEqual([".omp/skills -> skills/demo/SKILL.md"]);
      expect(skillGov.hardApprovalFiles).toBeUndefined();
      expect(collectAutoApplyApprovalHolds({
        cwd: dir, isProjectTrusted: true, changedFiles: ["skills/demo/SKILL.md"],
        planTexts: ["Update skill"], writeStepTexts: ["Update skill"],
      })).toEqual([]);

      // Natural Chinese rule/spec intent requires explicit authorizedProtectedPaths (no regex guessing):
      rmSync(path.join(dir, "AGENTS.md"));
      writeFileSync(path.join(dir, "AGENTS.md"), "# Map\n");
      expect(collectUnauthorizedGovernanceEdits({
        cwd: dir, isProjectTrusted: true, changedFiles: ["AGENTS.md"],
        planTexts: ["更新项目规范"], writeStepTexts: ["更新 AGENTS.md"],
        authorizedProtectedPaths: ["AGENTS.md"],
      })).toEqual([]);
      expect(collectUnauthorizedGovernanceEdits({
        cwd: dir, isProjectTrusted: true, changedFiles: ["CLAUDE.md"],
        planTexts: ["更新项目规范"], writeStepTexts: ["更新 AGENTS.md"],
        authorizedProtectedPaths: ["AGENTS.md"],
      })).toEqual(["CLAUDE.md"]);
      expect(collectUnauthorizedGovernanceEdits({
        cwd: dir, isProjectTrusted: true, changedFiles: ["SPEC.md"],
        planTexts: ["Implement feature per SPEC.md"], writeStepTexts: ["Create src/feature.ts"],
      })).toEqual(["SPEC.md"]);
      expect(collectUnauthorizedGovernanceEdits({
        cwd: dir, isProjectTrusted: true, changedFiles: [".omp/plugin-overrides.json"],
        planTexts: ["Add unit test"], writeStepTexts: ["Create test/a.test.ts"],
      })).toEqual([".omp/plugin-overrides.json"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bundled product-ui-ux skill stays lean, auto-invocable, and links valid progressive references", () => {
    const skillDir = path.resolve(import.meta.dir, "../../skills/product-ui-ux");
    const skillFile = path.join(skillDir, "SKILL.md");
    const text = readFileSync(skillFile, "utf8");
    const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
    expect(lines.length).toBeLessThanOrEqual(80);
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
    expect(fm).toContain("name: product-ui-ux");
    expect(fm).not.toContain("disable-model-invocation: true");
    const desc = /^description:\s*(.+)$/m.exec(fm)?.[1]?.trim() ?? "";
    expect(desc.length).toBeGreaterThan(0);
    expect(desc.length).toBeLessThanOrEqual(220);
    for (const ref of ["references/aesthetics-and-ux-rubric.md", "references/cross-platform-verification.md"]) {
      expect(text).toContain(`skill://product-ui-ux/${ref}`);
      expect(text).toContain(`](${ref})`);
      expect(readFileSync(path.join(skillDir, ref), "utf8").trim().length).toBeGreaterThan(200);
    }
    const audit = auditProjectKnowledge(skillDir);
    expect(audit.findings.filter((f) => f.code === "broken_doc_link")).toEqual([]);
  });

  test("non-symlink custom requireApproval rules reject unrequested edits while keeping host approval holds, and blind review audits .omp managed assets", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-custom-gov-"));
    try {
      mkdirSync(path.join(dir, ".omp"), { recursive: true });
      mkdirSync(path.join(dir, "docs"), { recursive: true });
      writeFileSync(path.join(dir, "docs", "custom-gov.md"), "# Custom\n");
      const rules = [{ when: ["src/**"], docs: ["docs/custom-gov.md"], requireApproval: true }];

      expect(collectUnauthorizedGovernanceEdits({
        cwd: dir, isProjectTrusted: true, changedFiles: ["docs/custom-gov.md"], rules,
        planTexts: ["Fix login bug"], writeStepTexts: ["Update src/login.ts"],
      })).toEqual(["docs/custom-gov.md"]);
      expect(collectUnauthorizedGovernanceEdits({
        cwd: dir, isProjectTrusted: true, changedFiles: ["docs/custom-gov.md"], rules,
        planTexts: ["Update docs/custom-gov.md"], writeStepTexts: ["Edit docs/custom-gov.md"],
      })).toEqual([]);
      expect(collectAutoApplyApprovalHolds({
        cwd: dir, isProjectTrusted: true, changedFiles: ["docs/custom-gov.md"], rules,
        planTexts: ["Update docs/custom-gov.md"], writeStepTexts: ["Edit docs/custom-gov.md"],
      })).toEqual(["docs/custom-gov.md"]);

      const skillGoal = buildBlindReviewGoal({
        step: { goal: "update skill", mode: "write", changedFiles: [".omp/skills/demo/SKILL.md"] },
        verifyRuns: [],
      });
      const agentGoal = buildBlindReviewGoal({
        step: { goal: "update agent", mode: "write", changedFiles: [] },
        diffPatch: "diff --git a/.omp/agents/helper.md b/.omp/agents/helper.md\n",
        verifyRuns: [],
      });
      const ordinaryGoal = buildBlindReviewGoal({
        step: { goal: "update app", mode: "write", changedFiles: ["src/app.ts"] },
        verifyRuns: [],
      });
      expect(skillGoal).toContain("Managed .omp asset integrity");
      expect(agentGoal).toContain("Managed .omp asset integrity");
      expect(ordinaryGoal).not.toContain("Managed .omp asset integrity");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
