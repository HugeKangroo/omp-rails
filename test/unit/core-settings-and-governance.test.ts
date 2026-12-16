import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAssistDelegationGuard, isReadOnlyAssistCall } from "../../src/core/assist-guard.ts";
import { findProjectSpecPath, inspectChangedGovernance, isGovernanceSensitivePath, isSpecDocPath } from "../../src/core/doc-governance.ts";
import { auditProjectKnowledge, summarizeKnowledgeMaintenanceHint } from "../../src/core/knowledge-audit.ts";
import { isReadOnlyInspectionBash, StageLoopGuard } from "../../src/core/loop-guard.ts";
import { buildProjectOrientation } from "../../src/core/orientation.ts";
import { DEFAULT_SETTINGS, getRigorPolicy, listHostModels, loadRailsSettings, modelSupportsImage, resolveModelSpec } from "../../src/core/settings.ts";

describe("core/settings, governance, knowledge-audit & loop-guard", () => {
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

  test("assist reports scheduler state, never infers a launch from CLI success or help text", () => {
    const cwd = process.cwd(), writable = () => true;
    const handoff = (event: object, pending = false) => {
      const guard = createAssistDelegationGuard({}, () => pending);
      guard.afterToolResult("t", { toolName: "edit", input: { path: "a" } }, cwd, writable);
      guard.afterToolResult("t", event, cwd, writable);
      return guard.beforeToolCall("t", { toolName: "write", input: { path: "b" } }, cwd, writable)?.reason;
    };
    const command = (text: string) => ({ toolName: "bash", input: { command: text } });
    expect(handoff(command("dag_control --action resume"), true)).toContain("已有待处理");
    expect(handoff(command("dag_run --help"))).toContain("没有待处理");
    expect(handoff({ ...command("dag_run -j '{}'"), content: "started" })).toContain("没有待处理");
    expect(handoff({ toolName: "dag_run", details: { blocked: true } })).toContain("没有待处理");
    expect(handoff(command("dag_run && pwd"))).toContain("没有待处理");
    expect(handoff(command("dag_control --action status"))).toContain("先核对已有编辑");
    expect(isReadOnlyAssistCall({}, "bash", command("rg 'foo|bar' foo\\ bar | head"))).toBe(true);
    expect(isReadOnlyAssistCall({}, "bash", command("ls x\\ || pwd"))).toBe(false);
    expect(isReadOnlyAssistCall({}, "bash", command("find . -'del'ete"))).toBe(false);
    expect(isReadOnlyAssistCall({}, "bash", command("uniq '' out.txt"))).toBe(false);
  });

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

  test("OMP edits track failures and recovery by the actual file set", () => {
    const guard = new StageLoopGuard({ strict: true });
    const edit = (files: string[], isError = true) => guard.observeToolResult({
      toolName: "edit",
      input: { input: files.map(file => `@@:open ${file}\n@@:find\nx\n@@:rep\ny\n`).join("") },
      isError,
    });
    for (const file of ["a", "b", "c", "d", "e"]) expect(edit([file]).severity).toBe("none");
    expect(edit(["a"]).target).toBe("a");
    edit(["b"], false);
    expect(edit(["b"]).severity).toBe("none");
    expect(edit(["a"]).severity).toBe("escalate");
    edit(["a"], false);
    expect(edit(["a"]).severity).toBe("none");

    guard.reset();
    expect(edit(["a", "b"]).severity).toBe("none");
    expect(edit(["b", "a"]).severity).toBe("nudge");
    edit(["b", "a"], false);
    expect(edit(["a", "b"]).severity).toBe("none");
    expect(edit(["a", "b"]).severity).toBe("nudge");
    expect(edit(["a", "b"]).severity).toBe("escalate");
    expect(edit(["a", "b"]).severity).toBe("escalate");
    expect(edit(["a", "b"]).severity).toBe("stop");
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
    expect(isReadOnlyInspectionBash("bash", { command: 'rg "foo|bar" src/' })).toBe(true);
    expect(isReadOnlyInspectionBash("bash", { command: "git branch new-feature" })).toBe(false);
    expect(isReadOnlyInspectionBash("bash", { command: "git branch -D main" })).toBe(false);
    expect(isReadOnlyInspectionBash("bash", { command: "git status\nrm -rf /" })).toBe(false);
    expect(isReadOnlyInspectionBash("bash", { command: "git status & echo hi" })).toBe(false);

    // Passing unrelated bash command must NOT wipe prior bash test failure streak,
    // and distinct test failures sharing a generic footer must NOT false-trigger loop guard:
    const g3 = new StageLoopGuard({ strict: true });
    expect(g3.observeToolResult({ toolName: "bash", input: { command: "bun test" }, details: { exitCode: 1 }, content: "FAIL auth.test.ts\nerror: script \"test\" exited with code 1" }).severity).toBe("none");
    expect(g3.observeToolResult({ toolName: "bash", input: { command: "bun run typecheck" }, details: { exitCode: 0 }, content: "ok" }).severity).toBe("none");
    expect(g3.observeToolResult({ toolName: "bash", input: { command: "bun test" }, details: { exitCode: 1 }, content: "FAIL auth.test.ts\nerror: script \"test\" exited with code 1" }).severity).toBe("nudge");
    const g4 = new StageLoopGuard({ strict: true });
    expect(g4.observeToolResult({ toolName: "bash", input: { command: "bun test" }, details: { exitCode: 1 }, content: "AssertionError: auth failed\nerror: script \"test\" exited with code 1" }).severity).toBe("none");
    expect(g4.observeToolResult({ toolName: "bash", input: { command: "bun test" }, details: { exitCode: 1 }, content: "AssertionError: billing failed\nerror: script \"test\" exited with code 1" }).severity).toBe("none");

    // Generic high-tool-churn convergence nudge & escalation (tool- and domain-agnostic, never falsely stops varied progress):
    const g5 = new StageLoopGuard({ convergenceNudgeAt: 5 });
    const results = Array.from({ length: 26 }, (_, idx) =>
      g5.observeToolResult({ toolName: "eval", input: { code: `step_${idx}` }, isError: false, content: `ok_${idx}` }),
    );
    expect(results[3]!.severity).toBe("none");
    expect(results[4]!.severity).toBe("nudge");
    expect(results[4]!.kind).toBe("high_tool_churn");
    expect(results[24]!.severity).toBe("escalate");
    expect(results[24]!.kind).toBe("high_tool_churn");
    expect(results.every((r) => r.severity !== "stop")).toBe(true);
    g5.reset();
    expect(g5.observeToolResult({ toolName: "eval", input: { code: "fresh" }, isError: false, content: "ok" }).severity).toBe("none");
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

  test("protects SPEC.md / docs/SPEC.md, discovers safely, and emits proactive specHint only when appropriate", () => {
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

      // No SPEC yet: 2 code files stays quiet; >=3 code files gives gentle starter-spec nudge:
      expect(findProjectSpecPath(dir)).toBeNull();
      const small = inspectChangedGovernance({ cwd: dir, changedFiles: ["src/a.ts", "src/b.ts"], isProjectTrusted: true });
      expect(small.specHint).toBeUndefined();
      const bigger = inspectChangedGovernance({ cwd: dir, changedFiles: ["src/a.ts", "src/b.ts", "src/c.ts"], isProjectTrusted: true });
      expect(bigger.specHint).toContain("尚无 SPEC.md / docs/SPEC.md");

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
      expect(buildProjectOrientation(dir)).toContain("docs/SPEC.md");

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
      expect(summarizeKnowledgeMaintenanceHint(audit)).toContain("doc_oversized(4)");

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
          expect(buildProjectOrientation(lowerDir)).toContain("spec.md");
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

  test("detects model image capability, scopes starter specHint to source-code files & guards identical eval/MCP loops", () => {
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

      const codeGov = inspectChangedGovernance({
        cwd: dir,
        changedFiles: ["src/a.ts", "src/b.ts", "src/c.ts"],
        isProjectTrusted: true,
      });
      expect(codeGov.specHint).toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const evalGuard = new StageLoopGuard({ repeatThreshold: 3 });
    expect(evalGuard.observeToolResult({ toolName: "eval", input: { code: "1+1" }, content: "2" }).severity).toBe("none");
    expect(evalGuard.observeToolResult({ toolName: "eval", input: { code: "1+1" }, content: "2" }).severity).toBe("none");
    const evalNudge = evalGuard.observeToolResult({ toolName: "eval", input: { code: "1+1" }, content: "2" });
    expect(evalNudge.severity).toBe("nudge");
    expect(evalNudge.kind).toBe("redundant_read_loop");
    const evalEsc = evalGuard.observeToolResult({ toolName: "eval", input: { code: "1+1" }, content: "2" });
    expect(evalEsc.severity).toBe("escalate");
    expect(evalEsc.kind).toBe("redundant_read_loop");

    // Varied args on eval and repeated wait calls do NOT trip redundant_read_loop:
    const variedGuard = new StageLoopGuard({ repeatThreshold: 3 });
    for (let i = 0; i < 4; i += 1) {
      expect(variedGuard.observeToolResult({ toolName: "eval", input: { code: `step(${i})` }, content: "ok" }).severity).toBe("none");
    }
    for (let i = 0; i < 5; i += 1) {
      expect(variedGuard.observeToolResult({ toolName: "wait", input: { ms: 1000 }, content: "ok" }).severity).toBe("none");
    }

    // Identical MCP tool calls also trigger redundant_read_loop:
    const mcpGuard = new StageLoopGuard({ repeatThreshold: 3 });
    expect(mcpGuard.observeToolResult({ toolName: "mcp_blender_scene", input: { id: "main" }, content: "{}" }).severity).toBe("none");
    expect(mcpGuard.observeToolResult({ toolName: "mcp_blender_scene", input: { id: "main" }, content: "{}" }).severity).toBe("none");
    const mcpNudge = mcpGuard.observeToolResult({ toolName: "mcp_blender_scene", input: { id: "main" }, content: "{}" });
    expect(mcpNudge.severity).toBe("nudge");
    expect(mcpNudge.kind).toBe("redundant_read_loop");

    // P1-5: Long scripts sharing >=160-char preamble do NOT collide, stateful pagination with changing output does NOT false-trip, and patch/notebook_edit reset read loops:
    const longGuard = new StageLoopGuard({ repeatThreshold: 3 });
    const preamble = "import bpy\n" + "# setup camera lighting scene material pipeline ".repeat(4);
    for (let i = 0; i < 4; i += 1) {
      expect(longGuard.observeToolResult({ toolName: "eval", input: { code: `${preamble}\nrender(${i})` }, content: "ok" }).severity).toBe("none");
    }
    const pageGuard = new StageLoopGuard({ repeatThreshold: 3 });
    for (let p = 1; p <= 5; p += 1) {
      expect(pageGuard.observeToolResult({ toolName: "browser_click", input: { selector: ".next" }, content: `navigated page ${p}` }).severity).toBe("none");
      expect(pageGuard.observeToolResult({ toolName: "browser_screenshot", input: {}, content: `shot-${p}.png` }).severity).toBe("none");
    }
    const patchGuard = new StageLoopGuard({ repeatThreshold: 3 });
    for (let i = 0; i < 4; i += 1) {
      expect(patchGuard.observeToolResult({ toolName: "patch", input: { path: "a.ts", patch: "@@..." }, content: "patched" }).severity).toBe("none");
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
});
