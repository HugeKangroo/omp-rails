import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { createInitialFlowState } from "../../src/flow/machine.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { registerEnhanceTools } from "../../src/omp/tools.ts";

test("a peer's pre-question input cannot reset a persisted fuse; a new main-session reply works with roles off", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "peer-question-"));
  const pluginLockPath = path.join(cwd, "plugins.json");
  writeFileSync(pluginLockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "off", supervisorEnabled: false } } }));
  const opts = { pluginLockPath, globalRolesDir: path.join(cwd, "roles"), builtinRolesDir: path.resolve(import.meta.dir, "../../roles") };
  const origin = createWorkspaceHub({ cwd }, opts);
  const replies: Array<string | undefined> = [];
  const tools = new Map<string, any>();
  const delivered: any[] = [];
  const pi = { cwd, sendMessage(msg: any) { delivered.push({ type: "message", message: { role: "custom", ...msg } }); }, registerTool: (tool: any) => tools.set(tool.name, tool), getActiveTools: () => [], getAllTools: () => [] };
  const peer = createWorkspaceHub(pi, { ...opts, runnerFactory: () => ({
    async runRoleTurn(step) {
      replies.push(step.replyText);
      const question = "Which volume?";
      const observedCalls = [{ toolCallId: "r", toolName: "read", isError: false, touchedPaths: [], timestamp: new Date().toISOString() }];
      const envelope = createAndVerifyHandoff({ ...step, observedCalls, verdict: "needs_input", summary: question, questionsForUser: [question] });
      return { envelope, observedCalls, assistantText: question, usage: null };
    },
  }) });
  try {
    registerEnhanceTools(pi, peer);
    const originCtx = { cwd, sessionManager: { getSessionId: () => "owner" } };
    const ws = origin.getWorkspace(originCtx), flowId = "format", goal = "Choose an export format";
    const mandate = ws.store.upsertMandate({ flowId, goal, sessionId: "owner" });
    const spec = compileLinearChain([ws.roles.get("reviewer")!], goal, { maxRepairRounds: 0 });
    const issued = Date.now() - 5_000, endedAt = new Date(issued).toISOString();
    const state = createInitialFlowState({ cwd, flowId, mandateId: mandate.id, spec, validation: validateFlowGraph({ spec, roles: ws.roles, isGitRepo: false }), nowIso: endedAt });
    const nodeId = state.nodeOrder[0]!, rt = state.nodes[nodeId]!;
    state.status = rt.status = "waiting_input";
    rt.questionsForUser = ["Which format?"];
    rt.proxyAnswerCount = 1;
    const cp = ws.store.saveFlowCheckpoint({
      flowId, goal, mandateId: mandate.id, roleChain: ["reviewer"], currentIndex: 0, repairRound: 0, maxRepairRounds: 0,
      lastHandoffId: null, status: "waiting_input", updatedAt: endedAt, originSessionId: "owner", graphSpecJson: JSON.stringify(spec),
      machineStateJson: JSON.stringify(state), snapshotJson: JSON.stringify({ endedAt }),
    }, { settlementOutbox: { settlementKey: "Q1", reportText: "Which format?", recipientSessionIds: ["owner", "peer"] } });
    if (!cp?.settledEventKey) throw new Error("Waiting fixture did not persist its settlement key");
    const message = "Plain text";
    let timestamp: number | undefined;
    const ctx = { cwd, sessionManager: { getSessionId: () => "peer", getBranch: () => [
      { type: "message", id: "choice", message: { role: "user", content: message, timestamp } }, ...delivered,
    ] } };
    expect(peer.getWorkspace(ctx).store).not.toBe(ws.store);
    const answer = async () => {
      const result = await tools.get("enhance_flow_control").execute("call", { action: "resume", flowId, nodeId, message, wait: true }, undefined, undefined, ctx);
      return JSON.parse(result.content[0].text);
    };
    for (timestamp of [issued - 1, issued, issued + 600_000, undefined]) {
      expect(await answer()).toMatchObject({ resumed: false });
      expect(ws.store.getFlowCheckpoint(flowId)).toEqual(cp);
      expect(ws.store.listFlowSteers(flowId)).toBeEmpty();
      expect(replies).toBeEmpty();
    }
    const receipt = { role: "custom", customType: "omp-enhance-flow-event",
      details: { eventIds: [flowId + "::" + cp.settledEventKey], waitingCursors: { [flowId]: { count: 0, lastUserTurnKey: "empty:0" } } } };
    const withReceipt = () => [receipt, ...ctx.sessionManager.getBranch()];
    const onBranch = { ...ctx, sessionManager: { ...ctx.sessionManager, getBranch: withReceipt } };
    timestamp = issued - 1;
    expect(peer.isSelfResumeBlockedDuringWakeup(flowId, onBranch)).toBe(true);
    timestamp = issued;
    expect(peer.isSelfResumeBlockedDuringWakeup(flowId, onBranch)).toBe(false);
    timestamp = issued + 1;
    const allBranches = { ...ctx, sessionManager: { getSessionId: () => "peer", getEntries: withReceipt } };
    expect(peer.isSelfResumeBlockedDuringWakeup(flowId, allBranches)).toBe(true);
    peer.inputSync.observeHostTurnEvent("peer", "message_end", ctx.sessionManager.getBranch()[0], ctx);
    expect(peer.isSelfResumeBlockedDuringWakeup(flowId, ctx)).toBe(false);
    expect(peer.replayUndeliveredSettlements(ctx)).toBe(1);
    expect(delivered[0]?.message.details.triggerTurn).toBe(false);
    expect(peer.isSelfResumeBlockedDuringWakeup(flowId, ctx)).toBe(false);
    const onlyReceipt = { cwd, sessionManager: { getSessionId: () => "events-only", getBranch: () => delivered } };
    peer.inputSync.observeHostTurnEvent("events-only", "message_end", delivered[0], onlyReceipt);
    expect(peer.inputSync.getNonHumanTurnOrigin("events-only", onlyReceipt)).toBe("unknown");
    expect(peer.isSelfResumeBlockedDuringWakeup(flowId, onlyReceipt)).toBe(true);
    expect((await answer()).status).toBe("waiting_input");
    expect(replies).toEqual([message]);
    const saved = JSON.parse(ws.store.getFlowCheckpoint(flowId)!.machineStateJson!);
    expect(saved.nodes[nodeId].proxyAnswerCount ?? 0).toBe(0);
  } finally {
    await peer.shutdownAll();
    await origin.shutdownAll();
    rmSync(cwd, { recursive: true, force: true });
  }
});
