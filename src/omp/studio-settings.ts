import { readFileSync } from "node:fs";
import path from "node:path";
import { bindConfigDir, configFileIdentity, globalConfigRoot, replaceConfig, withConfigLocks } from "../core/config-write.ts";
import { bindRoleWrite, writeRole } from "../roles/role-write.ts";
import { loadEnhanceSettings, PLUGIN_NAME, resolveDefaultPluginLockPath } from "../core/settings.ts";
import { cloneRoleSpec, deleteCustomRole, resetRoleOverride, saveRoleSpec, scaffoldRoleFile } from "../roles/loader.ts";
import type { PackSettings } from "../ui/role-packs.ts";
import type { RoleStudioDeps } from "../ui/role-studio.ts";
import type { ManagedWorkspace } from "./workspace.ts";

export const studioRoleWrites: RoleStudioDeps["writes"] = {
  bindRoleWrite, scaffoldRoleFile, cloneRoleSpec, deleteCustomRole, resetRoleOverride, saveRoleSpec,
  saveYaml(id, dir, scope, yaml, guard) {
    return writeRole(id, dir, yaml.endsWith("\n") ? yaml : yaml + "\n", { scope, guard, visibleOnly: true });
  },
};

function record(value: unknown, field: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} 格式错误，已保留原文件。`);
  return value as Record<string, unknown>;
}

function readSettings(file: string): string | undefined {
  return configFileIdentity(file) ? readFileSync(file, "utf8") : undefined;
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
      const dir = path.dirname(file), rootDir = project ? ws.cwd : globalConfigRoot(dir);
      const checkDir = bindConfigDir(dir, rootDir);
      const original = readSettings(file);
      const root = record(original === undefined ? (project ? {} : { plugins: {} }) : JSON.parse(original), file);
      const settings = record(root.settings, "settings");
      const plugin = record(settings[PLUGIN_NAME], PLUGIN_NAME);
      return {
        path: file, selected, overridden: Object.hasOwn(plugin, "enabledPacks"),
        save(value) {
          // Confirmation may outlive a trust decision, an inherited value or an edit in another window.
          const check = () => {
            checkDir();
            if (JSON.stringify(selection()) !== JSON.stringify(selected) || readSettings(file) !== original) {
              throw new Error("设置已变更，请重新打开后确认。");
            }
          };
          check();
          if (value === null) delete plugin.enabledPacks;
          else plugin.enabledPacks = value.join(",");
          settings[PLUGIN_NAME] = plugin;
          root.settings = settings;
          withConfigLocks([dir], locked => replaceConfig(file, JSON.stringify(root, null, 2) + "\n", () => {
            check();
            locked();
          }), () => rootDir);
          return status();
        },
      };
    },
  };
}
