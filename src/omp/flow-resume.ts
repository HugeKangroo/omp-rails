import { createHash } from "node:crypto";
import { ProjectBusyError } from "../core/store.ts";
import { canRoleDispatch, canRoleUseCompanionTool } from "../core/policy.ts";
import type { RoleSpec } from "../core/types.ts";
import { authorizationDecision } from "../flow/auth-pause.ts";
import { budgetDecision, getBudgetPause } from "../flow/budget-pause.ts";
import { planFlowChanges } from "../flow/flow-changes.ts";
import { retryableNode } from "../flow/machine.ts";
import { evaluateHumanReply } from "../flow/human-policy.ts";
import { getUnmetResumeDependencies } from "../flow/machine-helpers.ts";
import { type ConfirmedResume, isCheckpointResumable, parseDirectedSteer } from "../flow/state.ts";
import { migrateLegacySubStateMachine, resolveLegacyTargetNodeId } from "../flow/workflow.ts";
import { authorizeAuthorizationTool, authorizeBudgetTool, readCheckpointMachine } from "./budget-authority.ts";
import { enrichAuthoritativeFlowPayload, isHostSubagentSession } from "./flow-delivery.ts";
import { classifyBusyUserInput } from "./flow-input-sync.ts";
import { areWaitingNodesSingleGroup, collectResumableFlowCandidates, decorateFlowDeliveryPayload, persistHeldHumanDecision } from "./hub-helpers.ts";
import type { WorkspaceHub } from "./hub.ts";
import { formatProxyAnswer, formatProxyNotice, proxyHumanOnlyReason, verifyProxyEvidence } from "./proxy-answer.ts";
import type { ManagedWorkspace } from "./workspace.ts";

const humanReceiptId = (flowId: string, sid: string, turnKey: string) =>
  "reply-" + createHash("sha256").update(JSON.stringify([flowId, sid, turnKey])).digest("hex");

const asString = (v: unknown) => typeof v === "string" && v.trim() ? v.trim() : undefined;

// Only the main conversation answers waiting questions. Source and checkpoint fences come from the host.
export async function resumeFlow(input: {
  hub: WorkspaceHub; originWs: ManagedWorkspace; ctx: any; params: Record<string, unknown>; signal?: AbortSignal;
  activeRole: RoleSpec | null; toolResult: (payload: unknown, isError?: boolean) => unknown;
  source: { kind: "tool"; nonHumanOrigin?: string | null } | { kind: "drawer"; version?: number };
}) {
  const { hub, originWs, ctx, params, signal, activeRole, toolResult, source } = input;
  const direct = source.kind === "drawer", nonHumanOrigin = direct ? null : source.nonHumanOrigin;
  const reqFlowId = asString(params.flowId), reqCwd = asString(params.cwd), sid = originWs.getSessionId(ctx);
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
  if (direct && source.version === undefined) throw new Error("缺少确认版本，请重新打开操作菜单。");
  const cp = targetWs.store.isClosed() ? null
    : !direct && targetWs.room.hasActiveLeaseOwnership() && targetWs.room.getSnapshot().flowId === targetFlowId
      ? targetWs.store.getFlowCheckpoint(targetFlowId)
      : targetWs.store.reclaimDeadCheckpoint(targetFlowId, direct ? source.version : undefined);
  // Reclaim itself advances a dead owner's version. Only its transaction may
  // move the confirmed fence; later changes must fail before writing a reply.
  let confirmed: ConfirmedResume | undefined;
  if (direct) {
    if (cp?.stateVersion === undefined) throw new Error("任务已更新，请重新打开操作菜单。");
    confirmed = { expectedVersion: cp.stateVersion };
  }
  if (reqFlowId && !cp && targetWs.room.getSnapshot().flowId !== reqFlowId) throw new Error(`Unknown flowId "${reqFlowId}".`);
  if (cp) {
    const pendingUndo = planFlowChanges(targetWs.cwd, targetFlowId, cp, targetWs.store).undo;
    if (pendingUndo && pendingUndo.phase !== "applied") {
      throw new Error(`Flow "${targetFlowId}" 存在未完成的主工作区写入记录（phase=${pendingUndo.phase}），请先执行 /flow undo 或在 /flow 抽屉恢复写入前的工作区，再决定是否续跑。`);
    }
  }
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
  const waitingIds = persistedMachine?.status === "waiting_input"
    ? persistedMachine.nodeOrder.filter((id) => persistedMachine!.nodes[id]?.status === "waiting_input")
    : [];
  const budgetPause = persistedMachine && getBudgetPause(persistedMachine);
  const authPauseEarly = persistedMachine?.pendingAuthorization;
  const implicitGateNodeId = !rawNodeId && waitingIds.length > 1
    ? (authPauseEarly?.nodeId && waitingIds.includes(authPauseEarly.nodeId)
      ? authPauseEarly.nodeId
      : (budgetPause?.nodeId && waitingIds.includes(budgetPause.nodeId) ? budgetPause.nodeId : undefined))
    : undefined;
  const reqNodeId = persistedMachine
    ? resolveLegacyTargetNodeId(persistedMachine, rawNodeId ?? implicitGateNodeId)
    : (rawNodeId ?? implicitGateNodeId);
  const targetWaitIds = reqNodeId ? [reqNodeId] : waitingIds;
  if (direct && waitingNow) throw new Error("请在主会话对话中回复待答问题。");
  const issued = targetWaitIds.map(id => persistedMachine?.nodes[id]?.questionIssuedAt);
  const questionIssuedAt = cp?.status === "waiting_input" && issued.length && issued.every((at): at is string => Boolean(at)) ? issued.sort().at(-1) : undefined;
  const userTurn = !direct && waitingNow && !nonHumanOrigin ? hub.waitingUserTurn(targetFlowId, ctx, { ws: targetWs, questionIssuedAt }) : undefined;
  const questionFor = (ids: string[]) => JSON.stringify(ids.length ? ids.map(id => {
    const rt = persistedMachine?.nodes[id];
    return [id, rt?.activeStageId ?? rt?.lastHandoffId ?? cp?.settledEventKey, rt?.questionsForUser];
  }) : [cp?.settledEventKey]);
  const question = questionFor(targetWaitIds);
  const receiptId = userTurn?.reply ? humanReceiptId(targetFlowId, sid, userTurn.reply.key) : undefined;
  const previous = receiptId ? cp?.userSteers?.find(s => s.steerId === receiptId) : undefined;
  // Older versions consumed human approvals before moving the node. Recover only the same visible turn and pending instance.
  const stranded = cp?.status === "interrupted" && persistedMachine?.status === "waiting_input" && previous && userTurn?.reply
    && previous.source === "user" && previous.consumedByStage === "human-resume" && previous.replyTo?.question === question
    && previous.replyTo.turnKey === userTurn.reply.key && previous.text === userTurn.reply.text
    && previous.replyTo.at === userTurn.reply.at && targetWaitIds.every(id => persistedMachine!.spec.nodes.some(n => n.id === id && n.kind === "human"))
    ? previous : undefined;
  // A previously accepted answer can explicitly finish an equivalent sibling
  // which was already asking at the time. A queued answer cannot be redirected.
  const compatible = !!(msg && previous && previous.consumedAt && previous.consumedByStage !== "human-hold" && previous.replyTo?.compatible?.includes(question)
    && previous.targetRole && reqNodeId && persistedMachine && areWaitingNodesSingleGroup(persistedMachine, [previous.targetRole, reqNodeId])
    && (!userTurn?.blocked || (previous.replyTo.at !== undefined && previous.replyTo.at === userTurn.reply?.at)));
  const queued = waitingNow && cp?.status !== "cancelled"
    ? (cp?.userSteers ?? []).filter(s => s.source === "user" && s.replyTo?.question === question && !s.consumedAt) : [];
  if (stranded) queued.push(stranded);
  const savedAnswer = queued.at(-1);
  const ownerId = savedAnswer?.replyTo && humanReceiptId(targetFlowId, sid, savedAnswer.replyTo.turnKey);
  const owned = Boolean(ownerId && (savedAnswer?.steerId === ownerId || savedAnswer?.steerId === ownerId + "-" + createHash("sha256").update(question).digest("hex")));
  const replay = !direct && !nonHumanOrigin && !msg && owned;
  if (!nonHumanOrigin && previous?.consumedByStage === "human-hold" && previous.replyTo?.question === question) {
    return toolResult({ resumed: false, held: true, decision: "hold", flowId: targetFlowId, status: cp?.status, reply: previous.text });
  }
  const proxyTurn = Boolean(nonHumanOrigin || (userTurn?.blocked && !compatible && !replay && !stranded));
  if (!proxyTurn && msg && previous && previous.replyTo?.question !== question && !compatible) {
    return toolResult({ resumed: false, requiresReply: true, flowId: targetFlowId, status: cp?.status,
      error: "这条真人回复已绑定另一个问题。请在主会话提供当前问题的回复。" }, true);
  }
  if (proxyTurn) {
    const context = { started: false, resumed: false, ok: false, awaitingUserReply: true, cwd: targetWs.cwd, flowId: targetFlowId, status: cp?.status };
    const barred = nonHumanOrigin && nonHumanOrigin !== "extension" ? `来源 ${nonHumanOrigin} 无代答权限`
      : !canRoleDispatch(activeRole) || isHostSubagentSession(ctx) ? "仅主会话总控可以代答"
      : cp?.status !== "waiting_input" ? "代答仅适用于普通专员待答问题"
      : proxyHumanOnlyReason(persistedMachine, targetWaitIds);
    if (barred || !cp) return toolResult({
      ...context, blockedByAuthorityGuard: true, proxyEscalatedToUser: true, turnOrigin: nonHumanOrigin ?? "wakeup",
      error: `${barred}。请在主会话向用户提问并等待真人回复。`,
    }, true);
    const result = verifyProxyEvidence(params, targetWs.cwd, targetWs.store, cp, ctx);
    if ("error" in result) return toolResult({ ...context, ...result }, true);
    if (!msg) return toolResult({ ...context, requiresReply: true, error: "请在 message 中提供有依据的回复。" }, true);
    if (!reqQuestionKey || !cp.waitingQuestionKey) return toolResult({
      ...context, questionKeyRequired: true, error: "代答须绑定本次通知所载的问题键。旧通知缺少键时，请在主会话询问用户。",
    }, true);
    if (cp.stateVersion === undefined) throw new Error("缺少可绑定的检查点版本，无法代答。");
    confirmed = {
      expectedVersion: cp.stateVersion,
      proxy: {
        questionKey: reqQuestionKey, mandateId: cp.mandateId, evidence: result.evidence, roles: targetWs.roles,
        notice: { recipient: sid, text: formatProxyNotice(targetFlowId, targetWaitIds, msg, result.evidence) },
      },
    };
  }
  if (!confirmed && waitingNow && cp?.stateVersion !== undefined) confirmed = { expectedVersion: cp.stateVersion };
  const proxyAnswer = confirmed?.proxy?.evidence;
  const humanReply = !proxyTurn && userTurn?.reply?.text ? userTurn.reply : undefined;
  if (humanReply && classifyBusyUserInput(humanReply.text) === "query") {
    return toolResult({
      started: false, resumed: false, awaitingUserReply: true, queryNotAnswer: true, cwd: targetWs.cwd, flowId: targetFlowId,
      status: cp?.status ?? "waiting_input", actualUserMessage: humanReply.text,
      error: `Latest user message (${JSON.stringify(humanReply.text)}) is a progress query, not an answer to the pending question. Report status and wait for the user's explicit answer.`,
    }, true);
  }
  // Only the registered host turn supplies a human's words. The latest saved
  // answer supersedes earlier attempts for the same question.
  const requestedReply = msg && waitingNow ? humanReply?.text : msg;
  const replyMessage = proxyAnswer ? formatProxyAnswer(msg!, proxyAnswer) : requestedReply;
  const effectiveReplyText = replyMessage ?? (owned ? savedAnswer?.text : undefined);
  if (budgetPause && (budgetDecision(persistedMachine!, effectiveReplyText, reqNodeId) === "unclear"
    || (!direct && !authorizeBudgetTool(hub, targetFlowId, ctx, { action: "resume", reply: msg ?? effectiveReplyText })))) {
    return toolResult({
      started: false, resumed: false, held: true, awaitingUserReply: true,
      flowId: targetFlowId, status: "waiting_input",
      reason: "预算暂停中。请明确回复继续、取消或具体修订要求。未启动新阶段。",
    });
  }
  const authPause = persistedMachine?.pendingAuthorization;
  const liveMandateRev = cp?.mandateId && !targetWs.store.isClosed() ? targetWs.store.getMandate(cp.mandateId)?.rev : undefined;
  const reconciledRev = persistedMachine?.reconciledMandateRev ?? persistedMachine?.initialMandateRev ?? 1;
  const authSupersededByRevision = Boolean(authPause && liveMandateRev && liveMandateRev > reconciledRev);
  if (authPause && !authSupersededByRevision && (authorizationDecision(persistedMachine!, effectiveReplyText, reqNodeId) === "unclear"
    || (!direct && !authorizeAuthorizationTool(hub, targetFlowId, ctx, { action: "resume", reply: msg ?? effectiveReplyText })))) {
    return toolResult({
      started: false, resumed: false, held: true, awaitingUserReply: true,
      flowId: targetFlowId, status: "waiting_input",
      reason: "外部授权暂停中。请明确回复「放行本次操作」、「仅给建议不执行」或「取消任务」。未启动新阶段。",
    });
  }
  if (waitingNow && !effectiveReplyText && !authSupersededByRevision) {
    return toolResult({
      started: false, resumed: false, requiresReply: true, cwd: targetWs.cwd, flowId: targetFlowId, status: cp?.status ?? "waiting_input",
      error: `Flow "${targetFlowId}" is waiting for user input; pass the user's explicit non-empty reply in message before resuming.`,
    }, true);
  }
  const consumedKey = replyMessage ? humanReply?.key : savedAnswer?.replyTo?.turnKey;
  const replySteerIds: string[] = queued.map((s) => s.steerId).filter((s): s is string => Boolean(s));
  const steer = (() => {
    if (!replyMessage) return undefined;
    const { text: steerText, targetRole } = waitingNow
      ? { text: replyMessage, targetRole: targetWaitIds.length === 1 ? targetWaitIds[0] : null }
      : parseDirectedSteer(replyMessage);
    const effTargetRole = reqNodeId ?? targetRole ?? null;
    const siblings = reqNodeId && persistedMachine ? waitingIds.filter(id =>
      id !== reqNodeId && areWaitingNodesSingleGroup(persistedMachine!, [reqNodeId, id])).map(id => questionFor([id])) : [];
    const replyTo = waitingNow && humanReply ? { question, turnKey: humanReply.key, at: humanReply.at, ...(siblings.length ? { compatible: siblings } : {}) } : undefined;
    const scopedId = compatible && receiptId ? receiptId + "-" + createHash("sha256").update(question).digest("hex") : receiptId;
    const replySteerId = scopedId || `reply-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    return {
      steerId: replySteerId, text: steerText, targetRole: effTargetRole,
      ...(replyTo ? { replyTo, source: "user" as const } : {}),
      ...(proxyAnswer ? { source: "coordinator" as const, evidenceRef: proxyAnswer.evidenceRef } : {}),
    };
  })();
  if (persistedMachine?.status === "waiting_input") {
    const waitingNodes = waitingIds.map((id) => ({ nodeId: id, questions: [...(persistedMachine!.nodes[id]?.questionsForUser ?? [])] }));
    if (reqNodeId && !waitingIds.includes(reqNodeId)) {
      return toolResult({ started: false, resumed: false, cwd: targetWs.cwd, flowId: targetFlowId, nodeId: reqNodeId, waitingNodes, error: `Node "${reqNodeId}" is not waiting for input in Flow "${targetFlowId}" (waiting: ${waitingIds.join(", ") || "none"}).` }, true);
    }
    if (!reqNodeId && waitingIds.length > 1 && !areWaitingNodesSingleGroup(persistedMachine, waitingIds)) {
      return toolResult({ started: false, resumed: false, requiresNodeId: true, cwd: targetWs.cwd, flowId: targetFlowId, waitingNodes, error: `Flow "${targetFlowId}" has multiple waiting nodes (${waitingIds.join(", ")}); specify nodeId to bind the user's answer to a single node.` }, true);
    }
    const heldIds: string[] = [];
    for (const thId of (reqNodeId ? [reqNodeId] : waitingIds)) {
      const thSpec = persistedMachine.spec.nodes.find((n) => n.id === thId);
      if (thSpec?.kind === "human" && thSpec.human && effectiveReplyText) {
        const evalRes = evaluateHumanReply(thSpec.human, effectiveReplyText);
        if (evalRes.decision === "invalid") {
          return toolResult({ started: false, resumed: false, invalidReply: true, decision: "invalid", cwd: targetWs.cwd, flowId: targetFlowId, nodeId: thId, status: "waiting_input", ...(thSpec.human.options?.length ? { options: thSpec.human.options } : {}), error: evalRes.reason ?? "User reply is not valid for this human decision gate." }, true);
        }
        if (evalRes.decision === "hold") heldIds.push(thId);
      }
    }
    if (heldIds.length && cp?.stateVersion !== undefined && consumedKey && effectiveReplyText) {
      const held = persistHeldHumanDecision({
        targetWs, cp, persistedMachine, flowId: targetFlowId, nodeIds: heldIds, replyText: effectiveReplyText, ctx,
        steer, queuedIds: replySteerIds, consumedKey,
      });
      hub.syncGlobalUi(ctx, originWs);
      return toolResult({ started: false, resumed: false, held: true, decision: "hold", cwd: targetWs.cwd, flowId: targetFlowId,
        nodeId: reqNodeId, status: "waiting_input", reply: effectiveReplyText, reason: held });
    }
  } else if (persistedMachine && reqNodeId) {
    const tRt = persistedMachine.nodes[reqNodeId];
    if (!tRt) return toolResult({ started: false, resumed: false, cwd: targetWs.cwd, flowId: targetFlowId, nodeId: reqNodeId, error: `Unknown nodeId "${reqNodeId}" in Flow "${targetFlowId}".` }, true);
    const unmet = getUnmetResumeDependencies(persistedMachine, reqNodeId);
    const eligible = retryableNode(tRt.status) && unmet.length === 0;
    if (!eligible) {
      return toolResult({ started: false, resumed: false, cwd: targetWs.cwd, flowId: targetFlowId, nodeId: reqNodeId, nodeStatus: tRt.status, unmetDependencies: unmet, error: `Node "${reqNodeId}" cannot be resumed yet (status=${tRt.status}${unmet.length ? `; unmet dependencies: ${unmet.map((u) => `${u.nodeId} (${u.status})`).join(", ")}` : ""}).` }, true);
    }
  }
  let savedReply = false;
  if (steer && replyMessage) {
    if (confirmed) {
      confirmed.steer = steer;
      replySteerIds.push(steer.steerId);
    } else if (!targetWs.store.isClosed() && cp) {
      const saved = targetWs.store.commitWaitingResumeReply(targetFlowId, { expectedVersion: cp.stateVersion, steer });
      if (saved.steer?.steerId) replySteerIds.push(saved.steer.steerId);
      const refreshed = targetWs.store.getFlowCheckpoint(targetFlowId);
      if (refreshed) targetWs.room.syncFromCheckpoint(refreshed, ctx);
    } else {
      await targetWs.room.postUserSteer(replyMessage, ctx);
    }
    savedReply = !confirmed;
  }
  const busyResult = (activeFlowId: string, ownerPid: number | null, reason: string) => {
    // Preserve an actual user's early answer when another Flow owns the project.
    // A proxy receipt is only valid together with acquisition of this Flow's lease.
    if (!proxyTurn && !direct && confirmed?.steer) {
      targetWs.store.commitWaitingResumeReply(targetFlowId, { expectedVersion: confirmed.expectedVersion, steer: confirmed.steer });
      savedReply = true;
    }
    return toolResult({
      started: false, resumed: false, busy: true, cwd: targetWs.cwd, flowId: targetFlowId,
      status: cp?.status ?? "waiting_input", activeFlowId, ownerPid, savedReply, reason,
    });
  };
  if (targetWs.room.hasActiveLeaseOwnership() && targetWs.room.getSnapshot().flowId !== targetFlowId) {
    const activeFlowId = targetWs.room.getSnapshot().flowId ?? "unknown";
    return busyResult(activeFlowId, process.pid, `Project "${targetWs.cwd}" already has active Flow "${activeFlowId}" owned by PID ${process.pid}.`);
  }
  const background = params.wait === true ? false : Boolean(ctx?.hasUI);
  const otherWaitingIds = reqNodeId ? waitingIds.filter((id) => id !== reqNodeId) : [];
  const isPartialBatch = otherWaitingIds.length > 0;
  const pendingReplies = !direct && !proxyTurn && !targetWs.store.isClosed()
    ? targetWs.store.listOpenPendingFlowInputs(targetFlowId).filter((p) => p.sessionId === sid) : [];
  const pendingId = pendingReplies.length ? hub.inputSync.getBoundInputId(sid) : undefined;
  const humanDecision = targetWaitIds.some(id => persistedMachine?.spec.nodes.find(n => n.id === id)?.kind === "human");
  if (confirmed && humanDecision && effectiveReplyText && consumedKey && replySteerIds.length && !budgetPause) {
    confirmed.human = { steerIds: replySteerIds, question, targetNodeId: reqNodeId, roles: targetWs.roles, strandedId: stranded?.steerId,
      ...(!isPartialBatch ? { consumedTurnKey: consumedKey } : {}) };
  }
  const resume = () => targetWs.resumeManagedFlow(ctx, background, background ? undefined : signal, originWs, targetFlowId, {
    ...(confirmed ? { confirmed } : {}),
    ...(pendingId ? { pendingReply: { sessionId: sid, inputId: pendingId } } : {}),
    ...(reqNodeId ? { targetNodeId: reqNodeId } : {}), ...(effectiveReplyText ? { replyText: effectiveReplyText } : {}),
    ...(!confirmed?.human && !isPartialBatch && waitingNow && consumedKey ? { waitingConsumedTurnKey: consumedKey } : {}),
    ...(isPartialBatch ? { preExistingWaitingIds: otherWaitingIds } : {}),
    ...(waitingNow && !proxyTurn && !humanDecision && replySteerIds.length ? { roleReplySteerIds: replySteerIds } : {}),
  });
  let res: Awaited<ReturnType<typeof resume>>;
  try { res = await resume(); }
  catch (error) {
    if (error instanceof ProjectBusyError) return busyResult(error.activeFlowId, error.ownerPid, error.message);
    throw error;
  }
  hub.syncGlobalUi(ctx, originWs);
  const dec = decorateFlowDeliveryPayload({ ...(res as object), ...(targetWs.trustNotice ? { trustNotice: targetWs.trustNotice } : {}) });
  return toolResult(background ? dec : enrichAuthoritativeFlowPayload(targetWs, dec, { flowId: targetFlowId }));
}
