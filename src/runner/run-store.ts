import { inferStepModeFromGrant } from "../core/capability-grant.ts";
import { collectRecentDeliveryAnchors, extractSemanticSummarySection } from "../core/context-economy.ts";
import { interpretDecision, type ExplicitDecisionAction, type ReconciliationDecision } from "../core/decisions.ts";
import { blockingReceipt, externalIssue, externalWarning, isOneShotIrreversible, releasedByReceipt, requiresReconciliation } from "../core/receipts.ts";
import { planExtendedSteps } from "../core/templates.ts";
import { applyUserBrief, cleanupReports, syncRunContract } from "./reports.ts";
import { randomUUID } from "node:crypto";
import { isRuleOrSpecDocPath } from "../core/doc-governance.ts";
import { normalizeSessionId, SAFE_RUN_ID_RE } from "../core/paths.ts";
import { deliveryGaps, formatDecision, runProgress, stepReviewStatus } from "../core/deliverable.ts";
import { collectTerminalWriteSteps, collectUpstreamWriteSteps, isAwaitingWinnerSelect, isConditionallySkipped, resolveDeliverableWriteSteps, stepCommands,
  winnerLineageIds, isStepActive, isStepUnsatisfiable, isUnfinishedStep, projectRunStatus, skippedStepOutcome } from "../core/dag-graph.ts";
import type { ActionRetry, ApplyMode, CapabilityGrantOverride, DeliveryPolicy, RailsSettings, RunState, RunStatus, StepInput, StepState, TemplateName, WorkspaceDriverKind } from "../core/types.ts";
import { isRunActive, isRunOwnerAlive, pruneStaleSessionRuns, RUN_SCHEMA_VERSION } from "./run-lock.ts";
import { cleanupRunWorkspaces, ensureRunWorkspaceBaseline, releaseInternalCandidateWorkspace, resolveDisplayArtifactPaths } from "./workspace-driver.ts";
export { loadActiveRun, pruneStaleSessionRuns, runStateFilePath, saveActiveRun } from "./run-lock.ts";
export interface DecisionAnswerOptions {
  humanPrompts?: readonly string[]; reconciliationDecision?: ReconciliationDecision;
  decisionAction?: ExplicitDecisionAction;
  expectedRunId?: string; expectedRevision?: number; expectedQuestionKey?: string; allowActionRetry?: boolean;
}
export interface StartRunInputBase {
  cwd: string; launchCwd?: string; scopeDir?: string; goal: string; context?: string;
  acceptance?: readonly string[]; verify?: readonly string[]; template?: TemplateName; humanPrompts?: readonly string[];
  applyMode?: ApplyMode; autoApplySession?: string; deliveryPolicy?: DeliveryPolicy; maxConcurrency?: number;
  immutablePaths?: readonly string[]; authorizedProtectedPaths?: readonly string[]; grant?: CapabilityGrantOverride; flowName?: string; steps: StepInput[];
}
export function hasUnfinishedWork(run: RunState): boolean {
  if (run.deliveryPolicy !== "select") return run.steps.some(isUnfinishedStep);
  if (!run.selectedWinnerStepId) return true;
  const lineage = winnerLineageIds(run.steps, run.selectedWinnerStepId);
  return run.steps.some(s => lineage.has(s.id) && isUnfinishedStep(s));
}
export const isCandidateVerified = (run: RunState, expectedConfigHash?: string): boolean =>
  run.schemaVersion === RUN_SCHEMA_VERSION && !hasUnfinishedWork(run) && Boolean(run.candidateCommit)
  && run.verifiedCandidateCommit === run.candidateCommit && Boolean(run.verifiedConfigHash)
  && (!expectedConfigHash || run.verifiedConfigHash === expectedConfigHash);
export function projectSafeRunStatus(run: RunState, phase: "status" | "integrate" = "status"): RunStatus {
  const projected = projectRunStatus(run.steps, run.deliveryPolicy, run.selectedWinnerStepId);
  if (projected === "failed" && !run.steps.some(s => s.status === "failed")) {
    run.error ??= "任务有未完成的步骤，已保留隔离成果。请核对未完成项，不能直接写回部分改动。";
  }
  if (phase === "status" && projected === "ready_to_apply" && !isCandidateVerified(run)) return "paused";
  return projected;
}
export function cleanupPriorRunArtifacts(prior: RunState | null, keepRecentCompleted = false): void {
  if (!prior || !SAFE_RUN_ID_RE.test(prior.runId) || !prior.cwd) return;
  cleanupRunWorkspaces(prior, collectRunBranches(prior));
  cleanupReports(prior, keepRecentCompleted);
}
export function cleanupAfterRunStart(priors: RunState | readonly RunState[] | null, next: RunState): void {
  const list = Array.isArray(priors) ? priors : (priors ? [priors] : []);
  for (const prior of list) cleanupPriorRunArtifacts(prior, true);
  pruneStaleSessionRuns(next.cwd, next.sessionId, (stale) => cleanupPriorRunArtifacts(stale, false));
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
function normalizeLegacySteps(steps: StepState[]): void {
  for (const step of steps) {
    if (step.mode === "action" && step.retryable === undefined) {
      step.retryable = false;
      if (step.actionLedger || step.receiptPath || externalIssue(step) || step.decision?.kind === "unconfirmed_action") step.hadExternalSideEffect = true;
    }
  }
}
export function normalizeHydratedRun(loaded: RunState): RunState {
  normalizeLegacySteps(loaded.steps);
  const hasTerminalWrites = Boolean(loaded.baseCommit) && resolveDeliverableWriteSteps(loaded).length > 0;
  if (loaded.status === "waiting_decision" && !loaded.steps.some((s) => s.status === "waiting_decision" && Boolean(s.decision))) {
    loaded.status = projectSafeRunStatus(loaded);
  }
  if (loaded.status === "ready_to_apply" && hasTerminalWrites && !isCandidateVerified(loaded)) { loaded.verifiedCandidateCommit = undefined; loaded.status = "paused"; return loaded; }
  if (isRunOwnerAlive(loaded)) return loaded;
  if (loaded.status === "applying") {
    clearRunCandidate(loaded); loaded.status = "apply_failed";
    loaded.error = "上次写回过程中断，主目录可能已部分变更，请先核对文件状态或尝试安全撤回，禁止重复写回。";
    return loaded;
  }
  let dirty = false;
  for (const s of loaded.steps) if (s.status === "running") { s.status = "paused"; dirty = true; }
  if (loaded.status === "verifying") { loaded.verifiedCandidateCommit = undefined; loaded.status = "paused"; loaded.interrupted = true; return loaded; }
  if (dirty || loaded.status === "running") {
    const p = projectSafeRunStatus(loaded);
    loaded.status = p === "running" ? "paused" : p;
    if (loaded.status === "paused") loaded.interrupted = true;
  }
  return loaded;
}
export function createInitialRunState(params: Omit<StartRunInputBase, "cwd" | "steps"> & {
  runId?: string; sessionId?: string; hostCtx?: any; repoRoot: string; launchCwd: string; isGitRepo: boolean; baseCommit?: string;
  gitBaseline?: string; workspaceDriver?: WorkspaceDriverKind; workspaceCacheDir?: string;
  steps: StepState[]; settings: RailsSettings; priorRun?: RunState | null;
}): RunState {
  const now = Date.now(), sid = normalizeSessionId(params.sessionId);
  const runId = params.runId ?? `run-${randomUUID().slice(0, 8)}`;
  const recentDeliveries = collectRecentDeliveryAnchors(params.priorRun ?? null, runId);
  const planAcc = params.acceptance?.map((a) => a.trim()).filter(Boolean), planVer = params.verify?.map((v) => v.trim()).filter(Boolean);
  const run: RunState = {
    schemaVersion: RUN_SCHEMA_VERSION, revision: 0, ownerPid: process.pid, ...(sid ? { sessionId: sid } : {}),
    runId, cwd: params.repoRoot, launchCwd: params.launchCwd, goal: params.goal.trim(),
    ...(params.context?.trim() ? { context: params.context.trim() } : {}), ...(planAcc?.length ? { acceptance: [...new Set(planAcc)] } : {}),
    ...(planVer?.length ? { verify: planVer } : {}), ...(params.template ? { template: params.template } : {}),
    applyMode: params.applyMode, autoApplySession: params.autoApplySession,
    ...(params.deliveryPolicy ? { deliveryPolicy: params.deliveryPolicy } : {}),
    ...(params.maxConcurrency ? { maxConcurrency: params.maxConcurrency } : {}),
    ...(params.immutablePaths?.length ? { immutablePaths: [...params.immutablePaths] } : {}),
    ...(params.authorizedProtectedPaths?.length ? { authorizedProtectedPaths: [...params.authorizedProtectedPaths] } : {}),
    ...(params.grant ? { grant: params.grant } : {}), ...(params.flowName ? { flowName: params.flowName } : {}),
    isGitRepo: params.isGitRepo, gitBaseline: params.gitBaseline, baseCommit: params.baseCommit, scopeDir: params.scopeDir,
    workspaceDriver: params.workspaceDriver, workspaceCacheDir: params.workspaceCacheDir,
    status: "running", steps: params.steps, spentUsd: 0,
    rigor: params.settings.rigor, createdAt: now, updatedAt: now,
    ...(recentDeliveries.length ? { recentDeliveries } : {}),
  };
  applyUserBrief(run, params.humanPrompts, params.hostCtx);
  return run;
}
export function checkUnattendedFailedResume(run: RunState | null | undefined, stepId?: string): "allow" | "exhausted" | "deny" {
  if (!run || run.status !== "failed" || run.steps.some((s) => s.status === "paused" || s.status === "waiting_decision")) return "deny";
  const targets = resumeTargets(run, true, stepId);
  if (!targets.length || targets.some((s) =>
    s.status === "paused" || requiresReconciliation(s) || (isOneShotIrreversible(s) && Boolean(s.hadExternalSideEffect)) || Boolean(blockingReceipt(run.steps, s)),
  )) return "deny";
  return run.autoResumedTurn !== undefined ? "exhausted" : "allow";
}
export function resumeTargets(run: RunState, retryFailed: boolean, stepId?: string): StepState[] {
  return targetSteps(run, stepId).filter(step =>
    step.status === "paused" || (retryFailed && (step.status === "failed" || step.status === "skipped" || step.status === "cancelled")));
}
export function resumeStep(step: StepState): void {
  if (step.status === "cancelled") {
    step.pendingReview = undefined; step.verifiedCommitSha = undefined;
    if (!step.worktreePath) { step.commitSha = undefined; step.changedFiles = []; }
  }
  if ((step.status === "failed" || step.status === "cancelled") && !step.allowConflictWorktree) step.conflictFiles = undefined;
  Object.assign(step, { status: "pending", blockedByReceipt: undefined, error: undefined, finishedAt: undefined });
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
      const whenSkip = isConditionallySkipped(step, byId);
      Object.assign(step, skippedStepOutcome(step, Date.now()), whenSkip ? { skippedByWhen: true } : {});
      changed = true;
    }
  }
}
export function failRunningSteps(run: RunState, message: string, targetStepIds?: readonly string[]): void {
  const scope = targetStepIds?.length ? new Set(targetStepIds) : null;
  for (const s of run.steps) if (s.status === "running" && (!scope || scope.has(s.id))) { s.status = "failed"; s.error = message; s.finishedAt = Date.now(); }
  if (!scope) run.error = message;
}
export function appendExtendedSteps(run: RunState, additions: readonly StepInput[], extraHumanPrompts?: readonly string[], retry?: ActionRetry, isProjectTrusted = true, ompSettings?: any): void {
  const steps = planExtendedSteps(run, additions, retry);
  if (additions.some(s => (s.mode ?? inferStepModeFromGrant(s.grant)) !== "read")) ensureRunWorkspaceBaseline(run, isProjectTrusted, ompSettings);
  const writes = additions.filter(s => (s.mode ?? inferStepModeFromGrant(s.grant)) === "write");
  applyUserBrief(run, extraHumanPrompts);
  if (writes.length) {
    if (run.status !== "verifying") releaseInternalCandidateWorkspace(run);
    run.selectedWinnerStepId = undefined;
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
  for (const step of paused) step.status = "paused";
  return paused;
}
export function markTargetStepsCancelled(run: RunState, stepId?: string): StepState[] {
  const targets = targetSteps(run, stepId);
  const changed = targets.filter(isStepActive);
  if (stepId && !changed.length) throw new Error(`步骤 "${stepId}" 已处于终态 (${targets[0]!.status})，无法取消，也不会改动既有候选成果。`);
  const finishedAt = Date.now();
  for (const step of changed) Object.assign(step, { status: "cancelled", decision: undefined, finishedAt });
  return changed;
}
function invalidateCandidateVerification(run: RunState): void {
  Object.assign(run, { verifiedCandidateCommit: undefined, verifiedConfigHash: undefined, autoApplyHoldReason: undefined, autoApplyHoldKind: undefined, previewedCandidateSig: undefined });
}
export function clearRunCandidate(run: RunState): void {
  invalidateCandidateVerification(run);
  Object.assign(run, { conflictSources: undefined, candidateCommit: undefined, candidateBranch: undefined, candidateWorktree: undefined, pendingIntegratedReview: undefined });
  if (run.status !== "applying") { run.integratedReview = undefined; run.integratedVerifyRuns = undefined; }
}
export class RunLaunchConflictError extends Error {}
export function assertCanStartNewRun(existing: RunState | null): void {
  if (isRunActive(existing)) throw new RunLaunchConflictError(`当前项目已有进行中的任务计划 (${existing!.runId})，请先查看、回答、恢复或取消后再启动新计划。`);
  if (existing?.status === "ready_to_apply") throw new RunLaunchConflictError(`当前项目有待确认写回的成果 (${existing.runId})，请先 preview/apply 落盘或 discard 放弃后再启动新计划，避免丢失未应用改动。`);
  if (existing?.status === "apply_failed") throw new RunLaunchConflictError(`当前项目上次写回中断 (${existing.runId})，请先核对主目录改动状态或撤回/取消后再启动新计划。`);
}
export function resolveWaitingDecisionStep(run: RunState, stepId: string): StepState {
  const { waiting } = runProgress(run);
  if (!stepId && waiting.length > 1) throw new Error(`当前有 ${waiting.length} 个步骤同时等待拍板（${waiting.map((s) => s.id).join(", ")}），请指定 stepId。`);
  const target = stepId ? waiting.find(s => s.id === stepId) : waiting[0];
  if (!target) throw new Error(`未找到等待拍板的步骤 "${stepId || "(default)"}"。`);
  return target;
}
export function applyStepDecisionAnswer(
  run: RunState, target: StepState, answer: string, allowActionRetry?: boolean, verified?: ReconciliationDecision,
  decisionAction?: ExplicitDecisionAction,
): "resumed" | "cancelled" | "cancel_run" | "still_waiting" {
  const reply = interpretDecision(target, answer, allowActionRetry, verified, decisionAction);
  if (!reply) {
    target.decision!.askedAt = Math.max(Date.now(), target.decision!.askedAt + 1);
    return "still_waiting";
  }
  const record = { ...target.decision!, answer: reply.text, answeredAt: Date.now() };
  target.decisionHistory = [...(target.decisionHistory ?? []), record];
  target.decision = undefined;
  syncRunContract(run);
  if (reply.action === "cancel_run") return "cancel_run";
  if (reply.action === "cancel_step") {
    target.status = "cancelled"; target.finishedAt = Date.now();
    markUnsatisfiableRunSteps(run); run.status = projectSafeRunStatus(run);
    return "cancelled";
  }
  const allowRetry = Boolean(allowActionRetry || reply.retry);
  if (reply.held && reply.confirmed && !allowRetry) {
    Object.assign(target, {
      answer: reply.text, status: "passed", finishedAt: Date.now(),
      externalOutcomeUnconfirmed: false, lastExternalFailed: undefined, actionLedger: undefined, hadExternalSideEffect: true,
      summary: target.summary?.trim() || `${target.title}：用户已核实外部生效（直接标记完成，未重复执行）。`,
    });
  } else {
    target.answer = reply.text;
    target.status = "pending";
    if (reply.held || allowRetry) {
      Object.assign(target, {
        externalOutcomeUnconfirmed: false, lastExternalFailed: undefined, actionLedger: undefined,
        hadExternalSideEffect: false, ...(allowRetry ? { repair: undefined } : {}),
      });
    }
  }
  const released = resumeTargets(run, true).filter(s => releasedByReceipt(run.steps, s, target));
  released.forEach(resumeStep);
  run.ownerPid = process.pid; run.status = "running";
  return "resumed";
}
const selectableWinnerSteps = (run: RunState): StepState[] =>
  collectTerminalWriteSteps(run.steps).filter((s) => !run.baseCommit || Boolean(s.worktreePath));
export function resolveSelectableWinner(run: RunState, stepId: string): StepState {
  if (run.deliveryPolicy !== "select") throw new Error('当前计划未启用竞优模式（deliveryPolicy="select"），无需选定胜出分支。');
  if (run.steps.some(isStepActive)) throw new Error("竞优分支尚未全部结束，请等待各路完成后再选定胜出分支。");
  const candidates = selectableWinnerSteps(run);
  if (!candidates.length) throw new Error("当前没有可供晋升的已通过写分支。");
  const direct = candidates.find(s => s.id === stepId);
  if (direct) return direct;
  const target = run.steps.find(s => s.id === stepId && s.status === "passed");
  if (target) {
    const up = collectUpstreamWriteSteps(target, run.steps).filter(u => candidates.some(c => c.id === u.id));
    if (up.length === 1) return up[0]!;
  }
  throw new Error(`步骤 "${stepId}" 不是可晋升的已通过竞优分支；可选：${candidates.map(c => c.id).join(", ")}。`);
}
export const needsCandidateVerificationOrRebuild = (run: RunState, expectedConfigHash?: string): boolean => {
  if (!run.baseCommit || run.steps.some(isStepActive)) return false;
  if (resolveDeliverableWriteSteps(run).length > 0 && !isCandidateVerified(run, expectedConfigHash)) return true;
  return run.status === "paused" && run.candidateCommit === run.baseCommit;
};
const isSupersededPreMergeWrite = (run: RunState, step: StepState): boolean => {
  if (run.deliveryPolicy === "select" && run.selectedWinnerStepId && step.mode === "write") {
    return !winnerLineageIds(run.steps, run.selectedWinnerStepId).has(step.id);
  }
  return step.mode === "write" && Boolean(run.integratedReview) && run.steps.filter((s) => s.mode === "write" && s.status === "passed").length > 1;
};
function stepUnverifiedNotes(step: StepState, skipDeliveryGaps = false): string[] {
  const risk = externalWarning(step);
  const notes = !skipDeliveryGaps && step.status === "passed" ? deliveryGaps(step) : [];
  return risk ? [risk, ...notes] : notes;
}
export function collectRunUnverifiedNotes(run: RunState): string[] {
  const seen = new Set<string>(), out: string[] = [];
  const push = (label: string, note: string) => {
    const key = note.trim().toLowerCase();
    if (key && !seen.has(key)) { seen.add(key); out.push(`[${label}] ${note}`); }
  };
  for (const s of run.steps) for (const note of stepUnverifiedNotes(s, isSupersededPreMergeWrite(run, s))) push(s.title, note);
  for (const item of run.integratedReview?.unverified ?? []) push("集成复核", item);
  return out;
}
export function assertRunMutable(run: RunState | null, verb: string, options: { blockCompleted?: boolean; allowApplyFailed?: boolean } | boolean = true): RunState {
  if (!run) throw new Error(`当前项目没有可${verb}的任务计划。`);
  const s = run.status, blockCompleted = typeof options === "boolean" ? options : (options.blockCompleted ?? true);
  const blockApplyFailed = typeof options === "boolean" ? true : !options.allowApplyFailed;
  if (s === "applied" || s === "applying" || s === "cancelled" || (blockApplyFailed && s === "apply_failed") || ((blockCompleted || run.undone) && s === "completed")) {
    throw new Error(`任务计划已处于终态 (${s})，无法${verb}。`);
  }
  return run;
}
export const isRunTerminalOrStale = (current: RunState | null, expected: RunState): boolean =>
  current !== expected || expected.status === "cancelled" || expected.status === "applied" || expected.status === "applying" || expected.status === "apply_failed" || expected.status === "completed";
export const SEALED_PREVIEW_NOTICE = "整单尚未通过验收，已封存的改动仅供预览，不可写回。请在就绪后重新预览确认。";
function formatAppliedOutcome(run: RunState): string {
  const f = run.appliedFiles ?? [];
  const files = f.length ? `（共 ${f.length} 个文件：${f.slice(0, 12).join(", ")}${f.length > 12 ? "…" : ""}）` : "";
  const unverified = collectRunUnverifiedNotes(run);
  const eyeNote = run.autoApplied && unverified.length ? `（含待目检项，请如实转告用户：${unverified.join("；")}）` : "";
  const ruleDocs = f.filter(isRuleOrSpecDocPath);
  const ruleNote = run.autoApplied && ruleDocs.length
    ? `（本次已更新项目规范/需求文件 [${ruleDocs.join(", ")}]：请在回复开头把新增或调整的规则、边界与默认假设逐项说清楚——`
      + "言简意赅、逻辑清晰、不压缩关键信息、不说内部黑话，便于用户按需局部修正）"
    : "";
  return run.autoApplied
    ? `已自动写回工作区${files}${eyeNote}${ruleNote}（落盘文件与刚核验的隔离快照一致，可直接按既有验证证据交付，无需重复发起校验任务）。`
    : `已按确认写回工作区${files}。`;
}
export function formatDeliveryOutcome(run: RunState): string {
  const sealed = run.candidateCommit ? ` ${SEALED_PREVIEW_NOTICE}` : "";
  if (run.status === "verifying") return "正在执行集成校验。" + SEALED_PREVIEW_NOTICE;
  if (run.status === "applying") return "正在写回工作区，请等待结果，勿重复写回。";
  if (run.status === "apply_failed") return "写回中断，部分文件可能已变更。请说明影响，先核对磁盘状态或撤回备份，勿重复写回。";
  if (run.undone) return "本次写回已撤回，文件已恢复。";
  if (run.status === "applied") return formatAppliedOutcome(run);
  if (run.status === "ready_to_apply") {
    if (!run.candidateCommit) return "整单尚未形成可写回的候选改动快照，未写回工作区，请先查状态核实。";
    if (run.autoApplyHoldKind === "conflict") {
      return `改动暂存于隔离区，因并发变更冲突或新基线复验未通过未能自动落盘（${run.autoApplyHoldReason ?? "工作区基线已变化"}），`
        + "当前快照无法直接覆盖写回，切勿向用户索要写回确认。请调 dag_apply(action=\"preview\") 并配合 read 核对当前工作区对应文件："
        + "若两侧改动兼容，直接调 dag_apply(action=\"discard\") 放弃旧快照并派新 dag_run 基于最新原件合入自动交付（无需打断用户）；仅当同一处业务含义真矛盾无法代决时，才列出两边具体差异请用户取舍。";
    }
    const why = run.autoApplyHoldReason ? `（未自动写回原因：${run.autoApplyHoldReason}）` : "";
    return `改动暂存于隔离区，尚未写回${why}；请先调 dag_apply(action="preview") 查看差异并向用户汇报，结束本轮等确认后再写回（或调 discard 放弃）。`;
  }
  if (run.status === "completed") return "本次为只读或零文件改动任务，无需写回工作区，请基于以上实际取得的结论与未核实范围用人话汇报给用户。";
  if (run.status === "waiting_decision") return `计划尚未完成，正在等待用户拍板，未写回工作区；请先向用户核实并转交答复，切勿汇报已完成。${sealed}`;
  if (run.status === "paused") {
    if (isAwaitingWinnerSelect(run)) {
      const candidates = selectableWinnerSteps(run);
      return `并行竞优分支已全部收口，尚未合并或写回工作区（可选胜出分支：${candidates.map(c => c.id).join(", ")}）。`
        + '请对比各路实测结果后调用 dag_control(action="select", stepId="<胜出步骤id>") 晋升唯一冠军（其余自动丢弃），若都不达标请调用 dag_apply(action="discard") 全部放弃。';
    }
    const why = run.error ?? run.steps.find((s) => s.status === "paused" && s.error)?.error;
    return `任务已暂停${why ? `（${why}）` : ""}，已完成成果与断点已封存保留，尚未写回工作区。恢复后按用户指定范围调用 dag_control(action="resume", stepId=...) 或 cancel（整单恢复省略 stepId，无需重跑已完成步骤）。${sealed}`;
  }
  if (run.status === "failed") {
    const passedIds = run.steps.filter((s) => s.status === "passed").map((s) => s.id);
    const failedIds = run.steps.filter((s) => s.status === "failed").map((s) => s.id);
    const exhausted = run.autoResumedTurn !== undefined;
    const partial = !exhausted && passedIds.length && failedIds.length
      ? `（已通过分支 [${passedIds.join(", ")}] 的成果快照已完整保留，可仅传 stepId="${failedIds[0]}" 调用 dag_control(action="resume") 单独重试受阻步骤，勿整单取消重做）`
      : "";
    const tail = exhausted
      ? "已自动重试 1 次仍未通过，请直接向用户汇报失败原因并等待指示（勿继续自动重试或重开新 dag_run）。"
      : `${partial}可查 dag_control(action="status") 决定 resume 重试、extend 补修，或直接开启新 dag_run。`;
    return `任务已停止（${run.error ?? "部分步骤失败"}），尚未完成交付，未写回工作区；切勿汇报已完成。`
      + "若已有可用业务结论或已通过成果，首段先用人话交付核心结论，再简明交代失败步骤、原因与影响（勿藏在底部注释）；"
      + "仅在存在 2+ 真正互斥的去向时先铺背景再用原生 ask 给出自明选项与推荐理由（绝不硬凑“原样重跑”凑数项）。"
      + `${tail}${sealed}`;
  }
  if (run.status === "cancelled") return "计划已取消，尚未完成交付，未写回任何改动。";
  return `计划仍在运行中，尚未完成交付；用户可随时补充信息、暂停或询问进展（按需查 dag_control(action="status")）。${sealed}`;
}
const formatExitCodes = (runs: StepState["verifyRuns"]) => runs.map((v) => `${v.id}=${v.exitCode}`).join(", ");
const REVIEW_LABELS = { PASS: "PASS", FAIL: "FAIL", skipped: "已跳过", not_run: "无复核记录" };
function formatStepReportLines(run: RunState, s: StepState): string[] {
  const files = s.changedFiles.length > 0 ? `，改 ${s.changedFiles.length} 个文件` : "";
  const rep = `${s.reportPath ? `，完整报告：${s.reportPath}` : ""}${s.receiptPath ? `，回执日志：${s.receiptPath}` : ""}`;
  const errLabel = s.status === "paused" ? "暂停原因" : "失败";
  const note = s.decision ? ` — 待拍板：${formatDecision(s)}` : (s.error ? ` — ${errLabel}：${s.error}` : "");
  const out = [`- ${s.title} [${s.status}${files}${rep}]${note}`];
  if (s.modelFallbackNote) out.push(`  模型回退：${s.modelFallbackNote}`);
  const review = stepReviewStatus(s);
  if (review) out.push(`  独立复核：${REVIEW_LABELS[review]}` + (s.reviewResult ? ` — ${s.reviewResult.verdict}` : ""));
  const notes = stepUnverifiedNotes(s, isSupersededPreMergeWrite(run, s));
  if (notes.length) out.push(`  待人工目检/未核验项：${notes.join("；")}`);
  if (s.status !== "passed") return out;
  if (s.verifyRuns?.length) out.push(`  命令校验：${formatExitCodes(s.verifyRuns)}`);
  else if (s.mode === "write") out.push(stepCommands(s)?.length ? "  命令校验：无执行记录" : "  命令校验：未声明命令");
  const clean = s.summary?.trim() ?? "";
  const semantic = clean ? extractSemanticSummarySection(clean) : { text: "", fromHeading: false, complete: true };
  const excerpt = semantic.text
    ? (s.reportPath ? `${semantic.text}（仅缺细节时按需 read ${s.reportPath}）` : semantic.text)
    : (s.reportPath ? `完整报告已无损落盘（按需 read ${s.reportPath}）` : "");
  if (excerpt) out.push(`  结论摘要：${excerpt}`);
  if (s.artifacts?.visual?.length) out.push(`  视觉/预览产物：${resolveDisplayArtifactPaths(run, s, s.artifacts.visual).join(", ")}`);
  if (s.artifacts?.media3d?.length) out.push(`  3D/音视频/游戏资产：${resolveDisplayArtifactPaths(run, s, s.artifacts.media3d).join(", ")}`);
  return out;
}
export function formatDeliveryReport(run: RunState): string {
  const lines = [`后台计划 ${run.runId}（${run.goal.slice(0, 48)}）· 后台步骤 ${runProgress(run).summary}（计划状态 ${run.status}）`];
  for (const s of run.steps) lines.push(...formatStepReportLines(run, s));
  if (run.integratedVerifyRuns?.length) lines.push(`集成命令退出码：${formatExitCodes(run.integratedVerifyRuns)}`);
  if (run.integratedReview) lines.push(`集成复核：${run.integratedReview.verdict}`);
  if (run.integratedReview?.unverified?.length) lines.push(`集成复核待人工目检/未核验项：${run.integratedReview.unverified.join("；")}`);
  if (run.modelFallbackNote) lines.push(`模型回退：${run.modelFallbackNote}`);
  if (run.workspaceFallbackNote) lines.push(`隔离降级：${run.workspaceFallbackNote}`);
  if (run.error) lines.push(`注意：${run.error}`);
  lines.push(formatDeliveryOutcome(run));
  return lines.join("\n");
}
export function formatStepLaneDelivery(run: RunState, step: StepState): string {
  const { summary, running, due } = runProgress(run);
  if (due.length) return `后台步骤 ${summary}。请在主会话核对并询问尚未提出的问题，勿重复追问：${due.map(formatDecision).join("；")}`;
  if (running) return `步骤「${step.title}」已结束 [${step.status}${step.reportPath ? `，报告已存档 ${step.reportPath}` : ""}]（${summary}），其余分支仍在后台运行，全部收口后会自动汇总交付；请勿提前打断用户，无需调用 dag_control(status)，直接结束本轮继续等待。`;
  if (step.status === "paused" || run.status === "paused") {
    const why = run.error ?? step.error;
    return `任务已暂停（${summary}${why ? `：${why}` : ""}），已完成成果与断点已封存保留，可从保留的现场继续。`;
  }
  return formatDeliveryReport(run);
}
