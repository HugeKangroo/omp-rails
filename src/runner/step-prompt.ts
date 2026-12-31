import { createInlineBudget, formatInlineOrOffloadBlock, resolveInlineCharBudget, type InlineBudgetTracker } from "../core/context-economy.ts";
import { formatUpstreamDeliverable, formatUserBriefSection, type UpstreamDeliverable } from "../core/deliverable.ts";
import { buildProjectOrientation } from "../core/orientation.ts";
import { stepCommands } from "../core/dag-graph.ts";
import { mergedWorkflowz, readOptionalText } from "../core/paths.ts";
import { requiresReconciliation, UNCONFIRMED_OPTIONS } from "../core/receipts.ts";
import { formatNegativeKnowledgeHistory, hasRepeatedHistoryIssues } from "../core/repair-policy.ts";
import { normalizeCustomAgentModel, normalizeModelSpec, RAILS_BRAIN_ROLE, RAILS_WORKER_ROLE, resolveModelSpec, resolveRailsRoleModelSpec } from "../core/settings.ts";
import { extractContentText } from "../core/tool-observation.ts";
import { type CapabilityGrant, type CapabilityGrantOverride, type RailsMode, type RailsSettings,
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
    description: "Last-resort pause ONLY for explicit user-choice steps, missing credentials/access, conflicting hard user constraints, "
      + "or an actually-sent one-shot irreversible call whose response dropped ambiguously. NEVER re-confirm your goal or ask repo/git/code facts.",
    parameters: {
      type: "object", required: ["question"],
      properties: {
        context: { type: "string", description: "1-2 plain sentences: current stage and concrete observed facts." },
        question: { type: "string", description: "Self-contained plain-language question understandable without logs." },
        timing: { type: "string", enum: ["now", "batch"], description: "now for a critical blocker or costly rework; else batch." },
        unconfirmedAction: { type: "boolean", description: "true ONLY if a sent one-time irreversible call timed out ambiguously." },
        options: { type: "array", items: { type: "string" }, description: "2-4 choices: action + direct consequence (mark recommended + reason)." },
      },
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      const ctxText = typeof params?.context === "string" ? params.context.trim() : "", rawQ = typeof params?.question === "string" ? params.question.trim() : "";
      const isUnconf = params?.unconfirmedAction === true;
      const rawOpts = Array.isArray(params?.options) ? params.options.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : undefined;
      const options = rawOpts?.length ? rawOpts : (isUnconf ? [...UNCONFIRMED_OPTIONS] : undefined);
      const question = ctxText && rawQ && !rawQ.includes(ctxText) ? `${ctxText} ${rawQ}` : (rawQ || ctxText || "遇到无法自行确认的阻塞项，需要你拍板下一步。");
      onDecision({
        question, ...(ctxText ? { context: ctxText } : {}), ...(isUnconf ? { kind: "unconfirmed_action" as const } : {}),
        options, timing: params.timing === "now" ? "now" : "batch", askedAt: Date.now(),
      });
      return { content: [{ type: "text", text: "Paused for user decision." }] };
    },
  };
}
export interface ExternalSideEffectEvent {
  toolName: string; phase: "start" | "result" | "unexecuted"; callId?: string; target?: string;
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
  repairFeedback?: string; readOnlyRepair?: boolean; escalateModel?: boolean; inlineBudget?: number; innerSubagentQuota?: number;
  flowPoolBudget?: { availableOuterLanes: number; maxOuterLanes: number; totalSubagentPool: number; singleStepInner: number; fourStepInner: number };
  signal?: AbortSignal;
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
  + "- Trust inline report/diff/checks/receipts directly; batch any needed `read`/`grep` source checks in 1 parallel turn "
  + "(run 1 fast <5s non-mutating probe ONLY when an edge case lacks static/receipt proof).\n"
  + '- Call `yield` ONCE with `{ data: { verdict: "pass" | "revise" | "fail", summary, findings?, unverified? } }` (prefer `"revise"` over `"fail"` for localized fixes).';
const READ_HANDOFF = "# 2. Hand-off\n- Ground every claim in observed tool outputs/files without modifying local workspace files; report unverified gaps plainly.";
const CHILD_HANDOFF_BY_MODE: Record<StepMode, string> = {
  write: "# 2. Verify & Hand-off\n"
    + "- Work statically while edits are in flight; after your last edit, run the fastest targeted test/check covering changed behavior and named edge cases "
    + "(skip full slow suites when a scoped test answers it; configured harness `verify` commands also run after you yield).\n"
    + "- Fix root causes including directly affected callers/assertions; keep new tests deterministic and bug-falsifying.",
  check: "# 2. Verify & Hand-off\n- Run targeted local checks, probes, or recomputations in this isolated snapshot; "
    + "cite exact commands, exit codes, and observed outputs without modifying deliverable files.",
  action: READ_HANDOFF,
  read: READ_HANDOFF,
};
const canWriteFs = (g: CapabilityGrant | undefined, mode: StepMode) => (g ? g.fs === "write" : mode === "write");
const canExecCmd = (g: CapabilityGrant | undefined, mode: StepMode) => (g ? g.exec !== "none" : mode !== "read");
function patchChildBasePart(text: string, stepMode: StepMode, isReviewer: boolean, grant?: CapabilityGrant): string {
  const isWritable = canWriteFs(grant, stepMode) && !isReviewer, handoffKey: StepMode = isWritable ? "write" : (stepMode === "write" ? "read" : stepMode);
  const critical = "<critical>\n- Each response MUST advance this step; default to informed action without asking for facts tools/repo can find.\n"
    + (isWritable ? "- After your last edit on executable code, run a fast targeted check covering the change and report its actual result in your `## Summary`."
      : "- Yield cleanly once this step's goal and evidence are complete.") + "\n</critical>";
  const commitLine = isWritable
    ? "Leave edits uncommitted in this isolated checkout (do NOT run `commit.draft()` or `git commit` unless explicitly requested); the harness seals, verifies, reviews, and applies changes."
    : "Do NOT create commits in this step.";
  return text
    .replace(CHILD_CHECKOUT_RE, "# Separate checkouts\nAlready inside a dedicated isolated checkout; use relative paths; NEVER run `ovnfs` (`new`/`land`/`apply`/`rm`) or `git worktree`.")
    .replace(CHILD_COMMIT_RE, commitLine)
    .replace(CHILD_HANDOFF_RE, isReviewer ? REVIEWER_HANDOFF : CHILD_HANDOFF_BY_MODE[handoffKey])
    .replace(CHILD_NO_GIT_VALIDATE_RE, "- Use read-only git inspection (`git diff`/`git log`) only when needed for the task; skip redundant re-reads after clean edits.")
    .replace(CHILD_CRITICAL_RE, critical);
}
export function reconcileChildSystemPrompt(
  base: unknown, railsMode: RailsMode, stepMode: StepMode, stepBlock: string, isReviewer = false, grant?: CapabilityGrant,
): unknown {
  if (railsMode === "off") return appendStepSystemPrompt(base, stepBlock);
  const patched = Array.isArray(base)
    ? base.map((part) => (typeof part === "string" ? patchChildBasePart(part, stepMode, isReviewer, grant) : part))
    : (typeof base === "string" ? patchChildBasePart(base, stepMode, isReviewer, grant) : base);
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
function buildReviewerSystemPrompt(input: ExecuteStepTurnInput, orient: string, customBody: string): string {
  const scope = [
    "read-only workspace inspection (`read`/`grep`/`glob`)",
    ...(canExecCmd(input.grant, input.step.mode) ? ["fast (<5s) non-mutating local probes (`bash`/`eval`/`lsp`)"] : []),
    ...(input.grant && input.grant.external !== "none" ? ["authorized read-only external/MCP/SSH checks"] : []),
    ...((input.grant?.delegate?.maxDepth ?? 0) >= 1 ? ['read-only `task(agent="scout")` delegation (never omit `agent` or pass `isolated`/custom `tools`)'] : []),
  ].join(", ");
  return [
    `# Blind Review Contract\nYou are auditing "${input.step.title}" inside a clean, zero-history session.\n\n`
      + `Allowed observation tools: ${scope}. NEVER modify, create, or delete workspace files or trigger external mutations; submit your final structured verdict via ONE \`yield\` tool call.`,
    `<project-orientation>\n${orient}\n</project-orientation>`,
    ...(customBody ? [`<agent-profile name="reviewer">\n${customBody}\n</agent-profile>`] : []),
    ...(input.step.instructions ? [`<step-instructions>\n${input.step.instructions}\n</step-instructions>`] : []),
  ].join("\n\n");
}
function buildWorkflowzPromptBlock(input: ExecuteStepTurnInput, agentSpec: DiscoveredAgentSpec | null): string {
  const wfList = mergedWorkflowz(agentSpec, input.step);
  const canExec = canExecCmd(input.grant, input.step.mode);
  const canDelegate = input.grant ? (input.grant.delegate?.maxDepth ?? 0) >= 1 : input.step.mode !== "read";
  const enableWorkflowz = input.isProjectTrusted && !input.readOnlyRepair && (canDelegate || (wfList.length > 0 && canExec));
  const spawnScope = canWriteFs(input.grant, input.step.mode)
    ? 'use `agent: "scout"` for read-only recon while editing shared files, or omit `agent` only for disjoint leaf-file edits; never set `isolated: true`'
    : 'explicit read-only `agent: "scout"` only (never omit `agent` or pass `isolated`/custom `tools`)';
  const capNote = input.innerSubagentQuota && input.innerSubagentQuota >= 1 ? ` (up to **M=${input.innerSubagentQuota}** concurrent subagents)` : "";
  const wfNote = wfList.length && canExec ? `Configured workflowz scripts (\`%load\` in \`eval\`): ${wfList.join(", ")}.` : "";
  if (!enableWorkflowz) return wfNote;
  return "# Intra-Step Parallelism & Workflowz\n"
    + (canDelegate
      ? `- Turn-1 dispatch shape${capNote}: use direct tools for 1–2 tightly coupled items; for 3+ independent slices or audit angles, `
        + `launch ONE \`task\` batch on turn 1 (${spawnScope}), then finish local work or \`wait\`.\n`
      : `- Batch independent direct tool calls in parallel per turn${capNote}.\n`)
    + (canExec
      ? "- Multi-wave pipelines, bulk homogeneous items/scoring (`workpool`/`phase`/`judgeBatch`), or workflowz scripts → "
        + "use `eval` (`read` `help://eval/agents` before first use)." + (wfNote ? `\n- ${wfNote}` : "")
      : "");
}
const READ_ONLY_REPAIR_TEXT = "You are in READ-ONLY repair/reconciliation mode because a one-time external side-effecting tool ALREADY ran in an earlier attempt. "
  + "Non-read-only external tools have been removed; do NOT claim a new external mutation — revise the report from the captured receipt, verify read-only, or call `need_decision`.";
const RESEARCH_STEPS = "(1) inspect local installed dependency source/types/lockfiles";
function formatStepGuidance(input: ExecuteStepTurnInput, isReplan: boolean, outSchema: unknown, isWritable: boolean, canExec: boolean) {
  const hasOut = outSchema !== undefined, schemaRef = hasOut ? `:\n${JSON.stringify(outSchema)}` : ".";
  const modeText = input.step.mode === "read" && canExec
    ? "Read-only analysis step with isolated local compute/workflowz enabled (no deliverable file edits or external mutations). "
      + "Cite observed files, lines, commands, and outputs, and flag unverified gaps instead of guessing."
    : (input.step.mode === "write" && !isWritable ? STEP_MODE_GUIDANCE.read : STEP_MODE_GUIDANCE[input.step.mode]);
  const sum = isReplan || hasOut ? "" : " Lead your final reply with a brief `## Summary` (key outcome/changes, assumptions, and unverified scope) before supporting details.";
  const mode = input.readOnlyRepair ? READ_ONLY_REPAIR_TEXT
    : `${modeText} Your assigned goal is ALREADY user-authorized — execute it directly without re-asking permission, `
      + `and handle local quirks (git tracking, layout, implementation choices) autonomously with assumptions noted in \`## Summary\`.${sum} `
      + "Call `need_decision` ONLY for an explicit user-choice goal, missing private credentials/access, incompatible hard user constraints, "
      + "or an actually-sent one-shot irreversible call whose response dropped ambiguously (`unconfirmedAction: true`).";
  const medium = (isWritable
    ? "Write deliverable changes via relative paths inside this workspace copy; only a write-enabled step delivers workspace changes back via the main session "
      + "(toolchain caches stay excluded). Save disposable visual/render verification captures under .omp-rails/ui-verify/ (auto-archived for blind review without polluting the repo). "
      + (hasOut ? `Also submit your structured result via one complete \`yield\` call matching the schema${schemaRef} ` : "")
    : isReplan ? "Your sole deliverable is ONE `yield({ data: { summary, steps } })` call (temporary workspace files are never delivered). "
      : hasOut ? `Submit your structured deliverable via one complete \`yield\` call matching the schema${schemaRef} (temporary files are discarded). `
        : "Your final assistant reply IS the sole deliverable (temporary workspace files are discarded; output complete findings and evidence in your reply). ") + HOST_PATH_GUARD;
  const probe = canExec ? " or run a <5s minimal read-only probe" : "", docs = "; (2) check official docs, specs, or known upstream issues (`web_search` or mounted docs tools when available); ";
  const blocker = input.readOnlyRepair || isReplan ? "" : "# Blocker & anti-spin research\n" + (isWritable
    ? "- Fix clear local syntax, type, path, or caller bugs directly without research overhead.\n"
      + `- For unfamiliar external SDK/platform behavior or a non-obvious error (before guessing again), verify primary truth: ${RESEARCH_STEPS}${probe}${docs}`
      + "(3) fix technical blockers in-place, calling `need_decision` with verified evidence only if primary truth proves the route/API itself is unviable or needs major scope/dependency changes."
    : `- When hitting unfamiliar external SDK/platform/protocol behavior or a non-obvious verification error, verify primary truth instead of guessing: ${RESEARCH_STEPS}${probe}${docs}`
      + "(3) report verified findings or call `need_decision` with evidence if access/scope blocks completion.");
  return { mode, medium, blocker };
}
export async function buildStepSystemPrompt(input: ExecuteStepTurnInput, agentSpec: DiscoveredAgentSpec | null): Promise<string> {
  const orient = await buildProjectOrientation(input.workDir), customBody = (agentSpec?.systemPrompt ?? agentSpec?.prompt ?? "").trim();
  if (input.noContextFiles === true) return buildReviewerSystemPrompt(input, orient, customBody);
  const isReplan = input.step.kind === "replan", outSchema = isReplan ? undefined : (agentSpec?.output ?? input.step.output);
  const isWritable = canWriteFs(input.grant, input.step.mode) && !input.readOnlyRepair, canExec = canExecCmd(input.grant, input.step.mode) && !input.readOnlyRepair;
  const g = formatStepGuidance(input, isReplan, outSchema, isWritable, canExec), workflowzBlock = buildWorkflowzPromptBlock(input, agentSpec);
  const selfCheckBlock = "# Stopping & pre-handoff self-check\n- For existence/absence queries, stop once authoritative entrypoints (schemas/configs, registries, call sites, docs) close the proof — "
    + "never spiral into unbounded binary decompilation or tangential sweeps.\n- Before handoff, verify: (1) direct answer to the core goal first; "
    + "(2) every cited path, line, and exit code matches actual tool output; (3) stated scope is accurately qualified; (4) full deliverable lives in this step's valid medium.";
  const p = isReplan ? input.flowPoolBudget : undefined;
  const pool = p ? ` Live pool: avail=${p.availableOuterLanes}/${p.maxOuterLanes} outer lanes, P=${p.totalSubagentPool} subagents (M1=${p.singleStepInner}, M4=${p.fourStepInner}).` : "";
  return [
    `# Step Execution Contract\nYou are executing step "${input.step.title}" (mode: ${input.step.mode}) inside a clean, isolated session.\n\n${g.mode}`,
    g.medium, ...(workflowzBlock ? [workflowzBlock] : []), ...(g.blocker ? [g.blocker] : []), selfCheckBlock,
    `<project-orientation>\n${orient}\n</project-orientation>`,
    ...(customBody ? [`<agent-profile name="${agentSpec!.name}">\n${customBody}\n</agent-profile>`] : []),
    ...(input.step.instructions ? [`<step-instructions>\n${input.step.instructions}\n</step-instructions>`] : []),
    ...(isReplan ? ["# Dynamic Replanning Contract\nInspect upstream deliverables, `local://` contracts/receipts, and workspace files read-only, "
      + `then submit \`yield({ data: { summary, steps } })\` (\`steps: []\` if done).${pool} Minimize critical-path latency: split independent tracks or roles into parallel \`steps[]\` `
      + "(omit `dependsOn`; add `dependsOn` only for true synthesis/verify); keep tightly coupled edits in 1 step; keep `verify` strictly to shell commands."] : []),
  ].join("\n\n");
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
  if (canWriteFs(input.grant, input.step.mode) && input.grant?.writablePaths?.length) {
    parts.push(`Authorized writable paths (restrict all edits strictly inside these globs; out-of-scope edits fail verification):\n- ${input.grant.writablePaths.join("\n- ")}`);
  }
  if (canWriteFs(input.grant, input.step.mode) && input.immutablePaths?.length) {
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
