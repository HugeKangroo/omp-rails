import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import type { StepInput } from "../../src/core/types.ts";
import { DagScheduler, loadActiveRun, type SchedulerRuntime } from "../../src/runner/dag-scheduler.ts";
import { buildStepUserPrompt } from "../../src/runner/step-prompt.ts";

const previousCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
let root: string, cwd: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rails-repair-"));
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = join(root, "cache");
  cwd = join(root, "project");
  mkdirSync(cwd);
});
afterEach(() => {
  if (previousCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = previousCache;
  rmSync(root, { recursive: true, force: true });
});

const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0.1 };
const issue = "clip B: remove the flash at 00:13, keep the cut at 00:14";
const draft = "00:13,00:14", corrected = "00:14";

test("a scoped retry leaves the report resumable and does not run it prematurely", async () => {
  const calls: string[] = [];
  const runtime: SchedulerRuntime = {
    settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted: true,
    async executeTurn({ step }) {
      calls.push(step.id);
      if (calls.length === 1) return { outcome: "error", assistantText: "", error: "no source", usage };
      return { outcome: "done", assistantText: corrected, usage };
    },
  };
  const scheduler = new DagScheduler();
  scheduler.startRun({ cwd, goal: "Collect then report", runtime, steps: [
    { id: "collect", title: "Collect", mode: "read", goal: "Find cuts" },
    { id: "report", title: "Report", mode: "read", goal: "Describe cuts", dependsOn: ["collect"] },
  ] });
  await scheduler.waitForIdle();
  expect(scheduler.getRun()?.status).toBe("failed");
  await scheduler.resumeRun(runtime, true, "collect");
  await scheduler.waitForIdle();
  expect(calls).toEqual(["collect", "collect"]);
  const next = new DagScheduler();
  expect(next.hydrate(cwd)?.status).toBe("paused");
  await next.resumeRun(runtime, true, "report");
  await next.waitForIdle();
  expect(calls).toEqual(["collect", "collect", "report"]);
  expect(next.getRun()?.status).toBe("completed");
});

async function runRepair(mode: "read" | "write", path: "continuous" | "resume" | "cold" | "outage", fix = true) {
  const feedback: (string | undefined)[] = [];
  const reviewed: string[] = [];
  let submissions = 0, pausedOnce = false;
  const zero = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const runtime: SchedulerRuntime = {
    settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
    isProjectTrusted: true,
    async executeTurn(request) {
      const { step, repairFeedback, workDir } = request;
      if (step.id === "submit") {
        submissions++;
        return { outcome: "done", assistantText: "submitted", usage };
      }
      if ((path === "resume" || path === "cold") && repairFeedback && !pausedOnce) {
        pausedOnce = true;
        return { outcome: "error", assistantText: "", error: "HTTP 503 service unavailable", usage: zero };
      }
      feedback.push(repairFeedback);
      if (repairFeedback) {
        const prompt = buildStepUserPrompt(request);
        expect(prompt).toContain(issue);
        if (mode === "read") expect(prompt).toContain(draft);
      }
      if (path === "outage" && feedback.length === 2) return { outcome: "error", assistantText: "", error: "offline", usage };
      const output = fix && repairFeedback?.includes(issue) ? corrected : draft;
      if (mode === "write") writeFileSync(join(workDir, "cuts.txt"), output);
      return { outcome: "done", assistantText: output, usage };
    },
    async reviewStep({ workerOutput, workDir, step }) {
      expect(step.repair).toBeUndefined();
      const actual = mode === "write" ? readFileSync(join(workDir, "cuts.txt"), "utf8") : workerOutput!;
      reviewed.push(actual);
      const passed = actual === corrected;
      return { result: { passed, verdict: passed ? "PASS" : "FAIL", issues: passed ? [] : [issue] }, usage };
    },
  };
  const goal = "Find cuts in clip B";
  const steps: StepInput[] = [{ id: "cuts", title: "Cuts", goal, mode, review: true }];
  if (!fix) steps.push({ id: "submit", title: "Submit", goal: "Send cuts", mode: "action", dependsOn: ["cuts"], retryable: false });
  const scheduler = new DagScheduler();
  scheduler.startRun({ cwd, goal, steps, runtime });
  await scheduler.waitForIdle();
  if (path === "outage") {
    const next = new DagScheduler();
    expect(next.hydrate(cwd)?.status).toBe("failed");
    await next.resumeRun(runtime, true);
    await next.waitForIdle();
  } else if (path !== "continuous") {
    const saved = loadActiveRun(cwd)!;
    expect(saved.status).toBe("paused");
    expect(saved.steps[0]!.pendingReview).toBeUndefined();
    expect(reviewed).toEqual([draft]);
    const next = path === "cold" ? new DagScheduler() : scheduler;
    if (path === "cold") next.hydrate(cwd);
    await next.resumeRun(runtime, true);
    await next.waitForIdle();
  }
  return { run: loadActiveRun(cwd)!, feedback, reviewed, submissions };
}

test("identical reports expose distinct review status to the next author without leaking rejected drafts", async () => {
  const scheduler = new DagScheduler();
  let prompt = "";
  const runtime: SchedulerRuntime = {
    settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted: true,
    async executeTurn(request) {
      if (request.step.id === "report") prompt = buildStepUserPrompt(request);
      const rejectFirst = request.step.id === "checked" && !request.repairFeedback;
      return { outcome: "done", assistantText: rejectFirst ? draft : corrected, usage };
    },
    async reviewStep({ workerOutput }) {
      const passed = workerOutput === corrected;
      return { result: { passed, verdict: passed ? "PASS" : "FAIL", issues: passed ? [] : [issue] }, usage };
    },
  };
  scheduler.startRun({ cwd, goal: "Compare detected cuts", runtime, steps: [
    { id: "checked", title: "Checked", mode: "read", goal: "Detect cuts", review: true },
    { id: "other", title: "Other", mode: "read", goal: "Detect cuts", review: false },
    { id: "report", title: "Report", mode: "read", goal: "Compare", dependsOn: ["checked", "other"] },
  ] });
  await scheduler.waitForIdle();
  expect(scheduler.getRun()?.status).toBe("completed");
  expect(prompt).toContain("[checked] Checked:\n00:14\n  Independent review passed");
  expect(prompt).toContain("[other] Other:\n00:14\n  No independent approval recorded");
  expect(prompt).not.toContain(issue);
  expect(prompt).not.toContain(draft);
});

for (const mode of ["read", "write"] as const) {
  test(`${mode} repair survives a model outage before a new candidate exists`, async () => {
    const { run, feedback, reviewed } = await runRepair(mode, "outage");
    expect(feedback).toEqual([undefined, expect.stringContaining(issue), expect.stringContaining(issue)]);
    expect(reviewed).toEqual([draft, corrected]);
    expect(run.steps[0]!.repair).toBeUndefined();
    expect(run.spentUsd).toBeCloseTo(0.5);
  });

  for (const path of ["continuous", "resume", "cold"] as const) {
    test(`${mode} repair uses the first rejection immediately on ${path}`, async () => {
      const { run, feedback, reviewed } = await runRepair(mode, path);
      expect(feedback).toEqual([undefined, expect.stringContaining(issue)]);
      expect(reviewed).toEqual([draft, corrected]);
      expect(run.steps[0]!.summary).toBe(corrected);
      expect(run.status).toBe(mode === "write" ? "ready_to_apply" : "completed");
      expect(run.spentUsd).toBeCloseTo(0.4);
    });
  }

  test(`${mode} repair keeps the balanced limit across restart and blocks uncorrected output`, async () => {
    const { run, feedback, reviewed, submissions } = await runRepair(mode, "cold", false);
    expect(reviewed).toEqual([draft, draft, draft]);
    expect(feedback.slice(1)).toEqual([expect.stringContaining(issue), expect.stringContaining(issue)]);
    expect(run.status).toBe("failed");
    expect(run.spentUsd).toBeCloseTo(0.6);
    expect(submissions).toBe(0);
    expect(existsSync(join(cwd, "cuts.txt"))).toBe(false);
  });
}
