import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { snapshotWorkspace } from "../core/fs.ts";
import {
  isWorkPackageNodeSpec, type FlowCommand, type FlowEvent, type FlowGraphPatch, type FlowGraphSpec, type FlowMachineState, type FlowNodeSpec, type GateNodeConfig, type GraphValidationIssue,
} from "../core/graph-types.ts";
import { isRoleReadOnly } from "../core/policy.ts";
import { resolveEffectiveWritableScope } from "../core/scope.ts";
import type { EnhanceStore } from "../core/store.ts";
import type { HandoffEnvelope, Mandate, RoleSpec, VerificationCheckItem, VerificationEvidenceRecord } from "../core/types.ts";
import { maybeRunSoloBlindCritique } from "./blind-critique.ts";
import { buildStaleMandateNodeEvent, formatPendingHoldReason, waitForPendingInputAdjudication } from "./board.ts";
import { evaluateCheckAssertions } from "./check-assertions.ts";
import { appendDecisionTrailRow } from "./decision-trail.ts";
import { computeAncestorMap, computeDescendantMap, validateGraphPatch } from "./graph.ts";
import { isFlowTerminal, transitionFlow } from "./machine.ts";
import { cloneState } from "./machine-helpers.ts";
import type { FlowObserver, RoleSessionRunner, RoleSupervisorConfig } from "./orchestrator.ts";

export interface WorktreeManagerLike {
  isGitRepo(cwd: string): boolean;
  hasGitHead?(cwd: string): boolean;
  prepareFlowSandbox?(input: { cwd: string; flowId: string }): Promise<{ sandboxCwd: string; baseRef: string }>;
  landFlowSandbox?(input: {
    cwd: string;
    sandboxCwd: string;
    flowId: string;
    summary: string;
  }): Promise<{
    ok: boolean;
    noChanges?: boolean;
    diffStat?: string;
    mergedRef?: string | null;
    mergedCommitSha?: string | null;
    conflicts?: string[];
    summary: string;
  }>;
  prepareNodeWorktree(input: { cwd: string; flowId: string; nodeId: string; baseCommitSha?: string }): Promise<{ worktreePath: string; baseRef: string }>;
  commitNodeWorktree(input: { worktreePath: string; flowId: string; nodeId: string; summary: string }): Promise<string | null>;
  commitAndUpdatePreviewRef?(input: {
    cwd: string; worktreePath: string; flowId: string; nodeId: string; targetRef: string; expectedParentSha?: string; summary: string;
  }): Promise<{ commitRef: string; commitSha: string } | null>;
  mergeWorktrees(input: {
    cwd: string; flowId: string; nodeId: string; sourceRefs: Record<string, string>; landingMode: "apply" | "branch_preview"; baseCommitSha?: string;
  }): Promise<{ ok: boolean; mergedRef?: string | null; mergedCommitSha?: string | null; summary: string; conflicts?: string[] }>;
  withCommitWorktree?<T>(
    input: { cwd: string; flowId: string; nodeId: string; commitRef: string },
    fn: (ctx: { worktreePath: string; commitSha: string }) => Promise<T>,
  ): Promise<T>;
  cleanupFlowWorktrees(cwd: string, flowId: string): Promise<void>;
}

export interface LivePatchResult {
  patched: boolean;
  waves?: string[][];
  addedNodeIds?: string[];
  stateVersion?: number;
  retryable?: boolean;
  invalidGraph?: boolean;
  issues?: GraphValidationIssue[];
  error?: string;
}

export type LivePatchHandler = (
  patch: FlowGraphPatch,
  patchRoles?: ReadonlyMap<string, RoleSpec>,
) => Promise<LivePatchResult>;

function tagHandoffNode(ho: HandoffEnvelope, nodeId: string): HandoffEnvelope {
  return ho.nodeId ? ho : { ...ho, nodeId };
}

export function resolveUpstreamHandoffs(
  state: FlowMachineState, node: FlowNodeSpec, initialHandoff: HandoffEnvelope | null,
): HandoffEnvelope[] {
  const byId = new Map(state.spec.nodes.map((n) => [n.id, n]));
  const out: HandoffEnvelope[] = [], seenNodes = new Set<string>(), seenHo = new Set<string>();
  const pushHo = (ho: HandoffEnvelope | null | undefined, nodeId: string): void => {
    if (!ho || seenHo.has(ho.id)) return;
    seenHo.add(ho.id);
    out.push(tagHandoffNode(ho, nodeId));
  };
  const collect = (depId: string): void => {
    if (seenNodes.has(depId)) return;
    seenNodes.add(depId);
    const depSpec = byId.get(depId), depRt = state.nodes[depId];
    if (depSpec && (depSpec.kind === "gate" || depSpec.kind === "merge")) {
      for (const upId of depSpec.dependsOn) collect(upId);
      pushHo(depRt?.lastHandoff, depId);
      return;
    }
    pushHo(depRt?.lastHandoff, depId);
  };
  for (const depId of node.dependsOn) collect(depId);
  if (out.length > 0) return out;
  const selfRt = state.nodes[node.id];
  if (selfRt?.lastHandoff && selfRt.repairRound > 0) return [selfRt.lastHandoff];
  return initialHandoff ? [initialHandoff] : [];
}

export function resolveUpstreamHandoff(
  state: FlowMachineState, node: FlowNodeSpec, initialHandoff: HandoffEnvelope | null,
): HandoffEnvelope | null {
  const all = resolveUpstreamHandoffs(state, node, initialHandoff);
  return all.length > 0 ? all[all.length - 1]! : null;
}

export function computeConcurrentPeerWritableGlobs(
  state: FlowMachineState,
  node: FlowNodeSpec,
  roleOf: (roleId: string) => RoleSpec | undefined,
): string[] {
  if (state.nodes[node.id]?.effectiveWorkspace !== "inherit") return [];
  const ancestors = computeAncestorMap(state.spec.nodes).get(node.id);
  const descendants = computeDescendantMap(state.spec.nodes).get(node.id);
  const peerGlobs = new Set<string>();
  for (const peer of state.spec.nodes) {
    if (peer.id === node.id || peer.kind !== "role" || state.nodes[peer.id]?.status === "skipped") continue;
    if (state.nodes[peer.id]?.effectiveWorkspace !== "inherit") continue;
    if (ancestors?.has(peer.id) || descendants?.has(peer.id)) continue;
    const peerRole = peer.role ? roleOf(peer.role) : undefined;
    if (!peerRole) continue;
    const globs = resolveEffectiveWritableScope(peerRole, peer.writableScope);
    if (!globs || globs.includes("**") || globs.includes("*")) continue;
    for (const g of globs) peerGlobs.add(g);
  }
  return [...peerGlobs].sort();
}

export function computeDownstreamObligations(state: FlowMachineState, nodeId: string): string[] {
  const desc = computeDescendantMap(state.spec.nodes).get(nodeId);
  if (!desc || desc.size === 0) return [];
  const out: string[] = [];
  for (const d of state.spec.nodes) {
    if (!desc.has(d.id) || state.nodes[d.id]?.status === "skipped") continue;
    if (d.kind === "gate" && d.gate?.command) out.push(`gate "${d.id}": ${d.gate.command}`);
    else if (d.kind === "role" && d.role) {
      const briefText = typeof d.brief === "string" ? d.brief : (d.brief ? d.brief.owns : "");
      const rs = state.roleSnapshots?.[d.role];
      const isVerifier = rs ? (isRoleReadOnly(rs) || Boolean(rs.exit.requireTestExecution || rs.exit.requireCommandVerification)) : (d.role === "verifier" || d.role === "reviewer" || d.role === "qa");
      if (isVerifier || briefText) {
        out.push(`node "${d.id}" (${d.role})${briefText ? `: ${briefText.slice(0, 140)}` : ""}`);
      }
    }
  }
  return out;
}

export function snapshotReferencedRoles(
  spec: FlowGraphSpec,
  roles: ReadonlyMap<string, RoleSpec>,
  existing?: Record<string, RoleSpec>,
): Record<string, RoleSpec> {
  const out: Record<string, RoleSpec> = existing ? { ...existing } : {};
  for (const n of spec.nodes) {
    if (n.kind === "role" && n.role && !out[n.role]) {
      const r = roles.get(n.role);
      if (r) out[n.role] = structuredClone(r);
    }
  }
  return out;
}

export function applyLivePatchOnState(input: {
  state: FlowMachineState; flowId: string; cwd: string; patch: FlowGraphPatch;
  baseRoles: ReadonlyMap<string, RoleSpec>; patchRoles?: ReadonlyMap<string, RoleSpec>;
  isGitRepo: boolean; isRoleReadOnly: (roleId: string) => boolean; nowIso: string;
  parkedNodeIds?: ReadonlySet<string>;
  onValidatedDraft?: (draft: FlowMachineState, addedNodeIds: string[], nextSpec: FlowGraphSpec) => void;
}): { result: LivePatchResult; nextState?: FlowMachineState; commands?: FlowCommand[] } {
  if (isFlowTerminal(input.state.status)) {
    return { result: { patched: false, error: `Flow "${input.flowId}" is already ${input.state.status} and cannot be patched.` } };
  }
  const liveRoles = input.patchRoles ?? input.baseRoles;
  const revokedAdd = (input.patch.addNodes ?? []).find((n) => (n.kind ?? "role") === "role" && n.role && !liveRoles.has(n.role));
  if (revokedAdd) {
    const msg = `Node "${revokedAdd.id}" references unavailable or removed role "${revokedAdd.role}".`;
    return { result: { patched: false, invalidGraph: true, issues: [{ code: "unknown_role", nodeId: revokedAdd.id, message: msg }], error: msg } };
  }
  const mergedRoles = new Map<string, RoleSpec>(liveRoles);
  for (const [id, r] of Object.entries(input.state.roleSnapshots ?? {})) mergedRoles.set(id, r);
  const nodeStatuses = Object.fromEntries(Object.entries(input.state.nodes).map(([k, v]) => [k, v.status]));
  const prevIds = new Set(input.state.nodeOrder);
  const validated = validateGraphPatch({
    currentSpec: input.state.spec, nodeStatuses, patch: input.patch, roles: mergedRoles, isGitRepo: input.isGitRepo,
    ...(input.parkedNodeIds ? { parkedNodeIds: input.parkedNodeIds } : {}),
  });
  if (!validated.ok) {
    return { result: { patched: false, invalidGraph: true, issues: validated.issues, error: validated.issues.map((i) => i.message).join(" | ") } };
  }
  const nextSnapshots = validated.normalizedSpec
    ? snapshotReferencedRoles(validated.normalizedSpec, mergedRoles, input.state.roleSnapshots) : input.state.roleSnapshots;
  const patchedInput: FlowMachineState = cloneState({ ...input.state, ...(nextSnapshots ? { roleSnapshots: nextSnapshots } : {}) });
  const nextSpec = validated.normalizedSpec ?? patchedInput.spec;
  const preAddedIds = nextSpec.nodes.map((n) => n.id).filter((id) => !prevIds.has(id));
  input.onValidatedDraft?.(patchedInput, preAddedIds, nextSpec);
  const out = transitionFlow(patchedInput, { type: "GRAPH_PATCH", patch: input.patch, validated }, input.nowIso, { isRoleReadOnly: input.isRoleReadOnly });
  const addedNodeIds = out.state.nodeOrder.filter((id) => !prevIds.has(id));
  const isWp = addedNodeIds.some((id) => { const n = out.state.spec.nodes.find((x) => x.id === id); return n ? isWorkPackageNodeSpec(n) : id.startsWith("wp-"); });
  appendDecisionTrailRow(input.cwd, input.flowId, {
    phase: isWp ? "work_package" : "graph_patch",
    decision: addedNodeIds.length > 0 ? `add:${addedNodeIds.join(",")}` : `skip:${(input.patch.skipNodeIds ?? []).join(",") || "none"}`,
    why: `add=${addedNodeIds.length}, skip=${input.patch.skipNodeIds?.length ?? 0}, rewire=${input.patch.rewireDeps?.length ?? 0}`,
    evidence: `flow:${input.flowId}`, result: out.state.status,
  });
  return { result: { patched: true, waves: validated.waves, addedNodeIds }, nextState: out.state, commands: out.commands };
}

function treeFingerprint(cwd: string): string {
  const snap = snapshotWorkspace(cwd);
  const h = createHash("sha256");
  for (const [rel, entry] of [...snap.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    h.update(`${rel}\0${entry.sha256}\n`);
  }
  return h.digest("hex").slice(0, 16);
}

export interface GateEvaluationOutcome {
  passed: boolean;
  evidence: VerificationEvidenceRecord;
  checks?: VerificationCheckItem[];
  feedback?: string;
}

export function evaluateGateExecutionResult(input: {
  cwd: string;
  config: GateNodeConfig;
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  timeoutMs: number;
  stageId: string;
  testedCommitSha?: string;
}): GateEvaluationOutcome {
  const effCwd = input.config.cwd ? path.resolve(input.cwd, input.config.cwd) : input.cwd;
  const expectExit = input.config.expectExitCode ?? 0;
  const combined = [input.stdout.trim(), input.stderr.trim()].filter(Boolean).join("\n").trim();
  const snippet = combined.length > 600 ? `…${combined.slice(-599)}` : (combined || "(no output)");
  const fp = treeFingerprint(effCwd);
  let metricsNote = "";
  let metricsOk = true;
  if (input.config.parseJsonMetricsPath) {
    const mp = path.resolve(effCwd, input.config.parseJsonMetricsPath);
    if (!existsSync(mp)) {
      metricsOk = false;
      metricsNote = `Missing metrics file ${input.config.parseJsonMetricsPath}`;
    } else {
      try {
        JSON.parse(readFileSync(mp, "utf8"));
        metricsNote = `Parsed metrics ${input.config.parseJsonMetricsPath}`;
      } catch {
        metricsOk = false;
        metricsNote = `Invalid JSON in ${input.config.parseJsonMetricsPath}`;
      }
    }
  }
  const basePassed = !input.timedOut && input.exitCode === expectExit && metricsOk;
  const assertRes = basePassed && input.config.assertions?.length
    ? evaluateCheckAssertions({ cwd: effCwd, assertions: input.config.assertions, observedCalls: [], gateStdout: combined, gateCommand: input.config.command, stageId: input.stageId, currentTreeFp: fp })
    : null;
  const assertBlocked = assertRes ? [...assertRes.failures, ...assertRes.pending] : [];
  const passed = basePassed && assertBlocked.length === 0;
  const evidence: VerificationEvidenceRecord = {
    command: input.config.command,
    exitCode: input.timedOut ? -1 : input.exitCode,
    outputSnippet: metricsNote ? `${metricsNote} | ${snippet}` : snippet,
    testedTreeFingerprint: fp,
    toolCallId: `gate-${input.stageId}`,
    stageId: input.stageId,
    ...(input.testedCommitSha ? { testedCommitSha: input.testedCommitSha } : {}),
  };
  const shaNote = input.testedCommitSha ? `, commit ${input.testedCommitSha.slice(0, 12)}` : "";
  const feedback = passed
    ? undefined
    : input.timedOut
      ? `Gate "${input.config.command}" timed out after ${Math.round(input.timeoutMs / 1000)}s.`
      : assertBlocked.length > 0
        ? `Gate "${input.config.command}" assertion failed${shaNote}: ${assertBlocked.join(" | ")}`
        : `Gate "${input.config.command}" failed (exit ${input.exitCode}${shaNote}): ${evidence.outputSnippet}`;
  return { passed, evidence, ...(assertRes?.checks.length ? { checks: assertRes.checks } : {}), ...(feedback ? { feedback } : {}) };
}

export function runDeterministicGateSync(input: {
  cwd: string;
  config: GateNodeConfig;
  stageId: string;
  testedCommitSha?: string;
}): GateEvaluationOutcome {
  const effCwd = input.config.cwd ? path.resolve(input.cwd, input.config.cwd) : input.cwd;
  const timeoutMs = Math.max(1_000, (input.config.timeoutSec ?? 180) * 1000);
  const res = spawnSync("bash", ["-lc", input.config.command], {
    cwd: effCwd, encoding: "utf8", timeout: timeoutMs, env: { ...process.env, OMP_ENHANCE_SUBPROCESS: "1" },
  });
  const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const exitCode = timedOut ? -1 : (res.status ?? 1);
  return evaluateGateExecutionResult({
    cwd: input.cwd, config: input.config, exitCode, stdout: res.stdout ?? "", stderr: res.stderr ?? "",
    timedOut, timeoutMs, stageId: input.stageId, testedCommitSha: input.testedCommitSha,
  });
}

export async function runDeterministicGateExec(input: {
  cwd: string; config: GateNodeConfig; stageId: string; testedCommitSha?: string; signal?: AbortSignal;
}): Promise<GateEvaluationOutcome> {
  const effCwd = input.config.cwd ? path.resolve(input.cwd, input.config.cwd) : input.cwd;
  const timeoutMs = Math.max(1_000, (input.config.timeoutSec ?? 180) * 1000);
  const child = spawn("bash", ["-lc", input.config.command], {
    cwd: effCwd, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, OMP_ENHANCE_SUBPROCESS: "1" },
  });
  let stdout = "", stderr = "", timedOut = false, killTimer: ReturnType<typeof setTimeout> | null = null;
  const appendCap = (cur: string, chunk: Buffer): string => {
    const next = cur + chunk.toString("utf8");
    return next.length > 65_536 ? next.slice(-65_536) : next;
  };
  child.stdout?.on("data", (d: Buffer) => { stdout = appendCap(stdout, d); });
  child.stderr?.on("data", (d: Buffer) => { stderr = appendCap(stderr, d); });
  const terminateGroup = () => {
    const pid = child.pid;
    if (pid && pid > 0) {
      try { process.kill(-pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
      killTimer = setTimeout(() => {
        try { process.kill(-pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
        try { child.stdout?.destroy(); child.stderr?.destroy(); } catch {}
      }, 200);
      killTimer.unref?.();
    }
  };
  const timer = setTimeout(() => { timedOut = true; terminateGroup(); }, timeoutMs);
  const onAbort = () => terminateGroup();
  input.signal?.addEventListener("abort", onAbort, { once: true });
  const exitCode = await new Promise<number>((resolve) => {
    child.on("error", () => resolve(1));
    child.on("close", (code) => resolve(timedOut ? -1 : (code ?? 1)));
  }).finally(() => {
    clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
    input.signal?.removeEventListener("abort", onAbort);
  });
  return evaluateGateExecutionResult({
    cwd: input.cwd, config: input.config, exitCode, stdout, stderr, timedOut, timeoutMs,
    stageId: input.stageId, testedCommitSha: input.testedCommitSha,
  });
}

export async function runDeterministicGate(input: {
  cwd: string; flowId: string; mandate: Mandate; store: EnhanceStore; nodeId: string; stageId: string;
  config: GateNodeConfig; testedCommitSha?: string; signal?: AbortSignal;
}): Promise<{ passed: boolean; evidence: VerificationEvidenceRecord; handoff: HandoffEnvelope; feedback?: string }> {
  const { passed, evidence, checks, feedback } = await runDeterministicGateExec({
    cwd: input.cwd, config: input.config, stageId: input.stageId, testedCommitSha: input.testedCommitSha, signal: input.signal,
  });
  const exitCode = evidence.exitCode;
  const shaNote = input.testedCommitSha ? `, commit ${input.testedCommitSha.slice(0, 12)}` : "";
  const handoff: HandoffEnvelope = {
    id: `ho-gate-${randomUUID()}`, mandateId: input.mandate.id, mandateRev: input.mandate.rev,
    parentHandoffId: null, fromRole: input.nodeId, isGateHandoff: true, isIndependentVerifier: true,
    toTarget: passed ? "user" : (input.config.repairTargetNodeId ?? "user"),
    verdict: passed ? "ready" : "rejected",
    summary: passed ? `Gate passed: ${input.config.command} (exit ${exitCode}, tree ${evidence.testedTreeFingerprint}${shaNote})` : feedback!,
    artifacts: [],
    verifiedFacts: [{ claim: `Executed gate "${input.config.command}" with exit=${exitCode}${shaNote}`, evidenceRef: `gate-${input.stageId}` }],
    verificationEvidence: [evidence],
    ...(checks?.length ? { verificationScope: { checked: checks.filter((c) => c.status === "passed").map((c) => c.label ?? c.id), checks } } : {}),
    openRisks: [], feedbackForUpstream: passed ? null : feedback!,
    observedUsage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, createdAt: new Date().toISOString(),
  };
  if (!input.store.isClosed()) input.store.saveHandoff(handoff);
  return { passed, evidence, handoff, ...(feedback ? { feedback } : {}) };
}

export async function finalizeSandboxLanding(input: {
  cwd: string;
  flowId: string;
  sandboxCwd: string;
  summary: string;
  state: FlowMachineState;
  worktreeManager: WorktreeManagerLike;
  onStateChange?: (state: FlowMachineState) => void;
}): Promise<FlowMachineState> {
  let state = input.state;
  if (state.status === "completed" && input.worktreeManager.landFlowSandbox) {
    const landRes = await input.worktreeManager.landFlowSandbox({
      cwd: input.cwd,
      sandboxCwd: input.sandboxCwd,
      flowId: input.flowId,
      summary: input.summary,
    });
    if (landRes.ok) {
      if (landRes.mergedCommitSha) {
        state = { ...state, mergedCommitSha: landRes.mergedCommitSha };
        input.onStateChange?.(state);
      }
    } else {
      state = {
        ...state,
        status: "waiting_input",
        mergedRef: landRes.mergedRef ?? state.mergedRef,
        ...(landRes.mergedCommitSha ? { mergedCommitSha: landRes.mergedCommitSha } : {}),
        reason: landRes.summary,
        endedAt: null,
      };
      input.onStateChange?.(state);
    }
  }
  if (state.status !== "waiting_input" && state.status !== "interrupted") {
    await input.worktreeManager.cleanupFlowWorktrees(input.cwd, input.flowId);
  }
  return state;
}

export async function settleReadyRoleHandoff(input: {
  cwd: string;
  projectCwd: string;
  store: EnhanceStore;
  flowId: string;
  mandateId: string;
  state: FlowMachineState;
  nodeSpec: FlowNodeSpec;
  stageId: string;
  attempt: number;
  repairRound: number;
  authorRole: RoleSpec;
  mandate: Mandate;
  envelope: HandoffEnvelope;
  sessionWarm?: boolean;
  worktreePath?: string;
  previewUpdated?: { commitRef: string; commitSha: string } | null;
  skipBlindCritiqueIfAlreadyPassed?: boolean;
  roles: ReadonlyMap<string, RoleSpec>;
  roleOf: (roleId: string) => RoleSpec | undefined;
  runner: RoleSessionRunner;
  observer?: FlowObserver;
  supervisor?: RoleSupervisorConfig;
  worktreeManager?: WorktreeManagerLike;
  enabledPacks?: readonly string[];
  nodeSignal: AbortSignal;
  isInternalAbort: () => boolean;
  isCancelled: () => boolean;
  syncLiveReuseAttestations: () => void;
  onMandateSynced?: (goal: string) => void;
  pushEvent: (ev: FlowEvent) => void;
}): Promise<void> {
  let env = input.envelope;
  const hasDownstream = input.state.spec.nodes.some(
    (n) => n.dependsOn.includes(input.nodeSpec.id) && input.state.nodes[n.id]?.status !== "skipped",
  );
  const holdForPending = (
    openInputs: readonly { text: string }[],
    extra?: { extraHandoff?: HandoffEnvelope; additionalUsage?: import("../core/types.ts").UsageSummary | null; additionalUsageKey?: string; critiquedHandoffId?: string },
  ): void => {
    input.pushEvent({
      type: "FLOW_HOLD_PENDING_INPUT",
      nodeId: input.nodeSpec.id,
      stageId: input.stageId,
      handoff: env,
      reason: formatPendingHoldReason(openInputs),
      ...(extra?.extraHandoff ? { extraHandoff: extra.extraHandoff } : {}),
      ...(extra?.additionalUsage ? { additionalUsage: extra.additionalUsage, ...(extra.additionalUsageKey ? { additionalUsageKey: extra.additionalUsageKey } : {}) } : {}),
      ...(extra?.critiquedHandoffId ? { critiquedHandoffId: extra.critiquedHandoffId } : {}),
    });
  };

  const wPre = !hasDownstream
    ? await waitForPendingInputAdjudication(input.store, input.flowId, input.mandateId, env.mandateRev, input.nodeSignal)
    : { settled: true, openInputs: [] };
  if (input.isInternalAbort()) return;
  if (input.isCancelled()) { input.pushEvent({ type: "FLOW_CANCEL", reason: "Cancelled by user." }); return; }
  input.syncLiveReuseAttestations();
  const stalePre = buildStaleMandateNodeEvent({
    state: input.state, nodeId: input.nodeSpec.id, stageId: input.stageId, readOnly: isRoleReadOnly(input.authorRole),
    store: input.store, mandateId: input.mandateId, env, onSynced: input.onMandateSynced,
  });
  if (stalePre) { input.pushEvent(stalePre); return; }
  if (!wPre.settled) { holdForPending(wPre.openInputs); return; }

  const alreadyCritiqued = Boolean(
    input.skipBlindCritiqueIfAlreadyPassed && input.state.nodes[input.nodeSpec.id]?.critiquedHandoffId === env.id,
  );
  const critique = alreadyCritiqued
    ? null
    : await maybeRunSoloBlindCritique({
        cwd: input.cwd, projectCwd: input.projectCwd, store: input.store, state: input.state,
        nodeSpec: input.nodeSpec, stageId: input.stageId, attempt: input.attempt, repairRound: input.repairRound,
        authorRole: input.authorRole, mandate: input.mandate, envelope: env, roles: input.roles, roleOf: input.roleOf,
        runner: input.runner, observer: input.observer, supervisor: input.supervisor, signal: input.nodeSignal,
        enabledPacks: input.enabledPacks,
      });
  if (input.isInternalAbort()) return;
  if (input.isCancelled()) { input.pushEvent({ type: "FLOW_CANCEL", reason: "Cancelled by user." }); return; }

  const extraHandoff = critique?.criticEnvelope;
  const addUsage = !extraHandoff && critique?.usage
    ? { additionalUsage: critique.usage, ...(critique.usageKey ? { additionalUsageKey: critique.usageKey } : {}) }
    : {};

  if (critique?.action === "reject" && critique.criticEnvelope) {
    input.pushEvent({
      type: "NODE_REJECTED",
      nodeId: input.nodeSpec.id,
      stageId: input.stageId,
      handoff: critique.criticEnvelope,
      extraHandoff: env,
      targetNodeId: input.nodeSpec.id,
      feedback: critique.feedback ?? critique.criticEnvelope.summary,
      preserveWarmSession: Boolean(input.sessionWarm),
    });
    return;
  }
  if (critique?.action === "block") {
    input.pushEvent({
      type: "NODE_BLOCKED",
      nodeId: input.nodeSpec.id,
      stageId: input.stageId,
      handoff: env,
      ...(extraHandoff ? { extraHandoff } : {}),
      ...addUsage,
      reason: critique.blockReason ?? "独立盲审未通过，已拦截自动落地。",
    });
    return;
  }
  if (critique?.action === "needs_input") {
    input.pushEvent({
      type: "NODE_NEEDS_INPUT",
      nodeId: input.nodeSpec.id,
      stageId: input.stageId,
      handoff: env,
      ...(extraHandoff ? { extraHandoff } : {}),
      ...addUsage,
      questions: critique.questionsForUser ?? [critique.criticEnvelope?.summary ?? "独立盲审需要你确认"],
      escalationTarget: critique.escalationTarget ?? "user",
      sessionWarm: input.sessionWarm,
    });
    return;
  }

  if (critique?.skippedNote && !env.openRisks.includes(critique.skippedNote)) {
    env = { ...env, openRisks: [...env.openRisks, critique.skippedNote] };
    if (!input.store.isClosed() && input.store.getHandoff(env.id)) input.store.saveHandoff(env);
  }

  // Post-critique gate: re-verify live mandate rev, cancellation, and newly arrived pending inputs before landing!
  if (!hasDownstream) {
    input.syncLiveReuseAttestations();
    const stalePost = buildStaleMandateNodeEvent({
      state: input.state, nodeId: input.nodeSpec.id, stageId: input.stageId, readOnly: isRoleReadOnly(input.authorRole),
      store: input.store, mandateId: input.mandateId, env, onSynced: input.onMandateSynced,
    });
    if (stalePost) {
      if (stalePost.type === "NODE_REJECTED" && extraHandoff) {
        input.pushEvent({ ...stalePost, extraHandoff });
      } else {
        input.pushEvent(stalePost);
      }
      return;
    }
    const wPost = await waitForPendingInputAdjudication(input.store, input.flowId, input.mandateId, env.mandateRev, input.nodeSignal);
    if (input.isInternalAbort()) return;
    if (input.isCancelled()) { input.pushEvent({ type: "FLOW_CANCEL", reason: "Cancelled by user." }); return; }
    if (!wPost.settled) {
      holdForPending(wPost.openInputs, {
        ...(extraHandoff ? { extraHandoff } : {}),
        ...addUsage,
        ...(critique?.trigger.shouldCritique ? { critiquedHandoffId: env.id } : {}),
      });
      return;
    }
  }

  let commitRef: string | null = input.previewUpdated?.commitRef ?? null;
  const commitSha: string | null = input.previewUpdated?.commitSha ?? null;
  if (input.worktreePath && input.worktreeManager) {
    commitRef = await input.worktreeManager.commitNodeWorktree({
      worktreePath: input.worktreePath, flowId: input.flowId, nodeId: input.nodeSpec.id, summary: env.summary,
    });
    if (input.isInternalAbort()) return;
  }
  input.pushEvent({
    type: "NODE_SUCCEEDED",
    nodeId: input.nodeSpec.id,
    stageId: input.stageId,
    handoff: env,
    ...(extraHandoff ? { extraHandoff } : {}),
    ...addUsage,
    sessionWarm: input.sessionWarm,
    commitRef,
    commitSha,
  });
}
