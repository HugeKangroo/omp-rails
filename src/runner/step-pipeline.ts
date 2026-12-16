import { appendFileSync, constants, copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { collectUpstreamWriteSteps, isStepRetryable } from "../core/dag-graph.ts";
import { collectUpstreamDeliverables } from "../core/deliverable.ts";
import { briefVersion, changesSince, planContext, upstreamEvidence } from "./step-evidence.ts";
import { hasSymlinkAncestor, isProtectedRepoRelPath, SAFE_RUN_ID_RE, safeLstat } from "../core/paths.ts";
import { blockingReceipt } from "../core/receipts.ts";
import { getRigorPolicy } from "../core/settings.ts";
import type { RailsSettings, RunState, StepState } from "../core/types.ts";
import { captureWorkspaceFingerprint, type FileFingerprint } from "./fs-diff.ts";
import { isBudgetExceeded, offloadStepSummary, requiresReconciliation } from "./run-store.ts";
import { executeStepTurn, sanitizeReceiptText, type ExecuteStepTurnResult, type ExternalSideEffectEvent } from "./step-executor.ts";
import {
  isStepAbortedOrStopped, verifyAndReviewDeliverableStep, verifyAndReviewWriteStep,
  type AgentLaneCallbacks, type AgentLaneLauncher, type SchedulerRuntime, type StepGateOutcome,
} from "./step-verify.ts";
import * as workspace from "./workspace-driver.ts";

export type { AgentLaneCallbacks, AgentLaneLauncher, SchedulerRuntime };
function assertActionPrerequisites(run: RunState, step: StepState): void {
  step.blockedByReceipt = blockingReceipt(run.steps, step)?.id;
  if (step.blockedByReceipt) throw new Error(`外部操作未启动。请先核对上游 ${step.blockedByReceipt} 的外部回执，勿重复提交。`);
  const source = collectUpstreamDeliverables(run, step).find(item => item.unverified?.length);
  if (source) throw new Error(`外部操作未启动。上游 ${source.id} 仍有未核验项。可用 read 只读补查，或用 check 在隔离副本运行本地核验。补查不会自动放行外部操作。`);
}
export function prepareStepWorkDir(
  run: RunState,
  step: StepState,
): { ok: boolean; workDir: string; error?: string; conflictFiles?: string[] } {
  if (step.mode === "action") assertActionPrerequisites(run, step);
  const upstreamWrites = collectUpstreamWriteSteps(step, run.steps);
  if (step.mode === "read" && !upstreamWrites.length) return { ok: true, workDir: workspace.resolveRunTargetDir(run) };
  workspace.ensureRunWorkspaceBaseline(run);
  if (!run.baseCommit) throw new Error("无法准备执行副本，请指定可隔离的项目目录。");
  if (step.worktreePath && existsSync(step.worktreePath) && step.baseCommit) {
    const workDir = step.worktreePath, source = workspace.resolveRunTargetDir(run);
    if ((step.mode === "action" || step.mode === "check") && !upstreamWrites.length && step.pendingReview) {
      for (const { path: file } of step.basis?.files ?? []) {
        if (isProtectedRepoRelPath(file) || [source, workDir].some(dir => hasSymlinkAncestor(dir, file) || !safeLstat(path.join(dir, file))?.isFile())) {
          throw new Error(`续审前无法核对原始材料 ${file}，请检查文件类型或位置。`);
        }
        copyFileSync(path.join(source, file), path.join(workDir, file), constants.COPYFILE_FICLONE);
      }
    }
    return { ok: true, workDir };
  }
  const allowConflicts = step.mode === "write" && step.allowConflictWorktree === true;
  if (allowConflicts && upstreamWrites.length > 2) {
    return { ok: false, workDir: run.cwd, error: "冲突解决步骤一次最多合并 2 个冲突上游分支，请分步合并。" };
  }
  const wt = workspace.createStepWorkspace(run, step.id, upstreamWrites[0]?.commitSha ?? run.baseCommit);
  let base = wt.baseCommit;
  if (upstreamWrites.length > 1) {
    const merged = workspace.mergeStepsIntoWorkDir(run, wt.worktreePath, upstreamWrites, allowConflicts);
    if (merged.ok) base = merged.headSha ?? base;
    else if (allowConflicts && merged.conflictFiles.length) step.conflictFiles = merged.conflictFiles;
    else {
      workspace.removeWorkspaceHandle(run, wt.worktreePath, wt.branchName);
      step.conflictSources = merged.conflictSources;
      return { ok: false, workDir: run.cwd, error: merged.error, conflictFiles: merged.conflictFiles };
    }
  }
  step.worktreePath = wt.worktreePath;
  step.branchName = wt.branchName;
  step.baseCommit = base;
  return { ok: true, workDir: wt.worktreePath };
}
function splitPriorReceipt(raw: string | undefined) {
  const lines = (raw ?? "").split("\n").filter(Boolean);
  const isSummary = (line: string) => line.startsWith("[assistant-summary] ");
  return { tools: lines.filter(line => !isSummary(line)), summaries: lines.filter(isSummary) };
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
    ledger.inFlight.push(ev.callId ? receiptKey(ev.toolName, ev.callId) : `anon:${ev.toolName}:${++ledger.seq}`);
    tools.push(pending);
    appendStepReceiptLog(run, step, `START [${ev.toolName}]${tag}`);
  } else if (!popInFlightCall(ledger.inFlight, ev.toolName, ev.callId)) {
    if (ev.phase === "result") {
      ledger.unmatched = true;
      appendStepReceiptLog(run, step, `UNMATCHED [${ev.toolName}]${tag}`);
    }
  } else if (ev.phase === "unexecuted") {
    const idx = tools.lastIndexOf(pending);
    if (idx >= 0) tools.splice(idx, 1);
    appendStepReceiptLog(run, step, `UNEXECUTED [${ev.toolName}]${tag}`);
  } else {
    if (!isStepRetryable(step) || step.mode === "write") step.hadExternalSideEffect = true;
    if (ev.isError) {
      ledger.failedCalls.push(ev.callId ? ev.toolName + ":" + ev.callId : ev.toolName);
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
  readOnlyRepair: boolean,
  escalateModel: boolean, signal: AbortSignal, persist: () => void, lane?: AgentLaneCallbacks,
): Promise<ExecuteStepTurnResult> {
  const onExternalSideEffect = step.mode === "action" || step.mode === "write"
    ? (ev: ExternalSideEffectEvent) => recordExternalSideEffect(run, step, ev, persist)
    : undefined;
  const changes = changesSince(run, step, workDir);
  if (!readOnlyRepair || !step.basis) step.basis = { brief: briefVersion(run), files: [] };
  const shared = {
    step, workDir, repoRoot: run.cwd, launchCwd: run.launchCwd, upstreamSummaries: upstreamEvidence(run, step, workDir), changes,
    ...planContext(run),
    repairFeedback: step.repair?.feedback, ...(readOnlyRepair ? { readOnlyRepair } : {}), escalateModel, signal,
    onActivity: lane?.setActivity, onMessage: lane?.appendMessage, onExternalSideEffect,
  };
  return runtime.executeTurn
    ? runtime.executeTurn(shared)
    : executeStepTurn({ ...shared, pi: runtime.pi, hostCtx: runtime.hostCtx, settings: effectiveSettings, isProjectTrusted: runtime.isProjectTrusted, persist });
}
function workerInterruption(turn: ExecuteStepTurnResult): StepGateOutcome | undefined {
  if (turn.outcome === "done") return;
  if (turn.outcome === "needs_decision" && turn.decision) return { passed: false, feedback: "", needsDecision: turn.decision };
  return { passed: false, aborted: turn.outcome === "aborted", fatal: true, feedback: turn.error ?? `Step ended with ${turn.outcome}` };
}
function settleGateOutcome(
  run: RunState, step: StepState, gate: StepGateOutcome, assistantText: string,
  attempt: number, maxAttempts: number, signal: AbortSignal,
): boolean {
  if (gate.aborted || isStepAbortedOrStopped(step, signal)) {
    if (step.status !== "skipped" && step.status !== "paused" && step.status !== "failed") { step.status = "cancelled"; step.finishedAt = Date.now(); }
    return true;
  }
  step.pendingReview = gate.pendingReview;
  if (gate.pendingReview) {
    run.budgetPaused = true; step.status = "paused"; step.pausedByBudget = true;
  } else if (gate.needsDecision) {
    step.status = "waiting_decision"; step.decision = gate.needsDecision;
    step.summary = offloadStepSummary(run, step, assistantText || gate.needsDecision.question).summary;
  } else if (gate.passed) {
    step.repair = undefined;
    const off = offloadStepSummary(run, step, assistantText || `${step.title} 已完成（改动 ${step.changedFiles.length} 个文件）。`);
    step.summary = off.summary;
    if (off.offloadError) { step.status = "failed"; step.error = `完整报告持久化失败，拒绝按截断摘要交付：${off.offloadError}`; }
    else { step.status = "passed"; step.priorReceipt = undefined; step.actionLedger = undefined; step.externalOutcomeUnconfirmed = undefined; step.lastExternalFailed = undefined; }
    step.finishedAt = Date.now();
  } else if (gate.fatal || attempt >= maxAttempts) {
    if (!gate.fatal) step.repair = undefined;
    step.status = "failed"; step.error = gate.feedback; step.finishedAt = Date.now();
  } else {
    const draft = step.mode === "read" || step.mode === "check" ? offloadStepSummary(run, step, assistantText).summary : undefined;
    step.repair = { feedback: gate.feedback, round: attempt, draft };
    return false;
  }
  return true;
}

export async function runStepPipeline(input: {
  run: RunState; runtime: SchedulerRuntime; step: StepState; workDir: string;
  signal: AbortSignal; lane?: AgentLaneCallbacks; persist: () => void;
}): Promise<void> {
  const { run, runtime, step, workDir, signal, lane, persist } = input;
  const effectiveSettings: RailsSettings = { ...runtime.settings, rigor: run.rigor };
  const policy = getRigorPolicy(run.rigor);
  const maxAttempts = policy.maxRepairRounds + 1;
  if (step.mode === "write" && step.baselineIgnoredFiles === undefined) {
    step.baselineIgnoredFiles = workspace.listWorkspaceIgnoredFiles(run, workDir);
    step.omittedFiles ??= [];
  }
  const baselineIgnored = new Set<string>(step.baselineIgnoredFiles ?? []);
  for (let attempt = (step.repair?.round ?? 0) + 1; attempt <= maxAttempts; attempt += 1) {
    if (attempt > 1 && isBudgetExceeded(run)) { run.budgetPaused = true; step.status = "paused"; step.pausedByBudget = true; persist(); return; }
    let assistantText: string, gate: StepGateOutcome | undefined;
    const pending = step.pendingReview;
    const readOnlyRepair = (step.mode === "action" || step.mode === "write") && requiresReconciliation(step);
    const preConflictFps = new Map<string, FileFingerprint>();
    if (pending) {
      assistantText = pending.output; step.reviewResult = undefined; step.error = undefined;
    } else {
      step.attempt += 1;
      step.reportPath = undefined; step.reportToc = undefined; step.artifacts = undefined; step.reviewResult = undefined; step.verifyRuns = []; step.error = undefined;
      if (step.mode === "write") {
        step.verifiedCommitSha = undefined;
        for (const rel of workspace.listWorkspaceUnmergedPaths(run, workDir)) preConflictFps.set(rel, captureWorkspaceFingerprint(workDir, rel));
      }
      if (step.mode === "action") persist();
      const turn = await invokeWorkerTurn(
        run, runtime, effectiveSettings, step, workDir,
        readOnlyRepair, attempt > policy.escalateAfterFailures, signal, persist, lane,
      );
      step.spentUsd += turn.usage.costUsd; run.spentUsd += turn.usage.costUsd;
      if (turn.hadExternalSideEffect && !step.actionLedger) step.hadExternalSideEffect = true;
      if (step.mode === "action") { preserveActionReceipt(step, turn.assistantText, readOnlyRepair); persist(); }
      gate = workerInterruption(turn);
      assistantText = turn.assistantText;
    }
    if (!gate && isStepAbortedOrStopped(step, signal)) gate = { passed: false, aborted: true, feedback: "" };
    const review = { ...input, effectiveSettings, workerOutput: assistantText, pending };
    gate ??= step.mode === "write"
      ? await verifyAndReviewWriteStep(review, baselineIgnored, preConflictFps, persist)
      : await verifyAndReviewDeliverableStep(review, readOnlyRepair);
    const settled = settleGateOutcome(run, step, gate, assistantText, attempt, maxAttempts, signal);
    persist();
    if (settled) return;
    lane?.setActivity(`${step.title}: 自动修复第 ${attempt}/${policy.maxRepairRounds} 轮`);
  }
}
