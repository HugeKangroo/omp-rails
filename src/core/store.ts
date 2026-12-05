import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  BOARD_SCHEMA_INDEX, BOARD_SCHEMA_TABLE, findFlowCheckpointByMandateQuery, findFlowLeaseRow,
  GRAPH_COLUMN_MIGRATIONS, listActiveLeasesQuery, listBoardEventsQuery, listOpenActionableCheckpointsQuery,
  releaseScopedLeaseQuery, runAcquireScopedLeaseTx, runAppendBoardEventTx,
  runCompleteMandateTx, runReclaimDeadCheckpointTx, runReleaseFlowOwnershipTx,
  runSaveFlowCheckpointTx, runUpdateFlowGoalTx, type UndeliveredSettlementRecord,
} from "./store-board.ts";
import {
  computeJobInputDigest, findJobByIdempotencyKeyQuery, isLiveJobReservation, JobIdempotencyConflictError,
  reserveBackgroundJobTx, runTransitionJobStatusTx, saveJobTx,
} from "./store-jobs.ts";
import {
  listMandateRevisionsQuery, listOpenPendingFlowInputsQuery, MANDATE_REVISION_SCHEMA_INDEXES,
  MANDATE_REVISION_SCHEMA_TABLES, MandateBindingError, MandateRevisionConflictError, needsSchemaMigration,
  recordPendingFlowInputTx, type ResolvedMandateBinding, resolveMandateFlowBindingQuery, resolvePendingFlowInputTx,
  type ReviseMandateInput, type ReviseMandateResult, runReviseMandateTx, runSaveMandateStageDraftTx,
  runUpsertMandateTx, type SaveMandateStageDraftInput, type UpsertMandateInput,
} from "./store-mandate.ts";
import {
  backfillLegacyOutboxTx, claimUndeliveredOutboxTx, commitWaitingResumeReplyTx,
  computeSettlementKey, confirmOutboxDeliveredTx, enqueueSettlementOutboxTx,
  listUndeliveredOutboxQuery, migrateColumnsTx, OUTBOX_SCHEMA_INDEXES,
  OUTBOX_SCHEMA_TABLE, type OutboxRecord, releaseOutboxClaimTx, type WaitingGuardPatch,
} from "./store-outbox.ts";
import {
  type ArtifactRow, captureProcessStartToken, computeLeaseExpiresIso, CURRENT_SCHEMA_VERSION, DEFAULT_LEASE_HEARTBEAT_MS,
  DEFAULT_LEASE_TTL_MS, type EpistemicRow, type HandoffRow, hasCol, hasTable, isLeaseHolderAlive, isProcessAliveWithToken,
  type JobRow, LeaseLostError, type LeaseRow, listFlowSteersBatchQuery, listFlowSteersQuery, type MandateRow,
  type MandateScope, MIGRATIONS, ProjectBusyError, projectDeadCheckpointAsInterrupted, type ProjectFlowLease, runAcquireProjectLeaseTx,
  runAppendFlowSteerTx, runCancelCheckpointTx, type SaveFlowCheckpointOptions, SCHEMA_INDEXES, SCHEMA_TABLES,
  SchemaVersionTooNewError, type SettlementOutboxSeed, toArtifact, toEpistemicItem, toFlowCheckpoint, toHandoff, toJob, toLease, toMandate,
} from "./store-schema.ts";
import type {
  ArtifactRecord, BackgroundJob, EpistemicItem, EpistemicKind, EpistemicStatus, FlowBoardEntry,
  FlowLeaseMode, FlowUserSteer, HandoffEnvelope, JobStatus, Mandate, MandateRevisionRecord, MandateStageDraft,
  PendingFlowUserInput, PendingInputClassification, PendingInputStatus, PersistedFlowCheckpoint,
} from "./types.ts";

export {
  captureProcessStartToken, computeJobInputDigest, computeSettlementKey, DEFAULT_LEASE_HEARTBEAT_MS, DEFAULT_LEASE_TTL_MS,
  isLeaseHolderAlive, isLiveJobReservation, isProcessAliveWithToken,
  JobIdempotencyConflictError, LeaseLostError, MandateBindingError, MandateRevisionConflictError, type MandateScope,
  type OutboxRecord, ProjectBusyError, projectDeadCheckpointAsInterrupted, type ProjectFlowLease, type ResolvedMandateBinding, type ReviseMandateInput,
  type ReviseMandateResult, type SaveFlowCheckpointOptions, type SaveMandateStageDraftInput, SchemaVersionTooNewError,
  type SettlementOutboxSeed, type UndeliveredSettlementRecord,
  type UpsertMandateInput, type WaitingGuardPatch,
};
export type { PersistedFlowCheckpoint } from "./types.ts";

const nowIso = (): string => new Date().toISOString();

function isSqliteBusyError(err: unknown): boolean {
  const code = String((err as { code?: unknown } | null)?.code ?? "").toUpperCase();
  const msg = String(err instanceof Error ? err.message : err ?? "").toUpperCase();
  return code.includes("SQLITE_BUSY") || code.includes("SQLITE_LOCKED") || msg.includes("SQLITE_BUSY") || msg.includes("DATABASE IS LOCKED");
}

function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

export class EnhanceStore {
  private db: Database | null = null;
  private roDb: Database | null = null;
  private closed = false;

  constructor(readonly dbPath: string) {}

  isClosed(): boolean { return this.closed; }
  reopen(): void { this.closed = false; }
  close(): void {
    this.closed = true;
    try { this.roDb?.close(); } catch {}
    try { this.db?.close(); } catch {}
    this.roDb = null; this.db = null;
  }

  private writeConn(create: boolean, busyTimeoutMs = 5000): Database | null {
    if (this.closed) { if (!create) return null; throw new Error("EnhanceStore is closed."); }
    if (this.db) return this.db;
    if (!create && !existsSync(this.dbPath)) return null;
    try { this.roDb?.close(); } catch {}
    this.roDb = null;
    const dir = path.dirname(this.dbPath);
    mkdirSync(dir, { recursive: true });
    if (path.basename(dir) === ".omp-enhance") {
      try { const gi = path.join(dir, ".gitignore"); if (!existsSync(gi)) writeFileSync(gi, "*\n", "utf8"); } catch {}
    }
    const maxInitAttempts = busyTimeoutMs > 50 ? 12 : 1;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxInitAttempts; attempt++) {
      const db = new Database(this.dbPath);
      try {
        db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;`);
        const jm = String((db.query("PRAGMA journal_mode").get() as { journal_mode?: string } | null)?.journal_mode ?? "").toLowerCase();
        if (jm !== "wal") db.exec("PRAGMA journal_mode = WAL;");
        const verRow = db.query("PRAGMA user_version").get() as { user_version?: number } | null;
        const existingVer = Number(verRow?.user_version ?? 0);
        if (existingVer > CURRENT_SCHEMA_VERSION) {
          throw new SchemaVersionTooNewError(this.dbPath, existingVer, CURRENT_SCHEMA_VERSION);
        }
        if (existingVer < CURRENT_SCHEMA_VERSION || needsSchemaMigration(db)) {
          db.transaction(() => {
            const curVer = Number((db.query("PRAGMA user_version").get() as { user_version?: number } | null)?.user_version ?? 0);
            if (curVer >= CURRENT_SCHEMA_VERSION && !needsSchemaMigration(db)) return;
            db.exec(`${SCHEMA_TABLES}\n${BOARD_SCHEMA_TABLE}\n${MANDATE_REVISION_SCHEMA_TABLES}\n${OUTBOX_SCHEMA_TABLE}`);
            migrateColumnsTx(db, [...MIGRATIONS, ...GRAPH_COLUMN_MIGRATIONS]);
            db.exec(`${SCHEMA_INDEXES}\n${BOARD_SCHEMA_INDEX}\n${MANDATE_REVISION_SCHEMA_INDEXES}\n${OUTBOX_SCHEMA_INDEXES}`);
            if (curVer < 30) backfillLegacyOutboxTx(db, nowIso());
            db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`);
          }).immediate();
        }
        if (busyTimeoutMs !== 5000) db.exec("PRAGMA busy_timeout = 5000;");
        this.db = db;
        return db;
      } catch (err) {
        try { db.close(); } catch {}
        lastErr = err;
        if (attempt < maxInitAttempts && isSqliteBusyError(err)) {
          sleepSyncMs(15 + Math.floor(Math.random() * 45));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  private readConn(): Database | null {
    if (this.closed) return null;
    if (this.db || this.roDb) return this.db ?? this.roDb;
    if (!existsSync(this.dbPath)) return null;
    const walPath = `${this.dbPath}-wal`;
    try {
      if (existsSync(walPath) && statSync(walPath).size > 0 && !existsSync(`${this.dbPath}-shm`)) return this.writeConn(false);
      const ro = new Database(this.dbPath, { readonly: true });
      ro.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
      const roVer = Number((ro.query("PRAGMA user_version").get() as { user_version?: number } | null)?.user_version ?? 0);
      if (roVer > CURRENT_SCHEMA_VERSION) {
        try { ro.close(); } catch {}
        throw new SchemaVersionTooNewError(this.dbPath, roVer, CURRENT_SCHEMA_VERSION);
      }
      if (needsSchemaMigration(ro)) {
        try { ro.close(); } catch {}
        try { return this.writeConn(false); } catch {
          const fallback = new Database(this.dbPath, { readonly: true });
          this.roDb = fallback;
          return fallback;
        }
      }
      this.roDb = ro;
      return ro;
    } catch (err) {
      if (err instanceof SchemaVersionTooNewError) throw err;
      return this.writeConn(false);
    }
  }

  upsertMandate(input: UpsertMandateInput): Mandate {
    const db = this.writeConn(true)!;
    return db.transaction(() => runUpsertMandateTx(db, input, nowIso(), randomUUID)).immediate();
  }

  reviseMandate(input: ReviseMandateInput): ReviseMandateResult {
    const db = this.writeConn(Boolean(input.allowCreate));
    if (!db) throw new MandateBindingError(input.flowId ? `Unknown flowId "${input.flowId}".` : "No mandate database available.");
    return db.transaction(() => runReviseMandateTx(db, input, nowIso(), randomUUID)).immediate();
  }
  saveMandateStageDraft(input: SaveMandateStageDraftInput): { mandate: Mandate; draft: MandateStageDraft } {
    const db = this.writeConn(false);
    if (!db) throw new MandateBindingError(`No mandate database available for "${input.mandateId}".`);
    return db.transaction(() => runSaveMandateStageDraftTx(db, input, nowIso())).immediate();
  }

  resolveMandateBinding(ref: { flowId?: string | null; mandateId?: string | null; sessionId?: string | null }): ResolvedMandateBinding {
    const db = this.readConn();
    if (!db) {
      if (ref.flowId?.trim()) throw new MandateBindingError(`Unknown flowId "${ref.flowId.trim()}".`);
      if (ref.mandateId?.trim()) throw new MandateBindingError(`Unknown mandateId "${ref.mandateId.trim()}".`);
      return { flowId: null, mandate: null, flowExists: false };
    }
    return resolveMandateFlowBindingQuery(db, ref);
  }

  listMandateRevisions(mandateId: string): MandateRevisionRecord[] {
    const db = this.readConn();
    return db ? listMandateRevisionsQuery(db, mandateId) : [];
  }

  recordPendingFlowInput(input: { inputId: string; flowId: string; sessionId: string; text: string; classification?: PendingInputClassification }): PendingFlowUserInput | null {
    const db = !this.closed ? this.writeConn(false) : null;
    return db ? db.transaction(() => recordPendingFlowInputTx(db, input, nowIso())).immediate() : null;
  }

  resolvePendingFlowInput(flowId: string, opts: { inputId?: string; sessionId?: string; classification?: PendingInputClassification; status?: PendingInputStatus } = {}): number {
    const db = !this.closed ? this.writeConn(false) : null;
    return db ? db.transaction(() => resolvePendingFlowInputTx(db, flowId, opts, nowIso())).immediate() : 0;
  }

  listOpenPendingFlowInputs(flowId: string, maxAgeMs?: number): PendingFlowUserInput[] {
    const db = this.readConn();
    return db ? listOpenPendingFlowInputsQuery(db, flowId, maxAgeMs) : [];
  }

  completeMandate(id: string, expectedRev?: number): Mandate | null {
    const db = this.writeConn(false);
    return db ? db.transaction(() => runCompleteMandateTx(db, id, nowIso(), expectedRev)).immediate() : null;
  }

  getActiveMandate(scope?: MandateScope): Mandate | null {
    const db = this.readConn();
    if (!db || !hasTable(db, "mandates")) return null;
    const scopedCols = this.db !== null || (hasCol(db, "mandates", "session_id") && hasCol(db, "mandates", "flow_id"));
    if (scope?.flowId) {
      if (!scopedCols) return null;
      const row = db.query("SELECT * FROM mandates WHERE status = 'active' AND flow_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1").get(scope.flowId) as MandateRow | null;
      return row ? toMandate(row) : null;
    }
    if (scope?.sessionId && scopedCols) {
      const row = db.query("SELECT * FROM mandates WHERE status = 'active' AND flow_id IS NULL AND (session_id = ? OR session_id IS NULL) ORDER BY CASE WHEN session_id = ? THEN 0 ELSE 1 END, updated_at DESC, rowid DESC LIMIT 1")
        .get(scope.sessionId, scope.sessionId) as MandateRow | null;
      return row ? toMandate(row) : null;
    }
    const row = db.query("SELECT * FROM mandates WHERE status = 'active' ORDER BY updated_at DESC, rowid DESC LIMIT 1").get() as MandateRow | null;
    return row ? toMandate(row) : null;
  }

  getMandate(id: string): Mandate | null {
    const db = this.readConn(), row = db && hasTable(db, "mandates") ? (db.query("SELECT * FROM mandates WHERE id = ?").get(id) as MandateRow | null) : null;
    return row ? toMandate(row) : null;
  }

  addEpistemicItem(input: {
    mandateId: string; mandateRev?: number | null; kind: EpistemicKind; statement: string;
    evidenceRef?: string | null; verificationPlan?: string | null; status?: EpistemicStatus;
  }): EpistemicItem {
    const evidenceRef = input.evidenceRef?.trim() || null;
    if (input.kind === "fact" && !evidenceRef) throw new Error("Epistemic item of kind 'fact' requires a non-empty evidenceRef.");
    const db = this.writeConn(true)!;
    const rev = input.mandateRev ?? ((db.query("SELECT rev FROM mandates WHERE id = ?").get(input.mandateId) as { rev?: number } | null)?.rev ?? 1);
    const item: EpistemicItem = {
      id: randomUUID(), mandateId: input.mandateId, mandateRev: rev, kind: input.kind, statement: input.statement,
      evidenceRef, verificationPlan: input.verificationPlan?.trim() || null, status: input.status ?? "open", createdAt: nowIso(),
    };
    db.query("INSERT INTO epistemic_items (id, mandate_id, mandate_rev, kind, statement, evidence_ref, verification_plan, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(item.id, item.mandateId, rev, item.kind, item.statement, item.evidenceRef, item.verificationPlan, item.status, item.createdAt);
    return item;
  }

  updateEpistemicStatus(id: string, status: EpistemicStatus, evidenceRef?: string | null, mandateRev?: number | null): EpistemicItem {
    const db = this.writeConn(false);
    if (!db) throw new Error(`Epistemic item "${id}" not found.`);
    return db.transaction(() => {
      const row = db.query("SELECT * FROM epistemic_items WHERE id = ?").get(id) as EpistemicRow | null;
      if (!row) throw new Error(`Epistemic item "${id}" not found.`);
      const nextEvidence = evidenceRef === undefined ? row.evidence_ref : evidenceRef?.trim() || null;
      if (row.kind === "fact" && !nextEvidence) throw new Error("Epistemic item of kind 'fact' requires a non-empty evidenceRef.");
      const nextRev = mandateRev !== undefined ? mandateRev : (row.mandate_rev ?? null);
      db.query("UPDATE epistemic_items SET status = ?, evidence_ref = ?, mandate_rev = ? WHERE id = ?").run(status, nextEvidence, nextRev, id);
      return { ...toEpistemicItem(row), status, evidenceRef: nextEvidence, ...(nextRev != null ? { mandateRev: nextRev } : {}) };
    }).immediate();
  }

  listEpistemicItems(mandateId: string): EpistemicItem[] {
    const db = this.readConn();
    return db && hasTable(db, "epistemic_items")
      ? (db.query("SELECT * FROM epistemic_items WHERE mandate_id = ? ORDER BY created_at ASC, rowid ASC").all(mandateId) as EpistemicRow[]).map(toEpistemicItem) : [];
  }

  recordArtifacts(mandateId: string, artifacts: readonly ArtifactRecord[]): void {
    if (artifacts.length === 0) return;
    const db = this.writeConn(true)!;
    db.transaction(() => {
      const stmt = db.query("INSERT OR IGNORE INTO artifacts (mandate_id, path, sha256, byte_size, role, digest_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
      const ts = nowIso();
      for (const a of artifacts) stmt.run(mandateId, a.path, a.sha256, a.byteSize, a.role, a.digestKind ?? null, ts);
    }).immediate();
  }

  listArtifacts(mandateId: string): ArtifactRecord[] {
    const db = this.readConn();
    if (!db || !hasTable(db, "artifacts")) return [];
    const cols = this.db !== null || hasCol(db, "artifacts", "digest_kind") ? "path, sha256, byte_size, role, digest_kind" : "path, sha256, byte_size, role, NULL AS digest_kind";
    return db.query(`SELECT ${cols} FROM artifacts WHERE artifact_id IN (SELECT MAX(artifact_id) FROM artifacts WHERE mandate_id = ? GROUP BY path) ORDER BY path ASC`)
      .all(mandateId).map((row) => toArtifact(row as ArtifactRow));
  }

  saveHandoff(envelope: HandoffEnvelope): void {
    this.writeConn(true)!.query(
      [
        "INSERT OR REPLACE INTO handoffs (",
        "id, mandate_id, mandate_rev, parent_handoff_id, from_role, node_id, to_target, verdict, summary,",
        "artifacts, deleted_files, verified_facts, external_sources, verification_evidence, verification_scope,",
        "rework_category, consultations, open_risks, questions_for_user, escalation_target, feedback_for_upstream,",
        "observed_usage, transcript_path, created_at",
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ].join(" "),
    ).run(
      envelope.id, envelope.mandateId, envelope.mandateRev, envelope.parentHandoffId, envelope.fromRole, envelope.nodeId ?? null,
      envelope.toTarget, envelope.verdict, envelope.summary, JSON.stringify(envelope.artifacts),
      envelope.deletedFiles !== undefined ? JSON.stringify(envelope.deletedFiles) : null, JSON.stringify(envelope.verifiedFacts),
      envelope.externalSources?.length ? JSON.stringify(envelope.externalSources) : null,
      envelope.verificationEvidence !== undefined ? JSON.stringify(envelope.verificationEvidence) : null,
      envelope.verificationScope !== undefined ? JSON.stringify(envelope.verificationScope) : null, envelope.reworkCategory ?? null,
      envelope.consultations?.length ? JSON.stringify(envelope.consultations) : null,
      JSON.stringify(envelope.openRisks), envelope.questionsForUser !== undefined ? JSON.stringify(envelope.questionsForUser) : null,
      envelope.escalationTarget ?? null,
      envelope.feedbackForUpstream, envelope.observedUsage ? JSON.stringify(envelope.observedUsage) : null,
      envelope.transcriptPath ?? null, envelope.createdAt,
    );
  }
  getHandoff(id: string): HandoffEnvelope | null { const db = this.readConn(), row = db && hasTable(db, "handoffs") ? (db.query("SELECT * FROM handoffs WHERE id = ?").get(id) as HandoffRow | null) : null; return row ? toHandoff(row) : null; }
  getLatestHandoff(mandateId?: string): HandoffEnvelope | null { const db = this.readConn(), row = db && hasTable(db, "handoffs") ? (db.query("SELECT * FROM handoffs WHERE (? IS NULL OR mandate_id = ?) ORDER BY created_at DESC, rowid DESC LIMIT 1").get(mandateId ?? null, mandateId ?? null) as HandoffRow | null) : null; return row ? toHandoff(row) : null; }
  listHandoffs(mandateId?: string, limit?: number): HandoffEnvelope[] { const db = this.readConn(); return db && hasTable(db, "handoffs") ? (db.query("SELECT * FROM handoffs WHERE (? IS NULL OR mandate_id = ?) ORDER BY created_at DESC, rowid DESC LIMIT COALESCE(?, -1)").all(mandateId ?? null, mandateId ?? null, limit ?? null) as HandoffRow[]).map(toHandoff) : []; }
  saveJob(job: BackgroundJob): void { const db = this.writeConn(true)!; db.transaction(() => saveJobTx(db, job)).immediate(); }
  reserveBackgroundJob(job: BackgroundJob, ownerStartToken: string | null): { action: "reserved" | "reused"; job: BackgroundJob } {
    const db = this.writeConn(true)!, inputDigest = job.inputDigest ?? computeJobInputDigest(job.command, job.cwd);
    return db.transaction(() => reserveBackgroundJobTx(db, { job, ownerStartToken, inputDigest, ts: nowIso(), persistReserved: (j) => this.saveJob(j) })).immediate();
  }
  transitionJobStatus(jobId: string, expectedStatuses: readonly JobStatus[], patch: { status: JobStatus; exitCode?: number | null; endedAt?: string | null }): BackgroundJob | null {
    const db = this.writeConn(false);
    return db ? db.transaction(() => runTransitionJobStatusTx(db, jobId, expectedStatuses, patch)).immediate() : null;
  }
  getJob(jobId: string): BackgroundJob | null {
    const db = this.readConn(), row = db && hasTable(db, "jobs") ? (db.query("SELECT * FROM jobs WHERE job_id = ?").get(jobId) as JobRow | null) : null;
    return row ? toJob(row) : null;
  }
  findJobByIdempotencyKey(idempotencyKey: string, mandateId?: string | null): BackgroundJob | null {
    const db = this.readConn();
    return db ? findJobByIdempotencyKeyQuery(db, this.db !== null, idempotencyKey, mandateId) : null;
  }
  listJobs(status?: JobStatus, limit = 200): BackgroundJob[] {
    const db = this.readConn();
    return db && hasTable(db, "jobs") ? db.query("SELECT * FROM jobs WHERE (? IS NULL OR status = ?) ORDER BY started_at DESC, rowid DESC LIMIT ?")
      .all(status ?? null, status ?? null, limit > 0 ? limit : -1).map((row) => toJob(row as JobRow)) : [];
  }

  acquireProjectFlowLease(
    flowId: string, ownerPid?: number, ownerStartToken?: string | null, leaseToken?: string,
  ): { leaseToken: string; stateVersion: number } {
    const targetFlowId = flowId.trim();
    if (!targetFlowId) throw new Error("acquireProjectFlowLease requires a non-empty flowId.");
    const pid = ownerPid ?? process.pid, token = ownerStartToken !== undefined ? ownerStartToken : captureProcessStartToken(pid);
    const db = this.writeConn(true)!;
    return db.transaction(() => runAcquireProjectLeaseTx(db, this.dbPath, targetFlowId, pid, token, leaseToken, nowIso())).immediate();
  }

  acquireScopedFlowLease(
    flowId: string, mode: FlowLeaseMode, ownerPid?: number, ownerStartToken?: string | null, leaseToken?: string,
  ): { leaseToken: string; stateVersion: number; leaseKey: string } {
    const targetFlowId = flowId.trim();
    if (!targetFlowId) throw new Error("acquireScopedFlowLease requires a non-empty flowId.");
    const pid = ownerPid ?? process.pid, token = ownerStartToken !== undefined ? ownerStartToken : captureProcessStartToken(pid);
    return this.writeConn(true)!.transaction(() => runAcquireScopedLeaseTx(this.db!, this.dbPath, targetFlowId, mode, pid, token, leaseToken, nowIso())).immediate();
  }
  releaseProjectFlowLease(flowId?: string, expectedLeaseToken?: string | null): boolean {
    if (this.closed) return false;
    const db = this.writeConn(false);
    return db ? releaseScopedLeaseQuery(db, flowId, expectedLeaseToken) : false;
  }
  renewFlowLease(flowId: string, leaseToken: string, ttlMs = DEFAULT_LEASE_TTL_MS): boolean {
    if (this.closed) return false;
    const db = this.writeConn(false);
    if (!db || !hasTable(db, "project_leases")) return false;
    const ts = nowIso(), expIso = computeLeaseExpiresIso(ts, ttlMs);
    return db.query("UPDATE project_leases SET heartbeat_at = ?, expires_at = ? WHERE flow_id = ? AND lease_token = ?")
      .run(ts, expIso, flowId, leaseToken).changes > 0;
  }

  getProjectFlowLease(flowId?: string): ProjectFlowLease | null {
    const db = this.readConn();
    if (!db || !hasTable(db, "project_leases")) return null;
    const row = flowId ? findFlowLeaseRow(db, flowId) : (db.query("SELECT * FROM project_leases WHERE lease_key = 'active_flow'").get() as LeaseRow | null);
    return row && isLeaseHolderAlive(row) ? toLease(row) : null;
  }
  listActiveFlowLeases(): Array<ProjectFlowLease & { leaseKey: string }> { const db = this.readConn(); return db ? listActiveLeasesQuery(db) : []; }
  appendFlowBoardEvent(flowId: string, entry: Omit<FlowBoardEntry, "seq" | "eventId" | "flowId" | "createdAt"> & { eventId?: string; createdAt?: string }): FlowBoardEntry {
    const db = this.writeConn(false);
    if (!db || !hasTable(db, "flow_runs")) throw new Error(`Unknown flowId "${flowId}".`);
    return db.transaction(() => runAppendBoardEventTx(db, flowId, entry, nowIso())).immediate();
  }
  listFlowBoardEvents(flowId: string, opts?: { afterSeq?: number; seqs?: readonly number[]; limit?: number; target?: string; latest?: boolean }): FlowBoardEntry[] {
    const db = this.readConn(); return db ? listBoardEventsQuery(db, flowId, opts) : [];
  }

  saveFlowCheckpoint(cp: PersistedFlowCheckpoint, options?: SaveFlowCheckpointOptions): PersistedFlowCheckpoint | null {
    if (this.closed) return null;
    const db = this.writeConn(true)!;
    return db.transaction(() => runSaveFlowCheckpointTx(db, cp, options)).immediate();
  }

  appendFlowSteer(flowId: string, steer: { steerId?: string; text: string; targetRole?: string | null; source?: "user" | "coordinator"; evidenceRef?: string; createdAt?: string }): FlowUserSteer {
    const db = this.writeConn(false);
    if (!db || !hasTable(db, "flow_runs")) throw new Error(`Unknown flowId "${flowId}".`);
    return db.transaction(() => runAppendFlowSteerTx(db, flowId, steer, nowIso())).immediate();
  }

  listFlowSteers(flowId: string, opts?: { afterSeq?: number; unconsumedOnly?: boolean }): FlowUserSteer[] {
    const db = this.readConn();
    return db ? listFlowSteersQuery(db, flowId, opts) : [];
  }

  markFlowSteersConsumed(flowId: string, steerIds: readonly string[], stageId: string): number {
    const ids = [...new Set(steerIds.map((id) => id.trim()).filter(Boolean))];
    if (ids.length === 0 || this.closed) return 0;
    const db = this.writeConn(false);
    if (!db || !hasTable(db, "flow_steers")) return 0;
    return db.transaction(() => {
      const ts = nowIso();
      const stmt = db.query("UPDATE flow_steers SET consumed_at = ?, consumed_by_stage = ? WHERE flow_id = ? AND steer_id = ? AND consumed_at IS NULL");
      let count = 0;
      for (const sid of ids) count += stmt.run(ts, stageId, flowId, sid).changes;
      return count;
    }).immediate();
  }

  appendFlowCheckpointSteer(flowId: string, steer: FlowUserSteer): PersistedFlowCheckpoint {
    this.appendFlowSteer(flowId, steer);
    return this.getFlowCheckpoint(flowId)!;
  }

  cancelFlowCheckpoint(
    flowId: string, expectedLeaseToken?: string | null, guard?: { expectedStatus?: string; expectedUpdatedAt?: string | null; expectedStateVersion?: number },
  ): { cancelled: boolean; checkpoint: PersistedFlowCheckpoint | null; reason?: string } {
    const ro = this.readConn();
    if (!ro || !hasTable(ro, "flow_runs")) return { cancelled: false, checkpoint: null, reason: `Unknown flowId "${flowId}".` };
    const db = this.writeConn(false)!;
    return db.transaction(() => runCancelCheckpointTx(db, flowId, nowIso(), expectedLeaseToken, guard)).immediate();
  }

  releaseFlowOwnership(flowId?: string | null, ownerPid?: number, expectedLeaseToken?: string | null): void {
    if (this.closed) return;
    const db = this.writeConn(false);
    if (db) db.transaction(() => runReleaseFlowOwnershipTx(db, flowId, ownerPid, expectedLeaseToken)).immediate();
  }
  findFlowCheckpointByMandate(mandateId: string): PersistedFlowCheckpoint | null {
    const db = this.readConn();
    return db ? findFlowCheckpointByMandateQuery(db, mandateId) : null;
  }
  updateFlowRunGoal(flowId: string, nextGoal: string): PersistedFlowCheckpoint | null {
    if (this.closed) return null;
    const db = this.writeConn(false);
    return db ? db.transaction(() => runUpdateFlowGoalTx(db, flowId, nextGoal, nowIso())).immediate() : null;
  }
  listOpenActionableCheckpoints(): PersistedFlowCheckpoint[] { const db = this.readConn(); return db ? listOpenActionableCheckpointsQuery(db) : []; }
  recordFlowSettlementOutbox(flowId: string, settlementKey: string, report: string, originSessionId?: string | null, waitingGuard?: WaitingGuardPatch): void {
    const db = !this.closed ? this.writeConn(false) : null;
    if (!db) return;
    db.transaction(() => enqueueSettlementOutboxTx(db, { flowId, status: "completed", settlementKey, reportText: report, ...(originSessionId ? { recipientSessionIds: [originSessionId] } : {}), ...(waitingGuard ? { waitingGuard } : {}), ts: nowIso() })).immediate();
  }
  markFlowSettlementDelivered(flowId: string, settlementKey: string, recipientSessionId?: string | null, waitingGuard?: WaitingGuardPatch): void {
    const db = !this.closed ? this.writeConn(false) : null;
    if (db) db.transaction(() => confirmOutboxDeliveredTx(db, { items: [{ flowId, settlementKey, recipientSessionId }], ts: nowIso(), ...(waitingGuard ? { waitingGuard } : {}) })).immediate();
  }
  claimUndeliveredOutbox(
    sessionId: string | null | undefined,
    claimerId: string,
    startToken?: string | null,
    opts?: { nonBlocking?: boolean },
  ): OutboxRecord[] {
    if (this.closed) return [];
    const ro = this.readConn();
    if (!ro) return [];
    if (hasTable(ro, "flow_settlement_outbox")) {
      if (listUndeliveredOutboxQuery(ro, sessionId).length === 0) return [];
    } else if (hasTable(ro, "flow_runs") && hasCol(ro, "flow_runs", "settled_event_key")) {
      const legacy = ro.query(
        "SELECT 1 FROM flow_runs WHERE settled_event_key IS NOT NULL AND settled_report_text IS NOT NULL AND (delivered_event_key IS NULL OR delivered_event_key != settled_event_key) LIMIT 1",
      ).get();
      if (!legacy) return [];
    } else {
      return [];
    }
    const db = this.writeConn(false, opts?.nonBlocking ? 25 : 5000);
    if (!db) return [];
    const tok = startToken !== undefined ? startToken : captureProcessStartToken(process.pid);
    if (opts?.nonBlocking) {
      db.exec("PRAGMA busy_timeout = 25");
      try {
        return db.transaction(() => claimUndeliveredOutboxTx(db, { sessionId, claimerId, pid: process.pid, startToken: tok, ts: nowIso() })).immediate();
      } finally {
        try { db.exec("PRAGMA busy_timeout = 5000"); } catch {}
      }
    }
    return db.transaction(() => claimUndeliveredOutboxTx(db, { sessionId, claimerId, pid: process.pid, startToken: tok, ts: nowIso() })).immediate();
  }
  private runOutboxWrite<T>(nonBlocking: boolean | undefined, fallback: T, fn: (db: Database) => T): T {
    if (this.closed) return fallback;
    const db = this.writeConn(false, nonBlocking ? 25 : 5000);
    if (!db) return fallback;
    if (!nonBlocking) return db.transaction(() => fn(db)).immediate();
    db.exec("PRAGMA busy_timeout = 25");
    try { return db.transaction(() => fn(db)).immediate(); } finally { try { db.exec("PRAGMA busy_timeout = 5000"); } catch {} }
  }
  confirmOutboxDelivered(claimerId: string, items: ReadonlyArray<{ flowId: string; settlementKey: string; recipientSessionId?: string | null }>, waitingGuard?: WaitingGuardPatch, opts?: { nonBlocking?: boolean }): number {
    return this.runOutboxWrite(opts?.nonBlocking, 0, (db) => confirmOutboxDeliveredTx(db, { claimerId, items, ts: nowIso(), ...(waitingGuard ? { waitingGuard } : {}) }));
  }
  releaseOutboxClaim(claimerId: string, items?: ReadonlyArray<{ flowId: string; settlementKey: string; recipientSessionId: string }>, opts?: { nonBlocking?: boolean }): number {
    return this.runOutboxWrite(opts?.nonBlocking, 0, (db) => releaseOutboxClaimTx(db, { claimerId, items }));
  }
  listUndeliveredSettlements(sessionId?: string | null): UndeliveredSettlementRecord[] {
    const db = this.readConn();
    return db ? listUndeliveredOutboxQuery(db, sessionId).map((r) => ({ flowId: r.flowId, settlementKey: r.settlementKey, report: r.report, originSessionId: r.recipientSessionId, updatedAt: r.createdAt })) : [];
  }
  commitWaitingResumeReply(flowId: string, opts: { steer?: { steerId?: string; text: string; targetRole?: string | null; createdAt?: string }; consumedTurnKey?: string | null }): { steer?: FlowUserSteer } {
    const db = this.writeConn(false);
    if (!db || !hasTable(db, "flow_runs")) throw new Error(`Unknown flowId "${flowId}".`);
    return db.transaction(() => commitWaitingResumeReplyTx(db, { flowId, ...opts, ts: nowIso() })).immediate();
  }

  getFlowCheckpoint(flowId: string): PersistedFlowCheckpoint | null {
    const db = this.readConn(), row = db && hasTable(db, "flow_runs") ? (db.query("SELECT * FROM flow_runs WHERE flow_id = ?").get(flowId) as Record<string, unknown> | null) : null;
    return row && db ? toFlowCheckpoint(row, listFlowSteersQuery(db, flowId)) : null;
  }
  reclaimDeadCheckpoint(flowId: string): PersistedFlowCheckpoint | null {
    const ro = this.readConn();
    if (!ro || !hasTable(ro, "flow_runs")) return null;
    const peek = ro.query("SELECT status, owner_pid, owner_start_token FROM flow_runs WHERE flow_id = ?").get(flowId) as { status: string; owner_pid: number | null; owner_start_token: string | null } | null;
    if (!peek) return null;
    if (peek.status !== "running" || (peek.owner_pid != null && isProcessAliveWithToken(peek.owner_pid, peek.owner_start_token))) return this.getFlowCheckpoint(flowId);
    const db = this.writeConn(false);
    return db ? db.transaction(() => runReclaimDeadCheckpointTx(db, flowId, nowIso())).immediate() : this.getFlowCheckpoint(flowId);
  }
  getLatestFlowCheckpoint(): PersistedFlowCheckpoint | null {
    const db = this.readConn(), row = db && hasTable(db, "flow_runs") ? (db.query("SELECT * FROM flow_runs ORDER BY updated_at DESC, rowid DESC LIMIT 1").get() as Record<string, unknown> | null) : null;
    return row && db ? toFlowCheckpoint(row, listFlowSteersQuery(db, String(row.flow_id))) : null;
  }
  listFlowCheckpoints(limit = 50): PersistedFlowCheckpoint[] {
    const db = this.readConn();
    if (!db || !hasTable(db, "flow_runs")) return [];
    const rows = db.query("SELECT * FROM flow_runs ORDER BY updated_at DESC, rowid DESC LIMIT ?")
      .all(limit > 0 ? limit : -1) as Array<Record<string, unknown>>;
    const steersByFlow = listFlowSteersBatchQuery(db, rows.map((r) => String(r.flow_id)));
    return rows.map((r) => toFlowCheckpoint(r, steersByFlow.get(String(r.flow_id))));
  }
  getFlowRunsRevision(): string {
    const db = this.readConn();
    if (!db || !hasTable(db, "flow_runs")) return "0::0";
    const verExpr = this.db !== null || hasCol(db, "flow_runs", "state_version")
      ? "COALESCE(SUM(COALESCE(state_version, 0)), 0)"
      : "0";
    const r = db.query(
      `SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), '') AS u, ${verExpr} AS v FROM flow_runs`,
    ).get() as { c: number; u: string; v: number } | null;
    return r ? `${r.c}:${r.u}:${r.v}` : "0::0";
  }
  private summarySelectClause(db: Database): string {
    const hasFullCols = this.db !== null || hasCol(db, "flow_runs", "cancelled_from_status");
    if (!hasFullCols) return "*";
    return [
      "flow_id, mandate_id, goal, cwd, role_chain, status, current_index, repair_round, last_handoff_id,",
      "max_repair_rounds, snapshot_json, updated_at, owner_pid, owner_start_token, lease_token, state_version,",
      "next_stage_seq, last_rejection_sig, user_steers, NULL AS graph_spec_json, NULL AS machine_state_json,",
      "lease_mode, has_pending_verification, verified_source_flow_id, origin_session_id, reviser_session_ids,",
      "waiting_question_key, waiting_user_msg_count, waiting_last_user_turn_key, waiting_consumed_turn_key, cancelled_from_status",
    ].join(" ");
  }
  listFlowSummaryCheckpoints(limit = 20): PersistedFlowCheckpoint[] {
    const db = this.readConn();
    if (!db || !hasTable(db, "flow_runs")) return [];
    const lim = limit > 0 ? limit : 20;
    const rows = db.query(
      `SELECT ${this.summarySelectClause(db)} FROM flow_runs WHERE status IN ('running', 'waiting_input', 'interrupted', 'failed') `
      + `OR flow_id IN (SELECT flow_id FROM flow_runs ORDER BY updated_at DESC, rowid DESC LIMIT ?) `
      + "ORDER BY updated_at DESC, rowid DESC",
    ).all(lim) as Array<Record<string, unknown>>;
    const steersByFlow = listFlowSteersBatchQuery(db, rows.map((r) => String(r.flow_id)));
    return rows.map((r) => toFlowCheckpoint(r, steersByFlow.get(String(r.flow_id))));
  }
  searchFlowCheckpoints(query: string, limit = 200): PersistedFlowCheckpoint[] {
    const q = query.trim().toLowerCase();
    if (!q) return this.listFlowSummaryCheckpoints(limit);
    const db = this.readConn();
    if (!db || !hasTable(db, "flow_runs")) return [];
    const pat = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
    const rows = db.query(
      `SELECT ${this.summarySelectClause(db)} FROM flow_runs `
      + `WHERE LOWER(flow_id) LIKE ? ESCAPE '\\' OR LOWER(goal) LIKE ? ESCAPE '\\' OR LOWER(status) LIKE ? ESCAPE '\\' OR LOWER(role_chain) LIKE ? ESCAPE '\\' `
      + "ORDER BY updated_at DESC, rowid DESC LIMIT ?",
    ).all(pat, pat, pat, pat, limit > 0 ? limit : 200) as Array<Record<string, unknown>>;
    const steersByFlow = listFlowSteersBatchQuery(db, rows.map((r) => String(r.flow_id)));
    return rows.map((r) => toFlowCheckpoint(r, steersByFlow.get(String(r.flow_id))));
  }
}
