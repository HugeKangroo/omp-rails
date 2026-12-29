import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { collectUpstreamDeliverables, deliveryGaps } from "../../src/core/deliverable.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { expandTemplateSteps } from "../../src/core/templates.ts";
import railsExtension from "../../src/entry.ts";
import { buildPlaybookBlock } from "../../src/host/playbook.ts";
import { syncHostStatusUi } from "../../src/host/status-ui.ts";
import { resolveLocalUriPath } from "../../src/core/paths.ts";
import { assembleBlindReviewVerdict, buildBlindReviewGoal } from "../../src/runner/blind-review.ts";
import { DagScheduler, runStateFilePath } from "../../src/runner/dag-scheduler.ts";
import { collectRunUnverifiedNotes, formatDeliveryReport } from "../../src/runner/run-store.ts";
import { buildStepUserPrompt } from "../../src/runner/step-prompt.ts";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@local",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@local",
};

function initGitRepo(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, env: GIT_ENV });
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, body, "utf8");
  }
  execFileSync("git", ["add", "-A"], { cwd: dir, env: GIT_ENV });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, env: GIT_ENV });
}

function approveCurrent(scheduler: DagScheduler) {
  const run = scheduler.getRun()!;
  const prev = scheduler.previewApply(true);
  return {
    runId: run.runId,
    revision: run.revision ?? 0,
    baseCommit: run.baseCommit,
    candidateCommit: run.candidateCommit,
    verifiedConfigHash: run.verifiedConfigHash,
    changedFiles: prev.preview?.changedFiles ?? [],
  };
}

describe("F6-F11 delivery & review regressions", () => {
  test("F6 (E06): ovnfs delivers .gitignore sales.csv + index.txt end-to-end with undo, while Git fallback omits sales.csv and fails sealed review", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "rails-f6-e06-"));
    const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0.001 };
    const hasSales31 = (dir: string): boolean => existsSync(path.join(dir, "sales.csv")) && readFileSync(path.join(dir, "sales.csv"), "utf8") === "31";
    const prevDisable = process.env.OMP_RAILS_DISABLE_OVNFS;
    try {
      // ovnfs (default): sales.csv is gitignored, yet both files are sealed, seen by downstream read & review, applied, and undone:
      const ignoredOvnfsRepo = path.join(root, "ignored-ovnfs");
      initGitRepo(ignoredOvnfsRepo, { ".gitignore": "sales.csv\n" });
      const ovnfsWorkerSaw: Array<[string, boolean]> = [];
      const ovnfsReviewSaw: Array<[string, boolean]> = [];
      const sOvnfs = new DagScheduler();
      sOvnfs.startRun({
        cwd: ignoredOvnfsRepo,
        goal: "Create sales.csv containing 31 and a matching index.txt, then verify both",
        steps: [
          { id: "w", title: "Write", mode: "write", goal: "Write sales.csv and index.txt" },
          { id: "r", title: "Check", mode: "read", dependsOn: ["w"], goal: "Read sales.csv and confirm it holds 31" },
        ],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          executeTurn: async ({ step, workDir }) => {
            if (step.mode === "write") {
              writeFileSync(path.join(workDir, "sales.csv"), "31");
              writeFileSync(path.join(workDir, "index.txt"), "sales.csv");
            }
            ovnfsWorkerSaw.push([step.id, hasSales31(workDir)]);
            return { outcome: "done", assistantText: "sales.csv holds 31", usage };
          },
          reviewStep: async ({ step, workDir }) => {
            const ok = hasSales31(workDir);
            ovnfsReviewSaw.push([step.id, ok]);
            return { result: { passed: ok, verdict: ok ? "PASS" : "FAIL", issues: ok ? [] : ["missing"] }, usage };
          },
        },
      });
      await sOvnfs.waitForIdle();
      expect(sOvnfs.getRun()!.workspaceDriver).toBe("ovnfs");
      expect(ovnfsWorkerSaw).toContainEqual(["r", true]);
      expect(ovnfsReviewSaw).toEqual([["r", true], ["_integrate", true]]);
      expect(sOvnfs.getRun()!.status).toBe("ready_to_apply");
      expect(sOvnfs.applyChanges(true, approveCurrent(sOvnfs)).ok).toBe(true);
      expect(hasSales31(ignoredOvnfsRepo)).toBe(true);
      expect(existsSync(path.join(ignoredOvnfsRepo, "index.txt"))).toBe(true);
      expect(sOvnfs.undoLastApply(ignoredOvnfsRepo).ok).toBe(true);
      expect(existsSync(path.join(ignoredOvnfsRepo, "sales.csv"))).toBe(false);

      // Git fallback (without ovnfs): gitignored sales.csv is omitted from sealed snapshot and fails downstream read + review:
      process.env.OMP_RAILS_DISABLE_OVNFS = "1";
      const ignoredRepo = path.join(root, "ignored");
      initGitRepo(ignoredRepo, { ".gitignore": "sales.csv\n" });
      const workerSawSales: Array<[string, boolean]> = [];
      const reviewSawSales: Array<[string, boolean]> = [];
      const sIgnored = new DagScheduler();
      sIgnored.startRun({
        cwd: ignoredRepo,
        goal: "Create sales.csv containing 31 and a matching index.txt, then verify both",
        steps: [
          { id: "w", title: "Write", mode: "write", goal: "Write sales.csv and index.txt" },
          { id: "r", title: "Check", mode: "read", dependsOn: ["w"], goal: "Read sales.csv and confirm it holds 31" },
        ],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          executeTurn: async ({ step, workDir }) => {
            if (step.mode === "write") {
              writeFileSync(path.join(workDir, "sales.csv"), "31");
              writeFileSync(path.join(workDir, "index.txt"), "sales.csv");
            }
            workerSawSales.push([step.id, hasSales31(workDir)]);
            return { outcome: "done", assistantText: "checked sales.csv", usage };
          },
          reviewStep: async ({ step, workDir }) => {
            const ok = hasSales31(workDir);
            reviewSawSales.push([step.id, ok]);
            return { result: { passed: ok, verdict: ok ? "PASS" : "FAIL", issues: ok ? [] : ["sales.csv missing in sealed snapshot"] }, usage };
          },
        },
      });
      await sIgnored.waitForIdle();
      const ignoredRun = sIgnored.getRun()!;
      expect(ignoredRun.workspaceDriver).toBe("git");
      expect(workerSawSales).toContainEqual(["r", false]);
      expect(reviewSawSales.length).toBeGreaterThan(0);
      expect(reviewSawSales.every(([, ok]) => ok === false)).toBe(true);
      expect(ignoredRun.status).toBe("failed");
      expect(formatDeliveryReport(ignoredRun)).toContain("sales.csv missing in sealed snapshot");
      await sIgnored.discardRun();

      // Positive control: .gitignore does not ignore sales.csv -> both files sealed, read & review see 31, and both apply cleanly:
      const cleanRepo = path.join(root, "clean");
      initGitRepo(cleanRepo, { ".gitignore": "other.csv\n" });
      const cleanWorkerSaw: Array<[string, boolean]> = [];
      const cleanReviewSaw: Array<[string, boolean]> = [];
      const sClean = new DagScheduler();
      sClean.startRun({
        cwd: cleanRepo,
        goal: "Create sales.csv containing 31 and a matching index.txt, then verify both",
        steps: [
          { id: "w", title: "Write", mode: "write", goal: "Write sales.csv and index.txt" },
          { id: "r", title: "Check", mode: "read", dependsOn: ["w"], goal: "Read sales.csv and confirm it holds 31" },
        ],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          executeTurn: async ({ step, workDir }) => {
            if (step.mode === "write") {
              writeFileSync(path.join(workDir, "sales.csv"), "31");
              writeFileSync(path.join(workDir, "index.txt"), "sales.csv");
            }
            cleanWorkerSaw.push([step.id, hasSales31(workDir)]);
            return { outcome: "done", assistantText: "sales.csv holds 31", usage };
          },
          reviewStep: async ({ step, workDir }) => {
            const ok = hasSales31(workDir);
            cleanReviewSaw.push([step.id, ok]);
            return { result: { passed: ok, verdict: ok ? "PASS" : "FAIL", issues: ok ? [] : ["missing"] }, usage };
          },
        },
      });
      await sClean.waitForIdle();
      expect(cleanWorkerSaw).toContainEqual(["r", true]);
      expect(cleanReviewSaw).toEqual([["r", true], ["_integrate", true]]);
      expect(sClean.getRun()!.status).toBe("ready_to_apply");
      const applied = sClean.applyChanges(true, approveCurrent(sClean));
      expect(applied.ok).toBe(true);
      expect(hasSales31(cleanRepo)).toBe(true);
      expect(existsSync(path.join(cleanRepo, "index.txt"))).toBe(true);
    } finally {
      if (prevDisable === undefined) delete process.env.OMP_RAILS_DISABLE_OVNFS;
      else process.env.OMP_RAILS_DISABLE_OVNFS = prevDisable;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("F7 (E07): integrated review after parallel writes receives ancestor read decisions (USD 31) alongside diff (USD 29); single-write control unchanged", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "rails-f7-e07-"));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), "rails-f7-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0.001 };
    try {
      for (const variant of ["single", "pair"] as const) {
        const dir = path.join(root, variant);
        mkdirSync(dir, { recursive: true });
        let asked = false;
        const captured: Array<{ stepId: string; prompt: string; has31InDecisions: boolean; has31InUpstream: boolean; hasReportInUpstream: boolean; has29InDiff: boolean }> = [];
        const runtime = {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const },
          executeTurn: async ({ step, workDir }: any) => {
            if (step.id === "ask") {
              if (!asked) {
                asked = true;
                return {
                  outcome: "needs_decision" as const,
                  assistantText: "Need target price",
                  decision: { question: "请选择目标价格", askedAt: Date.now() },
                  usage,
                };
              }
              return { outcome: "done" as const, assistantText: `Price agreed.\n${"detail ".repeat(200)}`, usage };
            }
            const file = step.id === "A" ? "en.txt" : "cn.txt";
            writeFileSync(path.join(workDir, file), "USD 29\n");
            return { outcome: "done" as const, assistantText: `updated ${file}`, usage };
          },
          reviewStep: async (req: any) => {
            const prompt = buildBlindReviewGoal({ ...req, verifyRuns: req.step.verifyRuns });
            const has31InDecisions = Boolean(req.step.decisionHistory?.some((d: any) => d.answer.includes("USD 31")));
            const askUp = req.upstreamDeliverables?.find((u: any) => u.id === "ask");
            const has31InUpstream = Boolean(askUp?.decisionHistory?.some((d: any) => d.answer.includes("USD 31")));
            const hasReportInUpstream = Boolean(askUp?.reportPath);
            const has29InDiff = req.diffPatch.includes("USD 29");
            captured.push({ stepId: req.step.id, prompt, has31InDecisions, has31InUpstream, hasReportInUpstream, has29InDiff });
            const conflict = prompt.includes("USD 31") && prompt.includes("USD 29");
            return {
              result: conflict
                ? assembleBlindReviewVerdict({ verdict: "fail", summary: "Price mismatch: human chose USD 31 but files wrote USD 29" })!
                : assembleBlindReviewVerdict({ verdict: "pass", summary: "Looks ok" })!,
              usage,
            };
          },
        };
        const s = new DagScheduler();
        const steps = [
          { id: "ask", title: "Ask Price", goal: "Confirm target price", mode: "read" as const },
          ...(variant === "single"
            ? [{ id: "A", title: "Write EN", goal: "Write agreed price to en.txt", mode: "write" as const, dependsOn: ["ask"] }]
            : [
                { id: "A", title: "Write EN", goal: "Write agreed price to en.txt", mode: "write" as const, dependsOn: ["ask"] },
                { id: "B", title: "Write CN", goal: "Write agreed price to cn.txt", mode: "write" as const, dependsOn: ["ask"] },
              ]),
        ];
        s.startRun({ cwd: dir, goal: "Apply agreed price", steps, runtime });
        await s.waitForIdle();
        expect(s.getRun()!.status).toBe("waiting_decision");
        await s.answerDecision("ask", "USD 31", runtime);
        await s.waitForIdle();
        expect(s.getRun()!.status).toBe("failed");
        expect(captured.length).toBeGreaterThan(0);
        const last = captured.at(-1)!;
        expect(last.stepId).toBe(variant === "single" ? "A" : "_integrate");
        expect(last.prompt).toContain("USD 31");
        expect(last.prompt).toContain("USD 29");
        expect(last.has31InUpstream).toBe(true);
        expect(last.hasReportInUpstream).toBe(true);
        expect(last.has29InDiff).toBe(true);
        if (variant === "pair") expect(last.has31InDecisions).toBe(true);
        await s.discardRun();
      }
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(root, { recursive: true, force: true });
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  test("F8 (E08): successful integrated verify persists exit codes in active-run.json", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "rails-f8-e08-"));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), "rails-f8-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0.001 };
    try {
      const dir = path.join(root, "proj");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "left.txt"), "29\n");
      writeFileSync(path.join(dir, "right.txt"), "29\n");
      const s = new DagScheduler();
      s.startRun({
        cwd: dir,
        goal: "Update both quotes to 31",
        verify: ["cmp -s left.txt right.txt"],
        acceptance: ["Both files match"],
        steps: [
          { id: "left", title: "Left", goal: "Update left.txt", mode: "write" },
          { id: "right", title: "Right", goal: "Update right.txt", mode: "write" },
        ],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          executeTurn: async ({ step, workDir }) => {
            writeFileSync(path.join(workDir, `${step.id}.txt`), "31\n");
            return { outcome: "done", assistantText: `updated ${step.id}`, usage };
          },
          reviewStep: async () => ({ result: assembleBlindReviewVerdict({ verdict: "pass", summary: "All match." })!, usage }),
        },
      });
      await s.waitForIdle();
      expect(s.getRun()!.status).toBe("ready_to_apply");
      const disk = JSON.parse(readFileSync(runStateFilePath(dir), "utf8"));
      expect(Array.isArray(disk.integratedVerifyRuns)).toBe(true);
      expect(disk.integratedVerifyRuns.length).toBe(1);
      expect(disk.integratedVerifyRuns[0].command).toBe("cmp -s left.txt right.txt");
      expect(disk.integratedVerifyRuns[0].exitCode).toBe(0);
      await s.discardRun();

      // Failed integrated verify also persists non-zero exitCode:
      const badDir = path.join(root, "bad");
      mkdirSync(badDir, { recursive: true });
      writeFileSync(path.join(badDir, "left.txt"), "29\n");
      writeFileSync(path.join(badDir, "right.txt"), "29\n");
      const sBad = new DagScheduler();
      sBad.startRun({
        cwd: badDir,
        goal: "Mismatched quotes",
        verify: ["cmp -s left.txt right.txt"],
        steps: [
          { id: "left", title: "Left", goal: "Update left.txt", mode: "write" },
          { id: "right", title: "Right", goal: "Update right.txt", mode: "write" },
        ],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            writeFileSync(path.join(workDir, `${step.id}.txt`), step.id === "left" ? "31\n" : "37\n");
            return { outcome: "done", assistantText: `updated ${step.id}`, usage };
          },
        },
      });
      await sBad.waitForIdle();
      expect(sBad.getRun()!.status).toBe("failed");
      const badDisk = JSON.parse(readFileSync(runStateFilePath(badDir), "utf8"));
      expect(badDisk.integratedVerifyRuns?.[0]?.exitCode).not.toBe(0);
      await sBad.discardRun();
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(root, { recursive: true, force: true });
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  test("F9: status-ui notifies once per waiting question across step/run status flips and notifies again for a second question", () => {
    const notices: Array<{ msg: string; level: string }> = [];
    const makeUi = () => ({
      setStatus: () => undefined,
      notify: (msg: string, level: string) => notices.push({ msg, level }),
    });
    const ui = makeUi();
    const mkRun = (overrides: any): any => ({
      runId: "r-dedup", cwd: "/tmp/f9-dedup", goal: "g", isGitRepo: false, status: "running",
      steps: [
        { id: "ask", title: "Ask", goal: "Ask", mode: "read", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        { id: "sib", title: "Sib", goal: "Sib", mode: "read", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
      ],
      spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
      ...overrides,
    });

    // 1. Step flips to waiting_decision while sibling is STILL running -> NO mid-run nag notify:
    const q1StepOnly = mkRun({
      status: "running",
      steps: [
        { id: "ask", title: "Ask", goal: "Ask", mode: "read", dependsOn: [], join: "all", status: "waiting_decision", decision: { question: "Price?", askedAt: 1000 }, attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        { id: "sib", title: "Sib", goal: "Sib", mode: "read", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
      ],
    });
    syncHostStatusUi({ ui }, "rails", q1StepOnly, { liveTransition: true });
    expect(notices).toHaveLength(0);

    // 2. Sibling finishes and run settles to waiting_decision for the SAME question (askedAt: 1000) -> notifies ONCE:
    const q1RunFlipped = mkRun({
      status: "waiting_decision",
      steps: [
        q1StepOnly.steps[0],
        { ...q1StepOnly.steps[1], status: "passed" },
      ],
    });
    syncHostStatusUi({ ui }, "rails", q1RunFlipped, { liveTransition: true });
    expect(notices).toHaveLength(1);

    // 2b. Next turn before_agent_start passes a fresh ctx.ui wrapper while the SAME question is still waiting -> NO duplicate notify:
    syncHostStatusUi({ ui: makeUi(), cwd: "/tmp/f9-dedup" }, "rails", q1RunFlipped, { liveTransition: true });
    expect(notices).toHaveLength(1);

    // 2c. Answering clears waiting (transient running sync) -> a subsequent new question notifies again even on a fresh ctx.ui wrapper:
    syncHostStatusUi({ ui }, "rails", mkRun({ status: "running" }), { liveTransition: true });
    expect(notices).toHaveLength(1);

    // 3. A second question arrives (new askedAt: 2000) -> notifies again:
    const q2 = mkRun({
      status: "waiting_decision",
      steps: [
        { ...q1StepOnly.steps[0], decision: { question: "Currency?", askedAt: 2000 } },
        { ...q1StepOnly.steps[1], status: "passed" },
      ],
    });
    syncHostStatusUi({ ui: makeUi(), cwd: "/tmp/f9-dedup" }, "rails", q2, { liveTransition: true });
    expect(notices).toHaveLength(2);

    // 4. Ready candidate notifies once per candidateCommit, again on new commit:
    const settledSteps = [
      { ...q1StepOnly.steps[0], status: "paused", decision: undefined },
      { ...q1StepOnly.steps[1], status: "passed" },
    ];
    const r1 = mkRun({ status: "ready_to_apply", steps: settledSteps, candidateCommit: "c1" });
    syncHostStatusUi({ ui }, "rails", r1, { liveTransition: true });
    syncHostStatusUi({ ui }, "rails", { ...r1, steps: r1.steps.map((s: any) => ({ ...s, status: "passed" })) }, { liveTransition: true });
    expect(notices).toHaveLength(3);
    syncHostStatusUi({ ui }, "rails", { ...r1, candidateCommit: "c2" }, { liveTransition: true });
    expect(notices).toHaveLength(4);

    // 5. Auto-applied notice fires ONLY on liveTransition, NEVER on cold restart sync:
    const autoAppliedRun = mkRun({ status: "applied", autoApplied: true, appliedFiles: ["a.ts", "b.ts"], steps: settledSteps });
    syncHostStatusUi({ ui: makeUi(), cwd: "/tmp/f9-dedup" }, "rails", autoAppliedRun);
    expect(notices).toHaveLength(4);
    syncHostStatusUi({ ui: makeUi(), cwd: "/tmp/f9-dedup" }, "rails", autoAppliedRun, { liveTransition: true });
    expect(notices).toHaveLength(5);
    expect(notices[4]!.msg).toContain("后台任务已完成并写回 2 个文件");
    syncHostStatusUi({ ui: makeUi(), cwd: "/tmp/f9-dedup" }, "rails", autoAppliedRun, { liveTransition: true });
    expect(notices).toHaveLength(5);
  });

  test("F10: zero-change implement step claiming completion is caught under balanced, marked unverified under fast, while already-satisfied positive passes", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "rails-f10-noop-"));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), "rails-f10-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0.001 };
    const hasSales31 = (dir: string): boolean => existsSync(path.join(dir, "sales.csv")) && readFileSync(path.join(dir, "sales.csv"), "utf8").trim() === "31";
    try {
      // 1. Balanced rigor, missing sales.csv, worker lies "已写入 sales.csv" -> blind review catches missing file and fails:
      const missDir = path.join(root, "miss-balanced");
      mkdirSync(missDir, { recursive: true });
      let missReviews = 0;
      const sMiss = new DagScheduler();
      sMiss.startRun({
        cwd: missDir,
        goal: "新增 sales.csv 文件，内容为 31",
        steps: expandTemplateSteps({ template: "implement", rigor: "balanced", goal: "新增 sales.csv 文件，内容为 31" }),
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          executeTurn: async () => ({ outcome: "done", assistantText: "已写入 sales.csv。", usage }),
          reviewStep: async ({ workDir }) => {
            missReviews += 1;
            const ok = hasSales31(workDir);
            return { result: { passed: ok, verdict: ok ? "PASS" : "FAIL", issues: ok ? [] : ["sales.csv does not exist"] }, usage };
          },
        },
      });
      await sMiss.waitForIdle();
      expect(missReviews).toBeGreaterThan(0);
      expect(sMiss.getRun()!.status).toBe("failed");
      await sMiss.discardRun();

      // 2. Positive control: sales.csv already exists with 31 -> reviewer inspects sealed dir and PASSes cleanly:
      const okDir = path.join(root, "already-ok");
      mkdirSync(okDir, { recursive: true });
      writeFileSync(path.join(okDir, "sales.csv"), "31\n");
      let okReviews = 0;
      const sOk = new DagScheduler();
      sOk.startRun({
        cwd: okDir,
        goal: "确保 sales.csv 内容为 31",
        steps: expandTemplateSteps({ template: "implement", rigor: "balanced", goal: "确保 sales.csv 内容为 31" }),
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          executeTurn: async () => ({ outcome: "done", assistantText: "sales.csv 已存在且内容为 31，无需改动。", usage }),
          reviewStep: async ({ workDir }) => {
            okReviews += 1;
            const ok = hasSales31(workDir);
            return { result: { passed: ok, verdict: ok ? "PASS" : "FAIL", issues: ok ? [] : ["missing"] }, usage };
          },
        },
      });
      await sOk.waitForIdle();
      expect(okReviews).toBe(1);
      expect(sOk.getRun()!.status).toBe("completed");

      // 3. Fast rigor (no blind review), zero-change with no verify -> NOT silent success: surfaced in delivery gaps & delivery report without inventing a review:
      const fastDir = path.join(root, "miss-fast");
      mkdirSync(fastDir, { recursive: true });
      const sFast = new DagScheduler();
      sFast.startRun({
        cwd: fastDir,
        goal: "新增 sales.csv 文件，内容为 31",
        steps: expandTemplateSteps({ template: "implement", rigor: "fast", goal: "新增 sales.csv 文件，内容为 31" }),
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async () => ({ outcome: "done", assistantText: "已写入 sales.csv。", usage }),
        },
      });
      await sFast.waitForIdle();
      const fastRun = sFast.getRun()!;
      expect(fastRun.steps[0]!.reviewResult).toBeUndefined();
      expect(deliveryGaps(fastRun.steps[0]!).length).toBeGreaterThan(0);
      expect(formatDeliveryReport(fastRun)).toContain("独立复核：无复核记录");
      expect(collectRunUnverifiedNotes(fastRun).length).toBeGreaterThan(0);
      expect(formatDeliveryReport(fastRun)).toContain("待人工目检/未核验项");
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(root, { recursive: true, force: true });
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  test("F11: waiting_decision non-replay rules and truncated receipt log review prompt", () => {
    const block = buildPlaybookBlock("rails", null)!;
    expect(block).toContain("已生效成果 / 验证证据 / 默认假设与待目检项");
    const waitingBlock = buildPlaybookBlock("rails", {
      runId: "r-wait", cwd: "/tmp", goal: "g", isGitRepo: false, status: "waiting_decision",
      steps: [{
        id: "act", title: "Act", goal: "Act", mode: "action", dependsOn: [], join: "all",
        status: "waiting_decision", decision: { kind: "unconfirmed_action", question: "Verify?", askedAt: 1 },
        attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0,
      }],
      spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
    })!;
    expect(waitingBlock).toContain("一次性外部操作不自动重放");
    expect(waitingBlock).toContain("allowActionRetry=true");
    const reviewPrompt = buildBlindReviewGoal({
      step: { goal: "Check action", mode: "action", receiptPath: "/tmp/r.receipt.log", priorReceipt: "[bash] ok" },
      verifyRuns: [],
    });
    expect(reviewPrompt).toContain("Receipt log (JSONL): /tmp/r.receipt.log");
    expect(reviewPrompt).not.toContain("Full receipt log:");
  });

  test("Handoff envelope: verbatim userBrief (with long offload head+tail & extend append) + upstream receiptPath reach workers, blind review, integrated review & host detail", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "rails-handoff-env-"));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), "rails-handoff-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0.001 };
    try {
      // 1. Verbatim human brief survives paraphrased goal and flows into worker, downstream worker, single-step review, and integrated review alongside upstream receiptPath:
      const dir = path.join(root, "flow");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "quote_cn.txt"), "old\n");
      writeFileSync(path.join(dir, "quote_en.txt"), "old\n");

      const seenWorkerPrompts: Record<string, string> = {};
      let seenIntegratedReviewPrompt = "";
      let capturedProbeReceiptPath = "";
      const s = new DagScheduler();
      const rt = {
        isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const },
        executeTurn: async (inp: any) => {
          seenWorkerPrompts[inp.step.id] = buildStepUserPrompt(inp);
          if (inp.step.id === "probe") {
            inp.onExternalSideEffect?.({ toolName: "bash", callId: "p1", phase: "start" });
            inp.onExternalSideEffect?.({ toolName: "bash", callId: "p1", phase: "result", isError: false, receipt: "TAX_RATE=13% PORT=8443" });
            capturedProbeReceiptPath = inp.step.receiptPath ?? "";
            return { outcome: "done" as const, assistantText: "Checked server cleanly.", usage };
          }
          writeFileSync(path.join(inp.workDir, inp.step.id === "cn" ? "quote_cn.txt" : "quote_en.txt"), "USD 31 tax-included\n");
          return { outcome: "done" as const, assistantText: `Updated ${inp.step.id}`, usage };
        },
        reviewStep: async (req: any) => {
          const prompt = buildBlindReviewGoal({ ...req, verifyRuns: req.step.verifyRuns ?? [] });
          if (req.step.id === "_integrate") seenIntegratedReviewPrompt = prompt;
          return { result: assembleBlindReviewVerdict({ verdict: "pass", summary: "Matches verbatim brief and receipt." })!, usage };
        },
      };
      s.startRun({
        cwd: dir,
        goal: "修改报价单",
        humanPrompts: ["把中英文两份报价的含税单价改成 USD 31，先别对外发送"],
        steps: [
          { id: "probe", title: "Probe", goal: "Check tax rate", mode: "action", review: false },
          { id: "cn", title: "CN", goal: "Update quote_cn.txt", mode: "write", dependsOn: ["probe"] },
          { id: "en", title: "EN", goal: "Update quote_en.txt", mode: "write", dependsOn: ["probe"] },
        ],
        runtime: rt,
      });
      await s.waitForIdle();
      const run = s.getRun()!;
      expect(run.status).toBe("ready_to_apply");
      expect(run.userBrief).toBe("把中英文两份报价的含税单价改成 USD 31，先别对外发送");
      expect(run.userBriefPath).toBeUndefined();
      expect(capturedProbeReceiptPath).toBeTruthy();
      expect(existsSync(resolveLocalUriPath(run.localArtifactsDir, capturedProbeReceiptPath)!)).toBe(true);
      expect(seenWorkerPrompts.probe).toContain("Verbatim human user request");
      expect(seenWorkerPrompts.probe).toContain("含税单价改成 USD 31，先别对外发送");
      expect(seenWorkerPrompts.cn).toContain("含税单价改成 USD 31，先别对外发送");
      expect(seenWorkerPrompts.cn).toContain(`Raw tool receipts: ${capturedProbeReceiptPath}`);
      expect(seenIntegratedReviewPrompt).toContain("含税单价改成 USD 31，先别对外发送");
      expect(seenIntegratedReviewPrompt).toContain(`Raw tool receipts: ${capturedProbeReceiptPath}`);
      expect(formatDeliveryReport(run)).toContain(`回执日志：${capturedProbeReceiptPath}`);

      // 2. Multi-hop ancestor with receiptPath is NEVER pruned even across >4 plain intermediate steps:
      const deepRun: any = {
        ...run,
        steps: [
          { ...run.steps[0]!, id: "a0", title: "Root probe", dependsOn: [], receiptPath: capturedProbeReceiptPath, summary: "short" },
          { id: "p1", title: "P1", goal: "g", mode: "read", dependsOn: ["a0"], join: "all", status: "passed", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0, summary: "ok1" },
          { id: "p2", title: "P2", goal: "g", mode: "read", dependsOn: ["p1"], join: "all", status: "passed", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0, summary: "ok2" },
          { id: "p3", title: "P3", goal: "g", mode: "read", dependsOn: ["p2"], join: "all", status: "passed", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0, summary: "ok3" },
          { id: "p4", title: "P4", goal: "g", mode: "read", dependsOn: ["p3"], join: "all", status: "passed", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0, summary: "ok4" },
          { id: "p5", title: "P5", goal: "g", mode: "read", dependsOn: ["p4"], join: "all", status: "passed", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0, summary: "ok5" },
          { id: "leaf", title: "Leaf", goal: "g", mode: "read", dependsOn: ["p5"], join: "all", status: "pending", attempt: 0, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        ],
      };
      const deepUp = collectUpstreamDeliverables(deepRun, deepRun.steps[6]);
      expect(deepUp.some((u) => u.id === "a0" && u.receiptPath === capturedProbeReceiptPath)).toBe(true);

      // 3. Long (>1200 chars) userBrief offloads verbatim file & extendRun appends follow-up keeping BOTH head and tail visible inline:
      const longMiddle = `MID_MARKER_999 ${"详情背景 ".repeat(350)}`;
      const longPrompt = `HEAD_SPEC_001 请核对原始合同。\n${longMiddle}`;
      const longDir = path.join(root, "long");
      mkdirSync(longDir, { recursive: true });
      let seenExtendedPrompt = "";
      const sLong = new DagScheduler();
      const longRt = {
        isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async (inp: any) => {
          if (inp.step.id === "ext") seenExtendedPrompt = buildStepUserPrompt(inp);
          return { outcome: "done" as const, assistantText: "report ".repeat(200), usage };
        },
      };
      sLong.startRun({
        cwd: longDir,
        goal: "Review contract",
        humanPrompts: [longPrompt],
        steps: [{ id: "user-brief", title: "R1", goal: "Initial read", mode: "read", review: false }],
        runtime: longRt,
      });
      await sLong.waitForIdle();
      const afterInit = sLong.getRun()!;
      expect(afterInit.userBriefPath).toBeTruthy();
      expect(existsSync(resolveLocalUriPath(afterInit.localArtifactsDir, afterInit.userBriefPath!)!)).toBe(true);
      expect(afterInit.userBriefPath).not.toBe(afterInit.steps[0]!.reportPath);
      expect(readFileSync(resolveLocalUriPath(afterInit.localArtifactsDir, afterInit.steps[0]!.reportPath!)!, "utf8")).toContain("report report");
      expect(readFileSync(resolveLocalUriPath(afterInit.localArtifactsDir, afterInit.userBriefPath!)!, "utf8")).toBe(longPrompt.trim());

      sLong.extendRun(
        [{ id: "ext", title: "Ext", goal: "Apply follow-up", mode: "read", dependsOn: ["user-brief"], review: false }],
        longRt,
        undefined,
        ["TAIL_CORRECTION_USD32 改为含税 32 美元"],
      );
      await sLong.waitForIdle();
      const afterExt = sLong.getRun()!;
      expect(afterExt.userBrief).toContain("HEAD_SPEC_001");
      expect(afterExt.userBrief).toContain("TAIL_CORRECTION_USD32");
      expect(readFileSync(resolveLocalUriPath(afterExt.localArtifactsDir, afterExt.userBriefPath!)!, "utf8")).toContain("MID_MARKER_999");
      expect(readFileSync(resolveLocalUriPath(afterExt.localArtifactsDir, afterExt.userBriefPath!)!, "utf8")).toContain("TAIL_CORRECTION_USD32");
      expect(seenExtendedPrompt).toContain("HEAD_SPEC_001");
      expect(seenExtendedPrompt).toContain("TAIL_CORRECTION_USD32");
      expect(seenExtendedPrompt).toContain(afterExt.userBriefPath!);

      // 4. Host entry wires human input -> dag_run userBrief & dag_control(extend) follow-up & step detail receiptPath without cross-task leak:
      const hDir = path.join(root, "entry");
      mkdirSync(hDir, { recursive: true });
      const tools = new Map<string, any>();
      const handlers = new Map<string, (...args: any[]) => any>();
      railsExtension({
        registerTool: (t: any) => tools.set(t.name, t),
        registerCommand: () => undefined,
        on: (ev: string, fn: any) => handlers.set(ev, fn),
      });
      const inputHook = handlers.get("input")!;
      const uiCtx = { cwd: hDir, isProjectTrusted: true, hasUI: true, startAgent: () => ({ id: "bg", done: new Promise(() => undefined), cancel: () => undefined }) };

      inputHook({ source: "rpc", text: "第一轮需求：含税 USD 31，禁止发送" }, uiCtx);
      await tools.get("dag_run")!.execute("d1", { goal: "Update quote", steps: [{ id: "s1", title: "S1", goal: "Read", mode: "read" }] }, undefined, undefined, uiCtx);
      expect(JSON.parse(readFileSync(runStateFilePath(hDir), "utf8")).userBrief).toBe("第一轮需求：含税 USD 31，禁止发送");

      inputHook({ source: "rpc", text: "补充要求：追加检查并改成 USD 32" }, uiCtx);
      await tools.get("dag_control")!.execute("e1", { action: "extend", steps: [{ id: "s2", title: "S2", goal: "Check", mode: "read", dependsOn: ["s1"] }] }, undefined, undefined, uiCtx);
      const extDisk = JSON.parse(readFileSync(runStateFilePath(hDir), "utf8"));
      expect(extDisk.userBrief).toContain("第一轮需求：含税 USD 31，禁止发送");
      expect(extDisk.userBrief).toContain("补充要求：追加检查并改成 USD 32");
      await tools.get("dag_control")!.execute("c1", { action: "cancel" }, undefined, undefined, uiCtx);

      // Verify real probe step detail from the completed flow exposes receiptPath via dag_control(status, stepId):
      const detailRes = await tools.get("dag_control")!.execute("st1", { action: "status", stepId: "probe" }, undefined, undefined, { ...uiCtx, cwd: dir });
      expect(detailRes.content[0].text).toContain(`receiptPath: ${capturedProbeReceiptPath}`);

      // Next task starts cleanly without leaking Task 1 userBrief:
      inputHook({ source: "rpc", text: "全新任务：整理 README" }, uiCtx);
      await tools.get("dag_run")!.execute("d2", { goal: "Tidy README", steps: [{ id: "s1", title: "S1", goal: "Read", mode: "read" }] }, undefined, undefined, uiCtx);
      const t2Disk = JSON.parse(readFileSync(runStateFilePath(hDir), "utf8"));
      expect(t2Disk.userBrief).toBe("全新任务：整理 README");
      expect(t2Disk.userBrief).not.toContain("USD 31");
      await tools.get("dag_control")!.execute("c2", { action: "cancel" }, undefined, undefined, uiCtx);
      await s.discardRun();
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(root, { recursive: true, force: true });
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });
});

test("review protocol accepts structured pass/revise/fail verdicts and rejects malformed payloads", () => {
  const result = assembleBlindReviewVerdict({ verdict: "pass", summary: "测试与材料一致", unverified: ["视觉细节"] });
  expect(result).toEqual({ passed: true, verdict: "测试与材料一致", issues: [], unverified: ["视觉细节"] });
  expect(assembleBlindReviewVerdict({ verdict: "pass", summary: "已核对两章" })!.passed).toBeTrue();
  for (const bad of [{ verdict: "pass_with_errors", summary: "x" }, { verdict: "unknown", summary: "x" }, "通过", { verdict: "fail", summary: "未通过" }]) {
    const res = assembleBlindReviewVerdict(bad);
    expect(res === null || res.passed === false).toBeTrue();
  }
});
