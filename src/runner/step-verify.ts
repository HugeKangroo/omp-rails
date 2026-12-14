import { findTerminalModeIds, isStepRetryable } from "../core/dag-graph.ts";
import { classifyDeliverableArtifacts, type UpstreamDeliverable } from "../core/deliverable.ts";
import type { PendingReviewState, RailsSettings, RunState, StepDecisionRequest, StepReviewResult, StepState, StepVerifyEntry } from "../core/types.ts";
import { EMPTY_REVIEW_DIFF, invokeBlindReviewWithBilling, shouldTriggerBlindReview, type ReviewStepCallback } from "./blind-review.ts";
import { formatFastVerifyFailure, runFastVerifyChecks, snapshotVerifyConfig, type FastVerifyOutcome, type VerifyConfigSnapshot } from "./fast-verify.ts";
import { captureWorkspaceFingerprint, fingerprintsEqual, type FileFingerprint } from "./fs-diff.ts";
import { offloadStepSummary } from "./run-store.ts";
import type { ExecuteStepTurnResult, ExternalSideEffectEvent } from "./step-executor.ts";
import {
  buildWorkspacePreview, createInternalWorkspace, findWorkspaceConflicts, isCowRun, isWorkspaceClean,
  listWorkspaceIgnoredFiles, listWorkspaceUnmergedPaths, removeWorkspaceHandle, sealWorkspaceStep, toProjectRelPaths,
} from "./workspace-driver.ts";
const WRITE_MODE_SET = new Set(["write"]);
export function getStepReviewTopology(run: RunState, step: StepState): { isTerminalStep: boolean; deferToIntegratedReview: boolean } {
  const active = run.steps.filter((s) => !s.supersededByFirstPass);
  const isTerminalStep = !active.some((other) => other.id !== step.id && other.dependsOn.includes(step.id));
  const deferToIntegratedReview = step.mode === "write" && findTerminalModeIds(active, WRITE_MODE_SET).size >= 2;
  return { isTerminalStep, deferToIntegratedReview };
}
export interface AgentLaneCallbacks { setActivity: (label: string) => void; appendMessage: (msg: unknown) => void; signal: AbortSignal; agentHubId?: string; }
export interface AgentLaneLauncher {
  launch(
    opts: { agent: string; assignment: string; label: string },
    work: (lane: AgentLaneCallbacks) => Promise<string>,
  ): Promise<{ id: string; done: Promise<void>; cancel?: () => Promise<void> | void }>;
}
export interface SchedulerRuntime {
  pi?: any; hostCtx?: any; isProjectTrusted: boolean; settings: RailsSettings;
  launcher?: AgentLaneLauncher; onStateChange?: (run: RunState) => void;
  executeTurn?: (input: {
    step: StepState; workDir: string; repoRoot: string; launchCwd?: string;
    upstreamSummaries: readonly UpstreamDeliverable[];
    runGoal?: string; runContext?: string; userBrief?: string; userBriefPath?: string; runAcceptance?: readonly string[]; runVerify?: readonly string[];
    repairFeedback?: string; readOnlyRepair?: boolean; escalateModel?: boolean;
    signal?: AbortSignal; onActivity?: (label: string) => void; onMessage?: (msg: unknown) => void;
    onExternalSideEffect?: (ev: ExternalSideEffectEvent) => void;
  }) => Promise<ExecuteStepTurnResult>;
  verifyStep?: (input: { cwd: string; configCwd: string; changedFiles: readonly string[]; extraCommands?: readonly string[]; signal?: AbortSignal }) => Promise<FastVerifyOutcome>;
  reviewStep?: ReviewStepCallback;
}
export interface StepGateOutcome {
  passed: boolean; feedback: string; aborted?: boolean; budgetPaused?: boolean; fatal?: boolean;
  needsDecision?: StepDecisionRequest; reviewAttemptsUsed?: number; verifiedBeforeReview?: boolean;
  verifiedConfigHash?: string; verifyRuns?: StepVerifyEntry[];
}
export function isStepAbortedOrStopped(step: StepState, signal: AbortSignal): boolean {
  return signal.aborted || step.status === "paused" || step.status === "cancelled" || step.status === "skipped" || step.status === "failed";
}
export const isBudgetExceeded = (run: RunState): boolean => run.maxCostUsd > 0 && run.spentUsd >= run.maxCostUsd;
function checkWriteStepConflicts(run: RunState, step: StepState, workDir: string, preConflictFps: ReadonlyMap<string, FileFingerprint>): string | null {
  if (!step.conflictFiles?.length && !step.allowConflictWorktree && preConflictFps.size === 0) return null;
  const unresolved = findWorkspaceConflicts(run, workDir, step.conflictFiles ?? [], step.baseCommit);
  if (unresolved.length > 0) return `冲突文件仍包含未解决的冲突标记（${unresolved.join(", ")}），请彻底清理冲突标记并保留正确合并内容后再完成。`;
  const unmerged = listWorkspaceUnmergedPaths(run, workDir);
  if (isCowRun(run)) {
    return unmerged.length > 0
      ? `冲突文件仍存在未处理的冲突副本标记（${unmerged.join(", ")}），请核对 *.omp-conflict-theirs / *.omp-conflict-theirs-deleted 后保留正确版本并删除冲突标记文件后再完成。`
      : null;
  }
  const untouched = unmerged.filter((rel) => { const prev = preConflictFps.get(rel); return Boolean(prev && fingerprintsEqual(captureWorkspaceFingerprint(workDir, rel), prev)); });
  return untouched.length > 0 ? `冲突文件仍处于未处理的合并冲突状态（${untouched.join(", ")}，可能是删除/修改或二进制冲突），请明确编辑、删除或确认保留方案后再完成。` : null;
}
async function runStepBlindReviewGate(input: {
  run: RunState; runtime: SchedulerRuntime; effectiveSettings: RailsSettings; step: StepState; workDir: string;
  diffStat: string; diffPatch: string; truncated?: boolean; workerOutput?: string; maxReviewAttempts?: number;
  upstreamDeliverables: readonly UpstreamDeliverable[]; signal: AbortSignal; lane?: AgentLaneCallbacks;
}): Promise<StepGateOutcome> {
  const { run, runtime, effectiveSettings, step, workDir, diffStat, diffPatch, truncated, workerOutput, maxReviewAttempts, upstreamDeliverables, signal, lane } = input;
  if (isBudgetExceeded(run)) return { passed: false, feedback: "", budgetPaused: true, reviewAttemptsUsed: 0 };
  if (workerOutput && workerOutput.trim().length > 8_000) {
    const off = offloadStepSummary(run, step, workerOutput);
    if (off.offloadError) return { passed: false, feedback: `完整报告落盘失败，盲审无法核对截断内容：${off.offloadError}`, fatal: true };
  }
  lane?.setActivity(`${step.title}: 独立盲审中`);
  const rev = await invokeBlindReviewWithBilling({
    step, workDir, repoRoot: run.cwd, diffStat, diffPatch, truncated, workerOutput,
    reportPath: step.reportPath, reportToc: step.reportToc, artifacts: step.artifacts,
    runGoal: run.goal, runContext: run.context, userBrief: run.userBrief, userBriefPath: run.userBriefPath, upstreamDeliverables, signal,
    onActivity: lane?.setActivity, onMessage: lane?.appendMessage, reviewStep: runtime.reviewStep,
    pi: runtime.pi, hostCtx: runtime.hostCtx, settings: effectiveSettings, launchCwd: run.launchCwd,
    isProjectTrusted: runtime.isProjectTrusted, verifyRuns: step.verifyRuns, maxReviewAttempts,
    isBudgetExhausted: () => isBudgetExceeded(run),
    billUsage: (u) => { step.spentUsd += u.costUsd; run.spentUsd += u.costUsd; },
  });
  step.reviewResult = rev.result;
  if (isStepAbortedOrStopped(step, signal)) return { passed: false, feedback: "", aborted: true };
  if (rev.budgetPaused) return { passed: false, feedback: "", budgetPaused: true, reviewAttemptsUsed: rev.attemptsUsed ?? 1 };
  if (!rev.result.passed) {
    return { passed: false, feedback: `独立盲审发现问题：\n- ${rev.result.issues.join("\n- ")}`, fatal: rev.infraError === true };
  }
  return { passed: true, feedback: "" };
}
async function runStepVerifyPhase(
  run: RunState, runtime: SchedulerRuntime, step: StepState, workDir: string,
  changedFiles: readonly string[], projectRules: boolean, signal: AbortSignal, lane?: AgentLaneCallbacks,
  verifySnap?: VerifyConfigSnapshot, projectCwd?: string,
): Promise<StepGateOutcome | null> {
  lane?.setActivity(`${step.title}: ${projectRules ? "机械校验中" : "校验中"}`);
  const configCwd = run.launchCwd ?? run.cwd;
  const ruleOpts = projectRules
    ? (verifySnap ? { rules: verifySnap.rules, configError: verifySnap.error, scopedIncompleteReason: verifySnap.scopedInputs?.incompleteReason } : {})
    : { rules: [] };
  const verifyRes = runtime.verifyStep
    ? await runtime.verifyStep({ cwd: workDir, configCwd, changedFiles, extraCommands: step.verify, signal })
    : await runFastVerifyChecks({
        cwd: workDir, ...(projectCwd ? { projectCwd } : {}), configCwd, isProjectTrusted: runtime.isProjectTrusted,
        changedFiles, ...ruleOpts, extraCommands: step.verify, signal,
      });
  step.verifyRuns = verifyRes.ran;
  if (verifyRes.aborted || isStepAbortedOrStopped(step, signal)) return { passed: false, feedback: "", aborted: true };
  if (!verifyRes.ok && verifyRes.failed) {
    return { passed: false, feedback: formatFastVerifyFailure(verifyRes.failed), ...(verifyRes.failed.configError ? { fatal: true } : {}) };
  }
  return null;
}
const UNCONFIRMED_OPTIONS = ["已人工核实完成", "仍然无法核实（保持暂停）", "取消本次任务"];
const unconfirmedGate = (question: string): StepGateOutcome => ({
  passed: false, feedback: "", needsDecision: { kind: "unconfirmed_action", question, options: UNCONFIRMED_OPTIONS, askedAt: Date.now() },
});
function checkActionOutcomeGate(step: StepState, verifiedOutcome: boolean, _reviewRes?: StepReviewResult): StepGateOutcome | null {
  if (step.mode !== "action") return null;
  if (isStepRetryable(step)) {
    return step.lastExternalFailed === true && !verifiedOutcome
      ? { passed: false, feedback: "最近一次外部工具调用返回失败；请先排查并重新成功执行，或调用 need_decision 说明无法完成原因。" }
      : null;
  }
  if (step.lastExternalFailed === true || Boolean(step.actionLedger?.failedCalls.length)) {
    return unconfirmedGate("外部操作调用返回失败，请先人工核对外部系统实际状态后再决定继续、重试或取消。");
  }
  if (step.externalOutcomeUnconfirmed === true || Boolean(step.actionLedger?.inFlight.length)) {
    return unconfirmedGate("上一次外部操作在中途中断且结果尚未确认，请先人工核对外部系统实际状态后再决定如何收尾。");
  }
  return null;
}

export async function verifyAndReviewDeliverableStep(
  run: RunState, runtime: SchedulerRuntime, effectiveSettings: RailsSettings, step: StepState,
  workDir: string, workerOutput: string, upstreamDeliverables: readonly UpstreamDeliverable[],
  readOnlyRepair: boolean, signal: AbortSignal, lane?: AgentLaneCallbacks, pending?: PendingReviewState,
): Promise<StepGateOutcome> {
  step.reviewResult = undefined;
  if (!pending?.verified) step.verifyRuns = [];
  if (step.mode === "read" && step.verify?.length) {
    return { passed: false, feedback: '只读步骤 (mode="read") 禁止执行 Shell verify 命令；请改用 mode="action" 或 "write"。', fatal: true };
  }
  if (!workerOutput.trim()) return { passed: false, feedback: "步骤返回了空内容，未产出有效结论。", fatal: true };
  const verifySnap = step.verify?.length ? snapshotVerifyConfig(run.launchCwd ?? run.cwd, runtime.isProjectTrusted, run.rigor, step.verify) : undefined;
  const reuseVerify = Boolean(pending?.verified && verifySnap && pending.verifiedConfigHash === verifySnap.hash);
  if (reuseVerify && pending?.verifyRuns) step.verifyRuns = pending.verifyRuns;
  let verifiedOutcome = Boolean(reuseVerify && step.verifyRuns.length > 0);
  if (step.verify?.length && !reuseVerify) {
    const failed = await runStepVerifyPhase(run, runtime, step, workDir, [], false, signal, lane);
    if (failed) return readOnlyRepair ? { ...failed, fatal: true } : failed;
    verifiedOutcome = step.verifyRuns.length > 0;
  }
  if (isStepRetryable(step)) { const retryGate = checkActionOutcomeGate(step, verifiedOutcome); if (retryGate) return retryGate; }
  step.artifacts = classifyDeliverableArtifacts(workDir, [], workerOutput);
  const { isTerminalStep } = getStepReviewTopology(run, step);
  const hasReviewer = Boolean(runtime.reviewStep || runtime.pi);
  if (hasReviewer && shouldTriggerBlindReview({ settings: effectiveSettings, step, changedFiles: [], workDir, repoRoot: run.cwd, isTerminalStep })) {
    const maxReviewAttempts = pending ? Math.max(1, 2 - pending.retriesUsed) : 2;
    const revGate = await runStepBlindReviewGate({ run, runtime, effectiveSettings, step, workDir, diffStat: "", diffPatch: "", workerOutput, maxReviewAttempts, upstreamDeliverables, signal, lane });
    if (!revGate.passed) {
      return revGate.budgetPaused
        ? { ...revGate, verifiedBeforeReview: Boolean(step.verify?.length), verifiedConfigHash: verifySnap?.hash, verifyRuns: step.verifyRuns }
        : revGate;
    }
  }
  return checkActionOutcomeGate(step, verifiedOutcome, step.reviewResult) ?? { passed: true, feedback: "" };
}
function buildStepVerifySnap(run: RunState, runtime: SchedulerRuntime, step: StepState): VerifyConfigSnapshot {
  const scopeOpts = run.scopeDir ? { repoRoot: run.cwd, scopeDir: run.scopeDir } : undefined;
  return snapshotVerifyConfig(run.launchCwd ?? run.cwd, runtime.isProjectTrusted, run.rigor, step.verify, scopeOpts);
}
async function runWriteFastVerifyCheck(input: {
  run: RunState; runtime: SchedulerRuntime; step: StepState; verifyDir: string; projectChangedFiles: readonly string[];
  verifySnap: VerifyConfigSnapshot; cleanRef?: string; stageRoot?: string; hasCleanWt?: boolean; newIgnored?: readonly string[];
  signal: AbortSignal; lane?: AgentLaneCallbacks;
}): Promise<StepGateOutcome | null> {
  const { run, runtime, step, verifyDir, projectChangedFiles, verifySnap, cleanRef, stageRoot, hasCleanWt, newIgnored, signal, lane } = input;
  const failed = await runStepVerifyPhase(run, runtime, step, verifyDir, projectChangedFiles, true, signal, lane, verifySnap, stageRoot);
  if (failed) {
    if (hasCleanWt && newIgnored?.length && !failed.aborted && failed.feedback) {
      failed.feedback += `\n（注意：工作树新增了被 .gitignore 忽略且不会随写回交付的文件：${newIgnored.join(", ")}，校验已在干净候选树中执行）`;
    }
    return failed;
  }
  if (cleanRef && !isWorkspaceClean(run, verifyDir, cleanRef)) {
    return { passed: false, feedback: "校验命令执行期间修改了工作树文件或提交，导致已校验版本与待交付快照不一致。请修复源码使校验在不改写文件的前提下通过，并重新验证。" };
  }
  return null;
}
function finalizeWriteDeliveryNotes(
  step: StepState, workerOutput: string, opts: { pending?: PendingReviewState; isMergeCommit?: boolean; needReview: boolean; newIgnored?: readonly string[] },
): StepGateOutcome | null {
  const notes: string[] = [];
  if (!opts.pending && step.changedFiles.length === 0 && !opts.isMergeCommit && step.verifyRuns.length === 0 && !opts.needReview) {
    if (!workerOutput.trim()) return { passed: false, feedback: "写步骤未产生任何文件改动，且未返回有效说明或通过自动校验/复核，无法判定已完成。" };
    notes.push("写步骤未产生文件改动且未执行校验或独立复核，请核对目标产物是否已真实满足要求");
  }
  if (opts.newIgnored?.length) notes.push(`工作区新增被忽略且不会随写回交付的文件：${opts.newIgnored.join(", ")}`);
  if (notes.length > 0) {
    const prev = step.reviewResult;
    step.reviewResult = prev ? { ...prev, unverified: [...(prev.unverified ?? []), ...notes] } : { passed: false, verdict: "未执行独立复核", issues: [], unverified: notes };
  }
  return null;
}
async function runSealedWriteVerifyAndReview(input: {
  run: RunState; runtime: SchedulerRuntime; effectiveSettings: RailsSettings; step: StepState;
  workDir: string; cleanRef?: string; workerOutput: string; upstreamDeliverables: readonly UpstreamDeliverable[];
  signal: AbortSignal; lane?: AgentLaneCallbacks; pending?: PendingReviewState;
  newIgnored?: readonly string[]; isMergeCommit?: boolean;
}): Promise<StepGateOutcome> {
  const { run, runtime, effectiveSettings, step, workDir, cleanRef, workerOutput, upstreamDeliverables, signal, lane, pending, newIgnored, isMergeCommit } = input;
  const verifySnap = buildStepVerifySnap(run, runtime, step), projectChangedFiles = toProjectRelPaths(run, step.changedFiles);
  const needsCleanWt = Boolean(step.commitSha) || Boolean(run.scopeDir && verifySnap.rules.length > 0 && cleanRef);
  const cleanWt = needsCleanWt && cleanRef ? createInternalWorkspace(run, "clean", cleanRef, step.id, verifySnap.scopedInputs?.files) : null;
  const verifyDir = cleanWt?.worktreePath ?? workDir;
  try {
    const reuseVerify = Boolean(pending?.verified && pending.verifiedConfigHash === verifySnap.hash);
    if (reuseVerify && pending?.verifyRuns) step.verifyRuns = pending.verifyRuns;
    else {
      const failed = await runWriteFastVerifyCheck({
        run, runtime, step, verifyDir, projectChangedFiles, verifySnap,
        cleanRef, stageRoot: cleanWt?.stageRoot, hasCleanWt: Boolean(cleanWt), newIgnored, signal, lane,
      });
      if (failed) return failed;
    }
    if (!pending) step.artifacts = classifyDeliverableArtifacts(verifyDir, step.changedFiles, workerOutput);
    const { isTerminalStep, deferToIntegratedReview } = getStepReviewTopology(run, step);
    const needReview = Boolean(pending) || (Boolean(runtime.reviewStep || runtime.pi) && shouldTriggerBlindReview({
      settings: effectiveSettings, step, changedFiles: projectChangedFiles, workDir: verifyDir,
      repoRoot: run.cwd, scopeDir: run.scopeDir, isTerminalStep, deferToIntegratedReview,
    }));
    if (needReview) {
      const reviewDiff = step.baseCommit && step.commitSha ? buildWorkspacePreview(run, step.baseCommit, step.commitSha) : EMPTY_REVIEW_DIFF;
      const revGate = await runStepBlindReviewGate({
        run, runtime, effectiveSettings, step, workDir: verifyDir, diffStat: reviewDiff.diffStat, diffPatch: reviewDiff.diffPatch,
        truncated: reviewDiff.truncated, workerOutput, maxReviewAttempts: pending ? Math.max(1, 2 - pending.retriesUsed) : 2,
        upstreamDeliverables, signal, lane,
      });
      if (!revGate.passed) {
        return revGate.budgetPaused ? { ...revGate, verifiedBeforeReview: true, verifiedConfigHash: verifySnap.hash, verifyRuns: step.verifyRuns } : revGate;
      }
    }
    const emptyErr = finalizeWriteDeliveryNotes(step, workerOutput, { pending, isMergeCommit, needReview, newIgnored });
    if (emptyErr) return emptyErr;
    step.verifiedCommitSha = step.commitSha; step.verifiedConfigHash = verifySnap.hash; step.conflictFiles = undefined;
    return { passed: true, feedback: "" };
  } finally {
    if (cleanWt) removeWorkspaceHandle(run, cleanWt.stageRoot ?? cleanWt.worktreePath, cleanWt.branchName);
  }
}

export async function verifyAndReviewWriteStep(
  run: RunState, runtime: SchedulerRuntime, effectiveSettings: RailsSettings, step: StepState,
  workDir: string, baselineIgnored: ReadonlySet<string>, preConflictFps: ReadonlyMap<string, FileFingerprint>,
  workerOutput: string, upstreamDeliverables: readonly UpstreamDeliverable[], signal: AbortSignal, lane?: AgentLaneCallbacks,
  pending?: PendingReviewState,
): Promise<StepGateOutcome> {
  if (pending?.verified) {
    const expectedRef = pending.commitSha ?? pending.baseCommit ?? step.baseCommit;
    if (!expectedRef) return { passed: false, fatal: true, feedback: "预算暂停前缺少已核验快照或基线引用，无法续审；请重新执行步骤。" };
    const refMismatch = pending.commitSha ? step.commitSha !== pending.commitSha : Boolean(step.commitSha);
    if (refMismatch || !isWorkspaceClean(run, workDir, expectedRef)) {
      return { passed: false, fatal: true, feedback: "预算暂停期间工作副本相对已核验快照发生变化，已阻止沿用旧执行说明直接续审；请核对工作区并重新执行步骤。" };
    }
    return runSealedWriteVerifyAndReview({ run, runtime, effectiveSettings, step, workDir, cleanRef: expectedRef, workerOutput: pending.output, upstreamDeliverables, signal, lane, pending });
  }
  step.reviewResult = undefined; step.verifyRuns = []; step.verifiedCommitSha = undefined;
  const conflictFeedback = checkWriteStepConflicts(run, step, workDir, preConflictFps);
  if (conflictFeedback) return { passed: false, feedback: conflictFeedback };
  const isMergeRes = Boolean(step.allowConflictWorktree || step.conflictFiles?.length);
  const committed = sealWorkspaceStep(run, workDir, step.id, step.title, step.baseCommit, isMergeRes);
  step.changedFiles = committed.changedFiles;
  step.commitSha = (committed.changedFiles.length > 0 || committed.isMergeCommit) ? committed.commitSha : undefined;
  const newIgnored = listWorkspaceIgnoredFiles(run, workDir).filter((f) => !baselineIgnored.has(f));
  if (committed.changedFiles.length === 0 && newIgnored.length > 0) {
    return {
      passed: false,
      feedback: `工作区中产生了被 .gitignore 忽略的文件或被忽略规则排除的文件（${newIgnored.join(", ")}），未产生任何可纳入隔离交付的改动。请将交付物输出到非忽略目录或向用户说明忽略规则冲突，切勿静默交付空结果。`,
    };
  }
  return runSealedWriteVerifyAndReview({
    run, runtime, effectiveSettings, step, workDir, cleanRef: committed.commitSha ?? step.baseCommit,
    workerOutput, upstreamDeliverables, signal, lane, newIgnored, isMergeCommit: committed.isMergeCommit,
  });
}
