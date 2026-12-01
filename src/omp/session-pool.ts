import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { hashFileExactSync, type SnapshotEntry } from "../core/fs.ts";
import type { TurnTracker } from "../core/policy.ts";
import { resolveModelSpec } from "../core/settings.ts";
import type {
  ArtifactRecord, ConsultationLocalChecklist, ConsultationRecord, ConsultationSampleProvenance,
  HandoffEnvelope, InspectedArtifactRef, ObservedToolCall, SupervisorActiveConsultation,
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
  touchActivity: () => void; activeConsultation: ActiveConsultationState | null; consultations: ConsultationRecord[];
  visionCapable: boolean | null; localChecklist?: { acceptance: string[]; constraints: string[] } | null;
}
export interface WarmSessionHandle {
  key: string; flowId: string; nodeId: string; roleId: string; cwd: string; session: any;
  modelLabel: string; visionCapable: boolean | null; turnRef: { current: ActiveTurnBindings }; disposed: boolean;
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

export function formatActiveConsultationPulse(
  c: ActiveConsultationState | null, now = Date.now(),
): SupervisorActiveConsultation | null {
  if (!c) return null;
  return {
    targetRole: c.targetRole,
    elapsedSec: Math.max(0, Math.round((now - c.startedMs) / 100) / 10),
    childIdleSec: Math.max(0, Math.round((now - c.lastProgressMs) / 100) / 10),
    childCalls: c.childCalls,
    ...(c.childEvents > 0 ? { childEvents: c.childEvents } : {}),
    ...(c.lastChildActivity ? { lastChildActivity: c.lastChildActivity } : {}),
  };
}

const READ_SELECTOR_TAIL_RE = /(?::\d+(?:\.\d+)?s?(?:-\d+(?:\.\d+)?s?)?(?::raw)?|:raw)$/i;
const MAX_SAMPLE_COPY_BYTES = 24 * 1024 * 1024;

function captureConsultationReadCall(
  cwd: string, call: ObservedToolCall, inspected: Set<string>, files: Map<string, InspectedArtifactRef>,
): void {
  if (call.isError || call.toolName !== "read") return;
  const resolvedRoot = path.resolve(cwd);
  for (const raw of call.touchedPaths ?? []) {
    if (!raw) continue;
    inspected.add(raw);
    const clean = raw.replace(READ_SELECTOR_TAIL_RE, "");
    if (!clean) continue;
    const abs = path.isAbsolute(clean) ? clean : path.resolve(resolvedRoot, clean);
    const h = hashFileExactSync(abs);
    if (!h) continue;
    let storedPath: string | undefined;
    const relFromRoot = path.relative(resolvedRoot, abs);
    const outside = relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot);
    if (outside && VISUAL_ARTIFACT_EXT_RE.test(abs) && h.byteSize <= MAX_SAMPLE_COPY_BYTES) {
      try {
        const dir = path.join(resolvedRoot, ".omp-enhance", "consult-samples");
        mkdirSync(dir, { recursive: true });
        const ext = path.extname(abs).toLowerCase() || ".bin";
        const destAbs = path.join(dir, `${h.sha256}${ext}`);
        if (!existsSync(destAbs)) copyFileSync(abs, destAbs);
        storedPath = `.omp-enhance/consult-samples/${h.sha256}${ext}`;
      } catch {}
    }
    const key = `${clean}\0${h.sha256}`;
    files.set(key, { path: clean, sha256: h.sha256, ...(storedPath ? { storedPath } : {}) });
  }
}

export function buildConsultationRecord(input: {
  cwd: string; targetRole: string; delegated: ExecuteRoleStepResult;
  inspectedPaths: readonly string[]; inspectedFiles: readonly InspectedArtifactRef[];
  sourceArtifacts: readonly InspectedArtifactRef[];
}): ConsultationRecord {
  const { cwd, targetRole, delegated, sourceArtifacts } = input;
  const inspectedFiles = [...input.inspectedFiles];
  const inspectedPaths = [...new Set([...input.inspectedPaths, ...(delegated.ok ? delegated.envelope.artifacts.map((a) => a.path) : [])])].sort();
  const sampleProvenance: ConsultationSampleProvenance[] = [];
  for (const src of sourceArtifacts) {
    if (inspectedFiles.some((f) => f.sha256 === src.sha256)) {
      sampleProvenance.push({ samplePath: src.path, sampleSha256: src.sha256, sourcePath: src.path, sourceSha256: src.sha256, method: "direct_read" });
      continue;
    }
    if (!VIDEO_ARTIFACT_EXT_RE.test(src.path)) continue;
    const vidAbs = path.resolve(cwd, src.path);
    if (!existsSync(vidAbs)) continue;
    for (const f of inspectedFiles) {
      if (!IMAGE_ARTIFACT_EXT_RE.test(f.path)) continue;
      const sampleAbs = f.storedPath ? path.resolve(cwd, f.storedPath) : (path.isAbsolute(f.path) ? f.path : path.resolve(cwd, f.path));
      if (!existsSync(sampleAbs)) continue;
      const px = verifySampleMatchesVideo(vidAbs, src.sha256, sampleAbs);
      if (px.decodable && px.matched) {
        sampleProvenance.push({ samplePath: f.path, sampleSha256: f.sha256, sourcePath: src.path, sourceSha256: src.sha256, method: "pixel_match", ...(px.mae !== undefined ? { mae: px.mae } : {}) });
      }
    }
  }
  const observations = delegated.ok
    ? [delegated.envelope.summary, ...delegated.envelope.verifiedFacts.map((v) => `${v.claim} [${v.evidenceRef}]`)].map((s) => s.trim()).filter(Boolean).slice(0, 12)
    : [];
  const uncoveredItems = delegated.ok
    ? [...delegated.envelope.openRisks, ...(delegated.envelope.verificationScope?.unchecked ?? []), ...(delegated.envelope.verificationScope?.environmentGaps ?? [])].map((s) => s.trim()).filter(Boolean)
    : [];
  const localChecklist: ConsultationLocalChecklist | undefined = delegated.ok && delegated.localChecklist && (delegated.localChecklist.acceptance.length > 0 || delegated.localChecklist.constraints.length > 0)
    ? delegated.localChecklist : undefined;
  return {
    targetRole, ...(delegated.ok ? { handoffId: delegated.envelope.id } : {}),
    verdict: delegated.ok ? delegated.envelope.verdict : delegated.status, inspectedPaths,
    ...(inspectedFiles.length > 0 ? { inspectedFiles } : {}),
    ...(sourceArtifacts.length > 0 ? { sourceArtifacts: [...sourceArtifacts] } : {}),
    ...(sampleProvenance.length > 0 ? { sampleProvenance } : {}),
    ...(localChecklist ? { localChecklist } : {}),
    ...(observations.length > 0 ? { observations } : {}),
    ...(uncoveredItems.length > 0 ? { uncoveredItems } : {}),
    returnedAt: new Date().toISOString(),
  };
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
    bindControls: base?.bindControls,
    onProgress: base?.onProgress,
    onMandateSynced: base?.onMandateSynced,
    onStageMandateSynced: base?.onStageMandateSynced,
    onStageStart: (info) => { markProgress(`stage ${info.role.id} started`); base?.onStageStart?.(info); },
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

export function isRetryableHostError(message: string | null | undefined): boolean {
  if (!message) return false;
  return /\b(429|500|502|503|504|529|rate[_ -]?limit|timeout|timed out|overloaded|stream|ECONNRESET|ETIMEDOUT|fetch failed|network)\b/i.test(message);
}

export function formatResolvedModelLabel(model: unknown, fallback = "default"): string {
  if (!model || typeof model !== "object") return fallback;
  const m = model as { provider?: unknown; id?: unknown };
  return m.provider && m.id ? `${String(m.provider)}/${String(m.id)}` : fallback;
}

export class FlowSessionPool implements RoleSessionPoolLike {
  private readonly handles = new Map<string, WarmSessionHandle>();

  constructor(private readonly pi?: any, private readonly hostCtx?: any) {}

  hasWarm(flowId: string, nodeId: string): boolean {
    const h = this.handles.get(poolKey(flowId, nodeId));
    return Boolean(h && !h.disposed);
  }

  getWarm(flowId: string, nodeId: string): WarmSessionHandle | null {
    const h = this.handles.get(poolKey(flowId, nodeId));
    return h && !h.disposed ? h : null;
  }

  putWarm(handle: WarmSessionHandle): void {
    const existing = this.handles.get(handle.key);
    if (existing && existing !== handle && !existing.disposed) {
      existing.disposed = true;
      void Promise.resolve(existing.session?.dispose?.()).catch(() => {});
    }
    this.handles.set(handle.key, handle);
  }

  async switchModelInPlace(
    flowId: string,
    nodeId: string,
    nextModelSpec: string,
  ): Promise<{ switched: boolean; modelLabel?: string; reason?: string }> {
    const handle = this.getWarm(flowId, nodeId);
    if (!handle) return { switched: false, reason: `No warm session found for node "${nodeId}".` };
    const hasRegistry = Boolean(this.hostCtx?.modelRegistry || this.pi?.modelRegistry);
    const resolved = hasRegistry ? resolveModelSpec(nextModelSpec, this.hostCtx, this.pi) : nextModelSpec;
    if (!resolved) return { switched: false, reason: `Could not resolve fallback model "${nextModelSpec}".` };
    try { await handle.session.abort?.(); } catch {}
    if (typeof handle.session?.setModel !== "function") {
      return { switched: false, reason: "Child session does not support in-place setModel()." };
    }
    try {
      await handle.session.setModel(resolved);
      handle.modelLabel = typeof resolved === "string" ? resolved : formatResolvedModelLabel(resolved, nextModelSpec);
      return { switched: true, modelLabel: handle.modelLabel };
    } catch (err) {
      return { switched: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  async disposeNode(flowId: string, nodeId: string): Promise<void> {
    const key = poolKey(flowId, nodeId);
    const h = this.handles.get(key);
    if (!h) return;
    this.handles.delete(key);
    if (h.disposed) return;
    h.disposed = true;
    try { await h.session?.dispose?.(); } catch {}
  }

  async disposeFlow(flowId: string): Promise<void> {
    const prefix = `${flowId}::`;
    const toDispose: WarmSessionHandle[] = [];
    for (const [k, h] of this.handles) {
      if (k.startsWith(prefix)) {
        this.handles.delete(k);
        toDispose.push(h);
      }
    }
    await Promise.allSettled(
      toDispose.map(async (h) => {
        if (h.disposed) return;
        h.disposed = true;
        try { await h.session?.dispose?.(); } catch {}
      }),
    );
  }
}

export interface StallWatchdogHandle {
  touch(): void;
  wasStalled(): { idleSec: number } | null;
  stop(): void;
}

export function startStallWatchdog(input: {
  timeoutMs?: number;
  onStall: (idleSec: number) => void;
}): StallWatchdogHandle {
  const timeoutMs = input.timeoutMs ?? 0;
  let lastActivityMs = Date.now();
  let stalledInfo: { idleSec: number } | null = null;
  let stopped = false;

  if (timeoutMs <= 0) {
    return { touch: () => { lastActivityMs = Date.now(); }, wasStalled: () => null, stop: () => { stopped = true; } };
  }

  const checkEveryMs = Math.max(25, Math.min(2_000, Math.floor(timeoutMs / 4)));
  const timer = setInterval(() => {
    if (stopped || stalledInfo) return;
    const elapsedMs = Date.now() - lastActivityMs;
    if (elapsedMs >= timeoutMs) {
      stalledInfo = { idleSec: Math.max(1, Math.round(elapsedMs / 1000)) };
      stopped = true;
      clearInterval(timer);
      input.onStall(stalledInfo.idleSec);
    }
  }, checkEveryMs);
  timer.unref?.();

  return {
    touch() { if (!stopped) lastActivityMs = Date.now(); },
    wasStalled() { return stalledInfo; },
    stop() { stopped = true; clearInterval(timer); },
  };
}
