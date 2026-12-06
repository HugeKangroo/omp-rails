import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EnhanceStore } from "../../src/core/store.ts";
import type { HandoffEnvelope } from "../../src/core/types.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { registerFlowTool } from "../../src/omp/flow-tool.ts";
import { schemaKit } from "../../src/omp/tools.ts";
import { changedFiles } from "./delivery-fixtures.ts";

for (const ackFirst of [false, true]) {
  test(`two leases with identical waiting nodes retain both events (first acknowledged: ${ackFirst})`, async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "settlement-identity-"));
    const store = new EnhanceStore(path.join(cwd, "state.sqlite"));
    const flowId = "review", sid = "owner";
    try {
      const mandate = store.upsertMandate({ flowId, goal: "Review release" });
      const runs = [];
      for (const question of ["Which date?", "Which time zone?"]) {
        const { leaseToken } = store.acquireProjectFlowLease(flowId);
        const running = store.saveFlowCheckpoint({ flowId, status: "running", leaseToken, mandateId: mandate.id,
          originSessionId: sid, roleChain: ["reviewer"], goal: mandate.goal, snapshotJson: "{}", currentIndex: 0,
          repairRound: 0, maxRepairRounds: 0, lastHandoffId: null, updatedAt: new Date().toISOString(),
        }, { expectedLeaseToken: leaseToken })!;
        const observer = store.settlementWait(flowId, sid, leaseToken);
        await observer.subscribe();
        const nodes = [{ nodeId: "reviewer", status: "waiting_input", attempt: 1, questionsForUser: [question] }];
        const checkpoint = store.saveFlowCheckpoint({ ...running, status: "waiting_input",
          snapshotJson: JSON.stringify({ stages: [], graphSnapshot: { nodes } }),
        }, { expectedLeaseToken: leaseToken, settlementOutbox: {
          settlementKey: "review:waiting_input:0:reviewer@1", reportText: question, waitingQuestionKey: question,
        } })!;
        runs.push({ key: checkpoint.settledEventKey!, observer, question });
        if (ackFirst && runs.length === 1) await store.acknowledgeSyncSettlement(flowId, checkpoint.settledEventKey!, sid);
      }
      expect(runs[0]!.key).not.toBe(runs[1]!.key);
      for (const run of runs) expect(run.observer.event()).toMatchObject({ settlementKey: run.key, report: run.question });
      store.recordFlowSettlementOutbox(flowId, runs[0]!.key, "late Q1", sid);
      expect(store.getFlowCheckpoint(flowId)!.settledEventKey).toBe(runs[1]!.key);
      store.recordFlowSettlementOutbox(flowId, runs[1]!.key, "different Q2", "late reader");
      const late = store.listUndeliveredSettlements("late reader").find(row => row.originSessionId === "late reader");
      expect(late?.report).toBe(runs[1]!.question);
      const pending = store.listUndeliveredSettlements(sid).map(row => row.settlementKey);
      expect(pending).toEqual(runs.slice(ackFirst ? 1 : 0).map(run => run.key));
    } finally { store.close(); rmSync(cwd, { recursive: true, force: true }); }
  });
}

test("a named recipient cannot claim an explicitly addressed default window's settlement", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "settlement-default-"));
  const store = new EnhanceStore(path.join(cwd, "state.sqlite"));
  try {
    const flowId = "review", mandate = store.upsertMandate({ flowId, goal: "Review" });
    const running = store.saveFlowCheckpoint({ flowId, status: "running", mandateId: mandate.id, originSessionId: "default",
      goal: mandate.goal, roleChain: ["reviewer"], snapshotJson: "{}", currentIndex: 0, repairRound: 0, maxRepairRounds: 0,
      lastHandoffId: null, updatedAt: new Date().toISOString() })!;
    store.saveFlowCheckpoint({ ...running, status: "completed" }, { settlementOutbox: {
      reportText: "Review complete", recipientSessionIds: [" default ", "ledger"],
    } });
    const recipients = (sid: string) => store.claimUndeliveredOutbox(sid, "claim-" + sid).map(row => row.recipientSessionId);
    expect(recipients("other")).toEqual([]);
    expect(recipients("ledger")).toEqual(["ledger"]);
    expect(recipients("default")).toEqual(["__default__"]);
  } finally { store.close(); rmSync(cwd, { recursive: true, force: true }); }
});

test("foreground blocked landing and a second background retry announce distinct settlements with one writer stage", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "settlement-blocked-")), pluginLockPath = path.join(cwd, "plugins.json");
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  git("init", "-q");
  git("config", "user.name", "test");
  git("config", "user.email", "test@local");
  writeFileSync(path.join(cwd, "original.txt"), "original");
  git("add", "original.txt");
  git("commit", "-qm", "base");
  writeFileSync(path.join(cwd, ".git/info/exclude"), "answer.txt\nplugins.json\n");
  writeFileSync(pluginLockPath, JSON.stringify({ settings: { "omp-enhance": {
    defaultRole: "on", flowRoutingMode: "auto", supervisorEnabled: false, soloBlindCritiqueMode: "off",
  } } }));
  const events: string[] = [];
  const pi = { cwd, getAllTools: () => [], sendMessage(event: { customType: string; content: string }) {
    if (event.customType === "omp-enhance-flow-event") events.push(event.content);
  } };
  const ctx = { cwd, hasUI: true, isIdle: () => true, sessionManager: {
    getSessionId: () => "owner", getBranch: () => [{ role: "user", content: "Deliver answer" }],
  } };
  let writes = 0;
  const hub = createWorkspaceHub(pi, { pluginLockPath, globalRolesDir: path.join(cwd, "none"), builtinRolesDir: path.resolve(import.meta.dir, "../../roles"),
    runnerFactory: () => ({ async runRoleTurn(step) {
      writes++;
      writeFileSync(path.join(step.cwd, "answer.txt"), "reviewed");
      const envelope: HandoffEnvelope = {
        id: "writer-" + writes, mandateId: step.mandate.id, mandateRev: step.mandate.rev, parentHandoffId: null,
        fromRole: step.role.id, toTarget: step.toTarget, verdict: "ready", summary: "wrote answer", artifacts: changedFiles(step.cwd, "answer.txt"),
        verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: new Date().toISOString(),
      };
      step.store.saveHandoff(envelope);
      return { envelope, observedCalls: [], assistantText: envelope.summary, usage: null };
    } }),
  });
  const ws = hub.getWorkspace(ctx);
  type Tool = Parameters<Parameters<typeof registerFlowTool>[0]>[0];
  const tools = new Map<string, Tool>();
  registerFlowTool(tool => tools.set(tool.name, tool), schemaKit(pi), hub);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await tools.get(name)!.execute(args, ctx) as { content: { text: string }[] };
    return JSON.parse(result.content[0]!.text);
  };
  try {
    const first = await call("enhance_flow_start", { roles: ["worker"], goal: "Deliver answer", wait: true });
    expect(first.status).toBe("blocked");
    const { flowId } = first;
    const firstKey = ws.store.getFlowCheckpoint(flowId)!.settledEventKey;
    const done = Promise.withResolvers<void>();
    const off = ws.room.subscribe(() => { if (ws.room.getSnapshot().status === "blocked") done.resolve(); });
    try {
      expect(await call("enhance_flow_control", { flowId, action: "resume", wait: false })).toMatchObject({ resumed: true, background: true });
      await done.promise;
    } finally { off(); }
    const second = ws.store.getFlowCheckpoint(flowId)!;
    expect(second.status).toBe("blocked");
    expect(second.settledEventKey).not.toBe(firstKey);
    expect(writes).toBe(1);
    hub.replayUndeliveredSettlements(ctx, ws);
    expect(events).toHaveLength(1);
    expect(events[0]).toContain("blocked");
    expect(hub.replayUndeliveredSettlements(ctx, ws)).toBe(0);
  } finally { await hub.disposeAll(); rmSync(cwd, { recursive: true, force: true }); }
});
