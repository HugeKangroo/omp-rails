import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { DEFAULT_FLOW_POLICIES, type FlowGraphSpec } from "../../src/core/graph-types.ts";
import { TurnTracker } from "../../src/core/policy.ts";
import { execReadOnlySandboxedBash, isMacOsSandboxExecAvailable } from "../../src/core/sandbox.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { HandoffEnvelope, RoleSpec } from "../../src/core/types.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { validateFlowGraph } from "../../src/flow/graph.ts";
import { discoverRoles } from "../../src/roles/loader.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "..", "..", "roles");

function makeRole(id: string, readOnly = false): RoleSpec {
  return {
    id,
    name: id.toUpperCase(),
    description: `${id} role`,
    stance: "Execute",
    method: ["Run"],
    permissions: {
      tools: readOnly ? ["read", "grep", "bash"] : ["read", "write", "edit", "bash"],
      ...(readOnly ? { writable: [], protected: ["**"] } : {}),
    },
    exit: { requireToolEvidence: false, criteria: [] },
    source: "builtin",
    filePath: `/tmp/${id}.yaml`,
    contentSha256: "abc",
  };
}

describe("Phase 2b: Read-Only OS Sandbox, Fast Incremental Snapshots & Flow Budget/Wall-Clock Guardrails", () => {
  test("1. Read-only verifier bash runs inside OS write-deny sandbox (blocks workspace/.git writes immediately while permitting $TMPDIR scratch)", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "omp-ro-sbx-"));
    const tempScratch = mkdtempSync(path.join(tmpdir(), "omp-stage-tmp-"));
    try {
      writeFileSync(path.join(cwd, "data.csv"), "a,10\nb,20\n", "utf8");

      // Direct kernel-level probe
      const okReadAndScratch = await execReadOnlySandboxedBash({
        command: 'wc -l data.csv && echo "scratch-ok" > "$TMPDIR/probe.txt" && cat "$TMPDIR/probe.txt"',
        cwd,
        stageTempDir: tempScratch,
      });
      expect(okReadAndScratch.exitCode).toBe(0);
      expect(okReadAndScratch.output).toContain("scratch-ok");

      if (isMacOsSandboxExecAvailable()) {
        expect(okReadAndScratch.sandboxed).toBe(true);
        const blockedWrite = await execReadOnlySandboxedBash({
          command: 'echo "hacked" > data.csv',
          cwd,
          stageTempDir: tempScratch,
        });
        expect(blockedWrite.exitCode).not.toBe(0);
        expect(readFileSync(path.join(cwd, "data.csv"), "utf8")).toBe("a,10\nb,20\n");

        const blockedNewFile = await execReadOnlySandboxedBash({
          command: "touch evil.txt",
          cwd,
          stageTempDir: tempScratch,
        });
        expect(blockedNewFile.exitCode).not.toBe(0);
        expect(existsSync(path.join(cwd, "evil.txt"))).toBe(false);
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(tempScratch, { recursive: true, force: true });
    }
  });

  test("2. Verifier child session mounts sandboxed bash tool and aggregates supervisor token/cost usage into stage handoff", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "omp-ver-sup-"));
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      writeFileSync(path.join(cwd, "nums.txt"), "40\n25\n", "utf8");
      const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "no-global"), builtinRolesDir: BUILTIN_ROLES_DIR, isProjectTrusted: true });
      const verifier = roles.get("verifier")!;
      const supervisor = roles.get("supervisor")!;
      const mandate = store.upsertMandate({ goal: "Verify sum of nums.txt is 65" });

      const fakePi: any = {
        getAllTools: () => ["read", "grep", "bash"],
        pi: {
          settings: {},
          SessionManager: { inMemory: () => ({}) },
          createAgentSession: async (cfg: any) => {
            const bashTool = cfg.customTools.find((t: any) => t.name === "bash");
            const handoffTool = cfg.customTools.find((t: any) => t.name === "enhance_handoff");
            expect(bashTool).toBeDefined();
            return {
              session: {
                messages: [
                  { role: "assistant", usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.01 } },
                ],
                getLastAssistantText: () => "Verified sum=65",
                prompt: async () => {
                  await Bun.sleep(30); // Let supervisor fire once
                  // Write scratch inside $TMPDIR (allowed) and verify sum=65 cleanly
                  const validCheck = await bashTool.execute("tc-check", {
                    command: 'python3 -c \'import os, pathlib; p = pathlib.Path(os.environ["TMPDIR"]) / "tmp.txt"; p.write_text("ok"); nums = [int(x) for x in open("nums.txt")]; assert sum(nums) == 65; print(sum(nums))\'',
                  });
                  expect(validCheck.isError).toBeUndefined();
                  const hoRes = await handoffTool.execute("tc-ho", {
                    verdict: "ready",
                    summary: "Independently verified sum is 65",
                    artifactPaths: ["nums.txt"],
                  });
                  expect(hoRes.isError).toBeUndefined();
                  // Also verify that attempting a rogue write through the mounted bash tool is blocked by OS sandbox!
                  if (isMacOsSandboxExecAvailable()) {
                    const rogue = await bashTool.execute("tc-rogue", { command: "touch rogue.txt" });
                    expect(rogue.isError).toBe(true);
                    expect(existsSync(path.join(cwd, "rogue.txt"))).toBe(false);
                  }
                },
                abort: async () => {},
                dispose: async () => {},
              },
            };
          },
        },
      };

      const runner = createOmpRoleSessionRunner(fakePi, { cwd }, undefined, roles, 0, true);
      const outcome = await runner.runRoleTurn({
        cwd,
        store,
        role: verifier,
        mandate,
        flowId: "flow-ver-1",
        epistemicItems: [],
        upstreamHandoff: null,
        toTarget: "user",
        conditioningPrompt: "Role: verifier\nStance:\nVerify",
        taskPrompt: "Check nums.txt",
        supervisor: {
          role: supervisor,
          initialDelayMs: 5,
          inspector: {
            async evaluatePulse() {
              return {
                action: "continue",
                reason: "Making progress",
                nextCheckSec: 60,
                usage: { inputTokens: 40, outputTokens: 10, costUsd: 0.005 },
              };
            },
          },
        },
      });
      expect(outcome.envelope?.verdict).toBe("ready");
      // Specialist ($0.01) + Supervisor ($0.005) = $0.015!
      expect(outcome.usage?.inputTokens).toBe(140);
      expect(outcome.usage?.outputTokens).toBe(60);
      expect(outcome.usage?.costUsd).toBeCloseTo(0.015, 6);
      expect(outcome.envelope?.observedUsage?.costUsd).toBeCloseTo(0.015, 6);
    } finally {
      store.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("3. Fast TurnTracker skips full-tree snapshot for pure coordinator turns and updates incremental write digests in O(1)", () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "omp-fast-snap-"));
    try {
      writeFileSync(path.join(cwd, "a.txt"), "hello\n", "utf8");
      const coordTracker = new TurnTracker();
      coordTracker.beginTurn(cwd, true, { skipWorkspaceSnapshot: true });
      // Internal baseline stayed null (0 directory walks!)
      expect((coordTracker as any).baseline).toBeNull();

      const workerTracker = new TurnTracker();
      workerTracker.beginTurn(cwd, false);
      writeFileSync(path.join(cwd, "a.txt"), "updated\n", "utf8");
      const call = workerTracker.recordToolExecutionEnd(cwd, {
        toolCallId: "w-1",
        toolName: "write",
        args: { path: "a.txt" },
        isError: false,
      });
      expect(call.writtenDigests?.["a.txt"]).toBeTruthy();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("4. Flow maxCostUsd pauses cleanly in waiting_input before launching next node, and resumes for next budget window upon user approval", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "omp-budget-"));
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const mandate = store.upsertMandate({ goal: "Two-step budgeted pipeline" });
      const roles = new Map([["worker", makeRole("worker", false)], ["reviewer", makeRole("reviewer", true)]]);
      const spec: FlowGraphSpec = {
        version: 1,
        goal: mandate.goal,
        nodes: [
          { id: "step1", kind: "role", role: "worker", dependsOn: [] },
          { id: "step2", kind: "role", role: "reviewer", dependsOn: ["step1"] },
        ],
        policies: { ...DEFAULT_FLOW_POLICIES, workspaceStrategy: "inherit_only", maxCostUsd: 0.05 },
      };
      const val = validateFlowGraph({ spec, roles, isGitRepo: false });
      const executedNodes: string[] = [];

      const runner = {
        async runRoleTurn(stepCtx: any) {
          executedNodes.push(stepCtx.nodeId);
          const env: HandoffEnvelope = {
            id: `ho-${stepCtx.nodeId}`,
            mandateId: mandate.id,
            mandateRev: mandate.rev,
            parentHandoffId: stepCtx.upstreamHandoff?.id ?? null,
            fromRole: stepCtx.role.id,
            nodeId: stepCtx.nodeId,
            toTarget: stepCtx.toTarget,
            verdict: "ready",
            summary: `Completed ${stepCtx.nodeId}`,
            artifacts: [],
            verifiedFacts: [],
            openRisks: [],
            feedbackForUpstream: null,
            observedUsage: { inputTokens: 1000, outputTokens: 500, costUsd: 0.06 },
            createdAt: new Date().toISOString(),
          };
          store.saveHandoff(env);
          return { envelope: env, observedCalls: [], assistantText: "ok", usage: env.observedUsage };
        },
      };

      // Run 1: step1 spends $0.06 >= $0.05 budget -> pauses BEFORE step2 launches!
      const run1 = await executeFlowGraph({
        cwd,
        store,
        flowId: "f-budget",
        mandate,
        spec,
        validation: val,
        roles,
        runner,
      });
      expect(executedNodes).toEqual(["step1"]);
      expect(run1.status).toBe("waiting_input");
      expect(run1.reason).toContain("cost budget");
      expect(run1.finalState.nodes.step1!.status).toBe("succeeded");

      // Run 2: User replies to approve continuing -> budget baseline advances, step2 runs and completes!
      const run2 = await executeFlowGraph({
        cwd,
        store,
        flowId: "f-budget",
        mandate,
        spec,
        validation: val,
        roles,
        initialState: run1.finalState,
        resumeReplyText: "Approve additional budget and finish review",
        runner,
      });
      expect(executedNodes).toEqual(["step1", "step2"]);
      expect(run2.status).toBe("completed");
      expect(run2.finalState.totalUsage?.costUsd).toBeCloseTo(0.12, 6);
    } finally {
      store.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
