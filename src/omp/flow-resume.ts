import { createHash } from "node:crypto";
import { ProjectBusyError, type PersistedFlowCheckpoint } from "../core/store.ts";
import { canRoleDispatch, canRoleUseCompanionTool } from "../core/policy.ts";
import type { FlowMachineState, FlowUserSteer, RoleSpec } from "../core/types.ts";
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
const asString = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

type ToolResultFn = (payload: unknown, isError?: boolean) => unknown;
type ResumeSource = { kind: "tool"; nonHumanOrigin?: string | null } | { kind: "drawer"; version?: number };

interface ResumeCtx {
  hub: WorkspaceHub; originWs: ManagedWorkspace; targetWs: ManagedWorkspace; ctx: any; params: Record<string, unknown>;
  signal?: AbortSignal; activeRole: RoleSpec | null; toolResult: ToolResultFn;
  direct: boolean; nonHumanOrigin?: string | null; version?: number; sid: string;
  reqFlowId?: string; targetFlowId: string; reqQuestionKey?: string; rawNodeId?: string; msg?: string;
}
interface LoadedResume {
  cp: PersistedFlowCheckpoint | null; confirmed?: ConfirmedResume; persistedMachine: FlowMachineState | null | undefined;
  waitingNow: boolean; waitingIds: string[]; budgetPause: ReturnType<typeof getBudgetPause>; reqNodeId?: string; targetWaitIds: string[];
}
interface ResolvedTurn {
  confirmed?: ConfirmedResume; proxyTurn: boolean; proxyAnswer?: NonNullable<ConfirmedResume["proxy"]>["evidence"];
  humanReply?: { key: string; text: string; at?: number }; question: string; receiptId?: string;
  stranded?: FlowUserSteer; compatible: boolean; queued: FlowUserSteer[]; savedAnswer?: FlowUserSteer;
  replyMessage?: string; effectiveReplyText?: string;
}

const questionSignature = (machine: FlowMachineState | null | undefined, cp: PersistedFlowCheckpoint | null, ids: readonly string[]): string =>
  JSON.stringify(ids.length ? ids.map((id) => { const rt = machine?.nodes[id]; return [id, rt?.activeStageId ?? rt?.lastHandoffId ?? cp?.settledEventKey, rt?.questionsForUser]; }) : [cp?.settledEventKey]);

function resolveResumeTarget(
  hub: WorkspaceHub, originWs: ManagedWorkspace, ctx: any, reqFlowId: string | undefined, reqCwd: string | undefined, toolResult: ToolResultFn,
): { targetWs: ManagedWorkspace; targetFlowId: string } | { early: unknown } {
  if (reqFlowId) { const targetWs = hub.resolveFlowWorkspace(originWs, { flowId: reqFlowId, cwd: reqCwd }, ctx); targetWs.refresh(ctx); return { targetWs, targetFlowId: reqFlowId }; }
  const scopeWorkspaces = reqCwd ? [hub.resolveTargetWorkspace(originWs, reqCwd, ctx)] : hub.hydrateTrackedWorkspaces(originWs, ctx);
  const candidates = collectResumableFlowCandidates(scopeWorkspaces);
  if (candidates.length > 1) {
    const choices = candidates.map((c) => `${c.flowId} (${c.cwd}) [${c.status}: ${c.goal}]`).join("; ");
    return { early: toolResult({ started: false, resumed: false, ok: false, ambiguous: true, requiresFlowId: true, ...(reqCwd ? { cwd: scopeWorkspaces[0]!.cwd } : {}), candidates: candidates.map(({ cwd, flowId, status, goal, waitingNodes, recoverySummary }) => ({ cwd, flowId, status, goal, ...(waitingNodes ? { waitingNodes } : {}), ...(recoverySummary ? { recoverySummary } : {}) })), error: `Multiple waiting/resumable Flows exist; specify flowId or cwd (${choices}).` }, true) };
  }
  const targetWs = candidates[0]?.ws ?? scopeWorkspaces[0] ?? originWs; targetWs.refresh(ctx);
  if (!candidates[0]?.flowId) throw new Error("当前没有可断点续跑的中断/失败 Flow。");
  return { targetWs, targetFlowId: candidates[0].flowId };
}

function deriveWaitingTargets(machine: FlowMachineState | null | undefined, rawNodeId: string | undefined) {
  const waitingIds = machine?.status === "waiting_input" ? machine.nodeOrder.filter((id) => machine.nodes[id]?.status === "waiting_input") : [];
  const budgetPause = machine ? getBudgetPause(machine) : undefined, authPause = machine?.pendingAuthorization;
  const implicitId = !rawNodeId && waitingIds.length > 1
    ? (authPause?.nodeId && waitingIds.includes(authPause.nodeId) ? authPause.nodeId : budgetPause?.nodeId && waitingIds.includes(budgetPause.nodeId) ? budgetPause.nodeId : undefined)
    : undefined;
  const reqNodeId = machine ? resolveLegacyTargetNodeId(machine, rawNodeId ?? implicitId) : (rawNodeId ?? implicitId);
  return { waitingIds, budgetPause, reqNodeId, targetWaitIds: reqNodeId ? [reqNodeId] : waitingIds };
}

const failResume = (rc: ResumeCtx, extra: Record<string, unknown>, isError = true) =>
  rc.toolResult({ started: false, resumed: false, cwd: rc.targetWs.cwd, flowId: rc.targetFlowId, ...extra }, isError);

function assertCheckpointCleanAndResumable(targetWs: ManagedWorkspace, targetFlowId: string, reqFlowId: string | undefined, cp: PersistedFlowCheckpoint | null): void {
  if (reqFlowId && !cp && targetWs.room.getSnapshot().flowId !== reqFlowId) throw new Error(`Unknown flowId "${reqFlowId}".`);
  if (!cp) return;
  const pendingUndo = planFlowChanges(targetWs.cwd, targetFlowId, cp, targetWs.store).undo;
  if (pendingUndo && pendingUndo.phase !== "applied") {
    throw new Error(`Flow "${targetFlowId}" 存在未完成的主工作区写入记录（phase=${pendingUndo.phase}），请先执行 /flow undo 或在 /flow 抽屉恢复写入前的工作区，再决定是否续跑。`);
  }
  if (!isCheckpointResumable(cp)) throw new Error(`Flow "${cp.flowId}" 当前状态为 ${cp.status}，无法断点续跑。`);
}

function loadResumeCheckpoint(rc: ResumeCtx): LoadedResume | { early: unknown } {
  const { targetWs, targetFlowId, reqFlowId, direct, version, reqQuestionKey, rawNodeId } = rc;
  if (direct && version === undefined) throw new Error("缺少确认版本，请重新打开操作菜单。");
  const cp = targetWs.store.isClosed() ? null
    : !direct && targetWs.room.hasActiveLeaseOwnership() && targetWs.room.getSnapshot().flowId === targetFlowId
      ? targetWs.store.getFlowCheckpoint(targetFlowId) : targetWs.store.reclaimDeadCheckpoint(targetFlowId, direct ? version : undefined);
  let confirmed: ConfirmedResume | undefined;
  if (direct) { if (cp?.stateVersion === undefined) throw new Error("任务已更新，请重新打开操作菜单。"); confirmed = { expectedVersion: cp.stateVersion }; }
  assertCheckpointCleanAndResumable(targetWs, targetFlowId, reqFlowId, cp);
  let persistedMachine = readCheckpointMachine(cp);
  if (!persistedMachine && targetWs.room.getSnapshot().flowId === targetFlowId) persistedMachine = targetWs.room.getPersistedMachineState();
  if (persistedMachine) persistedMachine = migrateLegacySubStateMachine(persistedMachine, targetWs.roles);
  const waitingNow = (cp?.status ?? targetWs.room.getSnapshot().status) === "waiting_input" || cp?.cancelledFromStatus === "waiting_input" || persistedMachine?.status === "waiting_input";
  if (waitingNow && reqQuestionKey && cp?.waitingQuestionKey && reqQuestionKey !== cp.waitingQuestionKey) {
    return { early: failResume(rc, { staleQuestion: true, expectedQuestionKey: cp.waitingQuestionKey, receivedQuestionKey: reqQuestionKey, status: cp.status, error: `Flow "${targetFlowId}" is waiting on a different question (${cp.waitingQuestionKey}); stale answer for ${reqQuestionKey} rejected.` }) };
  }
  if (direct && waitingNow && cp?.status !== "cancelled") throw new Error("请在主会话对话中回复待答问题。");
  return { cp, confirmed, persistedMachine, waitingNow, ...deriveWaitingTargets(persistedMachine, rawNodeId) };
}

function isStrandedOrCompatible(
  cp: PersistedFlowCheckpoint | null, machine: FlowMachineState | null | undefined, previous: FlowUserSteer | undefined,
  userTurn: ReturnType<WorkspaceHub["waitingUserTurn"]> | undefined, question: string, targetWaitIds: readonly string[],
  msg: string | undefined, reqNodeId: string | undefined,
): { stranded?: FlowUserSteer; compatible: boolean } {
  const stranded = Boolean(
    cp?.status === "interrupted" && machine?.status === "waiting_input" && previous && userTurn?.reply
    && previous.source === "user" && previous.consumedByStage === "human-resume" && previous.replyTo?.question === question
    && previous.replyTo.turnKey === userTurn.reply.key && previous.text === userTurn.reply.text && previous.replyTo.at === userTurn.reply.at
    && targetWaitIds.every((id) => machine.spec.nodes.some((n) => n.id === id && n.kind === "human")),
  ) ? previous : undefined;
  const compatible = Boolean(
    msg && previous && previous.consumedAt && previous.consumedByStage !== "human-hold" && previous.replyTo?.compatible?.includes(question)
    && previous.targetRole && reqNodeId && machine && areWaitingNodesSingleGroup(machine, [previous.targetRole, reqNodeId])
    && (!userTurn?.blocked || (previous.replyTo.at !== undefined && previous.replyTo.at === userTurn.reply?.at)),
  );
  return { stranded, compatible };
}

function inspectSavedReply(rc: ResumeCtx, loaded: LoadedResume) {
  const { cp, persistedMachine, waitingNow, reqNodeId, targetWaitIds } = loaded;
  const issued = targetWaitIds.map((id) => persistedMachine?.nodes[id]?.questionIssuedAt);
  const questionIssuedAt = cp?.status === "waiting_input" && issued.length && issued.every((at): at is string => Boolean(at)) ? issued.sort().at(-1) : undefined;
  const userTurn = !rc.direct && waitingNow && !rc.nonHumanOrigin ? rc.hub.waitingUserTurn(rc.targetFlowId, rc.ctx, { ws: rc.targetWs, questionIssuedAt }) : undefined;
  const question = questionSignature(persistedMachine, cp, targetWaitIds);
  const receiptId = userTurn?.reply ? humanReceiptId(rc.targetFlowId, rc.sid, userTurn.reply.key) : undefined;
  const previous = receiptId ? cp?.userSteers?.find((s) => s.steerId === receiptId) : undefined;
  const { stranded, compatible } = isStrandedOrCompatible(cp, persistedMachine, previous, userTurn, question, targetWaitIds, rc.msg, reqNodeId);
  const queued = waitingNow && cp?.status !== "cancelled" ? (cp?.userSteers ?? []).filter((s) => s.source === "user" && s.replyTo?.question === question && !s.consumedAt) : [];
  if (stranded) queued.push(stranded);
  const savedAnswer = queued.at(-1), ownerId = savedAnswer?.replyTo && humanReceiptId(rc.targetFlowId, rc.sid, savedAnswer.replyTo.turnKey);
  const owned = Boolean(ownerId && (savedAnswer?.steerId === ownerId || savedAnswer?.steerId === ownerId + "-" + createHash("sha256").update(question).digest("hex")));
  return { userTurn, question, receiptId, previous, stranded, compatible, queued, savedAnswer, owned };
}

function verifyProxyTurnAuthority(rc: ResumeCtx, loaded: LoadedResume): { confirmed: ConfirmedResume } | { early: unknown } {
  const { targetWs, ctx, params, activeRole, targetFlowId, sid, nonHumanOrigin, reqQuestionKey, msg } = rc;
  const { cp, persistedMachine, targetWaitIds } = loaded;
  const base = { ok: false, awaitingUserReply: true, status: cp?.status };
  const barred = nonHumanOrigin && nonHumanOrigin !== "extension" ? `来源 ${nonHumanOrigin} 无代答权限`
    : !canRoleDispatch(activeRole) || isHostSubagentSession(ctx) ? "仅主会话总控可以代答"
    : cp?.status !== "waiting_input" ? "代答仅适用于普通专员待答问题" : proxyHumanOnlyReason(persistedMachine, targetWaitIds);
  if (barred || !cp) return { early: failResume(rc, { ...base, blockedByAuthorityGuard: true, proxyEscalatedToUser: true, turnOrigin: nonHumanOrigin ?? "wakeup", error: `${barred}。请在主会话向用户提问并等待真人回复。` }) };
  const result = verifyProxyEvidence(params, targetWs.cwd, targetWs.store, cp, ctx);
  if ("error" in result) return { early: failResume(rc, { ...base, ...result }) };
  if (!msg) return { early: failResume(rc, { ...base, requiresReply: true, error: "请在 message 中提供有依据的回复。" }) };
  if (!reqQuestionKey || !cp.waitingQuestionKey) return { early: failResume(rc, { ...base, questionKeyRequired: true, error: "代答须绑定本次通知所载的问题键。旧通知缺少键时，请在主会话询问用户。" }) };
  if (cp.stateVersion === undefined) throw new Error("缺少可绑定的检查点版本，无法代答。");
  return { confirmed: { expectedVersion: cp.stateVersion, proxy: { questionKey: reqQuestionKey, mandateId: cp.mandateId, evidence: result.evidence, roles: targetWs.roles, notice: { recipient: sid, text: formatProxyNotice(targetFlowId, targetWaitIds, msg, result.evidence) } } } };
}

function resolveWaitingReplyAndProxy(rc: ResumeCtx, loaded: LoadedResume): ResolvedTurn | { early: unknown } {
  const { cp, waitingNow } = loaded;
  let confirmed = loaded.confirmed;
  const { userTurn, question, receiptId, previous, stranded, compatible, queued, savedAnswer, owned } = inspectSavedReply(rc, loaded);
  if (!rc.nonHumanOrigin && previous?.consumedByStage === "human-hold" && previous.replyTo?.question === question) {
    return { early: rc.toolResult({ resumed: false, held: true, decision: "hold", flowId: rc.targetFlowId, status: cp?.status, reply: previous.text }) };
  }
  const proxyTurn = Boolean(rc.nonHumanOrigin || (userTurn?.blocked && !compatible && !(!rc.direct && !rc.nonHumanOrigin && !rc.msg && owned) && !stranded));
  if (!proxyTurn && rc.msg && previous && previous.replyTo?.question !== question && !compatible) {
    return { early: rc.toolResult({ resumed: false, requiresReply: true, flowId: rc.targetFlowId, status: cp?.status, error: "这条真人回复已绑定另一个问题。请在主会话提供当前问题的回复。" }, true) };
  }
  if (proxyTurn) { const pr = verifyProxyTurnAuthority(rc, loaded); if ("early" in pr) return pr; confirmed = pr.confirmed; }
  if (!confirmed && waitingNow && cp?.stateVersion !== undefined) confirmed = { expectedVersion: cp.stateVersion };
  const humanReply = !proxyTurn && userTurn?.reply?.text ? userTurn.reply : undefined;
  if (humanReply && classifyBusyUserInput(humanReply.text) === "query") {
    return { early: failResume(rc, { awaitingUserReply: true, queryNotAnswer: true, status: cp?.status ?? "waiting_input", actualUserMessage: humanReply.text, error: `Latest user message (${JSON.stringify(humanReply.text)}) is a progress query, not an answer to the pending question. Report status and wait for the user's explicit answer.` }) };
  }
  const proxyAnswer = confirmed?.proxy?.evidence;
  const replyMessage = proxyAnswer ? formatProxyAnswer(rc.msg!, proxyAnswer) : (rc.msg && waitingNow ? humanReply?.text : rc.msg);
  return { confirmed, proxyTurn, proxyAnswer, humanReply, question, receiptId, stranded, compatible, queued, savedAnswer, replyMessage, effectiveReplyText: replyMessage ?? (owned ? savedAnswer?.text : undefined) };
}

function buildReplySteer(loaded: LoadedResume, turn: ResolvedTurn) {
  if (!turn.replyMessage) return undefined;
  const { cp, persistedMachine, waitingNow, waitingIds, reqNodeId, targetWaitIds } = loaded;
  const { text: steerText, targetRole } = waitingNow ? { text: turn.replyMessage, targetRole: targetWaitIds.length === 1 ? targetWaitIds[0] : null } : parseDirectedSteer(turn.replyMessage);
  const siblings = reqNodeId && persistedMachine
    ? waitingIds.filter((id) => id !== reqNodeId && areWaitingNodesSingleGroup(persistedMachine, [reqNodeId, id])).map((id) => questionSignature(persistedMachine, cp, [id]))
    : [];
  const replyTo = waitingNow && turn.humanReply ? { question: turn.question, turnKey: turn.humanReply.key, at: turn.humanReply.at, ...(siblings.length ? { compatible: siblings } : {}) } : undefined;
  const scopedId = turn.compatible && turn.receiptId ? turn.receiptId + "-" + createHash("sha256").update(turn.question).digest("hex") : turn.receiptId;
  return {
    steerId: scopedId || `reply-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    text: steerText, targetRole: reqNodeId ?? targetRole ?? null,
    ...(replyTo ? { replyTo, source: "user" as const } : {}),
    ...(turn.proxyAnswer ? { source: "coordinator" as const, evidenceRef: turn.proxyAnswer.evidenceRef } : {}),
  };
}

function validateWaitingHumanNodes(rc: ResumeCtx, loaded: LoadedResume, effectiveReplyText?: string): { heldIds: string[]; early?: unknown } {
  const heldIds: string[] = [];
  for (const thId of (loaded.reqNodeId ? [loaded.reqNodeId] : loaded.waitingIds)) {
    const thSpec = loaded.persistedMachine!.spec.nodes.find((n) => n.id === thId);
    if (thSpec?.kind !== "human" || !thSpec.human || !effectiveReplyText) continue;
    const evalRes = evaluateHumanReply(thSpec.human, effectiveReplyText);
    if (evalRes.decision === "invalid") {
      return { heldIds, early: failResume(rc, { invalidReply: true, decision: "invalid", nodeId: thId, status: "waiting_input", ...(thSpec.human.options?.length ? { options: thSpec.human.options } : {}), error: evalRes.reason ?? "User reply is not valid for this human decision gate." }) };
    }
    if (evalRes.decision === "hold") heldIds.push(thId);
  }
  return { heldIds };
}

function validateMachineNodeResume(rc: ResumeCtx, loaded: LoadedResume, effectiveReplyText: string | undefined, steer: ReturnType<typeof buildReplySteer>, replySteerIds: string[], consumedKey?: string): unknown | undefined {
  const { cp, persistedMachine, waitingIds, reqNodeId } = loaded;
  if (persistedMachine?.status === "waiting_input") {
    const waitingNodes = waitingIds.map((id) => ({ nodeId: id, questions: [...(persistedMachine.nodes[id]?.questionsForUser ?? [])] }));
    if (reqNodeId && !waitingIds.includes(reqNodeId)) {
      return failResume(rc, { nodeId: reqNodeId, waitingNodes, error: `Node "${reqNodeId}" is not waiting for input in Flow "${rc.targetFlowId}" (waiting: ${waitingIds.join(", ") || "none"}).` });
    }
    if (!reqNodeId && waitingIds.length > 1 && !areWaitingNodesSingleGroup(persistedMachine, waitingIds)) {
      return failResume(rc, { requiresNodeId: true, waitingNodes, error: `Flow "${rc.targetFlowId}" has multiple waiting nodes (${waitingIds.join(", ")}); specify nodeId to bind the user's answer to a single node.` });
    }
    const check = validateWaitingHumanNodes(rc, loaded, effectiveReplyText);
    if (check.early !== undefined) return check.early;
    if (check.heldIds.length && cp?.stateVersion !== undefined && consumedKey && effectiveReplyText) {
      const held = persistHeldHumanDecision({ targetWs: rc.targetWs, cp, persistedMachine, flowId: rc.targetFlowId, nodeIds: check.heldIds, replyText: effectiveReplyText, ctx: rc.ctx, steer, queuedIds: replySteerIds, consumedKey });
      rc.hub.syncGlobalUi(rc.ctx, rc.originWs);
      return failResume(rc, { held: true, decision: "hold", nodeId: reqNodeId, status: "waiting_input", reply: effectiveReplyText, reason: held }, false);
    }
    return undefined;
  }
  if (!persistedMachine || !reqNodeId) return undefined;
  const tRt = persistedMachine.nodes[reqNodeId];
  if (!tRt) return failResume(rc, { nodeId: reqNodeId, error: `Unknown nodeId "${reqNodeId}" in Flow "${rc.targetFlowId}".` });
  const unmet = getUnmetResumeDependencies(persistedMachine, reqNodeId);
  if (retryableNode(tRt.status) && unmet.length === 0) return undefined;
  return failResume(rc, {
    nodeId: reqNodeId, nodeStatus: tRt.status, unmetDependencies: unmet,
    error: `Node "${reqNodeId}" cannot be resumed yet (status=${tRt.status}${unmet.length ? `; unmet dependencies: ${unmet.map((u) => `${u.nodeId} (${u.status})`).join(", ")}` : ""}).`,
  });
}

function validatePauseAndNodeGates(rc: ResumeCtx, loaded: LoadedResume, turn: ResolvedTurn, steer: ReturnType<typeof buildReplySteer>, replySteerIds: string[], consumedKey?: string): unknown | undefined {
  const { cp, persistedMachine, budgetPause, waitingNow, reqNodeId } = loaded, { effectiveReplyText } = turn;
  if (budgetPause && (budgetDecision(persistedMachine!, effectiveReplyText, reqNodeId) === "unclear" || (!rc.direct && !authorizeBudgetTool(rc.hub, rc.targetFlowId, rc.ctx, { action: "resume", reply: rc.msg ?? effectiveReplyText })))) {
    return rc.toolResult({ started: false, resumed: false, held: true, awaitingUserReply: true, flowId: rc.targetFlowId, status: "waiting_input", reason: "预算暂停中。请明确回复继续、取消或具体修订要求。未启动新阶段。" });
  }
  const authPause = persistedMachine?.pendingAuthorization;
  const liveRev = cp?.mandateId && !rc.targetWs.store.isClosed() ? rc.targetWs.store.getMandate(cp.mandateId)?.rev : undefined;
  const authSuperseded = Boolean(authPause && liveRev && liveRev > (persistedMachine?.reconciledMandateRev ?? persistedMachine?.initialMandateRev ?? 1));
  if (authPause && !authSuperseded && (authorizationDecision(persistedMachine!, effectiveReplyText, reqNodeId) === "unclear" || (!rc.direct && !authorizeAuthorizationTool(rc.hub, rc.targetFlowId, rc.ctx, { action: "resume", reply: rc.msg ?? effectiveReplyText })))) {
    return rc.toolResult({ started: false, resumed: false, held: true, awaitingUserReply: true, flowId: rc.targetFlowId, status: "waiting_input", reason: "外部授权暂停中。请明确回复「放行本次操作」、「仅给建议不执行」或「取消任务」。未启动新阶段。" });
  }
  if (waitingNow && !effectiveReplyText && !authSuperseded && !(rc.direct && cp?.status === "cancelled")) {
    return failResume(rc, { requiresReply: true, status: cp?.status ?? "waiting_input", error: `Flow "${rc.targetFlowId}" is waiting for user input; pass the user's explicit non-empty reply in message before resuming.` });
  }
  return validateMachineNodeResume(rc, loaded, effectiveReplyText, steer, replySteerIds, consumedKey);
}

async function persistReplySteer(
  rc: ResumeCtx, cp: PersistedFlowCheckpoint | null, confirmed: ConfirmedResume | undefined,
  steer: ReturnType<typeof buildReplySteer>, replyMessage: string | undefined, replySteerIds: string[],
): Promise<boolean> {
  if (!steer || !replyMessage) return false;
  if (confirmed) { confirmed.steer = steer; replySteerIds.push(steer.steerId); return false; }
  if (!rc.targetWs.store.isClosed() && cp) {
    const saved = rc.targetWs.store.commitWaitingResumeReply(rc.targetFlowId, { expectedVersion: cp.stateVersion, steer });
    if (saved.steer?.steerId) replySteerIds.push(saved.steer.steerId);
    const refreshed = rc.targetWs.store.getFlowCheckpoint(rc.targetFlowId);
    if (refreshed) rc.targetWs.room.syncFromCheckpoint(refreshed, rc.ctx);
  } else await rc.targetWs.room.postUserSteer(replyMessage, rc.ctx);
  return true;
}

async function commitAndDispatchResume(rc: ResumeCtx, loaded: LoadedResume, turn: ResolvedTurn, steer: ReturnType<typeof buildReplySteer>, replySteerIds: string[], consumedKey?: string) {
  const { targetWs, targetFlowId, ctx, params, signal, direct, sid, hub, originWs, toolResult } = rc;
  const { cp, persistedMachine, waitingNow, waitingIds, targetWaitIds, budgetPause, reqNodeId } = loaded;
  const { confirmed, proxyTurn, question, stranded, replyMessage, effectiveReplyText } = turn;
  let savedReply = await persistReplySteer(rc, cp, confirmed, steer, replyMessage, replySteerIds);
  const busyResult = (activeFlowId: string, ownerPid: number | null, reason: string) => {
    if (!proxyTurn && !direct && confirmed?.steer) { targetWs.store.commitWaitingResumeReply(targetFlowId, { expectedVersion: confirmed.expectedVersion, steer: confirmed.steer }); savedReply = true; }
    return failResume(rc, { busy: true, status: cp?.status ?? "waiting_input", activeFlowId, ownerPid, savedReply, reason }, false);
  };
  if (targetWs.room.hasActiveLeaseOwnership() && targetWs.room.getSnapshot().flowId !== targetFlowId) {
    const activeFlowId = targetWs.room.getSnapshot().flowId ?? "unknown";
    return busyResult(activeFlowId, process.pid, `Project "${targetWs.cwd}" already has active Flow "${activeFlowId}" owned by PID ${process.pid}.`);
  }
  const background = params.wait === true ? false : Boolean(ctx?.hasUI);
  const otherWaitingIds = reqNodeId ? waitingIds.filter((id) => id !== reqNodeId) : [], isPartialBatch = otherWaitingIds.length > 0;
  const pendingId = !direct && !proxyTurn && !targetWs.store.isClosed() && targetWs.store.listOpenPendingFlowInputs(targetFlowId).some((p) => p.sessionId === sid) ? hub.inputSync.getBoundInputId(sid) : undefined;
  const humanDecision = targetWaitIds.some((id) => persistedMachine?.spec.nodes.find((n) => n.id === id)?.kind === "human");
  if (confirmed && humanDecision && effectiveReplyText && consumedKey && replySteerIds.length && !budgetPause) {
    confirmed.human = { steerIds: replySteerIds, question, targetNodeId: reqNodeId, roles: targetWs.roles, strandedId: stranded?.steerId, ...(!isPartialBatch ? { consumedTurnKey: consumedKey } : {}) };
  }
  try {
    const res = await targetWs.resumeManagedFlow(ctx, background, background ? undefined : signal, originWs, targetFlowId, {
      ...(confirmed ? { confirmed } : {}), ...(pendingId ? { pendingReply: { sessionId: sid, inputId: pendingId } } : {}),
      ...(reqNodeId ? { targetNodeId: reqNodeId } : {}), ...(effectiveReplyText ? { replyText: effectiveReplyText } : {}),
      ...(!confirmed?.human && !isPartialBatch && waitingNow && consumedKey ? { waitingConsumedTurnKey: consumedKey } : {}),
      ...(isPartialBatch ? { preExistingWaitingIds: otherWaitingIds } : {}),
      ...(waitingNow && !proxyTurn && !humanDecision && replySteerIds.length ? { roleReplySteerIds: replySteerIds } : {}),
      ...(!direct && !proxyTurn ? { onResumed: () => { hub.inputSync.resolveClarifyingInputs(sid, targetFlowId, "supplement"); } } : {}),
    });
    hub.syncGlobalUi(ctx, originWs);
    const dec = decorateFlowDeliveryPayload({ ...(res as object), ...(targetWs.trustNotice ? { trustNotice: targetWs.trustNotice } : {}) });
    return toolResult(background ? dec : enrichAuthoritativeFlowPayload(targetWs, dec, { flowId: targetFlowId }));
  } catch (error) {
    if (error instanceof ProjectBusyError) return busyResult(error.activeFlowId, error.ownerPid, error.message);
    throw error;
  }
}

// Only the main conversation answers waiting questions. Source and checkpoint fences come from the host.
export async function resumeFlow(input: {
  hub: WorkspaceHub; originWs: ManagedWorkspace; ctx: any; params: Record<string, unknown>; signal?: AbortSignal;
  activeRole: RoleSpec | null; toolResult: ToolResultFn; source: ResumeSource;
}) {
  const { hub, originWs, ctx, params, signal, activeRole, toolResult, source } = input;
  const direct = source.kind === "drawer", nonHumanOrigin = direct ? null : source.nonHumanOrigin;
  const perm = canRoleUseCompanionTool(activeRole, "enhance_flow_control", "resume");
  if (!perm.allowed) throw new Error(perm.reason);
  const reqFlowId = asString(params.flowId), target = resolveResumeTarget(hub, originWs, ctx, reqFlowId, asString(params.cwd), toolResult);
  if ("early" in target) return target.early;
  const rc: ResumeCtx = {
    hub, originWs, targetWs: target.targetWs, ctx, params, signal, activeRole, toolResult, direct, nonHumanOrigin,
    version: direct ? source.version : undefined, sid: originWs.getSessionId(ctx), reqFlowId, targetFlowId: target.targetFlowId,
    reqQuestionKey: asString(params.questionKey), rawNodeId: asString(params.nodeId), msg: asString(params.message),
  };
  const loaded = loadResumeCheckpoint(rc);
  if ("early" in loaded) return loaded.early;
  const turn = resolveWaitingReplyAndProxy(rc, loaded);
  if ("early" in turn) return turn.early;
  const consumedKey = turn.replyMessage ? turn.humanReply?.key : turn.savedAnswer?.replyTo?.turnKey;
  const replySteerIds = turn.queued.map((s) => s.steerId).filter((s): s is string => Boolean(s));
  const steer = buildReplySteer(loaded, turn);
  const gateEarly = validatePauseAndNodeGates(rc, loaded, turn, steer, replySteerIds, consumedKey);
  if (gateEarly !== undefined) return gateEarly;
  return commitAndDispatchResume(rc, loaded, turn, steer, replySteerIds, consumedKey);
}
