import { studioRoleWrites } from "../../src/omp/studio-settings.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { auditDecisionTrail } from "../../src/flow/decision-trail.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { FlowRoomManager } from "../../src/flow/state.ts";
import { collectWorkspaceFlowSnapshots } from "../../src/omp/hub-helpers.ts";
import { discoverRoles } from "../../src/roles/loader.ts";
import { openFlowRoomOverlay, parseFlowOverlayInput, type FlowMonitorTarget } from "../../src/ui/flow-room.ts";
import {
  decodeTerminalInput, deleteLastGrapheme, extractSearchTextChunk, formatHostKeyHint, isHostActionUnbound,
  matchesHostKeybinding,
} from "../../src/ui/keymap.ts";
import { openRoleEditor, openRoleStudioHome } from "../../src/ui/role-studio.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `omp-enhance-p48-${prefix}-`));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("Phase 48: Keymap Protocol, Safe Role Studio, and Plain-Language /flow Monitor", () => {
  test("T1: adapts OMP 19.4.3 KeybindingsManager (matchesId, KeyEvent, custom rebinds, explicit unbinds, and keysFor hints)", () => {
    const rawCalls: unknown[] = [];
    const hostKb = {
      keysFor(actionId: string): string[] {
        if (actionId === "tui.select.down") return ["ctrl+n"];
        if (actionId === "tui.select.cancel") return []; // explicitly unbound!
        if (actionId === "tui.select.confirm") return ["enter"];
        return [];
      },
      matchesId(id: string, actionId: string): boolean {
        return actionId === "tui.select.down" && id === "ctrl+n";
      },
      matches(ev: unknown, _actionId: string): boolean {
        rawCalls.push(ev);
        return false;
      },
    };

    const ctrlN = decodeTerminalInput("\x1b[110;5u")!;
    expect(ctrlN.kind).toBe("key");
    if (ctrlN.kind === "key") {
      expect(matchesHostKeybinding(hostKb, ctrlN, "tui.select.down")).toBe(true);
    }
    expect(isHostActionUnbound(hostKb, "tui.select.cancel")).toBe(true);
    expect(formatHostKeyHint(hostKb, "tui.select.down", "↓")).toBe("ctrl+n");
    expect(formatHostKeyHint(hostKb, "tui.select.cancel", "Esc")).toBe("");

    // Custom rebind ctrl+n triggers down; explicitly unbound Esc does NOT trigger escape!
    expect(parseFlowOverlayInput("\x1b[110;5u", hostKb)).toEqual({ kind: "down" });
    expect(parseFlowOverlayInput("\x1b", hostKb)).toBeNull();
    // Never passed raw string into OMP 19.4.3 kb.matches(KeyEvent, actionId)!
    for (const c of rawCalls) expect(typeof c).toBe("object");
  });

  test("T2: Role Studio tool picker is draft-only (unchanged Enter preserves capabilities & 0 disk writes; a/z draft-only; Backspace never deletes)", async () => {
    const cwd = makeTempDir("studio-proj");
    const globalDir = makeTempDir("studio-global");
    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
    const reviewer = roles.get("reviewer")!;
    expect(reviewer.permissions.capabilities?.length).toBeGreaterThan(0);

    // 2a. Open reviewer -> 高级路径与工具设置 -> 可用工具列表 -> unchanged Enter writes 0 files and preserves capabilities!
    let previewFrame = "";
    let selectStep = 0;
    const confirmCalls: string[] = [];
    const makeStudioDeps = (
      customHandler: (factory: any, resolve: (v: any) => void) => void,
      selectHandler: (title: string, opts: string[]) => string | undefined,
      confirmResult = true,
    ) => ({
      writes: studioRoleWrites,
      cwd,
      globalRolesDir: globalDir,
      builtinRolesDir: BUILTIN_ROLES_DIR,
      pi: { getAllTools: () => [{ name: "read" }, { name: "grep" }, { name: "find" }, { name: "write" }, { name: "edit" }, { name: "bash" }] },
      ctx: {
        cwd,
        hasUI: true,
        ui: {
          notify() {},
          async confirm(title: string, msg: string) { confirmCalls.push(`${title}\n${msg}`); return confirmResult; },
          async select(title: string, opts: string[]) { return selectHandler(title, opts); },
          async custom(factory: any) { return await new Promise((resolve) => customHandler(factory, resolve)); },
        },
      },
      getRoles: () => discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR }),
      refreshRoles: () => discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR }),
      getActiveRoleId: () => null,
      async activateRole() {},
    });

    const openToolsMenu = (_title: string, opts: string[]) => {
      selectStep += 1;
      if (selectStep === 1) return opts.find((o) => o === "高级路径与工具设置");
      if (selectStep === 2) return opts.find((o) => o.startsWith("可用工具列表:"));
      return "返回";
    };

    await openRoleEditor(
      "reviewer",
      makeStudioDeps(
        (factory, resolve) => {
          const comp = factory({ requestRender() {} }, {}, null, (res: any) => resolve(res));
          previewFrame = comp.render(84).join("\n");
          comp.handleInput("\r"); // unchanged Enter!
        },
        openToolsMenu,
      ),
    );
    expect(previewFrame).toContain("只读预览");
    expect(previewFrame).toContain("能力组");
    expect(confirmCalls).toHaveLength(0);
    expect(existsSync(path.join(globalDir, "reviewer.yaml"))).toBe(false);
    expect(existsSync(path.join(cwd, ".omp", "roles", "reviewer.yaml"))).toBe(false);

    // 2b. Pressing 'a' then 'z' updates draft only (shows 草稿未保存), Esc discards with 0 disk writes;
    //     pressing 'a' + Enter triggers confirmation showing target role, scope and removal of the allowlist!
    let draftFrame = "";
    selectStep = 0;
    await openRoleEditor(
      "reviewer",
      makeStudioDeps(
        (factory, resolve) => {
          const comp = factory({ requestRender() {} }, {}, null, (res: any) => resolve(res));
          comp.handleInput("a");
          draftFrame = comp.render(84).join("\n");
          comp.handleInput("z");
          comp.handleInput("\x1b"); // Esc discards draft!
        },
        openToolsMenu,
      ),
    );
    expect(draftFrame).toContain("草稿未保存");
    expect(confirmCalls).toHaveLength(0);
    expect(existsSync(path.join(globalDir, "reviewer.yaml"))).toBe(false);

    // Confirm rejected -> still 0 writes!
    selectStep = 0;
    await openRoleEditor(
      "reviewer",
      makeStudioDeps(
        (factory, resolve) => {
          const comp = factory({ requestRender() {} }, {}, null, (res: any) => resolve(res));
          comp.handleInput("a");
          comp.handleInput("\r");
        },
        openToolsMenu,
        false,
      ),
    );
    expect(confirmCalls).toHaveLength(1);
    expect(confirmCalls[0]).toContain("目标角色: reviewer");
    expect(confirmCalls[0]).toContain("保存范围: 全局");
    expect(confirmCalls[0]).toContain("将移除能力组和显式工具白名单");
    expect(confirmCalls[0]).not.toContain("转为显式工具列表");
    expect(existsSync(path.join(globalDir, "reviewer.yaml"))).toBe(false);

    // 2c. Role Studio home: Backspace/Delete never deletes; bare 'o' never exits; '?' opens help; narrow 72-col exact width!
    let studioExited = false;
    let helpFrame = "";
    let narrowOk = true;
    await openRoleStudioHome(
      makeStudioDeps(
        (factory, resolve) => {
          const comp = factory({ requestRender() {} }, {}, null, (res: any) => { studioExited = true; resolve(res); });
          for (const l of comp.render(72)) {
            if (Bun.stringWidth(l) !== 72) narrowOk = false;
          }
          comp.handleInput("\x7f");      // Backspace must NOT delete
          comp.handleInput("\x1b[3~");   // Delete must NOT delete
          comp.handleInput("o");         // bare 'o' must NOT exit
          expect(studioExited).toBe(false);
          comp.handleInput("?");
          helpFrame = comp.render(80).join("\n");
          comp.handleInput("\x1b");      // closes help
          expect(studioExited).toBe(false);
          comp.handleInput("\x1b");      // closes studio
        },
        () => undefined,
      ),
    );
    expect(narrowOk).toBe(true);
    expect(helpFrame).toContain("按键说明");
    expect(helpFrame).toContain("Backspace 不再触发删除");
    expect(studioExited).toBe(true);
    expect(existsSync(path.join(globalDir, "reviewer.yaml"))).toBe(false);
  });

  test("T3: enforces exact modifiers, repeat rejection, Kitty CSI-u parity, default-abort cancel confirm, bracketed paste & emoji backspace", async () => {
    // Strict modifier & repeat checks
    expect(parseFlowOverlayInput("\x1b[120;5u")).toEqual({ kind: "cancel_flow" });
    expect(parseFlowOverlayInput("\x1b[120;6u")).toBeNull();      // Ctrl+Shift+X ignored!
    expect(parseFlowOverlayInput("\x1b[120;5:2u")).toBeNull();    // Ctrl+X repeat ignored!
    expect(parseFlowOverlayInput("\x1b[13;2u")).toBeNull();       // Shift+Enter ignored!
    expect(parseFlowOverlayInput("\x1b[13;1:2u")).toBeNull();     // Enter repeat ignored!
    expect(parseFlowOverlayInput("\x1b[1;5A")).toBeNull();        // Ctrl+Up ignored!

    // Kitty CSI-u parity for single-char commands & Shift+Tab
    expect(parseFlowOverlayInput("\x1b[47u")).toEqual({ kind: "search" });        // /
    expect(parseFlowOverlayInput("\x1b[49u")).toEqual({ kind: "tab_1" });         // 1
    expect(parseFlowOverlayInput("\x1b[50u")).toEqual({ kind: "tab_2" });         // 2
    expect(parseFlowOverlayInput("\x1b[51u")).toEqual({ kind: "tab_3" });         // 3
    expect(parseFlowOverlayInput("\x1b[100u")).toEqual({ kind: "tab_3" });        // d
    expect(parseFlowOverlayInput("\x1b[121u")).toEqual({ kind: "confirm_yes" });  // y
    expect(parseFlowOverlayInput("\x1b[110u")).toEqual({ kind: "confirm_no" });   // n
    expect(parseFlowOverlayInput("\x1b[113u")).toEqual({ kind: "escape" });       // q
    expect(parseFlowOverlayInput("\x1b[9;2u")).toEqual({ kind: "prev_project" }); // Shift+Tab
    expect(parseFlowOverlayInput("\x1b[47:63;2u")).toEqual({ kind: "help" });     // ?
    expect(parseFlowOverlayInput("\x1b[63;2u")).toEqual({ kind: "help" });        // ?

    // Grapheme-safe backspace & bracketed paste
    expect(deleteLastGrapheme("测试🔍")).toBe("测试");
    expect(extractSearchTextChunk("\x1b[200~预告片剪辑\x1b[201~")).toBe("预告片剪辑");

    // Default-abort cancel confirm + bracketed paste / emoji backspace inside /flow overlay
    const cwd = makeTempDir("cancel-default");
    const room = new FlowRoomManager(undefined, undefined, cwd);
    room.beginFlow({ flowId: "flw_cancel_1", goal: "预告片剪辑任务", roleChain: ["dev"] });
    const target: FlowMonitorTarget = {
      cancelActive: ctx => room.cancelActiveFlow(ctx),
      cwd,
      room,
      getSnapshot: () => room.getSnapshot(),
      listSnapshots: () => [room.getSnapshot()],
    };

    let confirmScreen = "";
    let searchAfterPaste = "";
    let searchAfterBackspace = "";
    await openFlowRoomOverlay({
      ctx: {
        cwd,
        hasUI: true,
        ui: {
          async custom(factory: any) {
            await new Promise<void>((resolve) => {
              const comp = factory({ requestRender() {} }, {}, null, () => resolve());
              // Search with bracketed paste + emoji + forward Delete ignored + grapheme Backspace
              comp.handleInput("\x1b[47u"); // CSI-u '/'
              comp.handleInput("\x1b[200~预告片🎉\x1b[201~");
              comp.handleInput("\x1b[3~"); // forward Delete must NOT backspace!
              searchAfterPaste = comp.render(90).join("\n");
              comp.handleInput("\x7f");    // deletes whole 🎉 emoji!
              comp.handleInput("\r");      // finish search
              searchAfterBackspace = comp.render(90).join("\n");
              comp.handleInput("\x1b");    // clears search query

              // Enter detail -> Ctrl+X -> press Enter (MUST abort cancel, default = 放弃!)
              comp.handleInput("\r");
              comp.handleInput("\x1b[120;5u");
              confirmScreen = comp.render(96).join("\n");
              comp.handleInput("\r"); // default = abort cancel!
              expect(room.getAbortSignal()?.aborted).toBe(false);

              // Now Ctrl+X again -> explicit CSI-u 'y' confirms cancel!
              comp.handleInput("\x1b[120;5u");
              comp.handleInput("\x1b[121u");
              comp.handleInput("\x1b[113u"); // CSI-u 'q' closes cleanly
            });
          },
        },
      },
      targets: [target],
    });
    await Bun.sleep(15);
    expect(searchAfterPaste).toContain("搜索: 预告片🎉");
    expect(searchAfterBackspace).toContain("搜索: 预告片");
    expect(searchAfterBackspace).not.toContain("🎉");
    expect(confirmScreen).toContain("不会删除主工作区已有文件");
    expect(confirmScreen).toContain("默认放弃中止");
    expect(room.getAbortSignal()?.aborted).toBe(true);
  });

  test("T4: /flow renders plain-language Task->Specialist tree with priority order, narrow parity, ? help, and <50ms P95 redraw on 5x20 large snapshots", async () => {
    const cwdA = makeTempDir("tree-a");
    const cwdB = makeTempDir("tree-b");

    const now = Date.now();
    const runningSnap: any = {
      flowId: "flw_run_alpha",
      goal: "整理剪辑素材",
      cwd: cwdA,
      roleChain: ["dev", "qa"],
      status: "running",
      startedAt: new Date(now - 75_000).toISOString(),
      endedAt: null,
      updatedAt: new Date(now - 5_000).toISOString(),
      activeStageId: "stg-dev-1",
      entries: [{ id: "e1", side: "left", speaker: "开发专员", text: "正在整理片段", tone: "info", stageId: "stg-dev-1", timestamp: new Date().toISOString() }],
      stages: [
        {
          stageId: "stg-dev-1", roleId: "dev", roleName: "剪辑专员", round: 1, modelLabel: "gemini", status: "running",
          startedAt: new Date(now - 60_000).toISOString(), activeTool: "read cuts.json",
          calls: [{ toolCallId: "c1", toolName: "read", summary: "read cuts.json", isError: false, touchedPaths: ["cuts.json"], timestamp: new Date().toISOString() }],
          notes: [],
        },
      ],
      graphSnapshot: {
        preset: "linear",
        waves: [["dev"], ["qa"]],
        nodes: [
          { nodeId: "dev", kind: "role", role: "dev", waveIndex: 0, status: "running", workspace: "worktree", sessionResidency: "warm", repairRound: 1, triedModels: ["m1"] },
          { nodeId: "qa", kind: "role", role: "qa", waveIndex: 1, status: "pending", workspace: "main", sessionResidency: "ephemeral", repairRound: 0, triedModels: [] },
        ],
      },
    };
    const waitingSnap: any = {
      flowId: "flw_wait_beta",
      goal: "最终封面风格定稿",
      cwd: cwdB,
      roleChain: ["reviewer"],
      status: "waiting_input",
      startedAt: new Date(now - 120_000).toISOString(),
      endedAt: null,
      updatedAt: new Date(now - 20_000).toISOString(),
      activeStageId: "stg-rev-1",
      entries: [],
      stages: [
        {
          stageId: "stg-rev-1", roleId: "reviewer", roleName: "审片专员", round: 1, modelLabel: "gemini", status: "waiting_input",
          startedAt: new Date(now - 90_000).toISOString(),
          calls: [{ toolCallId: "c2", toolName: "read", summary: "read cover.png", isError: false, touchedPaths: ["cover.png"], timestamp: new Date().toISOString() }],
          notes: [],
          envelope: { verdict: "needs_input", summary: "需要确认封面方案", artifacts: [{ path: "out/cover_v1.png", sha256: "abcdef123456", byteSize: 100, role: "reviewer" }], questionsForUser: ["选用暗色版还是亮色版封面？"] },
        },
      ],
    };

    const roomA = new FlowRoomManager(undefined, undefined, cwdA);
    const roomB = new FlowRoomManager(undefined, undefined, cwdB);
    const auditStore = new EnhanceStore(path.join(cwdB, ".omp-enhance", "state.sqlite"));
    let wideAllFrame = "";
    let narrowSpecFrame = "";
    let techTabFrame = "";
    let helpFrame = "";

    await openFlowRoomOverlay({
      ctx: {
        cwd: cwdA,
        hasUI: true,
        ui: {
          async custom(factory: any) {
            await new Promise<void>((resolve) => {
              const comp = factory({ requestRender() {} }, {}, null, () => resolve());
              // Toggle to All Projects: waiting_input MUST appear before running!
              comp.handleInput("\t");
              const wideLines: string[] = comp.render(110);
              for (const l of wideLines) expect(Bun.stringWidth(l)).toBe(110);
              wideAllFrame = wideLines.join("\n");

              // Move to waiting task's specialist child row ("审片专员") and drill in on NARROW (78 cols)!
              comp.handleInput("\x1b[A"); // move up if needed
              // Locate waiting_input specialist by starting at top:
              // Currently cursor stayed on runningSnap (cwdA); press Up twice to reach waitingSnap, then Down once for its specialist!
              comp.handleInput("\x1b[A");
              comp.handleInput("\x1b[A");
              comp.handleInput("\x1b[B"); // specialist: 审片专员
              comp.handleInput("\r");     // open detail on specialist
              const narrowLines: string[] = comp.render(78);
              for (const l of narrowLines) expect(Bun.stringWidth(l)).toBe(78);
              narrowSpecFrame = narrowLines.join("\n");

              // Switch to Tab 3 (Technical/Trail): technical identifiers live here!
              comp.handleInput("d");
              techTabFrame = comp.render(100).join("\n");

              // Open '?' help overlay
              comp.handleInput("?");
              helpFrame = comp.render(96).join("\n");
              comp.handleInput("q");
            });
          },
        },
      },
      targets: [
        { cwd: cwdA, room: roomA, getSnapshot: () => runningSnap, listSnapshots: () => [runningSnap] },
        {
          cwd: cwdB, room: roomB, getSnapshot: () => waitingSnap, listSnapshots: () => [waitingSnap],
          audit: id => auditDecisionTrail(cwdB, id, auditStore),
        },
      ],
    }).finally(() => auditStore.close());

    // Priority order & plain Chinese without developer jargon or patch lecture clutter in primary view
    expect(wideAllFrame.indexOf("最终封面风格定稿")).toBeLessThan(wideAllFrame.indexOf("整理剪辑素材"));
    expect(wideAllFrame).toContain("等你拍板 1");
    expect(wideAllFrame).toContain("审片专员");
    expect(wideAllFrame).toContain("剪辑专员");
    expect(wideAllFrame).not.toContain("不会中断任务");
    expect(wideAllFrame).not.toContain("W0[");
    expect(wideAllFrame).not.toContain("flw_run_alpha");
    expect(wideAllFrame).not.toContain("flw_wait_beta");
    expect(wideAllFrame).not.toContain("＋ 给一个新目标");

    // Narrow 78-col specialist drill-down shows full question, timestamps, artifacts without patch lecture copy!
    expect(narrowSpecFrame).toContain("审片专员");
    expect(narrowSpecFrame).toContain("选用暗色版还是亮色版封面？");
    expect(narrowSpecFrame).toContain("主会话答复");
    expect(narrowSpecFrame).not.toContain("回主聊天框回复");
    expect(narrowSpecFrame).toContain("out/cover_v1.png");
    expect(narrowSpecFrame).not.toContain("abcdef12");

    // Technical details cleanly isolated in Tab 3 ('d')
    expect(techTabFrame).toContain("flw_wait_beta");
    expect(techTabFrame).toContain("技术诊断");
    expect(techTabFrame).toContain("decisions.tsv");
    expect(techTabFrame).toContain("abcdef12");

    // '?' help overlay clearly separates read-only vs mutating controls
    expect(helpFrame).toContain("无任何副作用");
    expect(helpFrame).toContain("有副作用");
    expect(helpFrame).toContain("绝不中断后台任务");

    // Stress benchmark: 5 projects × 20 checkpoints (~525 KiB snapshot payload each) -> arrow redraw P95 < 50 ms!
    const bigPad = "x".repeat(520_000);
    const stressTargets: FlowMonitorTarget[] = [];
    const stores: EnhanceStore[] = [];
    let listCalls = 0;
    try {
      for (let p = 0; p < 5; p++) {
        const dir = makeTempDir(`stress-p${p}`);
        const store = new EnhanceStore(path.join(dir, ".omp-enhance", "state.sqlite"));
        stores.push(store);
        const room = new FlowRoomManager(undefined, store, dir);
        for (let k = 0; k < 20; k++) {
          const fid = `flw_p${p}_k${k}`;
          const m = store.upsertMandate({ goal: `项目${p}任务${k}`, flowId: fid });
          const ts = new Date(now - (p * 20 + k) * 1000).toISOString();
          const snapObj = {
            flowId: fid, mandateId: m.id, goal: `项目${p}任务${k}`, cwd: dir, roleChain: ["dev"],
            status: k === 0 && p === 0 ? "running" : "completed",
            startedAt: ts, endedAt: k === 0 && p === 0 ? null : ts, updatedAt: ts,
            activeStageId: null, entries: [{ id: "e", side: "left", speaker: "dev", text: "ok", tone: "info", timestamp: ts }],
            stages: [{ stageId: "s1", roleId: "dev", roleName: "开发专员", round: 1, modelLabel: "m", status: "completed", startedAt: ts, endedAt: ts, calls: [], notes: [bigPad] }],
          };
          store.saveFlowCheckpoint({
            flowId: fid, mandateId: m.id, goal: snapObj.goal, cwd: dir, roleChain: ["dev"],
            status: snapObj.status, currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 2,
            snapshotJson: JSON.stringify(snapObj), machineStateJson: JSON.stringify({ pad: bigPad }),
            ownerPid: null, ownerStartToken: null, leaseToken: null, stateVersion: 1, nextStageSeq: 0,
            lastRejectionSig: null, updatedAt: ts,
          });
        }
        const fakeWs: any = { cwd: dir, room, store };
        stressTargets.push({
          cwd: dir,
          room,
          getSnapshot: () => collectWorkspaceFlowSnapshots(fakeWs)[0]!,
          listSnapshots: () => { listCalls += 1; return collectWorkspaceFlowSnapshots(fakeWs); },
        });
      }

      const latencies: number[] = [];
      await openFlowRoomOverlay({
        ctx: {
          cwd: stressTargets[0]!.cwd,
          hasUI: true,
          ui: {
            async custom(factory: any) {
              await new Promise<void>((resolve) => {
                const comp = factory({ requestRender() {} }, {}, null, () => resolve());
                comp.handleInput("\t"); // All 5 projects (100 flows + 100 specialist rows!)
                comp.render(110);
                const callsBeforeArrows = listCalls;
                for (let i = 0; i < 30; i++) {
                  const t0 = performance.now();
                  comp.handleInput(i % 2 === 0 ? "\x1b[B" : "j");
                  comp.render(110);
                  latencies.push(performance.now() - t0);
                }
                expect(listCalls).toBe(callsBeforeArrows); // Zero SQLite / listSnapshots calls on arrow keys!
                comp.handleInput("q");
              });
            },
          },
        },
        targets: stressTargets,
      });

      latencies.sort((a, b) => a - b);
      const p95 = latencies[Math.floor(latencies.length * 0.95)]!;
      expect(p95).toBeLessThan(50);
    } finally {
      for (const s of stores) s.close();
    }
  });
});
