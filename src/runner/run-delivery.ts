import { existsSync } from "node:fs";
import { collectTerminalWriteSteps, projectRunStatus } from "../core/dag-graph.ts";
import { inspectChangedGovernance, isSensitiveFileAuthorized, type GovernanceHighlight } from "../core/doc-governance.ts";
import { invalidateKnowledgeAuditCache } from "../core/knowledge-audit.ts";
import { resolveSafeScopeDir } from "../core/paths.ts";
import type { RunState, StepState } from "../core/types.ts";
import { COPY_MAX_BYTES, cowSnapshotTreePath, MAX_VERIFIED_HASH_BYTES } from "./cow-manifest.ts";
import {
  capturePreApplyBackups, listUnrestorableUndoFiles, parentEscapesWorkspace, readUndoRecordRaw,
  restoreLastApplyUndo, rollbackPreApplyUndoRecord, saveApplyUndoRecord, type RestoreUndoResult,
} from "./fs-diff.ts";
import { clearRunCandidate, collectRunBranches, formatDeliveryReport, isCandidateVerified, isRunActive, loadActiveRun, withRunLock } from "./run-store.ts";
import {
  applyIntegratedVerifyOutcome, computeRunVerifyConfigHash, hasPendingPlanLevelChecks,
  isAlreadyFullyVerifiedSingleStep, verifyIntegratedCandidate,
  type IntegratedVerifyOptions, type IntegratedVerifyResult,
} from "./run-verify.ts";
import {
  applyPreparedWorkspace, buildWorkspacePreview, checkWorkspaceBaselineDrift, cleanupRunWorkspaces, createInternalWorkspace,
  isCowRun, listWorkspaceChangedFiles, mergeStepsIntoWorkDir, prepareWorkspaceApply,
  removeWorkspaceHandle, resolveRunTargetDir, toProjectRelPaths, workspaceSnapshotExists,
} from "./workspace-driver.ts";
import { inspectGitRepo, type CandidatePreview } from "./worktree.ts";

export { applyIntegratedVerifyOutcome, computeRunVerifyConfigHash, verifyIntegratedCandidate, type IntegratedVerifyOptions, type IntegratedVerifyResult };
export interface ApplyPreviewResult { run: RunState; preview: CandidatePreview | null; governance: GovernanceHighlight; unrestorableFiles: string[]; }
export interface ApprovedApplyTarget {
  runId: string; revision: number; baseCommit?: string; candidateCommit?: string;
  verifiedConfigHash?: string; changedFiles: readonly string[];
}
const cowUndoCapForRun = (run: RunState): number =>
  isCowRun(run) ? (run.isCowVolume ? MAX_VERIFIED_HASH_BYTES : COPY_MAX_BYTES) : 0;
function resolveCandidateInspectDir(run: RunState): string | undefined {
  if (!run.candidateCommit) return undefined;
  if (isCowRun(run) && run.workspaceCacheDir) return cowSnapshotTreePath(run.workspaceCacheDir, run.candidateCommit);
  return run.candidateWorktree && existsSync(run.candidateWorktree) ? run.candidateWorktree : undefined;
}
function enterZeroDiffPlanVerify(run: RunState): void {
  if (run.candidateBranch?.includes("_internal/")) removeWorkspaceHandle(run, run.candidateWorktree, run.candidateBranch);
  run.candidateCommit = run.baseCommit; run.candidateBranch = undefined; run.candidateWorktree = undefined;
  run.verifiedCandidateCommit = undefined; run.verifiedConfigHash = undefined; run.status = "verifying";
}
function buildIntegratedCandidate(
  run: RunState, terminalWrites: readonly StepState[],
): { commit?: string; branch?: string; worktree?: string } {
  if (terminalWrites.length === 1) {
    const only = terminalWrites[0]!;
    return { commit: only.commitSha, branch: only.branchName, worktree: only.worktreePath };
  }
  const termKey = terminalWrites.map((t) => t.commitSha ?? "").join(",");
  if (
    run.candidateCommit && run.pendingIntegratedReview?.commitSha === run.candidateCommit
    && run.pendingIntegratedReview.baseCommit === termKey && workspaceSnapshotExists(run, run.candidateCommit)
  ) {
    return { commit: run.candidateCommit, branch: run.candidateBranch, worktree: run.candidateWorktree };
  }
  if (run.candidateBranch?.includes("_internal/")) removeWorkspaceHandle(run, run.candidateWorktree, run.candidateBranch);
  const wt = createInternalWorkspace(run, "integrate", terminalWrites[0]!.commitSha!);
  const merged = mergeStepsIntoWorkDir(run, wt.worktreePath, terminalWrites, false);
  if (!merged.ok || !merged.headSha) {
    removeWorkspaceHandle(run, wt.worktreePath, wt.branchName); clearRunCandidate(run); run.status = "failed";
    run.error = merged.conflictFiles.length > 0
      ? `并行改动合并发生冲突（${merged.conflictFiles.join(", ")}），可追加依赖这两个分支的写步骤解决冲突，或请用户裁定。`
      : (merged.error ?? "并行改动合并失败，可追加显式合并写步骤解决或请用户裁定。");
    return {};
  }
  return { commit: merged.headSha, branch: wt.branchName, worktree: wt.worktreePath };
}
export function integrateSettledRun(run: RunState, isProjectTrusted = false): void {
  const projected = projectRunStatus(run.steps, run.budgetPaused === true);
  run.status = projected;
  const hasWorkspace = Boolean(run.baseCommit && (run.isGitRepo || run.workspaceCacheDir));
  const passedWrites = run.steps.filter((s) => s.mode === "write" && s.status === "passed" && !s.supersededByFirstPass);
  const pendingPlanCheck = hasWorkspace && hasPendingPlanLevelChecks(run, passedWrites, isProjectTrusted);
  if (projected === "completed" && pendingPlanCheck) {
    enterZeroDiffPlanVerify(run);
  } else if (projected === "ready_to_apply" && hasWorkspace) {
    const terminalWrites = collectTerminalWriteSteps(run.steps);
    if (terminalWrites.length === 0) {
      if (pendingPlanCheck) enterZeroDiffPlanVerify(run); else run.status = "completed";
    } else if (terminalWrites.some((t) => !t.commitSha || !workspaceSnapshotExists(run, t.commitSha))) {
      clearRunCandidate(run); run.status = "failed";
      run.error = "候选快照重建失败：部分已完成写步骤的隔离快照已缺失，已阻断写回并保留现场供排查。";
    } else {
      const cand = buildIntegratedCandidate(run, terminalWrites);
      if (cand.commit && run.status !== "failed") {
        const fullChanged = run.baseCommit ? listWorkspaceChangedFiles(run, run.baseCommit, cand.commit) : [];
        if (run.baseCommit && fullChanged.length === 0) {
          if (pendingPlanCheck) enterZeroDiffPlanVerify(run);
          else { if (cand.branch?.includes("_internal/")) removeWorkspaceHandle(run, cand.worktree, cand.branch); clearRunCandidate(run); run.status = "completed"; }
        } else {
          run.candidateCommit = cand.commit; run.candidateBranch = cand.branch; run.candidateWorktree = cand.worktree;
          const currentHash = computeRunVerifyConfigHash(run, isProjectTrusted);
          if (isAlreadyFullyVerifiedSingleStep(run, cand.commit, fullChanged, currentHash)) {
            run.verifiedCandidateCommit = cand.commit; run.verifiedConfigHash = currentHash; run.status = "ready_to_apply";
          } else { run.verifiedCandidateCommit = undefined; run.verifiedConfigHash = undefined; run.status = "verifying"; }
        }
      }
    }
  }
  if (hasWorkspace && (run.status === "completed" || run.status === "cancelled")) {
    cleanupRunWorkspaces(run, collectRunBranches(run));
    clearRunCandidate(run);
  }
  run.summary = formatDeliveryReport(run);
}
export const cleanupCancelledRunArtifacts = (run: RunState, branches?: readonly string[]): void => cleanupRunWorkspaces(run, branches ?? collectRunBranches(run));
export function detachCancelledStepWorktrees(targets: readonly StepState[]): { worktreePath: string; branchName?: string }[] {
  const handles: { worktreePath: string; branchName?: string }[] = [];
  for (const s of targets) {
    if (s.status !== "cancelled") continue;
    if (s.worktreePath) handles.push({ worktreePath: s.worktreePath, branchName: s.branchName });
    s.worktreePath = undefined; s.branchName = undefined; s.commitSha = undefined;
  }
  return handles;
}
export const cleanupStepWorktreeHandles = (run: RunState, handles: readonly { worktreePath: string; branchName?: string }[]): void => {
  for (const h of handles) removeWorkspaceHandle(run, h.worktreePath, h.branchName);
};
export function buildRunApplyPreview(run: RunState, isProjectTrusted: boolean): ApplyPreviewResult {
  const canPreview = run.status !== "applied" && run.status !== "applying" && run.status !== "cancelled" && run.status !== "apply_failed"
    && (run.isGitRepo || Boolean(run.workspaceCacheDir)) && Boolean(run.baseCommit) && Boolean(run.candidateCommit);
  const preview = canPreview ? buildWorkspacePreview(run, run.baseCommit!, run.candidateCommit!) : null;
  if (canPreview && run.scopeDir && !resolveSafeScopeDir(run.cwd, run.scopeDir)) {
    throw new Error(`隔离范围目录 "${run.scopeDir}" 已变为符号链接、缺失或越界项目目录，无法安全预览或写回。`);
  }
  const targetDir = resolveRunTargetDir(run);
  const projectRelFiles = preview ? toProjectRelPaths(run, preview.changedFiles) : [];
  const governance = inspectChangedGovernance({
    cwd: run.cwd, configCwd: run.launchCwd ?? run.cwd,
    inspectRoot: run.candidateWorktree && existsSync(run.candidateWorktree) ? run.candidateWorktree : run.cwd,
    ...(run.scopeDir ? { scopeDir: run.scopeDir } : {}), changedFiles: projectRelFiles, isProjectTrusted,
  });
  const candidateDir = resolveCandidateInspectDir(run);
  const unrestorableFiles = preview?.changedFiles.length
    ? toProjectRelPaths(run, listUnrestorableUndoFiles(targetDir, preview.changedFiles, run.isGitRepo ? run.baseCommit : undefined, { cowUndoCapBytes: cowUndoCapForRun(run), candidateDir }))
    : [];
  const displayPreview = preview && run.scopeDir ? { ...preview, changedFiles: projectRelFiles } : preview;
  return { run, preview: displayPreview, governance, unrestorableFiles };
}
export function isValidApprovedTarget(approved: unknown): approved is ApprovedApplyTarget {
  if (!approved || typeof approved !== "object") return false;
  const a = approved as Partial<ApprovedApplyTarget>;
  return typeof a.runId === "string" && a.runId.length > 0 && typeof a.revision === "number" && Number.isInteger(a.revision) && Array.isArray(a.changedFiles);
}
function matchesApprovedApplyTarget(run: RunState, approved: ApprovedApplyTarget, appliedProjectFiles?: readonly string[]): boolean {
  if (run.runId !== approved.runId || (run.revision ?? 0) !== approved.revision) return false;
  if (run.baseCommit !== approved.baseCommit || run.candidateCommit !== approved.candidateCommit) return false;
  if (approved.verifiedConfigHash !== undefined && run.verifiedConfigHash !== approved.verifiedConfigHash) return false;
  if (!appliedProjectFiles) return true;
  const exp = [...approved.changedFiles].sort(), act = [...appliedProjectFiles].sort();
  return exp.length === act.length && exp.every((f, i) => f === act[i]);
}
export function executeRunApply(
  run: RunState, isProjectTrusted: boolean, onBeforePatch: (() => void) | undefined, approved: ApprovedApplyTarget,
): { ok: boolean; appliedFiles: string[]; unrestorableFiles?: string[]; error?: string } {
  const fail = (error: string) => ({ ok: false, appliedFiles: [] as string[], error });
  if (!isValidApprovedTarget(approved)) return fail("写回已拦截：缺少有效的写回批准对象，禁止未经确认直接写回。");
  if (!matchesApprovedApplyTarget(run, approved)) return fail("写回已中止：锁内复核发现计划版本、基线或候选快照已相对确认时发生变化，已保留最新候选供重新预览与确认。");
  if (run.status === "completed") return { ok: true, appliedFiles: [] };
  if (run.status === "verifying") return fail("候选改动仍在集成校验中，校验完成前不可写回。");
  if (run.status === "apply_failed") return fail("上次写回过程中断，主目录可能已部分变更，请先核对文件状态，禁止重复写回。");
  if (run.status !== "ready_to_apply") return fail(`当前计划状态为 ${run.status}，尚未达到可应用状态。`);
  if (!run.isGitRepo && !run.workspaceCacheDir) return fail("当前计划未启用隔离工作区，不支持后台候选写回。");
  if (!run.baseCommit || !run.candidateCommit) {
    if (collectTerminalWriteSteps(run.steps).length > 0) return fail("候选快照尚未完成集成重建，请先执行 resume 恢复并复验后再写回。");
    if (!matchesApprovedApplyTarget(run, approved, [])) return fail("写回已中止：锁内复核发现拟写回文件清单已相对确认时发生变化，已保留最新候选供重新预览与确认。");
    cleanupRunWorkspaces(run, collectRunBranches(run)); clearRunCandidate(run);
    run.status = "applied"; run.appliedFiles = []; invalidateKnowledgeAuditCache(run.cwd);
    return { ok: true, appliedFiles: [] };
  }
  if (!isCandidateVerified(run, computeRunVerifyConfigHash(run, isProjectTrusted))) {
    return fail("候选快照尚未完成现行版本的集成复验（或项目校验规则已变更），请先执行 resume 复验后再确认写回。");
  }
  if (run.scopeDir && !resolveSafeScopeDir(run.cwd, run.scopeDir)) return fail(`隔离范围目录 "${run.scopeDir}" 已变为符号链接、缺失或越界项目目录，已阻止写回工作区。`);
  const targetDir = resolveRunTargetDir(run), prepared = prepareWorkspaceApply(run, run.baseCommit, run.candidateCommit);
  if (!prepared.ok) return fail(prepared.error ?? "候选写回准备失败。");
  if (!matchesApprovedApplyTarget(run, approved, toProjectRelPaths(run, prepared.appliedFiles))) return fail("写回已中止：锁内复核发现拟写回文件清单已相对确认时发生变化，已保留最新候选供重新预览与确认。");
  const escapingPaths = prepared.appliedFiles.filter((f) => parentEscapesWorkspace(targetDir, f));
  if (escapingPaths.length > 0) return fail(`候选改动包含越界或受保护内部路径（${escapingPaths.join(", ")}），已阻止写回工作区。`);
  const cowCap = cowUndoCapForRun(run), gitBase = run.isGitRepo ? run.baseCommit : undefined, candidateDir = resolveCandidateInspectDir(run);
  const unrestorableFiles = listUnrestorableUndoFiles(targetDir, prepared.appliedFiles, gitBase, { cowUndoCapBytes: cowCap, candidateDir });
  const prevUndoRaw = readUndoRecordRaw(run.cwd);
  const preBackups = capturePreApplyBackups(targetDir, prepared.appliedFiles, { baseCommit: gitBase, runId: run.runId, cowUndoCapBytes: cowCap });
  const meta = { runId: run.runId, baseCommit: run.baseCommit, candidateCommit: run.candidateCommit, targetRoot: targetDir };
  saveApplyUndoRecord(run.cwd, meta, preBackups, false);
  run.status = "applying"; run.ownerPid = process.pid; onBeforePatch?.();
  const applied = applyPreparedWorkspace(run, prepared);
  if (!applied.ok) {
    if (!applied.touchedAny) {
      rollbackPreApplyUndoRecord(run.cwd, prevUndoRaw, preBackups, targetDir);
      run.status = "ready_to_apply"; onBeforePatch?.();
      return fail(applied.error ?? "写回失败。");
    }
    try { saveApplyUndoRecord(run.cwd, meta, preBackups, true); } catch (err) { void err; }
    clearRunCandidate(run); run.status = "apply_failed"; run.appliedFiles = toProjectRelPaths(run, prepared.appliedFiles);
    run.error = `写回工作区中途失败（${applied.error ?? "未知错误"}），主目录可能已部分变更；已保留 .omp-rails/last-apply-undo.json 备份并禁止重复写回，请核对磁盘或撤回。`;
    run.summary = formatDeliveryReport(run); invalidateKnowledgeAuditCache(run.cwd);
    return fail(run.error);
  }
  const projectApplied = toProjectRelPaths(run, prepared.appliedFiles), projectUnrestorable = toProjectRelPaths(run, unrestorableFiles);
  try {
    saveApplyUndoRecord(run.cwd, meta, preBackups, true);
    cleanupRunWorkspaces(run, collectRunBranches(run));
    clearRunCandidate(run); run.status = "applied"; run.appliedFiles = projectApplied;
    run.autoApplied = undefined; run.autoApplyHoldReason = undefined;
    invalidateKnowledgeAuditCache(run.cwd);
    return { ok: true, appliedFiles: projectApplied, ...(projectUnrestorable.length > 0 ? { unrestorableFiles: projectUnrestorable } : {}) };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    clearRunCandidate(run); run.status = "apply_failed"; run.appliedFiles = projectApplied;
    run.error = `改动已写入工作区（涉及 ${projectApplied.join(", ")}），但写后指纹或清理发生异常（${detail}）。主目录已实际变更，请核对文件与 .omp-rails/last-apply-undo.json，切勿重复写回。`;
    run.summary = formatDeliveryReport(run); invalidateKnowledgeAuditCache(run.cwd);
    return { ok: false, appliedFiles: projectApplied, error: run.error };
  }
}
export function tryAutoApplyCandidate(run: RunState, isProjectTrusted: boolean, onPersist: () => void, isCurrent: () => boolean): void {
  if (run.applyMode !== "auto" || run.status !== "ready_to_apply" || !run.candidateCommit) return;
  withRunLock(run.cwd, () => {
    const disk = loadActiveRun(run.cwd);
    if (!disk || disk.runId !== run.runId || (disk.revision ?? 0) !== (run.revision ?? 0) || !isCurrent() || run.status !== "ready_to_apply") return;
    const hold = (reason: string): void => { run.autoApplyHoldReason = reason; run.summary = formatDeliveryReport(run); onPersist(); };
    if (!isCandidateVerified(run, computeRunVerifyConfigHash(run, isProjectTrusted))) return hold("候选快照尚未通过现行校验规则复验");
    let previewRes: ApplyPreviewResult;
    try { previewRes = buildRunApplyPreview(run, isProjectTrusted); }
    catch (err) { return hold(err instanceof Error ? err.message : String(err)); }
    const changed = previewRes.preview?.changedFiles ?? [], drift = checkWorkspaceBaselineDrift(run, changed);
    if (drift) return hold(drift);
    if (previewRes.unrestorableFiles.length > 0) return hold(`存在超出自动撤回备份范围的文件（${previewRes.unrestorableFiles.join(", ")}）`);
    const auth = run.authorizedSensitive ?? [], sensLinks = previewRes.governance.sensitiveLinks ?? [];
    const blockedSens = previewRes.governance.sensitiveFiles.filter((f) => !isSensitiveFileAuthorized(f, auth));
    if (blockedSens.length > 0 || sensLinks.length > 0) {
      return hold(`改动触及未事前约定的受保护规范/配置文件（${[...new Set([...blockedSens, ...sensLinks])].join(", ")}）`);
    }
    const approved: ApprovedApplyTarget = {
      runId: run.runId, revision: run.revision ?? 0, baseCommit: run.baseCommit,
      candidateCommit: run.candidateCommit, verifiedConfigHash: run.verifiedConfigHash, changedFiles: [...changed],
    };
    const res = executeRunApply(run, isProjectTrusted, onPersist, approved);
    if (res.ok) { run.autoApplied = true; run.autoApplyHoldReason = undefined; run.summary = formatDeliveryReport(run); onPersist(); }
    else if (run.status === "ready_to_apply") hold(res.error ?? "自动写回未能执行");
    else onPersist();
  });
}
export function executeRunUndo(run: RunState | null, cwd?: string): RestoreUndoResult {
  if (isRunActive(run)) return { ok: false, restoredFiles: [], skippedFiles: [], driftedFiles: [], error: "当前仍有进行中或暂停的任务计划，请先取消或放弃后再撤回。" };
  const targetRoot = run?.cwd ?? inspectGitRepo(cwd ?? process.cwd()).root, res = restoreLastApplyUndo(targetRoot);
  if (res.ok) {
    invalidateKnowledgeAuditCache(targetRoot);
    if (run?.status === "applied") run.summary = `已撤回本次写回（恢复 ${res.restoredFiles.length} 个文件）。`;
    else if (run?.status === "apply_failed") {
      run.status = "cancelled"; run.error = undefined;
      run.summary = `已撤回中断写回的变更（恢复 ${res.restoredFiles.length} 个文件），可重新开始任务。`;
    }
  }
  return res;
}
