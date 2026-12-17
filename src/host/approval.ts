import type { RunState, StepState } from "../core/types.ts";
import type { ApprovedApplyTarget, DagScheduler, SchedulerRuntime } from "../runner/dag-scheduler.ts";
import { approvePreview, computeRunVerifyConfigHash, sensitiveKey, type SensitiveScope } from "../runner/run-delivery.ts";
import { computeSuggestedBudgetCap, interpretBudgetDecision, isCandidateVerified, isConfirmedFailed, validateBudgetCap, type ReconciliationDecision } from "../runner/run-store.ts";
import { checkWorkspaceBaselineDrift } from "../runner/workspace-driver.ts";

export interface HostApplyApprovalInput extends SensitiveScope {
  repoKey: string; run: RunState; changedFiles: readonly string[];
  docDriftSummary?: string; inputEdits?: readonly string[]; unrestorableFiles?: readonly string[]; unverified?: readonly string[];
}
export interface HostApplyApprovalResult { approved: boolean; reason?: string; }
export interface HostBudgetApprovalResult { decision: "continue" | "stop" | "keep_paused"; newMaxCostUsd?: number; reason?: string; }
export interface HostReconciliationResult { decision: ReconciliationDecision; reason?: string; }
export const formatFileList = (files: readonly string[], max = 15): string =>
  files.length === 0 ? "(无)" : (files.length <= max ? files.join(", ") : `${files.slice(0, max).join(", ")}, … (+${files.length - max} more)`);
export interface SensitivePreviewRecord { epoch: number; runId: string; sig: string; turn: number; }
export const candidateApprovalSig = (run: RunState, scope: SensitiveScope, changed: readonly string[]): string =>
  JSON.stringify([run.cwd, run.runId, run.revision ?? 0, run.baseCommit, run.candidateCommit, sensitiveKey(scope), changed]);
export function recordSensitivePreview(
  previewTurns: Map<string, SensitivePreviewRecord>, turnState: { epoch: number; turn: number } | undefined,
  repoKey: string, run: RunState, scope: SensitiveScope, changed: readonly string[],
): string | undefined {
  if (run.status !== "ready_to_apply" || changed.length === 0) return undefined;
  const epoch = turnState?.epoch ?? 0, turn = turnState?.turn ?? 0;
  const sig = candidateApprovalSig(run, scope, changed), prev = previewTurns.get(repoKey);
  if (!prev || prev.epoch !== epoch || prev.runId !== run.runId || prev.sig !== sig) {
    previewTurns.set(repoKey, { epoch, runId: run.runId, sig, turn });
  }
  return sig;
}
export function checkSensitiveApplyBarrier(
  turnState: { epoch: number; turn: number; lastPromptAt?: number } | undefined, repoKey: string, run: RunState,
  scope: SensitiveScope, changed: readonly string[], previewTurns: Map<string, SensitivePreviewRecord>,
): string | null {
  const epoch = turnState?.epoch ?? 0, sig = candidateApprovalSig(run, scope, changed), rec = previewTurns.get(repoKey);
  const sameRun = Boolean(rec && rec.epoch === epoch && rec.runId === run.runId);
  if (scope.sensitiveFiles.length > 0) {
    if (!turnState) return "写回已拦截：无法核实受保护文件的跨轮确认，请在交互会话中重新 preview。";
    const files = scope.sensitiveFiles.join(", ");
    if (sameRun && rec!.sig === sig) {
      return turnState.turn <= rec!.turn
        ? `写回已拦截：本次改动包含受保护的规范/需求/技能文件 [${files}]，不可与 preview 在同一轮连续写回。请先向用户展示预览与敏感文件清单并结束本轮，待用户下一轮明确同意后再执行 apply。`
        : null;
    }
    if (run.sessionId && run.sensitivePreviewSig === sig && Boolean(turnState.lastPromptAt)) return null;
    return `写回已拦截：本次改动包含受保护的规范/需求/技能文件 [${files}]，必须先执行 preview 并向用户逐项说明后结束本轮，等待用户下一轮明确同意再 apply。`;
  } else if (sameRun && rec!.sig !== sig) return "写回已拦截：自上次 preview 以来候选改动已变化，请先重新执行 preview 展示最新差异后再确认写回。";
  return null;
}

export async function verifyHostApplyApproval(ctx: any, input: HostApplyApprovalInput): Promise<HostApplyApprovalResult> {
  if (ctx?.hasUI !== true || typeof ctx?.ui?.confirm !== "function") {
    return {
      approved: false,
      reason: "写回已拦截：当前会话无宿主交互确认界面（无 UI 模式），无法核实真人同意。候选改动已保留在隔离区，工作区未作修改；"
        + "请立即停轮告知用户在交互式 OMP 终端中确认写回，严禁从隔离目录直接复制文件绕过确认。",
    };
  }
  const hasSensitive = input.sensitiveFiles.length > 0;
  const title = hasSensitive ? "确认写回改动（含受保护规范/配置文件）" : "确认写回后台任务改动";
  const lines = [`项目：${input.repoKey}`, `任务：${input.run.goal}`, `改动文件（${input.changedFiles.length} 个）：${formatFileList(input.changedFiles, 15)}`];
  if (input.inputEdits?.length) lines.push("将叠加到未提交的文件：" + formatFileList(input.inputEdits));
  if (hasSensitive) {
    const linkNote = input.sensitiveLinks?.length ? `（符号链接映射：${input.sensitiveLinks.join(", ")}）` : "";
    lines.push(`⚠️ 受保护规范/配置文件（全部 ${input.sensitiveFiles.length} 个）：${input.sensitiveFiles.join(", ")}${linkNote}`);
  }
  if (input.docDriftSummary) lines.push(`文档同步提醒：${input.docDriftSummary}`);
  if (input.unverified?.length) lines.push(`⚠️ 待人工目检/未核验项（共 ${input.unverified.length} 项）：${formatFileList(input.unverified, 5)}`);
  const undoNote = input.unrestorableFiles?.length
    ? `⚠️ 注意：以下文件无法支持一键自动撤回（${input.unrestorableFiles.join(", ")}），请确认前自行保留备份。`
    : "确认将这些改动写回当前工作区吗？（写回后如未二次编辑可一键撤回）";
  lines.push(undoNote);
  try {
    const ok = (await ctx.ui.confirm(title, lines.join("\n"))) === true;
    return ok
      ? { approved: true }
      : {
          approved: false,
          reason: "写回已取消（rejected_by_user）：用户未确认并在宿主确认弹窗中主动取消了写回（并非缺少 confirm 参数，也不是工具故障）。"
            + "候选改动保留在隔离区，工作区未作任何修改。审批拒批高于任务完成，请立即停止并结束本轮向用户汇报；"
            + "严禁重试 apply、严禁从隔离目录或 .omp-rails/ 复制文件绕过确认。",
        };
  } catch { return { approved: false, reason: "写回已中止：宿主确认交互失败，工作区未作任何修改。" }; }
}
export async function verifyHostActionRetryApproval(ctx: any, run: RunState, step: StepState, answer: string): Promise<HostApplyApprovalResult> {
  if (ctx?.hasUI !== true || typeof ctx?.ui?.confirm !== "function") {
    return { approved: false, reason: "重新开放外部操作已拦截：当前会话无宿主交互确认界面（无 UI 模式），无法核实允许重做具有外部副作用的步骤；如需仅基于已有回执补证，请去掉 allowActionRetry 后重试。" };
  }
  const receipt = step.priorReceipt?.trim() ? `\n已有回执摘要：${step.priorReceipt.trim().slice(0, 240)}` : "";
  const body = `任务：${run.goal}\n步骤：${step.title} (${step.id})\n用户答复：${answer}${receipt}\n\n确认重新开放外部/命令工具执行权限吗？（可能导致外部系统被再次操作）`;
  try {
    const ok = (await ctx.ui.confirm("确认重新开放外部操作权限", body)) === true;
    return ok
      ? { approved: true }
      : {
          approved: false,
          reason: "重新开放外部操作已取消（rejected_by_user）：用户未确认并在宿主确认弹窗中主动取消了授权（并非缺少参数或工具故障）。"
            + "步骤保持等待拍板状态；请立即停轮告知用户，严禁重试或绕过。",
        };
  } catch { return { approved: false, reason: "重新开放外部操作已中止：宿主确认交互失败，步骤保持等待拍板状态。" }; }
}
async function confirmExternalFallback(
  ctx: any, run: RunState, step: StepState, answer: string, allowRetry: boolean, kept: (msg?: string) => HostReconciliationResult,
): Promise<HostReconciliationResult> {
  const receipt = step.priorReceipt?.trim() ? `\n已有回执摘要：${step.priorReceipt.trim().slice(0, 240)}` : "";
  const pathNote = step.receiptPath ? `\n回执日志：${step.receiptPath}` : "";
  const confirmFailed = Boolean(step.supersededByFirstPass && isConfirmedFailed(answer));
  const prompt = allowRetry
    ? "确认重新开放外部/命令工具执行权限吗？（可能导致外部系统被再次操作）"
    : (confirmFailed ? "确认记录该外部操作未成功（不重放）吗？" : "确认该外部操作已人工核实完成，并放行后续步骤吗？（不会重放该操作）");
  const title = allowRetry ? "确认重新开放外部操作权限" : (confirmFailed ? "确认外部操作未成功" : "确认外部操作已核实完成");
  const body = `任务：${run.goal}\n步骤：${step.title} (${step.id})\n用户答复：${answer}${receipt}${pathNote}\n\n${prompt}`;
  if ((await ctx.ui.confirm(title, body)) === true) return { decision: allowRetry ? "retry" : (confirmFailed ? "failed" : "confirmed") };
  return kept(allowRetry ? "重新开放外部操作已取消（rejected_by_user）：用户未确认并在宿主确认弹窗中主动取消了授权；请立即停轮告知用户，严禁重试或绕过。" : undefined);
}
export async function verifyHostExternalReconciliation(
  ctx: any, run: RunState, step: StepState, answer: string, allowRetry: boolean, canOfferRetry: boolean,
): Promise<HostReconciliationResult> {
  if (ctx?.hasUI !== true || (typeof ctx?.ui?.select !== "function" && typeof ctx?.ui?.confirm !== "function")) {
    return {
      decision: "keep_paused",
      reason: allowRetry
        ? "重新开放外部操作已拦截：当前会话无宿主交互确认界面（无 UI 模式），无法核实允许重做具有外部副作用的步骤；如需仅基于已有回执补证，请去掉 allowActionRetry 后重试。"
        : "外部操作核实已拦截：当前会话无宿主交互确认界面（无 UI 模式），无法核实外部系统实际状态；可回复「取消本次任务」安全结束，或在交互式终端中确认。",
    };
  }
  const optDone = "已人工核实完成（放行后续，不重放）", optFailed = "已确认未成功（记录失败，不重放）";
  const optRetry = "已确认未成功，重新开放工具重跑（可能再次操作外部系统）", optKeep = "保持暂停（暂不放行）", optCancel = "取消本次任务";
  const kept = (msg?: string): HostReconciliationResult => ({ decision: "keep_paused", reason: msg ?? "外部操作仍处于待核实状态（未确认放行），步骤保持暂停。" });
  const title = `请核实外部操作状态：${step.title} (${step.id}) · 任务：${run.goal}（用户答复：${answer.slice(0, 80)}）`;
  try {
    if (typeof ctx?.ui?.select !== "function") return await confirmExternalFallback(ctx, run, step, answer, allowRetry, kept);
    const choices = step.supersededByFirstPass
      ? [optDone, optFailed, optKeep, optCancel]
      : (allowRetry ? [optRetry, optDone, optKeep, optCancel] : (canOfferRetry ? [optDone, optRetry, optKeep, optCancel] : [optDone, optKeep, optCancel]));
    const picked = await ctx.ui.select(title, choices);
    if (picked === optDone) return { decision: "confirmed" };
    if (picked === optFailed) return { decision: "failed" };
    if (picked === optRetry) return { decision: "retry" };
    if (picked === optCancel) return { decision: "cancel_run" };
    return kept(allowRetry ? "重新开放外部操作已取消（rejected_by_user）：用户未确认并在宿主界面保持暂停；请立即停轮告知用户，严禁重试或绕过。" : undefined);
  } catch { return kept("外部操作核实交互失败，步骤保持等待拍板状态。"); }
}
export async function verifyHostBudgetApproval(ctx: any, run: RunState, targetCapUsd: number): Promise<HostBudgetApprovalResult> {
  if (ctx?.hasUI !== true) {
    return { decision: "keep_paused", reason: `预算续批已拦截：当前会话无宿主交互确认界面，无法核实将总预算上限提高至 $${targetCapUsd.toFixed(2)}。计划保持暂停，可回答“停止并保留已完成结果”结束任务。` };
  }
  const optContinue = `提高总上限至 $${targetCapUsd.toFixed(2)} 并继续`, optKeep = "保持暂停", optStop = "停止并保留已完成结果";
  const kept = (msg?: string): HostBudgetApprovalResult => ({ decision: "keep_paused", reason: msg ?? `已保持预算暂停（上限维持 $${run.maxCostUsd.toFixed(2)}），未派发新步骤。` });
  const title = `预算已达上限（已用 $${run.spentUsd.toFixed(3)} / 原上限 $${run.maxCostUsd.toFixed(2)}；已在途调用仍可能产生费用）`;
  try {
    if (typeof ctx?.ui?.select === "function") {
      const picked = await ctx.ui.select(title, [optContinue, optKeep, optStop]);
      return picked === optContinue ? { decision: "continue", newMaxCostUsd: targetCapUsd } : (picked === optStop ? { decision: "stop" } : kept());
    }
    if (typeof ctx?.ui?.confirm === "function") {
      const ok = (await ctx.ui.confirm("确认提高任务预算上限", `${title}\n是否确认将本次总预算上限提高至 $${targetCapUsd.toFixed(2)} 并继续？`)) === true;
      return ok ? { decision: "continue", newMaxCostUsd: targetCapUsd } : kept();
    }
  } catch { return kept(`预算确认交互失败，已保持暂停（上限维持 $${run.maxCostUsd.toFixed(2)}）。`); }
  return kept(`当前宿主不支持预算确认交互，已保持暂停（上限维持 $${run.maxCostUsd.toFixed(2)}）。`);
}
export async function resolveVerifiedBudgetAnswer(input: {
  ctx: any; scheduler: DagScheduler; run: RunState; answer: string; rawNewCap: unknown; runtime: SchedulerRuntime; humanPrompts?: readonly string[];
}): Promise<{ run: RunState; heading: string; blocked?: boolean }> {
  const { ctx, scheduler, run, answer, rawNewCap, runtime, humanPrompts } = input;
  const guard = { expectedRunId: run.runId, humanPrompts };
  const targetCap = rawNewCap != null && rawNewCap !== "" ? Number(rawNewCap) : computeSuggestedBudgetCap(run);
  const stop = interpretBudgetDecision(answer) === "stop";
  if (!stop) validateBudgetCap(run, targetCap);
  const approval: HostBudgetApprovalResult = stop ? { decision: "stop" } : await verifyHostBudgetApproval(ctx, run, targetCap);
  const updated = await scheduler.answerDecision("", answer, runtime, { budgetDecision: approval.decision, newMaxCostUsd: approval.newMaxCostUsd, ...guard });
  if (approval.decision === "keep_paused") return { run: updated, heading: approval.reason ?? "已保持预算暂停。", blocked: true };
  if (approval.decision === "stop") return { run: updated, heading: "已停止继续消耗预算。请按可取回的成果汇报，勿将未审核草稿计入交付。" };
  return { run: updated, heading: `已将本次总预算上限提高至 $${updated.maxCostUsd.toFixed(2)}。` };
}
export async function confirmCandidateApply(input: Omit<HostApplyApprovalInput, "run"> & {
  ctx: any; scheduler: DagScheduler; cur: RunState; isTrusted: boolean;
}): Promise<{ ok: true; approved: ApprovedApplyTarget } | { ok: false; message: string }> {
  const { ctx, scheduler, cur, isTrusted, changedFiles } = input;
  const driftBefore = checkWorkspaceBaselineDrift(cur, changedFiles);
  if (driftBefore) return { ok: false, message: `写回已中止：${driftBefore}` };
  const expectedSig = candidateApprovalSig(cur, input, changedFiles), expectedRev = cur.revision ?? 0;
  const unrestorableFiles = [...(input.unrestorableFiles ?? [])];
  const approval = await verifyHostApplyApproval(ctx, { ...input, run: cur });
  if (!approval.approved) return { ok: false, message: approval.reason ?? "写回已取消。" };
  const latest = scheduler.hydrate(cur.cwd);
  if (!latest || latest.runId !== cur.runId || latest.status !== "ready_to_apply" || (latest.revision ?? 0) !== expectedRev) {
    return { ok: false, message: "写回已中止：确认期间计划状态或修订已变更，请重新 preview 后再确认。" };
  }
  const driftAfter = checkWorkspaceBaselineDrift(latest, changedFiles);
  if (driftAfter) return { ok: false, message: `写回已中止：确认期间工作区基线已变更（${driftAfter}）` };
  if (latest.candidateCommit && !isCandidateVerified(latest, computeRunVerifyConfigHash(latest, isTrusted))) {
    return { ok: false, message: "写回已中止：确认期间项目校验规则已变更，请先执行 resume 按最新规则复验后再确认。" };
  }
  const recheck = scheduler.previewApply(isTrusted), recheckFiles = recheck.preview?.changedFiles ?? [];
  if (candidateApprovalSig(latest, recheck.governance, recheckFiles) !== expectedSig) {
    return { ok: false, message: "写回已中止：确认期间候选改动内容已变化，请重新 preview 后再确认。" };
  }
  return { ok: true, approved: approvePreview({ ...recheck, unrestorableFiles }) };
}
