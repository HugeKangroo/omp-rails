import path from "node:path";
import { verifyArtifactDigest } from "../core/fs.ts";
import {
  isWorkPackageNodeSpec, type FlowGraphPatch, type FlowMachineState, type FlowNodeRuntime, type FlowNodeSpec,
  type WorkPackageRecord, type WorkPackageStatus,
} from "../core/graph-types.ts";
import { isRoleReadOnly } from "../core/policy.ts";
import { globScopesMayOverlap, resolveEffectiveWritableScope, resolveDelegatedScope, resolveNodeEffectiveRole } from "../core/scope.ts";
import type { EnhanceStore } from "../core/store.ts";
import type { HandoffEnvelope, RoleSpec } from "../core/types.ts";
import type { LivePatchResult } from "./executor-gate.ts";
import type {
  SubagentBatchDelegateFn, SubagentBatchItemOutcome, SubagentBatchResult, WorkPackageDelegateFn, WorkPackageResult,
} from "./orchestrator.ts";

export const MAX_LOCAL_SWARM_FANOUT = 3;
export const MAX_LOCAL_SWARM_DEPTH = 1;

const TERMINAL_FLOW = new Set(["completed", "blocked", "stagnated", "rejected_max_rounds", "violation", "aborted_by_supervisor", "failed", "cancelled"]);
const DEAD_END_NODE = new Set(["waiting_input", "blocked", "failed", "violation", "cancelled"]);
const SETTLED_WP = new Set<WorkPackageStatus>(["completed", "blocked", "failed", "cancelled"]);
const STOP_TOKENS = new Set(["the", "and", "for", "with", "that", "this", "from", "into", "verify", "check", "confirm", "ensure", "must", "all"]);

export const isNodeParked = (rt?: FlowNodeRuntime): boolean => Boolean(rt && ((rt.parkedWorkPackageIds?.length ?? 0) > 0 || rt.parkedForWorkPackage));

export function hasUnsettledParkedWorkPackages(state: FlowMachineState, rt?: FlowNodeRuntime): boolean {
  if (!rt) return false;
  if (rt.parkedWorkPackageIds?.length) return rt.parkedWorkPackageIds.some((pid) => { const p = state.workPackages?.[pid]; return !p || !SETTLED_WP.has(p.status); });
  return Boolean(rt.parkedForWorkPackage);
}

export function isNodeBlockedByDeps(state: FlowMachineState, nodeId: string, memo = new Map<string, boolean>()): boolean {
  const cached = memo.get(nodeId);
  if (cached !== undefined) return cached;
  const rt = state.nodes[nodeId], spec = state.spec.nodes.find((n) => n.id === nodeId);
  if (!rt || rt.status !== "pending" || !spec || spec.dependsOn.length === 0) return false;
  memo.set(nodeId, false);
  const depBlocked = (depId: string): boolean => {
    const st = state.nodes[depId]?.status ?? "failed";
    return DEAD_END_NODE.has(st) || (st === "pending" && isNodeBlockedByDeps(state, depId, memo));
  };
  const blocked = (spec.join ?? "all") === "any"
    ? spec.dependsOn.every((d) => state.nodes[d]?.status === "skipped" || depBlocked(d))
    : spec.dependsOn.some(depBlocked);
  memo.set(nodeId, blocked);
  return blocked;
}

export const mintWorkPackageReceiptId = (pkgId: string, handoffId?: string | null): string =>
  `rcpt-${pkgId}-${(handoffId ?? "none").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 8) || "none"}`;

export function evaluateWorkPackageStatus(state: FlowMachineState, pkg: WorkPackageRecord): {
  status: WorkPackageStatus; allTermOk: boolean; anyRunnable: boolean; badNodeId?: string; waitingNodeId?: string;
} {
  const joinPolicy = pkg.joinPolicy ?? "all";
  const termDone = pkg.terminalNodeIds.length > 0 && (
    joinPolicy === "any"
      ? pkg.terminalNodeIds.some((id) => state.nodes[id]?.status === "succeeded")
      : pkg.terminalNodeIds.every((id) => state.nodes[id]?.status === "succeeded")
  );
  if (termDone) {
    return { status: "completed", allTermOk: true, anyRunnable: false };
  }
  const memo = new Map<string, boolean>();
  const anyRunnable = pkg.nodeIds.some((id) => {
    const rt = state.nodes[id];
    if (!rt) return false;
    if (rt.status === "running") return !isNodeParked(rt);
    if (rt.status === "ready") return !hasUnsettledParkedWorkPackages(state, rt);
    return rt.status === "pending" && !isNodeBlockedByDeps(state, id, memo);
  });
  const waitingNodeId = pkg.nodeIds.find((id) => state.nodes[id]?.status === "waiting_input");
  const badNodeId = pkg.nodeIds.find((id) => { const s = state.nodes[id]?.status; return s === "failed" || s === "blocked" || s === "violation" || s === "cancelled"; });
  if (anyRunnable) return { status: "active", allTermOk: false, anyRunnable: true, badNodeId, waitingNodeId };
  if (waitingNodeId) return { status: "waiting_input", allTermOk: false, anyRunnable: false, badNodeId, waitingNodeId };
  if (badNodeId) {
    const st = state.nodes[badNodeId]!.status;
    return { status: st === "blocked" ? "blocked" : st === "cancelled" ? "cancelled" : "failed", allTermOk: false, anyRunnable: false, badNodeId };
  }
  return { status: "failed", allTermOk: false, anyRunnable: false };
}

function replacementCoversAcceptance(oldPkg: WorkPackageRecord, newPkg: WorkPackageRecord, termEnvs: readonly HandoffEnvelope[]): boolean {
  if (!termEnvs.length || !termEnvs.every((e) => e.verdict === "ready")) return false;
  if (!oldPkg.acceptance?.length) return true;
  const hay = [...(newPkg.acceptance ?? []), newPkg.brief, ...termEnvs.flatMap((e) => [e.summary, ...e.artifacts.map((a) => a.path), ...e.verifiedFacts.map((f) => `${f.claim} ${f.evidenceRef}`)])].join("\n").toLowerCase();
  for (const req of oldPkg.acceptance) {
    const clean = req.trim().toLowerCase();
    if (!clean || hay.includes(clean)) continue;
    const toks = (clean.match(/[a-z0-9_./-]{2,}|[\u4e00-\u9fff]{2,}/g) ?? []).filter((t) => !STOP_TOKENS.has(t));
    if (!toks.length) continue;
    if (toks.filter((t) => /\.[a-z0-9]{1,6}$/.test(t)).some((t) => !hay.includes(t))) return false;
    if (toks.filter((t) => hay.includes(t)).length < Math.ceil(toks.length / 2)) return false;
  }
  return true;
}

export function syncWorkPackagesOnState(
  state: FlowMachineState,
  nowIso: string,
  onAbortNode?: (nodeId: string) => void,
): void {
  const pkgs = state.workPackages;
  if (!pkgs) return;
  for (const pkg of Object.values(pkgs)) {
    const reqRt = state.nodes[pkg.requesterNodeId];
    if (SETTLED_WP.has(pkg.status)) {
      if (pkg.joinPolicy === "any" && pkg.status === "completed" && onAbortNode) {
        for (const nid of pkg.nodeIds) {
          if (state.nodes[nid]?.status === "skipped") onAbortNode(nid);
        }
      }
      if (reqRt?.parkedWorkPackageIds?.includes(pkg.id)) reqRt.parkedWorkPackageIds = reqRt.parkedWorkPackageIds.filter((id) => id !== pkg.id);
      continue;
    }
    const ev = evaluateWorkPackageStatus(state, pkg);
    pkg.status = ev.status;
    if (!SETTLED_WP.has(ev.status)) continue;
    pkg.settledAt = pkg.settledAt ?? nowIso;
    if (ev.status === "completed") {
      if (pkg.joinPolicy === "any") {
        const winnerId = pkg.terminalNodeIds.find((id) => state.nodes[id]?.status === "succeeded");
        for (const nid of pkg.nodeIds) {
          if (nid === winnerId) continue;
          const rt = state.nodes[nid];
          if (rt && (rt.status === "pending" || rt.status === "ready" || rt.status === "running")) {
            rt.status = "skipped";
            rt.endedAt = rt.endedAt ?? nowIso;
            onAbortNode?.(nid);
          }
        }
      }
      const termEnvs = pkg.terminalNodeIds
        .map((id) => state.nodes[id]?.lastHandoff)
        .filter((e): e is HandoffEnvelope => Boolean(e));
      const winTermId = pkg.joinPolicy === "any"
        ? (pkg.terminalNodeIds.find((id) => state.nodes[id]?.status === "succeeded") ?? pkg.terminalNodeIds.at(-1))
        : pkg.terminalNodeIds.at(-1);
      const termId = winTermId ?? pkg.nodeIds.at(-1) ?? "";
      if (!pkg.receiptId) pkg.receiptId = mintWorkPackageReceiptId(pkg.id, state.nodes[termId]?.lastHandoffId ?? termEnvs.at(-1)?.id);
      const oldPkg = pkg.replacesPackageId ? pkgs[pkg.replacesPackageId] : undefined;
      if (oldPkg && oldPkg.id !== pkg.id && (oldPkg.status === "blocked" || oldPkg.status === "failed") && !oldPkg.replacedByPackageId && replacementCoversAcceptance(oldPkg, pkg, termEnvs)) {
        oldPkg.replacedByPackageId = pkg.id;
        for (const oldNid of oldPkg.nodeIds) {
          const oldRt = state.nodes[oldNid];
          if (oldRt && (oldRt.status === "blocked" || oldRt.status === "failed" || oldRt.status === "pending")) { oldRt.status = "skipped"; oldRt.endedAt = oldRt.endedAt ?? nowIso; }
        }
      }
    }
    if (reqRt?.parkedWorkPackageIds) reqRt.parkedWorkPackageIds = reqRt.parkedWorkPackageIds.filter((id) => id !== pkg.id);
  }
  for (const rt of Object.values(state.nodes)) if (rt.parkedWorkPackageIds !== undefined) rt.parkedForWorkPackage = rt.parkedWorkPackageIds.length > 0;
}

export function resolveFlowDeliveryNodeId(state: FlowMachineState): string | null {
  const hasHo = (id: string): boolean => Boolean(state.nodes[id]?.lastHandoff || state.nodes[id]?.lastHandoffId);
  const explicit = state.spec.deliveryNodeId;
  if (explicit && state.nodes[explicit] && (state.status !== "completed" || (state.nodes[explicit]!.status === "succeeded" && hasHo(explicit)))) return explicit;
  if (state.status === "completed") {
    const outer = state.spec.nodes.filter((n) => !isWorkPackageNodeSpec(n) && state.nodes[n.id]?.status !== "skipped");
    const sinks = outer.filter((n) => !outer.some((o) => o.dependsOn.includes(n.id)));
    const okSinks = sinks.filter((n) => state.nodes[n.id]?.status === "succeeded" && hasHo(n.id));
    if (okSinks.length === 1) return okSinks[0]!.id;
    const byWave = (list: typeof outer) => [...list].sort((a, b) => (state.nodes[b.id]!.waveIndex - state.nodes[a.id]!.waveIndex) || (state.nodeOrder.indexOf(b.id) - state.nodeOrder.indexOf(a.id)));
    if (okSinks.length > 1) {
      const sorted = byWave(okSinks), top = sorted.filter((n) => state.nodes[n.id]!.waveIndex === state.nodes[sorted[0]!.id]!.waveIndex);
      return (top.find((n) => state.nodes[n.id]?.lastHandoffId && state.nodes[n.id]?.lastHandoffId === state.lastHandoffId) ?? top[0]!).id;
    }
    const okOuter = byWave(outer.filter((n) => state.nodes[n.id]?.status === "succeeded" && hasHo(n.id)));
    if (okOuter.length > 0) return okOuter[0]!.id;
  } else {
    const st = state.status === "waiting_input" || state.status === "blocked" || state.status === "violation" ? state.status : null;
    const hit = st ? state.nodeOrder.find((id) => state.nodes[id]?.status === st && hasHo(id)) : undefined;
    if (hit) return hit;
  }
  const byLast = state.lastHandoffId ? state.nodeOrder.find((id) => state.nodes[id]?.lastHandoffId === state.lastHandoffId) : undefined;
  return byLast ?? [...state.nodeOrder].reverse().find(hasHo) ?? null;
}

export function resolveFlowDeliveryEnvelope(state: FlowMachineState, store?: EnhanceStore, fallback?: HandoffEnvelope | null): HandoffEnvelope | null {
  const readHo = (id?: string | null): HandoffEnvelope | null => (id && store && !store.isClosed() ? store.getHandoff(id) : null);
  const ownerId = state.deliveryNodeId && state.nodes[state.deliveryNodeId] ? state.deliveryNodeId : resolveFlowDeliveryNodeId(state);
  const owned = ownerId ? (state.nodes[ownerId]?.lastHandoff ?? readHo(state.nodes[ownerId]?.lastHandoffId)) : null;
  return owned ?? readHo(state.lastHandoffId) ?? [...state.nodeOrder].reverse().map((id) => state.nodes[id]?.lastHandoff).find(Boolean) ?? fallback ?? null;
}

export function findWorkPackageForNode(state: FlowMachineState, nodeId: string, parentGroupId?: string): WorkPackageRecord | undefined {
  const pkgs = state.workPackages;
  return !pkgs ? undefined : (pkgs[nodeId] ?? (parentGroupId ? pkgs[parentGroupId] : undefined) ?? Object.values(pkgs).find((p) => p.nodeIds.includes(nodeId)));
}

export function buildWorkPackageFreshnessNotice(cwd: string, state: FlowMachineState, nodeId: string, parentGroupId?: string): string | null {
  const pkg = findWorkPackageForNode(state, nodeId, parentGroupId), initHo = pkg?.initialHandoff;
  if (!pkg || !initHo?.artifacts?.length) return null;
  const drifted: string[] = [];
  for (const a of initHo.artifacts) {
    if (!a.sha256) continue;
    const live = verifyArtifactDigest(path.resolve(cwd, a.path), a);
    if (live.reason === "missing") drifted.push(`${a.path} (deleted since package queued)`);
    else if (!live.ok) drifted.push(`${a.path} (sha drifted: queued=${a.sha256.slice(0, 12)} -> disk=${live.actualDigest?.slice(0, 12) ?? live.reason})`);
  }
  return drifted.length ? `Work-package freshness notice: upstream artifact(s) changed on disk since "${pkg.id}" was queued (${drifted.join("; ")}). Re-read current files on disk before trusting queued brief claims.` : null;
}

function nextWpSequence(state: FlowMachineState): number {
  let maxSeq = state.nextWorkPackageSeq ?? 0;
  for (const id of [...Object.keys(state.workPackages ?? {}), ...state.nodeOrder]) { const m = /^wp-(\d+)-/.exec(id); if (m) maxSeq = Math.max(maxSeq, Number(m[1])); }
  return maxSeq + 1;
}

function buildSettledResult(state: FlowMachineState, pkg: WorkPackageRecord): WorkPackageResult {
  const phaseEnvelopes = pkg.nodeIds.map((id) => state.nodes[id]?.lastHandoff).filter((e): e is HandoffEnvelope => Boolean(e));
  const winId = pkg.joinPolicy === "any"
    ? pkg.terminalNodeIds.find((id) => state.nodes[id]?.status === "succeeded")
    : undefined;
  const termId = winId ?? pkg.terminalNodeIds.at(-1) ?? pkg.nodeIds.at(-1) ?? "";
  if (pkg.status === "completed") {
    const env = state.nodes[termId]?.lastHandoff ?? phaseEnvelopes.at(-1) ?? null;
    return {
      ok: true, status: "completed", workPackageId: pkg.id,
      receiptId: pkg.receiptId ?? mintWorkPackageReceiptId(pkg.id, env?.id),
      workPackageNodeIds: [...pkg.nodeIds], terminalNodeId: termId, envelope: env, phaseEnvelopes,
    };
  }
  const ev = evaluateWorkPackageStatus(state, pkg), badId = ev.waitingNodeId ?? ev.badNodeId;
  const st = badId ? (state.nodes[badId]?.status ?? pkg.status) : (pkg.status === "active" ? state.status : pkg.status);
  const err = (badId ? (state.nodes[badId]?.lastError ?? state.nodes[badId]?.lastHandoff?.summary) : state.reason)
    ?? `Work package "${pkg.id}" ended with status "${st}".`;
  return {
    ok: false, status: st, workPackageId: pkg.id, workPackageNodeIds: [...pkg.nodeIds], terminalNodeId: termId,
    envelope: (badId ? state.nodes[badId]?.lastHandoff : null) ?? phaseEnvelopes.at(-1) ?? null, phaseEnvelopes, error: err,
  };
}

function writableTasksMayOverlap(tasks: readonly { role: RoleSpec; writableScope?: readonly string[] }[]): boolean {
  const writable = tasks.filter((t) => !isRoleReadOnly(t.role));
  for (let i = 0; i < writable.length; i++) {
    for (let j = i + 1; j < writable.length; j++) {
      const a = resolveEffectiveWritableScope(writable[i]!.role, writable[i]!.writableScope);
      const b = resolveEffectiveWritableScope(writable[j]!.role, writable[j]!.writableScope);
      if (globScopesMayOverlap(a, b)) return true;
    }
  }
  return false;
}

function delegationDepthError(state: FlowMachineState, requester: string): string | undefined {
  const node = state.spec.nodes.find(n => n.id === requester);
  if (node && (isWorkPackageNodeSpec(node) || node.spawnedByNodeId)) {
    return `Local swarm nesting depth limit (${MAX_LOCAL_SWARM_DEPTH}) reached: spawned subagents cannot recursively spawn subagents.`;
  }
}

function requesterRole(state: FlowMachineState, id: string) {
  const node = state.spec.nodes.find(n => n.id === id);
  const role = node?.role && state.roleSnapshots?.[node.role];
  if (!role || !node) return { ok: false as const, reason: "Cannot establish the parent role from the Flow checkpoint." };
  return resolveNodeEffectiveRole(role, node);
}

export function createWorkPackageCoordinator(input: {
  flowId: string; store: EnhanceStore; getState: () => FlowMachineState; isLoopEnded: () => boolean;
  isGitRepo?: () => boolean; hasFlowSandbox?: () => boolean; abortNode?: (nodeId: string) => void;
  enqueuePatch: (req: {
    patch: FlowGraphPatch; patchRoles?: ReadonlyMap<string, RoleSpec>; parkedNodeIds?: ReadonlySet<string>;
    onValidatedDraft?: (draft: FlowMachineState, addedNodeIds: string[], nextSpec: FlowMachineState["spec"]) => void;
  }) => Promise<LivePatchResult>;
}) {
  const waiters = new Map<string, Array<(res: WorkPackageResult) => void>>();
  const settle = (flowEnded = false): void => {
    const state = input.getState();
    syncWorkPackagesOnState(state, new Date().toISOString(), input.abortNode);
    for (const [pkgId, cbs] of [...waiters.entries()]) {
      const pkg = state.workPackages?.[pkgId];
      if (!pkg) {
        waiters.delete(pkgId);
        for (const cb of cbs) {
          cb({
            ok: false, status: state.status, workPackageId: pkgId, workPackageNodeIds: [], terminalNodeId: "",
            envelope: null, phaseEnvelopes: [], error: `Work package "${pkgId}" missing from state.`,
          });
        }
        continue;
      }
      const flowStopped = flowEnded || TERMINAL_FLOW.has(state.status)
        || state.status === "interrupted" || state.status === "waiting_input";
      if (!SETTLED_WP.has(pkg.status) && !flowStopped) continue;
      waiters.delete(pkgId);
      const res = buildSettledResult(state, pkg);
      for (const cb of cbs) cb(res);
    }
  };
  const delegate: WorkPackageDelegateFn = async (req) => {
    const state = input.getState();
    if (input.isLoopEnded() || TERMINAL_FLOW.has(state.status)) {
      return {
        ok: false, status: state.status, workPackageNodeIds: [], terminalNodeId: "",
        envelope: null, phaseEnvelopes: [], error: `Flow "${input.flowId}" is no longer active.`,
      };
    }
    const depthError = delegationDepthError(state, req.requesterNodeId);
    if (depthError) return {
      ok: false, status: "depth_exceeded", workPackageNodeIds: [], terminalNodeId: "",
      envelope: null, phaseEnvelopes: [], error: depthError,
    };
    const reqKey = req.requestKey?.trim() || undefined;
    if (reqKey) {
      const dup = Object.values(state.workPackages ?? {}).find(
        (p) => p.requesterNodeId === req.requesterNodeId && p.requestKey === reqKey,
      );
      if (dup) {
        return SETTLED_WP.has(dup.status)
          ? buildSettledResult(state, dup)
          : await new Promise<WorkPackageResult>((resolve) => {
              waiters.set(dup.id, [...(waiters.get(dup.id) ?? []), resolve]);
              settle();
            });
      }
    }
    const replacesId = req.replacesPackageId?.trim() || undefined;
    if (replacesId) {
      const oldPkg = state.workPackages?.[replacesId];
      if (!oldPkg || (oldPkg.status !== "blocked" && oldPkg.status !== "failed") || oldPkg.replacedByPackageId) {
        return {
          ok: false, status: "invalid_replacement", workPackageNodeIds: [], terminalNodeId: "",
          envelope: null, phaseEnvelopes: [],
          error: `replacesPackageId "${replacesId}" does not reference an unresolved blocked/failed work package.`,
        };
      }
    }
    const parent = requesterRole(state, req.requesterNodeId);
    const target = state.roleSnapshots?.[req.targetRole.id] ?? req.targetRole;
    const scope = parent.ok ? resolveDelegatedScope(parent.role, target) : parent;
    if (!scope.ok) {
      return {
        ok: false, status: "scope_rejected", workPackageNodeIds: [], terminalNodeId: "",
        envelope: null, phaseEnvelopes: [], error: scope.reason,
      };
    }
    const seq = nextWpSequence(state);
    const slug = req.targetRole.id.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 24) || "role";
    const rootId = `wp-${seq}-${slug}`;
    const patchRes = await input.enqueuePatch({
      patch: {
        addNodes: [{
          id: rootId, kind: "role", role: req.targetRole.id, dependsOn: [],
          workPackageId: rootId, spawnedByNodeId: req.requesterNodeId,
          writableScope: scope.writableScope, lockedProtected: scope.lockedProtected,
          brief: { owns: req.brief, acceptance: [...(req.acceptance ?? [])] },
        }],
      },
      patchRoles: new Map([[req.targetRole.id, req.targetRole]]),
      parkedNodeIds: new Set([req.requesterNodeId]),
      onValidatedDraft: (draft, addedIds, nextSpec) => {
        const nodeIds = addedIds.length > 0 ? addedIds : [rootId];
        for (const n of nextSpec.nodes) {
          if (nodeIds.includes(n.id)) { n.workPackageId = rootId; n.spawnedByNodeId = req.requesterNodeId; }
        }
        for (const n of draft.spec.nodes) {
          if (nodeIds.includes(n.id)) { n.workPackageId = rootId; n.spawnedByNodeId = req.requesterNodeId; }
        }
        const termIds = nodeIds.filter(
          (id) => !nodeIds.some((other) => nextSpec.nodes.find((n) => n.id === other)?.dependsOn.includes(id)),
        );
        draft.nextWorkPackageSeq = Math.max(draft.nextWorkPackageSeq ?? 0, seq);
        draft.workPackages = {
          ...(draft.workPackages ?? {}),
          [rootId]: {
            id: rootId, requesterNodeId: req.requesterNodeId, targetRoleId: req.targetRole.id,
            ...(reqKey ? { requestKey: reqKey } : {}), ...(replacesId ? { replacesPackageId: replacesId } : {}),
            brief: req.brief, ...(req.acceptance?.length ? { acceptance: [...req.acceptance] } : {}),
            nodeIds, terminalNodeIds: termIds.length > 0 ? termIds : nodeIds.slice(-1),
            initialHandoffId: req.upstreamHandoff.id, initialHandoff: req.upstreamHandoff,
            status: "active", createdAt: new Date().toISOString(),
          },
        };
        const reqRt = draft.nodes[req.requesterNodeId];
        if (reqRt) {
          reqRt.parkedWorkPackageIds = [...new Set([...(reqRt.parkedWorkPackageIds ?? []), rootId])];
          reqRt.parkedForWorkPackage = true;
        }
      },
    });
    if (!patchRes.patched) {
      return {
        ok: false, status: "patch_rejected", workPackageNodeIds: [], terminalNodeId: "",
        envelope: null, phaseEnvelopes: [], error: patchRes.error,
      };
    }
    return await new Promise<WorkPackageResult>((resolve) => {
      waiters.set(rootId, [...(waiters.get(rootId) ?? []), resolve]);
      settle();
    });
  };

  const delegateBatch: SubagentBatchDelegateFn = async (req): Promise<SubagentBatchResult> => {
    const state = input.getState();
    const fail = (status: string, error: string): SubagentBatchResult => ({
      ok: false, status, joinPolicy: req.join, workPackageNodeIds: [], results: [], phaseEnvelopes: [], error,
    });
    if (input.isLoopEnded() || TERMINAL_FLOW.has(state.status)) {
      return fail(state.status, `Flow "${input.flowId}" is no longer active.`);
    }
    if (req.tasks.length < 1 || req.tasks.length > MAX_LOCAL_SWARM_FANOUT) {
      return fail("fanout_exceeded", `Local swarm fanout must be 1..${MAX_LOCAL_SWARM_FANOUT} tasks (got ${req.tasks.length}).`);
    }
    const depthError = delegationDepthError(state, req.requesterNodeId);
    if (depthError) return fail("depth_exceeded", depthError);
    if (req.join === "judge" && (!req.judgeRole || !isRoleReadOnly(req.judgeRole))) {
      return fail("invalid_judge", 'join="judge" requires a read-only judgeRole.');
    }
    const seq = nextWpSequence(state);
    const batchId = `wp-${seq}-batch`;
    const parent = requesterRole(state, req.requesterNodeId);
    if (!parent.ok) return fail("invalid_requester", parent.reason);
    const scopedTasks = [];
    for (const task of req.tasks) {
      const role = state.roleSnapshots?.[task.role.id] ?? task.role;
      const scope = resolveDelegatedScope(parent.role, role, task.writableScope);
      if (!scope.ok) return fail("scope_rejected", scope.reason);
      scopedTasks.push({ ...task, role, writableScope: scope.writableScope, lockedProtected: scope.lockedProtected });
    }
    const overlap = writableTasksMayOverlap(scopedTasks);
    if (req.join === "any" && overlap) {
      return fail(
        "write_collision",
        'join="any" does not permit overlapping writable subagents; narrow writableScope, use read-only roles, or use join="all"/"judge".',
      );
    }
    const gitOk = Boolean(input.isGitRepo?.())
      && !Boolean(input.hasFlowSandbox?.())
      && state.spec.policies.workspaceStrategy === "auto_worktree";
    const useParallelWorktree = overlap
      && gitOk
      && req.join !== "any"
      && scopedTasks.every((t) => isRoleReadOnly(t.role) || t.isolatedWorktree !== false);

    const addNodes: FlowNodeSpec[] = [];
    const patchRoles = new Map<string, RoleSpec>();
    const taskChildIds: string[] = [];
    const writableChildIds: string[] = [];
    let prevSerialWritableId: string | null = null;

    scopedTasks.forEach((task, idx) => {
      const slug = task.role.id.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 18) || "role";
      const childId = `wp-${seq}-${idx + 1}-${slug}`;
      const isWritable = resolveEffectiveWritableScope(task.role, task.writableScope)?.length !== 0;
      const dependsOn: string[] = [];
      let workspace: "inherit" | "worktree" = "inherit";
      if (isWritable && overlap) {
        if (useParallelWorktree) {
          workspace = "worktree";
        } else {
          if (prevSerialWritableId) dependsOn.push(prevSerialWritableId);
          prevSerialWritableId = childId;
        }
      }
      if (isWritable) writableChildIds.push(childId);
      taskChildIds.push(childId);
      patchRoles.set(task.role.id, task.role);
      addNodes.push({
        id: childId, kind: "role", role: task.role.id, dependsOn, workspace, sessionMode: "fresh",
        workPackageId: batchId, spawnedByNodeId: req.requesterNodeId,
        ...(task.writableScope ? { writableScope: [...task.writableScope] } : {}),
        ...(task.lockedProtected.length ? { lockedProtected: task.lockedProtected } : {}),
        brief: { owns: task.brief, acceptance: [...(task.acceptance ?? [])] },
      });
    });

    let mergeNodeId: string | undefined;
    if (useParallelWorktree && writableChildIds.length > 1) {
      mergeNodeId = `${batchId}-merge`;
      addNodes.push({
        id: mergeNodeId, kind: "merge", dependsOn: [...writableChildIds],
        workPackageId: batchId, spawnedByNodeId: req.requesterNodeId,
        merge: { sourceNodeIds: [...writableChildIds], landingMode: req.join === "judge" ? "branch_preview" : "apply" },
      });
    }

    let judgeNodeId: string | undefined;
    if (req.join === "judge" && req.judgeRole) {
      judgeNodeId = `${batchId}-judge`;
      patchRoles.set(req.judgeRole.id, req.judgeRole);
      const judgeDeps = mergeNodeId
        ? [mergeNodeId, ...taskChildIds.filter((id) => !writableChildIds.includes(id))]
        : [...taskChildIds];
      addNodes.push({
        id: judgeNodeId, kind: "role", role: req.judgeRole.id, dependsOn: judgeDeps,
        writableScope: [], lockedProtected: [...(parent.role.permissions.protected ?? [])],
        workspace: "inherit", sessionMode: "fresh", workPackageId: batchId, spawnedByNodeId: req.requesterNodeId,
        brief: {
          owns: "Compare all upstream subagent branch outputs with evidence and synthesize or select the best verified result.",
          acceptance: ["Compare all upstream subagent results and declare the recommended verified outcome."],
        },
      });
    }

    const patchRes = await input.enqueuePatch({
      patch: { addNodes },
      patchRoles,
      parkedNodeIds: new Set([req.requesterNodeId]),
      onValidatedDraft: (draft, addedIds, nextSpec) => {
        const nodeIds = addedIds.length > 0 ? addedIds : addNodes.map((n) => n.id);
        for (const n of nextSpec.nodes) {
          if (nodeIds.includes(n.id)) { n.workPackageId = batchId; n.spawnedByNodeId = req.requesterNodeId; }
        }
        for (const n of draft.spec.nodes) {
          if (nodeIds.includes(n.id)) { n.workPackageId = batchId; n.spawnedByNodeId = req.requesterNodeId; }
        }
        const termIds = judgeNodeId
          ? [judgeNodeId]
          : nodeIds.filter(
              (id) => !nodeIds.some((other) => nextSpec.nodes.find((n) => n.id === other)?.dependsOn.includes(id)),
            );
        const neededConcurrency = Math.min(8, Math.max(nextSpec.policies.maxConcurrency, req.tasks.length));
        nextSpec.policies = { ...nextSpec.policies, maxConcurrency: neededConcurrency };
        draft.spec.policies = { ...draft.spec.policies, maxConcurrency: neededConcurrency };
        draft.nextWorkPackageSeq = Math.max(draft.nextWorkPackageSeq ?? 0, seq);
        draft.workPackages = {
          ...(draft.workPackages ?? {}),
          [batchId]: {
            id: batchId, requesterNodeId: req.requesterNodeId,
            targetRoleId: req.tasks.map((t) => t.role.id).join(","),
            joinPolicy: req.join, brief: req.tasks.map((t) => t.brief).join(" | "),
            nodeIds, terminalNodeIds: termIds.length > 0 ? termIds : nodeIds.slice(-1),
            initialHandoffId: req.upstreamHandoff.id, initialHandoff: req.upstreamHandoff,
            status: "active", createdAt: new Date().toISOString(),
          },
        };
        const reqRt = draft.nodes[req.requesterNodeId];
        if (reqRt) {
          reqRt.parkedWorkPackageIds = [...new Set([...(reqRt.parkedWorkPackageIds ?? []), batchId])];
          reqRt.parkedForWorkPackage = true;
        }
      },
    });
    if (!patchRes.patched) return fail("patch_rejected", patchRes.error ?? "Failed to patch local swarm batch.");
    const wpRes = await new Promise<WorkPackageResult>((resolve) => {
      waiters.set(batchId, [...(waiters.get(batchId) ?? []), resolve]);
      settle();
    });
    const finalState = input.getState();
    const results: SubagentBatchItemOutcome[] = taskChildIds.map((childId, idx) => {
      const grouped = finalState.spec.nodes.filter((n) => n.parentGroupId === childId);
      const effectiveId = grouped.length > 0 ? grouped.at(-1)!.id : childId;
      const rt = finalState.nodes[effectiveId];
      return {
        nodeId: effectiveId, roleId: req.tasks[idx]!.role.id,
        status: rt?.status ?? "unknown", envelope: rt?.lastHandoff ?? null,
      };
    });
    const judgeEnvelope = judgeNodeId ? (finalState.nodes[judgeNodeId]?.lastHandoff ?? null) : undefined;
    return {
      ok: wpRes.ok, status: wpRes.status, batchId, ...(wpRes.receiptId ? { receiptId: wpRes.receiptId } : {}),
      joinPolicy: req.join, workPackageNodeIds: wpRes.workPackageNodeIds, results,
      ...(judgeNodeId ? { judgeEnvelope } : {}), phaseEnvelopes: wpRes.phaseEnvelopes,
      ...(wpRes.error ? { error: wpRes.error } : {}),
    };
  };

  const getInitialHandoff = (nodeId: string, parentGroupId?: string): HandoffEnvelope | undefined => {
    const pkg = findWorkPackageForNode(input.getState(), nodeId, parentGroupId);
    return !pkg
      ? undefined
      : (pkg.initialHandoff
        ?? (pkg.initialHandoffId && !input.store.isClosed() ? (input.store.getHandoff(pkg.initialHandoffId) ?? undefined) : undefined));
  };
  return { delegate, delegateBatch, settle, getInitialHandoff };
}
