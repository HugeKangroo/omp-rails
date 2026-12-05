import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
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

test("schema 32 migration keeps history and GC only unlinks owned completed pairs beyond the newest 50", () => {
  const { cwd, store } = setup();
  const dir = path.join(cwd, ".omp-enhance", "jobs");
  mkdirSync(dir, { recursive: true });
  const make = (jobId: string, i: number): BackgroundJob => ({
    jobId, mandateId: null, hypothesisId: null, command: "true", cwd, pid: 0, pgid: 0,
    logPath: path.join(dir, jobId + ".log"), exitFilePath: path.join(dir, jobId + ".exit"),
    status: i % 2 ? "failed" : "completed", exitCode: i % 2, startedAt: new Date(0).toISOString(), endedAt: new Date(i).toISOString(),
  });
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
  for (let i = 0; i < 51; i++) {
    const jobId = String(i);
    store.saveJob({
      jobId, mandateId: null, hypothesisId: null, command: "true", cwd, pid: 0, pgid: 0,
      logPath: path.join(dir, jobId + ".log"), exitFilePath: path.join(dir, jobId + ".exit"),
      status: "completed", exitCode: 0, startedAt: new Date(0).toISOString(), endedAt: new Date(i).toISOString(),
    });
  }
  writeFileSync(path.join(dir, "0.log"), "foreign");
  reconcileJobs(store);
  expect(readFileSync(path.join(dir, "0.log"), "utf8")).toBe("foreign");
});
