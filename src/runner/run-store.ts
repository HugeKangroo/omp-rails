import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  buildDagSteps, collectTerminalWriteSteps, findSupersededSiblings, isStepUnsatisfiable,
  projectRunStatus, selectFirstPassWinner,
} from "../core/dag-graph.ts";
import { inspectChangedGovernance, type GovernanceHighlight } from "../core/doc-governance.ts";
import { invalidateKnowledgeAuditCache } from "../core/knowledge-audit.ts";
import type { RailsSettings, RunState, StepInput, StepState, TemplateName } from "../core/types.ts";
import { formatFastVerifyFailure, runFastVerifyChecks, type FastVerifyOutcome } from "./fast-verify.ts";
import {
  capturePreApplyBackups, removeUndoRecord, restoreLastApplyUndo, saveApplyUndoRecord, type RestoreUndoResult,
} from "./fs-diff.ts";
import {
  applyPreparedPatch, buildCandidatePreview, cleanupRunWorktrees, commitExists, createStepWorktree,
  inspectGitRepo, isWorktreeCleanAt, listChangedFilesBetween, mergeCommitsIntoWorktree,
  prepareApplyCandidate, removeStepWorktree, type CandidatePreview,
} from "./worktree.ts";

const RUN_FILE_REL = ".omp-rails/active-run.json";
const MAX_SUMMARY_CHARS = 1_200;
const SAFE_RUN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const RUN_SCHEMA_VERSION = 2;

export const LIVE_RUN_OWNERS = new Set<string>();

export function isRunOwnerAlive(run: RunState): boolean {
  if (LIVE_RUN_OWNERS.has(run.runId)) return true;
  const pid = run.ownerPid;
  if (!pid || pid <= 0 || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (err: any) { return err?.code === "EPERM"; }
}

export interface ApplyPreviewResult { run: RunState; preview: CandidatePreview | null; governance: GovernanceHighlight; }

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

export function saveActiveRun(run: RunState): void {
  run.schemaVersion = RUN_SCHEMA_VERSION;
  run.revision = (run.revision ?? 0) + 1;
  const file = runStateFilePath(run.cwd);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(run, null, 2), "utf8");
  renameSync(tmp, file);
}

export function collectRunBranches(run: RunState): string[] {
  const set = new Set<string>([`omp-rails/${run.runId}/_integrate`]);
  for (const s of run.steps) if (s.branchName) set.add(s.branchName);
  if (run.candidateBranch) set.add(run.candidateBranch);
  return [...set];
}

export function isRunActive(run: RunState | null): boolean {
  return Boolean(run && (run.status === "running" || run.status === "waiting_decision" || run.status === "paused"));
}

export function runNeedsDeliveryTools(run: RunState | null): boolean {
  return Boolean(run && (isRunActive(run) || run.status === "ready_to_apply" || run.status === "failed"));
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
  if (isRunOwnerAlive(loaded)) return loaded;
  let dirty = false;
  for (const s of loaded.steps) if (s.status === "running") { s.status = "paused"; dirty = true; }
  if (dirty || loaded.status === "running") {
    const projected = projectRunStatus(loaded.steps, loaded.budgetPaused === true);
    const needsIntegration = loaded.isGitRepo && collectTerminalWriteSteps(loaded.steps).length > 0 && !loaded.candidateCommit;
    loaded.status = (projected === "running" || (projected === "ready_to_apply" && needsIntegration)) ? "paused" : projected;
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
      step.status = "pending"; step.error = undefined; step.conflictFiles = undefined; reactivated += 1;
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

export function applyBudgetStop(run: RunState): void {
  for (const s of run.steps) {
    if (s.status === "paused" || s.status === "pending") { s.status = "skipped"; s.pausedByBudget = undefined; s.finishedAt = Date.now(); }
  }
  integrateSettledRun(run);
}

export function failRunningSteps(run: RunState, message: string, targetStepIds?: readonly string[]): void {
  const scope = targetStepIds?.length ? new Set(targetStepIds) : null;
  for (const s of run.steps) {
    if (s.status === "running" && (!scope || scope.has(s.id))) { s.status = "failed"; s.error = message; s.finishedAt = Date.now(); }
  }
  if (!scope) run.error = message;
}

export function markConflictResolveSteps(run: RunState, fromIndex: number): void {
  let enabled = false;
  for (const s of run.steps.slice(fromIndex)) if (s.mode === "write" && s.dependsOn.length >= 2) { s.allowConflictWorktree = true; enabled = true; }
  if (enabled) for (const p of run.steps.slice(0, fromIndex)) if (p.status === "failed" && p.conflictFiles?.length) p.supersededByFirstPass = true;
}

export function clearRunCandidate(run: RunState): void {
  run.candidateCommit = undefined;
  run.candidateBranch = undefined;
  run.candidateWorktree = undefined;
}

export function assertRunMutable(run: RunState | null, verb: string, blockCompleted = true): RunState {
  if (!run) throw new Error(`当前项目没有可${verb}的任务计划。`);
  if (run.status === "applied" || run.status === "cancelled" || (blockCompleted && run.status === "completed")) {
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
  return current !== expected || expected.status === "cancelled" || expected.status === "applied" || expected.status === "completed";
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
  if (run.status === "ready_to_apply" && run.candidateCommit) {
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

export function integrateSettledRun(run: RunState): void {
  run.status = projectRunStatus(run.steps, run.budgetPaused === true);
  if (run.status === "ready_to_apply" && run.isGitRepo) {
    const terminalWrites = collectTerminalWriteSteps(run.steps);
    if (terminalWrites.length === 0) {
      run.status = "completed";
    } else if (terminalWrites.some((t) => !t.commitSha || !commitExists(run.cwd, t.commitSha))) {
      clearRunCandidate(run);
      run.status = "failed";
      run.error = "候选提交重建失败：部分已完成写步骤的 Git 提交已缺失，已阻断写回并保留现场供排查。";
    } else if (terminalWrites.length === 1) {
      const only = terminalWrites[0]!;
      run.candidateCommit = only.commitSha;
      run.candidateBranch = only.branchName;
      run.candidateWorktree = only.worktreePath;
    } else {
      const wt = createStepWorktree({ repoRoot: run.cwd, runId: run.runId, stepId: "_integrate", baseCommit: terminalWrites[0]!.commitSha! });
      const merged = mergeCommitsIntoWorktree(wt.worktreePath, terminalWrites.slice(1).map((t) => t.commitSha!));
      if (!merged.ok) {
        removeStepWorktree(run.cwd, wt.worktreePath, wt.branchName);
        clearRunCandidate(run);
        run.status = "failed";
        run.error = `并行改动合并发生冲突（${merged.conflictFiles.join(", ")}），可追加依赖这两个分支的写步骤解决冲突，或请用户裁定。`;
      } else {
        run.candidateCommit = merged.headSha;
        run.candidateBranch = wt.branchName;
        run.candidateWorktree = wt.worktreePath;
      }
    }
  }
  if (run.isGitRepo && (run.status === "completed" || run.status === "cancelled")) {
    cleanupRunWorktrees(run.cwd, run.runId, collectRunBranches(run));
    clearRunCandidate(run);
  }
  run.summary = formatDeliveryReport(run);
}

export async function verifyIntegratedCandidate(
  run: RunState,
  options: {
    isProjectTrusted: boolean;
    verifyStep?: (input: { cwd: string; configCwd: string; changedFiles: readonly string[]; extraCommands?: readonly string[] }) => Promise<FastVerifyOutcome>;
  },
): Promise<void> {
  if (run.status !== "ready_to_apply" || !run.isGitRepo || !run.baseCommit || !run.candidateCommit || !run.candidateWorktree) return;
  if (collectTerminalWriteSteps(run.steps).length <= 1) return;
  const changedFiles = listChangedFilesBetween(run.cwd, run.baseCommit, run.candidateCommit);
  const extraCommands = [...new Set(
    run.steps.filter((s) => s.mode === "write" && s.status === "passed" && !s.supersededByFirstPass).flatMap((s) => s.verify ?? []),
  )];
  const configCwd = run.launchCwd ?? run.cwd;
  const res = options.verifyStep
    ? await options.verifyStep({ cwd: run.candidateWorktree, configCwd, changedFiles, extraCommands })
    : await runFastVerifyChecks({ cwd: run.candidateWorktree, configCwd, isProjectTrusted: options.isProjectTrusted, changedFiles, extraCommands });
  const dirtyAfterVerify = res.ok && !isWorktreeCleanAt(run.candidateWorktree, run.candidateCommit);
  if (res.ok && !dirtyAfterVerify) return;
  const reason = dirtyAfterVerify
    ? "并行分支集成复验期间修改了工作树文件，验证内容与交付快照不一致，已阻止写回。"
    : `并行分支合并后的集成复验失败：${res.failed ? formatFastVerifyFailure(res.failed) : "验证未通过"}`;
  removeStepWorktree(run.cwd, run.candidateWorktree, run.candidateBranch);
  clearRunCandidate(run);
  run.status = "failed";
  run.error = reason;
  run.summary = formatDeliveryReport(run);
}

export function buildRunApplyPreview(run: RunState, isProjectTrusted: boolean): ApplyPreviewResult {
  const preview = (run.status !== "applied" && run.status !== "cancelled" && run.isGitRepo && run.baseCommit && run.candidateCommit)
    ? buildCandidatePreview(run.cwd, run.baseCommit, run.candidateCommit)
    : null;
  const governance = inspectChangedGovernance({
    cwd: run.launchCwd ?? run.cwd,
    inspectRoot: run.candidateWorktree && existsSync(run.candidateWorktree) ? run.candidateWorktree : run.cwd,
    changedFiles: preview?.changedFiles ?? [],
    isProjectTrusted,
  });
  return { run, preview, governance };
}

export function executeRunApply(run: RunState): { ok: boolean; appliedFiles: string[]; error?: string } {
  if (run.status === "completed") return { ok: true, appliedFiles: [] };
  if (run.status !== "ready_to_apply") return { ok: false, appliedFiles: [], error: `当前计划状态为 ${run.status}，尚未达到可应用状态。` };
  if (!run.isGitRepo) {
    return { ok: false, appliedFiles: [], error: "非 Git 目录不支持后台候选写回。" };
  }
  if (!run.baseCommit || !run.candidateCommit) {
    if (collectTerminalWriteSteps(run.steps).length > 0) {
      return { ok: false, appliedFiles: [], error: "候选提交尚未完成集成重建，请先执行 resume 恢复并复验后再写回。" };
    }
    cleanupRunWorktrees(run.cwd, run.runId, collectRunBranches(run));
    clearRunCandidate(run);
    run.status = "applied";
    run.appliedFiles = [];
    invalidateKnowledgeAuditCache(run.cwd);
    return { ok: true, appliedFiles: [] };
  }
  const prepared = prepareApplyCandidate(run.cwd, run.baseCommit, run.candidateCommit);
  if (!prepared.ok) return { ok: false, appliedFiles: [], error: prepared.error };
  const preBackups = capturePreApplyBackups(run.cwd, prepared.appliedFiles);
  const meta = { runId: run.runId, baseCommit: run.baseCommit, candidateCommit: run.candidateCommit };
  saveApplyUndoRecord(run.cwd, meta, preBackups, false);
  const applied = applyPreparedPatch(run.cwd, prepared.patch!);
  if (!applied.ok) { removeUndoRecord(run.cwd); return { ok: false, appliedFiles: [], error: applied.error }; }
  saveApplyUndoRecord(run.cwd, meta, preBackups, true);
  cleanupRunWorktrees(run.cwd, run.runId, collectRunBranches(run));
  clearRunCandidate(run);
  run.status = "applied";
  run.appliedFiles = prepared.appliedFiles;
  invalidateKnowledgeAuditCache(run.cwd);
  return { ok: true, appliedFiles: prepared.appliedFiles };
}

export function executeRunUndo(run: RunState | null, cwd?: string): RestoreUndoResult {
  if (isRunActive(run)) {
    return { ok: false, restoredFiles: [], skippedFiles: [], driftedFiles: [], error: "当前仍有进行中或暂停的任务计划，请先取消或放弃后再撤回。" };
  }
  const targetRoot = run?.cwd ?? inspectGitRepo(cwd ?? process.cwd()).root;
  const res = restoreLastApplyUndo(targetRoot);
  if (res.ok) {
    invalidateKnowledgeAuditCache(targetRoot);
    if (run && run.status === "applied") run.summary = `已撤回本次写回（恢复 ${res.restoredFiles.length} 个文件）。`;
  }
  return res;
}
