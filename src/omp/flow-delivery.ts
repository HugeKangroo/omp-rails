import { waitingReceiptText } from "./settlement-context.ts";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { snapshotSinglePathSync, verifyArtifactDigest, normalizeRelPath } from "../core/fs.ts";
import { checkpointSettlementKey, currentSettlement, historicalSettlementReport, normalizeRecipientSessionId } from "../core/store-outbox.ts";
import { projectDeadCheckpointAsInterrupted, type OutboxRecord, type SettlementOutboxSeed, type WaitingGuardPatch } from "../core/store.ts";
import { reserveSyncResult, sessionReceiptEntries, settlementEventId } from "./settlement-receipts.ts";
import type { ConsultationRecord, FlowRunResult, HandoffEnvelope, Mandate, MandateRevisionRecord } from "../core/types.ts";
import { PENDING_INPUT_HOLD_PREFIX } from "../flow/board.ts";
import { getDecisionTrailPath } from "../flow/decision-trail.ts";
import { aggregatePendingVerification, CREATIVE_MEDIA_EXT_RE } from "../flow/handoff.ts";
import { flowStatusPriorityRank, projectFlowVerification } from "../flow/outcome-projection.ts";
import { getEffectiveMandateAcceptance, getEffectiveMandateConstraints } from "../flow/handoff-coverage.ts";
import { isCheckpointResumable, snapshotFromCheckpoint, type FlowRoomSnapshot } from "../flow/state.ts";
import { flowSnapshotSignature } from "../flow/state-helpers.ts";
import { projectReportDelivery } from "./delivery-projection.ts";
import { reportInventory, type LiveMediaArtifact } from "./delivery-inventory.ts";
import { annotateOutboxReportWithLiveDrift } from "./cross-flow-lineage.ts";
import { collectWaitingNodes, formatFlowEventReport, toFlowSummary, type HubFlowSummary } from "./hub-helpers.ts";
import type { BackgroundFlowSettlement, ManagedWorkspace } from "./workspace.ts";

function summaryPriorityRank(summary: HubFlowSummary): number {
  const isCoordOnly = summary.status === "waiting_input"
    && Boolean(summary.waitingNodes?.length)
    && (!summary.questionsForUser || summary.questionsForUser.length === 0);
  return flowStatusPriorityRank({
    status: summary.status,
    isCoordinatorOnlyWaiting: isCoordOnly,
    pendingCount: summary.pendingVerification?.length ?? 0,
  });
}

const workspaceFlowSummaryCache = new WeakMap<
  ManagedWorkspace,
  { rev: string; checkedAt: number; hasRemoteRunning: boolean; summaries: HubFlowSummary[] }
>();

export function collectAllWorkspaceFlowSummaries(workspaces: Iterable<ManagedWorkspace>): HubFlowSummary[] {
  const out: HubFlowSummary[] = [], globalSeen = new Set<string>(), now = Date.now();
  for (const ws of workspaces) {
    const roomSnap = ws.room.getSnapshot();
    const hasLease = ws.room.hasActiveLeaseOwnership();
    const storeRev = !ws.store.isClosed() ? ws.store.getFlowRunsRevision() : "closed";
    const rev = `${storeRev}::${hasLease}::${flowSnapshotSignature(roomSnap)}`;
    const cached = workspaceFlowSummaryCache.get(ws);
    if (cached && cached.rev === rev && (!cached.hasRemoteRunning || now - cached.checkedAt < 1_000)) {
      for (const s of cached.summaries) {
        if (s.flowId && globalSeen.has(s.flowId)) continue;
        if (s.flowId) globalSeen.add(s.flowId);
        out.push(s);
      }
      continue;
    }
    const wsOut: HubFlowSummary[] = [], seen = new Set<string>();
    let emitted = 0;
    if (hasLease && roomSnap.flowId) {
      wsOut.push(toFlowSummary(ws.cwd, roomSnap, ws.room.isResumable()));
      seen.add(roomSnap.flowId); emitted += 1;
    }
    const recentCps = !ws.store.isClosed() ? ws.store.listFlowCheckpoints(20) : [];
    const openCps = !ws.store.isClosed() ? ws.store.listOpenActionableCheckpoints() : [];
    const mergedCps = [...recentCps], cpSeen = new Set(recentCps.map((c) => c.flowId));
    for (const ocp of openCps) if (!cpSeen.has(ocp.flowId)) { cpSeen.add(ocp.flowId); mergedCps.push(ocp); }
    const mandateAccCache = new Map<string, readonly string[] | undefined>();
    const parsed = mergedCps.map((raw) => {
      const cp = raw.status === "running" ? projectDeadCheckpointAsInterrupted(raw) : raw;
      const snap = snapshotFromCheckpoint(cp, ws.cwd);
      let acc: readonly string[] | undefined;
      if (!ws.store.isClosed() && cp.mandateId) {
        if (mandateAccCache.has(cp.mandateId)) acc = mandateAccCache.get(cp.mandateId);
        else { acc = ws.store.getMandate(cp.mandateId)?.acceptance; mandateAccCache.set(cp.mandateId, acc); }
      }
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
        wsOut.push(isOpenFollowUp ? { ...summary, pendingFollowUp: true } : summary);
        seen.add(cp.flowId); emitted += 1;
      }
    }
    if (emitted === 0) wsOut.push(toFlowSummary(ws.cwd, roomSnap, ws.room.isResumable()));
    const hasRemoteRunning = wsOut.some((s) => s.status === "running" && Boolean(s.remoteOwnerPid));
    workspaceFlowSummaryCache.set(ws, { rev, checkedAt: now, hasRemoteRunning, summaries: wsOut });
    for (const s of wsOut) {
      if (s.flowId && globalSeen.has(s.flowId)) continue;
      if (s.flowId) globalSeen.add(s.flowId);
      out.push(s);
    }
  }
  return out.sort((a, b) => summaryPriorityRank(a) - summaryPriorityRank(b));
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
  if (rec.deliveryState === "settlement_notification" || rec.deliveryState === "settlement_report") return { ...payload, deliveryState: rec.deliveryState };
  const flowId = (opts?.flowId ?? (typeof rec.flowId === "string" ? rec.flowId : undefined) ?? ws.room.getSnapshot().flowId) || undefined;
  const cp = flowId && !ws.store.isClosed() ? ws.store.getFlowCheckpoint(flowId) : null;
  const mandateId = (opts?.mandateId ?? (typeof rec.mandateId === "string" ? rec.mandateId : undefined) ?? cp?.mandateId ?? ws.room.getSnapshot().mandateId) || undefined;
  const mandate: Mandate | null = mandateId && !ws.store.isClosed() ? ws.store.getMandate(mandateId) : null;
  const revisions = mandate && !ws.store.isClosed() ? ws.store.listMandateRevisions(mandate.id) : [];
  const rev1 = revisions.find((r) => r.rev === 1);
  const effectiveInitialRev = opts?.initialMandateRev ?? (revisions.length > 0 ? revisions[0]!.rev : mandate?.rev);
  const userRevisions = revisions.filter((r) => r.rev > (effectiveInitialRev ?? 1) && !r.sourceSessionId?.startsWith("stage:"));
  const revisedInFlight = Boolean(mandate && effectiveInitialRev !== undefined && mandate.rev > effectiveInitialRev && (revisions.length === 0 || userRevisions.length > 0));
  const projection = projectReportDelivery({ ws, flowId, result: rec, room: ws.room.getSnapshot(), rev: mandate?.rev, checkpoint: cp, extra: opts?.extraEnvelopes });
  const { receipts: activeEnvs, history: uniqEnvs, target, snap: cpSnap } = projection;
  const effStatus = String(rec.status ?? cp?.status ?? "unknown");
  const finalVerdict = (rec.finalEnvelope as HandoffEnvelope | null | undefined)?.verdict ?? cpSnap?.stages.at(-1)?.envelope?.verdict ?? null;
  const verificationProj = projectFlowVerification({
    status: effStatus,
    envelopes: activeEnvs,
    preFiltered: true,
    finalVerdict,
    inheritedChecks: cpSnap?.inheritedVerificationChecks,
    cwd: ws.cwd,
    target,
    roles: ws.roles,
    roleSnapshots: cpSnap?.roleSnapshots,
  });
  const inventory = reportInventory(ws, projection, mandate?.acceptance ?? []);
  const sources = verificationProj.ledger.sourceArtifacts;
  const inv = inventory.summary(sources);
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
  const docDrift = effStatus === "completed" ? inventory.docDrift() : null;
  const pendingItems = verificationProj.pending;
  const effDeliveryState = inv.drifted.length > 0 && rec.status === "completed"
    ? "artifact_drift"
    : (typeof rec.deliveryState === "string" ? rec.deliveryState : (pendingItems.length > 0 ? "pending_verification" : undefined));
  const userFacingStatusSummary = `Flow ${flowId ?? "current"} [${effStatus}${effDeliveryState ? ` · ${effDeliveryState}` : ""}] rev ${mandate?.rev ?? 1}${deliveredArtifacts.length ? ` · delivered: ${deliveredArtifacts.join(", ")}` : ""}${pendingItems.length ? ` · pending: ${pendingItems.join("; ")}` : ""}`;
  const driftPatch = inv.drifted.length > 0
    ? { driftedArtifacts: inv.drifted, ...(rec.status === "completed" ? { deliveryState: "artifact_drift" } : {}) }
    : (pendingItems.length > 0 && !rec.deliveryState ? { deliveryState: "pending_verification", pendingVerification: pendingItems } : {});
  const decisionTrailPath = flowId ? getDecisionTrailPath(ws.cwd, flowId) : null;
  const enriched: T & Record<string, unknown> = {
    ...payload, ...driftPatch, userFacingStatusSummary, ...(flowId ? { flowId } : {}), ...(mandateId ? { mandateId } : {}),
    ...(docDrift ? { docDrift } : {}),
    ...(target?.unavailable ? { deliveryTargetIssue: target.unavailable } : {}),
    ...(decisionTrailPath && existsSync(decisionTrailPath) ? { decisionTrailPath } : {}),
    ...(mandate ? { mandateRev: mandate.rev, goal: mandate.goal, constraints: getEffectiveMandateConstraints(mandate), acceptance: getEffectiveMandateAcceptance(mandate), ...(activeStageDraft ? { userAcceptance: mandate.acceptance, stageDraft: activeStageDraft } : {}) } : {}),
    ...(effectiveInitialRev !== undefined ? { initialMandateRev: effectiveInitialRev } : {}),
    ...(deliveredArtifacts.length > 0 ? { deliveredArtifacts } : {}), ...(historicalArtifacts.length > 0 ? { historicalArtifacts } : {}),
    ...(consultations.length > 0 ? { consultations } : {}), ...(candidateComparison ? { candidateComparison } : {}),
    ...(preservedFindings.length > 0 ? { preservedFindings } : {}),
    ...(revisedInFlight ? { revisedInFlight: true, ...(supersededGoal ? { supersededGoal } : {}), ...(revisions.length > 1 ? { revisions: compactRevisionHistory(revisions) } : {}), ...(revisionNotice ? { revisionNotice } : {}) } : {}),
  };
  if (!docDrift) delete enriched.docDrift;
  if (projection.net && !deliveredArtifacts.length) delete enriched.deliveredArtifacts;
  return enriched;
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
  lastUserAt?: number;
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

export { normalizeRecipientSessionId };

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

export function captureUserTranscriptCursor(ctx: any, activeBranchOnly = false, throughUser?: number): UserTranscriptCursor | null {
  const fn = ctx?.sessionManager?.getBranch ?? (!activeBranchOnly && ctx?.sessionManager?.getEntries);
  if (typeof fn !== "function") return null;
  try {
    const entries: any[] = fn.call(ctx.sessionManager) ?? [];
    let count = 0;
    let lastEntry: any = null;
    let lastMsg: any = null;
    for (const e of entries) {
      if (count === throughUser) break;
      const m = e?.type === "message" ? e.message : e;
      if (m?.role === "user" && !m.customType && !e?.customType) { count += 1; lastEntry = e; lastMsg = m; }
    }
    if (count === 0) return { count: 0, lastUserTurnKey: "empty:0", lastUserText: "" };
    const lastUserText = extractEntryText(lastMsg);
    const digest = createHash("sha256")
      .update(JSON.stringify({ id: typeof lastEntry?.id === "string" ? lastEntry.id : null, text: lastUserText }))
      .digest("hex")
      .slice(0, 16);
    // Only the active branch attests which human message belongs to this turn.
    // Preserve the original message time when the host later appends its wrapper.
    const timestamp = lastMsg.timestamp ?? lastEntry.timestamp;
    const at = typeof timestamp === "number" ? timestamp : typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
    const dated = fn === ctx.sessionManager.getBranch && Number.isFinite(at);
    return { count, lastUserTurnKey: `u:${count}:${digest}`, lastUserText, ...(dated ? { lastUserAt: at } : {}) };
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
  // Host session managers can switch branches while a background role runs.
  // Never add the newly active session as a recipient or sample its transcript.
  const liveSid = input.originWs.getSessionId(input.ctx), originSid = input.recipientSessionId ?? liveSid;
  const owner = status === "waiting_input" && !input.targetWs.store.isClosed()
    ? input.targetWs.store.getFlowCheckpoint(input.flowId)?.originSessionId : null;
  const cursor = status === "waiting_input" && originSid === liveSid && (!owner || owner === originSid)
    ? captureUserTranscriptCursor(input.ctx) : null;
  const lockTranscript = Boolean(cursor && (cursor.count > 0 || input.isBackground));
  const lastHId = input.result?.finalEnvelope?.id ?? input.snap.stages.at(-1)?.envelope?.id ?? null;
  const waitingQuestionKey = status === "waiting_input" ? computeWaitingQuestionKey(input.snap, input.result?.reason, {
    lastHandoffId: lastHId, candidateArtifacts: collectWaitingCandidateDigests(input.targetWs, input.mandate.id, lastHId),
  }) : undefined;
  const reportText = formatFlowEventReport(input, input.snap, waitingQuestionKey);
  const postWaiting = status === "waiting_input" ? collectWaitingNodes(input.snap) : [];
  const historicalReport = status === "waiting_input" ? [
    `[Flow history · waiting_input] flowId=${input.flowId} · Earlier questions from a superseded settlement:`,
    ...postWaiting.flatMap(node => node.questions.map(question => `- [${node.nodeId}] ${question}`)),
  ].join("\n") : undefined;
  const preserveExisting = Boolean(status === "waiting_input" && input.preExistingWaitingIds?.length && postWaiting.length > 0 && postWaiting.every((w) => input.preExistingWaitingIds!.includes(w.nodeId)));
  return {
    reportText, historicalReport, recipientSessionIds: originSid ? [originSid] : undefined,
    ...(status === "waiting_input" ? {
      waitingQuestionKey,
      ...(preserveExisting ? { preserveExistingWaitingGuard: true } : {}),
      ...(lockTranscript && cursor ? { waitingUserMsgCount: cursor.count, waitingLastUserTurnKey: cursor.lastUserTurnKey } : {}),
    } : {}),
  };
}

export async function settleManagedFlowOutcome(input: {
  ws: ManagedWorkspace; originWs: ManagedWorkspace; ctx: any; flowId: string; mandate: Mandate; roleChain: string[];
  isBackground: boolean; finishWait?: () => boolean; onBackgroundFlowSettled?: (s: BackgroundFlowSettlement) => void; result?: FlowRunResult; error?: unknown;
  preExistingWaitingIds?: readonly string[]; recipientSessionId?: string;
}) {
  const { ws, originWs, ctx, flowId, roleChain, onBackgroundFlowSettled, result, error } = input;
  const mandate = (!ws.store.isClosed() ? ws.store.getMandate(input.mandate.id) : null) ?? input.mandate;
  const makeSeed = (snap: FlowRoomSnapshot) => buildAtomicSettlementSeed({ ...input, targetWs: ws, mandate, snap });
  const { saved, seed: draft, snap } = await ws.room.settleBackground(result ? { result } : { error }, ctx, makeSeed);
  const seed = draft && { ...draft, settlementKey: saved.settledEventKey ?? checkpointSettlementKey(flowId, saved.stateVersion!) };
  // Once the committed result wins the wait, further input cannot take its place.
  const detached = input.finishWait?.();
  if (!seed || snap.status === "cancelled" || (snap.status === "interrupted" && snap.reason?.startsWith("Paused by user"))) return;
  const sync = !input.isBackground && !detached && !error && !ws.store.isClosed()
    ? reserveSyncResult(ws.store, ws.cwd, flowId, seed.settlementKey, input.recipientSessionId ?? originWs.getSessionId(ctx)) : undefined;
  if (!sync?.syncReceipt) {
    onBackgroundFlowSettled?.({
      targetWs: ws, originWs, ctx, flowId, mandate, roleChain, seed, committedVersion: saved.stateVersion,
      ...(saved.settledEventKey === seed.settlementKey ? { alreadyPersistedOutboxKey: seed.settlementKey } : {}),
      ...(result ? { result } : {}), ...(error !== undefined ? { error } : {}),
    });
  }
  if (sync?.syncReceipt && seed.historicalReport &&
      !currentSettlement(ws.store.getFlowCheckpoint(flowId), { eventStatus: "waiting_input", settlementKey: seed.settlementKey })) {
    return { sync: { ...sync, flowId, cwd: ws.cwd, deliveryState: "settlement_report",
      settlementReport: seed.historicalReport } };
  }
  return { sync, questionKey: seed.waitingQuestionKey };
}

export type WaitingCursor = Pick<UserTranscriptCursor, "count" | "lastUserTurnKey">;
export type WaitingCursors = Record<string, WaitingCursor>;

interface BranchReceipt {
  cursors?: WaitingCursors;
  before: () => WaitingCursor | null;
}

// A legacy event may lack cursor metadata. Only the branch prefix *preceding*
// that event is admissible evidence. Later user messages may already be replies.
function branchReceipts(ctx: any, wholeSession = false): Map<string, BranchReceipt> {
  const out = new Map<string, BranchReceipt>();
  const fn = ctx?.sessionManager?.getBranch ?? ctx?.sessionManager?.getEntries;

  try {
    const entries = wholeSession ? sessionReceiptEntries(ctx) : fn?.call(ctx.sessionManager) ?? [];
    for (const [i, raw] of entries.entries()) {
      const m = raw?.message ?? raw;
      if (String(m?.customType ?? raw?.customType ?? "").toLowerCase() !== "omp-enhance-flow-event") continue;
      const details = m?.details ?? raw?.details;
      if (!Array.isArray(details?.eventIds)) continue;
      // A session-wide prefix can include siblings. Legacy cursors must come from the selected branch.
      const before = () => wholeSession ? null : captureUserTranscriptCursor({ sessionManager: { getBranch: () => entries.slice(0, i) } });
      for (const id of details.eventIds) if (typeof id === "string" && !out.has(id)) out.set(id, { cursors: details.waitingCursors, before });
    }
  } catch {}
  return out;
}

function receiptCursor(receipt: BranchReceipt | undefined, id: string, flowId: string): WaitingCursor | null {
  const c = receipt?.cursors?.[id] ?? receipt?.cursors?.[flowId];
  return c && Number.isSafeInteger(c.count) && c.count >= 0 && typeof c.lastUserTurnKey === "string" ? c : null;
}

export function branchWaitingCursor(ctx: any, id: string, flowId: string, key: string): WaitingCursor | null {
  const onBranch = branchReceipts(ctx);
  // Old events can locate a turn on this branch, but never prove durable delivery.
  return (onBranch.get(id) ?? onBranch.get(`${flowId}::${key}`))?.before() ?? null;
}

export function registeredFlowEvents(ctx: any) {
  return branchReceipts(ctx, true);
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
  emit: (content: string, originWs: ManagedWorkspace, ctx: any, eventIds?: string[], waitingCursors?: WaitingCursors, reports?: string[], wakeCoordinator?: boolean) => boolean;
  onDelivered: (ws: ManagedWorkspace, rec: OutboxRecord, cursor: WaitingCursor | null) => void;
  awaitReceipt: (id: string, op: Extract<ClaimWrite, { kind: "confirm" }>) => void;
  write?: (op: ClaimWrite) => void;
}): number {
  const write = input.write ?? ((op: ClaimWrite) => writeClaim(input.claimerId, op));
  const receipts = registeredFlowEvents(input.ctx);
  let current: WaitingCursor | null | undefined;
  const waitingCursors: WaitingCursors = Object.create(null);
  const items = input.claimedGroups.flatMap(({ ws, records }) => records.map(rec => {
    const id = settlementEventId(ws, input.curSid, rec.flowId, rec.settlementKey), receipt = receipts.get(id);
    // Pre-migration rows lack a frozen event status. Consult the live checkpoint before replaying their actions.
    const check = rec.eventStatus === "waiting_input" || !rec.eventStatus || rec.flowStatus === "cancelled";
    const cp = check && !ws.store.isClosed() ? ws.store.getFlowCheckpoint(rec.flowId) : null;
    // Keep the durable history but retire an unanswered prompt that another
    // window already cancelled. It must not wake a coordinator to ask again.
    const retired = cp?.status === "cancelled" && cp.cancelledFromStatus === "waiting_input" && cp.settledEventKey === rec.settlementKey;
    const historical = check && !currentSettlement(cp, rec);
    const waiting = !historical && cp?.status === "waiting_input";
    const origin = !cp?.originSessionId || input.curSid === normalizeRecipientSessionId(cp.originSessionId);
    const stored = origin && cp?.waitingUserMsgCount != null
      ? { count: cp.waitingUserMsgCount, lastUserTurnKey: cp.waitingLastUserTurnKey ?? "" } : null;
    const cursor = !waiting ? null : receipt
      ? receiptCursor(receipt, id, rec.flowId) ?? stored ?? branchWaitingCursor(input.ctx, id, rec.flowId, rec.settlementKey)
      : stored ?? (current ??= captureUserTranscriptCursor(input.ctx));
    const waitingGuard = origin && cursor && (!stored || cursor.count < stored.count)
      ? { waitingUserMsgCount: cursor.count, waitingLastUserTurnKey: cursor.lastUserTurnKey } : undefined;
    return { ws, rec, id, receipt, retired, historical, waiting, cursor, waitingGuard };
  }));
  const toEmit = items.filter(it => !it.receipt && !it.retired);
  if (toEmit.length) {
    // Older hosts index single-Flow cursors by flowId. A batch from two copies
    // needs a cursor per occurrence, even when both copies wait on the same ID.
    const flowCounts = new Map<string, number>();
    for (const { rec } of toEmit) flowCounts.set(rec.flowId, (flowCounts.get(rec.flowId) ?? 0) + 1);
    for (const { rec, id, cursor } of toEmit) {
      if (cursor) waitingCursors[flowCounts.get(rec.flowId) === 1 ? rec.flowId : id] = { count: cursor.count, lastUserTurnKey: cursor.lastUserTurnKey };
    }
    const reports = toEmit.map(it => {
      if (it.historical) return historicalSettlementReport(it.rec.flowId, it.rec);
      if (it.waiting) return waitingReceiptText(it.id);
      return annotateOutboxReportWithLiveDrift(it.ws, it.rec);
    });
    const report = reports.join("\n\n---\n\n");
    const wakeCoordinator = toEmit.some(it => !it.historical);
    if (!input.emit(report, input.fgWs, input.ctx, toEmit.map(it => it.id), waitingCursors, reports, wakeCoordinator)) {
      for (const group of input.claimedGroups) write({ kind: "release", ...group });
      return 0;
    }
  }
  for (const { ws, rec, id, retired, cursor, waitingGuard } of items) {
    const op = { kind: "confirm" as const, ws, records: [rec], waitingGuard };
    if (retired) write(op);
    else input.awaitReceipt(id, op);
    input.onDelivered(ws, rec, cursor);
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
