import { existsSync } from "node:fs";
import { collectUpstreamWriteSteps } from "../core/dag-graph.ts";
import { getRigorPolicy } from "../core/settings.ts";
import type { RailsSettings, RunState, StepReviewResult, StepState, UsageSummary } from "../core/types.ts";
import { runBlindReview, shouldTriggerBlindReview } from "./blind-review.ts";
import { formatFastVerifyFailure, runFastVerifyChecks, type FastVerifyOutcome } from "./fast-verify.ts";
import {
  buildNonGitDiffSummary, diffDirSnapshots, saveNonGitUndoFromSnapshot, snapshotDirLight,
  type DirDiffResult, type LightFileEntry,
} from "./fs-diff.ts";
import { offloadStepSummary } from "./run-store.ts";
import { executeStepTurn, type ExecuteStepTurnResult } from "./step-executor.ts";
import {
  buildCandidatePreview, commitStepChanges, createStepWorktree, listChangedFilesBetween,
  mergeCommitsIntoWorktree, removeStepWorktree,
} from "./worktree.ts";

export interface AgentLaneCallbacks {
  setActivity: (label: string) => void;
  appendMessage: (msg: unknown) => void;
  signal: AbortSignal;
  agentHubId?: string;
}

export interface AgentLaneLauncher {
  launch(
    opts: { agent: string; assignment: string; label: string },
    work: (lane: AgentLaneCallbacks) => Promise<string>,
  ): Promise<{ id: string; done: Promise<void>; cancel?: () => Promise<void> | void }>;
}

export interface SchedulerRuntime {
  pi?: any;
  hostCtx?: any;
  isProjectTrusted: boolean;
  settings: RailsSettings;
  launcher?: AgentLaneLauncher;
  onStateChange?: (run: RunState) => void;
  executeTurn?: (input: {
    step: StepState;
    workDir: string;
    repoRoot: string;
    launchCwd?: string;
    upstreamSummaries: readonly { id: string; title: string; summary: string }[];
    runContext?: string;
    repairFeedback?: string;
    escalateModel?: boolean;
    signal?: AbortSignal;
    onActivity?: (label: string) => void;
    onMessage?: (msg: unknown) => void;
  }) => Promise<ExecuteStepTurnResult>;
  verifyStep?: (input: {
    cwd: string;
    configCwd: string;
    changedFiles: readonly string[];
    extraCommands?: readonly string[];
    signal?: AbortSignal;
  }) => Promise<FastVerifyOutcome>;
  reviewStep?: (input: {
    step: StepState;
    workDir: string;
    repoRoot: string;
    diffStat: string;
    diffPatch: string;
    truncated?: boolean;
    signal?: AbortSignal;
    onActivity?: (label: string) => void;
    onMessage?: (msg: unknown) => void;
  }) => Promise<{ result: StepReviewResult; usage: UsageSummary; infraError?: boolean }>;
}

export function prepareStepWorkDir(
  run: RunState,
  step: StepState,
): { ok: boolean; workDir: string; error?: string; conflictFiles?: string[] } {
  if (!run.isGitRepo || !run.baseCommit) return { ok: true, workDir: run.cwd };
  if (step.mode === "read") {
    const up = collectUpstreamWriteSteps(step, run.steps);
    const singleWt = up.length === 1 ? up[0]?.worktreePath : undefined;
    return { ok: true, workDir: singleWt && existsSync(singleWt) ? singleWt : run.cwd };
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

function flushNonGitPartialChanges(
  run: RunState,
  step: StepState,
  workDir: string,
  beforeNonGitSnap: ReadonlyMap<string, LightFileEntry> | null,
  priorChangedFiles: readonly string[],
): DirDiffResult | null {
  if (run.isGitRepo || step.mode !== "write" || !beforeNonGitSnap) return null;
  const diff = diffDirSnapshots(beforeNonGitSnap, snapshotDirLight(workDir));
  step.changedFiles = [...new Set([...priorChangedFiles, ...diff.allChanged])].sort();
  if (diff.allChanged.length > 0) {
    saveNonGitUndoFromSnapshot(workDir, run.runId, beforeNonGitSnap, diff.allChanged);
  }
  return diff;
}

function isBudgetExceeded(run: RunState): boolean {
  return run.maxCostUsd > 0 && run.spentUsd >= run.maxCostUsd;
}

async function invokeWorkerTurn(
  run: RunState,
  runtime: SchedulerRuntime,
  step: StepState,
  workDir: string,
  upstreamSummaries: readonly { id: string; title: string; summary: string }[],
  repairFeedback: string | undefined,
  escalateModel: boolean,
  signal: AbortSignal,
  lane?: AgentLaneCallbacks,
): Promise<ExecuteStepTurnResult> {
  if (runtime.executeTurn) {
    return runtime.executeTurn({
      step, workDir, repoRoot: run.cwd, launchCwd: run.launchCwd, upstreamSummaries,
      runContext: run.context, repairFeedback, escalateModel, signal, onActivity: lane?.setActivity, onMessage: lane?.appendMessage,
    });
  }
  return executeStepTurn({
    pi: runtime.pi, hostCtx: runtime.hostCtx, settings: runtime.settings, step, workDir,
    repoRoot: run.cwd, launchCwd: run.launchCwd, isProjectTrusted: runtime.isProjectTrusted,
    upstreamSummaries, runContext: run.context, repairFeedback, escalateModel, signal,
    onActivity: lane?.setActivity, onMessage: lane?.appendMessage,
  });
}

async function verifyAndReviewWriteStep(
  run: RunState,
  runtime: SchedulerRuntime,
  step: StepState,
  workDir: string,
  signal: AbortSignal,
  beforeNonGitSnap: ReadonlyMap<string, LightFileEntry> | null,
  priorChangedFiles: readonly string[],
  lane?: AgentLaneCallbacks,
): Promise<{ passed: boolean; feedback: string; aborted?: boolean; budgetPaused?: boolean; fatal?: boolean }> {
  let changedFiles: string[] = [];
  let nonGitDiff: DirDiffResult | null = null;
  if (run.isGitRepo) {
    const committed = commitStepChanges(workDir, step.id, step.title, step.baseCommit);
    if (committed.commitSha) step.commitSha = committed.commitSha;
    changedFiles = committed.changedFiles;
    step.changedFiles = changedFiles;
    if (changedFiles.length === 0 && !committed.commitSha) step.commitSha = undefined;
    step.conflictFiles = undefined;
  } else if (beforeNonGitSnap) {
    nonGitDiff = flushNonGitPartialChanges(run, step, workDir, beforeNonGitSnap, priorChangedFiles);
    changedFiles = step.changedFiles;
    if (nonGitDiff && changedFiles.length > nonGitDiff.allChanged.length) {
      nonGitDiff = {
        added: nonGitDiff.added,
        modified: [...new Set([...nonGitDiff.modified, ...changedFiles.filter((f) => !nonGitDiff!.added.includes(f) && !nonGitDiff!.deleted.includes(f))])].sort(),
        deleted: nonGitDiff.deleted,
        allChanged: changedFiles,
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
    return { passed: false, feedback: formatFastVerifyFailure(verifyRes.failed) };
  }

  if (shouldTriggerBlindReview({ settings: runtime.settings, step, changedFiles, workDir })) {
    if (isBudgetExceeded(run)) {
      return { passed: false, feedback: "", budgetPaused: true };
    }
    const reviewDiff = run.isGitRepo && step.baseCommit && step.commitSha
      ? buildCandidatePreview(workDir, step.baseCommit, step.commitSha)
      : (nonGitDiff ? { ...buildNonGitDiffSummary(workDir, nonGitDiff), truncated: false } : null);
    if (reviewDiff) {
      lane?.setActivity(`${step.title}: 独立盲审中`);
      const rev = runtime.reviewStep
        ? await runtime.reviewStep({
            step, workDir, repoRoot: run.cwd, diffStat: reviewDiff.diffStat, diffPatch: reviewDiff.diffPatch,
            truncated: reviewDiff.truncated, signal, onActivity: lane?.setActivity, onMessage: lane?.appendMessage,
          })
        : await runBlindReview({
            pi: runtime.pi, hostCtx: runtime.hostCtx, settings: runtime.settings, step, workDir,
            repoRoot: run.cwd, launchCwd: run.launchCwd, isProjectTrusted: runtime.isProjectTrusted,
            diffStat: reviewDiff.diffStat, diffPatch: reviewDiff.diffPatch, truncated: reviewDiff.truncated,
            verifyRuns: step.verifyRuns, signal, onActivity: lane?.setActivity, onMessage: lane?.appendMessage,
          });
      step.reviewResult = rev.result;
      step.spentUsd += rev.usage.costUsd;
      run.spentUsd += rev.usage.costUsd;
      if (isStepAbortedOrStopped(step, signal)) {
        return { passed: false, feedback: "", aborted: true };
      }
      if (!rev.result.passed) {
        return { passed: false, feedback: `独立盲审发现问题：\n- ${rev.result.issues.join("\n- ")}`, fatal: rev.infraError === true };
      }
    }
  }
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
  const policy = getRigorPolicy(run.rigor);
  const maxAttempts = step.mode === "write" ? policy.maxRepairRounds + 1 : 1;
  const upstreamSummaries = step.dependsOn
    .map((id) => run.steps.find((s) => s.id === id))
    .filter((s): s is StepState => Boolean(s && s.status === "passed" && !s.supersededByFirstPass && s.summary))
    .map((s) => ({ id: s.id, title: s.title, summary: s.summary! }));

  const beforeNonGitSnap = !run.isGitRepo && step.mode === "write"
    ? snapshotDirLight(workDir, { captureBytes: true })
    : null;
  const priorChangedFiles = [...step.changedFiles];
  let repairFeedback: string | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (attempt > 1 && isBudgetExceeded(run)) {
      run.budgetPaused = true;
      step.status = "paused";
      persist();
      return;
    }
    step.attempt += 1;
    const turn = await invokeWorkerTurn(
      run, runtime, step, workDir, upstreamSummaries, repairFeedback, attempt > policy.escalateAfterFailures, signal, lane,
    );
    step.spentUsd += turn.usage.costUsd;
    run.spentUsd += turn.usage.costUsd;

    if (isStepAbortedOrStopped(step, signal) || turn.outcome === "aborted") {
      flushNonGitPartialChanges(run, step, workDir, beforeNonGitSnap, priorChangedFiles);
      if (step.status !== "skipped" && step.status !== "paused" && step.status !== "failed") {
        step.status = "cancelled";
        step.finishedAt = Date.now();
      }
      persist();
      return;
    }
    if (turn.outcome === "needs_decision" && turn.decision) {
      flushNonGitPartialChanges(run, step, workDir, beforeNonGitSnap, priorChangedFiles);
      step.status = "waiting_decision";
      step.decision = turn.decision;
      step.summary = offloadStepSummary(run, step, turn.assistantText || turn.decision.question);
      persist();
      return;
    }
    if (turn.outcome !== "done") {
      flushNonGitPartialChanges(run, step, workDir, beforeNonGitSnap, priorChangedFiles);
      step.status = "failed";
      step.error = turn.error ?? `Step ended with ${turn.outcome}`;
      step.finishedAt = Date.now();
      persist();
      return;
    }
    if (step.mode === "read") {
      step.status = "passed";
      step.summary = offloadStepSummary(run, step, turn.assistantText || `${step.title} 已完成。`);
      step.finishedAt = Date.now();
      persist();
      return;
    }

    const gate = await verifyAndReviewWriteStep(run, runtime, step, workDir, signal, beforeNonGitSnap, priorChangedFiles, lane);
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
