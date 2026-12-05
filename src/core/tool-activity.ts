import type { ObservedToolCall, SupervisorActiveTool, SupervisorCompletedError } from "./types.ts";

interface InFlightTool {
  toolCallId: string; name: string; startedMs: number; lastActivityMs: number; summary: string;
  input: unknown; preShas?: Map<string, string>;
}

const seconds = (ms: number) => Math.max(0, Math.round(ms / 100) / 10);

// Insertion order selects the newest outstanding start. Updates, duplicate
// starts and a sibling finishing out of order cannot change that selection.
export class ToolActivity {
  private readonly active = new Map<string, InFlightTool>();
  private lastOutcomeMs = -Infinity;
  revision = 0;
  lastCompletedError?: SupervisorCompletedError;

  constructor(readonly now: () => number) {}

  reset(): void {
    this.active.clear();
    this.revision = 0;
    this.lastOutcomeMs = -Infinity;
    this.lastCompletedError = undefined;
  }

  start(id: string | undefined, name: string, summary: string, input: unknown): InFlightTool | undefined {
    const toolCallId = id || `anonymous-${crypto.randomUUID()}`;
    if (this.active.has(toolCallId)) return;
    const startedMs = this.now();
    const tool = { toolCallId, name, startedMs, lastActivityMs: startedMs, summary, input };
    this.active.set(toolCallId, tool);
    this.revision++;
    return tool;
  }

  update(toolCallId: string): boolean {
    const tool = this.active.get(toolCallId);
    if (!tool) return false; // Detached background updates may outlive a completed call.
    this.revision++;
    tool.lastActivityMs = Math.max(tool.lastActivityMs, this.now());
    return true;
  }

  take(toolCallId: string | undefined, name: string): InFlightTool | undefined {
    // Legacy end events may omit the ID. Never guess among concurrent calls
    // or transfer inputs across explicitly different IDs.
    const only = !toolCallId && this.active.size === 1 ? this.active.values().next().value : undefined;
    const tool = toolCallId ? this.active.get(toolCallId) : only?.name === name ? only : undefined;
    if (!tool) return;
    this.active.delete(tool.toolCallId);
    // Retiring a newer sibling (even a synthetic skip) must not revive an
    // error that it superseded while an older sibling was still running.
    if (this.lastCompletedError && tool.startedMs >= this.lastCompletedError.endedMs) this.lastCompletedError = undefined;
    return tool;
  }

  complete(call: ObservedToolCall, endedMs: number | undefined, historical = false): void {
    this.revision++;
    // A replay without a trustworthy end time cannot authorize immediate
    // abort. Prefer success when two replayed outcomes tie at clock precision.
    if (call.executionOutcome === "not_executed") return;
    if (endedMs === undefined || !Number.isFinite(endedMs)) {
      if (call.executionOutcome === "ok") this.lastCompletedError = undefined;
      return;
    }
    if (endedMs < this.lastOutcomeMs || (historical && endedMs === this.lastOutcomeMs && call.executionOutcome === "error")) return;
    this.lastOutcomeMs = endedMs;
    this.lastCompletedError = call.executionOutcome === "error"
      ? { toolCallId: call.toolCallId, name: call.toolName, endedMs, summary: call.summary ?? call.toolName }
      : undefined;
  }

  current(): SupervisorActiveTool | null {
    const tool = [...this.active.values()].at(-1);
    if (!tool) return null;
    const { toolCallId, name, startedMs, lastActivityMs, summary } = tool;
    const now = this.now();
    return { toolCallId, name, startedMs, summary, elapsedSec: seconds(now - startedMs), lastActivitySecAgo: seconds(now - lastActivityMs) };
  }
}
