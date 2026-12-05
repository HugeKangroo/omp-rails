import { listAvailableBuiltinPacks } from "../roles/loader.ts";
import type { RoleStudioDeps } from "./role-studio.ts";

type Scope = "global" | "project";
interface ActivePacks { enabled: string[]; source: string; trusted: boolean }
export interface PackSettings {
  status(): ActivePacks;
  open(scope: Scope): {
    path: string; selected: string[]; overridden: boolean;
    save(value: string[] | null): ActivePacks;
  };
}

const describe = (packs: readonly string[]) => packs.join(", ") || "仅通用角色";
const current = (state: ActivePacks) => `当前生效 · ${describe(state.enabled)}（${state.source}）`;

export async function editRolePacks(deps: RoleStudioDeps) {
  const ui = deps.ctx.ui, settings = deps.packs;
  if (!settings) return ui.notify?.("此宿主未提供特化包设置。", "warning");
  try {
    const active = settings.status();
    const project = "当前项目覆盖", global = "全局插件设置";
    const scopes = active.trusted ? [project, global] : [global];
    const note = active.trusted ? "项目设置优先" : "当前项目未受信任，仅可编辑全局设置";
    const scope = await ui.select(`特化包开关 (enabledPacks) · ${current(active)} · ${note}`, scopes, { outline: true });
    if (!scopes.includes(scope)) return;
    const layer = scope === project ? "project" : "global";
    const draft = settings.open(layer);
    const selected = new Set(draft.selected);
    const known = new Map(listAvailableBuiltinPacks(deps.getRoles()).map(({ pack, roles }) => [pack.toLowerCase(), roles.map(r => r.id).join(", ")]));
    const names = [...new Set([...known.keys(), ...selected])].sort();
    const save = "保存特化包设置", reset = layer === "project" ? "移除本目录覆盖，恢复继承" : "恢复插件默认值";
    const empty = "清空勾选", cancel = "放弃并返回";
    let cursor = 0;
    while (true) {
      const rows = names.map(name => `[${selected.has(name) ? "✓" : " "}] ${name} · ${known.get(name) ?? "当前未发现角色"}`);
      const choice = await ui.select(`${scope} · 加入默认调度池 · ${describe([...selected])}`,
        [...rows, empty, save, ...(draft.overridden ? [reset] : []), cancel], { outline: true, initialIndex: cursor });
      if (!choice || choice === cancel) return;
      const index = rows.indexOf(choice);
      if (index >= 0) {
        cursor = index;
        const name = names[index]!;
        if (selected.has(name)) selected.delete(name); else selected.add(name);
        continue;
      }
      if (choice === empty) { selected.clear(); continue; }
      if (choice !== save && !(draft.overridden && choice === reset)) return;
      const next = choice === reset ? null : [...selected];
      const impact = layer === "global" ? "影响未覆盖此设置的项目。项目覆盖仍优先。" : "仅覆盖本目录及继承它的子目录。";
      const body = [draft.path, impact, `原设置 · ${draft.overridden ? describe(draft.selected) : "继承"}`, next ? `新设置 · ${describe(next)}` : reset].join("\n");
      if (await ui.confirm?.(`确认修改${scope}的 enabledPacks？`, body) !== true) return;
      const updated = draft.save(next);
      ui.notify?.(`已保存${scope}。\n${current(updated)}`, "info");
      return;
    }
  } catch (error) {
    ui.notify?.(`特化包设置操作失败。请核对当前配置。\n${error instanceof Error ? error.message : String(error)}`, "warning");
  }
}
