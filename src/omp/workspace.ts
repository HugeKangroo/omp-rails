import path from "node:path";
import { reviewPolicyDefaults } from "./flow-runtime-policy.ts";
import { hostTrust, modelSettingsReader, type OmpHostContext } from "./host-adapter.ts";
import { openSyncWait, type RegisterSyncWait, type SyncWaitHandle } from "./flow-input-sync.ts";
import { recordDiagnostic, runWithDiagnostic } from "../core/diagnostics.ts";
import { loadProjectDocSyncRules, type DocSyncRule } from "../core/doc-drift.ts";
import { canRoleDispatch, isCompanionTool, isInternalRole, resolveRoleActiveTools } from "../core/policy.ts";
import { extractModelSpecThinking, loadEnhanceSettingsWithSources, resolveDefaultGlobalRolesDir, resolveDefaultRoleId, resolveEffectiveRoleModelSpec, resolveModelSpec, type EnhanceSettingsWithSources } from "../core/settings.ts";
import { EnhanceStore, type SettlementOutboxSeed } from "../core/store.ts";
import { markMachineStateInterrupted } from "../core/store-schema.ts";
import type { EnhanceSettings, FlowGraphPatch, FlowGraphSpec, FlowRunResult, GraphValidationResult, HandoffEnvelope, Mandate, RoleSpec, VerificationCheckItem } from "../core/types.ts";
import { PENDING_INPUT_HOLD_PREFIX } from "../flow/board.ts";
import { executeFlowGraph, type LivePatchHandler, type LivePatchResult } from "../flow/executor.ts";
import { compileLinearChain, validateFlowGraph } from "../flow/graph.ts";
import { createInitialFlowState } from "../flow/machine.ts";
import { runDomainStagePrepare } from "../flow/domain-verifiers.ts";
import type { RoleSessionRunner, RoleSupervisorConfig } from "../flow/orchestrator.ts";
import { type ConfirmedResume, FlowRoomManager, isCheckpointResumable, snapshotFromCheckpoint } from "../flow/state.ts";
import { SessionTrackerRegistry } from "../flow/tracker.ts";
import { migrateLegacySubStateMachine } from "../flow/workflow.ts";
import { createGitWorktreeManager, isGitRepo } from "../flow/worktree.ts";
import { discoverRolesWithDiagnostics } from "../roles/loader.ts";
import { createFlowRoomUiAdapter, type FlowMonitorTarget } from "../ui/flow-room.ts";
import { isHostSubagentSession, settleManagedFlowOutcome } from "./flow-delivery.ts";
import { emitWorkspaceMessage } from "./hub-helpers.ts";
import { createOmpRoleSessionRunner, createOmpSupervisorInspector } from "./session.ts";
import { readCheckpointMachine } from "./budget-authority.ts";
import { replayProxyNotices } from "./proxy-answer.ts";
import { inspectRecoveryWorkspace } from "../flow/swarm-workspace.ts";
import { FlowSessionPool } from "./session-pool.ts";
import { sameProjectPath, type TrustEvaluation } from "./trust.ts";

export interface EmitMessageOptions { excludeFromContext?: boolean; cmdOutText?: string }
export interface WorkspaceRuntime {
  cwd: string; globalRolesDir: string; builtinRolesDir?: string; isTrusted: boolean; trustNotice?: string;
  store: EnhanceStore; trackers: SessionTrackerRegistry; room: FlowRoomManager; roles: Map<string, RoleSpec>; settings: EnhanceSettings; settingSources?: EnhanceSettingsWithSources["sources"];
  replayProxyNotices(ctx: any): void;
  getSessionId(ctx: any): string; getSessionRoleId(ctx: any): string | null; getActiveRole(ctx: any): RoleSpec | null;
  applyActiveRole(roleId: string | null, ctx: any, persistToSession?: boolean): Promise<void>;
  refresh(ctx?: any): Map<string, RoleSpec>; reloadSettings(ctx?: any): EnhanceSettings;
  syncActiveRole(ctx: any): Promise<void>; syncStatusBar(ctx: any): void;
  runnerFor(ctx: any): RoleSessionRunner; supervisorFor(ctx: any): RoleSupervisorConfig | undefined;
  emitMessage(ctx: any, text: string, options?: EmitMessageOptions): void;
  patchActiveFlow?(expectedFlowId: string, patch: FlowGraphPatch, patchRoles?: ReadonlyMap<string, RoleSpec>): Promise<LivePatchResult>;
  startManagedFlow(input: {
    ctx: any; originWs?: ManagedWorkspace; flowId?: string; roles: RoleSpec[]; mandate: Mandate; initialHandoff: HandoffEnvelope | null;
    maxRepairRounds: number; background: boolean; initiatorText?: string; signal?: AbortSignal; graphSpec?: FlowGraphSpec;
    graphValidation?: GraphValidationResult; verifiedSourceFlowId?: string; inheritedVerificationChecks?: VerificationCheckItem[];
    registerSyncWait?: RegisterSyncWait;
  }): Promise<{ started: true; flowId: string; cwd: string; background: true; status: "running"; roleChain: string[]; goal: string } | FlowRunResult | Record<string, unknown>>;
  resumeManagedFlow(
    ctx: any, background: boolean, signal?: AbortSignal, originWs?: ManagedWorkspace, targetFlowId?: string,
    opts?: {
      confirmed?: ConfirmedResume; pendingReply?: { sessionId: string; inputId: string }; targetNodeId?: string; replyText?: string;
      waitingConsumedTurnKey?: string | null; roleReplySteerIds?: string[]; preExistingWaitingIds?: string[]; onResumed?: () => void;
    },
  ): Promise<{ resumed: true; flowId: string; cwd: string; startIndex: number; background: true; status: "running"; roleChain: string[] } | FlowRunResult | Record<string, unknown>>;
}
export interface BackgroundFlowSettlement {
  alreadyPersistedOutboxKey?: string; seed?: SettlementOutboxSeed; committedVersion?: number;
  targetWs: ManagedWorkspace; originWs: ManagedWorkspace; ctx: any; flowId: string; mandate: Mandate; roleChain: string[]; result?: FlowRunResult; error?: unknown;
}
export interface WorkspaceHubHooks {
  registerSyncWait?: (handle: SyncWaitHandle) => () => void;
  flowSummaries?: () => readonly { status: string; flowId?: string | null }[];
  syncGlobalUi?: (ctx: any, ws: ManagedWorkspace) => void; getActiveTargets?: () => readonly FlowMonitorTarget[];
  onBackgroundFlowSettled?: (settlement: BackgroundFlowSettlement) => void; evaluateTrust?: (targetCwd: string, ctx?: any) => TrustEvaluation;
}

export const sessionKey = (ctx: any): string => ctx?.sessionManager?.getSessionId?.() ?? ctx?.sessionManager?.getSessionFile?.() ?? "__default__";
export const isProjectTrusted = (ctx: any, targetCwd?: string): boolean =>
  hostTrust(ctx, path.resolve(targetCwd ?? ctx?.cwd ?? "."), !targetCwd || Boolean(ctx?.cwd && sameProjectPath(targetCwd, ctx.cwd)));
const combineAbortSignals = (a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined => a && b ? AbortSignal.any([a, b]) : (a ?? b);
export { isHostSubagentSession };
export const defaultRoleId = (roles: Map<string, RoleSpec>, settings: EnhanceSettings, ctx?: any, onWarning?: (w: string) => void): string | null =>
  isHostSubagentSession(ctx) ? null : resolveDefaultRoleId(roles, settings, onWarning);
const roleOverrideSig = (role: RoleSpec | null, settings?: EnhanceSettings): string =>
  role ? JSON.stringify([role.id, role.source, resolveEffectiveRoleModelSpec(role, settings) ?? null, role.thinking ?? null, role.permissions, role.workflow?.phases.map((p) => p.id) ?? null]) : "off";

export function readSessionRoleOverride(ctx: any, roles: ReadonlyMap<string, RoleSpec>): { found: boolean; roleId: string | null } {
  const entries: any[] = ctx?.sessionManager?.getBranch?.() ?? ctx?.sessionManager?.getEntries?.() ?? [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.type === "custom" && e?.customType === "omp-enhance-role") {
      const id = e?.data?.roleId;
      if (id === null) return { found: true, roleId: null };
      const role = typeof id === "string" ? roles.get(id) : undefined;
      return role && !isInternalRole(role) ? { found: true, roleId: role.id } : { found: false, roleId: null };
    }
  }
  return { found: false, roleId: null };
}

export function branchOverrideSignature(ctx: any): string {
  const entries: any[] = ctx?.sessionManager?.getBranch?.() ?? ctx?.sessionManager?.getEntries?.() ?? [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.type === "custom" && e?.customType === "omp-enhance-role") {
      const id = e?.data?.roleId, entryId = typeof e?.id === "string" ? e.id : String(i);
      return `override:${entryId}:${id === null ? "off" : String(id ?? "")}`;
    }
  }
  return "none";
}

const bindCtxToCwd = (ctx: any, cwd: string): any =>
  ctx && typeof ctx === "object" && ctx.cwd !== cwd ? Object.create(ctx, { cwd: { value: cwd, enumerable: true } }) : (ctx ?? { cwd });

import { SessionBaselineManager } from "./session-baseline.ts";
export { SessionBaselineManager };

export { emitWorkspaceMessage as emitMessage };

export interface ManagedWorkspace extends WorkspaceRuntime {
  readDocSyncRules(): DocSyncRule[] | undefined;
  roleDiagnostics?: ReturnType<typeof discoverRolesWithDiagnostics>["diagnostics"];
  rolesBySession: Map<string, string | null>; baselines: SessionBaselineManager;
  lastSessionId?: string; lastBranchOverrideSig?: string; lastAppliedRoleSig?: string;
  syncSessionLifecycle(ctx: any): Promise<void>;
  disposeFlowSessions(flowId?: string): Promise<void>;
  shutdown(): Promise<void>;
}

export function createManagedWorkspace(
  pi: any, cwd: string, initialTrust: boolean | TrustEvaluation,
  options: { globalRolesDir?: string; builtinRolesDir?: string; pluginLockPath?: string; runnerFactory?: (pi: any, ctx: any) => RoleSessionRunner },
  hooks?: WorkspaceHubHooks, initialHostContext?: OmpHostContext,
): ManagedWorkspace {
  const resolveGlobalDir = () => options.globalRolesDir ?? resolveDefaultGlobalRolesDir();
  const initTrusted = typeof initialTrust === "boolean" ? initialTrust : initialTrust.trusted;
  const initNotice = typeof initialTrust === "boolean" ? undefined : initialTrust.trustNotice;
  const seenWarnings = new Set<string>();
  const warnOnce = (ctxForWarn?: any, diagnosticScope?: string) => (warning: string): void => {
    const key = diagnosticScope ? `${diagnosticScope}:${warning}` : warning;
    if (seenWarnings.has(key)) return;
    seenWarnings.add(key);
    if (diagnosticScope) recordDiagnostic(diagnosticScope, warning, { cwd });
    else runWithDiagnostic("workspace:notify", warning, () => ctxForWarn?.ui?.notify?.(warning, "warning"), cwd);
  };
  let hostContext = initialHostContext;
  const evaluateTrust = (c?: OmpHostContext) => hooks?.evaluateTrust?.(cwd, c)
    ?? { trusted: c === undefined ? ws.isTrusted : isProjectTrusted(c, cwd), trustNotice: undefined };
  const warnDocRule = warnOnce(undefined, "workspace:doc_sync_rules");
  const { roles, diagnostics: roleDiagnostics } = discoverRolesWithDiagnostics({ cwd, globalRolesDir: resolveGlobalDir(), builtinRolesDir: options.builtinRolesDir, isProjectTrusted: initTrusted });
  const loadedSettings = loadEnhanceSettingsWithSources({ cwd, pluginLockPath: options.pluginLockPath, isProjectTrusted: initTrusted, onWarning: warnOnce() });
  const settings = loadedSettings.settings;
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
  const trackers = new SessionTrackerRegistry(), baselines = new SessionBaselineManager();
  const room = new FlowRoomManager(
    createFlowRoomUiAdapter(pi, hooks?.getActiveTargets, {
      shouldSendSummaryCard: (c) => !canRoleDispatch(ws.getActiveRole(c)),
    }),
    store,
    cwd,
  );
  const rolesBySession = new Map<string, string | null>();

  const sessionPool = new FlowSessionPool(pi, { cwd });
  const worktreeManager = createGitWorktreeManager();
  const inFlightTasks = new Set<Promise<unknown>>();
  let activePatchTarget: { flowId: string; handler: LivePatchHandler } | null = null;

  const runFlowTask = (fCtx: any, originWs: ManagedWorkspace, background: boolean, flowId: string, execInput: {
    roles: RoleSpec[]; mandate: Mandate; initialHandoff: HandoffEnvelope | null; maxRepairRounds: number;
    startIndex?: number; initialRepairRound?: number; initialStageSeq?: number; initialLastRejectionSig?: string | null; pendingInputHeld?: boolean; signal?: AbortSignal;
    graphSpec?: FlowGraphSpec; graphValidation?: GraphValidationResult; resumeGraph?: boolean; resumeTargetNodeId?: string; resumeReplyText?: string;
    preExistingWaitingIds?: string[]; roleReplySteerIds?: string[]; continueAcceptedReply?: boolean; lostRecoveryInputs?: string[];
  }, register?: RegisterSyncWait): Promise<FlowRunResult | Record<string, unknown>> => {
    const toolSignal = execInput.signal, foreground = new AbortController();
    const abort = () => foreground.abort(toolSignal?.reason);
    if (toolSignal?.aborted) abort();
    else toolSignal?.addEventListener("abort", abort, { once: true });
    const signal = combineAbortSignals(foreground.signal, room.getAbortSignal());
    const roleChain = execInput.graphSpec ? execInput.graphSpec.nodes.map((n) => n.id) : execInput.roles.map((r) => r.id);
    const recipientSessionId = originWs.getSessionId(fCtx);
    const releaseSignal = () => toolSignal?.removeEventListener("abort", abort);
    const hostRegister = hooks?.registerSyncWait;
    const registerWait = register ?? (hostRegister && (h => hostRegister({ ...h, sessionId: recipientSessionId, ws })));
    const wait = !background && registerWait ? openSyncWait(flowId, registerWait, releaseSignal) : undefined;
    ws.syncStatusBar(fCtx);
    const taskPromise = (async () => {
      const settle = (res?: FlowRunResult, err?: unknown) => {
        if (store.isClosed()) throw new Error("Cannot settle a Flow after its workspace closed.");
        return settleManagedFlowOutcome({
          ws, originWs, ctx: fCtx, flowId, mandate: execInput.mandate, roleChain, recipientSessionId,
          isBackground: background || Boolean(wait?.detached), finishWait: wait?.finish, onBackgroundFlowSettled: hooks?.onBackgroundFlowSettled,
          ...(execInput.preExistingWaitingIds ? { preExistingWaitingIds: execInput.preExistingWaitingIds } : {}),
          ...(res ? { result: res } : {}), ...(err !== undefined ? { error: err } : {}),
        }).catch(error => {
          recordDiagnostic("workspace:settle", `Flow ${flowId} settlement failed`, { cwd, error });
          throw error;
        });
      };
      let result: FlowRunResult & { finalState?: unknown };
      try {
        const effRoles = new Map(ws.roles);
        for (const r of execInput.roles) effRoles.set(r.id, r);
        const defaults = reviewPolicyDefaults(ws.settings);
        const compiledFallback = execInput.graphSpec ?? compileLinearChain(execInput.roles, execInput.mandate.goal, {
          maxRepairRounds: execInput.maxRepairRounds, ...defaults,
          ...(ws.settings.flowMaxCostUsd ? { maxCostUsd: ws.settings.flowMaxCostUsd } : {}),
          ...(ws.settings.flowMaxWallClockSec ? { maxWallClockSec: ws.settings.flowMaxWallClockSec } : {}),
        });
        const isResume = Boolean(execInput.resumeGraph || execInput.startIndex !== undefined);
        const rawPersisted = isResume ? room.getPersistedMachineState() : null;
        for (const [k, v] of Object.entries(rawPersisted?.roleSnapshots ?? {})) effRoles.set(k, v);
        const migratedPersisted = rawPersisted ? migrateLegacySubStateMachine(rawPersisted, effRoles) : null;
        let persistedState = migratedPersisted?.status === "running" && !execInput.continueAcceptedReply
          ? markMachineStateInterrupted(migratedPersisted, new Date().toISOString())
          : migratedPersisted;
        let effSpec = persistedState?.spec ?? compiledFallback;
        // Both the restored machine and graph-only legacy checkpoints must see
        // the same defaults. Frozen values (including off / 0) take precedence.
        if (isResume) {
          effSpec = { ...effSpec, policies: { ...defaults, ...effSpec.policies } };
          if (persistedState) persistedState = { ...persistedState, spec: effSpec };
        }
        const val = execInput.graphValidation ?? validateFlowGraph({ spec: effSpec, roles: effRoles, isGitRepo: isGitRepo(cwd) });
        if (!persistedState && execInput.startIndex !== undefined) {
          const nowIso = new Date().toISOString();
          const synth = createInitialFlowState({
            flowId, mandateId: execInput.mandate.id, cwd, spec: effSpec, validation: val,
            initialHandoffId: execInput.initialHandoff?.id ?? null, nowIso,
          });
          synth.status = "interrupted";
          synth.repairRound = execInput.initialRepairRound ?? 0;
          synth.nextStageSeq = execInput.initialStageSeq ?? 0;
          synth.lastRejectionSig = execInput.initialLastRejectionSig ?? null;
          if (execInput.pendingInputHeld) synth.pendingInputHeld = true;
          synth.nodeOrder.forEach((id, idx) => {
            const rt = synth.nodes[id]!;
            if (idx < execInput.startIndex!) {
              rt.status = "succeeded";
              rt.endedAt = nowIso;
              if (idx === execInput.startIndex! - 1 && execInput.initialHandoff) {
                rt.lastHandoff = execInput.initialHandoff;
                rt.lastHandoffId = execInput.initialHandoff.id;
              }
            } else if (idx === execInput.startIndex) {
              rt.status = "ready";
            }
          });
          persistedState = synth;
        }
        result = await executeFlowGraph({
          cwd, store, flowId, mandate: execInput.mandate, spec: effSpec, validation: val,
          runnerLeaseToken: room.publicationRunnerToken,
          continueAcceptedReply: execInput.continueAcceptedReply, lostRecoveryInputs: execInput.lostRecoveryInputs,
          initialState: persistedState, roles: effRoles, enabledPacks: ws.settings.enabledPacks, runner: ws.runnerFor(fCtx),
          ...(execInput.resumeTargetNodeId ? { resumeTargetNodeId: execInput.resumeTargetNodeId } : {}),
          ...(execInput.resumeReplyText ? { resumeReplyText: execInput.resumeReplyText, roleReplySteerIds: execInput.roleReplySteerIds } : {}),
          initialHandoff: execInput.initialHandoff, observer: room.createObserver(fCtx), supervisor: ws.supervisorFor(fCtx),
          signal, sessionPool, worktreeManager, onStateChange: (st, opts) => room.setGraphState(st, opts),
          getReuseAttestations: () => room.getPersistedMachineState()?.reuseAttestations,
          getLiveRoles: () => ws.refresh(fCtx),
          registerLivePatchHandler: (h) => { activePatchTarget = h ? { flowId, handler: h } : null; },
        });
      } catch (err) {
        await settle(undefined, err);
        throw err;
      }
      const settled = await settle(result);
      if (settled?.sync?.deliveryState) return settled.sync;
      const { finalState: _finalState, ...publicResult } = result;
      return { ...publicResult, ...settled?.sync, ...(settled?.questionKey ? { questionKey: settled.questionKey } : {}) };
    })().finally(() => ws.syncStatusBar(fCtx));
    inFlightTasks.add(taskPromise);
    void taskPromise.finally(() => { inFlightTasks.delete(taskPromise); }).catch(() => {});
    return (wait?.wait(taskPromise) ?? taskPromise).finally(releaseSignal);
  };

  const ws: ManagedWorkspace = {
    cwd, globalRolesDir: resolveGlobalDir(), builtinRolesDir: options.builtinRolesDir,
    isTrusted: initTrusted, ...(initNotice ? { trustNotice: initNotice } : {}),
    store, trackers, room, roles, roleDiagnostics, settings, settingSources: loadedSettings.sources, rolesBySession, baselines,
    readDocSyncRules: () => {
      let trusted: boolean;
      try { trusted = evaluateTrust(hostContext).trusted; }
      catch { warnDocRule("Skipped project docSyncRules because current workspace trust is unavailable."); return undefined; }
      return loadProjectDocSyncRules(cwd, trusted, warnDocRule);
    },
    replayProxyNotices: c => { if (!isHostSubagentSession(c)) replayProxyNotices(pi, c, store, () => sessionKey(c)); },
    getSessionId: (c) => sessionKey(c),
    getSessionRoleId: (c) => {
      if (isHostSubagentSession(c)) return null;
      const ov = readSessionRoleOverride(c, ws.roles);
      if (ov.found) return ov.roleId;
      const sid = sessionKey(c);
      if (rolesBySession.has(sid)) {
        const exp = rolesBySession.get(sid)!;
        if (exp === null) return null;
        const role = ws.roles.get(exp);
        if (role && !isInternalRole(role)) return role.id;
        rolesBySession.delete(sid);
      }
      return defaultRoleId(ws.roles, ws.settings, c, warnOnce(c));
    },
    getActiveRole: (c) => { const id = ws.getSessionRoleId(c); return id ? ws.roles.get(id) ?? null : null; },
    reloadSettings: (c) => {
      if (c !== undefined) hostContext = c;
      const loaded = loadEnhanceSettingsWithSources({ cwd, pluginLockPath: options.pluginLockPath, isProjectTrusted: ws.isTrusted, onWarning: warnOnce(c) });
      ws.settings = loaded.settings; ws.settingSources = loaded.sources; return ws.settings;
    },
    refresh: (c) => {
      if (hooks?.evaluateTrust || c !== undefined) {
        const trust = evaluateTrust(c);
        ws.isTrusted = trust.trusted; ws.trustNotice = trust.trustNotice;
      }
      ws.globalRolesDir = resolveGlobalDir();
      const discovered = discoverRolesWithDiagnostics({
        cwd, globalRolesDir: ws.globalRolesDir, builtinRolesDir: options.builtinRolesDir, isProjectTrusted: ws.isTrusted,
      });
      ws.roles = discovered.roles;
      ws.roleDiagnostics = discovered.diagnostics;
      ws.reloadSettings(c);
      return ws.roles;
    },
    syncStatusBar: (c) => {
      if (hooks?.syncGlobalUi) { hooks.syncGlobalUi(c, ws); return; }
      const role = ws.getActiveRole(c), snap = room.getSnapshot();
      const hasBg = room.isRunning() || snap.status === "waiting_input";
      if (!role && !hasBg) { c?.ui?.setStatus?.("omp-enhance", undefined); c?.ui?.setWidget?.("omp-enhance-flow", undefined); return; }
      if (!ws.settings.showStatusBar) { c?.ui?.setStatus?.("omp-enhance", undefined); return; }
      const effModel = role ? resolveEffectiveRoleModelSpec(role, ws.settings) : undefined;
      const roleBadge = role ? `enhance:${role.id}${effModel ? ` (${effModel})` : ""}` : "enhance:bg";
      const flowBadge = room.isRunning() ? ` · flow:${snap.roleChain.join("→")}` : snap.status === "waiting_input" ? " · waiting_input" : "";
      c?.ui?.setStatus?.("omp-enhance", `${roleBadge}${flowBadge}`);
    },
    applyActiveRole: async (roleId, c, persist = false) => {
      const sid = sessionKey(c), validRole = roleId ? ws.roles.get(roleId) ?? null : null;
      const effectiveId = validRole && !isInternalRole(validRole) ? validRole.id : null;
      const role = effectiveId ? validRole : null;
      baselines.setActiveSession(sid);
      try {
        await baselines.applyToolOverrides(role, pi, sid);
        await baselines.applyRoleOverrides(sid, role, pi, c, ws.settings);
        ws.lastAppliedRoleSig = roleOverrideSig(role, ws.settings);
      } catch (err) {
        ws.lastAppliedRoleSig = undefined;
        recordDiagnostic("workspace:apply_role", `Failed to apply tool/model overrides for role "${effectiveId ?? "off"}"`, { cwd, error: err });
        throw err;
      }
      ws.lastSessionId = sid; ws.lastBranchOverrideSig = branchOverrideSignature(c);
      if (persist) {
        rolesBySession.set(sid, effectiveId);
        ws.trackers.reset(sid, ws.cwd);
        const curM = !store.isClosed() ? store.getActiveMandate({ sessionId: sid }) : null;
        if (curM) {
          ws.trackers.get(sid).recordObservedMandateRev(curM.id, curM.rev);
          if (role && !canRoleDispatch(role)) {
            runDomainStagePrepare({
              cwd: ws.cwd,
              scopeText: [curM.goal, ...curM.constraints, ...curM.acceptance].join("\n"),
              baselineSnapshot: ws.trackers.get(sid).getBaselineSnapshot(ws.cwd),
            });
          }
        }
        runWithDiagnostic("workspace:role_entry", "Append role entry", () => pi.appendEntry?.("omp-enhance-role", { roleId: effectiveId }), cwd);
      }
      ws.syncStatusBar(c);
    },
    syncActiveRole: async (c) => {
      const sid = sessionKey(c), curBranchSig = branchOverrideSignature(c);
      baselines.setActiveSession(sid);
      const sessionChanged = ws.lastSessionId !== undefined && sid !== ws.lastSessionId;
      const branchChanged = ws.lastSessionId !== undefined && curBranchSig !== ws.lastBranchOverrideSig;
      if (sessionChanged || branchChanged) ws.trackers.reset(sid, ws.cwd);
      if (!sessionChanged && branchChanged && !readSessionRoleOverride(c, ws.roles).found) rolesBySession.delete(sid);
      const desiredId = ws.getSessionRoleId(c), desiredSig = roleOverrideSig(desiredId ? ws.roles.get(desiredId) ?? null : null, ws.settings);
      if (ws.lastSessionId === undefined || sessionChanged || branchChanged || desiredSig !== ws.lastAppliedRoleSig) {
        await ws.applyActiveRole(desiredId, c, false);
      } else { ws.baselines.reconcileManualChanges(pi, c, sid); }
    },
    syncSessionLifecycle: async (c) => {
      ws.refresh(c);
      const sid = sessionKey(c);
      baselines.setActiveSession(sid);
      ws.trackers.reset(sid, ws.cwd);
      const ov = readSessionRoleOverride(c, ws.roles);
      if (!ov.found) rolesBySession.delete(sid);
      await ws.applyActiveRole(ov.found ? ov.roleId : defaultRoleId(ws.roles, ws.settings, c, warnOnce(c)), c, false);
    },
    runnerFor: (c) => {
      const scopedCtx = bindCtxToCwd(c, cwd);
      sessionPool.setHostCtx(scopedCtx);
      return options.runnerFactory?.(pi, scopedCtx) ?? createOmpRoleSessionRunner(pi, scopedCtx, ws.settings, ws.roles, 0, ws.isTrusted);
    },
    supervisorFor: (c) => {
      const sup = ws.settings.supervisorEnabled ? ws.roles.get("supervisor") : undefined;
      if (!sup) return undefined;
      return { role: sup, inspector: createOmpSupervisorInspector(pi, bindCtxToCwd(c, cwd), ws.settings), initialDelayMs: ws.settings.supervisorInitialDelaySec * 1000 };
    },
    emitMessage: (c, text, emitOpts) => emitWorkspaceMessage(pi, c, text, emitOpts),
    patchActiveFlow: async (expectedFlowId, patch, patchRoles) => {
      if (!activePatchTarget || activePatchTarget.flowId !== expectedFlowId) {
        return { patched: false, error: `Flow "${expectedFlowId}" is no longer active and could not be patched.` };
      }
      return await activePatchTarget.handler(patch, patchRoles ?? ws.roles);
    },
    startManagedFlow: async ({ ctx: c, originWs, flowId: explicitId, roles: rList, mandate, initialHandoff, maxRepairRounds, background, initiatorText, signal, graphSpec, graphValidation, verifiedSourceFlowId, inheritedVerificationChecks, registerSyncWait }) => {
      const roleChain = graphSpec ? graphSpec.nodes.map((n) => n.id) : rList.map((r) => r.id);
      const roleSnapshots: Record<string, RoleSpec> = {};
      for (const r of rList) roleSnapshots[r.id] = structuredClone(r);
      const flowId = room.beginFlow({
        flowId: explicitId, mandateId: mandate.id, goal: mandate.goal, roleChain, maxRepairRounds,
        lastHandoffId: initialHandoff?.id ?? null, initiatorText, roleSnapshots, originSessionId: (originWs ?? ws).getSessionId(c), ctx: c,
        ...(verifiedSourceFlowId ? { verifiedSourceFlowId } : {}),
        ...(inheritedVerificationChecks?.length ? { inheritedVerificationChecks } : {}),
        ...(graphValidation ? { leaseMode: graphValidation.leaseMode } : {}),
      });
      const p = runFlowTask(c, originWs ?? ws, background, flowId, {
        roles: rList, mandate, initialHandoff, maxRepairRounds, signal, graphSpec, graphValidation,
      }, registerSyncWait);
      if (background) { void p.catch(() => {}); return { started: true, flowId, cwd, background: true, status: "running", roleChain, goal: mandate.goal }; }
      return await p;
    },
    resumeManagedFlow: async (c, background, signal, originWs, targetFlowId, opts) => {
      const effectiveFlowId = targetFlowId ?? room.getSnapshot().flowId;
      let cp = effectiveFlowId && !store.isClosed() ? store.getFlowCheckpoint(effectiveFlowId) : null;
      if (!opts?.confirmed && cp?.status === "running" && (!room.hasActiveLeaseOwnership() || room.getSnapshot().flowId !== cp.flowId)) {
        cp = store.reclaimDeadCheckpoint(cp.flowId) ?? cp;
      }
      if (targetFlowId && !cp && room.getSnapshot().flowId !== targetFlowId) {
        throw new Error(`Unknown flowId "${targetFlowId}".`);
      }
      if (cp ? !isCheckpointResumable(cp) : !room.isResumable()) {
        throw new Error(cp ? `Flow "${cp.flowId}" 当前状态为 ${cp.status}，无法断点续跑。` : "当前没有可断点续跑的中断/失败 Flow。");
      }
      let persistedSpec: FlowGraphSpec | undefined;
      if (cp?.graphSpecJson) { try { persistedSpec = JSON.parse(cp.graphSpecJson) as FlowGraphSpec; } catch (error) { recordDiagnostic("workspace:resume", "Corrupt graphSpecJson on resume", { cwd, error }); } }
      const snapRoles = cp ? snapshotFromCheckpoint(cp, cwd).roleSnapshots : room.getSnapshot().roleSnapshots;
      let machineRoleSnaps: Record<string, RoleSpec> | undefined;
      if (cp?.machineStateJson) { try { machineRoleSnaps = (JSON.parse(cp.machineStateJson) as { roleSnapshots?: Record<string, RoleSpec> }).roleSnapshots; } catch (error) { recordDiagnostic("workspace:resume", "Corrupt machineStateJson on resume", { cwd, error }); } }
      const frozenRoles: Record<string, RoleSpec> = { ...(snapRoles ?? {}), ...(machineRoleSnaps ?? {}) };
      const chainToValidate = persistedSpec ? persistedSpec.nodes.filter((n) => n.kind === "role" && n.role).map((n) => n.role!) : (cp ? cp.roleChain : room.getSnapshot().roleChain);
      const rList = chainToValidate.map((id) => {
        const live = ws.roles.get(id);
        if (id === "supervisor" || (live && isInternalRole(live))) throw new Error(`Role "${id}" is an internal monitor and cannot run as a Flow stage.`);
        if (!live) throw new Error(`Unknown role "${id}" in Flow "${effectiveFlowId ?? "flow"}". Restore the role before resuming.`);
        return frozenRoles[id] ?? live;
      });
      const wasPendingInputHeld = Boolean(cp?.status === "interrupted" && snapshotFromCheckpoint(cp, cwd).reason?.startsWith(PENDING_INPUT_HOLD_PREFIX));
      const proposed = opts?.confirmed;
      const replyRoles = proposed?.proxy?.roles ?? proposed?.human?.roles;
      const original = replyRoles ? readCheckpointMachine(cp) : null;
      const missing = original && replyRoles
        ? inspectRecoveryWorkspace(migrateLegacySubStateMachine(original, replyRoles), replyRoles, worktreeManager) : [];
      // Preserve the version fence. Missing inputs settle through RECOVERY_INPUTS_LOST before accepting or dispatching this answer.
      const confirmed = missing.length && proposed ? { expectedVersion: proposed.expectedVersion } : proposed;
      const plan = room.resumeFlow(c, targetFlowId, confirmed);
      ws.replayProxyNotices(c);
      if (opts?.waitingConsumedTurnKey && !missing.length && !store.isClosed()) {
        runWithDiagnostic("workspace:resume", "Commit waiting turn key", () => store.commitWaitingResumeReply(plan.flowId, { consumedTurnKey: opts.waitingConsumedTurnKey }), cwd);
      }
      let mandate: Mandate, initialHandoff: HandoffEnvelope | null;
      try {
        mandate = store.getMandate(plan.mandateId) ?? store.upsertMandate({ goal: room.getSnapshot().goal || "Resumed Flow", flowId: plan.flowId });
        initialHandoff = plan.lastHandoffId ? store.getHandoff(plan.lastHandoffId) : null;
        if (store.getFlowCheckpoint(plan.flowId)?.status === "running") {
          if (opts?.pendingReply) store.resolvePendingFlowInput(plan.flowId, { ...opts.pendingReply, classification: "supplement" });
          if (!missing.length) opts?.onResumed?.();
        }
      } catch (setupErr) { room.failFlow(setupErr, c); throw setupErr; }
      const runInBackground = background && !missing.length;
      const p = runFlowTask(c, originWs ?? ws, runInBackground, plan.flowId, {
        roles: rList, mandate, initialHandoff, maxRepairRounds: plan.maxRepairRounds,
        startIndex: plan.startIndex, initialRepairRound: plan.repairRound, initialStageSeq: plan.initialStageSeq,
        initialLastRejectionSig: plan.lastRejectionSig, ...(wasPendingInputHeld ? { pendingInputHeld: true } : {}), signal,
        continueAcceptedReply: Boolean(confirmed?.proxy || confirmed?.human), ...(missing.length ? { lostRecoveryInputs: missing } : {}),
        ...(persistedSpec ? { graphSpec: persistedSpec, resumeGraph: true } : {}),
        ...(opts?.targetNodeId ? { resumeTargetNodeId: opts.targetNodeId } : {}),
        ...(!confirmed?.proxy && !confirmed?.human && opts?.replyText ? { resumeReplyText: opts.replyText, roleReplySteerIds: opts.roleReplySteerIds } : {}),
        ...(opts?.preExistingWaitingIds ? { preExistingWaitingIds: opts.preExistingWaitingIds } : {}),
      });
      if (!runInBackground) return await p;
      const receipt = { resumed: true, flowId: plan.flowId, cwd, startIndex: plan.startIndex, background: true, status: "running", roleChain: plan.roleChain } as const;
      void p.catch(() => {});
      return receipt;
    },
    disposeFlowSessions: async (flowId?: string) => {
      try { if (flowId) await sessionPool.disposeFlow(flowId); else await sessionPool.disposeAll(); }
      catch (error) { recordDiagnostic("workspace:dispose_sessions", "Failed to dispose Flow sessions", { cwd, error }); }
    },
    shutdown: async () => {
      try { room.dispose(); } catch (error) { recordDiagnostic("workspace:shutdown", "Room dispose failed", { cwd, error }); }
      if (inFlightTasks.size > 0) await Promise.race([Promise.allSettled([...inFlightTasks]), Bun.sleep(2_000)]);
      try { await sessionPool.disposeAll(); } catch (error) { recordDiagnostic("workspace:shutdown", "SessionPool dispose failed", { cwd, error }); }
      try { store.close(); } catch (error) { recordDiagnostic("workspace:shutdown", "Store close failed", { cwd, error }); }
      ws.trackers.clear(); ws.baselines.clear();
    },
  };
  return ws;
}
