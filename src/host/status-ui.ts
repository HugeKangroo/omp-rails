import type { RailsMode, RunState } from "../core/types.ts";
import { formatBudgetPauseQuestion } from "../runner/run-store.ts";

const STATUS_KEY = "omp-rails";
const NOTIFIED_SIGNATURES = new Map<string, string>();

export function formatStatusLine(mode: RailsMode, run: RunState | null): string | undefined {
  if (mode === "off") return undefined;
  if (!run || run.status === "applied" || run.status === "cancelled" || run.status === "completed") {
    return mode === "strict_coordinator" ? "总控模式" : undefined;
  }
  const done = run.steps.filter((s) => s.status === "passed").length;
  const running = run.steps.filter((s) => s.status === "running").length;
  const waiting = run.steps.filter((s) => s.status === "waiting_decision").length;
  const total = run.steps.length;
  if (run.budgetPaused || run.status === "waiting_decision" || waiting > 0) {
    if (running > 0) return `后台任务 ${done}/${total} 完成 · ${running} 进行中（${waiting} 项待收口汇总）`;
    return `后台任务待拍板 (${done}/${total}) · 请在对话中回复`;
  }
  if (run.status === "paused") return `后台任务已暂停 (${done}/${total}) · 可随时继续`;
  if (run.status === "verifying") return `后台改动集成校验中 (${done}/${total}) · 请稍候`;
  if (run.status === "applying") return `后台改动写回中 (${done}/${total}) · 请稍候`;
  if (run.status === "ready_to_apply") return `后台改动已就绪 (${done}/${total}) · 请在对话中回复确认写回或放弃`;
  if (run.status === "apply_failed") return `写回中断需人工核对 (${done}/${total}) · 请检查工作区`;
  if (run.status === "failed") return `后台任务已失败停止 (${done}/${total}) · 请在对话中回复查看`;
  return `后台任务 ${done}/${total} 完成 · ${running} 进行中 · Alt+A 看详情`;
}
function pickAttentionNotice(run: RunState | null, liveTransition = false): { sig: string; msg: string; level: "info" | "warning" | "error" } | null {
  if (!run) return null;
  const done = run.steps.filter((s) => s.status === "passed").length, total = run.steps.length;
  const waiting = run.steps.filter((s) => s.status === "waiting_decision");
  const hasRunning = run.steps.some((s) => s.status === "running");
  if (run.status === "failed") return { sig: `${run.runId}:failed`, level: "error", msg: `后台任务已失败停止（${done}/${total}），请在对话中回复查看原因或重试。` };
  if (run.status === "apply_failed") return { sig: `${run.runId}:apply_failed`, level: "error", msg: `改动写回中断（${done}/${total}），请核对工作区或回复撤回。` };
  if (run.status === "applied" && run.autoApplied && liveTransition) {
    return { sig: `${run.runId}:auto_applied`, level: "info", msg: `后台任务已完成并安全写回（共 ${run.appliedFiles?.length ?? 0} 个文件，可随时说「撤回刚才的改动」还原）。` };
  }
  if (!hasRunning && (run.budgetPaused || run.status === "waiting_decision" || waiting.length > 0)) {
    const waitKey = waiting.map((s) => `${s.id}@${s.decision?.askedAt ?? 0}`).sort().join(",");
    const sig = run.budgetPaused ? `${run.runId}:budget:${run.spentUsd.toFixed(4)}/${run.maxCostUsd.toFixed(2)}${waitKey ? `:${waitKey}` : ""}` : `${run.runId}:waiting:${waitKey}`;
    return { sig, level: "warning", msg: `后台任务需要你拍板（${done}/${total}），请在对话中回复。` };
  }
  if (run.status === "ready_to_apply") return { sig: `${run.runId}:ready:${run.candidateCommit ?? ""}`, level: "info", msg: `后台改动已暂存待确认（${done}/${total}），请在对话中回复查看或写回。` };
  return null;
}
export function syncHostStatusUi(hostCtx: any, mode: RailsMode, run: RunState | null, opts?: { liveTransition?: boolean }): void {
  const ui = hostCtx?.ui;
  if (!ui) return;
  try { ui.setStatus?.(STATUS_KEY, formatStatusLine(mode, run)); } catch (err) { void err; }
  if (mode === "off") return;
  const key = run?.cwd ?? hostCtx?.cwd ?? "", notice = pickAttentionNotice(run, opts?.liveTransition === true);
  if (!notice) { NOTIFIED_SIGNATURES.delete(key); return; }
  if (typeof ui.notify !== "function" || NOTIFIED_SIGNATURES.get(key) === notice.sig) return;
  if (NOTIFIED_SIGNATURES.size >= 64) NOTIFIED_SIGNATURES.clear();
  NOTIFIED_SIGNATURES.set(key, notice.sig);
  try { ui.notify(notice.msg, notice.level); } catch (err) { void err; }
}

export function formatReadOnlyDagSummary(run: RunState | null): string {
  if (!run) return "当前项目没有任务计划记录。直接用自然语言描述任务即可开始。";
  const done = run.steps.filter((s) => s.status === "passed").length;
  const lines = [
    `任务计划 ${run.runId} · 状态: ${run.status} · 进度: ${done}/${run.steps.length}${run.spentUsd > 0 ? ` · 已用约 $${run.spentUsd.toFixed(3)}` : ""}`,
    `目标: ${run.goal}`,
  ];
  for (const s of run.steps) {
    const deps = s.dependsOn.length ? ` ← [${s.dependsOn.join(", ")}]` : "", hub = s.agentHubId ? ` (Agent Hub: ${s.agentHubId})` : "";
    const files = s.changedFiles.length ? ` · 改动 ${s.changedFiles.length} 文件` : "";
    const opts = s.decision?.options?.length ? ` (${s.decision.options.join(" / ")})` : "";
    const extra = s.decision ? ` · 待拍板: ${s.decision.question}${opts}` : (s.error ? ` · 错误: ${s.error}` : "");
    lines.push(`  • ${s.id}「${s.title}」[${s.mode}/${s.status}]${deps}${hub}${files}${extra}`);
  }
  if (run.undone) lines.push("本次写回已撤回。");
  if (run.budgetPaused) lines.push(`待拍板（预算上限）: ${formatBudgetPauseQuestion(run)}（继续执行 / 停止并保留已完成结果）`);
  if (run.error) lines.push(`提示: ${run.error}`);
  lines.push("查看各子代理实时日志或单独取消请按 Alt+A 打开原生 Agent Hub。");
  return lines.join("\n");
}
