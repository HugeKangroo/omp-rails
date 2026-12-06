import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DocDriftSummary } from "../../src/core/doc-drift.ts";
import type { FlowRunResult, HandoffEnvelope } from "../../src/core/types.ts";
import { enrichAuthoritativeFlowPayload } from "../../src/omp/flow-delivery.ts";
import { formatFlowEventReport } from "../../src/omp/hub-helpers.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { changedFiles } from "./delivery-fixtures.ts";
import { git } from "./delivery-graph-fixture.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function write(cwd: string, file: string, text: string) {
  const full = path.join(cwd, file);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, text);
}

function preview(baseline: Record<string, string>, writes: Record<string, string>, deletedFiles: string[] = []) {
  const cwd = mkdtempSync(path.join(tmpdir(), "phase71-doc-surfaces-"));
  cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.name", "Delivery test");
  git(cwd, "config", "user.email", "test@local");
  for (const [file, text] of Object.entries(baseline)) write(cwd, file, text);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "base");
  git(cwd, "switch", "-qc", "candidate");
  for (const file of deletedFiles) rmSync(path.join(cwd, file));
  for (const [file, text] of Object.entries(writes)) {
    // An input directory may be replaced by a regular file in the candidate.
    rmSync(path.join(cwd, file), { recursive: true, force: true });
    write(cwd, file, text);
  }
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "candidate");
  const sha = git(cwd, "rev-parse", "HEAD");
  const artifacts = changedFiles(cwd, ...Object.keys(writes));
  git(cwd, "switch", "-q", "main");

  const flowId = "doc-preview";
  const hub = createWorkspaceHub({ cwd }, { globalRolesDir: path.join(cwd, "roles-global"), pluginLockPath: path.join(cwd, "lock.json") });
  cleanup.push(() => hub.disposeAll());
  const ctx = { cwd, isProjectTrusted: () => true, sessionManager: { getSessionId: () => "doc-test" } };
  const ws = hub.getWorkspace(ctx), mandate = ws.store.upsertMandate({ goal: "Update configuration", flowId });
  const envelope: HandoffEnvelope = {
    id: "handoff", mandateId: mandate.id, mandateRev: mandate.rev, parentHandoffId: null, fromRole: "worker", toTarget: "user", verdict: "ready",
    summary: "Updated configuration", artifacts, deletedFiles, openRisks: [], verifiedFacts: [], feedbackForUpstream: null, observedUsage: null,
    createdAt: new Date().toISOString(),
  };
  const result: FlowRunResult = {
    status: "completed", steps: [], finalEnvelope: envelope, mergedRef: "candidate", mergedCommitSha: sha, netChangedFiles: [...Object.keys(writes), ...deletedFiles],
  };
  const report = (outcome = result) => formatFlowEventReport({ targetWs: ws, originWs: ws, ctx, flowId, mandate, roleChain: ["worker"], result: outcome });
  function capture(outcome = result) {
    const payload = enrichAuthoritativeFlowPayload(ws, outcome, { flowId, mandateId: mandate.id });
    const drift = payload.docDrift as DocDriftSummary | undefined;
    const hints = report(outcome).split("\n").filter(line => line.includes("Doc sync hint"));
    expect(hints).toHaveLength(drift ? 1 : 0);
    if (drift) expect(hints[0]).toContain(drift.summary);
    return { drift, payload };
  }
  function saveCheckpoint(status: "running" | "completed", target: Pick<FlowRunResult, "mergedRef" | "mergedCommitSha" | "netChangedFiles">) {
    ws.store.saveFlowCheckpoint({
      flowId, mandateId: mandate.id, goal: mandate.goal, roleChain: ["worker"], status, currentIndex: 0,
      repairRound: 0, maxRepairRounds: 1, lastHandoffId: null, updatedAt: new Date().toISOString(),
      snapshotJson: JSON.stringify({ graphSnapshot: { preset: "custom", waves: [["worker"]], nodes: [], ...target } }),
    });
  }
  return { cwd, result, report, capture, saveCheckpoint };
}

test("both surfaces use the completed candidate for document discovery despite main edits or an older running checkpoint", () => {
  const f = preview({ "README.md": "guide\n", "package.json": "{}" }, { "package.json": "{\"version\":\"2\"}" });
  rmSync(path.join(f.cwd, "README.md"));
  write(f.cwd, "docs/local.md", "local-only\n");
  const { netChangedFiles: _, ...legacy } = f.result;
  expect(f.capture(legacy).drift?.suggestedDocs).toEqual(["README.md"]);
  f.saveCheckpoint("running", { mergedRef: null });
  const valid = f.capture();
  expect(valid.drift?.suggestedDocs).toEqual(["README.md"]);
  expect(valid.payload.driftedArtifacts).toBeUndefined();
  git(f.cwd, "update-ref", "refs/heads/candidate", "refs/heads/main");
  const moved = f.capture();
  expect(moved.drift).toBeUndefined();
  expect(moved.payload.deliveryState).toBe("artifact_drift");
});

test("compatible completed metadata supplies a missing SHA, conflicting completed versions are reported by both surfaces", () => {
  const f = preview({ "README.md": "guide", "package.json": "{}" }, { "package.json": "v2" });
  f.saveCheckpoint("completed", { mergedRef: "candidate", mergedCommitSha: f.result.mergedCommitSha });
  const partial = { ...f.result, mergedCommitSha: null };
  expect(f.capture(partial).drift?.triggers).toEqual(["package.json"]);
  expect(f.report(partial)).toContain(`Delivery ref: candidate (${f.result.mergedCommitSha})`);
  f.saveCheckpoint("completed", { mergedRef: "candidate", mergedCommitSha: git(f.cwd, "rev-parse", "main") });
  const conflict = f.capture();
  expect(conflict.drift).toBeUndefined();
  expect(conflict.payload.deliveryTargetIssue).toBe("Conflicting delivery versions");
  expect(f.report()).toContain("Conflicting delivery versions");
});

test("an older running preview cannot supply the completed target or net changes", () => {
  const f = preview({ "README.md": "guide", "package.json": "{}" }, { "package.json": "v2" });
  f.saveCheckpoint("running", { mergedRef: "candidate", mergedCommitSha: f.result.mergedCommitSha, netChangedFiles: [] });
  expect(f.capture().drift?.triggers).toEqual(["package.json"]);
  const missing = { ...f.result, mergedRef: undefined, mergedCommitSha: undefined, netChangedFiles: undefined };
  const unresolved = f.capture(missing);
  expect(unresolved.drift).toBeUndefined();
  expect(unresolved.payload.deliveryTargetIssue).toBe("Missing completed delivery target");
  expect(f.report(missing)).toContain("Missing completed delivery target");
});

for (const [name, oldPath, newPath] of [
  ["file replaced by directory", "src/schema.ts", "src/schema.ts/data.json"],
  ["directory replaced by file", "src/config/schema.ts", "src/config"],
] as const) {
  test(`both surfaces accept the deleted contract path in a ${name} on preview and main`, () => {
    const f = preview({ "README.md": "guide\n", [oldPath]: "old" }, { [newPath]: "new" }, [oldPath]);
    function check(result: FlowRunResult) {
      const { drift, payload } = f.capture(result);
      expect(drift?.triggers).toEqual([oldPath]);
      expect(payload.driftedArtifacts).toBeUndefined();
    }
    check(f.result);
    git(f.cwd, "switch", "-q", "candidate");
    check({ ...f.result, mergedRef: null });
  });
}

test("receipt paths preserve significant whitespace through both summary and event", () => {
  const spacedRole = "roles/worker.md ", spacedReadme = " README.md";
  const f = preview({ "README.md": "guide\n", "package.json": "{}" },
    { "package.json": "{\"version\":\"2\"}", [spacedRole]: "role\n", [spacedReadme]: "guide\n" });
  const { drift, payload } = f.capture();
  expect(drift?.triggers).toEqual(["package.json", spacedRole]);
  expect(drift?.suggestedDocs).toEqual(["README.md"]);
  expect((payload.deliveredArtifacts as string[]).slice().sort()).toEqual([spacedReadme, "package.json", spacedRole].sort());
  expect(payload.driftedArtifacts).toBeUndefined();
});

test("an unrelated 40-file Git preview keeps the event-report main-thread heartbeat below 150 ms", async () => {
  const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`src/math-${i}.ts`, "x = 1"]));
  const f = preview({ "README.md": "guide\n" }, files);
  const start = performance.now();
  const heartbeat = new Promise<number>(resolve => setTimeout(() => resolve(performance.now() - start), 0));
  const event = f.report();
  expect(await heartbeat).toBeLessThan(150);
  expect(event).not.toContain("Doc sync hint");
});
