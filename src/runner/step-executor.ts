import path from "node:path";
import { prepareMethod } from "./agent-method.ts";
import { resolveInlineCharBudget } from "../core/context-economy.ts";
import { isStepRetryable } from "../core/dag-graph.ts";
import { requiresReconciliation } from "../core/receipts.ts";
import { resolveSafeTargetRealpath } from "../core/paths.ts";
import {
  isModelCoolingDown, isModelInfraError, isTransientModelInfraError, markModelUnavailable, modelIdentity,
  normalizeModelSpec, normalizeUsageSummary, resetModelAvailabilityCache, resolveModelSpec,
} from "../core/settings.ts";
import {
  classifyToolCapability, createToolLifecycleTracker, extractDirectWritePaths, isToolAllowedInMode,
  isUnexecutedToolResult, queryHint, redactReceiptText, sanitizeReceiptText, type ToolLifecycleTracker,
} from "../core/tool-observation.ts";
import type { StepDecisionRequest, StepMode, UsageSummary } from "../core/types.ts";
import {
  appendStepSystemPrompt, buildStepSystemPrompt, buildStepUserPrompt, pickModelSpec,
  type DiscoveredAgentSpec, type ExecuteStepTurnInput, type ExecuteStepTurnResult, type ExternalSideEffectEvent,
} from "./step-prompt.ts";

export {
  resetModelAvailabilityCache, sanitizeReceiptText, appendStepSystemPrompt, buildStepUserPrompt, pickModelSpec,
  type DiscoveredAgentSpec, type ExecuteStepTurnInput, type ExecuteStepTurnResult, type ExternalSideEffectEvent,
};
export const CHILD_REENTRY_ENV = "OMP_RAILS_V2_CHILD";
let activeChildCreates = 0;
let savedChildReentryEnv: string | undefined;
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
    if (input.projectOnly) return match && match.source === "project" && input.isProjectTrusted ? match : null;
    if (input.customOnly) return match && match.source !== "bundled" && (match.source !== "project" || input.isProjectTrusted) ? match : null;
    if (!match) return null;
    if (!input.isProjectTrusted && match.source === "project") {
      const rawBundled = input.pi?.pi?.BUNDLED_AGENTS;
      const bundled = typeof rawBundled === "function" ? rawBundled() : rawBundled;
      return Array.isArray(bundled) ? (bundled as DiscoveredAgentSpec[]).find((a) => a?.name?.toLowerCase() === target) ?? null : null;
    }
    return match;
  } catch { return null; }
}
export function buildIsolatedChildSettings(pi: any, servers?: string[], readSummarize?: boolean): unknown {
  const base = pi?.pi?.settings;
  if (!base || typeof base !== "object") return undefined;
  const overrides = {
    "memory.backend": "off", "autolearn.enabled": false, "advisor.enabled": false, "todo.reminders": false,
    ...(servers?.length ? { "mcp.allowedServers": servers } : {}),
    ...(readSummarize === false ? { "read.summarize.enabled": false } : {}),
  };
  if (typeof pi?.pi?.createSubagentSettings === "function") { try { return pi.pi.createSubagentSettings(base, overrides); } catch (err) { void err; } }
  if (typeof base.overlay === "function") { try { return base.overlay(overrides, { derived: true }); } catch (err) { void err; } }
  return undefined;
}
function childCapabilities(pi: any, fullOmp: boolean, agent: DiscoveredAgentSpec | null) {
  let servers = fullOmp ? agent?.mcp : [];
  if (servers?.length) {
    const mounted = new Set(pi.getAllTools?.().map((tool: { mcpServerName?: string }) => tool.mcpServerName));
    servers = servers.filter(name => mounted.has(name));
  }
  const settings = buildIsolatedChildSettings(pi, servers, agent?.readSummarize);
  const enableMCP = servers === undefined || (servers.length > 0 && Boolean(settings));
  const spawns = Array.isArray(agent?.spawns) ? agent.spawns.join(",") : agent?.spawns;
  return { settings, enableMCP, spawns: agent ? spawns ?? "" : undefined };
}
function sumSessionUsage(messages: readonly any[]): UsageSummary {
  let inputTokens = 0, outputTokens = 0, costUsd = 0;
  for (const m of messages) {
    const u = m?.role === "assistant" ? normalizeUsageSummary(m.usage) : null;
    if (u) { inputTokens += u.inputTokens; outputTokens += u.outputTokens; costUsd += u.costUsd; }
  }
  return { inputTokens, outputTokens, costUsd };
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
  const enabled = enabledTools();
  const allMounted = new Set<string>(childSession.getAllToolNames?.() ?? enabled);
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
function buildNeedDecisionTool(onDecision: (req: StepDecisionRequest) => void) {
  return {
    name: "need_decision", label: "Need Decision",
    description: "Pause only this step and report an unresolved decision to the main session. Never contact the user directly.",
    parameters: {
      type: "object", required: ["question"],
      properties: {
        question: { type: "string", description: "What is missing, what you checked and what depends on the answer." },
        timing: { type: "string", enum: ["now", "batch"], description: "now for a required human checkpoint, critical blocker or costly rework. Otherwise batch." },
        options: { type: "array", items: { type: "string" }, description: "Optional short choices." },
      },
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      const q = typeof params?.question === "string" ? params.question.trim() : "";
      const opts = Array.isArray(params?.options) ? params.options.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : undefined;
      onDecision({ question: q || "需要你确认下一步做法。", options: opts, timing: params.timing === "now" ? "now" : "batch", askedAt: Date.now() });
      return { content: [{ type: "text", text: "Paused for user decision." }] };
    },
  };
}
function extractRawContentText(content: unknown): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("\n") : "";
}
const normalizeCallId = (raw: unknown): string | undefined =>
  typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
function observeChildToolSideEffects(
  workDir: string, ev: any, details: Record<string, unknown> | undefined,
  onReadPath: ((rel: string) => void) | undefined, tracker: ToolLifecycleTracker,
): void {
  const rawName = String(ev?.toolName ?? ""), low = rawName.toLowerCase();
  const callId = normalizeCallId(ev?.toolCallId);
  if (onReadPath && !isUnexecutedToolResult(details) && ev?.isError !== true && low === "read" && !ev?.input?.rev) {
    const body = extractRawContentText(ev.content);
    const partial = /\b\d+ln elided\b|lines truncated to \d+ chars/i.test(body);
    const rawPath = typeof ev?.input?.path === "string" ? ev.input.path : (typeof ev?.input?.file_path === "string" ? ev.input.file_path : "");
    if (!partial && rawPath.trim() && !/^[a-z][a-z\d+.-]*:\/\//i.test(rawPath.trim())) {
      const safe = resolveSafeTargetRealpath(workDir, path.resolve(workDir, rawPath.trim()));
      if (!safe.escapesWorkspace && safe.relPath) onReadPath(safe.relPath);
    }
  }
  tracker.onResult(rawName, callId, ev?.input, details, () => {
    const hint = sanitizeReceiptText(queryHint(ev.input), 260);
    const rawText = (hint ? `target=${hint} • ` : "") + extractRawContentText(ev.content);
    const snippet = sanitizeReceiptText(rawText, 600), fullReceipt = redactReceiptText(rawText);
    const isErr = ev?.isError === true || (typeof details?.exitCode === "number" && details.exitCode !== 0);
    return { ...(isErr ? { isError: true } : {}), ...(snippet ? { receipt: snippet } : {}), ...(fullReceipt ? { fullReceipt } : {}) };
  });
}
function buildChildModeGuardExtension(
  pi: any, mode: StepMode, workDir: string, readOnlyRepair: boolean,
  onReadPath: ((rel: string) => void) | undefined, tracker: ToolLifecycleTracker,
) {
  return (childPi: any) => {
    if (mode !== "read") {
      childPi.on("tool_call", (ev: any) => {
        const rawName = String(ev?.toolName ?? ""), cls = classifyToolCapability(pi, rawName);
        if (cls === "control" || cls === "read_only") return;
        if (cls === "local_file_mutate") {
          if (mode === "action" || mode === "check") {
            return { block: true, reason: `当前步骤为 mode="${mode}"（不改本地文件），已阻止 ${rawName}；如需改本地文件请改用 mode="write"。` };
          }
          if (extractDirectWritePaths(ev).some(file => resolveSafeTargetRealpath(workDir, file).escapesWorkspace)) {
            return { block: true, reason: "请使用当前副本内的文件路径，交付由主会话处理。" };
          }
        } else if (mode === "check" && cls === "external") {
          return { block: true, reason: `当前步骤为 mode="check"（仅限本地隔离验证），已阻止外部工具 ${rawName}；如需访问外部系统请改用 mode="action"。` };
        }
        if (!readOnlyRepair || (mode === "write" && cls !== "external")) return;
        return {
          block: true,
          reason: `上一轮已执行过一次性外部操作，为防重复产生外部副作用，本返修轮次已锁定只读补证模式，已阻止 ${rawName}；如需人工核对或重放请调用 need_decision。`,
        };
      });
    }
    childPi.on("tool_result", (ev: any) => {
      const details = ev?.details && typeof ev.details === "object" && !Array.isArray(ev.details) ? ev.details as Record<string, unknown> : undefined;
      observeChildToolSideEffects(workDir, ev, details, onReadPath, tracker);
      return undefined;
    });
  };
}
const TODO_HOUSEKEEPING_TOOLS = new Set(["todo", "todo_write"]);
function recoverPreTodoCompletedText(messages: readonly any[], lastIdx: number, finalText: string): string {
  const last = messages[lastIdx];
  if (!last || last.stopReason !== "stop") return finalText;
  let sawTodo = false, sawOtherTool = false;
  for (let i = lastIdx - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role === "assistant" && Array.isArray(msg.content)) {
      for (const b of msg.content) {
        if (b?.type !== "toolCall" || typeof b.name !== "string") continue;
        if (TODO_HOUSEKEEPING_TOOLS.has(b.name.toLowerCase())) sawTodo = true;
        else sawOtherTool = true;
      }
    }
    if (msg?.role === "assistant" && msg.stopReason === "stop") {
      const prevText = extractRawContentText(msg.content).trim();
      if (sawTodo && prevText && (!sawOtherTool ? prevText.length > finalText.length : prevText.length > finalText.length * 2)) {
        return prevText;
      }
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
  const rawFinalText = extractRawContentText(lastAssistant?.content).trim();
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
const ZERO_USAGE: UsageSummary = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
const addUsage = (a: UsageSummary, b: UsageSummary): UsageSummary => ({
  inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens, costUsd: a.costUsd + b.costUsd,
});
function resolveRepairLock(input: ExecuteStepTurnInput) {
  const repairLock = (input.step.mode === "action" || input.step.mode === "write") && (input.readOnlyRepair === true || requiresReconciliation(input.step));
  const effectiveInput = repairLock && !input.readOnlyRepair ? { ...input, readOnlyRepair: true } : input;
  return { effectiveInput, repairLock, scopeMode: (repairLock && input.step.mode === "action" ? "read" : input.step.mode) as StepMode };
}
function subscribeChildSession(
  childSession: any, stepTitle: string, tracker: ToolLifecycleTracker,
  onActivity?: (label: string) => void, onMessage?: (msg: unknown) => void,
): (() => void) | undefined {
  if (typeof childSession?.subscribe !== "function") return undefined;
  return childSession.subscribe((ev: any) => {
    if (ev?.type === "tool_execution_start" && typeof ev.toolName === "string") {
      onActivity?.(`${stepTitle}: ${ev.toolName}`);
      tracker.onStart(ev.toolName, normalizeCallId(ev?.toolCallId), ev.args ?? ev.input);
    } else if (ev?.type === "tool_execution_end" && typeof ev.toolName === "string") {
      tracker.onEnd(ev.toolName, normalizeCallId(ev?.toolCallId), ev?.isError === true);
    } else if (ev?.type === "message_end" && ev.message) {
      const role = ev.message.role;
      if (role === "user" || role === "assistant" || role === "toolResult") onMessage?.(ev.message);
    }
  });
}
function resolveHostThinkingLevel(pi: any): string | undefined {
  if (typeof pi?.getThinkingLevel !== "function") return undefined;
  try {
    const raw = pi.getThinkingLevel();
    return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
  } catch (err) {
    void err;
    return undefined;
  }
}
function resolveChildModelAndThinking(input: ExecuteStepTurnInput, agentSpec: DiscoveredAgentSpec | null) {
  const { model, thinking } = resolveModelSpec(pickModelSpec(input, agentSpec), input.hostCtx, input.pi?.pi?.settings);
  const usedAgentModel = Boolean(
    agentSpec && agentSpec.source !== "bundled" && !normalizeModelSpec(input.step.model)
      && !(input.escalateModel && normalizeModelSpec(input.settings.brainModel)),
  );
  const thinkingLevel = thinking ?? (usedAgentModel ? agentSpec?.thinkingLevel : undefined) ?? resolveHostThinkingLevel(input.pi);
  return { model, thinkingLevel };
}
async function runSingleChildAttempt(
  input: ExecuteStepTurnInput, agentSpec: DiscoveredAgentSpec | null, model: unknown, thinkingLevel: string | undefined,
): Promise<ExecuteStepTurnResult> {
  let decision: StepDecisionRequest | undefined, childSession: any = null;
  const readPaths = new Set<string>(), { effectiveInput, repairLock, scopeMode } = resolveRepairLock(input);
  const fullOmp = input.isProjectTrusted && input.noContextFiles !== true && scopeMode !== "check";
  const enableLsp = fullOmp || scopeMode === "check" || Boolean(agentSpec?.tools?.includes("lsp"));
  const tracker = createToolLifecycleTracker(input.pi, input.step.mode, input.onExternalSideEffect);
  const safeAbortChild = (): void => { try { Promise.resolve(childSession?.abort?.()).catch(() => undefined); } catch (err) { void err; } };
  const needDecisionTool = buildNeedDecisionTool((req) => { decision = req; safeAbortChild(); });
  const guardExtension = buildChildModeGuardExtension(
    input.pi, input.step.mode, input.workDir, repairLock, (rel) => { readPaths.add(rel); }, tracker,
  );
  const onAbort = () => safeAbortChild();
  input.signal?.addEventListener("abort", onAbort, { once: true });
  const allowDecision = input.noContextFiles !== true, customTools = allowDecision ? [needDecisionTool] : [];
  try {
    const inMem = input.pi?.pi?.SessionManager?.inMemory?.(input.workDir);
    const agentId = `rails-v2-${input.step.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
    const method = prepareMethod(input, agentSpec);
    const stepPromptBlock = buildStepSystemPrompt(effectiveInput, agentSpec && { ...agentSpec, systemPrompt: method.profile, output: method.output });
    const created = await withChildReentryGuard<any>(() => input.pi.pi.createAgentSession({
      cwd: input.workDir, agentId, parentTaskPrefix: agentId, taskDepth: 1, modelRegistry: input.hostCtx?.modelRegistry,
      ...(inMem ? { sessionManager: inMem } : {}), ...(model ? { model } : {}), ...(thinkingLevel ? { thinkingLevel } : {}),
      ...childCapabilities(input.pi, fullOmp, agentSpec),
      hasUI: false, autoApprove: true, memoryEnabled: false, bindProcessState: false, noContextFiles: input.noContextFiles === true,
      enableLsp, skills: method.skills,
      ...(fullOmp ? {} : { disableExtensionDiscovery: true, preloadedCustomToolPaths: [], promptTemplates: [], slashCommands: [] }),
      systemPrompt: (base: unknown) => appendStepSystemPrompt(base, stepPromptBlock), customTools,
      preloadedPreparedExtensions: [{ path: "<omp-rails-guard>", resolvedPath: "<omp-rails-guard>", factory: guardExtension, error: null }],
    }));
    childSession = created.session;
    if (input.signal?.aborted) return { outcome: "aborted", assistantText: "", usage: ZERO_USAGE };
    await applyChildToolScope(childSession, input.pi, scopeMode, agentSpec, allowDecision, repairLock, repairLock ? undefined : input.step.requiredTools, repairLock);
    await method.load?.(childSession);
    if (input.signal?.aborted) return finish();
    const unsubscribe = subscribeChildSession(childSession, input.step.title, tracker, input.onActivity, input.onMessage);
    try {
      input.onActivity?.(`${input.step.title}: 运行中`);
      const inlineBudget = effectiveInput.inlineBudget ?? resolveInlineCharBudget(model, input.hostCtx);
      await childSession.prompt(buildStepUserPrompt({ ...effectiveInput, inlineBudget }));
    } finally { unsubscribe?.(); }
    return finish();
  } catch (err) {
    return finish(err);
  } finally {
    input.signal?.removeEventListener("abort", onAbort);
    try { await childSession?.dispose?.(); } catch (disposeErr) { void disposeErr; }
  }
  function finish(thrownErr?: unknown) {
    const messages = Array.isArray(childSession?.messages) ? childSession.messages : [];
    return classifyTurnOutcome(messages, {
      decision, externalAborted: Boolean(input.signal?.aborted), thrownErr,
      readPaths: [...readPaths], hadExternalSideEffect: tracker.hadExternalSideEffect(),
    });
  }
}
function transientRetryDelayMs(): number {
  const raw = process.env.OMP_RAILS_TRANSIENT_RETRY_MS;
  if (raw !== undefined && raw.trim() !== "" && Number.isFinite(Number(raw))) return Math.max(0, Number(raw));
  return 1_500;
}
function waitAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(false); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(true); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
async function recoverModelInfraError(
  input: ExecuteStepTurnInput, agentSpec: DiscoveredAgentSpec | null,
  primary: { model: unknown; thinkingLevel?: string }, primaryId: string,
  host: { model: unknown; id: string; thinking?: string }, res: ExecuteStepTurnResult,
): Promise<ExecuteStepTurnResult> {
  if (res.outcome !== "error" || res.truncated || !isModelInfraError(res.error)) return res;
  const safeToRetry = !res.hadExternalSideEffect || input.noContextFiles === true || input.step.mode !== "action" || isStepRetryable(input.step);
  if (host.model && primaryId && host.id && primaryId !== host.id) {
    markModelUnavailable(primaryId);
    if (!safeToRetry || input.signal?.aborted) return res;
    input.onActivity?.(`${input.step.title}: 所配模型不可用，回退当前会话模型重试`);
    const fallback = await runSingleChildAttempt(input, agentSpec, host.model, host.thinking);
    return { ...fallback, usage: addUsage(res.usage, fallback.usage), modelFallbackNote: `所配模型 (${primaryId}) 不可用，已自动回退当前会话模型 (${host.id})` };
  }
  if (!safeToRetry || input.signal?.aborted || !isTransientModelInfraError(res.error)) return res;
  input.onActivity?.(`${input.step.title}: 模型服务瞬时波动，短退避后重试一次`);
  if (!(await waitAbortable(transientRetryDelayMs(), input.signal))) return { outcome: "aborted", assistantText: "", usage: res.usage };
  const retry = await runSingleChildAttempt(input, agentSpec, primary.model, primary.thinkingLevel);
  return { ...retry, usage: addUsage(res.usage, retry.usage) };
}
export async function executeStepTurn(input: ExecuteStepTurnInput): Promise<ExecuteStepTurnResult> {
  if (input.signal?.aborted) return { outcome: "aborted", assistantText: "", usage: ZERO_USAGE };
  const agentSpec = input.reviewerSpec !== undefined ? input.reviewerSpec : await resolveNativeAgentSpec({
    pi: input.pi, cwd: input.launchCwd ?? input.repoRoot, isProjectTrusted: input.isProjectTrusted, agentName: input.step.agent,
  });
  if (input.signal?.aborted) return { outcome: "aborted", assistantText: "", usage: ZERO_USAGE };
  if (input.reviewerSpec === undefined && input.step.agent?.trim() && !agentSpec) {
    const missingApi = typeof input.pi?.pi?.discoverAgents !== "function" ? "（当前宿主未提供 discoverAgents 接口，拒绝静默回退为普通会话）" : "";
    return {
      outcome: "error", assistantText: "", usage: ZERO_USAGE,
      error: `未找到指定的专员定义 "${input.step.agent.trim()}"${missingApi}（请确认 .omp/agents/${input.step.agent.trim()}.md 存在或为内置专员名；临时视角请改用内联 instructions）。`,
    };
  }
  const primary = resolveChildModelAndThinking(input, agentSpec), primaryId = modelIdentity(primary.model);
  const host = { model: input.hostCtx?.model, id: modelIdentity(input.hostCtx?.model), thinking: resolveHostThinkingLevel(input.pi) };
  if (host.model && primaryId && host.id && primaryId !== host.id && isModelCoolingDown(primaryId)) {
    const direct = await runSingleChildAttempt(input, agentSpec, host.model, host.thinking);
    return { ...direct, modelFallbackNote: `所配模型 (${primaryId}) 不可用，已自动回退当前会话模型 (${host.id})` };
  }
  const res = await runSingleChildAttempt(input, agentSpec, primary.model, primary.thinkingLevel);
  return recoverModelInfraError(input, agentSpec, primary, primaryId, host, res);
}
