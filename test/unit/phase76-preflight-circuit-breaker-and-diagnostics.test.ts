import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { clearDiagnosticsForTest, recordDiagnostic, summarizeRecentDiagnostics } from "../../src/core/diagnostics.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { ObservedToolCall } from "../../src/core/types.ts";
import ompEnhance from "../../src/entry.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleSessionRunner } from "../../src/flow/orchestrator.ts";
import { evaluateGraphCapabilityPreflight, evaluateStartPreflight } from "../../src/omp/flow-preflight.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const cleanup: Array<() => void> = [];
afterEach(() => {
  clearDiagnosticsForTest();
  while (cleanup.length) cleanup.pop()!();
});

function makeDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("preflight catches invalid target dir, untrusted local custom role, read-only writableScope mismatch, and attaches structured trust warning", () => {
  const missingDir = path.join(tmpdir(), `omp-missing-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  const missingRes = evaluateStartPreflight({
    targetWs: { cwd: missingDir, isTrusted: true, roles: new Map() },
    requestedRoleIds: new Set(["worker"]),
  });
  expect(missingRes.ok).toBe(false);
  if (!missingRes.ok) expect(missingRes.payload.blockedCategory).toBe("invalid_target");

  const projectDir = makeDir("p76-preflight-");
  const globalDir = makeDir("p76-preflight-g-");
  mkdirSync(path.join(projectDir, ".omp", "roles"), { recursive: true });
  writeFileSync(path.join(projectDir, ".omp", "roles", "custom_bot.yaml"), "id: custom_bot\nname: Custom\nstance: hi\n");
  const builtinRoles = discoverRoles({ cwd: projectDir, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, isProjectTrusted: false });

  // Requesting project-local role from untrusted workspace -> blocked with category="trust" + /coord trust hint!
  const untrustedCustom = evaluateStartPreflight({
    targetWs: {
      cwd: projectDir, isTrusted: false, roles: builtinRoles,
      trustNotice: `Untrusted target project ${projectDir}: skipped .omp/roles/*.yaml`,
    },
    requestedRoleIds: new Set(["custom_bot"]),
  });
  expect(untrustedCustom.ok).toBe(false);
  if (!untrustedCustom.ok) {
    expect(untrustedCustom.payload.blockedCategory).toBe("trust");
    expect(untrustedCustom.payload.actionHint).toContain("/coord trust");
  }

  // Requesting built-in role on untrusted project with .omp/roles -> passes with structured preflightWarnings!
  const untrustedBuiltin = evaluateStartPreflight({
    targetWs: {
      cwd: projectDir, isTrusted: false, roles: builtinRoles,
      trustNotice: `Untrusted target project ${projectDir}: skipped .omp/roles/*.yaml`,
    },
    requestedRoleIds: new Set(["worker"]),
  });
  expect(untrustedBuiltin.ok).toBe(true);
  if (untrustedBuiltin.ok) {
    expect(untrustedBuiltin.warnings).toHaveLength(1);
    expect(untrustedBuiltin.warnings[0]?.category).toBe("trust");
    expect(untrustedBuiltin.warnings[0]?.skippedCustomizations).toContain(".omp/roles/*.yaml");
  }

  // Read-only role assigned explicit writableScope -> blocked with category="capability"!
  const capRes = evaluateGraphCapabilityPreflight({
    cwd: projectDir,
    spec: {
      version: 1, goal: "Bad graph",
      nodes: [{ id: "rev", kind: "role", role: "reviewer", dependsOn: [], writableScope: ["src/**"] }],
      policies: { maxConcurrency: 1, maxRepairRounds: 1, workspaceStrategy: "inherit_only", pauseOnWaitingInput: "whole_flow", enableSessionReuse: false },
    },
    rolesMap: builtinRoles,
  });
  expect(capRes?.ok).toBe(false);
  expect(capRes?.payload.blockedCategory).toBe("capability");
});

test("policy denial circuit-breaker stops consecutive denied tool loops into unified blocked status and resets on allowed progress", async () => {
  const cwd = makeDir("p76-breaker-");
  const globalDir = makeDir("p76-breaker-g-");
  writeFileSync(path.join(cwd, "README.md"), "hello\n");
  const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
  const reviewer = roles.get("reviewer")!;

  const runWithMockCalls = async (mode: "loop_3_denials" | "2_denials_then_progress") => {
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", `state-${mode}.sqlite`));
    cleanup.push(() => store.close());
    const mandate = store.upsertMandate({ goal: "Inspect README", flowId: `f-${mode}` });
    const spec = compileLinearChain([reviewer], mandate.goal, { soloBlindCritiqueMode: "off" });
    const validation = validateFlowGraph({ spec, roles, isGitRepo: false });

    let aborted = false;
    const mockPi = {
      getAllTools: () => ["read", "write", "edit", "bash"],
      pi: {
        settings: {},
        createAgentSession: async (opts: any) => {
          const handlers = new Map<string, Array<(ev: any) => any>>();
          const customTools = new Map<string, any>((opts.customTools ?? []).map((t: any) => [t.name, t]));
          for (const ext of opts.preloadedPreparedExtensions ?? []) {
            ext.factory?.({
              on: (name: string, fn: any) => {
                handlers.set(name, [...(handlers.get(name) ?? []), fn]);
              },
            });
          }
          const emitEvent = (name: string, ev: any) => {
            for (const fn of handlers.get(name) ?? []) {
              const r = fn(ev);
              if (r?.block) return r;
            }
            return undefined;
          };
          return {
            session: {
              messages: [{ role: "assistant", usage: { input: 100, output: 20, cost: { total: 0.01 } } }],
              getLastAssistantText: () => "tried tool",
              abort: async () => { aborted = true; },
              dispose: async () => {},
              prompt: async () => {
                // Attempt 1 & 2: denied non-grantable workspace-escape write on read-only reviewer
                expect(emitEvent("tool_call", { toolName: "write", input: { path: "../escape.txt", content: "x" } })?.block).toBe(true);
                expect(emitEvent("tool_call", { toolName: "write", input: { path: "../escape.txt", content: "y" } })?.block).toBe(true);
                if (mode === "loop_3_denials") {
                  // Attempt 3: non-grantable policy denials trip circuit breaker -> blocked!
                  expect(emitEvent("tool_call", { toolName: "write", input: { path: "../escape.txt", content: "z" } })?.block).toBe(true);
                  return;
                }
                // Positive control: allowed read resets denial streak, executes read, then submits valid handoff!
                expect(emitEvent("tool_call", { toolName: "read", input: { path: "README.md" } })).toBeUndefined();
                emitEvent("tool_execution_start", { toolCallId: "read-1", toolName: "read", args: { path: "README.md" } });
                emitEvent("tool_execution_end", { toolCallId: "read-1", toolName: "read", args: { path: "README.md" }, result: { content: [{ type: "text", text: "hello\n" }] } });
                const handoff = customTools.get("enhance_handoff");
                await handoff.execute("h-1", { verdict: "ready", summary: "Read README cleanly" });
              },
            },
          };
        },
      },
    };
    const runner = createOmpRoleSessionRunner(mockPi, { cwd, modelRegistry: null }, undefined, roles, 0, true);
    const res = await executeFlowGraph({
      cwd, store, flowId: `f-${mode}`, mandate, spec, validation, roles, runner,
    });
    return { res, aborted };
  };

  const blocked = await runWithMockCalls("loop_3_denials");
  expect(blocked.aborted).toBe(true);
  expect(blocked.res.status).toBe("blocked");
  expect(blocked.res.reason).toContain("3 consecutive policy denials");
  const diag = summarizeRecentDiagnostics({ cwd, limit: 5 });
  expect(diag?.count).toBeGreaterThanOrEqual(3);
  expect(diag?.recent.some((d) => d.scope === "policy.tool_denied")).toBe(true);

  const ok = await runWithMockCalls("2_denials_then_progress");
  expect(ok.aborted).toBe(false);
  expect(ok.res.status).toBe("completed");
});

test("enhance_flow_status surfaces recentDiagnostics only when non-empty for the workspace", async () => {
  const cwd = makeDir("p76-diag-status-");
  const globalDir = makeDir("p76-diag-status-g-");
  const lockPath = path.join(cwd, "omp-plugins.lock.json");
  writeFileSync(lockPath, JSON.stringify({ settings: { "omp-enhance": { flowRoutingMode: "auto" } } }));

  const tools = new Map<string, any>();
  const hooks = new Map<string, Array<(...a: any[]) => any>>();
  const pi = {
    cwd,
    on: (ev: string, fn: (...a: any[]) => any) => { hooks.set(ev, [...(hooks.get(ev) ?? []), fn]); },
    registerCommand: () => {},
    registerTool: (t: any) => { tools.set(t.name, t); },
    sendMessage: () => true,
  };
  const dummyRunner: RoleSessionRunner = {
    async runRoleTurn(stepCtx) {
      const calls: ObservedToolCall[] = [{ toolCallId: "r1", toolName: "read", isError: false, touchedPaths: [], timestamp: new Date().toISOString() }];
      return {
        envelope: createAndVerifyHandoff({ store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate, verdict: "ready", summary: "ok", observedCalls: calls }),
        observedCalls: calls, assistantText: "ok", usage: null,
      };
    },
  };
  ompEnhance(pi, { globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, pluginLockPath: lockPath, runnerFactory: () => dummyRunner });
  const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => "s-diag" } };
  cleanup.push(() => { for (const fn of hooks.get("session_shutdown") ?? []) fn({}, ctx); });

  const clean = JSON.parse((await tools.get("enhance_flow_status").execute("st-1", {}, null, null, ctx)).content[0].text);
  expect(clean.recentDiagnostics).toBeUndefined();

  recordDiagnostic("policy.tool_denied", "reviewer denied write", { cwd, persist: false });
  const withDiag = JSON.parse((await tools.get("enhance_flow_status").execute("st-2", {}, null, null, ctx)).content[0].text);
  expect(withDiag.recentDiagnostics?.count).toBe(1);
  expect(withDiag.recentDiagnostics?.recent[0]?.scope).toBe("policy.tool_denied");
});
