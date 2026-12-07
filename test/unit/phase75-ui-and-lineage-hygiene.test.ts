import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotSinglePathSync } from "../../src/core/fs.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { HandoffEnvelope, VerificationCheckItem } from "../../src/core/types.ts";
import ompEnhance from "../../src/entry.ts";
import { flowStatusPriorityRank, projectFlowVerification } from "../../src/flow/outcome-projection.ts";
import { completedStageEnvelopes, snapshotPendingItems, type FlowRoomSnapshot } from "../../src/flow/state-helpers.ts";
import { aggregatePendingVerification } from "../../src/flow/verification-ledger.ts";
import { resolveCrossFlowLineageContext } from "../../src/omp/cross-flow-lineage.ts";
import { decorateFlowDeliveryPayload, toFlowSummary } from "../../src/omp/hub-helpers.ts";
import { waitingReceiptText } from "../../src/omp/settlement-context.ts";
import { settlementEventId } from "../../src/omp/settlement-receipts.ts";
import { friendlySpecialistStatus } from "../../src/ui/flow-formatters.ts";
import { taskPriorityRank } from "../../src/ui/flow-graph-view.ts";
import { buildTaskTreeFromCache } from "../../src/ui/flow-room-search.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function makeDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeEnv(overrides: Partial<HandoffEnvelope>): HandoffEnvelope {
  return {
    id: `ho-${Math.random().toString(36).slice(2, 8)}`,
    mandateId: "m1",
    mandateRev: 1,
    parentHandoffId: null,
    fromRole: "worker",
    toTarget: "user",
    verdict: "ready",
    summary: "done",
    artifacts: [],
    verifiedFacts: [],
    openRisks: [],
    feedbackForUpstream: null,
    observedUsage: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

test("friendlySpecialistStatus renders aborted and rejected explicitly instead of queued", () => {
  expect(friendlySpecialistStatus("aborted")).toEqual({ glyph: "⏹", label: "已中止", color: "error" });
  expect(friendlySpecialistStatus("rejected")).toEqual({ glyph: "↩", label: "已打回", color: "warning" });
  expect(friendlySpecialistStatus("ready")).toEqual({ glyph: "✓", label: "已交付", color: "success" });
  expect(friendlySpecialistStatus("pending")).toEqual({ glyph: "○", label: "排队中", color: "muted" });
});

test("taskPriorityRank and /flow tree order waiting_input > running > failed > completed", () => {
  const base = (flowId: string, status: FlowRoomSnapshot["status"], updatedAt: string): FlowRoomSnapshot => ({
    flowId, goal: flowId, roleChain: ["worker"], status, startedAt: updatedAt, updatedAt, endedAt: null,
    activeStageId: null, entries: [], stages: [],
  });
  const waiting = base("f-wait", "waiting_input", "2026-12-06T07:00:00Z");
  const failed = base("f-fail", "failed", "2026-12-06T07:50:00Z");
  const running = base("f-run", "running", "2026-12-06T14:30:00Z");
  const done = base("f-done", "completed", "2026-12-06T08:00:00Z");
  expect(taskPriorityRank(waiting, 0)).toBeLessThan(taskPriorityRank(running, 0));
  expect(taskPriorityRank(running, 0)).toBeLessThan(taskPriorityRank(failed, 0));
  expect(taskPriorityRank(failed, 0)).toBeLessThan(taskPriorityRank(done, 1));

  const curTree = buildTaskTreeFromCache([{
    target: { cwd: "/tmp/proj", label: "proj", room: { getSnapshot: () => running, subscribe: () => () => {} } } as any,
    targetIdx: 0, projectLabel: "proj", snaps: [failed, done, running, waiting],
  }], "current", "");
  expect(curTree.items.filter(i => i.kind === "task").map(i => i.snap?.flowId)).toEqual(["f-wait", "f-run"]);
  expect(curTree.historyItems.map(i => i.snap?.flowId)).toEqual(["f-done", "f-fail"]);
});

test("completed repair flows drop round-1 rejected critiques and superseded drafts from pending verification", () => {
  const cwd = makeDir("p75-repair-");
  const docA = path.join(cwd, "list.md"), docB = path.join(cwd, "notes.md");
  writeFileSync(docA, "list v1\n");
  writeFileSync(docB, "notes v1\n");
  const a1 = snapshotSinglePathSync(docA)!, b1 = snapshotSinglePathSync(docB)!;
  writeFileSync(docB, "notes v2 fixed\n");
  const b2 = snapshotSinglePathSync(docB)!;

  const w0 = makeEnv({
    id: "h-w0", stageId: "step-1-r0-worker", fromRole: "worker", verdict: "ready",
    artifacts: [{ path: "list.md", role: "changed", ...a1 }, { path: "notes.md", role: "changed", ...b1 }],
    verificationScope: { checked: [], checks: [{ id: "old-draft-check", status: "passed", artifactPath: "notes.md", artifactSha256: b1.sha256 }] },
  });
  const c0 = makeEnv({
    id: "h-c0", stageId: "step-1-r0-worker__blind_critic", fromRole: "reviewer", verdict: "rejected",
    artifacts: [{ path: "list.md", role: "inspected", ...a1 }, { path: "notes.md", role: "inspected", ...b1 }],
    verificationScope: {
      checked: [],
      unchecked: ["Round 1 draft still had wording issue"],
      checks: [{ id: "r1-wording", status: "failed", artifactPath: "notes.md", artifactSha256: b1.sha256 }],
    },
  });
  const w1 = makeEnv({
    id: "h-w1", stageId: "step-2-r1-worker", fromRole: "worker", verdict: "ready",
    artifacts: [{ path: "notes.md", role: "changed", ...b2 }],
  });
  const c1 = makeEnv({
    id: "h-c1", stageId: "step-2-r1-worker__blind_critic", fromRole: "reviewer", verdict: "ready",
    artifacts: [{ path: "list.md", role: "inspected", ...a1 }, { path: "notes.md", role: "inspected", ...b2 }],
  });

  const stages = [w0, c0, w1, c1].map((envelope, i) => ({
    stageId: envelope.stageId!, roleId: envelope.fromRole, roleName: envelope.fromRole,
    round: i < 2 ? 0 : 1, modelLabel: "test-model", status: envelope.verdict, calls: [],
    startedAt: envelope.createdAt, endedAt: envelope.createdAt, activeTool: null,
    assistantText: "", hostError: null, notes: [], envelope,
  }));
  expect(completedStageEnvelopes(stages).map(e => e.id)).toEqual(["h-w1", "h-c1"]);

  const snap: FlowRoomSnapshot = {
    flowId: "f-repair", goal: "Fix notes", cwd, roleChain: ["worker"], status: "completed",
    startedAt: w0.createdAt, endedAt: c1.createdAt, activeStageId: null, entries: [], stages,
  };
  expect(snapshotPendingItems(snap)).toEqual([]);
  expect(toFlowSummary(cwd, snap, false).pendingVerification).toBeUndefined();
  const dec = decorateFlowDeliveryPayload({ status: "completed", cwd, stages, finalEnvelope: c1 }) as Record<string, unknown>;
  expect(dec.pendingVerification).toBeUndefined();
});

test("implicit cross-flow lineage skips unpathed ad-hoc checks and cross-file inputDigests, and independent re-review clears inherited stale checks", () => {
  const cwd = makeDir("p75-lineage-");
  const listPath = path.join(cwd, "list.md"), guidePath = path.join(cwd, "guide.md");
  writeFileSync(listPath, "list v1\n");
  writeFileSync(guidePath, "guide v1\n");
  const listV1 = snapshotSinglePathSync(listPath)!, guideV1 = snapshotSinglePathSync(guidePath)!;

  const store = new EnhanceStore(path.join(cwd, ".omp-enhance/state.sqlite"));
  cleanup.push(() => store.close());
  const m1 = store.upsertMandate({ goal: "Audit attachments", flowId: "f1" });
  const f1Worker = makeEnv({
    id: "f1-w", mandateId: m1.id, fromRole: "worker", verdict: "ready",
    artifacts: [{ path: "list.md", role: "changed", ...listV1 }],
  });
  const f1Critic = makeEnv({
    id: "f1-c", mandateId: m1.id, fromRole: "reviewer", verdict: "ready",
    artifacts: [{ path: "list.md", role: "inspected", ...listV1 }, { path: "guide.md", role: "inspected", ...guideV1 }],
    verificationScope: {
      checked: [],
      checks: [
        { id: "pdf-content-13", label: "Unpathed PDF check", status: "passed", inputDigests: { "list.md": listV1.sha256 } },
        { id: "guide-fee", label: "Guide fee check", status: "passed", artifactPath: "guide.md", artifactSha256: guideV1.sha256, inputDigests: { "list.md": listV1.sha256 } },
        { id: "list-count", label: "List count check", status: "passed", artifactPath: "list.md", artifactSha256: listV1.sha256 },
      ],
    },
  });
  const f1Stages = [f1Worker, f1Critic].map(envelope => ({
    stageId: envelope.id, roleId: envelope.fromRole, roleName: envelope.fromRole, status: "ready" as const, calls: [], startedAt: envelope.createdAt, envelope,
  }));
  store.saveFlowCheckpoint({
    flowId: "f1", mandateId: m1.id, goal: m1.goal, cwd, roleChain: ["worker"], status: "completed",
    currentIndex: 1, repairRound: 0, lastHandoffId: f1Critic.id, maxRepairRounds: 1,
    originSessionId: "sess-1", updatedAt: new Date().toISOString(),
    snapshotJson: JSON.stringify({ flowId: "f1", mandateId: m1.id, goal: m1.goal, roleChain: ["worker"], status: "completed", stages: f1Stages, entries: [] }),
  });

  const ws = { cwd, store, roles: new Map() } as any;
  // Without explicit supersedesFlowId, independent tasks in the same session do NOT inherit prior checks.
  const implicit = resolveCrossFlowLineageContext(ws, { originSessionId: "sess-1" });
  expect(implicit).toBeNull();

  // With explicit supersedesFlowId, cross-flow lineage inherits f1's checks (still isolating non-delivered inputs from delivered files).
  const explicit = resolveCrossFlowLineageContext(ws, { supersedesFlowId: "f1" });
  expect(explicit?.sourceFlowIds).toEqual(["f1"]);
  const guideSeed = explicit?.inheritedChecks.find(c => c.id === "guide-fee");
  expect(guideSeed?.artifactPath).toBe("guide.md");
  expect(guideSeed?.inputDigests).toBeUndefined();
  expect(explicit?.inheritedChecks.some(c => c.id === "list-count" && c.artifactPath === "list.md")).toBe(true);

  // Flow 2 edits list.md without independent reviewer -> list-count on list.md goes pending, guide-fee stays passed!
  writeFileSync(listPath, "list v2\n");
  const listV2 = snapshotSinglePathSync(listPath)!;
  const f2Worker = makeEnv({
    id: "f2-w", mandateId: "m2", fromRole: "worker", verdict: "ready",
    artifacts: [{ path: "list.md", role: "changed", ...listV2 }],
  });
  const unreviewed = aggregatePendingVerification([f2Worker], { inheritedChecks: explicit!.inheritedChecks, cwd });
  expect(unreviewed.pending.some(p => p.includes("list.md"))).toBe(true);
  expect(unreviewed.pending.some(p => p.includes("guide-fee"))).toBe(false);

  // Flow 2 WITH independent reviewer re-verifying list-count on list.md@v2 -> clears list-count while unpathed pdf-content-13 stays pending until re-checked!
  const f2Reviewer = makeEnv({
    id: "f2-r", mandateId: "m2", fromRole: "reviewer", verdict: "ready",
    artifacts: [{ path: "list.md", role: "inspected", ...listV2 }],
    verificationScope: {
      checked: ["list-count"],
      checks: [{ id: "list-count", label: "List count check", status: "passed", artifactPath: "list.md", artifactSha256: listV2.sha256 }],
    },
  });
  const reviewed = aggregatePendingVerification([f2Worker, f2Reviewer], { inheritedChecks: explicit!.inheritedChecks, cwd });
  expect(reviewed.pending.some(p => p.includes("list-count"))).toBe(false);
  expect(reviewed.pending.some(p => p.includes("pdf-content-13"))).toBe(true);
});

test("context hook expands current project waiting receipts and never hydrates foreign projects", () => {
  const prevHome = process.env.OMP_ENHANCE_HOME;
  const fakeHome = makeDir("p75-ctx-home-");
  const originCwd = makeDir("p75-ctx-origin-");
  const targetCwd = makeDir("p75-ctx-target-");
  process.env.OMP_ENHANCE_HOME = fakeHome;
  cleanup.push(() => { if (prevHome === undefined) delete process.env.OMP_ENHANCE_HOME; else process.env.OMP_ENHANCE_HOME = prevHome; });

  mkdirSync(path.join(fakeHome, ".omp", "enhance"), { recursive: true });
  writeFileSync(path.join(fakeHome, ".omp", "enhance", "hub-projects.json"), JSON.stringify({ [originCwd]: [targetCwd] }));
  const seedWaiting = (dir: string, flowId: string, reportText: string) => {
    const store = new EnhanceStore(path.join(dir, ".omp-enhance/state.sqlite"));
    const m = store.upsertMandate({ goal: "Ask", flowId });
    store.saveFlowCheckpoint({
      flowId, mandateId: m.id, goal: m.goal, cwd: dir, roleChain: ["worker"], status: "waiting_input",
      currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
      originSessionId: "sess-cold",
      snapshotJson: JSON.stringify({ flowId, mandateId: m.id, goal: m.goal, roleChain: ["worker"], status: "waiting_input", stages: [], entries: [] }),
      updatedAt: new Date().toISOString(),
    }, {
      settlementOutbox: {
        settlementKey: `${flowId}:waiting_input:1`,
        reportText,
        recipientSessionIds: ["sess-cold"],
      },
    });
    store.close();
  };
  seedWaiting(originCwd, "f-local", "LOCAL QUESTION: Ship option A or B?");
  seedWaiting(targetCwd, "f-cross", "FOREIGN QUESTION: Must not bleed!");

  const hooks = new Map<string, Array<(...a: any[]) => any>>();
  const pi = {
    cwd: originCwd,
    on: (ev: string, fn: (...a: any[]) => any) => { hooks.set(ev, [...(hooks.get(ev) ?? []), fn]); },
    registerCommand: () => {},
    registerTool: () => {},
    sendMessage: () => true,
  };
  ompEnhance(pi, { globalRolesDir: path.join(fakeHome, "roles"), pluginLockPath: path.join(fakeHome, "lock.json") });
  const ctx = { cwd: originCwd, sessionManager: { getSessionId: () => "sess-cold" } };
  cleanup.push(() => { for (const fn of hooks.get("session_shutdown") ?? []) fn({}, ctx); });

  const localId = settlementEventId({ cwd: originCwd }, "sess-cold", "f-local", "f-local:waiting_input:1");
  const foreignId = settlementEventId({ cwd: targetCwd }, "sess-cold", "f-cross", "f-cross:waiting_input:1");
  const contextHook = hooks.get("context")![0]!;
  const projectedLocal = contextHook({
    messages: [{ role: "custom", customType: "omp-enhance-flow-event", content: waitingReceiptText(localId), details: { eventIds: [localId] } }],
  }, ctx);
  expect(projectedLocal?.messages?.[0]?.content).toBe("LOCAL QUESTION: Ship option A or B?");
  const projectedForeign = contextHook({
    messages: [{ role: "custom", customType: "omp-enhance-flow-event", content: waitingReceiptText(foreignId), details: { eventIds: [foreignId] } }],
  }, ctx);
  expect(projectedForeign?.messages?.[0]?.content ?? waitingReceiptText(foreignId)).not.toContain("FOREIGN QUESTION");
});

test("single outcome projection unifies UI and OMP status/pending/priority and blocks non-independent self-clear of independent_verify", () => {
  const cwd = makeDir("p75-ssot-");
  const filePath = path.join(cwd, "plan.md");
  writeFileSync(filePath, "plan v2\n");
  const snapV2 = snapshotSinglePathSync(filePath)!;

  const inherited: VerificationCheckItem[] = [{
    id: "independent_verify", label: "独立复核 (verifier)", status: "pending",
    artifactPath: "plan.md", artifactSha256: snapV2.sha256, verifierId: "verifier",
    detail: "stale: artifact changed prior to this turn",
  }];
  // Non-independent worker did NOT mutate plan.md in this turn (role="inspected") yet tries to self-clear independent_verify.
  const workerEnv = makeEnv({
    id: "w-self", mandateId: "m-ssot", fromRole: "worker", verdict: "ready",
    artifacts: [{ path: "plan.md", role: "inspected", ...snapV2 }],
    verificationScope: {
      checked: ["independent_verify"],
      checks: [{ id: "independent_verify", status: "passed", artifactPath: "plan.md" }],
    },
  });
  const snap: FlowRoomSnapshot = {
    flowId: "f-ssot", mandateId: "m-ssot", goal: "Check SSOT", cwd, roleChain: ["worker"],
    status: "completed", startedAt: null, endedAt: null, activeStageId: null, entries: [],
    inheritedVerificationChecks: inherited,
    stages: [{
      stageId: "step-1-r0-worker", roleId: "worker", roleName: "worker", round: 0, modelLabel: "test-model",
      status: "ready", calls: [], startedAt: workerEnv.createdAt, endedAt: workerEnv.createdAt,
      activeTool: null, assistantText: "", hostError: null, notes: [], envelope: workerEnv,
    }],
  };

  const proj = projectFlowVerification({ status: "completed", envelopes: [workerEnv], inheritedChecks: inherited, cwd });
  const uiPending = snapshotPendingItems(snap);
  const summary = toFlowSummary(cwd, snap, false);
  const decorated = decorateFlowDeliveryPayload({ status: "completed", cwd, stages: snap.stages, finalEnvelope: workerEnv, inheritedVerificationChecks: inherited });

  expect(proj.pending.length).toBeGreaterThan(0);
  expect(uiPending).toEqual(proj.pending);
  expect(summary.pendingVerification).toEqual(proj.pending);
  expect((decorated as any).pendingVerification).toEqual(proj.pending);
  expect(taskPriorityRank(snap, uiPending.length)).toBe(flowStatusPriorityRank({ status: "completed", pendingCount: uiPending.length }));
});
