import type {
  EscalationTarget, EvidenceContractSpec, ExpectedCoverageSpec, HandoffEnvelope, RoleSpec, UsageSummary,
  VerificationEvidenceRecord,
} from "./types.ts";

export type NodeKind = "role" | "gate" | "merge" | "human";
export type WorkspaceMode = "inherit" | "worktree";
export type SessionReuseMode = "fresh" | "reuse";
export type JoinStrategy = "all" | "any";
export type FlowLeaseMode = "read" | "write_main" | "write_worktree";
export type FlowPreset = "linear" | "fan_out_join" | "contract_parallel_verify" | "experiment_loop" | "interrogate" | "custom";
export type SessionResidency = "none" | "warm" | "disposed";
export type NodeStatus = "pending" | "ready" | "running" | "waiting_input" | "succeeded" | "blocked" | "violation" | "failed" | "skipped" | "cancelled";
export type FlowMachineStatus = "draft" | "running" | "waiting_input" | "interrupted" | "completed" | "blocked" | "stagnated" | "rejected_max_rounds" | "violation" | "aborted_by_supervisor" | "failed" | "cancelled";

export type AssertionOp = "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "contains" | "regex";
export interface CheckAssertionSpec {
  id: string; label?: string; command?: string; filePath?: string; field?: string;
  op: AssertionOp; value: number | string | boolean; required?: boolean;
}
export interface NodeBrief { owns: string; nonGoals?: string[]; acceptance: string[]; contextRefs?: string[] }
export interface GateNodeConfig { command: string; cwd?: string; timeoutSec?: number; expectExitCode?: number; parseJsonMetricsPath?: string; repairTargetNodeId?: string; assertions?: CheckAssertionSpec[]; optional?: boolean }
export interface MergeNodeConfig { sourceNodeIds: string[]; landingMode?: "apply" | "branch_preview"; conflictPolicy?: "spawn_resolver" | "ask_human" | "fail"; resolverRoleId?: string }
export function usesMergeResolver(merge: MergeNodeConfig | undefined): boolean {
  return !!merge && (merge.conflictPolicy ?? "spawn_resolver") === "spawn_resolver";
}
export function mergeResolverId(merge: MergeNodeConfig | undefined, hasRole: (id: string) => boolean): string | undefined {
  if (!merge || !usesMergeResolver(merge)) return undefined;
  return merge.resolverRoleId ?? ["dev", "worker"].find(hasRole);
}
export type HumanNodeMode = "approval" | "input";
export type HumanOptionAction = "proceed" | "hold" | "cancel";
export interface HumanNodeConfig { prompt: string; options?: string[]; allowFreeText?: boolean; mode?: HumanNodeMode; optionActions?: Record<string, HumanOptionAction> }

export interface FlowNodeSpec {
  id: string; title?: string; kind: NodeKind; role?: string; dependsOn: string[]; join?: JoinStrategy; brief?: NodeBrief | string;
  tools?: string[]; writableScope?: string[]; workspace?: WorkspaceMode; worktreeGroup?: string;
  sessionMode?: SessionReuseMode; sessionGroup?: string; parentGroupId?: string; spawnedByNodeId?: string; workPackageId?: string; phaseTools?: string[];
  delegatedPermissions?: RoleSpec["permissions"];
  lockedProtected?: string[]; requiredArtifacts?: string[]; requiredChecks?: string[];
  expectedCoverage?: ExpectedCoverageSpec[]; evidenceContracts?: EvidenceContractSpec[]; checkAssertions?: CheckAssertionSpec[];
  /** IDs projected from the launch Mandate, excluding rules independently declared by this node. */
  mandateAssertionIds?: string[];
  isWorkflowPhase?: boolean; isFinalWorkflowPhase?: boolean; localRepairBudget?: number;
  fallbackModels?: string[]; repairTargetNodeId?: string; maxAttempts?: number; stallTimeoutSec?: number; skipOnUpstreamFail?: boolean;
  gate?: GateNodeConfig; merge?: MergeNodeConfig; human?: HumanNodeConfig;
}
export const isWorkPackageNodeSpec = (node: Pick<FlowNodeSpec, "id" | "workPackageId">): boolean =>
  Boolean(node.workPackageId) || node.id.startsWith("wp-");
export interface FlowPolicies {
  maxConcurrency: number; maxRepairRounds: number; workspaceStrategy: "auto_worktree" | "strict_scope" | "inherit_only";
  pauseOnWaitingInput: "branch_only" | "whole_flow"; enableSessionReuse: boolean;
  escalationBrainModel?: string; escalateAfterFailures?: number;
  maxCostUsd?: number; maxWallClockSec?: number;
  soloBlindCritiqueMode?: "auto" | "always" | "off";
}
export const DEFAULT_FLOW_POLICIES: FlowPolicies = {
  maxConcurrency: 3, maxRepairRounds: 2, workspaceStrategy: "auto_worktree", pauseOnWaitingInput: "branch_only", enableSessionReuse: true,
};
export interface FlowGraphSpec { version: 1; goal: string; preset?: FlowPreset; deliveryNodeId?: string; nodes: FlowNodeSpec[]; policies: FlowPolicies }
export interface FlowGraphPatch { addNodes?: FlowNodeSpec[]; skipNodeIds?: string[]; rewireDeps?: Array<{ nodeId: string; dependsOn: string[] }> }
export type GraphValidationIssueCode =
  | "empty_graph" | "invalid_node_id" | "duplicate_node_id" | "missing_dep" | "cycle_detected" | "invalid_node_config"
  | "unknown_role" | "internal_role_forbidden" | "scope_violation" | "write_collision" | "invalid_repair_target"
  | "invalid_merge_source" | "worktree_requires_git" | "missing_merge_delivery";
export interface GraphValidationIssue { code: GraphValidationIssueCode; nodeId?: string; otherNodeId?: string; message: string }
export interface GraphValidationResult {
  ok: boolean; issues: GraphValidationIssue[]; waveByNode: Record<string, number>; waves: string[][];
  effectiveWorkspaceByNode: Record<string, WorkspaceMode>; hasWritableNodes: boolean; usesWorktree: boolean;
  leaseMode: FlowLeaseMode; normalizedSpec?: FlowGraphSpec;
}
export type FlowBoardKind = "brief" | "finding" | "handoff" | "user_steer" | "repair_feedback" | "gate_result" | "merge_result" | "system" | "done";
export interface FlowBoardEntry {
  seq?: number; eventId: string; flowId: string; nodeId?: string | null; kind: FlowBoardKind; speaker: string; target?: string | null;
  text: string; metadata?: Record<string, unknown>; createdAt: string; consumedAt?: string | null; consumedByNode?: string | null;
}
export type RoleWorkflowExitGateSpec = Pick<GateNodeConfig, "command" | "timeoutSec" | "expectExitCode" | "parseJsonMetricsPath" | "assertions">;
export interface RoleWorkflowPhaseSpec {
  id: string; title?: string; kind?: "role" | "gate" | "human"; dependsOn?: string[]; tools?: string[]; writable?: string[];
  expectedCoverage?: ExpectedCoverageSpec[]; evidenceContracts?: EvidenceContractSpec[]; checkAssertions?: CheckAssertionSpec[];
  lockProtected?: string[]; exitArtifacts?: string[]; requiredChecks?: string[]; exitGate?: RoleWorkflowExitGateSpec;
  repairTarget?: string; prompt?: string; brief?: string; options?: string[]; allowFreeText?: boolean; mode?: HumanNodeMode;
  optionActions?: Record<string, HumanOptionAction>; maxAttempts?: number; fallbackModels?: string[];
}
export interface RoleWorkflowSpec { session?: "reuse" | "fresh"; repairEntry?: string; deliveryPhase?: string; maxRepairRounds?: number; phases: RoleWorkflowPhaseSpec[] }

export interface ResolutionPublication { tree: string; createdAt: string; handoff: HandoffEnvelope }
export interface MergeConflict {
  markerWidths?: Record<string, number>;
  worktreePath: string; conflicts: string[]; head: string; other: string; indexDigest: string;
}
export const PROXY_BASES = ["user_mandate", "workspace_file", "prior_handoff"] as const;
export interface ProxyAnswerEvidence {
  proxyBasis: typeof PROXY_BASES[number]; evidenceRef: string;
  mandateRev?: number; quoteField?: "goal" | "constraints" | "acceptance" | "userPrompt" | "currentBranch";
}

export interface FlowNodeRuntime {
  proxyAnswerCount?: number;
  pendingConflict?: MergeConflict;
  resolution?: MergeConflict & { mergeId: string; publication?: ResolutionPublication };
  nodeId: string; status: NodeStatus; waveIndex: number; effectiveWorkspace: WorkspaceMode;
  sessionResidency: SessionResidency; attempt: number; repairRound: number;
  activeStageId: string | null; worktreePath: string | null;
  commitRef: string | null; commitSha?: string | null;
  currentModel: string | null; triedModels: string[]; escalatedModel?: string | null;
  lastHandoffId: string | null; lastHandoff: HandoffEnvelope | null;
  lastGateEvidence: VerificationEvidenceRecord | null;
  lastError: string | null; lastRepairFeedback: string | null; consecutiveNoProgressTurns?: number;
  lastReply?: string | null; pendingReplyText?: string | null; questionPrompt?: string | null;
  questionIssuedAt?: string;
  questionsForUser: string[]; escalationTarget?: EscalationTarget;
  critiquedHandoffId?: string | null;
  handoffWorkspaceFingerprint?: string | null;
  critiquedWorkspaceFingerprint?: string | null;
  critiquePendingQuestions?: string[];
  critiqueClarifications?: Array<{ questions: string[]; answer: string }>;
  parkedForWorkPackage?: boolean; parkedWorkPackageIds?: string[]; startedAt: string | null; endedAt: string | null;
}

export type WorkPackageStatus = "active" | "waiting_input" | "completed" | "blocked" | "failed" | "cancelled";
export interface WorkPackageRecord {
  id: string; requesterNodeId: string; targetRoleId: string; joinPolicy?: "all" | "any" | "judge";
  requesterRound?: number;
  batch?: { taskIds: string[]; judgeId?: string; fingerprint: string; requesterRound: number };
  requestKey?: string; replacesPackageId?: string; replacedByPackageId?: string;
  brief: string; acceptance?: string[]; nodeIds: string[]; terminalNodeIds: string[];
  initialHandoffId?: string | null; initialHandoff?: HandoffEnvelope | null;
  status: WorkPackageStatus; receiptId?: string | null; createdAt: string; settledAt?: string | null;
}

export interface MandateReuseAttestation {
  nodeId: string; fromRev: number; toRev: number; reason: string; artifactShas: Record<string, string>;
  fromGoal?: string; toGoal?: string; fromAcceptance?: string[]; toAcceptance?: string[]; fromConstraints?: string[]; toConstraints?: string[];
}

export interface BudgetPause {
  kind: "critique" | "flow_cost" | "flow_wall_clock";
  nodeId?: string;
}

export type AuthorizationCategory = "protected_path" | "writable_scope" | "tool_elevation";
export interface AuthorizationPause {
  category: AuthorizationCategory;
  nodeId: string;
  roleId: string;
  toolName: string;
  targetPaths?: string[];
  reason: string;
  options: string[];
}
export interface AuthorizationGrant {
  nodeId: string;
  roleId: string;
  category: AuthorizationCategory;
  toolName?: string;
  paths?: string[];
  grantedAt: string;
  consumedAt?: string;
}

export interface PendingLanding {
  mode: "apply" | "branch_preview";
  candidateCommitSha: string;
  baseRef: string;
  previewBranch?: string;
}

export interface FlowMachineState {
  netChangedFiles?: string[];
  previewBase?: { base: string; index: string; authorization?: { mandateId: string; rev: number; evidence: string } };
  pendingLanding?: PendingLanding;
  mainWorkspaceModified?: boolean;
  pendingBudgetPause?: BudgetPause;
  pendingAuthorization?: AuthorizationPause;
  temporaryGrants?: AuthorizationGrant[];
  flowId: string; mandateId: string; cwd: string; spec: FlowGraphSpec; status: FlowMachineStatus;
  nodes: Record<string, FlowNodeRuntime>; nodeOrder: string[]; waves: string[][];
  repairRound: number; maxRepairRounds: number; lastRejectionSig: string | null; recentRejectionSigs?: string[];
  preparingWorktreeGroups?: Record<string, string[]>;
  nextStageSeq: number; nextWorkPackageSeq?: number; boardSeq: number; initialHandoffId: string | null; lastHandoffId: string | null;
  deliveryNodeId?: string | null; workPackages?: Record<string, WorkPackageRecord>;
  mergedRef: string | null; mergedCommitSha?: string | null; reason?: string;
  roleSnapshots?: Record<string, RoleSpec>;
  initialMandateRev?: number; initialGoal?: string; pendingInputHeld?: boolean;
  totalUsage?: UsageSummary; countedUsageKeys?: string[]; budgetBaselineCostUsd?: number; segmentStartedAt?: string | null;
  reconciledMandateRev?: number; revisionCount?: number; reuseAttestations?: MandateReuseAttestation[];
  startedAt: string | null; endedAt: string | null;
}

export type FlowEvent =
  | { type: "FLOW_START" }
  | { type: "FLOW_CONTINUE"; targetNodeId?: string }
  | { type: "RECOVERY_INPUTS_LOST"; nodeIds: string[] }
  | { type: "FLOW_RESUME"; deferDispatch?: boolean; proxyAnswer?: ProxyAnswerEvidence; replyText?: string; targetNodeId?: string; revision?: Extract<FlowEvent, { type: "MANDATE_REVISED" }> }
  | { type: "FLOW_PAUSE"; reason?: string }
  | {
      type: "FLOW_CANCEL"; reason?: string;
      handoff?: HandoffEnvelope; extraHandoff?: HandoffEnvelope;
      additionalUsage?: UsageSummary | null; additionalUsageKey?: string;
    }
  | {
      type: "FLOW_BUDGET_PAUSE"; reason: string; nodeId?: string; stageId?: string;
      handoff?: HandoffEnvelope; extraHandoff?: HandoffEnvelope;
      additionalUsage?: UsageSummary | null; additionalUsageKey?: string;
      handoffWorkspaceFingerprint?: string; kind?: BudgetPause["kind"];
    }
  | {
      type: "FLOW_HOLD_PENDING_INPUT"; nodeId: string; stageId?: string; handoff: HandoffEnvelope; reason: string;
      extraHandoff?: HandoffEnvelope; additionalUsage?: UsageSummary | null; additionalUsageKey?: string;
      critiquedHandoffId?: string; handoffWorkspaceFingerprint?: string; critiquedWorkspaceFingerprint?: string;
      pendingRepairFeedback?: string;
    }
  | {
      type: "MANDATE_REVISED"; mandateRev: number; goal: string; feedback: string; targetNodeIds: string[];
      reuseAttestations?: MandateReuseAttestation[]; fromNodeId?: string; handoff?: HandoffEnvelope;
      extraHandoff?: HandoffEnvelope; additionalUsage?: UsageSummary | null; additionalUsageKey?: string;
    }
  | {
      type: "RESOLUTION_REVIEWED"; nodeId: string; stageId: string; tree: string; handoff: HandoffEnvelope;
      extraHandoff?: HandoffEnvelope; additionalUsage?: UsageSummary | null; additionalUsageKey?: string;
    }
  | { type: "RESOLUTION_INVALIDATED"; nodeId: string; stageId: string; reason: string }
  | { type: "NODE_WORKTREE_READY"; nodeId: string; stageId?: string; worktreeGroup?: string; worktreePath: string }
  | { type: "NODE_DISPATCHED"; nodeId: string; attempt: number; stageId: string; modelLabel?: string }
  | {
      type: "NODE_SUCCEEDED"; nodeId: string; stageId?: string; handoff: HandoffEnvelope; sessionWarm?: boolean;
      commitRef?: string | null; commitSha?: string | null; extraHandoff?: HandoffEnvelope;
      additionalUsage?: UsageSummary | null; additionalUsageKey?: string;
    }
  | {
      type: "NODE_NEEDS_INPUT"; nodeId: string; stageId?: string; handoff?: HandoffEnvelope;
      questions: string[]; escalationTarget?: EscalationTarget; sessionWarm?: boolean; fromBlindCritique?: boolean;
      authorizationRequest?: AuthorizationPause;
      extraHandoff?: HandoffEnvelope; additionalUsage?: UsageSummary | null; additionalUsageKey?: string;
    }
  | {
      type: "NODE_REJECTED"; nodeId: string; stageId?: string; handoff: HandoffEnvelope;
      targetNodeId?: string; feedback: string; syncedGoal?: string; preserveWarmSession?: boolean;
      extraHandoff?: HandoffEnvelope; additionalUsage?: UsageSummary | null; additionalUsageKey?: string;
    }
  | {
      type: "NODE_BLOCKED"; nodeId: string; stageId?: string; handoff?: HandoffEnvelope; reason: string; syncedGoal?: string;
      extraHandoff?: HandoffEnvelope; additionalUsage?: UsageSummary | null; additionalUsageKey?: string;
    }
  | { type: "NODE_VIOLATION"; nodeId: string; stageId?: string; violations: string[]; reason: string; envelopeId?: string; observedUsage?: UsageSummary | null }
  | { type: "NODE_ABORTED_BY_SUPERVISOR"; nodeId: string; stageId?: string; reason: string; envelopeId?: string; observedUsage?: UsageSummary | null }
  | { type: "NODE_HOST_ERROR"; nodeId: string; stageId?: string; error: string; retryable: boolean; currentModel?: string; noProgress?: boolean; envelopeId?: string; observedUsage?: UsageSummary | null }
  | { type: "NODE_STALLED"; nodeId: string; stageId?: string; idleSec: number; currentModel?: string; noProgress?: boolean; envelopeId?: string; observedUsage?: UsageSummary | null }
  | { type: "GATE_COMPLETED"; nodeId: string; stageId?: string; passed: boolean; evidence: VerificationEvidenceRecord; handoff?: HandoffEnvelope; feedback?: string }
  | {
      type: "MERGE_COMPLETED";
      pendingLanding?: PendingLanding;
      nodeId: string;
      stageId?: string;
      ok: boolean;
      mergedRef?: string | null;
      mergedCommitSha?: string | null;
      summary: string;
      conflicts?: string[];
      checkout?: MergeConflict;
      handoff?: HandoffEnvelope;
    }
  | { type: "GRAPH_PATCH"; patch: FlowGraphPatch; validated?: GraphValidationResult };

export type FlowCommand =
  | { type: "PREPARE_WORKTREE"; nodeId: string; stageId: string; worktreeGroup?: string; baseCommitSha?: string; dependsOn: string[] }
  | { type: "PUBLISH_RESOLUTION"; nodeId: string; stageId: string }
  | {
      type: "DISPATCH_ROLE_NODE"; nodeId: string; stageId: string; attempt: number; repairRound: number;
      reuseSession: boolean; sessionGroup?: string; worktreePath?: string;
      targetCommitRef?: string; targetCommitSha?: string; modelOverride?: string;
      repairFeedback?: string; replyText?: string;
    }
  | { type: "RUN_GATE_NODE"; nodeId: string; stageId: string; attempt: number; worktreePath?: string; targetCommitRef?: string; targetCommitSha?: string; config: GateNodeConfig }
  | { type: "RUN_MERGE_NODE"; nodeId: string; stageId: string; attempt: number; sourceNodeIds: string[]; sourceRefs: Record<string, string>; baseCommitSha?: string; resolvedBase?: string; config: MergeNodeConfig }
  | { type: "SWITCH_MODEL_AND_RESUME"; nodeId: string; stageId: string; nextModel: string; reason: string; attempt: number }
  | { type: "ABORT_NODE"; nodeId: string; reason: string }
  | { type: "DISPOSE_SESSION"; nodeId: string }
  | { type: "CLEANUP_WORKTREES"; flowId: string }
  | { type: "APPEND_BOARD"; entry: Omit<FlowBoardEntry, "seq" | "eventId" | "flowId" | "createdAt"> }
  | { type: "WAKE_COORDINATOR"; kind: "needs_input" | "settled" | "conflict"; summary: string; nodeId?: string }
  | { type: "PERSIST_STATE" };

export interface FlowGraphNodeView {
  nodeId: string; title: string; kind: NodeKind; role?: string; waveIndex: number; dependsOn: string[];
  status: NodeStatus; workspace: WorkspaceMode; worktreePath: string | null; writableScope?: string[];
  sessionResidency: SessionResidency; attempt: number; repairRound: number;
  currentModel: string | null; triedModels: string[]; escalatedModel?: string | null; activeStageId: string | null;
  parentGroupId?: string; spawnedByNodeId?: string; questionsForUser?: string[];
  escalationTarget?: EscalationTarget; humanOptions?: string[]; humanOptionsSig?: string; summary?: string;
}

export interface FlowGraphSnapshot {
  netChangedFiles?: string[];
  preset: FlowPreset; waves: string[][]; nodes: FlowGraphNodeView[];
  mergedRef: string | null; mergedCommitSha?: string | null;
}
