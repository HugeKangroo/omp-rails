import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ompEnhance from "../../src/entry.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { snapshotWorkspace } from "../../src/core/fs.ts";
import { FlowRoomManager, openFlowRoomOverlay, type FlowMonitorTarget } from "../../src/ui/flow-room.ts";
import { decodeTerminalInput } from "../../src/ui/keymap.ts";
import { stripAnsi } from "../../src/ui/kit.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `omp-phase82-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createHarness(cwd: string, runnerFactory?: (pi: any, ctx: any) => any) {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const composerKeyHandlers: Array<(key: any) => boolean> = [];
  const emitted: string[] = [];
  const notices: Array<{ msg: string; level?: string }> = [];
  let idle = true;
  let lastAssistant: any = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] };
  let retryMatches = (key: any, action: string) => action === "app.retry" && (key?.id === "f5" || key?.id === "alt+r");

  const pi: any = {
    cwd,
    on(event: string, fn: any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand(name: string, cmd: any) { commands.set(name, cmd); },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    sendMessage(msg: any) { emitted.push(typeof msg?.content === "string" ? msg.content : JSON.stringify(msg)); },
    getAllTools: () => [{ name: "read" }, { name: "bash" }],
    getActiveTools: () => ["read", "bash"],
    setActiveTools: async () => {},
  };

  ompEnhance(pi, {
    globalRolesDir: makeTempDir("roles"),
    ...(runnerFactory ? { runnerFactory } : {}),
  });

  const ctx: any = {
    cwd,
    hasUI: true,
    isProjectTrusted: true,
    isIdle: () => idle,
    getLastAssistantMessage: () => lastAssistant,
    keybindings: { matches: (key: any, action: string) => retryMatches(key, action) },
    sessionManager: {
      getSessionId: () => "sess-phase82",
      getBranch: () => [{ type: "message", message: lastAssistant }],
    },
    ui: {
      notify: (msg: string, level?: string) => { notices.push({ msg, level }); },
      setStatus: () => {},
      setWidget: () => {},
      composer: {
        addKeyHandler(fn: (key: any) => boolean) {
          composerKeyHandlers.push(fn);
          return () => {
            const idx = composerKeyHandlers.indexOf(fn);
            if (idx >= 0) composerKeyHandlers.splice(idx, 1);
          };
        },
      },
    },
  };

  const emit = async (event: string, payload: any) => {
    let last: any;
    for (const fn of handlers.get(event) ?? []) {
      const res = await fn(payload, ctx);
      if (res !== undefined) last = res;
    }
    return last;
  };

  return {
    pi, ctx, handlers, commands, tools, composerKeyHandlers, emitted, notices, emit,
    setIdle: (v: boolean) => { idle = v; },
    setLastAssistant: (m: any) => { lastAssistant = m; },
    setRetryMatcher: (fn: (key: any, action: string) => boolean) => { retryMatches = fn; },
  };
}

describe("Phase 82 — Fullscreen /flow, /pause checkpoint pause, and F5 unified resume", () => {
  test("decodes F1-F12 terminal escape sequences including xterm/Linux F5 and Shift+F5", () => {
    const f5 = decodeTerminalInput("\x1b[15~");
    expect(f5?.kind).toBe("key");
    if (f5?.kind === "key") expect(f5.canonicalId).toBe("f5");

    const linuxF5 = decodeTerminalInput("\x1b[[E");
    expect(linuxF5?.kind).toBe("key");
    if (linuxF5?.kind === "key") expect(linuxF5.canonicalId).toBe("f5");

    const shiftF5 = decodeTerminalInput("\x1b[15;2~");
    expect(shiftF5?.kind).toBe("key");
    if (shiftF5?.kind === "key") expect(shiftF5.canonicalId).toBe("shift+f5");

    const f6 = decodeTerminalInput("\x1b[17~");
    expect(f6?.kind).toBe("key");
    if (f6?.kind === "key") expect(f6.canonicalId).toBe("f6");
  });

  test("/flow opens as fullscreen standalone alternate-screen overlay and fills tui.size().rows", async () => {
    const cwd = makeTempDir("fullscreen");
    const room = new FlowRoomManager(undefined, undefined, cwd);
    room.beginFlow({ flowId: "flw_full_1", goal: "全屏任务台验证", roleChain: ["dev"] });
    let capturedOptions: any;
    let renderedLines: string[] = [];
    let drawerLines: string[] = [];

    await openFlowRoomOverlay({
      ctx: {
        cwd,
        hasUI: true,
        ui: {
          async custom(factory: any, options?: any) {
            capturedOptions = options;
            await new Promise<void>((resolve) => {
              const comp = factory({ requestRender() {}, size: () => ({ columns: 120, rows: 46 }) }, {}, null, () => resolve());
              renderedLines = comp.render(120);
              comp.handleInput("\r"); // enter detail
              comp.handleInput("a");  // open drawer
              setTimeout(() => {
                drawerLines = comp.render(120);
                comp.handleInput("q");
              }, 10);
            });
          },
        },
      },
      targets: [{ cwd, room, getSnapshot: () => room.getSnapshot(), listSnapshots: () => [room.getSnapshot()] }],
      getActions: async () => ({
        lines: ["详情行 1", "详情行 2"],
        actions: [{ id: "diff", kind: "view", label: "查看变更 diff", detail: "diff detail", run: async () => "ok" }],
      }),
    });

    room.dispose();
    expect(capturedOptions).toEqual({ overlay: true, fullscreen: true, mouse: "off" });
    expect(renderedLines.length).toBe(46);
    expect(renderedLines.every((l) => Bun.stringWidth(l) === 120)).toBe(true);
    expect(drawerLines.length).toBeGreaterThan(30);
    expect(drawerLines.every((l) => Bun.stringWidth(l) === 120)).toBe(true);
  });

  test("/flow supports in-page p pause, F5 resume, custom app.retry remap, and blocks F5 on waiting_input", async () => {
    const cwd = makeTempDir("inpage-ctrl");
    const room = new FlowRoomManager(undefined, undefined, cwd);
    const pausedCalls: string[] = [];
    const resumedCalls: Array<{ id: string; ver?: number }> = [];
    const runningSnap: any = {
      flowId: "flw_run", goal: "运行中任务", roleChain: ["dev"], status: "running",
      startedAt: new Date().toISOString(), endedAt: null, activeStageId: null, entries: [], stages: [],
    };
    const pausedSnap: any = {
      flowId: "flw_paused", goal: "已暂停任务", roleChain: ["dev"], status: "interrupted", checkpointVersion: 7,
      startedAt: new Date().toISOString(), endedAt: null, activeStageId: null, entries: [], stages: [],
    };
    const waitingSnap: any = {
      flowId: "flw_wait", goal: "待拍板任务", roleChain: ["dev"], status: "waiting_input", checkpointVersion: 3,
      startedAt: new Date().toISOString(), endedAt: null, activeStageId: null, entries: [], stages: [],
      questionsForUser: ["是否允许修改受保护文件？"],
    };

    const target: FlowMonitorTarget = {
      cwd,
      room,
      listSnapshots: () => [waitingSnap, runningSnap, pausedSnap],
      pauseActive: async (_ctx, id) => { pausedCalls.push(id); return { paused: true }; },
      resumeFlow: async (_ctx, id, ver) => { resumedCalls.push({ id, ver }); return { resumed: true, message: `▶ 已续跑 ${id}` }; },
    };

    let waitFrame = "", runFrame = "", pausedFrame = "";
    const kb = {
      keysFor: (action: string) => action === "app.retry" ? ["f6"] : [],
      matchesId: (key: string, action: string) => action === "app.retry" && key === "f6",
    };

    await openFlowRoomOverlay({
      ctx: {
        cwd,
        hasUI: true,
        ui: {
          async custom(factory: any) {
            await new Promise<void>((resolve) => {
              const comp = factory({ requestRender() {} }, {}, kb, () => resolve());
              // Item 0 is waiting_input (highest priority): F6 (remapped app.retry) must NOT resume, must explain main chat reply
              comp.handleInput("\x1b[17~");
              waitFrame = stripAnsi(comp.render(108).join("\n"));

              // Move to running task: footer shows p 暂停, pressing p calls pauseActive
              comp.handleInput("j");
              runFrame = stripAnsi(comp.render(108).join("\n"));
              comp.handleInput("p");

              // Move to interrupted task: footer shows f6 续跑, F5 ignored due to remap, F6 triggers resumeFlow
              comp.handleInput("j");
              pausedFrame = stripAnsi(comp.render(108).join("\n"));
              comp.handleInput("\x1b[15~"); // F5 ignored under remap
              comp.handleInput("\x1b[17~"); // F6 matches remapped app.retry
              setTimeout(() => comp.handleInput("q"), 15);
            });
          },
        },
      },
      targets: [target],
    });
    room.dispose();

    expect(waitFrame).toContain("该任务正等你拍板，请按 Esc 回主会话回复");
    expect(waitFrame).not.toContain("f6 续跑");
    expect(runFrame).toContain("p 暂停");
    expect(pausedFrame).toContain("f6 续跑");
    expect(pausedCalls).toEqual(["flw_run"]);
    expect(resumedCalls).toEqual([{ id: "flw_paused", ver: 7 }]);
  });

  test("main-session /pause passes through when idle, pauses running Flow when active, and supports --freeze escape hatch", async () => {
    const cwd = makeTempDir("slash-pause");
    let releaseStage!: () => void;
    const stageBlocked = new Promise<void>((r) => { releaseStage = r; });

    const h = createHarness(cwd, () => ({
      async runRoleTurn({ signal }: any) {
        await Promise.race([
          stageBlocked,
          new Promise<void>((resolve) => {
            if (signal?.aborted) return resolve();
            signal?.addEventListener("abort", () => resolve(), { once: true });
          }),
        ]);
        return { envelope: null, observedCalls: [], assistantText: "", usage: null, cancelledByUser: Boolean(signal?.aborted) };
      },
    }));

    await h.emit("session_start", {});

    // 1. No running Flow -> /pause passes straight through (returns undefined synchronously)
    const idleResult = h.handlers.get("input")?.[0]?.({ text: "/pause" }, h.ctx);
    expect(idleResult).toBeUndefined();

    // 2. Start a background Flow via enhance_flow_start tool
    const coord = h.commands.get("coord");
    await coord.handler("on", h.ctx);
    const flowTool = h.tools.get("enhance_flow_start");
    const started: any = await flowTool.execute("tc-1", {
      goal: "测试 /pause 落盘暂停",
      roles: ["dev"],
      wait: false,
    }, undefined, undefined, h.ctx);
    const startData = JSON.parse(started.content[0].text);
    expect(startData.started).toBe(true);
    await Bun.sleep(40);

    // 3. /pause --freeze passes straight through to OMP native freeze screen even while Flow is running
    const freezeEscape = h.handlers.get("input")?.[0]?.({ text: "/pause --freeze" }, h.ctx);
    expect(freezeEscape).toBeUndefined();

    // 4. Plain /pause intercepts, pauses the running Flow to resumable checkpoint, and returns { handled: true }
    const pauseResult = await h.emit("input", { text: "/pause" });
    expect(pauseResult).toEqual({ handled: true });
    expect(h.emitted.some((m) => m.includes("已暂停后台任务") && m.includes(startData.flowId) && m.includes("F5"))).toBe(true);

    // Verify status is interrupted (resumable)
    const statusTool = h.tools.get("enhance_flow_status");
    const statusRes: any = await statusTool.execute("tc-2", { flowId: startData.flowId }, undefined, undefined, h.ctx);
    const statusData = JSON.parse(statusRes.content[0].text);
    expect(statusData.status).toBe("interrupted");
    expect(statusData.resumable).toBe(true);

    releaseStage();
    await h.emit("session_shutdown", {});
  });

  test("main-session F5 defers to OMP native retry when idle or turn failed, blocks waiting_input, and resumes interrupted Flow", async () => {
    const cwd = makeTempDir("f5-resume");
    writeFileSync(path.join(cwd, "README.md"), "# test\n", "utf8");
    let runCount = 0;
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((r) => { releaseFirst = r; });

    const h = createHarness(cwd, () => ({
      async runRoleTurn(stepCtx: any) {
        runCount += 1;
        if (runCount === 1) {
          await Promise.race([
            firstBlocked,
            new Promise<void>((resolve) => {
              if (stepCtx.signal?.aborted) return resolve();
              stepCtx.signal?.addEventListener("abort", () => resolve(), { once: true });
            }),
          ]);
          return { envelope: null, observedCalls: [], assistantText: "", usage: null, cancelledByUser: Boolean(stepCtx.signal?.aborted) };
        }
        const calls = [{ toolCallId: "tc-read-1", toolName: "read", summary: "read README.md", isError: false, touchedPaths: ["README.md"], timestamp: new Date().toISOString() }];
        const snap = snapshotWorkspace(stepCtx.cwd);
        const envelope = createAndVerifyHandoff({
          store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
          sessionId: "sess-phase82", flowId: stepCtx.flowId ?? null, nodeId: stepCtx.nodeId,
          toTarget: stepCtx.toTarget, verdict: "ready", summary: "ok",
          verifiedFacts: [{ claim: "checked README.md", evidenceRef: "README.md:1" }],
          baselineSnapshot: stepCtx.beforeSnapshot ?? snap, afterSnapshot: snap, observedCalls: calls,
        });
        return { envelope, observedCalls: calls, assistantText: "finished", usage: null };
      },
    }));

    await h.emit("session_start", {});
    expect(h.composerKeyHandlers.length).toBe(1);
    const fireKey = (key: any) => h.composerKeyHandlers[0]!(key);

    // 1. No resumable Flow -> F5 returns false (lets OMP native retry handle it)
    expect(fireKey({ id: "f5", kind: "press" })).toBe(false);

    // 2. Start & pause a Flow via /flow pause
    await h.commands.get("coord").handler("on", h.ctx);
    const flowTool = h.tools.get("enhance_flow_start");
    const started: any = await flowTool.execute("tc-start", {
      goal: "测试主会话 F5 续跑",
      roles: ["dev"],
      wait: false,
    }, undefined, undefined, h.ctx);
    const flowId = JSON.parse(started.content[0].text).flowId;
    await Bun.sleep(40);
    await h.commands.get("flow").handler(`pause ${flowId}`, h.ctx);
    expect(h.emitted.some((m) => m.includes("已暂停项目") && m.includes(flowId))).toBe(true);

    // 3. When host last assistant turn failed -> F5 MUST yield (return false) to OMP native retry!
    h.setLastAssistant({ role: "assistant", stopReason: "error", content: [] });
    expect(fireKey({ id: "f5", kind: "press" })).toBe(false);

    // 4. When host is streaming -> F5 MUST yield (return false)
    h.setLastAssistant({ role: "assistant", stopReason: "stop", content: [] });
    h.setIdle(false);
    expect(fireKey({ id: "f5", kind: "press" })).toBe(false);

    // 5. Host idle & healthy -> F5 consumes event (returns true) and resumes the interrupted Flow!
    h.setIdle(true);
    expect(fireKey({ id: "f5", kind: "press" })).toBe(true);
    await Bun.sleep(150);
    expect(h.notices.some((n) => n.msg.includes("已续跑后台任务") && n.msg.includes(flowId))).toBe(true);
    expect(runCount).toBeGreaterThanOrEqual(2);

    // 6. Session switch does not leak duplicate key handlers; shutdown disposes cleanly
    await h.emit("session_switch", {});
    expect(h.composerKeyHandlers.length).toBe(1);
    releaseFirst();
    await h.emit("session_shutdown", {});
    expect(h.composerKeyHandlers.length).toBe(0);
  });

  test("main-session F5 never bypasses a waiting_input human approval gate", async () => {
    const cwd = makeTempDir("f5-waiting");
    writeFileSync(path.join(cwd, "package.json"), "{}\n", "utf8");
    let runs = 0;
    const h = createHarness(cwd, () => ({
      async runRoleTurn(stepCtx: any) {
        runs += 1;
        const calls = [{ toolCallId: "tc-read-w", toolName: "read", summary: "read package.json", isError: false, touchedPaths: ["package.json"], timestamp: new Date().toISOString() }];
        const snap = snapshotWorkspace(stepCtx.cwd);
        const envelope = createAndVerifyHandoff({
          store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
          sessionId: "sess-phase82", flowId: stepCtx.flowId ?? null, nodeId: stepCtx.nodeId,
          toTarget: stepCtx.toTarget, verdict: "needs_input", summary: "等待确认方案",
          questionsForUser: ["选择方案 A 还是方案 B？"],
          baselineSnapshot: stepCtx.beforeSnapshot ?? snap, afterSnapshot: snap, observedCalls: calls,
        });
        return { envelope, observedCalls: calls, assistantText: "needs decision", usage: null };
      },
    }));

    await h.emit("session_start", {});
    await h.commands.get("coord").handler("on", h.ctx);
    const started: any = await h.tools.get("enhance_flow_start").execute("tc-w", {
      goal: "验证 F5 不绕过人工审批",
      roles: ["dev"],
      wait: false,
    }, undefined, undefined, h.ctx);
    const flowId = JSON.parse(started.content[0].text).flowId;
    await Bun.sleep(120);
    expect(runs).toBe(1);

    // Press F5 while waiting_input -> consumed with clear warning, MUST NOT resume!
    expect(h.composerKeyHandlers[0]!({ id: "f5", kind: "press" })).toBe(true);
    await Bun.sleep(60);
    expect(runs).toBe(1);
    expect(h.notices.some((n) => n.msg.includes(flowId) && n.msg.includes("主会话拍板"))).toBe(true);

    await h.emit("session_shutdown", {});
  });
});
