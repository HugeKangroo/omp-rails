import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { safeLstat } from "./paths.ts";

const MAX_ORIENTATION_CHARS = 1_200, MAX_TOP_ENTRIES = 14, MAX_MANIFEST_READ_BYTES = 64 * 1024;
const KEY_ENTRY_FILES = [
  "AGENTS.md", "CLAUDE.md", "SPEC.md", "spec.md", "docs/SPEC.md", "docs/spec.md", "README.md",
  "package.json", "pyproject.toml", "requirements.txt", "Cargo.toml", "go.mod",
  "Makefile", "CMakeLists.txt", "Dockerfile", "docker-compose.yml", "compose.yaml",
] as const;

function readSmallUtf8(absPath: string): string | null {
  const file = safeLstat(absPath);
  if (!file?.isFile() || file.size > MAX_MANIFEST_READ_BYTES) return null;
  try { return readFileSync(absPath, "utf8"); } catch { return null; }
}
function detectPackageScripts(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const names = Object.keys((JSON.parse(raw) as { scripts?: Record<string, unknown> })?.scripts ?? {}).filter((k) => k.trim().length > 0);
    if (!names.length) return null;
    const shown = names.slice(0, 12);
    return `package.json scripts: [${shown.join(", ")}${names.length > shown.length ? `, +${names.length - shown.length} more` : ""}]`;
  } catch { return null; }
}
function detectMakefileTargets(raw: string | null): string | null {
  if (!raw) return null;
  const targets: string[] = [];
  for (const line of raw.split("\n")) {
    const name = /^([a-zA-Z0-9_.-]+)\s*:(?![=])/.exec(line)?.[1];
    if (!name || name.startsWith(".") || targets.includes(name)) continue;
    targets.push(name); if (targets.length >= 10) break;
  }
  return targets.length > 0 ? `Makefile targets: [${targets.join(", ")}]` : null;
}
function detectPyprojectTools(raw: string | null): string | null {
  if (!raw) return null;
  const tools = new Set<string>();
  for (const m of raw.matchAll(/^\s*\[tool\.([a-zA-Z0-9_-]+)/gm)) { tools.add(m[1]!); if (tools.size >= 8) break; }
  return tools.size > 0 ? `pyproject tools: [${[...tools].join(", ")}]` : null;
}
function readGitQuickBranch(cwd: string): string | null {
  const headPath = path.join(cwd, ".git", "HEAD");
  if (!existsSync(headPath)) return null;
  const raw = readSmallUtf8(headPath)?.trim();
  if (!raw) return null;
  const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(raw)?.[1];
  return `Git: ${ref ?? raw.slice(0, 12)}`;
}

export function buildWorkspaceOrientation(cwd: string, baseline: Pick<ReadonlySet<string>, "size" | "keys" | "has">): string {
  if (baseline.size === 0) return "Workspace orientation: empty directory (0 files).";
  const dirCounts = new Map<string, number>(), extCounts = new Map<string, number>(), rootFiles: string[] = [];
  for (const rel of baseline.keys()) {
    const slashIdx = rel.indexOf("/");
    if (slashIdx > 0) { const d = rel.slice(0, slashIdx); dirCounts.set(d, (dirCounts.get(d) ?? 0) + 1); } else rootFiles.push(rel);
    const base = path.posix.basename(rel), dotIdx = base.lastIndexOf(".");
    const ext = dotIdx > 0 ? base.slice(dotIdx).toLowerCase() : "(no-ext)";
    extCounts.set(ext, (extCounts.get(ext) ?? 0) + 1);
  }
  const byCount = (a: [string, number], b: [string, number]) => (b[1] - a[1]) || a[0].localeCompare(b[0]);
  const combined = [...[...dirCounts.entries()].sort(byCount).map(([d, n]) => `${d}/ (${n})`), ...rootFiles.sort((a, b) => a.localeCompare(b))];
  const shown = combined.slice(0, MAX_TOP_ENTRIES);
  const topTypes = [...extCounts.entries()].sort(byCount).slice(0, 6).map(([ext, n]) => `${ext}:${n}`);
  const keyFiles = KEY_ENTRY_FILES.filter((f) => baseline.has(f));
  const read = (name: string) => baseline.has(name) ? readSmallUtf8(path.join(cwd, name)) : null;
  const hints = [detectPackageScripts(read("package.json")), detectPyprojectTools(read("pyproject.toml")), detectMakefileTargets(read("Makefile"))];
  const gitLine = readGitQuickBranch(cwd);
  const joined = [
    `Workspace orientation (${baseline.size} files):`,
    `- Layout: ${shown.join(", ")}${combined.length > shown.length ? `, +${combined.length - shown.length} more` : ""}`,
    `- File types: ${topTypes.join(", ")}`,
    ...(keyFiles.length > 0 ? [`- Key entry files: ${keyFiles.join(", ")}`] : []),
    ...hints.filter(Boolean).map(h => `- ${h}`),
    ...(gitLine ? [`- ${gitLine}`] : []),
  ].join("\n");
  return joined.length <= MAX_ORIENTATION_CHARS ? joined : `${joined.slice(0, MAX_ORIENTATION_CHARS - 16)}\n... (truncated)`;
}
const SCAN_SKIP_DIRS = new Set([".git", "node_modules", ".omp-rails", "dist", "build", ".next", "__pycache__", ".venv", "venv", "data"]);
export function buildProjectOrientation(cwd: string): string {
  const entries = new Set<string>();
  const queue: Array<{ dir: string; relBase: string; depth: number }> = [{ dir: cwd, relBase: "", depth: 0 }];
  while (queue.length > 0 && entries.size < 160) {
    const { dir, relBase, depth } = queue.shift()!;
    let items;
    try { items = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { continue; }
    for (const item of items) {
      if (entries.size >= 160) break;
      const rel = relBase ? `${relBase}/${item.name}` : item.name;
      if (item.isFile()) entries.add(rel);
      else if (item.isDirectory() && depth < 2 && !SCAN_SKIP_DIRS.has(item.name)) {
        queue.push({ dir: path.join(dir, item.name), relBase: rel, depth: depth + 1 });
      }
    }
  }
  return buildWorkspaceOrientation(cwd, entries);
}
