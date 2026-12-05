import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TurnTracker } from "../../src/core/policy.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { persistStageTranscript } from "../../src/core/transcript.ts";
import type { HandoffEnvelope } from "../../src/core/types.ts";
import { appendDecisionTrailRow, auditDecisionTrail, formatDecisionTrail } from "../../src/flow/decision-trail.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { planFlowChanges } from "../../src/flow/flow-changes.ts";
import { compileLinearChain } from "../../src/flow/graph.ts";
import { pruneJobFiles } from "../../src/jobs/job-lifecycle.ts";
import { clearDeliveryFixtures, dev, fixture, git } from "./delivery-graph-fixture.ts";

afterEach(clearDeliveryFixtures);
const now = new Date().toISOString();

test("paused diff shows raw edits without invoking clean, fsmonitor or textconv, and never follows a symlink", async () => {
  const { cwd, manager, flowId, store } = fixture(() => []);
  const { sandboxCwd } = await manager.prepareFlowSandbox!({ cwd, flowId });
  const marker = join(cwd, "side-effect"), file = join(sandboxCwd, "old.txt");
  const effect = 'printf touched > "' + marker + '"; ';
  git(cwd, "config", "filter.probe.clean", effect + "cat >/dev/null; printf 'original\\n'");
  git(cwd, "config", "diff.probe.textconv", effect + "cat");
  git(cwd, "config", "core.fsmonitor", effect + "true");
  writeFileSync(join(sandboxCwd, ".gitattributes"), "old.txt filter=probe diff=probe\n");
  writeFileSync(file, "raw edit\n");
  const cp = {
    ...store.getFlowCheckpoint(flowId)!, status: "blocked" as const,
    machineStateJson: JSON.stringify({ cwd, flowId, status: "blocked", nodes: { writer: { worktreePath: sandboxCwd } } }),
  };
  const preview = planFlowChanges(cwd, flowId, cp);
  expect(preview.diff()).toContain("+raw edit");
  expect(existsSync(marker)).toBe(false);
  writeFileSync(file, "x".repeat(260 * 1024));
  expect(preview.diff()).toContain("未核对");
  unlinkSync(file);
  const outside = join(cwd, "outside");
  writeFileSync(outside, "never-read-this");
  symlinkSync(outside, file);
  expect(preview.diff()).not.toContain("never-read-this");
  expect(existsSync(marker)).toBe(false);
});

test("GC checks common Git directory and mirrored project path before pruning real checkout logs", async () => {
  const { cwd, manager } = fixture(() => []);
  const project = join(cwd, "app");
  mkdirSync(project);
  writeFileSync(join(project, "nested"), "nested");
  git(cwd, "add", "app");
  git(cwd, "commit", "-qm", "nested");
  const store = new EnhanceStore(join(project, ".omp-enhance/state.sqlite"));
  try {
    const { worktreePath } = await manager.prepareNodeWorktree({ cwd: project, flowId: "retained", nodeId: "task" });
    const sibling = join(worktreePath, "../other");
    const foreign = join(cwd, ".omp-enhance/worktrees/foreign/task/app");
    mkdirSync(foreign, { recursive: true });
    git(join(foreign, ".."), "init", "-q");
    for (const [prefix, base] of [["ours", worktreePath], ["sibling", sibling], ["foreign", foreign]] as const) {
      const dir = join(base, ".omp-enhance/jobs");
      mkdirSync(dir, { recursive: true });
      for (let i = 0; i <= 50; i++) {
        const jobId = prefix + i, logPath = join(dir, jobId + ".log"), exitFilePath = join(dir, jobId + ".exit");
        store.saveJob({
          jobId, mandateId: null, hypothesisId: null, command: "true", cwd: base, pid: 0, pgid: 0, logPath, exitFilePath,
          status: "completed", exitCode: 0, startedAt: now, endedAt: new Date(i).toISOString(),
        });
        writeFileSync(logPath, "log");
        writeFileSync(exitFilePath, "0");
      }
      pruneJobFiles(store);
      for (const ext of [".log", ".exit"]) {
        expect(existsSync(join(dir, prefix + "50" + ext))).toBe(true);
        expect(existsSync(join(dir, prefix + "0" + ext))).toBe(prefix !== "ours");
      }
    }
  } finally { store.close(); }
});

test("decision audit cross-checks stage, revision, invocation and result, and labels faithfully recorded failures", () => {
  const { cwd, flowId, store, input } = fixture(() => []);
  const stageId = "s", nodeId = "n", toolCallId = "t";
  const proof = { stageId, toolCallId, command: "bun test", testedTreeFingerprint: "tree", exitCode: 0, outputSnippet: "pass" };
  const call = { ...proof, toolName: "bash", isError: false, executionOutcome: "ok", touchedPaths: [], timestamp: now };
  const envelope: HandoffEnvelope = {
    id: "h", stageId, nodeId, mandateId: input.mandate.id, mandateRev: 1, parentHandoffId: null, fromRole: "reviewer",
    toTarget: "user", verdict: "ready", summary: "claimed", artifacts: [], verifiedFacts: [], openRisks: [],
    feedbackForUpstream: null, observedUsage: null, createdAt: now, verificationEvidence: [proof],
  };
  appendDecisionTrailRow(cwd, flowId, { phase: "node_done", decision: "node:n", why: "claimed", evidence: "handoff:h", result: "succeeded" });
  const check = (changes = {}, receipt = envelope, saved = receipt) => {
    const stages = [{ stageId, nodeId, roleId: "reviewer", calls: [{ ...call, ...changes }], envelope: saved }];
    store.saveFlowCheckpoint({ ...store.getFlowCheckpoint(flowId)!, snapshotJson: JSON.stringify({ stages }) });
    store.saveHandoff(receipt);
    return auditDecisionTrail(cwd, flowId, store);
  };
  expect(check().ok).toBe(true);
  for (const changes of [
    { toolName: "read", executionOutcome: "not_executed", isError: true, command: undefined, exitCode: undefined },
    { toolName: "read" }, { isBackgroundLaunch: true }, { executionOutcome: "not_executed" }, { executionOutcome: undefined },
    { isError: true }, { command: "other" }, { exitCode: 1 }, { exitCode: undefined }, { stageId: "s2" },
    { testedTreeFingerprint: "changed" }, { testedTreeFingerprint: undefined }, { outputSnippet: "failed" },
  ]) expect(check(changes).ok).toBe(false);
  expect(check({}, { ...envelope, mandateRev: 2 }, envelope).ok).toBe(false);
  expect(check({}, { ...envelope, nodeId: "wrong" }).ok).toBe(false);
  const tracker = new TurnTracker();
  tracker.beginTurn(cwd);
  const failedCall = tracker.recordToolExecutionEnd(cwd, {
    stageId, toolCallId, toolName: "bash", input: { command: "bun test" }, exitCode: 1, isError: true, output: "failed",
  });
  expect(failedCall.testedTreeFingerprint).toBeTruthy();
  const failed = { ...proof, exitCode: 1, outputSnippet: "failed", testedTreeFingerprint: failedCall.testedTreeFingerprint! };
  const audit = check(failedCall, { ...envelope, verificationEvidence: [failed] });
  expect(audit.ok).toBe(true);
  expect(audit.recordedFailures).toBe(1);
  expect(formatDecisionTrail(audit)).toContain("failed execution");

  // A long completed watch reply loses its JSON suffix in the display excerpt.
  // The durable job ID must still bind the result to this command and revision.
  const job = {
    jobId: "long", executionTreeFingerprint: proof.testedTreeFingerprint, mandateId: input.mandate.id, mandateRev: 1, hypothesisId: null, command: "bun test", cwd,
    pid: 0, pgid: 0, logPath: "l", exitFilePath: "e", status: "completed" as const, exitCode: 0, startedAt: now, endedAt: now,
  };
  store.saveJob(job);
  const watched = tracker.recordToolExecutionEnd(cwd, {
    stageId, toolCallId: "watch", toolName: "enhance_job", input: { action: "watch", command: "bun test" },
    output: JSON.stringify({ job, tail: "long".repeat(250) }),
  });
  expect(watched.jobId).toBe("long");
  const record = { ...proof, metrics: watched.metrics, toolCallId: "watch", outputSnippet: watched.outputSnippet!, testedTreeFingerprint: watched.testedTreeFingerprint! };
  const receipt = { ...envelope, verificationEvidence: [record] };
  expect(check(watched, receipt).ok).toBe(true);
  store.saveJob({ ...job, mandateRev: 2 });
  expect(check(watched, receipt).ok).toBe(false);
});

for (const succeeds of [true, false]) test("gate audit requires a matching execution receipt, success=" + succeeds, async () => {
  const spec = compileLinearChain([dev], "audit", { maxRepairRounds: 0 });
  spec.nodes = [{ id: "check", kind: "gate", dependsOn: [], gate: { command: succeeds ? "test -f old.txt" : "false" } }];
  const { cwd, flowId, store, input } = fixture(() => [], spec);
  const result = await executeFlowGraph(input);
  const audit = auditDecisionTrail(cwd, flowId, store);
  expect(audit.rows.some(row => row.phase === "gate")).toBe(true);
  expect(audit.ok, JSON.stringify(audit.issues)).toBe(true);
  expect(audit.recordedFailures).toBe(succeeds ? 0 : 1);
  const env = result.finalState.nodes.check!.lastHandoff!;
  store.saveHandoff({ ...env, verificationEvidence: [{ ...env.verificationEvidence![0]!, command: "different" }] });
  expect(auditDecisionTrail(cwd, flowId, store).ok).toBe(false);
});

test("persisted transcript strips sensitive structured keys and embedded header strings", () => {
  const { cwd, flowId } = fixture(() => []);
  const file = persistStageTranscript({
    projectCwd: cwd, flowId, stageId: "s", roleId: "writer", modelLabel: "demo", execCwd: cwd,
    startedAt: now, endedAt: now, verdict: "ready", usage: null, assistantText: "Authorization: Bearer LEAK",
    messages: [{ role: "assistant", content: [{ type: "toolCall", arguments: { apiKey: "LEAK", nested: [{ token: "LEAK" }], status: "diagnostic" } }] }],
    observedCalls: [],
  });
  const rows = readFileSync(join(cwd, file!), "utf8");
  expect(rows).not.toContain("LEAK");
  expect(rows).toContain("diagnostic");
});
