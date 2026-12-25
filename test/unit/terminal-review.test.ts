import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { DagScheduler } from "../../src/runner/dag-scheduler.ts";

const usage = { costUsd: 0, inputTokens: 1, outputTokens: 1 };
const done = { outcome: "done", assistantText: "ok", usage } as const;
const pass = { result: { passed: true, verdict: "PASS", issues: [] }, usage };
const previousCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
let root: string, cwd: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rails-final-review-"));
  cwd = join(root, "project");
  mkdirSync(cwd);
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = join(root, "cache");
});
afterEach(() => {
  if (previousCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = previousCache;
  rmSync(root, { recursive: true, force: true });
});

for (const rigor of ["fast", "balanced", "strict"] as const) {
  test(rigor + " applies review:false only where a step can opt out", async () => {
    const reviewed: string[] = [];
    const scheduler = new DagScheduler();
    const leaves = (["read", "action", "write"] as const).map(mode => ({
      id: mode, title: mode, mode, goal: mode, dependsOn: ["source"], review: false,
    }));
    scheduler.startRun({
      cwd, goal: "publish evidence and its summary", applyMode: "auto",
      steps: [{ id: "source", title: "source", mode: "read", goal: "gather material", review: false }, ...leaves],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor }, isProjectTrusted: true, canAutoApply: () => true,
        async executeTurn({ step, workDir }) {
          if (step.mode === "write") writeFileSync(join(workDir, "report.txt"), "verified");
          return done;
        },
        async reviewStep({ step }) {
          reviewed.push(step.id);
          return pass;
        },
      },
    });
    await scheduler.waitForIdle();
    const expected = { fast: [], balanced: ["action", "read", "write"], strict: ["action", "read", "source", "write"] };
    expect(reviewed.sort()).toEqual(expected[rigor]);
    if (rigor === "fast") {
      expect(scheduler.getRun()?.status).toBe("ready_to_apply");
      await scheduler.discardRun();
    } else {
      expect(scheduler.getRun()?.status).toBe("applied");
      expect(readFileSync(join(cwd, "report.txt"), "utf8")).toBe("verified");
    }
  });

  test(rigor + " lets retryable actions succeed without freezing while non-retryable failed actions hold for reconciliation", async () => {
    const scheduler = new DagScheduler();
    const reviewed: string[] = [];
    scheduler.startRun({
      cwd, goal: "verify query",
      steps: [{ id: "query", title: "query", goal: "get record", mode: "action", retryable: true, review: false }],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor }, isProjectTrusted: true,
        async executeTurn({ step, onExternalSideEffect }) {
          const call = { toolName: "lookup", callId: String(step.attempt) };
          onExternalSideEffect?.({ ...call, phase: "start" });
          onExternalSideEffect?.({ ...call, phase: "result", receipt: "query result", isError: step.attempt === 1 });
          return done;
        },
        async reviewStep({ step }) {
          reviewed.push(step.id);
          return pass;
        },
      },
    });
    await scheduler.waitForIdle();
    expect(reviewed).toEqual(rigor === "fast" ? [] : ["query"]);
    expect(scheduler.getRun()?.status).toBe("completed");
  });
}

for (const changed of [true, false]) {
  test("balanced parallel writes cannot opt out of integrated review, changed=" + changed, async () => {
    const scheduler = new DagScheduler();
    const reviewed: string[] = [];
    scheduler.startRun({
      cwd, goal: "prepare documents",
      steps: ["left", "right"].map(id => ({ id, title: id, goal: id, mode: "write", review: false })),
      runtime: {
        settings: DEFAULT_SETTINGS, isProjectTrusted: true,
        async executeTurn({ step, workDir }) {
          if (changed) writeFileSync(join(workDir, step.id + ".txt"), step.id);
          return done;
        },
        async reviewStep({ step }) {
          reviewed.push(step.id);
          return { result: { passed: false, verdict: "FAIL", issues: ["incomplete evidence"] }, usage };
        },
      },
    });
    await scheduler.waitForIdle();
    expect(reviewed).toEqual(changed ? ["_integrate", "_integrate"] : ["_integrate"]);
    expect(scheduler.getRun()?.status).toBe("failed");
    expect(scheduler.getRun()?.integratedReview?.passed).toBe(false);
  });
}

test("balanced resumes an interrupted zero-diff review without rerunning parallel workers", async () => {
  const scheduler = new DagScheduler();
  const reviews: string[] = [], workers: string[] = [];
  scheduler.startRun({
    cwd, goal: "verify both outputs",
    steps: ["left", "right"].map(id => ({ id, title: id, goal: id, mode: "write", review: false })),
    runtime: {
      settings: DEFAULT_SETTINGS, isProjectTrusted: true,
      async executeTurn({ step }) {
        workers.push(step.id);
        return done;
      },
      async reviewStep({ step }) {
        reviews.push(step.id);
        if (reviews.length === 1) scheduler.pauseRun();
        return pass;
      },
    },
  });
  await scheduler.waitForIdle();
  expect(scheduler.getRun()?.status).toBe("paused");
  await scheduler.resumeRun();
  await scheduler.waitForIdle();
  expect(scheduler.getRun()?.status).toBe("completed");
  expect(reviews).toEqual(["_integrate", "_integrate"]);
  expect(workers.sort()).toEqual(["left", "right"]);
});
