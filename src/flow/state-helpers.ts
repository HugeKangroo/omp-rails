import { existsSync } from "node:fs";
import path from "node:path";
import type { EnhanceStore, PersistedFlowCheckpoint } from "../core/store.ts";
import { markMachineStateInterrupted, projectDeadCheckpointAsInterrupted } from "../core/store-schema.ts";
import type {
  FlowGraphSnapshot, FlowLeaseMode, FlowMachineState, FlowRoomStatus, FlowStageTrace, FlowUserSteer,
  HandoffEnvelope, Mandate, ObservedToolCall, RoleSpec, RoomEntry, SupervisorDecision, UsageSummary, VerificationCheckItem,
} from "../core/types.ts";
import { extractAcceptanceFileRefs } from "./handoff-coverage.ts";
import { blockedOrigin, canDiscard } from "../core/flow-recovery.ts";
import { buildFlowGraphSnapshot, transitionFlow } from "./machine.ts";
import { migrateLegacySubStateMachine } from "./workflow.ts";
import type { ProxyAnswerEvidence } from "../core/graph-types.ts";
import { aggregatePendingVerification, filterActiveRevisionEnvelopes } from "./verification-ledger.ts";

export interface ActiveStageControls {
  steer: (message: string) => Promise<void>;
  abort: () => Promise<void>;
  preemptForRevision?: () => Promise<void>;
}
export interface StageTurnSummaryLike {
  envelope: HandoffEnvelope | null; observedCalls: ObservedToolCall[]; assistantText: string; usage: UsageSummary | null;
  abortedBySupervisor?: SupervisorDecision | null; cancelledByUser?: boolean; hostError?: string | null;
  transcriptPath?: string | null;
}
export interface FlowObserver {
  isCancelled?: () => boolean;
  allocateStageId?: (info: { roleId: string; round: number; stepIndex: number }) => string;
  getUserSteers?: () => readonly FlowUserSteer[];
  drainPendingSteers?: (info?: { roleId?: string; nodeId?: string; stageId?: string; phase?: "pre_stage" | "mid_stage" }) => Promise<number>;
  bindControls?: (controls: ActiveStageControls | null, stageId?: string) => void;
  onProgress?: (info: { currentIndex: number; repairRound: number; lastHandoffId: string | null; lastRejectionSig?: string | null; nextStageSeq?: number }) => void;
  onMandateSynced?: (goal: string) => void;
  onStageMandateSynced?: (stageId: string, mandate: Mandate) => void;
  onStageStart?: (info: { stageId: string; nodeId?: string; role: RoleSpec; round: number; toTarget: string; modelLabel: string; mandateRev?: number }) => void;
  onStageModelResolved?: (stageId: string, modelLabel: string) => void;
  onToolStart?: (stageId: string, summary: string) => void;
  onToolEnd?: (stageId: string, call: ObservedToolCall) => void;
  onSessionActivity?: (stageId: string, summary?: string) => void;
  onSupervisorNote?: (stageId: string, note: string) => void;
  onStageEnd?: (stageId: string, info: { status: "ready" | "needs_input" | "rejected" | "blocked" | "violation" | "host_error" | "missing_handoff" | "aborted"; outcome: StageTurnSummaryLike | null; reason?: string; hostError?: string | null }) => void;
}
export interface FlowRoomSnapshot {
  // The render revision can advance without a checkpoint write. Mutations bind the persisted revision.
  viewRevision?: number;
  checkpointVersion?: number;
  blockedOrigin?: string;
  flowId: string | null; mandateId?: string; goal: string; cwd?: string; roleChain: string[]; status: FlowRoomStatus; reason?: string;
  currentIndex?: number; repairRound?: number; startedAt: string | null; endedAt: string | null; activeStageId: string | null;
  entries: RoomEntry[]; stages: FlowStageTrace[]; userSteers?: FlowUserSteer[]; graphSnapshot?: FlowGraphSnapshot | null;
  roleSnapshots?: Record<string, RoleSpec>; remoteOwnerPid?: number | null; updatedAt?: string;
  verifiedSourceFlowId?: string; inheritedVerificationChecks?: VerificationCheckItem[]; reusedHandoffIds?: string[];
}

const REPAIR_STAGE_RE = /^step-\d+-r(\d+)-(.+)$/;

// Superseded repair drafts and earlier rejected critiques stay in stage history,
// but a completed non-rejected Flow's verification ledger should reflect the final accepted rounds.
export function completedStageEnvelopes(stages: readonly { stageId?: string; envelope?: HandoffEnvelope | null }[]): HandoffEnvelope[] {
  const maxReadyRound = new Map<string, number>();
  for (const st of stages) {
    if (!st.envelope || st.envelope.verdict === "rejected") continue;
    const sid = st.stageId ?? st.envelope.stageId;
    const match = sid ? REPAIR_STAGE_RE.exec(sid) : null;
    if (!match) continue;
    const round = Number(match[1]), slot = match[2]!;
    maxReadyRound.set(slot, Math.max(maxReadyRound.get(slot) ?? -1, round));
  }
  const out: HandoffEnvelope[] = [];
  for (const st of stages) {
    const env = st.envelope;
    if (!env || env.verdict === "rejected") continue;
    const sid = st.stageId ?? env.stageId;
    const match = sid ? REPAIR_STAGE_RE.exec(sid) : null;
    if (match && Number(match[1]) < (maxReadyRound.get(match[2]!) ?? -1)) continue;
    out.push(env);
  }
  return out;
}

export function snapshotPendingItems(
  snap: Pick<FlowRoomSnapshot, "status" | "stages" | "inheritedVerificationChecks" | "reusedHandoffIds" | "graphSnapshot" | "cwd">,
): string[] {
  if (snap.status !== "completed" || snap.stages.at(-1)?.envelope?.verdict === "rejected") return [];
  const envs = completedStageEnvelopes(snap.stages);
  return aggregatePendingVerification(
    filterActiveRevisionEnvelopes(envs, undefined, snap.reusedHandoffIds?.length ? new Set(snap.reusedHandoffIds) : undefined),
    { target: snap.graphSnapshot, inheritedChecks: snap.inheritedVerificationChecks, ...(snap.cwd ? { cwd: snap.cwd } : {}) },
  ).pending;
}

// Used by both cache layers. Live notifications advance viewRevision even
// within a millisecond. Imported snapshots may only have the observable fields.
export function flowSnapshotSignature(s: FlowRoomSnapshot): string {
  const last = s.entries.at(-1);
  return JSON.stringify([
    s.flowId, s.status, s.updatedAt, s.viewRevision, s.blockedOrigin, s.checkpointVersion, s.goal, s.reason, s.roleChain, s.remoteOwnerPid, s.activeStageId,
    s.entries.length, last?.id, last?.text.length, last?.text, s.inheritedVerificationChecks, s.reusedHandoffIds,
    s.stages.map(st => [
      st.stageId, st.nodeId, st.roleId, st.roleName, st.status, st.modelLabel, st.activeTool,
      st.calls.length, st.calls.at(-1)?.isError, st.calls.at(-1)?.summary, st.assistantText?.length ?? 0,
      st.envelope?.id, st.envelope?.mandateRev, st.envelope?.verdict, st.envelope?.questionsForUser, st.envelope?.verificationScope,
    ]),
    s.graphSnapshot?.mergedRef, s.graphSnapshot?.mergedCommitSha,
    s.graphSnapshot?.nodes.map(n => [n.nodeId, n.role, n.status, n.activeStageId, n.escalationTarget]),
  ]);
}

export interface FlowRecoverySummary {
  hasOwner: boolean; ownerPid: number | null; existingArtifacts: string[]; missingExpectedArtifacts: string[]; lastStageSummary?: string;
}

export function buildFlowRecoverySummary(cwd: string, snap: FlowRoomSnapshot, mandateAcceptance?: readonly string[]): FlowRecoverySummary {
  const candidates: string[] = [], seen = new Set<string>();
  const addPath = (raw: string): void => {
    const clean = raw.trim().replace(/^\.\//, "");
    if (!clean || clean.startsWith("/") || clean.startsWith("..") || seen.has(clean)) return;
    seen.add(clean); candidates.push(clean);
  };
  for (const st of snap.stages) for (const a of st.envelope?.artifacts ?? []) addPath(a.path);
  for (const ref of extractAcceptanceFileRefs([...(mandateAcceptance ?? []), snap.goal]).required) addPath(ref.path);
  const existingArtifacts: string[] = [], missingExpectedArtifacts: string[] = [];
  const root = path.resolve(cwd);
  for (const rel of candidates) {
    const abs = path.resolve(root, rel);
    if (!abs.startsWith(`${root}${path.sep}`) && abs !== root) continue;
    if (existsSync(abs)) { if (existingArtifacts.length < 12) existingArtifacts.push(rel); }
    else if (missingExpectedArtifacts.length < 12) missingExpectedArtifacts.push(rel);
  }
  const lastStage = snap.stages.at(-1);
  return {
    hasOwner: Boolean(snap.remoteOwnerPid) || snap.status === "running",
    ownerPid: snap.remoteOwnerPid ?? null,
    existingArtifacts,
    missingExpectedArtifacts,
    ...(lastStage ? { lastStageSummary: `${lastStage.roleId}[${lastStage.status}] (${lastStage.calls.length} calls)` } : {}),
  };
}

export function extractReusedHandoffIdsFromMachineJson(machineStateJson: string | null | undefined, targetRev?: number): string[] {
  if (!machineStateJson) return [];
  try {
    const ms = JSON.parse(machineStateJson) as FlowMachineState;
    const effRev = targetRev ?? ms.reconciledMandateRev;
    const out = new Set<string>();
    for (const att of ms.reuseAttestations ?? []) {
      if (effRev === undefined || att.toRev === effRev) {
        const hid = ms.nodes?.[att.nodeId]?.lastHandoff?.id;
        if (hid) out.add(hid);
      }
    }
    return [...out];
  } catch { return []; }
}

const MAX_ASSISTANT_TEXT_CHARS = 16_384;
const DIRECTED_STEER_RE = /^(?:\[@([a-zA-Z0-9][a-zA-Z0-9_-]*)\]|@([a-zA-Z0-9][a-zA-Z0-9_-]*))\s+([\s\S]+)$/;

export function parseDirectedSteer(rawMessage: string): { text: string; targetRole?: string } {
  const clean = rawMessage.trim(), m = DIRECTED_STEER_RE.exec(clean);
  const candidate = m ? (m[1] ?? m[2] ?? "").trim() : "";
  const targetRole = candidate && candidate !== "supervisor" ? candidate : undefined;
  return { text: targetRole && m?.[3] ? m[3].trim() : clean, ...(targetRole ? { targetRole } : {}) };
}

export function resumableStatus(status: string, machineJson?: string | null): boolean {
  return status === "cancelled" || canDiscard(status, blockedOrigin(status, machineJson));
}

export function isCheckpointResumable(cp: PersistedFlowCheckpoint | null | undefined): boolean {
  const eff = cp?.status === "running" ? projectDeadCheckpointAsInterrupted(cp) : cp;
  return Boolean(
    eff?.flowId && eff.mandateId && eff.roleChain.length > 0 &&
    (Boolean(eff.machineStateJson) || eff.currentIndex < eff.roleChain.length) &&
    resumableStatus(eff.status, eff.machineStateJson),
  );
}

export function snapshotFromCheckpoint(cp: PersistedFlowCheckpoint, fallbackCwd?: string): FlowRoomSnapshot {
  let snap: Partial<FlowRoomSnapshot> = {};
  try {
    const parsed: unknown = JSON.parse(cp.snapshotJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) snap = parsed as Partial<FlowRoomSnapshot>;
  } catch {}
  const resolvedCwd = cp.cwd ?? snap.cwd ?? fallbackCwd;
  const steers = Array.isArray(cp.userSteers)
    ? cp.userSteers.map((u) => ({ ...u }))
    : (Array.isArray(snap.userSteers) ? snap.userSteers.map((u) => ({ ...u })) : []);
  return {
    flowId: cp.flowId, mandateId: cp.mandateId, goal: cp.goal, ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
    roleChain: [...cp.roleChain], status: cp.status as FlowRoomStatus,
    currentIndex: cp.currentIndex, repairRound: cp.repairRound,
    ...(typeof snap.reason === "string" && snap.reason ? { reason: snap.reason } : {}),
    startedAt: typeof snap.startedAt === "string" ? snap.startedAt : null,
    endedAt: typeof snap.endedAt === "string" ? snap.endedAt : null,
    activeStageId: cp.status === "running" && typeof snap.activeStageId === "string" ? snap.activeStageId : null,
    entries: Array.isArray(snap.entries) ? snap.entries.map((e) => ({ ...e })) : [],
    stages: Array.isArray(snap.stages)
      ? snap.stages.map((s) => ({ ...s, calls: (s.calls ?? []).map((c) => ({ ...c, touchedPaths: [...(c.touchedPaths ?? [])] })), notes: [...(s.notes ?? [])] }))
      : [],
    userSteers: steers,
    ...(snap.graphSnapshot ? { graphSnapshot: snap.graphSnapshot } : {}),
    ...(snap.roleSnapshots ? { roleSnapshots: snap.roleSnapshots } : {}),
    ...(typeof snap.verifiedSourceFlowId === "string" && snap.verifiedSourceFlowId ? { verifiedSourceFlowId: snap.verifiedSourceFlowId } : {}),
    ...(Array.isArray(snap.inheritedVerificationChecks) && snap.inheritedVerificationChecks.length > 0
      ? { inheritedVerificationChecks: snap.inheritedVerificationChecks.map((c) => ({ ...c })) }
      : {}),
    ...(() => {
      const rIds = extractReusedHandoffIdsFromMachineJson(cp.machineStateJson);
      return rIds.length > 0 ? { reusedHandoffIds: rIds } : (Array.isArray(snap.reusedHandoffIds) && snap.reusedHandoffIds.length > 0 ? { reusedHandoffIds: [...snap.reusedHandoffIds] } : {});
    })(),
    ...(cp.status === "running" && cp.ownerPid && cp.ownerPid !== process.pid ? { remoteOwnerPid: cp.ownerPid } : {}),
    blockedOrigin: cp.machineStateJson ? blockedOrigin(cp.status, cp.machineStateJson) : cp.blockedOrigin,
    viewRevision: cp.stateVersion, checkpointVersion: cp.stateVersion, ...(cp.updatedAt ? { updatedAt: cp.updatedAt } : {}),
  };
}

export function computeMaxIdSeq(entries: readonly RoomEntry[], stages: readonly FlowStageTrace[]): number {
  let max = 0;
  for (const e of entries) for (const m of e.id.matchAll(/(\d+)/g)) max = Math.max(max, Number(m[1]));
  for (const s of stages) for (const m of s.stageId.matchAll(/(\d+)/g)) max = Math.max(max, Number(m[1]));
  return max;
}

export const formatWorkerSteerPayload = (text: string, source?: "user" | "coordinator", evidenceRef?: string): string =>
  source === "coordinator"
    ? `[Coordinator quality feedback — NOT user approval; do NOT treat as user aesthetic sign-off${evidenceRef ? `; evidence=${evidenceRef}` : ""}]: ${text}`
    : text;

export function syncSteerRecord(userSteers: FlowUserSteer[], insertEntry: (entry: RoomEntry) => void, entries: RoomEntry[], nextSeq: () => number, s: FlowUserSteer, deliveredLive: boolean, stageId?: string | null): boolean {
  const isCoord = s.source === "coordinator";
  const idx = s.steerId ? userSteers.findIndex((u) => u.steerId === s.steerId) : -1;
  if (idx >= 0) {
    userSteers[idx] = { ...userSteers[idx]!, ...s };
    if (deliveredLive && s.steerId) { const bubble = entries.find((e) => e.id === `steer-${s.steerId}`); if (bubble) bubble.badge = isCoord ? "协调员目检" : "插话"; }
    return false;
  }
  userSteers.push({ ...s });
  const entryId = s.steerId ? `steer-${s.steerId}` : `${isCoord ? "coord" : "user"}-${nextSeq()}`;
  if (!entries.some((e) => e.id === entryId)) {
    insertEntry(isCoord
      ? { id: entryId, side: "left", speaker: "coordinator", ...(s.targetRole ? { target: s.targetRole } : {}), badge: "协调员目检", tone: "info", text: s.targetRole ? `[@${s.targetRole}] ${s.text}` : s.text, timestamp: s.createdAt, ...(stageId && deliveredLive ? { stageId } : {}) }
      : { id: entryId, side: "right", speaker: "你", ...(s.targetRole ? { target: s.targetRole } : {}), badge: deliveredLive ? "插话" : (s.targetRole ? `@${s.targetRole}` : "留言"), tone: "success", text: s.targetRole ? `[@${s.targetRole}] ${s.text}` : s.text, timestamp: s.createdAt, ...(stageId && deliveredLive ? { stageId } : {}) });
  }
  return true;
}
export function findMatchingActiveControl(
  controlStack: ReadonlyArray<{ stageId: string; controls: ActiveStageControls }>,
  stages: readonly FlowStageTrace[],
  targetRole?: string | null,
  preferredStageId?: string | null,
): { control: { stageId: string; controls: ActiveStageControls }; stage?: FlowStageTrace } | null {
  if (controlStack.length === 0) return null;
  if (targetRole) {
    for (let i = controlStack.length - 1; i >= 0; i -= 1) {
      const c = controlStack[i]!;
      const st = stages.find((s) => s.stageId === c.stageId);
      if (st && (st.nodeId === targetRole || st.roleId === targetRole)) {
        return { control: c, stage: st };
      }
    }
    return null;
  }
  const hit = (preferredStageId ? controlStack.find((c) => c.stageId === preferredStageId) : undefined) ?? controlStack.at(-1)!;
  return { control: hit, stage: stages.find((s) => s.stageId === hit.stageId) };
}

export async function drainPendingFlowSteers(ctx: {
  store: EnhanceStore; flowId: string; stages: FlowStageTrace[]; controlStack: ReadonlyArray<{ stageId: string; controls: ActiveStageControls }>;
  activeStageId: string | null; syncSteer: (s: FlowUserSteer, deliveredLive: boolean, stageId?: string | null) => boolean;
  onChanged: (persisted: boolean) => void; info?: { roleId?: string; nodeId?: string; stageId?: string; phase?: "pre_stage" | "mid_stage" };
}): Promise<number> {
  const allDbSteers = ctx.store.listFlowSteers(ctx.flowId);
  let addedNew = false;
  for (const s of allDbSteers) if (ctx.syncSteer(s, false)) addedNew = true;
  const unconsumed = allDbSteers.filter((s) => !s.replyTo && !s.consumedAt && Boolean(s.steerId));
  if (unconsumed.length === 0) { if (addedNew) ctx.onChanged(false); return 0; }
  if (ctx.info?.phase === "pre_stage" && ctx.info.roleId && ctx.info.stageId) {
    const matching = unconsumed.filter((s) => !s.targetRole || s.targetRole === ctx.info!.roleId || (ctx.info!.nodeId && s.targetRole === ctx.info!.nodeId));
    if (matching.length === 0) { if (addedNew) ctx.onChanged(false); return 0; }
    const count = ctx.store.markFlowSteersConsumed(ctx.flowId, matching.map((s) => s.steerId!), ctx.info.stageId), ts = new Date().toISOString();
    for (const s of matching) ctx.syncSteer({ ...s, consumedAt: ts, consumedByStage: ctx.info.stageId }, false);
    if (count > 0 || addedNew) ctx.onChanged(true);
    return count;
  }
  if (ctx.controlStack.length === 0) { if (addedNew) ctx.onChanged(false); return 0; }
  let deliveredCount = 0;
  for (const s of unconsumed) {
    const matched = findMatchingActiveControl(ctx.controlStack, ctx.stages, s.targetRole, ctx.info?.stageId ?? ctx.activeStageId);
    if (!matched) continue;
    const targetStageId = matched.control.stageId;
    if (ctx.info?.stageId && !s.targetRole && targetStageId !== ctx.info.stageId) continue;
    if (!ctx.controlStack.some((c) => c.stageId === targetStageId)) continue;
    if (ctx.store.markFlowSteersConsumed(ctx.flowId, [s.steerId!], targetStageId) > 0) {
      await matched.control.controls.steer(formatWorkerSteerPayload(s.text, s.source, s.evidenceRef));
      if (matched.stage) matched.stage.notes.push(`${s.source === "coordinator" ? "协调员目检" : "你插话"}: ${s.text}`);
      ctx.syncSteer({ ...s, consumedAt: new Date().toISOString(), consumedByStage: targetStageId }, true, targetStageId);
      deliveredCount += 1;
    }
  }
  if (deliveredCount > 0 || addedNew) ctx.onChanged(true);
  return deliveredCount;
}
export function applyStageEndToRoom(input: {
  stageId: string; status: "ready" | "needs_input" | "rejected" | "blocked" | "violation" | "host_error" | "missing_handoff" | "aborted";
  outcome: StageTurnSummaryLike | null; reason?: string; hostError?: string | null; stages: FlowStageTrace[]; entries: RoomEntry[]; roleChain: readonly string[];
}): string | null {
  const { stageId, status, outcome, reason, hostError, stages, entries, roleChain } = input;
  const st = stages.find((s) => s.stageId === stageId), effHostErr = hostError ?? outcome?.hostError ?? null;
  if (st) {
    st.status = status; st.endedAt = new Date().toISOString(); st.activeTool = null; if (effHostErr) st.hostError = effHostErr;
    const raw = outcome?.assistantText ?? ""; st.assistantText = raw.length > MAX_ASSISTANT_TEXT_CHARS ? `${raw.slice(0, MAX_ASSISTANT_TEXT_CHARS)}…` : raw;
    st.envelope = outcome?.envelope ?? null;
    const tPath = outcome?.transcriptPath ?? outcome?.envelope?.transcriptPath;
    if (tPath) st.transcriptPath = tPath;
    for (const c of outcome?.observedCalls ?? []) if (!st.calls.some((p) => p.toolCallId === c.toolCallId)) st.calls.push(c);
  }
  const en = entries.find((e) => e.id === `stage-${stageId}`);
  if (en) {
    if (status === "ready") { en.badge = "✓ ready"; en.tone = "success"; en.text = outcome?.envelope?.summary ?? (outcome?.assistantText || "阶段完成"); }
    else if (status === "needs_input") {
      const isCoord = outcome?.envelope?.escalationTarget === "coordinator";
      en.badge = isCoord ? "? 待总秘书确认" : "? 待你确认";
      en.tone = isCoord ? "info" : "warning";
      en.target = isCoord ? "coordinator" : "user";
      const qs = outcome?.envelope?.questionsForUser;
      en.text = qs?.length ? `${outcome?.envelope?.summary ?? ""}\n• ${qs.join("\n• ")}`.trim() : (outcome?.envelope?.summary ?? reason ?? "需补充信息后继续");
    }
    else if (status === "rejected") { en.badge = "✕ rejected"; en.tone = "warning"; en.target = outcome?.envelope?.toTarget && outcome.envelope.toTarget !== en.speaker ? outcome.envelope.toTarget : (roleChain[0] && roleChain[0] !== en.speaker ? roleChain[0] : "user"); en.text = outcome?.envelope?.feedbackForUpstream ?? outcome?.envelope?.summary ?? reason ?? "验收未通过"; }
    else if (status === "blocked") { en.badge = "! blocked"; en.tone = "warning"; en.target = "user"; en.text = outcome?.envelope?.summary ?? reason ?? "阶段受阻，需你确认"; }
    else { en.badge = status === "aborted" ? "⏹ aborted" : status === "host_error" ? "! 服务异常" : status === "missing_handoff" ? "! 未交接" : "✕ violation"; en.tone = "error"; en.target = "user"; en.text = reason ?? outcome?.envelope?.summary ?? "执行中止"; }
  }
  return [...stages].reverse().find((s) => s.status === "running")?.stageId ?? null;
}
export function recoverInterruptedMachineJson(rawJson: string | null, ts: string): { machineStateJson: string; graphSnapshot: FlowGraphSnapshot } | null {
  if (!rawJson) return null;
  try { const parsed = JSON.parse(rawJson) as FlowMachineState; if (parsed.status !== "running") return null; const rec = markMachineStateInterrupted(parsed, ts); return { machineStateJson: JSON.stringify(rec), graphSnapshot: buildFlowGraphSnapshot(rec) }; } catch { return null; }
}
export function markInterruptedStagesAndEntries(stages: FlowStageTrace[], entries: RoomEntry[], endedAt: string): void {
  for (const st of stages) if (st.status === "running") { st.status = "aborted"; st.endedAt = endedAt; st.activeTool = null; }
  for (const en of entries) if (en.badge?.startsWith("●")) { en.badge = "⏸ 中断"; en.tone = "warning"; en.text = "进程中断，可在总秘书 (/coord) 中从本阶段断点续跑"; }
}

export function cloneFlowRoomSnapshot(src: FlowRoomSnapshot): FlowRoomSnapshot {
  return {
    ...src, roleChain: [...src.roleChain], entries: src.entries.map((e) => ({ ...e })),
    stages: src.stages.map((s) => ({ ...s, calls: s.calls.map((c) => ({ ...c, touchedPaths: [...c.touchedPaths] })), notes: [...s.notes] })),
    ...(src.userSteers ? { userSteers: src.userSteers.map((u) => ({ ...u })) } : {}),
    ...(src.inheritedVerificationChecks ? { inheritedVerificationChecks: src.inheritedVerificationChecks.map((c) => ({ ...c })) } : {}),
    ...(src.reusedHandoffIds ? { reusedHandoffIds: [...src.reusedHandoffIds] } : {}),
  };
}

export function serializeFlowSnapshotJson(snap: FlowRoomSnapshot): string {
  return JSON.stringify({
    flowId: snap.flowId, mandateId: snap.mandateId, goal: snap.goal, ...(snap.cwd ? { cwd: snap.cwd } : {}),
    roleChain: snap.roleChain, status: snap.status, currentIndex: snap.currentIndex, repairRound: snap.repairRound,
    ...(snap.reason ? { reason: snap.reason } : {}), startedAt: snap.startedAt, endedAt: snap.endedAt,
    activeStageId: snap.activeStageId, entries: snap.entries, stages: snap.stages, userSteers: snap.userSteers,
    ...(snap.graphSnapshot ? { graphSnapshot: snap.graphSnapshot } : {}), ...(snap.roleSnapshots ? { roleSnapshots: snap.roleSnapshots } : {}),
    ...(snap.verifiedSourceFlowId ? { verifiedSourceFlowId: snap.verifiedSourceFlowId } : {}),
    ...(snap.inheritedVerificationChecks?.length ? { inheritedVerificationChecks: snap.inheritedVerificationChecks } : {}),
    ...(snap.reusedHandoffIds?.length ? { reusedHandoffIds: snap.reusedHandoffIds } : {}),
  });
}

export const mapFlowRunStatusToRoomStatus = (status: string): FlowRoomStatus =>
  status === "completed" ? "completed" : status === "waiting_input" ? "waiting_input" : status === "interrupted" ? "interrupted"
    : status === "cancelled" ? "cancelled" : status === "violation" ? "violation"
    : (status === "blocked" || status === "rejected_max_rounds" || status === "stagnated") ? "blocked" : "failed";

export function updateJsonGoalField(rawJson: string | null, nextGoal: string, nestedSpec = false): string | null {
  if (!rawJson) return null;
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return rawJson;
    if (nestedSpec) {
      const spec = parsed.spec && typeof parsed.spec === "object" ? (parsed.spec as Record<string, unknown>) : null;
      return spec ? JSON.stringify({ ...parsed, spec: { ...spec, goal: nextGoal } }) : rawJson;
    }
    return JSON.stringify({ ...parsed, goal: nextGoal });
  } catch { return rawJson; }
}

export interface ConfirmedResume {
  expectedVersion: number;
  steer?: Parameters<EnhanceStore["appendFlowSteer"]>[1];
  human?: {
    steerIds: string[]; question: string; targetNodeId?: string; consumedTurnKey?: string; strandedId?: string; roles: ReadonlyMap<string, RoleSpec>;
  };
  proxy?: {
    questionKey: string; mandateId: string; evidence: ProxyAnswerEvidence & { mandateRev: number };
    roles: ReadonlyMap<string, RoleSpec>; notice: { recipient: string; text: string };
  };
}

function commitAnsweredResume(
  store: EnhanceStore, flowId: string, confirmed: ConfirmedResume, lease: { leaseToken: string; stateVersion: number },
) {
  const cp = store.getFlowCheckpoint(flowId);
  const { steer, proxy, human } = confirmed;
  const roles = proxy?.roles ?? human?.roles;
  if (!cp?.machineStateJson || !roles || (proxy && (cp.status !== "waiting_input" || steer?.source !== "coordinator"))) {
    throw new Error("缺少待答检查点或回复依据。");
  }
  const now = new Date().toISOString();
  const machine = migrateLegacySubStateMachine(JSON.parse(cp.machineStateJson) as FlowMachineState, roles);
  const pending = human && cp.userSteers?.filter(s => s.source === "user" && s.replyTo?.question === human.question
    && (!s.consumedAt || (s.steerId === human.strandedId && s.consumedByStage === "human-resume")));
  const answer = pending?.at(-1);
  if (human && (!answer || answer.steerId !== human.steerIds.at(-1) || pending!.some(s => !s.steerId || !human.steerIds.includes(s.steerId)))) {
    throw new Error("待处理的真人回复已更新，请重新读取。");
  }
  if (human?.strandedId) {
    const audited = store.listFlowBoardEvents(flowId, { target: human.targetNodeId }).some(e =>
      e.kind === "user_steer" && e.speaker === "user" && e.createdAt >= answer!.createdAt && e.metadata?.decision);
    const sameQuestion = cp.userSteers?.filter(s => s.replyTo?.question === human.question && s.consumedByStage === "human-resume");
    if (cp.status !== "interrupted" || machine.status !== "waiting_input" || sameQuestion?.length !== 1 || audited) throw new Error("旧回复的消费与审计记录不一致，请重新确认。");
  }
  const { state, commands } = transitionFlow(machine, {
    type: "FLOW_RESUME", replyText: answer?.text ?? steer?.text, targetNodeId: human?.targetNodeId ?? steer?.targetRole ?? undefined,
    deferDispatch: true, proxyAnswer: proxy?.evidence,
  }, now);
  const audits = commands.filter(cmd => cmd.type === "APPEND_BOARD");
  if (state.status !== "running" || !audits.length) throw new Error(state.reason ?? "当前节点无法接受回复。");
  for (const [i, cmd] of audits.entries()) {
    const entry = proxy && i === 0 ? { ...cmd.entry, metadata: { ...cmd.entry.metadata, proxyNotice: proxy.notice } } : cmd.entry;
    const saved = store.appendFlowBoardEvent(flowId, entry);
    if (!saved.seq) throw new Error("回复审计记录缺少序号。");
    state.boardSeq = Math.max(state.boardSeq, saved.seq);
  }
  if (human) {
    const ids = pending!.filter(s => !s.consumedAt).map(s => s.steerId!);
    if (store.markFlowSteersConsumed(flowId, ids, "human-resume") !== ids.length) throw new Error("真人回复已被消费。");
    if (human.consumedTurnKey) store.commitWaitingResumeReply(flowId, { consumedTurnKey: human.consumedTurnKey });
  } else {
    const receipt = store.commitWaitingResumeReply(flowId, { steer }).steer;
    if (!receipt?.steerId || store.markFlowSteersConsumed(flowId, [receipt.steerId], "coordinator-resume") !== 1) {
      throw new Error("代答未能与节点检查点一同登记。");
    }
  }
  const snap = snapshotFromCheckpoint(cp);
  const saved = store.saveFlowCheckpoint({
    ...cp, status: "running", machineStateJson: JSON.stringify(state), graphSpecJson: JSON.stringify(state.spec), updatedAt: now,
    snapshotJson: serializeFlowSnapshotJson({ ...snap, status: "running", reason: undefined, endedAt: null, graphSnapshot: buildFlowGraphSnapshot(state) }),
  }, { expectedLeaseToken: lease.leaseToken, expectedStateVersion: lease.stateVersion });
  if (!saved?.stateVersion) throw new Error("未能保存回复检查点。");
  return { ...lease, stateVersion: saved.stateVersion };
}

export function acquireFlowRoomLease(
  store: EnhanceStore | undefined, flowId: string, leaseMode: FlowLeaseMode, selfStartToken: string | null, confirmed?: ConfirmedResume,
): { leaseToken: string | null; stateVersion: number } {
  if (!store || store.isClosed()) {
    if (confirmed) throw new Error("任务存储不可用，未提交回复。");
    return { leaseToken: null, stateVersion: 0 };
  }
  const acquire = () => leaseMode === "write_main"
    ? store.acquireProjectFlowLease(flowId, process.pid, selfStartToken)
    : store.acquireScopedFlowLease(flowId, leaseMode, process.pid, selfStartToken);
  if (!confirmed) return acquire();
  // A busy/failed claim rolls the new reply back. Once claimed, the same question can replay it if the decision transaction is interrupted.
  if (confirmed.human) {
    const lease = store.commitAtFlowVersion(flowId, confirmed.expectedVersion, () => {
      const claim = acquire();
      if (confirmed.steer) store.commitWaitingResumeReply(flowId, { steer: confirmed.steer });
      return claim;
    });
    try { return store.commitAtFlowVersion(flowId, lease.stateVersion, () => commitAnsweredResume(store, flowId, confirmed, lease)); }
    catch (error) { store.releaseFlowOwnership(flowId, process.pid, lease.leaseToken); throw error; }
  }
  return store.commitAtFlowVersion(flowId, confirmed.expectedVersion, () => {
    if (confirmed.proxy) {
      const { questionKey, mandateId, evidence } = confirmed.proxy;
      const current = store.getFlowCheckpoint(flowId);
      if (current?.waitingQuestionKey !== questionKey || current.mandateId !== mandateId || store.getMandate(mandateId)?.rev !== evidence.mandateRev) {
        throw new Error("当前问题或目标修订已更新，未提交代答。");
      }
    }
    if (confirmed.proxy) return commitAnsweredResume(store, flowId, confirmed, acquire());
    if (confirmed.steer?.source === "coordinator") throw new Error("缺少可绑定的代答检查点。");
    if (confirmed.steer) store.commitWaitingResumeReply(flowId, { steer: confirmed.steer });
    return acquire();
  });
}

export function persistMachineProgress(state: FlowMachineState, input: {
  onStateChange?: (machine: FlowMachineState, options?: { strictPersist?: boolean }) => number | void;
  observer?: FlowObserver;
}, strictPersist = false): void {
  if (input.onStateChange) {
    // Final delivery persists completed only after it has verified the actual landing.
    const checkpoint = state.status === "completed" ? { ...state, status: "running" as const, endedAt: null } : state;
    input.onStateChange(checkpoint, { strictPersist });
  } else if (input.observer?.onProgress) {
    const remaining = state.nodeOrder.findIndex(id => !["succeeded", "skipped"].includes(state.nodes[id]!.status));
    input.observer.onProgress({
      currentIndex: remaining >= 0 ? remaining : state.nodeOrder.length, repairRound: state.repairRound,
      lastHandoffId: state.lastHandoffId, lastRejectionSig: state.lastRejectionSig, nextStageSeq: state.nextStageSeq,
    });
  }
}

export function buildPersistedFlowCheckpoint(
  snap: FlowRoomSnapshot,
  meta: {
    lastHandoffId: string | null; maxRepairRounds: number; ownerPid: number | null; ownerStartToken: string | null;
    leaseToken: string | null; stateVersion: number; nextStageSeq: number; lastRejectionSig: string | null;
    graphSpecJson: string | null; machineStateJson: string | null; leaseMode: FlowLeaseMode; originSessionId?: string | null; updatedAt: string;
  },
): PersistedFlowCheckpoint {
  const hasPendingVerification = snapshotPendingItems(snap).length > 0;
  return {
    flowId: snap.flowId!, mandateId: snap.mandateId!, goal: snap.goal, ...(snap.cwd ? { cwd: snap.cwd } : {}),
    roleChain: snap.roleChain, status: snap.status, currentIndex: snap.currentIndex ?? 0, repairRound: snap.repairRound ?? 0,
    lastHandoffId: meta.lastHandoffId, maxRepairRounds: meta.maxRepairRounds, snapshotJson: serializeFlowSnapshotJson(snap),
    ownerPid: meta.ownerPid, ownerStartToken: meta.ownerStartToken, leaseToken: meta.leaseToken, stateVersion: meta.stateVersion,
    nextStageSeq: meta.nextStageSeq, lastRejectionSig: meta.lastRejectionSig, userSteers: snap.userSteers,
    ...(meta.graphSpecJson ? { graphSpecJson: meta.graphSpecJson } : {}),
    ...(meta.machineStateJson ? { machineStateJson: meta.machineStateJson } : {}),
    leaseMode: meta.leaseMode, hasPendingVerification,
    ...(snap.verifiedSourceFlowId ? { verifiedSourceFlowId: snap.verifiedSourceFlowId } : {}),
    ...(meta.originSessionId ? { originSessionId: meta.originSessionId } : {}),
    updatedAt: meta.updatedAt,
  };
}
