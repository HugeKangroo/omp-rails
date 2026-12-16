import path from "node:path";
import { outputMismatch } from "./agent-method.ts";
import { changesSince, sourceChanges, upstreamEvidence } from "./step-evidence.ts";
import { safeLstat } from "../core/paths.ts";
import { findTerminalModeIds, stepCommands } from "../core/dag-graph.ts";
import { classifyDeliverableArtifacts, deliveryGaps } from "../core/deliverable.ts";
import type { PendingReviewState, RailsSettings, RunState, StepDecisionRequest, StepState } from "../core/types.ts";
import { EMPTY_REVIEW_DIFF, invokeBlindReviewWithBilling, MAX_INLINE_WORKER_OUTPUT_CHARS, shouldTriggerBlindReview, type ReviewStepCallback } from "./blind-review.ts";
import { formatFastVerifyFailure, runFastVerifyChecks, snapshotVerifyConfig, type FastVerifyOutcome, type VerifyConfigSnapshot } from "./fast-verify.ts";
import { captureWorkspaceFingerprint, fingerprintsEqual, type FileFingerprint } from "./fs-diff.ts";
import { externalIssue, isBudgetExceeded, offloadStepSummary } from "./run-store.ts";
import type { ExecuteStepTurnResult, StepTurnRequest } from "./step-prompt.ts";
import {
  buildWorkspacePreview, createInternalWorkspace, findWorkspaceConflicts, isCowRun, isWorkspaceClean,
  listWorkspaceIgnoredFiles, listWorkspaceUnmergedPaths, removeWorkspaceHandle, sealWorkspaceStep, toProjectRelPaths,
} from "./workspace-driver.ts";
const WRITE_MODE_SET = new Set(["write"]);
export function getStepReviewTopology(run: RunState, step: StepState): { isTerminalStep: boolean; deferToIntegratedReview: boolean } {
  const active = run.steps.filter((s) => !s.supersededByFirstPass);
  const isTerminalStep = !active.some(other => other.dependsOn.includes(step.id));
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
interface VerifyRequest {
  cwd: string; configCwd: string; repoRoot: string; changedFiles: readonly string[]; extraCommands?: readonly string[]; signal?: AbortSignal;
}
export interface SchedulerRuntime {
  pi?: any; hostCtx?: any; isProjectTrusted: boolean; settings: RailsSettings;
  canAutoApply?: (run: RunState) => boolean;
  launcher?: AgentLaneLauncher; onStateChange?: (run: RunState) => void;
  executeTurn?: (input: StepTurnRequest) => Promise<ExecuteStepTurnResult>;
  verifyStep?: (input: VerifyRequest) => Promise<FastVerifyOutcome>;
  reviewStep?: ReviewStepCallback;
}
export interface StepGateOutcome {
  passed: boolean; feedback: string; aborted?: boolean; fatal?: boolean;
  needsDecision?: StepDecisionRequest; pendingReview?: PendingReviewState;
}
export function isStepAbortedOrStopped(step: StepState, signal: AbortSignal): boolean {
  return signal.aborted || step.status === "paused" || step.status === "cancelled" || step.status === "skipped" || step.status === "failed";
}
export { isBudgetExceeded };
export const remainingReviewAttempts = (used = 0): number => Math.max(1, 2 - used);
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
interface VerifyAttempt {
  run: RunState; runtime: SchedulerRuntime; effectiveSettings: RailsSettings; step: StepState; workDir: string;
  workerOutput: string;
  signal: AbortSignal; lane?: AgentLaneCallbacks; pending?: PendingReviewState;
}
async function runStepBlindReviewGate(input: VerifyAttempt & {
  diffStat: string; diffPatch: string; truncated?: boolean; verifiedConfigHash?: string;
}): Promise<StepGateOutcome> {
  const { run, runtime, effectiveSettings, step, workDir, diffStat, diffPatch, truncated, workerOutput, signal, lane } = input;
  const retriesUsed = input.pending?.retriesUsed ?? 0;
  const pause = (attempts: number): StepGateOutcome => ({
    passed: false, feedback: "",
    pendingReview: {
      output: workerOutput, commitSha: step.commitSha, baseCommit: step.baseCommit, newIgnored: step.omittedFiles,
      verified: Boolean(input.verifiedConfigHash), verifiedConfigHash: input.verifiedConfigHash,
      verifyRuns: step.verifyRuns, retriesUsed: retriesUsed + attempts,
    },
  });
  if (isBudgetExceeded(run)) return pause(0);
  if (workerOutput.trim().length > MAX_INLINE_WORKER_OUTPUT_CHARS) {
    const off = offloadStepSummary(run, step, workerOutput);
    if (off.offloadError) return { passed: false, feedback: `完整报告落盘失败，盲审无法核对截断内容：${off.offloadError}`, fatal: true };
  }
  lane?.setActivity(`${step.title}: 独立盲审中`);
  const rev = await invokeBlindReviewWithBilling({
    step: { ...step, repair: undefined, method: undefined }, workDir, repoRoot: run.cwd, diffStat, diffPatch, truncated, workerOutput,
    reportPath: step.reportPath, reportToc: step.reportToc, artifacts: step.artifacts,
    runGoal: run.goal, runContext: run.context, runAcceptance: run.acceptance, runVerify: run.verify,
    userBrief: run.userBrief, userBriefPath: run.userBriefPath, changes: changesSince(run, step, workDir), signal,
    upstreamDeliverables: upstreamEvidence(run, step, workDir),
    onActivity: lane?.setActivity, onMessage: lane?.appendMessage,
  }, {
    pi: runtime.pi, hostCtx: runtime.hostCtx, reviewStep: runtime.reviewStep, settings: effectiveSettings, launchCwd: run.launchCwd,
    isProjectTrusted: runtime.isProjectTrusted, verifyRuns: step.verifyRuns, maxReviewAttempts: remainingReviewAttempts(retriesUsed),
    isBudgetExhausted: () => isBudgetExceeded(run),
    onUsage: (u) => {
      step.spentUsd += u.costUsd;
      run.spentUsd += u.costUsd;
    },
  });
  step.reviewResult = rev.result;
  if (isStepAbortedOrStopped(step, signal)) return { passed: false, feedback: "", aborted: true };
  if (rev.budgetPaused) return pause(rev.attemptsUsed ?? 1);
  if (step.actionLedger?.failedCalls.length && rev.result.unverified?.length) return unconfirmedGate("补证仍有未核验项，请核实原始目标。");
  if (!rev.result.passed) {
    return { passed: false, feedback: `独立盲审发现问题：\n- ${rev.result.issues.join("\n- ")}`, fatal: rev.infraError === true };
  }
  return { passed: true, feedback: "" };
}
export function executeVerification(
  runtime: Pick<SchedulerRuntime, "verifyStep" | "isProjectTrusted">, request: VerifyRequest,
  snapshot?: VerifyConfigSnapshot, projectCwd?: string, maxExtraRules?: number,
): Promise<FastVerifyOutcome> {
  if (runtime.verifyStep) return runtime.verifyStep(request);
  return runFastVerifyChecks({
    ...request, isProjectTrusted: runtime.isProjectTrusted, projectCwd, maxExtraRules,
    rules: snapshot?.rules ?? [], configError: snapshot?.error, scopedIncompleteReason: snapshot?.scopedInputs?.incompleteReason,
  });
}
async function runStepVerifyPhase(
  { run, runtime, step, workDir, signal, lane, pending }: VerifyAttempt, snapshot: VerifyConfigSnapshot,
  project?: { changedFiles: readonly string[]; projectCwd?: string; cleanRef?: string; missing?: readonly string[] },
): Promise<StepGateOutcome | null> {
  if (pending?.verified && pending.verifiedConfigHash === snapshot.hash && pending.verifyRuns && !sourceChanges(step, workDir).length) {
    step.verifyRuns = pending.verifyRuns;
    return null;
  }
  lane?.setActivity(`${step.title}: ${project ? "机械校验中" : "校验中"}`);
  const verifyRes = await executeVerification(runtime, {
    cwd: workDir, configCwd: run.launchCwd ?? run.cwd, repoRoot: run.cwd, changedFiles: project?.changedFiles ?? [], extraCommands: stepCommands(step), signal,
  }, project && snapshot, project?.projectCwd);
  step.verifyRuns = verifyRes.ran;
  if (verifyRes.aborted || isStepAbortedOrStopped(step, signal)) return { passed: false, feedback: "", aborted: true };
  if (!verifyRes.ok) {
    const { failed } = verifyRes;
    let feedback = failed ? formatFastVerifyFailure(failed) : "校验失败，校验器未提供失败详情。";
    if (project?.missing?.length) feedback += `\n（注意：工作树新增了被 .gitignore 忽略且不会随写回交付的文件：${project.missing.join(", ")}，校验已在干净候选树中执行）`;
    return { passed: false, feedback, fatal: !failed || failed.configError };
  }
  if (project?.cleanRef && !isWorkspaceClean(run, workDir, project.cleanRef)) {
    return { passed: false, feedback: "校验命令执行期间修改了工作树文件或提交，导致已校验版本与待交付快照不一致。请修复源码使校验在不改写文件的前提下通过，并重新验证。" };
  }
  return null;
}
const UNCONFIRMED_OPTIONS = ["已人工核实完成", "仍然无法核实（保持暂停）", "取消本次任务"];
const unconfirmedGate = (question: string): StepGateOutcome => ({
  passed: false, feedback: "", needsDecision: { kind: "unconfirmed_action", question, options: UNCONFIRMED_OPTIONS, askedAt: Date.now() },
});
function checkWorkerOutcome({ step, runtime, workerOutput }: VerifyAttempt): StepGateOutcome | null {
  const issue = externalIssue(step);
  if (!issue || issue === "review") {
    const feedback = outputMismatch(runtime.pi, step.method?.output, workerOutput);
    return feedback ? { passed: false, feedback } : null;
  }
  if (issue === "unknown") return unconfirmedGate("上一次外部操作缺少回执，请先人工核对外部系统实际状态后再决定如何收尾。");
  if (issue === "retry") return { passed: false, feedback: "只重试失败的查询或改用其他来源补证。不能重复提交。" };
  return unconfirmedGate("外部操作调用返回失败，请先人工核对外部系统实际状态后再决定继续、重试或取消。");
}

export async function verifyAndReviewDeliverableStep(input: VerifyAttempt, readOnlyRepair: boolean): Promise<StepGateOutcome> {
  const { step, run, runtime, effectiveSettings, workDir, workerOutput } = input;
  const commands = stepCommands(step);
  if (step.mode === "read" && commands?.length) {
    return { passed: false, feedback: '只读步骤 (mode="read") 禁止执行 Shell verify 命令；请改用 mode="action" 或 "write"。', fatal: true };
  }
  if (!workerOutput.trim()) return { passed: false, feedback: "步骤返回了空内容，未产出有效结论。", fatal: true };
  const issue = checkWorkerOutcome(input);
  const verifySnap = commands?.length ? snapshotVerifyConfig(run.launchCwd ?? run.cwd, runtime.isProjectTrusted, run.rigor, commands) : undefined;
  if (verifySnap) {
    const failed = await runStepVerifyPhase(input, verifySnap);
    if (failed?.aborted) return failed;
    if (failed && !issue) return readOnlyRepair ? { ...failed, fatal: true } : failed;
  }
  if (issue) return issue;
  const recovering = externalIssue(step) === "review";
  step.artifacts = classifyDeliverableArtifacts(workDir, [], workerOutput);
  const { isTerminalStep } = getStepReviewTopology(run, step);
  const hasReviewer = Boolean(runtime.reviewStep || runtime.pi);
  const review = shouldTriggerBlindReview({ settings: effectiveSettings, step, changedFiles: [], isTerminalStep });
  if (recovering && (!hasReviewer || (!review && step.review === false))) return unconfirmedGate("查询失败后取得替代回执，但缺少独立评审。请核实原始目标。");
  if (hasReviewer && (recovering || review)) {
    return runStepBlindReviewGate({ ...input, diffStat: "", diffPatch: "", verifiedConfigHash: verifySnap?.hash });
  }
  return { passed: true, feedback: "" };
}
export const runScopeOptions = (run: RunState): { repoRoot: string; scopeDir: string } | undefined =>
  run.scopeDir ? { repoRoot: run.cwd, scopeDir: run.scopeDir } : undefined;
async function runSealedWriteVerifyAndReview(input: VerifyAttempt, cleanRef?: string): Promise<StepGateOutcome> {
  const { run, runtime, effectiveSettings, step, workDir, workerOutput, pending } = input;
  const verifySnap = snapshotVerifyConfig(run.launchCwd ?? run.cwd, runtime.isProjectTrusted, run.rigor, stepCommands(step), runScopeOptions(run));
  const projectChangedFiles = toProjectRelPaths(run, step.changedFiles);
  const needsCleanWt = Boolean(step.commitSha) || Boolean(run.scopeDir && verifySnap.rules.length > 0 && cleanRef);
  const cleanWt = needsCleanWt && cleanRef ? createInternalWorkspace(run, "clean", cleanRef, step.id, verifySnap.scopedInputs?.files) : null;
  const verifyDir = cleanWt?.worktreePath ?? workDir;
  try {
    const changed = new Set(step.changedFiles);
    const missing = step.omittedFiles!.filter(file => !cleanWt || !changed.has(file) || !safeLstat(path.join(verifyDir, file))?.isFile());
    const sealed = { ...input, workDir: verifyDir };
    const failed = await runStepVerifyPhase(sealed, verifySnap, {
      changedFiles: projectChangedFiles, projectCwd: cleanWt?.stageRoot, cleanRef, missing: cleanWt ? missing : undefined,
    });
    if (failed) return failed;
    if (!pending) step.artifacts = classifyDeliverableArtifacts(verifyDir, step.changedFiles, workerOutput);
    const { isTerminalStep, deferToIntegratedReview } = getStepReviewTopology(run, step);
    const needReview = Boolean(pending) || (Boolean(runtime.reviewStep || runtime.pi) && shouldTriggerBlindReview({
      settings: effectiveSettings, step, changedFiles: projectChangedFiles, workDir: verifyDir,
      repoRoot: run.cwd, scopeDir: run.scopeDir, configCwd: run.launchCwd, isProjectTrusted: runtime.isProjectTrusted, isTerminalStep, deferToIntegratedReview,
    }));
    if (needReview) {
      const reviewDiff = step.baseCommit && step.commitSha ? buildWorkspacePreview(run, step.baseCommit, step.commitSha) : EMPTY_REVIEW_DIFF;
      const revGate = await runStepBlindReviewGate({ ...sealed, ...reviewDiff, verifiedConfigHash: verifySnap.hash });
      if (!revGate.passed) return revGate;
    }
    step.omittedFiles = missing;
    const unverified = deliveryGaps(step);
    if (unverified.length) {
      const review = step.reviewResult ?? { passed: false, verdict: "未执行独立复核", issues: [] };
      step.reviewResult = { ...review, unverified };
    }
    if (!step.changedFiles.length && !step.commitSha && !step.verifyRuns.length && !needReview && !workerOutput.trim()) {
      return { passed: false, feedback: "写步骤未产生任何文件改动，且未返回有效说明或通过自动校验/复核，无法判定已完成。" };
    }
    step.verifiedCommitSha = step.commitSha; step.verifiedConfigHash = verifySnap.hash; step.conflictFiles = undefined;
    return { passed: true, feedback: "" };
  } finally {
    if (cleanWt) removeWorkspaceHandle(run, cleanWt.stageRoot ?? cleanWt.worktreePath, cleanWt.branchName);
  }
}

export async function verifyAndReviewWriteStep(
  input: VerifyAttempt, baselineIgnored: ReadonlySet<string>, preConflictFps: ReadonlyMap<string, FileFingerprint>, persist: () => void,
): Promise<StepGateOutcome> {
  const { run, step, pending, workDir } = input;
  const issue = checkWorkerOutcome(input);
  if (issue) return issue;
  if (pending) {
    if (!pending.verified || !Array.isArray(pending.newIgnored)) {
      return { passed: false, fatal: true, feedback: "预算暂停前缺少完整的封存记录，无法确认被忽略的文件。请重新执行该步骤并核对交付物。" };
    }
    const expectedRef = pending.commitSha ?? pending.baseCommit ?? step.baseCommit;
    if (!expectedRef) return { passed: false, fatal: true, feedback: "预算暂停前缺少已核验快照或基线引用，无法续审；请重新执行步骤。" };
    const refMismatch = pending.commitSha ? step.commitSha !== pending.commitSha : Boolean(step.commitSha);
    if (refMismatch || !isWorkspaceClean(run, workDir, expectedRef)) {
      return { passed: false, fatal: true, feedback: "预算暂停期间工作副本相对已核验快照发生变化，已阻止沿用旧执行说明直接续审；请核对工作区并重新执行步骤。" };
    }
    step.omittedFiles = [...new Set([...(step.omittedFiles ?? []), ...pending.newIgnored])];
    return runSealedWriteVerifyAndReview(input, expectedRef);
  }
  const conflictFeedback = checkWriteStepConflicts(run, step, workDir, preConflictFps);
  if (conflictFeedback) return { passed: false, feedback: conflictFeedback };
  const isMergeRes = Boolean(step.allowConflictWorktree || step.conflictFiles?.length);
  const committed = sealWorkspaceStep(run, workDir, step.id, step.title, step.baseCommit, isMergeRes);
  step.changedFiles = committed.changedFiles;
  step.commitSha = (committed.changedFiles.length > 0 || committed.isMergeCommit) ? committed.commitSha : undefined;
  const newIgnored = listWorkspaceIgnoredFiles(run, workDir).filter((f) => !baselineIgnored.has(f));
  step.omittedFiles = [...new Set([...(step.omittedFiles ?? []), ...newIgnored])];
  if (newIgnored.length) persist();
  if (committed.changedFiles.length === 0 && step.omittedFiles.length > 0) {
    return {
      passed: false,
      feedback: `工作区中产生了被 .gitignore 忽略的文件或被忽略规则排除的文件（${step.omittedFiles.join(", ")}），未产生任何可纳入隔离交付的改动。请将交付物输出到非忽略目录或向用户说明忽略规则冲突，切勿静默交付空结果。`,
    };
  }
  return runSealedWriteVerifyAndReview(input, committed.commitSha ?? step.baseCommit);
}
