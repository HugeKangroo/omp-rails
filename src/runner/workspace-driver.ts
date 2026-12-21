import { constants, copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveCommonWriteAncestor } from "../core/dag-graph.ts";
import {
  hasSymlinkAncestor, isProtectedRepoRelPath, normalizeRelPath, resolveSafeScopeDir,
  SAFE_RUN_ID_RE, safeLstat, safeRealpath,
} from "../core/paths.ts";
import type { ConflictSources, RunState, StepState, WorkspaceDriverKind } from "../core/types.ts";
import {
  cowBuildPreview, cowCheckBaselineDrift, cowFindUnresolvedConflicts,
  cowListChangedFilesBetween, cowSnapshotExists, cowSnapshotTreePath,
} from "./cow-manifest.ts";
import { cowListPendingConflictMarkers, cowMergeSnapshots } from "./cow-merge.ts";
import * as gitIso from "./git-iso.ts";
import * as snapshots from "./native-cow.ts";
import * as worktrees from "./worktree.ts";

export interface WorkspaceProbeResult {
  canWrite: boolean; driver: WorkspaceDriverKind | "none"; root: string;
  scopeRel?: string; isGitRepo: boolean; gitBaseline?: string; headSha?: string; isCowVolume?: boolean; blockReason?: string;
}
export interface PreparedWorkspaceApply {
  ok: boolean; appliedFiles: string[]; patch?: Buffer; cowApply?: snapshots.CowPreparedApply; error?: string;
}
export const isCowRun = (run: Pick<RunState, "workspaceDriver" | "isGitRepo" | "workspaceCacheDir">): boolean =>
  (run.workspaceDriver ?? (run.isGitRepo ? "git" : "native_cow")) === "native_cow" && Boolean(run.workspaceCacheDir);
export const hasHostGitBaseCommit = (run: Pick<RunState, "isGitRepo" | "workspaceDriver" | "workspaceCacheDir" | "baseCommit">): boolean => {
  if (!run.isGitRepo || isCowRun(run) || !run.baseCommit) return false;
  if (!gitIso.hasGitRunStore(run.workspaceCacheDir)) return true;
  return Boolean(gitIso.readGitRunMeta(run.workspaceCacheDir).hostBaseCommit);
};
export const resolveRunTargetDir = (run: Pick<RunState, "cwd" | "scopeDir">): string =>
  run.scopeDir ? path.join(run.cwd, run.scopeDir) : run.cwd;
export const toProjectRelPaths = (run: Pick<RunState, "scopeDir">, files: readonly string[]): string[] =>
  run.scopeDir ? files.map((f) => `${run.scopeDir}/${f}`) : [...files];
const gitStoreOf = (run: Pick<RunState, "cwd" | "workspaceCacheDir">): string => gitIso.resolveGitStoreDir(run.cwd, run.workspaceCacheDir);

export function probeWorkspace(cwd: string, scopeDir?: string): WorkspaceProbeResult {
  const git = worktrees.inspectGitRepo(cwd, true);
  const scope = scopeDir?.trim();
  const self = scope && !scope.split(path.sep).includes("..") && [path.resolve(cwd), safeRealpath(cwd)].includes(path.resolve(cwd, scope));
  const hasScope = scope && !(self && safeRealpath(git.root) === safeRealpath(cwd));
  if (!hasScope && git.isGit) return { canWrite: true, driver: "git", ...git, isGitRepo: true };
  const cow = snapshots.probeCowWorkspace(hasScope ? cwd : git.root, self ? undefined : scope);
  if (!cow.ok) return { canWrite: false, driver: "none", root: git.root, isGitRepo: false, blockReason: cow.error };
  let scopeRel: string | undefined;
  if (hasScope) {
    const rel = normalizeRelPath(path.relative(safeRealpath(git.root), cow.root));
    if (isProtectedRepoRelPath(rel) || /(^|\/)\.omp(\/|$)/i.test(rel)) {
      return { canWrite: false, driver: "none", root: git.root, isGitRepo: false, blockReason: `scopeDir "${scopeDir}" 越界或指向受保护目录。` };
    }
    scopeRel = rel;
  }
  return { canWrite: true, driver: "native_cow", root: git.root, gitBaseline: git.gitBaseline, ...(scopeRel ? { scopeRel } : {}), isGitRepo: false, isCowVolume: cow.isCowVolume };
}
export function initializeRunWorkspace(
  probe: WorkspaceProbeResult, runId: string, needsWorkspace: boolean, isProjectTrusted = true,
): Partial<Pick<RunState, "isGitRepo" | "baseCommit" | "gitBaseline" | "workspaceDriver" | "workspaceCacheDir" | "isCowVolume">> {
  if (probe.gitBaseline) worktrees.ensureWorktreeExcluded(probe.root);
  if (!needsWorkspace || !probe.canWrite) return {};
  const target = probe.scopeRel ? path.join(probe.root, probe.scopeRel) : probe.root;
  const inputs = probe.gitBaseline ? worktrees.pendingGitInputs(target, probe.isGitRepo, probe.scopeRel) : undefined;
  if (probe.isGitRepo) {
    const store = gitIso.initGitRunStore({ repoRoot: probe.root, runId, headSha: probe.headSha, isProjectTrusted, dirtyInputs: inputs });
    return { isGitRepo: true, gitBaseline: probe.gitBaseline, baseCommit: store.baseCommit, workspaceDriver: "git", workspaceCacheDir: store.cacheDir, isCowVolume: store.isCowVolume };
  }
  const snap = snapshots.cowCaptureBaseline(target, runId, { ...inputs, isProjectTrusted });
  return { isGitRepo: false, gitBaseline: probe.gitBaseline, baseCommit: snap.baseCommit, workspaceDriver: "native_cow", workspaceCacheDir: snap.cacheDir, isCowVolume: snap.isCowVolume };
}
export function ensureRunWorkspaceBaseline(run: RunState, isProjectTrusted = true): void {
  if (run.isGitRepo && run.baseCommit && (!run.workspaceCacheDir || gitIso.hasGitRunStore(run.workspaceCacheDir))) return;
  if (isCowRun(run) && run.baseCommit && cowSnapshotExists(run.workspaceCacheDir!, run.baseCommit)) return;
  if (run.steps.some((s) => s.commitSha && !workspaceSnapshotExists(run, s.commitSha))) {
    throw new Error("已完成计划的历史隔离快照已回收，无法基于已清理写步骤继续追加，请启动新计划。");
  }
  const probe = probeWorkspace(run.cwd, run.scopeDir);
  if (!probe.canWrite) throw new Error(probe.blockReason ?? "当前目录无法启用隔离写工作区。");
  Object.assign(run, initializeRunWorkspace(probe, run.runId, true, isProjectTrusted));
  for (const s of run.steps) if (s.worktreePath && !existsSync(s.worktreePath)) s.worktreePath = undefined;
}
export const createStepWorkspace = (run: RunState, stepId: string, baseRef: string): worktrees.WorktreeHandle =>
  isCowRun(run) ? snapshots.cowCreateWorkspace({ cacheDir: run.workspaceCacheDir!, kind: "step", id: stepId, baseRef })
    : (gitIso.hasGitRunStore(run.workspaceCacheDir)
        ? gitIso.attachGitIsoWorkspace({ cacheDir: run.workspaceCacheDir!, kind: "step", id: stepId, baseCommit: baseRef })
        : worktrees.createStepWorktree({ repoRoot: run.cwd, runId: run.runId, stepId, baseCommit: baseRef }));
export const createInternalWorkspace = (
  run: RunState, kind: "clean" | "verify" | "integrate", baseRef: string, tag?: string,
): worktrees.WorktreeHandle =>
  isCowRun(run)
    ? snapshots.cowCreateWorkspace({
        cacheDir: run.workspaceCacheDir!, kind, id: tag ?? kind, baseRef,
        ...(run.scopeDir ? { scopeRel: run.scopeDir, repoRoot: run.cwd } : {}),
      })
    : (gitIso.hasGitRunStore(run.workspaceCacheDir)
        ? gitIso.attachGitIsoWorkspace({ cacheDir: run.workspaceCacheDir!, kind, id: tag ?? kind, baseCommit: baseRef, skipFullClone: tag === "preview" })
        : worktrees.createStepWorktree({ repoRoot: run.cwd, runId: run.runId, stepId: `_internal-${kind}-${tag ?? kind}-${crypto.randomUUID().slice(0, 8)}`, baseCommit: baseRef }));
export const mergeWorkspaceSnapshots = (run: RunState, workDir: string, commonBaseRef: string, parentRefs: readonly string[], options?: { keepConflicts?: boolean }): worktrees.MergeResult =>
  isCowRun(run) ? cowMergeSnapshots(run.workspaceCacheDir!, workDir, commonBaseRef, parentRefs, options) : worktrees.mergeCommitsIntoWorktree(workDir, parentRefs, options);
export function mergeStepsIntoWorkDir(
  run: RunState, workDir: string, branchSteps: readonly StepState[], keepConflicts = false,
): worktrees.MergeResult & { conflictSources?: ConflictSources } {
  const mergedSteps: StepState[] = [branchSteps[0]!];
  let headSha = branchSteps[0]!.commitSha;
  for (const nextStep of branchSteps.slice(1)) {
    const lcaRes = resolveCommonWriteAncestor(run.steps, mergedSteps, nextStep);
    if (isCowRun(run) && lcaRes.ambiguous) {
      return { ok: false, conflictFiles: [], error: "并行分支存在多个不可比共同祖先，CoW 隔离模式无法自动三路合并；请改为串行写步骤或基于当前基线重新拆分执行。" };
    }
    const merged = mergeWorkspaceSnapshots(run, workDir, lcaRes.ref ?? run.baseCommit!, [nextStep.commitSha!], { keepConflicts });
    if (!merged.ok) {
      if (!merged.conflictFiles.length) return merged;
      const contributors = mergedSteps.filter((s) => mergedSteps.length === 1
        || listWorkspaceChangedFiles(run, lcaRes.ref ?? run.baseCommit!, s.commitSha!).some((p) => merged.conflictFiles.includes(p)));
      return { ...merged, conflictSources: { merged: contributors.map((s) => s.id), incoming: nextStep.id } };
    }
    if (merged.headSha) headSha = merged.headSha;
    mergedSteps.push(nextStep);
  }
  return { ok: true, headSha, conflictFiles: [] };
}
export const sealWorkspaceStep = (run: RunState, workDir: string, stepId: string, title: string, baseRef?: string, isMerge = false): worktrees.CommitStepResult =>
  isCowRun(run) ? snapshots.cowSealStepChanges(run.workspaceCacheDir!, workDir, baseRef ?? run.baseCommit ?? "cow-base", isMerge) : worktrees.commitStepChanges(workDir, stepId, title, baseRef);
export const findWorkspaceConflicts = (run: RunState, workDir: string, files: readonly string[], baseRef?: string): string[] =>
  isCowRun(run) ? cowFindUnresolvedConflicts(run.workspaceCacheDir!, workDir, files, baseRef) : worktrees.findUnresolvedConflictFiles(workDir, files, baseRef);
export const listWorkspaceUnmergedPaths = (run: RunState, workDir: string): string[] =>
  isCowRun(run) ? cowListPendingConflictMarkers(workDir) : worktrees.listUnmergedConflictPaths(workDir);
export const listWorkspaceIgnoredFiles = (run: RunState, workDir: string): string[] =>
  isCowRun(run) ? snapshots.cowListIgnoredInWorkspace(run.workspaceCacheDir!, workDir) : worktrees.listIgnoredUntrackedFiles(workDir);
export const isWorkspaceClean = (run: RunState, verifyDir: string, expectedRef?: string): boolean =>
  isCowRun(run) ? snapshots.cowIsWorkspaceCleanAt(run.workspaceCacheDir!, verifyDir, expectedRef) : worktrees.isWorktreeCleanAt(verifyDir, expectedRef);
export const workspaceSnapshotExists = (run: RunState, ref?: string): boolean =>
  Boolean(ref) && (isCowRun(run) ? cowSnapshotExists(run.workspaceCacheDir!, ref!) : worktrees.commitExists(gitStoreOf(run), ref!));
export const listWorkspaceChangedFiles = (run: RunState, baseRef: string, headRef: string): string[] =>
  isCowRun(run) ? cowListChangedFilesBetween(run.workspaceCacheDir!, baseRef, headRef) : worktrees.listChangedFilesBetween(gitStoreOf(run), baseRef, headRef);
export function buildWorkspacePreview(run: RunState, baseRef: string, candidateRef: string): worktrees.CandidatePreview {
  if (isCowRun(run)) return cowBuildPreview(run.workspaceCacheDir!, baseRef, candidateRef);
  const inputEdits = gitIso.hasGitRunStore(run.workspaceCacheDir) ? gitIso.readGitRunMeta(run.workspaceCacheDir).inputEdits : undefined;
  return worktrees.buildCandidatePreview(gitStoreOf(run), baseRef, candidateRef, inputEdits);
}
export function prepareWorkspaceApply(run: RunState, baseRef: string, candidateRef: string): PreparedWorkspaceApply {
  if (isCowRun(run)) return snapshots.cowPrepareApply(resolveRunTargetDir(run), run.workspaceCacheDir!, baseRef, candidateRef);
  if (!gitIso.hasGitRunStore(run.workspaceCacheDir)) return worktrees.prepareApplyCandidate(run.cwd, baseRef, candidateRef);
  const meta = gitIso.readGitRunMeta(run.workspaceCacheDir), store = gitIso.gitStorePath(run.workspaceCacheDir!);
  const applied = worktrees.listChangedFilesBetween(store, baseRef, candidateRef);
  const driftedFiles = !meta.hostBaseCommit ? gitIso.checkGitIsoBaselineDrift(run.cwd, run.workspaceCacheDir!, baseRef, applied) : undefined;
  return worktrees.prepareApplyCandidate(run.cwd, baseRef, candidateRef, { gitStoreDir: store, hostBaseCommit: meta.hostBaseCommit, driftedFiles });
}
export function gitBaselineDrift(run: RunState): string | undefined {
  if (!run.gitBaseline && !run.isGitRepo) return;
  const git = worktrees.inspectGitRepo(run.cwd, true);
  if (run.gitBaseline ? run.gitBaseline !== git.gitBaseline : git.headSha !== run.baseCommit) {
    return "当前分支基线已相对任务启动时前进或切换，候选改动尚未基于最新基线复验，请基于最新代码重新验证后再写回。";
  }
}
export function checkWorkspaceBaselineDrift(run: RunState, changedFiles: readonly string[]): string | null {
  if (!run.baseCommit) return null;
  const gitDrift = gitBaselineDrift(run);
  if (gitDrift) return gitDrift;
  if (isCowRun(run)) {
    if (run.scopeDir && !resolveSafeScopeDir(run.cwd, run.scopeDir)) {
      return `隔离范围目录 "${run.scopeDir}" 已变为符号链接、缺失或越界项目目录，已阻止写回。`;
    }
    const pfx = run.scopeDir ? `${run.scopeDir}/` : "";
    const targetRel = pfx ? changedFiles.map((f) => (f.startsWith(pfx) ? f.slice(pfx.length) : f)) : changedFiles;
    const drifted = cowCheckBaselineDrift(resolveRunTargetDir(run), run.workspaceCacheDir!, run.baseCommit, targetRel);
    return drifted.length > 0 ? `任务输入或原件已变化（${toProjectRelPaths(run, drifted).join(", ")}），请重新验证后再写回。` : null;
  }
  if (gitIso.hasGitRunStore(run.workspaceCacheDir) && !gitIso.readGitRunMeta(run.workspaceCacheDir).hostBaseCommit) {
    const drifted = gitIso.checkGitIsoBaselineDrift(run.cwd, run.workspaceCacheDir!, run.baseCommit, changedFiles);
    return drifted.length > 0 ? `任务输入或原件已变化（${drifted.join(", ")}），请重新验证后再写回。` : null;
  }
  return null;
}
export function applyPreparedWorkspace(
  run: RunState, prepared: PreparedWorkspaceApply, beforeWrite: (rel: string) => void,
): { ok: boolean; touched?: Set<string>; error?: string } {
  if (prepared.cowApply) return snapshots.cowApplyPrepared(resolveRunTargetDir(run), prepared.cowApply, beforeWrite);
  const res = worktrees.applyPreparedPatch(run.cwd, prepared.patch ?? Buffer.alloc(0));
  return res.ok ? { ok: true, touched: new Set(prepared.appliedFiles) } : res;
}
export interface SealedArtifactResolution { path?: string; unavailableReason?: string; }
function exportPreviewFile(cwd: string, out: string, source: string | Buffer): SealedArtifactResolution | null {
  if (hasSymlinkAncestor(cwd, path.relative(cwd, out))) return null;
  try {
    mkdirSync(path.dirname(out), { recursive: true });
    rmSync(out, { force: true });
    if (typeof source === "string") copyFileSync(source, out, constants.COPYFILE_EXCL);
    else writeFileSync(out, source, { flag: "wx" });
    return { path: out };
  } catch { return { unavailableReason: "预览导出失败" }; }
}
export function resolveWorkDirArtifactDetail(run: RunState, _step: StepState, baseDir: string, rel: string): SealedArtifactResolution | null {
  if (isProtectedRepoRelPath(rel) || !SAFE_RUN_ID_RE.test(run.runId) || hasSymlinkAncestor(baseDir, rel)) return null;
  const abs = path.join(baseDir, rel), st = safeLstat(abs);
  if (!st || !st.isFile()) return null;
  return { path: abs };
}
export function resolveSealedArtifactDetail(run: RunState, step: StepState, rel: string): SealedArtifactResolution | null {
  if (isProtectedRepoRelPath(rel) || !SAFE_RUN_ID_RE.test(run.runId)) return null;
  const ref = run.candidateCommit ?? step.commitSha;
  if (!ref) return null;
  const out = path.join(run.cwd, ".omp-rails", "reports", run.runId, `preview-${ref.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12)}`, rel);
  let source: string | Buffer;
  if (isCowRun(run)) {
    if (!cowSnapshotExists(run.workspaceCacheDir!, ref)) return { unavailableReason: "隔离快照已缺失" };
    const snapTree = cowSnapshotTreePath(run.workspaceCacheDir!, ref);
    if (hasSymlinkAncestor(snapTree, rel)) return null;
    const abs = path.join(snapTree, rel), st = safeLstat(abs);
    if (!st || !st.isFile()) return null;
    if (st.size > 64 * 1024 * 1024) return { unavailableReason: "超过 64 MiB 预览上限" };
    source = abs;
  } else {
    const blob = run.isGitRepo && worktrees.readGitBlobAtCommit(gitStoreOf(run), ref, rel);
    if (!blob) return null;
    source = blob;
  }
  return exportPreviewFile(run.cwd, out, source);
}
export function removeWorkspaceHandle(run: RunState, workDir?: string, branchName?: string): void {
  try {
    if (isCowRun(run)) snapshots.cowRemoveWorkspace(run.workspaceCacheDir!, workDir);
    else if (gitIso.hasGitRunStore(run.workspaceCacheDir)) gitIso.removeGitIsoWorkspace(run.workspaceCacheDir!, workDir);
    else if (run.isGitRepo) worktrees.removeStepWorktree(run.cwd, workDir, branchName);
  } catch (err) { void err; }
}
export function releaseInternalCandidateWorkspace(run: RunState): void {
  if (run.candidateBranch?.includes("_internal/")) removeWorkspaceHandle(run, run.candidateWorktree, run.candidateBranch);
}
export function cleanupRunWorkspaces(run: RunState, branches: readonly string[]): void {
  try {
    if (isCowRun(run)) snapshots.cowCleanupRun(run.workspaceCacheDir);
    else if (gitIso.hasGitRunStore(run.workspaceCacheDir)) gitIso.cleanupGitIsoRun(run.workspaceCacheDir);
    else if (run.isGitRepo) worktrees.cleanupRunWorktrees(run.cwd, run.runId, branches);
  } catch (err) { void err; }
}
