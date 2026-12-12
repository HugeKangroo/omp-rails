import { collectGovernanceSymlinkRoots, findProjectSpecPath, isGovernanceSensitivePath, isPathSensitiveInDir } from "../core/doc-governance.ts";
import { getRigorPolicy } from "../core/settings.ts";
import type { RailsSettings, StepReviewResult, StepState, StepVerifyEntry, UsageSummary } from "../core/types.ts";
import { executeStepTurn } from "./step-executor.ts";

const MAX_INLINE_WORKER_OUTPUT_CHARS = 8_000;

export function shouldTriggerBlindReview(input: {
  settings: RailsSettings;
  step: StepState;
  changedFiles: readonly string[];
  workDir?: string;
}): boolean {
  const policy = getRigorPolicy(input.settings.rigor);
  if (input.step.mode !== "write") {
    if (input.step.review === true) return true;
    if (input.step.review === false) return false;
    return policy.blindReviewMode === "always" || Boolean(input.step.acceptance?.length);
  }
  if (input.changedFiles.length === 0) {
    return input.step.review === true || policy.blindReviewMode === "always" || Boolean(input.step.acceptance?.length);
  }
  if (input.step.review === true) return true;
  if (policy.blindReviewMode === "always") return true;
  const roots = input.workDir ? collectGovernanceSymlinkRoots(input.workDir) : [];
  const hasSensitive = input.changedFiles.some((f) =>
    input.workDir ? isPathSensitiveInDir(input.workDir, f, roots) : isGovernanceSensitivePath(f),
  );
  if (hasSensitive) return true;
  if (input.step.review === false) return false;
  return input.settings.rigor === "balanced" && input.changedFiles.length >= 3;
}

function stripMarkdownDecorators(line: string): string {
  return line.trim().replace(/^[#>*\s`-]+/, "").replace(/\*\*/g, "").replace(/[*`]+$/g, "").trim();
}

export function parseBlindReviewVerdict(rawText: string): StepReviewResult {
  const text = rawText.trim();
  if (!text) {
    return { passed: false, verdict: "盲审未输出明确结论", issues: ["Empty blind review output"] };
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const cleanedLines = lines.map(stripMarkdownDecorators);
  const explicitMatches = cleanedLines.filter((l) => /^VERDICT\s*:\s*(?:PASS|FAIL)\b/i.test(l));
  const standaloneMatches = cleanedLines.filter((l) => /^(?:PASS|FAIL)$/i.test(l));
  const failLineMatches = cleanedLines.filter((l) => /^FAIL(?:\s*$|\s*[:：—–-]\s+)/i.test(l));
  const allVerdicts = [...explicitMatches, ...standaloneMatches, ...failLineMatches];
  const hasAnyFail = allVerdicts.some((l) => /^(?:VERDICT\s*:\s*)?FAIL\b/i.test(l));
  const hasAnyPass = allVerdicts.some((l) => /^(?:VERDICT\s*:\s*)?PASS\b/i.test(l));
  const verdictLine = (hasAnyFail && hasAnyPass)
    ? "盲审结论存在矛盾 (PASS/FAIL)"
    : (explicitMatches.at(-1) ?? standaloneMatches.at(-1) ?? cleanedLines[0]!);

  const isExactPass = !hasAnyFail
    && /^(?:VERDICT\s*:\s*)?PASS(?:\s*[.。!！]?|\s*[—–-]\s+.*|\s*\([^)]*\))$/i.test(verdictLine)
    && !/\bFAIL\b/i.test(verdictLine);

  const issues = lines
    .filter((l) => /^[-*•]\s+/.test(l) || /^\d+\.\s+/.test(l))
    .map((l) => l.replace(/^(?:[-*•]|\d+\.)\s+/, "").trim())
    .filter(Boolean);

  if (isExactPass) return { passed: true, verdict: verdictLine, issues: [] };
  return {
    passed: false,
    verdict: verdictLine,
    issues: issues.length > 0 ? issues : [text.slice(0, 400)],
  };
}

export interface RunBlindReviewInput {
  pi: any; hostCtx: any; settings: RailsSettings; step: StepState; workDir: string; repoRoot: string; launchCwd?: string;
  isProjectTrusted: boolean; diffStat?: string; diffPatch?: string; truncated?: boolean;
  workerOutput?: string; reportPath?: string; verifyRuns: readonly StepVerifyEntry[];
  signal?: AbortSignal; onActivity?: (label: string) => void; onMessage?: (msg: unknown) => void;
}

export function buildBlindReviewGoal(input: {
  step: Pick<StepState, "goal" | "acceptance" | "decisionHistory"> & Partial<Pick<StepState, "mode">>;
  diffStat?: string; diffPatch?: string; truncated?: boolean; workerOutput?: string; reportPath?: string;
  specPath?: string | null; verifyRuns: readonly StepVerifyEntry[];
}): string {
  const verifySummary = input.verifyRuns.length > 0
    ? input.verifyRuns.map((v) => `- ${v.id} [${v.command}] => exit ${v.exitCode}`).join("\n")
    : "- (no automated fastVerify commands configured)";
  const hasDiff = input.step.mode === "write" || Boolean(input.diffPatch?.trim());
  const sections = [
    "Independently audit the deliverable below against the original goal and workspace source material. You have NO prior worker conversation.",
    "Check all four dimensions as applicable: (1) factual & numerical accuracy (cross-check numbers, dates, amounts, IDs, citations against workspace files via `read`), (2) claims, reasoning & internal consistency (flag unsupported leaps, speculation stated as fact, or self-contradictions), (3) full coverage of acceptance criteria & confirmed human decisions (including format/language/scope rules), and (4) file diff correctness & safety when changes exist.",
    `Original goal:\n${input.step.goal}`,
  ];
  if (input.specPath) {
    sections.push(
      `Project intent spec: ${input.specPath} — if this deliverable affects project goals or user-visible behavior, \`read\` it (if indexed, only global invariants + relevant docs/spec/*.md) and verify alignment.`,
    );
  }
  if (input.step.acceptance?.length) {
    sections.push(
      `Acceptance criteria (verify every item against the deliverable and workspace files; FAIL if any required item is unmet):\n- ${input.step.acceptance.join("\n- ")}`,
    );
  }
  if (input.step.decisionHistory?.length) {
    const qa = input.step.decisionHistory.map((d, i) => `${i + 1}. Q: ${d.question}${d.options?.length ? ` [${d.options.join(" | ")}]` : ""} -> Answer: ${d.answer}`).join("\n");
    sections.push(`Confirmed human decisions during this step (verify the deliverable honors them):\n${qa}`);
  }
  if (input.workerOutput?.trim()) {
    const trimmed = input.workerOutput.trim();
    const cut = trimmed.length > MAX_INLINE_WORKER_OUTPUT_CHARS;
    const body = cut ? `${trimmed.slice(0, MAX_INLINE_WORKER_OUTPUT_CHARS)}\n…(truncated)` : trimmed;
    const pathHint = cut && input.reportPath ? `\nNOTE: Full worker report saved at ${input.reportPath}; use \`read\` to inspect omitted details.` : "";
    sections.push(`Worker deliverable / report:${pathHint}\n~~~~\n${body}\n~~~~`);
  }
  if (input.verifyRuns.length > 0 || hasDiff) sections.push(`Automated checks:\n${verifySummary}`);
  if (hasDiff) {
    const truncNote = input.truncated
      ? "\nNOTE: The inline diff patch was truncated. Use `read` to inspect any omitted changed files listed in Diff summary."
      : "";
    sections.push(
      `Diff summary:\n${input.diffStat || "(no stat)"}${truncNote}`,
      `Diff patch:\n~~~~diff\n${input.diffPatch ?? ""}\n~~~~`,
    );
  }
  sections.push(
    "Respond strictly with either:\nVERDICT: PASS\n(1 sentence summary)\n\nOR:\nVERDICT: FAIL\n- <concrete factual/numerical error, logic contradiction, unmet acceptance item, or code/data defect with exact evidence or file:line>",
    "Do NOT block on minor phrasing or style preferences.",
  );
  return sections.join("\n\n");
}

export async function runBlindReview(input: RunBlindReviewInput): Promise<{ result: StepReviewResult; usage: UsageSummary; infraError?: boolean }> {
  const specPath = findProjectSpecPath(input.workDir);
  const reviewStep: StepState = {
    id: `${input.step.id}-review`, title: `${input.step.title} 独立复核`, goal: buildBlindReviewGoal({ ...input, specPath }),
    mode: "read", dependsOn: [], join: "all", agent: "reviewer",
    instructions: "You are a zero-history independent reviewer. Verify facts, numbers, reasoning, acceptance criteria, and any file diffs directly against the deliverable and workspace files. Only flag concrete defects grounded in evidence.",
    status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0,
  };
  const turn = await executeStepTurn({
    pi: input.pi, hostCtx: input.hostCtx, settings: input.settings, step: reviewStep, workDir: input.workDir,
    repoRoot: input.repoRoot, launchCwd: input.launchCwd, isProjectTrusted: input.isProjectTrusted,
    noContextFiles: true, projectAgentOnly: true, upstreamSummaries: [],
    signal: input.signal, onActivity: input.onActivity, onMessage: input.onMessage,
  });
  if (turn.outcome !== "done") {
    return {
      result: { passed: false, verdict: `独立复核未完成 (${turn.outcome})`, issues: [turn.error ?? `Review ended with ${turn.outcome}`] },
      usage: turn.usage, infraError: true,
    };
  }
  return { result: parseBlindReviewVerdict(turn.assistantText), usage: turn.usage };
}
