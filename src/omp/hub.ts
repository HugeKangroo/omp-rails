import { cleanupCancelledFlow } from "../flow/worktree.ts";
import { createHubOutbox } from "./hub-outbox.ts";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { recordDiagnostic } from "../core/diagnostics.ts";
import { diffSnapshots, snapshotWorkspace } from "../core/fs.ts";
import { isInternalRole } from "../core/policy.ts";
import { resolveDefaultGlobalRolesDir, resolveEffectiveRoleModelSpec } from "../core/settings.ts";
import { computeSettlementKey, projectDeadCheckpointAsInterrupted } from "../core/store.ts";
import type { BackgroundJob, HandoffEnvelope, Mandate } from "../core/types.ts";
import { auditDecisionTrail } from "../flow/decision-trail.ts";
import { createAndVerifyHandoff } from "../flow/handoff.ts";
import type { RoleSessionRunner } from "../flow/orchestrator.ts";
import { snapshotFromCheckpoint, type FlowRoomSnapshot } from "../flow/state.ts";
import { reconcileJobs } from "../jobs/runner.ts";
import type { TrustedPeerRoleGroup } from "../roles/conditioning.ts";
import type { FlowMonitorTarget } from "../ui/flow-room.ts";
import { collectAllWorkspaceFlowSummaries } from "./flow-delivery.ts";
import { executeCancelFlow, executePauseFlow } from "./flow-control.ts";
import { resumeFlow } from "./flow-resume.ts";
import { FlowInputSyncCoordinator } from "./flow-input-sync.ts";
import { collectTrustedPeerProjectRoles, collectWorkspaceFlowSnapshots, persistSecondaryProject, readHubProjectsMap, resolveHubProjectsFilePath, type HubFlowSummary } from "./hub-helpers.ts";
import type { HostUserReply } from "./turn-origin.ts";
import { evaluateWorkspaceTrust, grantProjectTrust, resolveTrustedProjectsFilePath, revokeProjectTrust } from "./trust.ts";
import { createManagedWorkspace, type ManagedWorkspace } from "./workspace.ts";

export { computeSettlementKey, resolveHubProjectsFilePath, type HubFlowSummary };

export interface HubOptions {
  globalRolesDir?: string; builtinRolesDir?: string; pluginLockPath?: string;
  remoteWaitTimeoutMs?: number;
  runnerFactory?: (pi: any, ctx: any) => RoleSessionRunner;
}

export interface PendingWakeup {
  flowId: string; settlementKey: string; recipientSessionId: string; status: string; historicalReport?: string;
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
  setForegroundTurnActive(active: boolean, sessionId?: string): void;
  flushPendingWakeups(ctx?: any): void;
  replayUndeliveredSettlements(ctx: any, originWs?: ManagedWorkspace): number;
  watchRemoteFlowSettlement(targetWs: ManagedWorkspace, flowId: string, sessionId: string, minRev: number, originWs: ManagedWorkspace, ctx: any): void;
  waitingUserTurn(flowId: string, ctx?: any, target?: { ws: ManagedWorkspace; questionIssuedAt?: string }): { blocked: boolean; reply: HostUserReply | undefined };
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
  shutdownAll(ctx?: any): Promise<void>;
}

function assertExistingDir(targetCwd: string): void {
  let isDir = false;
  try { isDir = existsSync(targetCwd) && statSync(targetCwd).isDirectory(); } catch { isDir = false; }
  if (!isDir) throw new Error(`Target project directory does not exist: ${targetCwd}`);
}

export function createWorkspaceHub(pi: any, options: HubOptions = {}): WorkspaceHub {
  const workspaces = new Map<string, ManagedWorkspace>(), hydratedRoots = new Set<string>();
  const inputSync = new FlowInputSyncCoordinator();
  const outbox = createHubOutbox(pi, () => hub);
  const { pendingWakeups, onBackgroundFlowSettled } = outbox;
  const hubProjectsPath = resolveHubProjectsFilePath(options), trustStorePath = resolveTrustedProjectsFilePath(options);
  let primaryCwd = path.resolve(pi?.cwd ?? process.cwd());
  let lastReconcileAtMs = 0;

  const evaluateTrustFor = (targetCwd: string, ctx?: any) => evaluateWorkspaceTrust({ targetCwd, originCwd: primaryCwd, ctx, trustStorePath });
  const reconcileAllStores = (force = false): void => {
    const now = Date.now();
    if (!force && now - lastReconcileAtMs < 1_000) return;
    lastReconcileAtMs = now;
    for (const ws of workspaces.values()) {
      if (!ws.store.isClosed()) {
        try { reconcileJobs(ws.store, !force); } catch (err) { recordDiagnostic("hub:reconcile", "Failed to reconcile jobs", { cwd: ws.cwd, error: err }); }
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

  const ensureWorkspace = (cwd: string, effectiveCtx: any): ManagedWorkspace => {
    const trustEval = evaluateTrustFor(cwd, effectiveCtx), existing = workspaces.get(cwd);
    if (existing) {
      if (existing.isTrusted !== trustEval.trusted) existing.refresh(effectiveCtx);
      else { existing.trustNotice = trustEval.trustNotice; existing.reloadSettings(effectiveCtx); }
      return existing;
    }
    const created = createManagedWorkspace(pi, cwd, trustEval, options, {
      registerSyncWait: handle => inputSync.registerSyncWait(handle),
      flowSummaries: () => hub.getAllFlowSummaries(),
      syncGlobalUi: (c, ws) => hub.syncGlobalUi(c, ws), getActiveTargets, onBackgroundFlowSettled, evaluateTrust: evaluateTrustFor,
    }, effectiveCtx);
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
    setForegroundTurnActive: outbox.setForegroundTurnActive,
    flushPendingWakeups: outbox.flushPendingWakeups,
    replayUndeliveredSettlements: outbox.replayUndeliveredSettlements,
    watchRemoteFlowSettlement: outbox.watchRemoteFlowSettlement,
    isSelfResumeBlockedDuringWakeup: outbox.isSelfResumeBlockedDuringWakeup,
    waitingUserTurn: outbox.waitingUserTurn,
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
        audit: fid => {
          if (w.store.isClosed()) throw new Error("项目存储已关闭");
          return auditDecisionTrail(w.cwd, fid, w.store);
        },
        pauseActive: async (ctx, id) => {
          const res = await executePauseFlow(hub, w, { flowId: id, cwd: w.cwd, message: "Paused from /flow" }, ctx);
          return { paused: res.paused, ...(res.reason ? { reason: res.reason } : {}) };
        },
        resumeFlow: async (ctx, id, expectedVersion) => {
          const cp = !w.store.isClosed() ? w.store.getFlowCheckpoint(id) : null;
          const version = expectedVersion ?? cp?.stateVersion;
          const res = await resumeFlow({
            hub, originWs: w, ctx, activeRole: null,
            source: { kind: "drawer", version },
            params: { cwd: w.cwd, flowId: id },
            toolResult: (value) => value,
          }) as Record<string, unknown>;
          if (res?.resumed === true) return { resumed: true, message: `▶ 已续跑 ${id}（后台执行中）` };
          return { resumed: false, message: String(res?.error ?? res?.reason ?? "未能确认续跑，请查看任务状态") };
        },
        cancelActive: async (ctx, id, activeRun) => {
          const local = w.room.getSnapshot();
          const cp = !w.store.isClosed() && w.store.getFlowCheckpoint(id);
          if (!cp || cp.status !== "running" || !cp.leaseToken || cp.leaseToken !== w.room.publicationRunnerToken
              || local.flowId !== id || !w.room.hasActiveLeaseOwnership() || w.room.getAbortSignal() !== activeRun
              || activeRun.aborted) throw new Error("任务执行权或运行实例已变化，请重新确认。");
          const res = await executeCancelFlow(hub, w, { flowId: id, cwd: w.cwd }, ctx);
          return res.cancelled || Boolean(activeRun.aborted);
        },
        cancelFlowById: (fid, guard) => {
          if (w.store.isClosed()) return { cancelled: false, reason: "Store closed." };
          const tx = w.store.cancelFlowCheckpoint(fid, undefined, guard, cp => cleanupCancelledFlow(w.cwd, cp));
          if (tx.cancelled && tx.checkpoint) {
            void w.disposeFlowSessions?.(fid);
            if (!w.room.isRunning() && w.room.getSnapshot().flowId === fid) w.room.syncFromCheckpoint(tx.checkpoint);
            for (const p of w.store.listOpenPendingFlowInputs(fid)) {
              w.store.resolvePendingFlowInput(fid, { sessionId: p.sessionId, inputId: p.inputId, classification: "cancel" });
            }
          }
          return tx;
        },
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
      for (const ws of workspaces.values()) if (!ws.store.isClosed()) runningJobs.push(...ws.store.listJobs("running"), ...ws.store.listJobs("cancelling"));
      for (const j of runningJobs) lines.push(`[job ${j.jobId}] cwd=${j.cwd} status=${j.status} pid=${j.pid} cmd=${JSON.stringify(j.command)}`);
      return lines;
    },
    syncGlobalUi(ctx: any, originWs?: ManagedWorkspace): void {
      reconcileAllStores();
      const fgWs = originWs ?? hub.getWorkspace(ctx), role = fgWs.getActiveRole(ctx), summaries = hub.getAllFlowSummaries();
      const runningFlows = summaries.filter((s) => s.status === "running"), waitingFlows = summaries.filter((s) => s.status === "waiting_input");
      const runningJobs: BackgroundJob[] = [];
      for (const ws of workspaces.values()) if (!ws.store.isClosed()) runningJobs.push(...ws.store.listJobs("running"), ...ws.store.listJobs("cancelling"));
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
      outbox.dispose(); inputSync.disposeAll();
      for (const ws of workspaces.values()) {
        void ws.disposeFlowSessions?.();
        try { ws.room.dispose(); } catch (err) { recordDiagnostic("hub:dispose", "Room dispose error", { cwd: ws.cwd, error: err }); }
        try { ws.store.close(); } catch (err) { recordDiagnostic("hub:dispose", "Store close error", { cwd: ws.cwd, error: err }); }
        ws.trackers.clear(); ws.baselines.clear();
      }
      workspaces.clear(); hydratedRoots.clear();
    },
    async shutdownAll(ctx?: any): Promise<void> {
      await outbox.finishReceipts(ctx);
      outbox.dispose(); inputSync.disposeAll();
      const list = [...workspaces.values()];
      workspaces.clear(); hydratedRoots.clear();
      await Promise.allSettled(list.map((ws) => ws.shutdown()));
    },
  };
  return hub;
}
