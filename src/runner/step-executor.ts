import { appendLoopGuardNotice, StageLoopGuard } from "../core/loop-guard.ts";
import { buildProjectOrientation } from "../core/orientation.ts";
import { getRigorPolicy, isHostReadOnlyTool, normalizeModelSpec, normalizeUsageSummary, resolveModelSpec } from "../core/settings.ts";
import type { RailsSettings, StepDecisionRequest, StepMode, StepState, UsageSummary } from "../core/types.ts";

const LOCAL_FILE_WRITE_TOOLS = new Set(["write", "edit", "multi_edit", "patch", "apply_patch", "notebook_edit"]);

export const CHILD_REENTRY_ENV = "OMP_RAILS_V2_CHILD";

let activeChildCreates = 0;
let savedChildReentryEnv: string | undefined;

export function isRecursiveExtensionReentry(rawPi: any): boolean {
  if (activeChildCreates > 0 || process.env[CHILD_REENTRY_ENV] === "1") return true;
  if (typeof rawPi?.taskDepth === "number" && rawPi.taskDepth > 0) return true;
  const agentId = typeof rawPi?.agentId === "string"
    ? rawPi.agentId
    : (typeof rawPi?.pi?.agentId === "string" ? rawPi.pi.agentId : "");
  return agentId.startsWith("rails-v2-");
}

async function withChildReentryGuard<T>(fn: () => Promise<T>): Promise<T> {
  if (activeChildCreates === 0) savedChildReentryEnv = process.env[CHILD_REENTRY_ENV];
  activeChildCreates += 1;
  process.env[CHILD_REENTRY_ENV] = "1";
  try {
    return await fn();
  } finally {
    activeChildCreates -= 1;
    if (activeChildCreates === 0) {
      if (savedChildReentryEnv === undefined) delete process.env[CHILD_REENTRY_ENV];
      else process.env[CHILD_REENTRY_ENV] = savedChildReentryEnv;
      savedChildReentryEnv = undefined;
    }
  }
}

export interface DiscoveredAgentSpec {
  name: string; source?: string; tools?: string[]; model?: string | string[];
  thinkingLevel?: string; systemPrompt?: string; prompt?: string;
}

export async function resolveNativeAgentSpec(input: {
  pi: any; cwd: string; isProjectTrusted: boolean; agentName?: string; projectOnly?: boolean;
}): Promise<DiscoveredAgentSpec | null> {
  if (!input.agentName?.trim() || typeof input.pi?.pi?.discoverAgents !== "function") return null;
  try {
    const discovered = await input.pi.pi.discoverAgents(input.cwd);
    const list: DiscoveredAgentSpec[] = Array.isArray(discovered?.agents) ? discovered.agents : [];
    const target = input.agentName.trim().toLowerCase();
    const match = list.find((a) => a?.name?.toLowerCase() === target);
    if (input.projectOnly) {
      return match && match.source === "project" && input.isProjectTrusted ? match : null;
    }
    if (!match) return null;
    if (!input.isProjectTrusted && match.source === "project") {
      const rawBundled = input.pi?.pi?.BUNDLED_AGENTS;
      const resolvedBundled = typeof rawBundled === "function" ? rawBundled() : rawBundled;
      const bundled: DiscoveredAgentSpec[] = Array.isArray(resolvedBundled) ? resolvedBundled : [];
      return bundled.find((a) => a?.name?.toLowerCase() === target) ?? null;
    }
    return match;
  } catch {
    return null;
  }
}

export function buildIsolatedChildSettings(pi: any): unknown {
  const base = pi?.pi?.settings;
  if (!base || typeof base !== "object") return undefined;
  const overrides = { "memory.backend": "off", "autolearn.enabled": false, "advisor.enabled": false };
  if (typeof pi?.pi?.createSubagentSettings === "function") {
    try { return pi.pi.createSubagentSettings(base, overrides); } catch (err) { void err; }
  }
  if (typeof base.overlay === "function") {
    try { return base.overlay(overrides, { derived: true }); } catch (err) { void err; }
  }
  return undefined;
}

function getLastAssistantMessage(messages: readonly any[]): any | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) if (messages[i]?.role === "assistant") return messages[i];
  return undefined;
}

function extractAssistantText(messages: readonly any[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role !== "assistant") continue;
    if (typeof m.content === "string" && m.content.trim()) return m.content.trim();
    if (Array.isArray(m.content)) {
      const text = m.content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("\n").trim();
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

export async function applyChildToolScope(
  childSession: any, pi: any, mode: StepMode, agentSpec: DiscoveredAgentSpec | null,
): Promise<string[] | null> {
  if (typeof childSession?.getActiveToolNames !== "function" || typeof childSession?.setActiveToolsByName !== "function") return null;
  const baseActive: string[] = childSession.getActiveToolNames();
  const allMounted = new Set<string>(typeof childSession?.getAllToolNames === "function" ? childSession.getAllToolNames() : baseActive);
  const filterMode = (list: readonly string[]): string[] =>
    mode === "read"
      ? list.filter((t) => isHostReadOnlyTool(pi, t))
      : (mode === "action" ? list.filter((t) => !LOCAL_FILE_WRITE_TOOLS.has(t.toLowerCase())) : [...list]);
  const declared = agentSpec?.tools?.length ? agentSpec.tools.filter((t) => allMounted.has(t)) : [];
  const scoped = declared.length > 0 ? filterMode(declared) : [];
  let desired = scoped.length > 0 ? scoped : filterMode(baseActive);
  if (mode !== "read" && allMounted.has("need_decision")) desired = [...new Set([...desired, "need_decision"])];
  await childSession.setActiveToolsByName(desired);
  return desired;
}

export interface ExecuteStepTurnInput {
  pi: any; hostCtx: any; settings: RailsSettings; step: StepState; workDir: string; repoRoot: string;
  launchCwd?: string; isProjectTrusted: boolean; noContextFiles?: boolean; projectAgentOnly?: boolean;
  upstreamSummaries: readonly { id: string; title: string; summary: string }[];
  runContext?: string; repairFeedback?: string; escalateModel?: boolean;
  signal?: AbortSignal; onActivity?: (label: string) => void; onMessage?: (msg: unknown) => void;
}

export interface ExecuteStepTurnResult {
  outcome: "done" | "needs_decision" | "loop_stopped" | "aborted" | "error";
  assistantText: string; decision?: StepDecisionRequest; error?: string; usage: UsageSummary;
}

export function appendStepSystemPrompt(base: unknown, stepBlock: string): unknown {
  if (Array.isArray(base)) return [...base, stepBlock];
  if (typeof base === "string" && base.trim()) return `${base.trimEnd()}\n\n${stepBlock}`;
  return stepBlock;
}

function buildStepSystemPrompt(input: ExecuteStepTurnInput, agentSpec: DiscoveredAgentSpec | null): string {
  const orient = buildProjectOrientation(input.workDir);
  const customBody = (agentSpec?.systemPrompt ?? agentSpec?.prompt ?? "").trim();
  const blocks = [
    `You are executing step "${input.step.title}" (mode: ${input.step.mode}) inside a clean, isolated session.`,
    input.step.mode === "read"
      ? "Stay strictly read-only. Separate verified facts (citing observed files/lines) from inferences; "
        + "explicitly flag unverified APIs, gaps, or uncovered scope instead of guessing to pad your answer. Finish with a concise factual report."
      : (input.step.mode === "action"
        ? "You have full OMP external/interactive capabilities (browser/eval, MCP, LSP, commands) inside a clean session, but MUST NOT modify local workspace files. "
          + "Only call `need_decision` if you hit a genuine ambiguity or action requiring the human user's decision. Finish with a concise factual report."
        : "You are working inside an isolated workspace. Make clean, minimal changes directly on disk; this assignment explicitly instructs you to run relevant verification checks/tests after editing. "
          + "Do not add narrating or redundant code comments; express intent through clear names, types, and tests instead. "
          + "In your final summary, state concrete changes made, exact verification commands/results, and any unverified scope or remaining risk — never claim unverified fixes. "
          + "Only call `need_decision` if you hit a genuine ambiguity that requires the human user's decision."),
    "Never invent file paths, APIs, test results, or external facts. Do not attempt to write global skills or memory.",
    `<project-orientation>\n${orient}\n</project-orientation>`,
  ];
  if (customBody) blocks.push(`<agent-profile name="${agentSpec!.name}">\n${customBody}\n</agent-profile>`);
  if (input.step.instructions) blocks.push(`<step-instructions>\n${input.step.instructions}\n</step-instructions>`);
  return blocks.join("\n\n");
}

export function buildStepUserPrompt(input: Pick<ExecuteStepTurnInput, "step" | "upstreamSummaries" | "runContext" | "repairFeedback">): string {
  const parts = [`Task goal:\n${input.step.goal}`];
  if (input.runContext?.trim() && !input.step.goal.includes(input.runContext.trim())) {
    parts.push(`Background & constraints:\n${input.runContext.trim()}`);
  }
  if (input.step.acceptance?.length) {
    parts.push(`Observable acceptance criteria & constraints (satisfy every item):\n- ${input.step.acceptance.join("\n- ")}`);
  }
  if (input.upstreamSummaries.length > 0) {
    const lines = input.upstreamSummaries.map((u) => `- [${u.id}] ${u.title}:\n${u.summary}`).join("\n\n");
    parts.push(`Upstream completed steps:\n${lines}`);
  }
  if (input.step.conflictFiles?.length) {
    parts.push(`Merge conflicts present in workspace — resolve conflict markers cleanly in:\n- ${input.step.conflictFiles.join("\n- ")}`);
  }
  if (input.step.decisionHistory?.length) {
    const qa = input.step.decisionHistory.map((d, i) => {
      const opts = d.options?.length ? ` [Options: ${d.options.join(" | ")}]` : "";
      return `${i + 1}. Q: ${d.question}${opts}\n   Human answer: ${d.answer}`;
    }).join("\n");
    parts.push(`Human user decisions for this step (satisfy all confirmed choices; later corrections supersede earlier ones):\n${qa}`);
  } else if (input.step.answer) {
    parts.push(`Human user decision for your earlier question:\n${input.step.answer}`);
  }
  if (input.repairFeedback) {
    const header = input.step.attempt >= 3
      ? `Previous check failed repeatedly (attempt ${input.step.attempt}) — stop patching on the same assumption; explicitly state and falsify your root-cause premise before editing:`
      : "Previous check failed — fix the root cause and re-verify:";
    parts.push(`${header}\n${input.repairFeedback}`);
  }
  return parts.join("\n\n");
}

export function pickModelSpec(
  input: Pick<ExecuteStepTurnInput, "step" | "settings" | "escalateModel">,
  agentSpec: DiscoveredAgentSpec | null,
): string | undefined {
  const stepModel = normalizeModelSpec(input.step.model);
  if (stepModel) return stepModel;
  if (input.escalateModel) return normalizeModelSpec(input.settings.brainModel);
  if (agentSpec && agentSpec.source !== "bundled") {
    const rawCustom = Array.isArray(agentSpec.model) ? agentSpec.model[0] : agentSpec.model;
    const customModel = normalizeModelSpec(rawCustom);
    if (customModel) return customModel;
  }
  return normalizeModelSpec(input.step.mode === "read" ? input.settings.brainModel : input.settings.workerModel);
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

function buildLoopGuardExtension(rigor: RailsSettings["rigor"], mode: StepMode, onStop: (reason: string) => void) {
  const policy = getRigorPolicy(rigor);
  const loopGuard = new StageLoopGuard({ strict: rigor === "strict", repeatThreshold: policy.loopGuardRepeatThreshold });
  return (childPi: any) => {
    if (mode === "action") {
      childPi.on("tool_call", (ev: any) => {
        const name = String(ev?.toolName ?? "").toLowerCase();
        if (!LOCAL_FILE_WRITE_TOOLS.has(name)) return undefined;
        return { block: true, reason: `当前步骤为 mode="action"（不改本地文件），已阻止 ${ev.toolName}；如需改本地文件请改用 mode="write" 或在主会话修改。` };
      });
    }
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

export function classifyTurnOutcome(
  messages: readonly any[],
  flags: { decision?: StepDecisionRequest; loopStopReason?: string; externalAborted: boolean; thrownErr?: unknown },
): ExecuteStepTurnResult {
  const usage = sumSessionUsage(messages);
  const assistantText = extractAssistantText(messages);
  if (flags.externalAborted) return { outcome: "aborted", assistantText, usage };
  if (flags.decision) return { outcome: "needs_decision", assistantText, decision: flags.decision, usage };
  if (flags.loopStopReason) return { outcome: "loop_stopped", assistantText, error: flags.loopStopReason, usage };
  if (flags.thrownErr !== undefined) {
    return { outcome: "error", assistantText, error: flags.thrownErr instanceof Error ? flags.thrownErr.message : String(flags.thrownErr), usage };
  }
  const lastAssistant = getLastAssistantMessage(messages);
  if (lastAssistant?.stopReason === "error") {
    const errMsg = typeof lastAssistant.errorMessage === "string" && lastAssistant.errorMessage.trim()
      ? lastAssistant.errorMessage.trim()
      : "Model request failed (stopReason=error)";
    return { outcome: "error", assistantText, error: errMsg, usage };
  }
  if (lastAssistant?.stopReason === "length") {
    return { outcome: "error", assistantText, error: "模型输出因达到长度上限截断 (stopReason=length)，结果不完整，已拒绝判定通过。", usage };
  }
  if (lastAssistant?.stopReason === "aborted") {
    return { outcome: "aborted", assistantText, usage };
  }
  return { outcome: "done", assistantText, usage };
}

export async function executeStepTurn(input: ExecuteStepTurnInput): Promise<ExecuteStepTurnResult> {
  if (input.signal?.aborted) {
    return { outcome: "aborted", assistantText: "", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
  }
  const agentSpec = await resolveNativeAgentSpec({
    pi: input.pi, cwd: input.launchCwd ?? input.repoRoot, isProjectTrusted: input.isProjectTrusted,
    agentName: input.step.agent, projectOnly: input.projectAgentOnly,
  });
  if (input.signal?.aborted) return { outcome: "aborted", assistantText: "", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
  if (!input.projectAgentOnly && input.step.agent?.trim() && typeof input.pi?.pi?.discoverAgents === "function" && !agentSpec) {
    return {
      outcome: "error", assistantText: "", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      error: `未找到指定的专员定义 "${input.step.agent.trim()}"（请确认 .omp/agents/${input.step.agent.trim()}.md 存在或为内置专员名；临时视角请改用内联 instructions）。`,
    };
  }
  const fullOmp = input.isProjectTrusted && input.noContextFiles !== true;
  const enableLsp = fullOmp || Boolean(agentSpec?.tools?.includes("lsp"));
  const { model, thinking } = resolveModelSpec(pickModelSpec(input, agentSpec), input.hostCtx, input.pi?.pi?.settings);
  const usedAgentModel = Boolean(agentSpec && agentSpec.source !== "bundled" && !normalizeModelSpec(input.step.model) && !(input.escalateModel && normalizeModelSpec(input.settings.brainModel)));
  const thinkingLevel = thinking ?? (usedAgentModel ? agentSpec?.thinkingLevel : undefined);

  let decision: StepDecisionRequest | undefined, loopStopReason: string | undefined, childSession: any = null;
  const safeAbortChild = (): void => { try { Promise.resolve(childSession?.abort?.()).catch(() => undefined); } catch (err) { void err; } };
  const needDecisionTool = buildNeedDecisionTool((req) => { decision = req; safeAbortChild(); });
  const guardExtension = buildLoopGuardExtension(input.settings.rigor, input.step.mode, (reason) => { loopStopReason = reason; safeAbortChild(); });
  const onAbort = () => safeAbortChild();
  input.signal?.addEventListener("abort", onAbort, { once: true });
  const customTools = input.step.mode !== "read" ? [needDecisionTool] : [];

  try {
    const inMem = input.pi?.pi?.SessionManager?.inMemory?.(input.workDir);
    const agentId = `rails-v2-${input.step.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
    const childSettings = buildIsolatedChildSettings(input.pi);
    const stepPromptBlock = buildStepSystemPrompt(input, agentSpec);
    const created = await withChildReentryGuard<any>(() => input.pi.pi.createAgentSession({
      cwd: input.workDir, agentId, parentTaskPrefix: agentId, taskDepth: 1,
      modelRegistry: input.hostCtx?.modelRegistry,
      ...(inMem ? { sessionManager: inMem } : {}),
      ...(model ? { model } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(childSettings ? { settings: childSettings } : {}),
      hasUI: false, autoApprove: true, memoryEnabled: false, bindProcessState: false,
      noContextFiles: input.noContextFiles === true,
      enableMCP: fullOmp, enableLsp,
      ...(fullOmp ? {} : { disableExtensionDiscovery: true, skills: [], preloadedCustomToolPaths: [], promptTemplates: [], slashCommands: [] }),
      systemPrompt: (base: unknown) => appendStepSystemPrompt(base, stepPromptBlock),
      customTools,
      preloadedPreparedExtensions: [{ path: "<omp-rails-guard>", resolvedPath: "<omp-rails-guard>", factory: guardExtension, error: null }],
    }));
    childSession = created.session;
    if (input.signal?.aborted) {
      return { outcome: "aborted", assistantText: "", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
    }
    await applyChildToolScope(childSession, input.pi, input.step.mode, agentSpec);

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
    return classifyTurnOutcome(messages, { decision, loopStopReason, externalAborted: Boolean(input.signal?.aborted) });
  } catch (err) {
    const messages: any[] = Array.isArray(childSession?.messages) ? childSession.messages : [];
    return classifyTurnOutcome(messages, { decision, loopStopReason, externalAborted: Boolean(input.signal?.aborted), thrownErr: err });
  } finally {
    input.signal?.removeEventListener("abort", onAbort);
    try { await childSession?.dispose?.(); } catch (disposeErr) { void disposeErr; }
  }
}
