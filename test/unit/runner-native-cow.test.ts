import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { DagScheduler } from "../../src/runner/dag-scheduler.ts";
import { captureCowManifest, COW_MAX_FILES, resolveCowTargetRoot } from "../../src/runner/cow-manifest.ts";
import { cowCaptureBaseline } from "../../src/runner/native-cow.ts";
import { probeWorkspace } from "../../src/runner/workspace-driver.ts";

describe("runner/native-cow & WorkspaceDriver (Git-free CoW isolation)", () => {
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
            expect(existsSync(path.join(workDir, "node_modules"))).toBe(false);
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
      const driftApply = sMerge.applyChanges(true);
      expect(driftApply.ok).toBe(false);
      expect(driftApply.error).toContain("doc.md");

      // Restore host baseline -> apply succeeds -> undo restores cleanly:
      writeFileSync(path.join(dir, "doc.md"), "line1\nline2\nline3\nline4\nline5\n");
      expect(sMerge.applyChanges(true).ok).toBe(true);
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
      expect(sConf.applyChanges(true).ok).toBe(true);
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
      expect(sBig.applyChanges(true).ok).toBe(true);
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
      expect(sScope.applyChanges(true).ok).toBe(true);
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
      expect(cold.applyChanges(true).ok).toBe(true);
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
    const { cowCleanupRun, resolveCowProjectCacheBase } = await import("../../src/runner/native-cow.ts");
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
      try { partialRes = sPartial.applyChanges(true); }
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
      expect(sDiamond.applyChanges(true).ok).toBe(true);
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
          settings: { "omp-rails": { fastVerifyCommands: [{ id: "scope-check", command: "grep -q v2 guide.md", when: ["apps/web/public/**/*.md"] }] } },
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
        expect(scPrev.preview?.diffPatch).not.toContain("aa/");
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
      expect(sB1.applyChanges(true).ok).toBe(true);
      expect(existsSync(run1BlobDir)).toBe(true);
      const sB2 = new DagScheduler();
      sB2.startRun({
        cwd: dir, goal: "Big 2", steps: [{ id: "w", title: "W", goal: "W", mode: "write", review: false }],
        runtime: { isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, executeTurn: async ({ workDir }) => { writeFileSync(path.join(workDir, "big.bin"), bigC); return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; } },
      });
      await sB2.waitForIdle();
      expect(sB2.applyChanges(true).ok).toBe(true);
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
      expect(sSwap.applyChanges(true).ok).toBe(true);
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
});
