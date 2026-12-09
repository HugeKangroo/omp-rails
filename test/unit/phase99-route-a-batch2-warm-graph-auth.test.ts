import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { canRoleDelegateTo, TurnTracker } from "../../src/core/policy.ts";
import { resolveNodeEffectiveRole } from "../../src/core/scope.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { DEFAULT_FLOW_POLICIES, type FlowGraphSpec, type FlowNodeSpec } from "../../src/core/graph-types.ts";
import type { ObservedToolCall, RoleSpec } from "../../src/core/types.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { createInitialFlowState, transitionFlow } from "../../src/flow/machine.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";
import { classifyPolicyAuthorization } from "../../src/omp/session-delegation.ts";
import { FlowSessionPool } from "../../src/omp/session-pool.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("phase99 Route A Batch 2: immutable warm-session envelope, graph concurrency, auth & scope", () => {
  test("warm-session rebind failure preserves live bindings on fallback fresh session, and readOnlyBashSandbox mismatch forces fresh session", async () => {
    const cwd = makeTmp("omp-p99-warm-");
    const globalDir = makeTmp("omp-p99-global-");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
    const worker = roles.get("worker")!;
    const roBashRole: RoleSpec = {
      ...worker,
      id: "ro-bash",
      permissions: { tools: ["read", "bash"], writable: [], protected: ["**"] },
    };

    try {
      const m = store.upsertMandate({ goal: "Test warm envelope", flowId: "flw-warm" });
      let createCount = 0;
      let capturedSecondTurnCustomTools: any[] = [];
      let capturedThirdTurnCustomTools: any[] = [];
      let failNextSetActiveTools = false;
      const pool = new FlowSessionPool({}, { cwd });

      const pi: any = {
        cwd,
        getAllTools: () => [{ name: "read" }, { name: "write" }, { name: "edit" }, { name: "bash" }],
        pi: {
          createAgentSession: async (opts: any) => {
            createCount += 1;
            const myIndex = createCount;
            if (myIndex === 2) capturedSecondTurnCustomTools = opts.customTools ?? [];
            if (myIndex === 3) capturedThirdTurnCustomTools = opts.customTools ?? [];
            const handoffTool = (opts.customTools ?? []).find((t: any) => t.name === "enhance_handoff");
            return {
              session: {
                messages: [],
                getActiveToolNames: () => [...(opts.toolNames ?? [])],
                setActiveTools: async () => {
                  if (failNextSetActiveTools) {
                    failNextSetActiveTools = false;
                    throw new Error("simulated setActiveTools failure");
                  }
                },
                prompt: async () => {
                  if (myIndex !== 3) writeFileSync(path.join(cwd, `f-${myIndex}.txt`), `turn-${myIndex}\n`, "utf8");
                  await handoffTool.execute("tc-1", {
                    verdict: "ready",
                    summary: `Turn ${myIndex} complete`,
                    artifactPaths: myIndex === 3 ? [] : [`f-${myIndex}.txt`],
                  });
                },
                getLastAssistantText: () => `done-${myIndex}`,
                dispose: async () => {},
              },
            };
          },
        },
      };
      const hostCtx = { cwd, model: { provider: "openai", id: "gpt-test", contextWindow: 128000 } };
      pool.setHostCtx(hostCtx);
      const runner = createOmpRoleSessionRunner(pi, hostCtx, undefined, roles);

      // 1) Turn 1 creates a writable warm session (readOnlyBashSandbox = false).
      const r1 = await runner.runRoleTurn({
        store, flowId: "flw-warm", nodeId: "n1", stageId: "s1", role: worker, mandate: m, cwd,
        epistemicItems: [], upstreamHandoff: null,
        toTarget: "user", conditioningPrompt: "Stance:\nwork", taskPrompt: "do 1",
        round: 0, sessionPool: pool, keepSessionWarm: true,
      });
      expect(createCount).toBe(1);
      expect(r1.envelope?.verdict).toBe("ready");

      // 2) Turn 2 fails rebind setActiveTools -> fallback fresh session MUST retain valid baselineSnap & bindings!
      failNextSetActiveTools = true;
      const r2 = await runner.runRoleTurn({
        store, flowId: "flw-warm", nodeId: "n1", stageId: "s2", role: worker, mandate: m, cwd,
        epistemicItems: [], upstreamHandoff: null,
        toTarget: "user", conditioningPrompt: "Stance:\nwork", taskPrompt: "do 2",
        round: 1, sessionPool: pool, reuseSession: true, keepSessionWarm: true,
      });
      expect(createCount).toBe(2);
      expect(r2.envelope?.verdict).toBe("ready");
      expect(r2.envelope?.artifacts.some((a) => a.path === "f-2.txt")).toBe(true);
      expect(capturedSecondTurnCustomTools.length).toBeGreaterThan(0);

      // 3) Turn 3 switches to read-only bash role -> envelope mismatch MUST force fresh sandboxed session (not reuse writable bash)!
      const r3 = await runner.runRoleTurn({
        store, flowId: "flw-warm", nodeId: "n1", stageId: "s3", role: roBashRole, mandate: m, cwd,
        epistemicItems: [], upstreamHandoff: null,
        toTarget: "user", conditioningPrompt: "Stance:\nro", taskPrompt: "check",
        round: 2, sessionPool: pool, reuseSession: true, keepSessionWarm: false,
      });
      expect(createCount).toBe(3);
      expect(r3.envelope?.verdict).toBe("ready");
      expect(capturedThirdTurnCustomTools.some((t: any) => t.name === "bash")).toBe(true);
      await pool.disposeAll();
    } finally {
      store.close();
    }
  });

  test("NODE_NEEDS_INPUT under branch_only schedules ready sibling instead of crashing Flow as failed", async () => {
    const cwd = makeTmp("omp-p99-branch-");
    const globalDir = makeTmp("omp-p99-bglobal-");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });

    try {
      const m = store.upsertMandate({ goal: "Parallel branch_only test", flowId: "flw-bo" });
      const spec: FlowGraphSpec = {
        version: 1,
        goal: m.goal,
        preset: "custom",
        policies: {
          ...DEFAULT_FLOW_POLICIES,
          maxConcurrency: 1, // A runs first while B stays ready!
          maxRepairRounds: 1,
          pauseOnWaitingInput: "branch_only",
        },
        nodes: [
          { id: "a", kind: "role", role: "planner", dependsOn: [] },
          { id: "b", kind: "role", role: "planner", dependsOn: [] },
        ],
      };
      const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
      const ran: string[] = [];
      const res = await executeFlowGraph({
        cwd, store, flowId: "flw-bo", mandate: m, spec, validation, roles,
        runner: {
          async runRoleTurn(stepCtx) {
            ran.push(stepCtx.nodeId!);
            const call: ObservedToolCall = {
              toolCallId: `tc-${stepCtx.nodeId}`, toolName: "read", isError: false,
              touchedPaths: [], timestamp: new Date().toISOString(),
            };
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              toTarget: "user",
              verdict: stepCtx.nodeId === "a" ? "needs_input" : "ready",
              summary: stepCtx.nodeId === "a" ? "Need clarification on A" : "B completed",
              questionsForUser: stepCtx.nodeId === "a" ? ["Which option for A?"] : undefined,
              observedCalls: [call],
            });
            return { envelope: env, observedCalls: [call], assistantText: "ok", usage: null };
          },
        },
      });
      // B must have executed while A waited, and Flow settles cleanly to waiting_input (NOT failed)!
      expect(ran).toEqual(["a", "b"]);
      expect(res.status).toBe("waiting_input");
      expect(res.finalState?.nodes.b?.status).toBe("succeeded");
      expect(res.finalState?.nodes.a?.status).toBe("waiting_input");
    } finally {
      store.close();
    }
  });

  test("top-level DAG join='any' succeeds even when losing branch fails/blocks", () => {
    const roles = discoverRoles({ cwd: makeTmp("omp-p99-any-"), builtinRolesDir: BUILTIN_ROLES_DIR });
    const spec: FlowGraphSpec = {
      version: 1,
      goal: "Join any test",
      preset: "custom",
      policies: { ...DEFAULT_FLOW_POLICIES, maxConcurrency: 2, maxRepairRounds: 0, pauseOnWaitingInput: "branch_only" },
      nodes: [
        { id: "fast", kind: "role", role: "planner", dependsOn: [] },
        { id: "slow", kind: "role", role: "planner", dependsOn: [] },
        { id: "after", kind: "role", role: "planner", dependsOn: ["fast", "slow"], join: "any" },
      ],
    };
    const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
    const now = new Date().toISOString();
    let st = createInitialFlowState({ flowId: "f-any", mandateId: "m-any", cwd: "/tmp", spec, validation, nowIso: now });
    st = transitionFlow(st, { type: "FLOW_START" }, now).state;
    const mkEnv = (id: string) => ({
      id, mandateId: "m-any", mandateRev: 1, parentHandoffId: null, fromRole: "planner", toTarget: "user",
      verdict: "ready" as const, summary: "ok", artifacts: [], verifiedFacts: [], openRisks: [],
      feedbackForUpstream: null, observedUsage: null, createdAt: now,
    });
    st = transitionFlow(st, { type: "NODE_SUCCEEDED", nodeId: "fast", stageId: st.nodes.fast!.activeStageId!, handoff: mkEnv("h1") }, now).state;
    st = transitionFlow(st, { type: "NODE_BLOCKED", nodeId: "slow", stageId: st.nodes.slow!.activeStageId!, reason: "slow failed" }, now).state;
    st = transitionFlow(st, { type: "NODE_SUCCEEDED", nodeId: "after", stageId: st.nodes.after!.activeStageId!, handoff: mkEnv("h2") }, now).state;
    expect(st.status).toBe("completed");
  });

  test("hygiene blocks never trigger tool_elevation auth loop, lockedProtected blocks colliding writableScope, and phase IDs cannot self-delegate", () => {
    const cwd = makeTmp("omp-p99-scope-");
    const roles = discoverRoles({ cwd, builtinRolesDir: BUILTIN_ROLES_DIR });
    const worker = roles.get("worker")!;

    // 1) Hygiene block must return null (not tool_elevation for bash).
    const auth = classifyPolicyAuthorization({
      cur: {
        stepCtx: { flowId: "f1", nodeId: "n1", cwd, role: worker } as any,
        childTracker: new TurnTracker(),
        baselineSnap: null, baselineConfigSnap: null, stageId: "s1", turnStartMessageIndex: 0,
        stageStartedJobIds: new Set(), submittedEnvelope: null, boundaryViolations: [],
        touchActivity: () => {}, activeConsultation: null, consultations: [], visionCapable: null,
        consecutivePolicyDenials: 4,
      },
      toolName: "bash",
      toolInput: { command: "rm -rf /tmp/*" },
      reason: 'Blocked destructive wildcard deletion on shared temp directory ("/tmp/*"). Write temporary files only inside StageTempDir.',
    });
    expect(auth).toBeNull();

    // 2) lockedProtected merged before narrowRolePermissions rejects colliding writableScope.
    const node: FlowNodeSpec = {
      id: "child", kind: "role", role: "worker", dependsOn: [],
      writableScope: ["algo_work/benchmark/eval.py"],
      lockedProtected: ["algo_work/benchmark/**"],
    };
    const res = resolveNodeEffectiveRole(worker, node);
    expect(res.ok).toBe(false);

    // 3) Workflow phase ID "worker__iterate" cannot bypass self-delegation to "worker".
    const phaseRole: RoleSpec = { ...worker, id: "worker__iterate" };
    expect(canRoleDelegateTo(phaseRole, worker, { allowSameRoleFork: false }).allowed).toBe(false);
    expect(canRoleDelegateTo(phaseRole, worker, { allowSameRoleFork: true }).allowed).toBe(true);
  });
});
