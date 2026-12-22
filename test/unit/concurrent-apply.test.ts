import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { DagScheduler, type ApprovedApplyTarget } from "../../src/runner/dag-scheduler.ts";
import { capturePreApplyBackups, captureWorkspaceFingerprint, readUndoRecordRaw, restoreLastApplyUndo, saveApplyUndoRecord } from "../../src/runner/fs-diff.ts";

const original = Array.from({ length: 24 }, (_, i) => `line ${i + 1}\n`).join("");
const proposed = original.replace("line 1", "candidate");
const edited = original.replace("line 24", "user");
let root: string, cwd: string, oldCache: string | undefined, oldDisableOvnfs: string | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "rails-concurrent-")));
  cwd = join(root, "project");
  mkdirSync(cwd);
  oldCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  oldDisableOvnfs = process.env.OMP_RAILS_DISABLE_OVNFS;
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = join(root, "cache");
});
afterEach(() => {
  if (oldCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = oldCache;
  if (oldDisableOvnfs === undefined) delete process.env.OMP_RAILS_DISABLE_OVNFS;
  else process.env.OMP_RAILS_DISABLE_OVNFS = oldDisableOvnfs;
  rmSync(root, { recursive: true, force: true });
});

async function stage(git: boolean, afterBackup?: () => void) {
  if (git) process.env.OMP_RAILS_DISABLE_OVNFS = "1";
  else delete process.env.OMP_RAILS_DISABLE_OVNFS;
  for (const file of ["a.txt", "b.txt"]) writeFileSync(join(cwd, file), original);
  if (git) {
    const run = (...args: string[]) => execFileSync("git", args, { cwd });
    run("init", "-q");
    run("add", "-A");
    run("-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
  }
  const scheduler = new DagScheduler();
  scheduler.startRun({
    cwd, goal: "revise both documents", applyMode: "confirm",
    steps: [{ id: "write", title: "write", goal: "change first lines", mode: "write", review: false }],
    runtime: {
      settings: DEFAULT_SETTINGS, isProjectTrusted: true,
      onStateChange(run) { if (run.status === "applying") afterBackup?.(); },
      async executeTurn({ workDir }) {
        for (const file of ["a.txt", "b.txt"]) writeFileSync(join(workDir, file), proposed);
        return { outcome: "done", assistantText: "ready", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
      },
    },
  });
  await scheduler.waitForIdle();
  return scheduler;
}

function approve(scheduler: DagScheduler): ApprovedApplyTarget {
  const { run, preview, unrestorableFiles } = scheduler.previewApply(true);
  return {
    runId: run.runId, revision: run.revision ?? 0, baseCommit: run.baseCommit, candidateCommit: run.candidateCommit,
    verifiedConfigHash: run.verifiedConfigHash, changedFiles: preview!.changedFiles, unrestorableFiles,
  };
}

// Keep module hooks out of the test runner. Perform the actual rename / git apply, then simulate an editor saving.
function editDuringWrite(approved: ApprovedApplyTarget, between = false, reportGitFailure = false) {
  const script = `
    import { mock } from "bun:test";
    import * as fs from "node:fs";
    import * as cp from "node:child_process";
    const { renameSync } = fs, { spawnSync } = cp;
    const { cwd, approved, between, reportGitFailure } = JSON.parse(process.env.RAILS_SCENARIO);
    function edit() { fs.appendFileSync(cwd + "/b.txt", "concurrent edit\\n"); }
    mock.module("node:fs", () => ({ ...fs, renameSync(src, dst) {
      renameSync(src, dst);
      if (dst === cwd + (between ? "/a.txt" : "/b.txt")) edit();
    } }));
    mock.module("node:child_process", () => ({ ...cp, spawnSync(cmd, args, opts) {
      const applying = cmd === "git" && args.includes("apply") && !args.includes("--check");
      if (applying && between) edit();
      const result = spawnSync(cmd, args, opts);
      if (applying && reportGitFailure) return { ...result, status: 1 };
      if (applying && !between && !result.status) edit();
      return result;
    } }));
    const { DagScheduler } = await import("./src/runner/dag-scheduler.ts");
    const scheduler = new DagScheduler();
    scheduler.hydrate(cwd);
    console.log(JSON.stringify(scheduler.applyChanges(true, approved)));
  `;
  const output = execFileSync(process.execPath, ["-e", script], {
    cwd: join(import.meta.dir, "../.."), encoding: "utf8",
    env: { ...process.env, RAILS_SCENARIO: JSON.stringify({ cwd, approved, between, reportGitFailure }) },
  });
  return JSON.parse(output);
}

for (const git of [true, false]) describe(git ? "Git delivery" : "CoW delivery", () => {
  for (const when of ["before preview", "after approval", "after backup"]) {
    test(`an edit ${when} keeps the pending candidate and the previous usable undo`, async () => {
      const edit = () => writeFileSync(join(cwd, "b.txt"), edited);
      const scheduler = await stage(git, when === "after backup" ? edit : undefined);
      const previous = capturePreApplyBackups(cwd, ["prior.txt"]);
      writeFileSync(join(cwd, "prior.txt"), "previous");
      previous[0]!.after = captureWorkspaceFingerprint(cwd, "prior.txt");
      saveApplyUndoRecord(cwd, { runId: "prev" }, previous, true);
      const prior = readUndoRecordRaw(cwd);
      if (when === "before preview") edit();
      const approved = approve(scheduler);
      if (when === "after approval") edit();
      const applied = scheduler.applyChanges(true, approved);
      expect(applied.ok).toBe(false);
      expect(applied.appliedFiles).toEqual([]);
      expect(scheduler.getRun()!.status).toBe("ready_to_apply");
      expect(scheduler.getRun()!.candidateCommit).toBe(approved.candidateCommit);
      expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe(original);
      expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe(edited);
      expect(readUndoRecordRaw(cwd)).toBe(prior);
      expect(restoreLastApplyUndo(cwd, "prev").ok).toBe(true);
    });
  }

  for (const between of [false, true]) {
    const at = git ? "inside git apply" : "between file replacements";
    test(`an edit ${between ? at : "after writing"} cannot be absorbed into undo`, async () => {
      const scheduler = await stage(git);
      const result = editDuringWrite(approve(scheduler), between);
      expect(result.ok).toBe(false);
      expect(result.appliedFiles).toEqual(["a.txt"]);
      expect(result.error).toContain("状态不明：b.txt");
      expect(scheduler.hydrate(cwd)!.status).toBe("apply_failed");
      expect(readUndoRecordRaw(cwd)).toContain("b.txt");
      expect(scheduler.undoLastApply().ok).toBe(false);
      expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe(proposed);
      expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe((between && !git ? original : proposed) + "concurrent edit\n");
    });
  }

  test("only the intended result can be undone", async () => {
    const scheduler = await stage(git);
    expect(scheduler.applyChanges(true, approve(scheduler)).ok).toBe(true);
    writeFileSync(join(cwd, "b.txt"), edited);
    expect(scheduler.undoLastApply().ok).toBe(false);
    expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe(edited);
    writeFileSync(join(cwd, "b.txt"), proposed);
    expect(scheduler.undoLastApply().ok).toBe(true);
    expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe(original);
  });
});


test("Git returning failure after writing leaves the recovery record in place", async () => {
  const scheduler = await stage(true);
  const result = editDuringWrite(approve(scheduler), false, true);
  expect(result.ok).toBe(false);
  expect(result.error).toContain("状态不明：a.txt, b.txt");
  expect(scheduler.hydrate(cwd)!.status).toBe("apply_failed");
  expect(readUndoRecordRaw(cwd)).toContain("b.txt");
  expect(scheduler.undoLastApply().ok).toBe(false);
  expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe(proposed);
});
