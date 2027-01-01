import { resolveDeliverableWriteSteps, winnerLineageIds } from "../core/dag-graph.ts";
import { collectAutoApplyApprovalHolds, extractDeterministicApprovalFacts, inspectChangedGovernance, type GovernanceHighlight } from "../core/doc-governance.ts";
import { parentEscapesWorkspace, resolveSafeScopeDir } from "../core/paths.ts";
import { errText, type RunState, type StepState } from "../core/types.ts";
import { hasVerifiedCommands } from "./fast-verify.ts";
import { capturePreApplyBackups, captureWorkspaceFingerprint, COPY_MAX_BYTES, fingerprintsEqual, listUnrestorableUndoFiles, MAX_VERIFIED_HASH_BYTES,
  readUndoRecordRaw, restoreLastApplyUndo, rollbackPreApplyUndoRecord, saveApplyUndoRecord, type RestoreUndoResult } from "./fs-diff.ts";
import { buildRunGovernanceAuthInput } from "./reports.ts";
import { clearRunCandidate, collectRunBranches, formatDeliveryReport, isCandidateVerified, markUnsatisfiableRunSteps, projectSafeRunStatus } from "./run-store.ts";
import { isRunActive, loadSessionRunById, withRunLock } from "./run-lock.ts";
import { applyIntegratedVerifyOutcome, checkRunGrantViolation, computeRunVerifyConfigHash, hasPendingPlanLevelChecks, integratedVerifyPlan,
  isAlreadyFullyVerifiedSingleStep, passedWriteSteps, tryRebaseCandidateOntoLiveWorkspace, trySpawnIntegratedAutoRepair, verifyIntegratedCandidate } from "./run-verify.ts";
import type { SchedulerRuntime } from "./step-verify.ts";
import * as workspace from "./workspace-driver.ts";
import { inspectGitRepo, type CandidatePreview } from "./worktree.ts";
export interface ApplyPreviewResult { run: RunState; preview: CandidatePreview | null; governance: GovernanceHighlight; unrestorableFiles: string[]; approvalHolds: string[]; approvalFacts: string[]; }
export interface ApprovedApplyTarget {
  runId: string; revision: number; baseCommit?: string; candidateCommit?: string;
  verifiedConfigHash?: string; changedFiles: readonly string[]; unrestorableFiles?: readonly string[]; sensitiveKey?: string;
}
export interface SensitiveScope { sensitiveFiles: readonly string[]; sensitiveLinks?: readonly string[]; }
export const sensitiveKey = ({ sensitiveFiles, sensitiveLinks = [] }: SensitiveScope): string | undefined =>
  sensitiveFiles.length || sensitiveLinks.length ? JSON.stringify([sensitiveFiles, sensitiveLinks]) : undefined;
export function approvePreview({ run, preview, governance, unrestorableFiles }: ApplyPreviewResult): ApprovedApplyTarget {
  return {
    runId: run.runId, revision: run.revision ?? 0, baseCommit: run.baseCommit, candidateCommit: run.candidateCommit,
    verifiedConfigHash: run.verifiedConfigHash, changedFiles: [...(preview?.changedFiles ?? [])], unrestorableFiles, sensitiveKey: sensitiveKey(governance),
  };
}
const cowUndoCapForRun = (run: RunState): number =>
  workspace.isOvnfsRun(run) ? MAX_VERIFIED_HASH_BYTES : (!workspace.hostGitBaseCommit(run) ? COPY_MAX_BYTES : 0);
const inspectCandidate = <T>(run: RunState, inspect: (dir?: string) => T, enabled = true): T =>
  enabled && run.candidateCommit ? workspace.withInternalWorkspace(run, "clean", run.candidateCommit, "preview", (wt) => inspect(wt.worktreePath)) : inspect();
function enterZeroDiffPlanVerify(run: RunState): void {
  workspace.releaseInternalCandidateWorkspace(run);
  Object.assign(run, { candidateCommit: run.baseCommit, candidateBranch: undefined, candidateWorktree: undefined, verifiedCandidateCommit: undefined, verifiedConfigHash: undefined, status: "verifying" });
}
function buildIntegratedCandidate(
  run: RunState, terminalWrites: readonly StepState[], isProjectTrusted = false, ompSettings?: any,
): { commit?: string; branch?: string; worktree?: string } {
  if (terminalWrites.length === 1) {
    const only = terminalWrites[0]!;
    return { commit: only.commitSha, branch: only.branchName, worktree: only.worktreePath };
  }
  const termKey = terminalWrites.map((t) => t.commitSha ?? "").join(",");
  if (
    run.candidateCommit && run.pendingIntegratedReview?.commitSha === run.candidateCommit
    && run.pendingIntegratedReview.baseCommit === termKey && workspace.workspaceSnapshotExists(run, run.candidateCommit)
  ) {
    return { commit: run.candidateCommit, branch: run.candidateBranch, worktree: run.candidateWorktree };
  }
  workspace.releaseInternalCandidateWorkspace(run);
  const wt = workspace.createInternalWorkspace(run, "integrate", terminalWrites[0]!.commitSha!);
  const merged = workspace.mergeStepsIntoWorkDir(run, wt.worktreePath, terminalWrites, false);
  if (!merged.ok || !merged.headSha) {
    workspace.removeWorkspaceHandle(run, wt.worktreePath, wt.branchName);
    run.conflictSources = merged.conflictSources;
    const src = merged.conflictSources, conflictDeps = src?.merged.length === 1 ? [src.merged[0]!, src.incoming] : [];
    if (run.isGitRepo && !merged.binaryConflict && merged.conflictFiles.length > 0 && conflictDeps.length === 2) {
      const reason = `并行改动合并发生文本冲突（${merged.conflictFiles.join(", ")}），请整合两侧有效改动并彻底清除冲突标记。`;
      if (trySpawnIntegratedAutoRepair(run, { reason, dependsOn: conflictDeps, isProjectTrusted, ompSettings })) return {};
    }
    clearRunCandidate(run); run.status = "failed"; run.conflictSources = merged.conflictSources;
    run.error = merged.conflictFiles.length > 0
      ? `并行改动合并发生冲突（${merged.conflictFiles.join(", ")}），可追加依赖这两个分支的写步骤解决冲突，或请用户裁定。`
      : (merged.error ?? "并行改动合并失败，可追加显式合并写步骤解决或请用户裁定。");
    return {};
  }
  return { commit: merged.headSha, branch: wt.branchName, worktree: wt.worktreePath };
}
export function integrateSettledRun(run: RunState, isProjectTrusted = false, ompSettings?: any): void {
  const projected = projectSafeRunStatus(run, "integrate");
  run.status = projected;
  const hasWorkspace = Boolean(run.baseCommit && (run.isGitRepo || run.workspaceCacheDir));
  const passedWrites = passedWriteSteps(run);
  const pendingPlanCheck = hasWorkspace && hasPendingPlanLevelChecks(run, passedWrites, isProjectTrusted);
  if (projected === "completed" && pendingPlanCheck) {
    enterZeroDiffPlanVerify(run);
  } else if (projected === "ready_to_apply" && hasWorkspace) {
    const terminalWrites = resolveDeliverableWriteSteps(run);
    if (terminalWrites.length === 0) {
      if (pendingPlanCheck) enterZeroDiffPlanVerify(run); else run.status = "completed";
    } else if (terminalWrites.some((t) => !t.commitSha || !workspace.workspaceSnapshotExists(run, t.commitSha))) {
      clearRunCandidate(run); run.status = "failed";
      run.error = "候选快照重建失败：部分已完成写步骤的隔离快照已缺失，已阻断写回并保留现场供排查。";
    } else {
      const cand = buildIntegratedCandidate(run, terminalWrites, isProjectTrusted, ompSettings);
      if (cand.commit && run.status !== "failed") {
        const fullChanged = run.baseCommit ? workspace.listWorkspaceChangedFiles(run, run.baseCommit, cand.commit) : [];
        if (run.baseCommit && fullChanged.length === 0) {
          if (pendingPlanCheck) enterZeroDiffPlanVerify(run);
          else { if (cand.branch?.includes("_internal/")) workspace.removeWorkspaceHandle(run, cand.worktree, cand.branch); clearRunCandidate(run); run.status = "completed"; }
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
    workspace.cleanupRunWorkspaces(run, collectRunBranches(run));
    clearRunCandidate(run);
  }
  run.summary = formatDeliveryReport(run);
}
export function detachCancelledStepWorktrees(targets: readonly StepState[]): { worktreePath: string; branchName?: string }[] {
  const handles: { worktreePath: string; branchName?: string }[] = [];
  for (const s of targets) {
    if (s.status !== "cancelled") continue;
    if (s.worktreePath) handles.push({ worktreePath: s.worktreePath, branchName: s.branchName });
    s.worktreePath = undefined; s.branchName = undefined; s.commitSha = undefined;
  }
  return handles;
}
export const cleanupStepWorktreeHandles = (run: RunState, handles: readonly { worktreePath: string; branchName?: string }[]): void =>
  handles.forEach((h) => workspace.removeWorkspaceHandle(run, h.worktreePath, h.branchName));
export function settleCancelledStepWorktrees(
  run: RunState, cancelled: readonly StepState[], persist: () => boolean, wholeRun = false,
): boolean {
  const now = Date.now();
  for (const s of cancelled) {
    if (s.status === "running") { s.status = "cancelled"; s.decision = undefined; s.finishedAt = now; }
  }
  markUnsatisfiableRunSteps(run);
  run.status = wholeRun || run.status === "cancelled" ? "cancelled" : projectSafeRunStatus(run);
  const staleWts = detachCancelledStepWorktrees(cancelled);
  if (run.status === "cancelled") {
    const branches = collectRunBranches(run);
    clearRunCandidate(run); run.summary = formatDeliveryReport(run);
    if (persist()) workspace.cleanupRunWorkspaces(run, branches);
    return true;
  }
  if (run.status === "failed" || run.status === "completed") run.summary = formatDeliveryReport(run);
  if (persist()) cleanupStepWorktreeHandles(run, staleWts);
  return false;
}
function inspectRunGovernance(run: RunState, isProjectTrusted: boolean, changedFiles: readonly string[], inspectRoot?: string): GovernanceHighlight {
  return inspectChangedGovernance({ cwd: run.cwd, configCwd: run.launchCwd, scopeDir: run.scopeDir, changedFiles, inspectRoot, isProjectTrusted });
}
export function buildRunApplyPreview(run: RunState, isProjectTrusted: boolean, options?: { omitPatch?: boolean }): ApplyPreviewResult {
  const canPreview = run.status !== "applied" && run.status !== "applying" && run.status !== "cancelled" && run.status !== "apply_failed"
    && (run.isGitRepo || Boolean(run.workspaceCacheDir)) && Boolean(run.baseCommit) && Boolean(run.candidateCommit);
  if (canPreview && run.scopeDir && !resolveSafeScopeDir(run.cwd, run.scopeDir)) {
    throw new Error(`隔离范围目录 "${run.scopeDir}" 已变为符号链接、缺失或越界项目目录，无法安全预览或写回。`);
  }
  const targetDir = workspace.resolveRunTargetDir(run);
  return inspectCandidate(run, (candidateDir) => {
    const rawPreview = canPreview ? workspace.buildWorkspacePreview(run, run.baseCommit!, run.candidateCommit!, { omitPatch: options?.omitPatch, candidateDir }) : null;
    const projectRelFiles = rawPreview ? workspace.toProjectRelPaths(run, rawPreview.changedFiles) : [];
    const inputEdits = rawPreview?.inputEdits?.length ? workspace.toProjectRelPaths(run, rawPreview.inputEdits) : [];
    const preview = rawPreview
      ? { changedFiles: projectRelFiles, diffStat: rawPreview.diffStat, diffPatch: rawPreview.diffPatch, truncated: rawPreview.truncated, ...(inputEdits.length ? { inputEdits } : {}) }
      : null;
    const governance = inspectRunGovernance(run, isProjectTrusted, projectRelFiles, candidateDir);
    const unrestorableFiles = rawPreview?.changedFiles.length
      ? workspace.toProjectRelPaths(run, listUnrestorableUndoFiles(targetDir, rawPreview.changedFiles, workspace.hostGitBaseCommit(run), { cowUndoCapBytes: cowUndoCapForRun(run), candidateDir }))
      : [];
    const approvalHolds = collectRunApprovalHolds(run, isProjectTrusted, projectRelFiles, candidateDir, governance);
    const approvalFacts = approvalHolds.length || unrestorableFiles.length
      ? extractDeterministicApprovalFacts(candidateDir ?? targetDir, approvalHolds, unrestorableFiles) : [];
    return { run, preview, governance, unrestorableFiles, approvalHolds, approvalFacts };
  }, canPreview);
}
export function isValidApprovedTarget(approved: unknown): approved is ApprovedApplyTarget {
  if (!approved || typeof approved !== "object") return false;
  const a = approved as Partial<ApprovedApplyTarget>;
  return typeof a.runId === "string" && a.runId.length > 0 && typeof a.revision === "number" && Number.isInteger(a.revision)
    && Array.isArray(a.changedFiles) && (a.unrestorableFiles === undefined || Array.isArray(a.unrestorableFiles));
}
function matchesApproval(run: RunState, approved: ApprovedApplyTarget): boolean {
  return run.runId === approved.runId && (run.revision ?? 0) === approved.revision && run.baseCommit === approved.baseCommit
    && run.candidateCommit === approved.candidateCommit && run.verifiedConfigHash === approved.verifiedConfigHash;
}
function sameFiles(left: readonly string[], right: readonly string[]): boolean {
  const exp = [...left].sort(), act = [...right].sort();
  return exp.length === act.length && exp.every((f, i) => f === act[i]);
}
function prepareUndo(run: RunState, targetRoot: string, files: readonly string[], approved: ApprovedApplyTarget, candidateDir?: string) {
  const baseCommit = workspace.hostGitBaseCommit(run), cowUndoCapBytes = cowUndoCapForRun(run);
  const limited = listUnrestorableUndoFiles(targetRoot, files, baseCommit, { cowUndoCapBytes, candidateDir });
  const expected = new Map(files.map((rel) => [rel, captureWorkspaceFingerprint(candidateDir!, rel)]));
  const unrestorableFiles = workspace.toProjectRelPaths(run, limited);
  if (!sameFiles(approved.unrestorableFiles ?? [], unrestorableFiles)) throw new Error("无法完整撤回的文件清单与确认时不一致，请重新预览并确认。");
  const prevUndoRaw = readUndoRecordRaw(run.cwd);
  const preBackups = capturePreApplyBackups(targetRoot, files, { baseCommit, runId: run.runId, cowUndoCapBytes });
  const unexpected = preBackups.find((entry) => entry.skippedTooLarge && !limited.includes(entry.relPath));
  if (unexpected) throw new Error(`超出已确认的备份范围：${unexpected.relPath}`);
  const originals = new Map(preBackups.map((b) => [b.relPath, b.pre!]));
  function checkOriginal(rel: string, allowPrunedDir = false) {
    const original = originals.get(rel)!, current = captureWorkspaceFingerprint(targetRoot, rel);
    if (allowPrunedDir && original.kind === "dir" && !current.exists) return;
    if (!fingerprintsEqual(original, current)) throw new Error(`备份后原件已变更，已停止写回：${rel}`);
  }
  const meta = { runId: run.runId, baseCommit: baseCommit ?? run.baseCommit, candidateCommit: run.candidateCommit, targetRoot };
  saveApplyUndoRecord(run.cwd, meta, preBackups, false);
  return { prevUndoRaw, preBackups, meta, unrestorableFiles, expected, checkOriginal };
}
export function checkCandidateApplyReady(run: RunState, isProjectTrusted: boolean, requireSnapshot = true): string | undefined {
  if (run.undone) return "已撤回的改动不可再次写回。";
  if (run.status === "completed") return;
  if (run.status === "verifying") return "候选改动仍在集成校验中，校验完成前不可写回，请等待自动唤醒。";
  if (run.status === "apply_failed") return run.error ?? "上次写回过程中断，主目录可能已部分变更，请先核对文件状态，禁止重复写回。";
  if (run.status !== "ready_to_apply") return `当前计划状态为 ${run.status}，尚未达到可应用状态，请待就绪后重新预览确认。`;
  if (requireSnapshot) {
    if (!run.isGitRepo && !run.workspaceCacheDir) return "当前计划未启用隔离工作区，不支持后台候选写回。";
    if (!run.baseCommit || !run.candidateCommit) return "候选快照尚未完成集成重建，请先执行 resume 恢复并复验后再写回。";
  }
  if ((requireSnapshot || run.candidateCommit) && !isCandidateVerified(run, computeRunVerifyConfigHash(run, isProjectTrusted))) {
    return "候选快照尚未完成现行版本的集成复验（或项目校验规则已变更），请先执行 resume 复验后再确认写回。";
  }
}
function applyBarrier(run: RunState, approved: ApprovedApplyTarget, isProjectTrusted: boolean): string | undefined {
  if (!isValidApprovedTarget(approved)) return "写回已拦截：缺少有效的写回批准对象，禁止未经确认直接写回。";
  if (!matchesApproval(run, approved)) return "写回已中止：锁内复核发现计划版本、基线或候选快照已相对确认时发生变化，已保留最新候选供重新预览与确认。";
  const notReady = checkCandidateApplyReady(run, isProjectTrusted, true);
  if (notReady) return notReady;
  if (run.scopeDir && !resolveSafeScopeDir(run.cwd, run.scopeDir)) return `隔离范围目录 "${run.scopeDir}" 已变为符号链接、缺失或越界项目目录，已阻止写回工作区。`;
}
function finalizeApply(run: RunState, undo: ReturnType<typeof prepareUndo>, applied: ReturnType<typeof workspace.applyPreparedWorkspace>) {
  const { meta, expected, preBackups } = undo;
  let error: string | undefined;
  const written: string[] = [], untouched: string[] = [], unknown: string[] = [];
  try {
    for (const b of preBackups) {
      const current = captureWorkspaceFingerprint(meta.targetRoot, b.relPath), touched = applied.touched?.has(b.relPath);
      const after = touched ? expected.get(b.relPath)! : b.pre!;
      if (!fingerprintsEqual(current, after)) unknown.push(b.relPath);
      else if (!touched) untouched.push(b.relPath);
      else { b.after = after; written.push(b.relPath); }
    }
    if (!unknown.length) saveApplyUndoRecord(run.cwd, meta, preBackups.filter((b) => b.after), true);
    if (!applied.ok || unknown.length) {
      const list = (paths: string[]) => workspace.toProjectRelPaths(run, paths).join(", ") || "无";
      error = `写回异常（${applied.error ?? "写后指纹与候选不符"}）。已写：${list(written)}。未写：${list(untouched)}。状态不明：${list(unknown)}。已保留备份，请核对磁盘，切勿重复写回。`;
    }
  } catch (err) {
    error = `工作区已变更，但写后指纹或清理发生异常（${errText(err)}）。请核对文件与 .omp-rails/last-apply-undo.json，切勿重复写回。`;
  }
  return { error, appliedFiles: workspace.toProjectRelPaths(run, written), shouldCleanup: !error && applied.ok && !unknown.length };
}
const collectRunApprovalHolds = (run: RunState, isProjectTrusted: boolean, changedFiles: readonly string[], candidateDir?: string, governance?: GovernanceHighlight): string[] =>
  collectAutoApplyApprovalHolds(buildRunGovernanceAuthInput(run, isProjectTrusted, passedWriteSteps(run), changedFiles, candidateDir, governance));
function checkPatchApproval(
  run: RunState, isProjectTrusted: boolean, approved: ApprovedApplyTarget, canAutoApply?: () => boolean, candidateDir?: string,
): string | undefined {
  if (canAutoApply && (run.applyMode !== "auto" || !canAutoApply())) return "当前会话不再满足自动写回条件";
  const current = inspectRunGovernance(run, isProjectTrusted, approved.changedFiles, candidateDir);
  if (sensitiveKey(current) !== approved.sensitiveKey) return "受保护文件或符号链接映射已变化，请重新预览并确认。";
  if (canAutoApply && collectRunApprovalHolds(run, isProjectTrusted, approved.changedFiles, candidateDir, current).length > 0) {
    return "受保护文件审批规则已变化，请重新预览并确认。";
  }
}
function checkApplyFileScope(run: RunState, targetDir: string, files: readonly string[], isProjectTrusted: boolean): string | undefined {
  const grantErr = checkRunGrantViolation(run, isProjectTrusted, workspace.toProjectRelPaths(run, files));
  if (grantErr) return `候选改动${grantErr}，已阻止写回工作区。`;
  const escaping = files.filter((f) => parentEscapesWorkspace(targetDir, f));
  if (escaping.length > 0) return `候选改动包含越界或受保护内部路径（${escaping.join(", ")}），已阻止写回工作区。`;
}
export function executeRunApply(
  run: RunState, isProjectTrusted: boolean, onBeforePatch: (() => void) | undefined, approved: ApprovedApplyTarget, canAutoApply?: () => boolean,
): { ok: boolean; appliedFiles: string[]; unrestorableFiles?: string[]; error?: string } {
  const fail = (error: string) => ({ ok: false, appliedFiles: [] as string[], error });
  const blocked = applyBarrier(run, approved, isProjectTrusted);
  if (blocked) return fail(blocked);
  if (run.status === "completed") return { ok: true, appliedFiles: [] };
  const targetDir = workspace.resolveRunTargetDir(run);
  let shouldCleanup = false;
  const out = inspectCandidate(run, (candidateDir) => {
    const files = workspace.listWorkspaceChangedFiles(run, run.baseCommit!, run.candidateCommit!, candidateDir);
    if (!sameFiles(approved.changedFiles, workspace.toProjectRelPaths(run, files))) return fail("写回已中止：锁内复核发现拟写回文件清单已相对确认时发生变化，已保留最新候选供重新预览与确认。");
    const scopeErr = checkApplyFileScope(run, targetDir, files, isProjectTrusted);
    if (scopeErr) return fail(scopeErr);
    let undo: ReturnType<typeof prepareUndo>;
    try { undo = prepareUndo(run, targetDir, files, approved, candidateDir); }
    catch (err) { return fail(`撤回备份失败，未写回任何文件。${errText(err)}`); }
    const { prevUndoRaw, preBackups, unrestorableFiles, checkOriginal } = undo;
    run.status = "applying"; run.ownerPid = process.pid;
    let applied: ReturnType<typeof workspace.applyPreparedWorkspace>;
    try {
      onBeforePatch?.();
      const denied = checkPatchApproval(run, isProjectTrusted, approved, canAutoApply, candidateDir) ?? workspace.gitBaselineDrift(run);
      if (denied) throw new Error(denied);
      if (run.scopeDir && !resolveSafeScopeDir(run.cwd, run.scopeDir)) throw new Error("写回范围已变更。");
      const prepared = workspace.prepareWorkspaceApply(run, run.baseCommit!, run.candidateCommit!, candidateDir);
      if (!prepared.ok || !sameFiles(files, prepared.appliedFiles)) throw new Error(prepared.error ?? "候选文件清单已变更。");
      for (const rel of files) checkOriginal(rel);
      applied = workspace.applyPreparedWorkspace(run, prepared, (rel) => checkOriginal(rel, true), candidateDir);
    } catch (err) {
      applied = { ok: false, touched: new Set(), error: errText(err) };
    }
    const untouched = applied.touched ? !applied.touched.size : preBackups.every((b) => fingerprintsEqual(b.pre!, captureWorkspaceFingerprint(targetDir, b.relPath)));
    if (!applied.ok && untouched) {
      rollbackPreApplyUndoRecord(run.cwd, prevUndoRaw, preBackups, targetDir);
      run.status = "ready_to_apply"; onBeforePatch?.();
      return fail(applied.error ?? "写回失败。");
    }
    const finalized = finalizeApply(run, undo, applied);
    shouldCleanup = finalized.shouldCleanup;
    clearRunCandidate(run);
    run.status = finalized.error ? "apply_failed" : "applied"; run.error = finalized.error; run.appliedFiles = finalized.appliedFiles;
    run.autoApplied = undefined; run.summary = formatDeliveryReport(run);
    return finalized.error ? { ok: false, appliedFiles: finalized.appliedFiles, error: finalized.error }
      : { ok: true, appliedFiles: finalized.appliedFiles, ...(unrestorableFiles.length ? { unrestorableFiles } : {}) };
  });
  if (shouldCleanup) workspace.cleanupRunWorkspaces(run, collectRunBranches(run));
  return out;
}
function missingAutoEvidence(run: RunState, changedFiles: readonly string[]): string | undefined {
  const writes = passedWriteSteps(run);
  const step = writes.length === 1 ? writes[0] : undefined;
  const single = step?.verifiedCommitSha === run.candidateCommit && step?.verifiedConfigHash === run.verifiedConfigHash ? step : undefined;
  if (!(run.integratedReview ?? single?.reviewResult)?.passed) return "最终改动缺少通过的独立复核记录";
  const checks = run.integratedVerifyRuns ?? single?.verifyRuns ?? [];
  if (!hasVerifiedCommands({ cwd: run.launchCwd ?? run.cwd, isProjectTrusted: true, changedFiles, ...integratedVerifyPlan(run, writes) }, checks)) {
    return "部分校验命令缺少成功执行记录";
  }
}
export function tryAutoApplyCandidate(run: RunState, isProjectTrusted: boolean, onPersist: () => void, isCurrent: () => boolean): void {
  if (run.applyMode !== "auto" || run.status !== "ready_to_apply" || !run.candidateCommit) return;
  withRunLock(run.cwd, () => {
    const disk = loadSessionRunById(run.cwd, run.runId, run.sessionId);
    if (!disk || disk.runId !== run.runId || (disk.revision ?? 0) !== (run.revision ?? 0)) return;
    if (disk.applyMode !== "auto" || disk.status !== "ready_to_apply" || run.status !== "ready_to_apply") return;
    const hold = (reason: string, kind: "confirm" | "conflict" = "confirm"): void => {
      run.autoApplyHoldReason = reason; run.autoApplyHoldKind = kind; run.summary = formatDeliveryReport(run); onPersist();
    };
    if (!isProjectTrusted || !isCurrent()) return hold("当前会话不再满足自动写回条件", "confirm");
    if (!isCandidateVerified(run, computeRunVerifyConfigHash(run, isProjectTrusted))) return hold("候选快照尚未通过现行校验规则复验", "conflict");
    let previewRes: ApplyPreviewResult;
    try { previewRes = buildRunApplyPreview(run, isProjectTrusted, { omitPatch: true }); }
    catch (err) { return hold(errText(err), "conflict"); }
    const changed = previewRes.preview?.changedFiles ?? [], drift = workspace.checkWorkspaceBaselineDrift(run, changed);
    if (drift) return hold(drift, "conflict");
    if (previewRes.unrestorableFiles.length > 0) return hold(`存在超出自动撤回备份范围的文件（${previewRes.unrestorableFiles.join(", ")}）`, "confirm");
    if (previewRes.approvalHolds.length) return hold(`改动触及需确认的受保护配置或未声明规范文件（${previewRes.approvalHolds.join(", ")}），需人工确认`, "confirm");
    if (!changed.length) return hold("缺少可预览的文件改动", "conflict");
    const reason = missingAutoEvidence(run, changed);
    if (reason) return hold(reason, "conflict");
    if (!isCurrent()) return hold("当前会话不再满足自动写回条件", "confirm");
    const res = executeRunApply(run, isProjectTrusted, onPersist, approvePreview(previewRes), isCurrent);
    if (res.ok) { run.autoApplied = true; run.autoApplyHoldReason = undefined; run.autoApplyHoldKind = undefined; run.summary = formatDeliveryReport(run); onPersist(); }
    else if (run.status === "ready_to_apply") hold(res.error ?? "自动写回未能执行", "conflict");
    else onPersist();
  });
}
function cleanupDroppedCompetingWorktrees(run: RunState, persist: () => boolean): void {
  if (run.deliveryPolicy !== "select" || !run.selectedWinnerStepId || !["ready_to_apply", "applied", "completed"].includes(run.status)) return;
  const keepIds = winnerLineageIds(run.steps, run.selectedWinnerStepId);
  const dropped = run.steps.filter((s) => s.mode === "write" && !keepIds.has(s.id) && s.worktreePath);
  cleanupStepWorktreeHandles(run, dropped.map((s) => ({ worktreePath: s.worktreePath!, branchName: s.branchName })));
  for (const s of dropped) { s.worktreePath = undefined; s.branchName = undefined; }
  if (dropped.length) persist();
}
async function autoApplyWithLiveRebase(
  run: RunState,
  deps: { isTrusted: boolean; runtime: SchedulerRuntime | null; isCurrent: () => boolean; persist: () => boolean; laneSignal?: AbortSignal },
): Promise<void> {
  const canAuto = () => deps.isCurrent() && !!deps.runtime?.canAutoApply?.(run);
  for (let attempt = 0; attempt < 2 && run.status === "ready_to_apply" && run.applyMode === "auto"; attempt++) {
    tryAutoApplyCandidate(run, deps.isTrusted, deps.persist, canAuto);
    if (attempt > 0 || run.status !== "ready_to_apply" || run.autoApplyHoldKind !== "conflict" || !deps.runtime || !deps.isTrusted || !canAuto()) break;
    const rb = await tryRebaseCandidateOntoLiveWorkspace(run, {
      ...deps.runtime, isProjectTrusted: deps.isTrusted, settings: deps.runtime.settings, signal: deps.laneSignal, allowSameFileMerge: true,
    });
    if (!rb.rebased) {
      if (rb.reason) { run.autoApplyHoldReason = rb.reason; run.summary = formatDeliveryReport(run); deps.persist(); }
      break;
    }
    if (!deps.persist() || !deps.isCurrent()) break;
  }
}
export async function finalizeSettledCandidate(
  run: RunState,
  deps: { isTrusted: boolean; runtime: SchedulerRuntime | null; isCurrent: () => boolean; persist: () => boolean; setVerifyAbort: (ctrl: AbortController | null) => void; laneSignal?: AbortSignal },
): Promise<void> {
  await Promise.resolve();
  integrateSettledRun(run, deps.isTrusted, deps.runtime?.pi?.pi?.settings);
  if (!deps.persist() || !deps.isCurrent()) return;
  if (run.status === "verifying" && run.candidateCommit && deps.runtime) {
    const expectedCandidate = run.candidateCommit, expectedRev = run.revision, ctrl = new AbortController();
    const verifySignal = deps.laneSignal ? AbortSignal.any([ctrl.signal, deps.laneSignal]) : ctrl.signal;
    deps.setVerifyAbort(ctrl);
    try {
      const check = await verifyIntegratedCandidate(run, { ...deps.runtime, signal: verifySignal });
      if (deps.laneSignal?.aborted && !ctrl.signal.aborted && deps.isCurrent() && run.status === "verifying") {
        run.status = "paused"; run.interrupted = true; run.summary = formatDeliveryReport(run); deps.persist(); return;
      }
      if (verifySignal.aborted || !deps.isCurrent() || run.status !== "verifying" || run.candidateCommit !== expectedCandidate || run.revision !== expectedRev) return;
      applyIntegratedVerifyOutcome(run, expectedCandidate, check, deps.isTrusted, deps.runtime?.pi?.pi?.settings);
      if (!deps.persist() || !deps.isCurrent()) return;
    } finally { deps.setVerifyAbort(null); }
  }
  await autoApplyWithLiveRebase(run, deps);
  if (deps.isCurrent()) cleanupDroppedCompetingWorktrees(run, deps.persist);
}
export function markRunUndone(run: RunState): boolean {
  if (run.status !== "applied" && run.status !== "apply_failed") return false;
  Object.assign(run, { status: run.status === "applied" ? "completed" : "cancelled", undone: true, error: undefined, autoApplied: undefined, appliedFiles: undefined });
  run.summary = formatDeliveryReport(run);
  return true;
}
export function executeRunUndo(run: RunState | null, cwd?: string, expectedRunId?: string): RestoreUndoResult {
  if (!expectedRunId && isRunActive(run)) return { ok: false, restoredFiles: [], skippedFiles: [], driftedFiles: [], error: "当前仍有进行中或暂停的任务计划，请先取消或放弃后再撤回。" };
  const targetRoot = run?.cwd ?? inspectGitRepo(cwd ?? process.cwd()).root;
  const delivered = run?.status === "applied" || run?.status === "apply_failed";
  const res = restoreLastApplyUndo(targetRoot, expectedRunId ?? (delivered ? run.runId : undefined));
  if (res.ok && delivered && (!res.runId || res.runId === run.runId)) markRunUndone(run);
  return res;
}
