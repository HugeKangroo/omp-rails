import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_ENHANCE_SETTINGS } from "../../src/core/settings.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import ompEnhance from "../../src/entry.ts";
import { executeRoleStep } from "../../src/flow/orchestrator.ts";
import {
  CHILD_SESSION_REENTRY_ENV,
  isRecursiveExtensionReentry,
  resolveAgentInheritanceProfile,
  withChildSessionReentryGuard,
} from "../../src/omp/agent-inheritance.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const builtinRolesDir = path.resolve(import.meta.dir, "..", "..", "roles");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `omp-enhance-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

afterEach(() => {
  delete process.env[CHILD_SESSION_REENTRY_ENV];
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Phase 51: Unified OMP Inheritance Layer & Subagent Recursive Reentry Guard", () => {
  test("T1: entry.ts recursive reentry guard is a zero-side-effect no-op inside child sessions (0 commands/tools/hooks/SQLite)", async () => {
    const cwd = makeTempDir("p51-reentry");
    const globalDir = makeTempDir("p51-global");

    const makeMockPi = (extra?: Record<string, unknown>) => {
      let commands = 0, tools = 0, hooks = 0, renderers = 0;
      const pi: any = {
        ...extra,
        registerCommand: () => { commands += 1; },
        registerTool: () => { tools += 1; },
        registerMessageRenderer: () => { renderers += 1; },
        on: () => { hooks += 1; },
      };
      return { pi, counts: () => ({ commands, tools, hooks, renderers }) };
    };

    // 1) Inside withChildSessionReentryGuard (simulating OMP discovering omp-enhance while creating a child session)
    const nested1 = makeMockPi();
    await withChildSessionReentryGuard(async () => {
      expect(isRecursiveExtensionReentry(nested1.pi)).toBe(true);
      ompEnhance(nested1.pi, { globalRolesDir: globalDir, builtinRolesDir });
    });
    expect(nested1.counts()).toEqual({ commands: 0, tools: 0, hooks: 0, renderers: 0 });
    expect(process.env[CHILD_SESSION_REENTRY_ENV]).toBeUndefined();

    // 2) Concurrent overlapping withChildSessionReentryGuard reference counting
    let releaseA!: () => void;
    const pA = withChildSessionReentryGuard(() => new Promise<void>((r) => { releaseA = r; }));
    await withChildSessionReentryGuard(async () => {
      expect(process.env[CHILD_SESSION_REENTRY_ENV]).toBe("1");
    });
    // Still active because pA hasn't finished!
    expect(process.env[CHILD_SESSION_REENTRY_ENV]).toBe("1");
    releaseA();
    await pA;
    expect(process.env[CHILD_SESSION_REENTRY_ENV]).toBeUndefined();

    // 3) Direct taskDepth > 0 or agentId="enhance-stage-*" also short-circuits cleanly
    const nested2 = makeMockPi({ taskDepth: 1 });
    ompEnhance(nested2.pi, { globalRolesDir: globalDir, builtinRolesDir });
    expect(nested2.counts()).toEqual({ commands: 0, tools: 0, hooks: 0, renderers: 0 });

    const nested3 = makeMockPi({ agentId: "enhance-stage-worker-1" });
    ompEnhance(nested3.pi, { globalRolesDir: globalDir, builtinRolesDir });
    expect(nested3.counts()).toEqual({ commands: 0, tools: 0, hooks: 0, renderers: 0 });

    // 4) Normal top-level host invocation registers everything normally
    const top = makeMockPi();
    ompEnhance(top.pi, { globalRolesDir: globalDir, builtinRolesDir });
    const topCounts = top.counts();
    expect(topCounts.commands).toBeGreaterThanOrEqual(3);
    expect(topCounts.tools).toBeGreaterThanOrEqual(6);
    expect(topCounts.hooks).toBeGreaterThanOrEqual(5);
    expect(cwd.length).toBeGreaterThan(0);
  });

  test("T2: resolveAgentInheritanceProfile unifies foreground/stage/supervisor inheritance and session.ts brackets createAgentSession with reentry guard", async () => {
    const cwd = makeTempDir("p51-inherit");
    const globalDir = makeTempDir("p51-inherit-global");
    writeText(path.join(cwd, "AGENTS.md"), "# Project Rules\n");
    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir });
    const worker = roles.get("worker")!;
    const reviewer = roles.get("reviewer")!;
    const supervisor = roles.get("supervisor")!;

    // Default settings: inheritSafeExtensions=false -> disableExtensionDiscovery=true even in trusted project
    const defaultWorkerStage = resolveAgentInheritanceProfile({
      role: worker,
      settings: DEFAULT_ENHANCE_SETTINGS,
      allowedTools: ["read", "edit", "bash", "lsp"],
      isProjectTrusted: true,
      mode: "stage",
    });
    expect(defaultWorkerStage).toMatchObject({
      mode: "stage",
      readOnly: false,
      noContextFiles: false,
      enableMCP: false,
      enableLsp: true,
      enableMemory: false,
      extensionMode: "off",
      disableExtensionDiscovery: true,
      readOnlyBashSandbox: false,
    });

    // Role with MCP capability inherits host MCP ONLY in trusted projects
    const mcpRole = { ...worker, permissions: { ...worker.permissions, capabilities: ["mcp" as const] } };
    expect(resolveAgentInheritanceProfile({
      role: mcpRole, settings: DEFAULT_ENHANCE_SETTINGS, allowedTools: ["read"], isProjectTrusted: true, mode: "stage",
    }).enableMCP).toBe(true);
    expect(resolveAgentInheritanceProfile({
      role: mcpRole, settings: DEFAULT_ENHANCE_SETTINGS, allowedTools: ["read"], isProjectTrusted: false, mode: "stage",
    }).enableMCP).toBe(false);

    // Safe extension inheritance requires BOTH inheritSafeExtensions=true AND isProjectTrusted=true
    const untrustedInherit = resolveAgentInheritanceProfile({
      role: worker,
      settings: { ...DEFAULT_ENHANCE_SETTINGS, inheritSafeExtensions: true },
      allowedTools: ["read", "edit", "bash"],
      isProjectTrusted: false,
      mode: "stage",
    });
    expect(untrustedInherit.disableExtensionDiscovery).toBe(true);
    expect(untrustedInherit.enableMCP).toBe(false);

    const trustedInherit = resolveAgentInheritanceProfile({
      role: worker,
      settings: { ...DEFAULT_ENHANCE_SETTINGS, inheritSafeExtensions: true },
      allowedTools: ["read", "edit", "bash"],
      isProjectTrusted: true,
      mode: "stage",
    });
    expect(trustedInherit.extensionMode).toBe("safe_inherit");
    expect(trustedInherit.disableExtensionDiscovery).toBe(false);

    // Read-only sandbox parity between foreground and stage
    const roStage = resolveAgentInheritanceProfile({
      role: reviewer,
      settings: DEFAULT_ENHANCE_SETTINGS,
      allowedTools: ["read", "bash"],
      isProjectTrusted: true,
      mode: "stage",
    });
    const roFg = resolveAgentInheritanceProfile({
      role: reviewer,
      settings: DEFAULT_ENHANCE_SETTINGS,
      allowedTools: ["read", "bash"],
      isProjectTrusted: true,
      mode: "foreground",
    });
    expect(roStage.readOnlyBashSandbox).toBe(true);
    expect(roFg.readOnlyBashSandbox).toBe(true);

    // Supervisor stays pure minimal JSON monitor
    const supProfile = resolveAgentInheritanceProfile({
      role: supervisor,
      settings: { ...DEFAULT_ENHANCE_SETTINGS, inheritSafeExtensions: true },
      allowedTools: [],
      isProjectTrusted: true,
      mode: "supervisor",
    });
    expect(supProfile).toMatchObject({
      noContextFiles: true,
      enableMCP: false,
      enableLsp: false,
      disableExtensionDiscovery: true,
    });

    // End-to-end verification: createOmpRoleSessionRunner passes disableExtensionDiscovery=false when safe_inherit
    // AND invoking ompEnhance inside createAgentSession is safely skipped with 0 registrations!
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const mandate = store.upsertMandate({ goal: "Check safe extension inheritance", flowId: "flow-p51" });
      let capturedDisableDiscovery: boolean | undefined;
      let reentryCommands = 0;

      const fakePi: any = {
        getAllTools: () => ["read", "edit", "bash"].map((name) => ({ name })),
        pi: {
          BUILTIN_TOOLS: { read: {}, edit: {}, bash: {} },
          settings: {},
          async createAgentSession(cfg: any) {
            capturedDisableDiscovery = cfg.disableExtensionDiscovery;
            // Simulate OMP host extension discovery trying to reload ompEnhance inside child session!
            ompEnhance(
              {
                registerCommand: () => { reentryCommands += 1; },
                registerTool: () => { reentryCommands += 1; },
                registerMessageRenderer: () => {},
                on: () => {},
              },
              { globalRolesDir: globalDir, builtinRolesDir },
            );
            const ho = (cfg.customTools ?? []).find((t: any) => t.name === "enhance_handoff");
            const messages: any[] = [];
            return {
              session: {
                messages,
                getActiveToolNames: () => [...(cfg.toolNames ?? [])],
                getLastAssistantText: () => "ok",
                subscribe: () => () => {},
                async abort() {},
                async dispose() {},
                async prompt() {
                  messages.push({ role: "toolResult", toolCallId: "r1", toolName: "read", input: { path: "AGENTS.md" }, isError: false });
                  await ho.execute("ho1", { verdict: "ready", summary: "Safe inheritance verified" });
                },
              },
            };
          },
        },
      };

      const runner = createOmpRoleSessionRunner(
        fakePi,
        { cwd },
        { ...DEFAULT_ENHANCE_SETTINGS, inheritSafeExtensions: true },
        roles,
        0,
        true,
      );
      const res = await executeRoleStep({
        cwd, store, role: worker, mandate, upstreamHandoff: null, toTarget: "user", flowId: "flow-p51", runner,
      });
      expect(res.ok).toBe(true);
      expect(capturedDisableDiscovery).toBe(false);
      expect(reentryCommands).toBe(0);
    } finally {
      store.close();
    }
  });
});
