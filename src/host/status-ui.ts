import type { RailsMode, RunState } from "../core/types.ts";
import { formatBudgetPauseQuestion } from "../runner/run-store.ts";

const STATUS_KEY = "omp-rails";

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
    const waitLabel = run.budgetPaused ? (waiting > 0 ? `${waiting} 待拍板 + 预算确认` : "预算待确认") : `${waiting} 待拍板`;
    return running > 0
      ? `后台任务 ${running} 进行中 · ${waitLabel} · 请在对话中回复`
      : `后台任务待拍板 (${done}/${total}) · 请在对话中回复`;
  }
  if (run.status === "paused") return `后台任务已暂停 (${done}/${total}) · 可随时继续`;
  if (run.status === "verifying") return `后台改动集成校验中 (${done}/${total}) · 请稍候`;
  if (run.status === "applying") return `后台改动写回中 (${done}/${total}) · 请稍候`;
  if (run.status === "ready_to_apply") return `后台改动已就绪 (${done}/${total}) · 请在对话中回复确认写回或放弃`;
  if (run.status === "apply_failed") return `写回中断需人工核对 (${done}/${total}) · 请检查工作区`;
  if (run.status === "failed") return `后台任务有阻塞 (${done}/${total}) · 按 Alt+A 看详情`;
  return `后台任务 ${done}/${total} 完成 · ${running} 进行中 · Alt+A 看详情`;
}

export function syncHostStatusUi(hostCtx: any, mode: RailsMode, run: RunState | null): void {
  const ui = hostCtx?.ui;
  if (!ui) return;
  try { ui.setStatus?.(STATUS_KEY, formatStatusLine(mode, run)); } catch (err) { void err; }
}

export function formatReadOnlyDagSummary(run: RunState | null): string {
  if (!run) return "当前项目没有任务计划记录。直接用自然语言描述任务即可开始。";
  const done = run.steps.filter((s) => s.status === "passed").length;
  const lines = [
    `任务计划 ${run.runId} · 状态: ${run.status} · 进度: ${done}/${run.steps.length}${run.spentUsd > 0 ? ` · 已用约 $${run.spentUsd.toFixed(3)}` : ""}`,
    `目标: ${run.goal}`,
  ];
  for (const s of run.steps) {
    const deps = s.dependsOn.length > 0 ? ` ← [${s.dependsOn.join(", ")}]` : "";
    const hub = s.agentHubId ? ` (Agent Hub: ${s.agentHubId})` : "";
    const files = s.changedFiles.length > 0 ? ` · 改动 ${s.changedFiles.length} 文件` : "";
    const opts = s.decision?.options?.length ? ` (${s.decision.options.join(" / ")})` : "";
    const extra = s.decision
      ? ` · 待拍板: ${s.decision.question}${opts}`
      : (s.error ? ` · 错误: ${s.error}` : "");
    lines.push(`  • ${s.id}「${s.title}」[${s.mode}/${s.status}]${deps}${hub}${files}${extra}`);
  }
  if (run.budgetPaused) {
    lines.push(`待拍板（预算上限）: ${formatBudgetPauseQuestion(run)}（继续执行 / 停止并保留已完成结果）`);
  }
  if (run.error) lines.push(`提示: ${run.error}`);
  lines.push("查看各子代理实时日志或单独取消请按 Alt+A 打开原生 Agent Hub。");
  return lines.join("\n");
}
