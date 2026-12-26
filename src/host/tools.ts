import { runProgress } from "../core/deliverable.ts";
import {
  cancelsRun, interpretDecision, isPauseOrQuestion, resolveOptionIndex, type ReconciliationDecision,
} from "../core/decisions.ts";
import { requiresExternalConfirmation } from "../core/receipts.ts";
import { buildDagSteps, cleanStringList, isLinearPlan, MAX_CONCURRENT_PLANS, MAX_OUTER_LANES_CEILING } from "../core/dag-graph.ts";
import { resolveRunLaneCap } from "../core/resource-pool.ts";
import { normalizeImmutablePatterns } from "../core/doc-governance.ts";
import { auditProjectKnowledge } from "../core/knowledge-audit.ts";
import { expandTemplateSteps, normalizeCustomPlanSteps } from "../core/templates.ts";
import { errText, isGuidedMode, TEMPLATE_NAMES, type RailsSettings, type RunState, type StepInput, type StepState } from "../core/types.ts";
import type { DagScheduler } from "../runner/dag-scheduler.ts";
import type { SessionPlanPool } from "../runner/plan-pool.ts";
import { isRunActive } from "../runner/run-lock.ts";
import { assertCanStartNewRun, checkUnattendedFailedResume, resolveWaitingDecisionStep, RunLaunchConflictError } from "../runner/run-store.ts";
import type { SchedulerRuntime } from "../runner/step-verify.ts";
import { probeWorkspace } from "../runner/workspace-driver.ts";
import { formatFallbackUnlockNote, verifyHostActionRetryApproval, verifyHostExternalReconciliation } from "./approval.ts";
import { formatAuditOutput, formatCompactStatus, formatCompactStatusAll, formatStepDetail, needsRetryApproval, questionKey } from "./status-ui.ts";
import { createSubagentBridge, formatSteerHeading } from "./subagent-bridge.ts";
import { buildDagApplyTool, buildStepSchema, makeSchemaKit, resolveHostTarget, syncDepsStatusUi, textResult, type HostBindings } from "./tool-apply.ts";

export interface ReplyScope {
  runId: string; questions: Set<string>; answering?: boolean; paused: Set<string | undefined>;
  questionsByRun?: Map<string, Set<string>>; pausedByRun?: Map<string, Set<string | undefined>>;
}
export interface ToolBindingDeps extends HostBindings { pi: any; sessionNonce?: string; currentReply?: () => ReplyScope | undefined; }
const trimStr = (raw: unknown): string => typeof raw === "string" ? raw.trim() : "";
const BRIEF_TURNS = "Advanced: omit to hand off all recent user turns (up to 6), or pass positive N for the last N.";
const DAG_RUN_DESCRIPTION =
  "Isolated execution & blind-review engine (code, docs, research, ops). "
  + "Main session handles planning, decomposition, and coordination; delegate analysis, checks, edits, and external ops here "
  + "(inherits tools, .gitignore data/venvs, uncommitted edits; auto-verifies, reviews, auto-applies verified edits). "
  + "Skip only for pure Q&A, known file/skill:// `read`, read-only `task(agent='scout')`, local git commands via `bash`, or `direct`.\n\n"
  + "# Parallel-First Decomposition\n"
  + "- Need repo facts first? Spawn `task(agent='scout')` and end turn (never pair scout + dag_run); if clear, call `dag_run` directly.\n"
  + "- Same goal, 2+ independent write sets/modes: ONE `dag_run` with parallel `steps[]` "
  + "(put shared API contracts in `context` or a contract step; `dependsOn` only on synthesis/verify; "
  + "keep single-step read fan-out in inner M subagents; `template='swarm_explore'` for competing tries). "
  + "Same-goal continuation or overlapping active write files -> `dag_control(action='extend'|'steer')`.\n"
  + `- Unrelated task while a plan runs: check state slots (max ${MAX_CONCURRENT_PLANS} plans sharing adaptive outer lanes & inner M quota) & write scopes — launch a separate \`dag_run\` if non-overlapping (pass \`maxConcurrency\` for heavy builds).\n`
  + "- Keep dispatch contracts concise (outcomes, not shell scripts; omit `review`/`applyMode`). Modes: `write`, `check`, `read`, `action` (retryable=false ONLY for one-time irreversible mutations).\n"
  + "- End turn after dispatch (auto-wakeup); never kill via `proc://.../kill`.";
const currentSession = (deps: ToolBindingDeps) => `${deps.sessionNonce}:${deps.getTurnState?.().epoch ?? 0}`;
export function buildRuntime(deps: ToolBindingDeps, ctx: any) {
  const cwd = ctx?.cwd ?? process.cwd();
  const isTrusted = deps.resolveTrust(ctx, cwd);
  const settings = deps.loadSettings(ctx, cwd, isTrusted);
  const runtime: SchedulerRuntime = {
    pi: deps.pi, hostCtx: ctx, isProjectTrusted: isTrusted, settings, launcher: createSubagentBridge(ctx, deps.pi),
    canAutoApply: run => run.autoApplySession === currentSession(deps) && ctx?.hasUI === true
      && ctx.cwd === run.launchCwd && deps.resolveTrust(ctx, ctx.cwd)
      && (!deps.resolveSessionId || deps.resolveSessionId(ctx) === run.sessionId),
    onStateChange: (run) => {
      if (run.status === "ready_to_apply" && run.applyMode === "auto" && !run.autoApplyHoldReason) return;
      if (deps.resolveSessionId && deps.resolveSessionId(ctx) !== run.sessionId) return;
      syncDepsStatusUi(deps, ctx, cwd, deps.loadSettings(ctx, cwd, deps.resolveTrust(ctx, cwd)).mode, run, true);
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
  if (!Number.isInteger(n) || n < 1 || n > MAX_OUTER_LANES_CEILING) {
    throw new Error(`maxConcurrency 必须是 1-${MAX_OUTER_LANES_CEILING} 之间的整数（收到 ${String(raw)}）。`);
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
function runningWaitGuidance(forLaunch = false, parallel = false): string {
  const head = parallel ? "多步并行已启动" : "后台任务已启动";
  return forLaunch
    ? `${head}，请简报${parallel ? "分工" : "进度"}并立即结束本轮等待自动唤醒（勿轮询 status）`
    : "后台任务运行中，请简报进度并结束本轮等待自动唤醒（勿轮询 status，完成前勿拿粗读提前下最终结论）。";
}
function nextActionHint(run: RunState): string {
  const { due } = runProgress(run);
  if (due.length) return `优先转达步骤 ${due.map(s => s.id).join("、")} 尚未问过的问题，已问过的请等待答复。`;
  return (run.status === "running" || run.status === "verifying") ? runningWaitGuidance(false, !isLinearPlan(run.steps)) : "";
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
  const pool = deps.getPlanPool?.(cwd, ctx), turnState = deps.getTurnState?.();
  const unattended = Boolean(deps.currentReply && !deps.currentReply() && !turnState?.lastPromptAt);
  const currentTurn = turnState?.turn ?? -1;
  const isSameTurnExhausted = (r: RunState | null | undefined) =>
    Boolean(unattended && r?.status === "failed" && r.autoResumedTurn !== undefined && r.autoResumedTurn === currentTurn);
  const exhaustedMsg = (id: string) => `启动已拦截：计划 ${id} 自动重试 1 次后仍失败，请先向用户汇报原因并等待指示，勿自动重开新计划。`;
  if (pool) {
    const runs = pool.hydrate(cwd), exhausted = runs.find(isSameTurnExhausted);
    if (exhausted) return { blockedResult: textResult(exhaustedMsg(exhausted.runId), { blocked: true }) };
    return { opt: { ...opt, deliveryPolicy }, template, steps, pool, brief: deps.currentPrompts?.(cwd, params, runs) };
  }
  const scheduler = deps.getScheduler(cwd, ctx), existing = scheduler.hydrate(cwd);
  if (isSameTurnExhausted(existing)) return { blockedResult: textResult(exhaustedMsg(existing!.runId), { blocked: true }) };
  assertCanStartNewRun(existing);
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
      goal: kit.str("Overall objective. Bare goal is ONLY for a single focused task; split 2+ independent tracks/outputs into parallel steps[]."),
      steps: kit.arr(stepSchema, "Required for 2+ independent tracks/outputs/dimensions (omit dependsOn on parallel siblings; add dependsOn only for genuine synthesis/edits/deep analysis — put post-merge shell test commands in top-level verify[] instead of a shell-only check step). "
        + "Example: [{id:'part-a',mode:'write',...},{id:'part-b',mode:'write',...},{id:'summary',mode:'write'|'read',dependsOn:['part-a','part-b']}]."),
      acceptance: kit.arr(kit.str(), "Optional observable acceptance criteria & non-negotiable constraints."),
      verify: kit.arr(kit.str(), "Optional single-line (<=500 chars, no newlines) shell commands run deterministically on the merged isolated snapshot (prefer this over a shell-only trailing check step; relative paths, commands only)."),
      applyMode: option(["auto", "confirm"],
        "Optional: omit/'auto' (default, auto-applies verified edits including planned AGENTS.md/SPEC.md/.omp/skills; "
        + "overrides, unplanned rule edits & dirty overlays auto-hold) or 'confirm' ONLY when user explicitly asks to preview before writing."),
      context: kit.str("Optional constraints, user preferences, or background context."),
      template: option(TEMPLATE_NAMES, "Optional preset when omitting steps: implement (default), refactor, investigate, action, or swarm_explore."),
      branches: kit.arr(kit.str(), "swarm_explore only: 2–4 parallel branch goals."),
      branchMode: option(["read", "check", "action", "write"], "swarm_explore only: branch mode — read (default), check, action, or write (competing hypotheses, auto-enables deliveryPolicy='select')."),
      deliveryPolicy: option(["merge", "select"], "Optional: 'merge' (default, merges parallel write branches) or 'select' (competing writes: pick one winner via dag_control(action='select') and discard losers; tolerates failed loser branches)."),
      maxConcurrency: kit.num(`Optional concurrency cap (1–${MAX_OUTER_LANES_CEILING}, default from parallelism resource pool; set 1 or 2 for memory/GPU-heavy builds).`),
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
      const { opt, template, steps, brief } = prepared;
      try {
        const auto = opt.applyMode !== "confirm" && runtime.isProjectTrusted && ctx?.hasUI === true && steps.some(s => s.mode === "write");
        const autoApplySession = auto ? currentSession(deps) : undefined;
        const startInput = {
          ...opt, cwd, template: opt.customSteps ? undefined : template, steps, runtime, humanPrompts: brief?.humanPrompts,
          applyMode: autoApplySession ? "auto" as const : "confirm" as const, autoApplySession,
        };
        const run = "pool" in prepared && prepared.pool ? prepared.pool.startRun(startInput) : prepared.scheduler.startRun(startInput);
        brief?.consume(run.runId);
        if (run.workspaceFallbackNote) ctx?.ui?.notify?.(`⚠️ ${run.workspaceFallbackNote}`, "warning");
        const fallbackLine = run.workspaceFallbackNote ? `\n⚠️ 隔离降级提示：${run.workspaceFallbackNote}` : "";
        const laneCap = resolveRunLaneCap(runtime, run.maxConcurrency);
        return textResult(
          `已启动隔离计划（共 ${run.steps.length} 步，并发上限 N=${laneCap}，隔离产出在完成写回前暂存于隔离区）。${runningWaitGuidance(true, !isLinearPlan(run.steps))}；完成前勿读取主目录预期产出、重复调用 dag_run，或拿主会话粗读提前下最终结论。${fallbackLine}\n${formatCompactStatus(run)}`,
          { runId: run.runId, status: run.status, stepCount: run.steps.length },
        );
      } catch (err) {
        const msg = errText(err);
        const fb = !(err instanceof RunLaunchConflictError) && isGuidedMode(settings.mode) && deps.directMode
          ? await deps.directMode.triggerAutoFallback(ctx, { source: "dag_run_launch_error", reason: msg, error: err })
          : { unlocked: false };
        return textResult(`启动失败：${msg}${formatFallbackUnlockNote(fb, "请直接使用原生工具继续完成任务")}`);
      }
    },
  };
}
const scopeQuestions = (scope: ReplyScope, runId: string): Set<string> | undefined =>
  scope.questionsByRun ? scope.questionsByRun.get(runId) : (scope.runId === runId ? scope.questions : undefined);
const scopePaused = (scope: ReplyScope, runId: string): Set<string | undefined> | undefined =>
  scope.pausedByRun ? scope.pausedByRun.get(runId) : (scope.runId === runId ? scope.paused : undefined);
const hasHumanRunScope = (scope: ReplyScope | undefined, runId: string): boolean =>
  Boolean(scope && (scopePaused(scope, runId) || scopeQuestions(scope, runId) || scope.runId === runId));
function checkReply(scope: ReplyScope | undefined, run: RunState, target: StepState, lastPromptAt?: number) {
  if (target.decision && lastPromptAt !== undefined && target.decision.askedAt > lastPromptAt) return "请先向用户转述最新问题，等待下一轮答复。";
  if (!scope) return;
  if (!scopeQuestions(scope, run.runId)?.has(questionKey(target))) return "问题已变化，请核对当前仍需用户决定的事项。";
}
function controlResult(
  deps: ToolBindingDeps, ctx: any, settings: RailsSettings, run: RunState, heading: string, scope?: ReplyScope, blocked = false,
) {
  syncDepsStatusUi(deps, ctx, run.launchCwd ?? run.cwd, settings.mode, run);
  const qs = scope ? scopeQuestions(scope, run.runId) : undefined;
  heading += qs && runProgress(run).waiting.some(step => qs.has(questionKey(step))) ? "若用户本轮还有明确答复，请逐项转交。未回答的继续等待。" : nextActionHint(run);
  return textResult(`${heading}\n${formatCompactStatus(run)}`, blocked ? { blocked: true } : undefined);
}
interface PlanControl {
  scheduler: DagScheduler; runtime: SchedulerRuntime; params: Record<string, unknown>; stepId?: string;
  scope?: ReplyScope; brief?: ReturnType<NonNullable<HostBindings["currentPrompts"]>>; pool?: SessionPlanPool;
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
  if (!waiting && scope) scopeQuestions(scope, curRun.runId)?.delete(priorKey);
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
  out.run.autoResumedTurn = undefined;
  brief?.consume(out.run.runId);
  return controlResult(deps, ctx, runtime.settings, out.run, out.heading, scope, out.blocked);
}
function controlStatus(run: RunState | null, stepId?: string, pool?: SessionPlanPool, runId?: string, maxLanes?: number) {
  const all = pool && !runId && !stepId ? pool.listRuns() : [];
  if (all.length > 1) {
    const hints = all.flatMap(r => { const h = nextActionHint(r); return h ? [`[${r.runId}] ${h}`] : []; });
    return textResult([formatCompactStatusAll(all, false, maxLanes), ...hints].join("\n"));
  }
  if (!run) return textResult("当前项目没有任务计划。");
  const step = stepId && run.steps.find(s => s.id === stepId);
  if (stepId && !step) return textResult(`未找到步骤 "${stepId}"。请使用步骤 id，省略 stepId 可查看整份计划。`);
  return textResult([step ? formatStepDetail(run, step) : formatCompactStatus(run), nextActionHint(run)].filter(Boolean).join("\n"));
}
function checkResumeTurnGate(
  deps: ToolBindingDeps, cur: RunState | null, params: Record<string, unknown>, stepId: string | undefined, scope: ReplyScope | undefined, pool?: SessionPlanPool,
): { blocked?: string; autoResumedTurn?: number | null } {
  const humanScope = cur ? hasHumanRunScope(scope, cur.runId) : false;
  if (deps.currentReply && !cur?.interrupted && !humanScope) {
    const blockedWait = !params.runId && pool?.listRuns().some((r) => r.status === "waiting_decision" || r.status === "running");
    const unattended = blockedWait ? "deny" : checkUnattendedFailedResume(cur, stepId);
    if (unattended === "exhausted") return { blocked: "恢复已拦截：当前失败计划已自动重试过 1 次仍未通过，请向用户如实汇报失败原因并等待指示（勿自动重开新 dag_run）。" };
    if (unattended !== "allow") return { blocked: "恢复已拦截：需要用户明确要求继续当前任务。" };
    return { autoResumedTurn: deps.getTurnState?.().turn ?? -1 };
  }
  const paused = cur && scope ? scopePaused(scope, cur.runId) : undefined;
  return paused?.size && (!stepId || paused.has(undefined) || paused.has(stepId))
    ? { blocked: "恢复已拦截：本轮已要求暂停。其余工作请指定 stepId 单独恢复。" }
    : { autoResumedTurn: humanScope ? null : undefined };
}
async function continuePlan(deps: ToolBindingDeps, { scheduler, runtime, params, stepId, scope, brief, pool }: PlanControl) {
  let run: RunState, heading: string;
  if (params.action === "select") {
    if (!stepId) throw new Error('action="select" 必须指定胜出分支的 stepId。');
    run = await scheduler.selectWinner(stepId, runtime, brief?.humanPrompts);
    heading = `已选定胜出分支 ${run.selectedWinnerStepId ?? stepId} 并淘汰其余分支。`;
  } else if (params.action === "resume") {
    const gate = checkResumeTurnGate(deps, scheduler.getRun(), params, stepId, scope, pool);
    if (gate.blocked) return textResult(gate.blocked, { blocked: true });
    run = await scheduler.resumeRun(runtime, true, stepId, brief?.humanPrompts, gate.autoResumedTurn);
    heading = "已从保留现场恢复。";
  } else {
    const steps = parseStepsParam(params.steps), cur = scheduler.getRun();
    if (params.applyMode != null && params.applyMode !== "confirm") return textResult("追加时只允许收紧为 confirm。");
    if (cur && hasHumanRunScope(scope, cur.runId)) cur.autoResumedTurn = undefined;
    run = scheduler.extendRun(steps, runtime, params.applyMode === "confirm" ? "confirm" : undefined, brief?.humanPrompts);
    heading = `已追加 ${steps.length} 个下游步骤。`;
  }
  brief?.consume(run.runId);
  return controlResult(deps, runtime.hostCtx, runtime.settings, run, heading, scope);
}

async function handleModeSwitchAction(deps: ToolBindingDeps, ctx: any, action: "direct" | "layered", params: Record<string, unknown>) {
  if (!deps.directMode) return textResult("当前运行环境不支持模式切换。", { blocked: true });
  if (action === "layered") return textResult((await deps.directMode.restoreLayered(ctx)).message, { directMode: false });
  const res = await deps.directMode.requestDirect(ctx, typeof params.reason === "string" ? params.reason : "");
  return textResult(res.message, res.ok ? { directMode: true } : { blocked: true });
}
async function runSteerOrLifecycle(
  deps: ToolBindingDeps, ctx: any, cwd: string, settings: RailsSettings, action: string,
  params: Record<string, unknown>, scope: ReplyScope | undefined, runId?: string, stepId?: string,
) {
  const s = resolveHostTarget(deps, cwd, ctx, "mutate", runId, stepId);
  if (!s) return textResult("当前项目没有任务计划。");
  if (action === "steer") {
    const deliverAs = parseEnumParam(params.deliverAs, ["steer", "followUp"] as const, " deliverAs");
    const res = await s.steerStep(stepId, trimStr(params.message), { deliverAs });
    return controlResult(deps, ctx, settings, res.run, formatSteerHeading(res, deliverAs), scope);
  }
  const pending = deps.currentPrompts?.(cwd), run = action === "pause" ? s.pauseRun(stepId) : await s.cancelRun(stepId);
  if (action === "pause" && scope) {
    const set = scope.pausedByRun ? (scope.pausedByRun.get(run.runId) ?? new Set<string | undefined>()) : scope.paused;
    set.add(stepId);
    if (scope.pausedByRun) scope.pausedByRun.set(run.runId, set);
  }
  if (!isRunActive(run)) pending?.consume(run.runId);
  return controlResult(deps, ctx, settings, run, `已${action === "pause" ? "暂停" : "取消"}${stepId ? `步骤 ${stepId}` : "当前计划"}。`, scope);
}
async function executeDagControl(deps: ToolBindingDeps, params: Record<string, unknown>, ctx: any) {
  const action = params.action;
  if (action === "direct" || action === "layered") return await handleModeSwitchAction(deps, ctx, action, params);
  const { cwd, settings, runtime } = buildRuntime(deps, ctx), pool = deps.getPlanPool?.(cwd, ctx), scope = deps.currentReply?.();
  const runId = trimStr(params.runId) || undefined, stepId = typeof params.stepId === "string" ? params.stepId.trim() : undefined;
  try {
    if (params.runId != null && !runId) throw new Error("无效 runId，未执行操作。");
    if (params.stepId != null && !stepId) throw new Error("无效 stepId，未执行操作。");
    if (action === "status") {
      const cap = resolveRunLaneCap(runtime);
      return controlStatus(resolveHostTarget(deps, cwd, ctx, "status", runId, stepId)?.getRun() ?? null, stepId, pool, runId, cap);
    }
    if (action === "steer" || action === "pause" || action === "cancel") return await runSteerOrLifecycle(deps, ctx, cwd, settings, action, params, scope, runId, stepId);
    if (action !== "resume" && action !== "extend" && action !== "select" && action !== "answer") return textResult(`未知 action "${action}"。`);
    const s = resolveHostTarget(deps, cwd, ctx, action === "extend" ? "mutate" : action, runId, stepId);
    if (!s) return textResult("当前项目没有任务计划。");
    const request: PlanControl = { scheduler: s, runtime, params, stepId, scope, brief: deps.currentPrompts?.(cwd, params), pool };
    if (action !== "answer") return await continuePlan(deps, request);
    if (scope?.answering) return textResult("请等待上一条答复处理完成后，再分别转交其余答复。", { blocked: true });
    if (scope) scope.answering = true;
    try { return await handleControlAnswer(deps, request); }
    finally { if (scope) scope.answering = false; }
  } catch (err) { return textResult(`操作失败：${errText(err)}`); }
}
function buildDagControlTool(deps: ToolBindingDeps, kit: ReturnType<typeof makeSchemaKit>, stepSchema: unknown) {
  return {
    name: "dag_control", label: "Control Background Plan", loadMode: "essential" as const,
    approval: (args: Record<string, unknown>) => (args?.action === "status" ? "read" as const : "write" as const),
    formatApprovalDetails: (args: Record<string, unknown>) =>
      [args?.action && `action=${args.action}`, args?.runId && `runId=${args.runId}`, args?.stepId && `step=${args.stepId}`, trimStr(args?.reason || args?.message).slice(0, 100)].filter(Boolean).join(" · "),
    description: "Control a session dag_run (pass runId when 2+ plans coexist): status, steer, pause/resume, extend, answer, select (promote one winner), cancel, or switch 'direct'/'layered'.",
    parameters: kit.obj({
      action: kit.en(["status", "steer", "pause", "resume", "extend", "answer", "select", "cancel", "direct", "layered"]),
      runId: kit.str("Optional target runId when 2+ plans coexist in this session (omit for status to list all plans)."),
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
    execute: (_id: string, params: Record<string, unknown>, _sig: AbortSignal | undefined, _upd: unknown, ctx: any) => executeDagControl(deps, params, ctx),
  };
}
function buildProjectAuditTool(deps: ToolBindingDeps, kit: ReturnType<typeof makeSchemaKit>) {
  return {
    name: "project_audit", label: "Project Knowledge Audit", loadMode: "essential" as const, approval: "read" as const,
    description: "Main-session read-only audit of AGENTS.md, SPEC.md & living-doc bloat, markdown links, root doc sprawl, .omp/skills, and .omp/agents hygiene (call directly in main session; zero LLM cost, not a shell command).",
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
