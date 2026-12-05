import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_FLOW_POLICIES, type FlowGraphSpec } from "../../src/core/graph-types.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { RoleSpec } from "../../src/core/types.ts";
import ompEnhance from "../../src/entry.ts";
import { validateFlowGraph } from "../../src/flow/graph.ts";
import { createInitialFlowState, transitionFlow } from "../../src/flow/machine.ts";
import { runWithSessionSupervisor } from "../../src/jobs/supervisor.ts";
import { createOmpRoleSessionRunner, createOmpSupervisorInspector } from "../../src/omp/session.ts";
import { FlowSessionPool } from "../../src/omp/session-pool.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "..", "..", "roles");

function makeRole(id: string): RoleSpec {
  return {
    id,
    name: id.toUpperCase(),
    description: `${id} role`,
    stance: "Execute",
    method: ["Run"],
    permissions: { tools: ["read", "write", "bash"] },
    exit: { requireToolEvidence: false, criteria: [] },
    source: "builtin",
    filePath: `/tmp/${id}.yaml`,
    contentSha256: "abc",
  };
}

describe("Phase 46 — Batch 1 Stability, Supervisor Evidence Guardrail, SQLite Lock-Freedom & Tool Sig Caching", () => {
  test("1. Delayed createAgentSession + stall/external cancel never calls prompt(), disposes session, skips warm pool, and does not poison subsequent abort", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "omp-p46-create-"));
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const mandate = store.upsertMandate({ goal: "Delayed create race test" });
      let promptCalls = 0;
      let disposeCalls = 0;
      const pool = new FlowSessionPool();
      const fakePi: any = {
        getAllTools: () => [{ name: "read" }, { name: "bash" }],
        getThinkingLevel: () => "off",
        pi: {
          settings: {},
          SessionManager: { inMemory: () => ({ kind: "mem" }) },
          async createAgentSession() {
            await Bun.sleep(110);
            return {
              session: {
                messages: [],
                async prompt() { promptCalls += 1; },
                async abort() {},
                async dispose() { disposeCalls += 1; },
                getLastAssistantText: () => "",
                getLastAssistantMessage: () => null,
              },
            };
          },
        },
      };

      const runner = createOmpRoleSessionRunner(fakePi, { cwd, modelRegistry: {} });
      const out = await runner.runRoleTurn({
        cwd,
        store,
        role: makeRole("worker"),
        mandate,
        flowId: "flw-delayed-create",
        nodeId: "worker",
        epistemicItems: [],
        upstreamHandoff: null,
        toTarget: "user",
        conditioningPrompt: "Role: worker\nStance:\nRun",
        taskPrompt: "Do task",
        stallTimeoutMs: 30,
        keepSessionWarm: true,
        sessionPool: pool,
      });

      expect(promptCalls).toBe(0);
      expect(disposeCalls).toBe(1);
      expect(out.stalled).toBeTruthy();
      expect(out.sessionWarm).toBeUndefined();
      expect(pool.checkoutWarm("flw-delayed-create", "worker", cwd)).toBeNull();

      // External abort during delayed creation also skips prompt & disposes cleanly
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 25);
      const out2 = await runner.runRoleTurn({
        cwd,
        store,
        role: makeRole("worker"),
        mandate,
        flowId: "flw-delayed-cancel",
        nodeId: "worker",
        epistemicItems: [],
        upstreamHandoff: null,
        toTarget: "user",
        conditioningPrompt: "Role: worker\nStance:\nRun",
        taskPrompt: "Do task",
        signal: ac.signal,
      });
      expect(promptCalls).toBe(0);
      expect(disposeCalls).toBe(2);
      expect(out2.cancelledByUser).toBe(true);
    } finally {
      store.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("2. Supervisor downgrades zero-evidence abort on healthy active session, aborts losing pulse inspector, and does not kill independent running siblings", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "omp-p46-sup-"));
    try {
      const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "none"), builtinRolesDir: BUILTIN_ROLES_DIR });
      const supRole = roles.get("supervisor")!;
      let onAbortCalled = false;
      let streamCount = 0;

      const res = await runWithSessionSupervisor({
        supervisorRole: supRole,
        goal: "Healthy active streaming work",
        inspector: {
          async evaluatePulse() {
            return { action: "abort", reason: "too slow", nextCheckSec: 5 };
          },
        },
        getPulse: () => {
          streamCount += 20;
          return { calls: 1, streamEvents: streamCount, summary: "read", activeTool: { toolCallId: "run", name: "bash", startedMs: 10, elapsedSec: 2, lastActivitySecAgo: 1, summary: "bash" } };
        },
        onAbort: () => { onAbortCalled = true; },
        run: async () => {
          await Bun.sleep(45);
          return "completed_cleanly";
        },
        initialDelayMs: 10,
        minIntervalMs: 10,
        maxIntervalMs: 30,
      });
      expect(res.result).toBe("completed_cleanly");
      expect(res.aborted).toBeNull();
      expect(onAbortCalled).toBe(false);
      expect(res.decisions.length).toBeGreaterThanOrEqual(1);
      expect(res.decisions[0]!.action).not.toBe("abort");

      // Losing evaluatePulse receives aborted signal and disposes its session
      let pulseSessionAborted = false;
      let pulseSessionDisposed = false;
      const slowInspector = createOmpSupervisorInspector(
        {
          pi: {
            settings: {},
            SessionManager: { inMemory: () => ({ kind: "mem" }) },
            async createAgentSession() {
              const gate = Promise.withResolvers<void>();
              return {
                session: {
                  messages: [],
                  async prompt() { await gate.promise; },
                  async abort() { pulseSessionAborted = true; gate.resolve(); },
                  async dispose() { pulseSessionDisposed = true; },
                  getLastAssistantText: () => '{"action":"continue","reason":"ok","nextCheckSec":30}',
                },
              };
            },
          },
        },
        { cwd, modelRegistry: {} },
      );
      const fastRes = await runWithSessionSupervisor({
        supervisorRole: supRole,
        goal: "Fast worker beats slow supervisor",
        inspector: slowInspector,
        getPulse: () => ({ calls: 1, summary: "read" }),
        run: async () => {
          await Bun.sleep(40);
          return "done";
        },
        initialDelayMs: 5,
        minIntervalMs: 10,
        maxIntervalMs: 30,
      });
      await Bun.sleep(20);
      expect(fastRes.result).toBe("done");
      expect(pulseSessionAborted).toBe(true);
      expect(pulseSessionDisposed).toBe(true);

      // Parallel Flow: NODE_ABORTED_BY_SUPERVISOR on shard-a does not kill healthy running shard-b
      const spec: FlowGraphSpec = {
        version: 1,
        goal: "Parallel independent shards",
        nodes: [
          { id: "a", kind: "role", role: "worker", dependsOn: [] },
          { id: "b", kind: "role", role: "worker", dependsOn: [] },
        ],
        policies: { ...DEFAULT_FLOW_POLICIES, workspaceStrategy: "inherit_only" },
      };
      const workerRoles = new Map([["worker", makeRole("worker")]]);
      const val = validateFlowGraph({ spec, roles: workerRoles, isGitRepo: false });
      let st = createInitialFlowState({
        flowId: "flw-par",
        mandateId: "m1",
        cwd,
        spec,
        validation: val,
        nowIso: "2026-12-04T00:00:00Z",
      });
      st.status = "running";
      st.nodes.a!.status = "running";
      st.nodes.a!.activeStageId = "s-a";
      st.nodes.b!.status = "running";
      st.nodes.b!.activeStageId = "s-b";
      const outA = transitionFlow(st, {
        type: "NODE_ABORTED_BY_SUPERVISOR",
        nodeId: "a",
        stageId: "s-a",
        reason: "deadlocked on shard a",
      }, "2026-12-04T00:00:10Z");
      expect(outA.commands.some((c) => c.type === "ABORT_NODE" && c.nodeId === "b")).toBe(false);
      expect(outA.state.status).toBe("running");
      expect(outA.state.nodes.b!.status).toBe("running");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("3. session_start and read-only /flow status do NOT stall for 5s when another connection holds a SQLite write lock", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "omp-p46-lock-"));
    const dbPath = path.join(cwd, ".omp-enhance", "state.sqlite");
    let locker: Database | null = null;
    try {
      // Seed DB with an already-dead running checkpoint (and zero undelivered outbox rows)
      const seed = new EnhanceStore(dbPath);
      const m = seed.upsertMandate({ goal: "Seed dead running flow", flowId: "flw-dead-1" });
      seed.saveFlowCheckpoint({
        flowId: "flw-dead-1",
        mandateId: m.id,
        goal: m.goal,
        cwd,
        roleChain: ["worker"],
        status: "running",
        currentIndex: 0,
        repairRound: 0,
        lastHandoffId: null,
        maxRepairRounds: 1,
        snapshotJson: JSON.stringify({ flowId: "flw-dead-1", status: "running", roleChain: ["worker"], entries: [] }),
        updatedAt: new Date().toISOString(),
        ownerPid: 999_999,
      });
      seed.close();

      // Hold an exclusive SQLite write lock in a second connection
      locker = new Database(dbPath);
      locker.exec("BEGIN IMMEDIATE;");

      const handlers = new Map<string, Array<(ev: any, ctx: any) => Promise<void> | void>>();
      const tools = new Map<string, any>();
      const pi: any = {
        cwd,
        on(ev: string, fn: any) { handlers.set(ev, [...(handlers.get(ev) ?? []), fn]); },
        registerTool(spec: any) { tools.set(spec.name, spec); },
        registerCommand() {},
        registerMessageRenderer() {},
        getAllTools: () => [{ name: "read" }],
      };
      ompEnhance(pi, { builtinRolesDir: BUILTIN_ROLES_DIR, globalRolesDir: path.join(cwd, "none") });
      const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => "s-lock" } };

      const t0 = performance.now();
      for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);
      const startMs = performance.now() - t0;
      expect(startMs).toBeLessThan(500);

      const t1 = performance.now();
      const statusOut = JSON.parse(
        (await tools.get("enhance_flow_status").execute("tc-st", { list: true, cwd }, undefined, undefined, ctx)).content[0].text,
      );
      const listMs = performance.now() - t1;
      expect(listMs).toBeLessThan(500);
      expect(statusOut.flows.some((f: any) => f.flowId === "flw-dead-1" && f.status === "interrupted")).toBe(true);
    } finally {
      try { locker?.exec("ROLLBACK;"); locker?.close(); } catch {}
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("4. setActiveTools failure does NOT cache lastAppliedRoleSig and retries cleanly on next before_agent_start", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "omp-p46-sig-"));
    try {
      let setActiveAttempts = 0;
      let activeTools: string[] = ["read", "write", "bash"];
      const handlers = new Map<string, Array<(ev: any, ctx: any) => Promise<any> | any>>();
      const commands = new Map<string, any>();
      const pi: any = {
        cwd,
        on(ev: string, fn: any) { handlers.set(ev, [...(handlers.get(ev) ?? []), fn]); },
        registerTool() {},
        registerCommand(name: string, spec: any) { commands.set(name, spec); },
        registerMessageRenderer() {},
        sendMessage() {},
        getAllTools: () => [{ name: "read" }, { name: "write" }, { name: "bash" }],
        getActiveTools: () => activeTools,
        async setActiveTools(names: string[]) {
          setActiveAttempts += 1;
          if (setActiveAttempts === 1) throw new Error("transient host setActiveTools failure");
          activeTools = [...names];
        },
      };
      ompEnhance(pi, { builtinRolesDir: BUILTIN_ROLES_DIR, globalRolesDir: path.join(cwd, "none") });
      const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => "s-sig" } };

      // Activate coordinator -> first setActiveTools throws (handled cleanly by /coord without caching applied sig!)
      await commands.get("coord").handler("", ctx);
      expect(setActiveAttempts).toBe(1);
      expect(activeTools).toContain("bash");

      // Next before_agent_start must NOT think coordinator role tools were already applied — must retry!
      for (const fn of handlers.get("before_agent_start") ?? []) await fn({ systemPrompt: "" }, ctx);
      expect(setActiveAttempts).toBe(2);
      expect(activeTools).not.toContain("bash");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
