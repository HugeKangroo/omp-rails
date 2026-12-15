import { existsSync } from "node:fs";
import path from "node:path";
import { createAssistDelegationGuard, extractDirectWritePaths } from "./core/assist-guard.ts";
import { collectSensitiveGovernance, findProjectSpecPath, loadProjectDocSyncRules } from "./core/doc-governance.ts";
import {
  auditProjectKnowledge, auditProjectKnowledgeCached, formatKnowledgeAuditReport,
  summarizeKnowledgeMaintenanceHint,
} from "./core/knowledge-audit.ts";
import { normalizeRelPath, resolveSafeTargetRealpath, safeRealpath } from "./core/paths.ts";
import { isHostReadOnlyTool, loadRailsSettings } from "./core/settings.ts";
import type { RailsSettings } from "./core/types.ts";
import { buildPlaybookBlock, DELIVERY_ONLY_TOOL_NAMES, HARNESS_TOOL_NAMES, injectPlaybookOnce } from "./host/playbook.ts";
import { formatReadOnlyDagSummary, syncHostStatusUi } from "./host/status-ui.ts";
import { registerHarnessTools } from "./host/tools.ts";
import { DagScheduler, runNeedsDeliveryTools } from "./runner/dag-scheduler.ts";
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

function guardAssistSensitiveWrite(pi: any, ev: any, cwd: string, repoRoot: string, trusted: boolean): { block: true; reason: string } | undefined {
  const toolName = String(ev?.toolName ?? "");
  if (!toolName || HARNESS_TOOL_SET.has(toolName) || isHostReadOnlyTool(pi, toolName)) return undefined;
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
  const blocked = [...sensitive];
  if (blocked.length === 0) return undefined;
  return {
    block: true,
    reason: `受保护的规范/需求/技能文件 (${blocked.join(", ")}) 不能在主会话直接修改，请改用 dag_run 隔离校验后交付（bash 中可直接执行：dag_run -j '{"goal":"...","template":"implement"}'）；切勿改用 bash 直接覆写文件。`,
  };
}

function createToolSurfaceManager(pi: any) {
  let strictBaselineTools: string[] | null = null;
  const apply = async (mode: RailsSettings["mode"], keepDeliveryTools: boolean): Promise<boolean> => {
    if (typeof pi?.setActiveTools !== "function" || typeof pi?.getActiveTools !== "function") return false;
    try {
      const active: string[] = Array.isArray(pi.getActiveTools()) ? pi.getActiveTools() : [];
      const native = active.filter(t => !HARNESS_TOOL_SET.has(t));
      const strict = mode === "strict_coordinator";
      if (strict) strictBaselineTools ??= native;
      const base = strict ? native.filter(t => t !== "wait" && isHostReadOnlyTool(pi, t)) : [...(strictBaselineTools ?? []), ...native];
      const whenOff = keepDeliveryTools ? DELIVERY_ONLY_TOOL_NAMES : [];
      const next = [...new Set([...base, ...(mode === "off" ? whenOff : HARNESS_TOOL_NAMES)])];
      const changed = !sameToolSet(active, next);
      if (changed) await pi.setActiveTools(next);
      if (!strict) strictBaselineTools = null;
      return changed;
    } catch (err) { void err; return false; }
  };
  return { apply, resetBaseline: () => { strictBaselineTools = null; } };
}

function registerDiagnosticCommands(
  pi: any,
  getScheduler: (cwd: string) => DagScheduler,
  resolveRepoRoot: (cwd: string) => string,
): void {
  const register = (name: string, description: string, report: (cwd: string) => string) => pi.registerCommand(name, {
    description,
    handler: async (_args: string, ctx: any) => {
      const text = report(ctx?.cwd ?? process.cwd());
      if (ctx?.ui?.notify) ctx.ui.notify(text, "info");
      else console.log(text);
    },
  });
  register("dag", "查看当前项目后台任务计划的只读进度摘要（日常直接自然语言对话即可）",
    cwd => formatReadOnlyDagSummary(getScheduler(cwd).hydrate(cwd)));
  register("audit", "执行零成本项目知识库只读体检（AGENTS.md / SPEC.md 与活文档膨胀 / 死链 / .omp/skills / .omp/agents）",
    cwd => formatKnowledgeAuditReport(auditProjectKnowledge(resolveRepoRoot(cwd))));
}

function guardActiveRunWaitPoll(ev: any, scheduler: DagScheduler): { block: true; reason: string } | undefined {
  if (String(ev?.toolName ?? "").toLowerCase() !== "wait" || !scheduler.hasOwnedActiveRun()) return undefined;
  const run = scheduler.getRun(), runId = run?.runId ?? "";
  const hubIds = new Set<string>(run ? run.steps.flatMap((s) => (s.agentHubId ? [s.agentHubId] : [])) : []);
  const ids = Array.isArray(ev?.input?.ids) ? ev.input.ids : (Array.isArray(ev?.input?.jobs) ? ev.input.jobs : []);
  if (ids.length > 0 && !ids.some((id: unknown) => typeof id === "string" && (hubIds.has(id) || (Boolean(runId) && id.includes(runId))))) return undefined;
  return {
    block: true,
    reason: "后台任务由 omp-rails 托管并会在完成或需要拍板时自动唤醒，禁止调用 wait 阻塞轮询；请用 1–2 句人话告知用户进展并立即结束本轮。",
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
  let prompt: { cwd: string; texts: string[] } | undefined;
  const markHumanTurn = (text: unknown, cwd = process.cwd()) => {
    turn++;
    lastPromptAt = Date.now();
    if (prompt?.cwd !== cwd) prompt = { cwd, texts: [] };
    if (typeof text !== "string" || !text.trim()) return;
    prompt.texts.push(text.trim());
    if (prompt.texts.length > 6) prompt.texts = prompt.texts.slice(-6);
  };
  pi.on("input", (ev: any, ctx: any) => {
    sawInput = true;
    if (ev?.source !== "extension") markHumanTurn(ev?.text, ctx?.cwd);
  });
  return {
    reset() {
      epoch++;
      prompt = undefined;
      sawInput = false;
    },
    beforeAgentStart(ev: any, ctx: any) {
      if (ev?.reason !== "prompt") {
        wakeup++;
        prompt = undefined;
      } else if (!sawInput) markHumanTurn(ev?.prompt, ctx?.cwd);
      sawInput = false;
    },
    getTurnState: () => ({ epoch, turn, lastPromptAt }),
    assistTurnKey: () => `${epoch}:${turn}:${wakeup}`,
    currentPrompts(cwd: string, params?: Record<string, unknown>) {
      const texts = prompt?.cwd === cwd ? prompt.texts : [];
      const count = texts.length;
      const turns = params?.briefTurns ?? (params && count > 1 ? 0 : 1);
      if (typeof turns !== "number" || !Number.isInteger(turns) || turns < 1 || turns > Math.max(count, 1)) {
        throw new Error(`有 ${count} 条待选用户原话。请自行重试并传 briefTurns 指定本次委托连续的最后几轮，普通澄清传 2，前文无关传 1，无需询问用户。`);
      }
      return { humanPrompts: texts.slice(-turns), consume: () => texts.splice(0, count) };
    },
  };
}

export default function railsExtension(pi: any): void {
  if (isRecursiveExtensionReentry(pi)) return;

  const schedulers = new Map<string, DagScheduler>();
  const shownMaintenanceHints = new Map<string, string>();
  const gitRootCache = new Map<string, string>();
  const toolSurface = createToolSurfaceManager(pi);
  const turns = createTurnTracker(pi);
  const assistGuard = createAssistDelegationGuard(pi);
  const canWriteCache = new Map<string, boolean>();
  const canWriteInDir = (cwd: string): boolean => {
    const abs = path.resolve(cwd);
    const hit = canWriteCache.get(abs);
    if (hit !== undefined) return hit;
    const ok = probeWorkspace(abs).canWrite;
    canWriteCache.set(abs, ok);
    return ok;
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

  const loadSettings = (_ctx: any, cwd: string, isTrusted: boolean): RailsSettings =>
    loadRailsSettings({ cwd, isProjectTrusted: isTrusted });

  const syncSessionSurface = async (ctx: any, resetHint: boolean) => {
    const cwd = ctx?.cwd ?? process.cwd(), repoKey = resolveRepoKey(cwd);
    if (resetHint) {
      shownMaintenanceHints.delete(repoKey);
      toolSurface.resetBaseline();
      turns.reset();
    }
    const settings = loadSettings(ctx, cwd, resolveProjectTrust(ctx, cwd));
    const run = getScheduler(cwd).hydrate(cwd);
    syncHostStatusUi(ctx, settings.mode, run);
    await toolSurface.apply(settings.mode, runNeedsDeliveryTools(run));
    return { cwd, repoKey, settings, run };
  };

  registerHarnessTools({
    pi, getScheduler, resolveRepoRoot: resolveRepoKey, resolveTrust: resolveProjectTrust, loadSettings,
    getTurnState: turns.getTurnState, currentPrompts: turns.currentPrompts,
  });
  registerDiagnosticCommands(pi, getScheduler, resolveRepoKey);

  for (const event of ["session_start", "session_switch", "session_branch"]) {
    pi.on(event, async (_ev: any, ctx: any) => { await syncSessionSurface(ctx, true); });
  }
  pi.on("tool_call", (ev: any, ctx: any) => {
    const cwd = ctx?.cwd ?? process.cwd();
    const trusted = resolveProjectTrust(ctx, cwd);
    const settings = loadSettings(ctx, cwd, trusted);
    if (settings.mode === "off") return undefined;
    const waitBlock = guardActiveRunWaitPoll(ev, getScheduler(cwd));
    if (waitBlock) return waitBlock;
    if (settings.mode !== "assist") return undefined;
    const sensBlock = guardAssistSensitiveWrite(pi, ev, cwd, resolveRepoKey(cwd), trusted);
    if (sensBlock) return sensBlock;
    return assistGuard.beforeToolCall(turns.assistTurnKey(), ev, cwd, () => canWriteInDir(cwd));
  });

  pi.on("tool_result", (ev: any, ctx: any) => {
    const cwd = ctx?.cwd ?? process.cwd();
    const settings = loadSettings(ctx, cwd, resolveProjectTrust(ctx, cwd));
    if (settings.mode !== "assist") return undefined;
    return assistGuard.afterToolResult(turns.assistTurnKey(), ev, cwd, () => canWriteInDir(cwd));
  });

  pi.on("before_agent_start", async (ev: any, ctx: any) => {
    turns.beforeAgentStart(ev, ctx);
    const { repoKey, settings, run } = await syncSessionSurface(ctx, false);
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
