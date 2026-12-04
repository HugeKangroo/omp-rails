import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { snapshotWorkspace } from "../core/fs.ts";
import type { FlowEvent, FlowMachineState, FlowNodeRuntime, FlowNodeSpec } from "../core/graph-types.ts";
import { isRoleReadOnly } from "../core/policy.ts";
import type { EnhanceStore } from "../core/store.ts";
import type { HandoffEnvelope, Mandate, RoleSpec, UsageSummary } from "../core/types.ts";
import { evaluateBlindCritiqueTrigger, maybeRunSoloBlindCritique } from "./blind-critique.ts";
import { buildStaleMandateNodeEvent, formatPendingHoldReason, waitForPendingInputAdjudication } from "./board.ts";
import type { WorktreeManagerLike } from "./executor-gate.ts";
import type { FlowObserver, RoleSessionRunner, RoleSupervisorConfig } from "./orchestrator.ts";

const SIMPLE_CONTINUE_REPLY_RE = /^(?:continue|ok|okay|yes|y|go|proceed|approve|approved|resume|继续|同意|批准|放行|好|好的|可以|行|确认)[。!！.\s]*$/i;

export function computeWorkspaceFingerprint(cwd: string): string {
  const snap = snapshotWorkspace(cwd);
  const h = createHash("sha256");
  for (const [rel, entry] of [...snap.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    h.update(`${rel}\0${entry.sha256}\n`);
  }
  return h.digest("hex");
}

export function verifyDeliveredArtifactsMatchDisk(
  cwd: string,
  env: HandoffEnvelope,
): { ok: boolean; reason?: string } {
  for (const art of env.artifacts) {
    if (art.role === "inspected") continue;
    const abs = path.resolve(cwd, art.path);
    if (!existsSync(abs)) {
      return { ok: false, reason: `Delivered artifact "${art.path}" is missing on disk.` };
    }
    try {
      const actual = createHash("sha256").update(readFileSync(abs)).digest("hex");
      if (actual !== art.sha256) {
        return {
          ok: false,
          reason: `Delivered artifact "${art.path}" drifted (${art.sha256.slice(0, 8)} -> ${actual.slice(0, 8)}).`,
        };
      }
    } catch {
      return { ok: false, reason: `Delivered artifact "${art.path}" could not be read on disk.` };
    }
  }
  for (const delPath of env.deletedFiles ?? []) {
    if (existsSync(path.resolve(cwd, delPath))) {
      return { ok: false, reason: `Deleted file "${delPath}" reappeared on disk.` };
    }
  }
  return { ok: true };
}

export function isHeldWorkspaceIntact(cwd: string, env: HandoffEnvelope, rt: FlowNodeRuntime): boolean {
  if (!verifyDeliveredArtifactsMatchDisk(cwd, env).ok) return false;
  const curFp = computeWorkspaceFingerprint(cwd);
  if (rt.handoffWorkspaceFingerprint && curFp !== rt.handoffWorkspaceFingerprint) return false;
  if (rt.critiquedHandoffId === env.id) {
    if (!rt.critiquedWorkspaceFingerprint || curFp !== rt.critiquedWorkspaceFingerprint) return false;
  }
  return true;
}

export function prepareHeldFlowResume(input: {
  state: FlowMachineState;
  store: EnhanceStore;
  flowId: string;
  liveMandate: Mandate;
  defaultExecCwd: string;
  resumeReplyText?: string;
  nowIso: string;
}): { resumeHeldNodeId?: string; stayHeldReason?: string } {
  const { state, store, flowId, liveMandate, defaultExecCwd } = input;
  const openP = !store.isClosed() ? store.listOpenPendingFlowInputs(flowId) : [];

  if (state.pendingInputHeld) {
    const heldId = state.nodeOrder.find((id) => state.nodes[id]?.status === "ready" && state.nodes[id]?.lastHandoff);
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

  if (state.status === "waiting_input" && openP.length === 0 && input.resumeReplyText && SIMPLE_CONTINUE_REPLY_RE.test(input.resumeReplyText.trim())) {
    const budgetNodeId = state.nodeOrder.find(
      (id) => state.nodes[id]?.status === "waiting_input" && state.nodes[id]?.pendingCritiqueBudgetPause && state.nodes[id]?.lastHandoff,
    );
    const bRt = budgetNodeId ? state.nodes[budgetNodeId] : undefined;
    if (budgetNodeId && bRt?.lastHandoff) {
      bRt.pendingCritiqueBudgetPause = false;
      const bCwd = bRt.worktreePath ?? defaultExecCwd;
      if (bRt.lastHandoff.mandateRev >= liveMandate.rev && isHeldWorkspaceIntact(bCwd, bRt.lastHandoff, bRt)) {
        state.budgetBaselineCostUsd = state.totalUsage?.costUsd ?? 0;
        state.segmentStartedAt = input.nowIso;
        state.reason = undefined;
        bRt.questionsForUser = [];
        return { resumeHeldNodeId: budgetNodeId };
      }
    }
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
  if (dRt) {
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

export async function finalizeSandboxLanding(input: {
  cwd: string;
  flowId: string;
  sandboxCwd: string;
  summary: string;
  state: FlowMachineState;
  worktreeManager: WorktreeManagerLike;
  onStateChange?: (state: FlowMachineState) => void;
}): Promise<FlowMachineState> {
  let state = input.state;
  if (state.status === "completed" && input.worktreeManager.landFlowSandbox) {
    const landRes = await input.worktreeManager.landFlowSandbox({
      cwd: input.cwd,
      sandboxCwd: input.sandboxCwd,
      flowId: input.flowId,
      summary: input.summary,
    });
    if (landRes.ok) {
      if (landRes.mergedCommitSha) {
        state = { ...state, mergedCommitSha: landRes.mergedCommitSha };
        input.onStateChange?.(state);
      }
    } else {
      state = {
        ...state,
        status: "waiting_input",
        mergedRef: landRes.mergedRef ?? state.mergedRef,
        ...(landRes.mergedCommitSha ? { mergedCommitSha: landRes.mergedCommitSha } : {}),
        reason: landRes.summary,
        endedAt: null,
      };
      input.onStateChange?.(state);
    }
  }
  if (state.status !== "waiting_input" && state.status !== "interrupted") {
    await input.worktreeManager.cleanupFlowWorktrees(input.cwd, input.flowId);
  }
  return state;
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
  previewUpdated?: { commitRef: string; commitSha: string } | null;
  skipBlindCritiqueIfAlreadyPassed?: boolean;
  roles: ReadonlyMap<string, RoleSpec>;
  roleOf: (roleId: string) => RoleSpec | undefined;
  runner: RoleSessionRunner;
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
  if (input.isCancelled()) { input.pushEvent({ type: "FLOW_CANCEL", reason: "Cancelled by user." }); return; }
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
  const artifactsIntactPre = verifyDeliveredArtifactsMatchDisk(input.cwd, env).ok;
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
      mode, cwd: input.cwd, state: input.state, nodeSpec: input.nodeSpec, authorRole: input.authorRole,
      envelope: env, attempt: input.attempt, repairRound: input.repairRound, roleOf: input.roleOf,
    });
    const maxCost = input.state.spec.policies.maxCostUsd;
    if (previewTrigger.shouldCritique && maxCost && maxCost > 0) {
      const seenKeys = input.state.countedUsageKeys ?? [];
      const authorUncounted = env.observedUsage && !seenKeys.includes(`env:${env.id}`) ? env.observedUsage.costUsd : 0;
      const projectedTotal = (input.state.totalUsage?.costUsd ?? 0) + authorUncounted;
      const projectedSegment = projectedTotal - (input.state.budgetBaselineCostUsd ?? 0);
      if (projectedSegment >= maxCost) {
        input.pushEvent({
          type: "FLOW_BUDGET_PAUSE",
          nodeId: input.nodeSpec.id,
          stageId: input.stageId,
          handoff: env,
          handoffWorkspaceFingerprint: preCritiqueFp,
          pendingCritiqueBudgetPause: true,
          reason: `Flow reached cost budget ($${projectedTotal.toFixed(4)} / segment limit $${maxCost.toFixed(4)}) before independent blind critique. Reply to approve continuing or cancel.`,
        });
        return;
      }
    }
  }

  const critique = alreadyCritiqued
    ? null
    : await maybeRunSoloBlindCritique({
        cwd: input.cwd, projectCwd: input.projectCwd, store: input.store, state: input.state,
        nodeSpec: input.nodeSpec, stageId: input.stageId, attempt: input.attempt, repairRound: input.repairRound,
        authorRole: input.authorRole, mandate: input.mandate, envelope: env, roles: input.roles, roleOf: input.roleOf,
        runner: input.runner, observer: input.observer, supervisor: input.supervisor, signal: input.nodeSignal,
        enabledPacks: input.enabledPacks,
        ...(rt?.critiqueClarifications?.length ? { critiqueClarifications: rt.critiqueClarifications } : {}),
      });
  if (input.isInternalAbort()) return;
  if (input.isCancelled()) { input.pushEvent({ type: "FLOW_CANCEL", reason: "Cancelled by user." }); return; }

  const extraHandoff = critique?.criticEnvelope;
  const addUsage = !extraHandoff && critique?.usage
    ? { additionalUsage: critique.usage, ...(critique.usageKey ? { additionalUsageKey: critique.usageKey } : {}) }
    : {};

  if (critique?.action === "reject" && critique.criticEnvelope) {
    if (!hasDownstream) {
      const wReject = await waitForPendingInputAdjudication(input.store, input.flowId, input.mandateId, env.mandateRev, input.nodeSignal);
      if (input.isInternalAbort()) return;
      if (input.isCancelled()) { input.pushEvent({ type: "FLOW_CANCEL", reason: "Cancelled by user." }); return; }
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
    if (input.isCancelled()) { input.pushEvent({ type: "FLOW_CANCEL", reason: "Cancelled by user." }); return; }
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
    const postWaitFp = computeWorkspaceFingerprint(input.cwd);
    if (!wPost.settled) {
      const critiqueStillValid = didPassCritique && postWaitFp === preCritiqueFp && verifyDeliveredArtifactsMatchDisk(input.cwd, env).ok;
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
  const preLandFp = computeWorkspaceFingerprint(input.cwd);
  const preLandArt = verifyDeliveredArtifactsMatchDisk(input.cwd, env);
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

  let commitRef: string | null = input.previewUpdated?.commitRef ?? null;
  const commitSha: string | null = input.previewUpdated?.commitSha ?? null;
  if (input.worktreePath && input.worktreeManager) {
    commitRef = await input.worktreeManager.commitNodeWorktree({
      worktreePath: input.worktreePath, flowId: input.flowId, nodeId: input.nodeSpec.id, summary: env.summary,
    });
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
