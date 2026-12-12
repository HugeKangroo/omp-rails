import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { normalizeRelPath, resolveSafeTargetRealpath } from "../core/paths.ts";

const MAX_UNDO_FILE_BYTES = 2 * 1024 * 1024;
const MAX_HASH_FILE_BYTES = 32 * 1024 * 1024;
const UNDO_FILE_REL = ".omp-rails/last-apply-undo.json";

export interface FileFingerprint {
  exists: boolean;
  kind?: "file" | "symlink" | "dir" | "other";
  sha256?: string;
  size?: number;
  mode?: number;
  symlinkTarget?: string;
}

export interface UndoFileBackup {
  relPath: string;
  existed: boolean;
  isSymlink?: boolean;
  symlinkTarget?: string;
  mode?: number;
  contentBase64?: string;
  skippedTooLarge?: boolean;
  after?: FileFingerprint;
}

export interface ApplyUndoRecord {
  version: 2;
  runId: string;
  baseCommit?: string;
  candidateCommit?: string;
  appliedAt: number;
  files: UndoFileBackup[];
}

export interface RestoreUndoResult {
  ok: boolean;
  restoredFiles: string[];
  skippedFiles: string[];
  driftedFiles: string[];
  error?: string;
}

export function captureFileFingerprint(absPath: string): FileFingerprint {
  const st = lstatSync(absPath, { throwIfNoEntry: false });
  if (!st) return { exists: false };
  if (st.isSymbolicLink()) {
    try { return { exists: true, kind: "symlink", symlinkTarget: readlinkSync(absPath) }; }
    catch { return { exists: true, kind: "other" }; }
  }
  if (st.isDirectory()) return { exists: true, kind: "dir" };
  if (!st.isFile()) return { exists: true, kind: "other" };
  const mode = st.mode & 0o777;
  if (st.size > MAX_HASH_FILE_BYTES) {
    return { exists: true, kind: "file", size: st.size, mode, sha256: `stat:${st.size}:${Math.trunc(st.mtimeMs)}` };
  }
  try {
    const sha256 = new Bun.CryptoHasher("sha256").update(readFileSync(absPath)).digest("hex");
    return { exists: true, kind: "file", sha256, size: st.size, mode };
  } catch {
    return { exists: true, kind: "other" };
  }
}

export function fingerprintsEqual(a: FileFingerprint, b: FileFingerprint): boolean {
  if (a.exists !== b.exists) return false;
  if (!a.exists) return true;
  if (a.kind !== b.kind) return false;
  if (a.kind === "symlink") return a.symlinkTarget === b.symlinkTarget;
  if (a.kind === "file") return a.sha256 === b.sha256 && a.size === b.size && a.mode === b.mode;
  return a.kind === "dir";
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

export function capturePreApplyBackups(cwd: string, targetFiles: readonly string[]): UndoFileBackup[] {
  const backups: UndoFileBackup[] = [];
  for (const raw of targetFiles) {
    const relPath = normalizeRelPath(raw);
    if (parentEscapesWorkspace(cwd, relPath)) continue;
    const abs = path.join(cwd, relPath);
    const st = lstatSync(abs, { throwIfNoEntry: false });
    if (!st) { backups.push({ relPath, existed: false }); continue; }
    if (st.isSymbolicLink()) {
      try { backups.push({ relPath, existed: true, isSymlink: true, symlinkTarget: readlinkSync(abs) }); }
      catch { backups.push({ relPath, existed: true, skippedTooLarge: true }); }
      continue;
    }
    const mode = st.mode & 0o777;
    if (!st.isFile() || st.size > MAX_UNDO_FILE_BYTES) {
      backups.push({ relPath, existed: true, mode, skippedTooLarge: true });
    } else {
      try { backups.push({ relPath, existed: true, mode, contentBase64: readFileSync(abs).toString("base64") }); }
      catch { backups.push({ relPath, existed: true, mode, skippedTooLarge: true }); }
    }
  }
  return backups;
}

export function saveApplyUndoRecord(
  cwd: string,
  meta: { runId: string; baseCommit?: string; candidateCommit?: string },
  preBackups: readonly UndoFileBackup[],
  captureAfter: boolean,
): void {
  const files = captureAfter
    ? preBackups.map((b) => ({ ...b, after: captureFileFingerprint(path.join(cwd, b.relPath)) }))
    : [...preBackups];
  writeUndoRecord(cwd, {
    version: 2, runId: meta.runId, appliedAt: Date.now(), files,
    ...(meta.baseCommit ? { baseCommit: meta.baseCommit } : {}),
    ...(meta.candidateCommit ? { candidateCommit: meta.candidateCommit } : {}),
  });
}

export function removeUndoRecord(cwd: string): void {
  const undoFile = path.join(cwd, UNDO_FILE_REL);
  if (existsSync(undoFile)) rmSync(undoFile, { force: true });
}

function failUndo(error: string, skippedFiles: string[] = [], driftedFiles: string[] = []): RestoreUndoResult {
  return { ok: false, restoredFiles: [], skippedFiles: skippedFiles.sort(), driftedFiles: driftedFiles.sort(), error };
}

export function restoreLastApplyUndo(cwd: string, expectedRunId?: string): RestoreUndoResult {
  const undoFile = path.join(cwd, UNDO_FILE_REL);
  if (!existsSync(undoFile)) return failUndo("当前项目没有可撤回的最近一次写回记录。");
  let record: ApplyUndoRecord;
  try { record = JSON.parse(readFileSync(undoFile, "utf8")) as ApplyUndoRecord; }
  catch { return failUndo("撤回记录文件已损坏，无法自动撤回。"); }
  if (expectedRunId && record.runId !== expectedRunId) return failUndo("撤回记录不属于当前计划，已跳过恢复。");

  const safeEntries: UndoFileBackup[] = [];
  const skippedFiles: string[] = [];
  const driftedFiles: string[] = [];
  let missingFingerprint = false;
  for (const entry of record.files ?? []) {
    if (parentEscapesWorkspace(cwd, entry.relPath)) { skippedFiles.push(entry.relPath); continue; }
    if (!entry.after) { missingFingerprint = true; driftedFiles.push(entry.relPath); continue; }
    if (!fingerprintsEqual(captureFileFingerprint(path.join(cwd, entry.relPath)), entry.after)) {
      driftedFiles.push(entry.relPath);
      continue;
    }
    safeEntries.push(entry);
  }
  if (driftedFiles.length > 0) {
    const list = [...driftedFiles].sort().join(", ");
    const msg = missingFingerprint
      ? `撤回已中止：撤回记录缺少写后指纹校验信息（${list}），为防覆盖人工改动未修改任何文件，记录已保留在 ${UNDO_FILE_REL}。`
      : `撤回已中止：以下文件在写回后已有后续改动（${list}），继续撤回会覆盖或误删人工编辑。未修改任何文件，恢复材料已保留在 ${UNDO_FILE_REL}。`;
    return failUndo(msg, skippedFiles, driftedFiles);
  }

  const restoredFiles: string[] = [];
  for (const entry of safeEntries) {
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
    if (entry.skippedTooLarge || typeof entry.contentBase64 !== "string") { skippedFiles.push(entry.relPath); continue; }
    if (cur?.isSymbolicLink() || cur?.isDirectory()) rmSync(abs, { force: true, recursive: cur.isDirectory() });
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, Buffer.from(entry.contentBase64, "base64"));
    if (typeof entry.mode === "number") { try { chmodSync(abs, entry.mode); } catch (err) { void err; } }
    restoredFiles.push(entry.relPath);
  }
  rmSync(undoFile, { force: true });
  return { ok: true, restoredFiles: restoredFiles.sort(), skippedFiles: skippedFiles.sort(), driftedFiles: [] };
}
