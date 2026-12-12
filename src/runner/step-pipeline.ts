import { existsSync } from "node:fs";
import { collectUpstreamWriteSteps } from "../core/dag-graph.ts";
import { classifyDeliverableArtifacts, type UpstreamDeliverable } from "../core/deliverable.ts";
import { getRigorPolicy } from "../core/settings.ts";
import type { RailsSettings, RunState, StepArtifacts, StepReviewResult, StepState, UsageSummary } from "../core/types.ts";
import { runBlindReview, shouldTriggerBlindReview } from "./blind-review.ts";
import { formatFastVerifyFailure, runFastVerifyChecks, type FastVerifyOutcome } from "./fast-verify.ts";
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
    runContext?: string; repairFeedback?: string; escalateModel?: boolean;
    signal?: AbortSignal; onActivity?: (label: string) => void; onMessage?: (msg: unknown) => void;
  }) => Promise<ExecuteStepTurnResult>;
  verifyStep?: (input: { cwd: string; configCwd: string; changedFiles: readonly string[]; extraCommands?: readonly string[]; signal?: AbortSignal }) => Promise<FastVerifyOutcome>;
  reviewStep?: (input: {
    step: StepState; workDir: string; repoRoot: string; diffStat: string; diffPatch: string;
    truncated?: boolean; workerOutput?: string; reportPath?: string; reportToc?: readonly string[];
    artifacts?: StepArtifacts; signal?: AbortSignal;
    onActivity?: (label: string) => void; onMessage?: (msg: unknown) => void;
  }) => Promise<{ result: StepReviewResult; usage: UsageSummary; infraError?: boolean }>;
}

export function prepareStepWorkDir(
  run: RunState,
  step: StepState,
): { ok: boolean; workDir: string; error?: string; conflictFiles?: string[] } {
  if (!run.isGitRepo || !run.baseCommit) {
    if (step.mode !== "write") return { ok: true, workDir: run.cwd };
    return {
      ok: false,
      workDir: run.cwd,
      error: "当前目录不是已初始化首个提交的 Git 仓库，隔离写步骤已阻断（mode='read' 只读调研与 mode='action' 外部工具执行不受影响）。",
    };
  }
  if (step.mode !== "write") {
    const up = collectUpstreamWriteSteps(step, run.steps);
    if (up.length === 0) return { ok: true, workDir: run.cwd };
    if (up.length === 1 && step.mode === "read") {
      const singleWt = up[0]?.worktreePath;
      if (singleWt && existsSync(singleWt)) return { ok: true, workDir: singleWt };
    }
    if (step.worktreePath && existsSync(step.worktreePath)) return { ok: true, workDir: step.worktreePath };
    const wt = createStepWorktree({ repoRoot: run.cwd, runId: run.runId, stepId: step.id, baseCommit: up[0]!.commitSha! });
    if (up.length > 1) {
      const merged = mergeCommitsIntoWorktree(wt.worktreePath, up.slice(1).map((u) => u.commitSha!));
      if (!merged.ok) {
        removeStepWorktree(run.cwd, wt.worktreePath, wt.branchName);
        return { ok: false, workDir: run.cwd, error: merged.error, conflictFiles: merged.conflictFiles };
      }
      step.baseCommit = merged.headSha ?? wt.baseCommit;
    } else {
      step.baseCommit = wt.baseCommit;
    }
    step.worktreePath = wt.worktreePath;
    step.branchName = wt.branchName;
    return { ok: true, workDir: wt.worktreePath };
  }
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
  repairFeedback: string | undefined, escalateModel: boolean, signal: AbortSignal, lane?: AgentLaneCallbacks,
): Promise<ExecuteStepTurnResult> {
  if (runtime.executeTurn) {
    return runtime.executeTurn({
      step, workDir, repoRoot: run.cwd, launchCwd: run.launchCwd, upstreamSummaries,
      runContext: run.context, repairFeedback, escalateModel, signal, onActivity: lane?.setActivity, onMessage: lane?.appendMessage,
    });
  }
  return executeStepTurn({
    pi: runtime.pi, hostCtx: runtime.hostCtx, settings: effectiveSettings, step, workDir,
    repoRoot: run.cwd, launchCwd: run.launchCwd, isProjectTrusted: runtime.isProjectTrusted,
    upstreamSummaries, runContext: run.context, repairFeedback, escalateModel, signal,
    onActivity: lane?.setActivity, onMessage: lane?.appendMessage,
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
  diffStat: string; diffPatch: string; truncated?: boolean; workerOutput?: string; signal: AbortSignal; lane?: AgentLaneCallbacks;
}): Promise<StepGateOutcome> {
  const { run, runtime, effectiveSettings, step, workDir, diffStat, diffPatch, truncated, workerOutput, signal, lane } = input;
  if (isBudgetExceeded(run)) return { passed: false, feedback: "", budgetPaused: true };
  if (workerOutput && workerOutput.trim().length > 8_000) offloadStepSummary(run, step, workerOutput);
  lane?.setActivity(`${step.title}: 独立盲审中`);
  const rev = runtime.reviewStep
    ? await runtime.reviewStep({
        step, workDir, repoRoot: run.cwd, diffStat, diffPatch, truncated, workerOutput,
        reportPath: step.reportPath, reportToc: step.reportToc, artifacts: step.artifacts,
        signal, onActivity: lane?.setActivity, onMessage: lane?.appendMessage,
      })
    : await runBlindReview({
        pi: runtime.pi, hostCtx: runtime.hostCtx, settings: effectiveSettings, step, workDir,
        repoRoot: run.cwd, launchCwd: run.launchCwd, isProjectTrusted: runtime.isProjectTrusted,
        diffStat, diffPatch, truncated, workerOutput, reportPath: step.reportPath, reportToc: step.reportToc,
        artifacts: step.artifacts, verifyRuns: step.verifyRuns, signal, onActivity: lane?.setActivity, onMessage: lane?.appendMessage,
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

async function verifyAndReviewDeliverableStep(
  run: RunState, runtime: SchedulerRuntime, effectiveSettings: RailsSettings, step: StepState,
  workDir: string, workerOutput: string, signal: AbortSignal, lane?: AgentLaneCallbacks,
): Promise<StepGateOutcome> {
  step.reviewResult = undefined; step.verifyRuns = [];
  if (!workerOutput.trim()) return { passed: false, feedback: "步骤返回了空内容，未产出有效结论。", fatal: true };
  if (step.verify?.length) {
    lane?.setActivity(`${step.title}: 校验中`);
    const configCwd = run.launchCwd ?? run.cwd;
    const verifyRes = runtime.verifyStep
      ? await runtime.verifyStep({ cwd: workDir, configCwd, changedFiles: [], extraCommands: step.verify, signal })
      : await runFastVerifyChecks({
          cwd: workDir, configCwd, isProjectTrusted: runtime.isProjectTrusted,
          changedFiles: [], rules: [], extraCommands: step.verify, signal,
        });
    step.verifyRuns = verifyRes.ran;
    if (verifyRes.aborted || isStepAbortedOrStopped(step, signal)) return { passed: false, feedback: "", aborted: true };
    if (!verifyRes.ok && verifyRes.failed) {
      return { passed: false, feedback: formatFastVerifyFailure(verifyRes.failed), ...(verifyRes.failed.configError ? { fatal: true } : {}) };
    }
  }
  step.artifacts = classifyDeliverableArtifacts(workDir, [], workerOutput);
  if (shouldTriggerBlindReview({ settings: effectiveSettings, step, changedFiles: [], workDir })) {
    return runStepBlindReviewGate({ run, runtime, effectiveSettings, step, workDir, diffStat: "", diffPatch: "", workerOutput, signal, lane });
  }
  return { passed: true, feedback: "" };
}

async function verifyAndReviewWriteStep(
  run: RunState, runtime: SchedulerRuntime, effectiveSettings: RailsSettings, step: StepState,
  workDir: string, baselineIgnored: ReadonlySet<string>, preConflictFps: ReadonlyMap<string, FileFingerprint>,
  workerOutput: string, signal: AbortSignal, lane?: AgentLaneCallbacks,
): Promise<StepGateOutcome> {
  step.reviewResult = undefined; step.verifyRuns = []; step.verifiedCommitSha = undefined;
  const conflictFeedback = checkWriteStepConflicts(step, workDir, preConflictFps);
  if (conflictFeedback) return { passed: false, feedback: conflictFeedback };
  const committed = commitStepChanges(workDir, step.id, step.title, step.baseCommit);
  const changedFiles = committed.changedFiles;
  step.changedFiles = changedFiles;
  step.commitSha = (changedFiles.length > 0 || committed.isMergeCommit) ? committed.commitSha : undefined;

  if (changedFiles.length === 0) {
    const newIgnored = listIgnoredUntrackedFiles(workDir).filter((f) => !baselineIgnored.has(f));
    if (newIgnored.length > 0) {
      return {
        passed: false,
        feedback: `工作树中产生了被 .gitignore 忽略的文件（${newIgnored.join(", ")}），但未产生任何可提交的 Git 变更，无法纳入隔离交付。请检查目标路径或向用户说明忽略规则冲突，切勿强制跟踪敏感文件。`,
      };
    }
  }

  lane?.setActivity(`${step.title}: 机械校验中`);
  const configCwd = run.launchCwd ?? run.cwd;
  const verifyRes = runtime.verifyStep
    ? await runtime.verifyStep({ cwd: workDir, configCwd, changedFiles, extraCommands: step.verify, signal })
    : await runFastVerifyChecks({
        cwd: workDir, configCwd, isProjectTrusted: runtime.isProjectTrusted,
        changedFiles, extraCommands: step.verify, signal,
      });
  step.verifyRuns = verifyRes.ran;
  if (verifyRes.aborted || isStepAbortedOrStopped(step, signal)) {
    return { passed: false, feedback: "", aborted: true };
  }
  if (!verifyRes.ok && verifyRes.failed) {
    return { passed: false, feedback: formatFastVerifyFailure(verifyRes.failed), ...(verifyRes.failed.configError ? { fatal: true } : {}) };
  }
  if (!isWorktreeCleanAt(workDir, committed.commitSha ?? step.baseCommit)) {
    return {
      passed: false,
      feedback: "校验命令执行期间修改了工作树文件或提交，导致已校验版本与待交付快照不一致。请修复源码使校验在不改写文件的前提下通过，并重新验证。",
    };
  }

  step.artifacts = classifyDeliverableArtifacts(workDir, changedFiles, workerOutput);
  if (shouldTriggerBlindReview({ settings: effectiveSettings, step, changedFiles, workDir })) {
    const reviewDiff = step.baseCommit && step.commitSha
      ? buildCandidatePreview(workDir, step.baseCommit, step.commitSha)
      : { diffStat: "(no tracked file changes)", diffPatch: "(empty diff — zero tracked file modifications)", truncated: false };
    const revGate = await runStepBlindReviewGate({
      run, runtime, effectiveSettings, step, workDir, diffStat: reviewDiff.diffStat, diffPatch: reviewDiff.diffPatch,
      truncated: reviewDiff.truncated, workerOutput, signal, lane,
    });
    if (!revGate.passed) return revGate;
  }
  step.verifiedCommitSha = step.commitSha;
  step.conflictFiles = undefined;
  return { passed: true, feedback: "" };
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
    const turn = await invokeWorkerTurn(
      run, runtime, effectiveSettings, step, workDir, upstreamSummaries, repairFeedback, attempt > policy.escalateAfterFailures, signal, lane,
    );
    step.spentUsd += turn.usage.costUsd;
    run.spentUsd += turn.usage.costUsd;

    if (isStepAbortedOrStopped(step, signal) || turn.outcome === "aborted") {
      if (step.status !== "skipped" && step.status !== "paused" && step.status !== "failed") {
        step.status = "cancelled";
        step.finishedAt = Date.now();
      }
      persist();
      return;
    }
    if (turn.outcome === "needs_decision" && turn.decision) {
      step.status = "waiting_decision";
      step.decision = turn.decision;
      step.summary = offloadStepSummary(run, step, turn.assistantText || turn.decision.question);
      persist();
      return;
    }
    if (turn.outcome !== "done") {
      step.status = "failed";
      step.error = turn.error ?? `Step ended with ${turn.outcome}`;
      step.finishedAt = Date.now();
      persist();
      return;
    }
    const gate = step.mode === "write"
      ? await verifyAndReviewWriteStep(run, runtime, effectiveSettings, step, workDir, baselineIgnored, preConflictFps, turn.assistantText, signal, lane)
      : await verifyAndReviewDeliverableStep(run, runtime, effectiveSettings, step, workDir, turn.assistantText, signal, lane);
    if (gate.aborted || isStepAbortedOrStopped(step, signal)) {
      if (step.status !== "skipped" && step.status !== "paused") {
        step.status = "cancelled";
        step.finishedAt = Date.now();
      }
      persist();
      return;
    }
    if (gate.budgetPaused) {
      run.budgetPaused = true;
      step.status = "paused";
      step.pausedByBudget = true;
      persist();
      return;
    }
    if (gate.passed) {
      step.status = "passed";
      step.summary = offloadStepSummary(run, step, turn.assistantText || `${step.title} 已完成（改动 ${step.changedFiles.length} 个文件）。`);
      step.finishedAt = Date.now();
      persist();
      return;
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
