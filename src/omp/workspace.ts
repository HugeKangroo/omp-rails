import path from "node:path";
import { recordDiagnostic } from "../core/diagnostics.ts";
import { canRoleDispatch, isCompanionTool, isInternalRole, resolveRoleActiveTools } from "../core/policy.ts";
import { extractModelSpecThinking, loadEnhanceSettingsWithSources, resolveDefaultGlobalRolesDir, resolveDefaultRoleId, resolveEffectiveRoleModelSpec, resolveModelSpec, type EnhanceSettingsWithSources } from "../core/settings.ts";
import { EnhanceStore, type SettlementOutboxSeed } from "../core/store.ts";
import { markMachineStateInterrupted } from "../core/store-schema.ts";
import type { EnhanceSettings, FlowGraphPatch, FlowGraphSpec, FlowRunResult, GraphValidationResult, HandoffEnvelope, Mandate, RoleSpec, VerificationCheckItem } from "../core/types.ts";
import { PENDING_INPUT_HOLD_PREFIX } from "../flow/board.ts";
import { executeFlowGraph, type LivePatchHandler, type LivePatchResult } from "../flow/executor.ts";
import { compileLinearChain, validateFlowGraph } from "../flow/graph.ts";
import { createInitialFlowState } from "../flow/machine.ts";
import { backupProtectedMediaBaselines } from "../flow/media-check.ts";
import type { RoleSessionRunner, RoleSupervisorConfig } from "../flow/orchestrator.ts";
import { FlowRoomManager, isCheckpointResumable, snapshotFromCheckpoint } from "../flow/state.ts";
import { SessionTrackerRegistry } from "../flow/tracker.ts";
import { migrateLegacySubStateMachine } from "../flow/workflow.ts";
import { createGitWorktreeManager, isGitRepo } from "../flow/worktree.ts";
import { discoverRolesWithDiagnostics } from "../roles/loader.ts";
import { createFlowRoomUiAdapter, type FlowMonitorTarget } from "../ui/flow-room.ts";
import { isHostSubagentSession, settleManagedFlowOutcome } from "./flow-delivery.ts";
import { emitWorkspaceMessage } from "./hub-helpers.ts";
import { createOmpRoleSessionRunner, createOmpSupervisorInspector } from "./session.ts";
import { FlowSessionPool } from "./session-pool.ts";
import { sameProjectPath, type TrustEvaluation } from "./trust.ts";

export interface EmitMessageOptions { excludeFromContext?: boolean; cmdOutText?: string }
export interface WorkspaceRuntime {
  cwd: string; globalRolesDir: string; builtinRolesDir?: string; isTrusted: boolean; trustNotice?: string;
  store: EnhanceStore; trackers: SessionTrackerRegistry; room: FlowRoomManager; roles: Map<string, RoleSpec>; settings: EnhanceSettings; settingSources?: EnhanceSettingsWithSources["sources"];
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
    registerSyncWait?: (handle: { flowId: string; detach: (payload: Record<string, unknown>) => void }) => () => void;
  }): Promise<{ started: true; flowId: string; cwd: string; background: true; status: "running"; roleChain: string[]; goal: string } | FlowRunResult | Record<string, unknown>>;
  resumeManagedFlow(
    ctx: any, background: boolean, signal?: AbortSignal, originWs?: ManagedWorkspace, targetFlowId?: string,
    opts?: { pendingReply?: { sessionId: string; inputId: string }; targetNodeId?: string; replyText?: string; waitingConsumedTurnKey?: string | null; consumedReplySteerIds?: string[]; preExistingWaitingIds?: string[] },
  ): Promise<{ resumed: true; flowId: string; cwd: string; startIndex: number; background: true; status: "running"; roleChain: string[] } | FlowRunResult>;
}
export interface BackgroundFlowSettlement {
  alreadyPersistedOutboxKey?: string; seed?: SettlementOutboxSeed; committedVersion?: number;
  targetWs: ManagedWorkspace; originWs: ManagedWorkspace; ctx: any; flowId: string; mandate: Mandate; roleChain: string[]; result?: FlowRunResult; error?: unknown;
}
export interface WorkspaceHubHooks {
  syncGlobalUi?: (ctx: any, ws: ManagedWorkspace) => void; getActiveTargets?: () => readonly FlowMonitorTarget[];
  onBackgroundFlowSettled?: (settlement: BackgroundFlowSettlement) => void; evaluateTrust?: (targetCwd: string, ctx?: any) => TrustEvaluation;
}

export const sessionKey = (ctx: any): string => ctx?.sessionManager?.getSessionId?.() ?? ctx?.sessionManager?.getSessionFile?.() ?? "__default__";
export const isProjectTrusted = (ctx: any, targetCwd?: string): boolean => {
  if (typeof ctx?.isProjectTrusted === "function") {
    return targetCwd && ctx.isProjectTrusted.length >= 1
      ? Boolean(ctx.isProjectTrusted(path.resolve(targetCwd)))
      : Boolean(ctx.isProjectTrusted());
  }
  if (targetCwd && ctx?.cwd && !sameProjectPath(targetCwd, ctx.cwd)) return false;
  return Boolean(ctx?.cwd || targetCwd === undefined);
};
const combineAbortSignals = (a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined => a && b ? AbortSignal.any([a, b]) : (a ?? b);
export { isHostSubagentSession };
export const defaultRoleId = (roles: Map<string, RoleSpec>, settings: EnhanceSettings, ctx?: any, onWarning?: (w: string) => void): string | null =>
  isHostSubagentSession(ctx) ? null : resolveDefaultRoleId(roles, settings, onWarning);
const roleOverrideSig = (role: RoleSpec | null, settings?: EnhanceSettings): string =>
  role ? JSON.stringify([role.id, role.source, resolveEffectiveRoleModelSpec(role, settings) ?? null, role.thinking ?? null, role.permissions]) : "off";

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

function sameModel(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const ma = a as { provider?: unknown; id?: unknown }, mb = b as { provider?: unknown; id?: unknown };
  return Boolean(ma.id && ma.provider === mb.provider && ma.id === mb.id);
}

const bindCtxToCwd = (ctx: any, cwd: string): any =>
  ctx && typeof ctx === "object" && ctx.cwd !== cwd ? Object.create(ctx, { cwd: { value: cwd, enumerable: true } }) : (ctx ?? { cwd });

export class SessionBaselineManager {
  private baseModel: unknown = undefined; private baseThinking: string | undefined = undefined; private baseActiveTools: string[] | undefined = undefined;
  private modelOverridden = false; private overriddenModel: unknown = undefined;
  private thinkingOverridden = false; private overriddenThinking: string | undefined = undefined;
  private toolsOverridden = false; private activeToolsReliable = false;

  reconcileManualChanges(pi: any, ctx: any): void {
    const curModel = ctx?.model;
    if (curModel !== undefined) {
      if (!this.modelOverridden || !sameModel(curModel, this.overriddenModel)) {
        this.baseModel = curModel; this.modelOverridden = false; this.overriddenModel = undefined;
      }
    }
    const curThinking = pi?.getThinkingLevel?.();
    if (typeof curThinking === "string") {
      if (!this.thinkingOverridden || curThinking !== this.overriddenThinking) {
        this.baseThinking = curThinking; this.thinkingOverridden = false; this.overriddenThinking = undefined;
      }
    }
  }

  async applyToolOverrides(role: RoleSpec | null, pi: any): Promise<void> {
    if (!role) {
      if (this.toolsOverridden) {
        if (this.baseActiveTools !== undefined) await pi.setActiveTools?.([...this.baseActiveTools]);
        this.toolsOverridden = false;
        return;
      }
      const curActive = typeof pi?.getActiveTools === "function" ? pi.getActiveTools() : null;
      if (Array.isArray(curActive) && curActive.some((n) => isCompanionTool(n))) {
        await pi.setActiveTools?.(curActive.filter((n) => !isCompanionTool(n)));
      }
      return;
    }
    if (!this.toolsOverridden) {
      const initialActive: string[] | undefined = typeof pi?.getActiveTools === "function"
        ? pi.getActiveTools() : pi?.getAllTools?.().map((t: any) => t.name);
      this.baseActiveTools = Array.isArray(initialActive) ? initialActive.filter((n) => !isCompanionTool(n)) : undefined;
      this.toolsOverridden = true;
    }
    const allTools = pi?.getAllTools?.() ?? [];
    const desired = resolveRoleActiveTools(role, allTools, "foreground");
    await pi.setActiveTools?.(desired);
    if (typeof pi?.getActiveTools === "function") {
      const after = pi.getActiveTools();
      this.activeToolsReliable = Array.isArray(after) && after.length > 0 && desired.every((t) => after.includes(t));
    }
  }

  getLiveActiveToolsIfReliable(pi: any): string[] | null {
    if (!this.activeToolsReliable || typeof pi?.getActiveTools !== "function") return null;
    const live = pi.getActiveTools();
    return Array.isArray(live) ? live.filter((t: unknown): t is string => typeof t === "string") : null;
  }

  async applyRoleOverrides(_sessionId: string, role: RoleSpec | null, pi: any, ctx: any, settings?: EnhanceSettings): Promise<void> {
    this.reconcileManualChanges(pi, ctx);
    const effModelSpec = role ? resolveEffectiveRoleModelSpec(role, settings) : undefined;
    let resolvedModel: unknown = undefined;
    if (effModelSpec && effModelSpec !== "inherit") {
      if (!this.modelOverridden) this.baseModel = ctx?.model ?? this.baseModel;
      resolvedModel = resolveModelSpec(effModelSpec, ctx, pi);
      if (resolvedModel && typeof pi?.setModel === "function") {
        await pi.setModel(resolvedModel); this.modelOverridden = true; this.overriddenModel = resolvedModel;
      }
    } else if (this.modelOverridden) {
      if (this.baseModel !== undefined && typeof pi?.setModel === "function") await pi.setModel(this.baseModel);
      this.modelOverridden = false; this.overriddenModel = undefined;
    }
    const effectiveThinking = role?.thinking && role.thinking !== "inherit"
      ? role.thinking
      : (effModelSpec && effModelSpec !== "inherit" ? extractModelSpecThinking(effModelSpec, pi, ctx, resolvedModel) : undefined);
    if (effectiveThinking) {
      if (!this.thinkingOverridden) this.baseThinking = pi?.getThinkingLevel?.() ?? this.baseThinking;
      if (typeof pi?.setThinkingLevel === "function") {
        pi.setThinkingLevel(effectiveThinking); this.thinkingOverridden = true; this.overriddenThinking = effectiveThinking;
      }
    } else if (this.thinkingOverridden) {
      if (this.baseThinking !== undefined && typeof pi?.setThinkingLevel === "function") pi.setThinkingLevel(this.baseThinking);
      this.thinkingOverridden = false; this.overriddenThinking = undefined;
    }
  }

  clear(): void {
    this.baseModel = undefined; this.baseThinking = undefined; this.baseActiveTools = undefined;
    this.modelOverridden = false; this.overriddenModel = undefined;
    this.thinkingOverridden = false; this.overriddenThinking = undefined; this.toolsOverridden = false; this.activeToolsReliable = false;
  }
}

export { emitWorkspaceMessage as emitMessage };

export interface ManagedWorkspace extends WorkspaceRuntime {
  rolesBySession: Map<string, string | null>; baselines: SessionBaselineManager;
  lastSessionId?: string; lastBranchOverrideSig?: string; lastAppliedRoleSig?: string;
  syncSessionLifecycle(ctx: any): Promise<void>;
  shutdown(): Promise<void>;
}

export type WorkspaceState = ManagedWorkspace;

export function createManagedWorkspace(
  pi: any, cwd: string, initialTrust: boolean | TrustEvaluation,
  options: { globalRolesDir?: string; builtinRolesDir?: string; pluginLockPath?: string; runnerFactory?: (pi: any, ctx: any) => RoleSessionRunner },
  hooks?: WorkspaceHubHooks,
): ManagedWorkspace {
  const resolveGlobalDir = () => options.globalRolesDir ?? resolveDefaultGlobalRolesDir();
  const initTrusted = typeof initialTrust === "boolean" ? initialTrust : initialTrust.trusted;
  const initNotice = typeof initialTrust === "boolean" ? undefined : initialTrust.trustNotice;
  const seenWarnings = new Set<string>();
  const warnOnce = (ctxForWarn?: any) => (warning: string): void => {
    if (seenWarnings.has(warning)) return;
    seenWarnings.add(warning);
    try { ctxForWarn?.ui?.notify?.(warning, "warning"); } catch {}
  };
  const { roles } = discoverRolesWithDiagnostics({ cwd, globalRolesDir: resolveGlobalDir(), builtinRolesDir: options.builtinRolesDir, isProjectTrusted: initTrusted });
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
  const inFlightTasks = new Set<Promise<FlowRunResult>>();
  let activePatchTarget: { flowId: string; handler: LivePatchHandler } | null = null;

  const runFlowTask = (fCtx: any, originWs: ManagedWorkspace, isBg: () => boolean, flowId: string, execInput: {
    roles: RoleSpec[]; mandate: Mandate; initialHandoff: HandoffEnvelope | null; maxRepairRounds: number;
    startIndex?: number; initialRepairRound?: number; initialStageSeq?: number; initialLastRejectionSig?: string | null; pendingInputHeld?: boolean; signal?: AbortSignal;
    graphSpec?: FlowGraphSpec; graphValidation?: GraphValidationResult; resumeGraph?: boolean; resumeTargetNodeId?: string; resumeReplyText?: string;
    preExistingWaitingIds?: string[];
  }): Promise<FlowRunResult> => {
    const roleChain = execInput.graphSpec ? execInput.graphSpec.nodes.map((n) => n.id) : execInput.roles.map((r) => r.id);
    const recipientSessionId = originWs.getSessionId(fCtx);
    ws.syncStatusBar(fCtx);
    const taskPromise = (async () => {
      const settle = (res?: FlowRunResult, err?: unknown) => {
        if (store.isClosed()) throw new Error("Cannot settle a Flow after its workspace closed.");
        return settleManagedFlowOutcome({
          ws, originWs, ctx: fCtx, flowId, mandate: execInput.mandate, roleChain, recipientSessionId,
          isBackground: isBg(), onBackgroundFlowSettled: hooks?.onBackgroundFlowSettled,
          ...(execInput.preExistingWaitingIds ? { preExistingWaitingIds: execInput.preExistingWaitingIds } : {}),
          ...(res ? { result: res } : {}), ...(err !== undefined ? { error: err } : {}),
        }).catch(error => {
          recordDiagnostic("workspace:settle", `Flow ${flowId} settlement failed`, { cwd, error });
          throw error;
        });
      };
      let result: FlowRunResult;
      try {
        const effRoles = new Map(ws.roles);
        for (const r of execInput.roles) effRoles.set(r.id, r);
        const compiledFallback = execInput.graphSpec ?? compileLinearChain(execInput.roles, execInput.mandate.goal, {
          maxRepairRounds: execInput.maxRepairRounds,
          ...(ws.settings.flowMaxCostUsd ? { maxCostUsd: ws.settings.flowMaxCostUsd } : {}),
          ...(ws.settings.flowMaxWallClockSec ? { maxWallClockSec: ws.settings.flowMaxWallClockSec } : {}),
        });
        const isResume = Boolean(execInput.resumeGraph || execInput.startIndex !== undefined);
        const rawPersisted = isResume ? room.getPersistedMachineState() : null;
        for (const [k, v] of Object.entries(rawPersisted?.roleSnapshots ?? {})) effRoles.set(k, v);
        const migratedPersisted = rawPersisted ? migrateLegacySubStateMachine(rawPersisted, effRoles) : null;
        let persistedState = migratedPersisted?.status === "running"
          ? markMachineStateInterrupted(migratedPersisted, new Date().toISOString())
          : migratedPersisted;
        const effSpec = persistedState?.spec ?? compiledFallback;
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
          initialState: persistedState, roles: effRoles, enabledPacks: ws.settings.enabledPacks, runner: ws.runnerFor(fCtx),
          ...(execInput.resumeTargetNodeId ? { resumeTargetNodeId: execInput.resumeTargetNodeId } : {}),
          ...(execInput.resumeReplyText ? { resumeReplyText: execInput.resumeReplyText } : {}),
          initialHandoff: execInput.initialHandoff, observer: room.createObserver(fCtx), supervisor: ws.supervisorFor(fCtx),
          signal: execInput.signal, sessionPool, worktreeManager, onStateChange: (st, opts) => room.setGraphState(st, opts),
          getReuseAttestations: () => room.getPersistedMachineState()?.reuseAttestations,
          registerLivePatchHandler: (h) => { activePatchTarget = h ? { flowId, handler: h } : null; },
        });
      } catch (err) {
        await settle(undefined, err);
        throw err;
      }
      await settle(result);
      return result;
    })().finally(() => ws.syncStatusBar(fCtx));
    inFlightTasks.add(taskPromise);
    void taskPromise.finally(() => { inFlightTasks.delete(taskPromise); }).catch(() => {});
    return taskPromise;
  };

  const ws: ManagedWorkspace = {
    cwd, globalRolesDir: resolveGlobalDir(), builtinRolesDir: options.builtinRolesDir,
    isTrusted: initTrusted, ...(initNotice ? { trustNotice: initNotice } : {}),
    store, trackers, room, roles, settings, settingSources: loadedSettings.sources, rolesBySession, baselines,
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
      const loaded = loadEnhanceSettingsWithSources({ cwd, pluginLockPath: options.pluginLockPath, isProjectTrusted: ws.isTrusted, onWarning: warnOnce(c) });
      ws.settings = loaded.settings; ws.settingSources = loaded.sources; return ws.settings;
    },
    refresh: (c) => {
      if (hooks?.evaluateTrust) {
        const ev = hooks.evaluateTrust(cwd, c);
        ws.isTrusted = ev.trusted; ws.trustNotice = ev.trustNotice;
      } else if (c !== undefined) {
        ws.isTrusted = isProjectTrusted(c, cwd); ws.trustNotice = undefined;
      }
      ws.globalRolesDir = resolveGlobalDir();
      ws.roles = discoverRolesWithDiagnostics({ cwd, globalRolesDir: ws.globalRolesDir, builtinRolesDir: options.builtinRolesDir, isProjectTrusted: ws.isTrusted }).roles;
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
      if (persist) {
        rolesBySession.set(sid, effectiveId);
        ws.trackers.reset(sid, ws.cwd);
        const curM = !store.isClosed() ? store.getActiveMandate({ sessionId: sid }) : null;
        if (curM) {
          ws.trackers.get(sid).recordObservedMandateRev(curM.id, curM.rev);
          backupProtectedMediaBaselines(ws.cwd, [curM.goal, ...curM.constraints, ...curM.acceptance].join("\n"), ws.trackers.get(sid).getBaselineSnapshot(ws.cwd));
        }
        try { pi.appendEntry?.("omp-enhance-role", { roleId: effectiveId }); } catch {}
      }
      ws.lastSessionId = sid; ws.lastBranchOverrideSig = branchOverrideSignature(c);
      try {
        await baselines.applyToolOverrides(role, pi);
        await baselines.applyRoleOverrides(sid, role, pi, c, ws.settings);
        ws.lastAppliedRoleSig = roleOverrideSig(role, ws.settings);
      } catch (err) {
        ws.lastAppliedRoleSig = undefined;
        recordDiagnostic("workspace:apply_role", `Failed to apply tool/model overrides for role "${effectiveId ?? "off"}"`, { cwd, error: err });
        throw err;
      }
      ws.syncStatusBar(c);
    },
    syncActiveRole: async (c) => {
      const sid = sessionKey(c), curBranchSig = branchOverrideSignature(c);
      const sessionChanged = ws.lastSessionId !== undefined && sid !== ws.lastSessionId;
      const branchChanged = ws.lastSessionId !== undefined && curBranchSig !== ws.lastBranchOverrideSig;
      if (sessionChanged || branchChanged) ws.trackers.reset(sid, ws.cwd);
      if (!sessionChanged && branchChanged && !readSessionRoleOverride(c, ws.roles).found) rolesBySession.delete(sid);
      const desiredId = ws.getSessionRoleId(c), desiredSig = roleOverrideSig(desiredId ? ws.roles.get(desiredId) ?? null : null, ws.settings);
      if (ws.lastSessionId === undefined || sessionChanged || branchChanged || desiredSig !== ws.lastAppliedRoleSig) {
        await ws.applyActiveRole(desiredId, c, false);
      } else { ws.baselines.reconcileManualChanges(pi, c); }
    },
    syncSessionLifecycle: async (c) => {
      ws.refresh(c);
      const sid = sessionKey(c);
      ws.trackers.reset(sid, ws.cwd);
      const ov = readSessionRoleOverride(c, ws.roles);
      if (!ov.found) rolesBySession.delete(sid);
      await ws.applyActiveRole(ov.found ? ov.roleId : defaultRoleId(ws.roles, ws.settings, c, warnOnce(c)), c, false);
    },
    runnerFor: (c) => {
      const scopedCtx = bindCtxToCwd(c, cwd);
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
      let detachedToBg = background;
      const effSignal = combineAbortSignals(signal, room.getAbortSignal());
      const p = runFlowTask(c, originWs ?? ws, () => detachedToBg, flowId, { roles: rList, mandate, initialHandoff, maxRepairRounds, signal: effSignal, graphSpec, graphValidation });
      if (background) { void p.catch(() => {}); return { started: true, flowId, cwd, background: true, status: "running", roleChain, goal: mandate.goal }; }
      if (!registerSyncWait) return await p;
      let resolveDetach!: (payload: Record<string, unknown>) => void;
      const detachP = new Promise<Record<string, unknown>>((r) => { resolveDetach = r; });
      const unregister = registerSyncWait({ flowId, detach: (payload) => { detachedToBg = true; void p.catch(() => {}); resolveDetach(payload); } });
      try { return await Promise.race([p, detachP]); } finally { unregister(); }
    },
    resumeManagedFlow: async (c, background, signal, originWs, targetFlowId, opts) => {
      const effectiveFlowId = targetFlowId ?? room.getSnapshot().flowId;
      let cp = effectiveFlowId && !store.isClosed() ? store.getFlowCheckpoint(effectiveFlowId) : null;
      if (cp?.status === "running" && (!room.hasActiveLeaseOwnership() || room.getSnapshot().flowId !== cp.flowId)) {
        cp = store.reclaimDeadCheckpoint(cp.flowId) ?? cp;
      }
      if (targetFlowId && !cp && room.getSnapshot().flowId !== targetFlowId) {
        throw new Error(`Unknown flowId "${targetFlowId}".`);
      }
      if (cp ? !isCheckpointResumable(cp) : !room.isResumable()) {
        throw new Error(cp ? `Flow "${cp.flowId}" 当前状态为 ${cp.status}，无法断点续跑。` : "当前没有可断点续跑的中断/失败 Flow。");
      }
      let persistedSpec: FlowGraphSpec | undefined;
      if (cp?.graphSpecJson) { try { persistedSpec = JSON.parse(cp.graphSpecJson) as FlowGraphSpec; } catch {} }
      const snapRoles = cp ? snapshotFromCheckpoint(cp, cwd).roleSnapshots : room.getSnapshot().roleSnapshots;
      let machineRoleSnaps: Record<string, RoleSpec> | undefined;
      if (cp?.machineStateJson) { try { machineRoleSnaps = (JSON.parse(cp.machineStateJson) as { roleSnapshots?: Record<string, RoleSpec> }).roleSnapshots; } catch {} }
      const frozenRoles: Record<string, RoleSpec> = { ...(snapRoles ?? {}), ...(machineRoleSnaps ?? {}) };
      const chainToValidate = persistedSpec ? persistedSpec.nodes.filter((n) => n.kind === "role" && n.role).map((n) => n.role!) : (cp ? cp.roleChain : room.getSnapshot().roleChain);
      const rList = chainToValidate.map((id) => {
        const live = ws.roles.get(id);
        if (id === "supervisor" || (live && isInternalRole(live))) throw new Error(`Role "${id}" is an internal monitor and cannot run as a Flow stage.`);
        if (!live) throw new Error(`Unknown role "${id}" in Flow "${effectiveFlowId ?? "flow"}". Restore the role before resuming.`);
        return frozenRoles[id] ?? live;
      });
      const wasPendingInputHeld = Boolean(cp?.status === "interrupted" && snapshotFromCheckpoint(cp, cwd).reason?.startsWith(PENDING_INPUT_HOLD_PREFIX));
      const plan = room.resumeFlow(c, targetFlowId);
      if (opts?.waitingConsumedTurnKey && !store.isClosed()) { try { store.commitWaitingResumeReply(plan.flowId, { consumedTurnKey: opts.waitingConsumedTurnKey }); } catch {} }
      if (opts?.consumedReplySteerIds?.length && !store.isClosed()) { try { store.markFlowSteersConsumed(plan.flowId, opts.consumedReplySteerIds, "human-resume"); } catch {} }
      let mandate: Mandate, initialHandoff: HandoffEnvelope | null;
      try {
        mandate = store.getMandate(plan.mandateId) ?? store.upsertMandate({ goal: room.getSnapshot().goal || "Resumed Flow", flowId: plan.flowId });
        initialHandoff = plan.lastHandoffId ? store.getHandoff(plan.lastHandoffId) : null;
        if (opts?.pendingReply && store.getFlowCheckpoint(plan.flowId)?.status === "running") {
          store.resolvePendingFlowInput(plan.flowId, { ...opts.pendingReply, classification: "supplement" });
        }
      } catch (setupErr) { room.failFlow(setupErr, c); throw setupErr; }
      const effSignal = combineAbortSignals(signal, room.getAbortSignal());
      const p = runFlowTask(c, originWs ?? ws, () => background, plan.flowId, {
        roles: rList, mandate, initialHandoff, maxRepairRounds: plan.maxRepairRounds,
        startIndex: plan.startIndex, initialRepairRound: plan.repairRound, initialStageSeq: plan.initialStageSeq,
        initialLastRejectionSig: plan.lastRejectionSig, ...(wasPendingInputHeld ? { pendingInputHeld: true } : {}), signal: effSignal,
        ...(persistedSpec ? { graphSpec: persistedSpec, resumeGraph: true } : {}),
        ...(opts?.targetNodeId ? { resumeTargetNodeId: opts.targetNodeId } : {}),
        ...(opts?.replyText ? { resumeReplyText: opts.replyText } : {}),
        ...(opts?.preExistingWaitingIds ? { preExistingWaitingIds: opts.preExistingWaitingIds } : {}),
      });
      if (!background) return await p;
      void p.catch(() => {});
      return { resumed: true, flowId: plan.flowId, cwd, startIndex: plan.startIndex, background: true, status: "running", roleChain: plan.roleChain };
    },
    shutdown: async () => {
      try { room.dispose(); } catch {}
      if (inFlightTasks.size > 0) {
        await Promise.race([Promise.allSettled([...inFlightTasks]), Bun.sleep(2_000)]);
      }
      try { await sessionPool.disposeAll(); } catch {}
      try { store.close(); } catch {}
      ws.trackers.clear();
      ws.baselines.clear();
    },
  };
  return ws;
}
