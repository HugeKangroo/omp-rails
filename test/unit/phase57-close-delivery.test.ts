import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { FlowMachineState } from "../../src/core/graph-types.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { compileFanOutJoin } from "../../src/flow/graph.ts";
import { clearDeliveryFixtures, dev, fixture, git } from "./delivery-graph-fixture.ts";

afterEach(clearDeliveryFixtures);

const parallel = () => compileFanOutJoin({
  goal: "Deliver two files", merge: { landingMode: "apply" },
  shards: ["a", "b"].map(id => ({ id, role: dev.id, brief: id, workspace: "worktree", writableScope: [id] })),
  gate: { command: "test -f a && test -f b" },
});
const write = (dir: string, id: string, text = id) => {
  writeFileSync(path.join(dir, id), text);
  return [id];
};

test("a fresh allocation at the same base cannot inherit uncommitted work from an obsolete attempt", async () => {
  const { manager, cwd, flowId } = fixture(write);
  const args = { cwd, flowId, nodeId: "worker" };
  const first = await manager.prepareNodeWorktree(args);
  write(first.worktreePath, "dirty");
  const second = await manager.prepareNodeWorktree(args);
  expect(second.baseRef).toBe(first.baseRef);
  expect(second.worktreePath).not.toBe(first.worktreePath);
  expect(existsSync(path.join(second.worktreePath, "dirty"))).toBe(false);
  expect(existsSync(path.join(first.worktreePath, "dirty"))).toBe(true);
});

for (const target of ["a", "after-merge"]) {
  test(`gate repair of ${target} runs against valid ancestors without the obsolete checkout or candidate`, async () => {
    const spec = parallel(), gate = spec.nodes.at(-1)!;
    if (target !== "a") {
      spec.nodes.splice(-1, 0, { id: target, role: dev.id, kind: "role", dependsOn: ["merge"], workspace: "inherit" });
      gate.dependsOn = [target];
    }
    gate.repairTargetNodeId = target;
    gate.gate = { command: `grep -q fresh ${target}`, repairTargetNodeId: target };
    const attempts: string[] = [];
    const { input, calls, cwd } = fixture((dir, id) => {
      if (id !== target) return write(dir, id);
      attempts.push(dir);
      expect(existsSync(path.join(dir, target))).toBe(false);
      if (target !== "a") expect(readFileSync(path.join(dir, "a"), "utf8")).toBe("a");
      return write(dir, target, attempts.length === 1 ? "rejected" : "fresh");
    }, spec);
    const checkpoints: FlowMachineState[] = [];
    const result = await executeFlowGraph({ ...input, onStateChange(s) { checkpoints.push(structuredClone(s)); } });
    expect(result.status, result.reason).toBe("completed");
    expect(new Set(attempts).size).toBe(2);
    expect(calls.filter(id => id === "b")).toHaveLength(1);
    const reset = checkpoints.find(s => s.repairRound && s.nodes[target]!.status === "running")!;
    expect(reset.nodes[target]!.commitRef).toBeNull();
    expect(reset.nodes[target]!.commitSha).toBeNull();
    expect(reset.nodes["verify-gate"]!.lastGateEvidence).toBeNull();
    if (target === "a") expect(reset.pendingLanding).toBeUndefined();
    else expect(reset.pendingLanding?.candidateCommitSha).toBe(reset.nodes.merge!.commitSha!);
    expect(readFileSync(path.join(cwd, target), "utf8")).toBe("fresh");
    expect(result.finalState.nodes["verify-gate"]!.lastGateEvidence?.testedCommitSha).toBe(result.mergedCommitSha!);
  }, 20_000);
}

for (const revise of [false, true]) {
  test(`late parallel hold ${revise ? "reconciles the revised mandate" : "keeps its pinned SHA"}`, async () => {
    let text = "first";
    const { input, calls, cwd, store, flowId } = fixture((dir, id) => write(dir, id, text), parallel());
    const held = await executeFlowGraph({ ...input, onStateChange(s) {
      if (s.pendingLanding && s.nodes["verify-gate"]?.status === "succeeded" && s.status === "running") {
        store.recordPendingFlowInput({ flowId, inputId: "late", sessionId: "test", text: "pause" });
      }
    } });
    expect(held.status, held.reason).toBe("interrupted");
    const first = held.finalState.pendingLanding!.candidateCommitSha;
    expect(existsSync(path.join(cwd, "a"))).toBe(false);
    if (revise) store.reviseMandate({ mandateId: input.mandate.id, goal: "Rebuild both files" });
    store.resolvePendingFlowInput(flowId, { inputId: "late", status: "resolved" });
    text = "second";
    const resumed = await executeFlowGraph({ ...input, initialState: structuredClone(held.finalState) });
    expect(resumed.status, resumed.reason).toBe("completed");
    expect(calls).toHaveLength(revise ? 4 : 2);
    expect(resumed.mergedCommitSha === first).toBe(!revise);
    for (const id of ["a", "b"]) expect(readFileSync(path.join(cwd, id), "utf8")).toBe(revise ? "second" : "first");
    const revision = store.getMandate(input.mandate.id)!.rev;
    expect(resumed.finalState.nodes.merge!.lastHandoff!.mandateRev).toBe(revision);
    expect(resumed.finalState.nodes["verify-gate"]!.lastGateEvidence?.testedCommitSha).toBe(resumed.mergedCommitSha!);
  }, 20_000);
}

for (const mode of ["solo", "parallel"]) {
  test(`cancellation at final publication persists and cleans ${mode} delivery`, async () => {
    const { input, cwd, manager, store, flowId } = fixture(write, mode === "parallel" ? parallel() : undefined);
    const abort = new AbortController(), checkout = manager.withCommitWorktree!.bind(manager);
    manager.withCommitWorktree = async (args, fn) => {
      const result = await checkout(args, fn);
      if (args.nodeId === "final-check") abort.abort();
      return result;
    };
    const cp = store.getFlowCheckpoint(flowId)!;
    const result = await executeFlowGraph({ ...input, signal: abort.signal, onStateChange(s) {
      store.saveFlowCheckpoint({ ...cp, status: s.status, machineStateJson: JSON.stringify(s) });
    } });
    expect(result.status).toBe("cancelled");
    const saved = store.getFlowCheckpoint(flowId)!;
    expect(saved.status).toBe("cancelled");
    const state = JSON.parse(saved.machineStateJson!) as FlowMachineState;
    expect(state.endedAt).toBeTruthy();
    expect(state.pendingLanding).toBeUndefined();
    expect(Object.values(state.nodes).every(rt => !rt.worktreePath)).toBe(true);
    expect(store.listFlowBoardEvents(flowId).some(e => e.kind === "done" && e.text.includes("[cancelled]"))).toBe(true);
    expect(store.getMandate(input.mandate.id)?.status).not.toBe("completed");
    expect(git(cwd, "for-each-ref", "refs/omp-enhance", "refs/omp-enhance-bases", "refs/omp-enhance-undo", "refs/heads/omp-enhance")).toBe("");
    expect(git(cwd, "worktree", "list").split("\n")).toHaveLength(1);
    expect(existsSync(path.join(cwd, mode === "parallel" ? "a" : "writer-1"))).toBe(false);
  }, 20_000);
}

test("a repaired phase forks the retained group ancestor and drops the rejected phase bytes", async () => {
  const spec = parallel(), [first, second, , gate] = spec.nodes;
  first!.worktreeGroup = second!.worktreeGroup = "shared";
  second!.dependsOn = ["a"];
  gate!.repairTargetNodeId = "b";
  gate!.gate = { command: "grep -q fresh b", repairTargetNodeId: "b" };
  const dirs: string[] = [];
  const { input, cwd, calls } = fixture((dir, id) => {
    dirs.push(dir);
    if (id === "a") return write(dir, id);
    expect(readFileSync(path.join(dir, "a"), "utf8")).toBe("a");
    expect(existsSync(path.join(dir, "b"))).toBe(false);
    return write(dir, id, dirs.length === 2 ? "rejected" : "fresh");
  }, spec);
  const result = await executeFlowGraph(input);
  expect(result.status, result.reason).toBe("completed");
  expect(calls).toEqual(["a", "b", "b"]);
  expect(dirs[0]).toBe(dirs[1]!);
  expect(dirs[2]).not.toBe(dirs[1]!);
  expect(readFileSync(path.join(cwd, "b"), "utf8")).toBe("fresh");
}, 20_000);

test("a cancelled resume retires an already held candidate without dispatching again", async () => {
  const { input, store, cwd, flowId, calls } = fixture(write);
  const held = await executeFlowGraph({ ...input, onStateChange(s) {
    if (s.pendingLanding && s.status === "running") {
      store.recordPendingFlowInput({ flowId, inputId: "late", sessionId: "test", text: "pause" });
    }
  } });
  expect(held.status).toBe("interrupted");
  const updates: string[] = [];
  const cancelled = await executeFlowGraph({
    ...input, initialState: held.finalState, signal: AbortSignal.abort(),
    onStateChange(s, opts) { if (opts?.strictPersist) updates.push(s.status); },
  });
  expect(cancelled.status).toBe("cancelled");
  expect(updates.at(-1)).toBe("cancelled");
  expect(cancelled.finalState.pendingLanding).toBeUndefined();
  expect(cancelled.finalState.pendingInputHeld).toBe(false);
  expect(calls).toHaveLength(1);
  expect(git(cwd, "for-each-ref", "refs/omp-enhance", "refs/omp-enhance-bases")).toBe("");
  expect(git(cwd, "worktree", "list").split("\n")).toHaveLength(1);
  expect(store.listFlowBoardEvents(flowId).at(-1)?.text).toContain("[cancelled]");
});
