import { createInlineBudget, formatInlineOrOffloadBlock, resolveInlineCharBudget, type InlineBudgetTracker } from "../core/context-economy.ts";
import { formatUpstreamDeliverable, formatUserBriefSection, type UpstreamDeliverable } from "../core/deliverable.ts";
import { buildProjectOrientation } from "../core/orientation.ts";
import { stepCommands } from "../core/dag-graph.ts";
import { readOptionalText } from "../core/paths.ts";
import { requiresReconciliation } from "../core/receipts.ts";
import { formatNegativeKnowledgeHistory } from "../core/repair-policy.ts";
import { normalizeCustomAgentModel, normalizeModelSpec, RAILS_BRAIN_ROLE, RAILS_WORKER_ROLE, resolveModelSpec, resolveRailsRoleModelSpec } from "../core/settings.ts";
import { extractContentText } from "../core/tool-observation.ts";
import { type CapabilityGrant, type CapabilityGrantOverride, type RailsMode, type RailsSettings, type RepairRoundRecord,
  type StepDecisionRequest, type StepMode, type StepState, type UsageSummary } from "../core/types.ts";
export interface DiscoveredAgentSpec {
  name: string; source?: string; tools?: string[]; model?: string | string[];
  filePath?: string; skills?: string[]; autoloadSkills?: string[]; mcp?: string[]; spawns?: string[] | "*";
  structured?: boolean; output?: unknown; readSummarize?: boolean;
  thinkingLevel?: string; systemPrompt?: string; prompt?: string;
  grant?: CapabilityGrantOverride; workflowz?: string[]; workflows?: string[];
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
  isProjectTrusted: boolean; noContextFiles?: boolean; reviewerSpec?: DiscoveredAgentSpec | null;
  outputSchema?: unknown; persist?: () => void;
}
export interface PlanContext {
  reportPaths?: readonly string[];
  changes?: readonly string[];
  contractUri?: string; localArtifactsDir?: string;
  runGoal?: string; runContext?: string; userBrief?: string; userBriefPath?: string;
  runAcceptance?: readonly string[]; runVerify?: readonly string[];
}
export interface StepTurnRequest extends PlanContext {
  step: StepState; workDir: string; repoRoot: string; launchCwd?: string;
  parentAgentId?: string; rootSessionId?: string; immutablePaths?: readonly string[];
  grant?: CapabilityGrant; runGrant?: CapabilityGrantOverride; explicitExternalMutating?: boolean;
  upstreamSummaries: readonly UpstreamDeliverable[];
  repairFeedback?: string; readOnlyRepair?: boolean; escalateModel?: boolean; inlineBudget?: number; innerSubagentQuota?: number; signal?: AbortSignal;
  onActivity?: (label: string) => void; onMessage?: (msg: unknown) => void;
  onRegisterSteer?: (handler: SteerHandler | null) => void;
  onDirectUserSteer?: (text: string) => void;
  onExternalSideEffect?: (ev: ExternalSideEffectEvent) => void;
}
export interface StructuredTurnOutput { status: "valid" | "invalid"; data?: unknown; error?: string; hasYield: boolean; }
export interface ExecuteStepTurnResult {
  outcome: "done" | "needs_decision" | "loop_stopped" | "aborted" | "error"; assistantText: string; truncated?: boolean;
  structuredOutput?: StructuredTurnOutput;
  decision?: StepDecisionRequest; error?: string; readPaths?: string[]; hadExternalSideEffect?: boolean;
  modelFallbackNote?: string; usage: UsageSummary;
}
export function appendStepSystemPrompt(base: unknown, stepBlock: string): unknown {
  if (Array.isArray(base)) return [...base, stepBlock];
  if (typeof base === "string" && base.trim()) return `${base.trimEnd()}\n\n${stepBlock}`;
  return stepBlock;
}
const CHILD_CHECKOUT_RE = /^# Separate checkouts\n[\s\S]*?(?=\n\n(?:# |⁂ )|\n(?:# |⁂ )|$(?![\s\S]))/m;
const CHILD_COMMIT_RE = /^When committing, use the eval `commit` namespace[\s\S]*?(?=\n\n|\n<|$)/m;
const CHILD_HANDOFF_RE = /^# 2\. Hand-off\n[\s\S]*?(?=\n\n(?:# |⁂ )|\n(?:# |⁂ )|$(?![\s\S]))/m;
const CHILD_NO_GIT_VALIDATE_RE = /^- NEVER re-audit applied edits or run git to validate them\.$/m;
const CHILD_CRITICAL_RE = /<critical>\n- Each response MUST advance the task;[\s\S]*?Changes complete → yield; verification is main agent's job\.[\s\S]*?<\/critical>/;
const REVIEWER_HANDOFF = "# 2. Independent Verification\n"
  + "- Trust inline report/diff/checks/receipts directly; batch any needed `read`/`grep` source checks in 1 parallel turn (run 1 fast <5s non-mutating probe ONLY when an edge case lacks static/receipt proof).\n"
  + '- Call `yield` ONCE with `{ data: { verdict: "pass" | "revise" | "fail", summary, findings?, unverified? } }` (prefer `"revise"` over `"fail"` for localized fixes).';
const CHILD_HANDOFF_BY_MODE: Record<StepMode, string> = {
  write: "# 2. Verify & Hand-off\n"
    + "- Work statically while edits are in flight; after your last edit, run the fastest targeted test/check covering changed behavior and named edge cases "
    + "(skip full slow suites when a scoped test answers it; configured harness `verify` commands also run after you yield).\n"
    + "- Fix root causes including directly affected callers/assertions; keep new tests deterministic and bug-falsifying.",
  check: "# 2. Verify & Hand-off\n- Run targeted local checks, probes, or recomputations in this isolated snapshot; "
    + "cite exact commands, exit codes, and observed outputs without modifying deliverable files.",
  action: "# 2. Hand-off\n- Ground every claim in observed tool outputs/files without modifying local workspace files; report unverified gaps plainly.",
  read: "# 2. Hand-off\n- Ground every claim in observed tool outputs/files without modifying local workspace files; report unverified gaps plainly.",
};
function patchChildBasePart(text: string, stepMode: StepMode, isReviewer: boolean): string {
  const isWriter = stepMode === "write" && !isReviewer;
  const criticalTail = isWriter
    ? "- After your last edit on executable code, run a fast targeted check covering the change and report its actual result in your `## Summary`."
    : "- Yield cleanly once this step's goal and evidence are complete.";
  const critical = "<critical>\n- Each response MUST advance this step; default to informed action without asking for facts tools/repo can find.\n"
    + `${criticalTail}\n</critical>`;
  const commitLine = isWriter
    ? "Leave edits uncommitted in this isolated checkout (do NOT run `commit.draft()` or `git commit` unless explicitly requested); "
      + "the harness seals, verifies, reviews, and applies changes."
    : "Do NOT create commits in this step.";
  return text
    .replace(
      CHILD_CHECKOUT_RE,
      "# Separate checkouts\nAlready inside a dedicated isolated checkout; operate on relative paths here "
        + "and NEVER run `ovnfs` (`new`/`land`/`apply`/`rm`) or `git worktree`.",
    )
    .replace(CHILD_COMMIT_RE, commitLine)
    .replace(CHILD_HANDOFF_RE, isReviewer ? REVIEWER_HANDOFF : CHILD_HANDOFF_BY_MODE[stepMode])
    .replace(CHILD_NO_GIT_VALIDATE_RE, "- Use read-only git inspection (`git diff`/`git log`) only when needed for the task; skip redundant re-reads after clean edits.")
    .replace(CHILD_CRITICAL_RE, critical);
}
export function reconcileChildSystemPrompt(base: unknown, railsMode: RailsMode, stepMode: StepMode, stepBlock: string, isReviewer = false): unknown {
  if (railsMode === "off") return appendStepSystemPrompt(base, stepBlock);
  const patched = Array.isArray(base)
    ? base.map((part) => (typeof part === "string" ? patchChildBasePart(part, stepMode, isReviewer) : part))
    : (typeof base === "string" ? patchChildBasePart(base, stepMode, isReviewer) : base);
  return appendStepSystemPrompt(patched, stepBlock);
}
export function resolveRepairLock(input: ExecuteStepTurnInput) {
  const repairLock = (input.step.mode === "action" || input.step.mode === "write") && (input.readOnlyRepair === true || requiresReconciliation(input.step));
  const effectiveInput = repairLock && !input.readOnlyRepair ? { ...input, readOnlyRepair: true } : input;
  return { effectiveInput, repairLock, scopeMode: (repairLock && input.step.mode === "action" ? "read" : input.step.mode) as StepMode };
}
export function resolveChildModelAndThinking(input: ExecuteStepTurnInput, agentSpec: DiscoveredAgentSpec | null) {
  const omp = input.pi?.pi?.settings, { model, thinking } = resolveModelSpec(pickModelSpec(input, agentSpec, omp), input.hostCtx, omp);
  const escalated = input.escalateModel && resolveRailsRoleModelSpec(omp, RAILS_BRAIN_ROLE, input.settings.brainModel);
  const usedAgentModel = Boolean(agentSpec && agentSpec.source !== "bundled" && !normalizeModelSpec(input.step.model) && !escalated);
  let hostThinking: string | undefined;
  try {
    const raw = input.pi?.getThinkingLevel?.();
    if (typeof raw === "string" && raw.trim()) hostThinking = raw.trim();
  } catch (err) { void err; }
  const capped = input.noContextFiles && hostThinking && /^(?:high|xhigh|max)$/i.test(hostThinking) ? "medium" : hostThinking;
  return { model, thinkingLevel: thinking ?? (usedAgentModel ? agentSpec?.thinkingLevel : undefined) ?? capped, hostThinking: capped };
}
export function buildPromptForModel(input: ExecuteStepTurnInput, model: unknown, customPrompt?: string): string {
  if (customPrompt !== undefined) return customPrompt;
  const { effectiveInput } = resolveRepairLock(input);
  return buildStepUserPrompt({ ...effectiveInput, inlineBudget: effectiveInput.inlineBudget ?? resolveInlineCharBudget(model, input.hostCtx) });
}
const STEP_MODE_GUIDANCE: Record<StepMode, string> = {
  read: "Stay strictly read-only. Cite observed files/lines/sources and flag unverified gaps instead of guessing.",
  check: "Isolated local verification/recomputation step (gitignored local data, .env, and virtualenvs are bridged in; no file edits or external/MCP tools). "
    + "Cite exact commands, exit codes, and observed outputs.",
  action: "External action step (browser/MCP/LSP/commands; do not edit local workspace files). "
    + "Never repeat a one-time submission after a timeout — check its status first and keep redacted target evidence.",
  write: "Isolated write workspace (gitignored local data, .env, and virtualenvs are bridged in). "
    + "Stay strictly within this step's assigned files/scope so parallel branches never duplicate edits; "
    + "keep source code free of redundant narrating comments and report concrete changes, check results, preview/media paths, and unverified scope.",
};
const HOST_PATH_GUARD = "Never modify host/global paths (~, ~/.local/bin, global configs, symlinks, global packages, skills, or memory); report missing host binaries or call need_decision instead.";
function buildWorkflowzPromptBlock(input: ExecuteStepTurnInput, agentSpec: DiscoveredAgentSpec | null): string {
  const wfList = [...new Set([...(agentSpec?.workflowz ?? agentSpec?.workflows ?? []), ...(input.step.workflowz ?? input.step.workflows ?? [])])];
  const canExec = input.grant ? input.grant.exec !== "none" : input.step.mode !== "read";
  const canDelegate = input.grant ? (input.grant.delegate?.maxDepth ?? 0) >= 1 : input.step.mode !== "read";
  const enableWorkflowz = input.isProjectTrusted && !input.noContextFiles && !input.readOnlyRepair && (canDelegate || (wfList.length > 0 && canExec));
  const isWritable = input.grant ? input.grant.fs === "write" : input.step.mode === "write";
  const spawnScope = isWritable
    ? 'prefer read-only `agent: "scout"` while this parent session edits shared/barrel files; omit `agent` only for strictly disjoint leaf-file slices (never `isolated: true`)'
    : 'explicit read-only `agent: "scout"` only (never omit `agent` or pass `isolated`/custom `tools`)';
  const quotaLine = input.innerSubagentQuota && input.innerSubagentQuota >= 1
    ? `Inner subagent budget: up to **M=${input.innerSubagentQuota}** concurrent subagents. `
    : "";
  const workflowNote = wfList.length && !input.noContextFiles && canExec
    ? `Configured workflowz scripts (\`%load\` in \`eval\`): ${wfList.join(", ")}.`
    : "";
  if (!enableWorkflowz) return workflowNote;
  return "# Intra-Step Parallelism & Workflowz\n"
    + (canDelegate
      ? `- ${quotaLine}For 3+ independent files, directories, targets, or audit angles: inline shared contracts in \`context\` `
        + `and fan out ONE \`task\` batch on turn 1 (${spawnScope}), then finish local work or \`wait\` `
        + "(use direct tools without subagents only for 1–2 file lookups or tightly coupled edits).\n"
      : `- ${quotaLine}Batch independent direct tool calls in parallel per turn.\n`)
    + (canExec
      ? "- For programmatic phases, waves, or bulk rubric scoring via `eval` "
        + "(`phase`, `agent`/`workpool`, `judge_batch` in Py or `judgeBatch` in JS, `completion`): "
        + "`read` `help://eval/agents` or `help://eval/judge` before first use." + (workflowNote ? `\n- ${workflowNote}` : "")
      : "");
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
    : `${STEP_MODE_GUIDANCE[input.step.mode]}${decisionRule}`;
  const mediumGuidance = input.step.mode === "write"
    ? "Write deliverable changes via relative paths inside this workspace copy; only a write step delivers workspace changes back via the main session (toolchain caches stay excluded). "
      + `Save disposable visual/render verification captures under .omp-rails/ui-verify/ (auto-archived for blind review without polluting the repo). ${HOST_PATH_GUARD}`
    : "Your final assistant reply IS the sole deliverable (temporary workspace files are discarded and never delivered; output your complete findings and evidence directly in your final reply). "
      + HOST_PATH_GUARD;
  const workflowzBlock = buildWorkflowzPromptBlock(input, agentSpec);
  const blockerBlock = input.noContextFiles === true || input.readOnlyRepair
    ? ""
    : "# Blocker & anti-spin research\n"
      + "- Fix clear local syntax, type, path, or caller bugs directly without research overhead.\n"
      + "- When hitting unfamiliar external SDK/platform/protocol behavior or failing once on a non-obvious error (before guessing a second workaround), "
      + "verify primary truth first: (1) inspect local installed dependency source/types/lockfiles or run a <5s minimal isolated probe; "
      + "(2) check official docs, specs, or known upstream issues (`web_search` or mounted docs tools when available); "
      + "(3) fix technical blockers in-place, calling `need_decision` with verified evidence only if primary truth proves "
      + "the route/API itself is unviable or needs major scope/dependency changes.";
  const selfCheckBlock = "# Stopping & pre-handoff self-check\n"
    + "Stopping & pre-handoff self-check: for existence/absence queries, stop once authoritative entrypoints (schemas/configs, registries, primary call sites, docs) close the proof — "
    + "never spiral into unbounded binary decompilation or tangential sweeps. Before your final reply, verify: (1) direct answer to the user's core question first; "
    + "(2) every cited path, line, and exit code matches actual tool output; (3) stated scope is accurately qualified; (4) full deliverable lives in this mode's sole valid medium.";
  const blocks = [
    `# Step Execution Contract\nYou are executing step "${input.step.title}" (mode: ${input.step.mode}) inside a clean, isolated session.\n\n${modeGuidance}`,
    ...(input.noContextFiles === true ? [] : [mediumGuidance, ...(workflowzBlock ? [workflowzBlock] : []), ...(blockerBlock ? [blockerBlock] : []), selfCheckBlock]),
    `<project-orientation>\n${orient}\n</project-orientation>`,
  ];
  if (customBody) blocks.push(`<agent-profile name="${agentSpec!.name}">\n${customBody}\n</agent-profile>`);
  if (input.step.instructions) blocks.push(`<step-instructions>\n${input.step.instructions}\n</step-instructions>`);
  if (input.step.kind === "replan") {
    blocks.push(
      "# Dynamic Replanning Contract\nInspect upstream deliverables, `local://` contracts/receipts, and workspace files read-only, "
        + "then submit `yield({ data: { summary, steps } })` to append bounded downstream steps (`steps: []` if nothing further is needed). "
        + "Omit `dependsOn` on parallel sibling steps so they fan out immediately after this step; keep `verify` strictly to shell commands.",
    );
  }
  const outSchema = agentSpec?.output ?? (input.step.kind !== "replan" ? input.step.output : undefined);
  if (outSchema !== undefined) blocks.push(`Submit your structured result via the \`yield\` tool matching the configured output schema (incremental section yields or a complete yield payload):\n${JSON.stringify(outSchema)}`);
  return blocks.join("\n\n");
}
function hasRepeatedHistoryIssues(history?: readonly RepairRoundRecord[]): boolean {
  if (!history || history.length < 2) return false;
  const latest = history.at(-1)!, prev = new Set(history.at(-2)!.issueKeys);
  return latest.issueKeys.some((key) => prev.has(key));
}
function formatReceiptPrompt(step: StepState, budget?: InlineBudgetTracker, localRoot?: string): string | null {
  if (step.mode === "check") return null;
  const inlineText = readOptionalText(step.receiptPath, localRoot) ?? step.priorReceipt?.trim();
  if (!inlineText && !step.receiptPath && !step.hadExternalSideEffect) return null;
  const baseHead = step.hadExternalSideEffect
    ? "Previous execution output / receipt (one-time external tools ALREADY happened; do NOT repeat external submissions, "
      + "sends, or creates — revise the report, verify read-only, or call need_decision):"
    : "Previous attempt output / receipt (avoid repeating already-completed external actions; revise or fill missing evidence based on this output):";
  const head = step.receiptPath ? `${baseHead}\nCaptured receipt log (redacted; JSONL): ${step.receiptPath}` : baseHead;
  const offload = step.receiptPath
    ? `Receipt log (${inlineText?.length ?? 0} chars) exceeds single-prompt inline budget; use \`read\` on ${step.receiptPath} (or \`?q=<jq>\`) to inspect complete entries.`
    : "(no text receipt captured before the earlier attempt ended)";
  return formatInlineOrOffloadBlock(head, inlineText, step.receiptPath, budget, offload);
}
function formatRepairDraftSection(step: StepState, budget?: InlineBudgetTracker, localRoot?: string): string | null {
  const draftPath = step.repair?.draftPath;
  const draftText = readOptionalText(draftPath, localRoot) ?? step.repair?.draft?.trim();
  if (!draftText && !draftPath) return null;
  const head = "Previous draft (rejected — preserve all already-accurate sections intact and fix ONLY the rejected items "
    + "after re-verifying original sources; do NOT rewrite unrelated verified sections from scratch):";
  const offload = `Full previous draft (${draftText?.length ?? 0} chars) saved at ${draftPath} — exceeds single-prompt inline budget; `
    + "use `read` with `:start-end` ranges to inspect and preserve accurate sections.";
  return formatInlineOrOffloadBlock(head, draftText, draftPath, budget, offload, true);
}
export function assignmentSections(
  input: PlanContext & { step: Pick<StepState, "goal" | "acceptance" | "verify" | "handoff" | "decisionHistory" | "answer"> }, upstream?: readonly UpstreamDeliverable[],
  budget?: InlineBudgetTracker,
): string[] {
  const { step, runGoal, runContext, runAcceptance, runVerify } = input;
  const parts = [`Task goal:\n${step.goal}`];
  if (input.contractUri) parts.push(`Living task contract (read-only single source of truth): ${input.contractUri}`);
  const brief = formatUserBriefSection(input.userBrief, input.userBriefPath, budget, input.localArtifactsDir);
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
  input: PlanContext & Pick<StepTurnRequest, "step" | "upstreamSummaries" | "repairFeedback" | "readOnlyRepair" | "inlineBudget" | "immutablePaths" | "grant">,
): string {
  const parts: string[] = [];
  const budget = createInlineBudget(input.inlineBudget);
  if (input.readOnlyRepair) {
    parts.push("[READ-ONLY REPAIR MODE: One-time external tools already ran in an earlier attempt. Ignore any phrasing below requesting bash/eval/browser mutations; do not repeat external actions.]");
  }
  parts.push(...assignmentSections(input, input.upstreamSummaries, budget));
  if (input.step.mode === "write" && input.grant?.writablePaths?.length) {
    parts.push(`Authorized writable paths (restrict all edits strictly inside these globs; out-of-scope edits fail verification):\n- ${input.grant.writablePaths.join("\n- ")}`);
  }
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
    const draftSection = formatRepairDraftSection(input.step, budget, input.localArtifactsDir);
    if (draftSection) parts.push(draftSection);
    const negHistory = formatNegativeKnowledgeHistory(input.step.repair?.history);
    if (negHistory) parts.push(negHistory);
    const repeated = !input.step.repair?.history?.length || hasRepeatedHistoryIssues(input.step.repair.history);
    const header = input.step.attempt >= 3
      ? (repeated
          ? `Previous check failed repeatedly (attempt ${input.step.attempt}) — stop patching on the same assumption; `
            + "inspect local dependency source/version, minimal repro, or official docs/known pitfalls via web_search "
            + "to explicitly state and falsify your root-cause premise before retrying (call need_decision with evidence if the route itself is unviable):"
          : `Prior issues were resolved, but remaining items failed review (attempt ${input.step.attempt}) — preserve already-verified content and fix only the items listed below:`)
      : "Previous check failed — fix clear local bugs directly; if hitting unfamiliar SDK/platform behavior or uncertain assumptions, "
        + "verify local dependency source or official docs/known pitfalls (web_search) instead of guessing another workaround:";
    parts.push(`${header}\n${input.repairFeedback}`);
  }
  const rec = formatReceiptPrompt(input.step, budget, input.localArtifactsDir); if (rec) parts.push(rec);
  return parts.join("\n\n");
}
const DELTA_LEAD = {
  steer: "Updated mid-run guidance arrived — apply it directly in this live session while preserving all unaffected verified work:",
  verify: "Automated verification failed on your current output — fix clear local bugs in place without redoing unaffected work "
    + "(if an external/SDK or non-obvious failure repeats, verify local dependency source or official docs via web_search instead of guessing):",
  review: "Independent review confirmed your core work holds, with bounded items requiring targeted revision — fix ONLY these items in place without redoing verified exploration:",
};
export function buildDeltaRevisionPrompt(stepMode: StepState["mode"], feedback: string, kind: "verify" | "review" | "steer"): string {
  const medium = stepMode === "write"
    ? "Apply the minimal required workspace edits, verify locally if needed, and summarize the delta changes."
    : "Return the COMPLETE, self-contained updated deliverable directly in your final assistant reply "
      + "(preserving all already-verified sections intact — do NOT reply with only a diff or file pointer).";
  return `${DELTA_LEAD[kind]}\n\n${feedback}\n\n${medium}`;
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
  return input.step.mode === "read" || input.step.kind === "replan" || input.noContextFiles
    ? brain
    : resolveRailsRoleModelSpec(ompSettings, RAILS_WORKER_ROLE, input.settings.workerModel);
}
