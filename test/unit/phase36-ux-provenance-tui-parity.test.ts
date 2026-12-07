import { studioRoleWrites } from "../../src/omp/studio-settings.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ompEnhance from "../../src/entry.ts";
import { DEFAULT_READONLY_TOOLS, resolveRoleActiveTools } from "../../src/core/policy.ts";
import { loadEnhanceSettingsWithSources } from "../../src/core/settings.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { ObservedToolCall, RoleSpec } from "../../src/core/types.ts";
import { appendDecisionTrailRow, auditDecisionTrail } from "../../src/flow/decision-trail.ts";
import { findUnresolvedTaskToolGaps } from "../../src/flow/evidence.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleSessionRunner } from "../../src/flow/orchestrator.ts";
import { FlowRoomManager } from "../../src/flow/state.ts";
import { classifyBusyUserInput, isReadOnlySlashCommand } from "../../src/omp/flow-input-sync.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { discoverRoles, saveRoleSpec, scaffoldRoleFile } from "../../src/roles/loader.ts";
import {
  createFlowRoomUiAdapter, openFlowRoomOverlay, renderMultiProjectWidgetLines, type FlowMonitorTarget,
} from "../../src/ui/flow-room.ts";
import { openRoleEditor, openRoleStudioHome, type RoleStudioDeps } from "../../src/ui/role-studio.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "..", "..", "roles");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `omp-enhance-p36-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string): string {
  const abs = path.join(root, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
  return abs;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

function createMockPi(cwd: string) {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const sentMessages: Array<{ msg: any; opts: any }> = [];
  const statuses: Array<{ key: string; value: string | undefined }> = [];
  const hostTools = [
    { name: "read" }, { name: "grep" }, { name: "glob" }, { name: "find" }, { name: "lsp" },
    { name: "write" }, { name: "edit" }, { name: "apply_patch" }, { name: "bash" }, { name: "task" }, { name: "wait" },
  ];
  const pi: any = {
    cwd,
    on(event: string, fn: (...args: any[]) => any) { handlers.set(event, [...(handlers.get(event) ?? []), fn]); },
    registerCommand(name: string, spec: any) { commands.set(name, spec); },
    registerTool(spec: any) { tools.set(spec.name, spec); },
    registerMessageRenderer() {},
    sendMessage(msg: any, opts: any) { sentMessages.push({ msg, opts }); },
    appendEntry() {},
    getAllTools: () => hostTools,
    getActiveTools: () => hostTools.map((t) => t.name),
    async setActiveTools() {},
    getThinkingLevel: () => "medium",
    setThinkingLevel() {},
    async setModel() {},
    pi: { settings: {} },
  };
  const ctx: any = {
    cwd,
    hasUI: true,
    model: { provider: "openai", id: "gpt-5" },
    isIdle: () => true,
    sessionManager: { getSessionId: () => "sess-p36", getBranch: () => [] as any[] },
    ui: {
      setStatus(key: string, value: string | undefined) { statuses.push({ key, value }); },
      setWidget() {},
      notify() {},
    },
  };
  return { pi, ctx, handlers, commands, tools, sentMessages, statuses };
}

describe("Phase 36: UX, provenance, TUI parity, config transparency, and recovery", () => {
  test("P0: isolates read-only slash commands from pending_flow_inputs and sync-wait detach", async () => {
    for (const ro of [
      "/flow", "/flow status", "/flow trail", "/flow trail flow-abc", "/coord status",
      "/coord btw 进度怎样", "/coord skill list", "/role", "/role list", "/role show dev",
      "/hub", "/jobs", "/todo", "/btw 顺便问一句", "/skills", "/help", "/status",
    ]) {
      expect(isReadOnlySlashCommand(ro)).toBe(true);
      expect(classifyBusyUserInput(ro)).toBe("query");
    }
    for (const nonRo of ["/flow cancel", "/coord off", "/coord skill reframe", "把主题改成暗色"]) {
      expect(isReadOnlySlashCommand(nonRo)).toBe(false);
    }

    const cwd = makeTempDir("ro-slash");
    const globalDir = makeTempDir("ro-slash-global");
    const lockPath = path.join(cwd, "omp-plugins.lock.json");
    writeFileSync(lockPath, JSON.stringify({ settings: { "omp-enhance": { flowRoutingMode: "auto" } } }));
    const { pi, ctx } = createMockPi(cwd);
    const hub = createWorkspaceHub(pi, { globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, pluginLockPath: lockPath });
    try {
      const ws = hub.getWorkspace(ctx);
      const mandate = ws.store.upsertMandate({ goal: "Generate sample turnaround", sessionId: "sess-p36" });
      const flowId = ws.room.beginFlow({ mandateId: mandate.id, goal: mandate.goal, roleChain: ["dev"] });
      hub.inputSync.setCurrentUserTurn("sess-p36", "turn-1", "嗯，那你先做一个景天的转面小样，我看看效果");
      let detachedPayload: Record<string, unknown> | null = null;
      const unregister = hub.inputSync.registerSyncWait({
        sessionId: "sess-p36", ws, flowId, detach: (p) => { detachedPayload = p; },
      });

      for (const cmd of ["/flow", "/flow status", "/flow trail", "/coord status", "/coord btw 现在到哪一步", "/role", "/hub", "/btw 啥进度"]) {
        hub.inputSync.onHostUserInput({ text: cmd }, ctx, () => ({ originWs: ws, allWorkspaces: [ws] }));
      }
      expect(ws.store.listOpenPendingFlowInputs(flowId)).toHaveLength(0);
      expect(detachedPayload).toBeNull();
      expect(hub.inputSync.getCurrentUserText("sess-p36")).toBe("嗯，那你先做一个景天的转面小样，我看看效果");

      // A genuine user steering message STILL records pending input and detaches sync wait!
      hub.inputSync.onHostUserInput({ text: "把构图改成正面半身" }, ctx, () => ({ originWs: ws, allWorkspaces: [ws] }));
      expect(ws.store.listOpenPendingFlowInputs(flowId)).toHaveLength(1);
      expect(detachedPayload).not.toBeNull();
      unregister();
    } finally {
      hub.disposeAll();
    }
  });

  test("P0: distinguishes coordinator quality-check steer from user approval (explicit + auto-detected)", async () => {
    const cwd = makeTempDir("steer-prov");
    const globalDir = makeTempDir("steer-prov-global");
    const lockPath = path.join(cwd, "omp-plugins.lock.json");
    writeFileSync(lockPath, JSON.stringify({ settings: { "omp-enhance": { flowRoutingMode: "auto" } } }));
    const { pi, ctx, commands, tools } = createMockPi(cwd);
    const steeredPayloads: string[] = [];
    let releaseWorker!: () => void;
    const workerGate = new Promise<void>((r) => { releaseWorker = r; });

    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        stepCtx.observer?.bindControls?.({
          steer: async (msg) => { steeredPayloads.push(msg); },
          abort: async () => { releaseWorker(); },
        }, stepCtx.stageId);
        await workerGate;
        stepCtx.observer?.bindControls?.(null, stepCtx.stageId);
        const call: ObservedToolCall = { toolCallId: "c1", toolName: "read", isError: false, touchedPaths: [], timestamp: new Date().toISOString() };
        const env = createAndVerifyHandoff({
          store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
          toTarget: stepCtx.toTarget, verdict: "ready", summary: "Sample done", observedCalls: [call],
        });
        return { envelope: env, observedCalls: [call], assistantText: "ok", usage: null };
      },
    };

    ompEnhance(pi, { globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, pluginLockPath: lockPath, runnerFactory: () => runner });
    // Transcript shows user ONLY approved trying a sample (NOT aesthetic sign-off!)
    ctx.sessionManager.getBranch = () => [
      { id: "u1", type: "message", message: { role: "user", content: "嗯，那你先做一个景天的转面小样，我看看效果" } },
    ];
    await commands.get("coord")!.handler("", ctx);
    const started = JSON.parse((await tools.get("enhance_flow_start")!.execute("s1", { roles: ["dev"], goal: "做景天转面小样" }, null, null, ctx)).content[0].text);
    await Bun.sleep(15);

    // Coordinator steers with steerMode="supplement" and NO new user message -> auto-classified as coordinator!
    const autoCoordSteer = JSON.parse((await tools.get("enhance_flow_steer")!.execute("st1", {
      flowId: started.flowId, steerMode: "supplement",
      message: "当前草图头部比例偏大，请调至 7.5 头身后再交用户看样", evidenceRef: "out/draft.png",
    }, null, null, ctx)).content[0].text);
    expect(autoCoordSteer.steerSource).toBe("coordinator");
    expect(steeredPayloads[0]).toContain("[Coordinator quality feedback — NOT user approval");
    expect(steeredPayloads[0]).toContain("evidence=out/draft.png");

    // Inspect status snapshot: bubble speaker MUST be "coordinator" (left side), NEVER "你" (right side)!
    const status = JSON.parse((await tools.get("enhance_flow_status")!.execute("st-q", { flowId: started.flowId }, null, null, ctx)).content[0].text);
    const coordEntry = status.entries.find((e: any) => e.text.includes("头部比例偏大"));
    expect(coordEntry).toMatchObject({ side: "left", speaker: "coordinator", badge: "协调员目检" });
    expect(status.userSteers[0]).toMatchObject({ source: "coordinator", evidenceRef: "out/draft.png" });

    // Unverified explicit steerSource="user" with NO new user message is downgraded by host to coordinator (Phase 38 P1-2)
    const spoofedSteer = JSON.parse((await tools.get("enhance_flow_steer")!.execute("st1b", {
      flowId: started.flowId, steerSource: "user", message: "未经用户确认的自我标注",
    }, null, null, ctx)).content[0].text);
    expect(spoofedSteer.steerSource).toBe("coordinator");
    expect(spoofedSteer.attributionDowngraded).toBe(true);

    // Genuine new user message in transcript keeps right-side speaker "你"
    ctx.sessionManager.getBranch = () => [
      { id: "u1", type: "message", message: { role: "user", content: "嗯，那你先做一个景天的转面小样，我看看效果" } },
      { id: "u2", type: "message", message: { role: "user", content: "衣领改成深青色" } },
    ];
    const userSteer = JSON.parse((await tools.get("enhance_flow_steer")!.execute("st2", {
      flowId: started.flowId, steerSource: "user", message: "衣领改成深青色",
    }, null, null, ctx)).content[0].text);
    expect(userSteer.steerSource).toBe("user");
    expect(steeredPayloads.at(-1)).toBe("衣领改成深青色");

    releaseWorker();
    await Bun.sleep(25);
    await (pi as any).__dispose?.();
  });

  test("P1: resolves current-project /flow trail, remote-owned widget parity, violation hint, and effective brainModel badge", async () => {
    const cwdA = makeTempDir("trail-a");
    const cwdB = makeTempDir("trail-b");
    const globalDir = makeTempDir("trail-global");
    const lockPath = path.join(cwdA, "omp-plugins.lock.json");
    writeFileSync(lockPath, JSON.stringify({ settings: { "omp-enhance": { flowRoutingMode: "auto", brainModel: "openai/gpt-5" } } }));
    const { pi, ctx, commands, sentMessages, statuses } = createMockPi(cwdA);
    ompEnhance(pi, { globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, pluginLockPath: lockPath });

    // 1) Effective model badge in hub.syncGlobalUi uses settings.brainModel for coordinator
    await commands.get("coord")!.handler("", ctx);
    expect(statuses.some((s) => s.key === "omp-enhance" && s.value?.includes("enhance:coordinator (openai/gpt-5)"))).toBe(true);

    // 2) Single-project /flow trail resolves flowId in cwdA, and /coord trust rejects foreign cwdB!
    const storeA = new EnhanceStore(path.join(cwdA, ".omp-enhance", "state.sqlite"));
    const mA = storeA.upsertMandate({ goal: "Project A build", flowId: "flow-local-a" });
    storeA.saveFlowCheckpoint({
      flowId: "flow-local-a", mandateId: mA.id, cwd: cwdA, goal: mA.goal, roleChain: ["dev"],
      status: "violation", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
      snapshotJson: JSON.stringify({ flowId: "flow-local-a", goal: mA.goal, roleChain: ["dev"], status: "violation", reason: "Modified protected file", entries: [], stages: [] }),
      updatedAt: new Date().toISOString(),
    });
    storeA.close();
    appendDecisionTrailRow(cwdA, "flow-local-a", {
      phase: "start", decision: "preset:linear", why: "Project A build", evidence: `mandate:${mA.id}`, result: "running",
    });

    sentMessages.length = 0;
    await commands.get("coord")!.handler(`trust ${cwdB}`, ctx);
    expect(sentMessages.map((m) => String(m.msg?.content ?? "")).join("\n")).toContain("不支持跨项目");
    sentMessages.length = 0;
    await commands.get("flow")!.handler("trail flow-local-a", ctx);
    const trailOut = sentMessages.map((m) => String(m.msg?.content ?? "")).join("\n");
    expect(trailOut).toContain(`Project: ${cwdA} · Flow: flow-local-a`);
    expect(trailOut).toContain("✓ audited (1 rows)");

    // 3) /flow status renders actionable violation hint (NEVER "待命"!)
    sentMessages.length = 0;
    await commands.get("flow")!.handler("status", ctx);
    const statusOut = sentMessages.map((m) => String(m.msg?.content ?? "")).join("\n");
    expect(statusOut).toContain("越界已拦截");
    expect(statusOut).not.toContain("Project A build｜待命");

    // 4) Cross-window widget uses targetSnap(t) so idle local room + live remoteOwnerPid renders widget!
    const idleRoom = new FlowRoomManager(undefined, undefined, cwdB);
    const remoteTarget: FlowMonitorTarget = {
      cwd: cwdB,
      room: idleRoom,
      getSnapshot: () => ({
        flowId: "flow-remote-live", goal: "Remote render job", cwd: cwdB, roleChain: ["dev"], status: "running",
        startedAt: new Date().toISOString(), endedAt: null, activeStageId: null, entries: [], stages: [], remoteOwnerPid: 42424,
      }),
    };
    const widgetLines = renderMultiProjectWidgetLines([remoteTarget], 90);
    expect(widgetLines.length).toBeGreaterThan(0);
    expect(widgetLines.join("\n")).toContain("另一窗口 pid=42424");
    expect(widgetLines.join("\n")).toContain("Remote render job");
    let mounted = false;
    const adapter = createFlowRoomUiAdapter(pi, () => [remoteTarget]);
    adapter.mountWidget?.(idleRoom, { hasUI: true, ui: { setWidget(_k: string, f: any) { mounted = Boolean(f); } } });
    expect(mounted).toBe(true);
  });

  test("P1: fixes /role preset round-trip, config layer provenance, untrusted --project warning, two-layer reset, and unified Enter", async () => {
    const cwd = makeTempDir("role-cfg");
    const globalDir = makeTempDir("role-cfg-global");
    const lockPath = path.join(cwd, "omp-plugins.lock.json");
    writeFileSync(lockPath, JSON.stringify({ settings: { "omp-enhance": { flowRoutingMode: "auto" } } }));
    const projOverridePath = writeFile(cwd, ".omp/plugin-overrides.json", JSON.stringify({
      settings: { "omp-enhance": { flowRoutingMode: "manual" } },
    }));

    // 1) Config layer provenance tracks global auto + project manual
    const loaded = loadEnhanceSettingsWithSources({ cwd, pluginLockPath: lockPath, isProjectTrusted: true });
    expect(loaded.settings.flowRoutingMode).toBe("manual");
    expect(loaded.sources.flowRoutingMode).toEqual({ layer: "project", filePath: projOverridePath });

    // 2) enhance_flow_start & /coord status & /coord activation expose project manual override accurately
    const { pi, ctx, commands, tools, sentMessages } = createMockPi(cwd);
    ctx.isProjectTrusted = () => true;
    ompEnhance(pi, { globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, pluginLockPath: lockPath });
    await commands.get("coord")!.handler("", ctx);
    expect(sentMessages.at(-1)!.msg.content).toContain("manual");
    expect(sentMessages.at(-1)!.msg.content).toContain("项目覆盖");
    sentMessages.length = 0;
    await commands.get("coord")!.handler("status", ctx);
    expect(sentMessages.at(-1)!.msg.content).toContain("派单确认=manual[项目覆盖:");
    const blockedStart = JSON.parse((await tools.get("enhance_flow_start")!.execute("st-man", { roles: ["dev"], goal: "Test" }, null, null, ctx)).content[0].text);
    expect(blockedStart.started).toBe(false);
    expect(blockedStart.blockedByRoutingMode).toBe("manual");
    expect(blockedStart.effectiveRoutingModeSource.layer).toBe("project");
    expect(blockedStart.suggestion).toContain("plugin-overrides.json");

    // 3) Untrusted /role create --project warns clearly
    ctx.isProjectTrusted = () => false;
    sentMessages.length = 0;
    await commands.get("role")!.handler("create custom-untrusted --project Custom helper", ctx);
    expect(sentMessages.at(-1)!.msg.content).toContain("尚未信任");
    expect(sentMessages.at(-1)!.msg.content).toContain("/coord trust");

    // 4) /role preset round-trip writable -> readonly -> writable restores write/bash/enhance_job cleanly!
    const allTools = ["read", "grep", "write", "edit", "bash", "task", "wait"];
    let rolesMap = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, isProjectTrusted: true });
    const notifications: string[] = [];
    const selectQueue: Array<string | undefined> = [
      "权限边界预设: 可读写 (writable)", "readonly (工作区只读，保留已授权 MCP，外部操作仍可能写入)",
      "权限边界预设: 工作区只读 (readonly)", "writable (允许修改工作区文件)",
      "返回",
    ];
    let roToolsSnapshot: string[] = [];
    const deps: RoleStudioDeps = {
      writes: studioRoleWrites,
      cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, pi, isProjectTrusted: true,
      ctx: {
        cwd, hasUI: true,
        ui: {
          async select(_title: string, opts: string[]) {
            const next = selectQueue.shift();
            if (next === "权限边界预设: 工作区只读 (readonly)") {
              const roDev = rolesMap.get("dev")!;
              roToolsSnapshot = resolveRoleActiveTools(roDev, allTools, "stage");
            }
            if (next !== undefined) expect(opts).toContain(next);
            return next;
          },
          async confirm() { return true; },
          notify(msg: string) { notifications.push(msg); },
        },
      },
      getRoles: () => rolesMap,
      refreshRoles: () => (rolesMap = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, isProjectTrusted: true })),
      getActiveRoleId: () => null,
      activateRole: async () => {},
    };
    await openRoleEditor("dev", deps, "global");
    expect(notifications.some(msg => msg.includes("MCP 工具仍可能产生外部写入"))).toBe(true);
    expect(roToolsSnapshot).not.toContain("edit");
    expect(roToolsSnapshot).not.toContain("write");
    expect(roToolsSnapshot).not.toContain("bash");
    expect(roToolsSnapshot).not.toContain("enhance_job");
    const restoredDev = rolesMap.get("dev")!;
    const restoredTools = resolveRoleActiveTools(restoredDev, allTools, "stage");
    expect(restoredTools).toContain("edit");
    expect(restoredTools).toContain("write");
    expect(restoredTools).toContain("bash");
    expect(restoredTools).toContain("enhance_job");

    // Also legacy --readonly role with DEFAULT_READONLY_TOOLS restores full tools when switched to writable
    scaffoldRoleFile({ id: "ro-legacy", description: "Legacy RO", targetDir: globalDir, globalRolesDir: globalDir, readOnly: true });
    deps.refreshRoles();
    expect(rolesMap.get("ro-legacy")!.permissions.tools).toEqual([...DEFAULT_READONLY_TOOLS]);
    selectQueue.push("权限边界预设: 工作区只读 (readonly)", "writable (允许修改工作区文件)", "返回");
    await openRoleEditor("ro-legacy", deps, "global");
    expect(rolesMap.get("ro-legacy")!.permissions.tools).toBeUndefined();
    expect(resolveRoleActiveTools(rolesMap.get("ro-legacy")!, allTools, "stage")).toContain("edit");

    // 5) Two-layer override reset shows "移除项目覆盖 (回退到全局)" and preserves global layer!
    const builtinRev = rolesMap.get("reviewer")!;
    saveRoleSpec({ ...builtinRev, description: "Global reviewer" }, globalDir, { globalRolesDir: globalDir });
    saveRoleSpec({ ...builtinRev, description: "Project reviewer" }, path.join(cwd, ".omp", "roles"), { globalRolesDir: globalDir });
    deps.refreshRoles();
    expect(rolesMap.get("reviewer")!.source).toBe("project");
    selectQueue.push("移除项目覆盖 (回退到全局)", "返回");
    await openRoleEditor("reviewer", deps, "project");
    expect(rolesMap.get("reviewer")!.source).toBe("global");
    expect(rolesMap.get("reviewer")!.description).toBe("Global reviewer");

    // 6) Unified Enter on coordinator in /role studio opens editor (does NOT toggle off!)
    let openedEditor = false;
    let customCalls = 0;
    await openRoleStudioHome({
      ...deps,
      ctx: {
        cwd, hasUI: true,
        ui: {
          async custom(factory: any) {
            customCalls += 1;
            let out: any;
            const comp = factory({ requestRender() {} }, {}, {}, (r: any) => { out = r; });
            comp.handleInput(customCalls === 1 ? "\r" : "q");
            return out;
          },
          async select(title: string) {
            if (title.includes("coordinator")) openedEditor = true;
            return "返回";
          },
          notify() {},
        },
      },
      getActiveRoleId: () => "coordinator",
      activateRole: async () => { throw new Error("Enter on /role list should never silently toggle!"); },
    });
    expect(openedEditor).toBe(true);
  });

  test("P1-P2: exposes multi-interrupted recoverySummary, prevents cancel->interrupted drift, and blocks unresolved nested task tool gaps", async () => {
    const cwd = makeTempDir("rec-gap");
    const globalDir = makeTempDir("rec-gap-global");
    const lockPath = path.join(cwd, "omp-plugins.lock.json");
    writeFileSync(lockPath, JSON.stringify({ settings: { "omp-enhance": { flowRoutingMode: "auto" } } }));
    writeFile(cwd, "out/sample.png", "PNGDATA");

    const { pi, ctx, tools, commands } = createMockPi(cwd);
    ompEnhance(pi, { globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, pluginLockPath: lockPath });
    await commands.get("coord")!.handler("", ctx);

    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const m1 = store.upsertMandate({ goal: "Sample Flow 1", acceptance: ["out/sample.png exists"], flowId: "flow-int-1" });
    const m2 = store.upsertMandate({ goal: "Sample Flow 2", acceptance: ["out/missing.png exists"], flowId: "flow-int-2" });
    store.saveFlowCheckpoint({
      flowId: "flow-int-1", mandateId: m1.id, cwd, goal: m1.goal, roleChain: ["dev"], status: "interrupted",
      currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
      snapshotJson: JSON.stringify({ flowId: "flow-int-1", mandateId: m1.id, goal: m1.goal, roleChain: ["dev"], status: "interrupted", entries: [], stages: [] }),
      updatedAt: new Date(Date.now() - 1000).toISOString(),
    });
    store.saveFlowCheckpoint({
      flowId: "flow-int-2", mandateId: m2.id, cwd, goal: m2.goal, roleChain: ["dev"], status: "interrupted",
      currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
      snapshotJson: JSON.stringify({ flowId: "flow-int-2", mandateId: m2.id, goal: m2.goal, roleChain: ["dev"], status: "interrupted", entries: [], stages: [] }),
      updatedAt: new Date().toISOString(),
    });
    store.close();

    const listed = JSON.parse((await tools.get("enhance_flow_status")!.execute("l1", { list: true }, null, null, ctx)).content[0].text);
    const f1 = listed.flows.find((f: any) => f.flowId === "flow-int-1");
    const f2 = listed.flows.find((f: any) => f.flowId === "flow-int-2");
    expect(f1.recoverySummary.existingArtifacts).toContain("out/sample.png");
    expect(f2.recoverySummary.missingExpectedArtifacts).toContain("out/missing.png");
    expect(f2.recoverySummary.hasOwner).toBe(false);

    // Ambiguous resume surfaces recoverySummary on both candidates!
    ctx.sessionManager.getBranch = () => [{ role: "user", content: "Resume the interrupted flow." }];
    const ambRes = JSON.parse((await tools.get("enhance_flow_control")!.execute("r1", { action: "resume" }, null, null, ctx)).content[0].text);
    expect(ambRes.ambiguous).toBe(true);
    expect(ambRes.candidates.find((c: any) => c.flowId === "flow-int-1").recoverySummary.existingArtifacts).toContain("out/sample.png");

    // cancelActiveFlow + failFlow(AbortError) settles cleanly to "cancelled" (never "failed" or "interrupted")
    const cancelStore = new EnhanceStore(path.join(cwd, ".omp-enhance", "cancel-test.sqlite"));
    const cm = cancelStore.upsertMandate({ goal: "Cancel consistency" });
    const room = new FlowRoomManager(undefined, cancelStore, cwd);
    const cfId = room.beginFlow({ mandateId: cm.id, goal: cm.goal, roleChain: ["dev"] });
    await room.cancelActiveFlow();
    const settled = room.failFlow(new Error("AbortError"));
    expect(settled.status).toBe("cancelled");
    expect(cancelStore.getFlowCheckpoint(cfId)?.status).toBe("cancelled");

    // Nested task missing-tool guard blocks verdict="ready" until recovered, allows verdict="blocked"
    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, isProjectTrusted: true });
    const devRole: RoleSpec = roles.get("dev")!;
    const missingToolCall: ObservedToolCall = {
      toolCallId: "t1", toolName: "task", isError: false, touchedPaths: [], timestamp: new Date().toISOString(),
      subagentRole: "worker", outputSnippet: "Tool generate_image not found in subagent toolset",
    };
    expect(findUnresolvedTaskToolGaps([missingToolCall])).toHaveLength(1);
    expect(() => createAndVerifyHandoff({
      store: cancelStore, role: devRole, cwd, mandate: cm, verdict: "ready",
      summary: "Pretended ready", observedCalls: [missingToolCall],
    })).toThrow(/nested task subagent failed due to missing tool\(s\) \(generate_image in @worker\)/i);

    // Allowed when submitting verdict="blocked"
    const blockedEnv = createAndVerifyHandoff({
      store: cancelStore, role: devRole, cwd, mandate: cm, verdict: "blocked",
      summary: "Subagent lacks generate_image tool", observedCalls: [missingToolCall],
    });
    expect(blockedEnv.verdict).toBe("blocked");

    // Allowed when recovered by a subsequent direct bash/write tool call
    const recoveredCall: ObservedToolCall = {
      toolCallId: "t2", toolName: "bash", isError: false, exitCode: 0, touchedPaths: ["out/sample.png"], timestamp: new Date().toISOString(),
    };
    expect(findUnresolvedTaskToolGaps([missingToolCall, recoveredCall])).toHaveLength(0);
    cancelStore.close();
  });

  test("P1-P2: /flow task-first TUI is exact across 56/64/80/120 cols with search, trail drill-down, safe cancel, and /coord btw enforces tool-level read-only lock", async () => {
    const cwdA = makeTempDir("tui-a");
    const cwdB = makeTempDir("tui-b");
    const globalDir = makeTempDir("tui-global");
    const lockPath = path.join(cwdA, "omp-plugins.lock.json");
    writeFileSync(lockPath, JSON.stringify({ settings: { "omp-enhance": { flowRoutingMode: "auto" } } }));

    // Prepare trail for Flow A
    appendDecisionTrailRow(cwdA, "flow-tui-a", {
      phase: "start", decision: "preset:linear", why: "景天转面小样制作", evidence: "mandate:m1", result: "running",
    });

    const roomA = new FlowRoomManager(undefined, undefined, cwdA);
    roomA.beginFlow({ flowId: "flow-tui-a", goal: "景天转面小样制作", roleChain: ["dev"] });
    const roomB = new FlowRoomManager(undefined, undefined, cwdB);
    const auditStore = new EnhanceStore(path.join(cwdA, ".omp-enhance", "state.sqlite"));
    const remoteBTarget: FlowMonitorTarget = {
      cwd: cwdB, room: roomB,
      getSnapshot: () => ({
        flowId: "flow-tui-b", goal: "远端渲染视频", cwd: cwdB, roleChain: ["algo"], status: "running",
        startedAt: "2026-01-01T00:00:00.000Z", endedAt: null, activeStageId: null, entries: [], stages: [], remoteOwnerPid: 98765,
      }),
    };

    const notifications: string[] = [];
    await openFlowRoomOverlay({
      ctx: {
        cwd: cwdA, hasUI: true,
        ui: {
          notify(m: string) { notifications.push(m); },
          async custom(factory: any) {
            await new Promise<void>((resolve) => {
              const comp = factory({ requestRender() {} }, {}, null, () => resolve());
              // Check exact width invariants across 56 / 64 / 80 / 120 cols in List View!
              for (const w of [56, 64, 80, 120]) {
                const lines: string[] = comp.render(w);
                for (const l of lines) expect(Bun.stringWidth(l)).toBe(w);
                const text = lines.join("\n");
                expect(text).toContain("❯");
                expect(text).toContain("运行中");
                expect(text).toContain("Enter");
                expect(text).toContain("Esc");
              }

              // Search filter works cleanly
              comp.handleInput("/");
              for (const ch of "不存在") comp.handleInput(ch);
              comp.handleInput("\r");
              expect(comp.render(80).join("\n")).toContain("无匹配任务");
              comp.handleInput("\x1b"); // clears search query without closing!

              // Drill into Detail View + inspect Decision Trail (tab 3) across 56 & 100 cols
              comp.handleInput("\r");
              comp.handleInput("3");
              for (const w of [56, 100]) {
                const dLines: string[] = comp.render(w);
                for (const l of dLines) expect(Bun.stringWidth(l)).toBe(w);
              }
              expect(comp.render(100).join("\n")).toContain("决策轨迹");
              expect(comp.render(100).join("\n")).toContain("景天转面小样制作");

              // Remote-owned Flow in same project refuses local cancel honestly with remote PID
              comp.handleInput("\x1b"); // back to list
              comp.handleInput("\x1b[B"); // select remote-owned Flow snapshot
              comp.handleInput("\r");   // detail remote
              comp.handleInput("\x1b[120;5u"); // Ctrl+X
              expect(comp.render(100).join("\n")).toContain("pid=98765");

              // Esc back to list -> Esc closes cleanly (no fake "＋ 给一个新目标" row; background tasks keep running!)
              comp.handleInput("\x1b");
              expect(comp.render(100).join("\n")).not.toContain("＋ 给一个新目标");
              comp.handleInput("\x1b");
            });
          },
        },
      },
      targets: [{
        cwd: cwdA, room: roomA, audit: id => auditDecisionTrail(cwdA, id, auditStore),
        listSnapshots: () => [roomA.getSnapshot(), { ...remoteBTarget.getSnapshot!(), cwd: cwdA }],
      }],
    }).finally(() => auditStore.close());
    expect(notifications).toEqual([]);

    // /coord btw enforces tool-level read-only lock for one turn even when /coord is off!
    const { pi, ctx, handlers, commands, sentMessages } = createMockPi(cwdA);
    ompEnhance(pi, { globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, pluginLockPath: lockPath });
    await commands.get("coord")!.handler("btw 现在有几个文件？", ctx);
    expect(sentMessages.at(-1)!.msg.customType).toBe("omp-enhance-btw");
    const toolCallHook = handlers.get("tool_call")![0]!;
    // Queuing a follow-up must leave the in-flight turn alone, even across its agent_end.
    expect(toolCallHook({ toolName: "write", input: { path: "a.txt" } }, ctx)).toBeUndefined();
    handlers.get("agent_end")![0]!({ messages: [] }, ctx);
    handlers.get("message_end")![0]!({ message: { role: "custom", ...sentMessages.at(-1)!.msg } }, ctx);
    expect(toolCallHook({ toolName: "write", input: { path: "a.txt" } }, ctx)).toMatchObject({ block: true });
    expect(toolCallHook({ toolName: "bash", input: { command: "rm -rf ." } }, ctx)).toMatchObject({ block: true });
    expect(toolCallHook({ toolName: "enhance_flow_control", input: { action: "cancel" } }, ctx)).toMatchObject({ block: true });
    expect(toolCallHook({ toolName: "enhance_flow_status", input: {} }, ctx)).toBeUndefined();
    expect(toolCallHook({ toolName: "read", input: { path: "a.txt" } }, ctx)).toBeUndefined();
    // agent_end clears the one-turn lock cleanly!
    handlers.get("agent_end")![0]!({ messages: [] }, ctx);
    expect(toolCallHook({ toolName: "write", input: { path: "a.txt" } }, ctx)).toBeUndefined();
  });
});
