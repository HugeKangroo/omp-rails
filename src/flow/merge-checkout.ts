import { createHash } from "node:crypto";
import path from "node:path";
import type { MergeConflict, ResolutionPublication } from "../core/graph-types.ts";
import type { HandoffEnvelope } from "../core/types.ts";
import { directRef, flowRefPrefix, safeToken } from "./change-refs.ts";
import { git, resolveGitLayout, runGit, verifyCommitPath } from "./git-delivery.ts";

// Normalize immutable tree entries to the same stage-zero records as the
// original index. Include mode, object ID and the exact NUL-delimited path.
function untouchedIndex(rows: string[], conflicts: Set<string>) {
  const hash = createHash("sha256");
  for (const row of rows) {
    if (row && !conflicts.has(row.slice(row.indexOf("\t") + 1))) hash.update(row).update("\0");
  }
  return hash.digest("hex");
}

function markerWidth(root: string, file: string) {
  const attr = git(root, ["check-attr", "-z", "conflict-marker-size", "--", file]).split("\0")[2] ?? "";
  const width = Number.parseInt(attr, 10);
  return width > 0 ? width : 7;
}

export function captureConflict(root: string, subdir: string) {
  const files = git(root, ["diff", "--no-renames", "--name-only", "-z", "--diff-filter=U"]).split("\0").filter(Boolean);
  const conflicts = files.map(file => path.relative(path.join(root, subdir), path.join(root, file)));
  if (!files.length || conflicts.some(file => file.startsWith("../") || file === "..")) return { conflicts };
  const checkout: MergeConflict = {
    worktreePath: path.join(root, subdir), conflicts,
    head: git(root, ["rev-parse", "HEAD"]).trim(), other: git(root, ["rev-parse", "MERGE_HEAD"]).trim(),
    indexDigest: untouchedIndex(git(root, ["ls-files", "--stage", "-z"]).split("\0"), new Set(files)),
    markerWidths: Object.fromEntries(files.map(file => [file, markerWidth(root, file)])),
  };
  return { conflicts, checkout };
}

function checkBlob(root: string, file: string, row: string, conflict: MergeConflict) {
  const [mode, oid] = row.split(" ");
  if (!oid || !["100644", "100755"].includes(mode!)) throw new Error("Resolve non-file conflicts manually outside automatic delivery: " + file);
  const bytes = git(root, ["cat-file", "blob", oid]);
  if (/[\0\ufffd]/.test(bytes)) throw new Error("Cannot verify binary or undecodable resolution. Resolve manually: " + file);
  // Git's diff driver can hide the entire blob (-diff). Attributes can
  // change after checkout too. Check both widths and the standard width.
  // Reject real conflict markers (<<<, >>>, |||), and reject === fences only when
  // accompanied by an opening/closing conflict marker (avoiding Markdown/RST === underlines).
  const widths = new Set([7, markerWidth(root, file), conflict.markerWidths?.[file]]);
  let sawEqFence = false, sawBoundaryMarker = false;
  for (const line of bytes.split("\n")) {
    const cleanLine = line.endsWith("\r") ? line.slice(0, -1) : line;
    const fence = /^(<+|>+|=+|\|+)(?:\s|$)/.exec(cleanLine)?.[1];
    if (!fence || !widths.has(fence.length)) continue;
    const ch = fence[0]!;
    if (ch === "<" || ch === ">" || ch === "|") {
      sawBoundaryMarker = true;
      throw new Error("Unresolved merge marker in staged blob: " + file);
    }
    if (ch === "=" && cleanLine.trim() === fence) sawEqFence = true;
  }
  if (sawEqFence && sawBoundaryMarker) throw new Error("Unresolved merge marker in staged blob: " + file);
}

export function verifyResolution(conflict: MergeConflict, handoff: HandoffEnvelope) {
  const { gitRoot: root, relSubdir } = resolveGitLayout(conflict.worktreePath);
  const files = conflict.conflicts.map(file => path.join(relSubdir, file));
  const tree = git(root, ["write-tree"]).trim(); // fails on any unmerged index entry
  const entries = new Map<string, string>();
  for (const entry of git(root, ["ls-tree", "-r", "-z", tree]).split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t"), file = entry.slice(tab + 1);
    const [mode, , oid] = entry.slice(0, tab).split(" ");
    entries.set(file, mode + " " + oid + " 0\t" + file);
  }
  if (git(root, ["rev-parse", "HEAD"]).trim() !== conflict.head
      || git(root, ["rev-parse", "MERGE_HEAD"]).trim() !== conflict.other
      || untouchedIndex([...entries.values()], new Set(files)) !== conflict.indexDigest) {
    throw new Error("Merge parents or non-conflicting paths changed during resolution.");
  }
  for (const rel of conflict.conflicts) {
    const file = path.join(relSubdir, rel), row = entries.get(file);
    const artifact = handoff.artifacts.find(a => a.path === rel);
    if (!!artifact === !!handoff.deletedFiles?.includes(rel)) throw new Error("Missing or contradictory conflict receipt: " + rel);
    const issue = verifyCommitPath(conflict.worktreePath, tree, rel, artifact ?? null);
    if (issue) throw new Error("Staged resolution differs from review: " + rel + " (" + issue + ")");
    if (row) checkBlob(root, file, row, conflict);
  }
  return tree;
}

// The checkpoint owns the tree, both parents and the commit timestamp.
// commit-tree leaves HEAD and MERGE_HEAD intact, even if publishing fails.
// Explicit identity and payload reproduce exactly the same object on retry.
export function publishResolution(flowId: string, nodeId: string, conflict: MergeConflict, receipt: ResolutionPublication) {
  const root = conflict.worktreePath;
  const result = runGit(root, [
    "-c", "i18n.commitEncoding=UTF-8", "commit-tree", "--no-gpg-sign", receipt.tree,
    "-p", conflict.head, "-p", conflict.other, "-m", "Resolve merge for " + nodeId,
  ], {
    GIT_AUTHOR_NAME: "omp-enhance", GIT_COMMITTER_NAME: "omp-enhance",
    GIT_AUTHOR_EMAIL: "omp-enhance@local", GIT_COMMITTER_EMAIL: "omp-enhance@local",
    GIT_AUTHOR_DATE: receipt.createdAt, GIT_COMMITTER_DATE: receipt.createdAt,
  });
  if (!result.ok) throw new Error(result.stderr || "Could not create reviewed merge commit");
  const candidateCommitSha = result.stdout;
  const commitRef = flowRefPrefix(flowId) + "/nodes/" + safeToken(nodeId) + "-" + candidateCommitSha;
  const expected = directRef(root, commitRef);
  if (expected && expected !== candidateCommitSha) throw new Error("Foreign commit at resolution reference");
  git(root, ["update-ref", "--no-deref", commitRef, candidateCommitSha, expected ?? ""]);
  return { candidateCommitSha, commitRef };
}
