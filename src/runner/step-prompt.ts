import { formatUpstreamDeliverable, formatUserBriefSection, type UpstreamDeliverable } from "../core/deliverable.ts";
import { buildProjectOrientation } from "../core/orientation.ts";
import { normalizeModelSpec } from "../core/settings.ts";
import type { RailsSettings, StepDecisionRequest, StepState, UsageSummary } from "../core/types.ts";

export interface DiscoveredAgentSpec {
  name: string; source?: string; tools?: string[]; model?: string | string[];
  thinkingLevel?: string; systemPrompt?: string; prompt?: string;
}
export interface ExternalSideEffectEvent {
  toolName: string; phase: "start" | "result"; callId?: string;
  receipt?: string; fullReceipt?: string; isError?: boolean;
}
export interface ExecuteStepTurnInput extends StepTurnRequest {
  pi: any; hostCtx: any; settings: RailsSettings;
  isProjectTrusted: boolean; noContextFiles?: boolean; projectAgentOnly?: boolean;
}
export interface StepTurnRequest {
  step: StepState; workDir: string; repoRoot: string; launchCwd?: string;
  upstreamSummaries: readonly UpstreamDeliverable[]; runGoal?: string; runContext?: string; userBrief?: string; userBriefPath?: string;
  runAcceptance?: readonly string[]; runVerify?: readonly string[];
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
    : " Run unattended without interrupting the user mid-task: for reversible choices or minor ambiguities, pick the best reasonable default consistent with the goal and list your assumptions in the final report. Call `need_decision` ONLY on a hard unresolvable blocker (missing credentials/access, direct contradiction in user requirements, or an unplanned irreversible external action) — your branch will be parked for the final consolidated handoff while other runnable work finishes.";
  const modeGuidance = input.readOnlyRepair
    ? (input.step.mode === "write"
      ? "You are in EXTERNAL-LOCKED repair mode because non-local external tools ALREADY ran in an earlier attempt. "
        + "External non-local tools have been locked to prevent duplicate submissions. Do NOT re-submit external operations "
        + "(via MCP/browser or bash) — only fix local workspace files, run local verification, or add/revise explanation, "
        + "or call `need_decision` if human reconciliation or re-authorization is required."
      : `You are in READ-ONLY repair/reconciliation mode because an external side-effecting tool ALREADY ran in an earlier attempt. Non-read-only external tools (bash, eval, mutating calls) have been removed from your active tool list. Do NOT fabricate or claim a new external mutation — only revise the report/explanation based on the captured receipt, run read-only verification if available, or call \`need_decision\` if human reconciliation or explicit re-authorization is needed.`)
    : (input.step.mode === "read"
      ? `Stay strictly read-only. Separate verified facts (citing observed files/lines/sources) from inferences; explicitly flag unverified facts, gaps, or uncovered scope instead of guessing to pad your answer.${decisionRule} Finish with a concise, well-structured factual report.`
      : (input.step.mode === "action"
        ? "Use OMP tools (browser/eval, MCP, LSP, commands) without modifying local workspace files. "
          + "Never repeat a one-time submission, even after a timeout. Check its status before taking further action. "
          + `Keep tool evidence that identifies the target without exposing credentials.${decisionRule} Report facts, preview/media paths and unverified boundaries.`
        : `You are working inside an isolated workspace. Produce clean, minimal deliverables directly on disk; this assignment explicitly instructs you to run relevant verification checks where applicable. Keep source code free of redundant narrating comments (express code intent via names, types, and tests) and keep prose/docs accurate and concise. In your final summary, state concrete deliverables/changes, exact verification results, any visual/media preview paths produced, and any unverified scope or remaining risk — never claim unverified results.${decisionRule}`));
  const blocks = [
    `You are executing step "${input.step.title}" (mode: ${input.step.mode}) inside a clean, isolated session.`,
    modeGuidance,
    "Never invent file paths, figures, APIs, test results, or external facts. Do not attempt to write global skills or memory.",
    `<project-orientation>\n${orient}\n</project-orientation>`,
  ];
  if (customBody) blocks.push(`<agent-profile name="${agentSpec!.name}">\n${customBody}\n</agent-profile>`);
  if (input.step.instructions) blocks.push(`<step-instructions>\n${input.step.instructions}\n</step-instructions>`);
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
export function buildStepUserPrompt(
  input: Pick<ExecuteStepTurnInput, "step" | "upstreamSummaries" | "runGoal" | "runContext" | "userBrief" | "userBriefPath" | "runAcceptance" | "runVerify" | "repairFeedback" | "readOnlyRepair">,
): string {
  const parts: string[] = [];
  if (input.readOnlyRepair) {
    parts.push(input.step.mode === "write"
      ? "[EXTERNAL-LOCKED REPAIR MODE: Listed external operations ALREADY happened in an earlier attempt and must NOT be re-submitted. Only fix local files or add explanation.]"
      : "[READ-ONLY REPAIR MODE: External tools already ran in an earlier attempt. Ignore any phrasing below requesting bash/eval/browser mutations; do not repeat external actions.]");
  }
  parts.push(`Task goal:\n${input.step.goal}`);
  const brief = formatUserBriefSection(input.userBrief, input.userBriefPath);
  if (brief) parts.push(brief);
  if (input.runGoal?.trim() && !input.step.goal.includes(input.runGoal.trim())) parts.push(`Overall plan goal:\n${input.runGoal.trim()}`);
  if (input.runContext?.trim() && !input.step.goal.includes(input.runContext.trim())) parts.push(`Background & constraints:\n${input.runContext.trim()}`);
  if (input.step.acceptance?.length) parts.push(`Observable acceptance criteria & constraints (satisfy every item):\n- ${input.step.acceptance.join("\n- ")}`);
  const extraPlanAcc = (input.runAcceptance ?? []).filter((a) => !input.step.acceptance?.includes(a));
  if (extraPlanAcc.length > 0) parts.push(`Overall plan acceptance criteria (final integrated deliverable must satisfy these; your step covers its assigned part):\n- ${extraPlanAcc.join("\n- ")}`);
  if (input.step.verify?.length) parts.push(`Automated checks that will run after this step:\n- ${input.step.verify.join("\n- ")}`);
  const extraPlanVerify = (input.runVerify ?? []).filter((v) => !input.step.verify?.includes(v));
  if (extraPlanVerify.length > 0) parts.push(`Overall plan automated checks (will run after all branches integrate):\n- ${extraPlanVerify.join("\n- ")}`);
  if (input.upstreamSummaries.length > 0) {
    const hasProgressiveReport = input.upstreamSummaries.some((u) => Boolean(u.reportPath || u.receiptPath || u.artifacts?.visual?.length));
    const header = hasProgressiveReport
      ? "Upstream completed deliverables (L1 index below — progressively `read` cited full reports/sections or visual artifacts before synthesizing or relying on exact details):"
      : "Upstream completed steps:";
    parts.push(`${header}\n${input.upstreamSummaries.map(formatUpstreamDeliverable).join("\n\n")}`);
  }
  if (input.step.conflictFiles?.length) {
    parts.push(`Merge conflicts present — resolve conflict markers (and delete *.omp-conflict-theirs* / .omp-conflicts/* sidecars) in:\n- ${input.step.conflictFiles.join("\n- ")}`);
  }
  if (input.step.decisionHistory?.length) {
    const qa = input.step.decisionHistory.map((d, i) => {
      const opts = d.options?.length ? ` [Options: ${d.options.join(" | ")}]` : "";
      return `${i + 1}. Q: ${d.question}${opts}\n   Human answer: ${d.answer}`;
    }).join("\n");
    parts.push(`Human user decisions for this step (satisfy all confirmed choices; later corrections supersede earlier ones):\n${qa}`);
  } else if (input.step.answer) parts.push(`Human user decision for your earlier question:\n${input.step.answer}`);
  const rec = formatReceiptPrompt(input.step); if (rec) parts.push(rec);
  if (input.repairFeedback) {
    const header = input.step.attempt >= 3
      ? `Previous check failed repeatedly (attempt ${input.step.attempt}) — stop patching on the same assumption; explicitly state and falsify your root-cause premise before retrying:`
      : "Previous check failed — fix the root cause and re-verify:";
    parts.push(`${header}\n${input.repairFeedback}`);
  }
  return parts.join("\n\n");
}
export function pickModelSpec(input: Pick<ExecuteStepTurnInput, "step" | "settings" | "escalateModel">, agentSpec: DiscoveredAgentSpec | null): string | undefined {
  const stepModel = normalizeModelSpec(input.step.model);
  if (stepModel) return stepModel;
  if (input.escalateModel) return normalizeModelSpec(input.settings.brainModel);
  if (agentSpec && agentSpec.source !== "bundled") {
    const customModel = normalizeModelSpec(Array.isArray(agentSpec.model) ? agentSpec.model[0] : agentSpec.model);
    if (customModel) return customModel;
  }
  return normalizeModelSpec(input.step.mode === "read" ? input.settings.brainModel : input.settings.workerModel);
}
