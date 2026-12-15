import { cleanStringList } from "../core/dag-graph.ts";
import { auditProjectKnowledge, formatKnowledgeAuditReport } from "../core/knowledge-audit.ts";
import { expandTemplateSteps, normalizeCustomPlanSteps } from "../core/templates.ts";
import { TEMPLATE_NAMES, type RailsSettings, type RunState, type StepInput, type StepState, type TemplateName } from "../core/types.ts";
import type { DagScheduler, SchedulerRuntime } from "../runner/dag-scheduler.ts";
import { externalIssue, formatBudgetPauseQuestion, requiresReconciliation, resolveDisplayArtifactPaths } from "../runner/run-store.ts";
import { probeWorkspace } from "../runner/workspace-driver.ts";
import { formatFileList, resolveVerifiedBudgetAnswer, verifyHostActionRetryApproval } from "./approval.ts";
import { syncHostStatusUi } from "./status-ui.ts";
import { createSubagentBridge } from "./subagent-bridge.ts";
import { buildDagApplyTool, type HostBindings } from "./tool-apply.ts";

export interface ToolBindingDeps extends HostBindings { pi: any; sessionNonce?: string; }
const BRIEF_TURNS = "Optional. Omit to include all pending user messages (up to 6). Set a positive integer N to keep only the last N when earlier messages are unrelated.";
interface DecisionSeenRecord { epoch: number; turn: number; askedAt: number; }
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
    dependsOn: kit.arr(kit.str(), "Upstream step ids that must finish first."),
    join: kit.en(["all", "first_pass"], "Join rule when dependsOn has multiple steps (default 'all')."),
    agent: kit.str("Optional native agent name (bundled or .omp/agents/<name>.md)."),
    instructions: kit.str("Optional ad-hoc specialist stance for this step (persisted in active-run.json for this run only; do not include secrets)."),
    model: kit.str("Optional model spec override (e.g. '@slow', '@smol')."),
    acceptance: kit.arr(kit.str(), "Optional observable acceptance criteria and non-negotiable constraints."),
    verify: kit.arr(kit.str(), "Checks after write/action. Write checks also run on the final merged result. Not allowed on read steps."),
    review: kit.bool("Optional: true forces zero-history blind review; false skips automatic review in fast/balanced except on protected governance files; strict always reviews."),
    retryable: kit.bool("Actions inherit actionRetry. Writes default to false. Set false for one-time submissions."),
  }, ["id", "title", "goal", "mode"]);
}
const textResult = (text: string, details?: Record<string, unknown>) => ({ content: [{ type: "text", text }], ...(details ? { details } : {}) });
function recordWaitingDecisions(decisionTurns: Map<string, DecisionSeenRecord>, turnState: { epoch: number; turn: number } | undefined, run: RunState | null): void {
  if (!turnState || !run) return;
  for (const s of run.steps) {
    if (s.status !== "waiting_decision" || !s.decision) continue;
    const key = `${run.runId}:${s.id}`, prev = decisionTurns.get(key);
    if (!prev || prev.epoch !== turnState.epoch || prev.askedAt !== s.decision.askedAt) decisionTurns.set(key, { epoch: turnState.epoch, turn: turnState.turn, askedAt: s.decision.askedAt });
  }
}
const currentSession = (deps: ToolBindingDeps) => `${deps.sessionNonce}:${deps.getTurnState?.().epoch ?? 0}`;
function buildRuntime(deps: ToolBindingDeps, ctx: any, settings: RailsSettings, isTrusted: boolean, decisionTurns: Map<string, DecisionSeenRecord>): SchedulerRuntime {
  const cwd = ctx?.cwd ?? process.cwd();
  return {
    pi: deps.pi, hostCtx: ctx, isProjectTrusted: isTrusted, settings, launcher: createSubagentBridge(ctx),
    canAutoApply: run => run.autoApplySession === currentSession(deps) && ctx?.hasUI === true
      && ctx.cwd === run.launchCwd && deps.resolveTrust(ctx, ctx.cwd),
    onStateChange: (run) => {
      if (run.status === "ready_to_apply" && run.applyMode === "auto" && !run.autoApplyHoldReason) return;
      recordWaitingDecisions(decisionTurns, deps.getTurnState?.(), run);
      syncHostStatusUi(ctx, deps.loadSettings(ctx, cwd, deps.resolveTrust(ctx, cwd)).mode, run, { liveTransition: true });
    },
  };
}
function parseEnumParam<T extends string>(
  raw: unknown, allowed: readonly T[], label: string,
): { ok: true; value?: T } | { ok: false; error: string } {
  if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) return { ok: true };
  if (typeof raw !== "string") return { ok: false, error: `未知${label}参数，可选值：${allowed.join(", ")}。` };
  const trimmed = raw.trim().toLowerCase();
  return (allowed as readonly string[]).includes(trimmed)
    ? { ok: true, value: trimmed as T }
    : { ok: false, error: `未知${label} "${raw}"，可选值：${allowed.join(", ")}。` };
}
function parseStepsParam(raw: unknown): { provided: boolean; steps?: StepInput[]; error?: string } {
  if (raw === undefined || raw === null) return { provided: false };
  if (!Array.isArray(raw)) return { provided: true, error: "参数 steps 必须是步骤数组。" };
  if (raw.length === 0) return { provided: true, error: "参数 steps 不能为空数组，请至少提供 1 个步骤。" };
  const invalidIdx = raw.findIndex((item) => !item || typeof item !== "object" || Array.isArray(item));
  if (invalidIdx >= 0) return { provided: true, error: `参数 steps[${invalidIdx}] 必须是步骤对象。` };
  return { provided: true, steps: raw as StepInput[] };
}
function formatCompactStep(s: StepState): string {
  const bits = [`${s.id} (${s.title}): ${s.status}`];
  if (s.changedFiles.length > 0) bits.push(`files=[${formatFileList(s.changedFiles, 6)}]`);
  if (s.verifyRuns.length > 0) bits.push(`verify=${s.verifyRuns.map((v) => `${v.id}:${v.exitCode}`).join(",")}`);
  else if (s.status === "passed" && s.verify?.length) bits.push("verify=no_receipts");
  if (s.reviewResult) bits.push(`review=${s.reviewResult.passed ? "PASS" : "FAIL"}${s.reviewResult.unverified?.length ? `(+${s.reviewResult.unverified.length} unverified)` : ""}`);
  else if (s.status === "passed" && s.mode === "write") bits.push(s.review === false ? "review=skipped" : "review=not_run");
  if (s.artifacts?.visual?.length) bits.push(`visual=[${formatFileList(s.artifacts.visual, 4)}]`);
  if (s.artifacts?.media3d?.length) bits.push(`media3d=[${formatFileList(s.artifacts.media3d, 4)}]`);
  if (s.decision) {
    const retryNote = needsRetryApproval(s) ? " (re-run needs user approval + allowActionRetry=true)" : "";
    bits.push(`question="${s.decision.question}"${s.decision.options?.length ? ` options=[${s.decision.options.join(" | ")}]` : ""}${retryNote}`);
  }
  if (s.conflictFiles?.length) bits.push(`conflicts=[${s.conflictFiles.join(", ")}]`);
  if (s.error) bits.push(`error="${s.error.slice(0, 240)}"`);
  if (s.reportPath) bits.push(`report="${s.reportPath}"${s.reportToc?.length ? ` toc=${s.reportToc.length}` : ""}`);
  if (s.summary && !s.decision && !s.error) bits.push(`summary="${s.summary.slice(0, 240)}"`);
  return `- ${bits.join(" | ")}`;
}
function formatCompactStatus(run: RunState): string {
  const done = run.steps.filter((s) => s.status === "passed").length;
  const lines = [`runId=${run.runId} status=${run.status} progress=${done}/${run.steps.length} spentUsd=${run.spentUsd.toFixed(4)}`, ...run.steps.map(formatCompactStep)];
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
  if (step.acceptance?.length) lines.push(`acceptance:\n- ${step.acceptance.join("\n- ")}`);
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
  if (step.decision) lines.push(`decision: ${step.decision.question}${step.decision.options?.length ? ` | options=[${step.decision.options.join(" | ")}]` : ""}`);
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
  if (!goal) return { error: "请提供清晰的 goal。" };
  const parsedSteps = parseStepsParam(params?.steps);
  if (parsedSteps.error) return { error: parsedSteps.error };
  const tmpl = parseEnumParam(params?.template, TEMPLATE_NAMES, "模板");
  if (!tmpl.ok) return { error: tmpl.error };
  const bMode = parseEnumParam(params?.branchMode, ["read", "action"] as const, " branchMode");
  if (!bMode.ok) return { error: bMode.error };
  const aMode = parseEnumParam(params?.applyMode, ["auto", "confirm"] as const, " applyMode");
  if (!aMode.ok) return { error: aMode.error };
  const scopeDir = typeof params?.scopeDir === "string" && params.scopeDir.trim() ? params.scopeDir.trim() : undefined;
  return {
    goal, customSteps: parsedSteps.steps, templateOpt: tmpl.value, branchMode: bMode.value, applyModeOpt: aMode.value, scopeDir,
    acceptance: cleanStringList(params?.acceptance), verify: cleanStringList(params?.verify), branches: cleanStringList(params?.branches),
    context: typeof params?.context === "string" ? params.context : undefined, retryable: typeof params?.retryable === "boolean" ? params.retryable : undefined,
  };
}
function buildDagRunTool(
  deps: ToolBindingDeps, kit: ReturnType<typeof makeSchemaKit>, stepSchema: unknown, decisionTurns: Map<string, DecisionSeenRecord>,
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
      const opt = parseDagRunOptions(params);
      if ("error" in opt) return textResult(`错误：${opt.error}`);
      const defaultTemplate: TemplateName = probeWorkspace(cwd, opt.scopeDir).canWrite ? "implement" : "action";
      const template = opt.customSteps ? undefined : (opt.templateOpt ?? defaultTemplate);
      try {
        const steps = opt.customSteps
          ? normalizeCustomPlanSteps(opt.customSteps, opt.acceptance, opt.verify)
          : expandTemplateSteps({
              template: template!, goal: opt.goal, context: opt.context, rigor: settings.rigor,
              acceptance: opt.acceptance, verify: opt.verify, branches: opt.branches, branchMode: opt.branchMode, retryable: opt.retryable,
            });
        const runtime = buildRuntime(deps, ctx, settings, isTrusted, decisionTurns);
        const brief = deps.currentPrompts?.(cwd, params);
        const auto = opt.applyModeOpt !== "confirm" && isTrusted && ctx?.hasUI === true && steps.some(s => s.mode === "write");
        const autoApplySession = auto ? currentSession(deps) : undefined;
        const run = deps.getScheduler(cwd).startRun({
          cwd, launchCwd: cwd, scopeDir: opt.scopeDir, goal: opt.goal, context: opt.context, acceptance: opt.acceptance,
          verify: opt.verify, template, applyMode: autoApplySession ? "auto" : "confirm", autoApplySession, humanPrompts: brief?.humanPrompts, steps, runtime,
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
function checkDecisionTurnBarrier(
  curRun: RunState | null, waitTarget: StepState | undefined,
  turnState: { epoch: number; turn: number; lastPromptAt?: number } | undefined, decisionTurns: Map<string, DecisionSeenRecord>,
): string | null {
  if (!curRun || !waitTarget?.decision || !turnState) return null;
  const rec = decisionTurns.get(`${curRun.runId}:${waitTarget.id}`);
  const sameTurn = Boolean(rec && rec.epoch === turnState.epoch && rec.askedAt === waitTarget.decision.askedAt && turnState.turn <= rec.turn);
  const beforeHuman = typeof turnState.lastPromptAt === "number" && turnState.lastPromptAt > 0 && waitTarget.decision.askedAt > turnState.lastPromptAt;
  if (!sameTurn && !beforeHuman) return null;
  return `拍板回复已拦截：步骤 "${waitTarget.id}" 的问题尚未经用户确认，严禁在后台唤醒同一轮替用户擅自拍板。`
    + `请先用人话向用户转述问题（${waitTarget.decision.question}）并立即结束本轮，待用户下一轮明确回复后再调用 answer。`;
}
function needsRetryApproval(step: StepState): boolean {
  return step.decision?.kind === "unconfirmed_action" || requiresReconciliation(step) || externalIssue(step) === "retry";
}
async function resolveActionRetryAnswerOpts(
  ctx: any, curRun: RunState | null, waitTarget: StepState | undefined, ans: string, allowRetry: boolean,
): Promise<{ opts?: { allowActionRetry?: boolean; expectedRunId?: string; expectedRevision?: number }; blockedReason?: string }> {
  if (!allowRetry || !curRun) return {};
  if (!waitTarget || !needsRetryApproval(waitTarget)) return { opts: { expectedRunId: curRun.runId, expectedRevision: curRun.revision ?? 0 } };
  const approval = await verifyHostActionRetryApproval(ctx, curRun, waitTarget, ans);
  if (!approval.approved) return { blockedReason: approval.reason ?? "重新开放外部操作已取消。" };
  return { opts: { allowActionRetry: true, expectedRunId: curRun.runId, expectedRevision: curRun.revision ?? 0 } };
}
async function handleControlAnswer(
  deps: ToolBindingDeps, ctx: any, settings: RailsSettings, isTrusted: boolean,
  scheduler: DagScheduler, stepId: string | undefined, params: Record<string, unknown>, decisionTurns: Map<string, DecisionSeenRecord>,
) {
  const ans = typeof params?.answer === "string" ? params.answer.trim() : "";
  if (!ans) return textResult("错误：action='answer' 必须提供用户的明确回复 answer。");
  const curRun = scheduler.getRun();
  const explicitWaitStep = stepId ? curRun?.steps.find((s) => s.id === stepId && s.status === "waiting_decision") : undefined;
  const budgetAnswer = curRun?.budgetPaused && !explicitWaitStep;
  const brief = deps.currentPrompts?.(ctx?.cwd ?? process.cwd(), params);
  const runtime = buildRuntime(deps, ctx, settings, isTrusted, decisionTurns);
  if (params.applyMode === "confirm") runtime.canAutoApply = undefined;
  if (budgetAnswer) {
    const res = await resolveVerifiedBudgetAnswer({ ctx, scheduler, run: curRun, answer: ans, rawNewCap: params?.newMaxCostUsd, runtime });
    if (!res.blocked) brief?.consume();
    syncHostStatusUi(ctx, settings.mode, res.run);
    return textResult(`${res.heading}\n${formatCompactStatus(res.run)}`, res.blocked ? { blocked: true } : undefined);
  }
  const waitingSteps = curRun?.steps.filter((s) => s.status === "waiting_decision") ?? [];
  const waitTarget = explicitWaitStep ?? (waitingSteps.length === 1 ? waitingSteps[0] : undefined);
  const blocked = checkDecisionTurnBarrier(curRun, waitTarget, deps.getTurnState?.(), decisionTurns);
  if (blocked) return textResult(blocked, { blocked: true });
  const retryRes = await resolveActionRetryAnswerOpts(ctx, curRun, waitTarget, ans, params?.allowActionRetry === true);
  if (retryRes.blockedReason) return textResult(retryRes.blockedReason, { blocked: true });
  const run = await scheduler.answerDecision(stepId ?? "", ans, runtime, { ...retryRes.opts, humanPrompts: brief?.humanPrompts });
  brief?.consume();
  syncHostStatusUi(ctx, settings.mode, run);
  const heading = run.status === "running"
    ? "已将用户拍板传回并在保留现场继续执行（请结束本轮等待自动唤醒，切勿轮询）。"
    : (run.status === "waiting_decision"
      ? "仍处于待核实状态，未放行依赖步骤。请核对当前问题后再回答或取消。"
      : "已按用户决定结束等待并更新当前计划状态。");
  return textResult(`${heading}\n${formatCompactStatus(run)}`);
}
function buildDagControlTool(
  deps: ToolBindingDeps, kit: ReturnType<typeof makeSchemaKit>, stepSchema: unknown, decisionTurns: Map<string, DecisionSeenRecord>,
) {
  return {
    name: "dag_control",
    label: "Control Background Plan",
    description: "Inspect status (or a single step's full summary), pause/resume from checkpoint, append new downstream steps (extend), answer a paused decision, or cancel.",
    parameters: kit.obj({
      action: kit.en(["status", "pause", "resume", "extend", "answer", "cancel"]),
      stepId: kit.str("Target step id for 'status' detail, 'answer', single-step 'pause', or single-step 'cancel'."),
      answer: kit.str("User's plain-language decision when action='answer'."),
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
      try {
        if (action === "status") {
          const run = scheduler.getRun();
          if (!run) return textResult("当前项目没有任务计划。");
          const waitHint = run.status === "running" ? "\n（后台仍在运行，请结束本轮等待自动唤醒，切勿反复轮询。）" : "";
          if (stepId) { const t = run.steps.find((s) => s.id === stepId); return textResult(t ? `${formatStepDetail(run, t)}${waitHint}` : `未找到步骤 "${stepId}"。`); }
          return textResult(`${formatCompactStatus(run)}${waitHint}`);
        }
        if (action === "pause") { const run = scheduler.pauseRun(stepId); syncHostStatusUi(ctx, settings.mode, run); return textResult(`已暂停${stepId ? `步骤 ${stepId}` : "当前计划"}（保留现场，随时可恢复）。\n${formatCompactStatus(run)}`); }
        if (action === "resume") {
          const run = await scheduler.resumeRun(buildRuntime(deps, ctx, settings, isTrusted, decisionTurns), true);
          syncHostStatusUi(ctx, settings.mode, run);
          const wait = run.status === "running" || run.status === "verifying" ? "（请结束本轮等待自动唤醒，切勿轮询）" : `（当前状态：${run.status}）`;
          return textResult(`已从保留现场恢复${wait}。\n${formatCompactStatus(run)}`);
        }
        if (action === "extend") {
          const parsed = parseStepsParam(params?.steps);
          if (!parsed.steps) return textResult(`错误：${parsed.error ?? "action='extend' 必须提供至少 1 个新步骤 steps。"}`);
          if (params.applyMode !== undefined && params.applyMode !== "confirm") return textResult("追加时只允许收紧为 confirm。");
          const brief = deps.currentPrompts?.(cwd, params);
          const run = scheduler.extendRun(parsed.steps, buildRuntime(deps, ctx, settings, isTrusted, decisionTurns), params.applyMode, brief?.humanPrompts);
          brief?.consume();
          syncHostStatusUi(ctx, settings.mode, run);
          const wait = run.status === "running" || run.status === "verifying" ? "并继续调度（请结束本轮等待自动唤醒，切勿轮询）" : `（当前状态：${run.status}）`;
          return textResult(`已追加 ${parsed.steps.length} 个下游步骤${wait}。\n${formatCompactStatus(run)}`);
        }
        if (action === "answer") return await handleControlAnswer(deps, ctx, settings, isTrusted, scheduler, stepId, params, decisionTurns);
        if (action === "cancel") {
          const brief = deps.currentPrompts?.(cwd);
          const run = await scheduler.cancelRun(stepId);
          brief?.consume();
          syncHostStatusUi(ctx, settings.mode, run);
          return textResult(`已取消${stepId ? `步骤 ${stepId}` : "当前计划"}。\n${formatCompactStatus(run)}`);
        }
        return textResult(`未知 action "${action}"。`);
      } catch (err) { return textResult(`操作失败：${err instanceof Error ? err.message : String(err)}`); }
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
  const kit = makeSchemaKit(deps.pi?.typebox), stepSchema = buildStepSchema(kit), decisionTurns = new Map<string, DecisionSeenRecord>();
  deps.pi.registerTool(buildDagRunTool(deps, kit, stepSchema, decisionTurns));
  deps.pi.registerTool(buildDagControlTool(deps, kit, stepSchema, decisionTurns));
  deps.pi.registerTool(buildDagApplyTool({ ...deps, formatCompactStatus }, kit));
  deps.pi.registerTool(buildProjectAuditTool(deps, kit));
}
