import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isProtectedRepoRelPath, SAFE_RUN_ID_RE, safeRealpath } from "../core/paths.ts";
import type { RunState } from "../core/types.ts";
import { isValidCowSnapRef } from "./cow-manifest.ts";
import { isAllowedCowCacheDir } from "./native-cow.ts";
import { inspectGitRepo } from "./worktree.ts";

const RUN_FILE_REL = ".omp-rails/active-run.json";
const LOCK_FILE_REL = ".omp-rails/active-run.lock";
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 1_500;
export { SAFE_RUN_ID_RE };
export const RUN_SCHEMA_VERSION = 4;

export const LIVE_RUN_OWNERS = new Set<string>();
const HELD_LOCKS = new Map<string, number>();
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export class StaleRunStateError extends Error {
  constructor(message: string) { super(message); this.name = "StaleRunStateError"; }
}

function isPidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; }
  catch (err: any) { return err?.code === "EPERM"; }
}

export function isRunOwnerAlive(run: RunState): boolean {
  if (LIVE_RUN_OWNERS.has(run.runId)) return true;
  const pid = run.ownerPid;
  return Boolean(pid && pid > 0 && pid !== process.pid && isPidAlive(pid));
}

export function isRunActive(run: RunState | null): boolean {
  return Boolean(run && (run.status === "running" || run.status === "verifying" || run.status === "applying" || run.status === "waiting_decision" || run.status === "paused"));
}

export function isActivelyOwnedElsewhere(run: RunState): boolean {
  return (run.status === "running" || run.status === "verifying" || run.status === "applying") && isRunOwnerAlive(run);
}

export const runStateFilePath = (repoRoot: string): string => path.join(repoRoot, RUN_FILE_REL);

export function withRunLock<T>(repoRoot: string, fn: () => T): T {
  const key = path.resolve(repoRoot);
  const depth = HELD_LOCKS.get(key) ?? 0;
  if (depth > 0) {
    HELD_LOCKS.set(key, depth + 1);
    try { return fn(); } finally { HELD_LOCKS.set(key, depth); }
  }
  const lockFile = path.join(key, LOCK_FILE_REL);
  mkdirSync(path.dirname(lockFile), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(lockFile, "wx");
      try { writeFileSync(fd, `${process.pid}:${Date.now()}`, "utf8"); } finally { closeSync(fd); }
      break;
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const [rawPid, rawTs] = readFileSync(lockFile, "utf8").trim().split(":");
        const holderPid = Number(rawPid), holderTs = Number(rawTs);
        if (!Number.isFinite(holderPid) || !isPidAlive(holderPid) || (Number.isFinite(holderTs) && Date.now() - holderTs > LOCK_STALE_MS)) {
          rmSync(lockFile, { force: true });
          continue;
        }
      } catch {
        rmSync(lockFile, { force: true });
        continue;
      }
      if (Date.now() >= deadline) throw new StaleRunStateError("当前项目状态锁被另一会话占用，请稍后重试。");
      Atomics.wait(SLEEP_BUF, 0, 0, 15);
    }
  }
  HELD_LOCKS.set(key, 1);
  try { return fn(); } finally { HELD_LOCKS.delete(key); rmSync(lockFile, { force: true }); }
}

function hasValidPersistedWorkspace(parsed: RunState): boolean {
  if (parsed.scopeDir !== undefined && (typeof parsed.scopeDir !== "string" || isProtectedRepoRelPath(parsed.scopeDir))) return false;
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
  const repo = inspectGitRepo(cwd);
  const file = runStateFilePath(repo.root);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as RunState;
    if (!parsed || typeof parsed.runId !== "string" || !SAFE_RUN_ID_RE.test(parsed.runId) || !Array.isArray(parsed.steps)) return null;
    if (typeof parsed.cwd !== "string" || path.resolve(parsed.cwd) !== path.resolve(repo.root) || !hasValidPersistedWorkspace(parsed)) return null;
    parsed.cwd = repo.root;
    return parsed;
  } catch {
    return null;
  }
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
          if (!options?.replaceExisting) {
            throw new StaleRunStateError(`当前项目已切换为任务 ${disk.runId}，已阻止旧会话覆盖磁盘记录。`);
          }
          const diskRun = disk as RunState;
          if ((isRunActive(diskRun) && isRunOwnerAlive(diskRun)) || diskRun.status === "ready_to_apply" || diskRun.status === "applying" || diskRun.status === "apply_failed") {
            throw new StaleRunStateError(`当前项目已由另一会话启动任务 ${disk.runId} (${diskRun.status})，已阻止并发覆盖。`);
          }
        }
      }
    }
    run.schemaVersion = RUN_SCHEMA_VERSION;
    run.revision = (run.revision ?? 0) + 1;
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(run, null, 2), "utf8");
    renameSync(tmp, file);
  });
}
