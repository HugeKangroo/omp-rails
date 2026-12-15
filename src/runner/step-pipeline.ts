import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { collectUpstreamWriteSteps, isStepRetryable } from "../core/dag-graph.ts";
import { collectUpstreamDeliverables, type UpstreamDeliverable } from "../core/deliverable.ts";
import { SAFE_RUN_ID_RE, safeLstat } from "../core/paths.ts";
import { getRigorPolicy } from "../core/settings.ts";
import type { PendingReviewState, RailsSettings, RunState, StepState } from "../core/types.ts";
import { captureWorkspaceFingerprint, type FileFingerprint } from "./fs-diff.ts";
import { offloadStepSummary, requiresReconciliation } from "./run-store.ts";
import { executeStepTurn, sanitizeReceiptText, type ExecuteStepTurnResult, type ExternalSideEffectEvent } from "./step-executor.ts";
import {
  isBudgetExceeded, isStepAbortedOrStopped, verifyAndReviewDeliverableStep, verifyAndReviewWriteStep,
  type AgentLaneCallbacks, type AgentLaneLauncher, type SchedulerRuntime, type StepGateOutcome,
} from "./step-verify.ts";
import {
  createStepWorkspace, listWorkspaceIgnoredFiles, listWorkspaceUnmergedPaths,
  mergeStepsIntoWorkDir, removeWorkspaceHandle, resolveRunTargetDir,
} from "./workspace-driver.ts";

export type { AgentLaneCallbacks, AgentLaneLauncher, SchedulerRuntime };
export function prepareStepWorkDir(
  run: RunState,
  step: StepState,
): { ok: boolean; workDir: string; error?: string; conflictFiles?: string[] } {
  if (!run.baseCommit || (!run.isGitRepo && !run.workspaceCacheDir)) {
    if (step.mode !== "write") return { ok: true, workDir: resolveRunTargetDir(run) };
    return { ok: false, workDir: run.cwd, error: "当前目录未初始化隔离写工作区，隔离写步骤已阻断（mode='read' 与 mode='action' 不受影响）。" };
  }
  const upstreamWrites = collectUpstreamWriteSteps(step, run.steps);
  if (step.mode !== "write" && !upstreamWrites.length) return { ok: true, workDir: resolveRunTargetDir(run) };
  if (step.worktreePath && existsSync(step.worktreePath) && step.baseCommit) return { ok: true, workDir: step.worktreePath };
  const allowConflicts = step.mode === "write" && step.allowConflictWorktree === true;
  if (allowConflicts && upstreamWrites.length > 2) {
    return { ok: false, workDir: run.cwd, error: "冲突解决步骤一次最多合并 2 个冲突上游分支，请分步合并。" };
  }
  const wt = createStepWorkspace(run, step.id, upstreamWrites[0]?.commitSha ?? run.baseCommit);
  let base = wt.baseCommit;
  if (upstreamWrites.length > 1) {
    const merged = mergeStepsIntoWorkDir(run, wt.worktreePath, upstreamWrites, allowConflicts);
    if (merged.ok) base = merged.headSha ?? base;
    else if (allowConflicts && merged.conflictFiles.length) step.conflictFiles = merged.conflictFiles;
    else {
      removeWorkspaceHandle(run, wt.worktreePath, wt.branchName);
      step.conflictSources = merged.conflictSources;
      return { ok: false, workDir: run.cwd, error: merged.error, conflictFiles: merged.conflictFiles };
    }
  }
  step.worktreePath = wt.worktreePath;
  step.branchName = wt.branchName;
  step.baseCommit = base;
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
    const ts = `${new Date().toISOString()} [attempt=${step.attempt}]`, line = `${ts} ${entry}\n`;
    const cap = (st?.size ?? 0) + Buffer.byteLength(line) >= MAX_RECEIPT_LOG_BYTES
      ? `${ts} [已截断：回执日志达到 ${MAX_RECEIPT_LOG_BYTES} 字节上限，后续条目已省略]\n`
      : "";
    appendFileSync(abs, `${line}${cap}`, "utf8");
    step.receiptPath = abs;
  } catch (err) { void err; }
}
const receiptKey = (tool: string, id: string) => `id:${encodeURIComponent(tool)}:${id}`;
function popInFlightCall(inFlight: string[], toolName: string, callId?: string): boolean {
  const index = callId ? inFlight.lastIndexOf(receiptKey(toolName, callId)) : inFlight.findIndex((key) => key.startsWith("anon:" + toolName + ":"));
  if (index < 0) return false;
  inFlight.splice(index, 1);
  return true;
}
function recordExternalSideEffect(run: RunState, step: StepState, ev: ExternalSideEffectEvent, persist: () => void): void {
  const ledger = step.actionLedger ??= { inFlight: [], failedCalls: [], succeededCalls: 0, seq: 0 };
  const { tools, summaries } = splitPriorReceipt(step.priorReceipt);
  const tag = ev.callId ? ` (${ev.callId})` : "";
  const pending = `[${ev.toolName}]${tag} started (outcome unconfirmed)`;
  if (ev.phase === "start") {
    if (!isStepRetryable(step) || step.mode === "write" || (!ev.readOnly && ev.effect !== "pending")) step.hadExternalSideEffect = true;
    ledger.inFlight.push(ev.callId ? receiptKey(ev.toolName, ev.callId) : `anon:${ev.toolName}:${++ledger.seq}`);
    tools.push(pending);
    appendStepReceiptLog(run, step, `START [${ev.toolName}]${tag}`);
  } else if (!popInFlightCall(ledger.inFlight, ev.toolName, ev.callId)) {
    ledger.unmatched = true;
    appendStepReceiptLog(run, step, `UNMATCHED [${ev.toolName}]${tag}`);
  } else {
    if (ev.effect === "possible") step.hadExternalSideEffect = true;
    if (ev.isError) {
      ledger.failedCalls.push(ev.callId ? ev.toolName + ":" + ev.callId : ev.toolName);
      ledger.failuresSafe = !step.hadExternalSideEffect;
    } else ledger.succeededCalls++;
    step.lastExternalFailed = !!ev.isError;
    const rec = sanitizeReceiptText(ev.receipt || (ev.isError ? "failed" : "completed"), 600);
    const full = ev.fullReceipt ? sanitizeReceiptText(ev.fullReceipt, 4_000) : rec;
    const line = `[${ev.toolName}] ${ev.isError ? "ERROR: " : ""}${rec}`;
    const idx = tools.indexOf(pending);
    if (idx >= 0) tools[idx] = line; else tools.push(line);
    appendStepReceiptLog(run, step, `${ev.isError ? "ERROR" : "OK"} [${ev.toolName}]${tag}: ${full || rec}`);
  }
  step.priorReceipt = joinStructuredReceipt(tools, summaries);
  step.externalOutcomeUnconfirmed = ledger.inFlight.length > 0 || !!ledger.unmatched;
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
  const onExternalSideEffect = step.mode !== "read" ? (ev: ExternalSideEffectEvent) => recordExternalSideEffect(run, step, ev, persist) : undefined;
  const shared = {
    step, workDir, repoRoot: run.cwd, launchCwd: run.launchCwd, upstreamSummaries,
    runGoal: run.goal, runContext: run.context, userBrief: run.userBrief, userBriefPath: run.userBriefPath, runAcceptance: run.acceptance, runVerify: run.verify,
    repairFeedback, ...(readOnlyRepair ? { readOnlyRepair: true } : {}), escalateModel, signal,
    onActivity: lane?.setActivity, onMessage: lane?.appendMessage, onExternalSideEffect,
  };
  return runtime.executeTurn
    ? runtime.executeTurn(shared)
    : executeStepTurn({ ...shared, pi: runtime.pi, hostCtx: runtime.hostCtx, settings: effectiveSettings, isProjectTrusted: runtime.isProjectTrusted, readOnlyRepair });
}
function workerInterruption(turn: ExecuteStepTurnResult): StepGateOutcome | undefined {
  if (turn.outcome === "done") return;
  if (turn.outcome === "needs_decision" && turn.decision) return { passed: false, feedback: "", needsDecision: turn.decision };
  return { passed: false, aborted: turn.outcome === "aborted", fatal: true, feedback: turn.error ?? `Step ended with ${turn.outcome}` };
}
function settleGateOutcome(
  run: RunState, step: StepState, gate: StepGateOutcome, assistantText: string,
  attempt: number, maxAttempts: number, signal: AbortSignal, persist: () => void, prevPending?: PendingReviewState,
): boolean {
  if (gate.aborted || isStepAbortedOrStopped(step, signal)) {
    if (step.status !== "skipped" && step.status !== "paused" && step.status !== "failed") { step.status = "cancelled"; step.finishedAt = Date.now(); }
    persist(); return true;
  }
  if (gate.budgetPaused) {
    run.budgetPaused = true; step.status = "paused"; step.pausedByBudget = true;
    step.pendingReview = {
      output: assistantText, commitSha: step.commitSha, baseCommit: step.baseCommit,
      verifiedConfigHash: gate.verifiedConfigHash ?? prevPending?.verifiedConfigHash,
      verifyRuns: gate.verifyRuns ?? prevPending?.verifyRuns,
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
  const maxAttempts = policy.maxRepairRounds + 1;
  const upstreamSummaries = collectUpstreamDeliverables(run, step);
  if (step.mode === "action" && upstreamSummaries.some((u) => u.unverified?.length)) {
    step.status = "failed";
    step.error = "依赖的上游结果仍有未核验项，已阻止执行外部操作。请先补齐证据。";
    step.finishedAt = Date.now();
    persist(); return;
  }
  if (step.mode === "write" && step.baselineIgnoredFiles === undefined) {
    step.baselineIgnoredFiles = listWorkspaceIgnoredFiles(run, workDir);
  }
  const baselineIgnored = new Set<string>(step.baselineIgnoredFiles ?? []);
  let repairFeedback: string | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (attempt > 1 && isBudgetExceeded(run)) { run.budgetPaused = true; step.status = "paused"; step.pausedByBudget = true; persist(); return; }
    let assistantText: string, gate: StepGateOutcome | undefined;
    const pending = attempt === 1 ? step.pendingReview : undefined;
    const readOnlyRepair = step.mode !== "read" && requiresReconciliation(step);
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
      if (turn.hadExternalSideEffect && !step.actionLedger) step.hadExternalSideEffect = true;
      if (step.mode === "action") { preserveActionReceipt(step, turn.assistantText, readOnlyRepair); persist(); }
      gate = workerInterruption(turn);
      assistantText = turn.assistantText;
    }
    if (!gate && isStepAbortedOrStopped(step, signal)) gate = { passed: false, aborted: true, feedback: "" };
    gate ??= step.mode === "write"
      ? await verifyAndReviewWriteStep(run, runtime, effectiveSettings, step, workDir, baselineIgnored, preConflictFps, assistantText, upstreamSummaries, signal, lane, pending)
      : await verifyAndReviewDeliverableStep(run, runtime, effectiveSettings, step, workDir, assistantText, upstreamSummaries, readOnlyRepair, signal, lane, pending);
    if (settleGateOutcome(run, step, gate, assistantText, attempt, maxAttempts, signal, persist, pending)) return;
    repairFeedback = gate.feedback; lane?.setActivity(`${step.title}: 自动修复第 ${attempt}/${policy.maxRepairRounds} 轮`); persist();
  }
}
