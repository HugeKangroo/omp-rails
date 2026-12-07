import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { clearDiagnosticsForTest, summarizeRecentDiagnostics } from "../../src/core/diagnostics.ts";
import { isValidExecutionEvidence, TurnTracker } from "../../src/core/policy.ts";
import { mutateSnapshotForCancel, mutateSnapshotForInterrupt } from "../../src/core/store-schema.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { RoleSpec } from "../../src/core/types.ts";
import { evaluateCheckAssertions } from "../../src/flow/check-assertions.ts";
import { classifyTestCall } from "../../src/flow/evidence.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createInitialFlowState } from "../../src/flow/machine.ts";
import { checkStageSubagentQuota, planBatch } from "../../src/flow/swarm-batch.ts";
import { runWithSessionSupervisor } from "../../src/jobs/supervisor.ts";
import { executeSpawnSubagentsBatch } from "../../src/omp/session-delegation.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const cleanup: Array<() => void> = [];
afterEach(() => {
  clearDiagnosticsForTest();
  while (cleanup.length) cleanup.pop()!();
});

function makeDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("C1: unified sub-delegation admission blocks unsatisfiable targets in planBatch/spawn_subagents and shares fanout quota across work_package + batch", async () => {
  const cwd = makeDir("p79-c1-");
  const globalDir = makeDir("p79-c1-g-");
  const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
  const reviewer = roles.get("reviewer")!;
  const verifier = roles.get("verifier")!;
  const worker = roles.get("worker")!;

  const spec = compileLinearChain([worker], "Coordinate tasks", { soloBlindCritiqueMode: "off" });
  const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
  const state = createInitialFlowState({
    flowId: "f-c1", mandateId: "m-c1", cwd, spec, validation,
    roleSnapshots: { worker, reviewer, verifier }, nowIso: new Date().toISOString(),
  });
  const baseHandoff = {
    id: "ho-up", mandateId: "m-c1", mandateRev: 1, parentHandoffId: null, fromRole: "worker", toTarget: "verifier",
    verdict: "ready" as const, summary: "check", artifacts: [], verifiedFacts: [], openRisks: [],
    feedbackForUpstream: null, observedUsage: null, createdAt: new Date().toISOString(),
  };

  // Read-only reviewer cannot spawn verifier (requires bash) via planBatch!
  const rejectedBatch = planBatch(
    state,
    { requesterNodeId: "worker", tasks: [{ role: verifier, brief: "run tests" }], join: "all", upstreamHandoff: baseHandoff },
    reviewer, 1, false,
  );
  expect(rejectedBatch.ok).toBe(false);
  if (!rejectedBatch.ok) expect(rejectedBatch.error).toContain("cannot satisfy target exit contract");

  // Read-only reviewer also fails fast at executeSpawnSubagentsBatch entry!
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "c1.sqlite"));
  cleanup.push(() => store.close());
  const mandate = store.upsertMandate({ goal: "Review", flowId: "f-c1" });
  const toolRes = await executeSpawnSubagentsBatch({
    cur: {
      stepCtx: {
        cwd, store, role: reviewer, mandate, epistemicItems: [], upstreamHandoff: null,
        toTarget: "user", flowId: "f-c1", nodeId: "rev", conditioningPrompt: "", taskPrompt: "",
        delegateSubagentBatch: async () => { throw new Error("should not reach delegateSubagentBatch"); },
      },
      childTracker: new TurnTracker(), baselineSnap: null, baselineConfigSnap: null, stageId: "s1",
      turnStartMessageIndex: 0, stageStartedJobIds: new Set(), submittedEnvelope: null, boundaryViolations: [],
      touchActivity: () => {}, activeConsultation: null, consultations: [], visionCapable: null,
    },
    roles,
    consultationDepth: 0,
    params: { tasks: [{ role: "verifier", brief: "run bash tests" }], join: "all" },
  });
  expect(toolRes.isError).toBe(true);
  expect(String(toolRes.payload.error)).toContain("cannot satisfy target exit contract");

  // Positive control: writable worker CAN spawn verifier via planBatch!
  const allowedBatch = planBatch(
    state,
    { requesterNodeId: "worker", tasks: [{ role: verifier, brief: "run tests" }], join: "all", upstreamHandoff: baseHandoff },
    worker, 1, false,
  );
  expect(allowedBatch.ok).toBe(true);

  // Unified fanout quota counts BOTH standalone work_packages and swarm batches together (maxFanout=3)
  state.workPackages = {
    "wp-1-rev": {
      id: "wp-1-rev", requesterNodeId: "worker", targetRoleId: "reviewer", brief: "pkg1",
      nodeIds: ["wp-1-rev"], terminalNodeIds: ["wp-1-rev"], initialHandoff: baseHandoff,
      status: "completed", createdAt: new Date().toISOString(),
    },
    "wp-2-batch": {
      id: "wp-2-batch", requesterNodeId: "worker", targetRoleId: "reviewer,verifier", joinPolicy: "all",
      batch: { taskIds: ["wp-2-1-rev", "wp-2-2-ver"], fingerprint: "fp", requesterRound: 0 },
      brief: "batch", nodeIds: ["wp-2-1-rev", "wp-2-2-ver"], terminalNodeIds: ["wp-2-1-rev", "wp-2-2-ver"],
      initialHandoff: baseHandoff, status: "completed", createdAt: new Date().toISOString(),
    },
  };
  // 1 standalone work_package + 2 batch tasks = 3 allocated -> adding 1 more exceeds maxFanout=3!
  const over = checkStageSubagentQuota({ state, requesterNodeId: "worker", additionalTasks: 1, maxFanout: 3, currentRev: 1, currentRound: 0 });
  expect(over.ok).toBe(false);
  // Replacing wp-1-rev (ignorePackageId) stays within quota (2 + 1 = 3 <= 3)!
  const repl = checkStageSubagentQuota({ state, requesterNodeId: "worker", additionalTasks: 1, maxFanout: 3, currentRev: 1, currentRound: 0, ignorePackageId: "wp-1-rev" });
  expect(repl.ok).toBe(true);
});

test("C2: long command output tail eliminates 239-char failure & JSON assertion blindness, read-only enhance_job is never execution evidence, and nonGoals pruning is script-agnostic", () => {
  const cwd = makeDir("p79-c2-");
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "c2.sqlite"));
  cleanup.push(() => store.close());
  const tracker = new TurnTracker();
  tracker.beginTurn(cwd, false);

  // 1) Long test output (>400 chars) with passing prefix and "2 fail" at tail -> MUST classify as failed!
  const longFailOut = `${"✓ passing test line\n".repeat(30)}\n 30 pass\n 2 fail\n`;
  tracker.recordToolExecutionStart("bash", { command: "bun test test/unit" }, "c-fail-tail");
  const failCall = tracker.recordToolExecutionEnd(cwd, {
    toolCallId: "c-fail-tail", toolName: "bash",
    result: { content: [{ type: "text", text: longFailOut }], details: { exitCode: 0 } },
  });
  expect(failCall.outputSnippet?.length).toBe(240);
  expect(failCall.outputShowedFailure).toBe(true);
  expect(failCall.outputTail).toContain("2 fail");
  expect(classifyTestCall(failCall, store).kind).toBe("failed");

  // 2) Long command output (>400 chars) with JSON result at the tail -> evaluateCheckAssertions parses it!
  const longJsonOut = `${"INFO running benchmark step...\n".repeat(25)}\n{"accuracy": 0.94, "status": "ok"}\n`;
  tracker.recordToolExecutionStart("bash", { command: "python3 bench.py" }, "c-json-tail");
  const jsonCall = tracker.recordToolExecutionEnd(cwd, {
    toolCallId: "c-json-tail", toolName: "bash",
    result: { content: [{ type: "text", text: longJsonOut }], details: { exitCode: 0 } },
  });
  const assertRes = evaluateCheckAssertions({
    cwd,
    assertions: [{ id: "acc", command: "python3 bench.py", field: "accuracy", op: "gte", value: 0.9, required: true }],
    observedCalls: [jsonCall],
  });
  expect(assertRes.failures).toHaveLength(0);
  expect(assertRes.pending).toHaveLength(0);
  expect(assertRes.checks[0]?.status).toBe("passed");
  expect(assertRes.checks[0]?.observedValue).toBe(0.94);

  // 3) Read-only enhance_job(list / tail / cancel) must NOT count as valid execution evidence, while terminal watch DOES!
  for (const action of ["list", "tail", "cancel"] as const) {
    const call = tracker.recordToolExecutionEnd(cwd, {
      toolCallId: `j-${action}`, toolName: "enhance_job", args: { action },
      result: { content: [{ type: "text", text: JSON.stringify({ jobs: [] }) }] },
    });
    expect(call.exitCode).toBeNull();
    expect(isValidExecutionEvidence("enhance_job", false, call)).toBe(false);
  }
  const completedWatch = tracker.recordToolExecutionEnd(cwd, {
    toolCallId: "j-watch-done", toolName: "enhance_job", args: { action: "watch", jobId: "job-1" },
    result: { content: [{ type: "text", text: JSON.stringify({ job: { jobId: "job-1", status: "completed", exitCode: 0, executionTreeFingerprint: "fp1" } }) }] },
  });
  expect(completedWatch.exitCode).toBe(0);
  expect(isValidExecutionEvidence("enhance_job", false, completedWatch)).toBe(true);

  // 4) Generalized script-agnostic nonGoals constraint pruning (no hardcoded proof.py!)
  const m1 = store.upsertMandate({
    goal: "Deploy staging and prod",
    constraints: ["Must run scripts/deploy.sh prod", "Must run scripts/deploy.sh staging", "Do not edit scripts/deploy.sh"],
  });
  const m2 = store.reviseMandate({
    mandateId: m1.id,
    nonGoals: ["Do not run scripts/deploy.sh prod or produce dist/prod.zip"],
  }).mandate;
  expect(m2.constraints.some((c) => c.includes("Must run scripts/deploy.sh prod"))).toBe(false);
  expect(m2.constraints.some((c) => c.includes("Must run scripts/deploy.sh staging"))).toBe(true);
  expect(m2.constraints.some((c) => c.includes("Do not edit scripts/deploy.sh"))).toBe(true);
});

test("C3: getProjectFlowLease(flowId) never bleeds another flow's lease, corrupt snapshot JSON fails closed, and supervisor records hook diagnostics", async () => {
  const cwd = makeDir("p79-c3-");
  const dbPath = path.join(cwd, ".omp-enhance", "c3.sqlite");
  const store = new EnhanceStore(dbPath);
  cleanup.push(() => store.close());

  // 1) Cross-flow lease bleed fix: flow-B holds active_flow; querying flow-A must return null!
  store.acquireScopedFlowLease("flow-B", "write_main");
  expect(store.getProjectFlowLease("flow-B")?.flowId).toBe("flow-B");
  expect(store.getProjectFlowLease()?.flowId).toBe("flow-B");
  expect(store.getProjectFlowLease("flow-A")).toBeNull();

  // 2) Corrupt snapshot JSON fails closed instead of silently overwriting with {}
  expect(() => mutateSnapshotForInterrupt("{corrupt json", new Date().toISOString())).toThrow(/Corrupt flow snapshot_json/);
  expect(() => mutateSnapshotForCancel("{corrupt json", new Date().toISOString())).toThrow(/Corrupt flow snapshot_json/);

  const m = store.upsertMandate({ goal: "Original", flowId: "flow-corrupt" });
  store.saveFlowCheckpoint({
    flowId: "flow-corrupt", mandateId: m.id, goal: "Original", roleChain: ["worker"],
    status: "interrupted", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
    snapshotJson: JSON.stringify({ flowId: "flow-corrupt", goal: "Original", status: "interrupted" }),
    updatedAt: new Date().toISOString(),
  });
  store.close();
  const rawDb = new Database(dbPath);
  rawDb.query("UPDATE flow_runs SET snapshot_json = '{not valid json' WHERE flow_id = 'flow-corrupt'").run();
  rawDb.close();

  const store2 = new EnhanceStore(dbPath);
  cleanup.push(() => store2.close());
  expect(() => store2.updateFlowRunGoal("flow-corrupt", "New Goal")).toThrow(/Corrupt flow snapshot_json/);

  // 3) Supervisor records diagnostics instead of silent catch when evaluatePulse or onAbort throws
  const supRole: RoleSpec = {
    id: "supervisor", name: "Supervisor", description: "sup", internal: true,
    stance: "monitor", method: [], permissions: { writable: [], protected: ["**"] },
    exit: { requireToolEvidence: false, criteria: [] }, source: "builtin", filePath: "", contentSha256: "s",
  };
  let evalCount = 0;
  let releaseRun!: () => void;
  const runBlocked = new Promise<void>((r) => { releaseRun = r; });
  const supRes = await runWithSessionSupervisor({
    supervisorRole: supRole,
    goal: "test",
    initialDelayMs: 5,
    minIntervalMs: 5,
    maxIntervalMs: 20,
    inspector: {
      async evaluatePulse() {
        evalCount += 1;
        if (evalCount === 1) throw new Error("transient eval boom");
        return { action: "abort", reason: "stuck loop", nextCheckSec: 5, evidence: "no calls" };
      },
    },
    getPulse: () => ({ calls: 0, streamEvents: 0, toolRevision: 0, activeTool: null, summary: "", roleId: "worker", readOnly: false, allowedTools: [] }),
    onAbort: async () => {
      releaseRun();
      throw new Error("abort transport dropped");
    },
    run: async () => { await runBlocked; return "done"; },
  });
  expect(supRes.aborted?.reason).toContain("onAbort failed: abort transport dropped");
  const diags = summarizeRecentDiagnostics({ limit: 10 });
  expect(diags?.recent.some((d) => d.scope === "supervisor:eval_error")).toBe(true);
  expect(diags?.recent.some((d) => d.scope === "supervisor:abort_error")).toBe(true);
});
