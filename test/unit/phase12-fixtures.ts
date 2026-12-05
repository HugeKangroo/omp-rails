import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EnhanceStore } from "../../src/core/store.ts";
import type { RoleSpec } from "../../src/core/types.ts";
import ompEnhance from "../../src/entry.ts";

export const builtinRolesDir = path.resolve(import.meta.dir, "../../roles");
const tmpDirs: string[] = [];

export function cleanup() {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
}

export function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `omp-enhance-p12-${prefix}-`));
  tmpDirs.push(dir);
  return dir;
}

export function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

export function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

export function initGitRepo(files: Record<string, string>): { cwd: string; store: EnhanceStore } {
  const cwd = makeTmpDir("git");
  for (const [rel, content] of Object.entries(files)) writeText(path.join(cwd, rel), content);
  git(cwd, ["init"]);
  git(cwd, ["config", "user.name", "Test"]);
  git(cwd, ["config", "user.email", "test@local"]);
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", "init"]);
  return { cwd, store: new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite")) };
}

export function makeRole(id: string, ro = false): RoleSpec {
  return {
    id, name: id.toUpperCase(), description: id, stance: "work", method: ["do"],
    permissions: { tools: ro ? ["read", "grep"] : ["read", "write", "edit", "bash"], ...(ro ? { writable: [], protected: ["**"] } : { protected: [".git/**"] }) },
    exit: { requireToolEvidence: false, criteria: [] },
    source: "builtin", filePath: `/tmp/${id}.yaml`, contentSha256: `sha-${id}`,
  };
}

export function makeHarness(opts: { cwd: string; globalDir: string; lockPath: string; runnerFactory?: (pi: any, ctx: any) => any }) {
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(ev: any, ctx: any) => any>>();
  const sentMessages: any[] = [];
  const pi = {
    cwd: opts.cwd,
    on(ev: string, fn: (ev: any, ctx: any) => any) { handlers.set(ev, [...(handlers.get(ev) ?? []), fn]); },
    registerTool(spec: any) { tools.set(spec.name, spec); },
    registerCommand() {},
    registerMessageRenderer() {},
    sendMessage(msg: any, delivery?: any) { sentMessages.push({ msg, delivery }); },
    getAllTools: () => [{ name: "read" }, { name: "grep" }, { name: "write" }, { name: "edit" }, { name: "bash" }],
    async setActiveTools() {},
    pi: { settings: {} },
  };
  ompEnhance(pi, {
    globalRolesDir: opts.globalDir, builtinRolesDir, pluginLockPath: opts.lockPath,
    ...(opts.runnerFactory ? { runnerFactory: opts.runnerFactory } : {}),
  });
  const emit = async (ev: string, payload: any, ctx: any) => {
    let last: any;
    for (const fn of handlers.get(ev) ?? []) last = await fn(payload, ctx);
    return last;
  };
  return { pi, tools, sentMessages, emit };
}
