import { planExtendedSteps } from "../core/templates.ts";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { extractMarkdownToc } from "../core/deliverable.ts";
import { hasSymlinkAncestor, isProtectedRepoRelPath, safeLstat } from "../core/paths.ts";
import {
  collectTerminalWriteSteps, findSupersededSiblings,
  isStepActive, isStepRetryable, isStepUnsatisfiable, projectRunStatus, selectFirstPassWinner,
} from "../core/dag-graph.ts";
import type { ActionRetry, ApplyMode, RailsSettings, RunState, RunStatus, StepInput, StepState, TemplateName, WorkspaceDriverKind } from "../core/types.ts";
import { isRunActive, isRunOwnerAlive, RUN_SCHEMA_VERSION, SAFE_RUN_ID_RE } from "./run-lock.ts";
import { cleanupRunWorkspaces, ensureRunWorkspaceBaseline, listWorkspaceChangedFiles, removeWorkspaceHandle, resolveSealedArtifactDetail, toProjectRelPaths } from "./workspace-driver.ts";

export {
  isActivelyOwnedElsewhere, isRunActive, isRunOwnerAlive, LIVE_RUN_OWNERS, loadActiveRun,
  RUN_SCHEMA_VERSION, runStateFilePath, saveActiveRun, StaleRunStateError, withRunLock,
} from "./run-lock.ts";
const MAX_SUMMARY_CHARS = 600, MAX_USER_BRIEF_CHARS = 1_200;
export const MAX_BUDGET_CAP_USD = 1_000;
export const STOP_ANSWER_RE = /(?:停止|停下|不继续|不用继续|不要加钱|不加钱|别加钱|不提高|不同意|拒绝|取消|算了|保留已完成|stop|cancel|abort|decline|reject|don'?t\s+continue|\bno\b)/i;
const NEGATED_STOP_RE = /(?:不|不能|不要|别|不用|不必|无须|切勿|do\s*not|don'?t)\s*(?:停止|停下|取消|放弃|中止|stop|cancel|abort)|\bno\s+problem\b/i;
const CANCEL_COMMAND_RE = /^(?:请)?(?:停止|停下|取消|终止|stop|cancel|abort)[。.!！]?$/i;
const WHOLE_RUN_CANCEL_RE = /(?:取消(?:本次|整个|全部|当前)?任务|取消整个计划|停止(?:本次|整个|当前)?任务|全部取消|cancel\s+(?:the\s+)?(?:whole\s+)?(?:run|plan|task)|abort\s+(?:run|plan|task))/i;
const ONLY_STEP_CANCEL_RE = /(?:仅取消(?:此|该|本)步骤|只取消(?:这|此|该|本)一步|cancel\s+(?:this\s+)?step\s+only)/i;
const CONFIRMED_FAILED_RE = /^(?:已确认未成功|确认失败|未成功)$/i;
const QUESTION_ANSWER_RE = /[?？](?:\s|$)|^(?:请问|是否|是不是|能否|能不能|可否|可以吗|(?:can|could|should|would|did|is|has)\b)|[吗么呢][。.!！]?$/i;
const PAUSE_ANSWER_RE = /^(?:请)?(?:先)?(?:暂停|保持暂停|稍后|稍等|先等|等等|等我|挂起|(?:pause|hold|wait)\b)|（保持暂停）$/i;
const EXPLICIT_CONFIRMED_RE = /^(?:已人工核实完成|已核实完成|已确认完成|确认完成|已完成|confirmed(?:\s+complete)?|verified(?:\s+complete)?)[。.!！]?$/i;
export const isStopAnswer = (text: string): boolean => !QUESTION_ANSWER_RE.test(text) && !NEGATED_STOP_RE.test(text) && STOP_ANSWER_RE.test(text);
export const trimSummary = (text: string): string => (text.length > MAX_SUMMARY_CHARS ? `${text.slice(0, MAX_SUMMARY_CHARS)}…` : text);
export const hasUnfinishedWork = (run: RunState): boolean =>
  run.steps.some((s) => !s.supersededByFirstPass && (s.status === "skipped" || s.status === "cancelled" || s.status === "failed"));
export const isCandidateVerified = (run: RunState, expectedConfigHash?: string): boolean =>
  run.schemaVersion === RUN_SCHEMA_VERSION && !hasUnfinishedWork(run) && Boolean(run.candidateCommit)
  && run.verifiedCandidateCommit === run.candidateCommit && Boolean(run.verifiedConfigHash)
  && (!expectedConfigHash || run.verifiedConfigHash === expectedConfigHash);
export function projectSafeRunStatus(run: RunState): RunStatus {
  const projected = projectRunStatus(run.steps, run.budgetPaused === true);
  return projected === "ready_to_apply" && !isCandidateVerified(run) ? "paused" : projected;
}
export function offloadMarkdownReport(
  cwd: string, runId: string, fileBase: string, text: string, threshold = MAX_SUMMARY_CHARS,
): { reportPath?: string; reportToc?: string[]; offloadError?: string } {
  if (text.length <= threshold) return {};
  if (!SAFE_RUN_ID_RE.test(runId)) return { offloadError: `runId "${runId}" 非法，无法写入完整报告。` };
  const abs = path.join(cwd, ".omp-rails", "reports", runId, `${fileBase}.md`);
  try {
    mkdirSync(path.dirname(abs), { recursive: true }); writeFileSync(abs, text, "utf8");
    const toc = extractMarkdownToc(text);
    return { reportPath: abs, ...(toc.length > 0 ? { reportToc: toc } : {}) };
  } catch (err) { return { offloadError: `无法写入完整报告 (${abs}): ${err instanceof Error ? err.message : String(err)}` }; }
}
export function applyUserBrief(run: RunState, humanPrompts?: readonly string[]): void {
  const fresh = (humanPrompts ?? []).map((p) => p.trim()).filter(Boolean);
  if (fresh.length === 0) return;
  const block = fresh.length === 1 ? fresh[0]! : fresh.map((p, i) => `[${i + 1}] ${p}`).join("\n\n");
  const prev = run.userBriefPath ? readFileSync(run.userBriefPath, "utf8").trim() : run.userBrief?.trim();
  const combined = prev ? `${prev}\n\n--- Follow-up user input ---\n${block}` : block;
  const off = offloadMarkdownReport(run.cwd, run.runId, "_user-brief", combined, MAX_USER_BRIEF_CHARS);
  if (off.offloadError) throw new Error(off.offloadError);
  if (off.reportPath) {
    run.userBriefPath = off.reportPath;
    run.userBrief = `${combined.slice(0, 600)}\n…(omitted ${combined.length - MAX_USER_BRIEF_CHARS} chars; read full verbatim file above)…\n${combined.slice(-600)}`;
  } else { run.userBriefPath = undefined; run.userBrief = combined.slice(0, MAX_USER_BRIEF_CHARS); }
}
export function offloadStepSummary(run: RunState, step: StepState, text: string): { summary: string; offloadError?: string } {
  step.reportPath = undefined; step.reportToc = undefined;
  const off = offloadMarkdownReport(run.cwd, run.runId, step.id.replace(/[^a-zA-Z0-9_-]/g, "_"), text, MAX_SUMMARY_CHARS);
  if (off.reportPath) { step.reportPath = off.reportPath; step.reportToc = off.reportToc; return { summary: `${text.slice(0, MAX_SUMMARY_CHARS)}…\n[完整报告: ${off.reportPath}]` }; }
  return { summary: trimSummary(text), ...(off.offloadError ? { offloadError: off.offloadError } : {}) };
}
export function cleanupPriorRunArtifacts(prior: RunState | null): void {
  if (!prior || !SAFE_RUN_ID_RE.test(prior.runId) || !prior.cwd) return;
  cleanupRunWorkspaces(prior, collectRunBranches(prior));
  rmSync(path.join(prior.cwd, ".omp-rails", "reports", prior.runId), { recursive: true, force: true });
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
export function normalizeHydratedRun(loaded: RunState): RunState {
  for (const step of loaded.steps) if (step.mode !== "read" && step.retryable === undefined) {
    step.retryable = false;
    if (step.actionLedger || step.receiptPath || externalIssue(step) || step.decision?.kind === "unconfirmed_action") step.hadExternalSideEffect = true;
  }
  for (const step of loaded.steps) {
    if (!step.supersededByFirstPass || step.status !== "failed" || !step.conflictFiles?.length || step.conflictSources) continue;
    step.supersededByFirstPass = false;
    step.supersededByFirstPass = loaded.steps.some((race) => race.winnerStepId && findSupersededSiblings(race, loaded.steps).includes(step));
  }
  const hasTerminalWrites = Boolean(loaded.baseCommit) && collectTerminalWriteSteps(loaded.steps).length > 0;
  if (loaded.status === "ready_to_apply" && hasTerminalWrites && !isCandidateVerified(loaded)) { loaded.verifiedCandidateCommit = undefined; loaded.status = "paused"; return loaded; }
  if (isRunOwnerAlive(loaded)) return loaded;
  if (loaded.status === "applying") {
    clearRunCandidate(loaded); loaded.status = "apply_failed";
    loaded.error = "上次写回过程中断，主目录可能已部分变更，请先核对文件状态或尝试安全撤回，禁止重复写回。";
    return loaded;
  }
  let dirty = false;
  for (const s of loaded.steps) if (s.status === "running") { s.status = "paused"; dirty = true; }
  if (loaded.status === "verifying") { loaded.verifiedCandidateCommit = undefined; loaded.status = "paused"; return loaded; }
  if (dirty || loaded.status === "running") { const p = projectSafeRunStatus(loaded); loaded.status = p === "running" ? "paused" : p; }
  return loaded;
}
export function createInitialRunState(params: {
  runId?: string; repoRoot: string; launchCwd: string; isGitRepo: boolean; baseCommit?: string;
  gitBaseline?: string; workspaceDriver?: WorkspaceDriverKind; workspaceCacheDir?: string; scopeDir?: string; isCowVolume?: boolean;
  goal: string; context?: string; acceptance?: readonly string[]; verify?: readonly string[];
  template?: TemplateName; applyMode?: ApplyMode; autoApplySession?: string; humanPrompts?: readonly string[];
  steps: StepState[]; settings: RailsSettings;
}): RunState {
  const now = Date.now(), planAcc = params.acceptance?.map((a) => a.trim()).filter(Boolean), planVer = params.verify?.map((v) => v.trim()).filter(Boolean);
  const run: RunState = {
    schemaVersion: RUN_SCHEMA_VERSION, revision: 0, ownerPid: process.pid,
    runId: params.runId ?? `run-${randomUUID().slice(0, 8)}`, cwd: params.repoRoot, launchCwd: params.launchCwd, goal: params.goal.trim(),
    ...(params.context?.trim() ? { context: params.context.trim() } : {}), ...(planAcc?.length ? { acceptance: [...new Set(planAcc)] } : {}),
    ...(planVer?.length ? { verify: planVer } : {}), ...(params.template ? { template: params.template } : {}),
    applyMode: params.applyMode, autoApplySession: params.autoApplySession,
    isGitRepo: params.isGitRepo, gitBaseline: params.gitBaseline, baseCommit: params.baseCommit, scopeDir: params.scopeDir,
    workspaceDriver: params.workspaceDriver, workspaceCacheDir: params.workspaceCacheDir, isCowVolume: params.isCowVolume,
    status: "running", steps: params.steps, spentUsd: 0, maxCostUsd: params.settings.maxCostUsd,
    rigor: params.settings.rigor, createdAt: now, updatedAt: now,
  };
  applyUserBrief(run, params.humanPrompts);
  return run;
}
export function reactivateStepsForResume(run: RunState, retryFailed: boolean, liveStepIds?: ReadonlySet<string>): number {
  let reactivated = 0;
  for (const step of run.steps) {
    if (step.supersededByFirstPass || liveStepIds?.has(step.id)) continue;
    if (step.status === "paused" || step.status === "running") { step.status = "pending"; step.error = undefined; reactivated += 1; }
    else if (retryFailed && (step.status === "failed" || step.status === "skipped")) {
      step.status = "pending"; step.error = undefined; if (!step.allowConflictWorktree) step.conflictFiles = undefined; reactivated += 1;
    }
  }
  return reactivated;
}
export function markUnsatisfiableRunSteps(run: RunState): void {
  const byId = new Map(run.steps.map((s) => [s.id, s]));
  let changed = true;
  while (changed) {
    changed = false;
    for (const step of run.steps) if (isStepUnsatisfiable(step, byId)) { step.status = "skipped"; step.finishedAt = Date.now(); changed = true; }
  }
}
export function applyBudgetExceededPause(run: RunState): boolean {
  if (run.maxCostUsd <= 0 || run.spentUsd < run.maxCostUsd || !run.steps.some((s) => s.status === "pending")) return false;
  run.budgetPaused = true;
  for (const s of run.steps) if (s.status === "pending") { s.status = "paused"; s.pausedByBudget = true; }
  run.status = projectRunStatus(run.steps, true);
  return true;
}
export function markFirstPassSuperseded(run: RunState, readyStep: StepState): string[] {
  if (readyStep.join !== "first_pass") return [];
  const winner = selectFirstPassWinner(readyStep, run.steps);
  if (!winner) return [];
  readyStep.winnerStepId = winner.id;
  const toAbort: string[] = [];
  for (const sib of findSupersededSiblings(readyStep, run.steps)) {
    sib.supersededByFirstPass = true;
    if (isStepActive(sib)) { sib.status = "skipped"; sib.finishedAt = Date.now(); toAbort.push(sib.id); }
  }
  return toAbort;
}
export function markBudgetStoppedSteps(run: RunState): void {
  for (const s of run.steps) if (s.status === "paused" || s.status === "pending") { s.status = "skipped"; s.pausedByBudget = undefined; s.finishedAt = Date.now(); }
}
export function failRunningSteps(run: RunState, message: string, targetStepIds?: readonly string[]): void {
  const scope = targetStepIds?.length ? new Set(targetStepIds) : null;
  for (const s of run.steps) if (s.status === "running" && (!scope || scope.has(s.id))) { s.status = "failed"; s.error = message; s.finishedAt = Date.now(); }
  if (!scope) run.error = message;
}
function restrictExtendedWrites(run: RunState, writes: readonly StepInput[]): void {
  ensureRunWorkspaceBaseline(run);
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
  const writes = additions.filter(s => s.mode === "write");
  if (writes.length) restrictExtendedWrites(run, writes);
  applyUserBrief(run, extraHumanPrompts);
  run.steps = steps;
  if (run.status !== "verifying" && run.candidateBranch?.includes("_internal/")) removeWorkspaceHandle(run, run.candidateWorktree, run.candidateBranch);
  clearRunCandidate(run); run.error = undefined; run.ownerPid = process.pid; run.status = "running";
}
export function markTargetStepsPaused(run: RunState, stepId?: string): StepState[] {
  const targets = stepId ? run.steps.filter((s) => s.id === stepId) : run.steps;
  if (stepId && targets.length === 0) throw new Error(`未找到步骤 "${stepId}"。`);
  const paused: StepState[] = [];
  for (const step of targets) if (step.status === "running" || step.status === "pending") { step.status = "paused"; step.pausedByBudget = false; paused.push(step); }
  return paused;
}
export function assertCancellableRun(run: RunState | null, stepId?: string): RunState {
  if (!run) throw new Error("当前项目没有可取消的任务计划。");
  const s = run.status;
  if (s === "applied" || s === "applying" || s === "completed" || s === "cancelled" || (stepId && s === "apply_failed")) throw new Error(`任务计划已处于终态 (${s})，无法取消。`);
  return run;
}
export function markTargetStepsCancelled(run: RunState, stepId?: string): StepState[] {
  const targets = stepId ? run.steps.filter((s) => s.id === stepId) : run.steps;
  if (stepId && targets.length === 0) throw new Error(`未找到步骤 "${stepId}"。`);
  const now = Date.now(), changed: StepState[] = [];
  for (const step of targets) if (isStepActive(step)) { step.status = "cancelled"; step.finishedAt = now; changed.push(step); }
  if (stepId && changed.length === 0) throw new Error(`步骤 "${stepId}" 已处于终态 (${targets[0]!.status})，无法取消，也不会改动既有候选成果。`);
  return changed;
}
export function clearRunCandidate(run: RunState): void {
  run.conflictSources = undefined;
  run.candidateCommit = undefined; run.verifiedCandidateCommit = undefined; run.verifiedConfigHash = undefined;
  run.candidateBranch = undefined; run.candidateWorktree = undefined; run.pendingIntegratedReview = undefined; run.autoApplyHoldReason = undefined;
  if (run.status !== "applying") { run.integratedReview = undefined; run.integratedVerifyRuns = undefined; }
}
export function assertCanStartNewRun(existing: RunState | null): void {
  if (isRunActive(existing)) throw new Error(`当前项目已有进行中的任务计划 (${existing!.runId})，请先查看、回答、恢复或取消后再启动新计划。`);
  if (existing?.status === "ready_to_apply") throw new Error(`当前项目有待确认写回的成果 (${existing.runId})，请先 preview/apply 落盘或 discard 放弃后再启动新计划，避免丢失未应用改动。`);
  if (existing?.status === "apply_failed") throw new Error(`当前项目上次写回中断 (${existing.runId})，请先核对主目录改动状态或撤回/取消后再启动新计划。`);
}
export function resolveWaitingDecisionStep(run: RunState, stepId: string): StepState {
  const waiting = run.steps.filter((s) => s.status === "waiting_decision");
  if (!stepId && waiting.length > 1) throw new Error(`当前有 ${waiting.length} 个步骤同时等待拍板（${waiting.map((s) => s.id).join(", ")}），请指定 stepId。`);
  const target = stepId ? run.steps.find((s) => s.id === stepId) : waiting[0];
  if (!target || target.status !== "waiting_decision") throw new Error(`未找到等待拍板的步骤 "${stepId || "(default)"}"。`);
  return target;
}
function resolveOptionAnswer(answer: string, opts?: readonly string[]): string {
  const t = answer.trim(), idx = opts?.length && /^\d+$/.test(t) ? Number(t) - 1 : -1;
  return idx >= 0 && idx < opts!.length ? opts![idx]!.trim() : t;
}
export function externalIssue(step: StepState): "unknown" | "hold" | "retry" | "review" | undefined {
  const ledger = step.actionLedger;
  if (step.externalOutcomeUnconfirmed || ledger?.unmatched || ledger?.inFlight.length) return "unknown";
  if (!step.lastExternalFailed && !ledger?.failedCalls.length) return;
  if (step.mode !== "action" || !isStepRetryable(step) || !ledger) return "hold";
  if (step.hadExternalSideEffect && !ledger.failuresSafe) return "hold";
  if (ledger.succeededCalls) return step.lastExternalFailed === false ? "review" : "hold";
  return "retry";
}
export function requiresReconciliation(step: StepState): boolean {
  const issue = externalIssue(step);
  return issue ? issue !== "retry" : Boolean(step.hadExternalSideEffect || step.actionLedger?.succeededCalls);
}
export function applyStepDecisionAnswer(
  run: RunState, target: StepState, answer: string, allowActionRetry?: boolean,
): "resumed" | "cancelled" | "cancel_run" | "still_waiting" {
  const opts = target.decision!.options, resolved = resolveOptionAnswer(answer, opts), notNegated = !NEGATED_STOP_RE.test(resolved);
  const record = () => {
    const rec = { question: target.decision!.question, ...(opts?.length ? { options: opts } : {}), answer: resolved, answeredAt: Date.now() };
    target.decisionHistory = [...(target.decisionHistory ?? []), rec];
  };
  const held = target.decision!.kind === "unconfirmed_action" || Boolean(externalIssue(target));
  const wait = () => {
    target.decision!.askedAt = Math.max(Date.now(), target.decision!.askedAt + 1);
    return "still_waiting" as const;
  };
  if (QUESTION_ANSWER_RE.test(resolved) || PAUSE_ANSWER_RE.test(resolved)) return wait();
  if (notNegated && (WHOLE_RUN_CANCEL_RE.test(resolved) || CANCEL_COMMAND_RE.test(resolved) || (held && CONFIRMED_FAILED_RE.test(resolved)))) {
    record(); target.decision = undefined; return "cancel_run";
  }
  if (notNegated && ONLY_STEP_CANCEL_RE.test(resolved)) {
    record(); target.decision = undefined; target.status = "cancelled"; target.finishedAt = Date.now();
    markUnsatisfiableRunSteps(run); run.status = projectSafeRunStatus(run);
    return "cancelled";
  }
  const confirmed = EXPLICIT_CONFIRMED_RE.test(resolved);
  if (held && !allowActionRetry && !confirmed) return wait();
  record();
  target.answer = resolved; target.decision = undefined;
  target.status = "pending";
  if (held || allowActionRetry) {
    target.externalOutcomeUnconfirmed = false;
    target.lastExternalFailed = undefined;
    target.actionLedger = undefined;
    target.hadExternalSideEffect = !allowActionRetry || confirmed;
  }
  run.ownerPid = process.pid; run.status = "running";
  return "resumed";
}
export const needsCandidateVerificationOrRebuild = (run: RunState, expectedConfigHash?: string): boolean => {
  if (!run.baseCommit || run.steps.some(isStepActive)) return false;
  if (collectTerminalWriteSteps(run.steps).length > 0 && !isCandidateVerified(run, expectedConfigHash)) return true;
  const passedWrites = run.steps.filter((s) => s.mode === "write" && s.status === "passed" && !s.supersededByFirstPass);
  return passedWrites.length > 0 && Boolean(run.verify?.length || run.acceptance?.length || run.rigor === "strict") && run.status === "paused";
};
export function collectRunUnverifiedNotes(run: RunState): string[] {
  const out: string[] = [];
  for (const s of run.steps) if (s.status === "passed" && !s.supersededByFirstPass && s.reviewResult?.unverified?.length) for (const item of s.reviewResult.unverified) out.push(`[${s.title}] ${item}`);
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
    if (hasSealedRef) {
      const sealed = resolveSealedArtifactDetail(run, step, p);
      return sealed?.path ? `${display[i]} (${sealed.path})` : (sealed?.unavailableReason ? `${display[i]}（不可预览：${sealed.unavailableReason}）` : display[i]!);
    }
    if (!fallbackBase || isProtectedRepoRelPath(p) || hasSymlinkAncestor(fallbackBase, p)) return display[i]!;
    const abs = path.join(fallbackBase, p);
    return safeLstat(abs)?.isFile() ? `${display[i]} (${abs})` : display[i]!;
  });
}
export function assertRunMutable(run: RunState | null, verb: string, blockCompleted = true): RunState {
  if (!run) throw new Error(`当前项目没有可${verb}的任务计划。`);
  const s = run.status;
  if (s === "applied" || s === "applying" || s === "apply_failed" || s === "cancelled" || ((blockCompleted || run.undone) && s === "completed")) throw new Error(`任务计划已处于终态 (${s})，无法${verb}。`);
  return run;
}
export function applyBudgetContinue(run: RunState, newMaxCostUsd: number): void {
  if (!Number.isFinite(newMaxCostUsd) || newMaxCostUsd <= run.spentUsd || newMaxCostUsd > MAX_BUDGET_CAP_USD) {
    throw new Error(`新的总预算上限无效（须大于已用 $${run.spentUsd.toFixed(3)} 且不超过 $${MAX_BUDGET_CAP_USD}）。`);
  }
  run.budgetPaused = false; run.budgetStopped = false; run.maxCostUsd = newMaxCostUsd;
  for (const s of run.steps) if (s.status === "paused" && s.pausedByBudget !== false) { s.status = "pending"; s.pausedByBudget = undefined; }
  run.status = "running";
}
export const isRunTerminalOrStale = (current: RunState | null, expected: RunState): boolean =>
  current !== expected || expected.status === "cancelled" || expected.status === "applied" || expected.status === "applying" || expected.status === "apply_failed" || expected.status === "completed";
export function formatBudgetPauseQuestion(run: RunState): string {
  const nextCap = computeSuggestedBudgetCap(run);
  return `本次任务累计费用已达约 $${run.spentUsd.toFixed(3)}（原上限 $${run.maxCostUsd.toFixed(2)}），是否将本次总预算上限提高到 $${nextCap.toFixed(2)} 继续（已在途调用仍可能产生费用）？`;
}
function formatDeliveryOutcome(run: RunState): string | null {
  if (run.status === "verifying") return "候选改动正在执行集成校验，请等待校验通过后再预览或写回工作区。";
  if (run.undone) return "本次写回已撤回，文件已恢复。";
  if (run.status === "applied") {
    const f = run.appliedFiles ?? [];
    const files = f.length ? `（共 ${f.length} 个文件：${f.slice(0, 12).join(", ")}${f.length > 12 ? "…" : ""}）` : "";
    return run.autoApplied ? `已自动写回工作区${files}，可说“撤回刚才的改动”尝试还原。` : `已按确认写回工作区${files}。`;
  }
  if (run.status === "ready_to_apply" && run.candidateCommit) {
    const why = run.autoApplyHoldReason ? `（未自动写回原因：${run.autoApplyHoldReason}）` : "";
    return `改动暂存于隔离区待确认${why}；请调用 dag_apply(action="preview") 查看改动摘要并征得用户确认后再写回工作区。`;
  }
  if (run.status === "completed") return "本次为只读或零文件改动任务，无需写回工作区，请基于以上实际取得的结论与未核实范围用人话汇报给用户。";
  return null;
}
const formatExitCodes = (runs: StepState["verifyRuns"]) => runs.map((v) => `${v.id}=${v.exitCode}`).join(", ");
function formatWriteEvidence(run: RunState, s: StepState): string {
  const checks = s.verifyRuns?.length ? formatExitCodes(s.verifyRuns) : s.verify?.length ? "无执行记录" : "未声明命令";
  const missing = s.review === false || run.rigor === "fast" ? "已跳过" : "无复核记录";
  return `  命令校验：${checks}，独立复核：${s.reviewResult?.verdict ?? missing}`;
}
export function formatDeliveryReport(run: RunState): string {
  const done = run.steps.filter((s) => s.status === "passed").length;
  const lines = [`计划完成度 ${done}/${run.steps.length}（状态：${run.status}）`];
  for (const s of run.steps) {
    const files = s.changedFiles.length > 0 ? `，改 ${s.changedFiles.length} 个文件` : "";
    const rep = `${s.reportPath ? `，完整报告：${s.reportPath}` : ""}${s.receiptPath ? `，回执日志：${s.receiptPath}` : ""}`;
    const note = s.decision ? ` — 待拍板：${s.decision.question}` : (s.error ? ` — 失败：${s.error}` : "");
    lines.push(`- ${s.title} [${s.status}${files}${rep}]${note}`);
    if (s.status !== "passed" || s.supersededByFirstPass) continue;
    if (s.mode === "write") lines.push(formatWriteEvidence(run, s));
    const clean = s.summary?.trim() ?? "";
    const excerpt = clean && s.reportPath ? `${clean.slice(0, 280)}…（汇报前请先读取 ${s.reportPath}）` : clean.slice(0, 600);
    if (excerpt) lines.push(`  结论摘要：${excerpt}`);
    if (s.reportToc?.length) lines.push(`  报告目录：${s.reportToc.slice(0, 6).join(" | ")}`);
    if (s.artifacts?.visual?.length) lines.push(`  视觉/预览产物：${resolveDisplayArtifactPaths(run, s, s.artifacts.visual).join(", ")}`);
    if (s.artifacts?.media3d?.length) lines.push(`  3D/音视频/游戏资产：${resolveDisplayArtifactPaths(run, s, s.artifacts.media3d).join(", ")}`);
    if (s.reviewResult?.unverified?.length) lines.push(`  待人工目检/未核验项：${s.reviewResult.unverified.join("；")}`);
  }
  if (run.integratedVerifyRuns?.length) lines.push(`集成命令退出码：${formatExitCodes(run.integratedVerifyRuns)}`);
  if (run.integratedReview) lines.push(`集成复核：${run.integratedReview.verdict}`);
  if (run.integratedReview?.unverified?.length) lines.push(`集成复核待人工目检/未核验项：${run.integratedReview.unverified.join("；")}`);
  if (run.budgetPaused) lines.push(`待拍板（预算上限）：${formatBudgetPauseQuestion(run)} 选项：继续执行 / 停止并保留已完成结果`);
  if (run.error) lines.push(`注意：${run.error}`);
  const tail = formatDeliveryOutcome(run);
  if (tail) lines.push(tail);
  return lines.join("\n");
}
export function formatStepLaneDelivery(run: RunState, step: StepState): string {
  const done = run.steps.filter((s) => s.status === "passed").length;
  const running = run.steps.filter((s) => s.status === "running").length;
  if (running > 0) {
    const label = step.status === "waiting_decision" ? "已搁置待收口汇总" : `状态：${step.status}`;
    return `步骤「${step.title}」阶段结束（${label}，总进度 ${done}/${run.steps.length}，其余分支仍在后台运行，请勿提前打断用户，等待汇合）。`;
  }
  if (run.budgetPaused) return `计划已因费用上限暂停：${formatBudgetPauseQuestion(run)}（选项：继续执行 / 停止并保留已完成结果）`;
  if (step.status === "waiting_decision" && step.decision) {
    const opts = step.decision.options?.length ? `（选项：${step.decision.options.join(" / ")}）` : "";
    return `步骤「${step.title}」遇到硬阻塞待拍板：${step.decision.question}${opts}`;
  }
  if (step.status === "paused" || run.status === "paused") return `任务计划已暂停（已完成 ${done}/${run.steps.length}），保留了全部现场，随时可恢复继续。`;
  return formatDeliveryReport(run);
}
