import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseSettlementEventId, settlementEventId } from "../../src/omp/settlement-receipts.ts";
import { fixture, flowId, sid } from "./phase58-outbox-fixture.ts";

test("a sibling receipt confirms only its own workspace; an unscoped legacy receipt cannot suppress a new report", () => {
  const root = mkdtempSync(path.join(tmpdir(), "settlement-sources-"));
  const second = path.join(root, "second");
  mkdirSync(second);
  const sent: Array<{ content: string; details: { eventIds: string[] } }> = [];
  const f = fixture(root, msg => { sent.push(msg); });
  const seed = (ws: typeof f.ws, report: string) => {
    const mandate = ws.store.upsertMandate({ goal: "Review", flowId });
    return ws.store.saveFlowCheckpoint({
      flowId, mandateId: mandate.id, goal: mandate.goal, roleChain: ["reviewer"], status: "completed", currentIndex: 1,
      repairRound: 0, lastHandoffId: null, maxRepairRounds: 0, originSessionId: sid, updatedAt: new Date().toISOString(),
      snapshotJson: JSON.stringify({ flowId, status: "completed", stages: [] }),
    }, { settlementOutbox: { reportText: report } })!.settledEventKey!;
  };
  try {
    const key = seed(f.ws, "ALPHA");
    f.hub.replayUndeliveredSettlements(f.ctx);
    expect(sent.map(m => m.content)).toEqual(["ALPHA"]);
    expect(f.ws.store.listUndeliveredSettlements(sid)).toBeEmpty();
    const sibling = f.branch.splice(0);
    Object.assign(f.ctx.sessionManager, { getEntries: () => [...sibling, ...f.branch] });
    const peer = f.hub.getWorkspace(second, f.ctx);
    expect(seed(peer, "BETA")).toBe(key);

    // Reopen after ALPHA reached the host while its confirmation was still pending.
    // Single-project session isolation: root session replays ONLY root (ALPHA) and never injects foreign BETA.
    const db = new Database(f.ws.store.dbPath);
    try { db.run("UPDATE flow_settlement_outbox SET status='pending', claimed_by=NULL, delivered_at=NULL"); }
    finally { db.close(); }
    sibling.push({ type: "custom_message", customType: "omp-enhance-flow-event", details: { eventIds: [flowId + "::" + key] } });
    f.hub.replayUndeliveredSettlements(f.ctx);
    expect(sent.map(m => m.content)).toEqual(["ALPHA"]);
    expect(peer.store.listUndeliveredSettlements(sid)).toHaveLength(1);
    // Foreign project's own OMP window replays BETA cleanly into its own session.
    f.hub.replayUndeliveredSettlements({ ...f.ctx, cwd: second }, peer);
    expect(sent.map(m => m.content)).toEqual(["ALPHA", "BETA"]);
    const [a, b] = sent.map(m => parseSettlementEventId(m.details.eventIds[0]));
    expect(a).toEqual({ cwd: realpathSync(root), recipientSessionId: sid, flowId, settlementKey: key });
    expect(b).toEqual({ cwd: realpathSync(second), recipientSessionId: sid, flowId, settlementKey: key });
    expect(f.ws.store.listUndeliveredSettlements(sid)).toBeEmpty();
    expect(peer.store.listUndeliveredSettlements(sid)).toBeEmpty();
    expect(f.hub.replayUndeliveredSettlements(f.ctx)).toBe(0);

    const alias = path.join(root, "alias");
    symlinkSync(second, alias);
    const bId = sent[1]!.details.eventIds[0]!;
    expect(settlementEventId({ cwd: alias }, sid, flowId, key)).toBe(bId);
    expect(settlementEventId(peer, "different-recipient", flowId, key)).not.toBe(bId);
    expect(settlementEventId(peer, sid, flowId, key + ":next")).not.toBe(bId);
    expect(parseSettlementEventId(flowId + "::" + key)).toBeUndefined();
  } finally {
    f.hub.disposeAll();
    rmSync(root, { recursive: true, force: true });
  }
});
