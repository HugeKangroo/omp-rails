import type { FlowBoardEntry, FlowEvent, FlowMachineState, FlowNodeSpec, NodeBrief } from "../core/graph-types.ts";
import { snapshotWorkspace } from "../core/fs.ts";
import { isRoleReadOnly } from "../core/policy.ts";
import type { EnhanceStore } from "../core/store.ts";
import type { EvidenceContractSpec, ExpectedCoverageSpec, HandoffEnvelope, Mandate, RoleSpec, VerificationScope } from "../core/types.ts";
import { verifyAcceptanceDeliverables, verifyDeliverableCoverage, verifyEvidenceGapConsistency } from "./handoff-coverage.ts";

const DEFAULT_MAX_BOARD_CHARS = 3_600;

export function formatNodeBrief(brief: NodeBrief | string | undefined, fallbackGoal: string): string {
  if (!brief) return `Goal: ${fallbackGoal}`;
  if (typeof brief === "string") return brief;
  const lines = [`Owns: ${brief.owns}`];
  if (brief.nonGoals?.length) lines.push("Non-goals / Constraints:", ...brief.nonGoals.map((g) => `- ${g}`));
  if (brief.acceptance.length) lines.push("Definition of Done:", ...brief.acceptance.map((a) => `- ${a}`));
  if (brief.contextRefs?.length) lines.push(`Context refs: ${brief.contextRefs.join(", ")}`);
  return lines.join("\n");
}

export function resolveLiveNodeBrief(
  specBrief: NodeBrief | string | undefined,
  mandate: Mandate,
  initialMandateRev: number,
  initialGoal?: string,
): string | undefined {
  if (mandate.rev <= initialMandateRev) {
    return specBrief ? formatNodeBrief(specBrief, mandate.goal) : undefined;
  }
  const header = `[Scope Revised · Mandate rev ${mandate.rev} — authoritative latest scope; supersedes initial draft]`;
  if (!specBrief || typeof specBrief === "string") {
    const baseOwns = !specBrief || (initialGoal && specBrief.trim() === initialGoal.trim())
      ? `Goal: ${mandate.goal}`
      : `Goal: ${mandate.goal}\nOriginal role focus (apply ONLY within revised scope): ${specBrief}`;
    const lines = [header, baseOwns];
    if (mandate.constraints.length) lines.push("Revised Constraints / Non-goals:", ...mandate.constraints.map((c) => `- ${c}`));
    if (mandate.acceptance.length) lines.push("Revised Definition of Done:", ...mandate.acceptance.map((a) => `- ${a}`));
    return lines.join("\n");
  }
  const mergedNonGoals = [...new Set([...(specBrief.nonGoals ?? []), ...mandate.constraints])];
  const effectiveAcceptance = mandate.acceptance.length > 0 ? mandate.acceptance : specBrief.acceptance;
  const effectiveOwns = initialGoal && specBrief.owns.trim() === initialGoal.trim() ? mandate.goal : specBrief.owns;
  const revised: NodeBrief = {
    owns: effectiveOwns,
    ...(mergedNonGoals.length ? { nonGoals: mergedNonGoals } : {}),
    acceptance: effectiveAcceptance,
    ...(specBrief.contextRefs?.length ? { contextRefs: specBrief.contextRefs } : {}),
  };
  return `${header}\n${formatNodeBrief(revised, mandate.goal)}`;
}

export function resolveLinearContractTargetIndex(roles: readonly RoleSpec[]): number {
  for (let i = roles.length - 1; i >= 0; i--) {
    if (!isRoleReadOnly(roles[i]!)) return i;
  }
  return roles.length - 1;
}

export function resolveGraphContractTargetNodeId(
  nodes: readonly FlowNodeSpec[],
  roleOf: (roleId: string) => RoleSpec | undefined,
): string | undefined {
  const rev = [...nodes].reverse();
  const finalPhase = rev.find((n) => n.kind === "role" && n.isFinalWorkflowPhase && n.role && !isRoleReadOnly(roleOf(n.role)));
  if (finalPhase) return finalPhase.id;
  return (
    rev.find((n) => n.kind === "role" && n.role && !isRoleReadOnly(roleOf(n.role)))
    ?? rev.find((n) => n.kind === "role")
  )?.id;
}

export function applyMandateMachineChecksToRole(
  role: RoleSpec,
  mandate: Mandate,
  opts: { isContractTarget: boolean; initialMandateRev: number },
): RoleSpec {
  if (!opts.isContractTarget) return role;
  const revised = mandate.rev > opts.initialMandateRev;
  const hasCov = mandate.expectedCoverage !== undefined;
  const hasCon = mandate.evidenceContracts !== undefined;
  if (!hasCov && !hasCon) return role;
  if (!revised && role.exit.expectedCoverage?.length && hasCov && !hasCon) return role;
  const nextCov = hasCov
    ? (revised
        ? (mandate.expectedCoverage!.length > 0 ? [...mandate.expectedCoverage!] : undefined)
        : (role.exit.expectedCoverage?.length ? role.exit.expectedCoverage : (mandate.expectedCoverage!.length > 0 ? [...mandate.expectedCoverage!] : undefined)))
    : role.exit.expectedCoverage;
  const nextCon = hasCon
    ? (revised
        ? (mandate.evidenceContracts!.length > 0 ? [...mandate.evidenceContracts!] : undefined)
        : (role.exit.evidenceContracts?.length ? role.exit.evidenceContracts : (mandate.evidenceContracts!.length > 0 ? [...mandate.evidenceContracts!] : undefined)))
    : role.exit.evidenceContracts;
  return {
    ...role,
    exit: {
      ...role.exit,
      expectedCoverage: nextCov,
      evidenceContracts: nextCon,
    },
  };
}

export type MandateCompletionGuardResult =
  | { ok: true; latestMandate: Mandate | null }
  | { ok: false; staleRev: number; latestMandate: Mandate; feedback: string };

export const PENDING_INPUT_HOLD_PREFIX = "Holding settlement pending user input adjudication";

export const formatPendingHoldReason = (openInputs: readonly { text: string }[]): string =>
  `${PENDING_INPUT_HOLD_PREFIX}: ${openInputs.map((p) => JSON.stringify(p.text)).join("; ")}`;

export async function waitForPendingInputAdjudication(
  store: EnhanceStore,
  flowId: string | null | undefined,
  mandateId: string,
  currentRev: number,
  signal?: AbortSignal,
  maxWaitMs = 5_000,
): Promise<{ settled: boolean; openInputs: Array<{ inputId: string; text: string }> }> {
  if (!flowId || store.isClosed()) return { settled: true, openInputs: [] };
  let open = store.listOpenPendingFlowInputs(flowId);
  if (open.length === 0) return { settled: true, openInputs: [] };
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (signal?.aborted || store.isClosed()) break;
    const latest = store.getMandate(mandateId);
    if (latest && latest.rev > currentRev) return { settled: true, openInputs: [] };
    open = store.listOpenPendingFlowInputs(flowId);
    if (open.length === 0) return { settled: true, openInputs: [] };
    await new Promise((r) => setTimeout(r, 50));
  }
  const latest = !store.isClosed() ? store.getMandate(mandateId) : null;
  if (latest && latest.rev > currentRev) return { settled: true, openInputs: [] };
  open = !store.isClosed() ? store.listOpenPendingFlowInputs(flowId) : [];
  return { settled: open.length === 0, openInputs: open.map((p) => ({ inputId: p.inputId, text: p.text })) };
}

export function evaluateMandateCompletionGuard(
  store: EnhanceStore,
  mandateId: string,
  env: { mandateRev: number } | null | undefined,
): MandateCompletionGuardResult {
  const latest = !store.isClosed() ? store.getMandate(mandateId) : null;
  if (!latest || !env || env.mandateRev >= latest.rev) return { ok: true, latestMandate: latest };
  const cons = latest.constraints.length ? `; constraints=[${latest.constraints.join("; ")}]` : "";
  const acc = latest.acceptance.length ? `; acceptance=[${latest.acceptance.join("; ")}]` : "";
  return {
    ok: false,
    staleRev: env.mandateRev,
    latestMandate: latest,
    feedback: `Mandate revised while stage was in flight (rev ${env.mandateRev} -> rev ${latest.rev}): goal="${latest.goal}"${cons}${acc}. Preserve still-valid artifacts/evidence and reconcile deliverables & verification against the revised scope.`,
  };
}

export function buildStaleMandateNodeEvent(input: {
  state: FlowMachineState; nodeId: string; readOnly: boolean; store: EnhanceStore; mandateId: string; env: HandoffEnvelope;
  onSynced?: (goal: string) => void;
}): FlowEvent | null {
  const hasDownstream = input.state.spec.nodes.some((n) => n.dependsOn.includes(input.nodeId) && input.state.nodes[n.id]?.status !== "skipped");
  if (hasDownstream) return null;
  const guard = evaluateMandateCompletionGuard(input.store, input.mandateId, input.env);
  if (guard.ok) return null;
  input.state.spec = { ...input.state.spec, goal: guard.latestMandate.goal };
  input.onSynced?.(guard.latestMandate.goal);
  return input.state.repairRound < input.state.maxRepairRounds
    ? { type: "NODE_REJECTED", nodeId: input.nodeId, handoff: input.env, targetNodeId: input.nodeId, feedback: guard.feedback }
    : { type: "NODE_BLOCKED", nodeId: input.nodeId, handoff: input.env, reason: guard.feedback };
}

export function verifyFinalFlowContracts(input: {
  cwd: string; mandate: Mandate | null; initialMandateRev?: number;
  roles: readonly RoleSpec[]; extraCoverage?: readonly ExpectedCoverageSpec[]; extraContracts?: readonly EvidenceContractSpec[];
  extraAcceptance?: readonly string[];
  finalEnvelope: HandoffEnvelope | null; scopes?: readonly (VerificationScope | undefined)[];
}): string | null {
  const m = input.mandate, revised = Boolean(m && m.rev > (input.initialMandateRev ?? 1));
  const mergedScope: VerificationScope | undefined = (() => {
    const valid = (input.scopes ?? [input.finalEnvelope?.verificationScope]).filter((s): s is VerificationScope => Boolean(s));
    if (valid.length === 0) return undefined;
    return {
      checked: [...new Set(valid.flatMap((s) => s.checked))],
      unchecked: [...new Set(valid.flatMap((s) => s.unchecked ?? []))],
      environmentGaps: [...new Set(valid.flatMap((s) => s.environmentGaps ?? []))],
      checks: valid.flatMap((s) => s.checks ?? []),
    };
  })();
  const covs: ExpectedCoverageSpec[] = m?.expectedCoverage !== undefined && revised
    ? [...m.expectedCoverage]
    : [...(m?.expectedCoverage ?? []), ...(input.extraCoverage ?? []), ...input.roles.flatMap((r) => r.exit.expectedCoverage ?? [])];
  const cons: EvidenceContractSpec[] = m?.evidenceContracts !== undefined && revised
    ? [...m.evidenceContracts]
    : [...(m?.evidenceContracts ?? []), ...(input.extraContracts ?? []), ...input.roles.flatMap((r) => r.exit.evidenceContracts ?? [])];
  const nodeAcc = !revised ? (input.extraAcceptance ?? []) : [];
  const hasDraftAcc = Boolean(m?.stageDraft?.baseRev === m?.rev && (m?.stageDraft?.acceptance.length ?? 0) > 0);
  try {
    if (covs.length > 0) verifyDeliverableCoverage(input.cwd, covs, mergedScope);
    if (cons.length > 0) verifyEvidenceGapConsistency(input.cwd, [], [], "", mergedScope, cons);
    if (m && (m.acceptance.length > 0 || hasDraftAcc || nodeAcc.length > 0)) {
      const afterPaths = [...snapshotWorkspace(input.cwd).keys()];
      verifyAcceptanceDeliverables({
        cwd: input.cwd, mandate: m, afterPaths, artifacts: input.finalEnvelope?.artifacts ?? [],
        observedCalls: [], verifiedFacts: input.finalEnvelope?.verifiedFacts ?? [], scope: mergedScope,
        finalDiskCheck: true, nodeAcceptance: nodeAcc, includeUserGlobal: true,
      });
    }
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export function finalizeMandateOrBlockState(
  state: FlowMachineState, store: EnhanceStore, mandateId: string, finalEnvelope: HandoffEnvelope | null,
): FlowMachineState {
  if (state.status !== "completed") return state;
  const guard = evaluateMandateCompletionGuard(store, mandateId, finalEnvelope);
  if (!guard.ok) return { ...state, status: "blocked", reason: guard.feedback };
  const roles = Object.values(state.roleSnapshots ?? {});
  const scopes = state.nodeOrder.map((id) => state.nodes[id]?.lastHandoff?.verificationScope).filter(Boolean);
  const extraAcceptance = state.spec.nodes
    .filter((n) => state.nodes[n.id]?.status !== "skipped")
    .flatMap((n) => (n.brief && typeof n.brief === "object" ? n.brief.acceptance : []));
  const diskErr = verifyFinalFlowContracts({
    cwd: state.cwd, mandate: guard.latestMandate, initialMandateRev: state.initialMandateRev,
    roles, extraCoverage: state.spec.nodes.flatMap((n) => n.expectedCoverage ?? []),
    extraContracts: state.spec.nodes.flatMap((n) => n.evidenceContracts ?? []), extraAcceptance,
    finalEnvelope, scopes: scopes.length > 0 ? scopes : [finalEnvelope?.verificationScope],
  });
  if (diskErr) return { ...state, status: "failed", reason: diskErr };
  const done = store.completeMandate(mandateId, finalEnvelope?.mandateRev);
  if (done || !finalEnvelope || store.getMandate(mandateId)?.rev === finalEnvelope.mandateRev) return state;
  return { ...state, status: "blocked", reason: `Mandate revised before completion (expected rev ${finalEnvelope?.mandateRev ?? "?"}).` };
}

export function appendBoardEntrySafe(
  store: EnhanceStore,
  flowId: string | null | undefined,
  entry: Omit<FlowBoardEntry, "seq" | "eventId" | "flowId" | "createdAt">,
): FlowBoardEntry | null {
  if (!flowId || store.isClosed()) return null;
  try {
    return store.appendFlowBoardEvent(flowId, entry);
  } catch {
    return null;
  }
}

export function renderBoardContextForNode(input: {
  store: EnhanceStore;
  flowId: string | null | undefined;
  nodeSpec: FlowNodeSpec;
  maxChars?: number;
}): string {
  const { store, flowId, nodeSpec } = input;
  if (!flowId || store.isClosed()) return "";
  const all = store.listFlowBoardEvents(flowId, { limit: 80 });
  if (all.length === 0) return "";
  const depSet = new Set(nodeSpec.dependsOn);
  const relevant = all.filter((e) => {
    if (e.kind === "brief") return false;
    if (e.target === nodeSpec.id || (nodeSpec.role && e.target === nodeSpec.role)) return true;
    if (e.nodeId && depSet.has(e.nodeId)) return true;
    return e.kind === "finding" || e.kind === "gate_result" || e.kind === "merge_result" || e.kind === "repair_feedback";
  });
  if (relevant.length === 0) return "";

  const budget = input.maxChars ?? DEFAULT_MAX_BOARD_CHARS;
  const lines: string[] = [];
  let used = 0;
  for (const e of relevant.slice(-24)) {
    const to = e.target && e.target !== "all" ? ` → @${e.target}` : "";
    const row = `#${e.seq ?? "?"} [${e.kind}] ${e.speaker}${to}: ${e.text.replace(/\s+/g, " ").trim()}`;
    const clipped = row.length > 320 ? `${row.slice(0, 319)}…` : row;
    if (used + clipped.length + 1 > budget) break;
    lines.push(clipped);
    used += clipped.length + 1;
  }
  return lines.length > 0 ? ["Shared Flow Board (recent verified findings & signals):", ...lines].join("\n") : "";
}
