import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_ENHANCE_SETTINGS } from "../../src/core/settings.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { FlowStageTrace, HandoffEnvelope, ObservedToolCall, RoomEntry } from "../../src/core/types.ts";
import ompEnhance from "../../src/entry.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleSessionRunner, RoleStepContext } from "../../src/flow/orchestrator.ts";
import {
  assessWarmModelSwitch,
  MAX_FLOW_TOOL_RESULT_CHARS,
  projectFlowToolPayload,
  serializeFlowToolPayload,
} from "../../src/omp/flow-payload.ts";
import { formatFlowEventReport } from "../../src/omp/hub-helpers.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";
import { FlowSessionPool } from "../../src/omp/session-pool.ts";
import { projectForegroundPrompt } from "../../src/omp/task-anchor.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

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

describe("Phase 84 — Strict Flow-to-Main Context Isolation & Warm Model-Switch Guard", () => {
  test("serializeFlowToolPayload strips finalState/roleSnapshots/outputTail and stays under 32KB even for a multi-MB Flow snapshot", () => {
    const bigTail = "X".repeat(2_048);
    const makeCall = (i: number): ObservedToolCall => ({
      toolCallId: `tc-${i}`,
      toolName: "bash",
      command: `bun test suite-${i}`,
      summary: `bash bun test suite-${i}`,
      isError: false,
      exitCode: 0,
      executionOutcome: "ok",
      touchedPaths: Array.from({ length: 15 }, (_, k) => `src/mod-${i}/file-${k}.ts`),
      outputSnippet: "O".repeat(240),
      outputTail: bigTail,
      timestamp: "2026-12-07T12:00:00.000Z",
    });
    const bigEnvelope: HandoffEnvelope = {
      id: "ho-big",
      mandateId: "m-big",
      mandateRev: 1,
      parentHandoffId: null,
      fromRole: "worker",
      toTarget: "user",
      verdict: "needs_input",
      summary: "S".repeat(4_000),
      artifacts: Array.from({ length: 120 }, (_, i) => ({
        path: `src/out/file-${i}.ts`,
        sha256: "a".repeat(64),
        byteSize: 1024,
        role: "changed" as const,
      })),
      verifiedFacts: Array.from({ length: 60 }, (_, i) => ({
        claim: `Verified claim ${i}: ${"C".repeat(400)}`,
        evidenceRef: `src/out/file-${i}.ts:10`,
      })),
      openRisks: Array.from({ length: 40 }, (_, i) => `Risk ${i}: ${"R".repeat(300)}`),
      questionsForUser: ["Should we deploy canary first?"],
      feedbackForUpstream: null,
      observedUsage: { inputTokens: 120_000, outputTokens: 8_000, costUsd: 0.42 },
      createdAt: "2026-12-07T12:00:00.000Z",
    };
    const stages: FlowStageTrace[] = Array.from({ length: 10 }, (_, s) => ({
      stageId: `stg-${s}`,
      roleId: "worker",
      roleName: "执行专员",
      round: s,
      modelLabel: "glm/glm-5.3",
      status: "ready",
      startedAt: "2026-12-07T12:00:00.000Z",
      endedAt: "2026-12-07T12:01:00.000Z",
      activeTool: null,
      calls: Array.from({ length: 150 }, (_, i) => makeCall(s * 150 + i)),
      assistantText: "A".repeat(4_000),
      envelope: bigEnvelope,
      notes: Array.from({ length: 20 }, (_, i) => `Note ${i}: ${"N".repeat(250)}`),
    }));
    const entries: RoomEntry[] = Array.from({ length: 300 }, (_, i) => ({
      id: `e-${i}`,
      side: "left",
      speaker: "worker",
      badge: "progress",
      tone: "info",
      text: `Entry ${i}: ${"E".repeat(400)}`,
      timestamp: "2026-12-07T12:00:00.000Z",
    }));

    const bloatedPayload = {
      flowId: "flw-huge",
      status: "waiting_input",
      goal: "Large multi-stage refactor",
      resumable: true,
      finalState: { gigantic: "F".repeat(500_000) },
      roleSnapshots: { worker: { stance: "Y".repeat(50_000) } },
      entries,
      stages,
      steps: stages.map((st, idx) => ({ stepIndex: idx, roleId: st.roleId, round: st.round, envelope: bigEnvelope })),
      finalEnvelope: bigEnvelope,
      pendingVerification: ["target_e2e"],
    };

    const rawBytes = JSON.stringify(bloatedPayload, null, 2).length;
    expect(rawBytes).toBeGreaterThan(3_000_000);

    const projected = projectFlowToolPayload(bloatedPayload) as Record<string, any>;
    expect(projected.finalState).toBeUndefined();
    expect(projected.roleSnapshots).toBeUndefined();
    expect(projected.entries).toHaveLength(20);
    expect(projected.entriesTruncated).toBe(280);
    expect(projected.stages[0].callCount).toBe(150);
    expect(projected.stages[0].calls).toHaveLength(8);
    expect(projected.stages[0].calls[0].outputTail).toBeUndefined();
    expect(projected.stages[0].calls[0].outputSnippet).toBeUndefined();
    expect(projected.stages[0].calls[0].touchedPaths).toBeUndefined();

    const wire = serializeFlowToolPayload(bloatedPayload);
    expect(wire.length).toBeLessThanOrEqual(MAX_FLOW_TOOL_RESULT_CHARS);
    const parsed = JSON.parse(wire);
    expect(parsed.flowId).toBe("flw-huge");
    expect(parsed.status).toBe("waiting_input");
    expect(parsed.finalState).toBeUndefined();
    expect(parsed.roleSnapshots).toBeUndefined();
    expect(parsed.payloadTruncated).toBe(true);
    expect(parsed.pendingVerification).toEqual(["target_e2e"]);
  });

  test("enhance_flow_start(wait=true) and enhance_flow_status never leak finalState, roleSnapshots, or raw outputTail into main session", async () => {
    const cwd = makeDir("p84-tool-");
    const globalDir = makeDir("p84-g-");
    const lockPath = path.join(makeDir("p84-l-"), "lock.json");
    writeFileSync(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto" } } }));

    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        const calls: ObservedToolCall[] = Array.from({ length: 40 }, (_, i) => ({
          toolCallId: `c-${i}`,
          toolName: "bash",
          command: `echo step-${i}`,
          summary: `bash echo step-${i}`,
          isError: false,
          exitCode: 0,
          executionOutcome: "ok",
          touchedPaths: [],
          outputSnippet: `step-${i} ok`,
          outputTail: `RAW_TAIL_SECRET_${i}_` + "Z".repeat(1_800),
          timestamp: new Date().toISOString(),
        }));
        for (const c of calls) stepCtx.observer?.onToolEnd?.(stepCtx.stageId ?? "s1", c);
        const env = createAndVerifyHandoff({
          store: stepCtx.store,
          role: stepCtx.role,
          cwd: stepCtx.cwd,
          mandate: stepCtx.mandate,
          toTarget: stepCtx.toTarget,
          verdict: "ready",
          summary: "Completed bounded check",
          observedCalls: calls,
        });
        return { envelope: env, observedCalls: calls, assistantText: "A".repeat(3_000), usage: null };
      },
    };

    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const tools = new Map<string, any>();
    const pi = {
      cwd,
      on(ev: string, fn: (...args: any[]) => any) { handlers.set(ev, [...(handlers.get(ev) ?? []), fn]); },
      registerTool(spec: any) { tools.set(spec.name, spec); },
      registerCommand() {},
      registerMessageRenderer() {},
      sendMessage() {},
      getAllTools: () => [{ name: "read" }, { name: "bash" }],
      async setActiveTools() {},
      pi: { settings: {} },
    };
    ompEnhance(pi, { globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, pluginLockPath: lockPath, runnerFactory: () => runner });
    const ctx = { cwd, hasUI: false };

    const startText: string = (await tools.get("enhance_flow_start")!.execute("s1", {
      roles: ["reviewer"], goal: "Run 40-call audit", wait: true,
    }, null, null, ctx)).content[0].text;
    const startObj = JSON.parse(startText);
    expect(startObj.status).toBe("completed");
    expect(startObj.finalState).toBeUndefined();
    expect(startObj.roleSnapshots).toBeUndefined();
    expect(startText).not.toContain("RAW_TAIL_SECRET_");
    expect(startText.length).toBeLessThanOrEqual(MAX_FLOW_TOOL_RESULT_CHARS);

    const statusText: string = (await tools.get("enhance_flow_status")!.execute("st1", {
      flowId: startObj.flowId,
    }, null, null, ctx)).content[0].text;
    const statusObj = JSON.parse(statusText);
    expect(statusObj.status).toBe("completed");
    expect(statusObj.finalState).toBeUndefined();
    expect(statusObj.roleSnapshots).toBeUndefined();
    expect(statusObj.stages[0].callCount).toBe(40);
    expect(statusObj.stages[0].calls.length).toBeLessThanOrEqual(8);
    expect(statusText).not.toContain("RAW_TAIL_SECRET_");
    expect(statusText.length).toBeLessThanOrEqual(MAX_FLOW_TOOL_RESULT_CHARS);

    for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
  });

  test("formatFlowEventReport caps artifacts/facts/risks/summary while preserving user questions verbatim", () => {
    const cwd = makeDir("p84-report-");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const mandate = store.upsertMandate({ goal: "Big report test", flowId: "flw-rep" });
      const env: HandoffEnvelope = {
        id: "ho-rep",
        mandateId: mandate.id,
        mandateRev: 1,
        parentHandoffId: null,
        fromRole: "worker",
        toTarget: "user",
        verdict: "needs_input",
        summary: "S".repeat(3_000),
        artifacts: Array.from({ length: 60 }, (_, i) => ({ path: `f-${i}.ts`, sha256: "b".repeat(64), byteSize: 10, role: "changed" as const })),
        verifiedFacts: Array.from({ length: 30 }, (_, i) => ({ claim: `Fact ${i}`, evidenceRef: `f-${i}.ts:1` })),
        openRisks: Array.from({ length: 25 }, (_, i) => `Risk ${i}`),
        questionsForUser: ["CRITICAL_USER_QUESTION_VERBATIM?"],
        feedbackForUpstream: null,
        observedUsage: null,
        createdAt: new Date().toISOString(),
      };
      const report = formatFlowEventReport(
        {
          targetWs: { cwd, store, roles: new Map(), room: { getSnapshot: () => ({ flowId: "flw-rep", goal: mandate.goal, cwd, roleChain: ["worker"], status: "waiting_input", startedAt: null, endedAt: null, activeStageId: null, entries: [], stages: [{ stageId: "s1", roleId: "worker", roleName: "W", round: 0, modelLabel: "m", status: "needs_input", startedAt: "", endedAt: "", activeTool: null, calls: [], assistantText: "", envelope: env, notes: [] }] }) } } as any,
          originWs: {} as any,
          ctx: { cwd },
          flowId: "flw-rep",
          mandate,
          roleChain: ["worker"],
          result: { status: "waiting_input", cwd, steps: [], finalEnvelope: env },
        },
        {
          flowId: "flw-rep", goal: mandate.goal, cwd, roleChain: ["worker"], status: "waiting_input",
          startedAt: null, endedAt: null, activeStageId: null, entries: [],
          stages: [{ stageId: "s1", roleId: "worker", roleName: "W", round: 0, modelLabel: "m", status: "needs_input", startedAt: "", endedAt: "", activeTool: null, calls: [], assistantText: "", envelope: env, notes: [] }],
        },
      );
      expect(report).toContain("+35 more");
      expect(report).toContain("+14 more facts");
      expect(report).toContain("+13 more risks");
      expect(report).toContain("truncated 1800 chars");
      expect(report).toContain("CRITICAL_USER_QUESTION_VERBATIM?");
    } finally {
      store.close();
    }
  });

  test("projectForegroundPrompt and before_agent_start deduplicate conditioning blocks even before compaction", async () => {
    const cond1 = "<omp-enhance-conditioning>\n## Active Role: coordinator\nv1\n</omp-enhance-conditioning>";
    const cond2 = "<omp-enhance-conditioning>\n## Active Role: coordinator\nv2\n</omp-enhance-conditioning>";

    // Array replay without anchor
    const p1 = projectForegroundPrompt(["HOST_BASE", cond1, "OTHER_EXT"], null, cond2);
    expect(p1).toEqual(["HOST_BASE", cond2, "OTHER_EXT"]);

    // Joined single-string replay without anchor
    const joined = `HOST_BASE\n\n${cond1}\n\nOTHER_EXT`;
    const p2 = projectForegroundPrompt([joined], null, cond2);
    const p2Text = p2.join("\n");
    expect((p2Text.match(/<omp-enhance-conditioning>/g) ?? []).length).toBe(1);
    expect(p2Text).toContain("v2");
    expect(p2Text).not.toContain("v1");

    // End-to-end before_agent_start replay 4 times without compaction -> always exactly 1 conditioning block!
    const cwd = makeDir("p84-prompt-");
    const globalDir = makeDir("p84-pg-");
    const lockPath = path.join(makeDir("p84-pl-"), "lock.json");
    writeFileSync(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator" } } }));
    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    ompEnhance({
      cwd,
      on(ev: string, fn: (...args: any[]) => any) { handlers.set(ev, [...(handlers.get(ev) ?? []), fn]); },
      registerTool() {}, registerCommand() {}, registerMessageRenderer() {}, sendMessage() {},
      getAllTools: () => [{ name: "read" }], async setActiveTools() {}, pi: { settings: {} },
    }, { globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, pluginLockPath: lockPath });
    const ctx = { cwd, hasUI: false };

    let sysPrompt: unknown = ["HOST_BASE"];
    for (let i = 0; i < 4; i++) {
      for (const fn of handlers.get("before_agent_start") ?? []) {
        const res = await fn({ systemPrompt: sysPrompt }, ctx);
        if (res?.systemPrompt) sysPrompt = res.systemPrompt;
      }
      const joinedSys = Array.isArray(sysPrompt) ? sysPrompt.join("\n") : String(sysPrompt);
      expect((joinedSys.match(/<omp-enhance-conditioning>/g) ?? []).length).toBe(1);
    }
    for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
  });

  test("warm session model-switch guard disposes bloated or cross-API sessions and recreates clean session from checkpoint", async () => {
    const bigSession = { getContextUsage: () => ({ tokens: 180_000 }), messages: [] };
    const smallModel = { provider: "lab", id: "small-128k", api: "openai-completions", contextWindow: 128_000 };
    const bigModel = { provider: "lab", id: "big-700k", api: "openai-completions", contextWindow: 700_000 };
    const crossApiModel = { provider: "anthropic", id: "claude-sonnet", api: "anthropic-messages", contextWindow: 200_000 };

    // Overflow (>75% of 128k) -> unsafe
    const overflowCheck = assessWarmModelSwitch(bigSession, { provider: "lab", id: "big-700k", api: "openai-completions", contextWindow: 700_000 }, smallModel);
    expect(overflowCheck.safe).toBe(false);

    // Cross-API with active history -> unsafe
    const crossApiCheck = assessWarmModelSwitch(
      { getContextUsage: () => ({ tokens: 12_000 }), messages: [] },
      { provider: "lab", id: "big-700k", api: "openai-completions", contextWindow: 700_000 },
      crossApiModel,
    );
    expect(crossApiCheck.safe).toBe(false);

    // Same model -> unchanged & safe
    const sameCheck = assessWarmModelSwitch(bigSession, { provider: "lab", id: "big-700k", api: "openai-completions", contextWindow: 700_000 }, bigModel);
    expect(sameCheck).toMatchObject({ safe: true, unchanged: true });

    // End-to-end FlowSessionPool + createOmpRoleSessionRunner: switching from 700k (180k used) to 128k disposes warm handle & creates fresh session!
    const cwd = makeDir("p84-warm-");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "g"), builtinRolesDir: BUILTIN_ROLES_DIR, isProjectTrusted: true });
      const mandate = store.upsertMandate({ goal: "Inspect cleanly", flowId: "flw-warm" });
      let createdSessions = 0;
      let disposedWarm = false;
      let hotSwitched = false;
      const pi: any = {
        cwd,
        getAllTools: () => [{ name: "read" }],
        pi: {
          settings: {},
          createAgentSession: async (opts: any) => {
            createdSessions += 1;
            const myIdx = createdSessions;
            const handoffTool = opts.customTools.find((t: any) => t.name === "enhance_handoff");
            return {
              session: {
                messages: [],
                getContextUsage: () => ({ tokens: myIdx === 1 ? 180_000 : 4_000 }),
                setModel: async () => { hotSwitched = true; },
                setActiveTools: async () => {},
                getLastAssistantText: () => "ok",
                dispose: async () => { if (myIdx === 1) disposedWarm = true; },
                prompt: async () => {
                  await handoffTool.execute(`h-${myIdx}`, {
                    verdict: myIdx === 1 ? "needs_input" : "ready",
                    summary: `Turn ${myIdx}`,
                    ...(myIdx === 1 ? { questionsForUser: ["Continue?"] } : {}),
                  });
                },
              },
            };
          },
        },
      };
      const hostCtx: any = {
        cwd,
        model: bigModel,
        modelRegistry: { getAvailable: () => [bigModel, smallModel], find: (p: string, id: string) => [bigModel, smallModel].find((m) => m.provider === p && m.id === id) },
      };
      const pool = new FlowSessionPool(pi, hostCtx);
      const runner = createOmpRoleSessionRunner(pi, hostCtx, { ...DEFAULT_ENHANCE_SETTINGS }, roles, 0, true);
      const testRole = { ...roles.get("planner")!, exit: { ...roles.get("planner")!.exit, requireToolEvidence: false } };
      const baseStep: RoleStepContext = {
        cwd, store, role: testRole, mandate, epistemicItems: [], upstreamHandoff: null, userSteers: [],
        toTarget: "user", flowId: "flw-warm", nodeId: "plan", stageId: "st-1",
        conditioningPrompt: "Stance:\nPlan.", taskPrompt: "Inspect",
        keepSessionWarm: true, reuseSession: false, sessionPool: pool,
      };
      const out1 = await runner.runRoleTurn(baseStep);
      expect(out1.sessionWarm).toBe(true);
      expect(createdSessions).toBe(1);

      // Now user switches host model to 128k while paused -> turn 2 MUST dispose the 180k warm session and start a clean fresh session!
      hostCtx.model = smallModel;
      const out2 = await runner.runRoleTurn({ ...baseStep, stageId: "st-2", reuseSession: true });
      expect(out2.envelope?.verdict).toBe("ready");
      expect(disposedWarm).toBe(true);
      expect(hotSwitched).toBe(false);
      expect(createdSessions).toBe(2);
      expect(out2.modelLabel).toBe("lab/small-128k");
      await pool.disposeAll();
    } finally {
      store.close();
    }
  });
});
