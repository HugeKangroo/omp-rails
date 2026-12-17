import { checkEvidence, deliveryGaps, formatDecision, runProgress, stepReviewStatus } from "../core/deliverable.ts";
import { interpretDecision } from "../core/decisions.ts";
import { cleanStringList } from "../core/dag-graph.ts";
import { auditProjectKnowledge, formatKnowledgeAuditReport } from "../core/knowledge-audit.ts";
import { expandTemplateSteps, normalizeCustomPlanSteps } from "../core/templates.ts";
import { TEMPLATE_NAMES, type RailsSettings, type RunState, type StepInput, type StepState } from "../core/types.ts";
import type { DagScheduler, SchedulerRuntime } from "../runner/dag-scheduler.ts";
import { isRunActive, resolveDisplayArtifactPaths, resolveWaitingDecisionStep } from "../runner/run-store.ts";
import { formatFileList, resolveVerifiedBudgetAnswer, verifyHostActionRetryApproval } from "./approval.ts";
import { budgetKey, formatCompactStatus, formatPrerequisites, needsRetryApproval, questionKey, syncHostStatusUi } from "./status-ui.ts";
import { createSubagentBridge } from "./subagent-bridge.ts";
import { buildDagApplyTool, textResult, type HostBindings } from "./tool-apply.ts";

export interface ReplyScope {
  runId: string; questions: Set<string>; original: string; clauses: string[];
  numbered: boolean; paused: Set<string | undefined>;
  budget?: string; answering?: boolean; restrictionFailed?: boolean;
}
export interface ToolBindingDeps extends HostBindings { pi: any; sessionNonce?: string; currentReply?: () => ReplyScope | undefined; }
const BRIEF_TURNS = "Omit for all available messages (up to 6). A positive integer N keeps at most the last N.";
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
    id: kit.str("Unique short step id (alphanumeric, '-', '_')."),
    title: kit.str("Short plain-language step title."),
    goal: kit.str("Clear concrete goal for this step."),
    mode: kit.en(
      ["read", "check", "action", "write"],
      "'read' for strictly read-only evidence gathering (no bash/eval/verify, supports need_decision). "
      + "'check' for isolated local verification, tests, builds, or recomputation on a clean snapshot (read-only + bash/eval/lsp/debug + verify; no file edits, no MCP/browser/external tools, not blocked by upstream unverified). "
      + "'action' for external OMP tools (browser, MCP, external commands) without local file edits (subject to receipt & unverified gates). "
      + "'write' for isolated local file edits (Git worktree in Git repos, OS-native CoW isolation in non-Git directories).",
    ),
    dependsOn: kit.arr(kit.str(), "Prerequisite step ids. Omit or share prerequisites to run independent steps in parallel; for mandatory order, verify prerequisite inputs/results on the producing step first."),
    join: kit.en(["all", "first_pass"], "Join rule when dependsOn has multiple steps (default 'all')."),
    agent: kit.str("Optional native agent name (bundled or .omp/agents/<name>.md)."),
    instructions: kit.str("Chosen method for this step. Keep mandatory inputs, order and fallback explicit. Leave open choices to the worker. Stored for this run, never include secrets."),
    useSkills: kit.arr(kit.str(), "Preload selected visible OMP skills for this step. Their instructions stay fixed on retry. Omit to let the worker explore."),
    requiredTools: kit.arr(kit.str(), "Required OMP tool names only. Executables such as bun belong in verify, not here."),
    model: kit.str("Optional model spec override (e.g. '@slow', '@smol')."),
    handoff: kit.obj({
      acceptance: kit.arr(kit.str(), "Requirements only for this handoff, e.g. a temporary draft. Write acceptance outside handoff also applies to the finished product."),
      verify: kit.arr(kit.str(), "Handoff only (check/action/write). At most five commands total per step."),
    }, []),
    acceptance: kit.arr(kit.str(), "Optional observable acceptance criteria and non-negotiable constraints."),
    verify: kit.arr(kit.str(), "Run after check/action/write. Write checks also apply to the merged result. Not allowed on read; use mode='check' for isolated local verification."),
    review: kit.bool("True requests blind review. False may skip fast or intermediate balanced review. Protected changes, balanced deliverables and all strict steps require review."),
    retryable: kit.bool("Retry policy for action/write only. Actions inherit actionRetry. Writes default to false. Set false for one-time submissions."),
  }, ["id", "title", "goal", "mode"]);
}
const currentSession = (deps: ToolBindingDeps) => `${deps.sessionNonce}:${deps.getTurnState?.().epoch ?? 0}`;
function buildRuntime(deps: ToolBindingDeps, ctx: any) {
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
    name: "dag_run", label: "Run Background Plan",
    description: "Plan & run isolated work with parallel waves, auto-merge, checks, zero-history blind review, and auto-apply + undo. Use one steps/dependsOn plan for >=2 files, parallel independent modules/research, isolated checks/tests, external ops, or protected docs.",
    parameters: kit.obj({
      goal: kit.str("Clear overall task goal."),
      briefTurns: kit.num(BRIEF_TURNS),
      template: option(TEMPLATE_NAMES, "Optional single-goal template: implement, action, investigate, refactor, or swarm_explore."),
      scopeDir: kit.str("Omit normally. For oversized workspaces only, select a folder containing both task inputs and outputs."),
      context: kit.str("Optional constraints, user preferences, or background context."),
      steps: kit.arr(stepSchema, "Custom DAG steps (overrides template). Steps without dependsOn (or sharing satisfied prerequisites) run in parallel in isolated workspaces and merge cleanly — prefer one decomposed plan over serial single-step calls."),
      acceptance: kit.arr(kit.str(), "Optional plan-level acceptance criteria & non-negotiable constraints."),
      verify: kit.arr(kit.str(), "Run from isolated cwd with relative paths. Commands only, no prose or expected output. Check/write/action only."),
      branches: kit.arr(kit.str(), "Optional 2–4 parallel branch goals for template='swarm_explore'."),
      branchMode: option(["read", "check", "action"], "For swarm_explore only. Default read. Choose check for isolated local commands/tests or action for external tools."),
      retryable: kit.bool("Override actionRetry for action/swarm_explore. Set false for one-time submissions."),
      applyMode: option(["auto", "confirm"], "For preview use confirm. Default auto requires trusted UI and verified ordinary files."),
    }, ["goal"]),
    execute: async (_id: string, params: Record<string, unknown>, _sig: AbortSignal | undefined, _upd: unknown, ctx: any) => {
      const { cwd, settings, runtime } = buildRuntime(deps, ctx);
      try {
        const opt = parseDagRunOptions(params);
        if (settings.mode === "off") return textResult("后台模式已关闭，无法启动新任务。", { blocked: true });
        const template = opt.template ?? "implement";
        const steps = opt.customSteps
          ? normalizeCustomPlanSteps(opt.customSteps, opt.acceptance, opt.verify)
          : expandTemplateSteps({ ...opt, template, rigor: settings.rigor });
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
          `已启动后台计划（共 ${run.steps.length} 步）。${nextActionHint(run)}\n${formatCompactStatus(run)}`,
          { runId: run.runId, status: run.status, stepCount: run.steps.length },
        );
      } catch (err) { return textResult(`启动失败：${err instanceof Error ? err.message : String(err)}`); }
    },
  };
}
function checkReply(scope: ReplyScope | undefined, run: RunState, target: StepState | undefined, answer: string, lastPromptAt?: number) {
  if (target?.decision && lastPromptAt !== undefined && target.decision.askedAt > lastPromptAt) return "请先向用户转述最新问题，等待下一轮答复。";
  if (!scope) return;
  if (scope.runId !== run.runId || (target ? !scope.questions.has(questionKey(target)) : scope.budget !== budgetKey(run))) {
    return "问题已变化，请核对当前仍需用户决定的事项。";
  }
  if (scope.numbered && answer !== scope.original &&
    (!target || scope.questions.size !== scope.clauses.length || scope.questions.values().next().value !== questionKey(target) || answer !== scope.clauses[0])) {
    return "数字列表请按本轮题序逐项转交。题数不符时请先澄清。";
  }
  if (answer !== scope.original && !scope.clauses.includes(answer)) return "请仅转交用户对本题的原话，不可改写或重复使用同一答复。";
  const options = target?.decision?.options;
  if (!scope.numbered && scope.clauses.some(part => part !== answer && options?.some(option => part.toLowerCase().includes(option.toLowerCase())))) {
    return "同一问题还有其他选项或限制，请先核对完整答复。";
  }
}
function controlResult(ctx: any, settings: RailsSettings, run: RunState, heading: string, scope?: ReplyScope, blocked = false) {
  syncHostStatusUi(ctx, settings.mode, run);
  if (scope?.clauses.length && (scope.budget || runProgress(run).waiting.some(step => scope.questions.has(questionKey(step))))) {
    heading += "若用户本轮还有明确答复，请逐项转交。未回答的继续等待。";
  } else heading += nextActionHint(run);
  return textResult(`${heading}\n${formatCompactStatus(run)}`, blocked ? { blocked: true } : undefined);
}
interface PlanControl {
  scheduler: DagScheduler; runtime: SchedulerRuntime; params: Record<string, unknown>; stepId?: string;
  scope?: ReplyScope; brief?: ReturnType<NonNullable<HostBindings["currentPrompts"]>>;
}
async function handleControlAnswer(deps: ToolBindingDeps, { scheduler, runtime, params, stepId, scope, brief }: PlanControl) {
  const ctx = runtime.hostCtx;
  const ans = typeof params?.answer === "string" ? params.answer.trim() : "";
  if (!ans) return textResult("错误：action='answer' 必须提供用户的明确回复 answer。");
  const curRun = scheduler.getRun();
  if (!curRun) return textResult("当前项目没有任务计划。");
  const budget = curRun.budgetPaused && !stepId;
  if (deps.currentReply && !scope) return textResult("拍板回复已拦截：需要主会话中新的用户答复。", { blocked: true });
  const waitTarget = budget ? undefined : resolveWaitingDecisionStep(curRun, stepId ?? "");
  const blocked = checkReply(scope, curRun, waitTarget, ans, deps.getTurnState?.().lastPromptAt);
  if (blocked) return textResult("拍板回复已拦截：" + blocked, { blocked: true });
  if (params.applyMode === "confirm") runtime.canAutoApply = undefined;
  const humanPrompts = brief?.humanPrompts;
  let result: { run: RunState; heading: string; blocked?: boolean };
  if (waitTarget) {
    const key = questionKey(waitTarget);
    if (waitTarget.supersededByFirstPass && params.allowActionRetry) return textResult("此操作只能核实结果，不可重做。", { blocked: true });
    const allowActionRetry = params.allowActionRetry === true && needsRetryApproval(waitTarget);
    if (scope && !waitTarget.decision?.kind && !interpretDecision(waitTarget, ans, allowActionRetry)) {
      return textResult("拍板回复已拦截：请核对本题与完整答复，尚未明确时保持等待。", { blocked: true });
    }
    const expectedRevision = allowActionRetry ? curRun.revision ?? 0 : undefined;
    if (allowActionRetry) {
      const approval = await verifyHostActionRetryApproval(ctx, curRun, waitTarget, ans);
      if (!approval.approved) return textResult(approval.reason ?? "重新开放外部操作已取消。", { blocked: true });
    }
    const run = await scheduler.answerDecision(waitTarget.id, ans, runtime, { expectedRunId: curRun.runId, expectedRevision, allowActionRetry, humanPrompts });
    scope?.questions.delete(key);
    const waiting = run.steps.some(s => s.id === waitTarget.id && s.decision);
    result = { run, heading: waiting ? "仍处于待核实状态，请澄清后再回答。" : "已将用户拍板传回。", blocked: waiting };
  } else {
    result = await resolveVerifiedBudgetAnswer({ ctx, scheduler, run: curRun, answer: ans, rawNewCap: params.newMaxCostUsd, runtime, humanPrompts });
    if (scope) scope.budget = undefined;
  }
  if (scope) {
    if (ans === scope.original) scope.clauses.length = 0;
    else scope.clauses.splice(scope.clauses.indexOf(ans), 1);
    scope.original = "";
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
    if (deps.currentReply && (!scope || scope.runId !== scheduler.getRun()?.runId)) {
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
    description: "Inspect status (or a single step's full summary), pause/resume from checkpoint, append new downstream steps (extend), answer a paused decision, or cancel.",
    parameters: kit.obj({
      action: kit.en(["status", "pause", "resume", "extend", "answer", "cancel"]),
      stepId: kit.str("Target for 'status', 'answer', 'pause', 'resume' or 'cancel'. Omit for a whole-plan operation or a budget decision."),
      answer: kit.str("Quote the latest user reply or one complete clause verbatim. For multiple answers, use separate clauses and explicit stepId in sequence. Pause conflicting steps first."),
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
          if (action === "pause") scope?.paused.add(stepId);
          if (!isRunActive(run)) pending?.consume(run.runId);
          const verb = action === "pause" ? "暂停" : "取消";
          return controlResult(ctx, settings, run, `已${verb}${stepId ? `步骤 ${stepId}` : "当前计划"}。`, scope);
        }
        if (scope?.restrictionFailed) return textResult("本轮限制未落实，请先核对涉及的步骤，待用户确认后再继续。", { blocked: true });
        if (action !== "resume" && action !== "extend" && action !== "answer") return textResult(`未知 action "${action}"。`);
        const request = { scheduler, runtime, params, stepId, scope, brief: deps.currentPrompts?.(cwd, params) };
        if (action !== "answer") return await continuePlan(deps, request);
        if (scope?.answering) return textResult("请等待上一条答复处理完成后，再分别转交其余答复。", { blocked: true });
        if (scope) scope.answering = true;
        try { return await handleControlAnswer(deps, request); }
        finally { if (scope) scope.answering = false; }
      } catch (err) {
        if (scope && (action === "pause" || action === "cancel")) scope.restrictionFailed = true;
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
  const deps = { ...bindings, sessionNonce: crypto.randomUUID() };
  const kit = makeSchemaKit(deps.pi?.typebox), stepSchema = buildStepSchema(kit);
  deps.pi.registerTool(buildDagRunTool(deps, kit, stepSchema));
  deps.pi.registerTool(buildDagControlTool(deps, kit, stepSchema));
  deps.pi.registerTool(buildDagApplyTool({ ...deps, formatCompactStatus }, kit));
  deps.pi.registerTool(buildProjectAuditTool(deps, kit));
}
