import { collectEnvelopeExpectations, publishedEnvelopes } from "../flow/delivery-verify.ts";
import { verifyPublishedArtifact, type PublishedTarget } from "../flow/delivery-target.ts";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { snapshotSinglePathSync, verifyArtifactDigest, normalizeRelPath } from "../core/fs.ts";
import { computeSettlementKey, projectDeadCheckpointAsInterrupted, type OutboxRecord, type SettlementOutboxSeed, type WaitingGuardPatch } from "../core/store.ts";
import type { ConsultationRecord, FlowRunResult, HandoffEnvelope, Mandate, MandateRevisionRecord } from "../core/types.ts";
import { PENDING_INPUT_HOLD_PREFIX } from "../flow/board.ts";
import { getDecisionTrailPath } from "../flow/decision-trail.ts";
import { aggregatePendingVerification, CREATIVE_MEDIA_EXT_RE } from "../flow/handoff.ts";
import { extractAcceptanceFileRefs, filterActiveRevisionEnvelopes, getEffectiveMandateAcceptance, getEffectiveMandateConstraints } from "../flow/handoff-coverage.ts";
import { isCheckpointResumable, snapshotFromCheckpoint, type FlowRoomSnapshot } from "../flow/state.ts";
import { annotateOutboxReportWithLiveDrift } from "./cross-flow-lineage.ts";
import { collectWaitingNodes, formatFlowEventReport, toFlowSummary, type HubFlowSummary } from "./hub-helpers.ts";
import type { BackgroundFlowSettlement, ManagedWorkspace } from "./workspace.ts";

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
      const cp = raw.status === "running" ? projectDeadCheckpointAsInterrupted(raw) : raw;
      const snap = snapshotFromCheckpoint(cp, ws.cwd);
      const acc = !ws.store.isClosed() && cp.mandateId ? ws.store.getMandate(cp.mandateId)?.acceptance : undefined;
      return { cp, summary: toFlowSummary(ws.cwd, cp.status === "running" ? { ...snap, remoteOwnerPid: cp.ownerPid ?? process.pid } : snap, isCheckpointResumable(cp), acc) };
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

export interface AuthoritativeRevisionSummary { rev: number; goal: string; changedFields: string[]; sourceSessionId?: string | null; createdAt: string; }
export interface SessionDispatchRecord { sessionId: string; userTurnKey: string; cwd: string; flowId: string; mandateId: string; initialMandateRev: number; initialGoal: string; createdAt: string; startUserTurnKey?: string | null; startUserMsgCount?: number; startUserText?: string }

export function extractDeliveredArtifactPaths(
  envelopes: readonly (HandoffEnvelope | null | undefined)[], inheritedChecks?: readonly import("../core/types.ts").VerificationCheckItem[],
): string[] { return aggregatePendingVerification(envelopes, { inheritedChecks }).sourceArtifacts.map((a) => a.path); }

export function compactRevisionHistory(revs: readonly MandateRevisionRecord[]): AuthoritativeRevisionSummary[] {
  return revs.map((r) => ({ rev: r.rev, goal: r.goal, changedFields: r.changedFields, ...(r.sourceSessionId ? { sourceSessionId: r.sourceSessionId } : {}), createdAt: r.createdAt }));
}

const VARIANT_SUFFIX_RE = /(?:[-_.](?:v\d+|rev\d+|candidate[\w-]*|alt[\w-]*|new|edit[\w-]*|draft[\w-]*|fixed[\w-]*|bright[\w-]*|dark[\w-]*|opt[\w-]*|cut[\w-]*|mix[\w-]*))+$/i;
const mediaRawStem = (relPath: string): string => path.basename(relPath, path.extname(relPath)).toLowerCase();
const isVariantSiblingStem = (sibPath: string, candPath: string): boolean => {
  const sRaw = mediaRawStem(sibPath), cRaw = mediaRawStem(candPath);
  if (!sRaw || !cRaw || sRaw === cRaw) return false;
  const sBase = sRaw.replace(VARIANT_SUFFIX_RE, ""), cBase = cRaw.replace(VARIANT_SUFFIX_RE, "");
  if (sBase && cBase && sBase === cBase) return true;
  return (cRaw.startsWith(sRaw) && /^[-_.\s]/.test(cRaw.slice(sRaw.length)))
    || (sRaw.startsWith(cRaw) && /^[-_.\s]/.test(sRaw.slice(cRaw.length)));
};

interface LiveMediaArtifact { path: string; sha256: string; byteSize: number; }
interface DriftedArtifactRecord { path: string; expectedSha256: string; status: "missing" | "modified"; actualSha256?: string; }

function resolveLiveDeliveredInventory(
  cwd: string, activeEnvs: readonly HandoffEnvelope[], inheritedChecks: readonly import("../core/types.ts").VerificationCheckItem[] | undefined, negatedSet: ReadonlySet<string>, target?: PublishedTarget,
): { liveAll: LiveMediaArtifact[]; liveMedia: LiveMediaArtifact[]; drifted: DriftedArtifactRecord[] } {
  const agg = aggregatePendingVerification(activeEnvs, { inheritedChecks });
  const liveAll: LiveMediaArtifact[] = [], liveMedia: LiveMediaArtifact[] = [], drifted: DriftedArtifactRecord[] = [];
  const { expectedDeleted } = collectEnvelopeExpectations(activeEnvs);
  for (const rel of expectedDeleted) {
    const live = verifyPublishedArtifact(cwd, rel, null, target);
    if (!live.ok) drifted.push({ path: rel, expectedSha256: "(deleted)", status: "modified" });
  }
  for (const s of agg.sourceArtifacts) {
    if (negatedSet.has(s.path.toLowerCase())) continue;
    const live = verifyPublishedArtifact(cwd, s.path, s, target);
    if (!live.ok || live.byteSize === undefined) {
      drifted.push({ path: s.path, expectedSha256: s.sha256, actualSha256: live.actualDigest, status: live.reason === "missing" ? "missing" : "modified" });
      continue;
    }
    const item: LiveMediaArtifact = { path: s.path, sha256: s.sha256, byteSize: live.byteSize };
    liveAll.push(item);
    if (CREATIVE_MEDIA_EXT_RE.test(s.path)) liveMedia.push(item);
  }
  return { liveAll, liveMedia, drifted };
}

function buildCandidateComparison(
  cwd: string, liveCandidates: readonly LiveMediaArtifact[], uniqEnvs: readonly HandoffEnvelope[],
): { preservedOriginals: LiveMediaArtifact[]; candidates: LiveMediaArtifact[] } | undefined {
  if (liveCandidates.length === 0) return undefined;
  const changedMap = new Map(liveCandidates.map((c) => [c.path, c]));
  const preservedMap = new Map<string, LiveMediaArtifact>();
  for (const e of uniqEnvs) {
    for (const a of e.artifacts) {
      if (changedMap.has(a.path) || preservedMap.has(a.path) || !CREATIVE_MEDIA_EXT_RE.test(a.path)) continue;
      const h = verifyArtifactDigest(path.resolve(cwd, a.path), a);
      if (h.ok && h.byteSize !== undefined) {
        preservedMap.set(a.path, { path: a.path, sha256: a.sha256, byteSize: h.byteSize });
      }
    }
  }
  for (const cand of changedMap.values()) {
    const dirRel = path.dirname(cand.path), dirAbs = path.resolve(cwd, dirRel), candExt = path.extname(cand.path).toLowerCase();
    let entries: string[] = [];
    try { entries = readdirSync(dirAbs); } catch { continue; }
    for (const name of entries) {
      const sibRel = normalizeRelPath(dirRel === "." ? name : path.posix.join(dirRel.replaceAll("\\", "/"), name));
      if (changedMap.has(sibRel) || preservedMap.has(sibRel) || path.extname(name).toLowerCase() !== candExt) continue;
      if (!isVariantSiblingStem(sibRel, cand.path)) continue;
      const h = snapshotSinglePathSync(path.join(dirAbs, name));
      if (h) preservedMap.set(sibRel, { path: sibRel, sha256: h.sha256, byteSize: h.byteSize });
    }
  }
  if (preservedMap.size === 0) return undefined;
  return {
    preservedOriginals: [...preservedMap.values()].sort((a, b) => a.path.localeCompare(b.path)),
    candidates: [...changedMap.values()].sort((a, b) => a.path.localeCompare(b.path)),
  };
}

export function enrichAuthoritativeFlowPayload<T extends object>(
  ws: ManagedWorkspace, payload: T,
  opts?: { flowId?: string | null; mandateId?: string | null; initialMandateRev?: number; initialGoal?: string; extraEnvelopes?: readonly (HandoffEnvelope | null | undefined)[] },
): T & Record<string, unknown> {
  const rec = payload as Record<string, unknown>;
  const flowId = (opts?.flowId ?? (typeof rec.flowId === "string" ? rec.flowId : undefined) ?? ws.room.getSnapshot().flowId) || undefined;
  const cp = flowId && !ws.store.isClosed() ? ws.store.getFlowCheckpoint(flowId) : null;
  const mandateId = (opts?.mandateId ?? (typeof rec.mandateId === "string" ? rec.mandateId : undefined) ?? cp?.mandateId ?? ws.room.getSnapshot().mandateId) || undefined;
  const mandate: Mandate | null = mandateId && !ws.store.isClosed() ? ws.store.getMandate(mandateId) : null;
  const revisions = mandate && !ws.store.isClosed() ? ws.store.listMandateRevisions(mandate.id) : [];
  const rev1 = revisions.find((r) => r.rev === 1);
  const effectiveInitialRev = opts?.initialMandateRev ?? (revisions.length > 0 ? revisions[0]!.rev : mandate?.rev);
  const userRevisions = revisions.filter((r) => r.rev > (effectiveInitialRev ?? 1) && !r.sourceSessionId?.startsWith("stage:"));
  const revisedInFlight = Boolean(mandate && effectiveInitialRev !== undefined && mandate.rev > effectiveInitialRev && (revisions.length === 0 || userRevisions.length > 0));
  const fromSteps = Array.isArray(rec.steps) ? (rec.steps as Array<{ envelope?: HandoffEnvelope | null }>).map((s) => s?.envelope) : [];
  const fromStages = Array.isArray(rec.stages) ? (rec.stages as Array<{ envelope?: HandoffEnvelope | null }>).map((s) => s?.envelope) : [];
  const cpSnap = cp ? snapshotFromCheckpoint(cp, ws.cwd) : null;
  const fromCpStages = cpSnap ? cpSnap.stages.map((s) => s.envelope) : [];
  const finalEnv = (rec.finalEnvelope as HandoffEnvelope | null | undefined) ?? (cp?.lastHandoffId && !ws.store.isClosed() ? ws.store.getHandoff(cp.lastHandoffId) : null);
  const allEnvs = [...(opts?.extraEnvelopes ?? []), ...fromCpStages, ...fromSteps, ...fromStages, finalEnv].filter(Boolean) as HandoffEnvelope[];
  const seenEnv = new Set<string>(), uniqEnvs = allEnvs.filter((e) => (seenEnv.has(e.id) ? false : (seenEnv.add(e.id), true)));
  const reusedIds = new Set<string>(Array.isArray(rec.reusedHandoffIds) ? (rec.reusedHandoffIds as string[]) : []);
  const liveMs = ws.room.getSnapshot().flowId === flowId ? ws.room.getPersistedMachineState?.() : null;
  const rawMsJson = cp?.machineStateJson ?? (liveMs ? JSON.stringify(liveMs) : null);
  if (rawMsJson && mandate && mandate.rev > 1) {
    try {
      const ms = JSON.parse(rawMsJson);
      for (const att of ms?.reuseAttestations ?? []) {
        if (att.toRev === mandate.rev) { const hid = ms?.nodes?.[att.nodeId]?.lastHandoff?.id; if (hid) reusedIds.add(hid); }
      }
    } catch {}
  }
  const active = mandate && mandate.rev > 1 ? filterActiveRevisionEnvelopes(uniqEnvs, mandate.rev, reusedIds) : uniqEnvs;
  const activeEnvs = publishedEnvelopes(rawMsJson, active);
  const negatedSet = new Set(mandate ? extractAcceptanceFileRefs(mandate.acceptance).negated.map((p) => p.toLowerCase()) : []);
  const target = cpSnap?.graphSnapshot ?? (typeof rec.mergedRef === "string"
    ? { mergedRef: rec.mergedRef, mergedCommitSha: typeof rec.mergedCommitSha === "string" ? rec.mergedCommitSha : null }
    : undefined);
  const inv = resolveLiveDeliveredInventory(ws.cwd, activeEnvs, cpSnap?.inheritedVerificationChecks, negatedSet, target);
  const deliveredArtifacts = inv.liveAll.map((a) => a.path);
  const driftedSet = new Set(inv.drifted.map((d) => d.path));
  const historicalArtifacts = extractDeliveredArtifactPaths(uniqEnvs, cpSnap?.inheritedVerificationChecks).filter((p) => !deliveredArtifacts.includes(p) && !driftedSet.has(p));
  const consultations: ConsultationRecord[] = [], seenConsult = new Set<string>();
  for (const e of activeEnvs) for (const c of e.consultations ?? []) {
    const k = c.handoffId ?? `${c.targetRole}:${c.returnedAt}`;
    if (!seenConsult.has(k)) { seenConsult.add(k); consultations.push(c); }
  }
  const candidateComparison = target?.mergedRef ? undefined : buildCandidateComparison(ws.cwd, inv.liveMedia, uniqEnvs);
  const supersededGoal = revisedInFlight ? (opts?.initialGoal ?? rev1?.goal) : undefined, lastRevRec = userRevisions.at(-1) ?? revisions.at(-1);
  const revisionNotice = revisedInFlight && mandate
    ? `AUTHORITATIVE USER REVISION: The user formally revised Flow "${flowId ?? "current"}" in-flight from rev ${effectiveInitialRev} to rev ${mandate.rev}${lastRevRec?.sourceSessionId ? ` (via session ${lastRevRec.sourceSessionId})` : ""}. Authoritative goal is now "${mandate.goal}"${supersededGoal ? ` (superseding "${supersededGoal}")` : ""}. Treat this rev-${mandate.rev} result as the user's latest approved delivery and report it directly — do NOT treat it as an error and do NOT re-dispatch rev ${effectiveInitialRev}.`
    : undefined;
  const preservedFindings = rec.status === "violation" && flowId && !ws.store.isClosed()
    ? ws.store.listFlowBoardEvents(flowId).filter((e) => e.kind === "finding").map((e) => e.text.trim()).filter(Boolean) : [];
  const activeStageDraft = mandate && mandate.stageDraft?.baseRev === mandate.rev ? mandate.stageDraft : null;
  const effStatus = String(rec.status ?? cp?.status ?? "unknown");
  const pendingItems = effStatus === "completed" ? aggregatePendingVerification(activeEnvs, { inheritedChecks: cpSnap?.inheritedVerificationChecks, cwd: ws.cwd, target }).pending : [];
  const effDeliveryState = inv.drifted.length > 0 && rec.status === "completed"
    ? "artifact_drift"
    : (typeof rec.deliveryState === "string" ? rec.deliveryState : (pendingItems.length > 0 ? "pending_verification" : undefined));
  const userFacingStatusSummary = `Flow ${flowId ?? "current"} [${effStatus}${effDeliveryState ? ` · ${effDeliveryState}` : ""}] rev ${mandate?.rev ?? 1}${deliveredArtifacts.length ? ` · delivered: ${deliveredArtifacts.join(", ")}` : ""}${pendingItems.length ? ` · pending: ${pendingItems.join("; ")}` : ""}`;
  const driftPatch = inv.drifted.length > 0
    ? { driftedArtifacts: inv.drifted, ...(rec.status === "completed" ? { deliveryState: "artifact_drift" } : {}) }
    : (pendingItems.length > 0 && !rec.deliveryState ? { deliveryState: "pending_verification", pendingVerification: pendingItems } : {});
  const decisionTrailPath = flowId ? getDecisionTrailPath(ws.cwd, flowId) : null;
  return {
    ...payload, ...driftPatch, userFacingStatusSummary, ...(flowId ? { flowId } : {}), ...(mandateId ? { mandateId } : {}),
    ...(decisionTrailPath && existsSync(decisionTrailPath) ? { decisionTrailPath } : {}),
    ...(mandate ? { mandateRev: mandate.rev, goal: mandate.goal, constraints: getEffectiveMandateConstraints(mandate), acceptance: getEffectiveMandateAcceptance(mandate), ...(activeStageDraft ? { userAcceptance: mandate.acceptance, stageDraft: activeStageDraft } : {}) } : {}),
    ...(effectiveInitialRev !== undefined ? { initialMandateRev: effectiveInitialRev } : {}),
    ...(deliveredArtifacts.length > 0 ? { deliveredArtifacts } : {}), ...(historicalArtifacts.length > 0 ? { historicalArtifacts } : {}),
    ...(consultations.length > 0 ? { consultations } : {}), ...(candidateComparison ? { candidateComparison } : {}),
    ...(preservedFindings.length > 0 ? { preservedFindings } : {}),
    ...(revisedInFlight ? { revisedInFlight: true, ...(supersededGoal ? { supersededGoal } : {}), ...(revisions.length > 1 ? { revisions: compactRevisionHistory(revisions) } : {}), ...(revisionNotice ? { revisionNotice } : {}) } : {}),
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

export interface UserTranscriptCursor {
  count: number;
  lastUserTurnKey: string;
  lastUserText: string;
}

function extractEntryText(msg: any): string {
  if (!msg) return "";
  if (typeof msg === "string") return msg.trim();
  if (typeof msg.content === "string") return msg.content.trim();
  if (Array.isArray(msg.content)) {
    return msg.content.map((p: any) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : "")).filter(Boolean).join("\n").trim();
  }
  return typeof msg.text === "string" ? msg.text.trim() : "";
}

export function normalizeRecipientSessionId(raw: string | null | undefined): string {
  const s = raw?.trim();
  return !s || s === "default" ? "__default__" : s;
}

export function isHostSubagentSession(ctx: any): boolean {
  if (process.env.OMP_ENHANCE_SUBPROCESS === "1") return true;
  const sm = ctx?.sessionManager;
  if (!sm) return false;
  let sessionFile = "";
  let parentSession = "";
  try {
    const rawFile = typeof sm.getSessionFile === "function" ? sm.getSessionFile() : undefined;
    if (typeof rawFile === "string") sessionFile = rawFile.trim();
    const header = typeof sm.getHeader === "function" ? sm.getHeader() : undefined;
    if (typeof header?.parentSession === "string") parentSession = header.parentSession.trim();
  } catch {}
  if (sessionFile && parentSession) {
    const parentStem = path.resolve(parentSession.replace(/\.jsonl$/i, ""));
    if (path.resolve(sessionFile).startsWith(`${parentStem}${path.sep}`)) return true;
  }
  if (sessionFile) {
    const parentFile = `${path.dirname(path.resolve(sessionFile))}.jsonl`;
    try { if (existsSync(parentFile)) return true; } catch {}
  }
  if (!sessionFile && parentSession && ctx?.hasUI === false) return true;
  return false;
}

export function captureUserTranscriptCursor(ctx: any): UserTranscriptCursor | null {
  const fn = ctx?.sessionManager?.getBranch ?? ctx?.sessionManager?.getEntries;
  if (typeof fn !== "function") return null;
  try {
    const entries: any[] = fn.call(ctx.sessionManager) ?? [];
    let count = 0;
    let lastEntry: any = null;
    let lastMsg: any = null;
    for (const e of entries) {
      const m = e?.type === "message" ? e.message : e;
      if (m?.role === "user") { count += 1; lastEntry = e; lastMsg = m; }
    }
    if (count === 0) return { count: 0, lastUserTurnKey: "empty:0", lastUserText: "" };
    const lastUserText = extractEntryText(lastMsg);
    const digest = createHash("sha256")
      .update(JSON.stringify({ id: typeof lastEntry?.id === "string" ? lastEntry.id : null, text: lastUserText }))
      .digest("hex")
      .slice(0, 16);
    return { count, lastUserTurnKey: `u:${count}:${digest}`, lastUserText };
  } catch { return null; }
}

export function collectWaitingCandidateDigests(ws: ManagedWorkspace, mandateId: string, lastHandoffId?: string | null): Array<{ path: string; sha256: string }> {
  if (ws.store.isClosed()) return [];
  const env = lastHandoffId ? ws.store.getHandoff(lastHandoffId) : null;
  const arts = env?.artifacts.length ? env.artifacts : ws.store.listArtifacts(mandateId);
  const byPath = new Map<string, string>();
  for (const a of arts) {
    const live = snapshotSinglePathSync(path.resolve(ws.cwd, a.path));
    byPath.set(a.path, live?.sha256 ?? a.sha256);
  }
  return [...byPath.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([p, sha256]) => ({ path: p, sha256 }));
}

export function computeWaitingQuestionKey(
  snap: FlowRoomSnapshot, reason?: string, opts?: { lastHandoffId?: string | null; candidateArtifacts?: readonly { path: string; sha256: string }[] },
): string {
  const waiting = collectWaitingNodes(snap);
  const digest = createHash("sha256")
    .update(JSON.stringify({
      stages: snap.stages.length, waiting, reason: reason ?? snap.reason ?? "",
      ...(opts?.lastHandoffId ? { lastHandoffId: opts.lastHandoffId } : {}),
      ...(opts?.candidateArtifacts?.length ? { candidateArtifacts: opts.candidateArtifacts } : {}),
    }))
    .digest("hex")
    .slice(0, 16);
  return `wq:${digest}`;
}

export function buildAtomicSettlementSeed(input: {
  targetWs: ManagedWorkspace; originWs: ManagedWorkspace; ctx: any; flowId: string; mandate: Mandate;
  roleChain: string[]; snap: FlowRoomSnapshot; isBackground?: boolean; result?: FlowRunResult; error?: unknown;
  preExistingWaitingIds?: readonly string[]; recipientSessionId?: string;
}): SettlementOutboxSeed | undefined {
  const status = input.error ? "failed" : (input.result?.status ?? input.snap.status);
  const isPendingHold = status === "interrupted" && Boolean((input.result?.reason ?? input.snap.reason)?.startsWith(PENDING_INPUT_HOLD_PREFIX));
  if (status === "cancelled" || status === "running" || status === "idle" || isPendingHold) return undefined;
  const settlementKey = computeSettlementKey(input.snap) ?? `${input.flowId}:${status}:${input.snap.stages.length}`;
  const reportText = formatFlowEventReport(input, input.snap);
  // Host session managers can switch branches while a background role runs.
  // Never add the newly active session as a recipient or sample its transcript.
  const liveSid = input.originWs.getSessionId(input.ctx), originSid = input.recipientSessionId ?? liveSid;
  const owner = status === "waiting_input" && !input.targetWs.store.isClosed()
    ? input.targetWs.store.getFlowCheckpoint(input.flowId)?.originSessionId : null;
  const cursor = status === "waiting_input" && originSid === liveSid && (!owner || owner === originSid)
    ? captureUserTranscriptCursor(input.ctx) : null;
  const lockTranscript = Boolean(cursor && (cursor.count > 0 || input.isBackground));
  const lastHId = input.result?.finalEnvelope?.id ?? input.snap.stages.at(-1)?.envelope?.id ?? null;
  const postWaiting = status === "waiting_input" ? collectWaitingNodes(input.snap) : [];
  const preserveExisting = Boolean(status === "waiting_input" && input.preExistingWaitingIds?.length && postWaiting.length > 0 && postWaiting.every((w) => input.preExistingWaitingIds!.includes(w.nodeId)));
  return {
    settlementKey, reportText, recipientSessionIds: originSid ? [originSid] : undefined,
    ...(status === "waiting_input" ? {
      waitingQuestionKey: computeWaitingQuestionKey(input.snap, input.result?.reason, { lastHandoffId: lastHId, candidateArtifacts: collectWaitingCandidateDigests(input.targetWs, input.mandate.id, lastHId) }),
      ...(preserveExisting ? { preserveExistingWaitingGuard: true } : {}),
      ...(lockTranscript && cursor ? { waitingUserMsgCount: cursor.count, waitingLastUserTurnKey: cursor.lastUserTurnKey } : {}),
    } : {}),
  };
}

export async function settleManagedFlowOutcome(input: {
  ws: ManagedWorkspace; originWs: ManagedWorkspace; ctx: any; flowId: string; mandate: Mandate; roleChain: string[];
  isBackground: boolean; onBackgroundFlowSettled?: (s: BackgroundFlowSettlement) => void; result?: FlowRunResult; error?: unknown;
  preExistingWaitingIds?: readonly string[]; recipientSessionId?: string;
}): Promise<void> {
  const { ws, originWs, ctx, flowId, roleChain, isBackground, onBackgroundFlowSettled, result, error } = input;
  const mandate = (!ws.store.isClosed() ? ws.store.getMandate(input.mandate.id) : null) ?? input.mandate;
  const makeSeed = (snap: FlowRoomSnapshot) => buildAtomicSettlementSeed({ ...input, targetWs: ws, mandate, snap });
  if (isBackground) {
    const committed = await ws.room.settleBackground(result ? { result } : { error }, ctx, makeSeed);
    if (!committed.seed) return;
    const { saved, seed, snap } = committed;
    if (snap.status === "cancelled" || (snap.status === "interrupted" && snap.reason?.startsWith("Paused by user"))) return;
    onBackgroundFlowSettled?.({
      targetWs: ws, originWs, ctx, flowId, mandate, roleChain, seed, committedVersion: saved.stateVersion,
      ...(saved.settledEventKey === seed.settlementKey ? { alreadyPersistedOutboxKey: seed.settlementKey } : {}),
      ...(result ? { result } : {}), ...(error !== undefined ? { error } : {}),
    });
    return;
  }
  let key: string | undefined;
  const capture = (snap: FlowRoomSnapshot) => { const seed = makeSeed(snap); key = seed?.settlementKey; return seed; };
  if (result) ws.room.finishFlow(result, ctx, capture); else ws.room.failFlow(error, ctx, capture);
  if (key && !ws.store.isClosed()) {
    try { ws.store.markFlowSettlementDelivered(flowId, key, input.recipientSessionId ?? originWs.getSessionId(ctx)); } catch {}
  }
}

export type WaitingCursor = Pick<UserTranscriptCursor, "count" | "lastUserTurnKey">;
export type WaitingCursors = Record<string, WaitingCursor>;

interface BranchReceipt {
  cursors?: WaitingCursors;
  before: () => WaitingCursor | null;
}

// A legacy event may lack cursor metadata. Only the branch prefix *preceding*
// that event is admissible evidence. Later user messages may already be replies.
function branchReceipts(ctx: any): Map<string, BranchReceipt> {
  const out = new Map<string, BranchReceipt>();
  const fn = ctx?.sessionManager?.getBranch ?? ctx?.sessionManager?.getEntries;
  if (typeof fn !== "function") return out;
  try {
    const entries = fn.call(ctx.sessionManager) ?? [];
    for (const [i, raw] of entries.entries()) {
      const m = raw?.message ?? raw;
      if (String(m?.customType ?? raw?.customType ?? "").toLowerCase() !== "omp-enhance-flow-event") continue;
      const details = m?.details ?? raw?.details;
      if (!Array.isArray(details?.eventIds)) continue;
      const before = () => captureUserTranscriptCursor({ sessionManager: { getBranch: () => entries.slice(0, i) } });
      for (const id of details.eventIds) if (typeof id === "string" && !out.has(id)) out.set(id, { cursors: details.waitingCursors, before });
    }
  } catch {}
  return out;
}

function receiptCursor(receipt: BranchReceipt | undefined, flowId: string): WaitingCursor | null {
  const c = receipt?.cursors?.[flowId];
  return c && Number.isSafeInteger(c.count) && c.count >= 0 && typeof c.lastUserTurnKey === "string" ? c : null;
}

export function branchWaitingCursor(ctx: any, flowId: string, key: string): WaitingCursor | null {
  const receipt = branchReceipts(ctx).get(`${flowId}::${key}`);
  return receiptCursor(receipt, flowId) ?? receipt?.before() ?? null;
}

export type ClaimWrite =
  | { kind: "confirm"; ws: ManagedWorkspace; records: OutboxRecord[]; waitingGuard?: WaitingGuardPatch }
  | { kind: "release"; ws: ManagedWorkspace; records: OutboxRecord[] };

export function writeClaim(claimerId: string, op: ClaimWrite): void {
  if (op.ws.store.isClosed()) return;
  if (op.kind === "confirm") op.ws.store.confirmOutboxDelivered(claimerId, op.records, op.waitingGuard, { nonBlocking: true });
  else op.ws.store.releaseOutboxClaim(claimerId, op.records, { nonBlocking: true });
}

export function deliverClaimedOutboxRecords(input: {
  claimedGroups: Array<{ ws: ManagedWorkspace; records: OutboxRecord[] }>; fgWs: ManagedWorkspace; ctx: any; curSid: string; claimerId: string;
  emit: (content: string, originWs: ManagedWorkspace, ctx: any, eventIds?: string[], waitingCursors?: WaitingCursors) => boolean;
  onDelivered: (rec: OutboxRecord, cursor: WaitingCursor | null) => void;
  write?: (op: ClaimWrite) => void;
}): number {
  const write = input.write ?? ((op: ClaimWrite) => writeClaim(input.claimerId, op));
  const receipts = branchReceipts(input.ctx);
  let current: WaitingCursor | null | undefined;
  const waitingCursors: WaitingCursors = Object.create(null);
  const items = input.claimedGroups.flatMap(({ ws, records }) => records.map(rec => {
    const id = `${rec.flowId}::${rec.settlementKey}`, receipt = receipts.get(id);
    const check = rec.flowStatus === "waiting_input" || rec.flowStatus === "cancelled";
    const cp = check && !ws.store.isClosed() ? ws.store.getFlowCheckpoint(rec.flowId) : null;
    // Keep the durable history but retire an unanswered prompt that another
    // window already cancelled. It must not wake a coordinator to ask again.
    const retired = cp?.status === "cancelled" && cp.cancelledFromStatus === "waiting_input" && cp.settledEventKey === rec.settlementKey;
    const waiting = rec.flowStatus === "waiting_input" && (!cp?.settledEventKey || cp.settledEventKey === rec.settlementKey);
    const origin = !cp?.originSessionId || input.curSid === normalizeRecipientSessionId(cp.originSessionId);
    const stored = origin && cp?.waitingUserMsgCount != null
      ? { count: cp.waitingUserMsgCount, lastUserTurnKey: cp.waitingLastUserTurnKey ?? "" } : null;
    const cursor = !waiting ? null : receipt
      ? receiptCursor(receipt, rec.flowId) ?? stored ?? receipt.before()
      : stored ?? (current ??= captureUserTranscriptCursor(input.ctx));
    if (!receipt && cursor) waitingCursors[rec.flowId] = { count: cursor.count, lastUserTurnKey: cursor.lastUserTurnKey };
    const waitingGuard = origin && cursor && (!stored || cursor.count < stored.count)
      ? { waitingUserMsgCount: cursor.count, waitingLastUserTurnKey: cursor.lastUserTurnKey } : undefined;
    return { ws, rec, id, receipt, retired, cursor, waitingGuard };
  }));
  const toEmit = items.filter(it => !it.receipt && !it.retired);
  if (toEmit.length) {
    const report = toEmit.map(it => annotateOutboxReportWithLiveDrift(it.ws, it.rec)).join("\n\n---\n\n");
    if (!input.emit(report, input.fgWs, input.ctx, toEmit.map(it => it.id), waitingCursors)) {
      for (const group of input.claimedGroups) write({ kind: "release", ...group });
      return 0;
    }
  }
  for (const { ws, rec, cursor, waitingGuard } of items) {
    write({ kind: "confirm", ws, records: [rec], ...(waitingGuard ? { waitingGuard } : {}) });
    input.onDelivered(rec, cursor);
  }
  return items.filter(it => !it.retired).length;
}

export class SessionDispatchGuard {
  private readonly lastBySessionCwd = new Map<string, SessionDispatchRecord>();
  private readonly startCursorByFlow = new Map<string, { turnKey: string; count: number; text: string }>();
  private key(sessionId: string, cwd: string): string { return `${sessionId}::${cwd}`; }
  recordDispatch(rec: SessionDispatchRecord): void {
    this.lastBySessionCwd.set(this.key(rec.sessionId, rec.cwd), rec);
    if (rec.startUserTurnKey) this.startCursorByFlow.set(rec.flowId, { turnKey: rec.startUserTurnKey, count: rec.startUserMsgCount ?? 0, text: rec.startUserText ?? "" });
  }
  getFlowStartCursor(flowId: string): { turnKey: string; count: number; text: string } | undefined { return this.startCursorByFlow.get(flowId); }
  recordFlowStartCursor(flowId: string, cur: { lastUserTurnKey: string; count: number; lastUserText: string } | null): void { if (cur) this.startCursorByFlow.set(flowId, { turnKey: cur.lastUserTurnKey, count: cur.count, text: cur.lastUserText }); }
  checkStartAllowed(input: { ws: ManagedWorkspace; sessionId: string; userTurnKey: string | null; basedOnFlowId?: string; basedOnRev?: number }): { allowed: true } | { allowed: false; payload: Record<string, unknown> } {
    const { ws, sessionId, userTurnKey, basedOnFlowId, basedOnRev } = input;
    if (ws.store.isClosed()) return { allowed: true };
    if (basedOnFlowId && basedOnRev !== undefined) {
      const cp = ws.store.getFlowCheckpoint(basedOnFlowId), mandate = cp ? ws.store.getMandate(cp.mandateId) : null;
      if (cp && mandate && mandate.rev > basedOnRev) {
        const snap = snapshotFromCheckpoint(cp, ws.cwd), finalEnvelope = cp.lastHandoffId ? ws.store.getHandoff(cp.lastHandoffId) : null;
        return { allowed: false, payload: enrichAuthoritativeFlowPayload(ws, { started: false, staleRevisionBlocked: true, staleRedispatchBlocked: true, cwd: ws.cwd, flowId: cp.flowId, status: cp.status, basedOnRev, finalEnvelope, stages: snap.stages, error: `Refused stale dispatch based on Flow "${cp.flowId}" rev ${basedOnRev}: authoritative revision is now rev ${mandate.rev} ("${mandate.goal}"). Report the rev-${mandate.rev} result instead.` }, { flowId: cp.flowId, mandateId: cp.mandateId, initialMandateRev: basedOnRev }) };
      }
    }
    if (userTurnKey) {
      const prior = this.lastBySessionCwd.get(this.key(sessionId, ws.cwd));
      if (prior && prior.userTurnKey === userTurnKey) {
        const latestMandate = ws.store.getMandate(prior.mandateId), revs = latestMandate ? ws.store.listMandateRevisions(latestMandate.id) : [];
        const hasUserRev = revs.length === 0 || revs.some((r) => r.rev > prior.initialMandateRev && !r.sourceSessionId?.startsWith("stage:"));
        const openPending = ws.store.listOpenPendingFlowInputs(prior.flowId, 120_000);
        if ((latestMandate && latestMandate.rev > prior.initialMandateRev && hasUserRev) || openPending.length > 0) {
          const cp = ws.store.getFlowCheckpoint(prior.flowId), snap = cp ? snapshotFromCheckpoint(cp, ws.cwd) : ws.room.getSnapshot();
          const finalEnvelope = cp?.lastHandoffId ? ws.store.getHandoff(cp.lastHandoffId) : null;
          return {
            allowed: false,
            payload: enrichAuthoritativeFlowPayload(ws, {
              started: false, staleRedispatchBlocked: true, supersededByFlowId: prior.flowId, cwd: ws.cwd, flowId: prior.flowId, status: cp?.status ?? snap.status, finalEnvelope, stages: snap.stages,
              error: openPending.length > 0
                ? `Blocked re-dispatching superseded rev-${prior.initialMandateRev} goal in the same user turn: Flow "${prior.flowId}" has an unresolved cross-window user instruction ("${openPending[0]!.text}"). Resolve the scope revision on "${prior.flowId}" first instead of re-dispatching the old order.`
                : `Blocked re-dispatching superseded rev-${prior.initialMandateRev} goal in the same user turn: Flow "${prior.flowId}" was formally revised in-flight to rev ${latestMandate!.rev} ("${latestMandate!.goal}") with no new user instruction in this window. Report the authoritative rev-${latestMandate!.rev} result to the user (a new user message is required to start a separate order).`,
            }, { flowId: prior.flowId, mandateId: prior.mandateId, initialMandateRev: prior.initialMandateRev, initialGoal: prior.initialGoal }),
          };
        }
      }
    }
    return { allowed: true };
  }
}
