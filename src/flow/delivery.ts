import type { FlowMachineState, PendingLanding } from "../core/graph-types.ts";
import type { HandoffEnvelope } from "../core/types.ts";
import { appendBoardEntrySafe, buildStaleMandateNodeEvent, completeDeliveredMandate, finalizeMandateOrBlockState } from "./board.ts";
import { collectDeliveryExpectations, verifyCandidateCommitAgainstExpectations, verifyWorkspaceDelivery } from "./delivery-verify.ts";
import type { ExecuteFlowGraphInput } from "./executor.ts";
import type { WorktreeManagerLike } from "./executor-gate.ts";
import { computeAncestorMap } from "./graph.ts";
import { applyLatePendingInputHold } from "./settle-handoff.ts";
import { resolveFlowDeliveryNodeId } from "./work-packages.ts";

// A late hold can outlive its mandate. Use normal revision reconciliation and
// repair limits. Keep the existing candidate until a writer actually starts.
export function pendingSoloRevision(state: FlowMachineState, input: ExecuteFlowGraphInput) {
  if (!state.pendingLanding || state.pendingBudgetPause) return;
  const nodeId = state.deliveryNodeId ?? resolveFlowDeliveryNodeId(state);
  const env = nodeId ? state.nodes[nodeId]?.lastHandoff : undefined;
  if (!nodeId || !env) return;
  const event = buildStaleMandateNodeEvent({
    state, nodeId, env, store: input.store, mandateId: input.mandate.id, readOnly: false,
  });
  return event?.type === "MANDATE_REVISED" ? event : undefined;
}

// Independent terminal merges used to apply separately, losing atomicity. Combine their
// immutable tips once, then check the whole tree. A held combined SHA remains pinned on resume.
async function combineIndependentTips(state: FlowMachineState, manager: WorktreeManagerLike): Promise<PendingLanding> {
  const pending = state.pendingLanding!;
  const ancestors = computeAncestorMap(state.spec.nodes);
  const committed = state.spec.nodes.filter((n) => state.nodes[n.id]?.status === "succeeded" && state.nodes[n.id]?.commitSha);
  const tips = committed.filter((n) => !committed.some((other) => ancestors.get(other.id)?.has(n.id)));
  if (tips.length <= 1) return pending;
  const merges = committed.filter((n) => n.kind === "merge");
  const modes = merges.filter((n) => !merges.some((other) => ancestors.get(other.id)?.has(n.id))).map((n) => n.merge?.landingMode ?? "apply");
  if (new Set(modes).size > 1) throw new Error("Independent terminal merges have conflicting landing modes");
  const sourceRefs = Object.fromEntries(tips.map((n) => [n.id, state.nodes[n.id]!.commitSha!]));
  if (!Object.values(sourceRefs).includes(pending.candidateCommitSha)) return pending;
  const combined = await manager.prepareMergeCandidate({ cwd: state.cwd, flowId: state.flowId, nodeId: "_delivery", sourceRefs });
  if (!combined.ok) throw new Error(combined.summary);
  if (combined.baseRef !== pending.baseRef) throw new Error("Candidate landing base changed");
  return { ...pending, candidateCommitSha: combined.candidateCommitSha };
}

function land(
  state: FlowMachineState,
  candidate: PendingLanding,
  manager: WorktreeManagerLike,
): FlowMachineState {
  const { cwd, flowId } = state, { candidateCommitSha: commitSha, baseRef } = candidate;
  const expected = collectDeliveryExpectations(state);
  const applied = candidate.mode === "apply"
    ? manager.applyVerifiedCommitToMain({
        cwd, flowId, landingBaseRef: baseRef, commitSha,
        checkUnchanged: (changed) => verifyWorkspaceDelivery(cwd, expected, changed),
      })
    : undefined;
  const mainWorkspaceModified = Boolean(state.mainWorkspaceModified || applied?.mainWorkspaceModified);
  let preview: ReturnType<WorktreeManagerLike["publishPreview"]> | undefined;
  if (!applied?.ok) {
    try { preview = manager.publishPreview({ cwd, flowId, commitSha }); }
    catch (err) { preview = { ok: false, error: String(err) }; }
  }
  const mergedRef = preview?.ok ? preview.branch : null;
  const result = { ...state, mergedCommitSha: commitSha, mergedRef, mainWorkspaceModified };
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
    if (sandbox && !state.pendingLanding && state.status !== "waiting_input" && state.status !== "interrupted" && state.status !== "blocked") {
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
    if (state.pendingLanding && manager && !sandbox) {
      state = { ...state, pendingLanding: await combineIndependentTips(state, manager) };
    }
    const candidate = state.pendingLanding;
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
        verifyCandidateCommitAgainstExpectations({
          cwd, verificationCwd: worktreePath, worktreeManager: manager,
          ...candidate, ...collectDeliveryExpectations(state),
        });
        return checked;
      });
    } else {
      state = finalizeMandateOrBlockState(state, store, input.mandate.id, finalEnvelope, cwd);
      if (state.status === "completed") state = hold() ?? state;
      if (state.status === "completed") verifyWorkspaceDelivery(cwd, collectDeliveryExpectations(state));
    }
    if (state.status === "completed") {
      // Re-read authorisation after asynchronous checkout and before the synchronous publication.
      if (input.signal?.aborted || input.observer?.isCancelled?.()) return { ...state, status: "cancelled", reason: "Cancelled before landing." };
      if (finalEnvelope && store.getMandate(input.mandate.id)?.rev !== finalEnvelope.mandateRev) throw new Error("Mandate revised before landing");
      state = hold() ?? state;
      if (state.status === "completed" && candidate && manager) state = land(state, candidate, manager);
      if (state.status === "completed") state = completeDeliveredMandate(state, store, input.mandate.id, finalEnvelope);
    }
  } catch (err) {
    state = {
      ...state, status: "blocked", reason: `Final delivery blocked: ${err instanceof Error ? err.message : String(err)}`,
      endedAt: new Date().toISOString(),
    };
  }
  input.onStateChange?.(state);
  if (state.status === "completed" && manager && (sandbox || state.mergedCommitSha)) {
    await manager.cleanupFlowWorktrees(cwd, flowId);
    for (const rt of Object.values(state.nodes)) rt.worktreePath = null;
    state.preparingWorktreeGroups = undefined;
    input.onStateChange?.(state);
  }
  appendBoardEntrySafe(store, flowId, { kind: "done", speaker: "flow", target: "all", text: `[${state.status}] ${state.reason ?? state.spec.goal}` });
  return state;
}
