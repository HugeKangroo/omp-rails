import { auditProjectKnowledge, formatKnowledgeAuditReport } from "../core/knowledge-audit.ts";
import { expandTemplateSteps } from "../core/templates.ts";
import { TEMPLATE_NAMES, type RailsSettings, type RunState, type StepInput, type StepState, type TemplateName } from "../core/types.ts";
import type { DagScheduler, SchedulerRuntime } from "../runner/dag-scheduler.ts";
import { formatBudgetPauseQuestion, isCandidateVerified } from "../runner/run-store.ts";
import { inspectGitRepo } from "../runner/worktree.ts";
import {
  checkSensitiveApplyBarrier, confirmCandidateApply, formatFileList, recordSensitivePreview,
  resolveVerifiedBudgetAnswer, type SensitivePreviewRecord,
} from "./approval.ts";
import { syncHostStatusUi } from "./status-ui.ts";
import { createSubagentBridge } from "./subagent-bridge.ts";

export interface ToolBindingDeps {
  pi: any; getScheduler: (cwd: string) => DagScheduler; resolveRepoRoot: (cwd: string) => string;
  resolveTrust: (ctx: any, cwd: string) => boolean; loadSettings: (ctx: any, cwd: string, isTrusted: boolean) => RailsSettings;
  getTurnState?: () => { epoch: number; turn: number };
}

function makeSchemaKit(tb: any) {
  const T = tb?.Type;
  if (!T) {
    const desc = (d?: string) => (d ? { description: d } : {});
    return {
      str: (d?: string) => ({ type: "string", ...desc(d) }), num: (d?: string) => ({ type: "number", ...desc(d) }),
      bool: (d?: string) => ({ type: "boolean", ...desc(d) }), arr: (items: unknown, d?: string) => ({ type: "array", items, ...desc(d) }),
      en: (vals: readonly string[], d?: string) => ({ type: "string", enum: [...vals], ...desc(d) }),
      obj: (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, ...(required.length ? { required } : {}) }),
    };
  }
  const opt = (d?: string) => (d ? { description: d } : undefined);
  return {
    str: (d?: string) => T.String(opt(d)), num: (d?: string) => T.Number(opt(d)), bool: (d?: string) => T.Boolean(opt(d)),
    arr: (items: any, d?: string) => T.Array(items, opt(d)),
    en: (vals: readonly string[], d?: string) => T.Union(vals.map((v) => T.Literal(v)), opt(d)),
    obj: (props: Record<string, any>, required: string[]) => {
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
    mode: kit.en(["read", "action", "write"], "'read' for static read-only file analysis (no bash/eval); 'action' for full OMP native tools (browser/eval, MCP, LSP, bash, skills) without modifying local workspace files (works in non-Git dirs & supports need_decision); 'write' for isolated local file edits (requires Git worktree)."),
    dependsOn: kit.arr(kit.str(), "Upstream step ids that must finish first."),
    join: kit.en(["all", "first_pass"], "Join rule when dependsOn has multiple steps (default 'all')."),
    agent: kit.str("Optional native agent name (bundled or .omp/agents/<name>.md)."),
    instructions: kit.str("Optional ad-hoc specialist stance for this step only (never persisted to disk)."),
    model: kit.str("Optional model spec override (e.g. '@slow', '@smol')."),
    acceptance: kit.arr(kit.str(), "Optional observable acceptance criteria and non-negotiable constraints."),
    verify: kit.arr(kit.str(), "Optional shell checks run AFTER worktree edits are committed (tests/linters; avoid git status dirty checks)."),
    review: kit.bool("Optional: true forces zero-history blind review; omit by default (strict rigor & sensitive files cannot skip)."),
  }, ["id", "title", "goal", "mode"]);
}

const textResult = (text: string, details?: Record<string, unknown>) => ({ content: [{ type: "text", text }], ...(details ? { details } : {}) });

function buildRuntime(deps: ToolBindingDeps, ctx: any, settings: RailsSettings, isTrusted: boolean): SchedulerRuntime {
  const cwd = ctx?.cwd ?? process.cwd();
  return {
    pi: deps.pi, hostCtx: ctx, isProjectTrusted: isTrusted, settings, launcher: createSubagentBridge(ctx),
    onStateChange: (run) => syncHostStatusUi(ctx, deps.loadSettings(ctx, cwd, deps.resolveTrust(ctx, cwd)).mode, run),
  };
}

function parseTemplateParam(raw: unknown): { ok: true; value?: TemplateName } | { ok: false; error: string } {
  if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) return { ok: true };
  if (typeof raw !== "string") return { ok: false, error: `未知模板参数，可选值：${TEMPLATE_NAMES.join(", ")}。` };
  const trimmed = raw.trim().toLowerCase();
  return (TEMPLATE_NAMES as readonly string[]).includes(trimmed)
    ? { ok: true, value: trimmed as TemplateName }
    : { ok: false, error: `未知模板 "${raw}"，可选值：${TEMPLATE_NAMES.join(", ")}。` };
}

function parseStepsParam(raw: unknown): { provided: boolean; steps?: StepInput[]; error?: string } {
  if (raw === undefined || raw === null) return { provided: false };
  if (!Array.isArray(raw)) return { provided: true, error: "参数 steps 必须是步骤数组。" };
  if (raw.length === 0) return { provided: true, error: "参数 steps 不能为空数组，请至少提供 1 个步骤。" };
  const invalidIdx = raw.findIndex((item) => !item || typeof item !== "object" || Array.isArray(item));
  if (invalidIdx >= 0) return { provided: true, error: `参数 steps[${invalidIdx}] 必须是步骤对象。` };
  return { provided: true, steps: raw as StepInput[] };
}

function formatCompactStatus(run: RunState): string {
  const done = run.steps.filter((s) => s.status === "passed").length;
  const lines = [`runId=${run.runId} status=${run.status} progress=${done}/${run.steps.length} spentUsd=${run.spentUsd.toFixed(4)}`];
  for (const s of run.steps) {
    const bits = [`${s.id} (${s.title}): ${s.status}`];
    if (s.changedFiles.length > 0) bits.push(`files=[${formatFileList(s.changedFiles, 6)}]`);
    if (s.verifyRuns.length > 0) bits.push(`verify=${s.verifyRuns.map((v) => `${v.id}:${v.exitCode}`).join(",")}`);
    if (s.reviewResult) bits.push(`review=${s.reviewResult.passed ? "PASS" : "FAIL"}`);
    if (s.decision) bits.push(`question="${s.decision.question}"${s.decision.options?.length ? ` options=[${s.decision.options.join(" | ")}]` : ""}`);
    if (s.conflictFiles?.length) bits.push(`conflicts=[${s.conflictFiles.join(", ")}]`);
    if (s.error) bits.push(`error="${s.error.slice(0, 240)}"`);
    if (s.reportPath) bits.push(`report="${s.reportPath}"`);
    if (s.summary && !s.decision && !s.error) bits.push(`summary="${s.summary.slice(0, 240)}"`);
    lines.push(`- ${bits.join(" | ")}`);
  }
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
  }
  if (step.decision) lines.push(`decision: ${step.decision.question}${step.decision.options?.length ? ` | options=[${step.decision.options.join(" | ")}]` : ""}`);
  if (step.conflictFiles?.length) lines.push(`conflicts: ${step.conflictFiles.join(", ")}`);
  if (step.reportPath) lines.push(`reportPath: ${step.reportPath}`);
  if (step.error) lines.push(`error: ${step.error}`);
  if (step.summary) lines.push(`summary:\n${step.summary}`);
  return lines.join("\n");
}

function buildDagRunTool(deps: ToolBindingDeps, kit: ReturnType<typeof makeSchemaKit>, stepSchema: unknown) {
  return {
    name: "dag_run",
    label: "Run Background Plan",
    description: "Start a background isolated task plan (Agent Hub) with deterministic verification & blind review — required for multi-step research/cross-checks (investigate/swarm_explore), external/browser/MCP work (action), multi-file edits, bugfixes, refactors, or protected docs (implement/refactor).",
    parameters: kit.obj({
      goal: kit.str("Clear overall task goal."),
      template: kit.en(TEMPLATE_NAMES, "Optional preset template: implement, action, investigate, refactor, or swarm_explore (defaults to implement in Git repos, action in non-Git dirs)."),
      context: kit.str("Optional constraints, user preferences, or background context."),
      steps: kit.arr(stepSchema, "Optional custom DAG steps (overrides template when provided)."),
      acceptance: kit.arr(kit.str(), "Optional observable acceptance criteria and non-negotiable constraints (triggers zero-history blind review on deliverables)."),
      verify: kit.arr(kit.str(), "Optional shell verification commands for write or action steps."),
      branches: kit.arr(kit.str(), "Optional parallel branch goals for template='swarm_explore'."),
    }, ["goal"]),
    execute: async (_id: string, params: Record<string, unknown>, _sig: AbortSignal | undefined, _upd: unknown, ctx: any) => {
      const cwd = ctx?.cwd ?? process.cwd();
      const isTrusted = deps.resolveTrust(ctx, cwd);
      const settings = deps.loadSettings(ctx, cwd, isTrusted);
      const goal = typeof params?.goal === "string" ? params.goal.trim() : "";
      if (!goal) return textResult("错误：请提供清晰的 goal。");

      const parsedSteps = parseStepsParam(params?.steps);
      if (parsedSteps.error) return textResult(`错误：${parsedSteps.error}`);
      const parsedTemplate = parseTemplateParam(params?.template);
      if (!parsedTemplate.ok) return textResult(`错误：${parsedTemplate.error}`);

      const repoInfo = inspectGitRepo(cwd);
      const defaultTemplate: TemplateName = repoInfo.isGit && repoInfo.headSha ? "implement" : "action";
      const template = parsedSteps.steps ? undefined : (parsedTemplate.value ?? defaultTemplate);
      const cleanArr = (raw: unknown): string[] | undefined => {
        if (!Array.isArray(raw)) return undefined;
        const out = raw.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean);
        return out.length > 0 ? out : undefined;
      };
      const acceptance = cleanArr(params?.acceptance);
      const verify = cleanArr(params?.verify);
      const branches = cleanArr(params?.branches);
      const context = typeof params?.context === "string" ? params.context : undefined;
      const steps = parsedSteps.steps
        ? parsedSteps.steps.map((s) => ({
            ...s,
            ...(s.mode !== "read" && verify && !cleanArr(s.verify) ? { verify } : {}),
            ...(acceptance && !cleanArr(s.acceptance) ? { acceptance } : {}),
          }))
        : expandTemplateSteps({ template: template!, goal, context, rigor: settings.rigor, acceptance, verify, branches });

      try {
        const run = deps.getScheduler(cwd).startRun({
          cwd, launchCwd: cwd, goal, context, template, steps,
          runtime: buildRuntime(deps, ctx, settings, isTrusted),
        });
        return textResult(
          `已启动后台计划 ${run.runId}（共 ${run.steps.length} 步，已在后台异步运行）。\n请用 1–2 句人话告知用户已开始推进并立即结束本轮，等待自动唤醒，切勿轮询状态。\n${formatCompactStatus(run)}`,
          { runId: run.runId, status: run.status, stepCount: run.steps.length },
        );
      } catch (err) {
        return textResult(`启动失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}

async function handleControlAnswer(
  deps: ToolBindingDeps, ctx: any, settings: RailsSettings, isTrusted: boolean,
  scheduler: DagScheduler, stepId: string | undefined, params: Record<string, unknown>,
) {
  const ans = typeof params?.answer === "string" ? params.answer.trim() : "";
  if (!ans) return textResult("错误：action='answer' 必须提供用户的明确回复 answer。");
  const runtime = buildRuntime(deps, ctx, settings, isTrusted);
  const curRun = scheduler.getRun();
  const explicitWaitStep = stepId ? curRun?.steps.find((s) => s.id === stepId && s.status === "waiting_decision") : undefined;
  if (curRun?.budgetPaused && !explicitWaitStep) {
    const res = await resolveVerifiedBudgetAnswer({ ctx, scheduler, run: curRun, answer: ans, rawNewCap: params?.newMaxCostUsd, runtime });
    syncHostStatusUi(ctx, settings.mode, res.run);
    return textResult(`${res.heading}\n${formatCompactStatus(res.run)}`, res.blocked ? { blocked: true } : undefined);
  }
  const run = await scheduler.answerDecision(stepId ?? "", ans, runtime);
  syncHostStatusUi(ctx, settings.mode, run);
  const heading = run.status === "running"
    ? "已将用户拍板传回并在保留现场继续执行（请结束本轮等待自动唤醒，切勿轮询）。"
    : "已按用户决定结束等待并更新当前计划状态。";
  return textResult(`${heading}\n${formatCompactStatus(run)}`);
}

function buildDagControlTool(deps: ToolBindingDeps, kit: ReturnType<typeof makeSchemaKit>, stepSchema: unknown) {
  return {
    name: "dag_control",
    label: "Control Background Plan",
    description: "Inspect status (or a single step's full summary), pause/resume from checkpoint, append new downstream steps (extend), answer a paused decision, or cancel.",
    parameters: kit.obj({
      action: kit.en(["status", "pause", "resume", "extend", "answer", "cancel"]),
      stepId: kit.str("Target step id for 'status' detail, 'answer', single-step 'pause', or single-step 'cancel'."),
      answer: kit.str("User's plain-language decision when action='answer'."),
      newMaxCostUsd: kit.num("Optional new total USD budget cap (> current spentUsd) when approving a budget-paused run."),
      steps: kit.arr(stepSchema, "New downstream steps to append when action='extend'."),
    }, ["action"]),
    execute: async (_id: string, params: Record<string, unknown>, _sig: AbortSignal | undefined, _upd: unknown, ctx: any) => {
      const cwd = ctx?.cwd ?? process.cwd();
      const isTrusted = deps.resolveTrust(ctx, cwd);
      const settings = deps.loadSettings(ctx, cwd, isTrusted);
      const scheduler = deps.getScheduler(cwd);
      scheduler.hydrate(cwd);
      const action = typeof params?.action === "string" ? params.action : "";
      const stepId = typeof params?.stepId === "string" && params.stepId.trim() ? params.stepId.trim() : undefined;

      try {
        if (action === "status") {
          const run = scheduler.getRun();
          if (!run) return textResult("当前项目没有任务计划。");
          const waitHint = run.status === "running" ? "\n（后台仍在运行，请结束本轮等待自动唤醒，切勿反复轮询。）" : "";
          if (stepId) {
            const target = run.steps.find((s) => s.id === stepId);
            return textResult(target ? `${formatStepDetail(run, target)}${waitHint}` : `未找到步骤 "${stepId}"。`);
          }
          return textResult(`${formatCompactStatus(run)}${waitHint}`);
        }
        if (action === "pause") {
          const run = scheduler.pauseRun(stepId);
          syncHostStatusUi(ctx, settings.mode, run);
          return textResult(`已暂停${stepId ? `步骤 ${stepId}` : "当前计划"}（保留现场，随时可恢复）。\n${formatCompactStatus(run)}`);
        }
        if (action === "resume") {
          const run = await scheduler.resumeRun(buildRuntime(deps, ctx, settings, isTrusted), true);
          syncHostStatusUi(ctx, settings.mode, run);
          return textResult(`已从保留现场恢复继续执行（请结束本轮等待自动唤醒，切勿轮询）。\n${formatCompactStatus(run)}`);
        }
        if (action === "extend") {
          const parsed = parseStepsParam(params?.steps);
          if (!parsed.steps) return textResult(`错误：${parsed.error ?? "action='extend' 必须提供至少 1 个新步骤 steps。"}`);
          const run = scheduler.extendRun(parsed.steps, buildRuntime(deps, ctx, settings, isTrusted));
          syncHostStatusUi(ctx, settings.mode, run);
          return textResult(`已追加 ${parsed.steps.length} 个下游步骤并继续调度（请结束本轮等待自动唤醒，切勿轮询）。\n${formatCompactStatus(run)}`);
        }
        if (action === "answer") return await handleControlAnswer(deps, ctx, settings, isTrusted, scheduler, stepId, params);
        if (action === "cancel") {
          const run = await scheduler.cancelRun(stepId);
          syncHostStatusUi(ctx, settings.mode, run);
          return textResult(`已取消${stepId ? `步骤 ${stepId}` : "当前计划"}。\n${formatCompactStatus(run)}`);
        }
        return textResult(`未知 action "${action}"。`);
      } catch (err) {
        return textResult(`操作失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}

function handleApplyPreview(
  deps: ToolBindingDeps, repoKey: string, scheduler: DagScheduler, isTrusted: boolean,
  previewTurns: Map<string, SensitivePreviewRecord>,
) {
  const { run, preview, governance, unrestorableFiles } = scheduler.previewApply(isTrusted);
  recordSensitivePreview(previewTurns, deps.getTurnState?.(), repoKey, run, governance.sensitiveFiles, preview?.changedFiles ?? []);
  const lines = [formatCompactStatus(run)];
  if (run.status === "verifying") {
    lines.push("提示：候选改动正在执行集成校验，当前为草稿预览，校验完成前不可写回工作区。");
  }
  if (governance.sensitiveFiles.length > 0) {
    const linkNote = governance.sensitiveLinks?.length ? `（映射：${governance.sensitiveLinks.join(", ")}）` : "";
    lines.push(`⚠️ 重要提示：本次改动包含规范或配置敏感文件 [${governance.sensitiveFiles.join(", ")}]${linkNote}，请向用户逐项说明后立即结束本轮，待用户下一轮明确同意后再 apply。`);
  }
  if (unrestorableFiles.length > 0) {
    lines.push(`⚠️ 撤回限制提示：以下文件超出备份范围无法一键自动撤回（${unrestorableFiles.join(", ")}），写回前请向用户明示。`);
  }
  if (governance.docDriftSummary) lines.push(`文档同步提示：${governance.docDriftSummary}`);
  if (governance.specHint) lines.push(`需求真源提示：${governance.specHint}`);
  if (preview) {
    lines.push(`改动文件 (${preview.changedFiles.length}): ${formatFileList(preview.changedFiles, 15)}`);
    if (preview.diffStat) lines.push(`变更统计:\n${preview.diffStat}`);
    if (preview.diffPatch) lines.push(`改动详情:\n${preview.diffPatch}`);
  } else if (run.status === "apply_failed") {
    lines.push(run.error ?? "上次写回工作区过程中断，请先核对主目录文件与 .omp-rails/last-apply-undo.json。");
  } else {
    lines.push(run.status === "completed" ? "当前计划为只读或零文件改动任务，无需写回工作区。" : "当前计划无待应用的候选改动。");
  }
  return textResult(lines.join("\n\n"), { sensitiveFiles: governance.sensitiveFiles, changedFiles: preview?.changedFiles ?? [], unrestorableFiles });
}

function buildDagApplyTool(deps: ToolBindingDeps, kit: ReturnType<typeof makeSchemaKit>) {
  const previewTurns = new Map<string, SensitivePreviewRecord>();
  return {
    name: "dag_apply",
    label: "Preview, Apply, or Undo Changes",
    description: "Preview isolated candidate changes (highlighting AGENTS.md, CLAUDE.md, SPEC.md, docs/SPEC.md, .omp/agents, .omp/skills, .omp/plugin-overrides.json), apply after user confirmation, undo the last apply, or discard.",
    parameters: kit.obj({ action: kit.en(["preview", "apply", "undo", "discard"]) }, ["action"]),
    execute: async (_id: string, params: Record<string, unknown>, _sig: AbortSignal | undefined, _upd: unknown, ctx: any) => {
      const cwd = ctx?.cwd ?? process.cwd();
      const repoKey = deps.resolveRepoRoot(cwd);
      const isTrusted = deps.resolveTrust(ctx, cwd);
      const settings = deps.loadSettings(ctx, cwd, isTrusted);
      const scheduler = deps.getScheduler(cwd);
      scheduler.hydrate(cwd);
      const action = typeof params?.action === "string" ? params.action : "";
      try {
        if (action === "preview") return handleApplyPreview(deps, repoKey, scheduler, isTrusted, previewTurns);
        if (action === "apply") {
          const cur = scheduler.getRun();
          if (cur?.status === "completed") return textResult("当前计划为只读或零文件改动任务，无需写回工作区。");
          if (cur?.status === "verifying") return textResult("写回已拦截：候选改动仍在集成校验中，校验完成前不可写回，请等待自动唤醒。", { blocked: true });
          if (cur?.status === "apply_failed") return textResult(`写回已拦截：${cur.error ?? "上次写回中断，主目录可能已变更，禁止重复写回。"}`, { blocked: true });
          if (cur?.status === "ready_to_apply") {
            if (cur.isGitRepo && cur.candidateCommit && !isCandidateVerified(cur)) {
              return textResult("写回已拦截：候选提交尚未完成现行版本的集成复验，请先执行 resume 复验后再确认写回。", { blocked: true });
            }
            const { preview, governance, unrestorableFiles } = scheduler.previewApply(isTrusted);
            const changedFiles = preview?.changedFiles ?? [];
            const blocked = checkSensitiveApplyBarrier(deps.getTurnState?.(), repoKey, cur, governance.sensitiveFiles, changedFiles, previewTurns);
            if (blocked) return textResult(blocked, { blocked: true, sensitiveFiles: governance.sensitiveFiles });
            if (changedFiles.length > 0) {
              const gate = await confirmCandidateApply({
                ctx, repoKey, scheduler, cur, isTrusted, changedFiles, unrestorableFiles,
                sensitiveFiles: governance.sensitiveFiles, sensitiveLinks: governance.sensitiveLinks, docDriftSummary: governance.docDriftSummary,
              });
              if (!gate.ok) return textResult(gate.message, { blocked: true, sensitiveFiles: governance.sensitiveFiles });
            }
          }
          const res = scheduler.applyChanges();
          if (!res.ok) return textResult(`写回失败：${res.error}`);
          previewTurns.delete(repoKey);
          syncHostStatusUi(ctx, settings.mode, scheduler.getRun());
          const undoHint = res.unrestorableFiles?.length
            ? `；注意：${formatFileList(res.unrestorableFiles, 10)} 无法一键自动撤回`
            : "；告知用户随时可说“撤回刚才的改动”一键还原";
          return textResult(`已成功写回工作区并清理临时现场（共 ${res.appliedFiles.length} 个文件：${formatFileList(res.appliedFiles, 15)}${undoHint}，回复时勿提内部工具名）。`);
        }
        if (action === "undo") {
          const res = scheduler.undoLastApply(cwd);
          if (!res.ok) return textResult(`撤回失败：${res.error}`, { driftedFiles: res.driftedFiles, skippedFiles: res.skippedFiles });
          previewTurns.delete(repoKey);
          syncHostStatusUi(ctx, settings.mode, scheduler.getRun());
          const skipNote = res.skippedFiles.length > 0 ? `（跳过超大或越界文件：${formatFileList(res.skippedFiles, 10)}）` : "";
          return textResult(`已撤回最近一次写回，恢复 ${res.restoredFiles.length} 个文件：${formatFileList(res.restoredFiles, 15)}${skipNote}。`);
        }
        if (action === "discard") {
          const wasApplyFailed = scheduler.getRun()?.status === "apply_failed";
          const run = await scheduler.discardRun();
          previewTurns.delete(repoKey);
          syncHostStatusUi(ctx, settings.mode, run);
          const extraNote = wasApplyFailed
            ? " 注意：上次写回曾发生中断，主目录部分文件可能已变更，请核对工作区或 .omp-rails/last-apply-undo.json。"
            : (!run.isGitRepo && run.steps.some((s) => s.mode === "write")
                ? " 注意：该记录来自旧版非 Git 模式，主目录中可能已有先前直接写入的文件未自动回退，请人工核对文件或 .omp-rails/last-apply-undo.json。"
                : "");
          return textResult(`已放弃候选改动并清理临时现场（runId=${run.runId}）。${extraNote}`);
        }
        return textResult(`未知 action "${action}"。`);
      } catch (err) {
        return textResult(`操作失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}

function buildProjectAuditTool(deps: ToolBindingDeps, kit: ReturnType<typeof makeSchemaKit>) {
  return {
    name: "project_audit",
    label: "Project Knowledge Audit",
    description: "Zero-LLM-cost read-only audit of AGENTS.md, SPEC.md & 2-layer living-doc bloat, markdown links, root doc sprawl, .omp/skills, and .omp/agents hygiene.",
    parameters: kit.obj({}, []),
    execute: async (_id: string, _params: Record<string, unknown>, _sig: AbortSignal | undefined, _upd: unknown, ctx: any) => {
      const report = auditProjectKnowledge(deps.resolveRepoRoot(ctx?.cwd ?? process.cwd()));
      return textResult(formatKnowledgeAuditReport(report), {
        checkedDocs: report.checkedDocs, checkedSkills: report.checkedSkills,
        checkedAgents: report.checkedAgents, findingCount: report.findings.length,
      });
    },
  };
}

export function registerHarnessTools(deps: ToolBindingDeps): void {
  const kit = makeSchemaKit(deps.pi?.typebox);
  const stepSchema = buildStepSchema(kit);
  deps.pi.registerTool(buildDagRunTool(deps, kit, stepSchema));
  deps.pi.registerTool(buildDagControlTool(deps, kit, stepSchema));
  deps.pi.registerTool(buildDagApplyTool(deps, kit));
  deps.pi.registerTool(buildProjectAuditTool(deps, kit));
}
