import { randomUUID } from "node:crypto";
import {
  closeSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";

const identity = (s: { dev: bigint; ino: bigint }) => s.dev + "/" + s.ino;
const stat = (file: string) => lstatSync(file, { bigint: true, throwIfNoEntry: false });

// Darwin exposes its system temporary directories via root aliases. Only
// accept these exact system mappings, never a project- or user-owned alias.
export function configPath(file: string): string {
  const absolute = path.resolve(file);
  if (process.platform !== "darwin") return absolute;
  const first = "/" + absolute.split("/")[1];
  if (["/tmp", "/var", "/etc"].includes(first) && realpathSync(first) === "/private" + first) return "/private" + absolute;
  return absolute;
}

function directories(dir: string, create = false) {
  const absolute = configPath(dir);
  let current = path.parse(absolute).root;
  const ids: string[] = [];
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let entry = stat(current);
    if (!entry && create) {
      try { mkdirSync(current, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      entry = stat(current);
    }
    if (!entry) break;
    if (!entry.isDirectory()) throw new Error("拒绝符号链接或非目录配置路径 · " + current);
    ids.push(identity(entry));
  }
  return ids;
}

export function bindConfigDir(dir: string) {
  const before = directories(dir);
  return () => {
    const after = directories(dir);
    if (before.some((id, i) => id !== after[i])) throw new Error("配置目录已变更，请重新打开 · " + dir);
  };
}

export function configFileIdentity(file: string) {
  directories(path.dirname(file));
  const info = stat(file);
  if (!info) return;
  if (!info.isFile()) throw new Error("拒绝符号链接，仅能编辑普通配置文件 · " + file);
  return { id: identity(info), mode: Number(info.mode & 0o777n) };
}

// Never reclaim another process's lock by age. On abnormal process exit the
// owner record lets an operator verify the PID before removing a stale lock.
function exclusive<T>(file: string, text: string, mode: number, run: (check: () => void) => T): T {
  const checkDir = bindConfigDir(path.dirname(file));
  let fd: number;
  try { fd = openSync(file, "wx", mode); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error("配置写入冲突，请重新打开。若进程异常退出，请核实锁的持有者 · " + file);
  }
  const id = identity(fstatSync(fd, { bigint: true }));
  const check = () => {
    checkDir();
    if (configFileIdentity(file)?.id !== id) throw new Error("配置写入位置已变更 · " + file);
  };
  try {
    writeFileSync(fd, text);
    check();
    return run(check);
  } finally {
    closeSync(fd);
    checkDir();
    if (configFileIdentity(file)?.id === id) unlinkSync(file);
  }
}

// Synchronous critical section shared across cooperating OMP windows. Check
// ancestry again at publication. Portable node:fs cannot prevent a hostile
// external rename between the final check and rename/unlink.
export function withConfigLocks<T>(dirs: string[], run: (check: () => void) => T): T {
  const roots = [...new Set(dirs.map(configPath))].sort();
  if (!roots.length) throw new Error("缺少配置写入范围。");
  function acquire(i: number, check: () => void): T {
    if (i === roots.length) return run(check);
    const dir = roots[i]!;
    directories(dir, true);
    const file = path.join(dir, ".omp-enhance-write.lock");
    return exclusive(file, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), 0o600,
      verify => acquire(i + 1, () => { check(); verify(); }));
  }
  return acquire(0, () => {});
}

export function replaceConfig(file: string, text: string, check: () => void) {
  const mode = configFileIdentity(file)?.mode ?? 0o600;
  const temp = path.join(path.dirname(file), "." + randomUUID() + ".tmp");
  exclusive(temp, text, mode, verify => {
    check();
    verify();
    renameSync(temp, file);
  });
}
