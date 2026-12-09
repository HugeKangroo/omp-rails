export * from "./graph-types.ts";
import type { CheckAssertionSpec, FlowLeaseMode, NodeKind, RoleWorkflowSpec } from "./graph-types.ts";

export type RoleSource = "project" | "global" | "builtin";
export const ROLE_THINKING_LEVELS = ["inherit", "off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"] as const;
export type RoleThinkingLevel = (typeof ROLE_THINKING_LEVELS)[number];
export const RIGOR_MODES = ["fast", "balanced", "strict"] as const;
export type RigorMode = (typeof RIGOR_MODES)[number];
export type FlowRoutingMode = "ask" | "auto" | "manual";
export type SoloBlindCritiqueMode = "auto" | "always" | "off";
export type SoloExtensionInheritMode = "off" | "safe_inherit";

export interface SoloHarnessSpec {
  executionMode: "autonomous" | "explicit_phases";
  inheritance: {
    contextFiles: boolean;
    mcp: "trusted_only" | "off";
    extensions: SoloExtensionInheritMode;
    memory: "isolated" | "inherit";
  };
  localSwarm: {
    enabled: boolean;
    allowSameRoleFork: boolean;
    maxFanout: number;
    maxBatches: number;
    maxNestingDepth: number;
    joinPolicies: ReadonlyArray<"all" | "any" | "judge">;
  };
  blindCritique: {
    mode: "auto_by_risk" | "always" | "off" | "delegated_to_outer_army";
    maxRounds: number;
  };
}

export interface EnhanceSettings {
  defaultRole: string | null; rigor?: RigorMode; showStatusBar: boolean; supervisorEnabled: boolean; supervisorModel: string;
  supervisorThinking: RoleThinkingLevel; supervisorInitialDelaySec: number; flowMaxRepairRounds: number; flowRoutingMode: FlowRoutingMode;
  brainModel?: string; workerModel?: string; escalateToBrainAfterFailures?: number; enabledPacks?: string[];
  flowMaxCostUsd?: number; flowMaxWallClockSec?: number;
  soloBlindCritiqueMode?: SoloBlindCritiqueMode; inheritSafeExtensions?: boolean;
}

export const ROLE_CAPABILITIES = ["fs_read", "web_read", "ui_interact", "subagent_read", "fs_write", "exec", "state_mutate", "mcp"] as const;
export type RoleCapability = (typeof ROLE_CAPABILITIES)[number];

export interface HostToolMeta {
  name: string; readOnlyHint?: boolean; destructiveHint?: boolean;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}
export interface RolePermissions {
  /** Host-only scope inherited by blind reviewers and their delegates. */
  transcriptScope?: "none";
  /** Host-only exact workspace-relative paths unlocked by explicit user breakpoint authorization. */
  grantedPaths?: string[];
  capabilities?: RoleCapability[]; tools?: string[]; denyTools?: string[];
  writable?: string[]; protected?: string[]; dispatch?: boolean; mcp?: boolean;
}
export interface ExpectedCoverageSpec {
  filePath: string; arrayPath?: string; keyField: string; requiredKeys: Array<string | number>; label?: string;
}
export interface EvidenceContractSpec {
  filePath?: string; expectedCountField?: string; actualCountField?: string; cursorField?: string;
  hasMoreField?: string; checkStatusField?: string; incompleteStatusValues?: string[]; missingArrayField?: string;
}
export interface RoleExitSpec {
  requireToolEvidence: boolean; requiredTools?: string[]; requiredArtifacts?: string[]; requiredChecks?: string[];
  expectedCoverage?: ExpectedCoverageSpec[]; evidenceContracts?: EvidenceContractSpec[]; checkAssertions?: CheckAssertionSpec[];
  requireTestExecution?: boolean; requireCommandVerification?: boolean; requireAlgoDeliverables?: boolean; criteria: string[];
}
export type RoleTier = "brain" | "worker";
export interface RoleSpec {
  id: string; name: string; description: string; model?: "inherit" | (string & {}); thinking?: RoleThinkingLevel;
  internal?: boolean; pack?: string; tier?: RoleTier; independentVerification?: boolean;
  stance: string; method: string[]; permissions: RolePermissions; exit: RoleExitSpec;
  workflow?: RoleWorkflowSpec; source: RoleSource; filePath: string; contentSha256: string;
}
export interface RoleLoadDiagnostic { roleId?: string; filePath: string; source: RoleSource; error: string }
export type MandateStatus = "active" | "completed" | "archived";

export interface StageDraftEntry { acceptance: string[]; constraints: string[]; authorRole: string; nodeId?: string; reason?: string; updatedAt: string }
export interface StageDraftHistoryEntry { draftRev: number; authorRole: string; nodeId?: string; acceptance: string[]; constraints: string[]; reason?: string; droppedAcceptance?: string[]; updatedAt: string }
export interface MandateStageDraft {
  acceptance: string[]; constraints: string[]; authorRole: string; baseRev: number; draftRev: number;
  reason?: string; updatedAt: string; entries?: Record<string, StageDraftEntry>; history?: StageDraftHistoryEntry[];
}
export interface Mandate {
  id: string; rev: number; goal: string; userPrompt?: string; constraints: string[]; acceptance: string[];
  stageDraft?: MandateStageDraft | null; expectedCoverage?: ExpectedCoverageSpec[]; evidenceContracts?: EvidenceContractSpec[];
  checkAssertions?: CheckAssertionSpec[];
  status: MandateStatus; sessionId?: string | null; flowId?: string | null; createdAt: string; updatedAt: string;
}
export interface MandateRevisionRecord {
  mandateId: string; rev: number; requestId?: string | null; baseRev?: number | null; sourceSessionId?: string | null; sourceMessageId?: string | null;
  changedFields: string[]; goal: string; constraints: string[]; acceptance: string[]; userPrompt?: string;
  expectedCoverage?: ExpectedCoverageSpec[]; evidenceContracts?: EvidenceContractSpec[]; checkAssertions?: CheckAssertionSpec[]; createdAt: string;
}
export type PendingInputClassification = "pending" | "revision" | "supplement" | "pause" | "cancel" | "query" | "separate_order" | "ambiguous";
export type PendingInputStatus = "pending" | "resolved" | "dismissed";
export interface PendingFlowUserInput {
  inputId: string; flowId: string; sessionId: string; text: string;
  classification: PendingInputClassification; status: PendingInputStatus; createdAt: string; resolvedAt?: string | null;
}
export type EpistemicKind = "fact" | "hypothesis" | "inquiry" | "decision";
export type EpistemicStatus = "open" | "verified" | "falsified" | "deferred";
export interface EpistemicItem {
  id: string; mandateId: string; mandateRev?: number; kind: EpistemicKind; statement: string;
  evidenceRef: string | null; verificationPlan: string | null; status: EpistemicStatus; createdAt: string;
}
export type ArtifactRole = "input" | "inspected" | "changed" | "test" | "report" | "metrics";
export type ArtifactDigestKind = "sha256" | "stat_fingerprint" | "symlink";
export interface ArtifactRecord { path: string; sha256: string; byteSize: number; role: ArtifactRole; digestKind?: ArtifactDigestKind }
export type ExternalSourceKind = "search" | "page_read" | "http_fetch";
export interface ExternalSourceRecord {
  section?: string;
  url: string; canonicalUrl?: string; accessedAt: string; toolCallId: string; toolName: string; kind: ExternalSourceKind;
  bodyChars?: number; thinContent?: boolean; query?: string; truncated?: boolean; shownLineStart?: number; shownLineEnd?: number; totalLines?: number;
}
export type VerifiedFactBasis = "verified_source" | "executor_inference";
export interface VerifiedFact { claim: string; evidenceRef: string; basis?: VerifiedFactBasis; impact?: string }
export interface UsageSummary { inputTokens: number; outputTokens: number; costUsd: number }
export interface VerificationEvidenceRecord {
  metrics?: Record<string, number>;
  command: string; exitCode: number; outputSnippet: string; testedTreeFingerprint: string; toolCallId: string; stageId?: string; testedCommitSha?: string;
}
export type EscalationTarget = "coordinator" | "user";
export type HandoffVerdict = "ready" | "needs_input" | "rejected" | "blocked";
export type ReworkCategory = "goal_revision" | "artifact_fix" | "rubric_revision";
export type VerificationCheckStatus = "pending" | "passed" | "failed";
export interface VerificationCheckItem {
  id: string; label?: string; status: VerificationCheckStatus; artifactPath?: string; artifactSha256?: string;
  evidenceRef?: string; detail?: string; source?: "structured" | "legacy"; verifierId?: string; scenario?: string;
  inputDigests?: Record<string, string>; supersedesCheckId?: string;
  judge?: "measured" | "reviewed" | "self_reported"; observedValue?: string | number | boolean; expectedRule?: string;
}
export interface VerificationScope { checked: string[]; unchecked?: string[]; environmentGaps?: string[]; checks?: VerificationCheckItem[] }
export interface InspectedArtifactRef { path: string; sha256: string; storedPath?: string }
export interface ConsultationSampleProvenance {
  samplePath: string; sampleSha256: string; sourcePath: string; sourceSha256: string; method: "direct_read" | "pixel_match" | "derived"; mae?: number;
}
export interface ConsultationLocalChecklist { acceptance: string[]; constraints: string[] }
export interface ConsultationRecord {
  targetRole: string; handoffId?: string; workPackageId?: string; replacesPackageId?: string; receiptId?: string; verdict: string; inspectedPaths: string[];
  inspectedFiles?: InspectedArtifactRef[]; sourceArtifacts?: InspectedArtifactRef[]; sampleProvenance?: ConsultationSampleProvenance[];
  localChecklist?: ConsultationLocalChecklist; observations?: string[]; uncoveredItems?: string[]; verificationChecks?: VerificationCheckItem[]; returnedAt: string;
}
export interface HandoffEnvelope {
  winnerNodeId?: string;
  stageId?: string; isConsultationRequest?: boolean;
  id: string; mandateId: string; mandateRev: number; parentHandoffId: string | null;
  fromRole: string; nodeId?: string; isGateHandoff?: boolean; isIndependentVerifier?: boolean;
  toTarget: "user" | string; verdict: HandoffVerdict; summary: string;
  artifacts: ArtifactRecord[]; deletedFiles?: string[]; verifiedFacts: VerifiedFact[]; externalSources?: ExternalSourceRecord[];
  verificationEvidence?: VerificationEvidenceRecord[]; verificationScope?: VerificationScope; reworkCategory?: ReworkCategory;
  consultations?: ConsultationRecord[]; openRisks: string[]; questionsForUser?: string[]; escalationTarget?: EscalationTarget; feedbackForUpstream: string | null;
  observedUsage: UsageSummary | null; transcriptPath?: string; createdAt: string;
}
export const isGateEnvelope = (env: Pick<HandoffEnvelope, "id" | "isGateHandoff">): boolean =>
  Boolean(env.isGateHandoff) || env.id.startsWith("ho-gate-");

// Plain digests identify observed content. A one-sided filesystem sample
// supports drift detection only, never proof that the reader saw that version.
export type ReadDigest = string | { snapshot: string; coverage?: import("./read-coverage.ts").ReadRange };
export interface ObservedToolCall {
  observationSignals?: string[];
  metrics?: Record<string, number>;
  toolCallId: string; toolName: string; isError: boolean; touchedPaths: string[]; timestamp: string;
  executionOutcome?: "ok" | "error" | "not_executed" | "unknown";
  summary?: string; command?: string; jobId?: string; exitCode?: number | null; outputSnippet?: string;
  outputTail?: string; outputShowedFailure?: boolean;
  externalSources?: ExternalSourceRecord[]; isBackgroundLaunch?: boolean; stageId?: string; testedTreeFingerprint?: string;
  subagentRole?: string; subagentSummary?: string; writtenDigests?: Record<string, string | null>; readDigests?: Record<string, ReadDigest>;
  truncated?: boolean; shownLineStart?: number; shownLineEnd?: number; totalLines?: number;
}

export interface RoomEntry {
  id: string; side: "left" | "right"; speaker: string; target?: string; badge?: string;
  tone?: "info" | "success" | "warning" | "error"; text: string; timestamp: string; stageId?: string;
}

export type FlowStageStatus =
  | "running" | "ready" | "needs_input" | "rejected" | "blocked"
  | "host_error" | "missing_handoff" | "failed" | "violation" | "aborted";

export interface FlowStageTrace {
  stageId: string; nodeId?: string; nodeKind?: NodeKind; roleId: string; roleName: string;
  round: number; status: FlowStageStatus; hostError?: string | null; modelLabel: string;
  worktreePath?: string | null; sessionReused?: boolean; modelSwitches?: string[]; transcriptPath?: string;
  startedAt: string; endedAt: string | null; activeTool: string | null;
  calls: ObservedToolCall[]; assistantText: string; envelope: HandoffEnvelope | null; notes: string[];
}

export type JobStatus = "cancelling" | "running" | "completed" | "failed" | "cancelled" | "unknown";
export type SupervisorAction = "continue" | "steer" | "abort";

export interface SupervisorDecision {
  action: SupervisorAction; reason: string; nextCheckSec: number; evidence?: string; steerMessage?: string;
  usage?: UsageSummary | null;
}
export interface SupervisorActiveTool {
  toolCallId: string; name: string; startedMs: number; elapsedSec: number; lastActivitySecAgo: number; summary: string;
}
export interface SupervisorCompletedError { toolCallId: string; name: string; endedMs: number; summary: string; }
export interface SupervisorActiveConsultation {
  targetRole: string; elapsedSec: number; childIdleSec: number; childCalls: number;
  childEvents?: number; lastChildActivity?: string;
}
export interface SupervisorPriorDecision { checkNumber: number; action: SupervisorAction; reason: string; }

export interface SupervisorPulse {
  targetKind: "job" | "role_session"; goal: string; checkNumber: number; elapsedSec: number;
  idleSec: number; deltaBytesOrCalls: number; deltaSummary: string;
  roleId?: string; readOnly?: boolean; allowedTools?: string[]; activeAsyncJobs?: number;
  activeTool?: SupervisorActiveTool | null; activeConsultation?: SupervisorActiveConsultation | null;
  lastCompletedError?: SupervisorCompletedError;
  observationSignals?: string[];
  priorDecisions?: SupervisorPriorDecision[];
}

export interface BackgroundJob {
  jobId: string; mandateId: string | null; mandateRev?: number | null; hypothesisId: string | null;
  idempotencyKey?: string | null; reused?: boolean; command: string; cwd: string;
  pid: number; pgid: number; ownerPid?: number | null; ownerStartToken?: string | null;
  processStartToken?: string | null; inputDigest?: string | null; executionTreeFingerprint?: string; terminalTreeFingerprint?: string;
  cancelRequestedAt?: string; logPath: string; exitFilePath: string; status: JobStatus; exitCode: number | null;
  startedAt: string; endedAt: string | null;
}

export interface FlowUserSteer {
  steerId?: string; seq?: number; text: string; targetRole?: string | null;
  source?: "user" | "coordinator"; evidenceRef?: string;
  replyTo?: { question: string; turnKey: string; at?: number; compatible?: string[] };
  createdAt: string; consumedAt?: string | null; consumedByStage?: string | null;
}

export type FlowRoomStatus =
  | "idle" | "running" | "waiting_input" | "interrupted" | "completed"
  | "blocked" | "violation" | "failed" | "cancelled";

export interface PersistedFlowCheckpoint {
  /** Read-only projection for summaries without machineStateJson. */
  blockedOrigin?: string;
  flowId: string; mandateId: string; goal: string; cwd?: string; roleChain: string[]; status: string;
  currentIndex: number; repairRound: number; lastHandoffId: string | null; maxRepairRounds: number;
  snapshotJson: string; updatedAt: string; ownerPid?: number | null; ownerStartToken?: string | null;
  leaseToken?: string | null; stateVersion?: number; nextStageSeq?: number; lastRejectionSig?: string | null;
  userSteers?: FlowUserSteer[]; graphSpecJson?: string | null; machineStateJson?: string | null;
  leaseMode?: FlowLeaseMode; hasPendingVerification?: boolean; verifiedSourceFlowId?: string | null;
  originSessionId?: string | null; reviserSessionIds?: string[];
  settledEventKey?: string | null; waitingQuestionKey?: string | null; waitingUserMsgCount?: number | null;
  waitingLastUserTurnKey?: string | null; waitingConsumedTurnKey?: string | null;
  cancelledFromStatus?: string | null;
}

export interface FlowStepResult { stepIndex: number; roleId: string; round: number; envelope: HandoffEnvelope; }

export interface FlowRunResult {
  netChangedFiles?: string[];
  mainWorkspaceModified?: boolean;
  status: "completed" | "waiting_input" | "interrupted" | "rejected_max_rounds" | "stagnated" | "blocked" | "failed" | "violation" | "aborted_by_supervisor" | "cancelled";
  cwd?: string; steps: FlowStepResult[]; finalEnvelope: HandoffEnvelope | null;
  mergedRef?: string | null; mergedCommitSha?: string | null; reason?: string;
}
