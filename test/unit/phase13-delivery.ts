import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { FlowGraphSpec } from "../../src/core/graph-types.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { ObservedToolCall, RoleSpec } from "../../src/core/types.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { compileFanOutJoin, normalizePolicies, validateFlowGraph, validateGraphPatch } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleSessionRunner } from "../../src/flow/orchestrator.ts";
import { createGitWorktreeManager } from "../../src/flow/worktree.ts";
import { renderRoomCardLines } from "../../src/ui/flow-room.ts";

import { makeTmpDir, writeText, git, initGitRepo, makeRole, makeHarness } from "./phase13-fixtures.ts";

export function registerDeliveryTests() {
  test("B1: final workflow phase unions base role required_artifacts with final phase exit_artifacts (only manifest fails, only final fails, both pass)", async () => {
    const globalDir = makeTmpDir("b1-global");
    writeText(path.join(globalDir, "strict-role.yaml"), `id: strict-role
name: Strict Role
description: Role + phase artifacts union
model: inherit
method:
  - Produce all required deliverables
stance: Deliver both role and phase artifacts.
permissions:
  tools: ["read", "write"]
  writable: ["out/**"]
  protected: [".git/**"]
exit:
  require_tool_evidence: false
  required_artifacts: ["out/final.txt"]
  criteria: []
workflow:
  session: reuse
  phases:
    - id: finish
      exit_artifacts: ["out/manifest.txt"]
      brief: Write both out/final.txt and out/manifest.txt
`);

    const runCase = async (files: string[]) => {
      const cwd = makeTmpDir("b1-case");
      const lockPath = path.join(makeTmpDir("b1-lock"), "omp-plugins.lock.json");
      writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));
      const h = makeHarness({
        cwd, globalDir, lockPath,
        runnerFactory: () => ({
          runRoleTurn: async (ctx) => {
            for (const f of files) writeText(path.join(ctx.cwd, f), "ok\n");
            try {
              const ho = createAndVerifyHandoff({
                store: ctx.store, role: ctx.role, cwd: ctx.cwd, mandate: ctx.mandate,
                verdict: "ready", summary: "done", artifactPaths: files,
              });
              return { envelope: ho, observedCalls: [], assistantText: "ok", usage: null };
            } catch (err) {
              return { envelope: null, observedCalls: [], assistantText: "", usage: null, hostError: err instanceof Error ? err.message : String(err) };
            }
          },
        }),
      });
      const res = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("s", {
        roles: ["strict-role"], goal: "Union check", wait: true,
      }, null, null, { cwd, hasUI: false })).content[0].text);
      await h.emit("session_shutdown", {}, { cwd });
      return res;
    };

    const onlyManifest = await runCase(["out/manifest.txt"]);
    const onlyFinal = await runCase(["out/final.txt"]);
    const both = await runCase(["out/manifest.txt", "out/final.txt"]);
    expect(onlyManifest.status).toBe("failed");
    expect(onlyFinal.status).toBe("failed");
    expect(both.status).toBe("completed");
  });

  test("B2: QA rejects short-circuit skipped (||) and trailing-masked (; echo) test commands while accepting direct zero-exit test runs", () => {
    const cwd = makeTmpDir("b2");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const mandate = store.upsertMandate({ goal: "Verify QA test commands" });
    writeText(path.join(cwd, "example.test.ts"), 'import { expect, test } from "bun:test"; test("fail", () => expect(1).toBe(2));\n');
    const qaRole = makeRole("qa", { exit: { requireToolEvidence: true, requireTestExecution: true, criteria: [] } });

    const runShellCall = (cmd: string, id: string): ObservedToolCall => {
      const r = spawnSync("bash", ["-lc", cmd], { cwd, encoding: "utf8" });
      return {
        toolCallId: id, toolName: "bash", command: cmd, isError: r.status !== 0, exitCode: r.status ?? 1,
        outputSnippet: `${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-400), touchedPaths: [], timestamp: new Date().toISOString(),
      };
    };

    // Case 1: short-circuit skipped test (exits 0 because example.test.ts exists!)
    const skipCall = runShellCall("test -f example.test.ts || bun test example.test.ts", "tc-skip");
    expect(skipCall.exitCode).toBe(0);
    expect(() => createAndVerifyHandoff({
      store, role: qaRole, cwd, mandate, verdict: "ready", summary: "claimed pass", observedCalls: [skipCall],
    })).toThrow(/masked or unverifiable/i);

    // Case 2: failing test redirected to log + masked by `; echo finished` (exits 0!)
    const maskedCall = runShellCall("bun test example.test.ts > suite.log 2>&1 && echo passed; echo finished", "tc-mask");
    expect(maskedCall.exitCode).toBe(0);
    expect(() => createAndVerifyHandoff({
      store, role: qaRole, cwd, mandate, verdict: "ready", summary: "claimed pass", observedCalls: [maskedCall],
    })).toThrow(/masked or unverifiable/i);

    // Positive control: fix test and run directly -> succeeds with full verificationEvidence!
    writeText(path.join(cwd, "example.test.ts"), 'import { expect, test } from "bun:test"; test("ok", () => expect(2).toBe(2));\n');
    const directCall = runShellCall("bun test example.test.ts", "tc-ok");
    expect(directCall.exitCode).toBe(0);
    const okHo = createAndVerifyHandoff({
      store, role: qaRole, cwd, mandate, verdict: "ready", summary: "verified pass", observedCalls: [directCall],
    });
    expect(okHo.verificationEvidence).toHaveLength(1);
    expect(okHo.verificationEvidence![0]).toMatchObject({ command: "bun test example.test.ts", exitCode: 0, toolCallId: "tc-ok" });
    store.close();
  });

  test("B3: moving preview branch while paused does NOT alter downstream gate target commit SHA", async () => {
    const { cwd, store } = initGitRepo({ "check.txt": "PASS\n" });
    const passSha = git(cwd, ["rev-parse", "HEAD"]);
    const roles = new Map<string, RoleSpec>([["dev", makeRole("dev")]]);
    const spec: FlowGraphSpec = {
      version: 1, goal: "Pin merged SHA across pause", preset: "custom",
      nodes: [
        { id: "w1", kind: "role", role: "dev", dependsOn: [], workspace: "worktree", writableScope: ["check.txt"] },
        { id: "merge", kind: "merge", dependsOn: ["w1"], merge: { sourceNodeIds: ["w1"], landingMode: "branch_preview", conflictPolicy: "fail" } },
        { id: "confirm", kind: "human", dependsOn: ["merge"], human: { prompt: "Proceed to gate?" } },
        { id: "gate", kind: "gate", dependsOn: ["confirm"], gate: { command: "grep -qx PASS check.txt" } },
      ],
      policies: normalizePolicies({ maxRepairRounds: 0 }),
    };
    const validation = validateFlowGraph({ spec, roles, isGitRepo: true });
    expect(validation.ok).toBe(true);
    const flowId = "flow-b3-pin";
    const mandate = store.upsertMandate({ goal: spec.goal, flowId });
    store.saveFlowCheckpoint({
      flowId, mandateId: mandate.id, goal: spec.goal, cwd, roleChain: ["w1", "merge", "confirm", "gate"],
      status: "running", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 0,
      snapshotJson: "{}", updatedAt: new Date().toISOString(),
    });
    const runner: RoleSessionRunner = {
      async runRoleTurn(ctx) {
        writeText(path.join(ctx.cwd, "check.txt"), "FAIL\n");
        const ho = createAndVerifyHandoff({ store: ctx.store, role: ctx.role, cwd: ctx.cwd, mandate: ctx.mandate, verdict: "ready", summary: "wrote FAIL", artifactPaths: ["check.txt"] });
        return { envelope: ho, observedCalls: [], assistantText: "ok", usage: null };
      },
    };
    const wt = createGitWorktreeManager();
    const paused = await executeFlowGraph({ cwd, store, flowId, mandate, spec, validation, roles, runner, worktreeManager: wt });
    expect(paused.status).toBe("waiting_input");
    const origMergedSha = paused.finalState.pendingLanding!.candidateCommitSha;
    const previewBranch = `omp-enhance/${flowId}`;
    expect(paused.mergedRef).toBeUndefined();
    expect(git(cwd, ["branch", "--list", previewBranch])).toBe("");
    expect(origMergedSha).toBeTruthy();
    expect(origMergedSha).not.toBe(passSha);

    // Tamper: create the unpublished preview name at PASS while Flow is paused!
    git(cwd, ["branch", "-f", previewBranch, passSha]);
    expect(git(cwd, ["rev-parse", previewBranch])).toBe(passSha);

    const resumed = await executeFlowGraph({
      cwd, store, flowId, mandate, spec, validation, roles, runner, worktreeManager: wt,
      initialState: paused.finalState, resumeTargetNodeId: "confirm", resumeReplyText: "Run gate",
    });
    expect(resumed.status).toBe("rejected_max_rounds"); // Original FAIL SHA STILL fails!
    expect(resumed.finalState.nodes.gate!.lastGateEvidence?.testedCommitSha).toBe(origMergedSha);
    store.close();
  });

  test("B4: writable joinRole after branch_preview commits report into delivered ref; skipping sole merge and merge join=any are rejected", async () => {
    const roles = new Map<string, RoleSpec>([["dev", makeRole("dev")]]);

    // 1. merge join="any" rejected pre-flight
    const badJoinAny = validateFlowGraph({
      spec: {
        version: 1, goal: "Bad merge join any", preset: "custom",
        nodes: [
          { id: "w1", kind: "role", role: "dev", dependsOn: [], workspace: "worktree", writableScope: ["a.txt"] },
          { id: "w2", kind: "role", role: "dev", dependsOn: [], workspace: "worktree", writableScope: ["b.txt"] },
          { id: "merge", kind: "merge", dependsOn: ["w1", "w2"], join: "any", merge: { sourceNodeIds: ["w1", "w2"], landingMode: "apply" } },
        ],
        policies: normalizePolicies({}),
      },
      roles, isGitRepo: true,
    });
    expect(badJoinAny.ok).toBe(false);
    expect(badJoinAny.issues.some((i) => i.code === "invalid_node_config")).toBe(true);

    // 2. Live GRAPH_PATCH skipping the only merge node is rejected
    const baseSpec = compileFanOutJoin({
      goal: "Patch skip merge",
      shards: [
        { id: "w1", role: "dev", brief: "a", writableScope: ["a.txt"], workspace: "worktree" },
        { id: "w2", role: "dev", brief: "b", writableScope: ["b.txt"], workspace: "worktree" },
      ],
      merge: { landingMode: "branch_preview", conflictPolicy: "fail" },
    });
    const badPatch = validateGraphPatch({
      currentSpec: baseSpec,
      nodeStatuses: { w1: "running", w2: "running", merge: "pending" },
      patch: { skipNodeIds: ["merge"] },
      roles, isGitRepo: true,
    });
    expect(badPatch.ok).toBe(false);
    expect(badPatch.issues.some((i) => i.code === "missing_merge_delivery")).toBe(true);

    // 3. Writable joinRole after branch_preview persists report.md into delivered preview ref + verified by downstream gate!
    const { cwd, store } = initGitRepo({ "README.md": "init\n" });
    const spec: FlowGraphSpec = {
      version: 1, goal: "Preview merge + writable join + gate", preset: "custom",
      nodes: [
        { id: "w1", kind: "role", role: "dev", dependsOn: [], workspace: "worktree", writableScope: ["a.txt"] },
        { id: "w2", kind: "role", role: "dev", dependsOn: [], workspace: "worktree", writableScope: ["b.txt"] },
        { id: "merge", kind: "merge", dependsOn: ["w1", "w2"], merge: { sourceNodeIds: ["w1", "w2"], landingMode: "branch_preview", conflictPolicy: "fail" } },
        { id: "join", kind: "role", role: "dev", dependsOn: ["merge"], brief: "Write report.md" },
        { id: "verify-all", kind: "gate", dependsOn: ["join"], gate: { command: "test -f a.txt && test -f b.txt && grep -qx JOIN_REPORT report.md" } },
      ],
      policies: normalizePolicies({ maxRepairRounds: 1 }),
    };
    const validation = validateFlowGraph({ spec, roles, isGitRepo: true });
    expect(validation.ok).toBe(true);
    const flowId = "flow-b4-join";
    const mandate = store.upsertMandate({ goal: spec.goal, flowId });
    store.saveFlowCheckpoint({
      flowId, mandateId: mandate.id, goal: spec.goal, cwd, roleChain: ["w1", "w2", "merge", "join", "verify-all"],
      status: "running", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
      snapshotJson: "{}", updatedAt: new Date().toISOString(),
    });
    const runner: RoleSessionRunner = {
      async runRoleTurn(ctx) {
        if (ctx.nodeId === "w1") writeText(path.join(ctx.cwd, "a.txt"), "A_OK\n");
        if (ctx.nodeId === "w2") writeText(path.join(ctx.cwd, "b.txt"), "B_OK\n");
        if (ctx.nodeId === "join") writeText(path.join(ctx.cwd, "report.md"), "JOIN_REPORT\n");
        const ho = createAndVerifyHandoff({ store: ctx.store, role: ctx.role, cwd: ctx.cwd, mandate: ctx.mandate, verdict: "ready", summary: `${ctx.nodeId} done`, artifactPaths: [ctx.nodeId === "w1" ? "a.txt" : ctx.nodeId === "w2" ? "b.txt" : "report.md"] });
        return { envelope: ho, observedCalls: [], assistantText: "ok", usage: null };
      },
    };
    const res = await executeFlowGraph({ cwd, store, flowId, mandate, spec, validation, roles, runner, worktreeManager: createGitWorktreeManager() });
    expect(res.status).toBe("completed");
    expect(res.mergedRef).toBeTruthy();
    expect(res.mergedCommitSha).toBeTruthy();
    // Cleanup finished (only main worktree remains), yet ALL 3 files are retrievable from the delivered ref!
    expect(git(cwd, ["worktree", "list", "--porcelain"]).split("\n").filter((l) => l.startsWith("worktree "))).toHaveLength(1);
    expect(git(cwd, ["show", `${res.mergedRef}:a.txt`])).toBe("A_OK");
    expect(git(cwd, ["show", `${res.mergedRef}:b.txt`])).toBe("B_OK");
    expect(git(cwd, ["show", `${res.mergedRef}:report.md`])).toBe("JOIN_REPORT");
    expect(git(cwd, ["rev-parse", res.mergedRef!])).toBe(res.mergedCommitSha!);
    store.close();
  });

  test("C1: monorepo subdirectory dispatch (cwd=repo/pkg) scopes worker & landing to pkg/ while leaving repo root untouched", async () => {
    const { cwd: repoRoot, store } = initGitRepo({ "label": "ROOT_LABEL\n", "pkg/label": "PKG_LABEL\n" });
    const pkgCwd = path.join(repoRoot, "pkg");
    const wt = createGitWorktreeManager();
    const prep = await wt.prepareNodeWorktree({ cwd: pkgCwd, flowId: "flow-c1", nodeId: "w1" });

    expect(readFileSync(path.join(prep.worktreePath, "label"), "utf8")).toBe("PKG_LABEL\n");
    writeText(path.join(prep.worktreePath, "label"), "PKG_MODIFIED\n");
    const ref = await wt.commitNodeWorktree({ worktreePath: prep.worktreePath, flowId: "flow-c1", nodeId: "w1", summary: "edit pkg/label" });
    expect(ref).toBeTruthy();

    const candidate = await wt.prepareMergeCandidate({ cwd: pkgCwd, flowId: "flow-c1", nodeId: "merge", sourceRefs: { w1: ref! } });
    if (!candidate.ok) throw new Error(candidate.summary);
    expect(readFileSync(path.join(pkgCwd, "label"), "utf8")).toBe("PKG_LABEL\n");
    const merged = wt.applyVerifiedCommitToMain({
      cwd: pkgCwd, flowId: "flow-c1", landingBaseRef: candidate.baseRef, commitSha: candidate.candidateCommitSha,
    });
    expect(merged.ok).toBe(true);
    await wt.cleanupFlowWorktrees(pkgCwd, "flow-c1");

    expect(readFileSync(path.join(repoRoot, "pkg", "label"), "utf8")).toBe("PKG_MODIFIED\n");
    expect(readFileSync(path.join(repoRoot, "label"), "utf8")).toBe("ROOT_LABEL\n");
    store.close();
  });

  test("C2: root .gitignore containing .omp-enhance/ does not break dirty base snapshot and leaves user real index untouched", async () => {
    const { cwd, store } = initGitRepo({ ".gitignore": ".omp-enhance/\n", "tracked.txt": "BASE\n", "staged.txt": "STAGED_BASE\n" });
    writeText(path.join(cwd, "tracked.txt"), "DIRTY_UNSTAGED\n");
    writeText(path.join(cwd, "staged.txt"), "USER_STAGED_VAL\n");
    git(cwd, ["add", "staged.txt"]);
    const cachedBefore = git(cwd, ["diff", "--cached"]);

    const wt = createGitWorktreeManager();
    const prep = await wt.prepareNodeWorktree({ cwd, flowId: "flow-c2", nodeId: "w1" });
    expect(readFileSync(path.join(prep.worktreePath, "tracked.txt"), "utf8")).toBe("DIRTY_UNSTAGED\n");
    expect(readFileSync(path.join(prep.worktreePath, "staged.txt"), "utf8")).toBe("USER_STAGED_VAL\n");
    // .omp-enhance/ excluded from base snapshot tree
    expect(git(cwd, ["ls-tree", "-r", "--name-only", prep.baseRef])).not.toContain(".omp-enhance");
    // User real staging index untouched
    expect(git(cwd, ["diff", "--cached"])).toBe(cachedBefore);
    await wt.cleanupFlowWorktrees(cwd, "flow-c2");
    store.close();
  });

  test("C3: pre-existing untracked file modified by worker lands cleanly as untracked; post-dispatch new user file stays protected", async () => {
    // Case A: pre-existing untracked file modified by worker -> lands cleanly, remains untracked & unstaged
    const { cwd, store } = initGitRepo({ "README.md": "hi\n", "scratch.txt": "UNTRACKED_BEFORE\n" }, { skipInitialAdd: ["scratch.txt"] });
    const wt = createGitWorktreeManager();
    const prepA = await wt.prepareNodeWorktree({ cwd, flowId: "flow-c3a", nodeId: "w1" });
    expect(readFileSync(path.join(prepA.worktreePath, "scratch.txt"), "utf8")).toBe("UNTRACKED_BEFORE\n");
    writeText(path.join(prepA.worktreePath, "scratch.txt"), "UNTRACKED_AFTER\n");
    const refA = await wt.commitNodeWorktree({ worktreePath: prepA.worktreePath, flowId: "flow-c3a", nodeId: "w1", summary: "edit scratch" });
    const preparedA = await wt.prepareMergeCandidate({ cwd: cwd, flowId: "flow-c3a", nodeId: "merge", sourceRefs: { w1: refA! } });
    if (!preparedA.ok) throw new Error(preparedA.summary);
    expect(readFileSync(path.join(cwd, "scratch.txt"), "utf8")).toBe("UNTRACKED_BEFORE\n");
    const resA = wt.applyVerifiedCommitToMain({
      cwd: cwd, flowId: "flow-c3a", landingBaseRef: preparedA.baseRef, commitSha: preparedA.candidateCommitSha,
    });
    expect(resA.ok).toBe(true);
    expect(readFileSync(path.join(cwd, "scratch.txt"), "utf8")).toBe("UNTRACKED_AFTER\n");
    expect(git(cwd, ["status", "--porcelain"])).toContain("?? scratch.txt");
    expect(git(cwd, ["diff", "--cached"])).toBe("");
    await wt.cleanupFlowWorktrees(cwd, "flow-c3a");

    // Case B: brand-new untracked file created by user AFTER dispatch -> protected as working-tree-drift!
    const prepB = await wt.prepareNodeWorktree({ cwd, flowId: "flow-c3b", nodeId: "w1" });
    writeText(path.join(prepB.worktreePath, "race.txt"), "WORKER_RACE\n");
    const refB = await wt.commitNodeWorktree({ worktreePath: prepB.worktreePath, flowId: "flow-c3b", nodeId: "w1", summary: "create race.txt" });
    writeText(path.join(cwd, "race.txt"), "USER_RACE_KEEP\n");
    const preparedB = await wt.prepareMergeCandidate({ cwd: cwd, flowId: "flow-c3b", nodeId: "merge", sourceRefs: { w1: refB! } });
    if (!preparedB.ok) throw new Error(preparedB.summary);
    expect(readFileSync(path.join(cwd, "race.txt"), "utf8")).toBe("USER_RACE_KEEP\n");
    const resB = wt.applyVerifiedCommitToMain({
      cwd: cwd, flowId: "flow-c3b", landingBaseRef: preparedB.baseRef, commitSha: preparedB.candidateCommitSha,
    });
    expect(resB.ok).toBe(false);
    expect(resB.error).toContain("working-tree-drift");
    expect(resB.mainWorkspaceModified).toBe(false);
    expect(readFileSync(path.join(cwd, "race.txt"), "utf8")).toBe("USER_RACE_KEEP\n");
    await wt.cleanupFlowWorktrees(cwd, "flow-c3b");
    store.close();
  });

  test("C4: existing local branch named omp-enhance falls back cleanly to resolvable flat preview branch and preserves user branch", async () => {
    const { cwd, store } = initGitRepo({ "a.txt": "BASE\n" });
    git(cwd, ["branch", "omp-enhance"]);
    const userBranchSha = git(cwd, ["rev-parse", "refs/heads/omp-enhance"]);

    const wt = createGitWorktreeManager();
    const prep = await wt.prepareNodeWorktree({ cwd, flowId: "flow-c4", nodeId: "w1" });
    writeText(path.join(prep.worktreePath, "a.txt"), "PREVIEW_DATA\n");
    const ref = await wt.commitNodeWorktree({ worktreePath: prep.worktreePath, flowId: "flow-c4", nodeId: "w1", summary: "edit a.txt" });
    const candidate = await wt.prepareMergeCandidate({ cwd: cwd, flowId: "flow-c4", nodeId: "merge", sourceRefs: { w1: ref! } });
    if (!candidate.ok) throw new Error(candidate.summary);
    expect(readFileSync(path.join(cwd, "a.txt"), "utf8")).toBe("BASE\n");
    const preview = wt.publishPreview({ cwd, flowId: "flow-c4", commitSha: candidate.candidateCommitSha });
    if (!preview.ok) throw new Error(preview.error);
    const merged = { ...preview, mergedRef: preview.branch, mergedCommitSha: candidate.candidateCommitSha };
    expect(merged.ok).toBe(true);
    expect(merged.mergedRef).toBe("omp-enhance-flow-c4");
    expect(merged.mergedCommitSha).toBeTruthy();

    await wt.cleanupFlowWorktrees(cwd, "flow-c4");
    expect(git(cwd, ["rev-parse", `refs/heads/${merged.mergedRef}`])).toBe(merged.mergedCommitSha!);
    expect(git(cwd, ["show", `${merged.mergedRef}:a.txt`])).toBe("PREVIEW_DATA");
    expect(git(cwd, ["rev-parse", "refs/heads/omp-enhance"])).toBe(userBranchSha);
    store.close();
  });

  test("E2E OMP Entrypoint + UX/Schema: dispatch in subdir -> human pause -> restart -> answer -> pinned gate -> cleanup -> retrieve files", async () => {
    const { cwd: repoRoot, store: initStore } = initGitRepo({ "root.txt": "ROOT\n", "pkg/app.txt": "OLD\n" });
    initStore.close();
    const pkgCwd = path.join(repoRoot, "pkg");
    const globalDir = makeTmpDir("e2e-global");
    const lockPath = path.join(makeTmpDir("e2e-lock"), "omp-plugins.lock.json");
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));

    const runnerFactory = (): RoleSessionRunner => ({
      async runRoleTurn(ctx) {
        if (ctx.nodeId === "w1") writeText(path.join(ctx.cwd, "app.txt"), "NEW_PKG_VAL\n");
        const ho = createAndVerifyHandoff({ store: ctx.store, role: ctx.role, cwd: ctx.cwd, mandate: ctx.mandate, verdict: "ready", summary: "updated pkg/app.txt", artifactPaths: ["app.txt"] });
        return { envelope: ho, observedCalls: [], assistantText: "ok", usage: null };
      },
    });

    // Instance 1: verify cleaned tool schema (resolver supported, no native_task / fork), start Flow -> pauses at confirm
    const h1 = makeHarness({ cwd: pkgCwd, globalDir, lockPath, runnerFactory });
    const schemaStr = JSON.stringify([
      h1.tools.get("enhance_flow_start")!.parameters,
      h1.tools.get("enhance_flow_status")!.parameters,
      h1.tools.get("enhance_flow_steer")!.parameters,
      h1.tools.get("enhance_flow_control")!.parameters,
    ]);
    expect(schemaStr).not.toContain("native_task");
    const startSchema = h1.tools.get("enhance_flow_start")!.parameters;
    const merge = startSchema.properties.nodes.items.properties.merge.properties;
    expect(merge.conflictPolicy.enum).toContain("spawn_resolver");
    expect(merge.resolverRoleId.type).toBe("string");
    expect(schemaStr).not.toContain('"fork"');

    const ctx1 = { cwd: pkgCwd, hasUI: false };
    const started = JSON.parse((await h1.tools.get("enhance_flow_start")!.execute("e2e-s", {
      goal: "Monorepo E2E preview delivery", wait: true,
      nodes: [
        { id: "w1", kind: "role", role: "dev", dependsOn: [], workspace: "worktree", writableScope: ["app.txt"] },
        { id: "merge", kind: "merge", dependsOn: ["w1"], merge: { sourceNodeIds: ["w1"], landingMode: "branch_preview", conflictPolicy: "fail" } },
        { id: "confirm", kind: "human", dependsOn: ["merge"], human: { prompt: "请确认是否验证并交付预览分支？" } },
        { id: "gate", kind: "gate", dependsOn: ["confirm"], gate: { command: "grep -qx NEW_PKG_VAL app.txt" } },
      ],
    }, null, null, ctx1)).content[0].text);
    expect(started.status).toBe("waiting_input");
    const flowId = JSON.parse((await h1.tools.get("enhance_flow_status")!.execute("e2e-st", {}, null, null, ctx1)).content[0].text).flowId as string;
    await h1.emit("session_shutdown", {}, ctx1);

    // Instance 2 (fresh restart!): resume with verbatim reply -> gate verifies pinned SHA -> cleans up -> files retrievable!
    const h2 = makeHarness({ cwd: pkgCwd, globalDir, lockPath, runnerFactory });
    const ctx2 = { cwd: pkgCwd, hasUI: false };
    await h2.emit("message_end", { message: { role: "user", content: "确认交付预览分支" } }, ctx2);
    const resumed = JSON.parse((await h2.tools.get("enhance_flow_control")!.execute("e2e-r", {
      action: "resume", flowId, nodeId: "confirm", message: "确认交付预览分支", wait: true,
    }, null, null, ctx2)).content[0].text);
    expect(resumed.status, resumed.reason).toBe("completed");
    expect(resumed.mergedRef).toBeTruthy();
    expect(resumed.mergedCommitSha).toBeTruthy();

    // Check permanent summary card renders DAG wave bar + delivery ref/SHA
    const finalSnap = JSON.parse((await h2.tools.get("enhance_flow_status")!.execute("e2e-st2", { flowId }, null, null, ctx2)).content[0].text);
    const card = renderRoomCardLines(finalSnap, 100, true).join("\n");
    expect(card).toContain("W0[✓ w1:wt]");
    expect(card).toContain("交付引用:");
    expect(card).toContain(resumed.mergedRef);
    expect(card).toContain(resumed.mergedCommitSha.slice(0, 12));

    // Verify worktrees cleaned, repo root untouched, delivered pkg/app.txt matches, and verbatim reply saved on board!
    expect(git(repoRoot, ["worktree", "list", "--porcelain"]).split("\n").filter((l) => l.startsWith("worktree "))).toHaveLength(1);
    expect(readFileSync(path.join(repoRoot, "root.txt"), "utf8")).toBe("ROOT\n");
    expect(readFileSync(path.join(repoRoot, "pkg", "app.txt"), "utf8")).toBe("OLD\n");
    expect(git(repoRoot, ["show", `${resumed.mergedRef}:pkg/app.txt`])).toBe("NEW_PKG_VAL");
    expect(git(repoRoot, ["rev-parse", resumed.mergedRef])).toBe(resumed.mergedCommitSha);

    const checkStore = new EnhanceStore(path.join(pkgCwd, ".omp-enhance", "state.sqlite"));
    try {
      const boardText = checkStore.listFlowBoardEvents(flowId).map((e) => e.text).join("\n");
      expect(boardText).toContain("确认交付预览分支");
      const gateHo = checkStore.listHandoffs(checkStore.getFlowCheckpoint(flowId)!.mandateId).find((ho) => ho.fromRole === "gate");
      expect(gateHo?.verificationEvidence?.[0]?.testedCommitSha).toBe(resumed.mergedCommitSha);
    } finally { checkStore.close(); }
    await h2.emit("session_shutdown", {}, ctx2);
  });
}
