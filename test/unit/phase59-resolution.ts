import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { compileFanOutJoin } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { collectDeliveryExpectations } from "../../src/flow/delivery-verify.ts";
import { changedFiles } from "./delivery-fixtures.ts";
import { clearDeliveryFixtures, dev, fixture, git } from "./delivery-graph-fixture.ts";

afterEach(clearDeliveryFixtures);

function conflict(rounds: number, mode: "solve" | "markers" | "throw" | "extra" | "ours" | "delete", count = 2, custom = false) {
  const spec = compileFanOutJoin({
    goal: "Resolve competing edits", merge: { conflictPolicy: "spawn_resolver" }, policies: { maxRepairRounds: rounds },
    shards: ["a", "b", "c"].slice(0, count).map(id => ({ id, role: dev.id, brief: id, workspace: "worktree", writableScope: ["old.txt", id] })),
    gate: { command: mode === "delete" ? "test ! -e old.txt && test -f a && test -f b" : `grep -qx '${mode === "ours" ? "a" : "resolved"}' old.txt && test -f a && test -f b` },
  });
  const merge = spec.nodes.find(n => n.kind === "merge")!;
  if (custom) merge.merge!.resolverRoleId = dev.id;
  let sawMarkers = 0;
  const f = fixture((cwd, id) => {
    const file = path.join(cwd, "old.txt");
    if (["a", "b", "c"].includes(id)) {
      writeFileSync(file, id + "\n");
      writeFileSync(path.join(cwd, id), id);
      return ["old.txt", id];
    }
    if (readFileSync(file, "utf8").includes("<<<<<<< HEAD")) sawMarkers++;
    if (mode === "throw" || mode === "delete") throw new Error("resolver unavailable");
    if (mode === "extra") writeFileSync(path.join(cwd, "unreviewed"), "extra");
    if (mode !== "markers") writeFileSync(file, mode === "ours" ? "a\n" : "resolved\n");
    return ["old.txt"];
  }, spec);
  if (!custom) f.input.roles = new Map([[dev.id, dev], ["dev", { ...dev, id: "dev" }]]);
  return { ...f, markers: () => sawMarkers };
}

for (const mode of ["solve", "ours"] as const) {
  test(`real conflicting Git merges use a bounded resolver, then gate the exact commit · ${mode}`, async () => {
    const count = mode === "solve" ? 3 : 2;
    const f = conflict(2, mode, count, mode === "ours");
    const result = await executeFlowGraph(f.input);
    expect(result.status, result.reason).toBe("completed");
    expect(f.markers()).toBe(count - 1);
    expect(result.finalState.repairRound).toBe(count - 1);
    expect(result.finalState.nodes["verify-gate"]!.lastGateEvidence?.testedCommitSha).toBe(result.mergedCommitSha!);
    expect(readFileSync(path.join(f.cwd, "old.txt"), "utf8")).toBe(mode === "ours" ? "a\n" : "resolved\n");
    if (count === 3) expect(existsSync(path.join(f.cwd, "c"))).toBe(true);
    expect(git(f.cwd, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  }, 15_000);
}

for (const mode of ["markers", "throw", "extra", "limit"] as const) {
  test(`resolver falls back to the user and leaves main untouched · ${mode}`, async () => {
    const f = mode === "limit" ? conflict(1, "solve", 3) : conflict(1, mode);
    const result = await executeFlowGraph(f.input);
    expect(result.status, result.reason).toBe("waiting_input");
    expect(f.markers()).toBe(1);
    expect(result.finalState.repairRound).toBe(1);
    expect(result.finalState.nodes["verify-gate"]!.attempt).toBe(0);
    expect(readFileSync(path.join(f.cwd, "old.txt"), "utf8")).toBe("original\n");
    expect(existsSync(path.join(f.cwd, "unreviewed"))).toBe(false);
    expect(Object.values(result.finalState.nodes).some(n => n.status === "waiting_input" && n.questionsForUser.join().includes("old.txt"))).toBe(true);
  }, 15_000);
}

test("a failed resolver resumes in the persisted conflict checkout, without rerunning successful writers", async () => {
  const f = conflict(1, "throw");
  const held = await executeFlowGraph(f.input);
  const rt = Object.values(held.finalState.nodes).find(n => n.resolution)!;
  expect(rt.status).toBe("waiting_input");
  f.input.runner.runRoleTurn = async ctx => {
    expect(ctx.cwd).toBe(rt.worktreePath!);
    expect(ctx.role.permissions.writable).toEqual(["old.txt"]);
    expect(ctx.delegateSubagentBatch).toBeUndefined();
    const file = path.join(ctx.cwd, "old.txt");
    writeFileSync(file, "resolved\n");
    const envelope = {
      ...held.finalState.nodes.a!.lastHandoff!, id: "resolved-after-reply", fromRole: ctx.role.id,
      artifacts: changedFiles(ctx.cwd, "old.txt"), createdAt: new Date().toISOString(),
    };
    return { envelope, assistantText: "resolved", observedCalls: [], usage: null };
  };
  const resumed = await executeFlowGraph({
    ...f.input, initialState: JSON.parse(JSON.stringify(held.finalState)), resumeReplyText: "Use the reviewed resolution",
  });
  expect(resumed.status, resumed.reason).toBe("completed");
  expect(resumed.finalState.nodes.a!.attempt).toBe(1);
  expect(readFileSync(path.join(f.cwd, "old.txt"), "utf8")).toBe("resolved\n");
}, 15_000);

test("zero repair budget retains one inspection checkout across replies without silently publishing human edits", async () => {
  const f = conflict(0, "solve");
  const held = await executeFlowGraph(f.input);
  expect(held.status).toBe("waiting_input");
  const checkout = held.finalState.nodes.merge!.pendingConflict!.worktreePath;
  const before = git(f.cwd, "worktree", "list");
  writeFileSync(path.join(checkout, "old.txt"), "unverified manual edit");
  const resumed = await executeFlowGraph({ ...f.input, initialState: held.finalState, resumeReplyText: "continue" });
  expect(resumed.status).toBe("waiting_input");
  expect(f.markers()).toBe(0);
  expect(git(f.cwd, "worktree", "list")).toBe(before);
  expect(readFileSync(path.join(checkout, "old.txt"), "utf8")).toBe("unverified manual edit");
  expect(readFileSync(path.join(f.cwd, "old.txt"), "utf8")).toBe("original\n");
});

for (const mode of ["inspect", "delete", "declareDeletion", "omit", "drift", "markers", "otherDeletion", "falseDeletion"] as const) {
  test(`resolver reviews a human resolution through the real role step and handoff · ${mode}`, async () => {
    const deleted = mode === "delete" || mode === "declareDeletion";
    const f = conflict(1, deleted ? "delete" : "throw");
    const held = await executeFlowGraph(f.input);
    expect(held.status).toBe("waiting_input");
    const rt = Object.values(held.finalState.nodes).find(n => n.resolution)!;
    const dir = rt.resolution!.worktreePath, file = path.join(dir, "old.txt");
    if (deleted) unlinkSync(file);
    else if (mode !== "markers") writeFileSync(file, "resolved\n");

    // The edit predates executeRoleStep's baseline. This turn only inspects and hands off.
    let reviewed = false;
    f.input.runner.runRoleTurn = async ctx => {
      expect(ctx.cwd).toBe(dir);
      expect(ctx.beforeSnapshot!.has("old.txt")).toBe(!deleted);
      const calls = (deleted ? ["a"] : ["a", "old.txt"]).map(rel => ({
        toolName: "read", toolCallId: `read-${rel}`, timestamp: new Date().toISOString(),
        isError: false, touchedPaths: [rel], outputSnippet: readFileSync(path.join(dir, rel), "utf8"),
      }));
      const explicitDeletion = mode === "declareDeletion" || mode === "falseDeletion" || mode === "otherDeletion";
      const envelope = createAndVerifyHandoff({
        store: ctx.store, role: ctx.role, cwd: dir, mandate: ctx.mandate, stageId: ctx.stageId, nodeId: ctx.nodeId,
        toTarget: ctx.toTarget, verdict: "ready", summary: "Checked the manual resolution", observedCalls: calls,
        baselineSnapshot: ctx.beforeSnapshot, resolutionConflicts: ctx.resolutionConflicts,
        artifactPaths: mode === "omit" || explicitDeletion ? ["a"] : ["a", "old.txt"],
        ...(explicitDeletion ? { deletedFiles: [mode === "otherDeletion" ? "unrelated" : "old.txt"] } : {}),
      });
      expect(envelope.artifacts.find(a => a.path === "a")?.role).toBe("inspected");
      if (deleted) expect(envelope.deletedFiles).toEqual(["old.txt"]);
      else if (mode !== "omit") expect(envelope.artifacts.find(a => a.path === "old.txt")?.role).toBe("inspected");
      reviewed = true;
      if (mode === "drift") writeFileSync(file, "changed after review\n");
      return { envelope, observedCalls: calls, assistantText: envelope.summary, usage: null };
    };
    const resumed = await executeFlowGraph({
      ...f.input, initialState: JSON.parse(JSON.stringify(held.finalState)), resumeReplyText: "Please review the manual resolution",
    });
    if (mode !== "inspect" && !deleted) {
      expect(resumed.status, resumed.reason).toBe("waiting_input");
      expect(resumed.finalState.nodes["verify-gate"]!.attempt).toBe(0);
      expect(readFileSync(path.join(f.cwd, "old.txt"), "utf8")).toBe("original\n");
      expect(resumed.reason).toMatch({
        omit: /report|missing/i, drift: /drift/i, markers: /marker|invalid patch/i,
        otherDeletion: /outside|conflict/i, falseDeletion: /exists|present/i,
      }[mode]);
      return;
    }
    expect(resumed.status, resumed.reason).toBe("completed");
    expect(reviewed).toBe(true);
    const receipt = Object.values(resumed.finalState.nodes).find(node => node.resolution)!.lastHandoff!;
    expect(receipt.artifacts.every(artifact => artifact.role === "inspected")).toBe(true);
    expect(f.store.getHandoff(receipt.id)?.artifacts).toEqual(receipt.artifacts);
    expect(resumed.finalState.nodes["verify-gate"]!.lastGateEvidence?.testedCommitSha).toBe(resumed.mergedCommitSha!);
    const expected = collectDeliveryExpectations(resumed.finalState);
    if (deleted) {
      expect(expected.expectedDeleted.has("old.txt")).toBe(true);
      expect(existsSync(path.join(f.cwd, "old.txt"))).toBe(false);
    } else {
      expect(expected.expectedArtifacts.has("old.txt")).toBe(true);
      expect(readFileSync(path.join(f.cwd, "old.txt"), "utf8")).toBe("resolved\n");
    }
  }, 15_000);
}
