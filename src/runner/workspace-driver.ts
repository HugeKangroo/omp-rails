import path from "node:path";
import type { RunState, WorkspaceDriverKind } from "../core/types.ts";
import {
  cowApplyPrepared, cowBuildPreview, cowCaptureBaseline, cowCheckBaselineDrift, cowCleanupRun,
  cowCreateWorkspace, cowFindUnresolvedConflicts, cowIsWorkspaceCleanAt, cowListChangedFilesBetween,
  cowMergeSnapshots, cowPrepareApply, cowRemoveWorkspace, cowSealStepChanges, cowSnapshotExists,
  probeCowWorkspace, type CowPreparedApply,
} from "./native-cow.ts";
import {
  applyPreparedPatch, buildCandidatePreview, cleanupRunWorktrees, commitExists, commitStepChanges,
  createInternalWorktree, createStepWorktree, ensureWorktreeExcluded, findUnresolvedConflictFiles,
  inspectGitRepo, isWorktreeCleanAt, listChangedFilesBetween, listIgnoredUntrackedFiles,
  listUnmergedConflictPaths, mergeCommitsIntoWorktree, prepareApplyCandidate, removeStepWorktree,
  type CandidatePreview, type CommitStepResult, type MergeResult, type WorktreeHandle,
} from "./worktree.ts";

export interface WorkspaceProbeResult {
  canWrite: boolean;
  driver: WorkspaceDriverKind | "none";
  root: string;
  scopeRel?: string;
  isGitRepo: boolean;
  headSha?: string;
  isCowVolume?: boolean;
  blockReason?: string;
}

export interface PreparedWorkspaceApply {
  ok: boolean;
  appliedFiles: string[];
  patch?: Buffer;
  cowApply?: CowPreparedApply;
  error?: string;
}

export const getRunDriver = (run: Pick<RunState, "workspaceDriver" | "isGitRepo">): WorkspaceDriverKind =>
  run.workspaceDriver ?? (run.isGitRepo ? "git" : "native_cow");

export const isCowRun = (run: Pick<RunState, "workspaceDriver" | "isGitRepo" | "workspaceCacheDir">): boolean =>
  getRunDriver(run) === "native_cow" && Boolean(run.workspaceCacheDir);

export const resolveRunTargetDir = (run: Pick<RunState, "cwd" | "scopeDir">): string =>
  run.scopeDir ? path.join(run.cwd, run.scopeDir) : run.cwd;

export const toProjectRelPaths = (run: Pick<RunState, "scopeDir">, files: readonly string[]): string[] =>
  run.scopeDir ? files.map((f) => `${run.scopeDir}/${f}`) : [...files];

export function probeWorkspace(cwd: string, scopeDir?: string): WorkspaceProbeResult {
  const hasScope = Boolean(typeof scopeDir === "string" && scopeDir.trim());
  if (!hasScope) {
    const git = inspectGitRepo(cwd);
    if (git.isGit && git.headSha) {
      return { canWrite: true, driver: "git", root: git.root, isGitRepo: true, headSha: git.headSha };
    }
  }
  const baseRoot = inspectGitRepo(cwd).root;
  const cow = probeCowWorkspace(baseRoot, scopeDir);
  if (cow.ok) {
    return {
      canWrite: true, driver: "native_cow", root: baseRoot,
      ...(cow.scopeRel ? { scopeRel: cow.scopeRel } : {}),
      isGitRepo: false, isCowVolume: cow.isCowVolume,
    };
  }
  return { canWrite: false, driver: "none", root: baseRoot, isGitRepo: false, blockReason: cow.error };
}

export function initializeRunWorkspace(
  probe: WorkspaceProbeResult,
  runId: string,
  needsWrite: boolean,
): { baseCommit?: string; workspaceDriver?: WorkspaceDriverKind; workspaceCacheDir?: string; isCowVolume?: boolean } {
  if (probe.driver === "git" && probe.headSha) {
    ensureWorktreeExcluded(probe.root);
    return { baseCommit: probe.headSha, workspaceDriver: "git" };
  }
  if (probe.driver === "native_cow" && needsWrite) {
    const targetDir = probe.scopeRel ? path.join(probe.root, probe.scopeRel) : probe.root;
    const snap = cowCaptureBaseline(targetDir, runId);
    return { baseCommit: snap.baseCommit, workspaceDriver: "native_cow", workspaceCacheDir: snap.cacheDir, isCowVolume: snap.isCowVolume };
  }
  return {};
}

export function ensureRunWorkspaceBaseline(run: RunState): void {
  if (run.baseCommit && (run.isGitRepo || run.workspaceCacheDir)) return;
  const probe = probeWorkspace(run.cwd, run.scopeDir);
  if (!probe.canWrite) throw new Error(probe.blockReason ?? "当前目录无法启用隔离写工作区。");
  if (probe.driver === "git" && probe.headSha) {
    ensureWorktreeExcluded(probe.root);
    run.isGitRepo = true; run.workspaceDriver = "git"; run.baseCommit = probe.headSha;
    return;
  }
  const targetDir = probe.scopeRel ? path.join(probe.root, probe.scopeRel) : probe.root;
  const snap = cowCaptureBaseline(targetDir, run.runId);
  run.isGitRepo = false;
  run.workspaceDriver = "native_cow";
  run.workspaceCacheDir = snap.cacheDir;
  run.isCowVolume = snap.isCowVolume;
  run.baseCommit = snap.baseCommit;
}

export function createStepWorkspace(run: RunState, stepId: string, baseRef: string): WorktreeHandle {
  if (isCowRun(run)) return cowCreateWorkspace({ cacheDir: run.workspaceCacheDir!, kind: "step", id: stepId, baseRef });
  return createStepWorktree({ repoRoot: run.cwd, runId: run.runId, stepId, baseCommit: baseRef });
}

export function createInternalWorkspace(run: RunState, kind: "clean" | "verify" | "integrate", baseRef: string, tag?: string): WorktreeHandle {
  if (isCowRun(run)) return cowCreateWorkspace({ cacheDir: run.workspaceCacheDir!, kind, id: tag ?? kind, baseRef });
  return createInternalWorktree({ repoRoot: run.cwd, runId: run.runId, kind, tag, baseCommit: baseRef });
}

export function mergeWorkspaceSnapshots(
  run: RunState, workDir: string, commonBaseRef: string, parentRefs: readonly string[], options?: { keepConflicts?: boolean },
): MergeResult {
  if (isCowRun(run)) return cowMergeSnapshots(run.workspaceCacheDir!, workDir, commonBaseRef, parentRefs, options);
  return mergeCommitsIntoWorktree(workDir, parentRefs, options);
}

export function sealWorkspaceStep(run: RunState, workDir: string, stepId: string, title: string, baseRef?: string, isMerge = false): CommitStepResult {
  if (isCowRun(run)) return cowSealStepChanges(run.workspaceCacheDir!, workDir, baseRef ?? run.baseCommit ?? "cow-base", isMerge);
  return commitStepChanges(workDir, stepId, title, baseRef);
}

export function findWorkspaceConflicts(run: RunState, workDir: string, files: readonly string[], baseRef?: string): string[] {
  if (isCowRun(run)) return cowFindUnresolvedConflicts(run.workspaceCacheDir!, workDir, files, baseRef);
  return findUnresolvedConflictFiles(workDir, files, baseRef);
}

export function listWorkspaceUnmergedPaths(run: RunState, workDir: string): string[] {
  if (isCowRun(run)) return [];
  return listUnmergedConflictPaths(workDir);
}

export function listWorkspaceIgnoredFiles(run: RunState, workDir: string): string[] {
  if (isCowRun(run)) return [];
  return listIgnoredUntrackedFiles(workDir);
}

export function isWorkspaceClean(run: RunState, verifyDir: string, expectedRef?: string): boolean {
  if (isCowRun(run)) return cowIsWorkspaceCleanAt(run.workspaceCacheDir!, verifyDir, expectedRef);
  return isWorktreeCleanAt(verifyDir, expectedRef);
}

export function workspaceSnapshotExists(run: RunState, ref?: string): boolean {
  if (!ref) return false;
  if (isCowRun(run)) return cowSnapshotExists(run.workspaceCacheDir!, ref);
  return commitExists(run.cwd, ref);
}

export function listWorkspaceChangedFiles(run: RunState, baseRef: string, headRef: string): string[] {
  if (isCowRun(run)) return cowListChangedFilesBetween(run.workspaceCacheDir!, baseRef, headRef);
  return listChangedFilesBetween(run.cwd, baseRef, headRef);
}

export function buildWorkspacePreview(run: RunState, baseRef: string, candidateRef: string): CandidatePreview {
  if (isCowRun(run)) return cowBuildPreview(run.workspaceCacheDir!, baseRef, candidateRef);
  return buildCandidatePreview(run.cwd, baseRef, candidateRef);
}

export function checkWorkspaceBaselineDrift(run: RunState, changedFiles: readonly string[]): string | null {
  if (!run.baseCommit) return null;
  if (isCowRun(run)) {
    const drifted = cowCheckBaselineDrift(resolveRunTargetDir(run), run.workspaceCacheDir!, run.baseCommit, changedFiles);
    return drifted.length > 0 ? `目标目录在任务运行期间已有后续改动并与候选结果重叠（${drifted.join(", ")}），请重新验证后再写回。` : null;
  }
  if (!run.isGitRepo) return null;
  const head = inspectGitRepo(run.cwd).headSha;
  return head !== run.baseCommit ? "当前分支基线已相对任务启动时前进或切换，候选改动尚未基于最新基线复验，请基于最新代码重新验证后再写回。" : null;
}

export function prepareWorkspaceApply(run: RunState, baseRef: string, candidateRef: string): PreparedWorkspaceApply {
  if (isCowRun(run)) return cowPrepareApply(resolveRunTargetDir(run), run.workspaceCacheDir!, baseRef, candidateRef);
  return prepareApplyCandidate(run.cwd, baseRef, candidateRef);
}

export function applyPreparedWorkspace(run: RunState, prepared: PreparedWorkspaceApply): { ok: boolean; error?: string } {
  if (isCowRun(run)) return prepared.cowApply ? cowApplyPrepared(resolveRunTargetDir(run), prepared.cowApply) : { ok: true };
  return applyPreparedPatch(run.cwd, prepared.patch ?? Buffer.alloc(0));
}

export function removeWorkspaceHandle(run: RunState, workDir?: string, branchName?: string): void {
  if (isCowRun(run)) { cowRemoveWorkspace(run.workspaceCacheDir!, workDir); return; }
  if (run.isGitRepo) removeStepWorktree(run.cwd, workDir, branchName);
}

export function cleanupRunWorkspaces(run: RunState, branches: readonly string[]): void {
  if (isCowRun(run)) { cowCleanupRun(run.workspaceCacheDir); return; }
  if (run.isGitRepo) cleanupRunWorktrees(run.cwd, run.runId, branches);
}
