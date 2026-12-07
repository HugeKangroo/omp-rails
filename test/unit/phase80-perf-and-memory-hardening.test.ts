import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TurnTracker } from "../../src/core/policy.ts";
import { verifyReadRange } from "../../src/core/read-coverage.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { persistStageTranscript } from "../../src/core/transcript.ts";
import type { RoleSpec } from "../../src/core/types.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createInitialFlowState } from "../../src/flow/machine.ts";
import { handleResilienceRecovery } from "../../src/flow/machine-helpers.ts";
import { verifyMediaDeliverableSpec } from "../../src/flow/media-check.ts";
import { SessionTrackerRegistry } from "../../src/flow/tracker.ts";
import { collectAllWorkspaceFlowSummaries } from "../../src/omp/flow-delivery.ts";
import { FlowInputSyncCoordinator } from "../../src/omp/flow-input-sync.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { FlowSessionPool, type WarmSessionHandle } from "../../src/omp/session-pool.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";
import { discoverRoles } from "../../src/roles/loader.ts";
import { renderMultiProjectWidgetLines } from "../../src/ui/flow-cards.ts";
import type { FlowRoomSnapshot } from "../../src/flow/state.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function makeDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeWarmHandle(
  flowId: string,
  nodeId: string,
  cwd: string,
  role: RoleSpec,
  onDispose: () => void,
): WarmSessionHandle {
  const tracker = new TurnTracker();
  tracker.beginTurn(cwd);
  tracker.recordToolExecutionEnd(cwd, { toolCallId: "tc-1", toolName: "read", args: { path: "a.txt" }, output: "ok" });
  const bigSnap = new Map([["a.txt", { path: "a.txt", sha256: "abc", byteSize: 3, mtimeMs: 1 }]]);
  return {
    key: `${flowId}::${nodeId}`,
    flowId,
    nodeId,
    roleId: role.id,
    cwd,
    session: { dispose: async () => { onDispose(); } },
    modelLabel: "mock",
    visionCapable: false,
    disposed: false,
    turnRef: {
      current: {
        stepCtx: {
          cwd,
          role,
          mandate: { id: "m1", rev: 1, goal: "test", constraints: [], acceptance: [], status: "active", createdAt: "", updatedAt: "" },
          store: {} as any,
          epistemicItems: [],
          upstreamHandoff: null,
          round: 0,
          toTarget: "user",
          stageId: "s1",
          beforeSnapshot: bigSnap,
          beforeConfigSnapshot: bigSnap,
          conditioningPrompt: "A".repeat(2048),
          taskPrompt: "B".repeat(2048),
        },
        childTracker: tracker,
        baselineSnap: bigSnap,
        baselineConfigSnap: bigSnap,
        stageId: "s1",
        turnStartMessageIndex: 0,
        stageStartedJobIds: new Set(["j1"]),
        submittedEnvelope: {
          id: "h1", mandateId: "m1", mandateRev: 1, parentHandoffId: null, fromRole: role.id, toTarget: "user",
          verdict: "ready", summary: "done", artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null,
          observedUsage: null, createdAt: "",
        },
        boundaryViolations: [],
        touchActivity: () => {},
        triggerAbort: async () => {},
        activeConsultation: null,
        consultations: [{ targetRole: "vision", verdict: "ready", inspectedPaths: [], returnedAt: "" }],
        visionCapable: false,
      },
    },
  };
}

test("P1: FlowSessionPool bounds handles via LRU + TTL, scrubs heavy turn bindings on putWarm, and recovery disposes sessionGroup", async () => {
  const cwd = makeDir("omp-p80-pool-");
  const roles = discoverRoles({ cwd, builtinRolesDir: BUILTIN_ROLES_DIR, isProjectTrusted: true });
  const baseWorker = roles.get("worker")!;
  const worker: RoleSpec = {
    ...baseWorker,
    permissions: { ...baseWorker.permissions, protected: ["AGENTS.md"] },
  };
  const roleMap = new Map<string, RoleSpec>([...roles, [worker.id, worker]]);
  const disposed: string[] = [];
  const pool = new FlowSessionPool(undefined, undefined, { maxHandles: 2, idleTtlMs: 5_000 });
  cleanup.push(() => { void pool.disposeAll(); });

  const hA = makeWarmHandle("f1", "nA", cwd, worker, () => disposed.push("nA"));
  const hB = makeWarmHandle("f1", "nB", cwd, worker, () => disposed.push("nB"));
  const hC = makeWarmHandle("f1", "nC", cwd, worker, () => disposed.push("nC"));

  pool.putWarm(hA);
  // Heavy per-turn snapshots, tracker calls, envelopes, and prompts must be scrubbed immediately on putWarm.
  expect(hA.turnRef.current.baselineSnap).toBeNull();
  expect(hA.turnRef.current.baselineConfigSnap).toBeNull();
  expect(hA.turnRef.current.submittedEnvelope).toBeNull();
  expect(hA.turnRef.current.triggerAbort).toBeUndefined();
  expect(hA.turnRef.current.consultations).toEqual([]);
  expect(hA.turnRef.current.childTracker.getObservedCalls()).toEqual([]);
  expect(hA.turnRef.current.stepCtx.beforeSnapshot).toBeUndefined();
  expect(hA.turnRef.current.stepCtx.taskPrompt).toBe("");
  expect(hA.turnRef.current.stepCtx.cwd).toBe(cwd);

  const now = Date.now();
  hA.lastUsedMs = now - 1_000;
  pool.putWarm(hB);
  hB.lastUsedMs = now - 2_000; // Older than hA, but checked out -> must NOT be evicted!
  expect(pool.checkoutWarm("f1", "nB", cwd)).toBe(hB);

  pool.putWarm(hC);
  expect(pool.size()).toBe(2);
  expect(disposed).toEqual(["nA"]);
  expect(pool.getWarm("f1", "nA", cwd)).toBeNull();
  expect(pool.getWarm("f1", "nB", cwd)).toBe(hB);
  expect(pool.getWarm("f1", "nC", cwd)).toBe(hC);

  pool.releaseWarm("f1", "nB");
  const evicted = pool.evictExpired(Date.now() + 20_000);
  expect(evicted).toBe(2);
  expect(pool.size()).toBe(0);
  expect(disposed.sort()).toEqual(["nA", "nB", "nC"]);

  // Verify resilience recovery DISPOSE_SESSION targets spec.sessionGroup rather than raw nodeId.
  const spec = compileLinearChain([worker], "grouped recovery");
  spec.nodes[0]!.sessionGroup = "shared-worker-group";
  const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
  const st = createInitialFlowState({ flowId: "f-group", mandateId: "m-group", cwd, spec, validation, nowIso: "2026-12-07T00:00:00.000Z" });
  const rt = st.nodes[spec.nodes[0]!.id]!;
  rt.status = "running";
  rt.sessionResidency = "warm";
  rt.consecutiveNoProgressTurns = 2;
  const commands: any[] = [];
  handleResilienceRecovery(st, spec.nodes[0]!.id, "transient network error", false, undefined, commands, "2026-12-07T00:01:00.000Z", true);
  expect(commands.some((c) => c.type === "DISPOSE_SESSION" && c.nodeId === "shared-worker-group")).toBe(true);
});

test("P2: Turn-2 warm-resume invokes Turn-2 triggerAbort instead of stale Turn-1 closure", async () => {
  const cwd = makeDir("omp-p80-warm-abort-");
  writeFileSync(path.join(cwd, "AGENTS.md"), "# rules\n");
  writeFileSync(path.join(cwd, "note.txt"), "hello\n");
  const roles = discoverRoles({ cwd, builtinRolesDir: BUILTIN_ROLES_DIR, isProjectTrusted: true });
  const baseWorker = roles.get("worker")!;
  const worker: RoleSpec = {
    ...baseWorker,
    permissions: { ...baseWorker.permissions, protected: ["AGENTS.md"] },
  };
  const roleMap = new Map<string, RoleSpec>([...roles, [worker.id, worker]]);
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "enhance.db"));
  cleanup.push(() => store.close());
  const mandate = store.upsertMandate({ goal: "Update AGENTS.md and note.txt", constraints: [], acceptance: [] });

  let createSessionCalls = 0;
  let promptCalls = 0;
  let abortCalls = 0;
  const mockPi = {
    getAllTools: () => ["read", "write", "edit", "grep", "bash"],
    pi: {
      settings: {},
      createAgentSession: async (opts: any) => {
        createSessionCalls += 1;
        const handlers = new Map<string, Array<(ev: any) => any>>();
        for (const ext of opts.preloadedPreparedExtensions ?? []) {
          ext.factory?.({
            on: (name: string, fn: any) => handlers.set(name, [...(handlers.get(name) ?? []), fn]),
          });
        }
        const emit = (name: string, ev: any) => {
          for (const fn of handlers.get(name) ?? []) {
            const r = fn(ev);
            if (r?.block) return r;
          }
          return undefined;
        };
        return {
          session: {
            messages: [{ role: "assistant", usage: { input: 10, output: 5, cost: { total: 0.001 } } }],
            getLastAssistantText: () => "turn output",
            setActiveTools: async () => {},
            abort: async () => { abortCalls += 1; },
            dispose: async () => {},
            prompt: async () => {
              promptCalls += 1;
              // Both Turn 1 and Turn 2 attempt to write protected AGENTS.md, triggering breakpoint auth pause + triggerAbort!
              const blocked = emit("tool_call", { toolName: "write", input: { path: "AGENTS.md", content: `turn ${promptCalls}` } });
              expect(blocked?.block).toBe(true);
            },
          },
        };
      },
    },
  };

  const pool = new FlowSessionPool(mockPi, { cwd });
  cleanup.push(() => { void pool.disposeAll(); });
  const runner = createOmpRoleSessionRunner(mockPi, { cwd }, undefined, roleMap, 0, true);

  const baseCtx = {
    cwd,
    role: worker,
    mandate,
    store,
    epistemicItems: [],
    upstreamHandoff: null,
    round: 0,
    toTarget: "user",
    flowId: "flow-warm-abort",
    nodeId: "node-worker",
    sessionPool: pool,
    reuseSession: true,
    keepSessionWarm: true,
    conditioningPrompt: "",
    taskPrompt: "edit AGENTS.md",
  };

  // Turn 1: creates warm session, hits protected-path pause, aborts Turn 1 once.
  const r1 = await runner.runRoleTurn({ ...baseCtx, stageId: "stage-1" });
  expect(r1.authorizationRequest?.category).toBe("protected_path");
  expect(createSessionCalls).toBe(1);
  expect(abortCalls).toBe(1);
  expect(pool.hasWarm("flow-warm-abort", "node-worker")).toBe(true);

  // Turn 2: reuses the SAME warm session handle; hitting protected-path pause MUST abort Turn 2 too (abortCalls === 2)!
  const r2 = await runner.runRoleTurn({ ...baseCtx, stageId: "stage-2" });
  expect(r2.authorizationRequest?.category).toBe("protected_path");
  expect(createSessionCalls).toBe(1);
  expect(promptCalls).toBe(2);
  expect(abortCalls).toBe(2);
});

test("P3: persistStageTranscript truncates toolResult strings/arrays and strips raw base64 images", () => {
  const cwd = makeDir("omp-p80-transcript-");
  const rel = persistStageTranscript({
    projectCwd: cwd,
    flowId: "f-tr",
    stageId: "s-tr",
    roleId: "worker",
    modelLabel: "mock",
    execCwd: cwd,
    startedAt: "2026-12-07T00:00:00.000Z",
    endedAt: "2026-12-07T00:00:05.000Z",
    verdict: "ready",
    usage: null,
    assistantText: "done",
    observedCalls: [],
    messages: [
      { role: "toolResult", toolCallId: "c1", toolName: "bash", content: "X".repeat(20_000) },
      {
        role: "toolResult",
        toolCallId: "c2",
        toolName: "read",
        content: [
          { type: "text", text: "Y".repeat(15_000) },
          { type: "image", mimeType: "image/png", data: "A".repeat(60_000) },
        ],
      },
    ],
  });
  expect(rel).toBeTruthy();
  const raw = readFileSync(path.join(cwd, rel!), "utf8");
  expect(raw.length).toBeLessThan(12_000);
  expect(raw).not.toContain("A".repeat(100));
  const lines = raw.trim().split("\n").map((l) => JSON.parse(l));
  const m1 = lines.find((r) => r.kind === "message" && r.index === 0);
  const m2 = lines.find((r) => r.kind === "message" && r.index === 1);
  expect(m1.text).toContain("[truncated 16000 chars]");
  expect(m2.parts[0].text).toContain("[truncated 11000 chars]");
  expect(m2.parts[1]).toEqual({ type: "image", mimeType: "image/png", omittedBase64Chars: 60_000 });
});

test("P4: SessionTrackerRegistry caps sessions, inspectWavHeader reads headers without whole-file load, and verifyReadRange caps >16MB files", () => {
  const cwd = makeDir("omp-p80-io-");
  const reg = new SessionTrackerRegistry();
  const first = reg.get("sess-0");
  first.beginTurn(cwd);
  first.recordToolExecutionEnd(cwd, { toolCallId: "t0", toolName: "read", args: { path: "x" }, output: "ok" });
  expect(first.getObservedCalls()).toHaveLength(1);
  for (let i = 1; i < 24; i++) reg.get(`sess-${i}`);
  // Evicted oldest sessions down to cap 16 and reset evicted tracker.
  expect(first.getObservedCalls()).toEqual([]);
  const last = reg.get("sess-23");
  reg.delete("sess-23");
  expect(reg.get("sess-23")).not.toBe(last);

  // Build a valid 2-second 44100Hz stereo 16-bit PCM WAV (~352 KB) with minimal memory overhead.
  const wavPath = path.join(cwd, "sample.wav");
  const sampleRate = 44_100, channels = 2, bits = 16, byteRate = sampleRate * channels * (bits / 8);
  const dataBytes = byteRate * 2;
  const hdr = Buffer.alloc(44);
  hdr.write("RIFF", 0, "ascii");
  hdr.writeUInt32LE(36 + dataBytes, 4);
  hdr.write("WAVE", 8, "ascii");
  hdr.write("fmt ", 12, "ascii");
  hdr.writeUInt32LE(16, 16);
  hdr.writeUInt16LE(1, 20);
  hdr.writeUInt16LE(channels, 22);
  hdr.writeUInt32LE(sampleRate, 24);
  hdr.writeUInt32LE(byteRate, 28);
  hdr.writeUInt16LE(channels * (bits / 8), 32);
  hdr.writeUInt16LE(bits, 34);
  hdr.write("data", 36, "ascii");
  hdr.writeUInt32LE(dataBytes, 40);
  const fd = openSync(wavPath, "w");
  try {
    writeSync(fd, hdr);
    truncateSync(wavPath, 44 + dataBytes);
  } finally { closeSync(fd); }
  // Exact match passes; mismatched sample rate rejects cleanly.
  expect(() => verifyMediaDeliverableSpec(wavPath, "sample.wav", "2s 44100Hz 2ch", "wav spec")).not.toThrow();
  expect(() => verifyMediaDeliverableSpec(wavPath, "sample.wav", "2s 48000Hz 2ch", "wav spec")).toThrow(/44100Hz != expected 48000Hz/);

  // verifyReadRange succeeds on normal files and safely skips >16 MB files without reading them.
  const smallPath = path.join(cwd, "small.txt");
  const smallText = "line1\nline2\nline3\n";
  writeFileSync(smallPath, smallText);
  const smallSha = createHash("sha256").update(smallText).digest("hex");
  expect(verifyReadRange(smallPath, smallSha, Buffer.byteLength(smallText), smallText, {})).toEqual({ first: 1, last: 3, total: 3 });

  const hugePath = path.join(cwd, "huge.bin");
  writeFileSync(hugePath, "head\n");
  truncateSync(hugePath, 17 * 1024 * 1024);
  expect(verifyReadRange(hugePath, "0".repeat(64), 17 * 1024 * 1024, "head\n", {})).toBeUndefined();
});

test("P5: TurnTracker skips workspace scan on read-only enhance_job(list/tail), fast checkpoint save preserves steers, and SQLite uses indexes", () => {
  const cwd = makeDir("omp-p80-scan-db-");
  writeFileSync(path.join(cwd, "a.txt"), "one\n");
  const tracker = new TurnTracker();
  tracker.beginTurn(cwd);
  tracker.getBaselineSnapshot(cwd);
  let ruleAuditCalls = 0;
  tracker.onSnapshotRulesChanged = () => { ruleAuditCalls += 1; };

  // Delete a.txt out-of-band so any cursor.refresh() triggers onSnapshotRulesChanged!
  rmSync(path.join(cwd, "a.txt"));
  tracker.recordToolExecutionEnd(cwd, { toolCallId: "j-list", toolName: "enhance_job", args: { action: "list" }, output: "[]" });
  tracker.recordToolExecutionEnd(cwd, {
    toolCallId: "j-tail", toolName: "enhance_job", args: { action: "tail", jobId: "job-1" }, output: "still running...",
  });
  expect(ruleAuditCalls).toBe(0);

  // A mutating write/bash DOES refresh cursor and fires rule audit.
  tracker.recordToolExecutionEnd(cwd, { toolCallId: "b-1", toolName: "bash", args: { command: "true" }, output: "", exitCode: 0 });
  expect(ruleAuditCalls).toBe(1);

  const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "enhance.db"));
  cleanup.push(() => store.close());
  const mandate = store.upsertMandate({ goal: "Fast checkpoint test", constraints: [], acceptance: [] });
  const lease = store.acquireProjectFlowLease("f-fast", process.pid, null);
  const cp1 = store.saveFlowCheckpoint({
    flowId: "f-fast", mandateId: mandate.id, goal: mandate.goal, cwd, roleChain: ["worker"],
    status: "running", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 2,
    snapshotJson: JSON.stringify({ flowId: "f-fast", status: "running", entries: [], stages: [] }),
    graphSpecJson: "{}", machineStateJson: "{}", ownerPid: process.pid, leaseToken: lease.leaseToken,
    updatedAt: "2026-12-07T00:00:00.000Z",
  }, { expectedLeaseToken: lease.leaseToken });
  expect(cp1?.stateVersion).toBe(1);

  const appended = store.appendFlowSteer("f-fast", { text: "keep it short" });
  const cp2 = store.saveFlowCheckpoint({
    ...cp1!, userSteers: [appended], updatedAt: "2026-12-07T00:00:01.000Z",
  }, { expectedLeaseToken: lease.leaseToken });
  expect(cp2?.stateVersion).toBe(2);
  expect(cp2?.userSteers?.map((s) => s.text)).toEqual(["keep it short"]);
  expect(store.listFlowSteers("f-fast")).toHaveLength(1);

  // Verify SQLite uses covering indexes for listJobs(status) and listHandoffs(mandateId).
  const ro = new Database(store.dbPath, { readonly: true });
  cleanup.push(() => ro.close());
  const jobsPlan = ro.query("EXPLAIN QUERY PLAN SELECT * FROM jobs WHERE status = ? ORDER BY started_at DESC, rowid DESC LIMIT ?").all("running", 10)
    .map((r: any) => String(r.detail)).join(" ");
  const handoffsPlan = ro.query("EXPLAIN QUERY PLAN SELECT * FROM handoffs WHERE mandate_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(mandate.id, 10)
    .map((r: any) => String(r.detail)).join(" ");
  expect(jobsPlan).toContain("idx_jobs_status_started");
  expect(handoffsPlan).toContain("idx_handoffs_mandate_created");
});

test("P6: flow summaries cache invalidates on mandate/flow edits, widget snapshots once per target, and dead remote watcher stops cleanly", async () => {
  const cwd = makeDir("omp-p80-cache-");
  const hub = createWorkspaceHub({ getAllTools: () => ["read"] }, { builtinRolesDir: BUILTIN_ROLES_DIR });
  cleanup.push(() => { void hub.disposeAll(); });
  const ws = hub.getWorkspace(cwd);
  const m = ws.store.upsertMandate({ goal: "Summary cache test", constraints: [], acceptance: ["check a"] });
  ws.store.saveFlowCheckpoint({
    flowId: "f-sum", mandateId: m.id, goal: m.goal, cwd, roleChain: ["worker"],
    status: "waiting_input", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 2,
    snapshotJson: JSON.stringify({ flowId: "f-sum", mandateId: m.id, goal: m.goal, cwd, roleChain: ["worker"], status: "waiting_input", entries: [], stages: [] }),
    updatedAt: "2026-12-07T00:00:00.000Z",
  });

  let listCpCalls = 0;
  const origList = ws.store.listFlowCheckpoints.bind(ws.store);
  ws.store.listFlowCheckpoints = ((limit?: number) => {
    listCpCalls += 1;
    return origList(limit);
  }) as any;

  const s1 = collectAllWorkspaceFlowSummaries([ws]);
  const s2 = collectAllWorkspaceFlowSummaries([ws]);
  expect(s1).toHaveLength(1);
  expect(s2[0]?.flowId).toBe("f-sum");
  expect(listCpCalls).toBe(1); // Cache hit on 2nd call!

  // Revising the mandate invalidates the summary cache immediately.
  ws.store.reviseMandate({ mandateId: m.id, acceptance: ["check a", "check b"] });
  const s3 = collectAllWorkspaceFlowSummaries([ws]);
  expect(s3[0]?.flowId).toBe("f-sum");
  expect(listCpCalls).toBe(2);

  // Widget renders each active target with exactly ONE getSnapshot() call per frame.
  let snapReads = 0;
  const liveSnap: FlowRoomSnapshot = {
    flowId: "f-w", mandateId: m.id, goal: "widget goal", cwd, roleChain: ["worker"], status: "running",
    startedAt: "2026-12-07T00:00:00.000Z", endedAt: null, activeStageId: null, entries: [], stages: [],
  };
  const lines = renderMultiProjectWidgetLines([
    { cwd, room: ws.room, getSnapshot: () => { snapReads += 1; return liveSnap; } },
  ], 90);
  expect(lines.length).toBeGreaterThan(0);
  expect(snapReads).toBe(1);

  // watchRemoteFlowSettlement stops immediately when remote running PID is dead (no perpetual 200ms polling).
  ws.store.saveFlowCheckpoint({
    flowId: "f-dead-remote", mandateId: m.id, goal: m.goal, cwd, roleChain: ["worker"],
    status: "running", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 2,
    ownerPid: 999_999_999,
    snapshotJson: JSON.stringify({ flowId: "f-dead-remote", mandateId: m.id, goal: m.goal, cwd, roleChain: ["worker"], status: "running", entries: [], stages: [] }),
    updatedAt: "2026-12-07T00:00:00.000Z",
  });
  const sync = new FlowInputSyncCoordinator();
  cleanup.push(() => sync.disposeAll());
  let settledPayload: any = null;
  sync.watchRemoteFlowSettlement({
    ws,
    flowId: "f-dead-remote",
    sessionId: "sess-watch",
    minRev: 1,
    buildReport: () => ({ settlementKey: "dead-k1", report: "interrupted", mandateRev: 1 }),
    onSettled: (p) => { settledPayload = p; return true; },
  });
  await Bun.sleep(450);
  expect(settledPayload?.flowId).toBe("f-dead-remote");
});
