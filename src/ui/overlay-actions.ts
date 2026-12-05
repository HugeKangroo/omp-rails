import {
  decodeTerminalInput, formatHostKeyHint, hostKeys, matchesHostKeybinding, searchText,
  type DecodedKeyEvent, type OverlayActionSpec, type OverlayFocus,
} from "./keymap.ts";

const cancel: [string, string] = ["tui.select.cancel", "Esc"];
const confirm: [string, string] = ["tui.select.confirm", "Enter"];
const tab: [string, string] = ["tui.input.tab", "Tab"];
const quit = ["q", "Q"];
function navigation(focus: OverlayFocus): OverlayActionSpec[] {
  const studio = focus === "role_list" || focus === "role_tools";
  const up: OverlayActionSpec["host"] = [["tui.select.up", "↑"]];
  const down: OverlayActionSpec["host"] = [["tui.select.down", "↓"]];
  if (studio) {
    up.push(["tui.editor.cursorUp"]);
    down.push(["tui.editor.cursorDown"]);
  }
  return [
    { focus, id: "up", label: "向上", host: up, keys: ["k"], acceptRepeat: true },
    { focus, id: "down", label: "向下", host: down, keys: ["j"], acceptRepeat: true },
  ];
}
function pages(focus: OverlayFocus): OverlayActionSpec[] {
  return [
    { focus, id: "scroll_up", label: "向上翻页", host: [["tui.select.pageUp", "PgUp"]], keys: ["Alt+["], acceptRepeat: true },
    { focus, id: "scroll_down", label: "向下翻页", host: [["tui.select.pageDown", "PgDn"]], keys: ["Alt+]"], acceptRepeat: true },
  ];
}
function browse(focus: "list" | "detail"): OverlayActionSpec[] {
  const list = focus === "list";
  return [
    ...navigation(focus),
    { focus, id: "escape", label: list ? "清除筛选或关闭" : "返回列表", host: [cancel], fallback: ["b", "Ctrl+B"] },
    { focus, id: "quit", label: "直接关闭", keys: quit, fallback: ["Ctrl+Q", "Ctrl+W"] },
    { focus, id: "help", label: "帮助", keys: ["?"], fallback: ["Ctrl+K", "Ctrl+G"] },
    { focus, id: "next_project", label: list ? "切换项目范围" : "下一标签", host: [tab], keys: ["]", "→"] },
    { focus, id: "prev_project", label: list ? "反向切换范围" : "上一标签", keys: ["Shift+Tab", "[", "←"] },
    // Direct entry aliases remain available from the list, where only the
    // destination is advertised. Numbered tabs belong to the detail page.
    { focus, id: "tab_1", label: list ? "" : "摘要", keys: ["1", "g", "G"] },
    { focus, id: "tab_2", label: list ? "打开对话记录" : "对话记录", keys: list ? ["t", "T"] : ["2", "t", "T"], aliases: list ? ["2"] : [] },
    { focus, id: "tab_3", label: list ? "打开技术轨迹" : "技术轨迹", keys: list ? ["d", "D"] : ["3", "d", "D"], aliases: list ? ["3"] : [] },
    // In the list this only explains how to open the detail page.
    { focus, id: "cancel_flow", label: list ? "" : "请求安全中止，需二次确认", compact: "安全中止", keys: ["Ctrl+X"], fallback: ["Ctrl+K"] },
  ];
}
function studio(focus: "role_list" | "role_tools"): OverlayActionSpec[] {
  return [
    ...navigation(focus),
    { focus, id: "escape", label: focus === "role_list" ? "关闭面板" : "放弃草稿返回", host: [cancel, ["app.interrupt", "Ctrl+C"]] },
    { focus, id: "quit", label: focus === "role_list" ? "关闭面板" : "放弃草稿返回", keys: quit, fallback: ["Ctrl+B"] },
    { focus, id: "help", label: "帮助", keys: ["?"], fallback: ["Ctrl+K", "Ctrl+G"] },
  ];
}

function confirmation(focus: "cancel_confirm" | "drawer_confirm", label: string): OverlayActionSpec[] {
  return [
    { focus, id: "confirm_no", label: "放弃", host: [cancel, confirm], keys: ["n"], fallback: ["Ctrl+B", "Ctrl+U"] },
    { focus, id: "confirm_yes", label, fallback: ["y", "Ctrl+Y", "Ctrl+G", "Ctrl+K"], sideEffect: "destructive" },
  ];
}

function drawerBrowse(focus: "drawer" | "drawer_output"): OverlayActionSpec[] {
  return [
    ...navigation(focus), ...pages(focus),
    { focus, id: "escape", label: "返回", host: [cancel], fallback: ["b", "Ctrl+B"] },
    { focus, id: "quit", label: "关闭", keys: quit, fallback: ["Ctrl+Q", "Ctrl+W"] },
  ];
}

export const overlayActions: readonly OverlayActionSpec[] = [
  ...browse("list"),
  { focus: "list", id: "enter", label: "打开任务或专员详情", compact: "详情", host: [confirm], fallback: ["o", "Ctrl+O"] },
  { focus: "list", id: "search", label: "搜索任务，支持中文和粘贴", compact: "搜索", keys: ["/"], fallback: ["Ctrl+F"] },
  ...browse("detail"), ...pages("detail"),
  { focus: "search", id: "escape", label: "清除并返回", host: [cancel], fallback: ["Ctrl+U", "Ctrl+B"] },
  { focus: "search", id: "enter", label: "保留筛选", host: [confirm], fallback: ["Ctrl+G", "Ctrl+O"] },
  { focus: "search", id: "erase", label: "删除末字", keys: ["Backspace"], acceptRepeat: true },
  { focus: "detail", id: "drawer", label: "打开任务操作与日志", compact: "操作", fallback: ["a", "Ctrl+A", "Ctrl+O"] },
  ...drawerBrowse("drawer"), ...drawerBrowse("drawer_output"),
  { focus: "drawer", id: "enter", label: "选择", host: [confirm], fallback: ["o", "Ctrl+O"] },
  { focus: "drawer_input", id: "escape", label: "返回", host: [cancel], fallback: ["Ctrl+U", "Ctrl+B"] },
  { focus: "drawer_input", id: "enter", label: "核对回复", host: [confirm], fallback: ["Ctrl+G", "Ctrl+O"] },
  { focus: "drawer_input", id: "erase", label: "删字", keys: ["Backspace"], acceptRepeat: true },
  ...confirmation("cancel_confirm", "确认中止"),
  ...confirmation("drawer_confirm", "确认执行"), ...navigation("drawer_confirm"), ...pages("drawer_confirm"),
  { focus: "drawer_confirm", id: "quit", label: "关闭", keys: quit, fallback: ["Ctrl+Q", "Ctrl+W"] },
  ...navigation("help"), ...pages("help"),
  { focus: "help", id: "escape", label: "返回", host: [cancel], keys: ["?"], fallback: ["Ctrl+B"] },
  { focus: "help", id: "quit", label: "关闭", keys: quit },
  ...studio("role_list"),
  { focus: "role_list", id: "packs", label: "特化包开关", keys: ["p", "P"] },
  { focus: "role_list", id: "edit", label: "打开配置", host: [confirm, ["tui.input.submit"], tab, ["tui.editor.cursorRight", "→"]], keys: ["e", "E"] },
  { focus: "role_list", id: "new", label: "新建", keys: ["n", "N"] },
  { focus: "role_list", id: "copy", label: "拷贝", keys: ["c", "C"] },
  { focus: "role_list", id: "delete", label: "删除自定义专员，需二次确认", keys: ["d", "D"], sideEffect: "destructive" },
  { focus: "role_list", id: "off", label: "退回标准OMP", keys: ["x", "X"], sideEffect: "mutate" },
  ...studio("role_tools"),
  { focus: "role_tools", id: "save", label: "保存改动，无改动直接返回", host: [confirm, ["tui.input.submit"]], fallback: ["Ctrl+G", "Ctrl+S"], sideEffect: "mutate" },
  { focus: "role_tools", id: "toggle", label: "勾选或取消当前项", compact: "改草稿", keys: ["Space"], sideEffect: "draft" },
  { focus: "role_tools", id: "all", label: "草稿设为不限制", compact: "不限制", keys: ["a", "A"], sideEffect: "draft" },
  { focus: "role_tools", id: "none", label: "清空当前组的勾选", compact: "清空", keys: ["z", "Z"], sideEffect: "draft" },
];

const aliases: Record<string, string> = { esc: "escape", "↑": "up", "↓": "down", "←": "left", "→": "right", pgup: "pageup", pgdn: "pagedown", "shift+?": "?" };
function canonical(key: string) {
  const lower = /^[A-Z]$/.test(key) ? "shift+" + key.toLowerCase() : key.toLowerCase();
  return aliases[lower] ?? lower;
}

// Resolve once per frame/input, so live host changes are reflected on both sides.
// Reserve host bindings first, then local aliases, then the first free fallback.
// A collision in the confirmation dialog always belongs to the safe action.
export function resolveActions(focus: OverlayFocus, kb?: unknown, disabled: readonly string[] = []) {
  const specs = overlayActions.filter(a => a.focus === focus && !disabled.includes(a.id));
  const owner = new Map<string, OverlayActionSpec>();
  const keys = new Map<string, string[]>();
  const opaque: { spec: OverlayActionSpec; host: string }[] = [];
  function bind(spec: OverlayActionSpec, key: string, display = key) {
    const id = canonical(key);
    if (owner.has(id)) return false;
    owner.set(id, spec);
    keys.set(spec.id, [...(keys.get(spec.id) ?? []), display]);
    return true;
  }
  for (const spec of specs) {
    // An alternate editor binding must not silently restore a primary
    // shortcut that the host explicitly removed from this action.
    const removed = new Set<string>();
    for (const [host, standard] of spec.host ?? []) {
      const actual = hostKeys(kb, host);
      if (!actual && kb) opaque.push({ spec, host });
      if (standard && actual && !actual.some(k => canonical(k) === canonical(standard))) removed.add(canonical(standard));
      for (const key of actual ?? (standard ? [standard] : [])) {
        if (!standard && removed.has(canonical(key))) continue;
        bind(spec, key, standard && canonical(key) === canonical(standard) ? standard : key);
      }
    }
  }
  for (const spec of specs) for (const key of spec.keys ?? []) bind(spec, key);
  for (const spec of specs) {
    for (const alias of spec.aliases ?? []) if (!owner.has(canonical(alias))) owner.set(canonical(alias), spec);
  }
  const hostMatch = (event: DecodedKeyEvent) => opaque.find(a => matchesHostKeybinding(kb, event, a.host));
  for (const spec of specs) {
    if (keys.has(spec.id)) continue;
    for (const key of spec.fallback ?? []) {
      // Older managers can match keys without enumerating them. Probe each
      // candidate before displaying an irreversible confirmation shortcut.
      const raw = key.startsWith("Ctrl+") ? String.fromCharCode(key.charCodeAt(5) - 64) : key;
      const ev = decodeTerminalInput(raw);
      const reserved = ev?.kind === "key" && hostMatch(ev);
      if (reserved) { bind(reserved.spec, key); continue; }
      if (bind(spec, key)) break;
    }
  }
  function read(data: string) {
    const ev = decodeTerminalInput(data);
    const spec = ev?.kind === "key" ? hostMatch(ev)?.spec ?? owner.get(canonical(ev.canonicalId))
      : ev?.kind === "text" && [...ev.text].length === 1 ? owner.get(canonical(ev.text)) : undefined;
    // A suppressed repeat of a bound letter must not leak into search text.
    const suppressed = ev?.kind === "key" && ev.isRepeat && (!spec?.acceptRepeat || spec.sideEffect);
    const editable = !spec && (focus === "search" || focus === "drawer_input");
    const text = editable && focus === "drawer_input" && ev?.kind === "paste" ? ev.text : editable ? searchText(ev) : null;
    return { action: spec && !suppressed ? spec.id : null, text };
  }
  function hint(id: string, count = 1) {
    return formatHostKeyHint((keys.get(id) ?? []).slice(0, count));
  }
  function caption(id: string, contextual?: string) {
    const spec = specs.find(a => a.id === id), key = hint(id);
    return key && spec ? key + " " + (contextual ?? spec.compact ?? spec.label) : "";
  }
  return { focus, specs, keys, read, match: (data: string) => read(data).action, hint, caption };
}
export type Actions = ReturnType<typeof resolveActions>;
