// Recovery owns its inputs until delivery or explicit abandonment. A cancelled
// flow may restart, but cannot assume its isolated resources still exist.
const recovery = new Map<string, "retain" | "restart">([
  ["waiting_input", "retain"], ["interrupted", "retain"], ["failed", "retain"], ["blocked", "retain"], ["cancelled", "restart"],
]);
export const isFlowResumable = (status: string) => recovery.has(status);
export const retainsRecoveryInputs = (status: string) => recovery.get(status) === "retain";

// Single source of truth for active/unresolved vs directly resumable Flow status sets.
export const ACTIVE_FLOW_STATUSES: ReadonlySet<string> = new Set(["running", "waiting_input", "interrupted"]);
export const DIRECT_RESUME_STATUSES: ReadonlySet<string> = new Set(["interrupted", "failed", "blocked"]);
export const isActiveFlowStatus = (status: string): boolean => ACTIVE_FLOW_STATUSES.has(status);
export const isDirectResumableStatus = (status: string, origin?: string): boolean =>
  DIRECT_RESUME_STATUSES.has(status) && (status !== "blocked" || origin === undefined || origin === "blocked");
export const isPreviewResumableStatus = (status: string, origin?: string): boolean =>
  status === "waiting_input" || isDirectResumableStatus(status, origin);

// The room maps exhausted budgets and stagnation to "blocked". Only the
// original blocked state has retained retry inputs.
export function blockedOrigin(status: string, machineJson?: string | null): string | undefined {
  if (status !== "blocked" || !machineJson) return;
  try {
    const raw = JSON.parse(machineJson)?.status;
    if (typeof raw === "string") return raw;
  } catch { /* Unknown historical origin cannot authorize cleanup. */ }
}

export const canDiscard = (status: string, origin?: string) =>
  retainsRecoveryInputs(status) && (status !== "blocked" || origin === "blocked");

// Summary rows never carry the machine JSON. Project only the original
// status, and derive the archive retention set from the same recovery table.
export const blockedOriginSql = "CASE WHEN status = 'blocked' AND json_valid(machine_state_json) THEN json_extract(machine_state_json, '$.status') END";
const retained = [...recovery.keys()].filter(retainsRecoveryInputs).map(status => "'" + status + "'").join(",");
export const needsRecoverySql = "(status IN (" + retained + ") AND (status != 'blocked' OR " + blockedOriginSql + " IS 'blocked'))";
