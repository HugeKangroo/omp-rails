import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { normalizeSessionId, resolveSafeScopeDir, SAFE_RUN_ID_RE, safeLstat, safeRealpath, writeFileAtomic } from "../core/paths.ts";
import { readJsonRecord } from "../core/settings.ts";
import type { RunState } from "../core/types.ts";
import { isValidCowSnapRef } from "./cow-manifest.ts";
import { isAllowedCowCacheDir } from "./native-cow.ts";
import { inspectGitRepo } from "./worktree.ts";

const RUN_FILE_REL = ".omp-rails/active-run.json", LOCK_FILE_REL = ".omp-rails/active-run.lock", RUNS_DIR_REL = ".omp-rails/runs";
const LOCK_WAIT_MS = 1_500, MAX_RETAINED_TERMINAL_SESSION_RUNS = 20, TERMINAL_SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export { normalizeSessionId, SAFE_RUN_ID_RE };
export const RUN_SCHEMA_VERSION = 4;
export const LIVE_RUN_OWNERS = new Set<string>();
const HELD_LOCKS = new Set<string>(), SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export class StaleRunStateError extends Error {
  constructor(message: string) { super(message); this.name = "StaleRunStateError"; }
}
function isPidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (err: any) { return err?.code !== "ESRCH"; }
}
export const isRunOwnerAlive = (run: RunState): boolean =>
  LIVE_RUN_OWNERS.has(run.runId) || Boolean(run.ownerPid && run.ownerPid > 0 && run.ownerPid !== process.pid && isPidAlive(run.ownerPid));
export const isRunActive = (run: RunState | null): boolean =>
  Boolean(run && (run.status === "running" || run.status === "verifying" || run.status === "applying" || run.status === "waiting_decision" || run.status === "paused"));
export const isActivelyOwnedElsewhere = (run: RunState): boolean =>
  (run.status === "running" || run.status === "verifying" || run.status === "applying") && isRunOwnerAlive(run);
export const runStateFilePath = (repoRoot: string, sessionId?: string): string => {
  const sid = normalizeSessionId(sessionId);
  return sid ? path.join(repoRoot, RUNS_DIR_REL, `${sid}.json`) : path.join(repoRoot, RUN_FILE_REL);
};
const runLockFilePath = (repoRoot: string, sessionId?: string): string => {
  const sid = normalizeSessionId(sessionId);
  return sid ? path.join(repoRoot, RUNS_DIR_REL, `${sid}.lock`) : path.join(repoRoot, LOCK_FILE_REL);
};

const safeUnlink = (filePath: string): void => { try { unlinkSync(filePath); } catch (err) { void err; } };
const interruptedLock = (file: string) => new StaleRunStateError(
  `无法确认项目锁的完整性（${file}）。已暂停写入。请先只读检查，关闭所有访问本项目的会话并确认无写入进程后再人工移走该锁文件。`,
);
function readStaleLockPayload(lockFile: string): string | null {
  const st = safeLstat(lockFile);
  if (!st) return null;
  if (!st.isFile()) throw interruptedLock(lockFile);
  let raw: string;
  try { raw = readFileSync(lockFile, "utf8"); } catch (err: any) { if (err?.code === "ENOENT") return null; throw interruptedLock(lockFile); }
  const holderPid = Number(/^([1-9]\d*):[\w-]+:\d+$/.exec(raw.trim())?.[1]);
  if (!Number.isSafeInteger(holderPid) || holderPid > 0x7fffffff) throw interruptedLock(lockFile);
  return !isPidAlive(holderPid) ? raw : null;
}
function tryCreateLockFile(lockFile: string, payload: string): boolean {
  const tmp = `${lockFile}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  try { writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600, flag: "wx" }); linkSync(tmp, lockFile); return true; }
  catch (err: any) { if (err?.code !== "EEXIST") throw err; return false; }
  finally { safeUnlink(tmp); }
}
function releaseOwnedLock(lockFile: string, payload: string): void {
  try { if (readFileSync(lockFile, "utf8").trim() === payload) unlinkSync(lockFile); } catch (err) { void err; }
}
function compareAndDeleteLock(lockFile: string, expectedRaw: string): boolean {
  const tomb = `${lockFile}.tomb-${process.pid}-${randomUUID().slice(0, 8)}`;
  try { renameSync(lockFile, tomb); } catch (err: any) { if (err?.code === "ENOENT") return false; throw err; }
  try {
    const matches = readFileSync(tomb, "utf8") === expectedRaw;
    if (!matches) linkSync(tomb, lockFile);
    safeUnlink(tomb);
    return matches;
  } catch (err: any) {
    throw new StaleRunStateError(`状态锁回收核验或还原失败，请检查 ${path.basename(tomb)}。${err?.message ?? String(err)}`);
  }
}
function tryAcquire(lockFile: string, payload: string): boolean {
  const reapFile = `${lockFile}.reap`;
  if (!safeLstat(reapFile) && tryCreateLockFile(lockFile, payload)) {
    if (!safeLstat(reapFile)) return true;
    releaseOwnedLock(lockFile, payload);
  }
  if (readStaleLockPayload(reapFile)) throw interruptedLock(reapFile);
  if (!readStaleLockPayload(lockFile) || !tryCreateLockFile(reapFile, payload)) return false;
  try {
    const staleLock = readStaleLockPayload(lockFile);
    return staleLock !== null && compareAndDeleteLock(lockFile, staleLock) && tryCreateLockFile(lockFile, payload);
  } finally { releaseOwnedLock(reapFile, payload); }
}
export function withRunLock<T>(repoRoot: string, fn: () => T, sessionId?: string): T {
  const lockFile = path.resolve(runLockFilePath(repoRoot, sessionId)), payload = `${process.pid}:${randomUUID().slice(0, 12)}:${Date.now()}`;
  mkdirSync(path.dirname(lockFile), { recursive: true });
  const key = path.join(safeRealpath(path.dirname(lockFile)), path.basename(lockFile));
  if (HELD_LOCKS.has(key)) return fn();
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (!tryAcquire(lockFile, payload)) {
    if (Date.now() >= deadline) throw new StaleRunStateError("当前项目状态锁被另一会话占用，请稍后重试。");
    Atomics.wait(SLEEP_BUF, 0, 0, 15);
  }
  HELD_LOCKS.add(key);
  try { return fn(); } finally { HELD_LOCKS.delete(key); releaseOwnedLock(lockFile, payload); }
}

function hasValidPersistedWorkspace(parsed: RunState): boolean {
  if (parsed.scopeDir !== undefined && (typeof parsed.scopeDir !== "string" || !resolveSafeScopeDir(parsed.cwd, parsed.scopeDir))) return false;
  const checkPathIn = (raw: string | undefined, prefix: string): boolean => !raw || (path.isAbsolute(raw) && safeRealpath(raw).startsWith(prefix));
  if (parsed.workspaceCacheDir !== undefined) {
    if (typeof parsed.workspaceCacheDir !== "string" || !isAllowedCowCacheDir(parsed.workspaceCacheDir)) return false;
    const prefix = safeRealpath(parsed.workspaceCacheDir) + path.sep;
    if (!checkPathIn(parsed.candidateWorktree, prefix) || parsed.steps.some((s) => !checkPathIn(s.worktreePath, prefix))) return false;
    const refs = [parsed.baseCommit, parsed.candidateCommit, ...parsed.steps.flatMap((s) => [s.baseCommit, s.commitSha])];
    if (refs.some((r) => r !== undefined && !isValidCowSnapRef(r))) return false;
    return true;
  }
  if (parsed.workspaceDriver === "native_cow") return !(parsed.candidateWorktree || parsed.steps.some((s) => Boolean(s.worktreePath)));
  const gitWtPrefix = safeRealpath(path.resolve(parsed.cwd, ".omp-rails", "worktrees", parsed.runId)) + path.sep;
  return checkPathIn(parsed.candidateWorktree, gitWtPrefix) && parsed.steps.every((s) => checkPathIn(s.worktreePath, gitWtPrefix));
}

function parseValidatedRun(file: string, repoRoot: string, expectedSessionId?: string): RunState | null {
  try {
    const parsed = readJsonRecord(file) as RunState | null;
    if (!parsed || typeof parsed.runId !== "string" || !SAFE_RUN_ID_RE.test(parsed.runId) || !Array.isArray(parsed.steps)) return null;
    if (typeof parsed.cwd !== "string" || path.resolve(parsed.cwd) !== path.resolve(repoRoot) || !hasValidPersistedWorkspace(parsed)) return null;
    const storedSid = normalizeSessionId(parsed.sessionId);
    if (expectedSessionId) {
      if (parsed.sessionId !== undefined && storedSid !== expectedSessionId) return null;
      parsed.sessionId = expectedSessionId;
    } else if (storedSid) parsed.sessionId = storedSid;
    parsed.cwd = repoRoot;
    return parsed;
  } catch { return null; }
}
export function loadActiveRun(cwd: string, sessionId?: string): RunState | null {
  const repo = inspectGitRepo(cwd), sid = normalizeSessionId(sessionId);
  return parseValidatedRun(runStateFilePath(repo.root, sid), repo.root, sid);
}
export function saveActiveRun(run: RunState, options?: { replaceExisting?: boolean }): void {
  const sid = normalizeSessionId(run.sessionId);
  withRunLock(run.cwd, () => {
    const file = runStateFilePath(run.cwd, sid);
    const disk = readJsonRecord(file) as RunState | null;
    if (disk && typeof disk.runId === "string") {
      if (disk.runId === run.runId && (disk.revision ?? 0) > (run.revision ?? 0)) {
        throw new StaleRunStateError(`任务状态已由另一会话推进至修订 ${disk.revision}，已阻止旧修订 ${run.revision ?? 0} 覆盖磁盘记录。`);
      }
      if (disk.runId !== run.runId) {
        if (!options?.replaceExisting) throw new StaleRunStateError(`当前会话已切换为任务 ${disk.runId}，已阻止旧记录覆盖磁盘状态。`);
        if ((isRunActive(disk) && isRunOwnerAlive(disk)) || ["ready_to_apply", "applying", "apply_failed"].includes(disk.status)) {
          throw new StaleRunStateError(`当前会话已启动任务 ${disk.runId} (${disk.status})，已阻止并发覆盖。`);
        }
      }
    }
    run.schemaVersion = RUN_SCHEMA_VERSION; run.revision = (run.revision ?? 0) + 1;
    if (sid) run.sessionId = sid;
    writeFileAtomic(file, JSON.stringify(run, null, 2));
  }, sid);
}
export function persistSensitivePreviewSig(run: RunState, sig: string): void {
  const sid = normalizeSessionId(run.sessionId);
  withRunLock(run.cwd, () => {
    const file = runStateFilePath(run.cwd, sid);
    const disk = readJsonRecord(file) as RunState | null;
    if (!disk || disk.runId !== run.runId || (disk.revision ?? 0) !== (run.revision ?? 0)) return;
    run.sensitivePreviewSig = sig;
    if (disk.sensitivePreviewSig === sig) return;
    disk.sensitivePreviewSig = sig;
    writeFileAtomic(file, JSON.stringify(disk, null, 2));
  }, sid);
}
const TERMINAL_GC_STATUSES = new Set<RunState["status"]>(["completed", "applied", "cancelled"]);
export function pruneStaleSessionRuns(
  repoRoot: string, currentSessionId?: string, onRemove?: (run: RunState) => void,
  opts?: { maxRetained?: number; ttlMs?: number; now?: number },
): number {
  const runsDir = path.join(repoRoot, RUNS_DIR_REL);
  if (!safeLstat(runsDir)?.isDirectory()) return 0;
  const keepSid = normalizeSessionId(currentSessionId);
  const maxRetained = opts?.maxRetained ?? MAX_RETAINED_TERMINAL_SESSION_RUNS;
  const ttlMs = opts?.ttlMs ?? TERMINAL_SESSION_TTL_MS, now = opts?.now ?? Date.now();
  const candidates: Array<{ sid: string; file: string; run: RunState; ts: number }> = [];
  let entries: string[];
  try { entries = readdirSync(runsDir); } catch { return 0; }
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const sid = normalizeSessionId(name.slice(0, -5));
    if (!sid || sid === keepSid) continue;
    const file = path.join(runsDir, name);
    if (!safeLstat(file)?.isFile()) continue;
    const run = parseValidatedRun(file, repoRoot, sid);
    if (!run || !TERMINAL_GC_STATUSES.has(run.status) || run.candidateCommit || isRunOwnerAlive(run)) continue;
    candidates.push({ sid, file, run, ts: run.updatedAt || run.createdAt || 0 });
  }
  candidates.sort((a, b) => b.ts - a.ts);
  let removed = 0;
  candidates.forEach((item, index) => {
    if (index < maxRetained && (now - item.ts) <= ttlMs) return;
    try { onRemove?.(item.run); } catch (err) { void err; }
    safeUnlink(item.file);
    removed += 1;
  });
  return removed;
}
