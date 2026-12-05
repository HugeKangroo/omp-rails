import { spawnSync } from "node:child_process";
import type { FlowMachineState } from "../core/graph-types.ts";
import { git, runGit } from "./git-delivery.ts";

export const safeToken = (s: string): string => s.replace(/[^a-zA-Z0-9._-]/g, "_");
export const flowRefPrefix = (id: string) => `refs/omp-enhance/${safeToken(id)}`;
const undoPrefix = (id: string) => `refs/omp-enhance-undo/${safeToken(id)}`;
const previewPrefix = (id: string) => `refs/omp-enhance-preview/${safeToken(id)}`;
export function previewBranches(id: string) {
  const slug = id.replace(/[^a-zA-Z0-9._-]/g, "-");
  return [`omp-enhance/${slug}`, `omp-enhance-${slug}`];
}

export function requireObject(cwd: string, oid: string, type: "commit" | "tree" = "commit") {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid) || git(cwd, ["cat-file", "-t", oid]).trim() !== type) {
    throw new Error(`无效或已丢失的 Git ${type} 对象`);
  }
  return oid;
}

// Resolve exact names together, without revision expressions, replacement
// objects, symbolic aliases or HEAD fallback. This is also used on drawer open.
function readRefs(root: string, names: Record<string, "commit" | "tree">) {
  const refs = Object.keys(names);
  const result = runGit(root, ["for-each-ref", "--format=%(refname)%09%(objecttype)%09%(objectname)%09%(symref)", ...refs]);
  if (!result.ok || result.stderr) throw new Error(result.stderr || "无法读取 Git 快照");
  const found = new Map<string, string>();
  for (const line of result.raw.split("\n")) {
    if (!line) continue;
    const [ref, type, oid, alias] = line.split("\t");
    if (!ref || !Object.hasOwn(names, ref) || alias || type !== names[ref] || !oid) throw new Error("Git 快照引用异常");
    found.set(ref, oid);
  }
  return found;
}

export function directRef(cwd: string, ref: string, type: "commit" | "tree" = "commit") {
  return readRefs(cwd, { [ref]: type }).get(ref);
}

function transaction(root: string, commands: string[]) {
  const result = spawnSync("git", ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", "update-ref", "--no-deref", "--stdin"], {
    cwd: root, encoding: "utf8", timeout: 30_000, input: commands.join("\n") + "\n",
  });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr);
}

type PreviewBase = NonNullable<FlowMachineState["previewBase"]>;

// Ordinary Flow refs are deleted at settlement. Retain both the original dirty
// tree and the independent staging tree across cleanup, reopen and git gc.
export function pinPreview(root: string, id: string, base: string): PreviewBase {
  const active = flowRefPrefix(id), saved = previewPrefix(id);
  const index = directRef(root, active + "/base-index", "tree");
  if (!index || directRef(root, active + "/base") !== base) throw new Error("预览基线已变化，无法固定");
  const pair = { base, index };
  const commands = Object.entries(pair).map(([key, oid]) => {
    const ref = `${saved}/${key}`, old = directRef(root, ref, key === "index" ? "tree" : "commit");
    if (old && old !== oid) throw new Error("已有预览基线不匹配");
    return old ? `verify ${ref} ${oid}` : `create ${ref} ${oid}`;
  });
  transaction(root, commands);
  return pair;
}

export function checkPreview(root: string, id: string, branch: string, tip: string, frozen: PreviewBase) {
  const saved = previewPrefix(id);
  if (!previewBranches(id).includes(branch)) throw new Error("预览分支不属于该任务");
  const head = "refs/heads/" + branch, base = saved + "/base", index = saved + "/index";
  const refs = readRefs(root, { [head]: "commit", [base]: "commit", [index]: "tree" });
  if (!tip || refs.get(head) !== tip) {
    throw new Error("预览分支已移动、缺失或不属于该任务");
  }
  if (!frozen.base || !frozen.index || refs.get(base) !== frozen.base || refs.get(index) !== frozen.index) throw new Error("预览基线已变化或缺失");
}

export interface UndoPair { flowId: string; before: string; after: string; index?: string }

export function readUndo(root: string, requested?: string): UndoPair | undefined {
  let id = requested;
  if (!id) {
    const list = git(root, ["for-each-ref", "--sort=-creatordate", "--format=%(refname)", "refs/omp-enhance-undo/"]);
    id = list.split("\n").find(ref => ref.endsWith("/after"))?.split("/")[2];
  }
  if (!id) return;
  if (safeToken(id) !== id) throw new Error("无效的撤回标识");
  const prefix = undoPrefix(id);
  const refs = readRefs(root, { [prefix + "/before"]: "commit", [prefix + "/after"]: "commit", [prefix + "/index"]: "tree" });
  const after = refs.get(prefix + "/after"), before = refs.get(prefix + "/before"), index = refs.get(prefix + "/index");
  if (!after && !before && !index) return;
  if (!after || !before) throw new Error("撤回快照不完整");
  return { flowId: id, before, after, index };
}

export function sameUndo(a: UndoPair | undefined, b: UndoPair) {
  return a?.flowId === b.flowId && a.before === b.before && a.after === b.after && a.index === b.index;
}

// A dangling symbolic ref is omitted by for-each-ref. Check the complete undo
// destination after confirmation, before writing the first workspace byte.
export function requireFreeUndo(root: string, id: string) {
  const prefix = undoPrefix(id);
  const paths = ["before", "after", "index"].map(name => `${prefix}/${name}`);
  if (directRef(root, prefix) || paths.some(ref => runGit(root, ["symbolic-ref", "-q", ref]).status !== 1)) {
    throw new Error("撤回快照位置已被占用");
  }
  transaction(root, paths.map(ref => `verify ${ref}`));
}

export function consumeUndo(root: string, pair: UndoPair) {
  const prefix = undoPrefix(pair.flowId);
  transaction(root, [
    `delete ${prefix}/before ${pair.before}`, `delete ${prefix}/after ${pair.after}`,
    pair.index ? `delete ${prefix}/index ${pair.index}` : `verify ${prefix}/index`,
  ]);
}

export function recordFlowUndoSnapshot(root: string, id: string, before: string, after: string, index: string) {
  const prefix = undoPrefix(id);
  transaction(root, [
    `create ${prefix}/before ${requireObject(root, before)}`,
    `create ${prefix}/after ${requireObject(root, after)}`,
    `create ${prefix}/index ${requireObject(root, index, "tree")}`,
  ]);
  const refs = runGit(root, ["for-each-ref", "--sort=-creatordate", "--format=%(refname)", "refs/omp-enhance-undo/"]);
  if (!refs.ok) return;
  const ids = new Set(refs.stdout.split("\n").filter(ref => ref.endsWith("/after")).map(ref => ref.split("/")[2]!));
  ids.delete(safeToken(id));
  for (const stale of [...ids].slice(19)) {
    try {
      const pair = readUndo(root, stale);
      if (pair) consumeUndo(root, pair);
    } catch { /* Leave damaged or concurrently changed records for inspection. */ }
  }
}
