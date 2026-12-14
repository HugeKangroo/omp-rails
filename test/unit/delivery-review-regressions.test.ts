import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { expandTemplateSteps } from "../../src/core/templates.ts";
import { buildPlaybookBlock } from "../../src/host/playbook.ts";
import { syncHostStatusUi } from "../../src/host/status-ui.ts";
import { buildBlindReviewGoal, parseBlindReviewVerdict } from "../../src/runner/blind-review.ts";
import { DagScheduler, runStateFilePath } from "../../src/runner/dag-scheduler.ts";
import { collectRunUnverifiedNotes, formatDeliveryReport } from "../../src/runner/run-store.ts";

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
  test("F6 (E06): downstream read step reads sealed snapshot (missing gitignored sales.csv), discloses new gitignored files, and clean .gitignore delivers both", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "rails-f6-e06-"));
    const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0.001 };
    const hasSales31 = (dir: string): boolean => existsSync(path.join(dir, "sales.csv")) && readFileSync(path.join(dir, "sales.csv"), "utf8") === "31";
    try {
      // Negative: sales.csv is gitignored -> write produces sales.csv + index.txt, downstream read check must see sealed snapshot (sales.csv missing):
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
      expect(workerSawSales).toContainEqual(["r", false]);
      expect(reviewSawSales.length).toBeGreaterThan(0);
      expect(reviewSawSales.every(([, ok]) => ok === false)).toBe(true);
      expect(ignoredRun.status).toBe("failed");
      const writeStep = ignoredRun.steps.find((s) => s.id === "w")!;
      expect(writeStep.reviewResult?.unverified?.some((u) => u.includes("sales.csv"))).toBe(true);
      expect(formatDeliveryReport(ignoredRun)).toContain("sales.csv");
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
      expect(cleanReviewSaw).toEqual([["r", true]]);
      expect(sClean.getRun()!.status).toBe("ready_to_apply");
      const applied = sClean.applyChanges(true, approveCurrent(sClean));
      expect(applied.ok).toBe(true);
      expect(hasSales31(cleanRepo)).toBe(true);
      expect(existsSync(path.join(cleanRepo, "index.txt"))).toBe(true);
    } finally {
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
              return { outcome: "done" as const, assistantText: `Price agreed.\n${"detail ".repeat(110)}`, usage };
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
                ? parseBlindReviewVerdict("VERDICT: FAIL\n- Price mismatch: human chose USD 31 but files wrote USD 29")
                : parseBlindReviewVerdict("VERDICT: PASS\nLooks ok"),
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
          reviewStep: async () => ({ result: parseBlindReviewVerdict("VERDICT: PASS\nAll match."), usage }),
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
      spentUsd: 0, maxCostUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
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
    syncHostStatusUi({ ui }, "assist", q1StepOnly);
    expect(notices).toHaveLength(0);

    // 2. Sibling finishes and run settles to waiting_decision for the SAME question (askedAt: 1000) -> notifies ONCE:
    const q1RunFlipped = mkRun({
      status: "waiting_decision",
      steps: [
        q1StepOnly.steps[0],
        { ...q1StepOnly.steps[1], status: "passed" },
      ],
    });
    syncHostStatusUi({ ui }, "assist", q1RunFlipped);
    expect(notices).toHaveLength(1);

    // 2b. Next turn before_agent_start passes a fresh ctx.ui wrapper while the SAME question is still waiting -> NO duplicate notify:
    syncHostStatusUi({ ui: makeUi(), cwd: "/tmp/f9-dedup" }, "assist", q1RunFlipped);
    expect(notices).toHaveLength(1);

    // 2c. Answering clears waiting (transient running sync) -> a subsequent new question notifies again even on a fresh ctx.ui wrapper:
    syncHostStatusUi({ ui }, "assist", mkRun({ status: "running" }));
    expect(notices).toHaveLength(1);

    // 3. A second question arrives (new askedAt: 2000) -> notifies again:
    const q2 = mkRun({
      status: "waiting_decision",
      steps: [
        { ...q1StepOnly.steps[0], decision: { question: "Currency?", askedAt: 2000 } },
        { ...q1StepOnly.steps[1], status: "passed" },
      ],
    });
    syncHostStatusUi({ ui: makeUi(), cwd: "/tmp/f9-dedup" }, "assist", q2);
    expect(notices).toHaveLength(2);

    // 4. Budget pause with no running steps notifies once across status syncs; higher cap hit again notifies again:
    const settledSteps = [
      { ...q1StepOnly.steps[0], status: "paused", decision: undefined },
      { ...q1StepOnly.steps[1], status: "passed" },
    ];
    const b1 = mkRun({ status: "running", steps: settledSteps, budgetPaused: true, spentUsd: 0.06, maxCostUsd: 0.05 });
    syncHostStatusUi({ ui }, "assist", b1);
    syncHostStatusUi({ ui }, "assist", { ...b1, status: "waiting_decision" });
    expect(notices).toHaveLength(3);
    syncHostStatusUi({ ui }, "assist", { ...b1, status: "waiting_decision", spentUsd: 0.12, maxCostUsd: 0.10 });
    expect(notices).toHaveLength(4);

    // 5. Ready candidate notifies once per candidateCommit, again on new commit:
    const r1 = mkRun({ status: "ready_to_apply", steps: settledSteps, candidateCommit: "c1" });
    syncHostStatusUi({ ui }, "assist", r1);
    syncHostStatusUi({ ui }, "assist", { ...r1, steps: r1.steps.map((s: any) => ({ ...s, status: "passed" })) });
    expect(notices).toHaveLength(5);
    syncHostStatusUi({ ui }, "assist", { ...r1, candidateCommit: "c2" });
    expect(notices).toHaveLength(6);

    // 6. Auto-applied notice fires ONLY on liveTransition, NEVER on cold restart sync:
    const autoAppliedRun = mkRun({ status: "applied", autoApplied: true, appliedFiles: ["a.ts", "b.ts"], steps: settledSteps });
    syncHostStatusUi({ ui: makeUi(), cwd: "/tmp/f9-dedup" }, "assist", autoAppliedRun);
    expect(notices).toHaveLength(6);
    syncHostStatusUi({ ui: makeUi(), cwd: "/tmp/f9-dedup" }, "assist", autoAppliedRun, { liveTransition: true });
    expect(notices).toHaveLength(7);
    expect(notices[6]!.msg).toContain("安全写回");
    syncHostStatusUi({ ui: makeUi(), cwd: "/tmp/f9-dedup" }, "assist", autoAppliedRun, { liveTransition: true });
    expect(notices).toHaveLength(7);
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

      // 3. Fast rigor (no blind review), zero-change with no verify -> NOT silent success: surfaced in reviewResult.unverified & delivery report:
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
      expect(fastRun.steps[0]!.reviewResult?.unverified?.length).toBeGreaterThan(0);
      expect(collectRunUnverifiedNotes(fastRun).length).toBeGreaterThan(0);
      expect(formatDeliveryReport(fastRun)).toContain("待人工目检/未核验项");
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(root, { recursive: true, force: true });
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  test("F11: playbook guides independent read-only self-check (review:false, 已证实/不符/未核实) and retryable/one-time action split", () => {
    const block = buildPlaybookBlock("assist", null)!;
    expect(block).toContain("review:false");
    expect(block).toContain("已证实/不符/未核实");
    expect(block).toContain("默认可重试");
    expect(block).toContain("retryable=false");
    expect(block).toContain("一次性不可逆提交");
    const reviewPrompt = buildBlindReviewGoal({
      step: { goal: "Check action", mode: "action", receiptPath: "/tmp/r.receipt.log", priorReceipt: "[bash] ok" },
      verifyRuns: [],
    });
    expect(reviewPrompt).toContain("Receipt log (may be truncated): /tmp/r.receipt.log");
    expect(reviewPrompt).not.toContain("Full receipt log:");
  });
});
