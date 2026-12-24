import path from "node:path";
import { prepareMethod } from "./agent-method.ts";
import { resolveInlineCharBudget } from "../core/context-economy.ts";
import { isStepRetryable } from "../core/dag-graph.ts";
import { requiresReconciliation } from "../core/receipts.ts";
import { resolveSafeTargetRealpath } from "../core/paths.ts";
import { evaluateToolPolicy, readBundledAgents, resolveReadOnlyAgentNames } from "../core/policy.ts";
import {
  addUsage, getOmpSettings, isModelCoolingDown, isModelInfraError, markModelUnavailable, modelIdentity,
  normalizeModelSpec, normalizeUsageSummary, RAILS_BRAIN_ROLE, resetModelAvailabilityCache, resolveModelSpec, resolveRailsRoleModelSpec, ZERO_USAGE,
} from "../core/settings.ts";
import {
  createToolLifecycleTracker, extractContentText, isToolAllowedInMode,
  isUnexecutedToolResult, queryHint, redactReceiptText, sanitizeReceiptText, type ToolLifecycleTracker,
} from "../core/tool-observation.ts";
import type { StepDecisionRequest, StepMode, UsageSummary } from "../core/types.ts";
import {
  appendStepSystemPrompt, buildChildAgentIdentity, buildNeedDecisionTool, buildStepSystemPrompt, buildStepUserPrompt, classifyDirectUserSteer, pickModelSpec,
  type DiscoveredAgentSpec, type ExecuteStepTurnInput, type ExecuteStepTurnResult, type SteerDeliveryMode,
} from "./step-prompt.ts";

export { appendStepSystemPrompt, buildStepUserPrompt, pickModelSpec, resetModelAvailabilityCache, sanitizeReceiptText, type DiscoveredAgentSpec, type ExecuteStepTurnInput };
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
let activeChildCreates = 0, savedChildReentryEnv: string | undefined;
export function isRailsManagedChild(rawPi: any): boolean {
  if (activeChildCreates > 0 || process.env[CHILD_REENTRY_ENV] === "1") return true;
  const agentId = typeof rawPi?.agentId === "string" ? rawPi.agentId : (typeof rawPi?.pi?.agentId === "string" ? rawPi.pi.agentId : "");
  return agentId.startsWith("rails-v2-");
}
export function isRecursiveExtensionReentry(rawPi: any): boolean {
  return isRailsManagedChild(rawPi) || (typeof rawPi?.taskDepth === "number" && rawPi.taskDepth > 0);
}
async function withChildReentryGuard<T>(fn: () => Promise<T>): Promise<T> {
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
  pi: any, servers?: string[], readSummarize?: boolean, isolatedWorkspace = false, enableWorkflowz = false,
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
    ...(enableWorkflowz ? { "task.maxRecursionDepth": 2, "eval.tools.enabled": true, "task.isolation.enabled": false } : {}),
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
  isolatedWorkspace: boolean, enableWorkflowz: boolean, readOnlyAgents?: ReadonlySet<string>,
) {
  const allowMcp = fullOmp && (scopeMode !== "read" || Boolean(agent?.mcp?.length));
  let servers: string[] | undefined = allowMcp ? agent?.mcp : [];
  if (allowMcp && typeof pi?.getAllTools === "function") {
    const mounted = new Set((pi.getAllTools() ?? []).map((t: { mcpServerName?: string }) => t?.mcpServerName).filter(Boolean));
    servers = servers ? servers.filter(name => mounted.has(name)) : (mounted.size > 0 ? undefined : []);
  }
  const settings = buildIsolatedChildSettings(pi, servers, agent?.readSummarize, isolatedWorkspace, enableWorkflowz);
  const enableMCP = servers === undefined || (servers.length > 0 && Boolean(settings));
  return { settings, enableMCP, spawns: resolveScopedSpawns(agent, scopeMode, enableWorkflowz, readOnlyAgents) };
}
function sumSessionUsage(messages: readonly any[]): UsageSummary {
  let total = ZERO_USAGE;
  for (const m of messages) if (m?.role === "assistant") { const u = normalizeUsageSummary(m.usage); if (u) total = addUsage(total, u); }
  return total;
}
export async function applyChildToolScope(
  childSession: any, pi: any, mode: StepMode, agentSpec: DiscoveredAgentSpec | null, allowDecision = mode !== "read", fallbackOnEmpty = false,
  requiredTools?: readonly string[], readOnlyRepair = false,
): Promise<string[] | null> {
  if (typeof childSession?.getActiveToolNames !== "function" || typeof childSession?.setActiveToolsByName !== "function") {
    if (requiredTools?.length) throw new Error(`宿主无法核对必要工具 ${requiredTools.join(", ")}。`);
    return null;
  }
  const enabledTools = (): string[] => childSession.getEnabledToolNames?.() ?? childSession.getActiveToolNames();
  const enabled = enabledTools(), allMounted = new Set<string>(childSession.getAllToolNames?.() ?? enabled);
  const declaredRaw = agentSpec?.tools;
  const available = declaredRaw?.length ? declaredRaw.filter(t => allMounted.has(t)) : enabled;
  let scoped = available.filter(name => isToolAllowedInMode(pi, mode, name, readOnlyRepair));
  if (declaredRaw?.length && !scoped.length) {
    if (fallbackOnEmpty) scoped = enabled.filter(name => isToolAllowedInMode(pi, mode, name, readOnlyRepair));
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
) {
  return (childPi: any) => {
    childPi.on("tool_call", (ev: any) => {
      const decision = evaluateToolPolicy({
        actor: "worker", pi, ev, cwd: workDir, repoRoot: workDir, trusted: false,
        mode: "rails", directActive: true, stepMode: mode, readOnlyRepair, immutablePaths,
      });
      return decision.action === "block" ? { block: true, reason: decision.reason } : undefined;
    });
    childPi.on("tool_result", (ev: any) => {
      const details = ev?.details && typeof ev.details === "object" && !Array.isArray(ev.details) ? ev.details as Record<string, unknown> : undefined;
      const rawName = String(ev?.toolName ?? ""), callId = normalizeCallId(ev?.toolCallId);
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
const TODO_HOUSEKEEPING_TOOLS = new Set(["todo", "todo_write"]);
function recoverPreTodoCompletedText(messages: readonly any[], lastIdx: number, finalText: string): string {
  if (messages[lastIdx]?.stopReason !== "stop") return finalText;
  let sawTodo = false, sawOtherTool = false;
  for (let i = lastIdx - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role === "assistant" && Array.isArray(msg.content)) {
      for (const b of msg.content) {
        if (b?.type !== "toolCall" || typeof b.name !== "string") continue;
        if (TODO_HOUSEKEEPING_TOOLS.has(b.name.toLowerCase())) sawTodo = true; else sawOtherTool = true;
      }
    }
    if (msg?.role === "assistant" && msg.stopReason === "stop") {
      const prevText = extractContentText(msg.content).trim();
      if (sawTodo && prevText && (!sawOtherTool ? prevText.length > finalText.length : prevText.length > finalText.length * 2)) return prevText;
      break;
    }
  }
  return finalText;
}
export function classifyTurnOutcome(
  messages: readonly any[],
  flags: { decision?: StepDecisionRequest; loopStopReason?: string; externalAborted: boolean; thrownErr?: unknown; readPaths?: string[]; hadExternalSideEffect?: boolean },
): ExecuteStepTurnResult {
  const usage = sumSessionUsage(messages);
  let lastAssistant, lastAssistantIdx = -1, unanswered = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === "assistant") { lastAssistant = message; lastAssistantIdx = i; break; }
    if (message?.role === "toolResult" || message?.role === "tool") unanswered = true;
  }
  const rawFinalText = extractContentText(lastAssistant?.content).trim();
  const finalText = lastAssistantIdx >= 0 ? recoverPreTodoCompletedText(messages, lastAssistantIdx, rawFinalText) : rawFinalText;
  const assistantText = unanswered || lastAssistant?.stopReason === "toolUse" ? "" : finalText;
  const meta = { ...(flags.readPaths !== undefined ? { readPaths: flags.readPaths } : {}), ...(flags.hadExternalSideEffect ? { hadExternalSideEffect: true } : {}) };
  if (flags.externalAborted) return { outcome: "aborted", assistantText, usage, ...meta };
  if (flags.decision) return { outcome: "needs_decision", assistantText: finalText, decision: flags.decision, usage, ...meta };
  if (flags.loopStopReason) return { outcome: "loop_stopped", assistantText, error: flags.loopStopReason, usage, ...meta };
  if (flags.thrownErr !== undefined) return { outcome: "error", assistantText, error: flags.thrownErr instanceof Error ? flags.thrownErr.message : String(flags.thrownErr), usage, ...meta };
  if (lastAssistant?.stopReason === "error") {
    const errMsg = typeof lastAssistant.errorMessage === "string" && lastAssistant.errorMessage.trim() ? lastAssistant.errorMessage.trim() : "Model request failed (stopReason=error)";
    return { outcome: "error", assistantText, error: errMsg, usage, ...meta };
  }
  if (lastAssistant?.stopReason === "length") {
    return { outcome: "error", truncated: true, assistantText, error: "模型输出因达到长度上限截断 (stopReason=length)，结果不完整，已拒绝判定通过。", usage, ...meta };
  }
  if (lastAssistant?.stopReason === "aborted") return { outcome: "aborted", assistantText, usage, ...meta };
  return { outcome: "done", assistantText, usage, ...meta };
}
function resolveRepairLock(input: ExecuteStepTurnInput) {
  const repairLock = (input.step.mode === "action" || input.step.mode === "write") && (input.readOnlyRepair === true || requiresReconciliation(input.step));
  const effectiveInput = repairLock && !input.readOnlyRepair ? { ...input, readOnlyRepair: true } : input;
  return { effectiveInput, repairLock, scopeMode: (repairLock && input.step.mode === "action" ? "read" : input.step.mode) as StepMode };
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
function waitForChildIdle(childSession: any, signal?: AbortSignal): Promise<void> {
  if (typeof childSession?.waitForIdle !== "function" || signal?.aborted) return Promise.resolve();
  if (!signal) return Promise.resolve(childSession.waitForIdle()).then(() => undefined);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(childSession.waitForIdle()).then(
      () => { signal.removeEventListener("abort", onAbort); resolve(); },
      (err) => { signal.removeEventListener("abort", onAbort); if (signal.aborted) resolve(); else reject(err); },
    );
  });
}
function resolveChildModelAndThinking(input: ExecuteStepTurnInput, agentSpec: DiscoveredAgentSpec | null) {
  const omp = input.pi?.pi?.settings, { model, thinking } = resolveModelSpec(pickModelSpec(input, agentSpec, omp), input.hostCtx, omp);
  const escalated = input.escalateModel && resolveRailsRoleModelSpec(omp, RAILS_BRAIN_ROLE, input.settings.brainModel);
  const usedAgentModel = Boolean(agentSpec && agentSpec.source !== "bundled" && !normalizeModelSpec(input.step.model) && !escalated);
  let hostThinking: string | undefined;
  try {
    const raw = input.pi?.getThinkingLevel?.();
    if (typeof raw === "string" && raw.trim()) hostThinking = raw.trim();
  } catch (err) { void err; }
  return { model, thinkingLevel: thinking ?? (usedAgentModel ? agentSpec?.thinkingLevel : undefined) ?? hostThinking, hostThinking };
}
function buildPromptForModel(input: ExecuteStepTurnInput, model: unknown, customPrompt?: string): string {
  if (customPrompt !== undefined) return customPrompt;
  const { effectiveInput } = resolveRepairLock(input);
  return buildStepUserPrompt({ ...effectiveInput, inlineBudget: effectiveInput.inlineBudget ?? resolveInlineCharBudget(model, input.hostCtx) });
}
async function openAndRunAttempt(
  input: ExecuteStepTurnInput, agentSpec: DiscoveredAgentSpec | null, model: unknown, thinkingLevel: string | undefined, customPrompt?: string,
): Promise<{ res: ExecuteStepTurnResult; handle?: StepSessionHandle }> {
  let decision: StepDecisionRequest | undefined, childSession: any = null, disposed = false, turnCount = 0;
  const readPaths = new Set<string>(), { effectiveInput, repairLock, scopeMode } = resolveRepairLock(input);
  const fullOmp = input.isProjectTrusted && input.noContextFiles !== true && scopeMode !== "check";
  const wantsLsp = scopeMode === "write" || scopeMode === "check" || Boolean(agentSpec?.tools?.includes("lsp")) || Boolean(input.step.requiredTools?.includes("lsp"));
  const enableLsp = wantsLsp && (fullOmp || scopeMode === "check" || Boolean(agentSpec?.tools?.includes("lsp")));
  const tracker = createToolLifecycleTracker(input.pi, input.step.mode, input.onExternalSideEffect);
  const safeAbortChild = (): void => { try { Promise.resolve(childSession?.abort?.()).catch(() => undefined); } catch (err) { void err; } };
  const allowDecision = input.noContextFiles !== true;
  const customTools = allowDecision ? [buildNeedDecisionTool((req) => { decision = req; safeAbortChild(); })] : [];
  const guardExtension = buildChildModeGuardExtension(input.pi, input.step.mode, input.workDir, repairLock, (rel) => readPaths.add(rel), tracker, input.immutablePaths);
  const dispose = async (): Promise<void> => { if (!disposed) { disposed = true; try { await childSession?.dispose?.(); } catch (err) { void err; } } };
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
    const enableWorkflowz = input.isProjectTrusted && input.noContextFiles !== true && scopeMode !== "read" && !repairLock;
    const roAgents = enableWorkflowz && scopeMode !== "write"
      ? await resolveReadOnlyAgentNames(input.pi, input.launchCwd ?? input.repoRoot, input.isProjectTrusted)
      : undefined;
    const created = await withChildReentryGuard<any>(() => input.pi.pi.createAgentSession({
      cwd: input.workDir, ...buildChildAgentIdentity(input), taskDepth: 1, modelRegistry: input.hostCtx?.modelRegistry,
      ...(inMem ? { sessionManager: inMem } : {}), ...(model ? { model } : {}), ...(thinkingLevel ? { thinkingLevel } : {}),
      ...childCapabilities(input.pi, fullOmp, agentSpec, scopeMode, isolatedWorkspace, enableWorkflowz, roAgents),
      hasUI: false, autoApprove: true, memoryEnabled: false, bindProcessState: false, noContextFiles: input.noContextFiles === true,
      enableLsp, skills: method.skills, promptTemplates: [], slashCommands: [],
      ...(fullOmp ? {} : { disableExtensionDiscovery: true, preloadedCustomToolPaths: [] }),
      systemPrompt: (base: unknown) => appendStepSystemPrompt(base, stepPromptBlock), customTools,
      preloadedPreparedExtensions: [{ path: "<omp-rails-guard>", resolvedPath: "<omp-rails-guard>", factory: guardExtension, error: null }],
    }));
    childSession = created.session;
    if (!input.signal?.aborted) {
      await applyChildToolScope(childSession, input.pi, scopeMode, agentSpec, allowDecision, repairLock, repairLock ? undefined : input.step.requiredTools, repairLock);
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
        if (!decision && !hooks.signal?.aborted) await waitForChildIdle(childSession, hooks.signal);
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
