import type { Database } from "bun:sqlite";

export interface FlowSettlement {
  flowId: string; mandateId: string; mandateRev: number; status: string;
  handoffId: string | null; reason: string; createdAt: string;
}

export const SETTLEMENT_SCHEMA = `CREATE TABLE IF NOT EXISTS flow_settlements (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, flow_id TEXT NOT NULL, mandate_id TEXT NOT NULL REFERENCES mandates(id) ON DELETE CASCADE,
  mandate_rev INTEGER NOT NULL, state_version INTEGER, checkpoint_id TEXT REFERENCES flow_runs(flow_id) ON DELETE CASCADE,
  status TEXT NOT NULL, handoff_id TEXT, reason TEXT NOT NULL, created_at TEXT NOT NULL)`;

export function appendSettlement(db: Database, s: FlowSettlement) {
  // Standalone graph execution need not own a persisted checkpoint. When one exists,
  // bind its version and lifetime to this immutable event in the same statement.
  const row = db.query(`INSERT INTO flow_settlements
    (flow_id, mandate_id, mandate_rev, state_version, checkpoint_id, status, handoff_id, reason, created_at)
    SELECT ?, ?, ?, f.state_version, f.flow_id, ?, ?, ?, ? FROM (SELECT 1) LEFT JOIN flow_runs f ON f.flow_id = ?
    RETURNING seq, state_version`).get(s.flowId, s.mandateId, s.mandateRev, s.status, s.handoffId, s.reason, s.createdAt, s.flowId) as { seq: number; state_version: number | null };
  if (s.status === "completed" && row.state_version === null) {
    // Standalone runs have no checkpoint transaction to release their baseline.
    db.query("DELETE FROM flow_workspace_baselines WHERE flow_id = ? AND mandate_id = ?").run(s.flowId, s.mandateId);
  }
  return row;
}

export function readSettlement(db: Database | null, flowId: string, seq: number) {
  if (!db || !db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='flow_settlements'").get()) return null;
  return db.query(`SELECT mandate_id AS mandateId, mandate_rev AS mandateRev, status, handoff_id AS handoffId,
    reason, created_at AS createdAt, state_version FROM flow_settlements WHERE flow_id = ? AND seq = ?`)
    .get(flowId, seq) as (Omit<FlowSettlement, "flowId"> & { state_version: number | null }) | null;
}
