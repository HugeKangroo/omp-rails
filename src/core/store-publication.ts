import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { recordDiagnostic } from "./diagnostics.ts";
import { randomUUID } from "node:crypto";
import { captureProcessStartToken, hasTable, isLeaseHolderAlive, type LeaseRow } from "./store-schema.ts";

const prefix = "publication/";
const leaseKey = "publication";
const localRunners = new WeakMap<Database, Map<string, string>>();
const finished = new Set<string>();

export function ownedRunnerToken(db: Database | null, id: string) {
  return db ? localRunners.get(db)?.get(id) ?? null : null;
}

export function acquireRunner<T extends { leaseToken: string }>(db: Database, id: string, acquire: () => T): T {
  const result = db.transaction(() => { assertPublicationIdle(db); return acquire(); }).immediate();
  const runners = localRunners.get(db) ?? new Map<string, string>();
  // Retain capabilities only for rows still owned on this connection.
  const rows = db.query("SELECT lease_token FROM project_leases WHERE owner_pid=?").all(process.pid) as Array<{ lease_token: string }>;
  const live = new Set(rows.map(row => row.lease_token));
  for (const [flow, token] of runners) if (!live.has(token)) runners.delete(flow);
  runners.set(id, result.leaseToken);
  localRunners.set(db, runners);
  return result;
}

function removeFinished(db: Database, token: string) {
  db.query("DELETE FROM project_leases WHERE lease_key=? AND lease_token=? AND owner_pid=?").run(leaseKey, token, process.pid);
}

// Only the synchronous callback's finally block produces a release request.
// Other connections can reconcile that exact token, even after the issuing store closes.
function release(file: string, token: string) {
  if (!finished.has(token)) return;
  let connection: Database | undefined;
  try {
    connection = new Database(file, { readwrite: true, create: false });
    connection.exec("PRAGMA busy_timeout=0");
    removeFinished(connection, token);
    finished.delete(token);
  } catch (error) {
    if (!existsSync(file)) { finished.delete(token); return; }
    const code = (error as { code?: string }).code;
    if (code !== "SQLITE_BUSY" && code !== "SQLITE_LOCKED") {
      recordDiagnostic("store:publication_release", "Could not release the finished publication", { error });
      return; // Admission still reconciles this exact token on a healthy connection.
    }
    setTimeout(() => release(file, token), 100).unref();
  } finally { connection?.close(); }
}

export function assertPublicationIdle(db: Database, target?: { flowId?: string | null; mandateId?: string | null }) {
  if (!hasTable(db, "project_leases")) return;
  const rows = db.query("SELECT * FROM project_leases WHERE lease_key IN ('publication','active_flow')").all() as LeaseRow[];
  for (const row of rows) {
    if (!row.flow_id.startsWith(prefix)) continue;
    if (row.lease_key === leaseKey && row.lease_token && finished.has(row.lease_token)) {
      removeFinished(db, row.lease_token);
      continue;
    }
    if (!isLeaseHolderAlive(row)) continue;
    const id = row.flow_id.slice(prefix.length);
    if (target && target.flowId !== id) {
      if (!target.mandateId || !db.query("SELECT 1 FROM flow_runs WHERE flow_id=? AND mandate_id=?").get(id, target.mandateId)) continue;
    }
    throw new Error("项目正在写回或撤回 " + id + "，请稍后重试。");
  }
}

export function withPublicationLease<T>(db: Database, id: string, run: (verify: () => void) => T, runnerToken?: string | null): T {
  const owner = prefix + id, token = randomUUID(), pid = process.pid;
  const start = captureProcessStartToken(pid), now = new Date().toISOString();
  const runner = () => runnerToken ? db.query("SELECT * FROM project_leases WHERE flow_id=? AND lease_token=? AND owner_pid=?")
    .get(id, runnerToken, pid) as LeaseRow | null : null;
  const verifyRunner = () => {
    const held = runner();
    if (runnerToken && (!held || !isLeaseHolderAlive(held) || (held.lease_key !== "active_flow" && held.lease_key !== "worktree:" + id))) {
      throw new Error("原任务缺少有效的可写运行租约，请重新核对。");
    }
  };
  const verify = () => {
    verifyRunner();
    if (!db.query("SELECT 1 FROM project_leases WHERE lease_key=? AND flow_id=? AND lease_token=?").get(leaseKey, owner, token)) {
      throw new Error("项目写入租约已变化，请重新核对。");
    }
  };
  db.transaction(() => {
    assertPublicationIdle(db);
    verifyRunner();
    const rows = db.query("SELECT * FROM project_leases").all() as LeaseRow[];
    const active = rows.find(row => !(runnerToken && row.flow_id === id && row.lease_token === runnerToken) && isLeaseHolderAlive(row));
    if (active) throw new Error("项目仍由 " + active.flow_id + " 占用，未执行写入。");
    const prior = rows.find(row => row.lease_key === "active_flow" && row.lease_token !== runnerToken);
    if (prior && db.query("SELECT 1 FROM flow_runs WHERE flow_id=? AND status='running'").get(prior.flow_id)) {
      throw new Error("项目仍有未回收的运行记录，请先恢复或中止。");
    }
    db.query(`INSERT OR REPLACE INTO project_leases
      (lease_key,flow_id,owner_pid,owner_start_token,lease_token,acquired_at,heartbeat_at,expires_at)
      VALUES (?,?,?,?,?,?,?,NULL)`).run(leaseKey, owner, pid, start, token, now, now);
  }).immediate();
  try { return run(verify); }
  finally {
    finished.add(token);
    release(db.filename, token);
  }
}
