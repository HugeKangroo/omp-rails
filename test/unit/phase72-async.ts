import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EnhanceStore } from "../../src/core/store.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { registerFlowTool } from "../../src/omp/flow-tool.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { schemaKit } from "../../src/omp/tools.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { open, promise };
}

function fixture() {
  const cwd = mkdtempSync(path.join(tmpdir(), "phase72-async-"));
  const lock = path.join(cwd, "plugins.json");
  writeFileSync(lock, JSON.stringify({ settings: { "omp-enhance": {
    defaultRole: "on", flowRoutingMode: "auto", supervisorEnabled: false, soloBlindCritiqueMode: "off",
  } } }));
  const entered = gate(), release = gate(), finished = gate();
  const pi = { cwd, getAllTools: () => [] };
  const hub = createWorkspaceHub(pi, {
    pluginLockPath: lock, globalRolesDir: path.join(cwd, "none"), builtinRolesDir: path.resolve(import.meta.dir, "../../roles"),
    runnerFactory: () => ({
      async runRoleTurn(step) {
        entered.open();
        await release.promise;
        const observedCalls = [{ toolCallId: "read", toolName: "read", isError: false, touchedPaths: [], timestamp: new Date().toISOString() }];
        const envelope = createAndVerifyHandoff({ ...step, observedCalls, verdict: "ready", summary: "Reviewed" });
        return { observedCalls, envelope, assistantText: envelope.summary, usage: null };
      },
    }),
  });
  const ctx = { cwd, hasUI: true, sessionManager: {
    getSessionId: () => "main", getBranch: () => [{ type: "message", id: "u1", message: { role: "user", content: "Please review this workspace" } }],
  } };
  const ws = hub.getWorkspace(ctx);
  const off = ws.room.subscribe(() => { if (ws.room.getSnapshot().status === "completed") finished.open(); });
  cleanup.push(async () => { release.open(); off(); await hub.disposeAll(); rmSync(cwd, { recursive: true, force: true }); });
  type Tool = Parameters<Parameters<typeof registerFlowTool>[0]>[0];
  const tools = new Map<string, Tool>();
  registerFlowTool(t => tools.set(t.name, t), schemaKit(pi), hub);
  const call = async (tool: string, params: Record<string, unknown>, signal?: AbortSignal) => {
    const result = await tools.get(tool)!.execute(params, ctx, signal) as { content: Array<{ text: string }> };
    return JSON.parse(result.content[0]!.text);
  };
  const interrupt = () => hub.inputSync.onHostUserInput({ id: "progress", text: "进度如何？" }, ctx, () => ({ originWs: ws, allWorkspaces: [ws] }));
  return { ws, call, entered, release, finished, interrupt };
}

test("interactive start returns before its worker finishes; a progress query detaches explicit steer waits without losing delivery", async () => {
  const f = fixture();
  const start = await f.call("enhance_flow_start", { roles: ["reviewer"], goal: "Review current state" });
  expect(start).toMatchObject({ started: true, background: true, status: "running" });
  await f.entered.promise;
  const flowId = start.flowId;
  const first = f.call("enhance_flow_steer", { flowId, message: "Review both summaries", wait: true });
  const second = f.call("enhance_flow_steer", { flowId, message: "Also compare the dates", wait: true });
  f.interrupt();
  for (const result of await Promise.all([first, second])) {
    expect(result).toMatchObject({ ok: true, flowId, status: "running", detachedOnUserInput: true, inputClassification: "query" });
  }
  expect(f.ws.store.listFlowSteers(flowId).map(s => s.text)).toEqual(["Review both summaries", "Also compare the dates"]);
  f.release.open();
  await f.finished.promise;
});

test("an explicit resume wait detaches on host input and its worker survives cancellation of the foreground tool", async () => {
  const f = fixture(), flowId = "recover";
  const mandate = f.ws.store.upsertMandate({ goal: "Review", flowId });
  f.ws.store.saveFlowCheckpoint({
    flowId, mandateId: mandate.id, goal: mandate.goal, roleChain: ["reviewer"], status: "interrupted",
    currentIndex: 0, repairRound: 0, maxRepairRounds: 1, lastHandoffId: null, updatedAt: new Date().toISOString(), snapshotJson: "{}",
  });
  const controller = new AbortController();
  const wait = f.call("enhance_flow_control", { action: "resume", flowId, wait: true }, controller.signal);
  await f.entered.promise;
  f.interrupt();
  controller.abort();
  expect(await wait).toMatchObject({ flowId, status: "running", detachedOnUserInput: true, inputClassification: "query" });
  expect(f.ws.store.getFlowCheckpoint(flowId)?.status).toBe("running");
  f.release.open();
  await f.finished.promise;
  expect(f.ws.store.getFlowCheckpoint(flowId)?.status).toBe("completed");
});

test("waiting_input refuses implicit, supplemental and message-only revision steers before consuming pending input", async () => {
  const { ws, call } = fixture(), flowId = "question";
  const mandate = ws.store.upsertMandate({ goal: "Review", flowId });
  ws.store.saveFlowCheckpoint({
    flowId, mandateId: mandate.id, goal: mandate.goal, roleChain: ["reviewer"], status: "waiting_input",
    currentIndex: 0, repairRound: 0, maxRepairRounds: 1, lastHandoffId: null, updatedAt: new Date().toISOString(), snapshotJson: "{}",
  });
  ws.store.recordPendingFlowInput({ flowId, sessionId: "main", inputId: "request", classification: "pending", text: "my answer" });
  for (const options of [{}, { steerMode: "supplement" }, { steerMode: "revise" }, { steerMode: "revise", goal: mandate.goal }]) {
    const result = await call("enhance_flow_steer", { flowId, requestId: "request", message: "my answer", ...options });
    expect(result).toMatchObject({ ok: false, status: "waiting_input", error: expect.stringContaining('action="resume"') });
  }
  expect(ws.store.listFlowSteers(flowId)).toBeEmpty();
  expect(ws.store.listOpenPendingFlowInputs(flowId).map(input => input.inputId)).toEqual(["request"]);
  expect(ws.store.getMandate(mandate.id)?.rev).toBe(1);
});

for (const operation of ["plain", "new deliverable", "running progress"] as const) {
  test("steer checks the waiting state inside the writer transaction · " + operation, async () => {
    const { ws, call } = fixture(), flowId = "racing", goal = "Review the notes";
    const mandate = ws.store.upsertMandate({ flowId, goal });
    ws.store.saveFlowCheckpoint({
      flowId, mandateId: mandate.id, goal, roleChain: ["reviewer"], status: "running",
      currentIndex: 0, repairRound: 0, maxRepairRounds: 1, lastHandoffId: null, updatedAt: new Date().toISOString(), snapshotJson: "{}",
    });
    const inputId = "queued";
    const message = operation === "new deliverable" ? "另外一并交付 detail.csv" : "Compare dates";
    ws.store.recordPendingFlowInput({ flowId, sessionId: "main", inputId, classification: "pending", text: message });
    const peer = new EnhanceStore(ws.store.dbPath);
    let raced = false;
    const advance = () => {
      const checkpoint = peer.getFlowCheckpoint(flowId)!;
      peer.saveFlowCheckpoint({ ...checkpoint, status: operation === "running progress" ? "running" : "waiting_input" });
      expect(peer.getFlowCheckpoint(flowId)!.stateVersion!).toBeGreaterThan(checkpoint.stateVersion!);
      raced = true;
    };
    if (operation === "new deliverable") {
      const revise = ws.store.reviseMandate.bind(ws.store);
      ws.store.reviseMandate = input => { advance(); return revise(input); };
    } else {
      const append = ws.store.appendFlowSteer.bind(ws.store);
      ws.store.appendFlowSteer = (...args) => { advance(); return append(...args); };
    }
    try {
      const result = await call("enhance_flow_steer", { flowId, message, steerMode: "supplement", requestId: inputId });
      expect(raced).toBe(true);
      if (operation === "running progress") {
        expect(result.ok).toBe(true);
        expect(ws.store.listFlowSteers(flowId).map(s => s.text)).toEqual([message]);
        expect(ws.store.listOpenPendingFlowInputs(flowId)).toBeEmpty();
      } else {
        expect(result).toMatchObject({ ok: false, status: "waiting_input", error: expect.stringContaining('action="resume"') });
        expect(ws.store.getMandate(mandate.id)?.rev).toBe(1);
        expect(ws.store.listFlowSteers(flowId)).toBeEmpty();
        expect(ws.store.listOpenPendingFlowInputs(flowId).map(p => p.inputId)).toEqual([inputId]);
      }
    } finally { peer.close(); }
  });
}
