import { consumeInlineOrForce, createInlineBudget, type InlineBudgetTracker } from "../core/context-economy.ts";
import { extractMarkdownToc, formatUpstreamDeliverable, formatUserBriefSection, type UpstreamDeliverable } from "../core/deliverable.ts";
import { buildProjectOrientation } from "../core/orientation.ts";
import { stepCommands } from "../core/dag-graph.ts";
import { readOptionalText } from "../core/paths.ts";
import { formatNegativeKnowledgeHistory } from "../core/repair-policy.ts";
import { normalizeCustomAgentModel, normalizeModelSpec, RAILS_BRAIN_ROLE, RAILS_WORKER_ROLE, resolveRailsRoleModelSpec } from "../core/settings.ts";
import { extractContentText } from "../core/tool-observation.ts";
import type { RailsSettings, RepairRoundRecord, StepDecisionRequest, StepState, UsageSummary } from "../core/types.ts";

export interface DiscoveredAgentSpec {
  name: string; source?: string; tools?: string[]; model?: string | string[];
  filePath?: string; skills?: string[]; autoloadSkills?: string[]; mcp?: string[]; spawns?: string[] | "*";
  structured?: boolean; output?: unknown; readSummarize?: boolean;
  thinkingLevel?: string; systemPrompt?: string; prompt?: string;
}
export type SteerDeliveryMode = "steer" | "followUp";
export type SteerHandler = (text: string, mode: SteerDeliveryMode) => Promise<void> | void;
export const MID_RUN_GUIDANCE_PREFIX = "[Mid-run guidance from ";
export function formatMidRunGuidancePrompt(text: string, mode: SteerDeliveryMode, operator?: boolean): string {
  const who = operator ? "user" : "coordinator";
  return `${MID_RUN_GUIDANCE_PREFIX}${who} (${mode})]\n${text}\nApply this updated requirement to the current step while preserving verified work.`;
}
export function classifyDirectUserSteer(
  msg: unknown, initialPrompt: string, initialPromptSeen: boolean,
): { text?: string; matchedInitial: boolean } {
  if (!msg || typeof msg !== "object") return { matchedInitial: false };
  const rec = msg as { role?: unknown; synthetic?: unknown; attribution?: unknown; content?: unknown };
  if (rec.role !== "user" || rec.synthetic === true || rec.attribution === "agent") return { matchedInitial: false };
  const text = extractContentText(rec.content).trim();
  if (!text) return { matchedInitial: false };
  if (!initialPromptSeen && (text === initialPrompt || text.startsWith("Task goal:\n") || text.startsWith("[READ-ONLY REPAIR MODE:"))) {
    return { matchedInitial: true };
  }
  if (text.startsWith(MID_RUN_GUIDANCE_PREFIX)) return { matchedInitial: false };
  return { text, matchedInitial: false };
}
export function buildNeedDecisionTool(onDecision: (req: StepDecisionRequest) => void) {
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
      const options = Array.isArray(params?.options) ? params.options.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : undefined;
      onDecision({ question: q || "需要你确认下一步做法。", options, timing: params.timing === "now" ? "now" : "batch", askedAt: Date.now() });
      return { content: [{ type: "text", text: "Paused for user decision." }] };
    },
  };
}
export interface ExternalSideEffectEvent {
  toolName: string; phase: "start" | "result" | "unexecuted"; callId?: string;
  receipt?: string; fullReceipt?: string; isError?: boolean;
}
export interface ExecuteStepTurnInput extends StepTurnRequest {
  pi: any; hostCtx: any; settings: RailsSettings;
  isProjectTrusted: boolean; noContextFiles?: boolean; reviewerSpec?: DiscoveredAgentSpec | null; persist?: () => void;
}
export interface PlanContext {
  reportPaths?: readonly string[];
  changes?: readonly string[];
  runGoal?: string; runContext?: string; userBrief?: string; userBriefPath?: string;
  runAcceptance?: readonly string[]; runVerify?: readonly string[];
}
export interface StepTurnRequest extends PlanContext {
  step: StepState; workDir: string; repoRoot: string; launchCwd?: string;
  parentAgentId?: string; rootSessionId?: string; immutablePaths?: readonly string[];
  upstreamSummaries: readonly UpstreamDeliverable[];
  repairFeedback?: string; readOnlyRepair?: boolean; escalateModel?: boolean; inlineBudget?: number; signal?: AbortSignal;
  onActivity?: (label: string) => void; onMessage?: (msg: unknown) => void;
  onRegisterSteer?: (handler: SteerHandler | null) => void;
  onDirectUserSteer?: (text: string) => void;
  onExternalSideEffect?: (ev: ExternalSideEffectEvent) => void;
}
export interface ExecuteStepTurnResult {
  outcome: "done" | "needs_decision" | "loop_stopped" | "aborted" | "error"; assistantText: string; truncated?: boolean;
  decision?: StepDecisionRequest; error?: string; readPaths?: string[]; hadExternalSideEffect?: boolean;
  modelFallbackNote?: string; usage: UsageSummary;
}
export function appendStepSystemPrompt(base: unknown, stepBlock: string): unknown {
  if (Array.isArray(base)) return [...base, stepBlock];
  if (typeof base === "string" && base.trim()) return `${base.trimEnd()}\n\n${stepBlock}`;
  return stepBlock;
}
export function buildStepSystemPrompt(input: ExecuteStepTurnInput, agentSpec: DiscoveredAgentSpec | null): string {
  const orient = buildProjectOrientation(input.workDir);
  const customBody = (agentSpec?.systemPrompt ?? agentSpec?.prompt ?? "").trim();
  const decisionRule = input.noContextFiles === true
    ? ""
    : " Check local examples and available methods first. For changing facts consult primary sources when allowed. Separate requests from background information."
      + " Respect mandatory steps. Test a small baseline and a counterexample. If needed, combine tools or devise a temporary check, then test a fresh case."
      + " Hand off the decisive observation, how to reproduce it and what would change your conclusion. Skip unnecessary work."
      + " Make reversible choices within scope and report assumptions. Only the main session talks to the user."
      + " Lead your final reply with a brief `## Summary` (key outcome/changes, contracts/assumptions, and unverified scope) before supporting details."
      + " Call `need_decision` for missing access, incompatible requirements, a human checkpoint or an unapproved irreversible action."
      + " Explain the impact. Use timing=now for critical blockers, required checkpoints or costly rework, otherwise batch. Independent work can continue.";
  const modeGuidance = input.readOnlyRepair
    ? "You are in READ-ONLY repair/reconciliation mode because a one-time external side-effecting tool ALREADY happened in an earlier attempt. Non-read-only external tools (bash, eval, mutating calls) have been removed from your active tool list. Do NOT fabricate or claim a new external mutation — only revise the report/explanation based on the captured receipt, run read-only verification if available, or call `need_decision` if human reconciliation or explicit re-authorization is needed."
    : (input.step.mode === "read"
      ? `Stay strictly read-only. Separate verified facts (citing observed files/lines/sources) from inferences; explicitly flag unverified facts, gaps, or uncovered scope instead of guessing to pad your answer.${decisionRule} Finish with a concise, well-structured factual report.`
      : (input.step.mode === "check"
        ? "You are executing an isolated local verification and recomputation step. Use read-only and local workspace tools (bash, eval, lsp, debug) to run tests, scripts, builds, diagnostics, or calculations against this isolated snapshot (gitignored local data, .env, and virtualenvs/dependencies are bridged in) without modifying project deliverables. "
          + `Cite exact commands, exit codes, and observed outputs; distinguish verified results from remaining gaps.${decisionRule} Finish with a concise verification report.`
        : (input.step.mode === "action"
          ? "Use OMP tools (browser/eval, MCP, LSP, commands) without modifying local workspace files. "
            + "Never repeat a one-time submission, even after a timeout. Check its status before taking further action. "
            + `Keep tool evidence that identifies the target without exposing credentials.${decisionRule} Report facts, preview/media paths and unverified boundaries.`
          : `You are working inside an isolated workspace (gitignored local data, .env, and virtualenvs/dependencies are bridged in). Produce clean, minimal deliverables directly on disk; stay strictly within this step's assigned files/scope so parallel branches never duplicate edits; run relevant verification checks where applicable. Keep source code free of redundant narrating comments (express code intent via names, types, and tests) and keep prose/docs accurate and concise. In your final summary, state concrete deliverables/changes, exact verification results, any visual/media preview paths produced, and any unverified scope or remaining risk — never claim unverified results.${decisionRule}`)));
  const blocks = [
    `You are executing step "${input.step.title}" (mode: ${input.step.mode}) inside a clean, isolated session.`,
    modeGuidance,
    ...(input.step.mode === "read" ? [] : [
      "Write deliverable changes via relative paths inside this workspace copy; only a write step delivers non-ignored file changes back via the main session. "
        + "Never modify host/global paths outside this workspace (~, ~/.local/bin, global configs, symlinks, or global packages); if a required runtime binary is missing, report the blocker or call need_decision instead of altering the host environment.",
    ]),
    "Never invent file paths, figures, APIs, test results, or external facts. Do not attempt to write global skills or memory.",
    `<project-orientation>\n${orient}\n</project-orientation>`,
  ];
  if (customBody) blocks.push(`<agent-profile name="${agentSpec!.name}">\n${customBody}\n</agent-profile>`);
  if (input.step.instructions) blocks.push(`<step-instructions>\n${input.step.instructions}\n</step-instructions>`);
  if (agentSpec?.output !== undefined) blocks.push(`Return only JSON matching this OMP output schema (JTD or JSON Schema):\n${JSON.stringify(agentSpec.output)}`);
  return blocks.join("\n\n");
}
function hasRepeatedHistoryIssues(history?: readonly RepairRoundRecord[]): boolean {
  if (!history || history.length < 2) return false;
  const latest = history.at(-1)!, prev = new Set(history.at(-2)!.issueKeys);
  return latest.issueKeys.some((key) => prev.has(key));
}
function formatReceiptPrompt(step: StepState, budget?: InlineBudgetTracker): string | null {
  const inlineText = readOptionalText(step.receiptPath) ?? step.priorReceipt?.trim();
  if (!inlineText && !step.receiptPath && !step.hadExternalSideEffect) return null;
  const head = step.hadExternalSideEffect
    ? "Previous execution output / receipt (one-time external tools ALREADY happened; do NOT repeat external submissions, sends, or creates — revise the report, verify read-only, or call need_decision):"
    : "Previous attempt output / receipt (avoid repeating already-completed external actions; revise or fill missing evidence based on this output):";
  const logHint = step.receiptPath ? `\nCaptured receipt log (redacted; may be capped on disk): ${step.receiptPath}` : "";
  if (inlineText && consumeInlineOrForce(budget, inlineText, Boolean(step.receiptPath))) {
    return `${head}${logHint}\n~~~~\n${inlineText}\n~~~~`;
  }
  if (step.receiptPath) {
    return `${head}${logHint}\nReceipt log (${inlineText?.length ?? 0} chars) exceeds single-prompt inline budget; use \`read\` on ${step.receiptPath} to inspect complete entries.`;
  }
  return `${head}\n(no text receipt captured before the earlier attempt ended)`;
}
function formatRepairDraftSection(step: StepState, budget?: InlineBudgetTracker): string | null {
  const draftPath = step.repair?.draftPath;
  const draftText = readOptionalText(draftPath) ?? step.repair?.draft?.trim();
  if (!draftText && !draftPath) return null;
  const head = "Previous draft (rejected — preserve all already-accurate sections intact and fix ONLY the rejected items after re-verifying original sources; do NOT rewrite unrelated verified sections from scratch):";
  if (draftText && consumeInlineOrForce(budget, draftText, Boolean(draftPath))) {
    const refLine = draftPath ? `\nSaved verbatim at ${draftPath}.` : "";
    return `${head}${refLine}\n~~~~\n${draftText}\n~~~~`;
  }
  const toc = step.repair?.draftToc?.length ? step.repair.draftToc : (draftText ? extractMarkdownToc(draftText, Infinity) : []);
  const tocLine = toc.length ? `\nOutline (TOC): ${toc.join(" | ")}` : "";
  return `${head}\nFull previous draft (${draftText?.length ?? 0} chars) saved at ${draftPath}`
    + ` — exceeds single-prompt inline budget; use \`read\` across the Outline line ranges to inspect and preserve accurate sections.${tocLine}`;
}
export function assignmentSections(
  input: PlanContext & { step: Pick<StepState, "goal" | "acceptance" | "verify" | "handoff" | "decisionHistory" | "answer"> },
  upstream?: readonly UpstreamDeliverable[],
  budget?: InlineBudgetTracker,
): string[] {
  const { step, runGoal, runContext, runAcceptance, runVerify } = input;
  const parts = [`Task goal:\n${step.goal}`];
  const brief = formatUserBriefSection(input.userBrief, input.userBriefPath, budget);
  if (brief) parts.push(brief);
  if (input.reportPaths?.length) parts.push(`Cited reports (read-only evidence):\n${input.reportPaths.join("\n")}`);
  if (input.changes?.length) parts.push(`Recheck affected work against current inputs before relying on earlier evidence:\n- ${input.changes.join("\n- ")}`);
  const local = step.handoff?.acceptance?.filter(item => !step.acceptance?.includes(item));
  if (local?.length) parts.push(`Required at this handoff only:\n- ${local.join("\n- ")}`);
  const [assignment = "", legacyCriteria] = step.goal.split(/\n\n最终(?:综合|验收)标准参考（[^\n]+）：\n- /);
  const [goal, context] = assignment.split("\n\n背景与约束：\n");
  if (runGoal && goal !== runGoal && !goal?.endsWith(`\n\n目标：${runGoal}`)) parts.push(`Overall plan goal:\n${runGoal}`);
  if (runContext && context !== runContext) parts.push(`Background & constraints:\n${runContext}`);
  const criteria = runAcceptance?.filter(a => !step.acceptance?.includes(a)).join("\n- ");
  if (criteria && criteria !== legacyCriteria) parts.push(`Overall plan acceptance criteria (reference for this step, required at final delivery):\n- ${criteria}`);
  const checks = runVerify?.filter(v => !step.verify?.includes(v));
  if (checks?.length) parts.push(`Overall plan automated checks (reference only for this step):\n- ${checks.join("\n- ")}`);
  if (step.decisionHistory?.length) {
    const qa = step.decisionHistory.map((d, i) => {
      const opts = d.options?.length ? ` [Options: ${d.options.join(" | ")}]` : "";
      return `${i + 1}. Q: ${d.question}${opts}\n   Human answer: ${d.answer}`;
    }).join("\n");
    parts.push(`Confirmed human decisions for this step (later corrections supersede earlier choices):\n${qa}`);
  } else if (step.answer) parts.push(`Human user decision for your earlier question:\n${step.answer}`);
  if (upstream?.length) {
    parts.push("Upstream completed deliverables (progressively `read` cited full reports/sections or visual artifacts to check claims and preserve open gaps under UNVERIFIED):\n"
      + upstream.map(formatUpstreamDeliverable).join("\n\n"));
  }
  return parts;
}
export function buildStepUserPrompt(
  input: PlanContext & Pick<StepTurnRequest, "step" | "upstreamSummaries" | "repairFeedback" | "readOnlyRepair" | "inlineBudget" | "immutablePaths">,
): string {
  const parts: string[] = [];
  const budget = createInlineBudget(input.inlineBudget);
  if (input.readOnlyRepair) {
    parts.push("[READ-ONLY REPAIR MODE: One-time external tools already ran in an earlier attempt. Ignore any phrasing below requesting bash/eval/browser mutations; do not repeat external actions.]");
  }
  parts.push(...assignmentSections(input, input.upstreamSummaries, budget));
  if (input.step.mode === "write" && input.immutablePaths?.length) {
    parts.push(`Frozen read-only paths (NEVER modify, delete, or overwrite during this run — any edit fails verification):\n- ${input.immutablePaths.join("\n- ")}`);
  }
  if (input.step.acceptance?.length) parts.push(`Observable acceptance criteria & constraints (satisfy every item):\n- ${input.step.acceptance.join("\n- ")}`);
  const commands = stepCommands(input.step);
  if (commands?.length) {
    parts.push(`Automated checks that will run after this step:\n- ${commands.join("\n- ")}`);
  }
  if (input.step.conflictFiles?.length) {
    parts.push(`Merge conflicts present — resolve conflict markers (and delete *.omp-conflict-theirs* / .omp-conflicts/* sidecars) in:\n- ${input.step.conflictFiles.join("\n- ")}`);
  }
  if (input.repairFeedback) {
    const draftSection = formatRepairDraftSection(input.step, budget);
    if (draftSection) parts.push(draftSection);
    const negHistory = formatNegativeKnowledgeHistory(input.step.repair?.history);
    if (negHistory) parts.push(negHistory);
    const repeated = !input.step.repair?.history?.length || hasRepeatedHistoryIssues(input.step.repair.history);
    const header = input.step.attempt >= 3
      ? (repeated
          ? `Previous check failed repeatedly (attempt ${input.step.attempt}) — stop patching on the same assumption; explicitly state and falsify your root-cause premise before retrying:`
          : `Prior issues were resolved, but remaining items failed review (attempt ${input.step.attempt}) — preserve already-verified content and fix only the items listed below:`)
      : "Previous check failed — fix the root cause and re-verify:";
    parts.push(`${header}\n${input.repairFeedback}`);
  }
  const rec = formatReceiptPrompt(input.step, budget); if (rec) parts.push(rec);
  return parts.join("\n\n");
}
export function buildChildAgentIdentity(input: Pick<ExecuteStepTurnInput, "step" | "hostCtx" | "parentAgentId" | "rootSessionId">): {
  agentId: string; agentDisplayName: string; parentTaskPrefix: string; parentAgentId?: string; rootSessionId?: string;
} {
  const safeId = input.step.id.replace(/[^a-zA-Z0-9_-]/g, "-");
  const suffix = input.step.attempt > 1 ? `-a${input.step.attempt}` : "";
  const agentId = `rails-v2-${safeId}${suffix}`;
  const hostAgentId = typeof input.hostCtx?.agent?.id === "string" ? input.hostCtx.agent.id.trim() : "";
  const parentAgentId = input.parentAgentId?.trim() || hostAgentId || undefined;
  let hostSessionId = "";
  try {
    const raw = typeof input.hostCtx?.sessionManager?.getSessionId === "function" ? input.hostCtx.sessionManager.getSessionId() : "";
    if (typeof raw === "string") hostSessionId = raw.trim();
  } catch (err) { void err; }
  const rootSessionId = input.rootSessionId?.trim() || hostSessionId || undefined;
  return {
    agentId, agentDisplayName: input.step.title?.trim() || input.step.id, parentTaskPrefix: agentId,
    ...(parentAgentId ? { parentAgentId } : {}), ...(rootSessionId ? { rootSessionId } : {}),
  };
}
export function pickModelSpec(
  input: Pick<ExecuteStepTurnInput, "step" | "settings" | "escalateModel" | "noContextFiles">,
  agentSpec: DiscoveredAgentSpec | null,
  ompSettings?: { getModelRole?: (role: string) => string | undefined },
): string | undefined {
  const stepModel = normalizeModelSpec(input.step.model);
  if (stepModel) return stepModel;
  const brain = resolveRailsRoleModelSpec(ompSettings, RAILS_BRAIN_ROLE, input.settings.brainModel);
  if (input.escalateModel) return brain;
  const customModel = normalizeCustomAgentModel(agentSpec);
  if (customModel) return customModel;
  return input.step.mode === "read" || input.noContextFiles
    ? brain
    : resolveRailsRoleModelSpec(ompSettings, RAILS_WORKER_ROLE, input.settings.workerModel);
}
