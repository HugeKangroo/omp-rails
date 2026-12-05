import { checkFlowCapacity, FlowCapacityError } from "./flow-runtime-policy.ts";
import { authorizeBudgetTool, checkpointBudgetPause, readCheckpointMachine } from "./budget-authority.ts";
import { getBudgetPause } from "../flow/budget-pause.ts";
import { canRoleDispatch, canRoleUseCompanionTool } from "../core/policy.ts";
import { computeSettlementKey, ProjectBusyError, projectDeadCheckpointAsInterrupted } from "../core/store.ts";
import type { FlowMachineState } from "../core/types.ts";
import { appendBoardEntrySafe, PENDING_INPUT_HOLD_PREFIX } from "../flow/board.ts";
import { evaluateHumanReply } from "../flow/human-policy.ts";
import { getUnmetResumeDependencies } from "../flow/machine-helpers.ts";
import { isCheckpointResumable, parseDirectedSteer, snapshotFromCheckpoint } from "../flow/state.ts";
import { migrateLegacySubStateMachine, resolveLegacyTargetNodeId } from "../flow/workflow.ts";
import { captureUserTranscriptCursor, enrichAuthoritativeFlowPayload } from "./flow-delivery.ts";
import { classifyBusyUserInput, isReadOnlySlashCommand, waitForFlowSettlement } from "./flow-input-sync.ts";
import { applySteerScopeRevision } from "./flow-scope-sync.ts";
import {
  buildFlowControlParameters,
  buildFlowStartParameters,
  buildFlowStatusParameters,
  buildFlowSteerParameters,
  type SchemaKitLike,
} from "./flow-schema.ts";
import { executeCancelFlow, executePauseFlow } from "./flow-control.ts";
import { executeStartFlowTool } from "./flow-tool-start.ts";
import { parsePatchObject } from "./graph-dispatch.ts";
import type { WorkspaceHub } from "./hub.ts";
import {
  areWaitingNodesSingleGroup,
  collectNonTerminalFlowCandidates,
  collectResumableFlowCandidates,
  decorateFlowDeliveryPayload,
  persistHeldHumanDecision,
} from "./hub-helpers.ts";
import type { ManagedWorkspace } from "./workspace.ts";

const asString = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const toolResult = (payload: unknown, isError = false) => ({
  content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  ...(isError ? { isError: true } : {}),
});
const toolError = (error: unknown) =>
  error instanceof FlowCapacityError ? toolResult(error.payload(), true) : error instanceof ProjectBusyError
    ? toolResult(
        {
          error: error.message,
          started: false,
          busy: true,
          cwd: error.cwd,
          activeFlowId: error.activeFlowId,
          ownerPid: error.ownerPid,
        },
        true,
      )
    : toolResult({ error: error instanceof Error ? error.message : String(error) }, true);

export { executeCancelFlow } from "./flow-control.ts";

const markSettledOutboxDelivered = (ws: ManagedWorkspace, flowId: string, sid: string, settled: Record<string, unknown>): void => {
  if (settled.waitTimedOut || ws.store.isClosed()) return;
  const cpDone = ws.store.getFlowCheckpoint(flowId);
  const sk = cpDone ? computeSettlementKey(snapshotFromCheckpoint(cpDone, ws.cwd)) : null;
  if (sk) { try { ws.store.markFlowSettlementDelivered(flowId, sk, sid); } catch {} }
};

type RegisterToolFn = (input: {
  name: string;
  label: string;
  description: string;
  approval?: "read" | "write" | "exec";
  parameters: unknown;
  execute: (params: Record<string, unknown>, ctx: any, signal?: AbortSignal, toolCallId?: string) => Promise<unknown>;
}) => void;

export function registerFlowTool(registerTool: RegisterToolFn, kit: SchemaKitLike, hub: WorkspaceHub): void {
  registerTool({
    name: "enhance_flow_start",
    label: "Enhance Flow Start",
    approval: "exec",
    description: "Start a Markov-isolated specialist Flow (linear roles or DAG nodes/presets) in the current or specified project directory (cwd).",
    parameters: buildFlowStartParameters(kit),
    async execute(params, ctx, signal) {
      try {
        const originWs = hub.getWorkspace(ctx);
        originWs.refresh(ctx);
        const activeRole = originWs.getActiveRole(ctx);
        return await executeStartFlowTool({ hub, originWs, activeRole, params, reqCwd: asString(params.cwd), ctx, signal, toolResult });
      } catch (error) {
        return toolError(error);
      }
    },
  });

  registerTool({
    name: "enhance_flow_status",
    label: "Enhance Flow Status",
    approval: "read",
    description: "Inspect status, stage transcripts, pending verification items, or list all specialist Flows across workspaces.",
    parameters: buildFlowStatusParameters(kit),
    async execute(params, ctx) {
      try {
        const originWs = hub.getWorkspace(ctx);
        originWs.refresh(ctx);
        const reqFlowId = asString(params.flowId), reqCwd = asString(params.cwd);
        if (params.list === true) {
          const flows = hub.getAllFlowSummaries();
          const pendingFollowUps = flows.filter((f) => f.pendingFollowUp);
          return toolResult({ cwd: originWs.cwd, flows, ...(pendingFollowUps.length ? { pendingFollowUps } : {}), runningJobs: hub.getAllRunningJobs() });
        }
        const enrichStatus = (ws: ManagedWorkspace, raw: Record<string, unknown>) => {
          const dec = decorateFlowDeliveryPayload(raw);
          return typeof raw.flowId === "string" && raw.flowId ? enrichAuthoritativeFlowPayload(ws, dec, { flowId: raw.flowId }) : dec;
        };
        if (reqFlowId) {
          const targetWs = hub.resolveFlowWorkspace(originWs, { flowId: reqFlowId, cwd: reqCwd }, ctx);
          if (targetWs.room.hasActiveLeaseOwnership() && targetWs.room.getSnapshot().flowId === reqFlowId) {
            return toolResult(enrichStatus(targetWs, { cwd: targetWs.cwd, ...targetWs.room.getSnapshot(), resumable: targetWs.room.isResumable() }));
          }
          const rawCp = !targetWs.store.isClosed() ? targetWs.store.getFlowCheckpoint(reqFlowId) : null;
          const cp = rawCp ? projectDeadCheckpointAsInterrupted(rawCp) : null;
          if (cp) return toolResult(enrichStatus(targetWs, { cwd: targetWs.cwd, ...snapshotFromCheckpoint(cp, targetWs.cwd), resumable: isCheckpointResumable(cp) }));
          if (targetWs.room.getSnapshot().flowId === reqFlowId) return toolResult(enrichStatus(targetWs, { cwd: targetWs.cwd, ...targetWs.room.getSnapshot(), resumable: targetWs.room.isResumable() }));
          throw new Error(`Unknown flowId "${reqFlowId}".`);
        }
        if (reqCwd) {
          const targetWs = hub.resolveTargetWorkspace(originWs, reqCwd, ctx);
          const rawLatest = !targetWs.room.hasActiveLeaseOwnership() && !targetWs.store.isClosed() ? targetWs.store.getLatestFlowCheckpoint() : null;
          const latest = rawLatest ? projectDeadCheckpointAsInterrupted(rawLatest) : null;
          const snap = latest ? snapshotFromCheckpoint(latest, targetWs.cwd) : targetWs.room.getSnapshot();
          return toolResult(enrichStatus(targetWs, { cwd: targetWs.cwd, ...snap, resumable: latest ? isCheckpointResumable(latest) : targetWs.room.isResumable(), ...(targetWs.trustNotice ? { trustNotice: targetWs.trustNotice } : {}) }));
        }
        const rawOrigin = !originWs.room.hasActiveLeaseOwnership() && !originWs.store.isClosed() ? originWs.store.getLatestFlowCheckpoint() : null;
        const latestOrigin = rawOrigin ? projectDeadCheckpointAsInterrupted(rawOrigin) : null;
        const baseSnap = latestOrigin ? snapshotFromCheckpoint(latestOrigin, originWs.cwd) : originWs.room.getSnapshot();
        const flows = hub.getAllFlowSummaries();
        const pendingFollowUps = flows.filter((f) => f.pendingFollowUp);
        return toolResult(enrichStatus(originWs, {
          cwd: originWs.cwd, ...baseSnap,
          resumable: latestOrigin ? isCheckpointResumable(latestOrigin) : originWs.room.isResumable(),
          flows, ...(pendingFollowUps.length ? { pendingFollowUps } : {}), runningJobs: hub.getAllRunningJobs(),
        }));
      } catch (error) {
        return toolError(error);
      }
    },
  });

  registerTool({
    name: "enhance_flow_steer",
    label: "Enhance Flow Steer",
    approval: "exec",
    description: "Send supplemental guidance (supplement) or atomically revise goal/acceptance/constraints (revise) on an active or paused Flow.",
    parameters: buildFlowSteerParameters(kit),
    async execute(params, ctx, signal, toolCallId) {
      try {
        const originWs = hub.getWorkspace(ctx);
        originWs.refresh(ctx);
        const activeRole = originWs.getActiveRole(ctx);
        const perm = canRoleUseCompanionTool(activeRole, "enhance_flow_steer");
        if (!perm.allowed) throw new Error(perm.reason);
        const reqFlowId = asString(params.flowId), reqCwd = asString(params.cwd);
        const msg = asString(params.message) ?? asString(params.goal);
        if (!msg) throw new Error("enhance_flow_steer requires a message.");
        let targetWs: ManagedWorkspace;
        let resolvedFlowId = reqFlowId;
        if (reqFlowId) {
          targetWs = hub.resolveFlowWorkspace(originWs, { flowId: reqFlowId, cwd: reqCwd }, ctx);
        } else {
          const scopeWorkspaces = reqCwd ? [hub.resolveTargetWorkspace(originWs, reqCwd, ctx)] : hub.hydrateTrackedWorkspaces(originWs, ctx);
          const candidates = collectNonTerminalFlowCandidates(scopeWorkspaces);
          if (candidates.length > 1) {
            const choices = candidates.map((c) => `${c.flowId} (${c.cwd}) [${c.status}: ${c.goal}]`).join("; ");
            return toolResult({
              ok: false, ambiguous: true, requiresFlowId: true,
              ...(reqCwd ? { cwd: scopeWorkspaces[0]!.cwd } : {}),
              candidates: candidates.map(({ cwd, flowId, status, goal, roleChain }) => ({ cwd, flowId, status, goal, roleChain })),
              error: `Multiple active/paused Flows exist; specify flowId or cwd (${choices}).`,
            }, true);
          }
          targetWs = candidates[0]?.ws ?? scopeWorkspaces[0] ?? originWs;
          resolvedFlowId = candidates[0]?.flowId ?? targetWs.room.getSnapshot().flowId ?? undefined;
        }
        if (!resolvedFlowId) throw new Error(`No active or resumable Flow found in ${targetWs.cwd}.`);
        const sid = originWs.getSessionId(ctx);
        const nonHumanOrigin = hub.inputSync.getNonHumanTurnOrigin(sid, ctx);
        const { text: steerText, targetRole } = parseDirectedSteer(msg);
        const ownsLive = targetWs.room.hasActiveLeaseOwnership() && targetWs.room.getSnapshot().flowId === resolvedFlowId;
        const steerIdParam = asString(params.steerId) ?? asString(params.requestId) ?? asString(params.idempotencyKey);
        const prevCp = !targetWs.store.isClosed() ? targetWs.store.getFlowCheckpoint(resolvedFlowId) : null;
        const prevMandate = prevCp && !targetWs.store.isClosed() ? targetWs.store.getMandate(prevCp.mandateId) : null;
        const rawSteerSource = asString(params.steerSource), evidenceRef = asString(params.evidenceRef);
        const openPendingNow = targetWs.store.isClosed() ? [] : targetWs.store.listOpenPendingFlowInputs(resolvedFlowId).filter((p) => p.sessionId === sid);
        const requestedInputId = asString(params.sourceMessageId) ?? asString(params.requestId);
        const inputId = requestedInputId ?? (openPendingNow.length ? hub.inputSync.getBoundInputId(sid) : undefined);
        // On restart a single held request can be addressed by an explicit in-place
        // revision in its original session. Never infer a target from a queued input.
        const recovery = !inputId && prevCp?.status === "interrupted" && openPendingNow.length === 1
          && !hub.inputSync.getLastInputId(sid) && (asString(params.goal) || params.steerMode === "revise");
        const boundInput = recovery ? openPendingNow[0] : openPendingNow.find((p) => p.inputId === inputId);
        const userCur = captureUserTranscriptCursor(ctx), startCur = hub.inputSync.dispatchGuard.getFlowStartCursor(resolvedFlowId);
        const hasVerifiedNewUser = openPendingNow.length > 0 || Boolean(
          userCur && userCur.count > 0 && !isReadOnlySlashCommand(userCur.lastUserText) && classifyBusyUserInput(userCur.lastUserText) !== "query"
          && (startCur ? userCur.lastUserTurnKey !== startCur.turnKey : userCur.lastUserText.trim() !== (prevMandate?.userPrompt ?? "").trim()),
        );
        const forceCoord = Boolean(nonHumanOrigin) || rawSteerSource === "coordinator" || (canRoleDispatch(activeRole) && !hasVerifiedNewUser && (userCur !== null || asString(params.steerMode) === "supplement"));
        const steerSource: "user" | "coordinator" = forceCoord ? "coordinator" : "user";
        const attributionDowngraded = rawSteerSource === "user" && steerSource === "coordinator";
        const verifiedUserMessage = steerSource === "user" ? (boundInput?.text ?? userCur?.lastUserText?.trim() ?? undefined) : undefined;
        const scopeRev = applySteerScopeRevision(targetWs, resolvedFlowId, params, {
          sourceSessionId: sid, sourceMessageId: asString(params.sourceMessageId), toolCallId, steerSource,
          checkRevision: (pause) => {
            if (nonHumanOrigin) return {
              blockedByAuthorityGuard: true, turnOrigin: nonHumanOrigin,
              error: `Flow steering is blocked on a non-human-triggered (${nonHumanOrigin}) turn. Wait for direct user confirmation.`,
            };
            if (pause && boundInput && boundInput.text.trim() !== msg.trim()) {
              return { held: true, blockedByAuthorityGuard: true, error: "预算暂停中。当前修订与待判输入不一致。" };
            }
            if (pause && !authorizeBudgetTool(hub, resolvedFlowId, ctx, { action: "revise", reply: msg })) {
              return { held: true, blockedByAuthorityGuard: true, error: "预算暂停中。需要用户明确修订要求。" };
            }
          },
          resolvePendingInputId: steerSource === "user" ? boundInput?.inputId ?? null : null,
          ...(!ownsLive ? { steer: { ...(steerIdParam ? { steerId: steerIdParam } : {}), text: steerText, targetRole: targetRole ?? null, source: steerSource, ...(evidenceRef ? { evidenceRef } : {}) } } : {}),
        });
        if (scopeRev.denied) return toolResult({ ok: false, ...scopeRev.denied }, true);
        if (scopeRev.conflict) return toolResult({ ok: false, conflict: true, cwd: targetWs.cwd, flowId: resolvedFlowId, ...scopeRev.conflict }, true);
        const reuseIds = Array.isArray(params.reuseNodeIds) ? params.reuseNodeIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map((s) => s.trim()) : [];
        if (scopeRev.mandate && reuseIds.length > 0) {
          const st = targetWs.room.getSnapshot().flowId === resolvedFlowId
            ? targetWs.room.getPersistedMachineState()
            : (() => { try { const j = targetWs.store.getFlowCheckpoint(resolvedFlowId)?.machineStateJson; return j ? JSON.parse(j) as FlowMachineState : null; } catch { return null; } })();
          const reason = asString(params.reuseReason) ?? steerText;
          const atts = reuseIds.flatMap((nid) => {
            const ho = st?.nodes[nid]?.lastHandoff;
            if (!ho) return [];
            const artifactShas: Record<string, string> = {};
            for (const a of ho.artifacts) artifactShas[a.path] = a.sha256;
            for (const ch of ho.verificationScope?.checks ?? []) for (const [ip, sha] of Object.entries(ch.inputDigests ?? {})) if (!(ip in artifactShas)) artifactShas[ip] = sha;
            return [{
              nodeId: nid, fromRev: ho.mandateRev, toRev: scopeRev.mandate!.rev, reason, artifactShas,
              ...(prevMandate ? { fromGoal: prevMandate.goal, fromAcceptance: prevMandate.acceptance, fromConstraints: prevMandate.constraints } : {}),
              toGoal: scopeRev.mandate!.goal, toAcceptance: scopeRev.mandate!.acceptance, toConstraints: scopeRev.mandate!.constraints,
            }];
          });
          if (atts.length > 0) {
            targetWs.room.recordReuseAttestations(atts);
            appendBoardEntrySafe(targetWs.store, resolvedFlowId, { kind: "gate_result", speaker: "reuse_attestation", text: JSON.stringify(atts) });
          }
        }
        const scopeMeta = {
          ...(scopeRev.steerMode ? { steerMode: scopeRev.steerMode } : {}), steerSource,
          ...(attributionDowngraded ? { attributionDowngraded: true } : {}), ...(verifiedUserMessage ? { verifiedUserMessage } : {}),
          ...(scopeRev.mandate ? {
            ...(scopeRev.scopeUpdated ? { scopeUpdated: true } : {}), mandateRev: scopeRev.mandate.rev, goal: scopeRev.mandate.goal,
            ...(scopeRev.result?.deduped ? { deduped: true, appliedRev: scopeRev.result.appliedRev, superseded: scopeRev.result.superseded } : {}),
          } : {}),
        };
        const acknowledgeSteer = () => {
          if (steerSource !== "user" || !boundInput || scopeRev.result?.superseded) return;
          targetWs.store.resolvePendingFlowInput(boundInput.flowId, {
            sessionId: sid, inputId: boundInput.inputId, classification: scopeRev.steerMode === "supplement" ? "supplement" : "revision",
          });
        };
        if (ownsLive) {
          const extraC = scopeRev.steerMode === "supplement" && Array.isArray(params.constraints)
            ? params.constraints.filter((c): c is string => typeof c === "string" && c.trim().length > 0).map((c) => c.trim())
            : [];
          const liveMsg = extraC.length > 0 ? `${msg}\nAdditional constraints: ${extraC.join("; ")}` : msg;
          const res = scopeRev.result?.deduped
            ? { deliveryState: "deduped", delivered: true, deduped: true, activeStageId: targetWs.room.getSnapshot().activeStageId }
            : await targetWs.room.postUserSteer(liveMsg, ctx, { source: steerSource, ...(evidenceRef ? { evidenceRef } : {}) });
          if ("savedToCheckpoint" in res && res.savedToCheckpoint) acknowledgeSteer();
          if (scopeRev.preemptRecommended && scopeRev.result?.changed) await targetWs.room.preemptActiveStageForRevision();
          if (params.wait === true) {
            const settled = await waitForFlowSettlement(targetWs, resolvedFlowId, { minRev: scopeRev.mandate?.rev, signal });
            markSettledOutboxDelivered(targetWs, resolvedFlowId, sid, settled);
            return toolResult({ ok: true, ...scopeMeta, ...settled });
          }
          return toolResult({ ok: true, cwd: targetWs.cwd, flowId: resolvedFlowId, ...scopeMeta, ...res, status: targetWs.room.getSnapshot().status });
        }
        const liveCp = !targetWs.store.isClosed() ? targetWs.store.getFlowCheckpoint(resolvedFlowId) : null;
        if (!liveCp) throw new Error(`Unknown flowId "${resolvedFlowId}".`);
        const appended = scopeRev.result?.steer ?? targetWs.store.appendFlowSteer(resolvedFlowId, {
          ...(steerIdParam ? { steerId: steerIdParam } : {}), text: steerText, targetRole: targetRole ?? null, source: steerSource, ...(evidenceRef ? { evidenceRef } : {}),
        });
        acknowledgeSteer();
        if (!targetWs.room.isRunning() && targetWs.room.getSnapshot().flowId === resolvedFlowId && liveCp.status !== "running") {
          const updatedCp = targetWs.store.getFlowCheckpoint(resolvedFlowId);
          if (updatedCp) targetWs.room.syncFromCheckpoint(updatedCp, ctx);
        }
        const heldPending = liveCp.status === "interrupted" && (Boolean(scopeRev.result?.changed) || Boolean(snapshotFromCheckpoint(liveCp, targetWs.cwd).reason?.startsWith(PENDING_INPUT_HOLD_PREFIX)));
        if (heldPending) {
          const denied = checkFlowCapacity(originWs.settings, targetWs.settings, hub.getAllFlowSummaries());
          if (denied) return toolResult({ ...denied.payload(), ...scopeMeta, flowId: resolvedFlowId, steerId: appended.steerId, savedReply: true }, true);
          const background = params.wait === true ? false : Boolean(ctx?.hasUI);
          const resumed = await targetWs.resumeManagedFlow(ctx, background, background ? undefined : signal, originWs, resolvedFlowId);
          hub.syncGlobalUi(ctx, originWs);
          const dec = decorateFlowDeliveryPayload({ ok: true, steerId: appended.steerId, ...scopeMeta, ...(resumed as object), ...(targetWs.trustNotice ? { trustNotice: targetWs.trustNotice } : {}) });
          return toolResult(background ? dec : enrichAuthoritativeFlowPayload(targetWs, dec, { flowId: resolvedFlowId, mandateId: liveCp.mandateId }));
        }
        if (params.wait === true && liveCp.status === "running") {
          const settled = await waitForFlowSettlement(targetWs, resolvedFlowId, { minRev: scopeRev.mandate?.rev, timeoutMs: hub.remoteWaitTimeoutMs, signal });
          if (settled.waitTimedOut) {
            hub.watchRemoteFlowSettlement(targetWs, resolvedFlowId, sid, scopeRev.mandate?.rev ?? 1, originWs, ctx);
            return toolResult({ ok: true, steerId: appended.steerId, ...scopeMeta, ...settled, deliveryState: "watching_remote_settlement", deliveryNote: "Revised Flow is still running after sync wait timeout; background settlement subscription is active and will deliver the final verified result automatically once finished." });
          }
          markSettledOutboxDelivered(targetWs, resolvedFlowId, sid, settled);
          return toolResult({ ok: true, steerId: appended.steerId, ...scopeMeta, ...settled });
        }
        if (liveCp.status === "running") {
          hub.watchRemoteFlowSettlement(targetWs, resolvedFlowId, sid, scopeRev.mandate?.rev ?? 1, originWs, ctx);
        }
        return toolResult({
          ok: true, deliveryState: scopeRev.result?.deduped ? "deduped" : "saved_pending_delivery", delivered: false,
          savedToCheckpoint: true, steerId: appended.steerId,
          ...(liveCp.status === "running" ? { deliveryNote: "Original Flow revised in-flight and is still running; do NOT announce final delivery until settlement completes (pass wait=true to await final verified result)." } : {}),
          ...(targetRole ? { queuedForRole: targetRole } : {}), ...scopeMeta, cwd: targetWs.cwd, flowId: resolvedFlowId, status: liveCp.status, activeStageId: null,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  });

  registerTool({
    name: "enhance_flow_control",
    label: "Enhance Flow Control",
    approval: "exec",
    description: "Pause, resume (with optional user reply), cancel, or dynamically patch nodes of a specialist Flow.",
    parameters: buildFlowControlParameters(kit),
    async execute(params, ctx, signal) {
      try {
        const originWs = hub.getWorkspace(ctx);
        originWs.refresh(ctx);
        const action = asString(params.action);
        if (!action) throw new Error("enhance_flow_control requires an action (pause | resume | cancel | patch).");
        const activeRole = originWs.getActiveRole(ctx);
        const reqFlowId = asString(params.flowId), reqCwd = asString(params.cwd);
        const sid = originWs.getSessionId(ctx);
        const nonHumanOrigin = hub.inputSync.getNonHumanTurnOrigin(sid, ctx);
        if (nonHumanOrigin && (action === "cancel" || action === "pause" || (action === "resume" && nonHumanOrigin !== "extension"))) {
          return toolResult({
            ok: false,
            blockedByAuthorityGuard: true,
            turnOrigin: nonHumanOrigin,
            ...(action === "resume" ? { started: false, resumed: false, awaitingUserReply: true } : {}),
            error: `User-sovereign Flow action "${action}" is blocked on a non-human-triggered (${nonHumanOrigin}) turn. Present any suggestion to the user and wait for a direct user message.`,
          }, true);
        }

        if (action === "cancel") return toolResult(await executeCancelFlow(
          hub, originWs, { flowId: reqFlowId, cwd: reqCwd }, ctx,
          cp => !checkpointBudgetPause(cp) || authorizeBudgetTool(hub, cp.flowId, ctx, { action: "cancel" }),
        ));
        if (action === "pause") return toolResult(await executePauseFlow(hub, originWs, { flowId: reqFlowId, cwd: reqCwd, message: asString(params.message) }, ctx));

        if (action === "resume") {
          const perm = canRoleUseCompanionTool(activeRole, "enhance_flow_control", "resume");
          if (!perm.allowed) throw new Error(perm.reason);
          let targetWs: ManagedWorkspace, targetFlowId = reqFlowId;
          if (reqFlowId) {
            targetWs = hub.resolveFlowWorkspace(originWs, { flowId: reqFlowId, cwd: reqCwd }, ctx);
          } else {
            const scopeWorkspaces = reqCwd ? [hub.resolveTargetWorkspace(originWs, reqCwd, ctx)] : hub.hydrateTrackedWorkspaces(originWs, ctx);
            const candidates = collectResumableFlowCandidates(scopeWorkspaces);
            if (candidates.length > 1) {
              const choices = candidates.map((c) => `${c.flowId} (${c.cwd}) [${c.status}: ${c.goal}]`).join("; ");
              return toolResult({
                started: false, resumed: false, ok: false, ambiguous: true, requiresFlowId: true, ...(reqCwd ? { cwd: scopeWorkspaces[0]!.cwd } : {}),
                candidates: candidates.map(({ cwd, flowId, status, goal, waitingNodes, recoverySummary }) => ({ cwd, flowId, status, goal, ...(waitingNodes ? { waitingNodes } : {}), ...(recoverySummary ? { recoverySummary } : {}) })),
                error: `Multiple waiting/resumable Flows exist; specify flowId or cwd (${choices}).`,
              }, true);
            }
            targetWs = candidates[0]?.ws ?? scopeWorkspaces[0] ?? originWs;
            targetFlowId = candidates[0]?.flowId;
          }
          targetWs.refresh(ctx);
          if (!targetFlowId) throw new Error("当前没有可断点续跑的中断/失败 Flow。");
          const cp = !targetWs.store.isClosed()
            ? (targetWs.room.hasActiveLeaseOwnership() && targetWs.room.getSnapshot().flowId === targetFlowId ? targetWs.store.getFlowCheckpoint(targetFlowId) : targetWs.store.reclaimDeadCheckpoint(targetFlowId))
            : null;
          if (reqFlowId && !cp && targetWs.room.getSnapshot().flowId !== reqFlowId) throw new Error(`Unknown flowId "${reqFlowId}".`);
          if (cp && !isCheckpointResumable(cp)) throw new Error(`Flow "${cp.flowId}" 当前状态为 ${cp.status}，无法断点续跑。`);
          let persistedMachine = readCheckpointMachine(cp);
          if (!persistedMachine && targetWs.room.getSnapshot().flowId === targetFlowId) persistedMachine = targetWs.room.getPersistedMachineState();
          if (persistedMachine) persistedMachine = migrateLegacySubStateMachine(persistedMachine, targetWs.roles);
          const waitingNow = (cp?.status ?? targetWs.room.getSnapshot().status) === "waiting_input" || cp?.cancelledFromStatus === "waiting_input" || persistedMachine?.status === "waiting_input";
          const reqQuestionKey = asString(params.questionKey);
          if (waitingNow && reqQuestionKey && cp?.waitingQuestionKey && reqQuestionKey !== cp.waitingQuestionKey) {
            return toolResult({
              started: false, resumed: false, staleQuestion: true, cwd: targetWs.cwd, flowId: targetFlowId,
              expectedQuestionKey: cp.waitingQuestionKey, receivedQuestionKey: reqQuestionKey, status: cp.status,
              error: `Flow "${targetFlowId}" is waiting on a different question (${cp.waitingQuestionKey}); stale answer for ${reqQuestionKey} rejected.`,
            }, true);
          }
          const msg = asString(params.message), rawNodeId = asString(params.nodeId);
          const reqNodeId = persistedMachine ? resolveLegacyTargetNodeId(persistedMachine, rawNodeId) : rawNodeId;
          const waitingIds = persistedMachine?.status === "waiting_input"
            ? persistedMachine.nodeOrder.filter((id) => persistedMachine!.nodes[id]?.status === "waiting_input")
            : [];
          const hasHumanWaiting = waitingIds.some((id) => persistedMachine?.spec.nodes.find((n) => n.id === id)?.kind === "human");
          const targetWaitIds = reqNodeId ? [reqNodeId] : waitingIds;
          const budgetPause = persistedMachine && getBudgetPause(persistedMachine);
          const isCoordinatorEscalationOnly = !budgetPause && Boolean(
            waitingNow
            && persistedMachine
            && targetWaitIds.length > 0
            && !hasHumanWaiting
            && targetWaitIds.every((id) => {
              const nSpec = persistedMachine!.spec.nodes.find((n) => n.id === id);
              const nRt = persistedMachine!.nodes[id];
              const esc = nRt?.escalationTarget ?? nRt?.lastHandoff?.escalationTarget ?? "user";
              return nSpec?.kind !== "human" && esc === "coordinator";
            }),
          );
          if (nonHumanOrigin === "extension" && !isCoordinatorEscalationOnly) {
            return toolResult({
              ok: false, blockedByAuthorityGuard: true, turnOrigin: nonHumanOrigin,
              error: `User-sovereign Flow action "resume" is blocked on a non-human-triggered (${nonHumanOrigin}) turn. Present any suggestion to the user and wait for a direct user message.`,
            }, true);
          }
          if (waitingNow && !isCoordinatorEscalationOnly && hub.isSelfResumeBlockedDuringWakeup(targetFlowId, ctx)) {
            return toolResult({
              started: false, resumed: false, awaitingUserReply: true, cwd: targetWs.cwd, flowId: targetFlowId, status: cp?.status ?? "waiting_input",
              error: `Flow "${targetFlowId}" paused awaiting user input. Relay the specialist's questions to the user in plain language and wait for a new explicit user message before calling resume.`,
            }, true);
          }
          const resumeCursor = waitingNow && !isCoordinatorEscalationOnly ? captureUserTranscriptCursor(ctx) : null;
          if (waitingNow && !isCoordinatorEscalationOnly && resumeCursor && resumeCursor.count > 0 && classifyBusyUserInput(resumeCursor.lastUserText) === "query") {
            return toolResult({
              started: false, resumed: false, awaitingUserReply: true, queryNotAnswer: true, cwd: targetWs.cwd, flowId: targetFlowId,
              status: cp?.status ?? "waiting_input", actualUserMessage: resumeCursor.lastUserText,
              error: `Latest user message (${JSON.stringify(resumeCursor.lastUserText)}) is a progress query, not an answer to the pending question. Report status and wait for the user's explicit answer.`,
            }, true);
          }
          const rawQueuedSteers = !msg && waitingNow && cp?.status !== "cancelled" && !targetWs.store.isClosed() ? targetWs.store.listFlowSteers(targetFlowId, { unconsumedOnly: true }) : [];
          const queuedSteers = hasHumanWaiting ? rawQueuedSteers.filter((s) => Boolean(s.steerId?.startsWith("reply-"))) : rawQueuedSteers;
          const effectiveReplyText = msg ?? (queuedSteers.length > 0 ? queuedSteers.map((s) => s.text).join("\n") : undefined);
          if (budgetPause && !authorizeBudgetTool(hub, targetFlowId, ctx, { action: "resume", reply: effectiveReplyText })) {
            return toolResult({
              started: false, resumed: false, held: true, awaitingUserReply: true,
              flowId: targetFlowId, status: "waiting_input",
              reason: "预算暂停中。请明确回复继续、取消或具体修订要求。未启动新阶段。",
            });
          }
          if (waitingNow && !effectiveReplyText) {
            return toolResult({
              started: false, resumed: false, requiresReply: true, cwd: targetWs.cwd, flowId: targetFlowId, status: cp?.status ?? "waiting_input",
              error: `Flow "${targetFlowId}" is waiting for user input; pass the user's explicit non-empty reply in message before resuming.`,
            }, true);
          }
          if (persistedMachine?.status === "waiting_input") {
            const waitingNodes = waitingIds.map((id) => ({ nodeId: id, questions: [...(persistedMachine!.nodes[id]?.questionsForUser ?? [])] }));
            if (reqNodeId && !waitingIds.includes(reqNodeId)) {
              return toolResult({ started: false, resumed: false, cwd: targetWs.cwd, flowId: targetFlowId, nodeId: reqNodeId, waitingNodes, error: `Node "${reqNodeId}" is not waiting for input in Flow "${targetFlowId}" (waiting: ${waitingIds.join(", ") || "none"}).` }, true);
            }
            if (!reqNodeId && waitingIds.length > 1 && !areWaitingNodesSingleGroup(persistedMachine, waitingIds)) {
              return toolResult({ started: false, resumed: false, requiresNodeId: true, cwd: targetWs.cwd, flowId: targetFlowId, waitingNodes, error: `Flow "${targetFlowId}" has multiple waiting nodes (${waitingIds.join(", ")}); specify nodeId to bind the user's answer to a single node.` }, true);
            }
            let heldReason: string | undefined, heldAny = false;
            for (const thId of (reqNodeId ? [reqNodeId] : waitingIds)) {
              const thSpec = persistedMachine.spec.nodes.find((n) => n.id === thId);
              if (thSpec?.kind === "human" && thSpec.human && effectiveReplyText) {
                const evalRes = evaluateHumanReply(thSpec.human, effectiveReplyText);
                if (evalRes.decision === "invalid") {
                  return toolResult({ started: false, resumed: false, invalidReply: true, decision: "invalid", cwd: targetWs.cwd, flowId: targetFlowId, nodeId: thId, status: "waiting_input", ...(thSpec.human.options?.length ? { options: thSpec.human.options } : {}), error: evalRes.reason ?? "User reply is not valid for this human decision gate." }, true);
                }
                if (evalRes.decision === "hold") {
                  const held = persistHeldHumanDecision({ targetWs, cp, persistedMachine, flowId: targetFlowId, nodeId: thId, replyText: effectiveReplyText, ctx });
                  persistedMachine = held.state; heldReason = held.reason ?? heldReason; heldAny = true;
                }
              }
            }
            if (heldAny) {
              hub.syncGlobalUi(ctx, originWs);
              return toolResult({ started: false, resumed: false, held: true, decision: "hold", cwd: targetWs.cwd, flowId: targetFlowId, ...(reqNodeId ? { nodeId: reqNodeId } : {}), status: "waiting_input", reply: effectiveReplyText, ...(heldReason ? { reason: heldReason } : {}) });
            }
          } else if (persistedMachine && reqNodeId) {
            const tRt = persistedMachine.nodes[reqNodeId];
            if (!tRt) return toolResult({ started: false, resumed: false, cwd: targetWs.cwd, flowId: targetFlowId, nodeId: reqNodeId, error: `Unknown nodeId "${reqNodeId}" in Flow "${targetFlowId}".` }, true);
            const unmet = getUnmetResumeDependencies(persistedMachine, reqNodeId);
            const eligible = (tRt.status === "ready" || tRt.status === "running" || tRt.status === "failed" || tRt.status === "cancelled") && unmet.length === 0;
            if (!eligible) {
              return toolResult({ started: false, resumed: false, cwd: targetWs.cwd, flowId: targetFlowId, nodeId: reqNodeId, nodeStatus: tRt.status, unmetDependencies: unmet, error: `Node "${reqNodeId}" cannot be resumed yet (status=${tRt.status}${unmet.length ? `; unmet dependencies: ${unmet.map((u) => `${u.nodeId} (${u.status})`).join(", ")}` : ""}).` }, true);
            }
          }
          const denied = checkFlowCapacity(originWs.settings, targetWs.settings, hub.getAllFlowSummaries());
          if (denied) return toolResult({ ...denied.payload(), cwd: targetWs.cwd, flowId: targetFlowId, savedReply: false }, true);
          let savedReply = false;
          const consumedKey = resumeCursor && resumeCursor.count > 0 ? resumeCursor.lastUserTurnKey : null;
          const replySteerIds: string[] = queuedSteers.map((s) => s.steerId).filter((s): s is string => Boolean(s));
          if (msg) {
            const { text: steerText, targetRole } = parseDirectedSteer(msg);
            const effTargetRole = reqNodeId ?? targetRole ?? null;
            const replySteerId = `reply-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
            if (!targetWs.store.isClosed() && cp) {
              const saved = targetWs.store.commitWaitingResumeReply(targetFlowId, {
                steer: { steerId: replySteerId, text: steerText, targetRole: effTargetRole },
              });
              if (saved.steer?.steerId) replySteerIds.push(saved.steer.steerId);
              const refreshed = targetWs.store.getFlowCheckpoint(targetFlowId);
              if (refreshed) targetWs.room.syncFromCheckpoint(refreshed, ctx);
            } else {
              await targetWs.room.postUserSteer(msg, ctx);
            }
            savedReply = true;
          }
          if (targetWs.room.hasActiveLeaseOwnership() && targetWs.room.getSnapshot().flowId !== targetFlowId) {
            const activeFlowId = targetWs.room.getSnapshot().flowId ?? "unknown";
            return toolResult({
              started: false, resumed: false, busy: true, cwd: targetWs.cwd, flowId: targetFlowId,
              status: cp?.status ?? "waiting_input", activeFlowId, ownerPid: process.pid, savedReply,
              reason: `Project "${targetWs.cwd}" already has active Flow "${activeFlowId}" owned by PID ${process.pid}.`,
            });
          }
          const background = params.wait === true ? false : Boolean(ctx?.hasUI);
          const otherWaitingIds = reqNodeId ? waitingIds.filter((id) => id !== reqNodeId) : [];
          const isPartialBatch = otherWaitingIds.length > 0;
          const pendingReplies = !nonHumanOrigin && !targetWs.store.isClosed()
            ? targetWs.store.listOpenPendingFlowInputs(targetFlowId).filter((p) => p.sessionId === sid) : [];
          const pendingId = pendingReplies.length ? hub.inputSync.getBoundInputId(sid) : undefined;
          const res = await targetWs.resumeManagedFlow(ctx, background, background ? undefined : signal, originWs, targetFlowId, {
            ...(pendingId ? { pendingReply: { sessionId: sid, inputId: pendingId } } : {}),
            ...(reqNodeId ? { targetNodeId: reqNodeId } : {}), ...(effectiveReplyText ? { replyText: effectiveReplyText } : {}),
            ...(!isPartialBatch && waitingNow && consumedKey ? { waitingConsumedTurnKey: consumedKey } : {}),
            ...(isPartialBatch ? { preExistingWaitingIds: otherWaitingIds } : {}),
            ...(hasHumanWaiting && replySteerIds.length > 0 ? { consumedReplySteerIds: replySteerIds } : {}),
          });
          hub.syncGlobalUi(ctx, originWs);
          const dec = decorateFlowDeliveryPayload({ ...(res as object), ...(targetWs.trustNotice ? { trustNotice: targetWs.trustNotice } : {}) });
          return toolResult(background ? dec : enrichAuthoritativeFlowPayload(targetWs, dec, { flowId: targetFlowId }));
        }

        if (action === "patch") {
          const perm = canRoleUseCompanionTool(activeRole, "enhance_flow_control", "patch");
          if (!perm.allowed) throw new Error(perm.reason);
          const targetWs = hub.resolveFlowWorkspace(originWs, { flowId: reqFlowId, cwd: reqCwd }, ctx, (w) => w.room.hasActiveLeaseOwnership());
          targetWs.refresh(ctx);
          const liveState = targetWs.room.getPersistedMachineState();
          if (!liveState || !targetWs.room.isRunning()) {
            return toolResult({
              patched: false, ...(reqFlowId ? { flowId: reqFlowId } : {}),
              error: reqFlowId ? `Flow "${reqFlowId}" is not currently running and cannot be patched.` : "No running DAG Flow found to patch in target workspace.",
            }, true);
          }
          if (reqFlowId && liveState.flowId !== reqFlowId) {
            return toolResult({
              patched: false, flowId: reqFlowId, activeFlowId: liveState.flowId,
              error: `Flow "${reqFlowId}" is not the currently running DAG Flow (active: "${liveState.flowId}") and cannot be patched.`,
            }, true);
          }
          const targetFlowId = reqFlowId ?? liveState.flowId;
          const patch = parsePatchObject(params.patch);
          const patchRes = targetWs.patchActiveFlow
            ? await targetWs.patchActiveFlow(targetFlowId, patch, targetWs.roles)
            : { patched: false, error: `Flow "${targetFlowId}" is no longer active and could not be patched.` };
          return toolResult({ flowId: targetFlowId, ...patchRes }, !patchRes.patched);
        }

        throw new Error(`Unknown enhance_flow_control action "${action}".`);
      } catch (error) {
        if (error instanceof ProjectBusyError && asString(params.action) === "resume") {
          const originWs = hub.getWorkspace(ctx), reqFlowId = asString(params.flowId), reqCwd = asString(params.cwd);
          const targetWs = hub.resolveFlowWorkspace(originWs, { flowId: reqFlowId, cwd: reqCwd }, ctx);
          return toolResult({
            started: false, resumed: false, busy: true, cwd: targetWs.cwd, flowId: reqFlowId ?? error.activeFlowId,
            status: (!targetWs.store.isClosed() && reqFlowId ? targetWs.store.getFlowCheckpoint(reqFlowId)?.status : undefined) ?? "waiting_input",
            activeFlowId: error.activeFlowId, ownerPid: error.ownerPid, savedReply: Boolean(asString(params.message)), reason: error.message,
          });
        }
        return toolError(error);
      }
    },
  });
}
