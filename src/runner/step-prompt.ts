import { formatUpstreamDeliverable, formatUserBriefSection, type UpstreamDeliverable } from "../core/deliverable.ts";
import { buildProjectOrientation } from "../core/orientation.ts";
import { stepCommands } from "../core/dag-graph.ts";
import { normalizeModelSpec } from "../core/settings.ts";
import type { RailsSettings, StepDecisionRequest, StepState, UsageSummary } from "../core/types.ts";

export interface DiscoveredAgentSpec {
  name: string; source?: string; tools?: string[]; model?: string | string[];
  filePath?: string; skills?: string[]; autoloadSkills?: string[]; mcp?: string[]; spawns?: string[] | "*";
  structured?: boolean; output?: unknown; readSummarize?: boolean;
  thinkingLevel?: string; systemPrompt?: string; prompt?: string;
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
  upstreamSummaries: readonly UpstreamDeliverable[];
  repairFeedback?: string; readOnlyRepair?: boolean; escalateModel?: boolean; signal?: AbortSignal;
  onActivity?: (label: string) => void; onMessage?: (msg: unknown) => void;
  onExternalSideEffect?: (ev: ExternalSideEffectEvent) => void;
}
export interface ExecuteStepTurnResult {
  outcome: "done" | "needs_decision" | "loop_stopped" | "aborted" | "error"; assistantText: string;
  decision?: StepDecisionRequest; error?: string; readPaths?: string[]; hadExternalSideEffect?: boolean; usage: UsageSummary;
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
      + " Call `need_decision` for missing access, incompatible requirements, a human checkpoint or an unapproved irreversible action."
      + " Explain the impact. Use timing=now for critical blockers, required checkpoints or costly rework, otherwise batch. Independent work can continue.";
  const modeGuidance = input.readOnlyRepair
    ? (input.step.mode === "write"
      ? "You are in EXTERNAL-LOCKED repair mode because non-local external tools ALREADY ran in an earlier attempt. "
        + "External non-local tools have been locked to prevent duplicate submissions. Do NOT re-submit external operations "
        + "(via MCP/browser or bash) — only fix local workspace files, run local verification, or add/revise explanation, "
        + "or call `need_decision` if human reconciliation or re-authorization is required."
      : `You are in READ-ONLY repair/reconciliation mode because an external side-effecting tool ALREADY ran in an earlier attempt. Non-read-only external tools (bash, eval, mutating calls) have been removed from your active tool list. Do NOT fabricate or claim a new external mutation — only revise the report/explanation based on the captured receipt, run read-only verification if available, or call \`need_decision\` if human reconciliation or explicit re-authorization is needed.`)
    : (input.step.mode === "read"
      ? `Stay strictly read-only. Separate verified facts (citing observed files/lines/sources) from inferences; explicitly flag unverified facts, gaps, or uncovered scope instead of guessing to pad your answer.${decisionRule} Finish with a concise, well-structured factual report.`
      : (input.step.mode === "check"
        ? "You are executing an isolated local verification and recomputation step. Use read-only and local workspace tools (bash, eval, lsp, debug) to run tests, scripts, builds, or calculations against this sealed snapshot without modifying project deliverables or calling external services. "
          + `Cite exact commands, exit codes, and observed outputs; distinguish verified results from remaining gaps.${decisionRule} Finish with a concise verification report.`
        : (input.step.mode === "action"
          ? "Use OMP tools (browser/eval, MCP, LSP, commands) without modifying local workspace files. "
            + "Never repeat a one-time submission, even after a timeout. Check its status before taking further action. "
            + `Keep tool evidence that identifies the target without exposing credentials.${decisionRule} Report facts, preview/media paths and unverified boundaries.`
          : `You are working inside an isolated workspace. Produce clean, minimal deliverables directly on disk; this assignment explicitly instructs you to run relevant verification checks where applicable. Keep source code free of redundant narrating comments (express code intent via names, types, and tests) and keep prose/docs accurate and concise. In your final summary, state concrete deliverables/changes, exact verification results, any visual/media preview paths produced, and any unverified scope or remaining risk — never claim unverified results.${decisionRule}`)));
  const blocks = [
    `You are executing step "${input.step.title}" (mode: ${input.step.mode}) inside a clean, isolated session.`,
    modeGuidance,
    ...(input.step.mode === "read" ? [] : ["Use paths relative to this copy. It may have no .git. Never copy or apply changes to the original project. Only a write step can deliver local files."]),
    "Never invent file paths, figures, APIs, test results, or external facts. Do not attempt to write global skills or memory.",
    `<project-orientation>\n${orient}\n</project-orientation>`,
  ];
  if (customBody) blocks.push(`<agent-profile name="${agentSpec!.name}">\n${customBody}\n</agent-profile>`);
  if (input.step.instructions) blocks.push(`<step-instructions>\n${input.step.instructions}\n</step-instructions>`);
  if (agentSpec?.output !== undefined) blocks.push(`Return only JSON matching this OMP output schema (JTD or JSON Schema):\n${JSON.stringify(agentSpec.output)}`);
  return blocks.join("\n\n");
}
function formatReceiptPrompt(step: StepState): string | null {
  if (!step.priorReceipt?.trim() && !step.receiptPath && !step.hadExternalSideEffect) return null;
  const head = step.hadExternalSideEffect
    ? (step.mode === "write"
      ? "Previous execution receipt (listed external operations ALREADY happened and must NOT be re-submitted — only fix local files or add explanation, or call need_decision):"
      : "Previous execution output / receipt (external tools ALREADY ran; do NOT repeat external submissions, sends, or creates — revise the report, verify read-only, or call need_decision):")
    : "Previous attempt output / receipt (avoid repeating already-completed external actions; revise or fill missing evidence based on this output):";
  const logHint = step.receiptPath ? `\nCaptured receipt log (redacted; entries/log may be truncated): ${step.receiptPath} (use \`read\` for earlier entries omitted below)` : "";
  const body = step.priorReceipt?.trim() ? `~~~~\n${step.priorReceipt.trim().slice(0, 6_000)}\n~~~~` : "(no text receipt captured before the earlier attempt ended)";
  return `${head}${logHint}\n${body}`;
}
export function assignmentSections(
  input: PlanContext & { step: Pick<StepState, "goal" | "acceptance" | "verify" | "handoff" | "decisionHistory" | "answer"> },
  upstream?: readonly UpstreamDeliverable[],
): string[] {
  const { step, runGoal, runContext, runAcceptance, runVerify } = input;
  const parts = [`Task goal:\n${step.goal}`];
  const brief = formatUserBriefSection(input.userBrief, input.userBriefPath);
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
export function buildStepUserPrompt(input: PlanContext & Pick<StepTurnRequest, "step" | "upstreamSummaries" | "repairFeedback" | "readOnlyRepair">): string {
  const parts: string[] = [];
  if (input.readOnlyRepair) {
    parts.push(input.step.mode === "write"
      ? "[EXTERNAL-LOCKED REPAIR MODE: Listed external operations ALREADY happened in an earlier attempt and must NOT be re-submitted. Only fix local files or add explanation.]"
      : "[READ-ONLY REPAIR MODE: External tools already ran in an earlier attempt. Ignore any phrasing below requesting bash/eval/browser mutations; do not repeat external actions.]");
  }
  parts.push(...assignmentSections(input, input.upstreamSummaries));
  if (input.step.acceptance?.length) parts.push(`Observable acceptance criteria & constraints (satisfy every item):\n- ${input.step.acceptance.join("\n- ")}`);
  const commands = stepCommands(input.step);
  if (commands?.length) {
    parts.push(`Automated checks that will run after this step:\n- ${commands.join("\n- ")}`);
  }
  if (input.step.conflictFiles?.length) {
    parts.push(`Merge conflicts present — resolve conflict markers (and delete *.omp-conflict-theirs* / .omp-conflicts/* sidecars) in:\n- ${input.step.conflictFiles.join("\n- ")}`);
  }
  const rec = formatReceiptPrompt(input.step); if (rec) parts.push(rec);
  if (input.repairFeedback) {
    if (input.step.repair?.draft) parts.push(`Previous draft (rejected, verify against original sources):\n${input.step.repair.draft}`);
    const header = input.step.attempt >= 3
      ? `Previous check failed repeatedly (attempt ${input.step.attempt}) — stop patching on the same assumption; explicitly state and falsify your root-cause premise before retrying:`
      : "Previous check failed — fix the root cause and re-verify:";
    parts.push(`${header}\n${input.repairFeedback}`);
  }
  return parts.join("\n\n");
}
export function pickModelSpec(input: Pick<ExecuteStepTurnInput, "step" | "settings" | "escalateModel" | "noContextFiles">, agentSpec: DiscoveredAgentSpec | null): string | undefined {
  const stepModel = normalizeModelSpec(input.step.model);
  if (stepModel) return stepModel;
  if (input.escalateModel) return normalizeModelSpec(input.settings.brainModel);
  if (agentSpec && agentSpec.source !== "bundled") {
    const customModel = normalizeModelSpec(Array.isArray(agentSpec.model) ? agentSpec.model[0] : agentSpec.model);
    if (customModel) return customModel;
  }
  return normalizeModelSpec(input.step.mode === "read" || input.noContextFiles ? input.settings.brainModel : input.settings.workerModel);
}
