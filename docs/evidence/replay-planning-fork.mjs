// From the repository root: bun docs/evidence/replay-planning-fork.mjs
// The real Graph, SQLite, role session runner and handoff tools execute. Only the model turn is scripted.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import install from "../../src/entry.ts";

function twoPartyBarrier() {
  let count = 0;
  let release, timer;
  const bothHere = new Promise(resolve => {
    release = () => { clearTimeout(timer); resolve(); };
  });
  return async () => {
    // A future scheduler may legitimately fall back to serial execution.
    if (++count === 1) timer = setTimeout(release, 1000);
    else release();
    await bothHere;
  };
}

function makeChildFactory(cwd, mode, trace) {
  const parallel = mode.startsWith("parallel");
  const started = twoPartyBarrier();
  const written = twoPartyBarrier();
  return async config => {
    const children = new Map(config.customTools.map(tool => [tool.name, tool]));
    const handlers = new Map();
    for (const extension of config.preloadedPreparedExtensions ?? []) {
      extension.factory({ on(name, fn) {
        if (!handlers.has(name)) handlers.set(name, []);
        handlers.get(name).push(fn);
      } });
    }
    async function emit(name, event) {
      for (const handler of handlers.get(name) ?? []) await handler(event);
    }
    let submitted = false;
    return { session: {
      messages: [], subscribe: () => () => {}, getLastAssistantText: () => "done",
      getLastAssistantMessage: () => null, async abort() {}, async steer() {}, async dispose() {},
      async prompt(text) {
        if (submitted) return;
        const owner = /Node assignment:\nwrite-(book|floor)/.exec(text)?.[1];
        if (!owner) throw Error("Node assignment missing from prompt");
        submitted = true;
        if (parallel) await started();
        const target = mode === "serial-crossed" && owner === "book" ? "floor" : owner;
        const filename = "work/" + target + "/" + owner + "-result.md";
        const event = { toolCallId: "write-" + owner, toolName: "write", input: { path: filename } };
        await emit("tool_execution_start", event);
        writeFileSync(path.join(cwd, filename), owner + " only");
        await emit("tool_execution_end", { ...event, isError: false, result: { content: [{ type: "text", text: "ok" }] } });
        if (parallel) await written();
        const reply = await children.get("enhance_handoff").execute("finish-" + owner, {
          verdict: "ready", summary: owner + " done", artifactPaths: [filename]
        });
        const body = JSON.parse(reply.content[0].text);
        trace.push({ node: owner, actualFile: filename, handoffAccepted: !reply.isError, error: body.error ?? null });
      }
    } };
  };
}

async function run(mode) {
  const base = mkdtempSync(path.join(tmpdir(), "omp-planning-fork-"));
  const cwd = path.join(base, "project");
  for (const name of ["book", "floor"]) mkdirSync(path.join(cwd, "work", name), { recursive: true });
  const lock = path.join(base, "settings.json");
  writeFileSync(lock, JSON.stringify({ settings: { "omp-enhance": {
    defaultRole: "coordinator", supervisorEnabled: false, flowRoutingMode: "auto"
  } } }));
  const model = { provider: "fixture", id: "fixed", input: ["text"] };
  const context = { cwd, hasUI: false, model, models: { list: () => [model], resolve: () => model } };
  const trace = [], registry = new Map();
  const names = ["read", "write", "bash", "edit", "grep", "find", "glob"];
  const host = {
    cwd, getAllTools: () => names.map(name => ({ name })), getActiveTools: () => names,
    setActiveTools: async () => {}, typebox: new Proxy({}, { get: () => () => ({}) }),
    registerTool: tool => registry.set(tool.name, tool), registerCommand() {}, registerMessageRenderer() {},
    on() {}, appendEntry() {}, sendMessage() {}, pi: { createAgentSession: makeChildFactory(cwd, mode, trace) }
  };
  install(host, { globalRolesDir: path.join(base, "roles"), pluginLockPath: lock });
  const nodes = ["book", "floor"].map(id => ({
    kind: "role", id, role: "dev", workspace: "inherit", writableScope: ["work/" + id + "/**"], brief: "write-" + id,
    dependsOn: id === "floor" && mode.startsWith("serial") ? ["book"] : []
  }));
  if (mode === "parallel-reversed") nodes.reverse();
  async function call(action, args) {
    const reply = await registry.get("enhance_flow").execute(action, { action, ...args }, null, null, context);
    return JSON.parse(reply.content[0].text);
  }
  const start = await call("start", { goal: "Produce the two independent records.", nodes,
    policies: { maxConcurrency: 2, workspaceStrategy: "strict_scope", enableSessionReuse: false },
    wait: true, maxRepairRounds: 0 });
  const status = start.flowId ? await call("status", { flowId: start.flowId }) : start;
  return { mode, status: status.status, issues: start.issues ?? [], trace };
}

const results = [];
for (const mode of ["parallel", "parallel-reversed", "serial", "serial-crossed"]) results.push(await run(mode));
console.log(JSON.stringify(results, null, 2));
