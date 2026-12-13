import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { SnapshotEntry } from "./types.ts";

const MAX_ORIENTATION_CHARS = 1_200, MAX_TOP_ENTRIES = 14, MAX_DIRTY_LINES = 8, MAX_MANIFEST_READ_BYTES = 64 * 1024;
const KEY_ENTRY_FILES = [
  "AGENTS.md", "CLAUDE.md", "SPEC.md", "spec.md", "docs/SPEC.md", "docs/spec.md", "README.md",
  "package.json", "pyproject.toml", "requirements.txt", "Cargo.toml", "go.mod",
  "Makefile", "CMakeLists.txt", "Dockerfile", "docker-compose.yml", "compose.yaml",
] as const;

function readSmallUtf8(absPath: string, entry: SnapshotEntry | undefined): string | null {
  if (!entry || entry.byteSize > MAX_MANIFEST_READ_BYTES) return null;
  try { return readFileSync(absPath, "utf8"); } catch { return null; }
}

function detectPackageScripts(cwd: string, baseline: ReadonlyMap<string, SnapshotEntry>): string | null {
  const raw = readSmallUtf8(path.join(cwd, "package.json"), baseline.get("package.json"));
  if (!raw) return null;
  try {
    const names = Object.keys((JSON.parse(raw) as { scripts?: Record<string, unknown> })?.scripts ?? {}).filter((k) => k.trim().length > 0);
    if (!names.length) return null;
    const shown = names.slice(0, 12);
    return `package.json scripts: [${shown.join(", ")}${names.length > shown.length ? `, +${names.length - shown.length} more` : ""}]`;
  } catch { return null; }
}

function detectMakefileTargets(cwd: string, baseline: ReadonlyMap<string, SnapshotEntry>): string | null {
  const raw = readSmallUtf8(path.join(cwd, "Makefile"), baseline.get("Makefile"));
  if (!raw) return null;
  const targets: string[] = [];
  for (const line of raw.split("\n")) {
    const name = /^([a-zA-Z0-9_.-]+)\s*:(?![=])/.exec(line)?.[1];
    if (!name || name.startsWith(".") || targets.includes(name)) continue;
    targets.push(name);
    if (targets.length >= 10) break;
  }
  return targets.length > 0 ? `Makefile targets: [${targets.join(", ")}]` : null;
}

function detectPyprojectTools(cwd: string, baseline: ReadonlyMap<string, SnapshotEntry>): string | null {
  const raw = readSmallUtf8(path.join(cwd, "pyproject.toml"), baseline.get("pyproject.toml"));
  if (!raw) return null;
  const tools = new Set<string>();
  for (const m of raw.matchAll(/^\s*\[tool\.([a-zA-Z0-9_-]+)/gm)) { tools.add(m[1]!); if (tools.size >= 8) break; }
  return tools.size > 0 ? `pyproject tools: [${[...tools].join(", ")}]` : null;
}

function readGitQuickStatus(cwd: string): string | null {
  if (!existsSync(path.join(cwd, ".git"))) return null;
  try {
    const out = execFileSync("git", ["status", "--short", "--branch"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 800 }).trimEnd();
    if (!out) return null;
    const [head = "", ...dirty] = out.split("\n").filter(Boolean);
    const branch = head.replace(/^##\s*/, "").trim() || "repo";
    if (!dirty.length) return `Git: ${branch} (clean)`;
    const shown = dirty.slice(0, MAX_DIRTY_LINES).map((l) => l.trim());
    return `Git: ${branch} (${dirty.length} dirty: ${shown.join(", ")}${dirty.length > shown.length ? ` (+${dirty.length - shown.length} more)` : ""})`;
  } catch { return null; }
}

export function buildWorkspaceOrientation(cwd: string, baseline: ReadonlyMap<string, SnapshotEntry>): string {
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
  const hints = [detectPackageScripts(cwd, baseline), detectPyprojectTools(cwd, baseline), detectMakefileTargets(cwd, baseline)].filter((x): x is string => Boolean(x));
  const gitLine = readGitQuickStatus(cwd);
  const joined = [
    `Workspace orientation (${baseline.size} files):`,
    `- Layout: ${shown.join(", ")}${combined.length > shown.length ? `, +${combined.length - shown.length} more` : ""}`,
    `- File types: ${topTypes.join(", ")}`,
    ...(keyFiles.length > 0 ? [`- Key entry files: ${keyFiles.join(", ")}`] : []),
    ...hints.map((h) => `- ${h}`),
    ...(gitLine ? [`- ${gitLine}`] : []),
  ].join("\n");
  return joined.length <= MAX_ORIENTATION_CHARS ? joined : `${joined.slice(0, MAX_ORIENTATION_CHARS - 16)}\n... (truncated)`;
}

const SCAN_SKIP_DIRS = new Set([".git", "node_modules", ".omp-rails", "dist", "build", ".next", "__pycache__", ".venv"]);

export function buildProjectOrientation(cwd: string): string {
  const entries = new Map<string, SnapshotEntry>();
  const queue: Array<{ dir: string; relBase: string; depth: number }> = [{ dir: cwd, relBase: "", depth: 0 }];
  while (queue.length > 0 && entries.size < 400) {
    const { dir, relBase, depth } = queue.shift()!;
    let items;
    try { items = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { continue; }
    for (const item of items) {
      if (entries.size >= 400) break;
      const rel = relBase ? `${relBase}/${item.name}` : item.name;
      if (item.isFile()) {
        try { entries.set(rel, { sha256: "", byteSize: statSync(path.join(dir, item.name)).size }); }
        catch { entries.set(rel, { sha256: "", byteSize: 0 }); }
      } else if (item.isDirectory() && depth < 3 && !SCAN_SKIP_DIRS.has(item.name)) {
        queue.push({ dir: path.join(dir, item.name), relBase: rel, depth: depth + 1 });
      }
    }
  }
  return buildWorkspaceOrientation(cwd, entries);
}
