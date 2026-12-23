import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { ReconciliationDecision } from "../core/decisions.ts";
import { isGuidedMode, type RailsMode, type RunState, type StepState } from "../core/types.ts";
import type { ApprovedApplyTarget, DagScheduler } from "../runner/dag-scheduler.ts";
import { approvePreview, sensitiveKey, type SensitiveScope } from "../runner/run-delivery.ts";
import { isCandidateVerified } from "../runner/run-store.ts";
import { computeRunVerifyConfigHash } from "../runner/run-verify.ts";
import { checkWorkspaceBaselineDrift } from "../runner/workspace-driver.ts";

interface HostApplyApprovalInput extends SensitiveScope {
  repoKey: string; run: RunState; changedFiles: readonly string[];
  docDriftSummary?: string; inputEdits?: readonly string[]; unrestorableFiles?: readonly string[]; unverified?: readonly string[];
}
interface HostApplyApprovalResult { approved: boolean; reason?: string; }
interface HostReconciliationResult { decision: ReconciliationDecision; reason?: string; }
export const formatFileList = (files: readonly string[], max = 15): string =>
  files.length === 0 ? "(无)" : (files.length <= max ? files.join(", ") : `${files.slice(0, max).join(", ")}, … (+${files.length - max} more)`);
export interface SensitivePreviewRecord { epoch: number; runId: string; sig: string; turn: number; }
const candidateApprovalSig = (run: RunState, scope: SensitiveScope, changed: readonly string[]): string =>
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
    const files = scope.sensitiveFiles.join(", ");
    if ((sameRun && rec!.sig === sig) || run.previewedCandidateSig === sig) return null;
    return `写回已拦截：本次改动包含受保护的规范/需求/技能文件 [${files}]，必须先执行 dag_apply(action="preview") 核对并向用户简述差异，再在同一轮调用 dag_apply(action="apply") 发起确认。`;
  }
  if (sameRun && rec!.sig !== sig) return "写回已拦截：自上次 preview 以来候选改动已变化，请先重新执行 preview 展示最新差异后再确认写回。";
  return null;
}

export async function promptHostConfirm(
  ctx: any,
  spec: { title: string; body: string; noUiReason: string; cancelReason: string; errorReason: string },
): Promise<HostApplyApprovalResult> {
  if (ctx?.hasUI !== true || typeof ctx?.ui?.confirm !== "function") return { approved: false, reason: spec.noUiReason };
  try {
    return (await ctx.ui.confirm(spec.title, spec.body)) === true ? { approved: true } : { approved: false, reason: spec.cancelReason };
  } catch { return { approved: false, reason: spec.errorReason }; }
}

function describeActionPauseCause(step: StepState): string {
  const reasons: string[] = ["该步骤设为不可自动重试的一次性外部操作（为防重复提交已锁定重跑）"];
  const feedback = step.repair?.feedback?.trim();
  const question = step.decision?.question?.trim();
  if (feedback) reasons.push(`上轮复核/校验未通过：${feedback.replace(/\s+/g, " ").slice(0, 200)}`);
  else if (question) reasons.push(question.replace(/\s+/g, " ").slice(0, 200));
  return reasons.join("；");
}

function summarizeActionReceipt(step: StepState): string {
  const raw = step.priorReceipt?.trim();
  if (!raw) return "";
  const lines = raw.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("[assistant-summary] "));
  const picked = lines.slice(-2).join(" | ") || raw;
  return picked.replace(/\s+/g, " ").slice(0, 240);
}

function formatActionStepBody(run: RunState, step: StepState, answer: string, prompt: string, includePath = false): string {
  const cause = describeActionPauseCause(step);
  const receiptText = summarizeActionReceipt(step);
  const receipt = receiptText ? `\n上轮外部回执：${receiptText}` : "";
  const pathNote = includePath && step.receiptPath ? `\n回执日志：${step.receiptPath}` : "";
  return `任务：${run.goal}\n步骤：${step.title} (${step.id})\n触发原因：${cause}\n你的答复：${answer}${receipt}${pathNote}\n\n${prompt}`;
}

export async function verifyHostApplyApproval(ctx: any, input: HostApplyApprovalInput): Promise<HostApplyApprovalResult> {
  const hasSensitive = input.sensitiveFiles.length > 0;
  const title = hasSensitive ? "确认写回改动（含受保护规范/配置文件）" : "确认写回后台任务改动";
  const lines = [`项目：${input.repoKey}`, `任务：${input.run.goal}`, `改动文件（${input.changedFiles.length} 个）：${formatFileList(input.changedFiles, 15)}`];
  if (input.inputEdits?.length) lines.push("将叠加到未提交的文件：" + formatFileList(input.inputEdits));
  if (hasSensitive) {
    const linkNote = input.sensitiveLinks?.length ? `（符号链接映射：${input.sensitiveLinks.join(", ")}）` : "";
    lines.push(`⚠️ 受保护规范/配置文件（全部 ${input.sensitiveFiles.length} 个，会持久影响后续 AI 规则、盲审或自动校验命令）：${input.sensitiveFiles.join(", ")}${linkNote}`);
  }
  if (input.docDriftSummary) lines.push(`文档同步提醒：${input.docDriftSummary}`);
  if (input.unverified?.length) lines.push(`⚠️ 待人工目检/未核验项（共 ${input.unverified.length} 项）：${formatFileList(input.unverified, 5)}`);
  lines.push(input.unrestorableFiles?.length
    ? `⚠️ 注意：以下文件无法支持一键自动撤回（${input.unrestorableFiles.join(", ")}），请确认前自行保留备份。`
    : "确认将这些改动写回当前工作区吗？（写回后如未二次编辑可一键撤回）");
  return promptHostConfirm(ctx, {
    title, body: lines.join("\n"),
    noUiReason: "写回已拦截：当前会话无宿主交互确认界面（无 UI 模式），无法核实真人同意。候选改动已保留在隔离区，工作区未作修改；"
      + "请立即停轮告知用户在交互式 OMP 终端中确认写回，严禁从隔离目录直接复制文件绕过确认。",
    cancelReason: "写回已取消（rejected_by_user）：用户未确认并在宿主确认弹窗中主动取消了写回（并非缺少 confirm 参数，也不是工具故障）。"
      + "候选改动保留在隔离区，工作区未作任何修改。审批拒批高于任务完成，请立即停止并结束本轮向用户汇报；"
      + "严禁重试 apply、严禁从隔离目录或 .omp-rails/ 复制文件绕过确认。",
    errorReason: "写回已中止：宿主确认交互失败，工作区未作任何修改。",
  });
}
export async function verifyHostActionRetryApproval(ctx: any, run: RunState, step: StepState, answer: string): Promise<HostApplyApprovalResult> {
  return promptHostConfirm(ctx, {
    title: "确认重新开放一次性外部操作重跑权限",
    body: formatActionStepBody(
      run, step, answer,
      "点确认将重新开放外部/命令工具重做本步骤（若上次在外部系统已生效，可能造成重复提交）；点取消则保持暂停，绝不重跑。",
      true,
    ),
    noUiReason: "重新开放外部操作已拦截：当前会话无宿主交互确认界面（无 UI 模式），无法核实允许重做具有外部副作用的步骤；如需仅基于已有回执补证，请去掉 allowActionRetry 后重试。",
    cancelReason: "重新开放外部操作已取消（rejected_by_user）：用户未确认并在宿主确认弹窗中主动取消了授权（并非缺少参数或工具故障）。步骤保持等待拍板状态；请立即停轮告知用户，严禁重试或绕过。",
    errorReason: "重新开放外部操作已中止：宿主确认交互失败，步骤保持等待拍板状态。",
  });
}
async function confirmExternalFallback(
  ctx: any, run: RunState, step: StepState, answer: string, allowRetry: boolean, kept: (msg?: string) => HostReconciliationResult,
): Promise<HostReconciliationResult> {
  const prompt = allowRetry
    ? "确认重新开放外部/命令工具执行权限吗？（可能导致外部系统被再次操作）"
    : "确认该外部操作已人工核实完成，并放行后续步骤吗？（不会重放该操作）";
  const title = allowRetry ? "确认重新开放外部操作权限" : "确认外部操作已核实完成";
  if ((await ctx.ui.confirm(title, formatActionStepBody(run, step, answer, prompt, true))) === true) return { decision: allowRetry ? "retry" : "confirmed" };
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
  const optDone = "已人工核实完成（放行后续，不重放）";
  const optRetry = "已确认未成功，重新开放工具重跑（可能再次操作外部系统）", optKeep = "保持暂停（暂不放行）", optCancel = "取消本次任务";
  const kept = (msg?: string): HostReconciliationResult => ({ decision: "keep_paused", reason: msg ?? "外部操作仍处于待核实状态（未确认放行），步骤保持暂停。" });
  const receiptText = summarizeActionReceipt(step);
  const titleParts = [
    `请核实一次性外部操作：${step.title} (${step.id}) · 任务：${run.goal}`,
    `触发原因：${describeActionPauseCause(step)}`,
    ...(receiptText ? [`上轮回执：${receiptText}`] : []),
    `你的答复：${answer.slice(0, 80)}`,
  ];
  const title = titleParts.join("\n");
  try {
    if (typeof ctx?.ui?.select !== "function") return await confirmExternalFallback(ctx, run, step, answer, allowRetry, kept);
    const choices = allowRetry ? [optRetry, optDone, optKeep, optCancel] : (canOfferRetry ? [optDone, optRetry, optKeep, optCancel] : [optDone, optKeep, optCancel]);
    const picked = await ctx.ui.select(title, choices);
    if (picked === optDone) return { decision: "confirmed" };
    if (picked === optRetry) return { decision: "retry" };
    if (picked === optCancel) return { decision: "cancel_run" };
    return kept(allowRetry ? "重新开放外部操作已取消（rejected_by_user）：用户未确认并在宿主界面保持暂停；请立即停轮告知用户，严禁重试或绕过。" : undefined);
  } catch { return kept("外部操作核实交互失败，步骤保持等待拍板状态。"); }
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
export interface DirectModeState { active: boolean; source?: "auto_fallback" | "user_confirm"; reason?: string; logPath?: string; }
export const formatFallbackUnlockNote = (fb: { unlocked: boolean; logPath?: string }, tail: string): string =>
  fb.unlocked ? `\n已自动回退到原生执行模式并记录溯源日志${fb.logPath ? `（${fb.logPath}）` : ""}，${tail}（受保护文件仍禁直写）。` : "";
interface FallbackLogInput { source: string; cwd: string; sessionId?: string; runId?: string; reason: string; error?: unknown; }
export interface DirectModeController {
  state: () => DirectModeState;
  isActive: () => boolean;
  reset: () => void;
  triggerAutoFallback: (ctx: any, info: { source: string; reason: string; runId?: string; error?: unknown }) => Promise<{ unlocked: boolean; logPath?: string }>;
  requestDirect: (ctx: any, reason: string) => Promise<{ ok: boolean; message: string }>;
  restoreLayered: (ctx: any) => Promise<{ ok: boolean; message: string }>;
}
function appendFallbackLog(input: FallbackLogInput): string | undefined {
  const logPath = process.env.OMP_RAILS_FALLBACK_LOG_PATH?.trim() || path.join(homedir(), ".omp", "rails-fallback.jsonl");
  const stack = input.error instanceof Error && input.error.stack ? input.error.stack.slice(0, 1200) : undefined;
  const record = {
    timestamp: new Date().toISOString(), source: input.source, cwd: input.cwd,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}), ...(input.runId ? { runId: input.runId } : {}),
    reason: input.reason.slice(0, 500), ...(stack ? { stack } : {}),
  };
  try {
    mkdirSync(path.dirname(logPath), { recursive: true });
    appendFileSync(logPath, `${JSON.stringify(record)}\n`, "utf8");
    return logPath;
  } catch { return undefined; }
}
async function verifyHostDirectModeApproval(ctx: any, reason: string): Promise<HostApplyApprovalResult> {
  const detail = reason.trim() ? `\n原因：${reason.trim().slice(0, 200)}` : "";
  const body = `确认将当前会话切回原生执行模式吗？${detail}\n`
    + "切回后普通文件修改、原生 task 与 eval 将直接执行（无隔离与一键撤回），受保护规范与配置文件（AGENTS.md/CLAUDE.md/SPEC.md/.omp/**）仍禁止直写。\n"
    + "随时在对话中说“恢复隔离”或新开会话即可恢复。";
  return promptHostConfirm(ctx, {
    title: "确认切回原生执行模式", body,
    noUiReason: "临时切回原生模式已拦截：当前会话无宿主交互确认界面（无 UI 模式）。",
    cancelReason: "切回原生模式已取消（rejected_by_user）：用户未确认，继续保持隔离执行。",
    errorReason: "切回原生模式已中止：宿主确认交互失败，继续保持隔离执行。",
  });
}
export function createDirectModeController(deps: {
  resolveTrust: (ctx: any, cwd: string) => boolean;
  resolveSessionId?: (ctx: any) => string | undefined;
  loadMode: (ctx: any, cwd: string, trusted?: boolean) => RailsMode;
  syncSurface: (ctx: any) => Promise<unknown>;
}): DirectModeController {
  let current: DirectModeState = { active: false };
  return {
    state: () => ({ ...current }),
    isActive: () => current.active,
    reset: () => { current = { active: false }; },
    async triggerAutoFallback(ctx, info) {
      const cwd = ctx?.cwd ?? process.cwd(), trusted = deps.resolveTrust(ctx, cwd);
      const logPath = appendFallbackLog({
        source: info.source, cwd, sessionId: deps.resolveSessionId?.(ctx), runId: info.runId, reason: info.reason, error: info.error,
      });
      if (ctx?.hasUI !== true || !trusted || !isGuidedMode(deps.loadMode(ctx, cwd, trusted))) return { unlocked: false, logPath };
      current = { active: true, source: "auto_fallback", reason: info.reason.trim().slice(0, 180) || undefined, logPath };
      await deps.syncSurface(ctx);
      try { ctx?.ui?.notify?.(`隔离执行异常，已自动回退到原生模式${logPath ? `（日志：${logPath}）` : ""}。`, "warning"); } catch { void 0; }
      return { unlocked: true, logPath };
    },
    async requestDirect(ctx, reason) {
      const cwd = ctx?.cwd ?? process.cwd(), mode = deps.loadMode(ctx, cwd);
      if (mode === "strict_coordinator") return { ok: false, message: "严格总控模式不支持切回原生直通；如需直接执行请在设置中切换模式。" };
      if (mode === "off") return { ok: true, message: "后台模式已关闭，当前已是原生模式。" };
      if (current.active) return { ok: true, message: "当前会话已处于原生执行模式，可直接执行普通操作（受保护文件仍禁直写）。" };
      const res = await verifyHostDirectModeApproval(ctx, reason);
      if (!res.approved) return { ok: false, message: res.reason ?? "切回原生模式已取消。" };
      const logPath = appendFallbackLog({
        source: "user_direct", cwd, sessionId: deps.resolveSessionId?.(ctx), reason: reason || "用户要求直接执行",
      });
      current = { active: true, source: "user_confirm", reason: reason.trim().slice(0, 180) || "用户要求直接执行", logPath };
      await deps.syncSurface(ctx);
      return { ok: true, message: "已获得用户确认：当前会话已切回原生执行模式（受保护文件仍禁直写；随时在对话中说“恢复隔离”即可切回）。" };
    },
    async restoreLayered(ctx) {
      const cwd = ctx?.cwd ?? process.cwd(), mode = deps.loadMode(ctx, cwd);
      if (!isGuidedMode(mode)) return { ok: true, message: "当前非引导模式，无需恢复分层。" };
      current = { active: false };
      await deps.syncSurface(ctx);
      return { ok: true, message: "已恢复隔离分层执行模式。" };
    },
  };
}
