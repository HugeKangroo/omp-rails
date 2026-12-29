import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { DagScheduler, type ApprovedApplyTarget } from "../../src/runner/dag-scheduler.ts";
import { readUndoRecordRaw } from "../../src/runner/fs-diff.ts";
import { resolveCowProjectCacheBase } from "../../src/runner/iso-clone.ts";
import { tryAutoApplyCandidate } from "../../src/runner/run-delivery.ts";
import { clearRunCandidate, loadActiveRun, saveActiveRun } from "../../src/runner/run-store.ts";

const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0 };
const pending = "未能核实税率";
let root: string, cwd: string, oldCache: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rails-delivery-"));
  cwd = join(root, "project");
  mkdirSync(cwd);
  oldCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = join(root, "cache");
});
afterEach(() => {
  if (oldCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = oldCache;
  rmSync(root, { recursive: true, force: true });
});

function commitBaseline() {
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "initial");
}

async function stage(files: string[], options: {
  edit?: (workDir: string) => void; skipReview?: boolean; unverified?: boolean; receipts?: string[]; verify?: string[]; manual?: boolean;
} = {}) {
  const scheduler = new DagScheduler();
  scheduler.startRun({
    cwd, goal: "prepare documents", applyMode: options.manual ? "confirm" : "auto", verify: options.verify,
    steps: files.map((file, index) => ({
      id: `w${index}`, title: file, goal: "write", mode: "write", review: !options.skipReview,
    })),
    runtime: {
      settings: options.skipReview ? { ...DEFAULT_SETTINGS, rigor: "fast" } : DEFAULT_SETTINGS,
      isProjectTrusted: true, canAutoApply: () => true,
      async executeTurn({ workDir, step }) {
        if (options.edit) options.edit(workDir);
        else writeFileSync(join(workDir, step.title), "after");
        return { outcome: "done", assistantText: "ready", usage };
      },
      ...(options.receipts ? { verifyStep: async () => ({
        ok: true as const, ran: options.receipts!.map((command, i) => ({ id: String(i), command, exitCode: 0 })),
      }) } : {}),
      async reviewStep({ step }) {
        const unverified = options.unverified && step.id === "_integrate" ? [pending] : [];
        return { result: { passed: true, verdict: "PASS", issues: [], unverified }, usage };
      },
    },
  });
  await scheduler.waitForIdle();
  return scheduler;
}

function approve(scheduler: DagScheduler): ApprovedApplyTarget {
  const { run, preview, unrestorableFiles } = scheduler.previewApply(true);
  return {
    runId: run.runId, revision: run.revision ?? 0, baseCommit: run.baseCommit,
    candidateCommit: run.candidateCommit, verifiedConfigHash: run.verifiedConfigHash,
    changedFiles: preview!.changedFiles, unrestorableFiles,
  };
}

describe("delivery evidence and undo", () => {
  test("failed CoW backup blocks both paths before the first patch and preserves the previous undo", async () => {
    const asset = join(cwd, "asset.bin"), before = Buffer.alloc(3 * 1024 * 1024, 0x61);
    writeFileSync(asset, before);
    mkdirSync(join(cwd, ".omp-rails"));
    const previous = JSON.stringify({ version: 2, runId: "previous", files: [] });
    writeFileSync(join(cwd, ".omp-rails", "last-apply-undo.json"), previous);
    const cache = resolveCowProjectCacheBase(cwd);
    mkdirSync(cache, { recursive: true });
    const collision = join(cache, "undo-blobs");
    writeFileSync(collision, "blocked");
    const scheduler = await stage(["a.txt", "asset.bin"], { verify: ["test -s asset.bin"] });
    expect(scheduler.getRun()?.status).toBe("ready_to_apply");
    expect(scheduler.getRun()?.autoApplyHoldReason).toContain("备份失败");
    const approved = approve(scheduler);
    expect(approved.unrestorableFiles).toEqual([]);
    expect(scheduler.applyChanges(true, approved).error).toContain("备份失败");
    expect(readUndoRecordRaw(cwd)).toBe(previous);
    expect(existsSync(join(cwd, "a.txt"))).toBe(false);
    expect(readFileSync(asset).equals(before)).toBe(true);
    rmSync(collision);
    expect(scheduler.applyChanges(true, approved).ok).toBe(true);
    const record = JSON.parse(readUndoRecordRaw(cwd)!);
    const blob = record.files.find((e: { relPath: string }) => e.relPath === "asset.bin").blobPath;
    writeFileSync(blob, "bad copy");
    expect(scheduler.undoLastApply(cwd).ok).toBe(false);
    expect(readFileSync(asset, "utf8")).toBe("after");
    expect(existsSync(join(cwd, "a.txt"))).toBe(true);
    writeFileSync(blob, before);
    expect(scheduler.undoLastApply(cwd).ok).toBe(true);
    expect(readFileSync(asset).equals(before)).toBe(true);
    expect(existsSync(join(cwd, "a.txt"))).toBe(false);
  });

  test("small file and link I/O errors cannot be classified as size exceptions", () => {
    writeFileSync(join(cwd, "a.txt"), "initial");
    symlinkSync("a.txt", join(cwd, "link"));
    const result = Bun.spawnSync([process.execPath, "-e", `
      import { mock } from "bun:test";
      import fs from "node:fs";
      const unavailable = () => { throw new Error("injected I/O error"); };
      mock.module("node:fs", () => ({ ...fs, readlinkSync: unavailable, readFileSync: unavailable }));
      const { capturePreApplyBackups } = await import("./src/runner/fs-diff.ts");
      for (const name of ["a.txt", "link"]) {
        try { capturePreApplyBackups(${JSON.stringify(cwd)}, [name]); }
        catch (err) { console.log(name, err.message); }
      }
    `]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("a.txt injected I/O error");
    expect(result.stdout.toString()).toContain("link 无法读取原件");
  });

  test("only exact manually previewed size exceptions allow an irreversible Git write", async () => {
    const prev = process.env.OMP_RAILS_DISABLE_OVNFS;
    process.env.OMP_RAILS_DISABLE_OVNFS = "1";
    try {
      const asset = join(cwd, "asset.bin");
      writeFileSync(asset, "");
      truncateSync(asset, 33 * 1024 * 1024);
      commitBaseline();
      const scheduler = await stage(["asset.bin"]);
      expect(scheduler.getRun()?.autoApplyHoldReason).toContain("超出自动撤回备份范围");
      const approved = approve(scheduler);
      expect(approved.unrestorableFiles).toEqual(["asset.bin"]);
      for (const unrestorableFiles of [undefined, ["b.txt"], ["asset.bin", "b.txt"]]) {
        expect(scheduler.applyChanges(true, { ...approved, unrestorableFiles }).ok).toBe(false);
        expect(readUndoRecordRaw(cwd)).toBeNull();
      }
      expect(scheduler.applyChanges(true, approved)).toMatchObject({ ok: true, unrestorableFiles: ["asset.bin"] });
      expect(readFileSync(asset, "utf8")).toBe("after");
      expect(scheduler.undoLastApply(cwd).ok).toBe(false);
      expect(readFileSync(asset, "utf8")).toBe("after");
    } finally {
      if (prev === undefined) delete process.env.OMP_RAILS_DISABLE_OVNFS;
      else process.env.OMP_RAILS_DISABLE_OVNFS = prev;
    }
  });

  for (const driver of ["Git", "CoW"]) {
    test(`${driver} blocks directory deletion behind a replacement symlink before any write`, async () => {
      for (const name of ["a", "b"]) {
        mkdirSync(join(cwd, name));
        writeFileSync(join(cwd, name, "old.txt"), name);
      }
      if (driver === "Git") commitBaseline();
      const scheduler = await stage(["a"], {
        edit(workDir) {
          rmSync(join(workDir, "a"), { recursive: true });
          symlinkSync("b", join(workDir, "a"));
        },
      });
      const run = scheduler.getRun()!;
      expect(run.status).toBe("ready_to_apply");
      expect(run.autoApplyHoldReason).toContain("符号链接");
      if (driver === "Git") {
        const dirtyPath = join(run.candidateWorktree!, "a");
        rmSync(dirtyPath);
        mkdirSync(dirtyPath);
      }
      expect(() => scheduler.previewApply(true)).toThrow(/符号链接/);
      const res = scheduler.applyChanges(true, {
        runId: run.runId, revision: run.revision ?? 0, baseCommit: run.baseCommit,
        candidateCommit: run.candidateCommit, verifiedConfigHash: run.verifiedConfigHash,
        changedFiles: ["a", "a/old.txt"], unrestorableFiles: ["a/old.txt"],
      });
      expect(res.ok).toBe(false);
      expect(res.error).toContain("符号链接");
      expect(readUndoRecordRaw(cwd)).toBeNull();
      for (const name of ["a", "b"]) expect(readFileSync(join(cwd, name, "old.txt"), "utf8")).toBe(name);
    });
  }

  for (const manual of [false, true]) {
    test(`integrated evidence survives ${manual ? "manual" : "automatic"} delivery, reload and undo`, async () => {
      const command = "test -s a.txt && test -s b.txt";
      const scheduler = await stage(["a.txt", "b.txt"], { verify: [command], unverified: true, manual });
      if (manual) {
        expect(scheduler.getRun()?.status).toBe("ready_to_apply");
        expect(existsSync(join(cwd, "a.txt"))).toBe(false);
        expect(scheduler.applyChanges(true, approve(scheduler)).ok).toBe(true);
      }
      const delivered = loadActiveRun(cwd)!;
      expect(delivered.status).toBe("applied");
      expect(Boolean(delivered.autoApplied)).toBe(!manual);
      expect(delivered.candidateCommit).toBeUndefined();
      expect(delivered.integratedVerifyRuns).toMatchObject([{ command, exitCode: 0 }]);
      expect(delivered.integratedReview?.passed).toBe(true);
      expect(delivered.summary).not.toContain("待确认");
      expect(delivered.summary).toContain(pending);
      expect(new DagScheduler().undoLastApply(cwd).ok).toBe(true);
      const restored = loadActiveRun(cwd)!;
      expect(restored.status).toBe("completed");
      expect(restored.undone).toBe(true);
      expect(restored.autoApplied).toBeUndefined();
      expect(restored.appliedFiles).toBeUndefined();
      expect(restored.summary).toContain("已撤回");
      expect(restored.integratedReview).toEqual(delivered.integratedReview);
      expect(restored.integratedVerifyRuns).toEqual(delivered.integratedVerifyRuns);
      clearRunCandidate(restored);
      expect(restored.integratedVerifyRuns).toBeUndefined();
      expect(restored.integratedReview).toBeUndefined();
    });
  }

  test("skipping review under fast leaves the candidate for confirmation", async () => {
    const scheduler = await stage(["a.txt"], { skipReview: true });
    expect(scheduler.getRun()?.autoApplyHoldReason).toContain("独立复核");
    expect(scheduler.getRun()?.summary).toContain("已跳过");
    expect(scheduler.getRun()?.summary).not.toContain("已通过校验");
    expect(existsSync(join(cwd, "a.txt"))).toBe(false);
  });

  for (const receipts of [[], ["true"], ["true", "test -s a.txt", "true"]]) {
    test(`extra command receipts must match the declared order and count (${receipts.length} provided)`, async () => {
      const scheduler = await stage(["a.txt"], { verify: ["true", "true", "test -s a.txt"], receipts });
      expect(scheduler.getRun()?.autoApplyHoldReason).toContain("成功执行记录");
      expect(existsSync(join(cwd, "a.txt"))).toBe(false);
    });
  }

  test("project commands must have receipts even with an injected verifier", async () => {
    mkdirSync(join(cwd, ".omp"));
    const fastVerifyCommands = [{ command: "test -s a.txt", when: ["*.txt"] }];
    writeFileSync(join(cwd, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-rails": { fastVerifyCommands } } }));
    const scheduler = await stage(["a.txt"], { receipts: [] });
    expect(scheduler.getRun()?.autoApplyHoldReason).toContain("成功执行记录");
    expect(existsSync(join(cwd, "a.txt"))).toBe(false);
  });

  test("a sealed Git preview checks protected link targets even if the worker workspace has drifted", async () => {
    writeFileSync(join(cwd, "AGENTS.md"), "original");
    commitBaseline();
    const scheduler = await stage(["alias"], { manual: true, edit: (dir) => symlinkSync("AGENTS.md", join(dir, "alias")) });
    const dir = scheduler.getRun()!.candidateWorktree!;
    expect(scheduler.previewApply(true).governance.sensitiveFiles).toContain("alias");
    rmSync(join(dir, "alias"));
    writeFileSync(join(dir, "alias"), "ordinary");
    expect(scheduler.previewApply(true).governance.sensitiveFiles).toContain("alias");
    expect(existsSync(join(cwd, "alias"))).toBe(false);
    await scheduler.discardRun();
  });

  test("custom protected documents remain staged even with a passing review", async () => {
    mkdirSync(join(cwd, ".omp"));
    const docSyncRules = [{ when: ["README.md"], docs: ["custom.md"], requireApproval: true }];
    writeFileSync(join(cwd, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-rails": { docSyncRules } } }));
    const scheduler = await stage(["custom.md"]);
    expect(scheduler.getRun()?.autoApplyHoldReason).toContain("custom.md");
    expect(existsSync(join(cwd, "custom.md"))).toBe(false);
  });

  test("a loss of eligibility during automatic preflight aborts before backup and patch", async () => {
    const scheduler = await stage(["a.txt"], { manual: true });
    const run = scheduler.getRun()!;
    run.applyMode = "auto";
    saveActiveRun(run);
    let checks = 0;
    tryAutoApplyCandidate(run, true, () => saveActiveRun(run), () => ++checks === 1);
    expect(checks).toBe(2);
    expect(run.autoApplyHoldReason).toContain("当前会话");
    expect(readUndoRecordRaw(cwd)).toBeNull();
    expect(existsSync(join(cwd, "a.txt"))).toBe(false);
  });

  test("eligibility revoked after the backup aborts the first patch and rolls back the undo record", async () => {
    const scheduler = await stage(["a.txt"], { manual: true });
    const run = scheduler.getRun()!;
    run.applyMode = "auto";
    saveActiveRun(run);
    const previous = JSON.stringify({ version: 2, runId: "previous", files: [] });
    writeFileSync(join(cwd, ".omp-rails", "last-apply-undo.json"), previous);
    let eligible = true;
    tryAutoApplyCandidate(run, true, () => {
      saveActiveRun(run);
      if (run.status === "applying") eligible = false;
    }, () => eligible);
    expect(eligible).toBe(false);
    expect(loadActiveRun(cwd)?.status).toBe("ready_to_apply");
    expect(run.autoApplyHoldReason).toContain("当前会话");
    expect(readUndoRecordRaw(cwd)).toBe(previous);
    expect(existsSync(join(cwd, "a.txt"))).toBe(false);
  });

  for (const disableOvnfs of ["0", "1"] as const) {
    test(`consecutive auto-apply continues smoothly on untouched self-applied files across turns (disableOvnfs=${disableOvnfs})`, async () => {
      const prevEnv = process.env.OMP_RAILS_DISABLE_OVNFS;
      process.env.OMP_RAILS_DISABLE_OVNFS = disableOvnfs;
      try {
        writeFileSync(join(cwd, "a.txt"), "v0");
        writeFileSync(join(cwd, "b.txt"), "v0");
        commitBaseline();

        const t1 = await stage(["a.txt"], { edit: (dir) => writeFileSync(join(dir, "a.txt"), "v1") });
        expect(t1.getRun()?.status).toBe("applied");
        expect(t1.getRun()?.autoApplied).toBe(true);
        expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("v1");

        const t2 = await stage(["b.txt"], { edit: (dir) => writeFileSync(join(dir, "b.txt"), "v1") });
        expect(t2.getRun()?.status).toBe("applied");
        expect(t2.getRun()?.autoApplied).toBe(true);

        const t3 = await stage(["a.txt"], { edit: (dir) => writeFileSync(join(dir, "a.txt"), "v2") });
        expect(t3.getRun()?.status).toBe("applied");
        expect(t3.getRun()?.autoApplied).toBe(true);
        expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("v2");

        expect(new DagScheduler().undoLastApply(cwd).ok).toBe(true);
        expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("v1");
        expect(readUndoRecordRaw(cwd)).not.toBeNull();
        expect(new DagScheduler().undoLastApply(cwd).ok).toBe(true);
        expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe("v0");
        expect(new DagScheduler().undoLastApply(cwd).ok).toBe(true);
        expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("v0");
        expect(readUndoRecordRaw(cwd)).toBeNull();
      } finally {
        if (prevEnv === undefined) delete process.env.OMP_RAILS_DISABLE_OVNFS;
        else process.env.OMP_RAILS_DISABLE_OVNFS = prevEnv;
      }
    });
  }

  test("dirty ordinary files (tracked edits and untracked files) auto-apply and undo byte-for-byte", async () => {
    writeFileSync(join(cwd, "a.txt"), "v0");
    commitBaseline();

    const t1 = await stage(["a.txt"], { edit: (dir) => writeFileSync(join(dir, "a.txt"), "v1") });
    expect(t1.getRun()?.status).toBe("applied");
    expect(t1.getRun()?.autoApplied).toBe(true);

    writeFileSync(join(cwd, "a.txt"), "v1!");
    writeFileSync(join(cwd, "draft.txt"), "draft-0");
    const t2 = await stage(["a.txt", "draft.txt"], {
      edit(dir) {
        writeFileSync(join(dir, "a.txt"), "v2");
        writeFileSync(join(dir, "draft.txt"), "draft-1");
      },
    });
    expect(t2.getRun()?.status).toBe("applied");
    expect(t2.getRun()?.autoApplied).toBe(true);
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("v2");
    expect(readFileSync(join(cwd, "draft.txt"), "utf8")).toBe("draft-1");

    expect(new DagScheduler().undoLastApply(cwd).ok).toBe(true);
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("v1!");
    expect(readFileSync(join(cwd, "draft.txt"), "utf8")).toBe("draft-0");

    writeFileSync(join(cwd, "a.txt"), "v1");
    expect(new DagScheduler().undoLastApply(cwd).ok).toBe(true);
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("v0");
  });

  test("mid-run concurrent edit to a dirty ordinary file still blocks auto-apply", async () => {
    writeFileSync(join(cwd, "a.txt"), "v0");
    commitBaseline();
    writeFileSync(join(cwd, "a.txt"), "dirty-start");

    const t = await stage(["a.txt"], {
      edit(dir) {
        writeFileSync(join(dir, "a.txt"), "candidate");
        writeFileSync(join(cwd, "a.txt"), "concurrent-human-edit");
      },
    });
    expect(t.getRun()?.status).toBe("ready_to_apply");
    expect(t.getRun()?.autoApplyHoldReason).toContain("a.txt");
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("concurrent-human-edit");
    await t.discardRun();
  });

  test("dirty workspace with an unplanned protected file still holds for confirmation", async () => {
    writeFileSync(join(cwd, "a.txt"), "v0");
    writeFileSync(join(cwd, "AGENTS.md"), "# Rules\n");
    commitBaseline();
    writeFileSync(join(cwd, "a.txt"), "dirty-start");

    const t = await stage(["a.txt", "AGENTS.md"], {
      edit(dir) {
        writeFileSync(join(dir, "a.txt"), "candidate");
        writeFileSync(join(dir, "AGENTS.md"), "# Rules\n- sneaky\n");
      },
    });
    expect(t.getRun()?.status).toBe("ready_to_apply");
    expect(t.getRun()?.autoApplyHoldReason).toContain("AGENTS.md");
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("dirty-start");
    expect(readFileSync(join(cwd, "AGENTS.md"), "utf8")).toBe("# Rules\n");
    await t.discardRun();
  });
});
