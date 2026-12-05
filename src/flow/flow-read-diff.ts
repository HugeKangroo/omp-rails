import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import { hasWorkspaceParents } from "../core/git-files.ts";
import { git, ownsGitCheckout, resolveGitLayout, runGit } from "../core/git-layout.ts";
import type { FlowMachineState } from "../core/graph-types.ts";
import { directRef, flowRefPrefix, requireObject, safeToken } from "./change-refs.ts";

const diffArgs = ["--no-optional-locks", "diff", "--no-color", "--no-renames", "--no-ext-diff", "--no-textconv", "--submodule=short"];
const display = (text: string) => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "�");
function clipped(text: string) {
  return display(text.length > 12_000 ? text.slice(0, 12_000) + "\n…（已截断）" : text);
}

export function rangeDiff(cwd: string, base: string, tip: string) {
  const patch = git(cwd, [...diffArgs, base, tip, "--", "."]);
  return clipped(`${base} → ${tip}\n${patch || "无文件差异"}`);
}

// Only inspect a detached checkout owned by this project and Flow. A saved
// path is a hint, never authority to read an arbitrary working directory.
export function pausedDiff(cwd: string, state: FlowMachineState) {
  const { gitRoot, relSubdir } = resolveGitLayout(cwd);
  const base = directRef(cwd, flowRefPrefix(state.flowId) + "/base");
  if (!base) return "缺少可核对的任务基线，无法展示差异。";
  if (state.pendingLanding) {
    if (state.pendingLanding.baseRef !== base) throw new Error("待交付基线不匹配");
    return rangeDiff(cwd, base, requireObject(cwd, state.pendingLanding.candidateCommitSha));
  }
  const root = path.join(gitRoot, ".omp-enhance", "worktrees", safeToken(state.flowId));
  const paths = new Set([path.join(root, "_flow", relSubdir)]);
  for (const node of Object.values(state.nodes)) {
    const dir = node.pendingConflict?.worktreePath ?? node.worktreePath;
    if (dir) paths.add(dir);
  }
  const sections: string[] = [];
  for (const dir of paths) {
    if (!existsSync(dir)) continue;
    const actual = realpathSync(dir), relative = path.relative(root, actual);
    if (!ownsGitCheckout(gitRoot, cwd, actual, safeToken(state.flowId))
        || runGit(actual, ["symbolic-ref", "-q", "HEAD"]).status !== 1) continue;
    const patch = rawCheckoutDiff(actual, base);
    const untracked = git(actual, ["ls-files", "--others", "--exclude-standard", "--", "."]);
    sections.push(`未交付现场 ${relative}\n${patch || "无已跟踪差异"}${untracked ? "\n未跟踪文件（仅列名）\n" + untracked : ""}`);
    if (sections.join("\n").length > 12_000) break;
  }
  if (!sections.length) {
    const prefix = flowRefPrefix(state.flowId) + "/nodes/";
    for (const [id, node] of Object.entries(state.nodes)) {
      const ref = node.commitRef, tip = node.commitSha;
      if (!ref || !tip || !ref.startsWith(prefix) || directRef(cwd, ref) !== tip) continue;
      sections.push(`节点 ${id} 的未交付候选\n${rangeDiff(cwd, base, tip)}`);
      if (sections.join("\n").length > 12_000) break;
    }
  }
  return sections.length ? clipped(sections.join("\n")) : "未找到可核对的候选或任务工作树，无法展示差异。";
}

// A diff against the working tree invokes Git clean drivers even with
// --no-ext-diff and --no-textconv. Enumerate tracked names only. Compare raw
// bytes to Git blob identities; these display-only IDs are not artifact proofs.
interface Blob { oid: string; mode: string; size: number }
const fileLimit = 256 * 1024;
function baseline(dir: string, base: string) {
  const entries = new Map<string, Blob>();
  for (const row of git(dir, ["ls-tree", "-rlz", base, "--", "."]).split("\0")) {
    if (!row) continue;
    const tab = row.indexOf("\t");
    const [mode, type, oid, size] = row.slice(0, tab).split(/\s+/);
    if (tab < 0 || !mode || !oid || type !== "blob") throw new Error("候选包含无法安全显示的条目。");
    entries.set(row.slice(tab + 1), { mode, oid, size: Number(size) });
  }
  return entries;
}

function textDelta(before: string, after: string) {
  if ([before, after].some(s => s.includes("\0") || s.includes("\uFFFD"))) return "二进制内容或编码已变化。";
  const a = before.split("\n"), b = after.split("\n");
  let first = 0, last = 0;
  while (first < a.length && a[first] === b[first]) first++;
  while (last < Math.min(a.length, b.length) - first && a.at(-1 - last) === b.at(-1 - last)) last++;
  return [
    '@@ ' + (first + 1) + ' @@',
    ...a.slice(first, a.length - last).map(line => "-" + line),
    ...b.slice(first, b.length - last).map(line => "+" + line),
  ].join("\n");
}

function rawCheckoutDiff(dir: string, base: string) {
  const old = baseline(dir, base);
  const indexed = new Set(git(dir, ["ls-files", "--cached", "-z", "--", "."]).split("\0").filter(Boolean));
  const out: string[] = [];
  let remaining = 32 * 1024 * 1024;
  for (const name of new Set([...old.keys(), ...indexed])) {
    if (out.join("\n").length >= 12_000 || remaining < 0) { out.push("…达到预览上限，后续路径未核对"); break; }
    const label = JSON.stringify(name);
    if (!name || path.isAbsolute(name) || name.includes("\uFFFD") || name.split("/").includes("..")) throw new Error("无法安全显示路径");
    if (!indexed.has(name)) { out.push(label + " 已从索引移除"); continue; }
    if (!hasWorkspaceParents(dir, name, new Map())) { out.push(label + " 父目录缺失或已重定向，未读取"); continue; }
    const prior = old.get(name), file = path.join(dir, name);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) { out.push(label + " 已删除"); continue; }
    if (!stat.isSymbolicLink() && (!stat.isFile() || stat.nlink !== 1)) { out.push(label + " 非独立普通文件，未读取"); continue; }
    if (stat.size > fileLimit) { out.push(label + " 超出单文件上限，未核对"); continue; }
    let bytes: Buffer;
    if (stat.isSymbolicLink()) bytes = readlinkSync(file, { encoding: "buffer" });
    else {
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const current = fstatSync(fd);
        if (!current.isFile() || current.ino !== stat.ino || current.dev !== stat.dev || current.size !== stat.size || current.nlink !== 1) {
          throw new Error("读取期间文件已变化，请刷新。");
        }
        bytes = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < bytes.length) {
          const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
          if (!read) throw new Error("读取期间文件已变化，请刷新。");
          offset += read;
        }
        const after = fstatSync(fd);
        if (after.size !== stat.size || after.ctimeMs !== stat.ctimeMs) throw new Error("读取期间文件已变化，请刷新。");
      } finally { closeSync(fd); }
    }
    remaining -= bytes.length;
    const mode = stat.isSymbolicLink() ? "120000" : stat.mode & 0o100 ? "100755" : "100644";
    if (prior) {
      const oid = createHash(prior.oid.length === 64 ? "sha256" : "sha1").update('blob ' + bytes.length + '\0').update(bytes).digest("hex");
      if (prior.oid === oid && prior.mode === mode) continue;
    }
    out.push(label + " " + (prior?.mode ?? "新增") + " → " + mode);
    if (prior && prior.size > fileLimit) { out.push("基线文件过大，内容已变化或模式不同"); continue; }
    const before = prior ? git(dir, ["cat-file", "blob", prior.oid]) : "";
    out.push(textDelta(before, bytes.toString("utf8")));
  }
  return out.join("\n");
}
