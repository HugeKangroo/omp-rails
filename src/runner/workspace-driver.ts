import { spawnSync } from "node:child_process";
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveCommonWriteAncestor } from "../core/dag-graph.ts";
import { hasSymlinkAncestor, isLocalUri, isProtectedRepoRelPath, normalizeRelPath, resolveHostLocalRoot, resolveSafeScopeDir, SAFE_RUN_ID_RE, safeLstat, safeRealpath } from "../core/paths.ts";
import type { ConflictSources, RunState, StepState, WorkspaceDriverKind } from "../core/types.ts";
import * as gitIso from "./git-iso.ts";
import { isCacheBaseWritable, resolveCowProjectCacheBase, resolveWorkspaceTargetRoot } from "./iso-clone.ts";
import * as ovnfsIso from "./ovnfs-iso.ts";
import * as worktrees from "./worktree.ts";
export interface WorkspaceProbeResult {
  canWrite: boolean; driver: WorkspaceDriverKind | "none"; root: string;
  scopeRel?: string; isGitRepo: boolean; gitBaseline?: string; headSha?: string;
  ovnfsBinary?: string; ovnfsWarning?: string; blockReason?: string;
}
export interface PreparedWorkspaceApply { ok: boolean; appliedFiles: string[]; patch?: Buffer; ovnfsApply?: ovnfsIso.OvnfsPreparedApply; error?: string; }
export const isOvnfsRun = (run: Pick<RunState, "workspaceDriver" | "workspaceCacheDir">): boolean =>
  run.workspaceDriver === "ovnfs" && Boolean(run.workspaceCacheDir);
export const hostGitBaseCommit = (run: Pick<RunState, "isGitRepo" | "workspaceDriver" | "workspaceCacheDir" | "baseCommit">): string | undefined => {
  if (!run.baseCommit) return undefined;
  if (isOvnfsRun(run)) return ovnfsIso.readOvnfsRunMeta(run.workspaceCacheDir).hostBaseCommit;
  if (!run.isGitRepo) return undefined;
  if (!gitIso.hasGitRunStore(run.workspaceCacheDir)) return /^[a-f0-9]{40}$/.test(run.baseCommit) ? run.baseCommit : undefined;
  return gitIso.readGitRunMeta(run.workspaceCacheDir).hostBaseCommit;
};
export const resolveRunTargetDir = (run: Pick<RunState, "cwd" | "scopeDir">): string =>
  run.scopeDir ? path.join(run.cwd, run.scopeDir) : run.cwd;
export const toProjectRelPaths = (run: Pick<RunState, "scopeDir">, files: readonly string[]): string[] =>
  run.scopeDir ? files.map((f) => (path.isAbsolute(f) ? f : `${run.scopeDir}/${f}`)) : [...files];
const gitStoreOf = (run: Pick<RunState, "cwd" | "workspaceCacheDir">): string => gitIso.resolveGitStoreDir(run.cwd, run.workspaceCacheDir);
function selectWorkspaceDriver(git: ReturnType<typeof worktrees.inspectGitRepo>, hasScope: boolean, scopeRel: string | undefined, ompSettings?: any): WorkspaceProbeResult {
  const ready = ovnfsIso.inspectOvnfsReadiness(ompSettings);
  if (ready.configuredBackend === "auto" && ready.resolvedBin) {
    return {
      canWrite: true, driver: "ovnfs", root: git.root, isGitRepo: !hasScope && git.isGit,
      ...(git.gitBaseline ? { gitBaseline: git.gitBaseline } : {}), ...(git.headSha ? { headSha: git.headSha } : {}),
      ...(scopeRel ? { scopeRel } : {}), ovnfsBinary: ready.resolvedBin,
    };
  }
  const ovnfsWarning = ready.configuredBackend === "auto" && ready.brokenBin
    ? `检测到 ovnfs（${ready.brokenBin}）但执行异常（${ready.brokenReason ?? "无法启动"}），本次已临时降级为 Git worktree，请检查权限、配置或重装 ovnfs。`
    : undefined;
  if (!hasScope && git.isGit) return { canWrite: true, driver: "git", ...git, isGitRepo: true, ...(ovnfsWarning ? { ovnfsWarning } : {}) };
  const badHint = ready.brokenBin ? `检测到 ovnfs（${ready.brokenBin}）但无法正常执行（${ready.brokenReason ?? "异常"}），` : "未检测到 ovnfs，";
  const reason = hasScope
    ? `${badHint}暂不支持 scopeDir 子目录隔离写；请安装或修复 ovnfs（curl -fsSL https://stencil.so/ovnfs.sh | sh）或省略 scopeDir 在 Git 仓根目录执行。`
    : `当前目录不是 Git 仓库且${badHint}无法启用隔离写；请安装或修复 ovnfs（curl -fsSL https://stencil.so/ovnfs.sh | sh）或先运行 git init（只读步骤不受影响）。`;
  return { canWrite: false, driver: "none", root: git.root, isGitRepo: false, blockReason: reason };
}
export function probeWorkspace(cwd: string, scopeDir?: string, ompSettings?: any): WorkspaceProbeResult {
  const git = worktrees.inspectGitRepo(cwd, true), scope = scopeDir?.trim();
  const self = scope && !scope.split(path.sep).includes("..") && [path.resolve(cwd), safeRealpath(cwd)].includes(path.resolve(cwd, scope));
  const hasScope = Boolean(scope && !(self && safeRealpath(git.root) === safeRealpath(cwd)));
  const resolved = resolveWorkspaceTargetRoot(hasScope ? cwd : git.root, self ? undefined : scope);
  if (!resolved.ok) return { canWrite: false, driver: "none", root: git.root, isGitRepo: false, blockReason: resolved.error };
  let scopeRel: string | undefined;
  if (hasScope) {
    const rel = normalizeRelPath(path.relative(safeRealpath(git.root), resolved.root));
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || isProtectedRepoRelPath(rel) || /(^|\/)\.omp(\/|$)/i.test(rel)) {
      return { canWrite: false, driver: "none", root: git.root, isGitRepo: false, blockReason: `scopeDir "${scopeDir}" 越界或指向受保护目录。` };
    }
    scopeRel = rel;
  }
  const cacheBase = resolveCowProjectCacheBase(resolved.root);
  if (!isCacheBaseWritable(cacheBase)) {
    return { canWrite: false, driver: "none", root: git.root, isGitRepo: false, blockReason: `隔离缓存目录不可写（${cacheBase}），请检查权限或设置 OMP_RAILS_WORKSPACE_CACHE_DIR。` };
  }
  return selectWorkspaceDriver(git, hasScope, scopeRel, ompSettings);
}
export function initializeRunWorkspace(
  probe: WorkspaceProbeResult, runId: string, needsWorkspace: boolean, isProjectTrusted = true,
): Partial<Pick<RunState, "isGitRepo" | "baseCommit" | "gitBaseline" | "workspaceDriver" | "workspaceCacheDir" | "workspaceFallbackNote">> {
  if (probe.gitBaseline) worktrees.ensureWorktreeExcluded(probe.root);
  if (!needsWorkspace || !probe.canWrite) return {};
  const target = probe.scopeRel ? path.join(probe.root, probe.scopeRel) : probe.root;
  const inputs = probe.gitBaseline ? worktrees.pendingGitInputs(target, probe.isGitRepo, probe.scopeRel) : undefined;
  let fallbackNote = probe.ovnfsWarning;
  if (probe.driver === "ovnfs" && probe.ovnfsBinary) {
    try {
      const res = ovnfsIso.initOvnfsRun({
        binary: probe.ovnfsBinary, targetRoot: target, runId, isGit: probe.isGitRepo,
        headSha: probe.headSha, isProjectTrusted, dirtyInputs: inputs,
      });
      return {
        isGitRepo: probe.isGitRepo, ...(probe.gitBaseline ? { gitBaseline: probe.gitBaseline } : {}),
        baseCommit: res.baseCommit, workspaceDriver: "ovnfs", workspaceCacheDir: res.cacheDir,
      };
    } catch (err) {
      if (!probe.isGitRepo || probe.scopeRel) throw err;
      const detail = (err instanceof Error ? err.message : String(err)).slice(0, 180);
      fallbackNote = `ovnfs（${probe.ovnfsBinary}）启动失败（${detail}），本次已临时降级为 Git worktree，请检查 ovnfs status 或重装。`;
    }
  }
  const store = gitIso.initGitRunStore({ repoRoot: probe.root, runId, headSha: probe.headSha, isProjectTrusted, dirtyInputs: inputs });
  return {
    isGitRepo: true, gitBaseline: probe.gitBaseline, baseCommit: store.baseCommit, workspaceDriver: "git", workspaceCacheDir: store.cacheDir,
    ...(fallbackNote ? { workspaceFallbackNote: fallbackNote } : {}),
  };
}
export function ensureRunWorkspaceBaseline(run: RunState, isProjectTrusted = true, ompSettings?: any): void {
  if (isOvnfsRun(run) && run.baseCommit && ovnfsIso.ovnfsSnapshotExists(run.workspaceCacheDir!, run.baseCommit)) return;
  if (!isOvnfsRun(run) && run.isGitRepo && run.baseCommit && gitIso.hasGitRunStore(run.workspaceCacheDir)) return;
  if (run.steps.some((s) => s.commitSha && !workspaceSnapshotExists(run, s.commitSha))) {
    throw new Error("已完成计划的历史隔离快照已回收，无法基于已清理写步骤继续追加，请启动新计划。");
  }
  const probe = probeWorkspace(run.cwd, run.scopeDir, ompSettings);
  if (!probe.canWrite) throw new Error(probe.blockReason ?? "当前目录无法启用隔离写工作区。");
  Object.assign(run, initializeRunWorkspace(probe, run.runId, true, isProjectTrusted));
  for (const s of run.steps) if (s.worktreePath && !existsSync(s.worktreePath)) s.worktreePath = undefined;
}
export const createStepWorkspace = (run: RunState, stepId: string, baseRef: string): worktrees.WorktreeHandle => isOvnfsRun(run)
  ? ovnfsIso.ovnfsCreateWorkspace({ cacheDir: run.workspaceCacheDir!, kind: "step", id: stepId, baseRef })
  : gitIso.attachGitIsoWorkspace({ cacheDir: run.workspaceCacheDir!, kind: "step", id: stepId, baseCommit: baseRef });
function extractLegacyGitCandidate(repoRoot: string, baseRef: string): worktrees.WorktreeHandle {
  const dir = mkdtempSync(path.join(tmpdir(), "rails-legacy-prev-"));
  const idx = `${dir}.index`, gitDir = path.join(repoRoot, ".git"), env = { ...process.env, GIT_INDEX_FILE: idx };
  try {
    const rd = spawnSync("git", ["--git-dir", gitDir, "read-tree", baseRef], { encoding: "utf8", env });
    if (rd.status === 0) spawnSync("git", ["--git-dir", gitDir, "--work-tree", dir, "checkout-index", "-a", "-f"], { encoding: "utf8", env });
  } finally { rmSync(idx, { force: true }); }
  return { worktreePath: dir, branchName: "/_internal/legacy-preview", baseCommit: baseRef };
}
export const createInternalWorkspace = (run: RunState, kind: "clean" | "verify" | "integrate", baseRef: string, tag?: string): worktrees.WorktreeHandle =>
  isOvnfsRun(run)
    ? ovnfsIso.ovnfsCreateWorkspace({ cacheDir: run.workspaceCacheDir!, kind, id: tag ?? kind, baseRef })
    : (gitIso.hasGitRunStore(run.workspaceCacheDir)
      ? gitIso.attachGitIsoWorkspace({ cacheDir: run.workspaceCacheDir!, kind, id: tag ?? kind, baseCommit: baseRef, skipFullClone: tag === "preview" })
      : extractLegacyGitCandidate(run.cwd, baseRef));
export const mergeWorkspaceSnapshots = (run: RunState, workDir: string, commonBaseRef: string, parentRefs: readonly string[], options?: { keepConflicts?: boolean }): worktrees.MergeResult => isOvnfsRun(run)
  ? ovnfsIso.ovnfsMergeSnapshots(run.workspaceCacheDir!, workDir, commonBaseRef, parentRefs, options)
  : worktrees.mergeCommitsIntoWorktree(workDir, parentRefs, options);
export function mergeStepsIntoWorkDir(
  run: RunState, workDir: string, branchSteps: readonly StepState[], keepConflicts = false,
): worktrees.MergeResult & { conflictSources?: ConflictSources } {
  const mergedSteps: StepState[] = [branchSteps[0]!];
  let headSha = branchSteps[0]!.commitSha;
  const nonGitOvnfs = isOvnfsRun(run) && !ovnfsIso.readOvnfsRunMeta(run.workspaceCacheDir).isGit;
  for (const nextStep of branchSteps.slice(1)) {
    const lcaRes = resolveCommonWriteAncestor(run.steps, mergedSteps, nextStep);
    if (nonGitOvnfs && lcaRes.ambiguous) {
      return { ok: false, conflictFiles: [], error: "并行分支存在多个不可比共同祖先，非 Git 隔离模式无法自动合并；请改为串行写步骤或基于当前基线重新拆分执行。" };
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
export const sealWorkspaceStep = (run: RunState, workDir: string, stepId: string, title: string, baseRef?: string, isMerge = false, prevRef?: string): worktrees.CommitStepResult => isOvnfsRun(run)
  ? ovnfsIso.ovnfsSealStepChanges(run.workspaceCacheDir!, workDir, stepId, title, baseRef ?? run.baseCommit!, isMerge, prevRef)
  : worktrees.commitStepChanges(workDir, stepId, title, baseRef);
export const findWorkspaceConflicts = (run: RunState, workDir: string, files: readonly string[], baseRef?: string): string[] => isOvnfsRun(run)
  ? ovnfsIso.ovnfsFindUnresolvedConflicts(run.workspaceCacheDir!, workDir, files, baseRef)
  : worktrees.findUnresolvedConflictFiles(workDir, files, baseRef);
export const listWorkspaceUnmergedPaths = (run: RunState, workDir: string): string[] =>
  isOvnfsRun(run) ? ovnfsIso.ovnfsListUnmergedPaths(run.workspaceCacheDir!, workDir) : worktrees.listUnmergedConflictPaths(workDir);
export const listWorkspaceIgnoredFiles = (run: RunState, workDir: string): string[] =>
  isOvnfsRun(run) ? [] : worktrees.listIgnoredUntrackedFiles(workDir);
export const isWorkspaceClean = (run: RunState, verifyDir: string, expectedRef?: string): boolean =>
  isOvnfsRun(run) ? ovnfsIso.ovnfsIsWorkspaceCleanAt(run.workspaceCacheDir!, verifyDir, expectedRef) : worktrees.isWorktreeCleanAt(verifyDir, expectedRef);
export const workspaceSnapshotExists = (run: RunState, ref?: string): boolean =>
  Boolean(ref) && (isOvnfsRun(run) ? ovnfsIso.ovnfsSnapshotExists(run.workspaceCacheDir!, ref!) : worktrees.commitExists(gitStoreOf(run), ref!));
export const listWorkspaceChangedFiles = (run: RunState, baseRef: string, headRef: string, candidateDir?: string): string[] =>
  isOvnfsRun(run) ? ovnfsIso.ovnfsListChangedFilesBetween(run.workspaceCacheDir!, baseRef, headRef, candidateDir) : worktrees.listChangedFilesBetween(gitStoreOf(run), baseRef, headRef);
export function buildWorkspacePreview(run: RunState, baseRef: string, candidateRef: string, options?: { omitPatch?: boolean; candidateDir?: string }): worktrees.CandidatePreview {
  if (isOvnfsRun(run)) return ovnfsIso.ovnfsBuildPreview(run.workspaceCacheDir!, baseRef, candidateRef, options);
  const inputEdits = gitIso.hasGitRunStore(run.workspaceCacheDir) ? gitIso.readGitRunMeta(run.workspaceCacheDir).inputEdits : undefined;
  return worktrees.buildCandidatePreview(gitStoreOf(run), baseRef, candidateRef, inputEdits, options?.omitPatch);
}
export function prepareWorkspaceApply(run: RunState, baseRef: string, candidateRef: string, candidateDir?: string): PreparedWorkspaceApply {
  if (isOvnfsRun(run)) return ovnfsIso.ovnfsPrepareApply(resolveRunTargetDir(run), run.workspaceCacheDir!, baseRef, candidateRef, candidateDir);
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
  if (run.scopeDir && !resolveSafeScopeDir(run.cwd, run.scopeDir)) {
    return `隔离范围目录 "${run.scopeDir}" 已变为符号链接、缺失或越界项目目录，已阻止写回。`;
  }
  if (isOvnfsRun(run)) {
    const pfx = run.scopeDir ? `${run.scopeDir}/` : "";
    const targetRel = pfx ? changedFiles.map((f) => (f.startsWith(pfx) ? f.slice(pfx.length) : f)) : changedFiles;
    const drifted = ovnfsIso.ovnfsCheckBaselineDrift(resolveRunTargetDir(run), run.workspaceCacheDir!, targetRel);
    return drifted.length > 0 ? `任务输入或原件已变化（${toProjectRelPaths(run, drifted).join(", ")}），请重新验证后再写回。` : null;
  }
  if (gitIso.hasGitRunStore(run.workspaceCacheDir) && !gitIso.readGitRunMeta(run.workspaceCacheDir).hostBaseCommit) {
    const drifted = gitIso.checkGitIsoBaselineDrift(run.cwd, run.workspaceCacheDir!, run.baseCommit, changedFiles);
    return drifted.length > 0 ? `任务输入或原件已变化（${drifted.join(", ")}），请重新验证后再写回。` : null;
  }
  return null;
}
export function applyPreparedWorkspace(
  run: RunState, prepared: PreparedWorkspaceApply, beforeWrite: (rel: string) => void, candidateDir?: string,
): { ok: boolean; touched?: Set<string>; error?: string } {
  if (prepared.ovnfsApply) return ovnfsIso.ovnfsApplyPrepared(resolveRunTargetDir(run), prepared.ovnfsApply, beforeWrite, candidateDir);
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
function validArtifactFile(baseDir: string, rel: string) {
  if (hasSymlinkAncestor(baseDir, rel)) return null;
  const abs = path.join(baseDir, rel), st = safeLstat(abs);
  return st?.isFile() ? { abs, st } : null;
}
export function resolveWorkDirArtifactDetail(run: RunState, _step: StepState, baseDir: string, rel: string): SealedArtifactResolution | null {
  if (isProtectedRepoRelPath(rel) || !SAFE_RUN_ID_RE.test(run.runId)) return null;
  const hit = validArtifactFile(baseDir, rel);
  return hit ? { path: hit.abs } : null;
}
export function resolveSealedArtifactDetail(run: RunState, step: StepState, rel: string): SealedArtifactResolution | null {
  if (isProtectedRepoRelPath(rel) || !SAFE_RUN_ID_RE.test(run.runId)) return null;
  const ref = run.candidateCommit ?? step.commitSha;
  if (!ref) return null;
  const localRoot = (run.localArtifactsDir ??= resolveHostLocalRoot(undefined, run.cwd, run.sessionId));
  const out = path.join(localRoot, "rails", run.runId, `preview-${ref.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64)}`, rel);
  if (isOvnfsRun(run)) {
    if (!ovnfsIso.ovnfsSnapshotExists(run.workspaceCacheDir!, ref)) return { unavailableReason: "隔离快照已缺失" };
    return withInternalWorkspace(run, "clean", ref, "artifact", (copy) => {
      const hit = validArtifactFile(copy.worktreePath, rel);
      if (!hit) return null;
      return hit.st.size > 64 * 1024 * 1024 ? { unavailableReason: "超过 64 MiB 预览上限" } : exportPreviewFile(localRoot, out, hit.abs);
    });
  }
  const blob = run.isGitRepo && worktrees.readGitBlobAtCommit(gitStoreOf(run), ref, rel);
  return blob ? exportPreviewFile(localRoot, out, blob) : null;
}
function resolveArtifactEntries(run: RunState, step: StepState, paths: readonly string[], mode: "display" | "readable"): string[] {
  const display = toProjectRelPaths(run, paths);
  const canInspect = Boolean(run.baseCommit && run.status !== "applied" && run.status !== "completed");
  const hasSealedRef = Boolean(run.candidateCommit ?? step.commitSha);
  const candWt = run.candidateWorktree && existsSync(run.candidateWorktree) ? run.candidateWorktree : "";
  const fallbackBase = hasSealedRef ? "" : (candWt || (step.worktreePath && existsSync(step.worktreePath) ? step.worktreePath : ""));
  return paths.map((p, i) => {
    if (isLocalUri(p) || path.isAbsolute(p)) return p;
    if (!canInspect) return display[i]!;
    const detail = hasSealedRef
      ? resolveSealedArtifactDetail(run, step, p)
      : (fallbackBase ? resolveWorkDirArtifactDetail(run, step, fallbackBase, p) : null);
    if (mode === "readable") return detail?.path ?? display[i]!;
    return detail?.path ? `${display[i]} (${detail.path})` : (detail?.unavailableReason ? `${display[i]}（不可预览：${detail.unavailableReason}）` : display[i]!);
  });
}
export const resolveDisplayArtifactPaths = (run: RunState, step: StepState, paths: readonly string[]): string[] =>
  resolveArtifactEntries(run, step, paths, "display");
export const resolveReadableArtifactPaths = (run: RunState, step: StepState, paths: readonly string[]): string[] =>
  resolveArtifactEntries(run, step, paths, "readable");
export function removeWorkspaceHandle(run: RunState, workDir?: string, branchName?: string): void {
  try {
    if (isOvnfsRun(run)) ovnfsIso.ovnfsRemoveWorkspace(run.workspaceCacheDir!, workDir);
    else if (gitIso.hasGitRunStore(run.workspaceCacheDir)) gitIso.removeGitIsoWorkspace(run.workspaceCacheDir!, workDir);
    else if (branchName === "/_internal/legacy-preview" && workDir?.startsWith(tmpdir())) rmSync(workDir, { recursive: true, force: true });
  } catch (err) { void err; }
}
export function withInternalWorkspace<T>(
  run: RunState, kind: "clean" | "verify" | "integrate", baseRef: string, tag: string | undefined,
  fn: (wt: worktrees.WorktreeHandle) => T,
): T {
  const wt = createInternalWorkspace(run, kind, baseRef, tag);
  const clean = () => removeWorkspaceHandle(run, wt.stageRoot ?? wt.worktreePath, wt.branchName);
  try {
    const out = fn(wt);
    return out instanceof Promise ? (out.finally(clean) as T) : (clean(), out);
  } catch (err) { clean(); throw err; }
}
export function releaseInternalCandidateWorkspace(run: RunState): void {
  if (run.candidateBranch?.includes("_internal/")) removeWorkspaceHandle(run, run.candidateWorktree, run.candidateBranch);
}
export function cleanupRunWorkspaces(run: RunState, _branches: readonly string[]): void {
  try {
    if (isOvnfsRun(run)) ovnfsIso.ovnfsCleanupRun(run.workspaceCacheDir);
    else if (gitIso.hasGitRunStore(run.workspaceCacheDir)) gitIso.cleanupGitIsoRun(run.workspaceCacheDir);
  } catch (err) { void err; }
}
