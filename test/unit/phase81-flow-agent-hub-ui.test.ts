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

test("Phase 81: /flow Agent-Hub two-tab views (1:Tasks, 2:Activity), timestamps, T-junction borders, theme styling, and zero patch clutter", async () => {
  const cwdA = makeDir("p81-projA-");
  const cwdB = makeDir("p81-projB-");
  const now = Date.now();
  const tStart = new Date(now - 95_000).toISOString();
  const tCall1 = new Date(now - 60_000).toISOString();
  const tCall2 = new Date(now - 12_000).toISOString();
  const tWait = new Date(now - 35_000).toISOString();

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
        assistantText: "", envelope: null, notes: [],
      },
    ],
  };

  const waitingSnap: FlowRoomSnapshot = {
    flowId: "flw-wait-1",
    mandateId: "m-wait-1",
    goal: "审核受保护路径修改",
    cwd: cwdB,
    roleChain: ["worker"],
    status: "waiting_input",
    startedAt: tStart,
    endedAt: tWait,
    updatedAt: tWait,
    activeStageId: null,
    entries: [
      { id: "ew1", side: "left", speaker: "worker", badge: "? 待你确认", tone: "warning", text: "是否放行修改 AGENTS.md？", stageId: "stg-w1", timestamp: tWait },
    ],
    stages: [
      {
        stageId: "stg-w1", roleId: "worker", roleName: "通用执行专员", round: 0, modelLabel: "sonnet", status: "needs_input",
        startedAt: tStart, endedAt: tWait, activeTool: null,
        calls: [
          { toolCallId: "tc-w1", toolName: "read", summary: "read AGENTS.md", isError: false, touchedPaths: ["AGENTS.md"], timestamp: tWait },
        ],
        assistantText: "",
        envelope: {
          id: "h-w1", mandateId: "m-wait-1", mandateRev: 1, parentHandoffId: null, fromRole: "worker", toTarget: "user",
          verdict: "needs_input", summary: "等待放行 AGENTS.md", artifacts: [], verifiedFacts: [], openRisks: [],
          questionsForUser: ["是否放行修改 AGENTS.md？"], feedbackForUpstream: null,
          observedUsage: { inputTokens: 1200, outputTokens: 300, costUsd: 0.015 }, createdAt: tWait,
        },
        notes: [],
      },
    ],
  };

  const roomA = new FlowRoomManager(undefined, undefined, cwdA);
  const roomB = new FlowRoomManager(undefined, undefined, cwdB);
  cleanup.push(() => { roomA.dispose(); roomB.dispose(); });

  const targets: FlowMonitorTarget[] = [
    { cwd: cwdA, room: roomA, getSnapshot: () => runningSnap, listSnapshots: () => [runningSnap] },
    { cwd: cwdB, room: roomB, getSnapshot: () => waitingSnap, listSnapshots: () => [waitingSnap] },
  ];

  let tasksWide = "", activityWide = "", detailTimelineWide = "", styledLineCount = 0;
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
            // Switch to All Projects in 1:Tasks
            plainComp.handleInput("\t");
            for (const w of widthChecks) {
              const lines: string[] = plainComp.render(w);
              for (const l of lines) expect(Bun.stringWidth(l)).toBe(w);
              const styledLines: string[] = styledComp.render(w);
              for (const l of styledLines) expect(Bun.stringWidth(l)).toBe(w);
            }
            styledLineCount = styledComp.render(110).filter((l: string) => l.includes("\x1b[")).length;
            tasksWide = plainComp.render(116).join("\n");

            // Switch to 2:Activity (top-level global feed)
            plainComp.handleInput("2");
            for (const w of [72, 116]) {
              for (const l of plainComp.render(w)) expect(Bun.stringWidth(l)).toBe(w);
            }
            activityWide = plainComp.render(116).join("\n");

            // Enter from 2:Activity jumps directly into the task's detail timeline tab!
            plainComp.handleInput("\r");
            detailTimelineWide = plainComp.render(116).join("\n");

            // Esc returns to list (activity), second Esc returns to 1:Tasks!
            plainComp.handleInput("\x1b");
            expect(plainComp.render(116).join("\n")).toContain("[2 动态]");
            plainComp.handleInput("\x1b");
            expect(plainComp.render(116).join("\n")).toContain("[1 任务]");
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

  // 1:Tasks view: Agent Hub frame with connected T-junctions, instant live action, timestamps, cost, and ZERO patch clutter!
  expect(tasksWide).toContain("Flow 监控");
  expect(tasksWide).toContain("[1 任务]");
  expect(tasksWide).toContain("2 动态");
  expect(tasksWide).toContain("┬");
  expect(tasksWide).toContain("┴");
  expect(tasksWide).toContain("edit src/omp/session-pool.ts");
  expect(tasksWide).toContain("当前正在");
  expect(tasksWide).toContain(formatLocalClock(tCall2));
  expect(tasksWide).toContain("$0.015");
  expect(tasksWide).not.toContain("不会中断任务");
  expect(tasksWide).not.toContain("回主聊天框");
  expect(tasksWide).not.toContain("如何回复");
  expect(tasksWide).not.toContain("本窗口只用于查看");
  expect(tasksWide).not.toContain("/flow 查看详情");
  expect(tasksWide).not.toContain("▾");

  // 2:Activity view: timestamped unified feed across projects with live row pinned at top!
  expect(activityWide).toContain("[2 动态]");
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
