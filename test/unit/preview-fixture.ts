import { expect } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { planFlowChanges } from "../../src/flow/flow-changes.ts";
import { buildFlowGraphSnapshot } from "../../src/flow/machine.ts";
import { compileFanOutJoin } from "../../src/flow/graph.ts";
import { dev, fixture, git } from "./delivery-graph-fixture.ts";

export async function preview() {
  const spec = compileFanOutJoin({
    goal: "preview", merge: { landingMode: "branch_preview" },
    shards: ["old.txt", "new.txt"].map((file, i) => ({
      id: i ? "add" : "edit", role: dev.id, workspace: "worktree" as const, brief: file, writableScope: [file],
    })),
    gate: { command: "test -s old.txt && test -s new.txt" },
  });
  const f = fixture((cwd, id) => {
    const file = id === "add" ? "new.txt" : "old.txt";
    writeFileSync(path.join(cwd, file), "reviewed\n");
    return [file];
  }, spec);
  // HEAD, staging, pre-run disk and preview must all remain distinguishable.
  writeFileSync(path.join(f.cwd, "old.txt"), "staged\n");
  git(f.cwd, "add", "old.txt");
  writeFileSync(path.join(f.cwd, "old.txt"), "dirty before launch\n");
  const result = await executeFlowGraph(f.input);
  expect(result.status, result.reason).toBe("completed");
  const state = result.finalState;
  const cp = f.store.getFlowCheckpoint(f.flowId)!;
  f.store.saveFlowCheckpoint({
    ...cp, status: "completed", machineStateJson: JSON.stringify(state),
    snapshotJson: JSON.stringify({ graphSnapshot: buildFlowGraphSnapshot(state) }),
  });
  const reopen = () => planFlowChanges(f.cwd, f.flowId, f.store.getFlowCheckpoint(f.flowId));
  return { ...f, state, reopen, cp: f.store.getFlowCheckpoint(f.flowId)! };
}
