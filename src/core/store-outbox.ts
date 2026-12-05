import { Database } from "bun:sqlite";
import type { FlowUserSteer } from "./types.ts";
import { hasCol, hasTable, isProcessAliveWithToken, runAppendFlowSteerTx, safeParseArray, safeParseObject } from "./store-schema.ts";

export const OUTBOX_SCHEMA_TABLE =
  "CREATE TABLE IF NOT EXISTS flow_settlement_outbox (flow_id TEXT NOT NULL REFERENCES flow_runs(flow_id) ON DELETE CASCADE, settlement_key TEXT NOT NULL, recipient_session_id TEXT NOT NULL, report_text TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', claimed_by TEXT, claimed_pid INTEGER, claimed_start_token TEXT, claimed_at TEXT, delivered_at TEXT, created_at TEXT NOT NULL, PRIMARY KEY (flow_id, settlement_key, recipient_session_id));";

export const OUTBOX_SCHEMA_INDEXES = [
  "CREATE INDEX IF NOT EXISTS idx_outbox_recipient_status ON flow_settlement_outbox(recipient_session_id, status, created_at ASC);",
  "CREATE INDEX IF NOT EXISTS idx_outbox_flow_status ON flow_settlement_outbox(flow_id, status);",
].join("\n");

export const OUTBOX_SETTLEABLE_STATUSES: ReadonlySet<string> = new Set([
  "completed", "waiting_input", "blocked", "failed", "rejected_max_rounds", "stagnated", "violation", "aborted_by_supervisor",
]);

export function computeSettlementKey(snap: {
  flowId?: string | null; status?: string | null; stages?: readonly unknown[];
  graphSnapshot?: { nodes?: ReadonlyArray<{ nodeId: string; status: string; activeStageId?: string | null; attempt?: number }>; mergedCommitSha?: string | null } | null;
  reason?: string;
}): string | null {
  if (!snap.flowId || !snap.status || snap.status === "idle" || snap.status === "running") return null;
  const waitSig = snap.status === "waiting_input" && snap.graphSnapshot?.nodes?.length
    ? snap.graphSnapshot.nodes.filter((n) => n.status === "waiting_input").map((n) => `${n.nodeId}@${n.activeStageId ?? n.attempt ?? 0}`).join(",")
    : "";
  const extra = waitSig || (snap.status === "waiting_input" ? (snap.reason ?? "") : (snap.graphSnapshot?.mergedCommitSha ?? ""));
  return `${snap.flowId}:${snap.status}:${snap.stages?.length ?? 0}${extra ? `:${extra}` : ""}`;
}

const OUTBOX_CLAIM_STALE_MS = 30_000;

export interface OutboxRecord {
  flowId: string; settlementKey: string; recipientSessionId: string; report: string;
  status: "pending" | "claimed" | "delivered"; createdAt: string; flowStatus?: string;
}
export interface WaitingGuardPatch {
  waitingQuestionKey?: string | null; waitingUserMsgCount?: number | null; waitingLastUserTurnKey?: string | null;
  preserveExistingWaitingGuard?: boolean;
}

export function migrateColumnsTx(db: Database, migrations: ReadonlyArray<[table: string, column: string, ddl: string]>): void {
  const colsByTable = new Map<string, Set<string>>();
  for (const [table, col, ddl] of migrations) {
    let cols = colsByTable.get(table);
    if (!cols) {
      cols = new Set((db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((r) => r.name));
      colsByTable.set(table, cols);
    }
    if (!cols.has(col)) {
      try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`); }
      catch (err) { if (!(err instanceof Error && /duplicate column name/i.test(err.message))) throw err; }
      cols.add(col);
    }
  }
}

const normalizeSessionId = (raw: string | null | undefined): string => { const s = raw?.trim(); return !s || s === "default" ? "__default__" : s; };

function collectRecipients(originRaw: string | null | undefined, revisersRaw: string | null | undefined, extra?: readonly string[]): string[] {
  const all = new Set<string>();
  if (originRaw?.trim()) all.add(normalizeSessionId(originRaw));
  for (const r of safeParseArray<string>(revisersRaw)) if (r?.trim()) all.add(normalizeSessionId(r));
  for (const e of extra ?? []) if (e?.trim()) all.add(normalizeSessionId(e));
  if (all.size > 1 && all.has("__default__")) all.delete("__default__");
  if (all.size === 0) all.add("__default__");
  return [...all];
}

function synthesizeFallbackReport(
  db: Database, flowId: string, status: string,
  row: { mandate_id?: unknown; goal?: unknown; role_chain?: unknown; snapshot_json?: unknown },
): string {
  const goal = String(row.goal ?? "").trim() || "(no goal)", roleChain = safeParseArray<string>(String(row.role_chain ?? "[]"));
  const snap = safeParseObject<Record<string, unknown>>(String(row.snapshot_json ?? "{}")) ?? {};
  const reason = typeof snap.reason === "string" && snap.reason.trim() ? snap.reason.trim() : "", mandateId = row.mandate_id ? String(row.mandate_id) : "";
  const mRow = mandateId && hasTable(db, "mandates") ? (db.query("SELECT rev, goal FROM mandates WHERE id = ?").get(mandateId) as { rev: number; goal: string } | null) : null;
  const lines = [`[omp-enhance Flow 结算汇报] Flow ${flowId} (${roleChain.join(" -> ") || "flow"}) 状态=${status}${mRow ? ` (rev ${mRow.rev})` : ""}`, `当前目标：${mRow?.goal?.trim() || goal}`];
  if (reason) lines.push(`说明：${reason}`);
  lines.push("请基于当前最新修订版本与磁盘实际产物向用户转述最终结论。");
  return lines.join("\n");
}

export function backfillLegacyOutboxTx(db: Database, ts: string): void {
  if (!hasTable(db, "flow_runs") || !hasTable(db, "flow_settlement_outbox") || !hasCol(db, "flow_runs", "settled_event_key")) return;
  const rows = db.query("SELECT flow_id, status, settled_event_key, settled_report_text, origin_session_id, reviser_session_ids, updated_at FROM flow_runs WHERE settled_event_key IS NOT NULL AND settled_report_text IS NOT NULL AND (delivered_event_key IS NULL OR delivered_event_key != settled_event_key)").all() as Array<Record<string, unknown>>;
  const ins = db.query("INSERT OR IGNORE INTO flow_settlement_outbox (flow_id, settlement_key, recipient_session_id, report_text, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)");
  for (const r of rows) {
    const recipients = collectRecipients(r.origin_session_id != null ? String(r.origin_session_id) : null, r.reviser_session_ids != null ? String(r.reviser_session_ids) : null);
    for (const sid of recipients) ins.run(String(r.flow_id), String(r.settled_event_key), sid, String(r.settled_report_text), r.updated_at ? String(r.updated_at) : ts);
  }
}

export function enqueueSettlementOutboxTx(db: Database, input: {
  flowId: string; status: string; settlementKey: string; reportText?: string | null;
  recipientSessionIds?: readonly string[]; waitingGuard?: WaitingGuardPatch; ts: string;
}): void {
  if (!hasTable(db, "flow_runs") || !hasTable(db, "flow_settlement_outbox")) return;
  const row = db.query("SELECT mandate_id, goal, role_chain, snapshot_json, origin_session_id, reviser_session_ids FROM flow_runs WHERE flow_id = ?").get(input.flowId) as Record<string, unknown> | null;
  if (!row) return;
  const recipients = collectRecipients(row.origin_session_id != null ? String(row.origin_session_id) : null, row.reviser_session_ids != null ? String(row.reviser_session_ids) : null, input.recipientSessionIds);
  const report = input.reportText?.trim() || synthesizeFallbackReport(db, input.flowId, input.status, row);
  const primaryOrigin = row.origin_session_id != null ? String(row.origin_session_id) : (recipients[0] ?? "__default__");
  db.query("UPDATE flow_runs SET settled_event_key = ?, settled_report_text = ?, origin_session_id = COALESCE(origin_session_id, ?) WHERE flow_id = ?").run(input.settlementKey, report, primaryOrigin, input.flowId);
  if (input.waitingGuard) applyWaitingGuardTx(db, input.flowId, input.waitingGuard);
  const stmt = db.query("INSERT INTO flow_settlement_outbox (flow_id, settlement_key, recipient_session_id, report_text, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?) ON CONFLICT(flow_id, settlement_key, recipient_session_id) DO UPDATE SET report_text = excluded.report_text WHERE flow_settlement_outbox.status = 'pending'");
  for (const sid of recipients) stmt.run(input.flowId, input.settlementKey, sid, report, input.ts);
}

export function applyWaitingGuardTx(db: Database, flowId: string, guard: WaitingGuardPatch): void {
  if (!hasTable(db, "flow_runs") || !hasCol(db, "flow_runs", "waiting_question_key")) return;
  if (guard.preserveExistingWaitingGuard) {
    db.query("UPDATE flow_runs SET waiting_question_key = COALESCE(?, waiting_question_key), waiting_user_msg_count = COALESCE(waiting_user_msg_count, ?), waiting_last_user_turn_key = COALESCE(waiting_last_user_turn_key, ?) WHERE flow_id = ?")
      .run(guard.waitingQuestionKey ?? null, guard.waitingUserMsgCount ?? null, guard.waitingLastUserTurnKey ?? null, flowId);
    return;
  }
  const cur = db.query("SELECT waiting_question_key FROM flow_runs WHERE flow_id = ?").get(flowId) as { waiting_question_key?: string | null } | null;
  if (guard.waitingQuestionKey && guard.waitingQuestionKey !== (cur?.waiting_question_key ?? null)) {
    db.query("UPDATE flow_runs SET waiting_question_key = ?, waiting_user_msg_count = ?, waiting_last_user_turn_key = ?, waiting_consumed_turn_key = NULL WHERE flow_id = ?")
      .run(guard.waitingQuestionKey, guard.waitingUserMsgCount ?? null, guard.waitingLastUserTurnKey ?? null, flowId);
    return;
  }
  db.query("UPDATE flow_runs SET waiting_question_key = COALESCE(waiting_question_key, ?), waiting_user_msg_count = COALESCE(waiting_user_msg_count, ?), waiting_last_user_turn_key = COALESCE(waiting_last_user_turn_key, ?) WHERE flow_id = ?")
    .run(guard.waitingQuestionKey ?? null, guard.waitingUserMsgCount ?? null, guard.waitingLastUserTurnKey ?? null, flowId);
}

export function claimUndeliveredOutboxTx(db: Database, input: {
  sessionId?: string | null; claimerId: string; pid: number; startToken: string | null; ts: string; staleMs?: number;
}): OutboxRecord[] {
  if (!hasTable(db, "flow_settlement_outbox")) return [];
  const normSid = input.sessionId ? normalizeSessionId(input.sessionId) : null, staleMs = input.staleMs ?? OUTBOX_CLAIM_STALE_MS, nowMs = Date.parse(input.ts) || Date.now();
  const rows = db.query("SELECT o.flow_id, o.settlement_key, o.recipient_session_id, o.report_text, o.status, o.claimed_by, o.claimed_pid, o.claimed_start_token, o.claimed_at, o.created_at, f.status AS flow_status FROM flow_settlement_outbox o LEFT JOIN flow_runs f ON f.flow_id = o.flow_id WHERE o.status IN ('pending', 'claimed') AND (? IS NULL OR o.recipient_session_id = ? OR o.recipient_session_id = '__default__') ORDER BY o.created_at ASC, o.rowid ASC").all(normSid, normSid) as Array<Record<string, unknown>>;
  const claimed: OutboxRecord[] = [];
  const claimStmt = db.query("UPDATE flow_settlement_outbox SET status = 'claimed', claimed_by = ?, claimed_pid = ?, claimed_start_token = ?, claimed_at = ? WHERE flow_id = ? AND settlement_key = ? AND recipient_session_id = ?");
  for (const r of rows) {
    if (String(r.status) === "claimed") {
      const cPid = r.claimed_pid != null ? Number(r.claimed_pid) : null, cTok = r.claimed_start_token != null ? String(r.claimed_start_token) : null, cAt = r.claimed_at ? Date.parse(String(r.claimed_at)) : 0;
      if (Number.isFinite(cAt) && nowMs - cAt < staleMs
          && (r.claimed_by === input.claimerId || (cPid != null && isProcessAliveWithToken(cPid, cTok)))) continue;
    }
    const flowId = String(r.flow_id), settlementKey = String(r.settlement_key), recipientSessionId = String(r.recipient_session_id);
    claimStmt.run(input.claimerId, input.pid, input.startToken ?? null, input.ts, flowId, settlementKey, recipientSessionId);
    claimed.push({ flowId, settlementKey, recipientSessionId, report: String(r.report_text), status: "claimed", createdAt: String(r.created_at), ...(r.flow_status != null ? { flowStatus: String(r.flow_status) } : {}) });
  }
  return claimed;
}

export function confirmOutboxDeliveredTx(db: Database, input: {
  items: ReadonlyArray<{ flowId: string; settlementKey: string; recipientSessionId?: string | null }>;
  claimerId?: string; ts: string; waitingGuard?: WaitingGuardPatch;
}): number {
  if (!hasTable(db, "flow_settlement_outbox") || input.items.length === 0) return 0;
  let updated = 0;
  const touchedFlows = new Set<string>();
  for (const it of input.items) {
    const recSid = it.recipientSessionId ? normalizeSessionId(it.recipientSessionId) : null;
    const before = updated;
    if (input.claimerId && recSid) {
      updated += db.query("UPDATE flow_settlement_outbox SET status = 'delivered', delivered_at = ? WHERE flow_id = ? AND settlement_key = ? AND recipient_session_id = ? AND claimed_by = ?").run(input.ts, it.flowId, it.settlementKey, recSid, input.claimerId).changes;
    } else if (recSid) {
      updated += db.query("UPDATE flow_settlement_outbox SET status = 'delivered', delivered_at = ? WHERE flow_id = ? AND settlement_key = ? AND (recipient_session_id = ? OR recipient_session_id = '__default__')").run(input.ts, it.flowId, it.settlementKey, recSid).changes;
    } else {
      updated += db.query("UPDATE flow_settlement_outbox SET status = 'delivered', delivered_at = ? WHERE flow_id = ? AND settlement_key = ?").run(input.ts, it.flowId, it.settlementKey).changes;
    }
    if (updated === before) continue;
    touchedFlows.add(`${it.flowId}\0${it.settlementKey}`);
    // A delayed acknowledgement for a superseded question cannot guard a later one.
    if (input.waitingGuard && db.query("SELECT 1 FROM flow_runs WHERE flow_id = ? AND settled_event_key = ? AND status = 'waiting_input'").get(it.flowId, it.settlementKey)) {
      // A frozen receipt can repair a legacy replay that already counted a
      // later answer. Never advance an existing baseline on acknowledgement.
      const guard = input.waitingGuard;
      if (guard.waitingUserMsgCount != null && guard.waitingLastUserTurnKey != null) {
        db.query(`UPDATE flow_runs SET waiting_user_msg_count = ?, waiting_last_user_turn_key = ?
          WHERE flow_id = ? AND status = 'waiting_input' AND waiting_user_msg_count > ?`)
          .run(guard.waitingUserMsgCount, guard.waitingLastUserTurnKey, it.flowId, guard.waitingUserMsgCount);
      }
      applyWaitingGuardTx(db, it.flowId, guard);
    }
  }
  for (const pair of touchedFlows) {
    const [flowId, settlementKey] = pair.split("\0") as [string, string];
    const rem = db.query("SELECT COUNT(1) AS c FROM flow_settlement_outbox WHERE flow_id = ? AND settlement_key = ? AND status != 'delivered'").get(flowId, settlementKey) as { c: number } | null;
    if ((rem?.c ?? 0) === 0 && hasTable(db, "flow_runs")) {
      db.query("UPDATE flow_runs SET delivered_event_key = ? WHERE flow_id = ? AND (settled_event_key IS NULL OR settled_event_key = ?)").run(settlementKey, flowId, settlementKey);
    }
  }
  return updated;
}

export function releaseOutboxClaimTx(db: Database, input: { claimerId: string; items?: ReadonlyArray<{ flowId: string; settlementKey: string; recipientSessionId: string }> }): number {
  if (!hasTable(db, "flow_settlement_outbox")) return 0;
  if (!input.items || input.items.length === 0) {
    return db.query("UPDATE flow_settlement_outbox SET status = 'pending', claimed_by = NULL, claimed_pid = NULL, claimed_start_token = NULL, claimed_at = NULL WHERE status = 'claimed' AND claimed_by = ?").run(input.claimerId).changes;
  }
  let count = 0;
  const stmt = db.query("UPDATE flow_settlement_outbox SET status = 'pending', claimed_by = NULL, claimed_pid = NULL, claimed_start_token = NULL, claimed_at = NULL WHERE flow_id = ? AND settlement_key = ? AND recipient_session_id = ? AND status = 'claimed' AND claimed_by = ?");
  for (const it of input.items) count += stmt.run(it.flowId, it.settlementKey, it.recipientSessionId, input.claimerId).changes;
  return count;
}

export function listUndeliveredOutboxQuery(db: Database, sessionId?: string | null): OutboxRecord[] {
  if (!hasTable(db, "flow_settlement_outbox")) return [];
  const normSid = sessionId ? normalizeSessionId(sessionId) : null;
  const rows = db.query("SELECT o.flow_id, o.settlement_key, o.recipient_session_id, o.report_text, o.status, o.created_at, f.status AS flow_status FROM flow_settlement_outbox o LEFT JOIN flow_runs f ON f.flow_id = o.flow_id WHERE o.status != 'delivered' AND (? IS NULL OR o.recipient_session_id = ? OR o.recipient_session_id = '__default__') ORDER BY o.created_at ASC, o.rowid ASC").all(normSid, normSid) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    flowId: String(r.flow_id), settlementKey: String(r.settlement_key), recipientSessionId: String(r.recipient_session_id),
    report: String(r.report_text), status: String(r.status) as OutboxRecord["status"], createdAt: String(r.created_at),
    ...(r.flow_status != null ? { flowStatus: String(r.flow_status) } : {}),
  }));
}

export function commitWaitingResumeReplyTx(db: Database, input: {
  flowId: string; steer?: { steerId?: string; text: string; targetRole?: string | null; createdAt?: string };
  consumedTurnKey?: string | null; ts: string;
}): { steer?: FlowUserSteer } {
  const row = db.query("SELECT status FROM flow_runs WHERE flow_id = ?").get(input.flowId) as { status: string } | null;
  if (!row) throw new Error(`Unknown flowId "${input.flowId}".`);
  const savedSteer = input.steer ? runAppendFlowSteerTx(db, input.flowId, input.steer, input.ts, { allowCancelledResume: true }) : undefined;
  if (input.consumedTurnKey !== undefined && hasCol(db, "flow_runs", "waiting_consumed_turn_key")) {
    db.query("UPDATE flow_runs SET waiting_consumed_turn_key = COALESCE(?, waiting_consumed_turn_key), cancelled_from_status = NULL, updated_at = ? WHERE flow_id = ?")
      .run(input.consumedTurnKey ?? null, input.ts, input.flowId);
  }
  return { ...(savedSteer ? { steer: savedSteer } : {}) };
}
