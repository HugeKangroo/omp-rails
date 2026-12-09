import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotWorkspace } from "../../src/core/fs.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { ObservedToolCall } from "../../src/core/types.ts";
import {
  evaluateCheckAssertions,
  extractExplicitMachineCommandAssertions,
  extractObservedFieldFromText,
} from "../../src/flow/check-assertions.ts";
import { isRecognizedTestCommand, verifyAlgoDeliverables, verifyQaTestExecution } from "../../src/flow/evidence.ts";
import { extractAcceptanceFileRefs } from "../../src/flow/handoff-coverage.ts";
import {
  evaluateCreativeMediaIntegrity,
  hasAffirmativeReplaceInPlaceIntent,
  hasOriginalMediaProtectionIntent,
  verifyTextOnlyVisualConsultations,
} from "../../src/flow/media-check.ts";
import { verifyPpmDeliverableContent } from "../../src/flow/ppm-verifier.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("Phase 95 (Batch 3): Heuristic Regex & Domain Verifier Precision", () => {
  test("3A: extractAcceptanceFileRefs ignores framework names, code symbols, e.g./i.e., and edit-inside-file phrases", () => {
    const res = extractAcceptanceFileRefs([
      "Build a Node.js and Next.js service (e.g. using path.join, console.log, ctx.ui, res.ok, user.name, example.cn, app.local).",
      "After removing old helper code in src/utils.ts, update src/app.ts (do not touch legacy.ts).",
      "Deliver output/report.md and delete stale.tmp.",
    ]);
    const reqPaths = res.required.map((r) => r.path);
    expect(reqPaths).toEqual(["src/utils.ts", "src/app.ts", "output/report.md"]);
    expect(res.mustBeAbsent.map((a) => a.path)).toEqual(["stale.tmp"]);
    expect(res.excludedFromDelivery).toContain("legacy.ts");
  });

  test("3B: check-assertions skips CLI/env knobs, parses pretty multi-line JSON with log prefix, and allows repeated passing range runs", () => {
    // CLI parameters and env vars must NOT become mandatory stdout assertions
    const noCli = extractExplicitMachineCommandAssertions([
      "Run python3 eval.py with batch_size=32",
      "Run WORKERS=4 bun test (timeout=30)",
      "Run bun test --retries=2",
    ]);
    expect(noCli).toEqual([]);

    // Real numeric output assertions still extract cleanly
    const real = extractExplicitMachineCommandAssertions(["Run python3 eval.py and verify accuracy >= 0.95 and latency_ms < 200"]);
    expect(real.map((a) => `${a.field}:${a.op}:${a.value}`)).toEqual(["accuracy:gte:0.95", "latency_ms:lt:200"]);

    // Pretty-printed multi-line JSON after log lines parses accurately
    const prettyOut = "INFO starting run...\n{\n  \"metrics\": {\n    \"latency_ms\": 142\n  },\n  \"accuracy\": 0.97\n}\nDONE";
    expect(extractObservedFieldFromText(prettyOut, "metrics.latency_ms")).toEqual({ found: true, value: 142 });
    expect(extractObservedFieldFromText(prettyOut, "accuracy")).toEqual({ found: true, value: 0.97 });

    // Repeated passing inequality runs (142ms then 148ms, both < 200) must PASS, while mixed pass/fail still FAILS
    const cwd = makeTempDir("b3-assert-");
    const calls: ObservedToolCall[] = [
      { toolCallId: "t1", toolName: "bash", command: "python3 eval.py", exitCode: 0, isError: false, touchedPaths: [], outputSnippet: "latency_ms=142", timestamp: "2026-01-01T00:00:01Z" },
      { toolCallId: "t2", toolName: "bash", command: "python3 eval.py", exitCode: 0, isError: false, touchedPaths: [], outputSnippet: "latency_ms=148", timestamp: "2026-01-01T00:00:02Z" },
    ];
    const okRange = evaluateCheckAssertions({
      cwd,
      assertions: [{ id: "lat", command: "python3 eval.py", field: "latency_ms", op: "lt", value: 200, required: true }],
      observedCalls: calls,
    });
    expect(okRange.failures).toEqual([]);
    expect(okRange.checks[0]?.status).toBe("passed");
  });

  test("3B: quote-aware shell parsing recognizes quoted args & modern runners, and post-fix full suite clears subset failure", () => {
    expect(isRecognizedTestCommand('bun test -t "foo|bar"')).toBe(true);
    expect(isRecognizedTestCommand("uv run pytest -k 'a;b'")).toBe(true);
    expect(isRecognizedTestCommand("poetry run pytest tests/")).toBe(true);
    expect(isRecognizedTestCommand("bunx vitest run")).toBe(true);
    expect(isRecognizedTestCommand("pnpm exec vitest run")).toBe(true);
    expect(isRecognizedTestCommand(".venv/bin/pytest tests/")).toBe(true);
    expect(isRecognizedTestCommand("deno test")).toBe(true);
    // echo "set -o pipefail" must NOT trick pipe masking detection
    expect(isRecognizedTestCommand('echo "set -o pipefail"; bun test | tee out.log')).toBe(false);
    // set +o pipefail resets pipefail
    expect(isRecognizedTestCommand("set -o pipefail; set +o pipefail; bun test | tee out.log")).toBe(false);

    // Pre-mutation failing subset test cleared when post-mutation full suite passes!
    const cwd = makeTempDir("b3-ev-");
    writeFileSync(path.join(cwd, "a.ts"), "export const x = 2;\n", "utf8");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    cleanups.push(() => store.close());
    const after = snapshotWorkspace(cwd);
    const calls: ObservedToolCall[] = [
      { toolCallId: "t1", toolName: "bash", command: "bun test test/a.test.ts", exitCode: 1, isError: true, touchedPaths: [], outputSnippet: "1 fail", timestamp: "2026-01-01T00:00:01Z" },
      { toolCallId: "e1", toolName: "edit", isError: false, touchedPaths: ["a.ts"], timestamp: "2026-01-01T00:00:02Z" },
      { toolCallId: "t2", toolName: "bash", command: "bun test", exitCode: 0, isError: false, touchedPaths: [], outputSnippet: "10 pass", timestamp: "2026-01-01T00:00:03Z" },
    ];
    const evidence = verifyQaTestExecution("qa", calls, after, store, undefined, undefined);
    expect(evidence.some((e) => e.command === "bun test" && e.exitCode === 0)).toBe(true);
  });

  test("3C: media-check ignores non-media constraints & CSS color prose, ppm allows multi-color images, algo supports nested metrics", () => {
    // Non-media constraints must NOT trigger media overwrite lock
    expect(hasOriginalMediaProtectionIntent("Do not modify package.json. Preserve existing API.")).toBe(false);
    expect(hasOriginalMediaProtectionIntent("不要改 src/index.ts。Overwrite icon.png in-place.")).toBe(false);
    expect(hasAffirmativeReplaceInPlaceIntent("Do not modify package.json. Overwrite icon.png in-place.")).toBe(true);
    // Genuine media protection still triggers!
    expect(hasOriginalMediaProtectionIntent("保留现有成片不动，导出新版本")).toBe(true);

    const cwd = makeTempDir("b3-media-");
    writeFileSync(path.join(cwd, "logo.svg"), "<svg/>", "utf8");
    writeFileSync(path.join(cwd, "icon.png"), "old-bytes", "utf8");
    const before = snapshotWorkspace(cwd);
    writeFileSync(path.join(cwd, "icon.png"), "new-bytes", "utf8");

    // Replacing icon.png in-place with unrelated "Do not modify package.json" constraint succeeds without throwing!
    const risks = evaluateCreativeMediaIntegrity({
      cwd, verdict: "ready", mandateScopeText: "Do not modify package.json. Overwrite icon.png in-place.",
      baselineSnapshot: before, turnChangedSet: new Set(["icon.png"]), deletedSet: new Set(),
    });
    expect(risks).toEqual([]);

    // Text-only CSS theme change mentioning "dark" and "color" in a repo with logo.svg must NOT force vision consultation!
    expect(() => verifyTextOnlyVisualConsultations({
      cwd, roleId: "worker",
      artifacts: [{ path: "styles.css", sha256: "abc", byteSize: 20, role: "changed" }],
      afterPaths: ["styles.css", "logo.svg"],
      mandateScopeText: "Update dark mode primary color in styles.css",
      summary: "Changed dark theme button color from blue to red in styles.css",
    })).not.toThrow();

    // Multi-color PPM ("pure red circle on pure white background") is NOT falsely rejected as solid swatch
    const ppmPath = path.join(cwd, "circle.ppm");
    writeFileSync(ppmPath, "P3\n2 1\n255\n255 0 0 255 255 255\n", "utf8");
    expect(() => verifyPpmDeliverableContent(ppmPath, "circle.ppm", "Render pure red circle on pure white background", "circle")).not.toThrow();

    // Algo metrics: rejects seed-only non-metric numbers, accepts nested { results: { val: { f1: 0.91 } } }
    mkdirSync(path.join(cwd, "algo_work", "runs", "r1"), { recursive: true });
    writeFileSync(path.join(cwd, "algo_work", "REPORT.md"), "# Experiment Report\n".padEnd(80, "x"), "utf8");
    writeFileSync(
      path.join(cwd, "algo_work", "runs", "r1", "metrics.json"),
      JSON.stringify({ experimentId: "r1", split: "val", evaluatorVersion: "v1", baseline: "b0", seed: 42, epoch: 1 }),
      "utf8",
    );
    const snapBad = snapshotWorkspace(cwd);
    expect(() => verifyAlgoDeliverables({
      roleId: "algo", resolvedCwd: cwd, after: snapBad, afterPaths: [...snapBad.keys()],
      hasBaselineSnapshot: false, turnChangedSet: new Set(), mandateMetricsSet: new Set(), explicitRelPaths: new Set(),
    })).toThrow(/numeric metric value/);

    writeFileSync(
      path.join(cwd, "algo_work", "runs", "r1", "metrics.json"),
      JSON.stringify({ experimentId: "r1", split: "val", evaluatorVersion: "v1", baseline: "b0", results: { val: { f1: 0.91 } } }),
      "utf8",
    );
    const snapGood = snapshotWorkspace(cwd);
    expect(() => verifyAlgoDeliverables({
      roleId: "algo", resolvedCwd: cwd, after: snapGood, afterPaths: [...snapGood.keys()],
      hasBaselineSnapshot: false, turnChangedSet: new Set(), mandateMetricsSet: new Set(), explicitRelPaths: new Set(),
    })).not.toThrow();
  });
});
