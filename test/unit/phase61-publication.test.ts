import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ManagedWorkspace } from "../../src/omp/workspace.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { advanceReceipt, beginApply, readUndo } from "../../src/flow/change-refs.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { planFlowChanges } from "../../src/flow/flow-changes.ts";
import { publishChanges } from "../../src/flow/publication.ts";
import { snapshotFromCheckpoint } from "../../src/flow/state.ts";
import { flowDrawerReader, runChangeCommand } from "../../src/omp/flow-actions.ts";
import { applyMandateToolSet } from "../../src/omp/flow-scope-sync.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { clearDeliveryFixtures, fixture, git } from "./delivery-graph-fixture.ts";
import { preview } from "./preview-fixture.ts";

afterEach(clearDeliveryFixtures);
type Fixture = Pick<Awaited<ReturnType<typeof preview>>, "cwd" | "flowId">;
async function withHost(f: Fixture, fn: (input: {
  ws: ManagedWorkspace;
  command: (kind: "apply" | "undo", confirm: () => boolean) => Promise<string>;
  drawer: () => ReturnType<ReturnType<typeof flowDrawerReader>>;
}) => Promise<void>) {
  const cwd = f.cwd;
  const ctx = { cwd, hasUI: true, isProjectTrusted: () => true, sessionManager: { getSessionId: () => "review", getBranch: () => [] } };
  const hub = createWorkspaceHub({ cwd, sendMessage() {} }, {
    pluginLockPath: path.join(cwd, "plugins.json"), globalRolesDir: path.join(cwd, "roles"), builtinRolesDir: path.resolve(import.meta.dir, "../../roles"),
  });
  try {
    const ws = hub.getWorkspace(ctx);
    await fn({
      ws, command: (kind, confirm) => runChangeCommand(hub, ws, { ...ctx, ui: { confirm } }, kind, f.flowId),
      drawer: () => flowDrawerReader(hub, ws, ctx)({
        key: f.flowId, kind: "task", cwd: ws.cwd, projectLabel: "项目", isCurrentProject: true, pendingItems: [],
        snap: snapshotFromCheckpoint(ws.store.getFlowCheckpoint(f.flowId)!, ws.cwd),
      }),
    });
  } finally { await hub.disposeAll(); }
}

test("a revision before opening invalidates both command and drawer, including a previously opened plan", async () => {
  const f = await preview(), old = f.reopen().apply!;
  await withHost(f, async ({ ws, command, drawer }) => {
    const before = (await drawer()).actions.find(a => a.id === "apply")!;
    applyMandateToolSet(ws, { flowId: f.flowId, baseRev: 1, constraints: ["Do not create new.txt"] });
    expect(ws.store.getMandate(f.cp.mandateId!)?.rev).toBe(2);
    await expect(before.run()).rejects.toThrow();
    expect((await drawer()).actions.some(a => a.id === "apply")).toBe(false);
    expect(await command("apply", () => true)).toContain("重新核验");
    expect(() => old.run()).toThrow();
    expect(existsSync(path.join(f.cwd, "new.txt"))).toBe(false);
  });
}, 20_000);

test("confirmation cannot outrun an exclusive project owner, on either apply or undo", async () => {
  const f = await preview(), peer = f.store;
  await withHost(f, async ({ command }) => {
    const take = () => { peer.acquireProjectFlowLease("other"); return true; };
    await expect(command("apply", take)).rejects.toThrow("占用");
    expect(existsSync(path.join(f.cwd, "new.txt"))).toBe(false);
    expect(peer.getProjectFlowLease()?.flowId).toBe("other");
    peer.releaseProjectFlowLease("other");
    expect(await command("apply", () => true)).toContain("已应用");
    await expect(command("undo", take)).rejects.toThrow("占用");
    expect(readUndo(f.cwd, f.flowId)?.phase).toBe("applied");
    expect(readFileSync(path.join(f.cwd, "new.txt"), "utf8")).toBe("reviewed\n");
    peer.releaseProjectFlowLease("other");
    expect(await command("undo", () => true)).toContain("已撤回");
  });
}, 20_000);

test("the publication lease excludes all competing runners and revisions without swallowing late inputs", async () => {
  const f = await preview(), peer = new EnhanceStore(f.store.dbPath);
  try {
    const old = f.reopen().apply!;
    f.store.withPublication(f.flowId, verify => {
      expect(() => peer.acquireProjectFlowLease("next")).toThrow();
      for (const mode of ["read", "write_worktree", "write_main"] as const) expect(() => peer.acquireScopedFlowLease("next", mode)).toThrow();
      expect(() => peer.reviseMandate({ mandateId: f.cp.mandateId!, goal: "changed" })).toThrow();
      peer.recordPendingFlowInput({ flowId: f.flowId, inputId: "late", text: "pause", sessionId: "other" });
      expect(peer.releaseProjectFlowLease()).toBe(false);
      verify();
    });
    expect(() => old.run()).toThrow("待裁定");
    expect(peer.listOpenPendingFlowInputs(f.flowId)).toHaveLength(1);
    expect(peer.getProjectFlowLease()).toBeNull();
    expect(existsSync(path.join(f.cwd, "new.txt"))).toBe(false);
  } finally { peer.close(); }
}, 20_000);

test("a matching linked checkout cannot see or consume the original undo receipt", async () => {
  const f = await preview();
  f.reopen().apply!.run();
  const other = path.join(f.cwd, "linked");
  git(f.cwd, "worktree", "add", "--detach", other, "HEAD");
  writeFileSync(path.join(other, "old.txt"), "staged\n");
  git(other, "add", "old.txt");
  for (const name of ["old.txt", "new.txt"]) writeFileSync(path.join(other, name), "reviewed\n");
  expect(planFlowChanges(other).undo).toBeUndefined();
  expect(planFlowChanges(other, f.flowId).undo).toBeUndefined();
  expect(readFileSync(path.join(other, "old.txt"), "utf8")).toBe("reviewed\n");
  expect(f.reopen().undo!.run()).toContain("已撤回");
}, 20_000);

test("checkout conversion is detected before any dirty project byte changes", async () => {
  const f = await preview(), plan = f.reopen().apply!;
  writeFileSync(path.join(f.cwd, ".gitattributes"), "new.txt text eol=crlf\n");
  expect(() => plan.run()).toThrow("预演");
  expect(readFileSync(path.join(f.cwd, "old.txt"), "utf8")).toBe("dirty before launch\n");
  expect(existsSync(path.join(f.cwd, "new.txt"))).toBe(false);
  expect(readUndo(f.cwd, f.flowId)).toBeUndefined();
}, 20_000);

test("an actual post-write failure keeps diagnostics and an explicit recovery operation", async () => {
  const f = await preview(), frozen = f.state.previewBase!, file = path.join(f.cwd, "new.txt");
  const result = publishChanges({
    cwd: f.cwd, flowId: f.flowId, baseRef: frozen.base, baseIndexRef: frozen.index, commitSha: f.state.mergedCommitSha!,
    checkUnchanged: () => { if (existsSync(file)) throw new Error("injected verification failure"); },
  });
  expect(result.ok).toBe(false);
  expect(result.mainWorkspaceModified).toBe(true);
  expect(readUndo(f.cwd, f.flowId)?.failure?.observed["new.txt"]).toBe("after");
  expect(f.reopen().apply).toBeUndefined();
  expect(f.reopen().undo!.run()).toContain("已撤回");
  expect(existsSync(file)).toBe(false);
}, 20_000);

for (const phase of ["applying", "undoing"] as const) {
  test("restart recovers only owned bytes after partial " + phase, async () => {
    const f = await preview(), frozen = f.state.previewBase!, file = path.join(f.cwd, "new.txt");
    const journal = beginApply(f.cwd, f.flowId, frozen.base, f.state.mergedCommitSha!, frozen.index);
    if (phase === "undoing") advanceReceipt(f.cwd, journal, phase);
    writeFileSync(file, "someone else's edit");
    git(f.cwd, "gc", "--prune=now");
    expect(() => f.reopen().undo!.run()).toThrow("drift");
    expect(readFileSync(file, "utf8")).toBe("someone else's edit");
    writeFileSync(file, "reviewed\n");
    expect(f.reopen().undo!.run()).toContain("已撤回");
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(path.join(f.cwd, "old.txt"), "utf8")).toBe("dirty before launch\n");
    expect(git(f.cwd, "show", ":old.txt")).toBe("staged");
    expect(readUndo(f.cwd, f.flowId)).toBeUndefined();
  }, 20_000);
}

test("legacy unowned refs stay intact, with no automatic undo", async () => {
  const f = await preview();
  f.reopen().apply!.run();
  const prefix = "refs/omp-enhance-undo/" + f.flowId;
  git(f.cwd, "update-ref", "-d", prefix + "/receipt");
  expect(f.reopen().undo).toBeUndefined();
  expect(f.reopen().diff()).toContain("人工恢复");
  expect(git(f.cwd, "rev-parse", prefix + "/after")).toBe(f.state.mergedCommitSha!);
}, 20_000);

test("recreating a linked checkout at the same path cannot inherit its former undo authority", async () => {
  const f = await preview(), dir = path.join(f.cwd, "recycled");
  const add = () => git(f.cwd, "worktree", "add", "--detach", dir, "HEAD");
  add();
  const privateDir = git(dir, "rev-parse", "--absolute-git-dir");
  const base = git(dir, "rev-parse", "HEAD"), index = git(dir, "write-tree");
  const receipt = beginApply(dir, "recycled", base, f.state.mergedCommitSha!, index);
  expect(planFlowChanges(dir, "recycled").undo).toBeDefined();
  expect(readUndo(dir, "recycled")?.oid).toBe(receipt.oid);
  git(f.cwd, "worktree", "remove", dir);
  add();
  expect(git(dir, "rev-parse", "--absolute-git-dir")).toBe(privateDir);
  for (const name of ["old.txt", "new.txt"]) writeFileSync(path.join(dir, name), "reviewed\n");
  expect(planFlowChanges(dir, "recycled").undo).toBeUndefined();
  expect(readUndo(dir)).toBeUndefined();
  expect(() => readUndo(dir, "recycled")).toThrow("另一工作树");
  expect(git(dir, "for-each-ref", "--format=%(objectname)", "refs/omp-enhance-undo/recycled/receipt")).toBe(receipt.oid);
}, 20_000);

test("a blocked checkpoint after a confirmed Git write retains command and drawer recovery", async () => {
  const f = fixture(dir => { writeFileSync(path.join(dir, "answer.txt"), "reviewed"); return ["answer.txt"]; });
  const peer = new EnhanceStore(f.store.dbPath), complete = f.store.completeMandate.bind(f.store);
  try {
    f.store.completeMandate = (id, rev) => {
      expect(readUndo(f.cwd, f.flowId)?.phase).toBe("applied");
      peer.reviseMandate({ mandateId: id, goal: "changed after landing" });
      return complete(id, rev);
    };
    const result = await executeFlowGraph(f.input);
    expect(result.status).toBe("blocked");
    expect(result.finalState.mainWorkspaceModified).toBe(true);
    f.store.saveFlowCheckpoint({
      ...f.store.getFlowCheckpoint(f.flowId)!, status: result.status, machineStateJson: JSON.stringify(result.finalState),
    });
    await withHost(f, async ({ command, drawer }) => {
      const ids = (await drawer()).actions.map(a => a.id);
      expect(ids).toContain("undo");
      expect(ids).not.toContain("apply");
      expect(ids).not.toContain("resume");
      expect(await command("undo", () => false)).toContain("已放弃");
      expect(readFileSync(path.join(f.cwd, "answer.txt"), "utf8")).toBe("reviewed");
      expect(await command("undo", () => true)).toContain("已撤回");
      expect(existsSync(path.join(f.cwd, "answer.txt"))).toBe(false);
      expect(readUndo(f.cwd, f.flowId)).toBeUndefined();
    });
  } finally { peer.close(); }
}, 30_000);
