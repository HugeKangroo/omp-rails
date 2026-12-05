import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { withConfigLocks } from "../../src/core/config-write.ts";
import { tmpdir } from "node:os";
import { resolveRoleActiveTools, roleAllowsMcp } from "../../src/core/policy.ts";
import { applyPhasePermissions, narrowRoleTools } from "../../src/core/scope.ts";
import { intersectStageTools } from "../../src/core/capabilities.ts";
import { parseRoleYaml, resetRoleOverride, scaffoldRoleFile } from "../../src/roles/loader.ts";
import { registerEnhanceCommands } from "../../src/omp/commands.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
const read = (f: string) => readFileSync(f, "utf8");
function write(f: string, text: string) {
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f, text);
}
const yaml = (permissions: string, id = "demo") => `id: ${id}\nstance: old\nmethod: [inspect]\npermissions: {${permissions}}\n`;
const writable = yaml("capabilities: [fs_read, fs_write, exec]");
const restricted = yaml('capabilities: [fs_read], writable: [], protected: ["**"]');
const tools = ["read", "mcp_safe", "mcp_other"];
const mcp = (role: ReturnType<typeof parseRoleYaml>) => resolveRoleActiveTools(role, [...tools, "mcp_future"], "stage").filter(t => t.startsWith("mcp_"));

function fixture(aliases = false) {
  const base = mkdtempSync(path.resolve(tmpdir(), "studio-authority-")), cwd = path.join(base, "proj");
  const homeLink = path.join(base, "config", ".omp");
  if (aliases) {
    mkdirSync(path.dirname(homeLink));
    mkdirSync(path.join(base, "dotfiles"));
    mkdirSync(path.join(base, "actual-project"));
    symlinkSync(path.join(base, "dotfiles"), homeLink);
    symlinkSync(path.join(base, "actual-project"), cwd);
  }
  const globalRolesDir = aliases ? path.join(homeLink, "enhance", "roles") : path.join(base, "roles"), local = path.join(cwd, ".omp/roles");
  const global = path.join(globalRolesDir, "demo.yaml"), project = path.join(local, "demo.yaml");
  mkdirSync(path.dirname(local), { recursive: true });
  const options = { globalRolesDir, pluginLockPath: path.join(base, "lock.json"), builtinRolesDir: path.resolve(import.meta.dir, "../../roles") };
  const messages: string[] = [], choices: string[] = [], confirmations: string[] = [];
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const pi = {
    getAllTools: () => tools.map(name => ({ name })),
    registerCommand(id: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) { commands.set(id, def.handler); },
    sendMessage(msg: { content: string }) { messages.push(msg.content); },
  };
  const control = { trusted: true, edit: (_initial?: string): string | undefined => "changed", input: () => "copy", select: (_title: string) => {}, confirm: () => true };
  const ui = {
    notify: (m: string) => { messages.push(m); },
    confirm(_title: string, text: string) { confirmations.push(text); return control.confirm(); },
    editor: (_title: string, initial: string) => control.edit(initial), input: () => control.input(),
    select(_title: string, rows: string[]) {
      control.select(_title);
      const choice = choices.shift();
      if (choice === undefined) return;
      const value = rows.find(r => r.startsWith(choice));
      if (!value) throw new Error("Missing choice " + choice);
      return value;
    },
  };
  const ctx = { cwd, hasUI: true, isProjectTrusted: () => control.trusted, sessionManager: { getSessionId: () => "studio", getBranch: () => [] }, ui };
  const hub = createWorkspaceHub(pi, options);
  cleanup.push(async () => { await hub.disposeAll(); rmSync(base, { recursive: true, force: true }); });
  registerEnhanceCommands(pi, hub, options);
  const ws = hub.getWorkspace(ctx);
  async function invoke(args: string, ...keys: string[]) {
    choices.push(...keys);
    await commands.get("role")!(args, ctx);
    expect(choices).toHaveLength(0);
    expect(messages.filter(m => m.includes("Missing choice"))).toEqual([]);
  }
  return { cwd, local, global, globalRolesDir, project, control, messages, confirmations, invoke,
    edit: (...keys: string[]) => invoke("edit demo", ...keys), effective: () => ws.refresh(ctx).get("demo")! };
}

const advanced = "高级路径与工具设置", list = "可用工具列表", save = "✓ 保存工具勾选";

test("removing the last selected MCP tool closes access, even when a local tool remains", async () => {
  for (const keepRead of [false, true]) {
    const f = fixture();
    write(f.global, yaml(`mcp: true, tools: [${keepRead ? "read, " : ""}mcp_safe]`));
    expect(mcp(f.effective())).toEqual(["mcp_safe"]);
    await f.edit(advanced, list, ...(keepRead ? ["mcp_safe", save] : ["[清空勾选]"]));
    expect(mcp(f.effective())).toEqual([]);
    expect(roleAllowsMcp(f.effective())).toBe(false);
    expect(f.confirmations.at(-1)).toContain("MCP 关闭");
  }
});

test("converting explicit all-MCP capability to tools freezes only current names and previews expansion", async () => {
  const f = fixture();
  write(f.global, yaml("capabilities: [mcp, fs_read]"));
  expect(mcp(f.effective())).toContain("mcp_future");
  await f.edit(advanced, "切换为自定义工具清单", save);
  expect(mcp(f.effective())).toEqual(["mcp_safe", "mcp_other"]);
  expect(roleAllowsMcp(f.effective())).toBe(true);
  expect(f.confirmations.at(-1)).toContain("mcp_other");
});

test("explicit deny, empty list, named and wildcard MCP agree in host, phase and delegation", () => {
  const role = (p: string) => parseRoleYaml(yaml(p), "global", "demo.yaml");
  const all = role("mcp: true, tools: [read]");
  const named = role("mcp: true, capabilities: [mcp], tools: [mcp_safe]");
  expect(mcp(all)).toContain("mcp_future");
  expect(mcp(named)).toEqual(["mcp_safe"]);
  for (const denied of ["mcp: true, tools: []", "mcp: true, tools: [], capabilities: [mcp]", "mcp: false, capabilities: [mcp]", "mcp: false, tools: [mcp_safe]", "mcp: false"]) {
    expect(mcp(role(denied))).toEqual([]);
    expect(roleAllowsMcp(role(denied))).toBe(false);
  }
  expect(mcp(intersectStageTools(all, named, false, false))).toEqual(["mcp_safe"]);
  expect(mcp(intersectStageTools(named, role("mcp: true, tools: [mcp_other]"), false, false))).toEqual([]);
  expect(mcp(intersectStageTools(all, all, false, false))).toContain("mcp_future");
  const only = role("capabilities: [mcp]");
  expect(mcp(intersectStageTools(only, only, false, false))).toContain("mcp_future");
  const denied = role("mcp: true, deny_tools: [mcp_safe]");
  expect(mcp(intersectStageTools(denied, named, false, false))).toEqual([]);
  expect(role("capabilities: [mcp], mcp: false").contentSha256).not.toBe(only.contentSha256);
  const narrow = narrowRoleTools(all, ["read"]);
  expect(narrow.ok && mcp(narrow.role)).toEqual([]);
  const phase = applyPhasePermissions(all, { id: "one", tools: ["read"] });
  expect(phase.ok && mcp(phase.role)).toEqual([]);
});

for (const trusted of [true, false]) test(`linked project cannot redirect edit, create, copy, delete or reset (trusted=${trusted})`, async () => {
  const f = fixture();
  f.control.trusted = trusted;
  write(f.global, restricted);
  symlinkSync(f.globalRolesDir, f.local);
  await f.edit(...(trusted ? [] : ["保存位置"]), "角色立场");
  expect(read(f.global)).toBe(restricted);
  await f.invoke("create another --project Demo");
  await f.invoke("copy demo copied --project");
  expect(existsSync(path.join(f.globalRolesDir, "another.yaml"))).toBe(false);
  expect(existsSync(path.join(f.globalRolesDir, "copied.yaml"))).toBe(false);
  await f.invoke("delete demo --project");
  expect(read(f.global)).toBe(restricted);
  expect(() => resetRoleOverride({ id: "demo", targetDir: f.local })).toThrow();
  expect(read(f.global)).toBe(restricted);
});

test("symlink swaps, including a colliding sibling, cannot redirect a pending edit or delete another file", async () => {
  const f = fixture();
  write(f.global, restricted);
  write(f.project, writable);
  f.control.edit = () => {
    renameSync(f.local, f.local + "-old");
    symlinkSync(f.globalRolesDir, f.local);
    return "redirected";
  };
  await f.edit("角色立场");
  expect(read(f.global)).toBe(restricted);
  symlinkSync(f.global, path.join(f.globalRolesDir, "demo.yml"));
  expect(() => scaffoldRoleFile({ id: "demo", description: "overwrite", targetDir: f.globalRolesDir, overwrite: true })).toThrow();
  expect(read(f.global)).toBe(restricted);
  expect(existsSync(path.join(f.globalRolesDir, "demo.yml"))).toBe(true);
});

test("editing stance cannot restore revoked permissions or cross a newly introduced override", async () => {
  const f = fixture();
  write(f.global, writable);
  f.control.edit = () => { write(f.global, restricted); return "stale"; };
  await f.edit("角色立场");
  expect(read(f.global)).toBe(restricted);
  expect(f.effective().permissions.capabilities).toEqual(["fs_read"]);
  f.control.edit = () => { write(f.project, writable); return "stale"; };
  await f.edit("角色立场");
  expect(read(f.global)).toBe(restricted);
  expect(read(f.project)).toBe(writable);
});

test("pending delete and reset refuse changed file or trust", async () => {
  const f = fixture();
  write(f.global, writable);
  f.control.confirm = () => { write(f.global, restricted); return true; };
  await f.edit("删除自定义角色");
  expect(read(f.global)).toBe(restricted);
  const override = path.join(f.local, "reviewer.yaml");
  write(override, yaml("tools: [read]", "reviewer"));
  f.control.confirm = () => { f.control.trusted = false; return true; };
  await f.invoke("edit reviewer", "恢复内置默认");
  expect(existsSync(override)).toBe(true);
});

test("pack edit and delete use the active source, leaving lower precedence definitions intact", async () => {
  const f = fixture();
  const packed = path.join(f.globalRolesDir, "packs/sample/demo.yaml");
  write(packed, writable);
  await f.edit("角色立场");
  expect(existsSync(f.global)).toBe(false);
  expect(f.effective().filePath).toBe(packed);
  expect(f.effective().stance).toBe("changed");
  write(f.global, restricted);
  await f.edit("删除自定义角色");
  expect(existsSync(packed)).toBe(false);
  expect(read(f.global)).toBe(restricted);
  expect(f.effective().filePath).toBe(f.global);
});

test("granting all via capability is explicit, previewed and reversible even from an empty list", async () => {
  const f = fixture();
  write(f.global, yaml("mcp: true, tools: []"));
  f.control.confirm = () => false;
  await f.edit(advanced, "添加能力组", "mcp ·", save);
  expect(mcp(f.effective())).toEqual([]);
  expect(f.confirmations.at(-1)).toContain("含未来新增");
  f.control.confirm = () => true;
  await f.edit(advanced, "添加能力组", "mcp ·", save);
  expect(mcp(f.effective())).toContain("mcp_future");
  await f.edit(advanced, list, "[清空勾选]");
  expect(mcp(f.effective())).toEqual([]);
});

test("raw YAML cannot silently turn named tools into a wildcard, or overwrite a concurrent revocation", async () => {
  const f = fixture(), original = yaml("mcp: true, tools: [read, mcp_safe]");
  write(f.global, original);
  f.control.edit = () => yaml("mcp: true, tools: [read]");
  f.control.confirm = () => false;
  await f.edit("编辑完整 YAML");
  expect(read(f.global)).toBe(original);
  expect(f.confirmations.at(-1)).toContain("含未来新增");
  f.control.confirm = () => { write(f.global, restricted); return true; };
  await f.edit("编辑完整 YAML");
  expect(read(f.global)).toBe(restricted);
});

test("renames, deletion and a byte-only change invalidate a pending editor", async () => {
  const f = fixture(), moved = path.join(f.globalRolesDir, "demo.yml");
  write(f.global, writable);
  f.control.edit = () => { renameSync(f.global, moved); return "stale"; };
  await f.edit("角色立场");
  expect(existsSync(f.global)).toBe(false);
  expect(read(moved)).toBe(writable);
  f.control.edit = () => { write(moved, writable + "# other window\n"); return "stale"; };
  await f.edit("角色立场");
  expect(read(moved)).toContain("# other window");
  f.control.edit = () => { rmSync(moved); return "stale"; };
  await f.edit("角色立场");
  expect(existsSync(moved) || existsSync(f.global)).toBe(false);
});

test("copy cannot revive permissions revoked while the wizard is open", async () => {
  const f = fixture();
  write(f.global, writable);
  f.control.input = () => { write(f.global, restricted); return "copied"; };
  await f.edit("拷贝为新角色", "global");
  expect(existsSync(path.join(f.globalRolesDir, "copied.yaml"))).toBe(false);
  expect(read(f.global)).toBe(restricted);
});

for (const trusted of [true, false]) test(`ordinary project save respects trust and effective precedence (trusted=${trusted})`, async () => {
  const f = fixture();
  f.control.trusted = trusted;
  write(f.global, restricted);
  await f.edit("保存位置", "角色立场");
  expect(read(f.global)).toBe(restricted);
  expect(read(f.project)).toContain("changed");
  expect(f.effective().filePath).toBe(trusted ? f.project : f.global);
  if (!trusted) expect(f.messages.join("\n")).toContain("尚未信任");
});

test("switching scope does not copy a writable project over an independent global restriction", async () => {
  const f = fixture();
  write(f.project, writable);
  write(f.global, restricted);
  await f.edit("保存位置", "角色立场");
  expect(read(f.global)).toBe(restricted);
  expect(read(f.project)).toBe(writable);
  expect(f.messages.join("\n")).toContain("独立定义");
});

test("YAML saves the active extension, reset reveals the next pack definition and finally the built-in", async () => {
  const f = fixture(), file = path.join(f.local, "packs/sample/reviewer.yaml"), sibling = file.replace(".yaml", ".yml");
  const content = yaml("tools: [read]", "reviewer");
  write(sibling, content);
  write(file, content);
  f.control.edit = () => content + "# exact source\n";
  await f.invoke("edit reviewer", "编辑完整 YAML");
  expect(read(file)).toContain("# exact source");
  expect(read(sibling)).toBe(content);
  await f.invoke("edit reviewer", "移除当前覆盖");
  expect(existsSync(file)).toBe(false);
  await f.invoke("edit reviewer", "角色立场");
  expect(existsSync(file)).toBe(false);
  expect(read(sibling)).toContain("# exact source");
  await f.invoke("edit reviewer", "恢复内置默认");
  expect(existsSync(sibling)).toBe(false);
});

test("a second Bun writer cannot bypass the configuration lock or remove the first writer's lock", async () => {
  const f = fixture();
  write(f.global, restricted);
  const loader = new URL("../../src/roles/loader.ts", import.meta.url).href;
  const child = () => Bun.spawnSync([process.execPath, "-e",
    `import { resetRoleOverride } from ${JSON.stringify(loader)};
     resetRoleOverride({ id: "demo", targetDir: ${JSON.stringify(f.globalRolesDir)} });`]);
  withConfigLocks([f.globalRolesDir], () => {
    for (let i = 0; i < 2; i++) {
      const result = child();
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain(".omp-enhance-write.lock");
      expect(read(f.global)).toBe(restricted);
    }
  });
  expect(child().exitCode).toBe(0);
  expect(existsSync(f.global)).toBe(false);
});

test("Studio saves through a configured outer alias without locking the project for a global role", async () => {
  const f = fixture(true);
  write(f.global, writable);
  write(path.join(f.local, ".omp-enhance-write.lock"), "another editor");
  await f.edit("角色立场");
  expect(f.effective().stance).toBe("changed");
  expect(read(path.join(f.local, ".omp-enhance-write.lock"))).toBe("another editor");
  rmSync(path.join(f.local, ".omp-enhance-write.lock"));
  write(f.project, writable);
  f.control.edit = () => "project alias";
  await f.edit("角色立场");
  expect(f.effective().stance).toBe("project alias");
});

for (const mode of ["field", "yaml", "delete", "reset"]) test("Studio stays in the editor after a write conflict · " + mode, async () => {
  const f = fixture(), id = mode === "reset" ? "reviewer" : "demo";
  const file = path.join(f.globalRolesDir, id + ".yaml"), lock = path.join(f.globalRolesDir, ".omp-enhance-write.lock");
  write(file, yaml("tools: [read]", id));
  write(lock, "other process");
  let failed = false, edits = 0;
  f.control.select = () => {
    if (!failed && f.messages.some(message => message.includes("配置写入冲突"))) {
      failed = true;
      expect(read(file)).toBe(yaml("tools: [read]", id));
      rmSync(lock);
    }
  };
  f.control.edit = initial => {
    edits++;
    if (mode === "yaml" && edits === 2) expect(initial).toContain("unsaved yaml");
    return mode === "yaml" ? yaml("tools: [read]").replace("stance: old", "stance: unsaved yaml") : "unsaved stance";
  };
  const keys = mode === "field" ? ["角色立场", "重试保存草稿"] : Array(2).fill(
    mode === "reset" ? "恢复内置默认" : mode === "yaml" ? "编辑完整 YAML" : "删除自定义角色",
  );
  await f.invoke("edit " + id, ...keys);
  expect(failed).toBe(true);
  if (mode === "field") expect(f.effective().stance).toBe("unsaved stance");
  else if (mode === "yaml") expect(f.effective().stance).toBe("unsaved yaml");
  else expect(existsSync(file)).toBe(false);
});

for (const first of ["yaml", "field"]) test("one retained draft survives changing editor after a write conflict · " + first, async () => {
  const f = fixture(), lock = path.join(f.globalRolesDir, ".omp-enhance-write.lock");
  write(f.global, writable);
  write(lock, "other process");
  let edits = 0;
  f.control.select = () => {
    if (f.messages.some(m => m.includes("配置写入冲突")) && existsSync(lock)) rmSync(lock);
  };
  f.control.edit = initial => {
    edits++;
    if (first === "yaml") return edits === 1 ? writable.replace("stance: old", "stance: retained") : "new step";
    if (edits === 1) return "retained";
    expect(initial).toContain("retained");
    return initial!.replace("retained", "retained and revised");
  };
  await f.edit(...(first === "yaml" ? ["编辑完整 YAML", "工作方法"] : ["角色立场", "编辑完整 YAML"]));
  expect(f.effective().stance).toBe(first === "yaml" ? "retained" : "retained and revised");
  if (first === "yaml") expect(f.effective().method).toEqual(["new step"]);
});
