import { runProgress } from "../core/deliverable.ts";
import {
  cancelsRun, interpretDecision, isPauseOrQuestion, resolveOptionIndex, type ReconciliationDecision,
} from "../core/decisions.ts";
import { requiresExternalConfirmation } from "../core/receipts.ts";
import { buildDagSteps, cleanStringList, isLinearPlan, MAX_CONCURRENT_LANES } from "../core/dag-graph.ts";
import { normalizeImmutablePatterns } from "../core/doc-governance.ts";
import { auditProjectKnowledge } from "../core/knowledge-audit.ts";
import { expandTemplateSteps, normalizeCustomPlanSteps } from "../core/templates.ts";
import { TEMPLATE_NAMES, type RailsSettings, type RunState, type StepInput, type StepState } from "../core/types.ts";
import type { DagScheduler } from "../runner/dag-scheduler.ts";
import { isRunActive } from "../runner/run-lock.ts";
import { resolveWaitingDecisionStep } from "../runner/run-store.ts";
import type { SchedulerRuntime } from "../runner/step-verify.ts";
import { probeWorkspace } from "../runner/workspace-driver.ts";
import { formatFallbackUnlockNote, verifyHostActionRetryApproval, verifyHostExternalReconciliation } from "./approval.ts";
import { formatAuditOutput, formatCompactStatus, formatStepDetail, needsRetryApproval, questionKey, syncHostStatusUi } from "./status-ui.ts";
import { createSubagentBridge, formatSteerHeading } from "./subagent-bridge.ts";
import { buildDagApplyTool, buildStepSchema, makeSchemaKit, textResult, type HostBindings } from "./tool-apply.ts";

export interface ReplyScope {
  runId: string; questions: Set<string>; answering?: boolean;
  paused: Set<string | undefined>;
}
export interface ToolBindingDeps extends HostBindings { pi: any; sessionNonce?: string; currentReply?: () => ReplyScope | undefined; }
const errText = (err: unknown): string => err instanceof Error ? err.message : String(err);
const trimStr = (raw: unknown): string => typeof raw === "string" ? raw.trim() : "";
const BRIEF_TURNS = "Advanced: omit to hand off all recent user turns (up to 6), or pass positive N for the last N.";
const DAG_RUN_DESCRIPTION =
  "Default execution & blind-review engine in assist and strict modes. Main session focuses on communication, planning, decomposition, and coordination — "
  + "delegate deep reading, codebase exploration, audits, verification, edits, and external actions to fresh isolated worker sessions via `dag_run` "
  + "(inherits native tools, .gitignore data/virtualenvs, and uncommitted files; auto-verifies, blind-reviews, and auto-applies verified ordinary files with 1-click undo).\n"
  + "Before dispatching, assess missing info, ambiguities, conflicts, or risky trade-offs: when intent or scope is genuinely unsettled, pause, restate your plan, and align first "
  + "(delegate heavy source reading to `dag_run` rather than reading whole codebases or long docs in the main session just to plan a dispatch). If clear, plan and dispatch directly.\n"
  + "Skip only for pure Q&A, quick directory/index glances, tiny single-point lookups (within the main-session read budget), local git commands via `bash` (governed by OMP permissions without switching to direct mode), or explicit `dag_control(action='direct')`.\n\n"
  + "# Quick Start\n"
  + "- Decompose to fit the task: pass `goal` for a single focused objective, or custom `steps` (`dependsOn`) to structure exploration, parallel modules, and downstream checks in ONE call.\n"
  + "- Keep dispatch contracts concise: state goal, boundaries, acceptance criteria, and verify commands — let isolated workers read source/SPEC directly to design code & test details "
  + "(avoid multi-KB inline pseudocode in `instructions`, and omit `review`/`applyMode` by default).\n"
  + "- Step modes: `write` (isolated edits/generated files), `check` (isolated tests/builds/recomputation with gitignored data/venvs, no edits/MCP), "
  + "`read` (static analysis), `action` (browser/MCP/external ops; defaults retryable=true — set retryable=false ONLY for an isolated irreversible external mutation).\n"
  + "- Lifecycle: isolated outputs land in main cwd only after verification & apply — call `wait` for quick single steps, "
  + "or brief the user and end your turn for automatic wakeup (never emit premature final conclusions from shallow main-session reads while running, never kill running steps via `proc://.../kill`).";
const currentSession = (deps: ToolBindingDeps) => `${deps.sessionNonce}:${deps.getTurnState?.().epoch ?? 0}`;
export function buildRuntime(deps: ToolBindingDeps, ctx: any) {
  const cwd = ctx?.cwd ?? process.cwd();
  const isTrusted = deps.resolveTrust(ctx, cwd);
  const settings = deps.loadSettings(ctx, cwd, isTrusted);
  const runtime: SchedulerRuntime = {
    pi: deps.pi, hostCtx: ctx, isProjectTrusted: isTrusted, settings, launcher: createSubagentBridge(ctx),
    canAutoApply: run => run.autoApplySession === currentSession(deps) && ctx?.hasUI === true
      && ctx.cwd === run.launchCwd && deps.resolveTrust(ctx, ctx.cwd)
      && (!deps.resolveSessionId || deps.resolveSessionId(ctx) === run.sessionId),
    onStateChange: (run) => {
      if (run.status === "ready_to_apply" && run.applyMode === "auto" && !run.autoApplyHoldReason) return;
      if (deps.resolveSessionId && deps.resolveSessionId(ctx) !== run.sessionId) return;
      syncHostStatusUi(ctx, deps.loadSettings(ctx, cwd, deps.resolveTrust(ctx, cwd)).mode, run, { liveTransition: true, directMode: deps.directMode?.state() });
    },
  };
  return { cwd, settings, runtime };
}
function parseEnumParam<T extends string>(raw: unknown, allowed: readonly T[], label: string): T | undefined {
  if (raw == null || (typeof raw === "string" && !raw.trim())) return;
  const value = typeof raw === "string" ? raw.trim().replace(/^"([^"]*)"$/, "$1").trim().toLowerCase() : null;
  const match = allowed.find(item => item.toLowerCase() === value);
  if (!match) throw new Error(`未知${label} "${raw}"，可选值：${allowed.join(", ")}。`);
  return match;
}
function parseStepsParam(raw: unknown): StepInput[] {
  if (!Array.isArray(raw)) throw new Error("参数 steps 必须是步骤数组。");
  if (!raw.length) throw new Error("参数 steps 不能为空数组，请至少提供 1 个步骤。");
  const invalidIdx = raw.findIndex((item) => !item || typeof item !== "object" || Array.isArray(item));
  if (invalidIdx >= 0) throw new Error(`参数 steps[${invalidIdx}] 必须是步骤对象。`);
  return raw;
}
function parseMaxConcurrency(raw: unknown): number | undefined {
  if (raw == null || raw === "") return undefined;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_CONCURRENT_LANES) {
    throw new Error(`maxConcurrency 必须是 1-${MAX_CONCURRENT_LANES} 之间的整数（收到 ${String(raw)}）。`);
  }
  return n;
}
function parseDagRunOptions(params: Record<string, unknown>, cwd: string) {
  const goal = trimStr(params?.goal);
  if (!goal) throw new Error("请提供清晰的 goal。");
  return {
    goal, customSteps: params.steps == null ? undefined : parseStepsParam(params.steps),
    scopeDir: trimStr(params.scopeDir) || undefined,
    template: parseEnumParam(params.template, TEMPLATE_NAMES, "模板"),
    branchMode: parseEnumParam(params.branchMode, ["read", "check", "action", "write"], " branchMode"),
    applyMode: parseEnumParam(params.applyMode, ["auto", "confirm"], " applyMode"),
    deliveryPolicy: parseEnumParam(params.deliveryPolicy, ["merge", "select"], " deliveryPolicy"),
    maxConcurrency: parseMaxConcurrency(params.maxConcurrency),
    immutablePaths: normalizeImmutablePatterns(cwd, cleanStringList(params?.immutablePaths)),
    acceptance: cleanStringList(params?.acceptance), verify: cleanStringList(params?.verify), branches: cleanStringList(params?.branches),
    context: typeof params?.context === "string" ? params.context : undefined, retryable: typeof params?.retryable === "boolean" ? params.retryable : undefined,
  };
}
function runningWaitGuidance(mode: RailsSettings["mode"] | undefined, forLaunch = false, parallel = false): string {
  if (mode === "strict_coordinator") {
    return forLaunch ? "请简报进度并结束本轮等待自动唤醒" : "请简报进度并结束本轮等待自动唤醒，完成前勿提前下最终结论。";
  }
  if (parallel) {
    return forLaunch
      ? "多步并行已启动，无需调用 wait，请直接简报分工并结束本轮等待自动唤醒（勿轮询 status）"
      : "多步并行运行中，请直接简报进度并结束本轮等待自动唤醒（勿调 wait 或 status 轮询，完成前勿拿粗读提前下最终结论）。";
  }
  return forLaunch
    ? "短任务可调用 wait 等待完成并直接交付；单次 wait 超时未完请直接简报进度结束本轮等自动唤醒（勿连续 wait 轮询）"
    : "可调用 wait 等待完成并直接交付，或简报进度结束本轮等自动唤醒（wait 超时未完时直接简报进度结束本轮，勿拿粗读提前下最终结论）。";
}
function nextActionHint(run: RunState, mode?: RailsSettings["mode"]): string {
  const { due } = runProgress(run);
  if (due.length) return `优先转达步骤 ${due.map(s => s.id).join("、")} 尚未问过的问题，已问过的请等待答复。`;
  return (run.status === "running" || run.status === "verifying") ? runningWaitGuidance(mode, false, !isLinearPlan(run.steps)) : "";
}
function prepareDagRunLaunch(deps: ToolBindingDeps, params: Record<string, unknown>, cwd: string, settings: RailsSettings, ctx: any) {
  const opt = parseDagRunOptions(params, cwd);
  if (settings.mode === "off") return { blockedResult: textResult("后台模式已关闭，无法启动新任务。", { blocked: true }) };
  const template = opt.template ?? "implement";
  const deliveryPolicy = opt.deliveryPolicy ?? (!opt.customSteps && template === "swarm_explore" && opt.branchMode === "write" ? "select" : undefined);
  const canWrite = opt.customSteps || template !== "investigate" ? true : probeWorkspace(cwd, opt.scopeDir, deps.pi?.pi?.settings).canWrite;
  const steps = opt.customSteps
    ? normalizeCustomPlanSteps(opt.customSteps, opt.acceptance, opt.verify, deliveryPolicy)
    : expandTemplateSteps({ ...opt, template, rigor: settings.rigor, canWrite });
  buildDagSteps(steps, settings.actionRetry);
  const scheduler = deps.getScheduler(cwd, ctx), existing = scheduler.hydrate(cwd);
  if (isRunActive(existing)) throw new Error(`当前项目已有进行中的后台计划 (${existing!.runId})，请先处理或取消。`);
  return { opt: { ...opt, deliveryPolicy }, template, steps, scheduler, brief: deps.currentPrompts?.(cwd, params, existing) };
}
function buildDagRunTool(deps: ToolBindingDeps, kit: ReturnType<typeof makeSchemaKit>, stepSchema: unknown) {
  const option = (values: readonly string[], description: string) =>
    deps.pi.arktype?.withJsonSchema?.(kit.str(), { type: "string", enum: [...values], description }) ?? kit.en(values, description);
  return {
    name: "dag_run", label: "Run Background Plan", loadMode: "essential" as const, approval: "exec" as const,
    formatApprovalDetails: (args: Record<string, unknown>) =>
      `${Array.isArray(args?.steps) ? `${args.steps.length} steps` : `template=${String(args?.template ?? "implement")}`} · ${trimStr(args?.goal).slice(0, 120)}`,
    description: DAG_RUN_DESCRIPTION,
    parameters: kit.obj({
      goal: kit.str("Clear overall goal. Often the only field you need."),
      steps: kit.arr(stepSchema, "Optional custom DAG steps (overrides template). Omit or share dependsOn to run steps in parallel with auto-merge."),
      acceptance: kit.arr(kit.str(), "Optional observable acceptance criteria & non-negotiable constraints."),
      verify: kit.arr(kit.str(), "Optional single-line (<=500 chars, no newlines) shell commands run from isolated cwd (relative paths, commands only; check/write/action)."),
      applyMode: option(["auto", "confirm"],
        "Optional: omit/'auto' (default, auto-applies verified ordinary files with 1-click undo; protected files & uncommitted overlays auto-enforce confirm) or 'confirm' ONLY when user asks to preview first."),
      context: kit.str("Optional constraints, user preferences, or background context."),
      template: option(TEMPLATE_NAMES, "Optional preset when omitting steps: implement (default), refactor, investigate, action, or swarm_explore."),
      branches: kit.arr(kit.str(), "swarm_explore only: 2–4 parallel branch goals."),
      branchMode: option(["read", "check", "action", "write"], "swarm_explore only: branch mode — read (default), check, action, or write (competing hypotheses, auto-enables deliveryPolicy='select')."),
      deliveryPolicy: option(["merge", "select"], "Optional: 'merge' (default, merges parallel write branches) or 'select' (competing writes: pick one winner via dag_control(action='select') and discard losers; tolerates failed loser branches)."),
      maxConcurrency: kit.num("Optional concurrency cap (1–4, default 4; set 1 or 2 for memory/GPU-heavy builds or experiments)."),
      immutablePaths: kit.arr(kit.str(), "Optional frozen read-only repo-relative globs (e.g. eval scripts or benchmark fixtures) that workers cannot modify during this run."),
      retryable: kit.bool("action/swarm_explore only: override actionRetry; set false for one-time submissions."),
      scopeDir: kit.str("Advanced: omit normally; only for oversized workspaces, pick a subfolder covering inputs and outputs."),
      briefTurns: kit.num(BRIEF_TURNS),
    }, ["goal"]),
    execute: async (_id: string, params: Record<string, unknown>, _sig: AbortSignal | undefined, _upd: unknown, ctx: any) => {
      const { cwd, settings, runtime } = buildRuntime(deps, ctx);
      let prepared: ReturnType<typeof prepareDagRunLaunch>;
      try { prepared = prepareDagRunLaunch(deps, params, cwd, settings, ctx); }
      catch (err) { return textResult(`启动失败：${errText(err)}`); }
      if ("blockedResult" in prepared && prepared.blockedResult) return prepared.blockedResult;
      const { opt, template, steps, scheduler, brief } = prepared;
      try {
        const auto = opt.applyMode !== "confirm" && runtime.isProjectTrusted && ctx?.hasUI === true && steps.some(s => s.mode === "write");
        const autoApplySession = auto ? currentSession(deps) : undefined;
        const run = scheduler.startRun({
          ...opt, cwd, template: opt.customSteps ? undefined : template, steps, runtime, humanPrompts: brief?.humanPrompts,
          applyMode: autoApplySession ? "auto" : "confirm", autoApplySession,
        });
        brief?.consume(run.runId);
        if (run.workspaceFallbackNote) ctx?.ui?.notify?.(`⚠️ ${run.workspaceFallbackNote}`, "warning");
        const fallbackLine = run.workspaceFallbackNote ? `\n⚠️ 隔离降级提示：${run.workspaceFallbackNote}` : "";
        return textResult(
          `已启动隔离计划（共 ${run.steps.length} 步，隔离产出在完成写回前暂存于隔离区）。${runningWaitGuidance(settings.mode, true, !isLinearPlan(run.steps))}；完成前勿读取主目录预期产出、重复调用 dag_run，或拿主会话粗读提前下最终结论。${fallbackLine}\n${formatCompactStatus(run)}`,
          { runId: run.runId, status: run.status, stepCount: run.steps.length },
        );
      } catch (err) {
        const msg = errText(err);
        const fb = settings.mode === "assist" && deps.directMode
          ? await deps.directMode.triggerAutoFallback(ctx, { source: "dag_run_launch_error", reason: msg, error: err })
          : { unlocked: false };
        return textResult(`启动失败：${msg}${formatFallbackUnlockNote(fb, "请直接使用原生工具继续完成任务")}`);
      }
    },
  };
}
function checkReply(scope: ReplyScope | undefined, run: RunState, target: StepState, lastPromptAt?: number) {
  if (target.decision && lastPromptAt !== undefined && target.decision.askedAt > lastPromptAt) return "请先向用户转述最新问题，等待下一轮答复。";
  if (!scope) return;
  if (scope.runId !== run.runId || !scope.questions.has(questionKey(target))) {
    return "问题已变化，请核对当前仍需用户决定的事项。";
  }
}
function controlResult(ctx: any, settings: RailsSettings, run: RunState, heading: string, scope?: ReplyScope, blocked = false) {
  syncHostStatusUi(ctx, settings.mode, run);
  if (scope && runProgress(run).waiting.some(step => scope.questions.has(questionKey(step)))) {
    heading += "若用户本轮还有明确答复，请逐项转交。未回答的继续等待。";
  } else heading += nextActionHint(run, settings.mode);
  return textResult(`${heading}\n${formatCompactStatus(run)}`, blocked ? { blocked: true } : undefined);
}
interface PlanControl {
  scheduler: DagScheduler; runtime: SchedulerRuntime; params: Record<string, unknown>; stepId?: string;
  scope?: ReplyScope; brief?: ReturnType<NonNullable<HostBindings["currentPrompts"]>>;
}
async function answerWaitingStep(
  { scheduler, runtime, params, scope }: PlanControl, curRun: RunState, waitTarget: StepState, ans: string, humanPrompts?: readonly string[],
): Promise<{ run: RunState; heading: string; blocked?: boolean } | { direct: ReturnType<typeof textResult> }> {
  const blocked = (msg: string) => ({ direct: textResult(msg, { blocked: true }) });
  const priorKey = questionKey(waitTarget), priorOpts = waitTarget.decision?.options;
  const isUnconfirmed = requiresExternalConfirmation(waitTarget);
  const wantRetry = params.allowActionRetry === true && needsRetryApproval(waitTarget);
  let verified: ReconciliationDecision | undefined, allowActionRetry = wantRetry;
  if (isUnconfirmed) {
    const resolved = resolveOptionIndex(ans, priorOpts), meaning = resolved?.meaning ?? ans;
    if (resolved?.outOfRange || isPauseOrQuestion(ans) || isPauseOrQuestion(meaning)) {
      return blocked("拍板回复已拦截：仍处于待核实状态，请核对本题与完整答复（暂缓或提问不能充当核实确认）。");
    }
    if (cancelsRun(ans) || cancelsRun(meaning)) verified = "cancel_run";
    else {
      const hostRes = await verifyHostExternalReconciliation(runtime.hostCtx, curRun, waitTarget, ans, wantRetry, needsRetryApproval(waitTarget));
      if (hostRes.decision === "keep_paused") return blocked(hostRes.reason ?? "仍处于待核实状态，请核实后再确认。");
      verified = hostRes.decision;
      allowActionRetry = verified === "retry";
    }
  } else {
    if (!interpretDecision(waitTarget, ans, allowActionRetry)) return blocked("拍板回复已拦截：请核对本题选项编号与用户答复。");
    if (allowActionRetry) {
      const approval = await verifyHostActionRetryApproval(runtime.hostCtx, curRun, waitTarget, ans);
      if (!approval.approved) return blocked(approval.reason ?? "重新开放外部操作已取消。");
    }
  }
  const run = await scheduler.answerDecision(waitTarget.id, ans, runtime, {
    expectedRunId: curRun.runId, expectedQuestionKey: priorKey, allowActionRetry, reconciliationDecision: verified, humanPrompts,
  });
  const waiting = run.steps.some(s => s.id === waitTarget.id && s.decision);
  if (!waiting) scope?.questions.delete(priorKey);
  return { run, heading: waiting ? "仍处于待核实状态，请澄清后再回答。" : "已将用户拍板传回。", blocked: waiting };
}

async function handleControlAnswer(deps: ToolBindingDeps, req: PlanControl) {
  const { scheduler, runtime, params, stepId, scope, brief } = req, ctx = runtime.hostCtx, ans = trimStr(params?.answer);
  if (!ans) return textResult("错误：action='answer' 必须提供用户的明确回复 answer。");
  const curRun = scheduler.getRun();
  if (!curRun) return textResult("当前项目没有任务计划。");
  if (deps.currentReply && !scope) return textResult("拍板回复已拦截：尚未收到用户答复（请先用 ask 或在对话中向用户提问，收到用户回复后再调用 answer）。", { blocked: true });
  const waitTarget = resolveWaitingDecisionStep(curRun, stepId ?? "");
  const blocked = checkReply(scope, curRun, waitTarget, deps.getTurnState?.().lastPromptAt);
  if (blocked) return textResult("拍板回复已拦截：" + blocked, { blocked: true });
  if (params.applyMode === "confirm") runtime.canAutoApply = undefined;
  const out = await answerWaitingStep(req, curRun, waitTarget, ans, brief?.humanPrompts);
  if ("direct" in out) return out.direct;
  brief?.consume(out.run.runId);
  return controlResult(ctx, runtime.settings, out.run, out.heading, scope, out.blocked);
}
function controlStatus(run: RunState | null, stepId?: string, mode?: RailsSettings["mode"]) {
  if (!run) return textResult("当前项目没有任务计划。");
  const step = stepId && run.steps.find(s => s.id === stepId);
  if (stepId && !step) return textResult(`未找到步骤 "${stepId}"。请使用步骤 id，省略 stepId 可查看整份计划。`);
  return textResult([step ? formatStepDetail(run, step) : formatCompactStatus(run), nextActionHint(run, mode)].filter(Boolean).join("\n"));
}

async function continuePlan(deps: ToolBindingDeps, { scheduler, runtime, params, stepId, scope, brief }: PlanControl) {
  let run: RunState, heading: string;
  if (params.action === "select") {
    if (!stepId) throw new Error('action="select" 必须指定胜出分支的 stepId。');
    run = await scheduler.selectWinner(stepId, runtime, brief?.humanPrompts);
    heading = `已选定胜出分支 ${run.selectedWinnerStepId ?? stepId} 并淘汰其余分支。`;
  } else if (params.action === "resume") {
    const cur = scheduler.getRun();
    if (deps.currentReply && !cur?.interrupted && (!scope || scope.runId !== cur?.runId)) {
      return textResult("恢复已拦截：需要用户明确要求继续当前任务。", { blocked: true });
    }
    if (scope?.paused.size && (!stepId || scope.paused.has(undefined) || scope.paused.has(stepId))) {
      return textResult("恢复已拦截：本轮已要求暂停。其余工作请指定 stepId 单独恢复。", { blocked: true });
    }
    run = await scheduler.resumeRun(runtime, true, stepId, brief?.humanPrompts);
    heading = "已从保留现场恢复。";
  } else {
    const steps = parseStepsParam(params.steps);
    if (params.applyMode != null && params.applyMode !== "confirm") return textResult("追加时只允许收紧为 confirm。");
    run = scheduler.extendRun(steps, runtime, params.applyMode === "confirm" ? "confirm" : undefined, brief?.humanPrompts);
    heading = `已追加 ${steps.length} 个下游步骤。`;
  }
  brief?.consume(run.runId);
  return controlResult(runtime.hostCtx, runtime.settings, run, heading, scope);
}

async function handleModeSwitchAction(deps: ToolBindingDeps, ctx: any, action: "direct" | "layered", params: Record<string, unknown>) {
  if (!deps.directMode) return textResult("当前运行环境不支持模式切换。", { blocked: true });
  if (action === "layered") return textResult((await deps.directMode.restoreLayered(ctx)).message, { directMode: false });
  const res = await deps.directMode.requestDirect(ctx, typeof params.reason === "string" ? params.reason : "");
  return textResult(res.message, res.ok ? { directMode: true } : { blocked: true });
}
function buildDagControlTool(deps: ToolBindingDeps, kit: ReturnType<typeof makeSchemaKit>, stepSchema: unknown) {
  return {
    name: "dag_control", label: "Control Background Plan", loadMode: "essential" as const,
    approval: (args: Record<string, unknown>) => (args?.action === "status" ? "read" as const : "write" as const),
    formatApprovalDetails: (args: Record<string, unknown>) =>
      [args?.action && `action=${args.action}`, args?.stepId && `step=${args.stepId}`, trimStr(args?.reason || args?.message).slice(0, 100)].filter(Boolean).join(" · "),
    description: "Control the current session's dag_run (no runId arg): status, steer, pause/resume, extend, answer, select (promote one winning branch in deliveryPolicy='select'), cancel, or switch to 'direct' / 'layered' in assist mode.",
    parameters: kit.obj({
      action: kit.en(["status", "steer", "pause", "resume", "extend", "answer", "select", "cancel", "direct", "layered"]),
      stepId: kit.str("Target step id for 'status', 'steer', 'answer', 'select', 'pause', 'resume' or 'cancel'. Omit for a whole-plan or all-running-steps operation."),
      message: kit.str("Mid-run guidance/correction for action='steer' (delivered live to the active worker session or queued before pass, and synced into blind review criteria)."),
      deliverAs: kit.en(["steer", "followUp"], "For action='steer': 'steer' (default, interrupt at next turn boundary) or 'followUp' (queue after current completion)."),
      answer: kit.str("User's decision for this step (natural reply or resolved option; verbatim human context is attached automatically). For multiple steps, pass explicit stepId."),
      reason: kit.str("Optional reason for action='direct' (assist mode only: asks user confirmation for native direct execution; NOT needed for local git add/commit/branch/stash — run those directly via bash)."),
      briefTurns: kit.num(BRIEF_TURNS),
      allowActionRetry: kit.bool("Optional for action='answer': true ONLY when the user explicitly approves re-running tools on a read-only-locked action step."),
      applyMode: kit.en(["confirm"], "For extend or answer. Set confirm if the user wants to preview first or changes scope. Cannot enable auto."),
      steps: kit.arr(stepSchema, "New downstream steps to append when action='extend'."),
    }, ["action"]),
    execute: async (_id: string, params: Record<string, unknown>, _sig: AbortSignal | undefined, _upd: unknown, ctx: any) => {
      const action = params.action;
      if (action === "direct" || action === "layered") return await handleModeSwitchAction(deps, ctx, action, params);
      const { cwd, settings, runtime } = buildRuntime(deps, ctx);
      const scheduler = deps.getScheduler(cwd, ctx);
      scheduler.hydrate(cwd);
      const stepId = typeof params.stepId === "string" ? params.stepId.trim() : undefined;
      const scope = deps.currentReply?.();
      try {
        if (params.stepId != null && !stepId) throw new Error("无效 stepId，未执行操作。");
        if (action === "status") return controlStatus(scheduler.getRun(), stepId, settings.mode);
        if (action === "steer") {
          const deliverAs = parseEnumParam(params.deliverAs, ["steer", "followUp"] as const, " deliverAs");
          const res = await scheduler.steerStep(stepId, trimStr(params.message), { deliverAs });
          return controlResult(ctx, settings, res.run, formatSteerHeading(res, deliverAs), scope);
        }
        if (action === "pause" || action === "cancel") {
          const pending = deps.currentPrompts?.(cwd);
          const run = action === "pause" ? scheduler.pauseRun(stepId) : await scheduler.cancelRun(stepId);
          if (action === "pause" && scope) scope.paused.add(stepId);
          if (!isRunActive(run)) pending?.consume(run.runId);
          const verb = action === "pause" ? "暂停" : "取消";
          return controlResult(ctx, settings, run, `已${verb}${stepId ? `步骤 ${stepId}` : "当前计划"}。`, scope);
        }
        if (action !== "resume" && action !== "extend" && action !== "select" && action !== "answer") return textResult(`未知 action "${action}"。`);
        const request = { scheduler, runtime, params, stepId, scope, brief: deps.currentPrompts?.(cwd, params) };
        if (action !== "answer") return await continuePlan(deps, request);
        if (scope?.answering) return textResult("请等待上一条答复处理完成后，再分别转交其余答复。", { blocked: true });
        if (scope) scope.answering = true;
        try { return await handleControlAnswer(deps, request); }
        finally { if (scope) scope.answering = false; }
      } catch (err) { return textResult(`操作失败：${errText(err)}`); }
    },
  };
}
function buildProjectAuditTool(deps: ToolBindingDeps, kit: ReturnType<typeof makeSchemaKit>) {
  return {
    name: "project_audit", label: "Project Knowledge Audit", approval: "read" as const,
    description: "Zero-LLM-cost read-only audit of AGENTS.md, SPEC.md & living-doc bloat, markdown links, root doc sprawl, .omp/skills, and .omp/agents hygiene.",
    parameters: kit.obj({}, []),
    execute: async (_id: string, _params: Record<string, unknown>, _sig: AbortSignal | undefined, _upd: unknown, ctx: any) => {
      const report = auditProjectKnowledge(deps.resolveRepoRoot(ctx?.cwd ?? process.cwd()));
      return textResult(formatAuditOutput(deps.pi, report), {
        checkedDocs: report.checkedDocs, checkedSkills: report.checkedSkills, checkedAgents: report.checkedAgents, findingCount: report.findings.length,
      });
    },
  };
}
export function registerHarnessTools(bindings: ToolBindingDeps): void {
  const deps = bindings.sessionNonce ? bindings : { ...bindings, sessionNonce: crypto.randomUUID() };
  const kit = makeSchemaKit(deps.pi?.typebox), stepSchema = buildStepSchema(kit);
  deps.pi.registerTool(buildDagRunTool(deps, kit, stepSchema));
  deps.pi.registerTool(buildDagControlTool(deps, kit, stepSchema));
  deps.pi.registerTool(buildDagApplyTool({ ...deps, formatCompactStatus }, kit));
  deps.pi.registerTool(buildProjectAuditTool(deps, kit));
}
