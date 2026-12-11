import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { normalizeRelPath, resolveSafeTargetRealpath } from "../core/paths.ts";

const SKIP_DIRS = new Set([".git", "node_modules", ".omp-rails", "dist", "build", ".next", "__pycache__", ".venv"]);
const MAX_HASH_FILE_BYTES = 1024 * 1024;
const MAX_UNDO_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_FILES = 4_000;
const UNDO_FILE_REL = ".omp-rails/last-apply-undo.json";

export interface LightFileEntry {
  size: number;
  mtimeMs: number;
  digest: string;
  isSymlink?: boolean;
  symlinkTarget?: string;
  contentBase64?: string;
  skippedTooLarge?: boolean;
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
  isSymlink?: boolean;
  symlinkTarget?: string;
  contentBase64?: string;
  skippedTooLarge?: boolean;
}

export interface ApplyUndoRecord {
  runId: string;
  appliedAt: number;
  files: UndoFileBackup[];
}

export function snapshotDirLight(cwd: string, options: { captureBytes?: boolean } = {}): Map<string, LightFileEntry> {
  const out = new Map<string, LightFileEntry>();
  const walk = (dir: string, relBase: string, depth: number): void => {
    if (depth > 10 || out.size >= MAX_SCAN_FILES) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (out.size >= MAX_SCAN_FILES) break;
      const rel = normalizeRelPath(relBase ? `${relBase}/${ent.name}` : ent.name);
      const abs = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        try {
          const target = readlinkSync(abs);
          out.set(rel, { size: 0, mtimeMs: 0, digest: `symlink:${target}`, isSymlink: true, symlinkTarget: target });
        } catch (err) { void err; }
        continue;
      }
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) walk(abs, rel, depth + 1);
      } else if (ent.isFile()) {
        try {
          const st = lstatSync(abs);
          if (st.size <= MAX_HASH_FILE_BYTES) {
            const buf = readFileSync(abs);
            const digest = new Bun.CryptoHasher("sha256").update(buf).digest("hex");
            out.set(rel, {
              size: st.size,
              mtimeMs: st.mtimeMs,
              digest,
              ...(options.captureBytes ? { contentBase64: buf.toString("base64") } : {}),
            });
          } else {
            out.set(rel, {
              size: st.size,
              mtimeMs: st.mtimeMs,
              digest: `stat:${st.size}:${Math.trunc(st.mtimeMs)}`,
              ...(options.captureBytes ? { skippedTooLarge: true } : {}),
            });
          }
        } catch (err) { void err; }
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
      const st = lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile() || st.size > 64 * 1024) continue;
      const buf = readFileSync(abs);
      if (buf.includes(0)) continue;
      const body = buf.toString("utf8").slice(0, Math.min(2_000, budget));
      snippets.push(`--- ${rel} ---\n${body}`);
      budget -= body.length;
    } catch (err) { void err; }
  }
  return {
    diffStat: statLines.join("\n") || "(no file changes)",
    diffPatch: snippets.join("\n\n") || statLines.join("\n"),
  };
}

function parentEscapesWorkspace(cwd: string, relPath: string): boolean {
  const raw = normalizeRelPath(relPath);
  if (!raw || raw.startsWith("/") || /^[a-zA-Z]:/.test(raw) || raw.includes("\0")) return true;
  const parts = raw.split("/");
  if (parts.some((seg) => seg === "" || seg === "." || seg === "..")) return true;
  if (parts[0] === ".git" || parts[0] === ".omp-rails") return true;
  const target = resolveSafeTargetRealpath(cwd, raw);
  if (target.escapesWorkspace || !target.relPath) return true;
  const parent = path.posix.dirname(raw);
  return parent !== "." && resolveSafeTargetRealpath(cwd, parent).escapesWorkspace;
}

function writeUndoRecord(cwd: string, record: ApplyUndoRecord): void {
  const dest = path.join(cwd, UNDO_FILE_REL);
  mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2), "utf8");
  renameSync(tmp, dest);
}

export function saveApplyUndoSnapshot(cwd: string, runId: string, targetFiles: readonly string[]): void {
  const backups: UndoFileBackup[] = [];
  for (const raw of targetFiles) {
    const relPath = normalizeRelPath(raw);
    if (parentEscapesWorkspace(cwd, relPath)) continue;
    const abs = path.join(cwd, relPath);
    const st = lstatSync(abs, { throwIfNoEntry: false });
    if (!st) {
      backups.push({ relPath, existed: false });
      continue;
    }
    if (st.isSymbolicLink()) {
      try {
        backups.push({ relPath, existed: true, isSymlink: true, symlinkTarget: readlinkSync(abs) });
      } catch {
        backups.push({ relPath, existed: true, skippedTooLarge: true });
      }
      continue;
    }
    if (!st.isFile() || st.size > MAX_UNDO_FILE_BYTES) {
      backups.push({ relPath, existed: true, skippedTooLarge: true });
    } else {
      try {
        backups.push({ relPath, existed: true, contentBase64: readFileSync(abs).toString("base64") });
      } catch {
        backups.push({ relPath, existed: true, skippedTooLarge: true });
      }
    }
  }
  writeUndoRecord(cwd, { runId, appliedAt: Date.now(), files: backups });
}

export function saveNonGitUndoFromSnapshot(
  cwd: string,
  runId: string,
  beforeSnap: ReadonlyMap<string, LightFileEntry>,
  changedFiles: readonly string[],
): void {
  const byPath = new Map<string, UndoFileBackup>();
  const dest = path.join(cwd, UNDO_FILE_REL);
  if (existsSync(dest)) {
    try {
      const existing = JSON.parse(readFileSync(dest, "utf8")) as ApplyUndoRecord;
      if (existing?.runId === runId && Array.isArray(existing.files)) {
        for (const f of existing.files) byPath.set(f.relPath, f);
      }
    } catch (err) { void err; }
  }
  for (const raw of changedFiles) {
    const relPath = normalizeRelPath(raw);
    if (parentEscapesWorkspace(cwd, relPath) || byPath.has(relPath)) continue;
    const prev = beforeSnap.get(relPath);
    if (!prev) {
      byPath.set(relPath, { relPath, existed: false });
    } else if (prev.isSymlink && prev.symlinkTarget !== undefined) {
      byPath.set(relPath, { relPath, existed: true, isSymlink: true, symlinkTarget: prev.symlinkTarget });
    } else if (prev.skippedTooLarge || typeof prev.contentBase64 !== "string") {
      byPath.set(relPath, { relPath, existed: true, skippedTooLarge: true });
    } else {
      byPath.set(relPath, { relPath, existed: true, contentBase64: prev.contentBase64 });
    }
  }
  writeUndoRecord(cwd, { runId, appliedAt: Date.now(), files: [...byPath.values()] });
}

export function removeUndoRecord(cwd: string): void {
  const undoFile = path.join(cwd, UNDO_FILE_REL);
  if (existsSync(undoFile)) rmSync(undoFile, { force: true });
}

export function restoreLastApplyUndo(
  cwd: string,
  expectedRunId?: string,
): { ok: boolean; restoredFiles: string[]; skippedFiles: string[]; error?: string } {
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
  if (expectedRunId && record.runId !== expectedRunId) {
    return { ok: false, restoredFiles: [], skippedFiles: [], error: "撤回记录不属于当前计划，已跳过恢复。" };
  }
  const restoredFiles: string[] = [];
  const skippedFiles: string[] = [];
  for (const entry of record.files ?? []) {
    if (parentEscapesWorkspace(cwd, entry.relPath)) {
      skippedFiles.push(entry.relPath);
      continue;
    }
    const abs = path.join(cwd, entry.relPath);
    const cur = lstatSync(abs, { throwIfNoEntry: false });
    if (!entry.existed) {
      if (cur) rmSync(abs, { force: true, recursive: cur.isDirectory() });
      restoredFiles.push(entry.relPath);
      continue;
    }
    if (entry.isSymlink && typeof entry.symlinkTarget === "string") {
      if (cur) rmSync(abs, { force: true, recursive: cur.isDirectory() });
      mkdirSync(path.dirname(abs), { recursive: true });
      symlinkSync(entry.symlinkTarget, abs);
      restoredFiles.push(entry.relPath);
      continue;
    }
    if (entry.skippedTooLarge || typeof entry.contentBase64 !== "string") {
      skippedFiles.push(entry.relPath);
      continue;
    }
    if (cur?.isSymbolicLink() || cur?.isDirectory()) rmSync(abs, { force: true, recursive: cur.isDirectory() });
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, Buffer.from(entry.contentBase64, "base64"));
    restoredFiles.push(entry.relPath);
  }
  rmSync(undoFile, { force: true });
  return { ok: true, restoredFiles: restoredFiles.sort(), skippedFiles: skippedFiles.sort() };
}
