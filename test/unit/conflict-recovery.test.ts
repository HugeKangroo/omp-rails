import { buildDagSteps } from "../../src/core/dag-graph.ts";
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import type { StepInput } from "../../src/core/types.ts";
import { DagScheduler, type SchedulerRuntime } from "../../src/runner/dag-scheduler.ts";
import { planExtendedSteps } from "../../src/core/templates.ts";
import { createInitialRunState, isCandidateVerified, normalizeHydratedRun } from "../../src/runner/run-store.ts";

const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
const done = { outcome: "done" as const, assistantText: "done", usage };
const write = (id: string, dependsOn: string[] = []): StepInput => ({ id, title: id, goal: id, mode: "write", dependsOn, review: false });
const resolve = write("resolve", ["b", "a"]);
const final = { ...write("final", ["a", "b"]), goal: "produce final.txt", verify: ["test -s final.txt"] };
const settings = { ...DEFAULT_SETTINGS, rigor: "fast" as const };

async function inProject(driver: string, work: (cwd: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "rails-conflict-"));
  const prev = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = join(root, "cache");
  try {
    const cwd = mkdtempSync(join(root, "project-"));
    if (driver === "git") {
      execFileSync("git", ["init", "-q"], { cwd });
      execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.org",
        "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "base"], { cwd });
    }
    await work(cwd);
  } finally {
    if (prev === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prev;
    rmSync(root, { recursive: true, force: true });
  }
}

function writeDraft(workDir: string, id: string, file = "draft.txt") {
  writeFileSync(join(workDir, file), id + "\n");
  rmSync(join(workDir, file + ".omp-conflict-theirs"), { force: true });
}

for (const driver of ["cow", "git"]) {
  test(driver + " repair resumes the original goal, checks and review, then its skipped descendants", () => inProject(driver, async (cwd) => {
    const calls: string[] = [], reviewed: string[] = [];
    const runtime: SchedulerRuntime = {
      settings, isProjectTrusted: true,
      executeTurn: async ({ workDir, step }) => {
        calls.push(step.id);
        if (step.id === "final") {
          expect(readFileSync(join(workDir, "draft.txt"), "utf8")).toBe("resolve\n");
          writeFileSync(join(workDir, "final.txt"), "done\n");
        } else if (step.mode === "write") writeDraft(workDir, step.id);
        else expect(readFileSync(join(workDir, "final.txt"), "utf8")).toBe("done\n");
        return done;
      },
      reviewStep: async ({ step }) => {
        reviewed.push(step.id);
        return { result: { passed: true, verdict: "PASS", issues: [] }, usage };
      },
    };
    const original = new DagScheduler();
    original.startRun({
      cwd, goal: "ship final.txt", runtime, acceptance: ["final exists"], verify: ["grep -q done final.txt"],
      steps: [write("a"), write("b"), { ...final, review: true, acceptance: ["complete"] },
        { ...write("report", ["check"]), mode: "read" }, { ...write("check", ["final"]), mode: "read" }],
    });
    await original.waitForIdle();
    const before = original.getRun()!;
    expect(before.steps.map((s) => s.status)).toEqual(["passed", "passed", "failed", "skipped", "skipped"]);
    expect(before.steps[2]!.attempt).toBe(0);
    const resumed = new DagScheduler();
    resumed.hydrate(cwd);
    resumed.extendRun([{ ...resolve, verify: ["test -s draft.txt"] }], runtime);
    await resumed.waitForIdle();
    const run = resumed.getRun()!;
    expect(run.status).toBe("ready_to_apply");
    expect(run.steps.slice(0, 2)).toEqual(before.steps.slice(0, 2));
    expect(calls.slice(2)).toEqual(["resolve", "final", "check", "report"]);
    expect(run.steps[2]).toMatchObject({ ...final, status: "passed", review: true, acceptance: ["complete"],
      originalDependsOn: ["a", "b"], dependsOn: ["a", "b", "resolve"] });
    expect(run.steps[2]!.verifyRuns).toContainEqual(expect.objectContaining({ command: "test -s final.txt", exitCode: 0 }));
    expect(reviewed).toContain("final");
    expect(run.steps.at(-1)!.verify).toEqual(["test -s draft.txt"]);
    expect(run.steps.at(-1)!.acceptance).toBeUndefined();
    expect(run.integratedVerifyRuns?.map((v) => v.command)).toContain("grep -q done final.txt");
    expect(resumed.previewApply(true).preview?.changedFiles).toContain("final.txt");
  }), 20_000);
}

test("resolving only the draft never discharges the missing final.txt obligation", () => inProject("cow", async (cwd) => {
  const scheduler = new DagScheduler();
  const runtime: SchedulerRuntime = { settings, isProjectTrusted: true, executeTurn: async ({ workDir, step }) => {
    writeDraft(workDir, step.id);
    return done;
  } };
  scheduler.startRun({ cwd, goal: final.goal, steps: [write("a"), write("b"), final], runtime });
  await scheduler.waitForIdle();
  expect(() => scheduler.extendRun([resolve, write("bypass", ["final"])], runtime)).toThrow(/unsatisfied/);
  scheduler.extendRun([resolve], runtime);
  await scheduler.waitForIdle();
  const run = scheduler.getRun()!;
  expect(run.steps[2]!.status).toBe("failed");
  expect(run.steps[2]!.verifyRuns.some((v) => v.command === "test -s final.txt" && v.exitCode !== 0)).toBe(true);
  expect(run.steps[2]!.supersededByFirstPass).toBeFalsy();
  expect(run.status).toBe("failed");
  expect(run.candidateCommit).toBeUndefined();
  expect(scheduler.previewApply(true).preview).toBeFalsy();
}));

test("repairs belong to their branches, including a blocked read and two independent collisions", () => inProject("cow", async (cwd) => {
  const scheduler = new DagScheduler();
  const runtime: SchedulerRuntime = { settings, isProjectTrusted: true, executeTurn: async ({ workDir, step }) => {
    if (step.id === "inspect") expect(readFileSync(join(workDir, "draft.txt"), "utf8")).toBe("resolve\n");
    else if (step.id === "publish") writeFileSync(join(workDir, "final.txt"), "published\n");
    else writeDraft(workDir, step.id, ["c", "d", "fix2"].includes(step.id) ? "other.txt" : "draft.txt");
    return done;
  } };
  scheduler.startRun({ cwd, goal: "two independent merges", runtime, steps: [
    write("a"), write("b"), write("c"), write("d"), { ...write("inspect", ["a", "b"]), mode: "read" },
    write("publish", ["c", "d"]),
  ] });
  await scheduler.waitForIdle();
  const before = scheduler.getRun()!;
  const unrelated = planExtendedSteps(before, [write("other", ["a", "c"])]);
  expect(unrelated.at(-1)!.allowConflictWorktree).toBeFalsy();
  expect(unrelated.slice(4, 6).map((s) => s.status)).toEqual(["failed", "failed"]);
  scheduler.extendRun([resolve], runtime);
  await scheduler.waitForIdle();
  const partial = scheduler.getRun()!;
  expect(partial.status).toBe("failed");
  expect(partial.steps[4]!.status).toBe("passed");
  expect(partial.steps[5]).toEqual(before.steps[5]);
  scheduler.extendRun([write("fix2", ["c", "d"])], runtime);
  await scheduler.waitForIdle();
  expect(scheduler.getRun()!.status).toBe("ready_to_apply");
  expect(scheduler.previewApply(true).preview?.changedFiles).toContain("final.txt");
}));

test("extension preserves cancellation, budget stops, first_pass exclusions and actual worker failures", () => {
  const run = createInitialRunState({
    launchCwd: ".", repoRoot: ".", isGitRepo: false, settings, goal: "ship",
    steps: buildDagSteps([write("a"), write("b"), final, write("cancelled", ["final"]), write("loser", ["final"])]),
  });
  for (const source of run.steps.slice(0, 2)) source.status = "passed";
  const target = run.steps[2]!;
  Object.assign(target, { status: "failed", conflictFiles: ["draft.txt"], conflictSources: { merged: ["a"], incoming: "b" } });
  run.steps[3]!.status = "cancelled";
  Object.assign(run.steps[4]!, { status: "skipped", supersededByFirstPass: true });
  const plan = planExtendedSteps(run, [resolve]);
  expect(plan.map((s) => s.status)).toEqual(["passed", "passed", "pending", "cancelled", "skipped", "pending"]);
  expect(target.status).toBe("failed");
  expect(planExtendedSteps({ ...run, budgetStopped: true }, [resolve])[2]!.status).toBe("failed");
  target.attempt = 1;
  expect(planExtendedSteps(run, [resolve])[2]!.status).toBe("failed");
  target.attempt = 0;
  target.conflictSources = undefined;
  run.error = "冲突";
  expect(planExtendedSteps(run, [resolve]).at(-1)!.allowConflictWorktree).toBeFalsy();
});


test("a third branch unrelated to the conflicting files cannot claim the repair", () => inProject("cow", async (cwd) => {
  const scheduler = new DagScheduler();
  const runtime: SchedulerRuntime = { settings, isProjectTrusted: true, executeTurn: async ({ workDir, step }) => {
    if (step.id === "final") writeFileSync(join(workDir, "final.txt"), "finished\n");
    else writeDraft(workDir, step.id, step.id === "extra" ? "side.txt" : "draft.txt");
    return done;
  } };
  scheduler.startRun({ cwd, goal: final.goal, runtime,
    steps: [write("a"), write("extra"), write("b"), { ...final, dependsOn: ["a", "extra", "b"] }] });
  await scheduler.waitForIdle();
  const run = scheduler.getRun()!;
  expect(run.steps[3]!.conflictSources).toEqual({ merged: ["a"], incoming: "b" });
  const unrelated = planExtendedSteps(run, [write("other", ["extra", "b"])]);
  expect(unrelated[3]!.status).toBe("failed");
  expect(unrelated.at(-1)!.allowConflictWorktree).toBeFalsy();
  scheduler.extendRun([resolve], runtime);
  await scheduler.waitForIdle();
  expect(scheduler.getRun()!.status).toBe("ready_to_apply");
  expect(scheduler.previewApply(true).preview?.changedFiles.sort()).toEqual(["draft.txt", "final.txt", "side.txt"]);
}));

test("a legacy candidate cannot use a false first_pass flag to hide an unresolved goal", () => {
  const legacy = createInitialRunState({
    launchCwd: ".", repoRoot: ".", isGitRepo: false, settings, goal: "ship",
    steps: buildDagSteps([write("a"), write("b"), final, resolve]),
  });
  for (const step of legacy.steps) step.status = "passed";
  Object.assign(legacy.steps[2]!, { status: "failed", conflictFiles: ["draft.txt"], supersededByFirstPass: true });
  Object.assign(legacy, { status: "ready_to_apply", baseCommit: "base", candidateCommit: "draft", verifiedCandidateCommit: "draft", verifiedConfigHash: "hash" });
  legacy.steps[3]!.commitSha = "draft";
  const recovered = normalizeHydratedRun(legacy);
  expect(recovered.steps[2]!.supersededByFirstPass).toBeFalsy();
  expect(isCandidateVerified(recovered)).toBe(false);
  expect(recovered.status).toBe("paused");
});
