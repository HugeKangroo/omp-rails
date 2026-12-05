import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";

export function runGit(cwd: string, args: readonly string[], extraEnv?: Record<string, string>,
  io?: { input?: string; stdoutFd?: number; timeout?: number }) {
  const res = spawnSync("git", ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
    cwd, encoding: "utf8", input: io?.input, timeout: io?.timeout ?? 60_000,
    stdio: io?.stdoutFd === undefined ? "pipe" : ["ignore", io.stdoutFd, "pipe"],
    maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_NO_LAZY_FETCH: "1", ...extraEnv },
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

function gitCommonDirectory(cwd: string) {
  return realpathSync(git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).replace(/\n$/, ""));
}

// The managed checkout layout mirrors the project subdirectory under exactly
// one Flow and node. Callers supply canonical paths and check internal links.
export function managedCheckout(root: string, project: string, cwd: string, flow?: string) {
  const trees = path.join(root, ".omp-enhance", "worktrees");
  const [owner, node, ...tail] = path.relative(trees, cwd).split(path.sep);
  if (!owner || owner === ".." || !node || node === ".." || (flow && owner !== flow)) return;
  const checkout = path.join(trees, owner, node);
  if (tail.join(path.sep) !== path.relative(root, project) || path.join(checkout, ...tail) !== cwd) return;
  return checkout;
}

export function ownsGitCheckout(root: string, project: string, cwd: string, flow?: string) {
  const checkout = managedCheckout(root, project, cwd, flow);
  return Boolean(checkout && resolveGitLayout(cwd).gitRoot === checkout && gitCommonDirectory(cwd) === gitCommonDirectory(project));
}
