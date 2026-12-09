import { readUndo } from "./change-refs.ts";
import { retainsRecoveryInputs } from "../core/flow-recovery.ts";
import { randomUUID } from "node:crypto";
import type { FlowCommand, FlowEvent, FlowMachineState, PendingLanding } from "../core/graph-types.ts";
import type { ArtifactRecord, HandoffEnvelope, Mandate } from "../core/types.ts";
import {
  appendBoardEntrySafe, buildStaleMandateNodeEvent, collectStaleMandateRootNodeIds,
  completeDeliveredMandate, finalizeMandateOrBlockState,
} from "./board.ts";
import { deliveryEvidence, collectDeliveryExpectations, netWorkspaceChanges, verifyCandidateCommitAgainstExpectations, verifyWorkspaceDelivery } from "./delivery-verify.ts";
import type { ExecuteFlowGraphInput } from "./executor.ts";
import type { PreparedMerge, WorktreeManagerLike } from "./executor-gate.ts";
import { computeAncestorMap } from "./graph.ts";
import { applyLatePendingInputHold } from "./settle-handoff.ts";
import { excludedBatchNodes } from "./swarm-selection.ts";
import { resolveFlowDeliveryNodeId } from "./work-packages.ts";

// Keep the handoff and pending publication tied to the same merge result and
// the Mandate revision that was current when the merge started.
export function mergeCompletion(
  cmd: Extract<FlowCommand, { type: "RUN_MERGE_NODE" }>, mandate: Mandate,
  result: PreparedMerge, createdAt: string,
): Extract<FlowEvent, { type: "MERGE_COMPLETED" }> & { handoff: HandoffEnvelope } {
  const { nodeId, stageId } = cmd;
  const conflicts = result.ok ? [] : result.conflicts ?? [];
  const handoff: HandoffEnvelope = {
    id: `ho-merge-${randomUUID()}`, mandateId: mandate.id, mandateRev: mandate.rev,
    parentHandoffId: null, fromRole: nodeId, toTarget: "user", verdict: result.ok ? "ready" : "needs_input",
    summary: result.summary,
    artifacts: result.ok && result.mergedArtifacts ? result.mergedArtifacts : [],
    ...(result.ok && result.mergedDeletedFiles?.length ? { deletedFiles: result.mergedDeletedFiles } : {}),
    verifiedFacts: [], openRisks: conflicts,
    ...(conflicts.length ? { questionsForUser: [`Resolve merge conflicts in: ${conflicts.join(", ")}`] } : {}),
    feedbackForUpstream: null, observedUsage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, createdAt,
  };
  return {
    type: "MERGE_COMPLETED", nodeId, stageId, ok: result.ok, summary: result.summary, conflicts, handoff,
    ...(!result.ok && result.checkout ? { checkout: result.checkout } : {}),
    ...(result.ok ? {
      mergedRef: result.commitRef, mergedCommitSha: result.candidateCommitSha,
      pendingLanding: { mode: cmd.config.landingMode ?? "apply", baseRef: result.baseRef, candidateCommitSha: result.candidateCommitSha },
    } : {}),
  };
}

// A late hold can outlive its mandate. Use normal revision reconciliation and
// repair limits for either a single sandbox or a merged candidate.
export function pendingLandingRevision(state: FlowMachineState, input: ExecuteFlowGraphInput) {
  if (state.pendingAuthorization) {
    const live = input.store.getMandate(input.mandate.id), reconciled = state.reconciledMandateRev ?? state.initialMandateRev ?? 1;
    if (!live || live.rev <= reconciled) return;
    const roots = collectStaleMandateRootNodeIds(state, live.rev, state.pendingAuthorization.nodeId);
    return {
      type: "MANDATE_REVISED" as const, mandateRev: live.rev, goal: live.goal,
      targetNodeIds: roots.length > 0 ? roots : [state.pendingAuthorization.nodeId],
      feedback: `Mandate revised to rev ${live.rev} while awaiting authorization; superseding obsolete authorization pause.`,
    };
  }
  if (!state.pendingLanding || state.pendingBudgetPause) return;
  const nodeId = state.deliveryNodeId ?? resolveFlowDeliveryNodeId(state), env = nodeId ? state.nodes[nodeId]?.lastHandoff : undefined;
  if (!nodeId || !env) return;
  const event = buildStaleMandateNodeEvent({ state, nodeId, env, store: input.store, mandateId: input.mandate.id, readOnly: false });
  return event?.type === "MANDATE_REVISED" ? event : undefined;
}

// Independent terminal merges used to apply separately, losing atomicity. Combine their
// immutable tips once, then check the whole tree. A held combined SHA remains pinned on resume.
async function combineIndependentTips(state: FlowMachineState, manager: WorktreeManagerLike): Promise<{ pending: PendingLanding; mergedArtifacts?: ArtifactRecord[]; mergedDeletedFiles?: string[] }> {
  let pending = state.pendingLanding!;
  const ancestors = computeAncestorMap(state.spec.nodes), excluded = excludedBatchNodes(state);
  const committed = state.spec.nodes.filter((n) => !excluded.has(n.id) && state.nodes[n.id]?.status === "succeeded" && state.nodes[n.id]?.commitSha);
  const outerCommitted = committed.filter((n) => !n.workPackageId || !state.nodes[n.spawnedByNodeId ?? ""]?.commitSha);
  const tips = outerCommitted.filter((n) => !outerCommitted.some((other) => ancestors.get(other.id)?.has(n.id)));
  const merges = committed.filter((n) => n.kind === "merge"), outer = merges.filter(n => !n.workPackageId);
  const modes = outer.filter(n => !outer.some(other => ancestors.get(other.id)?.has(n.id))).map(n => n.merge?.landingMode ?? "apply");
  if (new Set(modes).size > 1) throw new Error("Independent terminal merges have conflicting landing modes");
  if (modes.includes("branch_preview") || merges.some(n => n.workPackageId && n.merge?.landingMode === "branch_preview")) pending = { ...pending, mode: "branch_preview" };
  if (tips.length <= 1) return { pending };
  const sourceRefs = Object.fromEntries(tips.map((n) => [n.id, state.nodes[n.id]!.commitSha!]));
  if (!Object.values(sourceRefs).includes(pending.candidateCommitSha)) return { pending };
  const combined = await manager.prepareMergeCandidate({ cwd: state.cwd, flowId: state.flowId, nodeId: "_delivery", sourceRefs });
  if (!combined.ok) throw new Error(combined.summary);
  if (combined.baseRef !== pending.baseRef) throw new Error("Candidate landing base changed");
  return {
    pending: { ...pending, candidateCommitSha: combined.candidateCommitSha },
    ...(combined.mergedArtifacts?.length ? { mergedArtifacts: combined.mergedArtifacts } : {}),
    ...(combined.mergedDeletedFiles?.length ? { mergedDeletedFiles: combined.mergedDeletedFiles } : {}),
  };
}

function land(
  state: FlowMachineState,
  candidate: PendingLanding,
  manager: WorktreeManagerLike,
  input: ExecuteFlowGraphInput,
  authority: { mandateId: string; rev: number; verify: () => void },
  extraExpectations?: { artifacts?: readonly ArtifactRecord[]; deletedFiles?: readonly string[] },
): FlowMachineState {
  const { cwd, flowId } = state, { candidateCommitSha: commitSha, baseRef } = candidate;
  const expected = collectDeliveryExpectations(state, extraExpectations);
  let applied: ReturnType<WorktreeManagerLike["applyVerifiedCommitToMain"]> | undefined;
  if (candidate.mode === "apply") {
    try {
      applied = manager.applyVerifiedCommitToMain({
        cwd, flowId, landingBaseRef: baseRef, commitSha, store: input.store, runnerLeaseToken: input.runnerLeaseToken,
        authorize: authority.verify, checkUnchanged: changed => verifyWorkspaceDelivery(cwd, expected, changed),
      });
    } catch (error) {
      // A wrapper or the store can fail after Git recorded an actual write.
      let written = false;
      try { written = readUndo(cwd, flowId)?.after === commitSha; } catch { /* No verifiable receipt. */ }
      applied = { ok: false, error: String(error), mainWorkspaceModified: written };
    }
  }
  const mainWorkspaceModified = Boolean(state.mainWorkspaceModified || applied?.mainWorkspaceModified);
  let preview: ReturnType<WorktreeManagerLike["publishPreview"]> | undefined;
  if (!applied?.ok) {
    try {
      const authorization = { mandateId: authority.mandateId, rev: authority.rev, evidence: deliveryEvidence(state) };
      authority.verify();
      preview = manager.publishPreview({ cwd, flowId, commitSha, baseRef, authorization });
    }
    catch (err) { preview = { ok: false, error: String(err) }; }
  }
  const mergedRef = preview?.ok ? preview.branch : null;
  const result = { ...state, mergedCommitSha: commitSha, mergedRef, mainWorkspaceModified, previewBase: preview?.ok ? preview.previewBase : undefined };
  if ((applied && !applied.ok) || (preview && !preview.ok)) {
    const reason = [
      applied?.error, preview && !preview.ok ? preview.error : undefined,
      `mainWorkspaceModified=${mainWorkspaceModified}`,
      mergedRef ? `Recovery preview: ${mergedRef} (${commitSha})` : `Preserved internal candidate: ${commitSha}`,
    ].filter(Boolean).join(". ");
    return {
      ...result, status: "waiting_input", reason, endedAt: null,
      pendingLanding: { ...candidate, previewBranch: mergedRef ?? undefined },
    };
  }
  return { ...result, pendingLanding: undefined };
}

export async function finishFlowDelivery(
  input: ExecuteFlowGraphInput,
  initial: FlowMachineState,
  finalEnvelope: HandoffEnvelope | null,
  sandbox: { sandboxCwd: string; baseRef: string } | null,
): Promise<FlowMachineState> {
  const { cwd, flowId, store, worktreeManager: manager } = input;
  let state = initial;
  if (state.status !== "completed") {
    if (sandbox && !state.pendingLanding && !retainsRecoveryInputs(state.status)) {
      if (input.store && !input.store.isClosed()) input.onStateChange?.(state, { strictPersist: true });
      await manager?.cleanupFlowWorktrees(cwd, flowId);
    }
    return state;
  }
  const hold = () => applyLatePendingInputHold({
    state, store, flowId, defaultExecCwd: cwd, finalEnvelope,
    deliveryNodeId: state.deliveryNodeId ?? resolveFlowDeliveryNodeId(state), nowIso: new Date().toISOString(),
  });
  try {
    if (sandbox && !state.pendingLanding) {
      if (!manager) throw new Error("Missing sandbox manager");
      const prepared = await manager.prepareCandidateCommit({
        worktreePath: sandbox.sandboxCwd, flowId, nodeId: "_flow", summary: finalEnvelope?.summary ?? state.spec.goal,
      });
      state = {
        ...state, pendingLanding: { mode: "apply", baseRef: sandbox.baseRef, candidateCommitSha: prepared.candidateCommitSha },
      };
    }
    let combinedExtra: { artifacts?: readonly ArtifactRecord[]; deletedFiles?: readonly string[] } | undefined;
    if (state.pendingLanding && manager && !sandbox) {
      const comb = await combineIndependentTips(state, manager);
      state = { ...state, pendingLanding: comb.pending };
      if (comb.mergedArtifacts?.length || comb.mergedDeletedFiles?.length) {
        combinedExtra = { artifacts: comb.mergedArtifacts, deletedFiles: comb.mergedDeletedFiles };
      }
    }
    const candidate = state.pendingLanding;
    const mandateId = input.mandate.id;
    const rev = finalEnvelope?.mandateRev ?? store.getMandate(mandateId)?.rev;
    const verify = () => {
      const current = store.getMandate(mandateId);
      if (!current || current.rev !== rev || current.status === "archived") throw new Error("Mandate revised before landing");
      if (input.observer?.isPaused?.()) throw new Error("Paused before landing.");
      if (input.signal?.aborted || input.observer?.isCancelled?.()) throw new Error("Cancelled before landing.");
      if (store.listOpenPendingFlowInputs(flowId).length) throw new Error("Pending input before landing");
    };
    if (!candidate && state.spec.nodes.some((n) => n.kind === "merge" && state.nodes[n.id]?.status === "succeeded")) {
      throw new Error("Legacy merged checkpoint lacks a verified landing base. Preserve it and review the previous landing before retrying.");
    }
    if (candidate) {
      if (!manager?.withCommitWorktree) throw new Error("Cannot inspect the pinned candidate");
      // A crash or a lost lease must never leave a 'completed' checkpoint before publication.
      input.onStateChange?.({ ...state, status: "running", endedAt: null }, { strictPersist: true });
      state = await manager.withCommitWorktree({
        cwd, flowId, nodeId: "final-check", commitRef: candidate.candidateCommitSha,
      }, async ({ worktreePath, commitSha }) => {
        if (commitSha !== candidate.candidateCommitSha) throw new Error("Candidate SHA mismatch");
        const checked = finalizeMandateOrBlockState(state, store, input.mandate.id, finalEnvelope, worktreePath);
        if (checked.status !== "completed") return checked;
        const held = hold();
        if (held) return held;
        const netChangedFiles = verifyCandidateCommitAgainstExpectations({
          cwd, verificationCwd: worktreePath, worktreeManager: manager,
          ...candidate, ...collectDeliveryExpectations(state, combinedExtra),
        });
        return { ...checked, netChangedFiles };
      });
    } else {
      state = finalizeMandateOrBlockState(state, store, input.mandate.id, finalEnvelope, cwd);
      if (state.status === "completed") state = hold() ?? state;
      if (state.status === "completed") {
        const expected = collectDeliveryExpectations(state);
        verifyWorkspaceDelivery(cwd, expected);
        state = { ...state, netChangedFiles: netWorkspaceChanges(store, state, expected) };
      }
    }
    // Re-read authorisation after asynchronous checkout and before the synchronous publication.
    if (input.observer?.isPaused?.()) {
      state = { ...state, status: "interrupted", reason: input.observer.getPauseReason?.() ?? "Paused before landing.", endedAt: new Date().toISOString() };
    } else if (input.signal?.aborted || input.observer?.isCancelled?.()) {
      state = { ...state, status: "cancelled", reason: "Cancelled before landing." };
    } else if (state.status === "completed") {
      if (finalEnvelope && store.getMandate(input.mandate.id)?.rev !== finalEnvelope.mandateRev) throw new Error("Mandate revised before landing");
      state = hold() ?? state;
      if (state.status === "completed" && candidate && manager) {
        if (!rev) throw new Error("Missing verified Mandate revision");
        state = land(state, candidate, manager, input, { mandateId, rev, verify }, combinedExtra);
      }
      if (state.status === "completed") state = completeDeliveredMandate(state, store, input.mandate.id, finalEnvelope);
    }
  } catch (err) {
    state = {
      ...state, status: "blocked", reason: `Final delivery blocked: ${err instanceof Error ? err.message : String(err)}`,
      endedAt: new Date().toISOString(),
    };
  }
  return settleDelivery(input, state);
}

export async function settleDelivery(input: ExecuteFlowGraphInput, state: FlowMachineState): Promise<FlowMachineState> {
  const { cwd, flowId, store, worktreeManager: manager } = input;
  const cancelled = state.status === "cancelled";
  if (cancelled) {
    state = { ...state, endedAt: new Date().toISOString(), pendingLanding: undefined, pendingInputHeld: false };
  }
  const allocated = Object.values(state.nodes).some(rt => rt.worktreePath);
  const needsCleanup = Boolean(manager && (cancelled || (state.status === "completed" && (state.mergedCommitSha || allocated))));
  const strict = Boolean(needsCleanup && input.store && !input.store.isClosed());
  // Persist before removing recovery data. A lost lease must not allow an old owner to clean another executor's worktrees.
  input.onStateChange?.(state, { strictPersist: strict });
  if (needsCleanup && manager) {
    try {
      await manager.cleanupFlowWorktrees(cwd, flowId);
      for (const rt of Object.values(state.nodes)) rt.worktreePath = null;
      state.preparingWorktreeGroups = undefined;
    } catch (err) {
      state = { ...state, reason: `${state.reason ?? state.status}. Worktree cleanup failed: ${String(err)}` };
    }
    input.onStateChange?.(state, { strictPersist: strict });
  }
  appendBoardEntrySafe(store, flowId, { kind: "done", speaker: "flow", target: "all", text: `[${state.status}] ${state.reason ?? state.spec.goal}` });
  return state;
}
