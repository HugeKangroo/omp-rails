import { changedFiles } from "./delivery-fixtures.ts";
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { computeSnapshotFingerprint, snapshotWorkspace } from "../../src/core/fs.ts";
import { TurnTracker } from "../../src/core/policy.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { HandoffEnvelope, RoleSpec } from "../../src/core/types.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { compileFanOutJoin, validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { createGitWorktreeManager } from "../../src/flow/worktree.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";
import { FlowSessionPool } from "../../src/omp/session-pool.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

import { builtinRolesDir, makeTmpDir, writeText, git, initGitRepo, makeRole } from "./phase12-fixtures.ts";

export function registerDeliveryTests() {
  test("#9: merge failure under concurrent user staged edits leaves user file bytes, git diff --cached, and git status --porcelain identical and preserves preview branch", async () => {
    const { cwd, store } = initGitRepo({ "shared.txt": "line1\nline2\n" });
    const roles = new Map<string, RoleSpec>([["dev", makeRole("dev")]]);
    const spec = compileFanOutJoin({
      goal: "Update shared.txt",
      shards: [{ id: "w1", role: "dev", brief: "Edit line1", writableScope: ["shared.txt"], workspace: "worktree" }],
      merge: { landingMode: "apply", conflictPolicy: "ask_human" },
    });
    const validation = validateFlowGraph({ spec, roles, isGitRepo: true });
    expect(validation.ok).toBe(true);

    const flowId = "flow-p12-9";
    const mandate = store.upsertMandate({ goal: spec.goal, flowId });
    store.saveFlowCheckpoint({
      flowId, mandateId: mandate.id, goal: spec.goal, cwd, roleChain: ["w1", "merge"],
      status: "running", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
      snapshotJson: "{}", updatedAt: new Date().toISOString(),
    });

    let beforeBytes: Buffer | null = null;
    let beforeCached = "";
    let beforeStatus = "";
    const runner = {
      runRoleTurn: async (ctx: any) => {
        // Worker edits line 1 inside isolated worktree
        writeText(path.join(ctx.cwd, "shared.txt"), "worker-line1\nline2\n");
        // Meanwhile user edits the SAME line in main cwd and stages it!
        writeText(path.join(cwd, "shared.txt"), "user-staged-line1\nline2\n");
        git(cwd, ["add", "shared.txt"]);
        beforeBytes = readFileSync(path.join(cwd, "shared.txt"));
        beforeCached = git(cwd, ["diff", "--cached"]);
        beforeStatus = git(cwd, ["status", "--porcelain"]);
        const ho: HandoffEnvelope = {
          id: "ho-w1", mandateId: mandate.id, mandateRev: 1, parentHandoffId: null,
          fromRole: "dev", toTarget: "merge", verdict: "ready", summary: "Edited shared.txt",
          artifacts: changedFiles(ctx.cwd, "shared.txt"), verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: new Date().toISOString(),
        };
        store.saveHandoff(ho);
        return { envelope: ho, observedCalls: [], assistantText: ho.summary, usage: null };
      },
    };

    const wtMgr = createGitWorktreeManager();
    const res = await executeFlowGraph({ cwd, store, flowId, mandate, spec, validation, roles, runner, worktreeManager: wtMgr });
    expect(res.status).toBe("waiting_input");
    expect(res.reason).toContain("working-tree-drift");
    expect(res.mergedRef).toBe(`omp-enhance/${flowId}`);

    // Byte-for-byte identity of working file, staged diff, and porcelain status (no conflict markers, no UU!)
    expect(readFileSync(path.join(cwd, "shared.txt")).equals(beforeBytes!)).toBe(true);
    expect(readFileSync(path.join(cwd, "shared.txt"), "utf8")).not.toContain("<<<<<<<");
    expect(git(cwd, ["diff", "--cached"])).toBe(beforeCached);
    expect(git(cwd, ["status", "--porcelain"])).toBe(beforeStatus);
    expect(git(cwd, ["status", "--porcelain"])).not.toContain("UU");

    // Preview branch still contains the specialist's exact output
    expect(git(cwd, ["show", `${res.mergedRef}:shared.txt`])).toBe("worker-line1\nline2\n");
    await wtMgr.cleanupFlowWorktrees(cwd, flowId);
    store.close();
  });

  test("#8: parallel worktree writers without merge are rejected pre-flight; with merge (apply & branch_preview) both files remain retrievable after cleanup", async () => {
    const { cwd: cwdReject, store: storeReject } = initGitRepo({ "README.md": "init\n" });
    const roles = new Map<string, RoleSpec>([["dev", makeRole("dev")]]);

    // Counterexample: fan_out_join omitting merge on 2 parallel writable shards -> rejected pre-flight!
    const noMergeSpec = compileFanOutJoin({
      goal: "Write two files without merge",
      shards: [
        { id: "w1", role: "dev", brief: "Write a.txt" },
        { id: "w2", role: "dev", brief: "Write b.txt" },
      ],
    });
    const noMergeVal = validateFlowGraph({ spec: noMergeSpec, roles, isGitRepo: true });
    expect(noMergeVal.ok).toBe(false);
    expect(noMergeVal.issues.filter((i) => i.code === "missing_merge_delivery").map((i) => i.nodeId).sort()).toEqual(["w1", "w2"]);
    storeReject.close();

    // Acceptance: fan_out_join WITH branch_preview delivers both files on surviving preview branch after worktree cleanup!
    const { cwd, store } = initGitRepo({ "README.md": "init\n" });
    const previewSpec = compileFanOutJoin({
      goal: "Write two files to preview branch",
      shards: [
        { id: "w1", role: "dev", brief: "Write a.txt", writableScope: ["a.txt"], workspace: "worktree" },
        { id: "w2", role: "dev", brief: "Write b.txt", writableScope: ["b.txt"], workspace: "worktree" },
      ],
      merge: { landingMode: "branch_preview", conflictPolicy: "fail" },
    });
    const previewVal = validateFlowGraph({ spec: previewSpec, roles, isGitRepo: true });
    expect(previewVal.ok).toBe(true);

    const flowId = "flow-p12-8-preview";
    const mandate = store.upsertMandate({ goal: previewSpec.goal, flowId });
    store.saveFlowCheckpoint({
      flowId, mandateId: mandate.id, goal: previewSpec.goal, cwd, roleChain: ["w1", "w2", "merge"],
      status: "running", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
      snapshotJson: "{}", updatedAt: new Date().toISOString(),
    });
    const runner = {
      runRoleTurn: async (ctx: any) => {
        if (ctx.nodeId === "w1") writeText(path.join(ctx.cwd, "a.txt"), "ALPHA_CONTENT\n");
        if (ctx.nodeId === "w2") writeText(path.join(ctx.cwd, "b.txt"), "BETA_CONTENT\n");
        const ho: HandoffEnvelope = {
          id: `ho-${ctx.nodeId}`, mandateId: mandate.id, mandateRev: 1, parentHandoffId: null,
          fromRole: "dev", toTarget: "merge", verdict: "ready", summary: `wrote ${ctx.nodeId}`,
          artifacts: changedFiles(ctx.cwd, ctx.nodeId === "w1" ? "a.txt" : "b.txt"), verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: new Date().toISOString(),
        };
        store.saveHandoff(ho);
        return { envelope: ho, observedCalls: [], assistantText: ho.summary, usage: null };
      },
    };
    const res = await executeFlowGraph({ cwd, store, flowId, mandate, spec: previewSpec, validation: previewVal, roles, runner, worktreeManager: createGitWorktreeManager() });
    expect(res.status).toBe("completed");
    expect(res.mergedRef).toBe(`omp-enhance/${flowId}`);
    // Ephemeral worktrees are cleaned up, yet BOTH files are retrievable from the delivered preview ref!
    const wtLines = git(cwd, ["worktree", "list", "--porcelain"]).split("\n").filter((l) => l.startsWith("worktree "));
    expect(wtLines.length).toBe(1);
    expect(git(cwd, ["show", `${res.mergedRef}:a.txt`])).toBe("ALPHA_CONTENT\n");
    expect(git(cwd, ["show", `${res.mergedRef}:b.txt`])).toBe("BETA_CONTENT\n");
    store.close();
  });

  test("#7: branch_preview gate evaluates the candidate commit in an isolated worktree (both main=PASS/cand=FAIL and main=FAIL/cand=PASS) and stamps testedCommitSha", async () => {
    const roles = new Map<string, RoleSpec>([["dev", makeRole("dev")]]);
    const runPreviewCase = async (mainContent: string, candidateContent: string, flowId: string) => {
      const { cwd, store } = initGitRepo({ "check.txt": `${mainContent}\n` });
      const spec = compileFanOutJoin({
        goal: `Preview gate ${mainContent}->${candidateContent}`,
        shards: [{ id: "w1", role: "dev", brief: "Edit check.txt", writableScope: ["check.txt"], workspace: "worktree" }],
        merge: { landingMode: "branch_preview", conflictPolicy: "fail" },
        gate: { id: "check-gate", command: "grep -qx PASS check.txt" },
        policies: { maxRepairRounds: 0 },
      });
      const validation = validateFlowGraph({ spec, roles, isGitRepo: true });
      expect(validation.ok).toBe(true);
      const mandate = store.upsertMandate({ goal: spec.goal, flowId });
      store.saveFlowCheckpoint({
        flowId, mandateId: mandate.id, goal: spec.goal, cwd, roleChain: ["w1", "merge", "check-gate"],
        status: "running", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 0,
        snapshotJson: "{}", updatedAt: new Date().toISOString(),
      });
      const runner = {
        runRoleTurn: async (ctx: any) => {
          writeText(path.join(ctx.cwd, "check.txt"), `${candidateContent}\n`);
          const ho: HandoffEnvelope = {
            id: `ho-${flowId}`, mandateId: mandate.id, mandateRev: 1, parentHandoffId: null,
            fromRole: "dev", toTarget: "merge", verdict: "ready", summary: `set ${candidateContent}`,
            artifacts: changedFiles(ctx.cwd, "check.txt"), verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: new Date().toISOString(),
          };
          store.saveHandoff(ho);
          return { envelope: ho, observedCalls: [], assistantText: ho.summary, usage: null };
        },
      };
      const res = await executeFlowGraph({ cwd, store, flowId, mandate, spec, validation, roles, runner, worktreeManager: createGitWorktreeManager() });
      const previewSha = res.finalState.pendingLanding?.candidateCommitSha ?? git(cwd, ["rev-parse", `omp-enhance/${flowId}`]).trim();
      expect(git(cwd, ["show", `${previewSha}:check.txt`]).trim()).toBe(candidateContent);
      if (res.status !== "completed") expect(git(cwd, ["branch", "--list", `omp-enhance/${flowId}`])).toBe("");
      const mainAfter = readFileSync(path.join(cwd, "check.txt"), "utf8").trim();
      store.close();
      return { res, previewSha, mainAfter };
    };

    // Case 1: main=PASS, candidate=FAIL -> gate MUST fail on candidate SHA (NOT complete!)
    const failCase = await runPreviewCase("PASS", "FAIL", "flow-p12-7-fail");
    expect(failCase.res.status).not.toBe("completed");
    expect(failCase.res.finalState.nodes["check-gate"]?.lastGateEvidence?.exitCode).not.toBe(0);
    expect(failCase.res.finalState.nodes["check-gate"]?.lastGateEvidence?.testedCommitSha).toBe(failCase.previewSha);
    expect(failCase.mainAfter).toBe("PASS");

    // Case 2: main=FAIL, candidate=PASS -> gate MUST pass on candidate SHA (even though main is FAIL!)
    const passCase = await runPreviewCase("FAIL", "PASS", "flow-p12-7-pass");
    expect(passCase.res.status).toBe("completed");
    expect(passCase.res.finalState.nodes["check-gate"]?.lastGateEvidence?.exitCode).toBe(0);
    expect(passCase.res.finalState.nodes["check-gate"]?.lastGateEvidence?.testedCommitSha).toBe(passCase.previewSha);
    expect(passCase.mainAfter).toBe("FAIL");
  });

  test("#6: QA rejects piped failing tests (exit 0 from tee) and rejects stale prior-turn tests on warm reused sessions after workspace edits", async () => {
    const cwd = makeTmpDir("qa");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const roles = discoverRoles({ cwd, builtinRolesDir });
    const qaRole = roles.get("qa")!;
    const mandate = store.upsertMandate({ goal: "Verify tests cleanly" });

    // Counterexample 6a: real failing bun test piped through tee (overall exit 0, output has 0 pass / 1 fail)
    writeText(path.join(cwd, "nested.test.ts"), 'import { expect, test } from "bun:test";\ntest("boom", () => { expect(1).toBe(2); });\n');
    const pipedCmd = "bun test nested.test.ts 2>&1 | tee test.log";
    const pipedRun = spawnSync("bash", ["-lc", pipedCmd], { cwd, encoding: "utf8" });
    expect(pipedRun.status).toBe(0); // tee masked bun test's exit 1!
    const tracker = new TurnTracker();
    tracker.beginTurn(cwd, false);
    const pipedCall = tracker.recordToolExecutionEnd(cwd, {
      toolCallId: "tc-piped", toolName: "bash", args: { command: pipedCmd },
      output: `${pipedRun.stdout}\n${pipedRun.stderr}`, exitCode: pipedRun.status, isError: false, stageId: "stage-qa-1",
    });
    expect(() =>
      createAndVerifyHandoff({
        store, role: qaRole, cwd, mandate, stageId: "stage-qa-1", verdict: "ready",
        summary: "Claimed green from piped tee", observedCalls: [pipedCall],
      }),
    ).toThrow(/masked|unverifiable|pipefail/i);

    // Counterexample 6b: warm reused QA session — Turn 1 passes test & pauses; file changes; Turn 2 cannot reuse Turn 1 callId!
    writeText(path.join(cwd, "pass.test.ts"), 'import { expect, test } from "bun:test";\ntest("ok", () => { expect(1).toBe(1); });\n');
    writeText(path.join(cwd, "src", "app.ts"), "export const v = 1;\n");
    const pool = new FlowSessionPool();
    let turnNum = 0;
    let turn2StaleRejected = false;

    const pi = {
      getAllTools: () => [{ name: "read" }, { name: "bash" }, { name: "write" }],
      pi: {
        createAgentSession: async (opts: any) => {
          const handoffTool = opts.customTools.find((t: any) => t.name === "enhance_handoff");
          const guardHandlers = new Map<string, Array<(ev: any) => any>>();
          for (const ext of opts.preloadedPreparedExtensions ?? []) {
            ext.factory({ on(ev: string, fn: (ev: any) => any) { guardHandlers.set(ev, [...(guardHandlers.get(ev) ?? []), fn]); } });
          }
          const emitEnd = (ev: any) => { for (const fn of guardHandlers.get("tool_execution_end") ?? []) fn(ev); };
          const session = {
            messages: [] as any[],
            async setActiveTools() {},
            async prompt() {
              turnNum += 1;
              if (turnNum === 1) {
                const run1 = spawnSync("bash", ["-lc", "bun test pass.test.ts"], { cwd, encoding: "utf8" });
                session.messages.push(
                  { role: "assistant", content: [{ type: "toolCall", id: "qa-call-1", name: "bash", arguments: { command: "bun test pass.test.ts" } }] },
                  { role: "toolResult", toolCallId: "qa-call-1", toolName: "bash", output: run1.stdout, exitCode: run1.status, isError: false },
                );
                emitEnd({ toolCallId: "qa-call-1", toolName: "bash", args: { command: "bun test pass.test.ts" }, output: run1.stdout, exitCode: run1.status, isError: false });
                await handoffTool.execute("ho-turn1", { verdict: "needs_input", summary: "Need env clarification", questionsForUser: ["Run slow suite?"] });
                return;
              }
              // Turn 2: workspace changed between turns! Attempt ready WITHOUT re-running tests -> MUST fail!
              const staleAttempt = await handoffTool.execute("ho-turn2-stale", { verdict: "ready", summary: "Reusing turn 1 test" });
              turn2StaleRejected = Boolean(staleAttempt.isError);
              // Now actually re-run test on the new workspace tree
              const run2 = spawnSync("bash", ["-lc", "bun test pass.test.ts"], { cwd, encoding: "utf8" });
              session.messages.push(
                { role: "assistant", content: [{ type: "toolCall", id: "qa-call-2", name: "bash", arguments: { command: "bun test pass.test.ts" } }] },
                { role: "toolResult", toolCallId: "qa-call-2", toolName: "bash", output: run2.stdout, exitCode: run2.status, isError: false },
              );
              emitEnd({ toolCallId: "qa-call-2", toolName: "bash", args: { command: "bun test pass.test.ts" }, output: run2.stdout, exitCode: run2.status, isError: false });
              const freshAttempt = await handoffTool.execute("ho-turn2-fresh", { verdict: "ready", summary: "Verified on new tree" });
              expect(freshAttempt.isError).toBeUndefined();
            },
            getLastAssistantText: () => "ok",
            async dispose() {},
          };
          return { session };
        },
      },
    };

    const runner = createOmpRoleSessionRunner(pi, { cwd }, undefined, roles);
    const r1 = await runner.runRoleTurn({
      cwd, store, role: qaRole, mandate, epistemicItems: [], flowId: "flow-qa-warm", nodeId: "qa", stageId: "stage-qa-turn1",
      round: 0, toTarget: "user", conditioningPrompt: "QA", taskPrompt: "Run tests",
      upstreamHandoff: null, userSteers: [], sessionPool: pool, keepSessionWarm: true, reuseSession: false,
    });
    expect(r1.envelope?.verdict).toBe("needs_input");
    expect(r1.sessionWarm).toBe(true);

    // Mutate workspace while QA is paused!
    writeText(path.join(cwd, "src", "app.ts"), "export const v = 2;\n");
    const newTreeFp = computeSnapshotFingerprint(snapshotWorkspace(cwd));

    const r2 = await runner.runRoleTurn({
      cwd, store, role: qaRole, mandate, epistemicItems: [], flowId: "flow-qa-warm", nodeId: "qa", stageId: "stage-qa-turn2",
      round: 0, toTarget: "user", conditioningPrompt: "QA", taskPrompt: "Continue",
      upstreamHandoff: null, userSteers: [], sessionPool: pool, keepSessionWarm: false, reuseSession: true, replyText: "Just unit tests",
    });
    expect(turn2StaleRejected).toBe(true);
    expect(r2.envelope?.verdict).toBe("ready");
    expect(r2.envelope?.verificationEvidence?.length).toBe(1);
    expect(r2.envelope?.verificationEvidence?.[0]?.toolCallId).toBe("qa-call-2");
    expect(r2.envelope?.verificationEvidence?.[0]?.stageId).toBe("stage-qa-turn2");
    expect(r2.envelope?.verificationEvidence?.[0]?.testedTreeFingerprint).toBe(newTreeFp);
    await pool.disposeFlow("flow-qa-warm");
    store.close();
  });
}
