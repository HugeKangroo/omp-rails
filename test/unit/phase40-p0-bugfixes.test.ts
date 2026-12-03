import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { clearDiagnosticsForTest, getRecentDiagnostics, recordDiagnostic } from "../../src/core/diagnostics.ts";
import { DEFAULT_FLOW_POLICIES, type FlowGraphSpec } from "../../src/core/graph-types.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { isProcessAliveWithToken } from "../../src/core/store-schema.ts";
import type { HandoffEnvelope, RoleSpec } from "../../src/core/types.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { validateFlowGraph } from "../../src/flow/graph.ts";
import { createInitialFlowState, transitionFlow } from "../../src/flow/machine.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";
import { evaluateWorkspaceTrust } from "../../src/omp/trust.ts";
import { isProjectTrusted } from "../../src/omp/workspace.ts";

function makeRole(id: string, readOnly = false): RoleSpec {
  return {
    id,
    name: id.toUpperCase(),
    description: `${id} specialist`,
    stance: "Execute cleanly",
    method: ["Check and deliver"],
    permissions: {
      tools: readOnly ? ["read", "grep"] : ["read", "write", "edit", "bash"],
      ...(readOnly ? { writable: [], protected: ["**"] } : { protected: [".git/**", ".omp/**"] }),
    },
    exit: { requireToolEvidence: false, criteria: [] },
    source: "builtin",
    filePath: `/tmp/${id}.yaml`,
    contentSha256: "hash",
  };
}

function fakeHandoff(fromRole: string, verdict: HandoffEnvelope["verdict"] = "ready", summary = "done", rev = 1): HandoffEnvelope {
  return {
    id: `ho-${fromRole}-${Math.random().toString(36).slice(2, 8)}`,
    mandateId: "m-1",
    mandateRev: rev,
    parentHandoffId: null,
    fromRole,
    toTarget: "user",
    verdict,
    summary,
    artifacts: [],
    verifiedFacts: [],
    openRisks: [],
    feedbackForUpstream: verdict === "rejected" ? summary : null,
    observedUsage: null,
    createdAt: "2026-12-03T12:00:00Z",
  };
}

const NOW = "2026-12-03T12:00:00Z";

describe("Phase 1 P0 Bug Fixes: TDZ, Stage Generation Guards, Worktree Lifecycle, Merge Conflict & Resilience", () => {
  test("1. session.ts stall watchdog firing during delayed createAgentSession does NOT throw TDZ ReferenceError", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "omp-tdz-"));
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const mandate = store.upsertMandate({ goal: "Test stall during session init" });
      let sessionCreatedAfterStall = false;
      const fakePi = {
        getAllTools: () => ["read", "grep"],
        pi: {
          settings: {},
          SessionManager: { inMemory: () => ({}) },
          createAgentSession: async () => {
            await Bun.sleep(90);
            sessionCreatedAfterStall = true;
            return {
              session: {
                messages: [],
                prompt: async () => {},
                abort: async () => {},
                dispose: async () => {},
              },
            };
          },
        },
      };
      const runner = createOmpRoleSessionRunner(fakePi, { cwd }, undefined, new Map([["planner", makeRole("planner", true)]]));
      const outcome = await runner.runRoleTurn({
        cwd,
        store,
        role: makeRole("planner", true),
        mandate,
        epistemicItems: [],
        upstreamHandoff: null,
        toTarget: "user",
        conditioningPrompt: "Role: planner\nStance:\nRead only",
        taskPrompt: "Inspect",
        stallTimeoutMs: 30,
      });
      expect(sessionCreatedAfterStall).toBe(true);
      expect(outcome.stalled?.idleSec).toBeGreaterThanOrEqual(1);
      expect(outcome.envelope).toBeNull();
    } finally {
      store.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("2. Stale stageId events are ignored after node reset/redispatch, and FLOW_HOLD_PENDING_INPUT refuses to overwrite terminal cancelled state", () => {
    const roles = new Map([["worker", makeRole("worker", false)], ["reviewer", makeRole("reviewer", true)]]);
    const spec: FlowGraphSpec = {
      version: 1,
      goal: "Verify stage generation guard",
      nodes: [
        { id: "worker", kind: "role", role: "worker", dependsOn: [] },
        { id: "reviewer", kind: "role", role: "reviewer", dependsOn: ["worker"] },
      ],
      policies: { ...DEFAULT_FLOW_POLICIES, workspaceStrategy: "inherit_only", maxRepairRounds: 3 },
    };
    const val = validateFlowGraph({ spec, roles, isGitRepo: false });
    let st = createInitialFlowState({ flowId: "f-stale", mandateId: "m-1", cwd: "/tmp", spec, validation: val, nowIso: NOW });
    st = transitionFlow(st, { type: "FLOW_START" }, NOW).state;
    const firstStageId = st.nodes.worker!.activeStageId!;
    expect(firstStageId).toContain("step-1");

    // Simulate Mandate revision resetting worker and starting a fresh stage
    st = transitionFlow(st, {
      type: "MANDATE_REVISED",
      mandateRev: 2,
      goal: "Revised goal",
      feedback: "Redo for rev 2",
      targetNodeIds: ["worker"],
    }, NOW).state;
    const secondStageId = st.nodes.worker!.activeStageId!;
    expect(secondStageId).not.toBe(firstStageId);

    // Late NODE_SUCCEEDED from firstStageId MUST be ignored!
    const afterStale = transitionFlow(st, {
      type: "NODE_SUCCEEDED",
      nodeId: "worker",
      stageId: firstStageId,
      handoff: fakeHandoff("worker", "ready", "stale output", 1),
    }, NOW).state;
    expect(afterStale.nodes.worker!.status).toBe("running");
    expect(afterStale.nodes.worker!.activeStageId).toBe(secondStageId);

    // Matching stageId succeeds normally
    const afterFresh = transitionFlow(afterStale, {
      type: "NODE_SUCCEEDED",
      nodeId: "worker",
      stageId: secondStageId,
      handoff: fakeHandoff("worker", "ready", "fresh output", 2),
    }, NOW).state;
    expect(afterFresh.nodes.worker!.status).toBe("succeeded");

    // Cancel flow, then attempt late FLOW_HOLD_PENDING_INPUT -> must stay cancelled!
    const cancelled = transitionFlow(afterFresh, { type: "FLOW_CANCEL", reason: "User cancelled" }, NOW).state;
    expect(cancelled.status).toBe("cancelled");
    const afterHold = transitionFlow(cancelled, {
      type: "FLOW_HOLD_PENDING_INPUT",
      nodeId: "reviewer",
      handoff: fakeHandoff("reviewer", "ready"),
      reason: "Pending input",
    }, NOW).state;
    expect(afterHold.status).toBe("cancelled");
  });

  test("3. Merge conflict waiting_input aborts running siblings back to ready so FLOW_RESUME re-dispatches them cleanly", () => {
    const roles = new Map([["worker", makeRole("worker", false)], ["planner", makeRole("planner", true)]]);
    const spec: FlowGraphSpec = {
      version: 1,
      goal: "Parallel merge + independent branch",
      nodes: [
        { id: "w1", kind: "role", role: "worker", workspace: "worktree", dependsOn: [] },
        { id: "w2", kind: "role", role: "worker", workspace: "worktree", dependsOn: [] },
        { id: "m1", kind: "merge", dependsOn: ["w1", "w2"], merge: { sourceNodeIds: ["w1", "w2"], conflictPolicy: "ask_human" } },
        { id: "side", kind: "role", role: "planner", dependsOn: ["w1"] },
      ],
      policies: { ...DEFAULT_FLOW_POLICIES, maxConcurrency: 4 },
    };
    const val = validateFlowGraph({ spec, roles, isGitRepo: true });
    let st = createInitialFlowState({ flowId: "f-merge-conf", mandateId: "m-1", cwd: "/tmp", spec, validation: val, nowIso: NOW });
    st = transitionFlow(st, { type: "FLOW_START" }, NOW).state;
    st = transitionFlow(st, { type: "NODE_WORKTREE_READY", nodeId: "w1", worktreePath: "/tmp/wt1" }, NOW).state;
    st = transitionFlow(st, { type: "NODE_WORKTREE_READY", nodeId: "w2", worktreePath: "/tmp/wt2" }, NOW).state;
    st = transitionFlow(st, { type: "NODE_SUCCEEDED", nodeId: "w1", stageId: st.nodes.w1!.activeStageId!, handoff: fakeHandoff("worker"), commitRef: "refs/1" }, NOW).state;
    st = transitionFlow(st, { type: "NODE_SUCCEEDED", nodeId: "w2", stageId: st.nodes.w2!.activeStageId!, handoff: fakeHandoff("worker"), commitRef: "refs/2" }, NOW).state;

    // Now both m1 and side are running concurrently!
    expect(st.nodes.m1!.status).toBe("running");
    expect(st.nodes.side!.status).toBe("running");

    // m1 hits merge conflict -> side MUST be aborted and reverted to ready (NOT left stranded in running!)
    const confOut = transitionFlow(st, {
      type: "MERGE_COMPLETED",
      nodeId: "m1",
      stageId: st.nodes.m1!.activeStageId!,
      ok: false,
      summary: "Conflict on index.ts",
      conflicts: ["index.ts"],
    }, NOW);
    expect(confOut.state.status).toBe("waiting_input");
    expect(confOut.state.nodes.side!.status).toBe("ready");
    expect(confOut.commands.some((c) => c.type === "ABORT_NODE" && c.nodeId === "side")).toBe(true);

    // On FLOW_RESUME with user reply, both m1 and side get dispatched!
    const resOut = transitionFlow(confOut.state, { type: "FLOW_RESUME", replyText: "Resolved conflict manually, retry merge" }, NOW);
    expect(resOut.state.status).toBe("running");
    expect(resOut.commands.some((c) => c.type === "RUN_MERGE_NODE" && c.nodeId === "m1")).toBe(true);
    expect(resOut.commands.some((c) => c.type === "DISPATCH_ROLE_NODE" && c.nodeId === "side")).toBe(true);
  });

  test("4. Terminal cleanup clears worktreePath for safe resume, and shared worktreeGroup deduplicates PREPARE_WORKTREE", () => {
    const roles = new Map([["worker", makeRole("worker", false)]]);
    const spec: FlowGraphSpec = {
      version: 1,
      goal: "Worktree group & cleanup",
      nodes: [
        { id: "a", kind: "role", role: "worker", workspace: "worktree", worktreeGroup: "grp1", writableScope: ["src/a/**"], dependsOn: [] },
        { id: "b", kind: "role", role: "worker", workspace: "worktree", worktreeGroup: "grp1", writableScope: ["src/b/**"], dependsOn: [] },
        { id: "m", kind: "merge", dependsOn: ["a", "b"], merge: { sourceNodeIds: ["a", "b"] } },
      ],
      policies: { ...DEFAULT_FLOW_POLICIES, maxConcurrency: 3 },
    };
    const val = validateFlowGraph({ spec, roles, isGitRepo: true });
    const startOut = transitionFlow(
      createInitialFlowState({ flowId: "f-wt", mandateId: "m-1", cwd: "/tmp", spec, validation: val, nowIso: NOW }),
      { type: "FLOW_START" },
      NOW,
    );
    // Only ONE PREPARE_WORKTREE command emitted for shared group grp1!
    const prepCmds = startOut.commands.filter((c) => c.type === "PREPARE_WORKTREE");
    expect(prepCmds).toHaveLength(1);

    // When ready arrives, BOTH a and b receive worktreePath and dispatch!
    const readyOut = transitionFlow(startOut.state, {
      type: "NODE_WORKTREE_READY",
      nodeId: "a",
      worktreeGroup: "grp1",
      worktreePath: "/tmp/wt-grp1",
    }, NOW);
    expect(readyOut.state.nodes.a!.worktreePath).toBe("/tmp/wt-grp1");
    expect(readyOut.state.nodes.b!.worktreePath).toBe("/tmp/wt-grp1");
    expect(readyOut.commands.filter((c) => c.type === "DISPATCH_ROLE_NODE")).toHaveLength(2);

    // Cancel clears worktreePath so a subsequent FLOW_RESUME prepares a fresh worktree instead of entering a deleted dir
    const cancelOut = transitionFlow(readyOut.state, { type: "FLOW_CANCEL", reason: "Stop" }, NOW);
    expect(cancelOut.commands.some((c) => c.type === "CLEANUP_WORKTREES")).toBe(true);
    expect(cancelOut.state.nodes.a!.worktreePath).toBeNull();
    expect(cancelOut.state.nodes.b!.worktreePath).toBeNull();

    const resumeOut = transitionFlow(cancelOut.state, { type: "FLOW_RESUME" }, NOW);
    expect(resumeOut.commands.filter((c) => c.type === "PREPARE_WORKTREE")).toHaveLength(1);
  });

  test("5. Parallel read-only rejection blocks Flow (never silently converted to succeeded), A/B alternating rejection triggers stagnated, and fallback model does not consume maxAttempts", () => {
    const roles = new Map([["worker", makeRole("worker", false)], ["reviewer", makeRole("reviewer", true)]]);
    const isRo = (id: string) => id === "reviewer";

    // (a) Parallel read-only sinks where one rejects MUST block!
    const parSpec: FlowGraphSpec = {
      version: 1,
      goal: "Dual independent audit",
      nodes: [
        { id: "r1", kind: "role", role: "reviewer", dependsOn: [] },
        { id: "r2", kind: "role", role: "reviewer", dependsOn: [] },
      ],
      policies: { ...DEFAULT_FLOW_POLICIES, workspaceStrategy: "inherit_only" },
    };
    const parVal = validateFlowGraph({ spec: parSpec, roles, isGitRepo: false });
    let pst = transitionFlow(createInitialFlowState({ flowId: "f-par-ro", mandateId: "m-1", cwd: "/tmp", spec: parSpec, validation: parVal, nowIso: NOW }), { type: "FLOW_START" }, NOW, { isRoleReadOnly: isRo }).state;
    pst = transitionFlow(pst, { type: "NODE_SUCCEEDED", nodeId: "r1", handoff: fakeHandoff("reviewer", "ready") }, NOW, { isRoleReadOnly: isRo }).state;
    pst = transitionFlow(pst, { type: "NODE_REJECTED", nodeId: "r2", handoff: fakeHandoff("reviewer", "rejected", "Failed strict parser"), feedback: "Failed strict parser" }, NOW, { isRoleReadOnly: isRo }).state;
    expect(pst.nodes.r2!.status).toBe("blocked");
    expect(pst.status).toBe("blocked");

    // (b) A -> B -> A alternating rejection feedback triggers stagnated!
    const loopSpec: FlowGraphSpec = {
      version: 1,
      goal: "Fix bug",
      nodes: [
        { id: "w", kind: "role", role: "worker", fallbackModels: ["backup/model-b"], maxAttempts: 2, dependsOn: [] },
        { id: "r", kind: "role", role: "reviewer", dependsOn: ["w"] },
      ],
      policies: { ...DEFAULT_FLOW_POLICIES, workspaceStrategy: "inherit_only", maxRepairRounds: 5 },
    };
    const loopVal = validateFlowGraph({ spec: loopSpec, roles, isGitRepo: false });
    let lst = transitionFlow(createInitialFlowState({ flowId: "f-loop", mandateId: "m-1", cwd: "/tmp", spec: loopSpec, validation: loopVal, nowIso: NOW }), { type: "FLOW_START" }, NOW, { isRoleReadOnly: isRo }).state;
    expect(lst.nodes.w!.attempt).toBe(1);

    // Model fallback switch does NOT consume maxAttempts (attempt remains 1, so a retryable host error still has 1 full retry left!)
    const fbOut = transitionFlow(lst, { type: "NODE_HOST_ERROR", nodeId: "w", error: "503 Overloaded", retryable: true, currentModel: "primary/model-a" }, NOW, { isRoleReadOnly: isRo });
    expect(fbOut.commands.some((c) => c.type === "SWITCH_MODEL_AND_RESUME")).toBe(true);
    expect(fbOut.state.nodes.w!.attempt).toBe(1);
    const retryOut = transitionFlow(fbOut.state, { type: "NODE_HOST_ERROR", nodeId: "w", error: "502 Gateway", retryable: true, currentModel: "backup/model-b" }, NOW, { isRoleReadOnly: isRo });
    expect(retryOut.state.nodes.w!.status).toBe("running");
    expect(retryOut.state.nodes.w!.attempt).toBe(2);

    // Complete w -> r rejects with A -> w -> r rejects with B -> w -> r rejects with A -> stagnated!
    lst = transitionFlow(retryOut.state, { type: "NODE_SUCCEEDED", nodeId: "w", handoff: fakeHandoff("worker") }, NOW, { isRoleReadOnly: isRo }).state;
    lst = transitionFlow(lst, { type: "NODE_REJECTED", nodeId: "r", handoff: fakeHandoff("reviewer", "rejected", "Issue A"), feedback: "Issue A" }, NOW, { isRoleReadOnly: isRo }).state;
    lst = transitionFlow(lst, { type: "NODE_SUCCEEDED", nodeId: "w", handoff: fakeHandoff("worker") }, NOW, { isRoleReadOnly: isRo }).state;
    lst = transitionFlow(lst, { type: "NODE_REJECTED", nodeId: "r", handoff: fakeHandoff("reviewer", "rejected", "Issue B"), feedback: "Issue B" }, NOW, { isRoleReadOnly: isRo }).state;
    lst = transitionFlow(lst, { type: "NODE_SUCCEEDED", nodeId: "w", handoff: fakeHandoff("worker") }, NOW, { isRoleReadOnly: isRo }).state;
    lst = transitionFlow(lst, { type: "NODE_REJECTED", nodeId: "r", handoff: fakeHandoff("reviewer", "rejected", "Issue A"), feedback: "Issue A" }, NOW, { isRoleReadOnly: isRo }).state;
    expect(lst.status).toBe("stagnated");
  });

  test("6. Resuming a Flow started at mandate rev > 1 preserves true initialMandateRev instead of hardcoding 1, trust defaults fail-closed, and diagnostics buffer records errors", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "omp-rev-trust-"));
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    clearDiagnosticsForTest();
    try {
      // Advance mandate to rev 2 BEFORE starting Flow
      const m1 = store.upsertMandate({ goal: "Draft goal" });
      const m2 = store.upsertMandate({ id: m1.id, goal: "Confirmed rev-2 goal" });
      expect(m2.rev).toBe(2);

      const roles = new Map([["worker", makeRole("worker", false)]]);
      const spec: FlowGraphSpec = {
        version: 1,
        goal: m2.goal,
        nodes: [{ id: "worker", kind: "role", role: "worker", brief: { owns: "Impl", acceptance: ["Node-local check"] }, dependsOn: [] }],
        policies: { ...DEFAULT_FLOW_POLICIES, workspaceStrategy: "inherit_only" },
      };
      const val = validateFlowGraph({ spec, roles, isGitRepo: false });
      const legacyState = createInitialFlowState({ flowId: "f-rev2", mandateId: m2.id, cwd, spec, validation: val, nowIso: NOW });
      legacyState.status = "interrupted";
      legacyState.nodes.worker!.status = "ready";
      delete legacyState.initialMandateRev;

      let seenNodeAcceptance: readonly string[] | undefined;
      const res = await executeFlowGraph({
        cwd,
        store,
        flowId: "f-rev2",
        mandate: m2,
        spec,
        validation: val,
        roles,
        initialState: legacyState,
        runner: {
          async runRoleTurn(stepCtx) {
            seenNodeAcceptance = stepCtx.nodeAcceptance;
            const env = fakeHandoff("worker", "ready", "Done at rev 2", 2);
            env.mandateId = m2.id;
            store.saveHandoff(env);
            return { envelope: env, observedCalls: [], assistantText: "ok", usage: null };
          },
        },
      });
      expect(res.status).toBe("completed");
      expect(res.finalState.initialMandateRev).toBe(2);
      // Because mandate was NOT revised after Flow start (still rev 2), node-local acceptance remained intact!
      expect(seenNodeAcceptance).toEqual(["Node-local check"]);

      // Fail-closed trust for foreign targetCwd when host omits isProjectTrusted
      const foreignCwd = path.join(cwd, "../foreign-proj");
      expect(isProjectTrusted({ cwd }, foreignCwd)).toBe(false);
      expect(isProjectTrusted({ cwd }, cwd)).toBe(true);
      const trustEval = evaluateWorkspaceTrust({
        targetCwd: foreignCwd,
        originCwd: cwd,
        ctx: { cwd },
        trustStorePath: path.join(cwd, "no-trust-store.json"),
      });
      expect(trustEval.trusted).toBe(false);

      // Diagnostics recording writes to existing .omp-enhance/diagnostics.log
      writeFileSync(path.join(cwd, "dummy.txt"), "ok");
      recordDiagnostic("test:scope", "Sample warning", { cwd, error: new Error("boom") });
      const diags = getRecentDiagnostics({ cwd });
      expect(diags.length).toBeGreaterThanOrEqual(1);
      expect(diags.at(-1)?.error).toContain("boom");
    } finally {
      store.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("7. isProcessAliveWithToken confirmed alive for current process even with arbitrary or real token", () => {
    expect(isProcessAliveWithToken(process.pid, null)).toBe(true);
    expect(isProcessAliveWithToken(999_999_991, "ps:dead")).toBe(false);
  });
});
