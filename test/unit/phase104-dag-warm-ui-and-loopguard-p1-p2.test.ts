import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { snapshotWorkspace } from "../../src/core/fs.ts";
import { StageLoopGuard } from "../../src/core/loop-guard.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { HandoffEnvelope, ObservedToolCall, RoleSpec } from "../../src/core/types.ts";
import { evaluateBlindCritiqueTrigger } from "../../src/flow/blind-critique.ts";
import { isNodeValidlyReused } from "../../src/flow/board.ts";
import { evaluateCheckAssertions } from "../../src/flow/check-assertions.ts";
import { heldDraftNodeId } from "../../src/flow/delivery-verify.ts";
import { applyLivePatchOnState } from "../../src/flow/executor-gate.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { createInitialFlowState, transitionFlow } from "../../src/flow/machine.ts";
import { FlowRoomManager, type FlowRoomSnapshot } from "../../src/flow/state.ts";
import { syncWorkPackagesOnState } from "../../src/flow/work-packages.ts";
import { parsePatchObject } from "../../src/omp/graph-dispatch.ts";
import { extractSessionHostError } from "../../src/omp/session-evidence.ts";
import { FlowSessionPool, lastAssistantErroredOrAborted, rebindWarmSession, type WarmSessionHandle } from "../../src/omp/session-pool.ts";
import { resumeFlow } from "../../src/omp/flow-resume.ts";
import { renderConditioningBlock } from "../../src/roles/conditioning.ts";
import { FlowActionDrawer, type FlowDrawerAction } from "../../src/ui/flow-action-drawer.ts";

const tmps: string[] = [];
const mkTmp = (prefix = "omp-p104-"): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmps.push(dir);
  return dir;
};

afterEach(() => {
  while (tmps.length > 0) rmSync(tmps.pop()!, { recursive: true, force: true });
});

const mkRole = (id: string, perms: RoleSpec["permissions"], extra: Partial<RoleSpec> = {}): RoleSpec => ({
  id, name: id, description: id, stance: `Role ${id}`, method: ["do work"], source: "builtin",
  filePath: `${id}.yaml`, contentSha256: "sha", permissions: perms,
  exit: { criteria: [], requireToolEvidence: false, requireTestExecution: false, requireCommandVerification: false },
  ...extra,
});

const basePolicies = {
  maxRepairRounds: 2, blindCritique: "off" as const, maxConcurrency: 4,
  workspaceStrategy: "inherit_only" as const, pauseOnWaitingInput: "branch_only" as const, enableSessionReuse: false,
};

describe("phase104: P1-5..P1-9 & P2/Flash fixes", () => {
  test("P1-5: parsePatchObject/applyLivePatchOnState reject malformed rewireDeps & flow+merge, skipNodeIds syncs workPackages, and read->write patch captures baseline", async () => {
    expect(() => parsePatchObject({ rewireDeps: "bad" })).toThrow(/rewireDeps/i);
    expect(() => parsePatchObject({ rewireDeps: [null] })).toThrow(/rewireDeps/i);
    expect(() => parsePatchObject({ rewireDeps: [{ nodeId: "", dependsOn: [] }] })).toThrow(/rewireDeps/i);
    expect(() => parsePatchObject({ rewireDeps: [{ nodeId: "a", dependsOn: "b" }] })).toThrow(/rewireDeps/i);
    expect(parsePatchObject({ rewireDeps: [{ nodeId: "b", dependsOn: ["a"] }] }).rewireDeps).toEqual([{ nodeId: "b", dependsOn: ["a"] }]);

    const cwd = mkTmp();
    writeFileSync(path.join(cwd, "README.md"), "hello\n");
    const reader = mkRole("reader", { tools: ["read"], protected: ["**"] });
    const worker = mkRole("worker", { tools: ["read", "write"] });
    const roles = new Map([["reader", reader], ["worker", worker]]);
    const spec = { version: 1 as const, goal: "Inspect", nodes: [{ id: "r1", kind: "role" as const, role: "reader", dependsOn: [] }], policies: basePolicies };
    const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
    let st = createInitialFlowState({ flowId: "flw-p5", mandateId: "m1", cwd, spec, validation, roleSnapshots: { reader }, nowIso: "2026-12-09T00:00:00Z" });
    st = transitionFlow(st, { type: "FLOW_START" }, "2026-12-09T00:00:01Z").state;

    // Reject top-level merge patch onto active flow sandbox that already has edits
    const mergeReject = applyLivePatchOnState({
      state: st, flowId: "flw-p5", cwd, patch: { addNodes: [{ id: "m1", kind: "merge", dependsOn: ["r1"], merge: { sourceNodeIds: ["r1"] } }] },
      baseRoles: roles, isGitRepo: true, isRoleReadOnly: (id) => id === "reader", nowIso: "2026-12-09T00:00:02Z", workspaceKind: "flow", hasFlowSandboxEdits: true,
    });
    expect(mergeReject.result.patched).toBe(false);
    expect(mergeReject.result.error).toMatch(/flow-sandbox/i);

    // Reject malformed rewireDeps without crashing
    const badRw = applyLivePatchOnState({
      state: st, flowId: "flw-p5", cwd, patch: { rewireDeps: [{ nodeId: "r1", dependsOn: "oops" as any }] },
      baseRoles: roles, isGitRepo: false, isRoleReadOnly: (id) => id === "reader", nowIso: "2026-12-09T00:00:02Z",
    });
    expect(badRw.result.patched).toBe(false);

    // Skipping a work-package node syncs workPackages and unparks parent
    const wpSpec = {
      version: 1 as const, goal: "WP", policies: basePolicies,
      nodes: [
        { id: "lead", kind: "role" as const, role: "worker", dependsOn: [] },
        { id: "wp-1", kind: "role" as const, role: "reader", dependsOn: [], workPackageId: "wp-1", spawnedByNodeId: "lead" },
      ],
    };
    const wpVal = validateFlowGraph({ spec: wpSpec, roles, isGitRepo: false });
    let wpSt = createInitialFlowState({ flowId: "flw-wp", mandateId: "m1", cwd, spec: wpSpec, validation: wpVal, roleSnapshots: { worker, reader }, nowIso: "2026-12-09T00:00:00Z" });
    wpSt.status = "running";
    wpSt.nodes.lead!.status = "running";
    wpSt.nodes.lead!.parkedWorkPackageIds = ["wp-1"];
    wpSt.nodes.lead!.parkedForWorkPackage = true;
    wpSt.nodes["wp-1"]!.status = "ready";
    wpSt.workPackages = { "wp-1": { id: "wp-1", requesterNodeId: "lead", targetRoleId: "reader", brief: "check", nodeIds: ["wp-1"], terminalNodeIds: ["wp-1"], status: "active", createdAt: "2026-12-09T00:00:00Z" } };
    const skipOut = transitionFlow(wpSt, { type: "GRAPH_PATCH", patch: { skipNodeIds: ["wp-1"] } }, "2026-12-09T00:00:05Z");
    expect(skipOut.state.nodes["wp-1"]!.status).toBe("skipped");
    expect(skipOut.state.nodes.lead!.parkedForWorkPackage).toBe(false);

    // Live read->write patch lazily captures workspace baseline
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "s.sqlite"));
    const m = store.upsertMandate({ goal: "Read then write", flowId: "flw-rw" });
    let patchFn: ((patch: any, patchRoles?: ReadonlyMap<string, RoleSpec>) => Promise<any>) | null = null;
    const res = await executeFlowGraph({
      cwd, store, flowId: "flw-rw", mandate: m, spec, validation, roles,
      registerLivePatchHandler: (fn) => { patchFn = fn; },
      runner: {
        async runRoleTurn(stepCtx) {
          if (stepCtx.nodeId === "r1") {
            const pRes = await patchFn!({ addNodes: [{ id: "w1", kind: "role", role: "worker", dependsOn: ["r1"] }] }, roles);
            expect(pRes.patched).toBe(true);
            return { envelope: createAndVerifyHandoff({ store, role: reader, cwd, mandate: m, verdict: "ready", summary: "read done" }), observedCalls: [], assistantText: "", usage: null };
          }
          // By the time patched writable w1 runs, baseline MUST be captured
          expect(store.getWorkspaceBaseline("flw-rw", m.id)).not.toBeNull();
          return { envelope: createAndVerifyHandoff({ store, role: worker, cwd, mandate: m, verdict: "ready", summary: "write done" }), observedCalls: [], assistantText: "", usage: null };
        },
      },
    });
    expect(res.status).toBe("completed");
    store.close();
  });

  test("P1-6: join='any' loser in waiting_input never stalls Flow and NODE_ABORTED_BY_SUPERVISOR routes through settleAndFinish", () => {
    const cwd = mkTmp();
    const w = mkRole("worker", { tools: ["read"], protected: ["**"] });
    const roles = new Map([["worker", w]]);
    const spec = {
      version: 1 as const, goal: "Race", policies: basePolicies,
      nodes: [
        { id: "a", kind: "role" as const, role: "worker", dependsOn: [] },
        { id: "b", kind: "role" as const, role: "worker", dependsOn: [] },
        { id: "done", kind: "role" as const, role: "worker", dependsOn: ["a", "b"], join: "any" as const },
      ],
    };
    const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
    let st = createInitialFlowState({ flowId: "flw-any", mandateId: "m1", cwd, spec, validation, roleSnapshots: { worker: w }, nowIso: "2026-12-09T00:00:00Z" });
    st = transitionFlow(st, { type: "FLOW_START" }, "2026-12-09T00:00:01Z").state;
    const mkEnv = (id: string): HandoffEnvelope => ({
      id, mandateId: "m1", mandateRev: 1, parentHandoffId: null, fromRole: "worker", toTarget: "user",
      verdict: "ready", summary: id, artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: "2026-12-09T00:00:02Z",
    });

    // Loser b enters waiting_input; winner a succeeds -> done runs & succeeds -> Flow completes instead of stalling on b!
    st = transitionFlow(st, { type: "NODE_NEEDS_INPUT", nodeId: "b", stageId: st.nodes.b!.activeStageId!, questions: ["need?"] }, "2026-12-09T00:00:02Z").state;
    st = transitionFlow(st, { type: "NODE_SUCCEEDED", nodeId: "a", stageId: st.nodes.a!.activeStageId!, handoff: mkEnv("ha") }, "2026-12-09T00:00:03Z").state;
    expect(st.nodes.done!.status).toBe("running");
    st = transitionFlow(st, { type: "NODE_SUCCEEDED", nodeId: "done", stageId: st.nodes.done!.activeStageId!, handoff: mkEnv("hd") }, "2026-12-09T00:00:04Z").state;
    expect(st.status).toBe("completed");

    // Work-package join="any" retires waiting_input loser as skipped
    const wpSt = createInitialFlowState({ flowId: "flw-wp-any", mandateId: "m1", cwd, spec, validation, roleSnapshots: { worker: w }, nowIso: "2026-12-09T00:00:00Z" });
    wpSt.nodes.a!.status = "succeeded";
    wpSt.nodes.b!.status = "waiting_input";
    wpSt.workPackages = { wp1: { id: "wp1", requesterNodeId: "done", targetRoleId: "worker", brief: "race", nodeIds: ["a", "b"], terminalNodeIds: ["a", "b"], joinPolicy: "any", status: "active", createdAt: "2026-12-09T00:00:00Z" } };
    syncWorkPackagesOnState(wpSt, "2026-12-09T00:00:05Z");
    expect(String(wpSt.nodes.b!.status)).toBe("skipped");

    // NODE_ABORTED_BY_SUPERVISOR on losing join="any" branch lets winner complete Flow
    let supSt = createInitialFlowState({ flowId: "flw-sup-any", mandateId: "m1", cwd, spec, validation, roleSnapshots: { worker: w }, nowIso: "2026-12-09T00:00:00Z" });
    supSt = transitionFlow(supSt, { type: "FLOW_START" }, "2026-12-09T00:00:01Z").state;
    supSt = transitionFlow(supSt, { type: "NODE_SUCCEEDED", nodeId: "a", stageId: supSt.nodes.a!.activeStageId!, handoff: mkEnv("ha") }, "2026-12-09T00:00:02Z").state;
    supSt = transitionFlow(supSt, { type: "NODE_SUCCEEDED", nodeId: "done", stageId: supSt.nodes.done!.activeStageId!, handoff: mkEnv("hd") }, "2026-12-09T00:00:03Z").state;
    supSt = transitionFlow(supSt, { type: "NODE_ABORTED_BY_SUPERVISOR", nodeId: "b", stageId: supSt.nodes.b!.activeStageId!, reason: "looping" }, "2026-12-09T00:00:04Z").state;
    expect(supSt.status).toBe("completed");

    // Control: single-node NODE_ABORTED_BY_SUPERVISOR still settles as aborted_by_supervisor
    const s1 = compileLinearChain([w], "Solo");
    const v1 = validateFlowGraph({ spec: s1, roles, isGitRepo: false });
    let solo = createInitialFlowState({ flowId: "flw-solo", mandateId: "m1", cwd, spec: s1, validation: v1, roleSnapshots: { worker: w }, nowIso: "2026-12-09T00:00:00Z" });
    solo = transitionFlow(solo, { type: "FLOW_START" }, "2026-12-09T00:00:01Z").state;
    const n0 = solo.nodeOrder[0]!;
    solo = transitionFlow(solo, { type: "NODE_ABORTED_BY_SUPERVISOR", nodeId: n0, stageId: solo.nodes[n0]!.activeStageId!, reason: "spinning" }, "2026-12-09T00:00:02Z").state;
    expect(solo.status).toBe("aborted_by_supervisor");
    expect(solo.reason).toBe("spinning");
  });

  test("P1-7: warm session ignores prior-turn assistant errors, syncs thinkingLevel, and releaseWarm(discard=true) evicts handle", async () => {
    const warmSession = {
      messages: [
        { role: "user", content: "turn 1" },
        { role: "assistant", stopReason: "error", errorMessage: "Turn 1 502 error" },
        { role: "user", content: "turn 2" },
      ],
      getLastAssistantMessage: () => ({ role: "assistant", stopReason: "error", errorMessage: "Turn 1 502 error" }),
    };
    // Warm turn 2 starts at index 2 and has no assistant message yet -> MUST NOT attribute turn 1's error!
    expect(extractSessionHostError(warmSession, 2)).toBeNull();
    expect(lastAssistantErroredOrAborted(warmSession, 2)).toBe(false);
    // Fresh session (startIndex=0) still catches error
    expect(extractSessionHostError(warmSession, 0)).toContain("Turn 1 502 error");
    expect(lastAssistantErroredOrAborted(warmSession, 0)).toBe(true);

    // rebindWarmSession syncs thinkingLevel and fails closed on throw
    let setThinkingCalled: string | null = null;
    let disposed = false;
    const mkHandle = (throwThinking: boolean): WarmSessionHandle => ({
      key: "f::n", flowId: "f", nodeId: "n", roleId: "worker", cwd: "/tmp", modelLabel: "m", modelMeta: {}, visionCapable: null,
      disposed: false, turnRef: { current: {} as any },
      session: {
        setActiveTools: async () => {},
        setThinkingLevel: async (lvl: string) => { if (throwThinking) throw new Error("bad thinking"); setThinkingCalled = lvl; },
        dispose: async () => {},
      },
    });
    const okRebind = await rebindWarmSession({
      warmHandle: mkHandle(false), allowedTools: ["read"], model: null, fallbackLabel: "m",
      thinkingLevel: "high", shouldHotSwitch: false, isBrainEscalation: false, cwd: "/tmp", disposeWarm: async () => { disposed = true; },
    });
    expect(okRebind.ok).toBe(true);
    expect(setThinkingCalled as string | null).toBe("high");
    expect(disposed).toBe(false);

    const failRebind = await rebindWarmSession({
      warmHandle: mkHandle(true), allowedTools: ["read"], model: null, fallbackLabel: "m",
      thinkingLevel: "high", shouldHotSwitch: false, isBrainEscalation: false, cwd: "/tmp", disposeWarm: async () => { disposed = true; },
    });
    expect(failRebind.ok).toBe(false);
    expect(disposed).toBe(true);

    // releaseWarm(discard=true) deletes from handles immediately
    const pool = new FlowSessionPool();
    pool.putWarm(mkHandle(false));
    expect(pool.size()).toBe(1);
    expect(pool.checkoutWarm("f", "n")).not.toBeNull();
    pool.releaseWarm("f", "n", true);
    expect(pool.size()).toBe(0);
  });

  test("P1-8: foreground L1 conditioning caps upstream payload, cancelled-waiting drawer resume works, and drawer cancel tolerates live tick & clamps tiny height", async () => {
    const coord = mkRole("coordinator", { tools: ["read"], protected: ["**"], dispatch: true });
    const hugeHo: HandoffEnvelope = {
      id: "h1", mandateId: "m1", mandateRev: 1, parentHandoffId: null, fromRole: "worker", toTarget: "user", verdict: "ready",
      summary: "S".repeat(1200),
      artifacts: Array.from({ length: 25 }, (_, i) => ({ path: `f${i}.ts`, sha256: "a".repeat(64), byteSize: 10, role: "changed" as const })),
      verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: "2026-12-09T00:00:00Z",
    };
    const fgPrompt = renderConditioningBlock({ role: coord, mandate: null, upstreamHandoff: hugeHo, mode: "foreground" });
    expect(fgPrompt).toContain("... (+13 more)");
    expect(fgPrompt).not.toContain("S".repeat(500));
    const stagePrompt = renderConditioningBlock({ role: coord, mandate: null, upstreamHandoff: hugeHo, mode: "stage" });
    expect(stagePrompt).toContain("S".repeat(1200));
    expect(stagePrompt).toContain("f24.ts");

    // Cancelled-from-waiting_input Flow can be resumed via drawer without hitting "请在主会话对话中回复待答问题"
    const cwd = mkTmp();
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "s.sqlite"));
    const m = store.upsertMandate({ goal: "Task", flowId: "flw-cw" });
    const worker = mkRole("worker", { tools: ["read"] });
    const spec = compileLinearChain([worker], m.goal);
    const val = validateFlowGraph({ spec, roles: new Map([["worker", worker]]), isGitRepo: false });
    let st = createInitialFlowState({ flowId: "flw-cw", mandateId: m.id, cwd, spec, validation: val, roleSnapshots: { worker }, nowIso: "2026-12-09T00:00:00Z" });
    st = transitionFlow(st, { type: "FLOW_START" }, "2026-12-09T00:00:01Z").state;
    st = transitionFlow(st, { type: "FLOW_CANCEL", reason: "Cancelled" }, "2026-12-09T00:00:02Z").state;
    store.saveFlowCheckpoint({
      flowId: "flw-cw", status: "cancelled", goal: m.goal, mandateId: m.id, roleChain: ["worker"],
      currentIndex: 0, repairRound: 0, maxRepairRounds: 2, lastHandoffId: null, lastRejectionSig: null,
      updatedAt: "2026-12-09T00:00:02Z", machineStateJson: JSON.stringify(st),
      snapshotJson: JSON.stringify({ flowId: "flw-cw", status: "cancelled", goal: m.goal, roleChain: ["worker"] }),
    });
    // Stamp cancelled_from_status = 'waiting_input' via direct DB update via cancelFlowCheckpoint behavior
    (store as any).db.query("UPDATE flow_runs SET cancelled_from_status = 'waiting_input' WHERE flow_id = 'flw-cw'").run();
    const cp = store.getFlowCheckpoint("flw-cw")!;
    let resumedCalled = false;
    const fakeWs = {
      cwd, store, roles: new Map([["worker", worker]]), getSessionId: () => "sid-1", refresh: () => {},
      room: { hasActiveLeaseOwnership: () => false, getSnapshot: () => ({ flowId: "flw-cw", status: "cancelled", goal: m.goal, roleChain: ["worker"] }), getPersistedMachineState: () => st },
      resumeManagedFlow: async () => { resumedCalled = true; return { resumed: true, flowId: "flw-cw", cwd, startIndex: 0, background: true, status: "running", roleChain: ["worker"] }; },
    } as any;
    const fakeHub = {
      syncGlobalUi: () => {},
      resolveFlowWorkspace: () => fakeWs,
      findWorkspaceByFlowId: () => fakeWs,
      inputSync: { getBoundInputId: () => undefined, resolveClarifyingInputs: () => 0 },
    } as any;
    await resumeFlow({
      hub: fakeHub, originWs: fakeWs, ctx: { hasUI: true }, params: { flowId: "flw-cw" },
      activeRole: coord, toolResult: (p) => p, source: { kind: "drawer", version: cp.stateVersion! },
    });
    expect(resumedCalled).toBe(true);
    store.close();

    // TUI drawer: cancel on running Flow tolerates live progress revision bump + tiny maxBodyRows clamps cleanly
    let cancelRan = false;
    let tick = 1;
    const mkSnap = (): FlowRoomSnapshot => ({
      flowId: "flw-run", mandateId: "m1", cwd, goal: "Run", status: "running", roleChain: ["worker"], currentIndex: 0,
      repairRound: 0, stages: [], startedAt: "2026-12-09T00:00:00Z", endedAt: null,
      entries: [{ id: `e${tick}`, side: "left", speaker: "worker", text: `step ${tick}`, timestamp: "" }],
      activeStageId: "s1", viewRevision: tick,
    });
    const mkTarget = () => ({
      key: "flw-run", kind: "task" as const, isCurrentProject: true, pendingItems: [],
      cwd, projectLabel: "proj", snap: mkSnap(), cp: { flowId: "flw-run", status: "running", stateVersion: tick } as any,
    });
    const cancelAction: FlowDrawerAction = { id: "cancel", label: "停止任务", detail: "中止运行", kind: "write", run: async () => { cancelRan = true; return "ok"; } };
    const drawer = new FlowActionDrawer({
      current: () => mkTarget(),
      getActions: async () => ({ actions: [cancelAction], lines: ["status: running"] }),
      redraw: () => {}, invalidate: () => {}, quit: () => {}, kb: undefined,
    });
    drawer.open(mkTarget());
    await new Promise((r) => setTimeout(r, 10));
    drawer.handle("\r"); // enter confirm
    tick = 9; // live progress ticked while user was reading confirm screen!
    drawer.handle("y"); // confirm cancel
    await new Promise((r) => setTimeout(r, 10));
    expect(cancelRan).toBe(true);
    const tinyLines = drawer.render(40, (_c, t) => t, 4);
    expect(tinyLines.length).toBeLessThanOrEqual(9);
  });

  test("P1-9: blind-critique repairRound triggers retry, isNodeValidlyReused requires succeeded, heldDraftNodeId prefers fingerprinted node, and cancel keeps heartbeat", async () => {
    const cwd = mkTmp();
    writeFileSync(path.join(cwd, "README.md"), "doc\n");
    const snap = snapshotWorkspace(cwd);
    const sha = snap.get("README.md")!.sha256;
    const w = mkRole("worker", { tools: ["read", "write"] });
    const spec = {
      version: 1 as const, goal: "Docs",
      policies: { ...basePolicies, blindCritique: "auto" as const },
      nodes: [
        { id: "n1", kind: "role" as const, role: "worker", dependsOn: [] },
        { id: "n2", kind: "role" as const, role: "worker", dependsOn: [] },
      ],
    };
    const val = validateFlowGraph({ spec, roles: new Map([["worker", w]]), isGitRepo: false });
    const st = createInitialFlowState({ flowId: "flw-p9", mandateId: "m1", cwd, spec, validation: val, roleSnapshots: { worker: w }, nowIso: "2026-12-09T00:00:00Z" });
    const env: HandoffEnvelope = {
      id: "h1", mandateId: "m1", mandateRev: 1, parentHandoffId: null, fromRole: "worker", toTarget: "user", verdict: "ready",
      summary: "edit readme", artifacts: [{ path: "README.md", sha256: sha, byteSize: 4, role: "changed" }],
      verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: "2026-12-09T00:00:01Z",
    };

    // Blind critique: repairRound > 0 escalates out of light tier even with no lastError
    const soloSpec = { ...spec, nodes: [spec.nodes[0]!] };
    const soloSt = createInitialFlowState({ flowId: "flw-bc", mandateId: "m1", cwd, spec: soloSpec, validation: validateFlowGraph({ spec: soloSpec, roles: new Map([["worker", w]]), isGitRepo: false }), roleSnapshots: { worker: w }, nowIso: "2026-12-09T00:00:00Z" });
    soloSt.nodes.n1!.repairRound = 1;
    const bc = evaluateBlindCritiqueTrigger({ state: soloSt, nodeSpec: soloSpec.nodes[0]!, authorRole: w, envelope: env, cwd, attempt: 1, repairRound: 1, roleOf: () => w });
    expect(bc.executionTier).not.toBe("light");

    // isNodeValidlyReused rejects non-succeeded node and accepts succeeded node
    st.reuseAttestations = [{ nodeId: "n1", fromRev: 1, toRev: 2, reason: "same doc", artifactShas: { "README.md": sha } }];
    st.nodes.n1!.lastHandoff = env;
    st.nodes.n1!.status = "failed";
    expect(isNodeValidlyReused(st, "n1", 2)).toBe(false);
    st.nodes.n1!.status = "succeeded";
    expect(isNodeValidlyReused(st, "n1", 2)).toBe(true);

    // heldDraftNodeId prefers node with handoffWorkspaceFingerprint !== undefined
    st.pendingInputHeld = true;
    st.nodes.n1!.status = "ready";
    st.nodes.n1!.lastHandoff = env;
    st.nodes.n1!.handoffWorkspaceFingerprint = undefined;
    st.nodes.n2!.status = "ready";
    st.nodes.n2!.lastHandoff = { ...env, id: "h2" };
    st.nodes.n2!.handoffWorkspaceFingerprint = "fp-n2";
    expect(heldDraftNodeId(st)).toBe("n2");

    // cancelActiveFlow keeps leaseHeartbeatTimer alive during async abortControls unwind
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "s.sqlite"));
    const m = store.upsertMandate({ goal: "Cancel heartbeat", flowId: "flw-hb" });
    const room = new FlowRoomManager(undefined, store, cwd);
    room.beginFlow({ flowId: "flw-hb", mandateId: m.id, goal: m.goal, roleChain: ["worker"], maxRepairRounds: 1 });
    let heartbeatAliveDuringAbort = false;
    room.createObserver().bindControls!({
      abort: async () => { heartbeatAliveDuringAbort = (room as any).rt.leaseHeartbeatTimer !== null; },
      steer: async () => {},
    }, "s1");
    await room.cancelActiveFlow();
    expect(heartbeatAliveDuringAbort).toBe(true);
    room.dispose();
    store.close();
  });

  test("P2/Flash: check-assertions blocks comment/echo command spoofing and loop-guard preserves streaks on chained readonly bash", () => {
    const cwd = mkTmp();
    const mkCall = (id: string, command: string, outputSnippet: string): ObservedToolCall => ({
      toolCallId: id, toolName: "bash", isError: false, touchedPaths: [], timestamp: "2026-12-09T00:00:00Z",
      summary: command, command, exitCode: 0, outputSnippet, executionOutcome: "ok",
    });
    const assertions = [{ id: "score_ok", command: "python3 eval.py", field: "score", op: "gte" as const, value: 0.9, required: true }];

    // Spoofs via shell comment or echo must NOT match
    const spoofComment = evaluateCheckAssertions({
      cwd, assertions, observedCalls: [mkCall("c1", "echo '{\"score\": 0.99}' # python3 eval.py", '{"score": 0.99}')],
    });
    expect(spoofComment.pending.length).toBe(1);
    const spoofEcho = evaluateCheckAssertions({
      cwd, assertions, observedCalls: [mkCall("c2", "echo 'python3 eval.py {\"score\": 0.99}'", '{"score": 0.99}')],
    });
    expect(spoofEcho.pending.length).toBe(1);

    // Real chained command MUST pass
    const realRun = evaluateCheckAssertions({
      cwd, assertions, observedCalls: [mkCall("c3", "cd work && python3 eval.py | tee out.log", '{"score": 0.95}')],
    });
    expect(realRun.pending.length).toBe(0);
    expect(realRun.failures.length).toBe(0);
    expect(realRun.checks[0]?.status).toBe("passed");

    // LoopGuard: chained read-only inspection bash does NOT wipe error history; real test command DOES
    const lg = new StageLoopGuard();
    lg.observeToolResult({ toolName: "bash", input: { command: "bun test" }, isError: true, content: "AssertionError: expected 1 to be 2" });
    lg.observeToolResult({ toolName: "bash", input: { command: "rg foo src/ 2>/dev/null || true" }, isError: false, content: "" });
    lg.observeToolResult({ toolName: "bash", input: { command: "grep -rn bar src | head -n 5" }, isError: false, content: "src/a.ts:1:bar" });
    lg.observeToolResult({ toolName: "bash", input: { command: "git status && ls -la" }, isError: false, content: "clean" });
    const d2 = lg.observeToolResult({ toolName: "bash", input: { command: "bun test" }, isError: true, content: "AssertionError: expected 1 to be 2" });
    const d3 = lg.observeToolResult({ toolName: "bash", input: { command: "bun test" }, isError: true, content: "AssertionError: expected 1 to be 2" });
    expect(d2.severity !== "none" || d3.severity !== "none").toBe(true);

    // Control: genuine non-readonly bash success clears streak
    lg.observeToolResult({ toolName: "bash", input: { command: "bun test" }, isError: false, content: "1 pass" });
    const afterPass = lg.observeToolResult({ toolName: "bash", input: { command: "bun test" }, isError: true, content: "AssertionError: expected 1 to be 2" });
    expect(afterPass.severity).toBe("none");
  });
});
