import { extractControlPlaneSummary } from "../core/context-economy.ts";
import { checkEvidence, countSessionActiveLanes, deliveryGaps, formatDecision, isPlanSlotOccupied, runProgress, stepReviewStatus, summarizeRunWriteScope } from "../core/deliverable.ts";
import { auditProjectKnowledge, formatKnowledgeAuditReport } from "../core/knowledge-audit.ts";
import { requiresExternalConfirmation, requiresReconciliation } from "../core/receipts.ts";
import { getOmpSettings, loadRailsSettings, RAILS_BRAIN_ROLE, readOmpModelRole, resolveRailsRoleModelSpec } from "../core/settings.ts";
import { isGuidedMode, type RailsMode, type RailsSettings, type RunState, type StepState } from "../core/types.ts";
import { MAX_CONCURRENT_LANES, MAX_CONCURRENT_PLANS, stepCommands } from "../core/dag-graph.ts";
import { promptAndApplyCalibrationUi } from "../runner/pool-calibrate.ts";
import { formatFileList, type DirectModeState } from "./approval.ts";
import type { DagScheduler, SchedulerRuntime } from "../runner/dag-scheduler.ts";
import type { SessionPlanPool } from "../runner/plan-pool.ts";
import { inspectOvnfsReadiness } from "../runner/ovnfs-iso.ts";
import { collectRunUnverifiedNotes, resolveDisplayArtifactPaths } from "../runner/run-store.ts";

const STATUS_KEY = "omp-rails";
const ACTIVITY: Partial<Record<RunState["status"], string>> = { verifying: "集成校验中", applying: "写回中" };
const NOTIFIED_SIGNATURES = new Map<string, Set<string>>();
export const questionKey = (step: StepState) => JSON.stringify([step.id, step.decision]);

interface HostStatus { line?: string; sig?: string[]; level?: "info" | "warning" | "error"; notice?: string; }
interface SyncStatusUiOptions { liveTransition?: boolean; directMode?: DirectModeState; maxLanes?: number; }
function hostStatus(mode: RailsMode, run: RunState | null, opts?: SyncStatusUiOptions): HostStatus {
  if (mode === "off") return {};
  const directLine = isGuidedMode(mode) && opts?.directMode?.active
    ? (opts.directMode.source === "auto_fallback" ? "已回退原生模式" : "原生直通中")
    : undefined;
  const line = mode === "strict_coordinator" ? "总控模式" : directLine;
  if (!run || ["cancelled", "completed"].includes(run.status)) return { line };
  if (run.status === "applied") {
    if (!run.autoApplied || !opts?.liveTransition) return { line };
    const unverifiedCount = collectRunUnverifiedNotes(run).length;
    const eyeHint = unverifiedCount ? `（含 ${unverifiedCount} 项待目检）` : "";
    return { line, sig: ["auto_applied"], notice: `后台任务已完成并安全写回 ${run.appliedFiles?.length ?? 0} 个文件${eyeHint}，可说「撤回刚才的改动」尝试还原。` };
  }
  const { summary, waiting, due } = runProgress(run);
  if (run.status === "apply_failed") return { sig: ["apply_failed"], level: "error", line: `写回中断 · ${summary} · 请核对工作区或回复撤回` };
  if (run.status === "failed" && !due.length) return { sig: ["failed"], level: "error", line: `后台任务失败 · 步骤 ${summary} · 可询问原因或要求重试` };
  if (run.status === "waiting_decision" || due.length) {
    const sig = due.length ? due.map(questionKey) : ["waiting"];
    const request = due.some(s => s.decision?.kind === "unconfirmed_action") ? "请核实外部操作，勿重复提交" : "后台任务需要确认";
    return { sig, level: "warning", line: `${request} · ${summary} · 请在对话中回复` };
  }
  if (run.status === "ready_to_apply") return { sig: [`ready:${run.candidateCommit ?? ""}`], line: `后台改动已就绪 · ${summary} · 待预览或确认写回` };
  if (run.status === "paused") return { line: pausedStatusLine(run, summary) };
  const activity = ACTIVITY[run.status];
  if (activity) return { line: `${activity} · ${summary}` };
  return { line: `后台步骤 ${summary} · ${waiting.length ? "稍后汇总问题" : "Alt+A 看详情"}` };
}
const pausedStatusLine = (run: RunState, summary: string) =>
  run.interrupted
    ? `后台任务因退出中断 · ${summary} · 按 F5 或在对话中说「继续」恢复`
    : `后台任务已暂停 · ${summary} · 在对话中说「继续」即可恢复`;
const F5_KEY_RE = /^\x1b\[15(?:;1(?::[12])?)?~$/;
const ALT_R_KEY_RE = /^(?:\x1br|\x1b\[114;3(?::[12])?u)$/;
export function isHostRetryKeySequence(data: string, pi?: any): boolean {
  if (typeof data !== "string" || !data) return false;
  const rawKeys = pi?.pi?.getKeybindings?.()?.keysFor?.("app.retry");
  const keys = Array.isArray(rawKeys) && rawKeys.length > 0 ? new Set(rawKeys.map((k: unknown) => String(k).toLowerCase())) : null;
  if ((!keys || keys.has("f5")) && F5_KEY_RE.test(data)) return true;
  return Boolean((!keys || keys.has("alt+r")) && ALT_R_KEY_RE.test(data));
}
export function bindInterruptedRetryKey(
  pi: any, ctx: any,
  canResume: () => boolean,
  triggerResume: () => Promise<void>,
): (() => void) | undefined {
  if (ctx?.hasUI !== true || typeof ctx?.ui?.onTerminalInput !== "function") return undefined;
  let inFlight = false;
  return ctx.ui.onTerminalInput((data: string) => {
    if (inFlight || ctx?.isIdle?.() === false || !isHostRetryKeySequence(data, pi) || !canResume()) return undefined;
    inFlight = true;
    void triggerResume().finally(() => { inFlight = false; });
    return { consume: true };
  });
}
export const formatStatusLine = (mode: RailsMode, run: RunState | null, directMode?: DirectModeState) =>
  hostStatus(mode, run, directMode ? { directMode } : undefined).line;
export function syncHostStatusUi(hostCtx: any, mode: RailsMode, run: RunState | null, opts?: SyncStatusUiOptions): void {
  syncHostPoolStatusUi(hostCtx, mode, run ? [run] : [], opts, run);
}
export function syncHostPoolStatusUi(
  hostCtx: any, mode: RailsMode, runs: readonly RunState[], opts?: SyncStatusUiOptions, changedRun?: RunState | null,
): void {
  const ui = hostCtx?.ui;
  if (!ui) return;
  const visible = runs.filter((r) => !["cancelled", "completed", "applied"].includes(r.status));
  const target = changedRun ?? visible[0] ?? runs[0] ?? null;
  const single = hostStatus(mode, target, opts);
  const maxLanes = opts?.maxLanes ?? MAX_CONCURRENT_LANES;
  const line = visible.length > 1
    ? `并行 ${visible.length}/${MAX_CONCURRENT_PLANS} 计划 (车道 ${countSessionActiveLanes(runs)}/${maxLanes})${single.line ? ` · ${single.line}` : ""}`
    : single.line;
  try { ui.setStatus?.(STATUS_KEY, line); } catch (err) { void err; }
  const toast = single.notice ?? single.line;
  if (!opts?.liveTransition || !target || !single.sig || !toast || typeof ui.notify !== "function") return;
  const key = JSON.stringify([target.cwd, target.runId]);
  if (single.sig.every(id => NOTIFIED_SIGNATURES.get(key)?.has(id))) return;
  if (NOTIFIED_SIGNATURES.size >= 64) NOTIFIED_SIGNATURES.clear();
  NOTIFIED_SIGNATURES.set(key, new Set(single.sig));
  const notice = visible.length > 1 || (runs.length > 1 && target.status === "applied") ? `[${target.runId}] ${toast}` : toast;
  try { ui.notify(notice, single.level ?? "info"); } catch (err) { void err; }
}

export function needsRetryApproval(step: StepState): boolean {
  return requiresExternalConfirmation(step) || requiresReconciliation(step);
}
function formatReview(status: string, unverified = 0) {
  return status + (unverified ? `(+${unverified} unverified)` : "");
}
export function formatPrerequisites(step: StepState): string {
  const label = step.join === "settled" ? "前序步骤需全部收口（至少 1 路通过）" : "前序步骤需全部通过";
  return `${label} [${step.dependsOn.join(", ")}]`;
}
function formatCompactStep(s: StepState, diagnostic: boolean): string {
  const bits = [`${s.id} (${s.title}): ${s.status}`];
  if (!diagnostic && s.agentHubId) bits.push(`agent://${s.agentHubId}`);
  if (diagnostic) bits.push(s.mode, `改动 ${s.changedFiles.length} 个文件`);
  if (s.dependsOn.length && (diagnostic || s.status === "pending")) bits.push(formatPrerequisites(s));
  if (s.changedFiles.length > 0) bits.push(`files=[${formatFileList(s.changedFiles, 6)}]`);
  if (s.verifyRuns.length > 0) bits.push(`verify=${s.verifyRuns.map((v) => `${v.id}:${v.exitCode}`).join(",")}`);
  else if (s.status === "passed" && stepCommands(s)?.length) bits.push("verify=no_receipts");
  const review = stepReviewStatus(s);
  if (review) bits.push(`review=${formatReview(review, s.status === "passed" ? deliveryGaps(s).length : s.reviewResult?.unverified?.length)}`);
  if (s.artifacts?.visual?.length) bits.push(`visual=[${formatFileList(s.artifacts.visual, 4)}]`);
  if (s.artifacts?.media3d?.length) bits.push(`media3d=[${formatFileList(s.artifacts.media3d, 4)}]`);
  if (s.decision) {
    const retryNote = needsRetryApproval(s) ? (diagnostic ? "（重跑须经用户确认）" : " (re-run needs user approval + allowActionRetry=true)") : "";
    bits.push(`question="${formatDecision(s)}"${retryNote}`);
    if (s.decision.kind === "unconfirmed_action" && s.receiptPath) bits.push(`receipt="${s.receiptPath}"`);
  }
  if (s.conflictFiles?.length) bits.push(`conflicts=[${s.conflictFiles.join(", ")}]`);
  if (s.error) bits.push(`error="${s.error.slice(0, 240)}"`);
  if (s.reportPath) bits.push(`report="${s.reportPath}"${s.reportToc?.length ? ` toc=${s.reportToc.length}` : ""}`);
  if (s.summary && !s.decision && !s.error) bits.push(`summary="${extractControlPlaneSummary(s.summary, 320)}"`);
  return `- ${bits.join(" | ")}`;
}
export function formatCompactStatus(run: RunState, diagnostic = false): string {
  const { summary } = runProgress(run);
  const lines = [`runId=${run.runId} status=${run.status} progress=${summary}`, ...run.steps.map(step => formatCompactStep(step, diagnostic))];
  if (run.integratedVerifyRuns?.length) lines.push("integratedVerify=" + run.integratedVerifyRuns.map((v) => v.id + ":" + v.exitCode).join(","));
  const integrated = run.integratedReview;
  if (integrated) lines.push(`integratedReview=${formatReview(integrated.passed ? "PASS" : "FAIL", integrated.unverified?.length)}`);
  if (run.undone) lines.push("undone=true 已撤回");
  if (run.autoApplied) lines.push(`autoApplied=true appliedFiles=[${formatFileList(run.appliedFiles ?? [], 10)}]`);
  if (run.autoApplyHoldReason) lines.push(`autoApplyHoldReason="${run.autoApplyHoldReason}"`);
  if (run.deliveryPolicy === "select") lines.push(`deliveryPolicy=select${run.selectedWinnerStepId ? ` winner=${run.selectedWinnerStepId}` : " (awaiting select)"}`);
  if (run.maxConcurrency) lines.push(`maxConcurrency=${run.maxConcurrency}`);
  if (run.immutablePaths?.length) lines.push(`immutablePaths=[${formatFileList(run.immutablePaths, 8)}]`);
  if (run.modelFallbackNote) lines.push(`modelFallback="${run.modelFallbackNote}"`);
  if (run.workspaceFallbackNote) lines.push(`workspaceFallback="${run.workspaceFallbackNote}"`);
  if (run.error) lines.push(`runError: ${run.error}`);
  return lines.join("\n");
}
export function formatStepDetail(run: RunState, step: StepState): string {
  const lines = [`runId=${run.runId} step=${step.id} (${step.title}) mode=${step.mode} status=${step.status} attempt=${step.attempt}`];
  if (step.dependsOn.length) lines.push(formatPrerequisites(step));
  if (step.method?.source) lines.push(`agent: ${step.method.source}`);
  if (step.method?.skills.length) lines.push(`preloaded: ${step.method.skills.map(s => s.name).join(", ")}`);
  if (step.acceptance?.length) lines.push(`acceptance:\n- ${step.acceptance.join("\n- ")}`);
  if (step.handoff?.acceptance?.length) lines.push(`handoff only:\n- ${step.handoff.acceptance.join("\n- ")}`);
  if (step.changedFiles.length > 0) lines.push(`changedFiles (${step.changedFiles.length}): ${formatFileList(step.changedFiles, 25)}`);
  if (step.verifyRuns.length) lines.push("verifyRuns:", ...step.verifyRuns.map(checkEvidence));
  const review = stepReviewStatus(step);
  if (review) lines.push(`review: ${review}` + (step.reviewResult ? ` — ${step.reviewResult.verdict}` : ""));
  if (step.reviewResult?.issues.length) lines.push(`reviewIssues: ${step.reviewResult.issues.join("; ")}`);
  const gaps = step.status === "passed" ? deliveryGaps(step) : step.reviewResult?.unverified;
  if (gaps?.length) lines.push(`reviewUnverified: ${gaps.join("; ")}`);
  if (step.artifacts?.visual?.length) lines.push(`visualArtifacts: ${formatFileList(resolveDisplayArtifactPaths(run, step, step.artifacts.visual), 12)}`);
  if (step.artifacts?.media3d?.length) lines.push(`media3dArtifacts: ${formatFileList(resolveDisplayArtifactPaths(run, step, step.artifacts.media3d), 12)}`);
  if (step.decision) lines.push(`decision: ${formatDecision(step)}`);
  if (step.conflictFiles?.length) lines.push(`conflicts: ${step.conflictFiles.join(", ")}`);
  if (step.reportPath) lines.push(`reportPath: ${step.reportPath}`);
  if (step.receiptPath) lines.push(`receiptPath: ${step.receiptPath}`);
  if (step.reportToc?.length) lines.push(`reportToc:\n- ${step.reportToc.join("\n- ")}`);
  if (step.error) lines.push(`error: ${step.error}`);
  if (step.summary) lines.push(`summary:\n${step.summary}`);
  return lines.join("\n");
}
export function formatHostPermissionBaselineHint(pi: any): string | null {
  const global = getOmpSettings(pi)?.getGlobalSettings?.();
  if (!global || typeof global !== "object") return null;
  const patterns = Array.isArray(global.bash?.patterns) ? global.bash.patterns : [];
  const hasDeny = patterns.some((r: any) => r?.approval === "deny");
  const missing: string[] = [];
  if (!hasDeny) missing.push("bash.patterns 灾难防错规则（如 rm -rf /*、git push --force、git reset --hard 设为 deny，git push * 设为 prompt）");
  if (global.bashInterceptor?.enabled !== true) missing.push("bashInterceptor.enabled: true");
  if (global.toolInterceptor?.enabled !== true) missing.push("toolInterceptor.enabled: true");
  if (!missing.length) return null;
  return `OMP 原生权限基线提示（只读，不自动改写全局配置）：当前 ~/.omp/agent/config.yml 尚未配置 ${missing.join("、")}；通用命令权限现由 OMP 原生接管，建议按 docs/omp-recommended-config.md 补齐。`;
}
export function formatHostOvnfsBaselineHint(pi: any): string | null {
  const info = inspectOvnfsReadiness(pi?.pi?.settings);
  if (info.brokenBin) {
    return `隔离后端告警（只读）：检测到 ovnfs（${info.brokenBin}）但无法正常执行（${info.brokenReason ?? "异常"}）；Git 仓将降级为私有 worktree 且非 Git 目录不可隔离写，请检查权限、配置或重装：curl -fsSL https://stencil.so/ovnfs.sh | sh。`;
  }
  if (!info.resolvedBin) {
    return "隔离后端提示（只读）：未检测到 ovnfs（完整功能如非 Git 与子目录隔离需要它，Git 仓暂回退私有 worktree）；建议安装 ovnfs：curl -fsSL https://stencil.so/ovnfs.sh | sh（Windows: irm https://stencil.so/ovnfs.ps1 | iex）。";
  }
  if (info.configuredBackend !== "auto") {
    return `隔离后端提示（只读）：本机已安装 ovnfs（${info.resolvedBin}），但 OMP isolation.backend 为 "${info.configuredBackend}"；如需启用 ovnfs，建议在 ~/.omp/agent/config.yml 设为 isolation.backend: auto。`;
  }
  if (info.viaFallbackPath && !info.configuredPath) {
    return `隔离后端提示（只读）：已兜底检测到 ${info.resolvedBin}（未在 PATH 中）；若桌面端/Tern 需原生启用 ovnfs，建议在 ~/.omp/agent/config.yml 配置 ovnfs.path: ${info.resolvedBin}。`;
  }
  return null;
}
export function formatHostPromptAnchorHint(missing?: readonly string[]): string | null {
  if (!missing?.length) return null;
  return `OMP 宿主提示词漂移提示（只读）：当前 OMP 原生系统提示词未命中 ${missing.join(", ")} 折叠锚点，对应段落已安全降级为原样保留；建议更新 omp-rails 或暂将 mode 切为 native_prompt。`;
}
export function formatHostBrainModelHint(pi: any, legacyBrainModel?: string): string | null {
  if (resolveRailsRoleModelSpec(pi, RAILS_BRAIN_ROLE, legacyBrainModel)) return null;
  const stronger = readOmpModelRole(pi, "advisor") ?? readOmpModelRole(pi, "slow");
  if (!stronger) return null;
  return `后台盲审模型提示（只读）：当前已配置强评审/顾问角色（${stronger}），但未绑定 rails-brain；后台独立盲审暂继承主会话活跃模型。建议在 /model 中将 rails-brain 绑定为同级强模型，避免弱模型盲审漏检后再由 advisor 补洞。`;
}
export function formatAuditOutput(
  pi: any, report: ReturnType<typeof auditProjectKnowledge>, missingPromptAnchors?: readonly string[], legacyBrainModel?: string,
): string {
  const brain = legacyBrainModel ?? loadRailsSettings({ cwd: process.cwd(), isProjectTrusted: false }).brainModel;
  const parts = [
    formatKnowledgeAuditReport(report),
    formatHostPermissionBaselineHint(pi),
    formatHostOvnfsBaselineHint(pi),
    formatHostBrainModelHint(pi, brain),
    formatHostPromptAnchorHint(missingPromptAnchors),
  ].filter(Boolean);
  return parts.join("\n\n");
}
export function formatPoolHint(runs: readonly RunState[], maxLanes = MAX_CONCURRENT_LANES): string {
  const occupied = runs.filter(isPlanSlotOccupied).length, lanes = countSessionActiveLanes(runs);
  return `slots=${occupied}/${MAX_CONCURRENT_PLANS} activeLanes=${lanes}/${maxLanes} plans=${runs.length}`;
}
export function formatCompactStatusAll(runs: readonly RunState[], diagnostic = false, maxLanes = MAX_CONCURRENT_LANES): string {
  if (!runs.length) return "当前会话没有任务计划。";
  if (runs.length === 1) return formatCompactStatus(runs[0]!, diagnostic);
  return [formatPoolHint(runs, maxLanes), ...runs.map((r) => `[${r.runId}] ${r.goal.slice(0, 48)} (${summarizeRunWriteScope(r)})\n${formatCompactStatus(r, diagnostic)}`)].join("\n\n");
}
export function formatReadOnlyDagSummary(runOrRuns: RunState | readonly RunState[] | null): string {
  const runs = Array.isArray(runOrRuns) ? runOrRuns : (runOrRuns ? [runOrRuns] : []);
  if (!runs.length) return "当前会话没有任务计划记录。直接用自然语言描述任务即可开始。";
  const body = runs.length === 1 ? `目标: ${runs[0]!.goal}\n${formatCompactStatus(runs[0]!, true)}` : formatCompactStatusAll(runs, true);
  return `${body}\n查看各子代理实时日志或单独取消请按 Alt+A 打开原生 Agent Hub。`;
}
export function registerDiagnosticCommands(
  pi: any, getScheduler: (cwd: string, ctx?: any) => DagScheduler, resolveRepoRoot: (cwd: string) => string,
  makeRuntime: (ctx: any) => { settings: RailsSettings; runtime: SchedulerRuntime },
  directControl?: { state: () => DirectModeState },
  getMissingPromptAnchors?: () => readonly string[],
  getPlanPool?: (cwd: string, ctx?: any) => SessionPlanPool,
): void {
  const register = (name: string, description: string, runCmd: (args: string, ctx: any, cwd: string) => Promise<string> | string) => pi.registerCommand(name, {
    description,
    handler: async (args: string, ctx: any) => {
      const text = await runCmd(String(args ?? ""), ctx, ctx?.cwd ?? process.cwd());
      if (typeof pi?.sendMessage === "function") {
        try { pi.sendMessage({ customType: `omp-rails-${name}`, content: text, display: true }, { triggerTurn: false }); return; }
        catch (err) { void err; }
      }
      if (ctx?.ui?.notify) ctx.ui.notify(text, "info");
      else console.log(text);
    },
  });
  register("dag", "查看当前会话后台任务进度摘要（只读），支持 `/dag resume` 恢复任务或 `/dag calibrate` 测速推荐并发百分比",
    async (args, ctx, cwd) => {
      const sub = args.trim().toLowerCase();
      const pool = getPlanPool?.(cwd, ctx);
      if (sub === "calibrate") return (await promptAndApplyCalibrationUi({ pi, hostCtx: ctx, cwd })).summary;
      if (sub === "resume" || sub === "continue") {
        const { settings, runtime } = makeRuntime(ctx);
        if (settings.mode === "off") return "后台模式已关闭，无法恢复任务。";
        if (pool) {
          const resumed = await pool.resumeInterrupted(cwd, runtime, true);
          const all = pool.listRuns();
          syncHostPoolStatusUi(ctx, settings.mode, all, { directMode: directControl?.state() });
          return resumed.length ? `已从保留现场恢复 ${resumed.length} 个后台计划。\n${formatCompactStatusAll(all, true)}` : "当前没有可恢复的暂停或失败计划。";
        }
        const scheduler = getScheduler(cwd, ctx);
        scheduler.hydrate(cwd);
        const resumed = await scheduler.resumeRun(runtime, true);
        syncHostStatusUi(ctx, settings.mode, resumed, { directMode: directControl?.state() });
        return `已从保留现场恢复后台任务。\n${formatCompactStatus(resumed, true)}`;
      }
      const runs = pool ? pool.hydrate(cwd) : (() => { const r = getScheduler(cwd, ctx).hydrate(cwd); return r ? [r] : []; })();
      const base = formatReadOnlyDagSummary(runs);
      const direct = directControl?.state();
      return direct?.active ? `${base}\n当前会话处于临时直通状态（在对话中说“恢复隔离”即可切回）。` : base;
    });
  register("audit", "执行零成本项目知识库只读体检（AGENTS.md / SPEC.md 与活文档膨胀 / 死链 / .omp/skills / .omp/agents）",
    (_args, _ctx, cwd) => formatAuditOutput(pi, auditProjectKnowledge(resolveRepoRoot(cwd)), getMissingPromptAnchors?.()));
}
