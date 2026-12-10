import { appendLoopGuardNotice, StageLoopGuard } from "../core/loop-guard.ts";
import { buildProjectOrientation } from "../core/orientation.ts";
import { normalizeUsageSummary, resolveModelSpec } from "../core/settings.ts";
import type { EnhanceSettings, StepDecisionRequest, StepState, UsageSummary } from "../core/types.ts";

export const CHILD_REENTRY_ENV = "OMP_ENHANCE_V2_CHILD";
export const READ_ONLY_TOOLS = ["read", "grep", "find", "glob", "lsp", "ast_grep", "web_search"] as const;
export const WRITE_TOOLS_DEFAULT = ["read", "edit", "write", "bash", "grep", "find", "glob", "lsp", "ast_grep", "web_search"] as const;
const FORBIDDEN_BACKGROUND_TOOLS = new Set([
  "manage_skill", "learn", "memory_edit", "retain", "context_notes", "new_context",
  "dag_run", "dag_control", "dag_apply", "project_audit",
]);

let activeChildCreates = 0;

export function isRecursiveExtensionReentry(rawPi: any): boolean {
  if (activeChildCreates > 0 || process.env[CHILD_REENTRY_ENV] === "1") return true;
  if (typeof rawPi?.taskDepth === "number" && rawPi.taskDepth > 0) return true;
  const agentId = typeof rawPi?.agentId === "string"
    ? rawPi.agentId
    : (typeof rawPi?.pi?.agentId === "string" ? rawPi.pi.agentId : "");
  return agentId.startsWith("enhance-v2-");
}

async function withChildReentryGuard<T>(fn: () => Promise<T>): Promise<T> {
  const prev = activeChildCreates === 0 ? process.env[CHILD_REENTRY_ENV] : undefined;
  activeChildCreates += 1;
  process.env[CHILD_REENTRY_ENV] = "1";
  try {
    return await fn();
  } finally {
    activeChildCreates -= 1;
    if (activeChildCreates === 0) {
      if (prev === undefined) delete process.env[CHILD_REENTRY_ENV];
      else process.env[CHILD_REENTRY_ENV] = prev;
    }
  }
}

export interface DiscoveredAgentSpec {
  name: string;
  source?: string;
  tools?: string[];
  model?: string | string[];
  thinkingLevel?: string;
  systemPrompt?: string;
  prompt?: string;
}

export async function resolveNativeAgentSpec(input: {
  pi: any;
  cwd: string;
  isProjectTrusted: boolean;
  agentName?: string;
}): Promise<DiscoveredAgentSpec | null> {
  if (!input.agentName?.trim() || typeof input.pi?.pi?.discoverAgents !== "function") return null;
  try {
    const discovered = await input.pi.pi.discoverAgents(input.cwd);
    const list: DiscoveredAgentSpec[] = Array.isArray(discovered?.agents) ? discovered.agents : [];
    const target = input.agentName.trim().toLowerCase();
    const match = list.find((a) => a?.name?.toLowerCase() === target);
    if (!match) return null;
    if (!input.isProjectTrusted && match.source === "project") return null;
    return match;
  } catch {
    return null;
  }
}

function createChildSettingsProxy(baseSettings: any): any {
  if (!baseSettings || typeof baseSettings !== "object") return undefined;
  return new Proxy(baseSettings, {
    get(target, prop, receiver) {
      if (prop === "get") {
        return (key: string, ...rest: unknown[]) => {
          if (key === "advisor.enabled" || key === "autolearn.enabled" || key === "memory.enabled") return false;
          return typeof target.get === "function" ? target.get(key, ...rest) : undefined;
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function extractAssistantText(messages: readonly any[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role !== "assistant") continue;
    if (typeof m.content === "string" && m.content.trim()) return m.content.trim();
    if (Array.isArray(m.content)) {
      const text = m.content
        .filter((b: any) => b?.type === "text" && typeof b.text === "string")
        .map((b: any) => b.text)
        .join("\n")
        .trim();
      if (text) return text;
    }
  }
  return "";
}

function sumSessionUsage(messages: readonly any[]): UsageSummary {
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  for (const m of messages) {
    if (m?.role !== "assistant") continue;
    const u = normalizeUsageSummary(m.usage);
    if (!u) continue;
    inputTokens += u.inputTokens;
    outputTokens += u.outputTokens;
    costUsd += u.costUsd;
  }
  return { inputTokens, outputTokens, costUsd };
}

function resolveStepTools(mode: "read" | "write", agentSpec: DiscoveredAgentSpec | null): string[] {
  const base = mode === "read" ? [...READ_ONLY_TOOLS] : [...WRITE_TOOLS_DEFAULT];
  if (!agentSpec?.tools?.length) return base;
  const filtered = agentSpec.tools.filter((t) => !FORBIDDEN_BACKGROUND_TOOLS.has(t));
  if (mode === "read") {
    const readSet = new Set<string>(READ_ONLY_TOOLS);
    const inter = filtered.filter((t) => readSet.has(t));
    return inter.length > 0 ? inter : [...READ_ONLY_TOOLS];
  }
  return filtered.length > 0 ? filtered : base;
}

export interface ExecuteStepTurnInput {
  pi: any;
  hostCtx: any;
  settings: EnhanceSettings;
  step: StepState;
  workDir: string;
  repoRoot: string;
  isProjectTrusted: boolean;
  upstreamSummaries: readonly { id: string; title: string; summary: string }[];
  repairFeedback?: string;
  escalateModel?: boolean;
  signal?: AbortSignal;
  onActivity?: (label: string) => void;
  onMessage?: (msg: unknown) => void;
}

export interface ExecuteStepTurnResult {
  outcome: "done" | "needs_decision" | "loop_stopped" | "aborted" | "error";
  assistantText: string;
  decision?: StepDecisionRequest;
  error?: string;
  usage: UsageSummary;
}

function buildStepSystemPrompt(input: ExecuteStepTurnInput, agentSpec: DiscoveredAgentSpec | null): string {
  const orient = buildProjectOrientation(input.workDir);
  const customBody = (agentSpec?.systemPrompt ?? agentSpec?.prompt ?? "").trim();
  const blocks = [
    `You are executing step "${input.step.title}" (mode: ${input.step.mode}) inside a clean, isolated session.`,
    input.step.mode === "read"
      ? "Stay strictly read-only. Ground every claim in files or commands you actually observed. Finish with a concise factual report."
      : "You are working inside an isolated workspace. Make clean, minimal changes directly on disk and verify your work. Only call `need_decision` if you hit a genuine ambiguity that requires the human user's decision.",
    "Never invent file paths, test results, or external facts. Do not attempt to write global skills or memory.",
    `<project-orientation>\n${orient}\n</project-orientation>`,
  ];
  if (customBody) blocks.push(`<agent-profile name="${agentSpec!.name}">\n${customBody}\n</agent-profile>`);
  if (input.step.instructions) blocks.push(`<step-instructions>\n${input.step.instructions}\n</step-instructions>`);
  return blocks.join("\n\n");
}

function buildStepUserPrompt(input: ExecuteStepTurnInput): string {
  const parts = [`Task goal:\n${input.step.goal}`];
  if (input.upstreamSummaries.length > 0) {
    const lines = input.upstreamSummaries.map((u) => `- [${u.id}] ${u.title}:\n${u.summary}`).join("\n\n");
    parts.push(`Upstream completed steps:\n${lines}`);
  }
  if (input.step.answer) {
    parts.push(`Human user decision for your earlier question:\n${input.step.answer}`);
  }
  if (input.repairFeedback) {
    parts.push(`Previous check failed — fix the root cause and re-verify:\n${input.repairFeedback}`);
  }
  return parts.join("\n\n");
}

function pickModelSpec(input: ExecuteStepTurnInput, agentSpec: DiscoveredAgentSpec | null): string | undefined {
  if (input.step.model) return input.step.model;
  if (input.escalateModel && input.settings.brainModel) return input.settings.brainModel;
  const agentModel = Array.isArray(agentSpec?.model) ? agentSpec.model[0] : agentSpec?.model;
  if (agentModel) return agentModel;
  return input.step.mode === "read"
    ? (input.settings.brainModel || undefined)
    : (input.settings.workerModel || undefined);
}

function buildNeedDecisionTool(onDecision: (req: StepDecisionRequest) => void) {
  return {
    name: "need_decision",
    label: "Need Decision",
    description: "Pause this step and ask the human user to resolve a genuine ambiguity or product trade-off.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "Clear plain-language question for the user." },
        options: { type: "array", items: { type: "string" }, description: "Optional short choices." },
      },
      required: ["question"],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      const q = typeof params?.question === "string" ? params.question.trim() : "";
      const opts = Array.isArray(params?.options)
        ? params.options.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : undefined;
      onDecision({ question: q || "需要你确认下一步做法。", ...(opts?.length ? { options: opts } : {}), askedAt: Date.now() });
      return { content: [{ type: "text", text: "Paused for user decision." }] };
    },
  };
}

function buildLoopGuardExtension(strict: boolean, onStop: (reason: string) => void) {
  const loopGuard = new StageLoopGuard({ strict });
  return (childPi: any) => {
    childPi.on("tool_result", (ev: any) => {
      const res = loopGuard.observeToolResult({
        toolName: ev?.toolName ?? "",
        input: ev?.input,
        content: ev?.content,
        details: ev?.details,
        isError: Boolean(ev?.isError),
      });
      if (res.severity === "stop") {
        onStop(res.reason ?? "loop guard stopped repeated thrashing");
        return undefined;
      }
      if ((res.severity === "nudge" || res.severity === "escalate") && res.notice) {
        const nextContent = appendLoopGuardNotice(ev?.content, res.notice);
        if (nextContent) return { content: nextContent };
      }
      return undefined;
    });
  };
}

export async function executeStepTurn(input: ExecuteStepTurnInput): Promise<ExecuteStepTurnResult> {
  if (input.signal?.aborted) {
    return { outcome: "aborted", assistantText: "", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
  }
  const agentSpec = await resolveNativeAgentSpec({
    pi: input.pi,
    cwd: input.repoRoot,
    isProjectTrusted: input.isProjectTrusted,
    agentName: input.step.agent,
  });
  const allowedTools = resolveStepTools(input.step.mode, agentSpec);
  const { model, thinking } = resolveModelSpec(pickModelSpec(input, agentSpec), input.hostCtx);
  const thinkingLevel = thinking ?? agentSpec?.thinkingLevel;

  let decision: StepDecisionRequest | undefined;
  let loopStopReason: string | undefined;
  let childSession: any = null;

  const needDecisionTool = buildNeedDecisionTool((req) => {
    decision = req;
    childSession?.abort?.();
  });
  const guardExtension = buildLoopGuardExtension(input.settings.rigor === "strict", (reason) => {
    loopStopReason = reason;
    childSession?.abort?.();
  });
  const onAbort = () => {
    try { childSession?.abort?.(); } catch { return; }
  };
  input.signal?.addEventListener("abort", onAbort, { once: true });

  const customTools = input.step.mode === "write" ? [needDecisionTool] : [];
  const toolNames = input.step.mode === "write" ? [...allowedTools, "need_decision"] : allowedTools;

  try {
    const inMem = input.pi?.pi?.SessionManager?.inMemory?.(input.workDir);
    const agentId = `enhance-v2-${input.step.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
    const created = await withChildReentryGuard<any>(() => input.pi.pi.createAgentSession({
      cwd: input.workDir, agentId, parentTaskPrefix: agentId, taskDepth: 1,
      modelRegistry: input.hostCtx?.modelRegistry,
      ...(inMem ? { sessionManager: inMem } : {}),
      ...(model ? { model } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      settings: createChildSettingsProxy(input.pi?.pi?.settings),
      hasUI: false, autoApprove: true, enableMemory: false, bindProcessState: false,
      disableExtensionDiscovery: true, noContextFiles: false,
      enableMCP: Boolean(input.isProjectTrusted), enableLsp: allowedTools.includes("lsp"),
      preloadedCustomToolPaths: [], promptTemplates: [], slashCommands: [],
      customSystemPrompt: buildStepSystemPrompt(input, agentSpec),
      customTools,
      preloadedPreparedExtensions: [{ path: "<enhance-v2-guard>", resolvedPath: "<enhance-v2-guard>", factory: guardExtension, error: null }],
      restrictToolNames: true, toolNames, allowRestrictedCustomTools: true,
    }));
    childSession = created.session;

    const unsubscribe = typeof childSession?.subscribe === "function"
      ? childSession.subscribe((ev: any) => {
          if (ev?.type === "tool_execution_start" && typeof ev.toolName === "string") {
            input.onActivity?.(`${input.step.title}: ${ev.toolName}`);
          } else if (ev?.type === "message_end" && ev.message) {
            const role = ev.message.role;
            if (role === "user" || role === "assistant" || role === "toolResult") input.onMessage?.(ev.message);
          }
        })
      : undefined;

    try {
      input.onActivity?.(`${input.step.title}: 运行中`);
      await childSession.prompt(buildStepUserPrompt(input));
    } finally {
      unsubscribe?.();
    }

    const messages: any[] = Array.isArray(childSession?.messages) ? childSession.messages : [];
    const usage = sumSessionUsage(messages);
    const assistantText = extractAssistantText(messages);
    if (decision) return { outcome: "needs_decision", assistantText, decision, usage };
    if (loopStopReason) return { outcome: "loop_stopped", assistantText, error: loopStopReason, usage };
    if (input.signal?.aborted) return { outcome: "aborted", assistantText, usage };
    return { outcome: "done", assistantText, usage };
  } catch (err) {
    const messages: any[] = Array.isArray(childSession?.messages) ? childSession.messages : [];
    const usage = sumSessionUsage(messages);
    if (decision) return { outcome: "needs_decision", assistantText: extractAssistantText(messages), decision, usage };
    if (loopStopReason) return { outcome: "loop_stopped", assistantText: extractAssistantText(messages), error: loopStopReason, usage };
    if (input.signal?.aborted) return { outcome: "aborted", assistantText: "", usage };
    return { outcome: "error", assistantText: extractAssistantText(messages), error: err instanceof Error ? err.message : String(err), usage };
  } finally {
    input.signal?.removeEventListener("abort", onAbort);
    try { await childSession?.dispose?.(); } catch (disposeErr) { void disposeErr; }
  }
}
