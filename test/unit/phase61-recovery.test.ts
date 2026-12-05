import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FlowMachineState } from "../../src/core/graph-types.ts";
import { TurnTracker } from "../../src/core/policy.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { mutateMachineStateForInterrupt } from "../../src/core/store-schema.ts";
import type { ObservedToolCall } from "../../src/core/types.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { planFlowChanges } from "../../src/flow/flow-changes.ts";
import { compileFanOutJoin } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { assertResolutionReads } from "../../src/flow/merge-handoff.ts";
import { cleanupCancelledFlow } from "../../src/flow/worktree.ts";
import { clearDeliveryFixtures, dev as writer, fixture, git } from "./delivery-graph-fixture.ts";
import { changedFiles } from "./delivery-fixtures.ts";

afterEach(clearDeliveryFixtures);
const graph = () => compileFanOutJoin({
  goal: "review", policies: { maxRepairRounds: 1, maxConcurrency: 1 },
  shards: ["a", "b"].map(id => ({ id, role: writer.id, brief: id, workspace: "worktree" })),
  merge: { conflictPolicy: "spawn_resolver" },
});
const pending = (s: FlowMachineState) => Object.values(s.nodes).find(n => n.resolution)!.resolution!;

async function conflict(attributes = "", unrelated = false) {
  const spec = graph();
  spec.nodes.find(n => n.merge)!.merge!.resolverRoleId = writer.id;
  const f = fixture((dir, id) => {
    if (!["a", "b"].includes(id)) throw new Error("request human review");
    writeFileSync(join(dir, "old.txt"), id + "\n");
    writeFileSync(join(dir, id), id);
    return ["old.txt", id];
  }, spec);
  if (attributes) {
    writeFileSync(join(f.cwd, ".gitattributes"), "old.txt " + attributes + "\n");
    git(f.cwd, "add", ".gitattributes");
    git(f.cwd, "commit", "-qm", "attributes");
  }
  const held = (await executeFlowGraph(f.input)).finalState;
  expect(held.status).toBe("waiting_input");
  const dir = pending(held).worktreePath, file = join(dir, "old.txt");
  let turns = 0;
  f.input.runner.runRoleTurn = async ctx => {
    turns++;
    const rel = unrelated ? "a" : "old.txt";
    const calls = [{
      toolName: "read", toolCallId: "r", timestamp: new Date().toISOString(), isError: false, stageId: ctx.stageId,
      touchedPaths: [rel], outputSnippet: readFileSync(join(dir, rel), "utf8"),
    }];
    const envelope = createAndVerifyHandoff({
      store: ctx.store, role: ctx.role, cwd: dir, mandate: ctx.mandate, stageId: ctx.stageId, nodeId: ctx.nodeId, toTarget: ctx.toTarget,
      verdict: "ready", summary: "reviewed", observedCalls: calls, baselineSnapshot: ctx.beforeSnapshot,
      resolutionConflicts: ctx.resolutionConflicts, artifactPaths: ["old.txt"],
    });
    return { envelope, observedCalls: calls, assistantText: "reviewed", usage: null };
  };
  const resume = (s = held) => executeFlowGraph({ ...f.input, initialState: structuredClone(s), resumeReplyText: "Please review" });
  return { ...f, file, dir, held, resume, turns: () => turns };
}

for (const attr of ["diff", "-diff", "-diff conflict-marker-size=11"]) test("reject actual Git markers despite attributes " + attr, async () => {
  const f = await conflict(attr);
  expect(readFileSync(f.file, "utf8")).toContain(attr.includes("11") ? "<<<<<<<<<<< HEAD" : "<<<<<<< HEAD");
  // Change local attributes after capture. Existing fences still have the original width.
  writeFileSync(join(f.cwd, ".git/info/attributes"), "old.txt -diff conflict-marker-size=4\n");
  const result = await f.resume();
  expect(result.status).toBe("waiting_input");
  expect(result.reason).toContain("marker");
  expect(readFileSync(join(f.cwd, "old.txt"), "utf8")).toBe("original\n");
}, 15_000);

test("a binary human fix cannot be approved as text", async () => {
  const f = await conflict("-diff");
  writeFileSync(f.file, "opaque\0data");
  expect((await f.resume()).reason).toContain("binary");
}, 15_000);

test("reading another file does not verify the human fix", async () => {
  const f = await conflict("", true);
  writeFileSync(f.file, "resolved\n");
  const result = await f.resume();
  expect(result.status).toBe("waiting_input");
  expect(result.reason).toContain("must read");
}, 15_000);

test("only current successful full reads attest inspected conflict files", () => {
  const f = fixture(() => []);
  const artifacts = changedFiles(f.cwd, "old.txt").map(a => ({ ...a, role: "inspected" as const }));
  const call: ObservedToolCall = {
    toolName: "read", toolCallId: "r", timestamp: "", isError: false, stageId: "s", touchedPaths: ["old.txt"],
    readDigests: { "old.txt": artifacts[0]!.sha256 },
  };
  const verify = (patch: Partial<ObservedToolCall>) => assertResolutionReads(["old.txt"], artifacts, [{ ...call, ...patch }], "s");
  verify({});
  const tracker = new TurnTracker();
  tracker.beginTurn(f.cwd, false);
  const args = { path: "old.txt" };
  const replay = tracker.recordToolExecutionEnd(f.cwd, { toolName: "read", toolCallId: "replay", args });
  expect(() => verify(replay)).toThrow("must read");
  tracker.recordToolExecutionStart("read", args, "partial");
  const partial = tracker.recordToolExecutionEnd(f.cwd, { toolName: "read", toolCallId: "partial", args, output: "part", details: { truncated: true } });
  expect(() => verify(partial)).toThrow("must read");
  for (const patch of [
    { isError: true }, { truncated: true }, { stageId: "old" }, { touchedPaths: ["other"] },
    { readDigests: { "old.txt": "stale" } }, { readDigests: undefined, outputSnippet: "partial" },
  ]) expect(() => verify(patch)).toThrow("must read");
  assertResolutionReads(["elsewhere"], artifacts, [], "s");
});

test("temporary ref failure preserves both parents and review for publication retry", async () => {
  const f = await conflict();
  writeFileSync(f.file, "resolved\n");
  const refs = join(f.cwd, ".git/refs/omp-enhance/test-delivery/nodes");
  renameSync(refs, refs + "-saved");
  writeFileSync(refs, "obstruction");
  const result = await f.resume();
  expect(result.status).toBe("waiting_input");
  const receipt = pending(result.finalState);
  expect(receipt.publication).toBeDefined();
  expect(git(f.dir, "rev-parse", "HEAD")).toBe(receipt.head);
  expect(git(f.dir, "rev-parse", "MERGE_HEAD")).toBe(receipt.other);
  unlinkSync(refs);
  renameSync(refs + "-saved", refs);
  const done = await f.resume(result.finalState);
  expect(done.status, done.reason).toBe("completed");
  expect(f.turns()).toBe(1);
}, 20_000);

for (const fault of ["before commit", "after ref", "foreign ref", "changed tree"]) test("recover interrupted publication · " + fault, async () => {
  const f = await conflict();
  writeFileSync(f.file, "resolved\n");
  const publish = f.manager.publishResolution!;
  let checkpoint = "", published = "", ref = "";
  f.input.onStateChange = (state, opts) => {
    if (!checkpoint && opts?.strictPersist && pending(state).publication) checkpoint = JSON.stringify(state);
  };
  f.manager.publishResolution = (...args) => {
    expect(checkpoint).toBeTruthy();
    if (fault !== "before commit") {
      const result = publish(...args);
      published = result.candidateCommitSha; ref = result.commitRef;
    }
    throw new Error("injected publication interruption");
  };
  expect((await f.resume()).status).toBe("waiting_input");
  f.manager.publishResolution = publish;
  const state = JSON.parse(mutateMachineStateForInterrupt(checkpoint, new Date().toISOString())!) as FlowMachineState;
  const receipt = pending(state);
  if (fault === "foreign ref") git(f.cwd, "update-ref", ref, receipt.head);
  if (fault === "changed tree") writeFileSync(f.file, "different\n");
  const result = await f.resume(state);
  expect(f.turns()).toBe(1);
  if (fault === "foreign ref" || fault === "changed tree") {
    expect(result.status).toBe("waiting_input");
    expect(readFileSync(join(f.cwd, "old.txt"), "utf8")).toBe("original\n");
    if (fault === "foreign ref") expect(git(f.cwd, "rev-parse", ref)).toBe(receipt.head);
    else expect(pending(result.finalState).publication).toBeUndefined();
  } else {
    expect(result.status, result.reason).toBe("completed");
    const oid = Object.values(result.finalState.nodes).find(n => n.resolution)!.commitSha!;
    if (published) expect(oid).toBe(published);
    expect(git(f.cwd, "show", "-s", "--format=%T %P", oid)).toBe([receipt.publication!.tree, receipt.head, receipt.other].join(" "));
  }
}, 20_000);

async function suspended(fail = false) {
  const spec = graph();
  spec.nodes.find(n => n.id === "b")!.maxAttempts = 1;
  const f = fixture((dir, id) => {
    const file = id === "a" ? "old.txt" : "new.txt";
    writeFileSync(join(dir, file), "reviewed\n");
    return [file];
  }, spec);
  const run = f.input.runner.runRoleTurn;
  let first = true;
  f.input.runner.runRoleTurn = async ctx => {
    const result = await run(ctx);
    if (ctx.nodeId === "b" && first) {
      first = false;
      if (fail) throw new Error("temporary failure");
      result.envelope!.verdict = "blocked";
      f.store.saveHandoff(result.envelope!);
    }
    return result;
  };
  const state = (await executeFlowGraph(f.input)).finalState;
  expect(state.nodes.a!.status).toBe("succeeded");
  const checkpoint = { ...f.store.getFlowCheckpoint(f.flowId)!, status: "blocked" as const, machineStateJson: JSON.stringify(state) };
  return { ...f, state, checkpoint };
}

for (const mode of ["blocked", "failed", "interrupted"] as const) test("recoverable outcome retains upstream Git inputs · " + mode, async () => {
  const f = await suspended(mode === "failed");
  if (mode === "interrupted") {
    f.state.status = "running"; f.state.nodes.b!.status = "running";
    f.state = JSON.parse(mutateMachineStateForInterrupt(JSON.stringify(f.state), new Date().toISOString())!);
  }
  expect(f.state.status, f.state.reason).toBe(mode);
  const path = f.state.nodes.a!.worktreePath!;
  expect(existsSync(path)).toBe(true);
  expect(planFlowChanges(f.cwd, f.flowId, f.checkpoint).diff()).toContain("old.txt");
  const done = await executeFlowGraph({ ...f.input, initialState: f.state });
  expect(done.status, done.reason).toBe("completed");
  expect(f.calls).toEqual(["a", "b", "b"]);
  expect(existsSync(path)).toBe(false);
  expect(git(f.cwd, "for-each-ref", "refs/omp-enhance/")).toBe("");
}, 15_000);

test("missing legacy dependencies invalidate descendants and disclose rerun cost before dispatch", async () => {
  const f = await suspended();
  await f.manager.cleanupFlowWorktrees(f.cwd, f.flowId);
  const result = await executeFlowGraph({ ...f.input, initialState: f.state });
  expect(result.status).toBe("blocked");
  expect(result.reason).toContain("费用");
  expect(result.reason).toContain("merge");
  expect(result.finalState.nodes.a!.status).toBe("pending");
  expect(result.finalState.nodes.a!.commitRef).toBeNull();
  expect(f.calls).toEqual(["a", "b"]);
  const done = await executeFlowGraph({ ...f.input, initialState: result.finalState });
  expect(done.status, done.reason).toBe("completed");
  expect(f.calls).toEqual(["a", "b", "a", "b"]);
}, 15_000);

test("offline discard requires version and ownership, excludes concurrent restart during GC", async () => {
  const f = await suspended();
  const path = f.state.nodes.a!.worktreePath!;
  const saved = f.store.saveFlowCheckpoint(f.checkpoint)!;
  if (saved.settledEventKey) f.store.markFlowSettlementDelivered(saved.flowId, saved.settledEventKey);
  for (let i = 0; i < 55; i++) {
    const old = f.store.saveFlowCheckpoint({ ...f.checkpoint, flowId: "archive-" + i, status: "completed", machineStateJson: null })!;
    f.store.markFlowSettlementDelivered(old.flowId, old.settledEventKey!);
  }
  expect(f.store.getFlowCheckpoint("archive-0")).toBeNull();
  expect(f.store.getFlowCheckpoint(f.flowId)?.stateVersion).toBe(saved.stateVersion);
  const guard = { expectedStateVersion: saved.stateVersion, expectedStatus: "blocked" };
  const peer = new EnhanceStore(join(f.cwd, ".omp-enhance", "state.sqlite"));
  try {
    expect(peer.cancelFlowCheckpoint(f.flowId, undefined, { ...guard, expectedStateVersion: -1 }).cancelled).toBe(false);
    const lease = peer.acquireScopedFlowLease(f.flowId, "write_worktree");
    expect(f.store.cancelFlowCheckpoint(f.flowId).cancelled).toBe(false);
    peer.releaseProjectFlowLease(f.flowId, lease.leaseToken);
    const latest = peer.getFlowCheckpoint(f.flowId)!;
    let guarded = false;
    const tx = f.store.cancelFlowCheckpoint(f.flowId, undefined, { ...guard, expectedStateVersion: latest.stateVersion }, cp => {
      expect(peer.getFlowCheckpoint(f.flowId)!.status).toBe("cancelled");
      expect(() => peer.acquireProjectFlowLease(f.flowId)).toThrow("cleanup");
      expect(() => peer.acquireScopedFlowLease(f.flowId, "write_worktree")).toThrow("cleanup");
      guarded = true;
      cleanupCancelledFlow(f.cwd, cp);
    });
    expect(tx.cancelled, tx.reason).toBe(true);
    expect(guarded, tx.reason).toBe(true);
    expect(existsSync(path), tx.reason).toBe(false);
    expect(git(f.cwd, "for-each-ref", "refs/omp-enhance/")).toBe("");
    const next = peer.acquireProjectFlowLease(f.flowId);
    peer.releaseProjectFlowLease(f.flowId, next.leaseToken);
  } finally { peer.close(); }
}, 15_000);
