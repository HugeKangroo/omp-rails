import { addUsage, normalizeUsageSummary, ZERO_USAGE } from "../core/settings.ts";
import { extractContentText } from "../core/tool-observation.ts";
import type { StepDecisionRequest, UsageSummary } from "../core/types.ts";
import type { DiscoveredAgentSpec, ExecuteStepTurnInput, ExecuteStepTurnResult, StructuredTurnOutput } from "./step-prompt.ts";

interface NativeSkill { name: string; filePath: string; hide?: boolean; }

export function prepareMethod(input: ExecuteStepTurnInput, agent: DiscoveredAgentSpec | null) {
  const { step, hostCtx, pi, isProjectTrusted, noContextFiles } = input;
  const source = agent?.filePath ?? agent?.source;
  const profile = agent?.systemPrompt ?? agent?.prompt ?? "";
  const explicitNames = new Set(step.useSkills ?? []);
  const selected = [...new Set([...(agent?.autoloadSkills ?? []), ...explicitNames])];
  if (!isProjectTrusted || noContextFiles) {
    if (step.useSkills?.length) throw new Error("当前会话不允许采用此前指定的方法。");
    return { skills: [], profile, output: undefined };
  }
  const output = agent?.structured ? agent.output : undefined;
  const available: readonly NativeSkill[] | undefined = hostCtx?.skills;
  if (!available && (selected.length || agent?.skills)) throw new Error("宿主没有提供可用 Skill 清单，无法核对指定方法。");
  const allowed: readonly NativeSkill[] | undefined = agent?.skills ? pi.pi.filterSkillsByAllowlist(available, agent.skills) : available;
  const skills = allowed?.slice();
  const preload = selected.map((name) => {
    const skill = available?.find((s) => s.name === name && (!s.hide || explicitNames.has(name)));
    const listed = allowed?.some((s) => s.name === name);
    if (!skill || (!listed && !explicitNames.has(name) && !agent?.autoloadSkills?.includes(name))) {
      throw new Error(`无法自动加载 Skill "${name}"。请检查可用范围、手动限制或改用其他方法。`);
    }
    if (!listed) skills!.push({ ...skill, hide: true });
    return skill;
  });
  async function load(session: any) {
    if (!agent && !preload.length) return;
    if (output !== undefined || preload.length > 0 || source) {
      step.method = { ...(source ? { source } : {}), ...(output !== undefined ? { output } : {}), skills: preload.map((s) => ({ name: s.name, path: s.filePath })) };
      input.persist?.();
    }
    for (const skill of preload) {
      const { message, details } = await pi.pi.buildSkillPromptMessage(skill, { args: "" }, "autoload", session);
      await session.sendCustomMessage({ customType: pi.pi.SKILL_PROMPT_MESSAGE_TYPE, content: message, display: false, details: { name: skill.name, path: details.path } }, { triggerTurn: false });
    }
  }
  return { skills, profile, output, load };
}

export function buildYieldCustomTool(pi: any, outputSchema: unknown) {
  if (outputSchema === undefined || typeof pi?.pi?.YieldTool !== "function") return null;
  const yt = new pi.pi.YieldTool({ outputSchema, outputSchemaMode: "strict" });
  return {
    name: "yield", label: yt.label ?? "Submit Result", approval: "read" as const,
    strict: yt.strict, lenientArgValidation: yt.lenientArgValidation,
    get description() { return yt.description; }, get parameters() { return yt.parameters; },
    resetTurnState: () => { yt.resetTurnState?.(); },
    execute: (id: string, params: Record<string, unknown>, a3?: any, a4?: any, a5?: any) => {
      const sig = typeof a3?.throwIfAborted === "function" ? a3 : (typeof a5?.throwIfAborted === "function" ? a5 : undefined);
      return yt.execute(id, params, sig, typeof a3 === "function" ? a3 : (typeof a4 === "function" ? a4 : undefined), sig === a5 ? a4 : a5);
    },
  };
}

function extractMockYieldData(items: readonly any[]): StructuredTurnOutput {
  const last = items.at(-1);
  if (!last) return { status: "invalid", error: "Missing yield tool call.", hasYield: false };
  if (last.status === "aborted") return { status: "invalid", error: String(last.error || "Aborted via yield."), hasYield: true };
  return last.status === "success" && last.data != null
    ? { status: "valid", data: last.data, hasYield: true }
    : { status: "invalid", error: "Subagent exited without valid yield data.", hasYield: true };
}

function finalizeYieldOutput(messages: readonly any[], assistantText: string, pi: any, outputSchema: unknown): StructuredTurnOutput {
  const yieldItems = messages
    .filter((m) => m?.role === "toolResult" && m?.toolName === "yield" && m?.details && typeof m.details === "object")
    .map((m) => m.details);
  if (typeof pi?.pi?.finalizeSubprocessOutput === "function") {
    const fin = pi.pi.finalizeSubprocessOutput({
      rawOutput: assistantText, exitCode: 0, stderr: "", yieldItems,
      outputSchema, outputSchemaMode: "strict", doneAborted: false, signalAborted: false,
    });
    const out = fin?.structuredOutput;
    return out?.status === "valid"
      ? { status: "valid", data: out.data, hasYield: yieldItems.length > 0 }
      : { status: "invalid", error: out?.error ?? (fin?.stderr || "Invalid yield output."), hasYield: yieldItems.length > 0 };
  }
  return extractMockYieldData(yieldItems);
}

function sumSessionUsage(messages: readonly any[]): UsageSummary {
  let total = ZERO_USAGE;
  for (const m of messages) if (m?.role === "assistant") { const u = normalizeUsageSummary(m.usage); if (u) total = addUsage(total, u); }
  return total;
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
  flags: {
    decision?: StepDecisionRequest; loopStopReason?: string; externalAborted: boolean;
    thrownErr?: unknown; readPaths?: string[]; hadExternalSideEffect?: boolean;
    pi?: any; outputSchema?: unknown;
  },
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
  let assistantText = unanswered || lastAssistant?.stopReason === "toolUse" ? "" : finalText;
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
  if (flags.outputSchema !== undefined) {
    const structuredOutput = finalizeYieldOutput(messages, assistantText, flags.pi, flags.outputSchema);
    if (structuredOutput.status === "valid" && !assistantText) {
      assistantText = typeof structuredOutput.data === "string" ? structuredOutput.data : JSON.stringify(structuredOutput.data, null, 2);
    }
    return { outcome: "done", assistantText, structuredOutput, usage, ...meta };
  }
  return { outcome: "done", assistantText, usage, ...meta };
}
