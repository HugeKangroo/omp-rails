import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { registerFlowTool } from "../../src/omp/flow-tool.ts";
import { schemaKit } from "../../src/omp/tools.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { confirmHostSyncResults } from "../../src/omp/settlement-receipts.ts";

const [cwd, mode] = process.argv.slice(2) as [string, string];
const lock = path.join(cwd, "settings.json"), transcript = path.join(cwd, "session.json");
const user = { role: "user", content: "Review the dates" };
const branch = () => existsSync(transcript) ? JSON.parse(readFileSync(transcript, "utf8")) : [user];
const ctx = { cwd, hasUI: true, isIdle: () => true, sessionManager: { getSessionId: () => "owner", getSessionFile: () => mode === "ephemeral" ? undefined : transcript, getBranch: branch, flush: () => {} } };
let notifications = 0;
const pi = { cwd, getAllTools: () => [], sendMessage(msg: { customType: string }) {
  if (msg.customType === "omp-enhance-flow-event") {
    notifications++;
    if (mode === "queued-crash") return;
    writeFileSync(transcript, JSON.stringify([...branch(), { type: "custom_message", ...msg }]));
  }
} };
writeFileSync(lock, JSON.stringify({ settings: { "omp-enhance": {
  defaultRole: "on", flowRoutingMode: "auto", supervisorEnabled: false, soloBlindCritiqueMode: "off",
} } }));
const hub = createWorkspaceHub(pi, {
  pluginLockPath: lock, globalRolesDir: path.join(cwd, "none"), builtinRolesDir: path.resolve(import.meta.dir, "../../roles"),
  runnerFactory: () => ({ async runRoleTurn(step) {
    const observedCalls = [{ toolCallId: "read", toolName: "read", isError: false, touchedPaths: [], timestamp: new Date().toISOString() }];
    const envelope = createAndVerifyHandoff({ ...step, observedCalls, verdict: "ready", summary: "Reviewed both dates" });
    return { observedCalls, envelope, assistantText: envelope.summary, usage: null };
  } }),
});
const ws = hub.getWorkspace(ctx);
if (mode === "queued-crash" || mode === "registered-crash") {
  if (mode === "registered-crash") ws.store.confirmOutboxDelivered = () => { process.kill(process.pid, "SIGKILL"); return 0; };
  const sent = hub.replayUndeliveredSettlements(ctx, ws);
  if (sent !== 1 || notifications !== 1 || ws.store.listUndeliveredSettlements("owner").length !== 1) throw new Error("Lost pending delivery");
  process.kill(process.pid, "SIGKILL");
} else if (mode === "reopen" || mode === "sibling") {
  if (mode === "sibling") Object.assign(ctx.sessionManager, { getEntries: branch, getBranch: () => [user] });

  const replayed = hub.replayUndeliveredSettlements(ctx, ws);
  const repeated = hub.replayUndeliveredSettlements(ctx, ws);
  console.log(JSON.stringify({ replayed, repeated, notifications, results: branch().filter((e: any) => e.message?.role === "toolResult").length,
    pending: ws.store.listUndeliveredSettlements("owner").length }));
} else {
  const reserve = ws.store.reserveSyncSettlement.bind(ws.store);
  ws.store.reserveSyncSettlement = (...args) => {
    if (mode === "before-reserve") process.exit(72);
    const acquired = reserve(...args);
    if (acquired && mode === "before-return") process.exit(73);
    return acquired;
  };
  type Tool = Parameters<Parameters<typeof registerFlowTool>[0]>[0];
  const tools = new Map<string, Tool>();
  registerFlowTool(t => tools.set(t.name, t), schemaKit(pi), hub);
  const toolName = "enhance_flow_start";
  const result = await tools.get(toolName)!.execute({ roles: ["reviewer"], goal: "Review the dates", wait: true }, ctx) as { details?: unknown };
  if (!result.details) throw new Error("Expected a foreground settlement receipt");
  const message = { role: "toolResult", toolName, ...result };
  if (mode === "ephemeral") {
    ctx.sessionManager.getBranch = () => [user, { type: "message", message }];
    confirmHostSyncResults(ctx, "owner", [message], () => ws.store);
    const replayed = hub.replayUndeliveredSettlements(ctx, ws);
    console.log(JSON.stringify({ replayed, notifications, pending: ws.store.listUndeliveredSettlements("owner").length }));
    process.exit(76);
  }
  writeFileSync(transcript, JSON.stringify([user, { type: "message", message }]));
  if (mode === "before-confirm") process.exit(74);
  confirmHostSyncResults(ctx, "owner", [message], () => ws.store);
  if (mode === "after-confirm") process.exit(75);
}
await hub.disposeAll();
