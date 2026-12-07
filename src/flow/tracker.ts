import { TurnTracker } from "../core/policy.ts";

export {
  COMPANION_TOOL_NAMES, DEFAULT_READONLY_TOOLS, MUTATING_HOST_TOOLS, READONLY_SUBAGENTS, TurnTracker,
  WRITE_TOOLS, canRoleDelegateTo, canRoleDispatch, canRoleUseCompanionTool, checkToolCallAllowed,
  extractTaskSubagents, extractWriteTargetPaths, hasWriteBoundary, isCompanionTool, isInternalRole,
  isRoleReadOnly, isValidExecutionEvidence, resolveEffectiveActiveTools, resolveRoleActiveTools,
  roleAllowsBash, summarizeToolCall,
} from "../core/policy.ts";

const MAX_TRACKED_SESSIONS = 16;

/** Per-session TurnTracker registry isolating workspace baselines & calls across conversations. */
export class SessionTrackerRegistry {
  private readonly trackers = new Map<string, TurnTracker>();

  get(sessionId: string): TurnTracker {
    const key = sessionId || "__default__";
    let tracker = this.trackers.get(key);
    if (!tracker) {
      if (this.trackers.size >= MAX_TRACKED_SESSIONS) {
        const oldest = this.trackers.keys().next().value;
        if (oldest !== undefined) { this.trackers.get(oldest)?.resetTurn(); this.trackers.delete(oldest); }
      }
      tracker = new TurnTracker();
      this.trackers.set(key, tracker);
    }
    return tracker;
  }

  reset(sessionId: string, cwd: string): TurnTracker {
    const tracker = this.get(sessionId);
    tracker.resetTurn(cwd);
    return tracker;
  }

  delete(sessionId: string): void {
    const key = sessionId || "__default__";
    this.trackers.get(key)?.resetTurn();
    this.trackers.delete(key);
  }

  clear(): void {
    for (const t of this.trackers.values()) t.resetTurn();
    this.trackers.clear();
  }
}
