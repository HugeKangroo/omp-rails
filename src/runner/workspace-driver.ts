import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveCommonWriteAncestor } from "../core/dag-graph.ts";
import {
  hasSymlinkAncestor, isProtectedRepoRelPath, normalizeRelPath, resolveSafeScopeDir,
  SAFE_RUN_ID_RE, safeLstat, safeRealpath,
} from "../core/paths.ts";
import type { RunState, StepState, WorkspaceDriverKind } from "../core/types.ts";
import {
  cowApplyPrepared, cowBuildPreview, cowCaptureBaseline, cowCheckBaselineDrift, cowCleanupRun,
  cowCreateWorkspace, cowFindUnresolvedConflicts, cowIsWorkspaceCleanAt, cowListChangedFilesBetween,
  cowListIgnoredInWorkspace, cowListPendingConflictMarkers, cowMergeSnapshots, cowPrepareApply,
  cowRemoveWorkspace, cowSealStepChanges, cowSnapshotExists, cowSnapshotTreePath, probeCowWorkspace,
  type CowPreparedApply,
} from "./native-cow.ts";
import {
  applyPreparedPatch, buildCandidatePreview, cleanupRunWorktrees, commitExists, commitStepChanges,
  createInternalWorktree, createStepWorktree, ensureWorktreeExcluded, findUnresolvedConflictFiles,
  inspectGitRepo, isWorktreeCleanAt, listChangedFilesBetween, listIgnoredUntrackedFiles,
  listUnmergedConflictPaths, mergeCommitsIntoWorktree, prepareApplyCandidate, readGitBlobAtCommit,
  removeStepWorktree, type CandidatePreview, type CommitStepResult, type MergeResult, type WorktreeHandle,
} from "./worktree.ts";

export interface WorkspaceProbeResult {
  canWrite: boolean; driver: WorkspaceDriverKind | "none"; root: string;
  scopeRel?: string; isGitRepo: boolean; headSha?: string; isCowVolume?: boolean; blockReason?: string;
}
export interface PreparedWorkspaceApply {
  ok: boolean; appliedFiles: string[]; patch?: Buffer; cowApply?: CowPreparedApply; error?: string;
}
export const isCowRun = (run: Pick<RunState, "workspaceDriver" | "isGitRepo" | "workspaceCacheDir">): boolean =>
  (run.workspaceDriver ?? (run.isGitRepo ? "git" : "native_cow")) === "native_cow" && Boolean(run.workspaceCacheDir);
export const resolveRunTargetDir = (run: Pick<RunState, "cwd" | "scopeDir">): string =>
  run.scopeDir ? path.join(run.cwd, run.scopeDir) : run.cwd;
export const toProjectRelPaths = (run: Pick<RunState, "scopeDir">, files: readonly string[]): string[] =>
  run.scopeDir ? files.map((f) => `${run.scopeDir}/${f}`) : [...files];
export function probeWorkspace(cwd: string, scopeDir?: string): WorkspaceProbeResult {
  const hasScope = Boolean(typeof scopeDir === "string" && scopeDir.trim());
  const git = inspectGitRepo(cwd);
  if (!hasScope && git.isGit && git.headSha) return { canWrite: true, driver: "git", root: git.root, isGitRepo: true, headSha: git.headSha };
  const cow = probeCowWorkspace(hasScope ? cwd : git.root, scopeDir);
  if (!cow.ok) return { canWrite: false, driver: "none", root: git.root, isGitRepo: false, blockReason: cow.error };
  let scopeRel: string | undefined;
  if (hasScope) {
    const rel = normalizeRelPath(path.relative(safeRealpath(git.root), cow.root));
    if (!rel || rel === "." || isProtectedRepoRelPath(rel)) {
      return { canWrite: false, driver: "none", root: git.root, isGitRepo: false, blockReason: `scopeDir "${scopeDir}" 越界或指向受保护目录。` };
    }
    scopeRel = rel;
  }
  return { canWrite: true, driver: "native_cow", root: git.root, ...(scopeRel ? { scopeRel } : {}), isGitRepo: false, isCowVolume: cow.isCowVolume };
}
export function initializeRunWorkspace(
  probe: WorkspaceProbeResult, runId: string, needsWrite: boolean,
): { baseCommit?: string; workspaceDriver?: WorkspaceDriverKind; workspaceCacheDir?: string; isCowVolume?: boolean } {
  if (probe.driver === "git" && probe.headSha) { ensureWorktreeExcluded(probe.root); return { baseCommit: probe.headSha, workspaceDriver: "git" }; }
  if (probe.driver === "native_cow" && needsWrite) {
    const snap = cowCaptureBaseline(probe.scopeRel ? path.join(probe.root, probe.scopeRel) : probe.root, runId);
    return { baseCommit: snap.baseCommit, workspaceDriver: "native_cow", workspaceCacheDir: snap.cacheDir, isCowVolume: snap.isCowVolume };
  }
  return {};
}
export function ensureRunWorkspaceBaseline(run: RunState): void {
  if (run.isGitRepo && run.baseCommit) return;
  if (run.workspaceCacheDir && run.baseCommit && cowSnapshotExists(run.workspaceCacheDir, run.baseCommit)) return;
  if (run.steps.some((s) => s.commitSha && !workspaceSnapshotExists(run, s.commitSha))) {
    throw new Error("已完成计划的历史隔离快照已回收，无法基于已清理写步骤继续追加，请启动新计划。");
  }
  const probe = probeWorkspace(run.cwd, run.scopeDir);
  if (!probe.canWrite) throw new Error(probe.blockReason ?? "当前目录无法启用隔离写工作区。");
  if (probe.driver === "git" && probe.headSha) { ensureWorktreeExcluded(probe.root); run.isGitRepo = true; run.workspaceDriver = "git"; run.baseCommit = probe.headSha; return; }
  const snap = cowCaptureBaseline(probe.scopeRel ? path.join(probe.root, probe.scopeRel) : probe.root, run.runId);
  for (const s of run.steps) if (s.worktreePath && !existsSync(s.worktreePath)) s.worktreePath = undefined;
  run.isGitRepo = false; run.workspaceDriver = "native_cow"; run.workspaceCacheDir = snap.cacheDir; run.isCowVolume = snap.isCowVolume; run.baseCommit = snap.baseCommit;
}
export const createStepWorkspace = (run: RunState, stepId: string, baseRef: string): WorktreeHandle =>
  isCowRun(run) ? cowCreateWorkspace({ cacheDir: run.workspaceCacheDir!, kind: "step", id: stepId, baseRef })
    : createStepWorktree({ repoRoot: run.cwd, runId: run.runId, stepId, baseCommit: baseRef });
export const createInternalWorkspace = (
  run: RunState, kind: "clean" | "verify" | "integrate", baseRef: string, tag?: string, stageFiles?: readonly string[],
): WorktreeHandle =>
  isCowRun(run)
    ? cowCreateWorkspace({
        cacheDir: run.workspaceCacheDir!, kind, id: tag ?? kind, baseRef,
        ...(run.scopeDir ? { scopeRel: run.scopeDir, repoRoot: run.cwd, ...(stageFiles ? { stageFiles } : {}) } : {}),
      })
    : createInternalWorktree({ repoRoot: run.cwd, runId: run.runId, kind, tag, baseCommit: baseRef });
export const mergeWorkspaceSnapshots = (run: RunState, workDir: string, commonBaseRef: string, parentRefs: readonly string[], options?: { keepConflicts?: boolean }): MergeResult =>
  isCowRun(run) ? cowMergeSnapshots(run.workspaceCacheDir!, workDir, commonBaseRef, parentRefs, options) : mergeCommitsIntoWorktree(workDir, parentRefs, options);
export function mergeStepsIntoWorkDir(
  run: RunState, workDir: string, branchSteps: readonly StepState[], keepConflicts = false,
): { ok: boolean; headSha?: string; conflictFiles: string[]; error?: string } {
  const mergedSteps: StepState[] = [branchSteps[0]!];
  let headSha = branchSteps[0]!.commitSha;
  for (const nextStep of branchSteps.slice(1)) {
    const lcaRes = resolveCommonWriteAncestor(run.steps, mergedSteps, nextStep);
    if (isCowRun(run) && lcaRes.ambiguous) {
      return { ok: false, conflictFiles: [], error: "并行分支存在多个不可比共同祖先，CoW 隔离模式无法自动三路合并；请改为串行写步骤或基于当前基线重新拆分执行。" };
    }
    const merged = mergeWorkspaceSnapshots(run, workDir, lcaRes.ref ?? run.baseCommit!, [nextStep.commitSha!], { keepConflicts });
    if (!merged.ok) return merged;
    if (merged.headSha) headSha = merged.headSha;
    mergedSteps.push(nextStep);
  }
  return { ok: true, headSha, conflictFiles: [] };
}
export const sealWorkspaceStep = (run: RunState, workDir: string, stepId: string, title: string, baseRef?: string, isMerge = false): CommitStepResult =>
  isCowRun(run) ? cowSealStepChanges(run.workspaceCacheDir!, workDir, baseRef ?? run.baseCommit ?? "cow-base", isMerge) : commitStepChanges(workDir, stepId, title, baseRef);
export const findWorkspaceConflicts = (run: RunState, workDir: string, files: readonly string[], baseRef?: string): string[] =>
  isCowRun(run) ? cowFindUnresolvedConflicts(run.workspaceCacheDir!, workDir, files, baseRef) : findUnresolvedConflictFiles(workDir, files, baseRef);
export const listWorkspaceUnmergedPaths = (run: RunState, workDir: string): string[] =>
  isCowRun(run) ? cowListPendingConflictMarkers(workDir) : listUnmergedConflictPaths(workDir);
export const listWorkspaceIgnoredFiles = (run: RunState, workDir: string): string[] =>
  isCowRun(run) ? cowListIgnoredInWorkspace(run.workspaceCacheDir!, workDir) : listIgnoredUntrackedFiles(workDir);
export const isWorkspaceClean = (run: RunState, verifyDir: string, expectedRef?: string): boolean =>
  isCowRun(run) ? cowIsWorkspaceCleanAt(run.workspaceCacheDir!, verifyDir, expectedRef) : isWorktreeCleanAt(verifyDir, expectedRef);
export const workspaceSnapshotExists = (run: RunState, ref?: string): boolean =>
  Boolean(ref) && (isCowRun(run) ? cowSnapshotExists(run.workspaceCacheDir!, ref!) : commitExists(run.cwd, ref!));
export const listWorkspaceChangedFiles = (run: RunState, baseRef: string, headRef: string): string[] =>
  isCowRun(run) ? cowListChangedFilesBetween(run.workspaceCacheDir!, baseRef, headRef) : listChangedFilesBetween(run.cwd, baseRef, headRef);
export const buildWorkspacePreview = (run: RunState, baseRef: string, candidateRef: string): CandidatePreview =>
  isCowRun(run) ? cowBuildPreview(run.workspaceCacheDir!, baseRef, candidateRef) : buildCandidatePreview(run.cwd, baseRef, candidateRef);
export const prepareWorkspaceApply = (run: RunState, baseRef: string, candidateRef: string): PreparedWorkspaceApply =>
  isCowRun(run) ? cowPrepareApply(resolveRunTargetDir(run), run.workspaceCacheDir!, baseRef, candidateRef) : prepareApplyCandidate(run.cwd, baseRef, candidateRef);
export function checkWorkspaceBaselineDrift(run: RunState, changedFiles: readonly string[]): string | null {
  if (!run.baseCommit) return null;
  if (isCowRun(run)) {
    if (run.scopeDir && !resolveSafeScopeDir(run.cwd, run.scopeDir)) {
      return `隔离范围目录 "${run.scopeDir}" 已变为符号链接、缺失或越界项目目录，已阻止写回。`;
    }
    const pfx = run.scopeDir ? `${run.scopeDir}/` : "";
    const targetRel = pfx ? changedFiles.map((f) => (f.startsWith(pfx) ? f.slice(pfx.length) : f)) : changedFiles;
    const drifted = cowCheckBaselineDrift(resolveRunTargetDir(run), run.workspaceCacheDir!, run.baseCommit, targetRel);
    return drifted.length > 0 ? `目标目录在任务运行期间已有后续改动并与候选结果重叠（${toProjectRelPaths(run, drifted).join(", ")}），请重新验证后再写回。` : null;
  }
  return run.isGitRepo && inspectGitRepo(run.cwd).headSha !== run.baseCommit
    ? "当前分支基线已相对任务启动时前进或切换，候选改动尚未基于最新基线复验，请基于最新代码重新验证后再写回。" : null;
}
export function applyPreparedWorkspace(run: RunState, prepared: PreparedWorkspaceApply): { ok: boolean; touchedAny?: boolean; error?: string } {
  if (isCowRun(run)) return prepared.cowApply ? cowApplyPrepared(resolveRunTargetDir(run), prepared.cowApply) : { ok: true, touchedAny: false };
  const res = applyPreparedPatch(run.cwd, prepared.patch ?? Buffer.alloc(0));
  return { ...res, touchedAny: res.ok && prepared.appliedFiles.length > 0 };
}
export interface SealedArtifactResolution { path?: string; unavailableReason?: string; }
export function resolveSealedArtifactDetail(run: RunState, step: StepState, rel: string): SealedArtifactResolution | null {
  if (isProtectedRepoRelPath(rel) || !SAFE_RUN_ID_RE.test(run.runId)) return null;
  const ref = run.candidateCommit ?? step.commitSha;
  if (!ref) return null;
  const out = path.join(run.cwd, ".omp-rails", "reports", run.runId, `preview-${ref.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12)}`, rel);
  if (isCowRun(run)) {
    if (!cowSnapshotExists(run.workspaceCacheDir!, ref)) return { unavailableReason: "隔离快照已缺失" };
    const snapTree = cowSnapshotTreePath(run.workspaceCacheDir!, ref);
    if (hasSymlinkAncestor(snapTree, rel)) return null;
    const abs = path.join(snapTree, rel), st = safeLstat(abs);
    if (!st || !st.isFile()) return null;
    if (st.size > 64 * 1024 * 1024) return { unavailableReason: "超过 64 MiB 预览上限" };
    try { mkdirSync(path.dirname(out), { recursive: true }); rmSync(out, { force: true }); copyFileSync(abs, out); return { path: out }; }
    catch (err) { void err; return { unavailableReason: "预览导出失败" }; }
  }
  if (!run.isGitRepo) return null;
  if (safeLstat(out)?.isFile()) return { path: out };
  const blob = readGitBlobAtCommit(run.cwd, ref, rel);
  if (!blob) return null;
  try { mkdirSync(path.dirname(out), { recursive: true }); writeFileSync(out, blob); return { path: out }; }
  catch (err) { void err; return { unavailableReason: "预览导出失败" }; }
}
export const resolveSealedArtifactPath = (run: RunState, step: StepState, rel: string): string | null =>
  resolveSealedArtifactDetail(run, step, rel)?.path ?? null;
export function removeWorkspaceHandle(run: RunState, workDir?: string, branchName?: string): void {
  if (isCowRun(run)) cowRemoveWorkspace(run.workspaceCacheDir!, workDir);
  else if (run.isGitRepo) removeStepWorktree(run.cwd, workDir, branchName);
}
export function cleanupRunWorkspaces(run: RunState, branches: readonly string[]): void {
  if (isCowRun(run)) cowCleanupRun(run.workspaceCacheDir);
  else if (run.isGitRepo) cleanupRunWorktrees(run.cwd, run.runId, branches);
}
