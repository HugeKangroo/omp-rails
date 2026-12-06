import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { EnhanceStore } from "../../src/core/store.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { registerFlowTool } from "../../src/omp/flow-tool.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { schemaKit } from "../../src/omp/tools.ts";

const [cwd, mode, answer = "Approve"] = process.argv.slice(2) as [string, string, string?];
const lock = path.join(cwd, "plugins.json"), transcript = path.join(cwd, "turn.json");
writeFileSync(lock, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", supervisorEnabled: false } } }));
const pi = { cwd, getAllTools: () => [] };
const hub = createWorkspaceHub(pi, {
  pluginLockPath: lock, globalRolesDir: path.join(cwd, "roles"), builtinRolesDir: path.resolve(import.meta.dir, "../../roles"),
  runnerFactory: () => ({
    async runRoleTurn(step) {
      appendFileSync(path.join(cwd, "dispatches"), step.nodeId + "\n");
      const observedCalls = [{ toolCallId: "r", toolName: "read", isError: false, touchedPaths: ["plugins.json"], timestamp: new Date().toISOString() }];
      const envelope = createAndVerifyHandoff({ ...step, observedCalls, verdict: "ready", summary: "Reviewed" });
      return { envelope, observedCalls, assistantText: envelope.summary, usage: null };
    },
  }),
});
const ctx = { cwd, sessionManager: { getSessionId: () => "main", getBranch: () => [
  { role: "user", content: "Review the release" }, ...(existsSync(transcript) ? [JSON.parse(readFileSync(transcript, "utf8"))] : []),
] } };
type Tool = Parameters<Parameters<typeof registerFlowTool>[0]>[0];
const tools = new Map<string, Tool>();
registerFlowTool(t => tools.set(t.name, t), schemaKit(pi), hub);
const { store } = hub.getWorkspace(ctx), flowFile = path.join(cwd, "id");
const call = async (name: string, args: Record<string, unknown>) => {
  const output = await tools.get(name)!.execute!(args, ctx) as { content: { text: string }[] };
  return JSON.parse(output.content[0]!.text);
};
try {
  if (mode === "seed") {
    const result = await call("enhance_flow_start", { wait: true, goal: "Review the release", nodes: [
      { id: "approve", kind: "human", human: { prompt: "Approve the release?", mode: "approval" } },
      { id: "review", role: "reviewer", dependsOn: ["approve"] },
    ] });
    writeFileSync(flowFile, result.flowId);
  } else {
    if (!existsSync(transcript)) writeFileSync(transcript, JSON.stringify({ role: "user", content: answer, timestamp: Date.now() }));
    if (mode === "kill-inside") {
      const mark = store.markFlowSteersConsumed.bind(store);
      store.markFlowSteersConsumed = (...args) => {
        const n = mark(...args);
        if (args[2] === "human-resume" && n === 1) process.kill(process.pid, "SIGKILL");
        return n;
      };
    } else if (mode === "kill-after") {
      const storeCommit: typeof store.commitAtFlowVersion = store.commitAtFlowVersion.bind(store);
      store.commitAtFlowVersion = (flowId, version, write) => {
        const result = storeCommit(flowId, version, write);
        if (store.listFlowSteers(flowId).some(s => s.consumedByStage === "human-resume")) process.kill(process.pid, "SIGKILL");
        return result;
      };
    }
    if (mode === "opposed") {
      const commit: typeof store.commitAtFlowVersion = store.commitAtFlowVersion.bind(store);
      store.commitAtFlowVersion = (flowId, version, write) => {
        const result = commit(flowId, version, write);
        const peer = new EnhanceStore(store.dbPath);
        try {
          const cp = peer.getFlowCheckpoint(flowId)!, first = cp.userSteers?.[0];
          if (cp.status === "waiting_input" && first?.replyTo && !first.consumedAt) {
            peer.commitWaitingResumeReply(flowId, { expectedVersion: cp.stateVersion, steer: {
              steerId: "peer-cancel", source: "user", text: "Cancel", targetRole: first.targetRole,
              replyTo: { ...first.replyTo, turnKey: "peer-B" },
            } });
          }
        } finally { peer.close(); }
        return result;
      };
    }
    const resume = await call("enhance_flow_control", { action: "resume", flowId: readFileSync(flowFile, "utf8"), wait: true,
      ...(mode === "recover-accepted" ? {} : { nodeId: "approve" }), ...(mode.startsWith("recover") ? {} : { message: answer }) });
    if (mode === "opposed") {
      if (!String(resume.error).includes("回复已更新")) throw new Error(JSON.stringify(resume));
    } else if (mode === "recover-mismatch") {
      if (resume.resumed !== false || !resume.blockedByAuthorityGuard) throw new Error(JSON.stringify(resume));
    } else if (resume.status !== (answer === "Cancel" ? "cancelled" : "completed")) throw new Error(JSON.stringify(resume));
  }
} finally { await hub.shutdownAll(); }
