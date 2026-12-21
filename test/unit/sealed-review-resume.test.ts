import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import type { RunState, StepInput } from "../../src/core/types.ts";
import { DagScheduler, loadActiveRun, runStateFilePath, type SchedulerRuntime } from "../../src/runner/dag-scheduler.ts";
import { collectRunUnverifiedNotes } from "../../src/runner/run-store.ts";

let cwd: string;
beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), "rails-review-resume-")); });
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

function initGit(ignored: boolean) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  git("init", "-q", "-b", "main");
  writeFileSync(join(cwd, ".gitignore"), ignored ? "data/\n.venv/\n.env\ntmp_cache.csv\n" : "");
  git("add", ".gitignore");
  git("-c", "user.name=test", "-c", "user.email=test@local", "-c", "commit.gpgsign=false", "commit", "-qm", "init");
}

const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0.1 };
const write: StepInput = { id: "write", title: "Write", goal: "Create summary.txt from ignored data", mode: "write", review: true };
const action: StepInput = { id: "action", title: "Submit", goal: "Submit result", mode: "action", dependsOn: ["write"], retryable: false, review: false };

async function resumePausedReview(scheduler: DagScheduler, runtime: SchedulerRuntime): Promise<RunState> {
  const saved = scheduler.hydrate(cwd)!;
  expect(saved.status).toBe("paused");
  expect(saved.steps[0]!.pendingReview).toBeDefined();
  await scheduler.resumeRun(runtime);
  await scheduler.waitForIdle();
  return loadActiveRun(cwd)!;
}

test("gitignored data/, .venv/, and .env are visible in trusted isolated Git workspaces (while .ompignore stays excluded) without polluting deliverable auto-apply", async () => {
  initGit(true);
  mkdirSync(join(cwd, "data"), { recursive: true });
  mkdirSync(join(cwd, ".venv", "bin"), { recursive: true });
  writeFileSync(join(cwd, "data", "samples.csv"), "svc_a,210\nsvc_b,135\n");
  writeFileSync(join(cwd, ".venv", "bin", "cfg.txt"), "PY=3.12\n");
  writeFileSync(join(cwd, ".env"), "SECRET_KEY=never_bridge\n");
  writeFileSync(join(cwd, ".ompignore"), "private-notes.txt\n");
  writeFileSync(join(cwd, "private-notes.txt"), "hidden\n");

  const scheduler = new DagScheduler();
  const runtime: SchedulerRuntime = {
    settings: DEFAULT_SETTINGS,
    isProjectTrusted: true,
    canAutoApply: () => true,
    async executeTurn({ workDir }) {
      const csv = readFileSync(join(workDir, "data", "samples.csv"), "utf8");
      const venv = readFileSync(join(workDir, ".venv", "bin", "cfg.txt"), "utf8");
      expect(csv).toContain("svc_b,135");
      expect(venv).toContain("PY=3.12");
      expect(readFileSync(join(workDir, ".env"), "utf8")).toContain("SECRET_KEY=never_bridge");
      expect(existsSync(join(workDir, "private-notes.txt"))).toBe(false);
      writeFileSync(join(workDir, ".env"), "MUTATED_ENV");
      writeFileSync(join(workDir, "data", "samples.csv"), "MUTATED_IN_ISOLATION");
      writeFileSync(join(workDir, "tmp_cache.csv"), "ephemeral");
      writeFileSync(join(workDir, "summary.txt"), "rows=2 mode=verified");
      return { outcome: "done", assistantText: "done", usage };
    },
    async reviewStep({ workDir }) {
      expect(readFileSync(join(workDir, "data", "samples.csv"), "utf8")).toContain("svc_b,135");
      expect(readFileSync(join(workDir, "summary.txt"), "utf8")).toBe("rows=2 mode=verified");
      return { result: { passed: true, verdict: "PASS", issues: [] }, usage };
    },
  };
  scheduler.startRun({ cwd, goal: write.goal, applyMode: "auto", steps: [write], runtime });
  await scheduler.waitForIdle();
  const run = scheduler.getRun()!;
  expect(run.status).toBe("applied");
  expect(run.autoApplied).toBe(true);
  expect(readFileSync(join(cwd, "summary.txt"), "utf8")).toBe("rows=2 mode=verified");
  expect(readFileSync(join(cwd, "data", "samples.csv"), "utf8")).toBe("svc_a,210\nsvc_b,135\n");
  expect(readFileSync(join(cwd, ".env"), "utf8")).toBe("SECRET_KEY=never_bridge\n");
  expect(existsSync(join(cwd, "tmp_cache.csv"))).toBe(false);
});

test("gitignored data/, .venv/, and .env are visible in trusted native_cow workspaces without polluting snapshots or blocking auto-apply", async () => {
  const previous = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  const cache = mkdtempSync(join(tmpdir(), "rails-cow-bridge-"));
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cache;
  try {
    writeFileSync(join(cwd, ".gitignore"), "data/\n.venv/\n.env\n");
    mkdirSync(join(cwd, "data"), { recursive: true });
    mkdirSync(join(cwd, ".venv"), { recursive: true });
    writeFileSync(join(cwd, "data", "ticks.csv"), "1,2,3\n");
    writeFileSync(join(cwd, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
    writeFileSync(join(cwd, ".env"), "LOCAL_KEY=secret\n");
    writeFileSync(join(cwd, "app.py"), "print('v1')\n");

    const scheduler = new DagScheduler();
    scheduler.startRun({
      cwd, goal: "Analyze ticks", applyMode: "auto", steps: [write],
      runtime: {
        settings: DEFAULT_SETTINGS, isProjectTrusted: true, canAutoApply: () => true,
        async executeTurn({ workDir }) {
          expect(readFileSync(join(workDir, "data", "ticks.csv"), "utf8")).toBe("1,2,3\n");
          expect(readFileSync(join(workDir, ".venv", "pyvenv.cfg"), "utf8")).toContain("home");
          expect(readFileSync(join(workDir, ".env"), "utf8")).toContain("LOCAL_KEY=secret");
          writeFileSync(join(workDir, "report.md"), "# Ticks OK\n");
          return { outcome: "done", assistantText: "done", usage };
        },
        async reviewStep() { return { result: { passed: true, verdict: "PASS", issues: [] }, usage }; },
      },
    });
    await scheduler.waitForIdle();
    expect(scheduler.getRun()?.status).toBe("applied");
    expect(readFileSync(join(cwd, "report.md"), "utf8")).toBe("# Ticks OK\n");
  } finally {
    if (previous === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = previous;
    rmSync(cache, { recursive: true, force: true });
  }
});

test("infra-paused sealed write review resumes cleanly across hot and cold restarts without rerunning the worker", async () => {
  initGit(false);
  const calls: string[] = [];
  let outage = true;
  const scheduler = new DagScheduler();
  const runtime: SchedulerRuntime = {
    settings: DEFAULT_SETTINGS,
    isProjectTrusted: true,
    canAutoApply: () => true,
    async executeTurn({ step, workDir, onExternalSideEffect }) {
      calls.push(step.id);
      if (step.mode === "write") {
        writeFileSync(join(workDir, "sales.csv"), "31");
        writeFileSync(join(workDir, "index.txt"), "sales.csv");
      } else {
        onExternalSideEffect?.({ callId: "1", toolName: "submit", phase: "start" });
        onExternalSideEffect?.({ callId: "1", toolName: "submit", phase: "result", receipt: "confirmed" });
      }
      return { outcome: "done", assistantText: "done", usage };
    },
    async reviewStep() {
      calls.push("review");
      if (outage) {
        outage = false;
        return { infraError: true, result: { passed: false, verdict: "独立复核未完成", issues: ["HTTP 503"] }, usage };
      }
      return { result: { passed: true, verdict: "PASS", issues: [] }, usage };
    },
  };
  scheduler.startRun({ cwd, goal: write.goal, applyMode: "auto", steps: [write, action], runtime });
  await scheduler.waitForIdle();
  const result = await resumePausedReview(scheduler, runtime);
  expect(calls).toEqual(["write", "review", "review", "action", "review"]);
  expect(collectRunUnverifiedNotes(result)).toEqual([]);
  expect(result.status).toBe("applied");
  expect(readFileSync(join(cwd, "sales.csv"), "utf8")).toBe("31");
  expect(readFileSync(join(cwd, "index.txt"), "utf8")).toBe("sales.csv");
});

test("corrupted or unverified pendingReview fails closed on resume instead of trusting tampered worktree state", async () => {
  initGit(false);
  let outage = true;
  const scheduler = new DagScheduler();
  const runtime: SchedulerRuntime = {
    settings: DEFAULT_SETTINGS, isProjectTrusted: true,
    async executeTurn({ workDir }) {
      writeFileSync(join(workDir, "index.txt"), "v1");
      return { outcome: "done", assistantText: "done", usage };
    },
    async reviewStep() {
      if (outage) {
        outage = false;
        return { infraError: true, result: { passed: false, verdict: "独立复核未完成", issues: ["HTTP 503"] }, usage };
      }
      return { result: { passed: true, verdict: "PASS", issues: [] }, usage };
    },
  };
  scheduler.startRun({ cwd, goal: write.goal, steps: [write], runtime });
  await scheduler.waitForIdle();
  const saved = loadActiveRun(cwd)!;
  saved.steps[0]!.pendingReview!.verified = false;
  writeFileSync(runStateFilePath(cwd), JSON.stringify(saved));
  const cold = new DagScheduler();
  const failed = await resumePausedReview(cold, runtime);
  expect(failed.status).toBe("failed");
  expect(failed.steps[0]!.error).toContain("校验封存记录");
});
