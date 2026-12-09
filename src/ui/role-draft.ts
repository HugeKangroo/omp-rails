import { readFileSync } from "node:fs";
import path from "node:path";
import { resolveMcpGrant } from "../core/capabilities.ts";
import { isInternalRole } from "../core/policy.ts";
import type { RoleSpec } from "../core/types.ts";
import { parseRoleYaml, serializeRoleYaml } from "../roles/loader.ts";
import { roleDefinitions } from "../roles/role-files.ts";
import { permissionChanges } from "./role-permissions.ts";
import type { RoleStudioDeps } from "./role-studio.ts";

type Scope = "project" | "global";
export const targetDirFor = (deps: RoleStudioDeps, scope: Scope) =>
  scope === "project" ? path.join(deps.cwd, ".omp", "roles") : deps.globalRolesDir;

export function stripRoleDraft(role: RoleSpec): Omit<RoleSpec, "source" | "filePath" | "contentSha256"> {
  const { source, filePath, contentSha256, ...draft } = role;
  return structuredClone(draft);
}

export function fallbackFile(role: RoleSpec, deps: RoleStudioDeps) {
  const files = roleDefinitions(deps.globalRolesDir, role.id);
  if (role.source === "project") files.push(...roleDefinitions(targetDirFor(deps, "project"), role.id));
  for (let i = files.lastIndexOf(role.filePath) - 1; i >= 0; i--) {
    const file = files[i]!, global = path.relative(deps.globalRolesDir, file).split(path.sep)[0] !== "..";
    try {
      parseRoleYaml(readFileSync(file, "utf8"), global ? "global" : "project", file);
      return { file, global };
    } catch { /* Discovery also skips invalid user definitions. */ }
  }
  return undefined;
}

export async function verifySaved(deps: RoleStudioDeps, saved: RoleSpec) {
  const current = deps.refreshRoles().get(saved.id);
  const ui = deps.ctx.ui;
  if (saved.source === "project" && deps.isProjectTrusted === false) {
    ui.notify?.(`已写入项目目录 ${saved.filePath}，但当前目录尚未信任，暂不生效；请先执行 /coord trust ${deps.cwd}。`, "warning");
    return false;
  }
  if (current?.filePath !== saved.filePath || current.contentSha256 !== saved.contentSha256) {
    ui.notify?.(`已写入 ${saved.filePath}，但编辑未生效。请核对优先级和内容，当前来源为 ${current?.filePath ?? "无"}。`, "warning");
    return false;
  }
  if (deps.getActiveRoleId() === saved.id) await deps.activateRole(saved.id);
  return true;
}

export function roleDraft(deps: RoleStudioDeps, role: RoleSpec, scope: Scope) {
  const guard = deps.writes.bindRoleWrite(deps, scope, role);
  const dir = targetDirFor(deps, scope);
  const file = role.source === scope ? role.filePath : roleDefinitions(dir, role.id).at(-1) ?? path.join(dir, role.id + ".yaml");
  type Draft = ReturnType<typeof stripRoleDraft>;
  let pending: { spec: Draft; yaml?: string } | undefined;
  const session = {
    guard, file, scope,
    get dirty() { return pending !== undefined; },
    get yaml() { return pending?.yaml; },
    get role(): RoleSpec { return pending ? { ...role, ...pending.spec } : role; },
    stageYaml(parsed: RoleSpec, yaml: string) { pending = { spec: stripRoleDraft(parsed), yaml }; },
    async persist(edit?: (draft: Draft) => void) {
      const spec = pending?.spec ?? stripRoleDraft(role);
      if (edit) { edit(spec); pending = { spec }; }
      try {
        const saved = pending?.yaml !== undefined
          ? deps.writes.saveYaml(role.id, dir, scope, pending.yaml, guard)
          : deps.writes.saveRoleSpec(spec, dir, { globalRolesDir: deps.globalRolesDir, guard });
        pending = undefined;
        return await verifySaved(deps, saved);
      } catch (error) {
        deps.ctx.ui.notify?.(String(error), "warning");
        return false;
      }
    },
  };
  return session;
}

export async function editYaml(deps: RoleStudioDeps, session: ReturnType<typeof roleDraft>) {
  const { role, scope, file } = session, ui = deps.ctx.ui;
  if (typeof ui?.editor !== "function") {
    ui?.notify?.("当前宿主环境未提供内置编辑器，请直接编辑角色 YAML 文件：" + file, "warning");
    return;
  }
  let yaml = session.yaml ?? (role.source === scope && !session.dirty
    ? readFileSync(role.filePath, "utf8") : serializeRoleYaml(stripRoleDraft(role)));
  while (true) {
    const edited = await ui.editor(`YAML · ${file} (${scope})`, yaml);
    if (edited === undefined) return;
    yaml = String(edited);
    let parsed: RoleSpec;
    try {
      parsed = parseRoleYaml(yaml, scope, file);
      if (isInternalRole(parsed)) throw new Error("Role Studio cannot mark user-visible roles as internal: true.");
    } catch (error) {
      ui.notify?.(error instanceof Error ? error.message : String(error), "warning");
      continue;
    }
    const mcp = (r: RoleSpec) => {
      const grant = resolveMcpGrant(r.permissions);
      return JSON.stringify([grant, grant === "all" && r.permissions.denyTools?.filter(t => t.startsWith("mcp_"))]);
    };
    if (mcp(role) !== mcp(parsed)) {
      const message = permissionChanges(role, deps, parsed.permissions, file);
      if (await ui.confirm?.("确认修改 MCP 授权？", message) !== true) return;
    }
    session.stageYaml(parsed, yaml);
    await session.persist();
    return;
  }
}
