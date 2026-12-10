import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { collectTerminalWriteSteps, projectRunStatus } from "../core/dag-graph.ts";
import { inspectChangedGovernance, type GovernanceHighlight } from "../core/doc-governance.ts";
import { invalidateKnowledgeAuditCache } from "../core/knowledge-audit.ts";
import type { RunState, StepState } from "../core/types.ts";
import { restoreLastApplyUndo, saveApplyUndoSnapshot } from "./fs-diff.ts";
import {
  applyCandidateToWorkspace, buildCandidatePreview, cleanupRunWorktrees,
  createStepWorktree, inspectGitRepo, mergeCommitsIntoWorktree, type CandidatePreview,
} from "./worktree.ts";

const RUN_FILE_REL = ".omp-enhance/active-run.json";
const MAX_SUMMARY_CHARS = 1_200;

export interface ApplyPreviewResult {
  run: RunState;
  preview: CandidatePreview | null;
  governance: GovernanceHighlight;
}

export const trimSummary = (text: string): string =>
  text.length > MAX_SUMMARY_CHARS ? `${text.slice(0, MAX_SUMMARY_CHARS)}…` : text;

export const runStateFilePath = (repoRoot: string): string => path.join(repoRoot, RUN_FILE_REL);

export function loadActiveRun(cwd: string): RunState | null {
  const repo = inspectGitRepo(cwd);
  const file = runStateFilePath(repo.root);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as RunState;
    return parsed && typeof parsed.runId === "string" && Array.isArray(parsed.steps) ? parsed : null;
  } catch {
    return null;
  }
}

export function saveActiveRun(run: RunState): void {
  const file = runStateFilePath(run.cwd);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(run, null, 2), "utf8");
  renameSync(tmp, file);
}

export function collectRunBranches(run: RunState): string[] {
  const set = new Set<string>();
  for (const s of run.steps) if (s.branchName) set.add(s.branchName);
  if (run.candidateBranch) set.add(run.candidateBranch);
  return [...set];
}

export function isRunActive(run: RunState | null): boolean {
  return Boolean(run && (run.status === "running" || run.status === "waiting_decision" || run.status === "paused"));
}

export function formatDeliveryReport(run: RunState): string {
  const done = run.steps.filter((s) => s.status === "passed").length;
  const lines = [`计划完成度 ${done}/${run.steps.length}（状态：${run.status}）`];
  for (const s of run.steps) {
    const files = s.changedFiles.length > 0 ? `，改 ${s.changedFiles.length} 个文件` : "";
    const note = s.decision ? ` — 待拍板：${s.decision.question}` : (s.error ? ` — 失败：${s.error}` : "");
    lines.push(`- ${s.title} [${s.status}${files}]${note}`);
  }
  if (run.error) lines.push(`注意：${run.error}`);
  if (run.status === "ready_to_apply" && run.candidateCommit) {
    lines.push('下一步：请调用 dag_apply(action="preview") 查看改动摘要并征得用户确认后再写回工作区。');
  }
  return lines.join("\n");
}

export function formatStepLaneDelivery(run: RunState, step: StepState): string {
  const done = run.steps.filter((s) => s.status === "passed").length;
  const remaining = run.steps.filter((s) => s.status === "running" || s.status === "pending").length;
  if (step.status === "waiting_decision" && step.decision) {
    return `步骤「${step.title}」需要用户拍板：${step.decision.question}`;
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
  run.status = projectRunStatus(run.steps);
  if (run.status === "ready_to_apply" && run.isGitRepo) {
    const terminalWrites = collectTerminalWriteSteps(run.steps);
    if (terminalWrites.length === 1) {
      const only = terminalWrites[0]!;
      run.candidateCommit = only.commitSha;
      run.candidateBranch = only.branchName;
      run.candidateWorktree = only.worktreePath;
    } else if (terminalWrites.length > 1) {
      const wt = createStepWorktree({ repoRoot: run.cwd, runId: run.runId, stepId: "_integrate", baseCommit: terminalWrites[0]!.commitSha! });
      const merged = mergeCommitsIntoWorktree(wt.worktreePath, terminalWrites.slice(1).map((t) => t.commitSha!));
      run.candidateBranch = wt.branchName;
      run.candidateWorktree = wt.worktreePath;
      if (!merged.ok) {
        run.status = "failed";
        run.error = `并行改动合并发生冲突（${merged.conflictFiles.join(", ")}），可追加冲突解决步骤或请用户裁定。`;
      } else {
        run.candidateCommit = merged.headSha;
      }
    }
  }
  run.summary = formatDeliveryReport(run);
}

export function buildRunApplyPreview(run: RunState, isProjectTrusted: boolean): ApplyPreviewResult {
  const preview = run.isGitRepo && run.baseCommit && run.candidateCommit
    ? buildCandidatePreview(run.cwd, run.baseCommit, run.candidateCommit)
    : null;
  const changedFiles = preview?.changedFiles ?? [...new Set(run.steps.flatMap((s) => s.changedFiles))].sort();
  const governance = inspectChangedGovernance({ cwd: run.cwd, changedFiles, isProjectTrusted });
  return { run, preview, governance };
}

export function executeRunApply(run: RunState): { ok: boolean; appliedFiles: string[]; error?: string } {
  if (run.status !== "ready_to_apply") {
    return { ok: false, appliedFiles: [], error: `当前计划状态为 ${run.status}，尚未达到可应用状态。` };
  }
  if (!run.isGitRepo || !run.baseCommit || !run.candidateCommit) {
    run.status = "applied";
    run.appliedFiles = [...new Set(run.steps.flatMap((s) => s.changedFiles))].sort();
    invalidateKnowledgeAuditCache(run.cwd);
    return { ok: true, appliedFiles: run.appliedFiles };
  }
  const preview = buildCandidatePreview(run.cwd, run.baseCommit, run.candidateCommit);
  saveApplyUndoSnapshot(run.cwd, run.runId, preview.changedFiles);
  const res = applyCandidateToWorkspace(run.cwd, run.baseCommit, run.candidateCommit);
  if (!res.ok) return res;
  cleanupRunWorktrees(run.cwd, run.runId, collectRunBranches(run));
  run.status = "applied";
  run.appliedFiles = res.appliedFiles;
  invalidateKnowledgeAuditCache(run.cwd);
  return res;
}

export function executeRunUndo(run: RunState | null, cwd?: string): { ok: boolean; restoredFiles: string[]; skippedFiles: string[]; error?: string } {
  const targetRoot = run?.cwd ?? inspectGitRepo(cwd ?? process.cwd()).root;
  const res = restoreLastApplyUndo(targetRoot);
  if (res.ok) {
    invalidateKnowledgeAuditCache(targetRoot);
    if (run && run.status === "applied") {
      run.summary = `已撤回本次写回（恢复 ${res.restoredFiles.length} 个文件）。`;
    }
  }
  return res;
}
