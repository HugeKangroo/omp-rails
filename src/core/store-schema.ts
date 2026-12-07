import { SETTLEMENT_SCHEMA } from "./store-settlements.ts";
import { blockedOrigin, canDiscard } from "./flow-recovery.ts";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { recordDiagnostic } from "./diagnostics.ts";
import type {
  ArtifactDigestKind, ArtifactRecord, BackgroundJob, CheckAssertionSpec, ConsultationRecord, EpistemicItem, EpistemicKind, EpistemicStatus,
  EvidenceContractSpec, ExpectedCoverageSpec, ExternalSourceRecord, FlowLeaseMode, FlowMachineState, FlowStageTrace, FlowUserSteer,
  HandoffEnvelope, JobStatus, Mandate, MandateStageDraft, MandateStatus, PersistedFlowCheckpoint, RoomEntry, VerificationEvidenceRecord,
} from "./types.ts";

export const CURRENT_SCHEMA_VERSION = 39;
export const DEFAULT_LEASE_TTL_MS = 20_000;
export const DEFAULT_LEASE_HEARTBEAT_MS = 5_000;
export const MAX_ARCHIVED_FLOW_RUNS = 50;
export const STEERABLE_FLOW_STATUSES: ReadonlySet<string> = new Set(["running", "waiting_input", "interrupted", "failed"]);
const DIRECTED_STEER_RE = /^(?:\[@([a-zA-Z0-9][a-zA-Z0-9_-]*)\]|@([a-zA-Z0-9][a-zA-Z0-9_-]*))\s+([\s\S]+)$/;

export interface MandateScope { sessionId?: string | null; flowId?: string | null }
export interface SettlementOutboxSeed {
  settlementKey?: string; reportText?: string; historicalReport?: string; recipientSessionIds?: readonly string[];
  waitingQuestionKey?: string | null; waitingUserMsgCount?: number | null; waitingLastUserTurnKey?: string | null;
  preserveExistingWaitingGuard?: boolean;
}
export interface SaveFlowCheckpointOptions {
  nonBlocking?: boolean;
  expectedLeaseToken?: string | null; expectedStateVersion?: number; settlementOutbox?: SettlementOutboxSeed;
}
export interface ProjectFlowLease {
  flowId: string; ownerPid: number; ownerStartToken: string | null; leaseToken: string | null;
  acquiredAt: string; heartbeatAt?: string | null; expiresAt?: string | null;
}

export class SchemaVersionTooNewError extends Error {
  readonly dbVersion: number;
  readonly supportedVersion: number;
  constructor(dbPath: string, dbVersion: number, supportedVersion = CURRENT_SCHEMA_VERSION) {
    super(`Database "${dbPath}" has schema user_version=${dbVersion}, which is newer than supported version ${supportedVersion}. Upgrade omp-enhance instead of downgrading.`);
    this.name = "SchemaVersionTooNewError";
    this.dbVersion = dbVersion;
    this.supportedVersion = supportedVersion;
  }
}

export class ProjectBusyError extends Error {
  readonly cwd: string; readonly activeFlowId: string; readonly ownerPid: number;
  constructor(input: { cwd: string; activeFlowId: string; ownerPid: number; message?: string }) {
    super(input.message ?? `项目 ${input.cwd} 当前已有运行中任务 (${input.activeFlowId}, PID ${input.ownerPid}) 占用执行权；请等待其释放或先中止该任务。`);
    this.name = "ProjectBusyError"; this.cwd = input.cwd; this.activeFlowId = input.activeFlowId; this.ownerPid = input.ownerPid;
  }
}

export class LeaseLostError extends Error {
  readonly flowId: string; readonly expectedLeaseToken: string | null; readonly actualLeaseToken: string | null; readonly actualOwnerPid: number | null;
  constructor(input: { flowId: string; expectedLeaseToken: string | null; actualLeaseToken: string | null; actualOwnerPid: number | null; message?: string }) {
    super(input.message ?? `Flow "${input.flowId}" lost execution lease (expected=${input.expectedLeaseToken ?? "none"}, actual=${input.actualLeaseToken ?? "none"}, ownerPid=${input.actualOwnerPid ?? "none"}).`);
    this.name = "LeaseLostError"; this.flowId = input.flowId;
    this.expectedLeaseToken = input.expectedLeaseToken; this.actualLeaseToken = input.actualLeaseToken; this.actualOwnerPid = input.actualOwnerPid;
  }
}

export function safeParseArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try { const p: unknown = JSON.parse(raw); return Array.isArray(p) ? (p as T[]) : []; } catch { return []; }
}

export function safeParseObject<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try { const p: unknown = JSON.parse(raw); return p && typeof p === "object" && !Array.isArray(p) ? (p as T) : null; } catch { return null; }
}

const pidStartTokenCache = new Map<number, { token: string; expiresAt: number }>();
const PID_TOKEN_CACHE_TTL_MS = 2_000;

export function captureProcessStartToken(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const now = Date.now();
  const cached = pidStartTokenCache.get(pid);
  if (cached && cached.expiresAt > now) return cached.token;
  const procStatPath = `/proc/${pid}/stat`;
  if (existsSync(procStatPath)) {
    try {
      const stat = readFileSync(procStatPath, "utf8"), closeParen = stat.lastIndexOf(")");
      const f = closeParen > 0 ? stat.slice(closeParen + 2).trim().split(/\s+/) : [];
      if (f[19]) {
        const tok = `proc:${f[19]}`;
        pidStartTokenCache.set(pid, { token: tok, expiresAt: now + PID_TOKEN_CACHE_TTL_MS });
        return tok;
      }
    } catch { return null; }
  }
  try {
    const res = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", timeout: 1_500 });
    const raw = res.status === 0 ? res.stdout.trim() : "";
    if (!raw) return null;
    const tok = `ps:${raw}`;
    pidStartTokenCache.set(pid, { token: tok, expiresAt: now + PID_TOKEN_CACHE_TTL_MS });
    return tok;
  } catch { return null; }
}

export function isProcessAliveWithToken(pid: number, expectedToken?: string | null): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") {
      pidStartTokenCache.delete(pid);
      return false;
    }
    if (!expectedToken) return true;
    const tok = captureProcessStartToken(pid);
    // Fail-safe: if kill(pid, 0) returned EPERM (process definitely exists) and `ps` timed out/failed (null), treat as alive rather than stealing an active lease.
    return tok === null ? true : tok === expectedToken;
  }
  if (!expectedToken) return true;
  const tok = captureProcessStartToken(pid);
  // Fail-safe: process exists right now; only declare dead if we obtained a distinct start token (PID reuse).
  return tok === null ? true : tok === expectedToken;
}

export const SCHEMA_TABLES = [
  "CREATE TABLE IF NOT EXISTS mandates (id TEXT PRIMARY KEY, rev INTEGER NOT NULL, goal TEXT NOT NULL, user_prompt TEXT, constraints TEXT NOT NULL, acceptance TEXT NOT NULL, status TEXT NOT NULL, session_id TEXT, flow_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);",
  "CREATE TABLE IF NOT EXISTS epistemic_items (id TEXT PRIMARY KEY, mandate_id TEXT NOT NULL REFERENCES mandates(id) ON DELETE CASCADE, mandate_rev INTEGER, kind TEXT NOT NULL CHECK (kind IN ('fact', 'hypothesis', 'inquiry', 'decision')), statement TEXT NOT NULL, evidence_ref TEXT, verification_plan TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, CHECK (kind != 'fact' OR (evidence_ref IS NOT NULL AND length(trim(evidence_ref)) > 0)));",
  "CREATE TABLE IF NOT EXISTS artifacts (artifact_id INTEGER PRIMARY KEY AUTOINCREMENT, mandate_id TEXT NOT NULL REFERENCES mandates(id) ON DELETE CASCADE, path TEXT NOT NULL, sha256 TEXT NOT NULL, byte_size INTEGER NOT NULL, role TEXT NOT NULL, digest_kind TEXT, created_at TEXT NOT NULL, UNIQUE (mandate_id, path, sha256));",
  [
    "CREATE TABLE IF NOT EXISTS handoffs (",
    "id TEXT PRIMARY KEY, mandate_id TEXT NOT NULL REFERENCES mandates(id) ON DELETE CASCADE,",
    "mandate_rev INTEGER NOT NULL, parent_handoff_id TEXT, from_role TEXT NOT NULL, node_id TEXT,",
    "to_target TEXT NOT NULL, verdict TEXT NOT NULL, summary TEXT NOT NULL, artifacts TEXT NOT NULL,",
    "deleted_files TEXT, verified_facts TEXT NOT NULL, external_sources TEXT, verification_evidence TEXT,",
    "verification_scope TEXT, rework_category TEXT, consultations TEXT, open_risks TEXT NOT NULL,",
    "stage_id TEXT, is_consultation_request INTEGER, winner_node_id TEXT,",
    "questions_for_user TEXT, escalation_target TEXT, feedback_for_upstream TEXT, observed_usage TEXT, transcript_path TEXT,",
    "created_at TEXT NOT NULL);",
  ].join(" "),
  "CREATE TABLE IF NOT EXISTS jobs (job_id TEXT PRIMARY KEY, mandate_id TEXT REFERENCES mandates(id) ON DELETE SET NULL, mandate_rev INTEGER, hypothesis_id TEXT, idempotency_key TEXT, command TEXT NOT NULL, cwd TEXT NOT NULL, pid INTEGER NOT NULL, pgid INTEGER NOT NULL, owner_pid INTEGER, process_start_token TEXT, log_path TEXT NOT NULL, exit_file_path TEXT NOT NULL, status TEXT NOT NULL, exit_code INTEGER, started_at TEXT NOT NULL, ended_at TEXT);",
  "CREATE TABLE IF NOT EXISTS flow_runs (flow_id TEXT PRIMARY KEY, mandate_id TEXT NOT NULL REFERENCES mandates(id) ON DELETE CASCADE, goal TEXT NOT NULL, cwd TEXT, role_chain TEXT NOT NULL, status TEXT NOT NULL, current_index INTEGER NOT NULL, repair_round INTEGER NOT NULL, last_handoff_id TEXT, max_repair_rounds INTEGER NOT NULL, snapshot_json TEXT NOT NULL, owner_pid INTEGER, owner_start_token TEXT, lease_token TEXT, state_version INTEGER NOT NULL DEFAULT 0, next_stage_seq INTEGER, last_rejection_sig TEXT, user_steers TEXT, updated_at TEXT NOT NULL);",
  SETTLEMENT_SCHEMA + ";",
  `CREATE TABLE IF NOT EXISTS flow_workspace_baselines (
    flow_id TEXT PRIMARY KEY, mandate_id TEXT NOT NULL REFERENCES mandates(id) ON DELETE CASCADE,
    checkpoint_id TEXT REFERENCES flow_runs(flow_id) ON DELETE CASCADE, digests TEXT NOT NULL);`,
  "CREATE TABLE IF NOT EXISTS project_leases (lease_key TEXT PRIMARY KEY, flow_id TEXT NOT NULL, owner_pid INTEGER NOT NULL, owner_start_token TEXT, lease_token TEXT, acquired_at TEXT NOT NULL, heartbeat_at TEXT, expires_at TEXT);",
  "CREATE TABLE IF NOT EXISTS flow_steers (seq INTEGER PRIMARY KEY AUTOINCREMENT, steer_id TEXT UNIQUE NOT NULL, flow_id TEXT NOT NULL REFERENCES flow_runs(flow_id) ON DELETE CASCADE, text TEXT NOT NULL, target_role TEXT, source TEXT, evidence_ref TEXT, reply_to TEXT, created_at TEXT NOT NULL, consumed_at TEXT, consumed_by_stage TEXT);",
].join("\n");

export const SCHEMA_INDEXES = [
  "CREATE INDEX IF NOT EXISTS idx_mandates_status_updated ON mandates(status, updated_at DESC);",
  "CREATE INDEX IF NOT EXISTS idx_mandates_session ON mandates(session_id, status, updated_at DESC);",
  "CREATE INDEX IF NOT EXISTS idx_mandates_flow ON mandates(flow_id, status, updated_at DESC);",
  "CREATE INDEX IF NOT EXISTS idx_epistemic_mandate ON epistemic_items(mandate_id, created_at ASC);",
  "CREATE INDEX IF NOT EXISTS idx_artifacts_mandate_path ON artifacts(mandate_id, path ASC);",
  "CREATE INDEX IF NOT EXISTS idx_handoffs_mandate_created ON handoffs(mandate_id, created_at DESC);",
  "CREATE INDEX IF NOT EXISTS idx_jobs_status_started ON jobs(status, started_at DESC);",
  "CREATE INDEX IF NOT EXISTS idx_jobs_idempotency ON jobs(idempotency_key, started_at DESC);",
  "CREATE INDEX IF NOT EXISTS idx_flow_runs_updated ON flow_runs(updated_at DESC);",
  "CREATE INDEX IF NOT EXISTS idx_flow_steers_flow_seq ON flow_steers(flow_id, seq ASC);",
].join("\n");

export const MIGRATIONS: ReadonlyArray<[table: string, column: string, ddl: string]> = [
  ["mandates", "session_id", "TEXT"], ["mandates", "flow_id", "TEXT"], ["mandates", "user_prompt", "TEXT"],
  ["mandates", "expected_coverage", "TEXT"], ["mandates", "evidence_contracts", "TEXT"], ["mandates", "check_assertions", "TEXT"], ["mandates", "stage_draft", "TEXT"],
  ["epistemic_items", "mandate_rev", "INTEGER"],
  ["flow_settlement_outbox", "run_token", "TEXT"], ["flow_settlement_outbox", "event_status", "TEXT"],
  ["flow_settlement_outbox", "historical_report", "TEXT"],
  ["artifacts", "digest_kind", "TEXT"],
  ["handoffs", "node_id", "TEXT"], ["handoffs", "deleted_files", "TEXT"], ["handoffs", "questions_for_user", "TEXT"],
  ["handoffs", "escalation_target", "TEXT"],
  ["handoffs", "external_sources", "TEXT"], ["handoffs", "verification_evidence", "TEXT"],
  ["handoffs", "verification_scope", "TEXT"], ["handoffs", "rework_category", "TEXT"], ["handoffs", "consultations", "TEXT"],
  ["handoffs", "transcript_path", "TEXT"],
  ["handoffs", "winner_node_id", "TEXT"],
  ["handoffs", "stage_id", "TEXT"], ["handoffs", "is_consultation_request", "INTEGER"],
  ["jobs", "cancel_requested_at", "TEXT"], ["jobs", "execution_tree_fingerprint", "TEXT"],
  ["jobs", "terminal_tree_fingerprint", "TEXT"],
  ["jobs", "mandate_rev", "INTEGER"], ["jobs", "owner_pid", "INTEGER"], ["jobs", "owner_start_token", "TEXT"],
  ["jobs", "process_start_token", "TEXT"], ["jobs", "idempotency_key", "TEXT"], ["jobs", "input_digest", "TEXT"],
  ["flow_runs", "cwd", "TEXT"], ["flow_runs", "owner_pid", "INTEGER"], ["flow_runs", "owner_start_token", "TEXT"],
  ["flow_runs", "lease_token", "TEXT"], ["flow_runs", "state_version", "INTEGER DEFAULT 0"],
  ["flow_runs", "next_stage_seq", "INTEGER"], ["flow_runs", "last_rejection_sig", "TEXT"], ["flow_runs", "user_steers", "TEXT"],
  ["project_leases", "lease_token", "TEXT"], ["project_leases", "heartbeat_at", "TEXT"], ["project_leases", "expires_at", "TEXT"],
  ["flow_steers", "source", "TEXT"], ["flow_steers", "evidence_ref", "TEXT"], ["flow_steers", "reply_to", "TEXT"],
];

export interface MandateRow {
  id: string; rev: number; goal: string; user_prompt?: string | null; constraints: string; acceptance: string; stage_draft?: string | null;
  expected_coverage?: string | null; evidence_contracts?: string | null; check_assertions?: string | null;
  status: MandateStatus; session_id: string | null; flow_id: string | null; created_at: string; updated_at: string;
}
export interface EpistemicRow {
  id: string; mandate_id: string; mandate_rev?: number | null; kind: EpistemicKind; statement: string;
  evidence_ref: string | null; verification_plan: string | null; status: EpistemicStatus; created_at: string;
}
export interface ArtifactRow { path: string; sha256: string; byte_size: number; role: ArtifactRecord["role"]; digest_kind: ArtifactDigestKind | null }
export interface HandoffRow {
  winner_node_id?: string | null;
  stage_id?: string | null; is_consultation_request?: number | null;
  id: string; mandate_id: string; mandate_rev: number; parent_handoff_id: string | null;
  from_role: string; node_id?: string | null; to_target: string; verdict: HandoffEnvelope["verdict"]; summary: string;
  artifacts: string; deleted_files: string | null; verified_facts: string; external_sources?: string | null; verification_evidence: string | null;
  verification_scope?: string | null; rework_category?: HandoffEnvelope["reworkCategory"] | null; consultations?: string | null;
  open_risks: string; questions_for_user: string | null; escalation_target?: HandoffEnvelope["escalationTarget"] | null;
  feedback_for_upstream: string | null;
  observed_usage: string | null; transcript_path?: string | null; created_at: string;
}
export interface JobRow {
  job_id: string; mandate_id: string | null; mandate_rev?: number | null; hypothesis_id: string | null; idempotency_key: string | null; command: string; cwd: string;
  pid: number; pgid: number; owner_pid: number | null; owner_start_token?: string | null; process_start_token: string | null;
  terminal_tree_fingerprint?: string | null; execution_tree_fingerprint?: string | null; input_digest?: string | null; cancel_requested_at?: string | null;
  log_path: string; exit_file_path: string; status: JobStatus; exit_code: number | null; started_at: string; ended_at: string | null;
}
export interface LeaseRow {
  lease_key: string; flow_id: string; owner_pid: number; owner_start_token: string | null; lease_token: string | null;
  acquired_at: string; heartbeat_at?: string | null; expires_at?: string | null;
}
export interface SteerRow {
  seq: number; steer_id: string; flow_id: string; text: string; target_role: string | null;
  source?: string | null; evidence_ref?: string | null; reply_to?: string | null;
  created_at: string; consumed_at: string | null; consumed_by_stage: string | null;
}

export const toMandate = (r: MandateRow): Mandate => {
  const expectedCoverage = r.expected_coverage != null ? safeParseArray<ExpectedCoverageSpec>(r.expected_coverage) : undefined;
  const evidenceContracts = r.evidence_contracts != null ? safeParseArray<EvidenceContractSpec>(r.evidence_contracts) : undefined;
  const checkAssertions = r.check_assertions != null ? safeParseArray<CheckAssertionSpec>(r.check_assertions) : undefined;
  const stageDraft = r.stage_draft != null ? safeParseObject<MandateStageDraft>(r.stage_draft) : null;
  return {
    id: r.id, rev: r.rev, goal: r.goal, ...(r.user_prompt ? { userPrompt: r.user_prompt } : {}),
    constraints: safeParseArray(r.constraints), acceptance: safeParseArray(r.acceptance),
    ...(stageDraft ? { stageDraft } : {}), ...(expectedCoverage !== undefined ? { expectedCoverage } : {}),
    ...(evidenceContracts !== undefined ? { evidenceContracts } : {}), ...(checkAssertions !== undefined ? { checkAssertions } : {}), status: r.status,
    ...(r.session_id ? { sessionId: r.session_id } : {}), ...(r.flow_id ? { flowId: r.flow_id } : {}),
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
};
export const toEpistemicItem = (r: EpistemicRow): EpistemicItem => ({
  id: r.id, mandateId: r.mandate_id, ...(r.mandate_rev != null ? { mandateRev: Number(r.mandate_rev) } : {}),
  kind: r.kind, statement: r.statement, evidenceRef: r.evidence_ref, verificationPlan: r.verification_plan,
  status: r.status, createdAt: r.created_at,
});
export const toArtifact = (r: ArtifactRow): ArtifactRecord => ({
  path: r.path, sha256: r.sha256, byteSize: r.byte_size, role: r.role, ...(r.digest_kind ? { digestKind: r.digest_kind } : {}),
});
export const toHandoff = (r: HandoffRow): HandoffEnvelope => {
  const deletedFiles = r.deleted_files != null ? safeParseArray<string>(r.deleted_files) : undefined;
  const externalSources = r.external_sources != null ? safeParseArray<ExternalSourceRecord>(r.external_sources) : undefined;
  const questionsForUser = r.questions_for_user != null ? safeParseArray<string>(r.questions_for_user) : undefined;
  const verificationEvidence = r.verification_evidence != null ? safeParseArray<VerificationEvidenceRecord>(r.verification_evidence) : undefined;
  const verificationScope = r.verification_scope != null ? safeParseObject<NonNullable<HandoffEnvelope["verificationScope"]>>(r.verification_scope) : null;
  const consultations = r.consultations != null ? safeParseArray<ConsultationRecord>(r.consultations) : undefined;
  return {
    id: r.id, mandateId: r.mandate_id, mandateRev: r.mandate_rev, parentHandoffId: r.parent_handoff_id,
    fromRole: r.from_role, ...(r.node_id ? { nodeId: r.node_id } : {}), toTarget: r.to_target, verdict: r.verdict, summary: r.summary,
    artifacts: safeParseArray(r.artifacts), ...(deletedFiles !== undefined ? { deletedFiles } : {}),
    verifiedFacts: safeParseArray(r.verified_facts), ...(externalSources && externalSources.length > 0 ? { externalSources } : {}),
    ...(verificationEvidence !== undefined ? { verificationEvidence } : {}),
    ...(verificationScope ? { verificationScope } : {}), ...(r.rework_category ? { reworkCategory: r.rework_category } : {}),
    ...(consultations && consultations.length > 0 ? { consultations } : {}),
    openRisks: safeParseArray(r.open_risks), ...(questionsForUser !== undefined ? { questionsForUser } : {}),
    ...(r.escalation_target ? { escalationTarget: r.escalation_target } : {}),
    ...(r.winner_node_id ? { winnerNodeId: r.winner_node_id } : {}),
    feedbackForUpstream: r.feedback_for_upstream,
    ...(r.stage_id ? { stageId: r.stage_id } : {}),
    ...(r.is_consultation_request === 1 ? { isConsultationRequest: true } : {}),
    observedUsage: safeParseObject<NonNullable<HandoffEnvelope["observedUsage"]>>(r.observed_usage),
    ...(r.transcript_path ? { transcriptPath: r.transcript_path } : {}),
    createdAt: r.created_at,
  };
};
export const toJob = (r: JobRow): BackgroundJob => ({
  ...(r.terminal_tree_fingerprint ? { terminalTreeFingerprint: r.terminal_tree_fingerprint } : {}),
  ...(r.execution_tree_fingerprint ? { executionTreeFingerprint: r.execution_tree_fingerprint } : {}),
  ...(r.cancel_requested_at ? { cancelRequestedAt: r.cancel_requested_at } : {}),
  jobId: r.job_id, mandateId: r.mandate_id, ...(r.mandate_rev != null ? { mandateRev: Number(r.mandate_rev) } : {}),
  hypothesisId: r.hypothesis_id, ...(r.idempotency_key != null ? { idempotencyKey: r.idempotency_key } : {}),
  command: r.command, cwd: r.cwd, pid: r.pid, pgid: r.pgid,
  ...(r.owner_pid != null ? { ownerPid: r.owner_pid } : {}),
  ...(r.owner_start_token != null ? { ownerStartToken: r.owner_start_token } : {}),
  ...(r.process_start_token != null ? { processStartToken: r.process_start_token } : {}),
  ...(r.input_digest != null ? { inputDigest: r.input_digest } : {}),
  logPath: r.log_path, exitFilePath: r.exit_file_path, status: r.status, exitCode: r.exit_code, startedAt: r.started_at, endedAt: r.ended_at,
});
export const toFlowSteer = (r: SteerRow): FlowUserSteer => ({
  steerId: r.steer_id, seq: r.seq, text: r.text, ...(r.target_role ? { targetRole: r.target_role } : {}),
  ...(r.source === "user" || r.source === "coordinator" ? { source: r.source } : {}),
  ...(r.evidence_ref ? { evidenceRef: r.evidence_ref } : {}),
  ...(r.reply_to ? { replyTo: safeParseObject<FlowUserSteer["replyTo"]>(r.reply_to) ?? undefined } : {}),
  createdAt: r.created_at, consumedAt: r.consumed_at, consumedByStage: r.consumed_by_stage,
});
export const toFlowCheckpoint = (row: Record<string, unknown>, tableSteers?: readonly FlowUserSteer[]): PersistedFlowCheckpoint => {
  const rowSteers = row.user_steers != null ? safeParseArray<FlowUserSteer>(String(row.user_steers)) : undefined;
  const mergedSteers = tableSteers && tableSteers.length > 0 ? mergeSteerLists(rowSteers ?? [], tableSteers) : rowSteers;
  const snapshotJson = mergedSteers && mergedSteers.length > 0
    ? mergeSteersIntoSnapshotJson(String(row.snapshot_json ?? "{}"), mergedSteers)
    : String(row.snapshot_json ?? "{}");
  return {
    flowId: String(row.flow_id), mandateId: String(row.mandate_id), goal: String(row.goal),
    ...(row.cwd != null ? { cwd: String(row.cwd) } : {}),
    roleChain: safeParseArray<string>(String(row.role_chain ?? "[]")), status: String(row.status),
    currentIndex: Number(row.current_index), repairRound: Number(row.repair_round),
    lastHandoffId: row.last_handoff_id ? String(row.last_handoff_id) : null,
    maxRepairRounds: Number(row.max_repair_rounds), snapshotJson, updatedAt: String(row.updated_at),
    ...(row.owner_pid != null ? { ownerPid: Number(row.owner_pid) } : {}),
    ...(row.owner_start_token != null ? { ownerStartToken: String(row.owner_start_token) } : {}),
    ...(row.lease_token != null ? { leaseToken: String(row.lease_token) } : {}),
    ...(row.state_version != null ? { stateVersion: Number(row.state_version) } : {}),
    ...(row.next_stage_seq != null ? { nextStageSeq: Number(row.next_stage_seq) } : {}),
    ...(row.last_rejection_sig != null ? { lastRejectionSig: String(row.last_rejection_sig) } : {}),
    ...(mergedSteers !== undefined ? { userSteers: mergedSteers } : {}),
    ...(row.graph_spec_json != null ? { graphSpecJson: String(row.graph_spec_json) } : {}),
    ...(typeof row.blocked_origin === "string" ? { blockedOrigin: row.blocked_origin } : {}),
    ...(row.machine_state_json != null ? { machineStateJson: String(row.machine_state_json) } : {}),
    ...(row.lease_mode != null ? { leaseMode: String(row.lease_mode) as FlowLeaseMode } : {}),
    ...(row.has_pending_verification != null ? { hasPendingVerification: Boolean(Number(row.has_pending_verification)) } : {}),
    ...(row.verified_source_flow_id != null ? { verifiedSourceFlowId: String(row.verified_source_flow_id) } : {}),
    ...(row.origin_session_id != null ? { originSessionId: String(row.origin_session_id) } : {}),
    ...(row.reviser_session_ids != null ? { reviserSessionIds: safeParseArray<string>(String(row.reviser_session_ids)) } : {}),
    ...(row.settled_event_key != null ? { settledEventKey: String(row.settled_event_key) } : {}),
    ...(row.waiting_question_key != null ? { waitingQuestionKey: String(row.waiting_question_key) } : {}),
    ...(row.waiting_user_msg_count != null ? { waitingUserMsgCount: Number(row.waiting_user_msg_count) } : {}),
    ...(row.waiting_last_user_turn_key != null ? { waitingLastUserTurnKey: String(row.waiting_last_user_turn_key) } : {}),
    ...(row.waiting_consumed_turn_key != null ? { waitingConsumedTurnKey: String(row.waiting_consumed_turn_key) } : {}),
    ...(row.cancelled_from_status != null ? { cancelledFromStatus: String(row.cancelled_from_status) } : {}),
  };
};
export const toLease = (r: LeaseRow): ProjectFlowLease => ({
  flowId: r.flow_id, ownerPid: r.owner_pid, ownerStartToken: r.owner_start_token, leaseToken: r.lease_token ?? null,
  acquiredAt: r.acquired_at, ...(r.heartbeat_at ? { heartbeatAt: r.heartbeat_at } : {}), ...(r.expires_at ? { expiresAt: r.expires_at } : {}),
});

export const computeLeaseExpiresIso = (fromIso: string, ttlMs = DEFAULT_LEASE_TTL_MS): string => {
  const baseMs = Date.parse(fromIso);
  return new Date((Number.isFinite(baseMs) ? baseMs : Date.now()) + Math.max(1_000, ttlMs)).toISOString();
};

export function isLeaseHolderAlive(lease: LeaseRow, callerPid = process.pid, nowMs = Date.now()): boolean {
  if (lease.expires_at) {
    const expMs = Date.parse(lease.expires_at);
    if (Number.isFinite(expMs) && expMs <= nowMs) return false;
  }
  return lease.owner_pid === callerPid || isProcessAliveWithToken(lease.owner_pid, lease.owner_start_token);
}

export function isLiveOwnerTtlTakeover(lease: LeaseRow, callerPid = process.pid, nowMs = Date.now()): boolean {
  if (!lease.expires_at) return false;
  const expMs = Date.parse(lease.expires_at);
  if (!Number.isFinite(expMs) || expMs > nowMs) return false;
  return lease.owner_pid === callerPid || isProcessAliveWithToken(lease.owner_pid, lease.owner_start_token);
}

export function buildLiveTtlTakeoverReason(ownerPid: number): string {
  return `租约心跳超时被新任务接管（原持有进程 PID ${ownerPid} 仍存活，请注意核查潜在未结束外部副作用），可在总秘书 (/coord) 中断点续跑`;
}

export const hasTable = (db: Database, name: string): boolean =>
  Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(name));
export const hasCol = (db: Database, table: string, col: string): boolean =>
  (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((r) => r.name === col);
export const inferStoreCwd = (dbPath: string, flowCwd?: string | null): string => {
  if (flowCwd?.trim()) return flowCwd;
  const dir = path.dirname(dbPath);
  return path.basename(dir) === ".omp-enhance" ? path.dirname(dir) : dir;
};

type SteerInput = Omit<FlowUserSteer, "createdAt" | "seq" | "consumedAt" | "consumedByStage"> & { createdAt?: string };

export function normalizeCheckpointSteer(
  steer: SteerInput, fallbackTs: string,
): FlowUserSteer & { steerId: string } {
  const clean = steer.text.trim();
  if (!clean) throw new Error("Steer text must not be empty.");
  const steerId = steer.steerId?.trim() || `steer-${randomUUID()}`;
  const meta = { ...(steer.source ? { source: steer.source } : {}), ...(steer.evidenceRef?.trim() ? { evidenceRef: steer.evidenceRef.trim() } : {}) };
  if (steer.targetRole !== undefined || steer.replyTo) {
    const t = steer.targetRole?.trim() || null;
    return { steerId, text: clean, ...(t && t !== "supervisor" ? { targetRole: t } : {}), ...meta, ...(steer.replyTo ? { replyTo: steer.replyTo } : {}), createdAt: steer.createdAt || fallbackTs };
  }
  const m = DIRECTED_STEER_RE.exec(clean);
  const cand = m ? (m[1] ?? m[2] ?? "").trim() : "";
  const targetRole = cand && cand !== "supervisor" ? cand : null;
  return { steerId, text: targetRole && m?.[3] ? m[3].trim() : clean, ...(targetRole ? { targetRole } : {}), ...meta, createdAt: steer.createdAt || fallbackTs };
}

export function mergeSteerLists(base: readonly FlowUserSteer[], appended: readonly FlowUserSteer[]): FlowUserSteer[] {
  const out: FlowUserSteer[] = [], seenIds = new Set<string>(), seenKeys = new Set<string>();
  for (const s of [...appended, ...base]) {
    const key = `${s.createdAt}\0${s.targetRole ?? ""}\0${s.text}`;
    if ((s.steerId && seenIds.has(s.steerId)) || seenKeys.has(key)) continue;
    if (s.steerId) seenIds.add(s.steerId);
    seenKeys.add(key); out.push(s);
  }
  return out.sort((a, b) => (a.seq !== undefined && b.seq !== undefined ? a.seq - b.seq : a.createdAt.localeCompare(b.createdAt)));
}
export function mergeSteersIntoSnapshotJson(snapshotJson: string, steers: readonly FlowUserSteer[]): string {
  const snap = safeParseObject<Record<string, unknown>>(snapshotJson) ?? {};
  const entries = Array.isArray(snap.entries) ? [...(snap.entries as RoomEntry[])] : [];
  const activeStageId = typeof snap.activeStageId === "string" ? snap.activeStageId : null;
  for (const s of steers) {
    const expectedText = s.targetRole ? `[@${s.targetRole}] ${s.text}` : s.text, entryId = s.steerId ? `steer-${s.steerId}` : null;
    const isCoord = s.source === "coordinator";
    if (entries.some((e) => (entryId && e.id === entryId) || (e.text === expectedText && e.timestamp === s.createdAt))) continue;
    const entry: RoomEntry = isCoord
      ? { id: entryId ?? `coord-db-${entries.length + 1}`, side: "left", speaker: "coordinator", ...(s.targetRole ? { target: s.targetRole } : {}), badge: "协调员目检", tone: "info", text: expectedText, timestamp: s.createdAt }
      : { id: entryId ?? `user-db-${entries.length + 1}`, side: "right", speaker: "你", ...(s.targetRole ? { target: s.targetRole } : {}), badge: s.targetRole ? `@${s.targetRole}` : "留言", tone: "success", text: expectedText, timestamp: s.createdAt };
    const idx = activeStageId ? entries.findIndex((e) => e.id === `stage-${activeStageId}`) : -1;
    if (idx >= 0) entries.splice(idx, 0, entry); else entries.push(entry);
  }
  return JSON.stringify({ ...snap, entries, userSteers: steers });
}
const DEFAULT_INTERRUPT_REASON = "上次进程中断，可在总秘书 (/coord) 中断点续跑";
export function markMachineStateInterrupted(state: FlowMachineState, ts: string, reasonOverride?: string): FlowMachineState {
  const nodes: FlowMachineState["nodes"] = {};
  for (const [id, rt] of Object.entries(state.nodes)) {
    nodes[id] = rt.status === "running" ? {
      ...rt, status: "ready", activeStageId: null, sessionResidency: "disposed", endedAt: ts,
      // A retry of an interrupted dispatch carries the already accepted answer.
      ...(rt.proxyAnswerCount && rt.lastReply ? { pendingReplyText: rt.lastReply } : {}),
    } : rt;
  }
  const reason = reasonOverride ?? DEFAULT_INTERRUPT_REASON;
  return state.status === "running" ? { ...state, status: "interrupted", endedAt: ts, reason, nodes } : { ...state, nodes };
}
export function mutateMachineStateForInterrupt(machineStateJson: string | null | undefined, ts: string, reasonOverride?: string): string | null {
  const parsed = safeParseObject<FlowMachineState>(machineStateJson);
  return parsed?.nodes ? JSON.stringify(markMachineStateInterrupted(parsed, ts, reasonOverride)) : (machineStateJson ?? null);
}
export function parseSnapshotObjectOrThrow(snapshotJson: string, op: string): Record<string, unknown> {
  const trimmed = snapshotJson.trim();
  if (!trimmed) return {};
  const parsed = safeParseObject<Record<string, unknown>>(trimmed);
  if (!parsed) throw new Error(`Corrupt flow snapshot_json cannot be mutated during ${op}.`);
  return parsed;
}
export function mutateSnapshotForInterrupt(snapshotJson: string, ts: string, reasonOverride?: string): string {
  const snap = parseSnapshotObjectOrThrow(snapshotJson, "interrupt");
  const stages = (Array.isArray(snap.stages) ? [...(snap.stages as FlowStageTrace[])] : []).map((st) => (
    st.status === "running" ? { ...st, status: "aborted" as const, endedAt: ts, activeTool: null } : st
  ));
  const entryNote = reasonOverride ?? "进程中断，可在总秘书 (/coord) 中从本阶段断点续跑";
  const entries = (Array.isArray(snap.entries) ? [...(snap.entries as RoomEntry[])] : []).map((en) => (
    en.badge?.startsWith("●") ? { ...en, badge: "⏸ 中断", tone: "warning" as const, text: entryNote } : en
  ));
  const rawGraph = snap.graphSnapshot && typeof snap.graphSnapshot === "object" ? (snap.graphSnapshot as Record<string, unknown>) : null;
  const graphSnapshot = rawGraph && Array.isArray(rawGraph.nodes)
    ? { ...rawGraph, nodes: rawGraph.nodes.map((n: any) => (n?.status === "running" ? { ...n, status: "ready", activeStageId: null, sessionResidency: "disposed" } : n)) }
    : rawGraph;
  const reason = reasonOverride ?? DEFAULT_INTERRUPT_REASON;
  return JSON.stringify({ ...snap, status: "interrupted", activeStageId: null, endedAt: ts, reason, stages, entries, ...(graphSnapshot ? { graphSnapshot } : {}) });
}
export function mutateSnapshotForCancel(snapshotJson: string, ts: string): string {
  const snap = parseSnapshotObjectOrThrow(snapshotJson, "cancel");
  const stages = (Array.isArray(snap.stages) ? [...(snap.stages as FlowStageTrace[])] : []).map((st) => st.status === "running" ? { ...st, status: "aborted" as const, endedAt: ts, activeTool: null } : st);
  const entries = Array.isArray(snap.entries) ? [...(snap.entries as RoomEntry[])] : [];
  entries.push({ id: `user-db-cancel-${entries.length + 1}`, side: "right", speaker: "你", badge: "中止", tone: "warning", text: "停止当前协作 Flow", timestamp: ts });
  return JSON.stringify({ ...snap, status: "cancelled", activeStageId: null, endedAt: ts, reason: "已由用户取消", stages, entries });
}
export function projectDeadCheckpointAsInterrupted(cp: PersistedFlowCheckpoint): PersistedFlowCheckpoint {
  if (cp.status !== "running") return cp;
  if (cp.ownerPid != null && isProcessAliveWithToken(cp.ownerPid, cp.ownerStartToken)) return cp;
  const ts = cp.updatedAt || new Date().toISOString();
  return {
    ...cp,
    status: "interrupted",
    ownerPid: undefined,
    ownerStartToken: undefined,
    leaseToken: undefined,
    snapshotJson: mutateSnapshotForInterrupt(cp.snapshotJson, ts),
    ...(cp.machineStateJson ? { machineStateJson: mutateMachineStateForInterrupt(cp.machineStateJson, ts) ?? cp.machineStateJson } : {}),
  };
}
export function listFlowSteersQuery(db: Database, flowId: string, opts?: { afterSeq?: number; unconsumedOnly?: boolean }): FlowUserSteer[] {
  if (!hasTable(db, "flow_steers")) return [];
  const rows = db.query("SELECT * FROM flow_steers WHERE flow_id = ? AND (? IS NULL OR seq > ?) AND (? = 0 OR consumed_at IS NULL) ORDER BY seq ASC").all(flowId, opts?.afterSeq ?? null, opts?.afterSeq ?? null, opts?.unconsumedOnly ? 1 : 0) as SteerRow[];
  return rows.map(toFlowSteer);
}
export function listFlowSteersBatchQuery(db: Database, flowIds: readonly string[]): Map<string, FlowUserSteer[]> {
  const out = new Map<string, FlowUserSteer[]>();
  if (flowIds.length === 0 || !hasTable(db, "flow_steers")) return out;
  const uniqueIds = [...new Set(flowIds.filter(Boolean))];
  if (uniqueIds.length === 0) return out;
  // Broad archive searches can exceed SQLite's bound-variable limit.
  for (let offset = 0; offset < uniqueIds.length; offset += 500) {
    const ids = uniqueIds.slice(offset, offset + 500);
    const placeholders = ids.map(() => "?").join(", ");
    const rows = db.query(`SELECT * FROM flow_steers WHERE flow_id IN (${placeholders}) ORDER BY seq ASC`).all(...ids) as SteerRow[];
    for (const r of rows) {
      const list = out.get(r.flow_id);
      if (list) list.push(toFlowSteer(r));
      else out.set(r.flow_id, [toFlowSteer(r)]);
    }
  }
  return out;
}
export function isSqliteBusyError(err: unknown): boolean {
  const code = String((err as { code?: unknown } | null)?.code ?? "").toUpperCase();
  const msg = String(err instanceof Error ? err.message : err ?? "").toUpperCase();
  return [code, msg].some(value => value.includes("SQLITE_BUSY") || value.includes("SQLITE_LOCKED")) || msg.includes("DATABASE IS LOCKED");
}

export function runAcquireProjectLeaseTx(db: Database, dbPath: string, targetFlowId: string, pid: number, token: string | null | undefined, reqLeaseToken: string | undefined, ts: string, ttlMs = DEFAULT_LEASE_TTL_MS): { leaseToken: string; stateVersion: number } {
  const existing = db.query("SELECT * FROM project_leases WHERE lease_key = 'active_flow'").get() as LeaseRow | null;
  const sameOwnerReacquire = Boolean(existing && existing.flow_id === targetFlowId && (reqLeaseToken ? existing.lease_token === reqLeaseToken : (existing.owner_pid === pid && (existing.owner_start_token ?? null) === (token ?? null))));
  if (existing && !sameOwnerReacquire) {
    const flowRow = db.query("SELECT status, cwd, snapshot_json, machine_state_json FROM flow_runs WHERE flow_id = ?").get(existing.flow_id) as { status: string; cwd: string | null; snapshot_json: string; machine_state_json: string | null } | null;
    if (!(flowRow && flowRow.status !== "running") && isLeaseHolderAlive(existing, pid)) {
      throw new ProjectBusyError({ cwd: inferStoreCwd(dbPath, flowRow?.cwd), activeFlowId: existing.flow_id, ownerPid: existing.owner_pid });
    }
    if (flowRow && flowRow.status === "running") {
      const liveTakeover = isLiveOwnerTtlTakeover(existing, pid);
      const reasonOverride = liveTakeover ? buildLiveTtlTakeoverReason(existing.owner_pid) : undefined;
      if (liveTakeover) {
        recordDiagnostic(
          "store:lease_ttl_takeover",
          `Evicted expired active_flow lease of "${existing.flow_id}" while owner PID ${existing.owner_pid} is still alive; taken over by "${targetFlowId}".`,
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
  const effectiveLeaseToken = sameOwnerReacquire ? (reqLeaseToken?.trim() || existing!.lease_token || randomUUID()) : (reqLeaseToken?.trim() || randomUUID());
  const targetRow = db.query("SELECT state_version FROM flow_runs WHERE flow_id = ?").get(targetFlowId) as { state_version: number | null } | null;
  const nextVersion = Number(targetRow?.state_version ?? 0) + 1;
  const expIso = computeLeaseExpiresIso(ts, ttlMs);
  db.query("INSERT OR REPLACE INTO project_leases (lease_key, flow_id, owner_pid, owner_start_token, lease_token, acquired_at, heartbeat_at, expires_at) VALUES ('active_flow', ?, ?, ?, ?, ?, ?, ?)")
    .run(targetFlowId, pid, token ?? null, effectiveLeaseToken, ts, ts, expIso);
  if (targetRow) db.query("UPDATE flow_runs SET lease_token = ?, owner_pid = ?, owner_start_token = ?, state_version = ?, updated_at = ? WHERE flow_id = ?").run(effectiveLeaseToken, pid, token ?? null, nextVersion, ts, targetFlowId);
  return { leaseToken: effectiveLeaseToken, stateVersion: nextVersion };
}
export function assertStoredFlowVersion(db: Database, flowId: string, expected?: number): void {
  const row = db.query("SELECT state_version FROM flow_runs WHERE flow_id = ?").get(flowId) as { state_version: number | null } | null;
  if (!row) throw new Error(`Unknown flowId "${flowId}".`);
  if (expected !== undefined && (row.state_version ?? 0) !== expected) {
    throw new Error("任务已更新，请重新打开操作菜单并确认。");
  }
}

export class WaitingFlowSteerError extends Error {
  constructor(readonly flowId: string) { super('Flow 正在等待主会话答复。请使用 enhance_flow_control(action="resume", flowId=..., message=...) 恢复执行。'); }
}

// Only an explicitly authorized revision of the observed waiting checkpoint
// may write while paused. Progress writes on a running Flow do not stale steers.
export function checkSteerWaitingVersion(db: Database, flowId: string, expected?: number | null): boolean {
  if (expected === undefined) return false;
  const row = db.query("SELECT state_version FROM flow_runs WHERE flow_id = ? AND status = 'waiting_input'").get(flowId) as { state_version: number | null } | null;
  if (row && (expected === null || (row.state_version ?? 0) !== expected)) throw new WaitingFlowSteerError(flowId);
  return row !== null;
}
export function runAppendFlowSteerTx(db: Database, flowId: string, steer: SteerInput, ts: string, opts?: { resumeReply?: boolean; expectedWaitingVersion?: number | null }): FlowUserSteer {
  checkSteerWaitingVersion(db, flowId, opts?.expectedWaitingVersion);
  const row = db.query("SELECT status, machine_state_json FROM flow_runs WHERE flow_id = ?").get(flowId) as
    { status: string; machine_state_json: string | null } | null;
  if (!row) throw new Error(`Unknown flowId "${flowId}".`);
  const recoveryReply = opts?.resumeReply && (row.status === "cancelled" || canDiscard(row.status, blockedOrigin(row.status, row.machine_state_json)));
  if (!STEERABLE_FLOW_STATUSES.has(row.status) && !recoveryReply) throw new Error(`Flow "${flowId}" is in terminal status "${row.status}" and cannot accept steers.`);
  const norm = normalizeCheckpointSteer(steer, ts), dup = db.query("SELECT * FROM flow_steers WHERE steer_id = ?").get(norm.steerId) as SteerRow | null;
  if (dup) {
    const saved = toFlowSteer(dup);
    if (norm.replyTo && saved.replyTo?.question !== norm.replyTo.question) throw new Error("这条真人回复已绑定另一个问题。");
    return saved;
  }
  db.query(`INSERT INTO flow_steers (steer_id, flow_id, text, target_role, source, evidence_ref, reply_to, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(norm.steerId, flowId, norm.text, norm.targetRole ?? null,
    norm.source ?? null, norm.evidenceRef ?? null, norm.replyTo ? JSON.stringify(norm.replyTo) : null, norm.createdAt);
  return toFlowSteer(db.query("SELECT * FROM flow_steers WHERE steer_id = ?").get(norm.steerId) as SteerRow);
}
export interface CancelCheckpointGuard { expectedStatus?: string; expectedUpdatedAt?: string | null; expectedStateVersion?: number }
export function runCancelCheckpointTx(db: Database, flowId: string, ts: string, expectedLeaseToken?: string | null, guard?: CancelCheckpointGuard): { cancelled: boolean; checkpoint: PersistedFlowCheckpoint | null; reason?: string } {
  const row = db.query("SELECT * FROM flow_runs WHERE flow_id = ?").get(flowId) as Record<string, unknown> | null;
  if (!row) return { cancelled: false, checkpoint: null, reason: `Unknown flowId "${flowId}".` };
  const cp = toFlowCheckpoint(row, listFlowSteersQuery(db, flowId));
  const deadRunning = cp.status === "running" && (cp.ownerPid == null || !isProcessAliveWithToken(cp.ownerPid, cp.ownerStartToken));
  const presentedStatus = deadRunning ? "interrupted" : cp.status;
  if (guard?.expectedStatus && presentedStatus !== guard.expectedStatus && cp.status !== guard.expectedStatus) return { cancelled: false, checkpoint: cp, reason: `Flow "${flowId}" status changed (${guard.expectedStatus} -> ${cp.status}); cancel aborted.` };
  if (guard?.expectedUpdatedAt && cp.updatedAt !== guard.expectedUpdatedAt) return { cancelled: false, checkpoint: cp, reason: `Flow "${flowId}" updated concurrently; cancel aborted.` };
  if (guard?.expectedStateVersion !== undefined && cp.stateVersion !== guard.expectedStateVersion) return { cancelled: false, checkpoint: cp, reason: `Flow "${flowId}" version changed (${guard.expectedStateVersion} -> ${cp.stateVersion}); cancel aborted.` };
  const recoverable = canDiscard(cp.status, blockedOrigin(cp.status, cp.machineStateJson));
  if (!recoverable && !deadRunning) return { cancelled: false, checkpoint: cp, reason: `Flow "${flowId}" cannot be checkpoint-cancelled while in status "${cp.status}".` };
  const leases = db.query("SELECT * FROM project_leases WHERE flow_id = ?").all(flowId) as LeaseRow[];
  for (const lease of leases) {
    if ((isLeaseHolderAlive(lease) || isLiveOwnerTtlTakeover(lease)) && (!expectedLeaseToken || lease.lease_token !== expectedLeaseToken)) {
      return { cancelled: false, checkpoint: cp, reason: 'Flow "' + flowId + '" is actively owned by another runner.' };
    }
  }
  db.query("DELETE FROM project_leases WHERE flow_id = ?").run(flowId);
  const nextVer = Number(row.state_version ?? 0) + 1;
  db.query("UPDATE flow_runs SET status = 'cancelled', cancelled_from_status = ?, owner_pid = NULL, owner_start_token = NULL, lease_token = NULL, state_version = ?, snapshot_json = ?, updated_at = ? WHERE flow_id = ?").run(cp.status, nextVer, mutateSnapshotForCancel(cp.snapshotJson, ts), ts, flowId);
  return { cancelled: true, checkpoint: toFlowCheckpoint(db.query("SELECT * FROM flow_runs WHERE flow_id = ?").get(flowId) as Record<string, unknown>, listFlowSteersQuery(db, flowId)) };
}
