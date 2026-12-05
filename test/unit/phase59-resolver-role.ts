import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { RoleSpec } from "../../src/core/types.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { applyLivePatchOnState } from "../../src/flow/executor-gate.ts";
import { compileFanOutJoin, validateFlowGraph } from "../../src/flow/graph.ts";
import { createInitialFlowState } from "../../src/flow/machine.ts";
import { clearDeliveryFixtures, dev as writer, fixture } from "./delivery-graph-fixture.ts";

afterEach(clearDeliveryFixtures);

const worker = { ...writer, id: "worker" };
const dev = { ...writer, id: "dev" };
const roster = (...roles: RoleSpec[]) => new Map([writer, ...roles].map(r => [r.id, r]));
const competing = (resolverRoleId?: string) => compileFanOutJoin({
  goal: "Resolve the conflict",
  shards: ["left", "right"].map(id => ({ id, role: writer.id, brief: id, workspace: "worktree" })),
  merge: { conflictPolicy: "spawn_resolver", resolverRoleId },
  policies: { maxRepairRounds: 1 },
});

test("resolverRoleId rejects unknown, empty, internal and read-only roles at graph validation", () => {
  const roles = roster(dev, { ...worker, id: "private", internal: true }, { ...worker, id: "reader", permissions: { writable: [] } });
  for (const id of ["unknown", "", "private", "reader"]) {
    const result = validateFlowGraph({ spec: competing(id), roles });
    expect(result.ok, id).toBe(false);
    expect(result.issues.some(i => i.nodeId === "merge" && i.message.includes("resolverRoleId"))).toBe(true);
  }
  expect(validateFlowGraph({ spec: competing(writer.id), roles }).ok).toBe(true);
});

test("resolver defaults are pinned per merge and explicit choices survive normalization", () => {
  const spec = competing();
  const pick = (roles: Map<string, RoleSpec>, graph = spec) =>
    validateFlowGraph({ spec: graph, roles }).normalizedSpec!.nodes.find(n => n.kind === "merge")!.merge!.resolverRoleId;
  expect(pick(roster(dev, worker))).toBe("dev");
  expect(pick(roster(worker))).toBe("worker");
  expect(pick(roster({ ...dev, permissions: { writable: [] } }, worker))).toBe("worker");
  expect(pick(roster(worker, dev), competing(writer.id))).toBe(writer.id);
  expect(pick(roster())).toBeUndefined();
  expect(spec.nodes.find(n => n.kind === "merge")!.merge!.resolverRoleId).toBeUndefined();
});

test("spawn_resolver runs worker on a real conflict when dev is absent", async () => {
  const f = fixture((cwd, id) => {
    const file = path.join(cwd, "old.txt");
    const solving = id !== "left" && id !== "right";
    if (solving) expect(readFileSync(file, "utf8")).toContain("<<<<<<<");
    writeFileSync(file, solving ? "resolved\n" : id + "\n");
    return ["old.txt"];
  }, competing());
  const roles = roster(worker);
  const validation = validateFlowGraph({ spec: f.input.spec, roles });
  const result = await executeFlowGraph({ ...f.input, roles, validation });
  expect(result.status, result.reason).toBe("completed");
  const resolver = result.finalState.spec.nodes.find(n => result.finalState.nodes[n.id]?.resolution);
  expect(resolver?.role).toBe("worker");
  expect(result.finalState.roleSnapshots?.worker?.id).toBe("worker");
  expect(readFileSync(path.join(f.cwd, "old.txt"), "utf8")).toBe("resolved\n");
}, 15_000);

test("a local patch can snapshot the parent catalog worker when the assigned roles omit both defaults", () => {
  const f = fixture(() => []);
  const nowIso = new Date().toISOString();
  const state = createInitialFlowState({
    ...f.input, mandateId: f.input.mandate.id, nowIso, roleSnapshots: { writer },
  });
  state.status = "running";
  const result = applyLivePatchOnState({
    state, flowId: f.flowId, cwd: f.cwd, nowIso, isGitRepo: true,
    baseRoles: roster(worker), patchRoles: roster(), isRoleReadOnly: () => false,
    parkedNodeIds: new Set(state.nodeOrder), patch: { addNodes: competing().nodes },
  });
  expect(result.result.patched, JSON.stringify(result.result)).toBe(true);
  expect(result.nextState!.roleSnapshots?.worker?.id).toBe("worker");
});

test("new explicit resolver assignments cannot use a retired role left in the checkpoint", () => {
  const f = fixture(() => []);
  const nowIso = new Date().toISOString();
  const state = createInitialFlowState({
    ...f.input, mandateId: f.input.mandate.id, nowIso, roleSnapshots: { writer, worker },
  });
  state.status = "running";
  const result = applyLivePatchOnState({
    state, flowId: f.flowId, cwd: f.cwd, nowIso, isGitRepo: true,
    baseRoles: roster(worker), patchRoles: roster(), isRoleReadOnly: () => false,
    patch: { addNodes: competing(worker.id).nodes },
  });
  expect(result.result.patched).toBe(false);
  expect(result.result.error).toContain("resolverRoleId");
});
