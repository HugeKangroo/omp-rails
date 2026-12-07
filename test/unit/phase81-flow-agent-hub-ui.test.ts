import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EnhanceStore } from "../../src/core/store.ts";
import { FlowRoomManager, type FlowRoomSnapshot } from "../../src/flow/state.ts";
import { formatFlowEventReport } from "../../src/omp/hub-helpers.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { formatLocalClock } from "../../src/ui/flow-formatters.ts";
import { openFlowRoomOverlay, type FlowMonitorTarget } from "../../src/ui/flow-room.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function makeDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const ansiTheme = {
  fg: (color: string, text: string) => `\x1b[36m${text}\x1b[39m`,
  bg: (_color: string, text: string) => `\x1b[44m${text}\x1b[49m`,
  style: (_kind: string, text: string) => `\x1b[1m${text}\x1b[22m`,
};

test("Phase 81: /flow Agent-Hub 3-tab views (1:Current, 2:Activity, 3:History), timestamps, T-junction borders, theme styling, and zero patch clutter", async () => {
  const cwdA = makeDir("p81-projA-");
  const now = Date.now();
  const tStart = new Date(now - 95_000).toISOString();
  const tCall1 = new Date(now - 60_000).toISOString();
  const tCall2 = new Date(now - 12_000).toISOString();
  const tOld = new Date(now - 350_000).toISOString();

  const runningSnap: FlowRoomSnapshot = {
    flowId: "flw-run-1",
    mandateId: "m-run-1",
    goal: "修复权限内核与热会话池",
    cwd: cwdA,
    roleChain: ["worker"],
    status: "running",
    startedAt: tStart,
    endedAt: null,
    updatedAt: tCall2,
    activeStageId: "stg-1",
    entries: [
      { id: "e1", side: "right", speaker: "你", badge: "目标", tone: "success", text: "修复权限内核与热会话池", timestamp: tStart },
    ],
    stages: [
      {
        stageId: "stg-1", roleId: "worker", roleName: "通用执行专员", round: 0, modelLabel: "sonnet", status: "running",
        startedAt: tStart, endedAt: null, activeTool: "edit src/omp/session-pool.ts",
        calls: [
          { toolCallId: "tc-1", toolName: "read", summary: "read src/core/authority.ts", isError: false, touchedPaths: ["src/core/authority.ts"], timestamp: tCall1 },
          { toolCallId: "tc-2", toolName: "bash", summary: "bash bun test phase78", isError: false, touchedPaths: [], timestamp: tCall2 },
        ],
        assistantText: "", envelope: {
          id: "h-run", mandateId: "m-run-1", mandateRev: 1, parentHandoffId: null, fromRole: "worker", toTarget: "user",
          verdict: "ready", summary: "执行中", artifacts: [], verifiedFacts: [], openRisks: [],
          questionsForUser: [], feedbackForUpstream: null,
          observedUsage: { inputTokens: 1200, outputTokens: 300, costUsd: 0.015 }, createdAt: tCall2,
        }, notes: [],
      },
    ],
  };

  const historySnap: FlowRoomSnapshot = {
    flowId: "flw-hist-1",
    mandateId: "m-hist-1",
    goal: "往期权限收口归档任务",
    cwd: cwdA,
    roleChain: ["worker"],
    status: "completed",
    startedAt: tOld,
    endedAt: tOld,
    updatedAt: tOld,
    activeStageId: null,
    entries: [],
    stages: [],
  };

  const roomA = new FlowRoomManager(undefined, undefined, cwdA);
  cleanup.push(() => { roomA.dispose(); });

  const targets: FlowMonitorTarget[] = [
    { cwd: cwdA, room: roomA, getSnapshot: () => runningSnap, listSnapshots: () => [runningSnap, historySnap] },
  ];

  let currentWide = "", activityWide = "", historyWide = "", detailTimelineWide = "", styledLineCount = 0;
  const widthChecks: number[] = [24, 32, 72, 78, 88, 110, 144];

  await openFlowRoomOverlay({
    targets,
    ctx: {
      cwd: cwdA,
      ui: {
        async custom(factory: any) {
          const plainComp = factory({ requestRender() {}, terminal: { rows: 30 } }, {}, null, () => {});
          const styledComp = factory({ requestRender() {}, terminal: { rows: 30 } }, ansiTheme, null, () => {});
          try {
            for (const w of widthChecks) {
              const lines: string[] = plainComp.render(w);
              for (const l of lines) expect(Bun.stringWidth(l)).toBe(w);
              const styledLines: string[] = styledComp.render(w);
              for (const l of styledLines) expect(Bun.stringWidth(l)).toBe(w);
            }
            styledLineCount = styledComp.render(110).filter((l: string) => l.includes("\x1b[")).length;
            currentWide = plainComp.render(116).join("\n");

            // Switch to 2:Activity (current task live feed)
            plainComp.handleInput("2");
            for (const w of [72, 116]) {
              for (const l of plainComp.render(w)) expect(Bun.stringWidth(l)).toBe(w);
            }
            activityWide = plainComp.render(116).join("\n");

            // Switch to 3:History (archived flows separated from 1:Current!)
            plainComp.handleInput("3");
            historyWide = plainComp.render(116).join("\n");

            // Back to 2:Activity -> Enter jumps directly into the task's detail timeline tab!
            plainComp.handleInput("2");
            plainComp.handleInput("\r");
            detailTimelineWide = plainComp.render(116).join("\n");

            // Esc returns to list (activity), second Esc returns to 1:Current!
            plainComp.handleInput("\x1b");
            expect(plainComp.render(116).join("\n")).toContain("[2 动态");
            plainComp.handleInput("\x1b");
            expect(plainComp.render(116).join("\n")).toContain("[1 当前]");
          } finally {
            plainComp.dispose();
            styledComp.dispose();
          }
        },
      },
    },
  });

  // Styled theme actually applies ANSI color/bold/bg hierarchy while keeping exact visual widths!
  expect(styledLineCount).toBeGreaterThan(10);

  // 1:Current focuses strictly on current active task + specialists (never cluttered by archived history!)
  expect(currentWide).toContain("Flow · ");
  expect(currentWide).toContain("[1 当前]");
  expect(currentWide).toContain("2 动态");
  expect(currentWide).toContain("3 历史(1)");
  expect(currentWide).toContain("┬");
  expect(currentWide).toContain("┴");
  expect(currentWide).toContain("edit src/omp/session-pool.ts");
  expect(currentWide).toContain("当前正在");
  expect(currentWide).toContain(formatLocalClock(tCall2));
  expect(currentWide).toContain("$0.015");
  expect(currentWide).not.toContain("往期权限收口归档任务");
  expect(currentWide).not.toContain("不会中断任务");
  expect(currentWide).not.toContain("回主聊天框");
  expect(currentWide).not.toContain("如何回复");
  expect(currentWide).not.toContain("本窗口只用于查看");
  expect(currentWide).not.toContain("/flow 查看详情");
  expect(currentWide).not.toContain("▾");

  // 3:History cleanly houses archived completed flows
  expect(historyWide).toContain("[3 历史(1)]");
  expect(historyWide).toContain("往期权限收口归档任务");

  // 2:Activity view: timestamped unified feed for current task with live row pinned at top!
  expect(activityWide).toContain("[2 动态");
  expect(activityWide).toContain("实时");
  expect(activityWide).toContain(formatLocalClock(tCall1));
  expect(activityWide).toContain(formatLocalClock(tCall2));
  expect(activityWide).toContain("session-pool.ts");

  // Detail timeline replaces hand-drawn bubbles with clean timestamped activity rows!
  expect(detailTimelineWide).toContain("2 动态(");
  expect(detailTimelineWide).toContain(formatLocalClock(tCall2));
  expect(detailTimelineWide).not.toContain("◀ 你");
});

test("Phase 81: coordinator.yaml and waiting_input event reports guide main-agent option-based interaction", () => {
  const coordYaml = readFileSync(path.join(BUILTIN_ROLES_DIR, "coordinator.yaml"), "utf8");
  expect(coordYaml).toContain("ask");
  expect(coordYaml).toContain("短选项");
  expect(coordYaml).toContain("绝不让用户去 `/flow` 面板");

  const cwd = makeDir("p81-report-");
  const hub = createWorkspaceHub({ getAllTools: () => ["read", "ask"] }, { builtinRolesDir: BUILTIN_ROLES_DIR });
  cleanup.push(() => { void hub.disposeAll(); });
  const ws = hub.getWorkspace(cwd);
  const mandate = ws.store.upsertMandate({ goal: "Modify AGENTS.md", flowId: "flw-opt" });
  const now = new Date().toISOString();
  const snap: FlowRoomSnapshot = {
    flowId: "flw-opt", mandateId: mandate.id, goal: mandate.goal, cwd, roleChain: ["worker"], status: "waiting_input",
    startedAt: now, endedAt: now, updatedAt: now, activeStageId: null, entries: [],
    stages: [{
      stageId: "s1", roleId: "worker", roleName: "worker", round: 0, modelLabel: "sonnet", status: "needs_input",
      startedAt: now, endedAt: now, activeTool: null, calls: [], assistantText: "", notes: [],
      envelope: {
        id: "h1", mandateId: mandate.id, mandateRev: 1, parentHandoffId: null, fromRole: "worker", toTarget: "user",
        verdict: "needs_input", summary: "需要确认是否修改 AGENTS.md", artifacts: [], verifiedFacts: [], openRisks: [],
        questionsForUser: ["是否放行修改 AGENTS.md？"], feedbackForUpstream: null, observedUsage: null, createdAt: now,
      },
    }],
  };
  const report = formatFlowEventReport({
    targetWs: ws, originWs: ws, ctx: { cwd }, flowId: "flw-opt", mandate, roleChain: ["worker"],
    result: { status: "waiting_input", finalEnvelope: snap.stages[0]!.envelope, steps: [] } as any,
  }, snap);
  expect(report).toContain("Ask each distinct question ONCE in plain language");
  expect(report).toContain("direct-reply options");
  expect(report).toContain("Do NOT tell the user to navigate /flow");
});
