import { createHash } from "node:crypto";
import path from "node:path";
import type { MergeConflict } from "../core/graph-types.ts";
import { git, runGit } from "./git-delivery.ts";

// Bind the resolver to both parents and every non-conflicting index entry.
// The serialized fingerprint survives a pause without keeping a live Git lock.
function untouchedIndex(root: string, conflicts: Set<string>) {
  const hash = createHash("sha256");
  for (const row of git(root, ["ls-files", "--stage", "-z"]).split("\0")) {
    if (row && !conflicts.has(row.slice(row.indexOf("\t") + 1))) hash.update(row).update("\0");
  }
  return hash.digest("hex");
}

export function captureConflict(root: string, subdir: string) {
  const files = git(root, ["diff", "--no-renames", "--name-only", "-z", "--diff-filter=U"]).split("\0").filter(Boolean);
  const conflicts = files.map(file => path.relative(path.join(root, subdir), path.join(root, file)));
  if (!files.length || conflicts.some(file => file.startsWith("../") || file === "..")) return { conflicts };
  const checkout: MergeConflict = {
    worktreePath: path.join(root, subdir), conflicts,
    head: git(root, ["rev-parse", "HEAD"]).trim(), other: git(root, ["rev-parse", "MERGE_HEAD"]).trim(),
    indexDigest: untouchedIndex(root, new Set(files)),
  };
  return { conflicts, checkout };
}

export function verifyResolution(root: string, subdir: string, conflict: MergeConflict) {
  const files = conflict.conflicts.map(file => path.join(subdir, file));
  if (git(root, ["rev-parse", "HEAD"]).trim() !== conflict.head
      || git(root, ["rev-parse", "MERGE_HEAD"]).trim() !== conflict.other
      || untouchedIndex(root, new Set(files)) !== conflict.indexDigest) {
    throw new Error("Merge parents or non-conflicting paths changed during resolution.");
  }
  const checked = runGit(root, ["--literal-pathspecs", "diff", "--cached", "--check", "--", ...files]);
  if (!checked.ok) throw new Error(`Unresolved merge or invalid patch: ${checked.stdout || checked.stderr}`);
}
