import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import type { FlowBoardEntry, FlowBoardKind, FlowLeaseMode } from "./graph-types.ts";
import type { BackgroundJob, JobStatus, Mandate, PersistedFlowCheckpoint } from "./types.ts";
import {
  hasTable,
  inferStoreCwd,
  isProcessAliveWithToken,
  type JobRow,
  LeaseLostError,
  type LeaseRow,
  listFlowSteersQuery,
  type MandateRow,
  MAX_ARCHIVED_FLOW_RUNS,
  mergeSteerLists,
  mergeSteersIntoSnapshotJson,
  mutateMachineStateForInterrupt,
  mutateSnapshotForInterrupt,
  ProjectBusyError,
  type ProjectFlowLease,
  safeParseObject,
  type SaveFlowCheckpointOptions,
  toFlowCheckpoint,
  toJob,
  toLease,
  toMandate,
} from "./store-schema.ts";

export interface BoardEventRow {
  seq: number;
  event_id: string;
  flow_id: string;
  node_id: string | null;
  kind: FlowBoardKind;
  speaker: string;
  target: string | null;
  payload_json: string;
  created_at: string;
  consumed_at: string | null;
  consumed_by_node: string | null;
}

export const BOARD_SCHEMA_TABLE =
  "CREATE TABLE IF NOT EXISTS flow_board_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE NOT NULL, flow_id TEXT NOT NULL REFERENCES flow_runs(flow_id) ON DELETE CASCADE, node_id TEXT, kind TEXT NOT NULL, speaker TEXT NOT NULL, target TEXT, payload_json TEXT NOT NULL, created_at TEXT NOT NULL, consumed_at TEXT, consumed_by_node TEXT);";

export const BOARD_SCHEMA_INDEX =
  "CREATE INDEX IF NOT EXISTS idx_flow_board_flow_seq ON flow_board_events(flow_id, seq ASC);";

export const GRAPH_COLUMN_MIGRATIONS: ReadonlyArray<[table: string, column: string, ddl: string]> = [
  ["flow_runs", "graph_spec_json", "TEXT"],
  ["flow_runs", "machine_state_json", "TEXT"],
  ["flow_runs", "lease_mode", "TEXT"],
  ["flow_runs", "has_pending_verification", "INTEGER"],
  ["flow_runs", "verified_source_flow_id", "TEXT"],
  ["flow_runs", "settled_event_key", "TEXT"],
  ["flow_runs", "delivered_event_key", "TEXT"],
  ["flow_runs", "settled_report_text", "TEXT"],
  ["flow_runs", "origin_session_id", "TEXT"],
  ["flow_runs", "reviser_session_ids", "TEXT"],
];

export function toFlowBoardEntry(row: BoardEventRow): FlowBoardEntry {
  const payload = safeParseObject<{ text?: string; metadata?: Record<string, unknown> }>(row.payload_json) ?? {};
  return {
    seq: row.seq,
    eventId: row.event_id,
    flowId: row.flow_id,
    ...(row.node_id ? { nodeId: row.node_id } : {}),
    kind: row.kind,
    speaker: row.speaker,
    ...(row.target ? { target: row.target } : {}),
    text: typeof payload.text === "string" ? payload.text : row.payload_json,
    ...(payload.metadata ? { metadata: payload.metadata } : {}),
    createdAt: row.created_at,
    consumedAt: row.consumed_at,
    consumedByNode: row.consumed_by_node,
  };
}

export function leaseKeyForMode(flowId: string, mode: FlowLeaseMode): string {
  if (mode === "read") return `read:${flowId}`;
  if (mode === "write_worktree") return `worktree:${flowId}`;
  return "active_flow";
}

export function runAppendBoardEventTx(
  db: Database,
  flowId: string,
  entry: Omit<FlowBoardEntry, "seq" | "eventId" | "flowId" | "createdAt"> & { eventId?: string; createdAt?: string },
  ts: string,
): FlowBoardEntry {
  const exists = db.query("SELECT 1 FROM flow_runs WHERE flow_id = ? LIMIT 1").get(flowId);
  if (!exists) throw new Error(`Unknown flowId "${flowId}".`);
  const eventId = entry.eventId?.trim() || `bev-${randomUUID()}`;
  const dup = db.query("SELECT * FROM flow_board_events WHERE event_id = ?").get(eventId) as BoardEventRow | null;
  if (dup) return toFlowBoardEntry(dup);
  const createdAt = entry.createdAt ?? ts;
  const payloadJson = JSON.stringify({
    text: entry.text,
    ...(entry.metadata ? { metadata: entry.metadata } : {}),
  });
  db.query(
    "INSERT INTO flow_board_events (event_id, flow_id, node_id, kind, speaker, target, payload_json, created_at, consumed_at, consumed_by_node) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)",
  ).run(eventId, flowId, entry.nodeId ?? null, entry.kind, entry.speaker, entry.target ?? null, payloadJson, createdAt);
  return toFlowBoardEntry(db.query("SELECT * FROM flow_board_events WHERE event_id = ?").get(eventId) as BoardEventRow);
}

export function listBoardEventsQuery(
  db: Database,
  flowId: string,
  opts?: { afterSeq?: number; seqs?: readonly number[]; limit?: number; target?: string },
): FlowBoardEntry[] {
  if (!hasTable(db, "flow_board_events")) return [];
  if (opts?.seqs && opts.seqs.length > 0) {
    const clean = [...new Set(opts.seqs.filter((n) => Number.isInteger(n) && n > 0))];
    if (clean.length === 0) return [];
    const ph = clean.map(() => "?").join(",");
    const rows = db.query(`SELECT * FROM flow_board_events WHERE flow_id = ? AND seq IN (${ph}) ORDER BY seq ASC`).all(flowId, ...clean) as BoardEventRow[];
    return rows.map(toFlowBoardEntry);
  }
  const lim = opts?.limit && opts.limit > 0 ? opts.limit : -1;
  const rows = db.query(
    "SELECT * FROM flow_board_events WHERE flow_id = ? AND (? IS NULL OR seq > ?) AND (? IS NULL OR target IS NULL OR target = 'all' OR target = ?) ORDER BY seq ASC LIMIT ?",
  ).all(flowId, opts?.afterSeq ?? null, opts?.afterSeq ?? null, opts?.target ?? null, opts?.target ?? null, lim) as BoardEventRow[];
  return rows.map(toFlowBoardEntry);
}

export function runAcquireScopedLeaseTx(
  db: Database,
  dbPath: string,
  targetFlowId: string,
  mode: FlowLeaseMode,
  pid: number,
  token: string | null | undefined,
  reqLeaseToken: string | undefined,
  ts: string,
): { leaseToken: string; stateVersion: number; leaseKey: string } {
  const leaseKey = leaseKeyForMode(targetFlowId, mode);
  const existing = db.query("SELECT * FROM project_leases WHERE lease_key = ?").get(leaseKey) as LeaseRow | null;
  const sameOwner = Boolean(
    existing && existing.flow_id === targetFlowId && (
      reqLeaseToken ? existing.lease_token === reqLeaseToken : (existing.owner_pid === pid && (existing.owner_start_token ?? null) === (token ?? null))
    ),
  );
  if (existing && !sameOwner) {
    const flowRow = db.query("SELECT status, cwd, snapshot_json, machine_state_json FROM flow_runs WHERE flow_id = ?")
      .get(existing.flow_id) as { status: string; cwd: string | null; snapshot_json: string; machine_state_json: string | null } | null;
    const alreadySettled = Boolean(flowRow && flowRow.status !== "running");
    const holderActive = !alreadySettled && (
      existing.owner_pid === pid || isProcessAliveWithToken(existing.owner_pid, existing.owner_start_token)
    );
    if (holderActive) {
      throw new ProjectBusyError({ cwd: inferStoreCwd(dbPath, flowRow?.cwd), activeFlowId: existing.flow_id, ownerPid: existing.owner_pid });
    }
    if (flowRow && flowRow.status === "running") {
      db.query("UPDATE flow_runs SET status = 'interrupted', owner_pid = NULL, owner_start_token = NULL, lease_token = NULL, state_version = COALESCE(state_version, 0) + 1, snapshot_json = ?, machine_state_json = ?, updated_at = ? WHERE flow_id = ?")
        .run(mutateSnapshotForInterrupt(flowRow.snapshot_json, ts), mutateMachineStateForInterrupt(flowRow.machine_state_json, ts), ts, existing.flow_id);
    }
  }
  const effectiveLeaseToken = sameOwner
    ? (reqLeaseToken?.trim() || existing!.lease_token || randomUUID())
    : (reqLeaseToken?.trim() || randomUUID());
  const targetRow = db.query("SELECT state_version FROM flow_runs WHERE flow_id = ?").get(targetFlowId) as { state_version: number | null } | null;
  const nextVersion = Number(targetRow?.state_version ?? 0) + 1;
  db.query("INSERT OR REPLACE INTO project_leases (lease_key, flow_id, owner_pid, owner_start_token, lease_token, acquired_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(leaseKey, targetFlowId, pid, token ?? null, effectiveLeaseToken, ts);
  if (targetRow) {
    db.query("UPDATE flow_runs SET lease_token = ?, lease_mode = ?, owner_pid = ?, owner_start_token = ?, state_version = ?, updated_at = ? WHERE flow_id = ?")
      .run(effectiveLeaseToken, mode, pid, token ?? null, nextVersion, ts, targetFlowId);
  }
  return { leaseToken: effectiveLeaseToken, stateVersion: nextVersion, leaseKey };
}

export function findFlowLeaseRow(db: Database, flowId: string): LeaseRow | null {
  if (!hasTable(db, "project_leases")) return null;
  return (db.query("SELECT * FROM project_leases WHERE lease_key = 'active_flow' AND flow_id = ?").get(flowId) as LeaseRow | null)
    ?? (db.query("SELECT * FROM project_leases WHERE flow_id = ? LIMIT 1").get(flowId) as LeaseRow | null)
    ?? (db.query("SELECT * FROM project_leases WHERE lease_key = 'active_flow'").get() as LeaseRow | null);
}

export function releaseScopedLeaseQuery(db: Database, flowId?: string, expectedLeaseToken?: string | null): boolean {
  if (!hasTable(db, "project_leases")) return false;
  if (expectedLeaseToken !== undefined) {
    return db.query("DELETE FROM project_leases WHERE (? IS NULL OR flow_id = ?) AND lease_token IS ?")
      .run(flowId ?? null, flowId ?? null, expectedLeaseToken).changes > 0;
  }
  if (flowId) return db.query("DELETE FROM project_leases WHERE flow_id = ?").run(flowId).changes > 0;
  return db.query("DELETE FROM project_leases WHERE lease_key = 'active_flow'").run().changes > 0;
}

export function listActiveLeasesQuery(db: Database): Array<ProjectFlowLease & { leaseKey: string }> {
  if (!hasTable(db, "project_leases")) return [];
  const rows = db.query("SELECT * FROM project_leases ORDER BY acquired_at DESC").all() as LeaseRow[];
  return rows.map((r) => ({ ...toLease(r), leaseKey: r.lease_key }));
}

export function runReclaimDeadCheckpointTx(db: Database, flowId: string, ts: string): PersistedFlowCheckpoint | null {
  if (!hasTable(db, "flow_runs")) return null;
  const row = db.query("SELECT * FROM flow_runs WHERE flow_id = ?").get(flowId) as Record<string, unknown> | null;
  if (!row) return null;
  if (String(row.status) !== "running") return toFlowCheckpoint(row, listFlowSteersQuery(db, flowId));
  const pid = row.owner_pid != null ? Number(row.owner_pid) : null;
  const tok = row.owner_start_token != null ? String(row.owner_start_token) : null;
  if (pid != null && isProcessAliveWithToken(pid, tok)) {
    return toFlowCheckpoint(row, listFlowSteersQuery(db, flowId));
  }
  const nextSnap = mutateSnapshotForInterrupt(String(row.snapshot_json ?? "{}"), ts);
  const nextMachine = mutateMachineStateForInterrupt(row.machine_state_json != null ? String(row.machine_state_json) : null, ts);
  db.query(
    "UPDATE flow_runs SET status = 'interrupted', owner_pid = NULL, owner_start_token = NULL, lease_token = NULL, state_version = COALESCE(state_version, 0) + 1, snapshot_json = ?, machine_state_json = ?, updated_at = ? WHERE flow_id = ?",
  ).run(nextSnap, nextMachine, ts, flowId);
  if (hasTable(db, "project_leases")) db.query("DELETE FROM project_leases WHERE flow_id = ?").run(flowId);
  const updated = db.query("SELECT * FROM flow_runs WHERE flow_id = ?").get(flowId) as Record<string, unknown>;
  return toFlowCheckpoint(updated, listFlowSteersQuery(db, flowId));
}

export function runReleaseFlowOwnershipTx(
  db: Database,
  flowId?: string | null,
  ownerPid?: number,
  expectedLeaseToken?: string | null,
): void {
  if (flowId) {
    if (expectedLeaseToken !== undefined) {
      db.query("UPDATE flow_runs SET owner_pid = NULL, owner_start_token = NULL, lease_token = NULL WHERE flow_id = ? AND status = 'running' AND lease_token IS ?").run(flowId, expectedLeaseToken);
      if (hasTable(db, "project_leases")) db.query("DELETE FROM project_leases WHERE lease_key = 'active_flow' AND flow_id = ? AND lease_token IS ?").run(flowId, expectedLeaseToken);
    } else {
      db.query("UPDATE flow_runs SET owner_pid = NULL, owner_start_token = NULL, lease_token = NULL WHERE flow_id = ? AND status = 'running'").run(flowId);
      if (hasTable(db, "project_leases")) db.query("DELETE FROM project_leases WHERE lease_key = 'active_flow' AND flow_id = ?").run(flowId);
    }
  } else if (ownerPid !== undefined) {
    db.query("UPDATE flow_runs SET owner_pid = NULL, owner_start_token = NULL, lease_token = NULL WHERE owner_pid = ? AND status = 'running'").run(ownerPid);
    if (hasTable(db, "project_leases")) db.query("DELETE FROM project_leases WHERE lease_key = 'active_flow' AND owner_pid = ?").run(ownerPid);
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
  const snapObj = safeParseObject<Record<string, unknown>>(String(row.snapshot_json ?? "{}")) ?? {};
  const nextSnap = JSON.stringify({ ...snapObj, goal: nextGoal });
  let nextSpecJson: string | null = row.graph_spec_json != null ? String(row.graph_spec_json) : null;
  if (nextSpecJson) {
    const parsedSpec = safeParseObject<Record<string, unknown>>(nextSpecJson);
    if (parsedSpec) nextSpecJson = JSON.stringify({ ...parsedSpec, goal: nextGoal });
  }
  let nextMachineJson: string | null = row.machine_state_json != null ? String(row.machine_state_json) : null;
  if (nextMachineJson) {
    const parsedMachine = safeParseObject<Record<string, unknown>>(nextMachineJson);
    const spec = parsedMachine?.spec && typeof parsedMachine.spec === "object" ? (parsedMachine.spec as Record<string, unknown>) : null;
    if (parsedMachine && spec) nextMachineJson = JSON.stringify({ ...parsedMachine, spec: { ...spec, goal: nextGoal } });
  }
  db.query("UPDATE flow_runs SET goal = ?, snapshot_json = ?, graph_spec_json = ?, machine_state_json = ?, updated_at = ? WHERE flow_id = ?")
    .run(nextGoal, nextSnap, nextSpecJson, nextMachineJson, ts, flowId);
  const updated = db.query("SELECT * FROM flow_runs WHERE flow_id = ?").get(flowId) as Record<string, unknown>;
  return toFlowCheckpoint(updated, listFlowSteersQuery(db, flowId));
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

export interface UndeliveredSettlementRecord {
  flowId: string;
  settlementKey: string;
  report: string;
  originSessionId: string | null;
  updatedAt: string;
}

export function listOpenActionableCheckpointsQuery(db: Database): PersistedFlowCheckpoint[] {
  if (!hasTable(db, "flow_runs")) return [];
  const rows = db.query(
    "SELECT * FROM flow_runs WHERE status IN ('running', 'waiting_input', 'interrupted') OR (status = 'completed' AND (has_pending_verification = 1 OR (has_pending_verification IS NULL AND snapshot_json LIKE '%\"verificationScope\"%'))) OR (settled_event_key IS NOT NULL AND (delivered_event_key IS NULL OR delivered_event_key != settled_event_key)) ORDER BY updated_at DESC, rowid DESC",
  ).all() as Array<Record<string, unknown>>;
  return rows.map((r) => toFlowCheckpoint(r, listFlowSteersQuery(db, String(r.flow_id))));
}

export function recordFlowSettlementOutboxTx(
  db: Database, flowId: string, settlementKey: string, report: string, originSessionId?: string | null,
): void {
  if (!hasTable(db, "flow_runs")) return;
  db.query(
    "UPDATE flow_runs SET settled_event_key = ?, settled_report_text = ?, origin_session_id = COALESCE(?, origin_session_id) WHERE flow_id = ?",
  ).run(settlementKey, report, originSessionId ?? null, flowId);
}

export function markFlowSettlementDeliveredTx(db: Database, flowId: string, settlementKey: string): void {
  if (!hasTable(db, "flow_runs")) return;
  db.query(
    "UPDATE flow_runs SET delivered_event_key = ? WHERE flow_id = ? AND (settled_event_key IS NULL OR settled_event_key = ?)",
  ).run(settlementKey, flowId, settlementKey);
}

export function listUndeliveredSettlementsQuery(db: Database, sessionId?: string | null): UndeliveredSettlementRecord[] {
  if (!hasTable(db, "flow_runs")) return [];
  const rows = db.query(
    "SELECT flow_id, settled_event_key, settled_report_text, origin_session_id, updated_at FROM flow_runs WHERE settled_event_key IS NOT NULL AND settled_report_text IS NOT NULL AND (delivered_event_key IS NULL OR delivered_event_key != settled_event_key) AND (? IS NULL OR origin_session_id IS NULL OR origin_session_id = 'default' OR origin_session_id = ?) ORDER BY updated_at ASC, rowid ASC",
  ).all(sessionId ?? null, sessionId ?? null) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    flowId: String(r.flow_id),
    settlementKey: String(r.settled_event_key),
    report: String(r.settled_report_text),
    originSessionId: r.origin_session_id != null ? String(r.origin_session_id) : null,
    updatedAt: String(r.updated_at),
  }));
}

export function runEvictArchivedFlowsTx(db: Database, keepFlowId: string, maxArchived: number): void {
  db.query(
    "DELETE FROM flow_runs WHERE flow_id != ? AND status NOT IN ('running', 'waiting_input', 'interrupted') AND COALESCE(has_pending_verification, 0) = 0 AND (settled_event_key IS NULL OR delivered_event_key = settled_event_key) AND flow_id NOT IN (SELECT flow_id FROM flow_runs ORDER BY updated_at DESC, rowid DESC LIMIT ?)",
  ).run(keepFlowId, maxArchived);
}

export function runCompleteMandateTx(db: Database, id: string, ts: string, expectedRev?: number): Mandate | null {
  const existing = db.query("SELECT * FROM mandates WHERE id = ?").get(id) as MandateRow | null;
  if (!existing) return null;
  if (expectedRev !== undefined && existing.rev > expectedRev) return null;
  db.query("UPDATE mandates SET status = 'completed', updated_at = ? WHERE id = ?").run(ts, id);
  return toMandate({ ...existing, status: "completed", updated_at: ts });
}

export function runTransitionJobStatusTx(
  db: Database,
  jobId: string,
  expectedStatuses: readonly JobStatus[],
  patch: { status: JobStatus; exitCode?: number | null; endedAt?: string | null },
): BackgroundJob | null {
  const row = db.query("SELECT * FROM jobs WHERE job_id = ?").get(jobId) as JobRow | null;
  if (!row) return null;
  if (!expectedStatuses.includes(row.status)) return toJob(row);
  const nextExit = patch.exitCode === undefined ? row.exit_code : patch.exitCode;
  const nextEnded = patch.endedAt === undefined ? row.ended_at : patch.endedAt;
  db.query("UPDATE jobs SET status = ?, exit_code = ?, ended_at = ? WHERE job_id = ?").run(patch.status, nextExit, nextEnded, jobId);
  return toJob({ ...row, status: patch.status, exit_code: nextExit, ended_at: nextEnded });
}

export function runSaveFlowCheckpointTx(
  db: Database,
  cp: PersistedFlowCheckpoint,
  options?: SaveFlowCheckpointOptions,
): PersistedFlowCheckpoint | null {
  const strict = options?.expectedLeaseToken !== undefined || options?.expectedStateVersion !== undefined;
  const hasExplicitToken = options?.expectedLeaseToken !== undefined || cp.leaseToken !== undefined;
  const callerToken = options?.expectedLeaseToken !== undefined ? options.expectedLeaseToken : (cp.leaseToken ?? null);
  const activeLease = findFlowLeaseRow(db, cp.flowId);
  const existingRow = db.query("SELECT * FROM flow_runs WHERE flow_id = ?").get(cp.flowId) as Record<string, unknown> | null;
  const leaseLive = Boolean(
    activeLease && (activeLease.owner_pid === process.pid || isProcessAliveWithToken(activeLease.owner_pid, activeLease.owner_start_token)),
  );
  const refuse = (actualTok: string | null, actualPid: number | null, msg?: string): PersistedFlowCheckpoint | null => {
    if (strict) {
      throw new LeaseLostError({ flowId: cp.flowId, expectedLeaseToken: callerToken, actualLeaseToken: actualTok, actualOwnerPid: actualPid, ...(msg ? { message: msg } : {}) });
    }
    return existingRow ? toFlowCheckpoint(existingRow, listFlowSteersQuery(db, cp.flowId)) : null;
  };
  if (options?.expectedLeaseToken !== undefined) {
    if (options.expectedLeaseToken !== null) {
      if (!activeLease || !leaseLive || activeLease.flow_id !== cp.flowId || activeLease.lease_token !== options.expectedLeaseToken) {
        return refuse(activeLease?.lease_token ?? null, activeLease?.owner_pid ?? null);
      }
    } else if (activeLease && leaseLive && activeLease.flow_id === cp.flowId) {
      return refuse(activeLease.lease_token, activeLease.owner_pid);
    }
  } else if (activeLease && leaseLive) {
    if (activeLease.flow_id === cp.flowId) {
      const callerPid = cp.ownerPid ?? process.pid;
      const mismatch = hasExplicitToken && activeLease.lease_token != null
        ? callerToken !== activeLease.lease_token
        : activeLease.owner_pid !== callerPid;
      if (mismatch) return refuse(activeLease.lease_token, activeLease.owner_pid);
    } else if (cp.status === "running") {
      return refuse(activeLease.lease_token, activeLease.owner_pid);
    }
  }
  if (options?.expectedStateVersion !== undefined && existingRow && Number(existingRow.state_version ?? 0) !== options.expectedStateVersion) {
    return refuse(
      String(existingRow.lease_token ?? "") || null,
      existingRow.owner_pid != null ? Number(existingRow.owner_pid) : null,
      `Flow "${cp.flowId}" stateVersion mismatch (expected=${options.expectedStateVersion}, actual=${Number(existingRow.state_version ?? 0)}).`,
    );
  }
  const nextVer = existingRow ? Number(existingRow.state_version ?? 0) + 1 : Math.max(1, cp.stateVersion ?? 1);
  const savedLeaseTok = cp.status === "running"
    ? (callerToken ?? (activeLease?.flow_id === cp.flowId ? activeLease.lease_token : null))
    : null;
  const mergedSteers = mergeSteerLists(cp.userSteers ?? [], listFlowSteersQuery(db, cp.flowId));
  const nextSnap = mergedSteers.length > 0 ? mergeSteersIntoSnapshotJson(cp.snapshotJson, mergedSteers) : cp.snapshotJson;
  const steersJson = cp.userSteers !== undefined || mergedSteers.length > 0 ? JSON.stringify(mergedSteers) : null;
  db.query(
    "INSERT INTO flow_runs (flow_id, mandate_id, goal, cwd, role_chain, status, current_index, repair_round, last_handoff_id, max_repair_rounds, snapshot_json, owner_pid, owner_start_token, lease_token, state_version, next_stage_seq, last_rejection_sig, user_steers, graph_spec_json, machine_state_json, lease_mode, has_pending_verification, verified_source_flow_id, origin_session_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(flow_id) DO UPDATE SET mandate_id=excluded.mandate_id, goal=excluded.goal, cwd=excluded.cwd, role_chain=excluded.role_chain, status=excluded.status, current_index=excluded.current_index, repair_round=excluded.repair_round, last_handoff_id=excluded.last_handoff_id, max_repair_rounds=excluded.max_repair_rounds, snapshot_json=excluded.snapshot_json, owner_pid=excluded.owner_pid, owner_start_token=excluded.owner_start_token, lease_token=excluded.lease_token, state_version=excluded.state_version, next_stage_seq=excluded.next_stage_seq, last_rejection_sig=excluded.last_rejection_sig, user_steers=excluded.user_steers, graph_spec_json=COALESCE(excluded.graph_spec_json, flow_runs.graph_spec_json), machine_state_json=COALESCE(excluded.machine_state_json, flow_runs.machine_state_json), lease_mode=COALESCE(excluded.lease_mode, flow_runs.lease_mode), has_pending_verification=excluded.has_pending_verification, verified_source_flow_id=COALESCE(excluded.verified_source_flow_id, flow_runs.verified_source_flow_id), origin_session_id=COALESCE(excluded.origin_session_id, flow_runs.origin_session_id), updated_at=excluded.updated_at",
  ).run(
    cp.flowId, cp.mandateId, cp.goal, cp.cwd ?? null, JSON.stringify(cp.roleChain), cp.status, cp.currentIndex, cp.repairRound,
    cp.lastHandoffId, cp.maxRepairRounds, nextSnap, cp.ownerPid ?? null, cp.ownerStartToken ?? null, savedLeaseTok, nextVer,
    cp.nextStageSeq ?? null, cp.lastRejectionSig ?? null, steersJson, cp.graphSpecJson ?? null, cp.machineStateJson ?? null,
    cp.leaseMode ?? null, cp.hasPendingVerification ? 1 : 0, cp.verifiedSourceFlowId ?? null, cp.originSessionId ?? null, cp.updatedAt,
  );
  for (const s of cp.userSteers ?? []) {
    const sid = s.steerId?.trim() || `steer-inline-${createHash("sha256").update(`${cp.flowId}\0${s.createdAt}\0${s.targetRole ?? ""}\0${s.text}`).digest("hex").slice(0, 16)}`;
    db.query("INSERT OR IGNORE INTO flow_steers (steer_id, flow_id, text, target_role, created_at, consumed_at, consumed_by_stage) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(sid, cp.flowId, s.text, s.targetRole ?? null, s.createdAt, s.consumedAt ?? null, s.consumedByStage ?? null);
  }
  if (cp.status === "completed" && cp.verifiedSourceFlowId) markSourceFlowPendingClosedTx(db, cp.verifiedSourceFlowId);
  if (cp.status !== "running" && activeLease && activeLease.flow_id === cp.flowId) {
    const canRelease = hasExplicitToken ? activeLease.lease_token === callerToken : activeLease.owner_pid === process.pid;
    if (canRelease) releaseScopedLeaseQuery(db, cp.flowId, hasExplicitToken ? callerToken : undefined);
  }
  runEvictArchivedFlowsTx(db, cp.flowId, MAX_ARCHIVED_FLOW_RUNS);
  const row = db.query("SELECT * FROM flow_runs WHERE flow_id = ?").get(cp.flowId) as Record<string, unknown> | null;
  return row ? toFlowCheckpoint(row, listFlowSteersQuery(db, cp.flowId)) : cp;
}
