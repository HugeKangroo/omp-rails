import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { StageLoopGuard } from "../../src/core/loop-guard.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { ObservedToolCall, RoleSpec } from "../../src/core/types.ts";
import { classifyAuthorizationReply } from "../../src/flow/auth-pause.ts";
import { maybeRunSoloBlindCritique } from "../../src/flow/blind-critique.ts";
import { resolveInheritedCheckoutCwd } from "../../src/flow/delivery-invalidation.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { applyLivePatchOnState } from "../../src/flow/executor-gate.ts";
import { runProjectFastVerifyChecksAsync } from "../../src/flow/fast-verify.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { evaluateHumanReply, inferHumanNodeMode } from "../../src/flow/human-policy.ts";
import { createInitialFlowState, transitionFlow } from "../../src/flow/machine.ts";
import type { RoleSessionRunner } from "../../src/flow/stage-runner.ts";
import { planBatch } from "../../src/flow/swarm-batch.ts";
import { failedStageEvent } from "../../src/flow/usage-ledger.ts";
import { createGitWorktreeManager } from "../../src/flow/worktree.ts";
import { parseNodeSpecs } from "../../src/omp/graph-dispatch.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { extractSessionHostError } from "../../src/omp/session-evidence.ts";
import { inspectForegroundTurnEnd } from "../../src/omp/turn-inspection.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(cwd: string): void {
  execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd, stdio: "ignore" });
  writeFileSync(path.join(cwd, "README.md"), "# demo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd, stdio: "ignore" });
}

describe("Phase 93 (Batch 1): Ambiguous Intent, Execution Hardening & Multi-Agent Permissions P0s", () => {
  test("1A: clarification questions keep pending-input holds open and do not false-trigger unfulfilledAction", () => {
    const cwd = makeTempDir("b1-clarify-");
    const branch: unknown[] = [];
    const sid = "s-clarify";
    const ctx = {
      cwd, hasUI: false,
      sessionManager: { getSessionId: () => sid, getBranch: () => branch },
      ui: { notify: () => {} },
    };
    const hub = createWorkspaceHub({ cwd, getAllTools: () => [], getActiveTools: () => [] }, {
      pluginLockPath: path.join(cwd, "lock.json"),
      globalRolesDir: path.join(cwd, "none"),
      builtinRolesDir: BUILTIN_ROLES_DIR,
    });
    cleanups.push(() => hub.disposeAll());
    const ws = hub.getWorkspace(ctx);
    const m = ws.store.upsertMandate({ goal: "Build report", sessionId: sid });
    const flowId = ws.room.beginFlow({ mandateId: m.id, goal: m.goal, roleChain: ["worker"] });

    hub.inputSync.onHostUserInput({ id: "u-ambig", text: "改一下" }, ctx, () => ({ originWs: ws, allWorkspaces: [ws] }));
    branch.push({ type: "message", message: { role: "user", content: "改一下" } });
    hub.inputSync.observeHostTurnEvent(sid, "message_end", { message: { role: "user", content: "改一下" } }, ctx);

    // Coordinator asks a disambiguation question -> hold MUST remain open!
    const askRes = hub.inputSync.onForegroundTurnEnd(sid, ctx, {
      messages: [
        { role: "user", content: "改一下" },
        { role: "assistant", content: "请问你想：1. 调整报告格式 2. 修改数据口径？", stopReason: "stop" },
      ],
    });
    expect(askRes.asksClarification).toBe(true);
    expect(askRes.unfulfilledAction).toBe(false);
    expect(ws.store.listOpenPendingFlowInputs(flowId).map((p) => p.inputId)).toEqual(["u-ambig"]);

    // Ordinary explanatory reply ("我先把当前情况说明一下") is NOT unfulfilledAction.
    const explain = inspectForegroundTurnEnd({
      messages: [
        { role: "user", content: "怎么回事" },
        { role: "assistant", content: "我先把当前情况说明一下，目前后台专员正在运行中。", stopReason: "stop" },
      ],
    });
    expect(explain.unfulfilledAction).toBe(false);
  });

  test("1A: human-policy & auth-pause reject tentative checks/standalone refusals and support numbered options", () => {
    // Approval prompt mentioning budget/format still infers approval mode
    expect(inferHumanNodeMode({ prompt: "是否确认按该预算和格式发布？" })).toBe("approval");

    // Tentative checks fail closed as hold
    expect(evaluateHumanReply({ prompt: "是否批准合并？", mode: "approval" }, "先确认一下影响").decision).toBe("hold");
    expect(evaluateHumanReply({ prompt: "是否批准合并？", mode: "approval" }, "先看看通过率").decision).toBe("hold");
    expect(evaluateHumanReply({ prompt: "是否批准合并？", mode: "approval" }, "确认影响范围").decision).toBe("hold");

    // Standalone refusal in input mode never proceeds
    expect(evaluateHumanReply({ prompt: "请提供预算参数", mode: "input" }, "不行").decision).toBe("hold");
    expect(evaluateHumanReply({ prompt: "请提供预算参数", mode: "input" }, "不同意").decision).toBe("cancel");
    // Domain constraint with negation in input mode still proceeds
    expect(evaluateHumanReply({ prompt: "请提供指标偏好", mode: "input" }, "不要优化均值，以 P99 延迟为准").decision).toBe("proceed");

    // Numbered option selection works for both human-policy and auth-pause
    const cfg = { prompt: "是否批准？", mode: "approval" as const, options: ["同意", "暂缓", "取消"] };
    expect(evaluateHumanReply(cfg, "1")).toMatchObject({ decision: "proceed", matchedOption: "同意" });
    expect(evaluateHumanReply(cfg, "选项 2")).toMatchObject({ decision: "hold", matchedOption: "暂缓" });
    expect(evaluateHumanReply(cfg, "3.")).toMatchObject({ decision: "cancel", matchedOption: "取消" });

    expect(classifyAuthorizationReply("1")).toBe("approve");
    expect(classifyAuthorizationReply("选2")).toBe("decline_suggest");
    expect(classifyAuthorizationReply("选项 3")).toBe("cancel");
  });

  test("1A: auto blind critique pauses with needs_input instead of silently passing", async () => {
    const cwd = makeTempDir("b1-critique-");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    cleanups.push(() => store.close());
    const roles = discoverRoles({ cwd, builtinRolesDir: BUILTIN_ROLES_DIR, globalRolesDir: path.join(cwd, "none") });
    const worker = roles.get("worker")!;
    const mandate = store.upsertMandate({ goal: "Update app", flowId: "flw-crit" });
    mkdirSync(path.join(cwd, "src"), { recursive: true });
    writeFileSync(path.join(cwd, "src/a.ts"), "export const a = 1;\n", "utf8");
    writeFileSync(path.join(cwd, "src/b.ts"), "export const b = 2;\n", "utf8");
    const calls: ObservedToolCall[] = [
      { toolCallId: "w1", toolName: "write", isError: false, touchedPaths: ["src/a.ts"], timestamp: new Date().toISOString() },
      { toolCallId: "w2", toolName: "write", isError: false, touchedPaths: ["src/b.ts"], timestamp: new Date().toISOString() },
    ];
    const env = createAndVerifyHandoff({
      store, role: worker, cwd, mandate, toTarget: "user", verdict: "ready",
      summary: "Updated a and b", artifactPaths: ["src/a.ts", "src/b.ts"], observedCalls: calls,
    });
    const spec = compileLinearChain([worker], mandate.goal, { soloBlindCritiqueMode: "auto" });
    const val = validateFlowGraph({ spec, roles, isGitRepo: false });
    const state = createInitialFlowState({ flowId: "flw-crit", mandateId: mandate.id, cwd, spec, validation: val, nowIso: new Date().toISOString() });

    const outcome = await maybeRunSoloBlindCritique({
      cwd, projectCwd: cwd, store, state, nodeSpec: spec.nodes[0]!, stageId: "s1", attempt: 1, repairRound: 0,
      authorRole: worker, mandate, envelope: env, roles, roleOf: (id) => roles.get(id),
      runner: {
        async runRoleTurn(stepCtx) {
          const readCall: ObservedToolCall = { toolCallId: "r1", toolName: "read", isError: false, touchedPaths: ["src/a.ts"], timestamp: new Date().toISOString() };
          const cEnv = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: "user", verdict: "needs_input", summary: "Unclear edge case",
            questionsForUser: ["Should negative input throw or clamp to 0?"], observedCalls: [readCall],
          });
          return { envelope: cEnv, observedCalls: [readCall], assistantText: "needs input", usage: null };
        },
      },
    });
    expect(outcome.action).toBe("needs_input");
    expect(outcome.questionsForUser?.[0]).toContain("Should negative input throw or clamp to 0?");
  });

  test("1B: _flow multi-turn needs_input resume carries over prior-turn files cleanly to final Git delivery", async () => {
    const cwd = makeTempDir("b1-carryover-");
    initGitRepo(cwd);
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    cleanups.push(() => store.close());
    const roles = discoverRoles({ cwd, builtinRolesDir: BUILTIN_ROLES_DIR, globalRolesDir: path.join(cwd, "none") });
    const worker = roles.get("worker")!;
    const mandate = store.upsertMandate({ goal: "Write part1 and part2", flowId: "flw-carry" });
    const spec = compileLinearChain([worker], mandate.goal, { soloBlindCritiqueMode: "off" });
    const val = validateFlowGraph({ spec, roles, isGitRepo: true });
    const worktreeManager = createGitWorktreeManager();

    let turn = 0;
    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        turn += 1;
        if (turn === 1) {
          // Turn 1 writes part1.txt inside _flow sandbox and pauses with needs_input
          writeFileSync(path.join(stepCtx.cwd, "part1.txt"), "hello-1\n", "utf8");
          const call: ObservedToolCall = { toolCallId: "c1", toolName: "write", isError: false, touchedPaths: ["part1.txt"], timestamp: new Date().toISOString() };
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: "user", verdict: "needs_input", summary: "Need format for part2",
            questionsForUser: ["Use uppercase for part2?"], baselineSnapshot: stepCtx.beforeSnapshot,
            observedCalls: [call],
          });
          return { envelope: env, observedCalls: [call], assistantText: "ask", usage: null };
        }
        // Turn 2 only writes part2.txt (does NOT re-write or re-list part1.txt!)
        writeFileSync(path.join(stepCtx.cwd, "part2.txt"), "HELLO-2\n", "utf8");
        const call: ObservedToolCall = { toolCallId: "c2", toolName: "write", isError: false, touchedPaths: ["part2.txt"], timestamp: new Date().toISOString() };
        const env = createAndVerifyHandoff({
          store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
          toTarget: "user", verdict: "ready", summary: "Finished part2",
          artifactPaths: ["part2.txt"], baselineSnapshot: stepCtx.beforeSnapshot,
          priorTurnChangedPaths: stepCtx.priorTurnChangedPaths,
          priorTurnDeletedPaths: stepCtx.priorTurnDeletedPaths,
          observedCalls: [call],
        });
        return { envelope: env, observedCalls: [call], assistantText: "done", usage: null };
      },
    };

    const paused = await executeFlowGraph({ cwd, store, flowId: "flw-carry", mandate, spec, validation: val, roles, runner, worktreeManager });
    expect(paused.status).toBe("waiting_input");

    const done = await executeFlowGraph({
      cwd, store, flowId: "flw-carry", mandate, spec, validation: val, roles, runner, worktreeManager,
      initialState: paused.finalState, resumeReplyText: "是的，用大写",
    });
    expect(done.status, done.reason).toBe("completed");
    expect(readFileSync(path.join(cwd, "part1.txt"), "utf8")).toBe("hello-1\n");
    expect(readFileSync(path.join(cwd, "part2.txt"), "utf8")).toBe("HELLO-2\n");
  });

  test("1B: async fast-verify, retryable missing_handoff, loop-guard oscillation/bash/stop, and scoped hostError scan", async () => {
    const cwd = makeTempDir("b1-fv-");
    const roles = discoverRoles({ cwd, builtinRolesDir: BUILTIN_ROLES_DIR, globalRolesDir: path.join(cwd, "none") });
    const worker = roles.get("worker")!;
    const ok = await runProjectFastVerifyChecksAsync({
      cwd, role: worker, verdict: "ready", isProjectTrusted: true, baselineSnapshot: null,
      changedPaths: ["src/a.ts"], observedCalls: [],
      rules: [{ id: "echo-ok", command: "echo fast-ok", timeoutSec: 5 }],
    });
    expect(ok.ok).toBe(true);
    expect(ok.ran[0]?.exitCode).toBe(0);

    const ev = failedStageEvent("worker", { ok: false, status: "missing_handoff", reason: "forgot handoff" });
    expect(ev.type).toBe("NODE_HOST_ERROR");
    expect(ev.type === "NODE_HOST_ERROR" && ev.retryable).toBe(true);

    // LoopGuard catches read-only bash spin, 2-step oscillation, and reaches hard stop
    const g1 = new StageLoopGuard();
    for (let i = 0; i < 3; i++) g1.observeToolResult({ toolName: "bash", input: { command: "git status" }, content: [], isError: false });
    const bashEsc = g1.observeToolResult({ toolName: "bash", input: { command: "git status" }, content: [], isError: false });
    expect(bashEsc.severity).toBe("escalate");

    const g2 = new StageLoopGuard();
    const rA = () => g2.observeToolResult({ toolName: "read", input: { path: "a.ts" }, content: [], isError: false });
    const rB = () => g2.observeToolResult({ toolName: "read", input: { path: "b.ts" }, content: [], isError: false });
    expect(rA().severity).toBe("none");
    expect(rB().severity).toBe("none");
    expect(rA().severity).toBe("none");
    expect(rB().severity).toBe("nudge");
    rA();
    expect(rB().severity).toBe("escalate");
    rA(); rB(); rA();
    expect(rB().severity).toBe("stop");

    // extractSessionHostError ignores errors before turnStartMessageIndex
    const fakeSession = {
      messages: [
        { role: "assistant", stopReason: "error", errorMessage: "old turn 502" },
        { role: "user", content: "retry" },
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] },
      ],
      getLastAssistantMessage: () => ({ role: "assistant", stopReason: "stop" }),
    };
    expect(extractSessionHostError(fakeSession, 2)).toBeNull();
    expect(extractSessionHostError(fakeSession, 0)).toContain("old turn 502");
  });

  test("1C: permissions P0s — empty arrays preserved, worktree child inherits parent wt, judge batch accepted, exit sat enforced, grants consumed", () => {
    const cwd = makeTempDir("b1-perm-");
    const roles = discoverRoles({ cwd, builtinRolesDir: BUILTIN_ROLES_DIR, globalRolesDir: path.join(cwd, "none") });

    // 1) asStrArrKeepEmpty: writableScope: [] and tools: [] MUST NOT turn into undefined!
    const parsed = parseNodeSpecs([{ id: "ro", kind: "role", role: "worker", writableScope: [], tools: [] }]);
    expect(parsed[0]!.writableScope).toEqual([]);
    expect(parsed[0]!.tools).toEqual([]);

    // 2) validateFlowGraph enforces checkRoleExitSatisfiability (stripping bash from qa rejected at compile time)
    const badSpec = {
      version: 1 as const, goal: "Strip bash from qa",
      nodes: [{ id: "qa1", kind: "role" as const, role: "qa", dependsOn: [], tools: ["read"] }],
      policies: { maxConcurrency: 1, maxRepairRounds: 1, workspaceStrategy: "inherit_only" as const, pauseOnWaitingInput: "whole_flow" as const, enableSessionReuse: false },
    };
    const badVal = validateFlowGraph({ spec: badSpec, roles, isGitRepo: false });
    expect(badVal.ok).toBe(false);
    expect(badVal.issues.some((i) => i.code === "scope_violation" && i.message.includes("bash"))).toBe(true);

    // 3) resolveInheritedCheckoutCwd keeps inherit child inside parent's worktree
    const worker = roles.get("worker")!;
    const spec = compileLinearChain([worker], "parent");
    const val = validateFlowGraph({ spec, roles, isGitRepo: true });
    const state = createInitialFlowState({ flowId: "flw-wt", mandateId: "m1", cwd, spec, validation: val, nowIso: new Date().toISOString() });
    state.nodes.worker!.worktreePath = "/tmp/wt-parent";
    const childSpec = { id: "wp-1-reviewer", kind: "role" as const, role: "reviewer", dependsOn: [], spawnedByNodeId: "worker", workspace: "inherit" as const };
    expect(resolveInheritedCheckoutCwd(state, childSpec, "/tmp/main-repo")).toBe("/tmp/wt-parent");

    // 4) planSwarmBatch with join="judge" using unmodified base reviewer role passes applyLivePatchOnState
    const reviewer = roles.get("reviewer")!;
    const plan = planBatch(
      state,
      {
        requesterNodeId: "worker",
        join: "judge",
        judgeRole: reviewer,
        tasks: [
          { role: worker, brief: "Approach A" },
          { role: worker, brief: "Approach B" },
        ],
        upstreamHandoff: {
          id: "ho-0", mandateId: "m1", mandateRev: 1, parentHandoffId: null, fromRole: "worker", toTarget: "worker",
          verdict: "ready", summary: "start", artifacts: [], verifiedFacts: [], openRisks: [],
          feedbackForUpstream: null, observedUsage: null, createdAt: new Date().toISOString(),
        },
      },
      worker,
      1,
      true,
    );
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      const judgeNode = plan.addNodes.find((n) => n.role === "reviewer");
      expect(judgeNode?.delegatedPermissions?.transcriptScope).toBe("none");
      state.status = "running";
      state.nodes.worker!.status = "running";
      const patched = applyLivePatchOnState({
        state, flowId: "flw-wt", cwd, patch: { addNodes: plan.addNodes },
        baseRoles: roles, patchRoles: plan.patchRoles, authorizedRoles: roles,
        isGitRepo: true, isRoleReadOnly: (id) => id === "reviewer",
        nowIso: new Date().toISOString(), parkedNodeIds: new Set(["worker"]),
      });
      expect(patched.result.patched, patched.result.error).toBe(true);
    }

    // 5) Temporary grants are consumed on NODE_BLOCKED and FLOW_CANCEL
    const gState = createInitialFlowState({ flowId: "flw-g", mandateId: "m1", cwd, spec, validation: val, nowIso: new Date().toISOString() });
    gState.status = "running";
    gState.nodes.worker!.status = "running";
    gState.nodes.worker!.activeStageId = "st-1";
    gState.temporaryGrants = [{ nodeId: "worker", roleId: "worker", category: "protected_path", toolName: "edit", paths: ["AGENTS.md"], grantedAt: "2026-01-01T00:00:00Z" }];
    const blocked = transitionFlow(gState, { type: "NODE_BLOCKED", nodeId: "worker", stageId: "st-1", reason: "stopped" }, "2026-01-01T00:01:00Z");
    expect(blocked.state.temporaryGrants?.[0]?.consumedAt).toBe("2026-01-01T00:01:00Z");
  });
});
