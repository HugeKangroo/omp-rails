import path from "node:path";
import { prepareMethod } from "./agent-method.ts";
import { recordSource } from "./step-evidence.ts";
import { isStepRetryable } from "../core/dag-graph.ts";
import { LOOP_GUARD_MARKER, shortHash, StageLoopGuard } from "../core/loop-guard.ts";
import { referencesOriginalWorkspace, resolveSafeTargetRealpath } from "../core/paths.ts";
import { getRigorPolicy, normalizeModelSpec, normalizeUsageSummary, resolveModelSpec } from "../core/settings.ts";
import {
  appendToolNotice, classifyToolCapability, extractDirectWritePaths, isToolAllowedInMode,
  isUnexecutedToolResult, sanitizeReceiptText, shouldObserveToolSideEffect,
} from "../core/tool-observation.ts";
import type { RailsSettings, StepDecisionRequest, StepMode, UsageSummary } from "../core/types.ts";
import {
  appendStepSystemPrompt, buildStepSystemPrompt, buildStepUserPrompt, pickModelSpec,
  type DiscoveredAgentSpec, type ExecuteStepTurnInput, type ExecuteStepTurnResult, type ExternalSideEffectEvent,
} from "./step-prompt.ts";

export {
  sanitizeReceiptText, appendStepSystemPrompt, buildStepUserPrompt, pickModelSpec,
  type DiscoveredAgentSpec, type ExecuteStepTurnInput, type ExecuteStepTurnResult, type ExternalSideEffectEvent,
};
export const CHILD_REENTRY_ENV = "OMP_RAILS_V2_CHILD";
let activeChildCreates = 0;
let savedChildReentryEnv: string | undefined;
export function isRecursiveExtensionReentry(rawPi: any): boolean {
  if (activeChildCreates > 0 || process.env[CHILD_REENTRY_ENV] === "1" || (typeof rawPi?.taskDepth === "number" && rawPi.taskDepth > 0)) return true;
  const agentId = typeof rawPi?.agentId === "string" ? rawPi.agentId : (typeof rawPi?.pi?.agentId === "string" ? rawPi.pi.agentId : "");
  return agentId.startsWith("rails-v2-");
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

export async function resolveNativeAgentSpec(input: { pi: any; cwd: string; isProjectTrusted: boolean; agentName?: string; projectOnly?: boolean }): Promise<DiscoveredAgentSpec | null> {
  if (!input.agentName?.trim() || typeof input.pi?.pi?.discoverAgents !== "function") return null;
  try {
    const discovered = await input.pi.pi.discoverAgents(input.cwd);
    const list: DiscoveredAgentSpec[] = Array.isArray(discovered?.agents) ? discovered.agents : [];
    const target = input.agentName.trim().toLowerCase(), match = list.find((a) => a?.name?.toLowerCase() === target);
    if (input.projectOnly) return match && match.source === "project" && input.isProjectTrusted ? match : null;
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
    "memory.backend": "off", "autolearn.enabled": false, "advisor.enabled": false,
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
  childSession: any, pi: any, mode: StepMode, agentSpec: DiscoveredAgentSpec | null, allowDecision = mode !== "read", lockWriteExternal = false,
  requiredTools?: readonly string[],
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
  const scoped = available.filter(name => isToolAllowedInMode(pi, mode, name, lockWriteExternal));
  if (declaredRaw?.length && !scoped.length) {
    throw new Error(`专员 "${agentSpec!.name}" 声明的工具 [${declaredRaw.join(", ")}] 在当前 ${mode} 模式下均不可用，已拒绝静默回退开放其他工具。`);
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
const ELIDED_READ_RE = /\b\d+\s*ln\s+elided\b|\[\s*\d+\s+lines?\s+(?:omitted|elided|truncated)\s*\]|\.\.\.\s*\(truncated\)|\btruncated\s+to\s+\d+\s+chars?\b/i;
function extractRawContentText(content: unknown): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("\n") : "";
}
function isFullCurrentRead(ev: any): boolean {
  const inp = ev?.input;
  if (inp && (inp.rev !== undefined || inp.offset !== undefined || inp.limit !== undefined)) return false;
  return !ELIDED_READ_RE.test(extractRawContentText(ev?.content));
}
interface ToolLifecycleTracker {
  onStart: (toolName: string, callId: string | undefined, input: unknown) => void;
  onResult: (toolName: string, callId: string | undefined, input: unknown, details: Record<string, unknown> | undefined, build: () => Omit<ExternalSideEffectEvent, "toolName" | "phase" | "callId">) => void;
  onEnd: (toolName: string, callId: string | undefined, isError: boolean) => void;
  hadExternalSideEffect: () => boolean;
}
function createToolLifecycleTracker(
  pi: any, mode: StepMode, emit?: (ev: ExternalSideEffectEvent) => void,
): ToolLifecycleTracker {
  const pending: Array<{ toolName: string; callId?: string }> = [];
  let executed = false;
  const take = (toolName: string, callId?: string) => {
    if (callId) {
      for (let i = pending.length - 1; i >= 0; i -= 1) {
        if (pending[i]!.callId === callId && pending[i]!.toolName === toolName) return pending.splice(i, 1)[0];
      }
      return undefined;
    }
    const idx = pending.findIndex(e => !e.callId && e.toolName === toolName);
    return idx >= 0 ? pending.splice(idx, 1)[0] : undefined;
  };
  return {
    onStart(toolName, callId, input) {
      if (!shouldObserveToolSideEffect(pi, mode, toolName, input)) return;
      pending.push({ toolName, callId });
      emit?.({ toolName, phase: "start", ...(callId ? { callId } : {}) });
    },
    onResult(toolName, callId, input, details, build) {
      if (isUnexecutedToolResult(details)) {
        const tracked = take(toolName, callId);
        if (tracked) emit?.({ toolName: tracked.toolName, phase: "unexecuted", ...(tracked.callId ? { callId: tracked.callId } : {}) });
        return;
      }
      if (!shouldObserveToolSideEffect(pi, mode, toolName, input)) return;
      take(toolName, callId);
      executed = true;
      emit?.({ toolName, phase: "result", ...(callId ? { callId } : {}), ...build() });
    },
    onEnd(toolName, callId, isError) {
      if (!isError) return;
      const tracked = take(toolName, callId);
      if (tracked) emit?.({ toolName: tracked.toolName, phase: "unexecuted", ...(tracked.callId ? { callId: tracked.callId } : {}) });
    },
    hadExternalSideEffect: () => executed || pending.length > 0,
  };
}
const normalizeCallId = (raw: unknown): string | undefined =>
  typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
const CREDENTIAL_KEY = /(?:token|password|passwd|secret|api[_-]?key|signature|authorization|credential)/i;
function queryHint(input: any): string {
  if (typeof input?.command === "string") return "command-ref=" + shortHash(input.command);
  const target = input?.url ?? input?.path ?? input?.file_path ?? input?.query ?? input?.pattern;
  if (typeof target !== "string" || !target) return "";
  if (/^https?:\/\//i.test(target)) {
    const url = URL.parse(target);
    if (!url) return "";
    for (const key of [...url.searchParams.keys()]) if (CREDENTIAL_KEY.test(key)) url.searchParams.delete(key);
    return url.origin + url.pathname + (url.search ? " ref=" + shortHash(url.search) : "");
  }
  const extra = Object.keys(input).filter(k => !CREDENTIAL_KEY.test(k) && input[k] !== target).sort();
  return extra.length ? target + " ref=" + shortHash(JSON.stringify(extra.map(k => [k, input[k]]))) : target;
}
function observeChildToolSideEffects(
  workDir: string, ev: any, details: Record<string, unknown> | undefined,
  onReadPath: ((rel: string) => void) | undefined, tracker: ToolLifecycleTracker,
): void {
  const rawName = String(ev?.toolName ?? ""), low = rawName.toLowerCase();
  const callId = normalizeCallId(ev?.toolCallId);
  if (onReadPath && !isUnexecutedToolResult(details) && ev?.isError !== true && low === "read" && isFullCurrentRead(ev)) {
    const rawPath = typeof ev?.input?.path === "string" ? ev.input.path : (typeof ev?.input?.file_path === "string" ? ev.input.file_path : "");
    if (rawPath.trim() && !/^[a-z][a-z\d+.-]*:\/\//i.test(rawPath.trim())) {
      const safe = resolveSafeTargetRealpath(workDir, path.resolve(workDir, rawPath.trim()));
      if (!safe.escapesWorkspace && safe.relPath) onReadPath(safe.relPath);
    }
  }
  tracker.onResult(rawName, callId, ev?.input, details, () => {
    const hint = sanitizeReceiptText(queryHint(ev.input), 200);
    const rawText = (hint ? `target=${hint} • ` : "") + extractRawContentText(ev.content);
    const snippet = sanitizeReceiptText(rawText, 600), fullReceipt = sanitizeReceiptText(rawText, 4_000);
    const isErr = ev?.isError === true || (typeof details?.exitCode === "number" && details.exitCode !== 0);
    return { ...(isErr ? { isError: true } : {}), ...(snippet ? { receipt: snippet } : {}), ...(fullReceipt ? { fullReceipt } : {}) };
  });
}
function buildLoopGuardExtension(
  pi: any, rigor: RailsSettings["rigor"], mode: StepMode, workDir: string, repoRoot: string, readOnlyRepair: boolean,
  onStop: (reason: string) => void, onReadPath: ((rel: string) => void) | undefined, tracker: ToolLifecycleTracker,
) {
  const policy = getRigorPolicy(rigor);
  const loopGuard = new StageLoopGuard({ strict: rigor === "strict", repeatThreshold: policy.loopGuardRepeatThreshold });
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
        } else {
          if (mode === "check" && cls === "external") {
            return { block: true, reason: `当前步骤为 mode="check"（仅限本地隔离验证），已阻止外部工具 ${rawName}；如需访问外部系统请改用 mode="action"。` };
          }
          if (referencesOriginalWorkspace(repoRoot, workDir, ev?.input)) {
            return { block: true, reason: "请在当前副本中用相对路径执行，禁止操作原项目。请将写回交给主会话。" };
          }
        }
        if (!readOnlyRepair || (mode === "write" && cls !== "external")) return;
        const reason = mode === "write"
          ? `上一轮已执行过外部工具，为防重复提交外部副作用，本返修轮次已锁定外部工具 ${rawName}（仅可修改本地文件、运行本地工具或补充说明）；如需重放请调用 need_decision。`
          : `上一轮已执行过外部工具，为防重复产生外部副作用，本返修轮次已锁定只读补证模式，已阻止 ${rawName}；如需人工核对或重放请调用 need_decision。`;
        return { block: true, reason };
      });
    }
    childPi.on("tool_result", (ev: any) => {
      const details = ev?.details && typeof ev.details === "object" && !Array.isArray(ev.details) ? ev.details as Record<string, unknown> : undefined;
      observeChildToolSideEffects(workDir, ev, details, onReadPath, tracker);
      const res = loopGuard.observeToolResult({ toolName: String(ev?.toolName ?? ""), input: ev?.input, content: ev?.content, details, isError: Boolean(ev?.isError) });
      if (res.severity === "stop") { onStop(res.reason ?? "loop guard stopped repeated thrashing"); return undefined; }
      if ((res.severity === "nudge" || res.severity === "escalate") && res.notice) {
        const nextContent = appendToolNotice(ev?.content, res.notice, LOOP_GUARD_MARKER); if (nextContent) return { content: nextContent };
      }
      return undefined;
    });
  };
}
export function classifyTurnOutcome(
  messages: readonly any[],
  flags: { decision?: StepDecisionRequest; loopStopReason?: string; externalAborted: boolean; thrownErr?: unknown; readPaths?: string[]; hadExternalSideEffect?: boolean },
): ExecuteStepTurnResult {
  const usage = sumSessionUsage(messages);
  let lastAssistant, unanswered = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === "assistant") { lastAssistant = message; break; }
    if (message?.role === "toolResult" || message?.role === "tool") unanswered = true;
  }
  const finalText = extractRawContentText(lastAssistant?.content).trim();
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
  if (lastAssistant?.stopReason === "length") return { outcome: "error", assistantText, error: "模型输出因达到长度上限截断 (stopReason=length)，结果不完整，已拒绝判定通过。", usage, ...meta };
  if (lastAssistant?.stopReason === "aborted") return { outcome: "aborted", assistantText, usage, ...meta };
  return { outcome: "done", assistantText, usage, ...meta };
}
const ZERO_USAGE: UsageSummary = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
function resolveRepairLock(input: ExecuteStepTurnInput) {
  const lockWriteExternal = input.step.mode === "write" && (input.readOnlyRepair === true || (input.step.hadExternalSideEffect === true && !isStepRetryable(input.step)));
  const repairLock = input.readOnlyRepair === true || lockWriteExternal;
  const effectiveInput = repairLock && !input.readOnlyRepair ? { ...input, readOnlyRepair: true } : input;
  return { effectiveInput, repairLock, scopeMode: (repairLock && input.step.mode === "action" ? "read" : input.step.mode) as StepMode, lockWriteExternal };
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
  let decision: StepDecisionRequest | undefined, loopStopReason: string | undefined, childSession: any = null;
  const readPaths = new Set<string>(), { effectiveInput, repairLock, scopeMode, lockWriteExternal } = resolveRepairLock(input);
  const fullOmp = input.isProjectTrusted && input.noContextFiles !== true && scopeMode !== "check";
  const enableLsp = fullOmp || scopeMode === "check" || Boolean(agentSpec?.tools?.includes("lsp"));
  const { model, thinkingLevel } = resolveChildModelAndThinking(input, agentSpec);
  const tracker = createToolLifecycleTracker(input.pi, input.step.mode, input.onExternalSideEffect);
  const safeAbortChild = (): void => { try { Promise.resolve(childSession?.abort?.()).catch(() => undefined); } catch (err) { void err; } };
  const needDecisionTool = buildNeedDecisionTool((req) => { decision = req; safeAbortChild(); });
  const guardExtension = buildLoopGuardExtension(
    input.pi, input.settings.rigor, input.step.mode, input.workDir, input.repoRoot, repairLock,
    (reason) => { loopStopReason = reason; safeAbortChild(); },
    (rel) => { readPaths.add(rel); recordSource(input.step, input.workDir, rel); }, tracker,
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
    await applyChildToolScope(childSession, input.pi, scopeMode, agentSpec, allowDecision, lockWriteExternal, repairLock ? undefined : input.step.requiredTools);
    await method.load?.(childSession);
    if (input.signal?.aborted) return finish();
    const unsubscribe = subscribeChildSession(childSession, input.step.title, tracker, input.onActivity, input.onMessage);
    try {
      input.onActivity?.(`${input.step.title}: 运行中`);
      await childSession.prompt(buildStepUserPrompt(effectiveInput));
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
      decision, loopStopReason, externalAborted: Boolean(input.signal?.aborted), thrownErr,
      readPaths: [...readPaths], hadExternalSideEffect: tracker.hadExternalSideEffect(),
    });
  }
}
