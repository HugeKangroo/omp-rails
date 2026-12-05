import type { FlowMachineState, PersistedFlowCheckpoint } from "../core/types.ts";
import { classifyBudgetPauseReply, getBudgetPause } from "../flow/budget-pause.ts";
import { captureUserTranscriptCursor } from "./flow-delivery.ts";
import type { WorkspaceHub } from "./hub.ts";

export function checkpointBudgetPause(cp: PersistedFlowCheckpoint | null) {
  if (!cp?.machineStateJson || cp.status !== "waiting_input") return;
  return getBudgetPause(JSON.parse(cp.machineStateJson) as FlowMachineState);
}

// Explicit slash commands are direct user actions. Model-issued tools must
// match the current user's decision before consuming replies or mutating state.
export function authorizeBudgetTool(
  hub: WorkspaceHub, flowId: string, ctx: unknown,
  request: { action: "cancel" | "revise" } | { action: "resume"; reply?: string },
): boolean {
  if (hub.isSelfResumeBlockedDuringWakeup(flowId, ctx)) return false;
  const actual = captureUserTranscriptCursor(ctx)?.lastUserText.trim() ?? "";
  const decision = classifyBudgetPauseReply(actual);
  if (request.action !== "resume") return decision === request.action;
  return decision !== "unclear" && decision === classifyBudgetPauseReply(request.reply ?? "")
    && (decision !== "revise" || actual === request.reply?.trim());
}
