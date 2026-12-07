import { assertNoCleanup } from "./store-publication.ts";
import { needsRecoverySql } from "./flow-recovery.ts";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { recordDiagnostic } from "./diagnostics.ts";
import type { FlowBoardEntry, FlowBoardKind, FlowLeaseMode } from "./graph-types.ts";
import type { Mandate, PersistedFlowCheckpoint } from "./types.ts";
import { checkpointSettlementKey, enqueueSettlementOutboxTx, OUTBOX_SETTLEABLE_STATUSES } from "./store-outbox.ts";
import {
  buildLiveTtlTakeoverReason, computeLeaseExpiresIso, DEFAULT_LEASE_TTL_MS, hasCol, hasTable, inferStoreCwd, isLeaseHolderAlive,
  isLiveOwnerTtlTakeover, isProcessAliveWithToken, LeaseLostError, type LeaseRow, listFlowSteersBatchQuery, listFlowSteersQuery,
  type MandateRow, MAX_ARCHIVED_FLOW_RUNS, mergeSteerLists, mergeSteersIntoSnapshotJson, mutateMachineStateForInterrupt,
  mutateSnapshotForInterrupt, parseSnapshotObjectOrThrow, ProjectBusyError, type ProjectFlowLease, safeParseArray, safeParseObject,
  type SaveFlowCheckpointOptions, toFlowCheckpoint, toLease, toMandate,
} from "./store-schema.ts";

export interface BoardEventRow {
  seq: number; event_id: string; flow_id: string; node_id: string | null; kind: FlowBoardKind;
  speaker: string; target: string | null; payload_json: string; created_at: string; consumed_at: string | null; consumed_by_node: string | null;
}
export const BOARD_SCHEMA_TABLE = "CREATE TABLE IF NOT EXISTS flow_board_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE NOT NULL, flow_id TEXT NOT NULL REFERENCES flow_runs(flow_id) ON DELETE CASCADE, node_id TEXT, kind TEXT NOT NULL, speaker TEXT NOT NULL, target TEXT, payload_json TEXT NOT NULL, created_at TEXT NOT NULL, consumed_at TEXT, consumed_by_node TEXT);";
const pendingProxyNotice = "kind = 'user_steer' AND speaker = 'coordinator' AND consumed_at IS NULL AND json_valid(payload_json)";
const noticeRecipient = "json_extract(payload_json, '$.metadata.proxyNotice.recipient')";
export const BOARD_SCHEMA_INDEX = `CREATE INDEX IF NOT EXISTS idx_flow_board_flow_seq ON flow_board_events(flow_id, seq ASC);
  CREATE INDEX IF NOT EXISTS idx_board_proxy_notice ON flow_board_events(${noticeRecipient}, seq) WHERE ${pendingProxyNotice};`;

// The first board event of an accepted reply owns its recipient and UI receipt.
// Older audits without an addressed notice do not enter the inbox.
export function openProxyNoticeInbox(read: () => Database | null, write: (apply: (db: Database) => void) => void) {
  return (recipient: string, show: (id: string, text: string) => boolean) => {
    const db = read();
    if (!db || !hasTable(db, "flow_board_events")) return;
    const pending = db.query(`SELECT event_id AS id, json_extract(payload_json, '$.metadata.proxyNotice.text') AS text
      FROM flow_board_events WHERE ${pendingProxyNotice} AND ${noticeRecipient} = ? ORDER BY seq`).all(recipient) as { id: string; text: string }[];
    for (const { id, text } of pending) write(tx => {
      if (!tx.query("SELECT 1 FROM flow_board_events WHERE event_id = ? AND consumed_at IS NULL").get(id)) return;
      if (show(id, text)) tx.query("UPDATE flow_board_events SET consumed_at = ?, consumed_by_node = ? WHERE event_id = ?")
        .run(new Date().toISOString(), recipient, id);
    });
  };
}
export const GRAPH_COLUMN_MIGRATIONS: ReadonlyArray<[table: string, column: string, ddl: string]> = [
  ["flow_runs", "graph_spec_json", "TEXT"], ["flow_runs", "machine_state_json", "TEXT"], ["flow_runs", "lease_mode", "TEXT"],
  ["flow_runs", "has_pending_verification", "INTEGER"], ["flow_runs", "verified_source_flow_id", "TEXT"],
  ["flow_runs", "settled_event_key", "TEXT"], ["flow_runs", "delivered_event_key", "TEXT"], ["flow_runs", "settled_report_text", "TEXT"],
  ["flow_runs", "origin_session_id", "TEXT"], ["flow_runs", "reviser_session_ids", "TEXT"], ["flow_runs", "waiting_question_key", "TEXT"],
  ["flow_runs", "waiting_user_msg_count", "INTEGER"], ["flow_runs", "waiting_last_user_turn_key", "TEXT"],
  ["flow_runs", "waiting_consumed_turn_key", "TEXT"], ["flow_runs", "cancelled_from_status", "TEXT"],
];

export function toFlowBoardEntry(row: BoardEventRow): FlowBoardEntry {
  const payload = safeParseObject<{ text?: string; metadata?: Record<string, unknown> }>(row.payload_json) ?? {};
  return {
    seq: row.seq, eventId: row.event_id, flowId: row.flow_id, ...(row.node_id ? { nodeId: row.node_id } : {}),
    kind: row.kind, speaker: row.speaker, ...(row.target ? { target: row.target } : {}),
    text: typeof payload.text === "string" ? payload.text : row.payload_json, ...(payload.metadata ? { metadata: payload.metadata } : {}),
    createdAt: row.created_at, consumedAt: row.consumed_at, consumedByNode: row.consumed_by_node,
  };
}
export const leaseKeyForMode = (flowId: string, mode: FlowLeaseMode): string =>
  mode === "read" ? `read:${flowId}` : mode === "write_worktree" ? `worktree:${flowId}` : "active_flow";

export function runAppendBoardEventTx(
  db: Database, flowId: string,
  entry: Omit<FlowBoardEntry, "seq" | "eventId" | "flowId" | "createdAt"> & { eventId?: string; createdAt?: string }, ts: string,
): FlowBoardEntry {
  if (!db.query("SELECT 1 FROM flow_runs WHERE flow_id = ? LIMIT 1").get(flowId)) throw new Error(`Unknown flowId "${flowId}".`);
  const eventId = entry.eventId?.trim() || `bev-${randomUUID()}`;
  const dup = db.query("SELECT * FROM flow_board_events WHERE event_id = ?").get(eventId) as BoardEventRow | null;
  if (dup) return toFlowBoardEntry(dup);
  const payloadJson = JSON.stringify({ text: entry.text, ...(entry.metadata ? { metadata: entry.metadata } : {}) });
  db.query("INSERT INTO flow_board_events (event_id, flow_id, node_id, kind, speaker, target, payload_json, created_at, consumed_at, consumed_by_node) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)")
    .run(eventId, flowId, entry.nodeId ?? null, entry.kind, entry.speaker, entry.target ?? null, payloadJson, entry.createdAt ?? ts);
  return toFlowBoardEntry(db.query("SELECT * FROM flow_board_events WHERE event_id = ?").get(eventId) as BoardEventRow);
}

export function listBoardEventsQuery(
  db: Database, flowId: string, opts?: { afterSeq?: number; seqs?: readonly number[]; limit?: number; target?: string; latest?: boolean },
): FlowBoardEntry[] {
  if (!hasTable(db, "flow_board_events")) return [];
  if (opts?.seqs && opts.seqs.length > 0) {
    const clean = [...new Set(opts.seqs.filter((n) => Number.isInteger(n) && n > 0))];
    if (clean.length === 0) return [];
    const rows = db.query(`SELECT * FROM flow_board_events WHERE flow_id = ? AND seq IN (${clean.map(() => "?").join(",")}) ORDER BY seq ASC`).all(flowId, ...clean) as BoardEventRow[];
    return rows.map(toFlowBoardEntry);
  }
  const lim = opts?.limit && opts.limit > 0 ? opts.limit : -1;
  const sql = opts?.latest && lim > 0
    ? "SELECT * FROM (SELECT * FROM flow_board_events WHERE flow_id = ? AND (? IS NULL OR seq > ?) AND (? IS NULL OR target IS NULL OR target = 'all' OR target = ?) ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC"
    : "SELECT * FROM flow_board_events WHERE flow_id = ? AND (? IS NULL OR seq > ?) AND (? IS NULL OR target IS NULL OR target = 'all' OR target = ?) ORDER BY seq ASC LIMIT ?";
  return (db.query(sql).all(flowId, opts?.afterSeq ?? null, opts?.afterSeq ?? null, opts?.target ?? null, opts?.target ?? null, lim) as BoardEventRow[]).map(toFlowBoardEntry);
}

export function runAcquireScopedLeaseTx(
  db: Database, dbPath: string, targetFlowId: string, mode: FlowLeaseMode, pid: number, token: string | null | undefined, reqLeaseToken: string | undefined, ts: string, ttlMs = DEFAULT_LEASE_TTL_MS,
): { leaseToken: string; stateVersion: number; leaseKey: string } {
  const leaseKey = leaseKeyForMode(targetFlowId, mode);
  const existing = db.query("SELECT * FROM project_leases WHERE lease_key = ?").get(leaseKey) as LeaseRow | null;
  const sameOwner = Boolean(existing && existing.flow_id === targetFlowId && (reqLeaseToken ? existing.lease_token === reqLeaseToken : (existing.owner_pid === pid && (existing.owner_start_token ?? null) === (token ?? null))));
  if (existing && !sameOwner) {
    const flowRow = db.query("SELECT status, cwd, snapshot_json, machine_state_json FROM flow_runs WHERE flow_id = ?").get(existing.flow_id) as { status: string; cwd: string | null; snapshot_json: string; machine_state_json: string | null } | null;
    const holderActive = !(flowRow && flowRow.status !== "running") && isLeaseHolderAlive(existing, pid);
    if (holderActive) throw new ProjectBusyError({ cwd: inferStoreCwd(dbPath, flowRow?.cwd), activeFlowId: existing.flow_id, ownerPid: existing.owner_pid });
    if (flowRow && flowRow.status === "running") {
      const liveTakeover = isLiveOwnerTtlTakeover(existing, pid);
      const reasonOverride = liveTakeover ? buildLiveTtlTakeoverReason(existing.owner_pid) : undefined;
      if (liveTakeover) {
        recordDiagnostic(
          "store:lease_ttl_takeover",
          `Evicted expired ${leaseKey} lease of "${existing.flow_id}" while owner PID ${existing.owner_pid} is still alive; taken over by "${targetFlowId}".`,
          { cwd: inferStoreCwd(dbPath, flowRow.cwd) },
        );
      }
      const nextSnap = mutateSnapshotForInterrupt(flowRow.snapshot_json, ts, reasonOverride);
      const nextMach = mutateMachineStateForInterrupt(flowRow.machine_state_json, ts, reasonOverride);
      const sql = "UPDATE flow_runs SET status = 'interrupted', owner_pid = NULL, owner_start_token = NULL, lease_token = NULL, "
        + "state_version = COALESCE(state_version, 0) + 1, snapshot_json = ?, machine_state_json = ?, updated_at = ? WHERE flow_id = ?";
      db.query(sql).run(nextSnap, nextMach, ts, existing.flow_id);
    }
  }
  const effectiveLeaseToken = sameOwner ? (reqLeaseToken?.trim() || existing!.lease_token || randomUUID()) : (reqLeaseToken?.trim() || randomUUID());
  const targetRow = db.query("SELECT state_version FROM flow_runs WHERE flow_id = ?").get(targetFlowId) as { state_version: number | null } | null;
  const nextVersion = Number(targetRow?.state_version ?? 0) + 1;
  const expIso = computeLeaseExpiresIso(ts, ttlMs);
  db.query("INSERT OR REPLACE INTO project_leases (lease_key, flow_id, owner_pid, owner_start_token, lease_token, acquired_at, heartbeat_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(leaseKey, targetFlowId, pid, token ?? null, effectiveLeaseToken, ts, ts, expIso);
  if (targetRow) db.query("UPDATE flow_runs SET lease_token = ?, lease_mode = ?, owner_pid = ?, owner_start_token = ?, state_version = ?, updated_at = ? WHERE flow_id = ?").run(effectiveLeaseToken, mode, pid, token ?? null, nextVersion, ts, targetFlowId);
  return { leaseToken: effectiveLeaseToken, stateVersion: nextVersion, leaseKey };
}

export function findFlowLeaseRow(db: Database, flowId: string): LeaseRow | null {
  if (!hasTable(db, "project_leases")) return null;
  return (db.query("SELECT * FROM project_leases WHERE lease_key = 'active_flow' AND flow_id = ?").get(flowId) as LeaseRow | null)
    ?? (db.query("SELECT * FROM project_leases WHERE flow_id = ? LIMIT 1").get(flowId) as LeaseRow | null);
}
export function findActiveProjectLeaseRow(db: Database): LeaseRow | null {
  if (!hasTable(db, "project_leases")) return null;
  return db.query("SELECT * FROM project_leases WHERE lease_key = 'active_flow'").get() as LeaseRow | null;
}
export function renewFlowLeaseQuery(db: Database, flowId: string, leaseToken: string, ts: string, ttlMs = DEFAULT_LEASE_TTL_MS): boolean {
  if (!hasTable(db, "project_leases")) return false;
  return db.query("UPDATE project_leases SET heartbeat_at = ?, expires_at = ? WHERE flow_id = ? AND lease_token = ?")
    .run(ts, computeLeaseExpiresIso(ts, ttlMs), flowId, leaseToken).changes > 0;
}
export function releaseScopedLeaseQuery(db: Database, flowId?: string, expectedLeaseToken?: string | null): boolean {
  if (!hasTable(db, "project_leases")) return false;
  const ordinary = "lease_key NOT LIKE 'cleanup:%' AND lease_key != 'publication' AND flow_id NOT LIKE 'publication/%'";
  if (expectedLeaseToken !== undefined) {
    return db.query("DELETE FROM project_leases WHERE (? IS NULL OR flow_id = ?) AND lease_token IS ? AND " + ordinary)
      .run(flowId ?? null, flowId ?? null, expectedLeaseToken).changes > 0;
  }
  return flowId
    ? db.query("DELETE FROM project_leases WHERE flow_id = ? AND " + ordinary).run(flowId).changes > 0
    : db.query("DELETE FROM project_leases WHERE lease_key = 'active_flow' AND " + ordinary).run().changes > 0;
}
export const listActiveLeasesQuery = (db: Database): Array<ProjectFlowLease & { leaseKey: string }> =>
  hasTable(db, "project_leases")
    ? (db.query("SELECT * FROM project_leases ORDER BY acquired_at DESC").all() as LeaseRow[])
        .filter((r) => isLeaseHolderAlive(r))
        .map((r) => ({ ...toLease(r), leaseKey: r.lease_key }))
    : [];

export function runReclaimDeadCheckpointTx(db: Database, flowId: string, ts: string): PersistedFlowCheckpoint | null {
  if (!hasTable(db, "flow_runs")) return null;
  const row = db.query("SELECT * FROM flow_runs WHERE flow_id = ?").get(flowId) as Record<string, unknown> | null;
  if (!row) return null;
  if (String(row.status) !== "running") return toFlowCheckpoint(row, listFlowSteersQuery(db, flowId));
  const pid = row.owner_pid != null ? Number(row.owner_pid) : null, tok = row.owner_start_token != null ? String(row.owner_start_token) : null;
  if (pid != null && isProcessAliveWithToken(pid, tok)) return toFlowCheckpoint(row, listFlowSteersQuery(db, flowId));
  db.query("UPDATE flow_runs SET status = 'interrupted', owner_pid = NULL, owner_start_token = NULL, lease_token = NULL, state_version = COALESCE(state_version, 0) + 1, snapshot_json = ?, machine_state_json = ?, updated_at = ? WHERE flow_id = ?")
    .run(mutateSnapshotForInterrupt(String(row.snapshot_json ?? "{}"), ts), mutateMachineStateForInterrupt(row.machine_state_json != null ? String(row.machine_state_json) : null, ts), ts, flowId);
  if (hasTable(db, "project_leases")) db.query("DELETE FROM project_leases WHERE flow_id = ? AND lease_key NOT LIKE 'cleanup:%'").run(flowId);
  return toFlowCheckpoint(db.query("SELECT * FROM flow_runs WHERE flow_id = ?").get(flowId) as Record<string, unknown>, listFlowSteersQuery(db, flowId));
}

export function runReleaseFlowOwnershipTx(db: Database, flowId?: string | null, ownerPid?: number, expectedLeaseToken?: string | null): void {
  if (flowId) {
    if (expectedLeaseToken !== undefined) {
      db.query("UPDATE flow_runs SET owner_pid = NULL, owner_start_token = NULL, lease_token = NULL WHERE flow_id = ? AND status = 'running' AND lease_token IS ?").run(flowId, expectedLeaseToken);
      if (hasTable(db, "project_leases")) db.query("DELETE FROM project_leases WHERE flow_id = ? AND lease_token IS ? AND flow_id NOT LIKE 'publication/%'").run(flowId, expectedLeaseToken);
    } else {
      db.query("UPDATE flow_runs SET owner_pid = NULL, owner_start_token = NULL, lease_token = NULL WHERE flow_id = ? AND status = 'running'").run(flowId);
      if (hasTable(db, "project_leases")) db.query("DELETE FROM project_leases WHERE flow_id = ? AND lease_key NOT LIKE 'cleanup:%' AND flow_id NOT LIKE 'publication/%'").run(flowId);
    }
  } else if (ownerPid !== undefined) {
    db.query("UPDATE flow_runs SET owner_pid = NULL, owner_start_token = NULL, lease_token = NULL WHERE owner_pid = ? AND status = 'running'").run(ownerPid);
    if (hasTable(db, "project_leases")) db.query("DELETE FROM project_leases WHERE owner_pid = ? AND lease_key NOT LIKE 'cleanup:%' AND flow_id NOT LIKE 'publication/%'").run(ownerPid);
  }
}

export function findFlowCheckpointByMandateQuery(db: Database, mandateId: string): PersistedFlowCheckpoint | null {
  if (!hasTable(db, "flow_runs")) return null;
  const row = db.query("SELECT * FROM flow_runs WHERE mandate_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1").get(mandateId) as Record<string, unknown> | null;
  return row ? toFlowCheckpoint(row, listFlowSteersQuery(db, String(row.flow_id))) : null;
}

export function runUpdateFlowGoalTx(db: Database, flowId: string, nextGoal: string, ts: string): PersistedFlowCheckpoint | null {
  if (!hasTable(db, "flow_runs")) return null;
  const row = db.query("SELECT * FROM flow_runs WHERE flow_id = ?").get(flowId) as Record<string, unknown> | null;
  if (!row) return null;
  const nextSnap = JSON.stringify({ ...parseSnapshotObjectOrThrow(String(row.snapshot_json ?? "{}"), "goal update"), goal: nextGoal });
  let nextSpecJson: string | null = row.graph_spec_json != null ? String(row.graph_spec_json) : null;
  if (nextSpecJson && nextSpecJson.trim()) {
    const p = safeParseObject<Record<string, unknown>>(nextSpecJson);
    if (!p) throw new Error(`Corrupt flow graph_spec_json for "${flowId}" during goal update.`);
    nextSpecJson = JSON.stringify({ ...p, goal: nextGoal });
  }
  let nextMachineJson: string | null = row.machine_state_json != null ? String(row.machine_state_json) : null;
  if (nextMachineJson && nextMachineJson.trim()) {
    const pm = safeParseObject<Record<string, unknown>>(nextMachineJson), sp = pm?.spec && typeof pm.spec === "object" ? (pm.spec as Record<string, unknown>) : null;
    if (!pm) throw new Error(`Corrupt flow machine_state_json for "${flowId}" during goal update.`);
    if (sp) nextMachineJson = JSON.stringify({ ...pm, spec: { ...sp, goal: nextGoal } });
  }
  db.query("UPDATE flow_runs SET goal = ?, snapshot_json = ?, graph_spec_json = ?, machine_state_json = ?, updated_at = ? WHERE flow_id = ?").run(nextGoal, nextSnap, nextSpecJson, nextMachineJson, ts, flowId);
  return toFlowCheckpoint(db.query("SELECT * FROM flow_runs WHERE flow_id = ?").get(flowId) as Record<string, unknown>, listFlowSteersQuery(db, flowId));
}

export function markSourceFlowPendingClosedTx(db: Database, sourceFlowId: string): void {
  if (!hasTable(db, "flow_runs")) return;
  const visited = new Set<string>();
  let cur: string | null = sourceFlowId;
  while (cur && !visited.has(cur)) {
    visited.add(cur);
    const row = db.query("SELECT verified_source_flow_id FROM flow_runs WHERE flow_id = ?").get(cur) as { verified_source_flow_id: string | null } | null;
    db.query("UPDATE flow_runs SET has_pending_verification = 0 WHERE flow_id = ?").run(cur);
    cur = row?.verified_source_flow_id ?? null;
  }
}

export interface UndeliveredSettlementRecord { flowId: string; settlementKey: string; report: string; originSessionId: string | null; updatedAt: string }
export function listOpenActionableCheckpointsQuery(db: Database): PersistedFlowCheckpoint[] {
  if (!hasTable(db, "flow_runs")) return [];
  const obClause = hasTable(db, "flow_settlement_outbox") ? " OR EXISTS (SELECT 1 FROM flow_settlement_outbox o WHERE o.flow_id = flow_runs.flow_id AND o.status != 'delivered')" : "";
  const rows = db.query(`SELECT * FROM flow_runs WHERE status IN ('running', 'waiting_input', 'interrupted') OR (status = 'completed' AND (has_pending_verification = 1 OR (has_pending_verification IS NULL AND snapshot_json LIKE '%"verificationScope"%'))) OR (settled_event_key IS NOT NULL AND (delivered_event_key IS NULL OR delivered_event_key != settled_event_key))${obClause} ORDER BY updated_at DESC, rowid DESC`).all() as Array<Record<string, unknown>>;
  const steersByFlow = listFlowSteersBatchQuery(db, rows.map((r) => String(r.flow_id)));
  return rows.map((r) => toFlowCheckpoint(r, steersByFlow.get(String(r.flow_id))));
}
export function runEvictArchivedFlowsTx(db: Database, keepFlowId: string, maxArchived: number): void {
  const obGuard = hasTable(db, "flow_settlement_outbox") ? " AND NOT EXISTS (SELECT 1 FROM flow_settlement_outbox o WHERE o.flow_id = flow_runs.flow_id AND o.status != 'delivered')" : "";
  db.query(`DELETE FROM flow_runs WHERE flow_id != ? AND status != 'running' AND NOT ${needsRecoverySql}
    AND COALESCE(has_pending_verification, 0) = 0 AND (settled_event_key IS NULL OR delivered_event_key = settled_event_key)${obGuard}
    AND flow_id NOT IN (SELECT flow_id FROM flow_runs ORDER BY updated_at DESC, rowid DESC LIMIT ?)`).run(keepFlowId, maxArchived);
}
export function runCompleteMandateTx(db: Database, id: string, ts: string, expectedRev?: number): Mandate | null {
  const existing = db.query("SELECT * FROM mandates WHERE id = ?").get(id) as MandateRow | null;
  if (!existing || (expectedRev !== undefined && existing.rev > expectedRev)) return null;
  db.query("UPDATE mandates SET status = 'completed', updated_at = ? WHERE id = ?").run(ts, id);
  return toMandate({ ...existing, status: "completed", updated_at: ts });
}

export function getFlowSummaryRevisionQuery(db: Database, migrated: boolean): string {
  if (!hasTable(db, "flow_runs")) return "0::0::0::0";
  const verExpr = migrated || hasCol(db, "flow_runs", "state_version") ? "COALESCE(SUM(COALESCE(state_version, 0)), 0)" : "0";
  const pendExpr = migrated || hasCol(db, "flow_runs", "has_pending_verification") ? "COALESCE(SUM(COALESCE(has_pending_verification, 0)), 0)" : "0";
  const delExpr = migrated || hasCol(db, "flow_runs", "delivered_event_key")
    ? "SUM(CASE WHEN settled_event_key IS NOT NULL AND (delivered_event_key IS NULL OR delivered_event_key != settled_event_key) THEN 1 ELSE 0 END)"
    : "0";
  const fr = db.query(`SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), '') AS u, ${verExpr} AS v, ${pendExpr} AS p, COALESCE(${delExpr}, 0) AS d FROM flow_runs`)
    .get() as { c: number; u: string; v: number; p: number; d: number } | null;
  const m = hasTable(db, "mandates")
    ? (db.query("SELECT COUNT(*) AS c, COALESCE(SUM(rev), 0) AS r, COALESCE(MAX(updated_at), '') AS u FROM mandates").get() as { c: number; r: number; u: string } | null)
    : null;
  const ob = hasTable(db, "flow_settlement_outbox")
    ? (db.query("SELECT COUNT(*) AS c FROM flow_settlement_outbox WHERE status != 'delivered'").get() as { c: number } | null)
    : null;
  const st = hasTable(db, "flow_steers")
    ? (db.query("SELECT COUNT(*) AS c FROM flow_steers").get() as { c: number } | null)
    : null;
  return `${fr?.c ?? 0}:${fr?.u ?? ""}:${fr?.v ?? 0}:${fr?.p ?? 0}:${fr?.d ?? 0}|${m?.c ?? 0}:${m?.r ?? 0}:${m?.u ?? ""}|${ob?.c ?? 0}|${st?.c ?? 0}`;
}

export function runSaveFlowCheckpointTx(db: Database, cp: PersistedFlowCheckpoint, options?: SaveFlowCheckpointOptions): PersistedFlowCheckpoint | null {
  assertNoCleanup(db, cp.flowId);
  const strict = options?.expectedLeaseToken !== undefined || options?.expectedStateVersion !== undefined;
  const hasExplicitToken = options?.expectedLeaseToken !== undefined || cp.leaseToken !== undefined;
  const callerToken = options?.expectedLeaseToken !== undefined ? options.expectedLeaseToken : (cp.leaseToken ?? null);
  const activeLease = findFlowLeaseRow(db, cp.flowId) ?? findActiveProjectLeaseRow(db);
  const existingRow = db.query(
    "SELECT state_version, lease_token, owner_pid, status, lease_mode, verified_source_flow_id, origin_session_id, "
    + "reviser_session_ids, settled_event_key, waiting_question_key, waiting_user_msg_count, waiting_last_user_turn_key, "
    + "waiting_consumed_turn_key FROM flow_runs WHERE flow_id = ?",
  ).get(cp.flowId) as Record<string, unknown> | null;
  const leaseLive = Boolean(activeLease && isLeaseHolderAlive(activeLease));
  const refuse = (actualTok: string | null, actualPid: number | null, msg?: string): PersistedFlowCheckpoint | null => {
    if (strict) throw new LeaseLostError({ flowId: cp.flowId, expectedLeaseToken: callerToken, actualLeaseToken: actualTok, actualOwnerPid: actualPid, ...(msg ? { message: msg } : {}) });
    const fullRow = existingRow ? db.query("SELECT * FROM flow_runs WHERE flow_id = ?").get(cp.flowId) as Record<string, unknown> | null : null;
    return fullRow ? toFlowCheckpoint(fullRow, listFlowSteersQuery(db, cp.flowId)) : null;
  };
  if (options?.expectedLeaseToken !== undefined) {
    if (options.expectedLeaseToken !== null) {
      if (!activeLease || !leaseLive || activeLease.flow_id !== cp.flowId || activeLease.lease_token !== options.expectedLeaseToken) return refuse(activeLease?.lease_token ?? null, activeLease?.owner_pid ?? null);
    } else if (activeLease && leaseLive && activeLease.flow_id === cp.flowId) return refuse(activeLease.lease_token, activeLease.owner_pid);
  } else if (activeLease && leaseLive) {
    if (activeLease.flow_id === cp.flowId) {
      const callerPid = cp.ownerPid ?? process.pid;
      if (hasExplicitToken && activeLease.lease_token != null ? callerToken !== activeLease.lease_token : activeLease.owner_pid !== callerPid) return refuse(activeLease.lease_token, activeLease.owner_pid);
    } else if (cp.status === "running") return refuse(activeLease.lease_token, activeLease.owner_pid);
  }
  if (options?.expectedStateVersion !== undefined && existingRow && Number(existingRow.state_version ?? 0) !== options.expectedStateVersion) {
    return refuse(String(existingRow.lease_token ?? "") || null, existingRow.owner_pid != null ? Number(existingRow.owner_pid) : null, `Flow "${cp.flowId}" stateVersion mismatch (expected=${options.expectedStateVersion}, actual=${Number(existingRow.state_version ?? 0)}).`);
  }
  const nextVer = existingRow ? Number(existingRow.state_version ?? 0) + 1 : Math.max(1, cp.stateVersion ?? 1);
  const savedLeaseTok = cp.status === "running" ? (callerToken ?? (activeLease?.flow_id === cp.flowId ? activeLease.lease_token : null)) : null;
  const dbSteers = listFlowSteersQuery(db, cp.flowId);
  const mergedSteers = mergeSteerLists(cp.userSteers ?? [], dbSteers);
  const nextSnap = mergedSteers.length > 0 ? mergeSteersIntoSnapshotJson(cp.snapshotJson, mergedSteers) : cp.snapshotJson;
  const steersJson = cp.userSteers !== undefined || mergedSteers.length > 0 ? JSON.stringify(mergedSteers) : null;
  db.query("INSERT INTO flow_runs (flow_id, mandate_id, goal, cwd, role_chain, status, current_index, repair_round, last_handoff_id, max_repair_rounds, snapshot_json, owner_pid, owner_start_token, lease_token, state_version, next_stage_seq, last_rejection_sig, user_steers, graph_spec_json, machine_state_json, lease_mode, has_pending_verification, verified_source_flow_id, origin_session_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(flow_id) DO UPDATE SET mandate_id=excluded.mandate_id, goal=excluded.goal, cwd=excluded.cwd, role_chain=excluded.role_chain, status=excluded.status, current_index=excluded.current_index, repair_round=excluded.repair_round, last_handoff_id=excluded.last_handoff_id, max_repair_rounds=excluded.max_repair_rounds, snapshot_json=excluded.snapshot_json, owner_pid=excluded.owner_pid, owner_start_token=excluded.owner_start_token, lease_token=excluded.lease_token, state_version=excluded.state_version, next_stage_seq=excluded.next_stage_seq, last_rejection_sig=excluded.last_rejection_sig, user_steers=excluded.user_steers, graph_spec_json=COALESCE(excluded.graph_spec_json, flow_runs.graph_spec_json), machine_state_json=COALESCE(excluded.machine_state_json, flow_runs.machine_state_json), lease_mode=COALESCE(excluded.lease_mode, flow_runs.lease_mode), has_pending_verification=excluded.has_pending_verification, verified_source_flow_id=COALESCE(excluded.verified_source_flow_id, flow_runs.verified_source_flow_id), origin_session_id=COALESCE(excluded.origin_session_id, flow_runs.origin_session_id), updated_at=excluded.updated_at")
    .run(cp.flowId, cp.mandateId, cp.goal, cp.cwd ?? null, JSON.stringify(cp.roleChain), cp.status, cp.currentIndex, cp.repairRound, cp.lastHandoffId, cp.maxRepairRounds, nextSnap, cp.ownerPid ?? null, cp.ownerStartToken ?? null, savedLeaseTok, nextVer, cp.nextStageSeq ?? null, cp.lastRejectionSig ?? null, steersJson, cp.graphSpecJson ?? null, cp.machineStateJson ?? null, cp.leaseMode ?? null, cp.hasPendingVerification ? 1 : 0, cp.verifiedSourceFlowId ?? null, cp.originSessionId ?? null, cp.updatedAt);
  const knownSteerIds = dbSteers.length > 0 ? new Set(dbSteers.map((s) => s.steerId).filter(Boolean)) : null;
  let hasInlineSteer = false;
  for (const s of cp.userSteers ?? []) {
    if (!s.steerId?.trim()) hasInlineSteer = true;
    else if (knownSteerIds?.has(s.steerId.trim())) continue;
    const sid = s.steerId?.trim() || `steer-inline-${createHash("sha256").update(`${cp.flowId}\0${s.createdAt}\0${s.targetRole ?? ""}\0${s.text}`).digest("hex").slice(0, 16)}`;
    db.query(`INSERT OR IGNORE INTO flow_steers (steer_id, flow_id, text, target_role, source, evidence_ref, reply_to, created_at, consumed_at, consumed_by_stage)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(sid, cp.flowId, s.text, s.targetRole ?? null, s.source ?? null, s.evidenceRef ?? null,
      s.replyTo ? JSON.stringify(s.replyTo) : null, s.createdAt, s.consumedAt ?? null, s.consumedByStage ?? null);
  }
  if (cp.status === "completed") {
    // Discard the baseline only in the transaction that durably records the verified net changes.
    db.query(`DELETE FROM flow_workspace_baselines WHERE flow_id = ? AND
      CASE WHEN json_valid(?) THEN json_type(?, '$.netChangedFiles') = 'array' ELSE 0 END`).run(cp.flowId, cp.machineStateJson ?? null, cp.machineStateJson ?? null);
  }
  if (cp.status === "completed" && cp.verifiedSourceFlowId) markSourceFlowPendingClosedTx(db, cp.verifiedSourceFlowId);
  if (cp.status === "running") {
    db.query("UPDATE flow_runs SET cancelled_from_status = NULL WHERE flow_id = ?").run(cp.flowId);
    if (activeLease && activeLease.flow_id === cp.flowId && savedLeaseTok === activeLease.lease_token) {
      const wallNow = new Date().toISOString();
      db.query("UPDATE project_leases SET heartbeat_at = ?, expires_at = ? WHERE flow_id = ? AND lease_token IS ?")
        .run(wallNow, computeLeaseExpiresIso(wallNow), cp.flowId, savedLeaseTok);
    }
  }
  const ob = options?.settlementOutbox;
  const runToken = existingRow?.lease_token != null ? String(existingRow.lease_token) : null;
  // Allocate the identity inside the write that settles the run. A retry of the transaction
  // sees the same predecessor version; another run always crosses a new version.
  const key = existingRow?.status !== "running" && ob?.settlementKey ? ob.settlementKey : checkpointSettlementKey(cp.flowId, nextVer);
  if (ob) {
    enqueueSettlementOutboxTx(db, {
      flowId: cp.flowId, status: cp.status, settlementKey: key, settleWaiters: true, runToken,
      reportText: ob.reportText, historicalReport: ob.historicalReport, recipientSessionIds: ob.recipientSessionIds,
      ...(cp.status === "waiting_input" && (ob.waitingQuestionKey !== undefined || ob.waitingUserMsgCount !== undefined || ob.waitingLastUserTurnKey !== undefined)
        ? { waitingGuard: { waitingQuestionKey: ob.waitingQuestionKey, waitingUserMsgCount: ob.waitingUserMsgCount, waitingLastUserTurnKey: ob.waitingLastUserTurnKey, ...(ob.preserveExistingWaitingGuard ? { preserveExistingWaitingGuard: true } : {}) } } : {}),
      ts: cp.updatedAt,
    });
  } else if (OUTBOX_SETTLEABLE_STATUSES.has(cp.status) && (!existingRow || String(existingRow.status) === "running")) {
    enqueueSettlementOutboxTx(db, { flowId: cp.flowId, status: cp.status, settlementKey: key, settleWaiters: true, runToken, ts: cp.updatedAt });
  } else if (cp.status !== "running") {
    db.query("DELETE FROM flow_settlement_waiters WHERE flow_id = ?").run(cp.flowId);
  }
  if (cp.status !== "running" && activeLease && activeLease.flow_id === cp.flowId) {
    const canRelease = hasExplicitToken ? activeLease.lease_token === callerToken : activeLease.owner_pid === process.pid;
    if (canRelease) releaseScopedLeaseQuery(db, cp.flowId, hasExplicitToken ? callerToken : undefined);
  }
  if (cp.status !== "running" || !existingRow) runEvictArchivedFlowsTx(db, cp.flowId, MAX_ARCHIVED_FLOW_RUNS);
  if (cp.status === "running" && !ob && !hasInlineSteer && (!existingRow || (cp.graphSpecJson !== undefined && cp.machineStateJson !== undefined))) {
    const effLeaseMode = cp.leaseMode ?? (existingRow?.lease_mode != null ? String(existingRow.lease_mode) as FlowLeaseMode : undefined);
    const effVerifiedSrc = cp.verifiedSourceFlowId ?? (existingRow?.verified_source_flow_id != null ? String(existingRow.verified_source_flow_id) : undefined);
    const effOrigin = cp.originSessionId ?? (existingRow?.origin_session_id != null ? String(existingRow.origin_session_id) : undefined);
    return {
      flowId: cp.flowId, mandateId: cp.mandateId, goal: cp.goal, ...(cp.cwd != null ? { cwd: cp.cwd } : {}),
      roleChain: cp.roleChain, status: cp.status, currentIndex: cp.currentIndex, repairRound: cp.repairRound,
      lastHandoffId: cp.lastHandoffId, maxRepairRounds: cp.maxRepairRounds, snapshotJson: nextSnap, updatedAt: cp.updatedAt,
      ...(cp.ownerPid != null ? { ownerPid: cp.ownerPid } : {}), ...(cp.ownerStartToken != null ? { ownerStartToken: cp.ownerStartToken } : {}),
      ...(savedLeaseTok != null ? { leaseToken: savedLeaseTok } : {}), stateVersion: nextVer,
      ...(cp.nextStageSeq != null ? { nextStageSeq: cp.nextStageSeq } : {}),
      ...(cp.lastRejectionSig != null ? { lastRejectionSig: cp.lastRejectionSig } : {}),
      ...(steersJson !== null ? { userSteers: mergedSteers } : {}),
      ...(cp.graphSpecJson != null ? { graphSpecJson: cp.graphSpecJson } : {}),
      ...(cp.machineStateJson != null ? { machineStateJson: cp.machineStateJson } : {}),
      ...(effLeaseMode !== undefined ? { leaseMode: effLeaseMode } : {}),
      hasPendingVerification: Boolean(cp.hasPendingVerification),
      ...(effVerifiedSrc !== undefined ? { verifiedSourceFlowId: effVerifiedSrc } : {}),
      ...(effOrigin !== undefined ? { originSessionId: effOrigin } : {}),
      ...(existingRow?.reviser_session_ids != null ? { reviserSessionIds: safeParseArray<string>(String(existingRow.reviser_session_ids)) } : {}),
      ...(existingRow?.settled_event_key != null ? { settledEventKey: String(existingRow.settled_event_key) } : {}),
      ...(existingRow?.waiting_question_key != null ? { waitingQuestionKey: String(existingRow.waiting_question_key) } : {}),
      ...(existingRow?.waiting_user_msg_count != null ? { waitingUserMsgCount: Number(existingRow.waiting_user_msg_count) } : {}),
      ...(existingRow?.waiting_last_user_turn_key != null ? { waitingLastUserTurnKey: String(existingRow.waiting_last_user_turn_key) } : {}),
      ...(existingRow?.waiting_consumed_turn_key != null ? { waitingConsumedTurnKey: String(existingRow.waiting_consumed_turn_key) } : {}),
    };
  }
  const row = db.query("SELECT * FROM flow_runs WHERE flow_id = ?").get(cp.flowId) as Record<string, unknown> | null;
  return row ? toFlowCheckpoint(row, listFlowSteersQuery(db, cp.flowId)) : cp;
}
