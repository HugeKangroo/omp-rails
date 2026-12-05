import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TurnTracker } from "../../src/core/policy.ts";
import { resolveNodeEffectiveRole } from "../../src/core/scope.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import * as assertions from "../../src/flow/check-assertions.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { runDeterministicGateExec, runDeterministicGateSync } from "../../src/flow/executor-gate.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { compileRoleWorkflow } from "../../src/flow/workflow.ts";
import { buildFlowControlParameters, buildFlowStartParameters } from "../../src/omp/flow-schema.ts";
import { buildAndValidateStartGraph } from "../../src/omp/graph-dispatch.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { registerEnhanceTools, schemaKit } from "../../src/omp/tools.ts";
import { renderConditioningBlock } from "../../src/roles/conditioning.ts";
import { cloneRoleSpec, parseRoleYaml, serializeRoleYaml } from "../../src/roles/loader.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
function project() {
  const cwd = mkdtempSync(path.join(tmpdir(), "phase59-contracts-"));
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
  cleanups.push(() => { store.close(); rmSync(cwd, { recursive: true, force: true }); });
  return { cwd, store };
}
const header = `id: measure
name: Measure
description: Measure the candidate
stance: Check the artifact
method: [Measure]
permissions:
  tools: [read, bash]
`;
const yaml = header + `exit:
  check_assertions:
    - { id: score, label: Score, file_path: result.json, field: eval.score, op: gte, value: 0.9, required: true }
workflow:
  phases:
    - id: prepare
      max_attempts: 2
      check_assertions:
        - { id: ok, command: inspect, field: valid, op: eq, value: false, required: false }
      expected_coverage:
        - { file_path: data.json, key_field: key, required_keys: [x, 3] }
      evidence_contracts:
        - { file_path: data.json, cursor_field: cursor, incomplete_status_values: [partial] }
      exit_gate:
        command: score
        parse_json_metrics_path: result.json
        check_assertions:
          - { id: score, field: eval.score, op: gte, value: 0.9 }
    - id: finish
      check_assertions:
        - { id: report, file_path: report.txt, op: contains, value: "true" }
`;
const parse = (raw: string) => parseRoleYaml(raw, "project", "measure.yaml");
const threshold = { id: "floor", field: "eval.score", op: "gte", value: 0.9 } as const;

describe("Phase 59 · declarative contracts", () => {
  test("YAML round-trip preserves typed rules, hashes and independent deep clones", () => {
    const { cwd } = project();
    const role = parse(yaml), round = parse(serializeRoleYaml(role));
    expect(round).toEqual(role);
    expect(role.exit.checkAssertions?.[0]).toMatchObject({ filePath: "result.json", value: 0.9 });
    expect(parse(yaml.replace("value: 0.9", "value: 0.8")).contentSha256).not.toBe(role.contentSha256);
    expect(parse(yaml.replace("value: false", "value: true")).contentSha256).not.toBe(role.contentSha256);
    const clone = cloneRoleSpec({ sourceRole: role, newId: "copy", targetDir: cwd }).role;
    expect(clone.exit).toEqual(role.exit);
    expect(clone.workflow).toEqual(role.workflow);
    clone.exit.checkAssertions![0]!.value = 0;
    expect(role.exit.checkAssertions![0]!.value).toBe(0.9);
    const onlyExit = parse(header + "exit:\n  check_assertions: []\n");
    expect(parse(serializeRoleYaml(onlyExit)).exit.checkAssertions).toEqual([]);
  });

  test("malformed contracts and ambiguous delivery cannot silently weaken verification", () => {
    for (const bad of ["0", "-1", "1.5", "null", '"2"']) {
      expect(() => parse(yaml.replace("max_attempts: 2", `max_attempts: ${bad}`))).toThrow(/positive integer/);
    }
    for (const change of ["op: unknown", "op: eq, typo: true"]) {
      expect(() => parse(yaml.replace("op: gte", change))).toThrow(/check_assertions/);
    }
    expect(() => parse(yaml.replace("required: true", "required: 1"))).toThrow(/required/);
    expect(() => parse(yaml.replace("    - id: finish", "    - id: finish\n      depends_on: []"))).toThrow(/delivery_phase/);
  });

  test("phase-local contracts survive foreground compilation and expanded graph dispatch at their owner", () => {
    const { cwd } = project(), role = parse(yaml);
    const fg = compileRoleWorkflow({ role, outerGoal: "measure" });
    const local = fg.phaseRoles.get("measure__prepare")!.exit;
    expect(local.checkAssertions?.map(a => a.id)).toEqual(["ok"]);
    expect(local.expectedCoverage?.[0]?.requiredKeys).toEqual(["x", 3]);
    expect(local.evidenceContracts?.[0]?.cursorField).toBe("cursor");
    expect(fg.spec.nodes.find(n => n.kind === "gate")?.gate?.assertions?.[0]?.value).toBe(0.9);
    const graph = buildAndValidateStartGraph({
      cwd, rolesMap: new Map([[role.id, role]]), goal: "measure", defaultMaxRepairRounds: 0,
      params: {
        nodes: [{ id: "worker", role: role.id, checkAssertions: [{ ...threshold, id: "node" }] }],
        checkAssertions: [threshold],
      },
    });
    expect(graph.validation.issues).toEqual([]);
    const effective = (id: string) => {
      const result = resolveNodeEffectiveRole(role, graph.spec.nodes.find(n => n.id === id)!);
      if (!result.ok) throw new Error(result.reason);
      return result.role;
    };
    const prepared = effective("worker__prepare").exit;
    expect(prepared.checkAssertions).toEqual(local.checkAssertions);
    expect(prepared.expectedCoverage).toEqual(local.expectedCoverage);
    expect(prepared.evidenceContracts).toEqual(local.evidenceContracts);
    expect(effective("worker__finish").exit.checkAssertions?.map(a => a.id)).toEqual(["score", "report", "node", "floor"]);
    expect(effective("worker__finish").exit.expectedCoverage).toBeUndefined();
    const frozen = structuredClone(graph.spec.nodes.find(n => n.id === "worker__finish")!);
    const changed = assertions.bindLiveAssertions(frozen, [{ ...threshold, value: 0.95 }]);
    expect(changed.checkAssertions?.map(a => a.value)).toEqual(["true", 0.9, 0.95]);
    expect(assertions.bindLiveAssertions(frozen, []).checkAssertions?.map(a => a.id)).toEqual(["report", "node"]);
    expect(frozen.checkAssertions?.at(-1)?.value).toBe(0.9);
  });

  test("the registered Flow tool keeps same-role contracts local and snapshots a clean role", async () => {
    const { cwd } = project();
    writeFileSync(path.join(cwd, "first.json"), '{"eval":{"score":0.96}}');
    writeFileSync(path.join(cwd, "second.json"), '{"eval":{"score":0.91}}');
    const pluginLockPath = path.join(cwd, "lock.json");
    writeFileSync(pluginLockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", supervisorEnabled: false } } }));
    const seen: string[][] = [];
    type Tool = { name: string; execute: (...args: unknown[]) => Promise<{ content: [{ text: string }] }> };
    const tools = new Map<string, Tool>();
    const pi = { cwd, registerTool: (tool: Tool) => tools.set(tool.name, tool) };
    const hub = createWorkspaceHub(pi, {
      pluginLockPath, globalRolesDir: path.join(cwd, "none"), builtinRolesDir: path.resolve(import.meta.dir, "../../roles"),
      runnerFactory: () => ({
        async runRoleTurn(step) {
          seen.push(step.role.exit.checkAssertions?.map(a => a.id) ?? []);
          const observedCalls = [{ toolCallId: "read", toolName: "read", isError: false, touchedPaths: [], timestamp: new Date().toISOString() }];
          const envelope = createAndVerifyHandoff({ ...step, observedCalls, verdict: "ready", summary: "Measured" });
          return { envelope, observedCalls, assistantText: envelope.summary, usage: null };
        },
      }),
    });
    cleanups.push(() => hub.disposeAll());
    registerEnhanceTools(pi, hub);
    const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => "measure", getBranch: () => [] } };
    const rule = (id: string) => ({ ...threshold, id, filePath: `${id}.json` });
    const response = await tools.get("enhance_flow_start")!.execute("launch", {
      goal: "Read two scores", confirmed: true, wait: true,
      nodes: [
        { id: "first", role: "reviewer", checkAssertions: [rule("first")] },
        { id: "second", role: "reviewer", dependsOn: ["first"], checkAssertions: [rule("second")] },
      ],
    }, undefined, undefined, ctx);
    const payload = JSON.parse(response.content[0].text);
    expect(seen).toEqual([["first"], ["second"]]);
    expect(payload.status).toBe("completed");
    expect(hub.getWorkspace(ctx).room.getSnapshot().roleSnapshots?.reviewer?.exit.checkAssertions).toBeUndefined();
  });

  test("start and live patch expose the same node contracts and resolver policy", () => {
    const kit = schemaKit(undefined);
    type Schema = { properties: Record<string, Schema>; items: Schema; enum: string[] };
    const start = buildFlowStartParameters(kit) as Schema, patch = buildFlowControlParameters(kit) as Schema;
    const node = start.properties.nodes!.items;
    expect(patch.properties.patch!.properties.addNodes!.items).toEqual(node);
    for (const field of ["expectedCoverage", "evidenceContracts", "checkAssertions"]) {
      expect(node.properties[field]).toEqual(start.properties[field]!);
    }
    expect(node.properties.merge!.properties.conflictPolicy!.enum).toContain("spawn_resolver");
    expect(node.properties.merge!.properties.resolverRoleId).toBeDefined();
  });

  for (const score of [0.9, 0.8999999999]) {
    test(`real gate process records ${score} in SQLite evidence and board, independently of stdout`, async () => {
      const { cwd, store } = project();
      const flowId = "gate", mandate = store.upsertMandate({ goal: "measure", flowId });
      store.saveFlowCheckpoint({
        flowId, mandateId: mandate.id, goal: mandate.goal, cwd, roleChain: [], status: "running", currentIndex: 0, repairRound: 0,
        lastHandoffId: null, maxRepairRounds: 0, snapshotJson: "{}", updatedAt: new Date().toISOString(),
      });
      const doc = { eval: { score, count: 0, label: "ok" }, runs: [{ cost: -2 }], skip: true };
      const command = `printf '%s' '${JSON.stringify(doc)}' > result.json; echo '{"eval":{"score":1}}'`;
      const { spec, validation } = buildAndValidateStartGraph({
        cwd, rolesMap: new Map(), goal: mandate.goal, defaultMaxRepairRounds: 0,
        params: {
          nodes: [{
            id: "measure", kind: "gate", gate: { command, parseJsonMetricsPath: "result.json" },
            checkAssertions: [{ id: "cost", field: "runs.0.cost", op: "eq", value: -2 }],
          }],
          checkAssertions: [threshold],
        },
      });
      expect(validation.issues).toEqual([]);
      execFileSync("git", ["init", "-q"], { cwd });
      const result = await executeFlowGraph({
        cwd, store, flowId, mandate, spec, validation, roles: new Map(),
        runner: { async runRoleTurn() { throw new Error("unexpected role"); } },
      });
      const pass = score >= threshold.value;
      const rt = result.finalState.nodes.measure!;
      expect(result.status === "completed").toBe(pass);
      const persisted = store.getHandoff(rt.lastHandoffId!)!;
      expect(persisted.verdict).toBe(pass ? "ready" : "rejected");
      const metrics = { "eval.score": score, "eval.count": 0, "runs.0.cost": -2 };
      expect(persisted.verificationEvidence?.[0]?.metrics).toEqual(metrics);
      expect(persisted.verificationScope?.checks?.find(c => c.id === "floor")).toMatchObject({
        observedValue: score, evidenceRef: "result.json", status: pass ? "passed" : "failed",
      });
      const event = store.listFlowBoardEvents(flowId).find(e => e.kind === "gate_result");
      expect(event?.metadata?.metrics).toEqual(metrics);
      expect(event?.text).toContain(`"eval.score":${score}`);
    });
  }

  test("stdout and artifact thresholds share verdicts, malformed or escaping metrics cannot borrow a high score", async () => {
    const { cwd } = project(), stageId = "measure";
    const command = `echo '{"eval":{"score":0.95}}'`;
    for (const parseJsonMetricsPath of [undefined, "-"]) {
      const measured = await runDeterministicGateExec({ cwd, stageId, config: { command, parseJsonMetricsPath, assertions: [threshold] } });
      expect(measured.passed).toBe(true);
      expect(measured.evidence.metrics).toEqual({ "eval.score": 0.95 });
    }
    const fake = runDeterministicGateSync({
      cwd, stageId, config: { command: `echo '{"eval":{"score":"0.95"},"other":1}'`, parseJsonMetricsPath: "-", assertions: [threshold] },
    });
    expect(fake.passed).toBe(false);
    const config = { command, parseJsonMetricsPath: "file.json", assertions: [threshold] };
    for (const body of ["{", '{"score":"0.99"}', '{"eval":{"other":1}}']) {
      writeFileSync(path.join(cwd, "file.json"), body);
      expect(runDeterministicGateSync({ cwd, stageId, config }).passed).toBe(false);
    }
    const foreign = path.join(project().cwd, "score.json");
    writeFileSync(foreign, '{"eval":{"score":1}}');
    symlinkSync(foreign, path.join(cwd, "foreign.json"));
    expect(runDeterministicGateSync({ cwd, stageId, config: { ...config, parseJsonMetricsPath: "foreign.json" } }).passed).toBe(false);
  });

  test("host evaluates command JSON beyond the display excerpt and rejects mismatches", () => {
    const { cwd } = project();
    const tracker = new TurnTracker();
    tracker.beginTurn(cwd, false);
    const command = `printf '%s' '${JSON.stringify({ note: "x".repeat(400), eval: { score: 0.82 } })}'`;
    const output = execFileSync("bash", ["-c", command], { cwd, encoding: "utf8" });
    const call = tracker.recordToolExecutionEnd(cwd, { toolName: "bash", args: { command }, output });
    expect(call.outputSnippet?.length).toBe(240);
    const result = assertions.evaluateCheckAssertions({ cwd, observedCalls: [call], assertions: [threshold] });
    expect(result.checks[0]).toMatchObject({ status: "failed", observedValue: 0.82 });
  });

  test("same-page sections survive a handoff, with time, plans and disproof scoped to the current mandate", () => {
    const { cwd, store } = project(), role = parse(header);
    const mandate = store.upsertMandate({ goal: "verify" });
    const tracker = new TurnTracker(), base = `https://example.org/${"long".repeat(80)}`;
    tracker.beginTurn(cwd, false);
    for (const section of ["#first", "#second", ""]) {
      tracker.recordToolExecutionEnd(cwd, {
        toolName: "read", args: { path: base + section }, output: "padding ".repeat(200) + "\n## Section 7.1",
      });
    }
    const receipt = createAndVerifyHandoff({
      cwd, store, mandate, role, verdict: "ready", summary: "Read the sections", observedCalls: tracker.getObservedCalls(),
    });
    const loaded = store.getHandoff(receipt.id)!;
    expect(loaded.externalSources?.map(s => s.section)).toEqual(["#first", "#second", "Section 7.1"]);
    const mandateId = mandate.id;
    store.addEpistemicItem({ mandateId, kind: "inquiry", statement: "Which value?", verificationPlan: "Check the appendix" });
    store.addEpistemicItem({ mandateId, kind: "hypothesis", statement: "Always high", status: "falsified", evidenceRef: "table-7" });
    store.addEpistemicItem({ mandateId, kind: "fact", statement: "Already known", status: "verified", evidenceRef: "sample" });
    store.addEpistemicItem({ mandateId, mandateRev: mandate.rev + 1, kind: "inquiry", statement: "Wrong revision" });
    const prompt = renderConditioningBlock({
      role, mandate, epistemicItems: store.listEpistemicItems(mandate.id), upstreamHandoff: loaded, maxEpistemicItems: 1,
    });
    for (const s of loaded.externalSources!) {
      expect(prompt).toContain(s.url);
      expect(prompt).toContain(s.accessedAt);
      expect(prompt).toContain(s.section!);
    }
    expect(prompt).toContain("Check the appendix");
    expect(prompt).toContain("[hypothesis/falsified] Always high (evidence: table-7)");
    expect(prompt).not.toContain("Wrong revision");
  });
});
