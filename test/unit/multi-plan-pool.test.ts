import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { evaluateToolPolicy } from "../../src/core/policy.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { buildDynamicRunStateBlock, buildStaticPlaybookBlock, reconcileHostSystemPrompt } from "../../src/host/playbook.ts";
import { registerHarnessTools } from "../../src/host/tools.ts";
import { SessionPlanPool } from "../../src/runner/plan-pool.ts";
import { loadSessionRuns, pruneStaleSessionRuns } from "../../src/runner/run-lock.ts";
import { RunLaunchConflictError } from "../../src/runner/run-store.ts";

const roots: string[] = [];
const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;

function makeGitRepo(prefix = "rails-multi-pool-"): string {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  roots.push(base);
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = path.join(base, "cache");
  const repo = path.join(base, "repo");
  mkdirSync(repo, { recursive: true });
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" };
  execFileSync("git", ["init", "-b", "main"], { cwd: repo, env });
  writeFileSync(path.join(repo, "a.txt"), "base-a\n");
  writeFileSync(path.join(repo, "b.txt"), "base-b\n");
  writeFileSync(path.join(repo, "shared.txt"), "base-shared\n");
  execFileSync("git", ["add", "-A"], { cwd: repo, env });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo, env });
  return repo;
}

const makeReviewPi = () => ({
  getAllTools: () => [],
  pi: {
    isReadOnlyAgent: () => true,
    createAgentSession: async () => ({
      session: {
        messages: [{ role: "assistant", stopReason: "stop", content: "OK." }],
        getActiveToolNames: () => ["read"],
        getAllToolNames: () => ["read"],
        setActiveToolsByName: async () => undefined,
        prompt: async function (this: any) {
          this.messages.unshift({ role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "OK." } } });
        },
        dispose: async () => undefined,
      },
    }),
  },
});

const USAGE = { inputTokens: 10, outputTokens: 5, costUsd: 0 };

afterEach(() => {
  if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe("SessionPlanPool: multi-plan concurrency, fair-share lanes, runId routing, and per-run undo stack", () => {
  test("shares 4 active lanes fairly so a late 1-step Plan B runs and auto-applies while Plan A is still running", async () => {
    const repo = makeGitRepo();
    const pool = new SessionPlanPool("sess-fair");
    const releases = new Map<string, () => void>();
    let releaseAllA = false;
    const started: string[] = [];
    let activeNow = 0, peakActive = 0;

    const makeRuntime = (idPrefix: string) => ({
      pi: { ...makeReviewPi(), pi: { ...makeReviewPi().pi, settings: { getGlobalSettings: () => ({ task: { maxConcurrency: 4 } }) } } },
      hostCtx: { cwd: repo, hasUI: true },
      isProjectTrusted: true,
      settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const, parallelism: "100%" as const },
      canAutoApply: () => true,
      executeTurn: async ({ step, workDir }: any) => {
        const key = `${idPrefix}:${step.id}`;
        started.push(key);
        activeNow += 1;
        peakActive = Math.max(peakActive, activeNow);
        if (!(releaseAllA && idPrefix === "A")) await new Promise<void>((resolve) => releases.set(key, resolve));
        activeNow -= 1;
        writeFileSync(path.join(workDir, step.id === "plan-b" ? "b.txt" : `${step.id}.txt`), `${key}\n`);
        return { outcome: "done" as const, assistantText: `done ${key}`, usage: USAGE };
      },
    });

    const planA = pool.startRun({
      cwd: repo, goal: "Large Plan A", applyMode: "auto", autoApplySession: "s1",
      steps: Array.from({ length: 6 }, (_, i) => ({ id: `a${i + 1}`, title: `A${i + 1}`, goal: `Write a${i + 1}.txt`, mode: "write" as const, review: true })),
      runtime: makeRuntime("A"),
    });
    for (let i = 0; i < 30 && started.length < 4; i++) await Bun.sleep(10);
    expect(started.length).toBe(4);
    expect(activeNow).toBe(4);

    const planB = pool.startRun({
      cwd: repo, goal: "Quick Plan B", applyMode: "auto", autoApplySession: "s1",
      steps: [{ id: "plan-b", title: "B", goal: "Write b.txt", mode: "write", review: true }],
      runtime: makeRuntime("B"),
    });
    expect(loadSessionRuns(repo, "sess-fair").map((r) => r.runId)).toEqual([planB.runId, planA.runId]);
    expect(pruneStaleSessionRuns(repo, "other-sess")).toBe(0);

    releases.get("A:a1")!();
    for (let i = 0; i < 60 && !started.includes("B:plan-b"); i++) await Bun.sleep(15);
    expect(started).toContain("B:plan-b");
    expect(peakActive).toBeLessThanOrEqual(4);

    releases.get("B:plan-b")!();
    for (let i = 0; i < 80 && pool.getScheduler(planB.runId)?.getRun()?.status !== "applied"; i++) await Bun.sleep(20);
    expect(pool.getScheduler(planB.runId)?.getRun()?.status).toBe("applied");
    expect(readFileSync(path.join(repo, "b.txt"), "utf8")).toBe("B:plan-b\n");
    expect(pool.getScheduler(planA.runId)?.getRun()?.status).toBe("running");

    const undoB = pool.undoApply(repo, planB.runId);
    expect(undoB.ok).toBe(true);
    expect(readFileSync(path.join(repo, "b.txt"), "utf8")).toBe("base-b\n");
    expect(pool.getScheduler(planB.runId)?.getRun()?.undone).toBe(true);

    releaseAllA = true;
    for (const [k, fn] of releases) if (k.startsWith("A:")) fn();
    await pool.waitForIdle();
    for (let i = 0; i < 120 && pool.getScheduler(planA.runId)?.getRun()?.status !== "applied"; i++) await Bun.sleep(20);
    expect(pool.getScheduler(planA.runId)?.getRun()?.status).toBe("applied");
    expect(readFileSync(path.join(repo, "a6.txt"), "utf8")).toBe("A:a6\n");
    expect(peakActive).toBeLessThanOrEqual(4);
  }, 15_000);

  test("enforces 3 occupied plan slots, evicts terminal runs on new launch, and holds overlapping concurrent write at apply", async () => {
    const repo = makeGitRepo();
    const pool = new SessionPlanPool("sess-cap");
    const makeRt = (file: string, content: string) => ({
      pi: makeReviewPi(), hostCtx: { cwd: repo, hasUI: true }, isProjectTrusted: true,
      settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const }, canAutoApply: () => true,
      executeTurn: async ({ workDir }: any) => {
        writeFileSync(path.join(workDir, file), `${content}\n`);
        return { outcome: "done" as const, assistantText: content, usage: USAGE };
      },
    });

    const p1 = pool.startRun({ cwd: repo, goal: "P1 shared", applyMode: "confirm", steps: [{ id: "w1", title: "W1", goal: "edit shared.txt", mode: "write", review: false }], runtime: makeRt("shared.txt", "one") });
    await pool.waitForIdle();
    const p2 = pool.startRun({ cwd: repo, goal: "P2 shared", applyMode: "confirm", steps: [{ id: "w2", title: "W2", goal: "edit shared.txt", mode: "write", review: false }], runtime: makeRt("shared.txt", "two") });
    await pool.waitForIdle();
    const p3 = pool.startRun({ cwd: repo, goal: "P3 a", applyMode: "confirm", steps: [{ id: "w3", title: "W3", goal: "edit a.txt", mode: "write", review: false }], runtime: makeRt("a.txt", "three") });
    await pool.waitForIdle();

    expect(() => pool.startRun({
      cwd: repo, goal: "P4 blocked", steps: [{ id: "r4", title: "R4", goal: "read", mode: "read", review: false }], runtime: makeRt("a.txt", "x"),
    })).toThrow(RunLaunchConflictError);

    const s1 = pool.getScheduler(p1.runId)!;
    const prev1 = s1.previewApply(true);
    expect(s1.applyChanges(true, {
      runId: prev1.run.runId, revision: prev1.run.revision ?? 0, baseCommit: prev1.run.baseCommit,
      candidateCommit: prev1.run.candidateCommit, verifiedConfigHash: prev1.run.verifiedConfigHash,
      changedFiles: prev1.preview!.changedFiles, unrestorableFiles: prev1.unrestorableFiles,
    }).ok).toBe(true);
    expect(readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("one\n");

    const s2 = pool.getScheduler(p2.runId)!;
    const prev2 = s2.previewApply(true);
    const overlap = s2.applyChanges(true, {
      runId: prev2.run.runId, revision: prev2.run.revision ?? 0, baseCommit: prev2.run.baseCommit,
      candidateCommit: prev2.run.candidateCommit, verifiedConfigHash: prev2.run.verifiedConfigHash,
      changedFiles: prev2.preview!.changedFiles, unrestorableFiles: prev2.unrestorableFiles,
    });
    expect(overlap.ok).toBe(false);
    expect(readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("one\n");

    const p4 = pool.startRun({ cwd: repo, goal: "P4 after P1 applied", applyMode: "confirm", steps: [{ id: "w4", title: "W4", goal: "edit b.txt", mode: "write", review: false }], runtime: makeRt("b.txt", "four") });
    await pool.waitForIdle();
    const persisted = loadSessionRuns(repo, "sess-cap");
    expect(persisted.length).toBeLessThanOrEqual(3);
    expect(persisted.some((r) => r.runId === p4.runId)).toBe(true);
    expect(persisted.some((r) => r.runId === p3.runId)).toBe(true);

    const s3 = pool.getScheduler(p3.runId)!;
    const prev3 = s3.previewApply(true);
    expect(s3.applyChanges(true, {
      runId: prev3.run.runId, revision: prev3.run.revision ?? 0, baseCommit: prev3.run.baseCommit,
      candidateCommit: prev3.run.candidateCommit, verifiedConfigHash: prev3.run.verifiedConfigHash,
      changedFiles: prev3.preview!.changedFiles, unrestorableFiles: prev3.unrestorableFiles,
    }).ok).toBe(true);
    const s4 = pool.getScheduler(p4.runId)!;
    const prev4 = s4.previewApply(true);
    expect(s4.applyChanges(true, {
      runId: prev4.run.runId, revision: prev4.run.revision ?? 0, baseCommit: prev4.run.baseCommit,
      candidateCommit: prev4.run.candidateCommit, verifiedConfigHash: prev4.run.verifiedConfigHash,
      changedFiles: prev4.preview!.changedFiles, unrestorableFiles: prev4.unrestorableFiles,
    }).ok).toBe(true);

    expect(pool.undoApply(repo, p3.runId).ok).toBe(true);
    expect(readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("base-a\n");
    expect(readFileSync(path.join(repo, "b.txt"), "utf8")).toBe("four\n");
    expect(readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("one\n");
    expect(pool.undoApply(repo, p4.runId).ok).toBe(true);
    expect(readFileSync(path.join(repo, "b.txt"), "utf8")).toBe("base-b\n");
  });

  test("requires runId when 2+ plans are ambiguous, auto-routes unique status, guards Git drift across peers, and keeps systemPrompt KV-invariant", async () => {
    const repo = makeGitRepo();
    const pool = new SessionPlanPool("sess-route");
    const tools = new Map<string, any>();
    registerHarnessTools({
      pi: { registerTool: (t: any) => tools.set(t.name, t), pi: {} },
      getPlanPool: () => pool,
      getScheduler: () => pool.getScheduler()!,
      resolveRepoRoot: () => repo,
      resolveSessionId: () => "sess-route",
      resolveTrust: () => true,
      loadSettings: () => ({ ...DEFAULT_SETTINGS, rigor: "fast" }),
    });

    let askCount = 0;
    const rt = {
      pi: makeReviewPi(), hostCtx: { cwd: repo, hasUI: true }, isProjectTrusted: true,
      settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const },
      executeTurn: async ({ step }: any) => {
        if (!step.answer && askCount < 2) {
          askCount += 1;
          return { outcome: "needs_decision" as const, assistantText: "", decision: { question: `Pick for ${step.id}?`, options: ["A", "B"], timing: "now" as const, askedAt: Date.now() }, usage: USAGE };
        }
        return { outcome: "done" as const, assistantText: `resolved ${step.answer}`, usage: USAGE };
      },
    };
    const r1 = pool.startRun({ cwd: repo, goal: "Plan 1 auth", steps: [{ id: "q1", title: "Q1", goal: "check src/auth.ts", mode: "read", review: false }], runtime: rt });
    const r2 = pool.startRun({ cwd: repo, goal: "Plan 2 docs", steps: [{ id: "q2", title: "Q2", goal: "update docs/guide.md", mode: "write", grant: { writablePaths: ["docs/guide.md"] }, review: false }], runtime: rt });
    for (let i = 0; i < 60 && pool.listRuns().filter((r) => r.status === "waiting_decision").length < 2; i++) await Bun.sleep(15);

    const statusAll = await tools.get("dag_control")!.execute("c1", { action: "status" }, undefined, undefined, { cwd: repo, isProjectTrusted: true, hasUI: true });
    expect(statusAll.content[0].text).toContain("slots=2/3");
    expect(statusAll.content[0].text).toContain(r1.runId);
    expect(statusAll.content[0].text).toContain(r2.runId);

    const ambigCancel = await tools.get("dag_control")!.execute("c2", { action: "cancel" }, undefined, undefined, { cwd: repo, isProjectTrusted: true, hasUI: true });
    expect(ambigCancel.content[0].text).toContain("请显式传入 runId");

    const ambigAns = await tools.get("dag_control")!.execute("c3", { action: "answer", answer: "A" }, undefined, undefined, { cwd: repo, isProjectTrusted: true, hasUI: true });
    expect(ambigAns.content[0].text).toContain("请显式传入 runId");

    const okAns1 = await tools.get("dag_control")!.execute("c4", { action: "answer", runId: r1.runId, answer: "A" }, undefined, undefined, { cwd: repo, isProjectTrusted: true, hasUI: true });
    expect(okAns1.content[0].text).toContain("已将用户拍板传回");
    const uniqueAns2 = await tools.get("dag_control")!.execute("c5", { action: "answer", answer: "B" }, undefined, undefined, { cwd: repo, isProjectTrusted: true, hasUI: true });
    expect(uniqueAns2.content[0].text).toContain("已将用户拍板传回");
    await pool.waitForIdle();

    const dynBlock = buildDynamicRunStateBlock("rails", [
      { ...r1, status: "running" },
      { ...r2, status: "running" },
    ])!;
    expect(dynBlock).toContain("计划槽位 2/3");
    expect(dynBlock).toContain("docs/guide.md");
    expect(dynBlock).toContain("须显式传目标 runId");

    const idleSys = reconcileHostSystemPrompt(["BASE"], "rails", buildStaticPlaybookBlock("rails", "SPEC.md"));
    const busySys = reconcileHostSystemPrompt(["BASE"], "rails", buildStaticPlaybookBlock("rails", "SPEC.md"));
    expect(busySys).toEqual(idleSys);

    const drift = evaluateToolPolicy({
      actor: "main", pi: { pi: { isReadOnlyAgent: () => false } },
      ev: { toolName: "bash", input: { command: "git checkout -b other" } },
      cwd: repo, repoRoot: repo, trusted: true, mode: "rails",
      runs: [{ ...r1, status: "applied" }, { ...r2, status: "running" }],
    });
    expect(drift.action).toBe("block");
    expect(existsSync(path.join(repo, ".omp-rails"))).toBe(true);
  });
});
