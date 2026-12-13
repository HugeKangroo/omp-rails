import {
  chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync,
  renameSync, rmSync, symlinkSync, writeFileSync, type Stats,
} from "node:fs";
import path from "node:path";
import { normalizeRelPath, resolveSafeTargetRealpath } from "../core/paths.ts";
import { readGitBlobAtCommit } from "./worktree.ts";

const MAX_UNDO_FILE_BYTES = 2 * 1024 * 1024;
const MAX_HASH_FILE_BYTES = 32 * 1024 * 1024;
const UNDO_FILE_REL = ".omp-rails/last-apply-undo.json";

const cleanDiskRelPath = (raw: string): string =>
  process.platform === "win32" ? normalizeRelPath(raw) : raw.replace(/^\.\//, "").replace(/\/+/g, "/");

export interface FileFingerprint { exists: boolean; kind?: "file" | "symlink" | "dir" | "other"; sha256?: string; size?: number; mode?: number; symlinkTarget?: string; }
export interface UndoFileBackup {
  relPath: string; existed: boolean; isDir?: boolean; isSymlink?: boolean; symlinkTarget?: string;
  mode?: number; contentBase64?: string; restoreFromGitBase?: boolean; skippedTooLarge?: boolean;
  pre?: FileFingerprint; after?: FileFingerprint;
}
export interface ApplyUndoRecord { version: 2; runId: string; baseCommit?: string; candidateCommit?: string; appliedAt: number; files: UndoFileBackup[]; }
export interface RestoreUndoResult { ok: boolean; restoredFiles: string[]; skippedFiles: string[]; driftedFiles: string[]; error?: string; }

function safeLstat(absPath: string): Stats | undefined {
  try { return lstatSync(absPath, { throwIfNoEntry: false }); }
  catch (err: any) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return undefined;
    throw err;
  }
}

export function captureFileFingerprint(absPath: string): FileFingerprint {
  const st = safeLstat(absPath);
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

function hasSymlinkAncestor(cwd: string, relPath: string): boolean {
  const parts = cleanDiskRelPath(relPath).split("/").filter(Boolean);
  let cur = cwd;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cur = path.join(cur, parts[i]!);
    const st = safeLstat(cur);
    if (!st) return false;
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

export function captureWorkspaceFingerprint(cwd: string, relPath: string): FileFingerprint {
  if (hasSymlinkAncestor(cwd, relPath)) return { exists: false };
  return captureFileFingerprint(path.join(cwd, relPath));
}

export function parentEscapesWorkspace(cwd: string, relPath: string): boolean {
  const raw = cleanDiskRelPath(relPath);
  if (!raw || raw.startsWith("/") || /^[a-zA-Z]:\//.test(raw) || raw.includes("\0")) return true;
  const parts = raw.split("/");
  if (parts.some((seg) => seg === "" || seg === "." || seg === "..")) return true;
  if (parts[0] === ".git" || parts[0] === ".omp-rails") return true;
  const parent = path.posix.dirname(raw);
  return parent !== "." && resolveSafeTargetRealpath(cwd, parent).escapesWorkspace;
}

function gitBaseMatchesDiskBytes(cwd: string, baseCommit: string | undefined, relPath: string, abs: string): boolean {
  if (!baseCommit) return false;
  const blob = readGitBlobAtCommit(cwd, baseCommit, relPath);
  if (!blob) return false;
  try { return blob.equals(readFileSync(abs)); } catch { return false; }
}

function writeUndoRecord(cwd: string, record: ApplyUndoRecord): void {
  const dest = path.join(cwd, UNDO_FILE_REL);
  mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2), "utf8");
  renameSync(tmp, dest);
}

export function listUnrestorableUndoFiles(cwd: string, targetFiles: readonly string[], baseCommit?: string): string[] {
  const out: string[] = [];
  for (const raw of targetFiles) {
    const relPath = cleanDiskRelPath(raw);
    if (parentEscapesWorkspace(cwd, relPath)) { out.push(relPath); continue; }
    if (hasSymlinkAncestor(cwd, relPath)) continue;
    const abs = path.join(cwd, relPath), st = safeLstat(abs);
    if (!st || st.isSymbolicLink() || st.isDirectory()) continue;
    if (!st.isFile() || (st.size > MAX_UNDO_FILE_BYTES && !(st.size <= MAX_HASH_FILE_BYTES && gitBaseMatchesDiskBytes(cwd, baseCommit, relPath, abs)))) {
      out.push(relPath);
    }
  }
  return out.sort();
}

export function capturePreApplyBackups(cwd: string, targetFiles: readonly string[], options?: { baseCommit?: string }): UndoFileBackup[] {
  const backups: UndoFileBackup[] = [];
  for (const raw of targetFiles) {
    const relPath = cleanDiskRelPath(raw);
    if (parentEscapesWorkspace(cwd, relPath)) { backups.push({ relPath, existed: true, skippedTooLarge: true }); continue; }
    if (hasSymlinkAncestor(cwd, relPath)) { backups.push({ relPath, existed: false, pre: { exists: false } }); continue; }
    const abs = path.join(cwd, relPath), st = safeLstat(abs), pre = captureFileFingerprint(abs);
    if (!st) { backups.push({ relPath, existed: false, pre }); continue; }
    if (st.isDirectory()) { backups.push({ relPath, existed: true, isDir: true, pre }); continue; }
    if (st.isSymbolicLink()) {
      try { backups.push({ relPath, existed: true, isSymlink: true, symlinkTarget: readlinkSync(abs), pre }); }
      catch { backups.push({ relPath, existed: true, skippedTooLarge: true, pre }); }
      continue;
    }
    const mode = st.mode & 0o777;
    if (!st.isFile()) backups.push({ relPath, existed: true, mode, skippedTooLarge: true, pre });
    else if (st.size > MAX_UNDO_FILE_BYTES) {
      const okGit = st.size <= MAX_HASH_FILE_BYTES && gitBaseMatchesDiskBytes(cwd, options?.baseCommit, relPath, abs);
      backups.push(okGit ? { relPath, existed: true, mode, restoreFromGitBase: true, pre } : { relPath, existed: true, mode, skippedTooLarge: true, pre });
    } else {
      try { backups.push({ relPath, existed: true, mode, contentBase64: readFileSync(abs).toString("base64"), pre }); }
      catch { backups.push({ relPath, existed: true, mode, skippedTooLarge: true, pre }); }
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
    ? preBackups.map((b) => ({ ...b, after: captureWorkspaceFingerprint(cwd, b.relPath) }))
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

function hasUnexpectedDirChildren(cwd: string, dirRel: string, knownPaths: ReadonlySet<string>): boolean {
  const prefix = `${dirRel}/`;
  const walk = (absDir: string, relDir: string): boolean => {
    for (const ent of readdirSync(absDir, { withFileTypes: true })) {
      const childRel = `${relDir}/${ent.name}`;
      if (ent.isDirectory()) { if (walk(path.join(absDir, ent.name), childRel)) return true; }
      else if (!knownPaths.has(childRel) && childRel.startsWith(prefix)) return true;
    }
    return false;
  };
  try { return walk(path.join(cwd, dirRel), dirRel); } catch { return true; }
}

function pruneEmptyParents(cwd: string, relPath: string): void {
  let cur = path.posix.dirname(relPath);
  while (cur && cur !== "." && cur !== "/") {
    const abs = path.join(cwd, cur);
    try { if (readdirSync(abs).length > 0) break; rmSync(abs, { recursive: true, force: true }); } catch { break; }
    cur = path.posix.dirname(cur);
  }
}

function precheckUndoEntries(cwd: string, record: ApplyUndoRecord): {
  safeEntries: UndoFileBackup[]; skippedFiles: string[]; driftedFiles: string[]; missingFingerprint: boolean; gitBlobs: Map<string, Buffer>;
} {
  const entries = record.files ?? [], knownPaths = new Set(entries.map((e) => e.relPath));
  const safeEntries: UndoFileBackup[] = [], skippedFiles: string[] = [], driftedFiles: string[] = [], gitBlobs = new Map<string, Buffer>();
  let missingFingerprint = false;
  for (const entry of entries) {
    if (parentEscapesWorkspace(cwd, entry.relPath)) { skippedFiles.push(entry.relPath); continue; }
    if (!entry.after) { missingFingerprint = true; driftedFiles.push(entry.relPath); continue; }
    const currentFp = captureWorkspaceFingerprint(cwd, entry.relPath);
    if (!fingerprintsEqual(currentFp, entry.after) || (currentFp.kind === "dir" && !entry.isDir && hasUnexpectedDirChildren(cwd, entry.relPath, knownPaths))) {
      driftedFiles.push(entry.relPath); continue;
    }
    if (entry.existed && !entry.isDir && !entry.isSymlink) {
      if (entry.restoreFromGitBase) {
        if (!entry.pre) { skippedFiles.push(entry.relPath); continue; }
        const blob = record.baseCommit ? readGitBlobAtCommit(cwd, record.baseCommit, entry.relPath) : null;
        if (!blob) { skippedFiles.push(entry.relPath); continue; }
        gitBlobs.set(entry.relPath, blob);
      } else if (entry.skippedTooLarge || typeof entry.contentBase64 !== "string") { skippedFiles.push(entry.relPath); continue; }
    }
    safeEntries.push(entry);
  }
  return { safeEntries, skippedFiles, driftedFiles, missingFingerprint, gitBlobs };
}

export function restoreLastApplyUndo(cwd: string, expectedRunId?: string): RestoreUndoResult {
  const undoFile = path.join(cwd, UNDO_FILE_REL);
  if (!existsSync(undoFile)) return failUndo("当前项目没有可撤回的最近一次写回记录。");
  let record: ApplyUndoRecord;
  try { record = JSON.parse(readFileSync(undoFile, "utf8")) as ApplyUndoRecord; }
  catch { return failUndo("撤回记录文件已损坏，无法自动撤回。"); }
  if (expectedRunId && record.runId !== expectedRunId) return failUndo("撤回记录不属于当前计划，已跳过恢复。");

  const check = precheckUndoEntries(cwd, record);
  if (check.driftedFiles.length > 0) {
    const list = [...check.driftedFiles].sort().join(", ");
    const msg = check.missingFingerprint
      ? `撤回已中止：撤回记录缺少写后指纹校验信息（${list}），为防覆盖人工改动未修改任何文件，记录已保留在 ${UNDO_FILE_REL}。`
      : `撤回已中止：以下文件在写回后已有后续改动（${list}），继续撤回会覆盖或误删人工编辑。未修改任何文件，恢复材料已保留在 ${UNDO_FILE_REL}。`;
    return failUndo(msg, check.skippedFiles, check.driftedFiles);
  }
  if (check.skippedFiles.length > 0) {
    const list = [...check.skippedFiles].sort().join(", ");
    return failUndo(
      `撤回已中止：以下文件缺少完整恢复副本（${list}），无法保证完整一键还原。未修改任何文件，恢复材料已保留在 ${UNDO_FILE_REL}。`,
      check.skippedFiles,
    );
  }

  const restoredFiles: string[] = [];
  const removals = check.safeEntries.filter((e) => !e.existed).sort((a, b) => b.relPath.length - a.relPath.length);
  for (const entry of removals) {
    const abs = path.join(cwd, entry.relPath);
    const cur = safeLstat(abs);
    if (cur) rmSync(abs, { force: true, recursive: cur.isDirectory() });
    pruneEmptyParents(cwd, entry.relPath);
    restoredFiles.push(entry.relPath);
  }
  const dirRestores = check.safeEntries.filter((e) => e.existed && e.isDir).sort((a, b) => a.relPath.length - b.relPath.length);
  for (const entry of dirRestores) {
    const abs = path.join(cwd, entry.relPath);
    const cur = safeLstat(abs);
    if (cur && !cur.isDirectory()) rmSync(abs, { force: true });
    mkdirSync(abs, { recursive: true });
    restoredFiles.push(entry.relPath);
  }
  const contentRestores = check.safeEntries.filter((e) => e.existed && !e.isDir);
  for (const entry of contentRestores) {
    if (hasSymlinkAncestor(cwd, entry.relPath)) continue;
    const abs = path.join(cwd, entry.relPath);
    const cur = safeLstat(abs);
    if (cur && (entry.isSymlink || cur.isSymbolicLink() || cur.isDirectory())) rmSync(abs, { force: true, recursive: cur.isDirectory() });
    mkdirSync(path.dirname(abs), { recursive: true });
    if (entry.isSymlink && typeof entry.symlinkTarget === "string") {
      symlinkSync(entry.symlinkTarget, abs);
    } else {
      const data = entry.restoreFromGitBase ? check.gitBlobs.get(entry.relPath)! : Buffer.from(entry.contentBase64!, "base64");
      writeFileSync(abs, data);
      if (typeof entry.mode === "number") { try { chmodSync(abs, entry.mode); } catch (err) { void err; } }
    }
    restoredFiles.push(entry.relPath);
  }
  const mismatched = check.safeEntries
    .filter((e) => e.pre && !fingerprintsEqual(captureWorkspaceFingerprint(cwd, e.relPath), e.pre))
    .map((e) => e.relPath);
  if (mismatched.length > 0) {
    return failUndo(`撤回校验未通过：恢复后的文件指纹与写前原件不一致（${mismatched.sort().join(", ")}），已保留 ${UNDO_FILE_REL} 供核对。`, mismatched);
  }
  rmSync(undoFile, { force: true });
  return { ok: true, restoredFiles: restoredFiles.sort(), skippedFiles: [], driftedFiles: [] };
}
