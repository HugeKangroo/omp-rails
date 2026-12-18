import { existsSync } from "node:fs";
import path from "node:path";
import { createContextEconomyTracker } from "./core/context-economy.ts";
import { runProgress } from "./core/deliverable.ts";
import { collectSensitiveGovernance, findProjectSpecPath, loadProjectDocSyncRules } from "./core/doc-governance.ts";
import { normalizeRelPath, normalizeSessionId, resolveSafeTargetRealpath, safeRealpath } from "./core/paths.ts";
import { isHostReadOnlyTool, loadRailsSettings } from "./core/settings.ts";
import { extractDirectWritePaths, isHarnessToolCall, isUnexecutedToolResult } from "./core/tool-observation.ts";
import type { RailsSettings, RunState } from "./core/types.ts";
import { buildPlaybookBlock, DELIVERY_ONLY_TOOL_NAMES, HARNESS_TOOL_NAMES, injectPlaybookOnce } from "./host/playbook.ts";
import { questionKey, registerDiagnosticCommands, syncHostStatusUi } from "./host/status-ui.ts";
import { buildRuntime, registerHarnessTools, type ReplyScope, type ToolBindingDeps } from "./host/tools.ts";
import { DagScheduler, runNeedsDeliveryTools } from "./runner/dag-scheduler.ts";
import { isRailsManagedChild, isRecursiveExtensionReentry } from "./runner/step-executor.ts";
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
    reason: `本次修改已拦截，未执行。受保护文件（${[...sensitive].join(", ")}）须由主会话通过 dag_run 隔离修改，预览并经用户确认后写回，勿直接覆写。`,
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

function resolveSessionId(ctx: any): string | undefined {
  const sm = ctx?.sessionManager;
  const file = typeof sm?.getSessionFile === "function" ? sm.getSessionFile() : undefined;
  if (typeof file !== "string" || !file.trim()) return undefined;
  const id = typeof sm?.getSessionId === "function" ? sm.getSessionId() : undefined;
  return normalizeSessionId(typeof id === "string" ? id : undefined);
}

const INTERNAL_RUN_STATE_RE = /(?:^|[\s"'`=:/\\])\.omp-rails\/(?:runs|active-run\.(?:json|lock))(?:$|[\s"'`:/\\;,)])/;
const INTERNAL_WORKSPACE_RE = /(?:^|[\s"'`=:/\\])(?:\.omp-rails\/worktrees|\.omp\/rails-workspaces)(?:$|[\s"'`:/\\;,)])/;
const NON_FS_TOOLS = new Set(["ask", "web_search", "todo", "todo_write", "wait"]);
const PATH_INSPECT_TOOLS = new Set(["read", "grep", "glob", "find", "ls", "view_file", "list_dir", "lsp", "ast_grep"]);
const PATH_FIELD_KEYS = ["path", "file_path", "dir", "cwd", "directory", "root", "paths", "files"] as const;

function collectRunIsolationRoots(run: RunState): string[] {
  const roots = new Set<string>();
  for (const dir of [run.candidateWorktree, run.workspaceCacheDir, ...run.steps.map((s) => s.worktreePath)]) {
    if (typeof dir === "string" && dir.trim()) roots.add(dir.trim());
  }
  return [...roots];
}

function extractIsolationProbeText(pi: any, ev: any): string {
  const name = String(ev?.toolName ?? ""), low = name.toLowerCase();
  if (NON_FS_TOOLS.has(low)) return "";
  const inp = ev?.input;
  if ((PATH_INSPECT_TOOLS.has(low) || isHostReadOnlyTool(pi, name)) && inp && typeof inp === "object" && !Array.isArray(inp)) {
    const fields = PATH_FIELD_KEYS.map((k) => (inp as Record<string, unknown>)[k]).filter((v) => v !== undefined);
    return fields.length ? JSON.stringify(fields) : "";
  }
  return typeof inp === "string" ? inp : JSON.stringify(inp ?? "");
}

function guardInternalIsolationAccess(pi: any, ev: any, run: RunState | null): { block: true; reason: string } | undefined {
  if (!run || !runNeedsDeliveryTools(run)) return undefined;
  const raw = extractIsolationProbeText(pi, ev);
  if (!raw) return undefined;
  if (INTERNAL_RUN_STATE_RE.test(raw)) {
    return {
      block: true,
      reason: "本次操作已拦截，未执行。禁止主会话直接读取或改写插件内部运行状态文件（.omp-rails/runs）；查看状态请用 dag_control。",
    };
  }
  const name = String(ev?.toolName ?? "");
  if (name && isHostReadOnlyTool(pi, name)) return undefined;
  if (!INTERNAL_WORKSPACE_RE.test(raw) && !collectRunIsolationRoots(run).some((dir) => raw.includes(dir))) return undefined;
  return {
    block: true,
    reason: "本次操作已拦截，未执行。禁止主会话直接改写或通过命令复制隔离工作区文件；写回必须经 dag_apply 取得确认。",
  };
}

async function shutdownSchedulers(schedulers: Iterable<DagScheduler>): Promise<void> {
  const waitList: Promise<void>[] = [];
  for (const scheduler of schedulers) {
    if (scheduler.hasOwnedActiveRun()) { try { scheduler.pauseRun(undefined, true); } catch (err) { void err; } }
    waitList.push(scheduler.waitForIdle());
  }
  if (waitList.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { await Promise.race([Promise.allSettled(waitList), new Promise<void>((resolve) => { timer = setTimeout(resolve, 1_500); })]); }
  finally { if (timer) clearTimeout(timer); }
}

function extractAskHumanAnswers(ev: any): string[] {
  if (String(ev?.toolName ?? "").toLowerCase() !== "ask" || ev?.isError === true) return [];
  const details = ev?.details && typeof ev.details === "object" && !Array.isArray(ev.details) ? ev.details as Record<string, unknown> : undefined;
  if (!details || isUnexecutedToolResult(details) || details.timedOut === true || !Array.isArray(details.answers)) return [];
  const out: string[] = [];
  const pushClean = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const cleaned = raw.trim().replace(/^(?:Other|其他)\s*[:：]\s*/i, "").trim();
    if (cleaned) out.push(cleaned);
  };
  for (const item of details.answers) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.timedOut === true) continue;
    if (typeof rec.answer === "string") pushClean(rec.answer);
    else {
      if (Array.isArray(rec.selectedOptions)) for (const opt of rec.selectedOptions) pushClean(opt);
      pushClean(rec.customInput);
    }
  }
  if (Array.isArray(details.notes)) {
    for (const note of details.notes) if (note && typeof note === "object") pushClean((note as Record<string, unknown>).text);
  }
  return out;
}

function buildReplyScope(run: RunState | null, hasHumanInput: boolean, prior?: ReplyScope): ReplyScope | undefined {
  if (!run || !hasHumanInput) return undefined;
  return {
    runId: run.runId,
    questions: new Set(runProgress(run).waiting.map(questionKey)),
    paused: prior?.runId === run.runId ? new Set(prior.paused) : new Set(),
  };
}

function createTurnTracker(pi: any, onAgentEnd?: () => void) {
  let turn = 0, lastPromptAt = 0, epoch = 0, sawInput = false;
  let reply: ReplyScope | undefined;
  let prompt: { cwd: string; texts: string[] } | undefined;
  let handoff: { cwd: string; runId: string; texts: string[] } | undefined;
  const markHumanTurn = (text: unknown, cwd = process.cwd(), advanceTurn = true) => {
    if (advanceTurn) turn++;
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
    onAgentEnd?.();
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
        lastPromptAt = 0;
        prompt = undefined;
      } else if (!sawInput) markHumanTurn(ev?.prompt, ctx?.cwd);
      else if (reply) return;
      reply = buildReplyScope(run, Boolean(lastPromptAt));
    },
    recordAskReply(answers: readonly string[], cwd = process.cwd(), run: RunState | null = null) {
      const cleaned = answers.map((a) => a.trim()).filter(Boolean);
      if (!cleaned.length) return;
      markHumanTurn(cleaned.join("\n"), cwd, false);
      reply = buildReplyScope(run, true, reply);
    },
    currentReply: () => reply,
    isRetryContinuation: (ev: any) => !sawInput && ev?.reason === undefined && ev?.prompt === "",
    getTurnState: () => ({ epoch, turn, lastPromptAt }),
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
  const gitRootCache = new Map<string, string>();
  const resolveRepoKey = (cwd: string): string => {
    const abs = path.resolve(cwd);
    const cached = gitRootCache.get(abs);
    if (cached && existsSync(path.join(cached, ".git"))) return cached;
    const info = inspectGitRepo(abs);
    if (info.isGit) gitRootCache.set(abs, info.root);
    return info.root || abs;
  };
  const scopeKeyOf = (cwd: string, ctx?: any): string => {
    const repoKey = resolveRepoKey(cwd), sid = resolveSessionId(ctx);
    return sid ? `${repoKey}::${sid}` : repoKey;
  };
  const getScheduler = (cwd: string, ctx?: any): DagScheduler => {
    const sid = resolveSessionId(ctx), key = scopeKeyOf(cwd, ctx);
    let inst = schedulers.get(key);
    if (!inst) { inst = new DagScheduler(sid); schedulers.set(key, inst); }
    return inst;
  };
  return { schedulers, resolveRepoKey, getScheduler };
}

async function autoResumeIfInterrupted(
  bindings: ToolBindingDeps, ctx: any, cwd: string, settings: RailsSettings, run: RunState | null,
): Promise<RunState | null> {
  if (!run || run.status !== "paused" || !run.interrupted || settings.mode === "off") return run;
  const scheduler = bindings.getScheduler(cwd, ctx);
  if (scheduler.hasOwnedActiveRun()) return run;
  try {
    const resumed = await scheduler.resumeRun(buildRuntime(bindings, ctx).runtime, true);
    syncHostStatusUi(ctx, settings.mode, resumed);
    return resumed;
  } catch (err) { void err; return run; }
}

const isRestoreCliLaunch = () => process.argv.some((a) => a === "--restore" || a.startsWith("--restore="));

function registerMainToolHooks(
  pi: any,
  deps: {
    resolveRepoKey: (cwd: string) => string;
    getScheduler: (cwd: string, ctx?: any) => DagScheduler;
    loadSettings: (ctx: any, cwd: string, trusted?: boolean) => RailsSettings;
    turns: ReturnType<typeof createTurnTracker>;
    contextEconomy: ReturnType<typeof createContextEconomyTracker>;
  },
): void {
  for (const event of ["tool_call", "tool_result"]) pi.on(event, (ev: any, ctx: any) => {
    const cwd = ctx?.cwd ?? process.cwd(), repoRoot = deps.resolveRepoKey(cwd);
    const trusted = resolveProjectTrust(ctx, cwd);
    const settings = deps.loadSettings(ctx, cwd, trusted);
    const name = ev?.toolName;
    const harnessCall = Boolean(name && isHarnessToolCall(name, ev));
    if (event === "tool_result") {
      if (settings.mode !== "off") deps.contextEconomy.onToolResult(ev, harnessCall);
      const askAnswers = extractAskHumanAnswers(ev);
      if (askAnswers.length) deps.turns.recordAskReply(askAnswers, cwd, deps.getScheduler(cwd, ctx).getRun());
      return;
    }
    if (settings.mode === "off") return undefined;
    const scheduler = deps.getScheduler(cwd, ctx);
    if (!harnessCall) {
      const isoBlock = guardInternalIsolationAccess(pi, ev, scheduler.getRun());
      if (isoBlock) return isoBlock;
    }
    const readOnly = !name || name === "wait" || harnessCall || isHostReadOnlyTool(pi, name);
    if (!readOnly) {
      const blocked = guardDirectWrite(ev, cwd, repoRoot, trusted);
      if (blocked) return blocked;
      if (settings.mode === "strict_coordinator") {
        return {
          block: true,
          reason: `本次 ${name} 已拦截，未执行。严格总控模式下主会话只允许读取和调度。核查请用 read、grep 等原生只读工具，写入或外部操作交由 dag_run 执行。`,
        };
      }
    }
    return undefined;
  });
}

export default function railsExtension(pi: any): void {
  if (isRailsManagedChild(pi)) return;
  const { schedulers, resolveRepoKey, getScheduler } = createExtensionRuntimeCaches();
  const loadSettings = (ctx: any, cwd: string, isProjectTrusted = resolveProjectTrust(ctx, cwd)) => loadRailsSettings({ cwd, isProjectTrusted });

  if (isRecursiveExtensionReentry(pi)) {
    pi.on("tool_call", (ev: any, ctx: any) => {
      const cwd = ctx?.cwd ?? process.cwd(), repoRoot = resolveRepoKey(cwd);
      const trusted = resolveProjectTrust(ctx, cwd);
      if (loadSettings(ctx, cwd, trusted).mode === "off") return undefined;
      const name = ev?.toolName;
      if (!name || isHostReadOnlyTool(pi, name)) return undefined;
      return guardDirectWrite(ev, cwd, repoRoot, trusted);
    });
    return;
  }

  const toolSurface = createToolSurfaceManager(pi);
  const contextEconomy = createContextEconomyTracker();
  const turns = createTurnTracker(pi, () => contextEconomy.onTurnEnd());

  const syncSessionSurface = async (ctx: any, resetTurn: boolean) => {
    const cwd = ctx?.cwd ?? process.cwd(), repoKey = resolveRepoKey(cwd);
    if (resetTurn) { turns.reset(); contextEconomy.reset(); }
    const settings = loadSettings(ctx, cwd);
    const scheduler = getScheduler(cwd, ctx);
    const run = scheduler.hydrate(cwd);
    syncHostStatusUi(ctx, settings.mode, run);
    await toolSurface(settings.mode, runNeedsDeliveryTools(run), ctx);
    return { cwd, repoKey, settings, run };
  };

  const bindings: ToolBindingDeps = {
    pi, sessionNonce: crypto.randomUUID(), getScheduler, resolveRepoRoot: resolveRepoKey, resolveSessionId,
    resolveTrust: resolveProjectTrust, loadSettings,
    getTurnState: turns.getTurnState, currentPrompts: turns.currentPrompts, currentReply: turns.currentReply,
  };
  registerHarnessTools(bindings);
  registerDiagnosticCommands(pi, getScheduler, resolveRepoKey, (ctx) => buildRuntime(bindings, ctx));

  for (const event of ["session_start", "session_switch", "session_branch"]) {
    pi.on(event, async (_ev: any, ctx: any) => {
      const { cwd, settings, run } = await syncSessionSurface(ctx, true);
      if (event === "session_start" && ctx?.hasUI === true && isRestoreCliLaunch()) await autoResumeIfInterrupted(bindings, ctx, cwd, settings, run);
    });
  }
  registerMainToolHooks(pi, { resolveRepoKey, getScheduler, loadSettings, turns, contextEconomy });

  pi.on("context", (ev: any, ctx: any) => {
    const cwd = ctx?.cwd ?? process.cwd();
    if (loadSettings(ctx, cwd).mode === "off") return undefined;
    return contextEconomy.attachContextMeter(ev?.messages, ctx);
  });

  pi.on("before_agent_start", async (ev: any, ctx: any) => {
    let { cwd, repoKey, settings, run } = await syncSessionSurface(ctx, false);
    const isRetry = turns.isRetryContinuation(ev);
    turns.beforeAgentStart(ev, ctx, run);
    if (isRetry) run = await autoResumeIfInterrupted(bindings, ctx, cwd, settings, run);
    if (settings.mode === "off") {
      const stripped = injectPlaybookOnce(ev?.systemPrompt, null);
      return stripped !== ev?.systemPrompt ? { systemPrompt: stripped } : undefined;
    }
    contextEconomy.onTurnStart(ctx);
    const block = buildPlaybookBlock(settings.mode, run, null, findProjectSpecPath(repoKey));
    const nextPrompt = injectPlaybookOnce(ev?.systemPrompt, block);
    return nextPrompt !== ev?.systemPrompt ? { systemPrompt: nextPrompt } : undefined;
  });

  pi.on("session_shutdown", async (_ev: any, ctx: any) => {
    syncHostStatusUi(ctx, "off", null);
    await shutdownSchedulers(schedulers.values());
  });
}
