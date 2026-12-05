import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { PersistedFlowCheckpoint } from "../../src/core/types.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { planFlowChanges } from "../../src/flow/flow-changes.ts";
import { buildFlowGraphSnapshot } from "../../src/flow/machine.ts";
import { snapshotFromCheckpoint } from "../../src/flow/state.ts";
import { flowDrawerReader, runChangeCommand } from "../../src/omp/flow-actions.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { compileFanOutJoin } from "../../src/flow/graph.ts";
import { clearDeliveryFixtures, dev, fixture, git } from "./delivery-graph-fixture.ts";

afterEach(clearDeliveryFixtures);

async function preview() {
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

test("a frozen preview survives cleanup and gc, applies only on run, then undo restores dirty disk without staging", async () => {
  const { cwd, flowId, state, reopen } = await preview();
  const old = path.join(cwd, "old.txt"), added = path.join(cwd, "new.txt");
  expect(git(cwd, "for-each-ref", `refs/omp-enhance/${flowId}`)).toBe("");
  git(cwd, "gc", "--prune=now");
  const first = reopen();
  expect(first.diff()).toContain("-dirty before launch");
  expect(first.diff()).toContain("+reviewed");
  expect(first.apply?.detail).toContain(state.mergedCommitSha!);
  expect(first.apply?.detail).toContain("new.txt");
  expect(first.undo).toBeUndefined();
  expect(existsSync(added)).toBe(false);
  expect(first.apply!.run()).toContain("已应用");
  expect(readFileSync(old, "utf8")).toBe("reviewed\n");
  expect(git(cwd, "show", ":old.txt")).toBe("staged");
  expect(() => first.apply!.run()).toThrow();
  const second = reopen();
  expect(second.apply).toBeUndefined();
  expect(second.undo?.detail).toContain("删除");
  expect(second.undo!.run()).toContain("已撤回");
  expect(existsSync(added)).toBe(false);
  expect(readFileSync(old, "utf8")).toBe("dirty before launch\n");
  expect(git(cwd, "show", ":old.txt")).toBe("staged");
  expect(() => second.undo!.run()).toThrow();
  expect(reopen().apply).toBeDefined();
}, 20_000);

test("preview confirmation rejects a moved or symbolic branch, staging or disk drift and a replaced baseline", async () => {
  const { cwd, flowId, state, reopen } = await preview();
  const act = reopen().apply!, branch = "refs/heads/" + state.mergedRef;
  const old = path.join(cwd, "old.txt");
  const dangling = `refs/omp-enhance-undo/${flowId}/after`;
  git(cwd, "symbolic-ref", dangling, "refs/heads/missing");
  expect(() => act.run()).toThrow();
  expect(readFileSync(old, "utf8")).toBe("dirty before launch\n");
  git(cwd, "symbolic-ref", "--delete", dangling);
  git(cwd, "update-ref", branch, "HEAD");
  expect(() => act.run()).toThrow();
  git(cwd, "update-ref", branch, state.mergedCommitSha!);
  git(cwd, "update-ref", "refs/heads/alias", state.mergedCommitSha!);
  git(cwd, "symbolic-ref", branch, "refs/heads/alias");
  expect(() => act.run()).toThrow();
  git(cwd, "update-ref", "--no-deref", branch, state.mergedCommitSha!);
  writeFileSync(old, "user change\n");
  expect(() => act.run()).toThrow(/drift/);
  expect(readFileSync(old, "utf8")).toBe("user change\n");
  git(cwd, "add", "old.txt");
  writeFileSync(old, "dirty before launch\n");
  expect(() => act.run()).toThrow(/index/);
  git(cwd, "update-ref", `refs/omp-enhance-preview/${flowId}/base`, "HEAD");
  expect(reopen().apply).toBeUndefined();
  expect(() => act.run()).toThrow();
  expect(existsSync(path.join(cwd, "new.txt"))).toBe(false);
}, 20_000);

test("missing legacy baseline and foreign checkpoint fail closed, candidate evidence is reverified before writing", async () => {
  const { cwd, flowId, state, cp } = await preview();
  const plan = (changes: object) => planFlowChanges(cwd, flowId, { ...cp, machineStateJson: JSON.stringify({ ...state, ...changes }) });
  expect(plan({ previewBase: undefined }).apply).toBeUndefined();
  expect(plan({ previewBase: undefined }).diff()).toContain("基线");
  expect(plan({ mergedRef: "HEAD~1" }).apply).toBeUndefined();
  expect(plan({ flowId: "another" }).apply).toBeUndefined();
  const original = state.nodes.edit!.lastHandoff!.artifacts[0]!;
  original.sha256 = "0".repeat(64);
  expect(() => plan({}).apply!.run()).toThrow(/reviewed artifact/);
  expect(existsSync(path.join(cwd, "new.txt"))).toBe(false);
}, 20_000);

test("an ordinary undo works without a checkpoint and refuses swapped refs, index drift and subproject escapes", async () => {
  const f = fixture(dir => { writeFileSync(path.join(dir, "old.txt"), "result\n"); return ["old.txt"]; });
  expect((await executeFlowGraph(f.input)).status).toBe("completed");
  const { cwd, flowId } = f, after = `refs/omp-enhance-undo/${flowId}/after`;
  const plan = planFlowChanges(cwd);
  expect(plan.flowId).toBe(flowId);
  const sha = git(cwd, "rev-parse", after);
  git(cwd, "update-ref", after, "HEAD");
  expect(() => plan.undo!.run()).toThrow();
  git(cwd, "update-ref", after, sha);
  mkdirSync(path.join(cwd, "sub"));
  expect(planFlowChanges(path.join(cwd, "sub"), flowId).undo).toBeUndefined();
  git(cwd, "add", "old.txt");
  expect(() => plan.undo!.run()).toThrow(/index/);
  expect(git(cwd, "rev-parse", after)).toBe(sha);
  git(cwd, "reset", "-q", "HEAD", "--", "old.txt");
  expect(planFlowChanges(cwd).undo!.run()).toContain("已撤回");
}, 15_000);

test("paused diff reads only the task checkout and labels untracked names without reading unrelated main edits", async () => {
  const f = fixture(() => []);
  const sandbox = await f.manager.prepareFlowSandbox!({ cwd: f.cwd, flowId: f.flowId });
  writeFileSync(path.join(sandbox.sandboxCwd, "old.txt"), "inside\n");
  writeFileSync(path.join(sandbox.sandboxCwd, "draft"), "draft contents");
  writeFileSync(path.join(f.cwd, "old.txt"), "unrelated\n");
  for (const status of ["blocked", "failed", "interrupted"]) {
    const cp: PersistedFlowCheckpoint = {
      ...f.store.getFlowCheckpoint(f.flowId)!, status,
      machineStateJson: JSON.stringify({ cwd: f.cwd, flowId: f.flowId, status, nodes: { writer: { worktreePath: f.cwd } } }),
    };
    const plan = planFlowChanges(f.cwd, f.flowId, cp);
    expect(plan.apply ?? plan.undo).toBeUndefined();
    const diff = plan.diff();
    expect(diff).toContain("+inside");
    expect(diff).toContain("draft");
    expect(diff).not.toContain("draft contents");
    expect(diff).not.toContain("unrelated");
  }
  const candidate = await f.manager.prepareCandidateCommit({
    flowId: f.flowId, nodeId: "writer", summary: "draft", worktreePath: sandbox.sandboxCwd,
  });
  const cp = f.store.getFlowCheckpoint(f.flowId)!;
  const state = {
    cwd: f.cwd, flowId: f.flowId, status: "blocked", nodes: {},
    pendingLanding: { mode: "apply", baseRef: sandbox.baseRef, candidateCommitSha: candidate.candidateCommitSha },
  };
  const checkpoint = { ...cp, status: "blocked", machineStateJson: JSON.stringify(state) };
  const plan = planFlowChanges(f.cwd, f.flowId, checkpoint);
  expect(plan.apply ?? plan.undo).toBeUndefined();
  expect(plan.diff()).toContain("+draft contents");
  await f.manager.cleanupFlowWorktrees(f.cwd, f.flowId);
  expect(plan.diff()).toContain("缺少");
});

test("drawer and command share real preview, explicit undo confirmation and drift checks after reopening SQLite", async () => {
  const { cwd, flowId, store, state } = await preview();
  store.close();
  const ctx = { cwd, hasUI: true, isProjectTrusted: () => true, ui: {}, sessionManager: { getSessionId: () => "review", getBranch: () => [] } };
  const hub = createWorkspaceHub({ cwd, sendMessage() {} }, {
    pluginLockPath: path.join(cwd, ".omp-enhance", "plugins.json"), globalRolesDir: path.join(cwd, "roles"),
    builtinRolesDir: path.resolve(import.meta.dir, "../../roles"),
  });
  try {
    const ws = hub.getWorkspace(ctx), read = flowDrawerReader(hub, ws, ctx);
    const open = () => read({
      key: flowId, kind: "task", cwd: ws.cwd, projectLabel: "项目", isCurrentProject: true, pendingItems: [],
      snap: snapshotFromCheckpoint(ws.store.getFlowCheckpoint(flowId)!, ws.cwd),
    });
    const old = path.join(cwd, "old.txt");
    const first = await open();
    expect(await first.actions.find(a => a.id === "diff")!.run()).toContain("-dirty before launch");
    expect(first.actions.some(a => a.id === "undo")).toBe(false);
    expect(readFileSync(old, "utf8")).toBe("dirty before launch\n");
    await first.actions.find(a => a.id === "apply")!.run();
    const second = await open();
    expect(second.actions.some(a => a.id === "apply")).toBe(false);
    expect(second.actions.find(a => a.id === "undo")?.detail).toContain(state.mergedCommitSha!);
    const undo = (confirm?: (title: string, detail: string) => boolean | undefined) =>
      runChangeCommand(hub, ws, { ...ctx, ui: { confirm } }, "undo", flowId);
    expect(await undo()).toContain("放弃");
    expect(await undo(() => undefined)).toContain("放弃");
    expect(await undo((title, detail) => {
      expect(title).toContain("撤回");
      expect(detail).toContain("old.txt");
      expect(detail).toContain(state.mergedCommitSha!);
      return false;
    })).toContain("放弃");
    expect(readFileSync(old, "utf8")).toBe("reviewed\n");
    await expect(undo(() => {
      writeFileSync(old, "changed while confirming\n");
      return true;
    })).rejects.toThrow();
    expect(readFileSync(old, "utf8")).toBe("changed while confirming\n");
    writeFileSync(old, "reviewed\n");
    expect(await undo(() => true)).toContain("已撤回");
    expect(readFileSync(old, "utf8")).toBe("dirty before launch\n");
    expect(await runChangeCommand(hub, ws, { ...ctx, ui: { confirm: () => true } }, "apply", flowId)).toContain("已应用");
    await (await open()).actions.find(a => a.id === "undo")!.run();
    expect(readFileSync(old, "utf8")).toBe("dirty before launch\n");
  } finally { await hub.disposeAll(); }
}, 20_000);
