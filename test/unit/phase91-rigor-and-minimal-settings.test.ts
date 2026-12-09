import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { StageLoopGuard } from "../../src/core/loop-guard.ts";
import {
  DEFAULT_ENHANCE_SETTINGS,
  loadEnhanceSettingsWithSources,
  PUBLIC_ENHANCE_SETTING_KEYS,
  RIGOR_POLICY_DEFAULTS,
} from "../../src/core/settings.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const BUILTIN_ROLES_DIR = path.join(REPO_ROOT, "roles");
const block = (text: string) => ({ type: "text", text });

describe("Phase 91: Batch A — Rigor Policy Derivation, Minimal Settings Surface & Slim Coordinator", () => {
  test("package.json exposes strictly the 5 intent-level settings and includes governance doc in files", () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    const keys = Object.keys(pkg.omp.settings);
    expect(keys.sort()).toEqual([...PUBLIC_ENHANCE_SETTING_KEYS].sort());
    expect(keys.length).toBe(5);
    expect(pkg.omp.settings.rigor.values).toEqual(["fast", "balanced", "strict"]);
    expect(pkg.omp.settings.rigor.default).toBe("balanced");
    expect(pkg.files).toContain("docs/knowledge-and-execution-governance.md");
  });

  test("rigor derives blind-critique, repair rounds, supervisor delay, and escalation threshold while respecting explicit overrides", () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "phase91-rigor-"));
    const lockPath = path.join(cwd, "omp-plugins.lock.json");
    try {
      mkdirSync(path.join(cwd, ".git"), { recursive: true });
      mkdirSync(path.join(cwd, ".omp"), { recursive: true });

      // 1. Default balanced matches DEFAULT_ENHANCE_SETTINGS exactly
      const base = loadEnhanceSettingsWithSources({ cwd, pluginLockPath: lockPath });
      expect(base.settings).toEqual(DEFAULT_ENHANCE_SETTINGS);
      expect(base.settings.rigor).toBe("balanced");
      expect(base.settings.soloBlindCritiqueMode).toBe(RIGOR_POLICY_DEFAULTS.balanced.soloBlindCritiqueMode);
      expect(base.settings.flowMaxRepairRounds).toBe(RIGOR_POLICY_DEFAULTS.balanced.flowMaxRepairRounds);

      // 2. Global rigor=strict derives strict policy across all 4 internal controls
      writeFileSync(lockPath, JSON.stringify({ settings: { "omp-enhance": { rigor: "strict" } } }), "utf8");
      const strictGlobal = loadEnhanceSettingsWithSources({ cwd, pluginLockPath: lockPath });
      expect(strictGlobal.settings.rigor).toBe("strict");
      expect(strictGlobal.settings.soloBlindCritiqueMode).toBe("always");
      expect(strictGlobal.settings.flowMaxRepairRounds).toBe(3);
      expect(strictGlobal.settings.supervisorInitialDelaySec).toBe(20);
      expect(strictGlobal.settings.escalateToBrainAfterFailures).toBe(1);
      expect(strictGlobal.sources.soloBlindCritiqueMode.layer).toBe("global");

      // 3. Explicit same-layer override beats rigor preset, and project-layer rigor=fast overrides global rigor=strict
      writeFileSync(
        path.join(cwd, ".omp", "plugin-overrides.json"),
        JSON.stringify({ settings: { "omp-enhance": { rigor: "fast", flowMaxRepairRounds: 4 } } }),
        "utf8",
      );
      const proj = loadEnhanceSettingsWithSources({ cwd, pluginLockPath: lockPath, isProjectTrusted: true });
      expect(proj.settings.rigor).toBe("fast");
      expect(proj.settings.soloBlindCritiqueMode).toBe("auto");
      expect(proj.settings.flowMaxRepairRounds).toBe(4); // explicit override wins over fast's 1
      expect(proj.settings.supervisorInitialDelaySec).toBe(45);
      expect(proj.sources.rigor.layer).toBe("project");

      // 4. Invalid rigor warns and preserves previous effective values
      const warnings: string[] = [];
      writeFileSync(
        path.join(cwd, ".omp", "plugin-overrides.json"),
        JSON.stringify({ settings: { "omp-enhance": { rigor: "turbo-invalid" } } }),
        "utf8",
      );
      const invalid = loadEnhanceSettingsWithSources({
        cwd, pluginLockPath: lockPath, isProjectTrusted: true, onWarning: (w) => warnings.push(w),
      });
      expect(invalid.settings.rigor).toBe("strict"); // falls back to global strict
      expect(warnings.some((w) => w.includes('"rigor"'))).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("StageLoopGuard tightens thresholds cleanly under strict rigor", () => {
    const strictGuard = new StageLoopGuard({ strict: true });
    const sameRead = () => strictGuard.observeToolResult({
      toolName: "read", input: { path: "spec.md", offset: 1, limit: 20 }, content: [block("x")], isError: false,
    });
    expect(sameRead().severity).toBe("none");
    expect(sameRead().severity).toBe("nudge");
    expect(sameRead().severity).toBe("escalate");

    strictGuard.reset();
    const failBash = () => strictGuard.observeToolResult({
      toolName: "bash", input: { command: "pytest" }, content: [block("AssertionError: bad")], details: { exitCode: 1 }, isError: true,
    });
    expect(failBash().severity).toBe("none");
    expect(strictGuard.observeToolResult({ toolName: "edit", input: { path: "a.py" }, content: [block("ok")], isError: false }).severity).toBe("none");
    expect(failBash().severity).toBe("nudge"); // strict triggers across-edits nudge on 2nd repeat!
    expect(strictGuard.observeToolResult({ toolName: "edit", input: { path: "a.py" }, content: [block("ok")], isError: false }).severity).toBe("none");
    expect(failBash().severity).toBe("escalate");
  });

  test("slimmed coordinator.yaml remains concise, parseable, and preserves core interaction contracts", () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "phase91-coord-"));
    try {
      const roles = discoverRoles({ cwd, builtinRolesDir: BUILTIN_ROLES_DIR, globalRolesDir: path.join(cwd, "none") });
      const coord = roles.get("coordinator")!;
      expect(coord).toBeDefined();
      expect(coord.stance.length).toBeLessThan(1_200);
      expect(coord.stance).toContain("Host Advisor Note:");
      expect(coord.stance).toContain("worker → verifier");
      expect(coord.stance).toContain("ask");
      expect(coord.stance).toContain("短选项");
      expect(coord.stance).toContain("绝不让用户去 `/flow` 面板");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
