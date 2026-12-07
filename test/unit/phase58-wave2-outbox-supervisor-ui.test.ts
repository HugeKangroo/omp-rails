import { studioRoleWrites } from "../../src/omp/studio-settings.ts";
import "./phase58-outbox.ts";
import "./phase58-supervisor.ts";
import "./phase58-view.ts";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { discoverRoles } from "../../src/roles/loader.ts";
import { FlowRoomManager, openFlowRoomOverlay } from "../../src/ui/flow-room.ts";
import { buildFlowHelpLines } from "../../src/ui/flow-cards.ts";
import { canonicalBinding, formatHostKeyHint } from "../../src/ui/keymap.ts";
import { resolveActions } from "../../src/ui/overlay-actions.ts";
import { openRoleEditor, openRoleStudioHome, type RoleStudioDeps } from "../../src/ui/role-studio.ts";

const roots: string[] = [];
function temp() {
  const dir = mkdtempSync(path.join(tmpdir(), "wave2-overlay-"));
  roots.push(dir);
  return dir;
}
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

type Panel = { handleInput(key: string): void; render(width: number): string[]; dispose?(): void };
type Factory = (tui: object, theme: object, kb: unknown, done: (result?: unknown) => void) => Panel;
function bindings(map: Record<string, string[]>) {
  return {
    keysFor: (id: string) => map[id] ?? [],
    matchesId: (key: string, id: string) => map[id]?.includes(key) ?? false,
  };
}
async function withFlow(kb: unknown, inspect: (c: Panel, room: FlowRoomManager, closed: () => boolean) => void) {
  const cwd = temp(), room = new FlowRoomManager(undefined, undefined, cwd);
  room.beginFlow({ flowId: "keys", goal: "核对", roleChain: ["dev"] });
  let closed = false;
  const ui = {
    custom(factory: Factory) {
      const c = factory({ requestRender() {} }, {}, kb, () => { closed = true; });
      try { inspect(c, room, () => closed); } finally { c.dispose?.(); }
    },
  };
  try { await openFlowRoomOverlay({ ctx: { cwd, ui }, targets: [{ cwd, room, cancelActive: ctx => room.cancelActiveFlow(ctx) }] }); } finally { room.dispose(); }
}

for (const action of ["tui.select.cancel", "tui.select.confirm"]) {
  test(`collision on ${action} keeps plain y safe and displays exactly one destructive binding`, async () => {
    await withFlow(bindings({ [action]: ["y"] }), (c, room) => {
      const key = (s: string) => c.handleInput(s), frame = () => c.render(100).join("\n");
      c.render(100);
      key(action === "tui.select.confirm" ? "y" : "o"); key("\x18");
      const dialog = frame();
      expect(dialog).toContain("按 Ctrl+Y 确认中止");
      expect(dialog).toContain("按 y / n 放弃");
      expect(dialog.match(/\by\b/g)).toHaveLength(1);
      expect(dialog).not.toMatch(/Esc|Enter/);
      const narrow = c.render(32);
      expect(narrow.every(l => Bun.stringWidth(l) === 32)).toBe(true);
      expect(narrow.join("\n")).toContain("按 Ctrl+Y 确认中止");
      expect(narrow.at(-2)).toContain("按 y / n 放弃");
      key("y");
      expect(frame()).toContain("已取消中止操作");
      expect(room.getAbortSignal()?.aborted).toBe(false);
      key("\x18");
      for (const raw of ["\r", "\x1b", "Y", "\x1b[121;5:2u", "\x1b[121;5:3u", "\x1b[200~y\x1b[201~"]) key(raw);
      expect(frame()).toContain("确认安全中止");
      expect(room.getAbortSignal()?.aborted).toBe(false);
      key("\x1b[121;5u");
      expect(room.getAbortSignal()?.aborted).toBe(true);
    });
  });
}

test("both safe actions may overlap and reserve a second candidate, including a legacy match-only host", () => {
  const kb = bindings({ "tui.select.cancel": ["y", "ctrl+y"], "tui.select.confirm": ["y"] });
  for (const host of [kb, { matchesId: kb.matchesId }]) {
    const a = resolveActions("cancel_confirm", host);
    expect(a.hint("confirm_yes")).toBe("Ctrl+G");
    expect(a.match("y")).toBe("confirm_no");
    expect(a.match("\x19")).toBe("confirm_no");
    expect(a.match("\x07")).toBe("confirm_yes");
  }
});

test("Return and Enter share the confirmation binding, hint and collision owner", () => {
  expect(canonicalBinding("return")).toBe("enter");
  expect(canonicalBinding("shift+Return")).toBe(canonicalBinding("shift+enter"));
  const confirm = bindings({ "tui.select.confirm": ["return", "enter"] });
  const list = resolveActions("list", confirm);
  expect(list.keys.get("enter")).toEqual(["Enter"]);
  expect(list.match("\r")).toBe("enter");
  expect(resolveActions("cancel_confirm", confirm).match("\r")).toBe("confirm_no");

  const conflict = resolveActions("list", bindings({ "tui.select.up": ["enter"], "tui.select.confirm": ["return"] }));
  expect(conflict.match("\x1b[13u")).toBe("up");
  expect(conflict.hint("enter")).toBe("o");
  expect(conflict.match("o")).toBe("enter");

  const remap = bindings({ "tui.select.up": ["return", "enter", "Ctrl+Shift+Return"] });
  const remapped = resolveActions("list", remap);
  expect(remapped.hint("up", 2)).toBe("enter/Ctrl+Shift+enter");
  expect(remapped.match("\x1b[13;6u")).toBe("up");
  expect(formatHostKeyHint(remap, "tui.select.up", "↑")).toBe("enter/Ctrl+Shift+enter");
  expect(formatHostKeyHint(["shift+return", "shift+enter", "↑"])).toBe("shift+enter/↑");
});

test("modifier order shares one shortcut across matching, hints and collisions", () => {
  const kb = bindings({
    "tui.select.up": ["super+ctrl+n"],
    "tui.select.down": ["ctrl+super+n", "shift+alt++", "alt+shift++"],
  });
  for (const focus of ["detail", "role_list"] as const) {
    const actions = resolveActions(focus, kb);
    expect(actions.match("\x1b[110;13u")).toBe("up");
    expect(actions.keys.get("up")).toEqual(["super+ctrl+n", "k"]);
    expect(actions.keys.get("down")).toEqual(["shift+alt++", "j"]);
    expect(actions.match("\x1b[43;4u")).toBe("down");
    expect(actions.match("+")).toBeNull();
  }
  const detail = resolveActions("detail");
  expect(detail.match("\x18")).toBe("cancel_flow");
  expect(detail.match("\x1b[120;9u")).toBeNull();
  expect(detail.match("\x1b[120;6u")).toBeNull();
  const matchOnly = { matchesId: (id: string, action: string) => action === "tui.select.down" && id === "ctrl+alt+shift+super+n" };
  expect(resolveActions("detail", matchOnly).match("\x1b[110;16u")).toBe("down");
});

test("unbound search stays editable, uses visible fallbacks and preserves the filter when leaving detail", async () => {
  await withFlow(bindings({}), (c, _room, closed) => {
    const key = (s: string) => c.handleInput(s), view = () => c.render(108).join("\n");
    expect(view()).not.toMatch(/Esc|Enter|Ctrl\+X|1\/2\/3/);
    key("/"); key("核"); key("\r"); key("\x1b"); key("对");
    expect(view()).toContain("核对▏");
    expect(view()).toContain("Ctrl+G 保留筛选");
    expect(view()).toContain("Ctrl+U 清除并返回");
    expect(view()).not.toMatch(/Esc|Enter/);
    key("\x07"); key("o");
    expect(view()).toContain("b 返回列表 · q 直接关闭");
    key("b");
    expect(view()).toContain("搜索: 核对");
    key("/"); key("\x15");
    expect(view()).not.toContain("搜索:");
    key("q"); expect(closed()).toBe(true);
  });
});

test("page hints follow the current focus, wide key names align by terminal cells and filtered Esc keeps context", async () => {
  const list = buildFlowHelpLines("list", 100).join("\n"), detail = buildFlowHelpLines("detail", 100).join("\n");
  expect(list).toContain("搜索任务");
  expect(list).not.toMatch(/Ctrl\+X|1 ?\/ ?2 ?\/ ?3|切换 1/);
  expect(detail).not.toContain("搜索任务");
  expect(detail).toContain("Ctrl+X");
  const kb = bindings({ "tui.select.up": ["界"], "tui.select.down": ["↓"] });
  const rows = buildFlowHelpLines("list", 90, kb);
  const column = (label: string) => Bun.stringWidth(rows.find(r => r.endsWith(label))!.split(label)[0]!);
  expect(column("向上")).toBe(21);
  expect(column("向下")).toBe(21);
  expect(resolveActions("list", kb).match("界")).toBe("up");
  await withFlow(undefined, (c, _room, closed) => {
    c.render(90);
    for (const k of ["/", "核对", "\r", "\r"]) c.handleInput(k);
    for (const width of [48, 72, 120]) {
      const lines = c.render(width);
      expect(lines.at(-2)).toContain("Esc 返回列表 · q 直接关闭");
      expect(lines.every(l => Bun.stringWidth(l) === width)).toBe(true);
    }
    c.handleInput("\x1b");
    expect(c.render(90).join("\n")).toContain("搜索: 核对");
    expect(closed()).toBe(false);
    c.handleInput("q"); expect(closed()).toBe(true);
  });
});

test("Role Studio home, draft and both help screens use the actual host keys, including modified confirmation", async () => {
  const cwd = temp(), globalRolesDir = path.join(cwd, "roles"), builtinRolesDir = path.resolve(import.meta.dir, "../../roles");
  const roles = () => discoverRoles({ cwd, globalRolesDir, builtinRolesDir });
  const kb = bindings({ "tui.select.confirm": ["ctrl+g"], "tui.select.cancel": ["ctrl+b"], "tui.select.down": ["ctrl+n"] });
  let tools = false, selection = 0, panels = 0, confirmations = 0;
  const ui = {
    notify() {},
    confirm() { confirmations++; return false; },
    select(_title: string, options: string[]) {
      selection++;
      if (selection === 1) return "高级路径与工具设置";
      if (selection === 2) return options.find(x => x.startsWith("可用工具列表:"));
      return "返回";
    },
    custom(factory: Factory) {
      panels++;
      let done = false, result: unknown;
      const c = factory({ requestRender() {} }, {}, kb, value => { done = true; result = value; });
      const view = () => c.render(110).join("\n");
      expect(view()).toContain("ctrl+g");
      expect(view()).toContain("ctrl+b");
      expect(view()).not.toMatch(/Enter|Esc/);
      c.handleInput("?");
      expect(view()).toContain("ctrl+n");
      expect(view()).toContain("ctrl+g");
      expect(view()).not.toMatch(/Enter|Esc/);
      c.handleInput("\x02");
      c.handleInput("\x1b"); c.handleInput("\r");
      expect(done).toBe(false);
      if (tools) {
        c.handleInput("z");
        c.handleInput("\x1b[103;5:2u"); expect(done).toBe(false);
        c.handleInput("\x07"); expect(result).toEqual([]);
      } else c.handleInput("\x02");
      expect(done).toBe(true);
      return result;
    },
  };
  const deps: RoleStudioDeps = {
    writes: studioRoleWrites,
    cwd, globalRolesDir, builtinRolesDir, ctx: { cwd, hasUI: true, ui }, pi: {},
    getRoles: roles, refreshRoles: roles, getActiveRoleId: () => null, async activateRole() {},
  };
  await openRoleStudioHome(deps);
  tools = true;
  await openRoleEditor("reviewer", deps);
  expect(panels).toBe(2);
  expect(confirmations).toBe(1);
  expect(existsSync(path.join(globalRolesDir, "reviewer.yaml"))).toBe(false);
});

test("a live remap owns its key across list, search, detail tabs and help without reviving the old default", async () => {
  const map = { "tui.select.confirm": ["alt+o"], "tui.select.cancel": ["1"] };
  await withFlow(bindings(map), (c, _room, closed) => {
    const frame = () => c.render(108).join("\n");
    expect(frame()).toContain("alt+o 详情");
    c.handleInput("\r");
    expect(frame()).toContain("Flow · ");
    c.handleInput("\x1bo");
    expect(frame()).toContain("[g 摘要]");
    c.handleInput("?");
    expect(frame()).not.toContain("搜索任务");
    c.handleInput("1"); c.handleInput("1");
    map["tui.select.confirm"] = ["y"];
    expect(frame()).toContain("y 详情");
    c.handleInput("/");
    c.handleInput("核对");
    c.handleInput("\x1b[121;1:2u");
    expect(frame()).toContain("核对▏");
    c.handleInput("y");
    expect(frame()).not.toContain("核对▏");
    expect(closed()).toBe(false);
  });
});

test("alternate editor bindings remain usable without reinstating explicitly disabled selection defaults", () => {
  const kb = bindings({
    "tui.select.confirm": [], "tui.input.submit": ["enter", "ctrl+g"],
    "tui.select.down": [], "tui.editor.cursorDown": ["down", "ctrl+n"],
  });
  for (const focus of ["role_list", "role_tools"] as const) {
    const a = resolveActions(focus, kb);
    expect(a.match("\r")).toBeNull();
    expect(a.match("\x1b[B")).toBeNull();
    expect(a.match("\x0e")).toBe("down");
    expect(a.match("\x07")).toBe(focus === "role_list" ? "edit" : "save");
    expect(a.hint("down")).toBe("ctrl+n");
  }
});
