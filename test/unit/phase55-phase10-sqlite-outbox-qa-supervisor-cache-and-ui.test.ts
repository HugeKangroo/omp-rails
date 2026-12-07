import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { computeSnapshotFingerprint, snapshotWorkspace } from "../../src/core/fs.ts";
import { TurnTracker } from "../../src/core/policy.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { ObservedToolCall } from "../../src/core/types.ts";
import { FlowRoomManager } from "../../src/flow/state.ts";
import { runWithSessionSupervisor } from "../../src/jobs/supervisor.ts";
import { collectWorkspaceFlowSnapshots } from "../../src/omp/hub-helpers.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { inspectForegroundTurnEnd } from "../../src/omp/session-pool.ts";
import { discoverRoles } from "../../src/roles/loader.ts";
import { buildEntryStageDetailLines, renderChatBubbleLines } from "../../src/ui/flow-cards.ts";
import { describeToolCallPlain } from "../../src/ui/flow-formatters.ts";
import { openFlowRoomOverlay } from "../../src/ui/flow-room.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `omp-enhance-p55-${prefix}-`));
  tmpDirs.push(dir);
  return dir;
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function git(cwd: string, args: string[]): void {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("Phase 55 (Phase 10 Batch 2 & 3): SQLite WAL Init, Outbox Retry, QA Snapshot Parity, Supervisor & /flow UI Clarity", () => {
  test("T1: concurrent SQLite WAL first-init succeeds & outbox retry survives foreground turn end without blocking on writer lock", async () => {
    const cwd = makeTempDir("sqlite-outbox");
    const dbPath = path.join(cwd, ".omp-enhance", "state.sqlite");

    // 1a. Concurrent first-init across 4 independent EnhanceStore instances on a fresh DB
    const stores = Array.from({ length: 4 }, () => new EnhanceStore(dbPath));
    try {
      await Promise.all(stores.map((s, i) => Promise.resolve().then(() => {
        const m = s.upsertMandate({ goal: `goal-${i}`, flowId: `flw-${i}` });
        expect(m.id).toBeTruthy();
      })));
    } finally {
      for (const s of stores) s.close();
    }

    // 1b. Outbox end-before-retry & non-blocking watcher-flush
    const hubDir = makeTempDir("outbox-hub");
    const delivered: string[] = [];
    let busy = true;
    const pi: any = {
      cwd: hubDir,
      sendMessage(msg: any) {
        if (msg?.customType === "omp-enhance-flow-event") delivered.push(String(msg.content ?? ""));
      },
      sendUserMessage() {},
      registerMessageRenderer() {},
    };
    const hub = createWorkspaceHub(pi, { builtinRolesDir: BUILTIN_ROLES_DIR, globalRolesDir: path.join(hubDir, "none") });
    const ctx: any = {
      cwd: hubDir,
      hasUI: false,
      isIdle: () => !busy,
      sessionManager: { getSessionId: () => "sess-outbox" },
    };
    const ws = hub.getWorkspace(hubDir, ctx);
    const m = ws.store.upsertMandate({ goal: "Outbox test", flowId: "flw-outbox-1" });
    ws.store.saveFlowCheckpoint({
      flowId: "flw-outbox-1", mandateId: m.id, goal: m.goal, cwd: hubDir, roleChain: ["worker"],
      status: "completed", currentIndex: 1, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
      snapshotJson: JSON.stringify({ flowId: "flw-outbox-1", status: "completed", goal: m.goal, roleChain: ["worker"], entries: [] }),
      updatedAt: new Date().toISOString(),
    });
    ws.store.recordFlowSettlementOutbox("flw-outbox-1", "key-1", "[Flow Event · completed] flowId=flw-outbox-1", "sess-outbox");

    // Hold a brief SQLite write lock and confirm replayUndeliveredSettlements returns non-blocking (<500ms)
    const lockDb = new Database(path.join(hubDir, ".omp-enhance", "state.sqlite"));
    lockDb.exec("BEGIN IMMEDIATE");
    busy = false;
    const t0 = performance.now();
    hub.replayUndeliveredSettlements(ctx);
    const elapsedMs = performance.now() - t0;
    lockDb.exec("ROLLBACK");
    lockDb.close();
    expect(elapsedMs).toBeLessThan(800);

    // Trigger foreground turn end / wakeup flush before retry timer fires — must NOT clobber retry; delivery succeeds!
    hub.flushPendingWakeups(ctx);
    for (let i = 0; i < 30 && delivered.length === 0; i++) await Bun.sleep(40);
    expect(delivered.length).toBe(1);
    expect(delivered[0]).toContain("flw-outbox-1");
    hub.disposeAll();
  });

  test("T2: QA incremental TurnTracker snapshot matches snapshotWorkspace across dist/, initial commit & .gitignore edits", () => {
    const cwd = makeTempDir("qa-parity");
    git(cwd, ["init"]);
    git(cwd, ["config", "user.email", "test@example.com"]);
    git(cwd, ["config", "user.name", "Test"]);
    writeText(path.join(cwd, "src/app.ts"), "export const a = 1;\n");

    // Case 1: initial git commit (baseline HEAD = null -> committed SHA) + dist/ skipped dir
    const tracker1 = new TurnTracker();
    tracker1.beginTurn(cwd);
    writeText(path.join(cwd, "dist/bundle.js"), "console.log(1);\n");
    git(cwd, ["add", "src/app.ts"]);
    git(cwd, ["commit", "-m", "initial"]);
    writeText(path.join(cwd, "src/new.ts"), "export const b = 2;\n");
    const call1 = tracker1.recordToolExecutionEnd(cwd, {
      toolCallId: "b1", toolName: "bash", args: { command: "git commit" }, exitCode: 0, isError: false,
    });
    const actual1 = computeSnapshotFingerprint(snapshotWorkspace(cwd));
    expect(call1.testedTreeFingerprint).toBe(actual1);

    // Case 2: .gitignore updated during turn (adds *.tmp) and write/edit targets ignored path
    const tracker2 = new TurnTracker();
    tracker2.beginTurn(cwd);
    writeText(path.join(cwd, ".gitignore"), "*.tmp\n");
    writeText(path.join(cwd, "scratch.tmp"), "ignore me\n");
    writeText(path.join(cwd, "dist/out.js"), "skip me\n");
    tracker2.recordToolExecutionStart("write", { path: "scratch.tmp" }, "t1");
    tracker2.recordToolExecutionEnd(cwd, { toolCallId: "t1", toolName: "write", args: { path: "scratch.tmp" }, isError: false });
    tracker2.recordToolExecutionStart("write", { path: "dist/out.js" }, "t2");
    tracker2.recordToolExecutionEnd(cwd, { toolCallId: "t2", toolName: "write", args: { path: "dist/out.js" }, isError: false });
    const call2 = tracker2.recordToolExecutionEnd(cwd, {
      toolCallId: "b2", toolName: "bash", args: { command: "true" }, exitCode: 0, isError: false,
    });
    const actual2 = computeSnapshotFingerprint(snapshotWorkspace(cwd));
    expect(call2.testedTreeFingerprint).toBe(actual2);
  });

  test("T3: host auto-continue suppresses truncatedLength notice & supervisor ignores trailing pre-eval error when progress advances", async () => {
    // 3a. inspectForegroundTurnEnd
    const suppressed = inspectForegroundTurnEnd({
      willContinue: true,
      messages: [{ role: "assistant", stopReason: "length", content: [{ type: "text", text: "partial" }] }],
    });
    expect(suppressed.truncatedLength).toBe(false);

    const genuine = inspectForegroundTurnEnd({
      messages: [{ role: "assistant", stopReason: "length", content: [{ type: "text", text: "partial" }] }],
    });
    expect(genuine.truncatedLength).toBe(true);

    // 3b. Supervisor trailing old error must NOT block stale-abort downgrade when streamEvents advance during eval
    let aborts = 0;
    const calls = 1;
    let streamEvents = 10;
    let activeTool = { toolCallId: "test", name: "bash", startedMs: 20, elapsedSec: 5, lastActivitySecAgo: 1, summary: "npm test" };
    let resolveTurn!: () => void;
    const turnDone = new Promise<void>((r) => { resolveTurn = r; });

    const supDir = makeTempDir("sup-roles");
    const supRole = discoverRoles({ cwd: supDir, globalRolesDir: path.join(supDir, "none"), builtinRolesDir: BUILTIN_ROLES_DIR }).get("supervisor")!;
    await runWithSessionSupervisor({
      supervisorRole: supRole,
      goal: "Run verification",
      initialDelayMs: 15,
      minIntervalMs: 15,
      maxIntervalMs: 60,
      run: async () => { await turnDone; return "done"; },
      getPulse: () => ({
        calls,
        summary: "1. [ERROR] bash: transient old error",
        lastCompletedError: { toolCallId: "failed", name: "bash", endedMs: 10, summary: "transient old error" },
        activeTool,
        streamEvents,
        roleId: "worker",
      }),
      inspector: {
        async evaluatePulse() {
          // Stream & tool progress advance while supervisor evaluation is in flight; trailing error did NOT recur
          streamEvents += 8;
          activeTool = { toolCallId: "read", name: "read", startedMs: 5030, elapsedSec: 0, lastActivitySecAgo: 0, summary: "read result.log" };
          setTimeout(() => resolveTurn(), 25);
          return { action: "abort", reason: "looks stuck", nextCheckSec: 10 };
        },
      },
      onAbort: async () => { aborts += 1; },
    });
    expect(aborts).toBe(0);
  });

  test("T4: /flow UI fixes historical needs_input, @总秘书, not_executed tools, eviction pinning, project disambiguation & cursor stability", async () => {
    const cwd = makeTempDir("flow-ui");
    const db = path.join(cwd, ".omp-enhance", "state.sqlite");
    const writer = new EnhanceStore(db);
    const store = new EnhanceStore(db);
    const room = new FlowRoomManager(undefined, store, cwd);

    try {
      // 4a. @总秘书 target + not_executed tool call display
      const notExecCall: ObservedToolCall = {
        toolCallId: "tc-cut", toolName: "read", summary: "read sample.txt",
        isError: true, executionOutcome: "not_executed", touchedPaths: ["sample.txt"], timestamp: new Date().toISOString(),
      };
      const errCall: ObservedToolCall = {
        toolCallId: "tc-err", toolName: "read", summary: "read sample.txt",
        isError: true, executionOutcome: "error", touchedPaths: ["sample.txt"], timestamp: new Date().toISOString(),
      };
      expect(describeToolCallPlain(notExecCall)).toContain("未执行（输出截断）");
      expect(describeToolCallPlain(notExecCall)).not.toBe(describeToolCallPlain(errCall));

      const coordBubble = renderChatBubbleLines(
        { id: "e1", side: "left", speaker: "worker", target: "coordinator", badge: "? 待总秘书确认", tone: "info", text: "Need decision", timestamp: new Date().toISOString() },
        80,
      ).join("\n");
      expect(coordBubble).toContain("@总秘书");

      // 4b. Historical needs_input stage on completed flow shows 已答复 (never 等你拍板)
      const ts = new Date().toISOString();
      const completedSnap: any = {
        flowId: "flw-hist", cwd, goal: "Historical question flow", roleChain: ["worker"], status: "completed",
        startedAt: ts, endedAt: ts, updatedAt: ts, activeStageId: null,
        stages: [
          {
            stageId: "s1", roleId: "worker", roleName: "执行专员", round: 0, status: "needs_input", modelLabel: "m",
            startedAt: ts, endedAt: ts, activeTool: null, calls: [notExecCall], assistantText: "", notes: [],
            envelope: { id: "h1", mandateId: "m1", mandateRev: 1, parentHandoffId: null, fromRole: "worker", toTarget: "user", verdict: "needs_input", summary: "Ask", artifacts: [], verifiedFacts: [], openRisks: [], questionsForUser: ["WHICH COLOR?"], createdAt: ts },
          },
          {
            stageId: "s2", roleId: "worker", roleName: "执行专员", round: 0, status: "ready", modelLabel: "m",
            startedAt: ts, endedAt: ts, activeTool: null, calls: [], assistantText: "", notes: [],
            envelope: { id: "h2", mandateId: "m1", mandateRev: 1, parentHandoffId: "h1", fromRole: "worker", toTarget: "user", verdict: "ready", summary: "Done", artifacts: [], verifiedFacts: [], openRisks: [], createdAt: ts },
          },
        ],
        entries: [
          { id: "stage-s1", side: "left", speaker: "worker", target: "user", badge: "? 待你确认", tone: "warning", text: "Ask", stageId: "s1", timestamp: ts },
        ],
      };
      const histDetails = buildEntryStageDetailLines(completedSnap, completedSnap.entries[0], 80).join("\n");
      expect(histDetails).toContain("已答复");
      expect(histDetails).not.toContain("等你拍板");
      expect(histDetails).toContain("已执行 0 步 · 未执行 1 步");

      // 4c. 20-item eviction boundary pinning + search after eviction + same-name projects + unbound confirm + timeline/node stability
      const put = (id: string, status = "completed") => {
        const m = writer.upsertMandate({ goal: id, flowId: id });
        const now = new Date().toISOString();
        const snap = { flowId: id, mandateId: m.id, goal: id, cwd, roleChain: ["dev"], status, startedAt: now, endedAt: now, updatedAt: now, activeStageId: null, entries: [], stages: [] };
        writer.saveFlowCheckpoint({
          flowId: id, mandateId: m.id, goal: id, cwd, roleChain: ["dev"], status: status as any,
          currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
          snapshotJson: JSON.stringify(snap), updatedAt: now,
        });
      };
      put("FIRST");
      const ws = { cwd, room, store } as any;
      const target = { cwd, room, getSnapshot: () => collectWorkspaceFlowSnapshots(ws)[0]!, listSnapshots: () => collectWorkspaceFlowSnapshots(ws) };
      const runOverlay = (targets: any[], cb: (k: (...keys: string[]) => void, view: (w?: number) => string[]) => Promise<void> | void, kb: any = null) =>
        openFlowRoomOverlay({
          targets,
          ctx: {
            cwd,
            ui: {
              custom: async (f: any) => {
                const c = f({ requestRender() {} }, {}, kb, () => {});
                try { await cb((...keys) => keys.forEach((k) => c.handleInput(k)), (w = 112) => c.render(w)); }
                finally { c.dispose(); }
              },
            },
          },
        });

      await runOverlay([target], async (k, view) => {
        k("\r");
        expect(view()[0]).toContain("FIRST");
        for (let i = 2; i <= 22; i++) put(`TASK${i}`);
        await Bun.sleep(500);
        // Must remain pinned on FIRST instead of silently jumping to TASK*
        expect(view()[0]).toContain("FIRST");
        // Returning to list and searching FIRST finds it in SQLite beyond top-20
        k("\x1b", "/", "FIRST", "\r");
        expect(view().join("\n")).toContain("FIRST");
      });

      // Single-project view stays strictly scoped to primary project + Enter opens detail + unbound confirm footer
      const mkProj = (dir: string, id: string) => ({
        cwd: dir,
        room,
        listSnapshots: () => [{ ...completedSnap, cwd: dir, flowId: id, goal: "Same goal", status: "waiting_input", stages: [], entries: [] }],
      });
      await runOverlay([mkProj(`${cwd}/one/sample`, "a"), mkProj(`${cwd}/two/sample`, "b")], (k, view) => {
        const listScreen = view(72).join("\n");
        expect(listScreen).toContain("one/sample");
        expect(listScreen).not.toContain("two/sample");
        k("\r");
        expect(view(72)[0]).toContain("[one/sample]");
      });

      await runOverlay([mkProj(cwd, "k")], (_k, view) => {
        const footer = view().slice(-2).join("\n");
        expect(footer).not.toContain("Enter");
      }, { keysFor: () => [], matchesId: () => false });

      // Prepended timeline message & pending node -> running stage transition
      let live: any = {
        ...completedSnap, status: "running", activeStageId: "A",
        stages: [{ stageId: "A", nodeId: "A", roleId: "A", roleName: "A", round: 0, status: "running", modelLabel: "m", startedAt: ts, endedAt: null, activeTool: null, calls: [], assistantText: "", envelope: null, notes: [] }],
        entries: [{ id: "A", side: "left", tone: "info", speaker: "A", text: "A", stageId: "A", timestamp: ts }],
      };
      await runOverlay([{ cwd, room, listSnapshots: () => [live] }], async (k, view) => {
        k("j", "\r", "2");
        live = { ...live, entries: [{ id: "sup", side: "left", tone: "warning", speaker: "supervisor-note", text: "sup", timestamp: ts }, ...live.entries] };
        await Bun.sleep(480);
        expect(view().join("\n")).toContain("❯");
        expect(view().join("\n")).toContain("事件内容");
      });

      let nodeSnap: any = {
        ...completedSnap, status: "running", stages: [], entries: [],
        graphSnapshot: { preset: "custom", waves: [["A"]], nodes: [{ nodeId: "A", kind: "role", role: "dev", status: "pending", waveIndex: 0, repairRound: 0, triedModels: [] }] },
      };
      await runOverlay([{ cwd, room, listSnapshots: () => [nodeSnap] }], async (k, view) => {
        k("j", "\r");
        expect(view()[0]).toContain("开发专员");
        nodeSnap = {
          ...nodeSnap,
          stages: [{ stageId: "s1", nodeId: "A", roleId: "dev", roleName: "开发专员", round: 0, status: "running", modelLabel: "m", startedAt: ts, endedAt: null, activeTool: null, calls: [], assistantText: "", envelope: null, notes: [] }],
          graphSnapshot: { preset: "custom", waves: [["A"]], nodes: [{ nodeId: "A", kind: "role", role: "dev", status: "running", activeStageId: "s1", waveIndex: 0, repairRound: 0, triedModels: [] }] },
        };
        await Bun.sleep(480);
        expect(view()[0]).toContain("开发专员");
      });
    } finally {
      store.close();
      writer.close();
    }
  });
});
