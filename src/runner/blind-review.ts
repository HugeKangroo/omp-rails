import path from "node:path";
import { formatUpstreamDeliverable, formatUserBriefSection, type UpstreamDeliverable } from "../core/deliverable.ts";
import { collectSensitiveGovernance, findProjectSpecPath, isGovernanceSensitivePath } from "../core/doc-governance.ts";
import { safeRealpath } from "../core/paths.ts";
import { getRigorPolicy, modelSupportsImage, normalizeModelSpec, resolveExplicitModelSpec, resolveModelSpec } from "../core/settings.ts";
import type { RailsSettings, StepArtifacts, StepReviewResult, StepState, StepVerifyEntry, UsageSummary } from "../core/types.ts";
import { executeStepTurn, resolveNativeAgentSpec } from "./step-executor.ts";
const MAX_INLINE_WORKER_OUTPUT_CHARS = 8_000;
const UNVERIFIED_NONE_RE = /^(?:none|n\/a|nil|nothing|无|没有|暂无|\(none\)|（无）)\.?$/i;
const SECTION_RESET_RE = /^(?:VERDICT|ISSUES?|DEFECTS?|FINDINGS?|SUMMARY|NOTES?|PASS|FAIL)\s*[:：]/i;
export function shouldTriggerBlindReview(input: {
  settings: RailsSettings; step: StepState; changedFiles: readonly string[];
  workDir?: string; repoRoot?: string; scopeDir?: string;
  isTerminalStep?: boolean; deferToIntegratedReview?: boolean;
}): boolean {
  const policy = getRigorPolicy(input.settings.rigor);
  if (input.step.review === true || policy.blindReviewMode === "always") return true;
  if (input.step.mode === "write" && input.changedFiles.length > 0) {
    const hasSensitive = input.workDir
      ? collectSensitiveGovernance(input.workDir, input.repoRoot ?? input.workDir, input.changedFiles, input.scopeDir).sensitive.size > 0
      : input.changedFiles.some((f) => isGovernanceSensitivePath(f));
    if (hasSensitive) return true;
  }
  if (input.step.review === false) return false;
  if (input.step.acceptance?.length) return true;
  if (input.settings.rigor !== "balanced") return false;
  if (input.step.mode === "write") {
    return input.changedFiles.length >= 3
      || (input.isTerminalStep === true && !input.deferToIntegratedReview && (input.changedFiles.length > 0 || (!input.step.verify?.length && !input.step.verifyRuns?.length)));
  }
  return input.isTerminalStep === true;
}
function stripMarkdownDecorators(line: string): string {
  return line.trim().replace(/^(?:[#>*\s`-]+|\d+[.)]\s+)+/, "").replace(/\*\*/g, "").replace(/[*`]+$/g, "").trim();
}
export function parseBlindReviewVerdict(rawText: string): StepReviewResult {
  const text = rawText.trim();
  if (!text) {
    return { passed: false, verdict: "盲审未输出明确结论", issues: ["Empty blind review output"] };
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const cleanedLines = lines.map(stripMarkdownDecorators);
  const explicitMatches = cleanedLines.filter((l) => /^VERDICT\s*[:：]\s*(?:PASS|FAIL)\b/i.test(l));
  const standaloneMatches = cleanedLines.filter((l) => /^(?:PASS|FAIL)$/i.test(l));
  const failLineMatches = cleanedLines.filter((l) => /^FAIL(?:\s*$|\s*[:：]\s*|\s*[—–]\s*|\s*-\s+)/i.test(l));
  const allVerdicts = [...explicitMatches, ...standaloneMatches, ...failLineMatches];
  const hasAnyFail = allVerdicts.some((l) => /^(?:VERDICT\s*[:：]\s*)?FAIL\b/i.test(l));
  const hasAnyPass = allVerdicts.some((l) => /^(?:VERDICT\s*[:：]\s*)?PASS\b/i.test(l));
  const verdictLine = (hasAnyFail && hasAnyPass)
    ? "盲审结论存在矛盾 (PASS/FAIL)"
    : (!hasAnyFail && !hasAnyPass
      ? "盲审未输出明确结论"
      : (explicitMatches.at(-1) ?? standaloneMatches.at(-1) ?? cleanedLines[0]!));
  const isExactPass = !hasAnyFail
    && /^(?:VERDICT\s*[:：]\s*)?PASS(?:\s*[.。!！]?|\s*[—–-]\s+.*|\s*\([^)]*\))$/i.test(verdictLine)
    && !/\bFAIL\b/i.test(verdictLine);
  const issues: string[] = [];
  const unverified: string[] = [];
  let inUnverified = false;
  const pushUnv = (raw: string): void => { const v = raw.trim(); if (v && !UNVERIFIED_NONE_RE.test(v)) unverified.push(v); };
  for (const rawLine of lines) {
    const cleaned = stripMarkdownDecorators(rawLine);
    const unvMatch = /^UNVERIFIED\s*[:：]\s*(.*)$/i.exec(cleaned);
    if (unvMatch) { inUnverified = true; pushUnv(unvMatch[1] ?? ""); continue; }
    if (/^#{1,4}\s+/.test(rawLine) || SECTION_RESET_RE.test(cleaned)) { inUnverified = false; continue; }
    if (/^[-*•]\s+/.test(rawLine) || /^\d+\.\s+/.test(rawLine)) {
      const item = rawLine.replace(/^(?:[-*•]|\d+\.)\s+/, "").trim();
      if (item) { if (inUnverified) pushUnv(item); else issues.push(item); }
    } else if (inUnverified) pushUnv(cleaned);
  }
  const unvField = unverified.length > 0 ? { unverified } : {};
  if (isExactPass) return { passed: true, verdict: verdictLine, issues: [], ...unvField };
  return { passed: false, verdict: verdictLine, issues: issues.length > 0 ? issues : [text.slice(0, 400)], ...unvField };
}
export function selectBlindReviewModelSpec(input: {
  hasVisualArtifacts: boolean;
  settings: RailsSettings;
  hostCtx: any;
  ompSettings?: { getModelRole?: (role: string) => string | undefined };
  primaryModelSpec?: string;
}): { modelSpec?: string; visionCapable?: boolean } {
  if (!input.hasVisualArtifacts) return {};
  const primary = resolveModelSpec(input.primaryModelSpec ?? input.settings.brainModel, input.hostCtx, input.ompSettings);
  const primaryCap = modelSupportsImage(primary.model);
  if (primaryCap !== false) return { visionCapable: primaryCap };
  const vision = resolveExplicitModelSpec("@vision", input.hostCtx, input.ompSettings);
  if (vision && modelSupportsImage(vision.model) === true) return { modelSpec: "@vision", visionCapable: true };
  return { visionCapable: false };
}
export const EMPTY_REVIEW_DIFF = {
  diffStat: "(no tracked file changes)",
  diffPatch: "(empty diff — zero tracked file modifications)",
  truncated: false,
} as const;
export interface BlindReviewExecutorResult {
  result: StepReviewResult; usage: UsageSummary; infraError?: boolean; budgetPaused?: boolean; attemptsUsed?: number;
}
export type ReviewStepCallback = (req: {
  step: StepState; workDir: string; repoRoot: string; diffStat: string; diffPatch: string;
  truncated?: boolean; workerOutput?: string; reportPath?: string; reportToc?: readonly string[];
  artifacts?: StepArtifacts; runGoal?: string; runContext?: string; userBrief?: string; userBriefPath?: string; upstreamDeliverables?: readonly UpstreamDeliverable[];
  signal?: AbortSignal; onActivity?: (label: string) => void; onMessage?: (msg: unknown) => void;
}) => Promise<BlindReviewExecutorResult>;
export async function invokeBlindReviewWithBilling(
  input: RunBlindReviewInput & { reviewStep?: ReviewStepCallback; billUsage: (u: UsageSummary) => void },
): Promise<BlindReviewExecutorResult> {
  let billed = false;
  const onUsage = (u: UsageSummary): void => { billed = true; input.billUsage(u); };
  const rev = input.reviewStep
    ? await input.reviewStep({
        step: input.step, workDir: input.workDir, repoRoot: input.repoRoot, diffStat: input.diffStat ?? "",
        diffPatch: input.diffPatch ?? "", truncated: input.truncated, workerOutput: input.workerOutput,
        reportPath: input.reportPath, reportToc: input.reportToc, artifacts: input.artifacts,
        runGoal: input.runGoal, runContext: input.runContext, userBrief: input.userBrief, userBriefPath: input.userBriefPath, upstreamDeliverables: input.upstreamDeliverables,
        signal: input.signal, onActivity: input.onActivity, onMessage: input.onMessage,
      })
    : await runBlindReview({ ...input, onUsage });
  if (!billed) input.billUsage(rev.usage);
  return rev;
}
export interface RunBlindReviewInput {
  pi: any; hostCtx: any; settings: RailsSettings; step: StepState; workDir: string; repoRoot: string; launchCwd?: string;
  isProjectTrusted: boolean; diffStat?: string; diffPatch?: string; truncated?: boolean;
  workerOutput?: string; reportPath?: string; reportToc?: readonly string[]; artifacts?: StepArtifacts;
  runGoal?: string; runContext?: string; userBrief?: string; userBriefPath?: string; upstreamDeliverables?: readonly UpstreamDeliverable[];
  verifyRuns: readonly StepVerifyEntry[]; maxReviewAttempts?: number; remainingBudgetUsd?: number; isBudgetExhausted?: () => boolean;
  onUsage?: (usage: UsageSummary) => void; signal?: AbortSignal; onActivity?: (label: string) => void; onMessage?: (msg: unknown) => void;
}
function appendDeliverableReviewSections(
  sections: string[],
  input: {
    artifacts?: StepArtifacts; visionCapable?: boolean; workerOutput?: string; reportPath?: string;
    reportToc?: readonly string[]; diffStat?: string; diffPatch?: string; truncated?: boolean;
    verifyRuns: readonly StepVerifyEntry[]; hasDiff: boolean;
  },
): void {
  if (input.artifacts?.visual?.length) {
    const list = input.artifacts.visual.join(", ");
    sections.push(
      input.visionCapable === false
        ? `Visual artifacts present (${list}), but the current review model lacks image input capability. Do NOT claim visual inspection passed; verify all text/structural/data criteria and list every visual artifact under UNVERIFIED: for human visual sign-off.`
        : `Visual artifacts to inspect directly via \`read\`: ${list} — inspect images/renders/keyframes/PDFs directly for visual defects, clipping, readability, continuity, and alignment with the goal. List subjective aesthetic sign-off items under UNVERIFIED:.`,
    );
  }
  if (input.artifacts?.media3d?.length) {
    sections.push(
      `3D/Media/Game binary artifacts: ${input.artifacts.media3d.join(", ")} — inspect scripts, metadata, and any rendered previews above; list unrendered binary or interactive playback qualities you cannot directly observe under UNVERIFIED: (or FAIL if acceptance explicitly required rendered visual proof).`,
    );
  }
  if (input.workerOutput?.trim()) {
    const trimmed = input.workerOutput.trim();
    const cut = trimmed.length > MAX_INLINE_WORKER_OUTPUT_CHARS;
    const body = cut ? `${trimmed.slice(0, MAX_INLINE_WORKER_OUTPUT_CHARS)}\n…(truncated)` : trimmed;
    const tocHint = cut && input.reportToc?.length ? `\nOutline (TOC): ${input.reportToc.join(" | ")}` : "";
    const pathHint = cut && input.reportPath ? `\nNOTE: Full worker report saved at ${input.reportPath}; use \`read\` with Outline line ranges to inspect omitted sections.${tocHint}` : "";
    sections.push(`Worker deliverable / report:${pathHint}\n~~~~\n${body}\n~~~~`);
  }
  const verifySummary = input.verifyRuns.length > 0
    ? input.verifyRuns.map((v) => `- ${v.id} [${v.command}] => exit ${v.exitCode}`).join("\n")
    : "- (no automated fastVerify commands configured)";
  if (input.verifyRuns.length > 0 || input.hasDiff) sections.push(`Automated checks:\n${verifySummary}`);
  if (input.hasDiff) {
    const truncNote = input.truncated ? "\nNOTE: The inline diff patch was truncated. Use `read` to inspect any omitted changed files listed in Diff summary." : "";
    sections.push(`Diff summary:\n${input.diffStat || "(no stat)"}${truncNote}`, `Diff patch:\n~~~~diff\n${input.diffPatch ?? ""}\n~~~~`);
  }
}
export function buildBlindReviewGoal(input: {
  step: Pick<StepState, "goal" | "acceptance" | "decisionHistory">
    & Partial<Pick<StepState, "mode" | "priorReceipt" | "receiptPath" | "actionLedger" | "externalOutcomeUnconfirmed" | "lastExternalFailed">>;
  diffStat?: string; diffPatch?: string; truncated?: boolean; workerOutput?: string; reportPath?: string;
  reportToc?: readonly string[]; artifacts?: StepArtifacts; visionCapable?: boolean;
  runGoal?: string; runContext?: string; userBrief?: string; userBriefPath?: string; upstreamDeliverables?: readonly UpstreamDeliverable[];
  specPath?: string | null; localSpecPath?: string | null; verifyRuns: readonly StepVerifyEntry[];
}): string {
  const hasDiff = input.step.mode === "write" || Boolean(input.diffPatch?.trim());
  const sections = [
    "Independently audit the deliverable below against the original goal and workspace source material. You have NO prior worker conversation.",
    "Check all applicable dimensions: (1) factual & numerical accuracy (cross-check numbers, dates, amounts, IDs, citations against workspace files via `read`), (2) claims, reasoning & internal consistency (flag unsupported leaps, speculation stated as fact, or self-contradictions), (3) full coverage of acceptance criteria, shared constraints & confirmed human decisions (including format/language/scope rules), and (4) file diff, structural, or visual/media artifact quality.",
    `Original goal:\n${input.step.goal}`,
  ];
  const brief = formatUserBriefSection(input.userBrief, input.userBriefPath);
  if (brief) sections.push(brief);
  if (input.runGoal?.trim() && !input.step.goal.includes(input.runGoal.trim())) sections.push(`Overall plan goal:\n${input.runGoal.trim()}`);
  if (input.runContext?.trim() && !input.step.goal.includes(input.runContext.trim())) sections.push(`Shared constraints & context (must be honored by this deliverable):\n${input.runContext.trim()}`);
  if (input.upstreamDeliverables?.length) {
    sections.push(
      `Upstream completed deliverables & open gaps (cross-check consistency; read cited full reports when verifying numbers/claims, and preserve unresolved upstream gaps under UNVERIFIED:):\n${input.upstreamDeliverables.map(formatUpstreamDeliverable).join("\n\n")}`,
    );
  }
  if (input.specPath) {
    const extra = input.localSpecPath ? ` (local scope spec also present: ${input.localSpecPath} — \`read\` both)` : "";
    sections.push(`Project intent spec: ${input.specPath}${extra} — if this deliverable affects project goals or user-visible behavior, \`read\` it (if indexed, only global invariants + relevant docs/spec/*.md) and verify alignment.`);
  }
  if (input.step.acceptance?.length) {
    sections.push(`Acceptance criteria (verify every item against the deliverable and workspace files; FAIL if any required item is unmet):\n- ${input.step.acceptance.join("\n- ")}`);
  } else {
    sections.push('Autonomous rubric derivation (with Pre-Mortem lens): No explicit acceptance checklist was supplied. First derive 3–5 concrete, domain-appropriate criteria from the goal and deliverable modality, asking "if this deliverable later causes a serious mistake for the user, what is the #1 hidden flaw?", then audit every criterion against primary evidence.');
  }
  if (input.step.decisionHistory?.length) {
    const qa = input.step.decisionHistory.map((d, i) => `${i + 1}. Q: ${d.question}${d.options?.length ? ` [${d.options.join(" | ")}]` : ""} -> Answer: ${d.answer}`).join("\n");
    sections.push(`Confirmed human decisions during this step (verify the deliverable honors them):\n${qa}`);
  }
  if (input.step.priorReceipt?.trim() || input.step.receiptPath || input.step.actionLedger) {
    const ledger = input.step.actionLedger;
    const failedDetail = ledger?.failedCalls.length ? ` (${ledger.failedCalls.join(", ")})` : "";
    const ledgerLine = ledger
      ? `\nStructured call ledger: succeeded=${ledger.succeededCalls}, failed=${ledger.failedCalls.length}${failedDetail}, inFlight=${ledger.inFlight.length}`
      : "";
    const logHint = input.step.receiptPath
      ? `\nReceipt log (may be truncated): ${input.step.receiptPath} (use \`read\` for earlier tool calls omitted below before concluding evidence is missing).`
      : "";
    const body = input.step.priorReceipt?.trim() ? `\n~~~~\n${input.step.priorReceipt.trim().slice(0, 5_800)}\n~~~~` : "";
    sections.push(
      "Captured external execution receipt & prior output ([assistant-summary] is worker prose, NOT raw tool evidence; FAIL if claims lack real tool receipts):"
        + `${ledgerLine}${logHint}${body}`,
    );
  }
  appendDeliverableReviewSections(sections, { ...input, hasDiff });
  sections.push(
    "Respond strictly with either:\nVERDICT: PASS\n(1 sentence summary)\n[Optional — include any unresolved upstream caveats, subjective taste, or unobservable visual/media/runtime items:\nUNVERIFIED:\n- <item requiring human verification or sign-off with path/source>]\n\nOR:\nVERDICT: FAIL\n- <concrete factual/numerical error, logic contradiction, visual/structural defect, or unmet acceptance item with exact evidence or file:line>",
    "Never claim an uninspected visual, media playback, or runtime quality passed. Do NOT block on minor phrasing or style preferences.",
  );
  return sections.join("\n\n");
}
function isMalformedReviewVerdict(result: StepReviewResult): boolean {
  return !result.passed && (result.verdict === "盲审未输出明确结论" || result.verdict === "盲审结论存在矛盾 (PASS/FAIL)");
}
function hasExactPathMention(text: string, relPath: string): boolean {
  const esc = relPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\s\`"'(\\[（:：，,])${esc}(?=$|[\\s\`"')\\]）,:：。，])`).test(text);
}
function appendUninspectedArtifactNotes(
  result: StepReviewResult, artifacts: StepArtifacts | undefined, visionCapable: boolean | undefined, readPaths: readonly string[] | undefined,
): void {
  const merged = [...(result.unverified ?? [])];
  if (artifacts?.visual?.length) {
    const readSet = readPaths !== undefined ? new Set(readPaths) : null;
    for (const p of artifacts.visual) {
      if (merged.some((item) => hasExactPathMention(item, p))) continue;
      if (visionCapable === false) merged.push(`视觉产物 ${p} 未经多模态视觉模型目检，需人工核验`);
      else if (readSet && !readSet.has(p)) merged.push(`视觉产物 ${p} 盲审未实际 read 完整当前版本目检，需人工核验`);
    }
  }
  if (artifacts?.media3d?.length) {
    for (const p of artifacts.media3d) {
      if (merged.some((item) => hasExactPathMention(item, p))) continue;
      merged.push(`3D/音视频资产 ${p} 无法在文本盲审中直接播放或渲染核验，需人工查验`);
    }
  }
  if (merged.length > 0) result.unverified = merged;
}
function resolveReviewSpecPaths(workDir: string, repoRoot: string): { specPath: string | null; localSpecPath: string | null } {
  const localSpec = findProjectSpecPath(workDir);
  const rootSpecRel = repoRoot !== workDir ? findProjectSpecPath(repoRoot) : null;
  const rootSpecAbs = rootSpecRel ? path.join(repoRoot, rootSpecRel) : null;
  const sameSpec = Boolean(localSpec && rootSpecAbs && safeRealpath(path.join(workDir, localSpec)) === safeRealpath(rootSpecAbs));
  return { specPath: rootSpecAbs ?? localSpec, localSpecPath: rootSpecAbs && localSpec && !sameSpec ? localSpec : null };
}

export async function runBlindReview(input: RunBlindReviewInput): Promise<{ result: StepReviewResult; usage: UsageSummary; infraError?: boolean; budgetPaused?: boolean; attemptsUsed?: number }> {
  const { specPath, localSpecPath } = resolveReviewSpecPaths(input.workDir, input.repoRoot);
  const reviewerSpec = await resolveNativeAgentSpec({ pi: input.pi, cwd: input.launchCwd ?? input.repoRoot, isProjectTrusted: input.isProjectTrusted, agentName: "reviewer", projectOnly: true });
  const rawCustomModel = reviewerSpec && reviewerSpec.source !== "bundled" ? (Array.isArray(reviewerSpec.model) ? reviewerSpec.model[0] : reviewerSpec.model) : undefined;
  const routing = selectBlindReviewModelSpec({
    hasVisualArtifacts: Boolean(input.artifacts?.visual?.length), settings: input.settings,
    hostCtx: input.hostCtx, ompSettings: input.pi?.pi?.settings, primaryModelSpec: normalizeModelSpec(rawCustomModel) ?? input.settings.brainModel,
  });
  const reviewStep: StepState = {
    id: `${input.step.id}-review`, title: `${input.step.title} 独立复核`,
    goal: buildBlindReviewGoal({ ...input, specPath, localSpecPath, visionCapable: routing.visionCapable }),
    mode: "read", dependsOn: [], join: "all", agent: "reviewer",
    ...(routing.modelSpec ? { model: routing.modelSpec } : {}),
    instructions: "You are a zero-history independent reviewer. Verify facts, numbers, reasoning, acceptance criteria, visual artifacts, and any file diffs directly against the deliverable and workspace files. Never fake-PASS uninspected visual/media qualities; list them under UNVERIFIED:.",
    status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0,
  };
  const totalUsage: UsageSummary = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const maxAttempts = Math.max(1, input.maxReviewAttempts ?? 2);
  let attemptsUsed = 0;
  const execReview = async (step: StepState) => {
    attemptsUsed += 1;
    const out = await executeStepTurn({
      pi: input.pi, hostCtx: input.hostCtx, settings: input.settings, step, workDir: input.workDir,
      repoRoot: input.repoRoot, launchCwd: input.launchCwd, isProjectTrusted: input.isProjectTrusted,
      noContextFiles: true, projectAgentOnly: true, upstreamSummaries: [],
      signal: input.signal, onActivity: input.onActivity, onMessage: input.onMessage,
    });
    totalUsage.inputTokens += out.usage.inputTokens; totalUsage.outputTokens += out.usage.outputTokens; totalUsage.costUsd += out.usage.costUsd;
    input.onUsage?.(out.usage);
    return out;
  };
  let turn = await execReview(reviewStep);
  if (turn.outcome !== "done") {
    return { result: { passed: false, verdict: `独立复核未完成 (${turn.outcome})`, issues: [turn.error ?? `Review ended with ${turn.outcome}`] }, usage: totalUsage, infraError: true, attemptsUsed };
  }
  let result = parseBlindReviewVerdict(turn.assistantText);
  if (isMalformedReviewVerdict(result) && !input.signal?.aborted) {
    if (attemptsUsed >= maxAttempts) return { result, usage: totalUsage, infraError: true, attemptsUsed };
    const exhausted = input.isBudgetExhausted ? input.isBudgetExhausted() : (input.remainingBudgetUsd !== undefined && totalUsage.costUsd >= input.remainingBudgetUsd);
    if (exhausted) return { result, usage: totalUsage, budgetPaused: true, attemptsUsed };
    const retry = await execReview({
      ...reviewStep,
      goal: `${reviewStep.goal}\n\nIMPORTANT: Your previous review response was empty or contained contradictory PASS/FAIL lines. Output exactly one clean verdict starting with "VERDICT: PASS" or "VERDICT: FAIL".`,
    });
    if (retry.outcome !== "done") {
      return { result: { passed: false, verdict: `独立复核重试未完成 (${retry.outcome})`, issues: [retry.error ?? `Review retry ended with ${retry.outcome}`] }, usage: totalUsage, infraError: true, attemptsUsed };
    }
    turn = retry;
    result = parseBlindReviewVerdict(retry.assistantText);
    if (isMalformedReviewVerdict(result)) return { result, usage: totalUsage, infraError: true, attemptsUsed };
  }
  appendUninspectedArtifactNotes(result, input.artifacts, routing.visionCapable, turn.readPaths);
  return { result, usage: totalUsage, attemptsUsed };
}
