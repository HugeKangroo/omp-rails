import { recordDiagnostic } from "../core/diagnostics.ts";
import { computeWorkspaceFingerprint } from "../core/fs.ts";
import { fileURLToPath } from "node:url";
import { jobSignalTarget, readJobExit } from "../core/job-process.ts";
import { pruneJobFiles, reconcileCancellation, stopJob } from "./job-lifecycle.ts";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  captureProcessStartToken, computeJobInputDigest, isLiveJobReservation,
  JobIdempotencyConflictError, type EnhanceStore,
} from "../core/store.ts";
import type { BackgroundJob } from "../core/types.ts";

export { JobIdempotencyConflictError };

export interface StartBackgroundJobInput {
  store: EnhanceStore; cwd: string; command: string; mandateId?: string | null; hypothesisId?: string | null;
  idempotencyKey?: string | null; inputPaths?: readonly string[]; shellBin?: string; spawnImpl?: typeof spawn;
  onBeforeInitialSave?: () => void; onBeforePidSave?: () => void; onBeforeRelease?: () => void; onAfterRelease?: () => void;
}
export interface CancelJobOptions { graceMs?: number }

const WRAPPER_SCRIPT = [
  "__omp_done=0", "__omp_write_exit() {",
  '  [ "$__omp_done" -eq 1 ] && return 0; __omp_done=1', '  __tmp="${OMP_ENHANCE_JOB_EXIT}.tmp.$$"',
  '  printf "%s\\n" "$1" > "$__tmp" 2>/dev/null && mv -f "$__tmp" "$OMP_ENHANCE_JOB_EXIT" 2>/dev/null || rm -f "$__tmp" 2>/dev/null',
  "}", "trap '__omp_write_exit 143; exit 143' TERM", "trap '__omp_write_exit 130; exit 130' INT", "trap '__omp_write_exit 129; exit 129' HUP",
  "IFS= read -r __omp_go || exit 125", '[ "$__omp_go" = "GO" ] || exit 125', "exec </dev/null",
  'sh -c "$OMP_ENHANCE_JOB_CMD"', '__omp_ec=$?',
  '__omp_receipt=$(BUN_BE_BUN=1 "$OMP_ENHANCE_RUNTIME" --no-env-file --config=/dev/null "$OMP_ENHANCE_EXIT_WRITER"' +
    ' "$OMP_ENHANCE_JOB_ID" "$PWD" "$__omp_ec") || __omp_receipt=$__omp_ec',
  '__omp_write_exit "$__omp_receipt"; exit "$__omp_ec"',
].join("\n");

function bestEffortTerminatePid(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch (err) { recordDiagnostic("jobs:signal", `SIGTERM failed for pid ${pid}`, { error: err }); } }
}
function cleanupSpawnedChild(child: ReturnType<typeof spawn> | null, pid?: number): void {
  try { child?.stdin?.destroy(); } catch (err) { recordDiagnostic("jobs:cleanup", "stdin destroy failed", { error: err }); }
  if (typeof pid === "number" && pid > 0) bestEffortTerminatePid(pid);
  try { child?.unref(); } catch (err) { recordDiagnostic("jobs:cleanup", "child unref failed", { error: err }); }
}
function appendJobDiag(jobsDir: string, logPath: string, tag: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  try { mkdirSync(jobsDir, { recursive: true, mode: 0o700 }); writeFileSync(logPath, `[${tag}] ${detail}\n`, { flag: "a" }); }
  catch (err) { recordDiagnostic("jobs:diag", `Failed writing ${tag} log`, { error: err }); }
}

export function startBackgroundJob(input: StartBackgroundJobInput): BackgroundJob {
  const mandateId = input.mandateId?.trim() || null, hypothesisId = input.hypothesisId?.trim() || null, idempotencyKey = input.idempotencyKey?.trim() || null;
  const jobsDir = path.join(input.cwd, ".omp-enhance", "jobs"), jobId = randomUUID();
  const logPath = path.join(jobsDir, `${jobId}.log`), exitFilePath = path.join(jobsDir, `${jobId}.exit`);
  const startedAt = new Date().toISOString(), ownerStartToken = captureProcessStartToken(process.pid);
  const inputDigest = idempotencyKey ? computeJobInputDigest(input.command, input.cwd, input.inputPaths) : null;

  const mandateRev = mandateId && !input.store.isClosed() ? input.store.getMandate(mandateId)?.rev : undefined;
  const initialJob: BackgroundJob = {
    jobId, mandateId, ...(mandateRev !== undefined ? { mandateRev } : {}), hypothesisId, ...(idempotencyKey ? { idempotencyKey } : {}),
    command: input.command, cwd: input.cwd, pid: 0, pgid: 0, ownerPid: process.pid, ownerStartToken,
    processStartToken: null, inputDigest, logPath, exitFilePath, status: "running", exitCode: null, startedAt, endedAt: null,
  };
  input.onBeforeInitialSave?.();
  const reserved = input.store.reserveBackgroundJob(initialJob, ownerStartToken);
  if (reserved.action === "reused") return reserved.job;

  let child: ReturnType<typeof spawn> | null = null, logFd: number | null = null;
  try {
    mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
    logFd = openSync(logPath, "a");
    const childEnv: NodeJS.ProcessEnv = { ...process.env, OMP_ENHANCE_SUBPROCESS: "1", OMP_ENHANCE_JOB_CMD: input.command, OMP_ENHANCE_JOB_EXIT: exitFilePath,
      OMP_ENHANCE_RUNTIME: process.execPath, OMP_ENHANCE_JOB_ID: jobId,
      OMP_ENHANCE_EXIT_WRITER: fileURLToPath(new URL("../core/job-process.ts", import.meta.url)),
    };
    delete childEnv.OMP_ENHANCE_CMD_OUT;
    child = (input.spawnImpl ?? spawn)(input.shellBin ?? "sh", ["-c", WRAPPER_SCRIPT], { cwd: input.cwd, env: childEnv, detached: true, stdio: ["pipe", logFd, logFd] });
    child.on("error", () => {}); child.stdin?.on("error", () => {});
    if (typeof child.pid !== "number" || child.pid <= 0 || !child.stdin) throw new Error("Failed to spawn background job process.");
  } catch (error) {
    cleanupSpawnedChild(child, child?.pid);
    appendJobDiag(jobsDir, logPath, "spawn_error", error);
    try { input.store.saveJob({ ...initialJob, status: "failed", exitCode: -1, endedAt: new Date().toISOString() }); }
    catch (saveErr) { recordDiagnostic("jobs:persist", `Failed to mark job ${jobId} failed after spawn error`, { cwd: input.cwd, error: saveErr }); }
    throw error;
  } finally { if (logFd !== null) { try { closeSync(logFd); } catch (err) { recordDiagnostic("jobs:cleanup", "closeSync failed", { error: err }); } } }

  const pid = child.pid!, processStartToken = captureProcessStartToken(pid);
  const runningJob: BackgroundJob = { ...initialJob, pid, pgid: pid, processStartToken };
  const failChild = (tag: string, error: unknown): never => {
    cleanupSpawnedChild(child, pid);
    appendJobDiag(jobsDir, logPath, tag, error);
    try { input.store.transitionJobStatus(jobId, ["running"], { status: "failed", exitCode: 125, endedAt: new Date().toISOString() }); }
    catch (saveErr) { recordDiagnostic("jobs:persist", `Failed to transition job ${jobId} failed (${tag})`, { cwd: input.cwd, error: saveErr }); }
    throw error;
  };
  try { input.onBeforePidSave?.(); input.store.saveJob(runningJob); } catch (error) { failChild("pid_persist_error", error); }
  const afterPidSave = input.store.getJob(jobId);
  if (!afterPidSave || afterPidSave.status !== "running" || afterPidSave.pid !== pid) {
    cleanupSpawnedChild(child, pid);
    return afterPidSave ?? { ...runningJob, status: "cancelled", endedAt: new Date().toISOString() };
  }
  try {
    input.onBeforeRelease?.();
    if (child.stdin!.destroyed) throw new Error("Background job stdin closed before GO release.");
    // Bind the receipt while the child is still waiting at the release barrier.
    if (!input.store.bindJobExecutionTree(runningJob, computeWorkspaceFingerprint(input.cwd))) {
      throw new Error("Background job reservation changed before GO release.");
    }
    child.stdin!.end("GO\n");
    (child.stdin as unknown as { unref?: () => void }).unref?.();
  } catch (error) { failChild("release_error", error); }

  child.unref(); input.onAfterRelease?.();
  return input.store.getJob(jobId) ?? runningJob;
}

function reconcileRecord(store: EnhanceStore, job: BackgroundJob): BackgroundJob {
  if (job.status === "cancelling") return reconcileCancellation(store, job);
  if (job.status !== "running" || isLiveJobReservation(job) || jobSignalTarget(job)) return job;
  const receipt = readJobExit(job);
  return store.transitionJobStatus(job.jobId, ["running"], {
    ...receipt, status: !receipt ? "unknown" : receipt.exitCode === 0 ? "completed" : "failed", endedAt: receipt?.endedAt ?? new Date().toISOString(),
  }) ?? job;
}
export function reconcileSingleJob(store: EnhanceStore, jobId: string): BackgroundJob | null {
  const job = store.getJob(jobId);
  if (!job) return null;
  const result = reconcileRecord(store, job);
  if (result.endedAt && !job.endedAt) pruneJobFiles(store);
  return result;
}
const lastSweep = new WeakMap<EnhanceStore, number>();
export function reconcileJobs(store: EnhanceStore, periodic = false): BackgroundJob[] {
  let changed = false;
  for (const status of ["running", "cancelling"] as const) {
    for (const job of store.listJobs(status, 0)) {
      if (reconcileRecord(store, job).status !== status) changed = true;
    }
  }
  // UI polling must not rescan all historical logs every second.
  if (!periodic || changed || Date.now() - (lastSweep.get(store) ?? 0) >= 60_000) {
    pruneJobFiles(store);
    lastSweep.set(store, Date.now());
  }
  return store.listJobs();
}

function cancellation(store: EnhanceStore, jobId: string, options?: CancelJobOptions) {
  const current = reconcileSingleJob(store, jobId);
  if (!current) throw new Error(`Job "${jobId}" not found.`);
  return stopJob(store, current, options?.graceMs);
}

export function cancelJob(store: EnhanceStore, jobId: string, options?: CancelJobOptions): BackgroundJob {
  const steps = cancellation(store, jobId, options);
  let step = steps.next();
  while (!step.done) { Bun.sleepSync(step.value); step = steps.next(); }
  return step.value;
}

export async function cancelJobAsync(store: EnhanceStore, jobId: string, options?: CancelJobOptions): Promise<BackgroundJob> {
  const steps = cancellation(store, jobId, options);
  let step = steps.next();
  while (!step.done) { await Bun.sleep(step.value); step = steps.next(); }
  return step.value;
}

export function cancelJobsByIds(store: EnhanceStore, jobIds: Iterable<string>, options?: CancelJobOptions): BackgroundJob[] {
  const cancelled: BackgroundJob[] = [], seen = new Set<string>();
  for (const rawId of jobIds) {
    const jobId = typeof rawId === "string" ? rawId.trim() : "";
    if (!jobId || seen.has(jobId)) continue;
    seen.add(jobId);
    const current = reconcileSingleJob(store, jobId);
    if (!current || current.status !== "running") continue;
    try { const updated = cancelJob(store, jobId, options); if (updated.status === "cancelled") cancelled.push(updated); }
    catch (err) { recordDiagnostic("jobs:cancel", `Failed to cancel job ${jobId}`, { error: err }); }
  }
  return cancelled;
}

export function readJobLogTail(job: BackgroundJob, maxBytes = 4096): string {
  const cap = Math.floor(maxBytes);
  if (cap <= 0 || !existsSync(job.logPath)) return "";
  let fd: number;
  try { fd = openSync(job.logPath, "r"); }
  catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") recordDiagnostic("jobs:log_read", `Failed to open log for job ${job.jobId}`, { error: err });
    return "";
  }
  try {
    const { size } = fstatSync(fd);
    if (size <= 0) return "";
    const length = Math.min(size, cap), offset = Math.max(0, size - length);
    const buffer = Buffer.allocUnsafe(length), bytesRead = readSync(fd, buffer, 0, length, offset);
    if (bytesRead <= 0) return "";
    let slice = buffer.subarray(0, bytesRead);
    if (offset > 0) {
      let start = 0;
      while (start < slice.length && start < 3 && (slice[start]! & 0xc0) === 0x80) start += 1;
      slice = slice.subarray(start);
    }
    return slice.toString("utf8");
  } finally { closeSync(fd); }
}
