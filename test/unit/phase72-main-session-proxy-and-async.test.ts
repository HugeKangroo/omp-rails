import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FlowMachineState, Mandate } from "../../src/core/types.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { registerEnhanceTools } from "../../src/omp/tools.ts";
import "./phase72-async.ts";
import "./phase72-report-ui.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const flowId = "review-release", sid = "main-session", goal = "Preserve existing clients during the migration";
const file = "compatibility.md", question = "Which compatibility target should we preserve?";
type Basis = "user_mandate" | "prior_handoff" | "workspace_file";

async function waiting(askAgain = false, defaultRole = "on", prepare?: (store: EnhanceStore, initial: Mandate) => Mandate) {
  const cwd = mkdtempSync(path.join(tmpdir(), "p72-proxy-"));
  const pluginLockPath = path.join(cwd, "plugins.json");
  writeFileSync(pluginLockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole, supervisorEnabled: false } } }));
  writeFileSync(path.join(cwd, file), "Keep legacy clients supported.\n");
  const tools = new Map<string, any>(), receipts: string[] = [], replies: string[] = [];
  const messages: Array<{ role: string; content: string; timestamp?: number }> = [{ role: "user", content: "Review the stable protocol for the legacy clients." }];
  const entered = Promise.withResolvers<string>(), release = Promise.withResolvers<void>();
  const ctx = { cwd, hasUI: true, sessionManager: { getSessionId: () => sid, getBranch: () => messages },
    ui: { notify: (msg: string) => receipts.push(msg) } };
  const pi = { cwd, registerTool: (def: any) => tools.set(def.name, def), getAllTools: () => [], getActiveTools: () => [], sendMessage() {} };
  const hub = createWorkspaceHub(pi, {
    builtinRolesDir: path.resolve(import.meta.dir, "../../roles"), globalRolesDir: path.join(cwd, "roles"), pluginLockPath,
    runnerFactory: () => ({
      async runRoleTurn(step) {
        const planning = step.role.id === "planner";
        if (step.replyText && !planning) {
          replies.push(step.replyText);
          entered.resolve(step.replyText);
          await release.promise;
        }
        const needsInput = !planning && (!replies.length || (askAgain && replies.length === 1));
        const observedCalls = [{ toolCallId: "read-" + step.stageId, toolName: "read", isError: false, touchedPaths: [file], timestamp: new Date().toISOString() }];
        const envelope = createAndVerifyHandoff({
          ...step, observedCalls, verdict: needsInput ? "needs_input" : "ready",
          summary: needsInput ? question : "Reviewed the compatibility target",
          ...(needsInput ? { questionsForUser: [replies.length ? "Which second profile should we test?" : question] } : {}),
          ...(askAgain && needsInput ? { escalationTarget: "coordinator" } : {}), ...(planning ? { artifactPaths: [file] } : {}),
        });
        return { envelope, observedCalls, assistantText: envelope.summary, usage: null };
      },
    }),
  });
  cleanups.push(async () => { release.resolve(); await hub.shutdownAll(); rmSync(cwd, { recursive: true, force: true }); });
  registerEnhanceTools(pi, hub);
  const ws = hub.getWorkspace(ctx), { store } = ws, initial = store.upsertMandate({ flowId, goal, sessionId: sid });
  const mandate = prepare?.(store, initial) ?? initial;
  const settled = await ws.startManagedFlow({
    ctx, flowId, mandate, roles: [ws.roles.get("planner")!, ws.roles.get("reviewer")!], initialHandoff: null, background: false, maxRepairRounds: 0,
  });
  expect(settled.status).toBe("waiting_input");
  const checkpoint = () => store.getFlowCheckpoint(flowId)!;
  const report = () => {
    const db = new Database(store.dbPath, { readonly: true });
    try {
      const row = db.query("SELECT settled_report_text AS report FROM flow_runs WHERE flow_id = ?").get(flowId) as { report: string };
      return row.report;
    } finally { db.close(); }
  };
  const machine = (): FlowMachineState => JSON.parse(checkpoint().machineStateJson!);
  const nodeId = machine().nodeOrder.find(id => machine().nodes[id]!.status === "waiting_input")!;
  const handoff = store.listHandoffs(mandate.id).find(h => h.fromRole === "planner")!;
  const answer = async (args: Record<string, unknown>, origin: string | null = "extension") => {
    const response = await tools.get("enhance_flow_control").execute("answer", {
      action: "resume", flowId, nodeId, message: "Keep legacy clients supported",
      ...((origin || args.proxyBasis) ? { questionKey: /questionKey="([^"]+)"/.exec(report())?.[1] } : {}), ...args,
    }, undefined, undefined, { ...ctx, ...(origin ? { turnOrigin: origin } : {}) });
    return JSON.parse(response.content[0].text);
  };
  return { ctx, hub, ws, store, mandate, receipts, replies, messages, entered, release, checkpoint, report, machine, nodeId, handoff, answer };
}

test("an origin session compares sibling branches against the question, not their user counts", async () => {
  const f = await waiting(false, "off");
  const { messages, checkpoint, store } = f, cp = checkpoint();
  const issued = Date.parse(JSON.parse(cp.snapshotJson).endedAt ?? cp.updatedAt);
  const user = (content: string, timestamp?: number) => ({ role: "user", content, timestamp });
  const original = messages[0]!;
  f.release.resolve();
  for (const at of [issued - 1, undefined, issued]) {
    messages.splice(0, messages.length, user("Older branch root"), user("Previously selected CSV", at));
    expect((await f.answer({ message: "Use CSV", wait: true }, null)).resumed).toBe(false);
    expect(checkpoint()).toEqual(cp);
    expect(store.listFlowSteers(flowId)).toBeEmpty();
    expect(f.replies).toBeEmpty();
  }
  const allBranches = { ...f.ctx, sessionManager: { getSessionId: () => sid, getEntries: () => [user("Stale", issued - 1)] } };
  expect(f.hub.waitingUserTurn(flowId, allBranches)).toEqual({ blocked: true, reply: undefined });
  messages.splice(0, messages.length, original, user("Same timestamp on a sibling of the asking branch", issued));
  expect(f.hub.waitingUserTurn(flowId, f.ctx).blocked).toBe(true);
  messages.splice(0, messages.length, original, user("Undated reply after a shared ancestor"));
  expect(f.hub.waitingUserTurn(flowId, f.ctx).blocked).toBe(true);
  const literal = "@alice wants plain text.";
  // Native hosts record millisecond times. Establish strict order even on a fast clock.
  while (Date.now() <= issued) await Bun.sleep(1);
  messages.splice(0, messages.length, user(literal, Date.now()));
  expect((await f.answer({ message: "Plain text", wait: true }, null)).status).toBe("completed");
  expect(f.replies).toEqual([literal]);
  expect(store.listFlowSteers(flowId)).toContainEqual(expect.objectContaining({ text: literal, targetRole: f.nodeId }));
  expect(store.listFlowBoardEvents(flowId)).toContainEqual(expect.objectContaining({ nodeId: f.nodeId, speaker: "user", text: literal }));
});

for (const [basis, refType] of [
  ["user_mandate", "goal"], ["user_mandate", "chat"], ["workspace_file", "file"], ["prior_handoff", "handoff"],
  ["prior_handoff", "stage"], ["prior_handoff", "artifact"],
] as const) {
  test(`verified ${basis}/${refType} resumes the actual specialist, records attribution and shows one receipt`, async () => {
    const f = await waiting();
    const refs = { goal: "preserve existing clients", chat: "the stable protocol", file, handoff: f.handoff.id, stage: f.handoff.stageId!, artifact: file };
    const ref = refs[refType];
    const pending = f.answer({ proxyBasis: basis, evidenceRef: ref, wait: true });
    try {
      const reply = await Promise.race([f.entered.promise, pending.then(result => { throw Error(JSON.stringify(result)); })]);
      expect(reply).toContain("[Coordinator Proxy Answer");
      expect(reply).toContain("basis=" + basis);
      expect(reply).toContain("ref=" + ref);
      expect(reply).toContain("Keep legacy clients supported");
      expect(f.checkpoint().status).toBe("running");
      expect(f.machine().nodes[f.nodeId]?.proxyAnswerCount).toBe(1);
      expect(f.store.listFlowSteers(flowId)).toContainEqual(expect.objectContaining({ source: "coordinator", evidenceRef: ref }));
      expect(f.store.listFlowBoardEvents(flowId)).toContainEqual(expect.objectContaining({
        metadata: expect.objectContaining({ evidenceRef: ref, source: "coordinator" }),
      }));
      expect(f.receipts.filter(line => line.includes("已代答") && line.includes(ref) && line.includes(flowId))).toHaveLength(1);
    } finally {
      f.release.resolve();
    }
    expect((await pending).status).toBe("completed");
    expect(f.machine().nodes[f.nodeId]?.proxyAnswerCount ?? 0).toBe(0);
  });
}

test("missing, invented and out-of-scope evidence leave the checkpoint and reply log intact", async () => {
  const f = await waiting(), cp = f.checkpoint();
  expect(await f.answer({})).toMatchObject({ proxyEvidenceRequired: true });
  const other = f.store.upsertMandate({ flowId: "another-flow", goal: "The unrelated review" });
  f.store.saveHandoff({ ...f.handoff, mandateId: other.id, id: "foreign-handoff", stageId: "foreign-stage" });
  symlinkSync(path.dirname(f.ctx.cwd), path.join(f.ctx.cwd, "outside"));
  f.messages.push({ role: "assistant", content: "Use our invented migration strategy" });
  for (const [proxyBasis, evidenceRef] of [
    ["workspace_file", "missing.md"], ["workspace_file", "../"], ["workspace_file", "outside"], ["prior_handoff", "made-up-id"], ["prior_handoff", "foreign-stage"],
    ["user_mandate", "invented migration strategy"], ["user_mandate", "ok"],
  ] satisfies [Basis, string][]) {
    expect(await f.answer({ proxyBasis, evidenceRef })).toMatchObject({ proxyEvidenceInvalid: true });
  }
  expect(f.checkpoint()).toEqual(cp);
  expect(f.replies).toEqual([]);
  expect(f.store.listFlowSteers(flowId)).toEqual([]);
  expect(f.receipts.some(line => line.includes("已代答"))).toBe(false);
});

test("a changed question between verification and lease acquisition leaves no proxy reply or success receipt", async () => {
  const f = await waiting(), peer = new EnhanceStore(path.join(f.ctx.cwd, ".omp-enhance/state.sqlite"));
  const resume = f.ws.room.resumeFlow.bind(f.ws.room);
  f.ws.room.resumeFlow = (...args) => {
    peer.saveFlowCheckpoint({ ...peer.getFlowCheckpoint(flowId)!, waitingQuestionKey: "replacement-question" });
    return resume(...args);
  };
  try {
    const result = await f.answer({ proxyBasis: "workspace_file", evidenceRef: file });
    expect(result.error).toBeTruthy();
    expect(result.resumed).not.toBe(true);
    expect(f.checkpoint().status).toBe("waiting_input");
    expect(f.store.listFlowSteers(flowId)).toEqual([]);
    expect(f.replies).toEqual([]);
    expect(f.receipts.some(line => line.includes("已代答"))).toBe(false);
  } finally { peer.close(); }
});

test("an interactive proxy resume returns once the answer is accepted while the specialist is still running", async () => {
  const f = await waiting();
  const result = await f.answer({ proxyBasis: "workspace_file", evidenceRef: file });
  expect(result).toMatchObject({ resumed: true, background: true, status: "running" });
  expect(f.machine().nodes[f.nodeId]?.proxyAnswerCount).toBe(1);
  expect(f.receipts.some(line => line.includes("已代答"))).toBe(true);
  await f.entered.promise;
  const done = Promise.withResolvers<void>();
  const off = f.ws.room.subscribe(() => { if (f.ws.room.getSnapshot().status === "completed") done.resolve(); });
  try { f.release.resolve(); await done.promise; } finally { off(); }
});

test("a second question retains a persisted one-answer fuse until a new main-session human reply", async () => {
  const f = await waiting(true);
  f.release.resolve();
  const params = { proxyBasis: "workspace_file", evidenceRef: file, wait: true };
  expect((await f.answer(params)).status).toBe("waiting_input");
  expect(f.machine().nodes[f.nodeId]).toMatchObject({
    proxyAnswerCount: 1, escalationTarget: "user", lastHandoff: { escalationTarget: "coordinator" },
  });
  const first = f.checkpoint();
  expect(await f.answer(params)).toMatchObject({ blockedByAuthorityGuard: true, proxyEscalatedToUser: true });
  expect(f.checkpoint()).toEqual(first);
  expect(f.replies).toHaveLength(1);
  f.messages.push({ role: "user", content: "I confirm the legacy protocol.", timestamp: Date.now() });
  expect((await f.answer({ message: f.messages.at(-1)!.content, wait: true }, null)).status).toBe("completed");
  expect(f.machine().nodes[f.nodeId]?.proxyAnswerCount ?? 0).toBe(0);
  expect(f.replies.at(-1)).toBe("I confirm the legacy protocol.");
});

test("wakeups without a fresh user turn require proof, and advisory turns can never use proof", async () => {
  const f = await waiting();
  const original = f.checkpoint();
  f.store.saveFlowCheckpoint({ ...original, waitingUserMsgCount: f.messages.length });
  expect(await f.answer({}, null)).toMatchObject({ proxyEvidenceRequired: true });
  const evidence = { proxyBasis: "workspace_file", evidenceRef: file };
  for (const turnOrigin of ["advisor", "unknown"]) {
    expect(await f.answer(evidence, turnOrigin)).toMatchObject({ blockedByAuthorityGuard: true, turnOrigin });
  }
  f.hub.inputSync.observeHostTurnEvent(sid, "message_end", { role: "custom", customType: "omp-enhance-btw" }, f.ctx);
  expect(await f.answer(evidence)).toMatchObject({ blockedByAuthorityGuard: true, turnOrigin: "btw" });
  expect(f.checkpoint().status).toBe("waiting_input");
  expect(f.store.listFlowSteers(flowId)).toEqual([]);
});

test("budget holds, explicit human approval and outstanding merge conflicts cannot be proxy-answered", async () => {
  const f = await waiting();
  const original = f.checkpoint();
  for (const gate of ["budget", "human", "conflict"]) {
    const machine: FlowMachineState = JSON.parse(original.machineStateJson!);
    if (gate === "human") Object.assign(machine.spec.nodes.find(n => n.id === f.nodeId)!, { kind: "human", human: { prompt: "Approve AGENTS.md edits?" } });
    if (gate === "budget") machine.pendingBudgetPause = { kind: "flow_cost" };
    if (gate === "conflict") machine.nodes[f.nodeId]!.pendingConflict = { worktreePath: f.ctx.cwd, conflicts: [file], head: "head", other: "other", indexDigest: "index" };
    f.store.saveFlowCheckpoint({ ...f.checkpoint(), graphSpecJson: JSON.stringify(machine.spec), machineStateJson: JSON.stringify(machine) });
    expect(await f.answer({ proxyBasis: "workspace_file", evidenceRef: file })).toMatchObject({ blockedByAuthorityGuard: true });
    expect(f.checkpoint().status).toBe("waiting_input");
  }
  expect(f.store.listFlowSteers(flowId)).toEqual([]);
});

test("a delayed question receipt cannot consume the next question on the same node", async () => {
  const f = await waiting(true);
  const first = f.checkpoint();
  expect(f.report()).toContain(`questionKey="${first.waitingQuestionKey}"`);
  f.messages.push({ role: "user", content: "Keep the first compatibility profile", timestamp: Date.now() });
  f.release.resolve();
  expect((await f.answer({ message: f.messages.at(-1)!.content, wait: true }, null)).status).toBe("waiting_input");
  const second = f.checkpoint(), steers = f.store.listFlowSteers(flowId), board = f.store.listFlowBoardEvents(flowId);
  expect(second.waitingQuestionKey).not.toEqual(first.waitingQuestionKey);
  expect(f.report()).toContain(`questionKey="${second.waitingQuestionKey}"`);
  const evidence = { proxyBasis: "workspace_file", evidenceRef: file, wait: true };
  expect(await f.answer({ ...evidence, questionKey: first.waitingQuestionKey })).toMatchObject({ staleQuestion: true });
  expect(await f.answer({ ...evidence, questionKey: undefined })).toMatchObject({ questionKeyRequired: true });
  expect(f.checkpoint()).toEqual(second);
  expect(f.store.listFlowSteers(flowId)).toEqual(steers);
  expect(f.store.listFlowBoardEvents(flowId)).toEqual(board);
  // Simulate an unconsumed Q1 reply left by an interrupted client. Even with
  // the same role and node, a message-free retry must not answer Q2 with it.
  const q1 = steers[0]!;
  expect(q1.replyTo).toBeDefined();
  f.store.appendFlowSteer(flowId, { ...q1, steerId: "queued-first", text: "A different Q1 reply" });
  f.messages.push({ role: "user", content: "Retry the saved answer.", timestamp: Date.now() });
  expect(await f.answer({ message: undefined, wait: true }, null)).toMatchObject({ resumed: false, requiresReply: true });
  expect(f.store.listFlowSteers(flowId, { unconsumedOnly: true }).map(s => s.steerId)).toContain("queued-first");
  expect((await f.answer(evidence)).status).toBe("completed");
});

test("disabling a role rejects automatic answers and preserves a fresh human reply", async () => {
  const f = await waiting(false, "off"), before = f.checkpoint();
  const denied = await f.answer({ proxyBasis: "workspace_file", evidenceRef: file });
  expect(denied).toMatchObject({ blockedByAuthorityGuard: true });
  expect(f.checkpoint()).toEqual(before);
  expect(f.store.listFlowSteers(flowId)).toBeEmpty();
  f.messages.push({ role: "user", content: "Use the older compatibility target", timestamp: Date.now() });
  f.release.resolve();
  expect((await f.answer({ message: f.messages.at(-1)!.content, wait: true }, null)).status).toBe("completed");
  expect(f.replies).toEqual(["Use the older compatibility target"]);
});

test("a replaced requirement in history, original prompt and chat cannot supply current evidence", async () => {
  const obsolete = "export the Markdown profile", current = "never export the Markdown profile; export plain text";
  const f = await waiting(false, "on", (store, initial) => {
    store.upsertMandate({ id: initial.id, goal, constraints: [obsolete], userPrompt: `Please ${obsolete}.` });
    return store.reviseMandate({ mandateId: initial.id, constraints: [current] }).mandate;
  });
  f.messages[0]!.content = `Remember to ${obsolete}.`;
  const denied = await f.answer({ proxyBasis: "user_mandate", evidenceRef: obsolete });
  expect(denied).toMatchObject({ proxyEvidenceInvalid: true });
  expect(f.store.listFlowSteers(flowId)).toBeEmpty();
  f.release.resolve();
  expect((await f.answer({ proxyBasis: "user_mandate", evidenceRef: current, wait: true })).status).toBe("completed");
  expect(f.store.listFlowBoardEvents(flowId)).toContainEqual(expect.objectContaining({
    metadata: expect.objectContaining({ mandateRev: f.mandate.rev, quoteField: "constraints", evidenceRef: current }),
  }));
  expect(f.receipts.some(r => r.includes(`rev${f.mandate.rev}/constraints`))).toBe(true);
});

test("a revision after quote verification invalidates the proxy before any receipt or steer", async () => {
  const f = await waiting(), old = "use the historical profile", fresh = "use the revised profile";
  f.store.reviseMandate({ mandateId: f.mandate.id, constraints: [old] });
  const peer = new EnhanceStore(f.store.dbPath), resume = f.ws.room.resumeFlow.bind(f.ws.room);
  f.ws.room.resumeFlow = (...args) => {
    peer.reviseMandate({ mandateId: f.mandate.id, constraints: [fresh] });
    return resume(...args);
  };
  try {
    expect((await f.answer({ proxyBasis: "user_mandate", evidenceRef: old })).resumed).not.toBe(true);
    expect(f.store.listFlowSteers(flowId)).toBeEmpty();
    expect(f.checkpoint().status).toBe("waiting_input");
    expect(f.replies).toBeEmpty();
    expect(f.receipts.some(r => r.includes("已代答"))).toBe(false);
  } finally { peer.close(); }
});

test("a main-session reply preserves the user's time zone when the tool paraphrases the date", async () => {
  const f = await waiting(false, "off"), original = "Friday at 16:00 UTC+8.";
  f.messages.push({ role: "user", content: original, timestamp: Date.now() });
  f.release.resolve();
  expect((await f.answer({ message: "Friday at 16:00.", wait: true }, null)).status).toBe("completed");
  expect(f.replies).toEqual([original]);
  expect(f.store.listFlowSteers(flowId).map(s => s.text)).toContain(original);
  expect(f.store.listFlowBoardEvents(flowId).filter(e => e.kind === "user_steer" && e.speaker === "user").map(e => e.text)).toContain(original);
});
