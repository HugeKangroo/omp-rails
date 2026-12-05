import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { recordDiagnostic } from "../core/diagnostics.ts";
import { diffSnapshots, snapshotWorkspace } from "../core/fs.ts";
import { canRoleDispatch, isInternalRole } from "../core/policy.ts";
import { resolveDefaultGlobalRolesDir, resolveEffectiveRoleModelSpec } from "../core/settings.ts";
import { captureProcessStartToken, computeSettlementKey, projectDeadCheckpointAsInterrupted, type OutboxRecord, type WaitingGuardPatch } from "../core/store.ts";
import type { BackgroundJob, HandoffEnvelope, Mandate } from "../core/types.ts";
import { createAndVerifyHandoff } from "../flow/handoff.ts";
import type { RoleSessionRunner } from "../flow/orchestrator.ts";
import { snapshotFromCheckpoint, type FlowRoomSnapshot } from "../flow/state.ts";
import { reconcileJobs } from "../jobs/runner.ts";
import type { TrustedPeerRoleGroup } from "../roles/conditioning.ts";
import type { FlowMonitorTarget } from "../ui/flow-room.ts";
import { captureUserTranscriptCursor, collectAllWorkspaceFlowSummaries, deliverClaimedOutboxRecords, isHostSubagentSession, normalizeRecipientSessionId } from "./flow-delivery.ts";
import { FlowInputSyncCoordinator } from "./flow-input-sync.ts";
import { collectTrustedPeerProjectRoles, collectWorkspaceFlowSnapshots, formatFlowEventReport, persistSecondaryProject, readHubProjectsMap, resolveHubProjectsFilePath, type HubFlowSummary } from "./hub-helpers.ts";
import { evaluateWorkspaceTrust, grantProjectTrust, resolveTrustedProjectsFilePath, revokeProjectTrust } from "./trust.ts";
import { createManagedWorkspace, type BackgroundFlowSettlement, type ManagedWorkspace } from "./workspace.ts";

export { computeSettlementKey, resolveHubProjectsFilePath, type HubFlowSummary };

export interface HubOptions {
  globalRolesDir?: string; builtinRolesDir?: string; pluginLockPath?: string;
  remoteWaitTimeoutMs?: number;
  runnerFactory?: (pi: any, ctx: any) => RoleSessionRunner;
}

export interface PendingWakeup {
  flowId: string; settlementKey: string; recipientSessionId: string; status: string;
  targetWs: ManagedWorkspace; originWs: ManagedWorkspace; ctx: any; report: string;
}

export interface WorkspaceHub {
  readonly pendingWakeups: Map<string, PendingWakeup>;
  readonly inputSync: FlowInputSyncCoordinator;
  readonly remoteWaitTimeoutMs?: number;
  getWorkspace(ctxOrCwd: any, hostCtx?: any): ManagedWorkspace;
  resolveTargetWorkspace(originWs: ManagedWorkspace, rawCwd: string | undefined, ctx: any): ManagedWorkspace;
  grantProjectTrust(rawCwd: string | undefined, originWs: ManagedWorkspace, ctx: any): ManagedWorkspace;
  revokeProjectTrust(rawCwd: string | undefined, originWs: ManagedWorkspace, ctx: any): ManagedWorkspace;
  findWorkspaceByFlowId(flowId: string, ctx?: any): ManagedWorkspace | undefined;
  findWorkspaceByJobId(jobId: string): ManagedWorkspace | undefined;
  resolveFlowWorkspace(originWs: ManagedWorkspace, params: { flowId?: string; cwd?: string }, ctx: any, predicate?: (ws: ManagedWorkspace) => boolean): ManagedWorkspace;
  seedLocalChangesHandoff(ws: ManagedWorkspace, sid: string, mandate: Mandate, firstRoleId: string): HandoffEnvelope | null;
  setForegroundTurnActive(active: boolean): void;
  flushPendingWakeups(ctx?: any): void;
  replayUndeliveredSettlements(ctx: any, originWs?: ManagedWorkspace): number;
  watchRemoteFlowSettlement(targetWs: ManagedWorkspace, flowId: string, sessionId: string, minRev: number, originWs: ManagedWorkspace, ctx: any): void;
  isSelfResumeBlockedDuringWakeup(flowId: string, ctx?: any): boolean;
  hydrateTrackedWorkspaces(originWs: ManagedWorkspace, ctx?: any): ManagedWorkspace[];
  collectTrustedPeerRoles(originWs: ManagedWorkspace, ctx?: any): TrustedPeerRoleGroup[];
  listWorkspaces(): ManagedWorkspace[];
  getEffectiveSnapshot(ws: ManagedWorkspace): FlowRoomSnapshot;
  getMonitorTargets(primaryWs?: ManagedWorkspace): FlowMonitorTarget[];
  getAllFlowSummaries(): HubFlowSummary[];
  getAllJobs(status?: BackgroundJob["status"]): BackgroundJob[];
  getAllRunningJobs(): BackgroundJob[];
  collectActiveWorkloads(): string[];
  syncGlobalUi(ctx: any, originWs?: ManagedWorkspace): void;
  disposeAll(): void;
  shutdownAll(): Promise<void>;
}

function assertExistingDir(targetCwd: string): void {
  let isDir = false;
  try { isDir = existsSync(targetCwd) && statSync(targetCwd).isDirectory(); } catch { isDir = false; }
  if (!isDir) throw new Error(`Target project directory does not exist: ${targetCwd}`);
}

export function createWorkspaceHub(pi: any, options: HubOptions = {}): WorkspaceHub {
  const workspaces = new Map<string, ManagedWorkspace>(), hydratedRoots = new Set<string>();
  const lastReportedKeys = new Map<string, string>(), pendingWakeups = new Map<string, PendingWakeup>();
  const waitingWakeupUserCounts = new Map<string, number>(), inputSync = new FlowInputSyncCoordinator();
  const hubProjectsPath = resolveHubProjectsFilePath(options), trustStorePath = resolveTrustedProjectsFilePath(options);
  const claimerId = `hub-${randomUUID()}`, selfStartToken = captureProcessStartToken(process.pid);
  let primaryCwd = path.resolve(pi?.cwd ?? process.cwd()), foregroundTurnActive = false;
  let wakeupTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingReplayTarget: { ctx: any; originWs?: ManagedWorkspace } | null = null;
  let lastReconcileAtMs = 0;

  const clearWakeupTimer = (): void => { if (wakeupTimer !== null) { clearTimeout(wakeupTimer); wakeupTimer = null; } };
  const evaluateTrustFor = (targetCwd: string, ctx?: any) => evaluateWorkspaceTrust({ targetCwd, originCwd: primaryCwd, ctx, trustStorePath });
  const reconcileAllStores = (force = false): void => {
    const now = Date.now();
    if (!force && now - lastReconcileAtMs < 1_000) return;
    lastReconcileAtMs = now;
    for (const ws of workspaces.values()) {
      if (!ws.store.isClosed()) {
        try { reconcileJobs(ws.store); } catch (err) { recordDiagnostic("hub:reconcile", "Failed to reconcile jobs", { cwd: ws.cwd, error: err }); }
      }
    }
  };
  const getEffectiveSnapshotFor = (ws: ManagedWorkspace): FlowRoomSnapshot => {
    if (ws.room.hasActiveLeaseOwnership()) return ws.room.getSnapshot();
    if (!ws.store.isClosed()) {
      const cps = ws.store.listFlowCheckpoints(12).map((raw) => (raw.status === "running" ? projectDeadCheckpointAsInterrupted(raw) : raw));
      const picked = cps.find((c) => c.status === "running") ?? cps.find((c) => c.status === "waiting_input") ?? cps[0];
      if (picked) {
        const snap = snapshotFromCheckpoint(picked, ws.cwd);
        return picked.status === "running" ? { ...snap, remoteOwnerPid: picked.ownerPid ?? process.pid } : snap;
      }
    }
    return ws.room.getSnapshot();
  };
  const getActiveTargets = (): readonly FlowMonitorTarget[] =>
    [...workspaces.values()].map((w) => ({ cwd: w.cwd, room: w.room, getSnapshot: () => getEffectiveSnapshotFor(w) }));

  const pendingConfirmations: Array<{ ws: ManagedWorkspace; records: OutboxRecord[]; waitingGuard?: WaitingGuardPatch }> = [];
  const flushPendingConfirmations = (): void => {
    for (let i = pendingConfirmations.length - 1; i >= 0; i--) {
      const item = pendingConfirmations[i]!;
      if (item.ws.store.isClosed()) { pendingConfirmations.splice(i, 1); continue; }
      try {
        item.ws.store.confirmOutboxDelivered(claimerId, item.records, item.waitingGuard, { nonBlocking: true });
        pendingConfirmations.splice(i, 1);
      } catch {}
    }
    if (pendingConfirmations.length > 0 && !wakeupTimer) scheduleFallbackFlush(150);
  };

  const scheduleFallbackFlush = (delayMs?: number): void => {
    clearWakeupTimer();
    const ms = delayMs ?? (foregroundTurnActive ? 30_000 : 30);
    wakeupTimer = setTimeout(() => {
      wakeupTimer = null;
      flushPendingConfirmations();
      if (foregroundTurnActive && delayMs !== undefined && delayMs < 1_000) {
        scheduleFallbackFlush(30_000);
        return;
      }
      try { hub.flushPendingWakeups(); } catch {}
      if (pendingReplayTarget && !foregroundTurnActive) {
        const target = pendingReplayTarget;
        pendingReplayTarget = null;
        try { hub.replayUndeliveredSettlements(target.ctx, target.originWs); } catch {}
      }
    }, ms);
    wakeupTimer.unref?.();
  };

  const emitEventMessage = (content: string, originWs: ManagedWorkspace, ctx: any, eventIds?: string[]): boolean => {
    if (typeof pi?.sendMessage !== "function") return false;
    const shouldWake = Boolean(!isHostSubagentSession(ctx) && canRoleDispatch(originWs.getActiveRole(ctx)));
    try {
      const res = pi.sendMessage(
        {
          customType: "omp-enhance-flow-event", content, display: false, excludeFromContext: false,
          ...(eventIds?.length ? { details: { eventIds } } : {}),
        },
        { triggerTurn: shouldWake, deliverAs: "followUp" },
      );
      if (!shouldWake && ctx?.hasUI) {
        const firstLine = content.split("\n").map((s) => s.trim()).find(Boolean) ?? "后台任务状态已更新";
        try { ctx.ui?.notify?.(`[omp-enhance] ${firstLine.slice(0, 120)} (输入 /flow 查看详情或 /coord 处理)`, "info"); } catch {}
      }
      return res !== false;
    } catch { return false; }
  };

  const deliverClaimedRecords = (
    claimedGroups: Array<{ ws: ManagedWorkspace; records: OutboxRecord[] }>,
    fgWs: ManagedWorkspace,
    ctx: any,
    curSid: string,
  ): number => deliverClaimedOutboxRecords({
    claimedGroups, fgWs, ctx, curSid, claimerId, emit: emitEventMessage,
    onConfirmFailed: (pending) => {
      pendingConfirmations.push(pending);
      if (!wakeupTimer) scheduleFallbackFlush(150);
    },
    onDelivered: (r, cursor) => {
      const dedupKey = `${curSid}::${r.flowId}`;
      lastReportedKeys.set(dedupKey, r.settlementKey);
      pendingWakeups.delete(dedupKey);
      pendingWakeups.delete(`${r.recipientSessionId}::${r.flowId}`);
      if (r.flowStatus === "waiting_input" && cursor && !waitingWakeupUserCounts.has(dedupKey)) {
        const w = hub.findWorkspaceByFlowId(r.flowId, ctx), cp = w && !w.store.isClosed() ? w.store.getFlowCheckpoint(r.flowId) : null;
        const sameOrigin = !cp?.originSessionId || curSid === normalizeRecipientSessionId(cp.originSessionId);
        waitingWakeupUserCounts.set(dedupKey, sameOrigin ? (cp?.waitingUserMsgCount ?? cursor.count) : cursor.count);
      } else if (r.flowStatus && r.flowStatus !== "waiting_input") waitingWakeupUserCounts.delete(dedupKey);
    },
  });

  const onBackgroundFlowSettled = (settlement: BackgroundFlowSettlement): void => {
    if (typeof pi?.sendMessage !== "function") return;
    const snap = settlement.targetWs.room.getSnapshot();
    const status = settlement.error ? "failed" : (settlement.result?.status ?? snap.status);
    const key = computeSettlementKey(snap) ?? `${settlement.flowId}:${status}:${snap.stages.length}`;
    const recipientSessionId = normalizeRecipientSessionId(settlement.originWs.getSessionId(settlement.ctx));
    const dedupKey = `${recipientSessionId}::${settlement.flowId}`;
    if (lastReportedKeys.get(dedupKey) === key) return;
    const report = formatFlowEventReport(settlement);
    const cursor = status === "waiting_input" ? captureUserTranscriptCursor(settlement.ctx) : null;
    if (!settlement.targetWs.store.isClosed()) {
      const wg: WaitingGuardPatch | undefined = status === "waiting_input" && cursor
        ? { waitingUserMsgCount: cursor.count, waitingLastUserTurnKey: cursor.lastUserTurnKey }
        : undefined;
      try { settlement.targetWs.store.recordFlowSettlementOutbox(settlement.flowId, key, report, recipientSessionId, wg); } catch {}
    }
    const cpSettled = !settlement.targetWs.store.isClosed() ? settlement.targetWs.store.getFlowCheckpoint(settlement.flowId) : null;
    if (status === "waiting_input" && cursor) waitingWakeupUserCounts.set(dedupKey, cpSettled?.waitingUserMsgCount ?? cursor.count);
    else waitingWakeupUserCounts.delete(dedupKey);
    pendingWakeups.set(dedupKey, {
      flowId: settlement.flowId, settlementKey: key, recipientSessionId, status,
      targetWs: settlement.targetWs, originWs: settlement.originWs, ctx: settlement.ctx, report,
    });
    if (settlement.ctx?.isIdle?.() === false) {
      scheduleFallbackFlush();
      return;
    }
    if (!wakeupTimer) scheduleFallbackFlush(60);
  };

  const ensureWorkspace = (cwd: string, effectiveCtx: any): ManagedWorkspace => {
    const trustEval = evaluateTrustFor(cwd, effectiveCtx), existing = workspaces.get(cwd);
    if (existing) {
      if (existing.isTrusted !== trustEval.trusted) existing.refresh(effectiveCtx);
      else { existing.trustNotice = trustEval.trustNotice; existing.reloadSettings(effectiveCtx); }
      return existing;
    }
    const created = createManagedWorkspace(pi, cwd, trustEval, options, {
      syncGlobalUi: (c, ws) => hub.syncGlobalUi(c, ws), getActiveTargets, onBackgroundFlowSettled, evaluateTrust: evaluateTrustFor,
    });
    workspaces.set(cwd, created); return created;
  };

  const hydrateTrackedProjectsFor = (rootCwd: string, ctx: any, force = false): void => {
    if (!force && hydratedRoots.has(rootCwd)) return;
    hydratedRoots.add(rootCwd);
    for (const rawSub of readHubProjectsMap(hubProjectsPath)[rootCwd] ?? []) {
      const subCwd = path.resolve(rawSub);
      if (subCwd === rootCwd || workspaces.has(subCwd)) continue;
      try { if (existsSync(subCwd) && statSync(subCwd).isDirectory()) ensureWorkspace(subCwd, ctx); } catch {}
    }
  };

  const hub: WorkspaceHub = {
    pendingWakeups,
    inputSync,
    ...(options.remoteWaitTimeoutMs ? { remoteWaitTimeoutMs: options.remoteWaitTimeoutMs } : {}),
    getWorkspace(ctxOrCwd: any, hostCtx?: any): ManagedWorkspace {
      const isDirectCwd = typeof ctxOrCwd === "string";
      const cwd = path.resolve(isDirectCwd ? ctxOrCwd : (ctxOrCwd?.cwd ?? hostCtx?.cwd ?? process.cwd()));
      const effectiveCtx = isDirectCwd ? hostCtx : ctxOrCwd;
      if (!isDirectCwd && workspaces.size === 0) primaryCwd = cwd;
      const ws = ensureWorkspace(cwd, effectiveCtx);
      if (!isDirectCwd) hydrateTrackedProjectsFor(cwd, effectiveCtx);
      return ws;
    },
    resolveTargetWorkspace(originWs, rawCwd, ctx): ManagedWorkspace {
      if (!rawCwd) return originWs;
      const targetCwd = path.resolve(originWs.cwd, rawCwd);
      assertExistingDir(targetCwd);
      const targetWs = hub.getWorkspace(targetCwd, ctx);
      if (targetCwd !== originWs.cwd) persistSecondaryProject(hubProjectsPath, originWs.cwd, targetCwd);
      return targetWs;
    },
    grantProjectTrust(rawCwd, originWs, ctx): ManagedWorkspace {
      const targetCwd = rawCwd ? path.resolve(originWs.cwd, rawCwd) : originWs.cwd;
      assertExistingDir(targetCwd); grantProjectTrust(trustStorePath, targetCwd);
      const ws = hub.resolveTargetWorkspace(originWs, targetCwd, ctx); ws.refresh(ctx); return ws;
    },
    revokeProjectTrust(rawCwd, originWs, ctx): ManagedWorkspace {
      const targetCwd = rawCwd ? path.resolve(originWs.cwd, rawCwd) : originWs.cwd;
      assertExistingDir(targetCwd); revokeProjectTrust(trustStorePath, targetCwd);
      const ws = hub.resolveTargetWorkspace(originWs, targetCwd, ctx); ws.refresh(ctx); return ws;
    },
    findWorkspaceByFlowId(flowId, ctx): ManagedWorkspace | undefined {
      for (const ws of workspaces.values()) if (ws.room.getSnapshot().flowId === flowId) return ws;
      for (const ws of workspaces.values()) if (!ws.store.isClosed() && ws.store.getFlowCheckpoint(flowId)) return ws;
      hydrateTrackedProjectsFor(primaryCwd, ctx, true);
      for (const ws of workspaces.values()) if (!ws.store.isClosed() && ws.store.getFlowCheckpoint(flowId)) return ws;
      return undefined;
    },
    findWorkspaceByJobId(jobId): ManagedWorkspace | undefined {
      for (const ws of workspaces.values()) if (!ws.store.isClosed() && ws.store.getJob(jobId)) return ws;
      return undefined;
    },
    resolveFlowWorkspace(originWs, params, ctx, predicate): ManagedWorkspace {
      if (params.flowId) {
        const found = params.cwd ? hub.resolveTargetWorkspace(originWs, params.cwd, ctx) : hub.findWorkspaceByFlowId(params.flowId, ctx);
        if (!found || (found.room.getSnapshot().flowId !== params.flowId && (found.store.isClosed() || !found.store.getFlowCheckpoint(params.flowId)))) {
          throw new Error(`Unknown flowId "${params.flowId}".`);
        }
        return found;
      }
      if (params.cwd) return hub.resolveTargetWorkspace(originWs, params.cwd, ctx);
      if (!predicate) return originWs;
      const allWorkspaces = hub.hydrateTrackedWorkspaces(originWs, ctx);
      const matches = allWorkspaces.filter(predicate);
      if (matches.length === 1) return matches[0]!;
      if (matches.length > 1) {
        throw new Error(
          `Multiple project Flows match; specify flowId or cwd: ${matches.map((w) => `${w.room.getSnapshot().flowId ?? "flow"} (${w.cwd})`).join(", ")}`,
        );
      }
      return originWs;
    },
    seedLocalChangesHandoff(ws, sid, mandate, firstRoleId): HandoffEnvelope | null {
      const tracker = ws.trackers.get(sid);
      if (tracker.getObservedCalls().length === 0) return null;
      const before = tracker.getBaselineSnapshot(ws.cwd);
      if (!before) return null;
      const after = snapshotWorkspace(ws.cwd), diff = diffSnapshots(before, after);
      if (diff.added.length === 0 && diff.modified.length === 0 && diff.deleted.length === 0) return null;
      const seedRole = ws.roles.get("dev") ?? [...ws.roles.values()].find((r) => !isInternalRole(r));
      if (!seedRole) return null;
      try {
        return createAndVerifyHandoff({
          store: ws.store, role: { ...seedRole, permissions: {}, exit: { requireToolEvidence: false, criteria: [] } },
          cwd: ws.cwd, mandate, sessionId: sid, flowId: mandate.flowId ?? null, toTarget: firstRoleId,
          verdict: "ready", summary: "Workspace local changes snapshot",
          baselineSnapshot: before, afterSnapshot: after, observedCalls: tracker.getObservedCalls(),
        });
      } catch { return null; }
    },
    setForegroundTurnActive(active): void { foregroundTurnActive = active; },
    flushPendingWakeups(ctx): void {
      clearWakeupTimer();
      flushPendingConfirmations();
      const explicitWs = ctx ? hub.getWorkspace(ctx) : null;
      if (pendingWakeups.size === 0) {
        if (pendingReplayTarget && !foregroundTurnActive) {
          const target = pendingReplayTarget;
          pendingReplayTarget = null;
          try { hub.replayUndeliveredSettlements(ctx ?? target.ctx, explicitWs ?? target.originWs); } catch {}
        }
        return;
      }
      const explicitSid = explicitWs ? normalizeRecipientSessionId(explicitWs.getSessionId(ctx)) : null;
      const matching: PendingWakeup[] = [];
      for (const [k, it] of [...pendingWakeups.entries()]) {
        const liveSid = explicitSid ?? normalizeRecipientSessionId(it.originWs.getSessionId(it.ctx));
        const sameSession = it.recipientSessionId === liveSid || it.recipientSessionId === "__default__";
        if (!sameSession) { pendingWakeups.delete(k); continue; }
        if (lastReportedKeys.get(`${liveSid}::${it.flowId}`) === it.settlementKey) { pendingWakeups.delete(k); continue; }
        matching.push(it);
      }
      if (matching.length === 0) {
        if (pendingReplayTarget && !foregroundTurnActive) {
          const target = pendingReplayTarget;
          pendingReplayTarget = null;
          try { hub.replayUndeliveredSettlements(ctx ?? target.ctx, explicitWs ?? target.originWs); } catch {}
        }
        return;
      }
      const flushCtx = ctx ?? matching[0]!.ctx;
      const flushOriginWs = explicitWs ?? matching[0]!.originWs;
      const curSid = explicitSid ?? normalizeRecipientSessionId(flushOriginWs.getSessionId(flushCtx));
      const claimedGroups: Array<{ ws: ManagedWorkspace; records: OutboxRecord[] }> = [];
      const fallbackMem: PendingWakeup[] = [];
      const seenWs = new Set<ManagedWorkspace>();
      let hitBusyLock = false;
      for (const it of matching) {
        if (!it.targetWs.store.isClosed()) {
          if (seenWs.has(it.targetWs)) continue;
          seenWs.add(it.targetWs);
          try {
            const recs = it.targetWs.store.claimUndeliveredOutbox(curSid, claimerId, selfStartToken, { nonBlocking: true });
            if (recs.length > 0) claimedGroups.push({ ws: it.targetWs, records: recs });
          } catch (err) {
            hitBusyLock = true;
            recordDiagnostic("hub:flush_wakeups", "Deferred wakeup outbox claim due to SQLite lock", { cwd: it.targetWs.cwd, error: err });
          }
        } else {
          fallbackMem.push(it);
        }
      }
      if (claimedGroups.length > 0) {
        const delivered = deliverClaimedRecords(claimedGroups, flushOriginWs, flushCtx, curSid);
        if (delivered > 0 && !hitBusyLock) for (const it of matching) pendingWakeups.delete(`${it.recipientSessionId}::${it.flowId}`);
      } else if (fallbackMem.length === 0 && !hitBusyLock) {
        for (const it of matching) pendingWakeups.delete(`${it.recipientSessionId}::${it.flowId}`);
      }
      if (fallbackMem.length > 0 && emitEventMessage(fallbackMem.map((it) => it.report).join("\n\n---\n\n"), flushOriginWs, flushCtx)) {
        for (const it of fallbackMem) {
          lastReportedKeys.set(`${curSid}::${it.flowId}`, it.settlementKey);
          pendingWakeups.delete(`${it.recipientSessionId}::${it.flowId}`);
        }
      }
      if (hitBusyLock) {
        pendingReplayTarget = { ctx: flushCtx, originWs: flushOriginWs };
        if (!wakeupTimer) scheduleFallbackFlush(250);
      } else if (pendingReplayTarget && !foregroundTurnActive) {
        const target = pendingReplayTarget;
        pendingReplayTarget = null;
        try { hub.replayUndeliveredSettlements(ctx ?? target.ctx, explicitWs ?? target.originWs); } catch {}
      }
    },
    replayUndeliveredSettlements(ctx, originWs): number {
      flushPendingConfirmations();
      const fgWs = originWs ?? hub.getWorkspace(ctx), curSid = normalizeRecipientSessionId(fgWs.getSessionId(ctx));
      const claimedGroups: Array<{ ws: ManagedWorkspace; records: OutboxRecord[] }> = [];
      let hitBusyLock = false;
      for (const ws of hub.hydrateTrackedWorkspaces(fgWs, ctx)) {
        if (ws.store.isClosed()) continue;
        try {
          const recs = ws.store.claimUndeliveredOutbox(curSid, claimerId, selfStartToken, { nonBlocking: true });
          if (recs.length > 0) claimedGroups.push({ ws, records: recs });
        } catch (err) {
          hitBusyLock = true;
          recordDiagnostic("hub:replay_outbox", "Deferred undelivered settlement claim due to SQLite error", { cwd: ws.cwd, error: err });
        }
      }
      if (hitBusyLock) {
        pendingReplayTarget = { ctx, originWs: fgWs };
        if (!wakeupTimer) scheduleFallbackFlush(250);
      } else {
        pendingReplayTarget = null;
      }
      return deliverClaimedRecords(claimedGroups, fgWs, ctx, curSid);
    },
    watchRemoteFlowSettlement(targetWs, flowId, sessionId, minRev, originWs, ctx): void {
      const normSid = normalizeRecipientSessionId(sessionId);
      inputSync.watchRemoteFlowSettlement({
        ws: targetWs, flowId, sessionId: normSid, minRev,
        buildReport: (ws, fid) => {
          const cp = ws.store.getFlowCheckpoint(fid);
          if (!cp || cp.status === "running") return null;
          const m = ws.store.getMandate(cp.mandateId);
          const snap = snapshotFromCheckpoint(cp, ws.cwd);
          const key = computeSettlementKey(snap) ?? `${fid}:${cp.status}:${snap.stages.length}`;
          return { settlementKey: key, report: "", mandateRev: m?.rev ?? minRev };
        },
        onSettled: () => {
          let recs: OutboxRecord[] = [];
          if (!targetWs.store.isClosed()) {
            try {
              recs = targetWs.store.claimUndeliveredOutbox(normSid, claimerId, selfStartToken, { nonBlocking: true });
            } catch (err) {
              recordDiagnostic("hub:watch_outbox", "Deferred remote settlement claim due to SQLite lock", { cwd: targetWs.cwd, error: err });
              pendingReplayTarget = { ctx, originWs };
              if (!wakeupTimer) scheduleFallbackFlush(150);
              return false;
            }
          }
          if (recs.length === 0) return false;
          if (foregroundTurnActive || ctx?.isIdle?.() === false) {
            try { targetWs.store.releaseOutboxClaim(claimerId, recs, { nonBlocking: true }); } catch {}
            for (const r of recs) pendingWakeups.set(`${normSid}::${r.flowId}`, { flowId: r.flowId, settlementKey: r.settlementKey, recipientSessionId: normSid, status: r.flowStatus ?? "completed", targetWs, originWs, ctx, report: r.report });
            scheduleFallbackFlush();
            return true;
          }
          return deliverClaimedRecords([{ ws: targetWs, records: recs }], originWs, ctx, normSid) > 0;
        },
      });
    },
    isSelfResumeBlockedDuringWakeup(flowId, ctx): boolean {
      const cursor = captureUserTranscriptCursor(ctx);
      if (cursor === null) return false;
      const ws = hub.findWorkspaceByFlowId(flowId, ctx) ?? (ctx ? hub.getWorkspace(ctx) : undefined);
      const curSid = ws ? normalizeRecipientSessionId(ws.getSessionId(ctx)) : "__default__";
      const wKey = `${curSid}::${flowId}`;
      const cp = ws && !ws.store.isClosed() ? ws.store.getFlowCheckpoint(flowId) : null;
      if (cp) {
        const sameOrigin = !cp.originSessionId || curSid === normalizeRecipientSessionId(cp.originSessionId);
        if (sameOrigin && cp.waitingUserMsgCount != null && cursor.count <= cp.waitingUserMsgCount) return true;
        if (!sameOrigin && cursor.count === 0) return true;
        if (cp.waitingLastUserTurnKey && cursor.lastUserTurnKey === cp.waitingLastUserTurnKey) return true;
        if (cp.waitingConsumedTurnKey && cursor.lastUserTurnKey === cp.waitingConsumedTurnKey) return true;
      }
      const recorded = waitingWakeupUserCounts.get(wKey);
      if (recorded !== undefined && cursor.count <= recorded) return true;
      waitingWakeupUserCounts.delete(wKey);
      return false;
    },
    hydrateTrackedWorkspaces(originWs, ctx): ManagedWorkspace[] {
      hydrateTrackedProjectsFor(primaryCwd, ctx, true);
      if (originWs.cwd !== primaryCwd) hydrateTrackedProjectsFor(originWs.cwd, ctx, true);
      return [...workspaces.values()];
    },
    collectTrustedPeerRoles(originWs, ctx): TrustedPeerRoleGroup[] {
      hub.hydrateTrackedWorkspaces(originWs, ctx);
      return collectTrustedPeerProjectRoles({
        workspaces, originWs, trustStorePath, evaluateTrust: evaluateTrustFor,
        globalRolesDir: options.globalRolesDir ?? resolveDefaultGlobalRolesDir(), builtinRolesDir: options.builtinRolesDir, ctx,
      });
    },
    listWorkspaces: () => [...workspaces.values()],
    getEffectiveSnapshot: getEffectiveSnapshotFor,
    getMonitorTargets(primaryWs?: ManagedWorkspace): FlowMonitorTarget[] {
      if (primaryWs) hydrateTrackedProjectsFor(primaryWs.cwd, undefined);
      const ordered = primaryWs ? [primaryWs, ...[...workspaces.values()].filter((w) => w.cwd !== primaryWs.cwd)] : [...workspaces.values()];
      return ordered.map((w) => ({
        cwd: w.cwd, room: w.room, getSnapshot: () => getEffectiveSnapshotFor(w),
        listSnapshots: () => collectWorkspaceFlowSnapshots(w),
        cancelFlowById: (fid, guard) => (!w.store.isClosed() ? w.store.cancelFlowCheckpoint(fid, undefined, guard) : { cancelled: false, reason: "Store closed." }),
      }));
    },
    getAllFlowSummaries: () => collectAllWorkspaceFlowSummaries(workspaces.values()),
    getAllJobs(status?: BackgroundJob["status"]): BackgroundJob[] {
      reconcileAllStores(true);
      const jobs: BackgroundJob[] = [];
      for (const ws of workspaces.values()) if (!ws.store.isClosed()) jobs.push(...ws.store.listJobs(status));
      return jobs;
    },
    getAllRunningJobs: () => hub.getAllJobs("running"),
    collectActiveWorkloads(): string[] {
      reconcileAllStores();
      const lines: string[] = [];
      for (const s of hub.getAllFlowSummaries()) {
        if (!s.flowId || s.status === "idle" || s.status === "cancelled") continue;
        if (s.status === "completed") {
          if (s.pendingFollowUp && s.pendingVerification?.length) {
            lines.push(`[flow ${s.flowId}] cwd=${s.cwd} status=pending_verification goal=${JSON.stringify(s.goal)} pending=${JSON.stringify(s.pendingVerification)}`);
          }
          continue;
        }
        const qHint = s.questionsForUser?.length ? ` questions=${JSON.stringify(s.questionsForUser)}` : "";
        const r = s.recoverySummary;
        const recHint = r ? ` owner=${r.ownerPid ?? "none"} existing=${JSON.stringify(r.existingArtifacts.slice(0, 4))} missing=${JSON.stringify(r.missingExpectedArtifacts.slice(0, 4))}` : "";
        lines.push(`[flow ${s.flowId}] cwd=${s.cwd} status=${s.status} chain=${s.roleChain.join("->")} stage=${s.currentIndex + 1}/${Math.max(1, s.roleChain.length)} goal=${JSON.stringify(s.goal)}${qHint}${recHint}`);
      }
      const runningJobs: BackgroundJob[] = [];
      for (const ws of workspaces.values()) if (!ws.store.isClosed()) runningJobs.push(...ws.store.listJobs("running"));
      for (const j of runningJobs) lines.push(`[job ${j.jobId}] cwd=${j.cwd} status=${j.status} pid=${j.pid} cmd=${JSON.stringify(j.command)}`);
      return lines;
    },
    syncGlobalUi(ctx: any, originWs?: ManagedWorkspace): void {
      reconcileAllStores();
      const fgWs = originWs ?? hub.getWorkspace(ctx), role = fgWs.getActiveRole(ctx), summaries = hub.getAllFlowSummaries();
      const runningFlows = summaries.filter((s) => s.status === "running"), waitingFlows = summaries.filter((s) => s.status === "waiting_input");
      const runningJobs: BackgroundJob[] = [];
      for (const ws of workspaces.values()) if (!ws.store.isClosed()) runningJobs.push(...ws.store.listJobs("running"));
      if (!role && runningFlows.length === 0 && waitingFlows.length === 0 && runningJobs.length === 0) {
        try { ctx?.ui?.setStatus?.("omp-enhance", undefined); ctx?.ui?.setWidget?.("omp-enhance-flow", undefined); } catch {}
        return;
      }
      if (!fgWs.settings.showStatusBar) { try { ctx?.ui?.setStatus?.("omp-enhance", undefined); } catch {} return; }
      const effModel = role ? resolveEffectiveRoleModelSpec(role, fgWs.settings) : undefined;
      const rolePart = role ? `enhance:${role.id}${effModel ? ` (${effModel})` : ""}` : "enhance:bg";
      const flowPart = runningFlows.length === 1 ? ` · flow:${runningFlows[0]!.roleChain.join("→")}` : runningFlows.length > 1 ? ` · flows:${runningFlows.length} running` : "";
      const waitPart = waitingFlows.length > 0 ? ` · waiting_input:${waitingFlows.length}` : "";
      const jobPart = runningJobs.length > 0 ? ` · jobs:${runningJobs.length}` : "";
      try { ctx?.ui?.setStatus?.("omp-enhance", `${rolePart}${flowPart}${waitPart}${jobPart}`); } catch {}
    },
    disposeAll(): void {
      clearWakeupTimer(); flushPendingConfirmations(); pendingConfirmations.length = 0; pendingWakeups.clear(); pendingReplayTarget = null; foregroundTurnActive = false; inputSync.disposeAll();
      for (const ws of workspaces.values()) {
        try { ws.room.dispose(); } catch (err) { recordDiagnostic("hub:dispose", "Room dispose error", { cwd: ws.cwd, error: err }); }
        try { ws.store.close(); } catch (err) { recordDiagnostic("hub:dispose", "Store close error", { cwd: ws.cwd, error: err }); }
        ws.trackers.clear(); ws.baselines.clear();
      }
      workspaces.clear(); hydratedRoots.clear();
    },
    async shutdownAll(): Promise<void> {
      clearWakeupTimer(); flushPendingConfirmations(); pendingConfirmations.length = 0; pendingWakeups.clear(); pendingReplayTarget = null; foregroundTurnActive = false; inputSync.disposeAll();
      const list = [...workspaces.values()];
      workspaces.clear(); hydratedRoots.clear();
      await Promise.allSettled(list.map((ws) => ws.shutdown()));
    },
  };
  return hub;
}
