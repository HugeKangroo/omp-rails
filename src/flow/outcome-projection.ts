import { isRoleReadOnly } from "../core/policy.ts";
import type { HandoffEnvelope, RoleSpec, VerificationCheckItem } from "../core/types.ts";
import type { PublishedTarget } from "./delivery-target.ts";
import {
  aggregatePendingVerification,
  filterActiveRevisionEnvelopes,
  type AggregatedVerificationLedger,
} from "./verification-ledger.ts";

const REPAIR_STAGE_RE = /^step-\d+-r(\d+)-(.+)$/;
const ABNORMAL_FLOW_STATUSES = new Set([
  "failed",
  "violation",
  "interrupted",
  "blocked",
  "rejected_max_rounds",
  "stagnated",
  "aborted_by_supervisor",
]);

const isIndependentRoleSpec = (role?: RoleSpec): boolean =>
  Boolean(
    role && (
      role.independentVerification
      || isRoleReadOnly(role)
      || role.exit.requireTestExecution
      || role.exit.requireCommandVerification
    ),
  );

export function dedupeEnvelopes(list: readonly (HandoffEnvelope | null | undefined)[]): HandoffEnvelope[] {
  const seen = new Set<string>();
  const out: HandoffEnvelope[] = [];
  for (const env of list) {
    if (!env || seen.has(env.id)) continue;
    seen.add(env.id);
    out.push(env);
  }
  return out;
}

export function collectIndependentRoleIds(
  roles?: ReadonlyMap<string, RoleSpec>,
  roleSnapshots?: Readonly<Record<string, RoleSpec>>,
): Set<string> {
  const out = new Set<string>();
  if (roles) for (const r of roles.values()) if (isIndependentRoleSpec(r)) out.add(r.id);
  if (roleSnapshots) for (const r of Object.values(roleSnapshots)) if (isIndependentRoleSpec(r)) out.add(r.id);
  if (out.size === 0) for (const fallback of ["verifier", "reviewer", "qa", "vision"]) out.add(fallback);
  return out;
}

// Superseded repair drafts and earlier rejected critiques stay in stage history,
// while a completed non-rejected Flow's verification ledger reflects the final accepted rounds.
// Partition maxReadyRound by mandateRev so a revision resetting repairRound=0 is never dropped
// by an earlier revision's higher repairRound.
export function completedStageEnvelopes(
  stages: readonly { stageId?: string; envelope?: HandoffEnvelope | null }[],
): HandoffEnvelope[] {
  const maxReadyRound = new Map<string, number>();
  for (const st of stages) {
    if (!st.envelope || st.envelope.verdict === "rejected") continue;
    const sid = st.stageId ?? st.envelope.stageId;
    const match = sid ? REPAIR_STAGE_RE.exec(sid) : null;
    if (!match) continue;
    const round = Number(match[1]);
    const slotKey = `${st.envelope.mandateRev ?? 1}:${match[2]!}`;
    maxReadyRound.set(slotKey, Math.max(maxReadyRound.get(slotKey) ?? -1, round));
  }
  const out: HandoffEnvelope[] = [];
  for (const st of stages) {
    const env = st.envelope;
    if (!env || env.verdict === "rejected") continue;
    const sid = st.stageId ?? env.stageId;
    const match = sid ? REPAIR_STAGE_RE.exec(sid) : null;
    const slotKey = match ? `${env.mandateRev ?? 1}:${match[2]!}` : "";
    if (match && Number(match[1]) < (maxReadyRound.get(slotKey) ?? -1)) continue;
    out.push(env);
  }
  return out;
}

export function isRejectedAuditOutcome(status: string, finalVerdict?: string | null): boolean {
  return status === "completed" && finalVerdict === "rejected";
}

export function flowStatusPriorityRank(input: {
  status: string;
  isCoordinatorOnlyWaiting?: boolean;
  isRejectedAudit?: boolean;
  pendingCount?: number;
}): number {
  if (input.status === "waiting_input") return input.isCoordinatorOnlyWaiting ? 1 : 0;
  if (input.status === "running") return 1;
  if (input.isRejectedAudit || ABNORMAL_FLOW_STATUSES.has(input.status)) return 2;
  if (input.status === "completed" && (input.pendingCount ?? 0) > 0) return 3;
  if (input.status === "completed") return 4;
  return 5;
}

export interface FlowVerificationProjectionInput {
  status: string;
  envelopes: readonly (HandoffEnvelope | null | undefined)[];
  finalVerdict?: string | null;
  targetRev?: number;
  reusedHandoffIds?: ReadonlySet<string> | readonly string[];
  preFiltered?: boolean;
  inheritedChecks?: readonly VerificationCheckItem[];
  cwd?: string;
  target?: PublishedTarget | null;
  roles?: ReadonlyMap<string, RoleSpec>;
  roleSnapshots?: Readonly<Record<string, RoleSpec>>;
  independentRoles?: ReadonlySet<string>;
}

export interface FlowVerificationProjection {
  isRejectedAudit: boolean;
  ledger: AggregatedVerificationLedger;
  pending: string[];
  checked: string[];
  failedCheckIds: string[];
  deliveryState?: "pending_verification";
}

const EMPTY_VERIFICATION_LEDGER: AggregatedVerificationLedger = {
  checked: [], pending: [], checks: [], openChecks: [], failedChecks: [],
  sourceArtifacts: [], inspectedArtifacts: [], trackedArtifacts: [],
};

export function projectFlowVerification(input: FlowVerificationProjectionInput): FlowVerificationProjection {
  if (input.status === "running") {
    return { isRejectedAudit: false, ledger: EMPTY_VERIFICATION_LEDGER, pending: [], checked: [], failedCheckIds: [] };
  }
  const deduped = dedupeEnvelopes(input.envelopes);
  const reusedSet = input.reusedHandoffIds
    ? (input.reusedHandoffIds instanceof Set ? input.reusedHandoffIds : new Set(input.reusedHandoffIds))
    : undefined;
  const active = input.preFiltered
    ? deduped
    : filterActiveRevisionEnvelopes(deduped, input.targetRev, reusedSet?.size ? reusedSet : undefined);
  const effectiveFinalVerdict = input.finalVerdict ?? active.at(-1)?.verdict ?? null;
  const isRejectedAudit = isRejectedAuditOutcome(input.status, effectiveFinalVerdict);
  const independentRoles = input.independentRoles ?? collectIndependentRoleIds(input.roles, input.roleSnapshots);
  const ledger = aggregatePendingVerification(active, {
    inheritedChecks: input.inheritedChecks,
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(input.target !== undefined ? { target: input.target } : {}),
    independentRoles,
  });
  const pending = input.status === "completed" && !isRejectedAudit ? ledger.pending : [];
  const failedCheckIds = input.status === "completed" && !isRejectedAudit
    ? ledger.failedChecks.map((c) => c.id)
    : [];
  return {
    isRejectedAudit,
    ledger,
    pending,
    checked: ledger.checked,
    failedCheckIds,
    ...(pending.length > 0 ? { deliveryState: "pending_verification" as const } : {}),
  };
}

export interface SnapshotProjectionLike {
  status: string;
  stages: readonly { stageId?: string; envelope?: HandoffEnvelope | null }[];
  inheritedVerificationChecks?: readonly VerificationCheckItem[];
  reusedHandoffIds?: readonly string[];
  graphSnapshot?: PublishedTarget | null;
  roleSnapshots?: Readonly<Record<string, RoleSpec>>;
  cwd?: string;
}

export function projectSnapshotVerification(
  snap: SnapshotProjectionLike,
  opts?: { cwd?: string; roles?: ReadonlyMap<string, RoleSpec> },
): FlowVerificationProjection {
  const finalVerdict = snap.stages.at(-1)?.envelope?.verdict ?? null;
  const completedEnvs = snap.status === "completed" && finalVerdict !== "rejected"
    ? completedStageEnvelopes(snap.stages)
    : [];
  return projectFlowVerification({
    status: snap.status,
    envelopes: completedEnvs,
    finalVerdict,
    reusedHandoffIds: snap.reusedHandoffIds,
    inheritedChecks: snap.inheritedVerificationChecks,
    cwd: opts?.cwd ?? snap.cwd,
    target: snap.graphSnapshot,
    roles: opts?.roles,
    roleSnapshots: snap.roleSnapshots,
  });
}
