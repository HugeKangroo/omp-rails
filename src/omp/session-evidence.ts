import { trackHostToolEvent, type ToolExecutionEvent } from "./host-adapter.ts";
import { isToolBlock } from "./turn-origin.ts";
import type { ObservedToolCall } from "../core/types.ts";
import { evaluateRoleBoundaryViolations } from "../flow/handoff.ts";
import type { ActiveTurnBindings } from "./session-pool.ts";

export function trackStageToolEvent(cur: ActiveTurnBindings, type: ToolExecutionEvent, event: unknown): boolean {
  const observed = trackHostToolEvent(cur.childTracker, cur.stepCtx.cwd, type, event, cur.stageId);
  if (!observed) return false;
  cur.touchActivity();
  if (observed.type === "tool_execution_update") return true;
  const { observer, role, nodeId } = cur.stepCtx;
  if (observed.type === "tool_execution_start") observer?.onToolStart?.(cur.stageId, observed.summary);
  else observer?.onToolEnd?.(cur.stageId, observed.call);
  void observer?.drainPendingSteers?.({ roleId: role.id, nodeId, stageId: cur.stageId, phase: "mid_stage" });
  return true;
}

export function watchBoundaryChanges(bindings: ActiveTurnBindings): void {
  const { childTracker, baselineSnap, baselineConfigSnap, stepCtx } = bindings;
  childTracker.onSnapshotRulesChanged = after => {
    if (!baselineSnap) return;
    const audit = evaluateRoleBoundaryViolations({
      cwd: stepCtx.cwd, role: stepCtx.role, before: baselineSnap, after,
      beforeIntegrity: baselineConfigSnap ?? undefined, observedCalls: childTracker.getObservedCalls(),
      concurrentPeerWritableGlobs: stepCtx.concurrentPeerWritableGlobs,
    });
    bindings.boundaryViolations.push(...audit.violations);
  };
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object";

// Fill gaps in the SDK event stream by call identity, scoped to this stage.
export function collectStageCalls(cur: ActiveTurnBindings, history: unknown): ObservedToolCall[] {
  const messages = Array.isArray(history) ? history.slice(cur.turnStartMessageIndex).filter(record) : [];
  const argsByCallId = new Map<string, unknown>();
  for (const m of messages) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (record(part) && isToolBlock(part) && typeof part.id === "string") argsByCallId.set(part.id, part.arguments ?? part.input ?? part.args);
    }
  }
  for (const m of messages) {
    if (m.role !== "toolResult" || typeof m.toolCallId !== "string" || cur.childTracker.hasObservedCall(m.toolCallId)) continue;
    const timestamp = typeof m.timestamp === "number" ? m.timestamp : typeof m.timestamp === "string" ? Date.parse(m.timestamp) : NaN;
    const endedMs = Number.isFinite(new Date(timestamp).getTime()) ? timestamp : undefined;
    cur.childTracker.recordToolExecutionEnd(cur.stepCtx.cwd, {
      toolCallId: m.toolCallId, toolName: typeof m.toolName === "string" ? m.toolName : "unknown",
      args: m.args ?? m.input ?? argsByCallId.get(m.toolCallId), result: m, output: m.output, details: m.details,
      exitCode: typeof m.exitCode === "number" ? m.exitCode : undefined, isError: m.isError === true, stageId: cur.stageId,
    }, { endedMs });
  }
  return cur.childTracker.getObservedCalls();
}
