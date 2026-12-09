import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import type { FlowGraphSpec, FlowMachineState } from "../../src/core/graph-types.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { HandoffEnvelope, RoleSpec } from "../../src/core/types.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { normalizePolicies, validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleSessionRunner } from "../../src/flow/orchestrator.ts";
import { computeSettlementKey } from "../../src/omp/hub.ts";

import { makeTmpDir, writeText, makeRole, makeHarness, cleanup } from "./phase13-fixtures.ts";
import { registerDeliveryTests } from "./phase13-delivery.ts";

afterEach(cleanup);

describe("Phase 13: Follow-up Review (All 13 Findings + Flattened DAG + E2E)", () => {
  test("A1: empty backend resume is rejected without fabricated text; foreground status query and same-turn double-approval stay paused", async () => {
    const cwd = makeTmpDir("a1");
    const globalDir = makeTmpDir("a1-global");
    const lockPath = path.join(makeTmpDir("a1-lock"), "omp-plugins.lock.json");
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));

    writeText(path.join(globalDir, "two-gates.yaml"), `id: two-gates
name: Two Gates
description: Two consecutive human gates
model: inherit
method:
  - Follow workflow phases strictly
stance: Execute cleanly after approvals.
permissions:
  tools: ["read", "write"]
  writable: ["out/**"]
  protected: [".git/**"]
exit:
  require_tool_evidence: false
  criteria: []
workflow:
  session: reuse
  phases:
    - id: gate1
      kind: human
      prompt: "第一关：请确认方案？"
    - id: gate2
      kind: human
      prompt: "第二关：请确认预算？"
    - id: work
      brief: Write out/done.txt
`);

    let workerRuns = 0;
    const h = makeHarness({
      cwd, globalDir, lockPath,
      runnerFactory: () => ({
        runRoleTurn: async (ctx) => {
          workerRuns += 1;
          writeText(path.join(ctx.cwd, "out", "done.txt"), "ok\n");
          const ho = createAndVerifyHandoff({ store: ctx.store, role: ctx.role, cwd: ctx.cwd, mandate: ctx.mandate, verdict: "ready", summary: "done" });
          return { envelope: ho, observedCalls: [], assistantText: "done", usage: null };
        },
      }),
    });
    const ctx = { cwd, hasUI: false };

    // 1. Backend: start -> paused at gate1; empty/whitespace resume MUST fail and NEVER write "已确认放行"
    const s1 = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("s1", {
      roles: ["two-gates"], goal: "Test A1", wait: true,
    }, null, null, ctx)).content[0].text);
    expect(s1.status).toBe("waiting_input");
    const flowId = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("st1", {}, null, null, ctx)).content[0].text).flowId as string;

    await h.emit("message_end", { message: { role: "user", content: "resume" } }, ctx);
    const emptyRes = await h.tools.get("enhance_flow_control")!.execute("r-empty", {
      action: "resume", flowId, nodeId: "two-gates__gate1", wait: true,
    }, null, null, ctx);
    expect(emptyRes.isError).toBe(true);
    expect(JSON.parse(emptyRes.content[0].text).requiresReply).toBe(true);

    const wsRes = await h.tools.get("enhance_flow_control")!.execute("r-ws", {
      action: "resume", flowId, nodeId: "two-gates__gate1", message: "   ", wait: true,
    }, null, null, ctx);
    expect(wsRes.isError).toBe(true);
    expect(workerRuns).toBe(0);

    // Explicit approval advances gate1 ONLY -> pauses at gate2, recording verbatim reply
    await h.emit("message_end", { message: { role: "user", content: "同意方案一" } }, ctx);
    const okG1 = JSON.parse((await h.tools.get("enhance_flow_control")!.execute("r-g1", {
      action: "resume", flowId, nodeId: "two-gates__gate1", message: "同意方案一", wait: true,
    }, null, null, ctx)).content[0].text);
    expect(okG1.status).toBe("waiting_input");
    expect(okG1.reason).toContain("第二关");
    expect(workerRuns).toBe(0);

    const storeCheck = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const boardTexts = storeCheck.listFlowBoardEvents(flowId).map((e) => e.text);
      expect(boardTexts.join("\n")).toContain("同意方案一");
      expect(boardTexts.join("\n")).not.toContain("已确认放行");
    } finally { storeCheck.close(); }

    // 2. Foreground: activate /role two-gates, ask "现在进度如何" -> double enhance_handoff(ready) stays blocked on gate1!
    const fgEntries: any[] = [];
    const fgCtx: any = {
      cwd, hasUI: false,
      sessionManager: { getSessionId: () => "fg-a1", getBranch: () => fgEntries, getEntries: () => fgEntries },
    };
    await h.commands.get("role")!.handler("two-gates --foreground", fgCtx);
    fgEntries.push({ id: "u1", type: "message", message: { role: "user", content: "启动两关任务" } });
    await h.emit("before_agent_start", { systemPrompt: [] }, fgCtx);

    // User asks progress WITHOUT question mark
    fgEntries.push({ id: "u2", type: "message", message: { role: "user", content: "现在进度如何" } });
    await h.emit("before_agent_start", { systemPrompt: [] }, fgCtx);
    const bad1 = await h.tools.get("enhance_handoff")!.execute("h1", { verdict: "ready", summary: "汇报进度" }, null, null, fgCtx);
    const bad2 = await h.tools.get("enhance_handoff")!.execute("h2", { verdict: "ready", summary: "再汇报一次" }, null, null, fgCtx);
    expect(bad1.isError).toBe(true);
    expect(bad2.isError).toBe(true);
    expect(JSON.parse(bad1.content[0].text).error).toMatch(/status\/progress query/i);
    expect(JSON.parse(bad2.content[0].text).error).toMatch(/status\/progress query/i);

    // User explicitly confirms gate1 -> advances ONLY gate1; second ready in same turn is BLOCKED on gate2!
    fgEntries.push({ id: "u3", type: "message", message: { role: "user", content: "同意第一关方案" } });
    await h.emit("before_agent_start", { systemPrompt: [] }, fgCtx);
    const passG1 = await h.tools.get("enhance_handoff")!.execute("h3", { verdict: "ready", summary: "用户已同意" }, null, null, fgCtx);
    expect(passG1.isError).toBeUndefined();
    const passG1Json = JSON.parse(passG1.content[0].text);
    expect(passG1Json.workflowProgress).toMatchObject({ advanced: true, nextPhaseId: "gate2", userReply: "同意第一关方案" });

    const dupSameTurn = await h.tools.get("enhance_handoff")!.execute("h4", { verdict: "ready", summary: "试图连过第二关" }, null, null, fgCtx);
    expect(dupSameTurn.isError).toBe(true);
    expect(JSON.parse(dupSameTurn.content[0].text).error).toMatch(/same-turn or duplicate/i);

    // Next explicit turn unlocks gate2 -> enters work
    fgEntries.push({ id: "u4", type: "message", message: { role: "user", content: "批准预算上限 100" } });
    await h.emit("before_agent_start", { systemPrompt: [] }, fgCtx);
    const passG2 = await h.tools.get("enhance_handoff")!.execute("h5", { verdict: "ready", summary: "第二关通过" }, null, null, fgCtx);
    expect(passG2.isError).toBeUndefined();
    expect(JSON.parse(passG2.content[0].text).workflowProgress).toMatchObject({ advanced: true, nextPhaseId: "work", userReply: "批准预算上限 100" });

    await h.emit("session_shutdown", {}, ctx);
  });

  test("A2: parallel human phases inside a single role flatten to stable nodeIds, reject ambiguous resume, and preserve both verbatim replies", async () => {
    const cwd = makeTmpDir("a2");
    const globalDir = makeTmpDir("a2-global");
    const lockPath = path.join(makeTmpDir("a2-lock"), "omp-plugins.lock.json");
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));

    writeText(path.join(globalDir, "dual-ask.yaml"), `id: dual-ask
name: Dual Ask
description: Parallel internal questions
model: inherit
method:
  - Ask both questions before working
stance: Collect both answers before execution.
permissions:
  tools: ["read", "write"]
  writable: ["out/**"]
  protected: [".git/**"]
exit:
  require_tool_evidence: false
  criteria: []
workflow:
  session: reuse
  phases:
    - id: ask_a
      kind: human
      depends_on: []
      prompt: "问题A：选哪套特征集？"
    - id: ask_b
      kind: human
      depends_on: []
      prompt: "问题B：最大训练时长？"
    - id: work
      depends_on: ["ask_a", "ask_b"]
      brief: Run experiment with both answers
`);

    let capturedPrompt = "";
    const h = makeHarness({
      cwd, globalDir, lockPath,
      runnerFactory: () => ({
        runRoleTurn: async (ctx) => {
          capturedPrompt = ctx.taskPrompt ?? "";
          const ho = createAndVerifyHandoff({ store: ctx.store, role: ctx.role, cwd: ctx.cwd, mandate: ctx.mandate, verdict: "ready", summary: "used both answers" });
          return { envelope: ho, observedCalls: [], assistantText: "ok", usage: null };
        },
      }),
    });
    const ctx = { cwd, hasUI: false };

    const startRes = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("s", {
      roles: ["dual-ask"], goal: "Parallel role questions", wait: true,
    }, null, null, ctx)).content[0].text);
    expect(startRes.status).toBe("waiting_input");
    const listRes = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("l", { list: true }, null, null, ctx)).content[0].text);
    const flow = listRes.flows[0];
    expect(flow.waitingNodes.map((w: any) => w.nodeId)).toEqual(["dual-ask__ask_a", "dual-ask__ask_b"]);

    // Ambiguous resume without nodeId fails
    await h.emit("message_end", { message: { role: "user", content: "答复" } }, ctx);
    const ambig = await h.tools.get("enhance_flow_control")!.execute("r0", { action: "resume", flowId: flow.flowId, message: "答复", wait: true }, null, null, ctx);
    expect(ambig.isError).toBe(true);
    expect(JSON.parse(ambig.content[0].text).requiresNodeId).toBe(true);

    // Answer A first -> still waiting_input for B only
    await h.emit("message_end", { message: { role: "user", content: "采用特征集 V2" } }, ctx);
    const ansA = JSON.parse((await h.tools.get("enhance_flow_control")!.execute("r1", {
      action: "resume", flowId: flow.flowId, nodeId: "dual-ask__ask_a", message: "采用特征集 V2", wait: true,
    }, null, null, ctx)).content[0].text);
    expect(ansA.status).toBe("waiting_input");
    const listMid = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("l2", { list: true }, null, null, ctx)).content[0].text);
    expect(listMid.flows[0].waitingNodes.map((w: any) => w.nodeId)).toEqual(["dual-ask__ask_b"]);

    // Answer B -> runs work and completes with both verbatim replies on the board
    await h.emit("message_end", { message: { role: "user", content: "最多 20 分钟" } }, ctx);
    const ansB = JSON.parse((await h.tools.get("enhance_flow_control")!.execute("r2", {
      action: "resume", flowId: flow.flowId, nodeId: "dual-ask__ask_b", message: "最多 20 分钟", wait: true,
    }, null, null, ctx)).content[0].text);
    expect(ansB.status).toBe("completed");
    expect(capturedPrompt).toContain("采用特征集 V2");
    expect(capturedPrompt).toContain("最多 20 分钟");
    await h.emit("session_shutdown", {}, ctx);
  });

  test("A3: consecutive human gates emit distinct coordinator notifications while identical gate settlement stays deduplicated", async () => {
    const cwd = makeTmpDir("a3");
    const globalDir = makeTmpDir("a3-global");
    const lockPath = path.join(makeTmpDir("a3-lock"), "omp-plugins.lock.json");
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));

    const h = makeHarness({ cwd, globalDir, lockPath });
    const ctx = { cwd, hasUI: true, isIdle: () => true };

    await h.tools.get("enhance_flow_start")!.execute("s", {
      goal: "Consecutive human gates",
      nodes: [
        { id: "h1", kind: "human", dependsOn: [], human: { prompt: "确认第一步？" } },
        { id: "h2", kind: "human", dependsOn: ["h1"], human: { prompt: "确认第二步？" } },
      ],
    }, null, null, ctx);

    const eventMsgs = () => h.sentMessages.filter((m) => m.msg?.customType === "omp-enhance-flow-event");
    for (let i = 0; i < 40 && eventMsgs().length < 1; i++) await Bun.sleep(15);
    expect(eventMsgs()).toHaveLength(1);
    const current = async (index: number) => {
      const projected = await h.emit("context", { messages: [eventMsgs()[index]!.msg] }, ctx);
      return projected.messages[0].content;
    };
    expect(await current(0)).toContain("确认第一步？");

    const flowId = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("l1", { list: true }, null, null, ctx)).content[0].text).flows[0].flowId as string;
    const snap1 = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("st1", { flowId }, null, null, ctx)).content[0].text);
    const key1a = computeSettlementKey(snap1);
    const key1b = computeSettlementKey(snap1);
    expect(key1a).toBe(key1b);

    // Resume h1 -> hits h2 -> MUST emit a 2nd notification despite 0 role stages!
    await h.emit("message_end", { message: { role: "user", content: "第一步同意" } }, ctx);
    await h.tools.get("enhance_flow_control")!.execute("r1", {
      action: "resume", flowId, nodeId: "h1", message: "第一步同意",
    }, null, null, ctx);
    for (let i = 0; i < 40 && eventMsgs().length < 2; i++) await Bun.sleep(15);
    expect(eventMsgs()).toHaveLength(2);
    expect(await current(1)).toContain("确认第二步？");
    expect(await current(0)).not.toContain("确认第一步？");
    const snap2 = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("st2", { flowId }, null, null, ctx)).content[0].text);
    expect(computeSettlementKey(snap2)).not.toBe(key1a);

    // Resume h2 -> completes -> emits 3rd notification
    await h.emit("message_end", { message: { role: "user", content: "第二步同意" } }, ctx);
    await h.tools.get("enhance_flow_control")!.execute("r2", {
      action: "resume", flowId, nodeId: "h2", message: "第二步同意",
    }, null, null, ctx);
    for (let i = 0; i < 40 && eventMsgs().length < 3; i++) await Bun.sleep(15);
    expect(eventMsgs()).toHaveLength(3);
    expect(eventMsgs()[2]!.msg.content).toContain("completed");
    await h.emit("session_shutdown", {}, ctx);
  });

  test("A4: earlier dead-owner running checkpoint is reclaimed and resumed by flowId without touching newer Flow or live scoped lease", async () => {
    const cwd = makeTmpDir("a4");
    const globalDir = makeTmpDir("a4-global");
    const lockPath = path.join(makeTmpDir("a4-lock"), "omp-plugins.lock.json");
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));

    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const m1 = store.upsertMandate({ goal: "Older crashed flow", flowId: "flow-old" });
    const hoS1: HandoffEnvelope = {
      id: "ho-old-s1", mandateId: m1.id, mandateRev: 1, parentHandoffId: null, fromRole: "planner", toTarget: "s2",
      verdict: "ready", summary: "s1 done before crash", artifacts: [], verifiedFacts: [], openRisks: [],
      feedbackForUpstream: null, observedUsage: null, createdAt: "2026-11-26T00:00:01Z",
    };
    store.saveHandoff(hoS1);
    const oldMachine: FlowMachineState = {
      flowId: "flow-old", mandateId: m1.id, cwd, status: "running",
      spec: {
        version: 1, goal: "Older crashed flow", preset: "custom",
        nodes: [
          { id: "s1", kind: "role", role: "planner", dependsOn: [] },
          { id: "s2", kind: "role", role: "reviewer", dependsOn: ["s1"] },
        ],
        policies: normalizePolicies({}),
      },
      nodes: {
        s1: {
          nodeId: "s1", status: "succeeded", waveIndex: 0, effectiveWorkspace: "inherit", sessionResidency: "none",
          attempt: 1, repairRound: 0, activeStageId: "st-1", worktreePath: null, commitRef: null, currentModel: null,
          triedModels: [], lastHandoffId: hoS1.id, lastHandoff: hoS1, lastGateEvidence: null, lastError: null,
          lastRepairFeedback: null, questionsForUser: [], startedAt: "2026-11-26T00:00:00Z", endedAt: "2026-11-26T00:00:01Z",
        },
        s2: {
          nodeId: "s2", status: "running", waveIndex: 1, effectiveWorkspace: "inherit", sessionResidency: "none",
          attempt: 1, repairRound: 0, activeStageId: "st-2", worktreePath: null, commitRef: null, currentModel: null,
          triedModels: [], lastHandoffId: null, lastHandoff: null, lastGateEvidence: null, lastError: null,
          lastRepairFeedback: null, questionsForUser: [], startedAt: "2026-11-26T00:00:02Z", endedAt: null,
        },
      },
      nodeOrder: ["s1", "s2"], waves: [["s1"], ["s2"]], repairRound: 0, maxRepairRounds: 1, lastRejectionSig: null,
      nextStageSeq: 2, boardSeq: 0, initialHandoffId: null, lastHandoffId: hoS1.id, mergedRef: null,
      startedAt: "2026-11-26T00:00:00Z", endedAt: null,
    };
    store.saveFlowCheckpoint({
      flowId: "flow-old", mandateId: m1.id, goal: "Older crashed flow", cwd, roleChain: ["planner", "reviewer"],
      status: "running", currentIndex: 1, repairRound: 0, lastHandoffId: hoS1.id, maxRepairRounds: 1,
      ownerPid: 99999991, ownerStartToken: "dead-owner", snapshotJson: JSON.stringify({ flowId: "flow-old", status: "running", roleChain: ["planner", "reviewer"], stages: [] }),
      graphSpecJson: JSON.stringify(oldMachine.spec), machineStateJson: JSON.stringify(oldMachine), leaseMode: "read",
      updatedAt: "2026-11-26T00:00:05Z",
    });

    // Newer Flow 2 with its own live read lease!
    const m2 = store.upsertMandate({ goal: "Newer flow", flowId: "flow-new" });
    store.saveFlowCheckpoint({
      flowId: "flow-new", mandateId: m2.id, goal: "Newer flow", cwd, roleChain: ["reviewer"],
      status: "running", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
      ownerPid: process.pid, snapshotJson: JSON.stringify({ flowId: "flow-new", status: "running", roleChain: ["reviewer"], stages: [] }),
      leaseMode: "read", updatedAt: "2026-11-26T00:10:00Z",
    });
    const newLease = store.acquireScopedFlowLease("flow-new", "read", process.pid);
    store.close();

    const dispatched: string[] = [];
    const h = makeHarness({
      cwd, globalDir, lockPath,
      runnerFactory: () => ({
        runRoleTurn: async (ctx) => {
          dispatched.push(ctx.nodeId ?? ctx.role.id);
          const ho = createAndVerifyHandoff({
            store: ctx.store, role: ctx.role, cwd: ctx.cwd, mandate: ctx.mandate,
            verdict: "ready", summary: "s2 recovered",
            observedCalls: [{ toolCallId: "rc1", toolName: "read", isError: false, touchedPaths: [], timestamp: new Date().toISOString() }],
          });
          return { envelope: ho, observedCalls: [], assistantText: "ok", usage: null };
        },
      }),
    });
    const ctx = { cwd, hasUI: false };

    const stOld = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("st", { flowId: "flow-old" }, null, null, ctx)).content[0].text);
    expect(stOld.status).toBe("interrupted");
    expect(stOld.resumable).toBe(true);

    await h.emit("message_end", { message: { role: "user", content: "resume" } }, ctx);
    // Single-project lock prevents resuming flow-old while flow-new holds a live lease.
    const blockedWhileBusy = JSON.parse((await h.tools.get("enhance_flow_control")!.execute("res-busy", { action: "resume", flowId: "flow-old", wait: true }, null, null, ctx)).content[0].text);
    expect(blockedWhileBusy.resumed).not.toBe(true);
    const verifyLive = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      expect(verifyLive.getFlowCheckpoint("flow-new")?.status).toBe("running");
      expect(verifyLive.listActiveFlowLeases().some((l) => l.flowId === "flow-new" && l.leaseToken === newLease.leaseToken)).toBe(true);
      verifyLive.releaseProjectFlowLease("flow-new", newLease.leaseToken);
    } finally { verifyLive.close(); }

    // Once flow-new releases its lease, flow-old resumes cleanly and re-dispatches ONLY s2 (s1 preserved).
    const resOld = JSON.parse((await h.tools.get("enhance_flow_control")!.execute("res", { action: "resume", flowId: "flow-old", wait: true }, null, null, ctx)).content[0].text);
    expect(resOld.status).toBe("completed");
    expect(dispatched).toEqual(["s2"]); // ONLY s2 re-dispatched, s1 preserved!
    await h.emit("session_shutdown", {}, ctx);
  });

  test("A5: whole_flow waiting_input aborts running sibling cleanly as ready and re-dispatches it once on resume while keeping succeeded sibling", async () => {
    const cwd = makeTmpDir("a5");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const roles = new Map<string, RoleSpec>([
      ["planner", makeRole("planner", { permissions: { tools: ["read"], writable: [], protected: ["**"] } })],
      ["reviewer", makeRole("reviewer", { permissions: { tools: ["read"], writable: [], protected: ["**"] } })],
    ]);
    const spec: FlowGraphSpec = {
      version: 1, goal: "whole_flow sibling recovery", preset: "custom",
      nodes: [
        { id: "fast", kind: "role", role: "planner", dependsOn: [] },
        { id: "slow", kind: "role", role: "planner", dependsOn: [] },
        { id: "gate", kind: "human", dependsOn: ["fast"], human: { prompt: "继续并行吗？" } },
        { id: "join", kind: "role", role: "reviewer", dependsOn: ["slow", "gate"] },
      ],
      policies: normalizePolicies({ maxConcurrency: 3, pauseOnWaitingInput: "whole_flow" }),
    };
    const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
    expect(validation.ok).toBe(true);
    const flowId = "flow-a5";
    const mandate = store.upsertMandate({ goal: spec.goal, flowId });
    store.saveFlowCheckpoint({
      flowId, mandateId: mandate.id, goal: spec.goal, cwd, roleChain: ["fast", "slow", "gate", "join"],
      status: "running", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
      snapshotJson: "{}", updatedAt: new Date().toISOString(),
    });

    const calls: string[] = [];
    let slowAttempts = 0;
    const runner: RoleSessionRunner = {
      async runRoleTurn(ctx) {
        calls.push(ctx.nodeId!);
        if (ctx.nodeId === "slow" && slowAttempts === 0) {
          slowAttempts += 1;
          await new Promise<void>((resolve) => {
            if (ctx.signal?.aborted) return resolve();
            ctx.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return { envelope: null, observedCalls: [], assistantText: "", usage: null, cancelledByUser: true };
        }
        const ho = createAndVerifyHandoff({ store: ctx.store, role: ctx.role, cwd: ctx.cwd, mandate: ctx.mandate, verdict: "ready", summary: `${ctx.nodeId} ok` });
        return { envelope: ho, observedCalls: [], assistantText: "ok", usage: null };
      },
    };

    const paused = await executeFlowGraph({ cwd, store, flowId, mandate, spec, validation, roles, runner });
    expect(paused.status).toBe("waiting_input");
    expect(paused.finalState.nodes.fast!.status).toBe("succeeded");
    expect(paused.finalState.nodes.slow!.status).toBe("ready");
    expect(paused.finalState.nodes.gate!.status).toBe("waiting_input");

    const resumed = await executeFlowGraph({
      cwd, store, flowId, mandate, spec, validation, roles, runner,
      initialState: paused.finalState, resumeTargetNodeId: "gate", resumeReplyText: "确认继续",
    });
    expect(resumed.status).toBe("completed");
    expect(calls).toEqual(["fast", "slow", "slow", "join"]); // fast NOT re-run; slow re-dispatched once; join completed!
    store.close();
  });

  registerDeliveryTests();
});
