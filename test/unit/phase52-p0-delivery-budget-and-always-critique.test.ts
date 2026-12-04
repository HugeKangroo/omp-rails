import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { computeSnapshotFingerprint, snapshotWorkspace } from "../../src/core/fs.ts";
import { DEFAULT_FLOW_POLICIES, type FlowGraphSpec } from "../../src/core/graph-types.ts";
import { TurnTracker } from "../../src/core/policy.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { ObservedToolCall, RoleSpec } from "../../src/core/types.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleSessionRunner } from "../../src/flow/orchestrator.ts";
import { createGitWorktreeManager } from "../../src/flow/worktree.ts";
import { CHILD_SESSION_REENTRY_ENV, withChildSessionReentryGuard } from "../../src/omp/agent-inheritance.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `omp-enhance-p52-${prefix}-`));
  tmpDirs.push(dir);
  return dir;
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function git(cwd: string, args: string[]): void {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("Phase 52: P0 Delivery Timing, Blind-Critique Ledger, Always Fail-Closed, Join=Any & Reentry Guard", () => {
  test("T1: held-resume lands sandbox without re-running author & held-during blocks landing until adjudicated", async () => {
    const cwd = makeTempDir("held-delivery");
    const globalDir = makeTempDir("held-global");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
    const workerRole = roles.get("worker")!;

    try {
      // 1a. held-resume: pending input arrives during author turn -> flow pauses before landing;
      //     adjudicated as query (same mandate rev) -> resumes straight into blind critique + landing (author NOT re-run)!
      git(cwd, ["init"]);
      git(cwd, ["config", "user.email", "test@example.com"]);
      git(cwd, ["config", "user.name", "Test"]);
      writeText(path.join(cwd, "README.md"), "init\n");
      git(cwd, ["add", "."]);
      git(cwd, ["commit", "-m", "init"]);

      const m1 = store.upsertMandate({ goal: "Deliver a.ts safely", flowId: "flw-held-resume" });
      store.saveFlowCheckpoint({
        flowId: "flw-held-resume", mandateId: m1.id, goal: m1.goal, cwd, roleChain: ["worker"],
        status: "running", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 2,
        snapshotJson: JSON.stringify({ flowId: "flw-held-resume", status: "running", goal: m1.goal, roleChain: ["worker"], entries: [] }),
        updatedAt: new Date().toISOString(),
      });
      const spec1 = compileLinearChain([workerRole], m1.goal, { soloBlindCritiqueMode: "always" });
      const val1 = validateFlowGraph({ spec: spec1, roles, isGitRepo: true });

      const turns1: string[] = [];
      let pendingQueued = false;
      const runner1: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          turns1.push(stepCtx.role.id);
          if (stepCtx.role.id === "worker") {
            writeText(path.join(stepCtx.cwd, "src/a.ts"), "export const v = 1;\n");
            if (!pendingQueued) {
              pendingQueued = true;
              stepCtx.store.recordPendingFlowInput({ inputId: "inp-1", flowId: "flw-held-resume", sessionId: "sess-1", text: "status?" });
            }
            const call: ObservedToolCall = { toolCallId: "c1", toolName: "write", isError: false, touchedPaths: ["src/a.ts"], timestamp: new Date().toISOString() };
            const uAuthor = { inputTokens: 100, outputTokens: 20, totalTokens: 120, costUsd: 5 };
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              toTarget: stepCtx.toTarget, verdict: "ready", summary: "Wrote src/a.ts",
              artifactPaths: ["src/a.ts"], observedCalls: [call],
            });
            return { envelope: env, observedCalls: [call], assistantText: "ok", usage: uAuthor, sessionWarm: true };
          }
          // Blind critic approves
          const call: ObservedToolCall = { toolCallId: "c2", toolName: "read", isError: false, touchedPaths: ["src/a.ts"], timestamp: new Date().toISOString() };
          const uCritic = { inputTokens: 50, outputTokens: 10, totalTokens: 60, costUsd: 1 };
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: stepCtx.toTarget, verdict: "ready", summary: "Critique passed",
            artifactPaths: [], observedCalls: [call],
          });
          return { envelope: env, observedCalls: [call], assistantText: "ok", usage: uCritic };
        },
      };

      const wtManager = createGitWorktreeManager();
      const hold1 = await executeFlowGraph({
        cwd, store, flowId: "flw-held-resume", mandate: m1, spec: spec1, validation: val1, roles, runner: runner1, worktreeManager: wtManager,
      });
      expect(hold1.status).toBe("interrupted");
      expect(hold1.finalState?.pendingInputHeld).toBe(true);
      expect(existsSync(path.join(cwd, "src/a.ts"))).toBe(false);
      expect(turns1).toEqual(["worker"]);

      // Adjudicate pending input as query (no rev bump) -> resume
      store.resolvePendingFlowInput("flw-held-resume", { classification: "query", status: "resolved" });
      const res1 = await executeFlowGraph({
        cwd, store, flowId: "flw-held-resume", mandate: store.getMandate(m1.id)!, spec: spec1, validation: val1, roles, runner: runner1, worktreeManager: wtManager, initialState: hold1.finalState,
      });
      expect(res1.status).toBe("completed");
      expect(turns1).toEqual(["worker", "reviewer"]); // Author did NOT re-run; critic ran once!
      expect(existsSync(path.join(cwd, "src/a.ts"))).toBe(true);
      expect(readFileSync(path.join(cwd, "src/a.ts"), "utf8")).toContain("v = 1");
      expect(res1.finalState?.totalUsage?.costUsd).toBe(6);

      // 1b. held-during: pending input arrives DURING blind critique -> blocks landing & keeps sandbox intact!
      const m2 = store.upsertMandate({ goal: "Deliver b.ts", flowId: "flw-held-during" });
      store.saveFlowCheckpoint({
        flowId: "flw-held-during", mandateId: m2.id, goal: m2.goal, cwd, roleChain: ["worker"],
        status: "running", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 2,
        snapshotJson: JSON.stringify({ flowId: "flw-held-during", status: "running", goal: m2.goal, roleChain: ["worker"], entries: [] }),
        updatedAt: new Date().toISOString(),
      });
      const spec2 = compileLinearChain([workerRole], m2.goal, { soloBlindCritiqueMode: "always" });
      const val2 = validateFlowGraph({ spec: spec2, roles, isGitRepo: true });

      let workerRun = 0;
      let queuedDuringCritique = false;
      const runner2: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          if (stepCtx.role.id === "worker") {
            workerRun += 1;
            writeText(path.join(stepCtx.cwd, "src/b.ts"), `export const rev = ${stepCtx.mandate.rev};\n`);
            const call: ObservedToolCall = { toolCallId: `cw-${workerRun}`, toolName: "write", isError: false, touchedPaths: ["src/b.ts"], timestamp: new Date().toISOString() };
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              toTarget: stepCtx.toTarget, verdict: "ready", summary: `Wrote b.ts rev ${stepCtx.mandate.rev}`,
              artifactPaths: ["src/b.ts"], observedCalls: [call],
            });
            return { envelope: env, observedCalls: [call], assistantText: "ok", usage: null, sessionWarm: true };
          }
          if (!queuedDuringCritique) {
            queuedDuringCritique = true;
            stepCtx.store.recordPendingFlowInput({ inputId: "inp-2", flowId: "flw-held-during", sessionId: "sess-1", text: "Change to rev 2!" });
          }
          const call: ObservedToolCall = { toolCallId: `cr-${workerRun}`, toolName: "read", isError: false, touchedPaths: ["src/b.ts"], timestamp: new Date().toISOString() };
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: stepCtx.toTarget, verdict: "ready", summary: "Critique passed",
            artifactPaths: [], observedCalls: [call],
          });
          return { envelope: env, observedCalls: [call], assistantText: "ok", usage: null };
        },
      };

      const hold2 = await executeFlowGraph({
        cwd, store, flowId: "flw-held-during", mandate: m2, spec: spec2, validation: val2, roles, runner: runner2, worktreeManager: wtManager,
      });
      expect(hold2.status).toBe("interrupted");
      expect(hold2.finalState?.pendingInputHeld).toBe(true);
      expect(existsSync(path.join(cwd, "src/b.ts"))).toBe(false); // MUST NOT land!

      // Revise mandate to rev 2 & resolve pending input -> worker re-runs for rev 2 and lands rev 2!
      const m2Rev2 = store.reviseMandate({ mandateId: m2.id, flowId: "flw-held-during", goal: "Deliver b.ts rev 2" }).mandate;
      store.resolvePendingFlowInput("flw-held-during", { classification: "revision", status: "resolved" });
      const res2 = await executeFlowGraph({
        cwd, store, flowId: "flw-held-during", mandate: m2Rev2, spec: spec2, validation: val2, roles, runner: runner2, worktreeManager: wtManager, initialState: hold2.finalState,
      });
      expect(res2.status).toBe("completed");
      expect(workerRun).toBe(2);
      expect(readFileSync(path.join(cwd, "src/b.ts"), "utf8")).toContain("rev = 2");
    } finally {
      store.close();
    }
  }, 20_000);

  test("T2: enforces blind-critique rework budget/ledger, always fail-closed Chinese blockers, auto openRisk note & worker->planner non-dedup", async () => {
    const cwd = makeTempDir("critique-rules");
    const globalDir = makeTempDir("critique-global");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
    const workerRole = roles.get("worker")!;
    const plannerRole = roles.get("planner")!;

    try {
      // 2a. Budget ceiling catches author (10) + critic (1) = 11 > 10.5 before Round 2!
      const mBud = store.upsertMandate({ goal: "Budget check", flowId: "flw-budget" });
      const specBud = compileLinearChain([workerRole], mBud.goal, { soloBlindCritiqueMode: "always" });
      specBud.policies = { ...specBud.policies, maxCostUsd: 10.5 };
      const valBud = validateFlowGraph({ spec: specBud, roles, isGitRepo: false });
      let authorCalls = 0;
      const budgetRunner: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          if (stepCtx.role.id === "worker") {
            authorCalls += 1;
            writeText(path.join(stepCtx.cwd, "src/bud.ts"), `export const n = ${authorCalls};\n`);
            const call: ObservedToolCall = { toolCallId: `bw-${authorCalls}`, toolName: "write", isError: false, touchedPaths: ["src/bud.ts"], timestamp: new Date().toISOString() };
            const uW = { inputTokens: 100, outputTokens: 10, totalTokens: 110, costUsd: 10 };
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              toTarget: stepCtx.toTarget, verdict: "ready", summary: "Done",
              artifactPaths: ["src/bud.ts"], observedCalls: [call],
            });
            return { envelope: env, observedCalls: [call], assistantText: "ok", usage: uW };
          }
          const call: ObservedToolCall = { toolCallId: `br-${authorCalls}`, toolName: "read", isError: false, touchedPaths: ["src/bud.ts"], timestamp: new Date().toISOString() };
          const uR = { inputTokens: 20, outputTokens: 5, totalTokens: 25, costUsd: 1 };
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: stepCtx.toTarget, verdict: "rejected", summary: "Fix edge case",
            feedbackForUpstream: "Handle zero input", artifactPaths: [], observedCalls: [call],
          });
          return { envelope: env, observedCalls: [call], assistantText: "reject", usage: uR };
        },
      };
      const budRes = await executeFlowGraph({
        cwd, store, flowId: "flw-budget", mandate: mBud, spec: specBud, validation: valBud, roles, runner: budgetRunner,
      });
      expect(budRes.status).toBe("waiting_input");
      expect(authorCalls).toBe(1);
      expect(budRes.finalState?.totalUsage?.costUsd).toBe(11);

      // 2b. always mode fail-closed across all 4 degradation modes with clear structured Chinese explanations
      const rolesOnlyWorker = new Map<string, RoleSpec>([["worker", workerRole]]);
      for (const modeCase of ["missing", "throws", "blocked", "needs_input"] as const) {
        const fid = `flw-always-${modeCase}`;
        const m = store.upsertMandate({ goal: `Always ${modeCase}`, flowId: fid });
        const spec = compileLinearChain([workerRole], m.goal, { soloBlindCritiqueMode: "always" });
        const activeRoles = modeCase === "missing" ? rolesOnlyWorker : roles;
        const val = validateFlowGraph({ spec, roles: activeRoles, isGitRepo: false });
        const runner: RoleSessionRunner = {
          async runRoleTurn(stepCtx) {
            if (stepCtx.role.id === "worker") {
              writeText(path.join(stepCtx.cwd, `src/${modeCase}.ts`), "export const x = 1;\n");
              const call: ObservedToolCall = { toolCallId: `aw-${modeCase}`, toolName: "write", isError: false, touchedPaths: [`src/${modeCase}.ts`], timestamp: new Date().toISOString() };
              const env = createAndVerifyHandoff({
                store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
                toTarget: stepCtx.toTarget, verdict: "ready", summary: "Wrote file",
                artifactPaths: [`src/${modeCase}.ts`], observedCalls: [call],
              });
              return { envelope: env, observedCalls: [call], assistantText: "ok", usage: null };
            }
            if (modeCase === "throws") throw new Error("network timeout 504");
            const call: ObservedToolCall = { toolCallId: `ar-${modeCase}`, toolName: "read", isError: false, touchedPaths: [`src/${modeCase}.ts`], timestamp: new Date().toISOString() };
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              toTarget: stepCtx.toTarget, verdict: modeCase === "blocked" ? "blocked" : "needs_input",
              summary: modeCase === "blocked" ? "Missing API contract" : "Need signoff",
              questionsForUser: modeCase === "needs_input" ? ["Allow breaking schema change?"] : undefined,
              artifactPaths: [], observedCalls: [call],
            });
            return { envelope: env, observedCalls: [call], assistantText: "stop", usage: null };
          },
        };
        const out = await executeFlowGraph({
          cwd, store, flowId: fid, mandate: m, spec, validation: val, roles: activeRoles, runner,
        });
        if (modeCase === "needs_input") {
          expect(out.status).toBe("waiting_input");
          const q = out.finalState?.nodes.worker?.questionsForUser?.join("\n") ?? "";
          expect(q).toContain("Allow breaking schema change?");
          expect(q).toContain("独立盲审");
        } else {
          expect(out.status).toBe("blocked");
          expect(out.reason).toContain("独立盲审");
          expect(out.reason).toContain("尚未自动写回主目录");
          expect(out.reason).toContain("请你处理");
          if (modeCase === "throws") expect(out.reason).toContain("network timeout 504");
        }
      }

      // 2c. auto mode degradation records explicit blind_critique_skipped openRisk & persists to SQLite
      const mAuto = store.upsertMandate({ goal: "Auto degrade risk", flowId: "flw-auto-deg" });
      const specAuto = compileLinearChain([workerRole], mAuto.goal, { soloBlindCritiqueMode: "auto" });
      const valAuto = validateFlowGraph({ spec: specAuto, roles: rolesOnlyWorker, isGitRepo: false });
      const autoRunner: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          writeText(path.join(stepCtx.cwd, "src/f1.ts"), "export const a = 1;\n");
          writeText(path.join(stepCtx.cwd, "src/f2.ts"), "export const b = 2;\n");
          const calls: ObservedToolCall[] = [
            { toolCallId: "d1", toolName: "write", isError: false, touchedPaths: ["src/f1.ts"], timestamp: new Date().toISOString() },
            { toolCallId: "d2", toolName: "write", isError: false, touchedPaths: ["src/f2.ts"], timestamp: new Date().toISOString() },
          ];
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: stepCtx.toTarget, verdict: "ready", summary: "Two files",
            artifactPaths: ["src/f1.ts", "src/f2.ts"], observedCalls: calls,
          });
          return { envelope: env, observedCalls: calls, assistantText: "ok", usage: null };
        },
      };
      const autoRes = await executeFlowGraph({
        cwd, store, flowId: "flw-auto-deg", mandate: mAuto, spec: specAuto, validation: valAuto, roles: rolesOnlyWorker, runner: autoRunner,
      });
      expect(autoRes.status).toBe("completed");
      const persistedEnv = store.getHandoff(autoRes.finalState!.nodes.worker!.lastHandoff!.id);
      expect(persistedEnv?.openRisks.some((r) => r.includes("blind_critique_skipped"))).toBe(true);

      // 2d. worker -> planner does NOT deduplicate solo blind critique (planner is not an independent verifier!)
      const mPlan = store.upsertMandate({ goal: "Worker then planner", flowId: "flw-w-p" });
      const specPlan = compileLinearChain([workerRole, plannerRole], mPlan.goal, { soloBlindCritiqueMode: "always" });
      const valPlan = validateFlowGraph({ spec: specPlan, roles, isGitRepo: false });
      const seenRoles: string[] = [];
      const wpRunner: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          seenRoles.push(stepCtx.role.id);
          if (stepCtx.role.id === "worker") {
            writeText(path.join(stepCtx.cwd, "src/wp.ts"), "export const wp = true;\n");
            const call: ObservedToolCall = { toolCallId: "wp1", toolName: "write", isError: false, touchedPaths: ["src/wp.ts"], timestamp: new Date().toISOString() };
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              toTarget: stepCtx.toTarget, verdict: "ready", summary: "Wrote wp.ts",
              artifactPaths: ["src/wp.ts"], observedCalls: [call],
            });
            return { envelope: env, observedCalls: [call], assistantText: "ok", usage: null };
          }
          const call: ObservedToolCall = { toolCallId: `wp-${seenRoles.length}`, toolName: "read", isError: false, touchedPaths: ["src/wp.ts"], timestamp: new Date().toISOString() };
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: stepCtx.toTarget, verdict: "ready", summary: "Reviewed",
            artifactPaths: [], observedCalls: [call],
          });
          return { envelope: env, observedCalls: [call], assistantText: "ok", usage: null };
        },
      };
      const wpRes = await executeFlowGraph({
        cwd, store, flowId: "flw-w-p", mandate: mPlan, spec: specPlan, validation: valPlan, roles, runner: wpRunner,
      });
      expect(wpRes.status).toBe("completed");
      expect(seenRoles).toEqual(["worker", "reviewer", "planner"]);
    } finally {
      store.close();
    }
  });

  test("T3: join='any' completes despite earlier blocked child, reentry guard handles interleaved A/B/A/B exit, and Git dirty->clean snapshot matches full scan", async () => {
    const cwd = makeTempDir("join-any");
    const globalDir = makeTempDir("join-global");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });

    try {
      // 3a. Local Swarm join="any": child 1 blocked BEFORE child 2 succeeds -> flow completes cleanly!
      const plannerRole = roles.get("planner")!;
      const m = store.upsertMandate({ goal: "Race two subagents", flowId: "flw-any" });
      const spec: FlowGraphSpec = {
        version: 1,
        preset: "custom",
        goal: m.goal,
        nodes: [
          {
            id: "lead",
            kind: "role",
            role: "planner",
            dependsOn: [],
            workspace: "inherit",
          },
        ],
        policies: { ...DEFAULT_FLOW_POLICIES, maxConcurrency: 2, soloBlindCritiqueMode: "off" },
      };
      const val = validateFlowGraph({ spec, roles, isGitRepo: false });
      let spawned = false;
      const runner: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          if (stepCtx.nodeId === "lead" && !spawned) {
            spawned = true;
            const call0: ObservedToolCall = { toolCallId: "lead0", toolName: "read", isError: false, touchedPaths: [], timestamp: new Date().toISOString() };
            const up = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              toTarget: "subagents", verdict: "ready", summary: "Spawning two parallel branches",
              artifactPaths: [], observedCalls: [call0],
            });
            const batch = await stepCtx.delegateSubagentBatch!({
              requesterNodeId: "lead",
              join: "any",
              upstreamHandoff: up,
              tasks: [
                { role: plannerRole, brief: "fast_fail" },
                { role: plannerRole, brief: "slow_ok" },
              ],
            });
            expect(batch.ok).toBe(true);
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              toTarget: stepCtx.toTarget, verdict: "ready", summary: "Synthesized winner",
              artifactPaths: [], observedCalls: [call0],
            });
            return { envelope: env, observedCalls: [call0], assistantText: "done", usage: null };
          }
          if (stepCtx.nodeBrief?.includes("fast_fail") || stepCtx.taskPrompt.includes("fast_fail")) {
            const call: ObservedToolCall = { toolCallId: "ff", toolName: "read", isError: false, touchedPaths: [], timestamp: new Date().toISOString() };
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              toTarget: stepCtx.toTarget, verdict: "blocked", summary: "Branch A blocked",
              artifactPaths: [], observedCalls: [call],
            });
            return { envelope: env, observedCalls: [call], assistantText: "blocked", usage: null };
          }
          await Bun.sleep(25);
          const call: ObservedToolCall = { toolCallId: "so", toolName: "read", isError: false, touchedPaths: [], timestamp: new Date().toISOString() };
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: stepCtx.toTarget, verdict: "ready", summary: "Branch B succeeded",
            artifactPaths: [], observedCalls: [call],
          });
          return { envelope: env, observedCalls: [call], assistantText: "ok", usage: null };
        },
      };

      const res = await executeFlowGraph({
        cwd, store, flowId: "flw-any", mandate: m, spec, validation: val, roles, runner,
      });
      expect(res.status).toBe("completed");
      const children = Object.values(res.finalState!.nodes).filter((n) => n.nodeId !== "lead");
      expect(children.some((n) => n.status === "blocked")).toBe(true);
      expect(children.some((n) => n.status === "succeeded")).toBe(true);
    } finally {
      store.close();
    }

    // 3b. Interleaved A-enter, B-enter, A-exit, B-exit restores outer env cleanly (no leak of "1")
    const prevEnv = process.env[CHILD_SESSION_REENTRY_ENV];
    delete process.env[CHILD_SESSION_REENTRY_ENV];
    const releasers: Array<() => void> = [];
    try {
      const pA = withChildSessionReentryGuard(() => new Promise<string | undefined>((r) => {
        releasers[0] = () => r(process.env[CHILD_SESSION_REENTRY_ENV]);
      }));
      const pB = withChildSessionReentryGuard(() => new Promise<string | undefined>((r) => {
        releasers[1] = () => r(process.env[CHILD_SESSION_REENTRY_ENV]);
      }));
      expect(process.env[CHILD_SESSION_REENTRY_ENV]).toBe("1");
      releasers[0]!();
      await pA;
      expect(process.env[CHILD_SESSION_REENTRY_ENV]).toBe("1"); // B is still inside!
      releasers[1]!();
      await pB;
      expect(process.env[CHILD_SESSION_REENTRY_ENV]).toBeUndefined(); // Cleanly restored!
    } finally {
      for (const fn of releasers) fn?.();
      if (prevEnv === undefined) delete process.env[CHILD_SESSION_REENTRY_ENV];
      else process.env[CHILD_SESSION_REENTRY_ENV] = prevEnv;
    }

    // 3c. Git dirty -> clean revert: TurnTracker incremental snapshot matches full workspace fingerprint
    const gitDir = makeTempDir("git-revert");
    git(gitDir, ["init"]);
    git(gitDir, ["config", "user.email", "test@example.com"]);
    git(gitDir, ["config", "user.name", "Test"]);
    writeText(path.join(gitDir, "src/app.ts"), "export const v = 1;\n");
    git(gitDir, ["add", "."]);
    git(gitDir, ["commit", "-m", "init"]);

    // Make dirty BEFORE TurnTracker starts, then revert to clean inside the turn!
    writeText(path.join(gitDir, "src/app.ts"), "export const v = 999;\n");
    const tracker = new TurnTracker();
    tracker.getBaselineSnapshot(gitDir);
    writeText(path.join(gitDir, "src/app.ts"), "export const v = 1;\n");
    tracker.recordToolExecutionStart("bash", { command: "bun test" }, "t-git");
    const obs = tracker.recordToolExecutionEnd(gitDir, { toolCallId: "t-git", toolName: "bash", args: { command: "bun test" }, isError: false, result: "ok" });
    const fullFp = computeSnapshotFingerprint(snapshotWorkspace(gitDir));
    expect(obs.testedTreeFingerprint).toBe(fullFp);
  });
});
