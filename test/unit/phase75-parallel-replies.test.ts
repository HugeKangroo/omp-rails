import { expect, test } from "bun:test";
import path from "node:path";
import { EnhanceStore } from "../../src/core/store.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { createHarness, makeTempDir, writeText } from "./phase24-fixtures.ts";

async function open(nodes: Record<string, unknown>[]) {
  const cwd = makeTempDir("p75-parallel"), lockPath = path.join(cwd, "plugins.json");
  writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));
  const calls: Array<[string | undefined, string | undefined]> = [];
  const host = createHarness({ cwd, globalDir: path.join(cwd, "global"), lockPath, runner: { async runRoleTurn(step) {
    calls.push([step.nodeId, step.replyText]);
    const ask = step.nodeId === "format" && !step.replyText;
    const observedCalls = [{ toolCallId: "read", toolName: "read", isError: false, touchedPaths: ["plugins.json"], timestamp: new Date().toISOString() }];
    const writing = step.role.id === "dev";
    if (writing) {
      writeText(path.join(step.cwd, "release.txt"), "review complete");
      observedCalls.push({ toolCallId: "output", toolName: "write", isError: false, touchedPaths: ["release.txt"], timestamp: new Date().toISOString() });
    }
    const envelope = createAndVerifyHandoff({
      ...step, observedCalls, verdict: ask ? "needs_input" : "ready", summary: ask ? "Which format?" : "Reviewed",
      ...(ask ? { questionsForUser: ["Which format?"] } : {}), ...(writing ? { artifactPaths: ["release.txt"] } : {}),
    });
    return { envelope, observedCalls, usage: null, assistantText: envelope.summary };
  } } });
  const { ctx } = host.makeCtx();
  const call = async (tool: string, args: Record<string, unknown>, c = ctx) =>
    JSON.parse((await host.tools.get(tool).execute("call", args, null, null, c)).content[0].text);
  const turn = (text: string, id: string) => ({ type: "message", id, message: { role: "user", content: text, timestamp: Date.now() } });
  await host.emit("session_start", {}, ctx);
  host.entries.push(turn("Review the release notes", "start"));
  const started = await call("enhance_flow_start", { wait: true, goal: "Review the release notes", nodes });
  expect(started.status).toBe("waiting_input");
  const flowId: string = started.flowId;
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance/state.sqlite"));
  const cp = () => store.getFlowCheckpoint(flowId)!;
  const post = async (text: string) => {
    const issuedAt = Date.parse(JSON.parse(cp().snapshotJson).endedAt);
    if (Date.now() <= issuedAt) await Bun.sleep(issuedAt + 1 - Date.now());
    host.entries.push(turn(text, "u-" + host.entries.length));
  };
  const peer = (text: string) => ({ ...ctx, sessionManager: { getSessionId: () => "other", getBranch: () => [turn(text, "u-peer")] } });
  const reply = (nodeId: string | undefined, message?: string, c = ctx) =>
    call("enhance_flow_control", { action: "resume", flowId, nodeId, message, wait: true }, c);
  const board = () => store.listFlowBoardEvents(flowId).filter(e => e.kind === "user_steer").map(e => [e.nodeId, e.text, e.metadata?.decision]);
  const close = async () => { store.close(); await host.emit("session_shutdown", {}, ctx); };
  return { flowId, store, calls, cp, post, peer, reply, board, close };
}

const finish = (...ids: string[]) => ({ id: "finish", role: "reviewer", dependsOn: ids });
const input = (id: string, prompt: string) => ({ id, kind: "human", human: { prompt, mode: "input" } });
const approve = (id: string, prompt: string, action: string) => ({
  id, kind: "human", human: { prompt, mode: "approval", options: ["Select"], optionActions: { Select: action } },
});

for (const [prompt, action, same] of [["Profile a.b?", "proceed", true], ["Profile ab?", "proceed", false], ["Profile a.b?", "cancel", false]] as const) {
  test(`sharing a turn preserves both the exact object and decision · ${prompt} ${action}`, async () => {
    const f = await open([approve("first", "Profile a.b?", "proceed"), approve("second", prompt, action), finish("first", "second")]);
    try {
      await f.post("Select");
      if (!same) expect(await f.reply(undefined, "Select")).toMatchObject({ requiresNodeId: true });
      expect((await f.reply("first", "Select")).status).toBe("waiting_input");
      const second = await f.reply("second", "Select");
      expect(second.status).toBe(same ? "completed" : "waiting_input");
      expect(f.board()).toEqual(same ? [["first", "Select", "proceed"], ["second", "Select", "proceed"]] : [["first", "Select", "proceed"]]);
    } finally { await f.close(); }
  });
}

test("hold is audited once, cannot be redirected, and a later genuine approval still works", async () => {
  const gate = { id: "approval", kind: "human", human: {
    mode: "approval", prompt: "Publish the report?", options: ["Review", "Approve"], optionActions: { Review: "hold", Approve: "proceed" },
  } };
  const f = await open([gate, input("label", "Which label?"), finish("approval", "label")]);
  try {
    await f.post("Review");
    expect(await f.reply("approval", "Review")).toMatchObject({ held: true });
    expect(await f.reply("approval", "Review")).toMatchObject({ held: true });
    expect(await f.reply("label", "Review")).toMatchObject({ resumed: false });
    expect(f.board()).toEqual([["approval", "Review", "hold"]]);
    expect(f.store.listFlowSteers(f.flowId)).toMatchObject([{ consumedByStage: "human-hold", text: "Review" }]);
    await f.post("Approve");
    expect((await f.reply("approval", "Approve")).status).toBe("waiting_input");
    await f.post("Release notes");
    expect((await f.reply("label", "Release notes")).status).toBe("completed");
  } finally { await f.close(); }
});

test("a busy reply replays its original text after a peer settlement without another turn", async () => {
  const f = await open([{ id: "format", role: "reviewer" }, input("owner", "Who owns the notes?"), { ...finish("format", "owner"), role: "dev" }]);
  try {
    const lease = f.store.acquireProjectFlowLease("other-flow", process.pid);
    await f.post("@morgan requests PDF");
    expect(await f.reply("format", "PDF")).toMatchObject({ busy: true, savedReply: true });
    f.store.releaseProjectFlowLease("other-flow", lease.leaseToken);
    await f.post("Taylor");
    expect((await f.reply("owner", "Taylor")).status).toBe("waiting_input");
    expect(await f.reply("format", undefined, f.peer("A separate request"))).toMatchObject({ resumed: false });
    expect((await f.reply("format")).status).toBe("completed");
    expect(f.calls.filter(([node]) => node === "format")).toEqual([["format", undefined], ["format", "@morgan requests PDF"]]);
  } finally { await f.close(); }
});

test("the original question time survives an unrelated parallel settlement", async () => {
  const f = await open([input("format", "Which format?"), input("owner", "Who owns the notes?"), finish("owner", "format")]);
  try {
    await f.post("PDF");
    const issued = JSON.parse(f.cp().machineStateJson!).nodes.format.questionIssuedAt;
    expect(typeof issued).toBe("string");
    expect((await f.reply("owner", "Taylor", f.peer("Taylor"))).status).toBe("waiting_input");
    expect(JSON.parse(f.cp().machineStateJson!).nodes.format.questionIssuedAt).toBe(issued);
    expect((await f.reply("format", "Format was discussed")).status).toBe("completed");
    expect(f.board()).toEqual([["owner", "Taylor", "proceed"], ["format", "PDF", "proceed"]]);
  } finally { await f.close(); }
});
