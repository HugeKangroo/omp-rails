import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  writeFileSync(join(cwd, ".gitignore"), ignored ? "sales.csv\n" : "");
  git("add", ".gitignore");
  git("-c", "user.name=test", "-c", "user.email=test@local", "-c", "commit.gpgsign=false", "commit", "-qm", "init");
}

const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0.1 };
const write: StepInput = { id: "write", title: "Write", goal: "Create sales.csv and index.txt", mode: "write", review: true };
const action: StepInput = { id: "action", title: "Submit", goal: "Submit both files", mode: "action", dependsOn: ["write"], retryable: false, review: false };

interface Scenario {
  pauseReview?: boolean;
  repair?: (workDir: string) => void;
}

async function start(steps: StepInput[], maxCostUsd: number, { pauseReview, repair }: Scenario = {}) {
  const scheduler = new DagScheduler();
  const calls: string[] = [];
  const reviewed: { commit?: string; hasCsv: boolean }[] = [];
  const submitted: string[][] = [];
  const runtime: SchedulerRuntime = {
    settings: { ...DEFAULT_SETTINGS, maxCostUsd },
    isProjectTrusted: true,
    canAutoApply: () => true,
    executeTurn: async ({ step, workDir, onExternalSideEffect }) => {
      calls.push(step.id);
      if (step.mode === "write" && repair && step.attempt > 1) {
        repair(workDir);
      } else if (step.mode === "write") {
        writeFileSync(join(workDir, "sales.csv"), "31");
        writeFileSync(join(workDir, "index.txt"), "sales.csv");
      } else if (step.id === "action") {
        submitted.push(["sales.csv", "index.txt"].map(file => {
          const path = join(workDir, file);
          return existsSync(path) ? readFileSync(path, "utf8") : "(missing)";
        }));
      } else if (step.mode === "action") {
        const call = { callId: "1", toolName: "submit" };
        onExternalSideEffect!({ ...call, phase: "start" });
        onExternalSideEffect!({ ...call, phase: "result", receipt: "confirmed" });
      }
      return { outcome: "done", assistantText: "done", usage };
    },
    reviewStep: async ({ step, workDir }) => {
      calls.push("review");
      reviewed.push({ commit: step.commitSha, hasCsv: existsSync(join(workDir, "sales.csv")) });
      if (repair && reviewed.length === 1) {
        return { result: { passed: false, verdict: "FAIL", issues: ["sales.csv missing"] }, usage };
      }
      if (pauseReview) {
        pauseReview = false;
        return { result: { passed: false, verdict: "invalid", issues: [] }, usage, budgetPaused: true };
      }
      return { result: { passed: true, verdict: "PASS", issues: [] }, usage };
    },
  };
  scheduler.startRun({ cwd, goal: write.goal, applyMode: "auto", steps, runtime });
  await scheduler.waitForIdle();
  return { scheduler, runtime, calls, reviewed, submitted };
}

async function resume(scheduler: DagScheduler, runtime: SchedulerRuntime, newMaxCostUsd = 1): Promise<RunState> {
  const saved = scheduler.hydrate(cwd)!;
  expect(saved.budgetPaused).toBe(true);
  expect(saved.steps[0]!.pendingReview).toBeDefined();
  return continueBudget(scheduler, runtime, newMaxCostUsd);
}

async function continueBudget(scheduler: DagScheduler, runtime: SchedulerRuntime, newMaxCostUsd: number): Promise<RunState> {
  await scheduler.answerDecision("", "继续", runtime, { budgetDecision: "continue", newMaxCostUsd });
  await scheduler.waitForIdle();
  return loadActiveRun(cwd)!;
}

function expectOmissionBlocked(result: RunState, downstream: boolean) {
  expect(collectRunUnverifiedNotes(result).join("\n")).toContain("sales.csv");
  expect(result.status).toBe(downstream ? "failed" : "ready_to_apply");
  expect(result.autoApplied).toBeFalsy();
  expect(existsSync(join(cwd, "index.txt"))).toBe(false);
  expect(existsSync(join(cwd, "sales.csv"))).toBe(false);
}

for (const path of ["continuous", "resume", "cold"] as const) {
  for (const downstream of [false, true]) {
    test(`sealed file omissions survive ${path} review and block ${downstream ? "dependent action" : "auto-apply"}`, async () => {
      initGit(true);
      const steps = downstream ? [write, action] : [write];
      const { scheduler, runtime, calls } = await start(steps, path === "continuous" ? 1 : 0.05);
      if (path === "cold") {
        const paused = loadActiveRun(cwd)!;
        rmSync(join(paused.steps[0]!.worktreePath!, "sales.csv"));
        runtime.canAutoApply = () => false;
      }
      const result = path === "continuous" ? loadActiveRun(cwd)! : await resume(path === "cold" ? new DagScheduler() : scheduler, runtime);
      expect(calls).toEqual(["write", "review"]);
      expectOmissionBlocked(result, downstream);
    });
  }
}

test("a second pause during review preserves the original omission and remaining attempts", async () => {
  initGit(true);
  const { scheduler, runtime, calls } = await start([write, action], 0.05, { pauseReview: true });
  const paused = await resume(scheduler, runtime, 0.15);
  expect(paused.steps[0]!.pendingReview?.retriesUsed).toBe(1);
  const result = await resume(new DagScheduler(), runtime);
  expect(calls).toEqual(["write", "review", "review"]);
  expect(collectRunUnverifiedNotes(result).join("\n")).toContain("sales.csv");
  expect(result.status).toBe("failed");
});

test("manually interrupting a resumed review does not discard the checkpoint or relaunch the worker", async () => {
  initGit(true);
  const { scheduler, runtime, calls } = await start([write, action], 0.05);
  const review = runtime.reviewStep!;
  const paused = await resume(scheduler, {
    ...runtime,
    reviewStep: async (input) => {
      scheduler.pauseRun();
      return review(input);
    },
  });
  expect(paused.status).toBe("paused");
  expect(paused.steps[0]!.pendingReview?.newIgnored).toEqual(["sales.csv"]);
  await scheduler.resumeRun(runtime);
  await scheduler.waitForIdle();
  expect(calls).toEqual(["write", "review", "review"]);
  expect(collectRunUnverifiedNotes(loadActiveRun(cwd)!).join("\n")).toContain("sales.csv");
});

test("non-Git workspaces retain ignored files in review evidence across a cold resume", async () => {
  const previous = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  const cache = mkdtempSync(join(tmpdir(), "rails-review-cache-"));
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cache;
  try {
    writeFileSync(join(cwd, ".ompignore"), "sales.csv\n");
    const { runtime, calls } = await start([write, action], 0.05);
    const result = await resume(new DagScheduler(), runtime);
    expect(calls).toEqual(["write", "review"]);
    expect(collectRunUnverifiedNotes(result).join("\n")).toContain("sales.csv");
    expect(existsSync(join(cwd, "index.txt"))).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = previous;
    rmSync(cache, { recursive: true, force: true });
  }
});

test("a legacy pause without sealing evidence stays unknown even after an ordinary retry", async () => {
  initGit(true);
  const { runtime, calls, submitted } = await start([write, action], 0.05);
  const old = loadActiveRun(cwd)!;
  const pending = old.steps[0]!.pendingReview!;
  delete pending.newIgnored;
  delete old.steps[0]!.omittedFiles;
  writeFileSync(runStateFilePath(cwd), JSON.stringify(old));
  const cold = new DagScheduler();
  const result = await resume(cold, runtime);
  expect(calls).toEqual(["write"]);
  expect(result.status).toBe("failed");
  expect(result.steps[0]!.error).toContain("忽略");
  runtime.executeTurn = async ({ step, workDir }) => {
    calls.push(step.id);
    rmSync(join(workDir, "sales.csv"), { force: true });
    return { outcome: "done", assistantText: "Index unchanged", usage };
  };
  await cold.resumeRun(runtime);
  await cold.waitForIdle();
  expect(calls).toEqual(["write", "write", "review"]);
  expect(submitted).toEqual([]);
  expect(collectRunUnverifiedNotes(loadActiveRun(cwd)!).join()).toContain("缺少封存记录");
  expect(existsSync(join(cwd, "index.txt"))).toBe(false);
});

for (const stage of ["before-repair", "before-second-review"] as const) {
  test(`legacy ${stage} cannot replace missing coverage with a clean last observation`, async () => {
    initGit(true);
    const { runtime, calls, submitted } = await start([write, action], stage === "before-repair" ? 0.15 : 0.25, {
      repair(workDir) { rmSync(join(workDir, "sales.csv")); },
    });
    const old = loadActiveRun(cwd)!;
    const step = old.steps[0]!;
    delete step.omittedFiles;
    delete step.repair;
    if (stage === "before-second-review") step.pendingReview!.newIgnored = [];
    writeFileSync(runStateFilePath(cwd), JSON.stringify(old));
    const cold = new DagScheduler();
    cold.hydrate(cwd);
    const result = await continueBudget(cold, runtime, 2);
    expect(calls).toEqual(["write", "review", "write", "review"]);
    expect(submitted).toEqual([]);
    expect(result.status).toBe("failed");
    expect(collectRunUnverifiedNotes(result).join()).toContain("缺少封存记录");
    expect(existsSync(join(cwd, "index.txt"))).toBe(false);
  });
}

function saveLegacyPass(saved: RunState) {
  const written = saved.steps[0]!;
  expect(written.status).toBe("passed");
  expect(written.pendingReview).toBeUndefined();
  expect(written.reviewResult?.passed).toBe(true);
  delete written.omittedFiles;
  delete written.reviewResult!.unverified;
  writeFileSync(runStateFilePath(cwd), JSON.stringify(saved));
}

for (const checkpoint of ["legacy", "omitted", "complete"] as const) {
  test(`cold resume after a passed write checks the ${checkpoint} checkpoint before submission`, async () => {
    const complete = checkpoint === "complete";
    initGit(!complete);
    const { scheduler, runtime, calls, submitted } = await start([write, action], 0.05);
    const saved = await resume(scheduler, runtime, 0.15);
    expect(saved.steps.map(s => s.status)).toEqual(["passed", "paused"]);
    expect(saved.budgetPaused).toBe(true);
    expect(saved.spentUsd).toBeCloseTo(0.20);
    if (checkpoint === "legacy") saveLegacyPass(saved);
    else expect(saved.steps[0]!.omittedFiles).toEqual(complete ? [] : ["sales.csv"]);
    runtime.canAutoApply = () => false;
    const cold = new DagScheduler();
    cold.hydrate(cwd);
    const result = await continueBudget(cold, runtime, 2);
    expect(submitted).toEqual(complete ? [["31", "sales.csv"]] : []);
    expect(calls).toEqual(complete ? ["write", "review", "action", "review"] : ["write", "review"]);
    expect(result.status).toBe(complete ? "ready_to_apply" : "failed");
    const notes = collectRunUnverifiedNotes(result);
    if (complete) expect(notes).toEqual([]);
    if (checkpoint === "legacy") expect(notes.join("\n")).toContain("缺少封存记录");
    if (checkpoint === "omitted") expect(notes.join("\n")).toContain("sales.csv");
    expect(existsSync(join(cwd, "index.txt"))).toBe(false);
  });
}

test("a missing legacy seal holds auto-apply without blocking unrelated reads or replaying a confirmed action", async () => {
  initGit(true);
  const lookup: StepInput = { id: "lookup", title: "Lookup", goal: "Find record", mode: "read", review: false };
  const prior: StepInput = { ...action, id: "prior", goal: "Register record", dependsOn: ["lookup"] };
  const local: StepInput = { ...lookup, id: "local", goal: "Read receipt", dependsOn: ["prior"] };
  const { scheduler, runtime, calls } = await start([write, lookup, prior, local], 0.05);
  const saved = await resume(scheduler, runtime, 0.25);
  expect(saved.steps.map(s => s.status)).toEqual(["passed", "passed", "passed", "paused"]);
  expect(saved.steps[2]!.receiptPath).toBeDefined();
  saveLegacyPass(saved);
  const before = calls.length;
  const cold = new DagScheduler();
  cold.hydrate(cwd);
  const result = await continueBudget(cold, runtime, 2);
  expect(calls.slice(before)).toEqual(["local", "review"]);
  expect(result.steps[3]!.status).toBe("passed");
  expect(result.status).toBe("ready_to_apply");
  expect(result.autoApplied).toBeFalsy();
  expect(collectRunUnverifiedNotes(result).join("\n")).toContain("缺少封存记录");
  expect(existsSync(join(cwd, "index.txt"))).toBe(false);
});

for (const path of ["continuous", "resume", "cold"] as const) {
  for (const downstream of [false, true]) {
    test(`${path} repair without sales.csv still blocks ${downstream ? "action" : "auto-apply"} after a second review passes`, async () => {
      initGit(true);
      const steps = downstream ? [write, action] : [write];
      const { scheduler, runtime, calls, reviewed, submitted } = await start(steps, path === "continuous" ? 1 : 0.05, {
        repair(workDir) {
          if (path === "continuous") rmSync(join(workDir, "sales.csv"));
          writeFileSync(join(workDir, "index.txt"), path === "cold" ? "Updated index: sales.csv" : "sales.csv");
        },
      });
      let result = loadActiveRun(cwd)!;
      if (path !== "continuous") {
        expect(result.steps[0]!.pendingReview?.newIgnored).toEqual(["sales.csv"]);
        rmSync(join(result.steps[0]!.worktreePath!, "sales.csv"));
        result = await resume(path === "cold" ? new DagScheduler() : scheduler, runtime);
      }
      expect(reviewed.map(r => r.hasCsv)).toEqual([false, false]);
      expect(reviewed[0]!.commit).toBeDefined();
      if (path === "cold") expect(reviewed[1]!.commit).not.toBe(reviewed[0]!.commit);
      else expect(reviewed[1]!.commit).toBe(reviewed[0]!.commit);
      expect(submitted).toEqual([]);
      expect(calls).toEqual(["write", "review", "write", "review"]);
      expectOmissionBlocked(result, downstream);
    });
  }
}

test("repairing an omission and passing a new review releases the dependent action", async () => {
  initGit(true);
  const { scheduler, runtime, calls, reviewed, submitted } = await start([write, action], 0.05, {
    repair(workDir) {
      writeFileSync(join(workDir, ".gitignore"), "");
      writeFileSync(join(workDir, "sales.csv"), "31");
    },
  });
  rmSync(join(loadActiveRun(cwd)!.steps[0]!.worktreePath!, "sales.csv"));
  const result = await resume(scheduler, runtime);
  expect(reviewed.map(r => r.hasCsv)).toEqual([false, true, true]);
  expect(reviewed[1]!.commit).not.toBe(reviewed[0]!.commit);
  expect(submitted).toEqual([["31", "sales.csv"]]);
  expect(calls).toEqual(["write", "review", "write", "review", "action", "review"]);
  expect(collectRunUnverifiedNotes(result)).toEqual([]);
  expect(result.status).toBe("applied");
  expect(readFileSync(join(cwd, "sales.csv"), "utf8")).toBe("31");
  expect(readFileSync(join(cwd, "index.txt"), "utf8")).toBe("sales.csv");
});

test("a complete pair can still resume, pass review, run its dependent action and apply once", async () => {
  initGit(false);
  const { scheduler, runtime, calls } = await start([write, action], 0.05);
  const result = await resume(scheduler, runtime);
  expect(calls).toEqual(["write", "review", "action", "review"]);
  expect(collectRunUnverifiedNotes(result)).toEqual([]);
  expect(result.status).toBe("applied");
  expect(readFileSync(join(cwd, "sales.csv"), "utf8")).toBe("31");
  expect(readFileSync(join(cwd, "index.txt"), "utf8")).toBe("sales.csv");
});
