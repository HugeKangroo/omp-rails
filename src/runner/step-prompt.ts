import { createInlineBudget, formatInlineOrOffloadBlock, type InlineBudgetTracker } from "../core/context-economy.ts";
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
  receipt?: string; fullReceipt?: string; isError?: boolean; sideEffect?: boolean;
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
export async function buildStepSystemPrompt(input: ExecuteStepTurnInput, agentSpec: DiscoveredAgentSpec | null): Promise<string> {
  const orient = await buildProjectOrientation(input.workDir);
  const customBody = (agentSpec?.systemPrompt ?? agentSpec?.prompt ?? "").trim();
  const decisionRule = input.noContextFiles === true
    ? ""
    : " Only the main session talks to the user; make reversible in-scope choices and report assumptions."
      + " Lead your final reply with a brief `## Summary` (key outcome/changes, assumptions, and unverified scope) before supporting details."
      + " Call `need_decision` for missing access, incompatible requirements, a required human checkpoint, or an unapproved irreversible action"
      + " (timing=now for critical blockers or costly rework, otherwise batch).";
  const modeGuidance = input.readOnlyRepair
    ? "You are in READ-ONLY repair/reconciliation mode because a one-time external side-effecting tool ALREADY ran in an earlier attempt. "
      + "Non-read-only external tools have been removed; do NOT claim a new external mutation — revise the report from the captured receipt, verify read-only, or call `need_decision`."
    : (input.step.mode === "read"
      ? `Stay strictly read-only. Cite observed files/lines/sources and flag unverified gaps instead of guessing.${decisionRule}`
      : (input.step.mode === "check"
        ? "Isolated local verification/recomputation step (gitignored local data, .env, and virtualenvs are bridged in; no file edits or external/MCP tools). "
          + `Cite exact commands, exit codes, and observed outputs.${decisionRule}`
        : (input.step.mode === "action"
          ? "External action step (browser/MCP/LSP/commands; do not edit local workspace files). "
            + `Never repeat a one-time submission after a timeout — check its status first and keep redacted target evidence.${decisionRule}`
          : "Isolated write workspace (gitignored local data, .env, and virtualenvs are bridged in). "
            + "Stay strictly within this step's assigned files/scope so parallel branches never duplicate edits; "
            + `keep source code free of redundant narrating comments and report concrete changes, check results, preview/media paths, and unverified scope.${decisionRule}`)));
  const mediumGuidance = input.step.mode === "write"
    ? "Write deliverable changes via relative paths inside this workspace copy; only a write step delivers non-ignored changes back via the main session. "
      + "Never modify host/global paths (~, ~/.local/bin, global configs, symlinks, global packages, skills, or memory); report missing host binaries or call need_decision instead."
    : "Your final assistant reply IS the sole deliverable (temporary workspace files are discarded and never delivered; output your complete findings and evidence directly in your final reply). "
      + "Never modify host/global paths (~, ~/.local/bin, global configs, symlinks, global packages, skills, or memory); report missing host binaries or call need_decision instead.";
  const workflowzHint = input.isProjectTrusted && !input.readOnlyRepair && input.step.mode !== "read"
    ? "For multi-source or batch subtasks, `eval` supports 1-level parallel primitives (`workpool`, `agent`, `completion`, "
      + "`judge_batch`, `@tool`) within this step's permissions instead of long serial tool loops. "
    : "";
  const selfCheckGuidance = `${workflowzHint}Stopping & pre-handoff self-check: for existence/absence queries, stop once authoritative `
    + "entrypoints (schemas/configs, registries, primary call sites, docs) close the proof — never spiral into unbounded binary decompilation or tangential sweeps. "
    + "Before your final reply, verify: (1) direct answer to the user's core question first; (2) every cited path, line, and exit code matches actual tool output; "
    + "(3) stated scope is accurately qualified (e.g. partial checkout vs full repo); (4) full deliverable lives in this mode's sole valid medium.";
  const blocks = [
    `You are executing step "${input.step.title}" (mode: ${input.step.mode}) inside a clean, isolated session.`,
    modeGuidance, ...(input.noContextFiles === true ? [] : [mediumGuidance, selfCheckGuidance]),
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
  if (step.mode === "check") return null;
  const inlineText = readOptionalText(step.receiptPath) ?? step.priorReceipt?.trim();
  if (!inlineText && !step.receiptPath && !step.hadExternalSideEffect) return null;
  const baseHead = step.hadExternalSideEffect
    ? "Previous execution output / receipt (one-time external tools ALREADY happened; do NOT repeat external submissions, "
      + "sends, or creates — revise the report, verify read-only, or call need_decision):"
    : "Previous attempt output / receipt (avoid repeating already-completed external actions; revise or fill missing evidence based on this output):";
  const head = step.receiptPath ? `${baseHead}\nCaptured receipt log (redacted; may be capped on disk): ${step.receiptPath}` : baseHead;
  const offload = step.receiptPath
    ? `Receipt log (${inlineText?.length ?? 0} chars) exceeds single-prompt inline budget; use \`read\` on ${step.receiptPath} to inspect complete entries.`
    : "(no text receipt captured before the earlier attempt ended)";
  return formatInlineOrOffloadBlock(head, inlineText, step.receiptPath, budget, offload);
}
function formatRepairDraftSection(step: StepState, budget?: InlineBudgetTracker): string | null {
  const draftPath = step.repair?.draftPath;
  const draftText = readOptionalText(draftPath) ?? step.repair?.draft?.trim();
  if (!draftText && !draftPath) return null;
  const head = "Previous draft (rejected — preserve all already-accurate sections intact and fix ONLY the rejected items "
    + "after re-verifying original sources; do NOT rewrite unrelated verified sections from scratch):";
  const toc = step.repair?.draftToc?.length ? step.repair.draftToc : (draftText ? extractMarkdownToc(draftText, Infinity) : []);
  const tocLine = toc.length ? `\nOutline (TOC): ${toc.join(" | ")}` : "";
  const offload = `Full previous draft (${draftText?.length ?? 0} chars) saved at ${draftPath} — exceeds single-prompt inline budget; `
    + `use \`read\` across the Outline line ranges to inspect and preserve accurate sections.${tocLine}`;
  return formatInlineOrOffloadBlock(head, draftText, draftPath, budget, offload, true);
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
  if (commands?.length) parts.push(`Automated checks that will run after this step:\n- ${commands.join("\n- ")}`);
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
export function buildDeltaRevisionPrompt(stepMode: StepState["mode"], feedback: string, kind: "verify" | "review" | "steer"): string {
  const lead = kind === "steer"
    ? "Updated mid-run guidance arrived — apply it directly in this live session while preserving all unaffected verified work:"
    : (kind === "verify"
      ? "Automated verification failed on your current output — fix the exact failure in place without redoing unaffected work:"
      : "Independent review confirmed your core work holds, with bounded items requiring targeted revision — fix ONLY these items in place without redoing verified exploration:");
  const medium = stepMode === "write"
    ? "Apply the minimal required workspace edits, verify locally if needed, and summarize the delta changes."
    : "Return the COMPLETE, self-contained updated deliverable directly in your final assistant reply "
      + "(preserving all already-verified sections intact — do NOT reply with only a diff or file pointer).";
  return `${lead}\n\n${feedback}\n\n${medium}`;
}

export function buildChildAgentIdentity(input: Pick<ExecuteStepTurnInput, "step" | "hostCtx" | "parentAgentId" | "rootSessionId">) {
  const safeId = input.step.id.replace(/[^a-zA-Z0-9_-]/g, "-");
  const agentId = `rails-v2-${safeId}${input.step.attempt > 1 ? `-a${input.step.attempt}` : ""}`;
  const hostAgentId = typeof input.hostCtx?.agent?.id === "string" ? input.hostCtx.agent.id.trim() : "";
  const parentAgentId = input.parentAgentId?.trim() || hostAgentId || undefined;
  let hostSessionId = "";
  try {
    const raw = input.hostCtx?.sessionManager?.getSessionId?.();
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
