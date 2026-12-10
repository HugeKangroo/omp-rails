import { createHash } from "node:crypto";
import { getBudgetPause } from "./budget-pause.ts";
import { resolutionDelivery } from "./merge-handoff.ts";
import { excludedBatchNodes } from "./swarm-selection.ts";
import { recordDiagnostic } from "../core/diagnostics.ts";
import type { EnhanceStore } from "../core/store.ts";
import { snapshotWorkspace, deletedFileIsAbsent, hasNestedFile, normalizeRelPath, verifyArtifactDigest } from "../core/fs.ts";
import path from "node:path";
import type { FlowMachineState, FlowNodeRuntime, PendingLanding } from "../core/graph-types.ts";
import type { ArtifactRecord, HandoffEnvelope } from "../core/types.ts";
import type { WorktreeManagerLike } from "./executor-gate.ts";
import { inspectCommitDiff, mismatchedPaths, verifyCommitPath, type CommitRange } from "./git-delivery.ts";

// This draft has a dedicated continuation: recheck its whole tree, then
// reuse it, request approval, or rerun the author according to its pause.
export function heldDraftNodeId(state: FlowMachineState): string | undefined {
  const pause = getBudgetPause(state);
  if (pause) return pause.kind === "critique" ? pause.nodeId : undefined;
  if (!state.pendingInputHeld) return undefined;
  const withFp = state.nodeOrder.find((id) => state.nodes[id]?.status === "ready" && state.nodes[id]?.lastHandoff && state.nodes[id]?.handoffWorkspaceFingerprint !== undefined);
  return withFp ?? state.nodeOrder.find((id) => state.nodes[id]?.status === "ready" && state.nodes[id]?.lastHandoff);
}

interface Expectations {
  expectedArtifacts: Map<string, ArtifactRecord>;
  expectedDeleted: Set<string>;
  enforceExactScope: boolean;
}

type WorkspaceRun = Pick<FlowMachineState, "flowId" | "cwd" | "mandateId">;

// Direct-workspace writers have no immutable candidate commit. Preserve the
// initial tree once, including local edits, across interrupted runs and retries.
export function captureWorkspaceBaseline(store: EnhanceStore, run: WorkspaceRun) {
  try {
    const digests = [...snapshotWorkspace(run.cwd)].map(([file, entry]) => [file, entry.sha256] as const);
    store.saveWorkspaceBaseline(run.flowId, run.mandateId, digests);
  } catch (error) {
    recordDiagnostic("flow:delivery_baseline", "Initial workspace inventory unavailable", { cwd: run.cwd, error });
  }
}

export function netWorkspaceChanges(store: EnhanceStore, run: WorkspaceRun, expected: Expectations): string[] | undefined {
  try {
    const before = store.getWorkspaceBaseline(run.flowId, run.mandateId);
    if (!before) return undefined;
    const files = [...expected.expectedDeleted].filter(file => before.has(file));
    for (const [file, artifact] of expected.expectedArtifacts) {
      if (before.get(file) !== artifact.sha256) files.push(file);
    }
    return files.sort();
  } catch (error) {
    recordDiagnostic("flow:delivery_baseline", "Cannot read the initial workspace inventory", { cwd: run.cwd, error });
    return undefined;
  }
}

function projectPath(raw: string) {
  const rel = normalizeRelPath(raw);
  if (!rel || path.isAbsolute(rel) || rel.split("/").some((p) => !p || p === ".." || p === ".")) {
    throw new Error(`Invalid delivery path: ${raw}`);
  }
  return rel;
}

function successfulReceipts(state: FlowMachineState) {
  // nodeOrder is the stable tie-breaker for receipts recorded in the same millisecond.
  const excluded = excludedBatchNodes(state);
  const nodes = state.nodeOrder.filter(id => !excluded.has(id)).map((id) => state.nodes[id]!)
    .filter((rt) => rt.status === "succeeded" && rt.lastHandoff)
    .sort((a, b) => a.waveIndex - b.waveIndex || (a.endedAt ?? "").localeCompare(b.endedAt ?? ""));
  return nodes.map(rt => resolutionDelivery(rt.lastHandoff!, rt.resolution));
}

export function deliveryEvidence(state: FlowMachineState) {
  const receipts = [successfulReceipts(state), state.reuseAttestations ?? []];
  return createHash("sha256").update(JSON.stringify(receipts)).digest("hex");
}

export function collectDeliveryExpectations(state: FlowMachineState, extra?: { artifacts?: readonly ArtifactRecord[]; deletedFiles?: readonly string[] }): Expectations {
  const receipts = successfulReceipts(state);
  if (!extra?.artifacts?.length && !extra?.deletedFiles?.length) return collectEnvelopeExpectations(receipts);
  return collectEnvelopeExpectations([...receipts, {
    id: "ho-combined-merge", mandateId: state.mandateId, mandateRev: state.reconciledMandateRev ?? 1, parentHandoffId: null,
    fromRole: "_delivery", toTarget: "user", verdict: "ready", summary: "Combined independent merge tips",
    artifacts: [...(extra.artifacts ?? [])], ...(extra.deletedFiles?.length ? { deletedFiles: [...extra.deletedFiles] } : {}),
    verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: "",
  }]);
}

// Earlier drafts and superseded attempts stay in history. Project the same
// successful receipts as landing, plus any separately persisted inspections.
export function publishedEnvelopes(machineStateJson: string | null | undefined, fallback: HandoffEnvelope[]): HandoffEnvelope[] {
  if (!machineStateJson) return fallback;
  let state: FlowMachineState;
  try { state = JSON.parse(machineStateJson); } catch { return fallback; }
  if (state?.status !== "completed" || !state.nodeOrder?.length || !state.nodes) return fallback;
  const receipts = successfulReceipts(state);
  if (!receipts.length) return fallback;
  const seen = new Set(receipts.map(e => e.id));
  for (const id of excludedBatchNodes(state)) {
    const handoff = state.nodes[id]?.lastHandoff;
    if (handoff) seen.add(handoff.id);
  }
  return [...receipts, ...fallback.filter(e => !seen.has(e.id) && e.verdict === "ready"
    && !e.deletedFiles?.length && e.artifacts.every(a => a.role === "inspected"))];
}

export function collectEnvelopeExpectations(
  envelopes: readonly HandoffEnvelope[], recordOwner?: (file: string, receipt: HandoffEnvelope) => void,
): Expectations {
  const expectedArtifacts = new Map<string, ArtifactRecord>(), expectedDeleted = new Set<string>();
  for (const envelope of envelopes) {
    for (const art of envelope.artifacts ?? []) {
      if (art.role === "inspected") continue;
      const rel = projectPath(art.path);
      expectedArtifacts.set(rel, art.path === rel ? art : { ...art, path: rel });
      expectedDeleted.delete(rel);
      recordOwner?.(rel, envelope);
    }
    for (const raw of envelope.deletedFiles ?? []) {
      const rel = projectPath(raw);
      expectedDeleted.add(rel);
      expectedArtifacts.delete(rel);
      recordOwner?.(rel, envelope);
    }
  }
  // An empty receipt authorizes an empty diff, including when blind critique is disabled.
  return { expectedArtifacts, expectedDeleted, enforceExactScope: true };
}

function* workspaceDeliveryIssues(cwd: string, expected: Expectations, exclude?: ReadonlySet<string>, liveFiles?: Iterable<string>) {
  for (const [rel, art] of expected.expectedArtifacts) {
    if (exclude?.has(rel)) continue;
    const result = verifyArtifactDigest(path.join(cwd, rel), art);
    if (!result.ok) yield { file: rel, reason: `reviewed artifact "${rel}": ${result.reason}` };
  }
  for (const rel of expected.expectedDeleted) {
    if (exclude?.has(rel)) continue;
    if (!deletedFileIsAbsent(cwd, rel, liveFiles ?? expected.expectedArtifacts.keys())) yield { file: rel, reason: `deleted artifact "${rel}" reappeared` };
  }
}

export function verifyWorkspaceDelivery(cwd: string, expected: Expectations, exclude?: ReadonlySet<string>): void {
  for (const issue of workspaceDeliveryIssues(cwd, expected, exclude)) throw new Error(issue.reason);
}

// A verified draft is evidence for resuming the same checkout, including an
// accepted reply awaiting dispatch. It never participates in final delivery.
export function recoveryHandoff(rt: FlowNodeRuntime) {
  const handoff = rt.lastHandoff;
  if (!handoff) return null;
  if (rt.status === "succeeded") return resolutionDelivery(handoff, rt.resolution);
  const active = ["waiting_input", "pending", "ready", "running"].includes(rt.status);
  if (active && rt.lastHandoffId === handoff.id && (rt.status === "waiting_input" || handoff.verdict === "needs_input"
      || rt.critiquePendingQuestions?.length || rt.critiqueClarifications?.length || rt.handoffWorkspaceFingerprint)) {
    return resolutionDelivery(handoff, rt.resolution);
  }
  return null;
}

// For a retained successor, start with the exact candidate its dispatch used.
// Apply only receipts produced in this checkout; an independent sibling's
// candidate or live edits cannot supersede these inputs.
export function driftedWorkspaceProducers(
  cwd: string, state: FlowMachineState, writers: readonly string[], candidate?: CommitRange & { consumer: string },
): Set<string> {
  const owners = new Map<string, string[]>(), drifted = new Set<string>();
  const excluded = excludedBatchNodes(state);
  const records = writers.filter(id => !excluded.has(id)).flatMap(id => {
    const rt = state.nodes[id]!, receipt = recoveryHandoff(rt);
    const at = rt.status === "succeeded" ? rt.endedAt : null;
    return receipt ? [{ rt, receipt, at: at ?? receipt.createdAt }] : [];
  }).sort((a, b) => a.at.localeCompare(b.at) || a.rt.waveIndex - b.rt.waveIndex);
  const producer = new Map(records.map(({ rt, receipt }) => [receipt.id, rt.nodeId]));
  const expected = collectEnvelopeExpectations(records.map(({ receipt }) => receipt), (file, receipt) => {
    const ids = owners.get(file) ?? [];
    ids.push(producer.get(receipt.id)!);
    owners.set(file, ids);
  });
  let liveFiles: string[] | undefined;
  if (candidate) {
    const inherited = inspectCommitDiff(candidate).filter(change => !owners.has(change.path));
    liveFiles = [...expected.expectedArtifacts.keys(), ...inherited.filter(c => c.after).map(c => c.path)];
    if (mismatchedPaths(cwd, inherited, "after", liveFiles).length) drifted.add(candidate.consumer);
  }
  const held = heldDraftNodeId(state);
  for (const issue of workspaceDeliveryIssues(cwd, expected, undefined, liveFiles)) {
    const ids = owners.get(issue.file)!, last = ids.at(-1)!;
    if (last === held) continue; // prepareHeldFlowResume owns this draft's drift handling.
    // Without an immutable base, removing a bad pending overlay also exposes
    // the superseded producer. Request its replay in the same recovery notice.
    if (!candidate && state.nodes[last]!.status !== "succeeded") for (const id of ids) drifted.add(id);
    else drifted.add(last);
  }
  return drifted;
}

type Candidate = Pick<PendingLanding, "baseRef" | "candidateCommitSha"> & Expectations & {
  cwd: string;
  worktreeManager: WorktreeManagerLike;
};

export function verifyCandidateObjects(input: Candidate) {
  const { cwd, baseRef, candidateCommitSha: commitSha, expectedArtifacts, expectedDeleted } = input;
  const changes = input.worktreeManager.inspectCommitDiff({ cwd, baseRef, commitSha });
  if (input.enforceExactScope) {
    const extra = changes.filter((c) => !expectedArtifacts.has(c.path) && !expectedDeleted.has(c.path));
    if (extra.length) throw new Error(`unverified/undeclared candidate changes: ${extra.map((c) => c.path).slice(0, 5).join(", ")}`);
  }
  // Unchanged reviewed paths also need a blob check. A checkout may be transformed by
  // attributes/filters and cannot by itself prove what the commit or patch contains.
  for (const [rel, art] of expectedArtifacts) {
    const reason = verifyCommitPath(cwd, commitSha, rel, art);
    if (reason) throw new Error(`reviewed artifact "${rel}" in candidate: ${reason}`);
  }
  for (const rel of expectedDeleted) {
    const reason = verifyCommitPath(cwd, commitSha, rel, null, hasNestedFile(rel, expectedArtifacts.keys()));
    if (reason) throw new Error(`deleted artifact "${rel}" ${reason} in candidate`);
  }
  return changes;
}

export function verifyCandidateCommitAgainstExpectations(input: Candidate & { verificationCwd: string }) {
  const changes = verifyCandidateObjects(input);
  verifyWorkspaceDelivery(input.verificationCwd, input);
  const drift = mismatchedPaths(input.verificationCwd, changes, "after");
  if (drift.length) throw new Error(`verification checkout drifted from candidate: ${drift.join(", ")}`);
  return changes.map(change => change.path);
}
