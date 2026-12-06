import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { buildFlowGraphSnapshot, createInitialFlowState } from "../../src/flow/machine.ts";
import { snapshotFromCheckpoint } from "../../src/flow/state.ts";
import { flowDrawerReader } from "../../src/omp/flow-actions.ts";
import { buildAtomicSettlementSeed } from "../../src/omp/flow-delivery.ts";
import { formatFlowEventReport } from "../../src/omp/hub-helpers.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";

function open(send?: () => boolean) {
  const cwd = mkdtempSync(path.join(tmpdir(), "phase72-hub-"));
  const pluginLockPath = path.join(cwd, "plugins.json");
  writeFileSync(pluginLockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator" } } }));
  const notices: string[] = [], wakeups: boolean[] = [];
  const entries: unknown[] = [];
  const ctx = { cwd, hasUI: true, ui: { notify: (message: string) => notices.push(message) }, sessionManager: {
    getSessionId: () => "main", getSessionFile: () => path.join(cwd, "session.jsonl"), getEntries: () => entries,
    flush: () => writeFileSync(path.join(cwd, "session.jsonl"), entries.map(e => JSON.stringify(e)).join("\n") + "\n"),
  } };
  const hub = createWorkspaceHub({
    cwd, sendMessage: (msg: { customType: string }, opts: { triggerTurn: boolean }) => {
      if (msg.customType !== "omp-enhance-flow-event") return;
      wakeups.push(opts.triggerTurn);
      const accepted = send?.();
      if (accepted !== false) entries.push({ type: "custom_message", ...msg });
      return accepted;
    },
  }, { pluginLockPath, builtinRolesDir: path.resolve(import.meta.dir, "../../roles"), globalRolesDir: path.join(cwd, "none") });
  return { cwd, ctx, notices, wakeups, hub, ws: hub.getWorkspace(ctx), async close() {
    await hub.disposeAll();
    rmSync(cwd, { recursive: true, force: true });
  } };
}

test("a coordinator wakeup visibly notifies the main UI of each settlement in a single batched delivery", async () => {
  const f = open();
  try {
    const statuses = ["completed", "waiting_input", "failed", "violation"] as const;
    for (const status of statuses) {
      const flowId = "flow-" + status;
      const { id: mandateId, goal } = f.ws.store.upsertMandate({ goal: flowId, flowId });
      f.ws.store.saveFlowCheckpoint({
        flowId, mandateId, goal, roleChain: ["worker"], status: status === "violation" ? "blocked" : status, currentIndex: 0, updatedAt: new Date().toISOString(),
        repairRound: 0, lastHandoffId: null, maxRepairRounds: 0, snapshotJson: "{}", originSessionId: "main",
      }, { settlementOutbox: { settlementKey: status, reportText: `[Flow Event · ${status}] ${flowId}\nDetails`, recipientSessionIds: ["main"] } });
    }
    expect(f.hub.replayUndeliveredSettlements(f.ctx)).toBe(4);
    expect(f.wakeups).toEqual([true]);
    for (const status of statuses) expect(f.notices.filter(n => n.includes(`[Flow Event · ${status}]`))).toHaveLength(1);
    expect(f.hub.replayUndeliveredSettlements(f.ctx)).toBe(0);
    expect(f.wakeups).toHaveLength(1);
  } finally { await f.close(); }
});

test("a failed wakeup produces one visible waiting notice across refusals, exceptions and a successful retry", async () => {
  let attempt = 0;
  const f = open(() => {
    if (++attempt === 2) throw new Error("temporarily unavailable");
    return attempt >= 3;
  });
  try {
    const flowId = "waiting-retry", mandate = f.ws.store.upsertMandate({ goal: "review", flowId });
    f.ws.store.saveFlowCheckpoint({
      flowId, mandateId: mandate.id, goal: mandate.goal, roleChain: ["reviewer"], status: "waiting_input", updatedAt: new Date().toISOString(),
      repairRound: 0, currentIndex: 0, lastHandoffId: null, maxRepairRounds: 1, snapshotJson: "{}", originSessionId: "main",
    }, { settlementOutbox: { settlementKey: "wait", reportText: "Waiting for your decision", recipientSessionIds: ["main"] } });
    for (const expected of [0, 0, 1]) {
      expect(f.hub.replayUndeliveredSettlements(f.ctx)).toBe(expected);
      expect(f.notices.filter(n => n.includes("Waiting for your decision"))).toHaveLength(1);
      expect(f.ws.store.listUndeliveredSettlements("main")).toHaveLength(expected ? 0 : 1);
    }
  } finally { await f.close(); }
});

test("waiting drawers show complete questions and read-only diff while reports follow each actual proxy barrier", async () => {
  const f = open();
  try {
    const flowId = "waiting", goal = "Check configuration", question = "Which configuration file?\nInclude the section name.";
    const mandate = f.ws.store.upsertMandate({ goal, flowId });
    const spec = compileLinearChain([f.ws.roles.get("reviewer")!], goal, { maxRepairRounds: 0 });
    const validation = validateFlowGraph({ spec, roles: f.ws.roles, isGitRepo: false });
    const state = createInitialFlowState({ cwd: f.cwd, flowId, mandateId: mandate.id, spec, validation, nowIso: new Date().toISOString() });
    const node = state.spec.nodes[0]!, rt = state.nodes[node.id]!;
    state.status = rt.status = "waiting_input";
    rt.questionsForUser = [question];
    function checkpoint() {
      const cp = f.ws.store.saveFlowCheckpoint({ flowId, goal, mandateId: mandate.id, roleChain: ["reviewer"], currentIndex: 0, repairRound: 0,
        lastHandoffId: null, maxRepairRounds: 0, updatedAt: new Date().toISOString(), status: "waiting_input",
        snapshotJson: JSON.stringify({ graphSnapshot: buildFlowGraphSnapshot(state) }), machineStateJson: JSON.stringify(state) })!;
      f.ws.room.syncFromCheckpoint(cp);
      return snapshotFromCheckpoint(cp, f.cwd);
    }
    const snap = checkpoint();
    const menu = await flowDrawerReader(f.hub, f.ws, f.ctx)({ key: flowId, kind: "task", cwd: f.cwd, projectLabel: "test", isCurrentProject: true, pendingItems: [], snap });
    expect(menu.lines.join("\n")).toContain(question);
    expect(menu.lines.join("\n")).toContain("请在主会话对话中直接回复或交由总控处理");
    expect(menu.actions.map(a => a.id)).toContain("diff");
    expect(menu.actions.every(a => a.kind !== "write" && !/^(option|reply):/.test(a.id))).toBe(true);
    const input = { flowId, mandate, roleChain: ["reviewer"], targetWs: f.ws, originWs: f.ws, ctx: f.ctx,
      result: { status: "waiting_input" as const, steps: [], finalEnvelope: null } };
    const seed = buildAtomicSettlementSeed({ ...input, snap })!;
    expect(seed.reportText).toContain('proxyBasis="<user_mandate|workspace_file|prior_handoff>", evidenceRef=');
    expect(seed.reportText).toContain(`questionKey="${seed.waitingQuestionKey}"`);
    const report = () => formatFlowEventReport(input, checkpoint());
    expect(report()).not.toContain("proxyBasis=");
    // A peer may publish a newer wait while this window still holds the previous
    // waiting machine for the same Flow. The persisted question owns its policy.
    const staleMachine = structuredClone(state);
    f.ws.room.getPersistedMachineState = () => staleMachine;
    for (const reason of ["budget", "repeat", "conflict", "human"]) {
      rt.proxyAnswerCount = reason === "repeat" ? 1 : 0;
      state.pendingBudgetPause = reason === "budget" ? { kind: "flow_cost", nodeId: node.id } : undefined;
      rt.pendingConflict = reason === "conflict" ? { worktreePath: f.cwd, conflicts: ["file"], head: "a", other: "b", indexDigest: "c" } : undefined;
      if (reason === "human") node.kind = "human";
      const text = report();
      expect(text).toContain(question);
      expect(text, reason).toContain("No proxy answer");
      expect(text).toContain("main conversation");
      expect(text).not.toContain("proxyBasis=");
    }
  } finally { await f.close(); }
});


test("a legacy stage-only checkpoint still shows the complete original questions and their author", async () => {
  const f = open();
  try {
    const flowId = "legacy", goal = "Review compatibility", mandate = f.ws.store.upsertMandate({ flowId, goal });
    const questions = ["Which environment?", "Which runtime?\nGive the exact version."];
    const cp = f.ws.store.saveFlowCheckpoint({
      flowId, mandateId: mandate.id, goal, roleChain: ["reviewer"], status: "waiting_input", currentIndex: 0, repairRound: 0, maxRepairRounds: 0,
      lastHandoffId: null, updatedAt: new Date().toISOString(), snapshotJson: JSON.stringify({
        reason: "awaiting answer", stages: [{ stageId: "legacy-stage", roleId: "reviewer", status: "needs_input",
          envelope: { fromRole: "reviewer", verdict: "needs_input", questionsForUser: questions } }],
      }),
    })!;
    const menu = await flowDrawerReader(f.hub, f.ws, f.ctx)({
      key: flowId, kind: "task", cwd: f.cwd, projectLabel: "test", isCurrentProject: true, pendingItems: [], snap: snapshotFromCheckpoint(cp, f.cwd),
    });
    expect(menu.lines.join("\n")).toContain("reviewer · " + questions.join("\n"));
    expect(menu.lines.join("\n")).toContain("主会话");
    expect(menu.actions.some(a => a.kind === "write")).toBe(false);
  } finally { await f.close(); }
});
