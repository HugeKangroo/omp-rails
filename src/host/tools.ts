import { auditProjectKnowledge, formatKnowledgeAuditReport } from "../core/knowledge-audit.ts";
import { loadEnhanceSettings } from "../core/settings.ts";
import { expandTemplateSteps } from "../core/templates.ts";
import { TEMPLATE_NAMES, type EnhanceSettings, type RunState, type StepInput, type TemplateName } from "../core/types.ts";
import type { DagScheduler, SchedulerRuntime } from "../runner/dag-scheduler.ts";
import { syncHostStatusUi } from "./status-ui.ts";
import { createSubagentBridge } from "./subagent-bridge.ts";

export interface ToolBindingDeps {
  pi: any;
  getScheduler: (cwd: string) => DagScheduler;
  resolveTrust: (ctx: any, cwd: string) => boolean;
  loadSettings: (ctx: any, cwd: string, isTrusted: boolean) => EnhanceSettings;
}

function makeSchemaKit(tb: any) {
  const T = tb?.Type;
  if (!T) {
    return {
      str: (description?: string) => ({ type: "string", ...(description ? { description } : {}) }),
      bool: (description?: string) => ({ type: "boolean", ...(description ? { description } : {}) }),
      arr: (items: unknown, description?: string) => ({ type: "array", items, ...(description ? { description } : {}) }),
      en: (vals: readonly string[], description?: string) => ({ type: "string", enum: [...vals], ...(description ? { description } : {}) }),
      obj: (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, ...(required.length ? { required } : {}) }),
    };
  }
  return {
    str: (description?: string) => T.String(description ? { description } : undefined),
    bool: (description?: string) => T.Boolean(description ? { description } : undefined),
    arr: (items: any, description?: string) => T.Array(items, description ? { description } : undefined),
    en: (vals: readonly string[], description?: string) => T.Union(vals.map((v) => T.Literal(v)), description ? { description } : undefined),
    obj: (props: Record<string, any>, required: string[]) => {
      const req = new Set(required);
      const shaped: Record<string, any> = {};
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
    mode: kit.en(["read", "write"], "'read' for read-only analysis; 'write' for isolated worktree edits."),
    dependsOn: kit.arr(kit.str(), "Upstream step ids that must finish first."),
    join: kit.en(["all", "first_pass"], "Join rule when dependsOn has multiple steps (default 'all')."),
    agent: kit.str("Optional native agent name (bundled or .omp/agents/<name>.md)."),
    instructions: kit.str("Optional ad-hoc specialist stance for this step only (never persisted to disk)."),
    model: kit.str("Optional model spec override (e.g. '@slow', '@smol')."),
    verify: kit.arr(kit.str(), "Optional shell verification commands (trusted projects only)."),
    review: kit.bool("Force or skip zero-history independent blind review."),
  }, ["id", "title", "goal", "mode"]);
}

const textResult = (text: string, details?: Record<string, unknown>) => ({
  content: [{ type: "text", text }],
  ...(details ? { details } : {}),
});

function buildRuntime(deps: ToolBindingDeps, ctx: any, settings: EnhanceSettings, isTrusted: boolean): SchedulerRuntime {
  return {
    pi: deps.pi,
    hostCtx: ctx,
    isProjectTrusted: isTrusted,
    settings,
    launcher: createSubagentBridge(ctx),
    onStateChange: (run) => syncHostStatusUi(ctx, settings.mode, run),
  };
}

function parseTemplateName(raw: unknown): TemplateName | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  return (TEMPLATE_NAMES as readonly string[]).includes(trimmed) ? (trimmed as TemplateName) : undefined;
}

function parseStepsParam(raw: unknown): StepInput[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  return raw.filter((item): item is StepInput => Boolean(item && typeof item === "object"));
}

function formatCompactStatus(run: RunState): string {
  const done = run.steps.filter((s) => s.status === "passed").length;
  const lines = [
    `runId=${run.runId} status=${run.status} progress=${done}/${run.steps.length} spentUsd=${run.spentUsd.toFixed(4)}`,
  ];
  for (const s of run.steps) {
    const bits = [`${s.id} (${s.title}): ${s.status}`];
    if (s.changedFiles.length > 0) bits.push(`files=[${s.changedFiles.slice(0, 6).join(", ")}${s.changedFiles.length > 6 ? ", …" : ""}]`);
    if (s.verifyRuns.length > 0) bits.push(`verify=${s.verifyRuns.map((v) => `${v.id}:${v.exitCode}`).join(",")}`);
    if (s.reviewResult) bits.push(`review=${s.reviewResult.passed ? "PASS" : "FAIL"}`);
    if (s.decision) bits.push(`question="${s.decision.question}"`);
    if (s.conflictFiles?.length) bits.push(`conflicts=[${s.conflictFiles.join(", ")}]`);
    if (s.error) bits.push(`error="${s.error.slice(0, 240)}"`);
    if (s.summary && !s.decision && !s.error) bits.push(`summary="${s.summary.slice(0, 240)}"`);
    lines.push(`- ${bits.join(" | ")}`);
  }
  if (run.error) lines.push(`runError: ${run.error}`);
  return lines.join("\n");
}

function buildDagRunTool(deps: ToolBindingDeps, kit: ReturnType<typeof makeSchemaKit>, stepSchema: unknown) {
  return {
    name: "dag_run",
    label: "Run Background Plan",
    description: "Start a background isolated task plan (preset template or custom DAG/Swarm steps) visible in Agent Hub.",
    parameters: kit.obj({
      goal: kit.str("Clear overall task goal."),
      template: kit.en(TEMPLATE_NAMES, "Optional preset template: implement, investigate, refactor, or swarm_explore."),
      context: kit.str("Optional constraints, user preferences, or background context."),
      steps: kit.arr(stepSchema, "Optional custom DAG steps (overrides template when provided)."),
      verify: kit.arr(kit.str(), "Optional shell verification commands for template write steps."),
      branches: kit.arr(kit.str(), "Optional parallel branch goals for template='swarm_explore'."),
    }, ["goal"]),
    execute: async (_id: string, params: Record<string, unknown>, _sig: AbortSignal | undefined, _upd: unknown, ctx: any) => {
      const cwd = ctx?.cwd ?? process.cwd();
      const isTrusted = deps.resolveTrust(ctx, cwd);
      const settings = deps.loadSettings(ctx, cwd, isTrusted);
      const goal = typeof params?.goal === "string" ? params.goal.trim() : "";
      if (!goal) return textResult("错误：请提供清晰的 goal。");

      const customSteps = parseStepsParam(params?.steps);
      const template = parseTemplateName(params?.template) ?? (customSteps ? undefined : "implement");
      const verify = Array.isArray(params?.verify) ? params.verify.filter((x): x is string => typeof x === "string") : undefined;
      const branches = Array.isArray(params?.branches) ? params.branches.filter((x): x is string => typeof x === "string") : undefined;
      const context = typeof params?.context === "string" ? params.context : undefined;
      const steps = customSteps ?? expandTemplateSteps({ template: template!, goal, context, rigor: settings.rigor, verify, branches });

      try {
        const run = deps.getScheduler(cwd).startRun({
          cwd, goal, context, template, steps,
          runtime: buildRuntime(deps, ctx, settings, isTrusted),
        });
        const nonGitNote = !run.isGitRepo && run.steps.some((s) => s.mode === "write")
          ? "\n提示：当前目录不是 Git 仓库，写步骤无法做并行 worktree 隔离，已按顺序执行。"
          : "";
        return textResult(
          `已启动后台计划 ${run.runId}（共 ${run.steps.length} 步，已在后台运行并接入 Agent Hub）。${nonGitNote}\n${formatCompactStatus(run)}`,
          { runId: run.runId, status: run.status, stepCount: run.steps.length },
        );
      } catch (err) {
        return textResult(`启动失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}

function buildDagControlTool(deps: ToolBindingDeps, kit: ReturnType<typeof makeSchemaKit>, stepSchema: unknown) {
  return {
    name: "dag_control",
    label: "Control Background Plan",
    description: "Inspect status, pause/resume from checkpoint, append new downstream steps (extend), answer a paused decision, or cancel.",
    parameters: kit.obj({
      action: kit.en(["status", "pause", "resume", "extend", "answer", "cancel"]),
      stepId: kit.str("Target step id for 'answer', single-step 'pause', or single-step 'cancel'."),
      answer: kit.str("User's plain-language decision when action='answer'."),
      steps: kit.arr(stepSchema, "New downstream steps to append when action='extend'."),
    }, ["action"]),
    execute: async (_id: string, params: Record<string, unknown>, _sig: AbortSignal | undefined, _upd: unknown, ctx: any) => {
      const cwd = ctx?.cwd ?? process.cwd();
      const isTrusted = deps.resolveTrust(ctx, cwd);
      const settings = deps.loadSettings(ctx, cwd, isTrusted);
      const scheduler = deps.getScheduler(cwd);
      scheduler.hydrate(cwd);
      const action = typeof params?.action === "string" ? params.action : "";

      try {
        if (action === "status") {
          const run = scheduler.getRun();
          return textResult(run ? formatCompactStatus(run) : "当前项目没有任务计划。");
        }
        if (action === "pause") {
          const stepId = typeof params?.stepId === "string" && params.stepId.trim() ? params.stepId.trim() : undefined;
          const run = scheduler.pauseRun(stepId);
          return textResult(`已暂停${stepId ? `步骤 ${stepId}` : "当前计划"}（保留现场，随时可恢复）。\n${formatCompactStatus(run)}`);
        }
        if (action === "resume") {
          const run = scheduler.resumeRun(buildRuntime(deps, ctx, settings, isTrusted), true);
          return textResult(`已从保留现场恢复继续执行。\n${formatCompactStatus(run)}`);
        }
        if (action === "extend") {
          const additions = parseStepsParam(params?.steps);
          if (!additions) return textResult("错误：action='extend' 必须提供至少 1 个新步骤 steps。");
          const run = scheduler.extendRun(additions, buildRuntime(deps, ctx, settings, isTrusted));
          return textResult(`已追加 ${additions.length} 个下游步骤并继续调度。\n${formatCompactStatus(run)}`);
        }
        if (action === "answer") {
          const ans = typeof params?.answer === "string" ? params.answer.trim() : "";
          if (!ans) return textResult("错误：action='answer' 必须提供用户的明确回复 answer。");
          const stepId = typeof params?.stepId === "string" ? params.stepId.trim() : "";
          const run = scheduler.answerDecision(stepId, ans, buildRuntime(deps, ctx, settings, isTrusted));
          return textResult(`已将用户拍板传回并在保留现场继续执行。\n${formatCompactStatus(run)}`);
        }
        if (action === "cancel") {
          const stepId = typeof params?.stepId === "string" && params.stepId.trim() ? params.stepId.trim() : undefined;
          const run = scheduler.cancelRun(stepId);
          return textResult(`已取消${stepId ? `步骤 ${stepId}` : "当前计划"}。\n${formatCompactStatus(run)}`);
        }
        return textResult(`未知 action "${action}"。`);
      } catch (err) {
        return textResult(`操作失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}

function buildDagApplyTool(deps: ToolBindingDeps, kit: ReturnType<typeof makeSchemaKit>) {
  return {
    name: "dag_apply",
    label: "Preview, Apply, or Undo Changes",
    description: "Preview isolated candidate changes (with AGENTS.md / .omp governance highlights), apply them after user confirmation, undo the last apply, or discard.",
    parameters: kit.obj({ action: kit.en(["preview", "apply", "undo", "discard"]) }, ["action"]),
    execute: async (_id: string, params: Record<string, unknown>, _sig: AbortSignal | undefined, _upd: unknown, ctx: any) => {
      const cwd = ctx?.cwd ?? process.cwd();
      const scheduler = deps.getScheduler(cwd);
      scheduler.hydrate(cwd);
      const action = typeof params?.action === "string" ? params.action : "";

      try {
        if (action === "preview") {
          const { run, preview, governance } = scheduler.previewApply();
          const lines = [formatCompactStatus(run)];
          if (governance.sensitiveFiles.length > 0) {
            lines.push(`⚠️ 重要提示：本次改动包含规范或配置敏感文件 [${governance.sensitiveFiles.join(", ")}]，写回前必须向用户逐项说明并获得明确同意。`);
          }
          if (governance.docDriftSummary) lines.push(`文档同步提示：${governance.docDriftSummary}`);
          if (preview) {
            lines.push(`改动文件 (${preview.changedFiles.length}): ${preview.changedFiles.join(", ") || "(无)"}`);
            if (preview.diffStat) lines.push(`变更统计:\n${preview.diffStat}`);
            if (preview.diffPatch) lines.push(`改动详情:\n${preview.diffPatch}`);
          } else {
            const nonGitFiles = [...new Set(run.steps.flatMap((s) => s.changedFiles))].sort();
            lines.push(
              nonGitFiles.length > 0
                ? `改动文件 (${nonGitFiles.length}): ${nonGitFiles.join(", ")}`
                : "当前计划无待应用的 Git 候选改动。",
            );
          }
          return textResult(lines.join("\n\n"), {
            sensitiveFiles: governance.sensitiveFiles,
            changedFiles: preview?.changedFiles ?? [],
          });
        }
        if (action === "apply") {
          const res = scheduler.applyChanges();
          if (!res.ok) return textResult(`写回失败：${res.error}`);
          return textResult(`已成功写回工作区并清理临时现场（共 ${res.appliedFiles.length} 个文件：${res.appliedFiles.join(", ") || "无文件变更"}；如需撤回可调用 dag_apply(action="undo")）。`);
        }
        if (action === "undo") {
          const res = scheduler.undoLastApply(cwd);
          if (!res.ok) return textResult(`撤回失败：${res.error}`);
          const skipNote = res.skippedFiles.length > 0 ? `（跳过超大或越界文件：${res.skippedFiles.join(", ")}）` : "";
          return textResult(`已撤回最近一次写回，恢复 ${res.restoredFiles.length} 个文件：${res.restoredFiles.join(", ") || "无"}${skipNote}。`);
        }
        if (action === "discard") {
          const run = scheduler.discardRun();
          return textResult(`已放弃候选改动并清理临时现场（runId=${run.runId}）。`);
        }
        return textResult(`未知 action "${action}"。`);
      } catch (err) {
        return textResult(`操作失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}

function buildProjectAuditTool(kit: ReturnType<typeof makeSchemaKit>) {
  return {
    name: "project_audit",
    label: "Project Knowledge Audit",
    description: "Zero-LLM-cost read-only audit of AGENTS.md, markdown links, root doc sprawl, .omp/skills, and .omp/agents hygiene.",
    parameters: kit.obj({}, []),
    execute: async (_id: string, _params: Record<string, unknown>, _sig: AbortSignal | undefined, _upd: unknown, ctx: any) => {
      const cwd = ctx?.cwd ?? process.cwd();
      const report = auditProjectKnowledge(cwd);
      return textResult(formatKnowledgeAuditReport(report), {
        checkedDocs: report.checkedDocs,
        checkedSkills: report.checkedSkills,
        checkedAgents: report.checkedAgents,
        findingCount: report.findings.length,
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
  deps.pi.registerTool(buildProjectAuditTool(kit));
}

export function defaultSettingsLoader(cwd: string, isTrusted: boolean): EnhanceSettings {
  return loadEnhanceSettings({ cwd, isProjectTrusted: isTrusted });
}
