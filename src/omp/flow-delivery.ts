import type { HandoffEnvelope, Mandate, MandateRevisionRecord } from "../core/types.ts";
import { aggregatePendingVerification } from "../flow/handoff.ts";
import { isCheckpointResumable, snapshotFromCheckpoint } from "../flow/state.ts";
import { toFlowSummary, type HubFlowSummary } from "./hub-helpers.ts";
import type { ManagedWorkspace } from "./workspace.ts";

const FLOW_PRIORITY_ORDER: Record<string, number> = { waiting_input: 0, running: 1, interrupted: 2, blocked: 2, failed: 2, violation: 2, completed: 3, cancelled: 3, idle: 4 };

export function collectAllWorkspaceFlowSummaries(workspaces: Iterable<ManagedWorkspace>): HubFlowSummary[] {
  const out: HubFlowSummary[] = [], seen = new Set<string>();
  for (const ws of workspaces) {
    let emitted = 0;
    const roomSnap = ws.room.getSnapshot();
    if (ws.room.hasActiveLeaseOwnership() && roomSnap.flowId) {
      out.push(toFlowSummary(ws.cwd, roomSnap, ws.room.isResumable()));
      seen.add(roomSnap.flowId); emitted += 1;
    }
    const recentCps = !ws.store.isClosed() ? ws.store.listFlowCheckpoints(20) : [];
    const openCps = !ws.store.isClosed() ? ws.store.listOpenActionableCheckpoints() : [];
    const mergedCps = [...recentCps], cpSeen = new Set(recentCps.map((c) => c.flowId));
    for (const ocp of openCps) if (!cpSeen.has(ocp.flowId)) { cpSeen.add(ocp.flowId); mergedCps.push(ocp); }
    const parsed = mergedCps.map((raw) => {
      const cp = raw.status === "running" ? (ws.store.reclaimDeadCheckpoint(raw.flowId) ?? raw) : raw;
      const snap = snapshotFromCheckpoint(cp, ws.cwd);
      return { cp, summary: toFlowSummary(ws.cwd, cp.status === "running" ? { ...snap, remoteOwnerPid: cp.ownerPid ?? process.pid } : snap, isCheckpointResumable(cp)) };
    });
    const sourceByFlow = new Map<string, string>(), closed = new Set<string>();
    for (const { summary } of parsed) if (summary.flowId && summary.verifiedSourceFlowId) sourceByFlow.set(summary.flowId, summary.verifiedSourceFlowId);
    for (const { summary } of parsed) {
      if (summary.status === "completed" && summary.verifiedSourceFlowId) {
        let cur: string | undefined = summary.verifiedSourceFlowId;
        while (cur && !closed.has(cur)) { closed.add(cur); cur = sourceByFlow.get(cur); }
      }
    }
    for (const { cp, summary } of parsed) {
      if (seen.has(cp.flowId)) continue;
      const isOpenFollowUp = summary.status === "completed" && summary.deliveryState === "pending_verification" && !closed.has(cp.flowId);
      if (emitted === 0 || cp.status === "running" || cp.status === "waiting_input" || cp.status === "interrupted" || isOpenFollowUp) {
        out.push(isOpenFollowUp ? { ...summary, pendingFollowUp: true } : summary);
        seen.add(cp.flowId); emitted += 1;
      }
    }
    if (emitted === 0) out.push(toFlowSummary(ws.cwd, roomSnap, ws.room.isResumable()));
  }
  return out.sort((a, b) => (FLOW_PRIORITY_ORDER[a.status] ?? 9) - (FLOW_PRIORITY_ORDER[b.status] ?? 9));
}

export interface AuthoritativeRevisionSummary {
  rev: number;
  goal: string;
  changedFields: string[];
  sourceSessionId?: string | null;
  createdAt: string;
}

export interface SessionDispatchRecord {
  sessionId: string;
  userTurnKey: string;
  cwd: string;
  flowId: string;
  mandateId: string;
  initialMandateRev: number;
  initialGoal: string;
  createdAt: string;
}

export function extractDeliveredArtifactPaths(
  envelopes: readonly (HandoffEnvelope | null | undefined)[],
  inheritedChecks?: readonly import("../core/types.ts").VerificationCheckItem[],
): string[] {
  const agg = aggregatePendingVerification(envelopes, { inheritedChecks });
  return agg.sourceArtifacts.map((a) => a.path);
}

export function compactRevisionHistory(revs: readonly MandateRevisionRecord[]): AuthoritativeRevisionSummary[] {
  return revs.map((r) => ({
    rev: r.rev,
    goal: r.goal,
    changedFields: r.changedFields,
    ...(r.sourceSessionId ? { sourceSessionId: r.sourceSessionId } : {}),
    createdAt: r.createdAt,
  }));
}

export function enrichAuthoritativeFlowPayload<T extends object>(
  ws: ManagedWorkspace,
  payload: T,
  opts?: {
    flowId?: string | null;
    mandateId?: string | null;
    initialMandateRev?: number;
    initialGoal?: string;
    extraEnvelopes?: readonly (HandoffEnvelope | null | undefined)[];
  },
): T & Record<string, unknown> {
  const rec = payload as Record<string, unknown>;
  const flowId = (opts?.flowId ?? (typeof rec.flowId === "string" ? rec.flowId : undefined) ?? ws.room.getSnapshot().flowId) || undefined;
  const cp = flowId && !ws.store.isClosed() ? ws.store.getFlowCheckpoint(flowId) : null;
  const mandateId = (opts?.mandateId ?? (typeof rec.mandateId === "string" ? rec.mandateId : undefined) ?? cp?.mandateId ?? ws.room.getSnapshot().mandateId) || undefined;
  const mandate: Mandate | null = mandateId && !ws.store.isClosed() ? ws.store.getMandate(mandateId) : null;
  const revisions = mandate && !ws.store.isClosed() ? ws.store.listMandateRevisions(mandate.id) : [];
  const rev1 = revisions.find((r) => r.rev === 1);
  const effectiveInitialRev = opts?.initialMandateRev ?? (revisions.length > 0 ? revisions[0]!.rev : mandate?.rev);
  const revisedInFlight = Boolean(mandate && effectiveInitialRev !== undefined && mandate.rev > effectiveInitialRev);

  const fromSteps = Array.isArray(rec.steps)
    ? (rec.steps as Array<{ envelope?: HandoffEnvelope | null }>).map((s) => s?.envelope)
    : [];
  const fromStages = Array.isArray(rec.stages)
    ? (rec.stages as Array<{ envelope?: HandoffEnvelope | null }>).map((s) => s?.envelope)
    : [];
  const cpSnap = cp ? snapshotFromCheckpoint(cp, ws.cwd) : null;
  const fromCpStages = cpSnap ? cpSnap.stages.map((s) => s.envelope) : [];
  const finalEnv = (rec.finalEnvelope as HandoffEnvelope | null | undefined)
    ?? (cp?.lastHandoffId && !ws.store.isClosed() ? ws.store.getHandoff(cp.lastHandoffId) : null);
  const allEnvs = [...(opts?.extraEnvelopes ?? []), ...fromCpStages, ...fromSteps, ...fromStages, finalEnv].filter(Boolean) as HandoffEnvelope[];
  const seenEnv = new Set<string>();
  const uniqEnvs = allEnvs.filter((e) => (seenEnv.has(e.id) ? false : (seenEnv.add(e.id), true)));
  const deliveredArtifacts = extractDeliveredArtifactPaths(uniqEnvs, cpSnap?.inheritedVerificationChecks);

  const supersededGoal = revisedInFlight ? (opts?.initialGoal ?? rev1?.goal) : undefined;
  const lastRevRec = revisions.at(-1);
  const revisionNotice = revisedInFlight && mandate
    ? `AUTHORITATIVE USER REVISION: The user formally revised Flow "${flowId ?? "current"}" in-flight from rev ${effectiveInitialRev} to rev ${mandate.rev}${lastRevRec?.sourceSessionId ? ` (via session ${lastRevRec.sourceSessionId})` : ""}. Authoritative goal is now "${mandate.goal}"${supersededGoal ? ` (superseding "${supersededGoal}")` : ""}. Treat this rev-${mandate.rev} result as the user's latest approved delivery and report it directly — do NOT treat it as an error and do NOT re-dispatch rev ${effectiveInitialRev}.`
    : undefined;

  return {
    ...payload,
    ...(flowId ? { flowId } : {}),
    ...(mandateId ? { mandateId } : {}),
    ...(mandate ? { mandateRev: mandate.rev, goal: mandate.goal, constraints: mandate.constraints, acceptance: mandate.acceptance } : {}),
    ...(effectiveInitialRev !== undefined ? { initialMandateRev: effectiveInitialRev } : {}),
    ...(deliveredArtifacts.length > 0 ? { deliveredArtifacts } : {}),
    ...(revisedInFlight
      ? {
          revisedInFlight: true,
          ...(supersededGoal ? { supersededGoal } : {}),
          ...(revisions.length > 1 ? { revisions: compactRevisionHistory(revisions) } : {}),
          ...(revisionNotice ? { revisionNotice } : {}),
        }
      : {}),
  };
}

export function buildRevisionContextLine(ws: ManagedWorkspace, mandate: Mandate): string | null {
  if (mandate.rev <= 1 || ws.store.isClosed()) return null;
  const revs = ws.store.listMandateRevisions(mandate.id);
  const rev1 = revs.find((r) => r.rev === 1);
  const latest = revs.at(-1);
  const prevNote = rev1 && rev1.goal !== mandate.goal ? ` (superseded rev 1 goal: "${rev1.goal}")` : "";
  const byNote = latest?.sourceSessionId ? ` by session ${latest.sourceSessionId}` : "";
  return `Authoritative revision: rev ${mandate.rev}${byNote}${prevNote}. Do NOT re-dispatch superseded requirements; report this rev-${mandate.rev} outcome.`;
}

export class SessionDispatchGuard {
  private readonly lastBySessionCwd = new Map<string, SessionDispatchRecord>();

  private key(sessionId: string, cwd: string): string {
    return `${sessionId}::${cwd}`;
  }

  recordDispatch(rec: SessionDispatchRecord): void {
    this.lastBySessionCwd.set(this.key(rec.sessionId, rec.cwd), rec);
  }

  checkStartAllowed(input: {
    ws: ManagedWorkspace;
    sessionId: string;
    userTurnKey: string | null;
    basedOnFlowId?: string;
    basedOnRev?: number;
  }): { allowed: true } | { allowed: false; payload: Record<string, unknown> } {
    const { ws, sessionId, userTurnKey, basedOnFlowId, basedOnRev } = input;
    if (ws.store.isClosed()) return { allowed: true };

    // 1) Explicit stale revision provenance guard
    if (basedOnFlowId && basedOnRev !== undefined) {
      const cp = ws.store.getFlowCheckpoint(basedOnFlowId);
      const mandate = cp ? ws.store.getMandate(cp.mandateId) : null;
      if (cp && mandate && mandate.rev > basedOnRev) {
        const snap = snapshotFromCheckpoint(cp, ws.cwd);
        const finalEnvelope = cp.lastHandoffId ? ws.store.getHandoff(cp.lastHandoffId) : null;
        return {
          allowed: false,
          payload: enrichAuthoritativeFlowPayload(ws, {
            started: false,
            staleRevisionBlocked: true,
            staleRedispatchBlocked: true,
            cwd: ws.cwd,
            flowId: cp.flowId,
            status: cp.status,
            basedOnRev,
            finalEnvelope,
            stages: snap.stages,
            error: `Refused stale dispatch based on Flow "${cp.flowId}" rev ${basedOnRev}: authoritative revision is now rev ${mandate.rev} ("${mandate.goal}"). Report the rev-${mandate.rev} result instead.`,
          }, { flowId: cp.flowId, mandateId: cp.mandateId, initialMandateRev: basedOnRev }),
        };
      }
    }

    // 2) Same-user-turn re-dispatch guard after cross-window / mid-flight revision
    if (userTurnKey) {
      const prior = this.lastBySessionCwd.get(this.key(sessionId, ws.cwd));
      if (prior && prior.userTurnKey === userTurnKey) {
        const latestMandate = ws.store.getMandate(prior.mandateId);
        if (latestMandate && latestMandate.rev > prior.initialMandateRev) {
          const cp = ws.store.getFlowCheckpoint(prior.flowId);
          const snap = cp ? snapshotFromCheckpoint(cp, ws.cwd) : ws.room.getSnapshot();
          const finalEnvelope = cp?.lastHandoffId ? ws.store.getHandoff(cp.lastHandoffId) : null;
          return {
            allowed: false,
            payload: enrichAuthoritativeFlowPayload(ws, {
              started: false,
              staleRedispatchBlocked: true,
              supersededByFlowId: prior.flowId,
              cwd: ws.cwd,
              flowId: prior.flowId,
              status: cp?.status ?? snap.status,
              finalEnvelope,
              stages: snap.stages,
              error: `Blocked re-dispatching superseded rev-${prior.initialMandateRev} goal in the same user turn: Flow "${prior.flowId}" was formally revised in-flight to rev ${latestMandate.rev} ("${latestMandate.goal}") with no new user instruction in this window. Report the authoritative rev-${latestMandate.rev} result to the user (a new user message is required to start a separate order).`,
            }, { flowId: prior.flowId, mandateId: prior.mandateId, initialMandateRev: prior.initialMandateRev, initialGoal: prior.initialGoal }),
          };
        }
      }
    }
    return { allowed: true };
  }
}
