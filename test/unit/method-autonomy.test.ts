import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clips } from "../../scripts/cut-marker-fixture.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import type { StepInput } from "../../src/core/types.ts";
import { DagScheduler, type SchedulerRuntime } from "../../src/runner/dag-scheduler.ts";

const samples = [...clips, [12, 12, 180, 180, 12, 12]];
const baseline = "candidates=[[2],[2,3,5,8],[2,4]]";
const labels = "cuts=[[2],[5,8],[2,4]]";
const skill = { name: "flash-pair", filePath: "/methods/flash-pair/SKILL.md" };
const pairRule = "Drop both edges of a single frame that immediately returns to its previous level.";

function detect(frames: number[]) {
  return frames.flatMap((level, i) => i > 0 && Math.abs(level - frames[i - 1]!) > 80 ? [i] : []);
}

function adjacent(edges: number[]) {
  return edges.some((e, i) => edges[i + 1] === e + 1);
}

for (const scenario of ["valid", "missing", "changed samples", "changed parameters", "failed command"]) {
  test(`baseline evidence before tuning — ${scenario}`, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "rails-baseline-"));
    const calls: string[] = [];
    const scheduler = new DagScheduler();
    try {
      const original = { frames: samples, threshold: 80 };
      const observed = {
        frames: scenario === "changed samples" ? samples.slice(1) : samples,
        threshold: scenario === "changed parameters" ? 90 : 80,
      };
      writeFileSync(join(cwd, "inputs.json"), JSON.stringify(observed));
      if (scenario !== "missing") {
        writeFileSync(join(cwd, "baseline.json"), JSON.stringify({ ...original, cuts: samples.map(detect) }));
      }
      writeFileSync(join(cwd, "verify-baseline.ts"), `
        import assert from "node:assert/strict";
        const { frames, threshold } = await Bun.file("inputs.json").json();
        const saved = await Bun.file("baseline.json").json();
        const cuts = frames.map(xs => xs.flatMap((x, i) => i > 0 && Math.abs(x - xs[i - 1]) > threshold ? [i] : []));
        assert.deepEqual(saved, { frames, threshold, cuts });
      `);
      const check = scenario === "failed command" ? "exit 7" : "bun verify-baseline.ts";
      scheduler.startRun({
        cwd, goal: "Tune only after reproducing the baseline on the same samples and parameters",
        steps: [
          { id: "base", mode: "action", title: "Baseline", goal: "Check the measurement", verify: [check], retryable: false },
          { id: "formats", mode: "read", title: "Explore", goal: "Compare output formats" },
          { id: "tune", mode: "action", title: "Tune", goal: "Tune the detector", dependsOn: ["base"] },
        ],
        runtime: {
          settings: DEFAULT_SETTINGS, isProjectTrusted: true,
          async executeTurn({ step }) {
            calls.push(step.id);
            return { outcome: "done", assistantText: "Baseline looks good", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
          },
        },
      });
      await scheduler.waitForIdle();
      const [base, formats] = scheduler.getRun()!.steps;
      expect(formats!.status).toBe("passed");
      expect(base!.verifyRuns).toHaveLength(1);
      expect(base!.verifyRuns[0]!.exitCode === 0).toBe(scenario === "valid");
      expect(calls.filter(id => id === "tune")).toHaveLength(scenario === "valid" ? 1 : 0);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
}

function refine(frames: number[], edges: number[], prescribed: boolean) {
  if (!adjacent(edges)) return edges;
  if (prescribed) {
    const flash = edges.filter(i => edges.includes(i + 1) && frames[i - 1] === frames[i + 1]);
    return edges.filter(i => !flash.includes(i) && !flash.includes(i - 1));
  }
  const median = frames.map((level, i) => i === 0 || i === frames.length - 1
    ? level : [frames[i - 1]!, level, frames[i + 1]!].sort((a, b) => a - b)[1]!);
  return detect(median);
}

// Simulate the host and model only. The scheduler, prompts, Skill adoption and persisted handoff are real.
function fixture() {
  const methods: string[] = [];
  const sdk = {
    SKILL_PROMPT_MESSAGE_TYPE: "skill-prompt",
    buildSkillPromptMessage: async () => ({ message: pairRule, details: { path: skill.filePath } }),
    createAgentSession: async () => {
      const messages: { role: string; content: string }[] = [];
      let prescribed = false;
      return { session: {
        messages,
        getActiveToolNames: () => ["read"],
        setActiveToolsByName() {},
        sendCustomMessage(msg: { content: string }) { prescribed = msg.content === pairRule; },
        prompt(text: string) {
          if (text.includes("Measure raw jumps")) {
            methods.push("raw");
            messages.push({ role: "assistant", content: "candidates=" + JSON.stringify(samples.map(detect)) });
            return;
          }
          const evidence = text.match(/^candidates=(.+)$/m)?.[1];
          if (!evidence || !text.includes("Independent review passed")) throw new Error("Missing reviewed baseline");
          const raw: number[][] = JSON.parse(evidence);
          const cuts = samples.map((frames, i) => refine(frames, raw[i]!, prescribed));
          methods.push(prescribed ? "pair" : "median");
          messages.push({ role: "assistant", content: "cuts=" + JSON.stringify(cuts) });
        },
      } };
    },
  };
  const runtime: SchedulerRuntime = {
    pi: { pi: sdk }, settings: DEFAULT_SETTINGS, isProjectTrusted: true, hostCtx: { skills: [skill] },
    async reviewStep({ step, workerOutput }) {
      const passed = !step.method && workerOutput === (step.id === "sample" ? baseline : labels);
      return {
        result: { passed, verdict: passed ? "PASS" : "FAIL", issues: passed ? [] : ["Check the independent frame labels"] },
        usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      };
    },
  };
  return { methods, runtime };
}

for (const outer of ["fixed", "adaptive"]) {
  for (const inner of ["fixed", "adaptive"]) {
    test(`cut detection with ${outer} assignments and ${inner} local methods`, async () => {
      const cwd = mkdtempSync(join(tmpdir(), "rails-cuts-"));
      const { methods, runtime } = fixture();
      const sample: StepInput = { id: "sample", title: "Baseline", goal: "Measure raw jumps above 80", mode: "read", review: true };
      const tune: StepInput = {
        id: "tune", title: "Tune", goal: "Suppress flashes but keep two-frame shots", mode: "read", review: true,
        dependsOn: ["sample"], useSkills: inner === "fixed" ? [skill.name] : undefined,
      };
      let scheduler = new DagScheduler();
      try {
        const steps = outer === "fixed" ? [sample, tune] : [sample];
        scheduler.startRun({ cwd, goal: "Locate cuts in the sample set", steps, runtime });
        await scheduler.waitForIdle();
        if (outer === "adaptive") {
          expect(methods).toEqual(["raw"]);
          scheduler = new DagScheduler();
          const prior = scheduler.hydrate(cwd)!.steps[0]!;
          expect(prior.reviewResult?.passed).toBe(true);
          const raw: number[][] = JSON.parse(prior.summary!.slice("candidates=".length));
          if (raw.some(adjacent)) scheduler.extendRun([tune], runtime);
          await scheduler.waitForIdle();
        }
        const run = scheduler.getRun()!;
        expect(methods).toEqual(["raw", inner === "fixed" ? "pair" : "median"]);
        expect(run.status).toBe("completed");
        expect(run.steps[1]!.summary).toBe(labels);
        expect(run.steps[1]!.reviewResult?.passed).toBe(true);
      } finally { rmSync(cwd, { recursive: true, force: true }); }
    });
  }
}
