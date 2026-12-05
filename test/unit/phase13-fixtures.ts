import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EnhanceStore } from "../../src/core/store.ts";
import type { RoleSpec } from "../../src/core/types.ts";
import ompEnhance from "../../src/entry.ts";
import type { RoleSessionRunner } from "../../src/flow/orchestrator.ts";

export const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const tmpDirs: string[] = [];

export function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `omp-p13-${prefix}-`));
  tmpDirs.push(dir);
  return dir;
}

export function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

export function git(cwd: string, args: readonly string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return (res.stdout ?? "").trimEnd();
}

export function initGitRepo(files: Record<string, string>, opts?: { skipInitialAdd?: string[] }): { cwd: string; store: EnhanceStore } {
  const cwd = makeTmpDir("git");
  git(cwd, ["init", "-q"]);
  git(cwd, ["config", "user.name", "Test"]);
  git(cwd, ["config", "user.email", "test@local"]);
  const skip = new Set(opts?.skipInitialAdd ?? []);
  for (const [rel, body] of Object.entries(files)) {
    if (!skip.has(rel)) writeText(path.join(cwd, rel), body);
  }
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-q", "-m", "init"]);
  for (const rel of skip) writeText(path.join(cwd, rel), files[rel]!);
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
  return { cwd, store };
}

export function makeRole(id: string, overrides?: Partial<RoleSpec>): RoleSpec {
  return {
    id, name: id, description: id, source: "builtin", filePath: `/tmp/${id}.yaml`, contentSha256: `sha-${id}`,
    model: "inherit", method: ["Execute cleanly"],
    permissions: { tools: ["read", "write", "edit", "bash"], writable: ["**"], protected: [".git/**"] },
    exit: { requireToolEvidence: false, criteria: [] }, stance: `role ${id}`,
    ...overrides,
  };
}

export function makeHarness(opts: {
  cwd: string; globalDir: string; lockPath: string;
  runnerFactory?: () => RoleSessionRunner;
}) {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const sentMessages: Array<{ msg: any; opts: any }> = [];
  const pi: any = {
    cwd: opts.cwd,
    on(ev: string, fn: any) { handlers.set(ev, [...(handlers.get(ev) ?? []), fn]); },
    registerTool(t: any) { tools.set(t.name, t); },
    registerCommand(name: string, cmd: any) { commands.set(name, cmd); },
    registerMessageRenderer() {},
    getAllTools: () => [{ name: "read" }, { name: "write" }, { name: "edit" }, { name: "bash" }],
    setActiveTools: async () => {},
    sendMessage(msg: any, sendOpts: any) { sentMessages.push({ msg, opts: sendOpts }); },
  };
  ompEnhance(pi, {
    builtinRolesDir: BUILTIN_ROLES_DIR, globalRolesDir: opts.globalDir, pluginLockPath: opts.lockPath,
    ...(opts.runnerFactory ? { runnerFactory: opts.runnerFactory } : {}),
  });
  return {
    tools, commands, sentMessages,
    async emit(ev: string, payload: any, ctx: any) {
      let last: any;
      for (const fn of handlers.get(ev) ?? []) last = await fn(payload, ctx);
      return last;
    },
  };
}

export function cleanup() {
  while (tmpDirs.length > 0) {
    try { rmSync(tmpDirs.pop()!, { recursive: true, force: true }); } catch {}
  }
}
