import { existsSync } from "node:fs";
import { collectEffectiveAncestorIds, collectUpstreamWriteSteps, findCommonWriteAncestorRef } from "../core/dag-graph.ts";
import type { UpstreamDeliverable } from "../core/deliverable.ts";
import { getRigorPolicy } from "../core/settings.ts";
import type { RailsSettings, RunState, StepState } from "../core/types.ts";
import { shouldTriggerBlindReview } from "./blind-review.ts";
import { captureWorkspaceFingerprint, type FileFingerprint } from "./fs-diff.ts";
import { offloadStepSummary } from "./run-store.ts";
import { executeStepTurn, sanitizeReceiptText, type ExecuteStepTurnResult, type ExternalSideEffectEvent } from "./step-executor.ts";
import {
  isBudgetExceeded, isStepAbortedOrStopped, verifyAndReviewDeliverableStep, verifyAndReviewWriteStep,
  type AgentLaneCallbacks, type AgentLaneLauncher, type SchedulerRuntime, type StepGateOutcome,
} from "./step-verify.ts";
import {
  createStepWorkspace, listWorkspaceIgnoredFiles, listWorkspaceUnmergedPaths,
  mergeWorkspaceSnapshots, removeWorkspaceHandle, resolveRunTargetDir,
} from "./workspace-driver.ts";

export type { AgentLaneCallbacks, AgentLaneLauncher, SchedulerRuntime };

function mergeUpstreamIntoWorkDir(
  run: RunState, workDir: string, upstreamWrites: readonly StepState[], keepConflicts: boolean,
): { ok: boolean; headSha?: string; conflictFiles: string[]; error?: string } {
  const mergedSteps: StepState[] = [upstreamWrites[0]!];
  let headSha = upstreamWrites[0]!.commitSha;
  for (const nextStep of upstreamWrites.slice(1)) {
    const lca = findCommonWriteAncestorRef(run.steps, mergedSteps, nextStep) ?? run.baseCommit!;
    const merged = mergeWorkspaceSnapshots(run, workDir, lca, [nextStep.commitSha!], { keepConflicts });
    if (!merged.ok) return merged;
    if (merged.headSha) headSha = merged.headSha;
    mergedSteps.push(nextStep);
  }
  return { ok: true, headSha, conflictFiles: [] };
}

function prepareNonWriteWorkDir(run: RunState, step: StepState): { ok: boolean; workDir: string; error?: string; conflictFiles?: string[] } {
  const up = collectUpstreamWriteSteps(step, run.steps);
  if (up.length === 0) return { ok: true, workDir: resolveRunTargetDir(run) };
  if (up.length === 1 && step.mode === "read" && up[0]?.worktreePath && existsSync(up[0].worktreePath)) return { ok: true, workDir: up[0].worktreePath };
  if (step.worktreePath && existsSync(step.worktreePath)) return { ok: true, workDir: step.worktreePath };
  const wt = createStepWorkspace(run, step.id, up[0]!.commitSha!);
  if (up.length > 1) {
    const merged = mergeUpstreamIntoWorkDir(run, wt.worktreePath, up, false);
    if (!merged.ok) { removeWorkspaceHandle(run, wt.worktreePath, wt.branchName); return { ok: false, workDir: run.cwd, error: merged.error, conflictFiles: merged.conflictFiles }; }
    step.baseCommit = merged.headSha ?? wt.baseCommit;
  } else step.baseCommit = wt.baseCommit;
  step.worktreePath = wt.worktreePath; step.branchName = wt.branchName;
  return { ok: true, workDir: wt.worktreePath };
}

export function prepareStepWorkDir(
  run: RunState,
  step: StepState,
): { ok: boolean; workDir: string; error?: string; conflictFiles?: string[] } {
  if (!run.baseCommit || (!run.isGitRepo && !run.workspaceCacheDir)) {
    if (step.mode !== "write") return { ok: true, workDir: resolveRunTargetDir(run) };
    return { ok: false, workDir: run.cwd, error: "当前目录未初始化隔离写工作区，隔离写步骤已阻断（mode='read' 与 mode='action' 不受影响）。" };
  }
  if (step.mode !== "write") return prepareNonWriteWorkDir(run, step);
  if (step.worktreePath && existsSync(step.worktreePath) && step.baseCommit) {
    return { ok: true, workDir: step.worktreePath };
  }
  const upstreamWrites = collectUpstreamWriteSteps(step, run.steps);
  const baseSha = upstreamWrites[0]?.commitSha ?? run.baseCommit;
  const wt = createStepWorkspace(run, step.id, baseSha);
  step.worktreePath = wt.worktreePath;
  step.branchName = wt.branchName;
  step.baseCommit = wt.baseCommit;
  if (upstreamWrites.length > 1) {
    if (step.allowConflictWorktree && upstreamWrites.length > 2) {
      removeWorkspaceHandle(run, wt.worktreePath, wt.branchName);
      step.worktreePath = undefined; step.branchName = undefined; step.baseCommit = undefined;
      return { ok: false, workDir: run.cwd, error: "冲突解决步骤一次最多合并 2 个冲突上游分支，请分步合并。" };
    }
    const merged = mergeUpstreamIntoWorkDir(run, wt.worktreePath, upstreamWrites, step.allowConflictWorktree === true);
    if (!merged.ok) {
      if (step.allowConflictWorktree && merged.conflictFiles.length > 0) {
        step.conflictFiles = merged.conflictFiles;
        return { ok: true, workDir: wt.worktreePath };
      }
      removeWorkspaceHandle(run, wt.worktreePath, wt.branchName);
      step.worktreePath = undefined; step.branchName = undefined; step.baseCommit = undefined;
      return { ok: false, workDir: run.cwd, error: merged.error, conflictFiles: merged.conflictFiles };
    }
    if (merged.headSha) step.baseCommit = merged.headSha;
  }
  return { ok: true, workDir: wt.worktreePath };
}

function recordExternalSideEffect(step: StepState, ev: ExternalSideEffectEvent, persist: () => void): void {
  step.hadExternalSideEffect = true;
  const pendingLine = `[${ev.toolName}] started (outcome unconfirmed)`;
  if (ev.phase === "start") {
    step.externalOutcomeUnconfirmed = true;
    if (!step.priorReceipt) step.priorReceipt = pendingLine;
    else if (!step.priorReceipt.endsWith(pendingLine)) step.priorReceipt = `${step.priorReceipt}\n${pendingLine}`.slice(0, 6_000);
  } else {
    step.externalOutcomeUnconfirmed = false;
    const line = ev.receipt ? `[${ev.toolName}] ${ev.receipt}` : `[${ev.toolName}] completed`;
    const lines = (step.priorReceipt ?? "").split("\n").filter(Boolean);
    if (lines.at(-1) === pendingLine) lines[lines.length - 1] = line;
    else if (!lines.includes(line)) lines.push(line);
    step.priorReceipt = lines.join("\n").slice(0, 6_000);
  }
  persist();
}

function preserveActionReceipt(step: StepState, assistantText: string, readOnlyRepair: boolean): void {
  const cleaned = sanitizeReceiptText(assistantText, 8_000);
  if (!cleaned || readOnlyRepair) return;
  if (!step.priorReceipt) { step.priorReceipt = cleaned; return; }
  if (!step.priorReceipt.includes(cleaned)) step.priorReceipt = `${step.priorReceipt}\n[assistant] ${cleaned}`.slice(0, 8_000);
}

async function invokeWorkerTurn(
  run: RunState, runtime: SchedulerRuntime, effectiveSettings: RailsSettings, step: StepState, workDir: string,
  upstreamSummaries: readonly UpstreamDeliverable[],
  repairFeedback: string | undefined, readOnlyRepair: boolean, escalateModel: boolean, signal: AbortSignal,
  persist: () => void, lane?: AgentLaneCallbacks,
): Promise<ExecuteStepTurnResult> {
  const onExternalSideEffect = step.retryable === true ? undefined : (ev: ExternalSideEffectEvent) => recordExternalSideEffect(step, ev, persist);
  if (runtime.executeTurn) {
    return runtime.executeTurn({
      step, workDir, repoRoot: run.cwd, launchCwd: run.launchCwd, upstreamSummaries,
      runGoal: run.goal, runContext: run.context, repairFeedback, ...(readOnlyRepair ? { readOnlyRepair: true } : {}),
      escalateModel, signal, onActivity: lane?.setActivity, onMessage: lane?.appendMessage, onExternalSideEffect,
    });
  }
  return executeStepTurn({
    pi: runtime.pi, hostCtx: runtime.hostCtx, settings: effectiveSettings, step, workDir,
    repoRoot: run.cwd, launchCwd: run.launchCwd, isProjectTrusted: runtime.isProjectTrusted,
    upstreamSummaries, runGoal: run.goal, runContext: run.context, repairFeedback, readOnlyRepair,
    escalateModel, signal, onActivity: lane?.setActivity, onMessage: lane?.appendMessage, onExternalSideEffect,
  });
}

function toUpstreamDeliverable(s: StepState, indirect: boolean): UpstreamDeliverable {
  return {
    id: s.id, title: indirect ? `${s.title} (ancestor)` : s.title, summary: s.summary ?? "",
    ...(s.reportPath ? { reportPath: s.reportPath } : {}),
    ...(s.reportToc?.length ? { reportToc: s.reportToc } : {}),
    ...(s.artifacts ? { artifacts: s.artifacts } : {}),
    ...(s.reviewResult?.unverified?.length ? { unverified: s.reviewResult.unverified } : {}),
    ...(s.decisionHistory?.length ? { decisionHistory: s.decisionHistory } : {}),
  };
}

function collectUpstreamDeliverables(run: RunState, step: StepState): UpstreamDeliverable[] {
  const byId = new Map(run.steps.map((s) => [s.id, s]));
  const directIds = step.join === "first_pass" && step.winnerStepId ? [step.winnerStepId] : step.dependsOn;
  const directSet = new Set(directIds);
  const direct = directIds
    .map((id) => byId.get(id))
    .filter((s): s is StepState => Boolean(s && s.status === "passed" && !s.supersededByFirstPass && s.summary))
    .map((s) => toUpstreamDeliverable(s, false));
  const distMap = collectEffectiveAncestorIds(directIds, byId);
  const eligible = run.steps
    .filter((s) => distMap.has(s.id) && !directSet.has(s.id) && s.id !== step.id && s.status === "passed" && !s.supersededByFirstPass && Boolean(s.summary))
    .sort((a, b) => (distMap.get(a.id)! - distMap.get(b.id)!) || a.id.localeCompare(b.id));
  const selectedIds = new Set<string>();
  let plainCount = 0;
  for (const s of eligible) {
    const carriesCritical = Boolean(s.reviewResult?.unverified?.length || s.decisionHistory?.length || s.reportPath);
    if (carriesCritical || plainCount < 4) {
      selectedIds.add(s.id);
      if (!carriesCritical) plainCount += 1;
    }
  }
  const indirect = eligible.filter((s) => selectedIds.has(s.id)).reverse().map((s) => toUpstreamDeliverable(s, true));
  return [...indirect, ...direct];
}

function settleNonDoneTurn(
  run: RunState, step: StepState, turn: ExecuteStepTurnResult, signal: AbortSignal, persist: () => void,
): boolean {
  if (isStepAbortedOrStopped(step, signal) || turn.outcome === "aborted") {
    if (step.status !== "skipped" && step.status !== "paused" && step.status !== "failed") {
      step.status = "cancelled"; step.finishedAt = Date.now();
    }
    persist(); return true;
  }
  if (turn.outcome === "needs_decision" && turn.decision) {
    step.status = "waiting_decision"; step.decision = turn.decision;
    step.summary = offloadStepSummary(run, step, turn.assistantText || turn.decision.question).summary;
    persist(); return true;
  }
  if (turn.outcome !== "done") {
    step.status = "failed"; step.error = turn.error ?? `Step ended with ${turn.outcome}`; step.finishedAt = Date.now();
    persist(); return true;
  }
  return false;
}

function settleGateOutcome(
  run: RunState, step: StepState, gate: StepGateOutcome, assistantText: string,
  attempt: number, maxAttempts: number, signal: AbortSignal, persist: () => void,
): boolean {
  if (gate.aborted || isStepAbortedOrStopped(step, signal)) {
    if (step.status !== "skipped" && step.status !== "paused") { step.status = "cancelled"; step.finishedAt = Date.now(); }
    persist(); return true;
  }
  if (gate.budgetPaused) { run.budgetPaused = true; step.status = "paused"; step.pausedByBudget = true; persist(); return true; }
  if (gate.needsDecision) {
    step.status = "waiting_decision"; step.decision = gate.needsDecision;
    step.summary = offloadStepSummary(run, step, assistantText || gate.needsDecision.question).summary;
    persist(); return true;
  }
  if (gate.passed) {
    const off = offloadStepSummary(run, step, assistantText || `${step.title} 已完成（改动 ${step.changedFiles.length} 个文件）。`);
    step.summary = off.summary;
    if (off.offloadError) { step.status = "failed"; step.error = `完整报告持久化失败，拒绝按截断摘要交付：${off.offloadError}`; }
    else { step.status = "passed"; step.priorReceipt = undefined; step.externalOutcomeUnconfirmed = undefined; }
    step.finishedAt = Date.now(); persist(); return true;
  }
  if (gate.fatal || attempt >= maxAttempts) {
    step.status = "failed"; step.error = gate.feedback; step.finishedAt = Date.now();
    persist(); return true;
  }
  return false;
}

export async function runStepPipeline(input: {
  run: RunState; runtime: SchedulerRuntime; step: StepState; workDir: string;
  signal: AbortSignal; lane?: AgentLaneCallbacks; persist: () => void;
}): Promise<void> {
  const { run, runtime, step, workDir, signal, lane, persist } = input;
  const effectiveSettings: RailsSettings = { ...runtime.settings, rigor: run.rigor };
  const policy = getRigorPolicy(run.rigor);
  const hasGate = step.mode === "write" || Boolean(step.verify?.length)
    || shouldTriggerBlindReview({ settings: effectiveSettings, step, changedFiles: [], workDir });
  const maxAttempts = hasGate ? policy.maxRepairRounds + 1 : 1;
  const upstreamSummaries = collectUpstreamDeliverables(run, step);
  if (step.mode === "write" && step.baselineIgnoredFiles === undefined) {
    step.baselineIgnoredFiles = listWorkspaceIgnoredFiles(run, workDir);
  }
  const baselineIgnored = new Set<string>(step.baselineIgnoredFiles ?? []);
  let repairFeedback: string | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (attempt > 1 && isBudgetExceeded(run)) {
      run.budgetPaused = true; step.status = "paused"; step.pausedByBudget = true; persist(); return;
    }
    step.attempt += 1;
    step.reportPath = undefined; step.reportToc = undefined; step.artifacts = undefined;
    step.reviewResult = undefined; step.verifyRuns = []; step.error = undefined;
    if (step.mode === "write") step.verifiedCommitSha = undefined;
    const preConflictFps = new Map<string, FileFingerprint>();
    if (step.mode === "write") {
      for (const rel of listWorkspaceUnmergedPaths(run, workDir)) preConflictFps.set(rel, captureWorkspaceFingerprint(workDir, rel));
    }
    const readOnlyRepair = step.mode === "action" && step.hadExternalSideEffect === true && step.retryable !== true;
    if (step.mode === "action") persist();
    const turn = await invokeWorkerTurn(
      run, runtime, effectiveSettings, step, workDir, upstreamSummaries, repairFeedback,
      readOnlyRepair, attempt > policy.escalateAfterFailures, signal, persist, lane,
    );
    step.spentUsd += turn.usage.costUsd;
    run.spentUsd += turn.usage.costUsd;
    if (turn.hadExternalSideEffect && step.retryable !== true) step.hadExternalSideEffect = true;
    if (step.mode === "action") { preserveActionReceipt(step, turn.assistantText, readOnlyRepair); persist(); }
    if (settleNonDoneTurn(run, step, turn, signal, persist)) return;

    const gate = step.mode === "write"
      ? await verifyAndReviewWriteStep(run, runtime, effectiveSettings, step, workDir, baselineIgnored, preConflictFps, turn.assistantText, upstreamSummaries, signal, lane)
      : await verifyAndReviewDeliverableStep(run, runtime, effectiveSettings, step, workDir, turn.assistantText, upstreamSummaries, readOnlyRepair, signal, lane);
    if (settleGateOutcome(run, step, gate, turn.assistantText, attempt, maxAttempts, signal, persist)) return;
    repairFeedback = gate.feedback;
    lane?.setActivity(`${step.title}: 自动修复第 ${attempt}/${policy.maxRepairRounds} 轮`);
    persist();
  }
}
