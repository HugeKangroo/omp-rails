import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectDocDrift } from "../../src/core/doc-drift.ts";
import { snapshotWorkspace } from "../../src/core/fs.ts";
import { DEFAULT_FLOW_POLICIES, type FlowGraphSpec } from "../../src/core/graph-types.ts";
import { auditProjectKnowledge, summarizeKnowledgeMaintenanceHint } from "../../src/core/knowledge-audit.ts";
import { StageLoopGuard } from "../../src/core/loop-guard.ts";
import { buildWorkspaceOrientation } from "../../src/core/orientation.ts";
import { checkToolCallAllowed } from "../../src/core/policy.ts";
import { resolveNodeEffectiveRole } from "../../src/core/scope.ts";
import { PUBLIC_ENHANCE_SETTING_KEYS, RIGOR_POLICY_DEFAULTS } from "../../src/core/settings.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { ObservedToolCall } from "../../src/core/types.ts";
import { applyMandateMachineChecksToRole } from "../../src/flow/board.ts";
import { classifyDispatchTierHint, classifyTaskExecutionTier } from "../../src/flow/execution-tier.ts";
import { runProjectFastVerifyChecks } from "../../src/flow/fast-verify.ts";
import { validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { classifyBusyUserInput } from "../../src/omp/flow-input-sync.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const BUILTIN_ROLES_DIR = path.join(REPO_ROOT, "roles");
const tempDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("phase102 S3: Cross-Domain Model-Agnostic Harness Benchmark Suite (6 Daily Archetypes)", () => {
  test("Archetype 1 (L0/L1 Read-Only Repo Q&A): orientation + light-tier zero inflation + rejects fabricated line citations while accepting exact evidence", () => {
    const cwd = makeTmp("omp-s3-qa-");
    const globalDir = makeTmp("omp-s3-global1-");
    writeText(path.join(cwd, "package.json"), JSON.stringify({ name: "demo", scripts: { dev: "bun run src/index.ts", test: "bun test" } }, null, 2));
    writeText(path.join(cwd, "Makefile"), "build:\n\techo build\nlint:\n\techo lint\n");
    writeText(path.join(cwd, "src/index.ts"), "export const PORT = 3000;\nconsole.log('ready', PORT);\n");
    writeText(path.join(cwd, "README.md"), "# Demo\nRun `bun run dev`.\n");

    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
    const planner = roles.get("planner")!;
    const baseline = snapshotWorkspace(cwd);

    // 1) Cold-start orientation gives model immediate repo map in <= 1200 chars
    const orientation = buildWorkspaceOrientation(cwd, baseline);
    expect(orientation.length).toBeLessThanOrEqual(1200);
    expect(orientation).toContain("package.json scripts: [dev, test]");
    expect(orientation).toContain("Makefile targets: [build, lint]");

    // 2) Light-path classification avoids 3x multi-agent / heavy blind-critique inflation
    const tier = classifyTaskExecutionTier({ role: planner, changedPaths: [] });
    expect(tier.tier).toBe("light");
    const spec: FlowGraphSpec = {
      version: 1,
      goal: "Find start command",
      nodes: [{ id: "planner", kind: "role", role: "planner", dependsOn: [] }],
      policies: { ...DEFAULT_FLOW_POLICIES },
    };
    expect(classifyDispatchTierHint({ spec, roles: [planner] })).toBe("light_eligible");

    // 3) Secondary-model failure mode: hallucinated out-of-bounds line citation is mechanically rejected
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const m = store.upsertMandate({ goal: "Report start command with exact citation", flowId: "flw-s3-1" });
      const readCalls: ObservedToolCall[] = [
        { toolCallId: "tc-read-1", toolName: "read", touchedPaths: ["package.json", "src/index.ts"], isError: false, summary: "read package.json", timestamp: "2026-12-09T00:00:00.000Z" },
      ];
      expect(() => createAndVerifyHandoff({
        store, role: planner, cwd, mandate: m, baselineSnapshot: baseline, observedCalls: readCalls,
        verdict: "ready", summary: "Run bun run dev",
        verifiedFacts: [{ claim: "Port is 3000", evidenceRef: "src/index.ts:999" }],
      })).toThrow(/Out-of-bounds verifiedFacts line citation/);

      // 4) Clean pass: exact verified line citation passes immediately
      const ho = createAndVerifyHandoff({
        store, role: planner, cwd, mandate: m, baselineSnapshot: baseline, observedCalls: readCalls,
        verdict: "ready", summary: "Run `bun run dev` (starts src/index.ts on port 3000).",
        verifiedFacts: [
          { claim: "dev script runs src/index.ts", evidenceRef: "package.json:1-6" },
          { claim: "PORT is 3000", evidenceRef: "src/index.ts:1-2" },
        ],
      });
      expect(ho.verdict).toBe("ready");
      expect(ho.artifacts.every((a) => a.role === "inspected")).toBe(true);
    } finally {
      store.close();
    }
  });

  test("Archetype 2 (L2 Bugfix + Script-First fastVerifyCommands): catches regression before handoff, deduplicates after fix, skips plain docs & untrusted projects", () => {
    const cwd = makeTmp("omp-s3-bugfix-");
    const globalDir = makeTmp("omp-s3-global2-");
    writeText(path.join(cwd, "src/refund.ts"), "export const canRefund = (amount: number) => amount > 0;\n");
    writeText(path.join(cwd, "scripts/check-refund.ts"), [
      'import { canRefund } from "../src/refund.ts";',
      'if (canRefund(-1) || canRefund(0) || !canRefund(10)) { console.error("REFUND_CHECK_FAILED"); process.exit(1); }',
      'console.log("REFUND_CHECK_OK");',
    ].join("\n") + "\n");
    writeText(path.join(cwd, "docs/notes.md"), "# Notes\n");
    writeText(path.join(cwd, ".omp/plugin-overrides.json"), JSON.stringify({
      settings: {
        "omp-enhance": {
          fastVerifyCommands: [
            { id: "refund-check", when: ["src/**/*.ts"], command: "bun run scripts/check-refund.ts", timeoutSec: 15 },
          ],
        },
      },
    }, null, 2));

    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
    const worker = roles.get("worker")!;
    const before = snapshotWorkspace(cwd);

    // 1) Secondary-model failure mode: introduces regression (accepts 0) and skips running check script
    writeText(path.join(cwd, "src/refund.ts"), "export const canRefund = (amount: number) => amount >= 0;\n");
    const badRes = runProjectFastVerifyChecks({
      cwd, role: worker, verdict: "ready", isProjectTrusted: true, baselineSnapshot: before,
      observedCalls: [{ toolCallId: "tc-edit-1", toolName: "write", touchedPaths: ["src/refund.ts"], isError: false, timestamp: "2026-12-09T00:00:00.000Z" }],
    });
    expect(badRes.ok).toBe(false);
    expect(badRes.failed?.id).toBe("refund-check");
    expect(badRes.failed?.outputTail).toContain("REFUND_CHECK_FAILED");

    // 2) Untrusted project ignores project fastVerifyCommands fail-closed (no untrusted shell exec)
    const untrustedRes = runProjectFastVerifyChecks({
      cwd, role: worker, verdict: "ready", isProjectTrusted: false, baselineSnapshot: before, observedCalls: [],
    });
    expect(untrustedRes.ok).toBe(true);
    expect(untrustedRes.ran.length).toBe(0);

    // 3) Plain doc edit skips src/**/*.ts fastVerify rules cleanly (O(1) light skip)
    const docRes = runProjectFastVerifyChecks({
      cwd, role: worker, verdict: "ready", isProjectTrusted: true, baselineSnapshot: before,
      changedPaths: ["docs/notes.md"], observedCalls: [],
    });
    expect(docRes.ok).toBe(true);
    expect(docRes.ran.length).toBe(0);

    // 4) Fix bug and verify: first run executes script and passes; second call with matching bash observation deduplicates!
    writeText(path.join(cwd, "src/refund.ts"), "export const canRefund = (amount: number) => amount > 0;\n");
    const fixedRun = runProjectFastVerifyChecks({
      cwd, role: worker, verdict: "ready", isProjectTrusted: true, baselineSnapshot: before,
      changedPaths: ["src/refund.ts"], observedCalls: [],
    });
    expect(fixedRun.ok).toBe(true);
    expect(fixedRun.ran[0]?.exitCode).toBe(0);

    const dedupRun = runProjectFastVerifyChecks({
      cwd, role: worker, verdict: "ready", isProjectTrusted: true, baselineSnapshot: before,
      changedPaths: ["src/refund.ts"],
      observedCalls: [
        { toolCallId: "tc-w2", toolName: "write", touchedPaths: ["src/refund.ts"], isError: false, timestamp: "2026-12-09T00:00:00.000Z" },
        { toolCallId: "tc-b2", toolName: "bash", command: "bun run scripts/check-refund.ts", exitCode: 0, isError: false, touchedPaths: [], timestamp: "2026-12-09T00:00:01.000Z" },
      ],
    });
    expect(dedupRun.ok).toBe(true);
    expect(dedupRun.ran[0]?.skippedAlreadyVerified).toBe(true);
  });

  test("Archetype 3 (Ambiguous Prompt Sharpening): classifies ambiguous mutation vs read-only query cleanly and enforces manual-only SOP skills", () => {
    // 1) Busy-input classification distinguishes pure query vs ambiguous/scope-changing input
    expect(classifyBusyUserInput("现在进度怎么样？")).toBe("query");
    expect(classifyBusyUserInput("改一下输出")).not.toBe("query");
    expect(classifyBusyUserInput("把导出格式改成 JSON 且不要动原文件")).not.toBe("query");

    // 2) Built-in thinking SOPs (sharpen / grill-me / interrogate / reframe / unslop / doc-sync) are strictly opt-in
    for (const skillName of ["sharpen", "grill-me", "interrogate", "reframe", "unslop", "doc-sync"]) {
      const text = readFileSync(path.join(REPO_ROOT, "skills", skillName, "SKILL.md"), "utf8");
      expect(text).toContain("disable-model-invocation: true");
    }
  });

  test("Archetype 4 (Data/Script Verification — build-the-lever positive + negative controls): rejects incomplete/paginated JSON claim and accepts verified full coverage", () => {
    const cwd = makeTmp("omp-s3-data-");
    const globalDir = makeTmp("omp-s3-global4-");
    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
    const worker = roles.get("worker")!;
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));

    try {
      const before = snapshotWorkspace(cwd);
      const m = store.upsertMandate({
        goal: "Verify all 4 billing records via script and emit report.json",
        flowId: "flw-s3-data",
        expectedCoverage: [{ filePath: "report.json", arrayPath: "items", keyField: "id", requiredKeys: ["inv-1", "inv-2", "inv-3", "inv-4"] }],
        evidenceContracts: [{ filePath: "report.json", expectedCountField: "expected_total", actualCountField: "checked_count", hasMoreField: "has_more" }],
      });

      const checkedWorker = applyMandateMachineChecksToRole(worker, m, { isContractTarget: true, initialMandateRev: 1 });
      // 1) Negative control (secondary-model shortcut): partial pagination (3/4, has_more=true) with rosy summary MUST fail!
      const partialJson = JSON.stringify({
        expected_total: 4, checked_count: 3, has_more: true,
        items: [{ id: "inv-1", ok: true }, { id: "inv-2", ok: true }, { id: "inv-3", ok: true }],
      }, null, 2);
      writeText(path.join(cwd, "report.json"), partialJson);
      const partialCalls: ObservedToolCall[] = [
        { toolCallId: "tc-run-1", toolName: "bash", command: "bun run verify.ts", exitCode: 0, isError: false, touchedPaths: ["report.json"], outputSnippet: partialJson, timestamp: "2026-12-09T00:00:00.000Z" },
      ];
      expect(() => createAndVerifyHandoff({
        store, role: checkedWorker, cwd, mandate: m, baselineSnapshot: before, observedCalls: partialCalls,
        verdict: "ready", summary: "All 4 billing records checked and passed!", artifactPaths: ["report.json"],
        verifiedFacts: [{ claim: "report.json generated", evidenceRef: "report.json:1" }],
      })).toThrow(/coverage|missing|incomplete|expected_total|has_more|inv-4/i);

      // 2) Positive control: complete 4/4 coverage (has_more=false) passes deterministically
      const fullJson = JSON.stringify({
        expected_total: 4, checked_count: 4, has_more: false,
        items: [{ id: "inv-1", ok: true }, { id: "inv-2", ok: true }, { id: "inv-3", ok: true }, { id: "inv-4", ok: true }],
      }, null, 2);
      writeText(path.join(cwd, "report.json"), fullJson);
      const fullCalls: ObservedToolCall[] = [
        { toolCallId: "tc-run-2", toolName: "bash", command: "bun run verify.ts --all-pages", exitCode: 0, isError: false, touchedPaths: ["report.json"], outputSnippet: fullJson, timestamp: "2026-12-09T00:00:01.000Z" },
      ];
      const okHo = createAndVerifyHandoff({
        store, role: checkedWorker, cwd, mandate: m, baselineSnapshot: before, observedCalls: fullCalls,
        verdict: "ready", summary: "Verified all 4 billing records (4/4, has_more=false).", artifactPaths: ["report.json"],
        verifiedFacts: [{ claim: "4/4 items verified in report.json", evidenceRef: "report.json:1-8" }],
      });
      expect(okHo.verdict).toBe("ready");
    } finally {
      store.close();
    }
  });

  test("Archetype 5 (Project Knowledge & AGENTS.md Governance): zero-cost audit flags drift/bloat/broken links & enforces approval gate on AGENTS.md and .omp/skills/**", () => {
    const cwd = makeTmp("omp-s3-gov-");
    const globalDir = makeTmp("omp-s3-global5-");
    // Bloated AGENTS.md with broken link + root doc sprawl + malformed skill
    const bloatedAgents = ["# Project Rules", "See [Missing](docs/does-not-exist.md).", ...Array.from({ length: 240 }, (_, i) => `- rule ${i}`)].join("\n") + "\n";
    writeText(path.join(cwd, "AGENTS.md"), bloatedAgents);
    writeText(path.join(cwd, "README.md"), "# Repo\n");
    writeText(path.join(cwd, "NOTES_TEMP_1.md"), "sprawl 1\n");
    writeText(path.join(cwd, "NOTES_TEMP_2.md"), "sprawl 2\n");
    writeText(path.join(cwd, "NOTES_TEMP_3.md"), "sprawl 3\n");
    writeText(path.join(cwd, "NOTES_TEMP_4.md"), "sprawl 4\n");
    writeText(path.join(cwd, ".omp/skills/bad-skill/SKILL.md"), "# Missing frontmatter\nJust raw text.\n");

    // 1) Zero-LLM-cost audit flags all 4 governance hygiene issues + produces concise non-blocking hint
    const report = auditProjectKnowledge(cwd);
    const codes = new Set(report.findings.map((f) => f.code));
    expect(codes.has("agents_md_bloated")).toBe(true);
    expect(codes.has("broken_doc_link")).toBe(true);
    expect(codes.has("root_doc_sprawl")).toBe(true);
    expect(codes.has("skill_missing_frontmatter")).toBe(true);
    const hint = summarizeKnowledgeMaintenanceHint(report);
    expect(hint).toBeTruthy();

    // 2) Doc drift puts AGENTS.md in approvalRequiredDocs, never ordinary suggestedDocs
    writeText(path.join(cwd, "scripts/check-all.ts"), "export {};\n");
    const drift = detectDocDrift({
      cwd,
      changedFiles: ["scripts/check-all.ts"],
      isProjectTrusted: true,
      rules: [{ when: ["scripts/**"], docs: ["README.md", "AGENTS.md"] }],
    });
    expect(drift?.suggestedDocs).toContain("README.md");
    expect(drift?.approvalRequiredDocs).toContain("AGENTS.md");

    // 3) AGENTS.md escalates solo tasks to strict tier, and background specialists are physically blocked from .omp/skills/** (and manage_skill)
    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
    const worker = roles.get("worker")!;
    expect(classifyTaskExecutionTier({ role: worker, changedPaths: ["AGENTS.md"] })).toEqual({ tier: "strict", reasons: ["contract_doc"] });
    const blockSkill = checkToolCallAllowed(cwd, worker, { toolName: "write", input: { path: ".omp/skills/auto/SKILL.md", content: "slop" } }, roles, "stage");
    expect(blockSkill.block).toBe(true);
    const blockManageSkill = checkToolCallAllowed(cwd, worker, { toolName: "manage_skill", input: { action: "create", name: "auto" } }, roles, "stage");
    expect(blockManageSkill.block).toBe(true);
  });

  test("Archetype 6 (L3 Secondary-Model Thrash Loop-Guard & algo Tamper-Lock): stops thrashing edits deterministically and locks evaluator across algo workflow phases", () => {
    // 1) Rigor profile derives tighter loop-guard & repair bounds cleanly from the 5 intent-level settings
    expect(PUBLIC_ENHANCE_SETTING_KEYS).toEqual(["defaultRole", "rigor", "brainModel", "workerModel", "flowMaxCostUsd"]);
    expect(RIGOR_POLICY_DEFAULTS.fast.flowMaxRepairRounds).toBe(1);
    expect(RIGOR_POLICY_DEFAULTS.balanced.flowMaxRepairRounds).toBe(2);
    expect(RIGOR_POLICY_DEFAULTS.strict.flowMaxRepairRounds).toBe(3);
    expect(RIGOR_POLICY_DEFAULTS.strict.soloBlindCritiqueMode).toBe("always");

    // 2) Secondary-model edit thrash loop triggers deterministic nudge -> escalate -> stop
    const guard = new StageLoopGuard({ strict: true });
    const failEdit = { toolName: "edit", input: { path: "src/app.ts" }, isError: true, content: "Error: target text not found" };
    expect(guard.observeToolResult(failEdit).severity).toBe("none");
    expect(guard.observeToolResult(failEdit).severity).toBe("nudge");
    expect(guard.observeToolResult(failEdit).severity).toBe("escalate");
    expect(guard.observeToolResult(failEdit).severity).toBe("escalate");
    expect(guard.observeToolResult(failEdit).severity).toBe("stop");

    // 3) algo workflow expands with locked evaluator protection that blocks downstream tamper
    const cwd = makeTmp("omp-s3-algo-");
    const globalDir = makeTmp("omp-s3-global6-");
    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
    const algo = roles.get("algo")!;
    expect(algo).toBeDefined();
    const spec: FlowGraphSpec = {
      version: 1,
      goal: "Optimize model without touching evaluator",
      nodes: [{ id: "algo", kind: "role", role: "algo", dependsOn: [] }],
      policies: { ...DEFAULT_FLOW_POLICIES },
    };
    const val = validateFlowGraph({ spec, roles, isGitRepo: false });
    expect(val.ok).toBe(true);
    const iterNode = val.normalizedSpec!.nodes.find((n) => n.id.includes("__iterate") || n.id.includes("__optimize") || (n.lockedProtected?.length ?? 0) > 0);
    expect(iterNode).toBeDefined();
    expect((iterNode!.lockedProtected?.length ?? 0)).toBeGreaterThan(0);

    const effIter = resolveNodeEffectiveRole(algo, iterNode!);
    expect(effIter.ok).toBe(true);
    if (effIter.ok) {
      // Attempting to modify locked evaluator under algo_work/eval/** is physically blocked!
      const lockedPath = iterNode!.lockedProtected![0]!.replace(/\/\*\*$/, "/score.py").replace(/\*$/, "score.py");
      const tamper = checkToolCallAllowed(cwd, effIter.role, { toolName: "write", input: { path: lockedPath, content: "return 1.0" } }, roles, "stage");
      expect(tamper.block).toBe(true);
    }
  });
});
