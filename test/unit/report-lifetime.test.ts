import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveLocalUriPath } from "../../src/core/paths.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { DagScheduler, loadActiveRun, type SchedulerRuntime } from "../../src/runner/dag-scheduler.ts";
import { buildBlindReviewGoal } from "../../src/runner/blind-review.ts";
import { buildStepUserPrompt } from "../../src/runner/step-prompt.ts";

let cwd: string;
beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), "rails-report-lifetime-")); });
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const report = "Heading\n" + "Long report. ".repeat(100) + "Original total 1234";
const read = { id: "check", title: "check", goal: "Inspect the sources", mode: "read" as const };
const done = (assistantText: string) => ({ outcome: "done" as const, assistantText, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } });
const runtime: SchedulerRuntime = {
  isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
  executeTurn: async () => done("Finished"),
};

async function produce() {
  const scheduler = new DagScheduler();
  scheduler.startRun({
    cwd, goal: "Produce", humanPrompts: ["private brief ".repeat(120)], autoApplySession: "no-inheritance",
    steps: [read, { ...read, id: "other" }],
    runtime: { ...runtime, executeTurn: async ({ step }) => done(step.id === "check" ? report : "unrelated ".repeat(100)) },
  });
  await scheduler.waitForIdle();
  const run = loadActiveRun(cwd)!;
  expect(run.status).toBe("completed");
  const source = run.steps[0]!.reportPath!;
  const other = run.steps[1]!.reportPath!;
  const absSource = resolveLocalUriPath(run.localArtifactsDir, source)!;
  expect(source.startsWith("local://rails/")).toBe(true);
  expect(existsSync(join(cwd, ".omp-rails", "reports"))).toBe(false);
  return { run, source, absSource, other };
}

test("recent completed reports stay readable across follow-up runs without inheriting prior userBrief or autoApplySession", async () => {
  const { source, absSource } = await produce();
  const review = new DagScheduler();
  let observed = "", prompt = "";
  review.startRun({
    cwd, goal: "Check", steps: [{ ...read, goal: `Compare against \`${source}\`` }],
    runtime: { ...runtime, async executeTurn(turn) {
      prompt = buildStepUserPrompt(turn);
      observed = readFileSync(absSource, "utf8");
      return done("Compared");
    } },
  });
  await review.waitForIdle();
  expect(observed).toBe(report);
  expect(prompt).toContain(source);
  expect(prompt).not.toContain("private brief");
  expect(review.getRun()?.autoApplySession).toBeUndefined();
  expect(review.getRun()?.status).toBe("completed");
});

test("edited or missing cited report paths never crash follow-up startRun", async () => {
  const { source, absSource } = await produce();
  rmSync(absSource);
  const next = new DagScheduler();
  expect(() => next.startRun({ cwd, goal: "Check", context: source, steps: [read], runtime })).not.toThrow();
  await next.waitForIdle();
  expect(next.getRun()?.status).toBe("completed");
});

test("cancelled run reports are cleaned up immediately while unrelated workspace files stay untouched", async () => {
  const unrelated = join(cwd, "unrelated.md");
  writeFileSync(unrelated, report);
  const scheduler = new DagScheduler();
  const gate = Promise.withResolvers<void>();
  scheduler.startRun({
    cwd, goal: "Cancel me", steps: [read],
    runtime: {
      ...runtime,
      async executeTurn({ signal }) {
        signal?.addEventListener("abort", () => gate.resolve(), { once: true });
        await gate.promise;
        return done(report);
      },
    },
  });
  await scheduler.cancelRun();
  gate.resolve();
  const cancelledRun = scheduler.getRun()!;
  const cancelledAbsDir = resolveLocalUriPath(cancelledRun.localArtifactsDir, `local://rails/${cancelledRun.runId}`)!;
  scheduler.startRun({ cwd, goal: "Fresh run", steps: [read], runtime });
  await scheduler.waitForIdle();
  expect(existsSync(cancelledAbsDir)).toBe(false);
  expect(readFileSync(unrelated, "utf8")).toBe(report);
});

test("oldest completed report directories are pruned once retention cap is exceeded", async () => {
  const { absSource } = await produce();
  await new Promise((r) => setTimeout(r, 15));
  for (let i = 0; i < 6; i++) {
    const s = new DagScheduler();
    s.startRun({
      cwd, goal: `Run ${i}`, steps: [read],
      runtime: { ...runtime, executeTurn: async () => done(report + i) },
    });
    await s.waitForIdle();
    await new Promise((r) => setTimeout(r, 5));
  }
  const latest = new DagScheduler();
  latest.startRun({ cwd, goal: "Trigger prune", steps: [read], runtime });
  await latest.waitForIdle();
  expect(existsSync(dirname(absSource))).toBe(false);
});

for (const mode of ["read", "write"] as const) {
  test(`a scoped ${mode} and its reviewer can open a retained report from the prompt`, async () => {
    const { source, absSource } = await produce();
    mkdirSync(join(cwd, "src"));
    const scheduler = new DagScheduler();
    const observed: string[] = [];
    function inspect(prompt: string) {
      if (prompt.includes(source)) observed.push(readFileSync(absSource, "utf8"));
    }
    scheduler.startRun({
      cwd, scopeDir: "src", goal: "Check " + source, steps: [{ ...read, mode, review: true }],
      runtime: {
        ...runtime,
        async executeTurn(turn) {
          expect(turn.workDir).not.toBe(cwd);
          inspect(buildStepUserPrompt(turn));
          if (mode === "write") writeFileSync(join(turn.workDir, "result.txt"), "result");
          return done("Compared");
        },
        async reviewStep(req) {
          inspect(buildBlindReviewGoal({ ...req, verifyRuns: [] }));
          return { result: { passed: true, verdict: "PASS", issues: [] }, usage: done("").usage };
        },
      },
    });
    await scheduler.waitForIdle();
    expect(observed).toEqual([report, report]);
  });
}
