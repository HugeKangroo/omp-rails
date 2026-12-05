import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const tempDirs: string[] = [];
export const repoRoot = path.resolve(import.meta.dir, "../..");
export const builtinRolesDir = path.join(repoRoot, "roles");

export function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omp-enhance-phase5-"));
  tempDirs.push(dir);
  return dir;
}

export function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

export function cleanup() {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}
