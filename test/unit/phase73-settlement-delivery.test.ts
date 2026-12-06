import { projectWaitingContext } from "../../src/omp/settlement-context.ts";
import { confirmHostSyncResults, reserveSyncResult } from "../../src/omp/settlement-receipts.ts";
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EnhanceStore } from "../../src/core/store.ts";
import { CURRENT_SCHEMA_VERSION } from "../../src/core/store-schema.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { registerFlowTool } from "../../src/omp/flow-tool.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { schemaKit } from "../../src/omp/tools.ts";

function fixture(ask = false) {
  const cwd = mkdtempSync(path.join(tmpdir(), "settlement-recipients-"));
  const pluginLockPath = path.join(cwd, "settings.json");
  writeFileSync(pluginLockPath, JSON.stringify({ settings: { "omp-enhance": {
    defaultRole: "on", flowRoutingMode: "auto", supervisorEnabled: false, soloBlindCritiqueMode: "off",
  } } }));
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const hubs = new Set<ReturnType<typeof createWorkspaceHub>>();
  function open(sid: string) {
    const events: string[] = [], wakeups: boolean[] = [];
    const pi = { cwd, getAllTools: () => [], sendMessage(msg: { customType: string; content: string }, options: { triggerTurn: boolean }) {
      if (msg.customType === "omp-enhance-flow-event") {
        events.push(msg.content); wakeups.push(options.triggerTurn);
        branch.push({ type: "custom_message", ...msg });
      }
    } };
    const hub = createWorkspaceHub(pi, {
      pluginLockPath, builtinRolesDir: path.resolve(import.meta.dir, "../../roles"), globalRolesDir: path.join(cwd, "none"),
      runnerFactory: () => ({ async runRoleTurn(step) {
        entered.resolve();
        await release.promise;
        const observedCalls = [{ toolCallId: "read", toolName: "read", isError: false, touchedPaths: [], timestamp: new Date().toISOString() }];
        const question = step.replyText ? "Which time zone?" : "Which dates?";
        const envelope = createAndVerifyHandoff({ ...step, verdict: ask ? "needs_input" : "ready", observedCalls,
          summary: ask ? question : "Reviewed both dates", ...(ask ? { questionsForUser: [question] } : {}),
        });
        return { observedCalls, envelope, assistantText: envelope.summary, usage: null };
      } }),
    });
    hubs.add(hub);
    const branch: Record<string, unknown>[] = [{ role: "user", content: "Review the dates" }];
    const ctx = { cwd, hasUI: true, isIdle: () => true, sessionManager: {
      getSessionId: () => sid, getSessionFile: () => path.join(cwd, sid + ".jsonl"), getBranch: () => branch,
      flush: () => writeFileSync(path.join(cwd, sid + ".jsonl"), branch.map(e => JSON.stringify(e)).join("\n") + "\n"),
    } };
    const ws = hub.getWorkspace(ctx);
    type Tool = Parameters<Parameters<typeof registerFlowTool>[0]>[0];
    const tools = new Map<string, Tool>();
    registerFlowTool(t => tools.set(t.name, t), schemaKit(pi), hub);
    const call = async (name: string, params: Record<string, unknown>, callCtx: typeof ctx & { turnOrigin?: string } = ctx) => {
      const result = await tools.get(name)!.execute(params, callCtx) as { content: Array<{ text: string }>; details?: unknown };
      const message = { role: "toolResult", toolName: name, ...result };
      if (result.details) {
        branch.push({ type: "message", message });
        confirmHostSyncResults(callCtx, sid, [message], () => ws.store);
      }
      return JSON.parse(result.content[0]!.text);
    };
    return {
      ws, events, wakeups,
      projectEvents: () => projectWaitingContext(branch, () => [ws], () => sid)?.messages.map(m => m.content),
      replay: () => hub.replayUndeliveredSettlements(ctx, ws),
      start: (wait = false) => call("enhance_flow_start", { roles: ["reviewer"], goal: "Review both dates", wait }),
      resume: (flowId: string, questionKey: string) => call("enhance_flow_control", { action: "resume", flowId, wait: true,
        message: "Use both dates", proxyBasis: "user_mandate", evidenceRef: "Review both dates", questionKey,
      }, { ...ctx, turnOrigin: "extension" }),
      steer: (flowId: string) => call("enhance_flow_steer", { flowId, message: "Also compare the dates", steerMode: "supplement", wait: true }),
      interrupt: () => hub.inputSync.onHostUserInput({ id: "query", text: "进度如何？" }, ctx, () => ({ originWs: ws, allWorkspaces: [ws] })),
      close: async () => { await hub.disposeAll(); hubs.delete(hub); },
    };
  }
  return { open, entered, release, async close() {
    release.resolve();
    for (const h of hubs) await h.disposeAll();
    rmSync(cwd, { recursive: true, force: true });
  } };
}

describe("settlement belongs to the session waiting for this run", () => {
  for (const interruptAt of ["running", "completed"] as const) {
    test("same-window input while " + interruptAt, async () => {
      const f = fixture(), a = f.open("owner"), finished = Promise.withResolvers<void>();
      const off = a.ws.room.subscribe(() => {
        if (a.ws.room.getSnapshot().status !== "completed") return;
        if (interruptAt === "completed") queueMicrotask(a.interrupt);
        finished.resolve();
      });
      try {
        const response = a.start(true);
        await f.entered.promise;
        if (interruptAt === "running") {
          a.interrupt();
          expect(await response).toMatchObject({ detachedOnUserInput: true, status: "running" });
        }
        f.release.resolve();
        await finished.promise;
        const result = await response;
        if (result.detachedOnUserInput) {
          expect(result.finalEnvelope).toBeUndefined();
          expect(result.questionKey).toBeUndefined();
        } else {
          expect(result).toMatchObject({ status: "completed", finalEnvelope: { summary: "Reviewed both dates" } });
        }
        a.replay();
        expect(a.events).toHaveLength(result.detachedOnUserInput ? 1 : 0);
        expect(a.replay()).toBe(0);
      } finally { off(); await f.close(); }
    });
  }

  for (const detach of [false, true]) {
    test(detach ? "detached peer can reopen and replay exactly once" : "peer receives full result even when replay races its wait", async () => {
      const f = fixture(), a = f.open("owner");
      let b = f.open("peer");
      const finished = Promise.withResolvers<void>();
      const off = a.ws.room.subscribe(() => {
        if (a.ws.room.getSnapshot().status !== "completed") return;
        if (!detach) b.replay();
        finished.resolve();
      });
      try {
        const { flowId } = await a.start();
        await f.entered.promise;
        const response = b.steer(flowId);
        if (detach) {
          b.interrupt();
          expect(await response).toMatchObject({ detachedOnUserInput: true, status: "running" });
          await b.close();
        }
        f.release.resolve();
        await finished.promise;
        if (detach) b = f.open("peer");
        else expect(await response).toMatchObject({ status: "completed", finalEnvelope: { summary: "Reviewed both dates" } });
        b.replay();
        a.replay();
        expect(b.events).toHaveLength(detach ? 1 : 0);
        expect(a.events).toHaveLength(1);
        expect(b.replay()).toBe(0);
        expect(b.ws.store.getFlowCheckpoint(flowId)?.reviserSessionIds ?? []).toEqual([]);
        const cp = b.ws.store.getFlowCheckpoint(flowId)!;
        b.ws.store.saveFlowCheckpoint({ ...cp, status: "running" });
        b.ws.store.saveFlowCheckpoint({ ...cp, status: "waiting_input" });
        expect(b.replay()).toBe(0);
      } finally { off(); await f.close(); }
    });
  }

  test("synchronous start and resume return the key frozen for each distinct question", async () => {
    const f = fixture(true), a = f.open("owner");
    try {
      f.release.resolve();
      const first = await a.start(true);
      const { flowId } = first;
      expect(first.status).toBe("waiting_input");
      expect(first.questionKey).toMatch(/^wq:/);
      expect(first.questionKey).toBe(a.ws.store.getFlowCheckpoint(flowId)?.waitingQuestionKey);
      const second = await a.resume(flowId, first.questionKey);
      expect(second.status).toBe("waiting_input");
      expect(second.questionKey).toBe(a.ws.store.getFlowCheckpoint(flowId)?.waitingQuestionKey);
      expect(second.questionKey).not.toBe(first.questionKey);
      expect(a.replay()).toBe(0);
    } finally { await f.close(); }
  });

  test("a newer checkpoint cannot replace the question key on an older foreground result", async () => {
    const f = fixture(true), a = f.open("owner"), peer = new EnhanceStore(a.ws.store.dbPath);
    let emittedKey: string | null | undefined;
    const off = a.ws.room.subscribe(() => {
      const snap = a.ws.room.getSnapshot();
      if (snap.status !== "waiting_input" || !snap.flowId || emittedKey) return;
      const cp = peer.getFlowCheckpoint(snap.flowId)!;
      emittedKey = cp.waitingQuestionKey;
      peer.saveFlowCheckpoint(cp, { settlementOutbox: {
        settlementKey: "later", reportText: "The next question", waitingQuestionKey: "wq:newer",
      } });
    });
    try {
      f.release.resolve();
      const result = await a.start(true);
      expect(emittedKey).toMatch(/^wq:/);
      expect(result.questionKey).toBeUndefined();
      expect(result.settlementKey).not.toBe("later");
      expect(result.deliveryState).toBe("settlement_report");
      expect(result.settlementReport).toContain("Which dates?");
      expect(result.settlementReport).not.toContain("enhance_flow_control");
      expect(result.finalEnvelope).toBeUndefined();
      expect(peer.getFlowCheckpoint(result.flowId)?.waitingQuestionKey).toBe("wq:newer");
    } finally { off(); peer.close(); await f.close(); }
  });

  for (const [next, remote] of [["cancelled", false], ["running", false], ["cancelled", true], ["running", true]] as const) {
    test(`Q1 reservation carries only history after ${next} (remote wait: ${remote})`, async () => {
      const f = fixture(true), a = f.open("owner"), recipient = remote ? f.open("peer") : a;
      const store = recipient.ws.store, peer = new EnhanceStore(store.dbPath);
      const reserve = store.reserveSyncSettlement.bind(store);
      store.reserveSyncSettlement = (...args) => {
        const acquired = reserve(...args), { flowId, settlementKey } = args[0];
        const cp = peer.getFlowCheckpoint(flowId)!;
        if (next === "cancelled") peer.cancelFlowCheckpoint(flowId);
        else {
          const { leaseToken } = peer.acquireProjectFlowLease(flowId);
          peer.saveFlowCheckpoint({ ...cp, status: "running", leaseToken }, { expectedLeaseToken: leaseToken });
        }
        expect(peer.getFlowCheckpoint(flowId)).toMatchObject({ status: next, settledEventKey: settlementKey });
        return acquired;
      };
      try {
        let pending;
        if (remote) {
          const { flowId } = await a.start();
          await f.entered.promise;
          pending = recipient.steer(flowId);
        } else pending = a.start(true);
        f.release.resolve();
        const result = await pending;
        expect(result.deliveryState).toBe("settlement_report");
        expect(result.settlementReport).toContain("Which dates?");
        expect(result.settlementReport).not.toContain("enhance_flow_control");
        expect(result.questionKey).toBeUndefined();
        expect(result.finalEnvelope).toBeUndefined();
      } finally { peer.close(); await f.close(); }
    });
  }

  test("remote synchronous steer returns the key of the reported waiting checkpoint", async () => {
    const f = fixture(true), a = f.open("owner"), b = f.open("peer");
    try {
      const { flowId } = await a.start();
      await f.entered.promise;
      const pending = b.steer(flowId);
      f.release.resolve();
      const result = await pending;
      expect(result.status).toBe("waiting_input");
      expect(result.questionKey).toMatch(/^wq:/);
      expect(result.questionKey).toBe(a.ws.store.getFlowCheckpoint(flowId)?.waitingQuestionKey);
      expect(b.replay()).toBe(0);
    } finally { await f.close(); }
  });

  test("peer's first poll after Q2 returns the stored Q1 report and acknowledges only Q1", async () => {
    const f = fixture(true), a = f.open("owner"), b = f.open("peer"), peer = new EnhanceStore(a.ws.store.dbPath);
    let q1: string | undefined, oldLease: string | null | undefined;
    const off = a.ws.room.subscribe(() => {
      const snap = a.ws.room.getSnapshot();
      if (!snap.flowId || snap.status !== "waiting_input" || q1) return;
      const cp = peer.getFlowCheckpoint(snap.flowId)!;
      q1 = cp.settledEventKey!;
      peer.saveFlowCheckpoint({ ...cp, status: "running" });
      peer.saveFlowCheckpoint(cp, { settlementOutbox: { settlementKey: "q2", reportText: "Later question",
        waitingQuestionKey: "wq:newer", recipientSessionIds: ["peer"] } });
    });
    try {
      const { flowId } = await a.start();
      await f.entered.promise;
      oldLease = a.ws.store.getFlowCheckpoint(flowId)?.leaseToken;
      const pending = b.steer(flowId);
      f.release.resolve();
      const result = await pending;
      expect(result).toMatchObject({ deliveryState: "settlement_report", settlementKey: q1, settlementReport: expect.stringContaining("Which dates?") });
      expect(result.questionKey).toBeUndefined();
      expect(peer.listUndeliveredSettlements("peer").map(r => r.settlementKey)).toEqual([peer.getFlowCheckpoint(flowId)!.settledEventKey!]);
      expect(oldLease).toBeTruthy();
      const late = peer.settlementWait(flowId, "late", oldLease!);
      await late.subscribe();
      expect(late.event()?.settlementKey).toBe(q1);
      expect(peer.listUndeliveredSettlements("late").map(r => r.settlementKey)).toEqual([q1!]);
    } finally { off(); peer.close(); await f.close(); }
  });

  for (const offline of [false, true]) {
    test(`a superseded Q1 carries history without Q1 actions (offline: ${offline})`, async () => {
      const f = fixture(true), owner = f.open("owner");
      let peer = f.open("peer");
      const settled = Promise.withResolvers<void>();
      const off = owner.ws.room.subscribe(() => { if (owner.ws.room.getSnapshot().status === "waiting_input") settled.resolve(); });
      try {
        const { flowId } = await owner.start();
        await f.entered.promise;
        const waiting = peer.steer(flowId);
        if (offline) { peer.interrupt(); expect((await waiting).detachedOnUserInput).toBe(true); await peer.close(); }
        f.release.resolve();
        await settled.promise;
        const q1 = owner.ws.store.getFlowCheckpoint(flowId)!.waitingQuestionKey!;
        const q2 = await owner.resume(flowId, q1);
        expect(q2.questionKey).not.toBe(q1);
        expect(q2.finalEnvelope.questionsForUser).toEqual(["Which time zone?"]);
        if (offline) { peer = f.open("peer"); expect(peer.replay()).toBe(1); }
        if (offline) expect(peer.wakeups).toEqual([false]);
        const report = offline ? peer.events[0] : (await waiting).settlementReport;
        expect(report).toContain("[Flow history");
        expect(report).toContain("Which dates?");
        expect(report).not.toContain(q1);
        expect(report).not.toContain("enhance_flow_control");
        expect(report).not.toContain("Ask each distinct question");
        expect(peer.replay()).toBe(0);
      } finally { off(); await f.close(); }
    });
  }

  test("busy subscription yields to host input and confirms detachment only after durable registration", async () => {
    const f = fixture(), a = f.open("owner"), b = f.open("peer");
    const finished = Promise.withResolvers<void>();
    const off = a.ws.room.subscribe(() => { if (a.ws.room.getSnapshot().status === "completed") finished.resolve(); });
    let locker: Database | undefined;
    try {
      const { flowId } = await a.start();
      await f.entered.promise;
      const subscribe = b.ws.store.settlementWait.bind(b.ws.store);
      b.ws.store.settlementWait = (...args) => {
        const observer = subscribe(...args);
        locker = new Database(b.ws.store.dbPath);
        locker.exec("BEGIN IMMEDIATE");
        return observer;
      };
      const begin = performance.now();
      let returned = false;
      const wait = b.steer(flowId).then(result => { returned = true; return result; });
      b.interrupt();
      await new Promise(resolve => setImmediate(resolve));
      expect(performance.now() - begin).toBeLessThan(150);
      expect(returned).toBe(false);
      locker!.exec("ROLLBACK");
      expect(await wait).toMatchObject({ detachedOnUserInput: true });
      await b.close();
      f.release.resolve();
      await finished.promise;
      const reopened = f.open("peer");
      expect(reopened.replay()).toBe(1);
      expect(reopened.replay()).toBe(0);
    } finally { off(); locker?.close(); await f.close(); }
  });

  test("a rejected local steer leaves no settlement subscription", async () => {
    const f = fixture(), a = f.open("owner");
    let db: Database | undefined;
    try {
      const { flowId } = await a.start();
      await f.entered.promise;
      a.ws.room.postUserSteer = async () => { throw new Error("Steer declined"); };
      expect(await a.steer(flowId)).toMatchObject({ error: "Steer declined" });
      db = new Database(a.ws.store.dbPath, { readonly: true });
      expect(db.query("SELECT 1 FROM flow_settlement_waiters WHERE flow_id = ?").get(flowId)).toBeNull();
    } finally { db?.close(); await f.close(); }
  });

  test("two peer waiters independently consume via sync result and Outbox", async () => {
    const f = fixture(), a = f.open("owner"), b = f.open("B"), c = f.open("C");
    try {
      const { flowId } = await a.start();
      await f.entered.promise;
      const waitingB = b.steer(flowId), waitingC = c.steer(flowId);
      c.interrupt();
      expect(await waitingC).toMatchObject({ detachedOnUserInput: true, status: "running" });
      f.release.resolve();
      expect(await waitingB).toMatchObject({ status: "completed", finalEnvelope: { summary: "Reviewed both dates" } });
      a.replay(); b.replay(); c.replay();
      expect([a.events.length, b.events.length, c.events.length]).toEqual([1, 0, 1]);
      expect(c.replay()).toBe(0);
    } finally { await f.close(); }
  });

  test("sync ACK under a write lock leaves the host responsive and no duplicate receipt", async () => {
    const f = fixture(), a = f.open("owner");
    let locker: Database | undefined;
    try {
      const start = a.start(true);
      await f.entered.promise;
      let elapsed: number | undefined;
      const confirm = a.ws.store.confirmOutboxDelivered.bind(a.ws.store);
      a.ws.store.confirmOutboxDelivered = (...args) => {
        a.ws.store.confirmOutboxDelivered = confirm;
        locker = new Database(a.ws.store.dbPath);
        locker.exec("BEGIN IMMEDIATE");
        const t = performance.now();
        setImmediate(() => { elapsed = performance.now() - t; });
        return confirm(...args);
      };
      f.release.resolve();
      expect(await start).toMatchObject({ status: "completed", finalEnvelope: { summary: "Reviewed both dates" } });
      await new Promise(resolve => setImmediate(resolve));
      expect(elapsed).toBeLessThan(150);
      expect(a.ws.store.listUndeliveredSettlements("owner")).toHaveLength(1);
      locker!.exec("ROLLBACK");
      expect(a.replay()).toBe(0);
    } finally { locker?.close(); await f.close(); }
  });

  test("native and stored default-session aliases confirm the same recipient", async () => {
    const f = fixture(), a = f.open(" default ");
    try {
      f.release.resolve();
      expect(await a.start(true)).toMatchObject({ status: "completed", finalEnvelope: { summary: "Reviewed both dates" } });
      expect(a.ws.store.listUndeliveredSettlements("__default__")).toBeEmpty();
      expect(a.replay()).toBe(0);
    } finally { await f.close(); }
  });

  test("a lock at the time of reservation gives the full report to the Outbox only", async () => {
    const f = fixture(), a = f.open("owner");
    let locker: Database | undefined;
    try {
      const start = a.start(true);
      await f.entered.promise;
      const reserve = a.ws.store.reserveSyncSettlement.bind(a.ws.store);
      a.ws.store.reserveSyncSettlement = (...args) => {
        locker = new Database(a.ws.store.dbPath);
        locker.exec("BEGIN IMMEDIATE");
        return reserve(...args);
      };
      f.release.resolve();
      const result = await start;
      expect(result.deliveryState).toBe("settlement_notification");
      expect(result.finalEnvelope).toBeUndefined();
      locker!.exec("ROLLBACK");
      expect(a.replay()).toBe(1);
      expect(a.events[0]).toContain("Reviewed both dates");
      expect(a.replay()).toBe(0);
    } finally { locker?.close(); await f.close(); }
  });

  test("a reclaimed reservation cannot return a second full report", async () => {
    const f = fixture(), a = f.open("owner"), b = f.open("owner"), store = a.ws.store;
    let db: Database | undefined;
    const reserve = store.reserveSyncSettlement.bind(store);
    store.reserveSyncSettlement = (...args) => {
      const acquired = reserve(...args);
      db = new Database(store.dbPath);
      expect(acquired).toBe(true);
      db.query("UPDATE flow_settlement_outbox SET claimed_at = ? WHERE claimed_by = ?").run(new Date(0).toISOString(), args[0].claimId);
      expect(b.replay()).toBe(1);
      return acquired;
    };
    try {
      f.release.resolve();
      const result = await a.start(true);
      expect(result.deliveryState).toBe("settlement_notification");
      expect(result.finalEnvelope).toBeUndefined();
      expect(b.events).toHaveLength(1);
      expect(b.events[0]).toContain("Reviewed both dates");
    } finally { db?.close(); await f.close(); }
  });

  test("a live host holding a full result keeps ownership until its native receipt", async () => {
    const f = fixture(), a = f.open("owner"), b = f.open("owner"), store = a.ws.store;
    let db: Database | undefined;
    const present = store.presentSyncSettlement.bind(store);
    store.presentSyncSettlement = (...args) => {
      const presented = present(...args);
      expect(presented).toBeTruthy();
      db = new Database(store.dbPath);
      db.query("UPDATE flow_settlement_outbox SET claimed_at = ? WHERE claimed_by = ?").run(new Date(0).toISOString(), presented!.claimId);
      expect(b.replay()).toBe(0);
      return presented;
    };
    try {
      f.release.resolve();
      expect(await a.start(true)).toMatchObject({ status: "completed", finalEnvelope: { summary: "Reviewed both dates" } });
      expect(b.replay()).toBe(0);
      expect(b.events).toBeEmpty();
    } finally { db?.close(); await f.close(); }
  });

  for (const persisted of [false, true]) {
    test(`reopening a disposed host reconciles its claim after SQLite contention (persisted=${persisted})`, async () => {
      const f = fixture(), a = f.open("owner"), store = a.ws.store, peer = new EnhanceStore(store.dbPath), flowId = "handoff-close";
      const mandate = store.upsertMandate({ flowId, goal: "Review" });
      const cp = store.saveFlowCheckpoint({ flowId, mandateId: mandate.id, goal: mandate.goal, status: "completed", roleChain: ["reviewer"],
        currentIndex: 0, repairRound: 0, maxRepairRounds: 1, lastHandoffId: null, snapshotJson: "{}", updatedAt: new Date().toISOString(),
        originSessionId: "owner" }, { settlementOutbox: { settlementKey: "result", reportText: "Reviewed" } });
      const receipt = reserveSyncResult(store, a.ws.cwd, flowId, cp!.settledEventKey!, "owner").syncReceipt!;
      const locker = new Database(store.dbPath);
      try {
        expect(receipt).toBeTruthy();
        locker.exec("BEGIN IMMEDIATE");
        store.close();
        locker.exec("ROLLBACK");
        const deadline = Date.now() + 3000;
        while (locker.query("SELECT 1 FROM flow_settlement_outbox WHERE claimed_pid IS NOT NULL").get()) {
          if (Date.now() > deadline) throw new Error("Disposed presentation remained live");
          await Bun.sleep(10);
        }
        const claim = peer.claimUndeliveredOutbox("owner", "next-window", null, {
          readReceipts: () => ({ persistent: true, receipts: persisted ? [receipt] : [] }),
        });
        expect(claim.map(r => r.report)).toEqual(persisted ? [] : ["Reviewed"]);
        if (!persisted) expect(peer.confirmOutboxDelivered("next-window", claim)).toBe(1);
        expect(peer.listUndeliveredSettlements("owner")).toBeEmpty();
      } finally { locker.close(); peer.close(); await f.close(); }
    });
  }

  test("two windows for one session cannot both return a complete settlement", async () => {
    const f = fixture(true), a = f.open("owner"), b = f.open("peer"), other = f.open("peer");
    const off = a.ws.room.subscribe(() => {
      if (a.ws.room.getSnapshot().status === "waiting_input") other.replay();
    });
    try {
      const { flowId } = await a.start();
      await f.entered.promise;
      const wait = b.steer(flowId);
      f.release.resolve();
      const result = await wait;
      expect(result.deliveryState).toBe("settlement_notification");
      expect(result.finalEnvelope).toBeUndefined();
      expect(other.events).toHaveLength(1);
      expect(other.events[0]).not.toContain("enhance_flow_control");
      expect(other.projectEvents()?.at(-1)).toContain("Which dates?");
      expect(b.replay()).toBe(0);
    } finally { off(); await f.close(); }
  });

  test("cancel and manual pause retire subscribers before the next run", async () => {
    const f = fixture(), a = f.open("owner");
    let db: Database | undefined;
    try {
      for (const status of ["cancelled", "interrupted"] as const) {
        const flowId = status, store = a.ws.store, mandate = store.upsertMandate({ flowId, goal: "Review" });
        const cp = store.saveFlowCheckpoint({ flowId, originSessionId: "owner", mandateId: mandate.id, goal: mandate.goal,
          roleChain: ["reviewer"], status: "running", snapshotJson: "{}", currentIndex: 0, repairRound: 0, maxRepairRounds: 0,
          lastHandoffId: null, updatedAt: new Date().toISOString() })!;
        db ??= new Database(a.ws.store.dbPath);
        await store.settlementWait(flowId, "peer", null).subscribe();
        if (status === "cancelled") store.cancelFlowCheckpoint(flowId);
        else store.saveFlowCheckpoint({ ...cp, status, snapshotJson: JSON.stringify({ reason: "Paused by user" }) });
        expect(db.query("SELECT 1 FROM flow_settlement_waiters WHERE flow_id = ?").get(flowId)).toBeNull();
        store.saveFlowCheckpoint(cp);
        store.saveFlowCheckpoint({ ...cp, status: "completed" });
        expect(store.listUndeliveredSettlements("peer")).toBeEmpty();
      }
    } finally { db?.close(); await f.close(); }
  });

  test("upgrade and late subscription attach only to the already committed event", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "waiter-migrate-"));
    const file = path.join(cwd, "state.sqlite"), flowId = "review", sid = "late";
    let store = new EnhanceStore(file);
    try {
      const mandate = store.upsertMandate({ flowId, goal: "Review" });
      const cp = store.saveFlowCheckpoint({ flowId, mandateId: mandate.id, goal: mandate.goal,
        roleChain: ["reviewer"], status: "running", snapshotJson: "{}", currentIndex: 0, repairRound: 0, maxRepairRounds: 0,
        lastHandoffId: null, updatedAt: new Date().toISOString() })!;
      const settled = store.saveFlowCheckpoint({ ...cp, status: "completed" })!;
      store.close();
      const db = new Database(file);
      // Reconstruct the legacy on-disk identity as well as its missing columns.
      db.query("UPDATE flow_runs SET settled_event_key = ? WHERE flow_id = ?").run("review:completed:0", flowId);
      db.query("UPDATE flow_settlement_outbox SET settlement_key = ? WHERE settlement_key = ?").run("review:completed:0", settled.settledEventKey!);
      db.exec("ALTER TABLE flow_settlement_outbox DROP COLUMN event_status; ALTER TABLE flow_settlement_outbox DROP COLUMN historical_report");
      db.exec("DROP TRIGGER clear_previous_flow_waiters; DROP TABLE flow_settlement_waiters; ALTER TABLE flow_settlement_outbox DROP COLUMN run_token; PRAGMA user_version=36");
      db.close();
      store = new EnhanceStore(file);
      expect(store.listUndeliveredSettlements(sid).map(r => r.originSessionId)).toEqual(["__default__"]);
      await store.settlementWait(flowId, sid, null).subscribe();
      const event = store.listUndeliveredSettlements(sid).find(r => r.originSessionId === sid);
      expect(event?.settlementKey).toBe("review:completed:0");
      await store.acknowledgeSyncSettlement(flowId, event!.settlementKey, sid);
      await store.settlementWait(flowId, sid, null).subscribe();
      expect(store.listUndeliveredSettlements(sid)).toBeEmpty();
      expect(store.listUndeliveredSettlements("__default__").map(r => r.originSessionId)).toEqual(["__default__"]);
      const upgraded = new Database(file, { readonly: true });
      expect(upgraded.query("PRAGMA user_version").get()).toEqual({ user_version: CURRENT_SCHEMA_VERSION });
      upgraded.close();
    } finally { store.close(); rmSync(cwd, { recursive: true, force: true }); }
  });
});
