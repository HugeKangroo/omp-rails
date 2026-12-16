import { deliveryGaps, formatDecision, runProgress, stepReviewStatus } from "../core/deliverable.ts";
import type { RailsMode, RunState, StepState } from "../core/types.ts";
import { stepCommands } from "../core/dag-graph.ts";
import { formatFileList } from "./approval.ts";
import { externalIssue, formatBudgetPauseQuestion, requiresReconciliation } from "../runner/run-store.ts";

const STATUS_KEY = "omp-rails";
const ACTIVITY: Partial<Record<RunState["status"], string>> = { verifying: "集成校验中", applying: "写回中" };
const NOTIFIED_SIGNATURES = new Map<string, Set<string>>();
export const questionKey = (step: StepState) => JSON.stringify([step.id, step.decision]);
export const budgetKey = (run: RunState) => run.budgetPaused ? formatBudgetPauseQuestion(run) : undefined;

interface HostStatus { line?: string; sig?: string[]; level?: "info" | "warning" | "error"; notice?: string; }
interface SyncStatusUiOptions { liveTransition?: boolean; coldStart?: boolean; }
export function isStaleRunClearable(run: RunState | null): boolean {
  if (!run || !["waiting_decision", "paused", "failed"].includes(run.status)) return false;
  return !run.candidateCommit && !run.steps.some(s => s.mode === "write" && Boolean(s.commitSha));
}
function formatColdStartLine(run: RunState, line: string): string {
  const trimmed = line.replace(/\s*·\s*请在对话中回复$/, "");
  const suffix = isStaleRunClearable(run) ? "/dag 查看或 /dag clear 清理" : "/dag 查看或取消";
  return `上次未完 · ${trimmed} · ${suffix}`;
}
function hostStatus(mode: RailsMode, run: RunState | null, opts?: SyncStatusUiOptions): HostStatus {
  if (mode === "off") return {};
  const line = mode === "strict_coordinator" ? "总控模式" : undefined;
  if (!run || ["cancelled", "completed"].includes(run.status)) return { line };
  if (run.status === "applied") {
    if (!run.autoApplied || !opts?.liveTransition) return { line };
    return { line, sig: ["auto_applied"], notice: `后台任务已完成并安全写回 ${run.appliedFiles?.length ?? 0} 个文件，可说「撤回刚才的改动」尝试还原。` };
  }
  const { summary, waiting, due } = runProgress(run);
  const finalize = (status: HostStatus): HostStatus =>
    opts?.coldStart && status.line ? { ...status, line: formatColdStartLine(run, status.line) } : status;
  if (run.status === "apply_failed") return finalize({ sig: ["apply_failed"], level: "error", line: `写回中断 · ${summary} · 请核对工作区或回复撤回` });
  if (run.status === "failed" && !due.length) return finalize({ sig: ["failed"], level: "error", line: `后台任务失败 · 步骤 ${summary} · 可询问原因或要求重试` });
  if (run.budgetPaused || run.status === "waiting_decision" || due.length) {
    const sig = due.map(questionKey);
    if (run.budgetPaused || !sig.length) sig.push(budgetKey(run) ?? "waiting");
    const question = run.budgetPaused ? "费用达到上限，需确认预算" : "后台任务需要确认";
    const request = due.some(s => s.decision?.kind === "unconfirmed_action") ? "请核实外部操作，勿重复提交" : question;
    return finalize({ sig, level: "warning", line: `${request} · ${summary} · 请在对话中回复` });
  }
  if (run.status === "ready_to_apply") return finalize({ sig: [`ready:${run.candidateCommit ?? ""}`], line: `后台改动已就绪 · ${summary} · 请在对话中回复确认写回或放弃` });
  if (run.status === "paused") return finalize({ line: `后台任务已暂停 · ${summary} · 可随时继续` });
  const activity = ACTIVITY[run.status];
  if (activity) return finalize({ line: `${activity} · ${summary}` });
  return finalize({ line: `后台步骤 ${summary} · ${waiting.length ? "稍后汇总问题" : "Alt+A 看详情"}` });
}
export const formatStatusLine = (mode: RailsMode, run: RunState | null) => hostStatus(mode, run).line;
export function syncHostStatusUi(hostCtx: any, mode: RailsMode, run: RunState | null, opts?: SyncStatusUiOptions): void {
  const ui = hostCtx?.ui;
  if (!ui) return;
  const { line, sig, level = "info", notice = line } = hostStatus(mode, run, opts);
  try { ui.setStatus?.(STATUS_KEY, line); } catch (err) { void err; }
  if (!opts?.liveTransition || !run || !sig || !notice || typeof ui.notify !== "function") return;
  const key = JSON.stringify([run.cwd, run.runId]);
  if (sig.every(id => NOTIFIED_SIGNATURES.get(key)?.has(id))) return;
  if (NOTIFIED_SIGNATURES.size >= 64) NOTIFIED_SIGNATURES.clear();
  NOTIFIED_SIGNATURES.set(key, new Set(sig));
  try { ui.notify(notice, level); } catch (err) { void err; }
}

export function needsRetryApproval(step: StepState): boolean {
  return !step.supersededByFirstPass && (step.decision?.kind === "unconfirmed_action" || requiresReconciliation(step) || externalIssue(step) === "retry");
}
function formatReview(status: string, unverified = 0) {
  return status + (unverified ? `(+${unverified} unverified)` : "");
}
export function formatPrerequisites(step: StepState): string {
  const condition = step.join === "first_pass" ? "任一通过" : "需全部通过";
  return `前序步骤${condition} [${step.dependsOn.join(", ")}]`;
}
function formatCompactStep(s: StepState, diagnostic: boolean): string {
  const bits = [`${s.id} (${s.title}): ${s.status}`];
  if (diagnostic) {
    bits.push(s.mode, `改动 ${s.changedFiles.length} 个文件`);
    if (s.agentHubId) bits.push("Agent Hub: " + s.agentHubId);
  }
  if (s.dependsOn.length && (diagnostic || s.status === "pending")) bits.push(formatPrerequisites(s));
  if (s.changedFiles.length > 0) bits.push(`files=[${formatFileList(s.changedFiles, 6)}]`);
  if (s.verifyRuns.length > 0) bits.push(`verify=${s.verifyRuns.map((v) => `${v.id}:${v.exitCode}`).join(",")}`);
  else if (s.status === "passed" && stepCommands(s)?.length) bits.push("verify=no_receipts");
  const review = stepReviewStatus(s);
  if (review) bits.push(`review=${formatReview(review, s.status === "passed" ? deliveryGaps(s).length : s.reviewResult?.unverified?.length)}`);
  if (s.artifacts?.visual?.length) bits.push(`visual=[${formatFileList(s.artifacts.visual, 4)}]`);
  if (s.artifacts?.media3d?.length) bits.push(`media3d=[${formatFileList(s.artifacts.media3d, 4)}]`);
  if (s.decision) {
    const retryNote = needsRetryApproval(s) ? " (re-run needs user approval + allowActionRetry=true)" : "";
    bits.push(`question="${formatDecision(s)}"${retryNote}`);
  }
  if (s.conflictFiles?.length) bits.push(`conflicts=[${s.conflictFiles.join(", ")}]`);
  if (s.error) bits.push(`error="${s.error.slice(0, 240)}"`);
  if (s.reportPath) bits.push(`report="${s.reportPath}"${s.reportToc?.length ? ` toc=${s.reportToc.length}` : ""}`);
  if (s.summary && !s.decision && !s.error) bits.push(`summary="${s.summary.slice(0, 240)}"`);
  return `- ${bits.join(" | ")}`;
}
export function formatCompactStatus(run: RunState, diagnostic = false): string {
  const { summary } = runProgress(run);
  const lines = [`runId=${run.runId} status=${run.status} progress=${summary} spentUsd=${run.spentUsd.toFixed(4)}`, ...run.steps.map(step => formatCompactStep(step, diagnostic))];
  if (run.integratedVerifyRuns?.length) lines.push("integratedVerify=" + run.integratedVerifyRuns.map((v) => v.id + ":" + v.exitCode).join(","));
  const integrated = run.integratedReview;
  if (integrated) lines.push(`integratedReview=${formatReview(integrated.passed ? "PASS" : "FAIL", integrated.unverified?.length)}`);
  if (run.undone) lines.push("undone=true 已撤回");
  if (run.autoApplied) lines.push(`autoApplied=true appliedFiles=[${formatFileList(run.appliedFiles ?? [], 10)}]`);
  if (run.autoApplyHoldReason) lines.push(`autoApplyHoldReason="${run.autoApplyHoldReason}"`);
  if (run.budgetPaused) lines.push(`budgetPaused: ${formatBudgetPauseQuestion(run)} [选项: 继续执行 / 停止并保留已完成结果]`);
  if (run.error) lines.push(`runError: ${run.error}`);
  return lines.join("\n");
}
export function formatReadOnlyDagSummary(run: RunState | null): string {
  if (!run) return "当前项目没有任务计划记录。直接用自然语言描述任务即可开始。";
  const clearHint = isStaleRunClearable(run) ? "\n如不再需要该停滞记录，可直接运行 `/dag clear` 零费用清理。" : "";
  return `目标: ${run.goal}\n${formatCompactStatus(run, true)}\n查看各子代理实时日志或单独取消请按 Alt+A 打开原生 Agent Hub。${clearHint}`;
}
