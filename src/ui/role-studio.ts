import { editPermissions, permissionSummary } from "./role-permissions.ts";
import { roleFields, editRoleField } from "./role-fields.ts";
import { editRolePacks, type PackSettings } from "./role-packs.ts";
import { resolveActions } from "./overlay-actions.ts";
import { studioFooter, studioHelp } from "./overlay-hints.ts";
import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import type { EnhanceSettings, RoleSpec, RoleThinkingLevel } from "../core/types.ts";
import { splitBraceSafeGlobs } from "../core/fs.ts";
import { canRoleDispatch, DEFAULT_READONLY_TOOLS, isInternalRole, isRoleReadOnly, READONLY_SUBAGENTS } from "../core/policy.ts";
import { DEFAULT_ENHANCE_SETTINGS, resolveDefaultRoleId } from "../core/settings.ts";
import { hasBuiltinRole, listUserVisibleRoles, ROLE_THINKING_LEVELS, serializeRoleYaml } from "../roles/loader.ts";
import { computeScrollWindow, padLeftCell as padCell, parseOverlayKey } from "./kit.ts";

export { parseOverlayKey };

type RoleWrites = Pick<typeof import("../roles/loader.ts"), "scaffoldRoleFile" | "cloneRoleSpec" | "deleteCustomRole" | "resetRoleOverride" | "saveRoleSpec">;
export interface RoleStudioDeps {
  writes: RoleWrites & { saveYaml: (id: string, dir: string, scope: "global" | "project", yaml: string) => void };
  packs?: PackSettings;
  cwd: string; globalRolesDir: string; builtinRolesDir?: string; pi: any; ctx: any; isProjectTrusted?: boolean;
  getRoles: () => Map<string, RoleSpec>; refreshRoles: () => Map<string, RoleSpec>; getSettings?: () => EnhanceSettings;
  getActiveRoleId: () => string | null; activateRole: (roleId: string | null) => Promise<void>; syncActiveRole?: () => Promise<void>;
}

const packsLabel = "特化包开关 (enabledPacks)";
const PINNED_MODELS = ["inherit", "@vision", "@advisor", "@default", "@smol", "@slow", "@plan", "@task"];
const PRESET_CHOICES = ["writable (允许修改工作区文件)", "readonly (纯只读验证，受保护路径 **)"];
export const roleGroupBadge = (role: RoleSpec, builtinDir?: string): string =>
  canRoleDispatch(role) ? "[总控入口]" : (role.pack ? `[特化:${role.pack}]` : (role.source === "builtin" || hasBuiltinRole(role.id, builtinDir) ? "[通用默认]" : "[自定义]"));
const targetDirFor = (deps: RoleStudioDeps, scope: "global" | "project"): string => scope === "project" ? path.join(deps.cwd, ".omp", "roles") : deps.globalRolesDir;
const hasGlobalRoleOverride = (roleId: string, globalRolesDir: string): boolean =>
  existsSync(path.join(globalRolesDir, `${roleId}.yaml`)) || existsSync(path.join(globalRolesDir, `${roleId}.yml`));
const isDefaultReadonlyToolList = (tools?: readonly string[]): boolean =>
  Boolean(tools && tools.length === DEFAULT_READONLY_TOOLS.length && DEFAULT_READONLY_TOOLS.every((t) => tools.includes(t)));
const warnUntrustedProjectSave = (deps: RoleStudioDeps, scope: "global" | "project", roleId: string): void => {
  if (scope === "project" && deps.isProjectTrusted === false) {
    deps.ctx?.ui?.notify?.(`已写入项目目录 .omp/roles/${roleId}.yaml，但当前目录尚未信任，暂不生效；请先执行 /coord trust ${deps.cwd}。`, "warning");
  }
};

export function stripRoleDraft(role: RoleSpec): Omit<RoleSpec, "source" | "filePath" | "contentSha256"> {
  const { source, filePath, contentSha256, ...draft } = role;
  return structuredClone(draft);
}

export function parseWritableGlobInput(raw: string): string[] | undefined {
  const t = raw.trim(), low = t.toLowerCase();
  if (t === "*" || t === "**" || low === "all" || low === "unrestricted") return undefined;
  return !t || low === "none" || t === "[]" || low === "readonly" ? [] : splitBraceSafeGlobs(t);
}

export function parseProtectedGlobInput(raw: string): string[] | undefined {
  const t = raw.trim(), low = t.toLowerCase();
  if (!t || low === "none" || t === "[]") return undefined;
  if (t === "*" || t === "**" || low === "all") return ["**"];
  const items = splitBraceSafeGlobs(t);
  return items.length > 0 ? items : undefined;
}

async function pickScope(ui: any, defaultScope: "global" | "project"): Promise<"global" | "project" | null> {
  const opts = defaultScope === "project" ? ["project (.omp/roles)", "global (~/.omp/enhance/roles)"] : ["global (~/.omp/enhance/roles)", "project (.omp/roles)"];
  const choice = await ui.select("保存位置", opts, { outline: true });
  return choice ? (choice.startsWith("project") ? "project" : "global") : null;
}

async function pickRoleModel(current: string | undefined, deps: RoleStudioDeps): Promise<string | null> {
  const ui = deps.ctx?.ui, customOpt = "自定义模型 ID 或 @role 别名...";
  const discovered: string[] = (Array.isArray(deps.ctx?.models?.list?.()) ? deps.ctx.models.list() : []).flatMap((m: any) => (m?.provider && m?.id ? [`${m.provider}/${m.id}`] : []));
  const choices = [...new Set([...PINNED_MODELS, ...discovered]), customOpt];
  const picked: string | undefined = await ui.select("选择角色绑定模型", choices, { outline: true, initialIndex: Math.max(0, choices.indexOf(current ?? "inherit")) });
  if (!picked) return null;
  if (picked !== customOpt) return picked;
  const custom = await ui.input("输入模型 ID 或 @role 别名 (如 @advisor、provider/model)", current ?? "");
  return custom === undefined ? null : (String(custom).trim() || "inherit");
}

export async function openCreateRoleWizard(deps: RoleStudioDeps, defaultScope: "global" | "project" = "global"): Promise<string | null> {
  const ui = deps.ctx?.ui, id = String((await ui.input("新建专员 ID (字母、数字、_ 或 -)", "")) ?? "").trim();
  if (!id) return null;
  if (id === "supervisor") { ui.notify?.('内置监控角色 "supervisor" 受系统保留，不可覆盖创建', "warning"); return null; }
  const rawDesc = await ui.input(`"${id}" 的一句话描述`, id);
  if (rawDesc === undefined) return null;
  const scope = await pickScope(ui, defaultScope);
  if (!scope) return null;
  const modeChoice = await ui.select("权限边界预设", PRESET_CHOICES, { outline: true });
  if (!modeChoice) return null;
  const pickedModel = await pickRoleModel("inherit", deps);
  if (pickedModel === null) return null;
  try {
    const created = deps.writes.scaffoldRoleFile({
      id, description: String(rawDesc).trim() || id, targetDir: targetDirFor(deps, scope),
      globalRolesDir: deps.globalRolesDir, readOnly: modeChoice.startsWith("readonly"), model: pickedModel === "inherit" ? undefined : pickedModel,
    });
    deps.refreshRoles(); ui.notify?.(`已创建专员角色 "${created.role.id}" [${created.source}]`, "info");
    warnUntrustedProjectSave(deps, scope, created.role.id);
    return created.role.id;
  } catch (err) { ui.notify?.(err instanceof Error ? err.message : String(err), "warning"); return null; }
}

export async function openCloneRoleWizard(sourceRole: RoleSpec, deps: RoleStudioDeps, defaultScope: "global" | "project" = "global"): Promise<string | null> {
  const ui = deps.ctx?.ui, newId = String((await ui.input(`基于 "${sourceRole.id}" 拷贝的新角色 ID`, `${sourceRole.id}-copy`)) ?? "").trim();
  if (!newId) return null;
  if (newId === "supervisor") { ui.notify?.('内置监控角色 "supervisor" 受系统保留', "warning"); return null; }
  const rawDesc = await ui.input(`"${newId}" 的一句话描述`, sourceRole.description || sourceRole.name);
  if (rawDesc === undefined) return null;
  const scope = await pickScope(ui, defaultScope);
  if (!scope) return null;
  try {
    const cloned = deps.writes.cloneRoleSpec({ sourceRole, newId, description: String(rawDesc).trim(), targetDir: targetDirFor(deps, scope), globalRolesDir: deps.globalRolesDir });
    deps.refreshRoles(); ui.notify?.(`已拷贝 "${sourceRole.id}" → "${cloned.role.id}" [${cloned.source}]`, "info");
    warnUntrustedProjectSave(deps, scope, cloned.role.id);
    return cloned.role.id;
  } catch (err) { ui.notify?.(err instanceof Error ? err.message : String(err), "warning"); return null; }
}

async function confirmAndDeleteRole(roleId: string, deps: RoleStudioDeps): Promise<boolean> {
  const ui = deps.ctx?.ui;
  if (hasBuiltinRole(roleId, deps.builtinRolesDir)) {
    ui.notify?.(`内置默认角色 "${roleId}" 不可删除（若修改过可在配置页选择「恢复内置默认」）`, "warning");
    return false;
  }
  const role = deps.getRoles().get(roleId);
  const delScope: "project" | "global" = role?.source === "project" ? "project" : "global";
  const hasGlobalFallback = delScope === "project" && (existsSync(path.join(deps.globalRolesDir, `${roleId}.yaml`)) || existsSync(path.join(deps.globalRolesDir, `${roleId}.yml`)));
  const fallbackNote = hasGlobalFallback ? `删除后将回退到全局定义 (${path.join(deps.globalRolesDir, `${roleId}.yaml`)})。` : "删除后该自定义角色将被永久移除。";
  const msg = `范围: [${delScope}]\n路径: ${role?.filePath ?? path.join(targetDirFor(deps, delScope), `${roleId}.yaml`)}\n${fallbackNote}`;
  if ((await ui.confirm?.(`删除 [${delScope}] 自定义角色 "${roleId}"`, msg)) !== true) return false;
  deps.writes.deleteCustomRole({ id: roleId, cwd: deps.cwd, globalRolesDir: deps.globalRolesDir, builtinRolesDir: deps.builtinRolesDir, scope: delScope });
  const roles = deps.refreshRoles();
  if (deps.syncActiveRole) await deps.syncActiveRole();
  else if (deps.getActiveRoleId() === roleId && !roles.has(roleId)) {
    await deps.activateRole(resolveDefaultRoleId(roles, deps.getSettings?.() ?? DEFAULT_ENHANCE_SETTINGS));
  }
  ui.notify?.(`已删除 [${delScope}] 自定义角色 "${roleId}"${roles.has(roleId) ? `（已回退为 [${roles.get(roleId)!.source}]）` : ""}`, "info");
  return true;
}

async function openAdvancedRoleSettings(
  roleId: string,
  scope: "global" | "project",
  deps: RoleStudioDeps,
  persist: (role: RoleSpec, fn: (draft: ReturnType<typeof stripRoleDraft>) => void) => void,
): Promise<void> {
  const ui = deps.ctx?.ui;
  const scopeLabel = scope === "project" ? "项目 (.omp/roles)" : "全局 (~/.omp/enhance/roles)";
  while (true) {
    const role = deps.refreshRoles().get(roleId);
    if (!role) return;
    const toolSummary = permissionSummary(role.permissions);
    const groups = Boolean(role.permissions.capabilities) || !role.permissions.tools;
    const choice: string | undefined = await ui.select(`高级路径与工具设置 · ${role.id}`, [
      `可用工具列表: ${toolSummary}`,
      groups ? "切换为自定义工具清单..." : "添加能力组（保留已有工具）...",
      `可写路径 Globs: ${role.permissions.writable ? `[${role.permissions.writable.join(", ") || "readonly"}]` : "*"}`,
      `受保护路径 Globs: ${role.permissions.protected?.length ? `[${role.permissions.protected.join(", ")}]` : "none"}`,
      `要求工具执行证据: ${role.exit.requireToolEvidence ? "开启" : "关闭"}`, "返回",
    ], { outline: true });
    if (!choice || choice === "返回") return;
    if (choice.startsWith("可用工具列表:") || choice.startsWith("切换为自定义") || choice.startsWith("添加能力组")) {
      const capabilities = choice.startsWith("可用工具列表:") ? groups : !groups;
      const permissions = await editPermissions(role, deps, scopeLabel, capabilities ? "capabilities" : "tools");
      if (permissions) {
        persist(role, d => { d.permissions = permissions; });
        if (deps.getActiveRoleId() === role.id) await deps.activateRole(role.id);
      }
    } else if (choice.startsWith("可写路径 Globs:")) {
      const raw = await ui.input("可写路径 Globs ('*' = 全部可写, 'none' = 纯只读, 或逗号分隔)", role.permissions.writable === undefined ? "*" : (role.permissions.writable.join(", ") || "none"));
      if (raw !== undefined) { const parsed = parseWritableGlobInput(String(raw)); persist(role, (d) => { if (parsed === undefined) delete d.permissions.writable; else d.permissions.writable = parsed; }); }
    } else if (choice.startsWith("受保护路径 Globs:")) {
      const raw = await ui.input("受保护路径 Globs ('*' = 全部保护, 'none' = 无保护, 或逗号分隔)", role.permissions.protected?.join(", ") || "none");
      if (raw !== undefined) { const parsed = parseProtectedGlobInput(String(raw)); persist(role, (d) => { if (!parsed?.length) delete d.permissions.protected; else d.permissions.protected = parsed; }); }
    } else if (choice.startsWith("要求工具执行证据:")) persist(role, (d) => { d.exit.requireToolEvidence = !role.exit.requireToolEvidence; });
  }
}

export async function openRoleEditor(roleId: string, deps: RoleStudioDeps, initialScope?: "global" | "project"): Promise<void> {
  const ui = deps.ctx?.ui;
  let currentId = roleId, scope: "global" | "project" = initialScope ?? (deps.getRoles().get(currentId)?.source === "project" ? "project" : "global");
  while (true) {
    const role = deps.refreshRoles().get(currentId);
    if (!role) return;
    if (isInternalRole(role)) { ui?.notify?.(`内部监控角色 "${role.id}" 不在 Role Studio 中编辑；请在 /settings → Plugins → omp-enhance 配置。`, "info"); return; }
    const builtin = hasBuiltinRole(role.id, deps.builtinRolesDir), isCoord = canRoleDispatch(role);
    const hasGlobalFallback = role.source === "project" && hasGlobalRoleOverride(role.id, deps.globalRolesDir);
    const resetLabel = hasGlobalFallback ? "移除项目覆盖 (回退到全局)" : "恢复内置默认";
    const permLabel = isRoleReadOnly(role) ? "纯只读 (readonly)" : (role.permissions.writable ? `受限可写 [${role.permissions.writable.join(", ")}]` : "可读写 (writable)");
    const choice: string | undefined = await ui.select(`Role Studio · ${roleGroupBadge(role, deps.builtinRolesDir)} ${role.id} [${role.source}] — ${role.description || role.name}`, [
      ...(isCoord ? [deps.getActiveRoleId() === role.id ? `当前会话已启用 (${role.id}) — 点击退回标准 OMP` : `在当前会话启用 "${role.id}"`] : []),
      `模型绑定: ${role.model ?? "inherit"}`, `推理档位: ${role.thinking ?? "inherit"}`, `权限边界预设: ${permLabel}`,
      "高级路径与工具设置", ...Object.keys(roleFields), ...(deps.packs ? [packsLabel] : []), "编辑完整 YAML...", "拷贝为新角色...",
      `保存位置: ${scope === "project" ? "项目 (.omp/roles)" : "全局 (~/.omp/enhance/roles)"}`,
      ...(builtin && role.source !== "builtin" ? [resetLabel] : []), ...(!builtin ? ["删除自定义角色"] : []), "返回",
    ], { outline: true });
    if (!choice || choice === "返回") return;
    const persist = (r: RoleSpec, fn: (draft: ReturnType<typeof stripRoleDraft>) => void): void => {
      const draft = stripRoleDraft(r); fn(draft);
      deps.writes.saveRoleSpec(draft, targetDirFor(deps, scope), { globalRolesDir: deps.globalRolesDir }); deps.refreshRoles();
      if (r.source === "project" && scope === "global") ui.notify?.(`已写入全局目录，但当前项目的 .omp/roles/${r.id}.yaml 优先级更高。`, "warning");
      warnUntrustedProjectSave(deps, scope, r.id);
    };
    if (choice.startsWith("在当前会话启用 ")) { await deps.activateRole(role.id); ui.notify?.(`已启用总控角色 "${role.id}"`, "info"); }
    else if (choice.startsWith("当前会话已启用 ")) { await deps.activateRole(null); ui.notify?.("已退回标准原生 OMP", "info"); }
    else if (choice.startsWith("模型绑定:")) {
      const picked = await pickRoleModel(role.model, deps);
      if (picked !== null) { persist(role, (d) => { if (picked === "inherit") delete d.model; else d.model = picked; }); if (deps.getActiveRoleId() === role.id) await deps.activateRole(role.id); }
    } else if (choice.startsWith("推理档位:")) {
      const picked: string | undefined = await ui.select("选择推理档位", [...ROLE_THINKING_LEVELS], { outline: true, initialIndex: Math.max(0, ROLE_THINKING_LEVELS.indexOf(role.thinking ?? "inherit")) });
      if (picked) { persist(role, (d) => { if (picked === "inherit") delete d.thinking; else d.thinking = picked as RoleThinkingLevel; }); if (deps.getActiveRoleId() === role.id) await deps.activateRole(role.id); }
    } else if (choice.startsWith("权限边界预设:")) {
      const preset = await ui.select("权限边界预设", PRESET_CHOICES, { outline: true });
      if (preset) {
        const ro = preset.startsWith("readonly");
        let clearedDefaultRo = false;
        persist(role, (d) => {
          if (ro) { d.permissions.writable = []; d.permissions.protected = ["**"]; }
          else {
            delete d.permissions.writable; delete d.permissions.protected;
            if (isDefaultReadonlyToolList(d.permissions.tools)) { delete d.permissions.tools; clearedDefaultRo = true; }
          }
        });
        ui.notify?.(ro ? `已切换 "${role.id}" 为纯只读预设（运行时仅允许只读工具，保留原工具白名单）` : `已切换 "${role.id}" 为可读写预设${clearedDefaultRo ? "（已恢复默认完整工具权限）" : ""}`, "info");
        if (deps.getActiveRoleId() === role.id) await deps.activateRole(role.id);
      }
    } else if (choice === "高级路径与工具设置") await openAdvancedRoleSettings(role.id, scope, deps, persist);
    else if (choice === packsLabel) await editRolePacks(deps);
    else if (Object.hasOwn(roleFields, choice)) {
      const edit = await editRoleField(ui, role, choice as keyof typeof roleFields);
      if (edit) {
        persist(role, edit);
        if (deps.getActiveRoleId() === role.id) await deps.activateRole(role.id);
      }
    } else if (choice === "编辑完整 YAML...") {
      let draftYaml = role.source === scope && existsSync(role.filePath) ? readFileSync(role.filePath, "utf8") : serializeRoleYaml(stripRoleDraft(role));
      while (true) {
        const edited = await ui.editor(`YAML · ${role.id}.yaml (${scope})`, draftYaml);
        if (edited === undefined) break;
        draftYaml = String(edited);
        try {
          deps.writes.saveYaml(role.id, targetDirFor(deps, scope), scope, draftYaml);
          deps.refreshRoles(); warnUntrustedProjectSave(deps, scope, role.id); if (deps.getActiveRoleId() === role.id) await deps.activateRole(role.id);
          break;
        } catch (err) { ui.notify?.(err instanceof Error ? err.message : String(err), "warning"); }
      }
    } else if (choice === "拷贝为新角色...") {
      const clonedId = await openCloneRoleWizard(role, deps, scope);
      if (clonedId) { currentId = clonedId; scope = deps.getRoles().get(clonedId)?.source === "project" ? "project" : "global"; }
    } else if (choice.startsWith("保存位置:")) scope = scope === "global" ? "project" : "global";
    else if (choice === resetLabel && builtin && role.source !== "builtin") {
      const resetScope = role.source === "project" ? "project" : "global";
      const confirmBody = hasGlobalFallback
        ? `确定移除 "${role.id}" 的项目覆盖并回退到全局覆盖吗？`
        : `确定移除 "${role.id}" 的${resetScope === "project" ? "项目" : "全局"}覆盖并恢复内置默认吗？`;
      if ((await ui.confirm?.(resetLabel, confirmBody)) === true) {
        deps.writes.resetRoleOverride({ id: role.id, targetDir: targetDirFor(deps, resetScope) });
        const refreshed = deps.refreshRoles().get(role.id);
        if (!refreshed) return;
        scope = refreshed.source === "project" ? "project" : "global";
        if (deps.getActiveRoleId() === role.id) await deps.activateRole(role.id);
      }
    } else if (choice === "删除自定义角色" && (await confirmAndDeleteRole(role.id, deps))) return;
  }
}

type OverlayAction =
  | { act: "activate" | "edit" | "copy" | "delete"; roleId: string }
  | { act: "new" | "off" | "packs" } | undefined;

function buildStudioDetailRows(sel: RoleSpec | undefined, builtinDir?: string): Array<{ text: string; style?: "head" | "accent" }> {
  if (!sel) return [{ text: "(无可用角色)", style: "head" }];
  const builtin = hasBuiltinRole(sel.id, builtinDir), isCoord = canRoleDispatch(sel);
  const subRule = isCoord ? "跨项目异步调度专员链 (/coord 总秘书)"
    : (sel.permissions.writable !== undefined || (sel.permissions.protected?.length ?? 0) > 0 ? `只读子代理 (${READONLY_SUBAGENTS.join(", ")})` : "全部 OMP 子代理");
  const layerNote = sel.pack ? `特化包:${sel.pack}` : (builtin ? "通用默认底座" : "自定义");
  return [
    { text: `${roleGroupBadge(sel, builtinDir)} ${sel.id} — ${sel.name} [${sel.source} · ${layerNote}${builtin ? " · 内置保护" : ""}]`, style: "head" },
    { text: sel.description || "(无描述)" },
    { text: `模型绑定: ${sel.model ?? "inherit (跟随会话)"} · 推理档位: ${sel.thinking ?? "inherit"}${sel.tier ? ` · 层级: ${sel.tier}` : ""}` },
    { text: `工具范围: ${permissionSummary(sel.permissions)}${isCoord ? " · 总控调度: 开启" : ""}` },
    { text: `必用工具: ${sel.exit.requiredTools?.join(", ") || "无"} · 必交产物: ${sel.exit.requiredArtifacts?.join(", ") || "无"}` },
    { text: `委派规则: ${subRule}` },
    { text: `可写路径: ${sel.permissions.writable ? (sel.permissions.writable.join(", ") || "只读 []") : "*"} · 受保护: ${sel.permissions.protected?.join(", ") || "无"}` },
    { text: `角色准则: ${sel.stance.trim().replace(/\s+/g, " ")}` },
    ...sel.method.slice(0, 2).map((m, idx) => ({ text: `${idx + 1}. ${m}` })),
  ];
}

export async function openRoleStudioHome(deps: RoleStudioDeps): Promise<void> {
  const ui = deps.ctx?.ui;
  let cursor = -1;

  if (typeof ui.custom === "function") {
    while (true) {
      const roles = listUserVisibleRoles(deps.refreshRoles());
      if (roles.length === 0) return;
      const activeId = deps.getActiveRoleId();
      if (cursor < 0) cursor = Math.max(0, roles.findIndex((r) => r.id === activeId));
      cursor = Math.min(cursor, roles.length - 1);

      const action = await ui.custom((tui: any, theme: any, kb: any, done: (res: OverlayAction) => void) => {
        const fg = (c: string, s: string): string => (typeof theme?.fg === "function" ? theme.fg(c, s) : s);
        const bold = (s: string): string => (typeof theme?.bold === "function" ? theme.bold(s) : s);
        let focused = true;
        let showHelp = false;
        return {
          get focused() { return focused; }, set focused(v: boolean) { focused = v; },
          capturesInput() { return true; }, invalidate() {},
          handleInput(data: string) {
            const key = resolveActions(showHelp ? "help" : "role_list", kb).match(data);
            if (!key) return;
            if (showHelp) {
              if (key === "escape" || key === "quit") { showHelp = false; tui?.requestRender?.(); }
              return;
            }
            if (key === "help") { showHelp = true; tui?.requestRender?.(); return; }
            const cur = roles[cursor]!;
            if (key === "escape" || key === "quit") return done(undefined);
            if (key === "up") { cursor = (cursor - 1 + roles.length) % roles.length; tui?.requestRender?.(); return; }
            if (key === "down") { cursor = (cursor + 1) % roles.length; tui?.requestRender?.(); return; }
            if (key === "new" || key === "off" || key === "packs") return done({ act: key });
            if (key === "edit" || key === "copy" || key === "delete") return done({ act: key, roleId: cur.id });
          },
          render(width: number): string[] {
            const inner = Math.max(2, width - 4), wide = width >= 84;
            const out = [fg("border", `╭─ ${padCell(`OMP Enhance · 专员工作台 (/role)  [当前会话: ${activeId ?? "标准 OMP"}]`, inner - 2)} ─╮`)];
            if (showHelp) {
              const help = studioHelp("role_list", inner, kb);
              for (const h of help) out.push(`${fg("border", "│")} ${padCell(h, inner)} ${fg("border", "│")}`);
              out.push(fg("border", `╰─${"─".repeat(inner)}─╯`));
              return out;
            }
            const leftW = wide ? Math.min(34, Math.max(28, Math.floor(inner * 0.38))) : inner, rightW = wide ? Math.max(18, inner - leftW - 3) : 0;
            const rightRows = wide ? buildStudioDetailRows(roles[cursor], deps.builtinRolesDir) : [];
            const win = computeScrollWindow(roles.length, cursor, Math.max(10, (process.stdout?.rows ?? 30) - 8));
            const visibleRoles = roles.slice(win.start, win.end), rowCount = Math.max(visibleRoles.length, rightRows.length);
            for (let r = 0; r < rowCount; r++) {
              const absIdx = win.start + r, role = r < visibleRoles.length ? visibleRoles[r] : undefined, rRow = rightRows[r];
              const leftRaw = role ? `${absIdx === cursor ? "▸" : " "}${activeId === role.id ? "●" : " "} ${roleGroupBadge(role, deps.builtinRolesDir)} ${role.id}` : "";
              const leftCell = role && absIdx === cursor ? fg("accent", bold(padCell(leftRaw, leftW))) : (role && activeId === role.id ? fg("success", padCell(leftRaw, leftW)) : padCell(leftRaw, leftW));
              if (wide) {
                const rPadded = padCell(rRow?.text ?? "", rightW);
                const rightCell = rRow?.style === "head" ? fg("accent", bold(rPadded)) : (rRow?.style === "accent" ? fg("accent", rPadded) : rPadded);
                out.push(`${fg("border", "│")} ${leftCell} ${fg("border", "│")} ${rightCell} ${fg("border", "│")}`);
              } else {
                out.push(`${fg("border", "│")} ${leftCell} ${fg("border", "│")}`);
              }
            }
            out.push(
              fg("border", `├─${"─".repeat(inner)}─┤`),
              `${fg("border", "│")} ${fg("dim", padCell(studioFooter(resolveActions("role_list", kb), inner), inner))} ${fg("border", "│")}`,
              fg("border", `╰─${"─".repeat(inner)}─╯`),
            );
            return out;
          },
        };
      }, { overlay: true });

      if (!action) return;
      if (action.act === "activate") { await deps.activateRole(action.roleId); ui.notify?.(`已开启总秘书模式 (${action.roleId})`, "info"); return; }
      if (action.act === "off") { await deps.activateRole(null); ui.notify?.("已退回标准原生 OMP", "info"); return; }
      if (action.act === "packs") await editRolePacks(deps);
      else if (action.act === "edit") await openRoleEditor(action.roleId, deps);
      else if (action.act === "copy") {
        const src = deps.getRoles().get(action.roleId);
        const clonedId = src ? await openCloneRoleWizard(src, deps) : null;
        if (clonedId) { await openRoleEditor(clonedId, deps); cursor = Math.max(0, listUserVisibleRoles(deps.getRoles()).findIndex((r) => r.id === clonedId)); }
      } else if (action.act === "delete") await confirmAndDeleteRole(action.roleId, deps);
      else if (action.act === "new") {
        const createdId = await openCreateRoleWizard(deps);
        if (createdId) { await openRoleEditor(createdId, deps); cursor = Math.max(0, listUserVisibleRoles(deps.getRoles()).findIndex((r) => r.id === createdId)); }
      }
    }
  }

  const newLabel = "+ 新建自定义专员...", offLabel = "退回标准 OMP (/coord off)";
  while (true) {
    const roles = listUserVisibleRoles(deps.refreshRoles());
    const activeId = deps.getActiveRoleId(), roleMap = new Map<string, string>(), options: string[] = [];
    for (const role of roles) {
      const label = `${activeId === role.id ? "*" : " "} ${roleGroupBadge(role, deps.builtinRolesDir)} ${role.id} [${role.source}] (模型: ${role.model ?? "inherit"}) — ${role.description || role.name}`;
      roleMap.set(label, role.id); options.push(label);
    }
    options.push(packsLabel, newLabel, ...(activeId ? [offLabel] : []));
    const picked: string | undefined = await ui.select(`OMP Enhance · 专员工作台 (当前会话: ${activeId ?? "标准 OMP"})`, options, { outline: true });
    if (!picked) return;
    if (picked === packsLabel) await editRolePacks(deps);
    else if (picked === newLabel) { const id = await openCreateRoleWizard(deps); if (id) await openRoleEditor(id, deps); }
    else if (picked === offLabel) { await deps.activateRole(null); ui.notify?.("已退回标准原生 OMP", "info"); }
    else { const id = roleMap.get(picked); if (id) await openRoleEditor(id, deps); }
  }
}
