import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { diffSnapshots, snapshotWorkspace } from "../core/fs.ts";
import { canRoleDispatch, isInternalRole } from "../core/policy.ts";
import { loadEnhanceSettings, resolveDefaultGlobalRolesDir } from "../core/settings.ts";
import type { BackgroundJob, HandoffEnvelope, Mandate } from "../core/types.ts";
import { createAndVerifyHandoff } from "../flow/handoff.ts";
import type { RoleSessionRunner } from "../flow/orchestrator.ts";
import { isCheckpointResumable, snapshotFromCheckpoint, type FlowRoomSnapshot } from "../flow/state.ts";
import { reconcileJobs } from "../jobs/runner.ts";
import type { TrustedPeerRoleGroup } from "../roles/conditioning.ts";
import type { FlowMonitorTarget } from "../ui/flow-room.ts";
import {
  collectTrustedPeerProjectRoles,
  formatFlowEventReport,
  persistSecondaryProject,
  readHubProjectsMap,
  resolveHubProjectsFilePath,
  toFlowSummary,
  type HubFlowSummary,
} from "./hub-helpers.ts";
import { evaluateWorkspaceTrust, grantProjectTrust, resolveTrustedProjectsFilePath, revokeProjectTrust } from "./trust.ts";
import { createManagedWorkspace, type BackgroundFlowSettlement, type ManagedWorkspace } from "./workspace.ts";

export { resolveHubProjectsFilePath, type HubFlowSummary };

export interface HubOptions {
  globalRolesDir?: string; builtinRolesDir?: string; pluginLockPath?: string;
  runnerFactory?: (pi: any, ctx: any) => RoleSessionRunner;
}

export interface PendingWakeup {
  flowId: string; settlementKey: string; targetWs: ManagedWorkspace; originWs: ManagedWorkspace; ctx: any; report: string;
}

export interface WorkspaceHub {
  readonly pendingWakeups: Map<string, PendingWakeup>;
  getWorkspace(ctxOrCwd: any, hostCtx?: any): ManagedWorkspace;
  resolveTargetWorkspace(originWs: ManagedWorkspace, rawCwd: string | undefined, ctx: any): ManagedWorkspace;
  grantProjectTrust(rawCwd: string | undefined, originWs: ManagedWorkspace, ctx: any): ManagedWorkspace;
  revokeProjectTrust(rawCwd: string | undefined, originWs: ManagedWorkspace, ctx: any): ManagedWorkspace;
  findWorkspaceByFlowId(flowId: string, ctx?: any): ManagedWorkspace | undefined;
  findWorkspaceByJobId(jobId: string): ManagedWorkspace | undefined;
  resolveFlowWorkspace(originWs: ManagedWorkspace, params: { flowId?: string; cwd?: string }, ctx: any, predicate?: (ws: ManagedWorkspace) => boolean): ManagedWorkspace;
  seedLocalChangesHandoff(ws: ManagedWorkspace, sid: string, mandate: Mandate, firstRoleId: string): HandoffEnvelope | null;
  markFlowSnapshotObserved(ws: ManagedWorkspace, flowId?: string): void;
  markAllSettledFlowsObserved(): void;
  setForegroundTurnActive(active: boolean): void;
  flushPendingWakeups(ctx?: any): void;
  replayUndeliveredSettlements(ctx: any, originWs?: ManagedWorkspace): number;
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
}

export function computeSettlementKey(snap: Pick<FlowRoomSnapshot, "flowId" | "status" | "stages" | "graphSnapshot" | "reason">): string | null {
  if (!snap.flowId || snap.status === "idle" || snap.status === "running") return null;
  const waitSig = snap.status === "waiting_input" && snap.graphSnapshot?.nodes?.length
    ? snap.graphSnapshot.nodes.filter((n) => n.status === "waiting_input").map((n) => `${n.nodeId}@${n.activeStageId ?? n.attempt}`).join(",")
    : "";
  const extra = waitSig || (snap.status === "waiting_input" ? (snap.reason ?? "") : (snap.graphSnapshot?.mergedCommitSha ?? ""));
  return `${snap.flowId}:${snap.status}:${snap.stages.length}${extra ? `:${extra}` : ""}`;
}

const FLOW_PRIORITY: Record<string, number> = { waiting_input: 0, running: 1, interrupted: 2, blocked: 2, failed: 2, violation: 2, completed: 3, cancelled: 3, idle: 4 };

function assertExistingDir(targetCwd: string): void {
  let isDir = false;
  try { isDir = existsSync(targetCwd) && statSync(targetCwd).isDirectory(); } catch { isDir = false; }
  if (!isDir) throw new Error(`Target project directory does not exist: ${targetCwd}`);
}

function countBranchUserMessages(ctx: any): number | null {
  const fn = ctx?.sessionManager?.getBranch ?? ctx?.sessionManager?.getEntries;
  if (typeof fn !== "function") return null;
  try {
    const entries: any[] = fn.call(ctx.sessionManager) ?? [];
    let count = 0;
    for (const e of entries) if (e?.type === "message" && e?.message?.role === "user") count += 1;
    return count;
  } catch { return null; }
}

export function createWorkspaceHub(pi: any, options: HubOptions = {}): WorkspaceHub {
  const workspaces = new Map<string, ManagedWorkspace>(), hydratedRoots = new Set<string>();
  const lastReportedKeys = new Map<string, string>(), pendingWakeups = new Map<string, PendingWakeup>();
  const waitingWakeupUserCounts = new Map<string, number>();
  const hubProjectsPath = resolveHubProjectsFilePath(options), trustStorePath = resolveTrustedProjectsFilePath(options);
  let primaryCwd = path.resolve(pi?.cwd ?? process.cwd()), foregroundTurnActive = false;
  let wakeupTimer: ReturnType<typeof setTimeout> | null = null;

  const clearWakeupTimer = (): void => { if (wakeupTimer !== null) { clearTimeout(wakeupTimer); wakeupTimer = null; } };
  const evaluateTrustFor = (targetCwd: string, ctx?: any) => evaluateWorkspaceTrust({ targetCwd, originCwd: primaryCwd, ctx, trustStorePath });
  const reconcileAllStores = (): void => {
    for (const ws of workspaces.values()) if (!ws.store.isClosed()) { try { reconcileJobs(ws.store); } catch {} }
  };
  const getEffectiveSnapshotFor = (ws: ManagedWorkspace): FlowRoomSnapshot => {
    if (ws.room.hasActiveLeaseOwnership()) return ws.room.getSnapshot();
    if (!ws.store.isClosed()) {
      const cps = ws.store.listFlowCheckpoints(12).map((raw) => (raw.status === "running" ? (ws.store.reclaimDeadCheckpoint(raw.flowId) ?? raw) : raw));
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

  const scheduleFallbackFlush = (delayMs?: number): void => {
    clearWakeupTimer();
    const ms = delayMs ?? (foregroundTurnActive ? 30_000 : 30);
    wakeupTimer = setTimeout(() => {
      wakeupTimer = null;
      if (foregroundTurnActive && delayMs !== undefined && delayMs < 1_000) {
        scheduleFallbackFlush(30_000);
        return;
      }
      hub.flushPendingWakeups();
    }, ms);
    wakeupTimer.unref?.();
  };

  const emitEventMessage = (content: string, originWs: ManagedWorkspace, ctx: any): boolean => {
    if (typeof pi?.sendMessage !== "function") return false;
    const shouldWake = Boolean(ctx?.hasUI && canRoleDispatch(originWs.getActiveRole(ctx)));
    try {
      pi.sendMessage({ customType: "omp-enhance-flow-event", content, display: false, excludeFromContext: false }, { triggerTurn: shouldWake, deliverAs: "followUp" });
      return true;
    } catch { return false; }
  };

  const onBackgroundFlowSettled = (settlement: BackgroundFlowSettlement): void => {
    if (typeof pi?.sendMessage !== "function") return;
    const snap = settlement.targetWs.room.getSnapshot();
    const status = settlement.error ? "failed" : (settlement.result?.status ?? snap.status);
    const key = computeSettlementKey(snap) ?? `${settlement.flowId}:${status}:${snap.stages.length}`;
    if (lastReportedKeys.get(settlement.flowId) === key) return;
    const report = formatFlowEventReport(settlement);
    const originSid = settlement.originWs.getSessionId(settlement.ctx);
    if (!settlement.targetWs.store.isClosed()) {
      try { settlement.targetWs.store.recordFlowSettlementOutbox(settlement.flowId, key, report, originSid); } catch {}
    }
    if (status === "waiting_input") { const uc = countBranchUserMessages(settlement.ctx); if (uc !== null) waitingWakeupUserCounts.set(settlement.flowId, uc); }
    else waitingWakeupUserCounts.delete(settlement.flowId);
    pendingWakeups.set(settlement.flowId, {
      flowId: settlement.flowId, settlementKey: key, targetWs: settlement.targetWs, originWs: settlement.originWs, ctx: settlement.ctx, report,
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
      else { existing.trustNotice = trustEval.trustNotice; existing.settings = loadEnhanceSettings({ cwd, pluginLockPath: options.pluginLockPath, isProjectTrusted: existing.isTrusted }); }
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
    markFlowSnapshotObserved(ws, flowId): void {
      const ownsLive = ws.room.hasActiveLeaseOwnership(), targetId = flowId ?? ws.room.getSnapshot().flowId;
      const cp = targetId && (!ownsLive || ws.room.getSnapshot().flowId !== targetId) && !ws.store.isClosed() ? ws.store.getFlowCheckpoint(targetId) : null;
      const snap = cp ? snapshotFromCheckpoint(cp, ws.cwd) : ws.room.getSnapshot();
      const key = computeSettlementKey(snap);
      if (!key || !snap.flowId) return;
      lastReportedKeys.set(snap.flowId, key);
      if (!ws.store.isClosed()) { try { ws.store.markFlowSettlementDelivered(snap.flowId, key); } catch {} }
      if (pendingWakeups.get(snap.flowId)?.settlementKey === key) { pendingWakeups.delete(snap.flowId); if (pendingWakeups.size === 0) clearWakeupTimer(); }
    },
    markAllSettledFlowsObserved(): void { for (const ws of workspaces.values()) hub.markFlowSnapshotObserved(ws); },
    setForegroundTurnActive(active): void { foregroundTurnActive = active; },
    flushPendingWakeups(ctx): void {
      clearWakeupTimer();
      if (pendingWakeups.size === 0) return;
      const items = [...pendingWakeups.values()].filter((it) => lastReportedKeys.get(it.flowId) !== it.settlementKey);
      if (items.length === 0) { pendingWakeups.clear(); return; }
      const sent = emitEventMessage(items.map((it) => it.report).join("\n\n---\n\n"), items[0]!.originWs, ctx ?? items[0]!.ctx);
      if (!sent) return;
      for (const item of items) {
        pendingWakeups.delete(item.flowId);
        lastReportedKeys.set(item.flowId, item.settlementKey);
        if (!item.targetWs.store.isClosed()) {
          try { item.targetWs.store.markFlowSettlementDelivered(item.flowId, item.settlementKey); } catch {}
        }
      }
    },
    replayUndeliveredSettlements(ctx, originWs): number {
      const fgWs = originWs ?? hub.getWorkspace(ctx);
      const curSid = fgWs.getSessionId(ctx);
      const targets = hub.hydrateTrackedWorkspaces(fgWs, ctx);
      const due: Array<{ ws: ManagedWorkspace; flowId: string; settlementKey: string; report: string }> = [];
      for (const ws of targets) {
        if (ws.store.isClosed()) continue;
        for (const rec of ws.store.listUndeliveredSettlements(curSid)) {
          if (lastReportedKeys.get(rec.flowId) === rec.settlementKey || pendingWakeups.has(rec.flowId)) continue;
          due.push({ ws, flowId: rec.flowId, settlementKey: rec.settlementKey, report: rec.report });
        }
      }
      if (due.length === 0) return 0;
      const sent = emitEventMessage(due.map((d) => d.report).join("\n\n---\n\n"), fgWs, ctx);
      if (!sent) return 0;
      for (const d of due) {
        lastReportedKeys.set(d.flowId, d.settlementKey);
        try { d.ws.store.markFlowSettlementDelivered(d.flowId, d.settlementKey); } catch {}
      }
      return due.length;
    },
    isSelfResumeBlockedDuringWakeup(flowId, ctx): boolean {
      const recorded = waitingWakeupUserCounts.get(flowId);
      if (recorded === undefined) return false;
      const cur = countBranchUserMessages(ctx);
      if (cur === null || cur > recorded) { waitingWakeupUserCounts.delete(flowId); return false; }
      return true;
    },
    hydrateTrackedWorkspaces(originWs, ctx): ManagedWorkspace[] {
      hydrateTrackedProjectsFor(primaryCwd, ctx, true);
      if (originWs.cwd !== primaryCwd) hydrateTrackedProjectsFor(originWs.cwd, ctx, true);
      return [...workspaces.values()];
    },
    collectTrustedPeerRoles(originWs, ctx): TrustedPeerRoleGroup[] {
      hub.hydrateTrackedWorkspaces(originWs, ctx);
      return collectTrustedPeerProjectRoles({
        workspaces,
        originWs,
        trustStorePath,
        evaluateTrust: evaluateTrustFor,
        globalRolesDir: options.globalRolesDir ?? resolveDefaultGlobalRolesDir(),
        builtinRolesDir: options.builtinRolesDir,
        ctx,
      });
    },
    listWorkspaces: () => [...workspaces.values()],
    getEffectiveSnapshot: getEffectiveSnapshotFor,
    getMonitorTargets(primaryWs?: ManagedWorkspace): FlowMonitorTarget[] {
      if (primaryWs) hydrateTrackedProjectsFor(primaryWs.cwd, undefined);
      const ordered = primaryWs ? [primaryWs, ...[...workspaces.values()].filter((w) => w.cwd !== primaryWs.cwd)] : [...workspaces.values()];
      return ordered.map((w) => ({ cwd: w.cwd, room: w.room, getSnapshot: () => getEffectiveSnapshotFor(w) }));
    },
    getAllFlowSummaries(): HubFlowSummary[] {
      const out: HubFlowSummary[] = [], seen = new Set<string>();
      for (const ws of workspaces.values()) {
        let emittedForWs = 0;
        const roomSnap = ws.room.getSnapshot();
        if (ws.room.hasActiveLeaseOwnership() && roomSnap.flowId) {
          out.push(toFlowSummary(ws.cwd, roomSnap, ws.room.isResumable()));
          seen.add(roomSnap.flowId); emittedForWs += 1;
        }
        const recentCps = !ws.store.isClosed() ? ws.store.listFlowCheckpoints(20) : [];
        const openCps = !ws.store.isClosed() ? ws.store.listOpenActionableCheckpoints() : [];
        const mergedCps = [...recentCps];
        const cpSeen = new Set(recentCps.map((c) => c.flowId));
        for (const ocp of openCps) {
          if (!cpSeen.has(ocp.flowId)) { cpSeen.add(ocp.flowId); mergedCps.push(ocp); }
        }
        const parsedCps = mergedCps.map((rawCp) => {
          const cp = rawCp.status === "running" ? (ws.store.reclaimDeadCheckpoint(rawCp.flowId) ?? rawCp) : rawCp;
          const snap = snapshotFromCheckpoint(cp, ws.cwd);
          const effSnap = cp.status === "running" ? { ...snap, remoteOwnerPid: cp.ownerPid ?? process.pid } : snap;
          return { cp, summary: toFlowSummary(ws.cwd, effSnap, isCheckpointResumable(cp)) };
        });
        const sourceByFlow = new Map<string, string>();
        for (const { summary } of parsedCps) {
          if (summary.flowId && summary.verifiedSourceFlowId) sourceByFlow.set(summary.flowId, summary.verifiedSourceFlowId);
        }
        const closedSourceFlowIds = new Set<string>();
        for (const { summary } of parsedCps) {
          if (summary.status === "completed" && summary.verifiedSourceFlowId) {
            let cur: string | undefined = summary.verifiedSourceFlowId;
            while (cur && !closedSourceFlowIds.has(cur)) {
              closedSourceFlowIds.add(cur);
              cur = sourceByFlow.get(cur);
            }
          }
        }
        for (const { cp, summary } of parsedCps) {
          if (seen.has(cp.flowId)) continue;
          const isOpenFollowUp = summary.status === "completed"
            && summary.deliveryState === "pending_verification"
            && !closedSourceFlowIds.has(cp.flowId);
          const actionable = cp.status === "running" || cp.status === "waiting_input" || cp.status === "interrupted" || isOpenFollowUp;
          if (emittedForWs === 0 || actionable) {
            out.push(isOpenFollowUp ? { ...summary, pendingFollowUp: true } : summary);
            seen.add(cp.flowId); emittedForWs += 1;
          }
        }
        if (emittedForWs === 0) out.push(toFlowSummary(ws.cwd, roomSnap, ws.room.isResumable()));
      }
      return out.sort((a, b) => (FLOW_PRIORITY[a.status] ?? 9) - (FLOW_PRIORITY[b.status] ?? 9));
    },
    getAllJobs(status?: BackgroundJob["status"]): BackgroundJob[] {
      reconcileAllStores();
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
        lines.push(`[flow ${s.flowId}] cwd=${s.cwd} status=${s.status} chain=${s.roleChain.join("->")} stage=${s.currentIndex + 1}/${Math.max(1, s.roleChain.length)} goal=${JSON.stringify(s.goal)}${qHint}`);
      }
      for (const j of hub.getAllRunningJobs()) lines.push(`[job ${j.jobId}] cwd=${j.cwd} status=${j.status} pid=${j.pid} cmd=${JSON.stringify(j.command)}`);
      return lines;
    },
    syncGlobalUi(ctx: any, originWs?: ManagedWorkspace): void {
      reconcileAllStores();
      const fgWs = originWs ?? hub.getWorkspace(ctx), role = fgWs.getActiveRole(ctx), summaries = hub.getAllFlowSummaries();
      const runningFlows = summaries.filter((s) => s.status === "running"), waitingFlows = summaries.filter((s) => s.status === "waiting_input");
      const runningJobs = hub.getAllRunningJobs();
      if (!role && runningFlows.length === 0 && waitingFlows.length === 0 && runningJobs.length === 0) {
        try { ctx?.ui?.setStatus?.("omp-enhance", undefined); } catch {}
        try { ctx?.ui?.setWidget?.("omp-enhance-flow", undefined); } catch {}
        return;
      }
      if (!fgWs.settings.showStatusBar) { try { ctx?.ui?.setStatus?.("omp-enhance", undefined); } catch {} return; }
      const rolePart = role ? `enhance:${role.id}${role.model ? ` (${role.model})` : ""}` : "enhance:bg";
      const flowPart = runningFlows.length === 1 ? ` · flow:${runningFlows[0]!.roleChain.join("→")}` : runningFlows.length > 1 ? ` · flows:${runningFlows.length} running` : "";
      const waitPart = waitingFlows.length > 0 ? ` · waiting_input:${waitingFlows.length}` : "";
      const jobPart = runningJobs.length > 0 ? ` · jobs:${runningJobs.length}` : "";
      try { ctx?.ui?.setStatus?.("omp-enhance", `${rolePart}${flowPart}${waitPart}${jobPart}`); } catch {}
    },
    disposeAll(): void {
      clearWakeupTimer(); pendingWakeups.clear(); foregroundTurnActive = false;
      for (const ws of workspaces.values()) {
        try { ws.room.dispose(); } catch {} try { ws.store.close(); } catch {}
        ws.trackers.clear(); ws.baselines.clear();
      }
      workspaces.clear(); hydratedRoots.clear();
    },
  };
  return hub;
}
