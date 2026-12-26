import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { MAX_CONCURRENT_PLANS } from "../core/dag-graph.ts";
import { isPlanSlotOccupied } from "../core/deliverable.ts";
import { hasSymlinkAncestor, isProtectedRepoRelPath, normalizeSessionId, resolveSafeTargetRealpath, SAFE_RUN_ID_RE, safeLstat, safeRealpath, writeFileAtomic } from "../core/paths.ts";
import { readJsonRecord } from "../core/settings.ts";
import type { RunState } from "../core/types.ts";
import { isAllowedCowCacheDir, pruneOrphanCacheDirs } from "./iso-clone.ts";
import { isAllowedOvnfsWorkPath, isValidOvnfsSnapRef, pruneOrphanOvnfsCheckouts } from "./ovnfs-iso.ts";
import { inspectGitRepo } from "./worktree.ts";

const RUN_FILE_REL = ".omp-rails/active-run.json", LOCK_FILE_REL = ".omp-rails/active-run.lock", RUNS_DIR_REL = ".omp-rails/runs";
const LOCK_WAIT_MS = 1_500, STALE_MALFORMED_LOCK_MS = 2_000;
const MAX_RETAINED_TERMINAL_SESSION_RUNS = 20, TERMINAL_SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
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
const sessionFilePath = (repoRoot: string, sessionId: string | undefined, ext: string, fallback: string): string => {
  const sid = normalizeSessionId(sessionId);
  return sid ? path.join(repoRoot, RUNS_DIR_REL, `${sid}.${ext}`) : path.join(repoRoot, fallback);
};
export const runStateFilePath = (repoRoot: string, sessionId?: string): string => sessionFilePath(repoRoot, sessionId, "json", RUN_FILE_REL);
const runLockFilePath = (repoRoot: string, sessionId?: string): string => sessionFilePath(repoRoot, sessionId, "lock", LOCK_FILE_REL);

const safeUnlink = (filePath: string): void => { try { unlinkSync(filePath); } catch (err) { void err; } };
function tryCreateLockFile(lockFile: string, payload: string): boolean {
  const tmp = `${lockFile}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  try { writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600, flag: "wx" }); linkSync(tmp, lockFile); return true; }
  catch (err: any) { if (err?.code !== "EEXIST") throw err; return false; }
  finally { safeUnlink(tmp); }
}
function releaseOwnedLock(lockFile: string, payload: string): void {
  try { if (readFileSync(lockFile, "utf8").trim() === payload) unlinkSync(lockFile); } catch (err) { void err; }
}
function parseLockHolderPid(raw: string): { valid: boolean; alive: boolean } {
  const pid = Number(/^([1-9]\d*):[\w-]+:\d+$/.exec(raw.trim())?.[1]);
  const valid = Number.isSafeInteger(pid) && pid <= 0x7fffffff;
  return { valid, alive: valid && isPidAlive(pid) };
}
function evictStaleLockIfDead(lockFile: string): void {
  const st = safeLstat(lockFile);
  if (!st) return;
  if (!st.isFile()) {
    if (Date.now() - st.mtimeMs >= STALE_MALFORMED_LOCK_MS) { try { rmSync(lockFile, { recursive: true, force: true }); } catch (err) { void err; } }
    return;
  }
  let raw = "";
  try { raw = readFileSync(lockFile, "utf8"); } catch (err: any) { if (err?.code === "ENOENT") return; }
  const holder = parseLockHolderPid(raw);
  if (holder.alive) return;
  if (!holder.valid && Date.now() - st.mtimeMs < STALE_MALFORMED_LOCK_MS) {
    throw new StaleRunStateError("当前项目状态锁格式异常，请稍后重试。");
  }
  const tomb = `${lockFile}.evict-${process.pid}-${randomUUID().slice(0, 8)}`;
  try { renameSync(lockFile, tomb); } catch (err) { void err; return; }
  try {
    if (parseLockHolderPid(readFileSync(tomb, "utf8")).alive) {
      try { linkSync(tomb, lockFile); } catch (err) { void err; }
    }
  } catch (err) { void err; }
  finally { safeUnlink(tomb); }
}
function tryAcquire(lockFile: string, payload: string): boolean {
  if (tryCreateLockFile(lockFile, payload)) return true;
  evictStaleLockIfDead(lockFile);
  return tryCreateLockFile(lockFile, payload);
}
export function withRunLock<T>(repoRoot: string, fn: () => T, sessionId?: string): T {
  const lockFile = path.resolve(runLockFilePath(repoRoot, sessionId)), payload = `${process.pid}:${randomUUID().slice(0, 12)}:${Date.now()}`;
  mkdirSync(path.dirname(lockFile), { recursive: true });
  const key = path.join(safeRealpath(path.dirname(lockFile)), path.basename(lockFile));
  if (HELD_LOCKS.has(key)) return fn();
  const deadline = Date.now() + LOCK_WAIT_MS;
  let waitMs = 1;
  while (!tryAcquire(lockFile, payload)) {
    if (Date.now() >= deadline) throw new StaleRunStateError("当前项目状态锁被另一会话占用，请稍后重试。");
    Atomics.wait(SLEEP_BUF, 0, 0, waitMs);
    if (waitMs < 12) waitMs = Math.min(12, waitMs * 2);
  }
  HELD_LOCKS.add(key);
  try { return fn(); } finally { HELD_LOCKS.delete(key); releaseOwnedLock(lockFile, payload); }
}

function hasValidPersistedWorkspace(parsed: RunState): boolean {
  if (parsed.scopeDir !== undefined) {
    if (typeof parsed.scopeDir !== "string" || isProtectedRepoRelPath(parsed.scopeDir)) return false;
    if (hasSymlinkAncestor(parsed.cwd, parsed.scopeDir) || resolveSafeTargetRealpath(parsed.cwd, parsed.scopeDir).escapesWorkspace) return false;
  }
  const checkPathIn = (raw: string | undefined, prefix: string): boolean => !raw || (path.isAbsolute(raw) && safeRealpath(raw).startsWith(prefix));
  if (parsed.workspaceCacheDir !== undefined) {
    if (typeof parsed.workspaceCacheDir !== "string" || !isAllowedCowCacheDir(parsed.workspaceCacheDir)) return false;
    const refs = [parsed.baseCommit, parsed.candidateCommit, ...parsed.steps.flatMap((s) => [s.baseCommit, s.commitSha])];
    if (parsed.workspaceDriver === "ovnfs") {
      const okPath = (raw?: string) => !raw || isAllowedOvnfsWorkPath(parsed.workspaceCacheDir!, raw, parsed.runId);
      if (!okPath(parsed.candidateWorktree) || parsed.steps.some((s) => !okPath(s.worktreePath))) return false;
      return refs.every((r) => r === undefined || isValidOvnfsSnapRef(r));
    }
    if (parsed.workspaceDriver !== "git") return false;
    const prefix = safeRealpath(parsed.workspaceCacheDir) + path.sep;
    if (!checkPathIn(parsed.candidateWorktree, prefix) || parsed.steps.some((s) => !checkPathIn(s.worktreePath, prefix))) return false;
    return refs.every((r) => r === undefined || /^[a-f0-9]{40}$/.test(r));
  }
  const legacyPrefix = path.join(safeRealpath(parsed.cwd), ".omp-rails", "worktrees") + path.sep;
  return checkPathIn(parsed.candidateWorktree, legacyPrefix) && parsed.steps.every((s) => checkPathIn(s.worktreePath, legacyPrefix));
}

type PersistedRunEnvelope = RunState & { peerRuns?: RunState[] };
function validateRunRecord(raw: unknown, repoRoot: string, expectedSessionId?: string): RunState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { peerRuns: _ignored, ...rest } = raw as PersistedRunEnvelope, parsed = rest as RunState;
  if (typeof parsed.runId !== "string" || !SAFE_RUN_ID_RE.test(parsed.runId) || !Array.isArray(parsed.steps)) return null;
  if (typeof parsed.cwd !== "string" || path.resolve(parsed.cwd) !== path.resolve(repoRoot) || !hasValidPersistedWorkspace(parsed)) return null;
  const storedSid = normalizeSessionId(parsed.sessionId);
  if (expectedSessionId) { if (parsed.sessionId !== undefined && storedSid !== expectedSessionId) return null; parsed.sessionId = expectedSessionId; }
  else if (storedSid) parsed.sessionId = storedSid;
  parsed.cwd = repoRoot;
  return parsed;
}
function unpackSessionRuns(raw: unknown, repoRoot: string, expectedSessionId?: string): RunState[] {
  const primary = validateRunRecord(raw, repoRoot, expectedSessionId);
  if (!primary) return [];
  const seen = new Set<string>([primary.runId]), out: RunState[] = [primary], rawPeers = (raw as { peerRuns?: unknown })?.peerRuns;
  if (Array.isArray(rawPeers)) {
    for (const item of rawPeers) {
      const peer = validateRunRecord(item, repoRoot, expectedSessionId);
      if (peer && !seen.has(peer.runId)) { seen.add(peer.runId); out.push(peer); }
    }
  }
  return out;
}
function writeSessionRunList(file: string, runs: readonly RunState[]): void {
  if (!runs.length) return;
  const [primary, ...peers] = runs;
  writeFileAtomic(file, JSON.stringify(peers.length ? { ...primary!, peerRuns: peers } : primary!, null, 2));
}
export function loadSessionRuns(cwd: string, sessionId?: string): RunState[] {
  const repo = inspectGitRepo(cwd), sid = normalizeSessionId(sessionId);
  try { return unpackSessionRuns(readJsonRecord(runStateFilePath(repo.root, sid)), repo.root, sid); } catch { return []; }
}
export const loadSessionRunById = (cwd: string, runId: string, sessionId?: string): RunState | null =>
  loadSessionRuns(cwd, sessionId).find((r) => r.runId === runId) ?? null;
export const loadActiveRun = (cwd: string, sessionId?: string): RunState | null => loadSessionRuns(cwd, sessionId)[0] ?? null;
function withLockedRunFile(run: RunState, fn: (file: string, disk: PersistedRunEnvelope | null, sid?: string) => void): void {
  const sid = normalizeSessionId(run.sessionId);
  withRunLock(run.cwd, () => {
    const file = runStateFilePath(run.cwd, sid);
    fn(file, readJsonRecord(file) as PersistedRunEnvelope | null, sid);
  }, sid);
}
export interface SaveRunOptions { replaceExisting?: boolean; multiSlot?: boolean; evictRunIds?: readonly string[]; }
export function saveSessionRun(run: RunState, options?: SaveRunOptions): void {
  withLockedRunFile(run, (file, disk, sid) => {
    const existing = disk ? unpackSessionRuns(disk, run.cwd, sid) : [];
    const evict = new Set(options?.evictRunIds ?? []);
    const matched = existing.find((r) => r.runId === run.runId);
    const commitRuns = (list: readonly RunState[]) => {
      run.schemaVersion = RUN_SCHEMA_VERSION; run.revision = (run.revision ?? 0) + 1;
      if (sid) run.sessionId = sid;
      writeSessionRunList(file, list);
    };
    if (matched) {
      if ((matched.revision ?? 0) > (run.revision ?? 0)) {
        throw new StaleRunStateError(`任务状态已由另一会话推进至修订 ${matched.revision}，已阻止旧修订 ${run.revision ?? 0} 覆盖磁盘记录。`);
      }
      return commitRuns(existing.map((r) => (r.runId === run.runId ? run : r)));
    }
    if (options?.multiSlot) {
      const kept = existing.filter((r) => !evict.has(r.runId) || (isRunActive(r) && isRunOwnerAlive(r)));
      if (kept.filter(isPlanSlotOccupied).length >= MAX_CONCURRENT_PLANS) {
        throw new StaleRunStateError(`当前会话并存的未完结计划已达上限（${MAX_CONCURRENT_PLANS}），已阻止并发启动。`);
      }
      return commitRuns([run, ...kept]);
    }
    if (disk && typeof disk.runId === "string") {
      if (!options?.replaceExisting) throw new StaleRunStateError(`当前会话已切换为任务 ${disk.runId}，已阻止旧记录覆盖磁盘状态。`);
      if ((isRunActive(disk) && isRunOwnerAlive(disk)) || ["ready_to_apply", "applying", "apply_failed"].includes(disk.status)) {
        throw new StaleRunStateError(`当前会话已启动任务 ${disk.runId} (${disk.status})，已阻止并发覆盖。`);
      }
    }
    commitRuns([run]);
  });
}
export const saveActiveRun = (run: RunState, options?: { replaceExisting?: boolean }): void => saveSessionRun(run, options);
export function persistPreviewedCandidateSig(run: RunState, sig: string): void {
  withLockedRunFile(run, (file, disk, sid) => {
    const existing = disk ? unpackSessionRuns(disk, run.cwd, sid) : [];
    const target = existing.find((r) => r.runId === run.runId);
    if (!target || (target.revision ?? 0) !== (run.revision ?? 0)) return;
    run.previewedCandidateSig = sig;
    if (target.previewedCandidateSig === sig) return;
    target.previewedCandidateSig = sig;
    writeSessionRunList(file, existing);
  });
}
const TERMINAL_GC_STATUSES = new Set<RunState["status"]>(["completed", "applied", "cancelled"]);
const isDriftedReadyGitRun = (run: RunState, currentBaseline?: string): boolean =>
  run.status === "ready_to_apply" && Boolean(run.isGitRepo && run.gitBaseline && currentBaseline && run.gitBaseline !== currentBaseline);

function removeStaleSessionRecord(file: string, run: RunState, onRemove?: (run: RunState) => void): void {
  try { onRemove?.(run); } catch (err) { void err; }
  safeUnlink(file);
}

function readCurrentGitBaseline(repoRoot: string): string | undefined {
  try { return inspectGitRepo(repoRoot, true).gitBaseline; } catch (err) { void err; return undefined; }
}

export function pruneStaleSessionRuns(
  repoRoot: string, currentSessionId?: string, onRemove?: (run: RunState) => void,
  opts?: { maxRetained?: number; ttlMs?: number; now?: number },
): number {
  const runsDir = path.join(repoRoot, RUNS_DIR_REL);
  if (!safeLstat(runsDir)?.isDirectory()) return 0;
  const keepSid = normalizeSessionId(currentSessionId);
  const maxRetained = opts?.maxRetained ?? MAX_RETAINED_TERMINAL_SESSION_RUNS;
  const ttlMs = opts?.ttlMs ?? TERMINAL_SESSION_TTL_MS, now = opts?.now ?? Date.now();
  const currentGitBaseline = readCurrentGitBaseline(repoRoot);
  const liveRunIds = new Set<string>();
  try {
    for (const legacy of unpackSessionRuns(readJsonRecord(runStateFilePath(repoRoot)), repoRoot)) {
      if (isRunActive(legacy) || legacy.status === "ready_to_apply") liveRunIds.add(legacy.runId);
    }
  } catch (err) { void err; }
  const candidates: Array<{ file: string; run: RunState; ts: number }> = [];
  let entries: string[];
  try { entries = readdirSync(runsDir); } catch { return 0; }
  let removed = 0;
  for (const name of entries) {
    const sid = name.endsWith(".json") ? normalizeSessionId(name.slice(0, -5)) : undefined;
    const file = path.join(runsDir, name);
    let runs: RunState[] = [];
    if (sid && safeLstat(file)?.isFile()) { try { runs = unpackSessionRuns(readJsonRecord(file), repoRoot, sid); } catch (err) { void err; } }
    if (!runs.length) continue;
    if (sid === keepSid || runs.some(isRunOwnerAlive)) { for (const r of runs) liveRunIds.add(r.runId); continue; }
    if (runs.every((r) => isDriftedReadyGitRun(r, currentGitBaseline))) {
      for (const r of runs) removeStaleSessionRecord(file, r, onRemove);
      removed += 1; continue;
    }
    if (runs.some((r) => !TERMINAL_GC_STATUSES.has(r.status) || Boolean(r.candidateCommit))) {
      for (const r of runs) liveRunIds.add(r.runId);
      continue;
    }
    candidates.push({ file, run: runs[0]!, ts: Math.max(...runs.map((r) => r.updatedAt || r.createdAt || 0)) });
  }
  candidates.sort((a, b) => b.ts - a.ts);
  candidates.forEach((item, index) => {
    if (index < maxRetained && (now - item.ts) <= ttlMs) { liveRunIds.add(item.run.runId); return; }
    removeStaleSessionRecord(item.file, item.run, onRemove);
    removed += 1;
  });
  pruneOrphanCacheDirs(repoRoot, liveRunIds);
  pruneOrphanOvnfsCheckouts(repoRoot, liveRunIds);
  return removed;
}
