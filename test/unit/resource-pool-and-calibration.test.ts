import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import {
  buildTierPreviewTable, computeAutoPoolBaseline, computeInnerSubagentQuota,
  loadCalibrationRecord, resetPoolLoadState, resolvePoolBudget, resolveRunLaneCap, saveCalibrationRecord,
} from "../../src/core/resource-pool.ts";
import { DEFAULT_SETTINGS, loadRailsSettings, persistParallelismSetting } from "../../src/core/settings.ts";
import { promptAndApplyCalibrationUi } from "../../src/runner/pool-calibrate.ts";
import { buildIsolatedChildSettings } from "../../src/runner/step-executor.ts";
import { buildStepSystemPrompt } from "../../src/runner/step-prompt.ts";

const roots: string[] = [];
const prevCal = process.env.OMP_RAILS_CALIBRATION_PATH;
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  resetPoolLoadState();
  if (prevCal === undefined) delete process.env.OMP_RAILS_CALIBRATION_PATH;
  else process.env.OMP_RAILS_CALIBRATION_PATH = prevCal;
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

test("auto baseline adapts from workstation vs laptop hardware and honors host/provider caps", () => {
  const ws = computeAutoPoolBaseline({ cpus: 18, totalMemGb: 64, hostMaxConcurrency: 32 });
  expect(ws.outer100).toBe(12);
  expect(ws.pool100).toBe(32);
  expect(ws.defaultAutoShare).toBe("75%");

  const laptop = computeAutoPoolBaseline({ cpus: 4, totalMemGb: 8, hostMaxConcurrency: 32 });
  expect(laptop.outer100).toBe(2);
  expect(laptop.pool100).toBe(8);
  expect(laptop.defaultAutoShare).toBe("50%");

  const capped = computeAutoPoolBaseline({ cpus: 18, totalMemGb: 64, hostMaxConcurrency: 32, providerMaxConcurrency: 5 });
  expect(capped.outer100).toBe(5);
  expect(capped.pool100).toBe(5);

  const table = buildTierPreviewTable(ws.outer100, ws.pool100);
  expect(table.map((t) => [t.share, t.outerLanes, t.totalPool])).toEqual([
    ["25%", 3, 8], ["50%", 6, 16], ["75%", 9, 24], ["100%", 12, 32],
  ]);
});

test("percentage scaling, inverse inner quota M, model-aware calibration mtime cache, load hysteresis, and resolveRunLaneCap", () => {
  const dir = makeTmp("rails-cal-store-");
  process.env.OMP_RAILS_CALIBRATION_PATH = path.join(dir, "cal.json");
  const hw = { cpus: 18, totalMemGb: 64, hostMaxConcurrency: 32 };

  saveCalibrationRecord({
    machineSig: "18c-64g", modelId: "deepseek/deepseek-flash", calibratedAt: Date.now(),
    localOuter100: 10, apiPool100: 20, recommendedShare: "50%",
  });
  expect(loadCalibrationRecord("18c-64g")?.apiPool100).toBe(20);

  const sameModel = resolvePoolBudget({ parallelism: "auto", modelId: "deepseek/deepseek-flash", hardware: hw });
  expect(sameModel.source).toBe("calibrated");
  expect(sameModel.effectiveShare).toBe("50%");
  expect(sameModel.maxOuterLanes).toBe(5);
  expect(sameModel.totalSubagentPool).toBe(10);

  const otherModel = resolvePoolBudget({ parallelism: "auto", modelId: "anthropic/claude-test", hardware: hw });
  expect(otherModel.source).toBe("auto");
  expect(otherModel.outer100).toBe(10);
  expect(otherModel.pool100).toBe(32);
  expect(otherModel.effectiveShare).toBe("75%");
  expect(otherModel.maxOuterLanes).toBe(8);
  expect(otherModel.totalSubagentPool).toBe(24);

  expect(computeInnerSubagentQuota(otherModel, 1)).toBe(12);
  expect(computeInnerSubagentQuota(otherModel, 3)).toBe(7);
  expect(computeInnerSubagentQuota(otherModel, 8)).toBe(2);

  const calFile = process.env.OMP_RAILS_CALIBRATION_PATH;
  writeFileSync(calFile, JSON.stringify({
    machineSig: "18c-64g", modelId: "deepseek/deepseek-flash", calibratedAt: Date.now() + 10,
    localOuter100: 11, apiPool100: 28, recommendedShare: "75%",
  }) + "\n   ", "utf8");
  expect(loadCalibrationRecord("18c-64g")?.apiPool100).toBe(28);

  const hystHw = { cpus: 10, totalMemGb: 32, hostMaxConcurrency: 32 };
  expect(resolvePoolBudget({ parallelism: "100%", hardware: { ...hystHw, loadAvg1m: 17 } }).loadThrottled).toBe(true);
  expect(resolvePoolBudget({ parallelism: "100%", hardware: { ...hystHw, loadAvg1m: 13 } }).loadThrottled).toBe(true);
  expect(resolvePoolBudget({ parallelism: "100%", hardware: { ...hystHw, loadAvg1m: 11 } }).loadThrottled).toBe(false);
  expect(resolvePoolBudget({ parallelism: "100%", hardware: { ...hystHw, loadAvg1m: 20 }, ignoreLoad: true }).loadThrottled).toBe(false);

  const capPi = { pi: { settings: { getGlobalSettings: () => ({ task: { maxConcurrency: 24 } }) } } };
  expect(resolveRunLaneCap({ pi: capPi, settings: { parallelism: "25%" } })).toBeGreaterThanOrEqual(1);
  expect(resolveRunLaneCap({ pi: capPi, settings: { parallelism: "100%" } }, 2)).toBe(2);
  expect(resolveRunLaneCap(undefined, 99)).toBe(4);
});

test("buildIsolatedChildSettings and step prompt wire live inner M quota cleanly", async () => {
  const dir = makeTmp("rails-inner-quota-");
  const seenOverrides: any[] = [];
  const fakePi = {
    pi: {
      settings: { getGlobalSettings: () => ({ task: { maxConcurrency: 32 } }) },
      createSubagentSettings: (_base: any, overrides: any) => { seenOverrides.push(overrides); return overrides; },
    },
  };
  buildIsolatedChildSettings(fakePi, undefined, undefined, true, true, 7);
  expect(seenOverrides[0]["task.maxRecursionDepth"]).toBe(2);
  expect(seenOverrides[0]["task.maxConcurrency"]).toBe(7);

  buildIsolatedChildSettings(fakePi, undefined, undefined, true, false, 7);
  expect(seenOverrides[1]["task.maxConcurrency"]).toBeUndefined();

  const prompt = await buildStepSystemPrompt({
    pi: fakePi, hostCtx: {}, settings: DEFAULT_SETTINGS, isProjectTrusted: true,
    workDir: dir, repoRoot: dir, upstreamSummaries: [], innerSubagentQuota: 7,
    step: {
      id: "s1", title: "Audit", goal: "Audit", mode: "check", dependsOn: [], join: "all",
      status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0,
    },
  }, null);
  expect(prompt).toContain("M=7");
});

test("settings persistParallelismSetting and UI calibrate picker save chosen percentage and never loop on Esc", async () => {
  const dir = makeTmp("rails-cal-ui-");
  const lockPath = path.join(dir, "omp-plugins.lock.json");
  process.env.OMP_RAILS_CALIBRATION_PATH = path.join(dir, "cal.json");
  mkdirSync(path.join(dir, "proj"), { recursive: true });
  writeFileSync(lockPath, JSON.stringify({ settings: { "omp-rails": { mode: "rails", parallelism: "calibrate" } } }), "utf8");
  expect(loadRailsSettings({ cwd: path.join(dir, "proj"), pluginLockPath: lockPath, isProjectTrusted: true }).parallelism).toBe("calibrate");

  persistParallelismSetting("75%", { pluginLockPath: lockPath });
  expect(loadRailsSettings({ cwd: path.join(dir, "proj"), pluginLockPath: lockPath, isProjectTrusted: true }).parallelism).toBe("75%");
  expect(JSON.parse(readFileSync(lockPath, "utf8")).settings["omp-rails"].mode).toBe("rails");

  let capturedOptions: string[] = [];
  const fakePi = {
    pi: {
      settings: { getGlobalSettings: () => ({ task: { maxConcurrency: 32 }, isolation: { backend: "off" } }) },
      createAgentSession: async () => ({
        session: {
          setActiveToolsByName: async () => undefined,
          prompt: async () => undefined,
          waitForIdle: async () => undefined,
          dispose: async () => undefined,
          messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "OK" }] }],
        },
      }),
    },
  };
  const uiCtx = {
    cwd: path.join(dir, "proj"), hasUI: true, model: { provider: "deepseek", id: "deepseek-flash" },
    ui: {
      setStatus: () => undefined, notify: () => undefined,
      select: async (_title: string, options: string[]) => { capturedOptions = options; return options.find((o) => o.startsWith("100%")); },
    },
  };
  const picked = await promptAndApplyCalibrationUi({ pi: fakePi, hostCtx: uiCtx, cwd: uiCtx.cwd, pluginLockPath: lockPath });
  const cpus = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  const memGb = os.totalmem() / 1024 ** 3;
  const expectedRec = cpus >= 12 && memGb >= 32 ? "75%" : "50%";
  expect(capturedOptions[0]).toMatch(new RegExp(`^\\(推荐\\) ${expectedRec}`));
  expect(picked.chosen).toBe("100%");
  expect(loadRailsSettings({ cwd: uiCtx.cwd, pluginLockPath: lockPath, isProjectTrusted: true }).parallelism).toBe("100%");
  expect(existsSync(process.env.OMP_RAILS_CALIBRATION_PATH)).toBe(true);
  expect(loadCalibrationRecord()?.recommendedShare).toBe(expectedRec);

  const cancelled = await promptAndApplyCalibrationUi({
    pi: fakePi, pluginLockPath: lockPath, cwd: uiCtx.cwd,
    hostCtx: { ...uiCtx, ui: { setStatus: () => undefined, notify: () => undefined, select: async () => undefined } },
  });
  expect(["25%", "50%", "75%", "100%"]).toContain(cancelled.chosen);
  expect(loadRailsSettings({ cwd: uiCtx.cwd, pluginLockPath: lockPath, isProjectTrusted: true }).parallelism).toBe(cancelled.chosen);
});
