import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { SnapshotEntry } from "./types.ts";

const MAX_ORIENTATION_CHARS = 1_200;
const MAX_TOP_ENTRIES = 14;
const MAX_DIRTY_LINES = 8;
const MAX_MANIFEST_READ_BYTES = 64 * 1024;

const KEY_ENTRY_FILES = [
  "AGENTS.md",
  "CLAUDE.md",
  "README.md",
  "package.json",
  "pyproject.toml",
  "requirements.txt",
  "Cargo.toml",
  "go.mod",
  "Makefile",
  "CMakeLists.txt",
  "Dockerfile",
  "docker-compose.yml",
  "compose.yaml",
] as const;

function readSmallUtf8(absPath: string, entry: SnapshotEntry | undefined): string | null {
  if (!entry || entry.byteSize > MAX_MANIFEST_READ_BYTES) return null;
  try {
    return readFileSync(absPath, "utf8");
  } catch {
    return null;
  }
}

function detectPackageScripts(cwd: string, baseline: ReadonlyMap<string, SnapshotEntry>): string | null {
  const raw = readSmallUtf8(path.join(cwd, "package.json"), baseline.get("package.json"));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { scripts?: Record<string, unknown> };
    const names = Object.keys(parsed?.scripts ?? {}).filter((k) => k.trim().length > 0);
    if (names.length === 0) return null;
    const shown = names.slice(0, 12);
    const more = names.length > shown.length ? `, +${names.length - shown.length} more` : "";
    return `package.json scripts: [${shown.join(", ")}${more}]`;
  } catch {
    return null;
  }
}

function detectMakefileTargets(cwd: string, baseline: ReadonlyMap<string, SnapshotEntry>): string | null {
  const raw = readSmallUtf8(path.join(cwd, "Makefile"), baseline.get("Makefile"));
  if (!raw) return null;
  const targets: string[] = [];
  for (const line of raw.split("\n")) {
    const m = /^([a-zA-Z0-9_.-]+)\s*:(?![=])/.exec(line);
    if (!m) continue;
    const name = m[1]!;
    if (name.startsWith(".") || targets.includes(name)) continue;
    targets.push(name);
    if (targets.length >= 10) break;
  }
  return targets.length > 0 ? `Makefile targets: [${targets.join(", ")}]` : null;
}

function detectPyprojectTools(cwd: string, baseline: ReadonlyMap<string, SnapshotEntry>): string | null {
  const raw = readSmallUtf8(path.join(cwd, "pyproject.toml"), baseline.get("pyproject.toml"));
  if (!raw) return null;
  const tools = new Set<string>();
  for (const m of raw.matchAll(/^\s*\[tool\.([a-zA-Z0-9_-]+)/gm)) {
    tools.add(m[1]!);
    if (tools.size >= 8) break;
  }
  return tools.size > 0 ? `pyproject tools: [${[...tools].join(", ")}]` : null;
}

function readGitQuickStatus(cwd: string): string | null {
  if (!existsSync(path.join(cwd, ".git"))) return null;
  try {
    const out = execFileSync("git", ["status", "--short", "--branch"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 800,
    }).trimEnd();
    if (!out) return null;
    const lines = out.split("\n").filter(Boolean);
    const branch = (lines[0] ?? "").replace(/^##\s*/, "").trim();
    const dirty = lines.slice(1);
    if (dirty.length === 0) return `Git: ${branch || "repo"} (clean)`;
    const shown = dirty.slice(0, MAX_DIRTY_LINES).map((l) => l.trim());
    const more = dirty.length > shown.length ? ` (+${dirty.length - shown.length} more)` : "";
    return `Git: ${branch || "repo"} (${dirty.length} dirty: ${shown.join(", ")}${more})`;
  } catch {
    return null;
  }
}

/**
 * Builds a compact, domain-agnostic cold-start workspace orientation block
 * strictly from the already-captured baseline snapshot plus a fast git status check.
 * Works identically for software repos, data/ML folders, writing/docs, creative media,
 * and non-Git directories. Never throws and never exceeds MAX_ORIENTATION_CHARS.
 */
export function buildWorkspaceOrientation(
  cwd: string,
  baseline: ReadonlyMap<string, SnapshotEntry>,
): string {
  if (baseline.size === 0) return "Workspace orientation: empty directory (0 files).";

  const dirCounts = new Map<string, number>();
  const rootFiles: string[] = [];
  const extCounts = new Map<string, number>();

  for (const rel of baseline.keys()) {
    const slashIdx = rel.indexOf("/");
    if (slashIdx > 0) {
      const topDir = rel.slice(0, slashIdx);
      dirCounts.set(topDir, (dirCounts.get(topDir) ?? 0) + 1);
    } else {
      rootFiles.push(rel);
    }
    const base = path.posix.basename(rel);
    const dotIdx = base.lastIndexOf(".");
    const ext = dotIdx > 0 ? base.slice(dotIdx).toLowerCase() : "(no-ext)";
    extCounts.set(ext, (extCounts.get(ext) ?? 0) + 1);
  }

  const sortedDirs = [...dirCounts.entries()]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .map(([d, n]) => `${d}/ (${n})`);
  const sortedRootFiles = rootFiles.sort((a, b) => a.localeCompare(b));
  const combinedEntries = [...sortedDirs, ...sortedRootFiles];
  const shownEntries = combinedEntries.slice(0, MAX_TOP_ENTRIES);
  const moreEntries = combinedEntries.length > shownEntries.length
    ? `, +${combinedEntries.length - shownEntries.length} more`
    : "";

  const topTypes = [...extCounts.entries()]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([ext, n]) => `${ext}:${n}`);

  const keyFiles = KEY_ENTRY_FILES.filter((f) => baseline.has(f));
  const hints = [
    detectPackageScripts(cwd, baseline),
    detectPyprojectTools(cwd, baseline),
    detectMakefileTargets(cwd, baseline),
  ].filter((x): x is string => Boolean(x));
  const gitLine = readGitQuickStatus(cwd);

  const lines = [
    `Workspace orientation (${baseline.size} files):`,
    `- Layout: ${shownEntries.join(", ")}${moreEntries}`,
    `- File types: ${topTypes.join(", ")}`,
    ...(keyFiles.length > 0 ? [`- Key entry files: ${keyFiles.join(", ")}`] : []),
    ...hints.map((h) => `- ${h}`),
    ...(gitLine ? [`- ${gitLine}`] : []),
  ];
  const joined = lines.join("\n");
  return joined.length <= MAX_ORIENTATION_CHARS
    ? joined
    : `${joined.slice(0, MAX_ORIENTATION_CHARS - 16)}\n... (truncated)`;
}

const SCAN_SKIP_DIRS = new Set([".git", "node_modules", ".omp-enhance", "dist", "build", ".next", "__pycache__", ".venv"]);

export function buildProjectOrientation(cwd: string): string {
  const entries = new Map<string, SnapshotEntry>();
  const walk = (dir: string, relBase: string, depth: number): void => {
    if (depth > 3 || entries.size >= 400) return;
    let items;
    try {
      items = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (entries.size >= 400) break;
      const rel = relBase ? `${relBase}/${item.name}` : item.name;
      if (item.isDirectory()) {
        if (!SCAN_SKIP_DIRS.has(item.name)) walk(path.join(dir, item.name), rel, depth + 1);
      } else if (item.isFile()) {
        try {
          const st = statSync(path.join(dir, item.name));
          entries.set(rel, { sha256: "", byteSize: st.size });
        } catch {
          entries.set(rel, { sha256: "", byteSize: 0 });
        }
      }
    }
  };
  walk(cwd, "", 0);
  return buildWorkspaceOrientation(cwd, entries);
}
