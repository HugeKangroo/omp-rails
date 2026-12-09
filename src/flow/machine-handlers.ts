import { isFlowResumable } from "../core/flow-recovery.ts";
import { applyFlowCancel, applyFlowPause, requireRecovery } from "./recovery.ts";
import { gateReceipt } from "./gate-receipt.ts";
import { awaitResolution, spawnResolver } from "./merge-resolution.ts";
import { applyAuthorizationDecision, applyAuthorizationPause, authorizationDecision, consumeTemporaryGrants, proxyHumanOnlyReason } from "./auth-pause.ts";
import { beginApprovedSegment, budgetDecision } from "./budget-pause.ts";
import type { FlowCommand, FlowEvent, FlowMachineState } from "../core/graph-types.ts";
import { evaluateHumanReply } from "./human-policy.ts";
import {
  areNodeDependenciesSatisfied, areWaitingNodesSingleGroup, dispatchSingleNode, emitTerminalCleanup, evaluateFlowSettlement,
  formatWaitingNodesReason, getNodeSpec, getUnmetResumeDependencies, handleMandateRevised, handleRejection, handleResilienceRecovery,
  makeNodeRuntime, scheduleReadyNodes, suspendRunningNodes, type MachineTransitionOptions,
} from "./machine-helpers.ts";
import { syncWorkPackagesOnState } from "./work-packages.ts";

export type TransitionResult = { state: FlowMachineState; commands: FlowCommand[] };
export interface TransitionCtx {
  next: FlowMachineState;
  commands: FlowCommand[];
  nowIso: string;
  opts?: MachineTransitionOptions;
  isStale: (nodeId: string, eventStageId?: string) => boolean;
  isTerminal: (status: FlowMachineState["status"]) => boolean;
  finish: () => TransitionResult;
  unchanged: () => TransitionResult;
  cancel: (reason: string) => TransitionResult;
}

export const retryableNode = (status: string): boolean => ["ready", "running", "failed", "cancelled", "blocked"].includes(status);

const setNodeHandoff = (next: FlowMachineState, nodeId: string, handoff?: NonNullable<Extract<FlowEvent, { type: "NODE_SUCCEEDED" }>["handoff"]>): void => {
  if (!handoff) return;
  const rt = next.nodes[nodeId]!;
  rt.lastHandoff = handoff; rt.lastHandoffId = handoff.id; next.lastHandoffId = handoff.id;
};

const settleAndFinish = (ctx: TransitionCtx, schedule = true, syncPackages = true): TransitionResult => {
  if (syncPackages) syncWorkPackagesOnState(ctx.next, ctx.nowIso);
  if (schedule) scheduleReadyNodes(ctx.next, ctx.commands, ctx.nowIso);
  evaluateFlowSettlement(ctx.next, ctx.commands, ctx.nowIso);
  return ctx.finish();
};

type ResumeEvent = Extract<FlowEvent, { type: "FLOW_RESUME" }>;

function validateResumeGates(
  ctx: TransitionCtx, event: ResumeEvent, waitingNodes: readonly string[], trimmedReply: string | undefined,
): { early?: TransitionResult; authDecision?: ReturnType<typeof authorizationDecision> } {
  const { next, commands } = ctx;
  if (!isFlowResumable(next.status)) return { early: { state: next, commands } };
  if (event.proxyAnswer) {
    if (proxyHumanOnlyReason(next, event.targetNodeId ? [event.targetNodeId] : waitingNodes) || !trimmedReply) return { early: ctx.unchanged() };
    if (event.revision) { next.reason = "目标已修订，请先核对当前问题与修订内容。"; return { early: ctx.finish() }; }
  }
  const pause = next.pendingBudgetPause;
  if (pause) {
    const decision = budgetDecision(next, trimmedReply, event.targetNodeId);
    if (decision === "cancel") return { early: ctx.cancel("Cancelled by user at budget pause.") };
    if (decision === "unclear" || (pause.kind === "critique" && decision === "approve")) return { early: ctx.unchanged() };
  }
  const authPause = next.pendingAuthorization;
  const authDecision = authPause && !event.revision ? authorizationDecision(next, trimmedReply, event.targetNodeId) : undefined;
  if (authPause && !event.revision) {
    if (authDecision === "cancel") return { early: ctx.cancel("Cancelled by user at authorization pause.") };
    if (!authDecision || authDecision === "unclear") return { early: ctx.unchanged() };
  }
  return { authDecision };
}

function validateResumeTargeting(
  ctx: TransitionCtx, event: ResumeEvent, waitingNodes: readonly string[], trimmedReply: string | undefined,
): TransitionResult | undefined {
  const { next, commands } = ctx;
  if (next.status === "waiting_input" && (!trimmedReply || (!event.targetNodeId && waitingNodes.length > 1 && !areWaitingNodesSingleGroup(next, waitingNodes)))) {
    next.reason = formatWaitingNodesReason(next, waitingNodes);
    return ctx.finish();
  }
  if (!event.targetNodeId) return undefined;
  const tRt = next.nodes[event.targetNodeId];
  if (!tRt) return { state: next, commands };
  const unmet = getUnmetResumeDependencies(next, event.targetNodeId);
  if (tRt.status === "waiting_input" || (retryableNode(tRt.status) && unmet.length === 0)) return undefined;
  next.reason = `Node "${event.targetNodeId}" is not ready to resume (status=${tRt.status}${unmet.length ? `; unmet dependencies: ${unmet.map((u) => `${u.nodeId} (${u.status})`).join(", ")}` : ""}).`;
  return ctx.finish();
}

const pushHumanReplyBoard = (commands: FlowCommand[], id: string, prompt: string | null | undefined, reply: string, decision: string): void => {
  commands.push({ type: "APPEND_BOARD", entry: { nodeId: id, kind: "user_steer", speaker: "user", target: id, text: reply, metadata: { ...(prompt ? { question: prompt } : {}), nodeId: id, decision } } });
};

function evaluateResumeHumanNodes(
  ctx: TransitionCtx, targets: readonly string[], waitingNodes: readonly string[], trimmedReply: string | undefined,
): { early?: TransitionResult; decisions: Map<string, ReturnType<typeof evaluateHumanReply>> } {
  const decisions = new Map<string, ReturnType<typeof evaluateHumanReply>>();
  for (const id of targets) {
    const rt = ctx.next.nodes[id]!, spec = getNodeSpec(ctx.next, id)!;
    if (spec.kind !== "human" || rt.status !== "waiting_input") continue;
    const evalRes = evaluateHumanReply(spec.human ?? { prompt: rt.questionPrompt ?? "" }, trimmedReply ?? "");
    if (evalRes.decision === "invalid") {
      ctx.next.reason = evalRes.reason ?? formatWaitingNodesReason(ctx.next, waitingNodes);
      return { early: ctx.finish(), decisions };
    }
    if (evalRes.decision === "hold") {
      rt.lastReply = trimmedReply!;
      pushHumanReplyBoard(ctx.commands, id, rt.questionPrompt, trimmedReply!, "hold");
      ctx.next.reason = evalRes.reason ?? formatWaitingNodesReason(ctx.next, waitingNodes);
      return { early: ctx.finish(), decisions };
    }
    decisions.set(id, evalRes);
  }
  return { decisions };
}

function applyResumeTargets(
  ctx: TransitionCtx, event: ResumeEvent, targets: readonly string[],
  humanDecisions: ReadonlyMap<string, ReturnType<typeof evaluateHumanReply>>,
  trimmedReply: string | undefined, effectiveNodeReply: string | undefined, authReplyText: string | undefined,
): Map<string, string> {
  const { next, commands, nowIso } = ctx;
  const replyByNode = new Map<string, string>();
  for (const id of targets) {
    const rt = next.nodes[id]!, spec = getNodeSpec(next, id)!;
    if (spec.kind === "human" && rt.status === "waiting_input") {
      const evalRes = humanDecisions.get(id)!;
      rt.questionsForUser = []; rt.lastReply = trimmedReply!; rt.endedAt = nowIso;
      if (evalRes.decision === "cancel") { rt.status = "cancelled"; rt.lastError = evalRes.reason ?? `Cancelled by user (${trimmedReply!}).`; }
      else rt.status = "succeeded";
      pushHumanReplyBoard(commands, id, rt.questionPrompt, trimmedReply!, evalRes.decision);
      continue;
    }
    rt.status = event.proxyAnswer ? "ready" : "pending";
    rt.activeStageId = null; rt.lastError = null; rt.endedAt = null; rt.questionsForUser = []; rt.escalationTarget = undefined;
    if (!effectiveNodeReply) continue;
    if (rt.critiquePendingQuestions?.length) {
      rt.critiqueClarifications = [...(rt.critiqueClarifications ?? []), { questions: [...rt.critiquePendingQuestions], answer: effectiveNodeReply }];
      rt.critiquePendingQuestions = [];
    }
    if (event.proxyAnswer) rt.proxyAnswerCount = (rt.proxyAnswerCount ?? 0) + 1; else delete rt.proxyAnswerCount;
    rt.lastReply = effectiveNodeReply; rt.pendingReplyText = effectiveNodeReply; replyByNode.set(id, effectiveNodeReply);
    if (!authReplyText) {
      commands.push({ type: "APPEND_BOARD", entry: { nodeId: id, kind: "user_steer", speaker: event.proxyAnswer ? "coordinator" : "user", target: id, text: effectiveNodeReply, ...(event.proxyAnswer ? { metadata: { source: "coordinator", ...event.proxyAnswer } } : {}) } });
    }
  }
  return replyByNode;
}

function handleFlowResume(ctx: TransitionCtx, event: ResumeEvent): TransitionResult {
  const { next, commands, nowIso } = ctx;
  const waitingNodes = next.nodeOrder.filter((id) => next.nodes[id]!.status === "waiting_input");
  const trimmedReply = event.replyText?.trim();
  const gate = validateResumeGates(ctx, event, waitingNodes, trimmedReply);
  if (gate.early) return gate.early;
  const targetingEarly = validateResumeTargeting(ctx, event, waitingNodes, trimmedReply);
  if (targetingEarly) return targetingEarly;
  const targets = event.targetNodeId ? [event.targetNodeId]
    : next.status === "waiting_input" ? waitingNodes : next.nodeOrder.filter((id) => retryableNode(next.nodes[id]!.status));
  const humanCheck = evaluateResumeHumanNodes(ctx, targets, waitingNodes, trimmedReply);
  if (humanCheck.early) return humanCheck.early;
  const pause = next.pendingBudgetPause, authPause = next.pendingAuthorization;
  next.status = "running"; next.endedAt = null; next.reason = undefined; delete next.preparingWorktreeGroups;
  if (pause) beginApprovedSegment(next, nowIso);
  const authReplyText = authPause && (gate.authDecision === "approve" || gate.authDecision === "decline_suggest")
    ? applyAuthorizationDecision(next, gate.authDecision, nowIso, commands) : undefined;
  if (event.revision) { handleMandateRevised(next, event.revision, commands, nowIso); return ctx.finish(); }
  const replyByNode = applyResumeTargets(ctx, event, targets, humanCheck.decisions, trimmedReply, authReplyText ?? trimmedReply, authReplyText);
  syncWorkPackagesOnState(next, nowIso);
  if (event.deferDispatch || event.proxyAnswer) return ctx.finish();
  const hasPendingReply = next.nodeOrder.some((id) => next.nodes[id]?.pendingReplyText);
  scheduleReadyNodes(next, commands, nowIso, replyByNode);
  evaluateFlowSettlement(next, commands, nowIso, Boolean(event.targetNodeId) || hasPendingReply);
  return ctx.finish();
}

function handleBudgetPause(ctx: TransitionCtx, event: Extract<FlowEvent, { type: "FLOW_BUDGET_PAUSE" }>): TransitionResult {
  const { next, commands } = ctx;
  if (next.status !== "running") return ctx.unchanged();
  suspendRunningNodes(next, commands, event.reason, event.nodeId);
  const targetPauseId = event.nodeId && next.nodes[event.nodeId] ? event.nodeId
    : next.nodeOrder.find((id) => next.nodes[id]!.status === "ready" && getNodeSpec(next, id)?.kind !== "human");
  if (targetPauseId) {
    const pRt = next.nodes[targetPauseId]!;
    setNodeHandoff(next, targetPauseId, event.handoff);
    if (event.handoffWorkspaceFingerprint) pRt.handoffWorkspaceFingerprint = event.handoffWorkspaceFingerprint;
    pRt.escalationTarget = "user"; pRt.status = "waiting_input"; pRt.questionsForUser = [event.reason];
  }
  next.pendingBudgetPause = { kind: event.kind ?? "flow_cost", nodeId: targetPauseId };
  next.status = "waiting_input"; next.reason = event.reason;
  commands.push({ type: "APPEND_BOARD", entry: { kind: "system", speaker: "flow", target: "user", text: `⏸ ${event.reason}` } });
  commands.push({ type: "WAKE_COORDINATOR", kind: "needs_input", summary: event.reason, ...(targetPauseId ? { nodeId: targetPauseId } : {}) });
  return ctx.finish();
}

function handleHoldPendingInput(ctx: TransitionCtx, event: Extract<FlowEvent, { type: "FLOW_HOLD_PENDING_INPUT" }>): TransitionResult {
  if (ctx.isStale(event.nodeId, event.stageId)) return ctx.unchanged();
  const { next, commands, nowIso } = ctx, rt = next.nodes[event.nodeId]!;
  setNodeHandoff(next, event.nodeId, event.handoff);
  rt.handoffWorkspaceFingerprint = event.handoffWorkspaceFingerprint ?? null;
  rt.critiquedHandoffId = event.critiquedHandoffId ?? null;
  rt.critiquedWorkspaceFingerprint = event.critiquedHandoffId ? (event.critiquedWorkspaceFingerprint ?? null) : null;
  if (event.pendingRepairFeedback) rt.lastRepairFeedback = event.pendingRepairFeedback;
  suspendRunningNodes(next, commands, "Paused while flow awaits user input adjudication.", event.nodeId);
  next.status = "interrupted"; next.pendingInputHeld = true; next.reason = event.reason; next.endedAt = nowIso;
  return ctx.finish();
}

function handleNodeWorktreeReady(ctx: TransitionCtx, event: Extract<FlowEvent, { type: "NODE_WORKTREE_READY" }>): TransitionResult {
  const { next, commands, nowIso } = ctx, rt = next.nodes[event.nodeId];
  if (!rt || next.status !== "running" || (event.stageId && rt.activeStageId !== event.stageId)) return ctx.unchanged();
  const groupKey = event.worktreeGroup ?? getNodeSpec(next, event.nodeId)?.worktreeGroup;
  const waiters = groupKey && next.preparingWorktreeGroups?.[groupKey] ? [...next.preparingWorktreeGroups[groupKey]!] : [event.nodeId];
  if (groupKey && next.preparingWorktreeGroups) {
    const nextGroups = { ...next.preparingWorktreeGroups };
    delete nextGroups[groupKey];
    next.preparingWorktreeGroups = Object.keys(nextGroups).length > 0 ? nextGroups : undefined;
  }
  for (const wId of waiters) {
    const wRt = next.nodes[wId];
    if (!wRt || wRt.status !== "running") continue;
    wRt.worktreePath = event.worktreePath; wRt.status = "ready";
    dispatchSingleNode(next, wId, commands, nowIso);
  }
  return ctx.finish();
}

function handleNodeSucceeded(ctx: TransitionCtx, event: Extract<FlowEvent, { type: "NODE_SUCCEEDED" }>): TransitionResult {
  if (ctx.isStale(event.nodeId, event.stageId)) return ctx.unchanged();
  const { next, commands, nowIso } = ctx, rt = next.nodes[event.nodeId]!;
  delete rt.proxyAnswerCount;
  consumeTemporaryGrants(next, nowIso, event.nodeId);
  if (rt.resolution) rt.resolution = { ...rt.resolution, publication: undefined };
  rt.status = "succeeded"; rt.activeStageId = null; rt.endedAt = nowIso; setNodeHandoff(next, event.nodeId, event.handoff);
  rt.lastError = null; rt.lastRepairFeedback = null; rt.questionsForUser = []; rt.escalatedModel = null;
  rt.critiquedHandoffId = null; rt.critiquedWorkspaceFingerprint = null; rt.handoffWorkspaceFingerprint = null; rt.critiquePendingQuestions = [];
  rt.sessionResidency = event.sessionWarm ? "warm" : "disposed";
  if (event.commitRef) rt.commitRef = event.commitRef;
  if (event.commitSha) {
    rt.commitSha = event.commitSha;
    if (next.pendingLanding && !rt.resolution && rt.effectiveWorkspace === "inherit") next.pendingLanding = { ...next.pendingLanding, candidateCommitSha: event.commitSha };
  }
  commands.push({ type: "APPEND_BOARD", entry: { nodeId: event.nodeId, kind: "handoff", speaker: event.handoff.fromRole, target: event.handoff.toTarget, text: event.handoff.summary } });
  return settleAndFinish(ctx);
}

function handleNodeNeedsInput(ctx: TransitionCtx, event: Extract<FlowEvent, { type: "NODE_NEEDS_INPUT" }>): TransitionResult {
  if (ctx.isStale(event.nodeId, event.stageId)) return ctx.unchanged();
  const { next, commands, nowIso } = ctx, rt = next.nodes[event.nodeId]!;
  rt.status = "waiting_input"; rt.activeStageId = null;
  setNodeHandoff(next, event.nodeId, event.handoff);
  rt.questionsForUser = [...event.questions];
  if (event.fromBlindCritique) rt.critiquePendingQuestions = [...event.questions];
  rt.sessionResidency = event.sessionWarm ? "warm" : "disposed";
  if (event.authorizationRequest) {
    applyAuthorizationPause(next, event.authorizationRequest, commands, event.questions);
    syncWorkPackagesOnState(next, nowIso);
    return ctx.finish();
  }
  rt.escalationTarget = (rt.proxyAnswerCount ?? 0) >= 1 ? "user" : event.escalationTarget ?? event.handoff?.escalationTarget ?? "user";
  const escLabel = rt.escalationTarget === "coordinator" ? "待主控确认" : "待确认";
  commands.push({ type: "APPEND_BOARD", entry: { nodeId: event.nodeId, kind: "handoff", speaker: event.handoff?.fromRole ?? event.nodeId, target: rt.escalationTarget, text: `${escLabel}: ${event.questions.join(" | ") || event.handoff?.summary || ""}` } });
  return settleAndFinish(ctx, next.spec.policies.pauseOnWaitingInput !== "whole_flow");
}

function handleGateCompleted(ctx: TransitionCtx, event: Extract<FlowEvent, { type: "GATE_COMPLETED" }>): TransitionResult {
  if (ctx.isStale(event.nodeId, event.stageId)) return ctx.unchanged();
  const { next, commands, nowIso, opts } = ctx, rt = next.nodes[event.nodeId]!;
  rt.lastGateEvidence = event.evidence;
  setNodeHandoff(next, event.nodeId, event.handoff);
  const { command, exitCode, metrics } = event.evidence;
  const summary = `${event.passed ? "PASS" : "FAIL"} (${command}, exit=${exitCode})`;
  commands.push({
    type: "APPEND_BOARD",
    entry: {
      nodeId: event.nodeId, kind: "gate_result", speaker: event.nodeId, target: "all",
      text: metrics ? `${summary} metrics=${JSON.stringify(metrics)}` : summary,
      metadata: { ...(metrics ? { metrics } : {}), ...(event.handoff ? { receipt: gateReceipt(event.handoff, event.evidence, event.passed) } : {}) },
    },
  });
  if (event.passed) { rt.status = "succeeded"; rt.activeStageId = null; rt.endedAt = nowIso; rt.lastError = null; return settleAndFinish(ctx); }
  handleRejection(next, event.nodeId, event.feedback ?? `Gate "${command}" failed (exit ${exitCode}): ${event.evidence.outputSnippet}`, undefined, commands, nowIso, opts);
  return ctx.finish();
}

function handleMergeCompleted(ctx: TransitionCtx, event: Extract<FlowEvent, { type: "MERGE_COMPLETED" }>): TransitionResult {
  const { next, commands, nowIso } = ctx, spec = getNodeSpec(next, event.nodeId);
  if (!spec || ctx.isStale(event.nodeId, event.stageId)) return { state: next, commands };
  const rt = next.nodes[event.nodeId]!;
  setNodeHandoff(next, event.nodeId, event.handoff);
  commands.push({ type: "APPEND_BOARD", entry: { nodeId: event.nodeId, kind: "merge_result", speaker: event.nodeId, target: "all", text: event.summary } });
  if (event.ok) {
    rt.status = "succeeded"; rt.activeStageId = null; rt.endedAt = nowIso; rt.commitRef = event.mergedRef ?? null; rt.commitSha = event.mergedCommitSha ?? null;
    next.pendingLanding = event.pendingLanding;
    if (!event.pendingLanding) { next.mergedRef = event.mergedRef ?? null; next.mergedCommitSha = event.mergedCommitSha ?? null; }
    return settleAndFinish(ctx);
  }
  if (event.mergedRef) { rt.commitRef = event.mergedRef; next.mergedRef = event.mergedRef; }
  if (event.mergedCommitSha) { rt.commitSha = event.mergedCommitSha; next.mergedCommitSha = event.mergedCommitSha; }
  const msg = `Merge conflicts in ${event.nodeId}: ${(event.conflicts ?? []).join(", ") || event.summary}`;
  if ((spec.merge?.conflictPolicy ?? "spawn_resolver") === "fail") {
    rt.status = "blocked"; rt.activeStageId = null; rt.endedAt = nowIso; rt.lastError = msg;
    return settleAndFinish(ctx, true, false);
  }
  if (!spawnResolver(next, spec, event, commands, nowIso)) {
    rt.pendingConflict = event.checkout;
    const limit = next.repairRound >= next.maxRepairRounds ? " (repair limit reached)" : "";
    awaitResolution(next, commands, event.nodeId, msg + limit + (event.checkout ? ` in ${event.checkout.worktreePath}` : ""));
  }
  return ctx.finish();
}

function applyPatchNodes(next: FlowMachineState, event: Extract<FlowEvent, { type: "GRAPH_PATCH" }>): number {
  const { patch, validated } = event;
  let addedCount = 0;
  if (validated?.normalizedSpec) {
    next.spec = { ...validated.normalizedSpec, nodes: validated.normalizedSpec.nodes.map((n) => ({ ...n, dependsOn: [...n.dependsOn] })), policies: { ...validated.normalizedSpec.policies } };
    for (const norm of next.spec.nodes) {
      if (next.nodes[norm.id]) continue;
      next.nodeOrder.push(norm.id);
      next.nodes[norm.id] = makeNodeRuntime(norm, validated.waveByNode[norm.id] ?? 0, validated.effectiveWorkspaceByNode[norm.id] ?? norm.workspace ?? "inherit");
      addedCount += 1;
    }
    return addedCount;
  }
  for (const rw of patch.rewireDeps ?? []) { const spec = getNodeSpec(next, rw.nodeId); if (spec) spec.dependsOn = [...rw.dependsOn]; }
  for (const add of patch.addNodes ?? []) {
    next.spec.nodes.push({ ...add, dependsOn: [...add.dependsOn] }); next.nodeOrder.push(add.id);
    next.nodes[add.id] = makeNodeRuntime(add, 0, add.workspace ?? "inherit"); addedCount += 1;
  }
  return addedCount;
}

function handleGraphPatch(ctx: TransitionCtx, event: Extract<FlowEvent, { type: "GRAPH_PATCH" }>): TransitionResult {
  const { next, commands, nowIso } = ctx;
  if (ctx.isTerminal(next.status)) return { state: next, commands };
  const { patch, validated } = event;
  for (const skipId of patch.skipNodeIds ?? []) {
    const rt = next.nodes[skipId];
    if (rt && (rt.status === "pending" || rt.status === "ready")) { rt.status = "skipped"; rt.endedAt = nowIso; }
  }
  const addedCount = applyPatchNodes(next, event);
  if (validated) {
    next.waves = validated.waves.map((w) => [...w]);
    for (const [id, w] of Object.entries(validated.waveByNode)) if (next.nodes[id]) next.nodes[id]!.waveIndex = w;
  }
  for (const id of next.nodeOrder) {
    const rt = next.nodes[id]!, spec = getNodeSpec(next, id);
    if (rt.status === "ready" && spec && !areNodeDependenciesSatisfied(next, spec)) rt.status = "pending";
  }
  commands.push({ type: "APPEND_BOARD", entry: { kind: "system", speaker: "coordinator", target: "all", text: `动态更新任务图 (+${addedCount} 节点, 跳过 ${patch.skipNodeIds?.length ?? 0} 节点)` } });
  return settleAndFinish(ctx, true, false);
}

const endNode = (next: FlowMachineState, nodeId: string, status: FlowMachineState["nodes"][string]["status"], nowIso: string, lastError: string | null) => {
  const rt = next.nodes[nodeId]!;
  rt.status = status; rt.activeStageId = null; rt.endedAt = nowIso; rt.lastError = lastError;
  return rt;
};

export const FLOW_EVENT_HANDLERS: {
  [K in FlowEvent["type"]]: (ctx: TransitionCtx, event: Extract<FlowEvent, { type: K }>) => TransitionResult;
} = {
  FLOW_START: (ctx) => {
    if (ctx.next.status !== "draft") return { state: ctx.next, commands: ctx.commands };
    ctx.next.status = "running"; ctx.next.startedAt = ctx.nowIso; ctx.next.segmentStartedAt = ctx.nowIso;
    ctx.commands.push({ type: "APPEND_BOARD", entry: { kind: "brief", speaker: "coordinator", target: "all", text: ctx.next.spec.goal } });
    return settleAndFinish(ctx, true, false);
  },
  FLOW_CONTINUE: (ctx, event) => {
    if (ctx.next.status !== "running") return ctx.unchanged();
    const hasReply = ctx.next.nodeOrder.some((id) => ctx.next.nodes[id]?.pendingReplyText);
    scheduleReadyNodes(ctx.next, ctx.commands, ctx.nowIso);
    evaluateFlowSettlement(ctx.next, ctx.commands, ctx.nowIso, hasReply || Boolean(event.targetNodeId));
    return ctx.finish();
  },
  RECOVERY_INPUTS_LOST: (ctx, event) => {
    if ((!isFlowResumable(ctx.next.status) && ctx.next.status !== "running") || !event.nodeIds.length) return ctx.unchanged();
    requireRecovery(ctx.next, event.nodeIds, ctx.commands, ctx.nowIso);
    return ctx.finish();
  },
  FLOW_RESUME: handleFlowResume,
  FLOW_PAUSE: (ctx, event) => { if (ctx.isTerminal(ctx.next.status)) return ctx.unchanged(); applyFlowPause(ctx.next, ctx.commands, event.reason, ctx.nowIso); return ctx.finish(); },
  FLOW_CANCEL: (ctx, event) => { if (ctx.isTerminal(ctx.next.status)) return ctx.unchanged(); applyFlowCancel(ctx.next, ctx.commands, event.reason, ctx.nowIso); emitTerminalCleanup(ctx.next, ctx.commands); return ctx.finish(); },
  FLOW_BUDGET_PAUSE: handleBudgetPause,
  FLOW_HOLD_PENDING_INPUT: handleHoldPendingInput,
  NODE_WORKTREE_READY: handleNodeWorktreeReady,
  NODE_DISPATCHED: (ctx, event) => {
    const rt = ctx.next.nodes[event.nodeId];
    if (rt?.status === "running") { rt.activeStageId = event.stageId; if (event.modelLabel) { rt.currentModel = event.modelLabel; if (!rt.triedModels.includes(event.modelLabel)) rt.triedModels.push(event.modelLabel); } }
    return ctx.finish();
  },
  RESOLUTION_REVIEWED: (ctx, event) => {
    const rt = ctx.next.nodes[event.nodeId];
    if (!rt?.resolution || ctx.isStale(event.nodeId, event.stageId)) return ctx.unchanged();
    rt.resolution = { ...rt.resolution, publication: { tree: event.tree, createdAt: ctx.nowIso, handoff: event.handoff } };
    ctx.commands.push({ type: "PUBLISH_RESOLUTION", nodeId: event.nodeId, stageId: event.stageId });
    return ctx.finish();
  },
  RESOLUTION_INVALIDATED: (ctx, event) => {
    const rt = ctx.next.nodes[event.nodeId];
    if (!rt?.resolution || ctx.isStale(event.nodeId, event.stageId)) return ctx.unchanged();
    rt.resolution = { ...rt.resolution, publication: undefined };
    awaitResolution(ctx.next, ctx.commands, event.nodeId, event.reason);
    return ctx.finish();
  },
  NODE_SUCCEEDED: handleNodeSucceeded,
  NODE_NEEDS_INPUT: handleNodeNeedsInput,
  NODE_REJECTED: (ctx, event) => {
    if (ctx.isStale(event.nodeId, event.stageId)) return ctx.unchanged();
    consumeTemporaryGrants(ctx.next, ctx.nowIso, event.nodeId);
    if (event.syncedGoal) ctx.next.spec = { ...ctx.next.spec, goal: event.syncedGoal };
    setNodeHandoff(ctx.next, event.nodeId, event.handoff);
    ctx.next.nodes[event.nodeId]!.sessionResidency = event.preserveWarmSession ? "warm" : "disposed";
    handleRejection(ctx.next, event.nodeId, event.feedback, event.targetNodeId, ctx.commands, ctx.nowIso, ctx.opts);
    return ctx.finish();
  },
  NODE_BLOCKED: (ctx, event) => {
    if (ctx.isStale(event.nodeId, event.stageId)) return ctx.unchanged();
    consumeTemporaryGrants(ctx.next, ctx.nowIso, event.nodeId);
    if (event.syncedGoal) ctx.next.spec = { ...ctx.next.spec, goal: event.syncedGoal };
    endNode(ctx.next, event.nodeId, "blocked", ctx.nowIso, event.reason);
    setNodeHandoff(ctx.next, event.nodeId, event.handoff);
    return settleAndFinish(ctx);
  },
  NODE_VIOLATION: (ctx, event) => {
    if (ctx.isStale(event.nodeId, event.stageId)) return ctx.unchanged();
    consumeTemporaryGrants(ctx.next, ctx.nowIso);
    endNode(ctx.next, event.nodeId, "violation", ctx.nowIso, event.reason);
    for (const id of ctx.next.nodeOrder) if (ctx.next.nodes[id]!.status === "running") ctx.commands.push({ type: "ABORT_NODE", nodeId: id, reason: event.reason });
    ctx.next.status = "violation"; ctx.next.endedAt = ctx.nowIso; ctx.next.reason = event.reason;
    emitTerminalCleanup(ctx.next, ctx.commands);
    return ctx.finish();
  },
  NODE_ABORTED_BY_SUPERVISOR: (ctx, event) => {
    if (ctx.isStale(event.nodeId, event.stageId)) return ctx.unchanged();
    consumeTemporaryGrants(ctx.next, ctx.nowIso, event.nodeId);
    endNode(ctx.next, event.nodeId, "failed", ctx.nowIso, `[supervisor] ${event.reason}`);
    if (!ctx.next.nodeOrder.some((id) => id !== event.nodeId && ctx.next.nodes[id]!.status === "running")) {
      ctx.next.status = "aborted_by_supervisor"; ctx.next.endedAt = ctx.nowIso; ctx.next.reason = event.reason;
      emitTerminalCleanup(ctx.next, ctx.commands); return ctx.finish();
    }
    return settleAndFinish(ctx);
  },
  NODE_HOST_ERROR: (ctx, event) => { if (ctx.isStale(event.nodeId, event.stageId)) return ctx.unchanged(); handleResilienceRecovery(ctx.next, event.nodeId, event.error, event.retryable, event.currentModel, ctx.commands, ctx.nowIso, Boolean(event.noProgress)); return ctx.finish(); },
  NODE_STALLED: (ctx, event) => { if (ctx.isStale(event.nodeId, event.stageId)) return ctx.unchanged(); handleResilienceRecovery(ctx.next, event.nodeId, `Stream stalled for ${event.idleSec}s`, true, event.currentModel, ctx.commands, ctx.nowIso, Boolean(event.noProgress)); return ctx.finish(); },
  GATE_COMPLETED: handleGateCompleted,
  MERGE_COMPLETED: handleMergeCompleted,
  MANDATE_REVISED: (ctx, event) => { if (ctx.isTerminal(ctx.next.status)) return { state: ctx.next, commands: ctx.commands }; handleMandateRevised(ctx.next, event, ctx.commands, ctx.nowIso); return ctx.finish(); },
  GRAPH_PATCH: handleGraphPatch,
};
