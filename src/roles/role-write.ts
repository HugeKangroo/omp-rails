import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import path from "node:path";
import { checkRoleExitSatisfiability } from "../core/authority.ts";
import { bindConfigDir, configFileIdentity, configPath, replaceConfig, withConfigLocks } from "../core/config-write.ts";
import { canRoleDispatch, isInternalRole } from "../core/policy.ts";
import type { RoleSpec } from "../core/types.ts";
import { inferRoleSource, roleConfigRoot, roleDefinitions } from "./role-files.ts";
import { parseRoleYaml, ROLE_ID_PATTERN } from "./serializer.ts";

type Scope = "project" | "global";
type Origin = {
  cwd: string; globalRolesDir: string; isProjectTrusted?: boolean;
  refreshRoles: () => Map<string, RoleSpec>;
};
export interface RoleGuard {
  scope: Scope;
  origin?: RoleSpec;
  roots: string[];
  check: (dir: string, id: string, file: string) => void;
}

function validateId(id: string) {
  if (!ROLE_ID_PATTERN.test(id)) throw new Error('Invalid role id "' + id + '"');
}
function version(file: string) {
  const identity = configFileIdentity(file);
  if (!identity) return;
  return [file, identity.id, createHash("sha256").update(readFileSync(file)).digest("hex")];
}

function snapshot(dir: string, id?: string) {
  const checkDir = bindConfigDir(dir, roleConfigRoot(dir));
  const current = () => id ? JSON.stringify(roleDefinitions(dir, id, true).map(version)) : "";
  const original = current();
  return () => {
    checkDir();
    if (current() !== original) throw new Error("角色文件已变更，已放弃保存。请重新打开核对差异 · " + dir);
  };
}

function checkScopes(project: string, global: string) {
  const canonical = (dir: string) => existsSync(dir) ? realpathSync(dir) : configPath(dir);
  const p = canonical(project), g = canonical(global);
  if (p === g || p.startsWith(g + path.sep) || g.startsWith(p + path.sep)) {
    throw new Error("项目与全局角色目录重叠，无法安全写入。");
  }
}

const key = (r?: RoleSpec) => r && JSON.stringify([r.id, r.source, r.filePath, r.contentSha256, r.pack]);

// Capture before any interactive await. Invalid destinations still allow
// browsing or switching scopes, but cannot be used for a write.
export function bindRoleWrite(host: Origin, scope: Scope, role?: RoleSpec): RoleGuard {
  const project = path.join(host.cwd, ".omp", "roles"), global = host.globalRolesDir;
  const target = scope === "project" ? project : global;
  const roots = [target];
  try {
    checkScopes(project, global);
    const trusted = host.isProjectTrusted, original = key(role), source = role && version(role.filePath);
    const other = scope === "global" ? project : global;
    // Observe changes to the other scope, even when it is read-only to us.
    const relevant = other === global || trusted !== false;
    const otherPresent = relevant && existsSync(other);
    if (otherPresent && scope === "project") roots.push(other);
    const checks = [snapshot(target, role?.id)];
    if (otherPresent) checks.push(snapshot(other, role?.id));
    return {
      scope, roots, origin: role,
      check(dir, id, file) {
        if (configPath(dir) !== configPath(target)) throw new Error("角色保存范围已变更。");
        checkScopes(project, global);
        bindConfigDir(dir, roleConfigRoot(dir));
        const roles = host.refreshRoles();
        if (host.globalRolesDir !== global || (relevant && existsSync(other) !== otherPresent)) {
          throw new Error("角色目录已变更，请重新打开核对作用域。");
        }
        if (host.isProjectTrusted !== trusted) throw new Error("项目信任已变更，请重新打开角色。");
        if (!role) { for (const check of checks) check(); return; }
        const current = roles.get(role.id);
        if (key(current) !== original || JSON.stringify(version(role.filePath)) !== JSON.stringify(source)) {
          const describe = (r: RoleSpec) => r.filePath + " · " + r.contentSha256.slice(0, 12) + " · " + JSON.stringify(r.permissions);
          throw new Error("角色来源或版本已变更，请重新打开核对差异 · " + describe(role) + " → " + (current ? describe(current) : "已删除"));
        }
        for (const check of checks) check();
        if (id === role.id && role.source === scope && configPath(file) !== configPath(role.filePath)) {
          throw new Error("实际角色来源与保存目标不符，已放弃写入 · " + file);
        }
      },
    };
  } catch (error) {
    return { scope, roots: [], check() { throw error; } };
  }
}

function mutate<T>(dir: string, id: string, guard: RoleGuard | undefined, run: (file: string, check: () => void) => T): T {
  validateId(id);
  const files = roleDefinitions(dir, id, true);
  const origin = guard?.origin;
  const file = origin?.id === id && origin.source === guard?.scope && files.includes(origin.filePath)
    ? origin.filePath : files.at(-1) ?? path.join(dir, id + ".yaml");
  guard?.check(dir, id, file);
  const unchanged = snapshot(dir, id);
  return withConfigLocks(guard?.roots ?? [dir], locked => {
    const check = () => {
      guard?.check(dir, id, file);
      unchanged();
      locked();
    };
    check();
    return run(file, check);
  }, roleConfigRoot);
}

export function removeRole(id: string, dir: string, guard?: RoleGuard): string | undefined {
  validateId(id);
  bindConfigDir(dir, roleConfigRoot(dir));
  if (!existsSync(dir)) {
    guard?.check(dir, id, path.join(dir, id + ".yaml"));
    return;
  }
  return mutate(dir, id, guard, (file, check) => {
    if (!configFileIdentity(file)) return;
    check();
    unlinkSync(file);
    return file;
  });
}

export function writeRole(id: string, dir: string, text: string, options?: {
  globalRolesDir?: string; guard?: RoleGuard; overwrite?: boolean; scope?: Scope; visibleOnly?: boolean;
}): RoleSpec {
  const source = options?.guard?.scope ?? options?.scope ?? inferRoleSource(dir, options?.globalRolesDir);
  return mutate(dir, id, options?.guard, (file, check) => {
    const existing = configFileIdentity(file);
    const origin = options?.guard?.origin;
    if (existing && origin?.id === id && origin.source !== source) {
      throw new Error("另一作用域已有独立定义，已放弃覆盖。请在该定义生效的作用域编辑 · " + file);
    }
    if (existing && options?.overwrite === false) throw new Error("Role file already exists: " + file);
    // Legacy programmatic saves canonicalize a sole .yml. Interactive
    // editing binds the exact source, preserving shadowed definitions.
    const migrate = !options?.guard && file.endsWith(".yml");
    const before = migrate && JSON.stringify(version(file));
    const target = migrate ? file.slice(0, -4) + ".yaml" : file;
    const role = parseRoleYaml(text, source, target);
    if (options?.visibleOnly && isInternalRole(role)) throw new Error("Role Studio cannot mark user-visible roles as internal: true.");
    if (!isInternalRole(role)) {
      const sat = checkRoleExitSatisfiability(role, canRoleDispatch(role) ? "foreground" : "stage");
      if (!sat.ok) {
        throw new Error(`角色 "${role.id}" 的权限配置无法满足出口契约：${sat.reasons.join("；")}`);
      }
    }
    replaceConfig(target, text, check);
    if (migrate) {
      if (JSON.stringify(version(file)) !== before) throw new Error("旧版角色文件已变更，保留原文件 · " + file);
      unlinkSync(file);
    }
    return role;
  });
}
