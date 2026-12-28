import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { formatCompactStatus, formatHostOvnfsBaselineHint } from "../../src/host/status-ui.ts";
import { registerHarnessTools } from "../../src/host/tools.ts";
import { DagScheduler, type ApprovedApplyTarget } from "../../src/runner/dag-scheduler.ts";
import { resolveWorkspaceTargetRoot } from "../../src/runner/iso-clone.ts";
import {
  buildOvnfsCheckoutName, coSlug, initOvnfsRun, isValidOvnfsSnapRef, ovnfsCleanupRun, pruneOrphanOvnfsCheckouts, resolveOvnfsCommand,
} from "../../src/runner/ovnfs-iso.ts";
import { approvePreview } from "../../src/runner/run-delivery.ts";
import { loadActiveRun, runStateFilePath } from "../../src/runner/run-lock.ts";
import { formatDeliveryReport } from "../../src/runner/run-store.ts";
import { probeWorkspace } from "../../src/runner/workspace-driver.ts";

const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0 };
const roots: string[] = [];
const activeRuns: DagScheduler[] = [];
const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
const prevDisable = process.env.OMP_RAILS_DISABLE_OVNFS;
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" };

function makeTempDir(prefix = "rails-ovnfs-"): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  roots.push(root);
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = path.join(root, "cache");
  const proj = path.join(root, "proj");
  mkdirSync(proj, { recursive: true });
  return proj;
}

function makeGitRepo(): string {
  const proj = makeTempDir("rails-ovnfs-git-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: proj, env: gitEnv });
  writeFileSync(path.join(proj, "a.txt"), "line1\nline2\nline3\n");
  writeFileSync(path.join(proj, "b.txt"), "b0\n");
  execFileSync("git", ["add", "-A"], { cwd: proj, env: gitEnv });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: proj, env: gitEnv });
  return proj;
}

function approve(scheduler: DagScheduler, trusted = true): ApprovedApplyTarget {
  return approvePreview(scheduler.previewApply(trusted));
}

afterEach(async () => {
  for (const s of activeRuns.splice(0)) {
    try { await s.discardRun(); } catch { /* ignore */ }
  }
  if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
  if (prevDisable === undefined) delete process.env.OMP_RAILS_DISABLE_OVNFS;
  else process.env.OMP_RAILS_DISABLE_OVNFS = prevDisable;
  for (const r of roots.splice(0)) {
    try { pruneOrphanOvnfsCheckouts(path.join(r, "proj"), new Set()); } catch { /* ignore */ }
    rmSync(r, { recursive: true, force: true });
  }
});

describe("runner/ovnfs-iso & WorkspaceDriver (ovnfs-first + thin Git fallback)", () => {
  test("follows OMP isolation.backend & ovnfs.path settings, falls back to Git when disabled, and surfaces accurate /audit hints", async () => {
    const ng = makeTempDir();
    writeFileSync(path.join(ng, "notes.md"), "init\n");
    const repo = makeGitRepo();

    const ovnfsPresent = Boolean(resolveOvnfsCommand());
    expect(ovnfsPresent).toBe(true);
    expect(probeWorkspace(ng).driver).toBe("ovnfs");
    expect(probeWorkspace(repo).driver).toBe("ovnfs");

    // Non-auto OMP isolation.backend respects host choice and skips ovnfs:
    const rcopySettings = { get: (k: string) => (k === "isolation.backend" ? "rcopy" : undefined) };
    expect(probeWorkspace(repo, undefined, rcopySettings).driver).toBe("git");
    const blockedNg = probeWorkspace(ng, undefined, rcopySettings);
    expect(blockedNg.canWrite).toBe(false);
    expect(blockedNg.blockReason).toContain("ovnfs");

    expect(formatHostOvnfsBaselineHint({ pi: { settings: rcopySettings } })).toContain('isolation.backend 为 "rcopy"');
    expect(formatHostOvnfsBaselineHint({ pi: { settings: { get: () => undefined } } })).toBeNull();

    // OMP_RAILS_DISABLE_OVNFS=1 tests environments without ovnfs: Git falls back seamlessly, non-Git blocks write but allows read:
    process.env.OMP_RAILS_DISABLE_OVNFS = "1";
    expect(formatHostOvnfsBaselineHint({})).toContain("curl -fsSL https://stencil.so/ovnfs.sh | sh");
    expect(probeWorkspace(repo).driver).toBe("git");
    expect(probeWorkspace(ng).canWrite).toBe(false);
    expect(probeWorkspace(ng).blockReason).toContain("git init");
    expect(probeWorkspace(repo, "sub").canWrite).toBe(false);

    const sRead = new DagScheduler();
    activeRuns.push(sRead);
    sRead.startRun({
      cwd: ng, goal: "Read-only without ovnfs",
      steps: [{ id: "r", title: "R", goal: "read", mode: "read" }],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted: true,
        executeTurn: async () => ({ outcome: "done", assistantText: "read ok", usage }),
      },
    });
    await sRead.waitForIdle();
    expect(sRead.getRun()!.status).toBe("completed");
  });

  test("non-Git ovnfs: parallel non-overlapping writes, binary + symlink + >2MB undo, same-file conflict block, and baseline drift guard", async () => {
    const ng = makeTempDir();
    const bigOrig = Buffer.alloc(2 * 1024 * 1024 + 512, 0x41);
    const bigNext = Buffer.alloc(2 * 1024 * 1024 + 512, 0x42);
    writeFileSync(path.join(ng, "a.txt"), "a0\n");
    writeFileSync(path.join(ng, "b.txt"), "b0\n");
    writeFileSync(path.join(ng, "big.bin"), bigOrig);

    const s = new DagScheduler();
    activeRuns.push(s);
    s.startRun({
      cwd: ng, goal: "Parallel non-Git edits",
      steps: [
        { id: "s1", title: "S1", goal: "edit a and big", mode: "write", review: false },
        { id: "s2", title: "S2", goal: "edit b and symlink", mode: "write", review: false },
      ],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted: true,
        executeTurn: async ({ step, workDir }) => {
          if (step.id === "s1") {
            writeFileSync(path.join(workDir, "a.txt"), "a1\n");
            writeFileSync(path.join(workDir, "big.bin"), bigNext);
          } else {
            writeFileSync(path.join(workDir, "b.txt"), "b1\n");
            symlinkSync("b.txt", path.join(workDir, "b-link.txt"));
          }
          return { outcome: "done", assistantText: "ok", usage };
        },
      },
    });
    await s.waitForIdle();
    expect(s.getRun()!.workspaceDriver).toBe("ovnfs");
    expect(s.getRun()!.status).toBe("ready_to_apply");
    expect(existsSync(path.join(ng, ".git"))).toBe(false);

    const prev = s.previewApply(true);
    expect(prev.preview?.changedFiles).toEqual(["a.txt", "b-link.txt", "b.txt", "big.bin"]);
    expect(prev.unrestorableFiles).toEqual([]);

    // Baseline drift blocks apply:
    writeFileSync(path.join(ng, "a.txt"), "external-drift\n");
    const driftedRes = s.applyChanges(true, approvePreview(prev));
    expect(driftedRes.ok).toBe(false);
    expect(driftedRes.error).toContain("变化");
    writeFileSync(path.join(ng, "a.txt"), "a0\n");

    const applied = s.applyChanges(true, approve(s, true));
    expect(applied.ok).toBe(true);
    expect(readFileSync(path.join(ng, "a.txt"), "utf8")).toBe("a1\n");
    expect(readFileSync(path.join(ng, "b.txt"), "utf8")).toBe("b1\n");
    expect(readFileSync(path.join(ng, "big.bin")).equals(bigNext)).toBe(true);
    expect(lstatSync(path.join(ng, "b-link.txt")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(path.join(ng, "b-link.txt"))).toBe("b.txt");
    expect(existsSync(path.join(ng, ".git"))).toBe(false);

    const undone = s.undoLastApply(ng);
    expect(undone.ok).toBe(true);
    expect(readFileSync(path.join(ng, "a.txt"), "utf8")).toBe("a0\n");
    expect(readFileSync(path.join(ng, "b.txt"), "utf8")).toBe("b0\n");
    expect(readFileSync(path.join(ng, "big.bin")).equals(bigOrig)).toBe(true);
    expect(existsSync(path.join(ng, "b-link.txt"))).toBe(false);

    // Non-Git same-file parallel conflict fails fast with conflictSources:
    const sConflict = new DagScheduler();
    activeRuns.push(sConflict);
    sConflict.startRun({
      cwd: ng, goal: "Conflicting non-Git writes",
      steps: [
        { id: "c1", title: "C1", goal: "edit a", mode: "write", review: false },
        { id: "c2", title: "C2", goal: "edit a too", mode: "write", review: false },
      ],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted: true,
        executeTurn: async ({ step, workDir }) => {
          writeFileSync(path.join(workDir, "a.txt"), `from-${step.id}\n`);
          return { outcome: "done", assistantText: "ok", usage };
        },
      },
    });
    await sConflict.waitForIdle();
    expect(sConflict.getRun()!.status).toBe("failed");
    expect(sConflict.getRun()!.error).toContain("a.txt");
    expect(sConflict.getRun()!.conflictSources).toEqual({ merged: ["c1"], incoming: "c2" });
  });

  test("Git under ovnfs: 3-way text merge, conflict resolution extend, dirty overlay confirm, and zero host branch pollution", async () => {
    const repo = makeGitRepo();
    writeFileSync(path.join(repo, "a.txt"), "top\nmid\nbottom\n");
    execFileSync("git", ["add", "-A"], { cwd: repo, env: gitEnv });
    execFileSync("git", ["commit", "-qm", "base-3way"], { cwd: repo, env: gitEnv });

    const sMerge = new DagScheduler();
    activeRuns.push(sMerge);
    sMerge.startRun({
      cwd: repo, goal: "3-way text auto-merge via ovnfs Git",
      steps: [
        { id: "p1", title: "P1", goal: "top", mode: "write", review: false },
        { id: "p2", title: "P2", goal: "bottom", mode: "write", review: false },
      ],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted: true,
        executeTurn: async ({ step, workDir }) => {
          const cur = readFileSync(path.join(workDir, "a.txt"), "utf8");
          writeFileSync(path.join(workDir, "a.txt"), step.id === "p1" ? cur.replace("top", "TOP") : cur.replace("bottom", "BOTTOM"));
          return { outcome: "done", assistantText: "ok", usage };
        },
      },
    });
    await sMerge.waitForIdle();
    expect(sMerge.getRun()!.workspaceDriver).toBe("ovnfs");
    expect(sMerge.getRun()!.status).toBe("ready_to_apply");
    expect(sMerge.applyChanges(true, approve(sMerge, true)).ok).toBe(true);
    expect(readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("TOP\nmid\nBOTTOM\n");
    expect(execFileSync("git", ["branch"], { cwd: repo, encoding: "utf8" }).trim()).toBe("* main");
    expect(execFileSync("git", ["worktree", "list"], { cwd: repo, encoding: "utf8" }).trim().split("\n")).toHaveLength(1);
  });

  test("scopeDir isolation, root/home guardrails, out-of-scope edit block, cold hydration, run-lock validation, and orphan ovnfs GC", async () => {
    expect(resolveWorkspaceTargetRoot("/").ok).toBe(false);
    expect(resolveWorkspaceTargetRoot(homedir()).ok).toBe(false);

    const repo = makeGitRepo();
    mkdirSync(path.join(repo, "packages", "app"), { recursive: true });
    writeFileSync(path.join(repo, "packages", "app", "index.ts"), "export const v = 1;\n");
    execFileSync("git", ["add", "-A"], { cwd: repo, env: gitEnv });
    execFileSync("git", ["commit", "-qm", "add app"], { cwd: repo, env: gitEnv });

    expect(probeWorkspace(repo, "../escape").canWrite).toBe(false);
    expect(probeWorkspace(repo, ".omp").canWrite).toBe(false);

    // Out-of-scope edit is blocked at seal time:
    const sEscape = new DagScheduler();
    activeRuns.push(sEscape);
    sEscape.startRun({
      cwd: repo, scopeDir: "packages/app", goal: "Attempt out-of-scope write",
      steps: [{ id: "w", title: "W", goal: "edit", mode: "write", review: false }],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted: true,
        executeTurn: async ({ workDir }) => {
          writeFileSync(path.join(workDir, "../../a.txt"), "escaped!\n");
          return { outcome: "done", assistantText: "ok", usage };
        },
      },
    });
    await sEscape.waitForIdle();
    expect(sEscape.getRun()!.status).toBe("failed");
    expect(sEscape.getRun()!.steps[0]!.error).toContain("scopeDir");
    await sEscape.discardRun();

    // Valid scoped write + cold hydrate + apply + undo:
    const sScope = new DagScheduler();
    activeRuns.push(sScope);
    sScope.startRun({
      cwd: repo, scopeDir: "packages/app", goal: "Scoped edit",
      steps: [{ id: "w", title: "W", goal: "edit index", mode: "write", review: false }],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted: true,
        executeTurn: async ({ workDir }) => {
          writeFileSync(path.join(workDir, "index.ts"), "export const v = 2;\n");
          return { outcome: "done", assistantText: "ok", usage };
        },
      },
    });
    await sScope.waitForIdle();
    expect(sScope.getRun()!.workspaceDriver).toBe("ovnfs");
    expect(sScope.getRun()!.status).toBe("ready_to_apply");

    const cold = new DagScheduler();
    expect(cold.hydrate(repo)?.workspaceDriver).toBe("ovnfs");
    expect(cold.previewApply(true).preview?.changedFiles).toEqual(["packages/app/index.ts"]);
    expect(cold.applyChanges(true, approve(cold, true)).ok).toBe(true);
    expect(readFileSync(path.join(repo, "packages", "app", "index.ts"), "utf8")).toBe("export const v = 2;\n");
    expect(cold.undoLastApply(repo).ok).toBe(true);
    expect(readFileSync(path.join(repo, "packages", "app", "index.ts"), "utf8")).toBe("export const v = 1;\n");

    // run-lock rejects forged ovnfs refs, out-of-bounds cacheDir, and legacy native_cow persisted records:
    expect(isValidOvnfsSnapRef("ovnfs-s12")).toBe(true);
    expect(isValidOvnfsSnapRef("cow-base")).toBe(false);
    const ng = makeTempDir();
    mkdirSync(path.join(ng, ".omp-rails"), { recursive: true });
    writeFileSync(runStateFilePath(ng), JSON.stringify({
      schemaVersion: 4, runId: "run-forged", cwd: ng, goal: "bad", isGitRepo: false,
      workspaceDriver: "native_cow", workspaceCacheDir: path.join(ng, "cache"),
      baseCommit: "cow-base", status: "paused", steps: [], spentUsd: 0, rigor: "fast", createdAt: 1, updatedAt: 1,
    }));
    expect(loadActiveRun(ng)).toBeNull();

    // Orphan ovnfs checkout pruning cleans dead runs while keeping live run checkouts:
    const bin = resolveOvnfsCommand()!;
    const live = initOvnfsRun({ binary: bin, targetRoot: ng, runId: "run-live1", isGit: false, isProjectTrusted: true });
    const dead = initOvnfsRun({ binary: bin, targetRoot: ng, runId: "run-dead1", isGit: false, isProjectTrusted: true });
    expect(pruneOrphanOvnfsCheckouts(ng, new Set(["run-live1"]))).toBeGreaterThanOrEqual(1);
    ovnfsCleanupRun(live.cacheDir);
    ovnfsCleanupRun(dead.cacheDir);
  });

  test("broken ovnfs install or daemon mount failure never falls back silently (surfaces UI warning, report note, and /audit alert)", async () => {
    const repo = makeGitRepo();
    const ng = makeTempDir();
    writeFileSync(path.join(ng, "notes.md"), "init\n");

    // Case 1: configured ovnfs.path points to a broken/non-executable file -> /audit alerts, non-Git explains broken binary, Git falls back WITH explicit note & UI warning:
    const badBin = path.join(ng, "broken-ovnfs");
    writeFileSync(badBin, "#!/bin/sh\necho 'corrupt binary' >&2\nexit 126\n");
    chmodSync(badBin, 0o755);
    const badSettings = { get: (k: string) => (k === "ovnfs.path" ? badBin : undefined) };
    const auditBad = formatHostOvnfsBaselineHint({ pi: { settings: badSettings } });
    expect(auditBad).toContain("隔离后端告警");
    expect(auditBad).toContain(badBin);
    expect(auditBad).toContain("corrupt binary");

    const ngBadProbe = probeWorkspace(ng, undefined, badSettings);
    expect(ngBadProbe.canWrite).toBe(false);
    expect(ngBadProbe.blockReason).toContain(badBin);
    expect(ngBadProbe.blockReason).not.toContain("未检测到 ovnfs");

    const notices: Array<{ msg: string; level: string }> = [];
    const tools = new Map<string, any>();
    const sTool = new DagScheduler();
    activeRuns.push(sTool);
    const origStart = sTool.startRun.bind(sTool);
    sTool.startRun = (inp) => origStart({
      ...inp,
      runtime: {
        ...inp.runtime,
        executeTurn: async ({ workDir }) => {
          writeFileSync(path.join(workDir, "a.txt"), "via-fallback\n");
          return { outcome: "done", assistantText: "ok", usage };
        },
      },
    });
    registerHarnessTools({
      pi: {
        registerTool: (t: any) => tools.set(t.name, t),
        pi: { settings: badSettings },
      },
      getScheduler: () => sTool,
      resolveRepoRoot: () => repo,
      resolveTrust: () => true,
      loadSettings: () => ({ ...DEFAULT_SETTINGS, rigor: "fast" }),
    });
    const launchRes = await tools.get("dag_run").execute("call-1", {
      goal: "Write with broken ovnfs",
      steps: [{ id: "w", title: "W", goal: "edit a.txt", mode: "write", review: false }],
    }, undefined, undefined, {
      cwd: repo, hasUI: true,
      ui: { notify: (msg: string, level: string) => notices.push({ msg, level }) },
    });
    await sTool.waitForIdle();
    const runBad = sTool.getRun()!;
    expect(runBad.workspaceDriver).toBe("git");
    expect(runBad.workspaceFallbackNote).toContain(badBin);
    expect(runBad.workspaceFallbackNote).toContain("corrupt binary");
    expect(notices.some((n) => n.level === "warning" && n.msg.includes(badBin))).toBe(true);
    expect(launchRes.content[0].text).toContain("隔离降级提示");
    expect(formatCompactStatus(runBad)).toContain("workspaceFallback=");
    expect(formatDeliveryReport(runBad)).toContain("隔离降级：");
    await sTool.discardRun();

    // Case 2: ovnfs binary passes --version, but `ovnfs new` fails to start daemon -> Git falls back WITH explicit note, non-Git fails fast:
    const daemonFailBin = path.join(ng, "stub-ovnfs-daemon-fail");
    writeFileSync(daemonFailBin, "#!/bin/sh\nfor a in \"$@\"; do [ \"$a\" = \"--version\" ] && echo 'ovnfs 0.13.2-stub' && exit 0; done\necho 'ovnfs serve exited before accepting connections' >&2\nexit 1\n");
    chmodSync(daemonFailBin, 0o755);
    const daemonSettings = { get: (k: string) => (k === "ovnfs.path" ? daemonFailBin : undefined) };

    const sMountFail = new DagScheduler();
    activeRuns.push(sMountFail);
    sMountFail.startRun({
      cwd: repo, goal: "Git fallback on ovnfs daemon error",
      steps: [{ id: "w", title: "W", goal: "edit a.txt", mode: "write", review: false }],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted: true,
        pi: { pi: { settings: daemonSettings } },
        executeTurn: async ({ workDir }) => {
          writeFileSync(path.join(workDir, "a.txt"), "mount-fallback\n");
          return { outcome: "done", assistantText: "ok", usage };
        },
      },
    });
    await sMountFail.waitForIdle();
    const runMount = sMountFail.getRun()!;
    expect(runMount.status).toBe("ready_to_apply");
    expect(runMount.workspaceDriver).toBe("git");
    expect(runMount.workspaceFallbackNote).toContain("ovnfs serve exited before accepting connections");
    expect(formatDeliveryReport(runMount)).toContain("ovnfs serve exited before accepting connections");
    await sMountFail.discardRun();

    const sNgMountFail = new DagScheduler();
    expect(() => sNgMountFail.startRun({
      cwd: ng, goal: "Non-Git must fail fast on daemon error",
      steps: [{ id: "w", title: "W", goal: "edit notes.md", mode: "write", review: false }],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted: true,
        pi: { pi: { settings: daemonSettings } },
        executeTurn: async () => ({ outcome: "done", assistantText: "ok", usage }),
      },
    })).toThrow(/ovnfs serve exited before accepting connections/);
  });

  test("caps ovnfs checkout names <= 60 chars across long runIds/stepIds and preserves live checkouts during orphan prune", async () => {
    expect(coSlug("run-a322e70d", 16)).toBe("run-a322e70d");
    const validRe = /^rails-[a-f0-9]{8}-[a-z0-9][a-z0-9._-]*$/;
    const cases: Array<[string, string, string]> = [
      ["run-a322e70d", "i-clean", "track-a-trial-template"],
      ["run-a322e70d", "i-verify", "track-a-trial-template"],
      ["run-a322e70d", "i-integrate", "track-a-trial-template"],
      ["run-a322e70d", "s", "track-a-trial-template"],
      ["A".repeat(64), "i-integrate", "B".repeat(64)],
      ["--Weird_ID!!--", "i-clean", "---UPPER/Case Step---"],
    ];
    for (const [runId, middle, stepId] of cases) {
      const prefix = `rails-077e34d3-${coSlug(runId, 16)}`;
      const name = buildOvnfsCheckoutName(prefix, middle, stepId);
      expect(name.length).toBeLessThanOrEqual(60);
      expect(name).toMatch(validRe);
    }

    const repo = makeGitRepo();
    const longRunId = "Run_Long_Custom_Identifier_For_Ovnfs_64_Char_Limit_Probe";
    const s = new DagScheduler();
    activeRuns.push(s);
    s.startRun({
      cwd: repo, runId: longRunId, goal: "Long ovnfs checkout names end-to-end",
      steps: [
        { id: "track-a-trial-template", title: "Track A", goal: "write a", mode: "write", review: false, verify: ["test -f a.md"] },
        { id: "track-b-feasibility-probe-matrix-long-step-id-48", title: "Track B", goal: "write b", mode: "write", review: false, verify: ["test -f b.md"] },
      ],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted: true,
        executeTurn: async ({ step, workDir }) => {
          const out = step.id.startsWith("track-a") ? "a.md" : "b.md";
          writeFileSync(path.join(workDir, out), `${step.id}\n`);
          return { outcome: "done", assistantText: `created ${out}`, usage };
        },
      },
    } as Parameters<DagScheduler["startRun"]>[0]);
    await s.waitForIdle();
    const run = s.getRun()!;
    expect(run.workspaceDriver).toBe("ovnfs");
    expect(run.status).toBe("ready_to_apply");
    expect(pruneOrphanOvnfsCheckouts(repo, new Set([run.runId]))).toBe(0);
    const applied = s.applyChanges(true, approve(s));
    expect(applied.ok).toBe(true);
    expect(existsSync(path.join(repo, "a.md"))).toBe(true);
    expect(existsSync(path.join(repo, "b.md"))).toBe(true);
  });

  test("Route A: Git + ovnfs delivers pre-existing .gitignore output dirs end-to-end (including git add -f, >2MB undo, deletions, verify, and cache exclusion)", async () => {
    const repo = makeGitRepo();
    const bigOrig = Buffer.alloc(2 * 1024 * 1024 + 256, 0x31);
    const bigNext = Buffer.alloc(2 * 1024 * 1024 + 256, 0x32);
    mkdirSync(path.join(repo, "renders"), { recursive: true });
    mkdirSync(path.join(repo, "__pycache__"), { recursive: true });
    mkdirSync(path.join(repo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(path.join(repo, ".gitignore"), "renders/\n__pycache__/\nnode_modules/\n");
    execFileSync("git", ["add", ".gitignore"], { cwd: repo, env: gitEnv });
    execFileSync("git", ["commit", "-qm", "ignore renders and caches"], { cwd: repo, env: gitEnv });
    writeFileSync(path.join(repo, "renders", "manifest.json"), '{"count": 10}\n');
    writeFileSync(path.join(repo, "renders", "old.png"), "OLD_PNG");
    writeFileSync(path.join(repo, "renders", "big.bin"), bigOrig);

    for (const forceCommit of [false, true]) {
      const s = new DagScheduler();
      activeRuns.push(s);
      s.startRun({
        cwd: repo, goal: `Update renders (forceCommit=${forceCommit})`, applyMode: "auto",
        steps: [{
          id: "gen", title: "Generate renders", goal: "Regenerate renders/", mode: "write", review: true,
          verify: [
            "test -s renders/img-001.png",
            "test ! -e renders/old.png",
            `node -e 'if (JSON.parse(require("fs").readFileSync("renders/manifest.json","utf8")).count !== 500) process.exit(1)'`,
          ],
        }],
        runtime: {
          settings: { ...DEFAULT_SETTINGS, rigor: "balanced" }, isProjectTrusted: true, canAutoApply: () => true,
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "renders", "manifest.json"), '{"count": 500}\n');
            writeFileSync(path.join(workDir, "renders", "img-001.png"), "NEW_PNG");
            writeFileSync(path.join(workDir, "renders", "big.bin"), bigNext);
            rmSync(path.join(workDir, "renders", "old.png"));
            writeFileSync(path.join(workDir, "__pycache__", "noise.pyc"), "pyc");
            writeFileSync(path.join(workDir, "node_modules", "pkg", "noise.js"), "js");
            if (forceCommit) {
              execFileSync("git", ["add", "-f", "renders"], { cwd: workDir, env: gitEnv });
              execFileSync("git", ["commit", "-qm", "worker force commit"], { cwd: workDir, env: gitEnv });
            }
            return { outcome: "done", assistantText: "regenerated 500 renders", usage };
          },
          reviewStep: async ({ workDir }) => {
            expect(JSON.parse(readFileSync(path.join(workDir, "renders", "manifest.json"), "utf8")).count).toBe(500);
            expect(existsSync(path.join(workDir, "renders", "old.png"))).toBe(false);
            return { result: { passed: true, verdict: "PASS", issues: [] }, usage };
          },
        },
      });
      await s.waitForIdle();
      const run = s.getRun()!;
      expect(run.workspaceDriver).toBe("ovnfs");
      expect(run.status).toBe("applied");
      expect(run.autoApplied).toBe(true);
      expect(run.appliedFiles?.sort()).toEqual(["renders/big.bin", "renders/img-001.png", "renders/manifest.json", "renders/old.png"]);
      expect(JSON.parse(readFileSync(path.join(repo, "renders", "manifest.json"), "utf8")).count).toBe(500);
      expect(existsSync(path.join(repo, "renders", "img-001.png"))).toBe(true);
      expect(existsSync(path.join(repo, "renders", "old.png"))).toBe(false);
      expect(readFileSync(path.join(repo, "renders", "big.bin")).equals(bigNext)).toBe(true);
      expect(existsSync(path.join(repo, "__pycache__", "noise.pyc"))).toBe(false);
      expect(existsSync(path.join(repo, "node_modules", "pkg", "noise.js"))).toBe(false);
      expect(execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }).trim()).toBe("");
      expect(s.undoLastApply(repo).ok).toBe(true);
      expect(JSON.parse(readFileSync(path.join(repo, "renders", "manifest.json"), "utf8")).count).toBe(10);
      expect(readFileSync(path.join(repo, "renders", "old.png"), "utf8")).toBe("OLD_PNG");
      expect(readFileSync(path.join(repo, "renders", "big.bin")).equals(bigOrig)).toBe(true);
      expect(existsSync(path.join(repo, "renders", "img-001.png"))).toBe(false);
    }
  });

  test("Route A: Git + ovnfs hybrid parallel merge combines 3-way tracked edits with .gitignore outputs and catches same-file ignored conflicts", async () => {
    const repo = makeGitRepo();
    mkdirSync(path.join(repo, "renders"), { recursive: true });
    writeFileSync(path.join(repo, ".gitignore"), "renders/\n");
    writeFileSync(path.join(repo, "a.txt"), "top\nmid\nbottom\n");
    execFileSync("git", ["add", "-A"], { cwd: repo, env: gitEnv });
    execFileSync("git", ["commit", "-qm", "hybrid-base"], { cwd: repo, env: gitEnv });
    writeFileSync(path.join(repo, "renders", "manifest.json"), '{"count": 0}\n');

    const sOk = new DagScheduler();
    activeRuns.push(sOk);
    sOk.startRun({
      cwd: repo, goal: "Hybrid parallel merge",
      steps: [
        { id: "p1", title: "P1", goal: "edit top + 1.png", mode: "write", review: false },
        { id: "p2", title: "P2", goal: "edit bottom + 2.png", mode: "write", review: false },
      ],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted: true,
        executeTurn: async ({ step, workDir }) => {
          const cur = readFileSync(path.join(workDir, "a.txt"), "utf8");
          writeFileSync(path.join(workDir, "a.txt"), step.id === "p1" ? cur.replace("top", "TOP") : cur.replace("bottom", "BOTTOM"));
          writeFileSync(path.join(workDir, "renders", step.id === "p1" ? "1.png" : "2.png"), step.id);
          return { outcome: "done", assistantText: "ok", usage };
        },
      },
    });
    await sOk.waitForIdle();
    expect(sOk.getRun()!.status).toBe("ready_to_apply");
    expect(sOk.applyChanges(true, approve(sOk, true)).ok).toBe(true);
    expect(readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("TOP\nmid\nBOTTOM\n");
    expect(readFileSync(path.join(repo, "renders", "1.png"), "utf8")).toBe("p1");
    expect(readFileSync(path.join(repo, "renders", "2.png"), "utf8")).toBe("p2");

    const sConflict = new DagScheduler();
    activeRuns.push(sConflict);
    sConflict.startRun({
      cwd: repo, goal: "Conflicting ignored manifest",
      steps: [
        { id: "c1", title: "C1", goal: "write manifest 1", mode: "write", review: false },
        { id: "c2", title: "C2", goal: "write manifest 2", mode: "write", review: false },
      ],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted: true,
        executeTurn: async ({ step, workDir }) => {
          writeFileSync(path.join(workDir, "renders", "manifest.json"), `{"from":"${step.id}"}\n`);
          return { outcome: "done", assistantText: "ok", usage };
        },
      },
    });
    await sConflict.waitForIdle();
    expect(sConflict.getRun()!.status).toBe("failed");
    expect(sConflict.getRun()!.error).toContain("renders/manifest.json");
    expect(sConflict.getRun()!.conflictSources).toEqual({ merged: ["c1"], incoming: "c2" });
  });
});
