import { existsSync } from "node:fs";
import { collectUpstreamWriteSteps } from "../core/dag-graph.ts";
import { classifyDeliverableArtifacts, type UpstreamDeliverable } from "../core/deliverable.ts";
import { getRigorPolicy } from "../core/settings.ts";
import type { RailsSettings, RunState, StepArtifacts, StepReviewResult, StepState, UsageSummary } from "../core/types.ts";
import { runBlindReview, shouldTriggerBlindReview } from "./blind-review.ts";
import { computeVerifyConfigHash, formatFastVerifyFailure, runFastVerifyChecks, type FastVerifyOutcome } from "./fast-verify.ts";
import { captureWorkspaceFingerprint, fingerprintsEqual, type FileFingerprint } from "./fs-diff.ts";
import { offloadStepSummary } from "./run-store.ts";
import { executeStepTurn, type ExecuteStepTurnResult } from "./step-executor.ts";
import {
  buildCandidatePreview, commitStepChanges, createStepWorktree, findUnresolvedConflictFiles,
  isWorktreeCleanAt, listIgnoredUntrackedFiles, listUnmergedConflictPaths,
  mergeCommitsIntoWorktree, removeStepWorktree,
} from "./worktree.ts";

export interface AgentLaneCallbacks { setActivity: (label: string) => void; appendMessage: (msg: unknown) => void; signal: AbortSignal; agentHubId?: string; }

export interface AgentLaneLauncher {
  launch(opts: { agent: string; assignment: string; label: string }, work: (lane: AgentLaneCallbacks) => Promise<string>): Promise<{ id: string; done: Promise<void>; cancel?: () => Promise<void> | void }>;
}

export interface SchedulerRuntime {
  pi?: any; hostCtx?: any; isProjectTrusted: boolean; settings: RailsSettings;
  launcher?: AgentLaneLauncher; onStateChange?: (run: RunState) => void;
  executeTurn?: (input: {
    step: StepState; workDir: string; repoRoot: string; launchCwd?: string;
    upstreamSummaries: readonly UpstreamDeliverable[];
    runGoal?: string; runContext?: string; repairFeedback?: string; readOnlyRepair?: boolean; escalateModel?: boolean;
    signal?: AbortSignal; onActivity?: (label: string) => void; onMessage?: (msg: unknown) => void;
  }) => Promise<ExecuteStepTurnResult>;
  verifyStep?: (input: { cwd: string; configCwd: string; changedFiles: readonly string[]; extraCommands?: readonly string[]; signal?: AbortSignal }) => Promise<FastVerifyOutcome>;
  reviewStep?: (input: {
    step: StepState; workDir: string; repoRoot: string; diffStat: string; diffPatch: string;
    truncated?: boolean; workerOutput?: string; reportPath?: string; reportToc?: readonly string[];
    artifacts?: StepArtifacts; runGoal?: string; runContext?: string; upstreamDeliverables?: readonly UpstreamDeliverable[];
    signal?: AbortSignal; onActivity?: (label: string) => void; onMessage?: (msg: unknown) => void;
  }) => Promise<{ result: StepReviewResult; usage: UsageSummary; infraError?: boolean }>;
}

function prepareNonWriteWorkDir(run: RunState, step: StepState): { ok: boolean; workDir: string; error?: string; conflictFiles?: string[] } {
  const up = collectUpstreamWriteSteps(step, run.steps);
  if (up.length === 0) return { ok: true, workDir: run.cwd };
  if (up.length === 1 && step.mode === "read" && up[0]?.worktreePath && existsSync(up[0].worktreePath)) return { ok: true, workDir: up[0].worktreePath };
  if (step.worktreePath && existsSync(step.worktreePath)) return { ok: true, workDir: step.worktreePath };
  const wt = createStepWorktree({ repoRoot: run.cwd, runId: run.runId, stepId: step.id, baseCommit: up[0]!.commitSha! });
  if (up.length > 1) {
    const merged = mergeCommitsIntoWorktree(wt.worktreePath, up.slice(1).map((u) => u.commitSha!));
    if (!merged.ok) { removeStepWorktree(run.cwd, wt.worktreePath, wt.branchName); return { ok: false, workDir: run.cwd, error: merged.error, conflictFiles: merged.conflictFiles }; }
    step.baseCommit = merged.headSha ?? wt.baseCommit;
  } else step.baseCommit = wt.baseCommit;
  step.worktreePath = wt.worktreePath; step.branchName = wt.branchName;
  return { ok: true, workDir: wt.worktreePath };
}

export function prepareStepWorkDir(
  run: RunState,
  step: StepState,
): { ok: boolean; workDir: string; error?: string; conflictFiles?: string[] } {
  if (!run.isGitRepo || !run.baseCommit) {
    if (step.mode !== "write") return { ok: true, workDir: run.cwd };
    return { ok: false, workDir: run.cwd, error: "当前目录不是已初始化首个提交的 Git 仓库，隔离写步骤已阻断（mode='read' 只读调研与 mode='action' 外部工具执行不受影响）。" };
  }
  if (step.mode !== "write") return prepareNonWriteWorkDir(run, step);
  if (step.worktreePath && existsSync(step.worktreePath) && step.baseCommit) {
    return { ok: true, workDir: step.worktreePath };
  }
  const upstreamWrites = collectUpstreamWriteSteps(step, run.steps);
  const baseSha = upstreamWrites[0]?.commitSha ?? run.baseCommit;
  const wt = createStepWorktree({ repoRoot: run.cwd, runId: run.runId, stepId: step.id, baseCommit: baseSha });
  step.worktreePath = wt.worktreePath;
  step.branchName = wt.branchName;
  step.baseCommit = wt.baseCommit;
  if (upstreamWrites.length > 1) {
    if (step.allowConflictWorktree && upstreamWrites.length > 2) {
      removeStepWorktree(run.cwd, wt.worktreePath, wt.branchName);
      step.worktreePath = undefined;
      step.branchName = undefined;
      step.baseCommit = undefined;
      return { ok: false, workDir: run.cwd, error: "冲突解决步骤一次最多合并 2 个冲突上游分支，请分步合并。" };
    }
    const merged = mergeCommitsIntoWorktree(
      wt.worktreePath,
      upstreamWrites.slice(1).map((u) => u.commitSha!),
      { keepConflicts: step.allowConflictWorktree === true },
    );
    if (!merged.ok) {
      if (step.allowConflictWorktree && merged.conflictFiles.length > 0) {
        step.conflictFiles = merged.conflictFiles;
        return { ok: true, workDir: wt.worktreePath };
      }
      removeStepWorktree(run.cwd, wt.worktreePath, wt.branchName);
      step.worktreePath = undefined;
      step.branchName = undefined;
      step.baseCommit = undefined;
      return { ok: false, workDir: run.cwd, error: merged.error, conflictFiles: merged.conflictFiles };
    }
    if (merged.headSha) step.baseCommit = merged.headSha;
  }
  return { ok: true, workDir: wt.worktreePath };
}

function isStepAbortedOrStopped(step: StepState, signal: AbortSignal): boolean {
  return signal.aborted
    || step.status === "paused"
    || step.status === "cancelled"
    || step.status === "skipped"
    || step.status === "failed";
}

function isBudgetExceeded(run: RunState): boolean {
  return run.maxCostUsd > 0 && run.spentUsd >= run.maxCostUsd;
}

async function invokeWorkerTurn(
  run: RunState, runtime: SchedulerRuntime, effectiveSettings: RailsSettings, step: StepState, workDir: string,
  upstreamSummaries: readonly UpstreamDeliverable[],
  repairFeedback: string | undefined, readOnlyRepair: boolean, escalateModel: boolean, signal: AbortSignal, lane?: AgentLaneCallbacks,
): Promise<ExecuteStepTurnResult> {
  if (runtime.executeTurn) {
    return runtime.executeTurn({
      step, workDir, repoRoot: run.cwd, launchCwd: run.launchCwd, upstreamSummaries,
      runGoal: run.goal, runContext: run.context, repairFeedback, ...(readOnlyRepair ? { readOnlyRepair: true } : {}),
      escalateModel, signal, onActivity: lane?.setActivity, onMessage: lane?.appendMessage,
    });
  }
  return executeStepTurn({
    pi: runtime.pi, hostCtx: runtime.hostCtx, settings: effectiveSettings, step, workDir,
    repoRoot: run.cwd, launchCwd: run.launchCwd, isProjectTrusted: runtime.isProjectTrusted,
    upstreamSummaries, runGoal: run.goal, runContext: run.context, repairFeedback, readOnlyRepair,
    escalateModel, signal, onActivity: lane?.setActivity, onMessage: lane?.appendMessage,
  });
}

function checkWriteStepConflicts(step: StepState, workDir: string, preConflictFps: ReadonlyMap<string, FileFingerprint>): string | null {
  if (!step.conflictFiles?.length && !step.allowConflictWorktree && preConflictFps.size === 0) return null;
  const unresolved = findUnresolvedConflictFiles(workDir, step.conflictFiles ?? [], step.baseCommit);
  if (unresolved.length > 0) {
    return `冲突文件仍包含未解决的 Git 冲突标记（${unresolved.join(", ")}），请彻底清理冲突标记并保留正确合并代码后再完成。`;
  }
  const untouched = listUnmergedConflictPaths(workDir).filter((rel) => {
    const prev = preConflictFps.get(rel);
    return Boolean(prev && fingerprintsEqual(captureWorkspaceFingerprint(workDir, rel), prev));
  });
  if (untouched.length > 0) {
    return `冲突文件仍处于未处理的合并冲突状态（${untouched.join(", ")}，可能是删除/修改或二进制冲突），请明确编辑、删除或执行 git add/git rm 确认保留方案后再完成。`;
  }
  return null;
}

interface StepGateOutcome { passed: boolean; feedback: string; aborted?: boolean; budgetPaused?: boolean; fatal?: boolean; }

async function runStepBlindReviewGate(input: {
  run: RunState; runtime: SchedulerRuntime; effectiveSettings: RailsSettings; step: StepState; workDir: string;
  diffStat: string; diffPatch: string; truncated?: boolean; workerOutput?: string;
  upstreamDeliverables: readonly UpstreamDeliverable[]; signal: AbortSignal; lane?: AgentLaneCallbacks;
}): Promise<StepGateOutcome> {
  const { run, runtime, effectiveSettings, step, workDir, diffStat, diffPatch, truncated, workerOutput, upstreamDeliverables, signal, lane } = input;
  if (isBudgetExceeded(run)) return { passed: false, feedback: "", budgetPaused: true };
  if (workerOutput && workerOutput.trim().length > 8_000) {
    const off = offloadStepSummary(run, step, workerOutput);
    if (off.offloadError) return { passed: false, feedback: `完整报告落盘失败，盲审无法核对截断内容：${off.offloadError}`, fatal: true };
  }
  lane?.setActivity(`${step.title}: 独立盲审中`);
  const common = {
    step, workDir, repoRoot: run.cwd, diffStat, diffPatch, truncated, workerOutput,
    reportPath: step.reportPath, reportToc: step.reportToc, artifacts: step.artifacts,
    runGoal: run.goal, runContext: run.context, upstreamDeliverables,
    signal, onActivity: lane?.setActivity, onMessage: lane?.appendMessage,
  };
  const rev = runtime.reviewStep
    ? await runtime.reviewStep(common)
    : await runBlindReview({
        ...common, pi: runtime.pi, hostCtx: runtime.hostCtx, settings: effectiveSettings,
        launchCwd: run.launchCwd, isProjectTrusted: runtime.isProjectTrusted, verifyRuns: step.verifyRuns,
      });
  step.reviewResult = rev.result;
  step.spentUsd += rev.usage.costUsd;
  run.spentUsd += rev.usage.costUsd;
  if (isStepAbortedOrStopped(step, signal)) return { passed: false, feedback: "", aborted: true };
  if (!rev.result.passed) {
    return { passed: false, feedback: `独立盲审发现问题：\n- ${rev.result.issues.join("\n- ")}`, fatal: rev.infraError === true };
  }
  return { passed: true, feedback: "" };
}

async function runStepVerifyPhase(
  run: RunState, runtime: SchedulerRuntime, step: StepState, workDir: string,
  changedFiles: readonly string[], projectRules: boolean, signal: AbortSignal, lane?: AgentLaneCallbacks,
): Promise<StepGateOutcome | null> {
  lane?.setActivity(`${step.title}: ${projectRules ? "机械校验中" : "校验中"}`);
  const configCwd = run.launchCwd ?? run.cwd;
  const verifyRes = runtime.verifyStep
    ? await runtime.verifyStep({ cwd: workDir, configCwd, changedFiles, extraCommands: step.verify, signal })
    : await runFastVerifyChecks({
        cwd: workDir, configCwd, isProjectTrusted: runtime.isProjectTrusted,
        changedFiles, ...(projectRules ? {} : { rules: [] }), extraCommands: step.verify, signal,
      });
  step.verifyRuns = verifyRes.ran;
  if (verifyRes.aborted || isStepAbortedOrStopped(step, signal)) return { passed: false, feedback: "", aborted: true };
  if (!verifyRes.ok && verifyRes.failed) {
    return { passed: false, feedback: formatFastVerifyFailure(verifyRes.failed), ...(verifyRes.failed.configError ? { fatal: true } : {}) };
  }
  return null;
}

async function verifyAndReviewDeliverableStep(
  run: RunState, runtime: SchedulerRuntime, effectiveSettings: RailsSettings, step: StepState,
  workDir: string, workerOutput: string, upstreamDeliverables: readonly UpstreamDeliverable[],
  signal: AbortSignal, lane?: AgentLaneCallbacks,
): Promise<StepGateOutcome> {
  step.reviewResult = undefined; step.verifyRuns = [];
  if (step.mode === "read" && step.verify?.length) {
    return { passed: false, feedback: '只读步骤 (mode="read") 禁止执行 Shell verify 命令；请改用 mode="action" 或 "write"。', fatal: true };
  }
  if (!workerOutput.trim()) return { passed: false, feedback: "步骤返回了空内容，未产出有效结论。", fatal: true };
  if (step.verify?.length) {
    const failed = await runStepVerifyPhase(run, runtime, step, workDir, [], false, signal, lane);
    if (failed) return failed;
  }
  step.artifacts = classifyDeliverableArtifacts(workDir, [], workerOutput);
  if (shouldTriggerBlindReview({ settings: effectiveSettings, step, changedFiles: [], workDir })) {
    return runStepBlindReviewGate({ run, runtime, effectiveSettings, step, workDir, diffStat: "", diffPatch: "", workerOutput, upstreamDeliverables, signal, lane });
  }
  return { passed: true, feedback: "" };
}

async function verifyAndReviewWriteStep(
  run: RunState, runtime: SchedulerRuntime, effectiveSettings: RailsSettings, step: StepState,
  workDir: string, baselineIgnored: ReadonlySet<string>, preConflictFps: ReadonlyMap<string, FileFingerprint>,
  workerOutput: string, upstreamDeliverables: readonly UpstreamDeliverable[], signal: AbortSignal, lane?: AgentLaneCallbacks,
): Promise<StepGateOutcome> {
  step.reviewResult = undefined; step.verifyRuns = []; step.verifiedCommitSha = undefined;
  const conflictFeedback = checkWriteStepConflicts(step, workDir, preConflictFps);
  if (conflictFeedback) return { passed: false, feedback: conflictFeedback };
  const committed = commitStepChanges(workDir, step.id, step.title, step.baseCommit);
  const changedFiles = committed.changedFiles;
  step.changedFiles = changedFiles;
  step.commitSha = (changedFiles.length > 0 || committed.isMergeCommit) ? committed.commitSha : undefined;

  const newIgnored = listIgnoredUntrackedFiles(workDir).filter((f) => !baselineIgnored.has(f));
  if (changedFiles.length === 0 && newIgnored.length > 0) {
    return {
      passed: false,
      feedback: `工作树中产生了被 .gitignore 忽略的文件（${newIgnored.join(", ")}），但未产生任何可提交的 Git 变更，无法纳入隔离交付。请检查目标路径或向用户说明忽略规则冲突，切勿强制跟踪敏感文件。`,
    };
  }
  let cleanWt: { worktreePath: string; branchName: string } | null = null;
  let verifyDir = workDir;
  if (changedFiles.length > 0 && newIgnored.length > 0 && step.commitSha) {
    const wt = createStepWorktree({ repoRoot: run.cwd, runId: run.runId, stepId: `${step.id}-clean`, baseCommit: step.commitSha });
    cleanWt = { worktreePath: wt.worktreePath, branchName: wt.branchName };
    verifyDir = wt.worktreePath;
  }
  try {
    const failed = await runStepVerifyPhase(run, runtime, step, verifyDir, changedFiles, true, signal, lane);
    if (failed) {
      if (cleanWt && !failed.aborted && failed.feedback) {
        failed.feedback += `\n（注意：工作树新增了被 .gitignore 忽略且不会随写回交付的文件：${newIgnored.join(", ")}，校验已在干净候选树中执行）`;
      }
      return failed;
    }
    if (!isWorktreeCleanAt(verifyDir, committed.commitSha ?? step.baseCommit)) {
      return { passed: false, feedback: "校验命令执行期间修改了工作树文件或提交，导致已校验版本与待交付快照不一致。请修复源码使校验在不改写文件的前提下通过，并重新验证。" };
    }
    step.artifacts = classifyDeliverableArtifacts(verifyDir, changedFiles, workerOutput);
    if (shouldTriggerBlindReview({ settings: effectiveSettings, step, changedFiles, workDir: verifyDir })) {
      const reviewDiff = step.baseCommit && step.commitSha
        ? buildCandidatePreview(verifyDir, step.baseCommit, step.commitSha)
        : { diffStat: "(no tracked file changes)", diffPatch: "(empty diff — zero tracked file modifications)", truncated: false };
      const revGate = await runStepBlindReviewGate({
        run, runtime, effectiveSettings, step, workDir: verifyDir, diffStat: reviewDiff.diffStat, diffPatch: reviewDiff.diffPatch,
        truncated: reviewDiff.truncated, workerOutput, upstreamDeliverables, signal, lane,
      });
      if (!revGate.passed) return revGate;
    }
    step.verifiedCommitSha = step.commitSha;
    step.verifiedConfigHash = computeVerifyConfigHash(run.launchCwd ?? run.cwd, runtime.isProjectTrusted, run.rigor, step.verify);
    step.conflictFiles = undefined;
    return { passed: true, feedback: "" };
  } finally {
    if (cleanWt) removeStepWorktree(run.cwd, cleanWt.worktreePath, cleanWt.branchName);
  }
}

export async function runStepPipeline(input: {
  run: RunState;
  runtime: SchedulerRuntime;
  step: StepState;
  workDir: string;
  signal: AbortSignal;
  lane?: AgentLaneCallbacks;
  persist: () => void;
}): Promise<void> {
  const { run, runtime, step, workDir, signal, lane, persist } = input;
  const effectiveSettings: RailsSettings = { ...runtime.settings, rigor: run.rigor };
  const policy = getRigorPolicy(run.rigor);
  const hasGate = step.mode === "write"
    || Boolean(step.verify?.length)
    || shouldTriggerBlindReview({ settings: effectiveSettings, step, changedFiles: [], workDir });
  const maxAttempts = hasGate ? policy.maxRepairRounds + 1 : 1;
  const upstreamIds = step.join === "first_pass" && step.winnerStepId ? [step.winnerStepId] : step.dependsOn;
  const upstreamSummaries: UpstreamDeliverable[] = upstreamIds
    .map((id) => run.steps.find((s) => s.id === id))
    .filter((s): s is StepState => Boolean(s && s.status === "passed" && !s.supersededByFirstPass && s.summary))
    .map((s) => ({
      id: s.id, title: s.title, summary: s.summary!,
      ...(s.reportPath ? { reportPath: s.reportPath } : {}),
      ...(s.reportToc?.length ? { reportToc: s.reportToc } : {}),
      ...(s.artifacts ? { artifacts: s.artifacts } : {}),
      ...(s.reviewResult?.unverified?.length ? { unverified: s.reviewResult.unverified } : {}),
      ...(s.decisionHistory?.length ? { decisionHistory: s.decisionHistory } : {}),
    }));
  if (step.mode === "write" && step.baselineIgnoredFiles === undefined) {
    step.baselineIgnoredFiles = listIgnoredUntrackedFiles(workDir);
  }
  const baselineIgnored = new Set<string>(step.baselineIgnoredFiles ?? []);

  let repairFeedback: string | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (attempt > 1 && isBudgetExceeded(run)) {
      run.budgetPaused = true;
      step.status = "paused";
      step.pausedByBudget = true;
      persist();
      return;
    }
    step.attempt += 1;
    step.reportPath = undefined; step.reportToc = undefined; step.artifacts = undefined;
    step.reviewResult = undefined; step.verifyRuns = []; step.error = undefined;
    if (step.mode === "write") step.verifiedCommitSha = undefined;
    const preConflictFps = new Map<string, FileFingerprint>();
    if (step.mode === "write") {
      for (const rel of listUnmergedConflictPaths(workDir)) preConflictFps.set(rel, captureWorkspaceFingerprint(workDir, rel));
    }
    const readOnlyRepair = step.mode === "action" && step.hadExternalSideEffect === true;
    const turn = await invokeWorkerTurn(
      run, runtime, effectiveSettings, step, workDir, upstreamSummaries, repairFeedback, readOnlyRepair, attempt > policy.escalateAfterFailures, signal, lane,
    );
    step.spentUsd += turn.usage.costUsd;
    run.spentUsd += turn.usage.costUsd;
    if (turn.hadExternalSideEffect) step.hadExternalSideEffect = true;
    if (step.mode === "action" && turn.assistantText.trim()) step.priorReceipt = turn.assistantText.trim().slice(0, 8_000);

    if (isStepAbortedOrStopped(step, signal) || turn.outcome === "aborted") {
      if (step.status !== "skipped" && step.status !== "paused" && step.status !== "failed") {
        step.status = "cancelled";
        step.finishedAt = Date.now();
      }
      persist();
      return;
    }
    if (turn.outcome === "needs_decision" && turn.decision) {
      step.status = "waiting_decision"; step.decision = turn.decision;
      step.summary = offloadStepSummary(run, step, turn.assistantText || turn.decision.question).summary;
      persist(); return;
    }
    if (turn.outcome !== "done") {
      step.status = "failed"; step.error = turn.error ?? `Step ended with ${turn.outcome}`; step.finishedAt = Date.now();
      persist(); return;
    }
    const gate = step.mode === "write"
      ? await verifyAndReviewWriteStep(run, runtime, effectiveSettings, step, workDir, baselineIgnored, preConflictFps, turn.assistantText, upstreamSummaries, signal, lane)
      : await verifyAndReviewDeliverableStep(run, runtime, effectiveSettings, step, workDir, turn.assistantText, upstreamSummaries, signal, lane);
    if (gate.aborted || isStepAbortedOrStopped(step, signal)) {
      if (step.status !== "skipped" && step.status !== "paused") { step.status = "cancelled"; step.finishedAt = Date.now(); }
      persist(); return;
    }
    if (gate.budgetPaused) { run.budgetPaused = true; step.status = "paused"; step.pausedByBudget = true; persist(); return; }
    if (gate.passed) {
      const off = offloadStepSummary(run, step, turn.assistantText || `${step.title} 已完成（改动 ${step.changedFiles.length} 个文件）。`);
      step.summary = off.summary;
      if (off.offloadError) { step.status = "failed"; step.error = `完整报告持久化失败，拒绝按截断摘要交付：${off.offloadError}`; }
      else { step.status = "passed"; step.priorReceipt = undefined; }
      step.finishedAt = Date.now(); persist(); return;
    }
    if (gate.fatal || attempt >= maxAttempts) {
      step.status = "failed";
      step.error = gate.feedback;
      step.finishedAt = Date.now();
      persist();
      return;
    }
    repairFeedback = gate.feedback;
    lane?.setActivity(`${step.title}: 自动修复第 ${attempt}/${policy.maxRepairRounds} 轮`);
    persist();
  }
}
