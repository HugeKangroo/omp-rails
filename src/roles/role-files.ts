import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { bindConfigDir, configFileIdentity, globalConfigRoot } from "../core/config-write.ts";
import type { RoleSource } from "../core/types.ts";
import { ROLE_ID_PATTERN } from "./serializer.ts";

function safeStatIsFile(filePath: string): boolean {
  try { return statSync(filePath).isFile(); } catch { return false; }
}

export function listYamlEntries(dir: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => /\.ya?ml$/i.test(entry.name) && (entry.isFile() || (entry.isSymbolicLink() && safeStatIsFile(path.join(dir, entry.name)))))
      .map((entry) => entry.name);
  } catch { return []; }
}

function findExactRoleFiles(dir: string, id: string): string[] {
  return listYamlEntries(dir).filter((name) => name === `${id}.yaml` || name === `${id}.yml`).map((name) => path.join(dir, name));
}

export function sortRoleFilesYamlPreferred(files: readonly string[]): string[] {
  return [...files].sort((left, right) => {
    const ls = left.replace(/\.ya?ml$/i, ""), rs = right.replace(/\.ya?ml$/i, "");
    return ls !== rs ? ls.localeCompare(rs) : (/\.yaml$/i.test(left) ? 1 : 0) - (/\.yaml$/i.test(right) ? 1 : 0);
  });
}

export function inferRoleSource(targetDir: string, globalRolesDir?: string): RoleSource {
  const resolvedTarget = path.resolve(targetDir);
  if (globalRolesDir && resolvedTarget === path.resolve(globalRolesDir)) return "global";
  return resolvedTarget.replaceAll(path.sep, "/").endsWith("/.omp/roles") ? "project" : "global";
}

export function roleConfigRoot(dir: string) {
  const parent = path.dirname(path.resolve(dir));
  return path.basename(parent) === ".omp" && path.basename(dir) === "roles" ? path.dirname(parent) : globalConfigRoot(dir);
}

function listPackDirs(baseDir: string, strict: boolean): Array<{ pack: string; dir: string }> {
  const packsRoot = path.join(baseDir, "packs");
  if (!existsSync(packsRoot)) return [];
  try {
    return readdirSync(packsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && ROLE_ID_PATTERN.test(e.name))
      .map((e) => ({ pack: e.name.toLowerCase(), dir: path.join(packsRoot, e.name) }))
      .sort((a, b) => a.pack.localeCompare(b.pack));
  } catch (error) { if (strict) throw error; return []; }
}

// All readers and writers traverse these directories in increasing precedence.
export function roleDirectories(base: string, strict = false): Array<{ dir: string; pack?: string }> {
  if (strict) bindConfigDir(path.join(base, "packs"), roleConfigRoot(base));
  return [{ dir: base }, ...listPackDirs(base, strict)];
}

// Discovery tolerates malformed and linked files. Writes must not mistake
// unreadable directories, case aliases, or linked siblings for absent files.
export function roleDefinitions(base: string, id: string, strict = false): string[] {
  return roleDirectories(base, strict).flatMap(({ dir }) => {
    if (!strict) return sortRoleFilesYamlPreferred(findExactRoleFiles(dir, id));
    bindConfigDir(dir, roleConfigRoot(base));
    if (!existsSync(dir)) return [];
    const names = [id + ".yaml", id + ".yml"];
    const matching = readdirSync(dir).filter(name => names.some(n => name.toLowerCase() === n.toLowerCase()));
    return sortRoleFilesYamlPreferred(matching).map(name => {
      if (!names.includes(name)) throw new Error("Role file already exists with different case: " + name);
      const file = path.join(dir, name);
      if (!configFileIdentity(file)) throw new Error("角色文件已移动 · " + file);
      return file;
    });
  });
}
