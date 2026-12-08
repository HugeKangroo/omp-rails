import type { StageUsage } from "./usage-ledger.ts";
import { getRoleProtectedGlobs } from "../core/authority.ts";
import { findProtectedViolations, restoreProtectedFiles, snapshotConfigIntegrity, snapshotProtectedFiles, snapshotWorkspace, type SnapshotEntry } from "../core/fs.ts";
import { isRoleReadOnly, roleAllowsBash } from "../core/policy.ts";
import type { EnhanceStore } from "../core/store.ts";
import { assertResolutionReads } from "./merge-handoff.ts";
import type { AuthorizationPause } from "../core/graph-types.ts";
import type { EpistemicItem, FlowRunResult, FlowUserSteer, HandoffEnvelope, Mandate, ObservedToolCall, RoleSpec, SupervisorDecision, SupervisorPulse, UsageSummary } from "../core/types.ts";
import { renderConditioningBlock } from "../roles/conditioning.ts";
import { evaluateMandateCompletionGuard } from "./board.ts";
import { executeFlowGraph } from "./executor.ts";
import { compileLinearChain, validateFlowGraph } from "./graph.ts";
import { evaluateRoleBoundaryViolations } from "./handoff.ts";
import { createInitialFlowState } from "./machine.ts";
import { backupProtectedMediaBaselines } from "./media-check.ts";
import type { ActiveStageControls, FlowObserver } from "./state.ts";

export type { ActiveStageControls, FlowObserver } from "./state.ts";

export interface SupervisorInspectorLike { evaluatePulse(pulse: SupervisorPulse, supervisorRole: RoleSpec): Promise<SupervisorDecision>; }
export interface RoleSupervisorConfig { role: RoleSpec; inspector: SupervisorInspectorLike; initialDelayMs?: number; minIntervalMs?: number; maxIntervalMs?: number; }
export interface RoleSessionPoolLike {
  hasWarm(flowId: string, nodeId: string): boolean;
  switchModelInPlace?(flowId: string, nodeId: string, nextModel: string): Promise<{ switched: boolean; modelLabel?: string; reason?: string }>;
  disposeNode(flowId: string, nodeId: string): Promise<void>;
  disposeFlow(flowId: string): Promise<void>;
}
export interface WorkPackageRequest {
  requesterNodeId: string; targetRole: RoleSpec; brief: string;
  acceptance?: readonly string[]; requestKey?: string; replacesPackageId?: string;
  upstreamHandoff: HandoffEnvelope; signal?: AbortSignal;
}
export interface WorkPackageResult {
  ok: boolean; status: string; workPackageId?: string; receiptId?: string; workPackageNodeIds: string[]; terminalNodeId: string;
  envelope: HandoffEnvelope | null; phaseEnvelopes: HandoffEnvelope[]; error?: string;
}
export type WorkPackageDelegateFn = (req: WorkPackageRequest) => Promise<WorkPackageResult>;

export interface SubagentBatchTaskSpec {
  role: RoleSpec;
  brief: string;
  acceptance?: readonly string[];
  writableScope?: readonly string[];
  isolatedWorktree?: boolean;
}
export interface SubagentBatchRequest {
  requestKey?: string;
  requesterNodeId: string;
  tasks: readonly SubagentBatchTaskSpec[];
  join: "all" | "any" | "judge";
  judgeRole?: RoleSpec;
  upstreamHandoff: HandoffEnvelope;
  signal?: AbortSignal;
}
export interface SubagentBatchItemOutcome {
  nodeId: string;
  roleId: string;
  status: string;
  envelope: HandoffEnvelope | null;
}
export interface SubagentBatchResult {
  ok: boolean;
  status: string;
  batchId?: string;
  receiptId?: string;
  joinPolicy: "all" | "any" | "judge";
  workPackageNodeIds: string[];
  results: SubagentBatchItemOutcome[];
  judgeEnvelope?: HandoffEnvelope | null;
  phaseEnvelopes: HandoffEnvelope[];
  error?: string;
}
export type SubagentBatchDelegateFn = (req: SubagentBatchRequest) => Promise<SubagentBatchResult>;

export interface RoleStepContext {
  onStageUsage?: (charge: StageUsage) => void;
  cwd: string; projectCwd?: string; store: EnhanceStore; role: RoleSpec; mandate: Mandate;
  epistemicItems: readonly EpistemicItem[]; upstreamHandoff: HandoffEnvelope | null; upstreamHandoffs?: readonly HandoffEnvelope[];
  userSteers?: readonly FlowUserSteer[]; toTarget: string; repairTargetRoleId?: string;
  flowId?: string | null; nodeId?: string; sessionSlotId?: string; conditioningPrompt: string; taskPrompt: string;
  stageId?: string; round?: number; observer?: FlowObserver; supervisor?: RoleSupervisorConfig; signal?: AbortSignal;
  beforeSnapshot?: ReadonlyMap<string, SnapshotEntry>; beforeConfigSnapshot?: ReadonlyMap<string, SnapshotEntry>;
  reuseSession?: boolean; keepSessionWarm?: boolean; modelOverride?: string; repairFeedback?: string; replyText?: string;
  nodeBrief?: string; nodeAcceptance?: readonly string[]; boardContext?: string; stallTimeoutMs?: number;
  sessionPool?: RoleSessionPoolLike; isConsultation?: boolean; isFinalContractStage?: boolean;
  resolutionConflicts?: readonly string[];
  concurrentPeerWritableGlobs?: readonly string[]; downstreamObligations?: readonly string[];
  delegateWorkPackage?: WorkPackageDelegateFn; delegateSubagentBatch?: SubagentBatchDelegateFn;
}
export interface RoleTurnOutcome {
  envelope: HandoffEnvelope | null; observedCalls: ObservedToolCall[]; assistantText: string; usage: UsageSummary | null;
  abortedBySupervisor?: SupervisorDecision | null; cancelledByUser?: boolean; preemptedForRevision?: boolean;
  boundaryViolations?: string[]; hostError?: string | null; retryableHostError?: boolean;
  stalled?: { idleSec: number; currentModel?: string } | null; sessionWarm?: boolean; modelLabel?: string; noProgressTurn?: boolean;
  localChecklist?: { acceptance: string[]; constraints: string[] } | null; transcriptPath?: string | null;
  authorizationRequest?: AuthorizationPause | null;
  policyBlocked?: { category: "permission" | "capability"; toolName: string; reason: string; denials: number } | null;
}
export interface RoleSessionRunner { runRoleTurn(ctx: RoleStepContext): Promise<RoleTurnOutcome>; }
export interface ExecuteRoleStepInput {
  onStageUsage?: (charge: StageUsage) => void;
  cwd: string; projectCwd?: string; store: EnhanceStore; role: RoleSpec; mandate: Mandate;
  upstreamHandoff: HandoffEnvelope | null; upstreamHandoffs?: readonly HandoffEnvelope[]; userSteers?: readonly FlowUserSteer[];
  toTarget: string; repairTargetRoleId?: string; flowId?: string | null; nodeId?: string; sessionSlotId?: string;
  runner: RoleSessionRunner; stageId?: string; round?: number; modelLabel?: string;
  observer?: FlowObserver; supervisor?: RoleSupervisorConfig; signal?: AbortSignal;
  reuseSession?: boolean; keepSessionWarm?: boolean; modelOverride?: string; repairFeedback?: string; replyText?: string;
  nodeBrief?: string; nodeAcceptance?: readonly string[]; boardContext?: string; stallTimeoutMs?: number;
  sessionPool?: RoleSessionPoolLike; isConsultation?: boolean; isFinalContractStage?: boolean;
  resolutionConflicts?: readonly string[]; roleReplySteerIds?: readonly string[];
  concurrentPeerWritableGlobs?: readonly string[]; downstreamObligations?: readonly string[];
  availableRoles?: readonly RoleSpec[]; enabledPacks?: readonly string[];
  delegateWorkPackage?: WorkPackageDelegateFn; delegateSubagentBatch?: SubagentBatchDelegateFn;
  workPackageScope?: { brief: string; acceptance?: readonly string[] };
}
export type ExecuteRoleStepResult =
  | { ok: true; envelope: HandoffEnvelope; sessionWarm?: boolean; modelLabel?: string; localChecklist?: { acceptance: string[]; constraints: string[] } | null }
  | (StageUsage & { ok: false; reason: string } & (
      | { status: "needs_authorization"; authorizationRequest: AuthorizationPause; sessionWarm?: boolean }
      | { status: "blocked"; blockedCategory?: "permission" | "capability" }
      | { status: "violation"; violations: string[] }
      | { status: "host_error"; hostError: string; retryable?: boolean; modelLabel?: string; noProgress?: boolean }
      | { status: "stalled"; idleSec: number; modelLabel?: string; noProgress?: boolean }
      | { status: "missing_handoff"; noProgress?: boolean }
      | { status: "aborted_by_supervisor"; decision: SupervisorDecision }
      | { status: "revision_preempted" }
      | { status: "cancelled" }
    ));

function taskPromptFor(input: {
  role: RoleSpec; nodeId?: string; mandate: Mandate; upstreamHandoff: HandoffEnvelope | null; upstreamHandoffs?: readonly HandoffEnvelope[];
  userSteers: readonly FlowUserSteer[]; nodeBrief?: string; boardContext?: string; repairFeedback?: string; replyText?: string;
}): string {
  const ups = input.upstreamHandoffs?.length ? input.upstreamHandoffs : (input.upstreamHandoff ? [input.upstreamHandoff] : []);
  const upstream = ups.length ? ups.map((h) => `${h.nodeId ? `[from ${h.nodeId}] ` : ""}${h.fromRole} -> ${h.toTarget} [${h.verdict}]: ${h.summary}`).join(" || ") : "(none)";
  const extra: string[] = [];
  if (input.nodeBrief) extra.push(`Node assignment:\n${input.nodeBrief}`);
  if (input.boardContext) extra.push(input.boardContext);
  if (input.repairFeedback) extra.push(`Repair feedback from downstream verification (address this directly): ${input.repairFeedback}`);
  if (input.replyText) extra.push(`User reply to your previous question: ${input.replyText}`);
  const facts = ups.flatMap((h) => (h.verifiedFacts ?? []).map((f) => `${h.nodeId && ups.length > 1 ? `[from ${h.nodeId}] ` : ""}${f.claim} [${f.evidenceRef}]`));
  if (facts.length) extra.push(`Upstream claimedFacts (self-reported; verify against source before trusting completeness): ${facts.join("; ")}`);
  const deleted = [...new Set(ups.flatMap((h) => h.deletedFiles ?? []))];
  if (deleted.length) extra.push(`Upstream deletedFiles: ${deleted.join(", ")}`);
  const qs = ups.flatMap((h) => h.questionsForUser ?? []);
  if (qs.length) extra.push(`Upstream questionsForUser: ${qs.join(" | ")}`);
  const steers = input.userSteers.filter((s) => !s.targetRole || s.targetRole === input.role.id || (input.nodeId && s.targetRole === input.nodeId));
  if (steers.length) extra.push(`User interjections: ${steers.map((s) => (s.targetRole ? `[@${s.targetRole}] ${s.text}` : s.text)).join(" | ")}`);
  const staticOnly = isRoleReadOnly(input.role) && !roleAllowsBash(input.role);
  return [
    `Role: ${input.role.id} (${input.role.name})`, `Mandate goal: ${input.mandate.goal}`, `Upstream handoff: ${upstream}`, ...extra,
    ...(staticOnly ? ["Verification mode: static/read-only source inspection — successful read/grep/glob/find/lsp/web_search calls satisfy requireToolEvidence; do NOT attempt shell execution or spawn subagents for shell access."] : []),
    'Valid verifiedFacts[].evidenceRef formats: workspace path[:line] (e.g. "src/app.ts:12"), accessed primary URL + section (e.g. "https://example.org/spec#sec §4.3"), workspace directory path, artifact sha256, or observed toolCallId.',
    'Mandate and Upstream Handoff are already provided in <omp-enhance-conditioning> (or via enhance_mandate action="get"); do NOT read or grep .omp-enhance/state.sqlite directly.',
    "Work strictly inside your role conditioning and permitted tools.",
    "When finished, call enhance_handoff exactly once with verdict (ready | needs_input | rejected | blocked), summary, artifactPaths, openRisks,",
    "questionsForUser when verdict is needs_input, and feedbackForUpstream when verdict is rejected. Do not claim work you did not execute.",
  ].join("\n");
}

export const resolveRepairTargetIndex = (roles: readonly RoleSpec[]): number => Math.max(0, roles.findIndex((r) => !isRoleReadOnly(r)));

export async function executeRoleStep(input: ExecuteRoleStepInput): Promise<ExecuteRoleStepResult> {
  if (input.signal?.aborted || input.observer?.isCancelled?.()) return { ok: false, status: "cancelled", reason: "Cancelled by user." };
  const stageId = input.stageId ?? `${input.role.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const before = snapshotWorkspace(input.cwd), beforeIntegrity = snapshotConfigIntegrity(input.cwd);
  const protGlobs = getRoleProtectedGlobs(input.role), protSnap = snapshotProtectedFiles(input.cwd, before, protGlobs);
  backupProtectedMediaBaselines(input.cwd, [input.mandate.goal, ...input.mandate.constraints, ...input.mandate.acceptance, ...(input.nodeAcceptance ?? [])].join("\n"), before);
  if (input.flowId && input.roleReplySteerIds?.length) input.store.markFlowSteersConsumed(input.flowId, input.roleReplySteerIds, stageId);
  await input.observer?.drainPendingSteers?.({ roleId: input.role.id, ...(input.nodeId ? { nodeId: input.nodeId } : {}), stageId, phase: "pre_stage" });
  const epistemicItems = input.store.listEpistemicItems(input.mandate.id).filter((it) => (it.mandateRev ?? 1) === input.mandate.rev);
  const storedSteers = input.userSteers ?? input.observer?.getUserSteers?.() ?? (input.flowId ? input.store.listFlowSteers(input.flowId) : []);
  // Only the selected answer belongs in the resumed specialist's conditioning.
  const userSteers = storedSteers.filter(s => !s.replyTo || (s.text === input.replyText && !!s.steerId && input.roleReplySteerIds?.includes(s.steerId)));
  const conditioningPrompt = renderConditioningBlock({
    role: input.role, mandate: input.mandate, epistemicItems, upstreamHandoff: input.upstreamHandoff,
    upstreamHandoffs: input.upstreamHandoffs, userSteers, availableRoles: input.availableRoles, enabledPacks: input.enabledPacks,
    downstreamObligations: input.downstreamObligations, ...(input.workPackageScope ? { workPackageScope: input.workPackageScope } : {}),
  });
  input.observer?.onStageStart?.({ stageId, ...(input.nodeId ? { nodeId: input.nodeId } : {}), role: input.role, round: input.round ?? 0, toTarget: input.toTarget, modelLabel: input.modelLabel ?? input.role.model ?? "default", mandateRev: input.mandate.rev });

  const wrappedDelegateWorkPackage: WorkPackageDelegateFn | undefined = input.delegateWorkPackage
    ? async (req) => {
        const wpRes = await input.delegateWorkPackage!(req);
        if (wpRes.phaseEnvelopes.length > 0) {
          const afterWp = snapshotWorkspace(input.cwd);
          for (const env of wpRes.phaseEnvelopes) {
            for (const a of env.artifacts) { if (a.role === "inspected") continue; const live = afterWp.get(a.path); if (live) before.set(a.path, live); }
            for (const d of env.deletedFiles ?? []) before.delete(d);
          }
        }
        return wpRes;
      }
    : undefined;
  const wrappedDelegateSubagentBatch: SubagentBatchDelegateFn | undefined = input.delegateSubagentBatch
    ? async (req) => {
        const batchRes = await input.delegateSubagentBatch!(req);
        if (batchRes.phaseEnvelopes.length > 0) {
          const afterBatch = snapshotWorkspace(input.cwd);
          for (const env of batchRes.phaseEnvelopes) {
            for (const a of env.artifacts) { if (a.role === "inspected") continue; const live = afterBatch.get(a.path); if (live) before.set(a.path, live); }
            for (const d of env.deletedFiles ?? []) before.delete(d);
          }
        }
        return batchRes;
      }
    : undefined;

  const outcome = await input.runner.runRoleTurn({
    onStageUsage: input.onStageUsage,
    cwd: input.cwd,
    ...(input.projectCwd ? { projectCwd: input.projectCwd } : {}),
    store: input.store,
    role: input.role,
    mandate: input.mandate,
    epistemicItems,
    upstreamHandoff: input.upstreamHandoff, ...(input.upstreamHandoffs?.length ? { upstreamHandoffs: input.upstreamHandoffs } : {}),
    userSteers, toTarget: input.toTarget, ...(input.repairTargetRoleId ? { repairTargetRoleId: input.repairTargetRoleId } : {}),
    ...(input.flowId ? { flowId: input.flowId } : {}), ...(input.nodeId ? { nodeId: input.nodeId } : {}), ...(input.sessionSlotId ? { sessionSlotId: input.sessionSlotId } : {}),
    conditioningPrompt,
    taskPrompt: taskPromptFor({
      role: input.role, ...(input.nodeId ? { nodeId: input.nodeId } : {}), mandate: input.mandate, upstreamHandoff: input.upstreamHandoff, upstreamHandoffs: input.upstreamHandoffs, userSteers,
      ...(input.nodeBrief ? { nodeBrief: input.nodeBrief } : {}), ...(input.boardContext ? { boardContext: input.boardContext } : {}),
      ...(input.repairFeedback ? { repairFeedback: input.repairFeedback } : {}), ...(input.replyText ? { replyText: input.replyText } : {}),
    }),
    stageId, round: input.round, observer: input.observer, beforeSnapshot: before, beforeConfigSnapshot: beforeIntegrity,
    ...(input.supervisor ? { supervisor: input.supervisor } : {}), ...(input.signal ? { signal: input.signal } : {}),
    ...(input.reuseSession ? { reuseSession: true } : {}), ...(input.keepSessionWarm ? { keepSessionWarm: true } : {}),
    ...(input.modelOverride ? { modelOverride: input.modelOverride } : {}), ...(input.repairFeedback ? { repairFeedback: input.repairFeedback } : {}),
    ...(input.replyText ? { replyText: input.replyText } : {}), ...(input.nodeAcceptance?.length ? { nodeAcceptance: input.nodeAcceptance } : {}),
    ...(input.stallTimeoutMs ? { stallTimeoutMs: input.stallTimeoutMs } : {}), ...(input.sessionPool ? { sessionPool: input.sessionPool } : {}),
    ...(input.isConsultation ? { isConsultation: true } : {}), ...(input.isFinalContractStage !== undefined ? { isFinalContractStage: input.isFinalContractStage } : {}),
    ...(input.concurrentPeerWritableGlobs?.length ? { concurrentPeerWritableGlobs: input.concurrentPeerWritableGlobs } : {}),
    ...(input.downstreamObligations?.length ? { downstreamObligations: input.downstreamObligations } : {}),
    ...(input.resolutionConflicts ? { resolutionConflicts: input.resolutionConflicts } : {}),
    ...(wrappedDelegateWorkPackage ? { delegateWorkPackage: wrappedDelegateWorkPackage } : {}),
    ...(wrappedDelegateSubagentBatch ? { delegateSubagentBatch: wrappedDelegateSubagentBatch } : {}),
  });

  const observedUsage = outcome.usage ?? outcome.envelope?.observedUsage ?? null;
  const charge = { stageId, envelopeId: outcome.envelope?.id, observedUsage };
  // Report before any return or boundary check. Lost races and cancelled
  // consultations may have no handoff for final SQLite reconciliation.
  input.onStageUsage?.(charge);
  const saved = outcome.envelope;
  if (saved && (saved.stageId !== stageId || saved.observedUsage !== observedUsage)) {
    outcome.envelope = { ...saved, stageId, observedUsage };
    if (!input.store.isClosed() && input.store.getHandoff(saved.id)) input.store.saveHandoff(outcome.envelope);
  }

  if (outcome.preemptedForRevision && !outcome.envelope && !input.signal?.aborted && !input.observer?.isCancelled?.()) {
    const reason = `[stage:${input.role.id}] Superseded by mandate revision; restarting on latest revision.`;
    input.observer?.onStageEnd?.(stageId, { status: "aborted", outcome, reason });
    return { ok: false, status: "revision_preempted", reason, ...charge };
  }
  if (outcome.cancelledByUser || input.signal?.aborted || input.observer?.isCancelled?.()) {
    input.observer?.onStageEnd?.(stageId, { status: "aborted", outcome, reason: "Cancelled by user." });
    return { ok: false, status: "cancelled", reason: "Cancelled by user.", ...charge };
  }
  const hasEffectiveTool = outcome.observedCalls.some((c) => c.executionOutcome !== "not_executed" && !c.isError);
  const noProgress = Boolean(outcome.noProgressTurn || (!outcome.envelope && !hasEffectiveTool));
  if (outcome.stalled && !outcome.envelope) {
    const reason = `[stage:${input.role.id}] Stream stalled for ${outcome.stalled.idleSec}s.`;
    input.observer?.onStageEnd?.(stageId, { status: "host_error", outcome, reason, hostError: reason });
    return { ok: false, status: "stalled", reason, idleSec: outcome.stalled.idleSec, modelLabel: outcome.stalled.currentModel ?? outcome.modelLabel, noProgress, ...charge };
  }
  if (outcome.abortedBySupervisor && !outcome.envelope) {
    input.observer?.onStageEnd?.(stageId, { status: "aborted", outcome, reason: outcome.abortedBySupervisor.reason });
    return { ok: false, status: "aborted_by_supervisor", reason: outcome.abortedBySupervisor.reason, decision: outcome.abortedBySupervisor, ...charge };
  }

  const after = snapshotWorkspace(input.cwd);
  const evalBound = evaluateRoleBoundaryViolations({ cwd: input.cwd, role: input.role, before, after, beforeIntegrity, observedCalls: outcome.observedCalls, concurrentPeerWritableGlobs: input.concurrentPeerWritableGlobs });
  const allViolations = [...new Set([...(outcome.boundaryViolations ?? []), ...evalBound.violations])].sort();
  if (allViolations.length > 0) {
    const grantedPaths = input.role.permissions.grantedPaths;
    const protHits = findProtectedViolations(input.cwd, before, protGlobs, after, grantedPaths).filter((p) => allViolations.includes(p)), selfWritten = new Map<string, string | null>();
    for (const c of outcome.observedCalls ?? []) for (const [p, dig] of Object.entries(c.writtenDigests ?? {})) if (allViolations.includes(p)) selfWritten.set(p, dig);
    if (protHits.length > 0 && (protSnap.size > 0 || selfWritten.size > 0)) {
      restoreProtectedFiles(input.cwd, before, after, protGlobs, protSnap, selfWritten, grantedPaths);
    }
    const label = protHits.length > 0 ? "modified protected paths" : "violated workspace boundaries";
    const subNote = evalBound.nestedSubprojects.length > 0 ? `; nested subproject(s): ${evalBound.nestedSubprojects.join(", ")}` : "";
    const findings = input.flowId && !input.store.isClosed() ? input.store.listFlowBoardEvents(input.flowId).filter((e) => e.kind === "finding").slice(-3).map((e) => e.text.trim()).filter(Boolean) : [];
    const note = evalBound.externalSuspected ? ` (possible external concurrent edit; no observed tool call referenced these paths${subNote})` : (subNote ? ` (${subNote.slice(2)})` : "");
    const findingNote = findings.length > 0 ? ` | Preserved findings: ${findings.map((f) => f.slice(0, 180)).join(" ; ")}` : "";
    const reason = `Role "${input.role.id}" ${label}: ${allViolations.join(", ")}${note}${findingNote}`;
    input.observer?.onStageEnd?.(stageId, { status: "violation", outcome, reason });
    return { ok: false, status: "violation", violations: allViolations, reason, ...charge };
  }
  if (!outcome.envelope) {
    if (outcome.authorizationRequest) {
      const req = outcome.authorizationRequest;
      const reason = req.reason;
      input.observer?.onStageEnd?.(stageId, { status: "needs_input", outcome, reason });
      return { ok: false, status: "needs_authorization", authorizationRequest: req, ...(outcome.sessionWarm ? { sessionWarm: true } : {}), reason, ...charge };
    }
    if (outcome.policyBlocked) {
      const pb = outcome.policyBlocked;
      const reason = `[stage:${input.role.id}] Blocked (${pb.category}) after ${pb.denials} consecutive policy denials on "${pb.toolName}": ${pb.reason}`;
      input.observer?.onStageEnd?.(stageId, { status: "blocked", outcome, reason });
      return { ok: false, status: "blocked", blockedCategory: pb.category, reason, ...charge };
    }
    if (outcome.hostError) {
      const reason = `[stage:${input.role.id}] Host/model error: ${outcome.hostError}`;
      input.observer?.onStageEnd?.(stageId, { status: "host_error", outcome, reason, hostError: outcome.hostError });
      return { ok: false, status: "host_error", reason, hostError: outcome.hostError, retryable: outcome.retryableHostError, modelLabel: outcome.modelLabel, noProgress, ...charge };
    }
    const reason = `[stage:${input.role.id}] Role ended without calling enhance_handoff.`;
    input.observer?.onStageEnd?.(stageId, { status: "missing_handoff", outcome, reason });
    return { ok: false, status: "missing_handoff", reason, noProgress, ...charge };
  }
  if (input.resolutionConflicts && outcome.envelope.verdict === "ready") {
    try {
      assertResolutionReads(input.resolutionConflicts, outcome.envelope.artifacts, outcome.observedCalls, stageId);
    } catch (err) {
      const reason = String(err);
      input.observer?.onStageEnd?.(stageId, { status: "violation", outcome, reason });
      return { ok: false, status: "violation", violations: [reason], reason, ...charge };
    }
  }
  input.observer?.onStageEnd?.(stageId, { status: outcome.envelope.verdict, outcome });
  return { ok: true, envelope: outcome.envelope, ...(outcome.sessionWarm ? { sessionWarm: true } : {}), ...(outcome.modelLabel ? { modelLabel: outcome.modelLabel } : {}), ...(outcome.localChecklist ? { localChecklist: outcome.localChecklist } : {}) };
}

export interface ExecuteRoleFlowInput {
  cwd: string; store: EnhanceStore; roles: readonly RoleSpec[]; mandate: Mandate;
  flowId?: string | null; initialHandoff?: HandoffEnvelope | null; userSteers?: readonly FlowUserSteer[];
  runner: RoleSessionRunner; maxRepairRounds?: number; startIndex?: number; initialRepairRound?: number;
  initialStageSeq?: number; initialLastRejectionSig?: string | null; pendingInputHeld?: boolean;
  supervisor?: RoleSupervisorConfig; observer?: FlowObserver; signal?: AbortSignal; enabledPacks?: readonly string[];
  worktreeManager?: import("./executor-gate.ts").WorktreeManagerLike;
  workspaceStrategy?: import("../core/graph-types.ts").FlowPolicies["workspaceStrategy"];
}

export async function executeRoleFlow(input: ExecuteRoleFlowInput): Promise<FlowRunResult> {
  if (input.roles.length < 1) throw new Error("executeRoleFlow requires at least one role.");
  const flowId = input.flowId ?? `flow-lin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const rolesMap = new Map<string, RoleSpec>(input.roles.map((r) => [r.id, r]));
  const compiled = compileLinearChain(input.roles, input.mandate.goal, {
    maxConcurrency: 1,
    maxRepairRounds: input.maxRepairRounds ?? 2,
    workspaceStrategy: input.workspaceStrategy ?? "inherit_only",
    pauseOnWaitingInput: "whole_flow",
    enableSessionReuse: false,
  });
  const spec = { ...compiled, nodes: compiled.nodes.map((n) => ({ ...n, maxAttempts: 1 })) };
  const validation = validateFlowGraph({ spec, roles: rolesMap, isGitRepo: false });
  const initialState = createInitialFlowState({ flowId, mandateId: input.mandate.id, cwd: input.cwd, spec, validation, initialHandoffId: input.initialHandoff?.id ?? null, nowIso: new Date().toISOString() });
  if (input.initialStageSeq || input.pendingInputHeld) {
    const revs = !input.store.isClosed() ? input.store.listMandateRevisions(input.mandate.id) : [];
    const byFlow = revs.find((r) => r.changedFields.includes("flowId"))?.rev;
    initialState.initialMandateRev = byFlow ?? revs[0]?.rev ?? input.initialHandoff?.mandateRev ?? input.mandate.rev;
  } else {
    initialState.initialMandateRev = input.mandate.rev;
  }
  initialState.repairRound = input.initialRepairRound ?? 0; initialState.nextStageSeq = input.initialStageSeq ?? 0; initialState.lastRejectionSig = input.initialLastRejectionSig ?? null;

  let startIdx = Math.max(0, Math.min(input.startIndex ?? 0, initialState.nodeOrder.length - 1));
  if (input.pendingInputHeld && input.initialHandoff) {
    const currentMandate = (!input.store.isClosed() ? input.store.getMandate(input.mandate.id) : null) ?? input.mandate;
    const openPending = input.flowId && !input.store.isClosed() ? input.store.listOpenPendingFlowInputs(input.flowId) : [];
    if (openPending.length === 0 && input.initialHandoff.mandateRev >= currentMandate.rev) {
      input.store.completeMandate(input.mandate.id, input.initialHandoff.mandateRev);
      return { status: "completed", cwd: input.cwd, steps: [], finalEnvelope: input.initialHandoff };
    }
    if (currentMandate.rev > input.initialHandoff.mandateRev) {
      startIdx = resolveRepairTargetIndex(input.roles);
      const guard = evaluateMandateCompletionGuard(input.store, input.mandate.id, input.initialHandoff);
      initialState.nodes[initialState.nodeOrder[startIdx]!]!.lastRepairFeedback = guard.ok ? "Mandate was revised while awaiting user input; execute strictly against the latest mandate revision." : guard.feedback;
    }
  }
  if (startIdx > 0) {
    initialState.status = "interrupted";
    for (let i = 0; i < startIdx; i++) {
      const nid = initialState.nodeOrder[i]!; initialState.nodes[nid]!.status = "succeeded";
      if (i === startIdx - 1 && input.initialHandoff) { initialState.nodes[nid]!.lastHandoff = input.initialHandoff; initialState.nodes[nid]!.lastHandoffId = input.initialHandoff.id; }
    }
    initialState.nodes[initialState.nodeOrder[startIdx]!]!.status = "ready";
  }
  const { finalState: _fs, ...res } = await executeFlowGraph({
    cwd: input.cwd, store: input.store, flowId, mandate: input.mandate, spec, validation, roles: rolesMap, runner: input.runner,
    initialState, initialHandoff: input.initialHandoff, userSteers: input.userSteers, observer: input.observer, supervisor: input.supervisor,
    signal: input.signal, ...(input.worktreeManager ? { worktreeManager: input.worktreeManager } : {}),
    ...(input.enabledPacks ? { enabledPacks: input.enabledPacks } : {}), propagateRunnerException: true,
  });
  return res;
}
