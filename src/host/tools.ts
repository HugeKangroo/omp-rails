import { checkEvidence, deliveryGaps, formatDecision, runProgress, stepReviewStatus } from "../core/deliverable.ts";
import {
  cancelsRun, interpretBudgetDecision, interpretDecision, isPauseOrQuestion, resolveOptionIndex, type ReconciliationDecision,
} from "../core/decisions.ts";
import { requiresExternalConfirmation } from "../core/receipts.ts";
import { cleanStringList } from "../core/dag-graph.ts";
import { auditProjectKnowledge, formatKnowledgeAuditReport } from "../core/knowledge-audit.ts";
import { expandTemplateSteps, normalizeCustomPlanSteps } from "../core/templates.ts";
import { TEMPLATE_NAMES, type RailsSettings, type RunState, type StepInput, type StepState } from "../core/types.ts";
import type { DagScheduler, SchedulerRuntime } from "../runner/dag-scheduler.ts";
import { isRunActive, resolveDisplayArtifactPaths, resolveWaitingDecisionStep } from "../runner/run-store.ts";
import { probeWorkspace } from "../runner/workspace-driver.ts";
import { formatFileList, resolveVerifiedBudgetAnswer, verifyHostActionRetryApproval, verifyHostExternalReconciliation } from "./approval.ts";
import { budgetKey, formatCompactStatus, formatPrerequisites, needsRetryApproval, questionKey, syncHostStatusUi } from "./status-ui.ts";
import { createSubagentBridge } from "./subagent-bridge.ts";
import { buildDagApplyTool, textResult, type HostBindings } from "./tool-apply.ts";

export interface ReplyScope {
  runId: string; questions: Set<string>; budget?: string; answering?: boolean;
  paused: Set<string | undefined>; failedControl?: boolean;
}
export interface ToolBindingDeps extends HostBindings { pi: any; sessionNonce?: string; currentReply?: () => ReplyScope | undefined; }
const BRIEF_TURNS = "Advanced: omit to hand off all recent user turns (up to 6), or pass positive N for the last N.";
const DAG_RUN_DESCRIPTION =
  "Default execution tool in assist & strict modes whenever creating or editing files (code, tables, scripts, docs), auditing/verifying project logic or sample data (even read-only audits without file edits — pass template='investigate' or parallel read/check steps for zero-history blind review), or running external operations. Isolates workspace changes (bridging .gitignore data/venvs), runs zero-history blind review to catch hallucinations, and auto-applies verified ordinary files with 1-click undo. Skip only for trivial Q&A, single-config lookups, or when the user explicitly asks to act directly without it.\n\n"
  + "# Quick Start\n"
  + "- Single goal: `dag_run({ goal: \"...\" })` (or `template: \"investigate\"` for read-only audit + local verification).\n"
  + "- Multi-module or staged work: split 2+ independent files/modules into parallel `steps` (`dependsOn: []`) plus a downstream test/summary step (`dependsOn: [...]`) in ONE `dag_run` call (auto-merged). Do not pack independent modules into 1 step or serialize across turns.\n"
  + "- Modes: `write` (isolated edits), `check` (isolated tests/builds/diagnostics/recomputation with gitignored data/venvs available, no edits/MCP), `read` (static research), `action` (browser/MCP/external ops).\n"
  + "- Lifecycle: returns immediately after launch (isolated files do NOT appear in main cwd until background completion!) — immediately tell the user in 1 sentence and end your turn to wait for automatic wakeup; NEVER run bash/read to check outputs or call dag_run again in the launch turn.";
function makeSchemaKit(tb: any) {
  const T = tb?.Type;
  const options = (description?: string) => description ? { description } : undefined;
  const scalar = (name: "String" | "Number" | "Boolean") => (description?: string) =>
    T ? T[name](options(description)) : { type: name.toLowerCase(), ...options(description) };
  return {
    str: scalar("String"), num: scalar("Number"), bool: scalar("Boolean"),
    arr: (items: unknown, description?: string) =>
      T ? T.Array(items, options(description)) : { type: "array", items, ...options(description) },
    en: (vals: readonly string[], description?: string) =>
      T ? T.Union(vals.map((v) => T.Literal(v)), options(description)) : { type: "string", enum: [...vals], ...options(description) },
    obj: (props: Record<string, any>, required: string[]) => {
      if (!T) return { type: "object", properties: props, ...(required.length ? { required } : {}) };
      const req = new Set(required), shaped: Record<string, any> = {};
      for (const [k, v] of Object.entries(props)) shaped[k] = req.has(k) ? v : T.Optional(v);
      return T.Object(shaped);
    },
  };
}
function buildStepSchema(kit: ReturnType<typeof makeSchemaKit>) {
  return kit.obj({
    id: kit.str("Short step id (alphanumeric, '-', '_')."),
    title: kit.str("Short plain-language title."),
    goal: kit.str("Concrete goal for this step."),
    mode: kit.en(
      ["read", "check", "action", "write"],
      "'write' (isolated edits), 'check' (isolated tests/builds/recomputation, no edits/MCP), "
      + "'read' (static read-only, no verify), or 'action' (browser/MCP/external ops).",
    ),
    dependsOn: kit.arr(kit.str(), "Prerequisite step ids; omit or share to run in parallel."),
    acceptance: kit.arr(kit.str(), "Optional observable acceptance criteria for this step."),
    verify: kit.arr(kit.str(), "Optional shell commands for check/write/action (write checks also run on merged result; not allowed on read)."),
    review: kit.bool("Optional: false skips fast or intermediate balanced review (protected files, deliverables & strict steps still require review)."),
    retryable: kit.bool("Optional (action only): keep default true for read-only external queries or probes; set false ONLY for irreversible one-time mutations (pay/send/remote write or delete). Ignored on write steps."),
    join: kit.en(["all"], "Advanced: 'all' (default, wait for all dependsOn steps)."),
    agent: kit.str("Advanced: optional native agent name (bundled or .omp/agents/<name>.md)."),
    instructions: kit.str("Advanced: explicit method/order/fallback for this step (never include secrets)."),
    useSkills: kit.arr(kit.str(), "Advanced: preload selected visible OMP skill names (fixed on retry)."),
    requiredTools: kit.arr(kit.str(), "Advanced: required OMP tool names only (put shell binaries like bun in verify)."),
    model: kit.str("Advanced: optional model override (e.g. '@slow', '@smol')."),
    handoff: kit.obj({
      acceptance: kit.arr(kit.str(), "Advanced: handoff-only requirements (e.g. temporary draft), not required on final product."),
      verify: kit.arr(kit.str(), "Advanced: handoff-only checks (check/action/write; <=5 commands total per step)."),
    }, []),
  }, ["id", "title", "goal", "mode"]);
}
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
      syncHostStatusUi(ctx, deps.loadSettings(ctx, cwd, deps.resolveTrust(ctx, cwd)).mode, run, { liveTransition: true });
    },
  };
  return { cwd, settings, runtime };
}
function parseEnumParam<T extends string>(raw: unknown, allowed: readonly T[], label: string): T | undefined {
  if (raw == null || (typeof raw === "string" && !raw.trim())) return;
  const value = typeof raw === "string" ? raw.trim().replace(/^"([^"]*)"$/, "$1").trim().toLowerCase() : null;
  const match = allowed.find(item => item === value);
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
function formatStepDetail(run: RunState, step: StepState): string {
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
function parseDagRunOptions(params: Record<string, unknown>) {
  const goal = typeof params?.goal === "string" ? params.goal.trim() : "";
  if (!goal) throw new Error("请提供清晰的 goal。");
  return {
    goal, customSteps: params.steps == null ? undefined : parseStepsParam(params.steps),
    scopeDir: typeof params.scopeDir === "string" ? params.scopeDir.trim() || undefined : undefined,
    template: parseEnumParam(params.template, TEMPLATE_NAMES, "模板"),
    branchMode: parseEnumParam(params.branchMode, ["read", "check", "action"], " branchMode"),
    applyMode: parseEnumParam(params.applyMode, ["auto", "confirm"], " applyMode"),
    acceptance: cleanStringList(params?.acceptance), verify: cleanStringList(params?.verify), branches: cleanStringList(params?.branches),
    context: typeof params?.context === "string" ? params.context : undefined, retryable: typeof params?.retryable === "boolean" ? params.retryable : undefined,
  };
}
function nextActionHint(run: RunState): string {
  const { due } = runProgress(run);
  if (due.length) return `优先转达步骤 ${due.map(s => s.id).join("、")} 尚未问过的问题，已问过的请等待答复。`;
  if (run.status === "running" || run.status === "verifying") return "请简报进度并结束本轮，等待自动唤醒，无需轮询。";
  return "";
}
function buildDagRunTool(
  deps: ToolBindingDeps, kit: ReturnType<typeof makeSchemaKit>, stepSchema: unknown,
) {
  const option = (values: readonly string[], description: string) =>
    deps.pi.arktype?.withJsonSchema?.(kit.str(), { type: "string", enum: [...values], description }) ?? kit.en(values, description);
  return {
    name: "dag_run", label: "Run Background Plan", loadMode: "essential" as const,
    description: DAG_RUN_DESCRIPTION,
    parameters: kit.obj({
      goal: kit.str("Clear overall goal. Often the only field you need."),
      steps: kit.arr(stepSchema, "Optional custom DAG steps (overrides template). Omit or share dependsOn to run steps in parallel with auto-merge."),
      acceptance: kit.arr(kit.str(), "Optional observable acceptance criteria & non-negotiable constraints."),
      verify: kit.arr(kit.str(), "Optional shell commands run from isolated cwd (relative paths, commands only; check/write/action)."),
      applyMode: option(["auto", "confirm"], "Optional: 'auto' (default, applies verified ordinary files) or 'confirm' (preview first)."),
      context: kit.str("Optional constraints, user preferences, or background context."),
      template: option(TEMPLATE_NAMES, "Optional preset when omitting steps: implement (default), refactor, investigate, action, or swarm_explore."),
      branches: kit.arr(kit.str(), "swarm_explore only: 2–4 parallel branch goals."),
      branchMode: option(["read", "check", "action"], "swarm_explore only: branch mode — read (default), check, or action."),
      retryable: kit.bool("action/swarm_explore only: override actionRetry; set false for one-time submissions."),
      scopeDir: kit.str("Advanced: omit normally; only for oversized workspaces, pick a subfolder covering inputs and outputs."),
      briefTurns: kit.num(BRIEF_TURNS),
    }, ["goal"]),
    execute: async (_id: string, params: Record<string, unknown>, _sig: AbortSignal | undefined, _upd: unknown, ctx: any) => {
      const { cwd, settings, runtime } = buildRuntime(deps, ctx);
      try {
        const opt = parseDagRunOptions(params);
        if (settings.mode === "off") return textResult("后台模式已关闭，无法启动新任务。", { blocked: true });
        const template = opt.template ?? "implement";
        const steps = opt.customSteps
          ? normalizeCustomPlanSteps(opt.customSteps, opt.acceptance, opt.verify)
          : expandTemplateSteps({ ...opt, template, rigor: settings.rigor, canWrite: probeWorkspace(cwd, opt.scopeDir).canWrite });
        const scheduler = deps.getScheduler(cwd, ctx);
        const brief = deps.currentPrompts?.(cwd, params, scheduler.hydrate(cwd));
        const auto = opt.applyMode !== "confirm" && runtime.isProjectTrusted && ctx?.hasUI === true && steps.some(s => s.mode === "write");
        const autoApplySession = auto ? currentSession(deps) : undefined;
        const run = scheduler.startRun({
          ...opt, cwd, template: opt.customSteps ? undefined : template, steps, runtime, humanPrompts: brief?.humanPrompts,
          applyMode: autoApplySession ? "auto" : "confirm", autoApplySession,
        });
        brief?.consume(run.runId);
        return textResult(
          `已启动后台计划（共 ${run.steps.length} 步，隔离产出在后台完成前不会出现在主目录）。请立即简报并结束本轮等待自动唤醒，勿在本轮用 bash/read 检查产出或重复调用 dag_run。\n${formatCompactStatus(run)}`,
          { runId: run.runId, status: run.status, stepCount: run.steps.length },
        );
      } catch (err) { return textResult(`启动失败：${err instanceof Error ? err.message : String(err)}`); }
    },
  };
}
function checkReply(scope: ReplyScope | undefined, run: RunState, target: StepState | undefined, lastPromptAt?: number) {
  if (target?.decision && lastPromptAt !== undefined && target.decision.askedAt > lastPromptAt) return "请先向用户转述最新问题，等待下一轮答复。";
  if (!scope) return;
  if (scope.runId !== run.runId || (target ? !scope.questions.has(questionKey(target)) : scope.budget !== budgetKey(run))) {
    return "问题已变化，请核对当前仍需用户决定的事项。";
  }
}
function controlResult(ctx: any, settings: RailsSettings, run: RunState, heading: string, scope?: ReplyScope, blocked = false) {
  syncHostStatusUi(ctx, settings.mode, run);
  if (scope && (scope.budget || runProgress(run).waiting.some(step => scope.questions.has(questionKey(step))))) {
    heading += "若用户本轮还有明确答复，请逐项转交。未回答的继续等待。";
  } else heading += nextActionHint(run);
  return textResult(`${heading}\n${formatCompactStatus(run)}`, blocked ? { blocked: true } : undefined);
}
interface PlanControl {
  scheduler: DagScheduler; runtime: SchedulerRuntime; params: Record<string, unknown>; stepId?: string;
  scope?: ReplyScope; brief?: ReturnType<NonNullable<HostBindings["currentPrompts"]>>;
}
async function answerWaitingStep(
  { scheduler, runtime, params, scope }: PlanControl, curRun: RunState, waitTarget: StepState, ans: string, humanPrompts?: readonly string[],
): Promise<{ run: RunState; heading: string; blocked?: boolean } | { direct: ReturnType<typeof textResult> }> {
  const priorKey = questionKey(waitTarget), priorOpts = waitTarget.decision?.options;
  const isUnconfirmed = requiresExternalConfirmation(waitTarget);
  const wantRetry = params.allowActionRetry === true && needsRetryApproval(waitTarget);
  let verified: ReconciliationDecision | undefined;
  let allowActionRetry = wantRetry;
  if (isUnconfirmed) {
    const resolved = resolveOptionIndex(ans, priorOpts);
    const meaning = resolved?.meaning ?? ans;
    if (resolved?.outOfRange || isPauseOrQuestion(ans) || isPauseOrQuestion(meaning)) {
      return { direct: textResult("拍板回复已拦截：仍处于待核实状态，请核对本题与完整答复（暂缓或提问不能充当核实确认）。", { blocked: true }) };
    }
    if (cancelsRun(ans) || cancelsRun(meaning)) verified = "cancel_run";
    else {
      const hostRes = await verifyHostExternalReconciliation(runtime.hostCtx, curRun, waitTarget, ans, wantRetry, needsRetryApproval(waitTarget));
      if (hostRes.decision === "keep_paused") {
        return { direct: textResult(hostRes.reason ?? "仍处于待核实状态，请核实后再确认。", { blocked: true }) };
      }
      verified = hostRes.decision;
      allowActionRetry = verified === "retry";
    }
  } else {
    if (!interpretDecision(waitTarget, ans, allowActionRetry)) {
      return { direct: textResult("拍板回复已拦截：请核对本题选项编号与用户答复。", { blocked: true }) };
    }
    if (allowActionRetry) {
      const approval = await verifyHostActionRetryApproval(runtime.hostCtx, curRun, waitTarget, ans);
      if (!approval.approved) return { direct: textResult(approval.reason ?? "重新开放外部操作已取消。", { blocked: true }) };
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
  const { scheduler, runtime, params, stepId, scope, brief } = req, ctx = runtime.hostCtx;
  const ans = typeof params?.answer === "string" ? params.answer.trim() : "";
  if (!ans) return textResult("错误：action='answer' 必须提供用户的明确回复 answer。");
  const curRun = scheduler.getRun();
  if (!curRun) return textResult("当前项目没有任务计划。");
  const budget = curRun.budgetPaused && !stepId;
  if (deps.currentReply && !scope) {
    return textResult("拍板回复已拦截：尚未收到用户答复（请先用 ask 或在对话中向用户提问，收到用户回复后再调用 answer）。", { blocked: true });
  }
  const waitTarget = budget ? undefined : resolveWaitingDecisionStep(curRun, stepId ?? "");
  const blocked = checkReply(scope, curRun, waitTarget, deps.getTurnState?.().lastPromptAt);
  if (blocked) return textResult("拍板回复已拦截：" + blocked, { blocked: true });
  if (params.applyMode === "confirm") runtime.canAutoApply = undefined;
  const humanPrompts = brief?.humanPrompts;
  let result: { run: RunState; heading: string; blocked?: boolean };
  if (waitTarget) {
    const out = await answerWaitingStep(req, curRun, waitTarget, ans, humanPrompts);
    if ("direct" in out) return out.direct;
    result = out;
  } else {
    if (scope?.failedControl) {
      return textResult("拍板回复已拦截：本轮前序步骤控制操作未生效，请先核实步骤名称后再放开预算。", { blocked: true });
    }
    if (!interpretBudgetDecision(ans)) {
      return textResult("拍板回复已拦截：预算答复尚未明确（提问或暂缓不能充当预算决定），请先回应用户并保持暂停。", { blocked: true });
    }
    result = await resolveVerifiedBudgetAnswer({ ctx, scheduler, run: curRun, answer: ans, rawNewCap: params.newMaxCostUsd, runtime, humanPrompts });
    if (scope) scope.budget = undefined;
  }
  brief?.consume(result.run.runId);
  return controlResult(ctx, runtime.settings, result.run, result.heading, scope, result.blocked);
}
function controlStatus(run: RunState | null, stepId?: string) {
  if (!run) return textResult("当前项目没有任务计划。");
  const step = stepId && run.steps.find(s => s.id === stepId);
  if (stepId && !step) return textResult(`未找到步骤 "${stepId}"。请使用步骤 id，省略 stepId 可查看整份计划。`);
  return textResult([step ? formatStepDetail(run, step) : formatCompactStatus(run), nextActionHint(run)].filter(Boolean).join("\n"));
}

async function continuePlan(deps: ToolBindingDeps, { scheduler, runtime, params, stepId, scope, brief }: PlanControl) {
  let run: RunState, heading: string;
  if (params.action === "resume") {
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
    if (params.applyMode !== undefined && params.applyMode !== "confirm") return textResult("追加时只允许收紧为 confirm。");
    run = scheduler.extendRun(steps, runtime, params.applyMode, brief?.humanPrompts);
    heading = `已追加 ${steps.length} 个下游步骤。`;
  }
  brief?.consume(run.runId);
  return controlResult(runtime.hostCtx, runtime.settings, run, heading, scope);
}

function buildDagControlTool(
  deps: ToolBindingDeps, kit: ReturnType<typeof makeSchemaKit>, stepSchema: unknown,
) {
  return {
    name: "dag_control",
    label: "Control Background Plan",
    description: "Control the current session's dag_run (no runId arg): status, pause/resume, extend with new steps, answer a paused decision, or cancel.",
    parameters: kit.obj({
      action: kit.en(["status", "pause", "resume", "extend", "answer", "cancel"]),
      stepId: kit.str("Target for 'status', 'answer', 'pause', 'resume' or 'cancel'. Omit for a whole-plan operation or a budget decision."),
      answer: kit.str("User's decision for this step (natural reply or resolved option; verbatim human context is attached automatically). For multiple steps, pass explicit stepId."),
      briefTurns: kit.num(BRIEF_TURNS),
      allowActionRetry: kit.bool("Optional for action='answer': true ONLY when the user explicitly approves re-running tools on a read-only-locked action step."),
      newMaxCostUsd: kit.num("Optional new total USD budget cap (> current spentUsd) when approving a budget-paused run."),
      applyMode: kit.en(["confirm"], "For extend or answer. Set confirm if the user wants to preview first or changes scope. Cannot enable auto."),
      steps: kit.arr(stepSchema, "New downstream steps to append when action='extend'."),
    }, ["action"]),
    execute: async (_id: string, params: Record<string, unknown>, _sig: AbortSignal | undefined, _upd: unknown, ctx: any) => {
      const { cwd, settings, runtime } = buildRuntime(deps, ctx);
      const scheduler = deps.getScheduler(cwd, ctx);
      scheduler.hydrate(cwd);
      const action = params.action;
      const stepId = typeof params.stepId === "string" ? params.stepId.trim() : undefined;
      const scope = deps.currentReply?.();
      try {
        if (params.stepId !== undefined && !stepId) throw new Error("无效 stepId，未执行操作。");
        if (action === "status") return controlStatus(scheduler.getRun(), stepId);
        if (action === "pause" || action === "cancel") {
          const pending = deps.currentPrompts?.(cwd);
          const run = action === "pause" ? scheduler.pauseRun(stepId) : await scheduler.cancelRun(stepId);
          if (action === "pause" && scope) scope.paused.add(stepId);
          if (!isRunActive(run)) pending?.consume(run.runId);
          const verb = action === "pause" ? "暂停" : "取消";
          return controlResult(ctx, settings, run, `已${verb}${stepId ? `步骤 ${stepId}` : "当前计划"}。`, scope);
        }
        if (action !== "resume" && action !== "extend" && action !== "answer") return textResult(`未知 action "${action}"。`);
        const request = { scheduler, runtime, params, stepId, scope, brief: deps.currentPrompts?.(cwd, params) };
        if (action !== "answer") return await continuePlan(deps, request);
        if (scope?.answering) return textResult("请等待上一条答复处理完成后，再分别转交其余答复。", { blocked: true });
        if (scope) scope.answering = true;
        try { return await handleControlAnswer(deps, request); }
        finally { if (scope) scope.answering = false; }
      } catch (err) {
        if ((action === "pause" || action === "cancel") && scope) scope.failedControl = true;
        return textResult(`操作失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}
function buildProjectAuditTool(deps: ToolBindingDeps, kit: ReturnType<typeof makeSchemaKit>) {
  return {
    name: "project_audit", label: "Project Knowledge Audit",
    description: "Zero-LLM-cost read-only audit of AGENTS.md, SPEC.md & living-doc bloat, markdown links, root doc sprawl, .omp/skills, and .omp/agents hygiene.",
    parameters: kit.obj({}, []),
    execute: async (_id: string, _params: Record<string, unknown>, _sig: AbortSignal | undefined, _upd: unknown, ctx: any) => {
      const report = auditProjectKnowledge(deps.resolveRepoRoot(ctx?.cwd ?? process.cwd()));
      return textResult(formatKnowledgeAuditReport(report), {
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
