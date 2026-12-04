import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { computeSnapshotFingerprint, snapshotWorkspace } from "../../src/core/fs.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { loadEnhanceSettingsWithSources } from "../../src/core/settings.ts";
import type { ObservedToolCall } from "../../src/core/types.ts";
import { evaluateBlindCritiqueTrigger, resolveSoloHarnessSpec } from "../../src/flow/blind-critique.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleSessionRunner } from "../../src/flow/orchestrator.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `omp-enhance-p49-${prefix}-`));
  tmpDirs.push(dir);
  return dir;
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("Phase 49: Solo Boundary Harness, Risk-Gated Blind Critique & Outer-Army Deduplication", () => {
  test("T1: resolves SoloHarnessSpec cleanly (autonomous default vs algo explicit_phases) and parses soloBlindCritiqueMode setting", () => {
    const cwd = makeTempDir("spec");
    const globalDir = makeTempDir("spec-global");
    const lockPath = path.join(cwd, "omp-plugins.lock.json");
    writeText(lockPath, JSON.stringify({
      settings: { "omp-enhance": { soloBlindCritiqueMode: "always", inheritSafeExtensions: true } },
    }));

    const loaded = loadEnhanceSettingsWithSources({ cwd, pluginLockPath: lockPath });
    expect(loaded.settings.soloBlindCritiqueMode).toBe("always");
    expect(loaded.settings.inheritSafeExtensions).toBe(true);

    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
    const workerSpec = resolveSoloHarnessSpec(roles.get("worker")!, loaded.settings);
    expect(workerSpec.executionMode).toBe("autonomous");
    expect(workerSpec.inheritance.extensions).toBe("safe_inherit");
    expect(workerSpec.localSwarm.allowSameRoleFork).toBe(true);
    expect(workerSpec.blindCritique.mode).toBe("always");

    const delegatedSpec = resolveSoloHarnessSpec(roles.get("worker")!, loaded.settings, { delegatedToOuterArmy: true });
    expect(delegatedSpec.blindCritique.mode).toBe("delegated_to_outer_army");
    expect(delegatedSpec.blindCritique.maxRounds).toBe(0);

    const algoRole = roles.get("algo");
    if (algoRole) {
      const algoSpec = resolveSoloHarnessSpec(algoRole, loaded.settings);
      expect(algoSpec.executionMode).toBe("explicit_phases");
    }
  });

  test("T2: model-agnostic auto_by_risk fast-passes low-risk 1-file edit (@slow zero ceremony) and catches multi-file/buggy Flash delivery via blind critic -> warm repair -> brainModel escalation", async () => {
    const cwd = makeTempDir("critique-auto");
    const globalDir = makeTempDir("critique-global");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
    const workerRole = roles.get("worker")!;

    try {
      // 2a. Low-risk 1-file clean edit (< 40 lines, 0 retries, 0 unchecked) => 0 blind critique turns!
      const mLow = store.upsertMandate({ goal: "Fix typo in src/small.ts", flowId: "flw-low" });
      const specLow = compileLinearChain([workerRole], mLow.goal, { soloBlindCritiqueMode: "auto" });
      const valLow = validateFlowGraph({ spec: specLow, roles, isGitRepo: false });
      const turnsLow: string[] = [];
      const lowRunner: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          turnsLow.push(stepCtx.role.id);
          writeText(path.join(stepCtx.cwd, "src/small.ts"), "export const ok = true;\n");
          const call: ObservedToolCall = {
            toolCallId: "c-low", toolName: "write", isError: false,
            touchedPaths: ["src/small.ts"], timestamp: new Date().toISOString(),
          };
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: stepCtx.toTarget, verdict: "ready", summary: "Fixed typo",
            artifactPaths: ["src/small.ts"], observedCalls: [call],
          });
          return { envelope: env, observedCalls: [call], assistantText: "done", usage: null, sessionWarm: true };
        },
      };
      const resLow = await executeFlowGraph({
        cwd, store, flowId: "flw-low", mandate: mLow, spec: specLow, validation: valLow, roles, runner: lowRunner,
      });
      expect(resLow.status).toBe("completed");
      expect(turnsLow).toEqual(["worker"]); // Zero blind critique overhead on low-risk small edit!

      // 2b. High-risk multi-file edit (2 files): Flash misses edge case -> Blind Critic catches it with clean context (NO upstreamHandoff!)
      //     -> returns to worker warm session -> critic rejects 2nd time -> auto-escalates worker to @slow brainModel -> passes!
      const mHigh = store.upsertMandate({ goal: "Implement auth + session middleware", flowId: "flw-high" });
      const specHigh = compileLinearChain([workerRole], mHigh.goal, {
        soloBlindCritiqueMode: "auto",
        maxRepairRounds: 3,
        escalationBrainModel: "@slow",
        escalateAfterFailures: 2,
      });
      const valHigh = validateFlowGraph({ spec: specHigh, roles, isGitRepo: false });
      const seenTurns: Array<{ roleId: string; reuseSession: boolean; modelOverride?: string; hasUpstream: boolean; repairFeedback?: string }> = [];
      let criticCount = 0;

      const highRunner: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          seenTurns.push({
            roleId: stepCtx.role.id,
            reuseSession: Boolean(stepCtx.reuseSession),
            modelOverride: stepCtx.modelOverride,
            hasUpstream: Boolean(stepCtx.upstreamHandoff),
            repairFeedback: stepCtx.repairFeedback,
          });
          if (stepCtx.role.id === "worker") {
            writeText(path.join(stepCtx.cwd, "src/auth.ts"), "export const auth = () => true;\n");
            writeText(path.join(stepCtx.cwd, "src/session.ts"), "export const sess = () => true;\n");
            const call: ObservedToolCall = {
              toolCallId: `w-${seenTurns.length}`, toolName: "write", isError: false,
              touchedPaths: ["src/auth.ts", "src/session.ts"], timestamp: new Date().toISOString(),
            };
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              toTarget: stepCtx.toTarget, verdict: "ready", summary: "Implemented auth & session",
              artifactPaths: ["src/auth.ts", "src/session.ts"], observedCalls: [call],
            });
            return { envelope: env, observedCalls: [call], assistantText: "ok", usage: null, sessionWarm: true };
          }
          // Blind critic: receives clean context (upstreamHandoff === null) and real diff brief in taskPrompt!
          criticCount += 1;
          expect(stepCtx.upstreamHandoff).toBeNull();
          expect(stepCtx.taskPrompt).toContain("Independent Blind Critique");
          expect(stepCtx.taskPrompt).toContain("src/auth.ts");
          const call: ObservedToolCall = {
            toolCallId: `v-${criticCount}`, toolName: "read", isError: false,
            touchedPaths: ["src/auth.ts"], timestamp: new Date().toISOString(),
          };
          const isPass = criticCount >= 3;
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: stepCtx.toTarget,
            verdict: isPass ? "ready" : "rejected",
            summary: isPass ? "Verified clean" : `Defect #${criticCount} found in auth.ts`,
            feedbackForUpstream: isPass ? null : `Fix concrete defect #${criticCount} in src/auth.ts`,
            observedCalls: [call],
            observedUsage: { inputTokens: 100, outputTokens: 20, costUsd: 0.002 },
          });
          return { envelope: env, observedCalls: [call], assistantText: "critique", usage: env.observedUsage };
        },
      };

      const resHigh = await executeFlowGraph({
        cwd, store, flowId: "flw-high", mandate: mHigh, spec: specHigh, validation: valHigh, roles, runner: highRunner,
      });
      expect(resHigh.status).toBe("completed");
      expect(criticCount).toBe(3);
      // Worker rounds: 1 (initial) -> 2 (warm repair!) -> 3 (warm repair + escalated to @slow!)
      const workerTurns = seenTurns.filter((t) => t.roleId === "worker");
      expect(workerTurns).toHaveLength(3);
      expect(workerTurns[1]!.reuseSession).toBe(true);
      expect(workerTurns[1]!.repairFeedback).toContain("Fix concrete defect #1");
      expect(workerTurns[2]!.reuseSession).toBe(true);
      expect(workerTurns[2]!.modelOverride).toBe("@slow");
      expect(resHigh.finalState.totalUsage?.costUsd).toBeGreaterThan(0);
    } finally {
      store.close();
    }
  });

  test("T3: outer Army with downstream verifier/reviewer automatically deduplicates solo blind critique (0 duplicate reviews)", async () => {
    const cwd = makeTempDir("army-dedup");
    const globalDir = makeTempDir("army-global");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });

    try {
      const m = store.upsertMandate({ goal: "Army pipeline worker -> verifier", flowId: "flw-army" });
      const spec = compileLinearChain([roles.get("worker")!, roles.get("verifier")!], m.goal, {
        soloBlindCritiqueMode: "always", // Even with "always", outer verifier MUST prevent duplicate solo critique!
      });
      const val = validateFlowGraph({ spec, roles, isGitRepo: false });
      const executedNodes: string[] = [];

      const runner: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          executedNodes.push(`${stepCtx.nodeId}:${stepCtx.role.id}`);
          if (stepCtx.role.id === "worker") {
            writeText(path.join(stepCtx.cwd, "src/a.ts"), "export const a = 1;\n");
            writeText(path.join(stepCtx.cwd, "src/b.ts"), "export const b = 2;\n");
            const call: ObservedToolCall = {
              toolCallId: "aw-1", toolName: "write", isError: false,
              touchedPaths: ["src/a.ts", "src/b.ts"], timestamp: new Date().toISOString(),
            };
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              toTarget: stepCtx.toTarget, verdict: "ready", summary: "wrote 2 files",
              artifactPaths: ["src/a.ts", "src/b.ts"], observedCalls: [call],
            });
            return { envelope: env, observedCalls: [call], assistantText: "ok", usage: null };
          }
          const call: ObservedToolCall = {
            toolCallId: "av-1", toolName: "bash", command: "bun test", exitCode: 0, isError: false,
            outputSnippet: "2 pass", touchedPaths: [],
            testedTreeFingerprint: computeSnapshotFingerprint(snapshotWorkspace(stepCtx.cwd)),
            timestamp: new Date().toISOString(),
          };
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: stepCtx.toTarget, verdict: "ready", summary: "verified ok",
            observedCalls: [call],
          });
          return { envelope: env, observedCalls: [call], assistantText: "ok", usage: null };
        },
      };

      const res = await executeFlowGraph({
        cwd, store, flowId: "flw-army", mandate: m, spec, validation: val, roles, runner,
      });
      expect(res.status).toBe("completed");
      // Strictly 1 worker + 1 outer verifier — ZERO built-in solo blind critic!
      expect(executedNodes).toEqual(["worker:worker", "verifier:verifier"]);

      // Direct unit check on evaluateBlindCritiqueTrigger confirms delegatedToOuterArmy=true
      const trigger = evaluateBlindCritiqueTrigger({
        mode: "always", cwd, state: res.finalState, nodeSpec: spec.nodes[0]!,
        authorRole: roles.get("worker")!, envelope: res.steps[0]!.envelope,
        attempt: 1, repairRound: 0, roleOf: (id) => roles.get(id),
      });
      expect(trigger.shouldCritique).toBe(false);
      expect(trigger.delegatedToOuterArmy).toBe(true);
    } finally {
      store.close();
    }
  });
});
