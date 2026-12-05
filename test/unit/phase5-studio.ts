import { studioRoleWrites } from "../../src/omp/studio-settings.ts";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { checkToolCallAllowed, DEFAULT_READONLY_TOOLS, resolveRoleActiveTools, TurnTracker } from "../../src/core/policy.ts";
import { DEFAULT_ENHANCE_SETTINGS, resolveModelSpec } from "../../src/core/settings.ts";
import { cloneRoleSpec, discoverRoles, listUserVisibleRoles, parseRoleYaml, resetRoleOverride, serializeRoleYaml } from "../../src/roles/loader.ts";
import { parseOverlayKey } from "../../src/ui/kit.ts";
import { openRoleEditor, openRoleStudioHome, parseProtectedGlobInput, parseWritableGlobInput, type RoleStudioDeps } from "../../src/ui/role-studio.ts";

import { builtinRolesDir, tempDir } from "./phase5-fixtures.ts";

export function studioTests() {
  function createStudioHarness(cwd: string, globalDir: string, hostToolNames: string[]) {
    let roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir });
    let activeRoleId: string | null = null;
    const activeToolHistory: string[][] = [];
    const modelHistory: unknown[] = [];
    const notifications: Array<{ text: string; level?: string }> = [];

    const pi = {
      getAllTools: () => hostToolNames.map((name) => ({ name })),
      async setActiveTools(names: string[]) { activeToolHistory.push(names); },
      async setModel(m: unknown) { modelHistory.push(m); },
      setThinkingLevel() {},
      getThinkingLevel: () => "medium",
    };

    const makeDeps = (ctx: any): RoleStudioDeps => ({
      writes: studioRoleWrites,
      cwd,
      globalRolesDir: globalDir,
      builtinRolesDir,
      pi,
      ctx,
      getRoles: () => roles,
      refreshRoles: () => {
        roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir });
        return roles;
      },
      getSettings: () => ({ ...DEFAULT_ENHANCE_SETTINGS, supervisorModel: "@slow", supervisorThinking: "low" }),
      getActiveRoleId: () => activeRoleId,
      async activateRole(id: string | null) {
        activeRoleId = id;
        const r = id ? roles.get(id) ?? null : null;
        await pi.setActiveTools(r ? resolveRoleActiveTools(r, hostToolNames) : hostToolNames);
        if (r?.model && r.model !== "inherit") {
          const resolved = resolveModelSpec(r.model, ctx);
          if (resolved) await pi.setModel(resolved);
        }
      },
    });

    return { makeDeps, getRoles: () => roles, getActiveRoleId: () => activeRoleId, activeToolHistory, modelHistory, notifications };
  }

  test("validates every ui.select option strictly, preserves brace globs, maps Protected '*' -> ['**'], and handles supervisor CoW/inherit/reset", async () => {
    expect(parseProtectedGlobInput("*")).toEqual(["**"]);
    expect(parseProtectedGlobInput("all")).toEqual(["**"]);
    expect(parseProtectedGlobInput("none")).toBeUndefined();
    expect(parseProtectedGlobInput("src/**/*.{ts,tsx}, config/**")).toEqual(["src/**/*.{ts,tsx}", "config/**"]);
    expect(parseWritableGlobInput("*")).toBeUndefined();
    expect(parseWritableGlobInput("none")).toEqual([]);
    expect(parseWritableGlobInput("src/**/*.{ts,tsx}, test/**")).toEqual(["src/**/*.{ts,tsx}", "test/**"]);

    const root = tempDir();
    const cwd = path.join(root, "workspace");
    const globalDir = path.join(root, "global-roles");
    mkdirSync(cwd, { recursive: true });

    const builtinReviewerPath = path.join(builtinRolesDir, "reviewer.yaml");
    const builtinReviewerHashBefore = createHash("sha256").update(readFileSync(builtinReviewerPath)).digest("hex");

    const h = createStudioHarness(cwd, globalDir, ["read", "grep", "edit", "write", "bash", "enhance_mandate"]);

    // Strict selectQueue: EVERY non-undefined choice MUST exist verbatim in `_options`!
    const selectQueue: Array<string | undefined> = [
      "+ 新建自定义专员...",
      "project (.omp/roles)",
      "readonly (工作区只读，保留已授权 MCP，外部操作仍可能写入)",
      "@slow",
      "高级路径与工具设置",
      `可用工具列表: [${[...DEFAULT_READONLY_TOOLS].join(", ")}]`,
      "bash", // toggle bash ON while preserving unloaded DEFAULT_READONLY_TOOLS (glob, find, lsp, task, wait)!
      "✓ 保存工具勾选",
      "受保护路径 Globs: [**]",
      "可写路径 Globs: [readonly]",
      "返回", // back from 高级路径与工具设置
      "编辑完整 YAML...",
      "返回", // exit role editor (note: non-dispatch specialist omits "在当前会话启用")
      undefined, // exit studio home
    ];
    const inputQueue: Array<string | undefined> = [
      "sec-audit",
      "Security auditor",
      "*",                          // Protected globs: '*' MUST become ["**"], NOT deleted!
      "src/**/*.{ts,tsx}, test/**", // Brace-safe writable globs!
    ];
    let editorAttempt = 0;
    const specialistEditorMenus: string[][] = [];

    const ctx = {
      cwd,
      hasUI: true,
      model: "base-model",
      models: {
        resolve: (spec: string) => (spec === "@slow" ? "resolved-slow-model" : undefined),
        list: () => [{ provider: "openai-codex", id: "gpt-6.1-sol" }],
      },
      ui: {
        async select(title: string, options: string[]) {
          // Internal supervisor must NEVER appear in Role Studio picker options
          expect(options.some((opt) => opt.includes("supervisor"))).toBe(false);
          if (title.startsWith("Role Studio · ") && !title.includes("[总控入口]")) specialistEditorMenus.push(options);
          const next = selectQueue.shift();
          if (next !== undefined) {
            expect(options).toContain(next);
          }
          return next;
        },
        async input() { return inputQueue.shift(); },
        async editor(_title: string, prefill: string) {
          editorAttempt += 1;
          if (editorAttempt === 1) return `${prefill}\nunknown_field: 123\n`;
          return prefill.replace("\nunknown_field: 123\n", "\n").replaceAll("Security auditor", "Hardened security auditor");
        },
        async confirm() { return true; },
        notify(text: string, level?: string) { h.notifications.push({ text, level }); },
      },
    };

    await openRoleStudioHome(h.makeDeps(ctx));

    // Non-dispatch specialist editor omits foreground activation item and uses natural Chinese labels
    expect(specialistEditorMenus.length).toBeGreaterThan(0);
    for (const menu of specialistEditorMenus) {
      expect(menu.some((opt) => opt.includes("在当前会话启用") || opt.includes("Activate"))).toBe(false);
      expect(menu.some((opt) => opt.startsWith("模型绑定:"))).toBe(true);
      expect(menu.some((opt) => opt.startsWith("推理档位:"))).toBe(true);
      expect(menu.some((opt) => opt.startsWith("权限边界预设:"))).toBe(true);
      expect(menu).toContain("高级路径与工具设置");
      expect(menu).toContain("编辑完整 YAML...");
      expect(menu).toContain("拷贝为新角色...");
      expect(menu).toContain("返回");
    }

    const createdPath = path.join(cwd, ".omp", "roles", "sec-audit.yaml");
    expect(existsSync(createdPath)).toBe(true);
    const parsedCreated = parseRoleYaml(readFileSync(createdPath, "utf8"), "project", createdPath);
    expect(parsedCreated.model).toBe("@slow");
    expect(parsedCreated.description).toBe("Hardened security auditor");
    // Unloaded tools (find, glob, lsp, web_search, fetch, web_fetch, task, wait) were NOT wiped when toggling bash!
    expect(parsedCreated.permissions.tools).toEqual([...DEFAULT_READONLY_TOOLS, "bash"].sort());
    expect(parsedCreated.permissions.protected).toEqual(["**"]);
    expect(parsedCreated.permissions.writable).toEqual(["src/**/*.{ts,tsx}", "test/**"]);
    expect(h.notifications.some((n) => n.level === "warning" && n.text.includes("unknown_field"))).toBe(true);

    // Internal supervisor is hidden from Role Studio editor (managed via /settings -> Plugins -> omp-enhance)
    await openRoleEditor("supervisor", h.makeDeps(ctx));
    expect(existsSync(path.join(globalDir, "supervisor.yaml"))).toBe(false);
    expect(h.notifications.some((n) => n.text.includes("/settings"))).toBe(true);

    // Coordinator editor DOES expose foreground activation and CoW preserves permissions.dispatch: true
    selectQueue.push('在当前会话启用 "coordinator"', "模型绑定: inherit", "@slow", "返回");
    await openRoleEditor("coordinator", h.makeDeps(ctx));
    expect(h.getActiveRoleId()).toBe("coordinator");
    expect(h.modelHistory).toEqual(["resolved-slow-model"]);
    const coordOverridePath = path.join(globalDir, "coordinator.yaml");
    const coordSaved = parseRoleYaml(readFileSync(coordOverridePath, "utf8"), "global", coordOverridePath);
    expect(coordSaved.model).toBe("@slow");
    expect(coordSaved.permissions.dispatch).toBe(true);
    resetRoleOverride({ id: "coordinator", targetDir: globalDir });

    // 3) Copy-on-Write on builtin reviewer + defensive confirm (false/undefined refuses reset) + true resets & re-activates
    await h.makeDeps(ctx).activateRole("reviewer");
    selectQueue.push("模型绑定: inherit", "@slow", "返回");
    await openRoleEditor("reviewer", h.makeDeps(ctx));
    const globalReviewerPath = path.join(globalDir, "reviewer.yaml");
    expect(existsSync(globalReviewerPath)).toBe(true);
    expect(createHash("sha256").update(readFileSync(builtinReviewerPath)).digest("hex")).toBe(builtinReviewerHashBefore);

    // If ui.confirm is missing/undefined, Reset override fails closed and keeps override intact
    const noConfirmCtx = { ...ctx, ui: { ...ctx.ui, confirm: undefined } };
    selectQueue.push("恢复内置默认", "返回");
    await openRoleEditor("reviewer", h.makeDeps(noConfirmCtx));
    expect(existsSync(globalReviewerPath)).toBe(true);

    // With confirm() === true, Reset deletes override and re-runs activateRole("reviewer")
    const prevActivations = h.activeToolHistory.length;
    selectQueue.push("恢复内置默认", "返回");
    await openRoleEditor("reviewer", h.makeDeps(ctx));
    expect(existsSync(globalReviewerPath)).toBe(false);
    expect(h.activeToolHistory.length).toBeGreaterThan(prevActivations);
    expect(resetRoleOverride({ id: "reviewer", targetDir: globalDir })).toBe(false);

    // Check serializeRoleYaml rejects invalid thinking level on parse
    const badYaml = serializeRoleYaml({
      id: "qa", name: "QA", description: "QA", stance: "s", method: ["m"],
      permissions: {}, exit: { requireToolEvidence: false, criteria: [] },
    }).replace("id: qa", "id: qa\nthinking: ultra");
    expect(() => parseRoleYaml(badYaml, "global", path.join(globalDir, "qa.yaml"))).toThrow(/thinking must be one of/);
  });

  test("preserves unloaded YAML tools in custom checkbox overlay, supports Kitty colon subparams, and restricts subagents", async () => {
    const root = tempDir();
    const cwd = path.join(root, "workspace");
    const globalDir = path.join(root, "global-roles");
    mkdirSync(cwd, { recursive: true });

    // Only 4 tools loaded in session, while built-in qa has 11 tools in YAML!
    const h = createStudioHarness(cwd, globalDir, ["read", "grep", "bash", "task"]);
    const qaBefore = h.getRoles().get("qa")!;
    expect(qaBefore.permissions.tools).toHaveLength(11);

    // Verify subagent write-escalation guard on TurnTracker / checkToolCallAllowed
    const tracker = new TurnTracker();
    tracker.resetTurn(cwd);
    expect(checkToolCallAllowed(cwd, h.getRoles().get("dev")!, { toolName: "task", input: { agent: "sonic", task: "refactor" } }))
      .toEqual({ block: false });
    expect(checkToolCallAllowed(cwd, qaBefore, { toolName: "task", input: { agent: "scout", task: "scan" } }))
      .toEqual({ block: false });
    expect(checkToolCallAllowed(cwd, qaBefore, { toolName: "task", input: { agent: "sonic", task: "edit src" } }))
      .toMatchObject({ block: true });

    // Verify Kitty CSI-u parser including alternate/base-layout colon sub-parameters
    expect(parseOverlayKey("\x1b[27u")).toBe("escape");
    expect(parseOverlayKey("\x1b[27;1:1u")).toBe("escape");
    expect(parseOverlayKey("\x1b[27::27;1:1u")).toBe("escape");
    expect(parseOverlayKey("\x1b[27;1:3u")).toBeNull();
    expect(parseOverlayKey("\x1b[99;5u")).toBe("escape");
    expect(parseOverlayKey("\x1b[101:69:101;1:1;101u")).toBe("e");
    expect(parseOverlayKey("\x1b[32;1:1u")).toBe("space");
    expect(parseOverlayKey("\x1b[13;1:1u")).toBe("enter");

    // Visible order: [coordinator (0), planner (1), reviewer (2), verifier (3), vision (4), worker (5), algo (6), optimizer (7), dev (8), qa (9)]
    expect(listUserVisibleRoles(h.getRoles()).map((r) => r.id)).toEqual([
      "coordinator", "planner", "reviewer", "verifier", "vision", "worker", "algo", "optimizer", "dev", "qa",
    ]);

    // Drive custom overlay:
    // 1) Unified Enter semantics: Enter on coordinator (idx 0) ALWAYS opens openRoleEditor("coordinator"), where user can enable/disable it; pressing x returns to standard OMP!
    // 2) Move down 9 to qa (idx 9), press dead 'h' (ignored!), then Enter -> opens openRoleEditor("qa") directly WITHOUT foreground activation!
    const renderedFrames: string[][] = [];
    const customScripts: string[][] = [
      ["\x1b[13;1:1u"], // Enter on coordinator (idx 0) -> opens openRoleEditor("coordinator")
      ["\x1b[27u"],      // Esc closes studio after enabling coordinator inside editor
      ["x"],             // x switches back to off (null)
      [...Array(9).fill("\x1b[1;1:1B"), "h", "\x1b[13;1:1u"], // down 9 -> qa(9), 'h' is ignored, Enter opens editor!
      ["\x1b[32;1:1u", "\x1b[13;1:1u"],               // Space (uncheck `apply_patch`) + Enter in checkbox overlay
      ["\x1b[27::27;1:1u"],                           // Kitty Esc with colon sub-params exits studio cleanly!
    ];
    const selectScripts: Array<string | undefined> = [
      '在当前会话启用 "coordinator"',
      "返回",
      "高级路径与工具设置",
      `可用工具列表: [${qaBefore.permissions.tools!.join(", ")}]`,
      "返回",
      "返回",
    ];

    const ctx = {
      cwd,
      hasUI: true,
      ui: {
        async custom(factory: any) {
          const keys = customScripts.shift() ?? ["\x1b[27u"];
          let resolved: unknown;
          const comp = factory({ requestRender() {} }, { fg: (_c: string, s: string) => s, bold: (s: string) => s }, {}, (res: unknown) => {
            resolved = res;
          });
          renderedFrames.push(comp.render(110));
          for (const key of keys) comp.handleInput(key);
          return resolved;
        },
        async select(_title: string, options: string[]) {
          const next = selectScripts.shift();
          if (next !== undefined) expect(options).toContain(next);
          return next;
        },
        notify() {},
      },
    };

    await openRoleStudioHome(h.makeDeps(ctx));
    expect(h.getActiveRoleId()).toBe("coordinator");
    await openRoleStudioHome(h.makeDeps(ctx));
    expect(h.getActiveRoleId()).toBeNull();
    const homeLines = renderedFrames[0]!.join("\n");
    expect(homeLines).toContain("[总控入口] coordinator");
    expect(homeLines).toContain("[通用默认] planner");
    expect(homeLines).toContain("[通用默认] worker");
    expect(homeLines).toContain("[特化:software] qa");
    expect(homeLines).toContain("↑↓ 选择 · Enter 打开配置 · n 新建 · c 拷贝 · x 退回标准OMP · Esc/q 关闭面板");
    expect(homeLines).not.toContain("h 交接");
    expect(homeLines).not.toContain("x 关闭(Off)");
    expect(homeLines).not.toContain("supervisor");

    // Pressing Enter on specialist qa (idx 4) opens editor directly and keeps activeRoleId === null!
    await openRoleStudioHome(h.makeDeps(ctx));
    expect(h.getActiveRoleId()).toBeNull();
    const savedQaPath = path.join(globalDir, "qa.yaml");
    expect(existsSync(savedQaPath)).toBe(true);
    const savedQa = parseRoleYaml(readFileSync(savedQaPath, "utf8"), "global", savedQaPath);
    // CRITICAL REGRESSION CHECK (#11 B8.2 / Section 4.1):
    // Only `apply_patch` (index 0) was unchecked; ALL 10 other tools (including unloaded edit/write/glob/find/lsp/wait) are preserved!
    expect(savedQa.permissions.tools).toEqual([
      "bash", "edit", "find", "glob", "grep", "lsp", "read", "task", "wait", "write",
    ]);
    // Wave 2S: Role Studio edit & clone preserve required_tools (qa) and required_artifacts (algo)
    expect(savedQa.exit.requiredTools).toEqual(["bash"]);

    selectScripts.push("推理档位: inherit", "high", "返回");
    await openRoleEditor("algo", h.makeDeps(ctx));
    const savedAlgoPath = path.join(globalDir, "algo.yaml");
    const savedAlgo = parseRoleYaml(readFileSync(savedAlgoPath, "utf8"), "global", savedAlgoPath);
    expect(savedAlgo.thinking).toBe("high");
    expect(savedAlgo.exit.requiredArtifacts).toEqual(["algo_work/REPORT.md", "algo_work/runs/**/metrics.json"]);

    const builtinRoles = discoverRoles({ cwd, globalRolesDir: path.join(root, "empty-global"), builtinRolesDir });
    const clonedAlgo = cloneRoleSpec({ sourceRole: builtinRoles.get("algo")!, newId: "algo-ts", targetDir: globalDir });
    expect(clonedAlgo.role.exit.requiredArtifacts).toEqual(["algo_work/REPORT.md", "algo_work/runs/**/metrics.json"]);
    expect(clonedAlgo.role.exit.requireAlgoDeliverables).toBe(true);
    const clonedQa = cloneRoleSpec({ sourceRole: builtinRoles.get("qa")!, newId: "qa-strict", targetDir: globalDir });
    expect(clonedQa.role.exit.requiredTools).toEqual(["bash"]);
    expect(clonedQa.role.exit.requireTestExecution).toBe(true);
  });
}
