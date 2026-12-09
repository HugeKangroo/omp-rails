import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { recordDiagnostic } from "./diagnostics.ts";
import type { FlowUserSteer } from "./types.ts";
import { DEFAULT_LEASE_TTL_MS, isSqliteBusyError, assertStoredFlowVersion, hasCol, hasTable, isProcessAliveWithToken, runAppendFlowSteerTx, safeParseArray, safeParseObject } from "./store-schema.ts";

const SETTLEMENT_WAITER_TABLE = `CREATE TABLE IF NOT EXISTS flow_settlement_waiters (
  flow_id TEXT NOT NULL REFERENCES flow_runs(flow_id) ON DELETE CASCADE,
  recipient_session_id TEXT NOT NULL, run_token TEXT, PRIMARY KEY (flow_id, recipient_session_id));
  CREATE TRIGGER IF NOT EXISTS clear_previous_flow_waiters AFTER UPDATE OF status, lease_token ON flow_runs
  WHEN NEW.status = 'cancelled' OR (NEW.status = 'running' AND (OLD.status != 'running' OR OLD.lease_token IS NOT NEW.lease_token))
  BEGIN DELETE FROM flow_settlement_waiters WHERE flow_id = NEW.flow_id; END;`;

export const OUTBOX_SCHEMA_TABLE = SETTLEMENT_WAITER_TABLE +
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

export const checkpointSettlementKey = (flowId: string, version: number) => `${flowId}:settlement:${version}`;

const OUTBOX_CLAIM_STALE_MS = 30_000;

export interface SettlementReport {
  settlementKey: string; report: string; eventStatus?: string | null; historicalReport?: string | null;
}

export interface OutboxRecord extends SettlementReport {
  flowId: string; recipientSessionId: string;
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

export function normalizeRecipientSessionId(raw: string | null | undefined): string {
  const sid = raw?.trim();
  return !sid || sid === "default" ? "__default__" : sid;
}

function collectRecipients(originRaw: string | null | undefined, revisersRaw: string | null | undefined, extra?: readonly string[]): string[] {
  const all = new Set<string>();
  if (originRaw?.trim()) all.add(normalizeRecipientSessionId(originRaw));
  for (const r of safeParseArray<string>(revisersRaw)) if (r?.trim()) all.add(normalizeRecipientSessionId(r));
  const explicit = (extra ?? []).filter(sid => sid?.trim()).map(normalizeRecipientSessionId);
  for (const sid of explicit) all.add(sid);
  if (all.size > 1 && !explicit.includes("__default__")) all.delete("__default__");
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

export async function retrySettlementWrite<T>(write: () => T): Promise<T> {
  const deadline = Date.now() + DEFAULT_LEASE_TTL_MS;
  for (;;) {
    try { return write(); }
    catch (error) {
      if (!isSqliteBusyError(error) || Date.now() >= deadline) throw error;
      await Bun.sleep(100);
    }
  }
}

export function currentSettlement(
  cp: { status: string; settledEventKey?: string | null } | null, event: Pick<SettlementReport, "settlementKey" | "eventStatus">,
): boolean {
  return Boolean(cp && cp.status !== "running" && cp.settledEventKey === event.settlementKey
    && (event.eventStatus ? cp.status === event.eventStatus : OUTBOX_SETTLEABLE_STATUSES.has(cp.status)));
}

export function historicalSettlementReport(flowId: string, event: SettlementReport): string {
  return event.historicalReport ?? (event.eventStatus && event.eventStatus !== "waiting_input" ? event.report
    : `[Flow history] flowId=${flowId} · A previous settlement was superseded.`);
}

export interface SyncSettlementReceipt {
  cwd: string; flowId: string; settlementKey: string; recipientSessionId: string; claimId: string;
}

export interface SyncReceiptEvidence {
  persistent: boolean;
  receipts?: readonly SyncSettlementReceipt[];
}

export function reserveSyncSettlementTx(db: Database, receipt: SyncSettlementReceipt, startToken: string | null): boolean {
  const changed = db.query(`UPDATE flow_settlement_outbox SET status = 'claimed', claimed_by = ?, claimed_pid = ?, claimed_start_token = ?, claimed_at = ?
    WHERE flow_id = ? AND settlement_key = ? AND recipient_session_id = ? AND status = 'pending'`)
    .run(receipt.claimId, process.pid, startToken, new Date().toISOString(), receipt.flowId, receipt.settlementKey, receipt.recipientSessionId);
  return changed.changes === 1;
}

// Transfer a time-limited reservation to the live host only if this caller still owns it.
export class SyncSettlementPresenter {
  private owner?: string;

  present(db: Database, reservation: SyncSettlementReceipt): SyncSettlementReceipt | null {
    this.owner ??= `presented-sync-${randomUUID()}`;
    const receipt = { ...reservation, claimId: `${this.owner}/${reservation.claimId}` };
    const updated = db.query(`UPDATE flow_settlement_outbox SET claimed_by = ?
      WHERE flow_id = ? AND settlement_key = ? AND recipient_session_id = ? AND status = 'claimed' AND claimed_by = ?`)
      .run(receipt.claimId, receipt.flowId, receipt.settlementKey, receipt.recipientSessionId, reservation.claimId);
    return updated.changes === 1 ? receipt : null;
  }

  dispose(file: string): void {
    if (this.owner) retireOutboxPresenter(file, this.owner);
    this.owner = undefined;
  }
}

const MAX_RETIRE_RETRIES = 12;

// On host disposal retain the claim identity for receipt reconciliation, while letting
// a new host recover an undelivered result even if the old process is still running.
export function retireOutboxPresenter(file: string, owner: string, delay = 50, attempt = 0): void {
  if (!existsSync(file)) return;
  let conn: Database | undefined;
  try {
    conn = new Database(file, { readwrite: true, create: false });
    conn.exec("PRAGMA busy_timeout = 0");
    if (hasTable(conn, "flow_settlement_outbox")) {
      conn.query(`UPDATE flow_settlement_outbox SET claimed_pid = NULL, claimed_start_token = NULL
        WHERE status = 'claimed' AND claimed_pid = ? AND (claimed_by = ? OR claimed_by GLOB ?)`).run(process.pid, owner, owner + "/*");
    }
  } catch (error) {
    if (isSqliteBusyError(error) && attempt < MAX_RETIRE_RETRIES) {
      setTimeout(() => retireOutboxPresenter(file, owner, Math.min(5000, delay * 2), attempt + 1), delay).unref();
    } else recordDiagnostic("store:outbox_release", "Could not retire the host delivery claim", { error });
  } finally { conn?.close(); }
}

export function openSettlementWait(
  flowId: string, sessionId: string, runToken: string | null, read: () => Database | null, write: (f: (db: Database) => void) => void,
) {
  const sid = normalizeRecipientSessionId(sessionId);
  // Managed runs have a lease identity. A legacy unleased running checkpoint
  // can at least bind the first event published after this read.
  const boundary = runToken ? 0 : (read()?.query("SELECT MAX(rowid) AS seq FROM flow_settlement_outbox WHERE flow_id = ?")
    .get(flowId) as { seq: number | null } | null)?.seq ?? 0;
  let knownKey: string | null = null;
  const event = (db: Database | null) => {
    if (!db) return null;
    const query = `SELECT settlement_key AS settlementKey, report_text AS report, event_status AS eventStatus, historical_report AS historicalReport FROM flow_settlement_outbox
      WHERE flow_id = ? AND `;
    if (knownKey) return db.query(query + "settlement_key = ? LIMIT 1").get(flowId, knownKey) as SettlementReport | null;
    const predicate = runToken ? "run_token = ?" : "run_token IS NULL AND rowid > ?";
    return db.query(query + predicate + " ORDER BY rowid LIMIT 1").get(flowId, runToken ?? boundary) as SettlementReport | null;
  };
  const subscribe = (db: Database) => {
    const row = db.query("SELECT status, lease_token, settled_event_key FROM flow_runs WHERE flow_id = ?")
      .get(flowId) as { status: string; lease_token: string | null; settled_event_key: string | null } | null;
    if (!row) throw new Error(`Unknown flowId "${flowId}".`);
    if (row.status === "running" && row.lease_token === runToken) {
      db.query("INSERT OR REPLACE INTO flow_settlement_waiters (flow_id, recipient_session_id, run_token) VALUES (?, ?, ?)").run(flowId, sid, runToken);
      return;
    }
    if (!runToken && row.status !== "running" && !event(db)) {
      if (OUTBOX_SETTLEABLE_STATUSES.has(row.status)) knownKey = row.settled_event_key;
    }
    const result = event(db);
    if (!result) return;
    knownKey = result.settlementKey;
    db.query(`INSERT OR IGNORE INTO flow_settlement_outbox (flow_id, settlement_key, recipient_session_id, report_text, status, created_at, run_token, event_status, historical_report)
      SELECT flow_id, settlement_key, ?, report_text, 'pending', created_at, run_token, event_status, historical_report
      FROM flow_settlement_outbox WHERE flow_id = ? AND settlement_key = ? LIMIT 1`).run(sid, flowId, knownKey);
  };
  return {
    event: () => event(read()),
    subscribe: () => retrySettlementWrite(() => write(subscribe)),
  };
}

export function enqueueSettlementOutboxTx(db: Database, input: {
  flowId: string; status: string; settlementKey: string; reportText?: string | null; historicalReport?: string;
  recipientSessionIds?: readonly string[]; waitingGuard?: WaitingGuardPatch; settleWaiters?: boolean; runToken?: string | null; expectedStateVersion?: number; ts: string;
}): void {
  if (!hasTable(db, "flow_runs") || !hasTable(db, "flow_settlement_outbox")) return;
  const row = db.query(`SELECT status, mandate_id, goal, role_chain, snapshot_json, origin_session_id, reviser_session_ids, state_version, settled_event_key
    FROM flow_runs WHERE flow_id = ?`).get(input.flowId) as Record<string, unknown> | null;
  if (!row || (input.expectedStateVersion !== undefined && row.state_version !== input.expectedStateVersion)) return;
  const previous = db.query(`SELECT report_text, event_status, historical_report, run_token FROM flow_settlement_outbox
    WHERE flow_id = ? AND settlement_key = ? ORDER BY rowid LIMIT 1`).get(input.flowId, input.settlementKey) as {
    report_text: string; event_status: string | null; historical_report: string | null; run_token: string | null;
  } | null;
  // A delayed enqueue can add a recipient to the current occurrence, but cannot reinstate a superseded checkpoint.
  if (previous && row.settled_event_key !== input.settlementKey) return;
  const recipients = collectRecipients(row.origin_session_id != null ? String(row.origin_session_id) : null, row.reviser_session_ids != null ? String(row.reviser_session_ids) : null, input.recipientSessionIds);
  if (input.settleWaiters) {
    const waiters = db.query("DELETE FROM flow_settlement_waiters WHERE flow_id = ? AND run_token IS ? RETURNING recipient_session_id")
      .all(input.flowId, input.runToken ?? null) as { recipient_session_id: string }[];
    for (const { recipient_session_id: sid } of waiters) if (!recipients.includes(sid)) recipients.push(sid);
  }
  const report = previous?.report_text ?? (input.reportText?.trim() || synthesizeFallbackReport(db, input.flowId, input.status, row));
  const eventStatus = previous ? previous.event_status : String(row.status);
  const historical = previous ? previous.historical_report : input.historicalReport ?? null;
  const token = previous ? previous.run_token : input.runToken ?? null;
  const primaryOrigin = row.origin_session_id != null ? String(row.origin_session_id) : (recipients[0] ?? "__default__");
  db.query("UPDATE flow_runs SET settled_event_key = ?, settled_report_text = ?, origin_session_id = COALESCE(origin_session_id, ?) WHERE flow_id = ?").run(input.settlementKey, report, primaryOrigin, input.flowId);
  if (input.waitingGuard) applyWaitingGuardTx(db, input.flowId, input.waitingGuard);
  const stmt = db.query(`INSERT OR IGNORE INTO flow_settlement_outbox
    (flow_id, settlement_key, recipient_session_id, report_text, status, created_at, run_token, event_status, historical_report)
    VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)`);
  for (const sid of recipients) stmt.run(input.flowId, input.settlementKey, sid, report, input.ts, token, eventStatus, historical);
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

// A sole default recipient is a fallback. Alongside named recipients it owns a separate copy.
const matchesRecipient = `(? IS NULL OR o.recipient_session_id = ? OR (o.recipient_session_id = '__default__' AND NOT EXISTS (
  SELECT 1 FROM flow_settlement_outbox named WHERE named.flow_id = o.flow_id
    AND named.settlement_key = o.settlement_key AND named.recipient_session_id != '__default__')))`;

// Only the current, addressed waiting settlement can supply instructions to a host turn.
export function readWaitingReport(db: Database | null, flowId: string, key: string, sid: string): string | undefined {
  if (!db || !hasTable(db, "flow_settlement_outbox")) return;
  const row = db.query(`SELECT o.report_text AS report FROM flow_settlement_outbox o JOIN flow_runs f USING(flow_id)
    WHERE o.flow_id = ? AND o.settlement_key = ? AND f.status = 'waiting_input' AND f.settled_event_key = o.settlement_key
      AND ${matchesRecipient} LIMIT 1`).get(flowId, key, sid, sid) as { report: string } | null;
  return row?.report;
}

export function hasUndeliveredOutbox(db: Database, sid?: string | null): boolean {
  if (hasTable(db, "flow_settlement_outbox")) {
    const recipient = sid ? normalizeRecipientSessionId(sid) : null;
    return Boolean(db.query(`SELECT 1 FROM flow_settlement_outbox o WHERE o.status != 'delivered' AND ${matchesRecipient} LIMIT 1`).get(recipient, recipient));
  }
  return hasTable(db, "flow_runs") && hasCol(db, "flow_runs", "settled_event_key") &&
    Boolean(db.query(`SELECT 1 FROM flow_runs WHERE settled_event_key IS NOT NULL AND settled_report_text IS NOT NULL
      AND (delivered_event_key IS NULL OR delivered_event_key != settled_event_key) LIMIT 1`).get());
}

export function claimUndeliveredOutboxTx(db: Database, input: {
  sessionId?: string | null; claimerId: string; pid: number; startToken: string | null; ts: string; staleMs?: number; evidence?: SyncReceiptEvidence;
}): OutboxRecord[] {
  if (!hasTable(db, "flow_settlement_outbox")) return [];
  const normSid = input.sessionId ? normalizeRecipientSessionId(input.sessionId) : null, staleMs = input.staleMs ?? OUTBOX_CLAIM_STALE_MS, nowMs = Date.parse(input.ts) || Date.now();
  const receipts = new Map(input.evidence?.receipts?.map(receipt => [receipt.claimId, receipt]));
  const rows = db.query(`SELECT o.event_status, o.historical_report, o.flow_id, o.settlement_key, o.recipient_session_id, o.report_text, o.status,
      o.claimed_by, o.claimed_pid, o.claimed_start_token, o.claimed_at, o.created_at, f.status AS flow_status
    FROM flow_settlement_outbox o LEFT JOIN flow_runs f ON f.flow_id = o.flow_id
    WHERE o.status IN ('pending', 'claimed') AND ${matchesRecipient} ORDER BY o.created_at ASC, o.rowid ASC`).all(normSid, normSid) as Array<Record<string, unknown>>;
  const claimed: OutboxRecord[] = [];
  const claimStmt = db.query("UPDATE flow_settlement_outbox SET status = 'claimed', claimed_by = ?, claimed_pid = ?, claimed_start_token = ?, claimed_at = ? WHERE flow_id = ? AND settlement_key = ? AND recipient_session_id = ?");
  for (const r of rows) {
    if (String(r.status) === "claimed") {
      const proof = receipts.get(String(r.claimed_by));
      if (proof && proof.flowId === r.flow_id && proof.settlementKey === r.settlement_key && proof.recipientSessionId === r.recipient_session_id) {
        // Ephemeral native results suppress a local repeat but cannot retire durable recovery.
        if (input.evidence?.persistent) confirmOutboxDeliveredTx(db, { items: [proof], claimerId: proof.claimId, ts: input.ts });
        continue;
      }
      const cPid = r.claimed_pid != null ? Number(r.claimed_pid) : null, cTok = r.claimed_start_token != null ? String(r.claimed_start_token) : null, cAt = r.claimed_at ? Date.parse(String(r.claimed_at)) : 0;
      const fresh = Number.isFinite(cAt) && nowMs - cAt < staleMs;
      const owner = String(r.claimed_by);
      const handedMaxMs = Math.max(staleMs * 6, 5 * 60_000);
      const handedToHost = owner.startsWith("presented-sync-")
        || (owner.startsWith("hub-async-") && Number.isFinite(cAt) && nowMs - cAt < handedMaxMs);
      if (fresh && owner === input.claimerId) continue;
      if ((fresh || handedToHost) && cPid != null && isProcessAliveWithToken(cPid, cTok)) continue;
    }
    const flowId = String(r.flow_id), settlementKey = String(r.settlement_key), recipientSessionId = String(r.recipient_session_id);
    claimStmt.run(input.claimerId, input.pid, input.startToken ?? null, input.ts, flowId, settlementKey, recipientSessionId);
    claimed.push({ flowId, settlementKey, recipientSessionId, report: String(r.report_text), status: "claimed", createdAt: String(r.created_at),
      eventStatus: r.event_status == null ? null : String(r.event_status), historicalReport: r.historical_report == null ? null : String(r.historical_report),
      ...(r.flow_status != null ? { flowStatus: String(r.flow_status) } : {}),
    });
  }
  return claimed;
}

export function confirmOutboxDeliveredTx(db: Database, input: {
  items: ReadonlyArray<{ flowId: string; settlementKey: string; recipientSessionId?: string | null }>;
  claimerId?: string; ts: string; waitingGuard?: WaitingGuardPatch; exactRecipient?: boolean;
}): number {
  if (!hasTable(db, "flow_settlement_outbox") || input.items.length === 0) return 0;
  let updated = 0;
  const touchedFlows = new Set<string>();
  for (const it of input.items) {
    const recSid = it.recipientSessionId ? normalizeRecipientSessionId(it.recipientSessionId) : null;
    const before = updated;
    if (input.claimerId && recSid) {
      updated += db.query("UPDATE flow_settlement_outbox SET status = 'delivered', delivered_at = ? WHERE flow_id = ? AND settlement_key = ? AND recipient_session_id = ? AND claimed_by = ? AND status = 'claimed'").run(input.ts, it.flowId, it.settlementKey, recSid, input.claimerId).changes;
    } else if (recSid) {
      updated += db.query(`UPDATE flow_settlement_outbox SET status = 'delivered', delivered_at = ?
        WHERE flow_id = ? AND settlement_key = ? AND (recipient_session_id = ? OR (? = 0 AND recipient_session_id = '__default__'))`)
        .run(input.ts, it.flowId, it.settlementKey, recSid, input.exactRecipient ? 1 : 0).changes;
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
  const normSid = sessionId ? normalizeRecipientSessionId(sessionId) : null;
  const rows = db.query(`SELECT o.flow_id, o.settlement_key, o.recipient_session_id, o.report_text, o.status, o.created_at, f.status AS flow_status
    FROM flow_settlement_outbox o LEFT JOIN flow_runs f ON f.flow_id = o.flow_id
    WHERE o.status != 'delivered' AND ${matchesRecipient} ORDER BY o.created_at ASC, o.rowid ASC`).all(normSid, normSid) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    flowId: String(r.flow_id), settlementKey: String(r.settlement_key), recipientSessionId: String(r.recipient_session_id),
    report: String(r.report_text), status: String(r.status) as OutboxRecord["status"], createdAt: String(r.created_at),
    ...(r.flow_status != null ? { flowStatus: String(r.flow_status) } : {}),
  }));
}

export function commitWaitingResumeReplyTx(db: Database, input: {
  expectedVersion?: number;
  flowId: string; steer?: Parameters<typeof runAppendFlowSteerTx>[2];
  consumedTurnKey?: string | null; ts: string;
}): { steer?: FlowUserSteer } {
  assertStoredFlowVersion(db, input.flowId, input.expectedVersion);
  const savedSteer = input.steer ? runAppendFlowSteerTx(db, input.flowId, input.steer, input.ts, { resumeReply: true }) : undefined;
  if (input.consumedTurnKey !== undefined && hasCol(db, "flow_runs", "waiting_consumed_turn_key")) {
    db.query("UPDATE flow_runs SET waiting_consumed_turn_key = COALESCE(?, waiting_consumed_turn_key), cancelled_from_status = NULL, updated_at = ? WHERE flow_id = ?")
      .run(input.consumedTurnKey ?? null, input.ts, input.flowId);
  }
  return { ...(savedSteer ? { steer: savedSteer } : {}) };
}
