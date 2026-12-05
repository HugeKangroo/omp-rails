import { spawn, spawnSync } from "node:child_process";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { EnhanceStore } from "../../src/core/store.ts";
import {
  cancelJob,
  cancelJobsByIds,
  readJobLogTail,
  reconcileJobs,
  startBackgroundJob,
  type StartBackgroundJobInput,
} from "../../src/jobs/runner.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omp-enhance-jobs-"));
  tempDirs.push(dir);
  return dir;
}

// These fixtures run foreground commands, so reaping their wrapper also ends their group.
function observeJobWrappers() {
  const exits: Promise<unknown[]>[] = [];
  const spawnImpl = ((...args: Parameters<typeof spawn>) => {
    const child = spawn(...args);
    exits.push(once(child, "exit"));
    return child;
  }) as typeof spawn;
  return {
    start: (input: Omit<StartBackgroundJobInput, "spawnImpl">) => startBackgroundJob({ ...input, spawnImpl }),
    waitForExit: () => Promise.all(exits),
  };
}

async function waitUntil(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition.");
    await Bun.sleep(20);
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("background jobs (src/jobs/runner.ts)", () => {
  test("reconciles a completed job across a store restart and records process identity", async () => {
    const cwd = tempDir();
    const dbPath = path.join(cwd, "state.sqlite");
    const store = new EnhanceStore(dbPath);
    let jobId: string;
    const wrappers = observeJobWrappers();
    try {
      const job = wrappers.start({
        store,
        cwd,
        command: 'sleep 0.12 && echo "epoch_loss=0.12"',
      });
      jobId = job.jobId;
      expect(job.status).toBe("running");
      expect(job.exitCode).toBeNull();
      expect(job.pid).toBeGreaterThan(0);
      expect(job.pgid).toBe(job.pid);
      expect(job.ownerPid).toBe(process.pid);
      expect(store.getJob(job.jobId)?.status).toBe("running");
    } finally {
      store.close();
    }

    await wrappers.waitForExit();
    const restarted = new EnhanceStore(dbPath);
    try {
      const jobs = reconcileJobs(restarted);
      const completed = jobs.find((job) => job.jobId === jobId);
      expect(completed?.status).toBe("completed");
      expect(completed?.exitCode).toBe(0);
      expect(completed?.endedAt).not.toBeNull();
      expect(readJobLogTail(completed!)).toContain("epoch_loss=0.12");
      expect(restarted.listJobs("running")).toEqual([]);
    } finally {
      restarted.close();
    }
  });

  test("keeps a published exit receipt pending until the job group exits", async () => {
    const cwd = tempDir();
    const control = tempDir();
    const gate = path.join(control, "release");
    const shellBin = path.join(control, "shell");
    expect(spawnSync("mkfifo", [gate]).status).toBe(0);
    // Run the real wrapper to publish its receipt, then hold the group leader at the FIFO.
    writeFileSync(shellBin, [
      "#!/bin/sh", '/bin/sh "$@"', "status=$?", 'IFS= read -r release < "${0%/*}/release"', 'exit "$status"',
    ].join("\n"), { mode: 0o700 });
    const store = new EnhanceStore(path.join(control, "state.sqlite"));
    const wrappers = observeJobWrappers();
    try {
      const job = wrappers.start({ store, cwd, command: "true", shellBin });
      const release = await open(gate, "w"); // Pairs with the reader only after receipt publication.
      let receipt;
      try {
        receipt = await Bun.file(job.exitFilePath).json();
        expect(receipt).toMatchObject({ jobId: job.jobId, exitCode: 0 });
        expect(receipt.terminalTreeFingerprint).toMatch(/^[a-f0-9]{64}$/);
        reconcileJobs(store);
        expect(store.getJob(job.jobId)).toMatchObject({ status: "running", exitCode: null, endedAt: null });
      } finally {
        await release.close();
        await wrappers.waitForExit();
      }

      reconcileJobs(store);
      expect(store.getJob(job.jobId)).toMatchObject({
        status: "completed", exitCode: 0, endedAt: receipt.endedAt,
        terminalTreeFingerprint: receipt.terminalTreeFingerprint,
      });
    } finally {
      store.close();
    }
  });

  test("captures accurate exit codes for exit N, set -e failures, exec, and syntax errors", async () => {
    const cwd = tempDir();
    const store = new EnhanceStore(path.join(cwd, "state.sqlite"));
    try {
      const wrappers = observeJobWrappers();
      const explicitExit = wrappers.start({ store, cwd, command: "echo before_exit; exit 42" });
      const errexitJob = wrappers.start({ store, cwd, command: "set -e\nfalse\necho never_printed" });
      const execJob = wrappers.start({ store, cwd, command: 'exec printf "exec_replaced_ok\\n"' });
      const syntaxJob = wrappers.start({ store, cwd, command: "if [" });

      await wrappers.waitForExit();
      reconcileJobs(store);

      const j1 = store.getJob(explicitExit.jobId)!;
      expect(j1.status).toBe("failed");
      expect(j1.exitCode).toBe(42);
      expect(readJobLogTail(j1)).toContain("before_exit");

      const j2 = store.getJob(errexitJob.jobId)!;
      expect(j2.status).toBe("failed");
      expect(j2.exitCode).toBe(1);
      expect(readJobLogTail(j2)).not.toContain("never_printed");

      const j3 = store.getJob(execJob.jobId)!;
      expect(j3.status).toBe("completed");
      expect(j3.exitCode).toBe(0);
      expect(readJobLogTail(j3)).toContain("exec_replaced_ok");

      const j4 = store.getJob(syntaxJob.jobId)!;
      expect(j4.status).toBe("failed");
      expect(j4.exitCode).not.toBe(0);
      expect(j4.exitCode).not.toBeNull();
    } finally {
      store.close();
    }
  });

  test("does not shell-expand $VAR or backticks in cwd and sets OMP_ENHANCE_SUBPROCESS=1", async () => {
    const root = tempDir();
    const markerFile = path.join(root, "pwned");
    const trickyCwd = path.join(root, `dir-$HOME-\`touch "${markerFile}"\``);
    mkdirSync(trickyCwd, { recursive: true });
    const wrappers = observeJobWrappers();
    const prevCmdOut = process.env.OMP_ENHANCE_CMD_OUT;
    process.env.OMP_ENHANCE_CMD_OUT = path.join(root, "should-not-inherit.out");

    const store = new EnhanceStore(path.join(root, "state.sqlite"));
    try {
      const job = wrappers.start({
        store,
        cwd: trickyCwd,
        command: 'printf "sub=%s|out=%s\\n" "$OMP_ENHANCE_SUBPROCESS" "$OMP_ENHANCE_CMD_OUT"',
      });
      await wrappers.waitForExit();
      reconcileJobs(store);

      const done = store.getJob(job.jobId)!;
      expect(done.status).toBe("completed");
      expect(done.exitCode).toBe(0);
      expect(existsSync(markerFile)).toBe(false);
      expect(readJobLogTail(done)).toContain("sub=1|out=");
    } finally {
      if (prevCmdOut === undefined) delete process.env.OMP_ENHANCE_CMD_OUT;
      else process.env.OMP_ENHANCE_CMD_OUT = prevCmdOut;
      store.close();
    }
  });

  test("falls through to liveness check when .exit is 0-byte or corrupt instead of wedging running", async () => {
    const cwd = tempDir();
    const store = new EnhanceStore(path.join(cwd, "state.sqlite"));
    try {
      const job = startBackgroundJob({ store, cwd, command: "sleep 30" });
      try {
        process.kill(-job.pgid, "SIGKILL");
      } catch {}
      await waitUntil(() => !processAlive(job.pid));

      // Simulate disk-full / crash leaving an empty 0-byte .exit file on disk.
      writeFileSync(job.exitFilePath, "", "utf8");
      reconcileJobs(store);

      const reconciled = store.getJob(job.jobId)!;
      expect(reconciled.status).toBe("unknown");
      expect(reconciled.endedAt).not.toBeNull();
    } finally {
      store.close();
    }
  });

  test("protects unrelated processes from cancelJob when PID was reused after crash", async () => {
    const cwd = tempDir();
    const store = new EnhanceStore(path.join(cwd, "state.sqlite"));
    const bystander = spawn("sh", ["-c", "sleep 30"], { stdio: "ignore", detached: true });
    bystander.unref();
    const reusedPid = bystander.pid!;

    try {
      expect(processAlive(reusedPid)).toBe(true);
      store.saveJob({
        jobId: "stale-pid-reused-job",
        mandateId: null,
        hypothesisId: null,
        command: "python old_train.py",
        cwd,
        pid: reusedPid,
        pgid: reusedPid,
        ownerPid: 999999,
        processStartToken: "ps:Mon Jan  1 00:00:00 1990",
        logPath: path.join(cwd, "stale.log"),
        exitFilePath: path.join(cwd, "stale.exit"),
        status: "running",
        exitCode: null,
        startedAt: new Date(Date.now() - 3600_000).toISOString(),
        endedAt: null,
      });

      const result = cancelJob(store, "stale-pid-reused-job");
      // Mismatched processStartToken proves PID reuse: job becomes unknown and bystander is untouched!
      expect(result.status).toBe("unknown");
      expect(processAlive(reusedPid)).toBe(true);
    } finally {
      try {
        process.kill(-reusedPid, "SIGKILL");
      } catch {
        try { process.kill(reusedPid, "SIGKILL"); } catch {}
      }
      store.close();
    }
  });

  test("terminates grandchild processes and escalates SIGTERM -> SIGKILL without ESRCH crashes", async () => {
    const cwd = tempDir();
    const store = new EnhanceStore(path.join(cwd, "state.sqlite"));
    const pidRecordPath = path.join(cwd, "grandchild.pid");
    const job = startBackgroundJob({
      store,
      cwd,
      command: `sh -c 'trap "" TERM; echo $$ > "${pidRecordPath}"; sleep 30' & wait`,
    });
    let grandchildPid = 0;

    try {
      await waitUntil(() => existsSync(pidRecordPath));
      await waitUntil(() => {
        const text = Bun.file(pidRecordPath);
        return text.size > 0;
      });
      const rawPid = await Bun.file(pidRecordPath).text();
      grandchildPid = Number.parseInt(rawPid.trim(), 10);
      expect(grandchildPid).toBeGreaterThan(0);
      expect(processAlive(grandchildPid)).toBe(true);

      const cancelled = cancelJob(store, job.jobId, { graceMs: 60 });
      expect(cancelled.status).toBe("cancelled");
      expect(cancelled.endedAt).not.toBeNull();
      expect(store.getJob(job.jobId)?.status).toBe("cancelled");

      // Grandchild ignored SIGTERM, so escalation must SIGKILL the process group cleanly.
      await waitUntil(() => !processAlive(job.pid) && !processAlive(grandchildPid), 3000);
      expect(processAlive(job.pid)).toBe(false);
      expect(processAlive(grandchildPid)).toBe(false);
    } finally {
      for (const pid of [job.pgid, grandchildPid]) {
        if (pid > 0) {
          try { process.kill(-pid, "SIGKILL"); } catch {}
          try { process.kill(pid, "SIGKILL"); } catch {}
        }
      }
      store.close();
    }
  });

  test("reads trailing bytes from large logs and strips split UTF-8 continuation bytes cleanly", () => {
    const cwd = tempDir();
    const logPath = path.join(cwd, "huge.log");
    const prefix = "x".repeat(256 * 1024);
    const tailBlock = "训练轮次完成：指标正常 🚀\n".repeat(20);
    writeFileSync(logPath, prefix + tailBlock, "utf8");

    const fakeJob = {
      jobId: "tail-test",
      mandateId: null,
      hypothesisId: null,
      command: "echo",
      cwd,
      pid: 1,
      pgid: 1,
      logPath,
      exitFilePath: path.join(cwd, "huge.exit"),
      status: "completed" as const,
      exitCode: 0,
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
    };

    // Test multiple byte offsets to ensure mid-codepoint UTF-8 splits never produce U+FFFD.
    for (const maxBytes of [37, 38, 39, 40, 41, 128]) {
      const tail = readJobLogTail(fakeJob, maxBytes);
      expect(tail.length).toBeGreaterThan(0);
      expect(tail.includes("\uFFFD")).toBe(false);
      expect(tailBlock.endsWith(tail)).toBe(true);
    }
  });

  test("cancelJobsByIds cancels only still-running jobs and ignores completed, duplicate, or missing IDs (F-C2)", async () => {
    const cwd = tempDir();
    const store = new EnhanceStore(path.join(cwd, "state.sqlite"));
    const wrappers = observeJobWrappers();
    const completedJob = wrappers.start({ store, cwd, command: 'sleep 0.02 && echo "done_ok"' });
    const runningJob = startBackgroundJob({ store, cwd, command: "sleep 30" });

    try {
      await wrappers.waitForExit();

      const cancelled = cancelJobsByIds(
        store,
        ["", "   ", "missing-job-id", completedJob.jobId, runningJob.jobId, runningJob.jobId],
        { graceMs: 40 },
      );

      expect(cancelled).toHaveLength(1);
      expect(cancelled[0]!.jobId).toBe(runningJob.jobId);
      expect(cancelled[0]!.status).toBe("cancelled");

      const preservedCompleted = store.getJob(completedJob.jobId)!;
      expect(preservedCompleted.status).toBe("completed");
      expect(preservedCompleted.exitCode).toBe(0);

      expect(store.getJob(runningJob.jobId)?.status).toBe("cancelled");
      await waitUntil(() => !processAlive(runningJob.pid), 3000);
    } finally {
      try { process.kill(-runningJob.pgid, "SIGKILL"); } catch {}
      try { process.kill(runningJob.pid, "SIGKILL"); } catch {}
      store.close();
    }
  });

  test("aborts before spawning on invalid mandateId FK with 0 side effects, and records queryable failed row on spawn failure (P1-5)", async () => {
    const cwd = tempDir();
    const store = new EnhanceStore(path.join(cwd, "state.sqlite"));
    const sideEffectFile = path.join(cwd, "should-never-exist.marker");
    const retryCounterFile = path.join(cwd, "retry-executions.log");

    try {
      // 1) Invalid mandateId FK fails BEFORE spawning process or writing job files -> 0 side effects, 0 rows!
      expect(() =>
        startBackgroundJob({
          store,
          cwd,
          mandateId: "invalid-missing-mandate-id",
          command: `printf "leaked\\n" > "${sideEffectFile}"`,
        }),
      ).toThrow();
      await Bun.sleep(80);
      expect(existsSync(sideEffectFile)).toBe(false);
      expect(existsSync(path.join(cwd, ".omp-enhance", "jobs"))).toBe(false);
      expect(store.listJobs()).toEqual([]);

      // 2) Simulated spawn failure AFTER DB pre-registration leaves a queryable status="failed" row & log diagnostic!
      const validMandate = store.upsertMandate({ goal: "Run supervised training" });
      expect(() =>
        startBackgroundJob({
          store,
          cwd,
          mandateId: validMandate.id,
          command: `printf "leaked\\n" > "${sideEffectFile}"`,
          spawnImpl: (() => {
            throw new Error("EAGAIN: simulated OS fork exhaustion");
          }) as unknown as typeof spawn,
        }),
      ).toThrow(/EAGAIN: simulated OS fork exhaustion/);
      expect(existsSync(sideEffectFile)).toBe(false);

      const failedJobs = store.listJobs();
      expect(failedJobs).toHaveLength(1);
      expect(failedJobs[0]!.status).toBe("failed");
      expect(failedJobs[0]!.exitCode).toBe(-1);
      expect(failedJobs[0]!.endedAt).not.toBeNull();
      expect(failedJobs[0]!.pid).toBe(0);
      expect(readJobLogTail(failedJobs[0]!)).toContain("EAGAIN: simulated OS fork exhaustion");

      // Also verify missing shell binary (child.pid undefined) transitions pre-registered row to status="failed"
      expect(() =>
        startBackgroundJob({
          store,
          cwd,
          mandateId: validMandate.id,
          command: `printf "leaked\\n" > "${sideEffectFile}"`,
          shellBin: "/nonexistent/omp-missing-sh-binary",
        }),
      ).toThrow(/Failed to spawn background job process/);
      expect(existsSync(sideEffectFile)).toBe(false);
      expect(store.listJobs("failed")).toHaveLength(2);

      // 3) Retry succeeds cleanly with exactly 1 real execution!
      const wrappers = observeJobWrappers();
      const okJob = wrappers.start({
        store,
        cwd,
        mandateId: validMandate.id,
        command: `printf "executed_once\\n" >> "${retryCounterFile}"`,
      });
      await wrappers.waitForExit();
      reconcileJobs(store);
      expect(store.getJob(okJob.jobId)?.status).toBe("completed");
      expect(await Bun.file(retryCounterFile).text()).toBe("executed_once\n");
    } finally {
      store.close();
    }
  });

  test("gates child execution on PID persistence handshake (all 4 fault points) and deduplicates retries via idempotencyKey (GPT #2)", async () => {
    const cwd = tempDir();
    const store = new EnhanceStore(path.join(cwd, "state.sqlite"));
    const delayedMarker = path.join(cwd, "delayed-side-effect.marker");
    const idemRunsLog = path.join(cwd, "idem-runs.log");

    try {
      const mandate = store.upsertMandate({ goal: "Idempotent training run" });

      // Fault Point 1: pre-spawn initial DB save failure -> 0 files, 0 rows, 0 side effects
      expect(() =>
        startBackgroundJob({
          store, cwd, mandateId: mandate.id, idempotencyKey: "exp-001",
          command: `sleep 0.04 && printf "side_effect\\n" >> "${delayedMarker}"`,
          onBeforeInitialSave() { throw new Error("fault-1: initial DB write failed"); },
        }),
      ).toThrow(/fault-1/);
      expect(store.listJobs()).toHaveLength(0);

      // Fault Point 2: spawn failure -> failed row (pid=0), 0 side effects
      expect(() =>
        startBackgroundJob({
          store, cwd, mandateId: mandate.id, idempotencyKey: "exp-001",
          command: `sleep 0.04 && printf "side_effect\\n" >> "${delayedMarker}"`,
          spawnImpl: (() => { throw new Error("fault-2: spawn failed"); }) as unknown as typeof spawn,
        }),
      ).toThrow(/fault-2/);
      expect(store.listJobs()[0]?.status).toBe("failed");

      // Fault Point 3: real shell spawned, THEN PID persistence throws (both hook & real store.saveJob throw!)
      // Without the stdin GO gate, `sleep 0.04 && printf ...` would write `delayedMarker`!
      const origSaveJob = store.saveJob.bind(store);
      let saveCallCount = 0;
      store.saveJob = (job) => {
        saveCallCount += 1;
        if (saveCallCount === 2) throw new Error("fault-3: SQLite SQLITE_FULL on PID saveJob");
        origSaveJob(job);
      };
      expect(() =>
        startBackgroundJob({
          store, cwd, mandateId: mandate.id, idempotencyKey: "exp-001",
          command: `sleep 0.04 && printf "side_effect\\n" >> "${delayedMarker}"`,
        }),
      ).toThrow(/fault-3/);
      store.saveJob = origSaveJob;

      // Also test Fault Point 4a: failure right BEFORE sending "GO\n" release signal
      expect(() =>
        startBackgroundJob({
          store, cwd, mandateId: mandate.id, idempotencyKey: "exp-001",
          command: `sleep 0.04 && printf "side_effect\\n" >> "${delayedMarker}"`,
          onBeforeRelease() { throw new Error("fault-4a: crashed before GO release"); },
        }),
      ).toThrow(/fault-4a/);

      // Wait well past 40ms to prove NONE of the 4 faulted attempts executed the user command!
      await Bun.sleep(160);
      expect(existsSync(delayedMarker)).toBe(false);
      reconcileJobs(store);
      expect(store.listJobs("running")).toEqual([]);

      const wrappers = observeJobWrappers();
      // Fault Point 4b + LangGraph Idempotency: crash AFTER "GO\n" release -> job IS running/completed with real PID;
      // retrying with the SAME idempotencyKey reuses the existing job instead of executing a second time!
      expect(() =>
        wrappers.start({
          store, cwd, mandateId: mandate.id, idempotencyKey: "exp-001",
          command: `sleep 0.08 && printf "run_ok\\n" >> "${idemRunsLog}"`,
          onAfterRelease() { throw new Error("fault-4b: caller crashed right after GO release"); },
        }),
      ).toThrow(/fault-4b/);

      const inFlight = store.findJobByIdempotencyKey("exp-001", mandate.id)!;
      expect(inFlight.pid).toBeGreaterThan(0);

      // Immediate retry while still running reuses the in-flight job!
      const reusedWhileRunning = startBackgroundJob({
        store, cwd, mandateId: mandate.id, idempotencyKey: "exp-001",
        command: `sleep 0.08 && printf "run_ok\\n" >> "${idemRunsLog}"`,
      });
      expect(reusedWhileRunning.reused).toBe(true);
      expect(reusedWhileRunning.jobId).toBe(inFlight.jobId);

      await wrappers.waitForExit();
      // Retry after completion with the SAME command ALSO reuses the completed job with zero duplicate execution!
      const reusedAfterComplete = startBackgroundJob({
        store, cwd, mandateId: mandate.id, idempotencyKey: "exp-001",
        command: `sleep 0.08 && printf "run_ok\\n" >> "${idemRunsLog}"`,
      });
      expect(reusedAfterComplete.reused).toBe(true);
      expect(reusedAfterComplete.jobId).toBe(inFlight.jobId);
      expect(reusedAfterComplete.status).toBe("completed");
      expect(await Bun.file(idemRunsLog).text()).toBe("run_ok\n");

      // Reusing the same idempotencyKey with a DIFFERENT command MUST conflict instead of silently returning the old job!
      expect(() =>
        startBackgroundJob({
          store, cwd, mandateId: mandate.id, idempotencyKey: "exp-001",
          command: `printf "different\\n" >> "${idemRunsLog}"`,
        }),
      ).toThrow(/different command\/cwd/);
    } finally {
      store.close();
    }
  });
});
