import type {
  FlowCommand,
  FlowEvent,
  FlowGraphSpec,
  FlowMachineState,
  FlowNodeRuntime,
  GraphValidationResult,
} from "../core/graph-types.ts";
import { evaluateHumanReply } from "./human-policy.ts";
import {
  areNodeDependenciesSatisfied, areWaitingNodesSingleGroup, buildFlowGraphSnapshot, cloneState, computeHumanOptionsSig, dispatchSingleNode,
  emitTerminalCleanup, evaluateFlowSettlement, formatWaitingNodesReason, getNodeSpec, getUnmetResumeDependencies,
  handleMandateRevised, handleRejection, handleResilienceRecovery, makeNodeRuntime, normalizeWaitingQuestionKeyText,
  scheduleReadyNodes, type MachineTransitionOptions,
} from "./machine-helpers.ts";
import { syncWorkPackagesOnState } from "./work-packages.ts";
import type { HandoffEnvelope, RoleSpec } from "../core/types.ts";

export { areWaitingNodesSingleGroup, buildFlowGraphSnapshot, computeHumanOptionsSig, normalizeWaitingQuestionKeyText, type MachineTransitionOptions };

const SETTLED_FLOW_STATUSES = new Set([
  "completed", "blocked", "stagnated", "rejected_max_rounds",
  "violation", "aborted_by_supervisor", "failed", "cancelled",
]);

const RESUMABLE_FLOW_STATUSES = new Set([
  "waiting_input", "interrupted", "failed", "cancelled",
]);

/** True when the current execution loop has reached a settled outcome (note: failed/cancelled remain explicitly resumable via FLOW_RESUME). */
export const isFlowTerminal = (status: FlowMachineState["status"]): boolean => SETTLED_FLOW_STATUSES.has(status);
export const isFlowResumable = (status: FlowMachineState["status"]): boolean => RESUMABLE_FLOW_STATUSES.has(status);

function isStaleNodeEvent(state: FlowMachineState, nodeId: string, eventStageId?: string): boolean {
  const rt = state.nodes[nodeId];
  if (!rt || isFlowTerminal(state.status) || state.status !== "running") return true;
  if (rt.status !== "running") return true;
  if (eventStageId && rt.activeStageId && rt.activeStageId !== eventStageId) return true;
  return false;
}

function addObservedUsage(state: FlowMachineState, usage?: import("../core/types.ts").UsageSummary | null): void {
  if (!usage) return;
  const cur = state.totalUsage ?? { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  state.totalUsage = {
    inputTokens: cur.inputTokens + usage.inputTokens,
    outputTokens: cur.outputTokens + usage.outputTokens,
    costUsd: cur.costUsd + usage.costUsd,
  };
}

function addKeyedObservedUsage(
  state: FlowMachineState,
  key: string | undefined,
  usage?: import("../core/types.ts").UsageSummary | null,
): void {
  if (!usage) return;
  if (key) {
    const seen = state.countedUsageKeys ?? [];
    if (seen.includes(key)) return;
    state.countedUsageKeys = [...seen, key];
  }
  addObservedUsage(state, usage);
}

function addEnvelopeUsage(state: FlowMachineState, handoff?: HandoffEnvelope | null): void {
  if (!handoff?.observedUsage) return;
  addKeyedObservedUsage(state, `env:${handoff.id}`, handoff.observedUsage);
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
  const effectiveSpec = input.validation.normalizedSpec ?? input.spec;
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
  const commands: FlowCommand[] = [];
  const finish = () => { commands.push({ type: "PERSIST_STATE" }); return { state: next, commands }; };

  switch (event.type) {
    case "FLOW_START": {
      if (next.status !== "draft") return { state: next, commands };
      next.status = "running"; next.startedAt = nowIso; next.segmentStartedAt = nowIso;
      commands.push({ type: "APPEND_BOARD", entry: { kind: "brief", speaker: "coordinator", target: "all", text: next.spec.goal } });
      scheduleReadyNodes(next, commands, nowIso);
      evaluateFlowSettlement(next, commands, nowIso);
      return finish();
    }
    case "FLOW_RESUME": {
      if (!isFlowResumable(next.status)) {
        return { state: next, commands };
      }
      const waitingNodes = next.nodeOrder.filter((id) => next.nodes[id]!.status === "waiting_input");
      const trimmedReply = event.replyText?.trim();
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
          (tRt.status === "ready" || tRt.status === "running" || tRt.status === "failed" || tRt.status === "cancelled") &&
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
              return st === "ready" || st === "running" || st === "failed" || st === "cancelled";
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
      next.segmentStartedAt = nowIso;
      next.budgetBaselineCostUsd = next.totalUsage?.costUsd ?? 0;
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
          rt.status = "pending";
          rt.activeStageId = null;
          rt.lastError = null;
          rt.endedAt = null;
          rt.questionsForUser = [];
          rt.escalationTarget = undefined;
          rt.pendingCritiqueBudgetPause = false;
          if (trimmedReply) {
            if (rt.critiquePendingQuestions?.length) {
              rt.critiqueClarifications = [
                ...(rt.critiqueClarifications ?? []),
                { questions: [...rt.critiquePendingQuestions], answer: trimmedReply },
              ];
              rt.critiquePendingQuestions = [];
            }
            rt.lastReply = trimmedReply;
            rt.pendingReplyText = trimmedReply;
            replyByNode.set(id, trimmedReply);
            commands.push({ type: "APPEND_BOARD", entry: { nodeId: id, kind: "user_steer", speaker: "user", target: id, text: trimmedReply } });
          }
        }
      }
      syncWorkPackagesOnState(next, nowIso);
      scheduleReadyNodes(next, commands, nowIso, replyByNode);
      evaluateFlowSettlement(next, commands, nowIso, Boolean(event.targetNodeId));
      return finish();
    }
    case "FLOW_CANCEL": {
      const prevCost = next.totalUsage?.costUsd ?? 0;
      const prevKeys = next.countedUsageKeys?.length ?? 0;
      addEnvelopeUsage(next, event.handoff);
      addEnvelopeUsage(next, event.extraHandoff);
      addKeyedObservedUsage(next, event.additionalUsageKey, event.additionalUsage);
      if (isFlowTerminal(next.status)) {
        const usageUpdated = (next.totalUsage?.costUsd ?? 0) !== prevCost || (next.countedUsageKeys?.length ?? 0) !== prevKeys;
        return usageUpdated ? finish() : { state: next, commands };
      }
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
      if (next.status !== "running") return { state: next, commands };
      addEnvelopeUsage(next, event.handoff);
      addEnvelopeUsage(next, event.extraHandoff);
      addKeyedObservedUsage(next, event.additionalUsageKey, event.additionalUsage);
      let targetPauseId: string | undefined = event.nodeId && next.nodes[event.nodeId] ? event.nodeId : undefined;
      for (const id of next.nodeOrder) {
        const rt = next.nodes[id]!;
        if (rt.status === "running") {
          if (id !== targetPauseId) commands.push({ type: "ABORT_NODE", nodeId: id, reason: event.reason });
          rt.status = "ready";
          rt.activeStageId = null;
        }
        if (!targetPauseId && (rt.status === "ready" || rt.status === "pending")) targetPauseId = id;
      }
      if (targetPauseId) {
        const pRt = next.nodes[targetPauseId]!;
        if (event.handoff) {
          pRt.lastHandoff = event.handoff;
          pRt.lastHandoffId = event.handoff.id;
          next.lastHandoffId = event.handoff.id;
        }
        if (event.handoffWorkspaceFingerprint) pRt.handoffWorkspaceFingerprint = event.handoffWorkspaceFingerprint;
        if (event.pendingCritiqueBudgetPause) pRt.pendingCritiqueBudgetPause = true;
        pRt.status = "waiting_input";
        pRt.questionsForUser = [event.reason];
      }
      next.status = "waiting_input";
      next.reason = event.reason;
      commands.push({ type: "APPEND_BOARD", entry: { kind: "system", speaker: "flow", target: "user", text: `⏸ ${event.reason}` } });
      commands.push({ type: "WAKE_COORDINATOR", kind: "needs_input", summary: event.reason, ...(targetPauseId ? { nodeId: targetPauseId } : {}) });
      return finish();
    }
    case "FLOW_HOLD_PENDING_INPUT": {
      if (isStaleNodeEvent(next, event.nodeId, event.stageId)) return { state: next, commands };
      addEnvelopeUsage(next, event.handoff);
      addEnvelopeUsage(next, event.extraHandoff);
      addKeyedObservedUsage(next, event.additionalUsageKey, event.additionalUsage);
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
      rt.status = "ready";
      rt.activeStageId = null;
      for (const id of next.nodeOrder) {
        if (id === event.nodeId) continue;
        const sibling = next.nodes[id]!;
        if (sibling.status === "running") {
          commands.push({ type: "ABORT_NODE", nodeId: id, reason: "Paused while flow awaits user input adjudication." });
          sibling.status = "ready";
          sibling.activeStageId = null;
        }
      }
      next.lastHandoffId = event.handoff.id;
      next.status = "interrupted";
      next.pendingInputHeld = true;
      next.reason = event.reason;
      next.endedAt = nowIso;
      return finish();
    }
    case "NODE_WORKTREE_READY": {
      const rt = next.nodes[event.nodeId];
      if (!rt || next.status !== "running") return { state: next, commands };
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
    case "NODE_SUCCEEDED": {
      if (isStaleNodeEvent(next, event.nodeId, event.stageId)) return { state: next, commands };
      addEnvelopeUsage(next, event.handoff);
      addEnvelopeUsage(next, event.extraHandoff);
      addKeyedObservedUsage(next, event.additionalUsageKey, event.additionalUsage);
      const rt = next.nodes[event.nodeId]!;
      rt.status = "succeeded"; rt.activeStageId = null; rt.endedAt = nowIso; rt.lastHandoff = event.handoff; rt.lastHandoffId = event.handoff.id;
      rt.lastError = null; rt.lastRepairFeedback = null; rt.questionsForUser = []; rt.escalatedModel = null;
      rt.critiquedHandoffId = null; rt.critiquedWorkspaceFingerprint = null; rt.handoffWorkspaceFingerprint = null;
      rt.pendingCritiqueBudgetPause = false; rt.critiquePendingQuestions = [];
      rt.sessionResidency = event.sessionWarm ? "warm" : "disposed";
      if (event.commitRef) rt.commitRef = event.commitRef;
      if (event.commitSha) {
        rt.commitSha = event.commitSha;
        if (next.mergedCommitSha || event.commitRef === next.mergedRef) {
          next.mergedCommitSha = event.commitSha;
          if (event.commitRef) next.mergedRef = event.commitRef;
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
      if (isStaleNodeEvent(next, event.nodeId, event.stageId)) return { state: next, commands };
      addEnvelopeUsage(next, event.handoff);
      addEnvelopeUsage(next, event.extraHandoff);
      addKeyedObservedUsage(next, event.additionalUsageKey, event.additionalUsage);
      const rt = next.nodes[event.nodeId]!;
      rt.status = "waiting_input"; rt.activeStageId = null; rt.lastHandoff = event.handoff; rt.lastHandoffId = event.handoff.id;
      rt.questionsForUser = [...event.questions];
      if (event.fromBlindCritique) rt.critiquePendingQuestions = [...event.questions];
      rt.escalationTarget = event.escalationTarget ?? event.handoff.escalationTarget ?? "user";
      rt.sessionResidency = event.sessionWarm ? "warm" : "disposed";
      next.lastHandoffId = event.handoff.id;
      const escLabel = rt.escalationTarget === "coordinator" ? "待主控确认" : "待确认";
      commands.push({ type: "APPEND_BOARD", entry: { nodeId: event.nodeId, kind: "handoff", speaker: event.handoff.fromRole, target: rt.escalationTarget, text: `${escLabel}: ${event.questions.join(" | ") || event.handoff.summary}` } });
      syncWorkPackagesOnState(next, nowIso);
      evaluateFlowSettlement(next, commands, nowIso);
      return finish();
    }
    case "NODE_REJECTED": {
      if (isStaleNodeEvent(next, event.nodeId, event.stageId)) return { state: next, commands };
      addEnvelopeUsage(next, event.handoff);
      addEnvelopeUsage(next, event.extraHandoff);
      addKeyedObservedUsage(next, event.additionalUsageKey, event.additionalUsage);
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
      if (isStaleNodeEvent(next, event.nodeId, event.stageId)) return { state: next, commands };
      addEnvelopeUsage(next, event.handoff);
      addEnvelopeUsage(next, event.extraHandoff);
      addKeyedObservedUsage(next, event.additionalUsageKey, event.additionalUsage);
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
      if (isStaleNodeEvent(next, event.nodeId, event.stageId)) return { state: next, commands };
      addObservedUsage(next, event.observedUsage);
      const rt = next.nodes[event.nodeId]!;
      rt.status = "violation"; rt.activeStageId = null; rt.endedAt = nowIso; rt.lastError = event.reason;
      for (const id of next.nodeOrder) if (next.nodes[id]!.status === "running") commands.push({ type: "ABORT_NODE", nodeId: id, reason: event.reason });
      next.status = "violation"; next.endedAt = nowIso; next.reason = event.reason;
      emitTerminalCleanup(next, commands);
      return finish();
    }
    case "NODE_ABORTED_BY_SUPERVISOR": {
      if (isStaleNodeEvent(next, event.nodeId, event.stageId)) return { state: next, commands };
      addObservedUsage(next, event.observedUsage);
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
      if (isStaleNodeEvent(next, event.nodeId, event.stageId)) return { state: next, commands };
      addObservedUsage(next, event.observedUsage);
      handleResilienceRecovery(next, event.nodeId, event.error, event.retryable, event.currentModel, commands, nowIso, Boolean(event.noProgress));
      return finish();
    }
    case "NODE_STALLED": {
      if (isStaleNodeEvent(next, event.nodeId, event.stageId)) return { state: next, commands };
      addObservedUsage(next, event.observedUsage);
      handleResilienceRecovery(next, event.nodeId, `Stream stalled for ${event.idleSec}s`, true, event.currentModel, commands, nowIso, Boolean(event.noProgress));
      return finish();
    }
    case "GATE_COMPLETED": {
      if (isStaleNodeEvent(next, event.nodeId, event.stageId)) return { state: next, commands };
      const rt = next.nodes[event.nodeId]!;
      rt.lastGateEvidence = event.evidence;
      if (event.handoff) { rt.lastHandoff = event.handoff; rt.lastHandoffId = event.handoff.id; next.lastHandoffId = event.handoff.id; }
      commands.push({ type: "APPEND_BOARD", entry: { nodeId: event.nodeId, kind: "gate_result", speaker: event.nodeId, target: "all", text: `${event.passed ? "PASS" : "FAIL"} (${event.evidence.command}, exit=${event.evidence.exitCode})` } });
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
        next.mergedRef = event.mergedRef ?? null; next.mergedCommitSha = event.mergedCommitSha ?? null;
        scheduleReadyNodes(next, commands, nowIso); evaluateFlowSettlement(next, commands, nowIso);
      } else {
        if (event.mergedRef) { rt.commitRef = event.mergedRef; next.mergedRef = event.mergedRef; }
        if (event.mergedCommitSha) { rt.commitSha = event.mergedCommitSha; next.mergedCommitSha = event.mergedCommitSha; }
        const conflictList = (event.conflicts ?? []).join(", ");
        const msg = `Merge conflicts in ${event.nodeId}: ${conflictList || event.summary}`;
        if ((spec.merge?.conflictPolicy ?? "spawn_resolver") === "fail") {
          rt.status = "blocked"; rt.activeStageId = null; rt.endedAt = nowIso; rt.lastError = msg; evaluateFlowSettlement(next, commands, nowIso);
        } else {
          rt.status = "waiting_input"; rt.activeStageId = null; rt.lastError = msg;
          rt.questionsForUser = [`合并冲突文件 (${conflictList || "见摘要"})，请确认保留策略或手动解决后继续。`];
          for (const id of next.nodeOrder) {
            if (id === event.nodeId) continue;
            const sibling = next.nodes[id]!;
            if (sibling.status === "running") {
              commands.push({ type: "ABORT_NODE", nodeId: id, reason: "Paused while flow resolves merge conflict." });
              sibling.status = "ready";
              sibling.activeStageId = null;
              if (sibling.sessionResidency === "none") sibling.sessionResidency = "disposed";
            }
          }
          next.status = "waiting_input"; next.reason = msg;
          commands.push({ type: "WAKE_COORDINATOR", kind: "conflict", summary: msg, nodeId: event.nodeId });
        }
      }
      return finish();
    }
    case "MANDATE_REVISED": {
      if (isFlowTerminal(next.status)) return { state: next, commands };
      addEnvelopeUsage(next, event.handoff);
      addEnvelopeUsage(next, event.extraHandoff);
      addKeyedObservedUsage(next, event.additionalUsageKey, event.additionalUsage);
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
