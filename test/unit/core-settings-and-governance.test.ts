import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspectChangedGovernance, isGovernanceSensitivePath } from "../../src/core/doc-governance.ts";
import { auditProjectKnowledge } from "../../src/core/knowledge-audit.ts";
import { isReadOnlyInspectionBash, StageLoopGuard } from "../../src/core/loop-guard.ts";
import { buildProjectOrientation } from "../../src/core/orientation.ts";
import { DEFAULT_SETTINGS, getRigorPolicy, loadRailsSettings, resolveModelSpec } from "../../src/core/settings.ts";

describe("core/settings, governance, knowledge-audit & loop-guard", () => {
  test("defaults to assist mode + balanced rigor, respects trust boundary & legacy keys", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-set-"));
    try {
      const lockFile = path.join(dir, "lock.json");
      writeFileSync(lockFile, JSON.stringify({
        settings: { "omp-rails": { mode: "strict_coordinator", rigor: "strict", flowMaxCostUsd: 2.5 } },
      }));
      mkdirSync(path.join(dir, ".omp"), { recursive: true });
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { mode: "off", workerModel: "@smol" } },
      }));

      const defaults = loadRailsSettings({ cwd: dir, pluginLockPath: path.join(dir, "missing.json"), isProjectTrusted: false });
      expect(defaults).toEqual(DEFAULT_SETTINGS);
      expect(defaults.mode).toBe("assist");

      const untrusted = loadRailsSettings({ cwd: dir, pluginLockPath: lockFile, isProjectTrusted: false });
      expect(untrusted.mode).toBe("strict_coordinator");
      expect(untrusted.maxCostUsd).toBe(2.5);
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
      expect(isGovernanceSensitivePath("packages/app/.omp/agents/custom.md")).toBe(true);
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

  test("audits AGENTS.md bloat, broken links, .omp/skills and .omp/agents overlap", () => {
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

      const orient = buildProjectOrientation(dir);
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
      expect(loadRailsSettings({ cwd: dir, pluginLockPath: path.join(dir, "missing.json") }).mode).toBe("assist");
      expect(loadRailsSettings({ cwd: dir, pluginLockPath: path.join(dir, "missing.json"), isProjectTrusted: true }).mode).toBe("assist");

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

  test("StageLoopGuard escalates repeated edit failures, honors repeatThreshold, and blocks chained bash", () => {
    const guard = new StageLoopGuard({ repeatThreshold: 2 });
    // Strict repeatThreshold=2 nudges on 2nd identical read and escalates on 3rd:
    expect(guard.observeToolResult({ toolName: "read", input: { path: "a.ts" }, isError: false, content: "x" }).severity).toBe("none");
    expect(guard.observeToolResult({ toolName: "read", input: { path: "a.ts" }, isError: false, content: "x" }).severity).toBe("nudge");
    expect(guard.observeToolResult({ toolName: "read", input: { path: "a.ts" }, isError: false, content: "x" }).severity).toBe("escalate");

    // Read-only lsp or passing git status must NOT wipe unrelated edit errorHistory:
    const g2 = new StageLoopGuard({ repeatThreshold: 2 });
    const d1 = g2.observeToolResult({ toolName: "edit", input: { path: "src/a.ts" }, isError: true, content: "target not found" });
    g2.observeToolResult({ toolName: "lsp", input: { path: "src/a.ts" }, isError: false, content: "ok" });
    g2.observeToolResult({ toolName: "bash", input: { command: "git status" }, isError: false, content: "clean" });
    const d2 = g2.observeToolResult({ toolName: "edit", input: { path: "src/a.ts" }, isError: true, content: "target not found" });
    const d3 = g2.observeToolResult({ toolName: "edit", input: { path: "src/a.ts" }, isError: true, content: "target not found" });
    expect(d1.severity).toBe("none");
    expect(d2.severity).toBe("nudge");
    expect(d3.severity).toBe("escalate");

    expect(isReadOnlyInspectionBash("bash", { command: "git status" })).toBe(true);
    expect(isReadOnlyInspectionBash("bash", { command: "git branch -D main" })).toBe(false);
    expect(isReadOnlyInspectionBash("bash", { command: "git status\nrm -rf /" })).toBe(false);
    expect(isReadOnlyInspectionBash("bash", { command: "git status & echo hi" })).toBe(false);
  });
});
