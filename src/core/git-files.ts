import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, {
    cwd, encoding: "utf8", timeout: 15_000, maxBuffer: 128 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  if (r.error || r.status !== 0) throw r.error ?? new Error(`git ${args[0]} failed: ${r.stderr}`);
  return r.stdout;
}

// A failed enumeration in a real worktree must never silently become an empty snapshot.
export function resolveGitRootSync(cwd: string): string | null {
  if (!existsSync(cwd)) return null;
  for (let dir = realpathSync(cwd); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, ".git"))) {
      try { return git(cwd, ["rev-parse", "--show-toplevel"]).replace(/\n$/, ""); }
      catch (error) {
        // A non-repository directory can have a standalone .git/info/exclude.
        const marker = path.join(dir, ".git");
        if (!statSync(marker).isDirectory() || ["HEAD", "index", "objects"].some(name => existsSync(path.join(marker, name)))) throw error;
        return null;
      }
    }
    if (path.dirname(dir) === dir) return null;
  }
}

export const DEFAULT_SKIP_DIRS: ReadonlySet<string> = new Set([
  ".git", "node_modules", ".omp-enhance", ".omp", ".venv", "venv",
  "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", "target", "dist", "build", ".next", ".turbo",
]);

export interface GitFiles {
  root: string;
  tracked: Set<string>;
  others: Set<string>;
}

// ls-files emits paths relative to cwd, even inside a linked worktree or monorepo.
// -t distinguishes index entries from '?' without consulting a second ignore engine.
export function listGitFilesSync(cwd: string, respectIgnore = true): GitFiles | null {
  const root = resolveGitRootSync(cwd);
  if (!root) return null;
  const args = ["ls-files", "-t", "-z", "--cached", "--others"];
  if (respectIgnore) args.push("--exclude-standard");
  const files: GitFiles = { root, tracked: new Set(), others: new Set() };
  for (const record of git(cwd, [...args, "--", ".", ":(exclude,glob)**/.omp-enhance/**"]).split("\0")) {
    if (!record) continue;
    const rel = record.slice(2);
    if (rel.includes("\uFFFD") || rel.includes("\\")) throw new Error("Cannot represent Git path safely: " + JSON.stringify(rel));
    if (rel.split("/").includes(".omp-enhance")) continue;
    (record[0] === "?" ? files.others : files.tracked).add(rel);
  }
  // Project skills remain under the workspace integrity policy even when
  // a blanket .omp/ ignore hides host state. Git still selects the paths.
  if (respectIgnore && existsSync(path.join(cwd, ".omp/skills"))) {
    for (const rel of git(cwd, ["ls-files", "--others", "-z", "--", ".omp/skills"]).split("\0")) {
      if (rel && !rel.split("/").includes(".omp-enhance")) files.others.add(rel);
    }
  }
  return files;
}

// An indexed directory may have been replaced by a symlink since checkout.
// Record the link itself if visible, but never follow stale child index paths.
export function hasWorkspaceParents(cwd: string, rel: string, checked: Map<string, boolean>): boolean {
  const parent = path.dirname(rel);
  if (parent === ".") return true;
  const cached = checked.get(parent);
  if (cached !== undefined) return cached;
  const valid = hasWorkspaceParents(cwd, parent, checked)
    && Boolean(lstatSync(path.join(cwd, parent), { throwIfNoEntry: false })?.isDirectory());
  checked.set(parent, valid);
  return valid;
}

export function shouldTrackInWorkspaceSnapshot(rel: string, files: GitFiles, extraSkips?: ReadonlySet<string> | null): boolean {
  if (files.tracked.has(rel)) return true;
  if (!files.others.has(rel)) return false;
  return !rel.split("/").slice(0, -1).some((dir, i) =>
    extraSkips?.has(dir) || (DEFAULT_SKIP_DIRS.has(dir) && !(i === 0 && rel.startsWith(".omp/skills/"))));
}

export function getGitHeadShaSync(cwd: string): string | null {
  try { return git(cwd, ["rev-parse", "--verify", "HEAD"]).trim() || null; }
  catch { return null; }
}

export function listGitDirtyPathsSync(cwd: string, root = resolveGitRootSync(cwd)): string[] | null {
  if (!root) return null;
  try {
    // Porcelain v1 -z always reports root-relative names. Disable rename folding
    // so moves across the cwd boundary still expose the local add or deletion.
    const prefix = path.relative(root, realpathSync(cwd)).split(path.sep).join("/");
    const raw = git(cwd, ["status", "--porcelain=v1", "-z", "--no-renames", "-uall", "--", ".", ":(exclude,glob)**/.omp-enhance/**"]);
    const dirty = new Set<string>();
    for (const record of raw.split("\0")) {
      const name = record.slice(3);
      if (!name || (prefix && !name.startsWith(prefix + "/"))) continue;
      dirty.add(prefix ? name.slice(prefix.length + 1) : name);
    }
    return [...dirty];
  } catch { return null; } // Caller falls back to a full snapshot.
}

// Membership is re-enumerated every time. Also invalidate cached file contents
// when the rules change, including shared worktree excludes and ancestor rules.
export function gitRulePaths(cwd: string, files: GitFiles): string[] {
  const { root } = files;
  const paths = new Set([path.resolve(cwd, git(cwd, ["rev-parse", "--git-path", "info/exclude"]).trim())]);
  try { paths.add(path.resolve(cwd, git(cwd, ["config", "--path", "--get", "core.excludesFile"]).trim())); }
  catch {
    const config = process.env.XDG_CONFIG_HOME || path.join(process.env.HOME ?? "", ".config");
    paths.add(path.resolve(config, "git/ignore"));
  }
  const dirs = new Set<string>();
  const addDir = (dir: string) => {
    while (!dirs.has(dir)) {
      dirs.add(dir);
      paths.add(path.join(dir, ".gitignore"));
      if (dir === root || dir === path.dirname(dir)) break;
      dir = path.dirname(dir);
    }
  };
  const base = realpathSync(cwd);
  addDir(base);
  const checked = new Map<string, boolean>();
  for (const group of [files.tracked, files.others]) {
    for (const rel of group) {
      if (shouldTrackInWorkspaceSnapshot(rel, files) && hasWorkspaceParents(base, rel, checked)) addDir(path.dirname(path.join(base, rel)));
    }
  }
  return [...paths].sort();
}
