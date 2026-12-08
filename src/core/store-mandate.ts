import { assertPublicationIdle } from "./store-publication.ts";
import { Database } from "bun:sqlite";
import type {
  CheckAssertionSpec, EvidenceContractSpec, ExpectedCoverageSpec, FlowUserSteer, Mandate, MandateRevisionRecord,
  MandateStageDraft, MandateStatus, PendingFlowUserInput, PendingInputClassification, PendingInputStatus,
  StageDraftEntry, StageDraftHistoryEntry,
} from "./types.ts";
import {
  checkSteerWaitingVersion, WaitingFlowSteerError, CURRENT_SCHEMA_VERSION, hasCol, hasTable, type MandateRow,
  parseSnapshotObjectOrThrow, runAppendFlowSteerTx, safeParseArray, safeParseObject, toMandate,
} from "./store-schema.ts";

export const MANDATE_REVISION_SCHEMA_TABLES = [
  "CREATE TABLE IF NOT EXISTS mandate_revisions (seq INTEGER PRIMARY KEY AUTOINCREMENT, mandate_id TEXT NOT NULL REFERENCES mandates(id) ON DELETE CASCADE, rev INTEGER NOT NULL, request_id TEXT, base_rev INTEGER, source_session_id TEXT, source_message_id TEXT, changed_fields TEXT NOT NULL, snapshot_json TEXT NOT NULL, created_at TEXT NOT NULL);",
  "CREATE TABLE IF NOT EXISTS flow_pending_inputs (input_id TEXT PRIMARY KEY, flow_id TEXT NOT NULL REFERENCES flow_runs(flow_id) ON DELETE CASCADE, session_id TEXT NOT NULL, text TEXT NOT NULL, classification TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, resolved_at TEXT);",
].join("\n");
export const MANDATE_REVISION_SCHEMA_INDEXES = [
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_mandate_revisions_req ON mandate_revisions(mandate_id, request_id) WHERE request_id IS NOT NULL;",
  "CREATE INDEX IF NOT EXISTS idx_mandate_revisions_mandate_rev ON mandate_revisions(mandate_id, rev ASC);",
  "CREATE INDEX IF NOT EXISTS idx_flow_pending_inputs_flow ON flow_pending_inputs(flow_id, status, created_at ASC);",
].join("\n");

export class MandateBindingError extends Error {
  constructor(message: string) { super(message); this.name = "MandateBindingError"; }
}
export class MandateRevisionConflictError extends Error {
  readonly mandateId: string; readonly baseRev: number; readonly currentRev: number;
  readonly conflictingFields: string[]; readonly currentMandate: Mandate;
  constructor(input: { mandateId: string; baseRev: number; currentRev: number; conflictingFields: string[]; currentMandate: Mandate }) {
    super(`Mandate "${input.mandateId}" revision conflict: baseRev=${input.baseRev} is stale (currentRev=${input.currentRev}) on field(s) [${input.conflictingFields.join(", ")}].`);
    this.name = "MandateRevisionConflictError"; this.mandateId = input.mandateId; this.baseRev = input.baseRev;
    this.currentRev = input.currentRev; this.conflictingFields = input.conflictingFields; this.currentMandate = input.currentMandate;
  }
}
export interface UpsertMandateInput {
  id?: string; goal: string; userPrompt?: string; constraints?: string[]; acceptance?: string[];
  expectedCoverage?: ExpectedCoverageSpec[]; evidenceContracts?: EvidenceContractSpec[]; checkAssertions?: CheckAssertionSpec[];
  status?: MandateStatus; sessionId?: string | null; flowId?: string | null;
}
export interface ReviseMandateInput {
  expectedWaitingVersion?: number | null;
  flowId?: string | null; mandateId?: string | null; sessionId?: string | null;
  goal?: string; userPrompt?: string; constraints?: string[]; nonGoals?: string[]; acceptance?: string[];
  expectedCoverage?: ExpectedCoverageSpec[]; evidenceContracts?: EvidenceContractSpec[]; checkAssertions?: CheckAssertionSpec[];
  status?: MandateStatus; requestId?: string | null; baseRev?: number | null;
  sourceSessionId?: string | null; sourceMessageId?: string | null;
  steer?: { steerId?: string; text: string; targetRole?: string | null; source?: "user" | "coordinator"; evidenceRef?: string } | null;
  resolvePendingInputId?: string | null; resolutionKind?: "supplement" | "revision"; allowCreate?: boolean;
}
export interface SaveMandateStageDraftInput {
  mandateId: string; baseRev: number; authorRole: string; nodeId?: string;
  acceptance?: string[]; constraints?: string[]; reason?: string; expectedDraftRev?: number;
}
export interface ReviseMandateResult {
  mandate: Mandate; changed: boolean; changedFields: string[];
  deduped: boolean; appliedRev: number; currentRev: number; superseded: boolean;
  syncedFlowId?: string; steer?: FlowUserSteer;
}
export interface ResolvedMandateBinding { flowId: string | null; mandate: Mandate | null; flowExists: boolean; }
const SCOPE_FIELDS = ["goal", "constraints", "acceptance", "expectedCoverage", "evidenceContracts", "checkAssertions"] as const;

export function needsSchemaMigration(db: Database): boolean {
  try {
    if (!hasTable(db, "flow_runs")) return false;
    const verRow = db.query("PRAGMA user_version").get() as { user_version?: number } | null;
    if ((verRow?.user_version ?? 0) < CURRENT_SCHEMA_VERSION) return true;
    if (!hasCol(db, "flow_steers", "reply_to")) return true;
    if (!hasCol(db, "flow_settlement_outbox", "event_status") || !hasCol(db, "flow_settlement_outbox", "historical_report")) return true;
    if (!hasTable(db, "flow_workspace_baselines") || !hasTable(db, "flow_settlement_waiters") || !hasCol(db, "flow_settlement_outbox", "run_token")) return true;
    if (!hasTable(db, "flow_settlements") || !hasCol(db, "jobs", "execution_tree_fingerprint") || !hasCol(db, "jobs", "terminal_tree_fingerprint")) return true;
    if (!hasTable(db, "flow_board_events") || !hasTable(db, "mandate_revisions") || !hasTable(db, "flow_pending_inputs") || !hasTable(db, "flow_settlement_outbox") || !hasTable(db, "transcript_files")) return true;
    if (!hasCol(db, "flow_runs", "has_pending_verification") || !hasCol(db, "flow_runs", "settled_event_key") || !hasCol(db, "flow_runs", "reviser_session_ids") || !hasCol(db, "flow_runs", "cancelled_from_status")) return true;
    if (hasTable(db, "mandates") && (!hasCol(db, "mandates", "expected_coverage") || !hasCol(db, "mandates", "evidence_contracts") || !hasCol(db, "mandates", "check_assertions") || !hasCol(db, "mandates", "stage_draft") || !hasCol(db, "mandates", "user_prompt"))) return true;
    if (hasTable(db, "handoffs") && (!hasCol(db, "handoffs", "stage_id") || !hasCol(db, "handoffs", "is_consultation_request") || !hasCol(db, "handoffs", "winner_node_id"))) return true;
    if ((hasTable(db, "epistemic_items") && !hasCol(db, "epistemic_items", "mandate_rev")) || (hasTable(db, "jobs") && !hasCol(db, "jobs", "mandate_rev")) || (hasTable(db, "handoffs") && (!hasCol(db, "handoffs", "node_id") || !hasCol(db, "handoffs", "transcript_path"))) || (hasTable(db, "flow_steers") && !hasCol(db, "flow_steers", "source")) || (hasTable(db, "project_leases") && !hasCol(db, "project_leases", "expires_at"))) return true;
    return false;
  } catch { return true; }
}

export function resolveMandateFlowBindingQuery(
  db: Database, ref: { flowId?: string | null; mandateId?: string | null; sessionId?: string | null; allowSessionFallback?: boolean },
): ResolvedMandateBinding {
  const reqFlowId = ref.flowId?.trim() || null, reqMandateId = ref.mandateId?.trim() || null;
  const flowRow = reqFlowId && hasTable(db, "flow_runs") ? (db.query("SELECT flow_id, mandate_id FROM flow_runs WHERE flow_id = ?").get(reqFlowId) as { flow_id: string; mandate_id: string } | null) : null;
  if (reqFlowId && !flowRow) throw new MandateBindingError(`Unknown flowId "${reqFlowId}".`);
  const mandateRow = reqMandateId && hasTable(db, "mandates") ? (db.query("SELECT * FROM mandates WHERE id = ?").get(reqMandateId) as MandateRow | null) : null;
  if (reqMandateId && !mandateRow) throw new MandateBindingError(`Unknown mandateId "${reqMandateId}".`);
  if (flowRow && mandateRow) {
    if (flowRow.mandate_id !== mandateRow.id || (mandateRow.flow_id && mandateRow.flow_id !== flowRow.flow_id)) throw new MandateBindingError(`Mismatched flowId "${flowRow.flow_id}" and mandateId "${mandateRow.id}" (flow belongs to mandate "${flowRow.mandate_id}").`);
    return { flowId: flowRow.flow_id, mandate: toMandate(mandateRow), flowExists: true };
  }
  if (flowRow) {
    const linked = hasTable(db, "mandates") ? (db.query("SELECT * FROM mandates WHERE id = ?").get(flowRow.mandate_id) as MandateRow | null) : null;
    if (!linked) throw new MandateBindingError(`Flow "${flowRow.flow_id}" references missing mandate "${flowRow.mandate_id}".`);
    return { flowId: flowRow.flow_id, mandate: toMandate(linked), flowExists: true };
  }
  if (mandateRow) {
    const m = toMandate(mandateRow);
    const linkedFlow = m.flowId && hasTable(db, "flow_runs") ? (db.query("SELECT flow_id FROM flow_runs WHERE flow_id = ?").get(m.flowId) as { flow_id: string } | null)
      : hasTable(db, "flow_runs") ? (db.query("SELECT flow_id FROM flow_runs WHERE mandate_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1").get(m.id) as { flow_id: string } | null) : null;
    return { flowId: linkedFlow?.flow_id ?? null, mandate: m, flowExists: Boolean(linkedFlow) };
  }
  if (ref.allowSessionFallback === false || !hasTable(db, "mandates")) return { flowId: null, mandate: null, flowExists: false };
  const sid = ref.sessionId?.trim() || null, scopedCols = hasCol(db, "mandates", "session_id") && hasCol(db, "mandates", "flow_id");
  const row = sid && scopedCols
    ? (db.query("SELECT * FROM mandates WHERE status = 'active' AND flow_id IS NULL AND (session_id = ? OR session_id IS NULL) ORDER BY CASE WHEN session_id = ? THEN 0 ELSE 1 END, updated_at DESC, rowid DESC LIMIT 1").get(sid, sid) as MandateRow | null)
    : scopedCols ? (db.query("SELECT * FROM mandates WHERE status = 'active' AND flow_id IS NULL ORDER BY updated_at DESC, rowid DESC LIMIT 1").get() as MandateRow | null)
    : (db.query("SELECT * FROM mandates WHERE status = 'active' ORDER BY updated_at DESC, rowid DESC LIMIT 1").get() as MandateRow | null);
  return { flowId: null, mandate: row ? toMandate(row) : null, flowExists: false };
}

function insertRevisionRecordTx(db: Database, input: { mandate: Mandate; requestId?: string | null; baseRev?: number | null; sourceSessionId?: string | null; sourceMessageId?: string | null; changedFields: readonly string[]; ts: string }): void {
  if (!hasTable(db, "mandate_revisions")) return;
  db.query("INSERT INTO mandate_revisions (mandate_id, rev, request_id, base_rev, source_session_id, source_message_id, changed_fields, snapshot_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(input.mandate.id, input.mandate.rev, input.requestId ?? null, input.baseRev ?? null, input.sourceSessionId ?? null, input.sourceMessageId ?? null, JSON.stringify(input.changedFields), JSON.stringify(input.mandate), input.ts);
}

function syncFlowRunInTx(db: Database, flowId: string, nextGoal: string, reviserSessionId: string | null | undefined, ts: string): boolean {
  if (!hasTable(db, "flow_runs")) return false;
  const row = db.query("SELECT * FROM flow_runs WHERE flow_id = ?").get(flowId) as Record<string, unknown> | null;
  if (!row) return false;
  const snapObj = parseSnapshotObjectOrThrow(String(row.snapshot_json ?? "{}"), "mandate sync");
  const nextSnap = JSON.stringify({ ...snapObj, goal: nextGoal });
  let nextSpecJson: string | null = row.graph_spec_json != null ? String(row.graph_spec_json) : null;
  if (nextSpecJson && nextSpecJson.trim()) {
    const parsedSpec = safeParseObject<Record<string, unknown>>(nextSpecJson);
    if (!parsedSpec) throw new Error(`Corrupt flow graph_spec_json for "${flowId}" during mandate sync.`);
    nextSpecJson = JSON.stringify({ ...parsedSpec, goal: nextGoal });
  }
  let nextMachineJson: string | null = row.machine_state_json != null ? String(row.machine_state_json) : null;
  if (nextMachineJson && nextMachineJson.trim()) {
    const parsedMachine = safeParseObject<Record<string, unknown>>(nextMachineJson);
    if (!parsedMachine) throw new Error(`Corrupt flow machine_state_json for "${flowId}" during mandate sync.`);
    const spec = parsedMachine.spec && typeof parsedMachine.spec === "object" ? (parsedMachine.spec as Record<string, unknown>) : null;
    if (spec) nextMachineJson = JSON.stringify({ ...parsedMachine, spec: { ...spec, goal: nextGoal } });
  }
  const existingRevisers = row.reviser_session_ids != null ? safeParseArray<string>(String(row.reviser_session_ids)) : [];
  const nextRevisers = reviserSessionId?.trim() && !existingRevisers.includes(reviserSessionId.trim())
    ? [...existingRevisers, reviserSessionId.trim()]
    : existingRevisers;
  const revisersJson = nextRevisers.length > 0 ? JSON.stringify(nextRevisers) : (row.reviser_session_ids != null ? String(row.reviser_session_ids) : null);
  db.query("UPDATE flow_runs SET goal = ?, snapshot_json = ?, graph_spec_json = ?, machine_state_json = ?, reviser_session_ids = ?, updated_at = ? WHERE flow_id = ?")
    .run(nextGoal, nextSnap, nextSpecJson, nextMachineJson, revisersJson, ts, flowId);
  return true;
}

export function runUpsertMandateTx(db: Database, input: UpsertMandateInput, ts: string, newId: () => string): Mandate {
  const existingRow = input.id ? (db.query("SELECT * FROM mandates WHERE id = ?").get(input.id) as MandateRow | null) : null;
  assertPublicationIdle(db, { flowId: input.flowId ?? existingRow?.flow_id, mandateId: input.id });
  if (!existingRow) {
    const id = input.id ?? newId(), status = input.status ?? "active", sessionId = input.sessionId ?? null, flowId = input.flowId ?? null;
    if (status === "active") {
      if (flowId) db.query("UPDATE mandates SET status = 'archived', updated_at = ? WHERE status = 'active' AND flow_id = ?").run(ts, flowId);
      else if (sessionId) db.query("UPDATE mandates SET status = 'archived', updated_at = ? WHERE status = 'active' AND flow_id IS NULL AND (session_id IS NULL OR session_id = ?)").run(ts, sessionId);
      else db.query("UPDATE mandates SET status = 'archived', updated_at = ? WHERE status = 'active' AND flow_id IS NULL").run(ts);
    }
    const covJson = input.expectedCoverage !== undefined ? JSON.stringify(input.expectedCoverage) : null;
    const conJson = input.evidenceContracts !== undefined ? JSON.stringify(input.evidenceContracts) : null;
    const asrtJson = input.checkAssertions !== undefined ? JSON.stringify(input.checkAssertions) : null;
    const userPrompt = input.userPrompt?.trim() || null;
    db.query("INSERT INTO mandates (id, rev, goal, user_prompt, constraints, acceptance, expected_coverage, evidence_contracts, check_assertions, status, session_id, flow_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, 1, input.goal, userPrompt, JSON.stringify(input.constraints ?? []), JSON.stringify(input.acceptance ?? []), covJson, conJson, asrtJson, status, sessionId, flowId, ts, ts);
    const created = toMandate(db.query("SELECT * FROM mandates WHERE id = ?").get(id) as MandateRow);
    insertRevisionRecordTx(db, { mandate: created, sourceSessionId: sessionId, changedFields: [...SCOPE_FIELDS], ts });
    return created;
  }
  const existing = toMandate(existingRow);
  const constraints = input.constraints !== undefined ? input.constraints : existing.constraints;
  const acceptance = input.acceptance !== undefined ? input.acceptance : existing.acceptance;
  const expectedCoverage = input.expectedCoverage !== undefined ? input.expectedCoverage : existing.expectedCoverage;
  const evidenceContracts = input.evidenceContracts !== undefined ? input.evidenceContracts : existing.evidenceContracts;
  const checkAssertions = input.checkAssertions !== undefined ? input.checkAssertions : existing.checkAssertions;
  const userPrompt = input.userPrompt !== undefined ? (input.userPrompt.trim() || null) : (existingRow.user_prompt ?? null);
  const status = input.status ?? existing.status;
  const sessionId = input.sessionId === undefined ? (existingRow.session_id ?? null) : input.sessionId;
  const flowId = input.flowId === undefined ? (existingRow.flow_id ?? null) : input.flowId;
  const changedFields: string[] = [];
  if (input.goal !== existing.goal) changedFields.push("goal");
  if (JSON.stringify(constraints) !== JSON.stringify(existing.constraints)) changedFields.push("constraints");
  if (JSON.stringify(acceptance) !== JSON.stringify(existing.acceptance)) changedFields.push("acceptance");
  if (JSON.stringify(expectedCoverage ?? null) !== JSON.stringify(existing.expectedCoverage ?? null)) changedFields.push("expectedCoverage");
  if (JSON.stringify(evidenceContracts ?? null) !== JSON.stringify(existing.evidenceContracts ?? null)) changedFields.push("evidenceContracts");
  if (JSON.stringify(checkAssertions ?? null) !== JSON.stringify(existing.checkAssertions ?? null)) changedFields.push("checkAssertions");
  const rev = changedFields.length > 0 ? existing.rev + 1 : existing.rev;
  db.query("UPDATE mandates SET rev = ?, goal = ?, user_prompt = ?, constraints = ?, acceptance = ?, expected_coverage = ?, evidence_contracts = ?, check_assertions = ?, status = ?, session_id = ?, flow_id = ?, updated_at = ? WHERE id = ?")
    .run(rev, input.goal, userPrompt, JSON.stringify(constraints), JSON.stringify(acceptance), expectedCoverage !== undefined ? JSON.stringify(expectedCoverage) : null, evidenceContracts !== undefined ? JSON.stringify(evidenceContracts) : null, checkAssertions !== undefined ? JSON.stringify(checkAssertions) : null, status, sessionId, flowId, ts, existing.id);
  const updated = toMandate(db.query("SELECT * FROM mandates WHERE id = ?").get(existing.id) as MandateRow);
  if (changedFields.length > 0) insertRevisionRecordTx(db, { mandate: updated, sourceSessionId: sessionId, changedFields, ts });
  return updated;
}

export function runReviseMandateTx(db: Database, input: ReviseMandateInput, ts: string, newId: () => string): ReviseMandateResult {
  const hasExplicitTarget = Boolean(input.flowId?.trim() || input.mandateId?.trim());
  const binding = resolveMandateFlowBindingQuery(db, {
    flowId: input.flowId,
    mandateId: input.mandateId,
    sessionId: input.sessionId,
    allowSessionFallback: !hasExplicitTarget && (!input.allowCreate || input.goal === undefined),
  });
  const targetFlowId = binding.flowId;
  const waitingFlowId = targetFlowId && checkSteerWaitingVersion(db, targetFlowId, input.expectedWaitingVersion) ? targetFlowId : null;
  let existing = binding.mandate;
  assertPublicationIdle(db, { flowId: targetFlowId, mandateId: existing?.id });
  if (!existing) {
    if (!input.allowCreate) throw new MandateBindingError("No target mandate found to revise.");
    if (!input.goal?.trim()) throw new MandateBindingError("Creating a new mandate requires a non-empty goal.");
    const nonGoalConstraints = (input.nonGoals ?? []).map((g) => (g.toLowerCase().startsWith("non-goal") ? g : `Non-goal: ${g}`));
    const mergedConstraints = [...new Set([...(input.constraints ?? []), ...nonGoalConstraints])];
    const created = runUpsertMandateTx(db, {
      goal: input.goal.trim(), constraints: mergedConstraints, acceptance: input.acceptance ?? [],
      ...(input.expectedCoverage !== undefined ? { expectedCoverage: input.expectedCoverage } : {}), ...(input.evidenceContracts !== undefined ? { evidenceContracts: input.evidenceContracts } : {}),
      ...(input.checkAssertions !== undefined ? { checkAssertions: input.checkAssertions } : {}), ...(input.status ? { status: input.status } : {}), ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    }, ts, newId);
    const reqId = input.requestId?.trim() || input.sourceMessageId?.trim() || null;
    if (reqId) db.query("UPDATE mandate_revisions SET request_id = ?, source_message_id = ? WHERE mandate_id = ? AND rev = 1").run(reqId, input.sourceMessageId ?? null, created.id);
    return { mandate: created, changed: true, changedFields: [...SCOPE_FIELDS], deduped: false, appliedRev: created.rev, currentRev: created.rev, superseded: false };
  }

  const reqId = input.requestId?.trim() || input.sourceMessageId?.trim() || null;
  if (reqId && hasTable(db, "mandate_revisions")) {
    const prev = db.query("SELECT rev, changed_fields FROM mandate_revisions WHERE mandate_id = ? AND request_id = ? LIMIT 1").get(existing.id, reqId) as { rev: number; changed_fields: string } | null;
    if (prev) {
      if (waitingFlowId && !safeParseArray<string>(prev.changed_fields).some(f => f !== "status")) throw new WaitingFlowSteerError(waitingFlowId);
      const existingSteer = targetFlowId && input.steer ? runAppendFlowSteerTx(db, targetFlowId, { ...input.steer, steerId: input.steer.steerId ?? `steer-req-${reqId}` }, ts) : undefined;
      return { mandate: existing, changed: false, changedFields: [], deduped: true, appliedRev: prev.rev, currentRev: existing.rev, superseded: existing.rev > prev.rev, ...(targetFlowId ? { syncedFlowId: targetFlowId } : {}), ...(existingSteer ? { steer: existingSteer } : {}) };
    }
  }

  const nextGoal = input.goal !== undefined ? input.goal.trim() : existing.goal;
  if (!nextGoal) throw new MandateBindingError("Mandate goal cannot be empty.");
  let nextConstraints = input.constraints !== undefined ? [...input.constraints] : [...existing.constraints];
  const nextAcceptance = input.acceptance !== undefined ? [...input.acceptance] : [...existing.acceptance];
  if (input.nonGoals !== undefined) {
    if (input.nonGoals.length === 0 && input.constraints === undefined) {
      nextConstraints = nextConstraints.filter((c) => !/^non-goal\s*:/i.test(c.trim()));
    } else if (input.nonGoals.length > 0) {
      const ng = input.nonGoals.map((g) => (g.toLowerCase().startsWith("non-goal") ? g : `Non-goal: ${g}`));
      if (input.constraints === undefined) {
        const stopArgs = new Set(["or", "and", "to", "in", "on", "for", "with", "from", "into", "as", "by", "of", "the", "a", "an", "is", "are", "be", "not"]);
        const negTokens = [...new Set([...input.nonGoals, ...nextAcceptance.filter((a) => /(?:not|no|不要|不得|不把|不作|不再|不产|不交付)/i.test(a))]
          .flatMap((s) => [...s.matchAll(/([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z0-9]{1,6})(?:\s+([A-Za-z0-9_-]+))?/gi)].map((m) => {
            const file = m[1]!.toLowerCase(), arg = m[2]?.toLowerCase();
            return arg && !stopArgs.has(arg) ? `${file} ${arg}` : file;
          })))];
        nextConstraints = nextConstraints.filter((c) => !/^non-goal\s*:/i.test(c.trim()) && (negTokens.length === 0 || /(?:not|no|不要|不得|不把|不作|不再|不产|不交付)/i.test(c) || !negTokens.some((tok) => c.toLowerCase().includes(tok))));
      }
      nextConstraints = [...new Set([...nextConstraints, ...ng])];
    }
  }
  const nextCoverage = input.expectedCoverage !== undefined ? input.expectedCoverage : existing.expectedCoverage;
  const nextContracts = input.evidenceContracts !== undefined ? input.evidenceContracts : existing.evidenceContracts;
  const nextAssertions = input.checkAssertions !== undefined ? input.checkAssertions : existing.checkAssertions;
  const nextStatus = input.status ?? existing.status;

  const changedFields: string[] = [];
  if (nextGoal !== existing.goal) changedFields.push("goal");
  if (JSON.stringify(nextConstraints) !== JSON.stringify(existing.constraints)) changedFields.push("constraints");
  if (JSON.stringify(nextAcceptance) !== JSON.stringify(existing.acceptance)) changedFields.push("acceptance");
  if (JSON.stringify(nextCoverage ?? null) !== JSON.stringify(existing.expectedCoverage ?? null)) changedFields.push("expectedCoverage");
  if (JSON.stringify(nextContracts ?? null) !== JSON.stringify(existing.evidenceContracts ?? null)) changedFields.push("evidenceContracts");
  if (JSON.stringify(nextAssertions ?? null) !== JSON.stringify(existing.checkAssertions ?? null)) changedFields.push("checkAssertions");
  if (nextStatus !== existing.status) changedFields.push("status");

  if (input.baseRev != null && input.baseRev < existing.rev && changedFields.length > 0) {
    const rows = hasTable(db, "mandate_revisions") ? (db.query("SELECT changed_fields FROM mandate_revisions WHERE mandate_id = ? AND rev > ?").all(existing.id, input.baseRev) as Array<{ changed_fields: string }>) : [];
    const intervening = new Set<string>(rows.length > 0 ? rows.flatMap((r) => safeParseArray<string>(r.changed_fields)) : [...SCOPE_FIELDS]);
    const conflicts = changedFields.filter((f) => intervening.has(f));
    if (conflicts.length > 0) throw new MandateRevisionConflictError({ mandateId: existing.id, baseRev: input.baseRev, currentRev: existing.rev, conflictingFields: conflicts, currentMandate: existing });
  }

  const scopeChanged = changedFields.some((f) => f !== "status"), nextRev = scopeChanged ? existing.rev + 1 : existing.rev;
  if (waitingFlowId && !scopeChanged) throw new WaitingFlowSteerError(waitingFlowId);
  if (changedFields.length > 0) {
    const clearDraft = scopeChanged && hasCol(db, "mandates", "stage_draft");
    db.query(`UPDATE mandates SET rev = ?, goal = ?, constraints = ?, acceptance = ?, expected_coverage = ?, evidence_contracts = ?, check_assertions = ?, ${clearDraft ? "stage_draft = NULL, " : ""}status = ?, updated_at = ? WHERE id = ?`)
      .run(nextRev, nextGoal, JSON.stringify(nextConstraints), JSON.stringify(nextAcceptance), nextCoverage !== undefined ? JSON.stringify(nextCoverage) : null, nextContracts !== undefined ? JSON.stringify(nextContracts) : null, nextAssertions !== undefined ? JSON.stringify(nextAssertions) : null, nextStatus, ts, existing.id);
    existing = toMandate(db.query("SELECT * FROM mandates WHERE id = ?").get(existing.id) as MandateRow);
  }
  if (scopeChanged || reqId) insertRevisionRecordTx(db, { mandate: existing, requestId: reqId, baseRev: input.baseRev ?? null, sourceSessionId: input.sourceSessionId ?? input.sessionId ?? null, sourceMessageId: input.sourceMessageId ?? null, changedFields, ts });

  let syncedFlowId: string | undefined, steer: FlowUserSteer | undefined;
  if (targetFlowId) {
    if (syncFlowRunInTx(db, targetFlowId, existing.goal, input.sourceSessionId ?? input.sessionId ?? null, ts)) syncedFlowId = targetFlowId;
    if (input.steer) steer = runAppendFlowSteerTx(db, targetFlowId, { ...input.steer, ...(reqId && !input.steer.steerId ? { steerId: `steer-req-${reqId}` } : {}) }, ts);
    if ((scopeChanged || steer) && input.resolvePendingInputId !== null && input.steer?.source !== "coordinator") {
      const sessionId = input.sourceSessionId?.trim() || input.sessionId?.trim() || undefined;
      const requested = input.resolvePendingInputId?.trim() || input.sourceMessageId?.trim();
      const candidates = listOpenPendingFlowInputsQuery(db, targetFlowId).filter((p) =>
        (!sessionId || p.sessionId === sessionId) && (!requested || p.inputId === requested));
      const bound = candidates.find((p) => p.inputId === reqId) ?? (candidates.length === 1 && (sessionId || requested) ? candidates[0] : undefined);
      if (bound) resolvePendingFlowInputTx(db, targetFlowId, {
        inputId: bound.inputId, sessionId: bound.sessionId, classification: input.resolutionKind ?? "revision",
      }, ts);
    }
  }
  return { mandate: existing, changed: changedFields.length > 0, changedFields, deduped: false, appliedRev: existing.rev, currentRev: existing.rev, superseded: false, ...(syncedFlowId ? { syncedFlowId } : {}), ...(steer ? { steer } : {}) };
}

export function runSaveMandateStageDraftTx(db: Database, input: SaveMandateStageDraftInput, ts: string): { mandate: Mandate; draft: MandateStageDraft } {
  const row = hasTable(db, "mandates") ? (db.query("SELECT * FROM mandates WHERE id = ?").get(input.mandateId) as MandateRow | null) : null;
  if (!row) throw new MandateBindingError(`Unknown mandateId "${input.mandateId}".`);
  const existing = toMandate(row);
  if (existing.rev !== input.baseRev) throw new MandateRevisionConflictError({ mandateId: existing.id, baseRev: input.baseRev, currentRev: existing.rev, conflictingFields: ["goal", "acceptance", "constraints"], currentMandate: existing });
  const prev = existing.stageDraft?.baseRev === existing.rev ? existing.stageDraft : null;
  if (input.expectedDraftRev !== undefined && (prev?.draftRev ?? 0) !== input.expectedDraftRev) throw new MandateRevisionConflictError({ mandateId: existing.id, baseRev: input.baseRev, currentRev: existing.rev, conflictingFields: ["stageDraft"], currentMandate: existing });
  const entryKey = input.nodeId?.trim() || input.authorRole.trim() || "stage", entries: Record<string, StageDraftEntry> = { ...(prev?.entries ?? {}) };
  const prevEntry = entries[entryKey], reason = input.reason?.trim() || undefined;
  const nextAcc = input.acceptance !== undefined ? [...new Set(input.acceptance)] : [...(prevEntry?.acceptance ?? [])];
  const nextCon = input.constraints !== undefined ? [...new Set(input.constraints)] : [...(prevEntry?.constraints ?? [])];
  const droppedAcceptance = (prevEntry?.acceptance ?? []).filter((a) => !nextAcc.includes(a));
  entries[entryKey] = { acceptance: nextAcc, constraints: nextCon, authorRole: input.authorRole, ...(input.nodeId?.trim() ? { nodeId: input.nodeId.trim() } : {}), ...(reason ? { reason } : {}), updatedAt: ts };
  const nextDraftRev = (prev?.draftRev ?? 0) + 1, allEntries = Object.values(entries);
  const histItem: StageDraftHistoryEntry = { draftRev: nextDraftRev, authorRole: input.authorRole, ...(input.nodeId?.trim() ? { nodeId: input.nodeId.trim() } : {}), acceptance: nextAcc, constraints: nextCon, ...(reason ? { reason } : {}), ...(droppedAcceptance.length > 0 ? { droppedAcceptance } : {}), updatedAt: ts };
  const history = [...(prev?.history ?? []), histItem].slice(-20);
  const draft: MandateStageDraft = { acceptance: [...new Set(allEntries.flatMap((e) => e.acceptance))], constraints: [...new Set(allEntries.flatMap((e) => e.constraints))], authorRole: input.authorRole, baseRev: existing.rev, draftRev: nextDraftRev, ...(reason ? { reason } : {}), updatedAt: ts, entries, history };
  db.query("UPDATE mandates SET stage_draft = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(draft), ts, existing.id);
  return { mandate: toMandate(db.query("SELECT * FROM mandates WHERE id = ?").get(existing.id) as MandateRow), draft };
}

export function listMandateRevisionsQuery(db: Database, mandateId: string): MandateRevisionRecord[] {
  if (!hasTable(db, "mandate_revisions")) return [];
  const rows = db.query("SELECT * FROM mandate_revisions WHERE mandate_id = ? ORDER BY rev ASC, seq ASC").all(mandateId) as Array<Record<string, unknown>>;
  return rows.map((r) => {
    const snap = safeParseObject<Mandate>(String(r.snapshot_json ?? "{}"));
    return {
      mandateId: String(r.mandate_id), rev: Number(r.rev),
      ...(r.request_id != null ? { requestId: String(r.request_id) } : {}), ...(r.base_rev != null ? { baseRev: Number(r.base_rev) } : {}),
      ...(r.source_session_id != null ? { sourceSessionId: String(r.source_session_id) } : {}), ...(r.source_message_id != null ? { sourceMessageId: String(r.source_message_id) } : {}),
      changedFields: safeParseArray<string>(String(r.changed_fields ?? "[]")),
      goal: snap?.goal ?? "", constraints: snap?.constraints ?? [], acceptance: snap?.acceptance ?? [],
      ...(snap?.userPrompt ? { userPrompt: snap.userPrompt } : {}),
      ...(snap?.expectedCoverage !== undefined ? { expectedCoverage: snap.expectedCoverage } : {}),
      ...(snap?.evidenceContracts !== undefined ? { evidenceContracts: snap.evidenceContracts } : {}), createdAt: String(r.created_at),
    };
  });
}
export function recordPendingFlowInputTx(db: Database, input: { inputId: string; flowId: string; sessionId: string; text: string; classification?: PendingInputClassification }, ts: string): PendingFlowUserInput | null {
  if (!hasTable(db, "flow_pending_inputs") || !hasTable(db, "flow_runs") || !db.query("SELECT 1 FROM flow_runs WHERE flow_id = ? LIMIT 1").get(input.flowId)) return null;
  db.query(`INSERT OR IGNORE INTO flow_pending_inputs (input_id, flow_id, session_id, text, classification, status, created_at, resolved_at)
    VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL)`).run(input.inputId, input.flowId, input.sessionId, input.text, input.classification ?? "pending", ts);
  const row = db.query("SELECT * FROM flow_pending_inputs WHERE input_id = ? AND flow_id = ? AND session_id = ?")
    .get(input.inputId, input.flowId, input.sessionId) as Record<string, unknown> | null;
  return row ? toPendingFlowInput(row) : null;
}
export function resolvePendingFlowInputTx(
  db: Database, flowId: string, opts: { inputId?: string; sessionId?: string; classification?: PendingInputClassification; status?: PendingInputStatus }, ts: string,
): number {
  if (!hasTable(db, "flow_pending_inputs")) return 0;
  const status = opts.status ?? "resolved";
  const kind = opts.classification ?? null;
  // A query/revision/supplement cannot consume a classified control request, even if another
  // window reclassifies it between the caller's read and this transactional acknowledgement.
  return db.query(`UPDATE flow_pending_inputs SET status = ?, classification = COALESCE(?, classification), resolved_at = ?
    WHERE flow_id = ? AND status = 'pending'
      AND (? IS NULL OR input_id = ?) AND (? IS NULL OR session_id = ?)
      AND (? = 'dismissed' OR classification NOT IN ('pause', 'cancel') OR classification = ?)
      AND (? IS NOT 'query' OR classification IN ('pending', 'query'))`)
    .run(status, kind, status === "pending" ? null : ts, flowId,
      opts.inputId ?? null, opts.inputId ?? null, opts.sessionId ?? null, opts.sessionId ?? null, status, kind, kind).changes;
}
export function listOpenPendingFlowInputsQuery(db: Database, flowId: string, maxAgeMs?: number): PendingFlowUserInput[] {
  if (!hasTable(db, "flow_pending_inputs")) return [];
  const rows = typeof maxAgeMs === "number" && Number.isFinite(maxAgeMs)
    ? (db.query("SELECT * FROM flow_pending_inputs WHERE flow_id = ? AND status = 'pending' AND created_at >= ? ORDER BY created_at ASC, rowid ASC").all(flowId, new Date(Date.now() - maxAgeMs).toISOString()) as Array<Record<string, unknown>>)
    : (db.query("SELECT * FROM flow_pending_inputs WHERE flow_id = ? AND status = 'pending' ORDER BY created_at ASC, rowid ASC").all(flowId) as Array<Record<string, unknown>>);
  return rows.map(toPendingFlowInput);
}
const toPendingFlowInput = (r: Record<string, unknown>): PendingFlowUserInput => ({
  inputId: String(r.input_id), flowId: String(r.flow_id), sessionId: String(r.session_id), text: String(r.text),
  classification: String(r.classification) as PendingInputClassification, status: String(r.status) as PendingInputStatus,
  createdAt: String(r.created_at), ...(r.resolved_at != null ? { resolvedAt: String(r.resolved_at) } : {}),
});
