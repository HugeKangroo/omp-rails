import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getRecentDiagnostics } from "../../src/core/diagnostics.ts";
import { TurnTracker } from "../../src/core/policy.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { ActiveTurnBindings } from "../../src/omp/session-pool.ts";
import { buildForegroundTaskAnchor, buildStageTaskAnchor, projectPostCompactionAnchor, projectStageContext, readForegroundTaskAnchor } from "../../src/omp/task-anchor.ts";
import { fixture as makeWorkspace } from "./phase58-outbox-fixture.ts";
import { makeHarness, makeRole, writeText } from "./phase12-fixtures.ts";

const mark = "<omp-enhance-task-anchor>";
function parseAnchor(text: string) {
  return JSON.parse(text.split("\n")[1]!);
}

test("anchors preserve the prefix, replace revisions in place, and do nothing before compaction", () => {
  const summary = { role: "compactionSummary" }, user = { role: "user", content: "continue" };
  const earlier = [summary, user, { role: "assistant" }, summary];
  const messages = [...earlier, user], first = `${mark}v1`, second = `${mark}v2`;
  expect(projectPostCompactionAnchor([user], first)).toBeUndefined();
  expect(buildForegroundTaskAnchor(null, [])).toBeNull();
  const withAnchor = projectPostCompactionAnchor(messages, first)!;
  expect(withAnchor.slice(0, -2)).toEqual(earlier);
  expect(withAnchor.at(-1)).toBe(user);
  expect(withAnchor.at(-2)).toMatchObject({ role: "custom", content: first, display: false });
  expect(projectPostCompactionAnchor(withAnchor, first)).toBeUndefined();
  const updated = projectPostCompactionAnchor(withAnchor, second)!;
  expect(updated).toHaveLength(withAnchor.length);
  expect(updated.at(-2)?.content).toBe(second);
  const forced = projectPostCompactionAnchor([earlier[2]!, user], first, { forceAfterCompaction: true })!;
  expect(forced[0]).toBe(earlier[2]);
  expect(forced.at(-1)).toBe(user);
  expect(projectPostCompactionAnchor(forced, first, { forceAfterCompaction: true })).toBeUndefined();
  expect(messages).toEqual([...earlier, user]);
});

test("specialist anchors project effective stage contracts, routed steers, consultations and current open questions", () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "omp-anchor-stage-"));
  const store = new EnhanceStore(path.join(cwd, "state.sqlite"));
  try {
    const role = makeRole("worker"), flowId = "stage-flow", stageId = "current";
    role.permissions = { ...role.permissions, writable: ["src/**"], protected: ["secret/**"] };
    role.exit = { ...role.exit, requiredChecks: ["unit"], expectedCoverage: [{ filePath: "m.json", keyField: "id", requiredKeys: [2] }],
      checkAssertions: [{ id: "metric", op: "gte", value: 9 }], evidenceContracts: [{ hasMoreField: "more" }] };
    const initial = store.upsertMandate({ goal: "scope", flowId, constraints: ["do not publish"] });
    const { mandate } = store.saveMandateStageDraft({ mandateId: initial.id, baseRev: 1, authorRole: role.id, acceptance: ["draft coverage"] });
    store.saveFlowCheckpoint({ flowId, mandateId: mandate.id, goal: mandate.goal, roleChain: ["worker"], status: "waiting_input", currentIndex: 0,
      repairRound: 0, lastHandoffId: null, maxRepairRounds: 1, snapshotJson: "{}", updatedAt: "2026-12-06" });
    const bound = store.appendFlowSteer(flowId, { text: "bound first" });
    const stale = store.appendFlowSteer(flowId, { text: "already handled" });
    const other = store.appendFlowSteer(flowId, { text: "sibling only", targetRole: "sibling" });
    store.markFlowSteersConsumed(flowId, [stale.steerId!], "previous");
    store.appendFlowSteer(flowId, { text: "unassigned after launch" });
    const delivered = store.appendFlowSteer(flowId, { text: "delivered live" });
    store.markFlowSteersConsumed(flowId, [delivered.steerId!], stageId);
    store.addEpistemicItem({ mandateId: mandate.id, kind: "inquiry", statement: "open question" });
    store.addEpistemicItem({ mandateId: mandate.id, kind: "inquiry", statement: "old question", status: "verified" });
    const bindings: ActiveTurnBindings = {
      stageId, stepCtx: { store, cwd, role, mandate, flowId, epistemicItems: [], userSteers: [other, stale, bound],
        toTarget: "user", upstreamHandoff: null, conditioningPrompt: "", taskPrompt: "" },
      childTracker: new TurnTracker(), baselineSnap: null, baselineConfigSnap: null, turnStartMessageIndex: 0,
      stageStartedJobIds: new Set(), submittedEnvelope: null, boundaryViolations: [], touchActivity() {},
      activeConsultation: null, consultations: [{ targetRole: "qa", verdict: "ready", observations: ["checked rows"], inspectedPaths: [], returnedAt: "ignored" }],
      visionCapable: null, localChecklist: { constraints: [], acceptance: ["unit passes"] },
    };
    const messages = [{ role: "compactionSummary" }, { role: "user" }];
    expect(projectStageContext(bindings, [{ role: "user" }])).toBeUndefined();
    const projected = projectStageContext(bindings, messages)!.messages;
    const payload = parseAnchor(String(projected[1]?.content));
    expect(payload).toMatchObject({
      roleId: "worker", mandate: { rev: 1, constraints: ["do not publish"], stageDraft: { acceptance: ["draft coverage"] } },
      permissions: { writable: ["src/**"], protected: ["secret/**"] }, exit: { requiredChecks: ["unit"], checkAssertions: role.exit.checkAssertions,
        evidenceContracts: role.exit.evidenceContracts, expectedCoverage: role.exit.expectedCoverage },
      localChecklist: { acceptance: ["unit passes"] }, consultations: [{ targetRole: "qa", observations: ["checked rows"] }],
    });
    expect(payload.userSteers.map((s: { text: string }) => s.text)).toEqual(["bound first", "delivered live"]);
    expect(payload.epistemicItems.map((e: { statement: string }) => e.statement)).toEqual(["open question"]);
    expect(projectStageContext(bindings, projected)).toBeUndefined();
    expect(buildStageTaskAnchor(bindings)).toBe(buildStageTaskAnchor(bindings));
    store.reviseMandate({ mandateId: mandate.id, goal: "new scope", baseRev: 1 });
    const replacement = projectStageContext(bindings, projected)!.messages;
    expect(replacement).toHaveLength(projected.length);
    expect(parseAnchor(String(replacement[1]?.content)).mandate).toMatchObject({ rev: 2, goal: "new scope", stageDraft: null });
    bindings.compactedAnchorActive = true;
    expect(projectStageContext(bindings, [{ role: "user" }])?.messages[0]?.content).toBe(replacement[1]?.content);
    const unavailable = spyOn(store, "getMandate").mockImplementation(() => { throw new Error("stage read unavailable"); });
    try {
      expect(projectStageContext(bindings, messages)).toBeUndefined();
      expect(getRecentDiagnostics({ cwd }).at(-1)?.scope).toBe("task-anchor:projection");
    } finally { unavailable.mockRestore(); }
  } finally { store.close(); rmSync(cwd, { recursive: true, force: true }); }
});

test("foreground compaction respects session scope, preserves the role prefix, isolates peer projects and restores local waiting questions", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "omp-foreground-anchor-")), cwd = path.join(root, "main"), peer = path.join(root, "peer");
  mkdirSync(cwd); mkdirSync(peer);
  const lockPath = path.join(root, "plugins.json"), globalDir = path.join(root, "roles");
  const settings = (defaultRole: string) => writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole } } }));
  settings("off");
  const h = makeHarness({ cwd, globalDir, lockPath });
  const ctx = { cwd, sessionManager: { getSessionId: () => "current", getBranch: () => [] }, hasUI: false };
  const turn = (context = ctx) => h.emit("before_agent_start", { systemPrompt: ["host prefix"] }, context);
  const local = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
  const remote = new EnhanceStore(path.join(peer, ".omp-enhance", "state.sqlite"));
  try {
    const mandate = local.upsertMandate({ goal: "local scope", sessionId: "current", constraints: ["hard limit"] });
    expect(await turn()).toBeUndefined();
    await h.emit("session_compact", {}, ctx);
    expect(await turn()).toBeUndefined(); // A role-off session with only a standalone mandate remains native.
    settings("on");
    await h.emit("session_switch", {}, ctx);
    const before = await turn();
    expect(before.systemPrompt.join("\n")).not.toContain(mark);
    await h.emit("session_compact", {}, ctx);
    const after = await turn();
    expect(after.systemPrompt.slice(0, -1)).toEqual(before.systemPrompt);
    expect(parseAnchor(after.systemPrompt.at(-1)).mandate).toMatchObject({ id: mandate.id, rev: 1, constraints: ["hard limit"] });
    expect((await turn()).systemPrompt).toEqual(after.systemPrompt);
    const replay = [...after.systemPrompt, "peer extension suffix"];
    expect((await h.emit("before_agent_start", { systemPrompt: replay }, ctx)).systemPrompt).toEqual(replay);

    const peerFlowId = "waiting-peer";
    const peerMandate = remote.upsertMandate({ goal: "foreign layout", flowId: peerFlowId });
    remote.saveFlowCheckpoint({ flowId: peerFlowId, mandateId: peerMandate.id, goal: peerMandate.goal, cwd: peer, roleChain: ["reviewer"], status: "waiting_input",
      currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1, updatedAt: "2026-12-06",
      snapshotJson: JSON.stringify({ graphSnapshot: { nodes: [{ nodeId: "review", status: "waiting_input", escalationTarget: "user",
        questionsForUser: ["Foreign question?"] }] } }) });
    const foreignStatus = await h.tools.get("enhance_flow_status").execute("select-peer", { cwd: peer, flowId: peerFlowId }, undefined, undefined, ctx);
    expect(foreignStatus.isError).toBe(true);

    const flowId = "waiting-local";
    const flowMandate = local.upsertMandate({ goal: "pick a layout", flowId });
    local.saveFlowCheckpoint({ flowId, mandateId: flowMandate.id, goal: flowMandate.goal, cwd, roleChain: ["reviewer"], status: "waiting_input",
      currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1, updatedAt: "2026-12-06",
      snapshotJson: JSON.stringify({ graphSnapshot: { nodes: [{ nodeId: "review", status: "waiting_input", escalationTarget: "user",
        questionsForUser: ["Portrait or landscape?"], humanOptions: ["portrait", "landscape"] }] } }) });
    const old = local.appendFlowSteer(flowId, { text: "consumed steer" });
    local.markFlowSteersConsumed(flowId, [old.steerId!], "finished");
    local.appendFlowSteer(flowId, { text: "keep captions" });
    await h.tools.get("enhance_flow_status").execute("select-local", { flowId }, undefined, undefined, ctx);
    settings("off");
    const waiting = await turn();
    expect(waiting.systemPrompt.slice(0, -1)).toEqual(["host prefix"]);
    expect(parseAnchor(waiting.systemPrompt.at(-1)).flows).toMatchObject([{
      cwd, flowId, status: "waiting_input", mandateRev: 1,
      waitingNodes: [{ nodeId: "review", recipient: "user", questions: ["Portrait or landscape?"], options: ["portrait", "landscape"] }],
      userSteers: [{ text: "keep captions" }],
    }]);
    local.reviseMandate({ mandateId: flowMandate.id, goal: "new layout", baseRev: 1 });
    const replaced = (await h.emit("before_agent_start", { systemPrompt: [...waiting.systemPrompt, "suffix"] }, ctx)).systemPrompt;
    expect(replaced).toHaveLength(3);
    expect(parseAnchor(replaced[1]).flows[0]).toMatchObject({ goal: "new layout", mandateRev: 2 });
    expect(replaced[2]).toBe("suffix");
    settings("on");
    const readCheckpoint = EnhanceStore.prototype.getFlowCheckpoint;
    const failure = spyOn(EnhanceStore.prototype, "getFlowCheckpoint").mockImplementation(function(this: EnhanceStore, id) {
      if (this.dbPath === local.dbPath && id === flowId) throw new Error("local read unavailable");
      return readCheckpoint.call(this, id);
    });
    try {
      const partial = (await turn()).systemPrompt;
      expect(partial[1]).toContain("<omp-enhance-conditioning>");
      expect(parseAnchor(partial.at(-1))).toMatchObject({ mandate: { id: mandate.id }, flows: [] });
      expect(getRecentDiagnostics({ cwd }).at(-1)?.scope).toBe("task-anchor:projection");
    } finally { failure.mockRestore(); }
    settings("off");
    expect(await turn({ ...ctx, sessionManager: { ...ctx.sessionManager, getSessionId: () => "other" } })).toBeUndefined();
    await h.emit("session_switch", {}, ctx);
    expect(await turn()).toBeUndefined();
  } finally {
    await h.emit("session_shutdown", {}, ctx);
    local.close(); remote.close(); rmSync(root, { recursive: true, force: true });
  }
});

test("an owned running room takes its goal and revision from the same live mandate", async () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "omp-anchor-live-"));
  const { ws, hub } = makeWorkspace(cwd, () => {});
  try {
    const flowId = "live-revision";
    const mandate = ws.store.upsertMandate({ flowId, goal: "first goal" });
    ws.room.beginFlow({ flowId, mandateId: mandate.id, goal: mandate.goal, roleChain: ["reviewer"] });
    ws.store.reviseMandate({ flowId, baseRev: 1, goal: "revised goal" });
    expect(ws.room.hasActiveLeaseOwnership()).toBe(true);
    expect(ws.room.getSnapshot().goal).toBe("first goal");
    const anchor = readForegroundTaskAnchor([ws], ws, "session", true)!;
    expect(parseAnchor(anchor).flows[0]).toMatchObject({ flowId, status: "running", goal: "revised goal", mandateRev: 2 });
  } finally { await hub.shutdownAll(); rmSync(cwd, { recursive: true, force: true }); }
});
