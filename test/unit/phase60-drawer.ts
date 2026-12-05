import { expect, test } from "bun:test";
import type { FlowDrawerAction, FlowDrawerModel } from "../../src/ui/flow-action-drawer.ts";
import {
  FlowRoomManager, openFlowRoomOverlay, type FlowRoomOverlayDeps, type FlowRoomSnapshot,
} from "../../src/ui/flow-room.ts";

type Panel = { handleInput(data: string): void; render(width: number): string[]; dispose(): void };
type Factory = (tui: object, theme: object, kb: unknown, done: () => void) => Panel;
const enter = "\r", back = "\x1b", down = "\x1b[B", pageDown = "\x1b[6~";
const flush = () => Bun.sleep(0);
const bindings = (map: Record<string, string[]>) => ({
  keysFor: (id: string) => map[id] ?? [],
  matchesId: (key: string, id: string) => map[id]?.includes(key) ?? false,
});

function snap(status: FlowRoomSnapshot["status"] = "waiting_input"): FlowRoomSnapshot {
  return {
    flowId: "original", goal: "核对中文任务", roleChain: [], status,
    startedAt: null, endedAt: null, activeStageId: null, entries: [], stages: [],
  };
}

async function overlay(
  snapshots: FlowRoomSnapshot[], getActions: NonNullable<FlowRoomOverlayDeps["getActions"]>, kb?: unknown,
) {
  const cwd = "/项目/中文", room = new FlowRoomManager(undefined, undefined, cwd);
  let panel!: Panel, closed = false, cancelled = 0, reads = 0;
  const ui = { custom(factory: Factory) { panel = factory({ requestRender() {} }, {}, kb, () => { closed = true; }); } };
  await openFlowRoomOverlay({
    ctx: { cwd, ui },
    targets: [{ cwd, room, listSnapshots: () => snapshots, cancelFlowById: () => { cancelled++; return { cancelled: true }; } }],
    getActions: item => { reads++; return getActions(item); },
  });
  return {
    key(...data: string[]) { for (const value of data) panel.handleInput(value); },
    frame(width = 90) {
      const lines = panel.render(width);
      expect(lines.every(line => Bun.stringWidth(line) === width)).toBe(true);
      return lines.join("\n");
    },
    state: () => ({ closed, cancelled, reads }),
    dispose() { panel.dispose(); room.dispose(); },
  };
}

function write(id: string, run: FlowDrawerAction["run"], input = false): FlowDrawerAction {
  return { id, label: id, kind: "write", input, detail: "将恢复本任务并继续使用预算", run };
}

test("the list and detail remain read-only; a chosen human option requires explicit confirmation, even with a long impact", async () => {
  const calls: string[] = [];
  const model: FlowDrawerModel = {
    lines: ["提问来自审阅专员", "请选择交付范围"],
    actions: ["保留原稿", "生成中文版"].map(id => ({
      ...write(id, async () => { calls.push(id); return "已收到恢复请求"; }),
      detail: "影响范围\n" + "逐项检查\n".repeat(17) + "保留全部原始资料",
    })),
  };
  const p = await overlay([snap()], async () => model);
  try {
    p.key("a", "y");
    expect(p.frame()).not.toContain("a 操作");
    p.key(enter);
    expect(p.frame(24)).toContain("a 操作");
    expect(p.state().reads).toBe(0);
    p.key("a");
    await flush();
    expect(p.frame(32)).toContain("提问来自审阅专员");
    p.key(down, enter);
    const confirm = p.frame(24);
    expect(confirm).toContain("生成中文版");
    expect(confirm).toContain("默认放弃");
    expect(confirm).toContain("y 确认执行");
    p.key(pageDown, pageDown, pageDown);
    expect(p.frame(24)).toContain("保留全部原始资料");
    p.key(enter);
    await flush();
    expect(p.frame()).toContain("已放弃");
    expect(calls).toEqual([]);
    p.key(enter, "\x1b[200~y\x1b[201~", "\x1b[121;1:2u", "\x1b[121;1:3u");
    expect(calls).toEqual([]);
    p.key("y", "y");
    await flush();
    expect(calls).toEqual(["生成中文版"]);
    expect(p.frame()).toContain("已收到恢复请求");
    p.key("q");
    expect(p.state().closed).toBe(true);
    expect(p.state().cancelled).toBe(0);
  } finally { p.dispose(); }
});

test("reply editing treats pasted y and q as text, deletes a grapheme and reports a rejected resume", async () => {
  const calls: string[] = [];
  const p = await overlay([snap()], async () => ({
    lines: [], actions: [write("输入回复", async text => { calls.push(text!); throw new Error("预算未获批准"); }, true)],
  }));
  try {
    p.key(enter, "a");
    await flush();
    p.key(enter, enter);
    expect(p.frame()).toContain("输入后先核对");
    p.key("\x1b[200~保留换行\n继续 y\x1b[201~", "q", "👩‍💻", "\x7f", enter);
    expect(p.frame(32)).toContain("继续 yq");
    expect(calls).toEqual([]);
    p.key("y");
    await flush();
    expect(calls).toEqual(["保留换行\n继续 yq"]);
    expect(p.frame()).toContain("预算未获批准");
    expect(p.frame()).not.toContain("已恢复");
  } finally { p.dispose(); }
});

test("live key collisions keep the advertised drawer and safe default effective", async () => {
  const map = { "tui.select.cancel": ["a"], "tui.select.confirm": ["y"] };
  let writes = 0;
  const p = await overlay([snap("completed")], async () => ({
    lines: [], actions: [write("应用候选", async () => { writes++; return "已应用"; })],
  }), bindings(map));
  try {
    p.key("y");
    expect(p.frame()).toContain("Ctrl+A 操作");
    expect(p.frame()).not.toContain("Ctrl+X");
    p.key("\x01");
    await flush();
    p.key("y");
    expect(p.frame(28)).toContain("Ctrl+Y 确认执行");
    p.key("y");
    await flush();
    expect(writes).toBe(0);
    p.key("y", "\x19");
    await flush();
    expect(writes).toBe(1);
  } finally { p.dispose(); }
});

test("refresh pins the selected action by id and revokes confirmation when the target changes or disappears", async () => {
  const snapshots = [snap("blocked")], calls: string[] = [];
  const actions = ["查看", "恢复"].map(id => write(id, async () => { calls.push(id); return id; }));
  const p = await overlay(snapshots, async () => ({ lines: [], actions: [...actions] }));
  try {
    p.key(enter, "a");
    await flush();
    p.key(down);
    actions.reverse();
    snapshots[0] = { ...snapshots[0]!, reason: "新的阻塞原因" };
    await Bun.sleep(520);
    expect(p.frame()).toContain("› 恢复");
    p.key(enter);
    snapshots[0] = { ...snapshots[0]!, reason: "确认期间变化" };
    p.key("y");
    await flush();
    expect(p.frame()).toContain("未执行");
    p.key(enter);
    snapshots.splice(0, 1, { ...snap("blocked"), flowId: "another" });
    p.key("y");
    expect(calls).toEqual([]);
    expect(p.frame()).toContain("不可用");
  } finally { p.dispose(); }
});

test("read-only diff bypasses write confirmation; outstanding writes cannot be doubled or reported as complete", async () => {
  let release!: (message: string) => void, writes = 0;
  const pending = new Promise<string>(resolve => { release = resolve; });
  const p = await overlay([snap("completed")], async () => ({
    lines: ["待验证", "未执行数据库测试", "尚未验证部署"],
    actions: [
      { id: "diff", kind: "view", label: "查看差异", detail: "只读", run: async () => "+ 新增内容" },
      write("关联补验", async () => { writes++; return pending; }),
    ],
  }));
  try {
    p.key(enter, "a");
    await flush();
    expect(p.frame()).toContain("尚未验证部署");
    p.key(enter);
    await flush();
    expect(p.frame()).toContain("+ 新增内容");
    p.key(back);
    await flush();
    p.key(down, enter, back);
    await flush();
    expect(writes).toBe(0);
    p.key(enter, "y");
    expect(p.frame()).toContain("尚未确认结果");
    p.key(back);
    await flush();
    p.key(enter, "y");
    expect(writes).toBe(1);
    release("补验已受理");
    await flush();
    expect(p.frame()).toContain("仍在处理");
  } finally { release("结束"); p.dispose(); }
});

test("expanded logs alone poll, suppress terminal escapes, never overlap reads or steal focus after return", async () => {
  let reads = 0, late!: (value: string) => void;
  const pending = new Promise<string>(resolve => { late = resolve; });
  const p = await overlay([snap("running")], async () => ({
    lines: [], actions: [{
      id: "tail", kind: "log", label: "实时尾部", detail: "按需读取",
      run: async () => ++reads === 1 ? "首行\x1b[2J\n" + "进展中\n".repeat(20) + "最新一行" : pending,
    }],
  }));
  try {
    p.key(enter, "a");
    await flush();
    expect(reads).toBe(0);
    p.key(enter);
    await flush();
    expect(p.frame(28)).toContain("最新一行");
    p.key("\x1b[5~", "\x1b[5~");
    expect(p.frame(28)).toContain("首行");
    expect(p.frame(28)).not.toContain("\x1b[2J");
    await Bun.sleep(920);
    expect(reads).toBe(2);
    p.key(back);
    await flush();
    late("迟到输出");
    await Bun.sleep(480);
    expect(p.frame()).not.toContain("迟到输出");
    expect(reads).toBe(2);
    p.key(back, "q");
    expect(p.state().cancelled).toBe(0);
    expect(p.state().closed).toBe(true);
  } finally { late("结束"); p.dispose(); }
});


test("a match-only host owns its detail shortcut and the drawer advertises the working fallback", async () => {
  const { matchesId } = bindings({ "tui.select.cancel": ["a"] });
  const p = await overlay([snap()], async () => ({ lines: ["来自抽屉"], actions: [] }), { matchesId });
  try {
    p.key(enter);
    expect(p.frame()).toContain("Ctrl+A 操作");
    p.key("\x01");
    await flush();
    expect(p.frame()).toContain("来自抽屉");
    p.key("q");
    expect(p.state().closed).toBe(true);
  } finally { p.dispose(); }
});
