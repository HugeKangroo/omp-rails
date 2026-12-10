import { existsSync } from "node:fs";
import { collectUpstreamWriteSteps } from "../core/dag-graph.ts";
import { getRigorPolicy } from "../core/settings.ts";
import type { EnhanceSettings, RunState, StepReviewResult, StepState, UsageSummary } from "../core/types.ts";
import { runBlindReview, shouldTriggerBlindReview } from "./blind-review.ts";
import { formatFastVerifyFailure, runFastVerifyChecks, type FastVerifyOutcome } from "./fast-verify.ts";
import { buildNonGitDiffSummary, diffDirSnapshots, snapshotDirLight, type DirDiffResult, type LightFileEntry } from "./fs-diff.ts";
import { trimSummary } from "./run-store.ts";
import { executeStepTurn, type ExecuteStepTurnResult } from "./step-executor.ts";
import { buildCandidatePreview, commitStepChanges, createStepWorktree, mergeCommitsIntoWorktree } from "./worktree.ts";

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
  ): Promise<{ id: string; done: Promise<void> }>;
}

export interface SchedulerRuntime {
  pi?: any;
  hostCtx?: any;
  isProjectTrusted: boolean;
  settings: EnhanceSettings;
  launcher?: AgentLaneLauncher;
  onStateChange?: (run: RunState) => void;
  executeTurn?: (input: {
    step: StepState;
    workDir: string;
    repoRoot: string;
    upstreamSummaries: readonly { id: string; title: string; summary: string }[];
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
    signal?: AbortSignal;
    onActivity?: (label: string) => void;
    onMessage?: (msg: unknown) => void;
  }) => Promise<{ result: StepReviewResult; usage: UsageSummary }>;
}

export function prepareStepWorkDir(
  run: RunState,
  step: StepState,
): { ok: boolean; workDir: string; error?: string; conflictFiles?: string[] } {
  if (step.mode === "read" || !run.isGitRepo || !run.baseCommit) return { ok: true, workDir: run.cwd };
  if (step.worktreePath && existsSync(step.worktreePath)) return { ok: true, workDir: step.worktreePath };
  const upstreamWrites = collectUpstreamWriteSteps(step, run.steps);
  const baseSha = upstreamWrites[0]?.commitSha ?? run.baseCommit;
  const wt = createStepWorktree({ repoRoot: run.cwd, runId: run.runId, stepId: step.id, baseCommit: baseSha });
  step.worktreePath = wt.worktreePath;
  step.branchName = wt.branchName;
  step.baseCommit = wt.baseCommit;
  if (upstreamWrites.length > 1) {
    const merged = mergeCommitsIntoWorktree(wt.worktreePath, upstreamWrites.slice(1).map((u) => u.commitSha!));
    if (!merged.ok) return { ok: false, workDir: wt.worktreePath, error: merged.error, conflictFiles: merged.conflictFiles };
  }
  return { ok: true, workDir: wt.worktreePath };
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
      step, workDir, repoRoot: run.cwd, upstreamSummaries, repairFeedback, escalateModel, signal,
      onActivity: lane?.setActivity, onMessage: lane?.appendMessage,
    });
  }
  return executeStepTurn({
    pi: runtime.pi, hostCtx: runtime.hostCtx, settings: runtime.settings, step, workDir, repoRoot: run.cwd,
    isProjectTrusted: runtime.isProjectTrusted, upstreamSummaries, repairFeedback, escalateModel, signal,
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
  lane?: AgentLaneCallbacks,
): Promise<{ passed: boolean; feedback: string }> {
  let changedFiles = step.changedFiles;
  let nonGitDiff: DirDiffResult | null = null;
  if (run.isGitRepo) {
    const committed = commitStepChanges(workDir, step.id, step.title);
    if (committed.commitSha) {
      step.commitSha = committed.commitSha;
      changedFiles = [...new Set([...step.changedFiles, ...committed.changedFiles])].sort();
      step.changedFiles = changedFiles;
    }
  } else if (beforeNonGitSnap) {
    nonGitDiff = diffDirSnapshots(beforeNonGitSnap, snapshotDirLight(workDir));
    if (nonGitDiff.allChanged.length > 0) {
      changedFiles = [...new Set([...step.changedFiles, ...nonGitDiff.allChanged])].sort();
      step.changedFiles = changedFiles;
    }
  }

  lane?.setActivity(`${step.title}: 机械校验中`);
  const verifyRes = runtime.verifyStep
    ? await runtime.verifyStep({ cwd: workDir, configCwd: run.cwd, changedFiles, extraCommands: step.verify, signal })
    : await runFastVerifyChecks({
        cwd: workDir, configCwd: run.cwd, isProjectTrusted: runtime.isProjectTrusted,
        changedFiles, extraCommands: step.verify, signal,
      });
  step.verifyRuns = verifyRes.ran;
  if (!verifyRes.ok && verifyRes.failed) {
    return { passed: false, feedback: formatFastVerifyFailure(verifyRes.failed) };
  }

  if (shouldTriggerBlindReview({ settings: runtime.settings, step, changedFiles })) {
    const reviewDiff = run.isGitRepo && step.baseCommit && step.commitSha
      ? buildCandidatePreview(workDir, step.baseCommit, step.commitSha)
      : (nonGitDiff ? buildNonGitDiffSummary(workDir, nonGitDiff) : null);
    if (reviewDiff) {
      lane?.setActivity(`${step.title}: 独立盲审中`);
      const rev = runtime.reviewStep
        ? await runtime.reviewStep({
            step, workDir, repoRoot: run.cwd, diffStat: reviewDiff.diffStat, diffPatch: reviewDiff.diffPatch,
            signal, onActivity: lane?.setActivity, onMessage: lane?.appendMessage,
          })
        : await runBlindReview({
            pi: runtime.pi, hostCtx: runtime.hostCtx, settings: runtime.settings, step, workDir, repoRoot: run.cwd,
            isProjectTrusted: runtime.isProjectTrusted, diffStat: reviewDiff.diffStat, diffPatch: reviewDiff.diffPatch,
            verifyRuns: step.verifyRuns, signal, onActivity: lane?.setActivity, onMessage: lane?.appendMessage,
          });
      step.reviewResult = rev.result;
      step.spentUsd += rev.usage.costUsd;
      run.spentUsd += rev.usage.costUsd;
      if (!rev.result.passed) {
        return { passed: false, feedback: `独立盲审发现问题：\n- ${rev.result.issues.join("\n- ")}` };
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
    .filter((s): s is StepState => Boolean(s && s.status === "passed" && s.summary))
    .map((s) => ({ id: s.id, title: s.title, summary: s.summary! }));

  const beforeNonGitSnap = !run.isGitRepo && step.mode === "write" ? snapshotDirLight(workDir) : null;
  let repairFeedback: string | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    step.attempt += 1;
    const turn = await invokeWorkerTurn(
      run, runtime, step, workDir, upstreamSummaries, repairFeedback, attempt > policy.escalateAfterFailures, signal, lane,
    );
    step.spentUsd += turn.usage.costUsd;
    run.spentUsd += turn.usage.costUsd;

    if (turn.outcome === "needs_decision" && turn.decision) {
      step.status = "waiting_decision";
      step.decision = turn.decision;
      step.summary = trimSummary(turn.assistantText || turn.decision.question);
      persist();
      return;
    }
    if (turn.outcome === "aborted" || signal.aborted) {
      if (step.status !== "skipped" && step.status !== "paused") {
        step.status = "cancelled";
        step.finishedAt = Date.now();
      }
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
    if (step.mode === "read") {
      step.status = "passed";
      step.summary = trimSummary(turn.assistantText || `${step.title} 已完成。`);
      step.finishedAt = Date.now();
      persist();
      return;
    }

    const gate = await verifyAndReviewWriteStep(run, runtime, step, workDir, signal, beforeNonGitSnap, lane);
    if (gate.passed) {
      step.status = "passed";
      step.summary = trimSummary(turn.assistantText || `${step.title} 已完成（改动 ${step.changedFiles.length} 个文件）。`);
      step.finishedAt = Date.now();
      persist();
      return;
    }
    if (attempt >= maxAttempts) {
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
