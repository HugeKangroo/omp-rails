import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { saveJobTx } from "../../src/core/store-jobs.ts";
import { pruneJobFiles } from "../../src/jobs/job-lifecycle.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { BackgroundJob } from "../../src/core/types.ts";
import { cancelJobAsync, reconcileJobs, reconcileSingleJob, startBackgroundJob } from "../../src/jobs/runner.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
function setup() {
  const cwd = mkdtempSync(path.join(tmpdir(), "job-group-"));
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
  cleanup.push(() => { store.close(); rmSync(cwd, { recursive: true, force: true }); });
  return { cwd, store };
}
function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(10);
  expect(check()).toBe(true);
}

test("an exited wrapper with a live TERM-resistant orphan remains active until group exit", async () => {
  const { cwd, store } = setup();
  const job = startBackgroundJob({ cwd, store, command: "sh -c 'trap \"\" TERM; echo $$ > child; exec sleep 30' & wait", idempotencyKey: "one" });
  cleanup.push(() => { if (alive(-job.pgid)) process.kill(-job.pgid, "SIGKILL"); });
  const marker = path.join(cwd, "child");
  await until(() => existsSync(marker) && !!readFileSync(marker, "utf8").trim());
  const child = Number(readFileSync(marker, "utf8"));
  process.kill(job.pid, "SIGKILL");
  await until(() => !alive(job.pid));
  writeFileSync(job.exitFilePath, "0\n");
  expect(alive(child)).toBe(true);
  expect(reconcileSingleJob(store, job.jobId)?.status).toBe("running");
  expect(startBackgroundJob({ cwd, store, command: job.command, idempotencyKey: "one" }).jobId).toBe(job.jobId);
  const pending = cancelJobAsync(store, job.jobId, { graceMs: 90 });
  expect(store.getJob(job.jobId)?.status).toBe("cancelling");
  expect(store.getJob(job.jobId)?.endedAt).toBeNull();
  expect(() => startBackgroundJob({ cwd, store, command: job.command, idempotencyKey: "one" })).toThrow("cancelling");
  const stopped = await pending;
  expect(stopped.status).toBe("cancelled");
  await until(() => !alive(-job.pgid) && !alive(child));
  expect(reconcileSingleJob(store, job.jobId)?.endedAt).toBeTruthy();
});

test("restart resumes a pending cancellation and cannot confuse a late exit receipt with completion", async () => {
  const { cwd, store } = setup();
  const job = startBackgroundJob({ cwd, store, command: "sleep 30" });
  cleanup.push(() => { if (alive(-job.pgid)) process.kill(-job.pgid, "SIGKILL"); });
  store.transitionJobStatus(job.jobId, ["running"], { status: "cancelling", cancelRequestedAt: new Date(0).toISOString() });
  writeFileSync(job.exitFilePath, "0");
  store.close();
  const peer = new EnhanceStore(store.dbPath);
  try {
    expect(reconcileSingleJob(peer, job.jobId)?.status).toBe("cancelling");
    await until(() => !alive(-job.pgid));
    expect(reconcileJobs(peer)[0]?.status).toBe("cancelled");
    expect(peer.getJob(job.jobId)?.endedAt).toBeTruthy();
  } finally { peer.close(); }
});

function endedJob(cwd: string, jobId: string, i: number): BackgroundJob {
  const dir = path.join(cwd, ".omp-enhance", "jobs");
  return {
    jobId, mandateId: null, hypothesisId: null, command: "true", cwd, pid: 0, pgid: 0,
    logPath: path.join(dir, jobId + ".log"), exitFilePath: path.join(dir, jobId + ".exit"),
    status: i % 2 ? "failed" : "completed", exitCode: i % 2, startedAt: new Date(0).toISOString(), endedAt: new Date(i).toISOString(),
  };
}

test("schema 32 migration keeps history and GC only unlinks owned completed pairs beyond the newest 50", () => {
  const { cwd, store } = setup();
  const dir = path.join(cwd, ".omp-enhance", "jobs");
  mkdirSync(dir, { recursive: true });
  const make = (jobId: string, i: number) => endedJob(cwd, jobId, i);
  for (let i = 0; i < 53; i++) {
    const job = make(String(i), i);
    store.saveJob(job);
    writeFileSync(job.logPath, "log");
    writeFileSync(job.exitFilePath, "exit");
  }
  const other = path.join(cwd, "unrelated");
  writeFileSync(other, "safe");
  store.saveJob({ ...make("outside", 0), logPath: other });
  store.saveJob({ ...make("pending", 0), status: "unknown" });
  writeFileSync(path.join(dir, "pending.log"), "preserve");
  symlinkSync(other, path.join(dir, "unowned.log"));
  store.close();
  const db = new Database(store.dbPath);
  try { db.exec("ALTER TABLE jobs DROP COLUMN cancel_requested_at; PRAGMA user_version = 32"); } finally { db.close(); }
  const peer = new EnhanceStore(store.dbPath);
  try {
    peer.saveJob(make("outside", 0));
    expect(reconcileJobs(peer)).toHaveLength(55);
    for (const ext of ["log", "exit"]) {
      expect(existsSync(path.join(dir, "2." + ext))).toBe(false);
      expect(existsSync(path.join(dir, "3." + ext))).toBe(true);
      expect(existsSync(path.join(dir, "52." + ext))).toBe(true);
    }
    expect(existsSync(path.join(dir, "pending.log"))).toBe(true);
    expect(readFileSync(path.join(dir, "unowned.log"), "utf8")).toBe("safe");
    expect(peer.getJob("0")?.status).toBe("completed");
  } finally { peer.close(); }
});

test("denied signals leave an unconfirmed cancellation pending until a later reconciliation", async () => {
  const { cwd, store } = setup();
  const job = startBackgroundJob({ cwd, store, command: "sleep 30" });
  cleanup.push(() => { if (alive(-job.pgid)) process.kill(-job.pgid, "SIGKILL"); });
  const kill = process.kill;
  try {
    process.kill = ((pid, signal) => {
      if (pid === -job.pgid && signal !== 0) throw Object.assign(new Error("test denial"), { code: "EPERM" });
      return kill(pid, signal);
    }) as typeof process.kill;
    const result = await cancelJobAsync(store, job.jobId);
    expect(result.status).toBe("cancelling");
    expect(result.endedAt).toBeNull();
    expect(alive(-job.pgid)).toBe(true);
  } finally { process.kill = kill; }
  reconcileSingleJob(store, job.jobId);
  await until(() => !alive(-job.pgid));
  expect(reconcileSingleJob(store, job.jobId)?.status).toBe("cancelled");
});

test("copied job metadata cannot prune another project's logs even when its paths match its IDs", () => {
  const { store } = setup(), { cwd } = setup();
  const dir = path.join(cwd, ".omp-enhance", "jobs");
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 51; i++) store.saveJob(endedJob(cwd, String(i), i));
  writeFileSync(path.join(dir, "0.log"), "foreign");
  reconcileJobs(store);
  expect(readFileSync(path.join(dir, "0.log"), "utf8")).toBe("foreign");
});

test("job GC shares retention across workspace aliases and canonical worktree paths", () => {
  const { cwd } = setup();
  // Model /var -> /private/var independently of the machine running the test.
  const project = path.join(cwd, "private", "var", "project");
  const alias = path.join(cwd, "var");
  mkdirSync(project, { recursive: true });
  symlinkSync(path.dirname(project), alias);
  const linked = path.join(alias, "project");
  const store = new EnhanceStore(path.join(linked, ".omp-enhance", "state.sqlite"));
  cleanup.push(() => store.close());
  const tree = path.join(linked, ".omp-enhance", "worktrees", "flow", "node");
  mkdirSync(path.join(tree, ".omp-enhance", "jobs"), { recursive: true });
  const old = endedJob(realpathSync(tree), "old", 1), fresh = endedJob(tree, "fresh", 2);
  // The recorded path may use a different spelling than the job cwd.
  old.exitFilePath = path.join(tree, ".omp-enhance", "jobs", "old.exit");
  for (const job of [old, fresh]) {
    store.saveJob(job);
    writeFileSync(job.logPath, "log");
    writeFileSync(job.exitFilePath, "exit");
  }
  pruneJobFiles(store, 1);
  expect([old.logPath, old.exitFilePath].map(file => existsSync(file))).toEqual([false, false]);
  expect([fresh.logPath, fresh.exitFilePath].map(file => existsSync(file))).toEqual([true, true]);
});

for (const redirect of ["worktrees", "jobs"]) {
  test(`job GC refuses a redirected internal ${redirect} directory`, () => {
    const { cwd, store } = setup(), outside = setup().cwd;
    const trees = path.join(cwd, ".omp-enhance", "worktrees");
    const tree = path.join(trees, "node");
    const dir = path.join(tree, ".omp-enhance", "jobs");
    const link = redirect === "worktrees" ? trees : dir;
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(outside, link);
    if (redirect === "worktrees") mkdirSync(dir, { recursive: true });
    const job = endedJob(tree, "preserve", 1);
    store.saveJob(job);
    writeFileSync(job.logPath, "foreign");
    pruneJobFiles(store, 0);
    expect(readFileSync(job.logPath, "utf8")).toBe("foreign");
  });
}

test("job GC leaves a matching log symlink untouched", () => {
  const { cwd, store } = setup(), job = endedJob(cwd, "linked", 1);
  store.saveJob(job);
  mkdirSync(path.dirname(job.logPath), { recursive: true });
  const target = path.join(cwd, "other");
  writeFileSync(target, "foreign");
  symlinkSync(target, job.logPath);
  pruneJobFiles(store, 0);
  expect(readFileSync(job.logPath, "utf8")).toBe("foreign");
});

test("saveJob writes and preserves the cancellation timestamp through replacements", () => {
  const { cwd, store } = setup(), job = endedJob(cwd, "cancel", 1);
  const first = new Date(10).toISOString(), next = new Date(20).toISOString();
  store.saveJob({ ...job, status: "cancelling", endedAt: null, mandateRev: 3, cancelRequestedAt: first });
  expect(store.getJob(job.jobId)?.cancelRequestedAt).toBe(first);
  store.saveJob({ ...job, status: "cancelled" });
  expect(store.getJob(job.jobId)).toMatchObject({ cancelRequestedAt: first, mandateRev: 3 });
  store.saveJob({ ...job, status: "cancelled", cancelRequestedAt: next });
  expect(store.getJob(job.jobId)?.cancelRequestedAt).toBe(next);
});

test("saveJobTx tolerates legacy jobs without cancellation or revision columns", () => {
  const { cwd, store } = setup(), job = endedJob(cwd, "legacy", 1);
  store.saveJob({ ...job, mandateRev: 7 });
  store.close();
  const db = new Database(store.dbPath);
  try {
    db.exec("ALTER TABLE jobs DROP COLUMN cancel_requested_at");
    saveJobTx(db, { ...job, status: "cancelled", cancelRequestedAt: new Date().toISOString() });
    expect(db.query("SELECT status, mandate_rev FROM jobs").get()).toEqual({ status: "cancelled", mandate_rev: 7 });
    const reservation: BackgroundJob = { ...job, jobId: "reserved", status: "running", endedAt: null };
    saveJobTx(db, reservation);
    saveJobTx(db, { ...reservation, pid: 321 });
    expect(db.query("SELECT pid FROM jobs WHERE job_id = 'reserved'").get()).toEqual({ pid: 321 });
    db.exec("ALTER TABLE jobs DROP COLUMN mandate_rev");
    saveJobTx(db, { ...job, status: "failed" });
    expect(db.query("SELECT status FROM jobs WHERE job_id = 'legacy'").get()).toEqual({ status: "failed" });
  } finally { db.close(); }
});
