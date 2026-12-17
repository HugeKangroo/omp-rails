import { interpretDecision, type ReconciliationDecision } from "../core/decisions.ts";
export { interpretBudgetDecision, isConfirmedFailed, isStopAnswer, STOP_ANSWER_RE, type ReconciliationDecision } from "../core/decisions.ts";
import { externalIssue, externalWarning, releasedByReceipt, syncReceiptQuestions } from "../core/receipts.ts";
export { externalIssue, externalWarning, requiresExternalConfirmation, requiresReconciliation } from "../core/receipts.ts";
import { planExtendedSteps } from "../core/templates.ts";
import { applyUserBrief, cleanupReports, retainReportInputs } from "./reports.ts";
export { applyUserBrief, offloadMarkdownReport, offloadStepSummary, trimSummary } from "./reports.ts";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { deliveryGaps, formatDecision, runProgress, stepReviewStatus } from "../core/deliverable.ts";
import {
  collectTerminalWriteSteps, findSupersededSiblings, stepCommands,
  isStepActive, isStepRetired, isStepUnsatisfiable, isUnfinishedStep, projectRunStatus, skippedStepOutcome,
} from "../core/dag-graph.ts";
import type { ActionRetry, ApplyMode, RailsSettings, RunState, RunStatus, StepInput, StepState, TemplateName, WorkspaceDriverKind } from "../core/types.ts";
import { isRunActive, isRunOwnerAlive, normalizeSessionId, pruneStaleSessionRuns, RUN_SCHEMA_VERSION, SAFE_RUN_ID_RE } from "./run-lock.ts";
import { cleanupRunWorkspaces, ensureRunWorkspaceBaseline, listWorkspaceChangedFiles, removeWorkspaceHandle, resolveSealedArtifactDetail, resolveWorkDirArtifactDetail, toProjectRelPaths } from "./workspace-driver.ts";

export {
  isActivelyOwnedElsewhere, isRunActive, isRunOwnerAlive, LIVE_RUN_OWNERS, loadActiveRun, normalizeSessionId,
  persistSensitivePreviewSig, pruneStaleSessionRuns, RUN_SCHEMA_VERSION, runStateFilePath, saveActiveRun, StaleRunStateError, withRunLock,
} from "./run-lock.ts";
export const MAX_BUDGET_CAP_USD = 1_000;
export interface BudgetAnswerOptions {
  humanPrompts?: readonly string[]; budgetDecision?: "stop" | "continue" | "keep_paused";
  reconciliationDecision?: ReconciliationDecision;
  newMaxCostUsd?: number; expectedRunId?: string; expectedRevision?: number; expectedQuestionKey?: string; allowActionRetry?: boolean;
}
export interface StartRunInputBase {
  cwd: string; launchCwd?: string; scopeDir?: string; goal: string; context?: string;
  acceptance?: readonly string[]; verify?: readonly string[]; template?: TemplateName; humanPrompts?: readonly string[];
  applyMode?: ApplyMode; autoApplySession?: string; steps: StepInput[];
}
export const hasUnfinishedWork = (run: RunState): boolean => run.steps.some(isUnfinishedStep);
export const isCandidateVerified = (run: RunState, expectedConfigHash?: string): boolean =>
  run.schemaVersion === RUN_SCHEMA_VERSION && !hasUnfinishedWork(run) && Boolean(run.candidateCommit)
  && run.verifiedCandidateCommit === run.candidateCommit && Boolean(run.verifiedConfigHash)
  && (!expectedConfigHash || run.verifiedConfigHash === expectedConfigHash);
export function projectSafeRunStatus(run: RunState, phase: "status" | "integrate" = "status"): RunStatus {
  const projected = projectRunStatus(run.steps, run.budgetPaused === true);
  if (projected === "cancelled" && run.budgetStopped) run.error = "已按你的要求停止。任务未完成，未交付的隔离改动不会写回。可用的报告和回执见上方记录。";
  if (projected === "failed" && !run.steps.some(s => s.status === "failed" && !s.supersededByFirstPass)) {
    run.error ??= "任务有未完成的步骤，已保留隔离成果。请核对未完成项，不能直接写回部分改动。";
  }
  if (phase === "status" && projected === "ready_to_apply" && !isCandidateVerified(run)) return "paused";
  return projected;
}
export function cleanupPriorRunArtifacts(prior: RunState | null, next?: RunState): void {
  if (!prior || !SAFE_RUN_ID_RE.test(prior.runId) || !prior.cwd) return;
  cleanupRunWorkspaces(prior, collectRunBranches(prior));
  cleanupReports(prior, next);
}
export function cleanupAfterRunStart(prior: RunState | null, next: RunState): void {
  cleanupPriorRunArtifacts(prior, next);
  pruneStaleSessionRuns(next.cwd, next.sessionId, (stale) => cleanupPriorRunArtifacts(stale));
}
export function collectRunBranches(run: RunState): string[] {
  const set = new Set<string>([`omp-rails/${run.runId}/_integrate`, `omp-rails/${run.runId}/_verify`]);
  for (const s of run.steps) if (s.branchName) set.add(s.branchName);
  if (run.candidateBranch) set.add(run.candidateBranch);
  return [...set];
}
export function runNeedsDeliveryTools(run: RunState | null): boolean {
  return Boolean(run && (isRunActive(run) || run.status === "ready_to_apply" || run.status === "apply_failed" || run.status === "failed"));
}
export function computeSuggestedBudgetCap(run: RunState): number {
  const raw = Math.max(Math.max(run.spentUsd, run.maxCostUsd) + Math.max(run.maxCostUsd, 0.05), run.spentUsd + 0.01);
  return Math.min(MAX_BUDGET_CAP_USD, Math.ceil(raw * 100) / 100);
}
function normalizeLegacySteps(steps: StepState[]): void {
  for (const step of steps) {
    if (step.mode === "write" && !Array.isArray(step.omittedFiles) && (step.attempt || step.pendingReview || step.status === "passed")) {
      step.incompleteSeal = true;
    }
    if ((step.mode === "action" || step.mode === "write") && step.retryable === undefined) {
      step.retryable = false;
      if (step.actionLedger || step.receiptPath || externalIssue(step) || step.decision?.kind === "unconfirmed_action") step.hadExternalSideEffect = true;
    }
    if (!step.supersededByFirstPass || step.status !== "failed" || !step.conflictFiles?.length || step.conflictSources) continue;
    step.supersededByFirstPass = false;
    step.supersededByFirstPass = steps.some((race) => race.winnerStepId && findSupersededSiblings(race, steps).includes(step));
  }
}
export function normalizeHydratedRun(loaded: RunState): RunState {
  normalizeLegacySteps(loaded.steps);
  syncReceiptQuestions(loaded);
  const hasTerminalWrites = Boolean(loaded.baseCommit) && collectTerminalWriteSteps(loaded.steps).length > 0;
  if (loaded.status === "completed" && loaded.budgetStopped && hasUnfinishedWork(loaded)) {
    loaded.status = projectSafeRunStatus(loaded);
    loaded.summary = formatDeliveryReport(loaded);
  }
  if (loaded.status === "ready_to_apply" && hasTerminalWrites && !isCandidateVerified(loaded)) { loaded.verifiedCandidateCommit = undefined; loaded.status = "paused"; return loaded; }
  if (isRunOwnerAlive(loaded)) return loaded;
  if (loaded.status === "applying") {
    clearRunCandidate(loaded); loaded.status = "apply_failed";
    loaded.error = "上次写回过程中断，主目录可能已部分变更，请先核对文件状态或尝试安全撤回，禁止重复写回。";
    return loaded;
  }
  let dirty = false;
  for (const s of loaded.steps) {
    if (s.supersededByFirstPass && isStepActive(s) && isRunActive(loaded)) Object.assign(s, skippedStepOutcome(s, loaded.updatedAt));
    else if (s.status === "running") Object.assign(s, { status: "paused", pausedByBudget: undefined });
    else continue;
    dirty = true;
  }
  if (loaded.status === "verifying") { loaded.verifiedCandidateCommit = undefined; loaded.status = "paused"; return loaded; }
  if (dirty || loaded.status === "running") { const p = projectSafeRunStatus(loaded); loaded.status = p === "running" ? "paused" : p; }
  return loaded;
}
export function createInitialRunState(params: {
  runId?: string; sessionId?: string; repoRoot: string; launchCwd: string; isGitRepo: boolean; baseCommit?: string;
  gitBaseline?: string; workspaceDriver?: WorkspaceDriverKind; workspaceCacheDir?: string; scopeDir?: string; isCowVolume?: boolean;
  goal: string; context?: string; acceptance?: readonly string[]; verify?: readonly string[];
  template?: TemplateName; applyMode?: ApplyMode; autoApplySession?: string; humanPrompts?: readonly string[];
  steps: StepState[]; settings: RailsSettings;
}, prior: RunState | null = null): RunState {
  const now = Date.now(), sid = normalizeSessionId(params.sessionId);
  const planAcc = params.acceptance?.map((a) => a.trim()).filter(Boolean), planVer = params.verify?.map((v) => v.trim()).filter(Boolean);
  const run: RunState = {
    schemaVersion: RUN_SCHEMA_VERSION, revision: 0, ownerPid: process.pid, ...(sid ? { sessionId: sid } : {}),
    runId: params.runId ?? `run-${randomUUID().slice(0, 8)}`, cwd: params.repoRoot, launchCwd: params.launchCwd, goal: params.goal.trim(),
    ...(params.context?.trim() ? { context: params.context.trim() } : {}), ...(planAcc?.length ? { acceptance: [...new Set(planAcc)] } : {}),
    ...(planVer?.length ? { verify: planVer } : {}), ...(params.template ? { template: params.template } : {}),
    applyMode: params.applyMode, autoApplySession: params.autoApplySession,
    isGitRepo: params.isGitRepo, gitBaseline: params.gitBaseline, baseCommit: params.baseCommit, scopeDir: params.scopeDir,
    workspaceDriver: params.workspaceDriver, workspaceCacheDir: params.workspaceCacheDir, isCowVolume: params.isCowVolume,
    status: "running", steps: params.steps, spentUsd: 0, maxCostUsd: params.settings.maxCostUsd,
    rigor: params.settings.rigor, createdAt: now, updatedAt: now,
  };
  if (prior) retainReportInputs(prior, run, params.humanPrompts);
  applyUserBrief(run, params.humanPrompts);
  return run;
}
export function resumeTargets(run: RunState, retryFailed: boolean, stepId?: string): StepState[] {
  const byId = new Map(run.steps.map(s => [s.id, s]));
  return targetSteps(run, stepId).filter(step => !isStepRetired(step, byId) &&
    (step.status === "paused" || (retryFailed && (step.status === "failed" || step.status === "skipped"))));
}
export function resumeStep(step: StepState): void {
  if (step.status === "failed" && !step.allowConflictWorktree) step.conflictFiles = undefined;
  step.status = "pending";
  step.pausedByBudget = undefined;
  step.blockedByReceipt = undefined;
  step.error = undefined;
}
export function markUnsatisfiableRunSteps(run: RunState): void {
  const byId = new Map(run.steps.map((s) => [s.id, s]));
  let changed = true;
  while (changed) {
    changed = false;
    for (const step of run.steps) if (isStepUnsatisfiable(step, byId)) {
      const blocker = step.dependsOn.map(id => byId.get(id)?.blockedByReceipt).find(Boolean);
      if (blocker && step.status === "paused") continue;
      step.blockedByReceipt = blocker;
      Object.assign(step, skippedStepOutcome(step, Date.now()));
      changed = true;
    }
  }
}
export const isBudgetExceeded = (run: RunState): boolean => run.maxCostUsd > 0 && run.spentUsd >= run.maxCostUsd;
export function applyBudgetExceededPause(run: RunState): boolean {
  if (!isBudgetExceeded(run) || !run.steps.some((s) => s.status === "pending")) return false;
  run.budgetPaused = true;
  for (const s of run.steps) if (s.status === "pending") { s.status = "paused"; s.pausedByBudget = true; }
  run.status = projectRunStatus(run.steps, true);
  return true;
}
export function failRunningSteps(run: RunState, message: string, targetStepIds?: readonly string[]): void {
  const scope = targetStepIds?.length ? new Set(targetStepIds) : null;
  for (const s of run.steps) if (s.status === "running" && (!scope || scope.has(s.id))) { s.status = "failed"; s.error = message; s.finishedAt = Date.now(); }
  if (!scope) run.error = message;
}
function restrictExtendedWrites(run: RunState, writes: readonly StepInput[]): void {
  if (run.applyMode !== "auto") return;
  const prior = collectTerminalWriteSteps(run.steps);
  const sameGoal = writes.every(w => prior.some(p => w.dependsOn?.includes(p.id) && w.goal.trim() === p.goal));
  if (!sameGoal || run.status !== "ready_to_apply" || !run.baseCommit || !run.candidateCommit) {
    run.applyMode = "confirm";
    return;
  }
  const files = listWorkspaceChangedFiles(run, run.baseCommit, run.candidateCommit);
  run.autoApplyFiles ??= toProjectRelPaths(run, files);
}
export function appendExtendedSteps(run: RunState, additions: readonly StepInput[], extraHumanPrompts?: readonly string[], retry?: ActionRetry): void {
  const steps = planExtendedSteps(run, additions, retry);
  if (additions.some(s => s.mode !== "read")) ensureRunWorkspaceBaseline(run);
  const writes = additions.filter(s => s.mode === "write");
  if (writes.length) restrictExtendedWrites(run, writes);
  applyUserBrief(run, extraHumanPrompts);
  if (writes.length) {
    if (run.status !== "verifying" && run.candidateBranch?.includes("_internal/")) removeWorkspaceHandle(run, run.candidateWorktree, run.candidateBranch);
    clearRunCandidate(run);
  } else invalidateCandidateVerification(run);
  Object.assign(run, { steps, error: undefined, ownerPid: process.pid, status: "running" });
}
function targetSteps(run: RunState, stepId?: string): StepState[] {
  if (!stepId) return run.steps;
  const target = run.steps.find(s => s.id === stepId);
  if (!target) throw new Error(`未找到步骤 "${stepId}"。`);
  return [target];
}
export function markTargetStepsPaused(run: RunState, stepId?: string): StepState[] {
  const paused = targetSteps(run, stepId).filter(s => s.status === "running" || s.status === "pending" || s.status === "paused");
  for (const step of paused) Object.assign(step, { status: "paused", pausedByBudget: false });
  return paused;
}
export function assertCancellableRun(run: RunState | null, stepId?: string): RunState {
  if (!run) throw new Error("当前项目没有可取消的任务计划。");
  const s = run.status;
  if (s === "applied" || s === "applying" || s === "completed" || s === "cancelled" || (stepId && s === "apply_failed")) throw new Error(`任务计划已处于终态 (${s})，无法取消。`);
  return run;
}
export function markTargetStepsCancelled(run: RunState, stepId?: string): StepState[] {
  const targets = targetSteps(run, stepId);
  const changed = targets.filter(isStepActive);
  if (stepId && !changed.length) throw new Error(`步骤 "${stepId}" 已处于终态 (${targets[0]!.status})，无法取消，也不会改动既有候选成果。`);
  const finishedAt = Date.now();
  for (const step of changed) Object.assign(step, { status: "cancelled", decision: undefined, pausedByBudget: undefined, finishedAt });
  return changed;
}
function invalidateCandidateVerification(run: RunState): void {
  run.verifiedCandidateCommit = undefined;
  run.verifiedConfigHash = undefined;
  run.autoApplyHoldReason = undefined;
  run.sensitivePreviewSig = undefined;
}
export function clearRunCandidate(run: RunState): void {
  invalidateCandidateVerification(run);
  Object.assign(run, { conflictSources: undefined, candidateCommit: undefined, candidateBranch: undefined, candidateWorktree: undefined, pendingIntegratedReview: undefined });
  if (run.status !== "applying") { run.integratedReview = undefined; run.integratedVerifyRuns = undefined; }
}
export function assertCanStartNewRun(existing: RunState | null): void {
  if (isRunActive(existing)) throw new Error(`当前项目已有进行中的任务计划 (${existing!.runId})，请先查看、回答、恢复或取消后再启动新计划。`);
  if (existing?.status === "ready_to_apply") throw new Error(`当前项目有待确认写回的成果 (${existing.runId})，请先 preview/apply 落盘或 discard 放弃后再启动新计划，避免丢失未应用改动。`);
  if (existing?.status === "apply_failed") throw new Error(`当前项目上次写回中断 (${existing.runId})，请先核对主目录改动状态或撤回/取消后再启动新计划。`);
}
export function resolveWaitingDecisionStep(run: RunState, stepId: string): StepState {
  const { waiting } = runProgress(run);
  if (!stepId && waiting.length > 1) throw new Error(`当前有 ${waiting.length} 个步骤同时等待拍板（${waiting.map((s) => s.id).join(", ")}），请指定 stepId。`);
  const target = stepId ? waiting.find(s => s.id === stepId) : waiting[0];
  if (!target) {
    const hint = run.budgetPaused && !waiting.length ? "（当前为预算上限暂停，答复预算请省略 stepId）" : "";
    throw new Error(`未找到等待拍板的步骤 "${stepId || "(default)"}"${hint}。`);
  }
  return target;
}
export function applyStepDecisionAnswer(
  run: RunState, target: StepState, answer: string, allowActionRetry?: boolean, verified?: ReconciliationDecision,
): "resumed" | "cancelled" | "cancel_run" | "still_waiting" | "recorded" {
  const reply = interpretDecision(target, answer, allowActionRetry, verified);
  if (!reply) {
    target.decision!.askedAt = Math.max(Date.now(), target.decision!.askedAt + 1);
    return "still_waiting";
  }
  const record = { ...target.decision!, answer: reply.text, answeredAt: Date.now() };
  target.decisionHistory = [...(target.decisionHistory ?? []), record];
  target.decision = undefined;
  if (reply.action === "cancel_run") return "cancel_run";
  if (reply.action === "cancel_step") {
    target.status = "cancelled"; target.finishedAt = Date.now();
    markUnsatisfiableRunSteps(run); run.status = projectSafeRunStatus(run);
    return "cancelled";
  }
  if (target.supersededByFirstPass) {
    target.receiptResolution = reply.failed ? "failed" : "completed";
  } else {
    target.answer = reply.text;
    target.status = "pending";
    if (reply.held || allowActionRetry) {
      target.externalOutcomeUnconfirmed = false;
      target.lastExternalFailed = undefined;
      target.actionLedger = undefined;
      target.hadExternalSideEffect = !allowActionRetry || reply.confirmed;
    }
  }
  const released = resumeTargets(run, true).filter(s => releasedByReceipt(run.steps, s, target));
  if (target.supersededByFirstPass && !released.length) {
    run.summary = formatDeliveryReport(run);
    return "recorded";
  }
  released.forEach(resumeStep);
  run.ownerPid = process.pid; run.status = "running";
  return "resumed";
}
export const needsCandidateVerificationOrRebuild = (run: RunState, expectedConfigHash?: string): boolean => {
  if (!run.baseCommit || run.steps.some(isStepActive)) return false;
  if (collectTerminalWriteSteps(run.steps).length > 0 && !isCandidateVerified(run, expectedConfigHash)) return true;
  return run.status === "paused" && run.candidateCommit === run.baseCommit;
};
function stepUnverifiedNotes(step: StepState): string[] {
  const risk = externalWarning(step);
  const notes = step.status === "passed" && !step.supersededByFirstPass ? deliveryGaps(step) : [];
  return risk ? [risk, ...notes] : notes;
}
export function collectRunUnverifiedNotes(run: RunState): string[] {
  const out = run.steps.flatMap(s => stepUnverifiedNotes(s).map(note => `[${s.title}] ${note}`));
  for (const item of run.integratedReview?.unverified ?? []) out.push(`[集成复核] ${item}`);
  return out;
}
export function resolveDisplayArtifactPaths(run: RunState, step: StepState, paths: readonly string[]): string[] {
  const display = toProjectRelPaths(run, paths);
  if (!run.baseCommit || run.status === "applied" || run.status === "completed") return display;
  const hasSealedRef = Boolean(run.candidateCommit ?? step.commitSha);
  const candWt = run.candidateWorktree && existsSync(run.candidateWorktree) ? run.candidateWorktree : "";
  const fallbackBase = hasSealedRef ? "" : (candWt || (step.worktreePath && existsSync(step.worktreePath) ? step.worktreePath : ""));
  return paths.map((p, i) => {
    const detail = hasSealedRef
      ? resolveSealedArtifactDetail(run, step, p)
      : (fallbackBase ? resolveWorkDirArtifactDetail(run, step, fallbackBase, p) : null);
    return detail?.path ? `${display[i]} (${detail.path})` : (detail?.unavailableReason ? `${display[i]}（不可预览：${detail.unavailableReason}）` : display[i]!);
  });
}
export function assertRunMutable(run: RunState | null, verb: string, blockCompleted = true): RunState {
  if (!run) throw new Error(`当前项目没有可${verb}的任务计划。`);
  const s = run.status;
  if (s === "applied" || s === "applying" || s === "apply_failed" || s === "cancelled" || ((blockCompleted || run.undone) && s === "completed")) throw new Error(`任务计划已处于终态 (${s})，无法${verb}。`);
  return run;
}
export function validateBudgetCap(run: RunState, newMaxCostUsd: number): void {
  if (!Number.isFinite(newMaxCostUsd) || newMaxCostUsd <= run.spentUsd || newMaxCostUsd > MAX_BUDGET_CAP_USD) {
    throw new Error(`新的总预算上限无效（须大于已用 $${run.spentUsd.toFixed(3)} 且不超过 $${MAX_BUDGET_CAP_USD}）。`);
  }
}
export function applyBudgetContinue(run: RunState, newMaxCostUsd: number): void {
  validateBudgetCap(run, newMaxCostUsd);
  run.budgetPaused = false; run.budgetStopped = false; run.maxCostUsd = newMaxCostUsd;
  for (const s of resumeTargets(run, false)) if (s.pausedByBudget === true) resumeStep(s);
  run.status = "running";
}
export const isRunTerminalOrStale = (current: RunState | null, expected: RunState): boolean =>
  current !== expected || expected.status === "cancelled" || expected.status === "applied" || expected.status === "applying" || expected.status === "apply_failed" || expected.status === "completed";
export function formatBudgetPauseQuestion(run: RunState): string {
  const nextCap = computeSuggestedBudgetCap(run);
  return `本次任务累计费用已达约 $${run.spentUsd.toFixed(3)}（原上限 $${run.maxCostUsd.toFixed(2)}），是否将本次总预算上限提高到 $${nextCap.toFixed(2)} 继续（已在途调用仍可能产生费用）？`;
}
export const SEALED_PREVIEW_NOTICE = "整单尚未通过验收，已封存的改动仅供预览，不可写回。请在就绪后重新预览确认。";
export function formatDeliveryOutcome(run: RunState): string {
  const sealed = run.candidateCommit ? ` ${SEALED_PREVIEW_NOTICE}` : "";
  if (run.status === "verifying") return "正在执行集成校验。" + SEALED_PREVIEW_NOTICE;
  if (run.status === "applying") return "正在写回工作区，请等待结果，勿重复写回。";
  if (run.status === "apply_failed") return "写回中断，部分文件可能已变更。请说明影响，先核对磁盘状态或撤回备份，勿重复写回。";
  if (run.undone) return "本次写回已撤回，文件已恢复。";
  if (run.status === "applied") {
    const f = run.appliedFiles ?? [];
    const files = f.length ? `（共 ${f.length} 个文件：${f.slice(0, 12).join(", ")}${f.length > 12 ? "…" : ""}）` : "";
    return run.autoApplied ? `已自动写回工作区${files}，可说“撤回刚才的改动”尝试还原。` : `已按确认写回工作区${files}。`;
  }
  if (run.status === "ready_to_apply") {
    if (!run.candidateCommit) return "整单尚未形成可写回的候选改动快照，未写回工作区，请先查状态核实。";
    const why = run.autoApplyHoldReason ? `（未自动写回原因：${run.autoApplyHoldReason}）` : "";
    return `改动暂存于隔离区，尚未写回${why}。先用 dag_apply(action="preview") 核对差异；若含受保护文件须向用户说明并等下一轮同意，若仅普通文件核对无误后可直接 dag_apply(action="apply") 唤起宿主弹窗确认或放弃。`;
  }
  if (run.status === "completed") return "本次为只读或零文件改动任务，无需写回工作区，请基于以上实际取得的结论与未核实范围用人话汇报给用户。";
  if (run.status === "waiting_decision") return `计划尚未完成，正在等待用户拍板，未写回工作区；请先向用户核实并转交答复，切勿汇报已完成。${sealed}`;
  if (run.status === "paused") return `任务已暂停，尚未完成交付，未写回工作区。按用户指定范围调用 dag_control(action="resume", stepId=...) 或 cancel，整单操作才省略 stepId。${sealed}`;
  if (run.status === "failed") return `任务已停止（${run.error ?? "部分步骤失败"}），尚未完成交付，未写回工作区；切勿汇报已完成。可查 dag_control(action="status") 决定 resume 重试、extend 补修或放弃。${sealed}`;
  if (run.status === "cancelled") return "计划已取消，尚未完成交付，未写回任何改动。";
  return `计划仍在运行中，尚未完成交付；用户可随时补充信息、暂停或询问进展（按需查 dag_control(action="status")）。${sealed}`;
}
const formatExitCodes = (runs: StepState["verifyRuns"]) => runs.map((v) => `${v.id}=${v.exitCode}`).join(", ");
const REVIEW_LABELS = { PASS: "PASS", FAIL: "FAIL", skipped: "已跳过", not_run: "无复核记录" };
function formatStepReportLines(run: RunState, s: StepState): string[] {
  const files = s.changedFiles.length > 0 ? `，改 ${s.changedFiles.length} 个文件` : "";
  const rep = `${s.reportPath ? `，完整报告：${s.reportPath}` : ""}${s.receiptPath ? `，回执日志：${s.receiptPath}` : ""}`;
  const note = s.decision ? ` — 待拍板：${formatDecision(s)}` : (s.error ? ` — 失败：${s.error}` : "");
  const out = [`- ${s.title} [${s.status}${files}${rep}]${note}`];
  const review = stepReviewStatus(s);
  if (review) out.push(`  独立复核：${REVIEW_LABELS[review]}` + (s.reviewResult ? ` — ${s.reviewResult.verdict}` : ""));
  if (s.receiptResolution) out.push(s.receiptResolution === "completed" ? "  已人工核实完成，未重放。" : "  已确认未成功，未重放。");
  const notes = stepUnverifiedNotes(s);
  if (notes.length) out.push(`  待人工目检/未核验项：${notes.join("；")}`);
  if (s.status !== "passed" || s.supersededByFirstPass) return out;
  if (s.verifyRuns?.length) out.push(`  命令校验：${formatExitCodes(s.verifyRuns)}`);
  else if (s.mode === "write") out.push(stepCommands(s)?.length ? "  命令校验：无执行记录" : "  命令校验：未声明命令");
  const clean = s.summary?.trim() ?? "";
  const excerpt = clean && s.reportPath ? `${clean.slice(0, 280)}…（汇报前请先读取 ${s.reportPath}）` : clean.slice(0, 600);
  if (excerpt) out.push(`  结论摘要：${excerpt}`);
  if (s.reportToc?.length) out.push(`  报告目录：${s.reportToc.slice(0, 6).join(" | ")}`);
  if (s.artifacts?.visual?.length) out.push(`  视觉/预览产物：${resolveDisplayArtifactPaths(run, s, s.artifacts.visual).join(", ")}`);
  if (s.artifacts?.media3d?.length) out.push(`  3D/音视频/游戏资产：${resolveDisplayArtifactPaths(run, s, s.artifacts.media3d).join(", ")}`);
  return out;
}
export function formatDeliveryReport(run: RunState): string {
  const lines = [`后台步骤 ${runProgress(run).summary}（计划状态 ${run.status}）`];
  for (const s of run.steps) lines.push(...formatStepReportLines(run, s));
  if (run.integratedVerifyRuns?.length) lines.push(`集成命令退出码：${formatExitCodes(run.integratedVerifyRuns)}`);
  if (run.integratedReview) lines.push(`集成复核：${run.integratedReview.verdict}`);
  if (run.integratedReview?.unverified?.length) lines.push(`集成复核待人工目检/未核验项：${run.integratedReview.unverified.join("；")}`);
  if (run.budgetPaused) lines.push(`待拍板（预算上限）：${formatBudgetPauseQuestion(run)} 选项：继续执行 / 停止并保留已完成结果`);
  if (run.error) lines.push(`注意：${run.error}`);
  lines.push(formatDeliveryOutcome(run));
  return lines.join("\n");
}
export function formatStepLaneDelivery(run: RunState, step: StepState): string {
  const { summary, running, due } = runProgress(run);
  if (run.budgetPaused) return `计划已因费用上限暂停（${summary}）。${formatBudgetPauseQuestion(run)}（选项：继续执行 / 停止并保留已完成结果）`;
  if (due.length) return `后台步骤 ${summary}。请在主会话核对并询问尚未提出的问题，勿重复追问：${due.map(formatDecision).join("；")}`;
  if (running) return `步骤「${step.title}」本轮结束（${summary}）。仍有分支在运行，请勿提前打断用户。`;
  if (step.status === "paused" || run.status === "paused") return `任务已暂停（${summary}），可从保留的现场继续。`;
  return formatDeliveryReport(run);
}
