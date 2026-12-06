import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_FLOW_POLICIES, type FlowGraphSpec } from "../../src/core/graph-types.ts";
import type { HandoffEnvelope } from "../../src/core/types.ts";
import { classifyBudgetPauseReply } from "../../src/flow/budget-pause.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createInitialFlowState, transitionFlow } from "../../src/flow/machine.ts";
import { prepareHeldFlowResume } from "../../src/flow/settle-handoff.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { registerEnhanceTools } from "../../src/omp/tools.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const now = "2026-12-05T00:00:00Z";
const builtinRolesDir = path.resolve(import.meta.dir, "../../roles");
const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
function temp() {
  const cwd = mkdtempSync(path.join(tmpdir(), "close-budget-"));
  cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

type Tool = {
  name: string;
  execute(id: string, params: Record<string, unknown>, signal: undefined, update: undefined, ctx: unknown):
    Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
};

function fixture(options: { paused?: boolean; unlinked?: boolean; raw?: string; text?: string; pendingText?: string } = {}) {
  const cwd = temp(), flowId = "budget", sessionId = "owner", inputId = "pending";
  const tools = new Map<string, Tool>();
  const pi = { cwd, getAllTools: () => [], getActiveTools: () => [], registerTool(tool: Tool) { tools.set(tool.name, tool); } };
  const hub = createWorkspaceHub(pi, { builtinRolesDir, globalRolesDir: path.join(cwd, "none") });
  cleanup.push(() => hub.disposeAll());
  registerEnhanceTools(pi, hub);
  const text = options.text ?? "别改，也别再花钱";
  const branch = [{ role: "user", content: text, timestamp: Date.parse(now) + 1 }];
  const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => sessionId, getBranch: () => branch } };
  const ws = hub.getWorkspace(ctx), store = ws.store;
  const mandate = store.upsertMandate({ goal: "Prepare answer", sessionId, ...(!options.unlinked ? { flowId } : {}) });
  const spec = compileLinearChain([ws.roles.get("worker")!], mandate.goal, { workspaceStrategy: "inherit_only" });
  const validation = validateFlowGraph({ spec, roles: ws.roles, isGitRepo: false });
  const initial = createInitialFlowState({ cwd, flowId, mandateId: mandate.id, spec, validation, nowIso: now });
  const running = transitionFlow(initial, { type: "FLOW_START" }, now).state;
  const paused = transitionFlow(running, { type: "FLOW_BUDGET_PAUSE", kind: "flow_cost", reason: "Confirm budget" }, now).state;
  const state = options.paused === false ? { ...running, status: "interrupted" as const } : paused;
  store.saveFlowCheckpoint({
    cwd, flowId, mandateId: mandate.id, originSessionId: sessionId, goal: mandate.goal, roleChain: ["worker"], status: state.status,
    currentIndex: 0, repairRound: 0, maxRepairRounds: 2, lastHandoffId: null, updatedAt: now, snapshotJson: "{}",
    graphSpecJson: JSON.stringify(spec), machineStateJson: options.raw ?? JSON.stringify(state),
  });
  store.recordPendingFlowInput({ flowId, sessionId, inputId, text: options.pendingText ?? text, classification: "pending" });
  const before = store.getFlowCheckpoint(flowId);
  const call = async (name: string, params: Record<string, unknown>, extra: object = {}) => {
    const result = await tools.get(name)!.execute(name, params, undefined, undefined, { ...ctx, ...extra });
    return JSON.parse(result.content[0]!.text);
  };
  const steer = (args: Record<string, unknown>, extra?: object) =>
    call("enhance_flow_steer", { flowId, requestId: inputId, message: "继续", ...args }, extra);
  const unchanged = () => {
    expect(store.listFlowSteers(flowId)).toEqual([]);
    expect(store.listOpenPendingFlowInputs(flowId).map(p => p.inputId)).toEqual([inputId]);
    expect(store.getMandate(mandate.id)).toEqual(mandate);
    expect(store.getFlowCheckpoint(flowId)).toEqual(before);
  };
  return { store, flowId, mandate, call, steer, unchanged };
}

describe("Paused Flow authority at every steer and Mandate write", () => {
  test("omitted mode, explicit revise and both supplement paths cannot enqueue or acknowledge on a budget refusal", async () => {
    const f = fixture();
    for (const params of [
      {}, { steerMode: "revise" }, { steerMode: "supplement" },
      { steerMode: "supplement", constraints: ["Spend more"] },
      { steerMode: "supplement", message: "另外一并交付 detail.csv" },
    ]) {
      expect(await f.steer(params)).toMatchObject({ ok: false, blockedByAuthorityGuard: true, held: true });
      f.unchanged();
    }
  });

  test("non-human origin cannot enqueue a plain steer or supplement even outside a budget pause", async () => {
    const f = fixture({ paused: false, text: "修改标题" });
    for (const turnOrigin of ["advisor", "extension", "unknown"]) {
      for (const args of [{}, { steerMode: "supplement" }]) {
        expect(await f.steer(args, { turnOrigin })).toMatchObject({ ok: false, blockedByAuthorityGuard: true, turnOrigin });
        f.unchanged();
      }
    }
  });

  test("an authorized user supplement still reaches its intended Flow and resolves its pending input", async () => {
    const message = "报告中附上相对路径";
    const f = fixture({ paused: false, text: message });
    expect(await f.steer({ message, steerMode: "supplement" })).toMatchObject({ ok: true, steerMode: "supplement" });
    expect(f.store.listFlowSteers(f.flowId).map(s => s.text)).toEqual([message]);
    expect(f.store.listOpenPendingFlowInputs(f.flowId)).toEqual([]);
  });

  test("a positive budget revision cannot be substituted with a different queued command", async () => {
    const message = "修改标题";
    const f = fixture({ text: message });
    expect(await f.steer({ message: "同意继续" })).toMatchObject({ blockedByAuthorityGuard: true });
    f.unchanged();
    expect(await f.steer({ message, steerMode: "revise", goal: "Update title" })).toMatchObject({ ok: true });
    expect(f.store.getMandate(f.mandate.id)?.rev).toBe(2);
  });

  test("a matching revision cannot consume an unrelated pending refusal by requestId", async () => {
    const message = "修改标题";
    const f = fixture({ text: message, pendingText: "不要再花钱" });
    for (const params of [{}, { steerMode: "supplement" }, { steerMode: "revise", goal: "Update title" }]) {
      expect(await f.steer({ message, ...params })).toMatchObject({ blockedByAuthorityGuard: true, held: true });
      f.unchanged();
    }
  });

  test("legacy reverse binding protects both explicit mandateId and implicit field-only set", async () => {
    const f = fixture({ unlinked: true });
    expect(f.mandate.flowId).toBeFalsy();
    for (const args of [{ mandateId: f.mandate.id, goal: "Rewrite" }, { acceptance: ["Change scope"] }]) {
      expect(await f.call("enhance_mandate", { action: "set", ...args })).toMatchObject({ blockedByAuthorityGuard: true, held: true });
      f.unchanged();
    }
    const separate = await f.call("enhance_mandate", { action: "set", goal: "New private draft" });
    expect(separate.mandate.id).not.toBe(f.mandate.id);
  });

  test.each(["{bad", "{}", "null"])("unreadable machine %s refuses writes even for positive user text", async (raw) => {
    const f = fixture({ raw, text: "修改标题" });
    for (const [name, args] of [
      ["enhance_flow_control", { action: "resume", message: "修改标题" }],
      ["enhance_flow_control", { action: "cancel" }],
      ["enhance_flow_steer", { message: "修改标题" }],
      ["enhance_mandate", { action: "set", goal: "Rewrite" }],
    ] as const) {
      const denied = await f.call(name, { flowId: f.flowId, ...args });
      expect(denied.error).toContain("checkpoint is unreadable");
      f.unchanged();
    }
  });
});

const refusals = [
  "change nothing", "modify none", "change zero files", "change 0 files", "change ０ files",
  "revise for $0", "rewrite for €5", "revise with 10 tokens", "修改免谈", "修改作罢", "修改算了", "修改无须继续",
  "改成0元方案", "改成五元方案", "修改啥", "修改零项",
];
for (const text of refusals) {
  test(`budget decision stays unclear for ${JSON.stringify(text)}`, () => {
    expect(classifyBudgetPauseReply(text)).toBe("unclear");
  });
}

test("unqualified positive revision and explicit cancel remain available", () => {
  expect(classifyBudgetPauseReply("改成蓝色方案")).toBe("revise");
  expect(classifyBudgetPauseReply("change 10 files")).toBe("revise");
  expect(classifyBudgetPauseReply("算了取消")).toBe("cancel");
});

function preparing() {
  const cwd = temp(), roles = discoverRoles({ cwd, builtinRolesDir, globalRolesDir: path.join(cwd, "none") });
  const spec: FlowGraphSpec = {
    version: 1, goal: "Parallel delivery",
    policies: { ...DEFAULT_FLOW_POLICIES, maxConcurrency: 3 },
    nodes: [
      { id: "review", kind: "role", role: "reviewer", workspace: "inherit", dependsOn: [] },
      { id: "a", kind: "role", role: "worker", workspace: "worktree", worktreeGroup: "pair", writableScope: ["a/**"], dependsOn: [] },
      { id: "b", kind: "role", role: "worker", workspace: "worktree", worktreeGroup: "pair", writableScope: ["b/**"], dependsOn: [] },
      { id: "merge", kind: "merge", dependsOn: ["review", "a", "b"], merge: { sourceNodeIds: ["a", "b"] } },
    ],
  };
  const validation = validateFlowGraph({ spec, roles, isGitRepo: true });
  expect(validation.issues).toEqual([]);
  const initial = createInitialFlowState({ flowId: "f", mandateId: "m", cwd, spec, validation, nowIso: now });
  const started = transitionFlow(initial, { type: "FLOW_START" }, now);
  expect(started.commands.filter(c => c.type === "PREPARE_WORKTREE")).toHaveLength(1);
  expect(started.state.preparingWorktreeGroups).toEqual({ pair: ["a", "b"] });
  return started.state;
}

for (const kind of ["FLOW_BUDGET_PAUSE", "FLOW_HOLD_PENDING_INPUT"] as const) {
  test(kind + " releases aborted group preparation and resume dispatches both waiters exactly once", () => {
    const state = preparing();
    const handoff: HandoffEnvelope = {
      id: "draft", mandateId: "m", mandateRev: 1, parentHandoffId: null, fromRole: "reviewer", toTarget: "user",
      verdict: "ready", summary: "Reviewed", artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null,
      observedUsage: null, createdAt: now,
    };
    const held = transitionFlow(state, kind === "FLOW_BUDGET_PAUSE"
      ? { type: kind, kind: "flow_cost", reason: "Budget" }
      : { type: kind, nodeId: "review", stageId: state.nodes.review!.activeStageId!, reason: "Pending input", handoff }, now);
    expect(held.state.preparingWorktreeGroups).toBeUndefined();
    expect(held.commands.filter(c => c.type === "ABORT_NODE").map(c => c.nodeId)).toEqual(expect.arrayContaining(["a", "b"]));
    const legacy = { ...structuredClone(held.state), preparingWorktreeGroups: { pair: ["a", "b"] } };
    if (kind === "FLOW_HOLD_PENDING_INPUT") {
      const { store, mandate } = fixture();
      const inline = structuredClone(legacy);
      expect(prepareHeldFlowResume({
        state: inline, store, flowId: inline.flowId, liveMandate: mandate, defaultExecCwd: inline.cwd, nowIso: now,
      })).toEqual({ resumeHeldNodeId: "review" });
      expect(inline.preparingWorktreeGroups).toBeUndefined();
    }
    const resumed = transitionFlow(legacy, { type: "FLOW_RESUME", replyText: "继续" }, now);
    expect(resumed.commands.filter(c => c.type === "PREPARE_WORKTREE")).toHaveLength(1);
    const ready = transitionFlow(resumed.state, { type: "NODE_WORKTREE_READY", nodeId: "a", worktreeGroup: "pair", worktreePath: "/tmp/pair" }, now);
    expect(ready.commands.filter(c => c.type === "DISPATCH_ROLE_NODE").map(c => c.nodeId)).toEqual(["a", "b"]);
  });
}
