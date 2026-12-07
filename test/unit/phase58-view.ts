import { Database, Statement } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotSinglePathSync, verifyArtifactDigest } from "../../src/core/fs.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { HandoffEnvelope, RoleSpec, VerificationCheckItem } from "../../src/core/types.ts";
import { FlowRoomManager, type FlowRoomSnapshot } from "../../src/flow/state.ts";
import { buildPersistedFlowCheckpoint, flowSnapshotSignature, snapshotPendingItems } from "../../src/flow/state-helpers.ts";
import { collectWorkspaceFlowSnapshots } from "../../src/omp/hub-helpers.ts";
import type { ManagedWorkspace } from "../../src/omp/workspace.ts";
import { friendlyRoleLabel } from "../../src/ui/flow-formatters.ts";
import { openFlowRoomOverlay, type FlowMonitorTarget } from "../../src/ui/flow-room.ts";

const dispose: Array<() => void> = [];
afterEach(() => { while (dispose.length) dispose.pop()!(); });
const role: RoleSpec = {
  id: "dev", name: "开发专员", description: "dev", source: "builtin", filePath: "dev.yaml", contentSha256: "view-test",
  model: "inherit", method: [], stance: "write", permissions: {}, exit: { requireToolEvidence: false, criteria: [] },
};

function workspace() {
  const cwd = mkdtempSync(path.join(tmpdir(), "phase58-view-"));
  const store = new EnhanceStore(path.join(cwd, "state.sqlite"));
  const room = new FlowRoomManager(undefined, store, cwd);
  dispose.push(() => { room.dispose(); store.close(); rmSync(cwd, { recursive: true, force: true }); });
  const ws = { cwd, store, room } as ManagedWorkspace;
  let polls = 0;
  const target = { cwd, room, listSnapshots: () => { polls++; return collectWorkspaceFlowSnapshots(ws); } };
  const flowId = "live", mandate = store.upsertMandate({ flowId, goal: "同窗验证" });
  return { cwd, store, room, target, polls: () => polls, flowId, mandate };
}

type Component = { render(width: number): string[]; handleInput(key: string): void; dispose(): void };
type Factory = (tui: { requestRender(): void }, theme: object, kb: null, done: () => void) => Component;
type Panel = { view(width?: number): string; keys(...values: string[]): void; renders(): number };
async function overlay(target: FlowMonitorTarget, check: (panel: Panel) => void | Promise<void>) {
  await openFlowRoomOverlay({ targets: [target], ctx: { cwd: target.cwd, ui: {
    async custom(factory: Factory) {
      let renders = 0;
      const panel = factory({ requestRender() { renders++; } }, {}, null, () => {});
      try {
        await check({
          view: (width = 144) => panel.render(width).join("\n"),
          keys: (...values) => { for (const key of values) panel.handleInput(key); },
          renders: () => renders,
        });
      } finally { panel.dispose(); }
    },
  } } });
}

async function nextPoll(polls: () => number) {
  const start = polls(), deadline = Date.now() + 1800;
  while (polls() === start && Date.now() < deadline) await Bun.sleep(15);
  expect(polls()).toBeGreaterThan(start);
}

test("one open panel sees tool start and completion on notification, including a same-length change", async () => {
  const { room, target, flowId, mandate } = workspace();
  room.beginFlow({ flowId, mandateId: mandate.id, goal: mandate.goal, roleChain: ["dev"] });
  const observer = room.createObserver();
  observer.onStageStart!({ stageId: "write", role, round: 0, toTarget: "user", modelLabel: "test" });
  await overlay(target, ({ view, keys, renders }) => {
    view(); keys("j");
    expect(view()).toContain("0 步");
    const initial = room.getSnapshot(), count = renders(), start = performance.now();
    observer.onToolStart!("write", "write first.md");
    expect(renders()).toBeGreaterThan(count);
    expect(view()).toContain("write first.md");
    expect(performance.now() - start).toBeLessThan(400);
    const first = room.getSnapshot();
    expect(first.viewRevision!).toBeGreaterThan(initial.viewRevision!);
    observer.onToolStart!("write", "write other.md");
    expect(view()).toContain("write other.md");
    // Imported snapshots without the in-process revision must still invalidate both caches.
    expect(flowSnapshotSignature({ ...first, viewRevision: undefined })).not.toBe(
      flowSnapshotSignature({ ...room.getSnapshot(), viewRevision: undefined }),
    );
    const finish = performance.now();
    observer.onToolEnd!("write", {
      toolName: "write", toolCallId: "one", summary: "write other.md", isError: false,
      touchedPaths: ["other.md"], timestamp: new Date().toISOString(),
    });
    const done = view();
    expect(done).toContain("1 步");
    expect(done).not.toContain("当前正在:");
    expect(performance.now() - finish).toBeLessThan(400);
    expect(room.getSnapshot().viewRevision!).toBeGreaterThan(first.viewRevision!);
  });
});

test("three polls keep list, preview and detail pending until a verified receipt supersedes the old revision", async () => {
  const { room, target, flowId, mandate, store, cwd, polls } = workspace();
  const file = path.join(cwd, "evidence");
  writeFileSync(file, "verified bytes");
  const expected = snapshotSinglePathSync(file)!;
  room.beginFlow({ flowId, mandateId: mandate.id, goal: mandate.goal, roleChain: ["dev"] });
  const observer = room.createObserver();
  const record = (rev: number, check: VerificationCheckItem) => {
    const stageId = `stage-${rev}`;
    observer.onStageStart!({ stageId, role, round: rev, toTarget: "user", modelLabel: "test" });
    const envelope: HandoffEnvelope = {
      id: `receipt-${rev}`, mandateId: mandate.id, mandateRev: rev, parentHandoffId: null, fromRole: "dev", toTarget: "user",
      verdict: "ready", summary: "review", artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null,
      verificationScope: { checked: [], checks: [check] }, observedUsage: null, createdAt: new Date().toISOString(),
    };
    observer.onStageEnd!(stageId, { status: "ready", outcome: { envelope, observedCalls: [], assistantText: "", usage: null } });
    return envelope;
  };
  record(1, { id: "obsolete", status: "pending" });
  const current = record(2, { id: "inspect-proof", status: "pending" });
  room.finishFlow({ status: "completed", finalEnvelope: current, steps: [] });
  expect(store.getFlowCheckpoint(flowId)!.hasPendingVerification).toBe(true);
  await overlay(target, async ({ view, keys }) => {
    for (let i = 0; i < 3; i++) {
      await nextPoll(polls);
      keys("j");
      expect(view()).toContain("所属任务: [待验证]");
      keys("k");
      const list = view();
      expect(list).toContain("[待验证]");
      expect(list).toContain("待验证项 (1)");
      expect(list).toContain("inspect-proof");
      expect(list).not.toContain("obsolete");
      keys("\r");
      const detail = view();
      expect(detail).toContain("已完成（待验证）");
      expect(detail).toContain("inspect-proof");
      keys("\x1b");
    }
    expect(verifyArtifactDigest(file, expected, { requireStrongHash: true }).ok).toBe(true);
    // Import a verified revision through the normal checkpoint projection. A completed
    // flow is immutable to resume. No UI notification is sent, so the poll must find it.
    const cp = store.getFlowCheckpoint(flowId)!, snap = room.getSnapshot();
    const reviewed: HandoffEnvelope = {
      ...current, id: "receipt-3", mandateRev: 3, parentHandoffId: current.id,
      verificationScope: { checked: [], checks: [
        { id: "inspect-proof", status: "passed", judge: "measured", inputDigests: { evidence: expected.sha256 } },
      ] },
    };
    snap.stages.push({ ...snap.stages.at(-1)!, stageId: "verified", envelope: reviewed });
    expect(snapshotPendingItems({ ...snap, reusedHandoffIds: ["receipt-1"] })).toContain("obsolete");
    store.saveFlowCheckpoint(buildPersistedFlowCheckpoint(snap, {
      lastHandoffId: reviewed.id, maxRepairRounds: 2, ownerPid: null, ownerStartToken: null, leaseToken: null,
      stateVersion: cp.stateVersion ?? 0, nextStageSeq: 3, lastRejectionSig: null, graphSpecJson: null, machineStateJson: null,
      leaseMode: "write_main", updatedAt: new Date().toISOString(),
    }));
    expect(store.getFlowCheckpoint(flowId)!.hasPendingVerification).toBe(false);
    await nextPoll(polls);
    expect(view()).not.toContain("[待验证]");
    keys("\r");
    expect(view()).not.toContain("已完成（待验证）");
  });
}, 12_000);

test("210 SQLite archives share Unicode and role matching with live rows and navigation issues zero extra queries", async () => {
  const { cwd, store, target, mandate } = workspace();
  const timestamp = "2026-01-01T00:00:00.000Z";
  for (let i = 210; i >= 1; i--) {
    const flowId = `archive-${String(i).padStart(3, "0")}`;
    const goal = i === 205 ? "deep-ÜberSicht" : i === 1 ? "recent-Übersicht" : `title-${i}`;
    const roleChain = i === 205 || i === 1 ? ["dev"] : i === 206 ? ["qa"] : i === 207 ? ["optimizer"] : ["worker"];
    const stages = i === 208 ? [1, 2].map(n => ({
      stageId: `round-${n}`, roleId: "worker", roleName: "自定义专家", round: 0, status: "ready",
      modelLabel: "test", startedAt: timestamp, endedAt: timestamp, calls: [], notes: [], envelope: null, assistantText: "", activeTool: null,
    })) : [];
    store.saveFlowCheckpoint({
      flowId, mandateId: mandate.id, goal, cwd, roleChain, status: "completed", currentIndex: 0,
      repairRound: 0, maxRepairRounds: 1, lastHandoffId: null, snapshotJson: JSON.stringify({ stages }), updatedAt: timestamp,
    });
  }
  expect(store.listFlowSummaryCheckpoints(200).some(cp => cp.flowId === "archive-205")).toBe(false);
  expect(friendlyRoleLabel("optimizer")).toBe("优化专员");
  await overlay(target, ({ view, keys }) => {
    const search = (query: string) => { keys("/", query, "\r"); return view(); };
    for (const [query, title] of [
      ["ARCHIVE-205", "deep-ÜberSicht"], ["独立测试", "title-206"], ["优化专员", "title-207"],
      ["自定义专家（第2次）", "title-208"],
      ["Übersicht", "deep-ÜberSicht"], ["übersicht", "deep-ÜberSicht"], ["u\u0308bersicht", "recent-Übersicht"],
    ] as const) {
      const text = search(query);
      expect(text).toContain(title);
      keys("\x1b");
    }
    search("archive-");
    for (let i = 0; i < 215; i++) keys("j");
    expect(view()).toContain("❯ ✓ title-210");
    keys("\x1b");
    const queries = spyOn(Database.prototype, "query"), prepares = spyOn(Database.prototype, "prepare");
    try {
      const matches = search("开发专员");
      expect(matches).toContain("recent-Übersicht");
      expect(matches).toContain("deep-ÜberSicht");
      expect(matches).not.toContain("title-206");
      const baseline = queries.mock.calls.length + prepares.mock.calls.length;
      expect(baseline).toBeGreaterThan(0);
      // Also count direct executions of the cached statements, which would
      // bypass Database.query and Database.prepare during keyboard navigation.
      const statements = new Set(queries.mock.results.map(result => result.value).filter(value => value instanceof Statement));
      const reads = [...statements].flatMap(stmt => [spyOn(stmt, "all"), spyOn(stmt, "get"), spyOn(stmt, "values")]);
      try {
        for (let i = 0; i < 12; i++) {
          keys(i % 2 ? "k" : "j");
          expect(view()).toContain(i % 2 ? "❯ ✓ recent-Übersicht" : "❯ ✓ deep-ÜberSicht");
        }
        expect(queries.mock.calls.length + prepares.mock.calls.length - baseline).toBe(0);
        expect(reads.length).toBeGreaterThan(0);
        expect(reads.reduce((total, spy) => total + spy.mock.calls.length, 0)).toBe(0);
      } finally { for (const spy of reads) spy.mockRestore(); }
    } finally { queries.mockRestore(); prepares.mockRestore(); }
  });
});

test("a queued namesake shows no other specialist's timeline and follows its own first stage", async () => {
  const { room, flowId, mandate, target } = workspace();
  room.beginFlow({ flowId, mandateId: mandate.id, goal: mandate.goal, roleChain: ["dev", "dev"] });
  const observer = room.createObserver();
  const start = (nodeId: string) => observer.onStageStart!({ stageId: `stage-${nodeId}`, nodeId, role, round: 0, toTarget: "user", modelLabel: "test" });
  start("first");
  observer.onToolStart!("stage-first", "other-specialist-only");
  const listSnapshots = (): FlowRoomSnapshot[] => [{
    ...room.getSnapshot(),
    graphSnapshot: {
      preset: "custom", waves: [["first"], ["queued"]], mergedRef: null,
      nodes: ["first", "queued"].map((nodeId, i) => ({
        nodeId, title: nodeId, role: "dev", kind: "role", status: i ? "pending" : "running", waveIndex: i,
        dependsOn: [], workspace: "inherit", worktreePath: null, sessionResidency: "none", attempt: 0,
        repairRound: 0, currentModel: null, triedModels: [], activeStageId: i ? null : "stage-first",
      })),
    },
  }];
  await overlay({ ...target, listSnapshots }, ({ view, keys }) => {
    view(); keys("j", "j", "\r", "2");
    for (const width of [144, 72]) {
      keys("j");
      const empty = view(width);
      expect(empty).toContain("开发专员 尚在排队，暂无本人操作记录");
      expect(empty).not.toContain("other-specialist-only");
    }
    start("queued");
    observer.onToolStart!("stage-queued", "own-record");
    expect(view()).toContain("own-record");
    expect(view()).not.toContain("暂无本人操作记录");
  });
});
