import { existsSync } from "node:fs";
import path from "node:path";
import { createAssistDelegationGuard } from "./core/assist-guard.ts";
import { runProgress } from "./core/deliverable.ts";
import { collectSensitiveGovernance, findProjectSpecPath, loadProjectDocSyncRules } from "./core/doc-governance.ts";
import {
  auditProjectKnowledge, auditProjectKnowledgeCached, formatKnowledgeAuditReport,
  summarizeKnowledgeMaintenanceHint,
} from "./core/knowledge-audit.ts";
import { normalizeRelPath, resolveSafeTargetRealpath, safeRealpath } from "./core/paths.ts";
import { isHostReadOnlyTool, loadRailsSettings } from "./core/settings.ts";
import { extractDirectWritePaths } from "./core/tool-observation.ts";
import type { RailsSettings, RunState } from "./core/types.ts";
import { buildPlaybookBlock, DELIVERY_ONLY_TOOL_NAMES, HARNESS_TOOL_NAMES, injectPlaybookOnce } from "./host/playbook.ts";
import { budgetKey, formatReadOnlyDagSummary, isStaleRunClearable, questionKey, syncHostStatusUi } from "./host/status-ui.ts";
import { registerHarnessTools, type ReplyScope, type ToolBindingDeps } from "./host/tools.ts";
import { DagScheduler, runNeedsDeliveryTools } from "./runner/dag-scheduler.ts";
import { isActivelyOwnedElsewhere } from "./runner/run-store.ts";
import { isRecursiveExtensionReentry } from "./runner/step-executor.ts";
import { probeWorkspace } from "./runner/workspace-driver.ts";
import { inspectGitRepo } from "./runner/worktree.ts";

const HARNESS_TOOL_SET = new Set<string>(HARNESS_TOOL_NAMES);

function resolveProjectTrust(ctx: any, cwd: string): boolean {
  const raw = ctx?.isProjectTrusted;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "function") { try { return raw.call(ctx, cwd) === true; } catch { return false; } }
  return false;
}

function sameToolSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return setA.size === b.length && b.every((item) => setA.has(item));
}

function guardDirectWrite(ev: any, cwd: string, repoRoot: string, trusted: boolean): { block: true; reason: string } | undefined {
  const paths = extractDirectWritePaths(ev);
  if (!paths.length) return;
  const base = safeRealpath(cwd), root = safeRealpath(repoRoot), prefix = path.resolve(cwd) + path.sep;
  const files = paths.map((file) => {
    const abs = path.resolve(base, file.startsWith(prefix) ? path.relative(cwd, file) : file);
    if (abs.startsWith(root + path.sep)) return normalizeRelPath(path.relative(root, abs));
    const parent = resolveSafeTargetRealpath(root, path.dirname(abs));
    return parent.escapesWorkspace ? "" : path.posix.join(parent.relPath, path.basename(abs));
  }).filter(Boolean);
  if (!files.length) return;
  const rules = loadProjectDocSyncRules(cwd, trusted);
  const { sensitive } = collectSensitiveGovernance(base, root, files, path.relative(root, base), rules);
  if (!sensitive.size) return;
  return {
    block: true,
    reason: `本次修改已拦截，未执行。受保护文件（${[...sensitive].join(", ")}）须用 dag_run 隔离修改，预览并经用户确认后写回。若工具折叠到 bash，可用 dag_run -j '{"goal":"...","template":"implement"}'，勿直接覆写。`,
  };
}

function createToolSurfaceManager(pi: any) {
  let prior: { cwd: string; baseline: string[]; applied: string[] } | undefined;
  return async (mode: RailsSettings["mode"], keepDeliveryTools: boolean, ctx: any) => {
    if (typeof pi?.setActiveTools !== "function" || typeof pi?.getActiveTools !== "function") return false;
    try {
      const active: string[] = pi.getActiveTools();
      const strict = mode === "strict_coordinator";
      const cwd = ctx?.cwd ?? process.cwd();
      const retained = prior && prior.cwd === cwd && sameToolSet(active, prior.applied) ? prior : undefined;
      if (strict && retained) return;
      const baseline = retained?.baseline ?? active.filter(t => !HARNESS_TOOL_SET.has(t));
      const visible = strict ? baseline.filter(t => t !== "wait" && isHostReadOnlyTool(pi, t)) : baseline;
      const whenOff = keepDeliveryTools ? DELIVERY_ONLY_TOOL_NAMES : [];
      const next = [...new Set([...visible, ...(mode === "off" ? whenOff : HARNESS_TOOL_NAMES)])];
      if (!sameToolSet(active, next)) await pi.setActiveTools(next);
      prior = strict ? { cwd, baseline, applied: [...pi.getActiveTools()] } : undefined;
    } catch {
      ctx.ui?.notify?.("工具列表同步失败，部分工具可能暂时不可用。下一轮会重试。", "warning");
    }
  };
}

async function handleDagClearCommand(deps: ToolBindingDeps, ctx: any, cwd: string): Promise<string> {
  const scheduler = deps.getScheduler(cwd);
  const run = scheduler.hydrate(cwd);
  if (!run) return "当前项目没有可清理的任务计划记录。";
  if (["cancelled", "completed", "applied"].includes(run.status)) return "当前任务计划已结束，无需清理。";
  if (scheduler.hasOwnedActiveRun() || isActivelyOwnedElsewhere(run) || ["running", "verifying", "applying"].includes(run.status)) {
    return "当前任务仍在运行或写回中，无法直接清理；请先在对话中暂停或取消。";
  }
  if (run.status === "apply_failed") return "上次写回工作区曾中断，请先核对磁盘改动状态或撤回，不可直接清理。";
  if (!isStaleRunClearable(run)) {
    return "当前任务包含尚未写回的隔离文件改动，为防误丢成果已拒绝直接清理；请在对话中预览写回或明确说“放弃候选”。";
  }
  await scheduler.cancelRun();
  const mode = deps.loadSettings(ctx, cwd, deps.resolveTrust(ctx, cwd)).mode;
  syncHostStatusUi(ctx, mode, scheduler.getRun());
  return `已清理停滞的遗留任务（${run.runId}），并清空状态提示。`;
}

function registerDiagnosticCommands(deps: ToolBindingDeps): void {
  const { pi, getScheduler, resolveRepoRoot } = deps;
  const register = (name: string, description: string, runCmd: (args: string, ctx: any, cwd: string) => Promise<string> | string) => pi.registerCommand(name, {
    description,
    handler: async (args: string, ctx: any) => {
      const text = await runCmd(String(args ?? ""), ctx, ctx?.cwd ?? process.cwd());
      if (ctx?.ui?.notify) ctx.ui.notify(text, "info");
      else console.log(text);
    },
  });
  register("dag", "查看后台任务进度摘要，或运行 /dag clear 零费用清理无待写回改动的停滞遗留任务",
    (args, ctx, cwd) => (args.trim().toLowerCase() === "clear"
      ? handleDagClearCommand(deps, ctx, cwd)
      : formatReadOnlyDagSummary(getScheduler(cwd).hydrate(cwd))));
  register("audit", "执行零成本项目知识库只读体检（AGENTS.md / SPEC.md 与活文档膨胀 / 死链 / .omp/skills / .omp/agents）",
    (_args, _ctx, cwd) => formatKnowledgeAuditReport(auditProjectKnowledge(resolveRepoRoot(cwd))));
}

function guardActiveRunWaitPoll(ev: any, scheduler: DagScheduler): { block: true; reason: string } | undefined {
  if (String(ev?.toolName ?? "").toLowerCase() !== "wait" || !scheduler.hasOwnedActiveRun()) return undefined;
  const run = scheduler.getRun(), runId = run?.runId ?? "";
  const hubIds = new Set<string>(run ? run.steps.flatMap((s) => (s.agentHubId ? [s.agentHubId] : [])) : []);
  const ids = Array.isArray(ev?.input?.ids) ? ev.input.ids : (Array.isArray(ev?.input?.jobs) ? ev.input.jobs : []);
  if (ids.length > 0 && !ids.some((id: unknown) => typeof id === "string" && (hubIds.has(id) || (Boolean(runId) && id.includes(runId))))) return undefined;
  return {
    block: true,
    reason: "本次 wait 已拦截，未执行。后台任务完成或需要用户确认时会自动唤醒主会话。若无待转达的问题或答复，简报进度后结束本轮，无需轮询。",
  };
}

async function shutdownSchedulers(schedulers: Iterable<DagScheduler>): Promise<void> {
  const waitList: Promise<void>[] = [];
  for (const scheduler of schedulers) {
    if (scheduler.hasOwnedActiveRun()) { try { scheduler.pauseRun(); } catch (err) { void err; } }
    waitList.push(scheduler.waitForIdle());
  }
  if (waitList.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { await Promise.race([Promise.allSettled(waitList), new Promise<void>((resolve) => { timer = setTimeout(resolve, 1_500); })]); }
  finally { if (timer) clearTimeout(timer); }
}

function createTurnTracker(pi: any) {
  let turn = 0, wakeup = 0, lastPromptAt = 0, epoch = 0, sawInput = false;
  let reply: ReplyScope | undefined;
  let prompt: { cwd: string; texts: string[] } | undefined;
  let handoff: { cwd: string; runId: string; texts: string[] } | undefined;
  const markHumanTurn = (text: unknown, cwd = process.cwd()) => {
    turn++;
    lastPromptAt = 0;
    handoff = undefined;
    if (prompt?.cwd !== cwd) prompt = { cwd, texts: [] };
    if (typeof text !== "string" || !text.trim()) return;
    lastPromptAt = Date.now();
    prompt.texts.push(text.trim());
    if (prompt.texts.length > 6) prompt.texts = prompt.texts.slice(-6);
  };
  pi.on("input", (ev: any, ctx: any) => {
    sawInput = true;
    reply = undefined;
    if (ev?.source !== "extension") markHumanTurn(ev?.text, ctx?.cwd);
    else lastPromptAt = 0;
  });
  const endAgent = () => {
    reply = undefined;
    sawInput = false;
    lastPromptAt = 0;
  };
  pi.on("agent_end", endAgent);
  return {
    reset() {
      epoch++;
      endAgent();
      prompt = undefined;
      handoff = undefined;
    },
    beforeAgentStart(ev: any, ctx: any, run: RunState | null) {
      if (handoff && (handoff.cwd !== ctx?.cwd || handoff.runId !== run?.runId || run.status === "completed" || run.status === "applied")) handoff = undefined;
      if (ev?.reason !== "prompt") {
        wakeup++;
        lastPromptAt = 0;
        prompt = undefined;
      } else if (!sawInput) markHumanTurn(ev?.prompt, ctx?.cwd);
      else if (reply) return;
      const original = prompt?.cwd === ctx.cwd ? prompt?.texts.at(-1) : undefined;
      const numbered = !!original && /^\d+(?:\s*[,，、;；\n]\s*\d+)+[。.!！]?$/.test(original);
      reply = run && lastPromptAt && original ? {
        runId: run.runId, questions: new Set(runProgress(run).waiting.map(questionKey)), budget: budgetKey(run),
        original, numbered, paused: new Set(),
        clauses: numbered ? original.match(/\d+/g)! : original.split(/[,，;；。\n]/).map(part => part.trim()).filter(Boolean),
      } : undefined;
    },
    currentReply: () => reply,
    getTurnState: () => ({ epoch, turn, lastPromptAt }),
    assistTurnKey: () => `${epoch}:${turn}:${wakeup}`,
    currentPrompts(cwd: string, params?: Record<string, unknown>, previous?: RunState | null) {
      const pending = prompt?.cwd === cwd ? prompt.texts : [];
      const count = pending.length;
      const turns = params?.briefTurns;
      if (turns !== undefined && (typeof turns !== "number" || !Number.isInteger(turns) || turns < 1)) {
        throw new Error("briefTurns 必须为正整数，省略或超出条数时使用全部待交接原话。");
      }
      const restart = previous && (previous.status === "failed" || previous.status === "cancelled");
      const texts = restart && handoff?.cwd === cwd && handoff.runId === previous.runId ? handoff.texts : pending;
      const humanPrompts = texts.slice(turns === undefined ? 0 : -turns);
      const consume = (runId?: string) => {
        pending.splice(0, count);
        if (!runId) handoff = undefined;
        else if (previous !== undefined) handoff = { cwd, runId, texts: humanPrompts };
      };
      return { humanPrompts, consume };
    },
  };
}

function createExtensionRuntimeCaches() {
  const schedulers = new Map<string, DagScheduler>();
  const shownMaintenanceHints = new Map<string, string>();
  const gitRootCache = new Map<string, string>();
  const canWriteCache = new Map<string, boolean>();
  const canWriteInDir = (cwd: string): boolean => {
    const abs = path.resolve(cwd);
    if (!canWriteCache.has(abs)) canWriteCache.set(abs, probeWorkspace(abs).canWrite);
    return canWriteCache.get(abs)!;
  };
  const resolveRepoKey = (cwd: string): string => {
    const abs = path.resolve(cwd);
    const cached = gitRootCache.get(abs);
    if (cached && existsSync(path.join(cached, ".git"))) return cached;
    const info = inspectGitRepo(abs);
    if (info.isGit) gitRootCache.set(abs, info.root);
    return info.root || abs;
  };
  const getScheduler = (cwd: string): DagScheduler => {
    const key = resolveRepoKey(cwd);
    let inst = schedulers.get(key);
    if (!inst) { inst = new DagScheduler(); schedulers.set(key, inst); }
    return inst;
  };
  return { schedulers, shownMaintenanceHints, canWriteInDir, resolveRepoKey, getScheduler };
}

export default function railsExtension(pi: any): void {
  if (isRecursiveExtensionReentry(pi)) return;

  const { schedulers, shownMaintenanceHints, canWriteInDir, resolveRepoKey, getScheduler } = createExtensionRuntimeCaches();
  const toolSurface = createToolSurfaceManager(pi);
  const turns = createTurnTracker(pi);

  const loadSettings = (ctx: any, cwd: string, isProjectTrusted = resolveProjectTrust(ctx, cwd)) => loadRailsSettings({ cwd, isProjectTrusted });

  const syncSessionSurface = async (ctx: any, resetHint: boolean) => {
    const cwd = ctx?.cwd ?? process.cwd(), repoKey = resolveRepoKey(cwd);
    if (resetHint) {
      shownMaintenanceHints.delete(repoKey);
      turns.reset();
    }
    const settings = loadSettings(ctx, cwd);
    const scheduler = getScheduler(cwd);
    const run = scheduler.hydrate(cwd);
    syncHostStatusUi(ctx, settings.mode, run, { coldStart: resetHint && !scheduler.hasOwnedActiveRun() });
    await toolSurface(settings.mode, runNeedsDeliveryTools(run), ctx);
    return { cwd, repoKey, settings, run };
  };

  const assistGuard = createAssistDelegationGuard(pi, cwd => runNeedsDeliveryTools(getScheduler(cwd).getRun()));
  const bindings = {
    pi, getScheduler, resolveRepoRoot: resolveRepoKey, resolveTrust: resolveProjectTrust, loadSettings,
    getTurnState: turns.getTurnState, currentPrompts: turns.currentPrompts, currentReply: turns.currentReply,
  };
  registerHarnessTools(bindings);
  registerDiagnosticCommands(bindings);

  for (const event of ["session_start", "session_switch", "session_branch"]) {
    pi.on(event, async (_ev: any, ctx: any) => { await syncSessionSurface(ctx, true); });
  }
  for (const event of ["tool_call", "tool_result"]) pi.on(event, (ev: any, ctx: any) => {
    const cwd = ctx?.cwd ?? process.cwd();
    const trusted = resolveProjectTrust(ctx, cwd);
    const settings = loadSettings(ctx, cwd, trusted);
    if (settings.mode === "off") return undefined;
    if (event === "tool_result") {
      if (settings.mode === "assist") return assistGuard.afterToolResult(turns.assistTurnKey(), ev, cwd, () => canWriteInDir(cwd));
      return;
    }
    const waitBlock = guardActiveRunWaitPoll(ev, getScheduler(cwd));
    if (waitBlock) return waitBlock;
    const name = ev?.toolName;
    const readOnly = !name || name === "wait" || HARNESS_TOOL_SET.has(name) || isHostReadOnlyTool(pi, name);
    if (!readOnly) {
      const blocked = guardDirectWrite(ev, cwd, resolveRepoKey(cwd), trusted);
      if (blocked) return blocked;
      if (settings.mode === "strict_coordinator") return { block: true, reason: `本次 ${name} 已拦截，未执行。严格总控模式下主会话只允许读取和调度。核查请用 read、grep 等原生只读工具，写入或外部操作交由 dag_run 执行。` };
    }
    if (settings.mode !== "assist") return;
    return assistGuard.beforeToolCall(turns.assistTurnKey(), ev, cwd, () => canWriteInDir(cwd));
  });

  pi.on("before_agent_start", async (ev: any, ctx: any) => {
    const { repoKey, settings, run } = await syncSessionSurface(ctx, false);
    turns.beforeAgentStart(ev, ctx, run);
    if (settings.mode === "off") {
      const stripped = injectPlaybookOnce(ev?.systemPrompt, null);
      return stripped !== ev?.systemPrompt ? { systemPrompt: stripped } : undefined;
    }
    let onceHint: string | null = null;
    try {
      const rawHint = summarizeKnowledgeMaintenanceHint(auditProjectKnowledgeCached(repoKey), { includeMissingAgents: false });
      if (rawHint && shownMaintenanceHints.get(repoKey) !== rawHint) { shownMaintenanceHints.set(repoKey, rawHint); onceHint = rawHint; }
    } catch (err) { void err; }
    const block = buildPlaybookBlock(settings.mode, run, onceHint, findProjectSpecPath(repoKey));
    const nextPrompt = injectPlaybookOnce(ev?.systemPrompt, block);
    return nextPrompt !== ev?.systemPrompt ? { systemPrompt: nextPrompt } : undefined;
  });

  pi.on("session_shutdown", async (_ev: any, ctx: any) => {
    syncHostStatusUi(ctx, "off", null);
    await shutdownSchedulers(schedulers.values());
  });
}
