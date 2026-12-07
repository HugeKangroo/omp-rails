import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EnhanceStore } from "../../src/core/store.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleSessionRunner } from "../../src/flow/orchestrator.ts";
import { classifyBusyUserInput } from "../../src/omp/flow-input-sync.ts";
import ompEnhance from "../../src/entry.ts";

const tempDirs: string[] = [];
const builtinRolesDir = path.resolve(import.meta.dir, "../../roles");

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createHarness(input: {
  cwd: string;
  globalDir: string;
  lockPath: string;
  runner?: RoleSessionRunner;
  branchEntries?: any[];
  extraTools?: Array<{ name: string }>;
}) {
  const handlers = new Map<string, Array<(ev: any, ctx: any) => any>>();
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const sentMessages: Array<{ content: string; customType?: string }> = [];
  const entries = input.branchEntries ?? [];
  const allTools = [
    { name: "read" }, { name: "write" }, { name: "edit" }, { name: "grep" }, { name: "bash" },
    { name: "enhance_flow_start" }, { name: "enhance_flow_status" }, { name: "enhance_flow_steer" }, { name: "enhance_flow_control" }, { name: "enhance_handoff" }, { name: "enhance_mandate" }, { name: "enhance_job" },
    ...(input.extraTools ?? []),
  ];
  let activeTools = allTools.map((t) => t.name);

  const pi: any = {
    cwd: input.cwd,
    on(event: string, fn: (ev: any, ctx: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand(name: string, spec: any) { commands.set(name, spec); },
    registerTool(spec: any) { tools.set(spec.name, spec); },
    sendMessage(msg: any) { sentMessages.push(msg); return true; },
    appendEntry(customType: string, data: any) {
      entries.push({ type: "custom", id: `e-${entries.length + 1}`, customType, data });
    },
    getAllTools: () => allTools,
    getActiveTools: () => [...activeTools],
    setActiveTools: async (next: string[]) => { activeTools = [...next]; },
    setModel: async () => {},
    getThinkingLevel: () => "low",
    setThinkingLevel: () => {},
    pi: { settings: {} },
  };

  ompEnhance(pi, {
    globalRolesDir: input.globalDir,
    builtinRolesDir,
    pluginLockPath: input.lockPath,
    ...(input.runner ? { runnerFactory: () => input.runner! } : {}),
  });

  const emit = async (event: string, ev: any, ctx: any) => {
    let last: any;
    for (const fn of handlers.get(event) ?? []) last = await fn(ev, ctx);
    return last;
  };

  const makeCtx = (opts: { sessionId?: string; hasUI?: boolean; isIdle?: () => boolean } = {}) => ({
    cwd: input.cwd,
    hasUI: opts.hasUI ?? false,
    ...(opts.isIdle ? { isIdle: opts.isIdle } : {}),
    sessionManager: {
      getSessionId: () => opts.sessionId ?? "sess-1",
      getBranch: () => entries,
    },
    ui: { setStatus: () => {}, setWidget: () => {}, notify: () => {} },
  });

  return { pi, commands, tools, sentMessages, entries, emit, makeCtx, getActiveTools: () => [...activeTools] };
}

function makeColorRunner(seenRevs: number[], gate?: { promise: Promise<void> }): RoleSessionRunner {
  return {
    async runRoleTurn(stepCtx) {
      seenRevs.push(stepCtx.mandate.rev);
      const isRed = /red/i.test(stepCtx.mandate.goal);
      if (!isRed && gate) await gate.promise;
      const rel = isRed ? "red.txt" : "blue.txt";
      writeText(path.join(stepCtx.cwd, rel), isRed ? "RED\n" : "BLUE\n");
      const call = { toolCallId: `c-${seenRevs.length}`, toolName: "write", isError: false, touchedPaths: [rel], timestamp: new Date().toISOString() };
      const env = createAndVerifyHandoff({
        store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
        toTarget: stepCtx.toTarget, verdict: "ready", summary: isRed ? "Delivered RED" : "Delivered BLUE",
        artifactPaths: [rel], observedCalls: [call],
      });
      return { envelope: env, observedCalls: [call], assistantText: "done", usage: null };
    },
  };
}

describe("Phase 25 Round 1 — Core Loop (P1-1, P1-2, P1-5, Classification, MCP Hot-Reload)", () => {
  test("1. P1-1: holds settlement past 5s timeout on pending input (linear & DAG), accepts slow steer & cross-process restart to deliver RED, and completes on pure query", async () => {
    // 1a) Slow delay >5s on BOTH linear and DAG + cross-process restart
    for (const route of ["linear", "dag"] as const) {
      const root = makeTempDir(`p25-p1-1-${route}`);
      const cwd = path.join(root, "proj");
      const globalDir = path.join(root, "global");
      const lockPath = path.join(root, "lock.json");
      mkdirSync(cwd, { recursive: true });
      writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));

      let releaseBlue!: () => void;
      const gate = { promise: new Promise<void>((r) => { releaseBlue = r; }) };
      const seenRevs: number[] = [];
      const h1 = createHarness({ cwd, globalDir, lockPath, runner: makeColorRunner(seenRevs, gate) });
      const ctx1 = h1.makeCtx({ hasUI: false });
      await h1.emit("session_start", {}, ctx1);

      const startParams = route === "linear"
        ? { action: "start", roles: ["dev"], goal: "Deliver BLUE", wait: true }
        : { action: "start", nodes: [{ id: "build", role: "dev", brief: "Deliver BLUE" }], goal: "Deliver BLUE", wait: true };
      const startPromise = h1.tools.get("enhance_flow_start")!.execute("s-1", startParams, null, null, ctx1);
      await new Promise((r) => setTimeout(r, 60));

      // Submit user revision via input hook, then release old BLUE worker
      await h1.emit("input", { id: `uin-${route}`, text: "客户改主意了，只要红版。" }, ctx1);
      releaseBlue();
      const startRes = JSON.parse((await startPromise).content[0].text);
      expect(startRes.detachedOnUserInput).toBe(true);
      const flowId = startRes.flowId as string;

      // Wait >5.3s so worker hits 5s pending-input timeout and releases lease as "interrupted" (NOT "completed"!)
      await new Promise((r) => setTimeout(r, 5_350));
      const storeCheck = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
      try {
        const cp = storeCheck.getFlowCheckpoint(flowId)!;
        expect(cp.status).toBe("interrupted");
        expect(storeCheck.getMandate(cp.mandateId)!.status).toBe("active");
        expect(storeCheck.listOpenPendingFlowInputs(flowId).length).toBe(1);
      } finally { storeCheck.close(); }

      // Shut down Process 1 and simulate cross-process restart in Process 2 -> steer revises to RED and auto-resumes to completion!
      await h1.emit("session_shutdown", {}, ctx1);

      const h2 = createHarness({ cwd, globalDir, lockPath, runner: makeColorRunner(seenRevs) });
      const ctx2 = h2.makeCtx({ hasUI: false });
      await h2.emit("session_start", {}, ctx2);
      await h2.emit("message_end", { message: { role: "user", content: "客户改主意了，只要红版。" } }, ctx2);
      const steerRes = JSON.parse((await h2.tools.get("enhance_flow_steer")!.execute("st-1", {
        flowId, message: "改做红版", goal: "Deliver RED", wait: true,
      }, null, null, ctx2)).content[0].text);
      expect(steerRes.status).toBe("completed");
      expect(steerRes.goal).toBe("Deliver RED");
      expect(seenRevs).toEqual([1, 2]);
      expect(existsSync(path.join(cwd, "red.txt"))).toBe(true);
      await h2.emit("session_shutdown", {}, ctx2);
    }

    // 1b) Pure progress query held past timeout completes original rev1 WITHOUT re-running worker!
    const rootQ = makeTempDir("p25-p1-1-query");
    const cwdQ = path.join(rootQ, "proj");
    const globalQ = path.join(rootQ, "global");
    const lockQ = path.join(rootQ, "lock.json");
    mkdirSync(cwdQ, { recursive: true });
    writeText(lockQ, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));
    let releaseQ!: () => void;
    const gateQ = { promise: new Promise<void>((r) => { releaseQ = r; }) };
    const seenQ: number[] = [];
    const hq = createHarness({ cwd: cwdQ, globalDir: globalQ, lockPath: lockQ, runner: makeColorRunner(seenQ, gateQ) });
    const ctxQ = hq.makeCtx({ hasUI: false });
    await hq.emit("session_start", {}, ctxQ);
    const pQ = hq.tools.get("enhance_flow_start")!.execute("sq-1", { roles: ["dev"], goal: "Deliver BLUE", wait: true }, null, null, ctxQ);
    await new Promise((r) => setTimeout(r, 60));
    // Ambiguous progress query initially classified as pending
    await hq.emit("input", { id: "uin-q-1", text: "顺便问一下蓝版目前写到第几步了？" }, ctxQ);
    releaseQ();
    const detQ = JSON.parse((await pQ).content[0].text);
    const flowQ = detQ.flowId as string;
    await new Promise((r) => setTimeout(r, 5_350));

    // Coordinator processes user turn and finishes WITHOUT revising mandate -> agent_end resolves as query and completes original rev1!
    await hq.emit("before_agent_start", { systemPrompt: ["Base"], userMessage: "顺便问一下蓝版目前写到第几步了？" }, ctxQ);
    await hq.emit("agent_end", { messages: [{ role: "assistant", content: "蓝版已写好，正在等待交付。", stopReason: "stop" }] }, ctxQ);
    await new Promise((r) => setTimeout(r, 150));

    const stQ = JSON.parse((await hq.tools.get("enhance_flow_status")!.execute("sq-st", { flowId: flowQ }, null, null, ctxQ)).content[0].text);
    expect(stQ.status).toBe("completed");
    expect(stQ.goal).toBe("Deliver BLUE");
    expect(seenQ).toEqual([1]);
    await hq.emit("session_shutdown", {}, ctxQ);
  }, 25_000);

  test("2. P1-2: resumed human -> dev DAG rebuilds mandate machine checks for rev2 (RED passes, BLUE rejected)", async () => {
    for (const workerColor of ["RED", "BLUE"] as const) {
      const root = makeTempDir(`p25-p1-2-${workerColor}`);
      const cwd = path.join(root, "proj");
      const globalDir = path.join(root, "global");
      const lockPath = path.join(root, "lock.json");
      mkdirSync(cwd, { recursive: true });
      writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));

      const seenCoverageKeys: Array<Array<string | number>> = [];
      const runner: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          seenCoverageKeys.push([...(stepCtx.role.exit.expectedCoverage?.[0]?.requiredKeys ?? [])]);
          writeText(path.join(stepCtx.cwd, "swatch.json"), JSON.stringify([{ color: workerColor }]));
          const call = { toolCallId: "sw-1", toolName: "write", isError: false, touchedPaths: ["swatch.json"], timestamp: new Date().toISOString() };
          try {
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              toTarget: stepCtx.toTarget, verdict: "ready", summary: `Delivered ${workerColor}`,
              artifactPaths: ["swatch.json"], observedCalls: [call],
            });
            return { envelope: env, observedCalls: [call], assistantText: "done", usage: null };
          } catch (err) {
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: { ...stepCtx.role, exit: { requireToolEvidence: false, criteria: [] } },
              cwd: stepCtx.cwd, mandate: stepCtx.mandate, toTarget: stepCtx.toTarget,
              verdict: "needs_input", summary: `Coverage rejected: ${String(err)}`,
              questionsForUser: ["Fix color mismatch?"], observedCalls: [call],
            });
            return { envelope: env, observedCalls: [call], assistantText: "rejected", usage: null };
          }
        },
      };

      const h = createHarness({ cwd, globalDir, lockPath, runner });
      const ctx = h.makeCtx({ hasUI: false });
      await h.emit("session_start", {}, ctx);
      const s1 = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("g-1", {
        goal: "deliver blue swatch",
        acceptance: ["swatch.json contains BLUE"],
        expectedCoverage: [{ filePath: "swatch.json", keyField: "color", requiredKeys: ["BLUE"] }],
        nodes: [
          { id: "approve", kind: "human", human: { prompt: "Confirm swatch?" } },
          { id: "dev", role: "dev", dependsOn: ["approve"], brief: "Write swatch.json" },
        ],
        wait: true,
      }, null, null, ctx)).content[0].text);
      expect(s1.status).toBe("waiting_input");
      const flowId = s1.flowId as string;

      // Revise mandate to RED while paused at human gate
      await h.emit("message_end", { message: { role: "user", content: "Switch to RED and approve the revised swatch." } }, ctx);
      const rev = JSON.parse((await h.tools.get("enhance_mandate")!.execute("m-2", {
        action: "set", flowId, goal: "deliver red swatch", acceptance: ["swatch.json contains RED"],
        expectedCoverage: [{ filePath: "swatch.json", keyField: "color", requiredKeys: ["RED"] }],
      }, null, null, ctx)).content[0].text);
      expect(rev.mandate.rev).toBe(2);

      // Resume -> worker MUST receive RED expectedCoverage (NOT frozen BLUE!)
      const res = JSON.parse((await h.tools.get("enhance_flow_control")!.execute("g-2", {
        action: "resume", flowId, nodeId: "approve", message: "Approved, go ahead", wait: true,
      }, null, null, ctx)).content[0].text);

      expect(seenCoverageKeys).toEqual([["RED"]]);
      if (workerColor === "RED") {
        expect(res.status).toBe("completed");
      } else {
        expect(res.status).not.toBe("completed");
        expect(JSON.stringify(res)).toContain("RED");
      }
      await h.emit("session_shutdown", {}, ctx);
    }
  });

  test("3. P1-5: waiting_input never swallows early reply on delayed flush, blocks guessed reply on progress query, and retries cleanly after project busy", async () => {
    // 3a) Early user reply before delayed flush
    {
      const root = makeTempDir("p25-p1-5-early");
      const cwd = path.join(root, "proj");
      const globalDir = path.join(root, "global");
      const lockPath = path.join(root, "lock.json");
      mkdirSync(cwd, { recursive: true });
      writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));

      let turnCount = 0;
      const runner: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          turnCount += 1;
          if (turnCount === 1) {
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              toTarget: stepCtx.toTarget, verdict: "needs_input", summary: "Landscape or portrait?",
              questionsForUser: ["Landscape or portrait?"],
            });
            return { envelope: env, observedCalls: [], assistantText: "ask", usage: null };
          }
          writeText(path.join(stepCtx.cwd, "out.txt"), "landscape\n");
          const call = { toolCallId: "t2", toolName: "write", isError: false, touchedPaths: ["out.txt"], timestamp: new Date().toISOString() };
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: stepCtx.toTarget, verdict: "ready", summary: "Done landscape", artifactPaths: ["out.txt"], observedCalls: [call],
          });
          return { envelope: env, observedCalls: [call], assistantText: "done", usage: null };
        },
      };

      const branch: any[] = [{ type: "message", id: "u1", message: { role: "user", content: "Create poster" } }];
      const h = createHarness({ cwd, globalDir, lockPath, runner, branchEntries: branch });
      let hostIdle = false;
      const ctx = h.makeCtx({ hasUI: true, isIdle: () => hostIdle });
      await h.emit("session_start", {}, ctx);
      const started = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("w-1", {
        roles: ["dev"], goal: "Create poster",
      }, null, null, ctx)).content[0].text);
      const flowId = started.flowId as string;
      await new Promise((r) => setTimeout(r, 80));

      // User immediately replies BEFORE delayed outbox flush runs!
      branch.push({ type: "message", id: "u2", message: { role: "user", content: "Landscape, please.", timestamp: Date.now() } });
      hostIdle = true;
      await h.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, ctx);

      // Delayed flush MUST NOT overwrite waitingUserMsgCount 1 -> 2; resume MUST succeed!
      const resumed = JSON.parse((await h.tools.get("enhance_flow_control")!.execute("w-2", {
        action: "resume", flowId, message: "Landscape, please.", wait: true,
      }, null, null, ctx)).content[0].text);
      expect(resumed.status).toBe("completed");
      expect(turnCount).toBe(2);
      await h.emit("session_shutdown", {}, ctx);
    }

    // 3b) Progress query ("进度怎么样？") MUST NOT allow guessed answer to resume waiting_input
    {
      const root = makeTempDir("p25-p1-5-guessed");
      const cwd = path.join(root, "proj");
      const globalDir = path.join(root, "global");
      const lockPath = path.join(root, "lock.json");
      mkdirSync(cwd, { recursive: true });
      writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));
      let turns = 0;
      const runner: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          turns += 1;
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: stepCtx.toTarget, verdict: "needs_input", summary: "Ask aspect", questionsForUser: ["Portrait or landscape?"],
          });
          return { envelope: env, observedCalls: [], assistantText: "ask", usage: null };
        },
      };
      const branch: any[] = [{ type: "message", id: "u1", message: { role: "user", content: "Create poster" } }];
      const h = createHarness({ cwd, globalDir, lockPath, runner, branchEntries: branch });
      const ctx = h.makeCtx({ hasUI: false });
      await h.emit("session_start", {}, ctx);
      const s1 = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("g-1", {
        roles: ["dev"], goal: "Create poster", wait: true,
      }, null, null, ctx)).content[0].text);
      expect(s1.status).toBe("waiting_input");

      // User only asks progress -> model guesses "Portrait, please." -> MUST be rejected!
      branch.push({ type: "message", id: "u2", message: { role: "user", content: "进度怎么样？", timestamp: Date.now() } });
      const guessed = JSON.parse((await h.tools.get("enhance_flow_control")!.execute("g-2", {
        action: "resume", flowId: s1.flowId, message: "Portrait, please.", wait: true,
      }, null, null, ctx)).content[0].text);
      expect(guessed.awaitingUserReply).toBe(true);
      expect(guessed.queryNotAnswer).toBe(true);
      expect(turns).toBe(1);
      await h.emit("session_shutdown", {}, ctx);
    }

    // 3c) Busy project saves reply WITHOUT consuming turn key -> retry (both with & without message) succeeds once idle!
    {
      const root = makeTempDir("p25-p1-5-busy");
      const cwd = path.join(root, "proj");
      const globalDir = path.join(root, "global");
      const lockPath = path.join(root, "lock.json");
      mkdirSync(cwd, { recursive: true });
      writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));

      let turns = 0;
      const runner: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          turns += 1;
          writeText(path.join(stepCtx.cwd, "poster.txt"), "landscape\n");
          const call = { toolCallId: `b-${turns}`, toolName: "write", isError: false, touchedPaths: ["poster.txt"], timestamp: new Date().toISOString() };
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: stepCtx.toTarget, verdict: "ready", summary: "Done", artifactPaths: ["poster.txt"], observedCalls: [call],
          });
          return { envelope: env, observedCalls: [call], assistantText: "done", usage: null };
        },
      };

      const branch: any[] = [{ type: "message", id: "u1", message: { role: "user", content: "Create poster" } }];
      const h = createHarness({ cwd, globalDir, lockPath, runner, branchEntries: branch });
      const ctx = h.makeCtx({ hasUI: false });
      await h.emit("session_start", {}, ctx);
      const s1 = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("b-1", {
        goal: "Create poster",
        nodes: [
          { id: "choice", kind: "human", human: { prompt: "Portrait or landscape?" } },
          { id: "signer", kind: "human", human: { prompt: "Name the reviewer?" } },
          { id: "dev", role: "dev", dependsOn: ["choice", "signer"], brief: "Write poster.txt" },
        ],
        wait: true,
      }, null, null, ctx)).content[0].text);
      expect(s1.status).toBe("waiting_input");
      const flowId = s1.flowId as string;

      // Hold project lease via another process/flow to simulate busy project
      const lockStore = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
      const otherLease = lockStore.acquireProjectFlowLease("flow-other-busy", process.pid);

      const literal = "@alice will approve the landscape poster.";
      branch.push({ type: "message", id: "u2", message: { role: "user", content: literal, timestamp: Date.now() } });
      const resumeNode = async (nodeId: string, message?: string) => JSON.parse((await h.tools.get("enhance_flow_control")!.execute("busy", {
        action: "resume", flowId, nodeId, message, wait: true,
      }, null, null, ctx)).content[0].text);
      try {
        for (let i = 0; i < 2; i++) expect(await resumeNode("choice", "Landscape")).toMatchObject({ busy: true, savedReply: true });
        expect(lockStore.getFlowCheckpoint(flowId)?.waitingConsumedTurnKey).toBeUndefined();
        const [receipt] = lockStore.listFlowSteers(flowId);
        expect(lockStore.listFlowSteers(flowId)).toHaveLength(1);
        expect(receipt).toMatchObject({ text: literal, targetRole: "choice", source: "user" });
        lockStore.releaseProjectFlowLease("flow-other-busy", otherLease.leaseToken);

        // Old databases have untargeted or node-only rows, neither proves this question.
        lockStore.appendFlowSteer(flowId, { steerId: "reply-legacy", text: "obsolete", targetRole: "signer" });
        expect(await resumeNode("signer")).toMatchObject({ resumed: false, requiresReply: true });
        expect(await resumeNode("signer", "Reassign the answer")).toMatchObject({ resumed: false, requiresReply: true });
        const audits = () => lockStore.listFlowBoardEvents(flowId).filter(e => e.kind === "user_steer").map(e => [e.nodeId, e.text]);
        expect(audits()).toEqual([]);
        expect(lockStore.listFlowSteers(flowId, { unconsumedOnly: true })).toHaveLength(2);
        expect(await resumeNode("choice")).toMatchObject({ status: "waiting_input" });
        expect(audits()).toEqual([["choice", literal]]);
        expect(lockStore.listFlowSteers(flowId, { unconsumedOnly: true }).map(s => s.steerId)).toEqual(["reply-legacy"]);
        branch.push({ type: "message", id: "u3", message: { role: "user", content: "Morgan will sign.", timestamp: Date.now() } });
        expect(await resumeNode("signer", "Morgan")).toMatchObject({ status: "completed" });
        expect(audits()).toEqual([["choice", literal], ["signer", "Morgan will sign."]]);
        expect(turns).toBe(1);
      } finally { lockStore.close(); }
      await h.emit("session_shutdown", {}, ctx);
    }
  });

  test("a queued specialist reply remains bound to its asking handoff when a parallel human settles", async () => {
    const cwd = makeTempDir("same-question"), lockPath = path.join(cwd, "plugins.json");
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));
    const branch: any[] = [];
    const post = (id: string, content: string) => branch.push({ type: "message", id, message: { role: "user", content, timestamp: Date.now() } });
    const dispatched: string[] = [];
    const h = createHarness({ cwd, globalDir: path.join(cwd, "roles"), lockPath, branchEntries: branch, runner: {
      async runRoleTurn(step) {
        const asking = step.nodeId === "review" && !step.replyText;
        if (step.replyText) dispatched.push(step.replyText);
        const observedCalls = [{ toolCallId: "read-" + step.stageId, toolName: "read", isError: false, touchedPaths: ["plugins.json"], timestamp: new Date().toISOString() }];
        const delivering = step.nodeId === "deliver";
        if (delivering) {
          writeText(path.join(step.cwd, "release.txt"), "Reviewed");
          observedCalls.push({ toolCallId: "write", toolName: "write", isError: false, touchedPaths: ["release.txt"], timestamp: new Date().toISOString() });
        }
        const envelope = createAndVerifyHandoff({
          ...step, observedCalls, verdict: asking ? "needs_input" : "ready", summary: asking ? "Which format?" : "Checked format",
          ...(delivering ? { artifactPaths: ["release.txt"] } : {}),
          ...(asking ? { questionsForUser: ["Which format?"] } : {}),
        });
        return { envelope, observedCalls, assistantText: envelope.summary, usage: null };
      },
    } });
    const ctx = h.makeCtx({ hasUI: false });
    await h.emit("session_start", {}, ctx);
    post("start", "Review the release notes");
    const start = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("start", {
      goal: "Review the release notes", wait: true, nodes: [
        { id: "review", role: "reviewer" },
        { id: "owner", kind: "human", human: { prompt: "Who owns the notes?" } },
        { id: "deliver", role: "dev", dependsOn: ["review", "owner"] },
      ],
    }, null, null, ctx)).content[0].text);
    expect(start.status).toBe("waiting_input");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite")), id = start.flowId;
    const resume = async (nodeId: string, message?: string) => JSON.parse((await h.tools.get("enhance_flow_control")!.execute("reply", {
      action: "resume", flowId: id, nodeId, message, wait: true,
    }, null, null, ctx)).content[0].text);
    try {
      const cp = store.getFlowCheckpoint(id)!;
      const rt = JSON.parse(cp.machineStateJson!).nodes.review;
      expect(rt.activeStageId).toBeNull();
      expect(rt.lastHandoffId).toBeString();
      const lease = store.acquireProjectFlowLease("busy-project", process.pid);
      post("format", "@morgan requests PDF");
      expect(await resume("review", "PDF")).toMatchObject({ busy: true, savedReply: true });
      store.releaseProjectFlowLease("busy-project", lease.leaseToken);
      post("owner", "Taylor owns them");
      expect(await resume("owner", "Taylor")).toMatchObject({ status: "waiting_input" });
      const next = store.getFlowCheckpoint(id)!;
      expect(next.settledEventKey).not.toBe(cp.settledEventKey);
      expect(JSON.parse(next.machineStateJson!).nodes.review.lastHandoffId).toBe(rt.lastHandoffId);
      post("retry", "Resume my saved format reply.");
      expect(await resume("review")).toMatchObject({ status: "completed" });
      expect(dispatched).toEqual(["@morgan requests PDF"]);
      expect(store.listFlowBoardEvents(id).filter(e => e.kind === "user_steer").map(e => [e.nodeId, e.text]))
        .toEqual([["owner", "Taylor owns them"], ["review", "@morgan requests PDF"]]);
    } finally { store.close(); await h.emit("session_shutdown", {}, ctx); }
  });

  test("4. classifies negated/attribute-preserving Chinese revisions and separate-order requests as pending under single-active-Flow while keeping queries as query", () => {
    expect(classifyBusyUserInput("保留原单，另做一个红版。")).toBe("pending");
    expect(classifyBusyUserInput("不要保留原单，也不要另开一个，把这单换成红版。")).toBe("pending");
    expect(classifyBusyUserInput("保留原来的画幅比例，蓝色改成红色。")).toBe("pending");
    expect(classifyBusyUserInput("客户改主意了，只要红版。")).toBe("pending");
    expect(classifyBusyUserInput("进度怎么样？")).toBe("query");
    expect(classifyBusyUserInput("Keep the original aspect ratio, change blue to red.")).toBe("pending");
    expect(classifyBusyUserInput("Keep the original order and start a separate task for red.")).toBe("pending");
  });

  test("5. hot-reloads permissions.mcp false -> true on an open session so registered mcp_* tools immediately appear", async () => {
    const root = makeTempDir("p25-mcp-hotreload");
    const cwd = path.join(root, "proj");
    const globalDir = path.join(root, "global");
    const lockPath = path.join(root, "lock.json");
    mkdirSync(cwd, { recursive: true });
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "palette-auditor", flowRoutingMode: "auto" } } }));

    const rolePath = path.join(globalDir, "palette-auditor.yaml");
    const makeYaml = (mcp: boolean) => [
      "id: palette-auditor",
      "name: Palette Auditor",
      "description: Palette Auditor",
      "stance: Audit palettes",
      "method:",
      "  - Inspect palettes",
      "permissions:",
      "  tools: [read, grep]",
      "  writable: []",
      '  protected: ["**"]',
      `  mcp: ${mcp}`,
      "exit:",
      "  require_tool_evidence: false",
    ].join("\n") + "\n";

    writeText(rolePath, makeYaml(false));
    const h = createHarness({ cwd, globalDir, lockPath, extraTools: [{ name: "mcp_palette_catalog" }] });
    const ctx = h.makeCtx({ hasUI: true });
    await h.emit("session_start", {}, ctx);
    await h.emit("before_agent_start", { systemPrompt: ["Base"] }, ctx);
    expect(h.getActiveTools()).not.toContain("mcp_palette_catalog");

    // Flip ONLY permissions.mcp: false -> true on disk -> next turn MUST immediately expose mcp_palette_catalog!
    writeText(rolePath, makeYaml(true));
    await h.emit("before_agent_start", { systemPrompt: ["Base"] }, ctx);
    expect(h.getActiveTools()).toContain("mcp_palette_catalog");
    await h.emit("session_shutdown", {}, ctx);
  });
});
