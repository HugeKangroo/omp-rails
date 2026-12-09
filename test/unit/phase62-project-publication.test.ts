import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { EnhanceStore } from "../../src/core/store.ts";
import { advanceReceipt, beginApply, readUndo } from "../../src/flow/change-refs.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { planFlowChanges } from "../../src/flow/flow-changes.ts";
import { compileFanOutJoin } from "../../src/flow/graph.ts";
import { clearDeliveryFixtures, dev, fixture, git } from "./delivery-graph-fixture.ts";
import { preview } from "./preview-fixture.ts";

afterEach(clearDeliveryFixtures);
function answer(dir: string, id: string) { writeFileSync(path.join(dir, id), id); return [id]; }

for (const busy of [true, false]) test("automatic landing upgrades its scoped lease, peer writer present=" + busy, async () => {
  const spec = compileFanOutJoin({
    goal: "two files", merge: { landingMode: "apply" },
    shards: ["a", "b"].map(id => ({ id, brief: id, role: dev.id, workspace: "worktree", writableScope: [id] })),
  });
  const f = fixture(answer, spec), peer = new EnhanceStore(f.store.dbPath);
  try {
    const own = f.store.acquireScopedFlowLease(f.flowId, "write_worktree");
    if (busy) {
      // Simulate a legacy/external active_flow row racing publication to verify defense-in-depth inside withPublicationLease.
      const db = new Database(f.store.dbPath);
      const now = new Date().toISOString();
      db.query(
        "INSERT OR REPLACE INTO project_leases (lease_key, flow_id, owner_pid, owner_start_token, lease_token, acquired_at, heartbeat_at, expires_at) VALUES ('active_flow', 'other', ?, NULL, 'tok-other', ?, ?, ?)",
      ).run(process.pid, now, now, new Date(Date.now() + 60_000).toISOString());
      db.close();
    }
    const result = await executeFlowGraph(f.input);
    expect(f.store.getProjectFlowLease(f.flowId)?.leaseToken).toBe(own.leaseToken);
    expect(existsSync(path.join(f.cwd, "a"))).toBe(!busy);
    expect(existsSync(path.join(f.cwd, "b"))).toBe(!busy);
    if (busy) {
      expect(result.status).toBe("waiting_input");
      expect(result.finalState.pendingLanding?.previewBranch).toBeTruthy();
      expect(readUndo(f.cwd, f.flowId)).toBeUndefined();
      expect(peer.getProjectFlowLease()?.flowId).toBe("other");
    } else {
      expect(result.status).toBe("completed");
      expect(readUndo(f.cwd, f.flowId)?.phase).toBe("applied");
    }
  } finally { peer.close(); }
}, 30_000);

test("read, stale and foreign tokens cannot upgrade; upgrading a main writer preserves its original token", () => {
  const f = fixture(answer), id = f.flowId;
  const reader = f.store.acquireScopedFlowLease(id, "read");
  expect(() => f.store.withPublication(id, () => {}, reader.leaseToken)).toThrow();
  f.store.releaseProjectFlowLease(id, reader.leaseToken);
  const writer = f.store.acquireProjectFlowLease(id);
  expect(() => f.store.withPublication(id, () => {}, reader.leaseToken)).toThrow();
  expect(() => f.store.withPublication("other", () => {}, writer.leaseToken)).toThrow();
  f.store.withPublication(id, verify => {
    expect(() => f.store.acquireScopedFlowLease(id, "write_main")).toThrow();
    verify();
  }, writer.leaseToken);
  expect(f.store.getProjectFlowLease(id)?.leaseToken).toBe(writer.leaseToken);
});

test("a preview with identical paths cannot publish over an unresolved intent", async () => {
  const f = await preview(), frozen = f.state.previewBase!;
  const prior = beginApply(f.cwd, "earlier", frozen.base, f.state.mergedCommitSha!, frozen.index);
  expect(() => f.reopen().apply!.run()).toThrow("相交");
  expect(readUndo(f.cwd, "earlier")?.oid).toBe(prior.oid);
  expect(readUndo(f.cwd, f.flowId)).toBeUndefined();
  expect(readFileSync(path.join(f.cwd, "old.txt"), "utf8")).toBe("dirty before launch\n");
}, 30_000);

// Create distinct immutable tips without changing the main index or files.
function tip(cwd: string, base: string, files: Record<string, string>) {
  const dir = mkdtempSync(path.join(cwd, ".omp-enhance", "fixture-"));
  const run = (args: string[], input?: string) => execFileSync("git", args, {
    cwd, input, env: { ...process.env, GIT_INDEX_FILE: path.join(dir, "index") }, encoding: "utf8",
  }).trim();
  run(["read-tree", base]);
  for (const [name, contents] of Object.entries(files)) {
    const oid = run(["hash-object", "-w", "--stdin"], contents);
    run(["update-index", "--add", "--cacheinfo", "100644", oid, name]);
  }
  return run(["commit-tree", run(["write-tree"]), "-p", base, "-m", "candidate"]);
}

test("intersecting pending paths block; independent paths publish and recover independently", () => {
  const { cwd, manager, store } = fixture(answer);
  const base = git(cwd, "rev-parse", "HEAD"), index = git(cwd, "write-tree");
  const prior = tip(cwd, base, { "old.txt": "first", one: "one" });
  beginApply(cwd, "earlier", base, prior, index);
  const publish = (id: string, files: Record<string, string>) => manager.applyVerifiedCommitToMain({
    cwd, store, flowId: id, landingBaseRef: base, baseIndexSha: index, commitSha: tip(cwd, base, files),
  });
  expect(publish("partial", { one: "one", two: "two" }).error).toContain("相交");
  expect(existsSync(path.join(cwd, "two"))).toBe(false);
  expect(publish("separate", { three: "three" }).ok).toBe(true);
  planFlowChanges(cwd, "earlier").undo!.run();
  expect(readFileSync(path.join(cwd, "three"), "utf8")).toBe("three");
  expect(readUndo(cwd, "separate")?.phase).toBe("applied");
  planFlowChanges(cwd, "separate").undo!.run();
  expect(existsSync(path.join(cwd, "three"))).toBe(false);
});

test("equal file bytes do not restore ownership to an older applied receipt", () => {
  const { cwd } = fixture(answer);
  const base = git(cwd, "rev-parse", "HEAD"), index = git(cwd, "write-tree");
  const same = tip(cwd, base, { "old.txt": "reviewed" });
  const first = advanceReceipt(cwd, beginApply(cwd, "first", base, same, index), "applied");
  const second = advanceReceipt(cwd, beginApply(cwd, "second", base, same, index), "applied");
  writeFileSync(path.join(cwd, "old.txt"), "reviewed");
  expect(() => planFlowChanges(cwd, "first").undo!.run()).toThrow("相交");
  expect(readUndo(cwd, "first")?.oid).toBe(first.oid);
  expect(readUndo(cwd, "second")?.oid).toBe(second.oid);
  expect(readFileSync(path.join(cwd, "old.txt"), "utf8")).toBe("reviewed");
});

test("completed release retries after SQLite contention, while the active callback remains exclusive", async () => {
  const f = fixture(answer), peer = new EnhanceStore(f.store.dbPath), lock = new Database(f.store.dbPath);
  try {
    f.store.withPublication(f.flowId, verify => {
      expect(() => peer.acquireProjectFlowLease("early")).toThrow();
      const active = peer.listActiveFlowLeases().find(row => row.leaseKey === "publication")!;
      expect(peer.releaseProjectFlowLease(active.flowId, active.leaseToken)).toBe(false);
      peer.releaseFlowOwnership(active.flowId, undefined, active.leaseToken);
      verify();
      lock.exec("BEGIN IMMEDIATE");
    });
    f.store.close();
    expect(lock.query("SELECT 1 FROM project_leases WHERE lease_key='publication'").get()).toBeTruthy();
    lock.exec("ROLLBACK");
    for (let i = 0; i < 100 && lock.query("SELECT 1 FROM project_leases WHERE lease_key='publication'").get(); i++) {
      await Bun.sleep(20);
    }
    expect(lock.query("SELECT 1 FROM project_leases WHERE lease_key='publication'").get()).toBeNull();
    peer.acquireScopedFlowLease("next", "write_main");
    expect(peer.getProjectFlowLease()?.flowId).toBe("next");
  } finally { peer.close(); lock.close(); }
});
