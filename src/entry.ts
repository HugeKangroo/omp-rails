import { existsSync } from "node:fs";
import path from "node:path";
import { appendTailBlocksToMessages } from "./core/context-economy.ts";
import { runProgress } from "./core/deliverable.ts";
import { findProjectSpecPath, loadProjectImmutablePaths } from "./core/doc-governance.ts";
import { normalizeSessionId } from "./core/paths.ts";
import {
  evaluateToolPolicy, fallbackReadOnlyAgentNames, isGitStageOrCommitCommand, isHarnessToolCall,
  isMainVisibleTool, resolveReadOnlyAgentNames, type PolicyDecision,
} from "./core/policy.ts";
import { ensureRailsModelTags, loadRailsSettings } from "./core/settings.ts";
import { extractAskHumanAnswers, extractContentText } from "./core/tool-observation.ts";
import { HARNESS_TOOL_NAMES, HARNESS_TOOL_SET, isGuidedMode, usesRailsPrompt, type RailsSettings, type RunState } from "./core/types.ts";
import { createDirectModeController } from "./host/approval.ts";
import {
  buildDynamicRunStateBlock, buildStaticPlaybookBlock, DELIVERY_ONLY_TOOL_NAMES, detectHostPromptAnchorDrift,
  isWakeupTailMessage, reconcileHostSystemPrompt,
} from "./host/playbook.ts";
import { bindInterruptedRetryKey, questionKey, registerDiagnosticCommands, syncHostStatusUi } from "./host/status-ui.ts";
import { buildRuntime, registerHarnessTools, type ReplyScope, type ToolBindingDeps } from "./host/tools.ts";
import { DagScheduler } from "./runner/dag-scheduler.ts";
import { runNeedsDeliveryTools } from "./runner/run-store.ts";
import { isRailsManagedChild, isRecursiveExtensionReentry } from "./runner/step-executor.ts";
import { ensureWorktreeExcluded, inspectGitRepo } from "./runner/worktree.ts";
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
function dispatchPolicyDecision(decision: PolicyDecision): { block: true; reason: string } | undefined {
  return decision.action === "block" ? { block: true, reason: decision.reason } : undefined;
}
function createToolSurfaceManager(pi: any) {
  let prior: { cwd: string; mode: RailsSettings["mode"]; baseline: string[]; applied: string[] } | undefined;
  return async (mode: RailsSettings["mode"], keepDeliveryTools: boolean, ctx: any, directActive = false) => {
    if (typeof pi?.setActiveTools !== "function" || typeof pi?.getActiveTools !== "function") return false;
    try {
      const active: string[] = pi.getActiveTools();
      const layered = mode === "strict_coordinator" || (isGuidedMode(mode) && !directActive);
      const cwd = ctx?.cwd ?? process.cwd();
      const retained = prior && prior.cwd === cwd && sameToolSet(active, prior.applied) ? prior : undefined;
      if (layered && retained && retained.mode === mode) return;
      const baseline = retained?.baseline ?? active.filter(t => !HARNESS_TOOL_SET.has(t));
      const visible = layered ? baseline.filter(t => isMainVisibleTool(pi, t, mode)) : baseline;
      const whenOff = keepDeliveryTools ? DELIVERY_ONLY_TOOL_NAMES : [];
      const next = [...new Set([...visible, ...(mode === "off" ? whenOff : HARNESS_TOOL_NAMES)])];
      if (!sameToolSet(active, next)) await pi.setActiveTools(next);
      prior = layered ? { cwd, mode, baseline, applied: [...pi.getActiveTools()] } : undefined;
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
function buildReplyScope(run: RunState | null, hasHumanInput: boolean, prior?: ReplyScope): ReplyScope | undefined {
  if (!run || !hasHumanInput) return undefined;
  return {
    runId: run.runId,
    questions: new Set(runProgress(run).waiting.map(questionKey)),
    paused: prior?.runId === run.runId ? new Set(prior.paused) : new Set(),
  };
}
function createTurnTracker(pi: any) {
  let turn = 0, lastPromptAt = 0, epoch = 0, sawInput = false, reply: ReplyScope | undefined;
  let prompt: { cwd: string; texts: string[] } | undefined, handoff: { cwd: string; runId: string; texts: string[] } | undefined;
  const markHumanTurn = (text: unknown, cwd = process.cwd(), advanceTurn = true) => {
    if (advanceTurn) turn++;
    lastPromptAt = 0; handoff = undefined;
    if (prompt?.cwd !== cwd) prompt = { cwd, texts: [] };
    if (typeof text !== "string" || !text.trim()) return;
    lastPromptAt = Date.now();
    prompt.texts.push(text.trim());
    if (prompt.texts.length > 6) prompt.texts = prompt.texts.slice(-6);
  };
  pi.on("input", (ev: any, ctx: any) => {
    sawInput = true; reply = undefined;
    if (ev?.source !== "extension") markHumanTurn(ev?.text, ctx?.cwd); else lastPromptAt = 0;
  });
  const endAgent = () => { reply = undefined; sawInput = false; lastPromptAt = 0; };
  pi.on("agent_end", endAgent);
  return {
    reset() { epoch++; endAgent(); prompt = undefined; handoff = undefined; },
    beforeAgentStart(ev: any, ctx: any, run: RunState | null) {
      if (handoff && (handoff.cwd !== ctx?.cwd || handoff.runId !== run?.runId || run.status === "completed" || run.status === "applied")) handoff = undefined;
      if (ev?.reason !== "prompt") { lastPromptAt = 0; prompt = undefined; }
      else if (!sawInput) markHumanTurn(ev?.prompt, ctx?.cwd);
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
      const pending = prompt?.cwd === cwd ? prompt.texts : [], count = pending.length, turns = params?.briefTurns;
      if (turns !== undefined && (typeof turns !== "number" || !Number.isInteger(turns) || turns < 1)) {
        throw new Error("briefTurns 必须为正整数，省略或超出条数时使用全部待交接原话。");
      }
      const restart = previous && (previous.status === "failed" || previous.status === "cancelled");
      const texts = restart && handoff?.cwd === cwd && handoff.runId === previous.runId ? handoff.texts : pending;
      const humanPrompts = texts.slice(turns === undefined ? 0 : -turns);
      const consume = (runId?: string) => {
        pending.splice(0, count);
        if (!runId) handoff = undefined; else if (previous !== undefined) handoff = { cwd, runId, texts: humanPrompts };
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
function attachInterruptedRetryShortcut(
  bindings: ToolBindingDeps, ctx: any, cwd: string,
  loadSettings: (ctx: any, cwd: string) => RailsSettings,
): (() => void) | undefined {
  return bindInterruptedRetryKey(
    bindings.pi, ctx,
    () => {
      if (loadSettings(ctx, cwd).mode === "off" || bindings.getScheduler(cwd, ctx).hasOwnedActiveRun()) return false;
      const cur = bindings.getScheduler(cwd, ctx).hydrate(cwd);
      return Boolean(cur && cur.status === "paused" && cur.interrupted);
    },
    async () => {
      const curSettings = loadSettings(ctx, cwd);
      const resumed = await autoResumeIfInterrupted(bindings, ctx, cwd, curSettings, bindings.getScheduler(cwd, ctx).hydrate(cwd));
      if (resumed && resumed.status !== "paused") ctx?.ui?.notify?.("已按 F5 从中断现场恢复后台任务。", "info");
    },
  );
}
const isRestoreCliLaunch = () => process.argv.some((a) => a === "--restore" || a.startsWith("--restore="));
const isRailsGrandchild = (ctx: any): boolean =>
  [ctx?.agent?.id, ctx?.agent?.parentId].some((v) => typeof v === "string" && v.startsWith("rails-v2-"));
function guardGrandchildTool(pi: any, ev: any, cwd: string, trusted: boolean): { block: true; reason: string } | undefined {
  if (isHarnessToolCall(String(ev?.toolName ?? ""), ev)) {
    return { block: true, reason: "子代理不可调用 dag_* 或 project_audit 调度工具，请直接完成本子任务并汇报。" };
  }
  const immutablePaths = loadProjectImmutablePaths(cwd, trusted);
  return dispatchPolicyDecision(evaluateToolPolicy({
    actor: "worker", pi, ev, cwd, repoRoot: cwd, trusted, mode: "rails", directActive: true, stepMode: "write", immutablePaths,
  }));
}
function maybeNativeAsyncTaskHint(ev: any, ctx: any, deps: { isDirectActive: () => boolean; loadSettings: (ctx: any, cwd: string, trusted?: boolean) => RailsSettings }, cwd: string) {
  if (ctx?.agent?.kind === "sub" || ev?.toolName !== "task" || ev?.isError === true || deps.isDirectActive() || !Array.isArray(ev?.content)) return undefined;
  if (deps.loadSettings(ctx, cwd).mode !== "native_prompt") return undefined;
  const det = ev?.details as { async?: unknown; jobId?: unknown; jobs?: unknown[] } | undefined;
  const isAsync = Boolean(det?.async || det?.jobId || det?.jobs?.length || /(?:jobs|proc|agent):\/\/|\bwait\b|background/i.test(extractContentText(ev.content)));
  return isAsync ? { content: [...ev.content, { type: "text", text: "\n[后台只读侦察已启动：请勿轮询状态，直接简报并结束本轮，完成后会自动唤醒主会话。]" }] } : undefined;
}
function registerMainToolHooks(
  pi: any,
  deps: {
    resolveRepoKey: (cwd: string) => string; getScheduler: (cwd: string, ctx?: any) => DagScheduler;
    loadSettings: (ctx: any, cwd: string, trusted?: boolean) => RailsSettings; turns: ReturnType<typeof createTurnTracker>;
    isDirectActive: () => boolean; getReadOnlyAgents: (cwd: string, trusted: boolean) => ReadonlySet<string>;
  },
): void {
  for (const event of ["tool_call", "tool_result"]) pi.on(event, (ev: any, ctx: any) => {
    const cwd = ctx?.cwd ?? process.cwd(), repoRoot = deps.resolveRepoKey(cwd), trusted = resolveProjectTrust(ctx, cwd);
    if (event === "tool_result") {
      const askAnswers = extractAskHumanAnswers(ev);
      if (askAnswers.length) deps.turns.recordAskReply(askAnswers, cwd, deps.getScheduler(cwd, ctx).getRun());
      return maybeNativeAsyncTaskHint(ev, ctx, deps, cwd);
    }
    if (isRailsGrandchild(ctx)) return guardGrandchildTool(pi, ev, cwd, trusted);
    const settings = deps.loadSettings(ctx, cwd, trusted);
    if (settings.mode === "off") return undefined;
    const isSubAgent = ctx?.agent?.kind === "sub";
    const scheduler = isSubAgent ? null : deps.getScheduler(cwd, ctx);
    const directActive = isSubAgent || deps.isDirectActive();
    const decision = evaluateToolPolicy({
      actor: isSubAgent ? "recursive" : "main", pi, ev, cwd, repoRoot, trusted, mode: settings.mode,
      directActive, run: scheduler?.getRun(),
      readOnlyAgents: !directActive ? deps.getReadOnlyAgents(cwd, trusted) : undefined,
    });
    const gated = dispatchPolicyDecision(decision);
    if (gated) return gated;
    if (!isSubAgent && ev?.toolName === "bash" && isGitStageOrCommitCommand(ev?.input?.command)
      && existsSync(path.join(repoRoot, ".git")) && existsSync(path.join(repoRoot, ".omp-rails"))) {
      ensureWorktreeExcluded(repoRoot);
    }
    return undefined;
  });
}
function createHostPromptDriftTracker() {
  let warned = false, missing: string[] = [];
  return {
    reset() { warned = false; missing = []; },
    missing: () => missing,
    observe(mode: RailsSettings["mode"], systemPrompt: unknown, ctx: any) {
      if (!usesRailsPrompt(mode)) { missing = []; return; }
      missing = detectHostPromptAnchorDrift(systemPrompt);
      if (missing.length > 0 && !warned) {
        warned = true;
        ctx?.ui?.notify?.(
          `检测到 OMP 原生提示词结构已变动（未命中锚点：${missing.join(", ")}），部分主会话提示词治理已安全降级；建议升级 omp-rails 或暂将 mode 切为 native_prompt。`,
          "warning",
        );
      }
    },
  };
}
export default function railsExtension(pi: any): void {
  if (isRailsManagedChild(pi)) return;
  const { schedulers, resolveRepoKey, getScheduler } = createExtensionRuntimeCaches();
  const loadSettings = (ctx: any, cwd: string, isProjectTrusted = resolveProjectTrust(ctx, cwd)) => loadRailsSettings({ cwd, isProjectTrusted });

  if (isRecursiveExtensionReentry(pi)) {
    pi.on("tool_call", (ev: any, ctx: any) => {
      const cwd = ctx?.cwd ?? process.cwd(), repoRoot = resolveRepoKey(cwd), trusted = resolveProjectTrust(ctx, cwd);
      if (isRailsGrandchild(ctx)) return guardGrandchildTool(pi, ev, cwd, trusted);
      const mode = loadSettings(ctx, cwd, trusted).mode;
      return dispatchPolicyDecision(evaluateToolPolicy({ actor: "recursive", pi, ev, cwd, repoRoot, trusted, mode, directActive: true }));
    });
    return;
  }
  let modelTagsSynced = false;
  const toolSurface = createToolSurfaceManager(pi), turns = createTurnTracker(pi);
  const roAgentsCache = new Map<string, ReadonlySet<string>>();
  const roKey = (cwd: string, trusted: boolean) => `${path.resolve(cwd)}::${trusted ? "1" : "0"}`;
  let directMode!: ReturnType<typeof createDirectModeController>;
  const syncSessionSurface = async (ctx: any, resetTurn: boolean) => {
    const cwd = ctx?.cwd ?? process.cwd(), repoKey = resolveRepoKey(cwd), trusted = resolveProjectTrust(ctx, cwd);
    if (resetTurn) { turns.reset(); directMode.reset(); roAgentsCache.clear(); }
    const settings = loadSettings(ctx, cwd, trusted);
    if (!isGuidedMode(settings.mode) && directMode.isActive()) directMode.reset();
    const scheduler = getScheduler(cwd, ctx), run = scheduler.hydrate(cwd), direct = directMode.state();
    if (isGuidedMode(settings.mode) && !direct.active) {
      roAgentsCache.set(roKey(cwd, trusted), await resolveReadOnlyAgentNames(pi, cwd, trusted));
    }
    syncHostStatusUi(ctx, settings.mode, run, { directMode: direct });
    await toolSurface(settings.mode, runNeedsDeliveryTools(run), ctx, direct.active);
    return { cwd, repoKey, settings, run };
  };
  directMode = createDirectModeController({
    resolveTrust: resolveProjectTrust, resolveSessionId,
    loadMode: (ctx, cwd, trusted) => loadSettings(ctx, cwd, trusted).mode,
    syncSurface: (ctx) => syncSessionSurface(ctx, false),
  });
  const bindings: ToolBindingDeps = {
    pi, sessionNonce: crypto.randomUUID(), getScheduler, resolveRepoRoot: resolveRepoKey, resolveSessionId,
    resolveTrust: resolveProjectTrust, loadSettings, directMode,
    getTurnState: turns.getTurnState, currentPrompts: turns.currentPrompts, currentReply: turns.currentReply,
  };
  const promptDrift = createHostPromptDriftTracker();
  registerHarnessTools(bindings);
  registerDiagnosticCommands(pi, getScheduler, resolveRepoKey, (ctx) => buildRuntime(bindings, ctx), directMode, promptDrift.missing);
  let unbindRetryKey: (() => void) | undefined;
  for (const event of ["session_start", "session_switch", "session_branch"]) {
    pi.on(event, async (_ev: any, ctx: any) => {
      if (ctx?.agent?.kind === "sub") return;
      promptDrift.reset(); unbindRetryKey?.();
      if (event === "session_start" && !modelTagsSynced) { modelTagsSynced = true; ensureRailsModelTags(pi); }
      const { cwd, settings, run } = await syncSessionSurface(ctx, true);
      unbindRetryKey = attachInterruptedRetryShortcut(bindings, ctx, cwd, loadSettings);
      if (event === "session_start" && ctx?.hasUI === true && isRestoreCliLaunch()) await autoResumeIfInterrupted(bindings, ctx, cwd, settings, run);
    });
  }
  registerMainToolHooks(pi, {
    resolveRepoKey, getScheduler, loadSettings, turns, isDirectActive: () => directMode.isActive(),
    getReadOnlyAgents: (cwd, trusted) => roAgentsCache.get(roKey(cwd, trusted)) ?? fallbackReadOnlyAgentNames(pi),
  });
  pi.on("context", (ev: any, ctx: any) => {
    if (ctx?.agent?.kind === "sub") return undefined;
    const cwd = ctx?.cwd ?? process.cwd(), mode = loadSettings(ctx, cwd).mode;
    if (mode === "off") return undefined;
    const scheduler = getScheduler(cwd, ctx), run = scheduler.getRun() ?? scheduler.hydrate(cwd), direct = directMode.state();
    const state = buildDynamicRunStateBlock(mode, run, null, direct.active ? (direct.reason ?? "已临时直通") : null, isWakeupTailMessage(ev?.messages));
    return state ? appendTailBlocksToMessages(ev?.messages, [state]) : undefined;
  });
  pi.on("before_agent_start", async (ev: any, ctx: any) => {
    if (ctx?.agent?.kind === "sub") return undefined;
    let { cwd, repoKey, settings, run } = await syncSessionSurface(ctx, false);
    const isRetry = turns.isRetryContinuation(ev);
    turns.beforeAgentStart(ev, ctx, run);
    if (isRetry) run = await autoResumeIfInterrupted(bindings, ctx, cwd, settings, run);
    promptDrift.observe(settings.mode, ev?.systemPrompt, ctx);
    const block = buildStaticPlaybookBlock(settings.mode, findProjectSpecPath(repoKey));
    const nextPrompt = reconcileHostSystemPrompt(ev?.systemPrompt, settings.mode, block);
    return nextPrompt !== ev?.systemPrompt ? { systemPrompt: nextPrompt } : undefined;
  });
  pi.on("session_shutdown", async (_ev: any, ctx: any) => {
    if (ctx?.agent?.kind === "sub") return;
    unbindRetryKey?.(); unbindRetryKey = undefined;
    syncHostStatusUi(ctx, "off", null);
    await shutdownSchedulers(schedulers.values());
  });
}
