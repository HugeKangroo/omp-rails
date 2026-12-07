import { studioRoleWrites } from "../../src/omp/studio-settings.ts";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EnhanceStore } from "../../src/core/store.ts";
import ompEnhance from "../../src/entry.ts";
import { FlowRoomManager } from "../../src/flow/state.ts";
import { runWithSessionSupervisor } from "../../src/jobs/supervisor.ts";
import { formatFlowEventReport, toFlowSummary } from "../../src/omp/hub-helpers.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { inspectForegroundTurnEnd } from "../../src/omp/session-pool.ts";
import { discoverRoles } from "../../src/roles/loader.ts";
import { openFlowRoomOverlay, parseFlowOverlayInput, type FlowMonitorTarget } from "../../src/ui/flow-room.ts";
import { buildFlowHelpLines } from "../../src/ui/flow-cards.ts";
import { openRoleEditor } from "../../src/ui/role-studio.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `omp-enhance-p53-${prefix}-`));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("Phase 53: Host Advisor Continuation, Outbox Non-Blocking, Supervisor Re-Poll & /flow + Role Studio UX", () => {
  test("T1: catches Advisor continuation without before_agent_start, isolates foreground turn-end checks, and syncs live host tool drift", async () => {
    const cwd = makeTempDir("host-advisor");
    const handlers = new Map<string, Array<(ev: any, ctx: any) => Promise<any> | any>>();
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    let liveActiveTools = ["read", "grep", "web_search", "bash", "write"];
    let lastSystemPrompt = "";

    const pi: any = {
      cwd,
      on(ev: string, fn: any) { handlers.set(ev, [...(handlers.get(ev) ?? []), fn]); },
      registerTool(spec: any) { tools.set(spec.name, spec); },
      registerCommand(name: string, spec: any) { commands.set(name, spec); },
      registerMessageRenderer() {},
      sendMessage() {},
      getAllTools: () => [{ name: "read" }, { name: "grep" }, { name: "web_search" }, { name: "bash" }, { name: "write" }],
      getActiveTools: () => [...liveActiveTools],
      async setActiveTools(next: string[]) { liveActiveTools = [...next]; },
    };

    ompEnhance(pi, { builtinRolesDir: BUILTIN_ROLES_DIR, globalRolesDir: path.join(cwd, "none") });
    const branchMessages: any[] = [{ role: "user", content: "Start" }];
    const ctx: any = {
      cwd,
      hasUI: false,
      sessionManager: {
        getSessionId: () => "sess-real-advisor",
        getBranch: () => branchMessages,
      },
    };
    await commands.get("coord").handler("", ctx);

    // Seed a waiting_input flow so enhance_flow_control(cancel) hits real L3 gate
    const seedStore = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const mAdv = seedStore.upsertMandate({ goal: "Waiting flow", flowId: "flw-adv-l3" });
    seedStore.saveFlowCheckpoint({
      flowId: "flw-adv-l3", mandateId: mAdv.id, goal: mAdv.goal, cwd, roleChain: ["worker"],
      status: "waiting_input", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
      snapshotJson: JSON.stringify({ flowId: "flw-adv-l3", status: "waiting_input", goal: mAdv.goal, roleChain: ["worker"], entries: [] }),
      updatedAt: new Date().toISOString(),
    });
    seedStore.close();

    // 1a. Real host Advisor continuation: skips before_agent_start, emits message_end(advisor) + agent_start/turn_start!
    for (const fn of handlers.get("input") ?? []) await fn({ text: "Check progress" }, ctx);
    for (const fn of handlers.get("before_agent_start") ?? []) {
      const res = await fn({ systemPrompt: "BASE", messages: [...branchMessages] }, ctx);
      if (res?.systemPrompt) lastSystemPrompt = Array.isArray(res.systemPrompt) ? res.systemPrompt.join("\n") : String(res.systemPrompt);
    }
    expect(lastSystemPrompt).toContain("search=[web_search]");
    for (const fn of handlers.get("agent_end") ?? []) {
      await fn({ stopReason: "stop", messages: [{ role: "assistant", content: [{ type: "text", text: "Done" }], stopReason: "stop" }] }, ctx);
    }

    // Host injects Advisor message and fires agent_start/turn_start WITHOUT before_agent_start or input
    branchMessages.push({ role: "custom", customType: "advisor", content: "Cancel flow now" });
    for (const fn of handlers.get("message_end") ?? []) await fn({ message: { role: "custom", customType: "advisor", content: "Cancel flow now" } }, ctx);
    for (const fn of handlers.get("agent_start") ?? []) await fn({}, ctx);
    for (const fn of handlers.get("turn_start") ?? []) await fn({}, ctx);

    const advisorCancel = await tools.get("enhance_flow_control").execute(
      "tc-adv-cancel",
      { action: "cancel", flowId: "flw-adv-l3" },
      undefined,
      undefined,
      ctx,
    );
    expect(advisorCancel.isError).toBe(true);
    expect(JSON.stringify(advisorCancel)).toContain("advisor");

    // Next real human turn clears nonHumanTurnOrigin and observes shrunk live host tools!
    branchMessages.push({ role: "user", content: "Human follow-up" });
    liveActiveTools = ["read", "enhance_mandate", "enhance_flow_start", "enhance_flow_status", "enhance_flow_steer", "enhance_flow_control", "enhance_job"];
    for (const fn of handlers.get("input") ?? []) await fn({ text: "Human follow-up" }, ctx);
    for (const fn of handlers.get("before_agent_start") ?? []) {
      const res = await fn({ systemPrompt: "BASE", messages: [...branchMessages] }, ctx);
      if (res?.systemPrompt) lastSystemPrompt = Array.isArray(res.systemPrompt) ? res.systemPrompt.join("\n") : String(res.systemPrompt);
    }
    expect(lastSystemPrompt).toContain("search=[none]");

    const humanCancel = await tools.get("enhance_flow_control").execute(
      "tc-human-cancel",
      { action: "cancel", flowId: "flw-adv-l3" },
      undefined,
      undefined,
      ctx,
    );
    expect(humanCancel.isError).toBeUndefined();

    // 1b. inspectForegroundTurnEnd: ignores historical length-truncated turn before last user message,
    //     ignores mid-auto-retry developer tail, and never mentions broken F5 guidance
    const cleanAfterOldTrunc = inspectForegroundTurnEnd({
      messages: [
        { role: "user", content: "Old turn" },
        { role: "assistant", stopReason: "length", content: [{ type: "text", text: "truncated old" }] },
        { role: "user", content: "New turn" },
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Complete new answer." }] },
      ],
    });
    expect(cleanAfterOldTrunc.truncatedLength).toBe(false);
    expect(cleanAfterOldTrunc.notice).toBeUndefined();

    const midAutoRetry = inspectForegroundTurnEnd({
      messages: [
        { role: "user", content: "Do work" },
        { role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "hmm" }] },
        { role: "developer", content: "Auto-retrying empty response..." },
      ],
    });
    expect(midAutoRetry.emptyThinkingOnly).toBe(false);

    const trueEmptyThinking = inspectForegroundTurnEnd({
      messages: [
        { role: "user", content: "Do work" },
        { role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "only thought" }] },
      ],
    });
    expect(trueEmptyThinking.emptyThinkingOnly).toBe(true);
    expect(trueEmptyThinking.notice).toBeDefined();
    expect(trueEmptyThinking.notice).not.toContain("F5");
  });

  test("T2: non-blocking outbox fails fast under SQLite lock and retries on unlock; supervisor re-checks live pulse before abort", async () => {
    const cwd = makeTempDir("outbox-lock");
    const dbPath = path.join(cwd, ".omp-enhance", "state.sqlite");
    const store = new EnhanceStore(dbPath);
    const sent: any[] = [];
    let locker: Database | null = null;

    try {
      const mOut = store.upsertMandate({ goal: "Deliver", flowId: "flw-lock-1" });
      store.saveFlowCheckpoint({
        flowId: "flw-lock-1", mandateId: mOut.id, goal: mOut.goal, cwd, roleChain: ["worker"],
        status: "completed", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
        snapshotJson: JSON.stringify({ flowId: "flw-lock-1", status: "completed", goal: mOut.goal, roleChain: ["worker"], entries: [] }),
        updatedAt: new Date().toISOString(),
      });
      store.recordFlowSettlementOutbox("flw-lock-1", "flw-lock-1:completed:1", "[Flow Event · completed] Done", "sess-outbox");
      locker = new Database(dbPath);

      const pi: any = {
        cwd,
        sendMessage(msg: any) { sent.push(msg); },
      };
      const ctx: any = { cwd, hasUI: false, isIdle: () => true, sessionManager: { getSessionId: () => "sess-outbox" } };
      const hub = createWorkspaceHub(pi, {
        builtinRolesDir: BUILTIN_ROLES_DIR,
        globalRolesDir: path.join(cwd, "none"),
      });
      const ws = hub.getWorkspace(cwd, ctx);

      locker.exec("BEGIN IMMEDIATE");
      const t0 = performance.now();
      const claimedDuringLock = hub.replayUndeliveredSettlements(ctx, ws);
      const elapsedMs = performance.now() - t0;
      expect(claimedDuringLock).toBe(0);
      expect(elapsedMs).toBeLessThan(350); // Must NOT stall for 5000ms busy_timeout!

      locker.exec("COMMIT");
      // Scheduled fallback flush (250ms) automatically delivers the outbox event once unlocked!
      await Bun.sleep(400);
      expect(sent.length).toBe(1);
      hub.disposeAll();
    } finally {
      try { locker?.exec("ROLLBACK"); } catch {}
      try { locker?.close(); } catch {}
      store.close();
    }

    // Supervisor re-polls pulse before abort: downgrades stale abort when live calls advance & ignores recovered earlier errors
    const supRole = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "none"), builtinRolesDir: BUILTIN_ROLES_DIR }).get("supervisor")!;
    let callsCount = 1;
    let aborts = 0;
    const outcome = await runWithSessionSupervisor({
      supervisorRole: supRole,
      goal: "Run checks",
      initialDelayMs: 20,
      minIntervalMs: 15,
      maxIntervalMs: 50,
      getPulse: () => ({
        calls: callsCount,
        summary: callsCount === 1
          ? "bash test (error: transient); read src/a.ts (ok)"
          : "bash test (error: transient); read src/a.ts (ok); edit src/a.ts (ok)",
      }),
      inspector: {
        async evaluatePulse() {
          // While evaluator is thinking, worker makes real progress!
          callsCount += 1;
          return { action: "abort", reason: "looked stuck earlier", nextCheckSec: 5 };
        },
      },
      onAbort: async () => { aborts += 1; },
      run: async () => {
        await Bun.sleep(75);
        return "finished";
      },
    });
    expect(outcome.result).toBe("finished");
    expect(outcome.aborted).toBeNull();
    expect(aborts).toBe(0);
  });

  test("T3: /flow separates coordinator vs user questions, rejects Alt+Shift+Y, supports legacy Ctrl+N, scrolls 72-col detail, refreshes waiting tasks, and Role Studio preserves capabilities", async () => {
    // 3a. Mixed waiting_input report separates coordinator vs user questions
    const repDir = makeTempDir("report-mix");
    const repStore = new EnhanceStore(path.join(repDir, ".omp-enhance", "state.sqlite"));
    const repRoles = discoverRoles({ cwd: repDir, globalRolesDir: path.join(repDir, "none"), builtinRolesDir: BUILTIN_ROLES_DIR });
    try {
      const mMix = repStore.upsertMandate({ goal: "Mixed escalation", flowId: "flw-mix" });
      const fakeRoom = {
        getSnapshot: () => ({
          flowId: "flw-mix",
          cwd: repDir,
          goal: mMix.goal,
          status: "waiting_input",
          roleChain: ["worker"],
          startedAt: null,
          endedAt: null,
          updatedAt: null,
          activeStageId: null,
          entries: [],
          stages: [],
          graphSnapshot: {
            preset: "custom",
            waves: [["a", "b"]],
            nodes: [
              {
                nodeId: "a", kind: "role", role: "worker", waveIndex: 0, status: "waiting_input",
                workspace: "main", sessionResidency: "ephemeral", repairRound: 0, triedModels: [],
                escalationTarget: "user", questionsForUser: ["Pick color theme?"],
              },
              {
                nodeId: "b", kind: "role", role: "worker", waveIndex: 0, status: "waiting_input",
                workspace: "main", sessionResidency: "ephemeral", repairRound: 0, triedModels: [],
                escalationTarget: "coordinator", questionsForUser: ["Use existing module path?"],
              },
            ],
          },
        }),
        getPersistedMachineState: () => null,
      };
      const fakeWs = { cwd: repDir, room: fakeRoom, store: repStore, roles: repRoles } as any;
      const report = formatFlowEventReport({
        flowId: "flw-mix",
        mandate: mMix,
        roleChain: ["worker"],
        targetWs: fakeWs,
        originWs: fakeWs,
        ctx: {},
        result: {
          status: "waiting_input",
          cwd: repDir,
          steps: [],
          finalEnvelope: null,
          reason: "Waiting for mixed questions",
        },
      });
      expect(report).toContain('Questions for coordinator (escalationTarget="coordinator")');
      expect(report).toContain("Use existing module path?");
      expect(report).toContain("Questions for user:");
      expect(report).toContain("Pick color theme?");
    } finally {
      repStore.close();
    }

    const summaryCoordOnly = toFlowSummary("/tmp/proj", {
      flowId: "flw-coord-only",
      cwd: "/tmp/proj",
      goal: "Coord only",
      status: "waiting_input",
      roleChain: ["worker"],
      startedAt: null,
      endedAt: null,
      activeStageId: null,
      entries: [],
      stages: [],
      graphSnapshot: {
        preset: "linear",
        mergedRef: null,
        waves: [["worker"]],
        nodes: [{
          nodeId: "worker", title: "worker", kind: "role", role: "worker", dependsOn: [], waveIndex: 0, status: "waiting_input",
          workspace: "inherit", worktreePath: null, sessionResidency: "none", attempt: 1, repairRound: 0,
          currentModel: null, activeStageId: null, triedModels: [],
          escalationTarget: "coordinator", questionsForUser: ["Coord-only question?"],
        }],
      },
    }, true);
    expect(summaryCoordOnly.questionsForUser ?? []).toEqual([]);

    // 3b. Alt+Shift+Y rejected; legacy Ctrl+N (\x0e) follows rebind; unbound Enter hidden from help
    expect(parseFlowOverlayInput("\x1b[121;4u")).toBeNull();
    expect(parseFlowOverlayInput("\x1bY")).toBeNull();
    const rebindKb = {
      keysFor(action: string) {
        if (action === "tui.select.down") return ["ctrl+n"];
        if (action === "tui.select.confirm") return [];
        return [];
      },
      matchesId(id: string, action: string) { return action === "tui.select.down" && id === "ctrl+n"; },
    };
    expect(parseFlowOverlayInput("\x0e", rebindKb)).toEqual({ kind: "down" });
    expect(parseFlowOverlayInput("\r", rebindKb)).toBeNull();
    const helpText = buildFlowHelpLines("list", 90, rebindKb).join("\n");
    expect(helpText).not.toContain("Enter");

    // 3c. /flow overlay: specialist A dialogue starts on A, 72-col PageDown scrolls + question visible above 8 calls,
    //     external waiting change appears within two refresh periods, coordinator-only excluded from 等你拍板
    const cwd = makeTempDir("flow-ui-p53");
    const room = new FlowRoomManager(undefined, undefined, cwd);
    let snapshots: any[] = [
      {
        flowId: "flw-spec-focus",
        goal: "Multi-specialist",
        cwd,
        roleChain: ["planner", "worker"],
        status: "waiting_input",
        startedAt: new Date().toISOString(),
        endedAt: null,
        updatedAt: new Date().toISOString(),
        activeStageId: "stg-a",
        entries: [
          { id: "e1", side: "left", speaker: "planner", text: "Planner entry A", tone: "info", stageId: "stg-a", timestamp: new Date().toISOString() },
          { id: "e2", side: "left", speaker: "worker", text: "Worker entry B", tone: "info", stageId: "stg-b", timestamp: new Date().toISOString() },
        ],
        stages: [
          {
            stageId: "stg-a", roleId: "planner", roleName: "A", round: 1, modelLabel: "m", status: "needs_input",
            startedAt: new Date().toISOString(),
            calls: Array.from({ length: 8 }, (_, i) => ({ toolCallId: `c${i}`, toolName: "read", summary: `read f${i}.ts`, isError: false, touchedPaths: [`f${i}.ts`], timestamp: new Date().toISOString() })),
            notes: [],
            envelope: { verdict: "needs_input", summary: "Need choice", artifacts: [], questionsForUser: ["CRITICAL_Q_ABOVE_CALLS?"] },
          },
          {
            stageId: "stg-b", roleId: "worker", roleName: "B", round: 1, modelLabel: "m", status: "running",
            startedAt: new Date().toISOString(), calls: [], notes: [],
          },
        ],
        graphSnapshot: {
          preset: "linear",
          waves: [["planner"], ["worker"]],
          nodes: [
            { nodeId: "a", kind: "role", role: "planner", waveIndex: 0, status: "waiting_input", activeStageId: "stg-a", workspace: "main", sessionResidency: "ephemeral", repairRound: 0, triedModels: [], questionsForUser: ["CRITICAL_Q_ABOVE_CALLS?"] },
            { nodeId: "b", kind: "role", role: "worker", waveIndex: 1, status: "running", activeStageId: "stg-b", workspace: "main", sessionResidency: "ephemeral", repairRound: 0, triedModels: [] },
            { nodeId: "b-failed-dup", kind: "role", role: "worker", waveIndex: 1, status: "failed", workspace: "main", sessionResidency: "ephemeral", repairRound: 0, triedModels: [] },
          ],
        },
      },
      {
        flowId: "flw-coord-wait",
        goal: "Coord Wait Only",
        cwd,
        roleChain: ["worker"],
        status: "waiting_input",
        startedAt: new Date().toISOString(),
        endedAt: null,
        updatedAt: new Date().toISOString(),
        activeStageId: "stg-cw",
        entries: [],
        stages: [{
          stageId: "stg-cw", roleId: "worker", roleName: "W", round: 1, modelLabel: "m", status: "needs_input",
          startedAt: new Date().toISOString(), calls: [], notes: [],
          envelope: { verdict: "needs_input", escalationTarget: "coordinator", summary: "Ask coord", artifacts: [], questionsForUser: ["Internal?"] },
        }],
        graphSnapshot: {
          preset: "linear",
          waves: [["worker"]],
          nodes: [{ nodeId: "w", kind: "role", role: "worker", waveIndex: 0, status: "waiting_input", activeStageId: "stg-cw", workspace: "main", sessionResidency: "ephemeral", repairRound: 0, triedModels: [], escalationTarget: "coordinator", questionsForUser: ["Internal?"] }],
        },
      },
    ];

    const target: FlowMonitorTarget = { cwd, room, getSnapshot: () => snapshots[0], listSnapshots: () => snapshots };
    let listWide = "";
    let narrowBefore = "";
    let narrowAfter = "";
    let refreshedFrame = "";

    await openFlowRoomOverlay({
      ctx: {
        cwd,
        hasUI: true,
        ui: {
          async custom(factory: any) {
            await new Promise<void>(async (resolve) => {
              const comp = factory({ requestRender() {} }, {}, null, () => resolve());
              listWide = comp.render(110).join("\n");

              // Select specialist A (1st child of 1st task), Enter detail & press '2' -> starts on A, question visible on 72-col, PageDown scrolls!
              comp.handleInput("\x1b[B");
              comp.handleInput("\r");
              comp.handleInput("2");
              narrowBefore = comp.render(72).join("\n");
              comp.handleInput("\x1b[6~"); // PageDown
              narrowAfter = comp.render(72).join("\n");

              // Return to list, add external waiting snapshot while idle/waiting -> visible within 2 ticks (~850ms)
              comp.handleInput("\x1b");
              snapshots = [
                {
                  flowId: "flw-ext-wait2",
                  goal: "WAIT2_EXTERNAL",
                  cwd,
                  roleChain: ["reviewer"],
                  status: "waiting_input",
                  startedAt: new Date().toISOString(),
                  endedAt: null,
                  updatedAt: new Date().toISOString(),
                  activeStageId: null,
                  entries: [],
                  stages: [],
                },
                ...snapshots,
              ];
              await Bun.sleep(500);
              refreshedFrame = comp.render(100).join("\n");
              comp.handleInput("q");
            });
          },
        },
      },
      targets: [target],
    });

    expect(listWide).toContain("等你拍板 1"); // Coordinator-only wait excluded!
    expect(listWide).toContain("出错");       // b-failed-dup same-role failed node stays visible!
    expect(narrowBefore).toContain("A");
    expect(narrowBefore).toContain("CRITICAL_Q_ABOVE_CALLS?");
    expect(narrowAfter).not.toBe(narrowBefore);
    expect(refreshedFrame).toContain("WAIT2_EXTERNAL");

    // 3d. Role Studio: reviewer capability preview equals effective host tools ["grep", "read"] & toggle-twice + Enter = no conversion prompt
    const globalDir = makeTempDir("studio-p53");
    const confirmCalls: string[] = [];
    let toolPreview = "";
    let step = 0;
    await openRoleEditor("reviewer", {
      writes: studioRoleWrites,
      cwd,
      globalRolesDir: globalDir,
      builtinRolesDir: BUILTIN_ROLES_DIR,
      pi: { getAllTools: () => [{ name: "read" }, { name: "grep" }, { name: "write" }, { name: "bash" }] },
      ctx: {
        cwd,
        hasUI: true,
        ui: {
          notify() {},
          async confirm(t: string, m: string) { confirmCalls.push(`${t}\n${m}`); return true; },
          async select(_t: string, opts: string[]) {
            step += 1;
            if (step === 1) return opts.find((o) => o === "高级路径与工具设置");
            if (step === 2) return opts.find((o) => o.startsWith("可用工具列表:"));
            return "返回";
          },
          async custom(factory: any) {
            return await new Promise((resolve) => {
              const comp = factory({ requestRender() {} }, {}, null, (res: any) => resolve(res));
              toolPreview = comp.render(84).join("\n");
              comp.handleInput(" "); // toggle bash on
              comp.handleInput(" "); // toggle bash off (undo!)
              comp.handleInput("\r"); // Enter -> unchanged!
            });
          },
        },
      },
      getRoles: () => discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR }),
      refreshRoles: () => discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR }),
      getActiveRoleId: () => null,
      async activateRole() {},
    });
    expect(toolPreview).toContain("[✓] grep");
    expect(toolPreview).toContain("[✓] read");
    expect(toolPreview).toContain("[ ] bash");
    expect(toolPreview).toContain("[ ] write");
    expect(confirmCalls).toHaveLength(0);
    expect(existsSync(path.join(globalDir, "reviewer.yaml"))).toBe(false);
  });
});
