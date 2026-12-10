import type { RecoveryWorkspace } from "./recovery.ts";
import type { PublicationAuthority } from "./publication-authority.ts";
import type { ApplyResult, CommitChange, CommitRange } from "./git-delivery.ts";
import { isDeepStrictEqual } from "node:util";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readGateMetrics } from "./gate-metrics.ts";
import path from "node:path";
import { computeWorkspaceFingerprint } from "../core/fs.ts";
import { runWithDiagnostic } from "../core/diagnostics.ts";
import {
  isWorkPackageNodeSpec, mergeResolverId, type FlowCommand, type FlowEvent, type FlowGraphPatch, type FlowGraphSpec,
  type MergeConflict, type ResolutionPublication, type FlowMachineState, type FlowNodeSpec, type GateNodeConfig, type GraphValidationIssue,
} from "../core/graph-types.ts";
import { isRoleReadOnly } from "../core/policy.ts";
import { resolveEffectiveWritableScope } from "../core/scope.ts";
import type { EnhanceStore } from "../core/store.ts";
import type { ArtifactRecord, HandoffEnvelope, Mandate, RoleSpec, VerificationCheckItem, VerificationEvidenceRecord } from "../core/types.ts";
import { evaluateCheckAssertions } from "./check-assertions.ts";
import { appendDecisionTrailRow } from "./decision-trail.ts";
import { bindMergeResolver, computeAncestorMap, computeDescendantMap, resolverRoleIssue, validateGraphPatch } from "./graph.ts";
import { isFlowTerminal, transitionFlow } from "./machine.ts";
import { cloneState } from "./machine-helpers.ts";
export { applyNodeTemporaryGrants } from "./auth-pause.ts";
export { collectPriorCheckoutCarryover, resolveInheritedCheckoutCwd } from "./delivery-invalidation.ts";
export {
  applyLatePendingInputHold,
  classifyBudgetPauseReply,
  computeWorkspaceFingerprint,
  isHeldWorkspaceIntact,
  prepareHeldFlowResume,
  settleReadyRoleHandoff,
  verifyDeliveredArtifactsMatchDisk,
} from "./settle-handoff.ts";

type CandidateInput = { worktreePath: string; flowId: string; nodeId: string; summary: string; baseRef?: string };
type MergeInput = { retainConflict?: boolean; cwd: string; flowId: string; nodeId: string; sourceRefs: Record<string, string>; baseCommitSha?: string };
export type PreparedMerge =
  | { ok: true; baseRef: string; candidateCommitSha: string; commitRef: string; summary: string; mergedArtifacts?: ArtifactRecord[]; mergedDeletedFiles?: string[] }
  | { ok: false; checkout?: MergeConflict; conflicts?: string[]; summary: string };

export interface WorktreeManagerLike {
  isGitRepo(cwd: string): boolean;
  hasGitHead?(cwd: string): boolean;
  prepareFlowSandbox?(input: { cwd: string; flowId: string }): Promise<{ sandboxCwd: string; baseRef: string }>;
  listSandboxChanges?(input: { cwd: string; sandboxCwd: string; baseRef?: string; flowId?: string }): string[];
  missingRecoveryInputs?(state: FlowMachineState, workspace?: RecoveryWorkspace): string[];
  stageResolution?(conflict: MergeConflict, handoff: HandoffEnvelope, reviewedTree?: string): string;
  publishResolution?(flowId: string, nodeId: string, conflict: MergeConflict, receipt: ResolutionPublication): { candidateCommitSha: string; commitRef: string };
  verifyConflictCheckout?(cwd: string, flowId: string, conflict: MergeConflict): void;
  prepareCandidateCommit(input: CandidateInput): Promise<{ candidateCommitSha: string; commitRef: string }>;
  snapshotParkedParent?(input: { cwd: string; flowId: string; worktreePath: string }): Promise<string>;
  advanceParkedParent?(input: { cwd: string; flowId: string; worktreePath: string; commitSha: string }): void;
  prepareMergeCandidate(input: MergeInput): Promise<PreparedMerge>;
  inspectCommitDiff(input: CommitRange): CommitChange[];
  applyVerifiedCommitToMain(input: PublicationAuthority & {
    cwd: string; flowId: string; landingBaseRef: string; commitSha: string; baseIndexSha?: string;
    checkUnchanged?: (changed: ReadonlySet<string>) => void;
  }): ApplyResult;
  publishPreview(input: { cwd: string; flowId: string; commitSha: string; baseRef?: string;
    authorization?: NonNullable<FlowMachineState["previewBase"]>["authorization"];
  }):
    | { ok: true; branch: string; previewBase?: FlowMachineState["previewBase"] }
    | { ok: false; error: string };
  prepareNodeWorktree(input: { cwd: string; flowId: string; nodeId: string; baseCommitSha?: string; resumePath?: string }): Promise<{ worktreePath: string; baseRef: string }>;
  commitNodeWorktree(input: CandidateInput): Promise<string | null>;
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
  if (selfRt?.lastHandoff && (selfRt.repairRound > 0 || (state.revisionCount ?? 0) > 0)) return [selfRt.lastHandoff];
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
    const id = n.kind === "merge" ? mergeResolverId(n.merge, key => !resolverRoleIssue(n.id, key, out[key] ?? roles.get(key))) : n.role;
    if (id && !out[id]) {
      const r = roles.get(id);
      if (r) out[id] = structuredClone(r);
    }
  }
  return out;
}

// A role already used by the Flow retains its original prompt. Compare all
// other fields, including provenance, permissions, workflow and exit contract.
// A new merge resolver must match the entire authorized definition.
function assignmentDefinition(role: RoleSpec, resolver: boolean) {
  const { name, description, stance, method, contentSha256, ...contract } = role;
  return JSON.parse(JSON.stringify(resolver ? role : contract));
}

export function applyLivePatchOnState(input: {
  state: FlowMachineState; flowId: string; cwd: string; patch: FlowGraphPatch;
  authorizedRoles?: ReadonlyMap<string, RoleSpec>;
  baseRoles: ReadonlyMap<string, RoleSpec>; patchRoles?: ReadonlyMap<string, RoleSpec>;
  isGitRepo: boolean; isRoleReadOnly: (roleId: string) => boolean; nowIso: string;
  workspaceKind?: "flow" | "shared" | null;
  hasFlowSandboxEdits?: boolean;
  parkedNodeIds?: ReadonlySet<string>;
  onValidatedDraft?: (draft: FlowMachineState, addedNodeIds: string[], nextSpec: FlowGraphSpec) => void;
}): { result: LivePatchResult; nextState?: FlowMachineState; commands?: FlowCommand[] } {
  if (isFlowTerminal(input.state.status)) {
    return { result: { patched: false, error: `Flow "${input.flowId}" is already ${input.state.status} and cannot be patched.` } };
  }
  if (input.workspaceKind === "flow" && input.hasFlowSandboxEdits && (input.patch.addNodes ?? []).some((n) => n.kind === "merge" && !isWorkPackageNodeSpec(n))) {
    return { result: { patched: false, invalidGraph: true, error: "Cannot patch a top-level merge node into an active flow-sandbox with edits." } };
  }
  if (input.patch.rewireDeps?.some((rw) => !rw || typeof rw.nodeId !== "string" || !rw.nodeId.trim() || !Array.isArray(rw.dependsOn))) {
    return { result: { patched: false, invalidGraph: true, error: "Invalid patch.rewireDeps entry: each entry requires nodeId and string[] dependsOn." } };
  }
  const liveRoles = input.authorizedRoles ?? input.patchRoles ?? input.baseRoles;
  const revokedAdd = (input.patch.addNodes ?? []).find((n) => (n.kind ?? "role") === "role" && n.role && !liveRoles.has(n.role));
  if (revokedAdd) {
    const msg = `Node "${revokedAdd.id}" references unavailable or removed role "${revokedAdd.role}".`;
    return { result: { patched: false, invalidGraph: true, issues: [{ code: "unknown_role", nodeId: revokedAdd.id, message: msg }], error: msg } };
  }
  const mergedRoles = new Map<string, RoleSpec>(liveRoles);
  // Internal batches receive a worker subset. Only they can consult the
  // parent roster for a resolver. Historical snapshots never grant a new assignment.
  const authorized = (id: string) => liveRoles.get(id) ?? (!input.authorizedRoles && input.parkedNodeIds?.size ? input.baseRoles.get(id) : undefined);
  const patch = { ...input.patch, addNodes: input.patch.addNodes?.map(n => bindMergeResolver(n, authorized, true)) };
  for (const node of patch.addNodes ?? []) {
    const id = node.kind === "merge" ? node.merge?.resolverRoleId : node.role;
    if (id === undefined) continue;
    const role = authorized(id);
    if (node.kind === "merge") {
      const issue = resolverRoleIssue(node.id, id, role);
      if (issue) return { result: { patched: false, invalidGraph: true, issues: [issue], error: issue.message } };
    }
    const resolver = node.kind === "merge";
    const sameDefinition = (other?: RoleSpec) => !other || (role && isDeepStrictEqual(assignmentDefinition(other, resolver), assignmentDefinition(role, resolver)));
    if (!sameDefinition(input.state.roleSnapshots?.[id]) || !sameDefinition(input.patchRoles?.get(id))) {
      const message = 'Role "' + id + '" differs from its authorized definition. Use a distinct role ID for the new assignment.';
      return { result: { patched: false, invalidGraph: true, issues: [{ code: "unknown_role", nodeId: node.id, message }], error: message } };
    }
    if (role) mergedRoles.set(id, role);
  }
  for (const [id, r] of Object.entries(input.state.roleSnapshots ?? {})) mergedRoles.set(id, r);
  const nodeStatuses = Object.fromEntries(Object.entries(input.state.nodes).map(([k, v]) => [k, v.status]));
  const prevIds = new Set(input.state.nodeOrder);
  const validated = validateGraphPatch({
    currentSpec: input.state.spec, nodeStatuses, patch, roles: mergedRoles, isGitRepo: input.isGitRepo,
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
  const out = transitionFlow(patchedInput, { type: "GRAPH_PATCH", patch, validated }, input.nowIso, { isRoleReadOnly: input.isRoleReadOnly });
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
  return computeWorkspaceFingerprint(cwd).slice(0, 16);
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
  const measured = readGateMetrics(input.cwd, effCwd, input.config.parseJsonMetricsPath, input.stdout);
  const metricsNote = measured.error ?? (measured.source ? `Parsed metrics ${measured.source}` : "");
  const basePassed = !input.timedOut && input.exitCode === expectExit && !measured.error;
  const assertRes = basePassed && input.config.assertions?.length
    ? evaluateCheckAssertions({
        cwd: effCwd, workspaceRoot: input.cwd, assertions: input.config.assertions, observedCalls: [], gateStdout: input.stdout, gateCommand: input.config.command,
        gateMetrics: measured, stageId: input.stageId, currentTreeFp: fp,
      })
    : null;
  const assertBlocked = assertRes ? [...assertRes.failures, ...assertRes.pending] : [];
  const passed = basePassed && assertBlocked.length === 0;
  const evidence: VerificationEvidenceRecord = {
    command: input.config.command,
    exitCode: input.timedOut ? -1 : input.exitCode,
    ...(measured.metrics ? { metrics: measured.metrics } : {}),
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
      try { process.kill(-pid, "SIGTERM"); } catch { runWithDiagnostic("gate:kill", "SIGTERM child failed", () => child.kill("SIGTERM")); }
      killTimer = setTimeout(() => {
        try { process.kill(-pid, "SIGKILL"); } catch { runWithDiagnostic("gate:kill", "SIGKILL child failed", () => child.kill("SIGKILL")); }
        runWithDiagnostic("gate:kill", "Destroy child streams failed", () => { child.stdout?.destroy(); child.stderr?.destroy(); });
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

export { reconcileStoreHandoffUsage } from "./usage-ledger.ts";
