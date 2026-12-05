import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { getRecentDiagnostics } from "../../src/core/diagnostics.ts";
import { finishLease } from "../../src/core/store-publication.ts";
import { snapshotWorkspace } from "../../src/core/fs.ts";
import { isSqliteBusyError } from "../../src/core/store.ts";
import { readUndo } from "../../src/flow/change-refs.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { planFlowChanges } from "../../src/flow/flow-changes.ts";
import { compileLinearChain } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { clearDeliveryFixtures, dev, fixture, git } from "./delivery-graph-fixture.ts";

afterEach(clearDeliveryFixtures);

for (const toDirectory of [true, false]) test("file/directory replacement passes handoff, delivery and undo · " + toDirectory, async () => {
  const f = fixture(() => []);
  const file = "entry", child = "entry/nested/data.txt", old = toDirectory ? file : child, next = toDirectory ? child : file;
  function seed(cwd: string, name: string, contents: string) {
    mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    writeFileSync(path.join(cwd, name), contents);
  }
  seed(f.cwd, old, "before\n");
  git(f.cwd, "add", "entry");
  git(f.cwd, "commit", "-qm", "before");
  // Unrelated staged content must survive both operations.
  writeFileSync(path.join(f.cwd, "old.txt"), "staged\n");
  git(f.cwd, "add", "old.txt");
  const index = git(f.cwd, "write-tree");
  f.input.runner = { async runRoleTurn(ctx) {
    const baseline = snapshotWorkspace(ctx.cwd);
    rmSync(path.join(ctx.cwd, file), { recursive: true });
    seed(ctx.cwd, next, "after\n");
    const envelope = createAndVerifyHandoff({
      cwd: ctx.cwd, role: dev, store: f.store, mandate: ctx.mandate, summary: "replace entry", verdict: "ready",
      baselineSnapshot: baseline, artifactPaths: [next], deletedFiles: [old], toTarget: ctx.toTarget,
    });
    expect(envelope.deletedFiles).toContain(old);
    return { envelope, observedCalls: [], assistantText: "ready", usage: null };
  } };
  const run = await executeFlowGraph(f.input);
  expect(run.status, run.reason).toBe("completed");
  expect(readFileSync(path.join(f.cwd, next), "utf8")).toBe("after\n");
  expect(readUndo(f.cwd, f.flowId)?.phase).toBe("applied");
  expect(git(f.cwd, "write-tree")).toBe(index);
  const undo = planFlowChanges(f.cwd, f.flowId).undo!;
  if (toDirectory) {
    seed(f.cwd, "entry/somebody-elses-file", "keep");
    expect(() => undo.run()).toThrow();
    expect(readFileSync(path.join(f.cwd, "entry/somebody-elses-file"), "utf8")).toBe("keep");
    rmSync(path.join(f.cwd, "entry/somebody-elses-file"));
  }
  expect(undo.run()).toContain("已撤回");
  expect(readFileSync(path.join(f.cwd, old), "utf8")).toBe("before\n");
  expect(git(f.cwd, "write-tree")).toBe(index);
}, 25_000);

test("cancelled solo checkout invalidates completed writers before charging for another dispatch", async () => {
  const spec = compileLinearChain([dev, dev], "two writes"), ids = spec.nodes.map(n => n.id), abort = new AbortController();
  const f = fixture((dir, id) => { writeFileSync(path.join(dir, id), id); return [id]; }, spec);
  const run = f.input.runner.runRoleTurn.bind(f.input.runner);
  let pausedOnce = false;
  f.input.runner.runRoleTurn = async ctx => {
    const result = await run(ctx);
    if (ctx.nodeId !== ids[1] || pausedOnce) return result;
    pausedOnce = true;
    return { ...result, envelope: { ...result.envelope!, verdict: "needs_input", questionsForUser: ["continue?"] } };
  };
  const held = await executeFlowGraph(f.input);
  expect(held.status).toBe("waiting_input");
  abort.abort();
  const cancelled = await executeFlowGraph({ ...f.input, initialState: held.finalState, signal: abort.signal });
  expect(cancelled.status).toBe("cancelled");
  expect(f.calls).toEqual(ids);
  expect(existsSync(path.join(f.cwd, ".omp-enhance/worktrees", f.flowId, "_flow"))).toBe(false);
  const resume = { ...f.input, signal: undefined, onStateChange: undefined, initialState: cancelled.finalState };
  const blocked = await executeFlowGraph(resume);
  expect(blocked.status).toBe("blocked");
  expect(blocked.reason).toContain("额外模型费用");
  expect(blocked.finalState.nodes[ids[0]!]!.status).toBe("pending");
  expect(f.calls).toEqual(ids);
  const replayed = await executeFlowGraph({ ...resume, initialState: blocked.finalState });
  expect(replayed.status, replayed.reason).toBe("completed");
  expect(f.calls).toEqual([...ids, ...ids]);
}, 25_000);

test("paused diff selects the dirty set before spending its content budget and preserves Unicode names", async () => {
  const f = fixture(() => []);
  const block = Buffer.alloc(256 * 1024, 65);
  for (let i = 0; i < 130; i++) writeFileSync(path.join(f.cwd, "clean-" + i), block);
  writeFileSync(path.join(f.cwd, "large.lock"), Buffer.alloc(320 * 1024, 66));
  git(f.cwd, "add", "--", "clean-*", "large.lock");
  git(f.cwd, "commit", "-qm", "33 MiB clean content");
  const { sandboxCwd } = await f.manager.prepareFlowSandbox!({ cwd: f.cwd, flowId: f.flowId });
  writeFileSync(path.join(sandboxCwd, "old.txt"), "真实改动\n");
  writeFileSync(path.join(sandboxCwd, "未跟踪文件"), "do not read this content");
  const cp = { ...f.store.getFlowCheckpoint(f.flowId)!, status: "blocked" as const,
    machineStateJson: JSON.stringify({ cwd: f.cwd, flowId: f.flowId, status: "blocked", nodes: {} }) };
  const diff = planFlowChanges(f.cwd, f.flowId, cp).diff();
  expect(diff).toContain("+真实改动");
  expect(diff).toContain("未跟踪文件");
  expect(diff).not.toContain("large.lock");
  expect(diff).not.toContain("达到预览上限");
  expect(diff).not.toContain("do not read this content");
}, 25_000);

test("submodule diffs report the actual gitlink OIDs and skip unchanged checkouts", async () => {
  const f = fixture(() => []);
  const sub = path.join(f.cwd, ".omp-enhance", "local-sub");
  mkdirSync(sub);
  git(sub, "init", "-q");
  git(sub, "config", "user.email", "test@local");
  git(sub, "config", "user.name", "test");
  writeFileSync(path.join(sub, "source"), "one");
  git(sub, "add", ".");
  git(sub, "commit", "-qm", "one");
  const a = git(sub, "rev-parse", "HEAD");
  git(f.cwd, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "module");
  git(f.cwd, "commit", "-qm", "module");
  writeFileSync(path.join(sub, "source"), "two");
  git(sub, "commit", "-qam", "two");
  const b = git(sub, "rev-parse", "HEAD");
  const { sandboxCwd: dir } = await f.manager.prepareFlowSandbox!({ cwd: f.cwd, flowId: f.flowId });
  git(dir, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q");
  const checkpoint = { ...f.store.getFlowCheckpoint(f.flowId)!, status: "blocked" as const,
    machineStateJson: JSON.stringify({ cwd: f.cwd, flowId: f.flowId, status: "blocked", nodes: {} }) };
  const diff = planFlowChanges(f.cwd, f.flowId, checkpoint).diff;
  expect(diff()).toContain("无已跟踪差异");
  git(path.join(dir, "module"), "checkout", "-q", b);
  expect(diff()).toContain("子模块 " + a + " → " + b);
  git(dir, "add", "module");
  expect(diff()).toContain("子模块 " + a + " → " + b);
}, 25_000);

for (const cleanup of [false, true]) test("another process acquires after a finished release survives real SQLite contention · cleanup=" + cleanup, async () => {
  const f = fixture(() => []), { store, flowId } = f;
  const db = new Database(store.dbPath);
  const fresh = new URL("../../src/core/store.ts", import.meta.url).href;
  const acquire = () => execFileSync(process.execPath, ["-e", `import { EnhanceStore } from ${JSON.stringify(fresh)};
    const s = new EnhanceStore(process.argv[1]); s.acquireProjectFlowLease(process.argv[2]); s.close();`, store.dbPath, flowId],
    { stdio: "pipe", encoding: "utf8", timeout: 5000 });
  const operation = () => {
    expect(acquire).toThrow();
    db.exec("BEGIN IMMEDIATE");
  };
  try {
    expect(isSqliteBusyError({ code: "SQLITE_BUSY_RECOVERY" })).toBe(true);
    if (cleanup) {
      store.saveFlowCheckpoint({ ...store.getFlowCheckpoint(flowId)!, status: "interrupted" });
      expect(store.cancelFlowCheckpoint(flowId, undefined, undefined, operation).cancelled).toBe(true);
    } else store.withPublication(flowId, operation);
    expect(db.query("SELECT 1 FROM project_leases WHERE lease_key=?").get(cleanup ? "cleanup:" + flowId : "publication")).toBeTruthy();
    const key = cleanup ? "cleanup:" + flowId : "publication";
    const claim = db.query("SELECT lease_token FROM project_leases WHERE lease_key=?").get(key) as { lease_token: string };
    const marker = store.dbPath + ".released-" + claim.lease_token;
    expect(existsSync(marker)).toBe(false);
    for (let i = 0; i < 100 && !existsSync(marker); i++) await Bun.sleep(20);
    expect(existsSync(marker)).toBe(true);
    store.close();
    db.exec("ROLLBACK");
    expect(acquire).not.toThrow();
    expect(existsSync(marker)).toBe(false);
    expect(db.query("SELECT 1 FROM project_leases WHERE lease_key=?").get(cleanup ? "cleanup:" + flowId : "publication")).toBeNull();
  } finally { db.close(); }
});

test("a permanent release failure emits a diagnostic without scheduling another attempt", () => {
  const f = fixture(() => []), empty = path.join(f.cwd, ".omp-enhance", "empty.sqlite"), token = randomUUID();
  new Database(empty).close();
  const timer = spyOn(globalThis, "setTimeout");
  try {
    finishLease(empty, "publication", token); // Missing lease table is permanent for this connection.
    expect(timer).not.toHaveBeenCalled();
    expect(existsSync(empty + ".released-" + token)).toBe(true);
    expect(getRecentDiagnostics().at(-1)?.scope).toBe("store:lease_release");
  } finally { timer.mockRestore(); }
});
