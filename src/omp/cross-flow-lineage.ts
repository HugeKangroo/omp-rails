import { publishedEnvelopes } from "../flow/delivery-verify.ts";
import { publishedDeliveryIssues } from "../flow/delivery-target.ts";
import path from "node:path";
import { recordDiagnostic } from "../core/diagnostics.ts";
import { snapshotSinglePathSync, verifyArtifactDigest, normalizeRelPath } from "../core/fs.ts";
import type { OutboxRecord } from "../core/store.ts";
import { isGateEnvelope, type FlowMachineState, type HandoffEnvelope, type PersistedFlowCheckpoint, type VerificationCheckItem } from "../core/types.ts";
import { aggregatePendingVerification, filterActiveRevisionEnvelopes } from "../flow/handoff-coverage.ts";
import { collectIndependentRoleIds } from "../flow/outcome-projection.ts";
import { snapshotFromCheckpoint } from "../flow/state.ts";
import type { ManagedWorkspace } from "./workspace.ts";

export { collectIndependentRoleIds };

export interface CrossFlowLineageContext {
  sourceFlowIds: string[];
  inheritedChecks: VerificationCheckItem[];
  hasArtifactDrift: boolean;
}

function loadCheckpointActiveEnvelopes(targetWs: ManagedWorkspace, cp: PersistedFlowCheckpoint) {
  const snap = snapshotFromCheckpoint(cp, targetWs.cwd);
  const mandate = snap.mandateId && !targetWs.store.isClosed() ? targetWs.store.getMandate(snap.mandateId) : null;
  const persisted = snap.mandateId && !targetWs.store.isClosed() ? [...targetWs.store.listHandoffs(snap.mandateId)].reverse() : [];
  const reusedIds = new Set<string>();
  if (cp.machineStateJson) {
    try {
      const ms = JSON.parse(cp.machineStateJson) as FlowMachineState, curRev = mandate?.rev ?? ms.reconciledMandateRev ?? 1;
      for (const att of ms.reuseAttestations ?? []) if (att.toRev === curRev) { const hid = ms.nodes?.[att.nodeId]?.lastHandoff?.id; if (hid) reusedIds.add(hid); }
    } catch (err) { recordDiagnostic("lineage:machine-json", `Failed to parse machineStateJson for "${cp.flowId}"`, { cwd: targetWs.cwd, error: err }); }
  }
  const seen = new Set<string>(), deduped: HandoffEnvelope[] = [];
  for (const e of [...persisted, ...snap.stages.map((s) => s.envelope)]) if (e && !seen.has(e.id)) { seen.add(e.id); deduped.push(e); }
  const active = filterActiveRevisionEnvelopes(deduped, mandate?.rev, reusedIds);
  return { envelopes: publishedEnvelopes(cp.machineStateJson, active), snap };
}

function extractIndependentBaselineChecks(
  cwd: string, cp: PersistedFlowCheckpoint, envelopes: readonly HandoffEnvelope[], independentRoles: ReadonlySet<string>,
  inheritedChecks?: readonly VerificationCheckItem[],
): VerificationCheckItem[] {
  const agg = aggregatePendingVerification(envelopes, { inheritedChecks, independentRoles }), seeds: VerificationCheckItem[] = [];
  const verifiedByPath = new Map<string, { sha256: string; verifierId: string }>(), deliveredPaths = new Map<string, string>();
  for (const env of envelopes) {
    for (const a of env.artifacts ?? []) if (a.role !== "inspected") deliveredPaths.set(normalizeRelPath(a.path), a.sha256);
    for (const deleted of env.deletedFiles ?? []) {
      const rel = normalizeRelPath(deleted);
      deliveredPaths.delete(rel);
      verifiedByPath.delete(rel);
    }
    if (env.verdict !== "ready") continue;
    const isIndep = isGateEnvelope(env) || Boolean(env.isIndependentVerifier) || independentRoles.has(env.fromRole) || Boolean(env.verificationEvidence?.length && env.artifacts.every((a) => a.role === "inspected"));
    if (isIndep) {
      for (const a of env.artifacts ?? []) if (a.role === "inspected") verifiedByPath.set(normalizeRelPath(a.path), { sha256: a.sha256, verifierId: env.fromRole });
      if (isGateEnvelope(env) || (env.verificationEvidence?.length && env.artifacts.length === 0)) for (const [p, sha] of deliveredPaths) verifiedByPath.set(p, { sha256: sha, verifierId: env.fromRole });
    }
    for (const c of env.consultations ?? []) {
      if (c.verdict !== "ready" || c.uncoveredItems?.length || (c.verificationChecks ?? []).some((x) => x.status !== "passed")) continue;
      for (const sa of c.sourceArtifacts ?? []) { const p = normalizeRelPath(sa.path); if (p && sa.sha256) verifiedByPath.set(p, { sha256: sa.sha256, verifierId: c.targetRole }); }
    }
  }
  const hasExplicitCheckForPath = new Set<string>();
  for (const c of agg.checks) {
    if (c.status !== "passed") continue;
    const cPath = c.artifactPath ? normalizeRelPath(c.artifactPath) : "";
    let cleaned = c;
    if (cPath && !deliveredPaths.has(cPath) && c.inputDigests) {
      const filtered = Object.fromEntries(Object.entries(c.inputDigests).filter(([k]) => !deliveredPaths.has(normalizeRelPath(k))));
      const { inputDigests: _drop, ...rest } = c;
      cleaned = Object.keys(filtered).length > 0 ? { ...rest, inputDigests: filtered } : rest;
    }
    seeds.push({ ...cleaned });
    if (cPath && (!c.verifierId || independentRoles.has(c.verifierId))) hasExplicitCheckForPath.add(cPath);
  }
  for (const [p, info] of verifiedByPath) {
    if (hasExplicitCheckForPath.has(p) || !snapshotSinglePathSync(path.resolve(cwd, p))) continue;
    seeds.push({ id: "independent_verify", label: `独立复核 (${info.verifierId})`, status: "passed", artifactPath: p, artifactSha256: info.sha256, verifierId: info.verifierId, source: "structured", judge: "reviewed", detail: `independently verified in ${cp.flowId} by ${info.verifierId}` });
  }
  return seeds;
}

// Explicit cross-flow lineage only: independent tasks never inherit checks implicitly by session.
export function resolveCrossFlowLineageContext(
  targetWs: ManagedWorkspace,
  opts: { originSessionId?: string | null; supersedesFlowId?: string },
): CrossFlowLineageContext | null {
  if (targetWs.store.isClosed()) return null;
  const explicitId = opts.supersedesFlowId?.trim();
  if (!explicitId) return null;
  const cp = targetWs.store.getFlowCheckpoint(explicitId);
  if (!cp) throw new Error(`Unknown supersedesFlowId "${explicitId}".`);

  const bySlot = new Map<string, VerificationCheckItem>();
  let hasArtifactDrift = false;
  const { envelopes, snap } = loadCheckpointActiveEnvelopes(targetWs, cp);
  const indepRoles = collectIndependentRoleIds(targetWs.roles, snap.roleSnapshots);
  const rawSeeds = extractIndependentBaselineChecks(
    targetWs.cwd, cp, envelopes, indepRoles, snap.inheritedVerificationChecks,
  );
  for (const seed of rawSeeds) {
    const p = seed.artifactPath ? normalizeRelPath(seed.artifactPath) : "";
    const slot = `${seed.id.toLowerCase()}::${p}`;
    if (bySlot.has(slot)) continue;
    if (p && seed.artifactSha256) {
      const check = verifyArtifactDigest(path.resolve(targetWs.cwd, p), { sha256: seed.artifactSha256 });
      if (!check.ok) {
        const actual = check.actualDigest;
        hasArtifactDrift = true;
        bySlot.set(slot, {
          ...seed, status: "pending", ...(actual ? { artifactSha256: actual } : {}),
          detail: check.reason === "missing"
            ? `stale: artifact "${p}" missing on disk since ${cp.flowId}`
            : `stale: artifact "${p}" changed since ${cp.flowId} (${seed.artifactSha256.slice(0, 8)} -> ${actual?.slice(0, 8) ?? check.reason})`,
        });
        continue;
      }
    }
    bySlot.set(slot, seed);
  }
  const inheritedChecks = [...bySlot.values()];
  return inheritedChecks.length > 0 ? { sourceFlowIds: [cp.flowId], inheritedChecks, hasArtifactDrift } : null;
}

export function annotateOutboxReportWithLiveDrift(ws: ManagedWorkspace, rec: OutboxRecord): string {
  if (rec.flowStatus !== "completed" || rec.report.includes("pending_verification") || ws.store.isClosed()) return rec.report;
  const cp = ws.store.getFlowCheckpoint(rec.flowId);
  if (!cp) return rec.report;
  const { envelopes, snap } = loadCheckpointActiveEnvelopes(ws, cp);
  const drifted = publishedDeliveryIssues(ws.cwd, envelopes, snap.graphSnapshot);
  if (drifted.length === 0) return rec.report;
  if (snap.graphSnapshot?.mergedRef) {
    return `[⚠ pending_verification · artifact_drift] Preview ${snap.graphSnapshot.mergedRef} no longer verifies: ${drifted.join(", ")}.\n${rec.report}`;
  }
  return `[⚠ pending_verification · artifact_drift] Delivered artifact(s) changed on disk after Flow "${rec.flowId}" verified them: ${drifted.join(", ")}. Do NOT claim the current file on disk is still verified; re-verify before final sign-off.\n${rec.report}`;
}
