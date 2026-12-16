import { interpretDecision } from "../core/decisions.ts";
export { isStopAnswer, STOP_ANSWER_RE } from "../core/decisions.ts";
import { externalIssue, externalWarning, releasedByReceipt, syncReceiptQuestions } from "../core/receipts.ts";
export { externalIssue, externalWarning, requiresReconciliation } from "../core/receipts.ts";
import { planExtendedSteps } from "../core/templates.ts";
import { shortHash } from "../core/loop-guard.ts";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deliveryGaps, extractMarkdownToc, formatDecision, runProgress } from "../core/deliverable.ts";
import { hasSymlinkAncestor, isProtectedRepoRelPath, safeLstat } from "../core/paths.ts";
import {
  collectTerminalWriteSteps, findSupersededSiblings, stepCommands,
  isStepActive, isStepRetired, isStepUnsatisfiable, isUnfinishedStep, projectRunStatus, skippedStepOutcome,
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
export const trimSummary = (text: string): string => (text.length > MAX_SUMMARY_CHARS ? `${text.slice(0, MAX_SUMMARY_CHARS)}…` : text);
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
export function offloadMarkdownReport(
  cwd: string, runId: string, fileBase: string, text: string, threshold = MAX_SUMMARY_CHARS,
): { reportPath?: string; reportToc?: string[]; offloadError?: string } {
  if (text.length <= threshold) return {};
  if (!SAFE_RUN_ID_RE.test(runId)) return { offloadError: `runId "${runId}" 非法，无法写入完整报告。` };
  const dir = path.join(cwd, ".omp-rails", "reports", runId);
  let abs = path.join(dir, `${fileBase}.md`);
  try {
    mkdirSync(dir, { recursive: true });
    if (existsSync(abs) && readFileSync(abs, "utf8") !== text) abs = path.join(dir, `${fileBase}.${shortHash(text)}.md`);
    writeFileSync(abs, text, "utf8");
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
function normalizeLegacySteps(steps: StepState[]): void {
  for (const step of steps) {
    if (step.mode === "write" && !Array.isArray(step.omittedFiles) && (step.attempt || step.pendingReview || step.status === "passed")) {
      step.incompleteSeal = true;
    }
    if (step.mode !== "read" && step.retryable === undefined) {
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
  const { waiting } = runProgress(run);
  if (!stepId && waiting.length > 1) throw new Error(`当前有 ${waiting.length} 个步骤同时等待拍板（${waiting.map((s) => s.id).join(", ")}），请指定 stepId。`);
  const target = stepId ? waiting.find(s => s.id === stepId) : waiting[0];
  if (!target) throw new Error(`未找到等待拍板的步骤 "${stepId || "(default)"}"。`);
  return target;
}
export function applyStepDecisionAnswer(
  run: RunState, target: StepState, answer: string, allowActionRetry?: boolean,
): "resumed" | "cancelled" | "cancel_run" | "still_waiting" | "recorded" {
  const reply = interpretDecision(target, answer, allowActionRetry);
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
  const passedWrites = run.steps.filter((s) => s.mode === "write" && s.status === "passed" && !s.supersededByFirstPass);
  return passedWrites.length > 0 && Boolean(run.verify?.length || run.acceptance?.length || run.rigor === "strict") && run.status === "paused";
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
  const checks = s.verifyRuns?.length ? formatExitCodes(s.verifyRuns) : stepCommands(s)?.length ? "无执行记录" : "未声明命令";
  const missing = s.review === false || run.rigor === "fast" ? "已跳过" : "无复核记录";
  return `  命令校验：${checks}，独立复核：${s.reviewResult?.verdict ?? missing}`;
}
export function formatDeliveryReport(run: RunState): string {
  const { progress } = runProgress(run);
  const lines = [`计划完成度 ${progress}（状态：${run.status}）`];
  for (const s of run.steps) {
    const files = s.changedFiles.length > 0 ? `，改 ${s.changedFiles.length} 个文件` : "";
    const rep = `${s.reportPath ? `，完整报告：${s.reportPath}` : ""}${s.receiptPath ? `，回执日志：${s.receiptPath}` : ""}`;
    const note = s.decision ? ` — 待拍板：${formatDecision(s)}` : (s.error ? ` — 失败：${s.error}` : "");
    lines.push(`- ${s.title} [${s.status}${files}${rep}]${note}`);
    if (s.receiptResolution) lines.push(s.receiptResolution === "completed" ? "  已人工核实完成，未重放。" : "  已确认未成功，未重放。");
    const notes = stepUnverifiedNotes(s);
    if (notes.length) lines.push(`  待人工目检/未核验项：${notes.join("；")}`);
    if (s.status !== "passed" || s.supersededByFirstPass) continue;
    if (s.mode === "write") lines.push(formatWriteEvidence(run, s));
    const clean = s.summary?.trim() ?? "";
    const excerpt = clean && s.reportPath ? `${clean.slice(0, 280)}…（汇报前请先读取 ${s.reportPath}）` : clean.slice(0, 600);
    if (excerpt) lines.push(`  结论摘要：${excerpt}`);
    if (s.reportToc?.length) lines.push(`  报告目录：${s.reportToc.slice(0, 6).join(" | ")}`);
    if (s.artifacts?.visual?.length) lines.push(`  视觉/预览产物：${resolveDisplayArtifactPaths(run, s, s.artifacts.visual).join(", ")}`);
    if (s.artifacts?.media3d?.length) lines.push(`  3D/音视频/游戏资产：${resolveDisplayArtifactPaths(run, s, s.artifacts.media3d).join(", ")}`);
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
  const { progress, running, due } = runProgress(run);
  if (run.budgetPaused) return `计划已因费用上限暂停：${formatBudgetPauseQuestion(run)}（选项：继续执行 / 停止并保留已完成结果）`;
  if (due.length) return `请在主会话核对并询问尚未提出的问题，勿重复追问：${due.map(formatDecision).join("；")}`;
  if (running) return `步骤「${step.title}」阶段结束（总进度 ${progress}），其余分支仍在后台运行，请勿提前打断用户，等待汇合。`;
  if (step.status === "paused" || run.status === "paused") return `任务计划已暂停（已完成 ${progress}），保留了全部现场，随时可恢复继续。`;
  return formatDeliveryReport(run);
}
