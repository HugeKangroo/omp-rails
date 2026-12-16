import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { DagScheduler, loadActiveRun, type SchedulerRuntime } from "../../src/runner/dag-scheduler.ts";
import { buildBlindReviewGoal } from "../../src/runner/blind-review.ts";
import { buildStepUserPrompt } from "../../src/runner/step-prompt.ts";

let cwd: string;
beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), "rails report lifetime ")); });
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
  return { run, source: run.steps[0]!.reportPath!, other: run.steps[1]!.reportPath! };
}

for (const kind of ["absolute", "relative"]) {
  test(`the next independent reviewer can read only the cited full report, ${kind}`, async () => {
    const { run, source, other } = await produce();
    const citation = kind === "absolute" ? source : relative(cwd, source);
    const review = new DagScheduler();
    let observed = "", prompt = "";
    review.startRun({
      cwd, goal: "Check", steps: [{ ...read, goal: `Compare against \`${citation}\`` }],
      runtime: { ...runtime, async executeTurn(turn) {
        prompt = buildStepUserPrompt(turn);
        observed = readFileSync(source, "utf8");
        return done("Compared");
      } },
    });
    await review.waitForIdle();
    expect(observed).toBe(report);
    expect(prompt).toContain(citation);
    expect(prompt).not.toContain("private brief");
    expect(review.getRun()?.autoApplySession).toBeUndefined();
    expect(review.getRun()?.status).toBe("completed");
    expect(existsSync(other)).toBe(false);
    expect(existsSync(run.userBriefPath!)).toBe(false);
    const replacement = new DagScheduler();
    replacement.startRun({ cwd, goal: "Next", steps: [read], runtime });
    await replacement.waitForIdle();
    expect(existsSync(dirname(source))).toBe(false);
  });
}

for (const damage of ["changed", "missing", "symlink"]) {
  test(`an explicitly cited ${damage} report stops launch without replacing the prior run`, async () => {
    const { run, source, other } = await produce();
    if (damage === "changed") writeFileSync(source, report.slice(0, -1) + "5");
    else rmSync(source);
    if (damage === "symlink") {
      writeFileSync(join(cwd, "copy.md"), report);
      symlinkSync(join(cwd, "copy.md"), source);
    }
    const review = new DagScheduler();
    expect(() => review.startRun({ cwd, goal: "Check", context: source, steps: [read], runtime })).toThrow(/报告/);
    expect(loadActiveRun(cwd)?.runId).toBe(run.runId);
    expect(existsSync(other)).toBe(true);
  });
}

test("report expiry does not remove content edited since handoff", async () => {
  const { source } = await produce();
  const review = new DagScheduler();
  review.startRun({ cwd, goal: "Check " + source, steps: [read], runtime });
  await review.waitForIdle();
  expect(readFileSync(source, "utf8")).toBe(report);
  writeFileSync(source, "edited after handoff");
  review.startRun({ cwd, goal: "Next", steps: [read], runtime });
  await review.waitForIdle();
  expect(readFileSync(source, "utf8")).toBe("edited after handoff");
});

test("a similar file name or a different project does not retain the original", async () => {
  const { source } = await produce();
  const scheduler = new DagScheduler();
  scheduler.startRun({ cwd, goal: `Inspect ${source}.backup and /another-project/${relative(cwd, source)}`, steps: [read], runtime });
  await scheduler.waitForIdle();
  expect(existsSync(source)).toBe(false);
});

test("the citation lifetime is one plan, including when the new goal cites the source in a long brief", async () => {
  const { source } = await produce();
  const scheduler = new DagScheduler();
  scheduler.startRun({
    cwd, goal: "Check", steps: [read], runtime,
    humanPrompts: ["A".repeat(700) + "\n" + source + "\n" + "Z".repeat(700)],
  });
  await scheduler.waitForIdle();
  expect(readFileSync(source, "utf8")).toBe(report);
  expect(() => scheduler.startRun({ cwd, goal: source, steps: [read], runtime })).toThrow(/报告/);
  expect(readFileSync(source, "utf8")).toBe(report);
  scheduler.startRun({ cwd, goal: "Next", steps: [read], runtime });
  await scheduler.waitForIdle();
  expect(existsSync(source)).toBe(false);
});

test("stored report references cannot turn unrelated paths into cleanup targets", async () => {
  const { source } = await produce();
  const scheduler = new DagScheduler();
  scheduler.startRun({ cwd, goal: source, steps: [read], runtime });
  await scheduler.waitForIdle();
  const run = loadActiveRun(cwd)!;
  const digest = run.reportInputs![relative(cwd, source)]!;
  const unrelated = join(cwd, "unrelated.md");
  writeFileSync(unrelated, report);
  run.reportInputs = {
    "unrelated.md": digest,
    ".omp-rails/reports/../../unrelated.md": digest,
    [unrelated]: digest,
  };
  writeFileSync(join(cwd, ".omp-rails", "active-run.json"), JSON.stringify(run));
  scheduler.startRun({ cwd, goal: "Next", steps: [read], runtime });
  await scheduler.waitForIdle();
  expect(readFileSync(unrelated, "utf8")).toBe(report);
});

for (const mode of ["read", "write"] as const) {
  test(`a scoped ${mode} and its reviewer can open a relative citation from the prompt`, async () => {
    const { source } = await produce();
    mkdirSync(join(cwd, "src"));
    const scheduler = new DagScheduler();
    const observed: string[] = [];
    function inspect(prompt: string) {
      const path = prompt.split("\n").find(line => line.includes(source));
      if (path) observed.push(readFileSync(path.slice(path.indexOf(source), path.indexOf(source) + source.length), "utf8"));
    }
    scheduler.startRun({
      cwd, scopeDir: "src", goal: "Check " + relative(cwd, source), steps: [{ ...read, mode, review: true }],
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
          return { result: { passed: true, verdict: "VERDICT: PASS", issues: [] }, usage: done("").usage };
        },
      },
    });
    await scheduler.waitForIdle();
    expect(observed).toEqual([report, report]);
  });
}

for (const timing of ["pause", "review"]) {
  test(`a report changed during ${timing} cannot be passed on as the cited original`, async () => {
    const { source } = await produce();
    const scheduler = new DagScheduler();
    let workers = 0, reviews = 0;
    const host: SchedulerRuntime = {
      ...runtime,
      async executeTurn() {
        workers++;
        if (timing === "pause" && workers === 1) {
          return { ...done(""), outcome: "needs_decision", decision: { question: "Continue?", askedAt: Date.now() } };
        }
        if (timing === "review") writeFileSync(source, "edited before review");
        return done("Compared");
      },
      async reviewStep() {
        reviews++;
        return { result: { passed: true, verdict: "VERDICT: PASS", issues: [] }, usage: done("").usage };
      },
    };
    scheduler.startRun({ cwd, goal: source, steps: [{ ...read, review: true }], runtime: host });
    await scheduler.waitForIdle();
    if (timing === "pause") {
      expect(scheduler.getRun()?.status).toBe("waiting_decision");
      writeFileSync(source, "edited while waiting");
      await scheduler.answerDecision(read.id, "Continue", host);
      await scheduler.waitForIdle();
    }
    expect(scheduler.getRun()?.status).toBe("failed");
    expect(scheduler.getRun()?.summary).toContain("报告");
    expect(workers).toBe(1);
    expect(reviews).toBe(0);
  });
}
