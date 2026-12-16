import { formatDecision, runProgress } from "../core/deliverable.ts";
import { interpretDecision } from "../core/decisions.ts";
import { cleanStringList, stepCommands } from "../core/dag-graph.ts";
import { auditProjectKnowledge, formatKnowledgeAuditReport } from "../core/knowledge-audit.ts";
import { expandTemplateSteps, normalizeCustomPlanSteps } from "../core/templates.ts";
import { TEMPLATE_NAMES, type RailsSettings, type RunState, type StepInput, type StepState } from "../core/types.ts";
import type { DagScheduler, SchedulerRuntime } from "../runner/dag-scheduler.ts";
import { externalIssue, formatBudgetPauseQuestion, isRunActive, requiresReconciliation, resolveDisplayArtifactPaths, resolveWaitingDecisionStep } from "../runner/run-store.ts";
import { probeWorkspace } from "../runner/workspace-driver.ts";
import { formatFileList, resolveVerifiedBudgetAnswer, verifyHostActionRetryApproval } from "./approval.ts";
import { budgetKey, questionKey, syncHostStatusUi } from "./status-ui.ts";
import { createSubagentBridge } from "./subagent-bridge.ts";
import { buildDagApplyTool, type HostBindings } from "./tool-apply.ts";

export interface ReplyScope {
  runId: string; questions: Set<string>; original: string; clauses: string[];
  numbered: boolean; paused: Set<string | undefined>;
  budget?: string; answering?: boolean; restrictionFailed?: boolean;
}
export interface ToolBindingDeps extends HostBindings { pi: any; sessionNonce?: string; currentReply?: () => ReplyScope | undefined; }
const BRIEF_TURNS = "Optional. Omit to include all pending user messages (up to 6). Set a positive integer N to keep only the last N when earlier messages are unrelated.";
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
      ["read", "action", "write"],
      "'read' for static read-only analysis (no bash/eval; supports need_decision); "
      + "'action' for full OMP native tools (browser/eval, MCP, LSP, bash, skills) without local file edits (non-Git ok & need_decision); "
      + "'write' for isolated local file edits (Git worktree in Git repos, OS-native CoW isolation in non-Git directories).",
    ),
    dependsOn: kit.arr(kit.str(), "Prerequisite step ids. For mandatory order, split the work and verify prerequisite inputs and results on the producing step before dependent work runs."),
    join: kit.en(["all", "first_pass"], "Join rule when dependsOn has multiple steps (default 'all')."),
    agent: kit.str("Optional native agent name (bundled or .omp/agents/<name>.md)."),
    instructions: kit.str("Chosen method for this step. Keep mandatory inputs, order and fallback explicit. Leave open choices to the worker. Stored for this run, never include secrets."),
    useSkills: kit.arr(kit.str(), "Preload selected visible OMP skills for this step. Their instructions stay fixed on retry. Omit to let the worker explore."),
    requiredTools: kit.arr(kit.str(), "Tool names essential to this step. Missing tools stop this step before work. Omit replaceable tools."),
    model: kit.str("Optional model spec override (e.g. '@slow', '@smol')."),
    handoff: kit.obj({
      acceptance: kit.arr(kit.str(), "Requirements only for this handoff, e.g. a temporary draft. Write acceptance outside handoff also applies to the finished product."),
      verify: kit.arr(kit.str(), "Temporary checks at this step only. No shell on read steps. At most five commands total per step."),
    }, []),
    acceptance: kit.arr(kit.str(), "Optional observable acceptance criteria and non-negotiable constraints."),
    verify: kit.arr(kit.str(), "Checks after write/action. Write checks also run on the final merged result. Not allowed on read steps."),
    review: kit.bool("Optional: true forces zero-history blind review; false skips automatic review in fast/balanced except on protected governance files; strict always reviews."),
    retryable: kit.bool("Actions inherit actionRetry. Writes default to false. Set false for one-time submissions."),
  }, ["id", "title", "goal", "mode"]);
}
const textResult = (text: string, details?: Record<string, unknown>) => ({ content: [{ type: "text", text }], ...(details ? { details } : {}) });
const currentSession = (deps: ToolBindingDeps) => `${deps.sessionNonce}:${deps.getTurnState?.().epoch ?? 0}`;
function buildRuntime(deps: ToolBindingDeps, ctx: any, settings: RailsSettings, isTrusted: boolean): SchedulerRuntime {
  const cwd = ctx?.cwd ?? process.cwd();
  return {
    pi: deps.pi, hostCtx: ctx, isProjectTrusted: isTrusted, settings, launcher: createSubagentBridge(ctx),
    canAutoApply: run => run.autoApplySession === currentSession(deps) && ctx?.hasUI === true
      && ctx.cwd === run.launchCwd && deps.resolveTrust(ctx, ctx.cwd),
    onStateChange: (run) => {
      if (run.status === "ready_to_apply" && run.applyMode === "auto" && !run.autoApplyHoldReason) return;
      syncHostStatusUi(ctx, deps.loadSettings(ctx, cwd, deps.resolveTrust(ctx, cwd)).mode, run, { liveTransition: true });
    },
  };
}
function parseEnumParam<T extends string>(raw: unknown, allowed: readonly T[], label: string): T | undefined {
  if (raw == null || (typeof raw === "string" && !raw.trim())) return;
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : null;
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
function formatCompactStep(s: StepState): string {
  const bits = [`${s.id} (${s.title}): ${s.status}`];
  if (s.changedFiles.length > 0) bits.push(`files=[${formatFileList(s.changedFiles, 6)}]`);
  if (s.verifyRuns.length > 0) bits.push(`verify=${s.verifyRuns.map((v) => `${v.id}:${v.exitCode}`).join(",")}`);
  else if (s.status === "passed" && stepCommands(s)?.length) bits.push("verify=no_receipts");
  if (s.reviewResult) bits.push(`review=${s.reviewResult.passed ? "PASS" : "FAIL"}${s.reviewResult.unverified?.length ? `(+${s.reviewResult.unverified.length} unverified)` : ""}`);
  else if (s.status === "passed" && s.mode === "write") bits.push(s.review === false ? "review=skipped" : "review=not_run");
  if (s.artifacts?.visual?.length) bits.push(`visual=[${formatFileList(s.artifacts.visual, 4)}]`);
  if (s.artifacts?.media3d?.length) bits.push(`media3d=[${formatFileList(s.artifacts.media3d, 4)}]`);
  if (s.decision) {
    const retryNote = needsRetryApproval(s) ? " (re-run needs user approval + allowActionRetry=true)" : "";
    bits.push(`question="${formatDecision(s)}"${retryNote}`);
  }
  if (s.conflictFiles?.length) bits.push(`conflicts=[${s.conflictFiles.join(", ")}]`);
  if (s.error) bits.push(`error="${s.error.slice(0, 240)}"`);
  if (s.reportPath) bits.push(`report="${s.reportPath}"${s.reportToc?.length ? ` toc=${s.reportToc.length}` : ""}`);
  if (s.summary && !s.decision && !s.error) bits.push(`summary="${s.summary.slice(0, 240)}"`);
  return `- ${bits.join(" | ")}`;
}
function formatCompactStatus(run: RunState): string {
  const { progress } = runProgress(run);
  const lines = [`runId=${run.runId} status=${run.status} progress=${progress} spentUsd=${run.spentUsd.toFixed(4)}`, ...run.steps.map(formatCompactStep)];
  if (run.integratedVerifyRuns?.length) lines.push("integratedVerify=" + run.integratedVerifyRuns.map((v) => v.id + ":" + v.exitCode).join(","));
  if (run.integratedReview) {
    const unv = run.integratedReview.unverified?.length ? `(+${run.integratedReview.unverified.length} unverified)` : "";
    lines.push(`integratedReview=${run.integratedReview.passed ? "PASS" : "FAIL"}${unv}`);
  }
  if (run.undone) lines.push("undone=true 已撤回");
  if (run.autoApplied) lines.push(`autoApplied=true appliedFiles=[${formatFileList(run.appliedFiles ?? [], 10)}]`);
  if (run.autoApplyHoldReason) lines.push(`autoApplyHoldReason="${run.autoApplyHoldReason}"`);
  if (run.budgetPaused) lines.push(`budgetPaused: ${formatBudgetPauseQuestion(run)} [选项: 继续执行 / 停止并保留已完成结果]`);
  if (run.error) lines.push(`runError: ${run.error}`);
  return lines.join("\n");
}
function formatStepDetail(run: RunState, step: StepState): string {
  const lines = [`runId=${run.runId} step=${step.id} (${step.title}) mode=${step.mode} status=${step.status} attempt=${step.attempt}`];
  if (step.method?.source) lines.push(`agent: ${step.method.source}`);
  if (step.method?.skills.length) lines.push(`preloaded: ${step.method.skills.map(s => s.name).join(", ")}`);
  if (step.acceptance?.length) lines.push(`acceptance:\n- ${step.acceptance.join("\n- ")}`);
  if (step.handoff?.acceptance?.length) lines.push(`handoff only:\n- ${step.handoff.acceptance.join("\n- ")}`);
  if (step.changedFiles.length > 0) lines.push(`changedFiles (${step.changedFiles.length}): ${formatFileList(step.changedFiles, 25)}`);
  if (step.verifyRuns.length > 0) {
    lines.push("verifyRuns:");
    for (const v of step.verifyRuns) {
      lines.push(`- ${v.id} (exit=${v.exitCode}): ${v.command}`);
      if (v.outputTail) lines.push(`  output: ${v.outputTail.slice(0, 400)}`);
    }
  }
  if (step.reviewResult) {
    lines.push(`review: ${step.reviewResult.passed ? "PASS" : "FAIL"} — ${step.reviewResult.verdict}`);
    if (step.reviewResult.issues.length > 0) lines.push(`reviewIssues: ${step.reviewResult.issues.join("; ")}`);
    if (step.reviewResult.unverified?.length) lines.push(`reviewUnverified: ${step.reviewResult.unverified.join("; ")}`);
  }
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
    branchMode: parseEnumParam(params.branchMode, ["read", "action"], " branchMode"),
    applyMode: parseEnumParam(params.applyMode, ["auto", "confirm"], " applyMode"),
    acceptance: cleanStringList(params?.acceptance), verify: cleanStringList(params?.verify), branches: cleanStringList(params?.branches),
    context: typeof params?.context === "string" ? params.context : undefined, retryable: typeof params?.retryable === "boolean" ? params.retryable : undefined,
  };
}
function buildDagRunTool(
  deps: ToolBindingDeps, kit: ReturnType<typeof makeSchemaKit>, stepSchema: unknown,
) {
  return {
    name: "dag_run", label: "Run Background Plan",
    description: "Start an isolated background plan (Agent Hub) with verification & blind review for research, external/browser/MCP ops, multi-file edits, or protected docs.",
    parameters: kit.obj({
      goal: kit.str("Clear overall task goal."),
      briefTurns: kit.num(BRIEF_TURNS),
      template: kit.en(TEMPLATE_NAMES, "Optional template: implement, action, investigate, refactor, or swarm_explore."),
      scopeDir: kit.str("Optional relative subdirectory to narrow isolation scope in huge asset/media folders."),
      context: kit.str("Optional constraints, user preferences, or background context."),
      steps: kit.arr(stepSchema, "Optional custom DAG steps (overrides template when provided)."),
      acceptance: kit.arr(kit.str(), "Optional plan-level acceptance criteria & non-negotiable constraints."),
      verify: kit.arr(kit.str(), "Optional plan-level shell checks (single write/action or integrated merge; forbidden on pure read)."),
      branches: kit.arr(kit.str(), "Optional 2–4 parallel branch goals for template='swarm_explore'."),
      branchMode: kit.en(["read", "action"], "Optional branch mode for swarm_explore ('read' default; 'action' for external/command parallel work)."),
      retryable: kit.bool("Override actionRetry for action/swarm_explore. Set false for one-time submissions."),
      applyMode: kit.en(["auto", "confirm"], "Use confirm when the user wants a preview. Default auto requires a trusted UI and verified, reversible ordinary files."),
    }, ["goal"]),
    execute: async (_id: string, params: Record<string, unknown>, _sig: AbortSignal | undefined, _upd: unknown, ctx: any) => {
      const cwd = ctx?.cwd ?? process.cwd(), isTrusted = deps.resolveTrust(ctx, cwd), settings = deps.loadSettings(ctx, cwd, isTrusted);
      try {
        const opt = parseDagRunOptions(params);
        if (settings.mode === "off") return textResult("后台模式已关闭，无法启动新任务。", { blocked: true });
        const template = opt.template ?? (probeWorkspace(cwd, opt.scopeDir).canWrite ? "implement" : "action");
        const steps = opt.customSteps
          ? normalizeCustomPlanSteps(opt.customSteps, opt.acceptance, opt.verify)
          : expandTemplateSteps({ ...opt, template, rigor: settings.rigor });
        const runtime = buildRuntime(deps, ctx, settings, isTrusted);
        const brief = deps.currentPrompts?.(cwd, params);
        const auto = opt.applyMode !== "confirm" && isTrusted && ctx?.hasUI === true && steps.some(s => s.mode === "write");
        const autoApplySession = auto ? currentSession(deps) : undefined;
        const run = deps.getScheduler(cwd).startRun({
          ...opt, cwd, template: opt.customSteps ? undefined : template, steps, runtime, humanPrompts: brief?.humanPrompts,
          applyMode: autoApplySession ? "auto" : "confirm", autoApplySession,
        });
        brief?.consume();
        const asyncHint = run.status === "running" || run.status === "verifying" ? "\n请用 1–2 句人话告知用户已开始推进并立即结束本轮，等待自动唤醒，切勿轮询状态。" : "";
        return textResult(
          `已启动后台计划 ${run.runId}（共 ${run.steps.length} 步，状态：${run.status}）。${asyncHint}\n${formatCompactStatus(run)}`,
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
function needsRetryApproval(step: StepState): boolean {
  return !step.supersededByFirstPass && (step.decision?.kind === "unconfirmed_action" || requiresReconciliation(step) || externalIssue(step) === "retry");
}
function controlResult(ctx: any, settings: RailsSettings, run: RunState, heading: string, scope?: ReplyScope, blocked = false) {
  syncHostStatusUi(ctx, settings.mode, run);
  if (scope?.clauses.length && (scope.budget || runProgress(run).waiting.some(step => scope.questions.has(questionKey(step))))) {
    heading += "若用户本轮还有明确答复，请逐项转交。未回答的继续等待。";
  } else if (run.status === "running" || run.status === "verifying") heading += "请结束本轮等待自动唤醒，切勿轮询。";
  return textResult(`${heading}\n${formatCompactStatus(run)}`, blocked ? { blocked: true } : undefined);
}
async function handleControlAnswer(
  deps: ToolBindingDeps, ctx: any, settings: RailsSettings, isTrusted: boolean,
  scheduler: DagScheduler, stepId: string | undefined, params: Record<string, unknown>,
) {
  const ans = typeof params?.answer === "string" ? params.answer.trim() : "";
  if (!ans) return textResult("错误：action='answer' 必须提供用户的明确回复 answer。");
  const curRun = scheduler.getRun();
  if (!curRun) return textResult("当前项目没有任务计划。");
  const brief = deps.currentPrompts?.(ctx?.cwd ?? process.cwd(), params);
  const budget = curRun.budgetPaused && !stepId;
  const scope = deps.currentReply?.();
  if (deps.currentReply && !scope) return textResult("拍板回复已拦截：需要主会话中新的用户答复。", { blocked: true });
  const waitTarget = budget ? undefined : resolveWaitingDecisionStep(curRun, stepId ?? "");
  const blocked = checkReply(scope, curRun, waitTarget, ans, deps.getTurnState?.().lastPromptAt);
  if (blocked) return textResult("拍板回复已拦截：" + blocked, { blocked: true });
  const runtime = buildRuntime(deps, ctx, settings, isTrusted);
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
  brief?.consume();
  return controlResult(ctx, settings, result.run, result.heading, scope, result.blocked);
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
      const cwd = ctx?.cwd ?? process.cwd(), isTrusted = deps.resolveTrust(ctx, cwd), settings = deps.loadSettings(ctx, cwd, isTrusted);
      const scheduler = deps.getScheduler(cwd); scheduler.hydrate(cwd);
      const action = typeof params?.action === "string" ? params.action : "";
      const stepId = typeof params?.stepId === "string" && params.stepId.trim() ? params.stepId.trim() : undefined;
      const scope = deps.currentReply?.();
      try {
        if (params.stepId !== undefined && !stepId) throw new Error("无效 stepId，未执行操作。");
        if (action === "status") {
          const run = scheduler.getRun();
          if (!run) return textResult("当前项目没有任务计划。");
          const waitHint = run.status === "running" ? "\n（后台仍在运行，请结束本轮等待自动唤醒，切勿反复轮询。）" : "";
          if (stepId) { const t = run.steps.find((s) => s.id === stepId); return textResult(t ? `${formatStepDetail(run, t)}${waitHint}` : `未找到步骤 "${stepId}"。`); }
          return textResult(`${formatCompactStatus(run)}${waitHint}`);
        }
        if (action === "pause" || action === "cancel") {
          const pending = deps.currentPrompts?.(cwd);
          const run = action === "pause" ? scheduler.pauseRun(stepId) : await scheduler.cancelRun(stepId);
          if (action === "pause") scope?.paused.add(stepId);
          if (!isRunActive(run)) pending?.consume();
          const verb = action === "pause" ? "暂停" : "取消";
          return controlResult(ctx, settings, run, `已${verb}${stepId ? `步骤 ${stepId}` : "当前计划"}。`, scope);
        }
        if (scope?.restrictionFailed) return textResult("本轮限制未落实，请先核对涉及的步骤，待用户确认后再继续。", { blocked: true });
        if (action === "resume" || action === "extend") {
          const brief = deps.currentPrompts?.(cwd, params);
          const runtime = buildRuntime(deps, ctx, settings, isTrusted);
          if (action === "resume") {
            if (deps.currentReply && (!scope || scope.runId !== scheduler.getRun()?.runId)) return textResult("恢复已拦截：需要用户明确要求继续当前任务。", { blocked: true });
            if (scope?.paused.size && (!stepId || scope.paused.has(undefined) || scope.paused.has(stepId))) {
              return textResult("恢复已拦截：本轮已要求暂停。其余工作请指定 stepId 单独恢复。", { blocked: true });
            }
            const run = await scheduler.resumeRun(runtime, true, stepId, brief?.humanPrompts);
            brief?.consume();
            return controlResult(ctx, settings, run, "已从保留现场恢复。", scope);
          }
          const steps = parseStepsParam(params.steps);
          if (params.applyMode !== undefined && params.applyMode !== "confirm") return textResult("追加时只允许收紧为 confirm。");
          const run = scheduler.extendRun(steps, runtime, params.applyMode, brief?.humanPrompts);
          brief?.consume();
          return controlResult(ctx, settings, run, `已追加 ${steps.length} 个下游步骤。`, scope);
        }
        if (action === "answer") {
          if (scope?.answering) return textResult("请等待上一条答复处理完成后，再分别转交其余答复。", { blocked: true });
          if (scope) scope.answering = true;
          try { return await handleControlAnswer(deps, ctx, settings, isTrusted, scheduler, stepId, params); }
          finally { if (scope) scope.answering = false; }
        }
        return textResult(`未知 action "${action}"。`);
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
