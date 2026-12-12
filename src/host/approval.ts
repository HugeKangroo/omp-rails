import type { RunState } from "../core/types.ts";
import type { DagScheduler, SchedulerRuntime } from "../runner/dag-scheduler.ts";
import { computeSuggestedBudgetCap, MAX_BUDGET_CAP_USD, STOP_ANSWER_RE } from "../runner/run-store.ts";

export interface HostApplyApprovalInput {
  repoKey: string; run: RunState; changedFiles: readonly string[]; sensitiveFiles: readonly string[]; sensitiveLinks?: readonly string[]; docDriftSummary?: string;
}
export interface HostApplyApprovalResult { approved: boolean; reason?: string; }
export interface HostBudgetApprovalResult { decision: "continue" | "stop" | "keep_paused"; newMaxCostUsd?: number; reason?: string; }

export const formatFileList = (files: readonly string[], max = 15): string =>
  files.length === 0 ? "(无)" : (files.length <= max ? files.join(", ") : `${files.slice(0, max).join(", ")}, … (+${files.length - max} more)`);

export function candidateApprovalSig(run: RunState, sensitive: readonly string[], changed: readonly string[]): string {
  return [run.cwd, run.runId, run.baseCommit ?? "", run.candidateCommit ?? "", sensitive.join(","), changed.join(",")].join("|");
}

export async function verifyHostApplyApproval(ctx: any, input: HostApplyApprovalInput): Promise<HostApplyApprovalResult> {
  if (ctx?.hasUI !== true || typeof ctx?.ui?.confirm !== "function") {
    return {
      approved: false,
      reason: "写回已拦截：当前会话无宿主交互确认界面（无 UI 模式），无法核实真人同意。候选改动已保留在隔离区，工作区未作修改；请在交互式 OMP 终端中确认写回。",
    };
  }
  const hasSensitive = input.sensitiveFiles.length > 0;
  const title = hasSensitive ? "确认写回改动（含受保护规范/配置文件）" : "确认写回后台任务改动";
  const lines = [
    `项目：${input.repoKey}`,
    `计划：${input.run.runId}（基线 ${input.run.baseCommit?.slice(0, 8) ?? "-"} → 候选 ${input.run.candidateCommit?.slice(0, 8) ?? "-"}）`,
    `改动文件（${input.changedFiles.length} 个）：${formatFileList(input.changedFiles, 15)}`,
  ];
  if (hasSensitive) {
    const linkNote = input.sensitiveLinks?.length ? `（符号链接映射：${input.sensitiveLinks.join(", ")}）` : "";
    lines.push(`⚠️ 受保护规范/配置文件：${formatFileList(input.sensitiveFiles, 15)}${linkNote}`);
  }
  if (input.docDriftSummary) lines.push(`文档同步提醒：${input.docDriftSummary}`);
  lines.push("确认将这些改动写回当前工作区吗？（写回后如未二次编辑可一键撤回）");
  try {
    const ok = (await ctx.ui.confirm(title, lines.join("\n"))) === true;
    return ok ? { approved: true } : { approved: false, reason: "写回已取消：用户未确认本次写回，候选改动保留在隔离区，工作区未作任何修改。" };
  } catch { return { approved: false, reason: "写回已中止：宿主确认交互失败，工作区未作任何修改。" }; }
}

export async function verifyHostBudgetApproval(ctx: any, run: RunState, targetCapUsd: number): Promise<HostBudgetApprovalResult> {
  if (ctx?.hasUI !== true) {
    return {
      decision: "keep_paused",
      reason: `预算续批已拦截：当前会话无宿主交互确认界面，无法核实将总预算上限提高至 $${targetCapUsd.toFixed(2)}。计划保持暂停，可回答“停止并保留已完成结果”结束任务。`,
    };
  }
  const optContinue = `提高总上限至 $${targetCapUsd.toFixed(2)} 并继续`;
  const optKeep = "保持暂停";
  const optStop = "停止并保留已完成结果";
  const kept = (msg?: string): HostBudgetApprovalResult => ({ decision: "keep_paused", reason: msg ?? `已保持预算暂停（上限维持 $${run.maxCostUsd.toFixed(2)}），未派发新步骤。` });
  const title = `预算已达上限（已用 $${run.spentUsd.toFixed(3)} / 原上限 $${run.maxCostUsd.toFixed(2)}；已在途调用仍可能产生费用）`;
  try {
    if (typeof ctx?.ui?.select === "function") {
      const picked = await ctx.ui.select(title, [optContinue, optKeep, optStop]);
      if (picked === optContinue) return { decision: "continue", newMaxCostUsd: targetCapUsd };
      if (picked === optStop) return { decision: "stop" };
      return kept();
    }
    if (typeof ctx?.ui?.confirm === "function") {
      const ok = (await ctx.ui.confirm("确认提高任务预算上限", `${title}\n是否确认将本次总预算上限提高至 $${targetCapUsd.toFixed(2)} 并继续？`)) === true;
      return ok ? { decision: "continue", newMaxCostUsd: targetCapUsd } : kept();
    }
  } catch { return kept(`预算确认交互失败，已保持暂停（上限维持 $${run.maxCostUsd.toFixed(2)}）。`); }
  return kept(`当前宿主不支持预算确认交互，已保持暂停（上限维持 $${run.maxCostUsd.toFixed(2)}）。`);
}

export async function resolveVerifiedBudgetAnswer(input: {
  ctx: any; scheduler: DagScheduler; run: RunState; answer: string; rawNewCap: unknown; runtime: SchedulerRuntime;
}): Promise<{ run: RunState; heading: string; blocked?: boolean }> {
  const { ctx, scheduler, run, answer, rawNewCap, runtime } = input;
  if (STOP_ANSWER_RE.test(answer)) {
    const stopped = await scheduler.answerDecision("", answer, runtime, { budgetDecision: "stop" });
    return { run: stopped, heading: "已停止继续消耗预算并保留已完成结果。" };
  }
  const targetCap = rawNewCap !== undefined ? Number(rawNewCap) : computeSuggestedBudgetCap(run);
  if (!Number.isFinite(targetCap) || targetCap <= run.spentUsd || targetCap > MAX_BUDGET_CAP_USD) {
    throw new Error(`新的总预算上限无效（须大于当前已用 $${run.spentUsd.toFixed(3)} 且不超过 $${MAX_BUDGET_CAP_USD}）。`);
  }
  const approval = await verifyHostBudgetApproval(ctx, run, targetCap);
  if (approval.decision === "keep_paused") return { run, heading: approval.reason ?? "已保持预算暂停。", blocked: true };
  const latest = scheduler.getRun();
  if (!latest || latest.runId !== run.runId || !latest.budgetPaused) throw new Error("确认期间任务状态已变更，请先查看最新状态。");
  const updated = await scheduler.answerDecision("", answer, runtime, { budgetDecision: approval.decision, newMaxCostUsd: approval.newMaxCostUsd });
  const heading = updated.status === "running"
    ? `已将本次总预算上限提高至 $${updated.maxCostUsd.toFixed(2)} 并继续执行（请结束本轮等待自动唤醒，切勿轮询）。`
    : "已按用户决定停止预算续批并更新当前计划状态。";
  return { run: updated, heading };
}

export async function confirmCandidateApply(input: {
  ctx: any; repoKey: string; scheduler: DagScheduler; cur: RunState; isTrusted: boolean;
  changedFiles: readonly string[]; sensitiveFiles: readonly string[]; sensitiveLinks?: readonly string[]; docDriftSummary?: string;
}): Promise<{ ok: true } | { ok: false; message: string }> {
  const { ctx, repoKey, scheduler, cur, isTrusted, changedFiles, sensitiveFiles, sensitiveLinks, docDriftSummary } = input;
  const expectedSig = candidateApprovalSig(cur, sensitiveFiles, changedFiles);
  const approval = await verifyHostApplyApproval(ctx, { repoKey, run: cur, changedFiles, sensitiveFiles, sensitiveLinks, docDriftSummary });
  if (!approval.approved) return { ok: false, message: approval.reason ?? "写回已取消。" };
  const latest = scheduler.getRun();
  if (!latest || latest.runId !== cur.runId || latest.status !== "ready_to_apply") {
    return { ok: false, message: "写回已中止：确认期间计划状态已变更，请重新 preview 后再确认。" };
  }
  const recheck = scheduler.previewApply(isTrusted);
  if (candidateApprovalSig(latest, recheck.governance.sensitiveFiles, recheck.preview?.changedFiles ?? []) !== expectedSig) {
    return { ok: false, message: "写回已中止：确认期间候选改动内容已变化，请重新 preview 后再确认。" };
  }
  return { ok: true };
}
