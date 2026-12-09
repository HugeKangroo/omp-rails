import { compileDelegatedAuthority, compileRoleAuthority, isConfigIntegrityPath } from "../core/authority.ts";
import { resolveSoloHarnessSpec } from "../core/solo-harness.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AuthorizationPause } from "../core/graph-types.ts";
import { canRoleDelegateTo, extractWriteTargetPaths, isRoleReadOnly, WRITE_TOOLS } from "../core/policy.ts";
import { recordDiagnostic } from "../core/diagnostics.ts";
import { modelSettingsReader } from "./host-adapter.ts";
import { assessWarmModelSwitch } from "./flow-payload.ts";
import { modelSupportsVision, resolveModelSpec } from "../core/settings.ts";
import type { ConsultationRecord, EnhanceSettings, HandoffEnvelope, InspectedArtifactRef, RoleSpec } from "../core/types.ts";
import { AUTH_PAUSE_OPTIONS } from "../flow/auth-pause.ts";
import { selectBlindCriticRole } from "../flow/blind-critique.ts";
import { appendDecisionTrailRow } from "../flow/decision-trail.ts";
import { executeFlowGraph } from "../flow/executor.ts";
import { compileLinearChain, validateFlowGraph } from "../flow/graph.ts";
import { BoundaryViolationError } from "../flow/handoff.ts";
import type { RoleSessionRunner, SubagentBatchTaskSpec, WorkPackageResult } from "../flow/orchestrator.ts";
import { mintWorkPackageReceiptId } from "../flow/work-packages.ts";
import { type ActiveTurnBindings, captureConsultationSourceArtifacts, formatResolvedModelLabel, type WarmSessionHandle } from "./session-pool.ts";
import { schemaKit } from "./tools.ts";

export async function resolveForwardedHostTools(input: {
  pi: any; hostCtx?: any; execCwd?: string; allowedTools: readonly string[]; providedNames: ReadonlySet<string>;
}): Promise<{ tools: any[]; unavailableExpected: string[] }> {
  const { pi, hostCtx, execCwd, allowedTools, providedNames } = input;
  const allHost: any[] = Array.isArray(pi?.getAllTools?.()) ? pi.getAllTools() : [];
  const builtins = new Set<string>(Object.keys(pi?.pi?.BUILTIN_TOOLS ?? {}));
  const allowedSet = new Set(allowedTools);
  const hostCwd = typeof hostCtx?.cwd === "string" && hostCtx.cwd.trim() ? path.resolve(hostCtx.cwd) : null;
  const isolatedWorktree = Boolean(execCwd && hostCwd && path.resolve(execCwd) !== hostCwd);
  const tools: any[] = [], loaded = new Set<string>(), expected = new Set<string>();
  for (const raw of allHost) {
    if (!raw || typeof raw !== "object" || typeof raw.name !== "string") continue;
    const name = raw.name;
    if (!allowedSet.has(name) || providedNames.has(name) || builtins.has(name) || name.startsWith("mcp_")) continue;
    const src = raw.sourceInfo?.source, srcPath = typeof raw.sourceInfo?.path === "string" ? raw.sourceInfo.path : "";
    if (!(src === "extension" || src === "custom" || typeof raw.execute === "function" || (srcPath && !srcPath.startsWith("<builtin")))) continue;
    expected.add(name);
    if (typeof raw.execute === "function") { tools.push(raw); loaded.add(name); continue; }
    if (typeof hostCtx?.invokeTool === "function") {
      // Never forward non-readonly hostCtx.invokeTool proxies into an isolated worktree:
      // hostCtx executes against the main workspace cwd, which would silently bypass worktree isolation.
      const explicitlyReadOnly = (raw.readOnlyHint === true || raw.annotations?.readOnlyHint === true)
        && raw.destructiveHint !== true && raw.annotations?.destructiveHint !== true;
      if (isolatedWorktree && !explicitlyReadOnly) continue;
      tools.push({
        name, label: raw.label ?? name, description: raw.description ?? name,
        parameters: raw.parameters ?? { type: "object", properties: {} },
        ...(raw.readOnlyHint !== undefined ? { readOnlyHint: raw.readOnlyHint } : {}),
        ...(raw.destructiveHint !== undefined ? { destructiveHint: raw.destructiveHint } : {}),
        ...(raw.annotations ? { annotations: raw.annotations } : {}),
        async execute(_id: string, params: unknown) { return await hostCtx.invokeTool(name, params ?? {}); },
      });
      loaded.add(name);
    }
  }
  return { tools, unavailableExpected: [...expected].filter((n) => !loaded.has(n)) };
}

export function inspectChildRuntimeTools(session: any): string[] | null {
  const fromActive = typeof session?.getActiveToolNames === "function" ? session.getActiveToolNames() : null;
  if (Array.isArray(fromActive) && fromActive.length > 0) return fromActive.filter((n): n is string => typeof n === "string");
  const fromAgent = Array.isArray(session?.agent?.state?.tools) ? session.agent.state.tools.map((t: any) => t?.name).filter((n: unknown): n is string => typeof n === "string") : null;
  return fromAgent && fromAgent.length > 0 ? fromAgent : null;
}

export async function executeDelegatedWorkPackage(input: {
  cur: ActiveTurnBindings; targetRole: RoleSpec; envelope: HandoffEnvelope;
  acceptance?: readonly string[]; requestKey?: string; replacesPackageId?: string; fallbackRunner: RoleSessionRunner;
}): Promise<{ payload: Record<string, unknown>; isError: boolean }> {
  const { cur, targetRole, envelope, acceptance, requestKey, replacesPackageId, fallbackRunner } = input;
  const sourceArtifacts = captureConsultationSourceArtifacts(cur.stepCtx.cwd, envelope.artifacts);
  const brief = envelope.summary;
  let wpRes: WorkPackageResult;

  if (cur.stepCtx.delegateWorkPackage && cur.stepCtx.nodeId) {
    wpRes = await cur.stepCtx.delegateWorkPackage({
      requesterNodeId: cur.stepCtx.nodeId, targetRole, brief, ...(acceptance?.length ? { acceptance } : {}),
      ...(requestKey?.trim() ? { requestKey: requestKey.trim() } : {}), ...(replacesPackageId?.trim() ? { replacesPackageId: replacesPackageId.trim() } : {}),
      upstreamHandoff: envelope, signal: cur.stepCtx.signal,
    });
  } else {
    const rolesMap = new Map<string, RoleSpec>([[targetRole.id, targetRole]]);
    const spec = compileLinearChain([targetRole], brief, { maxRepairRounds: 1 });
    if (acceptance?.length) {
      for (const n of spec.nodes) {
        if (n.kind === "role") n.brief = { owns: typeof n.brief === "string" ? n.brief : (n.brief?.owns ?? brief), acceptance: [...acceptance] };
      }
    }
    const validation = validateFlowGraph({ spec, roles: rolesMap, isGitRepo: false });
    if (!validation.ok) {
      wpRes = { ok: false, status: "invalid_graph", workPackageNodeIds: [], terminalNodeId: "", envelope: null, phaseEnvelopes: [], error: validation.issues.map((i) => i.message).join(" | ") };
    } else {
      const wpFlowId = cur.stepCtx.flowId ?? `wp-${Date.now().toString(36)}`;
      const sub = await executeFlowGraph({
        cwd: cur.stepCtx.cwd, store: cur.stepCtx.store, flowId: wpFlowId,
        mandate: cur.stepCtx.mandate, spec, validation, roles: rolesMap, runner: fallbackRunner,
        initialHandoff: envelope, userSteers: cur.stepCtx.userSteers, observer: cur.stepCtx.observer,
        supervisor: cur.stepCtx.supervisor, signal: cur.stepCtx.signal,
      });
      const nodeIds = sub.finalState.nodeOrder;
      const phaseEnvelopes = nodeIds.map((id) => sub.finalState.nodes[id]?.lastHandoff).filter((e): e is HandoffEnvelope => Boolean(e));
      const env = sub.finalEnvelope ?? phaseEnvelopes.at(-1) ?? null;
      wpRes = {
        ok: sub.status === "completed", status: sub.status, workPackageId: wpFlowId,
        ...(sub.status === "completed" ? { receiptId: mintWorkPackageReceiptId(wpFlowId, env?.id) } : {}),
        workPackageNodeIds: nodeIds, terminalNodeId: nodeIds.at(-1) ?? targetRole.id, envelope: env,
        phaseEnvelopes, ...(sub.reason ? { error: sub.reason } : {}),
      };
    }
  }

  const inspectedMap = new Map<string, InspectedArtifactRef>();
  for (const env of wpRes.phaseEnvelopes) for (const a of env.artifacts) inspectedMap.set(a.path, { path: a.path, sha256: a.sha256 });
  const obs = wpRes.phaseEnvelopes.flatMap((e) => [e.summary, ...e.verifiedFacts.map((f) => `${f.claim} [${f.evidenceRef}]`)].filter(Boolean));
  const checks = wpRes.phaseEnvelopes.flatMap((e) => e.verificationScope?.checks ?? []);
  const uncovered = [...new Set(wpRes.phaseEnvelopes.flatMap((e) => [...(e.verificationScope?.unchecked ?? []), ...(e.verificationScope?.environmentGaps ?? [])]).map((s) => s.trim()).filter(Boolean))];
  const workPackageId = wpRes.workPackageId;
  const receiptId = wpRes.receiptId ?? (wpRes.ok ? mintWorkPackageReceiptId(workPackageId ?? targetRole.id, wpRes.envelope?.id) : undefined);
  const rec: ConsultationRecord = {
    targetRole: targetRole.id, ...(wpRes.envelope?.id ? { handoffId: wpRes.envelope.id } : {}),
    ...(workPackageId ? { workPackageId } : {}), ...(replacesPackageId?.trim() ? { replacesPackageId: replacesPackageId.trim() } : {}),
    ...(receiptId ? { receiptId } : {}),
    verdict: wpRes.ok ? (wpRes.envelope?.verdict ?? "ready") : (wpRes.envelope?.verdict ?? "blocked"),
    inspectedPaths: [...inspectedMap.keys()].sort(),
    ...(inspectedMap.size > 0 ? { inspectedFiles: [...inspectedMap.values()].sort((a, b) => a.path.localeCompare(b.path)) } : {}),
    ...(sourceArtifacts.length > 0 ? { sourceArtifacts: [...sourceArtifacts] } : {}),
    ...(obs.length > 0 ? { observations: obs.slice(0, 12) } : {}),
    ...(uncovered.length > 0 ? { uncoveredItems: uncovered } : {}),
    ...(checks.length > 0 ? { verificationChecks: checks } : {}),
    returnedAt: new Date().toISOString(),
  };
  cur.consultations.push(rec);
  if (cur.stepCtx.flowId && !cur.stepCtx.store.isClosed()) {
    try {
      const artNote = rec.inspectedPaths.length ? ` artifacts=[${rec.inspectedPaths.slice(0, 6).join(", ")}]` : "";
      cur.stepCtx.store.appendFlowBoardEvent(cur.stepCtx.flowId, {
        nodeId: cur.stepCtx.nodeId ?? null, kind: "finding", speaker: "host", target: "all",
        text: `[Host WorkPackage Receipt ${receiptId ?? "unverified"}] pkg=${workPackageId ?? targetRole.id} role=${targetRole.id} status=${wpRes.status} verdict=${rec.verdict}${artNote}`,
        metadata: { ...(receiptId ? { receiptId } : {}), ...(workPackageId ? { workPackageId } : {}), ...(replacesPackageId?.trim() ? { replacesPackageId: replacesPackageId.trim() } : {}), targetRole: targetRole.id, status: wpRes.status, verdict: rec.verdict, ...(wpRes.envelope?.id ? { handoffId: wpRes.envelope.id } : {}) },
      });
    } catch (error) { recordDiagnostic("delegation:board", "WorkPackage receipt board append failed", { cwd: cur.stepCtx.cwd, error }); }
  }
  return {
    isError: !wpRes.ok,
    payload: {
      handoff: envelope,
      delegated: { ok: wpRes.ok, status: wpRes.status, ...(workPackageId ? { workPackageId } : {}), ...(receiptId ? { receiptId } : {}), envelope: wpRes.envelope, phaseEnvelopes: wpRes.phaseEnvelopes, consultationOnly: false, workflowGatesBypassed: false, ...(wpRes.error ? { error: wpRes.error } : {}) },
      consultation: rec, ...(workPackageId ? { workPackageId } : {}), ...(receiptId ? { receiptId } : {}),
      workPackageNodeIds: wpRes.workPackageNodeIds, terminalNodeId: wpRes.terminalNodeId,
      consultationOnly: false, deliveryScope: "work_package", workflowGatesBypassed: false,
    },
  };
}

export async function executeSpawnSubagentsBatch(input: {
  cur: ActiveTurnBindings;
  roles?: ReadonlyMap<string, RoleSpec>;
  consultationDepth: number;
  params: {
    tasks?: Array<{
      role?: unknown;
      brief?: unknown;
      acceptance?: unknown;
      writableScope?: unknown;
      isolatedWorktree?: unknown;
    }>;
    join?: unknown;
    judgeRole?: unknown;
    requestKey?: unknown;
  };
}): Promise<{ payload: Record<string, unknown>; isError: boolean }> {
  const { cur, roles, consultationDepth, params } = input;
  const errOut = (error: string) => ({ isError: true, payload: { ok: false, error } });
  const { localSwarm } = resolveSoloHarnessSpec(cur.stepCtx.role);
  if (!localSwarm.enabled) return errOut("This specialist cannot spawn a local swarm.");
  if (params.requestKey !== undefined && (typeof params.requestKey !== "string" || !params.requestKey.trim())) {
    return errOut("requestKey must be a non-empty string.");
  }
  if (consultationDepth >= localSwarm.maxNestingDepth || cur.stepCtx.nodeId?.startsWith("wp-")) {
    return errOut(`Local swarm depth limit (${localSwarm.maxNestingDepth}) reached: spawned subagents cannot spawn further subagents.`);
  }
  if (!cur.stepCtx.delegateSubagentBatch || !cur.stepCtx.nodeId) {
    return errOut("Local swarm batch spawning is only available inside an active Flow stage.");
  }
  const rawTasks = Array.isArray(params.tasks) ? params.tasks : [];
  if (rawTasks.length < 1 || rawTasks.length > localSwarm.maxFanout) {
    return errOut(`tasks must contain 1..${localSwarm.maxFanout} subagent items (got ${rawTasks.length}).`);
  }
  const rawJoin = typeof params.join === "string" ? params.join.trim().toLowerCase() : "all";
  const join = localSwarm.joinPolicies.find(policy => policy === rawJoin);
  if (!join) return errOut("Unsupported local join policy.");

  const tasks: SubagentBatchTaskSpec[] = [];
  for (let i = 0; i < rawTasks.length; i++) {
    const item = rawTasks[i];
    const roleId = typeof item?.role === "string" ? item.role.trim() : "";
    const brief = typeof item?.brief === "string" ? item.brief.trim() : "";
    if (!roleId) return errOut(`tasks[${i}].role is required.`);
    if (!brief) return errOut(`tasks[${i}].brief must be a non-empty task description.`);
    const targetRole = roles?.get(roleId) ?? (roleId === cur.stepCtx.role.id ? cur.stepCtx.role : undefined);
    const acceptance = Array.isArray(item?.acceptance)
      ? item.acceptance.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : undefined;
    const rawScope = item?.writableScope;
    if (rawScope !== undefined && (!Array.isArray(rawScope) || !rawScope.every(v => typeof v === "string" && v.trim()))) {
      return errOut(`tasks[${i}].writableScope must be an array of non-empty globs.`);
    }
    const compiled = compileDelegatedAuthority(cur.stepCtx.role, targetRole, {
      allowSameRoleFork: localSwarm.allowSameRoleFork,
      requestedWritableScope: rawScope,
    });
    if (!compiled.ok) return errOut(`tasks[${i}] role "${roleId}" rejected: ${compiled.reason}`);
    const writableScope = compiled.writableScope;
    tasks.push({
      role: targetRole!,
      brief,
      ...(acceptance?.length ? { acceptance } : {}),
      ...(writableScope ? { writableScope } : {}),
      ...(typeof item?.isolatedWorktree === "boolean" ? { isolatedWorktree: item.isolatedWorktree } : {}),
    });
  }

  let judgeRole: RoleSpec | undefined;
  if (join === "judge") {
    const excluded = new Set(tasks.map(t => t.role.id));
    const requestedJudge = typeof params.judgeRole === "string" ? params.judgeRole.trim() : "";
    if (requestedJudge) {
      const candidate = roles?.get(requestedJudge);
      if (excluded.has(requestedJudge)) return errOut("The judge cannot also be a candidate.");
      if (!candidate || !isRoleReadOnly(candidate)) {
        return errOut(`judgeRole "${requestedJudge}" must be an existing read-only role.`);
      }
      judgeRole = candidate;
    } else {
      const picked = selectBlindCriticRole(roles ?? new Map(), cur.stepCtx.role.id, excluded);
      judgeRole = picked ? (roles?.get(picked.id) ?? picked) : undefined;
      if (!judgeRole) return errOut('join="judge" could not resolve a read-only judge role.');
    }
  }

  const upstreamHandoff: HandoffEnvelope = {
    id: `ho-swarm-${randomUUID()}`,
    mandateId: cur.stepCtx.mandate.id,
    mandateRev: cur.stepCtx.mandate.rev,
    parentHandoffId: cur.stepCtx.upstreamHandoff?.id ?? null,
    fromRole: cur.stepCtx.role.id,
    toTarget: tasks.map((t) => t.role.id).join(","),
    verdict: "ready",
    summary: `Local swarm batch (${join}, ${tasks.length} subagents): ${tasks.map((t) => `[${t.role.id}] ${t.brief}`).join("; ")}`,
    artifacts: [],
    verifiedFacts: [],
    openRisks: [],
    feedbackForUpstream: null,
    observedUsage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    createdAt: new Date().toISOString(),
  };

  const batchRes = await cur.stepCtx.delegateSubagentBatch({
    requestKey: typeof params.requestKey === "string" ? params.requestKey.trim() : undefined,
    requesterNodeId: cur.stepCtx.nodeId,
    tasks,
    join,
    ...(judgeRole ? { judgeRole } : {}),
    upstreamHandoff,
    signal: cur.stepCtx.signal,
  });

  const inspectedMap = new Map<string, InspectedArtifactRef>();
  for (const env of batchRes.phaseEnvelopes) {
    for (const a of env.artifacts) inspectedMap.set(a.path, { path: a.path, sha256: a.sha256 });
  }
  const obs = batchRes.phaseEnvelopes.flatMap((e) =>
    [e.summary, ...e.verifiedFacts.map((f) => `${f.claim} [${f.evidenceRef}]`)].filter(Boolean),
  );
  const rec: ConsultationRecord = {
    targetRole: tasks.map((t) => t.role.id).join(","),
    ...(batchRes.batchId ? { workPackageId: batchRes.batchId } : {}),
    ...(batchRes.receiptId ? { receiptId: batchRes.receiptId } : {}),
    ...(batchRes.judgeEnvelope?.id ? { handoffId: batchRes.judgeEnvelope.id } : {}),
    verdict: batchRes.ok ? (batchRes.judgeEnvelope?.verdict ?? "ready") : "blocked",
    inspectedPaths: [...inspectedMap.keys()].sort(),
    ...(inspectedMap.size > 0
      ? { inspectedFiles: [...inspectedMap.values()].sort((a, b) => a.path.localeCompare(b.path)) }
      : {}),
    ...(obs.length > 0 ? { observations: obs.slice(0, 12) } : {}),
    returnedAt: new Date().toISOString(),
  };
  const replay = batchRes.receiptId && cur.consultations.some(c => c.receiptId === batchRes.receiptId);
  if (!replay) cur.consultations.push(rec);

  if (!replay && cur.stepCtx.flowId && !cur.stepCtx.store.isClosed()) {
    try {
      const rolesStr = tasks.map((t) => t.role.id).join(",");
      cur.stepCtx.store.appendFlowBoardEvent(cur.stepCtx.flowId, {
        nodeId: cur.stepCtx.nodeId,
        kind: "finding",
        speaker: "host",
        target: cur.stepCtx.role.id,
        text: `[Host LocalSwarm Receipt ${batchRes.receiptId ?? "unverified"}] batch=${batchRes.batchId ?? "batch"} join=${join} roles=[${rolesStr}] status=${batchRes.status}`,
        metadata: {
          ...(batchRes.batchId ? { workPackageId: batchRes.batchId } : {}),
          ...(batchRes.receiptId ? { receiptId: batchRes.receiptId } : {}),
          join,
          status: batchRes.status,
          childNodeIds: batchRes.workPackageNodeIds,
        },
      });
    } catch (error) { recordDiagnostic("delegation:board", "LocalSwarm receipt board append failed", { cwd: cur.stepCtx.cwd, error }); }
  }

  return {
    isError: !batchRes.ok,
    payload: {
      ok: batchRes.ok,
      status: batchRes.status,
      join: batchRes.joinPolicy,
      ...(batchRes.batchId ? { batchId: batchRes.batchId } : {}),
      ...(batchRes.receiptId ? { receiptId: batchRes.receiptId } : {}),
      workPackageNodeIds: batchRes.workPackageNodeIds,
      results: batchRes.results.map((r) => ({
        nodeId: r.nodeId,
        roleId: r.roleId,
        status: r.status,
        verdict: r.envelope?.verdict ?? null,
        summary: r.envelope?.summary ?? null,
        artifacts: r.envelope?.artifacts?.map((a) => a.path) ?? [],
        verifiedFacts: r.envelope?.verifiedFacts ?? [],
        openRisks: r.envelope?.openRisks ?? [],
      })),
      ...(batchRes.judgeEnvelope !== undefined ? { judgeEnvelope: batchRes.judgeEnvelope } : {}),
      ...(batchRes.error ? { error: batchRes.error } : {}),
    },
  };
}

export function buildSpawnSubagentsTool(input: {
  pi: any;
  roles?: ReadonlyMap<string, RoleSpec>;
  consultationDepth: number;
  getCur: () => ActiveTurnBindings;
}) {
  const kit = schemaKit(input.pi);
  const taskItemSchema = kit.obj({
    role: kit.str("Specialist role id to spawn (e.g. 'worker', 'reviewer', 'planner')"),
    brief: kit.str("Self-contained sub-task assignment for this child specialist"),
    acceptance: kit.arr(kit.str(), "Measurable acceptance criteria for this child"),
    writableScope: kit.arr(kit.str(), "Optional narrowed workspace-relative writable globs (subset of parent scope)"),
    isolatedWorktree: kit.bool("Run this child in an isolated Git worktree (recommended for competing/overlapping writers)"),
  }, ["role", "brief"]);
  return {
    name: "enhance_spawn_subagents",
    label: "Spawn Local Subagents",
    loadMode: "essential",
    description:
      'Spawn up to 3 subagents total per stage. Reuse requestKey for retries. Join all, any, or judge. A writable judge contest previews only the selected branch.',
    parameters: kit.obj({
      tasks: kit.arr(taskItemSchema, "1 to 3 subagent task definitions to execute"),
      join: kit.en(["all", "any", "judge"], "'all' waits for every child; 'any' returns first success; 'judge' runs judgeRole to pick winner"),
      judgeRole: kit.str("Read-only judge role id when join='judge' (defaults to reviewer)"),
      requestKey: kit.str("Stable idempotency key to avoid duplicating spawns on retries"),
    }, ["tasks"]),
    async execute(_toolCallId: string, params: any) {
      const cur = input.getCur();
      cur.touchActivity();
      const { payload, isError } = await executeSpawnSubagentsBatch({
        cur,
        roles: input.roles,
        consultationDepth: input.consultationDepth,
        params: params ?? {},
      });
      return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], ...(isError ? { isError: true } : {}) };
    },
  };
}

export function classifyPolicyAuthorization(input: {
  cur: ActiveTurnBindings;
  toolName: string;
  toolInput: unknown;
  reason: string;
}): AuthorizationPause | null {
  const { cur, toolName, toolInput, reason } = input;
  const { stepCtx } = cur;
  if (stepCtx.isConsultation || !stepCtx.flowId || !stepCtx.nodeId) return null;
  if (/escapes the workspace boundary|symlinks?|destructive (?:wildcard deletion|find -delete) on shared temp|outside task workspace boundary/i.test(reason)) return null;
  const isWrite = Boolean(WRITE_TOOLS[toolName]);
  const rawTargets = isWrite ? extractWriteTargetPaths(stepCtx.cwd, toolName, toolInput) : [];
  const safeTargets = rawTargets.filter((p) => !p.startsWith("../") && !path.isAbsolute(p) && !isConfigIntegrityPath(p));
  if (isWrite && rawTargets.some((p) => p.startsWith("../") || path.isAbsolute(p) || isConfigIntegrityPath(p))) return null;
  const readOnly = isRoleReadOnly(stepCtx.role);
  if (isWrite && !readOnly && safeTargets.length > 0) {
    if (/is protected for role|overlaps protected path/i.test(reason)) {
      return {
        category: "protected_path", nodeId: stepCtx.nodeId, roleId: stepCtx.role.id,
        toolName, targetPaths: safeTargets, reason, options: [...AUTH_PAUSE_OPTIONS],
      };
    }
    if (/outside the writable globs/i.test(reason)) {
      return {
        category: "writable_scope", nodeId: stepCtx.nodeId, roleId: stepCtx.role.id,
        toolName, targetPaths: safeTargets, reason, options: [...AUTH_PAUSE_OPTIONS],
      };
    }
  }
  if ((cur.consecutivePolicyDenials ?? 0) >= 3 && (isWrite || toolName === "bash")) {
    if (isWrite && safeTargets.length === 0) return null;
    return {
      category: "tool_elevation", nodeId: stepCtx.nodeId, roleId: stepCtx.role.id,
      toolName, ...(safeTargets.length ? { targetPaths: safeTargets } : {}), reason, options: [...AUTH_PAUSE_OPTIONS],
    };
  }
  return null;
}

export async function maybeEscalateSessionToBrain(input: {
  cur: ActiveTurnBindings; childSession: any; settings?: EnhanceSettings; pi: any; hostCtx: any;
  currentModelLabel: string; activeHandle: WarmSessionHandle | null; error?: unknown; forceReason?: string;
}): Promise<{ escalated: true; modelLabel: string; visionCapable: boolean | null } | { escalated: false }> {
  const { cur, childSession, settings, pi, hostCtx, currentModelLabel, activeHandle, error, forceReason } = input;
  if (error instanceof BoundaryViolationError || cur.fatalViolationAbort) return { escalated: false };
  const brainSpec = settings?.brainModel?.trim(), threshold = settings?.escalateToBrainAfterFailures ?? 2;
  if (!brainSpec || threshold <= 0 || cur.escalatedToBrain || cur.escalationInFlight) return { escalated: false };
  if (!forceReason && (cur.consecutiveHandoffErrors ?? 0) < threshold) return { escalated: false };
  if (typeof childSession?.setModel !== "function") return { escalated: false };
  const brainModel = resolveModelSpec(brainSpec, hostCtx, modelSettingsReader(pi, hostCtx));
  if (!brainModel) return { escalated: false };
  const nextLabel = formatResolvedModelLabel(brainModel, brainSpec);
  if (nextLabel === currentModelLabel) return { escalated: false };
  const switchCheck = assessWarmModelSwitch(childSession, cur.modelMeta ?? activeHandle?.modelMeta ?? {}, brainModel);
  if (!switchCheck.safe) {
    recordDiagnostic("session:brain_escalation_skipped", switchCheck.reason, { cwd: cur.stepCtx.cwd });
    return { escalated: false };
  }
  cur.escalationInFlight = true;
  try {
    await childSession.setModel(brainModel);
    cur.escalatedToBrain = true;
    const visionCapable = modelSupportsVision(brainModel);
    cur.modelLabel = nextLabel; cur.modelMeta = switchCheck.next; cur.visionCapable = visionCapable;
    if (activeHandle) { activeHandle.modelLabel = nextLabel; activeHandle.modelMeta = switchCheck.next; activeHandle.visionCapable = visionCapable; activeHandle.escalatedToBrain = true; }
    cur.stepCtx.observer?.onStageModelResolved?.(cur.stageId, nextLabel);
    if (cur.stepCtx.flowId && !cur.stepCtx.store.isClosed()) {
      const reason = (forceReason ?? (error instanceof Error ? error.message : String(error))).slice(0, 180);
      const triggerDesc = forceReason
        ? `after loop-guard thrash (${reason})`
        : `after ${cur.consecutiveHandoffErrors} consecutive handoff errors (${reason})`;
      try {
        cur.stepCtx.store.appendFlowBoardEvent(cur.stepCtx.flowId, {
          nodeId: cur.stepCtx.nodeId ?? null, kind: "system", speaker: "orchestrator", target: cur.stepCtx.role.id,
          text: `[Orchestrator Escalation] Hot-switched ${currentModelLabel} → ${nextLabel} ${triggerDesc}.`,
        });
      } catch (error) { recordDiagnostic("delegation:board", "Escalation board append failed", { cwd: cur.stepCtx.cwd, error }); }
      appendDecisionTrailRow(cur.stepCtx.projectCwd ?? cur.stepCtx.cwd, cur.stepCtx.flowId, {
        phase: "escalate", decision: `hot_switch:${cur.stepCtx.nodeId ?? cur.stepCtx.role.id}`, why: reason,
        evidence: `stage:${cur.stageId}`, result: `${currentModelLabel} -> ${nextLabel}`,
      });
    }
    return { escalated: true, modelLabel: nextLabel, visionCapable };
  } catch { return { escalated: false }; } finally { cur.escalationInFlight = false; }
}

const ABS_EXT_PATH_RE = /(?<![A-Za-z0-9_.:/-])(\/(?:private\/)?(?:tmp|var|Users|home|opt|etc|mnt|Volumes)\/[^\s"'`),;:\]}]+)/g;
const REL_PARENT_PATH_RE = /(?<![A-Za-z0-9_.-])(\.\.(?:\/[^\s"'`),;:\]}]+)+)/g;

export function createStageTempDir(flowId: string | null | undefined, stageId: string): string {
  const safe = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40) || "stage";
  const dir = path.join(os.tmpdir(), "omp-enhance-stage", `${safe(flowId ?? "adhoc")}-${safe(stageId)}-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function cleanupStageTempDir(dir: string | null | undefined): void {
  if (!dir) return;
  try { rmSync(dir, { recursive: true, force: true }); } catch (error) { recordDiagnostic("delegation:cleanup", `Failed to clean stage temp dir ${dir}`, { error }); }
}

export function resolveWarmSessionToolNames(input: {
  role: RoleSpec; roles?: ReadonlyMap<string, RoleSpec>; available: readonly unknown[];
  allowedTools: readonly string[]; keepSessionWarm?: boolean;
  readOnlyBashSandbox: boolean; allowLocalSwarm: boolean;
}): string[] {
  const { role, roles, available, allowedTools, keepSessionWarm, readOnlyBashSandbox, allowLocalSwarm } = input;
  if (!keepSessionWarm || readOnlyBashSandbox || !role.id.includes("__")) return [...allowedTools];
  const baseRole = roles?.get(role.id.split("__", 1)[0]!);
  if (!baseRole || baseRole.workflow?.session !== "reuse" || isRoleReadOnly(baseRole)) return [...allowedTools];
  const baseAllowed = compileRoleAuthority(baseRole, available as any, "stage", { allowLocalSwarm }).allowedTools;
  return [...new Set([...allowedTools, ...baseAllowed])];
}

export function extractAllowedExternalReadPaths(stepCtx: {
  cwd: string; mandate: { goal: string; userPrompt?: string; constraints: readonly string[]; acceptance: readonly string[] };
  upstreamHandoff?: HandoffEnvelope | null; upstreamHandoffs?: readonly HandoffEnvelope[];
  userSteers?: readonly { text: string }[]; nodeBrief?: string; nodeAcceptance?: readonly string[];
}): string[] {
  const ups = stepCtx.upstreamHandoffs?.length ? stepCtx.upstreamHandoffs : (stepCtx.upstreamHandoff ? [stepCtx.upstreamHandoff] : []);
  const texts = [
    stepCtx.mandate.goal, stepCtx.mandate.userPrompt ?? "", ...stepCtx.mandate.constraints, ...stepCtx.mandate.acceptance,
    stepCtx.nodeBrief ?? "", ...(stepCtx.nodeAcceptance ?? []), ...(stepCtx.userSteers ?? []).map((s) => s.text),
    ...ups.flatMap((u) => [u.summary, ...u.artifacts.map((a) => a.path), ...u.verifiedFacts.flatMap((f) => [f.claim, f.evidenceRef]), ...u.openRisks]),
  ].filter(Boolean);
  const out = new Set<string>();
  for (const txt of texts) {
    for (const m of txt.matchAll(ABS_EXT_PATH_RE)) out.add(path.resolve(m[1]!.replace(/[.,;:!?)]+$/, "")));
    for (const m of txt.matchAll(REL_PARENT_PATH_RE)) out.add(path.resolve(stepCtx.cwd, m[1]!.replace(/[.,;:!?)]+$/, "")));
  }
  return [...out];
}
