import type { RunState, StepState } from "../core/types.ts";
import type { ApprovedApplyTarget, DagScheduler, SchedulerRuntime } from "../runner/dag-scheduler.ts";
import { computeRunVerifyConfigHash } from "../runner/run-delivery.ts";
import { computeSuggestedBudgetCap, isCandidateVerified, isStopAnswer, MAX_BUDGET_CAP_USD } from "../runner/run-store.ts";
import { checkWorkspaceBaselineDrift } from "../runner/workspace-driver.ts";

export interface HostApplyApprovalInput {
  repoKey: string; run: RunState; changedFiles: readonly string[]; sensitiveFiles: readonly string[];
  sensitiveLinks?: readonly string[]; docDriftSummary?: string; unrestorableFiles?: readonly string[]; unverified?: readonly string[];
}
export interface HostApplyApprovalResult { approved: boolean; reason?: string; }
export interface HostBudgetApprovalResult { decision: "continue" | "stop" | "keep_paused"; newMaxCostUsd?: number; reason?: string; }
export const formatFileList = (files: readonly string[], max = 15): string =>
  files.length === 0 ? "(无)" : (files.length <= max ? files.join(", ") : `${files.slice(0, max).join(", ")}, … (+${files.length - max} more)`);
export interface SensitivePreviewRecord { epoch: number; runId: string; sig: string; turn: number; }
export const previewSig = (run: RunState, sensitive: readonly string[], changed: readonly string[]): string =>
  `${candidateApprovalSig(run, sensitive, changed)}|${run.updatedAt}`;
export function recordSensitivePreview(
  previewTurns: Map<string, SensitivePreviewRecord>, turnState: { epoch: number; turn: number } | undefined,
  repoKey: string, run: RunState, sensitive: readonly string[], changed: readonly string[],
): void {
  if (!turnState || run.status !== "ready_to_apply" || sensitive.length === 0) return;
  const sig = previewSig(run, sensitive, changed), prev = previewTurns.get(repoKey);
  if (!prev || prev.epoch !== turnState.epoch || prev.runId !== run.runId || prev.sig !== sig) {
    previewTurns.set(repoKey, { epoch: turnState.epoch, runId: run.runId, sig, turn: turnState.turn });
  }
}
export function checkSensitiveApplyBarrier(
  turnState: { epoch: number; turn: number } | undefined, repoKey: string, run: RunState,
  sensitive: readonly string[], changed: readonly string[], previewTurns: Map<string, SensitivePreviewRecord>,
): string | null {
  if (!turnState || sensitive.length === 0) return null;
  const sig = previewSig(run, sensitive, changed), rec = previewTurns.get(repoKey), files = sensitive.join(", ");
  if (!rec || rec.epoch !== turnState.epoch || rec.runId !== run.runId || rec.sig !== sig) {
    return `写回已拦截：本次改动包含受保护的规范/需求/技能文件 [${files}]，必须先执行 preview 并向用户逐项说明后结束本轮，等待用户下一轮明确同意再 apply。`;
  }
  if (turnState.turn <= rec.turn) {
    return `写回已拦截：本次改动包含受保护的规范/需求/技能文件 [${files}]，不可与 preview 在同一轮连续写回。请先向用户展示预览与敏感文件清单并结束本轮，待用户下一轮明确同意后再执行 apply。`;
  }
  return null;
}
export const candidateApprovalSig = (run: RunState, sensitive: readonly string[], changed: readonly string[]): string =>
  [run.cwd, run.runId, run.baseCommit ?? "", run.candidateCommit ?? "", sensitive.join(","), changed.join(",")].join("|");

export async function verifyHostApplyApproval(ctx: any, input: HostApplyApprovalInput): Promise<HostApplyApprovalResult> {
  if (ctx?.hasUI !== true || typeof ctx?.ui?.confirm !== "function") {
    return { approved: false, reason: "写回已拦截：当前会话无宿主交互确认界面（无 UI 模式），无法核实真人同意。候选改动已保留在隔离区，工作区未作修改；请在交互式 OMP 终端中确认写回。" };
  }
  const hasSensitive = input.sensitiveFiles.length > 0;
  const title = hasSensitive ? "确认写回改动（含受保护规范/配置文件）" : "确认写回后台任务改动";
  const lines = [`项目：${input.repoKey}`, `任务：${input.run.goal}`, `改动文件（${input.changedFiles.length} 个）：${formatFileList(input.changedFiles, 15)}`];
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
    return ok ? { approved: true } : { approved: false, reason: "写回已取消：用户未确认本次写回，候选改动保留在隔离区，工作区未作任何修改。" };
  } catch { return { approved: false, reason: "写回已中止：宿主确认交互失败，工作区未作任何修改。" }; }
}

export async function verifyHostActionRetryApproval(
  ctx: any, run: RunState, step: StepState, answer: string,
): Promise<HostApplyApprovalResult> {
  if (ctx?.hasUI !== true || typeof ctx?.ui?.confirm !== "function") {
    return {
      approved: false,
      reason: "重新开放外部操作已拦截：当前会话无宿主交互确认界面（无 UI 模式），无法核实允许重做具有外部副作用的步骤；如需仅基于已有回执补证，请去掉 allowActionRetry 后重试。",
    };
  }
  const receipt = step.priorReceipt?.trim() ? `\n已有回执摘要：${step.priorReceipt.trim().slice(0, 240)}` : "";
  const body = `任务：${run.goal}\n步骤：${step.title} (${step.id})\n用户答复：${answer}${receipt}\n\n确认重新开放外部/命令工具执行权限吗？（可能导致外部系统被再次操作）`;
  try {
    const ok = (await ctx.ui.confirm("确认重新开放外部操作权限", body)) === true;
    return ok ? { approved: true } : { approved: false, reason: "重新开放外部操作已取消：用户未确认再次执行，步骤保持等待拍板状态。" };
  } catch { return { approved: false, reason: "重新开放外部操作已中止：宿主确认交互失败，步骤保持等待拍板状态。" }; }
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
  const guard = { expectedRunId: run.runId, expectedRevision: run.revision ?? 0 };
  if (isStopAnswer(answer)) {
    const stopped = await scheduler.answerDecision("", answer, runtime, { budgetDecision: "stop", ...guard });
    return { run: stopped, heading: "已停止继续消耗预算并保留已完成结果。" };
  }
  const targetCap = rawNewCap !== undefined ? Number(rawNewCap) : computeSuggestedBudgetCap(run);
  if (!Number.isFinite(targetCap) || targetCap <= run.spentUsd || targetCap > MAX_BUDGET_CAP_USD) {
    throw new Error(`新的总预算上限无效（须大于当前已用 $${run.spentUsd.toFixed(3)} 且不超过 $${MAX_BUDGET_CAP_USD}）。`);
  }
  const approval = await verifyHostBudgetApproval(ctx, run, targetCap);
  if (approval.decision === "keep_paused") return { run, heading: approval.reason ?? "已保持预算暂停。", blocked: true };
  const latest = scheduler.hydrate(run.cwd);
  if (!latest || latest.runId !== guard.expectedRunId || !latest.budgetPaused || (latest.revision ?? 0) !== guard.expectedRevision) {
    throw new Error("确认期间任务状态或修订已变更，请先查看最新状态。");
  }
  const updated = await scheduler.answerDecision("", answer, runtime, { budgetDecision: approval.decision, newMaxCostUsd: approval.newMaxCostUsd, ...guard });
  const heading = updated.status === "running"
    ? `已将本次总预算上限提高至 $${updated.maxCostUsd.toFixed(2)} 并继续执行（请结束本轮等待自动唤醒，切勿轮询）。`
    : "已按用户决定停止预算续批并更新当前计划状态。";
  return { run: updated, heading };
}

export async function confirmCandidateApply(input: {
  ctx: any; repoKey: string; scheduler: DagScheduler; cur: RunState; isTrusted: boolean;
  changedFiles: readonly string[]; sensitiveFiles: readonly string[]; sensitiveLinks?: readonly string[];
  docDriftSummary?: string; unrestorableFiles?: readonly string[]; unverified?: readonly string[];
}): Promise<{ ok: true; approved: ApprovedApplyTarget } | { ok: false; message: string }> {
  const { ctx, repoKey, scheduler, cur, isTrusted, changedFiles, sensitiveFiles, sensitiveLinks, docDriftSummary, unrestorableFiles, unverified } = input;
  const driftBefore = checkWorkspaceBaselineDrift(cur, changedFiles);
  if (driftBefore) return { ok: false, message: `写回已中止：${driftBefore}` };
  const expectedSig = candidateApprovalSig(cur, sensitiveFiles, changedFiles), expectedRev = cur.revision ?? 0;
  const approval = await verifyHostApplyApproval(ctx, { repoKey, run: cur, changedFiles, sensitiveFiles, sensitiveLinks, docDriftSummary, unrestorableFiles, unverified });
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
  if (candidateApprovalSig(latest, recheck.governance.sensitiveFiles, recheckFiles) !== expectedSig) {
    return { ok: false, message: "写回已中止：确认期间候选改动内容已变化，请重新 preview 后再确认。" };
  }
  return {
    ok: true,
    approved: {
      runId: latest.runId, revision: latest.revision ?? 0, baseCommit: latest.baseCommit,
      candidateCommit: latest.candidateCommit, verifiedConfigHash: latest.verifiedConfigHash, changedFiles: [...recheckFiles],
    },
  };
}
