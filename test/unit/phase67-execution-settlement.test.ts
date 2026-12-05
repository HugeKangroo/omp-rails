import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";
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
