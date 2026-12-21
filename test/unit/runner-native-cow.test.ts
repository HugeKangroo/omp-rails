import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, readSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { collectUpstreamWriteSteps, resolveCommonWriteAncestor } from "../../src/core/dag-graph.ts";
import { inspectChangedGovernance } from "../../src/core/doc-governance.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { shouldTriggerBlindReview } from "../../src/runner/blind-review.ts";
import { DagScheduler, type ApprovedApplyTarget } from "../../src/runner/dag-scheduler.ts";
import { cowBuildPreview, cowSnapshotTreePath, captureCowManifest, COW_MAX_FILES, cowCheckBaselineDrift, cowFindUnresolvedConflicts, cowSnapshotExists, isValidCowSnapRef, loadCowIgnoreGlobs, resolveCowTargetRoot } from "../../src/runner/cow-manifest.ts";
import { cowListPendingConflictMarkers, cowMergeSnapshots } from "../../src/runner/cow-merge.ts";
import { capturePreApplyBackups, readUndoRecordRaw, restoreLastApplyUndo, rollbackPreApplyUndoRecord, saveApplyUndoRecord } from "../../src/runner/fs-diff.ts";
import { isAllowedCowCacheDir, resolveCowProjectCacheBase } from "../../src/runner/iso-clone.ts";
import { cowCaptureBaseline, cowCreateWorkspace, cowPrepareApply, cowRemoveWorkspace, cowSealStepChanges } from "../../src/runner/native-cow.ts";
import { buildRunApplyPreview, executeRunApply } from "../../src/runner/run-delivery.ts";
import { loadActiveRun, RUN_SCHEMA_VERSION, runStateFilePath } from "../../src/runner/run-lock.ts";
import { resolveDisplayArtifactPaths } from "../../src/runner/run-store.ts";
import { mergeStepsIntoWorkDir, probeWorkspace, resolveSealedArtifactDetail } from "../../src/runner/workspace-driver.ts";

function approveCurrent(scheduler: DagScheduler, isTrusted?: boolean): ApprovedApplyTarget {
  const cur = scheduler.getRun()!;
  let changedFiles: string[] = [];
  try { changedFiles = scheduler.previewApply(isTrusted).preview?.changedFiles ?? []; } catch { changedFiles = []; }
  return {
    runId: cur.runId, revision: cur.revision ?? 0, baseCommit: cur.baseCommit,
    candidateCommit: cur.candidateCommit, verifiedConfigHash: cur.verifiedConfigHash, changedFiles,
  };
}

describe("runner/native-cow & WorkspaceDriver (Git-free CoW isolation)", () => {
  test("CoW previews use relative diff headers without rewriting matching paths or markers in the body", () => {
    const root = mkdtempSync(path.join(tmpdir(), "rails-cow-preview-"));
    const dir = path.join(root, "project");
    const previous = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = path.join(root, "cache with spaces");
    try {
      mkdirSync(dir);
      writeFileSync(path.join(dir, "guide.md"), "-- before\n");
      writeFileSync(path.join(dir, "deleted.md"), "removed\n");
      const { cacheDir, baseCommit } = cowCaptureBaseline(dir, "run-99bcfdaa");
      const { worktreePath } = cowCreateWorkspace({ cacheDir, kind: "step", id: "edit", baseRef: baseCommit });
      const literal = path.join(cowSnapshotTreePath(cacheDir, baseCommit), "guide.md");
      writeFileSync(path.join(worktreePath, "guide.md"), `++ after\n${literal}  \n`);
      rmSync(path.join(worktreePath, "deleted.md"));
      mkdirSync(path.join(worktreePath, "aa"));
      const added = process.platform === "win32" ? "aa/file name.md" : 'aa/计划 "A" $&.md';
      writeFileSync(path.join(worktreePath, added), "added\n");
      writeFileSync(path.join(worktreePath, "b.png"), Buffer.from([0, 1]));

      const { commitSha } = cowSealStepChanges(cacheDir, worktreePath, baseCommit);
      const { diffPatch, changedFiles } = cowBuildPreview(cacheDir, baseCommit, commitSha!);
      expect(changedFiles).toEqual([added, "b.png", "deleted.md", "guide.md"]);
      for (const [a, b] of [
        [JSON.stringify("a/" + added), JSON.stringify("b/" + added)],
        ["a/deleted.md", "b/deleted.md"],
        ["a/guide.md", "b/guide.md"],
      ]) {
        expect(diffPatch).toContain(`diff --git ${a} ${b}\n`);
        expect(diffPatch).toContain(`--- ${a}\n+++ ${b}\n`);
      }
      expect(diffPatch).toContain("+added\n");
      expect(diffPatch).toContain("-removed\n");
      expect(diffPatch).toContain("diff --cow a/b.png b/b.png\nBinary file added");
      expect(diffPatch).toContain(`--- before\n+++ after\n+${literal}  `);
    } finally {
      if (previous === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("runs parallel writes, text 3-way auto-merge, conflict resolution extend, binary conflict block & zero-.git apply/undo", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-cow-par-"));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), "rails-v2-cow-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    try {
      writeFileSync(path.join(dir, "doc.md"), "line1\nline2\nline3\nline4\nline5\n");
      writeFileSync(path.join(dir, "photo.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x01]));
      mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
      writeFileSync(path.join(dir, "node_modules", "pkg", "ignored.js"), "ignored");

      // 1. Parallel branches: disjoint edits + non-overlapping 3-way text merge in doc.md:
      const sMerge = new DagScheduler();
      sMerge.startRun({
        cwd: dir, goal: "Parallel non-Git merge",
        steps: [
          { id: "b1", title: "Top", goal: "Edit top + add a.txt", mode: "write", review: false },
          { id: "b2", title: "Bottom", goal: "Edit bottom + add b.txt", mode: "write", review: false },
        ],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            expect(existsSync(path.join(workDir, "node_modules", "pkg", "ignored.js"))).toBe(true);
            expect(existsSync(path.join(workDir, ".git"))).toBe(false);
            if (step.id === "b1") {
              writeFileSync(path.join(workDir, "doc.md"), "LINE1-B1\nline2\nline3\nline4\nline5\n");
              writeFileSync(path.join(workDir, "a.txt"), "from-b1\n");
            } else {
              writeFileSync(path.join(workDir, "doc.md"), "line1\nline2\nline3\nline4\nLINE5-B2\n");
              writeFileSync(path.join(workDir, "b.txt"), "from-b2\n");
            }
            return { outcome: "done" as const, assistantText: `done ${step.id}`, usage: { inputTokens: 2, outputTokens: 2, costUsd: 0 } };
          },
        },
      });
      await sMerge.waitForIdle();
      expect(sMerge.getRun()!.status).toBe("ready_to_apply");
      expect(sMerge.getRun()!.workspaceDriver).toBe("native_cow");
      expect(existsSync(path.join(dir, ".git"))).toBe(false);
      expect(readFileSync(path.join(dir, "doc.md"), "utf8")).toBe("line1\nline2\nline3\nline4\nline5\n");

      const prev = sMerge.previewApply(true);
      expect(prev.preview?.changedFiles).toEqual(["a.txt", "b.txt", "doc.md"]);
      expect(prev.preview?.diffPatch).toContain("LINE1-B1");
      expect(prev.preview?.diffPatch).toContain("LINE5-B2");

      // Host baseline drift blocks apply fail-closed:
      writeFileSync(path.join(dir, "doc.md"), "human-concurrent-edit\n");
      const driftApply = sMerge.applyChanges(true, approveCurrent(sMerge, true));
      expect(driftApply.ok).toBe(false);
      expect(driftApply.error).toContain("doc.md");

      // Restore host baseline -> apply succeeds -> undo restores cleanly:
      writeFileSync(path.join(dir, "doc.md"), "line1\nline2\nline3\nline4\nline5\n");
      expect(sMerge.applyChanges(true, approveCurrent(sMerge, true)).ok).toBe(true);
      expect(readFileSync(path.join(dir, "doc.md"), "utf8")).toBe("LINE1-B1\nline2\nline3\nline4\nLINE5-B2\n");
      expect(readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("from-b1\n");
      expect(readFileSync(path.join(dir, "b.txt"), "utf8")).toBe("from-b2\n");
      expect(existsSync(path.join(dir, ".git"))).toBe(false);
      expect(sMerge.undoLastApply(dir).ok).toBe(true);
      expect(readFileSync(path.join(dir, "doc.md"), "utf8")).toBe("line1\nline2\nline3\nline4\nline5\n");
      expect(existsSync(path.join(dir, "a.txt"))).toBe(false);

      // 2. Same-line text conflict -> merge fails -> extend conflict-resolution step resolves cleanly:
      const sConf = new DagScheduler();
      const confRt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, workDir }: any) => {
          if (step.id === "c1") writeFileSync(path.join(workDir, "doc.md"), "conflict-A\nline2\nline3\nline4\nline5\n");
          else if (step.id === "c2") writeFileSync(path.join(workDir, "doc.md"), "conflict-B\nline2\nline3\nline4\nline5\n");
          else {
            const raw = readFileSync(path.join(workDir, "doc.md"), "utf8");
            expect(raw).toContain("<<<<<<<");
            writeFileSync(path.join(workDir, "doc.md"), "resolved-AB\nline2\nline3\nline4\nline5\n");
          }
          return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      sConf.startRun({
        cwd: dir, goal: "Conflict resolve in non-Git",
        steps: [
          { id: "c1", title: "C1", goal: "C1", mode: "write", review: false },
          { id: "c2", title: "C2", goal: "C2", mode: "write", review: false },
        ],
        runtime: confRt,
      });
      await sConf.waitForIdle();
      expect(sConf.getRun()!.status).toBe("failed");
      expect(sConf.getRun()!.error).toContain("doc.md");
      sConf.extendRun([{ id: "fix", title: "Fix", goal: "Resolve", mode: "write", dependsOn: ["c1", "c2"], review: false }], confRt);
      await sConf.waitForIdle();
      expect(sConf.getRun()!.status).toBe("ready_to_apply");
      expect(sConf.applyChanges(true, approveCurrent(sConf, true)).ok).toBe(true);
      expect(readFileSync(path.join(dir, "doc.md"), "utf8")).toContain("resolved-AB");
      expect(sConf.undoLastApply(dir).ok).toBe(true);

      // 3. Binary file concurrent edits report explicit conflict instead of mangling bytes:
      const sBin = new DagScheduler();
      sBin.startRun({
        cwd: dir, goal: "Binary conflict",
        steps: [
          { id: "p1", title: "P1", goal: "Edit photo 1", mode: "write", review: false },
          { id: "p2", title: "P2", goal: "Edit photo 2", mode: "write", review: false },
        ],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            writeFileSync(path.join(workDir, "photo.jpg"), Buffer.from([0xff, 0xd8, 0x00, step.id === "p1" ? 0x11 : 0x22]));
            return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sBin.waitForIdle();
      expect(sBin.getRun()!.status).toBe("failed");
      expect(sBin.getRun()!.error).toContain("photo.jpg");
      await sBin.cancelRun();
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(dir, { recursive: true, force: true });
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  test("supports >2MB large binary CoW undo, scopeDir isolation, guardrails (root/home/non-CoW cap) & cold pause/resume", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-cow-big-"));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), "rails-v2-cow-big-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    const prevNonCow = process.env.OMP_RAILS_FORCE_NON_COW;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    try {
      // 1. Guardrails reject filesystem root, $HOME, and escaping scopeDir:
      expect(resolveCowTargetRoot("/").ok).toBe(false);
      expect(resolveCowTargetRoot(homedir()).ok).toBe(false);
      expect(probeWorkspace(dir, "../outside").canWrite).toBe(false);

      // 2. Large (>2MB) binary file in non-Git dir gets CoW undo backup and full byte-for-byte restore:
      const origBin = Buffer.alloc(3 * 1024 * 1024 + 19, 0x41);
      origBin[0] = 0x25; origBin[1] = 0x50; origBin[2] = 0x44; origBin[3] = 0x46; origBin[4] = 0x00;
      const newBin = Buffer.alloc(3 * 1024 * 1024 + 31, 0x42);
      newBin[0] = 0x25; newBin[1] = 0x50; newBin[2] = 0x44; newBin[3] = 0x46; newBin[4] = 0x00;
      writeFileSync(path.join(dir, "visa-pack.pdf"), origBin);

      const sBig = new DagScheduler();
      sBig.startRun({
        cwd: dir, goal: "Update 3MB PDF in non-Git dir",
        steps: [{ id: "pdf", title: "Merge PDF", goal: "Rewrite visa-pack.pdf", mode: "write", review: false }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "visa-pack.pdf"), newBin);
            return { outcome: "done" as const, assistantText: "Updated PDF", usage: { inputTokens: 2, outputTokens: 2, costUsd: 0 } };
          },
        },
      });
      await sBig.waitForIdle();
      const prev = sBig.previewApply(true);
      expect(prev.unrestorableFiles).toEqual([]);
      expect(prev.preview?.diffStat).toContain("binary");
      expect(sBig.applyChanges(true, approveCurrent(sBig, true)).ok).toBe(true);
      expect(readFileSync(path.join(dir, "visa-pack.pdf")).equals(newBin)).toBe(true);
      const undoRes = sBig.undoLastApply(dir);
      expect(undoRes.ok).toBe(true);
      expect(readFileSync(path.join(dir, "visa-pack.pdf")).equals(origBin)).toBe(true);

      // 3. scopeDir isolates only the target subdirectory (ignoring huge sibling asset folder) & preserves governance + undo:
      mkdirSync(path.join(dir, "scripts"), { recursive: true });
      mkdirSync(path.join(dir, "raw-footage"), { recursive: true });
      writeFileSync(path.join(dir, "scripts", "scene.txt"), "v1\n");
      writeFileSync(path.join(dir, "raw-footage", "clip.bin"), "untouched-media");
      const sScope = new DagScheduler();
      sScope.startRun({
        cwd: dir, scopeDir: "scripts", goal: "Edit only scripts/",
        steps: [{ id: "ed", title: "Edit script", goal: "Update scene.txt", mode: "write", review: false }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            expect(existsSync(path.join(workDir, "scene.txt"))).toBe(true);
            expect(existsSync(path.join(workDir, "raw-footage"))).toBe(false);
            writeFileSync(path.join(workDir, "scene.txt"), "v2\n");
            return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sScope.waitForIdle();
      expect(sScope.getRun()!.scopeDir).toBe("scripts");
      expect(sScope.applyChanges(true, approveCurrent(sScope, true)).ok).toBe(true);
      expect(readFileSync(path.join(dir, "scripts", "scene.txt"), "utf8")).toBe("v2\n");
      expect(sScope.undoLastApply(dir).ok).toBe(true);
      expect(readFileSync(path.join(dir, "scripts", "scene.txt"), "utf8")).toBe("v1\n");

      // 4. Non-CoW copy limits fail-closed when exceeded, and fileCount cap works cleanly:
      process.env.OMP_RAILS_FORCE_NON_COW = "1";
      expect(() => cowCaptureBaseline(dir, "run-cap", { limits: { maxFiles: COW_MAX_FILES, maxBytes: 1024 } })).toThrow(/安全上限/);
      expect(() => captureCowManifest(dir, { limits: { maxFiles: 1 } })).toThrow(/隔离上限/);
      delete process.env.OMP_RAILS_FORCE_NON_COW;

      // 5. Cold pause + hydrate + resume works identically on NativeCowDriver:
      const sPause = new DagScheduler();
      let turnN = 0;
      const pauseRt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ workDir }: any) => {
          turnN += 1;
          if (turnN === 1) {
            writeFileSync(path.join(workDir, "draft.txt"), "part1\n");
            return { outcome: "needs_decision" as const, assistantText: "Need choice", decision: { question: "Keep?", askedAt: Date.now() }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          }
          expect(readFileSync(path.join(workDir, "draft.txt"), "utf8")).toBe("part1\n");
          writeFileSync(path.join(workDir, "draft.txt"), "part1+part2\n");
          return { outcome: "done" as const, assistantText: "finished", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      sPause.startRun({
        cwd: dir, goal: "Pause resume in non-Git",
        steps: [{ id: "st", title: "Step", goal: "Draft", mode: "write", review: false }],
        runtime: pauseRt,
      });
      await sPause.waitForIdle();
      expect(sPause.getRun()!.status).toBe("waiting_decision");
      const cold = new DagScheduler();
      expect(cold.hydrate(dir)?.workspaceDriver).toBe("native_cow");
      await cold.answerDecision("st", "Yes, keep", pauseRt);
      await cold.waitForIdle();
      expect(cold.getRun()!.status).toBe("ready_to_apply");
      expect(cold.applyChanges(true, approveCurrent(cold, true)).ok).toBe(true);
      expect(readFileSync(path.join(dir, "draft.txt"), "utf8")).toBe("part1+part2\n");
      expect(cold.undoLastApply(dir).ok).toBe(true);
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      if (prevNonCow === undefined) delete process.env.OMP_RAILS_FORCE_NON_COW;
      else process.env.OMP_RAILS_FORCE_NON_COW = prevNonCow;
      rmSync(dir, { recursive: true, force: true });
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  test("enforces P0/P1/P2 adversarial invariants: symlink/D-F merge, undo/cleanup bounds, partial-apply WAL, diamond LCA, binary conflict gate, scopeDir coords & hygiene", async () => {
    const { execFileSync } = await import("node:child_process");
    const { chmodSync, symlinkSync } = await import("node:fs");
    const { restoreLastApplyUndo } = await import("../../src/runner/fs-diff.ts");
    const { cowCleanupRun } = await import("../../src/runner/native-cow.ts");
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-cow-adv-"));
    const victim = mkdtempSync(path.join(tmpdir(), "rails-v2-cow-victim-"));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), "rails-v2-cow-adv-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    try {
      // P0-1a: Symlink merge escape (b1 creates sub -> victim, b2 writes sub/pwn.txt) is blocked BEFORE apply & never touches victim:
      writeFileSync(path.join(victim, "keep.txt"), "safe\n");
      writeFileSync(path.join(dir, "base.txt"), "base\n");
      const sSym = new DagScheduler();
      sSym.startRun({
        cwd: dir, goal: "Symlink merge escape test",
        steps: [
          { id: "b1", title: "B1", goal: "Symlink sub", mode: "write", review: false },
          { id: "b2", title: "B2", goal: "Write sub/pwn.txt", mode: "write", review: false },
        ],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            if (step.id === "b1") symlinkSync(victim, path.join(workDir, "sub"));
            else { mkdirSync(path.join(workDir, "sub"), { recursive: true }); writeFileSync(path.join(workDir, "sub", "pwn.txt"), "pwned\n"); }
            return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
          reviewStep: async () => ({ result: { passed: true, verdict: "PASS", issues: [] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }),
        },
      });
      await sSym.waitForIdle();
      expect(sSym.getRun()!.status).toBe("failed");
      expect(sSym.getRun()!.error).toContain("sub/pwn.txt");
      expect(existsSync(path.join(victim, "pwn.txt"))).toBe(false);
      await sSym.cancelRun();

      // P0-1b: D/F collision (b1 dir sub/keep.txt vs b2 file sub) reports conflict instead of wiping b1 dir:
      const sDf = new DagScheduler();
      sDf.startRun({
        cwd: dir, goal: "D/F conflict test",
        steps: [
          { id: "d1", title: "D1", goal: "Dir sub", mode: "write", review: false },
          { id: "d2", title: "D2", goal: "File sub", mode: "write", review: false },
        ],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            if (step.id === "d1") { mkdirSync(path.join(workDir, "sub"), { recursive: true }); writeFileSync(path.join(workDir, "sub", "keep.txt"), "keep\n"); }
            else writeFileSync(path.join(workDir, "sub"), "file-sub\n");
            return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sDf.waitForIdle();
      expect(sDf.getRun()!.status).toBe("failed");
      expect(sDf.getRun()!.error).toContain("sub");
      await sDf.cancelRun();

      // P0-2: Tampered undo record targetRoot/undoBlobDir/blobPath & cowCleanupRun outside cache root are rejected fail-closed:
      cowCleanupRun(victim);
      expect(existsSync(path.join(victim, "keep.txt"))).toBe(true);
      mkdirSync(path.join(dir, ".omp-rails"), { recursive: true });
      writeFileSync(path.join(dir, ".omp-rails", "last-apply-undo.json"), JSON.stringify({
        version: 2, runId: "r-evil", appliedAt: 1, targetRoot: victim, undoBlobDir: victim,
        files: [{ relPath: "keep.txt", existed: false, pre: { exists: false }, after: { exists: true, kind: "file", sha256: "x", size: 5, mode: 0o644 } }],
      }));
      const evilTarget = restoreLastApplyUndo(dir);
      expect(evilTarget.ok).toBe(false);
      expect(evilTarget.error).toContain("targetRoot");
      expect(existsSync(path.join(victim, "keep.txt"))).toBe(true);
      const fakeFp = { exists: true, kind: "file" as const, sha256: new Bun.CryptoHasher("sha256").update("base\n").digest("hex"), size: 5, mode: 0o644 };
      writeFileSync(path.join(dir, ".omp-rails", "last-apply-undo.json"), JSON.stringify({
        version: 2, runId: "r-evil2", appliedAt: 1, undoBlobDir: victim,
        files: [{ relPath: "base.txt", existed: true, mode: 0o644, blobPath: path.join(victim, "keep.txt"), pre: fakeFp, after: fakeFp }],
      }));
      const evilBlob = restoreLastApplyUndo(dir);
      expect(evilBlob.ok).toBe(false);
      expect(existsSync(path.join(victim, "keep.txt"))).toBe(true);
      rmSync(path.join(dir, ".omp-rails", "last-apply-undo.json"), { force: true });

      // P0-3: Partial cowApplyPrepared failure preserves last-apply-undo.json and enters apply_failed:
      writeFileSync(path.join(dir, "old.txt"), "orig-old\n");
      mkdirSync(path.join(dir, "locked"), { recursive: true });
      const sPartial = new DagScheduler();
      sPartial.startRun({
        cwd: dir, goal: "Partial apply WAL test",
        steps: [{ id: "w", title: "W", goal: "Del old, add locked/new.txt", mode: "write", review: false }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            rmSync(path.join(workDir, "old.txt"));
            writeFileSync(path.join(workDir, "locked", "new.txt"), "new\n");
            return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sPartial.waitForIdle();
      chmodSync(path.join(dir, "locked"), 0o555);
      let partialRes: { ok: boolean; error?: string };
      try { partialRes = sPartial.applyChanges(true, approveCurrent(sPartial, true)); }
      finally { chmodSync(path.join(dir, "locked"), 0o755); }
      expect(partialRes.ok).toBe(false);
      expect(sPartial.getRun()!.status).toBe("apply_failed");
      expect(existsSync(path.join(dir, ".omp-rails", "last-apply-undo.json"))).toBe(true);
      await sPartial.cancelRun();
      writeFileSync(path.join(dir, "old.txt"), "orig-old\n");
      rmSync(path.join(dir, ".omp-rails", "last-apply-undo.json"), { force: true });

      // P1-1: Diamond DAG (s1 -> [s2a, s2b]) uses LCA snapshot (s1) instead of cow-base:
      writeFileSync(path.join(dir, "doc.md"), "v0\n");
      const sDiamond = new DagScheduler();
      sDiamond.startRun({
        cwd: dir, goal: "Diamond LCA test",
        steps: [
          { id: "s1", title: "S1", goal: "v0 -> v1", mode: "write", review: false },
          { id: "s2a", title: "S2A", goal: "revert doc.md to v0", mode: "write", dependsOn: ["s1"], review: false },
          { id: "s2b", title: "S2B", goal: "add sibling.txt only", mode: "write", dependsOn: ["s1"], review: false },
        ],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            if (step.id === "s1") writeFileSync(path.join(workDir, "doc.md"), "v1\n");
            else if (step.id === "s2a") writeFileSync(path.join(workDir, "doc.md"), "v0\n");
            else writeFileSync(path.join(workDir, "sibling.txt"), "sib\n");
            return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sDiamond.waitForIdle();
      expect(sDiamond.getRun()!.status).toBe("ready_to_apply");
      expect(sDiamond.applyChanges(true, approveCurrent(sDiamond, true)).ok).toBe(true);
      expect(readFileSync(path.join(dir, "doc.md"), "utf8")).toBe("v0\n");
      expect(readFileSync(path.join(dir, "sibling.txt"), "utf8")).toBe("sib\n");
      expect(sDiamond.undoLastApply(dir).ok).toBe(true);

      // P1-2: Binary conflict extend requires removing *.omp-conflict-theirs sidecar before passing:
      writeFileSync(path.join(dir, "img.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
      const sBinFix = new DagScheduler();
      let fixTry = 0;
      const binRt = {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const },
        executeTurn: async ({ step, workDir }: any) => {
          if (step.id === "p1") writeFileSync(path.join(workDir, "img.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x11]));
          else if (step.id === "p2") writeFileSync(path.join(workDir, "img.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x22]));
          else {
            fixTry += 1;
            expect(existsSync(path.join(workDir, "img.png.omp-conflict-theirs"))).toBe(true);
            if (fixTry >= 2) rmSync(path.join(workDir, "img.png.omp-conflict-theirs"));
          }
          return { outcome: "done" as const, assistantText: "resolved", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
        reviewStep: async () => ({ result: { passed: true, verdict: "PASS", issues: [] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }),
      };
      sBinFix.startRun({
        cwd: dir, goal: "Binary conflict extend gate",
        steps: [
          { id: "p1", title: "P1", goal: "P1", mode: "write", review: false },
          { id: "p2", title: "P2", goal: "P2", mode: "write", review: false },
        ],
        runtime: binRt,
      });
      await sBinFix.waitForIdle();
      expect(sBinFix.getRun()!.status).toBe("failed");
      sBinFix.extendRun([{ id: "fix", title: "Fix", goal: "Keep ours", mode: "write", dependsOn: ["p1", "p2"], review: false }], binRt);
      await sBinFix.waitForIdle();
      expect(fixTry).toBe(2);
      expect(sBinFix.getRun()!.status).toBe("ready_to_apply");
      expect(sBinFix.previewApply(true).preview?.changedFiles).toEqual(["img.png"]);
      await sBinFix.discardRun();

      // P1-3: scopeDir in Git subdir resolves relative to cwd & aligns governance symlink + blind review + fastVerify + preview:
      const gitSubRepo = mkdtempSync(path.join(tmpdir(), "rails-v2-scope-git-"));
      try {
        const gEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" };
        execFileSync("git", ["init", "-b", "main"], { cwd: gitSubRepo, env: gEnv });
        mkdirSync(path.join(gitSubRepo, "apps", "web", "public"), { recursive: true });
        mkdirSync(path.join(gitSubRepo, ".omp"), { recursive: true });
        writeFileSync(path.join(gitSubRepo, "apps", "web", "public", "guide.md"), "v1\n");
        symlinkSync("apps/web/public/guide.md", path.join(gitSubRepo, "AGENTS.md"));
        writeFileSync(path.join(gitSubRepo, ".omp", "plugin-overrides.json"), JSON.stringify({
          settings: { "omp-rails": { fastVerifyCommands: [{ id: "scope-check", command: "grep -q v2 apps/web/public/guide.md", when: ["apps/web/public/**/*.md"] }] } },
        }));
        execFileSync("git", ["add", "-A"], { cwd: gitSubRepo, env: gEnv });
        execFileSync("git", ["commit", "-m", "init"], { cwd: gitSubRepo, env: gEnv });
        const pr = probeWorkspace(path.join(gitSubRepo, "apps", "web"), "public");
        expect(pr.canWrite).toBe(true);
        expect(pr.scopeRel).toBe("apps/web/public");
        let scopeReviewed = false;
        const sScopeGov = new DagScheduler();
        sScopeGov.startRun({
          cwd: path.join(gitSubRepo, "apps", "web"), scopeDir: "public", goal: "Edit linked guide",
          steps: [{ id: "g", title: "Edit", goal: "Edit guide.md", mode: "write", review: false }],
          runtime: {
            isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
            executeTurn: async ({ workDir }) => {
              writeFileSync(path.join(workDir, "guide.md"), "v2\n");
              return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
            reviewStep: async () => { scopeReviewed = true; return { result: { passed: true, verdict: "PASS", issues: [] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; },
          },
        });
        await sScopeGov.waitForIdle();
        expect(scopeReviewed).toBe(true);
        expect(sScopeGov.getRun()!.steps[0]!.verifyRuns.some((v) => v.id === "scope-check" && v.exitCode === 0)).toBe(true);
        const scPrev = sScopeGov.previewApply(true);
        expect(scPrev.preview?.changedFiles).toEqual(["apps/web/public/guide.md"]);
        expect(scPrev.governance.sensitiveFiles).toContain("apps/web/public/guide.md");
        expect(scPrev.preview?.diffPatch).toContain("--- a/guide.md\n+++ b/guide.md\n");
        await sScopeGov.discardRun();
      } finally { rmSync(gitSubRepo, { recursive: true, force: true }); }

      // P2-1 + P2-2 + P2-3 + P2-4: Overwriting >2MB undo cleans previous blobDir; D/F replacement succeeds; .gitignore trailing / works; invalid extend leaks no baseline:
      writeFileSync(path.join(dir, ".gitignore"), "coverage/\n");
      mkdirSync(path.join(dir, "pkg", "coverage"), { recursive: true });
      writeFileSync(path.join(dir, "pkg", "coverage", "lcov.info"), "ignored");
      const mIgn = captureCowManifest(dir, { ignoreGlobs: ["coverage/", "**/coverage/"] });
      expect(mIgn.entries["pkg/coverage/lcov.info"]).toBeUndefined();

      const bigA = Buffer.alloc(3 * 1024 * 1024 + 5, 0x31);
      const bigB = Buffer.alloc(3 * 1024 * 1024 + 9, 0x32);
      const bigC = Buffer.alloc(3 * 1024 * 1024 + 13, 0x33);
      writeFileSync(path.join(dir, "big.bin"), bigA);
      const sB1 = new DagScheduler();
      sB1.startRun({
        cwd: dir, goal: "Big 1", steps: [{ id: "w", title: "W", goal: "W", mode: "write", review: false }],
        runtime: { isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, executeTurn: async ({ workDir }) => { writeFileSync(path.join(workDir, "big.bin"), bigB); return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; } },
      });
      await sB1.waitForIdle();
      const run1BlobDir = path.join(resolveCowProjectCacheBase(dir), "undo-blobs", sB1.getRun()!.runId);
      expect(sB1.applyChanges(true, approveCurrent(sB1, true)).ok).toBe(true);
      expect(existsSync(run1BlobDir)).toBe(true);
      const sB2 = new DagScheduler();
      sB2.startRun({
        cwd: dir, goal: "Big 2", steps: [{ id: "w", title: "W", goal: "W", mode: "write", review: false }],
        runtime: { isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, executeTurn: async ({ workDir }) => { writeFileSync(path.join(workDir, "big.bin"), bigC); return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; } },
      });
      await sB2.waitForIdle();
      expect(sB2.applyChanges(true, approveCurrent(sB2, true)).ok).toBe(true);
      expect(existsSync(run1BlobDir)).toBe(false);
      expect(sB2.undoLastApply(dir).ok).toBe(true);

      // P2-2: Dir replaced by regular file applies & undoes cleanly without false baseline drift:
      mkdirSync(path.join(dir, "swapdir"), { recursive: true });
      writeFileSync(path.join(dir, "swapdir", "old.txt"), "inside\n");
      const sSwap = new DagScheduler();
      sSwap.startRun({
        cwd: dir, goal: "Replace dir with file", steps: [{ id: "w", title: "W", goal: "W", mode: "write", review: false }],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            rmSync(path.join(workDir, "swapdir"), { recursive: true, force: true });
            writeFileSync(path.join(workDir, "swapdir"), "now-a-file\n");
            return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sSwap.waitForIdle();
      expect(sSwap.applyChanges(true, approveCurrent(sSwap, true)).ok).toBe(true);
      expect(readFileSync(path.join(dir, "swapdir"), "utf8")).toBe("now-a-file\n");
      expect(sSwap.undoLastApply(dir).ok).toBe(true);
      expect(readFileSync(path.join(dir, "swapdir", "old.txt"), "utf8")).toBe("inside\n");

      // P2-4: Invalid extendRun fails BEFORE initializing CoW baseline:
      const sExtBad = new DagScheduler();
      sExtBad.startRun({
        cwd: dir, goal: "RO then invalid extend", steps: [{ id: "r1", title: "R1", goal: "R1", mode: "read" }],
        runtime: { isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, executeTurn: async () => ({ outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }) },
      });
      await sExtBad.waitForIdle();
      expect(() => sExtBad.extendRun([{ id: "r1", title: "Dup", goal: "Dup", mode: "write" }])).toThrow();
      expect(sExtBad.getRun()!.workspaceCacheDir).toBeUndefined();
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(dir, { recursive: true, force: true });
      rmSync(victim, { recursive: true, force: true });
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  test("closes re-review P0/P1/P2 findings: cacheDir/undo bounds, 3-way LCA, apply_failed undo, F->D, D/F conflict, dangling symlink, scopeDir & mtime", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-rerev-proj-"));
    const victim = mkdtempSync(path.join(tmpdir(), "rails-v2-rerev-victim-"));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), "rails-v2-rerev-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    try {
      writeFileSync(path.join(victim, "keep.txt"), "safe");

      // P0-1: cowRemoveWorkspace & cowCreateWorkspace refuse out-of-cache cacheDir; loadActiveRun rejects forged active-run.json:
      const victimChild = path.join(victim, "child");
      mkdirSync(victimChild, { recursive: true });
      writeFileSync(path.join(victimChild, "data.txt"), "do-not-delete");
      cowRemoveWorkspace(victim, victimChild);
      expect(existsSync(path.join(victimChild, "data.txt"))).toBe(true);
      expect(() => cowCreateWorkspace({ cacheDir: victim, kind: "step", id: "s1", baseRef: "cow-base" })).toThrow("越界隔离缓存目录");
      mkdirSync(path.join(dir, ".omp-rails"), { recursive: true });
      writeFileSync(runStateFilePath(dir), JSON.stringify({
        schemaVersion: RUN_SCHEMA_VERSION, revision: 1, runId: "run-forged", cwd: dir, goal: "g", isGitRepo: false,
        workspaceDriver: "native_cow", workspaceCacheDir: victim, candidateWorktree: victimChild, status: "paused",
        steps: [{ id: "s1", title: "S1", goal: "G", mode: "write", dependsOn: [], join: "all", status: "paused", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 }],
        spentUsd: 0, maxCostUsd: 0, rigor: "fast", createdAt: 1, updatedAt: 1,
      }));
      expect(loadActiveRun(dir)).toBeNull();
      rmSync(runStateFilePath(dir), { force: true });

      // P0-2: targetRoot=".git" / ".GIT" / ".omp-rails" cannot write .git/hooks/pre-commit via undo:
      mkdirSync(path.join(dir, ".git", "hooks"), { recursive: true });
      for (const badRoot of [".git", ".GIT", ".omp-rails"]) {
        writeFileSync(path.join(dir, ".omp-rails", "last-apply-undo.json"), JSON.stringify({
          version: 2, runId: "run-hook", appliedAt: Date.now(), targetRoot: badRoot,
          files: [{ relPath: "hooks/pre-commit", existed: true, mode: 0o755, contentBase64: Buffer.from("#!/bin/sh\necho pwn\n").toString("base64"), after: { exists: false } }],
        }));
        const hookUndo = restoreLastApplyUndo(dir);
        expect(hookUndo.ok).toBe(false);
        expect(existsSync(path.join(dir, ".git", "hooks", "pre-commit"))).toBe(false);
      }
      rmSync(path.join(dir, ".git"), { recursive: true, force: true });
      rmSync(path.join(dir, ".omp-rails", "last-apply-undo.json"), { force: true });

      // P0-3: Asymmetric 3-way diamond A -> B -> [C, D] + A -> E (order [E, C, D]) preserves C's deletion of B's file (no resurrection) & prunes transitive deps:
      const triDir = mkdtempSync(path.join(tmpdir(), "rails-v2-rerev-tri-"));
      try {
        writeFileSync(path.join(triDir, "base.txt"), "v0\n");
        const sTri = new DagScheduler();
        sTri.startRun({
          cwd: triDir, goal: "Asymmetric 3-way diamond",
          steps: [
            { id: "a", title: "A", goal: "A", mode: "write", review: false },
            { id: "e", title: "E", goal: "E", mode: "write", dependsOn: ["a"], review: false },
            { id: "b", title: "B", goal: "B", mode: "write", dependsOn: ["a"], review: false },
            { id: "c", title: "C", goal: "C", mode: "write", dependsOn: ["b"], review: false },
            { id: "d", title: "D", goal: "D", mode: "write", dependsOn: ["b"], review: false },
          ],
          runtime: {
            isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
            executeTurn: async ({ step, workDir }) => {
              if (step.id === "a") writeFileSync(path.join(workDir, "a.txt"), "from-a\n");
              if (step.id === "b") writeFileSync(path.join(workDir, "f.txt"), "from-b\n");
              if (step.id === "c") rmSync(path.join(workDir, "f.txt"), { force: true });
              if (step.id === "d") writeFileSync(path.join(workDir, "d.txt"), "from-d\n");
              if (step.id === "e") writeFileSync(path.join(workDir, "e.txt"), "from-e\n");
              return { outcome: "done" as const, assistantText: step.id, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
          },
        });
        await sTri.waitForIdle();
        expect(sTri.getRun()!.status).toBe("ready_to_apply");
        expect(sTri.applyChanges(true, approveCurrent(sTri, true)).ok).toBe(true);
        expect(existsSync(path.join(triDir, "f.txt"))).toBe(false);
        expect(readFileSync(path.join(triDir, "d.txt"), "utf8")).toBe("from-d\n");
        expect(readFileSync(path.join(triDir, "e.txt"), "utf8")).toBe("from-e\n");
        const fakeTransitive = { id: "t", title: "T", goal: "T", mode: "write" as const, dependsOn: ["a", "b"], join: "all" as const, status: "pending" as const, attempt: 0, changedFiles: [], verifyRuns: [], spentUsd: 0 };
        const up = collectUpstreamWriteSteps(fakeTransitive, sTri.getRun()!.steps);
        expect(up.map((s) => s.id)).toEqual(["b"]);
      } finally { rmSync(triDir, { recursive: true, force: true }); }

      // P1-1 + P2-5: Partial apply_failed captures after-fingerprints so dag_apply(undo) recovers cleanly; !touchedAny failure restores prior valid undo record + blob:
      const walDir = mkdtempSync(path.join(tmpdir(), "rails-v2-rerev-wal-"));
      try {
        const big1 = Buffer.alloc(3 * 1024 * 1024 + 7, 0x41);
        const big2 = Buffer.alloc(3 * 1024 * 1024 + 11, 0x42);
        writeFileSync(path.join(walDir, "big.bin"), big1);
        writeFileSync(path.join(walDir, "old.txt"), "keep-me\n");
        mkdirSync(path.join(walDir, "locked"), { recursive: true });
        const sR1 = new DagScheduler();
        sR1.startRun({
          cwd: walDir, goal: "Run 1 big apply", steps: [{ id: "w", title: "W", goal: "W", mode: "write", review: false }],
          runtime: { isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, executeTurn: async ({ workDir }) => { writeFileSync(path.join(workDir, "big.bin"), big2); return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; } },
        });
        await sR1.waitForIdle();
        const r1BlobDir = path.join(resolveCowProjectCacheBase(walDir), "undo-blobs", sR1.getRun()!.runId);
        expect(sR1.applyChanges(true, approveCurrent(sR1, true)).ok).toBe(true);
        expect(existsSync(r1BlobDir)).toBe(true);

        // !touchedAny rollback restores Run 1's valid last-apply-undo.json & r1BlobDir while deleting Run 2's unused blob:
        const prevRaw = readUndoRecordRaw(walDir);
        const r2Backups = capturePreApplyBackups(walDir, ["big.bin"], { runId: "run-r2-noop", cowUndoCapBytes: 512 * 1024 * 1024 });
        const r2BlobDir = path.join(resolveCowProjectCacheBase(walDir), "undo-blobs", "run-r2-noop");
        saveApplyUndoRecord(walDir, { runId: "run-r2-noop", targetRoot: walDir }, r2Backups, false);
        expect(existsSync(r2BlobDir)).toBe(true);
        rollbackPreApplyUndoRecord(walDir, prevRaw, r2Backups, walDir);
        expect(existsSync(r2BlobDir)).toBe(false);
        expect(existsSync(r1BlobDir)).toBe(true);
        expect(JSON.parse(readUndoRecordRaw(walDir)!).runId).toBe(sR1.getRun()!.runId);

        // Partial failure (deletes old.txt -> fails on locked/new.txt) -> apply_failed -> undo restores old.txt & transitions to cancelled:
        const sPart = new DagScheduler();
        sPart.startRun({
          cwd: walDir, goal: "Partial fail then undo", steps: [{ id: "w", title: "W", goal: "W", mode: "write", review: false }],
          runtime: {
            isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
            executeTurn: async ({ workDir }) => {
              rmSync(path.join(workDir, "old.txt"), { force: true });
              writeFileSync(path.join(workDir, "locked", "new.txt"), "fail-write\n");
              return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
          },
        });
        await sPart.waitForIdle();
        chmodSync(path.join(walDir, "locked"), 0o555);
        try {
          const partRes = sPart.applyChanges(true, approveCurrent(sPart, true));
          expect(partRes.ok).toBe(false);
          expect(sPart.getRun()!.status).toBe("apply_failed");
          expect(existsSync(path.join(walDir, "old.txt"))).toBe(false);
        } finally { chmodSync(path.join(walDir, "locked"), 0o755); }
        const recov = sPart.undoLastApply(walDir);
        expect(recov.ok).toBe(true);
        expect(readFileSync(path.join(walDir, "old.txt"), "utf8")).toBe("keep-me\n");
        expect(sPart.getRun()!.status).toBe("cancelled");
        expect(existsSync(r1BlobDir)).toBe(false);
      } finally { if (existsSync(path.join(walDir, "locked"))) chmodSync(path.join(walDir, "locked"), 0o755); rmSync(walDir, { recursive: true, force: true }); }

      // P1-2: File replaced by nested directory (F -> D) passes baseline drift, applies, and undoes cleanly without ENOTDIR:
      const fdDir = mkdtempSync(path.join(tmpdir(), "rails-v2-rerev-fd-"));
      try {
        writeFileSync(path.join(fdDir, "pkg"), "single-file\n");
        const sFd = new DagScheduler();
        sFd.startRun({
          cwd: fdDir, goal: "F to D refactor", steps: [{ id: "w", title: "W", goal: "W", mode: "write", review: false }],
          runtime: {
            isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
            executeTurn: async ({ workDir }) => {
              rmSync(path.join(workDir, "pkg"), { force: true });
              mkdirSync(path.join(workDir, "pkg", "sub"), { recursive: true });
              writeFileSync(path.join(workDir, "pkg", "sub", "bar.txt"), "split\n");
              return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
          },
        });
        await sFd.waitForIdle();
        expect(sFd.applyChanges(true, approveCurrent(sFd, true)).ok).toBe(true);
        expect(readFileSync(path.join(fdDir, "pkg", "sub", "bar.txt"), "utf8")).toBe("split\n");
        expect(sFd.undoLastApply(fdDir).ok).toBe(true);
        expect(readFileSync(path.join(fdDir, "pkg"), "utf8")).toBe("single-file\n");
      } finally { rmSync(fdDir, { recursive: true, force: true }); }

      // P1-3: Single-branch F->D auto-merges cleanly; ours=file vs theirs=dir/file conflict stages in .omp-conflicts/ without ENOTDIR; dangling symlink sidecar blocks gate:
      const dfMergeDir = mkdtempSync(path.join(tmpdir(), "rails-v2-rerev-dfm-"));
      try {
        writeFileSync(path.join(dfMergeDir, "pkg"), "orig\n");
        const sCleanDf = new DagScheduler();
        sCleanDf.startRun({
          cwd: dfMergeDir, goal: "One-sided F->D merge",
          steps: [
            { id: "b1", title: "B1", goal: "B1", mode: "write", review: false },
            { id: "b2", title: "B2", goal: "B2", mode: "write", review: false },
          ],
          runtime: {
            isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
            executeTurn: async ({ step, workDir }) => {
              if (step.id === "b1") writeFileSync(path.join(workDir, "a.txt"), "ok\n");
              else { rmSync(path.join(workDir, "pkg"), { force: true }); mkdirSync(path.join(workDir, "pkg"), { recursive: true }); writeFileSync(path.join(workDir, "pkg", "new.txt"), "new\n"); }
              return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
          },
        });
        await sCleanDf.waitForIdle();
        expect(sCleanDf.getRun()!.status).toBe("ready_to_apply");
        expect(sCleanDf.applyChanges(true, approveCurrent(sCleanDf, true)).ok).toBe(true);
        expect(readFileSync(path.join(dfMergeDir, "pkg", "new.txt"), "utf8")).toBe("new\n");

        // Real ours=file sub vs theirs=sub/file.txt conflict + dangling symlink sidecar check:
        const sDfConf = new DagScheduler();
        let resolveAttempts = 0;
        sDfConf.startRun({
          cwd: dfMergeDir, goal: "Real D/F + dangling symlink conflict",
          steps: [
            { id: "b1", title: "B1", goal: "B1", mode: "write", review: false },
            { id: "b2", title: "B2", goal: "B2", mode: "write", review: false },
          ],
          runtime: {
            isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
            executeTurn: async ({ step, workDir }) => {
              if (step.id === "b1") { writeFileSync(path.join(workDir, "sub"), "as-file\n"); symlinkSync("./missing-a", path.join(workDir, "sym")); }
              else if (step.id === "b2") { mkdirSync(path.join(workDir, "sub"), { recursive: true }); writeFileSync(path.join(workDir, "sub", "file.txt"), "as-dir\n"); symlinkSync("./missing-b", path.join(workDir, "sym")); }
              else {
                resolveAttempts += 1;
                if (resolveAttempts === 1) {
                  // Must detect BOTH .omp-conflicts/sub__file.txt.omp-conflict-theirs AND dangling sym.omp-conflict-theirs:
                  const pending = cowListPendingConflictMarkers(workDir);
                  expect(pending).toContain("sub/file.txt");
                  expect(pending).toContain("sym");
                  rmSync(path.join(workDir, ".omp-conflicts"), { recursive: true, force: true });
                } else {
                  rmSync(path.join(workDir, "sym.omp-conflict-theirs"), { force: true });
                }
              }
              return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
          },
        });
        await sDfConf.waitForIdle();
        expect(sDfConf.getRun()!.status).toBe("failed");
        sDfConf.extendRun([{ id: "res", title: "Resolve D/F", goal: "Resolve", mode: "write", dependsOn: ["b1", "b2"], review: false }]);
        await sDfConf.waitForIdle();
        expect(sDfConf.getRun()!.status).toBe("ready_to_apply");
        expect(resolveAttempts).toBe(2);
      } finally { rmSync(dfMergeDir, { recursive: true, force: true }); }

      // P1-4: scopeDir blind-review trigger + newly-created workspace-only sensitive symlink in inspectChangedGovernance:
      const govDir = mkdtempSync(path.join(tmpdir(), "rails-v2-rerev-gov-"));
      const workScope = mkdtempSync(path.join(tmpdir(), "rails-v2-rerev-workscope-"));
      try {
        mkdirSync(path.join(govDir, "sub"), { recursive: true });
        writeFileSync(path.join(workScope, "notes.md"), "n\n");
        writeFileSync(path.join(workScope, "AGENTS.md"), "# rules\n");
        symlinkSync("notes.md", path.join(workScope, "AGENTS-link-ignore"));
        symlinkSync("AGENTS.md", path.join(workScope, "helper.md"));
        symlinkSync("../outside.md", path.join(workScope, "escape.md"));
        const dummyStep = { id: "s1", title: "S", goal: "G", mode: "write" as const, review: false, dependsOn: [], join: "all" as const, status: "running" as const, attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 };
        expect(shouldTriggerBlindReview({
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, step: dummyStep,
          changedFiles: ["sub/helper.md"], workDir: workScope, repoRoot: govDir, scopeDir: "sub",
        })).toBe(true);
        const govRes = inspectChangedGovernance({
          cwd: govDir, inspectRoot: workScope, scopeDir: "sub", changedFiles: ["sub/helper.md", "sub/escape.md", "sub/notes.md"], isProjectTrusted: true,
        });
        expect(govRes.sensitiveFiles).toContain("sub/helper.md");
        expect(govRes.sensitiveFiles).toContain("sub/escape.md");
        expect(govRes.sensitiveFiles).not.toContain("sub/notes.md");
      } finally { rmSync(govDir, { recursive: true, force: true }); rmSync(workScope, { recursive: true, force: true }); }

      // P1-5: Unborn Git repo from subdir probes git.root and rejects scopeDir=".git":
      const unbornDir = mkdtempSync(path.join(tmpdir(), "rails-v2-rerev-unborn-"));
      try {
        execFileSync("git", ["init", "-b", "main"], { cwd: unbornDir });
        mkdirSync(path.join(unbornDir, "nested"), { recursive: true });
        expect(probeWorkspace(path.join(unbornDir, "nested"), ".git").canWrite).toBe(false);
        const pUnborn = probeWorkspace(path.join(unbornDir, "nested"));
        expect(pUnborn.driver).toBe("git");
        expect(pUnborn.root).toBe(probeWorkspace(unbornDir).root);
      } finally { rmSync(unbornDir, { recursive: true, force: true }); }

      // P1-7: In-workspace symlink ancestor created after apply aborts undo in precheck BEFORE deleting new files or modifying symlink target:
      const symUndoDir = mkdtempSync(path.join(tmpdir(), "rails-v2-rerev-symundo-"));
      try {
        mkdirSync(path.join(symUndoDir, "dir"), { recursive: true });
        mkdirSync(path.join(symUndoDir, "other"), { recursive: true });
        writeFileSync(path.join(symUndoDir, "dir", "file.txt"), "orig\n");
        const sSu = new DagScheduler();
        sSu.startRun({
          cwd: symUndoDir, goal: "Delete dir/file and add new.txt", steps: [{ id: "w", title: "W", goal: "W", mode: "write", review: false }],
          runtime: {
            isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
            executeTurn: async ({ workDir }) => {
              rmSync(path.join(workDir, "dir", "file.txt"), { force: true });
              writeFileSync(path.join(workDir, "new.txt"), "added\n");
              return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
          },
        });
        await sSu.waitForIdle();
        expect(sSu.applyChanges(true, approveCurrent(sSu, true)).ok).toBe(true);
        symlinkSync("./other", path.join(symUndoDir, "dir"));
        const symUndoRes = sSu.undoLastApply(symUndoDir);
        expect(symUndoRes.ok).toBe(false);
        expect(symUndoRes.driftedFiles).toContain("dir/file.txt");
        expect(existsSync(path.join(symUndoDir, "new.txt"))).toBe(true);
        expect(existsSync(path.join(symUndoDir, "other", "file.txt"))).toBe(false);
      } finally { rmSync(symUndoDir, { recursive: true, force: true }); }

      // P2-3 + P2-4 + P2-6: Root-anchored .gitignore (/config.json), cowFindUnresolvedConflicts symlink skip, and >2MB same-size same-mtime drift detection:
      const p2Dir = mkdtempSync(path.join(tmpdir(), "rails-v2-rerev-p2-"));
      try {
        writeFileSync(path.join(p2Dir, ".gitignore"), "/config.json\n");
        writeFileSync(path.join(p2Dir, "config.json"), "root-ignored\n");
        mkdirSync(path.join(p2Dir, "src"), { recursive: true });
        writeFileSync(path.join(p2Dir, "src", "config.json"), "keep-nested\n");
        const globs = loadCowIgnoreGlobs(p2Dir);
        const man = captureCowManifest(p2Dir, { ignoreGlobs: globs });
        expect(man.entries["config.json"]).toBeUndefined();
        expect(man.entries["src/config.json"]).toBeDefined();

        // P2-4: cowFindUnresolvedConflicts does not follow symlink outside workDir:
        writeFileSync(path.join(victim, "conflict-outside.txt"), "<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n");
        symlinkSync(path.join(victim, "conflict-outside.txt"), path.join(p2Dir, "sneaky.txt"));
        const snap = cowCaptureBaseline(p2Dir, "run-p2-test");
        expect(cowFindUnresolvedConflicts(snap.cacheDir, p2Dir, ["sneaky.txt"], snap.baseCommit)).toEqual([]);

        // P2-6: >2MB file overwritten with same size & preserved mtime still triggers cowCheckBaselineDrift:
        const bigPath = path.join(p2Dir, "fixed.bin");
        writeFileSync(bigPath, Buffer.alloc(3 * 1024 * 1024, 0x11));
        const stBefore = statSync(bigPath);
        const snapBig = cowCaptureBaseline(p2Dir, "run-p2-big");
        writeFileSync(bigPath, Buffer.alloc(3 * 1024 * 1024, 0x22));
        utimesSync(bigPath, stBefore.atime, stBefore.mtime);
        expect(cowCheckBaselineDrift(p2Dir, snapBig.cacheDir, snapBig.baseCommit, ["fixed.bin"])).toEqual(["fixed.bin"]);
      } finally { rmSync(p2Dir, { recursive: true, force: true }); }
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(dir, { recursive: true, force: true });
      rmSync(victim, { recursive: true, force: true });
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  test("closes 65ee57b re-review 7 gaps + GPT R1/R2/R3/R8: relative cacheDir, snapRef, first_pass LCA, live targetRoot symlink, mode merge, >2MB mtime edit, abs symlink, sealed preview, scopeDir verify/ignored & zero-diff extend", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-gptr-proj-"));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), "rails-v2-gptr-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    try {
      // 65ee57b P0 + P1-1: relative cacheDir rejected; CoW snapRef traversal rejected; Git external worktreePath rejected:
      expect(isAllowedCowCacheDir("0123456789ab/run-1")).toBe(false);
      expect(isAllowedCowCacheDir("./0123456789ab/run-1")).toBe(false);
      expect(isValidCowSnapRef("cow-base")).toBe(true);
      expect(isValidCowSnapRef("cow-1234abcd")).toBe(true);
      expect(isValidCowSnapRef("../../evil")).toBe(false);
      expect(cowSnapshotExists(cacheRoot, "../../evil")).toBe(false);
      mkdirSync(path.join(dir, ".omp-rails"), { recursive: true });
      writeFileSync(runStateFilePath(dir), JSON.stringify({
        schemaVersion: RUN_SCHEMA_VERSION, revision: 1, runId: "run-git-ext", cwd: dir, goal: "g", isGitRepo: true,
        status: "paused", steps: [{ id: "s1", title: "S1", goal: "G", mode: "write", dependsOn: [], join: "all", status: "paused", worktreePath: tmpdir(), attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 }],
        spentUsd: 0, maxCostUsd: 0, rigor: "fast", createdAt: 1, updatedAt: 1,
      }));
      expect(loadActiveRun(dir)).toBeNull();
      rmSync(runStateFilePath(dir), { force: true });

      // 65ee57b P1-2 + P2-2: first_pass winnerStepId respected in upstream/LCA pruning; multi-LCA reports ambiguous:
      const mkStep = (id: string, deps: string[], extra: Record<string, unknown> = {}) => ({
        id, title: id, goal: id, mode: "write" as const, dependsOn: deps, join: "all" as const, status: "passed" as const,
        attempt: 1, commitSha: `cow-0000000${id.slice(-1)}`, changedFiles: [], verifyRuns: [], spentUsd: 0, ...extra,
      });
      const fpSteps = [
        mkStep("s1", [], { commitSha: "cow-00000001" }),
        mkStep("s2", [], { commitSha: "cow-00000002" }),
        mkStep("s3", ["s1"], { commitSha: "cow-00000003" }),
        mkStep("s4", ["s2", "s3"], { status: "pending", commitSha: undefined }),
        mkStep("s5", ["s2"], { commitSha: "cow-00000005" }),
      ];
      expect(collectUpstreamWriteSteps(fpSteps[3]!, fpSteps).map((s) => s.id).sort()).toEqual(["s2", "s3"]);
      expect(resolveCommonWriteAncestor(fpSteps, [fpSteps[2]!], fpSteps[4]!).ref).toBeUndefined();
      const ccSteps = [
        mkStep("a", [], { commitSha: "cow-aaaa0001" }),
        mkStep("b", [], { commitSha: "cow-bbbb0002" }),
        mkStep("c", ["a", "b"], { commitSha: "cow-cccc0003" }),
        mkStep("d", ["a"], { commitSha: "cow-dddd0004" }),
        mkStep("e", ["b"], { commitSha: "cow-eeee0005" }),
      ];
      expect(resolveCommonWriteAncestor(ccSteps, [ccSteps[3]!, ccSteps[4]!], ccSteps[2]!).ambiguous).toBe(true);

      // 65ee57b P1-3: live in-workspace symlink targetRoot (sub -> other or sub -> .) rejected by restoreLastApplyUndo:
      mkdirSync(path.join(dir, "other"), { recursive: true });
      symlinkSync("./other", path.join(dir, "sub-link"));
      writeFileSync(path.join(dir, ".omp-rails", "last-apply-undo.json"), JSON.stringify({
        version: 2, runId: "run-live-link", appliedAt: Date.now(), targetRoot: path.join(dir, "sub-link"),
        files: [{ relPath: "x.txt", existed: true, contentBase64: Buffer.from("pwn").toString("base64"), after: { exists: false } }],
      }));
      expect(restoreLastApplyUndo(dir).ok).toBe(false);
      expect(existsSync(path.join(dir, "other", "x.txt"))).toBe(false);
      rmSync(path.join(dir, ".omp-rails", "last-apply-undo.json"), { force: true });

      // GPT R1 + R2: 2 MiB + 1 same-mtime edit inside step detected; absolute in-root symlink isolated to clone; 3-way mode merge keeps 0o755; sealed SVG preview stays early; pre-existing empty dir preserved on undo:
      const bigFile = path.join(dir, "asset.bin");
      const oldDate = new Date(Date.now() - 120_000);
      writeFileSync(bigFile, Buffer.alloc(2 * 1024 * 1024 + 1, 0x41));
      utimesSync(bigFile, oldDate, oldDate);
      writeFileSync(path.join(dir, "doc.txt"), "host-v1\n");
      symlinkSync(path.join(dir, "doc.txt"), path.join(dir, "alias.txt"));
      writeFileSync(path.join(dir, "run.sh"), "line1\nline2\n");
      chmodSync(path.join(dir, "run.sh"), 0o644);
      mkdirSync(path.join(dir, "keep-empty"), { recursive: true });
      const sIso = new DagScheduler();
      sIso.startRun({
        cwd: dir, goal: "R1/R2 combined invariants",
        steps: [
          { id: "m1", title: "M1", goal: "Edit big+alias+svg+empty+script", mode: "write", review: false },
          { id: "m2", title: "M2", goal: "Chmod script", mode: "write", review: false },
        ],
        runtime: {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            if (step.id === "m1") {
              const p = path.join(workDir, "asset.bin");
              writeFileSync(p, Buffer.alloc(2 * 1024 * 1024 + 1, 0x42));
              utimesSync(p, oldDate, oldDate);
              writeFileSync(path.join(workDir, "alias.txt"), "cloned-v2\n");
              expect(readFileSync(path.join(dir, "doc.txt"), "utf8")).toBe("host-v1\n");
              writeFileSync(path.join(workDir, "preview.svg"), "<svg>early</svg>");
              writeFileSync(path.join(workDir, "keep-empty", "temp.txt"), "x\n");
              writeFileSync(path.join(workDir, "run.sh"), "line1-mod\nline2\n");
              return { outcome: "done" as const, assistantText: "created `preview.svg`", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            }
            chmodSync(path.join(workDir, "run.sh"), 0o755);
            return { outcome: "done" as const, assistantText: "chmod", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sIso.waitForIdle();
      expect(sIso.getRun()!.status).toBe("ready_to_apply");
      // Mutate step worktree SVG after sealing; sealed display artifact path must still read "early":
      writeFileSync(path.join(sIso.getRun()!.steps[0]!.worktreePath!, "preview.svg"), "<svg>later</svg>");
      const sealedPaths = resolveDisplayArtifactPaths(sIso.getRun()!, sIso.getRun()!.steps[0]!, ["preview.svg"]);
      const absMatch = /\((.+)\)$/.exec(sealedPaths[0] ?? "");
      expect(absMatch && readFileSync(absMatch[1]!, "utf8")).toBe("<svg>early</svg>");
      expect(sIso.applyChanges(true, approveCurrent(sIso, true)).ok).toBe(true);
      expect(readFileSync(bigFile)[0]).toBe(0x42);
      expect(readFileSync(path.join(dir, "doc.txt"), "utf8")).toBe("cloned-v2\n");
      expect(statSync(path.join(dir, "run.sh")).mode & 0o777).toBe(0o755);
      expect(sIso.undoLastApply(dir).ok).toBe(true);
      expect(existsSync(path.join(dir, "keep-empty"))).toBe(true);
      expect(existsSync(path.join(dir, "keep-empty", "temp.txt"))).toBe(false);

      // GPT R3: scopeDir project-root fastVerify rejects missing HEADER (instead of silently passing), and ignored-dir-only write (dist/doc.txt) fails instead of completing empty:
      const r3Dir = mkdtempSync(path.join(tmpdir(), "rails-v2-gptr3-"));
      try {
        mkdirSync(path.join(r3Dir, "assets"), { recursive: true });
        mkdirSync(path.join(r3Dir, ".omp"), { recursive: true });
        writeFileSync(path.join(r3Dir, ".omp", "plugin-overrides.json"), JSON.stringify({
          settings: { "omp-rails": { fastVerifyCommands: [{ id: "hdr", command: "test ! -f assets/guide.txt || grep -q HEADER assets/guide.txt", when: ["assets/**"] }] } },
        }));
        const sR3Fail = new DagScheduler();
        sR3Fail.startRun({
          cwd: r3Dir, scopeDir: "assets", goal: "Missing header", steps: [{ id: "w", title: "W", goal: "W", mode: "write", review: false }],
          runtime: { isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, executeTurn: async ({ workDir }) => { writeFileSync(path.join(workDir, "guide.txt"), "no-hdr\n"); return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; } },
        });
        await sR3Fail.waitForIdle();
        expect(sR3Fail.getRun()!.status).toBe("failed");
        await sR3Fail.discardRun();

        const sIgn = new DagScheduler();
        sIgn.startRun({
          cwd: r3Dir, goal: "Ignored dist only", steps: [{ id: "w", title: "W", goal: "W", mode: "write", verify: ["test -s dist/doc.txt"], review: false }],
          runtime: {
            isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
            executeTurn: async ({ workDir }) => {
              mkdirSync(path.join(workDir, "dist"), { recursive: true });
              writeFileSync(path.join(workDir, "dist", "doc.txt"), "hidden\n");
              return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
          },
        });
        await sIgn.waitForIdle();
        expect(sIgn.getRun()!.status).toBe("failed");
        expect(sIgn.getRun()!.steps[0]!.error).toContain("被忽略规则排除");
      } finally { rmSync(r3Dir, { recursive: true, force: true }); }

      // GPT R8: duplicate step ID does NOT leak CoW baseline; zero-diff completed CoW run cleanly rebuilds baseline on extendRun:
      const r8Dir = mkdtempSync(path.join(tmpdir(), "rails-v2-gptr8-"));
      try {
        writeFileSync(path.join(r8Dir, "a.txt"), "v1\n");
        const sDup = new DagScheduler();
        expect(() => sDup.startRun({
          cwd: r8Dir, goal: "Dup IDs",
          steps: [{ id: "x", title: "X1", goal: "X1", mode: "write" }, { id: "x", title: "X2", goal: "X2", mode: "write" }],
          runtime: { isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" } },
        })).toThrow();
        expect(existsSync(resolveCowProjectCacheBase(r8Dir))).toBe(false);

        const sZero = new DagScheduler();
        const zRt = {
          isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
          executeTurn: async ({ step, workDir }: any) => {
            if (step.id === "w2") writeFileSync(path.join(workDir, "b.txt"), "added\n");
            return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        };
        sZero.startRun({ cwd: r8Dir, goal: "Zero diff then extend", steps: [{ id: "w1", title: "W1", goal: "No edit", mode: "write", review: false }], runtime: zRt });
        await sZero.waitForIdle();
        expect(sZero.getRun()!.status).toBe("completed");
        sZero.extendRun([{ id: "w2", title: "W2", goal: "Add b.txt", mode: "write", dependsOn: ["w1"], review: false }], zRt);
        await sZero.waitForIdle();
        expect(sZero.getRun()!.status).toBe("ready_to_apply");
        expect(sZero.applyChanges(true, approveCurrent(sZero, true)).ok).toBe(true);
        expect(readFileSync(path.join(r8Dir, "b.txt"), "utf8")).toBe("added\n");
      } finally { rmSync(r8Dir, { recursive: true, force: true }); }
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(dir, { recursive: true, force: true });
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  test("closes e55121c re-review findings: root-self symlink, >2MB merge/seal, scopeDir swap, sealed preview symlink & multi-LCA wording", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-e551-"));
    const outside = mkdtempSync(path.join(tmpdir(), "rails-v2-e551-out-"));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), "rails-v2-e551-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    try {
      // P0-1: Absolute symlink pointing to targetRoot itself is rewritten to relative "." / ".." and cannot write to live host:
      const realDir = realpathSync(dir);
      mkdirSync(path.join(dir, "sub"), { recursive: true });
      writeFileSync(path.join(dir, "host.txt"), "LIVE\n");
      symlinkSync(realDir, path.join(dir, "self"));
      symlinkSync(realDir, path.join(dir, "sub", "root"));
      const baseSnap = cowCaptureBaseline(dir, "run-p01");
      const wtP01 = cowCreateWorkspace({ cacheDir: baseSnap.cacheDir, kind: "step", id: "s1", baseRef: baseSnap.baseCommit });
      expect(readlinkSync(path.join(wtP01.worktreePath, "self"))).toBe(".");
      expect(readlinkSync(path.join(wtP01.worktreePath, "sub", "root"))).toBe("..");
      writeFileSync(path.join(wtP01.worktreePath, "self", "host.txt"), "CLONE-ONLY\n");
      expect(readFileSync(path.join(dir, "host.txt"), "utf8")).toBe("LIVE\n");

      // P0-2: >2 MiB same-mtime edit on ours branch is NOT overwritten on conflict (Variant A) and NOT dropped when merging an unrelated branch (Variant B):
      const bigDir = mkdtempSync(path.join(tmpdir(), "rails-v2-p02-"));
      try {
        const bigPath = path.join(bigDir, "big.bin");
        const oldTime = new Date(Date.now() - 10_000);
        const makeBig = (fill: number) => Buffer.alloc(2 * 1024 * 1024 + 1, fill);
        writeFileSync(bigPath, makeBig(0x41));
        utimesSync(bigPath, oldTime, oldTime);
        const bSnap = cowCaptureBaseline(bigDir, "run-p02");
        const wtA = cowCreateWorkspace({ cacheDir: bSnap.cacheDir, kind: "step", id: "a", baseRef: bSnap.baseCommit });
        const wtB = cowCreateWorkspace({ cacheDir: bSnap.cacheDir, kind: "step", id: "b", baseRef: bSnap.baseCommit });
        const wtC = cowCreateWorkspace({ cacheDir: bSnap.cacheDir, kind: "step", id: "c", baseRef: bSnap.baseCommit });
        await new Promise((r) => setTimeout(r, 35));
        writeFileSync(path.join(wtA.worktreePath, "big.bin"), makeBig(0x42));
        utimesSync(path.join(wtA.worktreePath, "big.bin"), oldTime, oldTime);
        const sealA = cowSealStepChanges(bSnap.cacheDir, wtA.worktreePath, bSnap.baseCommit);
        expect(sealA.changedFiles).toEqual(["big.bin"]);

        writeFileSync(path.join(wtB.worktreePath, "big.bin"), makeBig(0x43));
        utimesSync(path.join(wtB.worktreePath, "big.bin"), oldTime, oldTime);
        const sealB = cowSealStepChanges(bSnap.cacheDir, wtB.worktreePath, bSnap.baseCommit);
        expect(sealB.changedFiles).toEqual(["big.bin"]);

        writeFileSync(path.join(wtC.worktreePath, "other.txt"), "hello\n");
        const sealC = cowSealStepChanges(bSnap.cacheDir, wtC.worktreePath, bSnap.baseCommit);
        expect(sealC.changedFiles).toEqual(["other.txt"]);

        // Variant A: merging snapB onto workdir cloned from snapA detects binary conflict (no silent overwrite):
        const wtMergeConflict = cowCreateWorkspace({ cacheDir: bSnap.cacheDir, kind: "step", id: "mc", baseRef: sealA.commitSha! });
        await new Promise((r) => setTimeout(r, 35));
        const resConflict = cowMergeSnapshots(bSnap.cacheDir, wtMergeConflict.worktreePath, bSnap.baseCommit, [sealB.commitSha!]);
        expect(resConflict.ok).toBe(false);
        expect(resConflict.conflictFiles).toEqual(["big.bin"]);

        // Variant B: merging unrelated snapC onto step workdir cloned from snapA keeps big.bin in preview & prepareApply:
        const wtMergeClean = cowCreateWorkspace({ cacheDir: bSnap.cacheDir, kind: "step", id: "mok", baseRef: sealA.commitSha! });
        await new Promise((r) => setTimeout(r, 35));
        const resClean = cowMergeSnapshots(bSnap.cacheDir, wtMergeClean.worktreePath, bSnap.baseCommit, [sealC.commitSha!]);
        expect(resClean.ok).toBe(true);
        const preview = cowBuildPreview(bSnap.cacheDir, bSnap.baseCommit, resClean.headSha!);
        expect(preview.changedFiles).toEqual(["big.bin", "other.txt"]);
        const prep = cowPrepareApply(bigDir, bSnap.cacheDir, bSnap.baseCommit, resClean.headSha!);
        expect(prep.ok).toBe(true);
        expect(prep.appliedFiles).toEqual(["big.bin", "other.txt"]);
      } finally { rmSync(bigDir, { recursive: true, force: true }); }

      // P1-1: Swapping scopeDir to an outside symlink after startRun blocks loadActiveRun, previewApply, and applyChanges:
      const scopeProj = mkdtempSync(path.join(tmpdir(), "rails-v2-p11-"));
      try {
        mkdirSync(path.join(scopeProj, "sub"), { recursive: true });
        writeFileSync(path.join(scopeProj, "sub", "a.txt"), "v1\n");
        const sP11 = new DagScheduler();
        sP11.startRun({
          cwd: scopeProj, scopeDir: "sub", goal: "Edit sub",
          steps: [{ id: "w", title: "W", goal: "W", mode: "write", review: false }],
          runtime: {
            isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
            executeTurn: async ({ workDir }) => { writeFileSync(path.join(workDir, "new.txt"), "escaped?\n"); return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; },
          },
        });
        await sP11.waitForIdle();
        expect(sP11.getRun()!.status).toBe("ready_to_apply");
        const inMemRun = structuredClone(sP11.getRun()!);
        const approvedP11 = approveCurrent(sP11, true);
        rmSync(path.join(scopeProj, "sub"), { recursive: true, force: true });
        symlinkSync(outside, path.join(scopeProj, "sub"));
        expect(loadActiveRun(scopeProj)).toBeNull();
        expect(() => sP11.previewApply(true)).toThrow();
        const sP11Res = sP11.applyChanges(true, approvedP11);
        expect(sP11Res.ok).toBe(false);
        expect(sP11Res.error).not.toContain("批准");
        expect(() => buildRunApplyPreview(inMemRun, true)).toThrow(/符号链接/);
        const appliedDirect = executeRunApply(inMemRun, true, undefined, approvedP11);
        expect(appliedDirect.ok).toBe(false);
        expect(appliedDirect.error).toContain("符号链接");
        expect(existsSync(path.join(outside, "new.txt"))).toBe(false);
      } finally { rmSync(scopeProj, { recursive: true, force: true }); }

      // P2-1 & P2-6: Sealed/fallback artifact preview rejects escaping symlinks; multi-LCA CoW error gives accurate guidance:
      const artDir = mkdtempSync(path.join(tmpdir(), "rails-v2-p21-"));
      try {
        const secretPng = path.join(outside, "secret.png");
        writeFileSync(secretPng, "SECRET-PNG");
        const snap = cowCaptureBaseline(artDir, "run-p21");
        const wtArt = cowCreateWorkspace({ cacheDir: snap.cacheDir, kind: "step", id: "s1", baseRef: snap.baseCommit });
        symlinkSync(secretPng, path.join(wtArt.worktreePath, "evil.png"));
        writeFileSync(path.join(wtArt.worktreePath, "ok.png"), "OK-PNG");
        const sealed = cowSealStepChanges(snap.cacheDir, wtArt.worktreePath, snap.baseCommit);
        const mkStep = (id: string, deps: string[], sha?: string): any => ({
          id, title: id, goal: id, mode: "write", dependsOn: deps, join: "all", status: "passed", attempt: 1,
          changedFiles: [], verifyRuns: [], spentUsd: 0, commitSha: sha, worktreePath: wtArt.worktreePath,
        });
        const fakeRun: any = {
          runId: "run-p21", cwd: artDir, isGitRepo: false, workspaceDriver: "native_cow",
          workspaceCacheDir: snap.cacheDir, baseCommit: snap.baseCommit, candidateCommit: sealed.commitSha,
          candidateWorktree: wtArt.worktreePath, status: "ready_to_apply",
          steps: [
            mkStep("a", [], "cow-aaaaaaaa"), mkStep("b", [], "cow-bbbbbbbb"),
            mkStep("x", ["a", "b"], "cow-cccccccc"), mkStep("y", ["a", "b"], "cow-dddddddd"),
          ],
        };
        expect(resolveSealedArtifactDetail(fakeRun, fakeRun.steps[0], "evil.png")).toBeNull();
        expect(resolveSealedArtifactDetail(fakeRun, fakeRun.steps[0], "ok.png")?.path).toContain(sealed.commitSha!);
        const shown = resolveDisplayArtifactPaths(fakeRun, fakeRun.steps[0], ["evil.png", "ok.png"]);
        expect(shown[0]).toBe("evil.png");
        expect(shown[1]).toContain(sealed.commitSha!);

        const lcaErr = mergeStepsIntoWorkDir(fakeRun, wtArt.worktreePath, [fakeRun.steps[2], fakeRun.steps[3]]);
        expect(lcaErr.ok).toBe(false);
        expect(lcaErr.error).not.toContain("请追加依赖");
        expect(lcaErr.error).toContain("串行");
      } finally { rmSync(artDir, { recursive: true, force: true }); }
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  test("closes GPT e55121c F1/F4/F5/F6 invariants: isolated CoW preview + snapshot integrity (T01), >512MB streaming compare (T02), scopeDir root inputs & v3 hash (T05/T06), first-file fail preserves prior undo (T04)", async () => {
    const { registerHarnessTools } = await import("../../src/host/tools.ts");
    const { computeVerifyConfigHash } = await import("../../src/runner/fast-verify.ts");
    const { runBlindReview } = await import("../../src/runner/blind-review.ts");
    const temp = realpathSync(mkdtempSync(path.join(tmpdir(), "rails-v2-gptf-")));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = path.join(temp, "cache");
    try {
      // F1 (T01): Modifying preview SVG during confirm still delivers verified early; tampering with snapshot tree directly aborts apply:
      const f1Cwd = path.join(temp, "f1");
      mkdirSync(f1Cwd, { recursive: true });
      const sF1 = new DagScheduler(), settings = { ...DEFAULT_SETTINGS, rigor: "fast" as const }, tools = new Map<string, any>();
      registerHarnessTools({
        pi: { registerTool: (t: any) => tools.set(t.name, t) }, getScheduler: () => sF1,
        resolveRepoRoot: () => f1Cwd, resolveTrust: () => true, loadSettings: () => settings,
      });
      sF1.startRun({
        cwd: f1Cwd, goal: "Preview isolation",
        steps: [{ id: "edit", title: "edit", goal: "edit", mode: "write", verify: ["grep -q early draft.svg"] }],
        runtime: {
          settings, isProjectTrusted: true,
          executeTurn: async ({ workDir }) => { writeFileSync(path.join(workDir, "draft.svg"), "<svg>early</svg>"); return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; },
        },
      });
      await sF1.waitForIdle();
      const ctxF1 = { cwd: f1Cwd, hasUI: true, ui: { confirm: async () => { writeFileSync(visualPath, "<svg>later</svg>"); return true; } } };
      const preText = (await tools.get("dag_apply")!.execute("p1", { action: "preview" }, undefined, undefined, ctxF1)).content[0].text as string;
      const visualPath = preText.match(/draft\.svg \(([^)]+draft\.svg)\)/)?.[1] ?? "";
      expect(visualPath).toContain(".omp-rails/reports/");
      expect(readFileSync(visualPath, "utf8")).toBe("<svg>early</svg>");
      await tools.get("dag_apply")!.execute("a1", { action: "apply" }, undefined, undefined, ctxF1);
      expect(readFileSync(path.join(f1Cwd, "draft.svg"), "utf8")).toBe("<svg>early</svg>");

      // Tampering directly with sealed snapshot tree aborts apply with touchedAny=false:
      const f1Tamper = path.join(temp, "f1-tamper");
      mkdirSync(f1Tamper, { recursive: true });
      const sTamp = new DagScheduler();
      sTamp.startRun({
        cwd: f1Tamper, goal: "Tamper check", steps: [{ id: "e", title: "e", goal: "e", mode: "write", review: false }],
        runtime: { settings, isProjectTrusted: true, executeTurn: async ({ workDir }) => { writeFileSync(path.join(workDir, "a.svg"), "<svg>early</svg>"); return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; } },
      });
      await sTamp.waitForIdle();
      const runTamp = sTamp.getRun()!;
      const approvedTamp = approveCurrent(sTamp, true);
      writeFileSync(path.join(cowSnapshotTreePath(runTamp.workspaceCacheDir!, runTamp.candidateCommit!), "a.svg"), "<svg>later</svg>");
      const tampApply = sTamp.applyChanges(true, approvedTamp);
      expect(tampApply.ok).toBe(false);
      expect(tampApply.error).toContain("校验后发生变化");
      expect(existsSync(path.join(f1Tamper, "a.svg"))).toBe(false);

      // F4 (T02): >512 MiB sparse file same-mtime edit is detected on seal AND drift check blocks overwriting host edit C:
      for (const mode of ["big", "same"] as const) {
        const cwd = path.join(temp, `f4-${mode}`);
        mkdirSync(cwd, { recursive: true });
        const setBig = (d: string, ch: string, delta = 0) => {
          const f = path.join(d, "clip.mp4");
          writeFileSync(f, ch); truncateSync(f, 512 * 1024 * 1024 + 1);
          utimesSync(f, 1_700_000_000 + delta, 1_700_000_000 + delta);
        };
        setBig(cwd, "A");
        const sBig = new DagScheduler(), bigTools = new Map<string, any>();
        registerHarnessTools({
          pi: { registerTool: (t: any) => bigTools.set(t.name, t) }, getScheduler: () => sBig,
          resolveRepoRoot: () => cwd, resolveTrust: () => true, loadSettings: () => settings,
        });
        sBig.startRun({
          cwd, goal: mode, steps: [{ id: "e", title: "e", goal: "e", mode: "write", review: false }],
          runtime: { settings, isProjectTrusted: true, executeTurn: async ({ workDir }) => { setBig(workDir, "B", mode === "same" ? 0 : 5); return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; } },
        });
        await sBig.waitForIdle();
        expect(sBig.getRun()!.status).toBe("ready_to_apply");
        const ctxBig = { cwd, hasUI: true, ui: { confirm: async () => { setBig(cwd, "C", 0); return true; } } };
        await bigTools.get("dag_apply")!.execute("p", { action: "preview" }, undefined, undefined, ctxBig);
        const appRes = (await bigTools.get("dag_apply")!.execute("a", { action: "apply" }, undefined, undefined, ctxBig)).content[0].text as string;
        expect(appRes).toContain("已中止");
        const fd = openSync(path.join(cwd, "clip.mp4"), "r");
        const b = Buffer.alloc(1); readSync(fd, b, 0, 1, 0); closeSync(fd);
        expect(b.toString()).toBe("C");
        await sBig.discardRun();
      }

      // F5 (T05 + T06): scopeDir stages root REQUIRE_HEADER so project fastVerify fails on missing HEADER, legacy hash blocks before confirm, and blind review gets readable abs root SPEC.md + local SPEC.md:
      const f5Cwd = path.join(temp, "f5");
      mkdirSync(path.join(f5Cwd, "assets"), { recursive: true });
      mkdirSync(path.join(f5Cwd, ".omp"), { recursive: true });
      writeFileSync(path.join(f5Cwd, "REQUIRE_HEADER"), "on");
      writeFileSync(path.join(f5Cwd, "SPEC.md"), "Root rule 1704\n");
      writeFileSync(path.join(f5Cwd, "assets", "SPEC.md"), "Local rule 2805\n");
      writeFileSync(path.join(f5Cwd, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { fastVerifyCommands: [{ id: "hdr", when: ["assets/**/*.txt"], command: "test ! -f REQUIRE_HEADER || grep -q HEADER assets/guide.txt" }] } },
      }));
      const sF5Fail = new DagScheduler();
      sF5Fail.startRun({
        cwd: f5Cwd, scopeDir: "assets", goal: "scoped missing header",
        steps: [{ id: "e", title: "e", goal: "e", mode: "write", review: false }],
        runtime: { settings, isProjectTrusted: true, executeTurn: async ({ workDir }) => { writeFileSync(path.join(workDir, "guide.txt"), "body\n"); return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; } },
      });
      await sF5Fail.waitForIdle();
      expect(sF5Fail.getRun()!.status).toBe("failed");
      await sF5Fail.discardRun();

      // Stale legacy verify hash blocks dag_apply BEFORE ctx.ui.confirm:
      const sF5Ok = new DagScheduler(), f5Tools = new Map<string, any>();
      registerHarnessTools({
        pi: { registerTool: (t: any) => f5Tools.set(t.name, t) }, getScheduler: () => sF5Ok,
        resolveRepoRoot: () => f5Cwd, resolveTrust: () => true, loadSettings: () => settings,
      });
      // Large >2 MiB ancestor file at repoRoot does NOT poison scoped verification:
      writeFileSync(path.join(f5Cwd, "large-ancestor.bin"), Buffer.alloc(2 * 1024 * 1024 + 64, 0x41));
      sF5Ok.startRun({
        cwd: f5Cwd, scopeDir: "assets", goal: "scoped ok header",
        steps: [{ id: "e", title: "e", goal: "e", mode: "write", review: false }],
        runtime: { settings, isProjectTrusted: true, executeTurn: async ({ workDir }) => { writeFileSync(path.join(workDir, "guide.txt"), "HEADER\n"); return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; } },
      });
      await sF5Ok.waitForIdle();
      expect(sF5Ok.getRun()!.status).toBe("ready_to_apply");
      const currentV4Hash = computeVerifyConfigHash(f5Cwd, true, "fast", []);
      expect(sF5Ok.getRun()!.verifiedConfigHash).toBe(currentV4Hash);
      const staleDisk = JSON.parse(readFileSync(runStateFilePath(f5Cwd), "utf8"));
      staleDisk.verifiedConfigHash = "legacy-v2-stale00";
      writeFileSync(runStateFilePath(f5Cwd), JSON.stringify(staleDisk));
      let legacyConfirms = 0;
      const legacyCtx = { cwd: f5Cwd, hasUI: true, ui: { confirm: async () => { legacyConfirms += 1; return true; } } };
      const legacyBlock = (await f5Tools.get("dag_apply")!.execute("a-leg", { action: "apply" }, undefined, undefined, legacyCtx)).content[0].text as string;
      expect(legacyBlock).toContain("写回已拦截");
      expect(legacyConfirms).toBe(0);
      await sF5Ok.discardRun();

      // T06: blind review on scoped workDir receives readable absolute path to root SPEC.md AND mentions local SPEC.md:
      let seenReviewPrompt = "";
      const mockPi = {
        pi: {
          createAgentSession: async () => ({
            session: {
              messages: [{ role: "assistant", content: [{ type: "text", text: "VERDICT: PASS\nOK" }], usage: { input: 1, output: 1, cost: { total: 0 } } }],
              setActiveToolsByName: async () => undefined,
              prompt: async (p: string) => { seenReviewPrompt = p; },
              dispose: async () => undefined,
            },
          }),
        },
      };
      await runBlindReview({
        pi: mockPi, hostCtx: {}, settings, isProjectTrusted: true, verifyRuns: [],
        workDir: path.join(f5Cwd, "assets"), repoRoot: f5Cwd,
        step: { id: "e", title: "e", goal: "edit", mode: "write", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: ["guide.txt"], verifyRuns: [], spentUsd: 0 },
      });
      const rootSpecMatch = seenReviewPrompt.match(/Project intent spec: (\S+)/)?.[1] ?? "";
      expect(path.isAbsolute(rootSpecMatch)).toBe(true);
      expect(readFileSync(rootSpecMatch, "utf8")).toContain("1704");
      expect(seenReviewPrompt).toContain("local scope spec also present: SPEC.md");

      // F6 (T04): First-file apply failure on read-only dir leaves touchedAny=false and preserves prior successful undo record for s.txt:
      if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
        const f6Cwd = path.join(temp, "f6"), lockedDir = path.join(f6Cwd, "locked");
        mkdirSync(lockedDir, { recursive: true });
        writeFileSync(path.join(f6Cwd, "s.txt"), "A");
        const s1 = new DagScheduler();
        s1.startRun({
          cwd: f6Cwd, goal: "one", steps: [{ id: "one", title: "one", goal: "one", mode: "write", review: false }],
          runtime: { settings, isProjectTrusted: true, executeTurn: async ({ workDir }) => { writeFileSync(path.join(workDir, "s.txt"), "B"); return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; } },
        });
        await s1.waitForIdle();
        expect(s1.applyChanges(true, approveCurrent(s1, true)).ok).toBe(true);
        expect(readFileSync(path.join(f6Cwd, "s.txt"), "utf8")).toBe("B");

        const s2 = new DagScheduler();
        s2.startRun({
          cwd: f6Cwd, goal: "two", steps: [{ id: "two", title: "two", goal: "two", mode: "write", review: false }],
          runtime: { settings, isProjectTrusted: true, executeTurn: async ({ workDir }) => { writeFileSync(path.join(workDir, "locked", "new.txt"), "B"); return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; } },
        });
        await s2.waitForIdle();
        chmodSync(lockedDir, 0o555);
        try {
          const failedApp = s2.applyChanges(true, approveCurrent(s2, true));
          expect(failedApp.ok).toBe(false);
          expect(failedApp.error).not.toContain("批准");
          expect(s2.getRun()!.status).toBe("ready_to_apply");
        } finally { chmodSync(lockedDir, 0o755); }
        await s2.discardRun();
        const undone = s2.undoLastApply(f6Cwd);
        expect(undone.ok).toBe(true);
        expect(undone.restoredFiles).toEqual(["s.txt"]);
        expect(readFileSync(path.join(f6Cwd, "s.txt"), "utf8")).toBe("A");
      }
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(temp, { recursive: true, force: true });
    }
  }, 30_000);

  test("D (N11): 2-step CoW chain preserves >512 MiB mtime-preserving mutation in final apply and drops reverted edits", async () => {
    const temp = mkdtempSync(path.join(tmpdir(), "rails-v2-252-d-"));
    const cacheRoot = path.join(temp, "cache");
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    const settings = { ...DEFAULT_SETTINGS, rigor: "fast" as const };
    const BIG_SIZE = 512 * 1024 * 1024 + 1;
    const readFirstByte = (p: string) => { const fd = openSync(p, "r"); const b = Buffer.alloc(1); readSync(fd, b, 0, 1, 0); closeSync(fd); return b.toString("utf8"); };
    const writeFirstByteKeepMtime = (p: string, ch: string, origMtime: Date) => {
      const fd = openSync(p, "r+"); const buf = Buffer.from(ch); writeFileSync;
      const { writeSync } = require("node:fs") as typeof import("node:fs");
      writeSync(fd, buf, 0, 1, 0); closeSync(fd); utimesSync(p, origMtime, origMtime);
    };
    try {
      const cwd = path.join(temp, "proj");
      mkdirSync(cwd, { recursive: true });
      const bigPath = path.join(cwd, "asset.bin");
      writeFileSync(bigPath, "A"); truncateSync(bigPath, BIG_SIZE);
      const oldTime = new Date(Date.now() - 60_000);
      utimesSync(bigPath, oldTime, oldTime);

      const sChain = new DagScheduler();
      sChain.startRun({
        cwd, goal: "N11 2-step big file",
        steps: [
          { id: "s1", title: "S1", goal: "Mutate asset", mode: "write", review: false },
          { id: "s2", title: "S2", goal: "Read asset and write index", mode: "write", dependsOn: ["s1"], review: false },
        ],
        runtime: {
          settings, isProjectTrusted: true,
          executeTurn: async ({ step, workDir }) => {
            const p = path.join(workDir, "asset.bin");
            if (step.id === "s1") writeFirstByteKeepMtime(p, "B", oldTime);
            else writeFileSync(path.join(workDir, "index.txt"), readFirstByte(p));
            return { outcome: "done", assistantText: step.id, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sChain.waitForIdle();
      expect(sChain.getRun()!.status).toBe("ready_to_apply");
      const applied = sChain.applyChanges(true, approveCurrent(sChain, true));
      expect(applied.ok).toBe(true);
      expect(applied.appliedFiles).toEqual(["asset.bin", "index.txt"]);
      expect(readFirstByte(bigPath)).toBe("B");
      expect(readFileSync(path.join(cwd, "index.txt"), "utf8")).toBe("B");

      // Anti-case: step 2 reverts step 1's >512 MiB edit preserving mtime -> only index.txt applied:
      const cwd2 = path.join(temp, "proj-revert");
      mkdirSync(cwd2, { recursive: true });
      const big2 = path.join(cwd2, "asset.bin");
      writeFileSync(big2, "A"); truncateSync(big2, BIG_SIZE);
      utimesSync(big2, oldTime, oldTime);
      const sRev = new DagScheduler();
      sRev.startRun({
        cwd: cwd2, goal: "N11 revert big file",
        steps: [
          { id: "s1", title: "S1", goal: "Mutate", mode: "write", review: false },
          { id: "s2", title: "S2", goal: "Revert and write index", mode: "write", dependsOn: ["s1"], review: false },
        ],
        runtime: {
          settings, isProjectTrusted: true,
          executeTurn: async ({ step, workDir }) => {
            const p = path.join(workDir, "asset.bin");
            if (step.id === "s1") writeFirstByteKeepMtime(p, "B", oldTime);
            else { writeFirstByteKeepMtime(p, "A", oldTime); writeFileSync(path.join(workDir, "index.txt"), "A"); }
            return { outcome: "done", assistantText: step.id, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sRev.waitForIdle();
      const appRev = sRev.applyChanges(true, approveCurrent(sRev, true));
      expect(appRev.ok).toBe(true);
      expect(appRev.appliedFiles).toEqual(["index.txt"]);
      expect(readFirstByte(big2)).toBe("A");
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(temp, { recursive: true, force: true });
    }
  }, 15_000);

  test("E (N14): scopeDir allows >2MiB or >128 ancestor files without poisoning verify, and stages small ancestor files up to 128", async () => {
    const temp = mkdtempSync(path.join(tmpdir(), "rails-v2-252-e-"));
    const cacheRoot = path.join(temp, "cache");
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    const settings = { ...DEFAULT_SETTINGS, rigor: "fast" as const };
    try {
      const e1 = path.join(temp, "e1");
      mkdirSync(path.join(e1, "book", "assets"), { recursive: true });
      mkdirSync(path.join(e1, ".omp"), { recursive: true });
      writeFileSync(path.join(e1, "book", "BIG.bin"), "on");
      truncateSync(path.join(e1, "book", "BIG.bin"), 2 * 1024 * 1024 + 1);
      writeFileSync(path.join(e1, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { fastVerifyCommands: [{ id: "pol", command: "grep -q HEADER book/assets/guide.txt" }] } },
      }));
      const sE1 = new DagScheduler();
      sE1.startRun({
        cwd: e1, scopeDir: "book/assets", goal: "big ancestor", steps: [{ id: "w", title: "W", goal: "W", mode: "write", review: false }],
        runtime: { settings, isProjectTrusted: true, executeTurn: async ({ workDir }) => { writeFileSync(path.join(workDir, "guide.txt"), "HEADER\n"); return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; } },
      });
      await sE1.waitForIdle();
      expect(sE1.getRun()!.status).toBe("ready_to_apply");
      await sE1.discardRun();

      const e3 = path.join(temp, "e3");
      mkdirSync(path.join(e3, "book", "assets"), { recursive: true });
      mkdirSync(path.join(e3, ".omp"), { recursive: true });
      writeFileSync(path.join(e3, "book", "POLICY"), "");
      writeFileSync(path.join(e3, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { fastVerifyCommands: [{ id: "pol", command: "test ! -s book/POLICY || grep -q HEADER book/assets/guide.txt" }] } },
      }));
      const sE3 = new DagScheduler();
      sE3.startRun({
        cwd: e3, scopeDir: "book/assets", goal: "rule mutates during confirm", steps: [{ id: "w", title: "W", goal: "W", mode: "write", review: false }],
        runtime: { settings, isProjectTrusted: true, executeTurn: async ({ workDir }) => { writeFileSync(path.join(workDir, "guide.txt"), "BODY\n"); return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; } },
      });
      await sE3.waitForIdle();
      expect(sE3.getRun()!.status).toBe("ready_to_apply");
      writeFileSync(path.join(e3, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { fastVerifyCommands: [{ id: "pol2", command: "grep -q HEADER book/assets/guide.txt" }] } },
      }));
      const blockedApp = sE3.applyChanges(true, approveCurrent(sE3, true));
      expect(blockedApp.ok).toBe(false);
      expect(blockedApp.error).toContain("校验规则已变更");
      await sE3.discardRun();
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(temp, { recursive: true, force: true });
    }
  });

  test("F (N12-N13): >64 MiB preview never falls back to mutable worktree, >512 MiB new/grown undo succeeds (and >cap warns), and first-delete fail preserves prior undo", async () => {
    const { listUnrestorableUndoFiles } = await import("../../src/runner/fs-diff.ts");
    const temp = mkdtempSync(path.join(tmpdir(), "rails-v2-252-f-"));
    const cacheRoot = path.join(temp, "cache");
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    const settings = { ...DEFAULT_SETTINGS, rigor: "fast" as const };
    try {
      // F-1: >64 MiB visual preview returns unavailable notice instead of mutable worktree path:
      const f1 = path.join(temp, "f1");
      mkdirSync(f1, { recursive: true });
      const snap = cowCaptureBaseline(f1, "run-f1");
      const wt = cowCreateWorkspace({ cacheDir: snap.cacheDir, kind: "step", id: "s1", baseRef: snap.baseCommit });
      const bigPng = path.join(wt.worktreePath, "big.png");
      writeFileSync(bigPng, "B"); truncateSync(bigPng, 64 * 1024 * 1024 + 1);
      const sealed = cowSealStepChanges(snap.cacheDir, wt.worktreePath, snap.baseCommit);
      writeFileSync(bigPng, "C");
      const fakeRun: any = {
        runId: "run-f1", cwd: f1, isGitRepo: false, workspaceDriver: "native_cow", workspaceCacheDir: snap.cacheDir,
        baseCommit: snap.baseCommit, candidateCommit: sealed.commitSha, candidateWorktree: wt.worktreePath, status: "ready_to_apply",
        steps: [{ id: "s1", title: "S1", goal: "S1", mode: "write", dependsOn: [], join: "all", status: "passed", attempt: 1, changedFiles: ["big.png"], verifyRuns: [], spentUsd: 0, commitSha: sealed.commitSha, worktreePath: wt.worktreePath }],
      };
      const shown = resolveDisplayArtifactPaths(fakeRun, fakeRun.steps[0], ["big.png"]);
      expect(shown[0]).toContain("不可预览");
      expect(shown[0]).not.toContain(wt.worktreePath);

      // F-2: Newly added >512 MiB file + index.txt apply & immediate undo restores BOTH; candidate cap check warns upfront:
      const f2 = path.join(temp, "f2");
      mkdirSync(f2, { recursive: true });
      writeFileSync(path.join(f2, "index.txt"), "orig\n");
      const sF2 = new DagScheduler();
      sF2.startRun({
        cwd: f2, goal: "new >512MB + index", steps: [{ id: "w", title: "W", goal: "W", mode: "write", review: false }],
        runtime: {
          settings, isProjectTrusted: true,
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "index.txt"), "updated\n");
            const p = path.join(workDir, "huge.bin");
            writeFileSync(p, "X"); truncateSync(p, 512 * 1024 * 1024 + 1);
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sF2.waitForIdle();
      const candTree = cowSnapshotTreePath(sF2.getRun()!.workspaceCacheDir!, sF2.getRun()!.candidateCommit!);
      expect(listUnrestorableUndoFiles(f2, ["huge.bin", "index.txt"], undefined, { candidateDir: candTree, maxHashBytes: 1024 })).toEqual(["huge.bin"]);
      expect(sF2.applyChanges(true, approveCurrent(sF2, true)).ok).toBe(true);
      expect(existsSync(path.join(f2, "huge.bin"))).toBe(true);
      const undoF2 = sF2.undoLastApply(f2);
      expect(undoF2.ok).toBe(true);
      expect(existsSync(path.join(f2, "huge.bin"))).toBe(false);
      expect(readFileSync(path.join(f2, "index.txt"), "utf8")).toBe("orig\n");

      // F-3 (N13): First-delete failure inside read-only dir preserves prior undo record (restores s.txt to A):
      if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
        const f3 = path.join(temp, "f3"), locked = path.join(f3, "locked");
        mkdirSync(locked, { recursive: true });
        writeFileSync(path.join(f3, "s.txt"), "A");
        writeFileSync(path.join(locked, "victim.txt"), "V");
        const s1 = new DagScheduler();
        s1.startRun({
          cwd: f3, goal: "first", steps: [{ id: "one", title: "one", goal: "one", mode: "write", review: false }],
          runtime: { settings, isProjectTrusted: true, executeTurn: async ({ workDir }) => { writeFileSync(path.join(workDir, "s.txt"), "B"); return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; } },
        });
        await s1.waitForIdle();
        expect(s1.applyChanges(true, approveCurrent(s1, true)).ok).toBe(true);
        const s2 = new DagScheduler();
        s2.startRun({
          cwd: f3, goal: "del in locked", steps: [{ id: "del", title: "del", goal: "del", mode: "write", review: false }],
          runtime: { settings, isProjectTrusted: true, executeTurn: async ({ workDir }) => { rmSync(path.join(workDir, "locked", "victim.txt")); return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; } },
        });
        await s2.waitForIdle();
        chmodSync(locked, 0o555);
        try {
          const failedDel = s2.applyChanges(true, approveCurrent(s2, true));
          expect(failedDel.ok).toBe(false);
          expect(failedDel.error).not.toContain("批准");
          expect(s2.getRun()!.status).toBe("ready_to_apply");
        } finally { chmodSync(locked, 0o755); }
        await s2.discardRun();
        const restored = s2.undoLastApply(f3);
        expect(restored.ok).toBe(true);
        expect(restored.restoredFiles).toEqual(["s.txt"]);
        expect(readFileSync(path.join(f3, "s.txt"), "utf8")).toBe("A");
        expect(readFileSync(path.join(locked, "victim.txt"), "utf8")).toBe("V");
      }
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(temp, { recursive: true, force: true });
    }
  });

  test("ENOTEMPTY / read-only cleanup inside clean review workspace never fails an already-passed step", async () => {
    const temp = realpathSync(mkdtempSync(path.join(tmpdir(), "rails-cow-enotempty-")));
    const cacheRoot = path.join(temp, "cache");
    const work = path.join(temp, "proj");
    const outsideVictim = path.join(temp, "outside-readonly");
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    mkdirSync(work, { recursive: true });
    mkdirSync(outsideVictim, { recursive: true });
    writeFileSync(path.join(work, "a.txt"), "v1\n");
    writeFileSync(path.join(outsideVictim, "keep.txt"), "intact\n");
    try {
      const snap = cowCaptureBaseline(work, "run-ro-clean");
      const cleanWt = cowCreateWorkspace({ cacheDir: snap.cacheDir, baseRef: snap.baseCommit, kind: "clean", id: "s1" });
      const roSub = path.join(cleanWt.worktreePath, "locked-sub");
      mkdirSync(roSub, { recursive: true });
      writeFileSync(path.join(roSub, "ro.txt"), "data");
      symlinkSync(outsideVictim, path.join(cleanWt.worktreePath, "outside-link"));
      if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
        chmodSync(path.join(roSub, "ro.txt"), 0o444);
        chmodSync(roSub, 0o555);
      }
      expect(() => cowRemoveWorkspace(snap.cacheDir, cleanWt.worktreePath)).not.toThrow();
      expect(existsSync(cleanWt.worktreePath)).toBe(false);
      expect(readFileSync(path.join(outsideVictim, "keep.txt"), "utf8")).toBe("intact\n");

      const scheduler = new DagScheduler();
      const settings = { ...DEFAULT_SETTINGS, rigor: "strict" as const };
      scheduler.startRun({
        cwd: work,
        goal: "update a.txt",
        steps: [{ id: "edit", title: "Edit", goal: "update a.txt", mode: "write" }],
        runtime: {
          settings,
          isProjectTrusted: true,
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "a.txt"), "v2\n");
            return { outcome: "done", assistantText: "updated", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
          reviewStep: async ({ workDir }) => {
            const nested = path.join(workDir, "review-scratch");
            mkdirSync(nested, { recursive: true });
            writeFileSync(path.join(nested, "note.txt"), "lock");
            if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
              chmodSync(path.join(nested, "note.txt"), 0o444);
              chmodSync(nested, 0o555);
            }
            return { result: { passed: true, verdict: "PASS", issues: [] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await scheduler.waitForIdle();
      const run = scheduler.getRun()!;
      expect(run.status).toBe("ready_to_apply");
      expect(run.steps[0]!.status).toBe("passed");
      expect(scheduler.applyChanges(true, approveCurrent(scheduler, true)).ok).toBe(true);
      expect(readFileSync(path.join(work, "a.txt"), "utf8")).toBe("v2\n");
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
