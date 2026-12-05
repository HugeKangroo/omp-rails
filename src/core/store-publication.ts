import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { captureProcessStartToken, hasTable, isLeaseHolderAlive, type LeaseRow } from "./store-schema.ts";

// A manual publication is an exclusive project writer, never a new run of the
// completed Flow. The lease survives long Git calls but dies with its process.
const prefix = "publication/";
export function assertPublicationIdle(db: Database, target?: { flowId?: string | null; mandateId?: string | null }) {
  if (!hasTable(db, "project_leases")) return;
  const row = db.query("SELECT * FROM project_leases WHERE lease_key='active_flow'").get() as LeaseRow | null;
  if (!row?.flow_id.startsWith(prefix) || !isLeaseHolderAlive(row)) return;
  const id = row.flow_id.slice(prefix.length);
  if (target && target.flowId !== id) {
    if (!target.mandateId || !db.query("SELECT 1 FROM flow_runs WHERE flow_id=? AND mandate_id=?").get(id, target.mandateId)) return;
  }
  throw new Error("项目正在写回或撤回 " + id + "，请稍后重试。");
}

export function withPublicationLease<T>(db: Database, id: string, run: (verify: () => void) => T): T {
  const owner = prefix + id, token = randomUUID(), pid = process.pid;
  const start = captureProcessStartToken(pid), now = new Date().toISOString();
  const verify = () => {
    if (!db.query("SELECT 1 FROM project_leases WHERE lease_key='active_flow' AND flow_id=? AND lease_token=?").get(owner, token)) {
      throw new Error("项目写入租约已变化，请重新核对。");
    }
  };
  db.transaction(() => {
    const rows = db.query("SELECT * FROM project_leases").all() as LeaseRow[];
    const active = rows.find(row => isLeaseHolderAlive(row));
    if (active) throw new Error("项目仍由 " + active.flow_id + " 占用，未执行写入。");
    // Do not steal an expired runner's recovery row. Ordinary dead-owner
    // reconciliation must preserve its checkpoint before reusing this slot.
    const old = rows.find(row => row.lease_key === "active_flow");
    if (old && db.query("SELECT 1 FROM flow_runs WHERE flow_id=? AND status='running'").get(old.flow_id)) {
      throw new Error("项目仍有未回收的运行记录，请先恢复或中止。");
    }
    db.query(`INSERT OR REPLACE INTO project_leases
      (lease_key,flow_id,owner_pid,owner_start_token,lease_token,acquired_at,heartbeat_at,expires_at)
      VALUES ('active_flow',?,?,?,?,?,?,NULL)`).run(owner, pid, start, token, now, now);
  }).immediate();
  try { return run(verify); }
  finally { db.query("DELETE FROM project_leases WHERE lease_key='active_flow' AND flow_id=? AND lease_token=?").run(owner, token); }
}
