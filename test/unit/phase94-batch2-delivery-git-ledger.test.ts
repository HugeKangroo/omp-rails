import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotWorkspace } from "../../src/core/fs.ts";
import type { FlowGraphSpec, FlowMachineState } from "../../src/core/graph-types.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { HandoffEnvelope, ObservedToolCall } from "../../src/core/types.ts";
import { isNodeValidlyReused } from "../../src/flow/board.ts";
import { readUndo } from "../../src/flow/change-refs.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { createInitialFlowState } from "../../src/flow/machine.ts";
import { completedStageEnvelopes, projectSnapshotVerification } from "../../src/flow/outcome-projection.ts";
import { publishChanges } from "../../src/flow/publication.ts";
import type { RoleSessionRunner } from "../../src/flow/stage-runner.ts";
import { aggregatePendingVerification } from "../../src/flow/verification-ledger.ts";
import { createGitWorktreeManager } from "../../src/flow/worktree.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(cwd: string): string {
  execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd, stdio: "ignore" });
  writeFileSync(path.join(cwd, "shared.txt"), "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10\n", "utf8");
  execFileSync("git", ["add", "."], { cwd, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd, stdio: "ignore" });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
}

describe("Phase 94 (Batch 2): Git 3-Way Delivery, Resolution, Undo Safety, Reuse & Verification Ledger", () => {
  test("2A: clean 3-way Git auto-merge of disjoint hunks in same file succeeds end-to-end", async () => {
    const cwd = makeTempDir("b2-3way-");
    initGitRepo(cwd);
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    cleanups.push(() => store.close());
    const roles = discoverRoles({ cwd, builtinRolesDir: BUILTIN_ROLES_DIR, globalRolesDir: path.join(cwd, "none") });
    const mandate = store.upsertMandate({ goal: "Edit top and bottom of shared.txt in parallel", flowId: "flw-3way" });

    const spec: FlowGraphSpec = {
      version: 1, goal: mandate.goal, preset: "custom",
      nodes: [
        { id: "top", kind: "role", role: "worker", dependsOn: [], workspace: "worktree" },
        { id: "bottom", kind: "role", role: "worker", dependsOn: [], workspace: "worktree" },
        { id: "join", kind: "merge", dependsOn: ["top", "bottom"], merge: { sourceNodeIds: ["top", "bottom"], landingMode: "apply" } },
      ],
      policies: { maxConcurrency: 2, maxRepairRounds: 1, workspaceStrategy: "auto_worktree", pauseOnWaitingInput: "whole_flow", enableSessionReuse: false, soloBlindCritiqueMode: "off" },
    };
    const val = validateFlowGraph({ spec, roles, isGitRepo: true });
    expect(val.ok).toBe(true);
    const worktreeManager = createGitWorktreeManager();

    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        const p = path.join(stepCtx.cwd, "shared.txt");
        const cur = readFileSync(p, "utf8");
        const next = stepCtx.nodeId === "top"
          ? cur.replace("line1\n", "TOP-EDITED\n")
          : cur.replace("line10\n", "BOTTOM-EDITED\n");
        writeFileSync(p, next, "utf8");
        // Also leave an un-gitignored cache file under dist/ (in DEFAULT_SKIP_DIRS) -> must NOT block delivery!
        mkdirSync(path.join(stepCtx.cwd, "dist"), { recursive: true });
        writeFileSync(path.join(stepCtx.cwd, "dist/bundle.tmp"), "cache", "utf8");
        const call: ObservedToolCall = { toolCallId: `e-${stepCtx.nodeId}`, toolName: "edit", isError: false, touchedPaths: ["shared.txt"], timestamp: new Date().toISOString() };
        const env = createAndVerifyHandoff({
          store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
          toTarget: stepCtx.toTarget, verdict: "ready", summary: `Updated ${stepCtx.nodeId}`,
          artifactPaths: ["shared.txt"], baselineSnapshot: stepCtx.beforeSnapshot, observedCalls: [call],
        });
        return { envelope: env, observedCalls: [call], assistantText: "ok", usage: null };
      },
    };

    const res = await executeFlowGraph({ cwd, store, flowId: "flw-3way", mandate, spec, validation: val, roles, runner, worktreeManager });
    expect(res.status, res.reason).toBe("completed");
    const finalText = readFileSync(path.join(cwd, "shared.txt"), "utf8");
    expect(finalText).toContain("TOP-EDITED");
    expect(finalText).toContain("BOTTOM-EDITED");
  });

  test("2A: read followed by bash mutation on same file is attributed to the writer, not externalConcurrentSet", () => {
    const cwd = makeTempDir("b2-read-bash-");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    cleanups.push(() => store.close());
    const roles = discoverRoles({ cwd, builtinRolesDir: BUILTIN_ROLES_DIR, globalRolesDir: path.join(cwd, "none") });
    const worker = roles.get("worker")!;
    const mandate = store.upsertMandate({ goal: "Format app.ts via bash", flowId: "flw-rb" });
    writeFileSync(path.join(cwd, "app.ts"), "export const x=1;\n", "utf8");
    const before = snapshotWorkspace(cwd);
    const oldSha = before.get("app.ts")!.sha256;
    // Simulate read then bash formatter (bash touchedPaths empty)
    writeFileSync(path.join(cwd, "app.ts"), "export const x = 1;\n", "utf8");
    const calls: ObservedToolCall[] = [
      { toolCallId: "r1", toolName: "read", isError: false, touchedPaths: ["app.ts"], readDigests: { "app.ts": oldSha }, timestamp: new Date().toISOString() },
      { toolCallId: "b1", toolName: "bash", isError: false, touchedPaths: [], command: "prettier -w app.ts", exitCode: 0, timestamp: new Date().toISOString() },
    ];
    const env = createAndVerifyHandoff({
      store, role: worker, cwd, mandate, toTarget: "user", verdict: "ready",
      summary: "Formatted app.ts", baselineSnapshot: before, observedCalls: calls,
    });
    expect(env.artifacts.some((a) => a.path === "app.ts" && a.role === "changed")).toBe(true);
    expect(env.openRisks.some((r) => r.includes("during read-only turn"))).toBe(false);
  });

  test("2B: conflict resolution accepts Markdown ======= underlines, trailing spaces, and stray untracked files", async () => {
    const cwd = makeTempDir("b2-res-md-");
    initGitRepo(cwd);
    writeFileSync(path.join(cwd, "doc.md"), "Title\n=======\n\nBody\n", "utf8");
    execFileSync("git", ["add", "doc.md"], { cwd, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "add doc"], { cwd, stdio: "ignore" });

    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    cleanups.push(() => store.close());
    const roles = discoverRoles({ cwd, builtinRolesDir: BUILTIN_ROLES_DIR, globalRolesDir: path.join(cwd, "none") });
    const mandate = store.upsertMandate({ goal: "Resolve doc.md conflict", flowId: "flw-resmd" });
    const spec: FlowGraphSpec = {
      version: 1, goal: mandate.goal, preset: "custom",
      nodes: [
        { id: "a", kind: "role", role: "worker", dependsOn: [], workspace: "worktree" },
        { id: "b", kind: "role", role: "worker", dependsOn: [], workspace: "worktree" },
        { id: "m", kind: "merge", dependsOn: ["a", "b"], merge: { sourceNodeIds: ["a", "b"], landingMode: "apply", resolverRoleId: "worker" } },
      ],
      policies: { maxConcurrency: 2, maxRepairRounds: 1, workspaceStrategy: "auto_worktree", pauseOnWaitingInput: "whole_flow", enableSessionReuse: false, soloBlindCritiqueMode: "off" },
    };
    const val = validateFlowGraph({ spec, roles, isGitRepo: true });
    const worktreeManager = createGitWorktreeManager();

    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        const p = path.join(stepCtx.cwd, "doc.md");
        if (stepCtx.nodeId === "a" || stepCtx.nodeId === "b") {
          writeFileSync(p, `Title\n=======\n\nBody-${stepCtx.nodeId}   \n`, "utf8");
          const c: ObservedToolCall = { toolCallId: `w-${stepCtx.nodeId}`, toolName: "write", isError: false, touchedPaths: ["doc.md"], timestamp: new Date().toISOString() };
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: stepCtx.toTarget, verdict: "ready", summary: stepCtx.nodeId,
            artifactPaths: ["doc.md"], baselineSnapshot: stepCtx.beforeSnapshot, observedCalls: [c],
          });
          return { envelope: env, observedCalls: [c], assistantText: "ok", usage: null };
        }
        // Resolver writes clean merged Markdown WITH ======= heading underline, trailing space, AND stray scratch file!
        writeFileSync(p, "Title\n=======\n\nBody-a + Body-b   \n", "utf8");
        writeFileSync(path.join(stepCtx.cwd, "scratch.tmp"), "temp-note", "utf8");
        const sha = snapshotWorkspace(stepCtx.cwd).get("doc.md")!.sha256;
        const calls: ObservedToolCall[] = [
          { toolCallId: "w-res", toolName: "write", isError: false, touchedPaths: ["doc.md"], writtenDigests: { "doc.md": sha }, timestamp: new Date().toISOString() },
          { toolCallId: "r-res", toolName: "read", isError: false, touchedPaths: ["doc.md"], readDigests: { "doc.md": sha }, timestamp: new Date().toISOString() },
        ];
        const env = createAndVerifyHandoff({
          store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
          toTarget: stepCtx.toTarget, verdict: "ready", summary: "Resolved doc.md",
          artifactPaths: ["doc.md"], resolutionConflicts: stepCtx.resolutionConflicts,
          baselineSnapshot: stepCtx.beforeSnapshot, observedCalls: calls,
        });
        return { envelope: env, observedCalls: calls, assistantText: "resolved", usage: null };
      },
    };

    const paused = await executeFlowGraph({ cwd, store, flowId: "flw-resmd", mandate, spec, validation: val, roles, runner, worktreeManager });
    expect(paused.status).toBe("waiting_input");
    const done = await executeFlowGraph({
      cwd, store, flowId: "flw-resmd", mandate, spec, validation: val, roles, runner, worktreeManager,
      initialState: paused.finalState, resumeReplyText: "合并两处修改",
    });
    expect(done.status, done.reason).toBe("completed");
    expect(readFileSync(path.join(cwd, "doc.md"), "utf8")).toContain("Body-a + Body-b");
    expect(existsSync(path.join(cwd, "scratch.tmp"))).toBe(false);
  });

  test("2B: pre-apply verification abort cleans up applying undo receipt without poisoning subsequent flows", () => {
    const cwd = makeTempDir("b2-undo-abort-");
    const base = initGitRepo(cwd);
    const baseIdx = execFileSync("git", ["write-tree"], { cwd, encoding: "utf8" }).trim();
    execFileSync("git", ["checkout", "-b", "cand"], { cwd, stdio: "ignore" });
    writeFileSync(path.join(cwd, "shared.txt"), "changed\n", "utf8");
    execFileSync("git", ["add", "shared.txt"], { cwd, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "cand"], { cwd, stdio: "ignore" });
    const cand = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
    execFileSync("git", ["checkout", "main"], { cwd, stdio: "ignore" });

    let checks = 0;
    const aborted = publishChanges({
      cwd, flowId: "flw-abort", baseRef: base, commitSha: cand, baseIndexRef: baseIdx,
      authorize: () => {
        checks += 1;
        // Fail on the 3rd verify (inside try, right AFTER beginApply and BEFORE apply() writes anything)
        if (checks >= 3) throw new Error("mandate revised concurrently");
      },
    });
    expect(aborted.ok).toBe(false);
    expect(aborted.mainWorkspaceModified).toBe(false);
    // Undo receipt MUST NOT remain stuck in phase:"applying"
    expect(readUndo(cwd, "flw-abort")).toBeUndefined();

    // A subsequent flow touching the same file MUST succeed cleanly!
    const ok = publishChanges({ cwd, flowId: "flw-next", baseRef: base, commitSha: cand, baseIndexRef: baseIdx });
    expect(ok.ok, ok.error).toBe(true);
    expect(readFileSync(path.join(cwd, "shared.txt"), "utf8")).toBe("changed\n");
  });

  test("2B: isNodeValidlyReused checks worktreePath/verificationCwd and rejects JSON->CSV & uppercase->lowercase swaps", () => {
    const mainCwd = makeTempDir("b2-reuse-main-");
    const wtCwd = makeTempDir("b2-reuse-wt-");
    writeFileSync(path.join(wtCwd, "out.json"), '{"v":1}\n', "utf8");
    const sha = snapshotWorkspace(wtCwd).get("out.json")!.sha256;

    const roles = discoverRoles({ cwd: mainCwd, builtinRolesDir: BUILTIN_ROLES_DIR, globalRolesDir: path.join(mainCwd, "none") });
    const spec = compileLinearChain([roles.get("worker")!], "Output report");
    const val = validateFlowGraph({ spec, roles, isGitRepo: false });
    const mkState = (fromGoal: string, toGoal: string): FlowMachineState => {
      const s = createInitialFlowState({ flowId: "flw-r", mandateId: "m1", cwd: mainCwd, spec, validation: val, nowIso: new Date().toISOString() });
      s.nodes.worker!.worktreePath = wtCwd;
      s.reuseAttestations = [{
        nodeId: "worker", fromRev: 1, toRev: 2, reason: "reused", artifactShas: { "out.json": sha }, fromGoal, toGoal,
      }];
      return s;
    };

    // File exists ONLY in wtCwd (not mainCwd) -> MUST pass!
    expect(isNodeValidlyReused(mkState("Output totals in out.json", "Output totals in out.json with USD prefix"), "worker", 2)).toBe(true);
    // Semantic format / casing changes MUST NOT be falsely reused!
    expect(isNodeValidlyReused(mkState("Output totals as JSON", "Output totals as CSV"), "worker", 2)).toBe(false);
    expect(isNodeValidlyReused(mkState("Output in uppercase", "Output in lowercase"), "worker", 2)).toBe(false);
    expect(isNodeValidlyReused(mkState("按全大写输出", "按全小写输出"), "worker", 2)).toBe(false);
  });

  test("2C: completedStageEnvelopes keeps rev-2 r0 after rev-1 r2, and supersedesCheckId cannot erase independent verifier failures", () => {
    const base = {
      mandateId: "m1", parentHandoffId: null, toTarget: "user" as const, verdict: "ready" as const,
      summary: "ok", artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null,
      observedUsage: null, createdAt: new Date().toISOString(),
    };
    const rev1R2: HandoffEnvelope = {
      ...base, id: "h-r1", mandateRev: 1, fromRole: "worker", stageId: "step-3-r2-worker",
      verificationScope: { checked: [], unchecked: ["old-rev-gap"] },
    };
    const rev2R0: HandoffEnvelope = {
      ...base, id: "h-r2", mandateRev: 2, fromRole: "worker", stageId: "step-4-r0-worker",
      verificationScope: { checked: ["new-rev-ok"], unchecked: [] },
    };
    const kept = completedStageEnvelopes([
      { stageId: "step-3-r2-worker", envelope: rev1R2 },
      { stageId: "step-4-r0-worker", envelope: rev2R0 },
    ]);
    expect(kept.map((e) => e.id)).toEqual(["h-r1", "h-r2"]);
    const proj = projectSnapshotVerification({
      status: "completed",
      stages: [
        { stageId: "step-3-r2-worker", envelope: rev1R2 },
        { stageId: "step-4-r0-worker", envelope: rev2R0 },
      ],
    });
    expect(proj.pending).toEqual([]);
    expect(proj.checked).toContain("new-rev-ok");

    // Non-independent writer cannot erase QA's failed check via supersedesCheckId!
    const art = { path: "app.ts", sha256: "deadbeef", byteSize: 10, role: "changed" as const };
    const qaFail: HandoffEnvelope = {
      ...base, id: "h-qa", mandateRev: 1, fromRole: "qa", nodeId: "qa", artifacts: [art],
      verificationScope: { checked: [], checks: [{ id: "unit_suite", status: "failed", artifactPath: "app.ts", detail: "2 assertions failed" }] },
    };
    const writerSpoof: HandoffEnvelope = {
      ...base, id: "h-w", mandateRev: 1, fromRole: "worker", nodeId: "worker", artifacts: [art],
      verificationScope: { checked: ["unit_suite"], checks: [{ id: "unit_suite", status: "passed", artifactPath: "app.ts", supersedesCheckId: "unit_suite" }] },
    };
    const ledger = aggregatePendingVerification([qaFail, writerSpoof], { independentRoles: new Set(["qa", "reviewer", "verifier"]) });
    expect(ledger.failedChecks.some((c) => c.id === "unit_suite" && c.verifierId === "qa")).toBe(true);
  });
});
