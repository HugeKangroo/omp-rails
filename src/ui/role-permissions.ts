import { resolveMcpGrant } from "../core/capabilities.ts";
import { canRoleDispatch, COMPANION_TOOL_NAMES, resolveRoleActiveTools } from "../core/policy.ts";
import { ROLE_CAPABILITIES, type HostToolMeta, type RoleCapability, type RolePermissions, type RoleSpec } from "../core/types.ts";
import { computeScrollWindow, padLeftCell as padCell, wrapPlainText } from "./kit.ts";
import { resolveActions } from "./overlay-actions.ts";
import { studioFooter, studioHelp } from "./overlay-hints.ts";
import type { RoleStudioDeps } from "./role-studio.ts";

const fallback = ["read", "grep", "glob", "find", "ls", "lsp", "edit", "write", "apply_patch", "bash", "task", "wait"];
const descriptions: Record<RoleCapability, string> = {
  fs_read: "读取文件", web_read: "网页检索", ui_interact: "询问用户", subagent_read: "只读委派",
  fs_write: "修改文件", exec: "执行命令", state_mutate: "修改持久状态", mcp: "MCP 工具",
};
type Mode = "capabilities" | "tools";
// Host dismissal may return undefined. Only the explicit unrestricted action
// may remove the allowlist, even if the user previously toggled draft rows.
const unrestrictedChoice = "unrestricted";
type Choice = string[] | typeof unrestrictedChoice | null;
const list = (items: readonly string[]) => `[${items.join(", ") || "none"}]`;
export function permissionSummary(p: RolePermissions) {
  return [p.capabilities && "能力组 " + list(p.capabilities), p.tools && list(p.tools)].filter(Boolean).join(" + ") || "不限制";
}

function catalog(role: RoleSpec, deps: RoleStudioDeps) {
  const companion = new Set<string>(COMPANION_TOOL_NAMES);
  const discovered: HostToolMeta[] = (deps.pi?.getAllTools?.() ?? []).filter((t: HostToolMeta) => t.name && !companion.has(t.name));
  const available = discovered.length ? discovered : fallback.map(name => ({ name }));
  const names = [...new Set([...available.map(t => t.name), ...(role.permissions.tools ?? [])])].sort();
  const previewMode: "foreground" | "stage" = canRoleDispatch(role) ? "foreground" : "stage";
  const effective = (permissions: RolePermissions) => new Set(resolveRoleActiveTools({ ...role, permissions }, available, previewMode));
  return { available, names, effective, previewMode };
}

export async function editPermissions(role: RoleSpec, deps: RoleStudioDeps, scope: string, mode: Mode): Promise<RolePermissions | null> {
  const ui = deps.ctx.ui, p = role.permissions, { available, names, effective, previewMode } = catalog(role, deps);
  const groups = mode === "capabilities";
  const converting = !groups && (p.capabilities !== undefined || p.tools === undefined);
  const items = groups ? [...ROLE_CAPABILITIES] : names;
  const allowed = effective(p), grant = resolveMcpGrant(p);
  const initial = new Set<string>(groups ? p.capabilities : converting
    ? [...names.filter(n => allowed.has(n)), ...(p.tools ?? [])] : p.tools);
  if (!groups && grant === "all") for (const name of allowed) if (name.startsWith("mcp_")) initial.add(name);
  if (groups && grant === "all") initial.add("mcp");
  if (groups && grant === "off") initial.delete("mcp");
  const selected = new Set(initial);
  let unrestricted = false, clear = false, cursor = 0, showHelp = false;
  const dirty = () => converting || unrestricted || (clear && p[mode] === undefined)
    || selected.size !== initial.size || [...initial].some(n => !selected.has(n));
  const draft = (): Choice => !dirty() ? null : unrestricted ? unrestrictedChoice : items.filter(n => selected.has(n));
  const permissions = (choice: Exclude<Choice, null>): RolePermissions => {
    const values = choice === unrestrictedChoice ? undefined : choice;
    const next = { ...p };
    if (groups && values) {
      next.capabilities = ROLE_CAPABILITIES.filter(c => values.includes(c));
      if (initial.has("mcp") !== values.includes("mcp")) {
        next.mcp = values.includes("mcp");
        if (next.mcp && next.tools?.length === 0) delete next.tools;
      }
    } else {
      delete next.capabilities;
      if (values) {
        next.tools = values;
        // A closed or named grant must never become a wildcard by omission.
        const selectedMcp = values.filter(t => t.startsWith("mcp_"));
        if (selectedMcp.length || grant !== "off" || p.mcp !== undefined) {
          next.mcp = selectedMcp.some(n => grant !== "off" || !initial.has(n));
        }
      } else {
        delete next.tools;
        next.mcp = grant === "all";
      }
    }
    return next;
  };
  const label = (name: string) => groups ? `${name} · ${descriptions[name as RoleCapability]}` : name;
  const title = (groups ? "能力组" : "自定义工具清单") + " · " + role.id;
  function toggle(i: number) {
    cursor = i;
    unrestricted = false; clear = false;
    const item = items[i]!;
    if (selected.has(item)) selected.delete(item); else selected.add(item);
  }
  async function selectList(): Promise<Choice> {
    const labels = items.map(label), save = "✓ 保存工具勾选", all = "[不限制：移除能力组与工具清单]", none = "[清空勾选]";
    while (true) {
      const checkedIndices = items.flatMap((n, i) => selected.has(n) ? [i] : []);
      const choice = await ui.select(title, [...labels, save, all, none], {
        outline: true, selectionMarker: "checkbox", checkedIndices, markableCount: items.length, initialIndex: cursor,
      });
      if (!choice) return null;
      if (choice === save) return draft();
      if (choice === all) return unrestrictedChoice;
      if (choice === none) return [];
      const index = labels.indexOf(choice);
      if (index >= 0) toggle(index);
    }
  }
  const chosen: Choice | undefined = typeof ui.custom !== "function" ? await selectList()
    : await ui.custom((tui: any, theme: any, kb: unknown, done: (value: Choice) => void) => {
      const fg = (color: string, text: string) => theme?.fg?.(color, text) ?? text;
      return {
        focused: true, capturesInput() { return true; }, invalidate() {},
        handleInput(data: string) {
          const key = resolveActions(showHelp ? "help" : "role_tools", kb).match(data);
          if (showHelp) {
            if (key === "escape" || key === "quit") showHelp = false;
          } else if (key === "help") showHelp = true;
          else if (key === "escape" || key === "quit") return done(null);
          else if (key === "save") return done(draft());
          else if (key === "up") cursor = (cursor - 1 + items.length) % items.length;
          else if (key === "down") cursor = (cursor + 1) % items.length;
          else if (key === "toggle") toggle(cursor);
          else if (key === "all" || key === "none") {
            selected.clear(); unrestricted = key === "all"; clear = !unrestricted;
            if (unrestricted) for (const item of items) selected.add(item);
          }
          tui?.requestRender?.();
        },
        render(width: number) {
          const inner = Math.max(1, width - 4);
          const row = (text: string, color?: string) => {
            const cell = padCell(text, inner);
            return fg("border", "│") + " " + (color ? fg(color, cell) : cell) + " " + fg("border", "│");
          };
          const status = unrestricted ? "草稿未保存 · 移除白名单" : dirty() ? "草稿未保存" : "只读预览";
          const out = [fg("border", "╭─" + padCell(title + " · " + status, inner) + "─╮")];
          if (showHelp) out.push(...studioHelp("role_tools", inner, kb).map(s => row(s)));
          else {
            let hostRows: unknown;
            try { hostRows = typeof tui?.size === "function" ? tui.size()?.rows : undefined; } catch { hostRows = undefined; }
            const termRows = Number(hostRows ?? tui?.terminal?.rows ?? process.stdout?.rows ?? 28);
            const win = computeScrollWindow(items.length, cursor, Math.max(4, (Number.isFinite(termRows) && termRows > 0 ? Math.floor(termRows) : 28) - 12));
            for (let i = win.start; i < win.end; i++) {
              const item = items[i]!, on = selected.has(item);
              out.push(row(`${i === cursor ? "▸" : " "} [${on ? "✓" : " "}] ${label(item)}`, i === cursor ? "accent" : on ? "success" : "dim"));
            }
            if (groups) {
              const current = draft(), previewTools = effective(current === null ? p : permissions(current));
              if (p.tools && !unrestricted) out.push(row("另保留显式工具 " + list(p.tools)));
              const preview = available.map(t => `[${previewTools.has(t.name) ? "✓" : " "}] ${t.name}`).join("  ");
              const previewLabel = previewMode === "stage" ? "专员预览 · " : "前台预览 · ";
              for (const s of wrapPlainText(previewLabel + preview, inner, 3)) out.push(row(s, "dim"));
            }
            out.push(row(studioFooter(resolveActions("role_tools", kb), inner, dirty()), "dim"));
          }
          return [...out, fg("border", "╰─" + "─".repeat(inner) + "─╯")];
        },
      };
    }, { overlay: true });
  if (chosen == null) return null;
  const next = permissions(chosen);
  const warning = chosen === unrestrictedChoice ? "\n将移除能力组和显式工具白名单，恢复角色默认工具规则。"
    : converting && p.capabilities ? "\n将从能力组转为显式工具列表，新增工具需单独勾选。" : "";
  const after = resolveMcpGrant(next);
  const message = permissionChanges(role, deps, next, scope, warning);
  if (ui.confirm) {
    if (await ui.confirm(`确认保存 "${role.id}" 的工具权限变更？`, message) !== true) return null;
  } else if (groups || converting || chosen === unrestrictedChoice || JSON.stringify(grant) !== JSON.stringify(after)) {
    ui.notify?.("当前宿主无法确认权限模式切换，已放弃。", "warning");
    return null;
  }
  return next;
}

export function permissionChanges(role: RoleSpec, deps: RoleStudioDeps, next: RolePermissions, scope: string, warning = "") {
  const p = role.permissions, grant = resolveMcpGrant(p), { available } = catalog(role, deps);
  const after = resolveMcpGrant(next);
  const describe = (g: ReturnType<typeof resolveMcpGrant>, p: RolePermissions) => g === "off" ? "MCP 关闭"
    : g === "all" ? "MCP 全部（含未来新增），禁用 " + list(p.denyTools?.filter(t => t.startsWith("mcp_")) ?? [])
    : "MCP 仅 " + list(g) + "（未来新增不自动加入）";
  const changes = (mode: "foreground" | "stage") => {
    const tools = (permissions: RolePermissions) => new Set(resolveRoleActiveTools({ ...role, permissions }, available, mode));
    const before = tools(p), current = tools(next);
    const added = [...current].filter(n => !before.has(n)), removed = [...before].filter(n => !current.has(n));
    return (mode === "stage" ? "专员" : "前台") + "新增 " + list(added) + "，移除 " + list(removed);
  };
  return [
    `目标角色: ${role.id}`, `保存范围: ${scope}`, `原配置 · ${permissionSummary(p)}`,
    `新配置 · ${permissionSummary(next)}${warning}`, describe(grant, p) + " → " + describe(after, next),
    changes("foreground"), changes("stage"), "按当前工具目录预览，仍受项目、路径和宿主限制。",
  ].join("\n");
}
