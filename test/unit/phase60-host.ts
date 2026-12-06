import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FlowGraphSpec, FlowStageTrace, HandoffEnvelope } from "../../src/core/types.ts";
import { appendDecisionTrailRow } from "../../src/flow/decision-trail.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { buildFlowGraphSnapshot, createInitialFlowState } from "../../src/flow/machine.ts";
import { snapshotFromCheckpoint, type FlowRoomSnapshot } from "../../src/flow/state.ts";
import { flowDrawerReader } from "../../src/omp/flow-actions.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { buildTechnicalDetailsLines } from "../../src/ui/flow-cards.ts";
import type { FlowTaskEntry } from "../../src/ui/flow-graph-view.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const now = () => new Date().toISOString();
const flowId = "drawer-flow";

function fixture(status: "waiting_input" | "blocked" | "interrupted" | "failed" | "completed", extra: Partial<FlowRoomSnapshot> = {}) {
  const cwd = mkdtempSync(path.join(tmpdir(), "phase60-"));
  const pluginLockPath = path.join(cwd, "plugins.json");
  writeFileSync(pluginLockPath, JSON.stringify({ settings: { "omp-enhance": { flowRoutingMode: "ask", supervisorEnabled: false } } }));
  const turns: string[] = [];
  const ctx = {
    cwd, hasUI: true, isProjectTrusted: () => true, ui: {},
    sessionManager: { getSessionId: () => "my-window", getBranch: () => [{ role: "user", content: "进展如何？" }] },
  };
  const hub = createWorkspaceHub({ cwd, sendMessage() {} }, {
    pluginLockPath, globalRolesDir: path.join(cwd, "roles"), builtinRolesDir: path.resolve(import.meta.dir, "../../roles"),
    runnerFactory: () => ({
      async runRoleTurn(step) {
        turns.push(step.role.id);
        const envelope: HandoffEnvelope = {
          id: "receipt-" + step.stageId, stageId: step.stageId, nodeId: step.nodeId, mandateId: step.mandate.id, mandateRev: step.mandate.rev,
          parentHandoffId: null, fromRole: step.role.id, toTarget: step.toTarget, verdict: "ready", summary: "checked",
          artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: now(),
        };
        step.store.saveHandoff(envelope);
        return { envelope, observedCalls: [], assistantText: "checked", usage: null };
      },
    }),
  });
  cleanups.push(async () => { await hub.disposeAll(); rmSync(cwd, { recursive: true, force: true }); });
  const ws = hub.getWorkspace(ctx), { store } = ws;
  const goal = "核对项目", mandate = store.upsertMandate({ goal, flowId });
  const spec: FlowGraphSpec = compileLinearChain([ws.roles.get("reviewer")!], goal, { maxRepairRounds: 1 });
  if (status === "waiting_input") spec.nodes = [{
    id: "approval", kind: "human", title: "发布审批", dependsOn: [],
    human: { prompt: "是否继续？", options: ["继续", "稍后"], optionActions: { "继续": "proceed", "稍后": "hold" }, allowFreeText: false },
  }];
  const validation = validateFlowGraph({ spec, roles: ws.roles, isGitRepo: false });
  expect(validation.ok).toBe(true);
  const state = createInitialFlowState({ cwd, flowId, mandateId: mandate.id, spec, validation, nowIso: now() });
  state.status = status;
  const rt = state.nodes[state.nodeOrder[0]!]!;
  rt.status = status === "completed" ? "succeeded" : status === "interrupted" ? "ready" : status;
  if (status === "waiting_input") rt.questionsForUser = ["是否继续？"];
  const save = (changes: Partial<FlowRoomSnapshot> = {}) => store.saveFlowCheckpoint({
    flowId, mandateId: mandate.id, goal, roleChain: state.nodeOrder, status, currentIndex: 0, repairRound: 0, maxRepairRounds: 1,
    lastHandoffId: null, originSessionId: ctx.sessionManager.getSessionId(), updatedAt: now(), graphSpecJson: JSON.stringify(spec), machineStateJson: JSON.stringify(state),
    snapshotJson: JSON.stringify({ ...(status === "waiting_input" ? { endedAt: new Date(Date.now() - 1_000).toISOString() } : {}),
      graphSnapshot: buildFlowGraphSnapshot(state), ...extra, ...changes }),
  });
  save();
  const item = (): FlowTaskEntry => ({
    key: flowId, kind: "task", cwd, projectLabel: "项目", isCurrentProject: true, pendingItems: [],
    snap: snapshotFromCheckpoint(store.getFlowCheckpoint(flowId)!, cwd),
  });
  const open = () => flowDrawerReader(hub, ws, ctx)(item());
  return { cwd, ctx, hub, ws, store, mandate, state, item, open, save, turns };
}

async function settled(f: ReturnType<typeof fixture>, id = flowId) {
  for (let i = 0; i < 300; i++) {
    const cp = f.store.getFlowCheckpoint(id);
    if (cp && cp.status !== "running" && !f.ws.room.hasActiveLeaseOwnership()) return cp;
    await Bun.sleep(10);
  }
  throw new Error("Flow did not settle");
}

async function mainReply(f: ReturnType<typeof fixture>, message: string, nodeId = "approval", timestamp: number | null = Date.now()) {
  const { resumeFlow } = await import("../../src/omp/flow-resume.ts");
  const ctx = { ...f.ctx, sessionManager: { ...f.ctx.sessionManager,
    getBranch: () => [{ type: "message", id: "user-" + message, message: { role: "user", content: message, timestamp } }],
  } };
  return resumeFlow({
    hub: f.hub, originWs: f.ws, ctx, activeRole: null, source: { kind: "tool" },
    params: { flowId, message, nodeId }, toolResult: value => value,
  });
}

test("a main-session human decision validates the selected option and preserves a hold until a fresh reply", async () => {
  const f = fixture("waiting_input");
  // A legacy checkpoint with no waiting cursor cannot order an undated user turn.
  expect(await mainReply(f, "继续", "approval", null)).toMatchObject({ awaitingUserReply: true, resumed: false });
  expect(await mainReply(f, "无效")).toMatchObject({ invalidReply: true, resumed: false });
  expect(await mainReply(f, "稍后")).toMatchObject({ held: true, resumed: false });
  expect(f.store.getFlowCheckpoint(flowId)?.status).toBe("waiting_input");
  expect(await mainReply(f, "继续")).toMatchObject({ resumed: true });
  expect((await settled(f)).status).toBe("completed");
  expect(f.store.listFlowSteers(flowId).some(s => s.text === "无效")).toBe(false);
});

for (const status of ["interrupted", "failed", "blocked"] as const) {
  test(`confirmed ${status} retries the interrupted node through the managed runner`, async () => {
    const f = fixture(status, { reason: "依赖未就绪" });
    const menu = await f.open();
    expect(menu.lines).toContain("依赖未就绪");
    expect(menu.actions.some(a => a.id === "diff")).toBe(true);
    expect(f.turns).toHaveLength(0);
    await menu.actions.find(a => a.id === "resume")!.run();
    expect((await settled(f)).status).toBe("completed");
    expect(f.turns).toEqual(["reviewer"]);
  });
}

test("a mapped blocked badge cannot reset exhausted repair budgets", async () => {
  const f = fixture("blocked");
  f.state.status = "rejected_max_rounds"; f.save();
  expect((await f.open()).actions.some(a => a.id === "resume")).toBe(false);
});

for (const routing of ["ask", "manual"]) test("confirmed drawer verification runs under " + routing, async () => {
  const f = fixture("completed", { inheritedVerificationChecks: [
    { id: "smoke", label: "未运行冒烟测试", status: "pending" }, { id: "risk", label: "未核对边界", status: "pending" },
  ] });
  writeFileSync(path.join(f.cwd, "plugins.json"), JSON.stringify({ settings: { "omp-enhance": { flowRoutingMode: routing, supervisorEnabled: false } } }));
  f.ws.refresh({ cwd: f.cwd });
  const menu = await f.open();
  expect(menu.lines.join(" ")).toContain("冒烟测试");
  expect(menu.lines.join(" ")).toContain("未核对边界");
  expect(f.turns).toHaveLength(0);
  await menu.actions.find(a => a.id === "verify")!.run();
  const child = f.store.listFlowCheckpoints(10).find(c => c.flowId !== flowId)!;
  const cp = await settled(f, child.flowId);
  expect(snapshotFromCheckpoint(cp).verifiedSourceFlowId).toBe(flowId);
  expect(f.turns).toEqual(["verifier"]);
  expect(f.store.getFlowCheckpoint(flowId)?.status).toBe("completed");
});

function trace(): FlowStageTrace {
  return { stageId: "stage-A", nodeId: "n", roleId: "reviewer", roleName: "核验", round: 0, status: "running", modelLabel: "test",
    startedAt: now(), endedAt: null, activeTool: "读取工具", calls: [], assistantText: "正在核查", envelope: null, notes: [] };
}

test("monitor audit follows the selected store and flags forged stage and tool references", () => {
  const f = fixture("completed", { stages: [trace()] });
  const audit = f.hub.getMonitorTargets(f.ws)[0]!.audit!;
  const proof = { command: "check", exitCode: 0, outputSnippet: "ok", testedTreeFingerprint: "fp", stageId: "stage-A", toolCallId: "fake-tool" };
  for (const stageId of ["ghost", "stage-A"]) {
    const id = "receipt-" + stageId;
    f.store.saveHandoff({ id, stageId, mandateId: f.mandate.id, mandateRev: 1, parentHandoffId: null, fromRole: "reviewer", toTarget: "user",
      verdict: "ready", summary: "claimed", artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null,
      createdAt: now(), verificationEvidence: [proof] });
    appendDecisionTrailRow(f.cwd, flowId, { phase: "node_done", decision: "node:n", why: "claimed", evidence: "handoff:" + id, result: "succeeded" });
  }
  const lines = buildTechnicalDetailsLines(f.item(), 100, undefined, audit).join("\n");
  expect(lines).toContain("stage_id=ghost");
  expect(lines).toContain("fake-tool");
});

test("log actions read on demand, follow appends and stage activity, bound, redact and reject redirected files", async () => {
  const f = fixture("interrupted", { stages: [trace()] });
  const dir = path.join(f.cwd, ".omp-enhance/jobs"), log = path.join(dir, "job.log");
  mkdirSync(dir, { recursive: true });
  for (const id of ["job", "foreign"]) f.store.saveJob({
    jobId: id, mandateId: id === "job" ? f.mandate.id : null, hypothesisId: null, command: "work", cwd: f.cwd, pid: 0, pgid: 0,
    logPath: log, exitFilePath: log + ".exit", status: "running", exitCode: null, startedAt: now(), endedAt: null,
  });
  const menu = await f.open();
  expect(menu.actions.filter(a => a.kind === "log")).toHaveLength(2);
  const stage = menu.actions.find(a => a.id.startsWith("stage:"))!;
  expect(await stage.run()).toContain("正在核查");
  f.save({ stages: [{ ...trace(), assistantText: "已读取新记录" }] });
  expect(await stage.run()).toContain("已读取新记录");
  const action = menu.actions.find(a => a.id === "job:job")!;
  writeFileSync(log, "old\n".repeat(5000) + "token=secretvalue\n末尾");
  const first = await action.run();
  expect(first.split("\n").length).toBeLessThanOrEqual(40);
  expect(first).not.toContain("secretvalue");
  expect(first).toContain("末尾");
  writeFileSync(log, "下一条");
  expect(await action.run()).toBe("下一条");
  unlinkSync(log); symlinkSync(path.join(f.cwd, "plugins.json"), log);
  await expect(action.run()).rejects.toThrow("符号链接");
});

test("drawer reclaims a dead SQLite owner on the first confirmed resume without accepting another writer's increment", async () => {
  const f = fixture("interrupted");
  const cp = f.store.getFlowCheckpoint(flowId)!;
  f.state.status = "running";
  f.store.saveFlowCheckpoint({ ...cp, status: "running", ownerPid: null, machineStateJson: JSON.stringify(f.state) });
  const displayed = f.hub.getMonitorTargets(f.ws)[0]!.listSnapshots!().find(s => s.flowId === flowId)!;
  expect(displayed.status).toBe("interrupted");
  const menu = await flowDrawerReader(f.hub, f.ws, { cwd: f.cwd, hasUI: true, ui: {} })({ ...f.item(), snap: displayed });
  expect(f.store.getFlowCheckpoint(flowId)?.status).toBe("running");
  expect(await menu.actions.find(a => a.id === "resume")!.run()).toContain("续跑");
  expect((await settled(f)).status).toBe("completed");
  expect(f.turns).toEqual(["reviewer"]);
});

for (const leaseMode of ["write_main", "read"] as const) {
  test(`drawer rejects a newer SQLite version immediately before ${leaseMode} acquisition without leaving a reply`, async () => {
    const f = fixture("interrupted");
    f.store.saveFlowCheckpoint({ ...f.store.getFlowCheckpoint(flowId)!, leaseMode });
    const reply = (await f.open()).actions.find(a => a.id === "resume")!;
    const { EnhanceStore } = await import("../../src/core/store.ts");
    const peer = new EnhanceStore(f.store.dbPath);
    const resume = f.ws.resumeManagedFlow;
    f.ws.resumeManagedFlow = async (...args) => {
      peer.saveFlowCheckpoint({ ...peer.getFlowCheckpoint(flowId)!, goal: "changed after confirmation" });
      return resume(...args);
    };
    try {
      await expect(reply.run()).rejects.toThrow(/变化|更新/);
      expect(peer.getFlowCheckpoint(flowId)?.status).toBe("interrupted");
      expect(peer.getFlowCheckpoint(flowId)?.goal).toBe("changed after confirmation");
      expect(peer.getProjectFlowLease(flowId)).toBeNull();
      expect(peer.listFlowSteers(flowId)).toHaveLength(0);
      expect(f.turns).toHaveLength(0);
    } finally { peer.close(); }
  });
}

test("registered /flow displays the actual waiting question and leaves every reply to the main conversation", async () => {
  const { registerEnhanceCommands } = await import("../../src/omp/commands.ts");
  const f = fixture("waiting_input");
  type Panel = { render(w: number): string[]; handleInput(s: string): void; dispose(): void };
  let panel!: Panel, command!: { handler: (args: string, ctx: unknown) => Promise<void> };
  registerEnhanceCommands({
    cwd: f.cwd, registerCommand(name: string, spec: typeof command) { if (name === "flow") command = spec; },
  }, f.hub, { globalRolesDir: f.ws.globalRolesDir });
  const before = f.store.getFlowCheckpoint(flowId)!;
  await command.handler("", {
    cwd: f.cwd, hasUI: true, isProjectTrusted: () => true, sessionManager: { getSessionId: () => "my-window" },
    ui: { custom(factory: (...args: unknown[]) => Panel) { panel = factory({ requestRender() {} }, {}, undefined, () => {}); } },
  });
  try {
    panel.render(44);
    panel.handleInput("\r"); panel.handleInput("a"); await Bun.sleep(1);
    expect(panel.render(44).join("\n")).toContain("发布审批");
    const frame = panel.render(90).join("\n");
    expect(frame).toContain("是否继续？");
    expect(frame).toContain("主会话");
    expect(frame).not.toContain("输入回复");
    panel.handleInput("\r"); panel.handleInput("y"); await Bun.sleep(0);
    expect(f.store.getFlowCheckpoint(flowId)?.status).toBe("waiting_input");
    expect(f.store.getFlowCheckpoint(flowId)?.stateVersion).toBe(before.stateVersion);
    expect(f.store.listFlowSteers(flowId)).toHaveLength(0);
  } finally { panel.dispose(); }
});

test("budget questions remain read-only in the hub and an unclear main-session answer leaves the flow paused", async () => {
  const f = fixture("waiting_input");
  f.state.pendingBudgetPause = { kind: "flow_cost", nodeId: "approval" };
  f.save();
  expect((await f.open()).actions.filter(a => a.kind === "write")).toEqual([]);
  expect(await mainReply(f, "再说")).toMatchObject({ resumed: false, awaitingUserReply: true });
  expect(f.store.getFlowCheckpoint(flowId)?.status).toBe("waiting_input");
  expect(f.store.listFlowSteers(flowId)).toHaveLength(0);
});

test("a confirmed dead-owner reclaim cannot adopt a competing version or change that row", () => {
  const f = fixture("interrupted");
  const before = f.store.getFlowCheckpoint(flowId)!;
  const newer = f.store.saveFlowCheckpoint({ ...before, status: "running", ownerPid: null })!;
  expect(() => f.store.reclaimDeadCheckpoint(flowId, before.stateVersion)).toThrow("更新");
  expect(f.store.getFlowCheckpoint(flowId)?.stateVersion).toBe(newer.stateVersion);
  expect(f.store.getFlowCheckpoint(flowId)?.status).toBe("running");
});

for (const answer of ["稍后", "继续"]) {
  test(`SQLite failure rolls back the main-session reply, board and lease together · ${answer}`, async () => {
    const f = fixture("waiting_input");
    const version = f.store.getFlowCheckpoint(flowId)!.stateVersion;
    const { Database } = await import("bun:sqlite");
    const db = new Database(f.store.dbPath);
    try {
      db.exec("CREATE TRIGGER refuse_version BEFORE UPDATE OF state_version ON flow_runs BEGIN SELECT RAISE(ABORT, 'forced checkpoint failure'); END");
      await expect(mainReply(f, answer)).rejects.toThrow("forced checkpoint failure");
      expect(f.store.getFlowCheckpoint(flowId)?.stateVersion).toBe(version);
      expect(f.store.listFlowBoardEvents(flowId)).toHaveLength(0);
      expect(f.store.listFlowSteers(flowId)).toHaveLength(0);
      expect(f.store.getProjectFlowLease(flowId)).toBeNull();
    } finally { db.close(); }
  });
}

test("a live job in a monorepo checkout exposes only this Flow's matching project tail", async () => {
  const { execFileSync } = await import("node:child_process");
  const { cancelJobAsync, startBackgroundJob } = await import("../../src/jobs/runner.ts");
  const { logActions } = await import("../../src/omp/flow-log-tail.ts");
  const f = fixture("interrupted"), root = f.cwd;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q"); git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "base");
  const project = path.join(root, "pkg"), checkout = path.join(root, ".omp-enhance/worktrees", flowId, "node");
  mkdirSync(project);
  git("worktree", "add", "--detach", checkout, "HEAD");
  const cwd = path.join(checkout, "pkg");
  mkdirSync(cwd);
  const job = startBackgroundJob({ store: f.store, cwd, mandateId: f.mandate.id, command: "echo live-output; sleep 30" });
  try {
    const ws = { ...f.ws, cwd: project }, snap = f.item().snap!;
    const read = logActions(ws, () => snap)[0]!;
    let output = "";
    for (let i = 0; i < 100 && !output.includes("live-output"); i++) {
      await Bun.sleep(20);
      output = await read.run();
    }
    expect(output).toContain("live-output");
    const other = logActions(ws, () => ({ ...snap, flowId: "different-flow" }))[0]!;
    await expect(other.run()).rejects.toThrow("工作树");
  } finally { await cancelJobAsync(f.store, job.jobId); }
}, 10_000);

for (const status of ["waiting_input", "failed", "blocked"] as const) test("Ctrl+X defaults to abandon and binds confirmation to the persisted version even within one millisecond · " + status, async () => {
  const { registerEnhanceCommands } = await import("../../src/omp/commands.ts");
  const { EnhanceStore } = await import("../../src/core/store.ts");
  const f = fixture(status);
  type Panel = { render(w: number): string[]; handleInput(s: string): void; dispose(): void };
  let panel!: Panel, command!: { handler: (args: string, ctx: unknown) => Promise<void> };
  registerEnhanceCommands({
    cwd: f.cwd, registerCommand(name: string, spec: typeof command) { if (name === "flow") command = spec; },
  }, f.hub, { globalRolesDir: f.ws.globalRolesDir });
  await command.handler("", {
    cwd: f.cwd, hasUI: true, isProjectTrusted: () => true, sessionManager: { getSessionId: () => "my-window" },
    ui: { custom(factory: (...args: unknown[]) => Panel) { panel = factory({ requestRender() {} }, {}, undefined, () => {}); } },
  });
  const other = new EnhanceStore(path.join(f.cwd, ".omp-enhance/state.sqlite"));
  try {
    const ask = () => {
      panel.render(100);
      panel.handleInput("\x18");
      expect(panel.render(100).join("\n")).toContain("确认安全中止");
      expect(panel.render(100).join("\n")).toContain("未交付修改可能丢失");
    };
    panel.render(100);
    panel.handleInput("\r");
    ask();
    panel.handleInput("\r");
    const before = other.getFlowCheckpoint(flowId)!;
    expect(before.status).toBe(status);
    ask();
    other.saveFlowCheckpoint({ ...before, goal: "new question", updatedAt: before.updatedAt });
    expect(other.getFlowCheckpoint(flowId)!.stateVersion!).toBeGreaterThan(before.stateVersion!);
    panel.handleInput("y");
    expect(other.getFlowCheckpoint(flowId)!.status).toBe(status);
    ask();
    panel.handleInput("y");
    expect(other.getFlowCheckpoint(flowId)!.status).toBe("cancelled");
  } finally { other.close(); panel.dispose(); }
});

test("active cancellation rechecks ownership before aborting the local runner", async () => {
  const f = fixture("completed");
  const { room } = f.ws;
  const id = room.beginFlow({ mandateId: f.mandate.id, goal: "active", roleChain: ["reviewer"] });
  const cp = f.store.getFlowCheckpoint(id)!;
  const cancel = f.hub.getMonitorTargets(f.ws)[0]!.cancelActive!;
  await expect(cancel({}, id, new AbortController().signal)).rejects.toThrow("运行实例");
  expect(room.getAbortSignal()?.aborted).toBe(false);
  f.store.releaseProjectFlowLease(id, cp.leaseToken!);
  await expect(cancel({}, id, room.getAbortSignal()!)).rejects.toThrow("执行权");
  expect(room.getAbortSignal()?.aborted).toBe(false);
});

test("stage and job tails scrub nested fields, split Authorization and incomplete credentials before display", async () => {
  const f = fixture("interrupted", { stages: [trace()] });
  const log = path.join(f.cwd, ".omp-enhance/jobs/job.log");
  mkdirSync(path.dirname(log), { recursive: true });
  f.store.saveJob({
    jobId: "job", mandateId: f.mandate.id, hypothesisId: null, command: "work", cwd: f.cwd, pid: 0, pgid: 0,
    logPath: log, exitFilePath: log + ".exit", status: "running", exitCode: null, startedAt: now(), endedAt: null,
  });
  const actions = (await f.open()).actions.filter(a => a.kind === "log");
  expect(actions.length).toBe(2);
  for (const content of [
    'token=LEAK\n{"nested":[{"api_key":"LEAK","token":{"v":"LEAK"},"msg":"诊断"}]}\nAuthorization: Basic\nLEAK\n',
    JSON.stringify({ message: JSON.stringify({ apiKey: "LEAK", detail: "诊断" }) }),
    'prefix {"to\\u006ben":"LEAK\\\" LEAK","detail":"诊断"}',
    '诊断\n{\n"password":\n"LEAK\\\" LEAK",\n"authorization":"Bearer LEAK"\n}\n',
    '诊断\n{"token":"unterminated LEAK\nLEAK',
    'Authorization: Bearer ' + 'LEAK'.repeat(5000) + '\nold\n诊断',
    'LEAK'.repeat(5000) + '\nAuthorization:\nLEAK\n诊断',
    '{"token":"' + 'LEAK'.repeat(5000) + '\nprogress: entry\n[phase]\nLEAK\nLEAK"}\n诊断',
  ]) {
    f.save({ stages: [{ ...trace(), assistantText: content }] });
    writeFileSync(log, content);
    for (const action of actions) {
      const preview = await action.run();
      expect(preview).not.toContain("LEAK");
      expect(preview).toContain("诊断");
    }
  }
});

async function registeredPanel(f: ReturnType<typeof fixture>) {
  const { registerEnhanceCommands } = await import("../../src/omp/commands.ts");
  type Panel = { render(w: number): string[]; handleInput(s: string): void; dispose(): void };
  let panel!: Panel, command!: { handler: (args: string, ctx: unknown) => Promise<void> };
  registerEnhanceCommands({
    cwd: f.cwd, registerCommand(name: string, spec: typeof command) { if (name === "flow") command = spec; },
  }, f.hub, { globalRolesDir: f.ws.globalRolesDir });
  await command.handler("", { cwd: f.cwd, hasUI: true, ui: {
    custom(factory: (...args: unknown[]) => Panel) { panel = factory({ requestRender() {} }, {}, undefined, () => {}); },
  } });
  panel.render(100);
  return panel;
}
async function openCancelPanel(f: ReturnType<typeof fixture>) {
  const panel = await registeredPanel(f);
  panel.handleInput("\r");
  panel.handleInput("\x18");
  expect(panel.render(100).join("\n")).toContain("确认安全中止");
  return panel;
}

for (const rollover of [false, true]) test("active cancellation binds the run across tool completion and rejects its replacement · " + rollover, async () => {
  const f = fixture("completed"), room = f.ws.room;
  const params = { flowId, mandateId: f.mandate.id, goal: "active", roleChain: ["reviewer"] };
  room.beginFlow(params);
  const observer = room.createObserver(), before = f.store.getFlowCheckpoint(flowId)!.stateVersion!;
  const panel = await openCancelPanel(f);
  let aborts = 0;
  const gate = Promise.withResolvers<void>();
  try {
    if (rollover) { room.failFlow(new Error("old run ended")); room.beginFlow(params); }
    else observer.onToolEnd!("stage", { toolName: "read", toolCallId: "observed", timestamp: now(), isError: false, touchedPaths: [] });
    expect(f.store.getFlowCheckpoint(flowId)!.stateVersion!).toBeGreaterThan(before);
    room.createObserver().bindControls!({ steer: async () => {}, abort: async () => { aborts++; await gate.promise; } });
    panel.handleInput("y");
    expect(room.getAbortSignal()!.aborted).toBe(!rollover);
    if (!rollover) {
      expect(panel.render(100).join("\n")).toContain("正在发送中止指令");
      panel.handleInput("\x18"); panel.handleInput("y");
      expect(aborts).toBe(1);
    }
    expect(aborts).toBe(rollover ? 0 : 1);
  } finally { gate.resolve(); await Bun.sleep(0); panel.dispose(); }
});

test("the registered /flow cancels a projected interrupted checkpoint with a dead owner", async () => {
  const f = fixture("interrupted");
  f.store.saveFlowCheckpoint({ ...f.store.getFlowCheckpoint(flowId)!, status: "running", ownerPid: null });
  const panel = await openCancelPanel(f);
  try {
    expect(f.store.getFlowCheckpoint(flowId)!.status).toBe("running");
    panel.handleInput("y");
    expect(f.store.getFlowCheckpoint(flowId)!.status).toBe("cancelled");
  } finally { panel.dispose(); }
});

test("main-session reply addressed to a parallel human node cannot approve the budget pause", async () => {
  const f = fixture("waiting_input");
  const human = f.state.spec.nodes[0]!;
  f.state.spec.nodes.push({ ...human, id: "parallel" });
  f.state.nodeOrder.push("parallel");
  f.state.nodes.parallel = structuredClone(f.state.nodes.approval!);
  f.state.pendingBudgetPause = { kind: "flow_cost", nodeId: "approval" };
  f.save();
  const before = f.store.getFlowCheckpoint(flowId)!;
  expect((await f.open()).actions.some(a => a.kind === "write")).toBe(false);
  expect(await mainReply(f, "继续", "parallel")).toMatchObject({ held: true, resumed: false, reason: expect.stringContaining("预算暂停") });
  expect(f.store.getFlowCheckpoint(flowId)!.stateVersion).toBe(before.stateVersion);
  expect(f.store.listFlowSteers(flowId)).toHaveLength(0);
});

test("a resumable blocked checkpoint accepts guidance only during confirmed resume", async () => {
  const f = fixture("blocked");
  expect(() => f.store.appendFlowSteer(flowId, { text: "ordinary steer" })).toThrow();
  const { resumeFlow } = await import("../../src/omp/flow-resume.ts");
  const result = await resumeFlow({
    hub: f.hub, originWs: f.ws, ctx: { cwd: f.cwd, hasUI: false }, activeRole: null, toolResult: value => value,
    params: { flowId, message: "复核要求", wait: true }, source: { kind: "tool" },
  });
  expect(result).toBeDefined();
  expect(f.turns).toEqual(["reviewer"]);
  expect(f.store.getFlowCheckpoint(flowId)?.status).toBe("completed");
  expect(f.store.listFlowSteers(flowId).map(s => s.text)).toContain("复核要求");
});

test("queued node identity survives its first stage arriving while the action drawer is open", async () => {
  const f = fixture("interrupted"), panel = await registeredPanel(f);
  try {
    panel.handleInput("j"); panel.handleInput("\r"); panel.handleInput("a");
    await Bun.sleep(0);
    expect(panel.render(100).join("\n")).toContain("任务操作");
    f.save({ stages: [{ ...trace(), nodeId: f.state.nodeOrder[0] }] });
    await Bun.sleep(600);
    const frame = panel.render(100).join("\n");
    expect(frame).toContain("阶段日志");
    expect(frame).not.toContain("任务已变化或不可用");
    expect(frame).toContain("从检查点续跑");
  } finally { panel.dispose(); }
});

test("a partial publication hides verification and invalidates the previously opened verification action", async () => {
  const { git } = await import("./delivery-graph-fixture.ts");
  const { beginApply } = await import("../../src/flow/change-refs.ts");
  const f = fixture("completed", { inheritedVerificationChecks: [{ id: "smoke", label: "smoke test", status: "pending" }] });
  git(f.cwd, "init", "-q");
  git(f.cwd, "config", "user.email", "test@local");
  git(f.cwd, "config", "user.name", "test");
  git(f.cwd, "commit", "-qm", "base", "--allow-empty");
  const initial = git(f.cwd, "rev-parse", "HEAD"), index = git(f.cwd, "write-tree");
  writeFileSync(path.join(f.cwd, "candidate"), "sample");
  git(f.cwd, "add", "candidate"); git(f.cwd, "commit", "-qm", "candidate");
  const before = (await f.open()).actions.find(a => a.id === "verify")!;
  beginApply(f.cwd, flowId, initial, git(f.cwd, "rev-parse", "HEAD"), index);
  const menu = await f.open();
  expect(menu.actions.some(a => a.id === "undo")).toBe(true);
  expect(menu.actions.some(a => a.id === "verify")).toBe(false);
  await expect(before.run()).rejects.toThrow("恢复");
  expect(f.turns).toHaveLength(0);
});

test("store shutdown before a settlement creates neither a receipt nor a decision row", async () => {
  const { existsSync } = await import("node:fs");
  const { getDecisionTrailPath, recordFlowSettledToDecisionTrail } = await import("../../src/flow/decision-trail.ts");
  const f = fixture("completed");
  f.store.close();
  expect(() => recordFlowSettledToDecisionTrail(f.store, f.cwd, flowId, "completed", f.state, null)).not.toThrow();
  expect(existsSync(getDecisionTrailPath(f.cwd, flowId))).toBe(false);
});

test("an abort listener that starts the next run cannot receive the old run's control or persistence", async () => {
  const f = fixture("completed"), room = f.ws.room;
  const params = { flowId, mandateId: f.mandate.id, goal: "active", roleChain: ["reviewer"] };
  room.beginFlow(params);
  const panel = await openCancelPanel(f);
  const stops: string[] = [];
  let versionAfterRestart: number | undefined;
  const bind = (label: string) => room.createObserver().bindControls!({
    steer: async () => {}, abort: async () => { stops.push(label); },
  });
  try {
    bind("prior");
    room.getAbortSignal()!.addEventListener("abort", () => {
      room.failFlow(new Error("prior run ended"));
      room.beginFlow(params);
      bind("new");
      versionAfterRestart = f.store.getFlowCheckpoint(flowId)!.stateVersion;
    }, { once: true });
    panel.handleInput("y");
    await Bun.sleep(0);
    expect(stops).toEqual(["prior"]);
    expect(room.getAbortSignal()!.aborted).toBe(false);
    expect(f.store.getFlowCheckpoint(flowId)!.stateVersion).toBe(versionAfterRestart);
  } finally { panel.dispose(); }
});
