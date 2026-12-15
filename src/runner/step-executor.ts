import path from "node:path";
import { isStepRetryable } from "../core/dag-graph.ts";
import { curlQueryUrl, isReadOnlyInspectionBash, LOOP_GUARD_MARKER, shortHash, StageLoopGuard } from "../core/loop-guard.ts";
import { resolveSafeTargetRealpath } from "../core/paths.ts";
import { QUERY_TOOLS, getRigorPolicy, isHostReadOnlyTool, normalizeModelSpec, normalizeUsageSummary, resolveModelSpec } from "../core/settings.ts";
import { appendToolNotice, cleanToolResultText, isUnexecutedToolResult, LOCAL_FILE_MUTATE_TOOLS } from "../core/tool-observation.ts";
import type { RailsSettings, StepDecisionRequest, StepMode, UsageSummary } from "../core/types.ts";
import {
  appendStepSystemPrompt, buildStepSystemPrompt, buildStepUserPrompt, pickModelSpec,
  type DiscoveredAgentSpec, type ExecuteStepTurnInput, type ExecuteStepTurnResult, type ExternalSideEffectEvent,
} from "./step-prompt.ts";

export {
  appendStepSystemPrompt, buildStepUserPrompt, pickModelSpec,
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
export function buildIsolatedChildSettings(pi: any): unknown {
  const base = pi?.pi?.settings;
  if (!base || typeof base !== "object") return undefined;
  const overrides = { "memory.backend": "off", "autolearn.enabled": false, "advisor.enabled": false };
  if (typeof pi?.pi?.createSubagentSettings === "function") { try { return pi.pi.createSubagentSettings(base, overrides); } catch (err) { void err; } }
  if (typeof base.overlay === "function") { try { return base.overlay(overrides, { derived: true }); } catch (err) { void err; } }
  return undefined;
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
): Promise<string[] | null> {
  if (typeof childSession?.getActiveToolNames !== "function" || typeof childSession?.setActiveToolsByName !== "function") return null;
  const baseActive: string[] = childSession.getActiveToolNames();
  const allMounted = new Set<string>(typeof childSession?.getAllToolNames === "function" ? childSession.getAllToolNames() : baseActive);
  const filterMode = (list: readonly string[]): string[] =>
    mode === "read" ? list.filter((t) => isHostReadOnlyTool(pi, t))
      : (mode === "action" ? list.filter((t) => !LOCAL_FILE_MUTATE_TOOLS.has(t.toLowerCase()))
        : (lockWriteExternal ? list.filter((t) => !isWriteExternalTool(pi, t)) : [...list]));
  const declaredRaw = agentSpec?.tools;
  const declared = declaredRaw?.length ? declaredRaw.filter((t) => allMounted.has(t)) : [];
  const scoped = declared.length > 0 ? filterMode(declared) : [];
  if (declaredRaw?.length && scoped.length === 0) {
    throw new Error(`专员 "${agentSpec!.name}" 声明的工具 [${declaredRaw.join(", ")}] 在当前 ${mode} 模式下均不可用，已拒绝静默回退开放其他工具。`);
  }
  let desired = scoped.length > 0 ? scoped : filterMode(baseActive);
  if (allowDecision && allMounted.has("need_decision")) desired = [...new Set([...desired, "need_decision"])];
  await childSession.setActiveToolsByName(desired);
  return desired;
}
function buildNeedDecisionTool(onDecision: (req: StepDecisionRequest) => void) {
  return {
    name: "need_decision", label: "Need Decision",
    description: "Pause this step and ask the human user to resolve a genuine ambiguity or creative/product trade-off.",
    parameters: {
      type: "object", required: ["question"],
      properties: {
        question: { type: "string", description: "Clear plain-language question for the user." },
        options: { type: "array", items: { type: "string" }, description: "Optional short choices." },
      },
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      const q = typeof params?.question === "string" ? params.question.trim() : "";
      const opts = Array.isArray(params?.options) ? params.options.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : undefined;
      onDecision({ question: q || "需要你确认下一步做法。", ...(opts?.length ? { options: opts } : {}), askedAt: Date.now() });
      return { content: [{ type: "text", text: "Paused for user decision." }] };
    },
  };
}
const RECEIPT_SECRET_RE = /((?:authorization\s*:\s*bearer\s+|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|passwd|token)\s*[:=]\s*["']?))[^\s"',;}{]+/gi;
const RECEIPT_JSON_SECRET_RE = /("(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|passwd|token)"\s*:\s*")[^"]*(")/gi;
const ELIDED_READ_RE = /\b\d+\s*ln\s+elided\b|\[\s*\d+\s+lines?\s+(?:omitted|elided|truncated)\s*\]|\.\.\.\s*\(truncated\)|\btruncated\s+to\s+\d+\s+chars?\b/i;
function extractRawContentText(content: unknown): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("\n") : "";
}
export function sanitizeReceiptText(raw: string, maxChars = 600): string {
  const cleaned = cleanToolResultText(raw).replace(RECEIPT_JSON_SECRET_RE, "$1[REDACTED]$2").replace(RECEIPT_SECRET_RE, "$1[REDACTED]").trim();
  if (cleaned.length <= maxChars) return cleaned;
  const tailLen = Math.min(1_000, Math.floor(maxChars * 0.35)), headLen = Math.max(0, maxChars - tailLen - 24);
  const omitted = Math.max(1, cleaned.length - headLen - tailLen);
  return `${cleaned.slice(0, headLen)}…[已截断 ${omitted} 字符]…${tailLen > 0 ? cleaned.slice(cleaned.length - tailLen) : ""}`;
}
function isFullCurrentRead(ev: any): boolean {
  const inp = ev?.input;
  if (inp && (inp.rev !== undefined || inp.offset !== undefined || inp.limit !== undefined)) return false;
  return !ELIDED_READ_RE.test(extractRawContentText(ev?.content));
}
function isWriteExternalTool(pi: any, rawName: string): boolean {
  const low = rawName.toLowerCase();
  return Boolean(low) && low !== "need_decision" && low !== "bash" && low !== "read" && !LOCAL_FILE_MUTATE_TOOLS.has(low) && !isHostReadOnlyTool(pi, rawName);
}
function observeTool(pi: any, mode: StepMode, rawName: string, input: any): boolean {
  if (mode === "write") return isWriteExternalTool(pi, rawName);
  if (mode !== "action") return false;
  const low = rawName.toLowerCase();
  if (low === "read") return /^https?:\/\//i.test(String(input?.path ?? input?.file_path ?? "").trim());
  return Boolean(low) && low !== "need_decision" && !LOCAL_FILE_MUTATE_TOOLS.has(low);
}
const CREDENTIAL_KEY = /(?:token|password|passwd|secret|api[_-]?key|signature|authorization|credential)/i;
function queryHint(input: any, target: unknown): string {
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
function describeCall(pi: any, name: string, input: any) {
  if (name === "bash") {
    const command = String(input?.command ?? "");
    const target = isReadOnlyInspectionBash(name, input) ? command : curlQueryUrl(command);
    return { readOnly: !!target, target };
  }
  const target = name === "read" ? input?.path ?? input?.file_path : input?.url ?? input?.query ?? input?.pattern;
  const get = name === "fetch" && /^(GET|HEAD)$/i.test(input?.method ?? "GET") && !input?.body && /^https?:\/\//i.test(input?.url);
  const declared = (QUERY_TOOLS.has(name) || name.startsWith("mcp_")) && isHostReadOnlyTool(pi, name);
  return { readOnly: get || declared, target };
}
function observeChildToolSideEffects(
  pi: any, mode: StepMode, workDir: string, ev: any, details: Record<string, unknown> | undefined,
  onReadPath?: (rel: string) => void, onExternalSideEffect?: (ev: ExternalSideEffectEvent) => void,
): void {
  if (isUnexecutedToolResult(details)) return;
  const rawName = String(ev?.toolName ?? ""), low = rawName.toLowerCase();
  if (onReadPath && ev?.isError !== true && low === "read" && isFullCurrentRead(ev)) {
    const rawPath = typeof ev?.input?.path === "string" ? ev.input.path : (typeof ev?.input?.file_path === "string" ? ev.input.file_path : "");
    if (rawPath.trim()) {
      const safe = resolveSafeTargetRealpath(workDir, path.resolve(workDir, rawPath.trim()));
      if (!safe.escapesWorkspace && safe.relPath) onReadPath(safe.relPath);
    }
  }
  if (onExternalSideEffect && observeTool(pi, mode, rawName, ev.input)) {
    const call = describeCall(pi, low, ev.input);
    const hint = sanitizeReceiptText(queryHint(ev.input, call.target), 200);
    const rawText = (hint ? `target=${hint} • ` : "") + extractRawContentText(ev.content);
    const snippet = sanitizeReceiptText(rawText, 600), fullReceipt = sanitizeReceiptText(rawText, 4_000);
    const callId = typeof ev?.toolCallId === "string" && ev.toolCallId.trim() ? ev.toolCallId.trim() : undefined;
    const isErr = ev?.isError === true || (typeof details?.exitCode === "number" && details.exitCode !== 0);
    const rejected = isErr && details?.statusCode === 429 && low !== "bash";
    onExternalSideEffect({
      effect: call.readOnly || rejected ? undefined : "possible",
      toolName: rawName, phase: "result", ...(callId ? { callId } : {}), ...(isErr ? { isError: true } : {}),
      ...(snippet ? { receipt: snippet } : {}), ...(fullReceipt ? { fullReceipt } : {}),
    });
  }
}
function buildLoopGuardExtension(
  pi: any, rigor: RailsSettings["rigor"], mode: StepMode, workDir: string, readOnlyRepair: boolean,
  onStop: (reason: string) => void, onReadPath?: (rel: string) => void, onExternalSideEffect?: (ev: ExternalSideEffectEvent) => void,
) {
  const policy = getRigorPolicy(rigor);
  const loopGuard = new StageLoopGuard({ strict: rigor === "strict", repeatThreshold: policy.loopGuardRepeatThreshold });
  return (childPi: any) => {
    if (mode === "action" || (mode === "write" && readOnlyRepair)) {
      childPi.on("tool_call", (ev: any) => {
        const rawName = String(ev?.toolName ?? ""), name = rawName.toLowerCase();
        if (mode === "action" && LOCAL_FILE_MUTATE_TOOLS.has(name)) {
          return { block: true, reason: `当前步骤为 mode="action"（不改本地文件），已阻止 ${rawName}；如需改本地文件请改用 mode="write" 或在主会话修改。` };
        }
        const blockedExt = mode === "write" ? isWriteExternalTool(pi, rawName) : (name !== "need_decision" && !isHostReadOnlyTool(pi, rawName));
        if (!readOnlyRepair || !blockedExt) return undefined;
        const reason = mode === "write"
          ? `上一轮已执行过外部工具，为防重复提交外部副作用，本返修轮次已锁定外部工具 ${rawName}（仅可修改本地文件、运行 bash 或补充说明）；如需重放请调用 need_decision。`
          : `上一轮已执行过外部工具，为防重复产生外部副作用，本返修轮次已锁定只读补证模式，已阻止 ${rawName}；如需人工核对或重放请调用 need_decision。`;
        return { block: true, reason };
      });
    }
    childPi.on("tool_result", (ev: any) => {
      const details = ev?.details && typeof ev.details === "object" && !Array.isArray(ev.details) ? ev.details as Record<string, unknown> : undefined;
      observeChildToolSideEffects(pi, mode, workDir, ev, details, onReadPath, onExternalSideEffect);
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
export async function executeStepTurn(input: ExecuteStepTurnInput): Promise<ExecuteStepTurnResult> {
  if (input.signal?.aborted) return { outcome: "aborted", assistantText: "", usage: ZERO_USAGE };
  const agentSpec = await resolveNativeAgentSpec({
    pi: input.pi, cwd: input.launchCwd ?? input.repoRoot, isProjectTrusted: input.isProjectTrusted, agentName: input.step.agent, projectOnly: input.projectAgentOnly,
  });
  if (input.signal?.aborted) return { outcome: "aborted", assistantText: "", usage: ZERO_USAGE };
  if (!input.projectAgentOnly && input.step.agent?.trim() && !agentSpec) {
    const missingApi = typeof input.pi?.pi?.discoverAgents !== "function" ? "（当前宿主未提供 discoverAgents 接口，拒绝静默回退为普通会话）" : "";
    return {
      outcome: "error", assistantText: "", usage: ZERO_USAGE,
      error: `未找到指定的专员定义 "${input.step.agent.trim()}"${missingApi}（请确认 .omp/agents/${input.step.agent.trim()}.md 存在或为内置专员名；临时视角请改用内联 instructions）。`,
    };
  }
  const fullOmp = input.isProjectTrusted && input.noContextFiles !== true;
  const enableLsp = fullOmp || Boolean(agentSpec?.tools?.includes("lsp"));
  const { model, thinking } = resolveModelSpec(pickModelSpec(input, agentSpec), input.hostCtx, input.pi?.pi?.settings);
  const usedAgentModel = Boolean(agentSpec && agentSpec.source !== "bundled" && !normalizeModelSpec(input.step.model) && !(input.escalateModel && normalizeModelSpec(input.settings.brainModel)));
  const thinkingLevel = thinking ?? (usedAgentModel ? agentSpec?.thinkingLevel : undefined);
  let decision: StepDecisionRequest | undefined, loopStopReason: string | undefined, childSession: any = null, hadExternalSideEffect = false;
  const readPaths = new Set<string>(), { effectiveInput, repairLock, scopeMode, lockWriteExternal } = resolveRepairLock(input);
  const recordSideEffect = (ev: ExternalSideEffectEvent): void => { hadExternalSideEffect = true; input.onExternalSideEffect?.(ev); };
  const safeAbortChild = (): void => { try { Promise.resolve(childSession?.abort?.()).catch(() => undefined); } catch (err) { void err; } };
  const needDecisionTool = buildNeedDecisionTool((req) => { decision = req; safeAbortChild(); });
  const guardExtension = buildLoopGuardExtension(
    input.pi, input.settings.rigor, input.step.mode, input.workDir, repairLock,
    (reason) => { loopStopReason = reason; safeAbortChild(); }, (rel) => readPaths.add(rel), recordSideEffect,
  );
  const onAbort = () => safeAbortChild();
  input.signal?.addEventListener("abort", onAbort, { once: true });
  const allowDecision = input.noContextFiles !== true, customTools = allowDecision ? [needDecisionTool] : [];
  try {
    const inMem = input.pi?.pi?.SessionManager?.inMemory?.(input.workDir);
    const agentId = `rails-v2-${input.step.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
    const childSettings = buildIsolatedChildSettings(input.pi), stepPromptBlock = buildStepSystemPrompt(effectiveInput, agentSpec);
    const created = await withChildReentryGuard<any>(() => input.pi.pi.createAgentSession({
      cwd: input.workDir, agentId, parentTaskPrefix: agentId, taskDepth: 1, modelRegistry: input.hostCtx?.modelRegistry,
      ...(inMem ? { sessionManager: inMem } : {}), ...(model ? { model } : {}), ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(childSettings ? { settings: childSettings } : {}),
      hasUI: false, autoApprove: true, memoryEnabled: false, bindProcessState: false, noContextFiles: input.noContextFiles === true,
      enableMCP: fullOmp, enableLsp,
      ...(fullOmp ? {} : { disableExtensionDiscovery: true, skills: [], preloadedCustomToolPaths: [], promptTemplates: [], slashCommands: [] }),
      systemPrompt: (base: unknown) => appendStepSystemPrompt(base, stepPromptBlock), customTools,
      preloadedPreparedExtensions: [{ path: "<omp-rails-guard>", resolvedPath: "<omp-rails-guard>", factory: guardExtension, error: null }],
    }));
    childSession = created.session;
    if (input.signal?.aborted) return { outcome: "aborted", assistantText: "", usage: ZERO_USAGE };
    await applyChildToolScope(childSession, input.pi, scopeMode, agentSpec, allowDecision, lockWriteExternal);
    const unsubscribe = typeof childSession?.subscribe === "function"
      ? childSession.subscribe((ev: any) => {
          if (ev?.type === "tool_execution_start" && typeof ev.toolName === "string") {
            input.onActivity?.(`${input.step.title}: ${ev.toolName}`);
            if (observeTool(input.pi, input.step.mode, ev.toolName, ev.args ?? ev.input)) {
              const callId = typeof ev?.toolCallId === "string" && ev.toolCallId.trim() ? ev.toolCallId.trim() : undefined;
              recordSideEffect({ toolName: ev.toolName, phase: "start", effect: "pending", callId });
            }
          } else if (ev?.type === "message_end" && ev.message) {
            const role = ev.message.role;
            if (role === "user" || role === "assistant" || role === "toolResult") input.onMessage?.(ev.message);
          }
        })
      : undefined;
    try {
      input.onActivity?.(`${input.step.title}: 运行中`);
      await childSession.prompt(buildStepUserPrompt(effectiveInput));
    } finally { unsubscribe?.(); }
    const msgs = Array.isArray(childSession?.messages) ? childSession.messages : [];
    return classifyTurnOutcome(msgs, { decision, loopStopReason, externalAborted: Boolean(input.signal?.aborted), readPaths: [...readPaths], hadExternalSideEffect });
  } catch (err) {
    const msgs = Array.isArray(childSession?.messages) ? childSession.messages : [];
    return classifyTurnOutcome(msgs, { decision, loopStopReason, externalAborted: Boolean(input.signal?.aborted), thrownErr: err, readPaths: [...readPaths], hadExternalSideEffect });
  } finally {
    input.signal?.removeEventListener("abort", onAbort);
    try { await childSession?.dispose?.(); } catch (disposeErr) { void disposeErr; }
  }
}
