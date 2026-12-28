import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { DagScheduler } from "../../src/runner/dag-scheduler.ts";
import { runFastVerifyChecks } from "../../src/runner/fast-verify.ts";
import { capturePreApplyBackups, listUnrestorableUndoFiles } from "../../src/runner/fs-diff.ts";
import { prepareWorkspaceApply, resolveSealedArtifactDetail } from "../../src/runner/workspace-driver.ts";

const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
let cwd: string;
beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), "rails-baseline-")); });
afterEach(() => { rmSync(cwd, { recursive: true, force: true }); });
function commit() {
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "base");
  return git("rev-parse", "HEAD");
}

test("large Git originals distinguish missing paths, differing bytes and invalid bases", () => {
  const content = Buffer.alloc(3 * 1024 ** 2, 12);
  writeFileSync(join(cwd, "file1.bin"), content);
  const baseCommit = commit();
  const missing = "file[1].bin";
  writeFileSync(join(cwd, missing), content);
  expect(listUnrestorableUndoFiles(cwd, [missing, "file1.bin"], baseCommit)).toEqual([missing]);
  expect(capturePreApplyBackups(cwd, [missing, "file1.bin"], { baseCommit })).toMatchObject([
    { skippedTooLarge: true }, { restoreFromGitBase: true },
  ]);
  content[0] = 42;
  writeFileSync(join(cwd, "file1.bin"), content);
  expect(listUnrestorableUndoFiles(cwd, ["file1.bin"], baseCommit)).toEqual(["file1.bin"]);
  expect(() => listUnrestorableUndoFiles(cwd, ["file1.bin"], "missing-ref")).toThrow("无法读取基线文件");
  expect(() => capturePreApplyBackups(cwd, [missing], { baseCommit: "missing-ref" })).toThrow("无法读取基线文件");
});

test("Git preview re-exports sealed bytes and still refuses to overwrite overlapping untracked files", async () => {
  const prev = process.env.OMP_RAILS_DISABLE_OVNFS;
  process.env.OMP_RAILS_DISABLE_OVNFS = "1";
  try {
    const base = commit();
    const scheduler = new DagScheduler();
    scheduler.startRun({
      cwd, goal: "produce image", steps: [{ id: "w", title: "w", goal: "write", mode: "write", review: false }],
      runtime: {
        settings: DEFAULT_SETTINGS, isProjectTrusted: true,
        async executeTurn({ workDir }) {
          writeFileSync(join(workDir, "image.png"), "sealed");
          return { outcome: "done", assistantText: "done", usage };
        },
      },
    });
    await scheduler.waitForIdle();
    const run = scheduler.getRun()!;
    expect(run.status).toBe("ready_to_apply");
    const original = join(cwd, "image.png");
    writeFileSync(original, Buffer.alloc(3 * 1024 ** 2));
    expect(scheduler.previewApply(true).unrestorableFiles).toEqual(["image.png"]);
    const image = () => resolveSealedArtifactDetail(run, run.steps[0]!, "image.png")!.path!;
    const preview = image();
    writeFileSync(preview, "modified");
    expect(readFileSync(image(), "utf8")).toBe("sealed");
    rmSync(preview);
    symlinkSync(original, preview);
    expect(readFileSync(image(), "utf8")).toBe("sealed");
    expect(prepareWorkspaceApply(run, base, run.candidateCommit!).ok).toBe(false);
    expect(readFileSync(original).length).toBe(3 * 1024 ** 2);
  } finally {
    if (prev === undefined) delete process.env.OMP_RAILS_DISABLE_OVNFS;
    else process.env.OMP_RAILS_DISABLE_OVNFS = prev;
  }
});

test("untrusted required checks cannot start a dependent action or execute a shell", async () => {
  const input = { cwd, isProjectTrusted: false, changedFiles: [] };
  const verify = ["touch ran"];
  expect(await runFastVerifyChecks(input)).toEqual({ ok: true, ran: [] });
  expect(await runFastVerifyChecks({ ...input, extraCommands: verify })).toMatchObject({
    ok: false, ran: [], failed: { id: "verify-trust", configError: true },
  });
  const trace: string[] = [];
  const scheduler = new DagScheduler();
  scheduler.startRun({
    cwd, goal: "check before notify", steps: [
      { id: "check", title: "check", goal: "check", mode: "action", review: false, verify },
      { id: "notify", title: "notify", goal: "notify", mode: "action", review: false, dependsOn: ["check"] },
    ],
    runtime: {
      settings: DEFAULT_SETTINGS, isProjectTrusted: false,
      async executeTurn({ step }) {
        trace.push(step.id);
        return { outcome: "done", assistantText: "done", usage };
      },
    },
  });
  await scheduler.waitForIdle();
  expect(trace).not.toContain("notify");
  expect(scheduler.getRun()!.status).toBe("failed");
  expect(scheduler.getRun()!.steps[0]!.verifyRuns).toEqual([]);
  expect(existsSync(join(cwd, "ran"))).toBe(false);
  expect((await runFastVerifyChecks({ ...input, isProjectTrusted: true, extraCommands: verify })).ran[0]!.exitCode).toBe(0);
  expect(existsSync(join(cwd, "ran"))).toBe(true);
});
