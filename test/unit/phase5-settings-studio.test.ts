import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DEFAULT_ENHANCE_SETTINGS, loadEnhanceSettings, normalizeModelSpec, resolveDefaultPluginLockPath, resolveModelSpec, resolveRoleRuntimeConfig } from "../../src/core/settings.ts";
import { ROLE_THINKING_LEVELS } from "../../src/core/types.ts";
import { discoverRoles, saveRoleSpec } from "../../src/roles/loader.ts";
import { modelSettingsReader } from "../../src/omp/host-adapter.ts";
import ompEnhance from "../../src/entry.ts";

import { repoRoot, builtinRolesDir, tempDir, writeText, cleanup } from "./phase5-fixtures.ts";
import { studioTests } from "./phase5-studio.ts";

afterEach(cleanup);

describe("package.json omp.settings parity & native OMP settings loader", () => {
  test("keeps package.json omp.settings keys, defaults, and thinking levels (including xhigh) in sync with runtime", () => {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
    const schema = pkg?.omp?.settings as Record<string, any>;
    expect(Object.keys(schema).sort()).toEqual(Object.keys(DEFAULT_ENHANCE_SETTINGS).sort());
    expect(schema.defaultRole.default).toBe("off");
    expect(DEFAULT_ENHANCE_SETTINGS.defaultRole).toBeNull();
    expect(schema.showStatusBar.default).toBe(DEFAULT_ENHANCE_SETTINGS.showStatusBar);
    expect(schema.supervisorEnabled.default).toBe(DEFAULT_ENHANCE_SETTINGS.supervisorEnabled);
    expect(schema.supervisorModel.default).toBe(DEFAULT_ENHANCE_SETTINGS.supervisorModel);
    expect(schema.supervisorThinking.default).toBe(DEFAULT_ENHANCE_SETTINGS.supervisorThinking);
    expect(schema.supervisorInitialDelaySec.default).toBe(DEFAULT_ENHANCE_SETTINGS.supervisorInitialDelaySec);
    expect(schema.flowMaxRepairRounds.default).toBe(DEFAULT_ENHANCE_SETTINGS.flowMaxRepairRounds);
    expect(schema.flowRoutingMode.default).toBe("auto");
    expect(DEFAULT_ENHANCE_SETTINGS.flowRoutingMode).toBe("auto");
    expect([...schema.supervisorThinking.values].sort()).toEqual([...ROLE_THINKING_LEVELS].sort());
    expect(schema.supervisorThinking.values).toContain("xhigh");
    expect(schema.supervisorThinking.values).toContain("max");
    expect(schema.supervisorThinking.values).toContain("auto");
    expect(schema.supervisorThinking.default).toBe("inherit");
  });

  test("uses OMP native lockfile + .omp/plugin-overrides.json exclusively, warns on deprecated .omp/enhance.yaml, clamps bounds, and gates untrusted projects", () => {
    const root = tempDir();
    const monorepoRoot = path.join(root, "repo");
    const cwd = path.join(monorepoRoot, "packages", "sub");
    const lockPath = path.join(root, "omp-plugins.lock.json");
    mkdirSync(path.join(monorepoRoot, ".git"), { recursive: true });
    mkdirSync(cwd, { recursive: true });

    expect(resolveDefaultPluginLockPath("work")).toContain(
      path.join(".omp", "profiles", "work", "plugins", "omp-plugins.lock.json"),
    );
    expect(loadEnhanceSettings({ cwd, pluginLockPath: lockPath })).toEqual(DEFAULT_ENHANCE_SETTINGS);

    writeText(lockPath, JSON.stringify({
      settings: {
        "omp-enhance": {
          defaultRole: "qa",
          showStatusBar: false,
          supervisorModel: "smol",
          supervisorInitialDelaySec: 1,
          flowMaxRepairRounds: 99,
        },
      },
    }));
    expect(loadEnhanceSettings({ cwd, pluginLockPath: lockPath })).toEqual({
      defaultRole: "qa",
      showStatusBar: false,
      supervisorEnabled: true,
      supervisorModel: "smol",
      supervisorThinking: "inherit",
      supervisorInitialDelaySec: 5,
      flowMaxRepairRounds: 10,
      flowRoutingMode: "auto",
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

    // Parent monorepo .omp/plugin-overrides.json applies to nested packages/sub cwd
    writeText(path.join(monorepoRoot, ".omp", "plugin-overrides.json"), JSON.stringify({
      settings: {
        "omp-enhance": {
          defaultRole: "off",
          supervisorEnabled: false,
          supervisorThinking: "xhigh",
          supervisorInitialDelaySec: 9999,
          flowMaxRepairRounds: -4,
          flowRoutingMode: "ask",
        },
      },
    }));
    expect(loadEnhanceSettings({ cwd, pluginLockPath: lockPath })).toEqual({
      defaultRole: null,
      showStatusBar: false,
      supervisorEnabled: false,
      supervisorModel: "smol",
      supervisorThinking: "xhigh",
      supervisorInitialDelaySec: 600,
      flowMaxRepairRounds: 0,
      flowRoutingMode: "ask",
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

    // Deprecated .omp/enhance.yaml is IGNORED (never applied!) and emits a single clear deprecation warning
    writeText(path.join(cwd, ".omp", "enhance.yaml"), [
      "defaultRole: reviewer",
      "supervisorModel: openai-codex/gpt-6.1-sol",
      "flowMaxRepairRounds: 4",
    ].join("\n"));
    const depWarnings: string[] = [];
    const withDeprecatedYaml = loadEnhanceSettings({
      cwd, pluginLockPath: lockPath, onWarning: (w) => depWarnings.push(w),
    });
    expect(withDeprecatedYaml).toEqual({
      defaultRole: null,
      showStatusBar: false,
      supervisorEnabled: false,
      supervisorModel: "smol",
      supervisorThinking: "xhigh",
      supervisorInitialDelaySec: 600,
      flowMaxRepairRounds: 0,
      flowRoutingMode: "ask",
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
    expect(depWarnings).toHaveLength(1);
    expect(depWarnings[0]).toContain("Deprecated config file");
    expect(depWarnings[0]).toContain("enhance.yaml");
    expect(depWarnings[0]).toContain("plugin-overrides.json");

    // Untrusted workspace (isProjectTrusted: false) ignores .omp/plugin-overrides.json!
    const warnings: string[] = [];
    const untrusted = loadEnhanceSettings({
      cwd, pluginLockPath: lockPath, isProjectTrusted: false, onWarning: (w) => warnings.push(w),
    });
    expect(untrusted.defaultRole).toBe("qa");
    expect(untrusted.flowRoutingMode).toBe("auto");
    expect(untrusted.supervisorEnabled).toBe(true);
    expect(warnings.some((w) => w.includes("not trusted"))).toBe(true);

    // Malformed plugin-overrides.json degrades gracefully while emitting diagnostic warning
    const parseWarnings: string[] = [];
    writeText(path.join(cwd, ".omp", "plugin-overrides.json"), "{ invalid json");
    expect(loadEnhanceSettings({
      cwd, pluginLockPath: lockPath, onWarning: (w) => parseWarnings.push(w),
    }).defaultRole).toBeNull();
    expect(parseWarnings.some((w) => w.includes("plugin-overrides.json"))).toBe(true);
  });
});

describe("model & @advisor inheritance resolution", () => {
  test("builtin supervisor defaults to @advisor + inherit, extracts @role:thinking & provider/model:thinking suffixes, and avoids fuzzy @role substring matches", () => {
    const root = tempDir();
    const roles = discoverRoles({ cwd: root, globalRolesDir: path.join(root, "global"), builtinRolesDir });
    const supervisor = roles.get("supervisor")!;
    const vision = roles.get("vision")!;
    expect(supervisor.model).toBe("@advisor");
    expect(supervisor.thinking).toBe("inherit");

    expect(normalizeModelSpec("advisor")).toBe("@advisor");
    expect(normalizeModelSpec("advisor:xhigh")).toBe("@advisor:xhigh");
    expect(normalizeModelSpec("@smol")).toBe("@smol");
    expect(normalizeModelSpec("inherit")).toBeUndefined();
    expect(normalizeModelSpec("deepseek/deepseek-flash:max")).toBe("deepseek/deepseek-flash:max");

    const qwenAdvisor = { provider: "openrouter", id: "qwen/qwen3.8-27b", input: ["text"] };
    const qwenVision = { provider: "openrouter", id: "qwen/qwen3.8-flash", input: ["text", "image"] };
    const gptSlow = { provider: "openai-codex", id: "gpt-6.1-sol", input: ["text", "image"] };
    const roleSpecs: Record<string, string> = {
      default: "deepseek/deepseek-flash:max",
      advisor: "openrouter/qwen/qwen3.8-27b:xhigh",
      vision: "openrouter/qwen/qwen3.8-flash:medium",
      slow: "openai-codex/gpt-6.1-sol:max",
    };

    const hostCtx = {
      model: "session-default-model",
      models: {
        resolve: (spec: string) =>
          spec === "@advisor" ? qwenAdvisor
            : spec === "@vision" ? qwenVision
              : spec === "@slow" ? gptSlow
                : undefined,
        list: () => [qwenAdvisor, qwenVision, gptSlow, { provider: "custom", id: "local-70b" }],
      },
    };
    const reader = modelSettingsReader({
      getThinkingLevel: () => "max",
      pi: { settings: { getModelRole: (r: string) => roleSpecs[r] } },
    }, undefined);

    // 1. Default settings -> supervisor inherits OMP @advisor model AND its :xhigh suffix (not session :max!)
    expect(resolveRoleRuntimeConfig(supervisor, reader, hostCtx, DEFAULT_ENHANCE_SETTINGS)).toEqual({
      model: qwenAdvisor,
      thinkingLevel: "xhigh",
    });

    // 1b. Builtin vision has explicit thinking: "low"; when thinking is "inherit"/undefined, @vision's :medium suffix wins over session :max
    expect(resolveRoleRuntimeConfig(vision, reader, hostCtx, DEFAULT_ENHANCE_SETTINGS)).toEqual({
      model: qwenVision,
      thinkingLevel: "low",
    });
    expect(resolveRoleRuntimeConfig({ ...vision, thinking: "inherit" }, reader, hostCtx, DEFAULT_ENHANCE_SETTINGS)).toEqual({
      model: qwenVision,
      thinkingLevel: "medium",
    });

    // 2. Native /settings override on supervisorModel + supervisorThinking -> explicit thinking wins over @slow:max
    expect(resolveRoleRuntimeConfig(supervisor, reader, hostCtx, {
      ...DEFAULT_ENHANCE_SETTINGS, supervisorModel: "slow", supervisorThinking: "low",
    })).toEqual({
      model: gptSlow,
      thinkingLevel: "low",
    });

    // 2b. supervisorThinking: "auto" or "max" supported cleanly
    expect(resolveRoleRuntimeConfig(supervisor, reader, hostCtx, {
      ...DEFAULT_ENHANCE_SETTINGS, supervisorModel: "slow", supervisorThinking: "auto",
    })).toEqual({
      model: gptSlow,
      thinkingLevel: "auto",
    });

    // 3. Explicit custom "provider/model:thinking" in global supervisor.yaml strips :max for lookup & extracts thinking
    const customSupervisor = saveRoleSpec({
      id: "supervisor", name: supervisor.name, description: supervisor.description,
      model: "custom/local-70b:high", thinking: "inherit", stance: supervisor.stance,
      method: supervisor.method, permissions: supervisor.permissions, exit: supervisor.exit,
    }, path.join(root, "global"));
    expect(resolveRoleRuntimeConfig(customSupervisor, reader, hostCtx, DEFAULT_ENHANCE_SETTINGS)).toEqual({
      model: { provider: "custom", id: "local-70b" },
      thinkingLevel: "high",
    });

    // 4. Explicit `inherit` override in global supervisor.yaml -> inherits session model & session thinking ("max")
    const inheritSupervisor = saveRoleSpec({
      id: "supervisor", name: supervisor.name, description: supervisor.description,
      model: "inherit", thinking: "inherit", stance: supervisor.stance,
      method: supervisor.method, permissions: supervisor.permissions, exit: supervisor.exit,
    }, path.join(root, "global"));
    expect(inheritSupervisor.model).toBe("inherit");
    expect(inheritSupervisor.thinking).toBe("inherit");
    expect(resolveRoleRuntimeConfig(inheritSupervisor, reader, hostCtx, DEFAULT_ENHANCE_SETTINGS)).toEqual({
      model: "session-default-model",
      thinkingLevel: "max",
    });

    // 5. Unconfigured @advisor / @vision NEVER calls resolve("advisor") / resolve("vision") fuzzy substring match!
    const resolveQueries: string[] = [];
    const fuzzyTrapCtx = {
      model: { provider: "deepseek", id: "deepseek-chat", input: ["text"] },
      models: {
        resolve: (q: string) => {
          resolveQueries.push(q);
          // Simulate OMP's fuzzy substring matching when '@' is stripped!
          if (q === "advisor") return { provider: "trap", id: "bad-advisor-substring" };
          if (q === "vision") return { provider: "deepseek", id: "deepseek-v4-flash-vision-exp", input: ["text"] };
          return undefined;
        },
        list: () => [
          { provider: "deepseek", id: "deepseek-v4-flash-vision-exp", input: ["text"] },
          { provider: "openrouter", id: "real-multimodal-vl", input: ["text", "image"] },
        ],
      },
    };
    expect(resolveModelSpec("@advisor", fuzzyTrapCtx)).toEqual(fuzzyTrapCtx.model);
    expect(resolveModelSpec("@vision", fuzzyTrapCtx)).toEqual({
      provider: "openrouter", id: "real-multimodal-vl", input: ["text", "image"],
    });
    expect(resolveQueries).toEqual(["@advisor", "@vision"]);
  });
});

describe("Role Studio strict UI, glob parsing, coordinator/specialist grouping, internal supervisor hiding, and tool union", studioTests);

describe("ompEnhance slash-command economy, Tab completions, and protection of all 8 built-in roles", () => {
  test("registers zero extra slash commands, completes role args, and protects all 8 built-in roles from deletion", async () => {
    const root = tempDir();
    const cwd = path.join(root, "workspace");
    const globalDir = path.join(root, "global-roles");
    const lockPath = path.join(root, "lock.json");
    mkdirSync(cwd, { recursive: true });

    const commands = new Map<string, {
      handler: (args: string, ctx: any) => Promise<void>;
      getArgumentCompletions?: (prefix: string) => Array<{ value: string }>;
    }>();
    const messages: string[] = [];

    const pi = {
      cwd,
      on() {},
      registerTool() {},
      registerCommand(name: string, spec: any) { commands.set(name, spec); },
      sendMessage(msg: { content: string }) { messages.push(msg.content); },
      getAllTools: () => [{ name: "read" }, { name: "grep" }, { name: "task" }],
      async setActiveTools() {},
      getThinkingLevel: () => "off",
      pi: { settings: {} },
    };

    ompEnhance(pi, { globalRolesDir: globalDir, builtinRolesDir, pluginLockPath: lockPath });
    expect([...commands.keys()].sort()).toEqual(["coord", "flow", "role"]);

    const roleCmd = commands.get("role")!;
    expect(roleCmd.getArgumentCompletions!("").some((c) => c.value === "supervisor")).toBe(false);
    expect(roleCmd.getArgumentCompletions!("q").map((c) => c.value)).toEqual(["qa"]);
    expect(roleCmd.getArgumentCompletions!("edit rev").map((c) => c.value)).toEqual(["edit reviewer"]);
    expect(commands.get("coord")!.getArgumentCompletions!("").map((c) => c.value)).toEqual(["on", "off", "status", "toggle"]);
    expect(commands.get("coord")!.getArgumentCompletions!("st").map((c) => c.value)).toEqual(["status"]);
    expect(commands.get("flow")!.getArgumentCompletions!("").map((c) => c.value)).toEqual(["status", "cancel"]);
    expect(commands.get("flow")!.getArgumentCompletions!("ca").map((c) => c.value)).toEqual(["cancel"]);

    const cliCtx = { cwd, hasUI: false, ui: { notify() {}, setStatus() {} } };

    // All 11 built-in roles (universal defaults + built-in packs + internal supervisor) MUST be protected from CLI deletion
    for (const builtinId of ["algo", "coordinator", "dev", "optimizer", "planner", "qa", "reviewer", "supervisor", "verifier", "vision", "worker"]) {
      await roleCmd.handler(`delete ${builtinId}`, cliCtx);
      expect(messages.at(-1)).toContain(`Built-in role "${builtinId}" cannot be deleted`);
    }

    // Copy built-in reviewer -> sql-reviewer (--project), then delete custom role cleanly
    await roleCmd.handler("copy reviewer sql-reviewer --project SQL security auditor", cliCtx);
    const sqlPath = path.join(cwd, ".omp", "roles", "sql-reviewer.yaml");
    expect(existsSync(sqlPath)).toBe(true);
    expect(roleCmd.getArgumentCompletions!("delete ").map((c) => c.value)).toEqual(["delete sql-reviewer"]);

    await roleCmd.handler("delete sql-reviewer", cliCtx);
    expect(existsSync(sqlPath)).toBe(false);
  });
});
