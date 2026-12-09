import { isFlowResumable } from "../core/flow-recovery.ts";
import { requireRecovery } from "./recovery.ts";
import { bindMergeResolver } from "./graph.ts";
import { gateReceipt } from "./gate-receipt.ts";
import { awaitResolution, resolutionFailure, spawnResolver } from "./merge-resolution.ts";
import { applyAuthorizationDecision, applyAuthorizationPause, authorizationDecision, consumeTemporaryGrants, proxyHumanOnlyReason } from "./auth-pause.ts";
import { beginApprovedSegment, budgetDecision, getBudgetPause, migrateBudgetPause } from "./budget-pause.ts";
import { recordEventUsage } from "./usage-ledger.ts";
import type { FlowCommand, FlowEvent, FlowGraphSpec, FlowMachineState, FlowNodeRuntime, GraphValidationResult } from "../core/graph-types.ts";
import { evaluateHumanReply } from "./human-policy.ts";
import {
  areNodeDependenciesSatisfied, areWaitingNodesSingleGroup, buildFlowGraphSnapshot, cloneState, computeHumanOptionsSig, dispatchSingleNode,
  emitTerminalCleanup, evaluateFlowSettlement, finishTransition, formatWaitingNodesReason, getNodeSpec, getUnmetResumeDependencies,
  handleMandateRevised, handleRejection, handleResilienceRecovery, makeNodeRuntime, normalizeWaitingQuestionKeyText,
  scheduleReadyNodes, suspendRunningNodes, type MachineTransitionOptions,
} from "./machine-helpers.ts";
import { syncWorkPackagesOnState } from "./work-packages.ts";
import type { RoleSpec } from "../core/types.ts";

export { areWaitingNodesSingleGroup, buildFlowGraphSnapshot, computeHumanOptionsSig, normalizeWaitingQuestionKeyText, proxyHumanOnlyReason, type MachineTransitionOptions };

const SETTLED_FLOW_STATUSES = new Set([
  "completed", "blocked", "stagnated", "rejected_max_rounds",
  "violation", "aborted_by_supervisor", "failed", "cancelled",
]);

export { isFlowResumable };

/** True when the current execution loop has reached a settled outcome (note: failed/cancelled remain explicitly resumable via FLOW_RESUME). */
export const isFlowTerminal = (status: FlowMachineState["status"]): boolean => SETTLED_FLOW_STATUSES.has(status);

export const retryableNode = (status: string) => ["ready", "running", "failed", "cancelled", "blocked"].includes(status);

function isStaleNodeEvent(state: FlowMachineState, nodeId: string, eventStageId?: string): boolean {
  const rt = state.nodes[nodeId];
  if (!rt || isFlowTerminal(state.status) || state.status !== "running") return true;
  if (rt.status !== "running") return true;
  if (eventStageId && rt.activeStageId && rt.activeStageId !== eventStageId) return true;
  return false;
}

export function createInitialFlowState(input: {
  flowId: string;
  mandateId: string;
  cwd: string;
  spec: FlowGraphSpec;
  validation: GraphValidationResult;
  initialHandoffId?: string | null;
  roleSnapshots?: Record<string, RoleSpec>;
  initialMandateRev?: number;
  initialGoal?: string;
  nowIso: string;
}): FlowMachineState {
  const draft = input.validation.normalizedSpec ?? input.spec;
  const effectiveSpec = { ...draft, nodes: draft.nodes.map(node => bindMergeResolver(node, id => input.roleSnapshots?.[id], true)) };
  const nodes: Record<string, FlowNodeRuntime> = {};
  for (const node of effectiveSpec.nodes) {
    nodes[node.id] = makeNodeRuntime(
      node,
      input.validation.waveByNode[node.id] ?? 0,
      input.validation.effectiveWorkspaceByNode[node.id] ?? node.workspace ?? "inherit",
    );
  }
  return {
    flowId: input.flowId, mandateId: input.mandateId, cwd: input.cwd, spec: effectiveSpec, status: "draft",
    nodes, nodeOrder: effectiveSpec.nodes.map((n) => n.id), waves: input.validation.waves.map((w) => [...w]),
    repairRound: 0, maxRepairRounds: effectiveSpec.policies.maxRepairRounds, lastRejectionSig: null,
    nextStageSeq: 0, boardSeq: 0, initialHandoffId: input.initialHandoffId ?? null,
    lastHandoffId: input.initialHandoffId ?? null, mergedRef: null,
    ...(input.roleSnapshots ? { roleSnapshots: { ...input.roleSnapshots } } : {}),
    ...(input.initialMandateRev !== undefined ? { initialMandateRev: input.initialMandateRev } : {}),
    ...(input.initialGoal !== undefined ? { initialGoal: input.initialGoal } : {}),
    startedAt: null, endedAt: null,
  };
}

export function transitionFlow(
  state: FlowMachineState,
  event: FlowEvent,
  nowIso: string,
  opts?: MachineTransitionOptions,
): { state: FlowMachineState; commands: FlowCommand[] } {
  const next = cloneState(state);
  migrateBudgetPause(next);
  const commands: FlowCommand[] = [];
  const finish = () => finishTransition(state, next, commands);

  // A stale result cannot change control state, but the underlying request
  // can still have incurred a bill (abort, cancellation, revision preemption).
  const usageChanged = recordEventUsage(next, event);
  const unchanged = () => usageChanged ? finish() : { state: next, commands };

  if ("nodeId" in event && event.nodeId && next.nodes[event.nodeId]?.resolution) {
    const reason = resolutionFailure(event);
    if (reason !== undefined) {
      if (isStaleNodeEvent(next, event.nodeId, "stageId" in event ? event.stageId : undefined)) return unchanged();
      awaitResolution(next, commands, event.nodeId, reason);
      return finish();
    }
  }

  // An accepted negative decision survives a crash before the next scheduling pass.
  if (event.type === "FLOW_CONTINUE" || (event.type === "FLOW_RESUME" && state.status === "interrupted")) {
    const rejected = next.spec.nodes.find(n => {
      const rt = next.nodes[n.id];
      return n.kind === "human" && n.human && rt?.status === "cancelled" && rt.lastReply && evaluateHumanReply(n.human, rt.lastReply).decision === "cancel";
    });
    if (rejected) return transitionFlow(next, { type: "FLOW_CANCEL", reason: next.nodes[rejected.id]!.lastError ?? "Cancelled by user." }, nowIso, opts);
  }

  switch (event.type) {
    case "FLOW_START": {
      if (next.status !== "draft") return { state: next, commands };
      next.status = "running"; next.startedAt = nowIso; next.segmentStartedAt = nowIso;
      commands.push({ type: "APPEND_BOARD", entry: { kind: "brief", speaker: "coordinator", target: "all", text: next.spec.goal } });
      scheduleReadyNodes(next, commands, nowIso);
      evaluateFlowSettlement(next, commands, nowIso);
      return finish();
    }
    case "FLOW_CONTINUE": {
      if (next.status !== "running") return unchanged();
      const hasReply = next.nodeOrder.some(id => next.nodes[id]?.pendingReplyText);
      scheduleReadyNodes(next, commands, nowIso);
      evaluateFlowSettlement(next, commands, nowIso, hasReply || Boolean(event.targetNodeId));
      return finish();
    }
    case "RECOVERY_INPUTS_LOST":
      if ((!isFlowResumable(next.status) && next.status !== "running") || !event.nodeIds.length) return unchanged();
      requireRecovery(next, event.nodeIds, commands, nowIso);
      return finish();
    case "FLOW_RESUME": {
      if (!isFlowResumable(next.status)) {
        return { state: next, commands };
      }
      const waitingNodes = next.nodeOrder.filter((id) => next.nodes[id]!.status === "waiting_input");
      const trimmedReply = event.replyText?.trim();
      if (event.proxyAnswer) {
        const blocked = proxyHumanOnlyReason(next, event.targetNodeId ? [event.targetNodeId] : waitingNodes);
        if (blocked || !trimmedReply) return unchanged();
        if (event.revision) {
          next.reason = "目标已修订，请先核对当前问题与修订内容。";
          return finish();
        }
      }
      const pause = next.pendingBudgetPause;
      if (pause) {
        const decision = budgetDecision(next, trimmedReply, event.targetNodeId);
        if (decision === "cancel") return transitionFlow(next, { type: "FLOW_CANCEL", reason: "Cancelled by user at budget pause." }, nowIso, opts);
        // A critique approval must first verify the retained draft in prepareHeldFlowResume.
        if (decision === "unclear" || (pause.kind === "critique" && decision === "approve")) return unchanged();
      }
      const authPause = next.pendingAuthorization;
      const authDecision = authPause && !event.revision ? authorizationDecision(next, trimmedReply, event.targetNodeId) : undefined;
      if (authPause && !event.revision) {
        if (authDecision === "cancel") return transitionFlow(next, { type: "FLOW_CANCEL", reason: "Cancelled by user at authorization pause." }, nowIso, opts);
        if (!authDecision || authDecision === "unclear") return unchanged();
      }
      if (next.status === "waiting_input" && !trimmedReply) {
        next.reason = formatWaitingNodesReason(next, waitingNodes);
        return finish();
      }
      if (next.status === "waiting_input" && !event.targetNodeId && waitingNodes.length > 1 && !areWaitingNodesSingleGroup(next, waitingNodes)) {
        next.reason = formatWaitingNodesReason(next, waitingNodes);
        return finish();
      }
      if (event.targetNodeId) {
        const tRt = next.nodes[event.targetNodeId];
        if (!tRt) return { state: next, commands };
        const unmet = getUnmetResumeDependencies(next, event.targetNodeId);
        const eligible = tRt.status === "waiting_input" || (
          retryableNode(tRt.status) &&
          unmet.length === 0
        );
        if (!eligible) {
          next.reason = `Node "${event.targetNodeId}" is not ready to resume (status=${tRt.status}${unmet.length ? `; unmet dependencies: ${unmet.map((u) => `${u.nodeId} (${u.status})`).join(", ")}` : ""}).`;
          return finish();
        }
      }
      const prevStatus = next.status;
      const replyByNode = new Map<string, string>();
      const targets = event.targetNodeId
        ? [event.targetNodeId]
        : prevStatus === "waiting_input"
          ? waitingNodes
          : next.nodeOrder.filter((id) => {
              const st = next.nodes[id]!.status;
              return retryableNode(st);
            });

      const appendHumanReply = (id: string, prompt: string | null | undefined, decision: string) => {
        commands.push({
          type: "APPEND_BOARD",
          entry: {
            nodeId: id, kind: "user_steer", speaker: "user", target: id, text: trimmedReply!,
            metadata: { ...(prompt ? { question: prompt } : {}), nodeId: id, decision },
          },
        });
      };

      const humanDecisions = new Map<string, ReturnType<typeof evaluateHumanReply>>();
      for (const id of targets) {
        const rt = next.nodes[id]!, spec = getNodeSpec(next, id)!;
        if (spec.kind !== "human" || rt.status !== "waiting_input") continue;
        const evalRes = evaluateHumanReply(spec.human ?? { prompt: rt.questionPrompt ?? "" }, trimmedReply ?? "");
        if (evalRes.decision === "invalid") {
          next.reason = evalRes.reason ?? formatWaitingNodesReason(next, waitingNodes);
          return finish();
        }
        if (evalRes.decision === "hold") {
          rt.lastReply = trimmedReply!;
          appendHumanReply(id, rt.questionPrompt, "hold");
          next.reason = evalRes.reason ?? formatWaitingNodesReason(next, waitingNodes);
          return finish();
        }
        humanDecisions.set(id, evalRes);
      }

      next.status = "running";
      next.endedAt = null;
      next.reason = undefined;
      // Older suspended checkpoints could retain waiters for aborted work.
      delete next.preparingWorktreeGroups;
      if (pause) beginApprovedSegment(next, nowIso);
      const authReplyText = authPause && authDecision && (authDecision === "approve" || authDecision === "decline_suggest")
        ? applyAuthorizationDecision(next, authDecision, nowIso, commands)
        : undefined;
      if (event.revision) {
        handleMandateRevised(next, event.revision, commands, nowIso);
        return finish();
      }
      const effectiveNodeReply = authReplyText ?? trimmedReply;
      for (const id of targets) {
        const rt = next.nodes[id]!, spec = getNodeSpec(next, id)!;
        if (spec.kind === "human" && rt.status === "waiting_input") {
          const evalRes = humanDecisions.get(id)!;
          rt.questionsForUser = [];
          rt.lastReply = trimmedReply!;
          rt.endedAt = nowIso;
          if (evalRes.decision === "cancel") {
            rt.status = "cancelled";
            rt.lastError = evalRes.reason ?? `Cancelled by user (${trimmedReply!}).`;
          } else {
            rt.status = "succeeded";
          }
          appendHumanReply(id, rt.questionPrompt, evalRes.decision);
        } else {
          rt.status = event.proxyAnswer ? "ready" : "pending";
          rt.activeStageId = null;
          rt.lastError = null;
          rt.endedAt = null;
          rt.questionsForUser = [];
          rt.escalationTarget = undefined;
          if (effectiveNodeReply) {
            if (rt.critiquePendingQuestions?.length) {
              rt.critiqueClarifications = [
                ...(rt.critiqueClarifications ?? []),
                { questions: [...rt.critiquePendingQuestions], answer: effectiveNodeReply },
              ];
              rt.critiquePendingQuestions = [];
            }
            if (event.proxyAnswer) rt.proxyAnswerCount = (rt.proxyAnswerCount ?? 0) + 1;
            else delete rt.proxyAnswerCount;
            rt.lastReply = effectiveNodeReply;
            rt.pendingReplyText = effectiveNodeReply;
            replyByNode.set(id, effectiveNodeReply);
            if (!authReplyText) {
              commands.push({ type: "APPEND_BOARD", entry: {
                nodeId: id, kind: "user_steer", speaker: event.proxyAnswer ? "coordinator" : "user", target: id, text: effectiveNodeReply,
                ...(event.proxyAnswer ? { metadata: { source: "coordinator", ...event.proxyAnswer } } : {}),
              } });
            }
          }
        }
      }
      syncWorkPackagesOnState(next, nowIso);
      // The lease transaction commits accepted replies while they are still pending dispatch.
      if (event.deferDispatch || event.proxyAnswer) return finish();
      const hasPendingReply = next.nodeOrder.some(id => next.nodes[id]?.pendingReplyText);
      scheduleReadyNodes(next, commands, nowIso, replyByNode);
      evaluateFlowSettlement(next, commands, nowIso, Boolean(event.targetNodeId) || hasPendingReply);
      return finish();
    }
    case "FLOW_CANCEL": {
      if (isFlowTerminal(next.status)) return unchanged();
      delete next.pendingBudgetPause; delete next.pendingAuthorization; consumeTemporaryGrants(next, nowIso);
      next.status = "cancelled"; next.endedAt = nowIso; next.reason = event.reason ?? "Cancelled by user.";
      for (const id of next.nodeOrder) {
        const rt = next.nodes[id]!;
        if (rt.status === "running") commands.push({ type: "ABORT_NODE", nodeId: id, reason: next.reason });
        if (rt.status === "running" || rt.status === "ready" || rt.status === "pending" || rt.status === "waiting_input") {
          rt.status = "cancelled"; rt.activeStageId = null; rt.endedAt = nowIso;
        }
      }
      emitTerminalCleanup(next, commands);
      return finish();
    }
    case "FLOW_BUDGET_PAUSE": {
      if (next.status !== "running") return unchanged();
      suspendRunningNodes(next, commands, event.reason, event.nodeId);
      const targetPauseId = event.nodeId && next.nodes[event.nodeId] ? event.nodeId
        : next.nodeOrder.find(id => next.nodes[id]!.status === "ready" && getNodeSpec(next, id)?.kind !== "human");
      if (targetPauseId) {
        const pRt = next.nodes[targetPauseId]!;
        if (event.handoff) {
          pRt.lastHandoff = event.handoff;
          pRt.lastHandoffId = event.handoff.id;
          next.lastHandoffId = event.handoff.id;
        }
        if (event.handoffWorkspaceFingerprint) pRt.handoffWorkspaceFingerprint = event.handoffWorkspaceFingerprint;
        pRt.escalationTarget = "user";
        pRt.status = "waiting_input";
        pRt.questionsForUser = [event.reason];
      }
      next.pendingBudgetPause = { kind: event.kind ?? "flow_cost", nodeId: targetPauseId };
      next.status = "waiting_input";
      next.reason = event.reason;
      commands.push({ type: "APPEND_BOARD", entry: { kind: "system", speaker: "flow", target: "user", text: `⏸ ${event.reason}` } });
      commands.push({ type: "WAKE_COORDINATOR", kind: "needs_input", summary: event.reason, ...(targetPauseId ? { nodeId: targetPauseId } : {}) });
      return finish();
    }
    case "FLOW_HOLD_PENDING_INPUT": {
      if (isStaleNodeEvent(next, event.nodeId, event.stageId)) return unchanged();
      const rt = next.nodes[event.nodeId]!;
      rt.lastHandoff = event.handoff;
      rt.lastHandoffId = event.handoff.id;
      rt.handoffWorkspaceFingerprint = event.handoffWorkspaceFingerprint ?? null;
      if (event.critiquedHandoffId) {
        rt.critiquedHandoffId = event.critiquedHandoffId;
        rt.critiquedWorkspaceFingerprint = event.critiquedWorkspaceFingerprint ?? null;
      } else {
        rt.critiquedHandoffId = null;
        rt.critiquedWorkspaceFingerprint = null;
      }
      if (event.pendingRepairFeedback) rt.lastRepairFeedback = event.pendingRepairFeedback;
      suspendRunningNodes(next, commands, "Paused while flow awaits user input adjudication.", event.nodeId);
      next.lastHandoffId = event.handoff.id;
      next.status = "interrupted";
      next.pendingInputHeld = true;
      next.reason = event.reason;
      next.endedAt = nowIso;
      return finish();
    }
    case "NODE_WORKTREE_READY": {
      const rt = next.nodes[event.nodeId];
      if (!rt || next.status !== "running" || (event.stageId && rt.activeStageId !== event.stageId)) return unchanged();
      const groupKey = event.worktreeGroup ?? getNodeSpec(next, event.nodeId)?.worktreeGroup;
      const waiters = groupKey && next.preparingWorktreeGroups?.[groupKey]
        ? [...next.preparingWorktreeGroups[groupKey]!]
        : [event.nodeId];
      if (groupKey && next.preparingWorktreeGroups) {
        const nextGroups = { ...next.preparingWorktreeGroups };
        delete nextGroups[groupKey];
        next.preparingWorktreeGroups = Object.keys(nextGroups).length > 0 ? nextGroups : undefined;
      }
      for (const wId of waiters) {
        const wRt = next.nodes[wId];
        if (!wRt || wRt.status !== "running") continue;
        wRt.worktreePath = event.worktreePath;
        wRt.status = "ready";
        dispatchSingleNode(next, wId, commands, nowIso);
      }
      return finish();
    }
    case "NODE_DISPATCHED": {
      const rt = next.nodes[event.nodeId];
      if (rt && rt.status === "running") {
        rt.activeStageId = event.stageId;
        if (event.modelLabel) {
          rt.currentModel = event.modelLabel;
          if (!rt.triedModels.includes(event.modelLabel)) rt.triedModels.push(event.modelLabel);
        }
      }
      return finish();
    }
    case "RESOLUTION_REVIEWED":
    case "RESOLUTION_INVALIDATED": {
      const rt = next.nodes[event.nodeId];
      if (!rt?.resolution || isStaleNodeEvent(next, event.nodeId, event.stageId)) return unchanged();
      if (event.type === "RESOLUTION_INVALIDATED") {
        rt.resolution = { ...rt.resolution, publication: undefined };
        awaitResolution(next, commands, event.nodeId, event.reason);
      } else {
        rt.resolution = { ...rt.resolution, publication: { tree: event.tree, createdAt: nowIso, handoff: event.handoff } };
        commands.push({ type: "PUBLISH_RESOLUTION", nodeId: event.nodeId, stageId: event.stageId });
      }
      return finish();
    }
    case "NODE_SUCCEEDED": {
      if (isStaleNodeEvent(next, event.nodeId, event.stageId)) return unchanged();
      const rt = next.nodes[event.nodeId]!;
      delete rt.proxyAnswerCount;
      consumeTemporaryGrants(next, nowIso, event.nodeId);
      if (rt.resolution) rt.resolution = { ...rt.resolution, publication: undefined };
      rt.status = "succeeded"; rt.activeStageId = null; rt.endedAt = nowIso; rt.lastHandoff = event.handoff; rt.lastHandoffId = event.handoff.id;
      rt.lastError = null; rt.lastRepairFeedback = null; rt.questionsForUser = []; rt.escalatedModel = null;
      rt.critiquedHandoffId = null; rt.critiquedWorkspaceFingerprint = null; rt.handoffWorkspaceFingerprint = null;
      rt.critiquePendingQuestions = [];
      rt.sessionResidency = event.sessionWarm ? "warm" : "disposed";
      if (event.commitRef) rt.commitRef = event.commitRef;
      if (event.commitSha) {
        rt.commitSha = event.commitSha;
        if (next.pendingLanding && !rt.resolution && rt.effectiveWorkspace === "inherit") {
          next.pendingLanding = { ...next.pendingLanding, candidateCommitSha: event.commitSha };
        }
      }
      next.lastHandoffId = event.handoff.id;
      commands.push({ type: "APPEND_BOARD", entry: { nodeId: event.nodeId, kind: "handoff", speaker: event.handoff.fromRole, target: event.handoff.toTarget, text: event.handoff.summary } });
      syncWorkPackagesOnState(next, nowIso);
      scheduleReadyNodes(next, commands, nowIso);
      evaluateFlowSettlement(next, commands, nowIso);
      return finish();
    }
    case "NODE_NEEDS_INPUT": {
      if (isStaleNodeEvent(next, event.nodeId, event.stageId)) return unchanged();
      const rt = next.nodes[event.nodeId]!;
      rt.status = "waiting_input"; rt.activeStageId = null;
      if (event.handoff) { rt.lastHandoff = event.handoff; rt.lastHandoffId = event.handoff.id; next.lastHandoffId = event.handoff.id; }
      rt.questionsForUser = [...event.questions];
      if (event.fromBlindCritique) rt.critiquePendingQuestions = [...event.questions];
      rt.sessionResidency = event.sessionWarm ? "warm" : "disposed";
      if (event.authorizationRequest) {
        applyAuthorizationPause(next, event.authorizationRequest, commands, event.questions);
        syncWorkPackagesOnState(next, nowIso);
        return finish();
      }
      rt.escalationTarget = (rt.proxyAnswerCount ?? 0) >= 1 ? "user" : event.escalationTarget ?? event.handoff?.escalationTarget ?? "user";
      const escLabel = rt.escalationTarget === "coordinator" ? "待主控确认" : "待确认";
      commands.push({ type: "APPEND_BOARD", entry: { nodeId: event.nodeId, kind: "handoff", speaker: event.handoff?.fromRole ?? event.nodeId, target: rt.escalationTarget, text: `${escLabel}: ${event.questions.join(" | ") || event.handoff?.summary || ""}` } });
      syncWorkPackagesOnState(next, nowIso);
      evaluateFlowSettlement(next, commands, nowIso);
      return finish();
    }
    case "NODE_REJECTED": {
      if (isStaleNodeEvent(next, event.nodeId, event.stageId)) return unchanged();
      consumeTemporaryGrants(next, nowIso, event.nodeId);
      if (event.syncedGoal) next.spec = { ...next.spec, goal: event.syncedGoal };
      const rt = next.nodes[event.nodeId]!;
      rt.lastHandoff = event.handoff;
      rt.lastHandoffId = event.handoff.id;
      rt.sessionResidency = event.preserveWarmSession ? "warm" : "disposed";
      next.lastHandoffId = event.handoff.id;
      handleRejection(next, event.nodeId, event.feedback, event.targetNodeId, commands, nowIso, opts);
      return finish();
    }
    case "NODE_BLOCKED": {
      if (isStaleNodeEvent(next, event.nodeId, event.stageId)) return unchanged();
      consumeTemporaryGrants(next, nowIso, event.nodeId);
      if (event.syncedGoal) next.spec = { ...next.spec, goal: event.syncedGoal };
      const rt = next.nodes[event.nodeId]!;
      rt.status = "blocked"; rt.activeStageId = null; rt.endedAt = nowIso; rt.lastError = event.reason;
      if (event.handoff) { rt.lastHandoff = event.handoff; rt.lastHandoffId = event.handoff.id; next.lastHandoffId = event.handoff.id; }
      syncWorkPackagesOnState(next, nowIso);
      scheduleReadyNodes(next, commands, nowIso);
      evaluateFlowSettlement(next, commands, nowIso);
      return finish();
    }
    case "NODE_VIOLATION": {
      if (isStaleNodeEvent(next, event.nodeId, event.stageId)) return unchanged();
      consumeTemporaryGrants(next, nowIso);
      const rt = next.nodes[event.nodeId]!;
      rt.status = "violation"; rt.activeStageId = null; rt.endedAt = nowIso; rt.lastError = event.reason;
      for (const id of next.nodeOrder) if (next.nodes[id]!.status === "running") commands.push({ type: "ABORT_NODE", nodeId: id, reason: event.reason });
      next.status = "violation"; next.endedAt = nowIso; next.reason = event.reason;
      emitTerminalCleanup(next, commands);
      return finish();
    }
    case "NODE_ABORTED_BY_SUPERVISOR": {
      if (isStaleNodeEvent(next, event.nodeId, event.stageId)) return unchanged();
      consumeTemporaryGrants(next, nowIso, event.nodeId);
      const rt = next.nodes[event.nodeId]!;
      rt.status = "failed"; rt.activeStageId = null; rt.endedAt = nowIso; rt.lastError = `[supervisor] ${event.reason}`;
      const runningSiblings = next.nodeOrder.filter((id) => id !== event.nodeId && next.nodes[id]!.status === "running");
      if (runningSiblings.length === 0) {
        next.status = "aborted_by_supervisor"; next.endedAt = nowIso; next.reason = event.reason;
        emitTerminalCleanup(next, commands);
      } else {
        syncWorkPackagesOnState(next, nowIso);
        evaluateFlowSettlement(next, commands, nowIso);
      }
      return finish();
    }
    case "NODE_HOST_ERROR": {
      if (isStaleNodeEvent(next, event.nodeId, event.stageId)) return unchanged();
      handleResilienceRecovery(next, event.nodeId, event.error, event.retryable, event.currentModel, commands, nowIso, Boolean(event.noProgress));
      return finish();
    }
    case "NODE_STALLED": {
      if (isStaleNodeEvent(next, event.nodeId, event.stageId)) return unchanged();
      handleResilienceRecovery(next, event.nodeId, `Stream stalled for ${event.idleSec}s`, true, event.currentModel, commands, nowIso, Boolean(event.noProgress));
      return finish();
    }
    case "GATE_COMPLETED": {
      if (isStaleNodeEvent(next, event.nodeId, event.stageId)) return unchanged();
      const rt = next.nodes[event.nodeId]!;
      rt.lastGateEvidence = event.evidence;
      if (event.handoff) { rt.lastHandoff = event.handoff; rt.lastHandoffId = event.handoff.id; next.lastHandoffId = event.handoff.id; }
      const { command, exitCode, metrics } = event.evidence;
      const summary = `${event.passed ? "PASS" : "FAIL"} (${command}, exit=${exitCode})`;
      commands.push({
        type: "APPEND_BOARD",
        entry: {
          nodeId: event.nodeId, kind: "gate_result", speaker: event.nodeId, target: "all",
          text: metrics ? `${summary} metrics=${JSON.stringify(metrics)}` : summary,
          metadata: {
            ...(metrics ? { metrics } : {}),
            ...(event.handoff ? { receipt: gateReceipt(event.handoff, event.evidence, event.passed) } : {}),
          },
        },
      });
      if (event.passed) {
        rt.status = "succeeded"; rt.activeStageId = null; rt.endedAt = nowIso; rt.lastError = null;
        syncWorkPackagesOnState(next, nowIso); scheduleReadyNodes(next, commands, nowIso); evaluateFlowSettlement(next, commands, nowIso);
      } else {
        handleRejection(next, event.nodeId, event.feedback ?? `Gate "${event.evidence.command}" failed (exit ${event.evidence.exitCode}): ${event.evidence.outputSnippet}`, undefined, commands, nowIso, opts);
      }
      return finish();
    }
    case "MERGE_COMPLETED": {
      const spec = getNodeSpec(next, event.nodeId);
      if (!spec || isStaleNodeEvent(next, event.nodeId, event.stageId)) return { state: next, commands };
      const rt = next.nodes[event.nodeId]!;
      if (event.handoff) { rt.lastHandoff = event.handoff; rt.lastHandoffId = event.handoff.id; next.lastHandoffId = event.handoff.id; }
      commands.push({ type: "APPEND_BOARD", entry: { nodeId: event.nodeId, kind: "merge_result", speaker: event.nodeId, target: "all", text: event.summary } });
      if (event.ok) {
        rt.status = "succeeded"; rt.activeStageId = null; rt.endedAt = nowIso; rt.commitRef = event.mergedRef ?? null; rt.commitSha = event.mergedCommitSha ?? null;
        next.pendingLanding = event.pendingLanding;
        if (!event.pendingLanding) {
          next.mergedRef = event.mergedRef ?? null;
          next.mergedCommitSha = event.mergedCommitSha ?? null;
        }
        syncWorkPackagesOnState(next, nowIso);
        scheduleReadyNodes(next, commands, nowIso); evaluateFlowSettlement(next, commands, nowIso);
      } else {
        if (event.mergedRef) { rt.commitRef = event.mergedRef; next.mergedRef = event.mergedRef; }
        if (event.mergedCommitSha) { rt.commitSha = event.mergedCommitSha; next.mergedCommitSha = event.mergedCommitSha; }
        const conflictList = (event.conflicts ?? []).join(", ");
        const msg = `Merge conflicts in ${event.nodeId}: ${conflictList || event.summary}`;
        if ((spec.merge?.conflictPolicy ?? "spawn_resolver") === "fail") {
          rt.status = "blocked"; rt.activeStageId = null; rt.endedAt = nowIso; rt.lastError = msg; evaluateFlowSettlement(next, commands, nowIso);
        } else {
          if (!spawnResolver(next, spec, event, commands, nowIso)) {
            rt.pendingConflict = event.checkout;
            const limit = next.repairRound >= next.maxRepairRounds ? " (repair limit reached)" : "";
            awaitResolution(next, commands, event.nodeId, msg + limit + (event.checkout ? ` in ${event.checkout.worktreePath}` : ""));
          }
        }
      }
      return finish();
    }
    case "MANDATE_REVISED": {
      if (isFlowTerminal(next.status)) return { state: next, commands };
      handleMandateRevised(next, event, commands, nowIso);
      return finish();
    }
    case "GRAPH_PATCH": {
      if (isFlowTerminal(next.status)) return { state: next, commands };
      const { patch, validated } = event;
      for (const skipId of patch.skipNodeIds ?? []) {
        const rt = next.nodes[skipId];
        if (rt && (rt.status === "pending" || rt.status === "ready")) { rt.status = "skipped"; rt.endedAt = nowIso; }
      }
      let addedCount = 0;
      if (validated?.normalizedSpec) {
        next.spec = {
          ...validated.normalizedSpec,
          nodes: validated.normalizedSpec.nodes.map((n) => ({ ...n, dependsOn: [...n.dependsOn] })),
          policies: { ...validated.normalizedSpec.policies },
        };
        for (const norm of next.spec.nodes) {
          if (next.nodes[norm.id]) continue;
          next.nodeOrder.push(norm.id);
          next.nodes[norm.id] = makeNodeRuntime(norm, validated.waveByNode[norm.id] ?? 0, validated.effectiveWorkspaceByNode[norm.id] ?? norm.workspace ?? "inherit");
          addedCount += 1;
        }
      } else {
        for (const rw of patch.rewireDeps ?? []) { const spec = getNodeSpec(next, rw.nodeId); if (spec) spec.dependsOn = [...rw.dependsOn]; }
        for (const add of patch.addNodes ?? []) {
          next.spec.nodes.push({ ...add, dependsOn: [...add.dependsOn] });
          next.nodeOrder.push(add.id);
          next.nodes[add.id] = makeNodeRuntime(add, 0, add.workspace ?? "inherit");
          addedCount += 1;
        }
      }
      if (validated) {
        next.waves = validated.waves.map((w) => [...w]);
        for (const [id, w] of Object.entries(validated.waveByNode)) if (next.nodes[id]) next.nodes[id]!.waveIndex = w;
      }
      for (const id of next.nodeOrder) {
        const rt = next.nodes[id]!, spec = getNodeSpec(next, id);
        if (rt.status === "ready" && spec && !areNodeDependenciesSatisfied(next, spec)) rt.status = "pending";
      }
      commands.push({ type: "APPEND_BOARD", entry: { kind: "system", speaker: "coordinator", target: "all", text: `动态更新任务图 (+${addedCount} 节点, 跳过 ${patch.skipNodeIds?.length ?? 0} 节点)` } });
      scheduleReadyNodes(next, commands, nowIso);
      evaluateFlowSettlement(next, commands, nowIso);
      return finish();
    }
  }
}
