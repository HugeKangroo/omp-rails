import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { BackgroundJob, JobStatus } from "./types.ts";
import { hasCol, hasTable, isProcessAliveWithToken, type JobRow, toJob } from "./store-schema.ts";

export const JOB_RESERVATION_GRACE_MS = 15_000;

export class JobIdempotencyConflictError extends Error {
  readonly idempotencyKey: string;
  readonly existingJobId: string;
  readonly existingCommand: string;
  readonly existingCwd: string;
  readonly requestedCommand: string;
  readonly requestedCwd: string;

  constructor(input: {
    idempotencyKey: string; existingJobId: string; existingCommand: string; existingCwd: string;
    requestedCommand: string; requestedCwd: string;
  }) {
    super(
      `Background job idempotencyKey "${input.idempotencyKey}" already bound to job "${input.existingJobId}" with different command/cwd/inputs ("${input.existingCommand}" in ${input.existingCwd} vs requested "${input.requestedCommand}" in ${input.requestedCwd}). Use a new idempotencyKey for revised inputs.`,
    );
    this.name = "JobIdempotencyConflictError";
    this.idempotencyKey = input.idempotencyKey;
    this.existingJobId = input.existingJobId;
    this.existingCommand = input.existingCommand;
    this.existingCwd = input.existingCwd;
    this.requestedCommand = input.requestedCommand;
    this.requestedCwd = input.requestedCwd;
  }
}

const MAX_INPUT_HASH_BYTES = 2 * 1024 * 1024;
const SCRIPT_EXT_RE = /\.(?:py|sh|bash|zsh|js|mjs|cjs|ts|rb)$/i;
const WRITE_LINE_RE = /(?:\.write_(?:text|bytes)|writeFile|>>?|\bopen\([^)]*['"][wa])/i;

function hashWorkspaceFile(absPath: string): string | null {
  try {
    const st = statSync(absPath);
    if (!st.isFile()) return null;
    if (st.size <= MAX_INPUT_HASH_BYTES) return createHash("sha256").update(readFileSync(absPath)).digest("hex");
    return `stat:${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch { return null; }
}

function collectCommandInputFileDigests(command: string, cwd: string): Array<{ path: string; digest: string }> {
  const root = path.resolve(cwd);
  const rawTokens = command.match(/"[^"]*"|'[^']*'|[^\s;|&]+/g) ?? [];
  const skipNext = new Set([">", ">>", "1>", "1>>", "2>", "2>>", "&>", "-o", "--output"]);
  const seen = new Map<string, string>();
  const scriptFiles: string[] = [];
  const tryAdd = (raw: string, baseDir = root): string | null => {
    const clean = raw.replace(/^["']|["']$/g, "").replace(/^[a-zA-Z_][a-zA-Z0-9_]*=/, "");
    if (!clean || clean.startsWith("-") || clean.includes("://")) return null;
    const abs = path.resolve(baseDir, clean);
    const rel = path.relative(root, abs).replaceAll(path.sep, "/");
    if (!rel || rel.startsWith("../") || rel === ".." || rel.startsWith(".omp-enhance/")) return null;
    if (seen.has(rel)) return abs;
    const dig = hashWorkspaceFile(abs);
    if (!dig) return null;
    seen.set(rel, dig);
    return abs;
  };
  let skip = false;
  for (const tok of rawTokens) {
    if (skip) { skip = false; continue; }
    if (skipNext.has(tok)) { skip = true; continue; }
    if (/^(?:1|2|&)?>>?/.test(tok)) continue;
    const abs = tryAdd(tok);
    if (abs && SCRIPT_EXT_RE.test(abs)) scriptFiles.push(abs);
  }
  for (const sf of scriptFiles.slice(0, 4)) {
    try {
      if (statSync(sf).size > 65_536) continue;
      const lines = readFileSync(sf, "utf8").split("\n");
      const written = new Set<string>();
      for (const line of lines) {
        if (WRITE_LINE_RE.test(line)) {
          for (const m of line.matchAll(/["']([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})["']/g)) written.add(m[1]!.replace(/^\.\//, ""));
        }
      }
      const scriptDir = path.dirname(sf);
      for (const line of lines) {
        if (WRITE_LINE_RE.test(line)) continue;
        for (const m of line.matchAll(/["']([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})["']/g)) {
          const cand = m[1]!.replace(/^\.\//, "");
          if (!written.has(cand)) tryAdd(cand, scriptDir) ?? tryAdd(cand, root);
        }
      }
    } catch {}
  }
  return [...seen.entries()].sort(([a], [b]) => a.localeCompare(b)).slice(0, 16).map(([p, digest]) => ({ path: p, digest }));
}

export function computeJobInputDigest(command: string, cwd: string): string {
  const inputFiles = collectCommandInputFileDigests(command, cwd);
  return createHash("sha256")
    .update(JSON.stringify({ command: command.trim(), cwd: path.resolve(cwd), ...(inputFiles.length > 0 ? { inputFiles } : {}) }))
    .digest("hex");
}

function readExitFileCodeSync(exitFilePath: string): number | null {
  if (!existsSync(exitFilePath)) return null;
  try {
    const raw = readFileSync(exitFilePath, "utf8").trim();
    if (!raw) return null;
    const code = Number.parseInt(raw, 10);
    return Number.isNaN(code) ? null : code;
  } catch { return null; }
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

export function saveJobTx(db: Database, job: BackgroundJob): void {
  db.query(
    "INSERT OR REPLACE INTO jobs (job_id, mandate_id, hypothesis_id, idempotency_key, command, cwd, pid, pgid, owner_pid, owner_start_token, process_start_token, input_digest, log_path, exit_file_path, status, exit_code, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    job.jobId, job.mandateId, job.hypothesisId, job.idempotencyKey ?? null, job.command, job.cwd,
    job.pid, job.pgid, job.ownerPid ?? null, job.ownerStartToken ?? null, job.processStartToken ?? null,
    job.inputDigest ?? null, job.logPath, job.exitFilePath, job.status, job.exitCode, job.startedAt, job.endedAt,
  );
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

export function findJobByIdempotencyKeyQuery(
  db: Database,
  hasFullSchema: boolean,
  idempotencyKey: string,
  mandateId?: string | null,
): BackgroundJob | null {
  const key = idempotencyKey.trim();
  if (!key || !hasTable(db, "jobs") || !(hasFullSchema || hasCol(db, "jobs", "idempotency_key"))) return null;
  const row = db.query(
    "SELECT * FROM jobs WHERE idempotency_key = ? AND (? IS NULL OR mandate_id = ?) ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'completed' THEN 1 ELSE 2 END, started_at DESC, rowid DESC LIMIT 1",
  ).get(key, mandateId ?? null, mandateId ?? null) as JobRow | null;
  return row ? toJob(row) : null;
}

export function reserveBackgroundJobTx(
  db: Database,
  input: {
    job: BackgroundJob;
    ownerStartToken: string | null;
    inputDigest: string;
    ts: string;
    persistReserved?: (job: BackgroundJob) => void;
  },
): { action: "reserved" | "reused"; job: BackgroundJob } {
  const key = input.job.idempotencyKey?.trim() || null;
  const nowMs = Date.parse(input.ts) || Date.now();
  if (key) {
    const rows = db.query(
      "SELECT * FROM jobs WHERE idempotency_key = ? AND (? IS NULL OR mandate_id = ?) AND status IN ('running', 'completed') ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, started_at DESC, rowid DESC",
    ).all(key, input.job.mandateId ?? null, input.job.mandateId ?? null) as JobRow[];
    for (const rawRow of rows) {
      let existing = toJob(rawRow);
      if (existing.status === "running") {
        const exitCode = readExitFileCodeSync(existing.exitFilePath);
        if (exitCode !== null) {
          const nextStatus = exitCode === 0 ? "completed" : "failed";
          db.query("UPDATE jobs SET status = ?, exit_code = ?, ended_at = ? WHERE job_id = ?").run(nextStatus, exitCode, input.ts, existing.jobId);
          existing = { ...existing, status: nextStatus, exitCode, endedAt: input.ts };
        } else if (existing.pid === 0) {
          if (!isLiveJobReservation(existing, nowMs)) {
            db.query("UPDATE jobs SET status = 'failed', ended_at = ? WHERE job_id = ?").run(input.ts, existing.jobId);
            existing = { ...existing, status: "failed", endedAt: input.ts };
          }
        } else if (!isProcessAliveWithToken(existing.pid, existing.processStartToken ?? null)) {
          db.query("UPDATE jobs SET status = 'unknown', ended_at = ? WHERE job_id = ?").run(input.ts, existing.jobId);
          existing = { ...existing, status: "unknown", endedAt: input.ts };
        }
      }
      if (existing.status === "running" || existing.status === "completed") {
        const existingDigest = existing.inputDigest || computeJobInputDigest(existing.command, existing.cwd);
        if (existingDigest === input.inputDigest) {
          return { action: "reused", job: { ...existing, reused: true } };
        }
        throw new JobIdempotencyConflictError({
          idempotencyKey: key,
          existingJobId: existing.jobId,
          existingCommand: existing.command,
          existingCwd: existing.cwd,
          requestedCommand: input.job.command,
          requestedCwd: input.job.cwd,
        });
      }
    }
  }
  const reserved: BackgroundJob = {
    ...input.job,
    idempotencyKey: key,
    ownerStartToken: input.ownerStartToken,
    inputDigest: input.inputDigest,
  };
  if (input.persistReserved) input.persistReserved(reserved);
  else saveJobTx(db, reserved);
  return { action: "reserved", job: reserved };
}
