import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FlowRoomManager, type FlowRoomSnapshot } from "../../src/flow/state.ts";
import { discoverRoles, scaffoldRoleFile, cloneRoleSpec, deleteCustomRole, resetRoleOverride, saveRoleSpec } from "../../src/roles/loader.ts";
import { bindRoleWrite, writeRole } from "../../src/roles/role-write.ts";
import { openFlowRoomOverlay, type FlowMonitorTarget } from "../../src/ui/flow-room.ts";
import { openRoleStudioHome } from "../../src/ui/role-studio.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const BUILTIN_ROLES_DIR = path.join(REPO_ROOT, "roles");

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");

const ansiTheme = {
  fg: (_color: string, text: string) => `\x1b[36m${text}\x1b[39m`,
  bg: (_color: string, text: string) => `\x1b[44m${text}\x1b[49m`,
  style: (_kind: string, text: string) => `\x1b[1m${text}\x1b[22m`,
};

function assertExactFrameWidth(lines: readonly string[], width: number, label: string): void {
  expect(lines.length).toBeGreaterThan(0);
  for (let i = 0; i < lines.length; i++) {
    const actual = Bun.stringWidth(lines[i]!);
    if (actual !== width) {
      throw new Error(`[${label}] line ${i} width ${actual} !== expected ${width}: ${JSON.stringify(stripAnsi(lines[i]!))}`);
    }
  }
}

describe("Wave 4: TUI narrow-screen / CJK width invariants, interactive controls, and release manifest hygiene", () => {
  test("/flow overlay preserves exact box width across narrow-to-wide terminals (30..120), CJK content, all tabs, search, help, and detail un-truncation", async () => {
    const cwd = makeTmp("w4-flow-tui-");
    const now = Date.now();
    const tStart = new Date(now - 120_000).toISOString();
    const tNow = new Date(now - 5_000).toISOString();
    const longCjkQuestion = "请确认退款金额正好等于零时应当直接抛出业务校验错误并在网关层返回状态码四百，还是作为幂等空操作记录审计日志后放行？请同时明确是否保留旧版本兼容接口。";

    const waitingSnap: FlowRoomSnapshot = {
      flowId: "flw-cjk-wait",
      mandateId: "m-cjk-1",
      goal: "修复多币种退款负数与零值边界校验并补全独立测试与架构文档核对",
      cwd,
      roleChain: ["worker", "reviewer"],
      status: "waiting_input",
      startedAt: tStart,
      endedAt: null,
      updatedAt: tNow,
      activeStageId: "stg-w1",
      reason: longCjkQuestion,
      entries: [
        { id: "e-goal", side: "right", speaker: "你", badge: "目标", tone: "success", text: "修复多币种退款负数与零值边界校验", timestamp: tStart },
        { id: "e-q", side: "left", speaker: "worker", badge: "待确认", tone: "warning", text: longCjkQuestion, timestamp: tNow },
      ],
      stages: [
        {
          stageId: "stg-w1",
          roleId: "worker",
          roleName: "通用执行专员",
          round: 0,
          modelLabel: "lab/primary",
          status: "needs_input",
          startedAt: tStart,
          endedAt: tNow,
          activeTool: null,
          calls: [
            { toolCallId: "tc-1", toolName: "read", summary: "read src/services/refund-validator-超长中文路径测试.ts", isError: false, touchedPaths: ["src/services/refund-validator.ts"], timestamp: tStart },
          ],
          assistantText: "",
          envelope: {
            id: "env-w1",
            mandateId: "m-cjk-1",
            mandateRev: 1,
            parentHandoffId: null,
            fromRole: "worker",
            toTarget: "user",
            verdict: "needs_input",
            summary: "发现零值退款在订单服务与支付回调两处语义不一致，需人工拍板后继续落盘。",
            artifacts: [],
            verifiedFacts: [],
            openRisks: ["历史幂等重放调用方可能依赖零值静默成功"],
            questionsForUser: [longCjkQuestion],
            escalationTarget: "user",
            feedbackForUpstream: null,
            observedUsage: { inputTokens: 2400, outputTokens: 510, costUsd: 0.021 },
            createdAt: tNow,
          },
          notes: [],
        },
      ],
    };

    const historySnap: FlowRoomSnapshot = {
      flowId: "flw-hist-cjk",
      mandateId: "m-hist-1",
      goal: "往期权限边界与状态机收口归档记录",
      cwd,
      roleChain: ["reviewer"],
      status: "completed",
      startedAt: tStart,
      endedAt: tNow,
      updatedAt: tStart,
      activeStageId: null,
      entries: [],
      stages: [],
    };

    const room = new FlowRoomManager(undefined, undefined, cwd);
    cleanup.push(() => room.dispose());

    let resumeCalled = 0;
    let cancelCalled = 0;
    let closedByQ = false;

    const target: FlowMonitorTarget = {
      cwd,
      room,
      getSnapshot: () => waitingSnap,
      listSnapshots: () => [waitingSnap, historySnap],
      resumeFlow: async () => { resumeCalled += 1; return { resumed: true }; },
      cancelFlowById: () => { cancelCalled += 1; return { cancelled: true }; },
    };

    const widths = [30, 44, 60, 80, 120];
    await openFlowRoomOverlay({
      targets: [target],
      ctx: {
        cwd,
        ui: {
          async custom(factory: any) {
            const comp = factory({ requestRender() {}, terminal: { rows: 28 } }, ansiTheme, null, () => { closedByQ = true; });
            try {
              // 1:Current across all widths
              for (const w of widths) assertExactFrameWidth(comp.render(w), w, `tab1-w${w}`);
              // 2:Activity across all widths
              comp.handleInput("2");
              for (const w of widths) assertExactFrameWidth(comp.render(w), w, `tab2-w${w}`);
              // 3:History + search mode across all widths
              comp.handleInput("3");
              for (const w of widths) assertExactFrameWidth(comp.render(w), w, `tab3-w${w}`);
              comp.handleInput("/");
              comp.handleInput("权");
              comp.handleInput("限");
              for (const w of widths) assertExactFrameWidth(comp.render(w), w, `search-w${w}`);
              comp.handleInput("\x1b"); // exit search
              comp.handleInput("\x1b"); // back to tab1

              // Help overlay (?) across all widths
              comp.handleInput("?");
              for (const w of widths) assertExactFrameWidth(comp.render(w), w, `help-w${w}`);
              comp.handleInput("\x1b"); // close help

              // Enter detail view on waiting_input task -> verify un-truncated full CJK question!
              comp.handleInput("\r");
              for (const w of widths) assertExactFrameWidth(comp.render(w), w, `detail-overview-w${w}`);
              const detailJoined = stripAnsi(comp.render(80).join(""));
              expect(detailJoined).toContain("请确认退款金额正好等于零时应当直接抛出业务校验错误");
              expect(detailJoined).toContain("是否保留旧版本兼容接口");

              // Detail tabs 2 (timeline) and 3 (trail) across narrow + wide
              comp.handleInput("2");
              for (const w of [44, 80, 120]) assertExactFrameWidth(comp.render(w), w, `detail-timeline-w${w}`);
              comp.handleInput("3");
              for (const w of [44, 80, 120]) assertExactFrameWidth(comp.render(w), w, `detail-trail-w${w}`);

              // Pressing 'r' on a waiting_input human-approval Flow MUST NOT bypass human approval
              comp.handleInput("r");
              expect(resumeCalled).toBe(0);

              // Ctrl+X opens cancel confirmation -> Esc aborts safely (default reject!)
              comp.handleInput("\x18");
              for (const w of [44, 80]) assertExactFrameWidth(comp.render(w), w, `cancel-confirm-w${w}`);
              comp.handleInput("\x1b");
              expect(cancelCalled).toBe(0);

              // Return to list and press 'q' -> closes panel without stopping/cancelling task
              comp.handleInput("\x1b");
              comp.handleInput("q");
              expect(closedByQ).toBe(true);
              expect(cancelCalled).toBe(0);
            } finally {
              comp.dispose();
            }
          },
        },
      },
    });
  });

  test("/flow overlay interactive pause (p) on running Flow and resume (r) on interrupted Flow trigger callbacks cleanly", async () => {
    const cwd = makeTmp("w4-flow-ctrl-");
    const t = new Date().toISOString();
    let mode: "running" | "interrupted" = "running";
    let pausedIds: string[] = [];
    let resumedIds: string[] = [];

    const snap = (): FlowRoomSnapshot => ({
      flowId: "flw-ctrl-1",
      mandateId: "m-ctrl-1",
      goal: "验证快捷键暂停与续跑控制",
      cwd,
      roleChain: ["worker"],
      status: mode,
      startedAt: t,
      endedAt: mode === "interrupted" ? t : null,
      updatedAt: t,
      activeStageId: mode === "running" ? "stg-1" : null,
      entries: [],
      stages: [],
    });

    const room = new FlowRoomManager(undefined, undefined, cwd);
    cleanup.push(() => room.dispose());

    const target: FlowMonitorTarget = {
      cwd,
      room,
      getSnapshot: snap,
      listSnapshots: () => [snap()],
      pauseActive: async (_ctx, flowId) => {
        pausedIds.push(flowId);
        mode = "interrupted";
        return { paused: true };
      },
      resumeFlow: async (_ctx, flowId) => {
        resumedIds.push(flowId);
        mode = "running";
        return { resumed: true };
      },
    };

    await openFlowRoomOverlay({
      targets: [target],
      ctx: {
        cwd,
        ui: {
          async custom(factory: any) {
            const comp = factory({ requestRender() {}, terminal: { rows: 24 } }, ansiTheme, null, () => {});
            try {
              comp.render(80);
              comp.handleInput("p");
              await new Promise((r) => setTimeout(r, 20));
              expect(pausedIds).toEqual(["flw-ctrl-1"]);

              comp.render(80);
              comp.handleInput("r");
              await new Promise((r) => setTimeout(r, 20));
              expect(resumedIds).toEqual(["flw-ctrl-1"]);
            } finally {
              comp.dispose?.();
            }
          },
        },
      },
    });
  });

  test("/role Studio overlay preserves exact frame width across narrow-to-wide terminals (44, 60, 80, 110) and help toggle", async () => {
    const cwd = makeTmp("w4-role-tui-");
    const globalRolesDir = makeTmp("w4-global-roles-");
    const rolesMap = discoverRoles({ cwd, globalRolesDir, builtinRolesDir: BUILTIN_ROLES_DIR });

    let exited = false;
    await openRoleStudioHome({
      cwd,
      globalRolesDir,
      builtinRolesDir: BUILTIN_ROLES_DIR,
      pi: {},
      writes: {
        scaffoldRoleFile,
        cloneRoleSpec,
        deleteCustomRole,
        resetRoleOverride,
        saveRoleSpec,
        bindRoleWrite,
        saveYaml: (id, dir, scope, yaml, guard) => writeRole(id, dir, yaml, { scope, guard }),
      },
      getRoles: () => rolesMap,
      refreshRoles: () => rolesMap,
      getActiveRoleId: () => "coordinator",
      activateRole: async () => {},
      ctx: {
        cwd,
        ui: {
          async custom(factory: any) {
            const comp = factory({ requestRender() {}, terminal: { rows: 28 } }, ansiTheme, null, () => { exited = true; });
            try {
              for (const w of [44, 60, 80, 110]) {
                assertExactFrameWidth(comp.render(w), w, `role-studio-home-w${w}`);
              }
              comp.handleInput("j");
              for (const w of [44, 80]) {
                assertExactFrameWidth(comp.render(w), w, `role-studio-next-w${w}`);
              }
              comp.handleInput("?");
              for (const w of [44, 60, 80, 110]) {
                assertExactFrameWidth(comp.render(w), w, `role-studio-help-w${w}`);
              }
              comp.handleInput("\x1b"); // close help
              comp.handleInput("q"); // close studio
              expect(exited).toBe(true);
            } finally {
              comp.dispose?.();
            }
          },
        },
      },
    });
  });

  test("release manifest (package.json) and README.md are internally consistent for Day-1 install", () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      omp?: { extensions?: string[]; settings?: Record<string, unknown> };
      files?: string[];
      scripts?: Record<string, string>;
    };
    expect(pkg.omp?.extensions).toEqual(["./src/entry.ts"]);
    expect(pkg.files).toEqual(expect.arrayContaining(["src", "roles", "skills", "README.md", "docs/development.md"]));
    expect(pkg.scripts?.["check:e2e"]).toBe("bun run scripts/verify-release-gate.ts");

    const readme = readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
    const firstParagraph = readme.split("\n").slice(0, 5).join("\n");
    expect(firstParagraph).not.toContain("窗口里协调多个项目");
    expect(readme).toContain("bun run check:e2e");
  });
});
