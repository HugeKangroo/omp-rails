import { statSync } from "node:fs";
import { snapshotGitFilesSync, snapshotWorkspace, type SnapshotEntry } from "./fs.ts";
import { gitRulePaths, listGitFilesSync } from "./git-files.ts";

function inventory(cwd: string) {
  const files = listGitFilesSync(cwd);
  if (!files) return null;
  const rules = gitRulePaths(cwd, files).flatMap(file => {
    const st = statSync(file, { throwIfNoEntry: false });
    return st ? [[file, st.ino, st.size, st.ctimeMs, st.mtimeMs]] : [];
  });
  return { files, rules: JSON.stringify(rules) };
}

/** Refresh membership and stat each path. Only hashes are incremental.
 * Git status can hide changed bytes via clean filters, index flags or ignored skills. */
export class WorkspaceSnapshotCursor {
  private rules: string | undefined;
  constructor(cwd: string, public snapshot: ReadonlyMap<string, SnapshotEntry>) {
    this.rules = inventory(cwd)?.rules;
  }

  refresh(cwd: string, audit?: (after: ReadonlyMap<string, SnapshotEntry>) => void) {
    const previous = this.snapshot, next = inventory(cwd);
    this.snapshot = next ? snapshotGitFilesSync(cwd, next.files) : snapshotWorkspace(cwd);
    // A new nested rule can hide its own directory, including the rule itself.
    let removed = false;
    for (const rel of previous.keys()) { if (!this.snapshot.has(rel)) { removed = true; break; } }
    if (!next || this.rules !== next.rules || removed) audit?.(this.snapshot);
    this.rules = next?.rules;
    return this.snapshot;
  }
}
