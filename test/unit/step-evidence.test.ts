import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { buildBlindReviewGoal } from "../../src/runner/blind-review.ts";
import { DagScheduler } from "../../src/runner/dag-scheduler.ts";
import { recordSource, upstreamEvidence } from "../../src/runner/step-evidence.ts";
import { buildStepUserPrompt } from "../../src/runner/step-prompt.ts";
import type { SchedulerRuntime } from "../../src/runner/step-verify.ts";

const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
const survey = { id: "survey", title: "Survey", goal: "Identify accepted formats", mode: "read" as const, review: false };
const compare = { id: "compare", title: "Compare", goal: "Check the export", mode: "read" as const, review: true, dependsOn: ["survey"] };
let cwd: string;
beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), "rails-basis-")); });
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

function fixture() {
  const workers = new Map<string, string>(), reviews = new Map<string, string>();
  const runtime: SchedulerRuntime = {
    settings: DEFAULT_SETTINGS, isProjectTrusted: true,
    async executeTurn(input) {
      workers.set(input.step.id, buildStepUserPrompt(input));
      if (input.step.id === survey.id) recordSource(input.step, input.workDir, "SPEC.md");
      return { outcome: "done", assistantText: "See sample export", usage };
    },
    async reviewStep(input) {
      reviews.set(input.step.id, buildBlindReviewGoal({ ...input, verifyRuns: input.step.verifyRuns }));
      return { result: { passed: true, verdict: "PASS", issues: [] }, usage };
    },
  };
  return { runtime, workers, reviews };
}

test("resuming a revised request preserves its previous text and flags only the affected upstream evidence", async () => {
  const { runtime, workers, reviews } = fixture();
  const original = "Export a table. " + "original sample ".repeat(100);
  writeFileSync(join(cwd, "SPEC.md"), "CSV private example");
  const first = new DagScheduler();
  first.startRun({ cwd, goal: "Export records", humanPrompts: [original], steps: [survey], runtime });
  await first.waitForIdle();
  const run = first.getRun()!;
  const oldPath = run.userBriefPath!;
  expect(run.steps[0]!.basis?.files[0]!.sha256).toHaveLength(64);
  expect(JSON.stringify(run.steps[0]!.basis)).not.toContain("private example");
  writeFileSync(join(cwd, "SPEC.md"), "TSV private example");
  const next = new DagScheduler();
  expect(next.hydrate(cwd)?.status).toBe("completed");
  next.extendRun([compare, { ...compare, id: "unrelated", dependsOn: [] }], runtime, undefined, ["Use tabs instead"]);
  await next.waitForIdle();
  expect(next.getRun()?.status).toBe("completed");
  expect(next.getRun()?.userBriefPath).not.toBe(oldPath);
  expect(readFileSync(oldPath, "utf8")).toBe(original.trim());
  for (const prompts of [workers, reviews]) {
    const prompt = prompts.get("compare")!;
    expect(prompt).toContain("Source changed: SPEC.md");
    expect(prompt).toContain("New user input");
    expect(prompt).toContain("Use tabs instead");
    expect(prompt).not.toContain("private example");
    expect(prompts.get("unrelated")).not.toContain("Source changed");
  }
});

test("the source of a short report can change after its summary has fallen outside the context window", async () => {
  const { runtime } = fixture();
  writeFileSync(join(cwd, "SPEC.md"), "CSV");
  const scheduler = new DagScheduler();
  const steps = ["survey", "plan", "design", "adapt", "check", "compare", "publish"].map((id, i, ids) => ({
    ...survey, id, dependsOn: i ? [ids[i - 1]!] : [],
  }));
  scheduler.startRun({ cwd, goal: "Publish", steps, runtime });
  await scheduler.waitForIdle();
  const run = scheduler.getRun()!;
  expect(run.status).toBe("completed");
  const upstream = () => upstreamEvidence(run, run.steps.at(-1)!, cwd).find(s => s.id === "survey");
  expect(upstream()).toBeUndefined();
  writeFileSync(join(cwd, "SPEC.md"), "TSV");
  expect(upstream()?.changes).toEqual(["Source changed: SPEC.md"]);
  rmSync(join(cwd, "SPEC.md"));
  expect(upstream()?.changes).toEqual(["Version unknown: SPEC.md"]);
});

test("a reviewer and the next worker see measured values and redacted evidence, with no claim of fresh verification", async () => {
  const { runtime, workers, reviews } = fixture();
  runtime.verifyStep = async () => ({
    ok: true, ran: [{ id: "baseline", command: "measure", exitCode: 0, outputTail: "recall=0.63 token=PRIVATE" }],
  });
  const scheduler = new DagScheduler();
  scheduler.startRun({
    cwd, goal: "Measure and compare", runtime,
    steps: [{ ...survey, mode: "action", handoff: { verify: ["measure"] }, review: true }, compare],
  });
  await scheduler.waitForIdle();
  expect(scheduler.getRun()?.status).toBe("completed");
  for (const prompt of [reviews.get("survey"), workers.get("compare"), reviews.get("compare")]) {
    expect(prompt).toContain("recall=0.63");
    expect(prompt).toContain("[REDACTED]");
    expect(prompt).not.toContain("PRIVATE");
  }
  expect(workers.get("compare")).toContain("historical evidence only");
});
