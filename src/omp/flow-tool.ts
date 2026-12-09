import { summarizeRecentDiagnostics } from "../core/diagnostics.ts";
import { WaitingFlowSteerError } from "../core/store-schema.ts";
import { readFlowTranscript } from "../core/transcript-query.ts";
import { resumeFlow } from "./flow-resume.ts";
import { authorizeAuthorizationTool, authorizeBudgetTool, checkpointAuthorizationPause, checkpointBudgetPause } from "./budget-authority.ts";
import { canRoleDispatch, canRoleUseCompanionTool } from "../core/policy.ts";
import { ProjectBusyError, projectDeadCheckpointAsInterrupted } from "../core/store.ts";
import type { FlowMachineState } from "../core/types.ts";
import { appendBoardEntrySafe, PENDING_INPUT_HOLD_PREFIX } from "../flow/board.ts";
import { isCheckpointResumable, parseDirectedSteer, snapshotFromCheckpoint } from "../flow/state.ts";
import { captureUserTranscriptCursor, enrichAuthoritativeFlowPayload } from "./flow-delivery.ts";
import { classifyBusyUserInput, isReadOnlySlashCommand, waitForFlowSettlement, type RegisterSyncWait } from "./flow-input-sync.ts";
import { applySteerScopeRevision } from "./flow-scope-sync.ts";
import {
  buildFlowControlParameters,
  buildFlowStartParameters,
  buildFlowStatusParameters,
  buildFlowSteerParameters,
  type SchemaKitLike,
} from "./flow-schema.ts";
import { executeCancelFlow, executePauseFlow } from "./flow-control.ts";
import { serializeFlowToolPayload } from "./flow-payload.ts";
import { executeStartFlowTool } from "./flow-tool-start.ts";
import { parsePatchObject } from "./graph-dispatch.ts";
import type { WorkspaceHub } from "./hub.ts";
import {
  collectNonTerminalFlowCandidates,
  decorateFlowDeliveryPayload,
} from "./hub-helpers.ts";
import type { ManagedWorkspace } from "./workspace.ts";

const asString = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const toolResult = (payload: unknown, isError = false) => {
  if (!isError && payload && typeof payload === "object" && "syncReceipt" in payload) {
    const { syncReceipt, ...body } = payload;
    return { content: [{ type: "text", text: serializeFlowToolPayload(body) }], details: { syncReceipt } };
  }
  return { content: [{ type: "text", text: serializeFlowToolPayload(payload) }], ...(isError ? { isError: true } : {}) };
};
const toolError = (error: unknown) =>
  error instanceof WaitingFlowSteerError ? toolResult({
    ok: false, held: true, blockedByAuthorityGuard: true, status: "waiting_input", flowId: error.flowId, error: error.message,
  }, true) : error instanceof ProjectBusyError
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
    description: "Start a Markov-isolated specialist Flow (linear roles or DAG nodes/presets) in the current project directory.",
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
    description: "Inspect status, stage transcripts, pending verification items, or list specialist Flows in the current project.",
    parameters: buildFlowStatusParameters(kit),
    async execute(params, ctx) {
      try {
        const originWs = hub.getWorkspace(ctx);
        originWs.refresh(ctx);
        const reqFlowId = asString(params.flowId), reqCwd = asString(params.cwd);
        const stageId = asString(params.transcriptStageId);
        if (params.list === true && !stageId) {
          const flows = hub.getAllFlowSummaries();
          const pendingFollowUps = flows.filter((f) => f.pendingFollowUp);
          return toolResult({ cwd: originWs.cwd, flows, ...(pendingFollowUps.length ? { pendingFollowUps } : {}), runningJobs: hub.getAllRunningJobs() });
        }
        const enrichStatus = (ws: ManagedWorkspace, raw: Record<string, unknown>) => {
          const dec = decorateFlowDeliveryPayload(raw);
          const diag = summarizeRecentDiagnostics({ cwd: ws.cwd, limit: 5 });
          const withDiag = diag ? { ...dec, recentDiagnostics: diag } : dec;
          return typeof raw.flowId === "string" && raw.flowId ? enrichAuthoritativeFlowPayload(ws, withDiag, { flowId: raw.flowId }) : withDiag;
        };
        const targetWs = hub.resolveFlowWorkspace(originWs, { flowId: reqFlowId, cwd: reqCwd }, ctx);
        const rawLatest = !reqFlowId && !targetWs.room.hasActiveLeaseOwnership() && !targetWs.store.isClosed() ? targetWs.store.getLatestFlowCheckpoint() : null;
        if (stageId) {
          const flowId = reqFlowId ?? rawLatest?.flowId ?? targetWs.room.getSnapshot().flowId;
          if (!flowId) throw new Error("No Flow selected for transcript lookup");
          const transcript = await readFlowTranscript(targetWs.cwd, {
            flowId, stageId, query: asString(params.transcriptQuery),
            offset: typeof params.transcriptOffset === "number" ? params.transcriptOffset : undefined,
            limit: typeof params.transcriptLimit === "number" ? params.transcriptLimit : undefined,
          });
          return { content: [{ type: "text", text: JSON.stringify({ transcript }) }] };
        }
        if (reqFlowId) {
          if (targetWs.room.hasActiveLeaseOwnership() && targetWs.room.getSnapshot().flowId === reqFlowId) {
            return toolResult(enrichStatus(targetWs, { cwd: targetWs.cwd, ...targetWs.room.getSnapshot(), resumable: targetWs.room.isResumable() }));
          }
          const rawCp = !targetWs.store.isClosed() ? targetWs.store.getFlowCheckpoint(reqFlowId) : null;
          const cp = rawCp ? projectDeadCheckpointAsInterrupted(rawCp) : null;
          if (cp) return toolResult(enrichStatus(targetWs, { cwd: targetWs.cwd, ...snapshotFromCheckpoint(cp, targetWs.cwd), resumable: isCheckpointResumable(cp) }));
          if (targetWs.room.getSnapshot().flowId === reqFlowId) return toolResult(enrichStatus(targetWs, { cwd: targetWs.cwd, ...targetWs.room.getSnapshot(), resumable: targetWs.room.isResumable() }));
          throw new Error(`Unknown flowId "${reqFlowId}".`);
        }
        const latest = rawLatest ? projectDeadCheckpointAsInterrupted(rawLatest) : null;
        const snapshot = latest ? snapshotFromCheckpoint(latest, targetWs.cwd) : targetWs.room.getSnapshot();
        const status = { cwd: targetWs.cwd, ...snapshot, resumable: latest ? isCheckpointResumable(latest) : targetWs.room.isResumable() };
        if (reqCwd) return toolResult(enrichStatus(targetWs, { ...status, ...(targetWs.trustNotice ? { trustNotice: targetWs.trustNotice } : {}) }));
        const flows = hub.getAllFlowSummaries();
        const pendingFollowUps = flows.filter((f) => f.pendingFollowUp);
        return toolResult(enrichStatus(originWs, {
          ...status,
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
              error: `Multiple active/paused Flows exist; specify flowId (${choices}).`,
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
        const expectedWaitingVersion = prevCp?.status === "waiting_input" ? (prevCp.stateVersion ?? 0) : null;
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
          expectedWaitingVersion, sourceSessionId: sid, sourceMessageId: asString(params.sourceMessageId), toolCallId, steerSource,
          checkRevision: (pause, status, hasScopePatch) => {
            if (nonHumanOrigin) return {
              blockedByAuthorityGuard: true, turnOrigin: nonHumanOrigin,
              error: `Flow steering is blocked on a non-human-triggered (${nonHumanOrigin}) turn. Wait for direct user confirmation.`,
            };
            if (status === "waiting_input" && (params.steerMode !== "revise" || !hasScopePatch || steerSource !== "user"
              || hub.isSelfResumeBlockedDuringWakeup(resolvedFlowId, ctx))) {
              throw new WaitingFlowSteerError(resolvedFlowId);
            }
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
          if (steerSource !== "user" || scopeRev.result?.superseded) return;
          const cls = scopeRev.steerMode === "supplement" ? "supplement" : "revision";
          if (boundInput) {
            targetWs.store.resolvePendingFlowInput(boundInput.flowId, {
              sessionId: sid, inputId: boundInput.inputId, classification: cls,
            });
          }
          hub.inputSync.resolveClarifyingInputs(sid, resolvedFlowId, cls);
        };
        const registerSyncWait: RegisterSyncWait = h => hub.inputSync.registerSyncWait({ ...h, sessionId: sid, ws: targetWs });
        if (ownsLive) {
          const extraC = scopeRev.steerMode === "supplement" && Array.isArray(params.constraints)
            ? params.constraints.filter((c): c is string => typeof c === "string" && c.trim().length > 0).map((c) => c.trim())
            : [];
          const liveMsg = extraC.length > 0 ? `${msg}\nAdditional constraints: ${extraC.join("; ")}` : msg;
          const post = async () => {
            const res = scopeRev.result?.deduped
              ? { deliveryState: "deduped", delivered: true, deduped: true, activeStageId: targetWs.room.getSnapshot().activeStageId }
              : await targetWs.room.postUserSteer(liveMsg, ctx, { expectedWaitingVersion, source: steerSource, ...(evidenceRef ? { evidenceRef } : {}) });
            if ("savedToCheckpoint" in res && res.savedToCheckpoint) acknowledgeSteer();
            if (scopeRev.preemptRecommended && scopeRev.result?.changed) await targetWs.room.preemptActiveStageForRevision();
            return res;
          };
          if (params.wait === true) {
            const settled = await waitForFlowSettlement(targetWs, resolvedFlowId, {
              minRev: scopeRev.mandate?.rev, signal, sessionId: sid, runToken: prevCp?.leaseToken, registerSyncWait, delivery: post(),
            });
            if (settled.detachedOnUserInput || settled.waitTimedOut || settled.deliveryState === "settlement_notification") {
              hub.watchRemoteFlowSettlement(targetWs, resolvedFlowId, sid, scopeRev.mandate?.rev ?? 1, originWs, ctx);
            }
            return toolResult({ ok: true, ...scopeMeta, ...settled });
          }
          const res = await post();
          return toolResult({ ok: true, cwd: targetWs.cwd, flowId: resolvedFlowId, ...scopeMeta, ...res, status: targetWs.room.getSnapshot().status });
        }
        const liveCp = !targetWs.store.isClosed() ? targetWs.store.getFlowCheckpoint(resolvedFlowId) : null;
        if (!liveCp) throw new Error(`Unknown flowId "${resolvedFlowId}".`);
        const appended = scopeRev.result?.steer ?? targetWs.store.appendFlowSteer(resolvedFlowId, {
          ...(steerIdParam ? { steerId: steerIdParam } : {}), text: steerText, targetRole: targetRole ?? null, source: steerSource, ...(evidenceRef ? { evidenceRef } : {}),
        }, { expectedWaitingVersion });
        acknowledgeSteer();
        if (!targetWs.room.isRunning() && targetWs.room.getSnapshot().flowId === resolvedFlowId && liveCp.status !== "running") {
          const updatedCp = targetWs.store.getFlowCheckpoint(resolvedFlowId);
          if (updatedCp) targetWs.room.syncFromCheckpoint(updatedCp, ctx);
        }
        const heldPending = liveCp.status === "interrupted" && (Boolean(scopeRev.result?.changed) || Boolean(snapshotFromCheckpoint(liveCp, targetWs.cwd).reason?.startsWith(PENDING_INPUT_HOLD_PREFIX)));
        if (heldPending) {
          const background = params.wait === true ? false : Boolean(ctx?.hasUI);
          const resumed = await targetWs.resumeManagedFlow(ctx, background, background ? undefined : signal, originWs, resolvedFlowId);
          hub.syncGlobalUi(ctx, originWs);
          const dec = decorateFlowDeliveryPayload({ ok: true, steerId: appended.steerId, ...scopeMeta, ...(resumed as object), ...(targetWs.trustNotice ? { trustNotice: targetWs.trustNotice } : {}) });
          return toolResult(background ? dec : enrichAuthoritativeFlowPayload(targetWs, dec, { flowId: resolvedFlowId, mandateId: liveCp.mandateId }));
        }
        if (params.wait === true && (liveCp.status === "running" || prevCp?.status === "running")) {
          const settled = await waitForFlowSettlement(targetWs, resolvedFlowId, {
            minRev: scopeRev.mandate?.rev, timeoutMs: hub.remoteWaitTimeoutMs, signal, sessionId: sid, runToken: prevCp?.leaseToken, registerSyncWait,
          });
          if (settled.detachedOnUserInput || settled.deliveryState === "settlement_notification") {
            hub.watchRemoteFlowSettlement(targetWs, resolvedFlowId, sid, scopeRev.mandate?.rev ?? 1, originWs, ctx);
            return toolResult({ ok: true, steerId: appended.steerId, ...scopeMeta, ...settled });
          }
          if (settled.waitTimedOut) {
            hub.watchRemoteFlowSettlement(targetWs, resolvedFlowId, sid, scopeRev.mandate?.rev ?? 1, originWs, ctx);
            return toolResult({ ok: true, steerId: appended.steerId, ...scopeMeta, ...settled, deliveryState: "watching_remote_settlement", deliveryNote: "Revised Flow is still running after sync wait timeout; background settlement subscription is active and will deliver the final verified result automatically once finished." });
          }
          return toolResult({ ok: true, steerId: appended.steerId, ...scopeMeta, ...settled });
        }
        if (liveCp.status === "running") {
          hub.watchRemoteFlowSettlement(targetWs, resolvedFlowId, sid, scopeRev.mandate?.rev ?? 1, originWs, ctx);
        }
        return toolResult({
          ok: true, deliveryState: scopeRev.result?.deduped ? "deduped" : "saved_pending_delivery", delivered: false,
          savedToCheckpoint: true, steerId: appended.steerId,
          ...(liveCp.status === "running" ? { deliveryNote: "Original Flow revised in-flight and is still running; do NOT announce final delivery until the background settlement report arrives." } : {}),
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
        const patchBlocked = action === "patch" && (nonHumanOrigin === "advisor" || nonHumanOrigin === "btw");
        if (nonHumanOrigin && (action === "cancel" || action === "pause" || patchBlocked || (action === "resume" && nonHumanOrigin !== "extension"))) {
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
          cp => (!checkpointBudgetPause(cp) || authorizeBudgetTool(hub, cp.flowId, ctx, { action: "cancel" }))
            && (!checkpointAuthorizationPause(cp) || authorizeAuthorizationTool(hub, cp.flowId, ctx, { action: "cancel" })),
        ));
        if (action === "pause") return toolResult(await executePauseFlow(hub, originWs, { flowId: reqFlowId, cwd: reqCwd, message: asString(params.message) }, ctx));

        if (action === "resume") return await resumeFlow({
          hub, originWs, ctx, params, signal, activeRole, toolResult, source: { kind: "tool", nonHumanOrigin },
        });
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
          const boundPatchInputId = !targetWs.store.isClosed()
            ? targetWs.store.listOpenPendingFlowInputs(targetFlowId).find((p) => p.sessionId === sid && p.inputId === hub.inputSync.getBoundInputId(sid))?.inputId : undefined;
          const patchRes = targetWs.patchActiveFlow
            ? await targetWs.patchActiveFlow(targetFlowId, parsePatchObject(params.patch), targetWs.roles)
            : { patched: false, error: `Flow "${targetFlowId}" is no longer active and could not be patched.` };
          if (patchRes.patched && !nonHumanOrigin && !targetWs.store.isClosed()) {
            if (boundPatchInputId) targetWs.store.resolvePendingFlowInput(targetFlowId, { sessionId: sid, inputId: boundPatchInputId, classification: "revision" });
            hub.inputSync.resolveClarifyingInputs(sid, targetFlowId, "revision");
          }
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
