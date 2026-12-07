import { padRightCell, wrapPlainText } from "./kit.ts";
import { resolveActions, type Actions } from "./overlay-actions.ts";

function join(parts: string[], sep = " · ") {
  return parts.filter(Boolean).join(sep);
}
function nav(a: Actions) { return join([a.hint("up"), a.hint("down")], ""); }

export function actionHelpRows(a: Actions, width: number): string[] {
  return a.specs.flatMap(spec => {
    if (!spec.label) return [];
    const keys = a.keys.get(spec.id) ?? [];
    const visible = keys.filter(k => !(/^[A-Z]$/.test(k) && keys.includes(k.toLowerCase())));
    if (!visible.length) return [];
    const text = visible.join(" / ");
    if (width < 36) return wrapPlainText(text + "  " + spec.label, width);
    const names = wrapPlainText(text, 18, visible.length + 1);
    const labels = wrapPlainText(spec.label, width - 21);
    return Array.from({ length: Math.max(names.length, labels.length) }, (_, i) =>
      "  " + padRightCell(names[i] ?? "", 18) + " " + (labels[i] ?? ""));
  });
}

export function cancelHint(a: Actions): [string, string] {
  const no = (a.keys.get("confirm_no") ?? []).join(" / ");
  const yes = a.hint("confirm_yes");
  return [yes ? `按 ${yes} 确认中止` : "确认键冲突，无法中止", `按 ${no} 放弃`];
}

export function flowHelp(mode: "list" | "detail", width: number, kb?: unknown, a = resolveActions(mode, kb)) {
  return [
    `快捷键帮助（当前页面为${mode === "list" ? "任务与专员列表" : "任务详情"}）`,
    "查看无任何副作用，关闭窗口绝不中断后台任务。",
    ...(mode === "detail" && a.hint("cancel_flow") ? [
      "确认中止有副作用，默认放弃",
      ...cancelHint(resolveActions("cancel_confirm", kb)).flatMap(line => wrapPlainText(line, width)),
      ...wrapPlainText("中止会停止后台专员，保留主工作区已有文件。", width),
    ] : []),
    ...actionHelpRows(a, width),
    ...wrapPlainText("回到主聊天框即可回复或补充要求。", width),
  ];
}

export function flowFooter(a: Actions, width: number, filtered = false) {
  const h = a.hint;
  if (a.focus === "search") return join([a.caption("enter"), a.caption("escape"), a.caption("erase")]);
  if (a.focus === "help") return join([a.caption("escape"), a.caption("quit"), nav(a) + " 滚动"]);
  const help = a.caption("help");
  const close = a.caption("quit");
  if (a.focus === "list") {
    const back = a.caption("escape", filtered ? "清除筛选" : "关闭");
    const views = join([h("tab_1") && `${h("tab_1")} 当前`, h("tab_2") && `${h("tab_2")} 动态`, h("tab_3") && `${h("tab_3")} 历史`], " ");
    const ctrl = join([a.caption("pause_flow"), a.caption("resume_flow")]);
    const main = [a.caption("enter"), ctrl, a.caption("search"), back, help];
    return width < 72
      ? join(main, " ")
      : join([views, nav(a) + " 选择", a.caption("enter"), ctrl, a.caption("search"), help, back, close]);
  }
  const tabs = join(["tab_1", "tab_2", "tab_3"].map(id => h(id)), "/");
  return join([a.caption("drawer"), a.caption("pause_flow"), a.caption("resume_flow"), a.caption("escape"), close, a.caption("cancel_flow"), tabs && tabs + " 切标签", nav(a) + " 滚动", help]);
}

export function previewActions(a: Actions) {
  if (a.focus === "search") return flowFooter(a, 0);
  const links = a.focus === "detail"
    ? [a.caption("drawer"), a.caption("tab_2", "动态"), a.caption("tab_3", "轨迹"), a.caption("cancel_flow")]
    : [a.caption("enter", "详情"), a.caption("tab_2", "动态"), a.caption("tab_3", "轨迹")];
  return join([...links, a.caption("quit"), a.caption("help")]);
}

export function studioFooter(a: Actions, width: number, dirty = false) {
  const help = a.caption("help");
  const back = join([a.hint("escape"), a.hint("quit")], "/");
  if (a.focus === "role_tools") return join([
    a.caption("save", dirty ? "保存改动" : "无改动返回"), back + " 放弃", help,
    a.caption("toggle"), a.caption("all"), a.caption("none"),
  ]);
  const open = a.caption("edit");
  const close = back + " 关闭面板";
  const full = join([nav(a) + " 选择", open, a.caption("new"), a.caption("copy"), a.caption("off"), close, a.caption("packs"), help]);
  return Bun.stringWidth(full) <= width ? full : join([open, close, help, a.caption("packs"), nav(a) + " 选择"]);
}

export function studioHelp(focus: "role_list" | "role_tools", width: number, kb: unknown) {
  const help = resolveActions("help", kb);
  const back = join([help.hint("escape", 2), help.hint("quit")], "/");
  return ["按键说明", ...actionHelpRows(resolveActions(focus, kb), width),
    ...(focus === "role_list" ? ["Backspace 不再触发删除"] : []), "", back + " 返回"];
}
