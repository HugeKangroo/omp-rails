import { flowSnapshotSignature } from "../flow/state-helpers.ts";
import type { FlowTaskEntry } from "./flow-graph-view.ts";
import { computeScrollWindow, deleteLastGrapheme, padLeftCell, stripAnsi, wrapPlainText } from "./kit.ts";
import { resolveActions, type Actions } from "./overlay-actions.ts";

export interface FlowDrawerAction {
  id: string;
  label: string;
  detail: string;
  kind: "view" | "log" | "write";
  input?: boolean;
  confirmDetail?: (text: string) => string;
  run: (text?: string) => Promise<string>;
}

export interface FlowDrawerModel {
  lines: string[];
  actions: FlowDrawerAction[];
}

type Page =
  | { kind: "loading" }
  | { kind: "menu"; model: FlowDrawerModel; index: number; note: string }
  | { kind: "input"; action: FlowDrawerAction; text: string }
  | { kind: "confirm"; action: FlowDrawerAction; text?: string }
  | { kind: "output"; action?: FlowDrawerAction; busy: boolean; text: string };

interface DrawerDeps {
  kb: unknown;
  getActions: (item: FlowTaskEntry) => Promise<FlowDrawerModel>;
  current: (fresh: boolean) => FlowTaskEntry | undefined;
  redraw: () => void;
  invalidate: () => void;
  quit: () => void;
}

const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
const revision = (item: FlowTaskEntry) => item.snap ? flowSnapshotSignature(item.snap) : "";
const nodeOf = (item: FlowTaskEntry) => item.node?.nodeId ?? item.stage?.nodeId ?? item.stage?.envelope?.nodeId;
function sameTarget(a: FlowTaskEntry, b?: FlowTaskEntry): b is FlowTaskEntry {
  if (!b || a.cwd !== b.cwd || a.kind !== b.kind || a.snap?.flowId !== b.snap?.flowId) return false;
  const left = nodeOf(a), right = nodeOf(b);
  return a.kind === "specialist" && left && right ? left === right : a.key === b.key;
}

// Logs, diff contents and reply text must never inject terminal controls.
const plain = (s: string) => stripAnsi(s).replace(/\r\n?/g, "\n").replace(/\t/g, "  ")
  .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
const wrap = (lines: string[], width: number) => lines.flatMap(line => wrapPlainText(plain(line), width, Infinity));

function hints(a: Actions, page: Page, scrollable: boolean) {
  const back = a.caption("escape"), quit = a.caption("quit");
  const pair = (up: string, down: string, label: string) => {
    const keys = [a.hint(up), a.hint(down)].filter(Boolean).join("/");
    return keys ? keys + " " + label : "";
  };
  const arrows = pair("up", "down", "滚动"), pages = pair("scroll_up", "scroll_down", "翻页");
  if (page.kind === "input") return [a.caption("enter"), back, a.caption("erase")];
  if (page.kind === "confirm") {
    const no = (a.keys.get("confirm_no") ?? []).join("/");
    return [no + " 放弃", a.caption("confirm_yes") || "无可用确认键", scrollable ? arrows || pages : "", quit];
  }
  if (page.kind === "menu" && page.model.actions.length) {
    return [pair("up", "down", "选择"), a.caption("enter", "打开"), back, scrollable ? pages : "", quit];
  }
  return [back, quit, scrollable ? arrows || pages : ""];
}

function hintRows(labels: string[], width: number) {
  const rows: string[] = [];
  for (const label of labels.filter(Boolean)) {
    const combined = [rows.at(-1), label].filter(Boolean).join(" · ");
    if (rows.length && Bun.stringWidth(combined) <= width) rows[rows.length - 1] = combined;
    else rows.push(...wrap([label], width));
  }
  return rows;
}

// A page object also owns its outstanding read. Returning or closing invalidates
// that object, so a slow result cannot replace a newer menu or start another poll.
export class FlowActionDrawer {
  private page?: Page;
  private item!: FlowTaskEntry;
  private version = "";
  private selectedId?: string;
  private scroll = 0;
  private maxScroll = 0;
  private writing = false;

  constructor(private readonly deps: DrawerDeps) {}

  get active() { return !!this.page; }

  private show(page?: Page, scroll = 0) {
    this.page = page;
    this.scroll = scroll;
    this.maxScroll = 0;
    this.deps.redraw();
  }

  close() { this.page = undefined; }

  open(item: FlowTaskEntry) {
    this.selectedId = undefined;
    this.item = item;
    void this.load(item);
  }

  private fail(message: string) { this.show({ kind: "output", busy: false, text: message }); }

  private async load(item?: FlowTaskEntry, note = "") {
    if (!sameTarget(this.item, item)) return this.fail("任务已变化或不可用。请返回详情重新选择。");
    this.item = item;
    this.version = revision(item);
    const previousScroll = this.page?.kind === "menu" ? this.scroll : 0;
    const pending = { kind: "loading" } as const;
    this.show(pending);
    try {
      const model = await this.deps.getActions(item);
      if (this.page !== pending) return;
      const index = Math.max(0, model.actions.findIndex(a => a.id === this.selectedId));
      this.selectedId = model.actions[index]?.id;
      this.show({ kind: "menu", model, index, note }, previousScroll);
    } catch (e) {
      if (this.page === pending) this.fail("无法读取操作。请返回重试。\n" + errorText(e));
    }
  }

  // The outer overlay supplies one timer. Only an expanded log polls its reader.
  tick() {
    const page = this.page;
    if (page?.kind === "output" && page.action?.kind === "log" && !page.busy) {
      void this.run(page, page.action);
    } else if (page?.kind === "menu") {
      const current = this.deps.current(false);
      if (!sameTarget(this.item, current) || revision(current) !== this.version) void this.load(current, "任务已刷新");
    }
  }

  private async run(page: Extract<Page, { kind: "output" }>, action: FlowDrawerAction, text?: string) {
    const write = action.kind === "write";
    page.busy = true;
    if (write) this.writing = true;
    try {
      page.text = await action.run(text);
    } catch (e) {
      page.text = "操作未确认成功，请核对任务状态。\n" + errorText(e);
    } finally {
      page.busy = false;
      if (write) {
        this.writing = false;
        this.deps.invalidate();
      }
      if (this.page === page) this.deps.redraw();
    }
  }

  private execute(action: FlowDrawerAction, text?: string) {
    if (action.kind === "write") {
      if (this.writing) return this.fail("上一次操作仍在处理，请稍后核对任务状态。");
      // The host also fences the actual mutation against the persisted target.
      const current = this.deps.current(true);
      if (!sameTarget(this.item, current) || revision(current) !== this.version) {
        return void this.load(current, "任务已变化，未执行。请重新选择并确认。");
      }
    }
    const page = { kind: "output" as const, action, busy: true, text: action.kind === "write" ? "正在提交，尚未确认结果。" : "读取中…" };
    this.show(page, action.kind === "log" ? Infinity : 0);
    void this.run(page, action, text);
  }

  private keys(page: Page) {
    const focus = page.kind === "menu" ? "drawer" : page.kind === "input" ? "drawer_input"
      : page.kind === "confirm" ? "drawer_confirm" : "drawer_output";
    return resolveActions(focus, this.deps.kb);
  }

  handle(data: string) {
    const page = this.page;
    if (!page) return;
    const { action: key, text } = this.keys(page).read(data);
    try {
      if (key === "quit") return this.deps.quit();
      if (key === "escape" || key === "confirm_no") {
        if (page.kind === "menu" || page.kind === "loading" || (page.kind === "output" && !page.action)) this.show();
        else void this.load(this.deps.current(false), key === "confirm_no" ? "已放弃，未执行。" : "");
        return;
      }
      if (page.kind === "input") {
        if (text) page.text += plain(text);
        if (key === "erase") page.text = deleteLastGrapheme(page.text);
        if (key === "enter" && page.text.trim()) this.show({ kind: "confirm", action: page.action, text: page.text.trim() });
      } else if (page.kind === "confirm" && key === "confirm_yes") {
        return this.execute(page.action, page.text);
      } else if (page.kind === "menu" && page.model.actions.length && (key === "up" || key === "down" || key === "enter")) {
        const choices = page.model.actions;
        if (key !== "enter") page.index = Math.max(0, Math.min(choices.length - 1, page.index + (key === "up" ? -1 : 1)));
        const chosen = choices[page.index]!;
        this.selectedId = chosen.id;
        this.scroll = 0;
        if (key === "enter") {
          if (chosen.kind !== "write") return this.execute(chosen);
          if (chosen.input) this.show({ kind: "input", action: chosen, text: "" });
          else this.show({ kind: "confirm", action: chosen });
        }
      } else {
        const delta = key === "up" ? -1 : key === "down" ? 1 : key === "scroll_up" ? -6 : key === "scroll_down" ? 6 : 0;
        if (!delta) return;
        this.scroll = Math.max(0, Math.min(this.scroll, this.maxScroll) + delta);
        if (page.kind === "output" && page.action?.kind === "log" && this.scroll >= this.maxScroll) this.scroll = Infinity;
      }
      this.deps.redraw();
    } catch (e) { this.fail("无法核对当前任务，未提交操作。\n" + errorText(e)); }
  }

  render(width: number, fg: (color: string, text: string) => string) {
    const page = this.page!, inner = Math.max(8, width - 4);
    const actions = this.keys(page);
    const target = this.item, goal = target.snap?.goal || target.snap?.flowId || "";
    const title = page.kind === "confirm" ? "确认操作" : page.kind === "input" ? "输入回复"
      : page.kind === "output" ? page.action?.label ?? "操作提示" : "任务操作";
    const fixed: string[] = [];
    let content: string[];
    if (page.kind === "loading") content = ["正在读取操作…"];
    else if (page.kind === "menu") {
      const choices = page.model.actions, chosen = choices[page.index];
      const range = computeScrollWindow(choices.length, page.index, 6);
      if (page.note) fixed.push(fg("accent", page.note));
      if (!chosen) fixed.push("暂无可用操作");
      for (let i = range.start; i < range.end; i++) {
        const line = plain(choices[i]!.label).replaceAll("\n", " ");
        fixed.push(i === page.index ? fg("accent", "› " + line) : "  " + line);
      }
      if (range.hasAbove || range.hasBelow) fixed.push(`第 ${page.index + 1} 项，共 ${choices.length} 项`);
      fixed.push("─".repeat(inner));
      content = [...page.model.lines, ...(chosen ? [chosen.label, chosen.detail] : [])];
    } else if (page.kind === "input") {
      fixed.push("输入后先核对，再确认执行。");
      content = [page.action.label, page.action.detail, page.text + "▏"];
      this.scroll = Infinity;
    } else if (page.kind === "confirm") {
      fixed.push(fg("warning", "默认放弃，核对后执行"));
      content = [page.action.label, page.action.confirmDetail?.(page.text ?? "") ?? page.action.detail, ...(page.text ? ["你的回复", page.text] : []),
        "项目 " + target.cwd, "任务 " + goal, "标识 " + target.snap?.flowId, ...(target.specialistLabel ? [target.specialistLabel] : [])];
    } else {
      content = [page.text];
    }
    const lines = wrap(content, inner);
    const rows = 14 - fixed.length;
    this.maxScroll = Math.max(0, lines.length - rows);
    const start = Math.min(this.scroll, this.maxScroll);
    const body = [...fixed, ...lines.slice(start, start + rows)];
    const position = this.maxScroll ? `${start + 1}–${start + rows}/${lines.length}` : "";
    const footer = hintRows([...hints(actions, page, this.maxScroll > 0), position], inner);
    const heading = plain(`${title} · [${target.projectLabel}] ${goal}`).replaceAll("\n", " ");
    return [
      fg("border", "╭─ " + padLeftCell(heading, inner - 2) + " ─╮"),
      ...Array.from({ length: 14 }, (_, i) => "│ " + padLeftCell(body[i] ?? "", inner) + " │"),
      ...footer.map(line => "│ " + padLeftCell(line, inner) + " │"),
      fg("border", "╰" + "─".repeat(inner + 2) + "╯"),
    ];
  }
}
