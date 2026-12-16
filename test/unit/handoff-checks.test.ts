import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDagSteps } from "../../src/core/dag-graph.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import type { StepInput } from "../../src/core/types.ts";
import { buildBlindReviewGoal } from "../../src/runner/blind-review.ts";
import { DagScheduler, type SchedulerRuntime } from "../../src/runner/dag-scheduler.ts";
import { runFastVerifyChecks } from "../../src/runner/fast-verify.ts";
import { recordSource } from "../../src/runner/step-evidence.ts";
import { buildStepUserPrompt } from "../../src/runner/step-prompt.ts";

const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
const previousCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
const draft = "A draft is required at the editor handoff";
const source = "Keep the source attribution";
const finished = "Deliver only the final article and its attribution";
const hasDraft = "test -s draft.txt";
const hasSource = "test -s source.txt";
const finalOnly = "test -s article.txt && test ! -e draft.txt";
const prepare = { id: "prepare", title: "Prepare", goal: "Write the article", mode: "write" as const };
let root: string, cwd: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rails-handoff-"));
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = join(root, "cache");
  cwd = join(root, "project");
  mkdirSync(cwd);
});
afterEach(() => {
  if (previousCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = previousCache;
  rmSync(root, { recursive: true, force: true });
});

async function runArticle(scenario: "handoff" | "missing" | "legacy") {
  const first: StepInput = scenario === "legacy"
    ? { ...prepare, acceptance: [source, draft], verify: [hasSource, hasDraft] }
    : { ...prepare, acceptance: [source], verify: [hasSource], handoff: { acceptance: [draft], verify: [hasDraft] } };
  const workers = new Map<string, string>();
  const reviews = new Map<string, { prompt: string; local?: string[]; hasDraft: boolean; hasArticle: boolean }>();
  const scheduler = new DagScheduler();
  scheduler.startRun({
    cwd, goal: "Publish one article", steps: [
      first,
      { id: "edit", title: "Edit", goal: "Finalize text", mode: "write", dependsOn: ["prepare"], acceptance: [finished], verify: [finalOnly] },
    ],
    runtime: {
      settings: DEFAULT_SETTINGS, isProjectTrusted: true,
      async executeTurn(request) {
        const { workDir, step } = request;
        workers.set(step.id, buildStepUserPrompt(request));
        if (step.id === "prepare") {
          writeFileSync(join(workDir, "source.txt"), "attribution");
          if (scenario !== "missing") writeFileSync(join(workDir, "draft.txt"), "article");
        } else {
          renameSync(join(workDir, "draft.txt"), join(workDir, "article.txt"));
        }
        return { outcome: "done", assistantText: "Complete", usage };
      },
      async reviewStep(request) {
        const { workDir, step } = request;
        reviews.set(step.id, {
          prompt: buildBlindReviewGoal({ ...request, verifyRuns: step.verifyRuns }),
          local: step.handoff?.acceptance,
          hasDraft: existsSync(join(workDir, "draft.txt")),
          hasArticle: existsSync(join(workDir, "article.txt")),
        });
        return { result: { passed: true, verdict: "PASS", issues: [] }, usage };
      },
    },
  });
  await scheduler.waitForIdle();
  return { run: scheduler.getRun()!, workers, reviews };
}

test("draft obligations expire after handoff and persistent source checks still apply at integration", async () => {
  const { run, workers, reviews } = await runArticle("handoff");
  expect(run.status).toBe("ready_to_apply");
  expect(workers.get("prepare")).toContain(draft);
  expect(workers.get("prepare")).toContain(hasDraft);
  expect(reviews.get("prepare")).toMatchObject({ local: [draft], hasDraft: true, hasArticle: false });
  expect(reviews.get("prepare")!.prompt).toContain(draft);
  expect(run.steps[0]!.verifyRuns).toContainEqual(expect.objectContaining({ command: hasDraft, exitCode: 0 }));
  expect(workers.get("edit")).not.toContain(draft);
  const final = reviews.get("_integrate")!;
  expect(final).toMatchObject({ hasDraft: false, hasArticle: true });
  expect(final.local).toBeUndefined();
  expect(final.prompt).not.toContain(draft);
  expect(final.prompt).toContain(source);
  expect(final.prompt).toContain(finished);
  expect(run.integratedVerifyRuns?.map(r => [r.command, r.exitCode])).toEqual([[hasSource, 0], [finalOnly, 0]]);
});

test("a missing draft blocks the editor even when the author reports success", async () => {
  const { run, workers } = await runArticle("missing");
  expect([...workers.keys()]).toEqual(["prepare"]);
  expect(run.steps[0]!.status).toBe("failed");
  expect(run.steps[0]!.verifyRuns.find(r => r.command === hasDraft)?.exitCode).toBe(1);
});

test("legacy write checks remain binding when the final candidate no longer has the draft", async () => {
  const { run, workers } = await runArticle("legacy");
  expect([...workers.keys()]).toEqual(["prepare", "edit"]);
  expect(run.status).toBe("failed");
  expect(run.error).toContain(hasDraft);
});

test("a handoff-only acceptance criterion is reviewed before a downstream reader may rely on it", async () => {
  const scheduler = new DagScheduler();
  const calls: string[] = [];
  scheduler.startRun({
    cwd, goal: "Choose a source", steps: [
      { ...prepare, mode: "read", handoff: { acceptance: ["Identify the original publication"] } },
      { id: "cite", title: "Cite", goal: "Cite the source", mode: "read", dependsOn: ["prepare"] },
    ],
    runtime: {
      settings: DEFAULT_SETTINGS, isProjectTrusted: true,
      async executeTurn({ step }) {
        calls.push(step.id);
        return { outcome: "done", assistantText: "A repost", usage };
      },
      async reviewStep({ step }) {
        const passed = !step.handoff?.acceptance?.includes("Identify the original publication");
        calls.push("review-" + step.id);
        return { result: { passed, verdict: passed ? "PASS" : "FAIL", issues: passed ? [] : ["Missing original"] }, usage };
      },
    },
  });
  await scheduler.waitForIdle();
  expect(calls).toContain("review-prepare");
  expect(calls).not.toContain("cite");
  expect(scheduler.getRun()!.status).toBe("failed");
});

test("handoff commands cannot bypass read-only mode or the per-step limit of five", () => {
  const handoff = { verify: [hasDraft] };
  expect(() => buildDagSteps([{ ...prepare, mode: "read", handoff }])).toThrow();
  const verify = [hasSource, "test -r source.txt", "test -e source.txt", "test -f source.txt"];
  expect(() => buildDagSteps([{ ...prepare, verify, handoff }])).not.toThrow();
  expect(() => buildDagSteps([{ ...prepare, verify: [...verify, "true"], handoff }])).toThrow();
});

for (const changed of [false, true]) {
  test(`budget resume with ${changed ? "changed" : "unchanged"} input only reuses applicable checks`, async () => {
    const path = join(cwd, "parameters.txt");
    writeFileSync(path, "threshold=80\n");
    const calls: string[] = [];
    const results: number[] = [];
    const runtime: SchedulerRuntime = {
      settings: { ...DEFAULT_SETTINGS, maxCostUsd: 0.1 }, isProjectTrusted: true,
      async executeTurn({ step, workDir, onExternalSideEffect }) {
        calls.push(step.id);
        if (step.id === "baseline") {
          recordSource(step, workDir, "parameters.txt");
          const request = { toolName: "measure", callId: "once" };
          onExternalSideEffect!({ ...request, phase: "start" });
          onExternalSideEffect!({ ...request, phase: "result", receipt: "Measured at threshold 80" });
        }
        return { outcome: "done", assistantText: "Measured", usage: { ...usage, costUsd: 0.1 } };
      },
      async verifyStep(request) {
        const result = await runFastVerifyChecks({ ...request, isProjectTrusted: true });
        results.push(...result.ran.map(entry => entry.exitCode));
        return result;
      },
      async reviewStep({ step }) {
        calls.push("review-" + step.id);
        return { result: { passed: true, verdict: "PASS", issues: [] }, usage };
      },
    };
    const scheduler = new DagScheduler();
    scheduler.startRun({
      cwd, goal: "Tune using matching parameters", runtime, steps: [
        { id: "baseline", title: "Measure", goal: "Measure once at 80", mode: "action", retryable: false, review: true,
          handoff: { verify: ["grep -qx 'threshold=80' parameters.txt"] } },
        { id: "tune", title: "Tune", goal: "Use baseline", mode: "read", review: false, dependsOn: ["baseline"] },
      ],
    });
    await scheduler.waitForIdle();
    expect(scheduler.getRun()?.budgetPaused).toBe(true);
    expect(results).toEqual([0]);
    expect(calls).toEqual(["baseline"]);
    if (changed) writeFileSync(path, "threshold=90\n");
    const next = new DagScheduler();
    expect(next.hydrate(cwd)?.steps[0]?.pendingReview?.verified).toBe(true);
    await next.answerDecision("", "continue", runtime, { budgetDecision: "continue", newMaxCostUsd: 1, humanPrompts: ["Raise the budget to $1"] });
    await next.waitForIdle();
    expect(results).toEqual(changed ? [0, 1] : [0]);
    expect(calls).toEqual(changed ? ["baseline"] : ["baseline", "review-baseline", "tune", "review-tune"]);
    expect(next.getRun()?.status).toBe(changed ? "failed" : "completed");
  });
}

test("a temporary subtitle check learns from a counterexample, works on unseen input and stays out of delivery", async () => {
  const scheduler = new DagScheduler();
  const attempts: string[] = [];
  const check = "bun probe.mjs";
  const actual = [[0, 4], [4, 6], [5, 8]];
  const final = "test ! -e probe.mjs && grep -qx 2 overlaps.txt";
  scheduler.startRun({
    cwd, goal: "Identify overlapping subtitles. Adjacent captions are valid.",
    steps: [
      { ...prepare, goal: "Develop and test a local checker", handoff: { verify: [check] } },
      { id: "use", title: "Check", mode: "write", goal: "List overlap indices only", dependsOn: ["prepare"], verify: [final] },
    ],
    runtime: {
      settings: DEFAULT_SETTINGS, isProjectTrusted: true,
      async executeTurn(input) {
        attempts.push(input.step.id);
        const script = join(input.workDir, "probe.mjs");
        if (input.step.id === "prepare") {
          const op = input.repairFeedback?.includes("adjacent captions") ? "<" : "<=";
          writeFileSync(script, `
            import assert from "node:assert/strict";
            const overlaps = spans => spans.flatMap(([start], i) => i && start ${op} spans[i-1][1] ? [i] : []);
            assert.deepEqual(overlaps([[0, 2], [1, 3]]), [1]);
            assert.deepEqual(overlaps([[0, 2], [2, 3]]), [], "adjacent captions");
            console.log(process.argv[2] ? overlaps(JSON.parse(process.argv[2])).join(",") : "both cases passed");
          `);
        } else {
          expect(buildStepUserPrompt(input)).toContain("both cases passed");
          const result = Bun.spawnSync([process.execPath, script, JSON.stringify(actual)]);
          writeFileSync(join(input.workDir, "overlaps.txt"), result.stdout);
          rmSync(script);
        }
        return { outcome: "done", assistantText: "Ready", usage };
      },
    },
  });
  await scheduler.waitForIdle();
  expect(attempts).toEqual(["prepare", "prepare", "use"]);
  expect(scheduler.getRun()?.status).toBe("ready_to_apply");
  expect(scheduler.previewApply(true).preview?.changedFiles).toEqual(["overlaps.txt"]);
});
