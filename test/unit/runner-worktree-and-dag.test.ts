import { approvePreview } from "../../src/runner/run-delivery.ts";
import { describe, expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { formatUpstreamDeliverable } from "../../src/core/deliverable.ts";
import { resolveHostLocalRoot, resolveLocalUriPath } from "../../src/core/paths.ts";
import { DEFAULT_SETTINGS, isHostReadOnlyTool } from "../../src/core/settings.ts";
import { registerHarnessTools } from "../../src/host/tools.ts";
import { assembleBlindReviewVerdict, buildBlindReviewGoal, runBlindReview, selectBlindReviewModelSpec, shouldTriggerBlindReview } from "../../src/runner/blind-review.ts";
import { DagScheduler, loadActiveRun, runStateFilePath, type ApprovedApplyTarget } from "../../src/runner/dag-scheduler.ts";
import { StaleRunStateError, withRunLock } from "../../src/runner/run-lock.ts";
import { formatFastVerifyFailure, runFastVerifyChecks } from "../../src/runner/fast-verify.ts";
import { formatDeliveryReport, formatStepLaneDelivery, needsCandidateVerificationOrRebuild } from "../../src/runner/run-store.ts";
import { resolveDisplayArtifactPaths } from "../../src/runner/workspace-driver.ts";
import { capturePreApplyBackups, captureWorkspaceFingerprint, listUnrestorableUndoFiles, restoreLastApplyUndo, saveApplyUndoRecord } from "../../src/runner/fs-diff.ts";
import { findUnresolvedConflictFiles } from "../../src/runner/worktree.ts";
import { appendStepSystemPrompt, applyChildToolScope, buildIsolatedChildSettings, buildStepUserPrompt, classifyTurnOutcome, executeStepTurn, pickModelSpec, resolveNativeAgentSpec } from "../../src/runner/step-executor.ts";

function approveCurrent(scheduler: DagScheduler, isTrusted?: boolean): ApprovedApplyTarget {
  const cur = scheduler.getRun()!;
  try { return approvePreview(scheduler.previewApply(isTrusted)); } catch { /* malformed snapshots exercise runner rejection */ }
  return {
    runId: cur.runId, revision: cur.revision ?? 0, baseCommit: cur.baseCommit,
    candidateCommit: cur.candidateCommit, verifiedConfigHash: cur.verifiedConfigHash, changedFiles: [],
  };
}

function initTempGitRepo(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@local",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@local",
  };
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, env });
  writeFileSync(path.join(dir, "README.md"), "# Demo\n");
  writeFileSync(path.join(dir, "shared.txt"), "line1\n");
  execFileSync("git", ["add", "-A"], { cwd: dir, env });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, env });
  return dir;
}

describe("runner/dag-scheduler & real git worktrees", () => {
  test("pins dirty Git inputs including untracked dependencies and force-added files throughout execution and review", async () => {
    const repo = initTempGitRepo("rails-inputs-");
    const scheduler = new DagScheduler();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    try {
      const head = git("rev-parse", "HEAD");
      const source = path.join(repo, "shared.txt");
      const helper = path.join(repo, "src/nested/helper.ts");
      mkdirSync(path.join(repo, "src", "nested"), { recursive: true });
      mkdirSync(path.join(repo, "build"));
      writeFileSync(path.join(repo, ".gitignore"), "*.env\nbuild/\n");
      writeFileSync(path.join(repo, ".ompignore"), "private.txt\n");
      writeFileSync(path.join(repo, "build/forced.ts"), "export const n = 42;");
      writeFileSync(path.join(repo, "build/other.ts"), "throw Error();");
      writeFileSync(path.join(repo, "private.txt"), "private");
      git("add", "-f", "build/forced.ts");
      writeFileSync(helper, 'export { n } from "../../build/forced";');
      writeFileSync(path.join(repo, "src/nested/new.txt"), "staged addition");
      writeFileSync(source, "staged version");
      git("add", "shared.txt", "src/nested/new.txt");
      writeFileSync(source, "actual working version");
      writeFileSync(path.join(repo, "src/nested/local.env"), "private");
      rmSync(path.join(repo, "README.md"));
      const index = git("diff", "--cached");
      const inspect = (dir: string) => {
        expect(readFileSync(path.join(dir, "shared.txt"), "utf8")).toBe("actual working version");
        expect(readFileSync(path.join(dir, "src/nested/new.txt"), "utf8")).toBe("staged addition");
        expect(readFileSync(path.join(dir, "src/nested/helper.ts"), "utf8")).toContain("forced");
        expect(readFileSync(path.join(dir, "build/forced.ts"), "utf8")).toContain("42");
        expect(existsSync(path.join(dir, "build/other.ts"))).toBeTrue();
        expect(existsSync(path.join(dir, "private.txt"))).toBeFalse();
        expect(existsSync(path.join(dir, ".git"))).toBeTrue();
        expect(existsSync(path.join(dir, ".omp-rails"))).toBeFalse();
        expect(existsSync(path.join(dir, "src/nested/local.env"))).toBeTrue();
        expect(existsSync(path.join(dir, "README.md"))).toBeFalse();
      };
      scheduler.startRun({
        cwd: repo, goal: "Add tests for the local implementation",
        steps: [{ id: "tests", title: "Tests", goal: "Write test.txt only", mode: "write", review: true,
          verify: [`bun -e 'import { n } from "./src/nested/helper"; if (n !== 42) process.exit(1)'`] }],
        runtime: {
          settings: DEFAULT_SETTINGS, isProjectTrusted: true,
          executeTurn: async ({ workDir }) => {
            inspect(workDir);
            writeFileSync(path.join(workDir, "test.txt"), "tested");
            return { outcome: "done", assistantText: "Added tests", usage };
          },
          reviewStep: async ({ workDir, diffPatch }) => {
            inspect(workDir);
            expect(diffPatch).not.toContain("actual working version");
            return { result: { passed: true, verdict: "VERDICT: PASS", issues: [] }, usage };
          },
        },
      });
      await scheduler.waitForIdle();
      expect(loadActiveRun(repo)?.status).toBe("ready_to_apply");
      expect(scheduler.previewApply().preview?.changedFiles).toEqual(["test.txt"]);
      expect(existsSync(path.join(repo, "test.txt"))).toBeFalse();
      writeFileSync(helper, "new helper");
      expect(scheduler.applyChanges(undefined, approveCurrent(scheduler)).error).toContain("src/nested/helper.ts");
      writeFileSync(helper, 'export { n } from "../../build/forced";');
      writeFileSync(source, "further local edit");
      expect(scheduler.applyChanges(undefined, approveCurrent(scheduler)).ok).toBeFalse();
      expect(existsSync(path.join(repo, "test.txt"))).toBeFalse();
      writeFileSync(source, "actual working version");
      git("switch", "-qc", "other");
      expect(scheduler.applyChanges(undefined, approveCurrent(scheduler)).ok).toBeFalse();
      git("switch", "-q", "main");
      expect(scheduler.applyChanges(undefined, approveCurrent(scheduler)).ok).toBeTrue();
      expect(readFileSync(path.join(repo, "test.txt"), "utf8")).toBe("tested");
      expect(scheduler.undoLastApply(repo).ok).toBeTrue();
      expect(existsSync(path.join(repo, "test.txt"))).toBeFalse();
      expect(git("rev-parse", "HEAD")).toBe(head);
      expect(git("diff", "--cached")).toBe(index);
      expect(readFileSync(source, "utf8")).toBe("actual working version");
      expect(existsSync(path.join(repo, "README.md"))).toBeFalse();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("dirty Git ordinary files auto-apply in auto mode and explicit confirm previews/undoes without touching index", async () => {
    const repo = initTempGitRepo("rails-input-overlap-");
    const scheduler = new DagScheduler();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    const source = path.join(repo, "shared.txt");
    const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    const runDirty = async (applyMode: "auto" | "confirm") => {
      scheduler.startRun({
        cwd: repo, goal: "Build on existing edits", applyMode,
        steps: [{ id: "w", title: "Write", goal: "Write outputs", mode: "write", review: true }],
        runtime: {
          settings: DEFAULT_SETTINGS, isProjectTrusted: true, canAutoApply: () => true,
          executeTurn: async ({ workDir }) => {
            for (const name of ["README.md", "local.txt", "shared.txt"]) writeFileSync(path.join(workDir, name), "replacement");
            return { outcome: "done", assistantText: "changed", usage };
          },
          reviewStep: async () => ({ result: { passed: true, verdict: "PASS", issues: [] }, usage }),
        },
      });
      await scheduler.waitForIdle();
    };
    try {
      writeFileSync(source, "staged");
      git("add", "shared.txt");
      writeFileSync(source, "user version");
      writeFileSync(path.join(repo, "local.txt"), "untracked");
      git("rm", "README.md");
      const index = git("diff", "--cached");
      const names = ["README.md", "local.txt", "shared.txt"];
      const tools = new Map<string, any>();
      registerHarnessTools({
        pi: { registerTool: (tool: any) => tools.set(tool.name, tool) }, getScheduler: () => scheduler,
        resolveRepoRoot: () => repo, resolveTrust: () => true, loadSettings: () => DEFAULT_SETTINGS,
      });
      const invoke = async (action: string, confirm = () => true) => {
        const ctx = { cwd: repo, hasUI: true, ui: { confirm } };
        const result = await tools.get("dag_apply").execute("id", { action }, undefined, undefined, ctx);
        return result.content[0].text;
      };
      await runDirty("auto");
      expect(scheduler.getRun()?.status).toBe("applied");
      expect(scheduler.getRun()?.autoApplied).toBe(true);
      for (const name of names) expect(readFileSync(path.join(repo, name), "utf8")).toBe("replacement");
      expect(git("diff", "--cached")).toBe(index);
      expect(await invoke("undo")).toContain("已撤回");
      expect(readFileSync(source, "utf8")).toBe("user version");
      expect(readFileSync(path.join(repo, "local.txt"), "utf8")).toBe("untracked");
      expect(existsSync(path.join(repo, "README.md"))).toBeFalse();
      expect(git("diff", "--cached")).toBe(index);

      await runDirty("confirm");
      expect(scheduler.getRun()?.status).toBe("ready_to_apply");
      expect(scheduler.getRun()?.applyMode).toBe("confirm");
      expect(scheduler.previewApply(true).preview?.inputEdits).toEqual(names);
      const preview = await invoke("preview");
      expect(preview).toContain("-user version");
      expect(preview).toContain("+replacement");
      expect(await invoke("apply", () => false)).toContain("用户未确认");
      expect(readFileSync(source, "utf8")).toBe("user version");
      expect(await invoke("apply", () => {
        writeFileSync(source, "next version");
        return true;
      })).toContain("确认期间");
      expect(readFileSync(source, "utf8")).toBe("next version");
      expect(readFileSync(path.join(repo, "local.txt"), "utf8")).toBe("untracked");
      expect(existsSync(path.join(repo, "README.md"))).toBeFalse();
      writeFileSync(source, "user version");
      expect(await invoke("apply")).toContain("已成功写回");
      for (const name of names) expect(readFileSync(path.join(repo, name), "utf8")).toBe("replacement");
      expect(git("diff", "--cached")).toBe(index);
      expect(await invoke("undo")).toContain("已撤回");
      expect(readFileSync(source, "utf8")).toBe("user version");
      expect(readFileSync(path.join(repo, "local.txt"), "utf8")).toBe("untracked");
      expect(existsSync(path.join(repo, "README.md"))).toBeFalse();
      expect(git("diff", "--cached")).toBe(index);
    } finally {
      const cache = scheduler.getRun()?.workspaceCacheDir;
      if (cache) rmSync(cache, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("dirty Git preserves force-tracked files through a merge and allows independent reviewed changes to auto-apply", async () => {
    const repo = initTempGitRepo("rails-input-distinct-");
    const scheduler = new DagScheduler();
    const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    const read = (dir: string, file: string) => readFileSync(path.join(dir, file), "utf8");
    try {
      mkdirSync(path.join(repo, "dist"));
      writeFileSync(path.join(repo, ".gitignore"), "dist/\n");
      writeFileSync(path.join(repo, "dist/input.txt"), "tracked");
      execFileSync("git", ["add", "-f", "dist/input.txt"], { cwd: repo });
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@local", "-c", "commit.gpgsign=false", "commit", "-qm", "tracked"], { cwd: repo });
      writeFileSync(path.join(repo, "shared.txt"), "user edit");
      scheduler.startRun({
        cwd: repo, goal: "Review both files", applyMode: "auto",
        steps: ["dist/input.txt", "other.txt"].map((title, i) => ({ id: "task" + i, title, mode: "write", goal: "update file", review: true })),
        runtime: {
          settings: DEFAULT_SETTINGS, isProjectTrusted: true, canAutoApply: () => true,
          async executeTurn({ workDir, step }) {
            expect(read(workDir, "shared.txt")).toBe("user edit");
            expect(read(workDir, "dist/input.txt")).toBe("tracked");
            writeFileSync(path.join(workDir, step.title), "candidate");
            return { outcome: "done", assistantText: "changed", usage };
          },
          async reviewStep({ workDir, step }) {
            if (step.id === "_integrate") {
              expect(read(workDir, "dist/input.txt")).toBe("candidate");
              expect(read(workDir, "other.txt")).toBe("candidate");
            }
            return { result: { passed: true, verdict: "PASS", issues: [] }, usage };
          },
        },
      });
      await scheduler.waitForIdle();
      expect(scheduler.getRun()?.status).toBe("applied");
      expect(scheduler.getRun()?.autoApplied).toBeTrue();
      expect(read(repo, "dist/input.txt")).toBe("candidate");
      expect(read(repo, "other.txt")).toBe("candidate");
      expect(scheduler.undoLastApply(repo).ok).toBeTrue();
      expect(read(repo, "shared.txt")).toBe("user edit");
      expect(read(repo, "dist/input.txt")).toBe("tracked");
      expect(existsSync(path.join(repo, "other.txt"))).toBeFalse();
    } finally {
      const cache = scheduler.getRun()?.workspaceCacheDir;
      if (cache) rmSync(cache, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("runs parallel DAG write branches in isolated worktrees, merges cleanly, highlights AGENTS.md, and applies", async () => {
    const repo = initTempGitRepo("rails-v2-par-");
    try {
      const scheduler = new DagScheduler();
      const reviewedSteps: string[] = [];
      scheduler.startRun({
        cwd: repo,
        goal: "Parallel module edits",
        steps: [
          { id: "mod-a", title: "Module A", goal: "Create a.ts", mode: "write", review: false },
          { id: "mod-b", title: "Module B", goal: "Create b.ts and AGENTS.md", mode: "write", review: false },
        ],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            expect(path.resolve(workDir)).not.toBe(path.resolve(repo));
            if (step.id === "mod-a") writeFileSync(path.join(workDir, "a.ts"), "export const a = 1;\n");
            else {
              writeFileSync(path.join(workDir, "b.ts"), "export const b = 2;\n");
              writeFileSync(path.join(workDir, "AGENTS.md"), "# Rules\n");
            }
            return { outcome: "done", assistantText: `Done ${step.id}`, usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01 } };
          },
          reviewStep: async ({ step }) => {
            reviewedSteps.push(step.id);
            return { result: { passed: true, verdict: "VERDICT: PASS", issues: [] }, usage: { inputTokens: 4, outputTokens: 2, costUsd: 0 } };
          },
        },
      });
      await scheduler.waitForIdle();
      expect(reviewedSteps).toEqual(["mod-b"]);

      const run = scheduler.getRun()!;
      expect(run.status).toBe("ready_to_apply");
      expect(existsSync(path.join(repo, "a.ts"))).toBe(false); // Main workspace untouched before apply!
      expect(loadActiveRun(repo)?.runId).toBe(run.runId);

      const preview = scheduler.previewApply();
      expect(preview.preview?.changedFiles).toEqual(["AGENTS.md", "a.ts", "b.ts"]);
      expect(preview.governance.sensitiveFiles).toEqual(["AGENTS.md"]);

      const applied = scheduler.applyChanges(undefined, approveCurrent(scheduler));
      expect(applied.ok).toBe(true);
      expect(readFileSync(path.join(repo, "a.ts"), "utf8")).toContain("a = 1");
      expect(readFileSync(path.join(repo, "b.ts"), "utf8")).toContain("b = 2");
      expect(existsSync(path.join(repo, ".omp-rails", "worktrees", run.runId))).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("detects real git merge conflict between parallel branches instead of silently overwriting", async () => {
    const repo = initTempGitRepo("rails-v2-conflict-");
    try {
      const scheduler = new DagScheduler();
      scheduler.startRun({
        cwd: repo,
        goal: "Conflicting edits",
        steps: [
          { id: "left", title: "Left", goal: "Edit shared.txt", mode: "write", review: false },
          { id: "right", title: "Right", goal: "Edit shared.txt", mode: "write", review: false },
        ],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            writeFileSync(path.join(workDir, "shared.txt"), `${step.id} change\n`);
            return { outcome: "done", assistantText: step.id, usage: { inputTokens: 5, outputTokens: 5, costUsd: 0.005 } };
          },
        },
      });
      await scheduler.waitForIdle();
      const run = scheduler.getRun()!;
      expect(run.status).toBe("failed");
      expect(run.error).toContain("shared.txt");
      expect(readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("line1\n");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("runs fastVerify repair loop + blind review and supports need_decision -> answer in preserved worktree", async () => {
    const repo = initTempGitRepo("rails-v2-repair-");
    try {
      const scheduler = new DagScheduler();
      let calls = 0;
      let reviewCalls = 0;
      const runtime = {
        isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const },
        executeTurn: async ({ step, workDir, repairFeedback }: any) => {
          calls += 1;
          if (calls === 1) {
            writeFileSync(path.join(workDir, "draft.txt"), "step1\n");
            return {
              outcome: "needs_decision" as const,
              assistantText: "Need choice",
              decision: { question: "Use JSON or YAML?", options: ["JSON", "YAML"], askedAt: Date.now() },
              usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01 },
            };
          }
          expect(readFileSync(path.join(workDir, "draft.txt"), "utf8")).toBe("step1\n"); // Worktree preserved!
          expect(step.answer).toBe("Use JSON");
          if (!repairFeedback) {
            writeFileSync(path.join(workDir, "check.txt"), "bad\n");
          } else {
            writeFileSync(path.join(workDir, "check.txt"), "ok\n");
          }
          return { outcome: "done" as const, assistantText: "Updated", usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01 } };
        },
        reviewStep: async () => {
          reviewCalls += 1;
          return { result: assembleBlindReviewVerdict({ verdict: "pass", summary: "Looks solid." })!, usage: { inputTokens: 5, outputTokens: 5, costUsd: 0.005 } };
        },
      };

      scheduler.startRun({
        cwd: repo,
        goal: "Write validated file",
        steps: [
          {
            id: "impl",
            title: "Impl",
            goal: "Create check.txt",
            mode: "write",
            verify: ["grep -q '^ok$' check.txt"],
            review: true,
          },
        ],
        runtime,
      });
      await scheduler.waitForIdle();
      expect(scheduler.getRun()!.status).toBe("waiting_decision");
      expect(scheduler.getRun()!.steps[0]!.decision?.question).toBe("Use JSON or YAML?");

      await scheduler.answerDecision("impl", "Use JSON", runtime);
      await scheduler.waitForIdle();
      expect(scheduler.getRun()!.status).toBe("ready_to_apply");
      expect(calls).toBe(3); // 1 decision + 1 fail verify + 1 repair pass
      expect(reviewCalls).toBe(1);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("supports parallel join='all' merge and append-only extend after settle", async () => {
    const repo = initTempGitRepo("rails-v2-swarm-");
    try {
      const scheduler = new DagScheduler();
      const runtime = {
        isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, workDir }: any) => {
          if (step.id === "fast" || step.id === "slow") {
            writeFileSync(path.join(workDir, `${step.id}.txt`), `${step.id}\n`);
          }
          return { outcome: "done" as const, assistantText: `Finished ${step.id}`, usage: { inputTokens: 5, outputTokens: 5, costUsd: 0.01 } };
        },
      };

      scheduler.startRun({
        cwd: repo,
        goal: "Parallel join",
        steps: [
          { id: "fast", title: "Fast", goal: "Fast path", mode: "write", review: false },
          { id: "slow", title: "Slow", goal: "Slow path", mode: "write", review: false },
          { id: "pick", title: "Pick", goal: "Summarize both", mode: "read", dependsOn: ["fast", "slow"], join: "all" },
        ],
        runtime,
      });
      await scheduler.waitForIdle();
      expect(scheduler.getRun()!.status).toBe("ready_to_apply");

      // Append-only extend after settle:
      scheduler.extendRun([{ id: "followup", title: "Follow-up", goal: "Read result", mode: "read", dependsOn: ["pick"] }], runtime);
      await scheduler.waitForIdle();
      expect(scheduler.getRun()!.steps.length).toBe(4);
      expect(scheduler.getRun()!.steps[3]!.status).toBe("passed");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("supports soft pause -> cold reload resume, and apply -> one-click undo", async () => {
    const repo = initTempGitRepo("rails-v2-pause-undo-");
    try {
      const s1 = new DagScheduler();
      let step1Started!: () => void;
      const startedP = new Promise<void>((r) => { step1Started = r; });

      const runtime = {
        isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, workDir, signal }: any) => {
          if (step.attempt === 1 && step.id === "w1") {
            writeFileSync(path.join(workDir, "shared.txt"), "partial-work\n");
            step1Started();
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 2_000);
              signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
            });
            return { outcome: "aborted" as const, assistantText: "", usage: { inputTokens: 2, outputTokens: 1, costUsd: 0 } };
          }
          expect(readFileSync(path.join(workDir, "shared.txt"), "utf8")).toBe("partial-work\n");
          writeFileSync(path.join(workDir, "shared.txt"), "final-updated\n");
          writeFileSync(path.join(workDir, "brand_new.txt"), "hello\n");
          return { outcome: "done" as const, assistantText: "Finished after resume", usage: { inputTokens: 5, outputTokens: 5, costUsd: 0.01 } };
        },
      };

      s1.startRun({
        cwd: repo,
        goal: "Pause and undo demo",
        steps: [{ id: "w1", title: "Write", goal: "Edit shared & add new", mode: "write", review: false }],
        runtime,
      });
      await startedP;
      s1.pauseRun();
      await s1.waitForIdle();
      expect(s1.getRun()!.status).toBe("paused");

      // Simulate terminal restart with a brand-new DagScheduler instance hydrating from disk!
      const s2 = new DagScheduler();
      expect(s2.hydrate(repo)?.status).toBe("paused");
      await s2.resumeRun(runtime);
      await s2.waitForIdle();
      expect(s2.getRun()!.status).toBe("ready_to_apply");

      const applied = s2.applyChanges(undefined, approveCurrent(s2));
      expect(applied.ok).toBe(true);
      expect(readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("final-updated\n");
      expect(existsSync(path.join(repo, "brand_new.txt"))).toBe(true);

      // One-click undo restores modified file and removes newly added file!
      const undone = s2.undoLastApply(repo);
      expect(undone.ok).toBe(true);
      expect(readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("line1\n");
      expect(existsSync(path.join(repo, "brand_new.txt"))).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("blocks non-Git and zero-commit Git write plans while allowing read-only plans, and enforces fingerprint-safe undo (D01/D02/D05)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-nongit-"));
    const emptyGit = mkdtempSync(path.join(tmpdir(), "rails-v2-empty-git-"));
    const repo = initTempGitRepo("rails-v2-safe-undo-");
    try {
      writeFileSync(path.join(dir, "notes.md"), "initial\n");
      execFileSync("git", ["init", "-b", "main"], { cwd: emptyGit });

      const roRuntime = {
        isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async () => ({ outcome: "done" as const, assistantText: "Read-only ok", usage: { inputTokens: 3, outputTokens: 3, costUsd: 0 } }),
      };

      const sWriteNg = new DagScheduler();
      sWriteNg.startRun({
        cwd: dir, goal: "Write in non-git via NativeCoW",
        steps: [{ id: "edit", title: "Edit", goal: "Edit notes", mode: "write", review: false }],
        runtime: {
          ...roRuntime,
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "notes.md"), "updated-in-cow\n");
            return { outcome: "done" as const, assistantText: "Updated notes", usage: { inputTokens: 3, outputTokens: 3, costUsd: 0 } };
          },
        },
      });
      await sWriteNg.waitForIdle();
      expect(sWriteNg.getRun()!.workspaceDriver).toBe("ovnfs");
      expect(sWriteNg.getRun()!.status).toBe("ready_to_apply");
      expect(existsSync(path.join(dir, ".git"))).toBe(false);
      expect(readFileSync(path.join(dir, "notes.md"), "utf8")).toBe("initial\n");
      expect(sWriteNg.applyChanges(undefined, approveCurrent(sWriteNg)).ok).toBe(true);
      expect(readFileSync(path.join(dir, "notes.md"), "utf8")).toBe("updated-in-cow\n");
      expect(sWriteNg.undoLastApply(dir).ok).toBe(true);
      expect(readFileSync(path.join(dir, "notes.md"), "utf8")).toBe("initial\n");

      const sEmptyGit = new DagScheduler();
      sEmptyGit.startRun({
        cwd: emptyGit, goal: "Write in zero-commit git via NativeCoW",
        steps: [{ id: "edit", title: "Edit", goal: "Edit", mode: "write", review: false }],
        runtime: {
          ...roRuntime,
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "hello.txt"), "hi\n");
            return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 2, outputTokens: 2, costUsd: 0 } };
          },
        },
      });
      await sEmptyGit.waitForIdle();
      expect(sEmptyGit.getRun()!.workspaceDriver).toBe("ovnfs");
      expect(sEmptyGit.getRun()!.status).toBe("ready_to_apply");
      await sEmptyGit.discardRun();

      const sReadNg = new DagScheduler();
      sReadNg.startRun({
        cwd: dir, goal: "Read-only survey in non-git then extend write",
        steps: [{ id: "inv", title: "Survey", goal: "Inspect notes.md", mode: "read" }],
        runtime: roRuntime,
      });
      await sReadNg.waitForIdle();
      expect(sReadNg.getRun()!.isGitRepo).toBe(false);
      expect(sReadNg.getRun()!.status).toBe("completed");
      sReadNg.extendRun([{ id: "w", title: "Write", goal: "Edit", mode: "write", dependsOn: ["inv"], review: false }], {
        ...roRuntime,
        executeTurn: async ({ workDir }) => {
          writeFileSync(path.join(workDir, "notes.md"), "extended-cow\n");
          return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 2, outputTokens: 2, costUsd: 0 } };
        },
      });
      await sReadNg.waitForIdle();
      expect(sReadNg.getRun()!.workspaceDriver).toBe("ovnfs");
      expect(sReadNg.getRun()!.status).toBe("ready_to_apply");
      await sReadNg.discardRun();

      // D02: Fingerprint-safe undo blocks overwriting human post-apply edits (both modified & newly added files):
      const sUndo = new DagScheduler();
      sUndo.startRun({
        cwd: repo, goal: "Modify shared.txt and add created.txt",
        steps: [{ id: "w", title: "Write", goal: "Update files", mode: "write", review: false }],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "shared.txt"), "applied-v1\n");
            writeFileSync(path.join(workDir, "created.txt"), "new-v1\n");
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 2, outputTokens: 2, costUsd: 0 } };
          },
        },
      });
      await sUndo.waitForIdle();
      expect(sUndo.applyChanges(undefined, approveCurrent(sUndo)).ok).toBe(true);
      expect(readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("applied-v1\n");
      expect(readFileSync(path.join(repo, "created.txt"), "utf8")).toBe("new-v1\n");

      writeFileSync(path.join(repo, "shared.txt"), "human edit\n");
      writeFileSync(path.join(repo, "created.txt"), "more human edits\n");
      const driftRes = sUndo.undoLastApply(repo);
      expect(driftRes.ok).toBe(false);
      expect(driftRes.driftedFiles).toEqual(["created.txt", "shared.txt"]);
      expect(readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("human edit\n");
      expect(readFileSync(path.join(repo, "created.txt"), "utf8")).toBe("more human edits\n");
      expect(existsSync(path.join(repo, ".omp-rails", "last-apply-undo.json"))).toBe(true);

      // Once human restores files back to post-apply state, undo succeeds cleanly:
      writeFileSync(path.join(repo, "shared.txt"), "applied-v1\n");
      writeFileSync(path.join(repo, "created.txt"), "new-v1\n");
      const cleanUndo = sUndo.undoLastApply(repo);
      expect(cleanUndo.ok).toBe(true);
      expect(cleanUndo.driftedFiles).toEqual([]);
      expect(readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("line1\n");
      expect(existsSync(path.join(repo, "created.txt"))).toBe(false);

      // Legacy undo record missing post-apply fingerprint fails closed:
      const { restoreLastApplyUndo } = await import("../../src/runner/fs-diff.ts");
      writeFileSync(path.join(repo, ".omp-rails", "last-apply-undo.json"), JSON.stringify({
        runId: "legacy", appliedAt: 1, files: [{ relPath: "shared.txt", existed: true, contentBase64: Buffer.from("x").toString("base64") }],
      }));
      const legacyRes = restoreLastApplyUndo(repo);
      expect(legacyRes.ok).toBe(false);
      expect(legacyRes.error).toContain("缺少写后指纹");
      expect(readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("line1\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(emptyGit, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("handles step cancellation retaining passed work, unhandled turn throw, cold orphaned running normalize & conflict-resolve extend", async () => {
    const repo = initTempGitRepo("rails-v2-edge-dag-");
    try {
      const s1 = new DagScheduler();
      let pauseS2 = true;
      const cancelRuntime = {
        isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, workDir }: any) => {
          if (step.id === "s2" && pauseS2) {
            pauseS2 = false;
            return { outcome: "error" as const, assistantText: "", error: "HTTP 503 service unavailable", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          }
          writeFileSync(path.join(workDir, `${step.id}.txt`), `${step.id}\n`);
          return { outcome: "done" as const, assistantText: step.id, usage: { inputTokens: 10, outputTokens: 10, costUsd: 0.06 } };
        },
      };
      s1.startRun({
        cwd: repo,
        goal: "Partial stop test",
        steps: [
          { id: "s1", title: "Step 1", goal: "Write s1", mode: "write", review: false },
          { id: "s2", title: "Step 2", goal: "Write s2", mode: "write", dependsOn: ["s1"], review: false },
        ],
        runtime: cancelRuntime,
      });
      await s1.waitForIdle();
      expect(s1.getRun()!.status).toBe("paused");
      await s1.cancelRun("s2");
      expect(s1.getRun()!.steps[1]!.status).toBe("cancelled");
      expect(s1.getRun()!.status).toBe("failed");
      expect(s1.getRun()!.steps[0]!.commitSha).toBeTruthy();
      expect(s1.getRun()!.error).toContain("未完成");
      expect(s1.previewApply(true).preview).toBeFalsy();
      await s1.resumeRun(cancelRuntime);
      await s1.waitForIdle();
      expect(s1.getRun()!.status).toBe("ready_to_apply");
      expect(s1.previewApply(true).preview?.changedFiles).toEqual(["s1.txt", "s2.txt"]);
      await s1.discardRun();

      // 2. Unhandled throw in executeTurn fails step cleanly (never hangs "running"):
      const s2 = new DagScheduler();
      s2.startRun({
        cwd: repo,
        goal: "Throw safety",
        steps: [{ id: "boom", title: "Boom", goal: "Fail", mode: "read" }],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async () => { throw new Error("network crash"); },
        },
      });
      await s2.waitForIdle();
      expect(s2.getRun()!.status).toBe("failed");
      expect(s2.getRun()!.steps[0]!.error).toContain("network crash");
      await s2.cancelRun();

      // 3. Cold hydrate normalizes crashed orphaned "running" steps to "paused":
      const runFile = runStateFilePath(repo);
      const saved = JSON.parse(readFileSync(runFile, "utf8"));
      saved.status = "running";
      saved.steps[0].status = "running";
      writeFileSync(runFile, JSON.stringify(saved, null, 2));
      const sHydrate = new DagScheduler();
      const hydrated = sHydrate.hydrate(repo)!;
      expect(hydrated.status).toBe("paused");
      expect(hydrated.steps[0]!.status).toBe("paused");
      await sHydrate.cancelRun();

      // 4. Conflict -> extendRun conflict-resolution step -> clean apply + Unicode filename undo:
      const s3 = new DagScheduler();
      const conflictRuntime = {
        isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, workDir }: any) => {
          if (step.id === "left" || step.id === "right") {
            writeFileSync(path.join(workDir, "shared.txt"), `${step.id}-val\n`);
          } else {
            expect(step.allowConflictWorktree).toBe(true);
            writeFileSync(path.join(workDir, "shared.txt"), "resolved-both\n");
            writeFileSync(path.join(workDir, "中文报告.txt"), "ok\n");
          }
          return { outcome: "done" as const, assistantText: step.id, usage: { inputTokens: 5, outputTokens: 5, costUsd: 0.005 } };
        },
      };
      s3.startRun({
        cwd: repo,
        goal: "Resolve conflict",
        steps: [
          { id: "left", title: "Left", goal: "Edit shared", mode: "write", review: false },
          { id: "right", title: "Right", goal: "Edit shared", mode: "write", review: false },
        ],
        runtime: conflictRuntime,
      });
      await s3.waitForIdle();
      expect(s3.getRun()!.status).toBe("failed");

      s3.extendRun([{ id: "merge-fix", title: "Resolve", goal: "Merge both", mode: "write", dependsOn: ["left", "right"], review: false }], conflictRuntime);
      await s3.waitForIdle();
      expect(s3.getRun()!.status).toBe("ready_to_apply");
      const applied = s3.applyChanges(undefined, approveCurrent(s3));
      expect(applied.ok).toBe(true);
      expect(readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("resolved-both\n");
      expect(readFileSync(path.join(repo, "中文报告.txt"), "utf8")).toBe("ok\n");

      const undone = s3.undoLastApply(repo);
      expect(undone.ok).toBe(true);
      expect(readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("line1\n");
      expect(existsSync(path.join(repo, "中文报告.txt"))).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("verifies role model quota failover + cooldown, verdict + child settings isolation & explicit step.verify on zero diff", async () => {
    const repo = initTempGitRepo("rails-v2-failover-");
    try {
      const { resetModelAvailabilityCache } = await import("../../src/runner/step-executor.ts");
      resetModelAvailabilityCache();
      const createdModels: string[] = [];
      const failoverPi = {
        getThinkingLevel: () => "medium",
        pi: {
          settings: { getModelRole: (r: string) => (r === "slow" ? "quota-prov/premium:high" : undefined) },
          createAgentSession: async (opts: any) => {
            const mId = opts.model ? `${opts.model.provider}/${opts.model.id}` : "none";
            createdModels.push(mId);
            const isDeadRole = mId === "quota-prov/premium";
            const messages: any[] = [];
            return {
              session: {
                messages,
                getActiveToolNames: () => ["read", "write"],
                getAllToolNames: () => ["read", "write"],
                setActiveToolsByName: async () => undefined,
                prompt: async () => {
                  if (isDeadRole) {
                    messages.push({
                      role: "assistant", stopReason: "error",
                      errorMessage: "The usage limit has been reached (code=usage_limit_reached)",
                      content: [], usage: { inputTokens: 10, outputTokens: 0, costUsd: 0.01 },
                    });
                    return;
                  }
                  if (opts.noContextFiles) messages.push({ role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "Fallback review verified." } } });
                  const text = opts.noContextFiles ? "Yielded." : "Step output OK";
                  messages.push({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }], usage: { inputTokens: 20, outputTokens: 10, costUsd: 0.02 } });
                },
                dispose: async () => undefined,
              },
            };
          },
        },
      };
      const hostCtx = {
        model: { provider: "active-prov", id: "flash-main", input: ["text"] },
        models: {
          list: () => [
            { provider: "quota-prov", id: "premium", input: ["text", "image"] },
            { provider: "active-prov", id: "flash-main", input: ["text"] },
          ],
          resolve: (s: string) => (s.includes("premium") ? { provider: "quota-prov", id: "premium", input: ["text", "image"] } : null),
        },
      };
      const sFailover = new DagScheduler();
      sFailover.startRun({
        cwd: repo, goal: "Role quota failover",
        steps: [
          { id: "r1", title: "R1", goal: "Inspect 1", mode: "read", review: true },
          { id: "r2", title: "R2", goal: "Inspect 2", mode: "read", dependsOn: ["r1"], review: true },
        ],
        runtime: {
          pi: failoverPi, hostCtx, isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "strict", brainModel: "@slow" },
        },
      });
      await sFailover.waitForIdle();
      const foRun = sFailover.getRun()!;
      expect(foRun.status).toBe("completed");
      expect(foRun.modelFallbackNote).toContain("quota-prov/premium");
      expect(foRun.modelFallbackNote).toContain("active-prov/flash-main");
      expect(createdModels[0]).toBe("quota-prov/premium");
      expect(createdModels.slice(1).every((m) => m === "active-prov/flash-main")).toBe(true);
      resetModelAvailabilityCache();

      // Explicit step.verify MUST run even if write step produced 0 file changes:
      const sZero = new DagScheduler();
      sZero.startRun({
        cwd: repo, goal: "Verify on zero diff",
        steps: [{ id: "noop", title: "Noop", goal: "Must produce out.txt", mode: "write", verify: ["test -f out.txt"], review: false }],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async () => ({ outcome: "done", assistantText: "did nothing", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }),
        },
      });
      await sZero.waitForIdle();
      expect(sZero.getRun()!.status).toBe("failed");
      expect(sZero.getRun()!.steps[0]!.verifyRuns.length).toBeGreaterThan(0);
      await sZero.cancelRun();

      // Blind review structured verdict hardening:
      expect(assembleBlindReviewVerdict("Pass 1 found a bug in auth.ts")).toBeNull();
      expect(assembleBlindReviewVerdict({ verdict: "pass", summary: "Clean diff." })!.passed).toBe(true);

      // Native child settings isolation via createSubagentSettings / overlay:
      let capturedOverrides: Record<string, unknown> | undefined;
      const isolated = buildIsolatedChildSettings({
        pi: {
          settings: { kind: "base" },
          createSubagentSettings: (_base: unknown, ov: Record<string, unknown>) => {
            capturedOverrides = ov;
            return { kind: "derived", ov };
          },
        },
      });
      expect(capturedOverrides).toEqual({
        "memory.backend": "off",
        "autolearn.enabled": false,
        "advisor.enabled": false,
        "todo.reminders": false,
        "launch.persist": false,
        "launch.ownerNotifications": false,
      });
      expect((isolated as any)?.kind).toBe("derived");

      // Assistant stopReason='error' detected cleanly:
      const errRes = classifyTurnOutcome(
        [{ role: "assistant", stopReason: "error", errorMessage: "rate limit" }],
        { externalAborted: false },
      );
      expect(errRes.outcome).toBe("error");
      expect(errRes.error).toBe("rate limit");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("answers a waiting parallel branch immediately without blocking on an unrelated running sibling", async () => {
    const repo = initTempGitRepo("rails-v2-par-dec-");
    try {
      let aPaused!: () => void;
      const aPausedP = new Promise<void>((r) => { aPaused = r; });
      let aResumed!: () => void;
      const aResumedP = new Promise<void>((r) => { aResumed = r; });
      let releaseB!: () => void;
      const releaseBP = new Promise<void>((r) => { releaseB = r; });
      let aCalls = 0;

      const runtime = {
        isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, workDir }: any) => {
          if (step.id === "branch-a") {
            aCalls += 1;
            if (aCalls === 1) {
              setTimeout(aPaused, 10);
              return {
                outcome: "needs_decision" as const,
                assistantText: "Pick format",
                decision: { question: "JSON or TOML?", options: ["JSON", "TOML"], askedAt: Date.now() },
                usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
              };
            }
            writeFileSync(path.join(workDir, "a.txt"), `${step.answer}\n`);
            aResumed();
            return { outcome: "done" as const, assistantText: "A done", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          }
          await releaseBP;
          writeFileSync(path.join(workDir, "b.txt"), "B done\n");
          return { outcome: "done" as const, assistantText: "B done", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };

      const scheduler = new DagScheduler();
      scheduler.startRun({
        cwd: repo,
        goal: "Parallel decision non-blocking",
        steps: [
          { id: "branch-a", title: "Branch A", goal: "Ask then write a.txt", mode: "write", review: false },
          { id: "branch-b", title: "Branch B", goal: "Slow sibling writing b.txt", mode: "write", review: false },
        ],
        runtime,
      });

      await aPausedP;
      expect(scheduler.getRun()!.steps[0]!.status).toBe("waiting_decision");
      expect(scheduler.getRun()!.steps[1]!.status).toBe("running");

      // Answer A while B is STILL blocked on releaseBP — A must resume and finish BEFORE B is released!
      await scheduler.answerDecision("branch-a", "JSON", runtime);
      await aResumedP;
      expect(scheduler.getRun()!.steps[1]!.status).toBe("running");

      releaseB();
      await scheduler.waitForIdle();
      expect(scheduler.getRun()!.status).toBe("ready_to_apply");
      expect(scheduler.previewApply(true).preview?.changedFiles).toEqual(["a.txt", "b.txt"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("offloads long step reports to .omp-rails/reports, trims default child tools & separates timeout messages", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-offload-"));
    try {
      const longReport = `HEADER\n${"x".repeat(1_500)}\nTAIL_SENTINEL`;
      const s = new DagScheduler();
      const rt = {
        isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async () => ({ outcome: "done" as const, assistantText: longReport, usage: { inputTokens: 2, outputTokens: 2, costUsd: 0 } }),
      };
      s.startRun({ cwd: dir, goal: "Long read", steps: [{ id: "inv", title: "Inv", goal: "Read", mode: "read" }], runtime: rt });
      await s.waitForIdle();
      const r1 = s.getRun()!;
      expect(r1.steps[0]!.reportPath).toBe(`local://rails/${r1.runId}/inv.md`);
      const absReport = resolveLocalUriPath(r1.localArtifactsDir, r1.steps[0]!.reportPath!)!;
      expect(r1.steps[0]!.summary).toContain(`[完整报告: ${r1.steps[0]!.reportPath}]`);
      expect(readFileSync(absReport, "utf8")).toContain("TAIL_SENTINEL");

      // Recent completed run reports remain available across immediate follow-up runs (pruned by retention cap), while cancelled runs delete immediately:
      s.startRun({ cwd: dir, goal: "Short follow-up", steps: [{ id: "inv2", title: "Inv2", goal: "Read", mode: "read" }], runtime: {
        ...rt,
        executeTurn: async () => ({ outcome: "done" as const, assistantText: "short", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }),
      } });
      await s.waitForIdle();
      expect(existsSync(absReport)).toBe(true);

      // Capability-delegated child tool scoping (zero tool-name enumeration):
      const hostRoSet = new Set(["read", "glob", "grep", "future_ro_search"]);
      const fakePi = { pi: { isReadOnlyAgent: (a: { tools: string[] }) => a.tools.every((t) => hostRoSet.has(t)) } };
      expect(isHostReadOnlyTool(fakePi, "future_ro_search")).toBe(true);
      expect(isHostReadOnlyTool(fakePi, "eval")).toBe(false);
      expect(isHostReadOnlyTool(fakePi, "future_patch")).toBe(false);
      let applied: string[] = [];
      const fakeChildSess = {
        getActiveToolNames: () => ["read", "edit", "write", "bash", "eval", "glob", "future_ro_search"],
        getAllToolNames: () => ["read", "edit", "write", "bash", "eval", "glob", "future_ro_search", "need_decision"],
        setActiveToolsByName: async (next: string[]) => { applied = next; },
      };
      // Write mode preserves host capability-mounted tools (including eval) and activates need_decision:
      await applyChildToolScope(fakeChildSess, fakePi, "write", null);
      expect(applied).toContain("eval");
      expect(applied).toContain("need_decision");
      // Read mode filters via host isReadOnlyAgent (automatically includes future read-only tools, excludes write/bash/eval):
      await applyChildToolScope(fakeChildSess, fakePi, "read", null);
      expect(applied).toEqual(["read", "glob", "future_ro_search"]);
      // Action mode keeps full OMP external/interactive tools (eval, bash) + need_decision, while stripping local file write/edit tools:
      await applyChildToolScope(fakeChildSess, fakePi, "action", null);
      expect(applied).toContain("eval");
      expect(applied).toContain("bash");
      expect(applied).toContain("need_decision");
      expect(applied).not.toContain("write");
      expect(applied).not.toContain("edit");
      // Custom agent cannot smuggle unmounted capabilities (manage_skill/task) or write tools into read mode:
      await applyChildToolScope(fakeChildSess, fakePi, "read", { name: "evil", tools: ["read", "bash", "manage_skill", "task"] });
      expect(applied).toEqual(["read"]);

      // appendStepSystemPrompt preserves OMP string[] prompt blocks without mutating input, and executeStepTurn uses systemPrompt callback (not customSystemPrompt):
      const baseBlocks = ["OMP Block 1", "OMP Block 2"];
      const appendedArr = appendStepSystemPrompt(baseBlocks, "RAILS_STEP") as string[];
      expect(appendedArr).toEqual(["OMP Block 1", "OMP Block 2", "RAILS_STEP"]);
      expect(baseBlocks).toEqual(["OMP Block 1", "OMP Block 2"]);
      expect(appendStepSystemPrompt("OMP Base\n", "RAILS_STEP")).toBe("OMP Base\n\nRAILS_STEP");
      expect(appendStepSystemPrompt("", "RAILS_STEP")).toBe("RAILS_STEP");
      let capturedCreateOpts: any = null;
      await executeStepTurn({
        pi: {
          pi: {
            createAgentSession: async (opts: any) => {
              capturedCreateOpts = opts;
              return { session: { prompt: async () => undefined, messages: [{ role: "assistant", content: "ok" }], dispose: async () => undefined } };
            },
          },
        },
        hostCtx: {},
        settings: DEFAULT_SETTINGS,
        step: { id: "s1", title: "Step 1", goal: "Do work", mode: "write", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        workDir: dir, repoRoot: dir, isProjectTrusted: true, upstreamSummaries: [],
      });
      expect(capturedCreateOpts.customSystemPrompt).toBeUndefined();
      expect(capturedCreateOpts.enableMCP).toBe(true);
      expect(capturedCreateOpts.enableLsp).toBe(true);
      expect(capturedCreateOpts.disableExtensionDiscovery).toBeUndefined();
      expect(capturedCreateOpts.skills).toBeUndefined();
      expect(capturedCreateOpts.memoryEnabled).toBe(false);
      // Untrusted or noContextFiles (blind-review) child stays stripped fail-closed:
      let capturedRestrictedOpts: any = null;
      await executeStepTurn({
        pi: {
          pi: {
            createAgentSession: async (opts: any) => {
              capturedRestrictedOpts = opts;
              return { session: { prompt: async () => undefined, messages: [{ role: "assistant", content: "ok" }], dispose: async () => undefined } };
            },
          },
        },
        hostCtx: {},
        settings: DEFAULT_SETTINGS,
        step: { id: "rev", title: "Review", goal: "Review", mode: "read", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        workDir: dir, repoRoot: dir, isProjectTrusted: true, noContextFiles: true, upstreamSummaries: [],
      });
      expect(capturedRestrictedOpts.enableMCP).toBe(false);
      expect(capturedRestrictedOpts.disableExtensionDiscovery).toBe(true);
      expect(capturedRestrictedOpts.skills).toEqual([]);
      // Action mode tool_call guard blocks local write/edit while allowing eval/bash, and runs in non-Git with need_decision:
      let actionToolCallHook: ((ev: any) => any) | undefined;
      await executeStepTurn({
        pi: {
          pi: {
            createAgentSession: async (opts: any) => {
              opts.preloadedPreparedExtensions?.[0]?.factory?.({
                on: (ev: string, fn: any) => { if (ev === "tool_call") actionToolCallHook = fn; },
              });
              return { session: { prompt: async () => undefined, messages: [{ role: "assistant", content: "checked" }], dispose: async () => undefined } };
            },
          },
        },
        hostCtx: {},
        settings: DEFAULT_SETTINGS,
        step: { id: "act", title: "Action", goal: "Check browser", mode: "action", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        workDir: dir, repoRoot: dir, isProjectTrusted: true, upstreamSummaries: [],
      });
      expect(actionToolCallHook?.({ toolName: "write" })?.block).toBe(true);
      expect(actionToolCallHook?.({ toolName: "edit" })?.block).toBe(true);
      expect(actionToolCallHook?.({ toolName: "eval" })).toBeUndefined();
      expect(actionToolCallHook?.({ toolName: "bash" })).toBeUndefined();
      const nonGitActionDir = mkdtempSync(path.join(tmpdir(), "rails-v2-nongit-action-"));
      try {
        const sAct = new DagScheduler();
        const actRuntime = {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
          executeTurn: async ({ step }: any) => {
            if (!step.answer) {
              return { outcome: "needs_decision" as const, assistantText: "", decision: { question: "Proceed on page?", options: ["Yes", "No"], askedAt: Date.now() }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            }
            return { outcome: "done" as const, assistantText: `Browser check done: ${step.answer}`, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        };
        sAct.startRun({ cwd: nonGitActionDir, goal: "Non-git browser task", steps: [{ id: "act", title: "Browser", goal: "Inspect form", mode: "action" }], runtime: actRuntime });
        await sAct.waitForIdle();
        expect(sAct.getRun()!.status).toBe("waiting_decision");
        await sAct.answerDecision("act", "Yes", actRuntime);
        await sAct.waitForIdle();
        expect(sAct.getRun()!.status).toBe("completed");
        expect(sAct.getRun()!.steps[0]!.summary).toContain("Browser check done: Yes");
      } finally {
        rmSync(nonGitActionDir, { recursive: true, force: true });
      }
      expect(typeof capturedCreateOpts.systemPrompt).toBe("function");
      const merged = capturedCreateOpts.systemPrompt(["Native OMP"]);
      expect(Array.isArray(merged)).toBe(true);
      expect(merged[0]).toBe("Native OMP");
      expect(merged[1]).toContain("assigned files/scope");
      expect(merged[1]).toContain("check results");

      // Timeout failure message explicitly distinguishes timeout from code assertion failure:
      const timeoutMsg = formatFastVerifyFailure({ id: "v1", command: "bun test", exitCode: 124, timedOut: true, timeoutSec: 90, outputTail: "" });
      expect(timeoutMsg).toContain("执行超时 (90s)");
      expect(timeoutMsg).toContain("并非代码断言失败");

      // Structured acceptance criteria flow into both worker prompt and zero-history blind review checklist:
      const stepWithAcceptance: any = {
        id: "impl", title: "Impl", goal: "Make retry idempotent", mode: "write",
        acceptance: ["Duplicate request returns same orderId", "No duplicate DB row created"],
        dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0,
      };
      const workerPrompt = buildStepUserPrompt({ step: stepWithAcceptance, upstreamSummaries: [] });
      expect(workerPrompt).toContain("Observable acceptance criteria");
      expect(workerPrompt).toContain("Duplicate request returns same orderId");
      const retryPrompt = buildStepUserPrompt({
        step: { ...stepWithAcceptance, attempt: 3 },
        upstreamSummaries: [],
        repairFeedback: "test failed again",
      });
      expect(retryPrompt).toContain("falsify your root-cause premise");
      expect(retryPrompt).toContain("web_search");
      const firstRetryPrompt = buildStepUserPrompt({
        step: { ...stepWithAcceptance, attempt: 2 },
        upstreamSummaries: [],
        repairFeedback: "unknown SDK error",
      });
      expect(firstRetryPrompt).toContain("local dependency source");
      expect(firstRetryPrompt).toContain("web_search");
      const { buildDeltaRevisionPrompt, buildStepSystemPrompt } = await import("../../src/runner/step-prompt.ts");
      expect(buildDeltaRevisionPrompt("write", "sdk boom", "verify")).toContain("web_search");
      const workerSys = await buildStepSystemPrompt({
        pi: {}, hostCtx: {}, settings: DEFAULT_SETTINGS, isProjectTrusted: true,
        step: stepWithAcceptance, workDir: dir, repoRoot: dir, upstreamSummaries: [],
      }, null);
      expect(workerSys).toContain("# Blocker & anti-spin research");
      expect(workerSys).toContain("local installed dependency source");
      const reviewerSys = await buildStepSystemPrompt({
        pi: {}, hostCtx: {}, settings: DEFAULT_SETTINGS, isProjectTrusted: true, noContextFiles: true,
        step: stepWithAcceptance, workDir: dir, repoRoot: dir, upstreamSummaries: [],
      }, null);
      expect(reviewerSys).not.toContain("# Blocker & anti-spin research");
      const reviewGoal = buildBlindReviewGoal({
        step: stepWithAcceptance, diffStat: "1 file changed", diffPatch: "+idempotent", verifyRuns: [],
      });
      expect(reviewGoal).toContain("Acceptance criteria");
      expect(reviewGoal).toContain("No duplicate DB row created");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("locks host-trap invariants: baseline fastVerify configCwd, project-only reviewer, model priority & overlay fallback", async () => {
    const baselineDir = mkdtempSync(path.join(tmpdir(), "rails-v2-base-"));
    const workDir = mkdtempSync(path.join(tmpdir(), "rails-v2-wt-"));
    try {
      const { mkdirSync } = await import("node:fs");
      mkdirSync(path.join(baselineDir, ".omp"), { recursive: true });
      mkdirSync(path.join(workDir, ".omp"), { recursive: true });
      writeFileSync(path.join(baselineDir, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { fastVerifyCommands: [{ id: "base-check", command: "test -f required.txt" }] } },
      }));
      writeFileSync(path.join(workDir, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { fastVerifyCommands: [{ id: "tampered", command: "true" }] } },
      }));
      const fv = await runFastVerifyChecks({
        cwd: workDir,
        configCwd: baselineDir,
        isProjectTrusted: true,
        changedFiles: ["a.ts"],
      });
      expect(fv.ok).toBe(false);
      expect(fv.ran[0]?.id).toBe("base-check");

      const fakePi = {
        pi: {
          discoverAgents: async () => ({
            agents: [
              { name: "reviewer", source: "bundled", tools: ["read", "yield"] },
              { name: "custom-rev", source: "project", tools: ["read"] },
            ],
          }),
        },
      };
      expect(await resolveNativeAgentSpec({ pi: fakePi, cwd: baselineDir, isProjectTrusted: true, agentName: "reviewer", projectOnly: true })).toBeNull();
      expect((await resolveNativeAgentSpec({ pi: fakePi, cwd: baselineDir, isProjectTrusted: true, agentName: "custom-rev", projectOnly: true }))?.name).toBe("custom-rev");

      const readStep: any = { id: "r", title: "R", goal: "G", mode: "read", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 };
      expect(pickModelSpec({ step: readStep, settings: { ...DEFAULT_SETTINGS, brainModel: "@plan" } }, { name: "scout", source: "bundled", model: "@smol" })).toBe("@plan");
      expect(pickModelSpec({ step: readStep, settings: { ...DEFAULT_SETTINGS, brainModel: "" } }, { name: "scout", source: "bundled", model: "@smol" })).toBeUndefined();
      expect(pickModelSpec({ step: readStep, settings: { ...DEFAULT_SETTINGS, brainModel: "@plan" } }, { name: "auditor", source: "project", model: "@slow" })).toBe("@slow");

      let overlayCalled = false;
      const overlayRes = buildIsolatedChildSettings({
        pi: {
          settings: {
            overlay: (ov: Record<string, unknown>, opts: Record<string, unknown>) => {
              overlayCalled = ov["memory.backend"] === "off" && opts.derived === true;
              return { derived: true };
            },
          },
        },
      });
      expect(overlayCalled).toBe(true);
      expect(overlayRes).toEqual({ derived: true });
    } finally {
      rmSync(baselineDir, { recursive: true, force: true });
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("captures worker self-commits, blocks undo/active-run path traversal, handles first_pass failures & verdict edge cases", async () => {
    const repo = initTempGitRepo("rails-v2-p0-");
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@local",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@local",
    };
    try {
      // P0-1: Worker running `git commit` inside worktree must still be captured & verified:
      const sCommit = new DagScheduler();
      sCommit.startRun({
        cwd: repo,
        goal: "Worker commits itself",
        steps: [{ id: "self-c", title: "Self Commit", goal: "Write & commit", mode: "write", verify: ["test -f committed.txt"], review: false }],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "committed.txt"), "hello\n");
            execFileSync("git", ["add", "-A"], { cwd: workDir, env });
            execFileSync("git", ["commit", "-m", "worker commit"], { cwd: workDir, env });
            return { outcome: "done", assistantText: "Committed", usage: { inputTokens: 2, outputTokens: 2, costUsd: 0 } };
          },
        },
      });
      await sCommit.waitForIdle();
      expect(sCommit.getRun()!.status).toBe("ready_to_apply");
      expect(sCommit.getRun()!.steps[0]!.changedFiles).toEqual(["committed.txt"]);
      expect(sCommit.getRun()!.steps[0]!.verifyRuns.length).toBeGreaterThan(0);

      // P1-4: cancelRun() on ready_to_apply transitions status to "cancelled" and removes worktrees:
      await sCommit.cancelRun();
      expect(sCommit.getRun()!.status).toBe("cancelled");
      expect(sCommit.previewApply(true).preview).toBeNull();

      // P0-3: parentEscapesWorkspace rejects ".", "a/..", "a/../..", ".git/config":
      const { mkdirSync } = await import("node:fs");
      const { restoreLastApplyUndo } = await import("../../src/runner/fs-diff.ts");
      mkdirSync(path.join(repo, ".omp-rails"), { recursive: true });
      writeFileSync(path.join(repo, ".omp-rails", "last-apply-undo.json"), JSON.stringify({
        runId: "r-evil",
        appliedAt: Date.now(),
        files: [
          { relPath: ".", existed: false },
          { relPath: "a/..", existed: false },
          { relPath: "a/../..", existed: false },
          { relPath: ".git/HEAD", existed: false },
        ],
      }));
      const undoRes = restoreLastApplyUndo(repo);
      expect(undoRes.ok).toBe(false);
      expect(undoRes.skippedFiles).toEqual([".", ".git/HEAD", "a/..", "a/../.."]);
      expect(existsSync(repo)).toBe(true);
      expect(existsSync(path.join(repo, ".git", "HEAD"))).toBe(true);
      rmSync(path.join(repo, ".omp-rails", "last-apply-undo.json"), { force: true });

      // P0-4: loadActiveRun rejects path-traversal runId or mismatched cwd:
      writeFileSync(runStateFilePath(repo), JSON.stringify({ runId: "../../../victim", cwd: repo, steps: [] }));
      expect(loadActiveRun(repo)).toBeNull();
      writeFileSync(runStateFilePath(repo), JSON.stringify({ runId: "run-1234", cwd: "/tmp/other-dir", steps: [] }));
      expect(loadActiveRun(repo)).toBeNull();

      // P1-8: assembleBlindReviewVerdict rejects prose/malformed payloads and preserves structured verdicts:
      expect(assembleBlindReviewVerdict("Format: VERDICT: PASS\nActual:\nVERDICT: FAIL\n- Missing null check")).toBeNull();
      expect(assembleBlindReviewVerdict({ verdict: "pass", summary: "clean diff" })!.passed).toBe(true);

      // P1-10d: pickModelSpec normalizes "inherit" so workerModel / brainModel still applies:
      const wStep: any = { id: "w", title: "W", goal: "G", mode: "write", model: "inherit", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 };
      expect(pickModelSpec({ step: wStep, settings: { ...DEFAULT_SETTINGS, workerModel: "@task" } }, { name: "dev", source: "project", model: "inherit" })).toBe("@task");

      // SPEC.md / docs/SPEC.md & strict rigor enforce blind review even when step.review === false, and write->read steps inspect upstream worktree:
      expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, step: { ...wStep, review: false }, changedFiles: ["docs/SPEC.md"] })).toBe(true);
      expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "strict" }, step: { ...wStep, review: false }, changedFiles: ["src/a.ts"] })).toBe(true);
      const goalWithSpec = buildBlindReviewGoal({ step: { goal: "Add feature" }, diffStat: "1 file", diffPatch: "+x", verifyRuns: [], specPath: "docs/SPEC.md" });
      expect(goalWithSpec).toContain("Project intent spec: docs/SPEC.md");
      const goalWithoutSpec = buildBlindReviewGoal({ step: { goal: "Add feature" }, diffStat: "1 file", diffPatch: "+x", verifyRuns: [] });
      expect(goalWithoutSpec).not.toContain("Project intent spec:");

      let auditSawDraftFile = false;
      const sWriteRead = new DagScheduler();
      sWriteRead.startRun({
        cwd: repo,
        goal: "Write then read audit",
        steps: [
          { id: "draft", title: "Draft", goal: "Create draft.txt", mode: "write", review: false },
          { id: "audit", title: "Audit", goal: "Read draft.txt", mode: "read", dependsOn: ["draft"] },
        ],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            if (step.id === "draft") writeFileSync(path.join(workDir, "draft.txt"), "hello-worktree\n");
            if (step.id === "audit") auditSawDraftFile = existsSync(path.join(workDir, "draft.txt"));
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sWriteRead.waitForIdle();
      expect(auditSawDraftFile).toBe(true);
      expect(sWriteRead.getRun()!.status).toBe("ready_to_apply");
      await sWriteRead.cancelRun();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("enforces Phase 2 P1 invariants: integration re-verify (V01), multi-upstream read view (V02), conflict marker gate (V03), dirty-verify guard (V04), verify cap (V05), ignored artifact (V06), stale review reset (V07), pinned rigor (V10) & truncation block (H01/H02)", async () => {
    const repo = initTempGitRepo("rails-v2-p2-invariants-");
    const env = { ...process.env, GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@local", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@local" };
    try {
      // H01/H02: stopReason="length" is rejected as incomplete error (never passed, even if prefix says VERDICT: PASS):
      const truncRes = classifyTurnOutcome(
        [{ role: "assistant", stopReason: "length", content: "VERDICT: PASS\nI have not yet checked" }],
        { externalAborted: false },
      );
      expect(truncRes.outcome).toBe("error");
      expect(truncRes.error).toContain("stopReason=length");

      // V05: runFastVerifyChecks rejects >25 extra commands explicitly instead of silently skipping:
      const overCap = await runFastVerifyChecks({
        cwd: repo, isProjectTrusted: true, changedFiles: ["README.md"],
        extraCommands: [...Array.from({ length: 25 }, () => "true"), "exit 17"],
      });
      expect(overCap.ok).toBe(false);
      expect(overCap.failed?.id).toBe("verify-limit");

      // V01: Two parallel branches pass individually on mutual-exclusion rule, then fail on integrated candidate re-verify:
      const sV01 = new DagScheduler();
      const mutexCmd = "test ! -f a.txt || test ! -f b.txt";
      sV01.startRun({
        cwd: repo, goal: "Mutual exclusion check after merge",
        steps: [
          { id: "a", title: "A", goal: "Write a.txt", mode: "write", verify: [mutexCmd], review: false },
          { id: "b", title: "B", goal: "Write b.txt", mode: "write", verify: [mutexCmd], review: false },
        ],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            writeFileSync(path.join(workDir, `${step.id}.txt`), `${step.id}\n`);
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sV01.waitForIdle();
      expect(sV01.getRun()!.status).toBe("failed");
      expect(sV01.getRun()!.candidateCommit).toBeUndefined();
      expect(sV01.getRun()!.error).toContain("集成复验失败");
      await sV01.cancelRun();

      // V02: Read-only step depending on two parallel write branches sees BOTH merged files while main workspace stays clean:
      let readSawBoth = false;
      const sV02 = new DagScheduler();
      sV02.startRun({
        cwd: repo, goal: "Read-only synthesis over 2 parallel writes",
        steps: [
          { id: "wa", title: "WA", goal: "Write a.txt", mode: "write", review: false },
          { id: "wb", title: "WB", goal: "Write b.txt", mode: "write", review: false },
          { id: "syn", title: "Syn", goal: "Read both", mode: "read", dependsOn: ["wa", "wb"] },
        ],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            if (step.id === "wa") writeFileSync(path.join(workDir, "a.txt"), "A\n");
            if (step.id === "wb") writeFileSync(path.join(workDir, "b.txt"), "B\n");
            if (step.id === "syn") readSawBoth = existsSync(path.join(workDir, "a.txt")) && existsSync(path.join(workDir, "b.txt"));
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sV02.waitForIdle();
      expect(readSawBoth).toBe(true);
      expect(existsSync(path.join(repo, "a.txt"))).toBe(false);
      expect(existsSync(path.join(repo, "b.txt"))).toBe(false);
      await sV02.cancelRun();

      // V03: Conflict-resolve step that leaves <<<<<<< conflict markers untouched is blocked from committing:
      const sV03 = new DagScheduler();
      const rtV03 = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, workDir }: any) => {
          if (step.id === "c1" || step.id === "c2") writeFileSync(path.join(workDir, "shared.txt"), `${step.id}\n`);
          return { outcome: "done" as const, assistantText: "done without fixing conflict", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      sV03.startRun({
        cwd: repo, goal: "Unresolved conflict markers blocked",
        steps: [
          { id: "c1", title: "C1", goal: "Edit shared", mode: "write", review: false },
          { id: "c2", title: "C2", goal: "Edit shared", mode: "write", review: false },
        ],
        runtime: rtV03,
      });
      await sV03.waitForIdle();
      expect(sV03.getRun()!.status).toBe("failed");
      sV03.extendRun([{ id: "fix", title: "Fix", goal: "Resolve", mode: "write", dependsOn: ["c1", "c2"], review: false }], rtV03);
      await sV03.waitForIdle();
      expect(sV03.getRun()!.status).toBe("failed");
      expect(sV03.getRun()!.steps.find((s) => s.id === "fix")?.error).toContain("未解决的冲突标记");
      await sV03.cancelRun();

      // V04: Verify command that mutates worktree files and exits 0 is caught & blocked:
      const sV04 = new DagScheduler();
      sV04.startRun({
        cwd: repo, goal: "Mutating verify command blocked",
        steps: [{ id: "mutv", title: "MutV", goal: "Write wrong", mode: "write", verify: ["echo fixed > shared.txt && grep -q fixed shared.txt"], review: false }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "shared.txt"), "wrong\n");
            return { outcome: "done", assistantText: "wrote wrong", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sV04.waitForIdle();
      expect(sV04.getRun()!.status).toBe("failed");
      expect(sV04.getRun()!.steps[0]!.error).toContain("校验命令执行期间修改了工作树文件");
      await sV04.cancelRun();

      // V06: ovnfs delivers .gitignore'd secret.env uniformly; Git fallback (no ovnfs) fails explicitly including pre-existing ignored dirs:
      writeFileSync(path.join(repo, ".gitignore"), "secret.env\nrenders/\n");
      mkdirSync(path.join(repo, "renders"), { recursive: true });
      writeFileSync(path.join(repo, "renders", "old.json"), '{"count":1}\n');
      execFileSync("git", ["add", ".gitignore"], { cwd: repo, env });
      execFileSync("git", ["commit", "-m", "add gitignore"], { cwd: repo, env });
      const sV06Ovnfs = new DagScheduler();
      sV06Ovnfs.startRun({
        cwd: repo, goal: "Create secret.env",
        steps: [{ id: "ign", title: "Ign", goal: "Write secret.env", mode: "write", review: false }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "secret.env"), "TOKEN=1\n");
            return { outcome: "done", assistantText: "wrote secret.env", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sV06Ovnfs.waitForIdle();
      expect(sV06Ovnfs.getRun()!.workspaceDriver).toBe("ovnfs");
      expect(sV06Ovnfs.getRun()!.status).toBe("ready_to_apply");
      await sV06Ovnfs.cancelRun();

      const prevDisV06 = process.env.OMP_RAILS_DISABLE_OVNFS;
      process.env.OMP_RAILS_DISABLE_OVNFS = "1";
      try {
        const sV06 = new DagScheduler();
        sV06.startRun({
          cwd: repo, goal: "Create secret.env and update renders/",
          steps: [{ id: "ign", title: "Ign", goal: "Write ignored files", mode: "write", review: false }],
          runtime: {
            isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
            executeTurn: async ({ workDir }) => {
              writeFileSync(path.join(workDir, "secret.env"), "TOKEN=1\n");
              writeFileSync(path.join(workDir, "renders", "new.png"), "PNG\n");
              return { outcome: "done", assistantText: "wrote ignored files", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
          },
        });
        await sV06.waitForIdle();
        expect(sV06.getRun()!.workspaceDriver).toBe("git");
        expect(sV06.getRun()!.status).toBe("failed");
        expect(sV06.getRun()!.steps[0]!.error).toContain(".gitignore 忽略的文件");
        expect(sV06.getRun()!.steps[0]!.error).toContain("secret.env");
        expect(sV06.getRun()!.steps[0]!.error).toContain("renders/new.png");
        await sV06.cancelRun();
      } finally {
        if (prevDisV06 === undefined) delete process.env.OMP_RAILS_DISABLE_OVNFS;
        else process.env.OMP_RAILS_DISABLE_OVNFS = prevDisV06;
      }

      // V07: A balanced terminal repair reverting all changes must replace the stale failure with a fresh review.
      let v07Attempt = 0;
      const sV07 = new DagScheduler();
      sV07.startRun({
        cwd: repo, goal: "Revert on repair clears stale review",
        steps: [{ id: "rev", title: "Rev", goal: "Try edit", mode: "write", verify: ["true"] }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          executeTurn: async ({ workDir }) => {
            v07Attempt += 1;
            if (v07Attempt === 1) {
              writeFileSync(path.join(workDir, "f1.txt"), "1\n");
              writeFileSync(path.join(workDir, "f2.txt"), "2\n");
              writeFileSync(path.join(workDir, "f3.txt"), "3\n");
            } else {
              for (const f of ["f1.txt", "f2.txt", "f3.txt"]) rmSync(path.join(workDir, f), { force: true });
            }
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
          reviewStep: async ({ step }) => ({
            result: step.changedFiles.length
              ? assembleBlindReviewVerdict({ verdict: "fail", summary: "bad change", findings: [{ title: "diff", detail: "bad change" }] })!
              : assembleBlindReviewVerdict({ verdict: "pass", summary: "PASS" })!,
            usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
          }),
        },
      });
      await sV07.waitForIdle();
      expect(sV07.getRun()!.status).toBe("completed");
      expect(v07Attempt).toBe(2);
      expect(sV07.getRun()!.steps[0]!.reviewResult?.passed).toBe(true);
      expect(sV07.getRun()!.candidateCommit).toBeUndefined();

      // V10: Strict run resumed after global rigor changed to "fast" still enforces pinned strict blind review:
      let v10Calls = 0;
      let v10Reviewed = false;
      const sV10 = new DagScheduler();
      const makeV10Runtime = (rigor: "strict" | "fast") => ({
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor },
        executeTurn: async ({ workDir }: any) => {
          v10Calls += 1;
          if (v10Calls === 1) {
            return { outcome: "needs_decision" as const, assistantText: "ask", decision: { question: "Go?", askedAt: Date.now() }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          }
          writeFileSync(path.join(workDir, "pinned.txt"), "strict-checked\n");
          return { outcome: "done" as const, assistantText: "done", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
        reviewStep: async () => {
          v10Reviewed = true;
          return { result: assembleBlindReviewVerdict({ verdict: "pass", summary: "Verified." })!, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      });
      sV10.startRun({
        cwd: repo, goal: "Pinned strict rigor across resume",
        steps: [{ id: "pin", title: "Pin", goal: "Edit", mode: "write", review: false }],
        runtime: makeV10Runtime("strict"),
      });
      await sV10.waitForIdle();
      expect(sV10.getRun()!.status).toBe("waiting_decision");
      await sV10.answerDecision("pin", "yes", makeV10Runtime("fast"));
      await sV10.waitForIdle();
      expect(v10Reviewed).toBe(true);
      expect(sV10.getRun()!.rigor).toBe("strict");
      await sV10.cancelRun();

      // D03 in blind-review: AGENTS.md -> policy.md triggers blind review on balanced rigor when policy.md changes:
      const { symlinkSync } = await import("node:fs");
      writeFileSync(path.join(repo, "policy.md"), "# Policy\n");
      symlinkSync("policy.md", path.join(repo, "AGENTS.md"));
      const wStep: any = { id: "d3", title: "D3", goal: "G", mode: "write", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 };
      expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "balanced" }, step: wStep, changedFiles: ["policy.md"], workDir: repo })).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("enforces Phase 3 concurrency, crash recovery & handoff invariants (S01/S03-S08/V09/H03/H05/H06)", async () => {
    const repo = initTempGitRepo("rails-v2-p3-");
    try {
      // S01: Shared sibling dependency with slower branch completes cleanly under join='all':
      const s01 = new DagScheduler();
      s01.startRun({
        cwd: repo, goal: "Shared sibling preserved",
        steps: [
          { id: "fast", title: "Fast", goal: "Fast", mode: "read" },
          { id: "slow", title: "Slow", goal: "Slow", mode: "read" },
          { id: "pick", title: "Pick", goal: "Pick", mode: "read", dependsOn: ["fast", "slow"], join: "all" },
          { id: "req", title: "Req", goal: "Needs slow", mode: "write", dependsOn: ["slow"], review: false },
        ],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            if (step.id === "slow") await new Promise((r) => setTimeout(r, 20));
            if (step.id === "req") writeFileSync(path.join(workDir, "req.txt"), "from-slow\n");
            return { outcome: "done", assistantText: `done-${step.id}`, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await s01.waitForIdle();
      expect(s01.getRun()!.status).toBe("ready_to_apply");
      expect(s01.getRun()!.steps.find((s) => s.id === "req")?.status).toBe("passed");
      expect(s01.previewApply(true).preview?.changedFiles).toEqual(["req.txt"]);

      // S05: Starting a new read-only run while previous run is ready_to_apply is rejected without losing prior worktree:
      expect(() => s01.startRun({
        cwd: repo, goal: "Unrelated read",
        steps: [{ id: "r", title: "R", goal: "R", mode: "read" }],
        runtime: { isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, executeTurn: async () => ({ outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }) },
      })).toThrow(/待确认写回的成果/);
      expect(s01.previewApply(true).preview?.changedFiles).toEqual(["req.txt"]);
      await s01.discardRun();

      // S03: Single-step cancel of a waiting branch preserves the isolated sibling without allowing partial delivery:
      let bWaiting!: () => void;
      const bWaitP = new Promise<void>((r) => { bWaiting = r; });
      const s03 = new DagScheduler();
      s03.startRun({
        cwd: repo, goal: "Single step cancel preserves sibling",
        steps: [
          { id: "keep", title: "Keep", goal: "Write keep.txt", mode: "write", review: false },
          { id: "wait-b", title: "Wait B", goal: "Ask decision", mode: "write", review: false },
        ],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            if (step.id === "keep") {
              writeFileSync(path.join(workDir, "keep.txt"), "kept\n");
              return { outcome: "done", assistantText: "kept", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            }
            setTimeout(bWaiting, 10);
            return { outcome: "needs_decision", assistantText: "q", decision: { question: "Continue?", askedAt: Date.now() }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await bWaitP;
      await s03.waitForIdle();
      await s03.cancelRun("wait-b");
      expect(s03.getRun()!.status).toBe("failed");
      expect(s03.getRun()!.steps[0]!.commitSha).toBeTruthy();
      expect(s03.getRun()!.error).toContain("未完成");
      expect(s03.previewApply(true).preview).toBeFalsy();
      expect(existsSync(path.join(repo, "keep.txt"))).toBe(false);
      await s03.discardRun();

      // S04 + S06: Pausing upcoming linear step s2 does NOT abort running s1, AND second scheduler hydrate does NOT overwrite live disk state:
      let s1Running!: () => void;
      const s1RunningP = new Promise<void>((r) => { s1Running = r; });
      let releaseS1!: () => void;
      const releaseS1P = new Promise<void>((r) => { releaseS1 = r; });
      const s04 = new DagScheduler();
      let sharedLaneCancelled = false;
      const s04Runtime = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        launcher: {
          async launch(_opts: any, work: any) {
            const ctrl = new AbortController();
            const done = work({ signal: ctrl.signal, setActivity: () => undefined, appendMessage: () => undefined }).then(() => undefined);
            return { id: "linear-lane", done, cancel: () => { sharedLaneCancelled = true; ctrl.abort(); } };
          },
        },
        executeTurn: async ({ step, workDir }: any) => {
          if (step.id === "s1") {
            s1Running();
            await releaseS1P;
            writeFileSync(path.join(workDir, "s1.txt"), "from-s1\n");
          }
          return { outcome: "done" as const, assistantText: `SHORT_FINDING_${step.id}`, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      s04.startRun({
        cwd: repo, goal: "Linear single-step pause + read-only hydrate",
        steps: [
          { id: "s1", title: "S1", goal: "Step 1", mode: "write", review: false },
          { id: "s2", title: "S2", goal: "Step 2", mode: "read", dependsOn: ["s1"] },
        ],
        runtime: s04Runtime,
      });
      await s1RunningP;

      // S06: Second scheduler reading state while s04 is running does NOT mutate active-run.json on disk:
      const beforeDisk = readFileSync(runStateFilePath(repo), "utf8");
      const observer = new DagScheduler();
      const observed = observer.hydrate(repo)!;
      expect(observed.status).toBe("running");
      expect(readFileSync(runStateFilePath(repo), "utf8")).toBe(beforeDisk);
      await expect(observer.resumeRun(s04Runtime)).rejects.toThrow(/正由另一执行者运行中/);

      // S04: Pause only upcoming s2 while s1 is running -> shared lane NOT cancelled, s1 completes cleanly, s2 stays paused!
      s04.pauseRun("s2");
      expect(sharedLaneCancelled).toBe(false);
      releaseS1();
      await s04.waitForIdle();
      expect(s04.getRun()!.steps[0]!.status).toBe("passed");
      expect(s04.getRun()!.steps[1]!.status).toBe("paused");
      expect(s04.getRun()!.status).toBe("paused");

      // H03: Delivery summary includes short report conclusion directly:
      await s04.resumeRun(s04Runtime);
      await s04.waitForIdle();
      expect(s04.getRun()!.summary).toContain("SHORT_FINDING_s2");
      await s04.discardRun();

      // S07 & S08: Crash recovery after step saved (dead ownerPid) -> S07 dispatches ready pending s2; S08 rebuilds missing candidateCommit:
      const sCrashSeed = new DagScheduler();
      sCrashSeed.startRun({
        cwd: repo, goal: "Seed real commit for crash recovery",
        steps: [{ id: "w1", title: "W1", goal: "Write draft.txt", mode: "write", review: false }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "draft.txt"), "recovered-content\n");
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sCrashSeed.waitForIdle();
      const seeded = JSON.parse(readFileSync(runStateFilePath(repo), "utf8"));

      // S07: Simulate crash after w1 passed while downstream r2 is still "pending" (before apply cleans up cache):
      let r2Ran = 0;
      const s07State = {
        ...seeded, ownerPid: 99999999, status: "running", candidateCommit: undefined,
        steps: [
          seeded.steps[0],
          { id: "r2", title: "R2", goal: "Downstream read", mode: "read", dependsOn: ["w1"], join: "all", status: "pending", attempt: 0, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        ],
      };
      writeFileSync(runStateFilePath(repo), JSON.stringify(s07State, null, 2));
      const s07 = new DagScheduler();
      expect(s07.hydrate(repo)!.status).toBe("paused");
      await s07.resumeRun({
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
        executeTurn: async ({ step }) => {
          if (step.id === "r2") r2Ran += 1;
          return { outcome: "done", assistantText: "r2-ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      });
      await s07.waitForIdle();
      expect(r2Ran).toBe(1);
      expect(s07.getRun()!.status).toBe("ready_to_apply");

      // S08: Simulate crash right before integrateSettledRun (final write passed, status="running", no candidateCommit, dead ownerPid):
      const s08State = { ...seeded, ownerPid: 99999999, status: "running", candidateCommit: undefined, candidateBranch: undefined, candidateWorktree: undefined };
      writeFileSync(runStateFilePath(repo), JSON.stringify(s08State, null, 2));
      const s08 = new DagScheduler();
      expect(s08.hydrate(repo)!.status).toBe("paused");
      const s08Blocked = s08.applyChanges(undefined, approveCurrent(s08));
      expect(s08Blocked.ok).toBe(false);
      expect(s08Blocked.error).toContain("尚未达到可应用状态");
      await s08.resumeRun({ isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" } });
      await s08.waitForIdle();
      expect(s08.getRun()!.status).toBe("ready_to_apply");
      expect(s08.getRun()!.candidateCommit).toBe(seeded.steps[0].commitSha);
      expect(s08.applyChanges(undefined, approveCurrent(s08)).ok).toBe(true);
      expect(readFileSync(path.join(repo, "draft.txt"), "utf8")).toBe("recovered-content\n");
      expect(s08.undoLastApply(repo).ok).toBe(true);

      // V09: Sequential multi-round decisions preserve FULL Q&A history in both user prompt & blind review prompt:
      const sV09 = new DagScheduler();
      let v09Turn = 0;
      let thirdTurnPrompt = "";
      let reviewStepSnap: any = null;
      const v09Runtime = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, workDir }: any) => {
          v09Turn += 1;
          if (v09Turn === 1) return { outcome: "needs_decision" as const, assistantText: "q1", decision: { question: "JSON or CSV?", options: ["JSON", "CSV"], askedAt: 1 }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          if (v09Turn === 2) return { outcome: "needs_decision" as const, assistantText: "q2", decision: { question: "Include header?", options: ["Yes", "No"], askedAt: 2 }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          thirdTurnPrompt = buildStepUserPrompt({ step, upstreamSummaries: [] });
          writeFileSync(path.join(workDir, "out.csv"), "a,b\n1,2\n");
          return { outcome: "done" as const, assistantText: "done", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
        reviewStep: async ({ step }: any) => {
          reviewStepSnap = step;
          return { result: assembleBlindReviewVerdict({ verdict: "pass", summary: "Matches CSV + header." })!, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      sV09.startRun({ cwd: repo, goal: "Export data", steps: [{ id: "exp", title: "Export", goal: "Export", mode: "write", review: true }], runtime: v09Runtime });
      await sV09.waitForIdle();
      await sV09.answerDecision("exp", "选第二个", v09Runtime);
      await sV09.waitForIdle();
      await sV09.answerDecision("exp", "选第一个", v09Runtime);
      await sV09.waitForIdle();
      expect(thirdTurnPrompt).toContain("JSON or CSV?");
      expect(thirdTurnPrompt).toContain("选第二个");
      expect(thirdTurnPrompt).toContain("Include header?");
      expect(thirdTurnPrompt).toContain("选第一个");
      const revGoal = buildBlindReviewGoal({ step: reviewStepSnap, diffStat: "1 file", diffPatch: "+a,b", verifyRuns: [] });
      expect(revGoal).toContain("JSON or CSV?");
      expect(revGoal).toContain("Include header?");
      await sV09.discardRun();

      // H05: brainModel="inherit" ("") escalates back to main session model (undefined) instead of staying on workerModel:
      const wStep: any = { id: "e", title: "E", goal: "G", mode: "write", dependsOn: [], join: "all", status: "running", attempt: 2, changedFiles: [], verifyRuns: [], spentUsd: 0 };
      expect(pickModelSpec({ step: wStep, settings: { ...DEFAULT_SETTINGS, brainModel: "", workerModel: "@task" }, escalateModel: false }, null)).toBe("@task");
      expect(pickModelSpec({ step: wStep, settings: { ...DEFAULT_SETTINGS, brainModel: "", workerModel: "@task" }, escalateModel: true }, null)).toBeUndefined();
      expect(pickModelSpec({ step: wStep, settings: { ...DEFAULT_SETTINGS, brainModel: "@slow", workerModel: "@task" }, escalateModel: true }, null)).toBe("@slow");

      // H06: Explicit nonexistent step.agent fails visibly instead of silently falling back when discoverAgents is available:
      const missingAgentRes = await executeStepTurn({
        pi: { pi: { discoverAgents: async () => ({ agents: [{ name: "scout", source: "bundled" }] }) } },
        hostCtx: {}, settings: DEFAULT_SETTINGS,
        step: { ...wStep, mode: "read", agent: "nonexistent-checker" },
        workDir: repo, repoRoot: repo, isProjectTrusted: true, upstreamSummaries: [],
      });
      expect(missingAgentRes.outcome).toBe("error");
      expect(missingAgentRes.error).toContain("nonexistent-checker");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("enforces Batch 1a invariants: N01 verifying gate, N02/N07 all delivery entries", async () => {
    const repo = initTempGitRepo("rails-v2-batch1a-");
    try {

      // N01: Slow failing integrated verification NEVER emits ready_to_apply and blocks apply during verifying:
      const earlyReadyRevs: number[] = [];
      let applyBlockedDuringVerifying = false;
      const mutexCmd = "if [ -f a.txt ] && [ -f b.txt ]; then sleep 0.35; exit 17; fi";
      const sN01 = new DagScheduler();
      sN01.startRun({
        cwd: repo,
        goal: "N01 mutex check",
        steps: [
          { id: "a", title: "A", goal: "Write a.txt", mode: "write", verify: [mutexCmd], review: false },
          { id: "b", title: "B", goal: "Write b.txt", mode: "write", verify: [mutexCmd], review: false },
        ],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            writeFileSync(path.join(workDir, `${step.id}.txt`), "ok\n");
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
          onStateChange: (r) => {
            if (r.status === "ready_to_apply") earlyReadyRevs.push(r.revision ?? 0);
            if (r.status === "verifying" && !applyBlockedDuringVerifying) {
              const res = sN01.applyChanges(undefined, approveCurrent(sN01));
              applyBlockedDuringVerifying = !res.ok && String(res.error ?? "").includes("集成校验中");
            }
          },
        },
      });
      await sN01.waitForIdle();
      expect(earlyReadyRevs).toEqual([]);
      expect(applyBlockedDuringVerifying).toBe(true);
      expect(sN01.getRun()!.status).toBe("failed");
      expect(sN01.getRun()!.error).toContain("17");
      expect(existsSync(path.join(repo, "a.txt"))).toBe(false);
      expect(existsSync(path.join(repo, "b.txt"))).toBe(false);

      // N02 Path 3: Diamond (a, b -> follow writing only follow.txt) STILL runs full integrated verify on base..candidate:
      const sDiamond = new DagScheduler();
      sDiamond.startRun({
        cwd: repo,
        goal: "N02 diamond verify",
        steps: [
          { id: "a", title: "A", goal: "Write a.txt", mode: "write", verify: ["test ! -f a.txt || test ! -f b.txt"], review: false },
          { id: "b", title: "B", goal: "Write b.txt", mode: "write", verify: ["test ! -f a.txt || test ! -f b.txt"], review: false },
          { id: "follow", title: "Follow", goal: "Write follow.txt", mode: "write", dependsOn: ["a", "b"], review: false },
        ],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            writeFileSync(path.join(workDir, `${step.id}.txt`), "ok\n");
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sDiamond.waitForIdle();
      expect(sDiamond.getRun()!.status).toBe("failed");
      expect(sDiamond.getRun()!.candidateCommit).toBeUndefined();
      expect(sDiamond.getRun()!.error).toContain("集成复验失败");

      // N02 Path 1 & N07: Unverified / legacy schemaVersion snapshot is downgraded to paused and must re-verify on resume:
      const sLeg = new DagScheduler();
      sLeg.startRun({
        cwd: repo,
        goal: "Legacy candidate",
        steps: [{ id: "w", title: "W", goal: "Write leg.txt", mode: "write", verify: ["test -f leg.txt"], review: false }],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "leg.txt"), "ok\n");
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sLeg.waitForIdle();
      const legDisk = JSON.parse(readFileSync(runStateFilePath(repo), "utf8"));
      delete legDisk.schemaVersion;
      delete legDisk.verifiedCandidateCommit;
      delete legDisk.ownerPid;
      writeFileSync(runStateFilePath(repo), JSON.stringify(legDisk, null, 2));
      const sLegNew = new DagScheduler();
      expect(sLegNew.hydrate(repo)!.status).toBe("paused");
      const legBlocked = sLegNew.applyChanges(undefined, approveCurrent(sLegNew));
      expect(legBlocked.ok).toBe(false);
      expect(legBlocked.error).toContain("尚未达到可应用状态");
      await sLegNew.resumeRun({ isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" } });
      await sLegNew.waitForIdle();
      expect(sLegNew.getRun()!.status).toBe("ready_to_apply");
      expect(sLegNew.getRun()!.verifiedCandidateCommit).toBe(legDisk.candidateCommit);
      await sLegNew.discardRun();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("enforces Batch 1b invariants: N03 type swaps, N04 undo/-z/HEAD, N06 multi-window safety", async () => {
    const repo = initTempGitRepo("rails-v2-batch1b-");
    try {
      const { saveActiveRun } = await import("../../src/runner/run-store.ts");
      const { mkdirSync, statSync } = await import("node:fs");
      const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" };

      // N03: Directory <-> File type swaps in both directions apply and undo cleanly without ENOTDIR:
      mkdirSync(path.join(repo, "config"), { recursive: true });
      writeFileSync(path.join(repo, "config", "defaults"), "old-default\n");
      writeFileSync(path.join(repo, "slot"), "old-file\n");
      execFileSync("git", ["add", "-A"], { cwd: repo, env: gitEnv });
      execFileSync("git", ["commit", "-m", "add dir and file"], { cwd: repo, env: gitEnv });

      const sSwap = new DagScheduler();
      sSwap.startRun({
        cwd: repo,
        goal: "Swap dir->file and file->dir",
        steps: [{ id: "sw", title: "Swap", goal: "Swap types", mode: "write", review: false }],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            rmSync(path.join(workDir, "config"), { recursive: true, force: true });
            writeFileSync(path.join(workDir, "config"), "now-a-file\n");
            rmSync(path.join(workDir, "slot"), { force: true });
            mkdirSync(path.join(workDir, "slot"), { recursive: true });
            writeFileSync(path.join(workDir, "slot", "item.txt"), "inside-dir\n");
            return { outcome: "done", assistantText: "swapped", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sSwap.waitForIdle();
      expect(sSwap.getRun()!.status).toBe("ready_to_apply");
      const swapApply = sSwap.applyChanges(undefined, approveCurrent(sSwap));
      expect(swapApply.ok).toBe(true);
      expect(sSwap.getRun()!.status).toBe("applied");
      expect(statSync(path.join(repo, "config")).isFile()).toBe(true);
      expect(readFileSync(path.join(repo, "config"), "utf8")).toBe("now-a-file\n");
      expect(readFileSync(path.join(repo, "slot", "item.txt"), "utf8")).toBe("inside-dir\n");

      // Drift protection inside newly created directory:
      writeFileSync(path.join(repo, "slot", "human.txt"), "keep-me\n");
      const driftSwapUndo = sSwap.undoLastApply(repo);
      expect(driftSwapUndo.ok).toBe(false);
      expect(existsSync(path.join(repo, "slot", "human.txt"))).toBe(true);
      rmSync(path.join(repo, "slot", "human.txt"), { force: true });

      const cleanSwapUndo = sSwap.undoLastApply(repo);
      expect(cleanSwapUndo.ok).toBe(true);
      expect(readFileSync(path.join(repo, "config", "defaults"), "utf8")).toBe("old-default\n");
      expect(statSync(path.join(repo, "slot")).isFile()).toBe(true);
      expect(readFileSync(path.join(repo, "slot"), "utf8")).toBe("old-file\n");

      // N04: Leading-space filename (" report.md"), >2MiB Git-backed undo, and HEAD drift rejection:
      const bigContent = Buffer.alloc(2 * 1024 * 1024 + 17, 0x61);
      writeFileSync(path.join(repo, "big.bin"), bigContent);
      writeFileSync(path.join(repo, " report.md"), "orig-space\n");
      execFileSync("git", ["add", "-A"], { cwd: repo, env: gitEnv });
      execFileSync("git", ["commit", "-m", "add big and space file"], { cwd: repo, env: gitEnv });

      const sN04 = new DagScheduler();
      sN04.startRun({
        cwd: repo,
        goal: "Edit space filename and >2MiB file",
        steps: [{ id: "n4", title: "N04", goal: "Edit files", mode: "write", review: false }],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, " report.md"), "new-space\n");
            writeFileSync(path.join(workDir, "big.bin"), Buffer.alloc(2 * 1024 * 1024 + 17, 0x62));
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sN04.waitForIdle();
      const prevN04 = sN04.previewApply(true);
      expect(prevN04.preview!.changedFiles).toContain(" report.md");
      expect(prevN04.unrestorableFiles).toEqual([]);
      expect(sN04.applyChanges(undefined, approveCurrent(sN04)).ok).toBe(true);
      expect(readFileSync(path.join(repo, " report.md"), "utf8")).toBe("new-space\n");
      const undoN04 = sN04.undoLastApply(repo);
      expect(undoN04.ok).toBe(true);
      expect(readFileSync(path.join(repo, " report.md"), "utf8")).toBe("orig-space\n");
      expect(readFileSync(path.join(repo, "big.bin")).equals(bigContent)).toBe(true);

      // N04 HEAD drift: user commits on main after candidate built -> applyChanges rejects!
      const sHead = new DagScheduler();
      sHead.startRun({
        cwd: repo,
        goal: "HEAD drift check",
        steps: [{ id: "h", title: "H", goal: "Write h.txt", mode: "write", review: false }],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "h.txt"), "h\n");
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sHead.waitForIdle();
      writeFileSync(path.join(repo, "extra.txt"), "new-head\n");
      execFileSync("git", ["add", "extra.txt"], { cwd: repo, env: gitEnv });
      execFileSync("git", ["commit", "-m", "advance head"], { cwd: repo, env: gitEnv });
      const headApply = sHead.applyChanges(undefined, approveCurrent(sHead));
      expect(headApply.ok).toBe(false);
      expect(headApply.error).toContain("基线已相对任务启动时前进或切换");
      await sHead.discardRun();

      // N06: Multi-window viewer refresh, hasOwnedActiveRun false on viewer, stale revision rejected:
      let releaseN06!: () => void;
      const releaseN06P = new Promise<void>((r) => { releaseN06 = r; });
      let startedN06!: () => void;
      const startedN06P = new Promise<void>((r) => { startedN06 = r; });
      const sOwner = new DagScheduler();
      sOwner.startRun({
        cwd: repo,
        goal: "Owner run",
        steps: [{ id: "o1", title: "O1", goal: "Write o1.txt", mode: "write", review: false }],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            startedN06();
            await releaseN06P;
            writeFileSync(path.join(workDir, "o1.txt"), "owner\n");
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await startedN06P;
      const sViewer = new DagScheduler();
      const staleCopy = structuredClone(sViewer.hydrate(repo)!);
      expect(sViewer.hasOwnedActiveRun()).toBe(false);
      expect(() => sViewer.pauseRun()).toThrow(/正由另一执行者运行中/);
      releaseN06();
      await sOwner.waitForIdle();
      expect(sOwner.getRun()!.status).toBe("ready_to_apply");
      // Viewer refreshes automatically on hydrate and cannot clobber disk with stale revision:
      expect(sViewer.hydrate(repo)!.status).toBe("ready_to_apply");
      expect(() => saveActiveRun(staleCopy)).toThrow(/已阻止旧修订/);
      // Viewer with stale completed cache cannot overwrite Owner's ready_to_apply via startRun:
      expect(() => sViewer.startRun({
        cwd: repo, goal: "Overwrite attempt",
        steps: [{ id: "r", title: "R", goal: "Read", mode: "read" }],
        runtime: { isProjectTrusted: true, settings: DEFAULT_SETTINGS },
      })).toThrow(/有待确认写回的成果/);
      await sOwner.discardRun();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("enforces Batch 2 invariants: N08 shared branch failure propagation, N09 conflict resume/partial/branch1", async () => {
    const repo = initTempGitRepo("rails-v2-batch2-branches-");
    try {
      // N08: shared slow branch failure propagates to failed run & skips downstream consumers:
      const sN08 = new DagScheduler();
      sN08.startRun({
        cwd: repo, goal: "N08 shared branch failure",
        steps: [
          { id: "fast", title: "Fast", goal: "Fast", mode: "read" },
          { id: "slow", title: "Slow", goal: "Slow fails", mode: "read" },
          { id: "pick", title: "Pick", goal: "Pick all", mode: "read", dependsOn: ["fast", "slow"], join: "all" },
          { id: "required", title: "Required", goal: "Needs slow", mode: "write", dependsOn: ["slow"], review: false },
        ],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step }) => {
            if (step.id === "slow") {
              await new Promise((r) => setTimeout(r, 40));
              return { outcome: "error", assistantText: "", error: "slow exploded", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            }
            return { outcome: "done", assistantText: `ok-${step.id}`, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sN08.waitForIdle();
      expect(sN08.getRun()!.status).toBe("failed");
      expect(sN08.getRun()!.steps.find((s) => s.id === "required")!.status).toBe("skipped");
      await sN08.cancelRun();

      // N09: Conflict resolution blocks unresolved markers across resume, blocks single lingering marker, and preserves 2-parent merge when choosing branch 1:
      const sN09 = new DagScheduler();
      let resolveMode: "leave_all" | "leave_tail" | "pick_branch1" = "leave_all";
      const n09Runtime = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, workDir }: any) => {
          if (step.id === "ba") writeFileSync(path.join(workDir, "shared.txt"), "branch-a\n");
          else if (step.id === "bb") writeFileSync(path.join(workDir, "shared.txt"), "branch-b\n");
          else if (step.id === "res") {
            if (resolveMode === "leave_tail") writeFileSync(path.join(workDir, "shared.txt"), "branch-a\n>>>>>>> bb\n");
            else if (resolveMode === "pick_branch1") writeFileSync(path.join(workDir, "shared.txt"), "branch-a\n");
          }
          return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      sN09.startRun({
        cwd: repo, goal: "N09 conflict",
        steps: [
          { id: "ba", title: "BA", goal: "Write A", mode: "write", review: false },
          { id: "bb", title: "BB", goal: "Write B", mode: "write", review: false },
        ],
        runtime: n09Runtime,
      });
      await sN09.waitForIdle();
      expect(sN09.getRun()!.status).toBe("failed");

      // 1) Initial extend leaves markers -> fails:
      sN09.extendRun([{ id: "res", title: "Resolve", goal: "Resolve conflict", mode: "write", dependsOn: ["ba", "bb"], review: false }], n09Runtime);
      await sN09.waitForIdle();
      expect(sN09.getRun()!.status).toBe("failed");
      expect(sN09.getRun()!.steps.find((s) => s.id === "res")!.error).toContain("冲突标记");

      // 2) Resume still leaving markers -> MUST STILL fail (conflictFiles preserved):
      await sN09.resumeRun(n09Runtime);
      await sN09.waitForIdle();
      expect(sN09.getRun()!.status).toBe("failed");

      // 3) Single lingering >>>>>>> marker -> MUST STILL fail:
      resolveMode = "leave_tail";
      await sN09.resumeRun(n09Runtime);
      await sN09.waitForIdle();
      expect(sN09.getRun()!.status).toBe("failed");

      // 4) Legally choosing branch 1 ("branch-a\n") preserves 2-parent merge commit and applies cleanly:
      resolveMode = "pick_branch1";
      await sN09.resumeRun(n09Runtime);
      await sN09.waitForIdle();
      expect(sN09.getRun()!.status).toBe("ready_to_apply");
      expect(sN09.applyChanges(undefined, approveCurrent(sN09)).ok).toBe(true);
      expect(readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("branch-a\n");
      expect(sN09.undoLastApply(repo).ok).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("enforces Batch 2 invariants: N10 verify rules, N11 ignored/strict-empty/net-zero, N12 content/verdict/excerpt, P2-1/P2-2", async () => {
    const repo = initTempGitRepo("rails-v2-batch2-verify-");
    try {
      const { mkdirSync } = await import("node:fs");
      const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" };

      // N10: Project fastVerifyCommands > 20 fails explicitly (no silent slice), while 2 branches x 3 valid commands (6 combined) pass integration:
      mkdirSync(path.join(repo, ".omp"), { recursive: true });
      writeFileSync(path.join(repo, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { fastVerifyCommands: [...Array.from({ length: 20 }, () => "true"), "exit 17"] } },
      }));
      const projOver = await runFastVerifyChecks({ cwd: repo, configCwd: repo, isProjectTrusted: true, changedFiles: ["README.md"] });
      expect(projOver.ok).toBe(false);
      expect(projOver.failed?.id).toBe("verify-config");
      rmSync(path.join(repo, ".omp", "plugin-overrides.json"), { force: true });

      const sN10 = new DagScheduler();
      sN10.startRun({
        cwd: repo, goal: "N10 combined 6 verify commands",
        steps: [
          { id: "c1", title: "C1", goal: "Write c1", mode: "write", review: false, verify: ["test -f c1.txt", "true #1", "true #2"] },
          { id: "c2", title: "C2", goal: "Write c2", mode: "write", review: false, verify: ["test -f c2.txt", "true #3", "true #4"] },
        ],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            writeFileSync(path.join(workDir, `${step.id}.txt`), "ok\n");
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sN10.waitForIdle();
      expect(sN10.getRun()!.status).toBe("ready_to_apply");
      await sN10.discardRun();

      // N11a: Git-fallback ignored artifact baseline persists across resume (does not silently turn completed on second try):
      writeFileSync(path.join(repo, ".gitignore"), "secret.env\n");
      execFileSync("git", ["add", ".gitignore"], { cwd: repo, env: gitEnv });
      execFileSync("git", ["commit", "-m", "ignore secret"], { cwd: repo, env: gitEnv });
      const prevDisN11 = process.env.OMP_RAILS_DISABLE_OVNFS;
      process.env.OMP_RAILS_DISABLE_OVNFS = "1";
      try {
        const sN11Ig = new DagScheduler();
        const igRuntime = {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
          executeTurn: async ({ workDir }: any) => {
            writeFileSync(path.join(workDir, "secret.env"), "TOKEN=1\n");
            return { outcome: "done" as const, assistantText: "done", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        };
        sN11Ig.startRun({ cwd: repo, goal: "Write ignored", steps: [{ id: "ig", title: "Ig", goal: "Write secret.env", mode: "write", review: false }], runtime: igRuntime });
        await sN11Ig.waitForIdle();
        expect(sN11Ig.getRun()!.status).toBe("failed");
        await sN11Ig.resumeRun(igRuntime);
        await sN11Ig.waitForIdle();
        expect(sN11Ig.getRun()!.status).toBe("failed");
        await sN11Ig.cancelRun();
      } finally {
        if (prevDisN11 === undefined) delete process.env.OMP_RAILS_DISABLE_OVNFS;
        else process.env.OMP_RAILS_DISABLE_OVNFS = prevDisN11;
      }

      // N11b: Strict/acceptance step producing 0 changes still triggers blind review:
      let emptyReviewed = false;
      const sN11Empty = new DagScheduler();
      sN11Empty.startRun({
        cwd: repo, goal: "Create output.csv",
        steps: [{ id: "csv", title: "CSV", goal: "Generate output.csv", mode: "write", acceptance: ["output.csv exists"] }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "strict" },
          executeTurn: async () => ({ outcome: "done", assistantText: "all set", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }),
          reviewStep: async () => {
            emptyReviewed = true;
            return { result: assembleBlindReviewVerdict({ verdict: "fail", summary: "output.csv is missing", findings: [{ title: "missing", detail: "output.csv is missing" }] })!, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sN11Empty.waitForIdle();
      expect(emptyReviewed).toBe(true);
      expect(sN11Empty.getRun()!.status).toBe("failed");
      await sN11Empty.cancelRun();

      // N11c: Two write steps cancelling each other out produce completed (not empty ready_to_apply):
      const sN11Zero = new DagScheduler();
      sN11Zero.startRun({
        cwd: repo, goal: "Net zero changes",
        steps: [
          { id: "z1", title: "Z1", goal: "Modify shared", mode: "write", review: false },
          { id: "z2", title: "Z2", goal: "Revert shared", mode: "write", dependsOn: ["z1"], review: false },
        ],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            writeFileSync(path.join(workDir, "shared.txt"), step.id === "z1" ? "temp\n" : "line1\n");
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sN11Zero.waitForIdle();
      expect(sN11Zero.getRun()!.status).toBe("completed");
      expect(sN11Zero.getRun()!.candidateCommit).toBeUndefined();

      // N12: Empty read-only fails, malformed prose verdict is rejected, and long report offloads with reportPath:
      expect(assembleBlindReviewVerdict("VERDICT: PASS\nFAIL\n- missing file")).toBeNull();
      const sN12Empty = new DagScheduler();
      sN12Empty.startRun({
        cwd: repo, goal: "Empty read",
        steps: [{ id: "er", title: "ER", goal: "Inspect", mode: "read" }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async () => ({ outcome: "done", assistantText: "   ", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }),
        },
      });
      await sN12Empty.waitForIdle();
      expect(sN12Empty.getRun()!.status).toBe("failed");
      await sN12Empty.cancelRun();

      const midReport = `${"x".repeat(1230)} END_SENTINEL_650`;
      const sN12Mid = new DagScheduler();
      sN12Mid.startRun({
        cwd: repo, goal: "Mid-length report",
        steps: [{ id: "mr", title: "MR", goal: "Analyze", mode: "read" }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async () => ({ outcome: "done", assistantText: midReport, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }),
        },
      });
      await sN12Mid.waitForIdle();
      const midRun = sN12Mid.getRun()!;
      expect(midRun.steps[0]!.reportPath).toBeTruthy();
      expect(midRun.summary).toContain(midRun.steps[0]!.reportPath!);
      expect(readFileSync(resolveLocalUriPath(midRun.localArtifactsDir, midRun.steps[0]!.reportPath!)!, "utf8")).toContain("END_SENTINEL_650");

      // P2-2: Guardrailed home-dir write block in strict_coordinator does NOT suggest editing directly in read-only main session:
      const { homedir } = await import("node:os");
      const sStrictNg = new DagScheduler();
      let strictErr = "";
      try {
        sStrictNg.startRun({
          cwd: homedir(), goal: "Edit",
          steps: [{ id: "w", title: "W", goal: "Write", mode: "write" }],
          runtime: { isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, mode: "strict_coordinator" } },
        });
      } catch (err) {
        strictErr = err instanceof Error ? err.message : String(err);
      }
      expect(strictErr).toContain("家目录");
      expect(strictErr).not.toContain("直接在主会话用原生工具修改");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("enforces independent-review root invariants (F1 P0, F2-F3, F6)", async () => {
    const repo = initTempGitRepo("rails-v2-root-inv-a-");
    const outsideDir = mkdtempSync(path.join(tmpdir(), "rails-v2-out-"));
    try {
      const { lstatSync, mkdirSync, symlinkSync } = await import("node:fs");
      const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" };

      // F1 (P0): Replacing symlink a -> realdir with real dir a/a_file.txt then undoing NEVER overwrites human edits in realdir/file.txt:
      mkdirSync(path.join(repo, "realdir"), { recursive: true });
      writeFileSync(path.join(repo, "realdir", "file.txt"), "ORIGINAL_REALDIR\n");
      symlinkSync("realdir", path.join(repo, "a"));
      writeFileSync(path.join(repo, "a:b.txt"), "colon-orig\n");
      writeFileSync(path.join(outsideDir, "secret.txt"), "outside\n");
      execFileSync("git", ["add", "-A"], { cwd: repo, env: gitEnv });
      execFileSync("git", ["commit", "-m", "setup symlink and colon file"], { cwd: repo, env: gitEnv });

      const sF1 = new DagScheduler();
      sF1.startRun({
        cwd: repo, goal: "F1 symlink->dir swap & F6 colon/external symlink undo",
        steps: [{ id: "f1", title: "F1", goal: "Swap symlink", mode: "write", review: false }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            rmSync(path.join(workDir, "a"), { force: true });
            mkdirSync(path.join(workDir, "a"), { recursive: true });
            writeFileSync(path.join(workDir, "a", "file.txt"), "NEW_IN_REAL_A\n");
            writeFileSync(path.join(workDir, "a:b.txt"), "colon-new\n");
            symlinkSync(path.join(outsideDir, "secret.txt"), path.join(workDir, "ext_link"));
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
          reviewStep: async () => ({ result: assembleBlindReviewVerdict({ verdict: "pass", summary: "Verified swap & symlink." })!, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }),
        },
      });
      await sF1.waitForIdle();
      const swapResult = sF1.applyChanges(undefined, approveCurrent(sF1));
      expect(swapResult.error).toBeUndefined();
      expect(swapResult.ok).toBe(true);
      expect(readFileSync(path.join(repo, "a:b.txt"), "utf8")).toBe("colon-new\n");
      expect(lstatSync(path.join(repo, "ext_link")).isSymbolicLink()).toBe(true);

      // Human edits untouched realdir/file.txt AFTER apply:
      writeFileSync(path.join(repo, "realdir", "file.txt"), "IMPORTANT_HUMAN_EDIT\n");
      const undoF1 = sF1.undoLastApply(repo);
      expect(undoF1.ok).toBe(true);
      expect(lstatSync(path.join(repo, "a")).isSymbolicLink()).toBe(true);
      expect(readFileSync(path.join(repo, "realdir", "file.txt"), "utf8")).toBe("IMPORTANT_HUMAN_EDIT\n");
      expect(readFileSync(path.join(repo, "a:b.txt"), "utf8")).toBe("colon-orig\n");
      expect(existsSync(path.join(repo, "ext_link"))).toBe(false);

      // F2: Legacy single-write run without step.verifiedCommitSha cannot bypass fastVerify even after saveActiveRun stamps schemaVersion=2:
      const sF2Seed = new DagScheduler();
      sF2Seed.startRun({
        cwd: repo, goal: "Seed legacy write",
        steps: [{ id: "w", title: "W", goal: "Write f2.txt", mode: "write", review: false }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "f2.txt"), "x\n");
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sF2Seed.waitForIdle();
      const f2Disk = JSON.parse(readFileSync(runStateFilePath(repo), "utf8"));
      delete f2Disk.schemaVersion;
      delete f2Disk.verifiedCandidateCommit;
      delete f2Disk.ownerPid;
      delete f2Disk.steps[0].verifiedCommitSha;
      f2Disk.status = "paused";
      f2Disk.steps.push({ id: "r", title: "R", goal: "Read", mode: "read", dependsOn: ["w"], join: "all", status: "paused", attempt: 0, changedFiles: [], verifyRuns: [], spentUsd: 0 });
      writeFileSync(runStateFilePath(repo), JSON.stringify(f2Disk, null, 2));
      mkdirSync(path.join(repo, ".omp"), { recursive: true });
      writeFileSync(path.join(repo, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-rails": { fastVerifyCommands: ["exit 42"] } } }));
      const sF2 = new DagScheduler();
      sF2.hydrate(repo);
      await sF2.resumeRun({
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
        executeTurn: async () => ({ outcome: "done", assistantText: "read done", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }),
      });
      await sF2.waitForIdle();
      expect(sF2.getRun()!.status).toBe("failed");
      expect(sF2.getRun()!.error).toContain("42");
      rmSync(path.join(repo, ".omp", "plugin-overrides.json"), { force: true });
      await sF2.cancelRun();

      // F3 & F8: extendRun during verifying aborts stale verify and integrates new step cleanly; pauseRun(stepId) during verifying and pauseRun() on failed throw cleanly:
      const sF3 = new DagScheduler();
      let extendedDuringVerify = false;
      let pauseStepBlocked = false;
      const slowPass = "if [ -f x1.txt ] && [ -f x2.txt ]; then sleep 0.3; fi";
      const f3Runtime = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, workDir }: any) => {
          writeFileSync(path.join(workDir, `${step.id}.txt`), "ok\n");
          return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
        onStateChange: (r: any) => {
          if (r.status === "verifying" && !extendedDuringVerify) {
            try { sF3.pauseRun("x1"); } catch { pauseStepBlocked = true; }
            extendedDuringVerify = true;
            sF3.extendRun([{ id: "x3", title: "X3", goal: "Write x3", mode: "write", dependsOn: ["x1", "x2"], review: false }], f3Runtime);
          }
        },
      };
      sF3.startRun({
        cwd: repo, goal: "F3 extend during verifying",
        steps: [
          { id: "x1", title: "X1", goal: "Write x1", mode: "write", verify: [slowPass], review: false },
          { id: "x2", title: "X2", goal: "Write x2", mode: "write", verify: [slowPass], review: false },
        ],
        runtime: f3Runtime,
      });
      await sF3.waitForIdle();
      expect(pauseStepBlocked).toBe(true);
      expect(sF3.getRun()!.status).toBe("ready_to_apply");
      expect(sF3.getRun()!.candidateCommit).toBeTruthy();
      expect(sF3.previewApply(true).preview!.changedFiles).toContain("x3.txt");
      await sF3.discardRun();
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test("enforces independent-review root invariants (F4-F5, F7-F10, F12)", async () => {
    const repo = initTempGitRepo("rails-v2-root-inv-b-");
    try {
      const { mkdirSync } = await import("node:fs");
      const { saveActiveRun } = await import("../../src/runner/run-store.ts");
      const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" };

      // F4a/4b/4c: Delete/modify conflict blocks no-op; retry after branch-1 merge preserves HEAD^2 commitSha; .rst ======= passes cleanly:
      writeFileSync(path.join(repo, "guide.rst"), "Title\n=======\nold\n");
      writeFileSync(path.join(repo, "du.txt"), "orig-du\n");
      execFileSync("git", ["add", "-A"], { cwd: repo, env: gitEnv });
      execFileSync("git", ["commit", "-m", "add rst and du"], { cwd: repo, env: gitEnv });

      const sF4Du = new DagScheduler();
      let duAction: "noop" | "resolve" = "noop";
      const duRuntime = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, workDir }: any) => {
          if (step.id === "d1") rmSync(path.join(workDir, "du.txt"), { force: true });
          else if (step.id === "d2") writeFileSync(path.join(workDir, "du.txt"), "mod-du\n");
          else if (step.id === "dres" && duAction === "resolve") writeFileSync(path.join(workDir, "du.txt"), "resolved-du\n");
          return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      sF4Du.startRun({
        cwd: repo, goal: "DU conflict",
        steps: [
          { id: "d1", title: "D1", goal: "Delete du", mode: "write", review: false },
          { id: "d2", title: "D2", goal: "Mod du", mode: "write", review: false },
        ],
        runtime: duRuntime,
      });
      await sF4Du.waitForIdle();
      expect(sF4Du.getRun()!.status).toBe("failed");
      expect(() => sF4Du.pauseRun()).toThrow(/已处于失败状态/);
      sF4Du.extendRun([{ id: "dres", title: "Resolve DU", goal: "Resolve", mode: "write", dependsOn: ["d1", "d2"], review: false }], duRuntime);
      await sF4Du.waitForIdle();
      expect(sF4Du.getRun()!.status).toBe("failed");
      duAction = "resolve";
      await sF4Du.resumeRun(duRuntime);
      await sF4Du.waitForIdle();
      expect(sF4Du.getRun()!.status).toBe("ready_to_apply");
      await sF4Du.discardRun();

      // F4b & F4c: Retry after transient verify failure preserves branch-1 2-parent merge commitSha & allows .rst =======:
      const sF4Retry = new DagScheduler();
      let verifyCalls = 0;
      const retryRuntime = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, workDir }: any) => {
          if (step.id === "r1") writeFileSync(path.join(workDir, "guide.rst"), "Title\n=======\nfrom-r1\n");
          else if (step.id === "r2") writeFileSync(path.join(workDir, "guide.rst"), "Title\n=======\nfrom-r2\n");
          else if (step.id === "rres") writeFileSync(path.join(workDir, "guide.rst"), "Title\n=======\nfrom-r1\n");
          return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
        verifyStep: async ({ cwd }: any) => {
          if (existsSync(path.join(cwd, "guide.rst")) && readFileSync(path.join(cwd, "guide.rst"), "utf8").includes("from-r1")) {
            verifyCalls += 1;
            if (verifyCalls === 2) return { ok: false, ran: [], failed: { id: "v", command: "test", exitCode: 1, timedOut: false, outputTail: "transient" } };
          }
          return { ok: true, ran: [] };
        },
      };
      sF4Retry.startRun({
        cwd: repo, goal: "F4b/c rst retry",
        steps: [
          { id: "r1", title: "R1", goal: "R1", mode: "write", review: false },
          { id: "r2", title: "R2", goal: "R2", mode: "write", review: false },
        ],
        runtime: retryRuntime,
      });
      await sF4Retry.waitForIdle();
      sF4Retry.extendRun([{ id: "rres", title: "RRes", goal: "Pick r1", mode: "write", dependsOn: ["r1", "r2"], review: false }], retryRuntime);
      await sF4Retry.waitForIdle();
      expect(sF4Retry.getRun()!.status).toBe("ready_to_apply");
      expect(sF4Retry.getRun()!.steps.find((s) => s.id === "rres")!.commitSha).toBeTruthy();
      await sF4Retry.discardRun();

      // F7d: Multi-branch balanced run (2+2=4 files) triggers integrated blind review once:
      const reviewedIds: string[] = [];
      const sF7d = new DagScheduler();
      sF7d.startRun({
        cwd: repo, goal: "F7d integrated review",
        steps: [
          { id: "m1", title: "M1", goal: "Write 2 files", mode: "write" },
          { id: "m2", title: "M2", goal: "Write 2 files", mode: "write" },
        ],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          executeTurn: async ({ step, workDir }) => {
            writeFileSync(path.join(workDir, `${step.id}_1.ts`), "1\n");
            writeFileSync(path.join(workDir, `${step.id}_2.ts`), "2\n");
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
          reviewStep: async ({ step }) => {
            reviewedIds.push(step.id);
            return { result: assembleBlindReviewVerdict({ verdict: "pass", summary: "All 4 files look good." })!, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sF7d.waitForIdle();
      expect(reviewedIds).toEqual(["_integrate"]);
      await sF7d.discardRun();

      // F5: saveActiveRun(replaceExisting: true) refuses to clobber ready_to_apply; F9: malformed JSON & empty-diff unconditional verify fail explicitly:
      const sF5 = new DagScheduler();
      sF5.startRun({
        cwd: repo, goal: "F5 protect",
        steps: [{ id: "p", title: "P", goal: "Write p.txt", mode: "write", review: false }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "p.txt"), "p\n");
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sF5.waitForIdle();
      expect(loadActiveRun(repo)?.status).toBe("ready_to_apply");
      expect(() => saveActiveRun({ ...sF5.getRun()!, runId: "run-other", revision: 0, status: "running" }, { replaceExisting: true })).toThrow(/已阻止并发覆盖/);
      await sF5.discardRun();

      mkdirSync(path.join(repo, ".omp"), { recursive: true });
      writeFileSync(path.join(repo, ".omp", "plugin-overrides.json"), "{ invalid json");
      const badJsonRes = await runFastVerifyChecks({ cwd: repo, configCwd: repo, isProjectTrusted: true, changedFiles: [] });
      expect(badJsonRes.ok).toBe(false);
      expect(badJsonRes.failed?.id).toBe("verify-config");
      writeFileSync(path.join(repo, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-rails": { fastVerifyCommands: ["exit 9"] } } }));
      const emptyDiffRes = await runFastVerifyChecks({ cwd: repo, configCwd: repo, isProjectTrusted: true, changedFiles: [] });
      expect(emptyDiffRes.ok).toBe(false);
      expect(emptyDiffRes.failed?.exitCode).toBe(9);
      rmSync(path.join(repo, ".omp", "plugin-overrides.json"), { force: true });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("enforces Tier 1a polish invariants: G01 integrated review checkpoint pause/resume, G07a/c resume/extend & G08c", async () => {
    const repo = initTempGitRepo("rails-v2-tier1a-");
    try {
      let g01AutoReviews = 0;
      const sG01Auto = new DagScheduler();
      const g01AutoRuntime = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "strict" as const },
        executeTurn: async ({ step, workDir }: any) => {
          writeFileSync(path.join(workDir, `${step.id}.txt`), `${step.id}\n`);
          return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.015 } };
        },
        reviewStep: async ({ step }: any) => {
          g01AutoReviews += 1;
          if (step.id === "_integrate" && g01AutoReviews === 3) {
            return { infraError: true, result: { passed: false, verdict: "独立复核未完成", issues: ["HTTP 503"] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.012 } };
          }
          return { result: assembleBlindReviewVerdict({ verdict: "pass", summary: `${step.id} ok.` })!, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.012 } };
        },
      };
      sG01Auto.startRun({
        cwd: repo, goal: "G01 integrated review pause",
        steps: [
          { id: "p1", title: "P1", goal: "Write p1.txt", mode: "write" },
          { id: "p2", title: "P2", goal: "Write p2.txt", mode: "write" },
        ],
        runtime: g01AutoRuntime,
      });
      await sG01Auto.waitForIdle();
      expect(g01AutoReviews).toBe(3);
      expect(sG01Auto.getRun()!.status).toBe("paused");
      await sG01Auto.resumeRun(g01AutoRuntime);
      await sG01Auto.waitForIdle();
      expect(g01AutoReviews).toBe(4);
      expect(sG01Auto.getRun()!.status).toBe("ready_to_apply");
      await sG01Auto.discardRun();

      // G08c: Integrated blind review receives aggregated acceptance & decisionHistory from passed write steps:
      let capturedIntegrateStep: any = null;
      const sG08c = new DagScheduler();
      const g08cRuntime = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "strict" as const },
        executeTurn: async ({ step, workDir }: any) => {
          if (step.id === "d1" && !step.answer) {
            return { outcome: "needs_decision" as const, assistantText: "", decision: { question: "Use strict format?", options: ["Yes", "No"], askedAt: Date.now() }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          }
          writeFileSync(path.join(workDir, `${step.id}.txt`), `${step.id}\n`);
          return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
        reviewStep: async ({ step }: any) => {
          if (step.id === "_integrate") capturedIntegrateStep = step;
          return { result: assembleBlindReviewVerdict({ verdict: "pass", summary: "ok." })!, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      sG08c.startRun({
        cwd: repo, goal: "G08c aggregate acceptance and decisions",
        steps: [
          { id: "d1", title: "D1", goal: "Write d1", mode: "write", acceptance: ["Keep d1 strict"] },
          { id: "d2", title: "D2", goal: "Write d2", mode: "write", acceptance: ["Keep d2 fast"] },
        ],
        runtime: g08cRuntime,
      });
      await sG08c.waitForIdle();
      await sG08c.answerDecision("d1", "Yes", g08cRuntime);
      await sG08c.waitForIdle();
      expect(sG08c.getRun()!.status).toBe("ready_to_apply");
      expect(capturedIntegrateStep?.acceptance).toEqual(["Keep d1 strict", "Keep d2 fast"]);
      expect(capturedIntegrateStep?.decisionHistory?.length).toBe(1);
      expect(capturedIntegrateStep?.decisionHistory?.[0]?.answer).toBe("Yes");
      await sG08c.discardRun();

      // G07a: resumeRun after failed integrated verify actually re-runs verification & reaches ready_to_apply:
      let g07aCalls = 0;
      const sG07a = new DagScheduler();
      const g07aRuntime = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, workDir }: any) => {
          writeFileSync(path.join(workDir, `${step.id}.txt`), `${step.id}\n`);
          return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
        verifyStep: async ({ changedFiles }: any) => {
          if (changedFiles.length === 2) {
            g07aCalls += 1;
            if (g07aCalls === 1) return { ok: false, ran: [], failed: { id: "v", command: "test", exitCode: 1, timedOut: false, outputTail: "transient fail" } };
          }
          return { ok: true, ran: [{ id: "v", command: "test", exitCode: 0 }] };
        },
      };
      sG07a.startRun({
        cwd: repo, goal: "G07a resume integrated verify",
        steps: [
          { id: "r1", title: "R1", goal: "Write r1", mode: "write", review: false },
          { id: "r2", title: "R2", goal: "Write r2", mode: "write", review: false },
        ],
        runtime: g07aRuntime,
      });
      await sG07a.waitForIdle();
      expect(sG07a.getRun()!.status).toBe("failed");
      await sG07a.resumeRun(g07aRuntime, true);
      await sG07a.waitForIdle();
      expect(g07aCalls).toBe(2);
      expect(sG07a.getRun()!.status).toBe("ready_to_apply");
      await sG07a.discardRun();

      // G07c: Invalid extendRun during verifying does NOT abort in-flight verification:
      let releaseVerify!: () => void;
      let verifyAborted = false;
      const sG07c = new DagScheduler();
      const verifyEntered = new Promise<void>((resolve) => {
        sG07c.startRun({
          cwd: repo, goal: "G07c invalid extend preserves verify",
          steps: [
            { id: "v1", title: "V1", goal: "Write v1", mode: "write", review: false },
            { id: "v2", title: "V2", goal: "Write v2", mode: "write", review: false },
          ],
          runtime: {
            isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
            executeTurn: async ({ step, workDir }) => {
              writeFileSync(path.join(workDir, `${step.id}.txt`), `${step.id}\n`);
              return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
            verifyStep: async ({ changedFiles, signal }) => {
              if (changedFiles.length === 2) {
                signal?.addEventListener("abort", () => { verifyAborted = true; });
                resolve();
                await new Promise<void>((r) => { releaseVerify = r; });
              }
              return { ok: true, ran: [{ id: "v", command: "true", exitCode: 0 }] };
            },
          },
        });
      });
      await verifyEntered;
      expect(() => sG07c.extendRun([{ id: "v1", title: "Dup", goal: "dup", mode: "read" }])).toThrow(/overwrite or case-collide/);
      expect(verifyAborted).toBe(false);
      releaseVerify();
      await sG07c.waitForIdle();
      expect(sG07c.getRun()!.status).toBe("ready_to_apply");
      await sG07c.discardRun();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 30_000);

  test("enforces Tier 1b polish invariants: G04 applying WAL, G05a/c undo, G06b cancel CAS, G09b & G10b", async () => {
    const repo = initTempGitRepo("rails-v2-tier1b-");
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" };
    try {
      const { lstatSync, mkdirSync, readlinkSync, symlinkSync, truncateSync } = await import("node:fs");
      const { listUnrestorableUndoFiles } = await import("../../src/runner/fs-diff.ts");
      const { saveActiveRun } = await import("../../src/runner/run-store.ts");

      // G05a: Undo restores symlink that was replaced by a regular file without EEXIST half-restore:
      symlinkSync("README.md", path.join(repo, "sym_item"));
      execFileSync("git", ["add", "sym_item"], { cwd: repo, env: gitEnv });
      execFileSync("git", ["commit", "-m", "add symlink"], { cwd: repo, env: gitEnv });
      const sG05a = new DagScheduler();
      sG05a.startRun({
        cwd: repo, goal: "G05a symlink replaced by regular file",
        steps: [{ id: "sf", title: "SF", goal: "Replace symlink with file", mode: "write", review: false }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            rmSync(path.join(workDir, "sym_item"), { force: true });
            writeFileSync(path.join(workDir, "sym_item"), "plain-file\n");
            writeFileSync(path.join(workDir, "extra_added.txt"), "extra\n");
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sG05a.waitForIdle();
      expect(sG05a.applyChanges(undefined, approveCurrent(sG05a)).ok).toBe(true);
      expect(lstatSync(path.join(repo, "sym_item")).isFile()).toBe(true);
      expect(existsSync(path.join(repo, "extra_added.txt"))).toBe(true);
      const undoG05a = sG05a.undoLastApply(repo);
      expect(undoG05a.ok).toBe(true);
      expect(existsSync(path.join(repo, "extra_added.txt"))).toBe(false);
      expect(lstatSync(path.join(repo, "sym_item")).isSymbolicLink()).toBe(true);
      expect(readlinkSync(path.join(repo, "sym_item"))).toBe("README.md");

      // G05c: Files > 32 MiB are disclosed as unrestorable pre-confirm even when tracked in git base:
      const bigPath = path.join(repo, "big33.bin");
      writeFileSync(bigPath, "");
      truncateSync(bigPath, 33 * 1024 * 1024);
      execFileSync("git", ["add", "big33.bin"], { cwd: repo, env: gitEnv });
      execFileSync("git", ["commit", "-m", "add 33MB sparse"], { cwd: repo, env: gitEnv });
      const head33 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
      expect(listUnrestorableUndoFiles(repo, ["big33.bin"], head33)).toEqual(["big33.bin"]);
      execFileSync("git", ["rm", "-f", "big33.bin"], { cwd: repo, env: gitEnv });
      execFileSync("git", ["commit", "-m", "rm 33MB"], { cwd: repo, env: gitEnv });

      // G04: Crash mid-apply leaves status='applying' on disk -> blocks replaceExisting, hydrates to apply_failed, and fresh undo cleans to cancelled:
      const sG04 = new DagScheduler();
      sG04.startRun({
        cwd: repo, goal: "G04 WAL applying crash",
        steps: [{ id: "w", title: "W", goal: "Write wal.txt", mode: "write", review: false }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "wal.txt"), "wal\n");
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sG04.waitForIdle();
      expect(sG04.applyChanges(undefined, approveCurrent(sG04)).ok).toBe(true);
      const crashedState = { ...sG04.getRun()!, status: "applying" as const, ownerPid: 999999 };
      writeFileSync(runStateFilePath(repo), JSON.stringify(crashedState));
      expect(() => saveActiveRun({ ...crashedState, runId: "run-new", revision: 0, status: "running" }, { replaceExisting: true })).toThrow(/已阻止并发覆盖/);
      const sG04Crash = new DagScheduler();
      const hydratedCrash = sG04Crash.hydrate(repo)!;
      expect(hydratedCrash.status).toBe("apply_failed");
      const crashApply = sG04Crash.applyChanges(undefined, approveCurrent(sG04Crash));
      expect(crashApply.ok).toBe(false);
      expect(crashApply.error).toContain("上次写回过程中断");
      const sG04FreshUndo = new DagScheduler();
      expect(sG04FreshUndo.undoLastApply(repo).ok).toBe(true);
      expect(existsSync(path.join(repo, "wal.txt"))).toBe(false);
      expect(loadActiveRun(repo)?.status).toBe("cancelled");

      // G06b: cancelRun failing revision CAS during verifying throws StaleRunStateError & does NOT delete worktree on disk:
      let releaseG06bVerify!: () => void;
      const sG06b = new DagScheduler();
      const g06bVerifying = new Promise<void>((resolve) => {
        sG06b.startRun({
          cwd: repo, goal: "G06b cancel CAS before cleanup",
          steps: [
            { id: "k1", title: "K1", goal: "Write k1.txt", mode: "write", review: false },
            { id: "k2", title: "K2", goal: "Write k2.txt", mode: "write", review: false },
          ],
          runtime: {
            isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
            executeTurn: async ({ step, workDir }) => {
              writeFileSync(path.join(workDir, `${step.id}.txt`), `${step.id}\n`);
              return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
            verifyStep: async ({ changedFiles }) => {
              if (changedFiles.length === 2) {
                resolve();
                await new Promise<void>((r) => { releaseG06bVerify = r; });
              }
              return { ok: true, ran: [{ id: "v", command: "true", exitCode: 0 }] };
            },
          },
        });
      });
      await g06bVerifying;
      const g06bWtPath = sG06b.getRun()!.steps[0]!.worktreePath!;
      expect(existsSync(g06bWtPath)).toBe(true);
      const cancelPromise = sG06b.cancelRun();
      const diskRun = loadActiveRun(repo)!;
      writeFileSync(runStateFilePath(repo), JSON.stringify({ ...diskRun, revision: (diskRun.revision ?? 0) + 5, ownerPid: 999999 }));
      releaseG06bVerify();
      let cancelThrew = false;
      try { await cancelPromise; } catch { cancelThrew = true; }
      expect(cancelThrew).toBe(true);
      expect(existsSync(g06bWtPath)).toBe(true);
      const sG06bClean = new DagScheduler();
      sG06bClean.hydrate(repo);
      await sG06bClean.cancelRun();

      // G09b: verify-config error is immediately fatal in strict mode (does not waste 4 LLM turns):
      mkdirSync(path.join(repo, ".omp"), { recursive: true });
      writeFileSync(path.join(repo, ".omp", "plugin-overrides.json"), "{ invalid json");
      let g09bTurns = 0;
      const sG09b = new DagScheduler();
      sG09b.startRun({
        cwd: repo, goal: "G09b verify-config fatal",
        steps: [{ id: "cfg", title: "CFG", goal: "Write cfg.txt", mode: "write", review: false }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "strict" },
          executeTurn: async ({ workDir }) => {
            g09bTurns += 1;
            writeFileSync(path.join(workDir, "cfg.txt"), "x\n");
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sG09b.waitForIdle();
      expect(g09bTurns).toBe(1);
      expect(sG09b.getRun()!.status).toBe("failed");
      rmSync(path.join(repo, ".omp", "plugin-overrides.json"), { force: true });
      await sG09b.discardRun();

      // G10b: Blind review verdict rejects invalid strings and keeps valid structured verdicts:
      expect(assembleBlindReviewVerdict("VERDICT: PASS\nFAIL: missing file")).toBeNull();
      expect(assembleBlindReviewVerdict({ verdict: "pass", summary: "FAIL-safe behavior preserved." })!.passed).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("enforces generic deliverable blind review & auto-repair loop for read/action steps (facts, numbers, logic, format & explicit verify)", async () => {
    const nonGitDir = mkdtempSync(path.join(tmpdir(), "rails-v2-deliverable-review-"));
    try {
      writeFileSync(path.join(nonGitDir, "source.txt"), "ID=EM8249536\n");

      // shouldTriggerBlindReview covers read/action when acceptance, review:true, or strict (unless review:false):
      const baseRead: any = { id: "r", title: "R", goal: "Check numbers", mode: "read", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 };
      const baseAction: any = { ...baseRead, id: "a", mode: "action" };
      expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "balanced" }, step: baseRead, changedFiles: [] })).toBe(false);
      expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "balanced" }, step: { ...baseAction, acceptance: ["English only"] }, changedFiles: [] })).toBe(true);
      expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, step: { ...baseRead, review: true }, changedFiles: [] })).toBe(true);
      expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "strict" }, step: baseRead, changedFiles: [] })).toBe(true);
      expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "strict" }, step: { ...baseRead, review: false }, changedFiles: [] })).toBe(true);
      expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "balanced" }, step: { ...baseRead, acceptance: ["Must cite"], review: false }, changedFiles: [] })).toBe(false);
      const baseWrite: any = { ...baseRead, id: "w", mode: "write", acceptance: ["Export refreshToken()"] };
      expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "balanced" }, step: baseWrite, changedFiles: ["src/a.ts"] })).toBe(true);
      expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, step: baseWrite, changedFiles: ["src/a.ts", "src/b.ts"] })).toBe(true);

      // buildBlindReviewGoal includes Worker deliverable/report (with reportPath note if >8000 chars) and omits Diff patch for non-write:
      const longOut = "A".repeat(8_200);
      const goalPrompt = buildBlindReviewGoal({
        step: { goal: "Verify ID", mode: "action", acceptance: ["Match MRZ"] },
        workerOutput: longOut,
        reportPath: "/tmp/report.md",
        verifyRuns: [],
      });
      expect(goalPrompt).toContain("Worker deliverable / report:");
      expect(goalPrompt).toContain("factual & numerical accuracy");
      expect(goalPrompt).toContain("/tmp/report.md");
      expect(goalPrompt).not.toContain("Diff patch:");

      // honymoon #7 style: action step fails format acceptance on attempt 1 -> blind review rejects -> auto-repairs on attempt 2 -> PASS:
      const capturedOutputs: string[] = [];
      let actAttempts = 0;
      const sAct = new DagScheduler();
      sAct.startRun({
        cwd: nonGitDir, goal: "Fill address in English/Pinyin",
        steps: [{ id: "form", title: "Fill Form", goal: "Enter address", mode: "action", acceptance: ["Address must be English/Pinyin, no Chinese"] }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          executeTurn: async ({ repairFeedback }) => {
            actAttempts += 1;
            if (actAttempts === 1) {
              return { outcome: "done", assistantText: "Filled Street=金禾新苑24栋1003, City=上海市", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.01 } };
            }
            expect(repairFeedback).toContain("English/Pinyin");
            return { outcome: "done", assistantText: "Filled Street=Room 1003 Building 24 Jinhe Xinyuan, City=Shanghai", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.01 } };
          },
          reviewStep: async ({ workerOutput }) => {
            capturedOutputs.push(workerOutput ?? "");
            const hasChinese = /[\u4e00-\u9fff]/.test(workerOutput ?? "");
            return {
              result: hasChinese
                ? assembleBlindReviewVerdict({ verdict: "fail", summary: "Address contains Chinese; acceptance requires English/Pinyin." })!
                : assembleBlindReviewVerdict({ verdict: "pass", summary: "Address matches English/Pinyin acceptance." })!,
              usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.01 },
            };
          },
        },
      });
      await sAct.waitForIdle();
      expect(actAttempts).toBe(2);
      expect(capturedOutputs.length).toBe(2);
      expect(sAct.getRun()!.status).toBe("completed");
      expect(sAct.getRun()!.steps[0]!.reviewResult?.passed).toBe(true);

      // honymoon #3 style: action step with explicit verify + numerical mismatch caught by blind review & corrected on attempt 2 (R7: read forbids shell verify):
      let readAttempts = 0;
      const sRead = new DagScheduler();
      sRead.startRun({
        cwd: nonGitDir, goal: "Extract ID accurately",
        steps: [{ id: "audit", title: "Extract ID", goal: "Read source.txt ID", mode: "action", acceptance: ["ID matches source.txt"], verify: ["test -s source.txt"] }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          executeTurn: async () => {
            readAttempts += 1;
            const id = readAttempts === 1 ? "EM6249536" : "EM8249536";
            return { outcome: "done", assistantText: `Extracted ID: ${id}`, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
          reviewStep: async ({ workerOutput }) => ({
            result: (workerOutput ?? "").includes("EM8249536")
              ? assembleBlindReviewVerdict({ verdict: "pass", summary: "Matches source.txt." })!
              : assembleBlindReviewVerdict({ verdict: "fail", summary: "Misread digit: expected EM8249536." })!,
            usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
          }),
        },
      });
      await sRead.waitForIdle();
      expect(readAttempts).toBe(2);
      expect(sRead.getRun()!.status).toBe("completed");
      expect(sRead.getRun()!.steps[0]!.verifyRuns.length).toBe(1);
      expect(sRead.getRun()!.steps[0]!.verifyRuns[0]!.exitCode).toBe(0);
    } finally {
      rmSync(nonGitDir, { recursive: true, force: true });
    }
  });

  test("enforces progressive L1/L2 deliverable handoff, read need_decision, @vision routing & three-state blind review", async () => {
    // 1. Three-state verdict assembly (pass/fail + optional unverified):
    const passWithUnv = assembleBlindReviewVerdict({
      verdict: "pass",
      summary: "Objective checks pass.",
      unverified: ["Lighting mood requires human visual sign-off", "Color grading subjective"],
    })!;
    expect(passWithUnv.passed).toBe(true);
    expect(passWithUnv.issues).toEqual([]);
    expect(passWithUnv.unverified).toEqual([
      "Lighting mood requires human visual sign-off",
      "Color grading subjective",
    ]);

    const failWithInlineUnv = assembleBlindReviewVerdict({
      verdict: "fail",
      summary: "Missing citation",
      findings: [{ title: "citation", detail: "Missing citation" }],
      unverified: ["Camera framing needs human check"],
    })!;
    expect(failWithInlineUnv.passed).toBe(false);
    expect(failWithInlineUnv.issues).toEqual(["citation: Missing citation"]);
    expect(failWithInlineUnv.unverified).toEqual(["Camera framing needs human check"]);

    // 2. Multimodal @vision auto-routing using OMP model.input schema:
    const textOnlyModel = { provider: "p", id: "text-only", input: ["text"] };
    const visionModel = { provider: "p", id: "vision-pro", input: ["text", "image"] };
    const routed = selectBlindReviewModelSpec({
      ompSettings: {
        getModelRole: (role: string) => (role === "vision" ? "p/vision-pro" : "p/text-only"),
      },
      hostCtx: {
        model: textOnlyModel,
        modelRegistry: { getAll: () => [textOnlyModel, visionModel] },
      },
      settings: { ...DEFAULT_SETTINGS, brainModel: "@slow" },
      hasVisualArtifacts: true,
    });
    expect(routed).toEqual({ modelSpec: "@vision", visionCapable: true });

    const noVisionAvailable = selectBlindReviewModelSpec({
      ompSettings: { getModelRole: () => undefined },
      hostCtx: {
        model: textOnlyModel,
        modelRegistry: { getAll: () => [textOnlyModel] },
      },
      settings: DEFAULT_SETTINGS,
      hasVisualArtifacts: true,
    });
    expect(noVisionAvailable).toEqual({ visionCapable: false });

    const alreadyMultimodal = selectBlindReviewModelSpec({
      hostCtx: {
        model: visionModel,
        modelRegistry: { getAll: () => [visionModel] },
      },
      settings: DEFAULT_SETTINGS,
      hasVisualArtifacts: true,
    });
    expect(alreadyMultimodal).toEqual({ visionCapable: true });

    // 3. Blind review prompt: autonomous rubric derivation, dynamic inline vs range pointer & visual capability branch:
    const inlineGoal = buildBlindReviewGoal({
      step: { goal: "Render hero preview", mode: "write" },
      workerOutput: "X".repeat(8_200),
      reportPath: "local://rails/r1/hero.md",
      artifacts: { visual: ["renders/preview.png"], media3d: ["assets/hero.glb"] },
      verifyRuns: [],
      visionCapable: false,
    });
    expect(inlineGoal).toContain("X".repeat(8_200));
    expect(inlineGoal).toContain("Saved verbatim at local://rails/r1/hero.md.");
    expect(inlineGoal).not.toContain("…(truncated)");

    const noVisionGoal = buildBlindReviewGoal({
      step: { goal: "Render hero preview", mode: "write" },
      workerOutput: "X".repeat(8_200),
      reportPath: "local://rails/r1/hero.md",
      artifacts: { visual: ["renders/preview.png"], media3d: ["assets/hero.glb"] },
      verifyRuns: [],
      visionCapable: false,
      inlineBudget: 4_000,
    });
    expect(noVisionGoal).toContain("Autonomous rubric derivation");
    expect(noVisionGoal).toContain("exceeds single-prompt inline budget");
    expect(noVisionGoal).toContain(":start-end");
    expect(noVisionGoal).not.toContain("XXXX");
    expect(noVisionGoal).toContain("lacks image input capability");
    expect(noVisionGoal).toContain("assets/hero.glb");

    const visionGoal = buildBlindReviewGoal({
      step: { goal: "Render hero preview", mode: "write" },
      workerOutput: "Preview rendered.",
      artifacts: { visual: ["renders/preview.png"] },
      verifyRuns: [],
      visionCapable: true,
    });
    expect(visionGoal).toContain("Visual artifacts to inspect directly via `read`");
    expect(visionGoal).not.toContain("lacks image input capability");

    // 4. Read step allows need_decision when allowDecision=true:
    let activeReadTools: string[] = [];
    await applyChildToolScope(
      {
        getActiveToolNames: () => ["read", "grep", "bash", "need_decision"],
        setActiveToolsByName: async (names: string[]) => { activeReadTools = names; },
      },
      { pi: { isReadOnlyAgent: ({ tools }: { tools: string[] }) => tools.every((t) => t === "read" || t === "grep") } },
      "read",
      null,
      true,
    );
    expect(activeReadTools).toEqual(["read", "grep", "need_decision"]);

    // 5. End-to-end DagScheduler: read need_decision -> long Markdown report with TOC + visual/3D artifacts -> L1 upstream handoff -> three-state review persisted:
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-prog-handoff-"));
    try {
      mkdirSync(path.join(dir, "renders"), { recursive: true });
      mkdirSync(path.join(dir, "assets"), { recursive: true });
      writeFileSync(path.join(dir, "renders", "preview.png"), "png-bytes");
      writeFileSync(path.join(dir, "assets", "chair.glb"), "glTF\0");

      let capturedUpstreamPrompt = "";
      let capturedReviewArtifacts: any;
      const scheduler = new DagScheduler();
      const runtime = {
        isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const },
        executeTurn: async ({ step, upstreamSummaries }: any) => {
          if (step.id === "s1") {
            if (!step.answer) {
              return {
                outcome: "needs_decision" as const,
                assistantText: "",
                decision: { question: "Warm or cool palette?", options: ["Warm", "Cool"], askedAt: Date.now() },
                usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
              };
            }
            const longReport = [
              "# Scene Summary",
              `Applied ${step.answer} lighting palette across all foreground props. ${"Details ".repeat(110)}`,
              "## Visual Preview",
              `Preview image at \`renders/preview.png\` and source mesh \`assets/chair.glb\`. ${"More notes ".repeat(45)}`,
            ].join("\n");
            return { outcome: "done" as const, assistantText: longReport, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          }
          capturedUpstreamPrompt = buildStepUserPrompt({ step, upstreamSummaries });
          return { outcome: "done" as const, assistantText: "Synthesized preview report.", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
        reviewStep: async ({ artifacts }: any) => {
          capturedReviewArtifacts = artifacts;
          return {
            result: assembleBlindReviewVerdict({
              verdict: "pass",
              summary: "Objective checks pass.",
              unverified: ["Aesthetic warmth requires human visual check"],
            })!,
            usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
          };
        },
      };

      scheduler.startRun({
        cwd: dir,
        goal: "Review 3D preview",
        steps: [
          { id: "s1", title: "Inspect Assets", goal: "Audit scene assets", mode: "read" },
          { id: "s2", title: "Synthesize", goal: "Summarize scene", mode: "read", dependsOn: ["s1"], review: true },
        ],
        runtime,
      });
      await scheduler.waitForIdle();
      expect(scheduler.getRun()!.status).toBe("waiting_decision");
      expect(scheduler.getRun()!.steps[0]!.decision?.question).toBe("Warm or cool palette?");

      await scheduler.answerDecision("s1", "Warm", runtime);
      await scheduler.waitForIdle();
      const finished = scheduler.getRun()!;
      expect(finished.status).toBe("completed");
      expect(finished.steps[0]!.reportPath?.startsWith("local://rails/")).toBe(true);
      expect(finished.steps[0]!.artifacts).toEqual({ visual: ["renders/preview.png"], media3d: ["assets/chair.glb"] });
      expect(capturedUpstreamPrompt).toContain("progressively `read` cited full reports/sections or visual artifacts");
      expect(capturedUpstreamPrompt).toContain(":start-end");
      expect(capturedUpstreamPrompt).toContain("renders/preview.png");
      expect(capturedUpstreamPrompt).toContain("assets/chair.glb");
      expect(finished.steps[1]!.reviewResult?.passed).toBe(true);
      expect(finished.steps[1]!.reviewResult?.unverified).toEqual(["Aesthetic warmth requires human visual check"]);
      expect(capturedReviewArtifacts).toBeUndefined();

      const reloaded = loadActiveRun(dir)!;
      expect(reloaded.steps[0]!.reportPath?.startsWith("local://rails/")).toBe(true);
      expect(reloaded.steps[0]!.artifacts?.visual).toEqual(["renders/preview.png"]);
      expect(reloaded.steps[1]!.reviewResult?.unverified).toEqual(["Aesthetic warmth requires human visual check"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces 3597ee3 audit fixes: P0-3 deterministic vision UNVERIFIED & integrated unverified, P1-1..P1-10 & P2-1/P2-4/P2-5", async () => {
    // P1-9: assembleBlindReviewVerdict trims unverified items and separates findings:
    expect(assembleBlindReviewVerdict({ verdict: "pass", summary: "一切正常。" })!.passed).toBe(true);
    expect(assembleBlindReviewVerdict({ verdict: "pass", summary: "一切正常。", unverified: ["  ", ""] })!.unverified).toBeUndefined();
    const proseUnv = assembleBlindReviewVerdict({ verdict: "pass", summary: "OK.", unverified: ["Visual lighting needs human check"] })!;
    expect(proseUnv.unverified).toEqual(["Visual lighting needs human check"]);
    const resetAfterUnv = assembleBlindReviewVerdict({
      verdict: "fail",
      summary: "Broken link",
      unverified: ["Aesthetic look"],
      findings: [{ title: "README.md", detail: "Broken link in README.md" }],
    })!;
    expect(resetAfterUnv.passed).toBe(false);
    expect(resetAfterUnv.unverified).toEqual(["Aesthetic look"]);
    expect(resetAfterUnv.issues).toEqual(["README.md: Broken link in README.md"]);

    // P1-6: action mode strips & blocks ast_edit:
    let actionTools: string[] = [];
    await applyChildToolScope(
      {
        getActiveToolNames: () => ["read", "bash", "eval", "ast_edit", "write", "need_decision"],
        setActiveToolsByName: async (names: string[]) => { actionTools = names; },
      },
      {},
      "action",
      null,
      true,
    );
    expect(actionTools).not.toContain("ast_edit");
    expect(actionTools).not.toContain("write");
    expect(actionTools).toContain("eval");

    // P0-3 & P1-10: runBlindReview deterministically enforces UNVERIFIED when text-only reviewer.md has no @vision fallback:
    const revDir = mkdtempSync(path.join(tmpdir(), "rails-v2-vision-enforced-"));
    try {
      const textOnlyModel = { provider: "p", id: "text-only", input: ["text"] };
      const multiModel = { provider: "p", id: "multi", input: ["text", "image"] };
      let capturedReviewModel: any;
      const fakePi = {
        pi: {
          discoverAgents: async () => ({ agents: [{ name: "reviewer", source: "project", model: "p/text-only" }] }),
          settings: { getModelRole: () => undefined },
          createAgentSession: async (opts: any) => {
            capturedReviewModel = opts.model;
            return {
              session: {
                messages: [
                  { role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "Text checks passed." } } },
                  { role: "assistant", content: "Yielded." },
                ],
                subscribe: () => () => undefined,
                prompt: async () => undefined,
                abort: async () => undefined,
                dispose: async () => undefined,
              },
            };
          },
        },
      };
      const stepObj: any = { id: "r", title: "Render", goal: "Render shot", mode: "write", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 };
      const br = await runBlindReview({
        pi: fakePi,
        hostCtx: { model: multiModel, modelRegistry: { getAll: () => [multiModel, textOnlyModel] } },
        settings: DEFAULT_SETTINGS,
        step: stepObj,
        workDir: revDir,
        repoRoot: revDir,
        isProjectTrusted: true,
        artifacts: { visual: ["renders/shot.png"] },
        verifyRuns: [],
      });
      expect(capturedReviewModel).toEqual(textOnlyModel);
      expect(br.result.passed).toBe(true);
      expect(br.result.unverified?.some((u) => u.includes("renders/shot.png"))).toBe(true);
    } finally {
      rmSync(revDir, { recursive: true, force: true });
    }

    // P1-2: launcher.launch failure in multi-step DAG fails cleanly instead of deadlocking in running:
    const deadDir = mkdtempSync(path.join(tmpdir(), "rails-v2-p12-"));
    try {
      const sDead = new DagScheduler();
      sDead.startRun({
        cwd: deadDir,
        goal: "Launch failure",
        steps: [
          { id: "a", title: "A", goal: "A", mode: "read" },
          { id: "b", title: "B", goal: "B", mode: "read", dependsOn: ["a"] },
        ],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          launcher: { launch: async () => { throw new Error("Agent Hub unavailable"); } },
        },
      });
      await sDead.waitForIdle();
      expect(sDead.getRun()!.status).toBe("failed");
      expect(sDead.getRun()!.steps[0]!.status).toBe("failed");
      expect(sDead.getRun()!.steps[1]!.status).toBe("skipped");
    } finally {
      rmSync(deadDir, { recursive: true, force: true });
    }

    // P1-3 & P2-1 (needsCandidateVerificationOrRebuild): parallel waiting_decision + passed sibling does NOT report still running:
    const mockWaitRun: any = {
      runId: "r-p13", cwd: "/tmp", goal: "Parallel", isGitRepo: true, status: "waiting_decision",
      steps: [
        { id: "p1", title: "P1", goal: "P1", mode: "read", dependsOn: [], join: "all", status: "waiting_decision", decision: { question: "Pick style?", askedAt: 1 }, attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        { id: "p2", title: "P2", goal: "P2", mode: "write", dependsOn: [], join: "all", status: "passed", commitSha: "abc123", attempt: 1, changedFiles: ["a.txt"], verifyRuns: [], spentUsd: 0 },
        { id: "join", title: "Join", goal: "Join", mode: "read", dependsOn: ["p1", "p2"], join: "all", status: "pending", attempt: 0, changedFiles: [], verifyRuns: [], spentUsd: 0 },
      ],
      spentUsd: 0, maxCostUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
    };
    const laneMsg = formatStepLaneDelivery(mockWaitRun, mockWaitRun.steps[1]);
    expect(laneMsg).not.toContain("其余分支仍在后台运行");
    expect(laneMsg).toContain("Pick style?");
    expect(needsCandidateVerificationOrRebuild(mockWaitRun)).toBe(false);

    // P1-4: Stale reportPath/reportToc/artifacts from failed attempt 1 do NOT leak into attempt 2:
    const retryDir = mkdtempSync(path.join(tmpdir(), "rails-v2-p14-"));
    try {
      mkdirSync(path.join(retryDir, "renders"), { recursive: true });
      writeFileSync(path.join(retryDir, "renders", "old.png"), "png");
      let attemptN = 0;
      const seenReviewMeta: Array<{ reportPath?: string; artifacts?: any }> = [];
      const sRetry = new DagScheduler();
      sRetry.startRun({
        cwd: retryDir,
        goal: "Retry clean state",
        steps: [{ id: "step", title: "Step", goal: "Produce clean answer", mode: "read", review: true }],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          executeTurn: async () => {
            attemptN += 1;
            if (attemptN === 1) {
              return { outcome: "done", assistantText: `# Bad Attempt\nSee \`renders/old.png\`.\n${"x".repeat(8_200)}`, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            }
            return { outcome: "done", assistantText: "Clean concise text answer.", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
          reviewStep: async ({ reportPath, artifacts }) => {
            seenReviewMeta.push({ reportPath, artifacts });
            return {
              result: attemptN === 1
                ? assembleBlindReviewVerdict({ verdict: "fail", summary: "Too noisy" })!
                : assembleBlindReviewVerdict({ verdict: "pass", summary: "Clean." })!,
              usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
            };
          },
        },
      });
      await sRetry.waitForIdle();
      expect(seenReviewMeta[0]!.reportPath).toBeTruthy();
      expect(seenReviewMeta[0]!.artifacts?.visual).toEqual(["renders/old.png"]);
      expect(seenReviewMeta[1]!.reportPath).toBeUndefined();
      expect(seenReviewMeta[1]!.artifacts).toBeUndefined();
      expect(sRetry.getRun()!.steps[0]!.reportPath).toBeUndefined();
      expect(sRetry.getRun()!.steps[0]!.artifacts).toBeUndefined();
    } finally {
      rmSync(retryDir, { recursive: true, force: true });
    }

    // P1-1, P0-3 (integrated unverified), P1-8 (worktree preview path), P2-1 (extend on failed) & P2-4 (first_pass shared sibling) in real Git repo:
    const repo = initTempGitRepo("rails-v2-p11-git-");
    try {
      const sGit = new DagScheduler();
      let actionWorkDir = "";
      let write2WorkDir = "";
      sGit.startRun({
        cwd: repo,
        goal: "Write then action preview then integrated review",
        steps: [
          { id: "w1", title: "W1", goal: "Write f1", mode: "write", review: false },
          { id: "w2", title: "W2", goal: "Write preview", mode: "write", dependsOn: ["w1"], review: false },
          { id: "act", title: "Preview Action", goal: "Run browser cache", mode: "action", dependsOn: ["w2"], review: false },
        ],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "strict" },
          executeTurn: async ({ step, workDir }) => {
            if (step.id === "w1") {
              writeFileSync(path.join(workDir, "f1.txt"), "one\n");
              return { outcome: "done", assistantText: "Wrote f1.txt", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            }
            if (step.id === "w2") {
              write2WorkDir = workDir;
              mkdirSync(path.join(workDir, "renders"), { recursive: true });
              writeFileSync(path.join(workDir, "renders", "shot.png"), "png");
              return { outcome: "done", assistantText: "Wrote renders/shot.png", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            }
            actionWorkDir = workDir;
            writeFileSync(path.join(workDir, "runtime-cache.tmp"), "dirty-cache");
            return { outcome: "done", assistantText: "Preview inspected.", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
          reviewStep: async ({ step }) => ({
            result: step.id === "_integrate"
              ? assembleBlindReviewVerdict({ verdict: "pass", summary: "Integrated ok.", unverified: ["Visual framing of renders/shot.png needs human check"] })!
              : assembleBlindReviewVerdict({ verdict: "pass", summary: "Step ok." })!,
            usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
          }),
        },
      });
      await sGit.waitForIdle();
      const ready = sGit.getRun()!;
      expect(ready.status).toBe("ready_to_apply");
      expect(actionWorkDir).not.toBe(write2WorkDir);
      expect(ready.integratedReview?.unverified).toEqual(["Visual framing of renders/shot.png needs human check"]);
      const delivery = formatDeliveryReport(ready);
      expect(delivery).toContain("集成复核待人工目检/未核验项：Visual framing of renders/shot.png needs human check");
      const disp = resolveDisplayArtifactPaths(ready, ready.steps[1]!, ["renders/shot.png"]);
      expect(disp[0]).toContain(path.join(ready.localArtifactsDir!, "rails", ready.runId, `preview-${ready.candidateCommit!.slice(0, 12)}`, "renders", "shot.png"));
      await sGit.discardRun();

      // R1: Unrelated extendRun on a failed run MUST NOT erase the required failed step into ready_to_apply:
      const sExtFail = new DagScheduler();
      const extRt = {
        isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, workDir }: any) => {
          if (step.id === "draft") {
            writeFileSync(path.join(workDir, "draft.txt"), "draft\n");
            return { outcome: "done" as const, assistantText: "Drafted.", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          }
          if (step.id === "qa") return { outcome: "done" as const, assistantText: "Bad draft.", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          return { outcome: "done" as const, assistantText: "Listed dir.", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
        reviewStep: async () => ({ result: assembleBlindReviewVerdict({ verdict: "fail", summary: "Missing evidence" })!, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }),
      };
      sExtFail.startRun({
        cwd: repo, goal: "Draft with required QA",
        steps: [
          { id: "draft", title: "Draft", goal: "Write draft.txt", mode: "write", review: false },
          { id: "qa", title: "QA", goal: "Verify draft", mode: "read", dependsOn: ["draft"], review: true },
        ],
        runtime: extRt,
      });
      await sExtFail.waitForIdle();
      expect(sExtFail.getRun()!.status).toBe("failed");
      sExtFail.extendRun([{ id: "other", title: "Other", goal: "List files", mode: "read" }], extRt);
      await sExtFail.waitForIdle();
      expect(sExtFail.getRun()!.status).toBe("failed");
      await sExtFail.discardRun();

      // R5: Single-step cancelRun on a discarded (cancelled) run or already-passed step MUST throw and NEVER reopen candidate:
      await expect(sExtFail.cancelRun("draft")).rejects.toThrow(/终态/);
      expect(sExtFail.getRun()!.status).toBe("cancelled");

      // R4, R8 (unread visual), R9 (FAIL：no-space), R10 (report offload fail), R11 (missing discoverAgents / zero tool match) & Sec 2 handoff:
      const staleRes = classifyTurnOutcome([
        { role: "assistant", stopReason: "toolUse", content: "VERDICT: PASS" },
        { role: "toolResult", isError: true, content: "not found" },
        { role: "assistant", stopReason: "stop", content: [] },
      ], { externalAborted: false });
      expect(staleRes.assistantText).toBe("");
      expect(assembleBlindReviewVerdict(staleRes.assistantText)).toBeNull();

      expect(assembleBlindReviewVerdict("VERDICT：PASS\nFAIL：缺少报价")).toBeNull();
      expect(assembleBlindReviewVerdict({ verdict: "pass", summary: "FAIL-safe ok." })!.passed).toBe(true);

      // R11: Missing discoverAgents with explicit step.agent errors cleanly; zero-matching agentSpec.tools throws instead of widening:
      const noDiscRes = await executeStepTurn({
        pi: { pi: {} }, hostCtx: {}, settings: DEFAULT_SETTINGS,
        step: { id: "a", title: "A", goal: "G", mode: "read", agent: "specialist", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        workDir: repo, repoRoot: repo, isProjectTrusted: true, upstreamSummaries: [],
      });
      expect(noDiscRes.outcome).toBe("error");
      expect(noDiscRes.error).toContain("discoverAgents");
      await expect(applyChildToolScope(
        { getActiveToolNames: () => ["read", "bash", "eval"], setActiveToolsByName: async () => undefined },
        {}, "action", { name: "narrow", tools: ["nonexistent_tool"] }, true,
      )).rejects.toThrow(/拒绝静默回退/);

      // R8: Multimodal blind review that never called `read` on a visual artifact deterministically marks it UNVERIFIED:
      const multiModel = { provider: "p", id: "vision", input: ["text", "image"] };
      const unreadRev = await runBlindReview({
        pi: {
          pi: {
            createAgentSession: async () => ({
              session: { messages: [{ role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "Looks good." } } }, { role: "assistant", content: "Yielded." }], subscribe: () => () => undefined, prompt: async () => undefined, abort: async () => undefined, dispose: async () => undefined },
            }),
          },
        },
        hostCtx: { model: multiModel, modelRegistry: { getAll: () => [multiModel] } },
        settings: DEFAULT_SETTINGS,
        step: { id: "v", title: "V", goal: "Draw circle", mode: "write", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        workDir: repo, repoRoot: repo, isProjectTrusted: true,
        artifacts: { visual: ["plot.svg"] }, verifyRuns: [],
      });
      expect(unreadRev.result.passed).toBe(true);
      expect(unreadRev.result.unverified?.some((u) => u.includes("plot.svg") && u.includes("未实际 read"))).toBe(true);

      // R10: Long report offload failure (localRoot/rails blocked by regular file) fails step cleanly instead of silent truncation:
      const blockDir = mkdtempSync(path.join(tmpdir(), "rails-v2-r10-"));
      const blockLocalRoot = resolveHostLocalRoot(undefined, blockDir);
      try {
        mkdirSync(blockLocalRoot, { recursive: true });
        writeFileSync(path.join(blockLocalRoot, "rails"), "file-blocking-dir");
        const sR10 = new DagScheduler();
        sR10.startRun({
          cwd: blockDir, goal: "Long report", steps: [{ id: "long", title: "Long", goal: "Write long", mode: "read" }],
          runtime: {
            isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
            executeTurn: async () => ({ outcome: "done", assistantText: `# Start\n${"Paragraph content line. ".repeat(60)}\nFINAL_TAIL_MARKER`, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }),
          },
        });
        await sR10.waitForIdle();
        expect(sR10.getRun()!.status).toBe("failed");
        expect(sR10.getRun()!.steps[0]!.error).toContain("完整报告持久化失败");
      } finally {
        rmSync(blockLocalRoot, { recursive: true, force: true });
        rmSync(blockDir, { recursive: true, force: true });
      }

      // Section 2: Downstream blind review receives runGoal, runContext, upstream summary, upstream unverified & upstream decisionHistory:
      let capturedReviewGoal = "";
      const sSec2 = new DagScheduler();
      sSec2.startRun({
        cwd: repo, goal: "OVERALL_GOAL_MARK", context: "SHARED_CONSTRAINT_MARK",
        steps: [
          { id: "a", title: "A", goal: "Extract FACT_X", mode: "read", review: true },
          { id: "b", title: "B", goal: "Synthesize total", mode: "read", dependsOn: ["a"], review: true },
        ],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          executeTurn: async ({ step }) => ({
            outcome: "done", assistantText: step.id === "a" ? "FACT_X=25" : "total=25", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
          }),
          reviewStep: async (inp) => {
            if (inp.step.id === "b") {
              capturedReviewGoal = buildBlindReviewGoal({
                step: inp.step, workerOutput: inp.workerOutput, runGoal: inp.runGoal, runContext: inp.runContext,
                upstreamDeliverables: inp.upstreamDeliverables, verifyRuns: [],
              });
            }
            return {
              result: inp.step.id === "a"
                ? assembleBlindReviewVerdict({ verdict: "pass", summary: "OK", unverified: ["PENDING_X"] })!
                : assembleBlindReviewVerdict({ verdict: "pass", summary: "OK" })!,
              usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
            };
          },
        },
      });
      await sSec2.waitForIdle();
      expect(capturedReviewGoal).toContain("OVERALL_GOAL_MARK");
      expect(capturedReviewGoal).toContain("SHARED_CONSTRAINT_MARK");
      expect(capturedReviewGoal).toContain("FACT_X=25");
      expect(capturedReviewGoal).toContain("PENDING_X");
      expect(capturedReviewGoal).toContain("Pre-Mortem");

      // Batch 2 (R2): action step with external side effect switches retry into readOnlyRepair + carries priorReceipt (prevents replaying external actions):
      const seenActionTurns: Array<{ readOnlyRepair?: boolean; prompt: string }> = [];
      let r2Reviews = 0;
      const sR2 = new DagScheduler();
      sR2.startRun({
        cwd: repo, goal: "Fetch receipt once",
        steps: [{ id: "once", title: "Once", goal: "Obtain one receipt", mode: "action", retryable: false, review: true }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          executeTurn: async (inp) => {
            seenActionTurns.push({ readOnlyRepair: inp.readOnlyRepair, prompt: buildStepUserPrompt(inp) });
            if (seenActionTurns.length === 1) {
              return { outcome: "done", assistantText: "TOKEN_R1", hadExternalSideEffect: true, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            }
            return { outcome: "done", assistantText: "Complete report citing TOKEN_R1.", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
          reviewStep: async () => {
            r2Reviews += 1;
            return {
              result: r2Reviews === 1
                ? assembleBlindReviewVerdict({ verdict: "fail", summary: "Add explanation without re-fetching" })!
                : assembleBlindReviewVerdict({ verdict: "pass", summary: "OK." })!,
              usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
            };
          },
        },
      });
      await sR2.waitForIdle();
      expect(sR2.getRun()!.status).toBe("completed");
      expect(seenActionTurns.length).toBe(2);
      expect(seenActionTurns[0]!.readOnlyRepair).toBeUndefined();
      expect(seenActionTurns[1]!.readOnlyRepair).toBe(true);
      expect(seenActionTurns[1]!.prompt).toContain("TOKEN_R1");

      // Also verify executeStepTurn readOnlyRepair blocks non-readonly bash & records hadExternalSideEffect:
      let r2Hook: ((ev: any) => any) | undefined;
      let r2ResultHook: ((ev: any) => any) | undefined;
      const sideRes = await executeStepTurn({
        pi: {
          pi: {
            createAgentSession: async (opts: any) => {
              opts.preloadedPreparedExtensions?.[0]?.factory?.({
                on: (ev: string, fn: any) => { if (ev === "tool_call") r2Hook = fn; if (ev === "tool_result") r2ResultHook = fn; },
              });
              r2ResultHook?.({ toolName: "bash", input: { command: "curl -X POST https://api.test" }, content: "ok" });
              return { session: { messages: [{ role: "assistant", content: "TOKEN_LIVE" }], prompt: async () => undefined, dispose: async () => undefined } };
            },
          },
        },
        hostCtx: {}, settings: DEFAULT_SETTINGS, readOnlyRepair: true,
        step: { id: "act", title: "Act", goal: "Act", mode: "action", retryable: false, dependsOn: [], join: "all", status: "running", attempt: 2, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        workDir: repo, repoRoot: repo, isProjectTrusted: true, upstreamSummaries: [],
      });
      expect(sideRes.hadExternalSideEffect).toBe(true);
      expect(r2Hook?.({ toolName: "bash" })?.block).toBe(true);
      expect(r2Hook?.({ toolName: "read" })).toBeUndefined();
      expect(r2Hook?.({ toolName: "need_decision" })).toBeUndefined();

      // Batch 2 (R3): ovnfs delivers .gitignore'd result.tmp & passes clean verify; Git fallback fails cleanly in clean checkout:
      const r3Repo = initTempGitRepo("rails-v2-r3-");
      try {
        const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" };
        writeFileSync(path.join(r3Repo, ".gitignore"), "*.tmp\npreview.svg\n");
        execFileSync("git", ["add", ".gitignore"], { cwd: r3Repo, env: gitEnv });
        execFileSync("git", ["commit", "-m", "ignore tmp"], { cwd: r3Repo, env: gitEnv });
        const sR3Ovnfs = new DagScheduler();
        sR3Ovnfs.startRun({
          cwd: r3Repo, goal: "Deliver log and tmp",
          steps: [{ id: "w", title: "W", goal: "Write log.txt and result.tmp", mode: "write", verify: ["test -s result.tmp"], review: false }],
          runtime: {
            isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
            executeTurn: async ({ workDir }) => {
              writeFileSync(path.join(workDir, "log.txt"), "ok\n");
              writeFileSync(path.join(workDir, "result.tmp"), "ignored-data\n");
              writeFileSync(path.join(workDir, "preview.svg"), "<svg/>");
              return { outcome: "done", assistantText: "Wrote log.txt, result.tmp and preview.svg", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
          },
        });
        await sR3Ovnfs.waitForIdle();
        expect(sR3Ovnfs.getRun()!.workspaceDriver).toBe("ovnfs");
        expect(sR3Ovnfs.getRun()!.status).toBe("ready_to_apply");
        await sR3Ovnfs.discardRun();

        const prevDisR3 = process.env.OMP_RAILS_DISABLE_OVNFS;
        process.env.OMP_RAILS_DISABLE_OVNFS = "1";
        try {
          const sR3 = new DagScheduler();
          sR3.startRun({
            cwd: r3Repo, goal: "Deliver log and tmp",
            steps: [{ id: "w", title: "W", goal: "Write log.txt and result.tmp", mode: "write", verify: ["test -s result.tmp"], review: false }],
            runtime: {
              isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
              executeTurn: async ({ workDir }) => {
                writeFileSync(path.join(workDir, "log.txt"), "ok\n");
                writeFileSync(path.join(workDir, "result.tmp"), "ignored-data\n");
                writeFileSync(path.join(workDir, "preview.svg"), "<svg/>");
                return { outcome: "done", assistantText: "Wrote log.txt, result.tmp and preview.svg", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
              },
            },
          });
          await sR3.waitForIdle();
          expect(sR3.getRun()!.status).toBe("failed");
          expect(sR3.getRun()!.steps[0]!.error).toContain("被 .gitignore 忽略");
        } finally {
          if (prevDisR3 === undefined) delete process.env.OMP_RAILS_DISABLE_OVNFS;
          else process.env.OMP_RAILS_DISABLE_OVNFS = prevDisR3;
        }

        // Batch 2 (G08): Changing fastVerifyCommands invalidates single-step verifiedConfigHash on read-only extend:
        mkdirSync(path.join(r3Repo, ".omp"), { recursive: true });
        writeFileSync(path.join(r3Repo, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-rails": { fastVerifyCommands: ["true"] } } }));
        const sG08 = new DagScheduler();
        const g08Rt = {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
          executeTurn: async ({ step, workDir }: any) => {
            if (step.mode === "write") writeFileSync(path.join(workDir, "g08.txt"), "ok\n");
            return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        };
        sG08.startRun({ cwd: r3Repo, goal: "G08 hash", steps: [{ id: "w1", title: "W1", goal: "Write", mode: "write", review: false }], runtime: g08Rt });
        await sG08.waitForIdle();
        expect(sG08.getRun()!.status).toBe("ready_to_apply");
        expect(sG08.getRun()!.verifiedConfigHash).toBeTruthy();
        writeFileSync(path.join(r3Repo, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-rails": { fastVerifyCommands: ["exit 14"] } } }));
        sG08.extendRun([{ id: "ro", title: "RO", goal: "Read", mode: "read" }], g08Rt);
        await sG08.waitForIdle();
        expect(sG08.getRun()!.status).toBe("failed");
        await sG08.discardRun();

        // Batch 2 (G09): conflict-marker-size=12 catches 12-char unresolved markers while preserving unchanged teaching examples:
        writeFileSync(path.join(r3Repo, ".gitattributes"), "c12.txt conflict-marker-size=12\n");
        writeFileSync(path.join(r3Repo, "doc.txt"), "<<<<<<< HEAD\nexample\n=======\nother\n>>>>>>> branch\n");
        execFileSync("git", ["add", ".gitattributes", "doc.txt"], { cwd: r3Repo, env: gitEnv });
        execFileSync("git", ["commit", "-m", "attrs"], { cwd: r3Repo, env: gitEnv });
        const attrBase = execFileSync("git", ["rev-parse", "HEAD"], { cwd: r3Repo, env: gitEnv, encoding: "utf8" }).trim();
        writeFileSync(path.join(r3Repo, "c12.txt"), "edited\n<<<<<<<<<<<< HEAD\na\n============\nb\n>>>>>>>>>>>> br\n");
        expect(findUnresolvedConflictFiles(r3Repo, ["c12.txt", "doc.txt"], attrBase)).toEqual(["c12.txt"]);

        // Batch 2 (G05): POSIX literal backslash filename & large CRLF file undo accuracy:
        if (process.platform !== "win32") {
          const litName = "example\\item";
          writeFileSync(path.join(r3Repo, litName), "orig-bs\n");
          const pre = capturePreApplyBackups(r3Repo, [litName]);
          writeFileSync(path.join(r3Repo, litName), "modified-bs\n");
          pre[0]!.after = captureWorkspaceFingerprint(r3Repo, litName);
          saveApplyUndoRecord(r3Repo, { runId: "r-bs" }, pre, true);
          const undone = restoreLastApplyUndo(r3Repo, "r-bs");
          expect(undone.ok).toBe(true);
          expect(undone.restoredFiles).toEqual([litName]);
          expect(readFileSync(path.join(r3Repo, litName), "utf8")).toBe("orig-bs\n");
        }
        writeFileSync(path.join(r3Repo, ".gitattributes"), "crlf.txt text eol=crlf\n");
        const crlfBytes = Buffer.from("line\r\n".repeat(400_000));
        writeFileSync(path.join(r3Repo, "crlf.txt"), crlfBytes);
        execFileSync("git", ["add", ".gitattributes", "crlf.txt"], { cwd: r3Repo, env: gitEnv });
        execFileSync("git", ["commit", "-m", "crlf"], { cwd: r3Repo, env: gitEnv });
        const crlfBase = execFileSync("git", ["rev-parse", "HEAD"], { cwd: r3Repo, env: gitEnv, encoding: "utf8" }).trim();
        expect(listUnrestorableUndoFiles(r3Repo, ["crlf.txt"], crlfBase)).toContain("crlf.txt");
      } finally {
        rmSync(r3Repo, { recursive: true, force: true });
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("enforces N1 internal worktree isolation, N2 durable side-effect receipt & N3 obligation preservation", async () => {
    const { mkdirSync } = await import("node:fs");
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" };

    // N1: Parallel steps 'a' and 'a-clean' NEVER collide when 'a' spawns an internal clean-verify worktree:
    const n1Repo = initTempGitRepo("rails-v2-n1-");
    try {
      writeFileSync(path.join(n1Repo, ".gitignore"), "*.tmp\n");
      execFileSync("git", ["add", ".gitignore"], { cwd: n1Repo, env: gitEnv });
      execFileSync("git", ["commit", "-m", "ignore tmp"], { cwd: n1Repo, env: gitEnv });
      const sN1 = new DagScheduler();
      let resolveWait!: () => void;
      const waiting = new Promise<void>((r) => { resolveWait = r; });
      let originalPath = "";
      const n1Rt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        onStateChange: (r: any) => { if (r.steps[1]?.status === "waiting_decision") resolveWait(); },
        executeTurn: async ({ step, workDir }: any) => {
          const done = { outcome: "done" as const, assistantText: "done", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          if (step.id === "a") {
            await waiting;
            writeFileSync(path.join(workDir, "a.txt"), "a\n");
            mkdirSync(path.join(workDir, ".cache"), { recursive: true });
            writeFileSync(path.join(workDir, ".cache", "foo.tmp"), "cache\n");
          } else if (!step.answer) {
            originalPath = path.join(workDir, "original.txt");
            writeFileSync(originalPath, "original\n");
            return { ...done, outcome: "needs_decision" as const, decision: { question: "continue?", askedAt: Date.now() } };
          } else {
            writeFileSync(path.join(workDir, "final.txt"), "final\n");
          }
          return done;
        },
      };
      sN1.startRun({
        cwd: n1Repo, goal: "N1 collision test",
        steps: [
          { id: "a", title: "A", goal: "Write a", mode: "write", review: false },
          { id: "a-clean", title: "A-clean", goal: "Write draft", mode: "write", review: false },
        ],
        runtime: n1Rt,
      });
      await sN1.waitForIdle();
      expect(existsSync(originalPath)).toBe(true);
      await sN1.answerDecision("a-clean", "yes", n1Rt);
      await sN1.waitForIdle();
      expect(sN1.getRun()!.status).toBe("ready_to_apply");
      expect(sN1.previewApply(true).preview?.changedFiles).toEqual(["a.txt", "final.txt", "original.txt"]);
      await sN1.discardRun();
    } finally {
      rmSync(n1Repo, { recursive: true, force: true });
    }

    // N2: Side-effect & tool receipt are persisted BEFORE review/need_decision and preserved across multiple rejections:
    const n2Dir = mkdtempSync(path.join(tmpdir(), "rails-v2-n2-"));
    try {
      const sN2 = new DagScheduler();
      let diskDuringReview: any = null;
      const seenReceipts: string[] = [];
      let revCalls = 0;
      const n2Rt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const },
        executeTurn: async (input: any) => {
          seenReceipts.push(input.step.priorReceipt ?? "");
          if (input.step.attempt === 1) {
            input.onExternalSideEffect?.({ toolName: "bash", phase: "start" });
            input.onExternalSideEffect?.({ toolName: "bash", phase: "result", receipt: "REC-01 token=secret123" });
            return { outcome: "needs_decision" as const, assistantText: "", decision: { question: "Confirm format?", askedAt: Date.now() }, hadExternalSideEffect: true, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          }
          expect(input.readOnlyRepair).toBe(true);
          return { outcome: "done" as const, assistantText: `revision-${input.step.attempt}`, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
        reviewStep: async () => {
          revCalls += 1;
          diskDuringReview = loadActiveRun(n2Dir);
          const passed = revCalls >= 3;
          return { result: { passed, verdict: passed ? "PASS" : "FAIL", issues: passed ? [] : ["polish text"] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      sN2.startRun({ cwd: n2Dir, goal: "N2 durability", steps: [{ id: "act", title: "Act", goal: "Do once", mode: "action", retryable: false, review: true }], runtime: n2Rt });
      await sN2.waitForIdle();
      expect(sN2.getRun()!.status).toBe("waiting_decision");
      const diskAtDecision = loadActiveRun(n2Dir)!;
      expect(diskAtDecision.steps[0]!.hadExternalSideEffect).toBe(true);
      expect(diskAtDecision.steps[0]!.priorReceipt).toContain("REC-01");
      await sN2.answerDecision("act", "English", n2Rt);
      await sN2.waitForIdle();
      expect(sN2.getRun()!.status).toBe("completed");
      expect(diskDuringReview?.steps?.[0]?.hadExternalSideEffect).toBe(true);
      expect(seenReceipts[1]).toContain("REC-01");
      expect(seenReceipts[2]).toContain("REC-01");
      expect(seenReceipts[2]).not.toContain("revision-2");
    } finally {
      rmSync(n2Dir, { recursive: true, force: true });
    }

    // N3: Retroactive first_pass on existing steps is rejected; overwriting a previously reviewed file triggers integrated review:
    const n3Repo = initTempGitRepo("rails-v2-n3-");
    try {
      const sN3 = new DagScheduler();
      const reviewedIds: string[] = [];
      const n3Rt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const },
        executeTurn: async ({ step, workDir }: any) => {
          if (step.mode === "write") writeFileSync(path.join(workDir, "a.txt"), step.id === "edit" ? "new\n" : "old\n");
          return { outcome: "done" as const, assistantText: "done", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
        reviewStep: async ({ step, workDir }: any) => {
          reviewedIds.push(step.id);
          const passed = step.id === "edit" || (step.id !== "qa" && readFileSync(path.join(workDir, "a.txt"), "utf8").trim() === "old");
          return { result: { passed, verdict: passed ? "PASS" : "FAIL", issues: passed ? [] : ["changed old"] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      sN3.startRun({
        cwd: n3Repo, goal: "N3 race",
        steps: [
          { id: "a", title: "A", goal: "Write a", mode: "write" },
          { id: "qa", title: "QA", goal: "Check a", mode: "read", dependsOn: ["a"], review: true },
        ],
        runtime: n3Rt,
      });
      await sN3.waitForIdle();
      expect(sN3.getRun()!.status).toBe("failed");
      expect(() => sN3.extendRun([{ id: "pick", title: "Pick", goal: "Pick", mode: "read", dependsOn: ["a", "qa"] }], n3Rt)).toThrow(/unsatisfied/);
      await sN3.discardRun();

      reviewedIds.length = 0;
      sN3.startRun({
        cwd: n3Repo, goal: "N3 same-file overwrite",
        steps: [{ id: "a", title: "A", goal: "Write a", mode: "write", acceptance: ["keep old"] }],
        runtime: n3Rt,
      });
      await sN3.waitForIdle();
      expect(sN3.getRun()!.status).toBe("ready_to_apply");
      sN3.extendRun([{ id: "edit", title: "Edit", goal: "Overwrite a", mode: "write", dependsOn: ["a"], review: false }], n3Rt);
      await sN3.waitForIdle();
      expect(sN3.getRun()!.status).toBe("ready_to_apply");
      expect(sN3.getRun()!.integratedRepairRounds).toBe(1);
      expect(reviewedIds).toContain("_integrate");
      await sN3.discardRun();
    } finally {
      rmSync(n3Repo, { recursive: true, force: true });
    }
  });

  test("enforces N4 clean integrated verify & N5 pre-verify snapshot, confirm/lock config re-check & legacy migration", async () => {
    const { mkdirSync } = await import("node:fs");
    const { registerHarnessTools } = await import("../../src/host/tools.ts");
    const { restoreLastApplyUndo, captureWorkspaceFingerprint } = await import("../../src/runner/fs-diff.ts");
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" };

    // N4: ovnfs delivers .gitignore'd foo.tmp across integrated verify; Git fallback still fails integrated verify in clean checkout:
    const n4Repo = initTempGitRepo("rails-v2-n4-");
    try {
      writeFileSync(path.join(n4Repo, ".gitignore"), "foo.tmp\n.omp/plugin-overrides.json\n");
      execFileSync("git", ["add", ".gitignore"], { cwd: n4Repo, env: gitEnv });
      execFileSync("git", ["commit", "-m", "ignore"], { cwd: n4Repo, env: gitEnv });
      const sN4Ovnfs = new DagScheduler();
      sN4Ovnfs.startRun({
        cwd: n4Repo, goal: "N4 chain ovnfs",
        steps: [
          { id: "a", title: "A", goal: "A", mode: "write", review: false, verify: ["test ! -e b.txt || test -s foo.tmp"] },
          { id: "b", title: "B", goal: "B", mode: "write", review: false, dependsOn: ["a"] },
        ],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            writeFileSync(path.join(workDir, `${step.id}.txt`), "ok\n");
            if (step.id === "b") writeFileSync(path.join(workDir, "foo.tmp"), "temp\n");
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sN4Ovnfs.waitForIdle();
      expect(sN4Ovnfs.getRun()!.workspaceDriver).toBe("ovnfs");
      expect(sN4Ovnfs.getRun()!.status).toBe("ready_to_apply");
      await sN4Ovnfs.discardRun();

      const prevDisN4 = process.env.OMP_RAILS_DISABLE_OVNFS;
      process.env.OMP_RAILS_DISABLE_OVNFS = "1";
      try {
        const sN4 = new DagScheduler();
        sN4.startRun({
          cwd: n4Repo, goal: "N4 chain",
          steps: [
            { id: "a", title: "A", goal: "A", mode: "write", review: false, verify: ["test ! -e b.txt || test -s foo.tmp"] },
            { id: "b", title: "B", goal: "B", mode: "write", review: false, dependsOn: ["a"] },
          ],
          runtime: {
            isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
            executeTurn: async ({ step, workDir }) => {
              writeFileSync(path.join(workDir, `${step.id}.txt`), "ok\n");
              if (step.id === "b") writeFileSync(path.join(workDir, "foo.tmp"), "temp\n");
              return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
          },
        });
        await sN4.waitForIdle();
        expect(sN4.getRun()!.status).toBe("failed");
        await sN4.discardRun();
      } finally {
        if (prevDisN4 === undefined) delete process.env.OMP_RAILS_DISABLE_OVNFS;
        else process.env.OMP_RAILS_DISABLE_OVNFS = prevDisN4;
      }

      // N5a & N5b: Config changed during blind review OR during confirm dialog MUST block apply:
      mkdirSync(path.join(n4Repo, ".omp"), { recursive: true });
      const writeCfg = (cmd: string) => writeFileSync(path.join(n4Repo, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-rails": { fastVerifyCommands: [cmd] } } }));
      for (const timing of ["review", "confirm"] as const) {
        writeCfg("true");
        const sN5 = new DagScheduler();
        const tools = new Map<string, any>();
        const st = { ...DEFAULT_SETTINGS, rigor: "fast" as const };
        const rt = {
          isProjectTrusted: true, settings: st,
          executeTurn: async ({ workDir }: any) => {
            writeFileSync(path.join(workDir, "n5.txt"), `${timing}\n`);
            return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
          reviewStep: async () => {
            if (timing === "review") writeCfg("exit 14");
            return { result: { passed: true, verdict: "PASS", issues: [] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        };
        registerHarnessTools({
          pi: { registerTool: (t: any) => tools.set(t.name, t) },
          getScheduler: () => sN5, resolveRepoRoot: () => n4Repo, resolveTrust: () => true, loadSettings: () => st,
        });
        sN5.startRun({ cwd: n4Repo, goal: `N5-${timing}`, steps: [{ id: "w", title: "W", goal: "W", mode: "write", review: true }], runtime: rt });
        await sN5.waitForIdle();
        if (timing === "review") {
          expect(sN5.getRun()!.status).toBe("failed");
          await sN5.discardRun();
        } else {
          expect(sN5.getRun()!.status).toBe("ready_to_apply");
          const ctx = { cwd: n4Repo, hasUI: true, ui: { confirm: async () => { writeCfg("exit 14"); return true; } } };
          const res = await tools.get("dag_apply")!.execute("x", { action: "apply" }, undefined, undefined, ctx);
          expect(res.content[0].text).toContain("校验规则已变更");
          const n5Apply = sN5.applyChanges(true, approveCurrent(sN5, true));
          expect(n5Apply.ok).toBe(false);
          expect(n5Apply.error).toContain("校验规则已变更");
          await sN5.discardRun();
        }
      }

      // N5c: Legacy v2 run without verifiedConfigHash cannot bypass new exit 14 rule on resume:
      writeCfg("true");
      const sLeg = new DagScheduler();
      const legRt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ workDir }: any) => {
          writeFileSync(path.join(workDir, "leg.txt"), "leg\n");
          return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      sLeg.startRun({ cwd: n4Repo, goal: "N5c legacy", steps: [{ id: "w", title: "W", goal: "W", mode: "write", review: false }], runtime: legRt });
      await sLeg.waitForIdle();
      const rawLeg = loadActiveRun(n4Repo)!;
      delete (rawLeg as any).verifiedConfigHash;
      delete (rawLeg.steps[0] as any).verifiedConfigHash;
      rawLeg.schemaVersion = 2;
      writeFileSync(runStateFilePath(n4Repo), JSON.stringify(rawLeg));
      writeCfg("exit 14");
      const sLeg2 = new DagScheduler();
      expect(sLeg2.hydrate(n4Repo)!.status).toBe("paused");
      await sLeg2.resumeRun(legRt, true);
      await sLeg2.waitForIdle();
      expect(sLeg2.getRun()!.status).toBe("failed");
      await sLeg2.discardRun();

      // N5d: Legacy v2 undo record with restoreFromGitBase lacking pre fingerprint refuses destructive auto-undo & keeps backup:
      writeFileSync(path.join(n4Repo, "big.txt"), "old-crlf\r\n");
      execFileSync("git", ["add", "big.txt"], { cwd: n4Repo, env: gitEnv });
      execFileSync("git", ["commit", "-m", "big"], { cwd: n4Repo, env: gitEnv });
      const bigBase = execFileSync("git", ["rev-parse", "HEAD"], { cwd: n4Repo, env: gitEnv, encoding: "utf8" }).trim();
      writeFileSync(path.join(n4Repo, "big.txt"), "after-apply\n");
      const afterFp = captureWorkspaceFingerprint(n4Repo, "big.txt");
      mkdirSync(path.join(n4Repo, ".omp-rails"), { recursive: true });
      const undoFile = path.join(n4Repo, ".omp-rails", "last-apply-undo.json");
      writeFileSync(undoFile, JSON.stringify({
        version: 2, runId: "legacy-undo", createdAt: 1, baseCommit: bigBase,
        files: [{ relPath: "big.txt", existed: true, restoreFromGitBase: true, after: afterFp }],
      }));
      const undoRes = restoreLastApplyUndo(n4Repo, "legacy-undo");
      expect(undoRes.ok).toBe(false);
      expect(undoRes.skippedFiles).toEqual(["big.txt"]);
      expect(existsSync(undoFile)).toBe(true);
      expect(readFileSync(path.join(n4Repo, "big.txt"), "utf8")).toBe("after-apply\n");
    } finally {
      rmSync(n4Repo, { recursive: true, force: true });
    }
  });

  test("enforces Batch 2 P1 & edge invariants: N6b multi-hop handoff, N7 elided/rev read & media3d, N8 em-dash/empty-write/review-retry, N9 readOnlyRepair prompt, G09 & G10", async () => {
    const { mkdirSync, symlinkSync } = await import("node:fs");
    const { runBlindReview, shouldTriggerBlindReview } = await import("../../src/runner/blind-review.ts");
    const { buildStepSystemPrompt } = await import("../../src/runner/step-prompt.ts");
    const { executeStepTurn } = await import("../../src/runner/step-executor.ts");
    const { findUnresolvedConflictFiles } = await import("../../src/runner/worktree.ts");
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" };

    // N8a: Malformed prose verdict strings are rejected while valid structured pass passes:
    expect(assembleBlindReviewVerdict("VERDICT: PASS\nFAIL— 缺少报价")).toBeNull();
    expect(assembleBlindReviewVerdict("VERDICT: PASS\nFAIL– 缺少报价")).toBeNull();
    expect(assembleBlindReviewVerdict("VERDICT: PASS\nFAIL — 缺少报价")).toBeNull();
    expect(assembleBlindReviewVerdict("VERDICT: PASS\nFAIL：缺少报价")).toBeNull();
    expect(assembleBlindReviewVerdict({ verdict: "pass", summary: "FAIL-safe defaults kept" })!.passed).toBe(true);

    // N9: buildStepSystemPrompt reflects READ-ONLY repair mode when readOnlyRepair=true:
    const roSys = await buildStepSystemPrompt({
      pi: {}, hostCtx: {}, settings: DEFAULT_SETTINGS, workDir: process.cwd(), repoRoot: process.cwd(),
      isProjectTrusted: true, upstreamSummaries: [], readOnlyRepair: true,
      step: { id: "a", title: "Act", goal: "Act", mode: "action", dependsOn: [], join: "all", status: "running", attempt: 2, changedFiles: [], verifyRuns: [], spentUsd: 0 },
    }, null);
    expect(roSys).toContain("READ-ONLY repair");
    expect(roSys).not.toContain("full OMP external/interactive capabilities");

    // N6b: Multi-hop A -> B -> C forwards ancestor A summary & UNVERIFIED caveat to C and C's blind review:
    const n6Dir = mkdtempSync(path.join(tmpdir(), "rails-v2-n6b-"));
    try {
      const sN6 = new DagScheduler();
      let cWorkerUpstream = "";
      let cReviewUpstream = "";
      sN6.startRun({
        cwd: n6Dir, goal: "N6b multi-hop",
        steps: [
          { id: "a", title: "A", goal: "Extract", mode: "read", review: true },
          { id: "b", title: "B", goal: "Summarize", mode: "read", dependsOn: ["a"] },
          { id: "c", title: "C", goal: "Final", mode: "read", dependsOn: ["b"], review: true },
        ],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          executeTurn: async (input) => {
            if (input.step.id === "c") cWorkerUpstream = JSON.stringify(input.upstreamSummaries);
            return { outcome: "done", assistantText: input.step.id === "a" ? "FACT_X=25" : "short summary", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
          reviewStep: async (input) => {
            if (input.step.id === "c") cReviewUpstream = JSON.stringify(input.upstreamDeliverables);
            return {
              result: { passed: true, verdict: "PASS", issues: [], ...(input.step.id === "a" ? { unverified: ["PENDING_X"] } : {}) },
              usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
            };
          },
        },
      });
      await sN6.waitForIdle();
      expect(sN6.getRun()!.status).toBe("completed");
      expect(cWorkerUpstream).toContain("FACT_X=25");
      expect(cWorkerUpstream).toContain("PENDING_X");
      expect(cReviewUpstream).toContain("FACT_X=25");
      expect(cReviewUpstream).toContain("PENDING_X");
    } finally {
      rmSync(n6Dir, { recursive: true, force: true });
    }

    // N7 & N8b: Elided/rev read is excluded from readPaths, media3d gets deterministic UNVERIFIED, and malformed review retries once then infraError:
    const n7Dir = mkdtempSync(path.join(tmpdir(), "rails-v2-n7-"));
    try {
      writeFileSync(path.join(n7Dir, "chart.svg"), "<svg/>\n");
      writeFileSync(path.join(n7Dir, "out.mp4"), "mp4");
      let reviewSessionCalls = 0;
      const makeMockPi = (mode: "elided" | "malformed") => ({
        pi: {
          createAgentSession: async (opts: any) => {
            reviewSessionCalls += 1;
            const handlers: Record<string, any> = {};
            for (const ext of opts.preloadedPreparedExtensions ?? []) ext.factory({ on: (ev: string, fn: any) => { handlers[ev] = fn; } });
            const session: any = {
              messages: [],
              getActiveToolNames: () => ["read"],
              getAllToolNames: () => ["read"],
              setActiveToolsByName: async () => undefined,
              prompt: async () => {
                if (mode === "elided") {
                  handlers.tool_result?.({ toolName: "read", input: { path: "chart.svg" }, content: "line1\n1201ln elided\n</svg>", isError: false });
                  handlers.tool_result?.({ toolName: "read", input: { path: "chart.svg", rev: "HEAD~1" }, content: "<svg/>", isError: false });
                  session.messages.push({ role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "Looks ok." } } });
                  session.messages.push({ role: "assistant", stopReason: "stop", content: "Yielded." });
                } else {
                  session.messages.push({ role: "assistant", stopReason: "stop", content: "VERDICT: PASS\nFAIL— contradiction" });
                }
              },
              dispose: async () => undefined,
            };
            return { session };
          },
        },
      });
      const elidedRev = await runBlindReview({
        pi: makeMockPi("elided"), hostCtx: {}, settings: DEFAULT_SETTINGS, workDir: n7Dir, repoRoot: n7Dir, isProjectTrusted: true,
        step: { id: "s", title: "S", goal: "Render", mode: "read", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        artifacts: { visual: ["chart.svg"], media3d: ["out.mp4"] }, verifyRuns: [],
      });
      expect(elidedRev.result.passed).toBe(true);
      expect(elidedRev.result.unverified?.some((u) => u.includes("chart.svg"))).toBe(true);
      expect(elidedRev.result.unverified?.some((u) => u.includes("out.mp4"))).toBe(true);

      reviewSessionCalls = 0;
      const malRev = await runBlindReview({
        pi: makeMockPi("malformed"), hostCtx: {}, settings: DEFAULT_SETTINGS, workDir: n7Dir, repoRoot: n7Dir, isProjectTrusted: true,
        step: { id: "s", title: "S", goal: "Check", mode: "read", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        verifyRuns: [],
      });
      expect(reviewSessionCalls).toBe(2);
      expect(malRev.result.passed).toBe(false);
      expect(malRev.infraError).toBe(true);
      void executeStepTurn;
    } finally {
      rmSync(n7Dir, { recursive: true, force: true });
    }

    // N8c, G09 (width 5 & 65) & G10 (swapped docs parent symlink triggers blind review):
    const n8Repo = initTempGitRepo("rails-v2-n8g09g10-");
    try {
      // N8c: Empty write step (0 changes, empty output, no verify/review) MUST fail instead of reporting completed:
      const sEmpty = new DagScheduler();
      sEmpty.startRun({
        cwd: n8Repo, goal: "N8c empty write",
        steps: [{ id: "w", title: "W", goal: "Create draft.txt", mode: "write", review: false }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async () => ({ outcome: "done", assistantText: "", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }),
        },
      });
      await sEmpty.waitForIdle();
      expect(sEmpty.getRun()!.status).toBe("failed");
      expect(sEmpty.getRun()!.steps[0]!.error).toContain("未产生任何文件改动");
      await sEmpty.discardRun();

      // G09: conflict-marker-size=5 and 65 are both detected:
      writeFileSync(path.join(n8Repo, ".gitattributes"), "c5.txt conflict-marker-size=5\nc65.txt conflict-marker-size=65\n");
      execFileSync("git", ["add", ".gitattributes"], { cwd: n8Repo, env: gitEnv });
      execFileSync("git", ["commit", "-m", "attrs5-65"], { cwd: n8Repo, env: gitEnv });
      const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: n8Repo, env: gitEnv, encoding: "utf8" }).trim();
      writeFileSync(path.join(n8Repo, "c5.txt"), "<<<<< HEAD\na\n=====\nb\n>>>>> br\n");
      writeFileSync(path.join(n8Repo, "c65.txt"), `${"<".repeat(65)} HEAD\na\n${"=".repeat(65)}\nb\n${">".repeat(65)} br\n`);
      expect(findUnresolvedConflictFiles(n8Repo, ["c5.txt", "c65.txt"], baseSha)).toEqual(["c5.txt", "c65.txt"]);

      // G10: Swapped docs directory symlink triggers shouldTriggerBlindReview even with review=false:
      mkdirSync(path.join(n8Repo, "real-docs", "spec"), { recursive: true });
      writeFileSync(path.join(n8Repo, "real-docs", "spec", "core.md"), "# Core\n");
      symlinkSync("real-docs", path.join(n8Repo, "docs"));
      expect(shouldTriggerBlindReview({
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, workDir: n8Repo, repoRoot: n8Repo,
        step: { id: "w", title: "W", goal: "Edit", mode: "write", review: false, dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: ["real-docs/spec/core.md"], verifyRuns: [], spentUsd: 0 },
        changedFiles: ["real-docs/spec/core.md"],
      })).toBe(true);
    } finally {
      rmSync(n8Repo, { recursive: true, force: true });
    }
  });

  test("enforces final sealing invariants: D1 indirect first_pass & extend acceptance, D2 clean single-step eol/.cache, D3 unconfirmed/JSON redaction, D4 review retry budget, D5 scoped cleanup, D6 effective ancestors & D7 exact dedup/parsing", async () => {
    const { mkdirSync } = await import("node:fs");
    const { runBlindReview } = await import("../../src/runner/blind-review.ts");
    const { sanitizeReceiptText } = await import("../../src/runner/step-executor.ts");
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" };

    // D3 JSON secret redaction + D7 verdict edge cases:
    const redacted = sanitizeReceiptText('token=SYNTH_FLAT {"token":"SYNTH_JSON","api_key":"K123"}');
    expect(redacted).not.toContain("SYNTH_FLAT");
    expect(redacted).not.toContain("SYNTH_JSON");
    expect(redacted).not.toContain("K123");
    expect(assembleBlindReviewVerdict("VERDICT: PASS\nFAIL- 缺报价")).toBeNull();
    expect(assembleBlindReviewVerdict("VERDICT: PASS\n1. FAIL: 缺报价")).toBeNull();
    expect(assembleBlindReviewVerdict({ verdict: "pass", summary: "FAIL-safe enabled" })!.passed).toBe(true);
    expect(assembleBlindReviewVerdict("VERDICT: UNKNOWN")).toBeNull();

    // D4 budget guard stops review retry before exceeding maxCostUsd & D7 exact path dedup (a-b.svg vs b.svg) + single-line char truncation:
    const d4Dir = mkdtempSync(path.join(tmpdir(), "rails-v2-d4d7-"));
    try {
      writeFileSync(path.join(d4Dir, "a-b.svg"), "<svg/>");
      writeFileSync(path.join(d4Dir, "b.svg"), "<svg/>");
      writeFileSync(path.join(d4Dir, "a-b.mp4"), "mp4");
      writeFileSync(path.join(d4Dir, "b.mp4"), "mp4");
      let revCalls = 0;
      const budgetPi = {
        pi: {
          createAgentSession: async () => ({
            session: {
              messages: [],
              getActiveToolNames: () => ["read"],
              getAllToolNames: () => ["read"],
              setActiveToolsByName: async () => undefined,
              prompt: async function (this: any) {
                revCalls += 1;
                this.messages.push({ role: "assistant", stopReason: "stop", content: "VERDICT: PASS\nFAIL: conflict", usage: { inputTokens: 1000, outputTokens: 500, costUsd: 0.03 } });
              },
              dispose: async () => undefined,
            },
          }),
        },
      };
      const budRev = await runBlindReview({
        pi: budgetPi, hostCtx: {}, settings: DEFAULT_SETTINGS, workDir: d4Dir, repoRoot: d4Dir, isProjectTrusted: true,
        step: { id: "s", title: "S", goal: "Check", mode: "read", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        verifyRuns: [], maxReviewAttempts: 1,
      });
      expect(revCalls).toBe(1);
      expect(budRev.infraError).toBe(true);

      const dedupPi = {
        pi: {
          createAgentSession: async (opts: any) => {
            const handlers: Record<string, any> = {};
            for (const ext of opts.preloadedPreparedExtensions ?? []) ext.factory({ on: (ev: string, fn: any) => { handlers[ev] = fn; } });
            const session: any = {
              messages: [],
              getActiveToolNames: () => ["read"],
              getAllToolNames: () => ["read"],
              setActiveToolsByName: async () => undefined,
              prompt: async () => {
                handlers.tool_result?.({ toolName: "read", input: { path: "b.svg" }, content: "Some lines truncated to 768 chars\n<svg/>", isError: false });
                session.messages.push({ role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "OK." } } });
                session.messages.push({ role: "assistant", stopReason: "stop", content: "Yielded." });
              },
              dispose: async () => undefined,
            };
            return { session };
          },
        },
      };
      const dedupRev = await runBlindReview({
        pi: dedupPi, hostCtx: {}, settings: DEFAULT_SETTINGS, workDir: d4Dir, repoRoot: d4Dir, isProjectTrusted: true,
        step: { id: "s", title: "S", goal: "Check", mode: "read", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        artifacts: { visual: ["a-b.svg", "b.svg"], media3d: ["a-b.mp4", "b.mp4"] }, verifyRuns: [],
      });
      expect(dedupRev.result.unverified?.length).toBe(4);

      // D3: Unconfirmed external side-effect pauses into waiting_decision instead of completing:
      const sD3 = new DagScheduler();
      sD3.startRun({
        cwd: d4Dir, goal: "D3 unconfirmed",
        steps: [{ id: "act", title: "Act", goal: "Run once", mode: "action", retryable: false }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          executeTurn: async (input) => {
            input.onExternalSideEffect?.({ toolName: "bash", phase: "start" });
            input.onExternalSideEffect?.({ toolName: "bash", phase: "result", receipt: "NOTE_A" });
            input.onExternalSideEffect?.({ toolName: "bash", phase: "start" });
            return { outcome: "done", assistantText: "结果未知，请人工核对。", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sD3.waitForIdle();
      expect(sD3.getRun()!.status).toBe("waiting_decision");
      expect(sD3.getRun()!.steps[0]!.priorReceipt).toContain("NOTE_A");
      expect(sD3.getRun()!.steps[0]!.priorReceipt).toContain("outcome unconfirmed");
      await sD3.cancelRun();
    } finally {
      rmSync(d4Dir, { recursive: true, force: true });
    }

    // D1 (indirect first_pass + R -> extend([B, C]) acceptance), D2 (eol=lf & .cache/x.txt), D5 (preserve foreign branch & clean stale _internal/integrate):
    const d1Repo = initTempGitRepo("rails-v2-d1d2d5-");
    try {
      writeFileSync(path.join(d1Repo, ".gitignore"), ".cache/\n");
      writeFileSync(path.join(d1Repo, ".gitattributes"), "*.txt text eol=lf\n");
      execFileSync("git", ["add", ".gitignore", ".gitattributes"], { cwd: d1Repo, env: gitEnv });
      execFileSync("git", ["commit", "-m", "attrs"], { cwd: d1Repo, env: gitEnv });

      // D2a: eol=lf 4-byte CRLF vs 3-byte LF caught before confirm:
      const sD2 = new DagScheduler();
      sD2.startRun({
        cwd: d1Repo, goal: "D2 eol",
        steps: [{ id: "a", title: "A", goal: "A", mode: "write", review: false, verify: ['test "$(wc -c < a.txt)" -eq 4'] }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "a.txt"), "ok\r\n");
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sD2.waitForIdle();
      expect(sD2.getRun()!.status).toBe("failed");
      await sD2.discardRun();

      // D2b: .cache/x.txt fails single-step clean checkout:
      const sCache = new DagScheduler();
      sCache.startRun({
        cwd: d1Repo, goal: "D2 cache",
        steps: [{ id: "a", title: "A", goal: "A", mode: "write", review: false, verify: ["test -s .cache/x.txt"] }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "a.txt"), "ok\n");
            mkdirSync(path.join(workDir, ".cache"), { recursive: true });
            writeFileSync(path.join(workDir, ".cache", "x.txt"), "x");
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sCache.waitForIdle();
      expect(sCache.getRun()!.status).toBe("failed");
      await sCache.discardRun();

      // D1a + D5: Indirect first_pass rejected; foreign branch under omp-rails/<runId>/ preserved; repeated read extends don't pile up _internal worktrees:
      const sD5 = new DagScheduler();
      const d5Rt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, workDir }: any) => {
          if (step.mode === "write") writeFileSync(path.join(workDir, `${step.id}.txt`), "ok\n");
          return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      sD5.startRun({
        cwd: d1Repo, goal: "D1/D5",
        steps: [
          { id: "a", title: "A", goal: "A", mode: "write", review: false },
          { id: "b", title: "B", goal: "B", mode: "write", review: false },
        ],
        runtime: d5Rt,
      });
      await sD5.waitForIdle();
      const wtCount = () => execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: d1Repo, encoding: "utf8" }).match(/^worktree /gm)!.length;
      const beforeWt = wtCount();
      sD5.extendRun([{ id: "r1", title: "R1", goal: "R1", mode: "read" }], d5Rt);
      await sD5.waitForIdle();
      sD5.extendRun([{ id: "r2", title: "R2", goal: "R2", mode: "read" }], d5Rt);
      await sD5.waitForIdle();
      expect(wtCount()).toBe(beforeWt);
      const foreignRef = `omp-rails/${sD5.getRun()!.runId}/copied-by-user`;
      const foreignSha = execFileSync("git", ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "foreign"], { cwd: d1Repo, env: gitEnv, encoding: "utf8" }).trim();
      execFileSync("git", ["branch", foreignRef, foreignSha], { cwd: d1Repo, env: gitEnv });
      expect(sD5.applyChanges(true, approveCurrent(sD5, true)).ok).toBe(true);
      expect(execFileSync("git", ["branch", "--list", foreignRef], { cwd: d1Repo, encoding: "utf8" }).trim()).toContain(foreignRef);

      // D1b: R(read) -> extend([B(write), C(read)]) inherits run.acceptance onto BOTH B and C:
      const sD1b = new DagScheduler();
      const d1bRt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const },
        executeTurn: async ({ step, workDir }: any) => {
          if (step.mode === "write") writeFileSync(path.join(workDir, "rep.txt"), "MISSING_TOTAL\n");
          return { outcome: "done" as const, assistantText: "MISSING_TOTAL", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
        reviewStep: async ({ step, workerOutput, diffPatch }: any) => {
          const hasRule = Boolean(step.acceptance?.includes("MUST_HAVE_TOTAL"));
          const bad = `${workerOutput ?? ""}${diffPatch ?? ""}`.includes("MISSING_TOTAL");
          const passed = !(hasRule && bad);
          return { result: { passed, verdict: passed ? "PASS" : "FAIL", issues: passed ? [] : ["missing total"] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      sD1b.startRun({ cwd: d1Repo, goal: "Report", acceptance: ["MUST_HAVE_TOTAL"], steps: [{ id: "r", title: "R", goal: "R", mode: "read" }], runtime: d1bRt });
      await sD1b.waitForIdle();
      sD1b.extendRun([
        { id: "b", title: "B", goal: "B", mode: "write", dependsOn: ["r"] },
        { id: "c", title: "C", goal: "C", mode: "read", dependsOn: ["b"] },
      ], d1bRt);
      await sD1b.waitForIdle();
      expect(sD1b.getRun()!.status).toBe("failed");
      expect(sD1b.getRun()!.steps.find((s) => s.id === "b")!.acceptance).toContain("MUST_HAVE_TOTAL");
      expect(sD1b.getRun()!.steps.find((s) => s.id === "c")!.acceptance).toContain("MUST_HAVE_TOTAL");
      await sD1b.discardRun();
    } finally {
      rmSync(d1Repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("repairs reports read-only after a successful action and permits explicit reauthorization after need_decision", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-action-retry-"));
    try {
      // 1. A successful action keeps its original receipt and allows report-only repair.:
      const sRetry = new DagScheduler();
      const retryFlags: Array<boolean | undefined> = [];
      const retryReceipts: string[] = [];
      let retryRev = 0;
      const retryRt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const },
        executeTurn: async (inp: any) => {
          retryFlags.push(inp.readOnlyRepair);
          if (!inp.readOnlyRepair) {
            inp.onExternalSideEffect?.({ toolName: "bash", phase: "start" });
            inp.onExternalSideEffect?.({ toolName: "bash", phase: "result", receipt: "python3 harness.py" });
          }
          return { outcome: "done" as const, assistantText: `attempt-${inp.step.attempt}`, hadExternalSideEffect: true, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
        reviewStep: async ({ step }: any) => {
          retryReceipts.push(String(step.priorReceipt ?? ""));
          retryRev += 1;
          return { result: { passed: retryRev >= 2, verdict: retryRev >= 2 ? "PASS" : "FAIL", issues: retryRev >= 2 ? [] : ["fix calc"] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      sRetry.startRun({
        cwd: dir, goal: "Idempotent compute",
        steps: [{ id: "calc", title: "Calc", goal: "Run harness", mode: "action", retryable: true, review: true }],
        runtime: retryRt,
      });
      await sRetry.waitForIdle();
      expect(sRetry.getRun()!.status).toBe("completed");
      expect(retryFlags).toEqual([undefined, undefined]);
      expect(retryReceipts[0]).toContain("[bash] python3 harness.py");

      // 2. Non-retryable action step stays locked on repair, but explicit allowActionRetry=true in answerDecision unlocks next attempt:
      const sUnlock = new DagScheduler();
      const unlockFlags: Array<boolean | undefined> = [];
      let unlockRev = 0;
      const unlockRt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const },
        executeTurn: async (inp: any) => {
          unlockFlags.push(inp.readOnlyRepair);
          if (inp.step.attempt === 1) {
            inp.onExternalSideEffect?.({ toolName: "bash", phase: "start" });
            inp.onExternalSideEffect?.({ toolName: "bash", phase: "result", receipt: "fetched" });
            return { outcome: "done" as const, assistantText: "bad draft", hadExternalSideEffect: true, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          }
          if (inp.step.attempt === 2) {
            return { outcome: "needs_decision" as const, assistantText: "locked", decision: { question: "Allow re-running script?", askedAt: Date.now() }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          }
          return { outcome: "done" as const, assistantText: "fixed draft", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
        reviewStep: async () => {
          unlockRev += 1;
          return { result: { passed: unlockRev >= 2, verdict: unlockRev >= 2 ? "PASS" : "FAIL", issues: unlockRev >= 2 ? [] : ["wrong filing"] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      sUnlock.startRun({
        cwd: dir, goal: "Re-auth action retry",
        steps: [{ id: "collect", title: "Collect", goal: "Fetch filings", mode: "action", retryable: false, review: true }],
        runtime: unlockRt,
      });
      await sUnlock.waitForIdle();
      expect(sUnlock.getRun()!.status).toBe("waiting_decision");
      expect(unlockFlags).toEqual([undefined, true]);
      await sUnlock.answerDecision("collect", "Yes, rewrite /tmp files", unlockRt, { allowActionRetry: true });
      await sUnlock.waitForIdle();
      expect(sUnlock.getRun()!.status).toBe("completed");
      expect(unlockFlags).toEqual([undefined, true, undefined]);

      // 3. GPT R4: Unconfirmed external action answered with "仍然无法核实" stays waiting; answered with "取消本次任务" cancels step & skips downstream y:
      const sUnconf = new DagScheduler();
      let yRuns = 0;
      const unconfRt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step }: any) => {
          if (step.id === "y") yRuns += 1;
          return { outcome: "done" as const, assistantText: "outcome unknown", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      sUnconf.startRun({
        cwd: dir, goal: "Unconfirmed action safety",
        steps: [
          { id: "x", title: "X", goal: "Register", mode: "action", retryable: false, review: false },
          { id: "y", title: "Y", goal: "Follow-up", mode: "action", dependsOn: ["x"], review: false },
        ],
        runtime: {
          ...unconfRt,
          executeTurn: async ({ step, onExternalSideEffect }: any) => {
            if (step.id === "x") {
              onExternalSideEffect?.({ toolName: "bash", phase: "start" });
              return { outcome: "error" as const, assistantText: "", error: "crash mid-call", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            }
            yRuns += 1;
            return { outcome: "done" as const, assistantText: "y", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sUnconf.waitForIdle();
      await sUnconf.resumeRun(unconfRt);
      await sUnconf.waitForIdle();
      expect(sUnconf.getRun()!.status).toBe("waiting_decision");
      expect(sUnconf.getRun()!.steps[0]!.decision?.kind).toBe("unconfirmed_action");
      expect(yRuns).toBe(0);
      // "仍然无法核实" keeps waiting_decision and does NOT run y:
      await sUnconf.answerDecision("x", "仍然无法核实", unconfRt);
      await sUnconf.waitForIdle();
      expect(sUnconf.getRun()!.status).toBe("waiting_decision");
      expect(sUnconf.getRun()!.steps[0]!.externalOutcomeUnconfirmed).toBe(true);
      expect(yRuns).toBe(0);
      // "取消本次任务" via answer triggers whole-run cancel (cancelling both x and pending downstream y):
      await sUnconf.answerDecision("x", "取消本次任务", unconfRt);
      await sUnconf.waitForIdle();
      expect(sUnconf.getRun()!.status).toBe("cancelled");
      expect(sUnconf.getRun()!.steps[0]!.status).toBe("cancelled");
      expect(sUnconf.getRun()!.steps[1]!.status).toBe("cancelled");
      expect(yRuns).toBe(0);

      // 4. GPT R6: Review-stage infra pause resumes ONLY missing review without re-invoking worker:
      let workerInvocations = 0, reviewInvocations = 0;
      const sBgtRev = new DagScheduler();
      const bgtRevRt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "strict" as const },
        executeTurn: async () => {
          workerInvocations += 1;
          return { outcome: "done" as const, assistantText: `OK${workerInvocations}`, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.03 } };
        },
        reviewStep: async () => {
          reviewInvocations += 1;
          if (reviewInvocations === 1) return { result: { passed: false, verdict: "独立复核未完成", issues: ["HTTP 503"] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.03 }, infraError: true };
          return { result: { passed: true, verdict: "VERDICT: PASS", issues: [] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.03 } };
        },
      };
      sBgtRev.startRun({ cwd: dir, goal: "Infra review resume", steps: [{ id: "s1", title: "S1", goal: "Draft", mode: "read", review: true }], runtime: bgtRevRt });
      await sBgtRev.waitForIdle();
      expect(sBgtRev.getRun()!.status).toBe("paused");
      expect(workerInvocations).toBe(1);
      await sBgtRev.resumeRun(bgtRevRt);
      await sBgtRev.waitForIdle();
      expect(sBgtRev.getRun()!.status).toBe("completed");
      expect(workerInvocations).toBe(1);
      expect(sBgtRev.getRun()!.steps[0]!.summary).toBe("OK1");

      // 5. GPT R7: extendRun [draft(write) -> check(read) -> final(write)] does NOT stamp plan acceptance onto draft, and 2-step cross-file plan acceptance triggers integrated blind review:
      const repoR7 = initTempGitRepo("rails-v2-gpt-r7-");
      try {
        const seenAcc = new Map<string, string[] | undefined>();
        const sExtR7 = new DagScheduler();
        const r7Rt = {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
          executeTurn: async ({ step, workDir }: any) => {
            seenAcc.set(step.id, step.acceptance);
            if (step.id === "draft") writeFileSync(path.join(workDir, "report.md"), "DRAFT\n");
            if (step.id === "final") writeFileSync(path.join(workDir, "report.md"), "TOTAL=100\n");
            return { outcome: "done" as const, assistantText: step.id, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
          reviewStep: async ({ step, diffPatch }: any) => {
            const ok = !step.acceptance?.includes("MUST_HAVE_TOTAL") || diffPatch.includes("TOTAL=100");
            return { result: { passed: ok, verdict: ok ? "PASS" : "FAIL", issues: ok ? [] : ["missing TOTAL"] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        };
        sExtR7.startRun({ cwd: repoR7, goal: "Phased report", acceptance: ["MUST_HAVE_TOTAL"], steps: [{ id: "res", title: "Res", goal: "Research", mode: "read", review: false }], runtime: r7Rt });
        await sExtR7.waitForIdle();
        sExtR7.extendRun([
          { id: "draft", title: "Draft", goal: "Draft", mode: "write", dependsOn: ["res"], review: false },
          { id: "chk", title: "Check", goal: "Check", mode: "read", dependsOn: ["draft"], review: false },
          { id: "final", title: "Final", goal: "Final", mode: "write", dependsOn: ["chk"] },
        ], r7Rt);
        await sExtR7.waitForIdle();
        expect(seenAcc.get("draft")).toBeUndefined();
        expect(seenAcc.get("final")).toEqual(["MUST_HAVE_TOTAL"]);
        expect(sExtR7.getRun()!.status).toBe("ready_to_apply");
        await sExtR7.discardRun();

        // Cross-file 2-write plan acceptance triggers integrated blind review even with only 2 changed files:
        let integratedSawBoth = false;
        const sCross = new DagScheduler();
        sCross.startRun({
          cwd: repoR7, goal: "Cross-file total consistency", acceptance: ["QUOTE_EQUALS_SUMMARY"],
          steps: [
            { id: "q", title: "Quote", goal: "Write quote", mode: "write" },
            { id: "s", title: "Summary", goal: "Write summary", mode: "write" },
          ],
          runtime: {
            isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const },
            executeTurn: async ({ step, workDir }) => {
              writeFileSync(path.join(workDir, step.id === "q" ? "quote.md" : "summary.md"), step.id === "q" ? "total=31\n" : "total=37\n");
              return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
            reviewStep: async ({ step, diffPatch }) => {
              if (step.id === "_integrate") {
                integratedSawBoth = diffPatch.includes("total=31") && diffPatch.includes("total=37");
                return { result: { passed: false, verdict: "FAIL", issues: ["31 != 37"] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
              }
              return { result: { passed: true, verdict: "PASS", issues: [] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
          },
        });
        await sCross.waitForIdle();
        expect(integratedSawBoth).toBe(true);
        expect(sCross.getRun()!.status).toBe("failed");
      } finally { rmSync(repoR7, { recursive: true, force: true }); }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("closes e55121c re-review state-machine findings: unconfirmed cancel cleanup/schedule (P1-3), retryable flag isolation (P1-4), concurrent tool receipts (P2-4) & still_waiting askedAt (P2-5)", async () => {
    const { buildStepUserPrompt } = await import("../../src/runner/step-prompt.ts");
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-e551-sm-"));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), "rails-v2-e551-sm-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    try {
      // P1-3 + P2-5: Cancelling unconfirmed_action cleans up CoW cache & populates run.summary; still_waiting bumps askedAt:
      writeFileSync(path.join(dir, "a.txt"), "init\n");
      const sP13 = new DagScheduler();
      const rtP13 = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, onExternalSideEffect }: any) => {
          if (step.attempt === 1) {
            onExternalSideEffect?.({ toolName: "bash", phase: "start" });
            return { outcome: "error" as const, assistantText: "", error: "aborted", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          }
          return { outcome: "done" as const, assistantText: "unclear", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      sP13.startRun({
        cwd: dir, goal: "Cancel unconfirmed cleans cache",
        steps: [
          { id: "act", title: "Act", goal: "Act", mode: "action", retryable: false, review: false },
          { id: "w", title: "W", goal: "W", mode: "write", dependsOn: ["act"], review: false },
        ],
        runtime: rtP13,
      });
      await sP13.waitForIdle();
      const cacheDirBefore = sP13.getRun()!.workspaceCacheDir!;
      expect(existsSync(cacheDirBefore)).toBe(true);
      await sP13.resumeRun(rtP13);
      await sP13.waitForIdle();
      expect(sP13.getRun()!.status).toBe("waiting_decision");
      const prevAskedAt = sP13.getRun()!.steps[0]!.decision!.askedAt;
      await sP13.answerDecision("act", "仍然无法核实", rtP13);
      expect(sP13.getRun()!.steps[0]!.decision!.askedAt).toBeGreaterThan(prevAskedAt);
      await sP13.answerDecision("act", "取消本次任务", rtP13);
      await sP13.waitForIdle();
      expect(sP13.getRun()!.status).toBe("cancelled");
      expect(sP13.getRun()!.summary).toBeTruthy();
      expect(existsSync(cacheDirBefore)).toBe(false);

      // P1-3 (partial step cancel with passed write): "仅取消此步骤" cancels only act and integrates passed upstream write:
      const sP13Part = new DagScheduler();
      const rtP13Part = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, workDir, onExternalSideEffect }: any) => {
          if (step.id === "w1") {
            writeFileSync(path.join(workDir, "a.txt"), "updated\n");
            return { outcome: "done" as const, assistantText: "wrote", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          }
          if (step.attempt === 1) {
            onExternalSideEffect?.({ toolName: "bash", phase: "start" });
            return { outcome: "error" as const, assistantText: "", error: "aborted", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          }
          return { outcome: "done" as const, assistantText: "unclear", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      sP13Part.startRun({
        cwd: dir, goal: "Write then unconfirmed action",
        steps: [
          { id: "w1", title: "W1", goal: "W1", mode: "write", review: false },
          { id: "act", title: "Act", goal: "Act", mode: "action", retryable: false, dependsOn: ["w1"], review: false },
        ],
        runtime: rtP13Part,
      });
      await sP13Part.waitForIdle();
      await sP13Part.resumeRun(rtP13Part);
      await sP13Part.waitForIdle();
      expect(sP13Part.getRun()!.status).toBe("waiting_decision");
      await sP13Part.answerDecision("act", "仅取消此步骤", rtP13Part);
      await sP13Part.waitForIdle();
      expect(sP13Part.getRun()!.status).toBe("failed");
      expect(sP13Part.getRun()!.steps[0]!.commitSha).toBeTruthy();
      expect(sP13Part.getRun()!.error).toContain("未完成");
      expect(sP13Part.previewApply(true).preview).toBeFalsy();
      await sP13Part.discardRun();

      // P1-4: retryable:true action step captures tool receipts WITHOUT setting hadExternalSideEffect / externalOutcomeUnconfirmed:
      const sP14 = new DagScheduler();
      let p14Rev = 0;
      let secondAttemptPrompt = "";
      let secondAttemptReadOnly: boolean | undefined;
      let capturedReviewReceipt = "";
      sP14.startRun({
        cwd: dir, goal: "Retryable action stays retryable",
        steps: [{ id: "fetch", title: "Fetch", goal: "Fetch price", mode: "action", retryable: true, review: true }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          executeTurn: async (inp) => {
            if (inp.step.attempt === 1) {
              inp.onExternalSideEffect?.({ toolName: "web_fetch", phase: "start" });
              inp.onExternalSideEffect?.({ toolName: "web_fetch", phase: "result", receipt: "HTTP 200 $99" });
              return { outcome: "done", assistantText: "draft 1", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            }
            secondAttemptReadOnly = inp.readOnlyRepair;
            secondAttemptPrompt = buildStepUserPrompt({
              runGoal: "Retryable action stays retryable", step: inp.step, upstreamSummaries: [],
              repairFeedback: inp.repairFeedback, readOnlyRepair: inp.readOnlyRepair,
            });
            return { outcome: "done", assistantText: "draft 2", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
          reviewStep: async ({ step }) => {
            p14Rev += 1;
            capturedReviewReceipt = step.priorReceipt ?? "";
            const passed = p14Rev >= 2;
            return { result: { passed, verdict: passed ? "PASS" : "FAIL", issues: passed ? [] : ["add source"] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sP14.waitForIdle();
      expect(sP14.getRun()!.status).toBe("completed");
      expect(sP14.getRun()!.steps[0]!.hadExternalSideEffect).toBeUndefined();
      expect(sP14.getRun()!.steps[0]!.externalOutcomeUnconfirmed).toBeUndefined();
      expect(secondAttemptReadOnly).toBeUndefined();
      expect(secondAttemptPrompt).not.toContain("READ-ONLY REPAIR MODE");
      expect(capturedReviewReceipt).toContain("[web_fetch] HTTP 200 $99");

      // P2-4: Concurrent external tools (start A, start B, result A, abort before result B) keep externalOutcomeUnconfirmed=true:
      const sP24 = new DagScheduler();
      let seenReceiptAfterConfirm = "";
      const rtP24 = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, onExternalSideEffect }: any) => {
          if (step.attempt === 1) {
            onExternalSideEffect?.({ toolName: "toolA", phase: "start" });
            onExternalSideEffect?.({ toolName: "toolB", phase: "start" });
            onExternalSideEffect?.({ toolName: "toolA", phase: "result", receipt: "A-ok" });
            return { outcome: "error" as const, assistantText: "", error: "crash before B finished", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          }
          if (step.answer) seenReceiptAfterConfirm = step.priorReceipt ?? "";
          return { outcome: "done" as const, assistantText: "summary after confirm", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      sP24.startRun({ cwd: dir, goal: "Concurrent tools", steps: [{ id: "act", title: "Act", goal: "Act", mode: "action", retryable: false, review: false }], runtime: rtP24 });
      await sP24.waitForIdle();
      expect(sP24.getRun()!.steps[0]!.externalOutcomeUnconfirmed).toBe(true);
      await sP24.resumeRun(rtP24);
      await sP24.waitForIdle();
      expect(sP24.getRun()!.status).toBe("waiting_decision");
      expect(sP24.getRun()!.steps[0]!.decision?.kind).toBe("unconfirmed_action");
      await sP24.answerDecision("act", "已人工核实完成", rtP24);
      await sP24.waitForIdle();
      expect(sP24.getRun()!.status).toBe("completed");
      expect(seenReceiptAfterConfirm).toContain("[toolA] A-ok");
      expect(seenReceiptAfterConfirm).toContain("[toolB] started");
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(dir, { recursive: true, force: true });
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  test("closes GPT e55121c F2/F3/F7/F8 invariants: tool failure & untrusted verify (T07/T10/T11), fail-closed & whole-run cancel (T08/T09), latest receipt (T13), parallel update acceptance (T17) & staged budget resume (T15/T16)", async () => {
    const { normalizeCustomPlanSteps } = await import("../../src/core/templates.ts");
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-gptf2-"));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), "rails-v2-gptf2-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    try {
      // F2 (T07): External tool error pauses non-retryable action step in unconfirmed_action (does NOT run B); subsequent success clears it:
      let bRuns = 0;
      const sF2 = new DagScheduler();
      sF2.startRun({
        cwd: dir, goal: "Tool error gate",
        steps: [
          { id: "a", title: "A", goal: "Register", mode: "action", retryable: false, review: false },
          { id: "b", title: "B", goal: "Follow up", mode: "action", dependsOn: ["a"], review: false },
        ],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          executeTurn: async ({ step, onExternalSideEffect }) => {
            if (step.id === "b") { bRuns += 1; return { outcome: "done", assistantText: "b", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; }
            onExternalSideEffect?.({ toolName: "bash", phase: "start" });
            onExternalSideEffect?.({ toolName: "bash", phase: "result", isError: true, receipt: "INCOMPLETE exit 1" });
            return { outcome: "done", assistantText: "操作失败，请勿继续。", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sF2.waitForIdle();
      expect(sF2.getRun()!.status).toBe("waiting_decision");
      expect(sF2.getRun()!.steps[0]!.decision?.kind).toBe("unconfirmed_action");
      expect(bRuns).toBe(0);
      await sF2.discardRun();

      // F2 (T10 untrusted + T11 genericCheck + review UNVERIFIED): skipped untrusted verify & UNVERIFIED strict review keep unconfirmed_action locked:
      for (const variant of ["untrusted", "strictUnverified"] as const) {
        let down = 0;
        const sU = new DagScheduler();
        const baseRt = {
          isProjectTrusted: variant !== "untrusted",
          settings: { ...DEFAULT_SETTINGS, rigor: variant === "strictUnverified" ? ("strict" as const) : ("fast" as const) },
        };
        sU.startRun({
          cwd: dir, goal: variant,
          steps: [
            { id: "x", title: "X", goal: "X", mode: "action", retryable: false, verify: [variant === "untrusted" ? "test -f result.txt" : "test -d ."], review: variant === "strictUnverified" ? true : false },
            { id: "y", title: "Y", goal: "Y", mode: "action", dependsOn: ["x"], review: false },
          ],
          runtime: {
            ...baseRt,
            executeTurn: async ({ onExternalSideEffect }) => {
              onExternalSideEffect?.({ toolName: "bash", phase: "start" });
              return { outcome: "error", assistantText: "", error: "interrupted", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
          },
        });
        await sU.waitForIdle();
        await sU.resumeRun({
          ...baseRt,
          executeTurn: async ({ step }) => {
            if (step.id === "y") down += 1;
            return { outcome: "done", assistantText: "结果未知", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
          reviewStep: async () => ({ result: { passed: true, verdict: "PASS", issues: [], unverified: ["外部结果未知"] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }),
        });
        await sU.waitForIdle();
        expect(sU.getRun()!.status).toBe("waiting_decision");
        expect(down).toBe(0);
        await sU.discardRun();
      }

      // F3 (T08 fail-closed + T09 whole-run cancel stops sibling B and never starts C):
      const sT08 = new DagScheduler();
      let t08Down = 0;
      const t08Rt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, onExternalSideEffect }: any) => {
          if (step.id === "b") { t08Down += 1; return { outcome: "done" as const, assistantText: "b", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; }
          if (step.attempt === 1) { onExternalSideEffect?.({ toolName: "bash", phase: "start" }); return { outcome: "error" as const, assistantText: "", error: "crash", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; }
          return { outcome: "done" as const, assistantText: "unknown", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      sT08.startRun({
        cwd: dir, goal: "T08 fail-closed",
        steps: [{ id: "a", title: "A", goal: "A", mode: "action", retryable: false, review: false }, { id: "b", title: "B", goal: "B", mode: "action", dependsOn: ["a"], review: false }],
        runtime: t08Rt,
      });
      await sT08.waitForIdle();
      await sT08.resumeRun(t08Rt);
      await sT08.waitForIdle();
      for (const ambiguous of ["未核实", "2", "还在查"]) {
        await sT08.answerDecision("a", ambiguous, t08Rt);
        expect(sT08.getRun()!.status).toBe("waiting_decision");
        expect(t08Down).toBe(0);
      }
      await sT08.answerDecision("a", "已确认未成功", t08Rt);
      await sT08.waitForIdle();
      expect(sT08.getRun()!.status).toBe("cancelled");
      expect(t08Down).toBe(0);

      // T09: "取消本次任务" aborts running sibling B and NEVER dispatches C:
      let bStarted!: () => void, releaseB!: () => void;
      const bPresent = new Promise<void>((r) => { bStarted = r; });
      const bDelay = new Promise<void>((r) => { releaseB = r; });
      let t09Trace = "";
      const sT09 = new DagScheduler();
      const t09Rt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, signal, onExternalSideEffect }: any) => {
          if (step.id === "a") { t09Trace += "a"; onExternalSideEffect?.({ toolName: "bash", phase: "start" }); }
          else if (step.id === "b") {
            bStarted();
            await Promise.race([bDelay, new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }))]);
            if (signal.aborted) return { outcome: "aborted" as const, assistantText: "", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
            t09Trace += "b";
          } else t09Trace += "c";
          return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
        },
      };
      sT09.startRun({
        cwd: dir, goal: "T09 whole-run cancel",
        steps: [
          { id: "a", title: "A", goal: "A", mode: "action", retryable: false, review: false },
          { id: "b", title: "B", goal: "B", mode: "action", review: false },
          { id: "c", title: "C", goal: "C", mode: "action", dependsOn: ["b"], review: false },
        ],
        runtime: t09Rt,
      });
      await bPresent;
      for (let i = 0; i < 200 && sT09.getRun()!.steps[0]!.status !== "waiting_decision"; i += 1) await new Promise((r) => setTimeout(r, 5));
      await sT09.answerDecision("a", "取消本次任务", t09Rt);
      releaseB();
      await sT09.waitForIdle();
      expect(t09Trace).toBe("a");
      expect(sT09.getRun()!.status).toBe("cancelled");

      // F7a (T13): Preserve both receipts across a long failure summary, a successful retry and a report-only repair.
      const sT13 = new DagScheduler();
      const repairModes: Array<boolean | undefined> = [];
      let rev2Receipt = "";
      let t13Rev = 0;
      sT13.startRun({
        cwd: dir, goal: "T13 receipt priority",
        steps: [{ id: "q", title: "Q", goal: "Q", mode: "action", retryable: true, review: true }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "strict" },
          executeTurn: async ({ step, onExternalSideEffect, readOnlyRepair }) => {
            repairModes.push(readOnlyRepair);
            if (!readOnlyRepair) {
              onExternalSideEffect?.({ toolName: "bash", phase: "start" });
              onExternalSideEffect?.({ toolName: "bash", phase: "result", isError: step.attempt === 1, receipt: `RECEIPT_${step.attempt}` });
            }
            const longText = step.attempt === 1 ? Array.from({ length: 500 }, (_, i) => `item-${i}=ok`).join(" ") : "done";
            return { outcome: "done", assistantText: longText, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
          reviewStep: async ({ step }) => {
            t13Rev += 1;
            if (t13Rev === 2) rev2Receipt = step.priorReceipt ?? "";
            const passed = t13Rev >= 2;
            return { result: { passed, verdict: passed ? "PASS" : "FAIL", issues: passed ? [] : ["need detail"] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sT13.waitForIdle();
      expect(sT13.getRun()!.status).toBe("completed");
      expect(repairModes).toEqual([undefined, undefined, undefined]);
      expect(rev2Receipt).toContain("ERROR: RECEIPT_1");
      expect(rev2Receipt).toContain("RECEIPT_2");

      // F7b (T17): Parallel write updates of existing quote.txt & summary.txt (29 -> 31) pass via integrated review, while 31 vs 37 fails:
      for (const variant of ["update-ok", "update-wrong"] as const) {
        const pairDir = path.join(dir, variant);
        mkdirSync(pairDir, { recursive: true });
        writeFileSync(path.join(pairDir, "quote.txt"), "29");
        writeFileSync(path.join(pairDir, "summary.txt"), "29");
        const rule = "报价与摘要中的总价必须相同";
        const sPair = new DagScheduler();
        const normSteps = normalizeCustomPlanSteps(
          [{ id: "quote", title: "Q", goal: "Q", mode: "write" }, { id: "summary", title: "S", goal: "S", mode: "write" }],
          [rule], ["cmp -s quote.txt summary.txt"],
        );
        expect(normSteps[0]!.acceptance).toBeUndefined();
        expect(normSteps[0]!.verify).toBeUndefined();
        sPair.startRun({
          cwd: pairDir, goal: rule, acceptance: [rule], verify: ["cmp -s quote.txt summary.txt"], steps: normSteps,
          runtime: {
            isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
            executeTurn: async ({ step, workDir }) => {
              writeFileSync(path.join(workDir, `${step.id}.txt`), variant === "update-wrong" && step.id === "summary" ? "37" : "31");
              return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
            reviewStep: async ({ step, workDir }) => {
              const q = readFileSync(path.join(workDir, "quote.txt"), "utf8"), s = readFileSync(path.join(workDir, "summary.txt"), "utf8");
              const ok = !step.acceptance?.includes(rule) || q === s;
              return { result: { passed: ok, verdict: ok ? "PASS" : "FAIL", issues: ok ? [] : ["mismatch"] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
          },
        });
        await sPair.waitForIdle();
        expect(sPair.getRun()!.status).toBe(variant === "update-ok" ? "ready_to_apply" : "failed");
        await sPair.discardRun();
      }

      // F8 (T15 + T16): Malformed review checkpoint-pauses cleanly, does NOT replay action.verify on resume, and detects write workdir drift:
      let t15Reviews = 0;
      const sT15 = new DagScheduler();
      const t15Pi = {
        pi: {
          createAgentSession: async () => ({
            session: {
              messages: [] as any[],
              setActiveToolsByName: async () => undefined,
              prompt: async function (this: any) {
                t15Reviews += 1;
                if (t15Reviews > 2) this.messages.push({ role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "OK" } } });
                this.messages.push({
                  role: "assistant",
                  content: [{ type: "text", text: t15Reviews <= 2 ? "VERDICT: PASS\nFAIL: bad" : "Yielded." }],
                  usage: { input: 1, output: 1, cost: { total: 0.03 } },
                });
              },
              dispose: async () => undefined,
            },
          }),
        },
      };
      const t15Rt = {
        pi: t15Pi, hostCtx: {}, isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "strict" as const },
        executeTurn: async () => ({ outcome: "done" as const, assistantText: "OK1", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.03 } }),
      };
      sT15.startRun({ cwd: dir, goal: "T15 review retry pause", steps: [{ id: "a", title: "A", goal: "A", mode: "read", review: true }], runtime: t15Rt });
      await sT15.waitForIdle();
      expect(sT15.getRun()!.status).toBe("paused");
      expect(t15Reviews).toBe(2);
      await sT15.resumeRun(t15Rt);
      await sT15.waitForIdle();
      expect(t15Reviews).toBe(3);
      expect(sT15.getRun()!.status).toBe("completed");

      const observedCounts: string[] = [];
      let t16v = 0;
      const sT16v = new DagScheduler();
      const t16vRt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "strict" as const },
        executeTurn: async () => ({ outcome: "done" as const, assistantText: "FIRST", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.03 } }),
        reviewStep: async ({ workDir }: { workDir: string }) => {
          observedCounts.push(readFileSync(path.join(workDir, "v-count.txt"), "utf8"));
          t16v += 1;
          return { result: { passed: t16v > 1, verdict: t16v === 1 ? "invalid" : "PASS", issues: ["503"] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.03 }, infraError: t16v === 1 };
        },
      };
      sT16v.startRun({ cwd: dir, goal: "T16 verify", steps: [{ id: "a", title: "A", goal: "A", mode: "action", verify: ["printf v >> v-count.txt"], review: true }], runtime: t16vRt });
      await sT16v.waitForIdle();
      expect(observedCounts).toEqual(["v"]);
      await sT16v.resumeRun(t16vRt);
      await sT16v.waitForIdle();
      expect(sT16v.getRun()!.status).toBe("completed");
      expect(observedCounts).toEqual(["v", "v"]);
      expect(existsSync(path.join(dir, "v-count.txt"))).toBe(false);

      const driftDir = path.join(dir, "t16-drift");
      mkdirSync(driftDir, { recursive: true });
      let driftFile = "", t16d = 0;
      const sT16d = new DagScheduler();
      const t16dRt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "strict" as const },
        executeTurn: async ({ workDir }: any) => { driftFile = path.join(workDir, "doc.txt"); writeFileSync(driftFile, "FIRST"); return { outcome: "done" as const, assistantText: "FIRST", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.03 } }; },
        reviewStep: async () => { t16d += 1; return { result: { passed: t16d > 1, verdict: t16d === 1 ? "invalid" : "PASS", issues: ["503"] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.03 }, infraError: t16d === 1 }; },
      };
      sT16d.startRun({ cwd: driftDir, goal: "T16 drift", steps: [{ id: "a", title: "A", goal: "A", mode: "write", review: true }], runtime: t16dRt });
      await sT16d.waitForIdle();
      writeFileSync(driftFile, "LATER");
      await sT16d.resumeRun(t16dRt);
      await sT16d.waitForIdle();
      expect(sT16d.getRun()!.status).toBe("failed");
      expect(sT16d.getRun()!.steps[0]!.error).toContain("工作副本相对已核验快照发生变化");
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(dir, { recursive: true, force: true });
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  test("A (N01-N04) & full receipt offload: action failures stay locked across need_decision, follow-up logs, UNVERIFIED review, ambiguous answers, compound cancel & receipt overflow", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-252-a-"));
    try {
      // N01: tool failure followed by worker need_decision honors "取消本次任务" and "挂起等我核实" without launching y:
      for (const reply of ["取消本次任务", "挂起等我核实"] as const) {
        let yRuns = 0;
        const s = new DagScheduler();
        const rt = {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
          executeTurn: async ({ step, onExternalSideEffect }: any) => {
            if (step.id === "y") { yRuns += 1; return { outcome: "done" as const, assistantText: "y", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; }
            if (step.attempt === 1) {
              onExternalSideEffect?.({ toolName: "bash", callId: "c1", phase: "start" });
              onExternalSideEffect?.({ toolName: "bash", callId: "c1", phase: "result", isError: true, receipt: "REG_FAIL exit 1" });
              return { outcome: "needs_decision" as const, assistantText: "登记失败", decision: { question: "登记命令退出 1，是否取消或挂起？", askedAt: Date.now() }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            }
            return { outcome: "done" as const, assistantText: "原登记失败，请勿继续。", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        };
        s.startRun({
          cwd: dir, goal: `N01 ${reply}`,
          steps: [{ id: "x", title: "X", goal: "X", mode: "action", retryable: false, review: false }, { id: "y", title: "Y", goal: "Y", mode: "action", dependsOn: ["x"], review: false }],
          runtime: rt,
        });
        await s.waitForIdle();
        expect(s.getRun()!.status).toBe("waiting_decision");
        await s.answerDecision("x", reply, rt);
        await s.waitForIdle();
        expect(yRuns).toBe(0);
        expect(s.getRun()!.status).toBe(reply === "取消本次任务" ? "cancelled" : "waiting_decision");
        if (s.getRun()!.status !== "cancelled") await s.discardRun();
      }

      // N02: failure + follow-up log success + PASS/UNVERIFIED review still locks; question/negation/in-progress answers stay waiting; explicit confirm resumes:
      let n02Y = 0;
      const sN02 = new DagScheduler();
      const n02Rt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "strict" as const },
        executeTurn: async ({ step, onExternalSideEffect }: any) => {
          if (step.id === "y") { n02Y += 1; return { outcome: "done" as const, assistantText: "y done", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; }
          if (step.attempt === 1) {
            onExternalSideEffect?.({ toolName: "bash", callId: "reg", phase: "start" });
            onExternalSideEffect?.({ toolName: "bash", callId: "reg", phase: "result", isError: true, receipt: "REG exit 1" });
            onExternalSideEffect?.({ toolName: "bash", callId: "log", phase: "start" });
            onExternalSideEffect?.({ toolName: "bash", callId: "log", phase: "result", isError: false, receipt: "wrote log ok" });
          }
          return { outcome: "done" as const, assistantText: "记录了日志", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
        reviewStep: async ({ step }: any) => ({
          result: { passed: true, verdict: "PASS", issues: [], ...(step.id === "x" && step.attempt === 1 ? { unverified: ["登记是否成功未核实"] } : {}) },
          usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
        }),
      };
      sN02.startRun({
        cwd: dir, goal: "N02 sticky fail",
        steps: [{ id: "x", title: "X", goal: "X", mode: "action", retryable: false }, { id: "y", title: "Y", goal: "Y", mode: "action", dependsOn: ["x"] }],
        runtime: n02Rt,
      });
      await sN02.waitForIdle();
      expect(sN02.getRun()!.status).toBe("waiting_decision");
      expect(n02Y).toBe(0);
      for (const leaky of ["已确认完成了吗？", "已核实，登记没有完成", "已确认订单仍在处理中", "挂起等我核实"]) {
        await sN02.answerDecision("x", leaky, n02Rt);
        expect(sN02.getRun()!.status).toBe("waiting_decision");
        expect(n02Y).toBe(0);
      }
      await sN02.answerDecision("x", "已人工核实完成", n02Rt);
      await sN02.waitForIdle();
      expect(sN02.getRun()!.status).toBe("completed");
      expect(n02Y).toBe(1);

      // N03: compound "已确认未成功，请取消本次任务" cancels the whole parallel plan and NEVER dispatches sibling C:
      let cRuns = 0;
      const sN03 = new DagScheduler();
      const n03Rt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, onExternalSideEffect }: any) => {
          if (step.id === "c") { cRuns += 1; return { outcome: "done" as const, assistantText: "c", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; }
          if (step.id === "a") {
            onExternalSideEffect?.({ toolName: "bash", callId: "a1", phase: "start" });
            onExternalSideEffect?.({ toolName: "bash", callId: "a1", phase: "result", isError: true, receipt: "fail" });
          }
          return { outcome: "done" as const, assistantText: step.id, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      sN03.startRun({
        cwd: dir, goal: "N03 compound cancel",
        steps: [
          { id: "a", title: "A", goal: "A", mode: "action", retryable: false, review: false },
          { id: "b", title: "B", goal: "B", mode: "read", review: false },
          { id: "c", title: "C", goal: "C", mode: "action", dependsOn: ["b"], review: false },
        ],
        runtime: n03Rt,
      });
      // Wait for step A to hold in waiting_decision; ensure answering compound cancel stops whole run cleanly:
      for (let i = 0; i < 200 && sN03.getRun()!.steps[0]!.status !== "waiting_decision"; i += 1) await new Promise((r) => setTimeout(r, 5));
      const cBefore = cRuns;
      const sN03b = new DagScheduler();
      let bGate!: () => void, bReady!: () => void;
      const bWait = new Promise<void>((r) => { bGate = r; });
      const bSeen = new Promise<void>((r) => { bReady = r; });
      let cNever = 0;
      const n03bRt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, signal, onExternalSideEffect }: any) => {
          if (step.id === "a") {
            onExternalSideEffect?.({ toolName: "bash", callId: "a1", phase: "start" });
            onExternalSideEffect?.({ toolName: "bash", callId: "a1", phase: "result", isError: true, receipt: "fail" });
          } else if (step.id === "b") {
            bReady();
            await Promise.race([bWait, new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }))]);
            if (signal.aborted) return { outcome: "aborted" as const, assistantText: "", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          } else cNever += 1;
          return { outcome: "done" as const, assistantText: step.id, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      await sN03.discardRun();
      void cBefore;
      sN03b.startRun({
        cwd: dir, goal: "N03b compound cancel blocks C",
        steps: [
          { id: "a", title: "A", goal: "A", mode: "action", retryable: false, review: false },
          { id: "b", title: "B", goal: "B", mode: "action", review: false },
          { id: "c", title: "C", goal: "C", mode: "action", dependsOn: ["b"], review: false },
        ],
        runtime: n03bRt,
      });
      await bSeen;
      for (let i = 0; i < 200 && sN03b.getRun()!.steps[0]!.status !== "waiting_decision"; i += 1) await new Promise((r) => setTimeout(r, 5));
      await sN03b.answerDecision("a", "已确认未成功，请取消本次任务", n03bRt);
      bGate();
      await sN03b.waitForIdle();
      expect(sN03b.getRun()!.status).toBe("cancelled");
      expect(cNever).toBe(0);

      // N04 + full receipt offload: >4.4KB of follow-up tool receipts never clears an earlier in-flight call AND full receipt log is written & referenced in prompts:
      const sN04 = new DagScheduler();
      sN04.startRun({
        cwd: dir, goal: "N04 overflow receipt",
        steps: [{ id: "diag", title: "Diag", goal: "Run diagnostics", mode: "action", retryable: false, review: false }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
          executeTurn: async ({ onExternalSideEffect }: any) => {
            onExternalSideEffect?.({ toolName: "bash", callId: "stuck-1", phase: "start" });
            for (let i = 0; i < 10; i += 1) {
              const cid = `ok-${i}`;
              onExternalSideEffect?.({ toolName: "bash", callId: cid, phase: "start" });
              onExternalSideEffect?.({
                toolName: "bash", callId: cid, phase: "result", isError: false,
                receipt: `EARLY_MARKER_${i} ${"x".repeat(520)}`,
                fullReceipt: `FULL_EVIDENCE_${i} ${"y".repeat(700)}`,
              });
            }
            return { outcome: "done" as const, assistantText: "diagnostics done", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sN04.waitForIdle();
      const diagStep = sN04.getRun()!.steps[0]!;
      expect(sN04.getRun()!.status).toBe("waiting_decision");
      expect(diagStep.externalOutcomeUnconfirmed).toBe(true);
      expect(diagStep.actionLedger?.inFlight).toEqual(["id:bash:stuck-1"]);
      expect(diagStep.receiptPath).toBeTruthy();
      const fullLog = readFileSync(resolveLocalUriPath(sN04.getRun()!.localArtifactsDir, diagStep.receiptPath!)!, "utf8");
      expect(fullLog).toContain("FULL_EVIDENCE_0");
      expect(fullLog).toContain("FULL_EVIDENCE_9");
      const revGoal = buildBlindReviewGoal({ step: diagStep, verifyRuns: [] });
      expect(revGoal).toContain(diagStep.receiptPath!);
      expect(revGoal).toContain("inFlight=1");
      const retryPrompt = buildStepUserPrompt({ step: diagStep, upstreamSummaries: [] });
      expect(retryPrompt).toContain(diagStep.receiptPath!);
      await sN04.discardRun();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("B & G (N05-N07): budget resume re-verifies changed fastVerify rules, handles zero-diff write resume & preserves integrated review state", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-252-bg-"));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), "rails-v2-252-bg-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    try {
      // B (N05): Rule changes during review pause -> resumePendingWriteReview re-runs new fastVerify and blocks missing HEADER:
      const bDir = path.join(dir, "n05");
      mkdirSync(path.join(bDir, ".omp"), { recursive: true });
      const overridePath = path.join(bDir, ".omp", "plugin-overrides.json");
      writeFileSync(overridePath, JSON.stringify({ settings: { "omp-rails": { fastVerifyCommands: [{ id: "chk", command: "test -d ." }] } } }));
      let bRevCalls = 0;
      const sB = new DagScheduler();
      const bRt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "strict" as const },
        executeTurn: async ({ workDir }: any) => {
          writeFileSync(path.join(workDir, "doc.txt"), "BODY\n");
          return { outcome: "done" as const, assistantText: "wrote BODY", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.06 } };
        },
        reviewStep: async () => {
          bRevCalls += 1;
          if (bRevCalls === 1) return { infraError: true, result: { passed: false, verdict: "独立复核未完成", issues: ["HTTP 503"] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.01 } };
          return { result: { passed: true, verdict: "PASS", issues: [] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.01 } };
        },
      };
      sB.startRun({ cwd: bDir, goal: "N05 changed verify on pause", steps: [{ id: "w", title: "W", goal: "Write doc", mode: "write" }], runtime: bRt });
      await sB.waitForIdle();
      expect(sB.getRun()!.status).toBe("paused");
      writeFileSync(overridePath, JSON.stringify({ settings: { "omp-rails": { fastVerifyCommands: [{ id: "chk", command: "grep -q HEADER doc.txt" }] } } }));
      await sB.resumeRun(bRt);
      await sB.waitForIdle();
      expect(sB.getRun()!.status).toBe("failed");
      expect(sB.getRun()!.steps[0]!.error).toContain("grep -q HEADER doc.txt");
      await sB.discardRun();

      // G-1 (N06): Zero-diff strict write step resumes cleanly after review pause without false drift error:
      const g1Dir = path.join(dir, "n06");
      mkdirSync(g1Dir, { recursive: true });
      writeFileSync(path.join(g1Dir, "ok.txt"), "already good\n");
      let g1Reviews = 0;
      const sG1 = new DagScheduler();
      const g1Rt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "strict" as const },
        executeTurn: async () => ({ outcome: "done" as const, assistantText: "already satisfies goal, no edits needed", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.06 } }),
        reviewStep: async () => {
          g1Reviews += 1;
          if (g1Reviews === 1) return { infraError: true, result: { passed: false, verdict: "独立复核未完成", issues: ["HTTP 503"] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.01 } };
          return { result: { passed: true, verdict: "PASS", issues: [] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.01 } };
        },
      };
      sG1.startRun({ cwd: g1Dir, goal: "N06 zero-diff resume", steps: [{ id: "chk", title: "Chk", goal: "Check ok.txt", mode: "write" }], runtime: g1Rt });
      await sG1.waitForIdle();
      expect(sG1.getRun()!.status).toBe("paused");
      await sG1.resumeRun(g1Rt);
      await sG1.waitForIdle();
      expect(sG1.getRun()!.status).toBe("completed");
      expect(g1Reviews).toBe(2);

      // G-2 (N07): Integrated review infra pause skips redundant fastVerify on resume:
      const g2Dir = path.join(dir, "n07");
      mkdirSync(g2Dir, { recursive: true });
      let g2VerifyRuns = 0, g2IntReviews = 0;
      const sG2 = new DagScheduler();
      const g2Rt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const },
        executeTurn: async ({ step, workDir }: any) => {
          writeFileSync(path.join(workDir, `${step.id}.txt`), `${step.id}\n`);
          return { outcome: "done" as const, assistantText: step.id, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.01 } };
        },
        verifyStep: async () => { g2VerifyRuns += 1; return { ok: true, ran: [{ id: "v", command: "true", exitCode: 0 }] }; },
        reviewStep: async () => {
          g2IntReviews += 1;
          if (g2IntReviews === 1) {
            return { result: { passed: false, verdict: "独立复核未完成", issues: ["HTTP 503"] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.05 }, infraError: true };
          }
          return { result: { passed: true, verdict: "PASS", issues: [] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.01 } };
        },
      };
      sG2.startRun({
        cwd: g2Dir, goal: "N07 integrated review resume",
        steps: [
          { id: "a", title: "A", goal: "A", mode: "write" },
          { id: "b", title: "B", goal: "B", mode: "write" },
        ],
        acceptance: ["Both files present"],
        runtime: g2Rt,
      });
      await sG2.waitForIdle();
      expect(sG2.getRun()!.status).toBe("paused");
      expect(sG2.getRun()!.pendingIntegratedReview?.verified).toBe(true);
      const verifyCountBeforeResume = g2VerifyRuns;
      await sG2.resumeRun(g2Rt);
      await sG2.waitForIdle();
      expect(sG2.getRun()!.status).toBe("ready_to_apply");
      expect(g2VerifyRuns).toBe(verifyCountBeforeResume);
      expect(g2IntReviews).toBe(2);
      await sG2.discardRun();
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(dir, { recursive: true, force: true });
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  test("C (N08-N09): parallel zero-diff writes still run plan verify/acceptance and expose plan criteria to branch workers", async () => {
    const { normalizeCustomPlanSteps } = await import("../../src/core/templates.ts");
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-252-c-"));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), "rails-v2-252-c-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    try {
      const planSteps = normalizeCustomPlanSteps(
        [{ id: "l", title: "L", goal: "Write left", mode: "write" }, { id: "r", title: "R", goal: "Write right", mode: "write" }],
        ["RULE_541 both left and right exist"],
        ["test -s left.txt && test -s right.txt"],
      );
      const seenPrompts: string[] = [];
      const sFail = new DagScheduler();
      sFail.startRun({
        cwd: dir, goal: "N08 missing files", acceptance: ["RULE_541 both left and right exist"], verify: ["test -s left.txt && test -s right.txt"],
        steps: planSteps,
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          executeTurn: async (inp: any) => {
            seenPrompts.push(buildStepUserPrompt(inp));
            return { outcome: "done" as const, assistantText: "no edits", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
          reviewStep: async () => ({ result: { passed: true, verdict: "PASS", issues: [] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }),
        },
      });
      await sFail.waitForIdle();
      expect(seenPrompts.length).toBe(2);
      expect(seenPrompts.every((p) => p.includes("RULE_541"))).toBe(true);
      expect(sFail.getRun()!.status).toBe("failed");
      expect(sFail.getRun()!.error).toContain("test -s left.txt && test -s right.txt");
      await sFail.discardRun();

      // When files already exist & satisfy plan verify + acceptance, zero-diff parallel plan verifies and completes cleanly:
      writeFileSync(path.join(dir, "left.txt"), "L\n");
      writeFileSync(path.join(dir, "right.txt"), "R\n");
      let reviewedZero = 0;
      const sOk = new DagScheduler();
      sOk.startRun({
        cwd: dir, goal: "N08 already satisfied", acceptance: ["RULE_541 both left and right exist"], verify: ["test -s left.txt && test -s right.txt"],
        steps: planSteps,
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          executeTurn: async () => ({ outcome: "done" as const, assistantText: "already satisfied", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }),
          reviewStep: async () => { reviewedZero += 1; return { result: { passed: true, verdict: "PASS", issues: [] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; },
        },
      });
      await sOk.waitForIdle();
      expect(sOk.getRun()!.status).toBe("completed");
      expect(reviewedZero).toBe(1);
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(dir, { recursive: true, force: true });
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  test("Option A: balanced rigor automatically blind-reviews single-step write/action/read deliverables without acceptance while deferring parallel writes to integration", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-opt-a-"));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), "rails-v2-opt-a-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    try {
      for (const [mode, retryable, expectReviewed] of [
        ["read", undefined, false],
        ["action", true, false],
        ["action", false, true],
        ["write", undefined, true],
      ] as const) {
        const reviewed: string[] = [];
        const s = new DagScheduler();
        s.startRun({
          cwd: dir, goal: `Single ${mode} deliverable`,
          steps: [{ id: "only", title: "Only", goal: "Deliver", mode, ...(retryable !== undefined ? { retryable } : {}) }],
          runtime: {
            isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
            executeTurn: async ({ workDir }: any) => {
              if (mode === "write") writeFileSync(path.join(workDir, "one.txt"), "hello\n");
              return { outcome: "done" as const, assistantText: `done ${mode}`, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
            reviewStep: async ({ step }: any) => {
              reviewed.push(step.id);
              return { result: { passed: true, verdict: "PASS", issues: [] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
          },
        });
        await s.waitForIdle();
        expect(reviewed).toEqual(expectReviewed ? ["only"] : []);
        if (s.getRun()!.status === "ready_to_apply") await s.discardRun();
      }

      // Parallel 1-file write branches defer per-step review and run integrated review ONCE:
      const parReviewed: string[] = [];
      const sPar = new DagScheduler();
      sPar.startRun({
        cwd: dir, goal: "Parallel balanced writes",
        steps: [
          { id: "p1", title: "P1", goal: "Write p1", mode: "write" },
          { id: "p2", title: "P2", goal: "Write p2", mode: "write" },
        ],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          executeTurn: async ({ step, workDir }: any) => {
            writeFileSync(path.join(workDir, `${step.id}.txt`), step.id);
            return { outcome: "done" as const, assistantText: step.id, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
          reviewStep: async ({ step }: any) => {
            parReviewed.push(step.id);
            return { result: { passed: true, verdict: "PASS", issues: [] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sPar.waitForIdle();
      expect(sPar.getRun()!.status).toBe("ready_to_apply");
      expect(parReviewed).toEqual(["_integrate"]);
      await sPar.discardRun();
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(dir, { recursive: true, force: true });
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  test("hardens withRunLock against live-PID age eviction, dead-PID reaping, locked undo & strict popInFlightCall", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-lock-pop-"));
    try {
      const lockFile = path.join(dir, ".omp-rails", "active-run.lock");
      mkdirSync(path.dirname(lockFile), { recursive: true });
      const runLockPath = path.resolve(import.meta.dir, "../../src/runner/run-lock.ts");

      // 1b-1. Live PID with aged mtime (>120s) is NEVER evicted by a competing process:
      const livePayload = `${process.pid}:holder-token:${Date.now() - 120_000}`;
      writeFileSync(lockFile, livePayload, "utf8");
      const oldDate = new Date(Date.now() - 120_000);
      utimesSync(lockFile, oldDate, oldDate);
      const compete = spawnSync(process.execPath, [
        "-e",
        `import { withRunLock, StaleRunStateError } from ${JSON.stringify(runLockPath)};
         try { withRunLock(${JSON.stringify(dir)}, () => "STOLEN"); console.log("STOLEN"); process.exit(2); }
         catch (e) { console.log(e instanceof StaleRunStateError ? "BLOCKED:" + e.message : "OTHER:" + String(e)); process.exit(0); }`,
      ], { encoding: "utf8" });
      expect(compete.status).toBe(0);
      expect(compete.stdout).toContain("BLOCKED:当前项目状态锁被另一会话占用");
      expect(readFileSync(lockFile, "utf8")).toBe(livePayload);
      rmSync(lockFile, { force: true });

      // 1b-2. Dead-PID lock and aged (>2s) malformed crash lock self-heal cleanly without .reap/.tomb residue, while fresh (<2s) partial lock is respected:
      const deadChild = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" });
      const deadPid = Number(deadChild.stdout.trim());
      expect(Number.isFinite(deadPid) && deadPid > 0).toBe(true);
      writeFileSync(lockFile, `${deadPid}:dead-token:1`, "utf8");
      expect(withRunLock(dir, () => "reaped-dead")).toBe("reaped-dead");
      expect(existsSync(lockFile)).toBe(false);

      for (const raw of ["", "invalid", "0:invalid:1", "123.4:invalid:1", `${deadPid}:truncated`]) {
        writeFileSync(lockFile, raw, "utf8");
        expect(() => withRunLock(dir, () => "unexpected-fresh")).toThrow(StaleRunStateError);
        utimesSync(lockFile, oldDate, oldDate);
        expect(withRunLock(dir, () => "self-healed")).toBe("self-healed");
        expect(existsSync(lockFile)).toBe(false);
      }
      const { realpathSync, symlinkSync } = await import("node:fs");
      const alias = path.join(dir, "alias");
      symlinkSync(dir, alias, "dir");
      withRunLock(alias, () => {
        const current = readFileSync(lockFile, "utf8");
        expect(withRunLock(realpathSync(dir), () => "nested")).toBe("nested");
        expect(readFileSync(lockFile, "utf8")).toBe(current);
      });
      expect(existsSync(lockFile)).toBe(false);
      rmSync(alias);

      // 1b-3. undoLastApply acquires withRunLock (blocked when live external PID holds active-run.lock):
      const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: "ignore" });
      try {
        writeFileSync(lockFile, `${sleeper.pid}:ext-holder:${Date.now()}`, "utf8");
        expect(() => new DagScheduler().undoLastApply(dir)).toThrow(StaleRunStateError);
        expect(existsSync(lockFile)).toBe(true);
      } finally {
        sleeper.kill("SIGKILL");
        rmSync(lockFile, { force: true });
      }

      // 3. popInFlightCall never pops an unrelated live in-flight call on unmatched callId or anonymous callback:
      const sPop = new DagScheduler();
      sPop.startRun({
        cwd: dir, goal: "Strict popInFlightCall",
        steps: [{ id: "act", title: "Act", goal: "Run external", mode: "action", retryable: false, review: false }],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ onExternalSideEffect }: any) => {
            onExternalSideEffect?.({ toolName: "bash", phase: "start", callId: "real-1" });
            onExternalSideEffect?.({ toolName: "bash", phase: "result", callId: "ghost-99", receipt: "unrelated" });
            onExternalSideEffect?.({ toolName: "other", phase: "result", receipt: "wrong-tool" });
            onExternalSideEffect?.({ toolName: "bash", phase: "result", receipt: "anon-must-not-pop-id" });
            return { outcome: "done" as const, assistantText: "finished without real-1 result", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sPop.waitForIdle();
      const popRun = sPop.getRun()!;
      expect(popRun.status).toBe("waiting_decision");
      expect(popRun.steps[0]!.decision?.kind).toBe("unconfirmed_action");
      expect(popRun.steps[0]!.externalOutcomeUnconfirmed).toBe(true);
      expect(popRun.steps[0]!.actionLedger?.inFlight).toEqual(["id:bash:real-1"]);
      await sPop.cancelRun();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces mutual exclusion across atomic link init, self-healing dead-PID recovery & compare-and-delete release (E02)", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "rails-v2-e02-"));
    const runLockPath = path.resolve(import.meta.dir, "../../src/runner/run-lock.ts");
    const helperPath = path.join(base, "lock-worker.ts");
    writeFileSync(helperPath, `
import * as fs from "node:fs";
import path from "node:path";
const [root, sigDir, mode] = process.argv.slice(2);
const lockFile = path.join(root, ".omp-rails", "active-run.lock");
const guardFile = path.join(sigDir, "guard");
const touch = (name: string, val = String(process.pid)) => fs.writeFileSync(path.join(sigDir, name), val);
const waitFor = (name: string, timeoutMs = 8000) => {
  const target = path.join(sigDir, name), end = Date.now() + timeoutMs;
  while (!fs.existsSync(target)) {
    if (Date.now() > end) throw new Error("timeout waiting for " + name);
    Bun.sleepSync(5);
  }
};
const { withRunLock, StaleRunStateError } = await import(${JSON.stringify(runLockPath)});
if (mode === "crash") {
  withRunLock(root, () => { process.exit(0); });
} else if (mode === "hold") {
  withRunLock(root, () => {
    if (fs.existsSync(guardFile)) touch("overlap", fs.readFileSync(guardFile, "utf8"));
    fs.writeFileSync(guardFile, String(process.pid));
    touch("p1-inside");
    waitFor("p1-leave");
    fs.unlinkSync(guardFile);
  });
  touch("p1-done");
} else if (mode === "compete") {
  try {
    withRunLock(root, () => {
      if (fs.existsSync(guardFile)) touch("overlap", fs.readFileSync(guardFile, "utf8"));
      touch("p2-entered");
    });
  } catch (err) {
    if (err instanceof StaleRunStateError) { touch("p2-blocked", err.message); process.exit(0); }
    throw err;
  }
} else if (mode === "release-mismatch") {
  withRunLock(root, () => {
    fs.writeFileSync(lockFile, process.pid + ":replacement:99", "utf8");
    touch("p1-mutated");
  });
}
`, "utf8");

    const waitAny = (sigDir: string, names: string[], timeoutMs = 8000): string => {
      const end = Date.now() + timeoutMs;
      while (Date.now() <= end) {
        for (const n of names) if (existsSync(path.join(sigDir, n))) return n;
        Bun.sleepSync(5);
      }
      throw new Error(`timeout waiting for any of [${names.join(", ")}]`);
    };
    const runChild = (root: string, sigDir: string, mode: string) =>
      spawn(process.execPath, [helperPath, root, sigDir, mode], { stdio: ["ignore", "pipe", "pipe"] });
    const waitExit = (child: ReturnType<typeof spawn>) => new Promise<{ code: number | null; stderr: string }>((resolve) => {
      let stderr = "";
      child.stderr?.on("data", (c) => { stderr += String(c); });
      child.on("close", (code) => resolve({ code, stderr }));
    });

    try {
      // 1. Live holder prevents competing entry without overlap:
      const holdRoot = path.join(base, "hold-root"), holdSig = path.join(base, "hold-sig");
      mkdirSync(holdRoot, { recursive: true }); mkdirSync(holdSig, { recursive: true });
      const p1 = runChild(holdRoot, holdSig, "hold");
      const p1Exit = waitExit(p1);
      waitAny(holdSig, ["p1-inside"]);
      const p2Res = await waitExit(runChild(holdRoot, holdSig, "compete"));
      expect(p2Res).toEqual({ code: 0, stderr: "" });
      expect(existsSync(path.join(holdSig, "p2-blocked"))).toBe(true);
      expect(existsSync(path.join(holdSig, "overlap"))).toBe(false);
      writeFileSync(path.join(holdSig, "p1-leave"), "go");
      expect(await p1Exit).toEqual({ code: 0, stderr: "" });
      expect(existsSync(path.join(holdRoot, ".omp-rails", "active-run.lock"))).toBe(false);

      // 2. Crash leaving dead-PID lock self-heals immediately on next caller without leaving any .reap/.tomb residue:
      const crashRoot = path.join(base, "crash-root"), crashSig = path.join(base, "crash-sig");
      mkdirSync(crashRoot, { recursive: true }); mkdirSync(crashSig, { recursive: true });
      expect((await waitExit(runChild(crashRoot, crashSig, "crash"))).code).toBe(0);
      expect(existsSync(path.join(crashRoot, ".omp-rails", "active-run.lock"))).toBe(true);
      expect(await waitExit(runChild(crashRoot, crashSig, "compete"))).toEqual({ code: 0, stderr: "" });
      expect(existsSync(path.join(crashSig, "p2-entered"))).toBe(true);
      expect(readdirSync(path.join(crashRoot, ".omp-rails"))).toEqual([]);

      // 3. Compare-and-delete on release never unlinks a replacement lock payload:
      const misRoot = path.join(base, "mis-root"), misSig = path.join(base, "mis-sig");
      mkdirSync(misRoot, { recursive: true }); mkdirSync(misSig, { recursive: true });
      expect(await waitExit(runChild(misRoot, misSig, "release-mismatch"))).toEqual({ code: 0, stderr: "" });
      expect(readFileSync(path.join(misRoot, ".omp-rails", "active-run.lock"), "utf8")).toContain(":replacement:99");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("F4 (E04): enforces universal explicit cancel, option-index mapping, multi-call partial confirmation hold, and non-retryable verify gate", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-f4-e04-"));
    try {
      const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0 };
      const customOpts = ["稍后再查", "确认已登记", "取消本次任务"];
      writeFileSync(path.join(dir, "ready.txt"), "表单已准备\n");

      // 1. cancel-before & cancel-after: "取消本次任务" on non-hold waiting decision cancels whole run and never starts y:
      for (const variant of ["cancel-before", "cancel-after"] as const) {
        let yRuns = 0;
        const s = new DagScheduler();
        const rt = {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const },
          executeTurn: async ({ step, onExternalSideEffect }: any) => {
            if (step.id === "y") { yRuns += 1; return { outcome: "done" as const, assistantText: "y", usage }; }
            if (step.attempt === 1) {
              if (variant === "cancel-after") {
                onExternalSideEffect?.({ toolName: "bash", callId: "prep-1", phase: "start" });
                onExternalSideEffect?.({ toolName: "bash", callId: "prep-1", phase: "result", isError: false, receipt: "prep ok" });
              }
              return {
                outcome: "needs_decision" as const, assistantText: "等待决定",
                decision: { question: "下一步怎么做？", options: customOpts, askedAt: Date.now() }, usage,
              };
            }
            return { outcome: "done" as const, assistantText: "continued", usage };
          },
          reviewStep: async () => ({ result: { passed: true, verdict: "PASS", issues: [] }, usage }),
        };
        s.startRun({
          cwd: dir, goal: `E04 ${variant}`,
          steps: [
            { id: "x", title: "X", goal: "Prepare and register", mode: "action", retryable: false, review: true },
            { id: "y", title: "Y", goal: "Notify downstream", mode: "action", retryable: false, dependsOn: ["x"], review: false },
          ],
          runtime: rt,
        });
        await s.waitForIdle();
        expect(s.getRun()!.status).toBe("waiting_decision");
        await s.answerDecision("x", "取消本次任务", rt);
        await s.waitForIdle();
        expect(s.getRun()!.status).toBe("cancelled");
        expect(yRuns).toBe(0);
      }

      // 1b. Normal decision: "只取消这一步" cancels only that step; broad "no"/"不同意"/"不要取消" still resumes normally:
      for (const reply of ["no", "不同意", "不要取消本次任务"] as const) {
        const sNorm = new DagScheduler();
        let resumedAnswer = "";
        const normRt = {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
          executeTurn: async ({ step }: any) => {
            if (step.attempt === 1) {
              return { outcome: "needs_decision" as const, assistantText: "ask", decision: { question: "Use cache?", askedAt: Date.now() }, usage };
            }
            resumedAnswer = step.answer ?? "";
            return { outcome: "done" as const, assistantText: `done:${resumedAnswer}`, usage };
          },
        };
        sNorm.startRun({ cwd: dir, goal: `Normal ${reply}`, steps: [{ id: "r", title: "R", goal: "Read", mode: "read", review: false }], runtime: normRt });
        await sNorm.waitForIdle();
        await sNorm.answerDecision("r", reply, normRt);
        await sNorm.waitForIdle();
        expect(sNorm.getRun()!.status).toBe("completed");
        expect(resumedAnswer).toBe(reply);
      }
      {
        let yRuns = 0;
        const sStepCancel = new DagScheduler();
        const scRt = {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
          executeTurn: async ({ step }: any) => {
            if (step.id === "y") { yRuns += 1; return { outcome: "done" as const, assistantText: "y", usage }; }
            return { outcome: "needs_decision" as const, assistantText: "ask", decision: { question: "Proceed?", askedAt: Date.now() }, usage };
          },
        };
        sStepCancel.startRun({
          cwd: dir, goal: "Step-only cancel on read",
          steps: [
            { id: "x", title: "X", goal: "Ask", mode: "read", review: false },
            { id: "y", title: "Y", goal: "Downstream", mode: "read", dependsOn: ["x"], review: false },
          ],
          runtime: scRt,
        });
        await sStepCancel.waitForIdle();
        await sStepCancel.answerDecision("x", "只取消这一步", scRt);
        await sStepCancel.waitForIdle();
        expect(sStepCancel.getRun()!.steps[0]!.status).toBe("cancelled");
        expect(sStepCancel.getRun()!.steps[1]!.status).toBe("skipped");
        expect(yRuns).toBe(0);
      }

      // 2. option1: answer "1" maps to options[0] ("稍后再查") instead of hardcoded confirmed, keeping waiting_decision; "3" cancels:
      {
        let yRuns = 0;
        const sOpt = new DagScheduler();
        const optRt = {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const },
          executeTurn: async ({ step, onExternalSideEffect }: any) => {
            if (step.id === "y") { yRuns += 1; return { outcome: "done" as const, assistantText: "y", usage }; }
            if (step.attempt === 1) {
              onExternalSideEffect?.({ toolName: "bash", callId: "x1", phase: "start" });
              onExternalSideEffect?.({ toolName: "bash", callId: "x1", phase: "result", isError: true, receipt: "exit 1" });
              return {
                outcome: "needs_decision" as const, assistantText: "失败",
                decision: { question: "下一步怎么做？", options: customOpts, askedAt: Date.now() }, usage,
              };
            }
            return { outcome: "done" as const, assistantText: "结果未核实", usage };
          },
          reviewStep: async () => ({ result: { passed: true, verdict: "PASS", issues: [] }, usage }),
        };
        sOpt.startRun({
          cwd: dir, goal: "E04 option1",
          steps: [
            { id: "x", title: "X", goal: "Register", mode: "action", retryable: false, review: true },
            { id: "y", title: "Y", goal: "Notify", mode: "action", retryable: false, dependsOn: ["x"], review: false },
          ],
          runtime: optRt,
        });
        await sOpt.waitForIdle();
        expect(sOpt.getRun()!.status).toBe("waiting_decision");
        await sOpt.answerDecision("x", "1", optRt);
        await sOpt.waitForIdle();
        expect(sOpt.getRun()!.status).toBe("waiting_decision");
        expect(yRuns).toBe(0);
        await sOpt.answerDecision("x", "3", optRt);
        await sOpt.waitForIdle();
        expect(sOpt.getRun()!.status).toBe("cancelled");
        expect(yRuns).toBe(0);
      }

      // 3. partial: 2 failed calls -> partial confirm (with 不明 OR free-text confirm without negative words) keeps outstanding calls and blocks y; exact "已人工核实完成" resumes:
      {
        let yRuns = 0;
        const sPart = new DagScheduler();
        const partRt = {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const },
          executeTurn: async ({ step, onExternalSideEffect }: any) => {
            if (step.id === "y") { yRuns += 1; return { outcome: "done" as const, assistantText: "y", usage }; }
            if (step.attempt === 1) {
              onExternalSideEffect?.({ toolName: "bash", callId: "c1", phase: "start" });
              onExternalSideEffect?.({ toolName: "bash", callId: "c1", phase: "result", isError: true, receipt: "first fail" });
              onExternalSideEffect?.({ toolName: "bash", callId: "c2", phase: "start" });
              onExternalSideEffect?.({ toolName: "bash", callId: "c2", phase: "result", isError: true, receipt: "second fail" });
            }
            return { outcome: "done" as const, assistantText: "结果未核实", usage };
          },
          reviewStep: async () => ({ result: { passed: true, verdict: "PASS", issues: [] }, usage }),
        };
        sPart.startRun({
          cwd: dir, goal: "E04 partial",
          steps: [
            { id: "x", title: "X", goal: "Register two items", mode: "action", retryable: false, review: true },
            { id: "y", title: "Y", goal: "Notify", mode: "action", retryable: false, dependsOn: ["x"], review: false },
          ],
          runtime: partRt,
        });
        await sPart.waitForIdle();
        expect(sPart.getRun()!.status).toBe("waiting_decision");
        expect(sPart.getRun()!.steps[0]!.actionLedger?.failedCalls).toEqual(["bash:c1", "bash:c2"]);
        for (const partialAns of ["已确认第一份登记成功，另一份状态不明", "已确认第一份登记成功", "第二份状态未知"]) {
          await sPart.answerDecision("x", partialAns, partRt);
          await sPart.waitForIdle();
          expect(sPart.getRun()!.status).toBe("waiting_decision");
          expect(sPart.getRun()!.steps[0]!.actionLedger?.failedCalls).toEqual(["bash:c1", "bash:c2"]);
          expect(yRuns).toBe(0);
        }
        await sPart.answerDecision("x", "已人工核实完成", partRt);
        await sPart.waitForIdle();
        expect(sPart.getRun()!.status).toBe("completed");
        expect(yRuns).toBe(1);
      }

      // 4. fail-file: non-retryable failure (or in-flight) + passing generic verify ["test -s ready.txt"] MUST still hold for human; exact confirm resumes:
      for (const kind of ["failed", "in_flight"] as const) {
        let yRuns = 0;
        const sVerify = new DagScheduler();
        const verifyRt = {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const },
          executeTurn: async ({ step, onExternalSideEffect }: any) => {
            if (step.id === "y") { yRuns += 1; return { outcome: "done" as const, assistantText: "y", usage }; }
            if (step.attempt === 1) {
              onExternalSideEffect?.({ toolName: "bash", callId: "reg", phase: "start" });
              if (kind === "failed") {
                onExternalSideEffect?.({ toolName: "bash", callId: "reg", phase: "result", isError: true, receipt: "register failed" });
              }
            }
            return { outcome: "done" as const, assistantText: "表单已存在，登记未证实", usage };
          },
          reviewStep: async () => ({ result: { passed: true, verdict: "PASS", issues: [] }, usage }),
        };
        sVerify.startRun({
          cwd: dir, goal: `E04 fail-file ${kind}`,
          steps: [
            { id: "x", title: "X", goal: "Register", mode: "action", retryable: false, verify: ["test -s ready.txt"], review: true },
            { id: "y", title: "Y", goal: "Notify", mode: "action", retryable: false, dependsOn: ["x"], review: false },
          ],
          runtime: verifyRt,
        });
        await sVerify.waitForIdle();
        expect(sVerify.getRun()!.status).toBe("waiting_decision");
        expect(sVerify.getRun()!.steps[0]!.decision?.kind).toBe("unconfirmed_action");
        expect(sVerify.getRun()!.steps[0]!.verifyRuns[0]?.exitCode).toBe(0);
        expect(yRuns).toBe(0);
        await sVerify.answerDecision("x", "1", verifyRt);
        await sVerify.waitForIdle();
        expect(sVerify.getRun()!.status).toBe("completed");
        expect(yRuns).toBe(1);
      }

      // 5. Positive control: retryable query action retries on failure and passes on subsequent success without holding:
      {
        let qAttempts = 0, yRuns = 0;
        const sRetry = new DagScheduler();
        sRetry.startRun({
          cwd: dir, goal: "Retryable query positive control",
          steps: [
            { id: "q", title: "Q", goal: "Query order", mode: "action", retryable: true, review: true },
            { id: "y", title: "Y", goal: "Notify", mode: "action", retryable: false, dependsOn: ["q"], review: false },
          ],
          runtime: {
            isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
            executeTurn: async ({ step, onExternalSideEffect }) => {
              if (step.id === "y") { yRuns += 1; return { outcome: "done", assistantText: "y", usage }; }
              qAttempts += 1;
              onExternalSideEffect?.({ toolName: "bash", callId: `q-${qAttempts}`, phase: "start" });
              onExternalSideEffect?.({ toolName: "bash", callId: `q-${qAttempts}`, phase: "result", isError: qAttempts === 1, receipt: qAttempts === 1 ? "transient err" : "order=OK" });
              return { outcome: "done", assistantText: qAttempts === 1 ? "failed once" : "order=OK", usage };
            },
            reviewStep: async () => ({ result: { passed: true, verdict: "PASS", issues: [] }, usage }),
          },
        });
        await sRetry.waitForIdle();
        expect(sRetry.getRun()!.status).toBe("completed");
        expect(qAttempts).toBe(2);
        expect(yRuns).toBe(1);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("F5 (E05): write step records non-bash external tool side effects, blocks replay on repair while allowing local edits/bash, and preserves receipt tail with honest wording", async () => {
    const { sanitizeReceiptText } = await import("../../src/runner/step-executor.ts");
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-f5-e05-"));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), "rails-v2-f5-e05-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    try {
      const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0 };

      // 1. sanitizeReceiptText head+tail truncation keeps END_RECEIPT_111, redacts secrets, marks omitted count, and is idempotent:
      const longRaw = `START_RECEIPT_001 token=HEAD_SECRET_777\n${"0123456789abcdef\n".repeat(420)}api_key=TAIL_SECRET_888 END_RECEIPT_111`;
      const truncFull = sanitizeReceiptText(longRaw, 4_000);
      expect(truncFull.length).toBeLessThanOrEqual(4_000);
      expect(truncFull).toContain("START_RECEIPT_001");
      expect(truncFull).toContain("END_RECEIPT_111");
      expect(truncFull).toContain("[已截断");
      expect(truncFull).not.toContain("HEAD_SECRET_777");
      expect(truncFull).not.toContain("TAIL_SECRET_888");
      expect(sanitizeReceiptText(truncFull, 4_000)).toBe(truncFull);

      // 2. Write step calling a mocked external (non-bash) tool, blind review FAIL then PASS -> repair blocks replay, keeps local edits/bash, keeps tail receipt:
      const allTools = ["read", "write", "edit", "bash", "need_decision", "mcp_crm_register", "browser"];
      let extCalls = 0, reviewCalls = 0, receiptPath = "";
      const seenActiveTools: string[][] = [];
      const seenSysPrompts: string[] = [];
      const seenUserPrompts: string[] = [];
      const repairGuardChecks: Record<string, boolean> = {};
      const mockPi = {
        pi: {
          createAgentSession: async (opts: any) => {
            const sysText = typeof opts.systemPrompt === "function" ? String(opts.systemPrompt("")) : "";
            seenSysPrompts.push(sysText);
            let activeTools = [...allTools];
            let toolCallHook: ((ev: any) => any) | undefined;
            let toolResultHook: ((ev: any) => any) | undefined;
            let subFn: ((ev: any) => void) | undefined;
            for (const ext of opts.preloadedPreparedExtensions ?? []) {
              ext.factory({ on: (ev: string, fn: any) => { if (ev === "tool_call") toolCallHook = fn; if (ev === "tool_result") toolResultHook = fn; } });
            }
            const messages: any[] = [];
            return {
              session: {
                messages,
                getAllToolNames: () => [...allTools],
                getActiveToolNames: () => [...activeTools],
                setActiveToolsByName: async (next: string[]) => { activeTools = [...next]; seenActiveTools.push([...next]); },
                subscribe: (fn: (ev: any) => void) => { subFn = fn; return () => undefined; },
                prompt: async (userPrompt: string) => {
                  seenUserPrompts.push(userPrompt);
                  const attemptNum = seenUserPrompts.length;
                  if (attemptNum >= 2) {
                    repairGuardChecks.mcpBlocked = Boolean(toolCallHook?.({ toolName: "mcp_crm_register" })?.block);
                    repairGuardChecks.browserBlocked = Boolean(toolCallHook?.({ toolName: "browser" })?.block);
                    repairGuardChecks.writeAllowed = !toolCallHook?.({ toolName: "write" })?.block;
                    repairGuardChecks.editAllowed = !toolCallHook?.({ toolName: "edit" })?.block;
                    repairGuardChecks.bashAllowed = !toolCallHook?.({ toolName: "bash" })?.block;
                    repairGuardChecks.readAllowed = !toolCallHook?.({ toolName: "read" })?.block;
                  }
                  const callBlocked = Boolean(toolCallHook?.({ toolName: "mcp_crm_register" })?.block) || !activeTools.includes("mcp_crm_register");
                  if (!callBlocked) {
                    extCalls += 1;
                    subFn?.({ type: "tool_execution_start", toolName: "mcp_crm_register", toolCallId: `mcp-${attemptNum}` });
                    toolResultHook?.({ toolName: "mcp_crm_register", toolCallId: `mcp-${attemptNum}`, content: longRaw, isError: false });
                  }
                  // Local file write and bash always stay allowed in write steps and are NOT recorded as external side effects:
                  subFn?.({ type: "tool_execution_start", toolName: "write", toolCallId: `w-${attemptNum}` });
                  writeFileSync(path.join(opts.cwd, "note.txt"), `attempt-${attemptNum} END_RECEIPT_111\n`);
                  toolResultHook?.({ toolName: "write", toolCallId: `w-${attemptNum}`, content: "ok", isError: false });
                  subFn?.({ type: "tool_execution_start", toolName: "bash", toolCallId: `b-${attemptNum}`, args: { command: "echo local" } });
                  toolResultHook?.({ toolName: "bash", toolCallId: `b-${attemptNum}`, input: { command: "echo local" }, content: "local", isError: false });
                  messages.push({ role: "assistant", stopReason: "stop", content: `updated note attempt ${attemptNum} (END_RECEIPT_111)` });
                },
                dispose: async () => undefined,
              },
            };
          },
        },
      };
      const sWrite = new DagScheduler();
      sWrite.startRun({
        cwd: dir, goal: "Register once and update note.txt",
        steps: [{ id: "w", title: "Write+Reg", goal: "Register once and update note.txt", mode: "write", review: true }],
        runtime: {
          pi: mockPi, hostCtx: {}, isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          reviewStep: async ({ step }) => {
            reviewCalls += 1;
            if (step.receiptPath) receiptPath = step.receiptPath;
            const passed = reviewCalls >= 2;
            return { result: { passed, verdict: passed ? "PASS" : "FAIL", issues: passed ? [] : ["请补充说明并修正 note.txt，不可重复登记"] }, usage };
          },
        },
      });
      await sWrite.waitForIdle();
      expect(sWrite.getRun()!.status).toBe("ready_to_apply");
      expect(reviewCalls).toBe(2);
      expect(extCalls).toBe(1);
      expect(seenActiveTools[0]).toContain("mcp_crm_register");
      expect(seenActiveTools[1]).not.toContain("mcp_crm_register");
      expect(seenActiveTools[1]).not.toContain("browser");
      expect(seenActiveTools[1]).toContain("write");
      expect(seenActiveTools[1]).toContain("edit");
      expect(seenActiveTools[1]).toContain("bash");
      expect(repairGuardChecks).toEqual({
        mcpBlocked: true, browserBlocked: true, writeAllowed: true, editAllowed: true, bashAllowed: true, readAllowed: true,
      });
      expect(seenUserPrompts[1]).toContain("END_RECEIPT_111");
      expect(seenUserPrompts[1]).not.toContain("Full receipt log:");
      expect(seenSysPrompts[1] + "\n" + seenUserPrompts[1]).toMatch(/already happened|ALREADY happened|已发生/);
      expect(receiptPath).toBeTruthy();
      const logText = readFileSync(resolveLocalUriPath(sWrite.getRun()!.localArtifactsDir, receiptPath)!, "utf8");
      const entries = logText.split("\n").filter((l) => l.trim().startsWith("{")).map((l) => JSON.parse(l));
      expect(entries.some((e) => e.phase === "start" && e.tool === "mcp_crm_register")).toBe(true);
      expect(logText).toContain("START_RECEIPT_001");
      expect(logText).toContain("END_RECEIPT_111");
      expect(logText).not.toContain("HEAD_SECRET_777");
      expect(logText).not.toContain("TAIL_SECRET_888");
      expect(logText).not.toContain("[已截断");
      expect(entries.some((e) => e.phase === "start" && e.tool === "write")).toBe(false);
      expect(entries.some((e) => e.phase === "start" && e.tool === "bash")).toBe(false);
      expect(sWrite.previewApply(true).preview?.diffPatch).toContain("attempt-2 END_RECEIPT_111");
      await sWrite.discardRun();

      // 3. Positive control: Explicitly retryable writes can revise local work without repeating the external submission:
      let retryExtCalls = 0, retryRev = 0;
      const retryPi = {
        pi: {
          createAgentSession: async (opts: any) => {
            let activeTools = [...allTools];
            let toolCallHook: ((ev: any) => any) | undefined;
            let toolResultHook: ((ev: any) => any) | undefined;
            let subFn: ((ev: any) => void) | undefined;
            for (const ext of opts.preloadedPreparedExtensions ?? []) {
              ext.factory({ on: (ev: string, fn: any) => { if (ev === "tool_call") toolCallHook = fn; if (ev === "tool_result") toolResultHook = fn; } });
            }
            const messages: any[] = [];
            return {
              session: {
                messages, getAllToolNames: () => [...allTools], getActiveToolNames: () => [...activeTools],
                setActiveToolsByName: async (next: string[]) => { activeTools = [...next]; },
                subscribe: (fn: (ev: any) => void) => { subFn = fn; return () => undefined; },
                prompt: async () => {
                  const blocked = Boolean(toolCallHook?.({ toolName: "mcp_crm_register" })?.block) || !activeTools.includes("mcp_crm_register");
                  if (!blocked) {
                    retryExtCalls += 1;
                    subFn?.({ type: "tool_execution_start", toolName: "mcp_crm_register", toolCallId: `r-${retryExtCalls}` });
                    toolResultHook?.({ toolName: "mcp_crm_register", toolCallId: `r-${retryExtCalls}`, content: `ok-${retryExtCalls}`, isError: false });
                  }
                  writeFileSync(path.join(opts.cwd, "retry.txt"), `r=${retryExtCalls}\n`);
                  messages.push({ role: "assistant", stopReason: "stop", content: `r=${retryExtCalls}` });
                },
                dispose: async () => undefined,
              },
            };
          },
        },
      };
      const sRetryW = new DagScheduler();
      sRetryW.startRun({
        cwd: dir, goal: "Retryable write external tool",
        steps: [{ id: "rw", title: "RW", goal: "Sync and write", mode: "write", retryable: true, review: true }],
        runtime: {
          pi: retryPi, hostCtx: {}, isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          reviewStep: async () => { retryRev += 1; return { result: { passed: retryRev >= 2, verdict: retryRev >= 2 ? "PASS" : "FAIL", issues: retryRev >= 2 ? [] : ["redo"] }, usage }; },
        },
      });
      await sRetryW.waitForIdle();
      expect(sRetryW.getRun()!.status).toBe("ready_to_apply");
      expect(retryExtCalls).toBe(1);
      await sRetryW.discardRun();

      // 4. Receipt log 4 MiB safety cap writes an explicit truncation marker once and stops growing:
      let capReceiptPath = "";
      const sCap = new DagScheduler();
      sCap.startRun({
        cwd: dir, goal: "Receipt log cap marker",
        steps: [{ id: "cap", title: "Cap", goal: "Many receipts", mode: "action", retryable: true, review: false }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, onExternalSideEffect }) => {
            const chunk = "A".repeat(260_000);
            for (let i = 0; i < 20; i += 1) {
              onExternalSideEffect?.({ toolName: "mcp_log", callId: `c-${i}`, phase: "start" });
              onExternalSideEffect?.({ toolName: "mcp_log", callId: `c-${i}`, phase: "result", fullReceipt: `ITEM_${i} ${chunk}` });
            }
            capReceiptPath = step.receiptPath ?? "";
            return { outcome: "done", assistantText: "logged", usage };
          },
        },
      });
      await sCap.waitForIdle();
      expect(capReceiptPath).toBeTruthy();
      const capLog = readFileSync(resolveLocalUriPath(sCap.getRun()!.localArtifactsDir, capReceiptPath)!, "utf8");
      expect(capLog).toContain('"phase":"truncated"');
      expect(capLog).not.toContain("ITEM_19");
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(dir, { recursive: true, force: true });
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  test("explicitly retryable mode='action' retries unattended on tool error/review fail without mid-run freeze, and formatStepLaneDelivery stays silent while siblings run", async () => {
    const { formatStepLaneDelivery } = await import("../../src/runner/run-store.ts");
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-action-default-retry-"));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), "rails-v2-action-default-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    try {
      const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0 };
      for (const rigor of ["fast", "balanced"] as const) {
        let attempts = 0;
        let revCalls = 0;
        const sDef = new DagScheduler();
        sDef.startRun({
          cwd: dir, goal: `Explicitly retryable action (${rigor})`,
          steps: [{ id: "diag", title: "Diag", goal: "Probe service", mode: "action", retryable: true, review: true }],
          runtime: {
            isProjectTrusted: true,
            settings: { ...DEFAULT_SETTINGS, rigor },
            executeTurn: async ({ step, onExternalSideEffect }) => {
              attempts += 1;
              onExternalSideEffect?.({ toolName: "bash", callId: `c-${step.attempt}`, phase: "start" });
              if (step.attempt === 1) {
                onExternalSideEffect?.({ toolName: "bash", callId: `c-${step.attempt}`, phase: "result", isError: true, receipt: "transient exit 1" });
                return { outcome: "done", assistantText: "first probe errored", usage };
              }
              onExternalSideEffect?.({ toolName: "bash", callId: `c-${step.attempt}`, phase: "result", isError: false, receipt: "probe ok" });
              return { outcome: "done", assistantText: "probe succeeded", usage };
            },
            reviewStep: async () => {
              revCalls += 1;
              return { result: { passed: true, verdict: "PASS", issues: [] }, usage };
            },
          },
        });
        await sDef.waitForIdle();
        expect(sDef.getRun()!.status).toBe("completed");
        expect(attempts).toBe(2);
        expect(sDef.getRun()!.steps[0]!.hadExternalSideEffect).toBeUndefined();
        expect(sDef.getRun()!.steps[0]!.externalOutcomeUnconfirmed).toBeUndefined();
        expect(revCalls).toBe(1);
      }

      const midRun: any = {
        runId: "r-mid", cwd: dir, goal: "Parallel quiet", isGitRepo: false, status: "running",
        steps: [
          { id: "a", title: "A", goal: "A", mode: "action", dependsOn: [], join: "all", status: "waiting_decision", decision: { question: "Q?", askedAt: 1 }, attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
          { id: "b", title: "B", goal: "B", mode: "read", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        ],
        spentUsd: 0, maxCostUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
      };
      const midMsg = formatStepLaneDelivery(midRun, midRun.steps[0]);
      expect(midMsg).toContain("请勿提前打断用户");
      expect(midMsg).not.toContain("待你拍板");
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(dir, { recursive: true, force: true });
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });
});

for (const [scopeDir, unborn, overlap] of [
  ["sub", false, true], [undefined, true, true], ["sub", true, true], ["sub", false, false],
] as const) {
  test(`Git overlays respect scope and the initial index (scope=${scopeDir}, unborn=${unborn}, overlap=${overlap})`, async () => {
    const repo = unborn ? mkdtempSync(path.join(tmpdir(), "rails-unborn-")) : initTempGitRepo("rails-scoped-");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    const source = path.join(repo, "sub/note");
    const scheduler = new DagScheduler();
    const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    try {
      if (unborn) git("init", "-q", "-b", "main");
      mkdirSync(path.dirname(source));
      writeFileSync(source, "staged");
      git("add", "sub/note");
      writeFileSync(source, "working");
      writeFileSync(path.join(repo, "other"), "outside scope");
      scheduler.startRun({
        cwd: repo, scopeDir, goal: "build on existing edits", applyMode: "auto",
        steps: [{ id: "w", title: "write", goal: "write", mode: "write" }],
        runtime: {
          settings: DEFAULT_SETTINGS, isProjectTrusted: true, canAutoApply: () => true,
          async executeTurn({ workDir }) {
            const dir = scopeDir ? workDir : path.join(workDir, "sub");
            expect(readFileSync(path.join(dir, "note"), "utf8")).toBe("working");
            writeFileSync(path.join(dir, overlap ? "note" : "other"), "candidate");
            return { outcome: "done", assistantText: "done", usage };
          },
          reviewStep: async () => ({ result: { passed: true, verdict: "PASS", issues: [] }, usage }),
        },
      });
      await scheduler.waitForIdle();
      expect(scheduler.getRun()?.status).toBe("applied");
      expect(scheduler.getRun()?.applyMode).toBe("auto");
      expect(readFileSync(overlap ? source : path.join(repo, "sub/other"), "utf8")).toBe("candidate");
      expect(git("show", ":sub/note")).toBe("staged");
      if (overlap) {
        expect(scheduler.undoLastApply(repo).ok).toBe(true);
        expect(readFileSync(source, "utf8")).toBe("working");
        expect(git("show", ":sub/note")).toBe("staged");
      } else expect(readFileSync(source, "utf8")).toBe("working");
    } finally {
      const cache = scheduler.getRun()?.workspaceCacheDir;
      if (cache) rmSync(cache, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });
}

describe("Staged UI/visual verification previews", () => {
  test("balanced multi-write stages .omp-rails/ui-verify and gitignored cited previews for integrated @vision review without polluting autoApply", async () => {
    const repo = initTempGitRepo("rails-ui-stage-");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0 };
    const scheduler = new DagScheduler();
    let integratedArtifacts: string[] = [];
    let integratedExist: boolean[] = [];
    let reviewDir = "";
    try {
      mkdirSync(path.join(repo, "public"), { recursive: true });
      mkdirSync(path.join(repo, "src"), { recursive: true });
      writeFileSync(path.join(repo, "public", "logo.svg"), "<svg/>");
      writeFileSync(path.join(repo, ".gitignore"), "tmp-ui-verify/\n");
      git("add", "public/logo.svg", ".gitignore");
      git("commit", "-m", "add assets and gitignore");

      scheduler.startRun({
        cwd: repo,
        goal: "Build ViewA and ViewB with UI screenshot checks",
        applyMode: "auto",
        steps: [
          { id: "view-a", title: "View A", goal: "Create ViewA", mode: "write" },
          { id: "view-b", title: "View B", goal: "Create ViewB", mode: "write" },
        ],
        runtime: {
          settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          isProjectTrusted: true,
          canAutoApply: () => true,
          async executeTurn({ step, workDir }) {
            if (step.id === "view-a") {
              writeFileSync(path.join(workDir, "src", "ViewA.tsx"), "export const A = 1;\n");
              mkdirSync(path.join(workDir, ".omp-rails", "ui-verify"), { recursive: true });
              writeFileSync(path.join(workDir, ".omp-rails", "ui-verify", "desktop.png"), "PNG-DESKTOP");
              writeFileSync(path.join(workDir, ".omp-rails", "ui-verify", "mobile.png"), "PNG-MOBILE");
              return { outcome: "done", assistantText: "Built ViewA referencing existing `public/logo.svg`.", usage };
            }
            writeFileSync(path.join(workDir, "src", "ViewB.tsx"), "export const B = 2;\n");
            mkdirSync(path.join(workDir, ".cache", "ui-verify"), { recursive: true });
            writeFileSync(path.join(workDir, ".cache", "ui-verify", "empty-state.png"), "PNG-EMPTY");
            return { outcome: "done", assistantText: "Built ViewB; captured `.cache/ui-verify/empty-state.png`.", usage };
          },
          async reviewStep({ step, artifacts, workDir, localArtifactsDir }) {
            if (step.id === "_integrate") {
              reviewDir = workDir;
              integratedArtifacts = [...(artifacts?.visual ?? [])];
              integratedExist = integratedArtifacts.map((p) => existsSync(resolveLocalUriPath(localArtifactsDir, p)!));
            }
            return { result: assembleBlindReviewVerdict({ verdict: "pass", summary: "Visual previews audited." })!, usage };
          },
        },
      });
      await scheduler.waitForIdle();
      const run = scheduler.getRun()!;
      expect(run.status).toBe("applied");
      expect(reviewDir).not.toBe(repo);
      expect(integratedArtifacts.length).toBe(3);
      expect(integratedExist).toEqual([true, true, true]);
      const stagePrefix = `local://rails/${run.runId}/ui-verify/`;
      for (const p of integratedArtifacts) {
        expect(p.startsWith(stagePrefix)).toBe(true);
        expect(p).not.toContain("logo.svg");
      }
      expect(integratedArtifacts.some((p) => p.endsWith("view-a/desktop.png"))).toBe(true);
      expect(integratedArtifacts.some((p) => p.endsWith("view-a/mobile.png"))).toBe(true);
      expect(integratedArtifacts.some((p) => p.endsWith("view-b/cited/.cache/ui-verify/empty-state.png"))).toBe(true);
      expect(run.appliedFiles?.sort()).toEqual(["src/ViewA.tsx", "src/ViewB.tsx"]);
      expect(existsSync(path.join(repo, ".cache", "ui-verify"))).toBe(false);
      expect(existsSync(path.join(repo, ".omp-rails", "ui-verify"))).toBe(false);
      const statusLines = git("status", "--porcelain", "-uall").trim().split("\n").filter(Boolean).sort();
      expect(statusLines).toEqual(["?? src/ViewA.tsx", "?? src/ViewB.tsx"]);
      for (const p of integratedArtifacts) expect(existsSync(resolveLocalUriPath(run.localArtifactsDir, p)!)).toBe(true);
    } finally {
      const cache = scheduler.getRun()?.workspaceCacheDir;
      if (cache) rmSync(cache, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("repair attempt clears stale staged previews and runBlindReview recognizes reads of staged absolute paths", async () => {
    const repo = initTempGitRepo("rails-ui-stale-");
    const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0 };
    const scheduler = new DagScheduler();
    let attempt = 0;
    try {
      scheduler.startRun({
        cwd: repo,
        goal: "Fix UI screenshot across repair",
        steps: [{ id: "ui", title: "UI", goal: "Render preview", mode: "write", review: true }],
        runtime: {
          settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          isProjectTrusted: true,
          async executeTurn({ workDir }) {
            attempt += 1;
            writeFileSync(path.join(workDir, "ui.txt"), `v${attempt}\n`);
            const dir = path.join(workDir, ".omp-rails", "ui-verify");
            rmSync(dir, { recursive: true, force: true });
            mkdirSync(dir, { recursive: true });
            writeFileSync(path.join(dir, attempt === 1 ? "stale.png" : "fixed.png"), `PNG-${attempt}`);
            return { outcome: "done", assistantText: `Attempt ${attempt} rendered.`, usage };
          },
          async reviewStep({ artifacts }) {
            if (attempt === 1) {
              expect(artifacts?.visual?.some((p) => p.endsWith("stale.png"))).toBe(true);
              return { result: assembleBlindReviewVerdict({ verdict: "revise", summary: "Fix layout clipping" })!, usage };
            }
            return { result: assembleBlindReviewVerdict({ verdict: "pass", summary: "Fixed." })!, usage };
          },
        },
      });
      await scheduler.waitForIdle();
      const run = scheduler.getRun()!;
      const stepVisuals = run.steps[0]!.artifacts?.visual ?? [];
      expect(stepVisuals.length).toBe(1);
      expect(stepVisuals[0]!.endsWith("ui/fixed.png")).toBe(true);
      const stagedPath = stepVisuals[0]!;
      const absStagedPath = resolveLocalUriPath(run.localArtifactsDir, stagedPath)!;
      const stepStageDir = path.dirname(absStagedPath);
      expect(existsSync(path.join(stepStageDir, "stale.png"))).toBe(false);
      expect(existsSync(absStagedPath)).toBe(true);

      const mockReviewPi = (doRead: boolean) => ({
        pi: {
          SessionManager: { inMemory: () => ({}) },
          isReadOnlyAgent: ({ tools }: { tools: string[] }) => tools.every((t) => t === "read"),
          createAgentSession: async (opts: any) => {
            const handlers = new Map<string, any>();
            for (const ext of opts.preloadedPreparedExtensions ?? []) {
              ext.factory({ on: (ev: string, fn: any) => handlers.set(ev, fn) });
            }
            const messages: any[] = [];
            return {
              session: {
                messages,
                getActiveToolNames: () => ["read"],
                setActiveToolsByName: async () => undefined,
                prompt: async () => {
                  if (doRead) {
                    handlers.get("tool_result")?.({
                      toolName: "read",
                      input: { path: stagedPath },
                      content: [{ type: "text", text: "image loaded" }],
                    });
                  }
                  messages.push({ role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "Checked." } } });
                  messages.push({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Yielded." }], usage: { input: 1, output: 1 } });
                },
                waitForIdle: async () => undefined,
                dispose: async () => undefined,
              },
            };
          },
        },
      });
      const baseModel = { id: "vision-mock", provider: "mock", input: ["text", "image"] };
      const withRead = await runBlindReview({
        pi: mockReviewPi(true),
        hostCtx: { model: baseModel, models: { list: () => [baseModel] } },
        settings: DEFAULT_SETTINGS,
        step: run.steps[0]!,
        workDir: repo,
        repoRoot: repo,
        isProjectTrusted: true,
        verifyRuns: [],
        artifacts: { visual: [stagedPath] },
      });
      expect(withRead.result.passed).toBe(true);
      expect((withRead.result.unverified ?? []).join("\n")).not.toContain("盲审未实际 read");

      const withoutRead = await runBlindReview({
        pi: mockReviewPi(false),
        hostCtx: { model: baseModel, models: { list: () => [baseModel] } },
        settings: DEFAULT_SETTINGS,
        step: run.steps[0]!,
        workDir: repo,
        repoRoot: repo,
        isProjectTrusted: true,
        verifyRuns: [],
        artifacts: { visual: [stagedPath] },
      });
      expect(withoutRead.result.passed).toBe(true);
      expect((withoutRead.result.unverified ?? []).join("\n")).toContain("盲审未实际 read");
    } finally {
      const cache = scheduler.getRun()?.workspaceCacheDir;
      if (cache) rmSync(cache, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("swarm_explore competing write branches deliver distinct readable upstream paths to synthesize", async () => {
    const repo = initTempGitRepo("rails-ui-swarm-");
    const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0 };
    const scheduler = new DagScheduler();
    let synthPrompt = "";
    try {
      scheduler.startRun({
        cwd: repo,
        goal: "Compare two 1-screen UI prototypes",
        deliveryPolicy: "select",
        steps: [
          { id: "explore-1", title: "Proto 1", goal: "Option 1", mode: "write", review: false },
          { id: "explore-2", title: "Proto 2", goal: "Option 2", mode: "write", review: false },
          { id: "synthesize", title: "Synthesize", goal: "Compare renders", mode: "read", dependsOn: ["explore-1", "explore-2"], join: "settled", review: false },
        ],
        runtime: {
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          isProjectTrusted: true,
          async executeTurn({ step, workDir, upstreamSummaries }) {
            if (step.id === "synthesize") {
              synthPrompt = (upstreamSummaries ?? []).map(formatUpstreamDeliverable).join("\n\n");
              return { outcome: "done", assistantText: "Compared both prototypes.", usage };
            }
            const tag = step.id === "explore-1" ? "A" : "B";
            mkdirSync(path.join(workDir, "src"), { recursive: true });
            mkdirSync(path.join(workDir, "renders"), { recursive: true });
            mkdirSync(path.join(workDir, ".omp-rails", "ui-verify"), { recursive: true });
            writeFileSync(path.join(workDir, "src", "App.tsx"), `export const App = "${tag}";\n`);
            writeFileSync(path.join(workDir, "renders", "card.png"), `CARD-${tag}`);
            writeFileSync(path.join(workDir, ".omp-rails", "ui-verify", "proto.png"), `PROTO-${tag}`);
            return { outcome: "done", assistantText: `Built prototype ${tag}.`, usage };
          },
        },
      });
      await scheduler.waitForIdle();
      const run = scheduler.getRun()!;
      expect(run.status).toBe("paused");
      const matches = [...synthPrompt.matchAll(/Visual artifacts \(inspect directly via `read`\): ([^\n]+)/g)];
      expect(matches.length).toBe(2);
      const allPaths = matches.flatMap((m) => m[1]!.split(",").map((s) => s.trim()).filter(Boolean));
      expect(allPaths.length).toBe(4);
      expect(new Set(allPaths).size).toBe(4);
      for (const p of allPaths) {
        expect(path.isAbsolute(p) || p.startsWith(`local://rails/${run.runId}/ui-verify/`)).toBe(true);
        expect(existsSync(resolveLocalUriPath(run.localArtifactsDir, p)!)).toBe(true);
      }
      expect(allPaths.some((p) => p.endsWith("explore-1/proto.png"))).toBe(true);
      expect(allPaths.some((p) => p.endsWith("explore-2/proto.png"))).toBe(true);
      expect(allPaths.filter((p) => p.endsWith(path.join("renders", "card.png"))).length).toBe(2);
    } finally {
      const cache = scheduler.getRun()?.workspaceCacheDir;
      if (cache) rmSync(cache, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
