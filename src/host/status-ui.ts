import { formatDecision, runProgress } from "../core/deliverable.ts";
import type { RailsMode, RunState, StepState } from "../core/types.ts";
import { stepCommands } from "../core/dag-graph.ts";
import { formatFileList } from "./approval.ts";
import { externalIssue, formatBudgetPauseQuestion, requiresReconciliation } from "../runner/run-store.ts";

const STATUS_KEY = "omp-rails";
const NOTIFIED_SIGNATURES = new Map<string, Set<string>>();
export const questionKey = (step: StepState) => JSON.stringify([step.id, step.decision]);
export const budgetKey = (run: RunState) => run.budgetPaused ? formatBudgetPauseQuestion(run) : undefined;

export function formatStatusLine(mode: RailsMode, run: RunState | null): string | undefined {
  if (mode === "off") return undefined;
  if (!run || run.status === "applied" || run.status === "cancelled" || run.status === "completed") {
    return mode === "strict_coordinator" ? "总控模式" : undefined;
  }
  const { progress, running, waiting, due } = runProgress(run);
  if (run.budgetPaused || run.status === "waiting_decision" || due.length) return `后台任务待拍板 (${progress}) · 请在对话中回复`;
  if (waiting.length) return `后台任务 ${progress} 完成 · ${running} 进行中（${waiting.length} 项待收口汇总）`;
  if (run.status === "paused") return `后台任务已暂停 (${progress}) · 可随时继续`;
  if (run.status === "verifying") return `后台改动集成校验中 (${progress}) · 请稍候`;
  if (run.status === "applying") return `后台改动写回中 (${progress}) · 请稍候`;
  if (run.status === "ready_to_apply") return `后台改动已就绪 (${progress}) · 请在对话中回复确认写回或放弃`;
  if (run.status === "apply_failed") return `写回中断需人工核对 (${progress}) · 请检查工作区`;
  if (run.status === "failed") return `后台任务已失败停止 (${progress}) · 请在对话中回复查看`;
  return `后台任务 ${progress} 完成 · ${running} 进行中 · Alt+A 看详情`;
}
function pickAttentionNotice(run: RunState | null, liveTransition = false): { sig: string[]; msg: string; level: "info" | "warning" | "error" } | null {
  if (!run) return null;
  const { progress, due } = runProgress(run);
  if (run.status === "failed" && !due.length) return { sig: ["failed"], level: "error", msg: `后台任务已失败停止（${progress}），请在对话中回复查看原因或重试。` };
  if (run.status === "apply_failed") return { sig: ["apply_failed"], level: "error", msg: `改动写回中断（${progress}），请核对工作区或回复撤回。` };
  if (run.status === "applied" && run.autoApplied && liveTransition) {
    return { sig: ["auto_applied"], level: "info", msg: `后台任务已完成并安全写回（共 ${run.appliedFiles?.length ?? 0} 个文件，可随时说「撤回刚才的改动」还原）。` };
  }
  if (run.budgetPaused || run.status === "waiting_decision" || due.length) {
    const sig = due.map(questionKey);
    if (run.budgetPaused || !sig.length) sig.push(budgetKey(run) ?? "waiting");
    const request = due.some(s => s.decision?.kind === "unconfirmed_action") ? "请先核实外部操作结果，勿重复提交" : "后台任务需要你拍板";
    return { sig, level: "warning", msg: `${request}（${progress}），请在对话中回复。` };
  }
  if (run.status === "ready_to_apply") return { sig: [`ready:${run.candidateCommit ?? ""}`], level: "info", msg: `后台改动已暂存待确认（${progress}），请在对话中回复查看或写回。` };
  return null;
}
export function syncHostStatusUi(hostCtx: any, mode: RailsMode, run: RunState | null, opts?: { liveTransition?: boolean }): void {
  const ui = hostCtx?.ui;
  if (!ui) return;
  try { ui.setStatus?.(STATUS_KEY, formatStatusLine(mode, run)); } catch (err) { void err; }
  if (mode === "off" || !run || typeof ui.notify !== "function") return;
  const key = JSON.stringify([run.cwd, run.runId]), notice = pickAttentionNotice(run, opts?.liveTransition === true);
  if (!notice || notice.sig.every(sig => NOTIFIED_SIGNATURES.get(key)?.has(sig))) return;
  if (NOTIFIED_SIGNATURES.size >= 64) NOTIFIED_SIGNATURES.clear();
  NOTIFIED_SIGNATURES.set(key, new Set(notice.sig));
  try { ui.notify(notice.msg, notice.level); } catch (err) { void err; }
}

export function needsRetryApproval(step: StepState): boolean {
  return !step.supersededByFirstPass && (step.decision?.kind === "unconfirmed_action" || requiresReconciliation(step) || externalIssue(step) === "retry");
}
function formatCompactStep(s: StepState, diagnostic: boolean): string {
  const bits = [`${s.id} (${s.title}): ${s.status}`];
  if (diagnostic) {
    bits.push(s.mode, `改动 ${s.changedFiles.length} 个文件`);
    if (s.dependsOn.length) bits.push("← " + s.dependsOn.join(", "));
    if (s.agentHubId) bits.push("Agent Hub: " + s.agentHubId);
  }
  if (s.changedFiles.length > 0) bits.push(`files=[${formatFileList(s.changedFiles, 6)}]`);
  if (s.verifyRuns.length > 0) bits.push(`verify=${s.verifyRuns.map((v) => `${v.id}:${v.exitCode}`).join(",")}`);
  else if (s.status === "passed" && stepCommands(s)?.length) bits.push("verify=no_receipts");
  if (s.reviewResult) bits.push(`review=${s.reviewResult.passed ? "PASS" : "FAIL"}${s.reviewResult.unverified?.length ? `(+${s.reviewResult.unverified.length} unverified)` : ""}`);
  else if (s.status === "passed" && s.mode === "write") bits.push(s.review === false ? "review=skipped" : "review=not_run");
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
  const { progress } = runProgress(run);
  const lines = [`runId=${run.runId} status=${run.status} progress=${progress} spentUsd=${run.spentUsd.toFixed(4)}`, ...run.steps.map(step => formatCompactStep(step, diagnostic))];
  if (run.integratedVerifyRuns?.length) lines.push("integratedVerify=" + run.integratedVerifyRuns.map((v) => v.id + ":" + v.exitCode).join(","));
  if (run.integratedReview) {
    const unv = run.integratedReview.unverified?.length ? `(+${run.integratedReview.unverified.length} unverified)` : "";
    lines.push(`integratedReview=${run.integratedReview.passed ? "PASS" : "FAIL"}${unv}`);
  }
  if (run.undone) lines.push("undone=true 已撤回");
  if (run.autoApplied) lines.push(`autoApplied=true appliedFiles=[${formatFileList(run.appliedFiles ?? [], 10)}]`);
  if (run.autoApplyHoldReason) lines.push(`autoApplyHoldReason="${run.autoApplyHoldReason}"`);
  if (run.budgetPaused) lines.push(`budgetPaused: ${formatBudgetPauseQuestion(run)} [选项: 继续执行 / 停止并保留已完成结果]`);
  if (run.error) lines.push(`runError: ${run.error}`);
  return lines.join("\n");
}
export function formatReadOnlyDagSummary(run: RunState | null): string {
  if (!run) return "当前项目没有任务计划记录。直接用自然语言描述任务即可开始。";
  return `目标: ${run.goal}\n${formatCompactStatus(run, true)}\n查看各子代理实时日志或单独取消请按 Alt+A 打开原生 Agent Hub。`;
}
