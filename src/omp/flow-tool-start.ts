import { canRoleUseCompanionTool } from "../core/policy.ts";
import { stricterRoutingMode } from "../core/settings.ts";
import type { HandoffEnvelope, RoleSpec } from "../core/types.ts";
import { parseCheckAssertionsInput } from "../flow/check-assertions.ts";
import { collectIndependentRoleIds, resolveCrossFlowLineageContext } from "./cross-flow-lineage.ts";
import { captureUserTranscriptCursor, enrichAuthoritativeFlowPayload } from "./flow-delivery.ts";
import { parsePatchEvidenceContracts, parsePatchExpectedCoverage } from "./flow-scope-sync.ts";
import { buildAndValidateStartGraph, buildCompiledDispatchSummary, formatGraphWavesSummary } from "./graph-dispatch.ts";
import type { WorkspaceHub } from "./hub.ts";
import { decorateFlowDeliveryPayload, resolveVerifyFollowupContext } from "./hub-helpers.ts";
import type { ManagedWorkspace } from "./workspace.ts";

const asString = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const asStringArray = (v: unknown): string[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const items = v.filter((it): it is string => typeof it === "string" && it.trim().length > 0);
  return items.length > 0 ? items : undefined;
};

export interface StartFlowToolInput {
  hub: WorkspaceHub; originWs: ManagedWorkspace; activeRole: RoleSpec | null; params: Record<string, unknown>;
  reqCwd?: string; ctx: any; signal?: AbortSignal; toolResult: (payload: unknown, isError?: boolean) => unknown;
}

export async function executePauseFlow(
  hub: WorkspaceHub, originWs: ManagedWorkspace, params: { flowId?: string; cwd?: string; message?: string }, ctx: any,
): Promise<{ paused: boolean; resumable: boolean; cwd: string; flowId: string | null; status: string; alreadyPaused?: boolean; reason?: string }> {
  const reqFlowId = params.flowId?.trim() || undefined, reqCwd = params.cwd?.trim() || undefined;
  const targetWs = hub.resolveFlowWorkspace(originWs, { flowId: reqFlowId, cwd: reqCwd }, ctx, (w) => w.room.hasActiveLeaseOwnership());
  const snap = targetWs.room.getSnapshot();
  const targetFlowId = reqFlowId ?? snap.flowId ?? undefined;
  if (targetFlowId && targetWs.room.hasActiveLeaseOwnership() && snap.flowId === targetFlowId) {
    const paused = await targetWs.room.pauseActiveFlow(params.message, ctx);
    for (let i = 0; i < 40 && targetWs.room.getSnapshot().status === "running"; i += 1) await Bun.sleep(25);
    if (!targetWs.store.isClosed()) { try { targetWs.store.resolvePendingFlowInput(targetFlowId, { classification: "pause", status: "resolved" }); } catch {} }
    hub.syncGlobalUi(ctx, originWs);
    const after = targetWs.room.getSnapshot();
    return { paused, resumable: targetWs.room.isResumable(), cwd: targetWs.cwd, flowId: targetFlowId, status: after.status, ...(after.reason ? { reason: after.reason } : {}) };
  }
  const cp = targetFlowId && !targetWs.store.isClosed() ? targetWs.store.getFlowCheckpoint(targetFlowId) : null;
  if (cp && (cp.status === "waiting_input" || cp.status === "interrupted")) {
    if (!targetWs.store.isClosed()) { try { targetWs.store.resolvePendingFlowInput(cp.flowId, { classification: "pause", status: "resolved" }); } catch {} }
    return { paused: true, alreadyPaused: true, resumable: true, cwd: targetWs.cwd, flowId: cp.flowId, status: cp.status };
  }
  const activeLeases = !targetWs.store.isClosed() ? targetWs.store.listActiveFlowLeases() : [];
  const activeLease = reqFlowId
    ? (activeLeases.find((l) => l.flowId === reqFlowId) ?? null)
    : (!targetWs.store.isClosed() ? (targetWs.store.getProjectFlowLease() ?? activeLeases[0] ?? null) : null);
  if (activeLease) {
    return {
      paused: false,
      resumable: false,
      cwd: targetWs.cwd,
      flowId: activeLease.flowId,
      status: "running",
      reason: `Flow "${activeLease.flowId}" is actively running in another OMP window (pid=${activeLease.ownerPid}).`,
    };
  }
  return { paused: false, resumable: false, cwd: targetWs.cwd, flowId: targetFlowId ?? null, status: cp?.status ?? snap.status, reason: "No running Flow in target workspace to pause." };
}

export async function executeStartFlowTool(input: StartFlowToolInput): Promise<unknown> {
  const { hub, originWs, activeRole, params, reqCwd, ctx, signal, toolResult } = input;
  const targetWs = hub.resolveTargetWorkspace(originWs, reqCwd, ctx);
  targetWs.refresh(ctx);
  const sid = originWs.getSessionId(ctx), goal = asString(params.goal);
  const verifyFromFlowId = asString(params.verifyFromFlowId), supersedesFlowId = asString(params.supersedesFlowId);
  const followup = verifyFromFlowId ? resolveVerifyFollowupContext(targetWs, verifyFromFlowId) : null;
  const crossLineage = !followup ? resolveCrossFlowLineageContext(targetWs, { originSessionId: sid, supersedesFlowId }) : null;
  const priorSessionMandate = targetWs.store.getActiveMandate({ sessionId: sid });
  const existingMandate = goal || followup ? null : priorSessionMandate;
  const effectiveGoal = goal ?? followup?.defaultGoal ?? existingMandate?.goal;
  if (!effectiveGoal) throw new Error("enhance_flow_start requires a goal or an active mandate.");

  const built = buildAndValidateStartGraph({
    params, goal: effectiveGoal, cwd: targetWs.cwd, rolesMap: targetWs.roles,
    defaultMaxRepairRounds: targetWs.settings.flowMaxRepairRounds,
    defaultMaxCostUsd: targetWs.settings.flowMaxCostUsd,
    defaultMaxWallClockSec: targetWs.settings.flowMaxWallClockSec,
    defaultSoloBlindCritiqueMode: targetWs.settings.soloBlindCritiqueMode,
    escalationBrainModel: targetWs.settings.brainModel,
    escalateAfterFailures: targetWs.settings.escalateToBrainAfterFailures,
  });
  if (!built.validation.ok) return toolResult({ started: false, invalidGraph: true, issues: built.validation.issues, error: `Flow graph validation failed: ${built.validation.issues.map((i) => i.message).join(" | ")}` }, true);
  const { roles, spec, validation, isGraphMode } = built;
  const perm = canRoleUseCompanionTool(activeRole, "enhance_flow_start", "start", roles);
  if (!perm.allowed) throw new Error(perm.reason);
  const dispatchCheck = hub.inputSync.dispatchGuard.checkStartAllowed({
    ws: targetWs, sessionId: sid, userTurnKey: hub.inputSync.getCurrentUserTurn(sid), basedOnFlowId: asString(params.basedOnFlowId),
    basedOnRev: typeof params.basedOnRev === "number" && Number.isInteger(params.basedOnRev) ? params.basedOnRev : undefined,
  });
  if (!dispatchCheck.allowed) return toolResult(dispatchCheck.payload);
  if (targetWs.room.hasActiveLeaseOwnership()) {
    const activeId = targetWs.room.getSnapshot().flowId ?? "unknown";
    return toolResult({ error: `项目 ${targetWs.cwd} 已有正在运行的协作 Flow (${activeId})；可通过 steer 留言、/flow 查看或 cancel 取消。`, started: false, busy: true, cwd: targetWs.cwd, activeFlowId: activeId, ownerPid: process.pid }, true);
  }
  const maxConc = originWs.settings.maxConcurrentFlows ?? 4;
  const runningGlobal = hub.getAllFlowSummaries().filter((s) => s.status === "running");
  if (runningGlobal.length >= maxConc) {
    return toolResult({
      started: false,
      busy: true,
      maxConcurrentFlows: maxConc,
      runningFlowIds: runningGlobal.map((s) => s.flowId),
      error: `已达跨项目后台并发上限 (${runningGlobal.length}/${maxConc})；请等待在跑任务完成或在 /settings 中调高 maxConcurrentFlows。`,
    }, true);
  }
  const effectiveRoutingMode = stricterRoutingMode(originWs.settings.flowRoutingMode, targetWs.settings.flowRoutingMode);
  if (effectiveRoutingMode === "manual") {
    const culprit = targetWs.settings.flowRoutingMode === "manual" ? targetWs : originWs;
    const src = culprit.settingSources?.flowRoutingMode ?? { layer: "default" as const };
    const suggestion = src.layer === "project"
      ? `Automatic Flow dispatch is disabled (flowRoutingMode=manual, overridden by project file ${src.filePath ?? ".omp/plugin-overrides.json"}). Update or remove that project override, or run /coord untrust ${culprit.cwd}.`
      : `Automatic Flow dispatch is disabled (flowRoutingMode=manual, source=${src.layer}${src.filePath ? ` ${src.filePath}` : ""}). Enable auto or ask in /settings → Plugins → omp-enhance.`;
    return toolResult({ started: false, blockedByRoutingMode: "manual", effectiveRoutingModeSource: src, blockedWorkspaceCwd: culprit.cwd, suggestion });
  }
  if (effectiveRoutingMode === "ask") {
    const planSummary = isGraphMode ? formatGraphWavesSummary(spec, validation) : roles.map((r) => r.id).join(" → ");
    if (ctx?.hasUI) {
      if (typeof ctx?.ui?.confirm !== "function") return toolResult({ started: false, declined: true, reason: "Interactive confirmation unavailable under flowRoutingMode=ask." });
      if ((await ctx.ui.confirm("启动后台专员协作 Flow？", `目录: ${targetWs.cwd}\n编排计划: ${planSummary}\n目标: ${effectiveGoal}`)) !== true) return toolResult({ started: false, declined: true, reason: "User declined multi-role Flow dispatch." });
    } else if (params.confirmed !== true) {
      return toolResult({ started: false, requiresConfirmation: true, cwd: targetWs.cwd, goal: effectiveGoal, planSummary, roles: roles.map((r) => r.id), reason: 'flowRoutingMode is "ask" without interactive UI; confirm the plan and re-call with confirmed=true to start.' });
    }
  }

  const flowId = `flow-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const hasExplicitGraph = Array.isArray(params.nodes) || Boolean(asString(params.preset));
  const effectiveLeaseMode = hasExplicitGraph ? validation.leaseMode : "write_main";
  const preflightLease = effectiveLeaseMode === "write_main"
    ? targetWs.store.acquireProjectFlowLease(flowId, process.pid)
    : targetWs.store.acquireScopedFlowLease(flowId, effectiveLeaseMode, process.pid);
  try {
    const reqNonGoals = (asStringArray(params.nonGoals) ?? []).map((g) => (g.toLowerCase().startsWith("non-goal") ? g : `Non-goal: ${g}`));
    const reqConstraints = [...new Set([...(followup?.mergedConstraints ?? []), ...(asStringArray(params.constraints) ?? []), ...reqNonGoals])];
    const reqAcceptance = [...new Set([...(followup?.pendingVerification ?? []), ...(asStringArray(params.acceptance) ?? [])])];
    const reqCoverage = parsePatchExpectedCoverage(params.expectedCoverage);
    const reqContracts = parsePatchEvidenceContracts(params.evidenceContracts);
    const reqAssertions = parseCheckAssertionsInput(params.checkAssertions);
    const startCursor = captureUserTranscriptCursor(ctx);
    const rawUserPrompt = !followup
      ? (startCursor?.lastUserText?.trim() || hub.inputSync.getCurrentUserText(sid)?.trim() || undefined)
      : undefined;
    const mandate = (goal || followup)
      ? targetWs.store.upsertMandate({
          goal: effectiveGoal, ...(rawUserPrompt ? { userPrompt: rawUserPrompt } : {}),
          constraints: reqConstraints, acceptance: reqAcceptance, flowId,
          ...(reqCoverage !== undefined ? { expectedCoverage: reqCoverage } : {}),
          ...(reqContracts !== undefined ? { evidenceContracts: reqContracts } : {}),
          ...(reqAssertions !== undefined ? { checkAssertions: reqAssertions } : {}),
        })
      : (existingMandate!.flowId ? existingMandate! : targetWs.store.upsertMandate({ id: existingMandate!.id, goal: existingMandate!.goal, flowId }));
    const initiatorText = rawUserPrompt || mandate.userPrompt || effectiveGoal;
    const initialHandoffId = asString(params.initialHandoffId);
    let initialHandoff: HandoffEnvelope | null = initialHandoffId
      ? (targetWs.store.getHandoff(initialHandoffId) ?? (originWs !== targetWs ? originWs.store.getHandoff(initialHandoffId) : null))
      : followup?.initialHandoff
        ?? (!goal ? targetWs.store.getLatestHandoff(mandate.id) : (priorSessionMandate ? targetWs.store.getLatestHandoff(priorSessionMandate.id) : null));
    if (!initialHandoff && targetWs.cwd === originWs.cwd && roles.length > 0) {
      initialHandoff = hub.seedLocalChangesHandoff(originWs, sid, mandate, roles[0]!.id);
    }
    const maxRepairRounds = spec.policies.maxRepairRounds;
    const background = params.wait === true ? false : Boolean(ctx?.hasUI);
    const initialMandateRev = mandate.rev, initialGoal = mandate.goal;
    const curTurnKey = hub.inputSync.getCurrentUserTurn(sid);
    hub.inputSync.dispatchGuard.recordFlowStartCursor(flowId, startCursor);
    if (curTurnKey) {
      hub.inputSync.dispatchGuard.recordDispatch({
        sessionId: sid, userTurnKey: curTurnKey, cwd: targetWs.cwd, flowId,
        mandateId: mandate.id, initialMandateRev, initialGoal, createdAt: new Date().toISOString(),
        ...(startCursor ? { startUserTurnKey: startCursor.lastUserTurnKey, startUserMsgCount: startCursor.count, startUserText: startCursor.lastUserText } : {}),
      });
    }
    const effValidation = { ...validation, leaseMode: effectiveLeaseMode };
    const effInheritedChecks = followup?.inheritedChecks ?? crossLineage?.inheritedChecks;
    const effSourceFlowId = followup?.sourceFlowId ?? (supersedesFlowId ? crossLineage?.sourceFlowIds[0] : undefined);
    const started = await targetWs.startManagedFlow({
      ctx, originWs, flowId, roles, mandate, initialHandoff, maxRepairRounds, background, initiatorText,
      ...(background ? {} : { signal, registerSyncWait: (h) => hub.inputSync.registerSyncWait({ sessionId: sid, ws: targetWs, ...h }) }),
      ...(isGraphMode ? { graphSpec: spec, graphValidation: effValidation } : {}),
      ...(effSourceFlowId ? { verifiedSourceFlowId: effSourceFlowId } : {}),
      ...(effInheritedChecks?.length ? { inheritedVerificationChecks: effInheritedChecks } : {}),
    });
    hub.syncGlobalUi(ctx, originWs);
    if ((started as Record<string, unknown>)?.detachedOnUserInput === true) {
      return toolResult(started);
    }
    const meta = followup
      ? { verifiedSourceFlowId: followup.sourceFlowId, artifactIntegrity: followup.artifactChecks, hasArtifactDrift: followup.hasArtifactDrift }
      : (supersedesFlowId && crossLineage ? { verifiedSourceFlowId: supersedesFlowId, hasArtifactDrift: crossLineage.hasArtifactDrift } : {});
    const decorated = decorateFlowDeliveryPayload(
      { ...(started as object), compiledDispatch: buildCompiledDispatchSummary(spec, effValidation), ...meta, ...(targetWs.trustNotice ? { trustNotice: targetWs.trustNotice } : {}) },
      { ...(effInheritedChecks?.length ? { inheritedChecks: effInheritedChecks } : {}), independentRoles: collectIndependentRoleIds(targetWs.roles) },
    );
    return toolResult(
      background
        ? { ...decorated, mandateId: mandate.id, mandateRev: mandate.rev }
        : enrichAuthoritativeFlowPayload(targetWs, decorated, { flowId, mandateId: mandate.id, initialMandateRev, initialGoal }),
    );
  } catch (startErr) {
    if (!targetWs.room.hasActiveLeaseOwnership() || targetWs.room.getSnapshot().flowId !== flowId) {
      try { targetWs.store.releaseProjectFlowLease(flowId, preflightLease.leaseToken); } catch {}
    }
    throw startErr;
  }
}
