import { canRoleDispatch, canRoleUseCompanionTool, isInternalRole, isRoleReadOnly } from "./policy.ts";
import type { EnhanceSettings, RoleSpec, SoloHarnessSpec } from "./types.ts";

export const MAX_LOCAL_SWARM_FANOUT = 3;
export const MAX_LOCAL_SWARM_DEPTH = 1;

export function resolveSoloHarnessSpec(
  role: RoleSpec,
  settings?: Partial<EnhanceSettings>,
  opts?: { foreground?: boolean; delegatedToOuterArmy?: boolean },
): SoloHarnessSpec {
  const ro = isRoleReadOnly(role);
  const canSpawn = !canRoleDispatch(role) && !isInternalRole(role) && canRoleUseCompanionTool(role, "enhance_spawn_subagents").allowed;
  const cfgMode = settings?.soloBlindCritiqueMode ?? "auto";
  const critiqueMode: SoloHarnessSpec["blindCritique"]["mode"] = ro || cfgMode === "off" ? "off"
    : opts?.delegatedToOuterArmy ? "delegated_to_outer_army"
    : cfgMode === "always" ? "always" : "auto_by_risk";
  return {
    executionMode: role.workflow && role.workflow.phases.length > 0 ? "explicit_phases" : "autonomous",
    inheritance: {
      contextFiles: true,
      mcp: "trusted_only",
      extensions: settings?.inheritSafeExtensions ? "safe_inherit" : "off",
      memory: opts?.foreground ? "inherit" : "isolated",
    },
    localSwarm: {
      // Read-only authors may compare read-only analyses. Delegation enforces their ceiling.
      enabled: canSpawn,
      allowSameRoleFork: canSpawn && role.id !== "vision",
      maxFanout: MAX_LOCAL_SWARM_FANOUT,
      maxBatches: 3,
      maxNestingDepth: MAX_LOCAL_SWARM_DEPTH,
      joinPolicies: ["all", "any", "judge"],
    },
    blindCritique: {
      mode: critiqueMode,
      maxRounds: critiqueMode === "off" || critiqueMode === "delegated_to_outer_army"
        ? 0
        : settings?.flowMaxRepairRounds ?? 2,
    },
  };
}
