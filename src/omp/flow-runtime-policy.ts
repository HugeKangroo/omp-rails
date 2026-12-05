import { DEFAULT_ENHANCE_SETTINGS } from "../core/settings.ts";
import type { EnhanceSettings } from "../core/types.ts";

type ReviewSettings = Pick<EnhanceSettings, "soloBlindCritiqueMode" | "brainModel" | "escalateToBrainAfterFailures">;

export function reviewPolicyDefaults(settings: ReviewSettings) {
  const brain = settings.brainModel?.trim();
  return {
    soloBlindCritiqueMode: settings.soloBlindCritiqueMode ?? DEFAULT_ENHANCE_SETTINGS.soloBlindCritiqueMode,
    ...(brain ? { escalationBrainModel: brain } : {}),
    escalateAfterFailures: settings.escalateToBrainAfterFailures ?? DEFAULT_ENHANCE_SETTINGS.escalateToBrainAfterFailures,
  };
}

type RunningSnapshot = { status: string; flowId?: string | null };
type Limit = Pick<EnhanceSettings, "maxConcurrentFlows">;

export class FlowCapacityError extends Error {
  constructor(readonly maxConcurrentFlows: number, readonly runningFlowIds: (string | null | undefined)[]) {
    super(`已达跨项目后台并发上限 (${runningFlowIds.length}/${maxConcurrentFlows})。请等待任务完成，或检查来源和目标项目的 maxConcurrentFlows。`);
  }

  payload() {
    return { started: false, resumed: false, busy: true, maxConcurrentFlows: this.maxConcurrentFlows, runningFlowIds: this.runningFlowIds, error: this.message };
  }
}

export function checkFlowCapacity(origin: Limit, target: Limit, summaries: readonly RunningSnapshot[]): FlowCapacityError | null {
  const fallback = DEFAULT_ENHANCE_SETTINGS.maxConcurrentFlows ?? 4;
  const limit = Math.min(origin.maxConcurrentFlows ?? fallback, target.maxConcurrentFlows ?? fallback);
  const running = summaries.filter(s => s.status === "running").map(s => s.flowId);
  return running.length >= limit ? new FlowCapacityError(limit, running) : null;
}
