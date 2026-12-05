import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { computeWorkspaceFingerprint } from "../../src/core/fs.ts";
import { TurnTracker } from "../../src/core/policy.ts";
import { auditDecisionTrail, appendDecisionTrailRow } from "../../src/flow/decision-trail.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { compileLinearChain } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { reconcileSingleJob, startBackgroundJob } from "../../src/jobs/runner.ts";
import { buildStageCompanionTools } from "../../src/omp/tools.ts";
import { clearDeliveryFixtures, dev, fixture } from "./delivery-graph-fixture.ts";

afterEach(clearDeliveryFixtures);

test("background verification retains its launch tree across poll, audit and legacy receipt reads", async () => {
  const { cwd, flowId, store, input: { mandate } } = fixture(() => []);
  const stageId = "review", nodeId = "reviewer", command = "bun test smoke.test.ts";
  const file = join(cwd, "smoke.test.ts");
  const set = (value: boolean) => writeFileSync(file, `import { test, expect } from "bun:test"; test("check", () => expect(${value}).toBe(true));\n`);
  set(true);
  const originalTree = computeWorkspaceFingerprint(cwd);
  const launched = startBackgroundJob({ store, cwd, mandateId: mandate.id, command, inputPaths: ["smoke.test.ts"] });
  for (let i = 0; i < 150 && reconcileSingleJob(store, launched.jobId)?.status === "running"; ++i) await Bun.sleep(20);
  const completed = store.getJob(launched.jobId)!;
  expect(completed.exitCode).toBe(0);
  expect(completed.executionTreeFingerprint).toBe(originalTree);
  const role = { ...dev, permissions: { tools: ["bash", "enhance_job"], writable: ["**"] },
    exit: { ...dev.exit, requireTestExecution: true, requiredChecks: [command] } };
  const tracker = new TurnTracker();
  tracker.beginTurn(cwd);
  const tools = buildStageCompanionTools({}, { cwd, store, role, mandate, stageId, nodeId, flowId } as any, { supervisorEnabled: false } as any);
  const tool = tools.find(t => t.name === "enhance_job")!;
  const poll = async (id: string, jobId = launched.jobId) => {
    const params = { action: "tail", jobId };
    const result = await tool.execute(id, params);
    expect(result.isError).not.toBe(true);
    return tracker.recordToolExecutionEnd(cwd, { stageId, toolCallId: id, toolName: "enhance_job", input: params, result });
  };
  const handoff = (call: Awaited<ReturnType<typeof poll>>) => createAndVerifyHandoff({
    cwd, store, flowId, mandate, role, nodeId, stageId, verdict: "ready", summary: "Checked", observedCalls: [call],
    baselineSnapshot: tracker.getBaselineSnapshot(cwd),
  });
  const first = await poll("first");
  const env = handoff(first);
  const stages = [{ stageId, nodeId, roleId: role.id, calls: [first], envelope: env }];
  store.saveFlowCheckpoint({ ...store.getFlowCheckpoint(flowId)!, snapshotJson: JSON.stringify({ stages }) });
  appendDecisionTrailRow(cwd, flowId, { phase: "node_done", decision: "node:" + nodeId, why: "Checked", evidence: "handoff:" + env.id, result: "succeeded" });
  expect(auditDecisionTrail(cwd, flowId, store).ok).toBe(true);

  set(false);
  expect(Bun.spawnSync(["bun", "test", "smoke.test.ts"], { cwd }).exitCode).toBe(1);
  const stale = await poll("later");
  expect(stale.testedTreeFingerprint).toBe(originalTree);
  expect(() => handoff(stale)).toThrow(/current workspace/);
  expect(() => handoff({ ...stale, testedTreeFingerprint: computeWorkspaceFingerprint(cwd) })).toThrow();
  expect(auditDecisionTrail(cwd, flowId, store).ok).toBe(true); // Historical run still binds its original tree.

  const db = new Database(store.dbPath);
  try { db.query("UPDATE jobs SET execution_tree_fingerprint = NULL WHERE job_id = ?").run(launched.jobId); }
  finally { db.close(); }
  set(true);
  const legacy = await poll("legacy");
  expect(legacy.testedTreeFingerprint).toBeUndefined();
  expect(() => handoff(legacy)).toThrow();
  expect(auditDecisionTrail(cwd, flowId, store).ok).toBe(false);
}, 15000);

test.each([false, true])("a job can attest its own report after its launcher exits; edit before first poll=%s", async edit => {
  const { cwd, store, input: { mandate }, flowId } = fixture(() => []);
  const command = "bun test training.test.ts";
  const source = join(cwd, "training.test.ts");
  writeFileSync(source, `
    import { existsSync, writeFileSync } from "node:fs";
    import { test } from "bun:test";
    test("training emits a report", async () => {
      for (let i = 0; i < 200 && !existsSync(".omp-enhance/release"); ++i) await Bun.sleep(10);
      if (!existsSync(".omp-enhance/release")) throw new Error("launcher did not exit");
      writeFileSync("metrics.json", JSON.stringify({ loss: 0.5 }));
    });
  `);
  const original = computeWorkspaceFingerprint(cwd);
  const launcher = Bun.spawnSync([process.execPath, "-e", `
    import { startBackgroundJob } from "./src/jobs/runner.ts";
    import { EnhanceStore } from "./src/core/store.ts";
    const [db, cwd, mandateId, command] = process.argv.slice(1);
    const store = new EnhanceStore(db);
    const job = startBackgroundJob({ store, cwd, mandateId, command, idempotencyKey: "train", inputPaths: ["training.test.ts"] });
    console.log(job.jobId);
    store.close();
  `, store.dbPath, cwd, mandate.id, command], { cwd: join(import.meta.dir, "../..") });
  expect(launcher.exitCode, launcher.stderr.toString()).toBe(0);
  const jobId = launcher.stdout.toString().trim();
  const launched = store.getJob(jobId)!;
  expect(launched.executionTreeFingerprint).toBe(original);
  writeFileSync(join(cwd, ".omp-enhance/release"), "ready");
  for (let i = 0; i < 200 && !existsSync(launched.exitFilePath); ++i) await Bun.sleep(20);
  expect(existsSync(launched.exitFilePath)).toBe(true);
  const completed = computeWorkspaceFingerprint(cwd);
  expect(completed).not.toBe(original);
  expect(JSON.parse(readFileSync(join(cwd, "metrics.json"), "utf8"))).toEqual({ loss: 0.5 });
  if (edit) writeFileSync(source, "throw new Error('new code');");
  const role = { ...dev, permissions: { tools: ["bash", "enhance_job"], writable: ["**"] },
    exit: { ...dev.exit, requireTestExecution: true, requiredChecks: [command] } };
  const stageId = "review", nodeId = "qa", tracker = new TurnTracker();
  tracker.beginTurn(cwd);
  // Exercise the reservation path as well as ordinary reconciliation.
  if (!edit) {
    const retry = startBackgroundJob({ store, cwd, command, mandateId: mandate.id, idempotencyKey: "train", inputPaths: ["training.test.ts"] });
    expect(retry.jobId).toBe(jobId);
  }
  const tools = buildStageCompanionTools({}, { cwd, store, role, mandate, stageId, nodeId, flowId } as any, { supervisorEnabled: false } as any);
  const tool = tools.find(t => t.name === "enhance_job")!, input = { action: "tail", jobId };
  for (let i = 0; i < 50 && reconcileSingleJob(store, jobId)?.status === "running"; ++i) await Bun.sleep(10);
  const result = await tool.execute("poll", input);
  const call = tracker.recordToolExecutionEnd(cwd, { stageId, toolCallId: "poll", toolName: "enhance_job", input, result });
  expect(store.getJob(jobId)?.terminalTreeFingerprint).toBe(completed);
  expect(call.testedTreeFingerprint).toBe(completed);
  const handoff = () => createAndVerifyHandoff({ cwd, store, flowId, nodeId, stageId, role, mandate, summary: "trained", verdict: "ready",
    observedCalls: [call], baselineSnapshot: tracker.getBaselineSnapshot(cwd) });
  if (edit) expect(handoff).toThrow(/current workspace/);
  else expect(handoff().verificationEvidence?.[0]?.testedTreeFingerprint).toBe(completed);
}, 15000);

test("each settlement is bound to one historical outcome, revision, checkpoint version and handoff", async () => {
  const spec = compileLinearChain([dev], "historical audit", { maxRepairRounds: 0 });
  spec.nodes = [{ id: "check", kind: "gate", dependsOn: [], gate: { command: "test -f pass.flag" } }];
  const { cwd, flowId, store, input } = fixture(() => [], spec);
  const failed = await executeFlowGraph(input);
  expect(failed.status).toBe("blocked");
  const blocked = auditDecisionTrail(cwd, flowId, store);
  expect(blocked.ok).toBe(true);
  const blockedRow = blocked.rows.at(-1)!;
  expect(blockedRow.evidence).toContain("settlement:");
  writeFileSync(join(cwd, "pass.flag"), "ready");
  const cp = store.getFlowCheckpoint(flowId)!;
  store.saveFlowCheckpoint({ ...cp, status: "blocked" });
  const completed = await executeFlowGraph(input);
  expect(completed.status).toBe("completed");
  const historical = auditDecisionTrail(cwd, flowId, store);
  expect(historical.ok, JSON.stringify(historical.issues)).toBe(true);
  expect(historical.rows.filter(r => r.phase === "settled").map(r => r.result)).toEqual(["blocked", "completed"]);
  expect(historical.recordedFailures).toBe(1);

  for (const evidence of ["handoff:" + failed.finalState.nodes.check!.lastHandoff!.id, blockedRow.evidence]) {
    appendDecisionTrailRow(cwd, flowId, { ...blockedRow, decision: "flow:completed", why: "gate passed", evidence, result: "completed" });
  }
  expect(auditDecisionTrail(cwd, flowId, store).issues.length).toBe(2);
});
