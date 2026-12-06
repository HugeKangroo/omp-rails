import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FlowMachineState, ObservedToolCall } from "../../src/core/types.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { classifyBudgetPauseReply, getBudgetPause } from "../../src/flow/budget-pause.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { createInitialFlowState, transitionFlow } from "../../src/flow/machine.ts";
import type { RoleSessionRunner, RoleStepContext } from "../../src/flow/orchestrator.ts";
import { reconcileStoreHandoffUsage } from "../../src/flow/usage-ledger.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { registerEnhanceTools } from "../../src/omp/tools.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function fixture(kind: "flow_cost" | "critique" | "solo" = "solo") {
  const cwd = mkdtempSync(path.join(tmpdir(), "wave1-budget-"));
  const dbPath = path.join(cwd, ".omp-enhance", "state.sqlite");
  const store = new EnhanceStore(dbPath);
  cleanups.push(() => { store.close(); rmSync(cwd, { recursive: true, force: true }); });
  const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "none"), builtinRolesDir: path.resolve(import.meta.dir, "../../roles") });
  const flowId = "wave1-budget";
  const mandate = store.upsertMandate({ goal: "Write answer.txt", flowId });
  const chain = [roles.get("worker")!];
  if (kind === "flow_cost") chain.push(roles.get("reviewer")!);
  const spec = compileLinearChain(chain, mandate.goal, {
    workspaceStrategy: "inherit_only", soloBlindCritiqueMode: kind === "critique" ? "always" : "off",
  });
  if (kind !== "solo") spec.policies.maxCostUsd = 5;
  const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
  return { cwd, dbPath, store, roles, flowId, mandate, spec, validation };
}

const usage = (costUsd: number) => ({ inputTokens: costUsd * 10, outputTokens: costUsd, costUsd });
function finish(c: RoleStepContext, costUsd: number) {
  const writer = c.role.id === "worker";
  const file = path.join(c.cwd, "answer.txt");
  if (writer) writeFileSync(file, "draft");
  else expect(readFileSync(file, "utf8")).toBe("draft");
  const call: ObservedToolCall = {
    toolCallId: "evidence", toolName: writer ? "write" : "read", touchedPaths: ["answer.txt"], timestamp: new Date().toISOString(), isError: false,
  };
  const envelope = createAndVerifyHandoff({
    store: c.store, role: c.role, cwd: c.cwd, mandate: c.mandate, toTarget: c.toTarget, nodeId: c.nodeId,
    summary: "Checked answer.txt", verdict: "ready", artifactPaths: writer ? ["answer.txt"] : [],
    observedCalls: [call], observedUsage: usage(costUsd),
  });
  return { envelope, usage: usage(costUsd), assistantText: "verified", observedCalls: [call] };
}

const uncertain = [
  "", "稍等", "不取消", "别停止", "不要修改任何内容，也别再花钱", "不要追加", "勿中止", "别再花钱",
  "修改内容但不要再花钱", "是否修改", "怎么修改", "修改吗", "同意继续？改成蓝色", "取消还是继续", "继续，但稍等",
  "do not stop", "don't abort", "no stop", "stop spending", "don't spend", "no more spend", "do not modify",
  "修改还要多久", "修改需要多少钱", "修改内容但先给我报价", "rewrite within the current budget",
  "modify it if free", "modify and cancel", "rewrite but wait", "cancel?", "approve and cancel",
];

describe("Wave 1 budget intent and accounting", () => {
  test("only explicit decisions authorize a transition", () => {
    for (const reply of uncertain) expect([reply, classifyBudgetPauseReply(reply)]).toEqual([reply, "unclear"]);
    for (const reply of ["好的，请继续", "同意继续盲评", "Yes, please continue."]) expect(classifyBudgetPauseReply(reply)).toBe("approve");
    for (const reply of ["取消", "停止", "cancel", "No, stop."]) expect(classifyBudgetPauseReply(reply)).toBe("cancel");
    for (const reply of ["请改成蓝色方案再继续", "rewrite the result"]) expect(classifyBudgetPauseReply(reply)).toBe("revise");
  });

  for (const kind of ["critique", "flow_cost"] as const) {
    test(kind + " retains the draft on uncertainty, cancels at 10 and approves only the next stage at 11", async () => {
      const f = fixture(kind), calls: string[] = [];
      const runner: RoleSessionRunner = {
        async runRoleTurn(c) { calls.push(c.role.id); return finish(c, c.role.id === "worker" ? 10 : 1); },
      };
      const paused = await executeFlowGraph({ ...f, runner });
      expect(paused.status).toBe("waiting_input");
      expect(paused.finalState.pendingBudgetPause?.kind).toBe(kind);
      const resume = (resumeReplyText: string) => executeFlowGraph({ ...f, runner, initialState: structuredClone(paused.finalState), resumeReplyText });
      for (const reply of uncertain) {
        const held = await resume(reply);
        expect(held.status).toBe("waiting_input");
        expect(held.finalState.pendingBudgetPause).toEqual(paused.finalState.pendingBudgetPause);
        expect(held.finalState.totalUsage).toEqual(usage(10));
        expect(held.finalState.budgetBaselineCostUsd).toBeUndefined();
        expect(readFileSync(path.join(f.cwd, "answer.txt"), "utf8")).toBe("draft");
      }
      const cancelled = await resume("取消");
      expect(cancelled.status).toBe("cancelled");
      expect(cancelled.finalState.totalUsage).toEqual(usage(10));
      expect(calls).toEqual(["worker"]);
      const approved = await resume("好的，请继续");
      expect(approved.status).toBe("completed");
      expect(approved.finalState.pendingBudgetPause).toBeUndefined();
      expect(approved.finalState.totalUsage).toEqual(usage(11));
      expect(calls).toEqual(["worker", "reviewer"]);
    });
  }

  test("approval for a changed critique draft never authorizes an extra author turn", async () => {
    const f = fixture("critique");
    let calls = 0;
    const runner: RoleSessionRunner = { async runRoleTurn(c) { calls++; return finish(c, 10); } };
    const paused = await executeFlowGraph({ ...f, runner });
    writeFileSync(path.join(f.cwd, "answer.txt"), "external edit");
    const held = await executeFlowGraph({ ...f, runner, initialState: paused.finalState, resumeReplyText: "继续" });
    expect(held.status).toBe("waiting_input");
    expect(calls).toBe(1);
  });

  test("wall clock pause and pre-schema-32 checkpoints use the same decision gate", () => {
    const f = fixture(), now = new Date().toISOString();
    const initial = createInitialFlowState({ ...f, mandateId: f.mandate.id, nowIso: now });
    const running = transitionFlow(initial, { type: "FLOW_START" }, now).state;
    const paused = transitionFlow(running, {
      type: "FLOW_BUDGET_PAUSE", kind: "flow_wall_clock",
      reason: "Flow reached wall-clock limit (1s). Reply to resume for another window or cancel.",
    }, now).state;
    expect(paused.pendingBudgetPause?.kind).toBe("flow_wall_clock");
    delete paused.pendingBudgetPause;
    expect(getBudgetPause(paused)?.kind).toBe("flow_wall_clock");
    for (const replyText of uncertain) {
      const held = transitionFlow(paused, { type: "FLOW_RESUME", replyText }, now);
      expect(held.state.status).toBe("waiting_input");
      expect(held.commands.some(c => c.type === "DISPATCH_ROLE_NODE")).toBe(false);
    }
    expect(transitionFlow(paused, { type: "FLOW_RESUME", replyText: "取消" }, now).state.status).toBe("cancelled");
    expect(transitionFlow(paused, { type: "FLOW_RESUME", replyText: "继续" }, now).state.status).toBe("running");
  });

  test("a violation after saving a handoff costs 10 in both result and reopened SQLite checkpoint", async () => {
    const f = fixture();
    const result = await executeFlowGraph({
      ...f, runner: { async runRoleTurn(c) { return { ...finish(c, 10), boundaryViolations: ["protected"] }; } },
      onStateChange(state) {
        f.store.saveFlowCheckpoint({
          flowId: f.flowId, mandateId: f.mandate.id, goal: f.mandate.goal, cwd: f.cwd, roleChain: ["worker"],
          status: state.status === "violation" ? "violation" : "running", currentIndex: 0, repairRound: 0,
          lastHandoffId: state.lastHandoffId, maxRepairRounds: 2, snapshotJson: "{}", machineStateJson: JSON.stringify(state),
          updatedAt: new Date().toISOString(),
        });
      },
    });
    expect(result.status).toBe("violation");
    expect(result.finalState.totalUsage).toEqual(usage(10));
    f.store.close();
    const reopened = new EnhanceStore(f.dbPath);
    cleanups.push(() => reopened.close());
    const saved = JSON.parse(reopened.getFlowCheckpoint(f.flowId)!.machineStateJson!) as FlowMachineState;
    const h = reopened.listHandoffs(f.mandate.id)[0]!;
    expect(h.stageId).toBeTruthy();
    expect(saved.countedUsageKeys).toContain("stage:" + h.stageId);
    expect(saved.countedUsageKeys).toContain("env:" + h.id);
    expect(saved.totalUsage).toEqual(usage(10));
    expect(reconcileStoreHandoffUsage(saved, reopened, f.mandate.id)).toBe(false);
    expect(saved.totalUsage).toEqual(usage(10));
  });

  test("resume reconciles a durable handoff before dispatch when the checkpoint predates its charge", async () => {
    const f = fixture("flow_cost");
    let prior: FlowMachineState | undefined, calls = 0;
    const runner: RoleSessionRunner = { async runRoleTurn(c) { calls++; return finish(c, 10); } };
    await executeFlowGraph({ ...f, runner, onStateChange(state) {
      if (state.status === "running" && !state.totalUsage?.costUsd) prior = structuredClone(state);
    } });
    expect(prior).toBeDefined();
    const resumed = await executeFlowGraph({ ...f, runner, initialState: { ...prior!, status: "interrupted" } });
    expect(resumed.status).toBe("waiting_input");
    expect(resumed.finalState.pendingBudgetPause?.kind).toBe("flow_cost");
    expect(resumed.finalState.totalUsage).toEqual(usage(10));
    expect(calls).toBe(1);
  });

  test("hot fallback and aborted turns without handoffs retain independent costs", async () => {
    const f = fixture(), ids: string[] = [];
    const spec = f.validation.normalizedSpec ?? f.spec;
    spec.nodes[0]!.fallbackModels = ["fallback"];
    const result = await executeFlowGraph({
      ...f, runner: { async runRoleTurn(c) {
        ids.push(c.stageId!);
        if (ids.length === 1) return { envelope: null, observedCalls: [], assistantText: "", usage: usage(2), stalled: { idleSec: 90 } };
        return finish(c, 3);
      } },
    });
    expect(result.status).toBe("completed");
    expect(new Set(ids).size).toBe(2);
    expect(result.finalState.totalUsage).toEqual(usage(5));

    const other = fixture(), abort = new AbortController();
    const cancelled = await executeFlowGraph({
      ...other, signal: abort.signal, runner: { async runRoleTurn() {
        abort.abort();
        await Bun.sleep(5);
        return { envelope: null, observedCalls: [], assistantText: "", usage: usage(4), cancelledByUser: true };
      } },
    });
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.finalState.totalUsage).toEqual(usage(4));
  });

  test("revision preemption charges the interrupted request before dispatching another model turn", async () => {
    const f = fixture("critique");
    let calls = 0;
    const paused = await executeFlowGraph({
      ...f, runner: { async runRoleTurn() {
        calls++;
        return { envelope: null, observedCalls: [], assistantText: "", usage: usage(10), preemptedForRevision: true };
      } },
    });
    expect(paused.status).toBe("waiting_input");
    expect(paused.finalState.pendingBudgetPause?.kind).toBe("flow_cost");
    expect(paused.finalState.totalUsage).toEqual(usage(10));
    expect(calls).toBe(1);
  });

  test("model tools cannot turn a user's budget refusal into cancellation, spending or a revision", async () => {
    const f = fixture("critique");
    const paused = await executeFlowGraph({ ...f, runner: { async runRoleTurn(c) { return finish(c, 10); } } });
    const state = paused.finalState;
    f.store.saveFlowCheckpoint({
      flowId: f.flowId, mandateId: f.mandate.id, goal: f.mandate.goal, cwd: f.cwd, roleChain: ["worker"],
      status: "waiting_input", originSessionId: "owner", currentIndex: 0, repairRound: 0, lastHandoffId: state.lastHandoffId, maxRepairRounds: 2,
      snapshotJson: JSON.stringify({ endedAt: new Date(Date.now() - 1_000).toISOString() }), machineStateJson: JSON.stringify(state), graphSpecJson: JSON.stringify(f.spec),
      updatedAt: new Date().toISOString(),
    });
    type Registered = {
      name: string;
      execute(id: string, params: Record<string, unknown>, signal: undefined, update: undefined, ctx: unknown): Promise<{ content: Array<{ text: string }> }>;
    };
    const tools = new Map<string, Registered>();
    const pi = {
      cwd: f.cwd, getAllTools: () => [], getActiveTools: () => [],
      registerTool(tool: Registered) { tools.set(tool.name, tool); },
    };
    const hub = createWorkspaceHub(pi, { pluginLockPath: path.join(f.cwd, "isolated-plugin-lock.json"), builtinRolesDir: path.resolve(import.meta.dir, "../../roles"), globalRolesDir: path.join(f.cwd, "none") });
    cleanups.push(() => hub.disposeAll());
    registerEnhanceTools(pi, hub);
    const branch = [{ role: "user", content: "不取消，也不要修改，别再花钱", timestamp: Date.now() }];
    const ctx = { cwd: f.cwd, hasUI: false, sessionManager: { getSessionId: () => "owner", getBranch: () => branch } };
    hub.getWorkspace(ctx);
    hub.inputSync.observeHostTurnEvent("owner", "message_end", { message: branch[0] }, ctx);
    const call = async (name: string, params: Record<string, unknown>) => {
      const result = await tools.get(name)!.execute(name, { flowId: f.flowId, ...params }, undefined, undefined, ctx);
      return JSON.parse(result.content[0]!.text);
    };
    expect(await call("enhance_flow_control", { action: "resume", message: "approve" })).toMatchObject({ resumed: false, held: true });
    expect(await call("enhance_flow_control", { action: "cancel" })).toMatchObject({ cancelled: false });
    expect(await call("enhance_flow_steer", { steerMode: "revise", goal: "rewrite" })).toMatchObject({ blockedByAuthorityGuard: true });
    expect(await call("enhance_mandate", { action: "set", goal: "rewrite" })).toMatchObject({ blockedByAuthorityGuard: true });
    expect(f.store.getFlowCheckpoint(f.flowId)?.status).toBe("waiting_input");
    expect(f.store.getMandate(f.mandate.id)?.rev).toBe(f.mandate.rev);
    expect(f.store.listFlowSteers(f.flowId)).toEqual([]);
    branch.push({ role: "user", content: "取消", timestamp: Date.now() });
    hub.inputSync.observeHostTurnEvent("owner", "message_end", { message: branch[1] }, ctx);
    expect(await call("enhance_flow_control", { action: "cancel" })).toMatchObject({ cancelled: true });
    expect(f.store.getFlowCheckpoint(f.flowId)?.status).toBe("cancelled");
  });

  test("delegateNow charges child and final parent once, across SQLite migration and replay", async () => {
    const f = fixture();
    f.store.close();
    const db = new Database(f.dbPath);
    db.exec("ALTER TABLE handoffs DROP COLUMN stage_id; ALTER TABLE handoffs DROP COLUMN is_consultation_request; PRAGMA user_version=31");
    db.close();
    const store = new EnhanceStore(f.dbPath);
    cleanups.push(() => store.close());
    type Tool = { name: string; execute(id: string, params: Record<string, unknown>): Promise<{ isError?: boolean; content: Array<{ text: string }> }> };
    const failures: string[] = [];
    const pi = {
      getAllTools: () => ["read", "write"],
      pi: { async createAgentSession(cfg: { customTools: Tool[]; customSystemPrompt: string }) {
        const tool = cfg.customTools.find(t => t.name === "enhance_handoff")!;
        const writer = cfg.customSystemPrompt.includes("## Active Role: worker");
        const messages: unknown[] = [];
        const charge = (cost: number) => messages.push({ role: "assistant", usage: { input: cost * 10, output: cost, cost: { total: cost } } });
        const submit = async (params: Record<string, unknown>) => {
          const res = await tool.execute("ho", { verdict: "ready", summary: "Inspect answer.txt", artifactPaths: ["answer.txt"], ...params });
          if (res.isError) failures.push(res.content[0]!.text);
        };
        return { session: {
          messages, getLastAssistantText: () => "done", dispose: async () => {},
          async prompt() {
            const file = path.join(f.cwd, "answer.txt");
            if (writer) {
              writeFileSync(file, "draft");
              charge(3);
              await submit({ delegateNow: true, toTarget: "reviewer" });
              charge(7);
            } else {
              readFileSync(file, "utf8");
              charge(2);
              messages.push({ role: "toolResult", toolName: "read", toolCallId: "review", details: { path: "answer.txt" }, isError: false });
            }
            await submit({});
          },
        } };
      } },
    };
    const runner = createOmpRoleSessionRunner(pi, { cwd: f.cwd }, undefined, f.roles, 0, true);
    const result = await executeFlowGraph({ ...f, store, runner });
    expect(failures).toEqual([]);
    expect(result.status).toBe("completed");
    const rows = store.listHandoffs(f.mandate.id);
    expect(rows).toHaveLength(3);
    const request = rows.find(h => h.isConsultationRequest)!;
    expect(request.observedUsage).toBeNull();
    expect(request.stageId).toBe(rows.find(h => h.fromRole === "worker" && !h.isConsultationRequest)?.stageId);
    expect(result.finalState.totalUsage).toEqual(usage(12));
    expect(reconcileStoreHandoffUsage(result.finalState, store, f.mandate.id)).toBe(false);
    expect(result.finalState.totalUsage).toEqual(usage(12));
  });
});
