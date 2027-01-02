import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveLocalUriPath } from "../../src/core/paths.ts";
import {
  extractSemanticSummarySection,
  resolveInlineCharBudget,
  resolveModelContextWindow,
} from "../../src/core/context-economy.ts";
import {
  evaluateRepairProgress,
  extractFeedbackIssues,
  formatNegativeKnowledgeHistory,
  recordRepairRound,
} from "../../src/core/repair-policy.ts";
import { DEFAULT_SETTINGS, getRigorPolicy } from "../../src/core/settings.ts";
import { buildPlaybookBlock } from "../../src/host/playbook.ts";
import { bindInterruptedRetryKey, formatCompactStatus, formatStatusLine, isHostRetryKeySequence } from "../../src/host/status-ui.ts";
import { buildDagApplyTool } from "../../src/host/tool-apply.ts";
import { buildBlindReviewGoal } from "../../src/runner/blind-review.ts";
import { DagScheduler, loadActiveRun, type SchedulerRuntime } from "../../src/runner/dag-scheduler.ts";
import { formatDeliveryOutcome, formatDeliveryReport } from "../../src/runner/run-store.ts";
import { buildIsolatedChildSettings, classifyTurnOutcome } from "../../src/runner/step-executor.ts";
import { buildStepUserPrompt } from "../../src/runner/step-prompt.ts";

const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
const usage = { inputTokens: 10, outputTokens: 10, costUsd: 0.01 };
let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "rails-zero-trunc-"));
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = path.join(root, "cache");
});

afterEach(() => {
  if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
  rmSync(root, { recursive: true, force: true });
});

function makeGitProject(name: string): string {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "test"], { cwd: dir });
  writeFileSync(path.join(dir, "00_ordinary.txt"), "base\n");
  writeFileSync(path.join(dir, "AGENTS.md"), "# Rules\nbase\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

test("dynamic model context window budget delivers lossless inline content or pure file pointers with zero truncated fragments", () => {
  expect(resolveModelContextWindow({ contextWindow: 200_000 })).toBe(200_000);
  expect(resolveModelContextWindow(undefined, { model: { contextWindow: 1_000_000 } })).toBe(1_000_000);
  expect(resolveModelContextWindow(undefined, { getContextUsage: () => ({ tokens: 1000, contextWindow: 64_000, percent: 1.5 }) })).toBe(64_000);
  expect(resolveModelContextWindow(undefined, undefined)).toBe(128_000);

  expect(resolveInlineCharBudget({ contextWindow: 32_000 })).toBe(20_000);
  expect(resolveInlineCharBudget({ contextWindow: 128_000 })).toBe(80_000);
  expect(resolveInlineCharBudget({ contextWindow: 200_000 })).toBe(125_000);
  expect(resolveInlineCharBudget({ contextWindow: 1_000_000 })).toBe(300_000);

  const briefPath = path.join(root, "brief.md");
  const reportPath = path.join(root, "report.md");
  const diffPath = path.join(root, "step.diff");
  const receiptPath = path.join(root, "step.receipt.log");

  const brief = `BRIEF_HEAD\n${"aligned decision ".repeat(300)}\nBRIEF_MID\n${"constraints ".repeat(300)}\nBRIEF_TAIL`;
  const report = `# Title\nREPORT_HEAD\n${"verified finding ".repeat(900)}\n## Details\nREPORT_TAIL`;
  const diff = `diff --git a/a.ts b/a.ts\n+DIFF_HEAD\n${"+const line = 1;\n".repeat(900)}+DIFF_TAIL`;
  const receipt = `RECEIPT_HEAD\n${"row=ok\n".repeat(1200)}RECEIPT_TAIL`;

  writeFileSync(briefPath, brief);
  writeFileSync(reportPath, report);
  writeFileSync(diffPath, diff);
  writeFileSync(receiptPath, receipt);

  const fullPrompt = buildBlindReviewGoal({
    step: { goal: "Audit delivery", mode: "write", receiptPath, actionLedger: { inFlight: [], failedCalls: [], succeededCalls: 1, seq: 1 } },
    userBriefPath: briefPath,
    workerOutput: report,
    reportPath,
    diffStat: " a.ts | 902 +++",
    diffPatch: diff,
    diffPath,
    verifyRuns: [],
    inlineBudget: 125_000,
  });
  expect(fullPrompt).toContain("BRIEF_MID");
  expect(fullPrompt).toContain("REPORT_TAIL");
  expect(fullPrompt).toContain("DIFF_TAIL");
  expect(fullPrompt).toContain("RECEIPT_TAIL");
  expect(fullPrompt).not.toContain("…(truncated)");

  const tightPrompt = buildBlindReviewGoal({
    step: { goal: "Audit delivery", mode: "write", receiptPath, actionLedger: { inFlight: [], failedCalls: [], succeededCalls: 1, seq: 1 } },
    userBriefPath: briefPath,
    workerOutput: report,
    reportPath,
    diffStat: " a.ts | 902 +++",
    diffPatch: diff,
    diffPath,
    verifyRuns: [],
    inlineBudget: 12_000,
  });
  expect(tightPrompt).toContain("BRIEF_MID");
  expect(tightPrompt).not.toContain("REPORT_HEAD");
  expect(tightPrompt).not.toContain("REPORT_TAIL");
  expect(tightPrompt).toContain(reportPath);
  expect(tightPrompt).toContain(":start-end");
  expect(tightPrompt).not.toContain("DIFF_HEAD");
  expect(tightPrompt).toContain(diffPath);
  expect(tightPrompt).not.toContain("RECEIPT_HEAD");
  expect(tightPrompt).toContain(receiptPath);
  expect(tightPrompt).not.toContain("…(truncated)");
});

test("read repair passes the 100% lossless full previous draft, survives cold pause/resume, and cleans up .draft.md on settlement", async () => {
  const dir = path.join(root, "read-repair");
  mkdirSync(dir, { recursive: true });
  const longDraft = [
    "## Summary",
    "Initial audit summary.",
    "## Section 1",
    `DRAFT_HEAD ${"evidence line ".repeat(600)}`,
    "## Section 2",
    `DRAFT_MID_SENTINEL ${"analysis detail ".repeat(600)}`,
    "## Section 3",
    "DRAFT_TAIL_SENTINEL line 42 needs fix",
  ].join("\n");
  expect(longDraft.length).toBeGreaterThan(15_000);

  const corrected = longDraft.replace("line 42 needs fix", "line 43 verified");
  const seenPrompts: string[] = [];
  let draftPathDuringRepair = "";
  let reviewCalls = 0;
  let pausedOnce = false;

  const runtime: SchedulerRuntime = {
    isProjectTrusted: true,
    settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
    executeTurn: async (req) => {
      if (req.repairFeedback && !pausedOnce) {
        pausedOnce = true;
        return { outcome: "error", assistantText: "", error: "HTTP 503 service unavailable", usage };
      }
      if (req.step.repair?.draftPath) draftPathDuringRepair = req.step.repair.draftPath;
      seenPrompts.push(buildStepUserPrompt(req));
      return { outcome: "done", assistantText: req.repairFeedback ? corrected : longDraft, usage };
    },
    reviewStep: async ({ step, workerOutput }) => {
      reviewCalls += 1;
      const passed = step.id !== "audit" || workerOutput!.includes("line 43 verified");
      return { result: { passed, verdict: passed ? "PASS" : "FAIL", issues: passed ? [] : ["Section 3 cites line 42 instead of line 43"] }, usage };
    },
  };

  const s1 = new DagScheduler();
  s1.startRun({
    cwd: dir,
    goal: "Audit architecture",
    steps: [
      { id: "audit", title: "Audit", goal: "Audit architecture", mode: "read", review: true },
      { id: "follow", title: "Follow", goal: "Summarize", mode: "read", dependsOn: ["audit"], review: false },
    ],
    runtime,
  });
  await s1.waitForIdle();
  const paused = loadActiveRun(dir)!;
  expect(paused.status).toBe("paused");
  expect(paused.steps[0]!.repair?.draftPath).toBeTruthy();
  expect(existsSync(resolveLocalUriPath(paused.localArtifactsDir, paused.steps[0]!.repair!.draftPath!)!)).toBe(true);

  const s2 = new DagScheduler();
  s2.hydrate(dir);
  await s2.resumeRun(runtime, true);
  await s2.waitForIdle();

  const finalRun = loadActiveRun(dir)!;
  expect(finalRun.status).toBe("completed");
  expect(reviewCalls).toBe(2);
  expect(seenPrompts[1]).toContain("DRAFT_HEAD");
  expect(seenPrompts[1]).toContain("DRAFT_MID_SENTINEL");
  expect(seenPrompts[1]).toContain("DRAFT_TAIL_SENTINEL");
  expect(seenPrompts[1]).toContain("do NOT rewrite unrelated verified sections from scratch");
  expect(draftPathDuringRepair).toBeTruthy();
  expect(existsSync(resolveLocalUriPath(finalRun.localArtifactsDir, draftPathDuringRepair)!)).toBe(false);
  expect(seenPrompts[2]).not.toContain("line 42 needs fix");
});

for (const driver of ["git", "cow"] as const) {
  test(`${driver} preview and blind review preserve full lossless diffs past 12KB so later protected files are never dropped`, async () => {
    const dir = driver === "git" ? makeGitProject("full-diff-git") : path.join(root, "full-diff-cow");
    if (driver === "cow") {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "00_ordinary.txt"), "base\n");
      writeFileSync(path.join(dir, "AGENTS.md"), "# Rules\nbase\n");
    }
    const largeOrdinary = Array.from({ length: 520 }, (_, i) => `ORDINARY_ROW_${String(i).padStart(4, "0")}_PAYLOAD_CONTENT`).join("\n") + "\n";
    let reviewedDiffPatch = "";
    let reviewedDiffPath = "";

    const scheduler = new DagScheduler();
    const runtime: SchedulerRuntime = {
      isProjectTrusted: true,
      settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
      executeTurn: async ({ workDir }) => {
        writeFileSync(path.join(workDir, "00_ordinary.txt"), largeOrdinary);
        writeFileSync(path.join(workDir, "AGENTS.md"), "# Rules\nPROTECTED_AFTER_12KB_SENTINEL\n");
        return { outcome: "done", assistantText: "## Summary\nUpdated ordinary and AGENTS.md.", usage };
      },
      reviewStep: async (req) => {
        reviewedDiffPatch = req.diffPatch;
        reviewedDiffPath = req.diffPath ?? "";
        return { result: { passed: true, verdict: "VERDICT: PASS", issues: [] }, usage };
      },
    };
    scheduler.startRun({
      cwd: dir,
      goal: "Update ordinary and AGENTS",
      applyMode: "confirm",
      steps: [{ id: "edit", title: "Edit", goal: "Edit both files", mode: "write", review: true }],
      runtime,
    });
    await scheduler.waitForIdle();

    expect(reviewedDiffPatch.length).toBeGreaterThan(16_000);
    expect(reviewedDiffPatch).toContain("PROTECTED_AFTER_12KB_SENTINEL");
    expect(reviewedDiffPath).toBeTruthy();
    expect(existsSync(resolveLocalUriPath(scheduler.getRun()!.localArtifactsDir, reviewedDiffPath)!)).toBe(true);

    const applyTool = buildDagApplyTool({
      getScheduler: () => scheduler,
      resolveRepoRoot: () => dir,
      resolveTrust: () => true,
      loadSettings: () => DEFAULT_SETTINGS,
      formatCompactStatus,
    }, { en: (vals) => ({ type: "string", enum: [...vals] }), obj: (properties, required) => ({ type: "object", properties, required }) });
    const previewRes = await applyTool.execute("p1", { action: "preview" }, undefined, undefined, { cwd: dir, hasUI: true });
    const previewText = previewRes.content[0]!.text;
    expect(previewText).toContain("PROTECTED_AFTER_12KB_SENTINEL");
    expect(previewText).not.toContain("ORDINARY_ROW_0001");
    const run = scheduler.getRun()!;
    const patchPath = resolveLocalUriPath(run.localArtifactsDir, `local://rails/${run.runId}/_preview.diff`)!;
    const fullDiskPatch = readFileSync(patchPath, "utf8");
    expect(fullDiskPatch).toContain("ORDINARY_ROW_0419");
    expect(fullDiskPatch).toContain("PROTECTED_AFTER_12KB_SENTINEL");
  });
}

test("semantic control-plane summaries preserve full Summary sections intact and use lossless file pointers for unheaded long reports", () => {
  const richSummary = Array.from({ length: 12 }, (_, i) => `- Finding ${i + 1}: verified contract invariant #${i + 1} across modules.`).join("\n");
  expect(richSummary.length).toBeGreaterThan(700);
  const headedReport = `## Summary\n${richSummary}\n\n## Details\n${"detail ".repeat(400)}`;
  const extracted = extractSemanticSummarySection(headedReport);
  expect(extracted.fromHeading).toBe(true);
  expect(extracted.complete).toBe(true);
  expect(extracted.text).toContain("Finding 12: verified contract invariant #12");

  const unheadedLong = `# Audit\n${"body paragraph ".repeat(200)}\n## Appendix\nTAIL_ONLY`;
  const unheaded = extractSemanticSummarySection(unheadedLong);
  expect(unheaded.fromHeading).toBe(false);
  expect(unheaded.text).toBe("");
});

test("convergence-aware retry grants grace rounds when converging, stops early on post-escalation stagnation/oscillation, and caps at hard limit", async () => {
  const balanced = getRigorPolicy("balanced");
  const strict = getRigorPolicy("strict");

  const convHist = recordRepairRound(
    recordRepairRound(
      recordRepairRound(undefined, ["err a", "err b", "err c", "err d"]),
      ["err c", "err d"],
    ),
    ["err d"],
  );
  const grace = evaluateRepairProgress({ attempt: 3, policy: balanced, history: convHist });
  expect(grace.shouldContinue).toBe(true);
  expect(grace.converging).toBe(true);
  expect(grace.maxAttempts).toBe(5);

  const hardStop = evaluateRepairProgress({ attempt: 5, policy: balanced, history: recordRepairRound(convHist, ["err e"]) });
  expect(hardStop.shouldContinue).toBe(false);
  expect(hardStop.reason).toBe("hard_cap");

  const stagBeforeEsc = evaluateRepairProgress({
    attempt: 2,
    policy: balanced,
    history: recordRepairRound(recordRepairRound(undefined, ["same bug"]), ["same bug"]),
  });
  expect(stagBeforeEsc.shouldContinue).toBe(true);

  const stagAttempt2Strict = evaluateRepairProgress({
    attempt: 2,
    policy: strict,
    history: recordRepairRound(recordRepairRound(undefined, ["same bug"]), ["same bug"]),
  });
  expect(stagAttempt2Strict.shouldContinue).toBe(true);

  const stagAfterEsc = evaluateRepairProgress({
    attempt: 3,
    policy: strict,
    history: recordRepairRound(recordRepairRound(recordRepairRound(undefined, ["same bug"]), ["same bug"]), ["same bug"]),
  });
  expect(stagAfterEsc.shouldContinue).toBe(false);
  expect(stagAfterEsc.reason).toBe("stagnated");

  const oscAfterEsc = evaluateRepairProgress({
    attempt: 3,
    policy: strict,
    history: recordRepairRound(
      recordRepairRound(recordRepairRound(undefined, ["issue A"]), ["issue B"]),
      ["issue A"],
    ),
  });
  expect(oscAfterEsc.shouldContinue).toBe(false);
  expect(oscAfterEsc.reason).toBe("oscillating");

  const exploding = evaluateRepairProgress({
    attempt: 3,
    policy: balanced,
    history: recordRepairRound(
      recordRepairRound(recordRepairRound(undefined, ["a"]), ["b", "c"]),
      ["d", "e", "f", "g"],
    ),
  });
  expect(exploding.shouldContinue).toBe(false);
  expect(exploding.reason).toBe("not_converging");

  expect(extractFeedbackIssues("独立盲审发现问题：\n- item 1\n- item 2")).toEqual(["- item 1", "- item 2"]);

  const dir = path.join(root, "conv-e2e");
  mkdirSync(dir, { recursive: true });
  let attempts = 0;
  let attempt3Prompt = "";
  const scheduler = new DagScheduler();
  scheduler.startRun({
    cwd: dir,
    goal: "Converge cleanly",
    steps: [{ id: "audit", title: "Audit", goal: "Check numbers", mode: "read", review: true }],
    runtime: {
      isProjectTrusted: true,
      settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
      executeTurn: async (req) => {
        attempts += 1;
        if (attempts === 3) attempt3Prompt = buildStepUserPrompt(req);
        return { outcome: "done", assistantText: `## Summary\nAttempt ${attempts} deliverable.`, usage };
      },
      reviewStep: async () => {
        if (attempts === 1) return { result: { passed: false, verdict: "FAIL", issues: ["bug 1", "bug 2", "bug 3"] }, usage };
        if (attempts === 2) return { result: { passed: false, verdict: "FAIL", issues: ["bug 4", "bug 5"] }, usage };
        if (attempts === 3) return { result: { passed: false, verdict: "FAIL", issues: ["bug 6"] }, usage };
        return { result: { passed: true, verdict: "PASS", issues: [] }, usage };
      },
    },
  });
  await scheduler.waitForIdle();
  expect(scheduler.getRun()!.status).toBe("completed");
  expect(attempts).toBe(4);
  expect(attempt3Prompt).toContain("Prior issues were resolved");
  expect(attempt3Prompt).not.toContain("stop patching on the same assumption");

  const stagDir = path.join(root, "stag-e2e");
  mkdirSync(stagDir, { recursive: true });
  let stagAttempts = 0;
  const sStag = new DagScheduler();
  sStag.startRun({
    cwd: stagDir,
    goal: "Stop stagnating strict step early",
    steps: [{ id: "audit", title: "Audit", goal: "Check numbers", mode: "read", review: true }],
    runtime: {
      isProjectTrusted: true,
      settings: { ...DEFAULT_SETTINGS, rigor: "strict" },
      executeTurn: async () => {
        stagAttempts += 1;
        return { outcome: "done", assistantText: "unchanged", usage };
      },
      reviewStep: async () => ({ result: { passed: false, verdict: "FAIL", issues: ["same unresolved defect"] }, usage }),
    },
  });
  await sStag.waitForIdle();
  expect(sStag.getRun()!.status).toBe("failed");
  expect(stagAttempts).toBe(3);
  expect(sStag.getRun()!.steps[0]!.error).toContain("提前停下避免空转");
});

test("failed-run wakeup requires first-paragraph disclosure and native ask options without bloating idle playbook", () => {
  const idle = buildPlaybookBlock("rails", null)!;
  expect(idle.length).toBeLessThan(950);

  const failedRun: any = {
    runId: "r-fail",
    cwd: root,
    goal: "Audit two modules",
    isGitRepo: false,
    status: "failed",
    error: "步骤 2 独立盲审未通过",
    steps: [
      { id: "s1", title: "Step 1", goal: "G1", mode: "read", dependsOn: [], join: "all", status: "passed", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0, summary: "## Summary\nStep 1 complete." },
      { id: "s2", title: "Step 2", goal: "G2", mode: "read", dependsOn: [], join: "all", status: "failed", attempt: 3, changedFiles: [], verifyRuns: [], spentUsd: 0, error: "盲审未通过" },
    ],
    spentUsd: 0,
    rigor: "balanced",
    createdAt: 1,
    updatedAt: 1,
  };

  const failedPlaybook = buildPlaybookBlock("rails", failedRun)!;
  expect(failedPlaybook).toContain("首段先用人话交付核心结论");
  expect(failedPlaybook).toContain("勿藏在底部注释");
  expect(failedPlaybook).toContain("原生 ask");
  expect(failedPlaybook).toContain("绝不硬凑“原样重跑”凑数项");
  expect(failedPlaybook).toContain("推荐理由");

  const outcome = formatDeliveryOutcome(failedRun);
  expect(outcome).toContain("首段先用人话交付核心结论");
  expect(outcome).toContain("原生 ask");
  expect(outcome).toContain("自明选项");

  const report = formatDeliveryReport(failedRun);
  expect(report).toContain("Step 1 complete.");
  expect(report).toContain("原生 ask");
});

test("child sessions disable todo reminders, classifyTurnOutcome preserves completed reports across todo housekeeping, and interrupted status avoids F5 or /dag commands", () => {
  let overrides: Record<string, unknown> | undefined;
  buildIsolatedChildSettings({
    pi: {
      settings: {},
      createSubagentSettings: (_b: unknown, ov: Record<string, unknown>) => { overrides = ov; return ov; },
    },
  });
  expect(overrides?.["todo.reminders"]).toBe(false);

  const fullReport = `## Summary\n${"Detailed verified evidence line.\n".repeat(120)}`;
  const shortTodoAck = "已完成全部 5 项核查任务并同步更新清单状态（5/5）。";
  const recoveredPureTodo = classifyTurnOutcome([
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: fullReport }] },
    { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "todo" }] },
    { role: "toolResult", toolName: "todo", content: "5/5 done" },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: shortTodoAck }] },
  ], { externalAborted: false });
  expect(recoveredPureTodo.assistantText).toBe(fullReport.trim());

  const recoveredTodoAndCleanup = classifyTurnOutcome([
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: fullReport }] },
    { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "todo" }, { type: "toolCall", name: "bash" }] },
    { role: "toolResult", toolName: "todo", content: "5/5 done" },
    { role: "toolResult", toolName: "bash", content: "cleaned" },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: shortTodoAck }] },
  ], { externalAborted: false });
  expect(recoveredTodoAndCleanup.assistantText).toBe(fullReport.trim());

  const longerReplacement = `${fullReport}\n## Extra Verified Section\n${"More details.\n".repeat(40)}`;
  const keptNewerFull = classifyTurnOutcome([
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: fullReport }] },
    { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "todo" }] },
    { role: "toolResult", toolName: "todo", content: "5/5 done" },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: longerReplacement }] },
  ], { externalAborted: false });
  expect(keptNewerFull.assistantText).toBe(longerReplacement.trim());

  const interruptedLine = formatStatusLine("rails", {
    runId: "r-int",
    cwd: root,
    goal: "Check status",
    isGitRepo: false,
    status: "paused",
    interrupted: true,
    steps: [
      { id: "s1", title: "S1", goal: "G1", mode: "read", dependsOn: [], join: "all", status: "passed", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
      { id: "s2", title: "S2", goal: "G2", mode: "read", dependsOn: [], join: "all", status: "paused", attempt: 2, changedFiles: [], verifyRuns: [], spentUsd: 0 },
    ],
    spentUsd: 0,
    rigor: "balanced",
    createdAt: 1,
    updatedAt: 1,
  })!;
  expect(interruptedLine).toContain("按 F5 或在对话中说「继续」恢复");
  expect(interruptedLine).not.toContain("/dag");

  expect(isHostRetryKeySequence("\x1b[15~")).toBe(true);
  expect(isHostRetryKeySequence("\x1b[15;1:1~")).toBe(true);
  expect(isHostRetryKeySequence("\x1b[15;1:3~")).toBe(false);
  expect(isHostRetryKeySequence("\x1br")).toBe(true);
  expect(isHostRetryKeySequence("\x1br", { pi: { getKeybindings: () => ({ keysFor: () => ["f5"] }) } })).toBe(false);

  let terminalCb: ((data: string) => { consume?: boolean } | undefined) | undefined;
  let resumedCount = 0;
  let hasInterrupted = false;
  const fakeCtx = {
    hasUI: true,
    isIdle: () => true,
    ui: {
      onTerminalInput: (fn: (data: string) => { consume?: boolean } | undefined) => {
        terminalCb = fn;
        return () => { terminalCb = undefined; };
      },
    },
  };
  const unbind = bindInterruptedRetryKey({}, fakeCtx, () => hasInterrupted, async () => { resumedCount += 1; });
  expect(terminalCb?.("\x1b[15~")).toBeUndefined();
  expect(resumedCount).toBe(0);
  hasInterrupted = true;
  expect(terminalCb?.("\x1b[15~")).toEqual({ consume: true });
  expect(resumedCount).toBe(1);
  unbind?.();
  expect(terminalCb).toBeUndefined();
});

test("write repair zero-change stall prevents false convergence grace on flaky defect drops, preserves verify evidence, and injects negative-knowledge history on attempt 3+", async () => {
  const dirVerify = makeGitProject("zero-change-verify");
  let attempts = 0;
  let attempt3Prompt = "";
  const sVerify = new DagScheduler();
  sVerify.startRun({
    cwd: dirVerify,
    goal: "Fix verify check",
    steps: [{ id: "fix", title: "Fix", goal: "Pass check", mode: "write", review: true }],
    runtime: {
      isProjectTrusted: true,
      settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
      executeTurn: async (req) => {
        attempts += 1;
        if (attempts === 1) writeFileSync(path.join(req.workDir, "00_ordinary.txt"), "broken\n");
        if (attempts === 3) attempt3Prompt = buildStepUserPrompt(req);
        return { outcome: "done", assistantText: "unchanged repair reply", usage };
      },
      reviewStep: async () => {
        if (attempts === 1) return { result: { passed: false, verdict: "FAIL", issues: ["err 1", "err 2", "err 3"] }, usage };
        if (attempts === 2) return { result: { passed: false, verdict: "FAIL", issues: ["err 2", "err 3"] }, usage };
        return { result: { passed: false, verdict: "FAIL", issues: ["err 3"] }, usage };
      },
    },
  });
  await sVerify.waitForIdle();
  expect(sVerify.getRun()!.status).toBe("failed");
  expect(attempts).toBe(3);
  expect(attempt3Prompt).toContain("Previous failed attempts");
  expect(attempt3Prompt).toContain("zero-change stall");

  const dirProse = makeGitProject("zero-change-prose");
  let proseReviewCalls = 0;
  const sProse = new DagScheduler();
  sProse.startRun({
    cwd: dirProse,
    goal: "Fix prose summary only",
    steps: [{ id: "doc", title: "Doc", goal: "Edit file and report accurately", mode: "write", review: true }],
    runtime: {
      isProjectTrusted: true,
      settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
      executeTurn: async (req) => {
        if (req.step.attempt === 1) {
          writeFileSync(path.join(req.workDir, "00_ordinary.txt"), "good code\n");
          return { outcome: "done", assistantText: "## Summary\nWrong summary count: 99 tests.", usage };
        }
        return { outcome: "done", assistantText: "## Summary\nCorrected summary count: 1 test.", usage };
      },
      reviewStep: async ({ workerOutput }) => {
        proseReviewCalls += 1;
        const passed = workerOutput!.includes("Corrected summary count");
        return { result: { passed, verdict: passed ? "PASS" : "FAIL", issues: passed ? [] : ["Summary misstated test count"] }, usage };
      },
    },
  });
  await sProse.waitForIdle();
  expect(sProse.getRun()!.status).toBe("ready_to_apply");
  expect(proseReviewCalls).toBe(2);

  const hist = recordRepairRound(
    recordRepairRound(undefined, ["missing null guard"], { tried: "files=[a.ts]" }),
    ["still fails null input"],
    { tried: "no new edits", zeroChange: true },
  );
  const formatted = formatNegativeKnowledgeHistory(hist)!;
  expect(formatted).toContain("Attempt 1: files=[a.ts] -> rejected (1)");
  expect(formatted).toContain("Attempt 2: no new edits -> zero-change stall; rejected (1)");
});

test("default blind review caps inline budget at 80k and keeps streaming heartbeat alive across idleTimeoutMs", async () => {
  const { runBlindReview } = await import("../../src/runner/blind-review.ts");
  const dir = path.join(root, "rev-budget-hb");
  mkdirSync(dir, { recursive: true });
  const receiptPath = path.join(dir, "huge.receipts.jsonl");
  const workerOutput = `SMALL_REPORT_HEAD\n${"r".repeat(25_000)}\nSMALL_REPORT_TAIL`;
  writeFileSync(receiptPath, `HUGE_RECEIPT_HEAD\n${"x".repeat(150_000)}\nHUGE_RECEIPT_TAIL`);

  let seenPrompt = "";
  const capRes = await runBlindReview({
    hostCtx: { model: { provider: "p", id: "m", contextWindow: 1_000_000 }, skills: [] },
    settings: DEFAULT_SETTINGS, workDir: dir, repoRoot: dir, isProjectTrusted: true,
    diffStat: "", diffPatch: "", verifyRuns: [], workerOutput, reportPath: path.join(dir, "report.md"),
    step: { id: "b1", title: "B1", goal: "audit", mode: "read", receiptPath, dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
    pi: {
      getAllTools: () => [{ name: "read", approval: "read" }, { name: "yield", approval: "read" }],
      pi: {
        isReadOnlyAgent: () => true, discoverAgents: async () => ({ agents: [] }),
        createAgentSession: async () => ({
          session: {
            messages: [{ role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "ok" } } }, { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] }],
            getActiveToolNames: () => ["read", "yield"], getAllToolNames: () => ["read", "yield"],
            setActiveToolsByName: async () => undefined,
            prompt: async (p: string) => { seenPrompt = p; },
            dispose: async () => undefined,
          },
        }),
      },
    },
  });
  expect(capRes.result.passed).toBe(true);
  expect(seenPrompt).toContain("SMALL_REPORT_HEAD");
  expect(seenPrompt).toContain("SMALL_REPORT_TAIL");
  expect(seenPrompt).not.toContain("HUGE_RECEIPT_HEAD");
  expect(seenPrompt).toContain(receiptPath);

  const hbRes = await runBlindReview({
    hostCtx: { model: { provider: "p", id: "m", contextWindow: 128_000 }, skills: [] },
    settings: DEFAULT_SETTINGS, workDir: dir, repoRoot: dir, isProjectTrusted: true,
    diffStat: "", diffPatch: "", verifyRuns: [], workerOutput: "short", idleTimeoutMs: 60, maxReviewAttempts: 1,
    step: { id: "hb1", title: "HB1", goal: "audit", mode: "read", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
    pi: {
      getAllTools: () => [{ name: "read", approval: "read" }, { name: "yield", approval: "read" }],
      pi: {
        isReadOnlyAgent: () => true, discoverAgents: async () => ({ agents: [] }),
        createAgentSession: async () => {
          let listener: ((ev: any) => void) | undefined;
          const msgs: any[] = [];
          return {
            session: {
              messages: msgs,
              getActiveToolNames: () => ["read", "yield"], getAllToolNames: () => ["read", "yield"],
              setActiveToolsByName: async () => undefined,
              subscribe: (fn: (ev: any) => void) => { listener = fn; return () => { listener = undefined; }; },
              prompt: async () => {
                for (let i = 0; i < 4; i++) {
                  await Bun.sleep(25);
                  listener?.({ type: "message_update", delta: "thinking" });
                }
                msgs.push(
                  { role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "streamed ok" } } },
                  { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] },
                );
              },
              dispose: async () => undefined,
            },
          };
        },
      },
    },
  });
  expect(hbRes.infraError).toBeUndefined();
  expect(hbRes.result.passed).toBe(true);
});
