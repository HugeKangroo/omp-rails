import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { applyAuthorizationGrants } from "../../src/core/authority.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { RoleSpec } from "../../src/core/types.ts";
import { classifyAuthorizationReply, proxyHumanOnlyReason } from "../../src/flow/auth-pause.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createInitialFlowState } from "../../src/flow/machine.ts";
import { prepareRoomSettlement } from "../../src/flow/state-settlement.ts";
import { FlowRoomManager } from "../../src/flow/state.ts";
import { authorizeAuthorizationTool, checkpointAuthorizationPause, readCheckpointMachine } from "../../src/omp/budget-authority.ts";
import { executeStartFlowTool } from "../../src/omp/flow-tool-start.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { FlowSessionPool } from "../../src/omp/session-pool.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";
import { buildStageCompanionTools } from "../../src/omp/tools.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function makeDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeMockPi(onPrompt: (ctx: {
  promptText: string;
  callIndex: number;
  emitEvent: (name: string, ev: any) => any;
  customTools: Map<string, any>;
  setModelCalls: string[];
  aborted: () => boolean;
}) => Promise<void>) {
  let createSessionCalls = 0;
  let promptCalls = 0;
  let aborted = false;
  const setModelCalls: string[] = [];

  const mockPi = {
    getAllTools: () => ["read", "write", "edit", "grep", "bash"],
    pi: {
      settings: {},
      createAgentSession: async (opts: any) => {
        createSessionCalls += 1;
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
            messages: [{ role: "assistant", usage: { input: 50, output: 15, cost: { total: 0.005 } } }],
            getLastAssistantText: () => "turn output",
            setActiveTools: async () => {},
            setModel: async (m: any) => { setModelCalls.push(String(m?.id ?? m)); },
            abort: async () => { aborted = true; },
            dispose: async () => {},
            prompt: async (promptText: string) => {
              promptCalls += 1;
              await onPrompt({ promptText, callIndex: promptCalls, emitEvent, customTools, setModelCalls, aborted: () => aborted });
            },
          },
        };
      },
    },
  };
  return {
    mockPi,
    stats: () => ({ createSessionCalls, promptCalls, aborted, setModelCalls }),
  };
}

test("classifyAuthorizationReply fails closed on questions/conditions and classifies approve/decline_suggest/cancel", () => {
  expect(classifyAuthorizationReply("放行本次操作")).toBe("approve");
  expect(classifyAuthorizationReply("放行")).toBe("approve");
  expect(classifyAuthorizationReply("好的，放行本次操作")).toBe("approve");
  expect(classifyAuthorizationReply("approve")).toBe("approve");
  expect(classifyAuthorizationReply("仅给建议不执行")).toBe("decline_suggest");
  expect(classifyAuthorizationReply("不要改，仅给建议")).toBe("decline_suggest");
  expect(classifyAuthorizationReply("不放行")).toBe("decline_suggest");
  expect(classifyAuthorizationReply("取消任务")).toBe("cancel");
  expect(classifyAuthorizationReply("cancel")).toBe("cancel");
  // Fail closed on hesitation, questions, or competing clauses
  expect(classifyAuthorizationReply("放行，但先看看")).toBe("unclear");
  expect(classifyAuthorizationReply("需要放行吗？")).toBe("unclear");
  expect(classifyAuthorizationReply("好，但是别改别的")).toBe("unclear");
  expect(classifyAuthorizationReply("等等再决定")).toBe("unclear");
});

test("protected path write triggers human-only breakpoint authorization, keeps warm session, and resumes with exact path carve-out", async () => {
  const cwd = makeDir("p78-prot-auth-");
  const globalDir = makeDir("p78-prot-auth-g-");
  mkdirSync(path.join(cwd, "docs", "locked"), { recursive: true });
  writeFileSync(path.join(cwd, "AGENTS.md"), "# Original\n");
  writeFileSync(path.join(cwd, "docs", "locked", "secret.md"), "top secret\n");

  const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
  const baseWorker = roles.get("worker")!;
  const worker: RoleSpec = {
    ...baseWorker,
    permissions: { ...baseWorker.permissions, protected: ["AGENTS.md", "docs/locked/**"] },
    exit: { ...baseWorker.exit, requireTestExecution: false, requireCommandVerification: false },
  };
  const roleMap = new Map<string, RoleSpec>([...roles, [worker.id, worker]]);
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
  cleanup.push(() => store.close());
  const mandate = store.upsertMandate({ goal: "Update AGENTS.md section", flowId: "f-prot-auth" });
  const spec = compileLinearChain([worker], mandate.goal, {
    enableSessionReuse: true,
    soloBlindCritiqueMode: "off",
    workspaceStrategy: "inherit_only",
  });
  const validation = validateFlowGraph({ spec, roles: roleMap, isGitRepo: false });
  const pool = new FlowSessionPool();

  const harness = makeMockPi(async ({ callIndex, emitEvent, customTools }) => {
    if (callIndex === 1) {
      // 1st attempt to write protected AGENTS.md -> blocked AND triggers breakpoint authorization pause!
      const dec = emitEvent("tool_call", { toolName: "write", input: { path: "AGENTS.md", content: "# Updated\n" } });
      expect(dec?.block).toBe(true);
      return;
    }
    // Warm resumed turn (same session!): AGENTS.md is now allowed, while docs/locked/secret.md is STILL protected!
    expect(emitEvent("tool_call", { toolName: "write", input: { path: "AGENTS.md", content: "# Updated\n" } })).toBeUndefined();
    emitEvent("tool_execution_start", { toolCallId: "w-1", toolName: "write", args: { path: "AGENTS.md" } });
    writeFileSync(path.join(cwd, "AGENTS.md"), "# Updated\n");
    emitEvent("tool_execution_end", { toolCallId: "w-1", toolName: "write", args: { path: "AGENTS.md" }, result: { content: [{ type: "text", text: "ok" }] } });

    // Verify another protected file is STILL blocked (no wildcard over-grant!)
    const stillBlocked = emitEvent("tool_call", { toolName: "write", input: { path: "docs/locked/secret.md", content: "hack" } });
    expect(stillBlocked?.block).toBe(true);

    const handoff = customTools.get("enhance_handoff");
    await handoff.execute("h-1", { verdict: "ready", summary: "Updated AGENTS.md after user approval", artifactPaths: ["AGENTS.md"] });
  });

  const runner = createOmpRoleSessionRunner(harness.mockPi, { cwd, modelRegistry: null }, undefined, roleMap, 0, true);
  const paused = await executeFlowGraph({
    cwd, store, flowId: "f-prot-auth", mandate, spec, validation, roles: roleMap, runner, sessionPool: pool,
  });

  expect(paused.status).toBe("waiting_input");
  expect(paused.finalState.pendingAuthorization?.category).toBe("protected_path");
  expect(paused.finalState.pendingAuthorization?.targetPaths).toEqual(["AGENTS.md"]);
  expect(proxyHumanOnlyReason(paused.finalState)).toContain("外部授权暂停");
  expect(pool.hasWarm("f-prot-auth", paused.finalState.nodeOrder[0]!)).toBe(true);
  expect(harness.stats().createSessionCalls).toBe(1);

  // Ambiguous reply stays paused with pendingAuthorization intact (no new session or prompt!)
  const unclear = await executeFlowGraph({
    cwd, store, flowId: "f-prot-auth", mandate, spec, validation, roles: roleMap, runner, sessionPool: pool,
    initialState: paused.finalState, resumeReplyText: "放行，但先看看",
  });
  expect(unclear.status).toBe("waiting_input");
  expect(unclear.finalState.pendingAuthorization?.category).toBe("protected_path");
  expect(harness.stats().promptCalls).toBe(1);

  // Explicit human approval grants exact path & resumes IN THE SAME WARM SESSION!
  const resumed = await executeFlowGraph({
    cwd, store, flowId: "f-prot-auth", mandate, spec, validation, roles: roleMap, runner, sessionPool: pool,
    initialState: unclear.finalState, resumeReplyText: "放行本次操作",
  });
  expect(resumed.status).toBe("completed");
  expect(resumed.finalState.pendingAuthorization).toBeUndefined();
  expect(resumed.finalState.temporaryGrants).toHaveLength(1);
  expect(resumed.finalState.temporaryGrants?.[0]?.paths).toEqual(["AGENTS.md"]);
  expect(harness.stats().createSessionCalls).toBe(1); // Reused warm session!
  expect(readFileSync(path.join(cwd, "AGENTS.md"), "utf8")).toBe("# Updated\n");
});

test("breakpoint authorization supports decline_suggest (warm read-only) and cancel, and never grants config integrity paths", async () => {
  const cwd = makeDir("p78-decline-");
  const globalDir = makeDir("p78-decline-g-");
  writeFileSync(path.join(cwd, "AGENTS.md"), "# Keep Me\n");

  const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
  const baseWorker = roles.get("worker")!;
  const worker: RoleSpec = {
    ...baseWorker,
    permissions: { ...baseWorker.permissions, protected: ["AGENTS.md"] },
    exit: { ...baseWorker.exit, requireTestExecution: false, requireCommandVerification: false },
  };
  const roleMap = new Map<string, RoleSpec>([...roles, [worker.id, worker]]);

  // Defense-in-depth: applyAuthorizationGrants refuses config integrity & wildcard paths
  const hardened = applyAuthorizationGrants(worker, [{
    nodeId: "n1", roleId: "worker", category: "protected_path", toolName: "write",
    paths: [".omp/roles/evil.yaml", ".omp/plugin-overrides.json", "../escape.txt", "**"], grantedAt: new Date().toISOString(),
  }]);
  expect(hardened).toBe(worker);

  const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
  cleanup.push(() => store.close());
  const mandate = store.upsertMandate({ goal: "Review AGENTS.md", flowId: "f-decline" });
  const spec = compileLinearChain([worker], mandate.goal, { enableSessionReuse: true, soloBlindCritiqueMode: "off", workspaceStrategy: "inherit_only" });
  const validation = validateFlowGraph({ spec, roles: roleMap, isGitRepo: false });
  const pool = new FlowSessionPool();

  const harness = makeMockPi(async ({ callIndex, promptText, emitEvent, customTools }) => {
    if (callIndex === 1) {
      expect(emitEvent("tool_call", { toolName: "write", input: { path: "AGENTS.md", content: "edit" } })?.block).toBe(true);
      return;
    }
    expect(promptText).toContain("User declined temporary authorization");
    expect(emitEvent("tool_call", { toolName: "read", input: { path: "AGENTS.md" } })).toBeUndefined();
    emitEvent("tool_execution_start", { toolCallId: "r-1", toolName: "read", args: { path: "AGENTS.md" } });
    emitEvent("tool_execution_end", { toolCallId: "r-1", toolName: "read", args: { path: "AGENTS.md" }, result: { content: [{ type: "text", text: "# Keep Me\n" }] } });
    await customTools.get("enhance_handoff").execute("h-1", { verdict: "ready", summary: "Provided read-only suggestions without editing AGENTS.md" });
  });
  const runner = createOmpRoleSessionRunner(harness.mockPi, { cwd, modelRegistry: null }, undefined, roleMap, 0, true);

  const paused = await executeFlowGraph({
    cwd, store, flowId: "f-decline", mandate, spec, validation, roles: roleMap, runner, sessionPool: pool,
  });
  expect(paused.status).toBe("waiting_input");

  // Cancel path on cloned state
  const cancelled = await executeFlowGraph({
    cwd, store, flowId: "f-decline-cancel", mandate, spec, validation, roles: roleMap, runner,
    initialState: { ...paused.finalState, flowId: "f-decline-cancel" }, resumeReplyText: "取消任务",
  });
  expect(cancelled.status).toBe("cancelled");
  expect(cancelled.finalState.pendingAuthorization).toBeUndefined();

  // Decline-and-suggest path warm-resumes without granting write permission
  const suggested = await executeFlowGraph({
    cwd, store, flowId: "f-decline", mandate, spec, validation, roles: roleMap, runner, sessionPool: pool,
    initialState: paused.finalState, resumeReplyText: "仅给建议不执行",
  });
  expect(suggested.status).toBe("completed");
  expect(suggested.finalState.temporaryGrants).toBeUndefined();
  expect(readFileSync(path.join(cwd, "AGENTS.md"), "utf8")).toBe("# Keep Me\n");
  expect(harness.stats().createSessionCalls).toBe(1);
});

test("enhance_handoff BoundaryViolationError aborts immediately without brain escalation or nudge; 3x recoverable handoff errors trip circuit-breaker", async () => {
  const cwd = makeDir("p78-handoff-stop-");
  const globalDir = makeDir("p78-handoff-stop-g-");
  writeFileSync(path.join(cwd, "AGENTS.md"), "# Protected\n");

  const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
  const baseWorker = roles.get("worker")!;
  const worker: RoleSpec = {
    ...baseWorker,
    permissions: { ...baseWorker.permissions, protected: ["AGENTS.md"] },
    exit: { ...baseWorker.exit, requireTestExecution: false, requireCommandVerification: false },
  };
  const roleMap = new Map<string, RoleSpec>([...roles, [worker.id, worker]]);
  const settings = {
    defaultRole: null, showStatusBar: false, supervisorEnabled: false, supervisorModel: "", supervisorThinking: "off" as const,
    supervisorInitialDelaySec: 60, flowMaxRepairRounds: 1, flowRoutingMode: "auto" as const,
    brainModel: "mock/brain", escalateToBrainAfterFailures: 1,
  };

  // Case 1: Fatal BoundaryViolationError on enhance_handoff -> immediate abort, 0 brain escalation, 0 follow-up nudge!
  {
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "fatal.sqlite"));
    cleanup.push(() => store.close());
    const mandate = store.upsertMandate({ goal: "Modify src only", flowId: "f-fatal" });
    const spec = compileLinearChain([worker], mandate.goal, { soloBlindCritiqueMode: "off", workspaceStrategy: "inherit_only" });
    const validation = validateFlowGraph({ spec, roles: roleMap, isGitRepo: false });

    const harness = makeMockPi(async ({ emitEvent, customTools }) => {
      emitEvent("tool_execution_start", { toolCallId: "b-1", toolName: "bash", args: { command: "echo bad > AGENTS.md" } });
      writeFileSync(path.join(cwd, "AGENTS.md"), "corrupted\n");
      emitEvent("tool_execution_end", { toolCallId: "b-1", toolName: "bash", args: { command: "echo bad > AGENTS.md" }, result: { content: [{ type: "text", text: "ok" }] }, exitCode: 0 });
      const res = await customTools.get("enhance_handoff").execute("h-fatal", { verdict: "ready", summary: "done", artifactPaths: ["AGENTS.md"] });
      expect(res.isError).toBe(true);
      expect(JSON.parse(res.content[0].text).fatalViolation).toBe(true);
    });
    const fakeModelRegistry = { getAvailable: () => [{ id: "brain", provider: "mock" }] };
    const runner = createOmpRoleSessionRunner(harness.mockPi, { cwd, modelRegistry: fakeModelRegistry }, settings, roleMap, 0, true);
    const out = await executeFlowGraph({ cwd, store, flowId: "f-fatal", mandate, spec, validation, roles: roleMap, runner });

    expect(out.status).toBe("violation");
    expect(harness.stats().aborted).toBe(true);
    expect(harness.stats().setModelCalls).toHaveLength(0); // Never escalated to brain!
    expect(harness.stats().promptCalls).toBe(1); // Never sent follow-up nudge prompt!
    expect(readFileSync(path.join(cwd, "AGENTS.md"), "utf8")).toBe("# Protected\n"); // Rolled back!
  }

  // Case 2: 3 consecutive recoverable enhance_handoff errors -> trips circuit breaker cleanly into blocked!
  {
    const strictWorker: RoleSpec = { ...worker, exit: { ...worker.exit, requireToolEvidence: true } };
    const strictMap = new Map<string, RoleSpec>([...roles, [strictWorker.id, strictWorker]]);
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "breaker3.sqlite"));
    cleanup.push(() => store.close());
    const mandate = store.upsertMandate({ goal: "Inspect workspace", flowId: "f-hb3" });
    const spec = compileLinearChain([strictWorker], mandate.goal, { soloBlindCritiqueMode: "off", workspaceStrategy: "inherit_only" });
    const validation = validateFlowGraph({ spec, roles: strictMap, isGitRepo: false });

    const results: any[] = [];
    const harness = makeMockPi(async ({ customTools }) => {
      // Call enhance_handoff 3 times without any tool evidence (recoverable error: requireToolEvidence)
      results.push(await customTools.get("enhance_handoff").execute("h-1", { verdict: "ready", summary: "no tools 1" }));
      results.push(await customTools.get("enhance_handoff").execute("h-2", { verdict: "ready", summary: "no tools 2" }));
      results.push(await customTools.get("enhance_handoff").execute("h-3", { verdict: "ready", summary: "no tools 3" }));
    });
    const runner = createOmpRoleSessionRunner(harness.mockPi, { cwd, modelRegistry: null }, undefined, strictMap, 0, true);
    const out = await executeFlowGraph({ cwd, store, flowId: "f-hb3", mandate, spec, validation, roles: strictMap, runner });

    expect(results).toHaveLength(3);
    expect(results.every((r) => r.isError === true)).toBe(true);
    expect(JSON.parse(results[2].content[0].text).circuitBreakerTripped).toBe(true);
    expect(out.status).toBe("blocked");
    expect(out.reason).toContain("3 consecutive policy denials");
    expect(harness.stats().aborted).toBe(true);
    expect(harness.stats().promptCalls).toBe(1);
  }
});

test("stage enhance_mandate omits goal param and preset role parse failures are caught in preflight", async () => {
  const cwd = makeDir("p78-schema-preset-");
  const globalDir = makeDir("p78-schema-preset-g-");
  mkdirSync(path.join(cwd, ".omp", "roles"), { recursive: true });
  // Broken YAML for a custom role referenced only via preset field workerRole
  writeFileSync(path.join(cwd, ".omp", "roles", "broken_exp.yaml"), "id: broken_exp\nname: Broken\npermissions:\n  writable: ['src/[unclosed']\nstance: x\n");

  const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, isProjectTrusted: true });
  const worker = roles.get("worker")!;
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
  cleanup.push(() => store.close());
  const mandate = store.upsertMandate({ goal: "Run check" });

  // 1) Stage enhance_mandate schema must NOT expose goal parameter
  const stageTools = buildStageCompanionTools(
    {},
    {
      cwd, store, role: worker, mandate, epistemicItems: [], upstreamHandoff: null,
      toTarget: "user", conditioningPrompt: "", taskPrompt: "",
    },
    {
      defaultRole: null, showStatusBar: false, supervisorEnabled: false, supervisorModel: "",
      supervisorThinking: "off", supervisorInitialDelaySec: 60, flowMaxRepairRounds: 1, flowRoutingMode: "auto",
    },
  );
  const mandateTool = stageTools.find((t) => t.name === "enhance_mandate");
  expect(mandateTool).toBeDefined();
  expect(mandateTool.parameters.properties.goal).toBeUndefined();

  // 2) Preset role parse diagnostic surfaced cleanly in enhance_flow_start preflight
  const hub = createWorkspaceHub({} as any, {
    globalRolesDir: globalDir,
    builtinRolesDir: BUILTIN_ROLES_DIR,
  });
  const ws = hub.getWorkspace(cwd);
  const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => "s1" } };
  hub.grantProjectTrust(cwd, ws, ctx);
  cleanup.push(() => hub.disposeAll());

  const res: any = await executeStartFlowTool({
    hub, originWs: ws, activeRole: roles.get("coordinator")!, ctx,
    params: { preset: "experiment_loop", goal: "Optimize score", workerRole: "broken_exp", scorerCommand: "echo 1" },
    toolResult: (payload, isError) => ({ payload, isError }),
  });
  expect(res.isError).toBe(true);
  expect(res.payload.invalidGraph).toBe(true);
  expect(res.payload.issues.some((i: any) => i.roleId === "broken_exp")).toBe(true);
});

test("FlowRoomManager syncs machine state on setGraphState/settlement and /flow cancelActive routes through executeCancelFlow", async () => {
  const cwd = makeDir("p78-state-cancel-");
  const globalDir = makeDir("p78-state-cancel-g-");
  const hub = createWorkspaceHub({} as any, {
    globalRolesDir: globalDir,
    builtinRolesDir: BUILTIN_ROLES_DIR,
  });
  cleanup.push(() => hub.disposeAll());
  const ws = hub.getWorkspace(cwd);
  const { room, store } = ws;
  const roles = ws.roles;
  const reviewer = roles.get("reviewer")!;
  const mandate = store.upsertMandate({ goal: "Initial goal", flowId: "f-sync" });
  const spec = compileLinearChain([reviewer], mandate.goal, { soloBlindCritiqueMode: "off" });
  const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
  const machine = createInitialFlowState({ flowId: "f-sync", mandateId: mandate.id, cwd, spec, validation, nowIso: new Date().toISOString() });
  machine.status = "running";
  machine.spec = { ...machine.spec, goal: "Revised goal from machine" };
  machine.reason = "Live machine reason";

  room.beginFlow({ flowId: "f-sync", mandateId: mandate.id, goal: "Initial goal", roleChain: ["reviewer"] });
  room.setGraphState(machine);
  const midSnap = room.getSnapshot();
  expect(midSnap.goal).toBe("Revised goal from machine");
  expect(midSnap.reason).toBe("Live machine reason");

  // Settlement syncs terminal status into machineStateJson (eliminates cp.status=failed vs machine.status=running split-brain)
  const settled = prepareRoomSettlement(midSnap, JSON.stringify(machine), 1, { error: new Error("boom") }, false, null);
  expect(settled.snap.status).toBe("failed");
  const settledMachine = JSON.parse(settled.machineStateJson!);
  expect(settledMachine.status).toBe("failed");
  expect(settledMachine.reason).toContain("boom");

  // /flow cancelActive routes through executeCancelFlow: resolves open pending inputs AND enforces ownership guard!
  const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => "s-cancel" } };
  const inputRec = store.recordPendingFlowInput({ inputId: "in-cancel-1", flowId: "f-sync", sessionId: "s-cancel", text: "stop now", classification: "cancel" });
  expect(inputRec).not.toBeNull();
  expect(store.listOpenPendingFlowInputs("f-sync").some((p) => p.inputId === inputRec!.inputId)).toBe(true);
  const target = hub.getMonitorTargets(ws)[0]!;
  await expect(target.cancelActive!(ctx, "f-sync", new AbortController().signal)).rejects.toThrow("运行实例");

  const activeRun = room.getAbortSignal()!;
  // Finish the flow right after abort is triggered so stopLive confirms settlement synchronously
  activeRun.addEventListener("abort", () => {
    room.finishFlow({ status: "cancelled", cwd, steps: [], finalEnvelope: null, reason: "Cancelled by user." }, ctx);
  }, { once: true });

  const ok = await target.cancelActive!(ctx, "f-sync", activeRun);
  expect(ok).toBe(true);
  expect(store.listOpenPendingFlowInputs("f-sync").some((p) => p.inputId === inputRec!.inputId)).toBe(false);
  const cp = store.getFlowCheckpoint("f-sync")!;
  expect(cp.status).toBe("cancelled");
  expect(JSON.parse(cp.machineStateJson!).status).toBe("cancelled");
});

test("read-only role 3x write denial pauses as tool_elevation and user approval unlocks ONLY that concrete path", async () => {
  const cwd = makeDir("p78-elev-");
  const globalDir = makeDir("p78-elev-g-");
  writeFileSync(path.join(cwd, "README.md"), "old\n");
  writeFileSync(path.join(cwd, "OTHER.md"), "keep\n");

  const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
  const reviewer = roles.get("reviewer")!;
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
  cleanup.push(() => store.close());
  const mandate = store.upsertMandate({ goal: "Fix typo in README.md", flowId: "f-elev" });
  const spec = compileLinearChain([reviewer], mandate.goal, { enableSessionReuse: true, soloBlindCritiqueMode: "off", workspaceStrategy: "inherit_only" });
  const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
  const pool = new FlowSessionPool();

  const harness = makeMockPi(async ({ callIndex, emitEvent, customTools }) => {
    if (callIndex === 1) {
      expect(emitEvent("tool_call", { toolName: "write", input: { path: "README.md", content: "v1\n" } })?.block).toBe(true);
      expect(emitEvent("tool_call", { toolName: "write", input: { path: "README.md", content: "v2\n" } })?.block).toBe(true);
      expect(emitEvent("tool_call", { toolName: "write", input: { path: "README.md", content: "v3\n" } })?.block).toBe(true);
      return;
    }
    // After user approval: README.md write is permitted, OTHER.md is STILL blocked!
    expect(emitEvent("tool_call", { toolName: "write", input: { path: "README.md", content: "fixed\n" } })).toBeUndefined();
    emitEvent("tool_execution_start", { toolCallId: "w-1", toolName: "write", args: { path: "README.md" } });
    writeFileSync(path.join(cwd, "README.md"), "fixed\n");
    emitEvent("tool_execution_end", { toolCallId: "w-1", toolName: "write", args: { path: "README.md" }, result: { content: [{ type: "text", text: "ok" }] } });
    expect(emitEvent("tool_call", { toolName: "write", input: { path: "OTHER.md", content: "bad\n" } })?.block).toBe(true);
    await customTools.get("enhance_handoff").execute("h-1", { verdict: "ready", summary: "Fixed typo in README.md", artifactPaths: ["README.md"] });
  });
  const runner = createOmpRoleSessionRunner(harness.mockPi, { cwd, modelRegistry: null }, undefined, roles, 0, true);

  const paused = await executeFlowGraph({
    cwd, store, flowId: "f-elev", mandate, spec, validation, roles, runner, sessionPool: pool,
  });
  expect(paused.status).toBe("waiting_input");
  expect(paused.finalState.pendingAuthorization?.category).toBe("tool_elevation");
  expect(paused.finalState.pendingAuthorization?.targetPaths).toEqual(["README.md"]);

  const done = await executeFlowGraph({
    cwd, store, flowId: "f-elev", mandate, spec, validation, roles, runner, sessionPool: pool,
    initialState: paused.finalState, resumeReplyText: "放行本次操作",
  });
  expect(done.status).toBe("completed");
  expect(readFileSync(path.join(cwd, "README.md"), "utf8")).toBe("fixed\n");
  expect(readFileSync(path.join(cwd, "OTHER.md"), "utf8")).toBe("keep\n");
});

test("authorizeAuthorizationTool and readCheckpointMachine fail closed on spoofed model replies and corrupt authorization pause", () => {
  const mkHub = (actualText: string, blocked = false): any => ({
    waitingUserTurn: () => blocked ? { blocked: true } : { blocked: false, reply: { text: actualText, key: "k1", at: 1 } },
  });
  // Model claims "放行" when user actually asked a question -> DENIED!
  expect(authorizeAuthorizationTool(mkHub("需要放行吗？"), "f1", {}, { action: "resume", reply: "放行" })).toBe(false);
  // Model claims "放行" when user actually said "不放行" -> DENIED (decision mismatch)!
  expect(authorizeAuthorizationTool(mkHub("不放行"), "f1", {}, { action: "resume", reply: "放行" })).toBe(false);
  // Model claims "cancel" when user said "放行" -> DENIED!
  expect(authorizeAuthorizationTool(mkHub("放行"), "f1", {}, { action: "cancel" })).toBe(false);
  // Non-human / blocked turn -> DENIED!
  expect(authorizeAuthorizationTool(mkHub("放行", true), "f1", {}, { action: "resume", reply: "放行" })).toBe(false);
  // Matching explicit user intent -> ALLOWED!
  expect(authorizeAuthorizationTool(mkHub("放行本次操作"), "f1", {}, { action: "resume", reply: "放行" })).toBe(true);
  expect(authorizeAuthorizationTool(mkHub("取消任务"), "f1", {}, { action: "cancel" })).toBe(true);

  // Corrupt pendingAuthorization in checkpoint fails closed!
  expect(() => readCheckpointMachine({
    flowId: "f-bad",
    machineStateJson: JSON.stringify({ status: "waiting_input", nodeOrder: [], nodes: {}, pendingAuthorization: { category: "invalid_cat", nodeId: "n1" } }),
  } as any)).toThrow(/unreadable/);
  expect(checkpointAuthorizationPause({
    flowId: "f-ok",
    machineStateJson: JSON.stringify({
      status: "waiting_input", nodeOrder: [], nodes: {},
      pendingAuthorization: { category: "protected_path", nodeId: "n1", roleId: "worker", toolName: "write", reason: "prot", options: [] },
    }),
  } as any)?.category).toBe("protected_path");
});


