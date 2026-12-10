import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { RunState, StepState } from "../core/types.ts";
import { inspectGitRepo } from "./worktree.ts";

const RUN_FILE_REL = ".omp-enhance/active-run.json";
const MAX_SUMMARY_CHARS = 1_200;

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
  return Boolean(run && (run.status === "running" || run.status === "waiting_decision"));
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
  if (remaining > 0) {
    return `步骤「${step.title}」已完成（状态：${step.status}，总进度 ${done}/${run.steps.length}，其余分支仍在后台运行，请等待汇合）。`;
  }
  return formatDeliveryReport(run);
}
