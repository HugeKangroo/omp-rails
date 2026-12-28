import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { DagScheduler, type ApprovedApplyTarget } from "../../src/runner/dag-scheduler.ts";
import { approvePreview } from "../../src/runner/run-delivery.ts";

const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0 };
const roots: string[] = [];
const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
const prevDisableOvnfs = process.env.OMP_RAILS_DISABLE_OVNFS;
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" };

function makeTempRoot(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "rails-iso-vis-")));
  roots.push(root);
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = path.join(root, "cache");
  return root;
}

function seedGitRepoWithHiddenAssets(repo: string): void {
  mkdirSync(path.join(repo, "src", "a", "b", "c", "d", "e"), { recursive: true });
  mkdirSync(path.join(repo, "data"), { recursive: true });
  mkdirSync(path.join(repo, "logs"), { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env: gitEnv });
  writeFileSync(path.join(repo, ".gitignore"), ".env\n.env.*\n*.local.cache\nlogs/*.log\ndata/\n*.key\n");
  writeFileSync(path.join(repo, ".ompignore"), "private.txt\nsecrets/\n");
  writeFileSync(path.join(repo, "src/mod1.ts"), "export const m1 = 1;\n");
  writeFileSync(path.join(repo, "src/mod2.ts"), "export const m2 = 1;\n");
  writeFileSync(path.join(repo, "logs/README.md"), "# keep logs dir tracked\n");
  execFileSync("git", ["add", "-A"], { cwd: repo, env: gitEnv });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: repo, env: gitEnv });

  writeFileSync(path.join(repo, ".env"), "DB_URL=postgres://local/app\n");
  writeFileSync(path.join(repo, ".env.local"), "FEATURE_FLAG=on\n");
  writeFileSync(path.join(repo, "src/local.cache"), "mixed-dir-ignored\n");
  writeFileSync(path.join(repo, "src/a/b/c/d/e/deep.local.cache"), "depth-6-ignored\n");
  writeFileSync(path.join(repo, "data/metrics.csv"), "k,v\na,1\n");
  for (let i = 0; i < 160; i += 1) writeFileSync(path.join(repo, "logs", `entry-${String(i).padStart(3, "0")}.log`), `line-${i}\n`);
  writeFileSync(path.join(repo, "private.txt"), "ompignore-hidden\n");
  mkdirSync(path.join(repo, "secrets"), { recursive: true });
  writeFileSync(path.join(repo, "secrets/prod.key"), "ompignore-dir-hidden\n");
}

function approve(scheduler: DagScheduler, trusted: boolean): ApprovedApplyTarget {
  return approvePreview(scheduler.previewApply(trusted));
}

afterEach(() => {
  if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
  if (prevDisableOvnfs === undefined) delete process.env.OMP_RAILS_DISABLE_OVNFS;
  else process.env.OMP_RAILS_DISABLE_OVNFS = prevDisableOvnfs;
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe("OMP-style CoW-first full-tree isolation & private bare Git store", () => {
  test("parallel Git workspaces expose .env, mixed-dir, >128 & depth-6 gitignored files with zero host .git pollution and zero scratch leak", async () => {
    const root = makeTempRoot();
    const repo = path.join(root, "repo");
    seedGitRepoWithHiddenAssets(repo);
    const scheduler = new DagScheduler();
    const seenByStep = new Map<string, { env: boolean; envLocal: boolean; mixed: boolean; deep: boolean; log159: boolean; ompHidden: boolean; dirHidden: boolean; gitOk: boolean }>();

    scheduler.startRun({
      cwd: repo,
      goal: "Parallel edit using local .env and ignored logs",
      steps: [
        { id: "p1", title: "P1", goal: "Edit mod1", mode: "write", review: false },
        { id: "p2", title: "P2", goal: "Edit mod2", mode: "write", review: false },
      ],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
        isProjectTrusted: true,
        executeTurn: async ({ step, workDir }) => {
          const gitSt = execFileSync("git", ["status", "--porcelain"], { cwd: workDir, encoding: "utf8" }).trim();
          seenByStep.set(step.id, {
            env: readFileSync(path.join(workDir, ".env"), "utf8").includes("DB_URL=postgres"),
            envLocal: readFileSync(path.join(workDir, ".env.local"), "utf8").includes("FEATURE_FLAG=on"),
            mixed: readFileSync(path.join(workDir, "src/local.cache"), "utf8").includes("mixed-dir-ignored"),
            deep: readFileSync(path.join(workDir, "src/a/b/c/d/e/deep.local.cache"), "utf8").includes("depth-6-ignored"),
            log159: readFileSync(path.join(workDir, "logs/entry-159.log"), "utf8").includes("line-159"),
            ompHidden: !existsSync(path.join(workDir, "private.txt")),
            dirHidden: !existsSync(path.join(workDir, "secrets/prod.key")),
            gitOk: gitSt === "",
          });
          mkdirSync(path.join(workDir, ".cache"), { recursive: true });
          mkdirSync(path.join(workDir, "__pycache__"), { recursive: true });
          writeFileSync(path.join(workDir, ".cache/ephemeral.tmp"), `scratch-${step.id}\n`);
          writeFileSync(path.join(workDir, "__pycache__/scratch.pyc"), `pyc-${step.id}\n`);
          writeFileSync(path.join(workDir, `data/${step.id}.csv`), `k,v\n${step.id},2\n`);
          writeFileSync(path.join(workDir, step.id === "p1" ? "src/mod1.ts" : "src/mod2.ts"), `export const ${step.id} = 2;\n`);
          return { outcome: "done", assistantText: "done", usage };
        },
        reviewStep: async ({ workDir, diffPatch }) => {
          expect(readFileSync(path.join(workDir, ".env"), "utf8")).toContain("DB_URL=postgres");
          expect(existsSync(path.join(workDir, "private.txt"))).toBe(false);
          expect(diffPatch).not.toContain("DB_URL");
          expect(diffPatch).not.toContain("mixed-dir-ignored");
          return { result: { passed: true, verdict: "PASS", issues: [] }, usage };
        },
      },
    });
    await scheduler.waitForIdle();
    const run = scheduler.getRun()!;
    expect(run.status).toBe("ready_to_apply");
    expect(run.workspaceDriver).toBe("ovnfs");
    for (const id of ["p1", "p2"]) {
      expect(seenByStep.get(id)).toEqual({
        env: true, envLocal: true, mixed: true, deep: true, log159: true, ompHidden: true, dirHidden: true, gitOk: true,
      });
    }
    expect(execFileSync("git", ["branch"], { cwd: repo, encoding: "utf8" }).trim()).toBe("* main");
    expect(execFileSync("git", ["worktree", "list"], { cwd: repo, encoding: "utf8" }).trim().split("\n")).toHaveLength(1);
    expect(existsSync(path.join(repo, ".omp-rails", "worktrees"))).toBe(false);

    const prev = scheduler.previewApply(true);
    expect(prev.preview?.changedFiles).toEqual(["data/p1.csv", "data/p2.csv", "src/mod1.ts", "src/mod2.ts"]);
    expect(scheduler.applyChanges(true, approve(scheduler, true)).ok).toBe(true);
    expect(readFileSync(path.join(repo, "src/mod1.ts"), "utf8")).toContain("2");
    expect(readFileSync(path.join(repo, "src/mod2.ts"), "utf8")).toContain("2");
    expect(readFileSync(path.join(repo, "data/p1.csv"), "utf8")).toContain("p1,2");
    expect(readFileSync(path.join(repo, "data/p2.csv"), "utf8")).toContain("p2,2");
    expect(readFileSync(path.join(repo, ".env"), "utf8")).toBe("DB_URL=postgres://local/app\n");
    expect(existsSync(path.join(repo, ".cache/ephemeral.tmp"))).toBe(false);
    expect(existsSync(path.join(repo, "__pycache__/scratch.pyc"))).toBe(false);
  });

  test("untrusted Git and non-Git runs strip .env and *.key while non-CoW fallback still bridges >128 ignored files and .env for trusted runs", async () => {
    const root = makeTempRoot();
    const repo = path.join(root, "untrusted-repo");
    seedGitRepoWithHiddenAssets(repo);
    writeFileSync(path.join(repo, "tls.key"), "PRIVATE_KEY\n");

    const sUntrusted = new DagScheduler();
    let untrustedEnvHidden = false;
    let untrustedKeyHidden = false;
    sUntrusted.startRun({
      cwd: repo,
      goal: "Untrusted write",
      steps: [{ id: "u", title: "U", goal: "Edit mod1", mode: "write", review: false }],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
        isProjectTrusted: false,
        executeTurn: async ({ workDir }) => {
          untrustedEnvHidden = !existsSync(path.join(workDir, ".env")) && !existsSync(path.join(workDir, ".env.local"));
          untrustedKeyHidden = !existsSync(path.join(workDir, "tls.key"));
          writeFileSync(path.join(workDir, "src/mod1.ts"), "export const m1 = 9;\n");
          return { outcome: "done", assistantText: "ok", usage };
        },
      },
    });
    await sUntrusted.waitForIdle();
    expect(sUntrusted.getRun()!.status).toBe("ready_to_apply");
    expect(untrustedEnvHidden).toBe(true);
    expect(untrustedKeyHidden).toBe(true);
    await sUntrusted.cancelRun();

    process.env.OMP_RAILS_DISABLE_OVNFS = "1";
    const sNonCow = new DagScheduler();
    let nonCowSawEnv = false;
    let nonCowSaw159 = false;
    let nonCowSawMixed = false;
    sNonCow.startRun({
      cwd: repo,
      goal: "Git fallback bridge check without ovnfs",
      steps: [{ id: "nc", title: "NC", goal: "Edit mod1", mode: "write", review: false }],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
        isProjectTrusted: true,
        executeTurn: async ({ workDir }) => {
          nonCowSawEnv = existsSync(path.join(workDir, ".env"));
          nonCowSaw159 = existsSync(path.join(workDir, "logs/entry-159.log"));
          nonCowSawMixed = existsSync(path.join(workDir, "src/local.cache"));
          writeFileSync(path.join(workDir, "src/mod1.ts"), "export const m1 = 7;\n");
          return { outcome: "done", assistantText: "ok", usage };
        },
      },
    });
    await sNonCow.waitForIdle();
    expect(sNonCow.getRun()!.workspaceDriver).toBe("git");
    expect(sNonCow.getRun()!.status).toBe("ready_to_apply");
    expect(nonCowSawEnv).toBe(true);
    expect(nonCowSaw159).toBe(true);
    expect(nonCowSawMixed).toBe(true);
    await sNonCow.cancelRun();
  });

  test("non-Git trusted CoW workspace sees .env, mixed-dir & depth-6 ignored files and keeps zero .git in host", async () => {
    const root = makeTempRoot();
    const ng = path.join(root, "non-git-proj");
    mkdirSync(path.join(ng, "src", "a", "b", "c", "d", "e"), { recursive: true });
    mkdirSync(path.join(ng, "build"), { recursive: true });
    writeFileSync(path.join(ng, ".gitignore"), ".env\n*.local.cache\nbuild/cache/\n");
    writeFileSync(path.join(ng, ".ompignore"), "secret-note.txt\n");
    writeFileSync(path.join(ng, "app.txt"), "v1\n");
    writeFileSync(path.join(ng, "build/keep.txt"), "tracked-in-build\n");
    mkdirSync(path.join(ng, "build/cache"), { recursive: true });
    writeFileSync(path.join(ng, "build/cache/item.bin"), "ignored-sub\n");
    writeFileSync(path.join(ng, ".env"), "LOCAL_ENV=yes\n");
    writeFileSync(path.join(ng, "src/a/b/c/d/e/deep.local.cache"), "deep-ng\n");
    writeFileSync(path.join(ng, "secret-note.txt"), "hide-me\n");

    const sNg = new DagScheduler();
    let sawAll = false;
    sNg.startRun({
      cwd: ng,
      goal: "Update app.txt",
      steps: [{ id: "w", title: "W", goal: "Update app.txt", mode: "write", review: false }],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
        isProjectTrusted: true,
        executeTurn: async ({ workDir }) => {
          sawAll = readFileSync(path.join(workDir, ".env"), "utf8").includes("LOCAL_ENV=yes")
            && readFileSync(path.join(workDir, "build/cache/item.bin"), "utf8").includes("ignored-sub")
            && readFileSync(path.join(workDir, "src/a/b/c/d/e/deep.local.cache"), "utf8").includes("deep-ng")
            && !existsSync(path.join(workDir, "secret-note.txt"));
          writeFileSync(path.join(workDir, "app.txt"), "v2\n");
          return { outcome: "done", assistantText: "ok", usage };
        },
      },
    });
    await sNg.waitForIdle();
    expect(sNg.getRun()!.workspaceDriver).toBe("ovnfs");
    expect(sNg.getRun()!.status).toBe("ready_to_apply");
    expect(sawAll).toBe(true);
    expect(sNg.applyChanges(true, approve(sNg, true)).ok).toBe(true);
    expect(readFileSync(path.join(ng, "app.txt"), "utf8")).toBe("v2\n");
    expect(existsSync(path.join(ng, ".git"))).toBe(false);
  });
});
