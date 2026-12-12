import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  buildDagSteps, collectTerminalWriteSteps, extendDagSteps, findSupersededSiblings,
  isStepUnsatisfiable, projectRunStatus, selectFirstPassWinner,
} from "../core/dag-graph.ts";
import type { RailsSettings, RunState, StepInput, StepState, TemplateName } from "../core/types.ts";
import { cleanupRunWorktrees, inspectGitRepo } from "./worktree.ts";

const RUN_FILE_REL = ".omp-rails/active-run.json";
const MAX_SUMMARY_CHARS = 600;
const SAFE_RUN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const RUN_SCHEMA_VERSION = 2;

export const LIVE_RUN_OWNERS = new Set<string>();

export function isRunOwnerAlive(run: RunState): boolean {
  if (LIVE_RUN_OWNERS.has(run.runId)) return true;
  const pid = run.ownerPid;
  if (!pid || pid <= 0 || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (err: any) { return err?.code === "EPERM"; }
}

export function isActivelyOwnedElsewhere(run: RunState): boolean {
  return (run.status === "running" || run.status === "verifying") && isRunOwnerAlive(run);
}

export const trimSummary = (text: string): string => (text.length > MAX_SUMMARY_CHARS ? `${text.slice(0, MAX_SUMMARY_CHARS)}…` : text);

export function offloadStepSummary(run: RunState, step: StepState, text: string): string {
  step.reportPath = undefined;
  if (text.length <= MAX_SUMMARY_CHARS || !SAFE_RUN_ID_RE.test(run.runId)) return trimSummary(text);
  const safeId = step.id.replace(/[^a-zA-Z0-9_-]/g, "_");
  const abs = path.join(run.cwd, ".omp-rails", "reports", run.runId, `${safeId}.md`);
  try {
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, text, "utf8");
    step.reportPath = abs;
    return `${text.slice(0, MAX_SUMMARY_CHARS)}…\n[完整报告: ${abs}]`;
  } catch {
    return trimSummary(text);
  }
}

export function cleanupPriorRunArtifacts(prior: RunState | null): void {
  if (!prior || !SAFE_RUN_ID_RE.test(prior.runId) || !prior.cwd) return;
  if (prior.isGitRepo) cleanupRunWorktrees(prior.cwd, prior.runId, collectRunBranches(prior));
  rmSync(path.join(prior.cwd, ".omp-rails", "reports", prior.runId), { recursive: true, force: true });
}

export const runStateFilePath = (repoRoot: string): string => path.join(repoRoot, RUN_FILE_REL);

export function loadActiveRun(cwd: string): RunState | null {
  const repo = inspectGitRepo(cwd);
  const file = runStateFilePath(repo.root);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as RunState;
    if (!parsed || typeof parsed.runId !== "string" || !SAFE_RUN_ID_RE.test(parsed.runId) || !Array.isArray(parsed.steps)) return null;
    if (typeof parsed.cwd !== "string" || path.resolve(parsed.cwd) !== path.resolve(repo.root)) return null;
    parsed.cwd = repo.root;
    return parsed;
  } catch {
    return null;
  }
}

export function saveActiveRun(run: RunState, options?: { replaceExisting?: boolean }): void {
  const file = runStateFilePath(run.cwd);
  if (existsSync(file)) {
    try {
      const disk = JSON.parse(readFileSync(file, "utf8")) as Partial<RunState> | null;
      if (disk && typeof disk.runId === "string") {
        if (disk.runId === run.runId && (disk.revision ?? 0) > (run.revision ?? 0)) {
          throw new Error(`任务状态已由另一会话推进至修订 ${disk.revision}，已阻止旧修订 ${run.revision ?? 0} 覆盖磁盘记录。`);
        }
        if (disk.runId !== run.runId && !options?.replaceExisting) {
          throw new Error(`当前项目已切换为任务 ${disk.runId}，已阻止旧会话覆盖磁盘记录。`);
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("已阻止旧")) throw err;
    }
  }
  run.schemaVersion = RUN_SCHEMA_VERSION;
  run.revision = (run.revision ?? 0) + 1;
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(run, null, 2), "utf8");
  renameSync(tmp, file);
}

export function collectRunBranches(run: RunState): string[] {
  const set = new Set<string>([`omp-rails/${run.runId}/_integrate`, `omp-rails/${run.runId}/_verify`]);
  for (const s of run.steps) if (s.branchName) set.add(s.branchName);
  if (run.candidateBranch) set.add(run.candidateBranch);
  return [...set];
}

export function isRunActive(run: RunState | null): boolean {
  return Boolean(run && (run.status === "running" || run.status === "verifying" || run.status === "waiting_decision" || run.status === "paused"));
}

export function runNeedsDeliveryTools(run: RunState | null): boolean {
  return Boolean(run && (isRunActive(run) || run.status === "ready_to_apply" || run.status === "apply_failed" || run.status === "failed"));
}

export const STOP_ANSWER_RE = /(?:停止|停下|不继续|不用继续|不要加钱|不加钱|别加钱|不提高|不同意|拒绝|取消|算了|保留已完成|stop|cancel|abort|decline|reject|don'?t\s+continue|\bno\b)/i;
export const MAX_BUDGET_CAP_USD = 1_000;

export function computeSuggestedBudgetCap(run: RunState): number {
  const base = Math.max(run.spentUsd, run.maxCostUsd);
  const bump = Math.max(run.maxCostUsd, 0.05);
  const raw = Math.max(base + bump, run.spentUsd + 0.01);
  return Math.min(MAX_BUDGET_CAP_USD, Math.ceil(raw * 100) / 100);
}

export function normalizeHydratedRun(loaded: RunState): RunState {
  const hasTerminalWrites = loaded.isGitRepo && collectTerminalWriteSteps(loaded.steps).length > 0;
  const candidateVerified = loaded.schemaVersion === RUN_SCHEMA_VERSION
    && Boolean(loaded.candidateCommit)
    && loaded.verifiedCandidateCommit === loaded.candidateCommit;
  if (loaded.status === "ready_to_apply" && hasTerminalWrites && !candidateVerified) {
    loaded.verifiedCandidateCommit = undefined;
    loaded.status = "paused";
    return loaded;
  }
  if (isRunOwnerAlive(loaded)) return loaded;
  let dirty = false;
  for (const s of loaded.steps) if (s.status === "running") { s.status = "paused"; dirty = true; }
  if (loaded.status === "verifying") {
    loaded.verifiedCandidateCommit = undefined;
    loaded.status = "paused";
    return loaded;
  }
  if (dirty || loaded.status === "running") {
    const projected = projectRunStatus(loaded.steps, loaded.budgetPaused === true);
    loaded.status = (projected === "running" || (projected === "ready_to_apply" && hasTerminalWrites && !candidateVerified)) ? "paused" : projected;
  }
  return loaded;
}

export function createInitialRunState(params: {
  repoRoot: string; launchCwd: string; isGitRepo: boolean; baseCommit?: string;
  goal: string; context?: string; template?: TemplateName; steps: readonly StepInput[]; settings: RailsSettings;
}): RunState {
  const now = Date.now();
  return {
    schemaVersion: RUN_SCHEMA_VERSION, revision: 0, ownerPid: process.pid,
    runId: `run-${randomUUID().slice(0, 8)}`, cwd: params.repoRoot, launchCwd: params.launchCwd, goal: params.goal.trim(),
    ...(params.context?.trim() ? { context: params.context.trim() } : {}),
    ...(params.template ? { template: params.template } : {}),
    isGitRepo: params.isGitRepo, ...(params.baseCommit ? { baseCommit: params.baseCommit } : {}),
    status: "running", steps: buildDagSteps(params.steps), spentUsd: 0, maxCostUsd: params.settings.maxCostUsd,
    rigor: params.settings.rigor, createdAt: now, updatedAt: now,
  };
}

export function reactivateStepsForResume(run: RunState, retryFailed: boolean, liveStepIds?: ReadonlySet<string>): number {
  let reactivated = 0;
  for (const step of run.steps) {
    if (step.supersededByFirstPass || liveStepIds?.has(step.id)) continue;
    if (step.status === "paused" || step.status === "running") { step.status = "pending"; step.error = undefined; reactivated += 1; }
    else if (retryFailed && (step.status === "failed" || step.status === "skipped")) {
      step.status = "pending"; step.error = undefined;
      if (!step.allowConflictWorktree) step.conflictFiles = undefined;
      reactivated += 1;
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

export function selectLaunchableSteps(_run: RunState, ready: readonly StepState[]): StepState[] {
  return [...ready];
}

export function applyBudgetExceededPause(run: RunState): boolean {
  if (run.maxCostUsd <= 0 || run.spentUsd < run.maxCostUsd) return false;
  if (!run.steps.some((s) => s.status === "pending")) return false;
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
    if (sib.status === "running" || sib.status === "pending" || sib.status === "paused" || sib.status === "waiting_decision") {
      sib.status = "skipped";
      sib.finishedAt = Date.now();
      toAbort.push(sib.id);
    }
  }
  return toAbort;
}

export function markBudgetStoppedSteps(run: RunState): void {
  for (const s of run.steps) {
    if (s.status === "paused" || s.status === "pending") { s.status = "skipped"; s.pausedByBudget = undefined; s.finishedAt = Date.now(); }
  }
}

export function failRunningSteps(run: RunState, message: string, targetStepIds?: readonly string[]): void {
  const scope = targetStepIds?.length ? new Set(targetStepIds) : null;
  for (const s of run.steps) {
    if (s.status === "running" && (!scope || scope.has(s.id))) { s.status = "failed"; s.error = message; s.finishedAt = Date.now(); }
  }
  if (!scope) run.error = message;
}

export function appendExtendedSteps(run: RunState, additions: readonly StepInput[]): void {
  const hadConflictError = Boolean(run.error?.includes("冲突") || run.steps.some((s) => s.conflictFiles?.length));
  const prevCount = run.steps.length;
  run.steps = extendDagSteps(run.steps, additions);
  if (hadConflictError) markConflictResolveSteps(run, prevCount);
  clearRunCandidate(run);
  run.error = undefined;
  run.ownerPid = process.pid;
  run.status = "running";
}

export function markTargetStepsPaused(run: RunState, stepId?: string): StepState[] {
  const targets = stepId ? run.steps.filter((s) => s.id === stepId) : run.steps;
  if (stepId && targets.length === 0) throw new Error(`未找到步骤 "${stepId}"。`);
  for (const step of targets) {
    if (step.status === "running" || step.status === "pending") {
      step.status = "paused";
      step.pausedByBudget = false;
    }
  }
  return targets;
}

export function markTargetStepsCancelled(run: RunState, stepId?: string): StepState[] {
  const targets = stepId ? run.steps.filter((s) => s.id === stepId) : run.steps;
  if (stepId && targets.length === 0) throw new Error(`未找到步骤 "${stepId}"。`);
  const now = Date.now();
  for (const step of targets) {
    if (step.status === "running" || step.status === "pending" || step.status === "paused" || step.status === "waiting_decision") {
      step.status = "cancelled";
      step.finishedAt = now;
    }
  }
  return targets;
}

export function markConflictResolveSteps(run: RunState, fromIndex: number): void {
  let enabled = false;
  for (const s of run.steps.slice(fromIndex)) if (s.mode === "write" && s.dependsOn.length >= 2) { s.allowConflictWorktree = true; enabled = true; }
  if (enabled) for (const p of run.steps.slice(0, fromIndex)) if (p.status === "failed" && p.conflictFiles?.length) p.supersededByFirstPass = true;
}

export function clearRunCandidate(run: RunState): void {
  run.candidateCommit = undefined;
  run.verifiedCandidateCommit = undefined;
  run.candidateBranch = undefined;
  run.candidateWorktree = undefined;
}

export function assertCanStartNewRun(existing: RunState | null): void {
  if (isRunActive(existing)) {
    throw new Error(`当前项目已有进行中的任务计划 (${existing!.runId})，请先查看、回答、恢复或取消后再启动新计划。`);
  }
  if (existing?.status === "ready_to_apply") {
    throw new Error(`当前项目有待确认写回的成果 (${existing.runId})，请先 preview/apply 落盘或 discard 放弃后再启动新计划，避免丢失未应用改动。`);
  }
  if (existing?.status === "apply_failed") {
    throw new Error(`当前项目上次写回中断 (${existing.runId})，请先核对主目录改动状态或撤回/取消后再启动新计划。`);
  }
}

export function resolveWaitingDecisionStep(run: RunState, stepId: string): StepState {
  const waiting = run.steps.filter((s) => s.status === "waiting_decision");
  if (!stepId && waiting.length > 1) {
    throw new Error(`当前有 ${waiting.length} 个步骤同时等待拍板（${waiting.map((s) => s.id).join(", ")}），请指定 stepId。`);
  }
  const target = stepId ? run.steps.find((s) => s.id === stepId) : waiting[0];
  if (!target || target.status !== "waiting_decision") throw new Error(`未找到等待拍板的步骤 "${stepId || "(default)"}"。`);
  return target;
}

export function applyStepDecisionAnswer(run: RunState, target: StepState, answer: string): void {
  const rec = {
    question: target.decision!.question,
    ...(target.decision!.options?.length ? { options: target.decision!.options } : {}),
    answer,
    answeredAt: Date.now(),
  };
  target.decisionHistory = [...(target.decisionHistory ?? []), rec];
  target.answer = answer;
  target.decision = undefined;
  target.status = "pending";
  run.ownerPid = process.pid;
  run.status = "running";
}

export function needsCandidateVerificationOrRebuild(run: RunState): boolean {
  return run.isGitRepo && collectTerminalWriteSteps(run.steps).length > 0
    && (!run.candidateCommit || run.verifiedCandidateCommit !== run.candidateCommit || run.schemaVersion !== RUN_SCHEMA_VERSION);
}

export function assertRunMutable(run: RunState | null, verb: string, blockCompleted = true): RunState {
  if (!run) throw new Error(`当前项目没有可${verb}的任务计划。`);
  if (run.status === "applied" || run.status === "apply_failed" || run.status === "cancelled" || (blockCompleted && run.status === "completed")) {
    throw new Error(`任务计划已处于终态 (${run.status})，无法${verb}。`);
  }
  return run;
}

export function applyBudgetContinue(run: RunState, newMaxCostUsd: number): void {
  if (!Number.isFinite(newMaxCostUsd) || newMaxCostUsd <= run.spentUsd || newMaxCostUsd > MAX_BUDGET_CAP_USD) {
    throw new Error(`新的总预算上限无效（须大于已用 $${run.spentUsd.toFixed(3)} 且不超过 $${MAX_BUDGET_CAP_USD}）。`);
  }
  run.budgetPaused = false;
  run.maxCostUsd = newMaxCostUsd;
  for (const s of run.steps) if (s.status === "paused" && s.pausedByBudget !== false) { s.status = "pending"; s.pausedByBudget = undefined; }
  run.status = "running";
}

export function isRunTerminalOrStale(current: RunState | null, expected: RunState): boolean {
  return current !== expected || expected.status === "cancelled" || expected.status === "applied" || expected.status === "apply_failed" || expected.status === "completed";
}

export function formatBudgetPauseQuestion(run: RunState): string {
  const nextCap = computeSuggestedBudgetCap(run);
  return `本次任务累计费用已达约 $${run.spentUsd.toFixed(3)}（原上限 $${run.maxCostUsd.toFixed(2)}），是否将本次总预算上限提高到 $${nextCap.toFixed(2)} 继续（已在途调用仍可能产生费用）？`;
}

export function formatDeliveryReport(run: RunState): string {
  const done = run.steps.filter((s) => s.status === "passed").length;
  const lines = [`计划完成度 ${done}/${run.steps.length}（状态：${run.status}）`];
  for (const s of run.steps) {
    const files = s.changedFiles.length > 0 ? `，改 ${s.changedFiles.length} 个文件` : "";
    const rep = s.reportPath ? `，完整报告：${s.reportPath}` : "";
    const note = s.decision ? ` — 待拍板：${s.decision.question}` : (s.error ? ` — 失败：${s.error}` : "");
    lines.push(`- ${s.title} [${s.status}${files}${rep}]${note}`);
    if (s.status === "passed" && !s.supersededByFirstPass && s.summary) {
      const clean = s.summary.trim();
      const excerpt = s.reportPath ? `${clean.slice(0, 280)}…（汇报前请先读取 ${s.reportPath}）` : clean.slice(0, 600);
      if (excerpt) lines.push(`  结论摘要：${excerpt}`);
    }
  }
  if (run.budgetPaused) {
    lines.push(`待拍板（预算上限）：${formatBudgetPauseQuestion(run)} 选项：继续执行 / 停止并保留已完成结果`);
  }
  if (run.error) lines.push(`注意：${run.error}`);
  if (run.status === "verifying") {
    lines.push("候选改动正在执行集成校验，请等待校验通过后再预览或写回工作区。");
  } else if (run.status === "ready_to_apply" && run.candidateCommit) {
    lines.push('下一步：请调用 dag_apply(action="preview") 查看改动摘要并征得用户确认后再写回工作区。');
  } else if (run.status === "completed") {
    lines.push("本次为只读或零文件改动任务，无需写回工作区，请基于以上实际取得的结论与未核实范围用人话汇报给用户。");
  }
  return lines.join("\n");
}

export function formatStepLaneDelivery(run: RunState, step: StepState): string {
  const done = run.steps.filter((s) => s.status === "passed").length;
  const remaining = run.steps.filter((s) => s.status === "running" || s.status === "pending").length;
  if (run.budgetPaused) {
    return `计划已因费用上限暂停：${formatBudgetPauseQuestion(run)}（选项：继续执行 / 停止并保留已完成结果）`;
  }
  if (step.status === "waiting_decision" && step.decision) {
    const opts = step.decision.options?.length ? `（选项：${step.decision.options.join(" / ")}）` : "";
    return `步骤「${step.title}」需要用户拍板：${step.decision.question}${opts}`;
  }
  if (step.status === "paused" || run.status === "paused") {
    return `任务计划已暂停（已完成 ${done}/${run.steps.length}），保留了全部现场，随时可恢复继续。`;
  }
  if (remaining > 0) {
    return `步骤「${step.title}」已完成（状态：${step.status}，总进度 ${done}/${run.steps.length}，其余分支仍在后台运行，请等待汇合）。`;
  }
  return formatDeliveryReport(run);
}
