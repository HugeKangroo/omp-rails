import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { checkSensitiveApplyBarrier, recordSensitivePreview, type SensitivePreviewRecord } from "../../src/host/approval.ts";
import { registerHarnessTools } from "../../src/host/tools.ts";
import { DagScheduler, type SchedulerRuntime } from "../../src/runner/dag-scheduler.ts";
import { approvePreview } from "../../src/runner/run-delivery.ts";
import { isCandidateVerified } from "../../src/runner/run-store.ts";

const usage = { costUsd: 0, inputTokens: 0, outputTokens: 0 };
const done = { outcome: "done" as const, assistantText: "ok", usage };
const originalCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
let root: string, cwd: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rails-extended-preview-"));
  cwd = join(root, "project");
  mkdirSync(cwd);
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = join(root, "cache");
});
afterEach(() => {
  if (originalCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = originalCache;
  rmSync(root, { recursive: true, force: true });
});

const runtime: SchedulerRuntime = {
  settings: DEFAULT_SETTINGS, isProjectTrusted: true,
  async executeTurn({ workDir, step }) {
    if (step.mode === "write") writeFileSync(join(workDir, step.title), step.id);
    return done;
  },
  async reviewStep() { return { result: { passed: true, verdict: "PASS", issues: [] }, usage }; },
};

async function stage(files: string[]) {
  const scheduler = new DagScheduler();
  scheduler.startRun({
    cwd, goal: "prepare files", applyMode: "confirm", runtime,
    steps: files.map((title, i) => ({ id: "w" + i, title, goal: "write", mode: "write" })),
  });
  await scheduler.waitForIdle();
  expect(scheduler.getRun()?.status).toBe("ready_to_apply");
  return scheduler;
}

for (const mode of ["read", "action"] as const) {
  test(mode + " extension keeps a read-only preview through pause, failure and recovery", async () => {
    const scheduler = await stage(["draft.txt"]);
    const prior = approvePreview(scheduler.previewApply(true));
    const entered = Promise.withResolvers<void>();
    const followup: SchedulerRuntime = {
      ...runtime,
      async executeTurn({ signal }) {
        entered.resolve();
        await new Promise(resolve => signal!.addEventListener("abort", resolve, { once: true }));
        return { ...done, outcome: "aborted" };
      },
    };
    scheduler.extendRun([{ id: "check", title: "check", goal: "verify", mode, dependsOn: ["w0"] }], followup);
    await entered.promise;
    expect(scheduler.previewApply(true).preview?.changedFiles).toEqual(["draft.txt"]);
    expect(isCandidateVerified(scheduler.getRun()!)).toBe(false);
    scheduler.pauseRun();
    await scheduler.waitForIdle();

    const resumed = new DagScheduler();
    expect(resumed.hydrate(cwd)?.status).toBe("paused");
    const paused = resumed.previewApply(true);
    expect(paused.run.candidateCommit).toBe(prior.candidateCommit);
    expect(paused.run.verifiedConfigHash).toBeUndefined();
    expect(resumed.applyChanges(true, approvePreview(paused)).ok).toBe(false);
    await resumed.resumeRun({ ...runtime, async executeTurn() { throw new Error("review unavailable"); } });
    await resumed.waitForIdle();
    const failed = resumed.previewApply(true);
    expect(failed.run.status).toBe("failed");
    expect(failed.preview?.diffPatch).toBe(paused.preview!.diffPatch);
    expect(resumed.applyChanges(true, approvePreview(failed)).ok).toBe(false);
    expect(existsSync(join(cwd, "draft.txt"))).toBe(false);

    await resumed.resumeRun(runtime);
    await resumed.waitForIdle();
    const ready = resumed.previewApply(true);
    expect(ready.run.status).toBe("ready_to_apply");
    expect(ready.run.candidateCommit).toBe(prior.candidateCommit);
    expect(ready.run.steps[0]?.attempt).toBe(1);
    expect(resumed.applyChanges(true, prior).ok).toBe(false);
    expect(resumed.applyChanges(true, approvePreview(ready)).ok).toBe(true);
    expect(readFileSync(join(cwd, "draft.txt"), "utf8")).toBe("w0");
  });
}

test("an integrated Git preview survives a failed read, but a new write retires it", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  git("init", "-q");
  git("-c", "user.name=test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "base");
  const scheduler = await stage(["AGENTS.md", "draft.txt"]);
  const initial = scheduler.previewApply(true);
  const integrated = initial.run.candidateWorktree!;
  expect(initial.run.candidateBranch).toContain("_internal/");
  const failing: SchedulerRuntime = { ...runtime, async executeTurn() { throw new Error("interrupted"); } };
  const extra = { id: "audit", title: "audit", goal: "check", dependsOn: ["w0", "w1"] };
  scheduler.extendRun([{ ...extra, mode: "read" }], failing);
  await scheduler.waitForIdle();
  expect(scheduler.getRun()?.status).toBe("failed");
  expect(existsSync(integrated)).toBe(true);
  expect(scheduler.previewApply(true).preview?.changedFiles).toEqual(["AGENTS.md", "draft.txt"]);
  const tools = new Map<string, any>();
  registerHarnessTools({
    pi: { registerTool: (tool: any) => tools.set(tool.name, tool) }, getScheduler: () => scheduler,
    resolveRepoRoot: () => cwd, resolveTrust: () => true, loadSettings: () => DEFAULT_SETTINGS,
  });
  const apply = (action: string) => tools.get("dag_apply").execute("call", { action }, undefined, undefined, { cwd });
  const preview = await apply("preview");
  expect(preview.content[0].text).toContain("不可写回");
  expect(preview.details.sensitiveFiles).toContain("AGENTS.md");
  expect((await apply("apply")).details.blocked).toBe(true);
  expect(existsSync(join(cwd, "AGENTS.md"))).toBe(false);

  scheduler.extendRun([{ ...extra, id: "replace", mode: "write" }], failing);
  await scheduler.waitForIdle();
  expect(scheduler.getRun()?.candidateCommit).toBeUndefined();
  expect(existsSync(integrated)).toBe(false);
  expect(scheduler.previewApply(true).preview).toBeNull();
});

test("re-accepting the same protected candidate requires a fresh cross-turn preview", async () => {
  const scheduler = await stage(["AGENTS.md"]);
  const { run, governance } = scheduler.previewApply(true);
  const files = ["AGENTS.md"];
  const records = new Map<string, SensitivePreviewRecord>();
  const preview = (turn: number) => recordSensitivePreview(records, { epoch: 1, turn }, cwd, scheduler.getRun()!, governance, files);
  const block = (turn: number) => checkSensitiveApplyBarrier({ epoch: 1, turn }, cwd, scheduler.getRun()!, governance, files, records);
  const candidate = run.candidateCommit;
  preview(1);
  expect(block(2)).toBeNull();
  scheduler.extendRun([{ id: "review", title: "review", goal: "check", mode: "read", dependsOn: ["w0"] }], runtime);
  await scheduler.waitForIdle();
  expect(scheduler.getRun()?.candidateCommit).toBe(candidate);
  expect(scheduler.getRun()?.status).toBe("ready_to_apply");
  expect(block(2)).toContain("preview");
  preview(2);
  expect(block(2)).toContain("同一轮");
  expect(block(3)).toBeNull();
});
