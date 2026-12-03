// Run with bun docs/evidence/phase37/ui-and-source.probe.ts.
// Uses registered handlers and real SQLite. Only the OMP host, keystrokes and
// worker are simulated. Exit 0 = both invariants hold, 1 = regression, 2 = setup error.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import ompEnhance from "../../../src/entry.ts";
import { EnhanceStore } from "../../../src/core/store.ts";
import { createAndVerifyHandoff } from "../../../src/flow/handoff.ts";
import type { RoleSessionRunner } from "../../../src/flow/orchestrator.ts";

const noop = () => {};
const original = "嗯，那你先做一个景天的转面小样，我看看效果";
const invented = "衣领改成深青色";

function host(cwd: string, runner?: RoleSessionRunner) {
  const commands = new Map<string, any>(), tools = new Map<string, any>();
  const shutdown: Array<() => void> = [];
  const names = ["read", "grep", "glob", "find", "lsp", "write", "edit", "bash", "task", "wait"];
  const pluginLockPath = join(cwd, "plugins.json");
  writeFileSync(pluginLockPath, JSON.stringify({ settings: { "omp-enhance": { flowRoutingMode: "auto" } } }));
  ompEnhance({
    cwd, pi: { settings: {} },
    on(event: string, handler: () => void) { if (event === "session_shutdown") shutdown.push(handler); },
    registerCommand: (name: string, spec: any) => commands.set(name, spec),
    registerTool: (spec: any) => tools.set(spec.name, spec),
    registerMessageRenderer: noop, sendMessage: noop, appendEntry: noop,
    getAllTools: () => names.map(name => ({ name })), getActiveTools: () => names,
    setActiveTools: noop, getThinkingLevel: () => "medium", setThinkingLevel: noop, setModel: noop,
  }, {
    pluginLockPath, globalRolesDir: join(cwd, "empty-roles"),
    builtinRolesDir: resolve(import.meta.dir, "../../../roles"),
    runnerFactory: () => { assert(runner, "Unexpected model execution"); return runner; },
  });
  const ctx = {
    cwd, hasUI: true, isIdle: () => true, model: { provider: "fixture", id: "offline" },
    sessionManager: {
      getSessionId: () => "fixture",
      getBranch: () => [{ id: "u1", type: "message", message: { role: "user", content: original } }],
    },
    ui: { setStatus: noop, setWidget: noop, notify: noop, custom: async (_factory: any) => {} },
  };
  return {
    ctx, close: () => shutdown.forEach(stop => stop()),
    command: (name: string) => commands.get(name).handler("", ctx),
    async flow(id: string, params: object) {
      const result = await tools.get("enhance_flow").execute(id, params, null, null, ctx);
      return { rejected: Boolean(result.isError), data: JSON.parse(result.content[0].text) };
    },
  };
}

async function cancel(cwd: string) {
  const app = host(cwd);
  let peer: EnhanceStore | undefined;
  try {
    await app.command("coord");
    const db = peer = new EnhanceStore(join(cwd, ".omp-enhance", "state.sqlite"));
    const ids = ["flow-int-1", "flow-int-2"];
    for (const [i, flowId] of ids.entries()) {
      const goal = "Sample " + i;
      const mandateId = db.upsertMandate({ flowId, goal, acceptance: ["sample exists"] }).id;
      const snap = { flowId, mandateId, goal, roleChain: ["worker"], status: "interrupted" as const };
      db.saveFlowCheckpoint({
        ...snap, cwd, currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
        snapshotJson: JSON.stringify({ ...snap, entries: [], stages: [] }),
        updatedAt: new Date(Date.now() + (i - 1) * 1000).toISOString(),
      });
    }
    let result: object | undefined;
    app.ctx.ui.custom = async factory => {
      const view = factory({ requestRender: noop }, {}, null, noop);
      try {
        for (const key of "/interrupted\r\r\x18") view.handleInput(key);
        const shown = view.render(100).join("\n").match(/Flow:\s*(flow-int-\d+)/)?.[1];
        assert(shown && ids.includes(shown), "Cancel confirmation not visible");
        const other = ids.find(id => id !== shown)!;
        assert(db.cancelFlowCheckpoint(shown).cancelled, "Second connection could not cancel selected task");
        const before = db.getFlowCheckpoint(other)?.status;
        assert.equal(before, "interrupted");
        await view.handleInput("y");
        await Bun.sleep(0); // Also let queued callbacks run before reading the peer connection.
        const after = db.getFlowCheckpoint(other)?.status;
        result = { pass: after === before, shown, cancelledByPeer: shown, other, before, after };
      } finally { view.dispose(); }
    };
    await app.command("flow");
    assert(result, "The overlay did not run");
    return result;
  } finally { peer?.close(); app.close(); }
}

async function until(predicate: () => boolean | Promise<boolean>, label: string) {
  const deadline = Date.now() + 5000;
  while (!(await predicate())) {
    assert(Date.now() < deadline, "Timeout waiting for " + label);
    await Bun.sleep(10);
  }
}

async function attribution(cwd: string) {
  const delivered: string[] = [];
  let release!: () => void, bound = false, flowId = "";
  const gate = new Promise<void>(resolve => { release = resolve; });
  const app = host(cwd, {
    async runRoleTurn(step) {
      step.observer?.bindControls?.({
        steer: async msg => { delivered.push(msg); }, abort: async () => release(),
      }, step.stageId);
      bound = true;
      await gate;
      step.observer?.bindControls?.(null, step.stageId);
      const observedCalls = [{ toolCallId: "read", toolName: "read", isError: false, touchedPaths: [], timestamp: new Date().toISOString() }];
      const envelope = createAndVerifyHandoff({
        store: step.store, role: step.role, cwd, mandate: step.mandate, toTarget: step.toTarget,
        verdict: "ready", summary: "Fixture finished", observedCalls,
      });
      return { envelope, observedCalls, assistantText: "ok", usage: null };
    },
  });
  const status = async () => (await app.flow("status", { action: "status", flowId })).data;
  try {
    await app.command("coord");
    const started = await app.flow("start", { action: "start", roles: ["worker"], goal: "做景天转面小样", wait: false });
    assert(started.data.flowId, "No Flow started");
    flowId = started.data.flowId;
    await until(() => bound, "worker controls");
    const auto = await app.flow("auto", { action: "steer", flowId, steerMode: "supplement", message: "请检查头部比例" });
    assert.equal(auto.data.steerSource, "coordinator", "Control case should be coordinator feedback");
    const explicit = await app.flow("explicit", { action: "steer", flowId, steerSource: "user", message: invented });
    const snapshot = await status();
    const speaker = snapshot.entries.find((e: any) => e.text?.includes(invented))?.speaker;
    const payload = delivered.find(msg => msg.includes(invented));
    const recorded = snapshot.userSteers?.find((s: any) => s.text?.includes(invented))?.source;
    const claimed = explicit.data.steerSource;
    const rejected = explicit.rejected || explicit.data.ok === false;
    // Either reject the unsupported attribution, or deliver it clearly marked as coordinator input.
    const pass = recorded !== "user" && (rejected
      ? !payload && speaker !== "你" && claimed !== "user"
      : claimed === "coordinator" && speaker === "coordinator" && Boolean(payload?.includes("Coordinator")));
    return { pass, original, auto: auto.data.steerSource, invented, rejected, claimed, recorded, speaker, payload };
  } finally {
    release();
    try {
      if (flowId && bound) await until(async () => (await status()).status !== "running", "worker settlement");
    } finally { app.close(); }
  }
}

let exit = 0;
for (const probe of [cancel, attribution]) {
  const cwd = mkdtempSync(join(tmpdir(), "omp-phase37-"));
  try {
    const result = await probe(cwd);
    console.log(JSON.stringify({ probe: probe.name, ...result }));
    if (!("pass" in result && result.pass)) exit = Math.max(exit, 1);
  } catch (error) {
    console.error(probe.name, error);
    exit = 2;
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}
process.exitCode = exit;
