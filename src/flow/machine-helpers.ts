import { consumeTemporaryGrants } from "./auth-grants.ts";
import { inferHumanNodeMode, resolveHumanOptionAction } from "./human-policy.ts";
import { retainsRecoveryInputs } from "../core/flow-recovery.ts";
import { localConcurrency } from "./swarm-batch.ts";
import { selectedSources } from "./swarm-selection.ts";
import { invalidateNodeDeliveries, retainedGroupBase } from "./delivery-invalidation.ts";
import { isWorkPackageNodeSpec, type FlowCommand, type FlowGraphNodeView, type FlowGraphSnapshot, type FlowMachineState, type FlowNodeRuntime, type FlowNodeSpec, type NodeStatus } from "../core/graph-types.ts";
import { computeAncestorMap, computeDescendantMap } from "./graph.ts";
import { hasUnsettledParkedWorkPackages, isNodeParked, resolveFlowDeliveryNodeId, syncWorkPackagesOnState } from "./work-packages.ts";

export interface MachineTransitionOptions { isRoleReadOnly?: (roleId: string) => boolean }
const HARD_FAILURE_NODE_STATUSES = new Set<NodeStatus>(["failed", "violation", "blocked", "cancelled"]);

export function makeNodeRuntime(node: FlowNodeSpec, waveIndex: number, effectiveWorkspace: "inherit" | "worktree"): FlowNodeRuntime {
  return {
    nodeId: node.id, status: "pending", waveIndex, effectiveWorkspace, sessionResidency: "none", attempt: 0, repairRound: 0,
    activeStageId: null, worktreePath: null, commitRef: null, currentModel: null, triedModels: [], lastHandoffId: null,
    lastHandoff: null, lastGateEvidence: null, lastError: null, lastRepairFeedback: null, questionsForUser: [], startedAt: null, endedAt: null,
  };
}

export function cloneState(state: FlowMachineState): FlowMachineState {
  const nodes: Record<string, FlowNodeRuntime> = {};
  for (const [id, rt] of Object.entries(state.nodes)) {
    nodes[id] = {
      ...rt, triedModels: [...rt.triedModels], questionsForUser: [...rt.questionsForUser],
      ...(rt.parkedWorkPackageIds ? { parkedWorkPackageIds: [...rt.parkedWorkPackageIds] } : {}),
    };
  }
  const workPackages = state.workPackages
    ? Object.fromEntries(Object.entries(state.workPackages).map(([k, p]) => [k, { ...p, nodeIds: [...p.nodeIds], terminalNodeIds: [...p.terminalNodeIds], ...(p.acceptance ? { acceptance: [...p.acceptance] } : {}) }]))
    : undefined;
  const preparingWorktreeGroups = state.preparingWorktreeGroups
    ? Object.fromEntries(Object.entries(state.preparingWorktreeGroups).map(([k, ids]) => [k, [...ids]]))
    : undefined;
  return {
    ...state,
    spec: { ...state.spec, nodes: state.spec.nodes.map((n) => ({ ...n, dependsOn: [...n.dependsOn] })), policies: { ...state.spec.policies } },
    nodes, nodeOrder: [...state.nodeOrder], waves: state.waves.map((w) => [...w]),
    ...(state.recentRejectionSigs ? { recentRejectionSigs: [...state.recentRejectionSigs] } : {}),
    ...(state.totalUsage ? { totalUsage: { ...state.totalUsage } } : {}),
    ...(preparingWorktreeGroups ? { preparingWorktreeGroups } : {}),
    ...(workPackages ? { workPackages } : {}),
    ...(state.roleSnapshots ? { roleSnapshots: { ...state.roleSnapshots } } : {}),
    ...(state.pendingAuthorization ? { pendingAuthorization: { ...state.pendingAuthorization, ...(state.pendingAuthorization.targetPaths ? { targetPaths: [...state.pendingAuthorization.targetPaths] } : {}), options: [...state.pendingAuthorization.options] } } : {}),
    ...(state.temporaryGrants ? { temporaryGrants: state.temporaryGrants.map((g) => ({ ...g, ...(g.paths ? { paths: [...g.paths] } : {}) })) } : {}),
    ...(state.reuseAttestations ? { reuseAttestations: state.reuseAttestations.map((a) => ({ ...a, artifactShas: { ...a.artifactShas } })) } : {}),
  };
}

export function finishTransition(before: FlowMachineState, state: FlowMachineState, commands: FlowCommand[]) {
  for (const rt of Object.values(state.nodes)) {
    const old = before.nodes[rt.nodeId];
    if (rt.questionIssuedAt && (rt.status !== "waiting_input" || rt.activeStageId !== old?.activeStageId || rt.lastHandoffId !== old?.lastHandoffId)) {
      delete rt.questionIssuedAt;
    }
  }
  commands.push({ type: "PERSIST_STATE" });
  return { state, commands };
}

export function getUnmetResumeDependencies(state: FlowMachineState, nodeId: string): Array<{ nodeId: string; status: NodeStatus }> {
  const spec = getNodeSpec(state, nodeId);
  if (!spec || spec.dependsOn.length === 0) return [];
  const deps = spec.dependsOn.map((d) => ({ nodeId: d, status: (state.nodes[d]?.status ?? "failed") as NodeStatus }));
  if ((spec.join ?? "all") === "any") return deps.some((d) => d.status === "succeeded") ? [] : deps;
  return deps.filter((d) => d.status !== "succeeded" && d.status !== "skipped");
}

export const getNodeSpec = (state: FlowMachineState, nodeId: string): FlowNodeSpec | undefined => state.spec.nodes.find((n) => n.id === nodeId);

export function computeHumanOptionsSig(spec?: FlowNodeSpec): string {
  if (spec?.kind !== "human" || !spec.human) return "free";
  const config = spec.human;
  return JSON.stringify({
    mode: inferHumanNodeMode(config), free: config.allowFreeText !== false,
    options: (config.options ?? []).map(option => [option.trim(), resolveHumanOptionAction(config, option)]),
  });
}

export function normalizeWaitingQuestionKeyText(raw: string): string {
  // Only the terminal form of a question mark is presentation. Preserve identifiers, units and internal punctuation.
  return raw.trim().replace(/？$/, "?");
}

export function areWaitingNodesSingleGroup(state: FlowMachineState, waitingIds: readonly string[]): boolean {
  if (waitingIds.length <= 1) return true;
  let sharedKey: string | null = null;
  for (const id of waitingIds) {
    const rt = state.nodes[id], spec = getNodeSpec(state, id), sig = computeHumanOptionsSig(spec);
    const qs = rt?.questionsForUser?.length ? rt.questionsForUser : [rt?.questionPrompt ?? "需要用户确认"];
    for (const q of qs) {
      const k = `${normalizeWaitingQuestionKeyText(q)}::${sig}`;
      if (sharedKey === null) sharedKey = k; else if (sharedKey !== k) return false;
    }
  }
  return sharedKey !== null;
}

export function buildFlowGraphSnapshot(state: FlowMachineState): FlowGraphSnapshot {
  const specById = new Map(state.spec.nodes.map((n) => [n.id, n]));
  const nodes: FlowGraphNodeView[] = state.nodeOrder.map((id) => {
    const spec = specById.get(id)!, rt = state.nodes[id]!;
    const authOpts = state.pendingAuthorization?.nodeId === id && state.pendingAuthorization.options.length > 0 ? [...state.pendingAuthorization.options] : undefined;
    const humanOptions = spec.kind === "human" && spec.human?.options?.length ? [...spec.human.options] : authOpts;
    const humanOptionsSig = spec.kind === "human" ? computeHumanOptionsSig(spec) : undefined;
    return {
      nodeId: id, title: spec.title ?? spec.role ?? id, kind: spec.kind, ...(spec.role ? { role: spec.role } : {}),
      waveIndex: rt.waveIndex, dependsOn: [...spec.dependsOn], status: rt.status, workspace: rt.effectiveWorkspace, worktreePath: rt.worktreePath,
      ...(spec.writableScope ? { writableScope: [...spec.writableScope] } : {}), sessionResidency: rt.sessionResidency, attempt: rt.attempt,
      repairRound: rt.repairRound, currentModel: rt.currentModel, triedModels: [...rt.triedModels], activeStageId: rt.activeStageId,
      ...(spec.parentGroupId ? { parentGroupId: spec.parentGroupId } : {}),
      ...(spec.spawnedByNodeId ? { spawnedByNodeId: spec.spawnedByNodeId } : {}),
      ...(rt.questionsForUser.length > 0 ? { questionsForUser: [...rt.questionsForUser] } : {}),
      ...(rt.escalationTarget ? { escalationTarget: rt.escalationTarget } : {}),
      ...(humanOptions ? { humanOptions } : {}), ...(humanOptionsSig ? { humanOptionsSig } : {}),
      ...(rt.lastHandoff?.summary ? { summary: rt.lastHandoff.summary } : rt.lastReply ? { summary: rt.lastReply } : rt.lastError ? { summary: rt.lastError } : {}),
    };
  });
  return {
    preset: state.spec.preset ?? "custom", waves: state.waves.map((w) => [...w]), nodes, mergedRef: state.mergedRef,
    ...(state.mergedCommitSha ? { mergedCommitSha: state.mergedCommitSha } : {}),
    ...(state.status === "completed" && state.netChangedFiles ? { netChangedFiles: state.netChangedFiles } : {}),
  };
}

export function inferNearestWritableAncestor(state: FlowMachineState, fromNodeId: string, isRoleReadOnly?: (roleId: string) => boolean): string | null {
  const ancestors = computeAncestorMap(state.spec.nodes).get(fromNodeId);
  if (!ancestors || ancestors.size === 0) return null;
  const specById = new Map(state.spec.nodes.map((n) => [n.id, n]));
  const candidates = [...ancestors].map((id) => ({ id, spec: specById.get(id), wave: state.nodes[id]?.waveIndex ?? 0 }))
    .filter((c) => c.spec?.kind === "role" && c.spec.role && !(isRoleReadOnly?.(c.spec.role) ?? false))
    .sort((a, b) => (state.spec.preset === "linear" ? a.wave - b.wave : b.wave - a.wave));
  return candidates[0]?.id ?? null;
}

function isStandaloneReadOnlyAuditSink(
  state: FlowMachineState,
  fromNodeId: string,
  descMap: ReadonlyMap<string, Set<string>>,
  isRoleReadOnly?: (roleId: string) => boolean,
): boolean {
  if (!isRoleReadOnly) return false;
  const fromSpec = getNodeSpec(state, fromNodeId);
  if (!fromSpec || isWorkPackageNodeSpec(fromSpec)) return false;
  if (Object.values(state.workPackages ?? {}).some((p) => p.nodeIds.includes(fromNodeId))) return false;
  if ((descMap.get(fromNodeId)?.size ?? 0) > 0) return false;
  const primaryNodes = state.spec.nodes.filter((n) => !isWorkPackageNodeSpec(n));
  const allReadOnly = primaryNodes.every((n) => (n.kind === "role" && n.role ? isRoleReadOnly(n.role) : n.kind === "human"));
  if (!allReadOnly) return false;
  const sinks = primaryNodes.filter((n) => !primaryNodes.some((other) => other.dependsOn.includes(n.id)));
  return sinks.length === 1 && sinks[0]!.id === fromNodeId;
}

export function emitTerminalCleanup(next: FlowMachineState, commands: FlowCommand[], kind: "settled" | "conflict" = "settled"): void {
  const disposedSlots = new Set<string>();
  for (const id of next.nodeOrder) {
    const rt = next.nodes[id]!, spec = getNodeSpec(next, id);
    if (rt.sessionResidency === "warm") {
      rt.sessionResidency = "disposed";
      const slot = spec?.sessionGroup ?? id;
      if (!disposedSlots.has(slot)) { disposedSlots.add(slot); commands.push({ type: "DISPOSE_SESSION", nodeId: slot }); }
    }
  }
  const hadWorktree = next.nodeOrder.some((id) => next.nodes[id]!.worktreePath !== null) || Boolean(next.preparingWorktreeGroups);
  if (next.status === "completed") return; // Executor publishes completion only after final delivery.
  if (hadWorktree && !retainsRecoveryInputs(next.status) && (!next.pendingLanding || next.status === "cancelled")) {
    for (const id of next.nodeOrder) next.nodes[id]!.worktreePath = null;
    next.preparingWorktreeGroups = undefined;
    commands.push({ type: "CLEANUP_WORKTREES", flowId: next.flowId });
  }
  commands.push({ type: "APPEND_BOARD", entry: { kind: "done", speaker: "flow", target: "all", text: `[${next.status}] ${next.reason ?? next.spec.goal}` } });
  commands.push({ type: "WAKE_COORDINATOR", kind, summary: next.reason ?? next.spec.goal });
}

export function findUpstreamCommitBase(state: FlowMachineState, nodeId: string): { commitRef: string; commitSha?: string } | null {
  const ancestors = computeAncestorMap(state.spec.nodes).get(nodeId);
  if (!ancestors || ancestors.size === 0) return null;
  const specById = new Map(state.spec.nodes.map((n) => [n.id, n]));
  const allMerges = [...ancestors].map((id) => ({ id, spec: specById.get(id), rt: state.nodes[id] }))
    .filter((c) => c.spec?.kind === "merge" && c.rt?.status === "succeeded" && Boolean(c.rt?.commitSha || c.rt?.commitRef))
    .sort((a, b) => b.rt!.waveIndex - a.rt!.waveIndex);
  if (allMerges.length === 0) return null;
  const latestMergeWave = allMerges[0]!.rt!.waveIndex;
  const hit = [...ancestors].map((id) => state.nodes[id])
    .filter((rt): rt is FlowNodeRuntime => !!rt && rt.status === "succeeded" && rt.waveIndex >= latestMergeWave && !!(rt.commitSha || (specById.get(rt.nodeId)?.kind === "merge" && rt.commitRef)))
    .sort((a, b) => b.waveIndex - a.waveIndex)[0];
  return hit ? { commitRef: hit.commitRef ?? hit.commitSha!, ...(hit.commitSha ? { commitSha: hit.commitSha } : {}) } : null;
}

export function dispatchSingleNode(
  next: FlowMachineState,
  nodeId: string,
  commands: FlowCommand[],
  nowIso: string,
  extra?: { replyText?: string; modelOverride?: string },
): void {
  const spec = getNodeSpec(next, nodeId)!, rt = next.nodes[nodeId]!;
  if (spec.kind === "role" && rt.effectiveWorkspace === "worktree" && !rt.worktreePath) {
    const groupKey = spec.worktreeGroup;
    const existingGroupWt = groupKey
      ? next.nodeOrder.map((id) => (getNodeSpec(next, id)?.worktreeGroup === groupKey ? next.nodes[id]!.worktreePath : null)).find(Boolean)
      : null;
    if (existingGroupWt) {
      rt.worktreePath = existingGroupWt;
    } else if (groupKey && next.preparingWorktreeGroups?.[groupKey]) {
      if (!next.preparingWorktreeGroups[groupKey]!.includes(nodeId)) {
        next.preparingWorktreeGroups[groupKey]!.push(nodeId);
      }
      rt.status = "running";
      if (!rt.startedAt) rt.startedAt = nowIso;
      return;
    } else {
      if (groupKey) {
        next.preparingWorktreeGroups = { ...(next.preparingWorktreeGroups ?? {}), [groupKey]: [nodeId] };
      }
      rt.status = "running";
      if (!rt.startedAt) rt.startedAt = nowIso;
      const base = retainedGroupBase(next, spec) ?? findUpstreamCommitBase(next, nodeId)?.commitSha;
      rt.activeStageId = `prepare-${++next.nextStageSeq}-${nodeId}`;
      commands.push({
        type: "PREPARE_WORKTREE",
        nodeId, stageId: rt.activeStageId,
        ...(groupKey ? { worktreeGroup: groupKey } : {}),
        ...(base ? { baseCommitSha: base } : {}),
        dependsOn: [...spec.dependsOn],
      });
      return;
    }
  }

  next.nextStageSeq += 1;
  const stageId = `step-${next.nextStageSeq}-r${rt.repairRound}-${nodeId}`;
  rt.activeStageId = stageId; rt.attempt += 1; rt.endedAt = null;
  if (!rt.startedAt) rt.startedAt = nowIso;

  if (spec.kind === "human") {
    rt.status = "waiting_input"; rt.questionsForUser = [spec.human!.prompt]; rt.questionPrompt = spec.human!.prompt;
    commands.push({ type: "APPEND_BOARD", entry: { nodeId, kind: "system", speaker: nodeId, target: "user", text: `等待确认: ${spec.human!.prompt}` } });
    return;
  }

  rt.status = "running";
  if (spec.kind === "role") {
    if (rt.resolution?.publication) {
      commands.push({ type: "PUBLISH_RESOLUTION", nodeId, stageId });
      return;
    }
    const groupWarm = Boolean(spec.sessionGroup && next.nodeOrder.some((id) => getNodeSpec(next, id)?.sessionGroup === spec.sessionGroup && next.nodes[id]!.sessionResidency === "warm"));
    const reuseSession = Boolean(next.spec.policies.enableSessionReuse && spec.sessionMode !== "fresh" && (rt.sessionResidency === "warm" || groupWarm));
    const preview = !rt.worktreePath ? findUpstreamCommitBase(next, nodeId) : null;
    const effModelOverride = extra?.modelOverride ?? rt.escalatedModel ?? undefined;
    const effReply = extra?.replyText ?? rt.pendingReplyText ?? undefined;
    rt.pendingReplyText = null;
    commands.push({
      type: "DISPATCH_ROLE_NODE", nodeId, stageId, attempt: rt.attempt, repairRound: rt.repairRound, reuseSession,
      ...(spec.sessionGroup ? { sessionGroup: spec.sessionGroup } : {}), ...(rt.worktreePath ? { worktreePath: rt.worktreePath } : {}),
      ...(preview ? { targetCommitRef: preview.commitRef, ...(preview.commitSha ? { targetCommitSha: preview.commitSha } : {}) } : {}),
      ...(effModelOverride ? { modelOverride: effModelOverride } : {}),
      ...(rt.lastRepairFeedback ? { repairFeedback: rt.lastRepairFeedback } : {}), ...(effReply ? { replyText: effReply } : {}),
    });
  } else if (spec.kind === "gate") {
    const preview = findUpstreamCommitBase(next, nodeId);
    const depWt = preview ? undefined : (spec.dependsOn.map((d) => next.nodes[d]?.worktreePath).find(Boolean) ?? undefined);
    commands.push({
      type: "RUN_GATE_NODE", nodeId, stageId, attempt: rt.attempt,
      ...(preview ? { targetCommitRef: preview.commitRef, ...(preview.commitSha ? { targetCommitSha: preview.commitSha } : {}) } : {}),
      ...(depWt ? { worktreePath: depWt } : {}), config: spec.gate!,
    });
  } else if (spec.kind === "merge") {
    let sourceRefs: Record<string, string>;
    try { sourceRefs = selectedSources(next, spec); }
    catch (err) {
      rt.status = "blocked"; rt.lastError = String(err); rt.activeStageId = null; rt.endedAt = nowIso;
      syncWorkPackagesOnState(next, nowIso);
      return;
    }
    const sourceNodeIds = spec.workPackageId ? Object.keys(sourceRefs) : [...spec.merge!.sourceNodeIds];
    const base = findUpstreamCommitBase(next, nodeId);
    const resolvedBase = spec.dependsOn.map(id => next.nodes[id]).reverse()
      .find(dep => dep?.resolution?.mergeId === nodeId && dep.status === "succeeded")?.commitSha;
    commands.push({
      type: "RUN_MERGE_NODE", nodeId, stageId, attempt: rt.attempt, sourceNodeIds, sourceRefs,
      ...(resolvedBase ? { resolvedBase } : {}), ...(base?.commitSha ? { baseCommitSha: base.commitSha } : {}), config: { ...spec.merge!, sourceNodeIds },
    });
  }
}

export function areNodeDependenciesSatisfied(state: FlowMachineState, spec: FlowNodeSpec): boolean {
  if (spec.dependsOn.length === 0) return true;
  if (getUnmetResumeDependencies(state, spec.id).length > 0) return false;
  if ((spec.join ?? "all") !== "any" && spec.skipOnUpstreamFail && spec.dependsOn.every((d) => state.nodes[d]?.status === "skipped")) return false;
  return true;
}

export function scheduleReadyNodes(next: FlowMachineState, commands: FlowCommand[], nowIso: string, replyByNode?: Map<string, string>): void {
  if (next.status !== "running") return;
  for (const id of next.nodeOrder) {
    const rt = next.nodes[id]!, spec = getNodeSpec(next, id);
    if (rt.status === "ready" && spec && !areNodeDependenciesSatisfied(next, spec)) rt.status = "pending";
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of next.nodeOrder) {
      const rt = next.nodes[id]!;
      if (rt.status !== "pending") continue;
      const spec = getNodeSpec(next, id)!, deps = spec.dependsOn;
      if (deps.length === 0) { rt.status = "ready"; changed = true; continue; }
      const depStatuses = deps.map((d) => next.nodes[d]?.status ?? "failed");
      const allDone = depStatuses.every((s) => s === "succeeded" || s === "skipped");
      const anySucceeded = depStatuses.some((s) => s === "succeeded");
      const anyHardFail = depStatuses.some((s) => HARD_FAILURE_NODE_STATUSES.has(s));
      const allHardFailOrSkipped = depStatuses.every((s) => HARD_FAILURE_NODE_STATUSES.has(s) || s === "skipped");
      if ((spec.join ?? "all") === "any") {
        if (anySucceeded) { rt.status = "ready"; changed = true; }
        else if (allHardFailOrSkipped && spec.skipOnUpstreamFail) { rt.status = "skipped"; rt.endedAt = nowIso; changed = true; }
      } else if (allDone) {
        if (depStatuses.every((s) => s === "skipped") && spec.skipOnUpstreamFail) { rt.status = "skipped"; rt.endedAt = nowIso; }
        else rt.status = "ready";
        changed = true;
      } else if (anyHardFail && spec.skipOnUpstreamFail) { rt.status = "skipped"; rt.endedAt = nowIso; changed = true; }
    }
  }
  const usesSharedSlot = (spec?: FlowNodeSpec): string | null =>
    spec && spec.kind === "role" && spec.sessionGroup && spec.sessionMode !== "fresh" && next.spec.policies.enableSessionReuse ? spec.sessionGroup : null;
  const concurrency = localConcurrency(next);
  const busySlots = new Set<string>();
  for (const id of next.nodeOrder) {
    const rt = next.nodes[id]!;
    if (rt.status !== "running" || isNodeParked(rt)) continue;
    concurrency.add(getNodeSpec(next, id)!);
    const slot = usesSharedSlot(getNodeSpec(next, id));
    if (slot) busySlots.add(slot);
  }
  const readyIds = next.nodeOrder
    .filter((id) => next.nodes[id]!.status === "ready" && !hasUnsettledParkedWorkPackages(next, next.nodes[id]))
    .sort((a, b) => Number(Boolean(getNodeSpec(next, b)?.workPackageId)) - Number(Boolean(getNodeSpec(next, a)?.workPackageId))
      || next.nodes[a]!.waveIndex - next.nodes[b]!.waveIndex);
  for (const id of readyIds) {
    const spec = getNodeSpec(next, id);
    if (!spec || !concurrency.admits(spec)) continue;
    if (!areNodeDependenciesSatisfied(next, spec)) { next.nodes[id]!.status = "pending"; continue; }
    const slot = usesSharedSlot(spec);
    if (slot && busySlots.has(slot)) continue;
    dispatchSingleNode(next, id, commands, nowIso, { ...(replyByNode?.has(id) ? { replyText: replyByNode.get(id) } : {}) });
    if (next.nodes[id]!.status === "running") {
      concurrency.add(spec);
      if (slot) busySlots.add(slot);
    }
  }
}

export function formatWaitingNodesReason(state: FlowMachineState, waitingNodes: readonly string[]): string {
  if (waitingNodes.length === 1) {
    const id = waitingNodes[0]!, first = state.nodes[id]!, qs = first.questionsForUser.length ? ` (${first.questionsForUser.join("; ")})` : "";
    return `[${id}] ${first.lastHandoff?.summary ?? first.questionsForUser[0] ?? "需要用户确认"}${qs}`;
  }
  return waitingNodes.map((id) => { const rt = state.nodes[id]!; return `[${id}] ${rt.questionsForUser.length ? rt.questionsForUser.join("; ") : (rt.lastHandoff?.summary ?? "需要用户确认")}`; }).join(" | ");
}

// Whole-Flow suspension aborts every active preparation. Paths that are
// already available survive, but no in-flight waiter can survive a checkpoint.
export function suspendRunningNodes(
  next: FlowMachineState, commands: FlowCommand[], reason: string, reportingNodeId?: string,
): void {
  delete next.preparingWorktreeGroups;
  for (const id of next.nodeOrder) {
    const rt = next.nodes[id]!;
    if (rt.status !== "running") continue;
    if (id !== reportingNodeId) commands.push({ type: "ABORT_NODE", nodeId: id, reason });
    rt.status = "ready";
    rt.activeStageId = null;
    if (rt.sessionResidency === "none") rt.sessionResidency = "disposed";
  }
}

export function evaluateFlowSettlement(
  next: FlowMachineState, commands: FlowCommand[], nowIso: string, allowActiveOnTargetedResume = false,
): void {
  if (next.status !== "running") return;
  const statuses = next.nodeOrder.map((id) => next.nodes[id]!.status);
  const active = next.nodeOrder.some((id) => {
    const rt = next.nodes[id]!;
    if (rt.status === "running") return !isNodeParked(rt);
    if (rt.status === "ready") return !hasUnsettledParkedWorkPackages(next, rt);
    return false;
  });
  const waitingNodes = next.nodeOrder.filter((id) => next.nodes[id]!.status === "waiting_input");
  const shouldPauseForWaiting = waitingNodes.length > 0 && (!active || (next.spec.policies.pauseOnWaitingInput === "whole_flow" && !allowActiveOnTargetedResume));
  if (shouldPauseForWaiting) {
    suspendRunningNodes(next, commands, "Paused while flow awaits user input.");
    next.status = "waiting_input";
    next.reason = formatWaitingNodesReason(next, waitingNodes);
    commands.push({ type: "WAKE_COORDINATOR", kind: "needs_input", summary: next.reason, ...(waitingNodes.length === 1 ? { nodeId: waitingNodes[0] } : {}) });
    return;
  }
  if (active) return;
  const ignoredAnyLosers = new Set<string>();
  for (const pkg of Object.values(next.workPackages ?? {})) {
    if (pkg.joinPolicy === "any" && pkg.status === "completed") {
      for (const nid of pkg.nodeIds) {
        if (next.nodes[nid]?.status !== "succeeded") ignoredAnyLosers.add(nid);
      }
    }
  }
  for (const spec of next.spec.nodes) {
    if (spec.join === "any" && next.nodes[spec.id]?.status === "succeeded") {
      for (const dep of spec.dependsOn) {
        if (next.nodes[dep]?.status !== "succeeded") ignoredAnyLosers.add(dep);
      }
    }
  }
  const pick = (st: NodeStatus) => next.nodeOrder.find((id) => !ignoredAnyLosers.has(id) && next.nodes[id]!.status === st);
  const viol = pick("violation"), blocked = pick("blocked"), failed = pick("failed"), cancelled = pick("cancelled");
  if (viol) { next.status = "violation"; next.endedAt = nowIso; next.reason = next.nodes[viol]!.lastError ?? `Node "${viol}" violated boundaries.`; emitTerminalCleanup(next, commands); return; }
  if (blocked) { next.status = "blocked"; next.endedAt = nowIso; next.reason = next.nodes[blocked]!.lastError ?? next.nodes[blocked]!.lastHandoff?.summary ?? `Node "${blocked}" blocked.`; emitTerminalCleanup(next, commands); return; }
  if (failed) {
    const err = next.nodes[failed]!.lastError ?? `Node "${failed}" failed.`;
    const isSup = err.startsWith("[supervisor] ");
    next.status = isSup ? "aborted_by_supervisor" : "failed";
    next.endedAt = nowIso;
    next.reason = isSup ? err.slice("[supervisor] ".length) : err;
    emitTerminalCleanup(next, commands);
    return;
  }
  if (cancelled) { next.status = "cancelled"; next.endedAt = nowIso; next.reason = next.nodes[cancelled]!.lastError ?? `Node "${cancelled}" cancelled by user.`; emitTerminalCleanup(next, commands); return; }
  if (next.nodeOrder.every((id) => ignoredAnyLosers.has(id) || next.nodes[id]!.status === "succeeded" || next.nodes[id]!.status === "skipped")) {
    const succeededMerges = next.spec.nodes.filter((n) => n.kind === "merge" && next.nodes[n.id]!.status === "succeeded");
    const deliveredSources = new Set(succeededMerges.flatMap((n) => n.merge?.sourceNodeIds ?? []));
    const undelivered = next.nodeOrder.filter((id) => {
      const rt = next.nodes[id]!;
      if (rt.effectiveWorkspace !== "worktree" || !rt.commitRef || rt.status !== "succeeded") return false;
      const group = getNodeSpec(next, id)?.worktreeGroup;
      return !deliveredSources.has(id) && !(group && [...deliveredSources].some((s) => getNodeSpec(next, s)?.worktreeGroup === group));
    });
    if (undelivered.length > 0) {
      next.status = "failed"; next.endedAt = nowIso;
      next.reason = `Cannot complete Flow: worktree outputs from [${undelivered.join(", ")}] were not delivered by a succeeded merge node.`;
      emitTerminalCleanup(next, commands);
      return;
    }
    next.status = "completed"; next.endedAt = nowIso;
    const deliveryId = resolveFlowDeliveryNodeId(next);
    if (deliveryId) {
      next.deliveryNodeId = deliveryId;
      const dHoId = next.nodes[deliveryId]?.lastHandoffId ?? next.nodes[deliveryId]?.lastHandoff?.id;
      if (dHoId) next.lastHandoffId = dHoId;
    }
    emitTerminalCleanup(next, commands);
  }
}

export function handleRejection(next: FlowMachineState, fromNodeId: string, feedback: string, explicitTarget: string | undefined, commands: FlowCommand[], nowIso: string, opts?: MachineTransitionOptions): void {
  const fromSpec = getNodeSpec(next, fromNodeId), descMap = computeDescendantMap(next.spec.nodes);
  if (!explicitTarget && isStandaloneReadOnlyAuditSink(next, fromNodeId, descMap, opts?.isRoleReadOnly)) {
    next.nodes[fromNodeId]!.status = "succeeded"; next.nodes[fromNodeId]!.endedAt = nowIso; next.reason = feedback;
    evaluateFlowSettlement(next, commands, nowIso); return;
  }
  const targetId = explicitTarget ?? fromSpec?.repairTargetNodeId ?? fromSpec?.gate?.repairTargetNodeId ?? inferNearestWritableAncestor(next, fromNodeId, opts?.isRoleReadOnly) ?? undefined;
  if (!targetId || !next.nodes[targetId]) {
    next.nodes[fromNodeId]!.status = "blocked"; next.nodes[fromNodeId]!.lastError = feedback; next.nodes[fromNodeId]!.endedAt = nowIso;
    syncWorkPackagesOnState(next, nowIso); scheduleReadyNodes(next, commands, nowIso); evaluateFlowSettlement(next, commands, nowIso); return;
  }
  const sig = `${targetId}:${feedback.trim().toLowerCase().replace(/\s+/g, " ")}`;
  const historySigs = next.recentRejectionSigs ?? (next.lastRejectionSig ? [next.lastRejectionSig] : []);
  if (historySigs.includes(sig)) {
    next.status = "stagnated"; next.endedAt = nowIso; next.reason = "Identical rejection feedback repeated without progress.";
    emitTerminalCleanup(next, commands); return;
  }
  const isLocalGate = fromSpec?.localRepairBudget !== undefined;
  let roundLabel: number;
  if (isLocalGate) {
    const curLocal = next.nodes[fromNodeId]!.repairRound;
    if (curLocal >= fromSpec!.localRepairBudget!) { next.status = "rejected_max_rounds"; next.endedAt = nowIso; next.reason = `Exceeded phase maxRepairRounds (${fromSpec!.localRepairBudget}).`; emitTerminalCleanup(next, commands); return; }
    roundLabel = curLocal + 1;
  } else {
    if (next.repairRound >= next.maxRepairRounds) { next.status = "rejected_max_rounds"; next.endedAt = nowIso; next.reason = `Exceeded maxRepairRounds (${next.maxRepairRounds}).`; emitTerminalCleanup(next, commands); return; }
    next.repairRound += 1; roundLabel = next.repairRound;
  }
  next.lastRejectionSig = sig;
  next.recentRejectionSigs = [...historySigs.slice(-3), sig];
  const dirty = new Set<string>([targetId, ...(descMap.get(targetId) ?? []), fromNodeId]);
  invalidateNodeDeliveries(next, dirty, commands);
  for (const id of dirty) {
    const rt = next.nodes[id]!;
    if (rt.status === "running" && id !== fromNodeId) commands.push({ type: "ABORT_NODE", nodeId: id, reason: `Invalidated by ${fromNodeId}` });
    rt.status = id === targetId ? "ready" : "pending";
    rt.repairRound = isLocalGate ? (id === fromNodeId || id === targetId ? roundLabel : rt.repairRound) : next.repairRound;
    rt.activeStageId = null; rt.endedAt = null; rt.lastError = null; rt.lastRepairFeedback = id === targetId ? feedback : null;
  }
  const brainSpec = next.spec.policies.escalationBrainModel?.trim(), escThreshold = next.spec.policies.escalateAfterFailures ?? 2;
  if (brainSpec && escThreshold > 0 && next.nodes[targetId]!.repairRound >= escThreshold && next.nodes[targetId]!.escalatedModel !== brainSpec) {
    next.nodes[targetId]!.escalatedModel = brainSpec;
    commands.push({ type: "APPEND_BOARD", entry: { nodeId: targetId, kind: "system", speaker: "orchestrator", target: targetId, text: `[Orchestrator Escalation] Node "${targetId}" reached repair round ${next.nodes[targetId]!.repairRound} (>= ${escThreshold}); escalating model to ${brainSpec}.` } });
  }
  commands.push({ type: "APPEND_BOARD", entry: { nodeId: fromNodeId, kind: "repair_feedback", speaker: fromNodeId, target: targetId, text: `[R${roundLabel}] ${feedback}` } });
  scheduleReadyNodes(next, commands, nowIso);
  evaluateFlowSettlement(next, commands, nowIso);
}

export function handleMandateRevised(
  next: FlowMachineState, event: Extract<import("../core/graph-types.ts").FlowEvent, { type: "MANDATE_REVISED" }>,
  commands: FlowCommand[], nowIso: string,
): void {
  next.spec = { ...next.spec, goal: event.goal };
  delete next.pendingAuthorization;
  consumeTemporaryGrants(next, nowIso);
  next.reconciledMandateRev = event.mandateRev;
  next.revisionCount = (next.revisionCount ?? 0) + 1;
  next.repairRound = 0;
  next.lastRejectionSig = null;
  next.recentRejectionSigs = [];
  if (event.reuseAttestations?.length) {
    next.reuseAttestations = [...(next.reuseAttestations ?? []).filter((a) => !event.reuseAttestations!.some((n) => n.nodeId === a.nodeId && n.toRev === a.toRev)), ...event.reuseAttestations];
  }
  const descMap = computeDescendantMap(next.spec.nodes), dirty = new Set<string>(), disposedSlots = new Set<string>();
  for (const tId of event.targetNodeIds) {
    if (!next.nodes[tId] || next.nodes[tId]!.status === "skipped") continue;
    dirty.add(tId);
    for (const d of descMap.get(tId) ?? []) if (next.nodes[d] && next.nodes[d]!.status !== "skipped") dirty.add(d);
  }
  invalidateNodeDeliveries(next, dirty, commands);
  for (const id of dirty) {
    const rt = next.nodes[id]!, spec = getNodeSpec(next, id);
    if (rt.status === "running" && id !== event.fromNodeId) commands.push({ type: "ABORT_NODE", nodeId: id, reason: `Invalidated by Mandate rev ${event.mandateRev}` });
    if (rt.sessionResidency === "warm") {
      rt.sessionResidency = "disposed";
      const slot = spec?.sessionGroup ?? id;
      if (!disposedSlots.has(slot)) { disposedSlots.add(slot); commands.push({ type: "DISPOSE_SESSION", nodeId: slot }); }
    }
    const isRootTarget = event.targetNodeIds.includes(id);
    const keepSelfHo = isRootTarget && (spec?.dependsOn.length ?? 0) === 0 ? (id === event.fromNodeId && event.handoff ? event.handoff : rt.lastHandoff) : null;
    rt.status = "pending"; rt.activeStageId = null; rt.endedAt = null; rt.lastError = null; rt.repairRound = next.repairRound;
    rt.lastHandoff = keepSelfHo; rt.lastHandoffId = keepSelfHo?.id ?? null; rt.questionsForUser = [];
    rt.lastRepairFeedback = isRootTarget ? event.feedback : null;
  }
  commands.push({ type: "APPEND_BOARD", entry: { kind: "system", speaker: "coordinator", target: "all", text: `[Mandate rev ${event.mandateRev}] Reconciling [${event.targetNodeIds.join(", ")}]: ${event.goal}` } });
  scheduleReadyNodes(next, commands, nowIso);
  evaluateFlowSettlement(next, commands, nowIso);
}

const MAX_CONSECUTIVE_NO_PROGRESS_TURNS = 3;

export function handleResilienceRecovery(
  next: FlowMachineState, nodeId: string, reason: string, retryable: boolean,
  currentModel: string | undefined, commands: FlowCommand[], nowIso: string, noProgress = false,
): void {
  const spec = getNodeSpec(next, nodeId)!, rt = next.nodes[nodeId]!;
  if (noProgress) {
    rt.consecutiveNoProgressTurns = (rt.consecutiveNoProgressTurns ?? 0) + 1;
    if (rt.consecutiveNoProgressTurns >= MAX_CONSECUTIVE_NO_PROGRESS_TURNS) {
      const capReason = `连续 ${rt.consecutiveNoProgressTurns} 轮无有效工具调用与交接进展，已中止空转（最后原因: ${reason}）`;
      rt.status = "failed"; rt.endedAt = nowIso; rt.lastError = capReason;
      if (rt.sessionResidency === "warm") { rt.sessionResidency = "disposed"; commands.push({ type: "DISPOSE_SESSION", nodeId: spec.sessionGroup ?? nodeId }); }
      syncWorkPackagesOnState(next, nowIso);
      scheduleReadyNodes(next, commands, nowIso);
      evaluateFlowSettlement(next, commands, nowIso);
      return;
    }
  } else {
    rt.consecutiveNoProgressTurns = 0;
  }
  const activeModel = currentModel ?? rt.currentModel;
  if (activeModel && !rt.triedModels.includes(activeModel)) rt.triedModels.push(activeModel);
  const nextFallback = (spec.fallbackModels ?? []).find((m) => m && !rt.triedModels.includes(m));
  if (nextFallback && spec.kind === "role" && rt.activeStageId) {
    // A hot model switch reuses the session, but starts a separately billed turn.
    rt.activeStageId = `step-${++next.nextStageSeq}-r${rt.repairRound}-${nodeId}`;
    rt.currentModel = nextFallback;
    rt.triedModels.push(nextFallback);
    rt.status = "running";
    commands.push({
      type: "APPEND_BOARD",
      entry: { nodeId, kind: "system", speaker: "flow", target: nodeId, text: `模型热切 ${activeModel ?? "default"} → ${nextFallback} (${reason})` },
    });
    commands.push({
      type: "SWITCH_MODEL_AND_RESUME",
      nodeId, stageId: rt.activeStageId, nextModel: nextFallback, reason, attempt: rt.attempt,
    });
    return;
  }
  const maxAttempts = spec.maxAttempts ?? 2;
  if (retryable && rt.attempt < maxAttempts) {
    rt.status = "ready"; rt.activeStageId = null; rt.lastError = reason;
    commands.push({ type: "APPEND_BOARD", entry: { nodeId, kind: "system", speaker: "flow", target: nodeId, text: `重试节点 ${nodeId} (${rt.attempt}/${maxAttempts}): ${reason}` } });
    scheduleReadyNodes(next, commands, nowIso);
    return;
  }
  rt.status = "failed"; rt.endedAt = nowIso; rt.lastError = reason;
  if (rt.sessionResidency === "warm") { rt.sessionResidency = "disposed"; commands.push({ type: "DISPOSE_SESSION", nodeId: spec.sessionGroup ?? nodeId }); }
  syncWorkPackagesOnState(next, nowIso);
  scheduleReadyNodes(next, commands, nowIso);
  evaluateFlowSettlement(next, commands, nowIso);
}
