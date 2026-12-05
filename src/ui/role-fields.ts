import type { RoleSpec } from "../core/types.ts";

export const roleFields = {
  "角色立场 (stance)": "stance",
  "工作方法 (method)": "method",
  "必用工具 (requiredTools)": "requiredTools",
  "必交产物 (requiredArtifacts)": "requiredArtifacts",
} as const;

export async function editRoleField(ui: any, role: RoleSpec, label: keyof typeof roleFields) {
  const field = roleFields[label];
  const items = field === "stance" ? [] : field === "method" ? role.method : role.exit[field] ?? [];
  // Existing multiline steps must keep their boundaries when one item changes.
  const multiline = items.some(item => /[\r\n]/.test(item));
  const old = field === "stance" ? role.stance : multiline ? JSON.stringify(items, null, 2) : items.join("\n");
  const guide = field === "stance" ? "支持多行" : multiline ? "保留多行条目，请编辑字符串数组"
    : field === "method" ? "每行一步，至少一步" : "每行一项，清空可取消要求";
  const edit = ui.editor ?? ui.input;
  const text = await edit.call(ui, label + " · " + guide, old);
  if (typeof text !== "string" || text === old) return;
  let next: string[];
  try {
    const parsed: unknown = multiline && text.trim() ? JSON.parse(text) : text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (!Array.isArray(parsed) || parsed.some(item => typeof item !== "string" || !item.trim())) throw new Error();
    next = parsed;
  } catch {
    ui.notify?.("请提供非空字符串组成的数组。已保留原配置。", "warning");
    return;
  }
  if (!next.length && (field === "stance" || field === "method")) {
    ui.notify?.(label + " 不能为空，已保留原配置。", "warning");
    return;
  }
  return (draft: Pick<RoleSpec, "stance" | "method" | "exit">) => {
    if (field === "stance") draft.stance = text;
    else if (field === "method") draft.method = next;
    else if (next.length) draft.exit[field] = next;
    else delete draft.exit[field];
  };
}
