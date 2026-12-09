import { existsSync, lstatSync, mkdirSync, rmdirSync } from "node:fs";
import { recordDiagnostic } from "./diagnostics.ts";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  captureProcessStartToken, evictDeadRunningFlowTx, hasTable, isLeaseHolderAlive, isSqliteBusyError, type LeaseRow,
} from "./store-schema.ts";

const prefix = "publication/";
const leaseKey = "publication";
const localRunners = new WeakMap<Database, Map<string, string>>();

const finishedOperations = new Set<string>();
const releaseOperationSql = "DELETE FROM project_leases WHERE lease_key=? AND lease_token=? AND owner_pid=?";

const releaseDelays = [50, 100, 200, 400];
const markerPath = (file: string, token: string) => file + ".released-" + token;

function release(file: string, key: string, token: string, pid: number, attempt = 0) {
  const marker = markerPath(file, token);
  let conn: Database | undefined;
  try {
    conn = new Database(file, { readwrite: true, create: false });
    conn.exec("PRAGMA busy_timeout=0");
    conn.query(releaseOperationSql).run(key, token, pid);
  } catch (error) {
    if (!existsSync(file)) { finishedOperations.delete(token); return; }
    const delay = releaseDelays[attempt];
    if (isSqliteBusyError(error) && delay !== undefined) {
      setTimeout(() => release(file, key, token, pid, attempt + 1), delay).unref();
      return;
    }
    recordDiagnostic("store:lease_release", "Deferred completed lease release until next admission", { error });
    try {
      if (!lstatSync(marker, { throwIfNoEntry: false })?.isDirectory()) mkdirSync(marker, { mode: 0o700 });
      finishedOperations.delete(token);
    } catch (err) { recordDiagnostic("store:lease_release", "Could not record finished release", { error: err }); }
    return;
  } finally { conn?.close(); }
  finishedOperations.delete(token);
  try { rmdirSync(marker); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") recordDiagnostic("store:lease_release", "Could not retire release marker", { error });
  }
}

function reconcileFinishedLease(db: Database, row: LeaseRow) {
  const token = row.lease_token;
  if (!token || (row.lease_key !== leaseKey && !row.lease_key.startsWith("cleanup:"))) return false;
  if (row.owner_pid !== process.pid || !finishedOperations.has(token)) {
    if (!/^[a-f0-9-]{36}$/.test(token) || !lstatSync(markerPath(db.filename, token), { throwIfNoEntry: false })?.isDirectory()) return false;
    // Preserve the marker through rollback. Retire it only after an independent
    // autocommit compare-and-delete succeeds, including for another process.
    setImmediate(() => release(db.filename, row.lease_key, token, row.owner_pid));
  }
  db.query(releaseOperationSql).run(row.lease_key, token, row.owner_pid);
  return true;
}

// The running callback keeps its PID/start claim. Only its finally block can
// enqueue the exact release, even when a Git operation takes longer than usual.
export function finishLease(file: string, key: string, token: string) {
  finishedOperations.add(token);
  release(file, key, token, process.pid);
}

// Cleanup is itself an owner. Keep the claim until synchronous Git removal
// finishes or this process dies. Neither lease acquisition may race a restart.
export function assertNoCleanup(db: Database, flowId: string) {
  const key = "cleanup:" + flowId;
  const owner = db.query("SELECT * FROM project_leases WHERE lease_key = ?").get(key) as LeaseRow | null;
  if (!owner || reconcileFinishedLease(db, owner)) return;
  if (isLeaseHolderAlive(owner)) throw new Error("Flow cleanup in progress. Retry after it finishes.");
  db.query("DELETE FROM project_leases WHERE lease_key = ?").run(key);
}

export function ownedRunnerToken(db: Database | null, id: string) {
  return db ? localRunners.get(db)?.get(id) ?? null : null;
}

export function acquireRunner<T extends { leaseToken: string }>(db: Database, id: string, acquire: () => T): T {
  const result = db.transaction(() => {
    assertPublicationIdle(db);
    assertNoCleanup(db, id);
    return acquire();
  }).immediate();
  const runners = localRunners.get(db) ?? new Map<string, string>();
  // Retain capabilities only for rows still owned on this connection.
  const rows = db.query("SELECT lease_token FROM project_leases WHERE owner_pid=?").all(process.pid) as Array<{ lease_token: string }>;
  const live = new Set(rows.map(row => row.lease_token));
  for (const [flow, token] of runners) if (!live.has(token)) runners.delete(flow);
  runners.set(id, result.leaseToken);
  localRunners.set(db, runners);
  return result;
}

export function assertPublicationIdle(db: Database, target?: { flowId?: string | null; mandateId?: string | null }) {
  if (!hasTable(db, "project_leases")) return;
  const rows = db.query("SELECT * FROM project_leases WHERE lease_key IN ('publication','active_flow')").all() as LeaseRow[];
  for (const row of rows) {
    if (!row.flow_id.startsWith(prefix)) continue;
    if (reconcileFinishedLease(db, row)) continue;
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
    const active = rows.find(row => !reconcileFinishedLease(db, row) && !(runnerToken && row.flow_id === id && row.lease_token === runnerToken) && isLeaseHolderAlive(row));
    if (active) throw new Error("项目仍由 " + active.flow_id + " 占用，未执行写入。");
    const prior = rows.find(row => row.lease_key === "active_flow" && row.lease_token !== runnerToken);
    if (prior) {
      // Line 131 already verified no live holder exists; reclaim the dead owner's checkpoint so /flow undo can recover!
      evictDeadRunningFlowTx(db, db.filename, prior, now, pid);
    }
    db.query(`INSERT OR REPLACE INTO project_leases
      (lease_key,flow_id,owner_pid,owner_start_token,lease_token,acquired_at,heartbeat_at,expires_at)
      VALUES (?,?,?,?,?,?,?,NULL)`).run(leaseKey, owner, pid, start, token, now, now);
  }).immediate();
  try { return run(verify); }
  finally {
    finishLease(db.filename, leaseKey, token);
  }
}
