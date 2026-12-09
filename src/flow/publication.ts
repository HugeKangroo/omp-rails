import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runWithDiagnostic } from "../core/diagnostics.ts";
import { lstatIfPresent, snapshotSinglePathSync } from "../core/fs.ts";
import { advanceReceipt, beginApply, consumeUndo, readUndo, sameUndo, type UndoPair } from "./change-refs.ts";
import {
  type ApplyResult, type CommitChange, type CommitRange, git, inspectCommitDiff, mismatchedPaths,
  resolveGitLayout, runGit, withBinaryPatch, withBlob,
} from "./git-delivery.ts";

import { type PublicationAuthority, withPublicationAuthority } from "./publication-authority.ts";

type Publication = CommitRange & PublicationAuthority & {
  flowId: string; baseIndexRef: string; undo?: UndoPair;
  checkUnchanged?: (changed: ReadonlySet<string>) => void;
};

function assertIndex(root: string, baseline: string, paths: string[]) {
  const index = git(root, ["write-tree"]).trim();
  const same = runGit(root, ["--literal-pathspecs", "diff-tree", "--no-renames", "--quiet", baseline, index, "--", ...paths]);
  if (!same.ok) throw new Error("working-tree-drift: staging index modified");
}

function apply(root: string, file: string, env?: Record<string, string>, check = false) {
  const r = runGit(root, ["apply", ...(check ? ["--check"] : []), "--whitespace=nowarn", file], env);
  if (!r.ok) throw new Error("working-tree-drift: " + r.stderr);
}

// Rehearse Git's actual checkout conversions with the target's index and
// attribute hierarchy. Never stage the user's files or run a configured filter.
function rehearse(root: string, sub: string, changes: CommitChange[], file: string) {
  const scratch = mkdtempSync(path.join(tmpdir(), "omp-landing-"));
  try {
    const tree = path.join(scratch, "tree");
    mkdirSync(tree);
    const env = {
      GIT_DIR: git(root, ["rev-parse", "--absolute-git-dir"]).replace(/\n$/, ""),
      GIT_WORK_TREE: tree, GIT_INDEX_FILE: path.join(scratch, "index"),
    };
    const seeded = runGit(tree, ["read-tree", git(root, ["write-tree"]).trim()], env);
    if (!seeded.ok) throw new Error(seeded.stderr);
    const paths = changes.map(c => path.join(sub, c.path));
    const attrs = git(root, ["check-attr", "-z", "filter", "--", ...paths]).split("\0");
    for (let i = 2; i < attrs.length; i += 3) {
      if (!["unspecified", "unset"].includes(attrs[i]!)) throw new Error("目标使用外部 Git 过滤器，请人工核对后处理。");
    }
    const parents = new Set<string>();
    for (const rel of paths) {
      for (let dir = path.dirname(rel); ; dir = path.dirname(dir)) {
        parents.add(dir);
        if (dir === ".") break;
      }
    }
    for (const dir of parents) {
      const rel = path.join(dir, ".gitattributes"), src = path.join(root, rel);
      if (lstatIfPresent(src)?.isFile()) {
        mkdirSync(path.join(tree, dir), { recursive: true });
        copyFileSync(src, path.join(tree, rel));
      }
    }
    for (const c of changes) {
      if (c.before) withBlob(root, c.before.mode, c.before.oid, src => {
        const dest = path.join(tree, sub, c.path);
        mkdirSync(path.dirname(dest), { recursive: true });
        cpSync(src, dest, { verbatimSymlinks: true, force: true });
        if (c.before!.mode === "100755") chmodSync(dest, 0o755);
      });
    }
    apply(tree, file, env);
    const mismatch = mismatchedPaths(path.join(tree, sub), changes, "after");
    if (mismatch.length) throw new Error("Git 写入预演与已核验字节不符，未写入项目 " + mismatch.join(", "));
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

function observations(cwd: string, changes: CommitChange[]) {
  return Object.fromEntries(changes.map(c => {
    if (!mismatchedPaths(cwd, [c], "before").length) return [c.path, "before"];
    if (!mismatchedPaths(cwd, [c], "after").length) return [c.path, "after"];
    // Never traverse an unexpected directory link to diagnose drift.
    let parent = cwd;
    for (const part of c.path.split("/").slice(0, -1)) {
      parent = path.join(parent, part);
      if (lstatIfPresent(parent)?.isSymbolicLink()) return [c.path, "unsafe parent"];
    }
    return [c.path, snapshotSinglePathSync(path.join(cwd, c.path), Infinity)?.sha256 ?? "missing"];
  }));
}

// The pinned trees are the recovery log. On interrupted apply/undo, a path
// already restored is left alone. A third version always belongs to the user.
export function publishChanges(input: Publication): ApplyResult {
  return withPublicationAuthority(input.cwd, input.flowId, input, verify => writeChanges(input, verify));
}

function writeChanges(input: Publication, verify: () => void): ApplyResult {
  const { cwd, baseRef, commitSha, undo, flowId } = input;
  const { gitRoot, relSubdir } = resolveGitLayout(cwd);
  const changes = inspectCommitDiff(input);
  const touched = changes.map(c => path.join(relSubdir, c.path));
  const changed = new Set(changes.map(c => c.path));
  if (!changes.length) return { ok: true, mainWorkspaceModified: false };
  const resume = undo && undo.phase !== "applied";
  const check = () => {
    input.checkUnchanged?.(changed);
    assertIndex(gitRoot, input.baseIndexRef, touched);
    const drift = new Set(mismatchedPaths(cwd, changes, "before"));
    const restored = resume ? new Set(mismatchedPaths(cwd, changes, "after")) : undefined;
    const unknown = [...drift].filter(name => !restored || restored.has(name));
    if (unknown.length) throw new Error("working-tree-drift: " + unknown.join(", "));
    return changes.filter(c => !drift.has(c.path));
  };
  const remaining = check();
  const paths = remaining.map(c => path.join(relSubdir, c.path));
  const write = (file: string | null): ApplyResult => {
    if (remaining.length) {
      if (!file) throw new Error("Empty patch for nonempty commit diff");
      rehearse(gitRoot, relSubdir, remaining, file);
      apply(gitRoot, file, undefined, true);
    }
    const fresh = check();
    if (fresh.some((c, i) => c !== remaining[i]) || fresh.length !== remaining.length) throw new Error("恢复现场已变化");
    verify();
    const record = undo ? advanceReceipt(cwd, undo, "undoing") : beginApply(cwd, flowId, baseRef, commitSha, input.baseIndexRef);
    let writeStarted = false;
    try {
      if (!sameUndo(readUndo(cwd, flowId), record)) throw new Error("写入记录已变化");
      verify();
      if (file) { writeStarted = true; apply(gitRoot, file); }
      const drift = mismatchedPaths(cwd, changes, "after");
      if (drift.length) throw new Error("Post-apply mismatch: " + drift.join(", "));
      assertIndex(gitRoot, input.baseIndexRef, touched);
      input.checkUnchanged?.(changed);
      if (undo) consumeUndo(cwd, record);
      else advanceReceipt(cwd, record, "applied");
      return { ok: true, mainWorkspaceModified: Boolean(file) };
    } catch (err) {
      if (!writeStarted && !undo) {
        runWithDiagnostic("publication:cleanup", "Consume undo after pre-apply abort", () => consumeUndo(cwd, record), cwd);
        return { ok: false, mainWorkspaceModified: false, error: String(err) };
      }
      runWithDiagnostic("publication:receipt", "Record failed apply diagnostics", () => advanceReceipt(cwd, record, record.phase, { reason: String(err), observed: observations(cwd, changes) }), cwd);
      return { ok: false, mainWorkspaceModified: true, error: String(err) + "。保留恢复记录，请核对后使用 /flow undo " + flowId };
    }
  };
  return remaining.length ? withBinaryPatch(gitRoot, baseRef, commitSha, write, paths) : write(null);
}
