import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getRecentDiagnostics } from "../../src/core/diagnostics.ts";
import { EnhanceStore, isSqliteBusyError } from "../../src/core/store.ts";
import { captureUserTranscriptCursor } from "../../src/omp/flow-delivery.ts";
import { registerFlowTool } from "../../src/omp/flow-tool.ts";
import { schemaKit } from "../../src/omp/tools.ts";
import { fixture, flowId, sid, user } from "./phase58-outbox-fixture.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
function temp() {
  const dir = mkdtempSync(path.join(tmpdir(), "phase58-outbox-"));
  cleanup.push(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}
function open(...args: Parameters<typeof fixture>) {
  const f = fixture(...args);
  cleanup.push(() => f.hub.disposeAll());
  return f;
}
async function until(ok: () => boolean, timeout = 3500) {
  const end = Date.now() + timeout;
  while (!ok() && Date.now() < end) await Bun.sleep(10);
  expect(ok()).toBe(true);
}
function sql<T>(file: string, fn: (db: Database) => T): T {
  const db = new Database(file);
  try { return fn(db); } finally { db.close(); }
}
function statuses(file: string) {
  return sql(file, db => db.query("SELECT status FROM flow_settlement_outbox ORDER BY rowid").values().flat());
}
function seed({ ws }: ReturnType<typeof open>) {
  const m = ws.store.upsertMandate({ goal: "Review", flowId });
  ws.store.saveFlowCheckpoint({
    flowId, mandateId: m.id, goal: m.goal, roleChain: ["reviewer"], status: "completed", currentIndex: 1,
    repairRound: 0, lastHandoffId: null, maxRepairRounds: 0, originSessionId: sid, updatedAt: new Date().toISOString(),
    snapshotJson: JSON.stringify({ flowId, status: "completed", stages: [] }),
  }, { settlementOutbox: { settlementKey: "event", reportText: "Review complete", recipientSessionIds: [sid] } });
}

// Pre-arm a separate Bun process so its startup time is outside the heartbeat
// sample. The lock handoff is synchronous only to put BEGIN between two calls.
async function writer(file: string, duration: number) {
  const marker = path.join(temp(), "writer");
  const child = Bun.spawn([process.execPath, "-e", `
    import { Database } from "bun:sqlite";
    import { existsSync, writeFileSync } from "node:fs";
    const [file, marker, duration] = process.argv.slice(1);
    const db = new Database(file);
    writeFileSync(marker + ".ready", "");
    while (!existsSync(marker)) Bun.sleepSync(1);
    db.exec("BEGIN IMMEDIATE");
    writeFileSync(marker + ".locked", "");
    Bun.sleepSync(Number(duration));
    db.exec("ROLLBACK");
    db.close();
  `, file, marker, String(duration)], { stderr: "inherit" });
  cleanup.push(() => { if (child.exitCode === null) child.kill(); });
  await until(() => existsSync(marker + ".ready"));
  return {
    exited: child.exited,
    lock() {
      writeFileSync(marker, "");
      const end = Date.now() + 2000;
      while (!existsSync(marker + ".locked") && Date.now() < end) Bun.sleepSync(1);
      if (!existsSync(marker + ".locked")) throw new Error("SQLite writer did not acquire its lock");
    },
  };
}

describe("Phase 58 · outbox write retries and waiting receipts", () => {
  for (const mode of ["foreground busy", "send refused"] as const) {
    test(`380ms external writer during release · ${mode}`, async () => {
      const accepted: string[] = [];
      let attempts = 0, busy = 0, releases = 0;
      const f = open(temp(), msg => {
        attempts++;
        if (mode === "send refused" && attempts === 1) return false;
        accepted.push(msg.content);
        return true;
      });
      seed(f);
      const { hub, ws, ctx } = f, file = ws.store.dbPath;
      const lock = await writer(file, 380);
      const release = ws.store.releaseOutboxClaim.bind(ws.store);
      ws.store.releaseOutboxClaim = (...args) => {
        if (++releases === 1) lock.lock();
        try { return release(...args); }
        catch (err) { if (isSqliteBusyError(err)) busy++; throw err; }
      };
      if (mode === "foreground busy") {
        ctx.isIdle = () => false;
        hub.setForegroundTurnActive(true);
        hub.watchRemoteFlowSettlement(ws, flowId, sid, 1, ws, ctx);
      } else expect(hub.replayUndeliveredSettlements(ctx)).toBe(0);
      await until(() => busy > 0);
      expect(statuses(file)).toEqual(["claimed"]);
      expect(hub.pendingWakeups.size).toBe(1);
      expect(accepted).toHaveLength(0);
      if (mode === "foreground busy") {
        expect(await lock.exited).toBe(0);
        await until(() => statuses(file)[0] === "pending");
        expect(hub.pendingWakeups.size).toBe(1);
        expect(attempts).toBe(0);
        ctx.isIdle = () => true;
        hub.setForegroundTurnActive(false);
      }
      expect(await lock.exited).toBe(0);
      await until(() => accepted.length === 1 && !hub.pendingWakeups.size);
      expect(statuses(file)).toEqual(["delivered"]);
      expect(attempts).toBe(mode === "send refused" ? 2 : 1);
      console.info("[outbox release]", { mode, busy, releases, attempts, delivered: accepted.length, status: statuses(file) });
    });
  }

  test("same claimer skips its live lease, reclaims stale rows and immediately reclaims released rows", () => {
    const f = open(temp(), () => true);
    seed(f);
    const store = f.ws.store;
    const claim = () => store.claimUndeliveredOutbox(sid, "same-hub");
    expect(claim()).toHaveLength(1);
    expect(claim()).toHaveLength(0);
    sql(store.dbPath, db => db.run("UPDATE flow_settlement_outbox SET claimed_at = '2000-01-01T00:00:00.000Z'"));
    const reclaimed = claim();
    expect(reclaimed).toHaveLength(1);
    expect(store.releaseOutboxClaim("same-hub", reclaimed)).toBe(1);
    expect(store.confirmOutboxDelivered("same-hub", claim())).toBe(1);
  });

  for (const timing of ["pre-commit", "post-commit"] as const) {
    test(`atomic background settlement under 5.6s ${timing} lock keeps a 10ms heartbeat and delivers once`, async () => {
      const events: any[] = [];
      const f = open(temp(), msg => events.push(msg), true);
      const { store } = f.ws;
      store.upsertMandate({ goal: "init" });
      const lock = await writer(store.dbPath, 5600);
      let start = 0, last = 0, maxGap = 0, ticks = 0, redundant = 0;
      const tick = () => {
        if (!start) return;
        const now = performance.now();
        maxGap = Math.max(maxGap, now - last);
        last = now;
        ticks++;
      };
      const timer = setInterval(tick, 10);
      cleanup.push(() => clearInterval(timer));
      const save = store.saveFlowCheckpoint.bind(store), enqueue = store.recordFlowSettlementOutbox.bind(store);
      store.recordFlowSettlementOutbox = (...args) => { redundant++; return enqueue(...args); };
      store.saveFlowCheckpoint = (...args) => {
        if (!start && timing === "pre-commit" && args[1]?.settlementOutbox) {
          start = last = performance.now();
          lock.lock();
        }
        const saved = save(...args);
        if (!start && args[1]?.settlementOutbox) {
          start = last = performance.now();
          lock.lock();
        }
        return saved;
      };
      await f.start();
      await until(() => !!start);
      if (timing === "pre-commit") {
        expect(store.getFlowCheckpoint(flowId)?.status).toBe("running");
        expect(f.ws.room.getSnapshot().status).toBe("running");
        expect(store.getProjectFlowLease(flowId)).not.toBeNull();
        expect(statuses(store.dbPath)).toEqual([]);
        f.branch.push(user("u2", "Landscape."));
      } else expect(statuses(store.dbPath)).toEqual(["pending"]);
      expect(events).toHaveLength(0);
      expect(await lock.exited).toBe(0);
      await until(() => events.length > 0);
      tick();
      clearInterval(timer);
      console.info("[outbox heartbeat]", { timing, elapsed: performance.now() - start, ticks, maxGap, redundant, delivered: events.length });
      expect(maxGap).toBeLessThan(150);
      expect(ticks).toBeGreaterThan(100);
      expect(redundant).toBe(0);
      expect(events).toHaveLength(1);
      expect(store.getProjectFlowLease(flowId)).toBeNull();
      expect(store.getFlowCheckpoint(flowId)?.status).toBe("waiting_input");
      expect(store.getFlowCheckpoint(flowId)?.waitingUserMsgCount).toBe(1);
      expect(statuses(store.dbPath)).toEqual(["delivered"]);
      expect(f.hub.replayUndeliveredSettlements(f.ctx)).toBe(0);
    }, 15_000);
  }

  test("steer and goal during busy settlement preserve its fence, atomic outbox and heartbeat", async () => {
    const sent: unknown[] = [], { ws, ctx, start, hub } = open(temp(), msg => sent.push(msg), true);
    const { store, room } = ws, file = store.dbPath;
    store.upsertMandate({ goal: "init" });
    const lock = await writer(file, 450);
    const save = store.saveFlowCheckpoint.bind(store);
    let version: number | undefined, attempts = 0;
    store.saveFlowCheckpoint = (cp, opts) => {
      if (opts?.settlementOutbox && ++attempts === 1) {
        version = opts.expectedStateVersion;
        lock.lock();
      }
      return save(cp, opts);
    };
    await start();
    await until(() => attempts > 0);
    const before = performance.now();
    const steer = room.postUserSteer("keep this input", ctx);
    room.syncGoal("Revised goal");
    expect(await room.pauseActiveFlow()).toBe(false);
    expect(await room.cancelActiveFlow()).toBe(false);
    await Bun.sleep(10);
    expect(performance.now() - before).toBeLessThan(150);
    expect(store.getFlowCheckpoint(flowId)?.stateVersion).toBe(version!);
    expect((await steer).savedToCheckpoint).toBe(true);
    expect(await lock.exited).toBe(0);
    await until(() => sent.length > 0);
    expect(attempts).toBeGreaterThan(1);
    const cp = store.getFlowCheckpoint(flowId)!;
    expect(cp.stateVersion).toBe(version! + 1);
    expect(cp.status).toBe("waiting_input");
    expect(cp.goal).toBe("Revised goal");
    expect(store.listFlowSteers(flowId, { unconsumedOnly: true }).map(s => s.text)).toEqual(["keep this input"]);
    expect(store.getProjectFlowLease(flowId)).toBeNull();
    expect(statuses(file)).toEqual(["delivered"]);
    expect(hub.replayUndeliveredSettlements(ctx)).toBe(0);
    expect(sent).toHaveLength(1);
    expect(getRecentDiagnostics({ cwd: ws.cwd }).filter(d => d.cwd === ws.cwd && d.scope === "room:settle")).toEqual([]);
  });

  test("a permanently broken confirm cannot starve the next settlement in the same workspace", () => {
    const sent: unknown[] = [], f = open(temp(), msg => sent.push(msg));
    const { hub, ws, ctx } = f, { store } = ws;
    seed(f);
    const confirm = store.confirmOutboxDelivered.bind(store);
    let errors = 0;
    store.confirmOutboxDelivered = (claimer, items, ...rest) => {
      if (items.some(i => i.settlementKey === "event")) { errors++; throw new Error("broken confirm"); }
      return confirm(claimer, items, ...rest);
    };
    expect(hub.replayUndeliveredSettlements(ctx)).toBe(1);
    store.recordFlowSettlementOutbox(flowId, "next", "Next result", sid);
    for (let i = 0; i < 5; i++) hub.flushPendingWakeups(ctx);
    expect(errors).toBe(3);
    expect(sent).toHaveLength(2);
    expect(statuses(store.dbPath)).toEqual(["claimed", "delivered"]);
    expect(getRecentDiagnostics({ cwd: ws.cwd }).some(d => d.scope === "hub:outbox_write" && d.message.includes("3") && d.error?.includes("broken confirm"))).toBe(true);
  });

  test("a replaced lease fences the entire settlement, including its fallback enqueue", async () => {
    const sent: any[] = [], f = open(temp(), msg => sent.push(msg), true);
    const store = f.ws.store, save = store.saveFlowCheckpoint.bind(store);
    let replacement: string | undefined;
    store.saveFlowCheckpoint = (cp, opts) => {
      if (opts?.settlementOutbox && !replacement) {
        const peer = Bun.spawnSync([process.execPath, "-e", `
          import { EnhanceStore } from "./src/core/store.ts";
          const [file, id, token, mode, owner] = process.argv.slice(1);
          const db = new EnhanceStore(file);
          db.releaseProjectFlowLease(id, token);
          // Hold on behalf of the still-live parent after this separate writer exits.
          console.log(db.acquireScopedFlowLease(id, mode, Number(owner)).leaseToken);
          db.close();
        `, store.dbPath, flowId, opts.expectedLeaseToken!, cp.leaseMode ?? "write_main", String(process.pid)],
        { cwd: path.resolve(import.meta.dir, "../..") });
        if (peer.exitCode !== 0) throw new Error(peer.stderr.toString());
        replacement = peer.stdout.toString().trim();
      }
      return save(cp, opts);
    };
    await f.start();
    await until(() => !!replacement);
    await Bun.sleep(250);
    expect(store.getProjectFlowLease(flowId)?.leaseToken).toBe(replacement!);
    expect(store.getFlowCheckpoint(flowId)?.status).toBe("running");
    expect(f.ws.room.getSnapshot().status).toBe("running");
    expect(statuses(store.dbPath)).toEqual([]);
    expect(sent).toHaveLength(0);
    expect(f.hub.pendingWakeups.size).toBe(0);
  });

  test("an expired lease rejects settlement, records the failure and leaves the checkpoint recoverable", async () => {
    const sent: any[] = [], f = open(temp(), msg => sent.push(msg), true);
    const store = f.ws.store, save = store.saveFlowCheckpoint.bind(store);
    let settlements = 0;
    store.saveFlowCheckpoint = (cp, opts) => {
      if (opts?.settlementOutbox) {
        settlements++;
        sql(store.dbPath, db => db.run("UPDATE project_leases SET expires_at = '2000-01-01T00:00:00.000Z'"));
      }
      return save(cp, opts);
    };
    await f.start();
    await until(() => getRecentDiagnostics({ cwd: f.ws.cwd }).some(d => d.scope === "workspace:settle" && d.cwd === f.ws.cwd));
    expect(settlements).toBe(1);
    expect(store.getFlowCheckpoint(flowId)?.ownerPid ?? null).toBeNull();
    expect(f.ws.room.getSnapshot().status).toBe("interrupted");
    expect(statuses(store.dbPath)).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  test("fallback enqueue retries busy without a foreground event and preserves the first waiting cursor", async () => {
    const sent: any[] = [];
    const f = open(temp(), msg => sent.push(msg), true);
    const { store } = f.ws;
    store.upsertMandate({ goal: "init" });
    const lock = await writer(store.dbPath, 380);
    const save = store.saveFlowCheckpoint.bind(store), enqueue = store.recordFlowSettlementOutbox.bind(store);
    let busy = 0;
    store.saveFlowCheckpoint = (...args) => {
      const saved = save(...args);
      if (args[1]?.settlementOutbox) {
        // Simulate a checkpoint imported without the atomic outbox/guard.
        sql(store.dbPath, db => db.exec(`
          DELETE FROM flow_settlement_outbox;
          UPDATE flow_runs SET settled_event_key = NULL, waiting_user_msg_count = NULL, waiting_last_user_turn_key = NULL;
        `));
        lock.lock();
        return store.getFlowCheckpoint(flowId);
      }
      return saved;
    };
    store.recordFlowSettlementOutbox = (...args) => {
      try { return enqueue(...args); }
      catch (err) { if (isSqliteBusyError(err)) busy++; throw err; }
    };
    await f.start();
    await until(() => busy > 0);
    expect(f.hub.pendingWakeups.size).toBe(1);
    expect(statuses(store.dbPath)).toEqual([]);
    f.branch.push(user("u2", "Landscape."));
    expect(await lock.exited).toBe(0);
    await until(() => sent.length === 1 && !f.hub.pendingWakeups.size);
    expect(sent[0].details.waitingCursors[flowId].count).toBe(1);
    expect(store.getFlowCheckpoint(flowId)?.waitingUserMsgCount).toBe(1);
    expect(f.hub.isSelfResumeBlockedDuringWakeup(flowId, f.ctx)).toBe(false);
    expect(statuses(store.dbPath)).toEqual(["delivered"]);
    console.info("[outbox enqueue]", { busy, delivered: sent.length });
  });

  test("accepted follow-up waits for its registered occurrence and the native persistence barrier", async () => {
    const sent: any[] = [], f = open(temp(), msg => sent.push(msg), false, false);
    const persisted = Promise.withResolvers<void>();
    Object.assign(f.ctx.sessionManager, { flush: () => persisted.promise });
    seed(f);
    expect(f.hub.replayUndeliveredSettlements(f.ctx)).toBe(1);
    expect(statuses(f.ws.store.dbPath)).toEqual(["claimed"]);
    f.branch.push({ ...sent[0], details: { eventIds: ["other-flow::event"] }, type: "custom_message" });
    expect(f.hub.replayUndeliveredSettlements(f.ctx)).toBe(0);
    expect(statuses(f.ws.store.dbPath)).toEqual(["claimed"]);
    f.branch.push({ ...sent[0], type: "custom_message" });
    f.hub.flushPendingWakeups(f.ctx);
    expect(statuses(f.ws.store.dbPath)).toEqual(["claimed"]);
    persisted.resolve();
    await until(() => statuses(f.ws.store.dbPath)[0] === "delivered");
    expect(sent).toHaveLength(1);
  });

  test("legacy registered event on disk confirms even when the host lacks a flush barrier", async () => {
    const sent: any[] = [], f = open(temp(), msg => sent.push(msg));
    const file = f.ctx.sessionManager.getSessionFile()!;
    writeFileSync(file, JSON.stringify({ type: "session", id: sid }) + "\n");
    Reflect.deleteProperty(f.ctx.sessionManager, "flush");
    seed(f);
    expect(f.hub.replayUndeliveredSettlements(f.ctx)).toBe(1);
    expect(statuses(f.ws.store.dbPath)).toEqual(["claimed"]);
    await Bun.file(file).text();
    expect(statuses(f.ws.store.dbPath)).toEqual(["claimed"]);
    writeFileSync(file, f.branch.map(e => JSON.stringify(e)).join("\n") + "\n");
    await until(() => statuses(f.ws.store.dbPath)[0] === "delivered");
    expect(sent).toHaveLength(1);
  });

  test("an ephemeral custom event suppresses repeated polling and leaves durable recovery pending", () => {
    const sent: any[] = [], f = open(temp(), msg => sent.push(msg));
    f.ctx.sessionManager.getSessionFile = () => undefined;
    seed(f);
    expect(f.hub.replayUndeliveredSettlements(f.ctx)).toBe(1);
    expect(f.hub.replayUndeliveredSettlements(f.ctx)).toBe(0);
    expect(statuses(f.ws.store.dbPath)).toEqual(["claimed"]);
    expect(sent).toHaveLength(1);
  });

  test("a busy confirm survives a session switch without replaying the notification", async () => {
    let attempts = 0;
    const f = open(temp(), () => { attempts++; lock.lock(); return true; });
    seed(f);
    const lock = await writer(f.ws.store.dbPath, 380);
    expect(f.hub.replayUndeliveredSettlements(f.ctx)).toBe(1);
    expect(statuses(f.ws.store.dbPath)).toEqual(["claimed"]);
    expect(f.hub.pendingWakeups.size).toBe(1);
    const other = { ...f.ctx, sessionManager: { getSessionId: () => "other" } };
    expect(f.hub.replayUndeliveredSettlements(other)).toBe(0);
    expect(await lock.exited).toBe(0);
    await until(() => statuses(f.ws.store.dbPath)[0] === "delivered");
    expect(f.hub.replayUndeliveredSettlements(f.ctx)).toBe(0);
    expect(f.hub.pendingWakeups.size).toBe(0);
    expect(attempts).toBe(1);
  });

  test("a failed send stays scoped to the original session through a switch", async () => {
    let attempts = 0;
    const f = open(temp(), () => ++attempts > 1);
    seed(f);
    expect(f.hub.replayUndeliveredSettlements(f.ctx)).toBe(0);
    expect(f.hub.replayUndeliveredSettlements({ ...f.ctx, sessionManager: { getSessionId: () => "other" } })).toBe(0);
    await Bun.sleep(250);
    expect(attempts).toBe(1);
    expect(f.hub.pendingWakeups.size).toBe(1);
    expect(f.hub.replayUndeliveredSettlements(f.ctx)).toBe(1);
    expect(f.hub.pendingWakeups.size).toBe(0);
    expect(attempts).toBe(2);
  });

  test("another window cancelling a pending question retires it without asking the user again", async () => {
    const sent: any[] = [], f = open(temp(), msg => sent.push(msg), true);
    f.hub.setForegroundTurnActive(true);
    await f.start();
    await until(() => f.hub.pendingWakeups.size > 0);
    const peer = new EnhanceStore(f.ws.store.dbPath);
    try { expect(peer.cancelFlowCheckpoint(flowId).cancelled).toBe(true); }
    finally { peer.close(); }
    f.hub.setForegroundTurnActive(false);
    f.hub.flushPendingWakeups(f.ctx);
    expect(sent).toHaveLength(0);
    expect(f.hub.pendingWakeups.size).toBe(0);
    expect(f.ws.store.listUndeliveredSettlements(sid)).toHaveLength(0);
    expect(f.ws.store.getFlowCheckpoint(flowId)?.status).toBe("cancelled");
  });

  test("switching the live host before settlement never enrolls the other window or samples its transcript", async () => {
    const sent: any[] = [];
    const f = open(temp(), msg => sent.push(msg), true);
    const started = f.start();
    f.ctx.sessionManager.getSessionId = () => "unrelated";
    f.branch.push(user("u2", "Other window"));
    await started;
    await until(() => f.ws.store.getFlowCheckpoint(flowId)?.status === "waiting_input");
    expect(f.ws.store.getFlowCheckpoint(flowId)?.waitingUserMsgCount ?? null).toBeNull();
    expect(f.ws.store.listUndeliveredSettlements("unrelated")).toHaveLength(0);
    expect(f.hub.replayUndeliveredSettlements(f.ctx)).toBe(0);
    expect(sent).toHaveLength(0);
    f.ctx.sessionManager.getSessionId = () => sid;
    f.branch.pop();
    expect(f.hub.replayUndeliveredSettlements(f.ctx)).toBe(1);
    expect(sent[0].details.waitingCursors[flowId].count).toBe(1);
    expect(f.hub.isSelfResumeBlockedDuringWakeup(flowId, f.ctx)).toBe(true);
  });

  for (const mode of ["intact", "late-branch", "legacy-replay"] as const) {
    test(`waiting receipt survives emitter exit and resumes from the already posted answer · ${mode}`, async () => {
      const cwd = temp(), transcript = path.join(cwd, "branch.json");
      const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "phase58-outbox-fixture.ts"), cwd, transcript, mode], { stderr: "inherit" });
      expect(await child.exited).toBe(0);
      const sent: any[] = [], f = open(cwd, msg => sent.push(msg)), { hub, ws, branch, ctx } = f;
      branch.splice(0, branch.length, ...JSON.parse(readFileSync(transcript, "utf8")));
      const before = captureUserTranscriptCursor(ctx)!;
      const cursor = branch[1].details.waitingCursors[flowId];
      expect(cursor).toEqual({ count: 1, lastUserTurnKey: before.lastUserTurnKey });
      const initialGuard = ws.store.getFlowCheckpoint(flowId)?.waitingUserMsgCount ?? null;
      expect(initialGuard).toBe(mode === "late-branch" ? null : 1);
      expect(statuses(ws.store.dbPath)).toEqual(["claimed"]);
      branch.push(user("u2", "Use the landscape layout."));
      const lock = mode === "legacy-replay" ? await writer(ws.store.dbPath, 380) : null;
      if (lock) {
        // Simulate an older client having already inflated the guard with u2.
        sql(ws.store.dbPath, db => db.run(
          "UPDATE flow_runs SET waiting_user_msg_count = 2, waiting_last_user_turn_key = ?",
          [captureUserTranscriptCursor(ctx)!.lastUserTurnKey],
        ));
        const confirm = ws.store.confirmOutboxDelivered.bind(ws.store);
        ws.store.confirmOutboxDelivered = (...args) => { lock.lock(); return confirm(...args); };
      }
      expect(hub.replayUndeliveredSettlements(ctx)).toBe(1);
      if (lock) {
        expect(statuses(ws.store.dbPath)).toEqual(["claimed"]);
        expect(ws.store.getFlowCheckpoint(flowId)?.waitingUserMsgCount).toBe(2);
        expect(hub.isSelfResumeBlockedDuringWakeup(flowId, ctx)).toBe(false);
        expect(await lock.exited).toBe(0);
        await until(() => !hub.pendingWakeups.size);
      }
      expect(sent).toHaveLength(0);
      expect(statuses(ws.store.dbPath)).toEqual(["delivered"]);
      expect(ws.store.getFlowCheckpoint(flowId)?.waitingUserMsgCount).toBe(1);
      expect(hub.isSelfResumeBlockedDuringWakeup(flowId, ctx)).toBe(false);
      let control: any;
      registerFlowTool(spec => { if (spec.name === "enhance_flow_control") control = spec; }, schemaKit(undefined), hub);
      const answer = await control.execute({ action: "resume", flowId, message: "Use the landscape layout.", background: false }, ctx);
      const result = JSON.parse(answer.content[0].text);
      console.info("[outbox reopen]", { mode, initialGuard, cursor, current: captureUserTranscriptCursor(ctx)?.count, resent: sent.length, status: result.status, reason: result.reason ?? result.error });
      expect(result.status).toBe("completed");
      expect(ws.store.getFlowCheckpoint(flowId)?.status).toBe("completed");
    }, 10_000);
  }
});
