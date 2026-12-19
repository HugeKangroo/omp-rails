import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { parseBlindReviewVerdict } from "../../src/runner/blind-review.ts";
import { DagScheduler } from "../../src/runner/dag-scheduler.ts";

describe("blind review verdicts and unresolved checks", () => {
  test("accepts the original inline test receipt and equivalent zero failure counts", () => {
    const receipt = "VERDICT: PASS — 我以只读方式核对了 `src/availability.ts`、`tests/availability.test.ts` 及 `git://diff/a5899d0..c528586`，确认仅修改两个目标文件、原两条测试保持不变，新增测试覆盖全部规格项与用户步长 10 的 `[30, 40]` 样例；`bun test` 回执显示 13 pass / 0 fail / 28 expect() calls，复核后工作树干净，报告也如实列明了规格外的边界限制。";
    expect(parseBlindReviewVerdict(receipt)).toEqual({ passed: true, verdict: receipt, issues: [] });
    for (const counts of ["13 pass / 0 fail", "0 failed", "NO FAIL", "0 fail, 0 FAIL", "no failures"]) {
      expect(parseBlindReviewVerdict(`**VERDICT: PASS** (${counts})`).passed).toBeTrue();
    }
  });

  test("keeps real failures, conflicting verdicts and nonzero counts even beside a zero count", () => {
    for (const review of [
      "VERDICT: FAIL",
      "VERDICT: PASS\nVERDICT: FAIL",
      "VERDICT: PASS — 0 fail\n- FAIL: missing step",
      "VERDICT: PASS — 0 fail, final verdict: FAIL",
      "VERDICT: PASS — no fail\n判定：未通过",
      "VERDICT: PASS — 10 fail",
      "VERDICT: PASS — 0 fail in unit tests / 1 failed in integration",
      "VERDICT: PASS (FAIL)",
      "VERDICT: PASS — 0 fail，最终判定：失败",
      "VERDICT: PASS\nFAIL.",
      "VERDICT: FAIL\nVERDICT: PASS — 0 fail",
    ]) expect(parseBlindReviewVerdict(review).passed).toBeFalse();
  });

  test("preserves free-form notes even when introduced by an empty marker", () => {
    for (const note of [
      "无（交付物中没有视觉/媒体/运行时产物；控制流逻辑已被完全追踪）。",
      "无（无自动化检查；验证是通过手动跟踪 `replay.json` 中的案例以及针对 `release/select.ts:4-13` 的需求语义进行的）",
      'None required; note that `replay.json` and `replay.ts` retain a stale reference expectation of `["Q","M"]`, which contradicts the stated requirement and should not override the requirement-based result `["Q","V"]`.',
      "None required; note that the deployment was not tested. The example should not override the specification.",
      "无（手工检查已通过；验证通过忽略异常进行的）",
      "无（部分检查已通过）",
      "None (all 0 tests passed)",
    ]) expect(parseBlindReviewVerdict(`VERDICT: PASS\nUNVERIFIED:\n- ${note}`).unverified).toEqual([note]);
  });

  test("drops only unambiguous empty markers and complete all-clear statements", () => {
    const empty = [
      "无", "没有", "暂无", "None", "None required", "N/A", "nil", "nothing", "(none)", "（无）",
      "无（均已覆盖）",
      "无（所有测试均已通过）",
      "None required — all checks passed.",
      "None (all items verified)",
      "None (all 8 tests were checked)",
    ];
    const caveat = '规范句子“每个设备只保留时间最新的一条记录，然后排除其中无效的记录”字面意思可能被理解为：保留 M 的最新记录（`ok:false`）然后丢弃 M → 产生 `["Q","V"]`，这与回放中预期的 `["Q","M"]` 相矛盾；代码（以及回放，作为权威的验收依据）转而将无效行视为可跳过，并为每个设备保留最新的*有效*记录。如果以后以严格字面的方式重新审视该规范，此语义绑定需要人工确认。';
    for (const annotation of empty) {
      const review = `VERDICT: PASS\nUNVERIFIED:\n- ${annotation}`;
      expect(parseBlindReviewVerdict(review).unverified).toBeUndefined();
      expect(parseBlindReviewVerdict(`${review}\n- ${caveat}`).unverified).toEqual([caveat]);
    }
  });

  test("translated fields keep the decision and all open checks together", () => {
    const parsed = parseBlindReviewVerdict("裁决：通过\n未核实项：\n- No live replay\n- Browser not available");
    expect(parsed.passed).toBe(true);
    expect(parsed.unverified).toEqual(["No live replay", "Browser not available"]);
    expect(parseBlindReviewVerdict("VERDICT: PASS\n裁决：不通过").passed).toBe(false);
  });

  test("preserves exceptions, ambiguous notes and incomplete checks verbatim", () => {
    for (const note of [
      "无（除移动端外均已覆盖）",
      "无（已完整验证，但仍需确认时区）",
      "无（已核验，截图未检查）",
      "无（等业务确认）",
      "无（无法进行视觉检查）",
      "无（没有运行集成检查）",
      "无（没有实测动态产物）",
      "None required; note that screenshots await review, which should not affect acceptance.",
      "无（没有跑集成测试，静态检查已通过）",
      "无（接口没测，单测已通过）",
      "None (all checks other than deployment passed)",
      "None required; note that the live deployment was never tested, which should not affect the unit tests.",
      "None except integration",
      "None required — all checks passed except playback",
      "None required; note that approval is pending.",
      "None (all checks passed, but did not rerun tests)",
      "None required — visual sign-off",
      "None required — runtime not verified",
    ]) expect(parseBlindReviewVerdict(`VERDICT: PASS\nUNVERIFIED: ${note}`).unverified).toEqual([note]);
  });
});

describe("an unverified note is preserved and disclosed on automatic write-back", () => {
  const scenarios = [
    { note: "None required; note that integration tests were not run.", hasUnverified: true },
    { note: "None required; note that the reference should not override the requirement. Integration tests were not run.", hasUnverified: true },
    { note: "Note: Integration tests not run.", hasUnverified: true },
    { note: "None", hasUnverified: false },
  ];
  for (const { note, hasUnverified } of scenarios) {
    test(note, async () => {
      const root = mkdtempSync(join(tmpdir(), "rails-review-"));
      const previousCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      try {
        const cwd = join(root, "project");
        mkdirSync(cwd);
        process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = join(root, "cache");
        writeFileSync(join(cwd, "demo.txt"), "original");
        const scheduler = new DagScheduler();
        const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0 };
        scheduler.startRun({
          cwd, goal: "update demo", applyMode: "auto",
          steps: [{ id: "edit", title: "Edit", goal: "update demo", mode: "write", review: true }],
          runtime: {
            settings: DEFAULT_SETTINGS, isProjectTrusted: true, canAutoApply: () => true,
            async executeTurn({ workDir }) {
              writeFileSync(join(workDir, "demo.txt"), "candidate");
              return { outcome: "done", assistantText: "ready", usage };
            },
            async reviewStep() {
              return { result: parseBlindReviewVerdict(`VERDICT: PASS\nUNVERIFIED:\n- ${note}`), usage };
            },
          },
        });
        await scheduler.waitForIdle();
        const run = scheduler.getRun()!;
        expect(run.status).toBe("applied");
        expect(run.autoApplied).toBe(true);
        expect(readFileSync(join(cwd, "demo.txt"), "utf8")).toBe("candidate");
        if (hasUnverified) {
          expect(run.steps[0]!.reviewResult?.unverified).toEqual([note]);
          expect(run.summary).toContain("待目检项");
          expect(run.summary).toContain(note);
        } else {
          expect(run.steps[0]!.reviewResult?.unverified ?? []).toEqual([]);
          expect(run.summary).not.toContain("含待目检项");
        }
        expect(scheduler.undoLastApply(cwd).ok).toBe(true);
        expect(readFileSync(join(cwd, "demo.txt"), "utf8")).toBe("original");
      } finally {
        if (previousCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
        else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = previousCache;
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

for (const integrated of [false, true]) {
  test(`review service errors checkpoint-pause instead of destroying completed work or becoming negative verdicts (integrated=${integrated})`, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "review-outage-"));
    const scheduler = new DagScheduler();
    const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0.01 };
    let workerCalls = 0, failReview = true;
    const runtime = {
      settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const }, isProjectTrusted: true, canAutoApply: () => true,
      async executeTurn({ workDir, step }: any) {
        workerCalls += 1;
        if (integrated) writeFileSync(join(workDir, step.id), "candidate");
        return { outcome: "done" as const, assistantText: "ready", usage };
      },
      async reviewStep() {
        if (failReview) return { infraError: true, result: { passed: false, verdict: "独立复核未完成", issues: ["HTTP 503"] }, usage };
        return { result: { passed: true, verdict: "VERDICT: PASS", issues: [] }, usage };
      },
    };
    try {
      scheduler.startRun({
        cwd, goal: "Assess result", applyMode: "auto",
        steps: (integrated ? ["first", "second"] : ["only"]).map(id => ({
          id, title: id, goal: id, mode: integrated ? "write" as const : "read" as const,
        })),
        runtime,
      });
      await scheduler.waitForIdle();
      const run = scheduler.getRun()!;
      expect(run.status).toBe("paused");
      expect(run.summary).toContain("503");
      expect(run.summary).toContain("未完成");
      expect(run.summary).not.toContain("发现问题");
      expect(run.integratedReview).toBeUndefined();
      expect(run.steps.some(step => step.reviewResult)).toBeFalse();
      expect(run.spentUsd).toBeCloseTo(integrated ? 0.03 : 0.02);
      const workersBeforeResume = workerCalls;
      failReview = false;
      await scheduler.resumeRun(runtime);
      await scheduler.waitForIdle();
      expect(workerCalls).toBe(workersBeforeResume);
      expect(scheduler.getRun()!.status).toBe(integrated ? "applied" : "completed");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}
