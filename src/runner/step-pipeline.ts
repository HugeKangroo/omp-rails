import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { collectEffectiveAncestorIds, collectUpstreamWriteSteps } from "../core/dag-graph.ts";
import type { UpstreamDeliverable } from "../core/deliverable.ts";
import { SAFE_RUN_ID_RE, safeLstat } from "../core/paths.ts";
import { getRigorPolicy } from "../core/settings.ts";
import type { PendingReviewState, RailsSettings, RunState, StepState } from "../core/types.ts";
import { shouldTriggerBlindReview } from "./blind-review.ts";
import { captureWorkspaceFingerprint, type FileFingerprint } from "./fs-diff.ts";
import { offloadStepSummary } from "./run-store.ts";
import { executeStepTurn, sanitizeReceiptText, type ExecuteStepTurnResult, type ExternalSideEffectEvent } from "./step-executor.ts";
import {
  getStepReviewTopology, isBudgetExceeded, isStepAbortedOrStopped, verifyAndReviewDeliverableStep, verifyAndReviewWriteStep,
  type AgentLaneCallbacks, type AgentLaneLauncher, type SchedulerRuntime, type StepGateOutcome,
} from "./step-verify.ts";
import {
  createStepWorkspace, listWorkspaceIgnoredFiles, listWorkspaceUnmergedPaths,
  mergeStepsIntoWorkDir, removeWorkspaceHandle, resolveRunTargetDir,
} from "./workspace-driver.ts";

export type { AgentLaneCallbacks, AgentLaneLauncher, SchedulerRuntime };
function prepareNonWriteWorkDir(run: RunState, step: StepState): { ok: boolean; workDir: string; error?: string; conflictFiles?: string[] } {
  const up = collectUpstreamWriteSteps(step, run.steps);
  if (up.length === 0) return { ok: true, workDir: resolveRunTargetDir(run) };
  if (up.length === 1 && step.mode === "read" && up[0]?.worktreePath && existsSync(up[0].worktreePath)) return { ok: true, workDir: up[0].worktreePath };
  if (step.worktreePath && existsSync(step.worktreePath)) return { ok: true, workDir: step.worktreePath };
  const wt = createStepWorkspace(run, step.id, up[0]!.commitSha!);
  if (up.length > 1) {
    const merged = mergeStepsIntoWorkDir(run, wt.worktreePath, up, false);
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
    const merged = mergeStepsIntoWorkDir(run, wt.worktreePath, upstreamWrites, step.allowConflictWorktree === true);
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
function splitPriorReceipt(raw: string | undefined): { tools: string[]; summaries: string[] } {
  const tools: string[] = [], summaries: string[] = [];
  for (const line of (raw ?? "").split("\n").filter(Boolean)) {
    if (line.startsWith("[assistant-summary] ")) summaries.push(line);
    else tools.push(line);
  }
  return { tools, summaries };
}
function joinStructuredReceipt(tools: string[], summaries: string[]): string {
  while (tools.length > 1 && tools.join("\n").length > 4_400) tools.shift();
  while (summaries.length > 1 && summaries.join("\n").length > 1_200) summaries.shift();
  const sTrim = summaries.map((l) => (l.length > 1_200 ? `${l.slice(0, 1_200)}…` : l));
  return [...tools, ...sTrim].join("\n").slice(0, 5_800);
}
const MAX_RECEIPT_LOG_BYTES = 256 * 1024;
function appendStepReceiptLog(run: RunState, step: StepState, entry: string): void {
  if (!SAFE_RUN_ID_RE.test(run.runId)) return;
  const abs = path.join(run.cwd, ".omp-rails", "reports", run.runId, `${step.id.replace(/[^a-zA-Z0-9_-]/g, "_")}.receipt.log`);
  try {
    const st = safeLstat(abs);
    if (st && st.size >= MAX_RECEIPT_LOG_BYTES) return;
    mkdirSync(path.dirname(abs), { recursive: true });
    appendFileSync(abs, `${new Date().toISOString()} [attempt=${step.attempt}] ${entry}\n`, "utf8");
    step.receiptPath = abs;
  } catch (err) { void err; }
}
function popInFlightCall(inFlight: string[], toolName: string, callId?: string): void {
  if (callId) {
    const exact = inFlight.lastIndexOf(`id:${callId}`);
    if (exact >= 0) inFlight.splice(exact, 1);
    return;
  }
  const pfx = `anon:${toolName}:`;
  for (let i = inFlight.length - 1; i >= 0; i -= 1) {
    if (inFlight[i]!.startsWith(pfx)) { inFlight.splice(i, 1); return; }
  }
}
function recordExternalSideEffect(run: RunState, step: StepState, ev: ExternalSideEffectEvent, persist: () => void): void {
  const nonRetryable = step.retryable !== true;
  if (nonRetryable) step.hadExternalSideEffect = true;
  const ledger = step.actionLedger ?? { inFlight: [], failedCalls: [], succeededCalls: 0, seq: 0 };
  step.actionLedger = ledger;
  const pendingLine = `[${ev.toolName}] started (outcome unconfirmed)`, { tools, summaries } = splitPriorReceipt(step.priorReceipt);
  const tagId = ev.callId ? ` (${ev.callId})` : "";
  if (ev.phase === "start") {
    ledger.inFlight.push(ev.callId ? `id:${ev.callId}` : `anon:${ev.toolName}:${++ledger.seq}`);
    tools.push(pendingLine);
    appendStepReceiptLog(run, step, `START [${ev.toolName}]${tagId}`);
  } else {
    popInFlightCall(ledger.inFlight, ev.toolName, ev.callId);
    if (ev.isError) { ledger.failedCalls.push(ev.callId ? `${ev.toolName}:${ev.callId}` : ev.toolName); step.lastExternalFailed = true; }
    else { ledger.succeededCalls += 1; if (!nonRetryable) step.lastExternalFailed = false; }
    const line = ev.isError ? `[${ev.toolName}] ERROR: ${ev.receipt ?? "failed"}` : (ev.receipt ? `[${ev.toolName}] ${ev.receipt}` : `[${ev.toolName}] completed`);
    const idx = tools.lastIndexOf(pendingLine);
    if (idx >= 0) tools[idx] = line; else if (!tools.includes(line)) tools.push(line);
    appendStepReceiptLog(run, step, `${ev.isError ? "ERROR" : "OK"} [${ev.toolName}]${tagId}: ${ev.fullReceipt ?? ev.receipt ?? (ev.isError ? "failed" : "completed")}`);
  }
  step.priorReceipt = joinStructuredReceipt(tools, summaries);
  if (nonRetryable) step.externalOutcomeUnconfirmed = ledger.inFlight.length > 0;
  persist();
}
function preserveActionReceipt(step: StepState, assistantText: string, readOnlyRepair: boolean): void {
  const cleaned = sanitizeReceiptText(assistantText, 1_150);
  if (!cleaned || readOnlyRepair) return;
  const { tools, summaries } = splitPriorReceipt(step.priorReceipt);
  const line = `[assistant-summary] ${cleaned}`;
  if (!summaries.includes(line)) summaries.push(line);
  step.priorReceipt = joinStructuredReceipt(tools, summaries);
}
async function invokeWorkerTurn(
  run: RunState, runtime: SchedulerRuntime, effectiveSettings: RailsSettings, step: StepState, workDir: string,
  upstreamSummaries: readonly UpstreamDeliverable[], repairFeedback: string | undefined, readOnlyRepair: boolean,
  escalateModel: boolean, signal: AbortSignal, persist: () => void, lane?: AgentLaneCallbacks,
): Promise<ExecuteStepTurnResult> {
  const onExternalSideEffect = step.mode === "action" ? (ev: ExternalSideEffectEvent) => recordExternalSideEffect(run, step, ev, persist) : undefined;
  const shared = {
    step, workDir, repoRoot: run.cwd, launchCwd: run.launchCwd, upstreamSummaries,
    runGoal: run.goal, runContext: run.context, runAcceptance: run.acceptance, runVerify: run.verify,
    repairFeedback, ...(readOnlyRepair ? { readOnlyRepair: true } : {}), escalateModel, signal,
    onActivity: lane?.setActivity, onMessage: lane?.appendMessage, onExternalSideEffect,
  };
  return runtime.executeTurn
    ? runtime.executeTurn(shared)
    : executeStepTurn({ ...shared, pi: runtime.pi, hostCtx: runtime.hostCtx, settings: effectiveSettings, isProjectTrusted: runtime.isProjectTrusted, readOnlyRepair });
}
const toUpstreamDeliverable = (s: StepState, indirect: boolean): UpstreamDeliverable => ({
  id: s.id, title: indirect ? `${s.title} (ancestor)` : s.title, summary: s.summary ?? "",
  ...(s.reportPath ? { reportPath: s.reportPath } : {}), ...(s.reportToc?.length ? { reportToc: s.reportToc } : {}),
  ...(s.artifacts ? { artifacts: s.artifacts } : {}), ...(s.reviewResult?.unverified?.length ? { unverified: s.reviewResult.unverified } : {}),
  ...(s.decisionHistory?.length ? { decisionHistory: s.decisionHistory } : {}),
});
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
    if (carriesCritical || plainCount < 4) { selectedIds.add(s.id); if (!carriesCritical) plainCount += 1; }
  }
  return [...eligible.filter((s) => selectedIds.has(s.id)).reverse().map((s) => toUpstreamDeliverable(s, true)), ...direct];
}
function settleNonDoneTurn(
  run: RunState, step: StepState, turn: ExecuteStepTurnResult, signal: AbortSignal, persist: () => void,
): boolean {
  if (isStepAbortedOrStopped(step, signal) || turn.outcome === "aborted") {
    if (step.status !== "skipped" && step.status !== "paused" && step.status !== "failed") { step.status = "cancelled"; step.finishedAt = Date.now(); }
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
  attempt: number, maxAttempts: number, signal: AbortSignal, persist: () => void, prevPending?: PendingReviewState,
): boolean {
  if (gate.aborted || isStepAbortedOrStopped(step, signal)) {
    if (step.status !== "skipped" && step.status !== "paused") { step.status = "cancelled"; step.finishedAt = Date.now(); }
    persist(); return true;
  }
  if (gate.budgetPaused) {
    run.budgetPaused = true; step.status = "paused"; step.pausedByBudget = true;
    const vHash = gate.verifiedConfigHash ?? prevPending?.verifiedConfigHash;
    const vRuns = gate.verifyRuns ?? prevPending?.verifyRuns;
    step.pendingReview = {
      output: assistantText,
      ...(step.commitSha ? { commitSha: step.commitSha } : {}),
      ...(step.baseCommit ? { baseCommit: step.baseCommit } : {}),
      ...(vHash ? { verifiedConfigHash: vHash } : {}),
      ...(vRuns?.length ? { verifyRuns: vRuns } : {}),
      retriesUsed: (prevPending?.retriesUsed ?? 0) + (gate.reviewAttemptsUsed ?? 0),
      ...(gate.verifiedBeforeReview || prevPending?.verified ? { verified: true } : {}),
    };
    persist(); return true;
  }
  step.pendingReview = undefined;
  if (gate.needsDecision) {
    step.status = "waiting_decision"; step.decision = gate.needsDecision;
    step.summary = offloadStepSummary(run, step, assistantText || gate.needsDecision.question).summary;
    persist(); return true;
  }
  if (gate.passed) {
    const off = offloadStepSummary(run, step, assistantText || `${step.title} 已完成（改动 ${step.changedFiles.length} 个文件）。`);
    step.summary = off.summary;
    if (off.offloadError) { step.status = "failed"; step.error = `完整报告持久化失败，拒绝按截断摘要交付：${off.offloadError}`; }
    else { step.status = "passed"; step.priorReceipt = undefined; step.actionLedger = undefined; step.externalOutcomeUnconfirmed = undefined; step.lastExternalFailed = undefined; }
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
  const { isTerminalStep, deferToIntegratedReview } = getStepReviewTopology(run, step);
  const hasGate = step.mode === "write" || Boolean(step.verify?.length)
    || shouldTriggerBlindReview({ settings: effectiveSettings, step, changedFiles: [], workDir, isTerminalStep, deferToIntegratedReview });
  const maxAttempts = hasGate ? policy.maxRepairRounds + 1 : 1;
  const upstreamSummaries = collectUpstreamDeliverables(run, step);
  if (step.mode === "write" && step.baselineIgnoredFiles === undefined) {
    step.baselineIgnoredFiles = listWorkspaceIgnoredFiles(run, workDir);
  }
  const baselineIgnored = new Set<string>(step.baselineIgnoredFiles ?? []);
  let repairFeedback: string | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (attempt > 1 && isBudgetExceeded(run)) { run.budgetPaused = true; step.status = "paused"; step.pausedByBudget = true; persist(); return; }
    let assistantText: string;
    const pending = attempt === 1 ? step.pendingReview : undefined;
    const readOnlyRepair = step.mode === "action" && step.hadExternalSideEffect === true && step.retryable !== true;
    const preConflictFps = new Map<string, FileFingerprint>();
    if (pending) {
      assistantText = pending.output; step.pendingReview = undefined; step.reviewResult = undefined; step.error = undefined;
    } else {
      step.attempt += 1;
      step.reportPath = undefined; step.reportToc = undefined; step.artifacts = undefined; step.reviewResult = undefined; step.verifyRuns = []; step.error = undefined;
      if (step.mode === "write") {
        step.verifiedCommitSha = undefined;
        for (const rel of listWorkspaceUnmergedPaths(run, workDir)) preConflictFps.set(rel, captureWorkspaceFingerprint(workDir, rel));
      }
      if (step.mode === "action") persist();
      const turn = await invokeWorkerTurn(
        run, runtime, effectiveSettings, step, workDir, upstreamSummaries, repairFeedback,
        readOnlyRepair, attempt > policy.escalateAfterFailures, signal, persist, lane,
      );
      step.spentUsd += turn.usage.costUsd; run.spentUsd += turn.usage.costUsd;
      if (turn.hadExternalSideEffect && step.retryable !== true) step.hadExternalSideEffect = true;
      if (step.mode === "action") { preserveActionReceipt(step, turn.assistantText, readOnlyRepair); persist(); }
      if (settleNonDoneTurn(run, step, turn, signal, persist)) return;
      assistantText = turn.assistantText;
    }
    const gate = step.mode === "write"
      ? await verifyAndReviewWriteStep(run, runtime, effectiveSettings, step, workDir, baselineIgnored, preConflictFps, assistantText, upstreamSummaries, signal, lane, pending)
      : await verifyAndReviewDeliverableStep(run, runtime, effectiveSettings, step, workDir, assistantText, upstreamSummaries, readOnlyRepair, signal, lane, pending);
    if (settleGateOutcome(run, step, gate, assistantText, attempt, maxAttempts, signal, persist, pending)) return;
    repairFeedback = gate.feedback; lane?.setActivity(`${step.title}: 自动修复第 ${attempt}/${policy.maxRepairRounds} 轮`); persist();
  }
}
