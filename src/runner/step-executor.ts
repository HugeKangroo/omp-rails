import path from "node:path";
import { classifyTurnOutcome, prepareMethod } from "./agent-method.ts";
import { isStepRetryable } from "../core/dag-graph.ts";
import { resolveSafeTargetRealpath } from "../core/paths.ts";
import { evaluateToolPolicy, readBundledAgents, resolveReadOnlyAgentNames } from "../core/policy.ts";
import {
  addUsage, getOmpSettings, isModelCoolingDown, isModelInfraError, markModelUnavailable, modelIdentity,
  resetModelAvailabilityCache, ZERO_USAGE,
} from "../core/settings.ts";
import {
  createToolLifecycleTracker, extractContentText, isToolAllowedInMode,
  isUnexecutedToolResult, queryHint, redactReceiptText, sanitizeReceiptText, type ToolLifecycleTracker,
} from "../core/tool-observation.ts";
import type { StepDecisionRequest, StepMode } from "../core/types.ts";
import {
  appendStepSystemPrompt, buildChildAgentIdentity, buildNeedDecisionTool, buildPromptForModel,
  buildStepSystemPrompt, buildStepUserPrompt, classifyDirectUserSteer, clearActiveChildScope,
  drainInnerLeases, pickModelSpec, reconcileChildSystemPrompt, registerActiveChildScope,
  releaseInnerLease, resolveChildModelAndThinking, resolveRepairLock, trackInnerLease,
  type DiscoveredAgentSpec, type ExecuteStepTurnInput, type ExecuteStepTurnResult, type SteerDeliveryMode,
} from "./step-prompt.ts";

export { appendStepSystemPrompt, buildStepUserPrompt, classifyTurnOutcome, pickModelSpec, resetModelAvailabilityCache, sanitizeReceiptText, type DiscoveredAgentSpec, type ExecuteStepTurnInput };
interface StepSessionHandle {
  readonly readOnlyRepair: boolean; modelFallbackNote?: string;
  promptTurn: (promptText: string, hooks: ExecuteStepTurnInput) => Promise<ExecuteStepTurnResult>;
  dispose: () => Promise<void>;
}
export interface StepSessionSlot { handle?: StepSessionHandle; }
export async function disposeSessionSlot(slot?: StepSessionSlot): Promise<void> {
  const cur = slot?.handle;
  if (slot) slot.handle = undefined;
  await cur?.dispose();
}
const CHILD_REENTRY_ENV = "OMP_RAILS_V2_CHILD";
const REVIEWER_TRIM_TOOLS = new Set(["web_search", "debug", "todo"]);
let activeChildCreates = 0, savedChildReentryEnv: string | undefined;
export function isRailsManagedChild(rawPi: any): boolean {
  if (activeChildCreates > 0 || process.env[CHILD_REENTRY_ENV] === "1") return true;
  const agentId = typeof rawPi?.agentId === "string" ? rawPi.agentId : (typeof rawPi?.pi?.agentId === "string" ? rawPi.pi.agentId : "");
  return agentId.startsWith("rails-v2-") && !agentId.includes(".");
}
export function isRecursiveExtensionReentry(rawPi: any): boolean {
  return isRailsManagedChild(rawPi) || (typeof rawPi?.taskDepth === "number" && rawPi.taskDepth > 0);
}
export async function withChildReentryGuard<T>(fn: () => Promise<T>): Promise<T> {
  if (activeChildCreates === 0) savedChildReentryEnv = process.env[CHILD_REENTRY_ENV];
  activeChildCreates += 1; process.env[CHILD_REENTRY_ENV] = "1";
  try { return await fn(); } finally {
    if ((activeChildCreates -= 1) === 0) {
      if (savedChildReentryEnv === undefined) delete process.env[CHILD_REENTRY_ENV]; else process.env[CHILD_REENTRY_ENV] = savedChildReentryEnv;
      savedChildReentryEnv = undefined;
    }
  }
}
export async function resolveNativeAgentSpec(input: {
  pi: any; cwd: string; isProjectTrusted: boolean; agentName?: string; projectOnly?: boolean; customOnly?: boolean;
}): Promise<DiscoveredAgentSpec | null> {
  if (!input.agentName?.trim() || typeof input.pi?.pi?.discoverAgents !== "function") return null;
  try {
    const discovered = await input.pi.pi.discoverAgents(input.cwd);
    const list: DiscoveredAgentSpec[] = Array.isArray(discovered?.agents) ? discovered.agents : [];
    const target = input.agentName.trim().toLowerCase(), match = list.find((a) => a?.name?.toLowerCase() === target);
    if (!match) return null;
    if (input.projectOnly) return match.source === "project" && input.isProjectTrusted ? match : null;
    if (input.customOnly) return match.source !== "bundled" && (match.source !== "project" || input.isProjectTrusted) ? match : null;
    if (!input.isProjectTrusted && match.source === "project") {
      return (readBundledAgents(input.pi) as DiscoveredAgentSpec[]).find((a) => a?.name?.toLowerCase() === target) ?? null;
    }
    return match;
  } catch { return null; }
}
const FALLBACK_MEMORY_OFF: Record<string, unknown> = { "memory.backend": "off", "autolearn.enabled": false };
export function buildIsolatedChildSettings(
  pi: any, servers?: string[], readSummarize?: boolean, isolatedWorkspace = false, enableWorkflowz = false, innerMaxConcurrency?: number,
): unknown {
  const base = getOmpSettings(pi);
  if (!base) return undefined;
  const memOff = pi?.pi?.MEMORY_OFF_SETTINGS && typeof pi.pi.MEMORY_OFF_SETTINGS === "object"
    ? pi.pi.MEMORY_OFF_SETTINGS as Record<string, unknown>
    : FALLBACK_MEMORY_OFF;
  const lspOff = typeof pi?.pi?.subagentLspWritethroughSettings === "function"
    ? (pi.pi.subagentLspWritethroughSettings(base) as Record<string, unknown> | undefined) ?? {}
    : {};
  const overrides = {
    ...memOff, ...lspOff, "advisor.enabled": false, "todo.reminders": false, "launch.persist": false, "launch.ownerNotifications": false,
    ...(isolatedWorkspace ? { "workspace.additionalDirectories": [] } : {}),
    ...(servers?.length ? { "mcp.allowedServers": servers } : {}),
    ...(readSummarize === false ? { "read.summarize.enabled": false } : {}),
    ...(enableWorkflowz ? {
      "task.maxRecursionDepth": 2, "eval.tools.enabled": true, "task.isolation.enabled": false,
      ...(innerMaxConcurrency && innerMaxConcurrency >= 1 ? { "task.maxConcurrency": Math.floor(innerMaxConcurrency) } : {}),
    } : {}),
  };
  if (typeof pi?.pi?.createSubagentSettings === "function") { try { return pi.pi.createSubagentSettings(base, overrides); } catch (err) { void err; } }
  if (typeof base.overlay === "function") { try { return base.overlay(overrides, { derived: true }); } catch (err) { void err; } }
  return undefined;
}
function resolveScopedSpawns(agent: DiscoveredAgentSpec | null, scopeMode: StepMode, enableWorkflowz: boolean, readOnlyAgents?: ReadonlySet<string>): string | undefined {
  const declared = Array.isArray(agent?.spawns) ? agent.spawns : agent?.spawns?.split(",").map((s) => s.trim()).filter(Boolean);
  if (!enableWorkflowz || scopeMode === "write") return agent ? (declared?.join(",") ?? "") : (enableWorkflowz ? undefined : "");
  const ro = [...(readOnlyAgents ?? [])];
  if (!agent) return ro.join(",");
  return declared ? (declared.includes("*") ? ro : declared.filter((n) => ro.includes(n.toLowerCase()))).join(",") : "";
}
function childCapabilities(
  pi: any, fullOmp: boolean, agent: DiscoveredAgentSpec | null, scopeMode: StepMode,
  isolatedWorkspace: boolean, enableWorkflowz: boolean, readOnlyAgents?: ReadonlySet<string>, innerMaxConcurrency?: number,
) {
  const allowMcp = fullOmp && (scopeMode !== "read" || Boolean(agent?.mcp?.length));
  let servers: string[] | undefined = allowMcp ? agent?.mcp : [];
  if (allowMcp && typeof pi?.getAllTools === "function") {
    const mounted = new Set((pi.getAllTools() ?? []).map((t: { mcpServerName?: string }) => t?.mcpServerName).filter(Boolean));
    servers = servers ? servers.filter(name => mounted.has(name)) : (mounted.size > 0 ? undefined : []);
  }
  const settings = buildIsolatedChildSettings(pi, servers, agent?.readSummarize, isolatedWorkspace, enableWorkflowz, innerMaxConcurrency);
  const enableMCP = servers === undefined || (servers.length > 0 && Boolean(settings));
  return { settings, enableMCP, spawns: resolveScopedSpawns(agent, scopeMode, enableWorkflowz, readOnlyAgents) };
}
export async function applyChildToolScope(
  childSession: any, pi: any, mode: StepMode, agentSpec: DiscoveredAgentSpec | null, allowDecision = mode !== "read", fallbackOnEmpty = false,
  requiredTools?: readonly string[], readOnlyRepair = false, enableWorkflowz = false,
): Promise<string[] | null> {
  if (typeof childSession?.getActiveToolNames !== "function" || typeof childSession?.setActiveToolsByName !== "function") {
    if (requiredTools?.length) throw new Error(`宿主无法核对必要工具 ${requiredTools.join(", ")}。`);
    return null;
  }
  const enabledTools = (): string[] => childSession.getEnabledToolNames?.() ?? childSession.getActiveToolNames();
  const enabled = enabledTools(), allMounted = new Set<string>(childSession.getAllToolNames?.() ?? enabled);
  const declaredRaw = agentSpec?.tools;
  const available = declaredRaw?.length ? declaredRaw.filter(t => allMounted.has(t)) : enabled;
  let scoped = available.filter(name => isToolAllowedInMode(pi, mode, name, readOnlyRepair, enableWorkflowz));
  if (!allowDecision && !declaredRaw?.length) {
    scoped = scoped.filter((name) => !REVIEWER_TRIM_TOOLS.has(name.toLowerCase()) || Boolean(requiredTools?.includes(name)));
  }
  if (declaredRaw?.length && !scoped.length) {
    if (fallbackOnEmpty) scoped = enabled.filter(name => isToolAllowedInMode(pi, mode, name, readOnlyRepair, enableWorkflowz));
    else throw new Error(`专员 "${agentSpec!.name}" 声明的工具 [${declaredRaw.join(", ")}] 在当前 ${mode} 模式下均不可用，已拒绝静默回退开放其他工具。`);
  }
  if (allowDecision && allMounted.has("need_decision") && !scoped.includes("need_decision")) scoped.push("need_decision");
  await childSession.setActiveToolsByName(scoped);
  if (requiredTools?.length) {
    const active = new Set(enabledTools());
    const missing = requiredTools.filter(name => !scoped.includes(name) || !active.has(name));
    if (missing.length) throw new Error(`该步骤缺少必要工具 ${missing.join(", ")}，请检查授权或调整方法。`);
  }
  return scoped;
}
const normalizeCallId = (raw: unknown): string | undefined => typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
function buildChildModeGuardExtension(
  pi: any, mode: StepMode, workDir: string, readOnlyRepair: boolean,
  onReadPath: (rel: string) => void, tracker: ToolLifecycleTracker, immutablePaths?: readonly string[],
  isTrusted = false, readOnlyAgents?: ReadonlySet<string>, innerLeases?: Map<string, number>,
) {
  return (childPi: any) => {
    childPi.on("tool_call", (ev: any) => {
      const decision = evaluateToolPolicy({
        actor: "worker", pi, ev, cwd: workDir, repoRoot: workDir, trusted: isTrusted,
        mode: "rails", directActive: true, stepMode: mode, readOnlyRepair, immutablePaths, readOnlyAgents,
      });
      if (decision.action === "block") return { block: true, reason: decision.reason };
      if (innerLeases && String(ev?.toolName ?? "").toLowerCase() === "task") {
        const count = Array.isArray(ev?.input?.tasks) ? Math.max(1, ev.input.tasks.length) : 1;
        trackInnerLease(innerLeases, normalizeCallId(ev?.toolCallId) ?? `anon-${Date.now()}-${Math.random()}`, count);
      }
      return undefined;
    });
    childPi.on("tool_result", (ev: any) => {
      const details = ev?.details && typeof ev.details === "object" && !Array.isArray(ev.details) ? ev.details as Record<string, unknown> : undefined;
      const rawName = String(ev?.toolName ?? ""), callId = normalizeCallId(ev?.toolCallId);
      if (rawName.toLowerCase() === "task") releaseInnerLease(innerLeases, callId);
      if (!isUnexecutedToolResult(details) && ev?.isError !== true && rawName.toLowerCase() === "read" && !ev?.input?.rev) {
        const body = extractContentText(ev.content);
        const rawPath = typeof ev?.input?.path === "string" ? ev.input.path : (typeof ev?.input?.file_path === "string" ? ev.input.file_path : "");
        if (!/\b\d+ln elided\b|lines truncated to \d+ chars/i.test(body) && rawPath.trim() && !/^[a-z][a-z\d+.-]*:\/\//i.test(rawPath.trim())) {
          const safe = resolveSafeTargetRealpath(workDir, path.resolve(workDir, rawPath.trim()));
          if (!safe.escapesWorkspace && safe.relPath) onReadPath(safe.relPath);
        }
      }
      tracker.onResult(rawName, callId, ev?.input, details, () => {
        const hint = sanitizeReceiptText(queryHint(ev.input), 260);
        const rawText = (hint ? `target=${hint} • ` : "") + extractContentText(ev.content);
        const snippet = sanitizeReceiptText(rawText, 600), fullReceipt = redactReceiptText(rawText);
        const isErr = ev?.isError === true || (typeof details?.exitCode === "number" && details.exitCode !== 0);
        return { ...(isErr ? { isError: true } : {}), ...(snippet ? { receipt: snippet } : {}), ...(fullReceipt ? { fullReceipt } : {}) };
      });
      return undefined;
    });
  };
}
function subscribeChildSession(
  childSession: any, stepTitle: string, tracker: ToolLifecycleTracker, initialPrompt: string,
  onActivity?: (label: string) => void, onMessage?: (msg: unknown) => void, onDirectUserSteer?: (text: string) => void,
): (() => void) | undefined {
  if (typeof childSession?.subscribe !== "function") return undefined;
  let initialPromptSeen = false;
  return childSession.subscribe((ev: any) => {
    if (ev?.type === "tool_execution_start" && typeof ev.toolName === "string") {
      onActivity?.(`${stepTitle}: ${ev.toolName}`);
      tracker.onStart(ev.toolName, normalizeCallId(ev?.toolCallId), ev.args ?? ev.input);
    } else if (ev?.type === "tool_execution_end" && typeof ev.toolName === "string") {
      tracker.onEnd(ev.toolName, normalizeCallId(ev?.toolCallId), ev?.isError === true);
    } else if (ev?.type === "message_end" && ev.message) {
      const role = ev.message.role;
      if (role === "user" || role === "assistant" || role === "toolResult") onMessage?.(ev.message);
      if (onDirectUserSteer) {
        const direct = classifyDirectUserSteer(ev.message, initialPrompt, initialPromptSeen);
        if (direct.matchedInitial) initialPromptSeen = true;
        else if (direct.text) onDirectUserSteer(direct.text);
      }
    }
  });
}
function waitWithAbort(promise: Promise<unknown>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise.then(() => undefined);
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      () => { signal.removeEventListener("abort", onAbort); resolve(); },
      (err) => { signal.removeEventListener("abort", onAbort); if (signal.aborted) resolve(); else reject(err); },
    );
  });
}
async function cancelChildOwnerJobs(childSession: any): Promise<void> {
  const ownerId = childSession?.getAgentId?.(), ajm = childSession?.asyncJobManager;
  if (ownerId && typeof ajm?.cancelAndReapOwnerJobs === "function") {
    try { await ajm.cancelAndReapOwnerJobs(ownerId); } catch (err) { void err; }
  }
}
export async function settleChildSession(childSession: any, signal?: AbortSignal, shouldStop?: () => boolean): Promise<void> {
  while (!signal?.aborted && !shouldStop?.()) {
    if (typeof childSession?.waitForIdle === "function") {
      await waitWithAbort(Promise.resolve(childSession.waitForIdle()), signal);
    }
    if (signal?.aborted || shouldStop?.()) break;
    const ownerId = childSession?.getAgentId?.(), ajm = childSession?.asyncJobManager;
    if (ownerId && ajm?.getRunningJobs?.({ ownerId })?.length && typeof ajm.waitForOwnerJobs === "function") {
      await waitWithAbort(Promise.resolve(ajm.waitForOwnerJobs(ownerId)), signal);
      continue;
    }
    if (typeof childSession?.drainAsyncJobDeliveriesForAcp === "function" && await childSession.drainAsyncJobDeliveriesForAcp()) continue;
    break;
  }
}
async function openAndRunAttempt(
  input: ExecuteStepTurnInput, agentSpec: DiscoveredAgentSpec | null, model: unknown, thinkingLevel: string | undefined, customPrompt?: string,
): Promise<{ res: ExecuteStepTurnResult; handle?: StepSessionHandle }> {
  let decision: StepDecisionRequest | undefined, childSession: any = null, disposed = false, turnCount = 0;
  const readPaths = new Set<string>(), { effectiveInput, repairLock, scopeMode } = resolveRepairLock(input);
  const fullOmp = input.isProjectTrusted && input.noContextFiles !== true && scopeMode !== "check";
  const enableWorkflowz = input.isProjectTrusted && input.noContextFiles !== true && scopeMode !== "read" && !repairLock;
  const roAgents = enableWorkflowz && scopeMode !== "write"
    ? await resolveReadOnlyAgentNames(input.pi, input.launchCwd ?? input.repoRoot, input.isProjectTrusted)
    : undefined;
  const wantsLsp = scopeMode === "write" || scopeMode === "check" || Boolean(agentSpec?.tools?.includes("lsp")) || Boolean(input.step.requiredTools?.includes("lsp"));
  const enableLsp = wantsLsp && (fullOmp || scopeMode === "check" || Boolean(agentSpec?.tools?.includes("lsp")));
  const tracker = createToolLifecycleTracker(input.pi, input.step.mode, input.onExternalSideEffect);
  const safeAbortChild = (): void => { try { Promise.resolve(childSession?.abort?.()).catch(() => undefined); } catch (err) { void err; } };
  const allowDecision = input.noContextFiles !== true;
  const identity = buildChildAgentIdentity(input), innerLeases = new Map<string, number>();
  const customTools = allowDecision ? [buildNeedDecisionTool((req) => { decision = req; safeAbortChild(); })] : [];
  if (allowDecision) {
    registerActiveChildScope(identity.agentId, {
      stepMode: input.step.mode, workDir: input.workDir, immutablePaths: input.immutablePaths,
      readOnlyRepair: repairLock, readOnlyAgents: roAgents,
    });
  }
  const guardExtension = buildChildModeGuardExtension(
    input.pi, input.step.mode, input.workDir, repairLock, (rel) => readPaths.add(rel), tracker,
    input.immutablePaths, input.isProjectTrusted, roAgents, innerLeases,
  );
  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    clearActiveChildScope(identity.agentId);
    drainInnerLeases(innerLeases);
    await cancelChildOwnerJobs(childSession);
    try { await childSession?.dispose?.(); } catch (err) { void err; }
  };
  const classifySlice = (sliceFrom: number, externalAborted: boolean, thrownErr?: unknown): ExecuteStepTurnResult => {
    const all = Array.isArray(childSession?.messages) ? childSession.messages : [];
    return classifyTurnOutcome(sliceFrom > 0 && all.length > sliceFrom ? all.slice(sliceFrom) : all, {
      decision, externalAborted, thrownErr, readPaths: [...readPaths], hadExternalSideEffect: tracker.hadExternalSideEffect(),
    });
  };
  try {
    const inMem = input.pi?.pi?.SessionManager?.inMemory?.(input.workDir), method = prepareMethod(input, agentSpec);
    const stepPromptBlock = await buildStepSystemPrompt(effectiveInput, agentSpec && { ...agentSpec, systemPrompt: method.profile, output: method.output });
    const isolatedWorkspace = input.noContextFiles === true || path.resolve(input.workDir) !== path.resolve(input.repoRoot);
    const created = await withChildReentryGuard<any>(() => input.pi.pi.createAgentSession({
      cwd: input.workDir, ...identity, taskDepth: 1, modelRegistry: input.hostCtx?.modelRegistry,
      ...(inMem ? { sessionManager: inMem } : {}), ...(model ? { model } : {}), ...(thinkingLevel ? { thinkingLevel } : {}),
      ...childCapabilities(input.pi, fullOmp, agentSpec, scopeMode, isolatedWorkspace, enableWorkflowz, roAgents, input.innerSubagentQuota),
      hasUI: false, autoApprove: true, memoryEnabled: false, bindProcessState: false, noContextFiles: input.noContextFiles === true,
      enableLsp, skills: method.skills, promptTemplates: [], slashCommands: [],
      ...(fullOmp ? {} : { disableExtensionDiscovery: true, preloadedCustomToolPaths: [] }),
      systemPrompt: (base: unknown) =>
        reconcileChildSystemPrompt(base, effectiveInput.settings.mode, effectiveInput.step.mode, stepPromptBlock, effectiveInput.noContextFiles === true),
      customTools,
      preloadedPreparedExtensions: [{ path: "<omp-rails-guard>", resolvedPath: "<omp-rails-guard>", factory: guardExtension, error: null }],
    }));
    childSession = created.session;
    if (!input.signal?.aborted) {
      await applyChildToolScope(
        childSession, input.pi, scopeMode, agentSpec, allowDecision, repairLock, repairLock ? undefined : input.step.requiredTools, repairLock, enableWorkflowz,
      );
      await method.load?.(childSession);
    }
    if (input.signal?.aborted) { const res = classifySlice(0, true); await dispose(); return { res }; }
  } catch (err) {
    const res = classifySlice(0, Boolean(input.signal?.aborted), err);
    await dispose();
    return { res };
  }
  const handle: StepSessionHandle = {
    readOnlyRepair: repairLock, dispose,
    promptTurn: async (promptText: string, hooks: ExecuteStepTurnInput) => {
      if (hooks.signal?.aborted) return { outcome: "aborted", assistantText: "", usage: ZERO_USAGE };
      decision = undefined;
      const prevLen = Array.isArray(childSession?.messages) ? childSession.messages.length : 0;
      const sliceFrom = (turnCount += 1) === 1 ? 0 : prevLen;
      hooks.signal?.addEventListener("abort", safeAbortChild, { once: true });
      const onDirectSteer = input.noContextFiles === true ? undefined : hooks.onDirectUserSteer;
      const unsubscribe = subscribeChildSession(childSession, input.step.title, tracker, promptText.trim(), hooks.onActivity, hooks.onMessage, onDirectSteer);
      if (input.noContextFiles !== true && hooks.onRegisterSteer) {
        hooks.onRegisterSteer(async (text: string, mode: SteerDeliveryMode) => {
          const fn = mode === "followUp" ? childSession?.followUp : childSession?.steer;
          if (typeof fn === "function") await fn.call(childSession, text);
          else if (typeof childSession?.steer === "function") await childSession.steer(text);
          else throw new Error("当前子会话不支持实时纠偏。");
        });
      }
      try {
        hooks.onActivity?.(`${input.step.title}: 运行中`);
        await childSession.prompt(promptText);
        await settleChildSession(childSession, hooks.signal, () => Boolean(decision));
        if (decision || hooks.signal?.aborted) await cancelChildOwnerJobs(childSession);
        return classifySlice(sliceFrom, Boolean(hooks.signal?.aborted));
      } catch (err) { return classifySlice(sliceFrom, Boolean(hooks.signal?.aborted), err); }
      finally { hooks.onRegisterSteer?.(null); unsubscribe?.(); hooks.signal?.removeEventListener("abort", safeAbortChild); }
    },
  };
  return { res: await handle.promptTurn(buildPromptForModel(input, model, customPrompt), input), handle };
}
const formatFallbackNote = (from: string, to: string): string => `所配模型 (${from}) 不可用，已自动回退当前会话模型 (${to})`;
async function maybeFallbackInfraAttempt(
  input: ExecuteStepTurnInput, agentSpec: DiscoveredAgentSpec | null, customPrompt: string | undefined,
  primaryId: string, host: { model: unknown; id: string; thinking?: string },
  current: { res: ExecuteStepTurnResult; handle?: StepSessionHandle },
): Promise<{ res: ExecuteStepTurnResult; handle?: StepSessionHandle }> {
  const { res } = current;
  if (res.outcome !== "error" || res.truncated || !isModelInfraError(res.error) || !host.model || !primaryId || !host.id || primaryId === host.id) {
    return current;
  }
  const safeToRetry = !res.hadExternalSideEffect || input.noContextFiles === true || input.step.mode !== "action" || isStepRetryable(input.step);
  markModelUnavailable(primaryId);
  if (!safeToRetry || input.signal?.aborted) return current;
  await current.handle?.dispose();
  input.onActivity?.(`${input.step.title}: 所配模型不可用，回退当前会话模型重试`);
  const fb = await openAndRunAttempt(input, agentSpec, host.model, host.thinking, customPrompt);
  const note = formatFallbackNote(primaryId, host.id);
  if (fb.handle) fb.handle.modelFallbackNote = note;
  return { handle: fb.handle, res: { ...fb.res, usage: addUsage(res.usage, fb.res.usage), modelFallbackNote: note } };
}
export async function executeStepTurn(
  input: ExecuteStepTurnInput, slot?: StepSessionSlot, customPrompt?: string,
): Promise<ExecuteStepTurnResult> {
  if (input.signal?.aborted) { await disposeSessionSlot(slot); return { outcome: "aborted", assistantText: "", usage: ZERO_USAGE }; }
  const { repairLock } = resolveRepairLock(input);
  if (slot?.handle && slot.handle.readOnlyRepair !== repairLock) await disposeSessionSlot(slot);
  if (slot?.handle) {
    const note = slot.handle.modelFallbackNote;
    const res = await slot.handle.promptTurn(buildPromptForModel(input, input.hostCtx?.model, customPrompt), input);
    if (res.outcome !== "done") await disposeSessionSlot(slot);
    return note && !res.modelFallbackNote ? { ...res, modelFallbackNote: note } : res;
  }
  const agentSpec = input.reviewerSpec !== undefined ? input.reviewerSpec : await resolveNativeAgentSpec({
    pi: input.pi, cwd: input.launchCwd ?? input.repoRoot, isProjectTrusted: input.isProjectTrusted, agentName: input.step.agent,
  });
  const agentName = input.step.agent?.trim();
  if (input.reviewerSpec === undefined && agentName && !agentSpec) {
    const missingApi = typeof input.pi?.pi?.discoverAgents !== "function" ? "（当前宿主未提供 discoverAgents 接口，拒绝静默回退为普通会话）" : "";
    const error = `未找到指定的专员定义 "${agentName}"${missingApi}（请确认 .omp/agents/${agentName}.md 存在或为内置专员名；临时视角请改用内联 instructions）。`;
    return { outcome: "error", assistantText: "", usage: ZERO_USAGE, error };
  }
  const primary = resolveChildModelAndThinking(input, agentSpec), primaryId = modelIdentity(primary.model);
  const host = { model: input.hostCtx?.model, id: modelIdentity(input.hostCtx?.model), thinking: primary.hostThinking };
  const cooldown = Boolean(host.model && primaryId && host.id && primaryId !== host.id && isModelCoolingDown(primaryId));
  let attempt = await openAndRunAttempt(input, agentSpec, cooldown ? host.model : primary.model, cooldown ? host.thinking : primary.thinkingLevel, customPrompt);
  if (cooldown) {
    const note = formatFallbackNote(primaryId, host.id);
    attempt.res = { ...attempt.res, modelFallbackNote: note };
    if (attempt.handle) attempt.handle.modelFallbackNote = note;
  } else attempt = await maybeFallbackInfraAttempt(input, agentSpec, customPrompt, primaryId, host, attempt);
  if (!slot || attempt.res.outcome !== "done") await attempt.handle?.dispose();
  else slot.handle = attempt.handle;
  return attempt.res;
}
