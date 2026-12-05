import { randomUUID } from "node:crypto";
import {
  isWorkPackageNodeSpec, type FlowCommand, type FlowEvent, type FlowGraphPatch, type FlowGraphSpec, type FlowMachineState, type GraphValidationResult, type MandateReuseAttestation,
} from "../core/graph-types.ts";
import { isRoleReadOnly } from "../core/policy.ts";
import { resolveNodeEffectiveRole } from "../core/scope.ts";
import type { EnhanceStore } from "../core/store.ts";
import type { FlowRunResult, FlowStepResult, FlowUserSteer, HandoffEnvelope, Mandate, RoleSpec } from "../core/types.ts";
import {
  appendBoardEntrySafe, applyMandateMachineChecksToRole, buildStaleMandateNodeEvent, collectStaleMandateRootNodeIds,
  finalizeMandateOrBlockState, formatPendingHoldReason, renderBoardContextForNode, resolveGraphContractTargetNodeId,
  resolveLiveNodeBrief, waitForPendingInputAdjudication,
} from "./board.ts";
import {
  applyLatePendingInputHold, applyLivePatchOnState, computeConcurrentPeerWritableGlobs, computeDownstreamObligations,
  finalizeSandboxLanding, prepareHeldFlowResume, reconcileStoreHandoffUsage, resolveUpstreamHandoff, resolveUpstreamHandoffs,
  runDeterministicGate, settleReadyRoleHandoff, snapshotReferencedRoles, verifyFinalFlowDeliveryBeforeLanding,
  type LivePatchHandler, type LivePatchResult, type WorktreeManagerLike,
} from "./executor-gate.ts";
import { buildWorkPackageFreshnessNotice, createWorkPackageCoordinator, findWorkPackageForNode, resolveFlowDeliveryEnvelope, resolveFlowDeliveryNodeId } from "./work-packages.ts";
import { recordFlowEventToDecisionTrail, recordFlowSettledToDecisionTrail } from "./decision-trail.ts";
import { createInitialFlowState, isFlowTerminal, transitionFlow } from "./machine.ts";
import { inferNearestWritableAncestor } from "./machine-helpers.ts";
import { executeRoleStep, type RoleSessionPoolLike, type RoleSessionRunner, type RoleSupervisorConfig } from "./orchestrator.ts";
import type { FlowObserver } from "./state.ts";
import { migrateLegacySubStateMachine } from "./workflow.ts";

export type { LivePatchHandler, LivePatchResult, WorktreeManagerLike };

export interface ExecuteFlowGraphInput {
  cwd: string; store: EnhanceStore; flowId: string; mandate: Mandate;
  spec: FlowGraphSpec; validation: GraphValidationResult;
  roles: ReadonlyMap<string, RoleSpec>; runner: RoleSessionRunner;
  initialState?: FlowMachineState | null; resumeReplyText?: string; resumeTargetNodeId?: string;
  initialHandoff?: HandoffEnvelope | null; userSteers?: readonly FlowUserSteer[];
  observer?: FlowObserver; supervisor?: RoleSupervisorConfig; signal?: AbortSignal;
  sessionPool?: RoleSessionPoolLike; worktreeManager?: WorktreeManagerLike;
  onStateChange?: (state: FlowMachineState, opts?: { strictPersist?: boolean }) => number | void;
  getReuseAttestations?: () => readonly MandateReuseAttestation[] | undefined;
  registerLivePatchHandler?: (handler: LivePatchHandler | null) => void;
  propagateRunnerException?: boolean; enabledPacks?: readonly string[];
}

const nowIso = (): string => new Date().toISOString();

export async function executeFlowGraph(
  input: ExecuteFlowGraphInput,
): Promise<FlowRunResult & { finalState: FlowMachineState }> {
  const effectiveSpec = input.validation.normalizedSpec ?? input.spec;
  let state: FlowMachineState = input.initialState
    ? migrateLegacySubStateMachine({ ...input.initialState }, input.roles)
    : createInitialFlowState({
        flowId: input.flowId, mandateId: input.mandate.id, cwd: input.cwd,
        spec: effectiveSpec, validation: input.validation, initialHandoffId: input.initialHandoff?.id ?? null,
        roleSnapshots: snapshotReferencedRoles(effectiveSpec, input.roles),
        initialMandateRev: input.mandate.rev, initialGoal: input.mandate.goal, nowIso: nowIso(),
      });
  if (!state.roleSnapshots) state.roleSnapshots = snapshotReferencedRoles(state.spec, input.roles);
  if (state.initialMandateRev === undefined) {
    if (input.initialState && !input.store.isClosed()) {
      const revs = input.store.listMandateRevisions(input.mandate.id);
      const byFlow = revs.find((r) => r.changedFields.includes("flowId"))?.rev;
      const byGoal = revs.find((r) => r.goal === (state.initialGoal ?? state.spec.goal))?.rev;
      state.initialMandateRev = byFlow ?? byGoal ?? revs[0]?.rev ?? input.initialHandoff?.mandateRev ?? input.mandate.rev;
    } else {
      state.initialMandateRev = input.mandate.rev;
    }
  }
  if (state.initialGoal === undefined) state.initialGoal = input.initialState ? state.spec.goal : input.mandate.goal;
  const roleOf = (roleId: string): RoleSpec | undefined => state.roleSnapshots?.[roleId] ?? input.roles.get(roleId);
  const isRo = (roleId: string): boolean => isRoleReadOnly(roleOf(roleId));
  const initialMandateRev = state.initialMandateRev, initialGoal = state.initialGoal;
  let lastSyncedGoal = state.spec.goal;
  const resolveLiveMandate = (): Mandate => {
    const latest = !input.store.isClosed() ? input.store.getMandate(input.mandate.id) : null;
    const eff = latest && latest.rev >= input.mandate.rev ? latest : input.mandate;
    if (eff.goal !== lastSyncedGoal) {
      lastSyncedGoal = eff.goal;
      input.observer?.onMandateSynced?.(eff.goal);
    }
    return eff;
  };
  const syncLiveReuseAttestations = (): void => {
    const fromBoard = !input.store.isClosed() ? input.store.listFlowBoardEvents(input.flowId).filter((e) => e.speaker === "reuse_attestation").flatMap((e) => { try { return JSON.parse(e.text) as MandateReuseAttestation[]; } catch { return []; } }) : [];
    const live = [...fromBoard, ...(input.getReuseAttestations?.() ?? [])];
    if (!live.length) return;
    state.reuseAttestations = [...(state.reuseAttestations ?? []).filter((a) => !live.some((n) => n.nodeId === a.nodeId && n.toRev === a.toRev)), ...live];
  };
  if (input.signal?.aborted || input.observer?.isCancelled?.()) {
    state = { ...state, status: "cancelled", reason: "Cancelled by user.", endedAt: nowIso() };
    return { status: "cancelled", cwd: input.cwd, steps: [], finalEnvelope: input.initialHandoff ?? null, reason: "Cancelled by user.", finalState: state };
  }

  const canUseFlowSandbox = Boolean(
    input.worktreeManager?.hasGitHead?.(input.cwd)
    && input.worktreeManager.prepareFlowSandbox
    && input.worktreeManager.landFlowSandbox
    && state.spec.policies.workspaceStrategy === "auto_worktree"
    && input.validation.hasWritableNodes
    && !input.validation.usesWorktree
    && !state.spec.nodes.some((n) => n.kind === "merge"),
  );
  const flowSandbox = canUseFlowSandbox
    ? await input.worktreeManager!.prepareFlowSandbox!({ cwd: input.cwd, flowId: input.flowId })
    : null;
  const defaultExecCwd = flowSandbox?.sandboxCwd ?? input.cwd;

  const queue: FlowEvent[] = [];
  const inFlight = new Map<string, Promise<void>>();
  const nodeAborts = new Map<string, AbortController>();
  const steps: FlowStepResult[] = [];
  let wakeResolve: (() => void) | null = null;
  let uncaughtRunnerError: unknown;

  const pushEvent = (ev: FlowEvent): void => {
    queue.push(ev);
    if (wakeResolve) { const r = wakeResolve; wakeResolve = null; r(); }
  };

  const onExternalAbort = () => pushEvent({ type: "FLOW_CANCEL", reason: "Cancelled by user." });
  input.signal?.addEventListener("abort", onExternalAbort, { once: true });

  const launchAsync = (nodeId: string, fn: (nodeSignal: AbortSignal, isInternalAbort: () => boolean) => Promise<void>, stageId?: string): void => {
    const ac = new AbortController();
    nodeAborts.set(nodeId, ac);
    const effSignal = input.signal ? AbortSignal.any([input.signal, ac.signal]) : ac.signal;
    const isInternalAbort = () => ac.signal.aborted && !input.signal?.aborted && !input.observer?.isCancelled?.();
    const p: Promise<void> = fn(effSignal, isInternalAbort).catch((err) => {
      if (isInternalAbort()) return;
      if (input.propagateRunnerException) { uncaughtRunnerError = err; pushEvent({ type: "FLOW_CANCEL", reason: "Runner exception" }); return; }
      const msg = err instanceof Error ? err.message : String(err);
      pushEvent({ type: "NODE_HOST_ERROR", nodeId, ...(stageId ? { stageId } : {}), error: msg, retryable: false });
    }).finally(() => {
      if (inFlight.get(nodeId) === p) inFlight.delete(nodeId);
      if (nodeAborts.get(nodeId) === ac) nodeAborts.delete(nodeId);
      if (wakeResolve) { const r = wakeResolve; wakeResolve = null; r(); }
    });
    inFlight.set(nodeId, p);
  };

  const settleNodeHandoff = (opts: {
    cwd: string; nodeSpec: FlowMachineState["spec"]["nodes"][number]; stageId: string; attempt: number;
    repairRound: number; authorRole: RoleSpec; mandate: Mandate; envelope: HandoffEnvelope; sessionWarm?: boolean;
    worktreePath?: string; previewUpdated?: { commitRef: string; commitSha: string } | null;
    skipBlindCritiqueIfAlreadyPassed?: boolean; nodeSignal: AbortSignal; isInternalAbort: () => boolean;
  }) => settleReadyRoleHandoff({
    ...opts, projectCwd: input.cwd, store: input.store, flowId: input.flowId, mandateId: input.mandate.id,
    state, roles: input.roles, roleOf, runner: input.runner, observer: input.observer, supervisor: input.supervisor,
    worktreeManager: input.worktreeManager, enabledPacks: input.enabledPacks,
    isCancelled: () => Boolean(input.signal?.aborted || input.observer?.isCancelled?.()),
    syncLiveReuseAttestations, onMandateSynced: (g) => input.observer?.onMandateSynced?.(g), pushEvent,
  });

  const executeRoleDispatch = async (cmd: Extract<FlowCommand, { type: "DISPATCH_ROLE_NODE" }>, nodeSignal: AbortSignal, isInternalAbort: () => boolean, preemptDepth = 0): Promise<void> => {
    const spec = state.spec.nodes.find((n) => n.id === cmd.nodeId);
    if (!spec || !spec.role) { pushEvent({ type: "NODE_HOST_ERROR", nodeId: cmd.nodeId, stageId: cmd.stageId, error: `Missing role spec for node "${cmd.nodeId}".`, retryable: false }); return; }
    const baseRole = roleOf(spec.role);
    if (!baseRole) {
      pushEvent({ type: "NODE_HOST_ERROR", nodeId: cmd.nodeId, stageId: cmd.stageId, error: `Role "${spec.role}" could not be resolved from frozen snapshots.`, retryable: false });
      return;
    }
    const effCwd = cmd.worktreePath ?? defaultExecCwd;
    const isWpNode = isWorkPackageNodeSpec(spec);
    const baseInitialHo = wpCoord.getInitialHandoff(spec.id, spec.parentGroupId) ?? input.initialHandoff ?? null;
    const upstreamHandoff = resolveUpstreamHandoff(state, spec, baseInitialHo);
    const upstreamHandoffs = resolveUpstreamHandoffs(state, spec, baseInitialHo);
    const concurrentPeerWritableGlobs = !cmd.worktreePath ? computeConcurrentPeerWritableGlobs(state, spec, roleOf) : [];
    const downstreamObligations = computeDownstreamObligations(state, spec.id);
    const narrowed = resolveNodeEffectiveRole(baseRole, spec);
    if (!narrowed.ok) { pushEvent({ type: "NODE_VIOLATION", nodeId: cmd.nodeId, stageId: cmd.stageId, violations: spec.writableScope ?? [], reason: narrowed.reason }); return; }
    const currentMandate = resolveLiveMandate();
    const contractTargetId = resolveGraphContractTargetNodeId(state.spec.nodes, roleOf);
    const writableSinks = state.spec.nodes.filter((n) => !isWorkPackageNodeSpec(n) && n.kind === "role" && n.role && !isRo(n.role) && !state.spec.nodes.some((d) => !isWorkPackageNodeSpec(d) && d.dependsOn.includes(n.id) && state.nodes[d.id]?.status !== "skipped"));
    const isFinalContractStage = isWpNode ? false : (writableSinks.length > 1 ? spec.id === contractTargetId : (spec.id === contractTargetId || !state.spec.nodes.some((n) => !isWorkPackageNodeSpec(n) && n.dependsOn.includes(spec.id))));
    const checkedRole = applyMandateMachineChecksToRole(narrowed.role, currentMandate, { isContractTarget: !isWpNode && spec.id === contractTargetId, initialMandateRev });
    const effRole = spec.isWorkflowPhase ? { ...checkedRole, id: `${baseRole.id}__${spec.id.split("__").slice(1).join("__") || spec.id}` } : checkedRole;
    const boardContext = renderBoardContextForNode({ store: input.store, flowId: input.flowId, nodeSpec: spec, allNodes: state.spec.nodes });
    const nodeBrief = resolveLiveNodeBrief(spec.brief, currentMandate, initialMandateRev, initialGoal);
    const nodeAcceptance = spec.brief && typeof spec.brief === "object" && (isWpNode || currentMandate.rev <= initialMandateRev) ? spec.brief.acceptance : undefined;
    const wpPkg = isWpNode ? findWorkPackageForNode(state, spec.id, spec.parentGroupId) : undefined;
    const workPackageScope = isWpNode ? { brief: nodeBrief ?? wpPkg?.brief ?? spec.id, ...(nodeAcceptance?.length ? { acceptance: nodeAcceptance } : wpPkg?.acceptance?.length ? { acceptance: wpPkg.acceptance } : {}) } : undefined;
    const freshnessNotice = isWpNode ? buildWorkPackageFreshnessNotice(effCwd, state, spec.id, spec.parentGroupId) : null;
    const effRepairFeedback = [freshnessNotice, cmd.repairFeedback].filter(Boolean).join("\n") || undefined;
    const toTarget = state.spec.nodes.find((n) => n.dependsOn.includes(spec.id))?.id ?? "user";
    const effRepairTarget = spec.repairTargetNodeId ?? inferNearestWritableAncestor(state, spec.id, isRo) ?? "user";
    const keepWarm = Boolean(state.spec.policies.enableSessionReuse && spec.sessionMode !== "fresh");
    const sessionSlotId = cmd.sessionGroup ?? spec.sessionGroup ?? cmd.nodeId;
    const reuseSharedWarm = Boolean(cmd.reuseSession || (spec.sessionGroup && keepWarm && input.sessionPool?.hasWarm(input.flowId, sessionSlotId)));

    const runStepInCwd = async (stepCwd: string) => executeRoleStep({
      cwd: stepCwd, projectCwd: input.cwd, store: input.store, role: effRole, mandate: currentMandate, upstreamHandoff, upstreamHandoffs,
      userSteers: input.userSteers, toTarget, repairTargetRoleId: effRepairTarget, flowId: input.flowId, nodeId: cmd.nodeId, sessionSlotId,
      isFinalContractStage, availableRoles: [...input.roles.values()], ...(input.enabledPacks ? { enabledPacks: input.enabledPacks } : {}),
      delegateWorkPackage: wpCoord.delegate, delegateSubagentBatch: wpCoord.delegateBatch,
      ...(concurrentPeerWritableGlobs.length ? { concurrentPeerWritableGlobs } : {}), ...(downstreamObligations.length ? { downstreamObligations } : {}),
      runner: input.runner, stageId: cmd.stageId, round: cmd.repairRound, observer: input.observer, supervisor: input.supervisor,
      signal: nodeSignal, reuseSession: reuseSharedWarm, keepSessionWarm: keepWarm,
      ...(cmd.modelOverride ? { modelOverride: cmd.modelOverride } : {}), ...(effRepairFeedback ? { repairFeedback: effRepairFeedback } : {}),
      ...(cmd.replyText ? { replyText: cmd.replyText } : {}), ...(nodeBrief ? { nodeBrief } : {}),
      ...(nodeAcceptance?.length ? { nodeAcceptance } : {}), ...(workPackageScope ? { workPackageScope } : {}), ...(boardContext ? { boardContext } : {}),
      ...(spec.stallTimeoutSec ? { stallTimeoutMs: spec.stallTimeoutSec * 1000 } : {}), ...(input.sessionPool ? { sessionPool: input.sessionPool } : {}),
    });

    let previewUpdated: { commitRef: string; commitSha: string } | null = null;
    const pinnedPreviewTarget = cmd.targetCommitSha ?? cmd.targetCommitRef;
    const res = pinnedPreviewTarget && !cmd.worktreePath && input.worktreeManager?.withCommitWorktree
      ? await input.worktreeManager.withCommitWorktree(
          { cwd: input.cwd, flowId: input.flowId, nodeId: cmd.nodeId, commitRef: pinnedPreviewTarget },
          async ({ worktreePath, commitSha }) => {
            const stepRes = await runStepInCwd(worktreePath);
            if (stepRes.ok && stepRes.envelope.verdict === "ready" && !isRoleReadOnly(effRole) && input.worktreeManager?.commitAndUpdatePreviewRef) {
              previewUpdated = await input.worktreeManager.commitAndUpdatePreviewRef({
                cwd: input.cwd, worktreePath, flowId: input.flowId, nodeId: cmd.nodeId,
                targetRef: cmd.targetCommitRef ?? state.mergedRef ?? pinnedPreviewTarget, expectedParentSha: commitSha, summary: stepRes.envelope.summary,
              });
            }
            return stepRes;
          },
        )
      : await runStepInCwd(effCwd);
    if (isInternalAbort()) return;
    if (!res.ok) {
      if (res.status === "revision_preempted" && preemptDepth < 4) {
        syncLiveReuseAttestations();
        const latestM = resolveLiveMandate(), roots = collectStaleMandateRootNodeIds(state, latestM.rev, cmd.nodeId);
        if (roots.some((r) => r !== cmd.nodeId)) {
          pushEvent({ type: "MANDATE_REVISED", mandateRev: latestM.rev, goal: latestM.goal, targetNodeIds: roots, feedback: "Mandate was revised mid-stage; supersede prior draft and execute strictly against the latest revision.", fromNodeId: cmd.nodeId });
          return;
        }
        const nextStageId = `${cmd.stageId}-rev${preemptDepth + 1}`;
        pushEvent({ type: "NODE_DISPATCHED", nodeId: cmd.nodeId, attempt: cmd.attempt, stageId: nextStageId });
        await executeRoleDispatch({
          ...cmd, stageId: nextStageId, reuseSession: false,
          repairFeedback: "Mandate was revised mid-stage; supersede prior draft and execute strictly against the latest revision.",
        }, nodeSignal, isInternalAbort, preemptDepth + 1);
        return;
      }
      if (res.status === "cancelled") {
        if (input.signal?.aborted || input.observer?.isCancelled?.()) pushEvent({ type: "FLOW_CANCEL", reason: res.reason });
        return;
      }
      if (res.status === "violation") {
        pushEvent({
          type: "NODE_VIOLATION", nodeId: cmd.nodeId, stageId: cmd.stageId, violations: res.violations, reason: res.reason,
          ...(res.observedUsage ? { observedUsage: res.observedUsage } : {}),
        });
        return;
      }
      if (res.status === "aborted_by_supervisor") {
        pushEvent({
          type: "NODE_ABORTED_BY_SUPERVISOR", nodeId: cmd.nodeId, stageId: cmd.stageId, reason: res.reason,
          ...(res.observedUsage ? { observedUsage: res.observedUsage } : {}),
        });
        return;
      }
      if (res.status === "stalled") {
        pushEvent({
          type: "NODE_STALLED", nodeId: cmd.nodeId, stageId: cmd.stageId, idleSec: res.idleSec, currentModel: res.modelLabel,
          ...("noProgress" in res && res.noProgress ? { noProgress: true } : {}),
          ...(res.observedUsage ? { observedUsage: res.observedUsage } : {}),
        });
        return;
      }
      pushEvent({
        type: "NODE_HOST_ERROR", nodeId: cmd.nodeId, stageId: cmd.stageId, error: res.reason,
        retryable: res.status === "host_error" ? Boolean(res.retryable) : false,
        ...(res.status === "host_error" && res.modelLabel ? { currentModel: res.modelLabel } : {}),
        ...("noProgress" in res && res.noProgress ? { noProgress: true } : {}),
        ...(res.observedUsage ? { observedUsage: res.observedUsage } : {}),
      });
      return;
    }
    let env = res.envelope;
    if (env.verdict === "rejected" && env.toTarget !== effRepairTarget) {
      const targetRoleName = state.spec.nodes.find((n) => n.id === effRepairTarget)?.role ?? effRepairTarget;
      env = { ...env, toTarget: targetRoleName };
      if (!input.store.isClosed() && input.store.getHandoff(env.id)) input.store.saveHandoff(env);
    }
    steps.push({ stepIndex: state.nodeOrder.indexOf(cmd.nodeId), roleId: effRole.id, round: cmd.repairRound, envelope: env });
    if (env.verdict === "needs_input") {
      pushEvent({
        type: "NODE_NEEDS_INPUT", nodeId: cmd.nodeId, stageId: cmd.stageId, handoff: env,
        questions: env.questionsForUser ?? [env.summary],
        ...(env.escalationTarget ? { escalationTarget: env.escalationTarget } : {}),
        sessionWarm: res.sessionWarm,
      });
      return;
    }
    if (env.verdict === "blocked") { pushEvent({ type: "NODE_BLOCKED", nodeId: cmd.nodeId, stageId: cmd.stageId, handoff: env, reason: env.summary }); return; }
    const hasDownstream = state.spec.nodes.some((n) => n.dependsOn.includes(cmd.nodeId) && state.nodes[n.id]?.status !== "skipped");
    const holdForPending = (openInputs: readonly { text: string }[]): void => {
      pushEvent({
        type: "FLOW_HOLD_PENDING_INPUT",
        nodeId: cmd.nodeId,
        stageId: cmd.stageId,
        handoff: env,
        reason: formatPendingHoldReason(openInputs),
      });
    };
    syncLiveReuseAttestations();
    if (env.verdict === "rejected") {
      const wRej = !hasDownstream ? await waitForPendingInputAdjudication(input.store, input.flowId, input.mandate.id, env.mandateRev, nodeSignal) : { settled: true, openInputs: [] };
      if (isInternalAbort()) return;
      if (input.signal?.aborted || input.observer?.isCancelled?.()) { pushEvent({ type: "FLOW_CANCEL", reason: "Cancelled by user." }); return; }
      const staleRej = buildStaleMandateNodeEvent({
        state, nodeId: cmd.nodeId, stageId: cmd.stageId, readOnly: isRoleReadOnly(effRole),
        store: input.store, mandateId: input.mandate.id, env, onSynced: (g) => input.observer?.onMandateSynced?.(g),
      });
      if (staleRej) { pushEvent(staleRej); return; }
      if (!wRej.settled) { holdForPending(wRej.openInputs); return; }
      pushEvent({
        type: "NODE_REJECTED", nodeId: cmd.nodeId, stageId: cmd.stageId, handoff: env,
        ...(effRepairTarget !== "user" && state.nodes[effRepairTarget] ? { targetNodeId: effRepairTarget } : {}),
        feedback: env.feedbackForUpstream ?? env.summary,
      });
      return;
    }
    await settleNodeHandoff({
      cwd: effCwd, nodeSpec: spec, stageId: cmd.stageId, attempt: cmd.attempt, repairRound: cmd.repairRound,
      authorRole: effRole, mandate: currentMandate, envelope: env, sessionWarm: res.sessionWarm,
      worktreePath: cmd.worktreePath, previewUpdated: previewUpdated as { commitRef: string; commitSha: string } | null,
      nodeSignal, isInternalAbort,
    });
  };

  const runRoleDispatch = (cmd: Extract<FlowCommand, { type: "DISPATCH_ROLE_NODE" }>): void => {
    launchAsync(cmd.nodeId, (nodeSignal, isInternalAbort) => executeRoleDispatch(cmd, nodeSignal, isInternalAbort), cmd.stageId);
  };

  const executeCommands = async (commands: readonly FlowCommand[]): Promise<void> => {
    for (const cmd of commands) {
      switch (cmd.type) {
        case "APPEND_BOARD": {
          const saved = appendBoardEntrySafe(input.store, input.flowId, cmd.entry);
          if (saved?.seq) state.boardSeq = Math.max(state.boardSeq, saved.seq);
          break;
        }
        case "PERSIST_STATE": {
          input.onStateChange?.(state);
          if (!input.onStateChange && input.observer?.onProgress) {
            const remIdx = state.nodeOrder.findIndex((id) => state.nodes[id]?.status !== "succeeded" && state.nodes[id]?.status !== "skipped");
            input.observer.onProgress({ currentIndex: remIdx >= 0 ? remIdx : state.nodeOrder.length, repairRound: state.repairRound, lastHandoffId: state.lastHandoffId, lastRejectionSig: state.lastRejectionSig, nextStageSeq: state.nextStageSeq });
          }
          break;
        }
        case "PREPARE_WORKTREE":
          launchAsync(cmd.nodeId, async (_sig, isInternalAbort) => {
            if (!input.worktreeManager) throw new Error(`Worktree manager unavailable for node "${cmd.nodeId}".`);
            const wt = await input.worktreeManager.prepareNodeWorktree({
              cwd: input.cwd, flowId: input.flowId, nodeId: cmd.worktreeGroup ?? cmd.nodeId,
              ...(cmd.baseCommitSha ? { baseCommitSha: cmd.baseCommitSha } : {}),
            });
            if (isInternalAbort()) return;
            pushEvent({
              type: "NODE_WORKTREE_READY",
              nodeId: cmd.nodeId,
              ...(cmd.worktreeGroup ? { worktreeGroup: cmd.worktreeGroup } : {}),
              worktreePath: wt.worktreePath,
            });
          });
          break;
        case "DISPATCH_ROLE_NODE":
          runRoleDispatch(cmd);
          break;
        case "SWITCH_MODEL_AND_RESUME":
          launchAsync(cmd.nodeId, async (nodeSignal, isInternalAbort) => {
            const spec = state.spec.nodes.find((n) => n.id === cmd.nodeId);
            const slotId = spec?.sessionGroup ?? cmd.nodeId;
            let switched = false;
            if (input.sessionPool?.switchModelInPlace) {
              const sw = await input.sessionPool.switchModelInPlace(input.flowId, slotId, cmd.nextModel);
              switched = sw.switched;
            }
            const rt = state.nodes[cmd.nodeId]!;
            await executeRoleDispatch({
              type: "DISPATCH_ROLE_NODE", nodeId: cmd.nodeId, stageId: cmd.stageId, attempt: cmd.attempt,
              repairRound: rt.repairRound, reuseSession: switched,
              ...(spec?.sessionGroup ? { sessionGroup: spec.sessionGroup } : {}),
              ...(rt.worktreePath ? { worktreePath: rt.worktreePath } : {}),
              modelOverride: cmd.nextModel,
              repairFeedback: `Previous attempt interrupted (${cmd.reason}); switched model to ${cmd.nextModel}. Continue and call enhance_handoff when done.`,
            }, nodeSignal, isInternalAbort);
          }, cmd.stageId);
          break;
        case "RUN_GATE_NODE":
          launchAsync(cmd.nodeId, async (nodeSignal, isInternalAbort) => {
            const evalGate = (gateCwd: string, testedCommitSha?: string) => runDeterministicGate({
              cwd: gateCwd, flowId: input.flowId, mandate: resolveLiveMandate(), store: input.store,
              nodeId: cmd.nodeId, stageId: cmd.stageId, config: cmd.config, testedCommitSha, signal: nodeSignal,
            });
            const pinnedCommit = cmd.targetCommitSha ?? cmd.targetCommitRef;
            let g: Awaited<ReturnType<typeof runDeterministicGate>>;
            if (pinnedCommit) {
              if (!input.worktreeManager?.withCommitWorktree) throw new Error(`Worktree manager unavailable to evaluate candidate ref "${pinnedCommit}" for gate "${cmd.nodeId}".`);
              g = await input.worktreeManager.withCommitWorktree({ cwd: input.cwd, flowId: input.flowId, nodeId: cmd.nodeId, commitRef: pinnedCommit }, ({ worktreePath, commitSha }) => evalGate(worktreePath, commitSha));
            } else { g = await evalGate(cmd.worktreePath ?? defaultExecCwd); }
            if (isInternalAbort()) return;
            steps.push({ stepIndex: state.nodeOrder.indexOf(cmd.nodeId), roleId: cmd.nodeId, round: state.nodes[cmd.nodeId]!.repairRound, envelope: g.handoff });
            pushEvent({
              type: "GATE_COMPLETED", nodeId: cmd.nodeId, stageId: cmd.stageId,
              passed: g.passed, evidence: g.evidence, handoff: g.handoff, ...(g.feedback ? { feedback: g.feedback } : {}),
            });
          }, cmd.stageId);
          break;
        case "RUN_MERGE_NODE":
          launchAsync(cmd.nodeId, async (_nodeSignal, isInternalAbort) => {
            if (!input.worktreeManager) throw new Error(`Worktree manager unavailable for merge node "${cmd.nodeId}".`);
            const m = await input.worktreeManager.mergeWorktrees({ cwd: input.cwd, flowId: input.flowId, nodeId: cmd.nodeId, sourceRefs: cmd.sourceRefs, landingMode: cmd.config.landingMode ?? "apply", ...(cmd.baseCommitSha ? { baseCommitSha: cmd.baseCommitSha } : {}) });
            if (isInternalAbort()) return;
            const handoff: HandoffEnvelope = {
              id: `ho-merge-${randomUUID()}`, mandateId: input.mandate.id, mandateRev: input.mandate.rev,
              parentHandoffId: null, fromRole: cmd.nodeId, toTarget: "user", verdict: m.ok ? "ready" : "needs_input",
              summary: m.summary, artifacts: [], verifiedFacts: [], openRisks: m.conflicts ?? [],
              ...(m.conflicts?.length ? { questionsForUser: [`Resolve merge conflicts in: ${m.conflicts.join(", ")}`] } : {}),
              feedbackForUpstream: null, observedUsage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, createdAt: nowIso(),
            };
            if (!input.store.isClosed()) input.store.saveHandoff(handoff);
            pushEvent({
              type: "MERGE_COMPLETED", nodeId: cmd.nodeId, stageId: cmd.stageId, ok: m.ok,
              mergedRef: m.mergedRef, mergedCommitSha: m.mergedCommitSha, summary: m.summary, conflicts: m.conflicts, handoff,
            });
          }, cmd.stageId);
          break;
        case "ABORT_NODE":
          nodeAborts.get(cmd.nodeId)?.abort();
          break;
        case "DISPOSE_SESSION":
          await input.sessionPool?.disposeNode(input.flowId, cmd.nodeId);
          break;
        case "CLEANUP_WORKTREES":
          await input.worktreeManager?.cleanupFlowWorktrees(input.cwd, cmd.flowId);
          break;
        case "WAKE_COORDINATOR":
          break;
      }
    }
  };

  const pendingPatches: Array<{
    patch: FlowGraphPatch; patchRoles?: ReadonlyMap<string, RoleSpec>; parkedNodeIds?: ReadonlySet<string>;
    onValidatedDraft?: (draft: FlowMachineState, addedNodeIds: string[], nextSpec: FlowGraphSpec) => void;
    resolve: (result: LivePatchResult) => void;
  }> = [];
  let loopEnded = false;
  let wallClockTimer: ReturnType<typeof setTimeout> | null = null;
  const maxWallClockSec = state.spec.policies.maxWallClockSec;
  if (maxWallClockSec && maxWallClockSec > 0) {
    wallClockTimer = setTimeout(() => {
      if (!loopEnded && state.status === "running") {
        pushEvent({
          type: "FLOW_BUDGET_PAUSE",
          reason: `Flow reached wall-clock limit (${maxWallClockSec}s). Reply to resume for another window or cancel.`,
        });
      }
    }, maxWallClockSec * 1000);
    wallClockTimer.unref?.();
  }
  const wpCoord = createWorkPackageCoordinator({
    flowId: input.flowId, store: input.store, getState: () => state, isLoopEnded: () => loopEnded,
    isGitRepo: () => Boolean(input.worktreeManager?.isGitRepo(input.cwd)),
    hasFlowSandbox: () => Boolean(flowSandbox),
    abortNode: (nodeId) => { nodeAborts.get(nodeId)?.abort(); },
    enqueuePatch: (req) => new Promise<LivePatchResult>((resolve) => { pendingPatches.push({ ...req, resolve }); if (wakeResolve) { const r = wakeResolve; wakeResolve = null; r(); } }),
  });

  const processPendingPatches = async (): Promise<void> => {
    while (pendingPatches.length > 0) {
      const req = pendingPatches.shift()!;
      const applied = applyLivePatchOnState({
        state, flowId: input.flowId, cwd: input.cwd, patch: req.patch, baseRoles: input.roles, patchRoles: req.patchRoles,
        isGitRepo: input.worktreeManager ? input.worktreeManager.isGitRepo(input.cwd) : false, isRoleReadOnly: isRo, nowIso: nowIso(),
        ...(req.parkedNodeIds ? { parkedNodeIds: req.parkedNodeIds } : {}), ...(req.onValidatedDraft ? { onValidatedDraft: req.onValidatedDraft } : {}),
      });
      if (applied.nextState && applied.commands) {
        let stateVersion: number | undefined;
        if (input.onStateChange) {
          try { const ver = input.onStateChange(applied.nextState, { strictPersist: true }); if (typeof ver === "number") stateVersion = ver; }
          catch (err) { req.resolve({ patched: false, retryable: true, error: `Failed to persist patched Flow checkpoint: ${err instanceof Error ? err.message : String(err)}` }); continue; }
        }
        state = applied.nextState;
        const remaining = applied.commands.filter((c) => c.type !== "PERSIST_STATE");
        await executeCommands(remaining);
        if (remaining.length > 0) { try { input.onStateChange?.(state); } catch {} }
        req.resolve({ ...applied.result, ...(stateVersion !== undefined ? { stateVersion } : {}) });
        wpCoord.settle();
        continue;
      }
      req.resolve(applied.result);
    }
  };

  try {
    input.registerLivePatchHandler?.((patch, patchRoles) => {
      if (loopEnded || isFlowTerminal(state.status)) return Promise.resolve({ patched: false, error: `Flow "${input.flowId}" is no longer active and could not be patched.` });
      return new Promise<LivePatchResult>((resolve) => { pendingPatches.push({ patch, patchRoles, resolve }); if (wakeResolve) { const r = wakeResolve; wakeResolve = null; r(); } });
    });
    const heldResume = prepareHeldFlowResume({
      state, store: input.store, flowId: input.flowId, liveMandate: resolveLiveMandate(),
      defaultExecCwd, ...(input.resumeReplyText ? { resumeReplyText: input.resumeReplyText } : {}), nowIso: nowIso(),
    });
    const resumeHeldSameRevId = heldResume.resumeHeldNodeId ?? null;
    if (heldResume.stayHeldReason) {
      state = { ...state, status: "interrupted", pendingInputHeld: true, reason: heldResume.stayHeldReason, endedAt: nowIso() };
      input.onStateChange?.(state);
    } else if (heldResume.stayWaitingReason) {
      state = { ...state, status: "waiting_input", reason: heldResume.stayWaitingReason, endedAt: null };
      input.onStateChange?.(state);
    } else if (heldResume.cancelReason) {
      pushEvent({ type: "FLOW_CANCEL", reason: heldResume.cancelReason });
    } else if (resumeHeldSameRevId) {
      const heldRt = state.nodes[resumeHeldSameRevId]!, heldSpec = state.spec.nodes.find((n) => n.id === resumeHeldSameRevId)!;
      const heldBaseRole = heldSpec.role ? roleOf(heldSpec.role) : undefined, heldEnv = heldRt.lastHandoff!;
      const heldStageId = `s${++state.nextStageSeq}-${resumeHeldSameRevId}`;
      state.status = "running"; state.endedAt = null; heldRt.status = "running"; heldRt.activeStageId = heldStageId;
      input.onStateChange?.(state);
      if (heldBaseRole) {
        const narrowedHeld = resolveNodeEffectiveRole(heldBaseRole, heldSpec);
        launchAsync(resumeHeldSameRevId, (nodeSignal, isInternalAbort) => settleNodeHandoff({
          cwd: heldRt.worktreePath ?? defaultExecCwd, nodeSpec: heldSpec, stageId: heldStageId,
          attempt: Math.max(1, heldRt.attempt), repairRound: heldRt.repairRound,
          authorRole: narrowedHeld.ok ? narrowedHeld.role : heldBaseRole, mandate: resolveLiveMandate(),
          envelope: heldEnv, sessionWarm: heldRt.sessionResidency === "warm",
          worktreePath: heldRt.worktreePath ?? undefined, skipBlindCritiqueIfAlreadyPassed: true, nodeSignal, isInternalAbort,
        }), heldStageId);
      } else { pushEvent({ type: "NODE_SUCCEEDED", nodeId: resumeHeldSameRevId, stageId: heldStageId, handoff: heldEnv }); }
    } else {
      pushEvent(state.status === "draft" ? { type: "FLOW_START" } : { type: "FLOW_RESUME", ...(input.resumeReplyText ? { replyText: input.resumeReplyText } : {}), ...(input.resumeTargetNodeId ? { targetNodeId: input.resumeTargetNodeId } : {}) });
    }

    while (true) {
      while (queue.length > 0 || pendingPatches.length > 0) {
        while (queue.length > 0) {
          const ev = queue.shift()!, out = transitionFlow(state, ev, nowIso(), { isRoleReadOnly: isRo });
          state = out.state;
          recordFlowEventToDecisionTrail(input.cwd, input.flowId, ev, state, out.commands);
          const maxCost = state.spec.policies.maxCostUsd;
          const segmentSpend = (state.totalUsage?.costUsd ?? 0) - (state.budgetBaselineCostUsd ?? 0);
          if (maxCost && maxCost > 0 && state.status === "running" && ev.type !== "FLOW_BUDGET_PAUSE" && segmentSpend >= maxCost) {
            const safeCmds = out.commands.filter((c) => c.type === "APPEND_BOARD" || c.type === "PERSIST_STATE" || c.type === "DISPOSE_SESSION" || c.type === "CLEANUP_WORKTREES");
            await executeCommands(safeCmds);
            const pauseOut = transitionFlow(state, {
              type: "FLOW_BUDGET_PAUSE",
              reason: `Flow reached cost budget ($${(state.totalUsage?.costUsd ?? 0).toFixed(4)} / segment limit $${maxCost.toFixed(4)}). Reply to approve continuing or cancel.`,
            }, nowIso(), { isRoleReadOnly: isRo });
            state = pauseOut.state;
            await executeCommands(pauseOut.commands);
            wpCoord.settle();
            continue;
          }
          await executeCommands(out.commands);
          wpCoord.settle();
        }
        if (pendingPatches.length > 0) await processPendingPatches();
      }
      if (isFlowTerminal(state.status) || state.status === "waiting_input" || state.status === "interrupted" || inFlight.size === 0) break;
      await new Promise<void>((resolve) => { wakeResolve = resolve; });
    }
  } finally {
    loopEnded = true;
    if (wallClockTimer !== null) { clearTimeout(wallClockTimer); wallClockTimer = null; }
    wpCoord.settle(true);
    input.registerLivePatchHandler?.(null);
    while (pendingPatches.length > 0) pendingPatches.shift()!.resolve({ patched: false, error: `Flow "${input.flowId}" ended (${state.status}) before patch could be applied.` });
    input.signal?.removeEventListener("abort", onExternalAbort);
    for (const ac of nodeAborts.values()) ac.abort();
    if (inFlight.size > 0) await Promise.allSettled([...inFlight.values()]);
    if (isFlowTerminal(state.status) || state.pendingInputHeld) await input.sessionPool?.disposeFlow(input.flowId);
  }
  if (uncaughtRunnerError !== undefined) throw uncaughtRunnerError;

  if (reconcileStoreHandoffUsage(state, input.store, input.mandate.id)) input.onStateChange?.(state);
  const finalEnvelope = resolveFlowDeliveryEnvelope(state, input.store, input.initialHandoff);
  const previewCommit = state.status === "completed" && state.mergedRef?.includes("/preview") ? (state.mergedCommitSha ?? state.mergedRef) : null;
  const finalized = previewCommit && input.worktreeManager?.withCommitWorktree
    ? await input.worktreeManager.withCommitWorktree({ cwd: input.cwd, flowId: input.flowId, nodeId: "final-check", commitRef: previewCommit }, async ({ worktreePath }) => finalizeMandateOrBlockState(state, input.store, input.mandate.id, finalEnvelope, worktreePath))
    : finalizeMandateOrBlockState(state, input.store, input.mandate.id, finalEnvelope, defaultExecCwd);
  if (finalized !== state) { state = finalized; input.onStateChange?.(state); }
  const lateHeld = applyLatePendingInputHold({
    state, store: input.store, flowId: input.flowId, defaultExecCwd, finalEnvelope,
    deliveryNodeId: state.deliveryNodeId ?? resolveFlowDeliveryNodeId(state), nowIso: nowIso(),
  });
  if (lateHeld) { state = lateHeld; input.onStateChange?.(state); }
  const preLandCheck = verifyFinalFlowDeliveryBeforeLanding({ state, cwd: input.cwd, targetCwd: defaultExecCwd, flowSandbox, worktreeManager: input.worktreeManager, nowIso: nowIso() });
  if (preLandCheck.state !== state) { state = preLandCheck.state; input.onStateChange?.(state); }
  if (flowSandbox && input.worktreeManager) {
    state = await finalizeSandboxLanding({
      cwd: input.cwd, flowId: input.flowId, sandboxCwd: flowSandbox.sandboxCwd,
      summary: finalEnvelope?.summary ?? state.spec.goal, state, preserveSandbox: preLandCheck.blockedByDrift,
      worktreeManager: input.worktreeManager, onStateChange: input.onStateChange,
    });
  }
  const resultStatus: FlowRunResult["status"] =
    state.status === "completed" || state.status === "waiting_input" || state.status === "interrupted" || state.status === "rejected_max_rounds" ||
    state.status === "stagnated" || state.status === "blocked" || state.status === "violation" || state.status === "aborted_by_supervisor" || state.status === "cancelled"
      ? state.status : "failed";
  recordFlowSettledToDecisionTrail(input.cwd, input.flowId, resultStatus, state, finalEnvelope);
  return { status: resultStatus, cwd: input.cwd, steps, finalEnvelope, ...(state.mergedRef ? { mergedRef: state.mergedRef } : {}), ...(state.mergedCommitSha ? { mergedCommitSha: state.mergedCommitSha } : {}), ...(state.reason ? { reason: state.reason } : {}), finalState: state };
}
