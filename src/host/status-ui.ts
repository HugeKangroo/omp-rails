import { formatDecision, runProgress } from "../core/deliverable.ts";
import type { RailsMode, RunState, StepState } from "../core/types.ts";
import { formatBudgetPauseQuestion } from "../runner/run-store.ts";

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

export function formatReadOnlyDagSummary(run: RunState | null): string {
  if (!run) return "当前项目没有任务计划记录。直接用自然语言描述任务即可开始。";
  const { progress } = runProgress(run);
  const lines = [
    `任务计划 ${run.runId} · 状态: ${run.status} · 进度: ${progress}${run.spentUsd > 0 ? ` · 已用约 $${run.spentUsd.toFixed(3)}` : ""}`,
    `目标: ${run.goal}`,
  ];
  for (const s of run.steps) {
    const deps = s.dependsOn.length ? ` ← [${s.dependsOn.join(", ")}]` : "", hub = s.agentHubId ? ` (Agent Hub: ${s.agentHubId})` : "";
    const files = s.changedFiles.length ? ` · 改动 ${s.changedFiles.length} 文件` : "";
    const extra = s.decision ? ` · 待拍板: ${formatDecision(s)}` : (s.error ? ` · 错误: ${s.error}` : "");
    lines.push(`  • ${s.id}「${s.title}」[${s.mode}/${s.status}]${deps}${hub}${files}${extra}`);
  }
  if (run.undone) lines.push("本次写回已撤回。");
  if (run.budgetPaused) lines.push(`待拍板（预算上限）: ${formatBudgetPauseQuestion(run)}（继续执行 / 停止并保留已完成结果）`);
  if (run.error) lines.push(`提示: ${run.error}`);
  lines.push("查看各子代理实时日志或单独取消请按 Alt+A 打开原生 Agent Hub。");
  return lines.join("\n");
}
