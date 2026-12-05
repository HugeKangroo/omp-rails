import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, readlinkSync, realpathSync, type Stats } from "node:fs";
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
    const untracked = git(actual, ["ls-files", "-z", "--others", "--exclude-standard", "--", "."]).split("\0")
      .filter(Boolean).map(name => JSON.stringify(name)).join("\n");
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
// --no-ext-diff and --no-textconv. Read index stages directly and compare raw
// bytes to Git blob identities; these display-only IDs are not artifact proofs.
interface Blob { oid: string; mode: string; size?: number }
const fileLimit = 256 * 1024;
function baseline(dir: string, base: string) {
  const entries = new Map<string, Blob>();
  for (const row of git(dir, ["ls-tree", "-rlz", base, "--", "."]).split("\0")) {
    if (!row) continue;
    const tab = row.indexOf("\t");
    const [mode, type, oid, size] = row.slice(0, tab).split(/\s+/);
    if (tab < 0 || !mode || !oid || (type !== "blob" && type !== "commit")) throw new Error("候选包含无法安全显示的条目。");
    entries.set(row.slice(tab + 1), { mode, oid, size: Number(size) });
  }
  return entries;
}

function textDelta(before: string, after: string) {
  if (before === after) return "内容相同。";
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

// Each path has a normal stage 0 entry or one or more unmerged stages.
function indexStages(dir: string) {
  const paths = new Map<string, Map<number, Blob>>();
  for (const row of git(dir, ["ls-files", "--stage", "-z", "--", "."]).split("\0")) {
    if (!row) continue;
    const tab = row.indexOf("\t");
    const [mode, oid, stage] = row.slice(0, tab).split(" ");
    if (tab < 0 || !mode || !oid || !/^[0-3]$/.test(stage ?? "")) throw new Error("无法读取索引阶段");
    const name = row.slice(tab + 1);
    const entries = paths.get(name) ?? new Map<number, Blob>();
    entries.set(Number(stage), { oid, mode });
    paths.set(name, entries);
  }
  return paths;
}

function readWorkFile(file: string, stat: Stats) {
  if (stat.isSymbolicLink()) return readlinkSync(file, { encoding: "buffer" });
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = fstatSync(fd);
    if (!current.isFile() || current.ino !== stat.ino || current.dev !== stat.dev || current.size !== stat.size || current.nlink !== 1) {
      throw new Error("读取期间文件已变化，请刷新。");
    }
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!read) throw new Error("读取期间文件已变化，请刷新。");
      offset += read;
    }
    const after = fstatSync(fd);
    if (after.size !== stat.size || after.ctimeMs !== stat.ctimeMs) throw new Error("读取期间文件已变化，请刷新。");
    return bytes;
  } finally { closeSync(fd); }
}

// Even a raw diff-files can compare a racily-clean entry using a clean driver.
// Suppress every configured filter for this invocation, including process drivers.
function dirtyPaths(dir: string) {
  const config = runGit(dir, ["config", "--name-only", "-z", "--get-regexp", "^filter[.].*[.](process|clean|required)$"]);
  if (!config.ok && config.status !== 1) throw new Error(config.stderr);
  const filters = config.raw.split("\0").filter(Boolean).flatMap(key => ["-c", key + (key.endsWith(".required") ? "=false" : "=")]);
  const names = git(dir, [...filters, "--no-optional-locks", "diff-files", "--relative", "--no-ext-diff", "--no-textconv",
    "--no-renames", "--ignore-submodules=dirty", "--name-only", "-z", "--", "."]);
  return new Set(names.split("\0").filter(Boolean));
}

function rawCheckoutDiff(dir: string, base: string) {
  const old = baseline(dir, base), indexed = indexStages(dir), dirty = dirtyPaths(dir);
  const out: string[] = [];
  let remaining = 32 * 1024 * 1024;

  // Only request object contents after checking the read budget and type.
  function blobText(blob?: Blob) {
    if (!blob) return "";
    if (!["100644", "100755", "120000"].includes(blob.mode)) return;
    const size = blob.size ?? Number(git(dir, ["cat-file", "-s", blob.oid]).trim());
    if (size > fileLimit || size > remaining) return;
    remaining -= size;
    return git(dir, ["cat-file", "blob", blob.oid]);
  }
  for (const name of new Set([...old.keys(), ...indexed.keys()])) {
    if (out.join("\n").length >= 12_000 || remaining <= 0) { out.push("…达到预览上限，后续路径未核对"); break; }
    const label = JSON.stringify(name);
    if (!name || path.isAbsolute(name) || name.includes("\uFFFD") || name.split("/").includes("..")) throw new Error("无法安全显示路径");
    const prior = old.get(name), stages = indexed.get(name), staged = stages?.get(0);
    const conflicted = !!stages && !staged;
    if (conflicted) {
      out.push(label + " 未合并");
      for (const [stage, entry] of stages) out.push("stage " + stage + " " + entry.mode + " " + entry.oid);
    } else if (prior?.oid !== staged?.oid || prior?.mode !== staged?.mode) {
      out.push(label + " 基线 → 索引 " + (prior?.mode ?? "新增") + " → " + (staged?.mode ?? "已从索引移除"));
      if (prior?.mode === "160000" || staged?.mode === "160000") out.push(`子模块 ${prior?.oid ?? "新增"} → ${staged?.oid ?? "移除"}`);
      else {
        const before = blobText(prior), after = blobText(staged);
        out.push(before === undefined || after === undefined ? "索引内容超出预览范围，未核对" : textDelta(before, after));
      }
    }
    if (!stages || (!conflicted && !dirty.has(name))) continue; // Any surviving working file appears in the untracked listing.
    const diskLabel = label + (conflicted ? " 基线 → 冲突工作文件" : " 索引 → 工作文件");
    if (!hasWorkspaceParents(dir, name, new Map())) { out.push(diskLabel + " 父目录缺失或已重定向，未读取"); continue; }
    const file = path.join(dir, name), stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) { out.push(diskLabel + " 已删除"); continue; }
    if (staged?.mode === "160000" && stat.isDirectory()) {
      const own = runGit(file, ["rev-parse", "--show-toplevel"]);
      const head = own.ok && realpathSync(own.stdout) === realpathSync(file) ? runGit(file, ["rev-parse", "--verify", "HEAD"]) : undefined;
      if (head?.stdout !== staged.oid) out.push(diskLabel + " 子模块 " + staged.oid + " → " + (head?.stdout || "无法核对"));
      continue;
    }
    if (!stat.isSymbolicLink() && (!stat.isFile() || stat.nlink !== 1)) { out.push(diskLabel + " 非独立普通文件，未读取"); continue; }
    if (stat.size > Math.min(remaining, fileLimit)) { out.push(diskLabel + " 超出读取上限，未核对"); continue; }
    const bytes = readWorkFile(file, stat);
    remaining -= bytes.length;
    const mode = stat.isSymbolicLink() ? "120000" : stat.mode & 0o100 ? "100755" : "100644";
    const reference = conflicted ? prior : staged;
    if (reference) {
      const algorithm = reference.oid.length === 64 ? "sha256" : "sha1";
      const oid = createHash(algorithm).update('blob ' + bytes.length + '\0').update(bytes).digest("hex");
      if (reference.oid === oid && reference.mode === mode) {
        if (conflicted) out.push(diskLabel + " 与基线一致");
        continue;
      }
    }
    out.push(diskLabel + " " + (reference?.mode ?? "新增") + " → " + mode);
    const before = blobText(reference);
    out.push(before === undefined ? "原始内容超出预览范围，未核对" : textDelta(before, bytes.toString("utf8")));
  }
  return out.join("\n");
}
