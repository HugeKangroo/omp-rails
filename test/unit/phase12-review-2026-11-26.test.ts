import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { EnhanceStore } from "../../src/core/store.ts";
import type { HandoffEnvelope, RoleSpec } from "../../src/core/types.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { createInitialFlowState, transitionFlow } from "../../src/flow/machine.ts";
import { isCheckpointResumable } from "../../src/flow/state.ts";
import { createManagedWorkspace } from "../../src/omp/workspace.ts";

import { builtinRolesDir, cleanup, makeTmpDir, writeText, makeRole, makeHarness } from "./phase12-fixtures.ts";
import { registerDeliveryTests } from "./phase12-delivery.ts";

afterEach(cleanup);

describe("Review 2026-11-26 Regression Suite (All 9 Findings)", () => {
  registerDeliveryTests();

  test("#2: real OMP 19.1.1 host schema validates linear, single-node DAG, preset workers/shards, live patch, and targeted resume, and rejects missing required fields", () => {
    const defaultOmp = path.join(homedir(), ".local", "bin", "omp");
    const ompBin = process.env.OMP_COMMAND ?? (existsSync(defaultOmp) ? defaultOmp : "");
    expect(Boolean(ompBin && existsSync(ompBin))).toBe(true);

    const probeDir = makeTmpDir("omp-schema");
    const entryPath = path.resolve(import.meta.dir, "../../src/entry.ts");
    const extPath = path.join(probeDir, "schema-probe-ext.ts");
    const outPath = path.join(probeDir, "report.json");
    writeText(extPath, `
import { writeFileSync } from "node:fs";
import ompEnhance from ${JSON.stringify(entryPath)};
export default function(pi: any) {
  const registered: Record<string, any> = {};
  const wrapped = Object.create(pi, {
    registerTool: { value: (spec: any) => { registered[spec.name] = spec; return pi.registerTool(spec); } },
  });
  ompEnhance(wrapped);
  pi.registerCommand("verify-flow-schema", {
    description: "Verify real OMP host schema validation for split enhance_flow_* tools",
    async handler() {
      const startSchema = registered.enhance_flow_start.parameters;
      const ctrlSchema = registered.enhance_flow_control.parameters;
      const checkStart = (payload: unknown) => {
        const res = startSchema.run(payload);
        const isErr = Boolean(res && (res instanceof Error || typeof res.summary === "string"));
        return { ok: !isErr, error: isErr ? (res.summary ?? String(res)) : null };
      };
      const checkCtrl = (payload: unknown) => {
        const res = ctrlSchema.run(payload);
        const isErr = Boolean(res && (res instanceof Error || typeof res.summary === "string"));
        return { ok: !isErr, error: isErr ? (res.summary ?? String(res)) : null };
      };
      const rules = {
        expectedCoverage: [{ filePath: "run.json", keyField: "kind", requiredKeys: ["sample", 2] }],
        evidenceContracts: [{ filePath: "run.json", cursorField: "cursor" }],
        checkAssertions: [{ id: "floor", field: "score", op: "gte", value: 0.9, required: true }],
      };
      const contractNodes = [
        { id: "measure", kind: "role", role: "dev", ...rules },
        { id: "merge", kind: "merge", merge: { sourceNodeIds: ["measure"], conflictPolicy: "spawn_resolver", resolverRoleId: "dev" } },
      ];
      writeFileSync(process.env.OUT!, JSON.stringify({
        contractStart: checkStart({ goal: "measure", nodes: contractNodes, ...rules }),
        contractPatch: checkCtrl({ action: "patch", patch: { addNodes: contractNodes } }),
        missingThreshold: checkStart({ nodes: [{ id: "measure", checkAssertions: [{ id: "floor", op: "gte" }] }] }),
        linear: checkStart({ roles: ["dev", "qa"], goal: "Fix bug" }),
        singleNodeDag: checkStart({ goal: "Plan", nodes: [{ id: "p1", kind: "role", role: "planner", dependsOn: [] }] }),
        presetWorkers: checkStart({
          preset: "contract_parallel_verify", goal: "Parallel fix",
          contract: { brief: "Lock contract" },
          workers: [
            { id: "w1", role: "dev", brief: { owns: "src/a.ts", acceptance: ["tests pass"] }, writableScope: ["src/a.ts"] },
            { id: "w2", role: "dev", brief: "Fix b.ts", writableScope: ["src/b.ts"] },
          ],
          gateCommand: "bun test", landingMode: "branch_preview",
        }),
        presetShards: checkStart({
          preset: "fan_out_join", goal: "Fan out",
          shards: [{ id: "s1", role: "dev", brief: "Shard 1", workspace: "worktree" }],
          merge: { landingMode: "apply", conflictPolicy: "ask_human" },
          gate: { command: "bun test" },
        }),
        livePatch: checkCtrl({
          action: "patch", flowId: "flow-b",
          patch: { skipNodeIds: ["n2"], addNodes: [{ id: "rev", kind: "role", role: "reviewer", dependsOn: ["n1"] }] },
        }),
        resumeTargeted: checkCtrl({ action: "resume", flowId: "flow-1", nodeId: "approve_backend", message: "Approve backend only" }),
        proxyAnswer: checkCtrl({ action: "resume", message: "Use the compatibility profile", proxyBasis: "workspace_file", evidenceRef: "config.yml" }),
        unknownBasis: checkCtrl({ action: "resume", message: "Use my guess", proxyBasis: "guess", evidenceRef: "config.yml" }),
        badNodeMissingId: checkStart({ goal: "Bad", nodes: [{ kind: "role", role: "planner" }] }),
        badWorkerMissingBrief: checkStart({ preset: "contract_parallel_verify", goal: "Bad", workers: [{ role: "dev" }] }),
        badUnknownField: checkStart({ roles: ["dev"], unknownExtraField: 123 }),
      }, null, 2));
    },
  });
}
`);
    const run = spawnSync(ompBin, ["--cwd", probeDir, "--no-extensions", "--extension", extPath, "--no-session", "--print", "/verify-flow-schema"], {
      env: { ...process.env, OUT: outPath }, encoding: "utf8", timeout: 30_000,
    });
    expect(run.status).toBe(0);
    const report = JSON.parse(readFileSync(outPath, "utf8"));
    expect(report.contractStart.ok).toBe(true);
    expect(report.contractPatch.ok).toBe(true);
    expect(report.missingThreshold.ok).toBe(false);
    expect(report.linear.ok).toBe(true);
    expect(report.singleNodeDag.ok).toBe(true);
    expect(report.presetWorkers.ok).toBe(true);
    expect(report.presetShards.ok).toBe(true);
    expect(report.livePatch.ok).toBe(true);
    expect(report.resumeTargeted.ok).toBe(true);
    expect(report.proxyAnswer.ok).toBe(true);
    expect(report.unknownBasis.ok).toBe(false);
    expect(report.badNodeMissingId.ok).toBe(false);
    expect(report.badNodeMissingId.error).toContain("id");
    expect(report.badWorkerMissingBrief.ok).toBe(false);
    expect(report.badWorkerMissingBrief.error).toContain("brief");
    expect(report.badUnknownField.ok).toBe(false);
  });

  test("#3: patch targeting historical Flow A fails cleanly without mutating running Flow B; same patch targeting Flow B adds the node only to B", async () => {
    const cwd = makeTmpDir("patch-iso");
    const globalDir = makeTmpDir("patch-global");
    const lockPath = path.join(makeTmpDir("patch-lock"), "omp-plugins.lock.json");
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));

    let releaseStep1!: () => void;
    const step1Started = new Promise<void>((resolve) => {
      const doneGate = new Promise<void>((res) => { releaseStep1 = res; });
      (globalThis as any).__p12PatchGate = { resolve, doneGate };
    });
    const ranNodes: string[] = [];

    const h = makeHarness({
      cwd, globalDir, lockPath,
      runnerFactory: () => ({
        runRoleTurn: async (ctx: any) => {
          ranNodes.push(`${ctx.flowId}:${ctx.nodeId}`);
          if (ctx.nodeId === "scan") {
            (globalThis as any).__p12PatchGate.resolve();
            await (globalThis as any).__p12PatchGate.doneGate;
          }
          const ho: HandoffEnvelope = {
            id: `ho-${ctx.flowId}-${ctx.nodeId}`, mandateId: ctx.mandate.id, mandateRev: 1, parentHandoffId: null,
            fromRole: ctx.role.id, toTarget: ctx.toTarget, verdict: "ready", summary: `done ${ctx.nodeId}`,
            artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: new Date().toISOString(),
          };
          ctx.store.saveHandoff(ho);
          return { envelope: ho, observedCalls: [], assistantText: ho.summary, usage: null };
        },
      }),
    });
    const ctx = { cwd, hasUI: true, ui: { setWidget() {}, setStatus() {}, notify() {} } };

    // 1. Run historical Flow A to completion
    const resA = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("start-a", {
      goal: "Historical A", wait: true,
      nodes: [{ id: "plan-a", kind: "role", role: "planner", dependsOn: [] }],
    }, null, null, ctx)).content[0].text);
    expect(resA.status).toBe("completed");
    const flowAId = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("st-a", {}, null, null, ctx)).content[0].text).flowId;

    // 2. Start live running DAG Flow B in background
    const startB = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("start-b", {
      goal: "Running B",
      nodes: [{ id: "scan", kind: "role", role: "planner", dependsOn: [] }],
    }, null, null, ctx)).content[0].text);
    expect(startB.started).toBe(true);
    const flowBId = startB.flowId;
    await step1Started;

    // 3. Send patch targeting historical Flow A -> MUST fail and leave B untouched!
    const badPatchRes = await h.tools.get("enhance_flow_control")!.execute("patch-a", {
      action: "patch", flowId: flowAId,
      patch: { addNodes: [{ id: "added-rev", kind: "role", role: "reviewer", dependsOn: ["scan"] }] },
    }, null, null, ctx);
    expect(badPatchRes.isError).toBe(true);
    const badPatch = JSON.parse(badPatchRes.content[0].text);
    expect(badPatch.patched).toBe(false);
    expect(badPatch.flowId).toBe(flowAId);
    const statusBAfterBad = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("st-b1", { flowId: flowBId }, null, null, ctx)).content[0].text);
    expect(statusBAfterBad.graphSnapshot.nodes.map((n: any) => n.nodeId)).toEqual(["scan"]);

    // 4. Send the SAME patch targeting live Flow B -> succeeds and adds node ONLY to B!
    const goodPatchRes = await h.tools.get("enhance_flow_control")!.execute("patch-b", {
      action: "patch", flowId: flowBId,
      patch: { addNodes: [{ id: "added-rev", kind: "role", role: "reviewer", dependsOn: ["scan"] }] },
    }, null, null, ctx);
    expect(goodPatchRes.isError).toBeUndefined();
    const goodPatch = JSON.parse(goodPatchRes.content[0].text);
    expect(goodPatch.patched).toBe(true);
    expect(goodPatch.flowId).toBe(flowBId);

    releaseStep1();
    await new Promise((r) => setTimeout(r, 80));
    expect(ranNodes).toContain(`${flowBId}:added-rev`);
    expect(ranNodes.some((x) => x.startsWith(`${flowAId}:added-rev`))).toBe(false);
    await h.emit("session_shutdown", {}, ctx);
  });

  test("#1: parallel human nodes list all questions, require nodeId binding, preserve user verbatim reply, and foreground algo keeps align_metric paused on status questions", async () => {
    const cwd = makeTmpDir("waiting-iso");
    const globalDir = makeTmpDir("waiting-global");
    const lockPath = path.join(makeTmpDir("waiting-lock"), "omp-plugins.lock.json");
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));

    const dispatched: string[] = [];
    const h = makeHarness({
      cwd, globalDir, lockPath,
      runnerFactory: () => ({
        runRoleTurn: async (ctx: any) => {
          dispatched.push(ctx.nodeId);
          const ho: HandoffEnvelope = {
            id: `ho-${ctx.nodeId}`, mandateId: ctx.mandate.id, mandateRev: 1, parentHandoffId: null,
            fromRole: ctx.role.id, toTarget: "user", verdict: "ready", summary: `deployed ${ctx.nodeId}`,
            artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: new Date().toISOString(),
          };
          ctx.store.saveHandoff(ho);
          return { envelope: ho, observedCalls: [], assistantText: ho.summary, usage: null };
        },
      }),
    });
    const ctx = { cwd, hasUI: false, ui: { setWidget() {}, setStatus() {}, notify() {} } };

    // Two parallel human approval gates: backend & billing
    const startRes = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("start-dual", {
      goal: "Approve backend and billing releases", wait: true,
      nodes: [
        { id: "approve_backend", kind: "human", dependsOn: [], human: { prompt: "是否批准发布 backend？" } },
        { id: "approve_billing", kind: "human", dependsOn: [], human: { prompt: "是否批准发布 billing？" } },
        { id: "deploy_backend", kind: "role", role: "planner", dependsOn: ["approve_backend"] },
        { id: "deploy_billing", kind: "role", role: "planner", dependsOn: ["approve_billing"] },
      ],
    }, null, null, ctx)).content[0].text);
    expect(startRes.status).toBe("waiting_input");
    expect(startRes.reason).toContain("approve_backend");
    expect(startRes.reason).toContain("approve_billing");

    const flowId = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("st0", {}, null, null, ctx)).content[0].text).flowId;

    // Resuming WITHOUT nodeId when 2 nodes are waiting MUST fail cleanly without approving either!
    await h.emit("message_end", { message: { role: "user", content: "只同意 backend，billing 另等决定" } }, ctx);
    const ambiguous = await h.tools.get("enhance_flow_control")!.execute("res-ambig", {
      action: "resume", flowId, message: "只同意 backend，billing 另等决定", wait: true,
    }, null, null, ctx);
    expect(ambiguous.isError).toBe(true);
    const ambigPayload = JSON.parse(ambiguous.content[0].text);
    expect(ambigPayload.requiresNodeId).toBe(true);
    expect(ambigPayload.waitingNodes.map((w: any) => w.nodeId)).toEqual(["approve_backend", "approve_billing"]);
    expect(dispatched).toEqual([]);

    // Resume ONLY approve_backend with exact user wording -> backend runs, billing stays waiting_input!
    const userReplyBackend = "只同意 backend，billing 另等决定";
    await h.emit("message_end", { message: { role: "user", content: userReplyBackend } }, ctx);
    const resBackend = JSON.parse((await h.tools.get("enhance_flow_control")!.execute("res-be", {
      action: "resume", flowId, nodeId: "approve_backend", message: userReplyBackend, wait: true,
    }, null, null, ctx)).content[0].text);
    expect(resBackend.status).toBe("waiting_input");
    expect(dispatched).toEqual(["deploy_backend"]);

    const midStatus = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("st-mid", { flowId }, null, null, ctx)).content[0].text);
    const nodeMap = Object.fromEntries(midStatus.graphSnapshot.nodes.map((n: any) => [n.nodeId, n]));
    expect(nodeMap.approve_backend.status).toBe("succeeded");
    expect(nodeMap.approve_backend.summary).toBe(userReplyBackend); // Verbatim user wording, NOT "已确认放行"!
    expect(nodeMap.deploy_backend.status).toBe("succeeded");
    expect(nodeMap.approve_billing.status).toBe("waiting_input");
    expect(nodeMap.deploy_billing.status).toBe("pending");

    // Now approve billing separately -> billing runs and flow completes
    await h.emit("message_end", { message: { role: "user", content: "billing 现在批准" } }, ctx);
    const resBilling = JSON.parse((await h.tools.get("enhance_flow_control")!.execute("res-bill", {
      action: "resume", flowId, nodeId: "approve_billing", message: "billing 现在批准", wait: true,
    }, null, null, ctx)).content[0].text);
    expect(resBilling.status).toBe("completed");
    expect(dispatched).toEqual(["deploy_backend", "deploy_billing"]);
    await h.emit("session_shutdown", {}, ctx);

    // 1b: Foreground /role algo paused at align_metric MUST NOT advance when user asks "现在进度如何？"
    const fgCwd = makeTmpDir("fg-algo");
    const fgLock = path.join(makeTmpDir("fg-lock"), "omp-plugins.lock.json");
    writeText(fgLock, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "algo" } } }));
    const fgH = makeHarness({ cwd: fgCwd, globalDir, lockPath: fgLock });
    const fgCtx = { cwd: fgCwd, hasUI: false };
    await fgH.emit("session_start", {}, fgCtx);
    await fgH.emit("before_agent_start", { systemPrompt: [] }, fgCtx);
    writeText(path.join(fgCwd, "algo_work", "benchmark", "data_profile.json"), '{"rows":50}\n');
    await fgH.emit("tool_execution_end", { toolCallId: "fg-t1", toolName: "write", args: { path: "algo_work/benchmark/data_profile.json" }, isError: false }, fgCtx);
    const auditHo = await fgH.tools.get("enhance_handoff")!.execute("ho-audit", { verdict: "ready", summary: "Audit done" }, null, null, fgCtx);
    expect(auditHo.isError).toBeUndefined();
    await fgH.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, fgCtx);

    // User asks "现在进度如何？" on Turn 2 -> before_agent_start MUST keep phase at align_metric (NOT baseline!)
    const turn2Prompt = await fgH.emit("before_agent_start", { systemPrompt: [] }, fgCtx);
    const joinedPrompt = (turn2Prompt?.systemPrompt ?? []).join("\n");
    expect(joinedPrompt).toContain("align_metric");
    expect(joinedPrompt).toContain("HUMAN GATE");
    expect(joinedPrompt).not.toContain("Phase 3/5: baseline");
    // Write tool is physically blocked while waiting in align_metric!
    const writeBlocked = await fgH.emit("tool_call", { toolName: "write", input: { path: "algo_work/benchmark/eval.py", content: "x" } }, fgCtx);
    expect(writeBlocked?.block).toBe(true);
    await fgH.emit("session_shutdown", {}, fgCtx);
  });

  test("#4: roles:['confirm-first'] and single-node DAG execute identical workflow phases, pause, resume, and exit artifacts; dev->qa & legacy linear checkpoints remain compatible", async () => {
    const globalDir = makeTmpDir("wf-global");
    writeText(path.join(globalDir, "confirm-first.yaml"), `
id: confirm-first
name: Confirm First Worker
description: Must ask human before doing work
stance: Ask before writing.
method:
  - Ask then write
permissions:
  tools: ["read", "write"]
  writable: ["out/**"]
  protected: [".git/**"]
exit:
  require_tool_evidence: false
  criteria:
    - Produce out/result.txt
workflow:
  session: reuse
  phases:
    - id: confirm
      title: Human Approval
      kind: human
      prompt: "请确认是否开始写入 out/result.txt？"
    - id: work
      title: Produce Output
      exit_artifacts: ["out/result.txt"]
      brief: Write out/result.txt
`);
    const runPath = async (mode: "roles" | "dag") => {
      const cwd = makeTmpDir(`wf-${mode}`);
      const lockPath = path.join(makeTmpDir(`wf-lock-${mode}`), "omp-plugins.lock.json");
      writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));
      const workerCalls: string[] = [];
      const h = makeHarness({
        cwd, globalDir, lockPath,
        runnerFactory: () => ({
          runRoleTurn: async (ctx: any) => {
            workerCalls.push(`${ctx.role.id}:${ctx.nodeId}`);
            writeText(path.join(cwd, "out", "result.txt"), `ok:${mode}\n`);
            const ho = createAndVerifyHandoff({
              store: ctx.store, role: ctx.role, cwd, mandate: ctx.mandate, verdict: "ready",
              summary: `completed ${mode}`, artifactPaths: ["out/result.txt"],
            });
            return { envelope: ho, observedCalls: [], assistantText: ho.summary, usage: null };
          },
        }),
      });
      const ctx = { cwd, hasUI: false };
      const startParams = mode === "roles"
        ? { action: "start", roles: ["confirm-first"], goal: "Test unified workflow", wait: true }
        : { action: "start", goal: "Test unified workflow", wait: true, nodes: [{ id: "confirm-first", kind: "role", role: "confirm-first", dependsOn: [] }] };
      const paused = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("s1", startParams, null, null, ctx)).content[0].text);
      const callsBeforeResume = [...workerCalls];
      const flowId = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("st1", {}, null, null, ctx)).content[0].text).flowId;
      await h.emit("message_end", { message: { role: "user", content: "批准写入" } }, ctx);
      const done = JSON.parse((await h.tools.get("enhance_flow_control")!.execute("r1", { action: "resume", flowId, message: "批准写入", wait: true }, null, null, ctx)).content[0].text);
      await h.emit("session_shutdown", {}, ctx);
      return { paused, callsBeforeResume, done, workerCalls };
    };

    const viaRoles = await runPath("roles");
    const viaDag = await runPath("dag");
    expect(viaRoles.paused.status).toBe("waiting_input");
    expect(viaDag.paused.status).toBe("waiting_input");
    expect(viaRoles.paused.reason).toContain("请确认是否开始写入 out/result.txt？");
    expect(viaDag.paused.reason).toContain("请确认是否开始写入 out/result.txt？");
    expect(viaRoles.callsBeforeResume).toEqual([]); // Neither path ran worker before human approval!
    expect(viaDag.callsBeforeResume).toEqual([]);
    expect(viaRoles.done.status).toBe("completed");
    expect(viaDag.done.status).toBe("completed");
    expect(viaRoles.workerCalls).toEqual(viaDag.workerCalls);
    expect(viaRoles.workerCalls).toEqual(["confirm-first__work:confirm-first__work"]);

    // Compatibility: workflow-less roles:["dev","qa"] and legacy linear checkpoint resume still work identically
    const compatCwd = makeTmpDir("wf-compat");
    const compatLock = path.join(makeTmpDir("wf-compat-lock"), "omp-plugins.lock.json");
    writeText(compatLock, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));
    const compatOrder: string[] = [];
    const compatH = makeHarness({
      cwd: compatCwd, globalDir, lockPath: compatLock,
      runnerFactory: () => ({
        runRoleTurn: async (ctx: any) => {
          compatOrder.push(ctx.role.id);
          const ho: HandoffEnvelope = {
            id: `ho-compat-${ctx.role.id}`, mandateId: ctx.mandate.id, mandateRev: 1, parentHandoffId: null,
            fromRole: ctx.role.id, toTarget: ctx.toTarget, verdict: "ready", summary: `${ctx.role.id} ok`,
            artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: new Date().toISOString(),
          };
          ctx.store.saveHandoff(ho);
          return { envelope: ho, observedCalls: [], assistantText: ho.summary, usage: null };
        },
      }),
    });
    const compatRes = JSON.parse((await compatH.tools.get("enhance_flow_start")!.execute("c1", {
      roles: ["dev", "qa"], goal: "Legacy linear dev->qa", wait: true,
    }, null, null, { cwd: compatCwd, hasUI: false })).content[0].text);
    expect(compatRes.status).toBe("completed");
    expect(compatOrder).toEqual(["dev", "qa"]);
    await compatH.emit("session_shutdown", {}, { cwd: compatCwd, hasUI: false });
  });

  test("#5: dead-owner crash recovery synchronizes persisted DAG machine_state_json to interrupted, preserves succeeded node handoff, and dispatches running node once to completion", async () => {
    const cwd = makeTmpDir("crash-dag");
    const globalDir = makeTmpDir("crash-global");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const roles = new Map<string, RoleSpec>([["planner", makeRole("planner", true)], ["reviewer", makeRole("reviewer", true)]]);
    const spec = compileLinearChain([roles.get("planner")!, roles.get("reviewer")!], "Crash recovery DAG");
    const val = validateFlowGraph({ spec, roles, isGitRepo: false });
    const flowId = "flow-p12-5-crash";
    const mandate = store.upsertMandate({ goal: spec.goal, flowId });

    // Construct a live mid-flight DAG state: planner=succeeded (with hoA), reviewer=running!
    const hoA: HandoffEnvelope = {
      id: "ho-planner-a", mandateId: mandate.id, mandateRev: 1, parentHandoffId: null,
      fromRole: "planner", toTarget: "reviewer", verdict: "ready", summary: "Preserved planner handoff",
      artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: "2026-11-26T10:00:00Z",
    };
    store.saveHandoff(hoA);
    let st = createInitialFlowState({ flowId, mandateId: mandate.id, cwd, spec, validation: val, nowIso: "2026-11-26T10:00:00Z" });
    st = transitionFlow(st, { type: "FLOW_START" }, "2026-11-26T10:00:00Z").state;
    st = transitionFlow(st, { type: "NODE_SUCCEEDED", nodeId: "planner", handoff: hoA, sessionWarm: false }, "2026-11-26T10:00:01Z").state;
    expect(st.status).toBe("running");
    expect(st.nodes["planner"]!.status).toBe("succeeded");
    expect(st.nodes["reviewer"]!.status).toBe("running");

    // Persist running DAG owned by a dead PID + dead lease!
    const deadPid = 999_999;
    store.acquireProjectFlowLease(flowId, deadPid, "ps:dead-token");
    store.saveFlowCheckpoint({
      flowId, mandateId: mandate.id, goal: spec.goal, cwd, roleChain: ["planner", "reviewer"],
      status: "running", currentIndex: 0, repairRound: 0, lastHandoffId: hoA.id, maxRepairRounds: 2,
      snapshotJson: JSON.stringify({ flowId, mandateId: mandate.id, goal: spec.goal, roleChain: ["planner", "reviewer"], status: "running", entries: [], stages: [] }),
      ownerPid: deadPid, ownerStartToken: "ps:dead-token",
      graphSpecJson: JSON.stringify(spec), machineStateJson: JSON.stringify(st), leaseMode: "write_main",
      updatedAt: "2026-11-26T10:00:01Z",
    });
    store.close();

    // New process recreates workspace -> hydrates dead-owner running DAG into interrupted!
    const dispatched: Array<{ nodeId: string; upstreamSummary: string | null }> = [];
    const ws = createManagedWorkspace(
      { cwd, on() {}, sendMessage() {}, getAllTools: () => [{ name: "read" }] },
      cwd, true,
      {
        globalRolesDir: globalDir, builtinRolesDir,
        runnerFactory: () => ({
          runRoleTurn: async (ctx: any) => {
            dispatched.push({ nodeId: ctx.nodeId, upstreamSummary: ctx.upstreamHandoff?.summary ?? null });
            const hoB: HandoffEnvelope = {
              id: "ho-reviewer-b", mandateId: mandate.id, mandateRev: 1, parentHandoffId: ctx.upstreamHandoff?.id ?? null,
              fromRole: "reviewer", toTarget: "user", verdict: "ready", summary: "Reviewer finished after crash recovery",
              artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: new Date().toISOString(),
            };
            ctx.store.saveHandoff(hoB);
            return { envelope: hoB, observedCalls: [], assistantText: hoB.summary, usage: null };
          },
        }),
      },
    );

    expect(ws.room.getSnapshot().status).toBe("interrupted");
    expect(ws.room.isResumable()).toBe(true);
    const hydratedMachine = ws.room.getPersistedMachineState()!;
    expect(hydratedMachine.status).toBe("interrupted");
    expect(hydratedMachine.nodes["planner"]!.status).toBe("succeeded");
    expect(hydratedMachine.nodes["reviewer"]!.status).toBe("ready");
    expect(isCheckpointResumable(ws.store.getFlowCheckpoint(flowId))).toBe(true);

    // Resume in new process -> preserves planner handoff, dispatches reviewer EXACTLY ONCE, reaches completed!
    const resumed = await ws.resumeManagedFlow({ cwd, hasUI: false }, false, undefined, undefined, flowId);
    expect("status" in resumed && resumed.status).toBe("completed");
    expect(dispatched).toEqual([{ nodeId: "reviewer", upstreamSummary: "Preserved planner handoff" }]);
    ws.room.dispose();
    ws.store.close();
  });
});
