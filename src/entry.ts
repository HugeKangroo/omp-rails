import { existsSync } from "node:fs";
import path from "node:path";
import { deriveSubagentGrant } from "./core/capability-grant.ts";
import { appendTailBlocksToMessages } from "./core/context-economy.ts";
import { runProgress } from "./core/deliverable.ts";
import { findProjectSpecPath, loadProjectImmutablePaths } from "./core/doc-governance.ts";
import { listProjectFlowSummaries } from "./core/flow-loader.ts";
import { normalizeSessionId } from "./core/paths.ts";
import { evaluateToolPolicy, fallbackReadOnlyAgentNames, isGitStageOrCommitCommand, isHarnessToolCall,
  isMainVisibleTool, resolveReadOnlyAgentNames, type PolicyDecision } from "./core/policy.ts";
import { resolveHostPoolBudget } from "./core/resource-pool.ts";
import { ensureRailsModelTags, getOmpSettings, loadRailsSettings } from "./core/settings.ts";
import { extractAskHumanAnswers, extractContentText } from "./core/tool-observation.ts";
import { HARNESS_TOOL_NAMES, HARNESS_TOOL_SET, isGuidedMode, usesRailsPrompt, type RailsSettings, type RunState } from "./core/types.ts";
import { createDirectModeController } from "./host/approval.ts";
import { buildDynamicRunStateBlock, buildStaticPlaybookBlock, DELIVERY_ONLY_TOOL_NAMES,
  detectHostPromptAnchorDrift, isWakeupPromptText, isWakeupTailMessage, reconcileHostSystemPrompt } from "./host/playbook.ts";
import { bindInterruptedRetryKey, questionKey, registerDiagnosticCommands, syncHostPoolStatusUi } from "./host/status-ui.ts";
import { shouldPlanWithDistinctBrain } from "./host/tool-apply.ts";
import { buildRuntime, registerHarnessTools, type ReplyScope, type ToolBindingDeps } from "./host/tools.ts";
import { DagScheduler } from "./runner/dag-scheduler.ts";
import { SessionPlanPool } from "./runner/plan-pool.ts";
import { isRunActive } from "./runner/run-lock.ts";
import { runNeedsDeliveryTools } from "./runner/run-store.ts";
import { isRailsManagedChild, isRecursiveExtensionReentry, lookupActiveChildScope, waitWithTimeout } from "./runner/child-scope.ts";
import { promptAndApplyCalibrationUi } from "./runner/pool-calibrate.ts";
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
async function shutdownPools(pools: Iterable<SessionPlanPool>): Promise<void> {
  const list = [...pools];
  if (!list.length) return;
  for (const pool of list) pool.pauseAllInterrupted();
  await waitWithTimeout(Promise.allSettled(list.map((p) => p.waitForIdle())), 1_800);
}
function pauseInactivePools(pools: Map<string, SessionPlanPool>, activeKey: string): void {
  for (const [key, pool] of [...pools.entries()]) {
    if (key === activeKey) continue;
    if (pool.hasOwnedActiveRun()) pool.pauseAllInterrupted();
    else pools.delete(key);
  }
}
function buildReplyScope(runs: readonly RunState[], hasHumanInput: boolean, prior?: ReplyScope): ReplyScope | undefined {
  if (!runs.length || !hasHumanInput) return undefined;
  const primary = runs[0]!;
  const questionsByRun = new Map(runs.map((r) => [r.runId, new Set(runProgress(r).waiting.map(questionKey))]));
  const pausedByRun = new Map(runs.map((r) => {
    const prev = prior?.pausedByRun?.get(r.runId) ?? (prior?.runId === r.runId ? prior.paused : undefined);
    return [r.runId, new Set(prev)];
  }));
  return { runId: primary.runId, questions: questionsByRun.get(primary.runId)!, paused: pausedByRun.get(primary.runId)!, questionsByRun, pausedByRun };
}
function createTurnTracker(pi: any) {
  let turn = 0, lastPromptAt = 0, epoch = 0, sawInput = false, wakeupTurn = false, reply: ReplyScope | undefined;
  let prompt: { cwd: string; texts: string[] } | undefined, handoffs = new Map<string, string[]>();
  const markHumanTurn = (text: unknown, cwd = process.cwd(), advanceTurn = true) => {
    if (advanceTurn) turn++;
    wakeupTurn = false; lastPromptAt = 0; handoffs.clear();
    if (prompt?.cwd !== cwd) prompt = { cwd, texts: [] };
    if (typeof text !== "string" || !text.trim()) return;
    lastPromptAt = Date.now();
    prompt.texts.push(text.trim());
    if (prompt.texts.length > 6) prompt.texts = prompt.texts.slice(-6);
  };
  pi.on("input", (ev: any, ctx: any) => {
    sawInput = true; reply = undefined;
    if (ev?.source !== "extension" && !isWakeupPromptText(ev?.text)) markHumanTurn(ev?.text, ctx?.cwd); else { wakeupTurn = true; lastPromptAt = 0; }
  });
  const endAgent = () => { reply = undefined; sawInput = false; wakeupTurn = false; lastPromptAt = 0; };
  pi.on("agent_end", endAgent);
  return {
    reset() { epoch++; endAgent(); prompt = undefined; handoffs.clear(); },
    syncContextWakeup(isTailWakeup: boolean) { if (isTailWakeup && !lastPromptAt) wakeupTurn = true; },
    beforeAgentStart(ev: any, ctx: any, runs: readonly RunState[]) {
      for (const k of [...handoffs.keys()]) if (!k.startsWith(`${ctx?.cwd}::`)) handoffs.delete(k);
      for (const r of runs) if (r.status === "completed" || r.status === "applied") handoffs.delete(`${ctx?.cwd}::${r.runId}`);
      if (ev?.reason !== "prompt" || ev?.source === "extension" || (!sawInput && isWakeupPromptText(ev?.prompt))) {
        wakeupTurn = true; sawInput = false; lastPromptAt = 0; prompt = undefined;
      } else if (!sawInput) markHumanTurn(ev?.prompt, ctx?.cwd);
      else if (reply) return;
      reply = buildReplyScope(runs, Boolean(lastPromptAt));
    },
    recordAskReply(answers: readonly string[], cwd = process.cwd(), runs: readonly RunState[] = []) {
      const cleaned = answers.map((a) => a.trim()).filter(Boolean);
      if (!cleaned.length) return;
      markHumanTurn(cleaned.join("\n"), cwd, false);
      reply = buildReplyScope(runs, true, reply);
    },
    currentReply: () => reply,
    isRetryContinuation: (ev: any) => !sawInput && ev?.reason === undefined && ev?.prompt === "",
    getTurnState: () => ({ epoch, turn, lastPromptAt, isWakeupTurn: wakeupTurn }),
    currentPrompts(cwd: string, params?: Record<string, unknown>, previous?: RunState | readonly RunState[] | null) {
      const pending = prompt?.cwd === cwd ? prompt.texts : [], count = pending.length, turns = params?.briefTurns;
      if (turns !== undefined && (typeof turns !== "number" || !Number.isInteger(turns) || turns < 1)) {
        throw new Error("briefTurns 必须为正整数，省略或超出条数时使用全部待交接原话。");
      }
      const prevList = Array.isArray(previous) ? previous : (previous ? [previous] : []);
      const restartPrev = [...prevList].reverse().find((r) => (r.status === "failed" || r.status === "cancelled") && handoffs.has(`${cwd}::${r.runId}`));
      const siblingPrev = !pending.length && !restartPrev && lastPromptAt > 0
        ? [...prevList].reverse().find((r) => isRunActive(r) && handoffs.has(`${cwd}::${r.runId}`))
        : undefined;
      const saved = (restartPrev ?? siblingPrev) ? handoffs.get(`${cwd}::${(restartPrev ?? siblingPrev)!.runId}`) : undefined;
      const texts = saved ?? pending;
      const humanPrompts = texts.slice(turns === undefined ? 0 : -turns);
      const consume = (runId?: string, dropHandoff?: boolean) => {
        pending.splice(0, count);
        if (!runId) handoffs.clear();
        else if (dropHandoff) handoffs.delete(`${cwd}::${runId}`);
        else if (previous !== undefined) {
          handoffs.set(`${cwd}::${runId}`, humanPrompts);
          if (handoffs.size > 8) handoffs.delete(handoffs.keys().next().value!);
        }
      };
      return { humanPrompts, consume };
    },
  };
}
function createExtensionRuntimeCaches() {
  const pools = new Map<string, SessionPlanPool>();
  const gitRootCache = new Map<string, string>();
  const resolveRepoKey = (cwd: string): string => {
    const abs = path.resolve(cwd);
    const cached = gitRootCache.get(abs);
    if (cached && existsSync(path.join(cached, ".git"))) return cached;
    const info = inspectGitRepo(abs);
    if (info.isGit) gitRootCache.set(abs, info.root);
    return info.root || abs;
  };
  const scopeKeyOf = (cwd: string, ctx?: any) => { const sid = resolveSessionId(ctx); return sid ? `${resolveRepoKey(cwd)}::${sid}` : resolveRepoKey(cwd); };
  const getPlanPool = (cwd: string, ctx?: any): SessionPlanPool => {
    const key = scopeKeyOf(cwd, ctx);
    let inst = pools.get(key);
    if (!inst) pools.set(key, inst = new SessionPlanPool(resolveSessionId(ctx)));
    return inst;
  };
  const getScheduler = (cwd: string, ctx?: any): DagScheduler =>
    getPlanPool(cwd, ctx).getScheduler() ?? new DagScheduler(resolveSessionId(ctx));
  return { pools, resolveRepoKey, scopeKeyOf, getPlanPool, getScheduler };
}
async function autoResumeIfInterrupted(bindings: ToolBindingDeps, ctx: any, cwd: string, settings: RailsSettings, runs: readonly RunState[]): Promise<RunState[]> {
  if (settings.mode === "off" || !runs.some((r) => r.status === "paused" && r.interrupted)) return [...runs];
  const pool = bindings.getPlanPool!(cwd, ctx);
  try {
    await pool.resumeInterrupted(cwd, buildRuntime(bindings, ctx).runtime);
    const updated = pool.listRuns();
    syncHostPoolStatusUi(ctx, settings.mode, updated);
    return updated;
  } catch (err) { void err; return [...runs]; }
}
function attachInterruptedRetryShortcut(
  bindings: ToolBindingDeps, ctx: any, cwd: string,
  loadSettings: (ctx: any, cwd: string) => RailsSettings,
): (() => void) | undefined {
  return bindInterruptedRetryKey(
    bindings.pi, ctx,
    () => {
      if (loadSettings(ctx, cwd).mode === "off") return false;
      const pool = bindings.getPlanPool!(cwd, ctx);
      if (pool.hasOwnedActiveRun()) return false;
      return pool.hydrate(cwd).some((r) => r.status === "paused" && r.interrupted);
    },
    async () => {
      const curSettings = loadSettings(ctx, cwd);
      const runs = await autoResumeIfInterrupted(bindings, ctx, cwd, curSettings, bindings.getPlanPool!(cwd, ctx).hydrate(cwd));
      if (runs.some((r) => r.status === "running")) ctx?.ui?.notify?.("已按 F5 从中断现场恢复后台任务。", "info");
    },
  );
}
const isRestoreCliLaunch = () => process.argv.some((a) => a === "--restore" || a.startsWith("--restore="));
const isRailsGrandchild = (ctx: any): boolean =>
  [ctx?.agent?.id, ctx?.agent?.parentId].some((v) => typeof v === "string" && v.startsWith("rails-v2-"));
function guardGrandchildTool(pi: any, ev: any, ctx: any, cwd: string, trusted: boolean): { block: true; reason: string } | undefined {
  if (isHarnessToolCall(String(ev?.toolName ?? ""), ev)) {
    return { block: true, reason: "子代理不可调用 dag_* 或 project_audit 调度工具，请直接完成本子任务并汇报。" };
  }
  const live = lookupActiveChildScope(ctx);
  const workDir = live?.workDir ?? cwd;
  const immutablePaths = live?.immutablePaths ?? loadProjectImmutablePaths(cwd, trusted);
  const subName = typeof ctx?.agent?.name === "string" ? ctx.agent.name.trim().toLowerCase() : "";
  const subOverride = subName ? live?.agentGrants?.get(subName) : undefined;
  const grant = live?.grant ? deriveSubagentGrant(live.grant, subOverride, live.readOnlyAgents) : undefined;
  return dispatchPolicyDecision(evaluateToolPolicy({
    actor: "worker", pi, ev, cwd: workDir, repoRoot: workDir, trusted, mode: "rails", directActive: true,
    stepMode: live?.stepMode ?? "write", readOnlyRepair: live?.readOnlyRepair, immutablePaths, readOnlyAgents: live?.readOnlyAgents,
    ...(grant ? { grant, explicitExternalMutating: live?.explicitExternalMutating } : {}),
    ...(live?.allowedReadRoots ? { allowedReadRoots: live.allowedReadRoots } : {}),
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
    resolveRepoKey: (cwd: string) => string; getPlanPool: (cwd: string, ctx?: any) => SessionPlanPool;
    loadSettings: (ctx: any, cwd: string, trusted?: boolean) => RailsSettings; turns: ReturnType<typeof createTurnTracker>;
    isDirectActive: () => boolean; getReadOnlyAgents: (cwd: string, trusted: boolean) => ReadonlySet<string>;
  },
): void {
  for (const event of ["tool_call", "tool_result"]) pi.on(event, (ev: any, ctx: any) => {
    const cwd = ctx?.cwd ?? process.cwd(), repoRoot = deps.resolveRepoKey(cwd), trusted = resolveProjectTrust(ctx, cwd);
    if (event === "tool_result") {
      const askAnswers = extractAskHumanAnswers(ev);
      if (askAnswers.length) deps.turns.recordAskReply(askAnswers, cwd, deps.getPlanPool(cwd, ctx).listRuns());
      return maybeNativeAsyncTaskHint(ev, ctx, deps, cwd);
    }
    if (isRailsGrandchild(ctx)) return guardGrandchildTool(pi, ev, ctx, cwd, trusted);
    const settings = deps.loadSettings(ctx, cwd, trusted);
    if (settings.mode === "off") return undefined;
    const isSubAgent = ctx?.agent?.kind === "sub";
    const runs = isSubAgent ? undefined : deps.getPlanPool(cwd, ctx).listRuns();
    const directActive = isSubAgent || deps.isDirectActive();
    const decision = evaluateToolPolicy({
      actor: isSubAgent ? "recursive" : "main", pi, ev, cwd, repoRoot, trusted, mode: settings.mode,
      directActive, runs,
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
async function stripHarnessToolsForSubagent(pi: any): Promise<void> {
  if (typeof pi?.getActiveTools !== "function" || typeof pi?.setActiveTools !== "function") return;
  const cur: string[] = pi.getActiveTools(), next = cur.filter((t) => !HARNESS_TOOL_SET.has(t));
  if (next.length !== cur.length) { try { await pi.setActiveTools(next); } catch (err) { void err; } }
}
export default function railsExtension(pi: any): void {
  if (isRailsManagedChild(pi)) return;
  const { pools, resolveRepoKey, scopeKeyOf, getPlanPool, getScheduler } = createExtensionRuntimeCaches();
  const loadSettings = (ctx: any, cwd: string, isProjectTrusted = resolveProjectTrust(ctx, cwd)) => loadRailsSettings({ cwd, isProjectTrusted });
  if (isRecursiveExtensionReentry(pi)) {
    pi.on("tool_call", (ev: any, ctx: any) => {
      const cwd = ctx?.cwd ?? process.cwd(), repoRoot = resolveRepoKey(cwd), trusted = resolveProjectTrust(ctx, cwd);
      if (isRailsGrandchild(ctx)) return guardGrandchildTool(pi, ev, ctx, cwd, trusted);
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
    const pool = getPlanPool(cwd, ctx), runs = pool.hydrate(cwd), direct = directMode.state();
    if (isGuidedMode(settings.mode) && !direct.active) {
      roAgentsCache.set(roKey(cwd, trusted), await resolveReadOnlyAgentNames(pi, cwd, trusted));
    }
    syncHostPoolStatusUi(ctx, settings.mode, runs, { directMode: direct, maxLanes: resolveHostPoolBudget(pi, settings.parallelism, ctx?.model).maxOuterLanes });
    await toolSurface(settings.mode, runs.some(runNeedsDeliveryTools), ctx, direct.active);
    return { cwd, repoKey, settings, runs };
  };
  directMode = createDirectModeController({
    resolveTrust: resolveProjectTrust, resolveSessionId,
    loadMode: (ctx, cwd, trusted) => loadSettings(ctx, cwd, trusted).mode,
    syncSurface: (ctx) => syncSessionSurface(ctx, false),
  });
  const bindings: ToolBindingDeps = {
    pi, sessionNonce: crypto.randomUUID(), getPlanPool, getScheduler, resolveRepoRoot: resolveRepoKey, resolveSessionId,
    resolveTrust: resolveProjectTrust, loadSettings, directMode,
    getTurnState: turns.getTurnState, currentPrompts: turns.currentPrompts, currentReply: turns.currentReply,
  };
  const promptDrift = createHostPromptDriftTracker();
  registerHarnessTools(bindings);
  registerDiagnosticCommands(pi, getScheduler, resolveRepoKey, (ctx) => buildRuntime(bindings, ctx), directMode, promptDrift.missing, getPlanPool);
  const maybeCalibrate = async (ctx: any, cur: Awaited<ReturnType<typeof syncSessionSurface>>) => {
    if (cur.settings.parallelism !== "calibrate" || ctx?.hasUI !== true) return cur;
    await promptAndApplyCalibrationUi({ pi, hostCtx: ctx, cwd: cur.cwd });
    return syncSessionSurface(ctx, false);
  };
  let unbindRetryKey: (() => void) | undefined;
  for (const event of ["session_start", "session_switch", "session_branch"]) {
    pi.on(event, async (_ev: any, ctx: any) => {
      if (ctx?.agent?.kind === "sub") return;
      promptDrift.reset(); unbindRetryKey?.();
      if (event !== "session_start") pauseInactivePools(pools, scopeKeyOf(ctx?.cwd ?? process.cwd(), ctx));
      if (event === "session_start" && !modelTagsSynced) { modelTagsSynced = true; ensureRailsModelTags(pi); }
      const state = await syncSessionSurface(ctx, true);
      const { cwd, settings, runs } = event === "session_start" ? await maybeCalibrate(ctx, state) : state;
      unbindRetryKey = attachInterruptedRetryShortcut(bindings, ctx, cwd, loadSettings);
      if (event === "session_start" && ctx?.hasUI === true && isRestoreCliLaunch()) await autoResumeIfInterrupted(bindings, ctx, cwd, settings, runs);
    });
  }
  registerMainToolHooks(pi, {
    resolveRepoKey, getPlanPool, loadSettings, turns, isDirectActive: () => directMode.isActive(),
    getReadOnlyAgents: (cwd, trusted) => roAgentsCache.get(roKey(cwd, trusted)) ?? fallbackReadOnlyAgentNames(pi),
  });
  pi.on("context", (ev: any, ctx: any) => {
    if (ctx?.agent?.kind === "sub") return undefined;
    const cwd = ctx?.cwd ?? process.cwd(), settings = loadSettings(ctx, cwd);
    if (settings.mode === "off") return undefined;
    const pool = getPlanPool(cwd, ctx), runs = pool.listRuns().length ? pool.listRuns() : pool.hydrate(cwd), direct = directMode.state();
    const poolBudget = runs.length ? resolveHostPoolBudget(pi, settings.parallelism, ctx?.model) : undefined;
    const tailWakeup = isWakeupTailMessage(ev?.messages);
    turns.syncContextWakeup(tailWakeup);
    const state = buildDynamicRunStateBlock(settings.mode, runs, null, direct.active ? (direct.reason ?? "已临时直通") : null, tailWakeup, poolBudget);
    return state ? appendTailBlocksToMessages(ev?.messages, [state]) : undefined;
  });
  pi.on("before_agent_start", async (ev: any, ctx: any) => {
    if (ctx?.agent?.kind === "sub") { await stripHarnessToolsForSubagent(pi); return undefined; }
    let { cwd, repoKey, settings, runs } = await maybeCalibrate(ctx, await syncSessionSurface(ctx, false));
    const isRetry = turns.isRetryContinuation(ev);
    turns.beforeAgentStart(ev, ctx, runs);
    if (isRetry) runs = await autoResumeIfInterrupted(bindings, ctx, cwd, settings, runs);
    promptDrift.observe(settings.mode, ev?.systemPrompt, ctx);
    const cap = getOmpSettings(pi) ? resolveHostPoolBudget(pi, settings.parallelism, ctx?.model, { ignoreLoad: true }) : null;
    const extra = { flows: listProjectFlowSummaries(repoKey, resolveProjectTrust(ctx, cwd)), distinctBrain: shouldPlanWithDistinctBrain(pi, settings, ctx) };
    const block = buildStaticPlaybookBlock(settings.mode, findProjectSpecPath(repoKey), cap, extra);
    const nextPrompt = reconcileHostSystemPrompt(ev?.systemPrompt, settings.mode, block);
    return nextPrompt !== ev?.systemPrompt ? { systemPrompt: nextPrompt } : undefined;
  });
  pi.on("session_shutdown", async (_ev: any, ctx: any) => {
    if (ctx?.agent?.kind === "sub") return;
    unbindRetryKey?.(); unbindRetryKey = undefined;
    syncHostPoolStatusUi(ctx, "off", []);
    await shutdownPools(pools.values());
  });
}
