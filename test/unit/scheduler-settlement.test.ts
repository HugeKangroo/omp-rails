import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_CONCURRENT_LANES } from "../../src/core/dag-graph.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import type { StepInput } from "../../src/core/types.ts";
import { DagScheduler, type SchedulerRuntime } from "../../src/runner/dag-scheduler.ts";
import { formatDeliveryReport, hasUnfinishedWork, normalizeHydratedRun } from "../../src/runner/run-store.ts";

const settings = { ...DEFAULT_SETTINGS, rigor: "fast" as const };
const done = (costUsd = 0) => ({ outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd } });
const step = (id: string, dependsOn: string[] = [], extra: Partial<StepInput> = {}): StepInput =>
  ({ id, title: id, goal: id, dependsOn, mode: "read", review: false, ...extra });

let root: string, cwd: string, previousCache: string | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rails-settlement-"));
  cwd = join(root, "project");
  mkdirSync(cwd);
  previousCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = join(root, "cache");
});
afterEach(() => {
  if (previousCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = previousCache;
  rmSync(root, { recursive: true, force: true });
});

test("wide parallel waves queue smoothly with bounded concurrency instead of rejecting >4 fan-out", async () => {
  let active = 0, peak = 0;
  const visited: string[] = [];
  const parallelSteps = Array.from({ length: 8 }, (_, i) => step(`p-${i + 1}`));
  const scheduler = new DagScheduler();
  scheduler.startRun({
    cwd, goal: "8-way parallel wave + synthesis",
    steps: [...parallelSteps, step("synth", parallelSteps.map((s) => s.id))],
    runtime: {
      settings, isProjectTrusted: true,
      async executeTurn({ step: s }) {
        active++;
        peak = Math.max(peak, active);
        visited.push(s.id);
        await new Promise((r) => setTimeout(r, 8));
        active--;
        return done();
      },
    },
  });
  await scheduler.waitForIdle();
  const run = scheduler.getRun()!;
  expect(run.status).toBe("completed");
  expect(visited).toHaveLength(9);
  expect(visited.at(-1)).toBe("synth");
  expect(peak).toBeLessThanOrEqual(MAX_CONCURRENT_LANES);
  expect(peak).toBeGreaterThanOrEqual(2);
});

for (const kind of ["read", "zero-diff", "write", "waiting", "write-and-waiting"]) {
  test("cancelling unfinished steps never reports a partial result as complete: " + kind, async () => {
    const calls: string[] = [];
    const writes = kind.startsWith("write"), waiting = kind.endsWith("waiting");
    const steps = [step("data", [], { mode: writes || kind === "zero-diff" ? "write" : "read" }), step("report", ["data"])];
    if (waiting) steps.push(step("input", [], { mode: "action", retryable: false }));
    let pausedReport = true;
    const runtime: SchedulerRuntime = {
      settings,
      isProjectTrusted: true,
      async executeTurn({ step: s, workDir }) {
        calls.push(s.id);
        if (s.id === "input") return { ...done(), outcome: "needs_decision", decision: { question: "Format?", askedAt: Date.now() } };
        if (s.id === "report" && pausedReport) {
          pausedReport = false;
          return { outcome: "error", assistantText: "", error: "HTTP 503 service unavailable", usage: done().usage };
        }
        if (writes) writeFileSync(join(workDir, "data.txt"), "data");
        return done(0.06);
      },
    };
    const scheduler = new DagScheduler();
    scheduler.startRun({ cwd, goal: "data and report", steps, runtime });
    await scheduler.waitForIdle();
    await scheduler.cancelRun("report");
    if (waiting) await scheduler.cancelRun("input");
    const cold = new DagScheduler();
    const stopped = cold.hydrate(cwd)!;
    expect(stopped.status).toBe(writes ? "failed" : "cancelled");
    expect(stopped.steps[0]).toMatchObject({ status: "passed", summary: "ok" });
    expect(stopped.steps[1]?.status).toBe("cancelled");
    expect(stopped.steps.some(s => s.status === "waiting_decision")).toBe(false);
    expect(hasUnfinishedWork(stopped)).toBe(true);
    expect(formatDeliveryReport(stopped)).toContain("未完成");
    expect(stopped.summary).not.toContain("待拍板");
    expect(stopped.candidateCommit).toBeUndefined();
    expect(existsSync(join(cwd, "data.txt"))).toBe(false);
    if (waiting) expect(stopped.steps[2]?.status).toBe("cancelled");
    if (writes) {
      expect(stopped.steps[0]?.commitSha).toBeTruthy();
      expect(cold.previewApply(true).preview).toBeFalsy();
    } else {
      await expect(cold.resumeRun(runtime)).rejects.toThrow(/终态/);
    }
  });
}
