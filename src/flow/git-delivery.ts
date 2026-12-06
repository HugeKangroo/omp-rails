import { hasNestedFile, lstatIfPresent, snapshotSinglePathSync, verifyArtifactDigest, type SnapshotEntry } from "../core/fs.ts";
import { closeSync, readdirSync, mkdtempSync, openSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { git, resolveGitLayout, runGit } from "../core/git-layout.ts";
export { git, resolveGitLayout, runGit };

function withScratch<T>(fn: (file: string) => T): T {
  const dir = mkdtempSync(path.join(tmpdir(), "omp-git-"));
  try { return fn(path.join(dir, "data")); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

function gitToFile(root: string, args: string[], file: string): void {
  const fd = openSync(file, "wx", 0o600);
  try {
    const r = runGit(root, args, undefined, { stdoutFd: fd, timeout: 180_000 });
    if (!r.ok) throw new Error(`git ${args[0]}: ${r.stderr}`);
  } finally { closeSync(fd); }
}

export interface BlobEvidence extends SnapshotEntry {
  oid: string;
  mode: string;
}

export function withBlob<T>(root: string, mode: string, oid: string, fn: (file: string) => T): T {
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

export function verifyCommitPath(cwd: string, commitSha: string, rel: string, expected: Pick<SnapshotEntry, "sha256" | "digestKind"> | null, allowDirectory = false) {
  const { gitRoot, relSubdir } = resolveGitLayout(cwd);
  if (!rel || path.isAbsolute(rel) || rel.split("/").includes("..")) throw new Error("Invalid project-relative Git path");
  const name = path.posix.join(relSubdir, rel);
  const entry = git(gitRoot, ["--literal-pathspecs", "ls-tree", "--full-tree", "-z", commitSha, "--", name]);
  if (!entry) return expected ? "missing" : undefined;
  if (!expected) return allowDirectory && entry.startsWith("040000 tree ") ? undefined : "reappeared";
  const [mode, type, oid] = entry.slice(0, entry.indexOf("\t")).split(" ");
  if (!mode || type !== "blob" || !oid || entry.slice(entry.indexOf("\t") + 1) !== name + "\0") return "not a blob";
  return withBlob(gitRoot, mode, oid, (file) => {
    const check = verifyArtifactDigest(file, expected, { requireStrongHash: true });
    return check.ok ? undefined : check.reason ?? "unreadable";
  });
}

export function mismatchedPaths(cwd: string, changes: readonly CommitChange[], side: "before" | "after", liveFiles?: readonly string[]): string[] {
  return changes.filter((change) => {
    // Do not follow an intervening directory link to read or patch another workspace.
    let parent = cwd;
    for (const part of change.path.split("/").slice(0, -1)) {
      parent = path.join(parent, part);
      if (lstatIfPresent(parent)?.isSymbolicLink()) return true;
    }
    const file = path.join(cwd, change.path), expected = change[side];
    const st = lstatIfPresent(file);
    if (!expected && st?.isDirectory()) {
      const children = new Set(liveFiles ?? changes.filter(c => c[side]).map(c => c.path));
      // A patch replacing a directory must not remove a third party's extras.
      const ownedDirectory = (dir: string): boolean => hasNestedFile(dir, children)
        && readdirSync(path.join(cwd, dir), { withFileTypes: true }).every(e => {
          const rel = dir + "/" + e.name;
          return e.isDirectory() ? ownedDirectory(rel) : children.has(rel);
        });
      return !ownedDirectory(change.path);
    }
    if (!expected || !st) return Boolean(expected) !== Boolean(st);
    if (expected.mode !== "120000" && Boolean(st.mode & 0o100) !== (expected.mode === "100755")) return true;
    return !verifyArtifactDigest(file, expected, { requireStrongHash: true }).ok;
  }).map((c) => c.path);
}

export function withBinaryPatch<T>(root: string, from: string, to: string, fn: (file: string | null) => T, paths: string[] = []): T {
  return withScratch((file) => {
    gitToFile(root, [
      "--literal-pathspecs", "diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv",
      "--src-prefix=a/", "--dst-prefix=b/", "--no-color", from, to, "--", ...paths,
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
