import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_FLOW_POLICIES, type FlowGraphSpec } from "../../src/core/graph-types.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { HandoffEnvelope, RoleSpec } from "../../src/core/types.ts";
import { executeFlowGraph, type ExecuteFlowGraphInput } from "../../src/flow/executor.ts";
import { validateFlowGraph } from "../../src/flow/graph.ts";
import { createInitialFlowState } from "../../src/flow/machine.ts";
import { createWorkPackageCoordinator } from "../../src/flow/work-packages.ts";
import { createGitWorktreeManager } from "../../src/flow/worktree.ts";
import { changedFiles } from "./delivery-fixtures.ts";

const writer: RoleSpec = {
  id: "writer", name: "Writer", description: "Write", source: "builtin", filePath: "writer.yaml", contentSha256: "fixture",
  model: "inherit", method: [], stance: "write",
  permissions: { tools: ["read", "write"], writable: ["**"], protected: [".git/**"] },
  exit: { requireToolEvidence: false, criteria: [] },
};
const judge: RoleSpec = {
  ...writer, id: "reviewer", stance: "read", permissions: { tools: ["read"], writable: [], protected: [".git/**"] },
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd();
const read = (cwd: string, name: string) => readFileSync(path.join(cwd, name), "utf8");
const clean: Array<() => void> = [];
afterEach(() => { while (clean.length) clean.pop()!(); });

function fixture(mixed: boolean) {
  const cwd = mkdtempSync(path.join(tmpdir(), "wave1-swarm-"));
  clean.push(() => rmSync(cwd, { recursive: true, force: true }));
  git(cwd, "init", "-q");
  git(cwd, "config", "user.name", "Fixture");
  git(cwd, "config", "user.email", "test@local");
  git(cwd, "commit", "--allow-empty", "-qm", "base");
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
  clean.push(() => store.close());
  const flowId = "swarm", mandate = store.upsertMandate({ flowId, goal: "Deliver files" });
  const roles = new Map([[writer.id, writer], [judge.id, judge]]);
  const spec: FlowGraphSpec = {
    version: 1, preset: "custom", goal: mandate.goal, deliveryNodeId: "lead",
    nodes: [{ id: "lead", kind: "role", role: writer.id, dependsOn: [], workspace: "inherit", writableScope: ["docs/**"] }],
    policies: { ...DEFAULT_FLOW_POLICIES, maxConcurrency: 4, soloBlindCritiqueMode: "off" },
  };
  if (mixed) spec.nodes.push(
    { id: "other", kind: "role", role: writer.id, dependsOn: [], workspace: "worktree", writableScope: ["other.txt"] },
    { id: "merge", kind: "merge", dependsOn: ["other"], merge: { sourceNodeIds: ["other"], landingMode: "apply" } },
  );
  const validation = validateFlowGraph({ spec, roles, isGitRepo: true });
  expect(validation.issues).toEqual([]);
  const receipt = (id: string): HandoffEnvelope => ({
    id, mandateId: mandate.id, mandateRev: mandate.rev, parentHandoffId: null, fromRole: writer.id,
    toTarget: "user", verdict: "ready", summary: "Reviewed", artifacts: [], verifiedFacts: [], openRisks: [],
    feedbackForUpstream: null, observedUsage: null, createdAt: new Date().toISOString(),
  });
  return { cwd, flowId, mandate, store, roles, spec, validation, receipt };
}

test("single and batch admission reject grandchildren before patching, including non-prefixed derived IDs", async () => {
  const f = fixture(false);
  const state = createInitialFlowState({ ...f, mandateId: f.mandate.id, roleSnapshots: { writer }, nowIso: new Date().toISOString() });
  const patches: string[] = [];
  const coord = createWorkPackageCoordinator({
    ...f, getState: () => state, isLoopEnded: () => false,
    enqueuePatch: async ({ patch }) => { patches.push(patch.addNodes![0]!.id); return { patched: false, error: "admission observed" }; },
  });
  const single = { requesterNodeId: "lead", upstreamHandoff: f.receipt("request"), targetRole: writer, brief: "write" };
  expect((await coord.delegate(single)).status).toBe("patch_rejected");
  expect(patches).toHaveLength(1);
  state.spec.nodes[0]!.spawnedByNodeId = "outer";
  expect((await coord.delegate(single)).status).toBe("depth_exceeded");
  expect((await coord.delegateBatch({ ...single, join: "all", tasks: [{ role: writer, brief: "write" }] })).status).toBe("depth_exceeded");
  expect(patches).toHaveLength(1);
});

for (const scenario of ["mixed graph", "node-only manager", "judge preview", "unreviewed parent edit"] as const) {
  test(`local batch continues in the isolated parent until final verification — ${scenario}`, async () => {
    const mixed = scenario !== "node-only manager";
    const f = fixture(mixed);
    const manager = createGitWorktreeManager();
    if (!mixed) delete manager.prepareFlowSandbox;
    const childDirs = new Set<string>();
    let continued = false;
    const result = await executeFlowGraph({
      ...f, worktreeManager: manager, propagateRunnerException: true,
      runner: { async runRoleTurn(ctx) {
        const id = ctx.nodeId!;
        const files: string[] = [];
        function write(name: string, value: string) {
          mkdirSync(path.dirname(path.join(ctx.cwd, name)), { recursive: true });
          writeFileSync(path.join(ctx.cwd, name), value);
          files.push(name);
        }
        if (id === "other") write("other.txt", "outer");
        else if (id === "lead") {
          write("docs/base.txt", "parent draft");
          const batch = await ctx.delegateSubagentBatch!({
            requesterNodeId: id, upstreamHandoff: f.receipt("fork"),
            ...(scenario === "judge preview" ? { join: "judge", judgeRole: judge } as const : { join: "all" } as const),
            tasks: ["a", "b"].map(brief => ({ role: writer, brief, isolatedWorktree: true })),
          });
          expect(batch.error).toBeUndefined();
          expect(batch.ok).toBe(true);
          expect(childDirs.size).toBe(2);
          expect(childDirs.has(ctx.cwd)).toBe(false);
          expect(existsSync(path.join(f.cwd, "docs"))).toBe(false);
          expect(existsSync(path.join(f.cwd, "other.txt"))).toBe(false);
          write("docs/result.txt", read(ctx.cwd, "docs/a.txt") + read(ctx.cwd, "docs/b.txt"));
          if (scenario === "unreviewed parent edit") writeFileSync(path.join(ctx.cwd, "docs/extra.txt"), "undeclared");
          continued = true;
        } else if (ctx.role.id === judge.id) {
          expect(read(ctx.cwd, "docs/a.txt")).toBe("a");
          expect(read(ctx.cwd, "docs/b.txt")).toBe("b");
          expect(existsSync(path.join(f.cwd, "docs"))).toBe(false);
        } else {
          childDirs.add(ctx.cwd);
          expect(read(ctx.cwd, "docs/base.txt")).toBe("parent draft");
          const nested = await ctx.delegateWorkPackage!({
            requesterNodeId: id, upstreamHandoff: f.receipt("nested"), targetRole: writer, brief: "grandchild",
          });
          expect(nested.status).toBe("depth_exceeded");
          const name = id.includes("-1-writer") ? "a" : "b";
          write(`docs/${name}.txt`, name);
        }
        const envelope = { ...f.receipt(id), fromRole: ctx.role.id, toTarget: ctx.toTarget, artifacts: changedFiles(ctx.cwd, ...files) };
        f.store.saveHandoff(envelope);
        return { envelope, observedCalls: [], assistantText: "Reviewed", usage: null };
      } },
    });
    expect(continued).toBe(true);
    expect(result.finalState.nodes["wp-1-batch-merge"]?.status).toBe("succeeded");
    if (scenario === "unreviewed parent edit") {
      expect(result.status).toBe("blocked");
      expect(result.reason).toContain("docs/extra.txt");
      expect(existsSync(path.join(f.cwd, "docs"))).toBe(false);
      expect(existsSync(path.join(f.cwd, "other.txt"))).toBe(false);
    } else if (scenario === "judge preview") {
      expect(result.reason ?? result.status).toBe("completed");
      expect(result.mergedRef).toBeTruthy();
      expect(git(f.cwd, "show", `${result.mergedRef}:docs/result.txt`)).toBe("ab");
      expect(git(f.cwd, "show", `${result.mergedRef}:other.txt`)).toBe("outer");
      expect(existsSync(path.join(f.cwd, "docs"))).toBe(false);
      expect(existsSync(path.join(f.cwd, "other.txt"))).toBe(false);
    } else {
      expect(result.reason ?? result.status).toBe("completed");
      expect(read(f.cwd, "docs/result.txt")).toBe("ab");
      expect(read(f.cwd, "docs/base.txt")).toBe("parent draft");
      expect(read(f.cwd, "docs/a.txt")).toBe("a");
      expect(read(f.cwd, "docs/b.txt")).toBe("b");
      if (mixed) expect(read(f.cwd, "other.txt")).toBe("outer");
    }
  }, 15_000);
}

test("inherit_only keeps overlapping children serial in the parent's original checkout", async () => {
  const f = fixture(false);
  f.spec.policies.workspaceStrategy = "inherit_only";
  const visited: string[] = [];
  const result = await executeFlowGraph({
    ...f, validation: validateFlowGraph({ ...f, isGitRepo: true }),
    worktreeManager: createGitWorktreeManager(), propagateRunnerException: true,
    runner: { async runRoleTurn(ctx) {
      const id = ctx.nodeId!;
      expect(ctx.cwd).toBe(f.cwd);
      const envelope = f.receipt(id);
      if (id === "lead") {
        const batch = await ctx.delegateSubagentBatch!({
          requesterNodeId: id, upstreamHandoff: f.receipt("fork"), join: "all",
          tasks: ["first", "second"].map(brief => ({ role: writer, brief })),
        });
        expect(batch.ok).toBe(true);
        expect(visited).toHaveLength(2);
        expect(read(ctx.cwd, "docs/result")).toBe("first-second");
      } else {
        mkdirSync(path.join(ctx.cwd, "docs"), { recursive: true });
        const text = visited.length ? read(ctx.cwd, "docs/result") + "-second" : "first";
        writeFileSync(path.join(ctx.cwd, "docs/result"), text);
        visited.push(id);
        envelope.artifacts = changedFiles(ctx.cwd, "docs/result");
      }
      f.store.saveHandoff(envelope);
      return { envelope, observedCalls: [], assistantText: "Reviewed", usage: null };
    } },
  });
  expect(result.status).toBe("completed");
  expect(result.finalState.spec.nodes.some(n => n.kind === "merge")).toBe(false);
});

test("an ordinary inherited writer and an independent outer merge both reach final delivery without spawning", async () => {
  const f = fixture(true);
  const result = await executeFlowGraph({
    ...f, worktreeManager: createGitWorktreeManager(), propagateRunnerException: true,
    runner: { async runRoleTurn(ctx) {
      const id = ctx.nodeId!, file = id === "lead" ? "docs/parent" : "other.txt";
      mkdirSync(path.dirname(path.join(ctx.cwd, file)), { recursive: true });
      writeFileSync(path.join(ctx.cwd, file), id);
      const envelope = { ...f.receipt(id), artifacts: changedFiles(ctx.cwd, file) };
      f.store.saveHandoff(envelope);
      return { envelope, observedCalls: [], assistantText: "Reviewed", usage: null };
    } },
  });
  expect(result.reason ?? result.status).toBe("completed");
  expect(read(f.cwd, "docs/parent")).toBe("lead");
  expect(read(f.cwd, "other.txt")).toBe("other");
});

test("the Git continuation boundary rejects both snapshot and fast-forward on main", async () => {
  const f = fixture(false), manager = createGitWorktreeManager();
  const worktreePath = f.cwd, commitSha = git(f.cwd, "rev-parse", "HEAD");
  writeFileSync(path.join(f.cwd, "user.txt"), "keep");
  await expect(manager.snapshotParkedParent!({ ...f, worktreePath })).rejects.toThrow("detached checkout");
  expect(() => manager.advanceParkedParent!({ ...f, worktreePath, commitSha })).toThrow("detached checkout");
  expect(git(f.cwd, "rev-parse", "HEAD")).toBe(commitSha);
  expect(git(f.cwd, "diff", "--cached", "--name-only")).toBe("");
  expect(read(f.cwd, "user.txt")).toBe("keep");
});

for (const mixed of [false, true]) {
  test(`resuming a revised held batch retires its receipts and assigns a fresh parent checkout (mixed=${mixed})`, async () => {
    const f = fixture(mixed), manager = createGitWorktreeManager();
    if (!mixed) delete manager.prepareFlowSandbox;
    f.store.saveFlowCheckpoint({
      flowId: f.flowId, mandateId: f.mandate.id, goal: f.spec.goal, cwd: f.cwd, roleChain: ["writer"], status: "running",
      currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 2, snapshotJson: "{}", updatedAt: new Date().toISOString(),
    });
    const parents: string[] = [];
    const runner: ExecuteFlowGraphInput["runner"] = { async runRoleTurn(ctx) {
      const rev = ctx.mandate.rev, id = ctx.nodeId!;
      const envelope = { ...f.receipt(`${id}-${rev}`), mandateRev: rev };
      if (id === "lead") {
        parents.push(ctx.cwd);
        expect(existsSync(path.join(ctx.cwd, "docs/stale"))).toBe(false);
        if (rev === 1) {
          const batch = await ctx.delegateSubagentBatch!({
            requesterNodeId: id, upstreamHandoff: f.receipt("fork"), join: "all",
            tasks: ["first", "second"].map(brief => ({ role: writer, brief })),
          });
          expect(batch.ok).toBe(true);
        }
      }
      const file = id === "other" ? "other.txt" : `docs/${id}`;
      mkdirSync(path.dirname(path.join(ctx.cwd, file)), { recursive: true });
      writeFileSync(path.join(ctx.cwd, file), String(rev));
      envelope.artifacts = changedFiles(ctx.cwd, file);
      f.store.saveHandoff(envelope);
      return { envelope, observedCalls: [], assistantText: "Reviewed", usage: null };
    } };
    const input = { ...f, worktreeManager: manager, runner, propagateRunnerException: true };
    const held = await executeFlowGraph({ ...input, onStateChange(s) {
      if (s.pendingLanding && s.nodes.lead?.status === "succeeded" && s.status === "running") {
        f.store.recordPendingFlowInput({ flowId: f.flowId, inputId: "late", sessionId: "test", text: "hold" });
      }
    } });
    expect(held.status, held.reason).toBe("interrupted");
    writeFileSync(path.join(parents[0]!, "docs/stale"), "discarded");
    f.store.reviseMandate({ mandateId: f.mandate.id, goal: "Rebuild without local branches" });
    f.store.resolvePendingFlowInput(f.flowId, { inputId: "late", status: "resolved" });
    const resumed = await executeFlowGraph({ ...input, initialState: structuredClone(held.finalState) });
    expect(resumed.status, resumed.reason).toBe("completed");
    expect(new Set(parents).size).toBe(2);
    expect(resumed.finalState.nodes["wp-1-batch-merge"]?.status).toBe("skipped");
    expect(read(f.cwd, "docs/lead")).toBe("2");
    expect(existsSync(path.join(f.cwd, "docs/stale"))).toBe(false);
    expect(existsSync(path.join(f.cwd, "docs/wp-1-1-writer"))).toBe(false);
  }, 20_000);
}
