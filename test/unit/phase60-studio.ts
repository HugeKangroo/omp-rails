import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { registerEnhanceCommands } from "../../src/omp/commands.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { listDefaultActiveRoles, parseRoleYaml } from "../../src/roles/loader.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
const read = (file: string) => readFileSync(file, "utf8");
const json = (file: string) => JSON.parse(read(file));
const write = (file: string, text: string) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text); };
type Panel = { render(width: number): string[]; handleInput(data: string): void };
type Factory = (tui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => Panel;

function studio() {
  const root = mkdtempSync(path.join(tmpdir(), "phase60-studio-"));
  const cwd = path.join(root, "project"), globalRolesDir = path.join(root, "roles"), pluginLockPath = path.join(root, "lock.json");
  const override = path.join(cwd, ".omp", "plugin-overrides.json");
  const roleFile = path.join(globalRolesDir, "reviewer.yaml");
  mkdirSync(cwd);
  const menus: string[][] = [], messages: string[] = [], confirmations: string[] = [], frames: string[] = [];
  const choices: string[] = [], edits: Array<string | undefined> = [], keys: string[][] = [];
  const command = new Map<string, (args: string, ctx: unknown) => Promise<unknown>>();
  const pi = {
    registerCommand(id: string, def: { handler: (args: string, ctx: unknown) => Promise<unknown> }) { command.set(id, def.handler); },
    sendMessage(msg: { content: string }) { messages.push(msg.content); },
    getAllTools: () => [{ name: "read" }, { name: "web_search" }, { name: "write" }],
  };
  const control = { trusted: true, confirm: () => true };
  const ctx = {
    cwd, hasUI: true, isProjectTrusted: () => control.trusted,
    sessionManager: { getSessionId: () => "studio", getBranch: () => [] },
    ui: {
      notify(message: string) { messages.push(message); },
      confirm(title: string, detail: string) { confirmations.push(title + detail); return control.confirm(); },
      editor() { return edits.shift(); },
      select(_title: string, rows: string[]) {
        menus.push(rows);
        const prefix = choices.shift();
        if (!prefix) return;
        const picked = rows.find(row => row.startsWith(prefix));
        if (!picked) throw new Error("Missing menu item " + prefix + " in " + rows.join(", "));
        return picked;
      },
      custom: undefined as undefined | ((factory: Factory) => unknown),
    },
  };
  const options = { globalRolesDir, pluginLockPath, builtinRolesDir: path.resolve(import.meta.dir, "../../roles") };
  const hub = createWorkspaceHub(pi, options);
  cleanup.push(() => { hub.disposeAll(); rmSync(root, { recursive: true, force: true }); });
  registerEnhanceCommands(pi, hub, options);
  const ws = hub.getWorkspace(ctx);
  function overlay() {
    ctx.ui.custom = factory => {
      let result: unknown, done = false;
      const panel = factory({ requestRender() {} }, {}, undefined, value => { result = value; done = true; });
      for (const width of [38, 100]) {
        const rows = panel.render(width);
        expect(rows.every(line => Bun.stringWidth(line) === width)).toBe(true);
        frames.push(rows.join("\n"));
      }
      for (const key of keys.shift() ?? ["\x1b"]) panel.handleInput(key);
      if (!done) throw new Error("Panel did not finish");
      return result;
    };
  }
  async function run(args = "edit reviewer") {
    await command.get("role")!(args, ctx);
    expect(messages.filter(m => /Missing menu item|Panel did not finish/.test(m))).toEqual([]);
    expect(choices).toHaveLength(0);
    expect(keys).toHaveLength(0);
  }
  return {
    root, ws, control, ui: ctx.ui, overlay, run, roleFile, override, pluginLockPath, menus, messages, confirmations, frames, choices, edits, keys,
    saved: () => parseRoleYaml(read(roleFile), "global", roleFile),
  };
}

const advanced = "高级路径与工具设置", tools = "可用工具列表", custom = "切换为自定义工具清单";
const packs = "特化包开关", local = "当前项目覆盖", global = "全局插件设置", save = "保存特化包设置";

test("Studio keyboard drafts retain capability groups until explicit conversion, including dismissal and rejection", async () => {
  const f = studio();
  f.overlay();
  f.choices.push(advanced, tools, tools);
  f.keys.push(["\r"], [" ", "\x1b"]);
  await f.run();
  expect(existsSync(f.roleFile)).toBe(false);
  expect(f.confirmations).toHaveLength(0);
  f.choices.push(advanced, tools);
  f.keys.push(["j", " ", "\r"]);
  await f.run();
  expect(f.saved().permissions.capabilities).toEqual(["fs_read", "subagent_read"]);
  expect(f.saved().permissions.tools).toBeUndefined();
  const before = read(f.roleFile);
  f.control.confirm = () => false;
  f.choices.push(advanced, custom);
  f.keys.push(["\r"]);
  await f.run();
  expect(read(f.roleFile)).toBe(before);
  expect(f.confirmations.at(-1)).toContain("转为显式工具列表");
  f.control.confirm = () => true;
  f.choices.push(advanced, custom);
  f.keys.push(["\r"]);
  await f.run();
  expect(f.saved().permissions.tools).toEqual(["read"]);
  expect(f.saved().permissions.capabilities).toBeUndefined();
});

test("Studio select fallback preserves mixed permissions, independent verification and exit contracts", async () => {
  const f = studio();
  write(f.roleFile, [
    "id: reviewer", "independent_verification: true", "stance: review", "method: [inspect]",
    "permissions: {capabilities: [fs_read], tools: [extra], deny_tools: [grep]}",
    "exit: {required_checks: [existing]}",
  ].join("\n"));
  const before = read(f.roleFile);
  f.choices.push(advanced, tools, "✓ 保存工具勾选");
  await f.run();
  expect(read(f.roleFile)).toBe(before);
  f.choices.push(advanced, tools, "web_read", "✓ 保存工具勾选", "返回", "角色立场", "工作方法", "必用工具", "必交产物");
  f.edits.push("独立复核\n引用来源", "读取\n核查", "read\nweb_search", "报告,最终.md\nnotes with spaces.txt");
  await f.run();
  const r = f.saved();
  expect(r.independentVerification).toBe(true);
  expect(r.permissions).toMatchObject({ capabilities: ["fs_read", "web_read"], tools: ["extra"], denyTools: ["grep"] });
  expect(r.stance).toBe("独立复核\n引用来源");
  expect(r.method).toEqual(["读取", "核查"]);
  expect(r.exit).toMatchObject({ requiredChecks: ["existing"], requiredTools: ["read", "web_search"], requiredArtifacts: ["报告,最终.md", "notes with spaces.txt"] });
  f.choices.push("角色立场", "工作方法", "必用工具", "必交产物");
  f.edits.push(undefined, " ", "", "");
  await f.run();
  expect(f.saved().stance).toBe(r.stance);
  expect(f.saved().method).toEqual(r.method);
  expect(f.saved().exit.requiredTools).toBeUndefined();
  expect(f.saved().exit.requiredArtifacts).toBeUndefined();
});

test("Studio p shortcut toggles the global string setting, project override, empty pool and inheritance", async () => {
  const f = studio();
  const other = { plugins: { other: { version: "1" } }, settings: { other: { key: 1 }, "omp-enhance": { flowMaxRepairRounds: 3 } } };
  write(f.pluginLockPath, JSON.stringify(other));
  f.overlay();
  f.keys.push(["p"]);
  f.choices.push(global, "[ ] software", save);
  await f.run("");
  expect(f.frames.join("\n")).toContain("p 特化包");
  expect(json(f.pluginLockPath)).toMatchObject(other);
  expect(json(f.pluginLockPath).settings["omp-enhance"].enabledPacks).toBe("software");
  expect(listDefaultActiveRoles(f.ws.roles, f.ws.settings.enabledPacks).some(r => r.id === "dev")).toBe(true);
  write(f.override, JSON.stringify({ settings: { "omp-enhance": { showStatusBar: false } } }));
  f.keys.push(["p"]);
  f.choices.push(local, "[ ] ml-algo", save);
  await f.run("");
  expect(f.ws.settings.enabledPacks).toEqual(["software", "ml-algo"]);
  f.keys.push(["p"]);
  f.choices.push(local, "清空勾选", save);
  await f.run("");
  expect(f.ws.settings.enabledPacks).toEqual([]);
  expect(json(f.override).settings["omp-enhance"].enabledPacks).toBe("");
  f.keys.push(["p"]);
  f.choices.push(local, "移除本目录覆盖");
  await f.run("");
  expect(json(f.override).settings["omp-enhance"]).toEqual({ showStatusBar: false });
  expect(f.ws.settings.enabledPacks).toEqual(["software"]);
});

test("Studio refuses untrusted, stale, malformed or redirected pack writes and honours cancelled confirmation", async () => {
  const f = studio();
  f.control.trusted = false;
  f.choices.push(packs);
  await f.run("");
  expect(f.menus.some(m => m.includes(global) && !m.includes(local))).toBe(true);
  f.control.trusted = true;
  f.control.confirm = () => false;
  f.choices.push(packs, local, "[ ] software", save);
  await f.run("");
  expect(existsSync(f.override)).toBe(false);
  f.control.confirm = () => { f.control.trusted = false; return true; };
  f.choices.push(packs, local, "[ ] software", save);
  await f.run("");
  expect(existsSync(f.override)).toBe(false);
  f.control.trusted = true;
  f.control.confirm = () => { write(f.override, "{}"); return true; };
  f.choices.push(packs, local, "[ ] software", save);
  await f.run("");
  expect(read(f.override)).toBe("{}");
  write(f.override, "{bad");
  f.choices.push(packs, local);
  await f.run("");
  expect(read(f.override)).toBe("{bad");
  const target = path.join(f.root, "outside.json");
  write(target, "{}");
  rmSync(f.override);
  symlinkSync(target, f.override);
  f.choices.push(packs, local);
  await f.run("");
  expect(read(target)).toBe("{}");
  expect(f.messages.join("\n")).toContain("普通配置文件");
});


test("a dismissed tool overlay cannot remove restrictions and multiline method entries retain their boundaries", async () => {
  const f = studio();
  f.ui.custom = () => undefined;
  f.choices.push(advanced, tools);
  await f.run();
  expect(f.confirmations).toHaveLength(0);
  expect(existsSync(f.roleFile)).toBe(false);
  write(f.roleFile, 'id: reviewer\nstance: review\nmethod: ["one\\ntwo", "three"]\npermissions: {capabilities: [fs_read]}\n');
  f.choices.push("工作方法", "工作方法");
  f.edits.push('["one\\ntwo", "four"]', "[true]");
  await f.run();
  expect(f.saved().method).toEqual(["one\ntwo", "four"]);
  expect(f.saved().permissions).toEqual({ capabilities: ["fs_read"] });
});

test("global pack edits start from global settings and report a still-effective project override", async () => {
  const f = studio();
  write(f.pluginLockPath, JSON.stringify({ settings: { "omp-enhance": { enabledPacks: "software,legacy" } } }));
  write(f.override, JSON.stringify({ settings: { "omp-enhance": { enabledPacks: "optimizer" } } }));
  f.choices.push(packs, global, "[✓] software", save);
  await f.run("");
  expect(json(f.pluginLockPath).settings["omp-enhance"].enabledPacks).toBe("legacy");
  expect(f.ws.settings.enabledPacks).toEqual(["optimizer"]);
  expect(f.messages.at(-1)).toContain("optimizer");
  expect(f.messages.at(-1)).toContain(f.override);
});
