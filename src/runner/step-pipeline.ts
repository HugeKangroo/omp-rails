import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { collectUpstreamWriteSteps, stepNeedsIsolation } from "../core/dag-graph.ts";
import { agentRequestsIsolation } from "../core/flow-loader.ts";
import { collectUpstreamDeliverables } from "../core/deliverable.ts";
import { resolveEffectiveImmutablePaths } from "../core/doc-governance.ts";
import { SAFE_RUN_ID_RE, safeLstat, shortHash, toLocalRailUri } from "../core/paths.ts";
import { blockingReceipt, isOneShotIrreversible, requiresReconciliation } from "../core/receipts.ts";
import { CONVERGENCE_GRACE_ROUNDS, describeRepairStopReason, evaluateRepairProgress,
  extractFeedbackIssues, recordRepairRound, type RepairProgressDecision } from "../core/repair-policy.ts";
import { computeInnerSubagentQuota, resolveHostPoolBudget } from "../core/resource-pool.ts";
import { getRigorPolicy, isModelInfraError } from "../core/settings.ts";
import { redactReceiptText, sanitizeReceiptText } from "../core/tool-observation.ts";
import type { RailsSettings, RigorPolicy, RunState, StepState } from "../core/types.ts";
import { applyReplanExpansionIfNeeded, commitReplanAdditions } from "./agent-method.ts";
import { captureWorkspaceFingerprint, type FileFingerprint } from "./fs-diff.ts";
import { briefVersion, changesSince, ensureRunLocalRoot, offloadStepSummary, planContext, removeStepRepairDraft, safeReportStem, saveStepRepairDraft, upstreamEvidence } from "./reports.ts";
import { disposeSessionSlot, getActiveInnerSubagentCount, type StepSessionSlot } from "./child-scope.ts";
import { executeStepTurn } from "./step-executor.ts";
import { buildDeltaRevisionPrompt, pickModelSpec, type ExecuteStepTurnResult, type ExternalSideEffectEvent, type SteerHandler } from "./step-prompt.ts";
import { isStepAbortedOrStopped, recordStepSteerBrief, verifyAndReviewDeliverableStep, verifyAndReviewWriteStep,
  type AgentLaneCallbacks, type SchedulerRuntime, type StepGateOutcome, type StepSteerChannel } from "./step-verify.ts";
import * as workspace from "./workspace-driver.ts";
function assertActionPrerequisites(run: RunState, step: StepState): void {
  step.blockedByReceipt = blockingReceipt(run.steps, step)?.id;
  if (step.blockedByReceipt) throw new Error(`外部操作未启动。请先核对上游 ${step.blockedByReceipt} 的外部回执，勿重复提交。`);
  const source = collectUpstreamDeliverables(run, step).find(item => item.unverified?.length);
  if (source) throw new Error(`外部操作未启动。上游 ${source.id} 仍有未核验项。可用 read 只读补查，或用 check 在隔离副本运行本地核验。补查不会自动放行外部操作。`);
}
export function prepareStepWorkDir(
  run: RunState, step: StepState, isProjectTrusted = true, ompSettings?: any,
): { ok: boolean; workDir: string; error?: string; conflictFiles?: string[] } {
  if (step.mode === "action") assertActionPrerequisites(run, step);
  const upstreamWrites = collectUpstreamWriteSteps(step, run.steps);
  const skipCompetingMerge = step.mode === "read" && run.deliveryPolicy === "select" && upstreamWrites.length > 1;
  const needsIsolation = stepNeedsIsolation(step) || (Boolean(run.baseCommit) && agentRequestsIsolation(run.launchCwd ?? run.cwd, step.agent, isProjectTrusted));
  if (!needsIsolation && (!upstreamWrites.length || skipCompetingMerge)) return { ok: true, workDir: workspace.resolveRunTargetDir(run) };
  workspace.ensureRunWorkspaceBaseline(run, isProjectTrusted, ompSettings);
  if (!run.baseCommit) throw new Error("无法准备执行副本，请指定可隔离的项目目录。");
  if (step.worktreePath && existsSync(step.worktreePath) && step.baseCommit) return { ok: true, workDir: step.worktreePath };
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
  step.worktreePath = wt.worktreePath; step.branchName = wt.branchName; step.baseCommit = base;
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
  return [...tools, ...summaries.map((l) => (l.length > 1_200 ? `${l.slice(0, 1_200)}…` : l))].join("\n").slice(0, 5_800);
}
const MAX_RECEIPT_LOG_BYTES = 4 * 1024 * 1024;
function appendStepReceiptLog(run: RunState, step: StepState, entry: Record<string, unknown>, hostCtx?: any): void {
  if (!SAFE_RUN_ID_RE.test(run.runId)) return;
  const relFile = `${safeReportStem(step.id)}.receipts.jsonl`, abs = path.join(ensureRunLocalRoot(run, hostCtx), "rails", run.runId, relFile);
  try {
    const st = safeLstat(abs), ts = new Date().toISOString();
    if (st && st.size >= MAX_RECEIPT_LOG_BYTES) return;
    mkdirSync(path.dirname(abs), { recursive: true });
    const line = `${JSON.stringify({ ts, attempt: step.attempt, ...entry })}\n`;
    const cap = (st?.size ?? 0) + Buffer.byteLength(line) >= MAX_RECEIPT_LOG_BYTES ? `${JSON.stringify({ ts, attempt: step.attempt, phase: "truncated", reason: `cap ${MAX_RECEIPT_LOG_BYTES} bytes` })}\n` : "";
    appendFileSync(abs, `${line}${cap}`, "utf8");
    step.receiptPath = toLocalRailUri(run.runId, relFile);
  } catch (err) { void err; }
}
const receiptKey = (tool: string, id: string) => `id:${encodeURIComponent(tool)}:${id}`;
function popInFlightCall(inFlight: string[], toolName: string, callId?: string): boolean {
  const index = callId ? inFlight.lastIndexOf(receiptKey(toolName, callId)) : inFlight.findIndex((key) => key.startsWith("anon:" + toolName + ":"));
  if (index < 0) return false;
  inFlight.splice(index, 1);
  return true;
}
function formatToolReceiptOutcome(run: RunState, step: StepState, ev: ExternalSideEffectEvent, hostCtx?: any): string {
  const rec = sanitizeReceiptText(ev.receipt || (ev.isError ? "failed" : "completed"), 600);
  const full = ev.fullReceipt ? redactReceiptText(ev.fullReceipt) : rec;
  appendStepReceiptLog(run, step, { phase: "result", tool: ev.toolName, ...(ev.callId ? { callId: ev.callId } : {}), ok: !ev.isError, output: full || rec }, hostCtx);
  return `[${ev.toolName}] ${ev.isError ? "ERROR: " : ""}${rec}`;
}
function recordExternalSideEffect(run: RunState, step: StepState, ev: ExternalSideEffectEvent, persist: () => void, hostCtx?: any): void {
  const { tools, summaries } = splitPriorReceipt(step.priorReceipt);
  const tag = ev.callId ? ` (${ev.callId})` : "";
  if (ev.sideEffect === false) {
    if (ev.phase !== "result") return;
    tools.push(formatToolReceiptOutcome(run, step, ev, hostCtx));
    step.priorReceipt = joinStructuredReceipt(tools, summaries);
    persist();
    return;
  }
  const ledger = step.actionLedger ??= { inFlight: [], failedCalls: [], succeededCalls: 0, seq: 0 };
  const targetHint = ev.target ? ` target=${ev.target}` : "";
  const pendingPrefix = `[${ev.toolName}]${tag}`, pending = `${pendingPrefix}${targetHint} started (outcome unconfirmed)`;
  const callMeta = { tool: ev.toolName, ...(ev.callId ? { callId: ev.callId } : {}), ...(ev.target ? { target: ev.target } : {}) };
  const findPending = () => {
    const exact = tools.lastIndexOf(pending);
    if (exact >= 0) return exact;
    for (let i = tools.length - 1; i >= 0; i -= 1) {
      if (tools[i]!.startsWith(pendingPrefix) && tools[i]!.includes("started (outcome unconfirmed)")) return i;
    }
    return -1;
  };
  if (ev.phase === "start") {
    const key = ev.callId ? receiptKey(ev.toolName, ev.callId) : `anon:${ev.toolName}:${++ledger.seq}`;
    ledger.inFlight.push(key);
    if (ev.target) (ledger.inFlightTargets ??= {})[key] = `${ev.toolName}: ${ev.target}`;
    tools.push(pending);
    appendStepReceiptLog(run, step, { phase: "start", ...callMeta }, hostCtx);
  } else if (!popInFlightCall(ledger.inFlight, ev.toolName, ev.callId)) {
    if (ev.phase === "result") { ledger.unmatched = true; appendStepReceiptLog(run, step, { phase: "unmatched", ...callMeta }, hostCtx); }
  } else if (ev.phase === "unexecuted") {
    const idx = findPending(); if (idx >= 0) tools.splice(idx, 1);
    appendStepReceiptLog(run, step, { phase: "unexecuted", ...callMeta }, hostCtx);
  } else {
    if (isOneShotIrreversible(step) && !ev.isError) step.hadExternalSideEffect = true;
    if (ev.isError) ledger.failedCalls.push(ev.callId ? `${ev.toolName}:${ev.callId}` : ev.toolName);
    else ledger.succeededCalls++;
    const line = formatToolReceiptOutcome(run, step, ev, hostCtx), idx = findPending();
    if (idx >= 0) tools[idx] = line; else tools.push(line);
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
  readOnlyRepair: boolean, escalateModel: boolean, signal: AbortSignal, persist: () => void, lane?: AgentLaneCallbacks,
  onRegisterSteer?: (handler: SteerHandler | null) => void, workerSlot?: StepSessionSlot, deltaPrompt?: string,
  activeOuterLanes = 1,
): Promise<ExecuteStepTurnResult> {
  const onExternalSideEffect = step.mode !== "read" ? (ev: ExternalSideEffectEvent) => recordExternalSideEffect(run, step, ev, persist, runtime.hostCtx) : undefined;
  const localArtifactsDir = ensureRunLocalRoot(run, runtime.hostCtx);
  if (!readOnlyRepair || !step.basisBrief) step.basisBrief = briefVersion(run, step);
  const parentAgentId = lane?.agentHubId ?? step.agentHubId;
  const immutablePaths = resolveEffectiveImmutablePaths(run.launchCwd ?? run.cwd, runtime.isProjectTrusted, run.immutablePaths);
  const poolBudget = resolveHostPoolBudget(runtime.pi, effectiveSettings.parallelism, runtime.hostCtx?.model);
  const innerSubagentQuota = computeInnerSubagentQuota(poolBudget, activeOuterLanes, getActiveInnerSubagentCount());
  const flowPoolBudget = step.kind === "replan" ? {
    availableOuterLanes: Math.max(1, poolBudget.maxOuterLanes - Math.max(0, activeOuterLanes - 1)),
    maxOuterLanes: poolBudget.maxOuterLanes, totalSubagentPool: poolBudget.totalSubagentPool,
    singleStepInner: computeInnerSubagentQuota(poolBudget, 1),
    fourStepInner: computeInnerSubagentQuota(poolBudget, Math.min(4, poolBudget.maxOuterLanes)),
  } : undefined;
  const shared = {
    step, workDir, repoRoot: run.cwd, launchCwd: run.launchCwd, upstreamSummaries: upstreamEvidence(run, step), changes: changesSince(run, step),
    ...(parentAgentId ? { parentAgentId } : {}), ...(run.sessionId ? { rootSessionId: run.sessionId } : {}),
    ...(immutablePaths.length ? { immutablePaths } : {}), ...(run.grant ? { runGrant: run.grant } : {}), ...planContext(run, step), localArtifactsDir,
    innerSubagentQuota, ...(flowPoolBudget ? { flowPoolBudget } : {}),
    repairFeedback: step.repair?.feedback, ...(readOnlyRepair ? { readOnlyRepair } : {}), escalateModel, signal,
    onActivity: lane?.setActivity, onMessage: lane?.appendMessage, onRegisterSteer, onExternalSideEffect,
    onDirectUserSteer: (text: string) => {
      try { if (recordStepSteerBrief(run, [step.id], text, { operator: true }, persist)) lane?.setActivity(`${step.title}: 已同步聚焦会话人工纠偏`); }
      catch (err) { void err; }
    },
  };
  return runtime.executeTurn
    ? runtime.executeTurn(shared)
    : executeStepTurn(
        { ...shared, pi: runtime.pi, hostCtx: runtime.hostCtx, settings: effectiveSettings, isProjectTrusted: runtime.isProjectTrusted, persist },
        workerSlot, deltaPrompt,
      );
}
function workerInterruption(turn: ExecuteStepTurnResult): StepGateOutcome | undefined {
  if (turn.outcome === "done") return;
  if (turn.outcome === "needs_decision" && turn.decision) return { passed: false, feedback: "", needsDecision: turn.decision };
  if (turn.truncated) return { passed: false, feedback: "上一次输出因达到长度上限截断 (stopReason=length)，请直接给出精简完整的最终结论（长细节可分段或落盘）。" };
  if (turn.outcome === "error" && isModelInfraError(turn.error)) {
    return {
      passed: false, infraPaused: true,
      feedback: `模型或网络服务暂时不可用（${turn.error}），已原地暂停并保留已完成进度；切换可用模型或恢复服务后继续即可从当前步骤接续。`,
    };
  }
  return { passed: false, aborted: turn.outcome === "aborted", fatal: true, feedback: turn.error ?? `Step ended with ${turn.outcome}` };
}
function summarizeRepairAttempt(step: StepState, assistantText: string, zeroChange?: boolean): string {
  if (step.mode === "write") {
    const files = step.changedFiles.length ? step.changedFiles.slice(0, 5).join(", ") : "none";
    const failCmd = step.verifyRuns.find((v) => v.exitCode !== 0)?.id, tag = zeroChange ? "no new edits" : `files=[${files}]`;
    return failCmd ? `${tag}, verify failed (${failCmd})` : tag;
  }
  const firstLine = assistantText.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !/^#{1,3}\s*summary$/i.test(l)) ?? "";
  return firstLine ? firstLine.slice(0, 90) : `output#${shortHash(assistantText.trim())}`;
}
function clearStepRepair(step: StepState, localRoot?: string): void {
  removeStepRepairDraft(step.repair?.draftPath, localRoot);
  step.repair = undefined;
}
function prepareNextRepairState(
  run: RunState, step: StepState, gate: StepGateOutcome, assistantText: string, attempt: number, policy: RigorPolicy,
): { settled: boolean; progress: RepairProgressDecision } {
  const issues = extractFeedbackIssues(gate.feedback, gate.issues);
  const history = recordRepairRound(step.repair?.history, issues, { tried: summarizeRepairAttempt(step, assistantText, gate.zeroChange), zeroChange: gate.zeroChange });
  const progress = evaluateRepairProgress({ attempt, policy, history });
  if (!progress.shouldContinue) {
    clearStepRepair(step, run.localArtifactsDir);
    step.status = "failed"; step.error = `${gate.feedback}${describeRepairStopReason(progress.reason, attempt)}`; step.finishedAt = Date.now();
    return { settled: true, progress };
  }
  removeStepRepairDraft(step.reportPath, run.localArtifactsDir);
  step.reportPath = undefined;
  const saved = step.mode !== "write" ? saveStepRepairDraft(run, step, assistantText) : {};
  const draftFields = saved.draftPath ? { draftPath: saved.draftPath } : (step.mode !== "write" && assistantText.trim() ? { draft: assistantText } : {});
  step.repair = { feedback: gate.feedback, round: attempt, ...draftFields, history, lastFailureKind: gate.failureKind ?? "other", lastOutputHash: shortHash(assistantText.trim()) };
  return { settled: false, progress };
}
function settleGateOutcome(
  run: RunState, step: StepState, gate: StepGateOutcome, assistantText: string, attempt: number, policy: RigorPolicy, signal: AbortSignal,
): { settled: boolean; progress?: RepairProgressDecision } {
  if (gate.aborted || isStepAbortedOrStopped(step, signal)) {
    removeStepRepairDraft(step.repair?.draftPath, run.localArtifactsDir);
    if (step.status !== "skipped" && step.status !== "paused" && step.status !== "failed") { step.status = "cancelled"; step.finishedAt = Date.now(); }
    return { settled: true };
  }
  step.pendingReview = gate.pendingReview;
  if (gate.pendingReview || gate.infraPaused) { step.status = "paused"; step.error = gate.feedback || undefined; }
  else if (gate.needsDecision) { step.status = "waiting_decision"; step.decision = gate.needsDecision; step.summary = offloadStepSummary(run, step, assistantText || gate.needsDecision.question).summary; }
  else if (gate.passed) {
    clearStepRepair(step, run.localArtifactsDir);
    const off = offloadStepSummary(run, step, assistantText || `${step.title} 已完成（改动 ${step.changedFiles.length} 个文件）。`);
    step.summary = off.summary;
    if (off.offloadError) { step.status = "failed"; step.error = `完整报告持久化失败，拒绝按截断摘要交付：${off.offloadError}`; }
    else { step.status = "passed"; step.priorReceipt = undefined; step.actionLedger = undefined; step.externalOutcomeUnconfirmed = undefined; step.lastExternalFailed = undefined; }
    step.finishedAt = Date.now();
  } else if (gate.fatal) { step.status = "failed"; step.error = gate.feedback; step.finishedAt = Date.now(); }
  else return prepareNextRepairState(run, step, gate, assistantText, attempt, policy);
  return { settled: true };
}
function applyQueuedSteersToGate(gate: StepGateOutcome, queued: readonly string[]): { gate: StepGateOutcome; extraRound: boolean; steerNote?: string } {
  if (!queued.length || gate.aborted || gate.needsDecision || gate.infraPaused || gate.fatal) return { gate, extraRound: false };
  const note = queued.map((q) => `- ${q}`).join("\n");
  return {
    extraRound: true, steerNote: note,
    gate: {
      passed: false, failureKind: "other", ...(gate.steeredDuringGate ? { steeredDuringGate: true } : {}),
      feedback: gate.passed || gate.steeredDuringGate
        ? `校验或复核期间收到新的运行中纠偏，请落实最新要求并重新核验：\n${note}`
        : `${gate.feedback}\n\n同时请落实收到的新纠偏：\n${note}`,
    },
  };
}
async function runWorkerAttempt(
  run: RunState, runtime: SchedulerRuntime, effectiveSettings: RailsSettings, step: StepState, workDir: string,
  readOnlyRepair: boolean, escalateModel: boolean, signal: AbortSignal, persist: () => void,
  lane: AgentLaneCallbacks | undefined, steerChannel: StepSteerChannel | undefined, preConflictFps: Map<string, FileFingerprint>,
  workerSlot: StepSessionSlot, deltaPrompt?: string, countAttempt = true, activeOuterLanes = 1,
): Promise<{ assistantText: string; structuredError?: string; gate?: StepGateOutcome }> {
  if (countAttempt) step.attempt += 1;
  const prevDraftPath = step.repair?.draftPath;
  removeStepRepairDraft(step.reportPath, run.localArtifactsDir);
  step.reportPath = undefined; step.artifacts = undefined; step.reviewResult = undefined; step.structuredOutput = undefined; step.verifyRuns = []; step.error = undefined;
  if (step.mode === "check" && !deltaPrompt) { step.priorReceipt = undefined; removeStepRepairDraft(step.receiptPath, run.localArtifactsDir); step.receiptPath = undefined; }
  if (step.mode === "write") {
    step.verifiedCommitSha = undefined;
    for (const rel of workspace.listWorkspaceUnmergedPaths(run, workDir)) preConflictFps.set(rel, captureWorkspaceFingerprint(workDir, rel));
  }
  persist();
  const turn = await invokeWorkerTurn(
    run, runtime, effectiveSettings, step, workDir, readOnlyRepair, escalateModel, signal, persist, lane, steerChannel?.register, workerSlot, deltaPrompt, activeOuterLanes,
  );
  if (turn.outcome === "done") removeStepRepairDraft(prevDraftPath, run.localArtifactsDir);
  step.spentUsd += turn.usage.costUsd; run.spentUsd += turn.usage.costUsd;
  if (turn.structuredOutput?.status === "valid") step.structuredOutput = turn.structuredOutput.data;
  if (turn.modelFallbackNote) { step.modelFallbackNote = turn.modelFallbackNote; run.modelFallbackNote = turn.modelFallbackNote; }
  if (turn.outcome === "needs_decision" && turn.decision?.kind === "unconfirmed_action" && isOneShotIrreversible(step)) step.externalOutcomeUnconfirmed = true;
  if (turn.hadExternalSideEffect && isOneShotIrreversible(step) && !step.actionLedger) step.hadExternalSideEffect = true;
  if (step.mode === "action") { preserveActionReceipt(step, turn.assistantText, readOnlyRepair); persist(); }
  const structuredError = turn.structuredOutput?.status === "invalid" ? turn.structuredOutput.error : undefined;
  return { assistantText: turn.assistantText, ...(structuredError ? { structuredError } : {}), gate: workerInterruption(turn) };
}
interface PipelineInput {
  run: RunState; runtime: SchedulerRuntime; step: StepState; workDir: string;
  signal: AbortSignal; lane?: AgentLaneCallbacks; steerChannel?: StepSteerChannel; persist: () => void; activeOuterLanes?: number;
}
async function executeGateWithSteer(
  input: PipelineInput, effectiveSettings: RailsSettings, assistantText: string, structuredError: string | undefined, readOnlyRepair: boolean,
  baselineIgnored: ReadonlySet<string>, preConflictFps: ReadonlyMap<string, FileFingerprint>,
  reviewerSlot: StepSessionSlot, reviewDelta: boolean,
): Promise<StepGateOutcome> {
  if (isStepAbortedOrStopped(input.step, input.signal)) return { passed: false, aborted: true, feedback: "" };
  const gateCtrl = new AbortController();
  const gateSignal = AbortSignal.any([input.signal, gateCtrl.signal]);
  input.steerChannel?.registerGateAbort?.(() => gateCtrl.abort());
  try {
    const review = {
      ...input, signal: gateSignal, outerSignal: input.signal, effectiveSettings, workerOutput: assistantText, structuredError,
      pending: input.step.pendingReview, reviewerSlot, deltaRevision: Boolean(reviewDelta && reviewerSlot.handle),
    };
    return input.step.mode === "write"
      ? await verifyAndReviewWriteStep(review, baselineIgnored, preConflictFps, input.persist)
      : await verifyAndReviewDeliverableStep(review, readOnlyRepair);
  } finally { input.steerChannel?.registerGateAbort?.(null); }
}
async function selectNextWarmDelta(
  step: StepState, gate: StepGateOutcome, progress: RepairProgressDecision | undefined,
  extraRound: boolean, readOnlyRepair: boolean, sameEscalation: boolean,
  workerSlot: StepSessionSlot, reviewerSlot: StepSessionSlot,
): Promise<{ prompt: string; reviewDelta: boolean; freeSteer?: boolean } | undefined> {
  const stalled = gate.zeroChange === true || progress?.repeatedIssues === true;
  const canWarm = Boolean(workerSlot.handle && !readOnlyRepair && !stalled && sameEscalation
    && (extraRound || gate.revise || gate.failureKind === "verify"));
  if (!canWarm) {
    await Promise.all([disposeSessionSlot(workerSlot), disposeSessionSlot(reviewerSlot)]);
    return undefined;
  }
  const keepReviewer = Boolean(gate.revise && !extraRound && reviewerSlot.handle);
  if (!keepReviewer) await disposeSessionSlot(reviewerSlot);
  const kind = extraRound ? "steer" : (gate.failureKind === "verify" ? "verify" : "review");
  return { prompt: buildDeltaRevisionPrompt(step.mode, gate.feedback, kind), reviewDelta: keepReviewer };
}
const hasLiveHandle = (a: StepSessionSlot, b: StepSessionSlot): boolean => Boolean(a.handle || b.handle);
function applySteerInterruptRound(
  step: StepState, attempt: number, gate: StepGateOutcome, steerNote: string | undefined,
  persist: () => void, lane?: AgentLaneCallbacks,
): { prompt: string; reviewDelta: boolean; freeSteer: true } | undefined {
  if (!gate.steeredDuringGate || !steerNote) return undefined;
  step.repair = { ...(step.repair ?? { round: Math.max(0, attempt - 1), history: [] }), feedback: gate.feedback };
  persist();
  lane?.setActivity(`${step.title}: 正在落实运行中纠偏`);
  return { prompt: buildDeltaRevisionPrompt(step.mode, steerNote, "steer"), reviewDelta: false, freeSteer: true };
}
export async function runStepPipeline(input: PipelineInput): Promise<void> {
  const { run, runtime, step, workDir, signal, lane, steerChannel, persist } = input;
  const effectiveSettings: RailsSettings = { ...runtime.settings, rigor: run.rigor }, policy = getRigorPolicy(run.rigor);
  let extraSteerRounds = 0;
  const baseHardMax = policy.maxRepairRounds + 1 + CONVERGENCE_GRACE_ROUNDS;
  if (step.mode === "write" && step.baselineIgnoredFiles === undefined) {
    step.baselineIgnoredFiles = workspace.listWorkspaceIgnoredFiles(run, workDir);
    step.omittedFiles ??= [];
  }
  const baselineIgnored = new Set<string>(step.baselineIgnoredFiles ?? []);
  const workerSlot: StepSessionSlot = {}, reviewerSlot: StepSessionSlot = {};
  let warmDelta: { prompt: string; reviewDelta: boolean; freeSteer?: boolean } | undefined;
  try {
    for (let attempt = (step.repair?.round ?? 0) + 1; attempt <= baseHardMax + extraSteerRounds; attempt += 1) {
      const readOnlyRepair = (step.mode === "action" || step.mode === "write") && requiresReconciliation(step);
      const escalateModel = attempt > policy.escalateAfterFailures;
      const preConflictFps = new Map<string, FileFingerprint>();
      let assistantText: string, structuredError: string | undefined, gate: StepGateOutcome | undefined;
      if (step.pendingReview) {
        assistantText = step.pendingReview.output; step.reviewResult = undefined; step.error = undefined;
      } else {
        const useWarm = Boolean(warmDelta && workerSlot.handle && !runtime.executeTurn);
        if (!useWarm && hasLiveHandle(workerSlot, reviewerSlot)) {
          await Promise.all([disposeSessionSlot(workerSlot), disposeSessionSlot(reviewerSlot)]);
        }
        ({ assistantText, structuredError, gate } = await runWorkerAttempt(
          run, runtime, effectiveSettings, step, workDir, readOnlyRepair, escalateModel, signal, persist,
          lane, steerChannel, preConflictFps, workerSlot, useWarm ? warmDelta!.prompt : undefined, !warmDelta?.freeSteer, input.activeOuterLanes ?? 1,
        ));
      }
      if (!gate) {
        gate = await executeGateWithSteer(
          input, effectiveSettings, assistantText, structuredError, readOnlyRepair, baselineIgnored,
          preConflictFps, reviewerSlot, Boolean(warmDelta?.reviewDelta),
        );
      }
      const steered = applyQueuedSteersToGate(gate, steerChannel?.drainQueued() ?? []);
      gate = steered.gate;
      if (steered.extraRound) {
        await disposeSessionSlot(reviewerSlot);
        if (extraSteerRounds < 2) extraSteerRounds += 1;
        const fastSteer = applySteerInterruptRound(step, attempt, gate, steered.steerNote, persist, lane);
        if (fastSteer) { warmDelta = fastSteer; attempt -= 1; continue; }
      }
      const replanOut = applyReplanExpansionIfNeeded(run, runtime, step, gate);
      gate = replanOut.gate;
      const outcome = settleGateOutcome(run, step, gate, assistantText, attempt, policy, signal);
      if (step.status === "passed") commitReplanAdditions(run, runtime, replanOut.additions);
      persist();
      if (outcome.settled) return;
      const omp = runtime.pi?.pi?.settings;
      const nextEscalate = (attempt + 1) > policy.escalateAfterFailures;
      const sameModel = pickModelSpec({ step, settings: effectiveSettings, escalateModel }, null, omp)
        === pickModelSpec({ step, settings: effectiveSettings, escalateModel: nextEscalate }, null, omp);
      warmDelta = await selectNextWarmDelta(step, gate, outcome.progress, steered.extraRound, readOnlyRepair, sameModel, workerSlot, reviewerSlot);
      const totalRepairs = Math.max(1, (outcome.progress?.maxAttempts ?? policy.maxRepairRounds + 1) - 1);
      const suffix = warmDelta ? "（保活增量修订）" : (outcome.progress?.converging ? "（收敛中）" : "");
      lane?.setActivity(`${step.title}: 自动修复第 ${attempt}/${totalRepairs} 轮${suffix}`);
    }
  } finally {
    await Promise.all([disposeSessionSlot(workerSlot), disposeSessionSlot(reviewerSlot)]);
  }
}
