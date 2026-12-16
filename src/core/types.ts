export const RAILS_MODES = ["off", "assist", "strict_coordinator"] as const;
export type RailsMode = (typeof RAILS_MODES)[number];
export const RIGOR_MODES = ["fast", "balanced", "strict"] as const;
export type RigorMode = (typeof RIGOR_MODES)[number];
export const TEMPLATE_NAMES = ["implement", "action", "investigate", "refactor", "swarm_explore"] as const;
export type TemplateName = (typeof TEMPLATE_NAMES)[number];
export type StepMode = "read" | "check" | "action" | "write";
export type WorkspaceDriverKind = "git" | "native_cow";
export type JoinPolicy = "all" | "first_pass";
export type ApplyMode = "auto" | "confirm";
export type StepStatus = "pending" | "running" | "paused" | "passed" | "failed" | "waiting_decision" | "cancelled" | "skipped";
export type RunStatus = "running" | "verifying" | "applying" | "paused" | "waiting_decision" | "ready_to_apply" | "completed" | "applied" | "apply_failed" | "failed" | "cancelled";
export type ActionRetry = "auto" | "hold";
export interface RailsSettings { actionRetry: ActionRetry; mode: RailsMode; rigor: RigorMode; brainModel: string; workerModel: string; maxCostUsd: number; }
export interface RigorPolicy { maxRepairRounds: number; blindReviewMode: "auto" | "always"; escalateAfterFailures: number; loopGuardRepeatThreshold: number; }
export interface StepInput {
  id: string; title: string; goal: string; mode: StepMode; dependsOn?: string[]; join?: JoinPolicy;
  agent?: string; instructions?: string; model?: string; acceptance?: string[]; verify?: string[];
  useSkills?: string[]; requiredTools?: string[];
  handoff?: { acceptance?: string[]; verify?: string[] };
  review?: boolean; retryable?: boolean;
}
export interface StepDecisionRequest {
  question: string; options?: string[]; askedAt: number; kind?: "unconfirmed_action"; timing?: "now" | "batch";
}
export interface StepDecisionRecord extends Partial<StepDecisionRequest> { question: string; answer: string; answeredAt: number; }
export interface StepVerifyEntry { id: string; command: string; exitCode: number; outputTail?: string; }
export interface StepReviewResult { passed: boolean; verdict: string; issues: string[]; unverified?: string[]; }
export interface StepArtifacts { visual?: string[]; media3d?: string[]; }
export interface PendingReviewState {
  output: string; commitSha?: string; baseCommit?: string; verifiedConfigHash?: string;
  newIgnored?: readonly string[];
  verifyRuns?: StepVerifyEntry[]; retriesUsed: number; verified?: boolean;
}
export interface ActionCallLedger { unmatched?: boolean; inFlight: string[]; failedCalls: string[]; succeededCalls: number; seq: number; }
export interface UsageSummary { inputTokens: number; outputTokens: number; costUsd: number; }
export interface ConflictSources { merged: string[]; incoming: string; }
export interface StepState extends StepInput {
  dependsOn: string[]; join: JoinPolicy; status: StepStatus; attempt: number;
  method?: { source?: string; profile: string; output?: unknown; skills: { name: string; path: string; message: string }[] };
  basis?: { brief: string; files: { path: string; sha256?: string }[] };
  repair?: { feedback: string; round: number; draft?: string };
  worktreePath?: string; branchName?: string; baseCommit?: string; commitSha?: string;
  verifiedCommitSha?: string; verifiedConfigHash?: string; changedFiles: string[];
  summary?: string; reportPath?: string; reportSha256?: string; reportToc?: string[]; artifacts?: StepArtifacts;
  conflictSources?: ConflictSources; originalDependsOn?: string[];
  error?: string; conflictFiles?: string[]; baselineIgnoredFiles?: string[];
  omittedFiles?: string[]; incompleteSeal?: boolean;
  receiptResolution?: "completed" | "failed";
  decision?: StepDecisionRequest; answer?: string; decisionHistory?: StepDecisionRecord[];
  agentHubId?: string; verifyRuns: StepVerifyEntry[]; reviewResult?: StepReviewResult;
  supersededByFirstPass?: boolean; winnerStepId?: string; allowConflictWorktree?: boolean;
  pausedByBudget?: boolean; pendingReview?: PendingReviewState; priorReceipt?: string;
  receiptPath?: string; actionLedger?: ActionCallLedger; blockedByReceipt?: string;
  hadExternalSideEffect?: boolean; externalOutcomeUnconfirmed?: boolean; lastExternalFailed?: boolean;
  spentUsd: number; startedAt?: number; finishedAt?: number;
}
export interface RunState {
  schemaVersion?: number; revision?: number; ownerPid?: number; sessionId?: string;
  runId: string; cwd: string; launchCwd?: string; goal: string; context?: string; userBrief?: string; userBriefPath?: string;
  reportInputs?: Record<string, string>;
  acceptance?: string[]; verify?: string[]; template?: TemplateName; isGitRepo: boolean;
  gitBaseline?: string; workspaceDriver?: WorkspaceDriverKind; workspaceCacheDir?: string; scopeDir?: string; isCowVolume?: boolean;
  baseCommit?: string; candidateCommit?: string; verifiedCandidateCommit?: string; verifiedConfigHash?: string;
  conflictSources?: ConflictSources;
  candidateWorktree?: string; candidateBranch?: string; status: RunStatus;
  budgetPaused?: boolean; budgetStopped?: boolean; steps: StepState[];
  spentUsd: number; maxCostUsd: number; rigor: RigorMode; createdAt: number; updatedAt: number;
  summary?: string; integratedReview?: StepReviewResult; pendingIntegratedReview?: PendingReviewState;
  error?: string; appliedFiles?: string[]; integratedVerifyRuns?: StepVerifyEntry[];
  applyMode?: ApplyMode; autoApplySession?: string; autoApplyFiles?: string[]; undone?: boolean; autoApplied?: boolean; autoApplyHoldReason?: string;
  sensitivePreviewSig?: string;
}
