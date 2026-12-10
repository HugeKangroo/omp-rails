import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { normalizeRelPath, resolveSafeTargetRealpath } from "../core/paths.ts";

const SKIP_DIRS = new Set([".git", "node_modules", ".omp-enhance", "dist", "build", ".next", "__pycache__", ".venv"]);
const MAX_HASH_FILE_BYTES = 1024 * 1024;
const MAX_UNDO_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_FILES = 2_000;
const UNDO_FILE_REL = ".omp-enhance/last-apply-undo.json";

export interface LightFileEntry {
  size: number;
  mtimeMs: number;
  digest: string;
}

export interface DirDiffResult {
  added: string[];
  modified: string[];
  deleted: string[];
  allChanged: string[];
}

export interface UndoFileBackup {
  relPath: string;
  existed: boolean;
  contentBase64?: string;
  skippedTooLarge?: boolean;
}

export interface ApplyUndoRecord {
  runId: string;
  appliedAt: number;
  files: UndoFileBackup[];
}

export function snapshotDirLight(cwd: string): Map<string, LightFileEntry> {
  const out = new Map<string, LightFileEntry>();
  const walk = (dir: string, relBase: string, depth: number): void => {
    if (depth > 6 || out.size >= MAX_SCAN_FILES) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (out.size >= MAX_SCAN_FILES) break;
      const rel = normalizeRelPath(relBase ? `${relBase}/${ent.name}` : ent.name);
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) walk(abs, rel, depth + 1);
      } else if (ent.isFile()) {
        try {
          const st = statSync(abs);
          const digest = st.size <= MAX_HASH_FILE_BYTES
            ? new Bun.CryptoHasher("sha256").update(readFileSync(abs)).digest("hex")
            : `stat:${st.size}:${Math.trunc(st.mtimeMs)}`;
          out.set(rel, { size: st.size, mtimeMs: st.mtimeMs, digest });
        } catch (err) {
          void err;
        }
      }
    }
  };
  walk(cwd, "", 0);
  return out;
}

export function diffDirSnapshots(
  before: ReadonlyMap<string, LightFileEntry>,
  after: ReadonlyMap<string, LightFileEntry>,
): DirDiffResult {
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  for (const [rel, cur] of after) {
    const prev = before.get(rel);
    if (!prev) added.push(rel);
    else if (prev.digest !== cur.digest) modified.push(rel);
  }
  for (const rel of before.keys()) {
    if (!after.has(rel)) deleted.push(rel);
  }
  added.sort();
  modified.sort();
  deleted.sort();
  return { added, modified, deleted, allChanged: [...new Set([...added, ...modified, ...deleted])].sort() };
}

export function buildNonGitDiffSummary(cwd: string, diff: DirDiffResult): { diffStat: string; diffPatch: string } {
  const statLines = [
    ...diff.added.map((f) => `A ${f}`),
    ...diff.modified.map((f) => `M ${f}`),
    ...diff.deleted.map((f) => `D ${f}`),
  ];
  const snippets: string[] = [];
  let budget = 8_000;
  for (const rel of [...diff.added, ...diff.modified]) {
    if (budget <= 0) break;
    const abs = path.join(cwd, rel);
    try {
      const st = statSync(abs);
      if (!st.isFile() || st.size > 64 * 1024) continue;
      const body = readFileSync(abs, "utf8").slice(0, Math.min(2_000, budget));
      snippets.push(`--- ${rel} ---\n${body}`);
      budget -= body.length;
    } catch (err) {
      void err;
    }
  }
  return {
    diffStat: statLines.join("\n") || "(no file changes)",
    diffPatch: snippets.join("\n\n") || statLines.join("\n"),
  };
}

export function saveApplyUndoSnapshot(cwd: string, runId: string, targetFiles: readonly string[]): void {
  const backups: UndoFileBackup[] = [];
  for (const raw of targetFiles) {
    const relPath = normalizeRelPath(raw);
    const safe = resolveSafeTargetRealpath(cwd, relPath);
    if (safe.escapesWorkspace) continue;
    const abs = path.join(cwd, relPath);
    if (!existsSync(abs)) {
      backups.push({ relPath, existed: false });
      continue;
    }
    try {
      const st = statSync(abs);
      if (!st.isFile() || st.size > MAX_UNDO_FILE_BYTES) {
        backups.push({ relPath, existed: true, skippedTooLarge: true });
      } else {
        backups.push({ relPath, existed: true, contentBase64: readFileSync(abs).toString("base64") });
      }
    } catch {
      backups.push({ relPath, existed: true, skippedTooLarge: true });
    }
  }
  const dest = path.join(cwd, UNDO_FILE_REL);
  mkdirSync(path.dirname(dest), { recursive: true });
  const record: ApplyUndoRecord = { runId, appliedAt: Date.now(), files: backups };
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2), "utf8");
  renameSync(tmp, dest);
}

export function restoreLastApplyUndo(cwd: string): { ok: boolean; restoredFiles: string[]; skippedFiles: string[]; error?: string } {
  const undoFile = path.join(cwd, UNDO_FILE_REL);
  if (!existsSync(undoFile)) {
    return { ok: false, restoredFiles: [], skippedFiles: [], error: "当前项目没有可撤回的最近一次写回记录。" };
  }
  let record: ApplyUndoRecord;
  try {
    record = JSON.parse(readFileSync(undoFile, "utf8")) as ApplyUndoRecord;
  } catch {
    return { ok: false, restoredFiles: [], skippedFiles: [], error: "撤回记录文件已损坏，无法自动撤回。" };
  }
  const restoredFiles: string[] = [];
  const skippedFiles: string[] = [];
  for (const entry of record.files ?? []) {
    const safe = resolveSafeTargetRealpath(cwd, entry.relPath);
    if (safe.escapesWorkspace) {
      skippedFiles.push(entry.relPath);
      continue;
    }
    const abs = path.join(cwd, entry.relPath);
    if (!entry.existed) {
      if (existsSync(abs)) rmSync(abs, { force: true });
      restoredFiles.push(entry.relPath);
      continue;
    }
    if (entry.skippedTooLarge || typeof entry.contentBase64 !== "string") {
      skippedFiles.push(entry.relPath);
      continue;
    }
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, Buffer.from(entry.contentBase64, "base64"));
    restoredFiles.push(entry.relPath);
  }
  rmSync(undoFile, { force: true });
  return { ok: true, restoredFiles: restoredFiles.sort(), skippedFiles: skippedFiles.sort() };
}
