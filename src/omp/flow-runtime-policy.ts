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
