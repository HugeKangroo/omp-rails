import { getRoleProtectedGlobs } from "../core/authority.ts";
import { recordDiagnostic } from "../core/diagnostics.ts";
import { formatExternalSource } from "../core/external-sources.ts";
import { hasHardExitContract } from "../core/scope.ts";
import { sanitizeConditioningText } from "../roles/conditioning.ts";
import { turnFailedOrAborted } from "./turn-inspection.ts";
export { inspectForegroundTurnEnd, turnFailedOrAborted, type ForegroundTurnInspection } from "./turn-inspection.ts";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { hashFileExactSync, type SnapshotEntry } from "../core/fs.ts";
import type { StageLoopGuard } from "../core/loop-guard.ts";
import type { TurnTracker } from "../core/policy.ts";
import { modelSettingsReader } from "./host-adapter.ts";
import { assessWarmModelSwitch, extractModelMeta, type WarmModelMeta } from "./flow-payload.ts";
import { modelSupportsVision, resolveModelSpec } from "../core/settings.ts";
import type { AuthorizationPause } from "../core/graph-types.ts";
import type {
  ArtifactRecord, ConsultationLocalChecklist, ConsultationRecord, ConsultationSampleProvenance,
  HandoffEnvelope, InspectedArtifactRef, ObservedToolCall, RoleSpec, SupervisorActiveConsultation,
} from "../core/types.ts";
import { IMAGE_ARTIFACT_EXT_RE, verifySampleMatchesVideo, VIDEO_ARTIFACT_EXT_RE, VISUAL_ARTIFACT_EXT_RE } from "../flow/media-check.ts";
import type { ExecuteRoleStepResult, FlowObserver, RoleSessionPoolLike, RoleStepContext } from "../flow/orchestrator.ts";

export interface ActiveConsultationState {
  targetRole: string; startedMs: number; lastProgressMs: number; childCalls: number;
  childEvents: number; lastChildActivity?: string; abortController: AbortController;
}
export interface ActiveTurnBindings {
  stepCtx: RoleStepContext; childTracker: TurnTracker; baselineSnap: ReadonlyMap<string, SnapshotEntry> | null;
  baselineConfigSnap: ReadonlyMap<string, SnapshotEntry> | null; stageId: string; turnStartMessageIndex: number;
  stageStartedJobIds: Set<string>; submittedEnvelope: HandoffEnvelope | null; boundaryViolations: string[];
  touchActivity: () => void; triggerAbort?: (isStall?: boolean) => Promise<void>;
  activeConsultation: ActiveConsultationState | null; consultations: ConsultationRecord[];
  visionCapable: boolean | null; modelLabel?: string; modelMeta?: WarmModelMeta; localChecklist?: { acceptance: string[]; constraints: string[] } | null;
  compactedAnchorActive?: boolean;
  consecutiveHandoffErrors?: number; escalatedToBrain?: boolean; escalationInFlight?: boolean; stageTempDir?: string; allowedExternalPaths?: string[];
  consecutivePolicyDenials?: number; loopGuard?: StageLoopGuard;
  fatalViolationAbort?: boolean;
  authorizationRequest?: AuthorizationPause | null;
  policyBlocked?: { category: "permission" | "capability"; toolName: string; reason: string; denials: number } | null;
}
export interface WarmSessionSyncState {
  mandateRev: number; goal: string; constraintsKey: string; acceptanceKey: string;
  contractsKey?: string; stageDraftKey: string; protectedKey: string; epistemicSigs: Map<string, string>; externalSourceKeys: Set<string>;
}
export interface WarmSessionHandle {
  key: string; flowId: string; nodeId: string; roleId: string; cwd: string; session: any;
  modelLabel: string; modelMeta?: WarmModelMeta; visionCapable: boolean | null; turnRef: { current: ActiveTurnBindings }; disposed: boolean;
  syncedState?: WarmSessionSyncState; escalatedToBrain?: boolean; lastUsedMs?: number;
}

export function isSupervisorSteerSubscribeEvent(ev: any): boolean {
  if (!ev || typeof ev !== "object") return false;
  if (ev.type === "supervisor_steer" || ev.source === "supervisor") return true;
  const msg = ev.message ?? ev;
  const text = typeof msg?.content === "string" ? msg.content : (typeof msg?.text === "string" ? msg.text : "");
  return text.startsWith("[Supervisor]:");
}

export function captureConsultationSourceArtifacts(cwd: string, artifacts: readonly ArtifactRecord[]): InspectedArtifactRef[] {
  const byKey = new Map<string, InspectedArtifactRef>();
  for (const a of artifacts) {
    if (a.role === "inspected" || !VISUAL_ARTIFACT_EXT_RE.test(a.path)) continue;
    const h = hashFileExactSync(path.resolve(cwd, a.path));
    if (h) byKey.set(`${a.path}\0${h.sha256}`, { path: a.path, sha256: h.sha256 });
  }
  return [...byKey.values()].sort((a, b) => a.path.localeCompare(b.path));
}

export function formatActiveConsultationPulse(c: ActiveConsultationState | null, now = Date.now()): SupervisorActiveConsultation | null {
  if (!c) return null;
  return {
    targetRole: c.targetRole, elapsedSec: Math.max(0, Math.round((now - c.startedMs) / 100) / 10),
    childIdleSec: Math.max(0, Math.round((now - c.lastProgressMs) / 100) / 10), childCalls: c.childCalls,
    ...(c.childEvents > 0 ? { childEvents: c.childEvents } : {}), ...(c.lastChildActivity ? { lastChildActivity: c.lastChildActivity } : {}),
  };
}
const READ_SELECTOR_TAIL_RE = /(?::\d+(?:\.\d+)?s?(?:-\d+(?:\.\d+)?s?)?(?::raw)?|:raw)$/i, MAX_SAMPLE_COPY_BYTES = 24 * 1024 * 1024;
function captureConsultationReadCall(cwd: string, call: ObservedToolCall, inspected: Set<string>, files: Map<string, InspectedArtifactRef>): void {
  if (call.isError || call.toolName !== "read") return;
  const resolvedRoot = path.resolve(cwd);
  for (const raw of call.touchedPaths ?? []) {
    if (!raw) continue;
    inspected.add(raw);
    const clean = raw.replace(READ_SELECTOR_TAIL_RE, "");
    if (!clean) continue;
    const abs = path.isAbsolute(clean) ? clean : path.resolve(resolvedRoot, clean), h = hashFileExactSync(abs);
    if (!h) continue;
    let storedPath: string | undefined;
    const relFromRoot = path.relative(resolvedRoot, abs);
    if ((relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) && VISUAL_ARTIFACT_EXT_RE.test(abs) && h.byteSize <= MAX_SAMPLE_COPY_BYTES) {
      try {
        const dir = path.join(resolvedRoot, ".omp-enhance", "consult-samples"), ext = path.extname(abs).toLowerCase() || ".bin", destAbs = path.join(dir, `${h.sha256}${ext}`);
        mkdirSync(dir, { recursive: true });
        if (!existsSync(destAbs)) copyFileSync(abs, destAbs);
        storedPath = `.omp-enhance/consult-samples/${h.sha256}${ext}`;
      } catch {}
    }
    files.set(`${clean}\0${h.sha256}`, { path: clean, sha256: h.sha256, ...(storedPath ? { storedPath } : {}) });
  }
}

export function buildConsultationRecord(input: {
  cwd: string; targetRole: string; delegated: ExecuteRoleStepResult;
  inspectedPaths: readonly string[]; inspectedFiles: readonly InspectedArtifactRef[]; sourceArtifacts: readonly InspectedArtifactRef[];
}): ConsultationRecord {
  const { cwd, targetRole, delegated, sourceArtifacts } = input, inspectedFiles = [...input.inspectedFiles];
  const inspectedPaths = [...new Set([...input.inspectedPaths, ...(delegated.ok ? delegated.envelope.artifacts.map((a) => a.path) : [])])].sort();
  const sampleProvenance: ConsultationSampleProvenance[] = [];
  for (const src of sourceArtifacts) {
    if (inspectedFiles.some((f) => f.sha256 === src.sha256)) {
      sampleProvenance.push({ samplePath: src.path, sampleSha256: src.sha256, sourcePath: src.path, sourceSha256: src.sha256, method: "direct_read" });
      continue;
    }
    const vidAbs = path.resolve(cwd, src.path);
    if (!VIDEO_ARTIFACT_EXT_RE.test(src.path) || !existsSync(vidAbs)) continue;
    for (const f of inspectedFiles) {
      if (!IMAGE_ARTIFACT_EXT_RE.test(f.path)) continue;
      const sampleAbs = f.storedPath ? path.resolve(cwd, f.storedPath) : (path.isAbsolute(f.path) ? f.path : path.resolve(cwd, f.path));
      if (!existsSync(sampleAbs)) continue;
      const px = verifySampleMatchesVideo(vidAbs, src.sha256, sampleAbs);
      if (px.decodable && px.matched) sampleProvenance.push({ samplePath: f.path, sampleSha256: f.sha256, sourcePath: src.path, sourceSha256: src.sha256, method: "pixel_match", ...(px.mae !== undefined ? { mae: px.mae } : {}) });
    }
  }
  const observations = delegated.ok ? [delegated.envelope.summary, ...delegated.envelope.verifiedFacts.map((v) => `${v.claim} [${v.evidenceRef}]`)].map((s) => s.trim()).filter(Boolean).slice(0, 12) : [];
  const uncoveredItems = delegated.ok ? [...new Set([...delegated.envelope.openRisks, ...(delegated.envelope.verificationScope?.unchecked ?? []), ...(delegated.envelope.verificationScope?.environmentGaps ?? [])].map((s) => s.trim()).filter(Boolean))] : [];
  const verificationChecks = delegated.ok ? delegated.envelope.verificationScope?.checks : undefined;
  const localChecklist: ConsultationLocalChecklist | undefined = delegated.ok && delegated.localChecklist && (delegated.localChecklist.acceptance.length > 0 || delegated.localChecklist.constraints.length > 0) ? delegated.localChecklist : undefined;
  return {
    targetRole, ...(delegated.ok ? { handoffId: delegated.envelope.id } : {}), verdict: delegated.ok ? delegated.envelope.verdict : delegated.status, inspectedPaths,
    ...(inspectedFiles.length > 0 ? { inspectedFiles } : {}), ...(sourceArtifacts.length > 0 ? { sourceArtifacts: [...sourceArtifacts] } : {}),
    ...(sampleProvenance.length > 0 ? { sampleProvenance } : {}), ...(localChecklist ? { localChecklist } : {}),
    ...(observations.length > 0 ? { observations } : {}), ...(uncoveredItems.length > 0 ? { uncoveredItems } : {}),
    ...(verificationChecks?.length ? { verificationChecks } : {}), returnedAt: new Date().toISOString(),
  };
}

export function formatConsultationResultPayload(input: {
  envelope: HandoffEnvelope; delegated: ExecuteRoleStepResult; consultation: ConsultationRecord; targetRole: RoleSpec;
}): Record<string, unknown> {
  const { envelope, delegated, consultation, targetRole } = input, ex = targetRole.exit;
  const exitGatesBypassed = hasHardExitContract(ex);
  const workflowGatesBypassed = Boolean(targetRole.workflow) || exitGatesBypassed;
  const advisoryNotice = workflowGatesBypassed
    ? `Advisory consultation only: single-turn delegateNow to "${targetRole.id}" bypassed its multi-phase workflow and deterministic gates. Do NOT treat this as formal workflow delivery; re-call enhance_handoff(toTarget="${targetRole.id}", delegateNow=true, delegationMode="work_package", ...) or enhance_flow_start(roles=["${targetRole.id}"]) for gated delivery.`
    : "Advisory single-turn consultation only.";
  return {
    handoff: envelope, delegated: { ...delegated, consultationOnly: true, workflowGatesBypassed, ...(exitGatesBypassed ? { exitGatesBypassed: true } : {}) },
    consultation, consultationOnly: true, deliveryScope: "advisory_consultation", workflowGatesBypassed, ...(exitGatesBypassed ? { exitGatesBypassed: true } : {}), advisoryNotice,
  };
}

function buildWarmStateSnapshot(stepCtx: RoleStepContext): WarmSessionSyncState {
  const m = stepCtx.mandate;
  const draft = m.stageDraft && m.stageDraft.baseRev === m.rev ? JSON.stringify([m.stageDraft.acceptance, m.stageDraft.constraints ?? []]) : "";
  const epistemicSigs = new Map<string, string>();
  for (const it of stepCtx.epistemicItems) {
    epistemicSigs.set(it.id, `${it.status}|${it.statement}|${it.evidenceRef ?? ""}|${it.verificationPlan ?? ""}`);
  }
  const externalSourceKeys = new Set<string>();
  const upstreams = stepCtx.upstreamHandoffs?.length ? stepCtx.upstreamHandoffs : (stepCtx.upstreamHandoff ? [stepCtx.upstreamHandoff] : []);
  for (const h of upstreams) for (const s of h.externalSources ?? []) externalSourceKeys.add(formatExternalSource(s));
  return {
    mandateRev: m.rev, goal: m.goal, constraintsKey: JSON.stringify(m.constraints), acceptanceKey: JSON.stringify(m.acceptance),
    contractsKey: JSON.stringify({
      checkAssertions: stepCtx.role.exit.checkAssertions, expectedCoverage: stepCtx.role.exit.expectedCoverage, evidenceContracts: stepCtx.role.exit.evidenceContracts,
    }),
    stageDraftKey: draft, protectedKey: JSON.stringify(getRoleProtectedGlobs(stepCtx.role)), epistemicSigs, externalSourceKeys,
  };
}

export function recordWarmConditioningBaseline(handle: WarmSessionHandle, stepCtx: RoleStepContext): void {
  handle.syncedState = buildWarmStateSnapshot(stepCtx);
}

export function syncWarmConditioningDelta(handle: WarmSessionHandle, stepCtx: RoleStepContext): string | null {
  const next = buildWarmStateSnapshot(stepCtx), prev = handle.syncedState;
  handle.syncedState = next;
  if (!prev) return null;
  const lines: string[] = [];
  const m = stepCtx.mandate;
  if (prev.mandateRev !== next.mandateRev || prev.goal !== next.goal || prev.constraintsKey !== next.constraintsKey || prev.acceptanceKey !== next.acceptanceKey) {
    lines.push(`Mandate updated (rev ${m.rev}): Goal: ${m.goal}`);
    if (m.constraints.length) lines.push(`Constraints: ${m.constraints.join("; ")}`);
    if (m.acceptance.length) lines.push(`Acceptance: ${m.acceptance.join("; ")}`);
  }
  if (prev.stageDraftKey !== next.stageDraftKey && m.stageDraft && m.stageDraft.baseRev === m.rev) {
    if (m.stageDraft.acceptance.length) lines.push(`Stage Acceptance Draft: ${m.stageDraft.acceptance.join("; ")}`);
    if (m.stageDraft.constraints?.length) lines.push(`Stage Constraints Draft: ${m.stageDraft.constraints.join("; ")}`);
  }
  if (prev.contractsKey !== next.contractsKey) lines.push(`Current stage verification contracts: ${sanitizeConditioningText(next.contractsKey ?? "{}")}`);
  const nextProtected = getRoleProtectedGlobs(stepCtx.role);
  if (prev.protectedKey !== next.protectedKey && nextProtected.length) {
    lines.push(`Protected paths: ${nextProtected.join(", ")}`);
  }
  const changedEpistemic = stepCtx.epistemicItems.filter((it) => prev.epistemicSigs.get(it.id) !== next.epistemicSigs.get(it.id));
  if (changedEpistemic.length > 0) {
    lines.push("Epistemic ledger updates:");
    for (const it of changedEpistemic) {
      lines.push(`- [${it.id}] (${it.kind}, ${it.status}) ${it.statement}${it.evidenceRef ? ` [evidence: ${it.evidenceRef}]` : ""}${it.verificationPlan ? ` [plan: ${it.verificationPlan}]` : ""}`);
    }
  }
  const upstreams = stepCtx.upstreamHandoffs?.length ? stepCtx.upstreamHandoffs : (stepCtx.upstreamHandoff ? [stepCtx.upstreamHandoff] : []);
  const newSources = upstreams.flatMap((h) => h.externalSources ?? []).filter((s) => !prev.externalSourceKeys.has(formatExternalSource(s)));
  if (newSources.length > 0) {
    lines.push("New upstream external sources:", ...newSources.map(s => `- ${sanitizeConditioningText(formatExternalSource(s))}`));
  }
  return lines.length > 0 ? ["[Conditioning Sync · Authoritative Delta]", ...lines].join("\n") : null;
}

export function createForegroundConsultationObserver(cwd: string): {
  observer: FlowObserver; getInspectedPaths: () => string[]; getInspectedFiles: () => InspectedArtifactRef[];
} {
  const inspected = new Set<string>(), files = new Map<string, InspectedArtifactRef>();
  return {
    observer: { onToolEnd: (_sid, call) => captureConsultationReadCall(cwd, call, inspected, files) },
    getInspectedPaths: () => [...inspected].sort(),
    getInspectedFiles: () => [...files.values()].sort((a, b) => a.path.localeCompare(b.path)),
  };
}

export function createConsultationBridge(cur: ActiveTurnBindings, targetRole: string, parentSignal?: AbortSignal): {
  observer: FlowObserver; signal: AbortSignal; getInspectedPaths: () => string[];
  getInspectedFiles: () => InspectedArtifactRef[]; finish: () => void;
} {
  const ctrl = new AbortController(), now = Date.now();
  const inspected = new Set<string>(), inspectedFiles = new Map<string, InspectedArtifactRef>();
  const state: ActiveConsultationState = {
    targetRole, startedMs: now, lastProgressMs: now, childCalls: 0, childEvents: 0, lastChildActivity: "starting", abortController: ctrl,
  };
  cur.activeConsultation = state;
  const onParentAbort = () => ctrl.abort();
  if (parentSignal) {
    if (parentSignal.aborted) ctrl.abort();
    else parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  const base = cur.stepCtx.observer, cwd = cur.stepCtx.cwd;
  const markProgress = (activity?: string, incCalls = false, incEvents = false): void => {
    state.lastProgressMs = Date.now();
    if (incCalls) state.childCalls += 1;
    if (incEvents) state.childEvents += 1;
    if (activity) state.lastChildActivity = activity;
    cur.touchActivity();
  };
  const observer: FlowObserver = {
    isCancelled: () => ctrl.signal.aborted || Boolean(base?.isCancelled?.()),
    allocateStageId: base?.allocateStageId,
    getUserSteers: base?.getUserSteers,
    drainPendingSteers: base?.drainPendingSteers,
    onProgress: base?.onProgress,
    onMandateSynced: base?.onMandateSynced,
    onStageMandateSynced: base?.onStageMandateSynced,
    onStageStart: (info) => { markProgress(`stage ${info.role.id} started`); base?.onStageStart?.({ ...info, mandateRev: undefined }); },
    onStageModelResolved: (sid, label) => { markProgress(`model ${label}`); base?.onStageModelResolved?.(sid, label); },
    onSessionActivity: (sid, summary) => { markProgress(summary || "streaming", false, true); base?.onSessionActivity?.(sid, summary); },
    onToolStart: (sid, summary) => {
      markProgress(summary);
      base?.onToolStart?.(sid, summary);
      base?.onToolStart?.(cur.stageId, `等待 ${targetRole}: ${summary}`);
    },
    onToolEnd: (sid, call) => {
      markProgress(call.summary ?? call.toolName, true);
      captureConsultationReadCall(cwd, call, inspected, inspectedFiles);
      base?.onToolEnd?.(sid, call);
    },
    onSupervisorNote: (sid, note) => { base?.onSupervisorNote?.(sid, note); },
    onStageEnd: (sid, info) => { markProgress(`stage ${info.status}`); base?.onStageEnd?.(sid, info); },
  };
  return {
    observer, signal: ctrl.signal,
    getInspectedPaths: () => [...inspected].sort(),
    getInspectedFiles: () => [...inspectedFiles.values()].sort((a, b) => a.path.localeCompare(b.path)),
    finish: () => {
      if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
      if (cur.activeConsultation === state) cur.activeConsultation = null;
      cur.touchActivity();
    },
  };
}

const poolKey = (flowId: string, nodeId: string): string => `${flowId}::${nodeId}`;

export const isRetryableHostError = (message: string | null | undefined): boolean =>
  Boolean(message && /\b(429|500|502|503|504|529|rate[_ -]?limit|timeout|timed out|overloaded|stream|ECONNRESET|ETIMEDOUT|fetch failed|network)\b/i.test(message));

export function formatResolvedModelLabel(model: unknown, fallback = "default"): string {
  if (!model || typeof model !== "object") return fallback;
  const m = model as { provider?: unknown; id?: unknown };
  return m.provider && m.id ? `${String(m.provider)}/${String(m.id)}` : fallback;
}

const DEFAULT_MAX_WARM_HANDLES = 6;
const DEFAULT_WARM_IDLE_TTL_MS = 10 * 60 * 1000;
const WARM_SWEEP_INTERVAL_MS = 60 * 1000;

function scrubWarmHandleBindings(handle: WarmSessionHandle): void {
  const cur = handle.turnRef?.current;
  if (!cur) return;
  cur.childTracker?.resetTurn?.();
  cur.baselineSnap = null;
  cur.baselineConfigSnap = null;
  cur.activeConsultation = null;
  cur.consultations = [];
  cur.triggerAbort = undefined;
  cur.submittedEnvelope = null;
  if (cur.stepCtx) {
    cur.stepCtx = {
      ...cur.stepCtx,
      beforeSnapshot: undefined,
      beforeConfigSnapshot: undefined,
      upstreamHandoff: null,
      upstreamHandoffs: undefined,
      delegateWorkPackage: undefined,
      delegateSubagentBatch: undefined,
      conditioningPrompt: "",
      taskPrompt: "",
    };
  }
}

export class FlowSessionPool implements RoleSessionPoolLike {
  private readonly handles = new Map<string, WarmSessionHandle>();
  private readonly checkedOut = new Set<string>();
  private readonly maxHandles: number;
  private readonly idleTtlMs: number;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly pi?: any,
    private readonly hostCtx?: any,
    opts?: { maxHandles?: number; idleTtlMs?: number },
  ) {
    this.maxHandles = Math.max(1, opts?.maxHandles ?? DEFAULT_MAX_WARM_HANDLES);
    this.idleTtlMs = Math.max(0, opts?.idleTtlMs ?? DEFAULT_WARM_IDLE_TTL_MS);
  }

  private ensureSweepTimer(): void {
    if (this.sweepTimer || this.idleTtlMs <= 0 || this.handles.size === 0) return;
    this.sweepTimer = setInterval(() => { this.evictExpired(); }, Math.min(WARM_SWEEP_INTERVAL_MS, Math.max(1_000, Math.floor(this.idleTtlMs / 2))));
    this.sweepTimer.unref?.();
  }

  private stopSweepTimerIfEmpty(): void {
    if (this.handles.size === 0 && this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  private disposeHandleAsync(handle: WarmSessionHandle): void {
    if (handle.disposed) return;
    handle.disposed = true;
    scrubWarmHandleBindings(handle);
    void Promise.resolve(handle.session?.dispose?.()).catch(() => {});
  }

  evictExpired(nowMs = Date.now()): number {
    if (this.idleTtlMs <= 0) return 0;
    let evicted = 0;
    for (const [k, h] of [...this.handles.entries()]) {
      if (this.checkedOut.has(k)) continue;
      if (h.lastUsedMs !== undefined && nowMs - h.lastUsedMs > this.idleTtlMs) {
        this.handles.delete(k);
        this.disposeHandleAsync(h);
        evicted += 1;
      }
    }
    this.stopSweepTimerIfEmpty();
    return evicted;
  }

  private evictExcess(): void {
    if (this.handles.size <= this.maxHandles) return;
    const idle = [...this.handles.entries()]
      .filter(([k]) => !this.checkedOut.has(k))
      .sort((a, b) => (a[1].lastUsedMs ?? 0) - (b[1].lastUsedMs ?? 0));
    while (this.handles.size > this.maxHandles && idle.length > 0) {
      const [k, h] = idle.shift()!;
      this.handles.delete(k);
      this.disposeHandleAsync(h);
    }
  }

  size(): number { return this.handles.size; }

  hasWarm(flowId: string, nodeId: string): boolean {
    this.evictExpired();
    const k = poolKey(flowId, nodeId), h = this.handles.get(k);
    return Boolean(h && !h.disposed && !this.checkedOut.has(k));
  }
  getWarm(flowId: string, nodeId: string, expectedCwd?: string): WarmSessionHandle | null {
    this.evictExpired();
    const h = this.handles.get(poolKey(flowId, nodeId));
    if (!h || h.disposed || (expectedCwd && path.resolve(h.cwd) !== path.resolve(expectedCwd))) return null;
    return h;
  }
  checkoutWarm(flowId: string, nodeId: string, expectedCwd?: string): WarmSessionHandle | null {
    const k = poolKey(flowId, nodeId);
    if (this.checkedOut.has(k)) return null;
    const h = this.getWarm(flowId, nodeId, expectedCwd);
    if (!h) return null;
    this.checkedOut.add(k);
    h.lastUsedMs = Date.now();
    return h;
  }
  releaseWarm(flowId: string, nodeId: string): void { this.checkedOut.delete(poolKey(flowId, nodeId)); }
  putWarm(handle: WarmSessionHandle): void {
    this.checkedOut.delete(handle.key);
    const existing = this.handles.get(handle.key);
    if (existing && existing !== handle) this.disposeHandleAsync(existing);
    scrubWarmHandleBindings(handle);
    handle.lastUsedMs = Date.now();
    this.handles.set(handle.key, handle);
    this.evictExpired();
    this.evictExcess();
    this.ensureSweepTimer();
  }
  async switchModelInPlace(flowId: string, nodeId: string, nextModelSpec: string): Promise<{ switched: boolean; modelLabel?: string; reason?: string }> {
    const handle = this.getWarm(flowId, nodeId);
    if (!handle) return { switched: false, reason: `No warm session found for node "${nodeId}".` };
    const resolved = Boolean(this.hostCtx?.modelRegistry || this.pi?.modelRegistry) ? resolveModelSpec(nextModelSpec, this.hostCtx, modelSettingsReader(this.pi, this.hostCtx)) : nextModelSpec;
    if (!resolved) return { switched: false, reason: `Could not resolve fallback model "${nextModelSpec}".` };
    const switchCheck = assessWarmModelSwitch(handle.session, handle.modelMeta ?? {}, resolved);
    if (!switchCheck.safe) {
      await this.disposeNode(flowId, nodeId);
      return { switched: false, reason: switchCheck.reason };
    }
    try { await handle.session.abort?.(); } catch {}
    if (typeof handle.session?.setModel !== "function") return { switched: false, reason: "Child session does not support in-place setModel()." };
    try {
      await handle.session.setModel(resolved);
      handle.modelLabel = typeof resolved === "string" ? resolved : formatResolvedModelLabel(resolved, nextModelSpec);
      handle.modelMeta = switchCheck.next;
      if (typeof resolved !== "string") handle.visionCapable = modelSupportsVision(resolved);
      handle.lastUsedMs = Date.now();
      return { switched: true, modelLabel: handle.modelLabel };
    } catch (err) { return { switched: false, reason: err instanceof Error ? err.message : String(err) }; }
  }
  async disposeNode(flowId: string, nodeId: string): Promise<void> {
    const key = poolKey(flowId, nodeId), h = this.handles.get(key);
    this.checkedOut.delete(key);
    if (!h) return;
    this.handles.delete(key);
    this.stopSweepTimerIfEmpty();
    if (h.disposed) return;
    h.disposed = true;
    scrubWarmHandleBindings(h);
    try { await h.session?.dispose?.(); } catch {}
  }
  async disposeFlow(flowId: string): Promise<void> {
    const prefix = `${flowId}::`, toDispose: WarmSessionHandle[] = [];
    for (const k of [...this.checkedOut]) if (k.startsWith(prefix)) this.checkedOut.delete(k);
    for (const [k, h] of this.handles) if (k.startsWith(prefix)) { this.handles.delete(k); toDispose.push(h); }
    this.stopSweepTimerIfEmpty();
    await Promise.allSettled(toDispose.map(async (h) => {
      if (!h.disposed) { h.disposed = true; scrubWarmHandleBindings(h); try { await h.session?.dispose?.(); } catch {} }
    }));
  }
  async disposeAll(): Promise<void> {
    const toDispose = [...this.handles.values()];
    this.handles.clear();
    this.checkedOut.clear();
    this.stopSweepTimerIfEmpty();
    await Promise.allSettled(
      toDispose.map(async (h) => {
        if (!h.disposed) {
          h.disposed = true;
          scrubWarmHandleBindings(h);
          try { await h.session?.dispose?.(); } catch {}
        }
      }),
    );
  }
}

export interface StallWatchdogHandle { touch(): void; wasStalled(): { idleSec: number } | null; stop(): void }

export function startStallWatchdog(input: { timeoutMs?: number; onStall: (idleSec: number) => void }): StallWatchdogHandle {
  const timeoutMs = input.timeoutMs ?? 0;
  let lastActivityMs = Date.now(), stalledInfo: { idleSec: number } | null = null, stopped = false;
  if (timeoutMs <= 0) return { touch: () => { lastActivityMs = Date.now(); }, wasStalled: () => null, stop: () => { stopped = true; } };
  const timer = setInterval(() => {
    if (stopped || stalledInfo) return;
    const elapsedMs = Date.now() - lastActivityMs;
    if (elapsedMs >= timeoutMs) { stalledInfo = { idleSec: Math.max(1, Math.round(elapsedMs / 1000)) }; stopped = true; clearInterval(timer); input.onStall(stalledInfo.idleSec); }
  }, Math.max(25, Math.min(2_000, Math.floor(timeoutMs / 4))));
  timer.unref?.();
  return { touch() { if (!stopped) lastActivityMs = Date.now(); }, wasStalled() { return stalledInfo; }, stop() { stopped = true; clearInterval(timer); } };
}

export function sanitizeHostError(raw: string): string {
  const redacted = raw.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]").replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-[REDACTED]")
    .replace(/\b(api[_-]?key|token|secret|password|authorization)\s*([=:])\s*([^\s"',;}\]]+)/gi, "$1$2[REDACTED]")
    .replace(/(https?:\/\/)([^/@\s:]+):([^/@\s]+)@/gi, "$1[REDACTED]:[REDACTED]@").replace(/\s+/g, " ").trim();
  return redacted.length > 600 ? `${redacted.slice(0, 599)}…` : redacted;
}

export function extractSessionHostError(session: any): string | null {
  const inspectMsg = (m: any): string | null => {
    if (!m || m.stopReason === "aborted") return null;
    const rawErr = (typeof m.errorMessage === "string" && m.errorMessage.trim()) ? m.errorMessage
      : (typeof m.error === "string" && m.error.trim()) ? m.error
      : (typeof m.error?.message === "string" && m.error.message.trim()) ? m.error.message
      : m.stopReason === "error" ? "Model turn terminated with stopReason=error" : null;
    return rawErr ? sanitizeHostError(rawErr) : null;
  };
  const fromLast = inspectMsg(session?.getLastAssistantMessage?.());
  if (fromLast) return fromLast;
  const msgs: any[] = Array.isArray(session?.messages) ? session.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m?.role === "assistant" || m?.stopReason || m?.errorMessage || m?.error) { const hit = inspectMsg(m); if (hit) return hit; }
  }
  return null;
}

export function isolateModelRegistry<T>(registry: T): T {
  if (!registry || typeof registry !== "object") return registry;
  return new Proxy(registry as object, {
    get(target, prop) {
      if (prop === "syncExtensionSources" || prop === "clearSourceRegistrations") return () => {};
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as T;
}

const childSettingOverride = (key: string): unknown =>
  key === "advisor.enabled" || key === "autolearn.enabled" ? false : key === "memory.backend" ? "off" : undefined;

export function createChildSettingsProxy(rawSettings: any): any {
  if (!rawSettings || typeof rawSettings !== "object") {
    return { advisor: { enabled: false }, memory: { backend: "off", enabled: false }, autolearn: { enabled: false }, get: childSettingOverride };
  }
  if (typeof rawSettings.overlay === "function") {
    try { return rawSettings.overlay({ "advisor.enabled": false, "memory.backend": "off", "autolearn.enabled": false }); }
    catch { try { return rawSettings.overlay({ "advisor.enabled": false, "memory.backend": "off" }); } catch {} }
  }
  const obj = (v: unknown) => (v && typeof v === "object" ? v : {});
  return new Proxy(rawSettings as object, {
    get(target: any, prop) {
      if (prop === "advisor") return { ...obj(target?.advisor), enabled: false };
      if (prop === "memory") return { ...obj(target?.memory), backend: "off", enabled: false };
      if (prop === "autolearn") return { ...obj(target?.autolearn), enabled: false };
      if (prop === "get") return (k: string) => childSettingOverride(k) ?? (typeof target?.get === "function" ? target.get(k) : undefined);
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function countActiveAsyncJobs(session: any, hostCtx?: any): number {
  for (const source of [session, hostCtx]) {
    if (!source) continue;
    const snap = source?.getAsyncJobSnapshot?.();
    if (Array.isArray(snap?.running)) return snap.running.length;
    if (typeof snap?.running === "number" && Number.isFinite(snap.running)) return Math.max(0, snap.running);
    if (typeof snap?.active === "number" && Number.isFinite(snap.active)) return Math.max(0, snap.active);
    const running = source?.asyncJobManager?.getRunningJobs?.();
    if (Array.isArray(running)) return running.length;
  }
  return 0;
}

export { extractSessionUsage } from "./session-usage.ts";

export const lastAssistantErroredOrAborted = (session: any): boolean => {
  const last = session?.getLastAssistantMessage?.();
  return Boolean(last && (last.stopReason === "error" || last.stopReason === "aborted" || last.errorMessage))
    || turnFailedOrAborted({ messages: session?.messages });
};

export async function rebindWarmSession(input: {
  warmHandle: WarmSessionHandle; allowedTools: readonly string[]; model: any; fallbackLabel: string;
  shouldHotSwitch: boolean; isBrainEscalation: boolean; cwd: string; disposeWarm: () => Promise<void>;
}): Promise<{ ok: true; modelLabel: string; visionCapable: boolean | null } | { ok: false }> {
  const { warmHandle, allowedTools, model, fallbackLabel, shouldHotSwitch, isBrainEscalation, cwd, disposeWarm } = input;
  const session = warmHandle.session;
  if (typeof session.setActiveTools === "function") {
    try { await session.setActiveTools([...allowedTools]); }
    catch (err) {
      recordDiagnostic("session:warm_rebind", "Warm session setActiveTools failed; falling back to fresh session", { cwd, error: err });
      await disposeWarm(); return { ok: false };
    }
  }
  let modelLabel = warmHandle.modelLabel;
  if (shouldHotSwitch && model && typeof session.setModel === "function") {
    try {
      await session.setModel(model);
      modelLabel = formatResolvedModelLabel(model, fallbackLabel);
      warmHandle.modelLabel = modelLabel; warmHandle.modelMeta = extractModelMeta(model);
      warmHandle.visionCapable = modelSupportsVision(model); warmHandle.escalatedToBrain = isBrainEscalation;
    } catch (err) {
      recordDiagnostic("session:warm_rebind", "Warm session setModel failed; falling back to fresh session", { cwd, error: err });
      await disposeWarm(); return { ok: false };
    }
  }
  return { ok: true, modelLabel, visionCapable: warmHandle.visionCapable };
}
