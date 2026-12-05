import type { FlowCommand, FlowEvent, FlowMachineState } from "../core/graph-types.ts";
import type { Mandate } from "../core/types.ts";
import type { ExecuteFlowGraphInput } from "./executor.ts";
import { resolutionDelivery } from "./merge-handoff.ts";
import { verifyDeliveredArtifactsMatchDisk } from "./settle-handoff.ts";

export function publishReviewedResolution(
  input: ExecuteFlowGraphInput, state: FlowMachineState,
  cmd: Extract<FlowCommand, { type: "PUBLISH_RESOLUTION" }>, live: () => Mandate,
): FlowEvent {
  const { nodeId, stageId } = cmd;
  const rt = state.nodes[nodeId], conflict = rt?.resolution, receipt = conflict?.publication;
  const manager = input.worktreeManager;
  if (!receipt || !conflict || !manager?.verifyConflictCheckout || !manager.stageResolution || !manager.publishResolution) {
    throw new Error("Missing reviewed resolution or publication support");
  }
  // A failed durable write (including loss of lease) must stop this owner.
  input.onStateChange?.(state, { strictPersist: true });
  if (input.signal?.aborted || input.observer?.isCancelled?.()) return { type: "FLOW_CANCEL", reason: "Cancelled before resolution publication" };
  const handoff = receipt.handoff;
  try {
    const mandate = live();
    if (mandate.id !== state.mandateId || mandate.rev !== handoff.mandateRev) throw new Error("Mandate changed since resolution review");
    if (rt?.worktreePath !== conflict.worktreePath) throw new Error("Lost reviewed conflict checkout");
    manager.verifyConflictCheckout(input.cwd, input.flowId, conflict);
    const disk = verifyDeliveredArtifactsMatchDisk(conflict.worktreePath, resolutionDelivery(handoff, conflict));
    if (!disk.ok) throw new Error(disk.reason);
    if (manager.stageResolution(conflict, handoff, receipt.tree) !== receipt.tree) throw new Error("Reviewed merge tree changed");
  } catch (err) {
    return { type: "RESOLUTION_INVALIDATED", nodeId, stageId, reason: String(err) };
  }
  try {
    const candidate = manager.publishResolution(input.flowId, nodeId, conflict, receipt);
    return { type: "NODE_SUCCEEDED", nodeId, stageId, handoff, commitRef: candidate.commitRef, commitSha: candidate.candidateCommitSha };
  } catch (err) {
    // Retain review for transient failures, including a crash after update-ref.
    return { type: "NODE_HOST_ERROR", nodeId, stageId, error: String(err), retryable: false };
  }
}
