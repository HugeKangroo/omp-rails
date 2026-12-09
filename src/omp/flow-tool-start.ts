import { recordDiagnostic } from "../core/diagnostics.ts";
import { isActiveFlowStatus } from "../core/flow-recovery.ts";
import { projectDeadCheckpointAsInterrupted } from "../core/store.ts";
import { evaluateGraphCapabilityPreflight, evaluateStartPreflight } from "./flow-preflight.ts";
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
  confirmedPlan?: { cwd: string; role: string; sourceFlowId: string };
  hub: WorkspaceHub; originWs: ManagedWorkspace; activeRole: RoleSpec | null; params: Record<string, unknown>;
  reqCwd?: string; ctx: any; signal?: AbortSignal; toolResult: (payload: unknown, isError?: boolean) => unknown;
}

export { executePauseFlow } from "./flow-control.ts";

export async function executeStartFlowTool(input: StartFlowToolInput): Promise<unknown> {
  const { hub, originWs, activeRole, params, reqCwd, ctx, signal, toolResult } = input;
  const targetWs = hub.resolveTargetWorkspace(originWs, reqCwd, ctx);
  targetWs.refresh(ctx);
  const sid = originWs.getSessionId(ctx), goal = asString(params.goal);
  const verifyFromFlowId = asString(params.verifyFromFlowId), supersedesFlowId = asString(params.supersedesFlowId);
  const followup = verifyFromFlowId ? resolveVerifyFollowupContext(targetWs, verifyFromFlowId) : null;
  const crossLineage = !followup && supersedesFlowId
    ? resolveCrossFlowLineageContext(targetWs, { supersedesFlowId })
    : null;
  const priorSessionMandate = targetWs.store.getActiveMandate({ sessionId: sid });
  const existingMandate = goal || followup ? null : priorSessionMandate;
  const effectiveGoal = goal ?? followup?.defaultGoal ?? existingMandate?.goal;
  if (!effectiveGoal) throw new Error("enhance_flow_start requires a goal or an active mandate.");

  // Preserve parse failures for explicitly requested roles rejected before graph compilation.
  const requested = new Set(asStringArray(params.roles));
  const addRole = (v: unknown) => { const s = asString(v); if (s) requested.add(s); };
  for (const key of ["workerRole", "reviewerRole", "verifierRole"] as const) addRole(params[key]);
  for (const objKey of ["joinRole", "contract"] as const) {
    const o = params[objKey];
    if (o && typeof o === "object" && !Array.isArray(o)) addRole((o as Record<string, unknown>).role);
  }
  for (const listKey of ["nodes", "shards", "workers", "adversaries"] as const) {
    const list = params[listKey];
    if (Array.isArray(list)) for (const item of list) if (item && typeof item === "object") addRole((item as Record<string, unknown>).role);
  }
  const preflight = evaluateStartPreflight({ targetWs, requestedRoleIds: requested });
  if (!preflight.ok) return toolResult(preflight.payload, true);
  const issues = (targetWs.roleDiagnostics ?? []).flatMap(({ roleId, error }) =>
    roleId && requested.has(roleId) && !targetWs.roles.has(roleId) ? [{ roleId, message: error }] : []);
  if (issues.length) return toolResult({
    started: false, invalidGraph: true, issues, error: issues.map(i => i.message).join(" | "),
  }, true);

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
  const capBlocked = evaluateGraphCapabilityPreflight({ cwd: targetWs.cwd, spec: built.spec, rolesMap: targetWs.roles });
  if (capBlocked) return toolResult(capBlocked.payload, true);
  const { roles, spec, validation, isGraphMode } = built;
  // Dispatch previews include node-specific contracts. Freeze the underlying role
  // definitions so a later instance cannot overwrite another instance's rules.
  const baseRoles = roles.map(role => targetWs.roles.get(role.id)!);
  const perm = canRoleUseCompanionTool(activeRole, "enhance_flow_start", "start", roles);
  if (!perm.allowed) throw new Error(perm.reason);
  const dispatchCheck = hub.inputSync.dispatchGuard.checkStartAllowed({
    ws: targetWs, sessionId: sid, userTurnKey: hub.inputSync.getCurrentUserTurn(sid), basedOnFlowId: asString(params.basedOnFlowId),
    basedOnRev: typeof params.basedOnRev === "number" && Number.isInteger(params.basedOnRev) ? params.basedOnRev : undefined,
  });
  if (!dispatchCheck.allowed) return toolResult(dispatchCheck.payload);
  if (targetWs.room.hasActiveLeaseOwnership()) {
    const activeId = targetWs.room.getSnapshot().flowId ?? "unknown";
    return toolResult({ error: `项目 ${targetWs.cwd} 已有正在运行的协作 Flow (${activeId})；可通过 steer 留言、/flow 查看、/pause 暂停或 cancel 取消。`, started: false, busy: true, cwd: targetWs.cwd, activeFlowId: activeId, ownerPid: process.pid }, true);
  }
  const unresolved = !targetWs.store.isClosed()
    ? targetWs.store.listFlowCheckpoints(12)
        .map((cp) => (cp.status === "running" ? projectDeadCheckpointAsInterrupted(cp) : cp))
        .find((cp) => isActiveFlowStatus(cp.status))
    : undefined;
  if (unresolved) {
    const statusText = unresolved.status === "waiting_input" ? "等待拍板" : unresolved.status === "interrupted" ? "已暂停" : "运行中";
    return toolResult({
      started: false, busy: true, activeFlowBlocked: true, cwd: targetWs.cwd,
      activeFlowId: unresolved.flowId, activeStatus: unresolved.status, activeGoal: unresolved.goal,
      ...(unresolved.status === "running" && unresolved.ownerPid ? { ownerPid: unresolved.ownerPid } : {}),
      error: `当前项目已有未收口的当前任务 (${unresolved.flowId} [${statusText}]: ${unresolved.goal})。单会话仅保持 1 个活跃任务：请先继续/回复该任务，或先取消它后再启动新任务。`,
    }, true);
  }
  const effectiveRoutingMode = stricterRoutingMode(originWs.settings.flowRoutingMode, targetWs.settings.flowRoutingMode);
  const plan = input.confirmedPlan;
  const confirmedHere = plan && verifyFromFlowId && plan.cwd === targetWs.cwd && plan.sourceFlowId === verifyFromFlowId
    && roles.length === 1 && roles[0]?.id === plan.role;
  if (effectiveRoutingMode === "manual" && !confirmedHere) {
    const culprit = targetWs.settings.flowRoutingMode === "manual" ? targetWs : originWs;
    const src = culprit.settingSources?.flowRoutingMode ?? { layer: "default" as const };
    const suggestion = src.layer === "project"
      ? `Automatic Flow dispatch is disabled (flowRoutingMode=manual, overridden by project file ${src.filePath ?? ".omp/plugin-overrides.json"}). Update or remove that project override, or run /coord untrust ${culprit.cwd}.`
      : `Automatic Flow dispatch is disabled (flowRoutingMode=manual, source=${src.layer}${src.filePath ? ` ${src.filePath}` : ""}). Update or remove flowRoutingMode in ${src.filePath ?? ".omp/plugin-overrides.json / omp-plugins.lock.json"}.`;
    return toolResult({ started: false, blockedByRoutingMode: "manual", effectiveRoutingModeSource: src, blockedWorkspaceCwd: culprit.cwd, suggestion });
  }
  if (effectiveRoutingMode === "ask" && !confirmedHere) {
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
      ctx, originWs, flowId, roles: baseRoles, mandate, initialHandoff, maxRepairRounds, background, initiatorText,
      ...(background ? {} : { signal }),
      ...(isGraphMode ? { graphSpec: spec, graphValidation: effValidation } : {}),
      ...(effSourceFlowId ? { verifiedSourceFlowId: effSourceFlowId } : {}),
      ...(effInheritedChecks?.length ? { inheritedVerificationChecks: effInheritedChecks } : {}),
    });
    hub.syncGlobalUi(ctx, originWs);
    if ((started as Record<string, unknown>)?.detachedOnUserInput === true) {
      return toolResult(started);
    }
    const meta = followup
      ? {
        verifiedSourceFlowId: followup.sourceFlowId, artifactIntegrity: followup.artifactChecks, hasArtifactDrift: followup.hasArtifactDrift,
        ...(followup.sourcePreview ? { sourcePreview: followup.sourcePreview, artifactIntegrityTarget: "main_workspace" } : {}),
      }
      : (supersedesFlowId && crossLineage ? { verifiedSourceFlowId: supersedesFlowId, hasArtifactDrift: crossLineage.hasArtifactDrift } : {});
    const hasExplicitContract = Boolean(
      followup || supersedesFlowId || reqCoverage?.length || reqContracts?.length || reqAssertions?.length,
    );
    const decorated = decorateFlowDeliveryPayload(
      {
        ...(started as object),
        compiledDispatch: buildCompiledDispatchSummary(spec, effValidation, { roles, hasExplicitVerificationContract: hasExplicitContract }),
        ...meta,
        ...(targetWs.trustNotice ? { trustNotice: targetWs.trustNotice } : {}),
        ...(preflight.warnings.length > 0 ? { preflightWarnings: preflight.warnings } : {}),
      },
      { ...(effInheritedChecks?.length ? { inheritedChecks: effInheritedChecks } : {}), independentRoles: collectIndependentRoleIds(targetWs.roles) },
    );
    return toolResult(
      background
        ? { ...decorated, mandateId: mandate.id, mandateRev: mandate.rev }
        : enrichAuthoritativeFlowPayload(targetWs, decorated, { flowId, mandateId: mandate.id, initialMandateRev, initialGoal }),
    );
  } catch (startErr) {
    if (!targetWs.room.hasActiveLeaseOwnership() || targetWs.room.getSnapshot().flowId !== flowId) {
      try { targetWs.store.releaseProjectFlowLease(flowId, preflightLease.leaseToken); }
      catch (err) { recordDiagnostic("flow-start:lease", `Failed to release preflight lease for "${flowId}"`, { cwd: targetWs.cwd, error: err }); }
    }
    throw startErr;
  }
}
