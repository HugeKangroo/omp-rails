import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { executeFlowGraph, type LivePatchHandler } from "../../src/flow/executor.ts";
import { compileFanOutJoin, compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { clearDeliveryFixtures, dev as writer, fixture } from "./delivery-graph-fixture.ts";

afterEach(clearDeliveryFixtures);
const graph = () => compileFanOutJoin({
  goal: "review", policies: { maxRepairRounds: 1, maxConcurrency: 1 },
  shards: ["a", "b"].map(id => ({ id, role: writer.id, brief: id, workspace: "worktree" })),
  merge: { conflictPolicy: "spawn_resolver" },
});

for (const mode of ["removed", "narrowed", "manual"]) test("live patch pins only authorized resolver · " + mode, async () => {
  const dev = { ...writer, id: "dev" }, worker = { ...writer, id: "worker", permissions: { ...writer.permissions, tools: ["write"] } };
  const original = new Map([[writer.id, writer], [dev.id, dev], [worker.id, worker]]);
  const live = new Map([[writer.id, writer]]);
  if (mode === "removed") live.set(worker.id, worker);
  if (mode === "narrowed") live.set(dev.id, { ...dev, permissions: worker.permissions });
  const spec = compileLinearChain([dev], "active task", { maxRepairRounds: 1 });
  const first = spec.nodes[0]!.id;
  const f = fixture((cwd, id) => {
    if (id === first) return [];
    writeFileSync(join(cwd, "old.txt"), ["a", "b"].includes(id) ? id + "\n" : "resolved\n");
    return ["old.txt"];
  });
  const addNodes = graph().nodes;
  for (const node of addNodes) if (!node.dependsOn.length) node.dependsOn = [first];
  let patch: LivePatchHandler | null = null, accepted = false;
  const used: string[] = [];
  const run = f.input.runner.runRoleTurn;
  f.input.runner.runRoleTurn = async ctx => {
    if (ctx.nodeId === first) accepted = (await patch!({ addNodes }, live)).patched;
    if (ctx.nodeId?.startsWith("resolve-merge")) {
      used.push(ctx.role.id);
      expect(ctx.role.permissions.tools).toEqual(["write"]);
    }
    const result = await run(ctx);
    result.envelope!.fromRole = ctx.role.id;
    ctx.store.saveHandoff(result.envelope!);
    return result;
  };
  const result = await executeFlowGraph({
    ...f.input, spec, roles: original, validation: validateFlowGraph({ spec, roles: original, isGitRepo: true }),
    registerLivePatchHandler: h => { patch = h; },
  });
  expect(accepted).toBe(mode !== "narrowed");
  expect(used).toEqual(mode === "removed" ? ["worker"] : []);
  expect(result.finalState.roleSnapshots?.dev?.permissions.tools).toEqual(writer.permissions.tools);
  if (mode === "manual") expect(result.status).toBe("waiting_input");
  if (mode === "removed") expect(result.status, result.reason).toBe("completed");
}, 20_000);
