import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_ENHANCE_SETTINGS } from "../../src/core/settings.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { ObservedToolCall } from "../../src/core/types.ts";
import ompEnhance from "../../src/entry.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleSessionRunner } from "../../src/flow/orchestrator.ts";
import { FlowRoomManager, type FlowRoomSnapshot } from "../../src/flow/state.ts";
import {
  buildFlowControlParameters,
  buildFlowStartParameters,
  buildFlowStatusParameters,
  buildFlowSteerParameters,
} from "../../src/omp/flow-schema.ts";
import { openFlowRoomOverlay } from "../../src/ui/flow-room.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const tmpDirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function createHarness(opts: { cwd: string; globalDir: string; lockPath: string; runner?: RoleSessionRunner }) {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const messages: Array<{ msg: any; opts: any }> = [];
  const pi = {
    cwd: opts.cwd,
    on(ev: string, fn: (...args: any[]) => any) { handlers.set(ev, [...(handlers.get(ev) ?? []), fn]); },
    registerTool(spec: any) { tools.set(spec.name, spec); },
    registerCommand(name: string, spec: any) { commands.set(name, spec); },
    registerMessageRenderer() {},
    sendMessage(msg: any, o: any) { messages.push({ msg, opts: o }); },
    getAllTools: () => [{ name: "read" }, { name: "grep" }],
    async setActiveTools() {},
    pi: { settings: {} },
  };
  ompEnhance(pi, {
    globalRolesDir: opts.globalDir,
    builtinRolesDir: BUILTIN_ROLES_DIR,
    pluginLockPath: opts.lockPath,
    ...(opts.runner ? { runnerFactory: () => opts.runner! } : {}),
  });
  return {
    tools,
    commands,
    messages,
    async emit(ev: string, payload: any, ctx: any) {
      let last: any;
      for (const fn of handlers.get(ev) ?? []) last = await fn(payload, ctx);
      return last;
    },
  };
}

describe("Phase 83 — Single-Project, Single-Active-Flow & 3-Tab /flow Invariants", () => {
  test("schema & settings expose neither top-level cwd nor maxConcurrentFlows", () => {
    const kit = {
      str: () => ({ type: "string" }),
      num: () => ({ type: "number" }),
      bool: () => ({ type: "boolean" }),
      arr: (items: unknown) => ({ type: "array", items }),
      en: (values: readonly string[]) => ({ enum: values }),
      anyOf: (variants: readonly unknown[]) => ({ anyOf: variants }),
      rec: (v: unknown) => ({ type: "record", v }),
      obj: (props: Record<string, unknown>, req: string[]) => ({ type: "object", properties: props, required: req }),
    };
    const startProps = (buildFlowStartParameters(kit as any) as any).properties;
    const statusProps = (buildFlowStatusParameters(kit as any) as any).properties;
    const steerProps = (buildFlowSteerParameters(kit as any) as any).properties;
    const controlProps = (buildFlowControlParameters(kit as any) as any).properties;
    expect(startProps).not.toHaveProperty("cwd");
    expect(statusProps).not.toHaveProperty("cwd");
    expect(steerProps).not.toHaveProperty("cwd");
    expect(controlProps).not.toHaveProperty("cwd");
    expect(DEFAULT_ENHANCE_SETTINGS).not.toHaveProperty("maxConcurrentFlows");
  });

  test("rejects foreign cwd across start/status/steer/control/trust without touching foreign SQLite or hub-projects.json", async () => {
    const home = makeDir("p83-home-");
    const prevHome = process.env.OMP_ENHANCE_HOME;
    process.env.OMP_ENHANCE_HOME = home;
    try {
      const cwdA = makeDir("p83-projA-");
      const cwdB = makeDir("p83-projB-");
      const globalDir = makeDir("p83-global-");
      const lockPath = path.join(makeDir("p83-lock-"), "lock.json");
      writeFileSync(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto" } } }));

      const h = createHarness({ cwd: cwdA, globalDir, lockPath });
      const ctx = { cwd: cwdA, hasUI: false, ui: { notify() {}, setWidget() {}, setStatus() {} } };

      const startRes = await h.tools.get("enhance_flow_start")!.execute("s1", { cwd: cwdB, roles: ["reviewer"], goal: "Foreign start" }, null, null, ctx);
      expect(startRes.isError).toBe(true);
      expect(startRes.content[0].text).toContain("不支持跨项目");

      const statusRes = await h.tools.get("enhance_flow_status")!.execute("st1", { cwd: cwdB }, null, null, ctx);
      expect(statusRes.isError).toBe(true);
      expect(statusRes.content[0].text).toContain("不支持跨项目");

      const steerRes = await h.tools.get("enhance_flow_steer")!.execute("sr1", { cwd: cwdB, message: "Foreign steer" }, null, null, ctx);
      expect(steerRes.isError).toBe(true);
      expect(steerRes.content[0].text).toContain("不支持跨项目");

      await h.emit("message_end", { message: { role: "user", content: "取消跨项目任务" } }, ctx);
      const ctrlRes = await h.tools.get("enhance_flow_control")!.execute("c1", { action: "cancel", cwd: cwdB }, null, null, ctx);
      expect(ctrlRes.isError).toBe(true);
      expect(ctrlRes.content[0].text).toContain("不支持跨项目");

      await h.commands.get("coord")!.handler(`trust ${cwdB}`, ctx);
      expect(h.messages.some((m) => String(m.msg.content ?? "").includes("不支持跨项目"))).toBe(true);

      expect(existsSync(path.join(cwdB, ".omp-enhance", "state.sqlite"))).toBe(false);
      expect(existsSync(path.join(home, "hub-projects.json"))).toBe(false);
      await h.emit("session_shutdown", {}, ctx);
    } finally {
      if (prevHome === undefined) delete process.env.OMP_ENHANCE_HOME;
      else process.env.OMP_ENHANCE_HOME = prevHome;
    }
  });

  test("single-active-Flow blocks new start while waiting_input or interrupted, and unblocks after terminal state", async () => {
    const cwd = makeDir("p83-single-");
    const globalDir = makeDir("p83-g-");
    const lockPath = path.join(makeDir("p83-l-"), "lock.json");
    writeFileSync(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto" } } }));

    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        const call: ObservedToolCall = { toolCallId: "c1", toolName: "read", isError: false, touchedPaths: [], timestamp: new Date().toISOString() };
        const env = createAndVerifyHandoff({
          store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
          toTarget: stepCtx.toTarget, verdict: "ready", summary: "ok", observedCalls: [call],
        });
        return { envelope: env, observedCalls: [call], assistantText: "ok", usage: null };
      },
    };
    const h = createHarness({ cwd, globalDir, lockPath, runner });
    const ctx = { cwd, hasUI: false };

    // 1) Start Flow 1 -> waits on human decision
    const f1 = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("f1", {
      goal: "Task 1 awaiting approval", wait: true,
      nodes: [
        { id: "gate", kind: "human", dependsOn: [], human: { prompt: "批准 Task 1？" } },
        { id: "work", kind: "role", role: "reviewer", dependsOn: ["gate"] },
      ],
    }, null, null, ctx)).content[0].text);
    expect(f1.status).toBe("waiting_input");

    // 2) Attempting to start an unrelated Flow 2 MUST be blocked!
    const blockedWhileWaiting = await h.tools.get("enhance_flow_start")!.execute("f2-blocked", {
      goal: "Unrelated Task 2", roles: ["reviewer"], wait: true,
    }, null, null, ctx);
    expect(blockedWhileWaiting.isError).toBe(true);
    expect(JSON.parse(blockedWhileWaiting.content[0].text)).toMatchObject({
      started: false, busy: true, activeFlowBlocked: true, activeFlowId: f1.flowId, activeStatus: "waiting_input",
    });

    // 3) Cancel Flow 1 -> terminal state unblocks Flow 2!
    await h.emit("message_end", { message: { role: "user", content: "取消 Task 1" } }, ctx);
    const cancelled = JSON.parse((await h.tools.get("enhance_flow_control")!.execute("cancel-f1", {
      action: "cancel", flowId: f1.flowId,
    }, null, null, ctx)).content[0].text);
    expect(cancelled.cancelled).toBe(true);

    const f2 = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("f2-ok", {
      goal: "Task 2 after cancel", roles: ["reviewer"], wait: true,
    }, null, null, ctx)).content[0].text);
    expect(f2.status).toBe("completed");

    // 4) Seed an interrupted checkpoint -> blocks Flow 3 until resolved!
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const m3 = store.upsertMandate({ goal: "Paused Task 3", flowId: "flw-paused-3" });
      store.saveFlowCheckpoint({
        flowId: "flw-paused-3", mandateId: m3.id, goal: m3.goal, cwd, roleChain: ["reviewer"],
        status: "interrupted", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
        snapshotJson: "{}", updatedAt: new Date().toISOString(),
      });
    } finally {
      store.close();
    }
    const blockedWhilePaused = await h.tools.get("enhance_flow_start")!.execute("f4-blocked", {
      goal: "Task 4 while 3 paused", roles: ["reviewer"], wait: true,
    }, null, null, ctx);
    expect(blockedWhilePaused.isError).toBe(true);
    expect(JSON.parse(blockedWhilePaused.content[0].text)).toMatchObject({
      started: false, busy: true, activeFlowBlocked: true, activeFlowId: "flw-paused-3", activeStatus: "interrupted",
    });

    await h.emit("session_shutdown", {}, ctx);
  });

  test("/flow 3-tab UI cycles 1 当前 -> 2 动态 -> 3 历史 via Tab, searches archives via /, and falls back to latest when idle", async () => {
    const cwd = makeDir("p83-ui-");
    mkdirSync(cwd, { recursive: true });
    const now = Date.now();
    const tRun = new Date(now - 30_000).toISOString();
    const tArch1 = new Date(now - 240_000).toISOString();
    const tArch2 = new Date(now - 480_000).toISOString();

    const activeSnap: FlowRoomSnapshot = {
      flowId: "flw-cur", mandateId: "m-cur", goal: "实现单项目主线模式", cwd, roleChain: ["dev"],
      status: "running", startedAt: tRun, endedAt: null, updatedAt: tRun, activeStageId: "s1",
      entries: [], stages: [{
        stageId: "s1", roleId: "dev", roleName: "开发专员", round: 0, modelLabel: "sonnet", status: "running",
        startedAt: tRun, endedAt: null, activeTool: "edit src/omp/hub.ts",
        calls: [{ toolCallId: "c1", toolName: "read", summary: "read src/omp/hub.ts", isError: false, touchedPaths: ["src/omp/hub.ts"], timestamp: tRun }],
        assistantText: "", envelope: null, notes: [],
      }],
    };
    const archivedNewer: FlowRoomSnapshot = {
      flowId: "flw-old-new", mandateId: "m-on", goal: "补齐权限单测", cwd, roleChain: ["qa"],
      status: "completed", startedAt: tArch1, endedAt: tArch1, updatedAt: tArch1, activeStageId: null, entries: [], stages: [],
    };
    const archivedOlder: FlowRoomSnapshot = {
      flowId: "flw-old-old", mandateId: "m-oo", goal: "梳理旧数据库迁移日志", cwd, roleChain: ["planner"],
      status: "completed", startedAt: tArch2, endedAt: tArch2, updatedAt: tArch2, activeStageId: null, entries: [], stages: [],
    };

    const room = new FlowRoomManager(undefined, undefined, cwd);
    const frames: Record<string, string> = {};
    await openFlowRoomOverlay({
      ctx: {
        cwd, hasUI: true,
        ui: {
          async custom(factory: any) {
            await new Promise<void>((resolve) => {
              const comp = factory({ requestRender() {} }, {}, null, () => resolve());
              frames.tab1 = comp.render(100).join("\n");
              comp.handleInput("\t"); // 1 -> 2 动态
              frames.tab2 = comp.render(100).join("\n");
              comp.handleInput("\t"); // 2 -> 3 历史
              frames.tab3 = comp.render(100).join("\n");
              comp.handleInput("\t"); // 3 -> 1 当前
              frames.backTo1 = comp.render(100).join("\n");
              comp.handleInput("/");
              for (const ch of "迁移") comp.handleInput(ch);
              frames.searchArchive = comp.render(100).join("\n");
              comp.handleInput("\x1b"); // clear search
              comp.handleInput("q");
            });
          },
        },
      },
      targets: [{ cwd, room, listSnapshots: () => [activeSnap, archivedNewer, archivedOlder] }],
    });

    expect(frames.tab1).toContain("[1 当前]");
    expect(frames.tab1).toContain("实现单项目主线模式");
    expect(frames.tab1).not.toContain("梳理旧数据库迁移日志");

    expect(frames.tab2).toContain("[2 动态");
    expect(frames.tab2).toContain("查看 src/omp/hub.ts");
    expect(frames.tab2).toContain("edit src/omp/hub.ts");
    expect(frames.tab2).toMatch(/\d{2}:\d{2}:\d{2}/);

    expect(frames.tab3).toContain("[3 历史(2)]");
    expect(frames.tab3).toContain("补齐权限单测");
    expect(frames.tab3).toContain("梳理旧数据库迁移日志");
    expect(frames.tab3!.indexOf("补齐权限单测")).toBeLessThan(frames.tab3!.indexOf("梳理旧数据库迁移日志"));

    expect(frames.backTo1).toContain("[1 当前]");
    expect(frames.searchArchive).toContain("梳理旧数据库迁移日志");

    // Idle fallback: 1 当前 shows latest archived task when no active Flow exists
    let idleTab1 = "";
    await openFlowRoomOverlay({
      ctx: {
        cwd, hasUI: true,
        ui: {
          async custom(factory: any) {
            await new Promise<void>((resolve) => {
              const comp = factory({ requestRender() {} }, {}, null, () => resolve());
              idleTab1 = comp.render(100).join("\n");
              comp.handleInput("q");
            });
          },
        },
      },
      targets: [{ cwd, room, listSnapshots: () => [archivedNewer, archivedOlder] }],
    });
    expect(idleTab1).toContain("[1 当前]");
    expect(idleTab1).toContain("补齐权限单测");
    expect(idleTab1).not.toContain("梳理旧数据库迁移日志");
  });
});
