import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { checkToolCallAllowed, resolveRoleActiveTools, isHostToolPermitted, roleAllowsBash, roleAllowsMcp } from "../../src/core/policy.ts";
import { resolveDelegatedRole, resolveNodeEffectiveRole } from "../../src/core/scope.ts";
import { resolveSoloHarnessSpec } from "../../src/core/solo-harness.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { publishedEnvelopes } from "../../src/flow/delivery-verify.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { validateFlowGraph } from "../../src/flow/graph.ts";
import { createInitialFlowState } from "../../src/flow/machine.ts";
import type { SubagentBatchRequest } from "../../src/flow/orchestrator.ts";
import { createWorkPackageCoordinator } from "../../src/flow/work-packages.ts";
import { createGitWorktreeManager } from "../../src/flow/worktree.ts";
import { resolveAgentInheritanceProfile } from "../../src/omp/agent-inheritance.ts";
import { changedFiles } from "./delivery-fixtures.ts";
import { cleanupSwarmFixtures, fixture, git, judge, read, writer } from "./swarm-fixtures.ts";

afterEach(cleanupSwarmFixtures);

describe("Phase 59 · local batch admission, authority and Git delivery", () => {
  test("permissions intersect named tools and capabilities without reviving denied or wildcard tools", () => {
    const parent = { ...writer, permissions: {
      writable: ["docs/**"], protected: ["docs/secret"], tools: ["read", "edit", "bash", "mcp_a"], denyTools: ["bash"], mcp: true,
    } };
    const child = { ...writer, permissions: { writable: ["**"], denyTools: ["read"], mcp: true } };
    const result = resolveDelegatedRole(parent, child);
    if (!result.ok) throw new Error(result.reason);
    expect(result.role.permissions.writable).toEqual(["docs/**"]);
    expect(result.role.permissions.protected).toContain("docs/secret");
    expect(result.role.permissions.denyTools).toEqual(expect.arrayContaining(["bash", "read"]));
    expect(roleAllowsBash(result.role)).toBe(false);
    for (const name of ["read", "write", "apply_patch", "python", "eval", "unknown", "mcp_b"]) {
      expect(isHostToolPermitted(result.role, name, "stage", false, false)).toBe(false);
    }
    expect(isHostToolPermitted(result.role, "edit", "stage", false, false)).toBe(true);
    expect(isHostToolPermitted(result.role, "mcp_a", "stage", false, false)).toBe(true);
    const narrowed = resolveNodeEffectiveRole(child, {
      id: "phase", kind: "role", dependsOn: [], isWorkflowPhase: true, phaseTools: ["write", "edit", "bash"],
      delegatedPermissions: { ...parent.permissions, mcp: false }, lockedProtected: ["docs/secret"],
    });
    if (!narrowed.ok) throw new Error(narrowed.reason);
    expect(narrowed.role.permissions.tools).toEqual(["edit"]);
    expect(roleAllowsMcp(narrowed.role)).toBe(false);
    expect(narrowed.role.permissions.protected).toContain("docs/secret");
  });

  test("read-only forks inherit read-only policy and foreground memory is distinct from managed stages", () => {
    expect(resolveSoloHarnessSpec(judge).localSwarm.enabled).toBe(true);
    expect(resolveSoloHarnessSpec(judge).blindCritique.mode).toBe("off");
    expect(resolveSoloHarnessSpec({ ...judge, permissions: { dispatch: true } }).localSwarm.enabled).toBe(false);
    for (const mode of ["stage", "foreground", "supervisor"] as const) {
      const profile = resolveAgentInheritanceProfile({ role: judge, allowedTools: ["read"], isProjectTrusted: false, mode });
      expect(profile.enableMemory).toBe(mode === "foreground");
      expect(profile.enableMCP).toBe(false);
    }
  });

  test("v32 migration preserves previous receipts and persists the judge's structured winner", () => {
    const f = fixture(false), file = f.store.dbPath;
    f.store.saveHandoff(f.receipt("old"));
    f.store.close();
    const db = new Database(file);
    try { db.exec("ALTER TABLE handoffs DROP COLUMN winner_node_id; PRAGMA user_version=32"); }
    finally { db.close(); }
    const reopened = new EnhanceStore(file);
    try {
      expect(reopened.getHandoff("old")?.winnerNodeId).toBeUndefined();
      reopened.saveHandoff({ ...f.receipt("decision"), winnerNodeId: "chosen" });
      expect(reopened.getHandoff("decision")?.winnerNodeId).toBe("chosen");
    } finally { reopened.close(); }
  });

  for (const winner of ["wp-1-1-writer", "wp-1-2-writer", "foreign", undefined]) {
    test(`overlapping writers are compared before the only merge · winner=${winner}`, async () => {
      const f = fixture(false), manager = createGitWorktreeManager();
      f.validation.normalizedSpec!.policies.maxConcurrency = 1;
      const merge = manager.prepareMergeCandidate.bind(manager);
      const merged: string[][] = [];
      let judged = false, parent = "", inflight = 0, peak = 0;
      const branches = new Map<string, string>();
      manager.prepareMergeCandidate = async args => {
        expect(judged).toBe(true);
        merged.push(Object.keys(args.sourceRefs));
        return merge(args);
      };
      const valid = winner?.startsWith("wp-") ?? false;
      const result = await executeFlowGraph({
        ...f, worktreeManager: manager, propagateRunnerException: true,
        runner: { async runRoleTurn(ctx) {
          const id = ctx.nodeId!, envelope = { ...f.receipt(id), fromRole: ctx.role.id, toTarget: ctx.toTarget };
          if (id === "lead") {
            parent = ctx.cwd;
            const req: SubagentBatchRequest = {
              requesterNodeId: id, requestKey: "contest", join: "judge", judgeRole: judge, upstreamHandoff: f.receipt("fork"),
              tasks: ["first", "second"].map(brief => ({ role: writer, brief })),
            };
            const call = () => ctx.delegateSubagentBatch!(req);
            const [a, b] = await Promise.all([call(), call()]);
            expect(a.ok, a.error).toBe(valid);
            expect(a.batchId).toBe(b.batchId);
            if (valid) {
              expect((await call()).receiptId).toBe(a.receiptId);
              expect((await ctx.delegateSubagentBatch!({ ...req, join: "all" })).status).toBe("request_conflict");
              expect((await ctx.delegateSubagentBatch!({ ...req, requestKey: "again" })).status).toBe("fanout_exceeded");
              expect(read(ctx.cwd, "docs/shared")).toBe(winner!);
              const file = "docs/continuation";
              writeFileSync(path.join(ctx.cwd, file), "after judge");
              envelope.artifacts = changedFiles(ctx.cwd, file);
            } else expect(a.error).toContain("winnerNodeId");
          } else if (ctx.role.id === judge.id) {
            expect(branches.size).toBe(2);
            expect(ctx.upstreamHandoffs).toHaveLength(2);
            expect(ctx.taskPrompt).toContain("winnerNodeId");
            for (const [node, dir] of branches) {
              const sha = git(dir, "rev-parse", "HEAD");
              expect(ctx.taskPrompt).toContain(sha);
              expect(git(f.cwd, "show", `${sha}:docs/shared`)).toBe(node);
              expect(ctx.taskPrompt).toContain(`+${node}`);
            }
            expect(existsSync(path.join(ctx.cwd, "docs/shared"))).toBe(false);
            envelope.winnerNodeId = winner;
            judged = true;
          } else {
            expect(ctx.cwd).not.toBe(parent);
            branches.set(id, ctx.cwd);
            peak = Math.max(peak, ++inflight);
            const until = Date.now() + 1500;
            while (branches.size < 2 && Date.now() < until) await Bun.sleep(10);
            mkdirSync(path.join(ctx.cwd, "docs"), { recursive: true });
            for (const name of ["shared", id]) writeFileSync(path.join(ctx.cwd, "docs", name), id);
            envelope.artifacts = changedFiles(ctx.cwd, "docs/shared", `docs/${id}`);
            inflight--;
          }
          f.store.saveHandoff(envelope);
          return { envelope, observedCalls: [], assistantText: "done", usage: null };
        } },
      });
      expect(peak).toBe(2);
      expect(new Set(branches.values()).size).toBe(2);
      expect(result.finalState.spec.policies.maxConcurrency).toBe(1);
      expect(judged).toBe(true);
      expect(existsSync(path.join(f.cwd, "docs"))).toBe(false);
      if (!valid) {
        expect(result.status).toBe("blocked");
        expect(merged).toEqual([]);
        expect(result.mergedRef).toBeFalsy();
        return;
      }
      expect(result.status, result.reason).toBe("completed");
      expect(merged[0]).toEqual([winner!]);
      expect(git(f.cwd, "show", `${result.mergedRef}:docs/shared`)).toBe(winner!);
      expect(git(f.cwd, "show", `${result.mergedRef}:docs/continuation`)).toBe("after judge");
      const loser = [...branches.keys()].find(id => id !== winner)!;
      expect(git(f.cwd, "ls-tree", "-r", "--name-only", result.mergedRef!)).not.toContain(loser);
      expect(result.finalState.nodes[loser]!.lastHandoff).toBeTruthy();
      expect(publishedEnvelopes(JSON.stringify(result.finalState), []).map(h => h.id)).not.toContain(loser);
    }, 20_000);
  }

  test("explicit isolation works for one writer, survives replay and cannot lift the graph concurrency limit", async () => {
    const f = fixture(false), manager = createGitWorktreeManager();
    f.spec.policies.maxConcurrency = 1;
    f.spec.nodes[0]!.tools = ["read", "write"];
    const validation = validateFlowGraph({ ...f, isGitRepo: true });
    let parent = "", calls = 0;
    const req: SubagentBatchRequest = {
      requesterNodeId: "lead", upstreamHandoff: f.receipt("fork"), join: "all", requestKey: "one",
      tasks: [{ role: writer, brief: "isolated", isolatedWorktree: true }],
    };
    const result = await executeFlowGraph({
      ...f, validation, worktreeManager: manager, propagateRunnerException: true,
      runner: { async runRoleTurn(ctx) {
        const id = ctx.nodeId!, envelope = f.receipt(id);
        if (id === "lead") {
          parent = ctx.cwd;
          for (const key of ["one", "two", "three"]) {
            const r = await ctx.delegateSubagentBatch!({ ...req, requestKey: key });
            expect(r.ok, r.error).toBe(true);
            expect(read(ctx.cwd, `docs/${r.results[0]!.nodeId}`)).toBe("isolated");
          }
          expect((await ctx.delegateSubagentBatch!({ ...req, requestKey: "four" })).status).toBe("batch_limit");
        } else {
          calls++;
          expect(ctx.cwd).not.toBe(parent);
          expect(ctx.role.permissions.tools).toEqual(["read", "write"]);
          mkdirSync(path.join(ctx.cwd, "docs"), { recursive: true });
          writeFileSync(path.join(ctx.cwd, "docs", id), "isolated");
          envelope.artifacts = changedFiles(ctx.cwd, `docs/${id}`);
        }
        f.store.saveHandoff(envelope);
        return { envelope, observedCalls: [], assistantText: "done", usage: null };
      } },
    });
    expect(result.status, result.reason).toBe("completed");
    expect(calls).toBe(3);
    expect(read(f.cwd, "docs/wp-3-1-writer")).toBe("isolated");
    const state = structuredClone(result.finalState);
    state.status = "running";
    const coord = createWorkPackageCoordinator({
      ...f, getState: () => state, isLoopEnded: () => false,
      enqueuePatch: async () => { throw new Error("replay must use the checkpoint"); },
    });
    expect((await coord.delegateBatch(req)).batchId).toBe("wp-1-batch");
  }, 20_000);

  test("admission rejects candidate judges and unavailable isolation before patching", async () => {
    const f = fixture(false);
    const state = createInitialFlowState({ ...f, mandateId: f.mandate.id, roleSnapshots: { writer, reviewer: judge }, nowIso: new Date().toISOString() });
    const coord = createWorkPackageCoordinator({
      ...f, getState: () => state, isLoopEnded: () => false,
      enqueuePatch: async () => { throw new Error("invalid batch reached patch"); },
    });
    const req = { requesterNodeId: "lead", upstreamHandoff: f.receipt("fork"), tasks: [{ role: judge, brief: "compare" }] };
    expect((await coord.delegateBatch({ ...req, join: "judge", judgeRole: judge })).status).toBe("invalid_judge");
    expect((await coord.delegateBatch({ ...req, join: "all", tasks: [{ ...req.tasks[0]!, isolatedWorktree: true }] })).status).toBe("isolation_unavailable");
  });
});

test("a read-only parent can explicitly isolate a reader and completion removes the temporary checkout", async () => {
  const f = fixture(false);
  f.spec.nodes = [{ id: "lead", kind: "role", role: judge.id, dependsOn: [] }];
  const validation = validateFlowGraph({ ...f, isGitRepo: true });
  let child = "";
  const result = await executeFlowGraph({
    ...f, validation, worktreeManager: createGitWorktreeManager(), propagateRunnerException: true,
    runner: { async runRoleTurn(ctx) {
      const id = ctx.nodeId!, envelope = { ...f.receipt(id), fromRole: ctx.role.id };
      if (id === "lead") {
        const request = { requesterNodeId: id, upstreamHandoff: f.receipt("fork"), join: "all" as const };
        const refused = await ctx.delegateSubagentBatch!({ ...request, tasks: [{ role: writer, brief: "write" }] });
        expect(refused.status).toBe("scope_rejected");
        const batch = await ctx.delegateSubagentBatch!({ ...request, tasks: [{ role: judge, brief: "review", isolatedWorktree: true }] });
        expect(batch.ok, batch.error).toBe(true);
      } else {
        child = ctx.cwd;
        expect(child).not.toBe(f.cwd);
        expect(existsSync(path.join(child, ".git"))).toBe(true);
      }
      return { envelope, observedCalls: [], assistantText: "done", usage: null };
    } },
  });
  expect(result.status, result.reason).toBe("completed");
  expect(child).toBeTruthy();
  expect(existsSync(child)).toBe(false);
});

test("an explicitly isolated any race applies only the first successful writer", async () => {
  const f = fixture(false);
  const result = await executeFlowGraph({
    ...f, worktreeManager: createGitWorktreeManager(), propagateRunnerException: true,
    runner: { async runRoleTurn(ctx) {
      const id = ctx.nodeId!, envelope = f.receipt(id);
      if (id === "lead") {
        const batch = await ctx.delegateSubagentBatch!({
          requesterNodeId: id, upstreamHandoff: f.receipt("fork"), join: "any",
          tasks: ["slow", "fast"].map(brief => ({ role: writer, brief, isolatedWorktree: true })),
        });
        expect(batch.ok, batch.error).toBe(true);
        expect(batch.results.map(r => r.status)).toEqual(["skipped", "succeeded"]);
      } else {
        mkdirSync(path.join(ctx.cwd, "docs"), { recursive: true });
        writeFileSync(path.join(ctx.cwd, "docs/race"), id);
        envelope.artifacts = changedFiles(ctx.cwd, "docs/race");
        if (id === "wp-1-1-writer") {
          const deadline = Date.now() + 2500;
          while (!ctx.signal?.aborted && Date.now() < deadline) await Bun.sleep(10);
        }
      }
      return { envelope, observedCalls: [], assistantText: "done", usage: null };
    } },
  });
  expect(result.status, result.reason).toBe("completed");
  expect(read(f.cwd, "docs/race")).toBe("wp-1-2-writer");
}, 10_000);

test("an all join resolves inside the parked requester's limits and returns its verified merge to the same parent", async () => {
  const f = fixture(false);
  f.roles.set("dev", { ...writer, id: "dev", permissions: { tools: ["read", "write", "bash"], writable: ["**"] } });
  f.validation.normalizedSpec!.policies.maxConcurrency = 1;
  let solved = 0;
  const result = await executeFlowGraph({
    ...f, worktreeManager: createGitWorktreeManager(), propagateRunnerException: true,
    runner: { async runRoleTurn(ctx) {
      const id = ctx.nodeId!, envelope = { ...f.receipt(id), fromRole: ctx.role.id, toTarget: ctx.toTarget };
      if (id === "lead") {
        const res = await ctx.delegateSubagentBatch!({
          requesterNodeId: id, join: "all", upstreamHandoff: f.receipt("fork"),
          tasks: ["a", "b"].map(brief => ({ role: writer, brief })),
        });
        expect(res.ok, res.error).toBe(true);
        expect(read(ctx.cwd, "docs/shared")).toBe("resolved");
      } else {
        mkdirSync(path.join(ctx.cwd, "docs"), { recursive: true });
        const resolving = ctx.role.id === "dev";
        if (resolving) {
          solved++;
          expect(read(ctx.cwd, "docs/shared")).toContain("<<<<<<<");
          expect(ctx.role.permissions.writable).toEqual(["docs/shared"]);
          expect(roleAllowsBash(ctx.role)).toBe(false);
          expect(ctx.delegateSubagentBatch).toBeUndefined();
        }
        writeFileSync(path.join(ctx.cwd, "docs/shared"), resolving ? "resolved" : id);
        envelope.artifacts = changedFiles(ctx.cwd, "docs/shared");
      }
      f.store.saveHandoff(envelope);
      return { envelope, assistantText: "done", observedCalls: [], usage: null };
    } },
  });
  expect(result.status, result.reason).toBe("completed");
  expect(solved).toBe(1);
  expect(read(f.cwd, "docs/shared")).toBe("resolved");
}, 15_000);

test("a delegated shell user cannot regain a denied companion through watch or the advertised tool list", () => {
  const shell = { ...writer, permissions: { ...writer.permissions, tools: ["bash", "read"] } };
  const result = resolveDelegatedRole({ ...shell, permissions: { ...shell.permissions, denyTools: ["enhance_job"] } }, shell);
  if (!result.ok) throw Error(result.reason);
  expect(roleAllowsBash(result.role)).toBe(true);
  expect(resolveRoleActiveTools(result.role, ["bash", "enhance_job"], "stage")).not.toContain("enhance_job");
  for (const action of ["start", "watch"]) {
    const event = { toolName: "enhance_job", input: { action, command: "true" } };
    expect(checkToolCallAllowed(".", result.role, event, undefined, "stage").block).toBe(true);
  }
});

test("a losing writer cannot leave files behind when a reader wins any", async () => {
  const f = fixture(false);
  let wrote = false;
  const result = await executeFlowGraph({
    ...f, worktreeManager: createGitWorktreeManager(), propagateRunnerException: true,
    runner: { async runRoleTurn(ctx) {
      const id = ctx.nodeId!, envelope = { ...f.receipt(id), fromRole: ctx.role.id, toTarget: ctx.toTarget };
      const file = path.join(ctx.cwd, "docs/loser");
      if (id === "lead") {
        const batch = await ctx.delegateSubagentBatch!({
          requesterNodeId: id, upstreamHandoff: f.receipt("fork"), join: "any",
          tasks: [{ role: writer, brief: "write" }, { role: judge, brief: "inspect" }],
        });
        expect(batch.ok, batch.error).toBe(true);
        expect(wrote).toBe(true);
        expect(existsSync(file)).toBe(false);
      } else if (ctx.role.id === writer.id) {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, "private");
        wrote = true;
        const end = Date.now() + 2000;
        while (!ctx.signal?.aborted && Date.now() < end) await Bun.sleep(10);
      } else {
        const end = Date.now() + 2000;
        while (!wrote && Date.now() < end) await Bun.sleep(10);
      }
      return { envelope, observedCalls: [], assistantText: "done", usage: null };
    } },
  });
  expect(result.status, result.reason).toBe("completed");
  expect(existsSync(path.join(f.cwd, "docs/loser"))).toBe(false);
}, 10_000);

test("in-flight request keys cannot acknowledge another revision or repair round", async () => {
  const f = fixture(false);
  const state = createInitialFlowState({
    ...f, mandateId: f.mandate.id, initialMandateRev: 2, roleSnapshots: { writer, reviewer: judge }, nowIso: new Date().toISOString(),
  });
  let finish!: () => void;
  const coord = createWorkPackageCoordinator({
    ...f, getState: () => state, isLoopEnded: () => false,
    enqueuePatch: () => new Promise(resolve => { finish = () => resolve({ patched: false, error: "test ended" }); }),
  });
  const req: SubagentBatchRequest = {
    requesterNodeId: "lead", requestKey: "same", join: "all", upstreamHandoff: { ...f.receipt("fork"), mandateRev: 2 },
    tasks: [{ role: judge, brief: "compare" }],
  };
  const active = coord.delegateBatch(req);
  const stale = coord.delegateBatch({ ...req, upstreamHandoff: { ...req.upstreamHandoff, mandateRev: 1 } });
  state.nodes.lead!.repairRound++;
  const nextRound = coord.delegateBatch(req);
  finish();
  expect((await active).status).toBe("patch_rejected");
  expect((await stale).status).toBe("stale_request");
  expect((await nextRound).status).toBe("batch_active");
});
