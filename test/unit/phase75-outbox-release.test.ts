import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { reserveSyncResult } from "../../src/omp/settlement-receipts.ts";
import { fixture, flowId, sid } from "./phase58-outbox-fixture.ts";

function seed(f: ReturnType<typeof fixture>, id: string) {
  const { store } = f.ws;
  const m = store.upsertMandate({ flowId: id, goal: "Review", sessionId: sid });
  return store.saveFlowCheckpoint({
    flowId: id, mandateId: m.id, goal: m.goal, status: "completed", roleChain: ["reviewer"], snapshotJson: "{}",
    currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 0, originSessionId: sid, updatedAt: new Date().toISOString(),
  }, { settlementOutbox: { reportText: id, settlementKey: "Q" } })!;
}

test("a rejected submission eventually releases its claim without blocking unrelated settlements", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "refused-claim-"));
  const received: string[] = [];
  let refuse = true;
  const f = fixture(cwd, msg => {
    if (refuse && msg.content === flowId) return false;
    received.push(msg.content);
    return true;
  });
  seed(f, flowId);
  const db = new Database(f.ws.store.dbPath);
  try {
    db.exec("CREATE TRIGGER refuse_release BEFORE UPDATE OF status ON flow_settlement_outbox WHEN NEW.status = 'pending' BEGIN SELECT RAISE(FAIL, 'release fault'); END");
    f.hub.replayUndeliveredSettlements(f.ctx, f.ws);
    for (let i = 0; i < 3; i++) f.hub.flushPendingWakeups(f.ctx);
    seed(f, "peer");
    f.hub.replayUndeliveredSettlements(f.ctx, f.ws);
    expect(received).toEqual(["peer"]);
    db.exec("DROP TRIGGER refuse_release");
    refuse = false;
    f.hub.replayUndeliveredSettlements(f.ctx, f.ws);
    f.hub.flushPendingWakeups(f.ctx);
    expect(received).toEqual(["peer", flowId]);
    expect(f.ws.store.listUndeliveredSettlements(sid)).toBeEmpty();
  } finally { db.close(); await f.hub.shutdownAll(f.ctx); rmSync(cwd, { recursive: true, force: true }); }
});

test("a busy presentation releases its unpresented reservation as soon as the database unlocks", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "relinquished-foreground-"));
  const received: string[] = [], f = fixture(cwd, msg => received.push(msg.content));
  const store = f.ws.store, key = seed(f, flowId).settledEventKey!;
  const locker = new Database(store.dbPath);
  const present = store.presentSyncSettlement.bind(store);
  const release = store.releaseOutboxClaim.bind(store);
  const released = Promise.withResolvers<number>();
  store.presentSyncSettlement = r => { locker.exec("BEGIN IMMEDIATE"); return present(r); };
  store.releaseOutboxClaim = (...args) => {
    const count = release(...args);
    released.resolve(count);
    return count;
  };
  try {
    expect(reserveSyncResult(store, cwd, flowId, key, sid)).toMatchObject({ deliveryState: "settlement_notification" });
    locker.exec("ROLLBACK");
    expect(await released.promise).toBe(1);
    expect(f.hub.replayUndeliveredSettlements(f.ctx, f.ws)).toBe(1);
    expect(received).toEqual([flowId]);
    expect(f.hub.replayUndeliveredSettlements(f.ctx, f.ws)).toBe(0);
  } finally { locker.close(); await f.hub.shutdownAll(f.ctx); rmSync(cwd, { recursive: true, force: true }); }
});
