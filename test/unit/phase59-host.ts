import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveRoleRuntimeConfig } from "../../src/core/settings.ts";
import type { FlowGraphSpec } from "../../src/core/types.ts";
import ompEnhance from "../../src/entry.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { createInitialFlowState } from "../../src/flow/machine.ts";
import { CHILD_SESSION_REENTRY_ENV, isRecursiveExtensionReentry, withChildSessionReentryGuard } from "../../src/omp/agent-inheritance.ts";
import { registerFlowTool } from "../../src/omp/flow-tool.ts";
import { modelSettingsReader, type OmpHostContext } from "../../src/omp/host-adapter.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { inspectForegroundTurnEnd } from "../../src/omp/session.ts";
import { schemaKit } from "../../src/omp/tools.ts";
import { evaluateWorkspaceTrust, grantProjectTrust, revokeProjectTrust } from "../../src/omp/trust.ts";
import { isProjectTrusted, SessionBaselineManager } from "../../src/omp/workspace.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

function temp() {
  const dir = mkdtempSync(path.join(tmpdir(), "phase59-host-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const user = (content: string) => ({ role: "user", content });
const answer = (content: unknown) => ({ role: "assistant", stopReason: "stop", content });

function settings(cwd: string, values: object) {
  const file = path.join(cwd, "lock.json");
  writeFileSync(file, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "on", supervisorEnabled: false, ...values } } }));
  return { pluginLockPath: file, globalRolesDir: path.join(cwd, "empty"), builtinRolesDir: path.resolve(import.meta.dir, "../../roles") };
}

function workspace(overrides: object = {}) {
  const cwd = temp(), branch: unknown[] = [user("Please continue")], notices: string[] = [];
  const ctx = { cwd, hasUI: false, isProjectTrusted: (_target: string) => true, sessionManager: { getSessionId: () => "mine", getBranch: () => branch } };
  const hub = createWorkspaceHub({ cwd, sendMessage(msg: { content: string }) { notices.push(msg.content); } }, {
    ...settings(cwd, overrides),
    runnerFactory: () => ({
      async runRoleTurn(step) {
        const observedCalls = [{ toolCallId: "read", toolName: "read", isError: false, touchedPaths: [], timestamp: new Date().toISOString() }];
        const envelope = createAndVerifyHandoff({ ...step, observedCalls, verdict: "ready", summary: "Reviewed" });
        return { observedCalls, envelope, assistantText: envelope.summary, usage: null };
      },
    }),
  });
  cleanups.push(() => hub.disposeAll());
  const ws = hub.getWorkspace(ctx);
  return { cwd, branch, notices, ctx, hub, ws };
}

function interrupted(ws: ReturnType<typeof workspace>["ws"], mode: "chain" | "graph" | "machine" | "frozen") {
  const flowId = "recover", goal = "Review";
  const mandate = ws.store.upsertMandate({ goal, flowId });
  const spec = compileLinearChain([ws.roles.get("reviewer")!], goal, mode === "frozen"
    ? { soloBlindCritiqueMode: "off", escalationBrainModel: "@slow", escalateAfterFailures: 0 } : {});
  const validation = validateFlowGraph({ spec, roles: ws.roles, isGitRepo: false });
  const updatedAt = new Date().toISOString();
  const machine = createInitialFlowState({ cwd: ws.cwd, flowId, mandateId: mandate.id, spec, validation, nowIso: updatedAt });
  machine.status = "interrupted";
  ws.store.saveFlowCheckpoint({
    flowId, mandateId: mandate.id, goal, roleChain: ["reviewer"], status: "interrupted",
    currentIndex: 0, repairRound: 0, maxRepairRounds: 2, lastHandoffId: null, updatedAt, snapshotJson: "{}",
    ...(mode === "chain" ? {} : { graphSpecJson: JSON.stringify(spec) }),
    ...(mode === "machine" || mode === "frozen" ? { machineStateJson: JSON.stringify(machine) } : {}),
  });
  return flowId;
}

describe("Phase 59 · host policy, tool availability and foreground evidence", () => {
  test("project trust accepts boolean and function hosts without transferring an origin verdict", () => {
    const originCwd = temp(), peer = temp(), trustStorePath = path.join(originCwd, "trust.json");
    const check = (targetCwd: string, isProjectTrusted: OmpHostContext["isProjectTrusted"]) =>
      evaluateWorkspaceTrust({ targetCwd, originCwd, ctx: { cwd: originCwd, isProjectTrusted }, trustStorePath }).trusted;
    expect(check(originCwd, false)).toBe(false);
    expect(check(originCwd, true)).toBe(true);
    expect(check(peer, true)).toBe(false);
    const foreignCtx = { cwd: peer, isProjectTrusted: true };
    expect(evaluateWorkspaceTrust({ targetCwd: originCwd, originCwd, ctx: foreignCtx, trustStorePath }).trusted).toBe(false);
    expect(check(peer, () => true)).toBe(false);
    expect(check(peer, (dir: string) => dir === peer)).toBe(true);
    expect(isProjectTrusted({ cwd: originCwd, isProjectTrusted: false }, originCwd)).toBe(false);
    expect(isProjectTrusted({ cwd: originCwd, isProjectTrusted: () => true }, peer)).toBe(false);
    grantProjectTrust(trustStorePath, peer);
    expect(check(peer, false)).toBe(true);
    revokeProjectTrust(trustStorePath, peer);
    expect(check(peer, () => true)).toBe(false);
  });

  test("the injected model reader resolves aliases across host layers, including thinking and cycles", () => {
    const { ws } = workspace();
    const role = { ...ws.roles.get("reviewer")!, model: "@advisor", thinking: "inherit" as const };
    const target = { provider: "lab", id: "primary" };
    const ctx = { settings: { modelRoles: { advisor: "@slow" } }, model: "fallback", models: { list: () => [target] } };
    const pi = { pi: { settings: { getModelRoles: () => ({ advisor: "wrong", slow: "@task" }) } }, settings: { modelRoles: { task: "lab/primary:high" } } };
    const reader = modelSettingsReader(pi, ctx);
    expect(resolveRoleRuntimeConfig(role, reader, ctx)).toEqual({ model: target, thinkingLevel: "high" });
    pi.settings.modelRoles.task = "@advisor";
    expect(resolveRoleRuntimeConfig(role, reader, ctx).model).toBe("fallback");
  });

  test("a rejected override does not own a stale baseline; manual narrowing survives reapply and off", async () => {
    const { ws } = workspace(), role = ws.roles.get("worker")!, baselines = new SessionBaselineManager();
    let live = ["read", "bash"], fail = true, sets = 0;
    const pi = {
      getActiveTools: () => live,
      getAllTools: () => ["read", "bash", "grep"].map(name => ({ name })),
      setActiveTools: async (tools: string[]) => { sets++; if (fail) throw Error("refused"); live = [...tools]; },
    };
    await expect(baselines.applyToolOverrides(role, pi)).rejects.toThrow("refused");
    live = ["read", "grep"];
    fail = false;
    await baselines.applyToolOverrides(null, pi);
    expect(sets).toBe(1);
    await baselines.applyToolOverrides(role, pi);
    live = live.filter(t => t !== "read");
    await baselines.applyToolOverrides(role, pi);
    expect(live).not.toContain("read");
    await baselines.applyToolOverrides(null, pi);
    expect(live).toEqual(["grep"]);
  });

  test("actual entry hooks align prompts to an empty tool subset, report stop without action and show effective runtime settings", async () => {
    const cwd = temp(), notices: Array<{ content: string; display: boolean; excludeFromContext: boolean }> = [];
    let live = ["read", "web_search"];
    const hooks = new Map<string, (event: unknown, ctx: unknown) => Promise<{ systemPrompt: string[] }>>();
    const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
    ompEnhance({
      cwd, on: (name: string, fn: NonNullable<ReturnType<typeof hooks.get>>) => hooks.set(name, fn),
      registerTool() {}, registerCommand: (name: string, cmd: { handler: NonNullable<ReturnType<typeof commands.get>> }) => commands.set(name, cmd.handler),
      getAllTools: () => ["read", "web_search"].map(name => ({ name })),
      getActiveTools: () => live, setActiveTools: (tools: string[]) => { live = tools.filter(t => t === "read"); },
      sendMessage: (msg: typeof notices[number]) => notices.push(msg),
    }, settings(cwd, { maxConcurrentFlows: 2, flowMaxCostUsd: 3, flowMaxWallClockSec: 600, inheritSafeExtensions: true, soloBlindCritiqueMode: "always" }));
    const ctx = { cwd, sessionManager: { getSessionId: () => "here", getBranch: () => [user("Check")] } };
    cleanups.push(async () => { await hooks.get("session_shutdown")!({}, ctx); });
    const prompt = async () => (await hooks.get("before_agent_start")!({}, ctx)).systemPrompt.join("\n");
    expect(await prompt()).toContain("ExternalLookup: search=[none]; full_text=[read(url)]");
    live = [];
    const block = await prompt();
    expect(block).toContain("Permissions: tools=(none)");
    expect(block).toContain("ExternalLookup: unavailable");
    expect(block).not.toContain("enhance_flow_start");
    expect(block).not.toContain("enhance_flow_control");
    await hooks.get("agent_end")!({ messages: [answer("我现在就执行检查。")] }, ctx);
    expect(notices.filter(m => m.content.includes("本轮未执行"))).toHaveLength(1);
    expect(notices.at(-1)).toMatchObject({ display: true, excludeFromContext: true });
    await commands.get("coord")!("status", ctx);
    const status = notices.at(-1)!.content;
    for (const field of ["maxConcurrentFlows=2", "flowMaxCostUsd=3", "flowMaxWallClockSec=600", "inheritSafeExtensions=true",
      "soloBlindCritiqueMode=always", "supervisorInitialDelaySec=30", "showStatusBar=true", "escalateToBrainAfterFailures=2"]) expect(status).toContain(field);
  });

  test("aborting discovery keeps the shared guard until both SDK calls settle, even on rejection", async () => {
    const env = CHILD_SESSION_REENTRY_ENV, prev = process.env[env];
    process.env[env] = "outer";
    let finish!: () => void;
    const gate = new Promise<void>(r => { finish = r; });
    const abort = new AbortController();
    let insideFinally = false;
    const pending = withChildSessionReentryGuard(async () => {
      try { await gate; throw Error("child failed"); }
      finally { insideFinally = isRecursiveExtensionReentry({}); }
    }, abort.signal);
    try {
      abort.abort();
      await withChildSessionReentryGuard(async () => {});
      expect(isRecursiveExtensionReentry({})).toBe(true);
      expect(process.env[env]).toBe("1");
      finish();
      await expect(pending).rejects.toThrow("child failed");
      expect(insideFinally).toBe(true);
      expect(process.env[env]).toBe("outer");
    } finally {
      finish();
      await pending.catch(() => {});
      if (prev === undefined) delete process.env[env]; else process.env[env] = prev;
    }
  });

  test("only current stopped, tool-free action promises warn; old tools, negatives and host continuations are distinguished", () => {
    const call = answer([{ type: "toolUse", name: "read" }]);
    const inspect = (...messages: unknown[]) => inspectForegroundTurnEnd({ messages });
    for (const text of ["我先运行测试。", "好的，我马上暂停。", "接下来我会调用工具。", "I'll check the files.", "I will run the test."]) {
      expect(inspect(call, user("next"), answer(text)).notice).toContain("本轮未执行");
      expect(inspect(call, answer(text)).notice).toBeUndefined();
      expect(inspect({ role: "toolResult" }, answer(text)).notice).toBeUndefined();
      expect(inspectForegroundTurnEnd({ messages: [answer(text)], willContinue: true }).notice).toBeUndefined();
    }
    for (const text of ["我不会运行测试", "我检查了结果。", "如果你同意，我会执行。", "I will not cancel.", "The answer is 42."]) {
      expect(inspect(answer(text)).notice).toBeUndefined();
    }
  });

  for (const [text, reply] of [["暂停当前任务", "收到。"], ["修改标题", "我马上修改标题。"]] as const) {
    test(`a pending request survives a tool-free stop and gets one visible notice · ${text}`, () => {
      const { hub, ws, branch, ctx, notices } = workspace();
      const mandate = ws.store.upsertMandate({ goal: "work", flowId: "active" });
      ws.room.beginFlow({ flowId: "active", mandateId: mandate.id, goal: mandate.goal, roleChain: ["reviewer"] });
      const sync = hub.inputSync;
      sync.onHostUserInput({ id: "hold", text }, ctx, () => ({ originWs: ws, allWorkspaces: [ws] }));
      branch.push(user(text));
      sync.observeHostTurnEvent("mine", "message_end", { message: user(text) }, ctx);
      sync.onForegroundTurnEnd("mine", ctx, { messages: [user(text), answer(reply)] });
      expect(ws.store.listOpenPendingFlowInputs("active").map(item => item.inputId)).toEqual(["hold"]);
      expect(notices.filter(n => n.includes("本轮未执行"))).toHaveLength(1);
    });
  }

  for (const [originLimit, targetLimit] of [[1, 4], [4, 1]] as const) {
    test(`start and resume use the lower cross-project limit (${originLimit}, ${targetLimit}) before consuming a reply`, async () => {
      const { hub, ws, ctx } = workspace({ maxConcurrentFlows: originLimit });
      const peer = temp();
      mkdirSync(path.join(peer, ".omp"));
      writeFileSync(path.join(peer, ".omp/plugin-overrides.json"), JSON.stringify({ settings: { "omp-enhance": { maxConcurrentFlows: targetLimit } } }));
      const target = hub.resolveTargetWorkspace(ws, peer, ctx);
      expect(target.settings.maxConcurrentFlows).toBe(targetLimit);
      const flowId = interrupted(target, "chain");
      const mandate = ws.store.upsertMandate({ goal: "busy", flowId: "active" });
      ws.room.beginFlow({ flowId: "active", mandateId: mandate.id, goal: mandate.goal, roleChain: ["reviewer"] });
      const tools = new Map<string, (params: Record<string, unknown>, ctx: unknown) => Promise<unknown>>();
      registerFlowTool(tool => { tools.set(tool.name, tool.execute); }, schemaKit(undefined), hub);
      const invoke = async (name: string, params: object) => {
        const result = await tools.get(name)!({ cwd: peer, ...params }, ctx) as { content: Array<{ text: string }> };
        return JSON.parse(result.content[0]!.text);
      };
      const blocked = { busy: true, started: false, maxConcurrentFlows: 1, runningFlowIds: ["active"] };
      expect(await invoke("enhance_flow_start", { goal: "new work", roles: ["reviewer"] })).toMatchObject(blocked);
      expect(await invoke("enhance_flow_control", { action: "resume", flowId, message: "continue" })).toMatchObject({ ...blocked, resumed: false, savedReply: false });
      await expect(target.resumeManagedFlow(ctx, false, undefined, ws, flowId)).rejects.toThrow("并发上限");
      expect(target.store.getFlowCheckpoint(flowId)?.status).toBe("interrupted");
      expect(target.store.listFlowSteers(flowId)).toEqual([]);
      expect(target.store.getProjectFlowLease(flowId)).toBeNull();
      ws.room.failFlow(Error("release slot"));
      expect(await target.resumeManagedFlow(ctx, false, undefined, ws, flowId)).toMatchObject({ status: "completed" });
    });
  }

  for (const mode of ["chain", "graph", "machine", "frozen"] as const) {
    test(`resume fills missing policy values in both stored specs while preserving explicit zero and off · ${mode}`, async () => {
      const { ws, ctx } = workspace({ soloBlindCritiqueMode: "always", brainModel: "@advisor", escalateToBrainAfterFailures: 4 });
      const flowId = interrupted(ws, mode);
      expect(await ws.resumeManagedFlow(ctx, false, undefined, ws, flowId)).toMatchObject({ status: "completed" });
      const cp = ws.store.getFlowCheckpoint(flowId)!;
      const graph = JSON.parse(cp.graphSpecJson!) as FlowGraphSpec;
      const machine = JSON.parse(cp.machineStateJson!) as { spec: FlowGraphSpec };
      const expected = mode === "frozen"
        ? { soloBlindCritiqueMode: "off", escalationBrainModel: "@slow", escalateAfterFailures: 0 }
        : { soloBlindCritiqueMode: "always", escalationBrainModel: "@advisor", escalateAfterFailures: 4 };
      expect(graph.policies).toMatchObject(expected);
      expect(machine.spec.policies).toMatchObject(expected);
    });
  }
});
