import { collectTerminalWriteSteps, projectRunStatus } from "../core/dag-graph.ts";
import { inspectChangedGovernance, type GovernanceHighlight } from "../core/doc-governance.ts";
import { invalidateKnowledgeAuditCache } from "../core/knowledge-audit.ts";
import { resolveSafeScopeDir } from "../core/paths.ts";
import type { RunState, StepState } from "../core/types.ts";
import { resolveDueVerifyEntries } from "./fast-verify.ts";
import { COPY_MAX_BYTES, cowSnapshotTreePath, MAX_VERIFIED_HASH_BYTES } from "./cow-manifest.ts";
import {
  capturePreApplyBackups, captureWorkspaceFingerprint, fingerprintsEqual, listUnrestorableUndoFiles, parentEscapesWorkspace, readUndoRecordRaw,
  restoreLastApplyUndo, rollbackPreApplyUndoRecord, saveApplyUndoRecord, type RestoreUndoResult,
} from "./fs-diff.ts";
import { clearRunCandidate, collectRunBranches, collectRunUnverifiedNotes, formatDeliveryReport, hasUnfinishedWork, isCandidateVerified, isRunActive, loadActiveRun, withRunLock } from "./run-store.ts";
import {
  applyIntegratedVerifyOutcome, computeRunVerifyConfigHash, hasPendingPlanLevelChecks, integratedCommands,
  isAlreadyFullyVerifiedSingleStep, passedWriteSteps, verifyIntegratedCandidate,
  type IntegratedVerifyOptions, type IntegratedVerifyResult,
} from "./run-verify.ts";
import {
  applyPreparedWorkspace, buildWorkspacePreview, checkWorkspaceBaselineDrift, cleanupRunWorkspaces, createInternalWorkspace,
  gitBaselineDrift, isCowRun, listWorkspaceChangedFiles, mergeStepsIntoWorkDir, prepareWorkspaceApply,
  removeWorkspaceHandle, resolveRunTargetDir, toProjectRelPaths, workspaceSnapshotExists,
} from "./workspace-driver.ts";
import { inspectGitRepo, type CandidatePreview } from "./worktree.ts";

export { applyIntegratedVerifyOutcome, computeRunVerifyConfigHash, verifyIntegratedCandidate, type IntegratedVerifyOptions, type IntegratedVerifyResult };
export interface ApplyPreviewResult { run: RunState; preview: CandidatePreview | null; governance: GovernanceHighlight; unrestorableFiles: string[]; }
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
  isCowRun(run) ? (run.isCowVolume ? MAX_VERIFIED_HASH_BYTES : COPY_MAX_BYTES) : 0;
function inspectCandidate<T>(run: RunState, inspect: (dir?: string) => T): T {
  if (!run.candidateCommit) return inspect();
  if (isCowRun(run)) return inspect(cowSnapshotTreePath(run.workspaceCacheDir!, run.candidateCommit));
  const copy = createInternalWorkspace(run, "clean", run.candidateCommit, "preview");
  try { return inspect(copy.worktreePath); }
  finally { removeWorkspaceHandle(run, copy.worktreePath, copy.branchName); }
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
    run.conflictSources = merged.conflictSources;
    run.error = merged.conflictFiles.length > 0
      ? `并行改动合并发生冲突（${merged.conflictFiles.join(", ")}），可追加依赖这两个分支的写步骤解决冲突，或请用户裁定。`
      : (merged.error ?? "并行改动合并失败，可追加显式合并写步骤解决或请用户裁定。");
    return {};
  }
  return { commit: merged.headSha, branch: wt.branchName, worktree: wt.worktreePath };
}
export function integrateSettledRun(run: RunState, isProjectTrusted = false): void {
  const projected = projectRunStatus(run.steps, run.budgetPaused === true);
  if (projected === "ready_to_apply" && hasUnfinishedWork(run)) {
    run.status = "failed";
    run.error = "任务有未完成的步骤，已保留隔离成果。请核对未完成项，不能直接写回部分改动。";
    run.summary = formatDeliveryReport(run);
    return;
  }
  run.status = projected;
  const hasWorkspace = Boolean(run.baseCommit && (run.isGitRepo || run.workspaceCacheDir));
  const passedWrites = passedWriteSteps(run);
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
function inspectRunGovernance(run: RunState, isProjectTrusted: boolean, changedFiles: readonly string[], inspectRoot?: string): GovernanceHighlight {
  return inspectChangedGovernance({ cwd: run.cwd, configCwd: run.launchCwd, scopeDir: run.scopeDir, changedFiles, inspectRoot, isProjectTrusted });
}
export function buildRunApplyPreview(run: RunState, isProjectTrusted: boolean): ApplyPreviewResult {
  const canPreview = run.status !== "applied" && run.status !== "applying" && run.status !== "cancelled" && run.status !== "apply_failed"
    && (run.isGitRepo || Boolean(run.workspaceCacheDir)) && Boolean(run.baseCommit) && Boolean(run.candidateCommit);
  const preview = canPreview ? buildWorkspacePreview(run, run.baseCommit!, run.candidateCommit!) : null;
  if (canPreview && run.scopeDir && !resolveSafeScopeDir(run.cwd, run.scopeDir)) {
    throw new Error(`隔离范围目录 "${run.scopeDir}" 已变为符号链接、缺失或越界项目目录，无法安全预览或写回。`);
  }
  const targetDir = resolveRunTargetDir(run);
  return inspectCandidate(run, (candidateDir) => {
    const projectRelFiles = preview ? toProjectRelPaths(run, preview.changedFiles) : [];
    const governance = inspectRunGovernance(run, isProjectTrusted, projectRelFiles, candidateDir);
    const unrestorableFiles = preview?.changedFiles.length
      ? toProjectRelPaths(run, listUnrestorableUndoFiles(targetDir, preview.changedFiles, run.isGitRepo ? run.baseCommit : undefined, { cowUndoCapBytes: cowUndoCapForRun(run), candidateDir }))
      : [];
    const displayPreview = preview && run.scopeDir ? { ...preview, changedFiles: projectRelFiles } : preview;
    return { run, preview: displayPreview, governance, unrestorableFiles };
  });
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
function prepareUndo(run: RunState, targetRoot: string, files: readonly string[], approved: ApprovedApplyTarget) {
  const baseCommit = run.isGitRepo ? run.baseCommit : undefined, cowUndoCapBytes = cowUndoCapForRun(run);
  const { limited, expected } = inspectCandidate(run, (candidateDir) => ({
    limited: listUnrestorableUndoFiles(targetRoot, files, baseCommit, { cowUndoCapBytes, candidateDir }),
    expected: new Map(files.map((rel) => [rel, captureWorkspaceFingerprint(candidateDir!, rel)])),
  }));
  const unrestorableFiles = toProjectRelPaths(run, limited);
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
  const meta = { runId: run.runId, baseCommit: run.baseCommit, candidateCommit: run.candidateCommit, targetRoot };
  saveApplyUndoRecord(run.cwd, meta, preBackups, false);
  return { prevUndoRaw, preBackups, meta, unrestorableFiles, expected, checkOriginal };
}
function applyBarrier(run: RunState, approved: ApprovedApplyTarget, isProjectTrusted: boolean): string | undefined {
  if (!isValidApprovedTarget(approved)) return "写回已拦截：缺少有效的写回批准对象，禁止未经确认直接写回。";
  if (!matchesApproval(run, approved)) return "写回已中止：锁内复核发现计划版本、基线或候选快照已相对确认时发生变化，已保留最新候选供重新预览与确认。";
  if (run.undone) return "已撤回的改动不可再次写回。";
  if (run.status === "completed") return;
  if (run.status === "verifying") return "候选改动仍在集成校验中，校验完成前不可写回。";
  if (run.status === "apply_failed") return "上次写回过程中断，主目录可能已部分变更，请先核对文件状态，禁止重复写回。";
  if (run.status !== "ready_to_apply") return `当前计划状态为 ${run.status}，尚未达到可应用状态。`;
  if (!run.isGitRepo && !run.workspaceCacheDir) return "当前计划未启用隔离工作区，不支持后台候选写回。";
  if (!run.baseCommit || !run.candidateCommit) return "候选快照尚未完成集成重建，请先执行 resume 恢复并复验后再写回。";
  if (!isCandidateVerified(run, computeRunVerifyConfigHash(run, isProjectTrusted))) {
    return "候选快照尚未完成现行版本的集成复验（或项目校验规则已变更），请先执行 resume 复验后再确认写回。";
  }
  if (run.scopeDir && !resolveSafeScopeDir(run.cwd, run.scopeDir)) return `隔离范围目录 "${run.scopeDir}" 已变为符号链接、缺失或越界项目目录，已阻止写回工作区。`;
}
function finalizeApply(run: RunState, undo: ReturnType<typeof prepareUndo>, applied: ReturnType<typeof applyPreparedWorkspace>) {
  const { meta, expected, preBackups } = undo;
  let error: string | undefined;
  const written: string[] = [], untouched: string[] = [], unknown: string[] = [];
  try {
    for (const b of preBackups) {
      const current = captureWorkspaceFingerprint(meta.targetRoot, b.relPath), touched = applied.touched?.has(b.relPath);
      const after = touched ? expected.get(b.relPath)! : b.pre!;
      if (!fingerprintsEqual(current, after)) unknown.push(b.relPath);
      else if (!touched) untouched.push(b.relPath);
      else {
        b.after = after;
        written.push(b.relPath);
      }
    }
    if (!unknown.length) saveApplyUndoRecord(run.cwd, meta, preBackups.filter((b) => b.after), true);
    if (applied.ok && !unknown.length) cleanupRunWorkspaces(run, collectRunBranches(run));
    else {
      const list = (paths: string[]) => toProjectRelPaths(run, paths).join(", ") || "无";
      error = `写回异常（${applied.error ?? "写后指纹与候选不符"}）。已写：${list(written)}。未写：${list(untouched)}。状态不明：${list(unknown)}。已保留备份，请核对磁盘，切勿重复写回。`;
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    error = `工作区已变更，但写后指纹或清理发生异常（${detail}）。请核对文件与 .omp-rails/last-apply-undo.json，切勿重复写回。`;
  }
  return { error, appliedFiles: toProjectRelPaths(run, written) };
}
function checkPatchApproval(
  run: RunState, isProjectTrusted: boolean, approved: ApprovedApplyTarget, canAutoApply?: () => boolean,
): string | undefined {
  if (canAutoApply && (run.applyMode !== "auto" || !canAutoApply())) return "当前会话不再满足自动写回条件";
  const current = inspectCandidate(run, (dir) => inspectRunGovernance(run, isProjectTrusted, approved.changedFiles, dir));
  if (sensitiveKey(current) !== approved.sensitiveKey) return "受保护文件或符号链接映射已变化，请重新预览并确认。";
}
export function executeRunApply(
  run: RunState, isProjectTrusted: boolean, onBeforePatch: (() => void) | undefined, approved: ApprovedApplyTarget, canAutoApply?: () => boolean,
): { ok: boolean; appliedFiles: string[]; unrestorableFiles?: string[]; error?: string } {
  const fail = (error: string) => ({ ok: false, appliedFiles: [] as string[], error });
  const blocked = applyBarrier(run, approved, isProjectTrusted);
  if (blocked) return fail(blocked);
  if (run.status === "completed") return { ok: true, appliedFiles: [] };
  const targetDir = resolveRunTargetDir(run), files = listWorkspaceChangedFiles(run, run.baseCommit!, run.candidateCommit!);
  if (!sameFiles(approved.changedFiles, toProjectRelPaths(run, files))) return fail("写回已中止：锁内复核发现拟写回文件清单已相对确认时发生变化，已保留最新候选供重新预览与确认。");
  const escapingPaths = files.filter((f) => parentEscapesWorkspace(targetDir, f));
  if (escapingPaths.length > 0) return fail(`候选改动包含越界或受保护内部路径（${escapingPaths.join(", ")}），已阻止写回工作区。`);
  let undo: ReturnType<typeof prepareUndo>;
  try { undo = prepareUndo(run, targetDir, files, approved); }
  catch (err) { return fail(`撤回备份失败，未写回任何文件。${err instanceof Error ? err.message : String(err)}`); }
  const { prevUndoRaw, preBackups, unrestorableFiles, checkOriginal } = undo;
  run.status = "applying"; run.ownerPid = process.pid;
  let applied: ReturnType<typeof applyPreparedWorkspace>;
  try {
    onBeforePatch?.();
    const denied = checkPatchApproval(run, isProjectTrusted, approved, canAutoApply) ?? gitBaselineDrift(run);
    if (denied) throw new Error(denied);
    if (run.scopeDir && !resolveSafeScopeDir(run.cwd, run.scopeDir)) throw new Error("写回范围已变更。");
    const prepared = prepareWorkspaceApply(run, run.baseCommit!, run.candidateCommit!);
    if (!prepared.ok || !sameFiles(files, prepared.appliedFiles)) throw new Error(prepared.error ?? "候选文件清单已变更。");
    for (const rel of files) checkOriginal(rel);
    applied = applyPreparedWorkspace(run, prepared, (rel) => checkOriginal(rel, true));
  } catch (err) {
    applied = { ok: false, touched: new Set(), error: err instanceof Error ? err.message : String(err) };
  }
  const untouched = applied.touched ? !applied.touched.size : preBackups.every((b) => fingerprintsEqual(b.pre!, captureWorkspaceFingerprint(targetDir, b.relPath)));
  if (!applied.ok && untouched) {
    rollbackPreApplyUndoRecord(run.cwd, prevUndoRaw, preBackups, targetDir);
    run.status = "ready_to_apply"; onBeforePatch?.();
    return fail(applied.error ?? "写回失败。");
  }
  const { error, appliedFiles } = finalizeApply(run, undo, applied);
  clearRunCandidate(run); invalidateKnowledgeAuditCache(run.cwd);
  run.status = error ? "apply_failed" : "applied"; run.error = error; run.appliedFiles = appliedFiles;
  run.autoApplied = undefined; run.summary = formatDeliveryReport(run);
  return error ? { ok: false, appliedFiles, error }
    : { ok: true, appliedFiles, ...(unrestorableFiles.length ? { unrestorableFiles } : {}) };
}
function missingAutoEvidence(run: RunState, changedFiles: readonly string[]): string | undefined {
  if (run.autoApplyFiles && changedFiles.some(file => !run.autoApplyFiles!.includes(file))) return "追加改动超出原文件范围，需预览确认";
  const writes = passedWriteSteps(run);
  const step = writes.length === 1 ? writes[0] : undefined;
  const single = step?.verifiedCommitSha === run.candidateCommit && step?.verifiedConfigHash === run.verifiedConfigHash ? step : undefined;
  if (!(run.integratedReview ?? single?.reviewResult)?.passed) return "最终改动缺少通过的独立复核记录";
  if (collectRunUnverifiedNotes(run).length) return "复核仍有未核验项，需要人工确认";
  const checks = run.integratedVerifyRuns ?? single?.verifyRuns ?? [];
  const due = resolveDueVerifyEntries({
    cwd: run.launchCwd ?? run.cwd, isProjectTrusted: true, changedFiles,
    extraCommands: integratedCommands(run, writes), maxExtraRules: Math.max(25, writes.length * 5),
  });
  if (!due.entries || due.entries.length !== checks.length || due.entries.some(({ rule }, i) => checks[i]?.command !== rule.command || checks[i]!.exitCode !== 0)) {
    return "部分校验命令缺少成功执行记录";
  }
}
export function tryAutoApplyCandidate(run: RunState, isProjectTrusted: boolean, onPersist: () => void, isCurrent: () => boolean): void {
  if (run.applyMode !== "auto" || run.status !== "ready_to_apply" || !run.candidateCommit) return;
  withRunLock(run.cwd, () => {
    const disk = loadActiveRun(run.cwd);
    if (!disk || disk.runId !== run.runId || (disk.revision ?? 0) !== (run.revision ?? 0)) return;
    if (disk.applyMode !== "auto" || disk.status !== "ready_to_apply" || run.status !== "ready_to_apply") return;
    const hold = (reason: string): void => { run.autoApplyHoldReason = reason; run.summary = formatDeliveryReport(run); onPersist(); };
    if (!isProjectTrusted || !isCurrent()) return hold("当前会话不再满足自动写回条件");
    if (!isCandidateVerified(run, computeRunVerifyConfigHash(run, isProjectTrusted))) return hold("候选快照尚未通过现行校验规则复验");
    let previewRes: ApplyPreviewResult;
    try { previewRes = buildRunApplyPreview(run, isProjectTrusted); }
    catch (err) { return hold(err instanceof Error ? err.message : String(err)); }
    const changed = previewRes.preview?.changedFiles ?? [], drift = checkWorkspaceBaselineDrift(run, changed);
    if (drift) return hold(drift);
    if (previewRes.unrestorableFiles.length > 0) return hold(`存在超出自动撤回备份范围的文件（${previewRes.unrestorableFiles.join(", ")}）`);
    const { sensitiveFiles, sensitiveLinks = [] } = previewRes.governance;
    const blocked = new Set([...sensitiveFiles, ...sensitiveLinks]);
    if (blocked.size) return hold(`改动触及受保护规范/配置文件（${[...blocked].join(", ")}），需人工确认`);
    if (!changed.length) return hold("缺少可预览的文件改动");
    const reason = missingAutoEvidence(run, changed);
    if (reason) return hold(reason);
    if (!isCurrent()) return hold("当前会话不再满足自动写回条件");
    const res = executeRunApply(run, isProjectTrusted, onPersist, approvePreview(previewRes), isCurrent);
    if (res.ok) { run.autoApplied = true; run.autoApplyHoldReason = undefined; run.summary = formatDeliveryReport(run); onPersist(); }
    else if (run.status === "ready_to_apply") hold(res.error ?? "自动写回未能执行");
    else onPersist();
  });
}
export function executeRunUndo(run: RunState | null, cwd?: string): RestoreUndoResult {
  if (isRunActive(run)) return { ok: false, restoredFiles: [], skippedFiles: [], driftedFiles: [], error: "当前仍有进行中或暂停的任务计划，请先取消或放弃后再撤回。" };
  const targetRoot = run?.cwd ?? inspectGitRepo(cwd ?? process.cwd()).root;
  const delivered = run?.status === "applied" || run?.status === "apply_failed";
  const res = restoreLastApplyUndo(targetRoot, delivered ? run.runId : undefined);
  if (res.ok) {
    invalidateKnowledgeAuditCache(targetRoot);
    if (delivered) {
      run.status = run.status === "applied" ? "completed" : "cancelled";
      run.undone = true; run.error = undefined; run.autoApplied = undefined; run.appliedFiles = undefined;
      run.summary = formatDeliveryReport(run);
    }
  }
  return res;
}
