import { writeFileSync } from "node:fs";
import path from "node:path";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";

export const sid = "outbox-session", flowId = "outbox-flow";
export const user = (id: string, content: string) => ({ type: "message", id, message: { role: "user", content, timestamp: Date.now() } });

export function fixture(cwd: string, emit: (msg: any) => unknown, ask = false, registerEvent = true) {
  const branch: any[] = [user("u1", "Review the layout")];
  const file = path.join(cwd, "session.jsonl");
  const ctx = { cwd, hasUI: false, isIdle: () => true, sessionManager: {
    getSessionId: () => sid, getSessionFile: (): string | undefined => file, getBranch: () => branch,
    flush: () => writeFileSync(file, branch.map(e => JSON.stringify(e)).join("\n") + "\n"),
  } };
  const pluginLockPath = path.join(cwd, "lock.json");
  writeFileSync(pluginLockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", supervisorEnabled: false } } }));
  const hub = createWorkspaceHub({
    cwd, sendMessage(msg: any) {
      if (msg.customType !== "omp-enhance-flow-event") return;
      const result = emit(msg);
      if (registerEvent && result !== false) branch.push({ type: "custom_message", ...msg });
      return result;
    },
  }, {
    builtinRolesDir: path.resolve(import.meta.dir, "../../roles"), globalRolesDir: path.join(cwd, "none"), pluginLockPath,
    runnerFactory: () => ({
      async runRoleTurn(step) {
        const observedCalls = [{ toolCallId: "r", toolName: "read", isError: false, touchedPaths: [], timestamp: new Date().toISOString() }];
        const envelope = createAndVerifyHandoff({
          ...step, observedCalls, verdict: ask ? "needs_input" : "ready",
          summary: ask ? "Which layout?" : "Reviewed layout", ...(ask ? { questionsForUser: ["Which layout?"] } : {}),
        });
        return { envelope, observedCalls, assistantText: envelope.summary, usage: null };
      },
    }),
  });
  const ws = hub.getWorkspace(ctx);
  const start = () => ws.startManagedFlow({
    ctx, flowId, roles: [ws.roles.get("reviewer")!], maxRepairRounds: 0, background: true, initialHandoff: null,
    mandate: ws.store.upsertMandate({ goal: "Review the layout", flowId }),
  });
  return { hub, ws, ctx, branch, start };
}

// Exit inside the host send, before either a confirm or an orderly shutdown.
if (import.meta.main) {
  const [cwd, transcript] = process.argv.slice(2) as [string, string];
  const { branch, start, ws, ctx } = fixture(cwd, msg => {
    writeFileSync(transcript, JSON.stringify([...branch, { type: "custom_message", ...msg }]));
    process.exit(0);
  }, true);
  if (process.argv[4] === "late-branch") {
    // The transcript API is unavailable at settlement, then recovers before
    // the first emit. No guard exists in SQLite if the emitter now crashes.
    const claim = ws.store.claimUndeliveredOutbox.bind(ws.store);
    Reflect.deleteProperty(ctx.sessionManager, "getBranch");
    ws.store.claimUndeliveredOutbox = (...args) => {
      ctx.sessionManager.getBranch = () => branch;
      return claim(...args);
    };
  }
  await start();
  await Bun.sleep(4_000);
  throw new Error("waiting_input event was never sent");
}
