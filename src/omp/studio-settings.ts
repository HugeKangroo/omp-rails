import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isInternalRole } from "../core/policy.ts";
import { loadEnhanceSettings, PLUGIN_NAME, resolveDefaultPluginLockPath } from "../core/settings.ts";
import { cloneRoleSpec, deleteCustomRole, parseRoleYaml, resetRoleOverride, saveRoleSpec, scaffoldRoleFile } from "../roles/loader.ts";
import type { PackSettings } from "../ui/role-packs.ts";
import type { RoleStudioDeps } from "../ui/role-studio.ts";
import type { ManagedWorkspace } from "./workspace.ts";

function replaceFile(file: string, text: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { flag: "wx", mode: lstatSync(file, { throwIfNoEntry: false })?.mode ?? 0o600 });
    renameSync(temp, file);
  } finally { rmSync(temp, { force: true }); }
}

export const studioRoleWrites: RoleStudioDeps["writes"] = {
  scaffoldRoleFile, cloneRoleSpec, deleteCustomRole, resetRoleOverride, saveRoleSpec,
  saveYaml(id, dir, scope, yaml) {
    const file = path.join(dir, id + ".yaml");
    const role = parseRoleYaml(yaml, scope, file);
    if (isInternalRole(role)) throw new Error("Role Studio cannot mark user-visible roles as internal: true.");
    replaceFile(file, yaml.endsWith("\n") ? yaml : yaml + "\n");
    rmSync(path.join(dir, id + ".yml"), { force: true });
  },
};

function record(value: unknown, field: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} 格式错误，已保留原文件。`);
  return value as Record<string, unknown>;
}

function readSettings(file: string, project: boolean): string | undefined {
  if (project && lstatSync(path.dirname(file), { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("项目 .omp 是符号链接，无法安全写入。");
  }
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error(`仅能编辑普通配置文件 · ${file}`);
  return readFileSync(file, "utf8");
}

export function studioPackSettings(ws: ManagedWorkspace, ctx: unknown, pluginLockPath = resolveDefaultPluginLockPath()): PackSettings {
  function status() {
    ws.refresh(ctx);
    const source = ws.settingSources?.enabledPacks;
    return { enabled: ws.settings.enabledPacks ?? [], source: source?.filePath ?? "插件默认值", trusted: ws.isTrusted };
  }
  return {
    status,
    open(scope) {
      const project = scope === "project";
      const file = project ? path.join(ws.cwd, ".omp", "plugin-overrides.json") : pluginLockPath;
      const selection = () => {
        const active = status();
        if (project && !active.trusted) throw new Error("当前项目未受信任，已放弃项目覆盖。");
        return project ? active.enabled : loadEnhanceSettings({ cwd: ws.cwd, pluginLockPath, isProjectTrusted: false }).enabledPacks ?? [];
      };
      const selected = selection();
      const original = readSettings(file, project);
      const root = record(original === undefined ? (project ? {} : { plugins: {} }) : JSON.parse(original), file);
      const settings = record(root.settings, "settings");
      const plugin = record(settings[PLUGIN_NAME], PLUGIN_NAME);
      return {
        path: file, selected, overridden: Object.hasOwn(plugin, "enabledPacks"),
        save(value) {
          // Confirmation may outlive a trust decision, an inherited value or an edit in another window.
          if (JSON.stringify(selection()) !== JSON.stringify(selected) || readSettings(file, project) !== original) {
            throw new Error("设置已变更，请重新打开后确认。");
          }
          if (value === null) delete plugin.enabledPacks;
          else plugin.enabledPacks = value.join(",");
          settings[PLUGIN_NAME] = plugin;
          root.settings = settings;
          replaceFile(file, JSON.stringify(root, null, 2) + "\n");
          return status();
        },
      };
    },
  };
}
