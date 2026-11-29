import type { FlowBoardEntry, FlowEvent, FlowMachineState, FlowNodeSpec, NodeBrief } from "../core/graph-types.ts";
import type { EnhanceStore } from "../core/store.ts";
import type { HandoffEnvelope, Mandate } from "../core/types.ts";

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

export type MandateCompletionGuardResult =
  | { ok: true; latestMandate: Mandate | null }
  | { ok: false; staleRev: number; latestMandate: Mandate; feedback: string };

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
  return !input.readOnly && input.state.repairRound < input.state.maxRepairRounds
    ? { type: "NODE_REJECTED", nodeId: input.nodeId, handoff: input.env, targetNodeId: input.nodeId, feedback: guard.feedback }
    : { type: "NODE_BLOCKED", nodeId: input.nodeId, handoff: input.env, reason: guard.feedback };
}

export function finalizeMandateOrBlockState(
  state: FlowMachineState, store: EnhanceStore, mandateId: string, finalEnvelope: HandoffEnvelope | null,
): FlowMachineState {
  if (state.status !== "completed") return state;
  const guard = evaluateMandateCompletionGuard(store, mandateId, finalEnvelope);
  const done = guard.ok ? store.completeMandate(mandateId, finalEnvelope?.mandateRev) : null;
  if (guard.ok && (done || !finalEnvelope || store.getMandate(mandateId)?.rev === finalEnvelope.mandateRev)) return state;
  const reason = !guard.ok ? guard.feedback : `Mandate revised before completion (expected rev ${finalEnvelope?.mandateRev ?? "?"}).`;
  return { ...state, status: "blocked", reason };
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
