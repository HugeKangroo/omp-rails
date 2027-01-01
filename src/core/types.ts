export const RAILS_MODES = ["off", "rails", "native_prompt", "strict_coordinator"] as const;
export type RailsMode = (typeof RAILS_MODES)[number];
export const HARNESS_TOOL_NAMES = ["dag_run", "dag_control", "dag_apply", "project_audit"] as const;
export const HARNESS_TOOL_SET = new Set<string>(HARNESS_TOOL_NAMES);
export const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
export const isGuidedMode = (mode: RailsMode): boolean => mode === "rails" || mode === "native_prompt";
export const usesRailsPrompt = (mode: RailsMode): boolean => mode === "rails" || mode === "strict_coordinator";
export const RIGOR_MODES = ["fast", "balanced", "strict"] as const;
export type RigorMode = (typeof RIGOR_MODES)[number];
export const TEMPLATE_NAMES = ["implement", "action", "investigate", "refactor", "swarm_explore"] as const;
export type TemplateName = (typeof TEMPLATE_NAMES)[number];
export type StepMode = "read" | "check" | "action" | "write";
export type StepKind = "step" | "replan";
export interface StepWhenCondition { step: string; path?: string; equals?: unknown; notEquals?: unknown; in?: unknown[]; exists?: boolean; }
export type FsCapability = "none" | "read" | "write";
export type ExecCapability = "none" | "probe_or_verify" | "full";
export type ExternalCapability = "none" | "read_only" | "mutating";
export type LocalUriAccess = "none" | "read_shared" | "write_flow";
export type AllowedAgentsSpec = string[] | "read_only" | "*";
export interface CapabilityGrant {
  fs: FsCapability; writablePaths?: string[]; writablePathLayers?: string[][]; immutablePaths?: string[]; deniedPaths?: string[];
  externalPaths?: { read?: string[]; write?: string[] };
  uris?: { local?: LocalUriAccess; ssh?: { read?: string[]; write?: string[] } };
  exec: ExecCapability; external: ExternalCapability; oneShotIrreversible?: boolean;
  tools?: { allow?: string[]; deny?: string[]; mcpServers?: string[]; allowMutatingMcp?: boolean };
  delegate?: { maxDepth: 0 | 1 | 2; maxConcurrency?: number; allowedAgents?: AllowedAgentsSpec };
}
export type CapabilityGrantOverride = Partial<CapabilityGrant>;
export type WorkspaceDriverKind = "ovnfs" | "git";
export type DeliveryPolicy = "merge" | "select";
export type JoinPolicy = "all" | "settled";
export type ApplyMode = "auto" | "confirm";
type StepStatus = "pending" | "running" | "paused" | "passed" | "failed" | "waiting_decision" | "cancelled" | "skipped";
export type RunStatus = "running" | "verifying" | "applying" | "paused" | "waiting_decision" | "ready_to_apply" | "completed" | "applied" | "apply_failed" | "failed" | "cancelled";
export const PARALLELISM_MODES = ["auto", "25%", "50%", "75%", "100%", "calibrate"] as const;
export type ParallelismMode = (typeof PARALLELISM_MODES)[number];
export type ActionRetry = "auto" | "hold";
export interface RailsSettings { actionRetry: ActionRetry; mode: RailsMode; rigor: RigorMode; brainModel: string; workerModel: string; parallelism?: ParallelismMode; }
export interface RigorPolicy { maxRepairRounds: number; blindReviewMode: "auto" | "always"; escalateAfterFailures: number; }
export interface StepInput {
  id: string; title: string; goal: string; mode?: StepMode; kind?: StepKind; when?: StepWhenCondition;
  grant?: CapabilityGrantOverride; output?: unknown; workflowz?: string[]; workflows?: string[]; dependsOn?: string[]; join?: JoinPolicy;
  agent?: string; instructions?: string; model?: string; acceptance?: string[]; verify?: string[];
  useSkills?: string[]; requiredTools?: string[];
  handoff?: { acceptance?: string[]; verify?: string[] };
  review?: boolean; retryable?: boolean;
}
export interface StepDecisionRequest { question: string; context?: string; interruptedCall?: string; options?: string[]; askedAt: number; kind?: "unconfirmed_action"; timing?: "now" | "batch"; }
interface StepDecisionRecord extends Partial<StepDecisionRequest> { question: string; answer: string; answeredAt: number; }
export interface StepVerifyEntry { id: string; command: string; exitCode: number; outputTail?: string; }
export interface StepReviewResult { passed: boolean; revise?: boolean; verdict: string; issues: string[]; unverified?: string[]; }
export interface StepArtifacts { visual?: string[]; media3d?: string[]; }
export interface PendingReviewState {
  output: string; commitSha?: string; baseCommit?: string; verifiedConfigHash?: string;
  verifyRuns?: StepVerifyEntry[]; newIgnored?: string[]; retriesUsed: number; verified?: boolean;
}
interface ActionCallLedger { unmatched?: boolean; inFlight: string[]; inFlightTargets?: Record<string, string>; failedCalls: string[]; succeededCalls: number; seq: number; }
export interface UsageSummary { inputTokens: number; outputTokens: number; costUsd: number; }
export interface ConflictSources { merged: string[]; incoming: string; }
export interface RecentDeliveryAnchor { runId: string; goal: string; status: "completed" | "applied"; summary: string; appliedCount?: number; reportDir?: string; finishedAt: number; }
export interface RepairRoundRecord { issueCount: number; issueKeys: string[]; tried?: string; zeroChange?: boolean; }
export type RepairFailureKind = "verify" | "review" | "other";
interface StepRepairState {
  feedback: string; round: number; draft?: string; draftPath?: string;
  history?: RepairRoundRecord[]; lastFailureKind?: RepairFailureKind; lastOutputHash?: string;
}
export interface StepState extends StepInput {
  mode: StepMode; dependsOn: string[]; join: JoinPolicy; status: StepStatus; attempt: number; basisBrief?: string;
  method?: { source?: string; output?: unknown; skills: Array<{ name: string; path: string }> };
  structuredOutput?: unknown;
  repair?: StepRepairState; worktreePath?: string; branchName?: string; baseCommit?: string; commitSha?: string;
  verifiedCommitSha?: string; verifiedConfigHash?: string; changedFiles: string[];
  baselineIgnoredFiles?: string[]; omittedFiles?: string[];
  summary?: string; reportPath?: string; artifacts?: StepArtifacts;
  conflictSources?: ConflictSources; originalDependsOn?: string[]; skippedByWhen?: boolean; error?: string; conflictFiles?: string[];
  decision?: StepDecisionRequest; answer?: string; decisionHistory?: StepDecisionRecord[]; steerNotes?: string[];
  agentHubId?: string; verifyRuns: StepVerifyEntry[]; reviewResult?: StepReviewResult; allowConflictWorktree?: boolean;
  pendingReview?: PendingReviewState; modelFallbackNote?: string; priorReceipt?: string;
  receiptPath?: string; actionLedger?: ActionCallLedger; blockedByReceipt?: string;
  hadExternalSideEffect?: boolean; externalOutcomeUnconfirmed?: boolean; lastExternalFailed?: boolean;
  spentUsd: number; startedAt?: number; finishedAt?: number;
}
export interface RunState {
  schemaVersion?: number; revision?: number; ownerPid?: number; sessionId?: string;
  runId: string; cwd: string; launchCwd?: string; goal: string; context?: string; userBrief?: string; userBriefPath?: string;
  contractUri?: string; localArtifactsDir?: string; authorizedProtectedPaths?: string[];
  acceptance?: string[]; verify?: string[]; template?: TemplateName; isGitRepo: boolean;
  gitBaseline?: string; workspaceDriver?: WorkspaceDriverKind; workspaceCacheDir?: string; scopeDir?: string;
  baseCommit?: string; candidateCommit?: string; verifiedCandidateCommit?: string; verifiedConfigHash?: string;
  conflictSources?: ConflictSources; candidateWorktree?: string; candidateBranch?: string; status: RunStatus;
  interrupted?: boolean; modelFallbackNote?: string; workspaceFallbackNote?: string; steps: StepState[];
  spentUsd: number; rigor: RigorMode; createdAt: number; updatedAt: number;
  summary?: string; integratedReview?: StepReviewResult; pendingIntegratedReview?: PendingReviewState;
  integratedRepairRounds?: number;
  error?: string; appliedFiles?: string[]; integratedVerifyRuns?: StepVerifyEntry[];
  applyMode?: ApplyMode; autoApplySession?: string; undone?: boolean; autoApplied?: boolean; autoApplyHoldReason?: string; autoApplyHoldKind?: "confirm" | "conflict"; autoResumedTurn?: number;
  deliveryPolicy?: DeliveryPolicy; selectedWinnerStepId?: string; maxConcurrency?: number; immutablePaths?: string[];
  previewedCandidateSig?: string; recentDeliveries?: RecentDeliveryAnchor[]; grant?: CapabilityGrantOverride;
  flowName?: string; replanCount?: number;
}
