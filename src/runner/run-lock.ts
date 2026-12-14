import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveSafeScopeDir, SAFE_RUN_ID_RE, safeLstat, safeRealpath, writeFileAtomic } from "../core/paths.ts";
import type { RunState } from "../core/types.ts";
import { isValidCowSnapRef } from "./cow-manifest.ts";
import { isAllowedCowCacheDir } from "./native-cow.ts";
import { inspectGitRepo } from "./worktree.ts";

const RUN_FILE_REL = ".omp-rails/active-run.json", LOCK_FILE_REL = ".omp-rails/active-run.lock";
const LOCK_INIT_GRACE_MS = 500, LOCK_WAIT_MS = 1_500;
export { SAFE_RUN_ID_RE };
export const RUN_SCHEMA_VERSION = 4;
export const LIVE_RUN_OWNERS = new Set<string>();
const HELD_LOCKS = new Map<string, number>(), SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export class StaleRunStateError extends Error {
  constructor(message: string) { super(message); this.name = "StaleRunStateError"; }
}
function isPidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (err: any) { return err?.code === "EPERM"; }
}
export const isRunOwnerAlive = (run: RunState): boolean =>
  LIVE_RUN_OWNERS.has(run.runId) || Boolean(run.ownerPid && run.ownerPid > 0 && run.ownerPid !== process.pid && isPidAlive(run.ownerPid));
export const isRunActive = (run: RunState | null): boolean =>
  Boolean(run && (run.status === "running" || run.status === "verifying" || run.status === "applying" || run.status === "waiting_decision" || run.status === "paused"));
export const isActivelyOwnedElsewhere = (run: RunState): boolean =>
  (run.status === "running" || run.status === "verifying" || run.status === "applying") && isRunOwnerAlive(run);
export const runStateFilePath = (repoRoot: string): string => path.join(repoRoot, RUN_FILE_REL);

const safeUnlink = (filePath: string): void => { try { unlinkSync(filePath); } catch (err) { void err; } };
function readStaleLockPayload(lockFile: string): string | null {
  const st = safeLstat(lockFile);
  if (!st) return null;
  let raw: string;
  try { raw = readFileSync(lockFile, "utf8"); } catch (err) { void err; return null; }
  const trimmed = raw.trim(), holderPid = Number(trimmed.split(":")[0]);
  if (!trimmed || !Number.isFinite(holderPid)) return Date.now() - st.mtimeMs >= LOCK_INIT_GRACE_MS ? raw : null;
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
  let actual: string;
  try { actual = readFileSync(tomb, "utf8"); } catch (err: any) {
    if (err?.code === "ENOENT") return false;
    throw new StaleRunStateError(`状态锁回收核验失败，已保留墓碑文件 ${path.basename(tomb)}：${err?.message ?? String(err)}`);
  }
  if (actual === expectedRaw) { safeUnlink(tomb); return true; }
  try { linkSync(tomb, lockFile); } catch (err: any) {
    throw new StaleRunStateError(`状态锁回收冲突：目标锁已被替换且回链失败，已保留墓碑文件 ${path.basename(tomb)}：${err?.message ?? String(err)}`);
  }
  safeUnlink(tomb);
  return false;
}
function tryReapAndAcquire(lockFile: string, payload: string): boolean {
  const reapFile = `${lockFile}.reap`;
  if (!tryCreateLockFile(reapFile, payload)) {
    const staleReap = readStaleLockPayload(reapFile);
    if (staleReap !== null) compareAndDeleteLock(reapFile, staleReap);
    return false;
  }
  try {
    const staleLock = readStaleLockPayload(lockFile);
    return staleLock !== null && compareAndDeleteLock(lockFile, staleLock) && tryCreateLockFile(lockFile, payload);
  } finally { releaseOwnedLock(reapFile, payload); }
}
export function withRunLock<T>(repoRoot: string, fn: () => T): T {
  const key = path.resolve(repoRoot), depth = HELD_LOCKS.get(key) ?? 0;
  if (depth > 0) { HELD_LOCKS.set(key, depth + 1); try { return fn(); } finally { HELD_LOCKS.set(key, depth); } }
  const lockFile = path.join(key, LOCK_FILE_REL), payload = `${process.pid}:${randomUUID().slice(0, 12)}:${Date.now()}`;
  mkdirSync(path.dirname(lockFile), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (!tryCreateLockFile(lockFile, payload)) {
    if (readStaleLockPayload(lockFile) !== null && tryReapAndAcquire(lockFile, payload)) break;
    if (Date.now() >= deadline) throw new StaleRunStateError("当前项目状态锁被另一会话占用，请稍后重试。");
    Atomics.wait(SLEEP_BUF, 0, 0, 15);
  }
  HELD_LOCKS.set(key, 1);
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

export function loadActiveRun(cwd: string): RunState | null {
  const repo = inspectGitRepo(cwd), file = runStateFilePath(repo.root);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as RunState;
    if (!parsed || typeof parsed.runId !== "string" || !SAFE_RUN_ID_RE.test(parsed.runId) || !Array.isArray(parsed.steps)) return null;
    if (typeof parsed.cwd !== "string" || path.resolve(parsed.cwd) !== path.resolve(repo.root) || !hasValidPersistedWorkspace(parsed)) return null;
    parsed.cwd = repo.root;
    return parsed;
  } catch { return null; }
}
export function saveActiveRun(run: RunState, options?: { replaceExisting?: boolean }): void {
  withRunLock(run.cwd, () => {
    const file = runStateFilePath(run.cwd);
    if (existsSync(file)) {
      let disk: Partial<RunState> | null = null;
      try { disk = JSON.parse(readFileSync(file, "utf8")) as Partial<RunState> | null; } catch { disk = null; }
      if (disk && typeof disk.runId === "string") {
        if (disk.runId === run.runId && (disk.revision ?? 0) > (run.revision ?? 0)) {
          throw new StaleRunStateError(`任务状态已由另一会话推进至修订 ${disk.revision}，已阻止旧修订 ${run.revision ?? 0} 覆盖磁盘记录。`);
        }
        if (disk.runId !== run.runId) {
          if (!options?.replaceExisting) throw new StaleRunStateError(`当前项目已切换为任务 ${disk.runId}，已阻止旧会话覆盖磁盘记录。`);
          const diskRun = disk as RunState;
          if ((isRunActive(diskRun) && isRunOwnerAlive(diskRun)) || diskRun.status === "ready_to_apply" || diskRun.status === "applying" || diskRun.status === "apply_failed") {
            throw new StaleRunStateError(`当前项目已由另一会话启动任务 ${disk.runId} (${diskRun.status})，已阻止并发覆盖。`);
          }
        }
      }
    }
    run.schemaVersion = RUN_SCHEMA_VERSION; run.revision = (run.revision ?? 0) + 1;
    writeFileAtomic(file, JSON.stringify(run, null, 2));
  });
}
