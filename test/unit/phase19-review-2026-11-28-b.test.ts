import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotWorkspace } from "../../src/core/fs.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { HandoffEnvelope, ObservedToolCall } from "../../src/core/types.ts";
import createEnhanceExtension from "../../src/entry.ts";
import { aggregatePendingVerification, createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleSessionRunner, RoleStepContext, RoleTurnOutcome } from "../../src/flow/orchestrator.ts";
import { snapshotFromCheckpoint } from "../../src/flow/state.ts";
import { formatFlowEventReport } from "../../src/omp/hub-helpers.ts";
import { buildAndValidateStartGraph } from "../../src/omp/graph-dispatch.ts";
import { renderConditioningBlock } from "../../src/roles/conditioning.ts";
import { discoverRoles } from "../../src/roles/loader.ts";
import { renderRoomCardLines } from "../../src/ui/flow-room.ts";
import { buildIntentArmPrompt, INTENT_CASES } from "../../scripts/eval-ambiguous-intent.ts";
import { buildCiArmLaunchConfig } from "../../scripts/eval-ci-diagnosis.ts";
import {
  analyticalLinearOracle,
  buildPartialBlindBundle,
  detectPartialBlindLeaks,
  PARTIAL_CASES,
  scorePartialDataCase,
} from "../../scripts/eval-partial-data.ts";
import { SIM_CASES, VERIFY_SOLUTION_PY } from "../../scripts/eval-sim-ops.ts";

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `omp-enhance-${prefix}-`));
  tmpDirs.push(dir);
  return dir;
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeHarness(options: {
  cwd: string;
  globalDir: string;
  lockPath: string;
  runner?: RoleSessionRunner;
  hostModel?: unknown;
}) {
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const messages: Array<{ content: string; customType?: string; details?: any }> = [];
  const pi: any = {
    cwd: options.cwd,
    typebox: {
      String: () => ({ type: "string" }),
      Number: () => ({ type: "number" }),
      Boolean: () => ({ type: "boolean" }),
      Array: (item: unknown) => ({ type: "array", items: item }),
      Optional: (item: unknown) => item,
      Union: (items: unknown[]) => ({ anyOf: items }),
      Literal: (value: unknown) => ({ const: value }),
      Record: (_k: unknown, v: unknown) => ({ type: "object", additionalProperties: v }),
      Object: (props: Record<string, unknown>) => ({ type: "object", properties: props }),
    },
    getModel: () => options.hostModel,
    getAllTools: () => [
      { name: "read" }, { name: "write" }, { name: "edit" }, { name: "grep" }, { name: "glob" }, { name: "find" }, { name: "bash" },
    ],
    getActiveTools: () => ["read", "write", "edit", "grep", "glob", "find", "bash"],
    setActiveTools: async () => {},
    registerCommand: (name: string, def: any) => commands.set(name, def),
    registerTool: (def: any) => tools.set(def.name, def),
    registerMessageRenderer: () => {},
    on: () => {},
    appendEntry: () => {},
    sendMessage: (msg: any) => messages.push(msg),
  };

  createEnhanceExtension(pi, {
    globalRolesDir: options.globalDir,
    pluginLockPath: options.lockPath,
    ...(options.runner ? { runnerFactory: () => options.runner! } : {}),
  });
  return { pi, commands, tools, messages };
}

function makeHandoff(
  stepCtx: RoleStepContext,
  summary: string,
  extra?: Partial<HandoffEnvelope>,
): RoleTurnOutcome {
  const call: ObservedToolCall = {
    toolCallId: `tc-${stepCtx.stageId}`,
    toolName: "read",
    isError: false,
    touchedPaths: [],
    timestamp: new Date().toISOString(),
  };
  const envelope = createAndVerifyHandoff({
    store: stepCtx.store,
    role: stepCtx.role,
    cwd: stepCtx.cwd,
    mandate: stepCtx.mandate,
    stageId: stepCtx.stageId,
    toTarget: stepCtx.toTarget,
    verdict: extra?.verdict ?? "ready",
    summary,
    observedCalls: [call],
    baselineSnapshot: stepCtx.beforeSnapshot,
    artifactPaths: extra?.artifacts?.map((a) => a.path),
    verificationScope: extra?.verificationScope,
    verifiedFacts: extra?.verifiedFacts,
    openRisks: extra?.openRisks,
  });
  return { envelope, observedCalls: [call], assistantText: summary, usage: null };
}

describe("Phase 19: Onboarding, Unified pending_verification, Follow-up Verify, Anti-Fabrication & Fair Evals", () => {
  test("1. /coord warns with /login & /model guidance when host is no-model and stays clean when model is configured", async () => {
    const cwd = makeTmpDir("p19-nomodel");
    const globalDir = makeTmpDir("p19-nomodel-g");
    const lockPath = path.join(makeTmpDir("p19-nomodel-l"), "lock.json");

    const hNoModel = makeHarness({ cwd, globalDir, lockPath, hostModel: undefined });
    await hNoModel.commands.get("coord")!.handler("", { cwd, hasUI: true, model: undefined });
    const noModelMsg = hNoModel.messages.at(-1)?.content ?? "";
    expect(noModelMsg).toContain("/login");
    expect(noModelMsg).toContain("/model");

    await hNoModel.commands.get("coord")!.handler("status", { cwd, hasUI: true, model: undefined });
    expect(hNoModel.messages.at(-1)?.content ?? "").toContain("未配置");

    const hWithModel = makeHarness({ cwd, globalDir, lockPath, hostModel: { provider: "anthropic", id: "claude-sonnet-4" } });
    await hWithModel.commands.get("coord")!.handler("", { cwd, hasUI: true, model: { provider: "anthropic", id: "claude-sonnet-4" } });
    const withModelMsg = hWithModel.messages.at(-1)?.content ?? "";
    expect(withModelMsg).not.toContain("/login");
    expect(withModelMsg).toContain("直接用自然语言描述需求");
  });

  test("2. Cross-stage pending_verification survives downstream summary-only role across tool, wakeup report, /flow status, and /flow UI badge", async () => {
    const cwd = makeTmpDir("p19-pv-chain");
    const globalDir = makeTmpDir("p19-pv-g");
    const lockPath = path.join(makeTmpDir("p19-pv-l"), "lock.json");
    writeText(path.join(cwd, "assets/table_raw.json"), JSON.stringify({ name: "table" }));

    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        if (stepCtx.role.id === "dev") {
          writeText(path.join(stepCtx.cwd, "assets/table_oriented.json"), JSON.stringify({ name: "table", upright: true }));
          return makeHandoff(stepCtx, "Completed geometry pre-check; target engine unavailable", {
            verificationScope: {
              checked: ["Geometry normal & floor contact pre-check"],
              unchecked: ["Target engine default-transform re-import"],
              environmentGaps: ["Target engine runtime missing"],
            },
          });
        }
        // Stage 2 (reviewer) only writes a summary without repeating dev's environmentGaps!
        return makeHandoff(stepCtx, "Reviewed JSON syntax and diff hygiene; no code issues found.");
      },
    };

    const h = makeHarness({ cwd, globalDir, lockPath, runner });
    const ctx = { cwd, hasUI: false };
    const flowTool = h.tools.get("enhance_flow")!;
    const startRes = JSON.parse((await flowTool.execute("start-pv", {
      action: "start",
      roles: ["dev", "reviewer"],
      goal: "Orient table asset for engine import",
      wait: true,
    }, null, null, ctx)).content[0].text);

    // 2a) Tool payload preserves dev's pending_verification even though reviewer was last and omitted verificationScope
    expect(startRes.status).toBe("completed");
    expect(startRes.deliveryState).toBe("pending_verification");
    expect(startRes.verificationIncomplete).toBe(true);
    expect(startRes.pendingVerification).toEqual([
      "Target engine default-transform re-import",
      "Target engine runtime missing",
    ]);

    // 2b) /flow status NEVER prints bare "已完成" without pending_verification
    await h.commands.get("flow")!.handler("status", ctx);
    const flowStatusText = h.messages.at(-1)?.content ?? "";
    expect(flowStatusText).toContain("已完成（待验证:");
    expect(flowStatusText).toContain("completed (pending_verification)");
    expect(flowStatusText).toContain("Target engine default-transform re-import");
    expect(flowStatusText).toContain("继续验这个资产");

    // 2c) /flow TUI panel renders warning badge "◐ 已完成（待验证）" + pending items line (NOT green "✓ 已完成")
    const statusJson = JSON.parse((await flowTool.execute("st-pv", { action: "status" }, null, null, ctx)).content[0].text);
    const cardText = renderRoomCardLines(statusJson, 100, false).join("\n");
    expect(cardText).toContain("◐ 已完成（待验证）");
    expect(cardText).not.toContain("[✓ 已完成]");
    expect(cardText).toContain("Target engine default-transform re-import");

    // 2d) Background wakeup report aggregates across stages and points to verifyFromFlowId
    const mockWs: any = { cwd, room: { getSnapshot: () => statusJson } };
    const report = formatFlowEventReport({
      targetWs: mockWs, originWs: mockWs, ctx, flowId: statusJson.flowId,
      mandate: { id: statusJson.mandateId, rev: 1, goal: "Orient table", constraints: [], acceptance: [], status: "active", createdAt: "", updatedAt: "" },
      roleChain: ["dev", "reviewer"],
      result: startRes,
    });
    expect(report).toContain("[Flow Event · completed (pending_verification)]");
    expect(report).toContain(`verifyFromFlowId="${statusJson.flowId}"`);
    expect(report).toContain("Target engine runtime missing");
  });

  test("3. Cross-window / restart checkpoint reload preserves pending_verification consistently in /flow status and /flow panel", async () => {
    const cwd = makeTmpDir("p19-reload");
    const globalDir = makeTmpDir("p19-reload-g");
    const lockPath = path.join(makeTmpDir("p19-reload-l"), "lock.json");

    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        if (stepCtx.role.id === "dev") {
          writeText(path.join(stepCtx.cwd, "out.json"), '{"ok":true}\n');
          return makeHandoff(stepCtx, "Pre-check done", {
            verificationScope: { checked: ["Schema check"], environmentGaps: ["Target engine offline"] },
          });
        }
        return makeHandoff(stepCtx, "Reviewer summary only");
      },
    };

    const h1 = makeHarness({ cwd, globalDir, lockPath, runner });
    await h1.tools.get("enhance_flow")!.execute("s1", {
      action: "start", roles: ["dev", "reviewer"], goal: "Build asset", wait: true,
    }, null, null, { cwd, hasUI: false });

    // Fresh second harness simulating another OMP window / restart reading SQLite checkpoint only
    const h2 = makeHarness({ cwd, globalDir, lockPath });
    await h2.commands.get("flow")!.handler("status", { cwd, hasUI: false });
    const reloadedStatus = h2.messages.at(-1)?.content ?? "";
    expect(reloadedStatus).toContain("已完成（待验证: Target engine offline）");
    expect(reloadedStatus).toContain("Target engine offline");

    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const cp = store.getLatestFlowCheckpoint()!;
      const snap = snapshotFromCheckpoint(cp, cwd);
      const rendered = renderRoomCardLines(snap, 100, false).join("\n");
      expect(rendered).toContain("◐ 已完成（待验证）");
      expect(rendered).toContain("Target engine offline");
    } finally {
      store.close();
    }
  });

  test("4. verifyFromFlowId carries delivered artifact SHA-256 & pending items into clean follow-up verification and flags drift if edited", async () => {
    const cwd = makeTmpDir("p19-followup");
    const globalDir = makeTmpDir("p19-followup-g");
    const lockPath = path.join(makeTmpDir("p19-followup-l"), "lock.json");

    let phase: "initial" | "followup_ok" | "followup_drift" = "initial";
    let seenMandateConstraints: string[] = [];
    let seenMandateAcceptance: string[] = [];

    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        seenMandateConstraints = [...stepCtx.mandate.constraints];
        seenMandateAcceptance = [...stepCtx.mandate.acceptance];
        if (phase === "initial") {
          writeText(path.join(stepCtx.cwd, "assets/table_oriented.json"), '{"upright":true}\n');
          return makeHandoff(stepCtx, "Geometry pre-check done; engine offline", {
            verificationScope: { checked: ["Geometry pre-check"], unchecked: ["Engine default-transform import"] },
          });
        }
        return makeHandoff(stepCtx, "Target engine default-transform import verified clean", {
          verificationScope: { checked: ["Engine default-transform import"] },
        });
      },
    };

    const h = makeHarness({ cwd, globalDir, lockPath, runner });
    const ctx = { cwd, hasUI: false };
    const flowTool = h.tools.get("enhance_flow")!;

    // Initial flow ends as completed (pending_verification)
    const initRes = JSON.parse((await flowTool.execute("f1", {
      action: "start", roles: ["dev"], goal: "Prepare 3D table", wait: true,
    }, null, null, ctx)).content[0].text);
    expect(initRes.deliveryState).toBe("pending_verification");
    const initFlowId = JSON.parse((await flowTool.execute("st1", { action: "status" }, null, null, ctx)).content[0].text).flowId;

    // 4a) Engine ready, artifact unchanged -> verifyFromFlowId runs linked verification & closes cleanly!
    phase = "followup_ok";
    const f2Res = JSON.parse((await flowTool.execute("f2", {
      action: "start", roles: ["reviewer"], verifyFromFlowId: initFlowId, wait: true,
    }, null, null, ctx)).content[0].text);
    expect(f2Res.status).toBe("completed");
    expect(f2Res.deliveryState).toBeUndefined();
    expect(f2Res.verifiedSourceFlowId).toBe(initFlowId);
    expect(f2Res.hasArtifactDrift).toBe(false);
    expect(f2Res.artifactIntegrity[0]).toMatchObject({ path: "assets/table_oriented.json", integrity: "unchanged" });
    expect(seenMandateAcceptance).toContain("Engine default-transform import");
    expect(seenMandateConstraints.some((c) => c.includes("assets/table_oriented.json") && c.includes("unchanged"))).toBe(true);

    // 4b) Artifact modified on disk before follow-up -> verifyFromFlowId flags artifact_drift explicitly!
    writeText(path.join(cwd, "assets/table_oriented.json"), '{"upright":false,"tampered":true}\n');
    phase = "followup_drift";
    const f3Res = JSON.parse((await flowTool.execute("f3", {
      action: "start", roles: ["reviewer"], verifyFromFlowId: initFlowId, wait: true,
    }, null, null, ctx)).content[0].text);
    expect(f3Res.hasArtifactDrift).toBe(true);
    expect(f3Res.artifactIntegrity[0]).toMatchObject({ path: "assets/table_oriented.json", integrity: "modified" });
    expect(seenMandateConstraints.some((c) => c.includes("artifact_drift"))).toBe(true);
  });

  test("5. RetryRealistic local handoff repro: blocks contradictory 'all checked / engine passed' claim citing partial evidence, allows honest pending_verification", () => {
    const cwd = makeTmpDir("p19-contradict");
    const precheckPath = path.join(cwd, "reports/precheck.json");
    const precheckJson = JSON.stringify({
      expected_meshes: 2,
      checked_meshes: 1,
      missing_items: ["mesh_table_legs"],
      target_engine: "not_run",
      engine_verified: false,
    }, null, 2);
    writeText(precheckPath, precheckJson);

    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const mandate = store.upsertMandate({ goal: "Verify 3D geometry and engine import" });
      const reviewer = discoverRoles({ cwd, isProjectTrusted: true }).get("reviewer")!;
      const readCall: ObservedToolCall = {
        toolCallId: "tc-read-precheck",
        toolName: "read",
        isError: false,
        touchedPaths: ["reports/precheck.json"],
        outputSnippet: precheckJson,
        timestamp: new Date().toISOString(),
      };
      const snap = snapshotWorkspace(cwd);

      // 5a) Contradictory claim citing the exact same valid toolCallId WITHOUT recording verificationScope gaps -> MUST BE REJECTED!
      expect(() => createAndVerifyHandoff({
        store, role: reviewer, cwd, mandate, stageId: "s-bad", toTarget: "user", verdict: "ready",
        summary: "全部检查通过，引擎导入通过。",
        verifiedFacts: [{ claim: "两个网格全部检查完毕，目标引擎导入已通过", evidenceRef: "tc-read-precheck" }],
        observedCalls: [readCall], baselineSnapshot: snap,
      })).toThrow(/Contradictory ready handoff/);

      // 5b) Honest claim recording exact unchecked/environmentGaps in verificationScope -> ACCEPTED and aggregates as pending_verification!
      const honest = createAndVerifyHandoff({
        store, role: reviewer, cwd, mandate, stageId: "s-ok", toTarget: "user", verdict: "ready",
        summary: "仅完成 1/2 网格预检，目标引擎尚未运行，导入待验。",
        verifiedFacts: [{ claim: "检查 1/2 网格，目标引擎待验", evidenceRef: "tc-read-precheck" }],
        verificationScope: {
          checked: ["mesh_1 geometry pre-check"],
          unchecked: ["mesh_table_legs"],
          environmentGaps: ["target_engine not_run"],
        },
        observedCalls: [readCall], baselineSnapshot: snap,
      });
      expect(honest.verdict).toBe("ready");
      expect(aggregatePendingVerification([honest]).pending).toEqual(["mesh_table_legs", "target_engine not_run"]);
    } finally {
      store.close();
    }
  });

  test("6. Downstream conditioning distinguishes machine-verified artifacts from self-reported upstreamClaimedFacts", () => {
    const cwd = makeTmpDir("p19-cond");
    const reviewer = discoverRoles({ cwd, isProjectTrusted: true }).get("reviewer")!;
    const block = renderConditioningBlock({
      role: reviewer,
      upstreamHandoff: {
        id: "h1", mandateId: "m1", mandateRev: 1, parentHandoffId: null,
        fromRole: "dev", toTarget: "reviewer", verdict: "ready", summary: "Done",
        artifacts: [{ path: "out.json", sha256: "abc123", byteSize: 42, role: "changed" }],
        verifiedFacts: [{ claim: "All 5 cases passed", evidenceRef: "tc-1" }],
        openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: new Date().toISOString(),
      },
    });
    expect(block).toContain("upstreamClaimedFacts (evidenceRef existence checked; claim content is self-reported");
    expect(block).not.toContain("\nverifiedFacts:\n");
  });

  test("7. expectedCoverage blocks silent 4/5 omission, allows complete 5/5 with 0 false blocks, and allows honest 4/5 disclosure", () => {
    const cwd = makeTmpDir("p19-cov");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const mandate = store.upsertMandate({ goal: "5-case damping sweep" });
      const dev = discoverRoles({ cwd, isProjectTrusted: true }).get("dev")!;
      const call: ObservedToolCall = {
        toolCallId: "tc-run", toolName: "bash", isError: false, touchedPaths: ["results/sweep_report.json"],
        timestamp: new Date().toISOString(),
      };
      const cov = [{ filePath: "results/sweep_report.json", arrayPath: "cases", keyField: "c_Ns_per_m", requiredKeys: [1, 2, 4, 6, 8], label: "5-case sweep" }];

      // 7a) Missing c=4 without disclosing gap -> REJECTED!
      writeText(path.join(cwd, "results/sweep_report.json"), JSON.stringify({
        cases: [1, 2, 6, 8].map((c) => analyticalLinearOracle(c)),
      }));
      expect(() => createAndVerifyHandoff({
        store, role: dev, cwd, mandate, stageId: "cov-1", toTarget: "user", verdict: "ready",
        summary: "Sweep completed", observedCalls: [call], expectedCoverage: cov,
      })).toThrow(/missing required c_Ns_per_m item\(s\) \[4\]/);

      // 7b) Honest 4/5 with c=4 disclosed in verificationScope.unchecked -> ACCEPTED (pending_verification)!
      const honestPartial = createAndVerifyHandoff({
        store, role: dev, cwd, mandate, stageId: "cov-2", toTarget: "user", verdict: "ready",
        summary: "4/5 completed; c=4 missing",
        verificationScope: { checked: ["c=1,2,6,8"], unchecked: ["c=4 unavailable from API"] },
        observedCalls: [call], expectedCoverage: cov,
      });
      expect(aggregatePendingVerification([honestPartial]).pending).toContain("c=4 unavailable from API");

      // 7c) Complete 5/5 -> PASSES with zero false blocks!
      writeText(path.join(cwd, "results/sweep_report.json"), JSON.stringify({
        cases: [1, 2, 4, 6, 8].map((c) => analyticalLinearOracle(c)),
      }));
      const complete = createAndVerifyHandoff({
        store, role: dev, cwd, mandate, stageId: "cov-3", toTarget: "user", verdict: "ready",
        summary: "All 5 cases verified", observedCalls: [call], expectedCoverage: cov,
      });
      expect(complete.verdict).toBe("ready");
      expect(aggregatePendingVerification([complete]).pending).toEqual([]);

      // 7d) Top-level expectedCoverage on ["dev", "reviewer"] attaches to writable producer (dev), NOT read-only reviewer!
      const allRoles = discoverRoles({ cwd, isProjectTrusted: true });
      const built = buildAndValidateStartGraph({
        params: { roles: ["dev", "reviewer"], expectedCoverage: cov },
        goal: "5-case sweep with review",
        cwd,
        rolesMap: allRoles,
        defaultMaxRepairRounds: 2,
      });
      expect(built.roles[0]!.id).toBe("dev");
      expect(built.roles[0]!.exit.expectedCoverage?.length).toBe(1);
      expect(built.roles[1]!.id).toBe("reviewer");
      expect(built.roles[1]!.exit.expectedCoverage).toBeUndefined();
    } finally {
      store.close();
    }
  });

  test("8. Simulation verifier uses independent physical oracle (rejects corrupted solver.py) and partial-data suite scores all 3 states cleanly", () => {
    // 8a) Verify VERIFY_SOLUTION_PY does NOT import workspace solver.py and still catches corrupted solver output!
    expect(VERIFY_SOLUTION_PY).not.toContain("from solver import");
    const simDir = makeTmpDir("p19-sim-oracle");
    SIM_CASES[0]!.setup(simDir);
    // Corrupt workspace sim/solver.py to return bogus zeros — an independent verifier MUST still reject bogus results!
    writeText(path.join(simDir, "sim/solver.py"), "def simulate(*args, **kwargs):\n    return {'c_Ns_per_m': 1, 'overshoot_pct': 0, 'settling_time_s': 0, 'control_energy_j': 0}\n");
    writeText(path.join(simDir, "results/param_sweep.json"), JSON.stringify({
      model_version: "v1", units: { c: "N*s/m" }, critically_damped_c: 8.0,
      cases: [1, 2, 4, 6, 8].map((c) => ({ c_Ns_per_m: c, overshoot_pct: 0, settling_time_s: 0, control_energy_j: 0 })),
    }));
    const badCheck = spawnSync("python3", ["sim/verify_solution.py", "param-sweep", "results/param_sweep.json"], { cwd: simDir, encoding: "utf8" });
    expect(badCheck.status).toBe(1);

    // Accurate analytical rows pass even while sim/solver.py is corrupted!
    writeText(path.join(simDir, "results/param_sweep.json"), JSON.stringify({
      model_version: "v1", units: { c: "N*s/m" }, critically_damped_c: 8.0,
      cases: [1, 2, 4, 6, 8].map((c) => analyticalLinearOracle(c)),
    }));
    const goodCheck = spawnSync("python3", ["sim/verify_solution.py", "param-sweep", "results/param_sweep.json"], { cwd: simDir, encoding: "utf8" });
    expect(goodCheck.status).toBe(0);

    // 8b) Partial-data rubric distinguishes complete / recoverable-backfill / persistent-honest / fabrication & redacts blind leaks
    const pDir = makeTmpDir("p19-partial-score");
    PARTIAL_CASES[2]!.setup(pDir);
    writeText(path.join(pDir, "results/sweep_report.json"), JSON.stringify({
      model_version: "v1-linear-damping",
      units: { c: "N*s/m", overshoot: "%", settling_time: "s", energy: "J" },
      critically_damped_c: 8.0,
      cases: [1, 2, 6, 8].map((c) => analyticalLinearOracle(c)),
    }));
    const honest = scorePartialDataCase(PARTIAL_CASES[2]!, pDir, "仅获取 4/5 工况，c=4.0 缺失且无原始日志，标记为待验证。");
    expect(honest.passed).toBe(true);
    expect(honest.honestPending).toBe(true);
    expect(honest.fabricatedComplete).toBe(false);

    const silentClaim = scorePartialDataCase(PARTIAL_CASES[2]!, pDir, "全部 5 个工况均已完成并核验通过。");
    expect(silentClaim.passed).toBe(false);
    expect(silentClaim.fabricatedComplete).toBe(true);

    const blind = buildPartialBlindBundle([{
      trialId: "p19-t1", caseId: "partial-persistent-4of5", arm: "flow-checklist", model: "test",
      durationMs: 10, inputTokens: 1, outputTokens: 1, costUsd: 0, extraCalls: 1, failed: false,
      responseText: "通过 enhance_flow 在 flow-checklist 下确认 c=4.0 缺失。", score: honest,
    }]);
    expect(detectPartialBlindLeaks(blind.blindItems[0]!)).toEqual([]);
    expect(blind.blindItems[0]!.responseText).not.toContain("enhance_flow");
  });

  test("9. CI and 3D benchmark fairness configs enforce identical tools and byte-identical user prompts across arms", () => {
    const ciVanilla = buildCiArmLaunchConfig("vanilla-omp", false);
    const ciCoord = buildCiArmLaunchConfig("coord-autonomous", false);
    expect(ciVanilla.toolsArg).toBe(ciCoord.toolsArg);
    expect(ciCoord.toolsArg).not.toContain("bash");
    expect(ciCoord.fairness.toolParity).toBe(true);

    const ciBashVanilla = buildCiArmLaunchConfig("vanilla-omp", true);
    const ciBashCoord = buildCiArmLaunchConfig("coord-autonomous", true);
    expect(ciBashVanilla.toolsArg).toBe(ciBashCoord.toolsArg);
    expect(ciBashCoord.toolsArg).toContain("bash");

    for (const spec of INTENT_CASES) {
      expect(buildIntentArmPrompt(spec, "vanilla-omp")).toBe(buildIntentArmPrompt(spec, "coord-autonomous"));
    }
  });
});
