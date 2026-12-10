import { isGovernanceSensitivePath } from "../core/doc-governance.ts";
import { getRigorPolicy } from "../core/settings.ts";
import type { EnhanceSettings, StepReviewResult, StepState, StepVerifyEntry, UsageSummary } from "../core/types.ts";
import { executeStepTurn } from "./step-executor.ts";

export function shouldTriggerBlindReview(input: {
  settings: EnhanceSettings;
  step: StepState;
  changedFiles: readonly string[];
}): boolean {
  if (input.step.mode !== "write" || input.changedFiles.length === 0) return false;
  if (input.step.review === false) return false;
  if (input.step.review === true) return true;
  const policy = getRigorPolicy(input.settings.rigor);
  if (policy.blindReviewMode === "always") return true;
  if (input.changedFiles.some((f) => isGovernanceSensitivePath(f))) return true;
  return input.settings.rigor === "balanced" && input.changedFiles.length >= 3;
}

export function parseBlindReviewVerdict(rawText: string): StepReviewResult {
  const text = rawText.trim();
  if (!text) {
    return { passed: false, verdict: "盲审未输出明确结论", issues: ["Empty blind review output"] };
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const verdictLine = lines.find((l) => /^(?:VERDICT\s*:\s*)?(?:PASS|FAIL|ISSUES?)\b/i.test(l)) ?? lines[0]!;
  const isPass = /^(?:VERDICT\s*:\s*)?PASS\b/i.test(verdictLine) && !/\bFAIL\b/i.test(verdictLine);
  const issues = lines
    .filter((l) => /^[-*•]\s+/.test(l) || /^\d+\.\s+/.test(l))
    .map((l) => l.replace(/^(?:[-*•]|\d+\.)\s+/, "").trim())
    .filter(Boolean);

  if (isPass) {
    return { passed: true, verdict: verdictLine, issues: [] };
  }
  return {
    passed: false,
    verdict: verdictLine,
    issues: issues.length > 0 ? issues : [text.slice(0, 400)],
  };
}

export interface RunBlindReviewInput {
  pi: any;
  hostCtx: any;
  settings: EnhanceSettings;
  step: StepState;
  workDir: string;
  repoRoot: string;
  isProjectTrusted: boolean;
  diffStat: string;
  diffPatch: string;
  verifyRuns: readonly StepVerifyEntry[];
  signal?: AbortSignal;
  onActivity?: (label: string) => void;
  onMessage?: (msg: unknown) => void;
}

export async function runBlindReview(input: RunBlindReviewInput): Promise<{ result: StepReviewResult; usage: UsageSummary }> {
  const verifySummary = input.verifyRuns.length > 0
    ? input.verifyRuns.map((v) => `- ${v.id} [${v.command}] => exit ${v.exitCode}`).join("\n")
    : "- (no automated fastVerify commands configured)";

  const reviewStep: StepState = {
    id: `${input.step.id}-review`,
    title: `${input.step.title} 独立复核`,
    goal: [
      `Independently review the diff below against the original step goal. You have NO prior worker conversation.`,
      `Original goal:\n${input.step.goal}`,
      `Automated checks:\n${verifySummary}`,
      `Diff summary:\n${input.diffStat || "(no stat)"}`,
      `Diff patch:\n\`\`\`diff\n${input.diffPatch}\n\`\`\``,
      `Respond strictly with either:\nVERDICT: PASS\n(1 sentence summary)\n\nOR:\nVERDICT: FAIL\n- <concrete bug, regression, missing requirement, or security/data defect with file:line>`,
      `Do NOT block on minor style preferences.`,
    ].join("\n\n"),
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
    isProjectTrusted: input.isProjectTrusted,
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
    };
  }
  return { result: parseBlindReviewVerdict(turn.assistantText), usage: turn.usage };
}
