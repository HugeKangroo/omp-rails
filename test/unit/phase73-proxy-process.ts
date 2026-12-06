import { projectWaitingContext } from "../../src/omp/settlement-context.ts";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import type { FlowMachineState } from "../../src/core/graph-types.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { registerFlowTool } from "../../src/omp/flow-tool.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { schemaKit } from "../../src/omp/tools.ts";

export const flowId = "proxy-acceptance", question = "Which profile should we use?", answer = "Keep the compatibility profile.";

if (import.meta.main) {
  const [cwd, mode, window = "main"] = process.argv.slice(2) as [string, string, string?];
  const lock = path.join(cwd, "plugins.json"), ref = "policy.txt";
  if (mode === "seed") {
    writeFileSync(lock, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "on", supervisorEnabled: false } } }));
    writeFileSync(path.join(cwd, ref), answer);
  }
  const gitSandbox = existsSync(path.join(cwd, ".git")), artifact = "upstream.txt";
  const transcript = path.join(cwd, "branch-" + window);
  const branch = () => [
    { role: "user", content: "Review our compatibility policy." },
    ...(existsSync(transcript) ? readFileSync(transcript, "utf8").trim().split("\n").map(line => JSON.parse(line)) : []),
  ];
  const emitted = Promise.withResolvers<string>();
  const pi = { cwd, getAllTools: () => [], sendMessage(message: { customType: string; content: string }) {
    if (message.customType === "omp-enhance-proxy-receipt") {
      appendFileSync(transcript, JSON.stringify({ message }) + "\n");
      if (mode === "exit-during-visible-receipt") process.exit(76);
    }
    if (message.customType === "omp-enhance-flow-event") {
      const context = projectWaitingContext([message], () => [ws], () => window);
      emitted.resolve(String(context?.messages[0]?.content ?? message.content));
    }
  } };
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const hub = createWorkspaceHub(pi, {
    pluginLockPath: lock, builtinRolesDir: path.resolve(import.meta.dir, "../../roles"), globalRolesDir: path.join(cwd, "roles"),
    runnerFactory: () => ({
      async runRoleTurn(step) {
        if (mode === "controls") {
          entered.resolve();
          await release.promise;
        }
        if (mode === "exit-after-dispatch") await new Promise<void>(() => {});
        if (mode !== "seed") appendFileSync(path.join(cwd, "turns"), JSON.stringify(step.replyText ?? null) + "\n");
        const observedCalls = [{ toolCallId: "read", toolName: "read", isError: false, timestamp: new Date().toISOString(), touchedPaths: [ref] }];
        const writer = step.nodeId === "worker";
        if (writer) writeFileSync(path.join(step.cwd, artifact), "upstream output");
        if (gitSandbox && !writer && mode !== "seed") {
          appendFileSync(path.join(cwd, "observations"), String(existsSync(path.join(step.cwd, artifact))) + "\n");
        }
        const authored = !writer && mode === "seed" && process.env.TEST_RECOVERY_DRAFT === "true";
        if (authored) writeFileSync(path.join(step.cwd, artifact), "verified local draft");
        const envelope = createAndVerifyHandoff({
          ...step, observedCalls, ...(authored ? { artifactPaths: [artifact], baselineSnapshot: step.beforeSnapshot } : {}), ...(writer ? {
            verdict: "ready", summary: "Produced upstream output", artifactPaths: [artifact], baselineSnapshot: step.beforeSnapshot,
          } : { verdict: "needs_input", summary: question, questionsForUser: [question], escalationTarget: "coordinator" }),
        });
        return { envelope, observedCalls, assistantText: envelope.summary, usage: null };
      },
    }),
  });
  const ctx = { cwd, hasUI: true, sessionManager: {
    getSessionId: () => window, getEntries: branch, getBranch: () => mode === "reopen-sibling" ? branch().slice(0, 1) : branch(),
  }, ui: { notify: (message: string) => {
    if (!message.includes("已代答")) return;
    appendFileSync(path.join(cwd, "receipts"), message + "\n");
    if (mode === "exit-after-receipt") process.exit(73);
  } } };
  const ws = hub.getWorkspace(ctx), { store } = ws;
  type Tool = Parameters<Parameters<typeof registerFlowTool>[0]>[0];
  const tools = new Map<string, Tool>();
  registerFlowTool(t => tools.set(t.name, t), schemaKit(pi), hub);
  const reportKey = () => {
    const db = new Database(store.dbPath, { readonly: true });
    try {
      const row = db.query("SELECT settled_report_text AS report FROM flow_runs WHERE flow_id=?").get(flowId) as { report: string };
      return /questionKey="([^"]+)"/.exec(row.report)?.[1];
    } finally { db.close(); }
  };
  try {
    if (mode === "seed") {
      const mandate = store.upsertMandate({ goal: "Review our compatibility policy.", flowId, sessionId: window });
      const roles = (gitSandbox ? ["worker", "reviewer"] : ["reviewer"]).map(id => ws.roles.get(id)!);
      await ws.startManagedFlow({ ctx, flowId, mandate, roles, background: true, initialHandoff: null, maxRepairRounds: 0,
        ...(process.env.TEST_RECOVERY_GRAPH ? { graphSpec: JSON.parse(process.env.TEST_RECOVERY_GRAPH) } : {}),
      });
      const key = /questionKey="([^"]+)"/.exec(await emitted.promise)?.[1];
      if (!key || key !== reportKey()) throw new Error("waiting report did not emit the frozen question");
      writeFileSync(path.join(cwd, "first-question"), key);
    } else if (mode === "reopen" || mode === "reopen-sibling") {
      hub.replayUndeliveredSettlements(ctx, ws);
    } else {
      if (mode === "exit-before-notice") {
        const commit = store.commitAtFlowVersion.bind(store);
        store.commitAtFlowVersion = (...args) => { commit(...args); process.exit(75); };
      }
      if (mode === "exit-inside-commit" || mode === "exit-after-dispatch") {
        const save = store.saveFlowCheckpoint.bind(store);
        store.saveFlowCheckpoint = (...args) => {
          const saved = save(...args), state = JSON.parse(saved?.machineStateJson ?? "{}") as FlowMachineState;
          if (state.nodes?.reviewer?.proxyAnswerCount) {
            if (mode === "exit-inside-commit") process.exit(72);
            if (state.nodes.reviewer.status === "running") process.exit(74);
          }
          return saved;
        };
      } else if (mode === "race") {
        const resume = ws.room.resumeFlow.bind(ws.room);
        ws.room.resumeFlow = (...args) => {
          writeFileSync(path.join(cwd, "ready-" + window), "");
          const peer = path.join(cwd, window === "left" ? "ready-right" : "ready-left");
          const timeout = Date.now() + 5000, latch = new Int32Array(new SharedArrayBuffer(4));
          while (!existsSync(peer)) {
            if (Date.now() > timeout) throw new Error("peer did not reach the version fence");
            Atomics.wait(latch, 0, 0, 5);
          }
          return resume(...args);
        };
      }
      const proxy = mode !== "recover";
      const questionKey = mode === "answer-current" ? reportKey() : readFileSync(path.join(cwd, "first-question"), "utf8");
      const request = { action: "resume", flowId, nodeId: "reviewer", wait: true,
        ...(proxy ? {
          message: answer, proxyBasis: mode === "revised" ? "user_mandate" : "workspace_file",
          evidenceRef: mode === "revised" ? answer : ref, questionKey,
        } : {}) };
      const payload = (result: unknown) => JSON.parse((result as { content: { text: string }[] }).content[0]!.text);
      const control = tools.get("enhance_flow_control")!;
      const pending = control.execute(request, proxy ? { ...ctx, turnOrigin: "extension" } : ctx);
      if (mode === "controls") {
        await Promise.race([entered.promise, pending.then(result => { throw Error(JSON.stringify(payload(result))); })]);
        const userCtx = { ...ctx, sessionManager: { ...ctx.sessionManager, getBranch: () =>
          [...ctx.sessionManager.getBranch(), { role: "user", content: "Check exported names and pause for me" }] } };
        const steer = await tools.get("enhance_flow_steer")!.execute({ flowId, steerMode: "supplement", message: "Check exported names" }, userCtx);
        const paused = control.execute({ action: "pause", flowId }, userCtx);
        release.resolve();
        console.log(JSON.stringify({ steer: payload(steer), pause: payload(await paused), result: payload(await pending) }));
      } else {
        console.log(JSON.stringify(payload(await pending)));
      }
    }
  } finally { await hub.shutdownAll(); }
}
