import { excludedBatchNodes } from "./swarm-selection.ts";
import path from "node:path";
import type { FlowBoardEntry, FlowEvent, FlowMachineState, FlowNodeSpec, NodeBrief } from "../core/graph-types.ts";
import { verifyArtifactDigest, snapshotWorkspace } from "../core/fs.ts";
import { isRoleReadOnly } from "../core/policy.ts";
import type { EnhanceStore } from "../core/store.ts";
import type { EvidenceContractSpec, ExpectedCoverageSpec, HandoffEnvelope, Mandate, RoleSpec, VerificationScope } from "../core/types.ts";
import { computeAncestorMap } from "./graph.ts";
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

export function resolveLiveNodeBrief(specBrief: NodeBrief | string | undefined, mandate: Mandate, initialMandateRev: number, initialGoal?: string): string | undefined {
  if (mandate.rev <= initialMandateRev) return specBrief ? formatNodeBrief(specBrief, mandate.goal) : undefined;
  const header = `[Scope Revised · Mandate rev ${mandate.rev} — authoritative latest scope; supersedes initial draft]`;
  if (!specBrief || typeof specBrief === "string") {
    const baseOwns = !specBrief || (initialGoal && specBrief.trim() === initialGoal.trim())
      ? `Goal: ${mandate.goal}` : `Goal: ${mandate.goal}\nOriginal role focus (apply ONLY within revised scope): ${specBrief}`;
    const lines = [header, baseOwns];
    if (mandate.constraints.length) lines.push("Revised Constraints / Non-goals:", ...mandate.constraints.map((c) => `- ${c}`));
    if (mandate.acceptance.length) lines.push("Revised Definition of Done:", ...mandate.acceptance.map((a) => `- ${a}`));
    return lines.join("\n");
  }
  const mergedNonGoals = [...new Set([...(specBrief.nonGoals ?? []), ...mandate.constraints])];
  const effectiveOwns = initialGoal && specBrief.owns.trim() === initialGoal.trim() ? mandate.goal : specBrief.owns;
  const revised: NodeBrief = {
    owns: effectiveOwns, ...(mergedNonGoals.length ? { nonGoals: mergedNonGoals } : {}),
    acceptance: mandate.acceptance.length > 0 ? mandate.acceptance : specBrief.acceptance,
    ...(specBrief.contextRefs?.length ? { contextRefs: specBrief.contextRefs } : {}),
  };
  return `${header}\n${formatNodeBrief(revised, mandate.goal)}`;
}

export function resolveLinearContractTargetIndex(roles: readonly RoleSpec[]): number {
  for (let i = roles.length - 1; i >= 0; i--) if (!isRoleReadOnly(roles[i]!)) return i;
  return roles.length - 1;
}

export function resolveGraphContractTargetNodeId(nodes: readonly FlowNodeSpec[], roleOf: (roleId: string) => RoleSpec | undefined): string | undefined {
  const rev = [...nodes].reverse();
  const finalPhase = rev.find((n) => n.kind === "role" && n.isFinalWorkflowPhase && n.role && !isRoleReadOnly(roleOf(n.role)));
  return (finalPhase ?? rev.find((n) => n.kind === "role" && n.role && !isRoleReadOnly(roleOf(n.role))) ?? rev.find((n) => n.kind === "role"))?.id;
}

export function applyMandateMachineChecksToRole(role: RoleSpec, mandate: Mandate, opts: { isContractTarget: boolean; initialMandateRev: number }): RoleSpec {
  if (!opts.isContractTarget) return role;
  const revised = mandate.rev > opts.initialMandateRev, hasCov = mandate.expectedCoverage !== undefined, hasCon = mandate.evidenceContracts !== undefined;
  if (!hasCov && !hasCon) return role;
  if (!revised && role.exit.expectedCoverage?.length && hasCov && !hasCon) return role;
  const nextCov = hasCov ? (revised ? (mandate.expectedCoverage!.length > 0 ? [...mandate.expectedCoverage!] : undefined) : (role.exit.expectedCoverage?.length ? role.exit.expectedCoverage : (mandate.expectedCoverage!.length > 0 ? [...mandate.expectedCoverage!] : undefined))) : role.exit.expectedCoverage;
  const nextCon = hasCon ? (revised ? (mandate.evidenceContracts!.length > 0 ? [...mandate.evidenceContracts!] : undefined) : (role.exit.evidenceContracts?.length ? role.exit.evidenceContracts : (mandate.evidenceContracts!.length > 0 ? [...mandate.evidenceContracts!] : undefined))) : role.exit.evidenceContracts;
  return { ...role, exit: { ...role.exit, expectedCoverage: nextCov, evidenceContracts: nextCon } };
}

export type MandateCompletionGuardResult = { ok: true; latestMandate: Mandate | null } | { ok: false; staleRev: number; latestMandate: Mandate; feedback: string };
export const PENDING_INPUT_HOLD_PREFIX = "Holding settlement pending user input adjudication";
export const formatPendingHoldReason = (openInputs: readonly { text: string }[]): string => `${PENDING_INPUT_HOLD_PREFIX}: ${openInputs.map((p) => JSON.stringify(p.text)).join("; ")}`;

export async function waitForPendingInputAdjudication(store: EnhanceStore, flowId: string | null | undefined, mandateId: string, currentRev: number, signal?: AbortSignal, maxWaitMs = 5_000): Promise<{ settled: boolean; openInputs: Array<{ inputId: string; text: string }> }> {
  if (!flowId || store.isClosed()) return { settled: true, openInputs: [] };
  let open = store.listOpenPendingFlowInputs(flowId);
  if (open.length === 0) return { settled: true, openInputs: [] };
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline && !signal?.aborted && !store.isClosed()) {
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

export function evaluateMandateCompletionGuard(store: EnhanceStore, mandateId: string, env: { mandateRev: number } | null | undefined): MandateCompletionGuardResult {
  const latest = !store.isClosed() ? store.getMandate(mandateId) : null;
  if (!latest || !env || env.mandateRev >= latest.rev) return { ok: true, latestMandate: latest };
  const cons = latest.constraints.length ? `; constraints=[${latest.constraints.join("; ")}]` : "";
  const acc = latest.acceptance.length ? `; acceptance=[${latest.acceptance.join("; ")}]` : "";
  return { ok: false, staleRev: env.mandateRev, latestMandate: latest, feedback: `Mandate revised while stage was in flight (rev ${env.mandateRev} -> rev ${latest.rev}): goal="${latest.goal}"${cons}${acc}. Preserve still-valid artifacts/evidence and reconcile deliverables & verification against the revised scope.` };
}

const PRESENTATION_STOPWORDS = new Set([
  "write", "written", "report", "reported", "output", "print", "printed", "publish", "published", "render", "rendered",
  "display", "show", "format", "formatted", "formatting", "style", "styled", "all", "capitals", "capital", "uppercase",
  "lowercase", "markdown", "json", "csv", "tsv", "html", "yaml", "xml", "table", "bullet", "bullets", "prefix", "suffix",
  "header", "title", "pretty", "indent", "usd", "with", "in", "the", "a", "an", "to", "as", "of", "for", "and", "by", "into", "from", "please",
]);
const CJK_PRESENTATION_RE = /全大写|全小写|大写|小写|格式|排版|样式|输出|写入|打印|展示|汇报|前缀|后缀|标题|表格|单位|请|把|将|中|的|为|成|以/g;

function extractOrderedSemanticTokens(text: string): string[] {
  const cleaned = text.toLowerCase().replace(CJK_PRESENTATION_RE, " ");
  const tokens: string[] = [];
  for (const m of cleaned.matchAll(/[a-z0-9_.-]+|[\u4e00-\u9fff]+|[+\-*/=<>−]/g)) {
    const t = m[0]!;
    if (/^[a-z0-9_.-]+$/.test(t)) { if (!PRESENTATION_STOPWORDS.has(t)) tokens.push(t); }
    else tokens.push(t);
  }
  return tokens;
}
const sameTokenSeq = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

export function isNodeValidlyReused(state: FlowMachineState, nodeId: string, targetRev: number): boolean {
  const att = (state.reuseAttestations ?? []).find((a) => a.nodeId === nodeId && a.toRev === targetRev && a.reason.trim().length > 0);
  if (!att) return false;
  const ho = state.nodes[nodeId]?.lastHandoff;
  const shaEntries = Object.entries(att.artifactShas);
  if (shaEntries.length === 0 && (ho?.externalSources?.length ?? 0) === 0) return false;
  for (const [rel, expectedSha] of shaEntries) {
    if (!verifyArtifactDigest(path.resolve(state.cwd, rel), { sha256: expectedSha }).ok) return false;
  }
  if (att.fromGoal !== undefined && att.toGoal !== undefined) {
    if (!sameTokenSeq(extractOrderedSemanticTokens(att.fromGoal), extractOrderedSemanticTokens(att.toGoal))) return false;
    if (!sameTokenSeq(extractOrderedSemanticTokens((att.fromAcceptance ?? []).join("\n")), extractOrderedSemanticTokens((att.toAcceptance ?? []).join("\n")))) return false;
    if (!sameTokenSeq(extractOrderedSemanticTokens((att.fromConstraints ?? []).join("\n")), extractOrderedSemanticTokens((att.toConstraints ?? []).join("\n")))) return false;
  }
  return true;
}

export function collectStaleMandateRootNodeIds(state: FlowMachineState, targetRev: number, extraStaleNodeId?: string): string[] {
  const ancMap = computeAncestorMap(state.spec.nodes), stale = new Set<string>();
  for (const id of state.nodeOrder) {
    const rt = state.nodes[id];
    if (!rt || rt.status === "skipped") continue;
    if (id === extraStaleNodeId || (rt.lastHandoff && rt.lastHandoff.mandateRev < targetRev && !isNodeValidlyReused(state, id, targetRev))) stale.add(id);
  }
  return [...stale].filter((id) => ![...(ancMap.get(id) ?? [])].some((a) => stale.has(a)));
}

export function buildStaleMandateNodeEvent(input: {
  state: FlowMachineState;
  nodeId: string;
  stageId?: string;
  readOnly: boolean;
  store: EnhanceStore;
  mandateId: string;
  env: HandoffEnvelope;
  onSynced?: (goal: string) => void;
}): FlowEvent | null {
  const latest = !input.store.isClosed() ? input.store.getMandate(input.mandateId) : null;
  if (!latest) return null;
  const ancs = computeAncestorMap(input.state.spec.nodes).get(input.nodeId) ?? new Set<string>();
  const staleAncRevs = [...ancs].filter((id) => Boolean(input.state.nodes[id]?.lastHandoff && input.state.nodes[id]!.lastHandoff!.mandateRev < latest.rev && !isNodeValidlyReused(input.state, id, latest.rev))).map((id) => input.state.nodes[id]!.lastHandoff!.mandateRev);
  if (input.env.mandateRev >= latest.rev && staleAncRevs.length === 0) return null;
  const guard = evaluateMandateCompletionGuard(input.store, input.mandateId, { mandateRev: Math.min(input.env.mandateRev, ...staleAncRevs) });
  if (guard.ok) return null;
  input.onSynced?.(guard.latestMandate.goal);
  const roots = collectStaleMandateRootNodeIds(input.state, guard.latestMandate.rev, input.env.mandateRev < guard.latestMandate.rev ? input.nodeId : undefined);
  const targets = roots.length > 0 ? roots : [input.nodeId];
  const isNewRevision = (input.state.reconciledMandateRev ?? 0) < guard.latestMandate.rev;
  const MAX_USER_REVISIONS = 20;
  // maxRepairRounds === 0 opts into strict single-pass execution (block instead of re-running on stale rev);
  // when maxRepairRounds >= 1, user mandate revisions count independently against MAX_USER_REVISIONS.
  if (
    input.state.maxRepairRounds === 0
    || (isNewRevision ? (input.state.revisionCount ?? 0) >= MAX_USER_REVISIONS : input.state.repairRound >= input.state.maxRepairRounds)
  ) {
    return {
      type: "NODE_BLOCKED", nodeId: input.nodeId, ...(input.stageId ? { stageId: input.stageId } : {}),
      handoff: input.env, reason: guard.feedback, syncedGoal: guard.latestMandate.goal,
    };
  }
  if (isNewRevision) {
    return {
      type: "MANDATE_REVISED", mandateRev: guard.latestMandate.rev, goal: guard.latestMandate.goal,
      targetNodeIds: targets, feedback: guard.feedback, fromNodeId: input.nodeId, handoff: input.env,
    };
  }
  return {
    type: "NODE_REJECTED", nodeId: input.nodeId, ...(input.stageId ? { stageId: input.stageId } : {}),
    handoff: input.env, targetNodeId: targets[0]!, feedback: guard.feedback, syncedGoal: guard.latestMandate.goal,
  };
}

export function verifyFinalFlowContracts(input: { cwd: string; mandate: Mandate | null; initialMandateRev?: number; roles: readonly RoleSpec[]; extraCoverage?: readonly ExpectedCoverageSpec[]; extraContracts?: readonly EvidenceContractSpec[]; extraAcceptance?: readonly string[]; finalEnvelope: HandoffEnvelope | null; scopes?: readonly (VerificationScope | undefined)[] }): string | null {
  const m = input.mandate, revised = Boolean(m && m.rev > (input.initialMandateRev ?? 1));
  const valid = (input.scopes ?? [input.finalEnvelope?.verificationScope]).filter((s): s is VerificationScope => Boolean(s));
  const mergedScope: VerificationScope | undefined = valid.length ? { checked: [...new Set(valid.flatMap((s) => s.checked))], unchecked: [...new Set(valid.flatMap((s) => s.unchecked ?? []))], environmentGaps: [...new Set(valid.flatMap((s) => s.environmentGaps ?? []))], checks: valid.flatMap((s) => s.checks ?? []) } : undefined;
  const covs: ExpectedCoverageSpec[] = m?.expectedCoverage !== undefined && revised ? [...m.expectedCoverage] : [...(m?.expectedCoverage ?? []), ...(input.extraCoverage ?? []), ...input.roles.flatMap((r) => r.exit.expectedCoverage ?? [])];
  const cons: EvidenceContractSpec[] = m?.evidenceContracts !== undefined && revised ? [...m.evidenceContracts] : [...(m?.evidenceContracts ?? []), ...(input.extraContracts ?? []), ...input.roles.flatMap((r) => r.exit.evidenceContracts ?? [])];
  const nodeAcc = !revised ? (input.extraAcceptance ?? []) : [], hasDraftAcc = Boolean(m?.stageDraft?.baseRev === m?.rev && (m?.stageDraft?.acceptance.length ?? 0) > 0);
  try {
    if (covs.length > 0) verifyDeliverableCoverage(input.cwd, covs, mergedScope);
    if (cons.length > 0) verifyEvidenceGapConsistency(input.cwd, [], [], "", mergedScope, cons);
    if (m && (m.acceptance.length > 0 || hasDraftAcc || nodeAcc.length > 0)) {
      verifyAcceptanceDeliverables({ cwd: input.cwd, mandate: m, afterPaths: [...snapshotWorkspace(input.cwd).keys()], artifacts: input.finalEnvelope?.artifacts ?? [], observedCalls: [], verifiedFacts: input.finalEnvelope?.verifiedFacts ?? [], scope: mergedScope, finalDiskCheck: true, nodeAcceptance: nodeAcc, includeUserGlobal: true });
    }
    return null;
  } catch (err) { return err instanceof Error ? err.message : String(err); }
}

export function finalizeMandateOrBlockState(state: FlowMachineState, store: EnhanceStore, mandateId: string, finalEnvelope: HandoffEnvelope | null, verificationCwd?: string): FlowMachineState {
  if (state.status !== "completed") return state;
  const guard = evaluateMandateCompletionGuard(store, mandateId, finalEnvelope);
  if (!guard.ok) return { ...state, status: "blocked", reason: guard.feedback };
  if (guard.latestMandate) {
    const staleAncs = collectStaleMandateRootNodeIds(state, guard.latestMandate.rev);
    if (staleAncs.length > 0) return { ...state, status: "blocked", reason: `Upstream node(s) [${staleAncs.join(", ")}] hold unattested receipts older than Mandate rev ${guard.latestMandate.rev}.` };
  }
  const excluded = excludedBatchNodes(state);
  const active = state.spec.nodes.filter(n => !excluded.has(n.id) && !(n.workPackageId && state.nodes[n.id]?.status === "skipped"));
  const roles = Object.values(state.roleSnapshots ?? {}).filter(role =>
    active.some(n => n.role === role.id) || !state.spec.nodes.some(n => n.role === role.id));
  const scopes = active.map(n => state.nodes[n.id]?.lastHandoff?.verificationScope).filter(Boolean);
  const extraAcceptance = active.filter(n => state.nodes[n.id]?.status !== "skipped").flatMap((n) => (n.brief && typeof n.brief === "object" ? n.brief.acceptance : []));
  const diskErr = verifyFinalFlowContracts({ cwd: verificationCwd ?? state.cwd, mandate: guard.latestMandate, initialMandateRev: state.initialMandateRev, roles, extraCoverage: active.flatMap((n) => n.expectedCoverage ?? []), extraContracts: active.flatMap((n) => n.evidenceContracts ?? []), extraAcceptance, finalEnvelope, scopes: scopes.length > 0 ? scopes : [finalEnvelope?.verificationScope] });
  if (diskErr) return { ...state, status: "failed", reason: diskErr };
  return state;
}

// The mandate remains open throughout late-input adjudication, verification and landing.
export function completeDeliveredMandate(state: FlowMachineState, store: EnhanceStore, mandateId: string, finalEnvelope: HandoffEnvelope | null): FlowMachineState {
  const done = store.completeMandate(mandateId, finalEnvelope?.mandateRev);
  if (done || !finalEnvelope || store.getMandate(mandateId)?.rev === finalEnvelope.mandateRev) return state;
  return { ...state, status: "blocked", reason: `Mandate revised before completion (expected rev ${finalEnvelope?.mandateRev ?? "?"}).` };
}

export function appendBoardEntrySafe(store: EnhanceStore, flowId: string | null | undefined, entry: Omit<FlowBoardEntry, "seq" | "eventId" | "flowId" | "createdAt">): FlowBoardEntry | null {
  if (!flowId || store.isClosed()) return null;
  try { return store.appendFlowBoardEvent(flowId, entry); } catch { return null; }
}

export function renderBoardContextForNode(input: { store: EnhanceStore; flowId: string | null | undefined; nodeSpec: FlowNodeSpec; allNodes?: readonly FlowNodeSpec[]; maxChars?: number }): string {
  const { store, flowId, nodeSpec } = input;
  if (!flowId || store.isClosed()) return "";
  const all = store.listFlowBoardEvents(flowId, { limit: 200, latest: true });
  if (all.length === 0) return "";
  const ancestors = input.allNodes?.length ? (computeAncestorMap(input.allNodes).get(nodeSpec.id) ?? new Set(nodeSpec.dependsOn)) : new Set(nodeSpec.dependsOn);
  const knownNodeIds = new Set((input.allNodes ?? []).map((n) => n.id));
  const relevant = all.filter((e) => {
    if (e.kind === "brief" || e.speaker === "reuse_attestation") return false;
    const target = e.target?.trim() || null;
    if (target && target !== "all") {
      if (target === nodeSpec.id || (e.nodeId && target === e.nodeId && ancestors.has(e.nodeId))) return true;
      return Boolean(nodeSpec.role && target === nodeSpec.role && !knownNodeIds.has(target));
    }
    if (e.nodeId === nodeSpec.id || (e.nodeId && ancestors.has(e.nodeId))) return true;
    if (e.nodeId && knownNodeIds.has(e.nodeId)) return false;
    return e.kind === "gate_result" || e.kind === "merge_result" || e.kind === "repair_feedback" || e.speaker === "coordinator";
  });
  if (relevant.length === 0) return "";
  const budget = input.maxChars ?? DEFAULT_MAX_BOARD_CHARS, lines: string[] = [];
  let used = 0;
  for (let i = relevant.length - 1; i >= Math.max(0, relevant.length - 24); i--) {
    const e = relevant[i]!, to = e.target && e.target !== "all" ? ` → @${e.target}` : "";
    const row = `#${e.seq ?? "?"} [${e.kind}] ${e.speaker}${to}: ${e.text.replace(/\s+/g, " ").trim()}`;
    const clipped = row.length > 320 ? `${row.slice(0, 319)}…` : row;
    if (used + clipped.length + 1 > budget && lines.length > 0) break;
    lines.push(clipped); used += clipped.length + 1;
  }
  lines.reverse();
  return lines.length > 0 ? ["Shared Flow Board (recent verified findings & signals):", ...lines].join("\n") : "";
}
