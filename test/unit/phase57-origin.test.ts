import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PENDING_INPUT_HOLD_PREFIX } from "../../src/flow/board.ts";
import { executeCancelFlow, executePauseFlow } from "../../src/omp/flow-control.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { inspectForegroundTurnEnd } from "../../src/omp/session-pool.ts";
import { isHostAutoRetryAgentEnd, sliceMessagesAfterLastUser } from "../../src/omp/turn-origin.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const user = (content: string) => ({ role: "user", content });
const answer = (content: unknown, stopReason = "stop") => ({ role: "assistant", content, stopReason });
const thinking = answer([{ type: "thinking", thinking: "private" }]);
const custom = (customType: string) => ({ role: "custom", customType });
const developer = { role: "developer", content: "Continue the response." };

function fixture() {
  const cwd = mkdtempSync(path.join(tmpdir(), "wave1-origin-"));
  const branch: unknown[] = [];
  const warnings: string[] = [];
  const sid = "human";
  const ctx = {
    cwd, hasUI: false, sessionManager: { getSessionId: () => sid, getBranch: () => branch },
    ui: { notify: (text: string) => warnings.push(text) },
  };
  const hub = createWorkspaceHub({ cwd, getAllTools: () => [], getActiveTools: () => [] }, {
    pluginLockPath: path.join(cwd, "isolated-plugin-lock.json"),
    globalRolesDir: path.join(cwd, "none"), builtinRolesDir: path.resolve(import.meta.dir, "../../roles"),
  });
  cleanups.push(() => { hub.disposeAll(); rmSync(cwd, { recursive: true, force: true }); });
  const ws = hub.getWorkspace(ctx);
  const sync = hub.inputSync;
  const mandate = ws.store.upsertMandate({ goal: "Read sample.txt", sessionId: sid });
  const flowId = ws.room.beginFlow({ mandateId: mandate.id, goal: mandate.goal, roleChain: ["worker"] });
  const queue = (id: string, text: string) => sync.onHostUserInput({ id, text }, ctx, () => ({ originWs: ws, allWorkspaces: [ws] }));
  const observe = (message: unknown) => {
    branch.push({ type: "message", message });
    sync.observeHostTurnEvent(sid, "message_end", { message }, ctx);
  };
  const pending = () => ws.store.listOpenPendingFlowInputs(flowId).map((p) => p.inputId);
  const end = (messages: unknown[], willContinue = false) => sync.onForegroundTurnEnd(sid, ctx, { messages, willContinue });
  return { hub, ws, sync, flowId, sid, ctx, branch, warnings, queue, observe, pending, end };
}

describe("Wave 1.1 foreground authority and durable acknowledgements", () => {
  test("cold attachment needs a current user boundary before a sovereign action", () => {
    const f = fixture();
    expect(f.sync.getNonHumanTurnOrigin(f.sid, f.ctx)).toBe("unknown");
    f.branch.push(user("old"), answer("done"));
    expect(f.sync.getNonHumanTurnOrigin(f.sid, f.ctx)).toBe("unknown");
    f.branch.push(user("pause"));
    expect(f.sync.getNonHumanTurnOrigin(f.sid, f.ctx)).toBeNull();
  });

  for (const old of ["advisor-review", "omp-enhance-flow-event"]) {
    for (const depth of [1, 2, 3]) {
      test(`historical ${old} does not taint ${depth} continuations in either message representation`, () => {
        const f = fixture();
        f.observe(custom(old));
        f.queue("q", "Please tell me which files were read.");
        f.observe(user("Please tell me which files were read."));
        f.observe(custom("omp-enhance-skill"));
        expect(sliceMessagesAfterLastUser(f.branch)).toEqual([custom("omp-enhance-skill")]);
        for (let i = 0; i < depth; i++) {
          f.end([...f.branch, thinking, developer], i !== 0);
          f.sync.observeHostTurnEvent(f.sid, "agent_start", {}, f.ctx);
          expect(f.sync.getNonHumanTurnOrigin(f.sid, f.ctx)).toBeNull();
          expect(f.pending()).toEqual(["q"]);
        }
        f.end([...f.branch, answer("sample.txt")]);
        expect(f.pending()).toEqual([]);
        f.sync.observeHostTurnEvent(f.sid, "agent_start", {}, f.ctx);
        expect(f.sync.getNonHumanTurnOrigin(f.sid, f.ctx)).toBe("unknown");
      });
    }
  }

  test("live Advisor or extension in either slice vetoes retry, even without a user in the event delta", () => {
    const f = fixture();
    f.observe(user("pause"));
    for (const origin of [custom("advisor"), { role: "advisor" }, custom("omp-enhance-flow-event")]) {
      expect(isHostAutoRetryAgentEnd({ messages: [origin, thinking, developer], willContinue: true }, f.ctx)).toBe(false);
      f.observe(origin);
      expect(isHostAutoRetryAgentEnd({ messages: [thinking], willContinue: true }, f.ctx)).toBe(false);
      f.observe(user("next"));
    }
    f.observe(custom("advisor"));
    f.queue("later", "取消当前任务");
    expect(f.sync.getNonHumanTurnOrigin(f.sid, f.ctx)).toBe("advisor");
  });

  for (const origin of ["unknown", "btw"] as const) {
    test(`an explicit ${origin} turn cannot use an older extension wakeup as proxy authority`, () => {
      const f = fixture();
      f.observe(user("previous request"));
      f.observe(custom("omp-enhance-flow-event"));
      expect(f.sync.getNonHumanTurnOrigin(f.sid, { ...f.ctx, turnOrigin: origin })).toBe(origin);
      f.sync.markForegroundTurnStart(f.sid, { event: { triggerReason: origin }, ctx: f.ctx });
      f.sync.observeHostTurnEvent(f.sid, "turn_start", {}, f.ctx);
      expect(f.sync.getNonHumanTurnOrigin(f.sid, f.ctx)).toBe(origin);
      f.end([answer("reported")]);
      f.observe(user("fresh decision"));
      expect(f.sync.getNonHumanTurnOrigin(f.sid, f.ctx)).toBeNull();
    });
  }

  test("an old branch key and an unbound continuation prompt never renew human authority", () => {
    const f = fixture();
    f.observe(user("old"));
    f.observe(answer("done"));
    f.end(f.branch);
    f.sync.markForegroundTurnStart(f.sid, { ctx: f.ctx, event: { prompt: "Continue" }, userTurnKey: "u-1" });
    expect(f.sync.getNonHumanTurnOrigin(f.sid, f.ctx)).toBe("unknown");
    f.end([thinking, developer], true);
    expect(f.sync.getNonHumanTurnOrigin(f.sid, f.ctx)).toBe("unknown");
    f.sync.observeHostTurnEvent(f.sid, "agent_start", {}, f.ctx);
    expect(f.sync.getNonHumanTurnOrigin(f.sid, f.ctx)).toBe("unknown");
    f.observe(user("new"));
    expect(f.sync.getNonHumanTurnOrigin(f.sid, f.ctx)).toBeNull();
  });

  test("a short agent_end delta cannot lend its answer to an earlier thinking-only branch segment", () => {
    const f = fixture();
    f.queue("one", "Change the output.");
    f.observe(user("Change the output."));
    f.observe(thinking);
    f.queue("two", "List the files.");
    expect(f.sync.getBoundInputId(f.sid)).toBe("one");
    f.observe(user("List the files."));
    f.observe(answer("a.txt"));
    f.end(f.branch.slice(-2));
    expect(f.pending()).toEqual(["one"]);
    expect(f.sync.getBoundInputId(f.sid)).toBeUndefined();
  });

  test("an unqueued progress query cannot spend an earlier hold via a user-less delta or implicit tool binding", () => {
    const f = fixture();
    f.queue("one", "Change the output.");
    f.observe(user("Change the output."));
    f.observe(thinking);
    f.queue("two", "status");
    f.observe(user("status"));
    expect(f.sync.getBoundInputId(f.sid)).toBeUndefined();
    f.observe(answer("Still running."));
    f.end(f.branch.slice(-1));
    expect(f.pending()).toEqual(["one"]);
  });

  test("only answers to bound requests release a hold, including multiple users in one agent_end", () => {
    const f = fixture();
    for (const cmd of ["/flow logs", "/flow logs f worker", "/flow diff", "/flow diff f"]) f.queue(cmd, cmd);
    expect(f.pending()).toEqual([]);
    f.queue("one", "Please report the state.");
    f.queue("two", "Name the files read.");
    f.queue("later", "Name the next step.");
    f.observe(user("Please report the state."));
    f.observe(answer("Started."));
    f.observe(user("Name the files read."));
    f.end([...f.branch, answer("sample.txt")]);
    expect(f.pending()).toEqual(["later"]);
    f.observe(user("Name the next step."));
    f.end([answer("Continue reviewing.")]);
    expect(f.pending()).toEqual([]);
  });

  test("a later answer cannot clear an earlier empty response, including across agent runs", () => {
    const f = fixture();
    f.queue("one", "Please report the state.");
    f.queue("two", "Name the files read.");
    f.observe(user("Please report the state."));
    f.observe(thinking);
    f.observe(user("Name the files read."));
    f.end([...f.branch, answer("sample.txt")]);
    expect(f.pending()).toEqual(["one"]);
    f.observe(user("unrelated"));
    f.end([answer("done")]);
    expect(f.pending()).toEqual(["one"]);
  });

  test("thinking exhaustion, incomplete replies, and unexecuted toolUse leave SQLite holds intact", () => {
    const f = fixture();
    const attempted = { type: "toolUse", name: "enhance_flow_steer" };
    expect(inspectForegroundTurnEnd({ messages: [answer([attempted])] })).toMatchObject({ emptyThinkingOnly: false, hasFlowMutation: true });
    const failures = [[thinking], [answer("partial", "length")], [answer("partial", "error")], [answer("partial", "aborted")],
      [answer([attempted]), { role: "toolResult", details: { executed: false } }, answer("I tried.")]];
    for (const [index, messages] of failures.entries()) {
      const text = `List the inputs for step ${index}`;
      f.queue(String(index), text);
      f.observe(user(text));
      if (index === 0) {
        for (let i = 0; i < 3; i++) {
          f.end([thinking, developer], true);
          f.sync.observeHostTurnEvent(f.sid, "agent_start", {}, f.ctx);
        }
      }
      f.end(messages);
    }
    expect(f.pending()).toEqual(["0", "1", "2", "3", "4"]);
    expect(f.warnings).toHaveLength(5);
  });

  for (const action of ["pause", "cancel"] as const) {
    test(`${action} must reach its checkpoint before acknowledgment and cannot consume another session`, async () => {
      const f = fixture();
      const text = action === "pause" ? "暂停当前任务" : "取消当前任务";
      f.queue("mine", text);
      f.observe(user(text));
      f.end([answer("I will do that.")]);
      const peer = f.ws.store.recordPendingFlowInput({ inputId: "peer", sessionId: "other", flowId: f.flowId, text, classification: action });
      expect(peer?.status).toBe("pending");
      expect(peer?.resolvedAt).toBeUndefined();
      expect(f.pending()).toEqual(["mine", "peer"]);
      expect(f.warnings.join(" ")).toContain(action);
      const tool = action === "pause" ? executePauseFlow : executeCancelFlow;
      const running = tool(f.hub, f.ws, { flowId: f.flowId }, f.ctx);
      expect(f.pending()).toEqual(["mine", "peer"]);
      f.ws.room.failFlow(new Error("worker acknowledged abort"));
      const result = await running;
      expect(result.status).toBe(action === "pause" ? "interrupted" : "cancelled");
      expect(f.pending()).toEqual(["peer"]);
    });
  }

  test("an explicit pause after a temporary hold persists a manual stop before releasing the pause request", async () => {
    const f = fixture();
    f.queue("mine", "暂停当前任务");
    f.observe(user("暂停当前任务"));
    f.end([answer("I will pause.")]);
    f.ws.room.finishFlow({ status: "interrupted", steps: [], finalEnvelope: null, reason: PENDING_INPUT_HOLD_PREFIX });
    expect(f.pending()).toEqual(["mine"]);
    const result = await executePauseFlow(f.hub, f.ws, { flowId: f.flowId }, f.ctx);
    expect(result).toMatchObject({ paused: true, status: "interrupted", reason: "Paused by user" });
    expect(f.pending()).toEqual([]);
    expect(JSON.parse(f.ws.store.getFlowCheckpoint(f.flowId)!.snapshotJson).reason).toBe("Paused by user");
  });

  test("a later real cancel closes the promised cancel on a held checkpoint", async () => {
    const f = fixture();
    f.queue("mine", "取消当前任务");
    f.observe(user("取消当前任务"));
    f.end([answer("I will cancel.")]);
    f.ws.room.finishFlow({ status: "interrupted", steps: [], finalEnvelope: null, reason: PENDING_INPUT_HOLD_PREFIX });
    expect(f.pending()).toEqual(["mine"]);
    const result = await executeCancelFlow(f.hub, f.ws, { flowId: f.flowId }, f.ctx);
    expect(result).toMatchObject({ cancelled: true, status: "cancelled" });
    expect(f.pending()).toEqual([]);
  });

  test("a side query remains read-only across host retries and clears at its logical end", () => {
    const f = fixture();
    f.observe(custom("omp-enhance-btw"));
    f.end([thinking, developer], true);
    f.sync.observeHostTurnEvent(f.sid, "agent_start", {}, f.ctx);
    expect(f.sync.isBtwTurn(f.sid)).toBe(true);
    f.end([answer("status")]);
    expect(f.sync.isBtwTurn(f.sid)).toBe(false);
  });

  test("unbound or coordinator revisions cannot discharge outstanding user requests", () => {
    const f = fixture();
    for (const [inputId, classification] of [["a", "ambiguous"], ["b", "pending"], ["c", "cancel"]] as const) {
      const row = f.ws.store.recordPendingFlowInput({ inputId, flowId: f.flowId, sessionId: f.sid, text: inputId, classification });
      expect(row?.status).toBe("pending");
    }
    f.ws.store.reviseMandate({ flowId: f.flowId, goal: "Unrelated change" });
    f.ws.store.reviseMandate({ flowId: f.flowId, sourceSessionId: f.sid, goal: "Coordinator", steer: { text: "hint", source: "coordinator" } });
    expect(f.pending()).toEqual(["a", "b", "c"]);
    expect(f.ws.store.resolvePendingFlowInput(f.flowId, { sessionId: f.sid, inputId: "a", classification: "query" })).toBe(0);
    expect(f.ws.store.resolvePendingFlowInput(f.flowId, { sessionId: "other", inputId: "b", classification: "supplement" })).toBe(0);
    f.ws.store.reviseMandate({ flowId: f.flowId, sourceSessionId: f.sid, resolvePendingInputId: "b", goal: "Bound change" });
    expect(f.pending()).toEqual(["a", "c"]);
  });
});
