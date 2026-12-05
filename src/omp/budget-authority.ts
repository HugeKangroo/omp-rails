import type { EnhanceStore } from "../core/store.ts";
import type { FlowMachineState, PersistedFlowCheckpoint } from "../core/types.ts";
import { classifyBudgetPauseReply, getBudgetPause } from "../flow/budget-pause.ts";
import { captureUserTranscriptCursor } from "./flow-delivery.ts";
import type { WorkspaceHub } from "./hub.ts";

// Legacy linear checkpoints may omit the machine. Unreadable persisted
// state must never turn a protected decision into an unrestricted mutation.
export function readCheckpointMachine(cp: PersistedFlowCheckpoint | null): FlowMachineState | null {
  if (cp?.machineStateJson == null) return null;
  try {
    const state = JSON.parse(cp.machineStateJson) as FlowMachineState;
    if (!state || typeof state.status !== "string" || !Array.isArray(state.nodeOrder)
      || !state.nodes || typeof state.nodes !== "object" || Array.isArray(state.nodes)
      || state.nodeOrder.some(id => typeof state.nodes[id]?.status !== "string")
      || (state.pendingBudgetPause != null && !["critique", "flow_cost", "flow_wall_clock"].includes(state.pendingBudgetPause.kind))) {
      throw new Error("Invalid machine state");
    }
    return state;
  } catch {
    throw new Error(`Flow "${cp.flowId}" checkpoint is unreadable. Restore the checkpoint before changing or resuming this Flow.`);
  }
}

export function checkpointBudgetPause(cp: PersistedFlowCheckpoint | null) {
  const state = readCheckpointMachine(cp);
  return state ? getBudgetPause(state) : undefined;
}

// Match reviseMandate's binding rules. Supplying a fresh goal with no IDs
// creates a private draft. A field-only edit may target an older session draft
// that a Flow references solely through flow_runs.mandate_id.
export function mandateCheckpoint(store: EnhanceStore, ref: {
  flowId?: string; mandateId?: string; sessionId: string; goal?: string;
}): PersistedFlowCheckpoint | null {
  if (!ref.flowId && !ref.mandateId && ref.goal) return null;
  const binding = store.resolveMandateBinding(ref);
  if (binding.flowId) return store.getFlowCheckpoint(binding.flowId);
  return binding.mandate ? store.findFlowCheckpointByMandate(binding.mandate.id) : null;
}

// Explicit slash commands are direct user actions. Model-issued tools must
// match the current user's decision before consuming replies or mutating state.
export function authorizeBudgetTool(
  hub: WorkspaceHub, flowId: string, ctx: unknown,
  request: { action: "cancel" } | { action: "revise" | "resume"; reply?: string },
): boolean {
  if (hub.isSelfResumeBlockedDuringWakeup(flowId, ctx)) return false;
  const actual = captureUserTranscriptCursor(ctx)?.lastUserText.trim() ?? "";
  const decision = classifyBudgetPauseReply(actual);
  if (request.action === "cancel") return decision === "cancel";
  if (request.action === "revise") return decision === "revise" && (request.reply === undefined || actual === request.reply.trim());
  return decision !== "unclear" && decision === classifyBudgetPauseReply(request.reply ?? "")
    && (decision !== "revise" || actual === request.reply?.trim());
}
