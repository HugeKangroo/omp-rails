import { realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { FlowMachineState } from "../core/graph-types.ts";
import { describeCommitDiff, git, resolveGitLayout, runGit } from "./git-delivery.ts";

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
function readRefs(root: string, names: Record<string, "commit" | "tree" | "blob">) {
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

export function directRef(cwd: string, ref: string, type: "commit" | "tree" | "blob" = "commit") {
  return readRefs(cwd, { [ref]: type }).get(ref);
}

function transaction(root: string, commands: string[]) {
  const result = runGit(root, ["update-ref", "--no-deref", "--stdin"], undefined, { input: commands.join("\n") + "\n", timeout: 30_000 });
  if (!result.ok) throw new Error(result.stderr);
}

type PreviewBase = NonNullable<FlowMachineState["previewBase"]>;

// Ordinary Flow refs are deleted at settlement. Retain both the original dirty
// tree and the independent staging tree across cleanup, reopen and git gc.
export function pinPreview(root: string, id: string, base: string, tip: string, authorization: PreviewBase["authorization"]): PreviewBase {
  const active = flowRefPrefix(id), saved = previewPrefix(id);
  const index = directRef(root, active + "/base-index", "tree");
  if (!index || directRef(root, active + "/base") !== base) throw new Error("预览基线已变化，无法固定");
  const pair = { base, index };
  const commands = Object.entries(pair).map(([key, oid]) => {
    const ref = `${saved}/${key}`, old = directRef(root, ref, key === "index" ? "tree" : "commit");
    if (old && old !== oid) throw new Error("已有预览基线不匹配");
    return old ? `verify ${ref} ${oid}` : `create ${ref} ${oid}`;
  });
  if (authorization) {
    const ref = saved + "/authorization";
    const blob = writeRecord(root, { owner: identity(root, true), id, ...pair, tip, authorization });
    const old = directRef(root, ref, "blob");
    let allowRevAdvance = false;
    if (old && old !== blob) {
      try {
        const prev = JSON.parse(git(root, ["cat-file", "blob", old])) as { authorization?: { mandateId?: string; rev?: number } };
        allowRevAdvance = Boolean(
          prev?.authorization?.mandateId === authorization.mandateId
          && typeof prev.authorization.rev === "number"
          && authorization.rev > prev.authorization.rev,
        );
      } catch { allowRevAdvance = false; }
    }
    // Re-publication is allowed for the exact same reviewed candidate, or a strictly newer Mandate revision.
    commands.push(old ? (allowRevAdvance ? `update ${ref} ${blob} ${old}` : `verify ${ref} ${blob}`) : `create ${ref} ${blob}`);
  }
  transaction(root, commands);
  return { ...pair, authorization };
}

export function checkPreview(root: string, id: string, branch: string, tip: string, frozen: PreviewBase) {
  const saved = previewPrefix(id);
  if (!previewBranches(id).includes(branch)) throw new Error("预览分支不属于该任务");
  const head = "refs/heads/" + branch, base = saved + "/base", index = saved + "/index";
  const refs = readRefs(root, { [head]: "commit", [base]: "commit", [index]: "tree" });
  if (!tip || refs.get(head) !== tip) {
    throw new Error("预览分支已移动、缺失或不属于该任务");
  }
  const proof = directRef(root, saved + "/authorization", "blob");
  const expected = { owner: identity(root), id, base: frozen.base, index: frozen.index, tip, authorization: frozen.authorization };
  if (!proof || !expected.owner.instance || !frozen.authorization || git(root, ["cat-file", "blob", proof]) !== JSON.stringify(expected)) {
    throw new Error("预览缺少匹配的终验授权或工作树身份，不能安全应用。");
  }
  if (!frozen.base || !frozen.index || refs.get(base) !== frozen.base || refs.get(index) !== frozen.index) throw new Error("预览基线已变化或缺失");
}

// Ordinary refs are shared by linked worktrees. Bind their contents to the
// private git directory as well as the exact project, including its subpath.
function identity(cwd: string, create = false) {
  // Both paths can be reused after "git worktree remove". Git keeps this
  // namespace private to the lifetime of one checkout. Reads never mint it.
  const ref = "refs/worktree/omp-enhance-instance";
  let instance = directRef(cwd, ref, "blob") ?? null;
  if (create && !instance) {
    instance = writeRecord(cwd, randomUUID());
    transaction(cwd, ["create " + ref + " " + instance]);
  }
  return {
    project: realpathSync(cwd), gitDir: realpathSync(git(cwd, ["rev-parse", "--absolute-git-dir"]).replace(/\n$/, "")), instance,
  };
}

function writeRecord(root: string, value: unknown) {
  const r = runGit(root, ["hash-object", "-w", "--stdin"], undefined, { input: JSON.stringify(value), timeout: 30_000 });
  if (!r.ok) throw new Error(r.stderr);
  return r.stdout;
}

type Phase = "applying" | "applied" | "undoing";
interface Receipt {
  owner: ReturnType<typeof identity>;
  flowId: string; before: string; after: string; index: string;
  operation: string; created: number; phase: Phase; generation?: number;
  failure?: { reason: string; observed: Record<string, string> };
}
export interface UndoPair extends Receipt { oid: string }

function owned(root: string, id: string, skipForeign: boolean, checkout = false): UndoPair | undefined {
  if (safeToken(id) !== id) throw new Error("无效的撤回标识");
  const p = undoPrefix(id);
  const refs = readRefs(root, { [p + "/before"]: "commit", [p + "/after"]: "commit", [p + "/index"]: "tree", [p + "/receipt"]: "blob" });
  if (!refs.size) return;
  const oid = refs.get(p + "/receipt");
  if (!oid) throw new Error("旧撤回快照没有可核对的工作树身份，请人工恢复。");
  const r = JSON.parse(git(root, ["cat-file", "blob", oid])) as Receipt;
  const owner = identity(root);
  if (!r.owner?.instance || r.owner.instance !== owner.instance || r.owner.gitDir !== owner.gitDir || (!checkout && r.owner.project !== owner.project)) {
    if (skipForeign) return;
    throw new Error("撤回快照属于另一工作树或项目。");
  }
  if (!r.before || !r.after || !r.index || r.flowId !== id || !["applying", "applied", "undoing"].includes(r.phase)
    || r.before !== refs.get(p + "/before") || r.after !== refs.get(p + "/after") || r.index !== refs.get(p + "/index")) {
    throw new Error("撤回快照不完整或已变化");
  }
  return { ...r, oid };
}

function receipts(root: string, checkout = false) {
  const refs = git(root, ["for-each-ref", "--format=%(refname)", "refs/omp-enhance-undo/"]);
  const pairs: UndoPair[] = [];
  for (const ref of refs.split("\n").filter(r => r.endsWith("/receipt"))) {
    const pair = owned(root, ref.split("/")[2]!, true, checkout);
    if (pair) pairs.push(pair);
  }
  return pairs.sort((a, b) => (b.generation ?? 0) - (a.generation ?? 0) || b.created - a.created);
}

export function readUndo(root: string, requested?: string) {
  if (requested) return owned(root, requested, false);
  const pairs = receipts(root);
  return pairs.find(p => p.phase !== "applied") ?? pairs[0];
}

export function sameUndo(a: UndoPair | undefined, b: UndoPair) { return a?.oid === b.oid; }

function pins(r: Receipt) {
  const p = undoPrefix(r.flowId);
  return [`${p}/before ${r.before}`, `${p}/after ${r.after}`, `${p}/index ${r.index}`];
}

// A missing generation denotes a receipt created before ordering was enforced.
// Between two such receipts the order cannot safely be inferred from wall time.
function overlaps(root: string, before: string, after: string, others: UndoPair[]) {
  if (!others.length) return;
  const { gitRoot } = resolveGitLayout(root);
  const paths = (baseRef: string, commitSha: string) =>
    describeCommitDiff({ cwd: gitRoot, baseRef, commitSha }).map(change => change.path);
  const wanted = paths(before, after);
  return others.find(other => paths(other.before, other.after).some(b =>
    wanted.some(a => a === b || a.startsWith(b + "/") || b.startsWith(a + "/"))));
}

function assertUndoOwnership(root: string, pair: UndoPair) {
  const candidates = receipts(root, true).filter(other => other.flowId !== pair.flowId
    && (!pair.generation || (other.generation ?? 0) >= pair.generation));
  const later = overlaps(root, pair.before, pair.after, candidates);
  if (later) throw new Error("另一次写入持有相交路径，请先核对 " + later.flowId);
}

// Linked projects can have separate SQLite stores and still share one checkout.
// Compare-and-swap this private Git ref together with each new path reservation.
const epochRef = "refs/worktree/omp-enhance-publication-epoch";
function reserveEpoch(root: string) {
  const prior = directRef(root, epochRef, "blob");
  return (oid: string) => prior ? `update ${epochRef} ${oid} ${prior}` : `create ${epochRef} ${oid}`;
}

export function beginApply(root: string, flowId: string, before: string, after: string, index: string): UndoPair {
  const reserve = reserveEpoch(root);
  const prior = receipts(root, true);
  const conflict = overlaps(root, before, after, prior.filter(pair => pair.phase !== "applied"));
  if (conflict) throw new Error("存在尚未恢复的相交写入，请先核对 " + conflict.flowId);
  const generation = (prior[0]?.generation ?? 0) + 1;
  const r: Receipt = {
    generation,
    owner: identity(root, true), operation: randomUUID(), created: Date.now(), flowId, phase: "applying",
    before: requireObject(root, before), after: requireObject(root, after), index: requireObject(root, index, "tree"),
  };
  const oid = writeRecord(root, r), p = undoPrefix(flowId);
  // A dangling symbolic ref can be invisible to for-each-ref.
  for (const name of ["before", "after", "index", "receipt"]) {
    if (runGit(root, ["symbolic-ref", "-q", p + "/" + name]).status !== 1) throw new Error("撤回快照位置已被占用");
  }
  transaction(root, [reserve(oid), ...pins(r).map(pin => "create " + pin), `create ${p}/receipt ${oid}`]);
  return { ...r, oid };
}

export function advanceReceipt(root: string, current: UndoPair, phase: Phase, failure?: Receipt["failure"]): UndoPair {
  if (!sameUndo(owned(root, current.flowId, false), current)) throw new Error("写入记录已变化。");
  if (phase !== current.phase && !(current.phase === "applying" && phase === "applied") && phase !== "undoing") {
    throw new Error("无效的写入状态转换");
  }
  const reserve = phase === "undoing" ? reserveEpoch(root) : undefined;
  if (reserve) assertUndoOwnership(root, current);
  const { oid: old, ...data } = current;
  const next = { ...data, phase, failure }, oid = writeRecord(root, next);
  const updates = [...pins(current).map(pin => "verify " + pin), `update ${undoPrefix(current.flowId)}/receipt ${oid} ${old}`];
  if (reserve) updates.push(reserve(oid));
  transaction(root, updates);
  if (phase === "applied") {
    try {
      const history = receipts(root, true);
      // Preserve older unresolved intent and its ownership evidence.
      const prunable = history.every(p => p.phase === "applied" && p.generation) ? history.slice(20) : [];
      for (const stale of prunable.reverse()) {
        if (stale.owner.project !== current.owner.project) break;
        consumeUndo(root, stale);
      }
    } catch { /* Never prune unverified, foreign or unfinished publications. */ }
  }
  return { ...next, oid };
}

export function consumeUndo(root: string, pair: UndoPair) {
  if (!sameUndo(owned(root, pair.flowId, false), pair)) throw new Error("撤回快照已变化");
  transaction(root, [...pins(pair).map(pin => "delete " + pin), `delete ${undoPrefix(pair.flowId)}/receipt ${pair.oid}`]);
}
