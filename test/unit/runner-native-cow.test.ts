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
});
