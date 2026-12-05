import { spawnSync } from "node:child_process";
import { closeSync, lstatSync, mkdtempSync, openSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotSinglePathSync, verifyArtifactDigest, type SnapshotEntry } from "../core/fs.ts";

export function runGit(cwd: string, args: readonly string[], extraEnv?: Record<string, string>) {
  const res = spawnSync("git", ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd, encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...extraEnv },
  });
  return {
    ok: !res.error && res.status === 0, stdout: (res.stdout ?? "").trim(), raw: res.stdout ?? "",
    stderr: res.error?.message ?? (res.stderr ?? "").trim(), status: res.status ?? 1,
  };
}

export function git(cwd: string, args: readonly string[]): string {
  const result = runGit(cwd, args);
  if (!result.ok) throw new Error(`git ${args[0]} failed: ${result.stderr}`);
  return result.raw;
}

export function resolveGitLayout(cwd: string) {
  const gitRoot = git(cwd, ["rev-parse", "--show-toplevel"]).replace(/\n$/, "");
  const relSubdir = git(cwd, ["rev-parse", "--show-prefix"]).replace(/\/?\n$/, "");
  return { gitRoot, relSubdir };
}

function withScratch<T>(fn: (file: string) => T): T {
  const dir = mkdtempSync(path.join(tmpdir(), "omp-git-"));
  try { return fn(path.join(dir, "data")); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

function gitToFile(root: string, args: string[], file: string): void {
  const fd = openSync(file, "wx", 0o600);
  try {
    const r = spawnSync("git", ["--no-replace-objects", ...args], { cwd: root, stdio: ["ignore", fd, "pipe"], timeout: 180_000 });
    if (r.error || r.status !== 0) throw r.error ?? new Error(`git ${args[0]}: ${r.stderr}`);
  } finally { closeSync(fd); }
}

export interface BlobEvidence extends SnapshotEntry {
  oid: string;
  mode: string;
}

function withBlob<T>(root: string, mode: string, oid: string, fn: (file: string) => T): T {
  return withScratch((file) => {
    if (mode === "120000") {
      if (Number(git(root, ["cat-file", "-s", oid])) > 4096) throw new Error("Unsupported symlink target length");
      const target = git(root, ["cat-file", "blob", oid]);
      if (target.includes("\uFFFD")) throw new Error("Unsupported symlink encoding");
      symlinkSync(target, file);
    } else if (mode === "100644" || mode === "100755") gitToFile(root, ["cat-file", "blob", oid], file);
    else throw new Error(`Unsupported Git entry mode ${mode} (${oid})`);
    return fn(file);
  });
}

function readBlob(root: string, mode: string, oid: string): BlobEvidence | null {
  if (mode === "000000") return null;
  return withBlob(root, mode, oid, (file) => {
    const digest = snapshotSinglePathSync(file, Infinity);
    if (!digest || digest.digestKind === "stat_fingerprint") throw new Error(`Could not hash Git blob ${oid}`);
    return { mode, oid, ...digest };
  });
}

export interface CommitChange {
  path: string;
  kind: "added" | "modified" | "deleted";
  before: BlobEvidence | null;
  after: BlobEvidence | null;
}

export interface CommitRange { cwd: string; baseRef: string; commitSha: string }

function changedEntries({ cwd, baseRef, commitSha }: CommitRange) {
  const { gitRoot, relSubdir } = resolveGitLayout(cwd);
  // --raw carries both blob IDs and modes as well as the full, NUL-delimited path and status.
  const raw = git(gitRoot, ["diff", "--raw", "--no-abbrev", "--no-renames", "--no-ext-diff", "-z", baseRef, commitSha, "--"]);
  const parts = raw.split("\0");
  const changes = [];
  for (let i = 0; i < parts.length - 1; i += 2) {
    const [oldMode, mode, oldOid, oid, status] = parts[i]!.slice(1).split(" ");
    const name = parts[i + 1];
    if (!oldMode || !mode || !oldOid || !oid || !status || !"AMDT".includes(status) || !name || name.includes("\uFFFD")) {
      throw new Error("Malformed or unsupported Git tree change");
    }
    const rel = path.relative(relSubdir || ".", name);
    if (rel === ".." || rel.startsWith("../") || name.split("/").includes(".omp-enhance")) {
      throw new Error(`Undeliverable path outside project scope: ${name}`);
    }
    const kind: CommitChange["kind"] = status === "A" ? "added" : status === "D" ? "deleted" : "modified";
    changes.push({ path: rel, kind, oldMode, oldOid, mode, oid });
  }
  return { gitRoot, changes };
}

export function describeCommitDiff(input: CommitRange): Pick<CommitChange, "path" | "kind">[] {
  return changedEntries(input).changes.map(({ path, kind }) => ({ path, kind }));
}

export function inspectCommitDiff(input: CommitRange): CommitChange[] {
  const { gitRoot, changes } = changedEntries(input);
  return changes.map(({ path, kind, oldMode, oldOid, mode, oid }) => ({
    path, kind, before: readBlob(gitRoot, oldMode, oldOid), after: readBlob(gitRoot, mode, oid),
  }));
}

export function verifyCommitPath(cwd: string, commitSha: string, rel: string, expected: Pick<SnapshotEntry, "sha256" | "digestKind"> | null) {
  const { gitRoot, relSubdir } = resolveGitLayout(cwd);
  if (!rel || path.isAbsolute(rel) || rel.split("/").includes("..")) throw new Error("Invalid project-relative Git path");
  const name = path.posix.join(relSubdir, rel);
  const entry = git(gitRoot, ["--literal-pathspecs", "ls-tree", "--full-tree", "-z", commitSha, "--", name]);
  if (!entry) return expected ? "missing" : undefined;
  if (!expected) return "reappeared";
  const [mode, type, oid] = entry.slice(0, entry.indexOf("\t")).split(" ");
  if (!mode || type !== "blob" || !oid || entry.slice(entry.indexOf("\t") + 1) !== name + "\0") return "not a blob";
  return withBlob(gitRoot, mode, oid, (file) => {
    const check = verifyArtifactDigest(file, expected, { requireStrongHash: true });
    return check.ok ? undefined : check.reason ?? "unreadable";
  });
}

export function mismatchedPaths(cwd: string, changes: readonly CommitChange[], side: "before" | "after"): string[] {
  return changes.filter((change) => {
    // Do not follow an intervening directory link to read or patch another workspace.
    let parent = cwd;
    for (const part of change.path.split("/").slice(0, -1)) {
      parent = path.join(parent, part);
      if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) return true;
    }
    const file = path.join(cwd, change.path), expected = change[side];
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!expected || !st) return Boolean(expected) !== Boolean(st);
    if (expected.mode !== "120000" && Boolean(st.mode & 0o100) !== (expected.mode === "100755")) return true;
    return !verifyArtifactDigest(file, expected, { requireStrongHash: true }).ok;
  }).map((c) => c.path);
}

export function withBinaryPatch<T>(root: string, from: string, to: string, fn: (file: string | null) => T): T {
  return withScratch((file) => {
    gitToFile(root, [
      "diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv",
      "--src-prefix=a/", "--dst-prefix=b/", "--no-color", from, to, "--",
    ], file);
    return fn(statSync(file).size ? file : null);
  });
}

export interface ApplyResult {
  ok: boolean;
  mainWorkspaceModified: boolean;
  driftedPaths?: string[];
  error?: string;
}

export function applyCheckedPatch(
  input: CommitRange & { baseIndexRef: string; onApplied: () => void; checkUnchanged?: (changed: ReadonlySet<string>) => void },
): ApplyResult {
  const { cwd, baseRef, commitSha } = input;
  const { gitRoot, relSubdir } = resolveGitLayout(cwd);
  const changes = inspectCommitDiff(input);
  const touched = changes.map((c) => path.join(relSubdir, c.path));
  const changed = new Set(changes.map((c) => c.path));
  input.checkUnchanged?.(changed);
  if (!touched.length) return { ok: true, mainWorkspaceModified: false };
  return withBinaryPatch(gitRoot, baseRef, commitSha, (file) => {
    if (!file) throw new Error("Empty patch for nonempty commit diff");
    const driftedPaths = mismatchedPaths(cwd, changes, "before");
    const index = git(gitRoot, ["write-tree"]).trim();
    const sameIndex = runGit(gitRoot, ["--literal-pathspecs", "diff-tree", "--no-renames", "--quiet", input.baseIndexRef, index, "--", ...touched]);
    if (driftedPaths.length || !sameIndex.ok) {
      return { ok: false, mainWorkspaceModified: false, driftedPaths, error: `working-tree-drift: ${driftedPaths.join(", ") || "staging index modified"}` };
    }
    const check = runGit(gitRoot, ["apply", "--check", "--whitespace=nowarn", file]);
    if (!check.ok) return { ok: false, mainWorkspaceModified: false, error: `working-tree-drift: ${check.stderr}` };
    const apply = runGit(gitRoot, ["apply", "--whitespace=nowarn", file]);
    // Once apply has run, never infer a clean workspace from its exit code.
    try {
      const driftedPaths = mismatchedPaths(cwd, changes, "after");
      if (!apply.ok || driftedPaths.length) {
        return {
          ok: false, mainWorkspaceModified: mismatchedPaths(cwd, changes, "before").length > 0, driftedPaths,
          error: apply.stderr || `Post-apply mismatch: ${driftedPaths.join(", ")}`,
        };
      }
      input.onApplied();
      input.checkUnchanged?.(changed);
      return { ok: true, mainWorkspaceModified: true };
    } catch (error) {
      return { ok: false, mainWorkspaceModified: true, error: `Apply ran, could not confirm workspace/undo: ${String(error)}` };
    }
  });
}
