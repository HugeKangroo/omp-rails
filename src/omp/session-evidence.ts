import { isToolBlock } from "./turn-origin.ts";
import { TurnTracker } from "../core/policy.ts";
import type { ObservedToolCall } from "../core/types.ts";
import { evaluateRoleBoundaryViolations } from "../flow/handoff.ts";
import type { ActiveTurnBindings } from "./session-pool.ts";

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
  const calls = new Map(cur.childTracker.getObservedCalls().map(call => [call.toolCallId, call]));
  const messages = Array.isArray(history) ? history.slice(cur.turnStartMessageIndex).filter(record) : [];
  const argsByCallId = new Map<string, unknown>();
  for (const m of messages) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (record(part) && isToolBlock(part) && typeof part.id === "string") argsByCallId.set(part.id, part.arguments ?? part.input ?? part.args);
    }
  }
  const fallbackTracker = new TurnTracker();
  for (const m of messages) {
    if (m.role !== "toolResult" || typeof m.toolCallId !== "string" || calls.has(m.toolCallId)) continue;
    const parsed = fallbackTracker.recordToolExecutionEnd(cur.stepCtx.cwd, {
      toolCallId: m.toolCallId, toolName: typeof m.toolName === "string" ? m.toolName : "unknown",
      args: m.args ?? m.input ?? argsByCallId.get(m.toolCallId), result: m, output: m.output, details: m.details,
      exitCode: typeof m.exitCode === "number" ? m.exitCode : undefined, isError: m.isError === true, stageId: cur.stageId,
    });
    calls.set(m.toolCallId, { ...parsed, timestamp: typeof m.timestamp === "string" ? m.timestamp : parsed.timestamp });
  }
  return [...calls.values()];
}
