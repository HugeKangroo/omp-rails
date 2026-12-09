import { jobSignalTarget, readJobExit } from "./job-process.ts";
import { recordDiagnostic } from "./diagnostics.ts";
import { hashFileSync } from "./fs.ts";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { BackgroundJob, JobStatus } from "./types.ts";
import { hasCol, hasTable, isProcessAliveWithToken, type JobRow, toJob } from "./store-schema.ts";

export const JOB_RESERVATION_GRACE_MS = 15_000;

export class JobIdempotencyConflictError extends Error {
  readonly idempotencyKey: string; readonly existingJobId: string; readonly existingCommand: string;
  readonly existingCwd: string; readonly requestedCommand: string; readonly requestedCwd: string;
  constructor(input: { idempotencyKey: string; existingJobId: string; existingCommand: string; existingCwd: string; requestedCommand: string; requestedCwd: string }) {
    super(`Background job idempotencyKey "${input.idempotencyKey}" already bound to job "${input.existingJobId}" with different command/cwd/inputs ("${input.existingCommand}" in ${input.existingCwd} vs requested "${input.requestedCommand}" in ${input.requestedCwd}). Use a new idempotencyKey for revised inputs.`);
    this.name = "JobIdempotencyConflictError"; this.idempotencyKey = input.idempotencyKey; this.existingJobId = input.existingJobId;
    this.existingCommand = input.existingCommand; this.existingCwd = input.existingCwd; this.requestedCommand = input.requestedCommand; this.requestedCwd = input.requestedCwd;
  }
}

const MAX_INPUT_HASH_BYTES = 2 * 1024 * 1024;
const SCRIPT_EXT_RE = /\.(?:py|sh|bash|zsh|js|mjs|cjs|ts|rb)$/i;
const WRITE_LINE_RE = /(?:\.write_(?:text|bytes)|writeFile|>>?|\bopen\([^)]*['"][wa])/i;

function hashWorkspaceFile(absPath: string): string | null {
  return hashFileSync(absPath, MAX_INPUT_HASH_BYTES)?.sha256 ?? null;
}

const DEST_LAST_VERBS = new Set(["cp", "mv", "install", "ln"]);
const MANIFEST_EXT_RE = /\.(?:json|ya?ml|toml|txt|cfg|ini|list|env)$/i;
const DYNAMIC_SCAN_RE = /\b(?:os\.listdir|os\.walk|glob\.glob|rglob|readdir(?:Sync)?|scandir)\b/i;
const MAX_TRACKED_JOB_INPUTS = 512;

function collectCommandInputFileDigests(command: string, cwd: string, declaredInputPaths?: readonly string[]): { files: Array<{ path: string; digest: string }>; unbounded: boolean } {
  const root = path.resolve(cwd);
  const skipNext = new Set([">", ">>", "1>", "1>>", "2>", "2>>", "&>", "-o", "--output", "-t", "--target-directory"]);
  const seen = new Map<string, string>(), scriptFiles: string[] = [], written = new Set<string>();
  let unbounded = false;
  const tryAddSingle = (clean: string, baseDir = root): string | null => {
    const abs = path.resolve(baseDir, clean);
    const rel = path.relative(root, abs).replaceAll(path.sep, "/");
    if (!rel || rel.startsWith("../") || rel === ".." || rel.startsWith(".omp-enhance/")) return null;
    if (seen.has(rel)) return abs;
    const dig = hashWorkspaceFile(abs);
    if (!dig) return null;
    if (seen.size >= MAX_TRACKED_JOB_INPUTS) { unbounded = true; return abs; }
    seen.set(rel, dig);
    return abs;
  };
  const tryAdd = (raw: string, baseDir = root): string | null => {
    const clean = raw.replace(/^["']|["']$/g, "").replace(/^[a-zA-Z_][a-zA-Z0-9_]*=/, "");
    if (!clean || clean.startsWith("-") || clean.includes("://")) return null;
    if (/[*?[\]]/.test(clean) && !path.isAbsolute(clean) && !clean.startsWith("..")) {
      try {
        const matches = [...new Bun.Glob(clean).scanSync({ cwd: baseDir, onlyFiles: true })].sort();
        if (matches.length === 0) { seen.set(`glob:${clean}`, "empty"); return null; }
        let last: string | null = null;
        for (const m of matches) { last = tryAddSingle(m, baseDir) ?? last; if (unbounded) break; }
        return last;
      } catch { return null; }
    }
    return tryAddSingle(clean, baseDir);
  };
  for (const dep of declaredInputPaths ?? []) if (dep.trim()) tryAdd(dep.trim());
  for (const seg of command.split(/(?:\|\||&&|[;|])/)) {
    const segTokens = seg.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? [];
    const filtered: string[] = [];
    let skip = false, hasTargetDirFlag = false;
    for (const tok of segTokens) {
      if (tok === "-t" || tok === "--target-directory" || tok.startsWith("--target-directory=")) hasTargetDirFlag = true;
      if (skip) { skip = false; continue; }
      if (skipNext.has(tok)) { skip = true; continue; }
      if (/^(?:1|2|&)?>>?/.test(tok)) continue;
      filtered.push(tok);
    }
    let verbIdx = filtered.findIndex((t) => !/^[a-zA-Z_][a-zA-Z0-9_]*=/.test(t));
    if (verbIdx >= 0 && (filtered[verbIdx] === "env" || filtered[verbIdx] === "command" || filtered[verbIdx] === "nohup")) verbIdx += 1;
    const verb = verbIdx >= 0 ? path.basename(filtered[verbIdx]!.replace(/^["']|["']$/g, "")) : "";
    let excludeIdx = -1;
    if (DEST_LAST_VERBS.has(verb) && !hasTargetDirFlag) {
      const posIndices = filtered.map((t, i) => (i > verbIdx && !t.replace(/^["']|["']$/g, "").startsWith("-") ? i : -1)).filter((i) => i >= 0);
      if (posIndices.length >= 2) excludeIdx = posIndices.at(-1)!;
    }
    for (let i = 0; i < filtered.length; i++) {
      if (i === excludeIdx) continue;
      const abs = tryAdd(filtered[i]!);
      if (abs && SCRIPT_EXT_RE.test(abs)) scriptFiles.push(abs);
    }
  }
  for (const sf of scriptFiles.slice(0, 16)) {
    try {
      if (statSync(sf).size > 65_536) continue;
      const raw = readFileSync(sf, "utf8");
      if (!declaredInputPaths?.length && DYNAMIC_SCAN_RE.test(raw)) unbounded = true;
      const lines = raw.split("\n"), scriptDir = path.dirname(sf);
      for (const line of lines) if (WRITE_LINE_RE.test(line)) for (const m of line.matchAll(/["']([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})["']/g)) written.add(m[1]!.replace(/^\.\//, ""));
      for (const line of lines) {
        if (WRITE_LINE_RE.test(line)) continue;
        for (const m of line.matchAll(/["']([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})["']/g)) {
          const cand = m[1]!.replace(/^\.\//, "");
          if (!written.has(cand)) tryAdd(cand, scriptDir) ?? tryAdd(cand, root);
        }
      }
    } catch (error) { recordDiagnostic("jobs:input_scan", `Failed scanning script ${sf}`, { cwd: root, error }); }
  }
  // Transitive scan (up to depth 2) for workspace paths referenced inside manifest/config inputs (e.g. manifest.json -> subtitles.txt), ignoring output keys.
  const MANIFEST_OUTPUT_KEY_RE = /^(?:output|out|out_?file|output_?path|dest(?:ination)?|target|report|artifact|log_?file|log|result)(?:_?(?:file|path|dir|video|audio|image|csv|json|txt))?$/i;
  const PATH_IN_VAL_RE = /(?:^|[\s"'`=:(\[,])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z0-9]{1,8})(?=$|[\s"'`,;\])])/g;
  const scannedManifests = new Set<string>();
  for (let depth = 0; depth < 2 && !unbounded; depth++) {
    const frontier = [...seen.keys()].filter((rel) => !rel.startsWith("glob:") && MANIFEST_EXT_RE.test(rel) && !scannedManifests.has(rel)).slice(0, 64);
    if (frontier.length === 0) break;
    for (const rel of frontier) {
      scannedManifests.add(rel);
      const abs = path.join(root, rel);
      try {
        if (statSync(abs).size > 65_536) continue;
        const body = readFileSync(abs, "utf8"), dir = path.dirname(abs);
        const scanVal = (s: string, isOutput: boolean): void => {
          for (const m of s.matchAll(PATH_IN_VAL_RE)) {
            const cand = m[1]!.replace(/^\.\//, "");
            if (isOutput) written.add(cand);
            else if (!written.has(cand)) tryAdd(cand, dir) ?? tryAdd(cand, root);
            if (unbounded) break;
          }
        };
        let parsedJson: unknown;
        if (rel.toLowerCase().endsWith(".json")) { try { parsedJson = JSON.parse(body); } catch (error) { recordDiagnostic("jobs:manifest", `Non-JSON manifest ${rel}`, { cwd: root, error }); } }
        if (parsedJson !== undefined) {
          const walkJson = (node: unknown, outCtx: boolean, d = 0): void => {
            if (d > 8 || unbounded || node == null) return;
            if (typeof node === "string") { scanVal(node, outCtx); return; }
            if (Array.isArray(node)) { for (const it of node) walkJson(it, outCtx, d + 1); return; }
            if (typeof node === "object") for (const [k, v] of Object.entries(node as Record<string, unknown>)) walkJson(v, outCtx || MANIFEST_OUTPUT_KEY_RE.test(k.trim()), d + 1);
          };
          walkJson(parsedJson, false);
        } else {
          for (const ln of body.split(/\r?\n/)) {
            const km = /^\s*["']?([A-Za-z0-9_.-]+)["']?\s*[:=]/.exec(ln);
            scanVal(ln, Boolean(km && MANIFEST_OUTPUT_KEY_RE.test(km[1]!)));
            if (unbounded) break;
          }
        }
      } catch (error) { recordDiagnostic("jobs:manifest", `Failed scanning manifest ${rel}`, { cwd: root, error }); }
    }
  }
  return { files: [...seen.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([p, digest]) => ({ path: p, digest })), unbounded };
}

export function computeJobInputDigest(command: string, cwd: string, declaredInputPaths?: readonly string[]): string {
  const { files: inputFiles, unbounded } = collectCommandInputFileDigests(command, cwd, declaredInputPaths);
  if (unbounded) return `unbounded:${randomUUID()}`;
  return createHash("sha256")
    .update(JSON.stringify({ command: command.trim(), cwd: path.resolve(cwd), ...(inputFiles.length > 0 ? { inputFiles } : {}) }))
    .digest("hex");
}

export function isLiveJobReservation(
  job: Pick<BackgroundJob, "status" | "pid" | "ownerPid" | "ownerStartToken" | "startedAt">,
  nowMs = Date.now(),
): boolean {
  if (job.status !== "running" || job.pid !== 0 || !job.ownerPid) return false;
  const startedMs = Date.parse(job.startedAt);
  if (Number.isFinite(startedMs) && nowMs - startedMs > JOB_RESERVATION_GRACE_MS) return false;
  return job.ownerPid === process.pid || isProcessAliveWithToken(job.ownerPid, job.ownerStartToken ?? null);
}

export function bindJobExecutionTree(db: Database, job: BackgroundJob, fingerprint: string) {
  return db.query(`UPDATE jobs SET execution_tree_fingerprint = ?
    WHERE job_id = ? AND pid = ? AND status = 'running' AND cancel_requested_at IS NULL AND execution_tree_fingerprint IS NULL`)
    .run(fingerprint, job.jobId, job.pid).changes === 1;
}

export function listJobs(db: Database | null, status: JobStatus | undefined, limit: number): BackgroundJob[] {
  if (!db || !hasTable(db, "jobs")) return [];
  const lim = limit > 0 ? limit : -1;
  const rows = status !== undefined
    ? db.query("SELECT * FROM jobs WHERE status = ? ORDER BY started_at DESC, rowid DESC LIMIT ?").all(status, lim)
    : db.query("SELECT * FROM jobs ORDER BY started_at DESC, rowid DESC LIMIT ?").all(lim);
  return (rows as JobRow[]).map(toJob);
}

export function saveJobTx(db: Database, job: BackgroundJob): void {
  const hasCancellation = hasCol(db, "jobs", "cancel_requested_at");
  const hasTree = hasCol(db, "jobs", "execution_tree_fingerprint");
  if (job.status === "running" && job.pid > 0) {
    // Normal PID publication leaves the cancellation column untouched.
    const cancel = hasCancellation && job.cancelRequestedAt != null ? ", cancel_requested_at = ?" : "";
    const committed = db.query(
      `UPDATE jobs SET pid = ?, pgid = ?, process_start_token = ?, input_digest = COALESCE(?, input_digest), started_at = ?${cancel}
       WHERE job_id = ? AND status = 'running' AND (pid = 0 OR pid = ?)
         AND (? IS NULL OR owner_pid IS NULL OR owner_pid = ?)
         AND (? IS NULL OR owner_start_token IS NULL OR owner_start_token = ?)`,
    ).run(
      job.pid, job.pgid, job.processStartToken ?? null, job.inputDigest ?? null, job.startedAt,
      ...(cancel ? [job.cancelRequestedAt!] : []),
      job.jobId, job.pid, job.ownerPid ?? null, job.ownerPid ?? null, job.ownerStartToken ?? null, job.ownerStartToken ?? null,
    );
    if (committed.changes > 0 || db.query("SELECT 1 FROM jobs WHERE job_id = ?").get(job.jobId)) return;
  }
  const existing = db.query("SELECT * FROM jobs WHERE job_id = ?").get(job.jobId) as JobRow | null;
  const fields = {
    job_id: job.jobId, mandate_id: job.mandateId, hypothesis_id: job.hypothesisId,
    idempotency_key: job.idempotencyKey ?? null, command: job.command, cwd: job.cwd, pid: job.pid, pgid: job.pgid,
    owner_pid: job.ownerPid ?? null, owner_start_token: job.ownerStartToken ?? null,
    process_start_token: job.processStartToken ?? null, input_digest: job.inputDigest ?? null,
    log_path: job.logPath, exit_file_path: job.exitFilePath, status: job.status,
    exit_code: job.exitCode, started_at: job.startedAt, ended_at: job.endedAt,
    ...(hasCol(db, "jobs", "mandate_rev") ? { mandate_rev: job.mandateRev ?? existing?.mandate_rev ?? null } : {}),
    ...(hasCol(db, "jobs", "terminal_tree_fingerprint")
      ? { terminal_tree_fingerprint: (existing ? existing.terminal_tree_fingerprint : job.terminalTreeFingerprint) ?? null } : {}),
    ...(hasTree ? { execution_tree_fingerprint: (existing ? existing.execution_tree_fingerprint : job.executionTreeFingerprint) ?? null } : {}),
    ...(hasCancellation ? { cancel_requested_at: job.cancelRequestedAt ?? existing?.cancel_requested_at ?? null } : {}),
  };
  const columns = Object.keys(fields);
  db.query(`INSERT OR REPLACE INTO jobs (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
    .run(...Object.values(fields));
}

export function runTransitionJobStatusTx(
  db: Database, jobId: string, expectedStatuses: readonly JobStatus[],
  patch: { status: JobStatus; exitCode?: number | null; endedAt?: string | null; cancelRequestedAt?: string; terminalTreeFingerprint?: string },
): BackgroundJob | null {
  const row = db.query("SELECT * FROM jobs WHERE job_id = ?").get(jobId) as JobRow | null;
  if (!row) return null;
  if (!expectedStatuses.includes(row.status)) return toJob(row);
  const nextExit = patch.exitCode === undefined ? row.exit_code : patch.exitCode, nextEnded = patch.endedAt === undefined ? row.ended_at : patch.endedAt;
  row.cancel_requested_at = patch.cancelRequestedAt ?? row.cancel_requested_at ?? null;
  row.terminal_tree_fingerprint ??= patch.terminalTreeFingerprint ?? null;
  db.query(`UPDATE jobs SET status = ?, exit_code = ?, ended_at = ?, cancel_requested_at = ?, terminal_tree_fingerprint = ? WHERE job_id = ?`)
    .run(patch.status, nextExit, nextEnded, row.cancel_requested_at, row.terminal_tree_fingerprint, jobId);
  return toJob({ ...row, status: patch.status, exit_code: nextExit, ended_at: nextEnded });
}

export function findJobByIdempotencyKeyQuery(db: Database, hasFullSchema: boolean, idempotencyKey: string, mandateId?: string | null): BackgroundJob | null {
  const key = idempotencyKey.trim();
  if (!key || !hasTable(db, "jobs") || !(hasFullSchema || hasCol(db, "jobs", "idempotency_key"))) return null;
  const row = db.query("SELECT * FROM jobs WHERE idempotency_key = ? AND (? IS NULL OR mandate_id = ?) ORDER BY CASE status WHEN 'cancelling' THEN 0 WHEN 'running' THEN 0 WHEN 'completed' THEN 1 ELSE 2 END, started_at DESC, rowid DESC LIMIT 1").get(key, mandateId ?? null, mandateId ?? null) as JobRow | null;
  return row ? toJob(row) : null;
}

export function reserveBackgroundJobTx(
  db: Database,
  input: {
    job: BackgroundJob;
    ownerStartToken: string | null;
    inputDigest: string | null;
    ts: string;
    persistReserved?: (job: BackgroundJob) => void;
  },
): { action: "reserved" | "reused"; job: BackgroundJob } {
  const key = input.job.idempotencyKey?.trim() || null, nowMs = Date.parse(input.ts) || Date.now();
  if (key) {
    const reqDigest = input.inputDigest ?? computeJobInputDigest(input.job.command, input.job.cwd);
    const rows = db.query("SELECT * FROM jobs WHERE idempotency_key = ? AND (? IS NULL OR mandate_id = ?) AND status IN ('running', 'cancelling', 'completed') ORDER BY CASE status WHEN 'cancelling' THEN 0 WHEN 'running' THEN 0 ELSE 1 END, started_at DESC, rowid DESC").all(key, input.job.mandateId ?? null, input.job.mandateId ?? null) as JobRow[];
    for (const rawRow of rows) {
      let existing = toJob(rawRow);
      if (existing.status === "cancelling") throw new Error(`Job ${existing.jobId} is still cancelling. Reconcile before starting it again.`);
      if (existing.status === "running" && !jobSignalTarget(existing)) {
        const receipt = readJobExit(existing);
        if (receipt) {
          existing = runTransitionJobStatusTx(db, existing.jobId, ["running"], {
            ...receipt, status: receipt.exitCode === 0 ? "completed" : "failed", endedAt: receipt.endedAt ?? input.ts,
          })!;
        } else if (existing.pid === 0) {
          if (!isLiveJobReservation(existing, nowMs)) { db.query("UPDATE jobs SET status = 'failed', ended_at = ? WHERE job_id = ?").run(input.ts, existing.jobId); existing = { ...existing, status: "failed", endedAt: input.ts }; }
        } else if (!isProcessAliveWithToken(existing.pid, existing.processStartToken ?? null)) {
          db.query("UPDATE jobs SET status = 'unknown', ended_at = ? WHERE job_id = ?").run(input.ts, existing.jobId);
          existing = { ...existing, status: "unknown", endedAt: input.ts };
        }
      }
      if (existing.status === "running" || existing.status === "completed") {
        const existingDigest = existing.inputDigest || computeJobInputDigest(existing.command, existing.cwd);
        const unbounded = reqDigest.startsWith("unbounded:") || existingDigest.startsWith("unbounded:");
        const sameRev = input.job.mandateRev === undefined || existing.mandateRev === undefined || existing.mandateRev === input.job.mandateRev;
        if (!unbounded && existingDigest === reqDigest && sameRev) return { action: "reused", job: { ...existing, reused: true } };
        if (unbounded && sameRev && existing.command.trim() === input.job.command.trim() && path.resolve(existing.cwd) === path.resolve(input.job.cwd)) {
          if (existing.status === "running") return { action: "reused", job: { ...existing, reused: true } };
          continue;
        }
        throw new JobIdempotencyConflictError({ idempotencyKey: key, existingJobId: existing.jobId, existingCommand: existing.command, existingCwd: existing.cwd, requestedCommand: input.job.command, requestedCwd: input.job.cwd });
      }
    }
  }
  const reserved: BackgroundJob = { ...input.job, idempotencyKey: key, ownerStartToken: input.ownerStartToken, inputDigest: input.inputDigest };
  if (input.persistReserved) input.persistReserved(reserved); else saveJobTx(db, reserved);
  return { action: "reserved", job: reserved };
}
