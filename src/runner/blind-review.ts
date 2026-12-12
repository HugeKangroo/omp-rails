import { collectGovernanceSymlinkRoots, findProjectSpecPath, isGovernanceSensitivePath, isPathSensitiveInDir } from "../core/doc-governance.ts";
import { getRigorPolicy } from "../core/settings.ts";
import type { RailsSettings, StepReviewResult, StepState, StepVerifyEntry, UsageSummary } from "../core/types.ts";
import { executeStepTurn } from "./step-executor.ts";

export function shouldTriggerBlindReview(input: {
  settings: RailsSettings;
  step: StepState;
  changedFiles: readonly string[];
  workDir?: string;
}): boolean {
  if (input.step.mode !== "write") return false;
  const policy = getRigorPolicy(input.settings.rigor);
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
  const allVerdicts = [...explicitMatches, ...standaloneMatches];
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
  pi: any;
  hostCtx: any;
  settings: RailsSettings;
  step: StepState;
  workDir: string;
  repoRoot: string;
  launchCwd?: string;
  isProjectTrusted: boolean;
  diffStat: string;
  diffPatch: string;
  truncated?: boolean;
  verifyRuns: readonly StepVerifyEntry[];
  signal?: AbortSignal;
  onActivity?: (label: string) => void;
  onMessage?: (msg: unknown) => void;
}

export function buildBlindReviewGoal(input: {
  step: Pick<StepState, "goal" | "acceptance" | "decisionHistory">;
  diffStat: string;
  diffPatch: string;
  truncated?: boolean;
  specPath?: string | null;
  verifyRuns: readonly StepVerifyEntry[];
}): string {
  const verifySummary = input.verifyRuns.length > 0
    ? input.verifyRuns.map((v) => `- ${v.id} [${v.command}] => exit ${v.exitCode}`).join("\n")
    : "- (no automated fastVerify commands configured)";
  const truncNote = input.truncated
    ? "\nNOTE: The inline diff patch was truncated. Use `read` to inspect any omitted changed files listed in Diff summary."
    : "";
  const sections = [
    "Independently review the diff below against the original step goal. You have NO prior worker conversation.",
    `Original goal:\n${input.step.goal}`,
  ];
  if (input.specPath) {
    sections.push(
      `Project intent spec: ${input.specPath} — if this diff changes user-visible behavior, \`read\` it (if indexed, only global invariants + relevant docs/spec/*.md) and verify goals/acceptance.`,
    );
  }
  if (input.step.acceptance?.length) {
    sections.push(
      `Acceptance criteria (check every item against the actual diff/files; FAIL if any required item is unmet):\n- ${input.step.acceptance.join("\n- ")}`,
    );
  }
  if (input.step.decisionHistory?.length) {
    const qa = input.step.decisionHistory.map((d, i) => `${i + 1}. Q: ${d.question}${d.options?.length ? ` [${d.options.join(" | ")}]` : ""} -> Answer: ${d.answer}`).join("\n");
    sections.push(`Confirmed human decisions during this step (verify the diff honors them):\n${qa}`);
  }
  sections.push(
    `Automated checks:\n${verifySummary}`,
    `Diff summary:\n${input.diffStat || "(no stat)"}${truncNote}`,
    `Diff patch:\n~~~~diff\n${input.diffPatch}\n~~~~`,
    "Respond strictly with either:\nVERDICT: PASS\n(1 sentence summary)\n\nOR:\nVERDICT: FAIL\n- <concrete bug, regression, missing requirement, or security/data defect with file:line>",
    "Do NOT block on minor style preferences.",
  );
  return sections.join("\n\n");
}

export async function runBlindReview(input: RunBlindReviewInput): Promise<{ result: StepReviewResult; usage: UsageSummary; infraError?: boolean }> {
  const specPath = findProjectSpecPath(input.workDir);
  const reviewStep: StepState = {
    id: `${input.step.id}-review`,
    title: `${input.step.title} 独立复核`,
    goal: buildBlindReviewGoal({ ...input, specPath }),
    mode: "read",
    dependsOn: [],
    join: "all",
    agent: "reviewer",
    instructions: "You are a zero-history independent reviewer. Only flag real correctness defects, missing requirements, or unsafe changes grounded in the actual diff and repository files.",
    status: "running",
    attempt: 1,
    changedFiles: [],
    verifyRuns: [],
    spentUsd: 0,
  };

  const turn = await executeStepTurn({
    pi: input.pi,
    hostCtx: input.hostCtx,
    settings: input.settings,
    step: reviewStep,
    workDir: input.workDir,
    repoRoot: input.repoRoot,
    launchCwd: input.launchCwd,
    isProjectTrusted: input.isProjectTrusted,
    noContextFiles: true,
    projectAgentOnly: true,
    upstreamSummaries: [],
    signal: input.signal,
    onActivity: input.onActivity,
    onMessage: input.onMessage,
  });

  if (turn.outcome !== "done") {
    return {
      result: {
        passed: false,
        verdict: `独立复核未完成 (${turn.outcome})`,
        issues: [turn.error ?? `Review ended with ${turn.outcome}`],
      },
      usage: turn.usage,
      infraError: true,
    };
  }
  return { result: parseBlindReviewVerdict(turn.assistantText), usage: turn.usage };
}
