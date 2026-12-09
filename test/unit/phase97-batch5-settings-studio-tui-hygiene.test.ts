import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDirectResumableStatus, isPreviewResumableStatus } from "../../src/core/flow-recovery.ts";
import { isRoleReadOnly } from "../../src/core/policy.ts";
import { loadEnhanceSettingsWithSources } from "../../src/core/settings.ts";
import { MAX_FLOW_TOOL_RESULT_CHARS, serializeFlowToolPayload } from "../../src/omp/flow-payload.ts";
import { discoverRoles, saveRoleSpec } from "../../src/roles/loader.ts";
import { bindRoleWrite, writeRole } from "../../src/roles/role-write.ts";
import { FlowActionDrawer } from "../../src/ui/flow-action-drawer.ts";
import { renderRoomCardLines } from "../../src/ui/flow-cards.ts";
import { canResumeInOverlay } from "../../src/ui/flow-room-controls.ts";
import { editYaml, roleDraft } from "../../src/ui/role-draft.ts";
import { openRoleEditor, type RoleStudioDeps } from "../../src/ui/role-studio.ts";
import type { FlowRoomSnapshot } from "../../src/flow/state.ts";
import type { FlowTaskEntry } from "../../src/ui/flow-graph-view.ts";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("phase97 Batch 5: settings convergence, Role Studio, /flow TUI & payload ceiling", () => {
  test("global rigor supersedes stale deprecated lockfile keys while project overrides still win", () => {
    const dir = makeTmp("omp-p97-settings-");
    const lockPath = path.join(dir, "omp-plugins.lock.json");
    writeFileSync(
      lockPath,
      JSON.stringify({
        settings: {
          "omp-enhance": {
            rigor: "strict",
            soloBlindCritiqueMode: "off",
            flowMaxRepairRounds: 1,
            supervisorInitialDelaySec: 45,
            escalateToBrainAfterFailures: 2,
          },
        },
      }),
      "utf8",
    );

    const warnings: string[] = [];
    const globalLoaded = loadEnhanceSettingsWithSources({
      cwd: dir,
      pluginLockPath: lockPath,
      isProjectTrusted: true,
      onWarning: (w) => warnings.push(w),
    });
    expect(globalLoaded.settings.rigor).toBe("strict");
    expect(globalLoaded.settings.soloBlindCritiqueMode).toBe("always");
    expect(globalLoaded.settings.flowMaxRepairRounds).toBe(3);
    expect(globalLoaded.settings.supervisorInitialDelaySec).toBe(20);
    expect(globalLoaded.settings.escalateToBrainAfterFailures).toBe(1);
    expect(warnings.some((w) => w.includes("superseded by rigor"))).toBe(true);

    // Project override still wins explicitly over project rigor.
    mkdirSync(path.join(dir, ".omp"), { recursive: true });
    writeFileSync(
      path.join(dir, ".omp", "plugin-overrides.json"),
      JSON.stringify({ settings: { "omp-enhance": { rigor: "fast", flowMaxRepairRounds: 5 } } }),
      "utf8",
    );
    const projLoaded = loadEnhanceSettingsWithSources({ cwd: dir, pluginLockPath: lockPath, isProjectTrusted: true });
    expect(projLoaded.settings.rigor).toBe("fast");
    expect(projLoaded.settings.flowMaxRepairRounds).toBe(5);
    expect(projLoaded.settings.soloBlindCritiqueMode).toBe("auto");
  });

  test("writeRole rejects contradictory permissions/exit contracts before writing to disk", () => {
    const dir = makeTmp("omp-p97-rolewrite-");
    const targetDir = path.join(dir, "roles");
    expect(() =>
      saveRoleSpec(
        {
          id: "bad-writer",
          name: "Bad Writer",
          description: "Contradictory",
          stance: "Try to write",
          method: ["write"],
          permissions: { writable: [], protected: ["**"], tools: ["read"] },
          exit: { requireToolEvidence: false, criteria: ["done"], requiredArtifacts: ["dist/report.md"], requireTestExecution: true },
        },
        targetDir,
      ),
    ).toThrow(/无法满足出口契约/);
    expect(existsSync(path.join(targetDir, "bad-writer.yaml"))).toBe(false);
  });

  test("Role Studio preset toggle clears read-only capabilities when switching to writable, and editYaml guards missing ui.editor", async () => {
    const dir = makeTmp("omp-p97-studio-");
    const globalRolesDir = path.join(dir, "global-roles");
    const notices: string[] = [];
    let roles = discoverRoles({ cwd: dir, globalRolesDir });
    const planner = roles.get("planner")!;
    expect(isRoleReadOnly(planner)).toBe(true);

    const selectQueue = [
      `权限边界预设: 工作区只读 (readonly)`,
      "writable (允许修改工作区文件)",
      "返回",
    ];
    const deps: RoleStudioDeps = {
      cwd: dir,
      globalRolesDir,
      pi: {},
      ctx: {
        ui: {
          select: async (_title: string, opts: string[]) => {
            const want = selectQueue.shift();
            if (!want) return "返回";
            return opts.find((o) => o === want || o.startsWith(want.slice(0, 6))) ?? "返回";
          },
          notify: (msg: string) => notices.push(msg),
        },
      },
      isProjectTrusted: true,
      getRoles: () => roles,
      refreshRoles: () => { roles = discoverRoles({ cwd: dir, globalRolesDir }); return roles; },
      getActiveRoleId: () => null,
      activateRole: async () => {},
      writes: {
        bindRoleWrite,
        saveYaml: (id, targetDir, scope, yaml, guard) => writeRole(id, targetDir, yaml, { globalRolesDir, scope, guard }),
        saveRoleSpec,
        scaffoldRoleFile: () => { throw new Error("unused"); },
        cloneRoleSpec: () => { throw new Error("unused"); },
        deleteCustomRole: () => [],
        resetRoleOverride: () => false,
      },
    };

    await openRoleEditor("planner", deps, "global");
    const updated = roles.get("planner")!;
    expect(isRoleReadOnly(updated)).toBe(false);

    // editYaml without ui.editor must notify cleanly instead of throwing TypeError.
    const session = roleDraft(deps, updated, "global");
    await editYaml(deps, session);
    expect(notices.some((n) => n.includes("内置编辑器"))).toBe(true);
  });

  test("FlowActionDrawer allows pause across running ticks, skips menu flicker, stops terminal log polls, and bounds narrow height", async () => {
    let rev = 1;
    let status: FlowRoomSnapshot["status"] = "running";
    let getActionsCalls = 0;
    let pauseRan = 0;
    let logReads = 0;

    const makeItem = (): FlowTaskEntry => ({
      key: "task-1",
      kind: "task",
      cwd: "/tmp/proj",
      projectLabel: "proj",
      isCurrentProject: true,
      pendingItems: [],
      snap: {
        flowId: "flow-1",
        goal: "Build feature",
        roleChain: ["worker"],
        status,
        viewRevision: rev,
        startedAt: "2026-12-09T00:00:00.000Z",
        endedAt: null,
        activeStageId: "s1",
        entries: [],
        stages: [],
      },
    });

    const drawer = new FlowActionDrawer({
      kb: undefined,
      current: () => makeItem(),
      redraw: () => {},
      invalidate: () => {},
      quit: () => {},
      getActions: async () => {
        getActionsCalls += 1;
        return {
          lines: ["Build feature"],
          actions: [
            { id: "pause", label: "暂停运行中任务", detail: "pause detail", kind: "write", run: async () => { pauseRan += 1; return "paused"; } },
            { id: "log", label: "查看日志", detail: "log detail", kind: "log", run: async () => { logReads += 1; return "log line"; } },
          ],
        };
      },
    });

    drawer.open(makeItem());
    await Bun.sleep(10);
    expect(getActionsCalls).toBe(1);

    // Benign tick while still running must NOT reload menu into loading flash.
    rev = 2;
    drawer.tick();
    await Bun.sleep(10);
    expect(getActionsCalls).toBe(1);

    // Enter confirm for pause, bump revision again, confirm yes -> pause still executes!
    drawer.handle("\r");
    rev = 3;
    drawer.handle("y");
    await Bun.sleep(10);
    expect(pauseRan).toBe(1);

    // Narrow screen render must respect vertical height budget cleanly.
    const narrowLines = drawer.render(26, (_c, t) => t, 12);
    expect(narrowLines.length).toBeLessThanOrEqual(16);

    // Terminal flow log view must NOT re-poll on tick().
    status = "completed";
    rev = 4;
    drawer.open(makeItem());
    await Bun.sleep(10);
    drawer.handle("\x1b[B"); // down to log
    drawer.handle("\r"); // open log
    await Bun.sleep(10);
    expect(logReads).toBe(1);
    drawer.tick();
    await Bun.sleep(10);
    expect(logReads).toBe(1);
  });

  test("blockedOrigin governs resumability consistently and renderRoomCardLines wraps long content", () => {
    expect(isDirectResumableStatus("blocked", "rejected_max_rounds")).toBe(false);
    expect(isDirectResumableStatus("blocked", "stagnated")).toBe(false);
    expect(isDirectResumableStatus("blocked", "blocked")).toBe(true);
    expect(isPreviewResumableStatus("blocked", "rejected_max_rounds")).toBe(false);

    const mockTarget: any = { resumeFlow: async () => ({ resumed: true }) };
    const nonResumableSnap: FlowRoomSnapshot = {
      flowId: "f-nr",
      goal: "Goal",
      roleChain: ["worker"],
      status: "blocked",
      blockedOrigin: "rejected_max_rounds",
      startedAt: null,
      endedAt: null,
      activeStageId: null,
      entries: [],
      stages: [
        {
          stageId: "s1",
          roleId: "worker",
          roleName: "Worker",
          round: 0,
          status: "needs_input",
          modelLabel: "m",
          startedAt: "2026-12-09T00:00:00.000Z",
          endedAt: "2026-12-09T00:01:00.000Z",
          activeTool: null,
          calls: [{
            toolCallId: "tc1",
            toolName: "bash",
            isError: false,
            summary: "very long command summary token_alpha token_beta token_gamma token_delta_end_marker",
            touchedPaths: [],
            timestamp: "2026-12-09T00:00:10.000Z",
          }],
          assistantText: "",
          envelope: {
            id: "h1",
            mandateId: "m1",
            mandateRev: 1,
            parentHandoffId: null,
            fromRole: "worker",
            toTarget: "user",
            verdict: "needs_input",
            summary: "Need choice",
            artifacts: [],
            verifiedFacts: [],
            openRisks: [],
            questionsForUser: ["Please decide between architecture_option_one and architecture_option_two_tail_marker"],
            feedbackForUpstream: null,
            observedUsage: null,
            createdAt: "2026-12-09T00:01:00.000Z",
          },
          notes: [],
        },
      ],
    };
    expect(canResumeInOverlay(mockTarget, nonResumableSnap)).toBe(false);
    expect(canResumeInOverlay(mockTarget, { ...nonResumableSnap, blockedOrigin: "blocked" })).toBe(true);

    const cardLines = renderRoomCardLines(nonResumableSnap, 48, true);
    const bodyText = cardLines
      .slice(1, -1)
      .map((l) => l.replace(/^│\s?|\s?│$/g, "").trimEnd())
      .join("");
    expect(bodyText).toContain("token_delta_end_marker");
    expect(bodyText).toContain("architecture_option_two_tail_marker");
  });

  test("serializeFlowToolPayload strictly enforces 32KB L1 ceiling even with huge waitingNodes and pendingVerification", () => {
    const huge = {
      flowId: "flow-huge",
      status: "waiting_input",
      goal: "G".repeat(5_000),
      reason: "R".repeat(10_000),
      waitingNodes: Array.from({ length: 50 }, (_, i) => ({
        nodeId: `n${i}`,
        questions: ["Q".repeat(2_000)],
        options: ["O".repeat(500)],
      })),
      pendingVerification: Array.from({ length: 100 }, (_, i) => `pending-${i}-` + "P".repeat(500)),
      failedVerificationChecks: Array.from({ length: 100 }, (_, i) => `failed-${i}-` + "F".repeat(500)),
    };
    const serialized = serializeFlowToolPayload(huge);
    expect(serialized.length).toBeLessThanOrEqual(MAX_FLOW_TOOL_RESULT_CHARS);
    const parsed = JSON.parse(serialized);
    expect(parsed.flowId).toBe("flow-huge");
    expect(parsed.payloadTruncated).toBe(true);
  });
});
