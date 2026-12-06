import { createHash } from "node:crypto";
import { resolutionDelivery } from "./merge-handoff.ts";
import { excludedBatchNodes } from "./swarm-selection.ts";
import { recordDiagnostic } from "../core/diagnostics.ts";
import type { EnhanceStore } from "../core/store.ts";
import { snapshotWorkspace, deletedFileIsAbsent, hasNestedFile, normalizeRelPath, verifyArtifactDigest } from "../core/fs.ts";
import path from "node:path";
import type { FlowMachineState, PendingLanding } from "../core/graph-types.ts";
import type { ArtifactRecord, HandoffEnvelope } from "../core/types.ts";
import type { WorktreeManagerLike } from "./executor-gate.ts";
import { mismatchedPaths, verifyCommitPath } from "./git-delivery.ts";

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

function successfulReceipts(state: FlowMachineState, include?: ReadonlySet<string>) {
  // nodeOrder is the stable tie-breaker for receipts recorded in the same millisecond.
  const excluded = excludedBatchNodes(state);
  const nodes = state.nodeOrder.filter(id => !excluded.has(id) && (!include || include.has(id))).map((id) => state.nodes[id]!)
    .filter((rt) => rt.status === "succeeded" && rt.lastHandoff)
    .sort((a, b) => (a.endedAt ?? "").localeCompare(b.endedAt ?? "") || a.waveIndex - b.waveIndex);
  return nodes.map(rt => resolutionDelivery(rt.lastHandoff!, rt.resolution));
}

export function deliveryEvidence(state: FlowMachineState) {
  const receipts = [successfulReceipts(state), state.reuseAttestations ?? []];
  return createHash("sha256").update(JSON.stringify(receipts)).digest("hex");
}

export function collectDeliveryExpectations(state: FlowMachineState): Expectations {
  return collectEnvelopeExpectations(successfulReceipts(state));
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

function* workspaceDeliveryIssues(cwd: string, expected: Expectations, exclude?: ReadonlySet<string>) {
  for (const [rel, art] of expected.expectedArtifacts) {
    if (exclude?.has(rel)) continue;
    const result = verifyArtifactDigest(path.join(cwd, rel), art);
    if (!result.ok) yield { file: rel, reason: `reviewed artifact "${rel}": ${result.reason}` };
  }
  for (const rel of expected.expectedDeleted) {
    if (exclude?.has(rel)) continue;
    if (!deletedFileIsAbsent(cwd, rel, expected.expectedArtifacts.keys())) yield { file: rel, reason: `deleted artifact "${rel}" reappeared` };
  }
}

export function verifyWorkspaceDelivery(cwd: string, expected: Expectations, exclude?: ReadonlySet<string>): void {
  for (const issue of workspaceDeliveryIssues(cwd, expected, exclude)) throw new Error(issue.reason);
}

// One mutable checkout can contain several successful writes to the same file.
// Resolve the last authoritative producer with the same projection used at landing.
export function driftedWorkspaceProducers(cwd: string, state: FlowMachineState, writers: readonly string[]): Set<string> {
  const owners = new Map<string, string>(), drifted = new Set<string>();
  const producer = new Map(writers.map(id => [state.nodes[id]!.lastHandoff!.id, id]));
  const expected = collectEnvelopeExpectations(successfulReceipts(state, new Set(writers)), (file, receipt) => {
    owners.set(file, producer.get(receipt.id)!);
  });
  for (const issue of workspaceDeliveryIssues(cwd, expected)) drifted.add(owners.get(issue.file)!);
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
