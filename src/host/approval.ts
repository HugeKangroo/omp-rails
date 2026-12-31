import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { ReconciliationDecision } from "../core/decisions.ts";
import { extractDeterministicApprovalFacts, isHardApprovalGovernancePath, isHardOrRuleLinkMapping, isRuleOrSpecDocPath } from "../core/doc-governance.ts";
import { isGuidedMode, type RailsMode, type RunState, type StepState } from "../core/types.ts";
import type { ApprovedApplyTarget, DagScheduler } from "../runner/dag-scheduler.ts";
import { approvePreview, sensitiveKey, type SensitiveScope } from "../runner/run-delivery.ts";
import { isCandidateVerified } from "../runner/run-store.ts";
import { computeRunVerifyConfigHash } from "../runner/run-verify.ts";
import { checkWorkspaceBaselineDrift, resolveRunTargetDir } from "../runner/workspace-driver.ts";
interface HostApplyApprovalInput extends SensitiveScope {
  repoKey: string; run: RunState; changedFiles: readonly string[]; summary?: string;
  docDriftSummary?: string; hardApprovalFiles?: readonly string[]; approvalHolds?: readonly string[]; approvalFacts?: readonly string[];
  unrestorableFiles?: readonly string[]; unverified?: readonly string[];
}
interface HostApplyApprovalResult { approved: boolean; reason?: string; }
interface HostReconciliationResult { decision: ReconciliationDecision; reason?: string; }
export const formatFileList = (files: readonly string[], max = 15): string =>
  files.length === 0 ? "(无)" : (files.length <= max ? files.join(", ") : `${files.slice(0, max).join(", ")}, … (+${files.length - max} more)`);
const RUN_TEMPLATE_LABELS: Record<string, string> = {
  investigate: "启动隔离调研", action: "启动外部操作任务", refactor: "启动隔离重构", swarm_explore: "启动多方案并行探索",
};
const CONTROL_ACTION_LABELS: Record<string, string> = {
  status: "查看后台任务进度", steer: "向运行中步骤补充要求", pause: "暂停后台任务", resume: "继续后台任务",
  extend: "追加后续步骤", answer: "转交你的决定", select: "选定采用方案", cancel: "取消后台任务",
};
const APPLY_ACTION_LABELS: Record<string, string> = {
  preview: "预览隔离区改动差异", apply: "将已验证的隔离改动写入工作区",
  undo: "撤回上一次写入的改动", discard: "放弃隔离区改动（不改本地文件）",
};
const trimText = (raw: unknown): string => (typeof raw === "string" ? raw.trim() : "");
export function formatRunApprovalDetails(args: Record<string, unknown>): string {
  const head = Array.isArray(args?.steps) ? `启动隔离任务（共 ${args.steps.length} 步）` : (RUN_TEMPLATE_LABELS[trimText(args?.template)] ?? "启动隔离任务");
  const goal = trimText(args?.goal).slice(0, 120);
  return goal ? `${head}：${goal}` : head;
}
export function formatControlApprovalDetails(args: Record<string, unknown>): string {
  const step = trimText(args?.stepId), detail = trimText(args?.answer || args?.message || args?.reason).slice(0, 100);
  return [CONTROL_ACTION_LABELS[trimText(args?.action)] ?? "控制后台任务", step && `步骤 ${step}`, detail].filter(Boolean).join(" · ");
}
export function formatApplyApprovalDetails(args: Record<string, unknown>): string {
  const firstLine = trimText(args?.summary).split(/\r?\n/)[0]?.slice(0, 80) ?? "", runId = trimText(args?.runId);
  return [APPLY_ACTION_LABELS[trimText(args?.action)] ?? "处理隔离区改动", firstLine || (runId && `计划 ${runId}`)].filter(Boolean).join(" · ");
}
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
  scope: SensitiveScope & { hardApprovalFiles?: readonly string[]; approvalHolds?: readonly string[] }, changed: readonly string[],
  previewTurns: Map<string, SensitivePreviewRecord>, unrestorableFiles?: readonly string[],
): string | null {
  const epoch = turnState?.epoch ?? 0, sig = candidateApprovalSig(run, scope, changed), rec = previewTurns.get(repoKey);
  const sameRun = Boolean(rec && rec.epoch === epoch && rec.runId === run.runId);
  const fallback = [...(scope.hardApprovalFiles ?? []), ...scope.sensitiveFiles.filter(isRuleOrSpecDocPath)];
  const gated = [...new Set([...(scope.approvalHolds ?? fallback), ...(unrestorableFiles ?? [])])];
  if (gated.length > 0) {
    if ((sameRun && rec!.sig === sig) || run.previewedCandidateSig === sig) return null;
    return `写回已拦截：本次改动包含需核实确认的关键配置或超限文件 [${gated.join(", ")}]，请先执行 dag_apply(action="preview") 并向用户说明差异后再确认写回。`;
  }
  if (sameRun && rec!.sig !== sig) return "写回已拦截：自上次 preview 以来候选改动已变化，请先重新执行 preview 展示最新差异后再确认写回。";
  return null;
}
export async function promptHostConfirm(ctx: any, spec: { title: string; body: string; noUiReason: string; cancelReason: string; errorReason: string }): Promise<HostApplyApprovalResult> {
  if (ctx?.hasUI !== true || typeof ctx?.ui?.confirm !== "function") return { approved: false, reason: spec.noUiReason };
  try {
    return (await ctx.ui.confirm(spec.title, spec.body)) === true ? { approved: true } : { approved: false, reason: spec.cancelReason };
  } catch { return { approved: false, reason: spec.errorReason }; }
}
function actionPauseDetail(step: StepState): string {
  return (step.repair?.feedback?.trim() || step.decision?.question?.trim() || "").replace(/\s+/g, " ").slice(0, 140);
}
function summarizeActionReceipt(step: StepState): string {
  const raw = step.priorReceipt?.trim();
  if (!raw) return "";
  const lines = raw.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("[assistant-summary] "));
  return (lines.slice(-2).join(" | ") || raw).replace(/\s+/g, " ").slice(0, 160);
}
function formatActionStepBody(step: StepState, prompt: string): string {
  const detail = actionPauseDetail(step), receipt = summarizeActionReceipt(step), goal = step.goal?.trim();
  const reason = `原因：步骤「${step.title}」是一次性外部操作，系统无法自动判断外部是否已生效，为防重复提交已暂停${detail ? `（${detail}）` : ""}`;
  return [
    reason, ...(goal && goal !== step.title.trim() ? [`动作目标：${goal.replace(/\s+/g, " ").slice(0, 140)}`] : []),
    ...(receipt ? [`上次记录：${receipt}`] : []), prompt,
  ].join("\n");
}
function describeApplyConfirmReason(input: HostApplyApprovalInput): string {
  const hard: string[] = [], rules: string[] = [], custom: string[] = [], parts: string[] = [];
  for (const f of input.approvalHolds ?? input.hardApprovalFiles ?? []) {
    if (!f.includes(" -> ")) (isHardApprovalGovernancePath(f) ? hard : isRuleOrSpecDocPath(f) ? rules : custom).push(f);
  }
  if (hard.length) parts.push(`涉及项目可执行或指令配置（${hard.join(", ")}），生效后会改变本项目的校验或权限规则`);
  if (rules.length) parts.push(`包含未在原始请求中授权的项目规范或需求文档（${rules.join(", ")}），写入前需确认`);
  if (input.sensitiveLinks?.some((m) => isHardOrRuleLinkMapping(m))) {
    parts.push(`目标路径通过软链接指向受保护文件（映射：${input.sensitiveLinks.join(", ")}）`);
  }
  if (custom.length) parts.push(`触及本项目规则指定需确认的文件（${custom.join(", ")}）`);
  if (input.unrestorableFiles?.length) parts.push(`包含超出自动备份上限的大文件（${formatFileList(input.unrestorableFiles, 6)}），写入后无法一键撤回`);
  return parts.length ? parts.join("；") : "本次触及物理保护红线，写入前需由你直接确认";
}
const NO_UI_APPLY_REASON = "写回已拦截：当前会话无宿主交互确认界面（无 UI 模式），无法核实真人同意。候选改动已保留在隔离区，工作区未作修改；"
  + "请立即停轮告知用户在交互式 OMP 终端中确认写回，严禁从隔离目录直接复制文件绕过确认。";
export async function verifyHostApplyApproval(ctx: any, input: HostApplyApprovalInput): Promise<HostApplyApprovalResult> {
  const holds = input.approvalHolds ?? input.hardApprovalFiles ?? [];
  const title = holds.length || input.sensitiveFiles.some(isHardApprovalGovernancePath) ? "确认写入受保护文件" : "确认写入本地改动";
  const lines = [`为什么需要你确认：${describeApplyConfirmReason(input)}`, `改动文件（${input.changedFiles.length} 个）：${formatFileList(input.changedFiles, 12)}`];
  const facts = input.approvalFacts ?? extractDeterministicApprovalFacts(resolveRunTargetDir(input.run), holds.length ? holds : input.sensitiveFiles, input.unrestorableFiles ?? []);
  if (facts.length) lines.push(`关键配置与事实：\n- ${facts.join("\n- ")}`);
  if (input.unverified?.length) lines.push(`待人工目检（${input.unverified.length} 项未自动核验）：${formatFileList(input.unverified, 3)}`);
  lines.push(input.unrestorableFiles?.length
    ? "点 Yes（同意写入）：写入上述文件（注意：上述超大文件无法自动撤回）；点 No（暂不写入）：不改任何现有文件，改动继续保留在隔离区。"
    : "点 Yes（同意写入）：写入上述文件（原件已自动备份，写入后随时可说「撤回刚才的改动」一键还原）；点 No（暂不写入）：不改任何现有文件，改动继续保留在隔离区。");
  return promptHostConfirm(ctx, {
    title, body: lines.join("\n"), noUiReason: NO_UI_APPLY_REASON,
    cancelReason: "写回已取消（rejected_by_user）：用户未确认并在宿主确认弹窗中主动取消了写回（并非缺少 confirm 参数，也不是工具故障）。"
      + "候选改动保留在隔离区，工作区未作任何修改。审批拒批高于任务完成，请立即停止并结束本轮向用户汇报；"
      + "严禁重试 apply、严禁从隔离目录或 .omp-rails/ 复制文件绕过确认。",
    errorReason: "写回已中止：宿主确认交互失败，工作区未作任何修改。",
  });
}
const RETRY_NO_UI_REASON = "重新开放外部操作已拦截：当前会话无宿主交互确认界面（无 UI 模式），无法核实允许重做具有外部副作用的步骤；如需仅基于已有回执补证，请去掉 allowActionRetry 后重试。";
const RETRY_CANCEL_REASON = "重新开放外部操作已取消（rejected_by_user）：用户未确认并在宿主确认弹窗中主动取消了授权（并非缺少参数或工具故障）。步骤保持等待拍板状态；请立即停轮告知用户，严禁重试或绕过。";
export async function verifyHostActionRetryApproval(ctx: any, _run: RunState, step: StepState, _answer: string): Promise<HostApplyApprovalResult> {
  return promptHostConfirm(ctx, {
    title: `确认重新执行「${step.title}」`,
    body: formatActionStepBody(step, "点 Yes：重新执行该操作（若上次其实已成功，会产生重复提交）；点 No：保持暂停，不重复执行。"),
    noUiReason: RETRY_NO_UI_REASON, cancelReason: RETRY_CANCEL_REASON,
    errorReason: "重新开放外部操作已中止：宿主确认交互失败，步骤保持等待拍板状态。",
  });
}
async function confirmExternalFallback(
  ctx: any, step: StepState, allowRetry: boolean, kept: (msg?: string) => HostReconciliationResult,
): Promise<HostReconciliationResult> {
  const prompt = allowRetry
    ? "点 Yes：重新执行该操作（若上次其实已成功，会产生重复提交）；点 No：保持暂停。"
    : "点 Yes：标记已完成并继续后续（不重跑）；点 No：保持暂停。";
  const title = allowRetry ? `确认重新执行「${step.title}」` : `确认「${step.title}」已生效`;
  if ((await ctx.ui.confirm(title, formatActionStepBody(step, prompt))) === true) return { decision: allowRetry ? "retry" : "confirmed" };
  return kept(allowRetry ? RETRY_CANCEL_REASON : undefined);
}
export async function verifyHostExternalReconciliation(ctx: any, _run: RunState, step: StepState, _answer: string, allowRetry: boolean, canOfferRetry: boolean): Promise<HostReconciliationResult> {
  if (ctx?.hasUI !== true || (typeof ctx?.ui?.select !== "function" && typeof ctx?.ui?.confirm !== "function")) {
    const reason = allowRetry
      ? RETRY_NO_UI_REASON
      : "外部操作核实已拦截：当前会话无宿主交互确认界面（无 UI 模式），无法核实外部系统实际状态；可回复「取消本次任务」安全结束，或在交互式终端中确认。";
    return { decision: "keep_paused", reason };
  }
  const optDone = "已确认外部已生效 → 标记完成并继续后续步骤（不重跑）", optRetry = "确认外部未生效 → 重新执行一次（若已生效会重复操作）";
  const optKeep = "暂不确定 → 先保持暂停", optCancel = "放弃并取消本次任务";
  const kept = (msg?: string): HostReconciliationResult => ({ decision: "keep_paused", reason: msg ?? "外部操作仍处于待核实状态（未确认放行），步骤保持暂停。" });
  const detail = actionPauseDetail(step), receiptText = summarizeActionReceipt(step);
  const title = `请核实外部操作「${step.title}」是否已在外部生效\n原因：该操作不宜自动重放，为防重复操作已暂停${detail ? `（${detail}）` : ""}${receiptText ? `\n上次记录：${receiptText}` : ""}`;
  try {
    if (typeof ctx?.ui?.select !== "function") return await confirmExternalFallback(ctx, step, allowRetry, kept);
    const choices = allowRetry ? [optRetry, optDone, optKeep, optCancel] : (canOfferRetry ? [optDone, optRetry, optKeep, optCancel] : [optDone, optKeep, optCancel]);
    const picked = await ctx.ui.select(title, choices);
    if (picked === optDone) return { decision: "confirmed" };
    if (picked === optRetry) return { decision: "retry" };
    if (picked === optCancel) return { decision: "cancel_run" };
    return kept(allowRetry ? RETRY_CANCEL_REASON : undefined);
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
  if (ctx?.hasUI !== true) return { ok: false, message: NO_UI_APPLY_REASON };
  const holds = input.approvalHolds ?? input.hardApprovalFiles ?? [];
  if (holds.length || input.unrestorableFiles?.length) {
    const approval = await verifyHostApplyApproval(ctx, { ...input, run: cur });
    if (!approval.approved) return { ok: false, message: approval.reason ?? "写回已取消。" };
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  const latest = scheduler.hydrate(cur.cwd);
  if (!latest || latest.runId !== cur.runId || latest.status !== "ready_to_apply" || (latest.revision ?? 0) !== expectedRev) {
    return { ok: false, message: "写回已中止：确认期间计划状态或修订已变更，请重新 preview 后再确认。" };
  }
  const driftAfter = checkWorkspaceBaselineDrift(latest, changedFiles);
  if (driftAfter) return { ok: false, message: `写回已中止：确认期间工作区基线已变更（${driftAfter}）` };
  if (latest.candidateCommit && !isCandidateVerified(latest, computeRunVerifyConfigHash(latest, isTrusted))) {
    return { ok: false, message: "写回已中止：确认期间项目校验规则已变更，请先执行 resume 按最新规则复验后再确认。" };
  }
  const recheck = scheduler.previewApply(isTrusted, { omitPatch: true }), recheckFiles = recheck.preview?.changedFiles ?? [];
  if (candidateApprovalSig(latest, recheck.governance, recheckFiles) !== expectedSig) {
    return { ok: false, message: "写回已中止：确认期间候选改动内容已变化，请重新 preview 后再确认。" };
  }
  return { ok: true, approved: approvePreview({ ...recheck, unrestorableFiles }) };
}
export interface DirectModeState { active: boolean; source?: "auto_fallback"; reason?: string; logPath?: string; }
export const formatFallbackUnlockNote = (fb: { unlocked: boolean; logPath?: string }, tail: string): string =>
  fb.unlocked ? `\n已自动回退到原生执行模式并记录溯源日志${fb.logPath ? `（${fb.logPath}）` : ""}，${tail}（受保护文件仍禁直写）。` : "";
interface FallbackLogInput { source: string; cwd: string; sessionId?: string; runId?: string; reason: string; error?: unknown; }
export interface DirectModeController {
  state: () => DirectModeState;
  isActive: () => boolean;
  reset: () => void;
  triggerAutoFallback: (ctx: any, info: { source: string; reason: string; runId?: string; error?: unknown }) => Promise<{ unlocked: boolean; logPath?: string }>;
}
function appendFallbackLog(input: FallbackLogInput): string | undefined {
  const logPath = process.env.OMP_RAILS_FALLBACK_LOG_PATH?.trim() || path.join(homedir(), ".omp", "rails-fallback.jsonl");
  const stack = input.error instanceof Error && input.error.stack ? input.error.stack.slice(0, 1200) : undefined;
  const record = {
    timestamp: new Date().toISOString(), source: input.source, cwd: input.cwd,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}), ...(input.runId ? { runId: input.runId } : {}),
    reason: input.reason.slice(0, 500), ...(stack ? { stack } : {}),
  };
  try { mkdirSync(path.dirname(logPath), { recursive: true }); appendFileSync(logPath, `${JSON.stringify(record)}\n`, "utf8"); return logPath; }
  catch { return undefined; }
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
  };
}
