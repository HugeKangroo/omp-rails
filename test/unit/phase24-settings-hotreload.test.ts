import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_ENHANCE_SETTINGS,
  loadEnhanceSettings,
  resolveDefaultRoleId,
  stricterRoutingMode,
} from "../../src/core/settings.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleSessionRunner } from "../../src/flow/orchestrator.ts";
import { discoverRoles } from "../../src/roles/loader.ts";
import { openRoleEditor, type RoleStudioDeps } from "../../src/ui/role-studio.ts";
import ompEnhance from "../../src/entry.ts";

const tempDirs: string[] = [];
const builtinRolesDir = path.resolve(import.meta.dir, "../../roles");

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createHarness(input: {
  cwd: string;
  globalDir: string;
  lockPath: string;
  runner?: RoleSessionRunner;
  branchEntries?: any[];
  initialTools?: string[];
  initialModel?: any;
  initialThinking?: string;
}) {
  const handlers = new Map<string, Array<(ev: any, ctx: any) => any>>();
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const sentMessages: Array<{ content: string; customType?: string }> = [];
  const entries = input.branchEntries ?? [];
  let activeTools = [...(input.initialTools ?? ["read", "write", "edit", "grep", "bash", "enhance_flow_start", "enhance_flow_status", "enhance_flow_steer", "enhance_flow_control", "enhance_handoff", "enhance_mandate", "enhance_job"])];
  let currentModel = input.initialModel ?? { provider: "openai", id: "gpt-default" };
  let currentThinking = input.initialThinking ?? "low";
  const allTools = [
    { name: "read" }, { name: "write" }, { name: "edit" }, { name: "grep" }, { name: "bash" },
    { name: "enhance_flow_start" }, { name: "enhance_flow_status" }, { name: "enhance_flow_steer" }, { name: "enhance_flow_control" },
    { name: "enhance_handoff" }, { name: "enhance_mandate" }, { name: "enhance_job" },
  ];

  const pi: any = {
    cwd: input.cwd,
    on(event: string, fn: (ev: any, ctx: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand(name: string, spec: any) { commands.set(name, spec); },
    registerTool(spec: any) { tools.set(spec.name, spec); },
    sendMessage(msg: any) { sentMessages.push(msg); },
    appendEntry(customType: string, data: any) {
      entries.push({ type: "custom", id: `e-${entries.length + 1}`, customType, data });
    },
    getAllTools: () => allTools,
    getActiveTools: () => [...activeTools],
    setActiveTools: async (next: string[]) => { activeTools = [...next]; },
    setModel: async (m: any) => { currentModel = m; },
    getThinkingLevel: () => currentThinking,
    setThinkingLevel: (lvl: string) => { currentThinking = lvl; },
    pi: { settings: {} },
  };

  ompEnhance(pi, {
    globalRolesDir: input.globalDir,
    builtinRolesDir,
    pluginLockPath: input.lockPath,
    ...(input.runner ? { runnerFactory: () => input.runner! } : {}),
  });

  const emit = async (event: string, ev: any, ctx: any) => {
    let last: any;
    for (const fn of handlers.get(event) ?? []) last = await fn(ev, ctx);
    return last;
  };

  const makeCtx = (opts: {
    sessionId?: string;
    hasUI?: boolean;
    isProjectTrusted?: ((dir?: string) => boolean) | boolean;
    confirm?: (title: string, msg: string) => Promise<boolean>;
    models?: Record<string, any>;
  } = {}) => {
    const statuses = new Map<string, string | undefined>();
    const warnings: string[] = [];
    const modelMap = opts.models ?? {
      "@slow": { provider: "openai", id: "gpt-slow" },
      "@smol": { provider: "openai", id: "gpt-smol" },
      "@advisor": { provider: "openai", id: "gpt-advisor" },
    };
    const trustFn = typeof opts.isProjectTrusted === "function"
      ? opts.isProjectTrusted
      : typeof opts.isProjectTrusted === "boolean"
        ? () => opts.isProjectTrusted
        : undefined;
    const ctx: any = {
      cwd: input.cwd,
      hasUI: opts.hasUI ?? false,
      get model() { return currentModel; },
      models: {
        resolve: (spec: string) => modelMap[spec],
        list: () => [currentModel, ...Object.values(modelMap)],
      },
      sessionManager: {
        getSessionId: () => opts.sessionId ?? "sess-1",
        getBranch: () => entries,
      },
      ui: {
        setStatus: (k: string, v: string | undefined) => statuses.set(k, v),
        setWidget: () => {},
        notify: (m: string) => warnings.push(m),
        ...(opts.confirm ? { confirm: opts.confirm } : {}),
      },
      ...(trustFn ? { isProjectTrusted: trustFn } : {}),
    };
    return { ctx, statuses, warnings };
  };

  return {
    pi, commands, tools, sentMessages, entries, emit, makeCtx,
    getActiveTools: () => [...activeTools],
    getModel: () => currentModel,
    setHostModel: (m: any) => { currentModel = m; },
    getThinking: () => currentThinking,
  };
}

describe("Phase 24 — Settings parsing, open-session hot-reload, trust rollback & cross-project routing", () => {
  test("1. normalizes defaultRole on/off synonyms without semantic inversion, parses case-insensitive/string types, resets supervisorModel, and warns on invalid values", () => {
    const root = makeTempDir("p24-settings");
    const cwd = path.join(root, "proj");
    const lockPath = path.join(root, "omp-plugins.lock.json");
    mkdirSync(path.join(cwd, ".git"), { recursive: true });

    for (const offVal of ["off", "OFF", "false", "FALSE", "none", "null", "0", "no", "disabled", "", false, null]) {
      writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: offVal } } }));
      const s = loadEnhanceSettings({ cwd, pluginLockPath: lockPath });
      expect(s.defaultRole).toBeNull();
    }

    for (const onVal of ["on", "ON", "true", "TRUE", "1", "yes", "enabled", true]) {
      writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: onVal } } }));
      const s = loadEnhanceSettings({ cwd, pluginLockPath: lockPath });
      expect(s.defaultRole).toBe("coordinator");
    }

    // Case-insensitive enums + numeric/boolean string coercion + project supervisorModel reset
    writeText(lockPath, JSON.stringify({
      settings: {
        "omp-enhance": {
          defaultRole: "on",
          showStatusBar: "false",
          supervisorEnabled: "FALSE",
          supervisorModel: "@slow",
          supervisorThinking: "HIGH",
          supervisorInitialDelaySec: "45",
          flowMaxRepairRounds: "4",
          flowRoutingMode: "Manual",
        },
      },
    }));
    const w1: string[] = [];
    const parsed = loadEnhanceSettings({ cwd, pluginLockPath: lockPath, onWarning: (w) => w1.push(w) });
    expect(parsed).toEqual({
      defaultRole: "coordinator",
      showStatusBar: false,
      supervisorEnabled: false,
      supervisorModel: "@slow",
      supervisorThinking: "high",
      supervisorInitialDelaySec: 45,
      flowMaxRepairRounds: 4,
      flowRoutingMode: "manual",
      brainModel: "",
      workerModel: "",
      escalateToBrainAfterFailures: 2,
      enabledPacks: [],
      flowMaxCostUsd: 0,
      flowMaxWallClockSec: 0,
      maxConcurrentFlows: 4,
      soloBlindCritiqueMode: "auto",
      inheritSafeExtensions: false,
    });
    expect(w1).toHaveLength(0);

    // Project override can clear global supervisorModel back to default using "" or null
    writeText(path.join(cwd, ".omp", "plugin-overrides.json"), JSON.stringify({
      settings: { "omp-enhance": { supervisorModel: "", flowRoutingMode: "ASK" } },
    }));
    const overridden = loadEnhanceSettings({ cwd, pluginLockPath: lockPath });
    expect(overridden.supervisorModel).toBe(DEFAULT_ENHANCE_SETTINGS.supervisorModel);
    expect(overridden.flowRoutingMode).toBe("ask");

    // Invalid values are ignored with diagnostic warnings
    writeText(path.join(cwd, ".omp", "plugin-overrides.json"), JSON.stringify({
      settings: {
        "omp-enhance": {
          defaultRole: 123,
          showStatusBar: "maybe",
          supervisorThinking: "ultra",
          supervisorInitialDelaySec: "abc",
          flowRoutingMode: "yolo",
        },
      },
    }));
    const w2: string[] = [];
    const withInvalid = loadEnhanceSettings({ cwd, pluginLockPath: lockPath, onWarning: (w) => w2.push(w) });
    expect(withInvalid.defaultRole).toBe("coordinator");
    expect(withInvalid.flowRoutingMode).toBe("manual");
    expect(withInvalid.supervisorThinking).toBe("high");
    expect(w2.length).toBe(5);

    // Unknown role id warns and falls back to coordinator
    const roles = discoverRoles({ cwd, globalRolesDir: path.join(root, "global"), builtinRolesDir });
    const roleWarns: string[] = [];
    expect(resolveDefaultRoleId(roles, { ...DEFAULT_ENHANCE_SETTINGS, defaultRole: "coordinater" }, (w) => roleWarns.push(w))).toBe("coordinator");
    expect(roleWarns[0]).toContain("coordinater");

    expect(stricterRoutingMode("auto", "manual")).toBe("manual");
    expect(stricterRoutingMode("auto", "ask")).toBe("ask");
    expect(stricterRoutingMode("manual", "auto")).toBe("manual");
    expect(stricterRoutingMode("ask", "manual")).toBe("manual");
  });

  test("2. hot-reloads defaultRole changes (off -> on -> off) in an already-open session while respecting explicit /coord off overrides", async () => {
    const root = makeTempDir("p24-hotreload");
    const cwd = path.join(root, "proj");
    const globalDir = path.join(root, "global");
    const lockPath = path.join(root, "omp-plugins.lock.json");
    mkdirSync(cwd, { recursive: true });
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "off" } } }));

    const h = createHarness({ cwd, globalDir, lockPath });
    const { ctx, statuses } = h.makeCtx({ hasUI: true });

    await h.emit("session_start", {}, ctx);
    expect(await h.emit("before_agent_start", { systemPrompt: ["Base"] }, ctx)).toBeUndefined();
    expect(h.getActiveTools()).toContain("write");

    // User flips defaultRole -> "on" in /settings while session stays open!
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "on" } } }));
    const turn2 = await h.emit("before_agent_start", { systemPrompt: ["Base"] }, ctx);
    expect(turn2?.systemPrompt?.join("\n")).toContain("Role: coordinator");
    expect(h.getActiveTools()).not.toContain("write");
    expect(statuses.get("omp-enhance")).toContain("enhance:coordinator");

    // User flips defaultRole -> "false" (off synonym) while session stays open!
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "false" } } }));
    const turn3 = await h.emit("before_agent_start", { systemPrompt: ["Base"] }, ctx);
    expect(turn3).toBeUndefined();
    expect(h.getActiveTools()).toContain("write");
    expect(statuses.get("omp-enhance")).toBeUndefined();

    // User explicitly runs /coord off -> subsequent defaultRole="on" MUST NOT override explicit session choice!
    await h.commands.get("coord")!.handler("off", ctx);
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "on" } } }));
    const turn4 = await h.emit("before_agent_start", { systemPrompt: ["Base"] }, ctx);
    expect(turn4).toBeUndefined();
    expect(h.getActiveTools()).toContain("write");
    await h.emit("session_shutdown", {}, ctx);
  });

  test("3. hot-reloads active role YAML model/thinking/tools edits on disk while preserving manual /model on stance-only edits, and rolls back deleted YAML", async () => {
    const root = makeTempDir("p24-yaml-hotreload");
    const cwd = path.join(root, "proj");
    const globalDir = path.join(root, "global");
    const lockPath = path.join(root, "omp-plugins.lock.json");
    mkdirSync(cwd, { recursive: true });
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator" } } }));

    const h = createHarness({ cwd, globalDir, lockPath });
    const { ctx } = h.makeCtx({ hasUI: true });
    await h.emit("session_start", {}, ctx);
    expect(h.getModel().id).toBe("gpt-default");
    expect(h.getThinking()).toBe("low");

    // Edit global coordinator.yaml on disk to bind model=@slow & thinking=high
    const coordYaml = path.join(globalDir, "coordinator.yaml");
    const makeCoordYaml = (model: string, thinking: string, stance: string) => [
      "id: coordinator",
      "name: Custom Coord",
      "description: Custom Coord",
      `model: "${model}"`,
      `thinking: ${thinking}`,
      "stance: |",
      `  ${stance}`,
      "method:",
      "  - Plan and dispatch",
      "permissions:",
      "  dispatch: true",
      "  tools: [read, grep]",
      "  writable: []",
      '  protected: ["**"]',
      "exit:",
      "  require_tool_evidence: false",
    ].join("\n") + "\n";
    writeText(coordYaml, makeCoordYaml("@slow", "high", "STANCE_V1"));

    const t1 = await h.emit("before_agent_start", { systemPrompt: ["Base"] }, ctx);
    expect(h.getModel().id).toBe("gpt-slow");
    expect(h.getThinking()).toBe("high");
    expect(t1?.systemPrompt?.join("\n")).toContain("STANCE_V1");

    // User manually changes model; stance-only YAML edit MUST preserve manual /model while updating prompt
    h.setHostModel({ provider: "anthropic", id: "claude-manual" });
    await h.emit("before_agent_start", { systemPrompt: ["Base"] }, ctx);
    writeText(coordYaml, makeCoordYaml("@slow", "high", "STANCE_V2"));
    const t2 = await h.emit("before_agent_start", { systemPrompt: ["Base"] }, ctx);
    expect(h.getModel().id).toBe("claude-manual");
    expect(t2?.systemPrompt?.join("\n")).toContain("STANCE_V2");

    // Change model again on disk and run /coord (already in coordinator) -> immediately hot-applies!
    writeText(coordYaml, makeCoordYaml("@smol", "medium", "STANCE_V3"));
    await h.commands.get("coord")!.handler("", ctx);
    expect(h.getModel().id).toBe("gpt-smol");
    expect(h.getThinking()).toBe("medium");

    // External deletion of active custom role YAML restores baseline tools/model when defaultRole=off
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "off" } } }));
    const customYaml = path.join(globalDir, "temp-lead.yaml");
    writeText(customYaml, [
      "id: temp-lead",
      "name: Temp Lead",
      "description: Temp Lead",
      'model: "@slow"',
      "thinking: xhigh",
      "stance: Lead",
      "method:",
      "  - Review carefully",
      "permissions:",
      "  tools: [read]",
      "  writable: []",
      '  protected: ["**"]',
      "exit:",
      "  require_tool_evidence: false",
    ].join("\n") + "\n");
    await h.commands.get("role")!.handler("temp-lead --foreground", ctx);
    expect(h.getModel().id).toBe("gpt-slow");
    expect(h.getActiveTools()).not.toContain("write");

    rmSync(customYaml, { force: true });
    const tAfterDel = await h.emit("before_agent_start", { systemPrompt: ["Base"] }, ctx);
    expect(tAfterDel).toBeUndefined();
    expect(h.getActiveTools()).toContain("write");
    expect(h.getModel().id).toBe("claude-manual");
    await h.emit("session_shutdown", {}, ctx);
  });

  test("4. /coord trust & /coord untrust immediately re-apply and roll back project defaultRole, role overrides, and Tab completions", async () => {
    const root = makeTempDir("p24-trust-live");
    const cwd = path.join(root, "proj");
    const fakeHome = path.join(root, "home");
    const globalDir = path.join(fakeHome, ".omp", "enhance", "roles");
    const lockPath = path.join(root, "omp-plugins.lock.json");
    mkdirSync(cwd, { recursive: true });
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "off" } } }));
    writeText(path.join(cwd, ".omp", "plugin-overrides.json"), JSON.stringify({
      settings: { "omp-enhance": { defaultRole: "coordinator" } },
    }));
    writeText(path.join(cwd, ".omp", "roles", "coordinator.yaml"), [
      "id: coordinator",
      "name: Project Coord",
      "description: Project Coord",
      'model: "@slow"',
      "thinking: high",
      "stance: Project Coord",
      "method:",
      "  - Plan and delegate",
      "permissions:",
      "  dispatch: true",
      "  tools: [read]",
      "  writable: []",
      '  protected: ["**"]',
      "exit:",
      "  require_tool_evidence: false",
    ].join("\n") + "\n");
    writeText(path.join(cwd, ".omp", "roles", "proj-only.yaml"), [
      "id: proj-only",
      "name: Proj Only",
      "description: Proj Only",
      'model: "@smol"',
      "stance: Proj Only",
      "method:",
      "  - Inspect project files",
      "permissions:",
      "  tools: [read]",
      "  writable: []",
      '  protected: ["**"]',
      "exit:",
      "  require_tool_evidence: false",
    ].join("\n") + "\n");

    const prevHome = process.env.OMP_ENHANCE_HOME;
    process.env.OMP_ENHANCE_HOME = fakeHome;
    try {
      const h = createHarness({ cwd, globalDir, lockPath });
      const { ctx } = h.makeCtx({ hasUI: true, isProjectTrusted: false });
      await h.emit("session_start", {}, ctx);

      // Untrusted initially -> project defaultRole & roles ignored; Tab completion hides proj-only
      expect(h.getActiveTools()).toContain("write");
      expect(h.getModel().id).toBe("gpt-default");
      expect(h.commands.get("role")!.getArgumentCompletions!("proj-").map((c: any) => c.value)).toEqual([]);

      // /coord trust -> immediately activates project defaultRole=coordinator + @slow model + Tab shows proj-only
      await h.commands.get("coord")!.handler("trust", ctx);
      expect(h.getModel().id).toBe("gpt-slow");
      expect(h.getThinking()).toBe("high");
      expect(h.getActiveTools()).not.toContain("write");
      expect(h.commands.get("role")!.getArgumentCompletions!("proj-").map((c: any) => c.value)).toEqual(["proj-only"]);

      // Activate project-only role, then /coord untrust -> immediately rolls back tools & model and hides from Tab!
      await h.commands.get("role")!.handler("proj-only --foreground", ctx);
      expect(h.getModel().id).toBe("gpt-smol");
      await h.commands.get("coord")!.handler("untrust", ctx);
      expect(h.getActiveTools()).toContain("write");
      expect(h.getModel().id).toBe("gpt-default");
      expect(h.getThinking()).toBe("low");
      expect(h.commands.get("role")!.getArgumentCompletions!("proj-").map((c: any) => c.value)).toEqual([]);
      await h.emit("session_shutdown", {}, ctx);
    } finally {
      if (prevHome === undefined) delete process.env.OMP_ENHANCE_HOME;
      else process.env.OMP_ENHANCE_HOME = prevHome;
    }
  });

  test("5. /role delete does not lock fallback role, and Role Studio delete resolves defaultRole='on' consistently", async () => {
    const root = makeTempDir("p24-delete");
    const cwd = path.join(root, "proj");
    const globalDir = path.join(root, "global");
    const lockPath = path.join(root, "omp-plugins.lock.json");
    mkdirSync(cwd, { recursive: true });
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "on" } } }));

    const h = createHarness({ cwd, globalDir, lockPath });
    const { ctx } = h.makeCtx({ hasUI: false });
    await h.emit("session_start", {}, ctx);
    await h.commands.get("role")!.handler("create lead-x --project Custom lead", ctx);
    await h.commands.get("role")!.handler("lead-x --foreground", ctx);
    const entriesBeforeDelete = h.entries.length;

    await h.commands.get("role")!.handler("delete lead-x", ctx);
    // Must NOT append a locking omp-enhance-role entry!
    expect(h.entries.length).toBe(entriesBeforeDelete);
    const tAfter = await h.emit("before_agent_start", { systemPrompt: ["Base"] }, ctx);
    expect(tAfter?.systemPrompt?.join("\n")).toContain("Role: coordinator");

    // Changing global defaultRole -> off MUST now take effect immediately
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "off" } } }));
    expect(await h.emit("before_agent_start", { systemPrompt: ["Base"] }, ctx)).toBeUndefined();
    await h.emit("session_shutdown", {}, ctx);

    // Role Studio legacy deps (without syncActiveRole) also resolves defaultRole="on" via resolveDefaultRoleId
    writeText(path.join(globalDir, "studio-custom.yaml"), [
      "id: studio-custom", "name: Studio Custom", "description: Studio Custom",
      "stance: Custom", "method:", "  - Audit", "permissions:", "  tools: [read]", "  writable: []", '  protected: ["**"]',
      "exit:", "  require_tool_evidence: false",
    ].join("\n") + "\n");
    let rolesMap = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir });
    const activated: Array<string | null> = [];
    const studioDeps: RoleStudioDeps = {
      cwd, globalRolesDir: globalDir, builtinRolesDir, pi: h.pi,
      ctx: {
        hasUI: true,
        ui: {
          select: async () => "删除自定义角色",
          confirm: async () => true,
          notify: () => {},
        },
      },
      getRoles: () => rolesMap,
      refreshRoles: () => (rolesMap = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir })),
      getSettings: () => ({ ...DEFAULT_ENHANCE_SETTINGS, defaultRole: "on" }),
      getActiveRoleId: () => "studio-custom",
      activateRole: async (id) => { activated.push(id); },
    };
    await openRoleEditor("studio-custom", studioDeps);
    expect(activated).toEqual(["coordinator"]);
  });

  test("6. enforces stricter target project flowRoutingMode on cross-project dispatch, honors ask on enhance_handoff(delegateNow), and displays accurate /coord status", async () => {
    const root = makeTempDir("p24-routing-status");
    const cwdA = path.join(root, "proj-a");
    const cwdB = path.join(root, "proj-b");
    const fakeHome = path.join(root, "home");
    const globalDir = path.join(fakeHome, ".omp", "enhance", "roles");
    const lockPath = path.join(root, "omp-plugins.lock.json");
    mkdirSync(cwdA, { recursive: true });
    mkdirSync(cwdB, { recursive: true });
    writeText(lockPath, JSON.stringify({
      settings: { "omp-enhance": { defaultRole: "on", flowRoutingMode: "auto", supervisorEnabled: false } },
    }));
    writeText(path.join(cwdB, ".omp", "plugin-overrides.json"), JSON.stringify({
      settings: { "omp-enhance": { flowRoutingMode: "manual" } },
    }));

    let runnerCalls = 0;
    const stubRunner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        runnerCalls += 1;
        const call = { toolCallId: `rc-${runnerCalls}`, toolName: "read", isError: false, touchedPaths: [], timestamp: new Date().toISOString() };
        const env = createAndVerifyHandoff({
          store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
          toTarget: stepCtx.toTarget, verdict: "ready", summary: "ok", observedCalls: [call],
        });
        return { envelope: env, observedCalls: [call], assistantText: "ok", usage: null };
      },
    };

    const prevHome = process.env.OMP_ENHANCE_HOME;
    process.env.OMP_ENHANCE_HOME = fakeHome;
    try {
      const h = createHarness({ cwd: cwdA, globalDir, lockPath, runner: stubRunner });
      const { ctx } = h.makeCtx({ hasUI: false, isProjectTrusted: () => true });
      await h.emit("session_start", {}, ctx);

      // /coord status reflects normalized defaultRole=coordinator and supervisorEnabled=false
      const cmdOutFile = path.join(root, "cmd-out.txt");
      const prevCmdOut = process.env.OMP_ENHANCE_CMD_OUT;
      process.env.OMP_ENHANCE_CMD_OUT = cmdOutFile;
      try {
        await h.commands.get("coord")!.handler("status", ctx);
      } finally {
        if (prevCmdOut === undefined) delete process.env.OMP_ENHANCE_CMD_OUT;
        else process.env.OMP_ENHANCE_CMD_OUT = prevCmdOut;
      }
      const statusText = h.sentMessages.at(-1)!.content;
      expect(statusText).toContain("默认模式=coordinator");
      expect(statusText).toContain("督导=已关闭");
      expect(readFileSync(cmdOutFile, "utf8")).toContain("supervisorEnabled=false");

      // Trust project B -> B's flowRoutingMode=manual MUST block auto-dispatch from A!
      await h.commands.get("coord")!.handler(`trust ${cwdB}`, ctx);
      const manualBlocked = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("fl-1", {
        cwd: cwdB, roles: ["reviewer"], goal: "Audit B", wait: true,
      }, null, null, ctx)).content[0].text);
      expect(manualBlocked.started).toBe(false);
      expect(manualBlocked.blockedByRoutingMode).toBe("manual");
      expect(runnerCalls).toBe(0);

      // Change B's override to flowRoutingMode=ask -> headless cross-project dispatch MUST require confirmation!
      writeText(path.join(cwdB, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-enhance": { flowRoutingMode: "ask" } },
      }));
      const askBlocked = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("fl-2", {
        cwd: cwdB, roles: ["reviewer"], goal: "Audit B", wait: true,
      }, null, null, ctx)).content[0].text);
      expect(askBlocked.started).toBe(false);
      expect(askBlocked.requiresConfirmation).toBe(true);
      expect(runnerCalls).toBe(0);

      // enhance_handoff(delegateNow=true) under flowRoutingMode=ask enforces confirmation (headless + UI decline/accept)
      writeText(lockPath, JSON.stringify({
        settings: { "omp-enhance": { defaultRole: "planner", flowRoutingMode: "ask", supervisorEnabled: false } },
      }));
      await h.emit("before_agent_start", { systemPrompt: ["Base"] }, ctx);
      await h.emit("tool_execution_end", { toolCallId: "tc-r1", toolName: "read", args: { path: "README.md" }, isError: false }, ctx);
      const askHandoff = JSON.parse((await h.tools.get("enhance_handoff")!.execute("ho-1", {
        verdict: "ready", summary: "Consult reviewer", toTarget: "reviewer", delegateNow: true,
      }, null, null, ctx)).content[0].text);
      expect(askHandoff.started).toBe(false);
      expect(askHandoff.requiresConfirmation).toBe(true);
      expect(runnerCalls).toBe(0);

      const { ctx: declineCtx } = h.makeCtx({ hasUI: true, confirm: async () => false });
      const declinedHandoff = JSON.parse((await h.tools.get("enhance_handoff")!.execute("ho-2", {
        verdict: "ready", summary: "Consult reviewer", toTarget: "reviewer", delegateNow: true,
      }, null, null, declineCtx)).content[0].text);
      expect(declinedHandoff.started).toBe(false);
      expect(declinedHandoff.declined).toBe(true);
      expect(runnerCalls).toBe(0);

      const confirmedHandoff = JSON.parse((await h.tools.get("enhance_handoff")!.execute("ho-3", {
        verdict: "ready", summary: "Consult reviewer", toTarget: "reviewer", delegateNow: true, confirmed: true,
      }, null, null, ctx)).content[0].text);
      expect(confirmedHandoff.delegated?.ok).toBe(true);
      expect(runnerCalls).toBe(1);

      await h.emit("session_shutdown", {}, ctx);
    } finally {
      if (prevHome === undefined) delete process.env.OMP_ENHANCE_HOME;
      else process.env.OMP_ENHANCE_HOME = prevHome;
    }
  });
});
