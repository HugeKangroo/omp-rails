import { deletedFileIsAbsent, computeWorkspaceFingerprint, verifyArtifactDigest } from "../core/fs.ts";
import path from "node:path";
import type { FlowEvent, FlowMachineState, FlowNodeRuntime, FlowNodeSpec } from "../core/graph-types.ts";
import { isRoleReadOnly } from "../core/policy.ts";
import type { EnhanceStore } from "../core/store.ts";
import type { HandoffEnvelope, Mandate, RoleSpec, UsageSummary } from "../core/types.ts";
import { evaluateBlindCritiqueTrigger, maybeRunSoloBlindCritique } from "./blind-critique.ts";
import { buildStaleMandateNodeEvent, formatPendingHoldReason, waitForPendingInputAdjudication } from "./board.ts";
import { assertResolutionCoverage, resolutionDelivery } from "./merge-handoff.ts";
import type { WorktreeManagerLike } from "./executor-gate.ts";
import type { FlowObserver, RoleSessionRunner, RoleSupervisorConfig } from "./orchestrator.ts";

import { beginApprovedSegment, budgetDecision, costBudgetPause, getBudgetPause, migrateBudgetPause } from "./budget-pause.ts";
import type { StageUsage } from "./usage-ledger.ts";
export { classifyBudgetPauseReply } from "./budget-pause.ts";

export { computeWorkspaceFingerprint };

export function verifyDeliveredArtifactsMatchDisk(
  cwd: string,
  env: HandoffEnvelope,
): { ok: boolean; reason?: string } {
  for (const art of env.artifacts) {
    if (art.role === "inspected") continue;
    const abs = path.resolve(cwd, art.path);
    const check = verifyArtifactDigest(abs, art);
    if (!check.ok) {
      const detail = check.reason === "missing" ? "is missing on disk" : `drifted or could not be verified (${check.reason})`;
      return { ok: false, reason: `Delivered artifact "${art.path}" ${detail}.` };
    }
  }
  for (const delPath of env.deletedFiles ?? []) {
    if (!deletedFileIsAbsent(cwd, delPath, env.artifacts.map(a => a.path))) {
      return { ok: false, reason: `Deleted file "${delPath}" reappeared on disk.` };
    }
  }
  return { ok: true };
}

export function isHeldWorkspaceIntact(cwd: string, env: HandoffEnvelope, rt: FlowNodeRuntime): boolean {
  if (!verifyDeliveredArtifactsMatchDisk(cwd, resolutionDelivery(env, rt.resolution)).ok) return false;
  const curFp = computeWorkspaceFingerprint(cwd);
  if (rt.handoffWorkspaceFingerprint && curFp !== rt.handoffWorkspaceFingerprint) return false;
  if (rt.critiquedHandoffId === env.id) {
    if (!rt.critiquedWorkspaceFingerprint || curFp !== rt.critiquedWorkspaceFingerprint) return false;
  }
  return true;
}

// This draft has a dedicated continuation: recheck its whole tree, then
// reuse it, request approval, or rerun the author according to its pause.
export function heldDraftNodeId(state: FlowMachineState) {
  const pause = getBudgetPause(state);
  if (pause) return pause.kind === "critique" ? pause.nodeId : undefined;
  return state.pendingInputHeld ? state.nodeOrder.find(id => state.nodes[id]?.status === "ready" && state.nodes[id]?.lastHandoff) : undefined;
}

export function prepareHeldFlowResume(input: {
  state: FlowMachineState;
  store: EnhanceStore;
  flowId: string;
  liveMandate: Mandate;
  defaultExecCwd: string;
  resumeReplyText?: string;
  resumeTargetNodeId?: string;
  nowIso: string;
}): { resumeHeldNodeId?: string; stayHeldReason?: string; stayWaitingReason?: string; cancelReason?: string } {
  const { state, store, flowId, liveMandate, defaultExecCwd } = input;
  const openP = !store.isClosed() ? store.listOpenPendingFlowInputs(flowId) : [];

  // Retained drafts can resume inline without FLOW_RESUME. Older paused
  // checkpoints may still name waiters for an aborted preparation.
  if (state.status !== "running") delete state.preparingWorktreeGroups;
  migrateBudgetPause(state);
  const pause = state.pendingBudgetPause;
  if (pause) {
    const wait = { stayWaitingReason: state.reason ?? "Awaiting an explicit budget decision." };
    const decision = budgetDecision(state, input.resumeReplyText, input.resumeTargetNodeId);
    if (decision === "cancel") return { cancelReason: "Cancelled by user at budget pause." };
    if (decision === "unclear" || openP.length) return wait;
    if (pause.kind !== "critique" || decision === "revise") return {};
    const rt = pause.nodeId ? state.nodes[pause.nodeId] : undefined;
    if (!rt?.lastHandoff || rt.lastHandoff.mandateRev !== liveMandate.rev
      || !isHeldWorkspaceIntact(rt.worktreePath ?? defaultExecCwd, rt.lastHandoff, rt)) {
      return { stayWaitingReason: "The paused draft or mandate changed. Please explicitly revise or cancel before any new work." };
    }
    beginApprovedSegment(state, input.nowIso);
    state.reason = undefined;
    rt.questionsForUser = [];
    return { resumeHeldNodeId: pause.nodeId };
  }

  if (state.pendingInputHeld) {
    // A late hold already has an immutable, fully assembled candidate. Resume final
    // verification directly when adjudicated, without re-running an arbitrary delivery role.
    if (state.pendingLanding && openP.length && state.nodeOrder.every((id) => state.nodes[id]?.status !== "ready")) {
      return { stayHeldReason: formatPendingHoldReason(openP) };
    }
    const heldId = heldDraftNodeId(state);
    const heldNode = heldId ? state.nodes[heldId] : undefined;
    if (openP.length > 0 && heldNode?.lastHandoff && heldNode.lastHandoff.mandateRev >= liveMandate.rev) {
      return { stayHeldReason: formatPendingHoldReason(openP) };
    }
    state.pendingInputHeld = false;
    state.reason = undefined;
    if (openP.length === 0 && heldId && heldNode?.lastHandoff && heldNode.lastHandoff.mandateRev >= liveMandate.rev && !heldNode.lastRepairFeedback) {
      const heldCwd = heldNode.worktreePath ?? defaultExecCwd;
      if (isHeldWorkspaceIntact(heldCwd, heldNode.lastHandoff, heldNode)) {
        return { resumeHeldNodeId: heldId };
      }
      heldNode.critiquedHandoffId = null;
      heldNode.critiquedWorkspaceFingerprint = null;
      heldNode.handoffWorkspaceFingerprint = null;
      heldNode.lastRepairFeedback = "Workspace artifacts changed during pause; re-verify and regenerate deliverables before settling.";
    } else if (heldNode) {
      heldNode.critiquedHandoffId = null;
      heldNode.critiquedWorkspaceFingerprint = null;
      heldNode.handoffWorkspaceFingerprint = null;
      if (!heldNode.lastRepairFeedback && heldNode.lastHandoff && heldNode.lastHandoff.mandateRev < liveMandate.rev) {
        heldNode.lastRepairFeedback = "Mandate revised while held; supersede prior draft and execute strictly against latest revision.";
      }
    }
    return {};
  }

  return {};
}

export function applyLatePendingInputHold(input: {
  state: FlowMachineState;
  store: EnhanceStore;
  flowId: string;
  defaultExecCwd: string;
  finalEnvelope: HandoffEnvelope | null;
  deliveryNodeId?: string | null;
  nowIso: string;
}): FlowMachineState | null {
  if (input.state.status !== "completed" || input.store.isClosed()) return null;
  const lateOpen = input.store.listOpenPendingFlowInputs(input.flowId);
  if (lateOpen.length === 0) return null;
  const dRt = input.deliveryNodeId ? input.state.nodes[input.deliveryNodeId] : undefined;
  if (dRt && !input.state.pendingLanding) {
    const fp = computeWorkspaceFingerprint(dRt.worktreePath ?? input.defaultExecCwd);
    dRt.status = "ready";
    dRt.handoffWorkspaceFingerprint = fp;
    if (input.finalEnvelope) {
      dRt.critiquedHandoffId = input.finalEnvelope.id;
      dRt.critiquedWorkspaceFingerprint = fp;
    }
  }
  return {
    ...input.state,
    status: "interrupted",
    pendingInputHeld: true,
    reason: formatPendingHoldReason(lateOpen),
    endedAt: input.nowIso,
  };
}

function attachUsageToStaleEvent(
  ev: FlowEvent,
  extraHandoff: HandoffEnvelope | undefined,
  addUsage: { additionalUsage?: UsageSummary | null; additionalUsageKey?: string },
): FlowEvent {
  if (ev.type === "NODE_REJECTED" || ev.type === "MANDATE_REVISED" || ev.type === "NODE_BLOCKED") {
    return { ...ev, ...(extraHandoff ? { extraHandoff } : {}), ...addUsage };
  }
  return ev;
}

export async function settleReadyRoleHandoff(input: {
  cwd: string;
  projectCwd: string;
  store: EnhanceStore;
  flowId: string;
  mandateId: string;
  state: FlowMachineState;
  nodeSpec: FlowNodeSpec;
  stageId: string;
  attempt: number;
  repairRound: number;
  authorRole: RoleSpec;
  mandate: Mandate;
  envelope: HandoffEnvelope;
  sessionWarm?: boolean;
  worktreePath?: string;
  skipBlindCritiqueIfAlreadyPassed?: boolean;
  roles: ReadonlyMap<string, RoleSpec>;
  roleOf: (roleId: string) => RoleSpec | undefined;
  runner: RoleSessionRunner;
  onStageUsage?: (charge: StageUsage) => void;
  observer?: FlowObserver;
  supervisor?: RoleSupervisorConfig;
  worktreeManager?: WorktreeManagerLike;
  enabledPacks?: readonly string[];
  nodeSignal: AbortSignal;
  isInternalAbort: () => boolean;
  isCancelled: () => boolean;
  syncLiveReuseAttestations: () => void;
  onMandateSynced?: (goal: string) => void;
  pushEvent: (ev: FlowEvent) => void;
}): Promise<void> {
  let env = input.envelope;
  const hasDownstream = input.state.spec.nodes.some(
    (n) => n.dependsOn.includes(input.nodeSpec.id) && input.state.nodes[n.id]?.status !== "skipped",
  );
  const holdForPending = (
    openInputs: readonly { text: string }[],
    extra?: {
      extraHandoff?: HandoffEnvelope;
      additionalUsage?: UsageSummary | null;
      additionalUsageKey?: string;
      critiquedHandoffId?: string;
      handoffWorkspaceFingerprint?: string;
      critiquedWorkspaceFingerprint?: string;
      pendingRepairFeedback?: string;
    },
  ): void => {
    input.pushEvent({
      type: "FLOW_HOLD_PENDING_INPUT",
      nodeId: input.nodeSpec.id,
      stageId: input.stageId,
      handoff: env,
      reason: formatPendingHoldReason(openInputs),
      ...(extra?.extraHandoff ? { extraHandoff: extra.extraHandoff } : {}),
      ...(extra?.additionalUsage ? { additionalUsage: extra.additionalUsage, ...(extra.additionalUsageKey ? { additionalUsageKey: extra.additionalUsageKey } : {}) } : {}),
      ...(extra?.critiquedHandoffId ? { critiquedHandoffId: extra.critiquedHandoffId } : {}),
      ...(extra?.handoffWorkspaceFingerprint ? { handoffWorkspaceFingerprint: extra.handoffWorkspaceFingerprint } : {}),
      ...(extra?.critiquedWorkspaceFingerprint ? { critiquedWorkspaceFingerprint: extra.critiquedWorkspaceFingerprint } : {}),
      ...(extra?.pendingRepairFeedback ? { pendingRepairFeedback: extra.pendingRepairFeedback } : {}),
    });
  };

  const wPre = !hasDownstream
    ? await waitForPendingInputAdjudication(input.store, input.flowId, input.mandateId, env.mandateRev, input.nodeSignal)
    : { settled: true, openInputs: [] };
  if (input.isInternalAbort()) return;
  if (input.isCancelled()) { input.pushEvent({ type: "FLOW_CANCEL", reason: "Cancelled by user.", handoff: env }); return; }
  input.syncLiveReuseAttestations();
  const stalePre = buildStaleMandateNodeEvent({
    state: input.state, nodeId: input.nodeSpec.id, stageId: input.stageId, readOnly: isRoleReadOnly(input.authorRole),
    store: input.store, mandateId: input.mandateId, env, onSynced: input.onMandateSynced,
  });
  if (stalePre) { input.pushEvent(stalePre); return; }
  const preCritiqueFp = computeWorkspaceFingerprint(input.cwd);
  if (!wPre.settled) {
    holdForPending(wPre.openInputs, { handoffWorkspaceFingerprint: preCritiqueFp });
    return;
  }

  const rt = input.state.nodes[input.nodeSpec.id];
  const resolution = rt?.resolution;
  if (resolution) assertResolutionCoverage(resolution.conflicts, env);
  const delivery = resolutionDelivery(env, resolution);
  const artifactsIntactPre = verifyDeliveredArtifactsMatchDisk(input.cwd, delivery).ok;
  const alreadyCritiqued = Boolean(
    input.skipBlindCritiqueIfAlreadyPassed
    && rt?.critiquedHandoffId === env.id
    && rt?.critiquedWorkspaceFingerprint
    && rt.critiquedWorkspaceFingerprint === preCritiqueFp
    && artifactsIntactPre,
  );

  // Check cost budget BEFORE launching an independent blind critic turn!
  if (!alreadyCritiqued) {
    const mode = input.state.spec.policies.soloBlindCritiqueMode ?? "off";
    const previewTrigger = evaluateBlindCritiqueTrigger({
      mode, cwd: input.cwd, store: input.store, state: input.state, nodeSpec: input.nodeSpec, authorRole: input.authorRole,
      envelope: delivery, attempt: input.attempt, repairRound: input.repairRound, roleOf: input.roleOf,
    });
    if (previewTrigger.shouldCritique) {
      const pause = costBudgetPause(input.state, {
        nodeId: input.nodeSpec.id, stageId: input.stageId, handoff: env, handoffWorkspaceFingerprint: preCritiqueFp,
      });
      if (pause) {
        input.pushEvent(pause);
        return;
      }
    }
  }

  const critique = alreadyCritiqued
    ? null
    : await maybeRunSoloBlindCritique({
        cwd: input.cwd, projectCwd: input.projectCwd, store: input.store, state: input.state,
        nodeSpec: input.nodeSpec, stageId: input.stageId, attempt: input.attempt, repairRound: input.repairRound,
        authorRole: input.authorRole, mandate: input.mandate, envelope: delivery, roles: input.roles, roleOf: input.roleOf,
        runner: input.runner, onStageUsage: input.onStageUsage, observer: input.observer, supervisor: input.supervisor, signal: input.nodeSignal,
        enabledPacks: input.enabledPacks,
        ...(rt?.critiqueClarifications?.length ? { critiqueClarifications: rt.critiqueClarifications } : {}),
      });
  if (input.isInternalAbort()) return;
  if (input.isCancelled()) {
    input.pushEvent({
      type: "FLOW_CANCEL", reason: "Cancelled by user.", handoff: env,
      ...(critique?.criticEnvelope ? { extraHandoff: critique.criticEnvelope } : {}),
      ...(!critique?.criticEnvelope && critique?.usage ? { additionalUsage: critique.usage, ...(critique.usageKey ? { additionalUsageKey: critique.usageKey } : {}) } : {}),
    });
    return;
  }

  const extraHandoff = critique?.criticEnvelope;
  const addUsage = !extraHandoff && critique?.usage
    ? { additionalUsage: critique.usage, ...(critique.usageKey ? { additionalUsageKey: critique.usageKey } : {}) }
    : {};

  if (critique?.action === "reject" && critique.criticEnvelope) {
    if (!hasDownstream) {
      const wReject = await waitForPendingInputAdjudication(input.store, input.flowId, input.mandateId, env.mandateRev, input.nodeSignal);
      if (input.isInternalAbort()) return;
      if (input.isCancelled()) { input.pushEvent({ type: "FLOW_CANCEL", reason: "Cancelled by user.", handoff: env, extraHandoff: critique.criticEnvelope }); return; }
      if (!wReject.settled) {
        holdForPending(wReject.openInputs, {
          extraHandoff: critique.criticEnvelope,
          handoffWorkspaceFingerprint: preCritiqueFp,
          pendingRepairFeedback: critique.feedback ?? critique.criticEnvelope.summary,
        });
        return;
      }
    }
    input.pushEvent({
      type: "NODE_REJECTED",
      nodeId: input.nodeSpec.id,
      stageId: input.stageId,
      handoff: critique.criticEnvelope,
      extraHandoff: env,
      targetNodeId: input.nodeSpec.id,
      feedback: critique.feedback ?? critique.criticEnvelope.summary,
      preserveWarmSession: Boolean(input.sessionWarm),
    });
    return;
  }
  if (critique?.action === "block") {
    input.pushEvent({
      type: "NODE_BLOCKED",
      nodeId: input.nodeSpec.id,
      stageId: input.stageId,
      handoff: env,
      ...(extraHandoff ? { extraHandoff } : {}),
      ...addUsage,
      reason: critique.blockReason ?? "独立盲审未通过，已拦截自动落地。",
    });
    return;
  }
  if (critique?.action === "needs_input") {
    input.pushEvent({
      type: "NODE_NEEDS_INPUT",
      nodeId: input.nodeSpec.id,
      stageId: input.stageId,
      handoff: env,
      ...(extraHandoff ? { extraHandoff } : {}),
      ...addUsage,
      fromBlindCritique: true,
      questions: critique.questionsForUser ?? [critique.criticEnvelope?.summary ?? "独立盲审需要你确认"],
      escalationTarget: critique.escalationTarget ?? "user",
      sessionWarm: input.sessionWarm,
    });
    return;
  }

  if (critique?.skippedNote && !env.openRisks.includes(critique.skippedNote)) {
    env = { ...env, openRisks: [...env.openRisks, critique.skippedNote] };
    if (!input.store.isClosed() && input.store.getHandoff(env.id)) input.store.saveHandoff(env);
  }

  // Post-critique gate: re-verify live mandate rev, cancellation, and newly arrived pending inputs before landing!
  const didPassCritique = Boolean(alreadyCritiqued || critique?.trigger.shouldCritique);
  let postWaitFp: string | null = null;
  if (!hasDownstream) {
    input.syncLiveReuseAttestations();
    const stalePost = buildStaleMandateNodeEvent({
      state: input.state, nodeId: input.nodeSpec.id, stageId: input.stageId, readOnly: isRoleReadOnly(input.authorRole),
      store: input.store, mandateId: input.mandateId, env, onSynced: input.onMandateSynced,
    });
    if (stalePost) {
      input.pushEvent(attachUsageToStaleEvent(stalePost, extraHandoff, addUsage));
      return;
    }
    const wPost = await waitForPendingInputAdjudication(input.store, input.flowId, input.mandateId, env.mandateRev, input.nodeSignal);
    if (input.isInternalAbort()) return;
    if (input.isCancelled()) { input.pushEvent({ type: "FLOW_CANCEL", reason: "Cancelled by user.", handoff: env, ...(extraHandoff ? { extraHandoff } : {}), ...addUsage }); return; }
    // Re-check mandate revision in case revision arrived during pending-input wait!
    input.syncLiveReuseAttestations();
    const staleAfterWait = buildStaleMandateNodeEvent({
      state: input.state, nodeId: input.nodeSpec.id, stageId: input.stageId, readOnly: isRoleReadOnly(input.authorRole),
      store: input.store, mandateId: input.mandateId, env, onSynced: input.onMandateSynced,
    });
    if (staleAfterWait) {
      input.pushEvent(attachUsageToStaleEvent(staleAfterWait, extraHandoff, addUsage));
      return;
    }
    postWaitFp = computeWorkspaceFingerprint(input.cwd);
    if (!wPost.settled) {
      const critiqueStillValid = didPassCritique && postWaitFp === preCritiqueFp && verifyDeliveredArtifactsMatchDisk(input.cwd, delivery).ok;
      holdForPending(wPost.openInputs, {
        ...(extraHandoff ? { extraHandoff } : {}),
        ...addUsage,
        handoffWorkspaceFingerprint: preCritiqueFp,
        ...(critiqueStillValid ? { critiquedHandoffId: env.id, critiquedWorkspaceFingerprint: postWaitFp } : {}),
      });
      return;
    }
  }

  // Final pre-landing verification: refuse to land if artifacts or critiqued sandbox drifted after review!
  const preLandFp = postWaitFp ?? computeWorkspaceFingerprint(input.cwd);
  const preLandArt = verifyDeliveredArtifactsMatchDisk(input.cwd, delivery);
  if (!preLandArt.ok || (didPassCritique && preLandFp !== preCritiqueFp)) {
    input.pushEvent({
      type: "NODE_BLOCKED",
      nodeId: input.nodeSpec.id,
      stageId: input.stageId,
      handoff: env,
      ...(extraHandoff ? { extraHandoff } : {}),
      ...addUsage,
      reason: preLandArt.reason ?? "Workspace contents changed after independent blind critique; landing blocked until re-verified.",
    });
    return;
  }

  let commitRef: string | null = null;
  let commitSha: string | null = null;
  if (input.worktreePath && input.worktreeManager && !isRoleReadOnly(input.authorRole)) {
    const candidate = {
      worktreePath: input.worktreePath, flowId: input.flowId, nodeId: input.nodeSpec.id, summary: env.summary,
    };
    if (resolution) {
      const manager = input.worktreeManager;
      if (!manager.verifyConflictCheckout || !manager.stageResolution) throw new Error("Missing merge review support");
      manager.verifyConflictCheckout(input.projectCwd, input.flowId, resolution);
      const tree = manager.stageResolution(resolution, env);
      input.pushEvent({ type: "RESOLUTION_REVIEWED", nodeId: candidate.nodeId, stageId: input.stageId, tree, handoff: env, extraHandoff, ...addUsage });
      return;
    }
    const prepared = await input.worktreeManager.prepareCandidateCommit(candidate);
    commitRef = prepared.commitRef;
    if (input.state.nodes[input.nodeSpec.id]?.effectiveWorkspace === "inherit" || input.nodeSpec.workPackageId) {
      commitSha = prepared.candidateCommitSha;
    }
    if (input.isInternalAbort()) return;
  }
  input.pushEvent({
    type: "NODE_SUCCEEDED",
    nodeId: input.nodeSpec.id,
    stageId: input.stageId,
    handoff: env,
    ...(extraHandoff ? { extraHandoff } : {}),
    ...addUsage,
    sessionWarm: input.sessionWarm,
    commitRef,
    commitSha,
  });
}
