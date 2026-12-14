import {
  chmodSync, constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync,
  readlinkSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  hasSymlinkAncestor, isProtectedRepoRelPath, normalizeRelPath, pruneEmptyParents,
  resolveSafeTargetRealpath, SAFE_RUN_ID_RE, safeLstat, safeRealpath, writeFileAtomic,
} from "../core/paths.ts";
import { hashFileStreaming, MAX_VERIFIED_HASH_BYTES } from "./cow-manifest.ts";
import { resolveCowProjectCacheBase } from "./native-cow.ts";
import { readGitBlobAtCommit } from "./worktree.ts";
const MAX_UNDO_FILE_BYTES = 2 * 1024 * 1024;
const MAX_HASH_FILE_BYTES = 32 * 1024 * 1024;
const UNDO_FILE_REL = ".omp-rails/last-apply-undo.json";
const cleanDiskRelPath = (raw: string): string =>
  process.platform === "win32" ? normalizeRelPath(raw) : raw.replace(/^\.\//, "").replace(/\/+/g, "/");
export interface FileFingerprint { exists: boolean; kind?: "file" | "symlink" | "dir" | "too_large" | "other"; sha256?: string; size?: number; mode?: number; symlinkTarget?: string; }
export interface UndoFileBackup {
  relPath: string; existed: boolean; isDir?: boolean; isSymlink?: boolean; symlinkTarget?: string;
  mode?: number; contentBase64?: string; blobPath?: string; restoreFromGitBase?: boolean; skippedTooLarge?: boolean;
  keepParentDir?: string; pre?: FileFingerprint; after?: FileFingerprint;
}
export interface StaleUndoBlobRef { dir: string; targetRoot?: string; }
export interface ApplyUndoRecord {
  version: 2; runId: string; baseCommit?: string; candidateCommit?: string; targetRoot?: string;
  undoBlobDir?: string; prevUndoBlobDirs?: StaleUndoBlobRef[]; appliedAt: number; files: UndoFileBackup[];
}
export interface RestoreUndoResult { ok: boolean; restoredFiles: string[]; skippedFiles: string[]; driftedFiles: string[]; error?: string; }
export function captureFileFingerprint(absPath: string, maxHashBytes = MAX_VERIFIED_HASH_BYTES): FileFingerprint {
  const st = safeLstat(absPath);
  if (!st) return { exists: false };
  if (st.isSymbolicLink()) {
    try { return { exists: true, kind: "symlink", symlinkTarget: readlinkSync(absPath) }; }
    catch { return { exists: true, kind: "other" }; }
  }
  if (st.isDirectory()) return { exists: true, kind: "dir" };
  if (!st.isFile()) return { exists: true, kind: "other" };
  const mode = st.mode & 0o777;
  if (st.size > maxHashBytes) return { exists: true, kind: "too_large", size: st.size, mode };
  const sha256 = hashFileStreaming(absPath, maxHashBytes);
  return sha256 ? { exists: true, kind: "file", sha256, size: st.size, mode } : { exists: true, kind: "other" };
}
export function fingerprintsEqual(a: FileFingerprint, b: FileFingerprint): boolean {
  if (a.exists !== b.exists) return false;
  if (!a.exists) return true;
  if (a.kind !== b.kind) return false;
  if (a.kind === "symlink") return a.symlinkTarget === b.symlinkTarget;
  if (a.kind === "file") return a.sha256 === b.sha256 && a.size === b.size && a.mode === b.mode;
  return a.kind === "dir";
}
export function captureWorkspaceFingerprint(cwd: string, relPath: string, maxHashBytes = MAX_VERIFIED_HASH_BYTES): FileFingerprint {
  if (hasSymlinkAncestor(cwd, relPath)) return { exists: false };
  return captureFileFingerprint(path.join(cwd, relPath), maxHashBytes);
}
function isSafeUndoBlobDir(targetRoot: string, dirPath: string): boolean {
  if (!dirPath) return false;
  const base = safeRealpath(path.join(resolveCowProjectCacheBase(targetRoot), "undo-blobs"));
  const real = safeRealpath(dirPath);
  const rel = path.relative(base, real);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const parts = rel.split(path.sep).filter(Boolean);
  return parts.length === 1 && SAFE_RUN_ID_RE.test(parts[0]!);
}
function isSafeUndoBlobFile(undoBlobDir: string | undefined, blobPath: string): boolean {
  if (!undoBlobDir || !blobPath) return false;
  const st = safeLstat(blobPath);
  if (!st || !st.isFile() || st.isSymbolicLink()) return false;
  const realDir = safeRealpath(undoBlobDir);
  const realFile = safeRealpath(blobPath);
  return realFile.startsWith(realDir + path.sep);
}
function resolveSafeUndoTargetRoot(cwd: string, rawTargetRoot?: string): string | null {
  const absCwd = path.resolve(cwd), realCwd = safeRealpath(absCwd);
  if (!rawTargetRoot) return realCwd;
  const abs = path.isAbsolute(rawTargetRoot) ? path.resolve(rawTargetRoot) : path.resolve(realCwd, rawTargetRoot);
  if (abs === absCwd || abs === realCwd) return realCwd;
  const relFromReal = normalizeRelPath(path.relative(realCwd, abs)), relFromAbs = normalizeRelPath(path.relative(absCwd, abs));
  const rawRel = (!relFromReal.startsWith("..") && !path.isAbsolute(relFromReal)) ? relFromReal : relFromAbs;
  if (!rawRel || rawRel === "." || isProtectedRepoRelPath(rawRel) || hasSymlinkAncestor(realCwd, rawRel)) return null;
  if (safeLstat(path.join(realCwd, rawRel))?.isSymbolicLink()) return null;
  const resolved = resolveSafeTargetRealpath(realCwd, rawRel, realCwd);
  return resolved.escapesWorkspace || isProtectedRepoRelPath(resolved.relPath) ? null : resolved.resolvedPath;
}
export function parentEscapesWorkspace(cwd: string, relPath: string): boolean {
  const raw = cleanDiskRelPath(relPath);
  if (isProtectedRepoRelPath(raw)) return true;
  const parent = path.posix.dirname(raw);
  return parent !== "." && resolveSafeTargetRealpath(cwd, parent).escapesWorkspace;
}
function gitBaseMatchesDiskBytes(cwd: string, baseCommit: string | undefined, relPath: string, abs: string): boolean {
  if (!baseCommit) return false;
  const blob = readGitBlobAtCommit(cwd, baseCommit, relPath);
  if (!blob) return false;
  try { return blob.equals(readFileSync(abs)); } catch { return false; }
}
const writeUndoRaw = (cwd: string, raw: string): void => writeFileAtomic(path.join(cwd, UNDO_FILE_REL), raw);
export function readUndoRecordRaw(cwd: string): string | null {
  const file = path.join(cwd, UNDO_FILE_REL);
  if (!existsSync(file)) return null;
  try { return readFileSync(file, "utf8"); } catch (err) { void err; return null; }
}
export function listUnrestorableUndoFiles(
  cwd: string, targetFiles: readonly string[], baseCommit?: string,
  options?: { cowUndoCapBytes?: number; candidateDir?: string; maxHashBytes?: number },
): string[] {
  const out = new Set<string>();
  const cowCap = options?.cowUndoCapBytes ?? 0;
  const hashCap = options?.maxHashBytes ?? MAX_VERIFIED_HASH_BYTES;
  for (const raw of targetFiles) {
    const relPath = cleanDiskRelPath(raw);
    if (parentEscapesWorkspace(cwd, relPath)) { out.add(relPath); continue; }
    if (options?.candidateDir && !hasSymlinkAncestor(options.candidateDir, relPath)) {
      const cSt = safeLstat(path.join(options.candidateDir, relPath));
      if (cSt && cSt.isFile() && !cSt.isSymbolicLink() && cSt.size > hashCap) { out.add(relPath); continue; }
    }
    if (hasSymlinkAncestor(cwd, relPath)) continue;
    const abs = path.join(cwd, relPath), st = safeLstat(abs);
    if (!st || st.isSymbolicLink() || st.isDirectory()) continue;
    const gitOk = st.size <= MAX_HASH_FILE_BYTES && gitBaseMatchesDiskBytes(cwd, baseCommit, relPath, abs);
    const cowOk = cowCap > 0 && st.size <= cowCap;
    if (!st.isFile() || st.size > hashCap || (st.size > MAX_UNDO_FILE_BYTES && !gitOk && !cowOk)) out.add(relPath);
  }
  return [...out].sort();
}
function backupLargeFileEntry(
  cwd: string, relPath: string, abs: string, size: number, mode: number, pre: FileFingerprint,
  options?: { baseCommit?: string; runId?: string; cowUndoCapBytes?: number }, blobIdx?: { n: number },
): UndoFileBackup {
  if (size <= MAX_HASH_FILE_BYTES && gitBaseMatchesDiskBytes(cwd, options?.baseCommit, relPath, abs)) return { relPath, existed: true, mode, restoreFromGitBase: true, pre };
  const cowCap = options?.cowUndoCapBytes ?? 0;
  if (cowCap > 0 && size <= cowCap && options?.runId) {
    try {
      const undoBlobDir = path.join(resolveCowProjectCacheBase(cwd), "undo-blobs", options.runId);
      mkdirSync(undoBlobDir, { recursive: true });
      const blobPath = path.join(undoBlobDir, `${blobIdx ? blobIdx.n++ : 0}.blob`);
      copyFileSync(abs, blobPath, constants.COPYFILE_FICLONE);
      return { relPath, existed: true, mode, blobPath, pre };
    } catch (err) { void err; }
  }
  return { relPath, existed: true, mode, skippedTooLarge: true, pre };
}
function findDeepestExistingParentDir(cwd: string, relPath: string): string | undefined {
  let cur = path.posix.dirname(normalizeRelPath(relPath));
  while (cur && cur !== "." && cur !== "/") {
    if (safeLstat(path.join(cwd, cur))?.isDirectory()) return cur;
    cur = path.posix.dirname(cur);
  }
  return undefined;
}
export function capturePreApplyBackups(
  cwd: string, targetFiles: readonly string[], options?: { baseCommit?: string; runId?: string; cowUndoCapBytes?: number },
): UndoFileBackup[] {
  const backups: UndoFileBackup[] = [];
  const blobIdx = { n: 0 };
  for (const raw of targetFiles) {
    const relPath = cleanDiskRelPath(raw);
    if (parentEscapesWorkspace(cwd, relPath)) { backups.push({ relPath, existed: true, skippedTooLarge: true }); continue; }
    if (hasSymlinkAncestor(cwd, relPath)) { backups.push({ relPath, existed: false, pre: { exists: false } }); continue; }
    const abs = path.join(cwd, relPath), st = safeLstat(abs), pre = captureFileFingerprint(abs);
    if (!st) { const keepParentDir = findDeepestExistingParentDir(cwd, relPath); backups.push({ relPath, existed: false, ...(keepParentDir ? { keepParentDir } : {}), pre }); continue; }
    if (st.isDirectory()) { backups.push({ relPath, existed: true, isDir: true, pre }); continue; }
    if (st.isSymbolicLink()) {
      try { backups.push({ relPath, existed: true, isSymlink: true, symlinkTarget: readlinkSync(abs), pre }); }
      catch { backups.push({ relPath, existed: true, skippedTooLarge: true, pre }); }
      continue;
    }
    const mode = st.mode & 0o777;
    if (!st.isFile()) backups.push({ relPath, existed: true, mode, skippedTooLarge: true, pre });
    else if (st.size > MAX_UNDO_FILE_BYTES) backups.push(backupLargeFileEntry(cwd, relPath, abs, st.size, mode, pre, options, blobIdx));
    else { try { backups.push({ relPath, existed: true, mode, contentBase64: readFileSync(abs).toString("base64"), pre }); } catch { backups.push({ relPath, existed: true, mode, skippedTooLarge: true, pre }); } }
  }
  return backups;
}
function parseUndoJson(raw: string | null): Partial<ApplyUndoRecord> | null {
  if (!raw) return null;
  try { return JSON.parse(raw) as Partial<ApplyUndoRecord>; } catch (err) { void err; return null; }
}
function collectCarryBlobs(prev: Partial<ApplyUndoRecord> | null, keepDir?: string): StaleUndoBlobRef[] {
  const map = new Map<string, StaleUndoBlobRef>();
  for (const ref of prev?.prevUndoBlobDirs ?? []) if (ref?.dir && ref.dir !== keepDir) map.set(ref.dir, ref);
  if (prev?.undoBlobDir && prev.undoBlobDir !== keepDir) map.set(prev.undoBlobDir, { dir: prev.undoBlobDir, targetRoot: prev.targetRoot });
  return [...map.values()];
}
function cleanupStaleBlobRefs(cwd: string, refs: readonly StaleUndoBlobRef[], keepDir?: string): void {
  for (const ref of refs) {
    if (!ref.dir || ref.dir === keepDir) continue;
    const safeTarget = resolveSafeUndoTargetRoot(cwd, ref.targetRoot);
    if (safeTarget && isSafeUndoBlobDir(safeTarget, ref.dir) && existsSync(ref.dir)) rmSync(ref.dir, { recursive: true, force: true });
  }
}
export function saveApplyUndoRecord(
  cwd: string, meta: { runId: string; baseCommit?: string; candidateCommit?: string; targetRoot?: string },
  preBackups: readonly UndoFileBackup[], captureAfter: boolean,
): void {
  const targetRoot = meta.targetRoot ?? cwd, prevRecord = parseUndoJson(readUndoRecordRaw(cwd));
  const files = captureAfter ? preBackups.map((b) => ({ ...b, after: captureWorkspaceFingerprint(targetRoot, b.relPath) })) : [...preBackups];
  const firstBlob = preBackups.find((b) => b.blobPath)?.blobPath, undoBlobDir = firstBlob ? path.dirname(firstBlob) : undefined;
  const carried = collectCarryBlobs(prevRecord, undoBlobDir);
  const record: ApplyUndoRecord = {
    version: 2, runId: meta.runId, appliedAt: Date.now(), files,
    ...(meta.baseCommit ? { baseCommit: meta.baseCommit } : {}), ...(meta.candidateCommit ? { candidateCommit: meta.candidateCommit } : {}),
    ...(meta.targetRoot && meta.targetRoot !== cwd ? { targetRoot: meta.targetRoot } : {}),
    ...(undoBlobDir ? { undoBlobDir } : {}), ...(!captureAfter && carried.length > 0 ? { prevUndoBlobDirs: carried } : {}),
  };
  writeUndoRaw(cwd, JSON.stringify(record, null, 2));
  if (captureAfter && carried.length > 0) cleanupStaleBlobRefs(cwd, carried, undoBlobDir);
}
export function rollbackPreApplyUndoRecord(cwd: string, prevRaw: string | null, failedBackups: readonly UndoFileBackup[], failedTargetRoot?: string): void {
  const undoFile = path.join(cwd, UNDO_FILE_REL);
  if (prevRaw !== null) writeUndoRaw(cwd, prevRaw); else rmSync(undoFile, { force: true });
  const firstBlob = failedBackups.find((b) => b.blobPath)?.blobPath, failedDir = firstBlob ? path.dirname(firstBlob) : undefined;
  if (!failedDir) return;
  const prevParsed = parseUndoJson(prevRaw);
  const prevKeep = new Set([prevParsed?.undoBlobDir, ...(prevParsed?.prevUndoBlobDirs ?? []).map((r) => r.dir)].filter(Boolean));
  if (!prevKeep.has(failedDir)) cleanupStaleBlobRefs(cwd, [{ dir: failedDir, targetRoot: failedTargetRoot }]);
}
export function removeUndoRecord(cwd: string): void {
  const undoFile = path.join(cwd, UNDO_FILE_REL);
  const rec = parseUndoJson(readUndoRecordRaw(cwd));
  if (rec) cleanupStaleBlobRefs(cwd, collectCarryBlobs(rec));
  rmSync(undoFile, { force: true });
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
function verifyRestorableBackupSource(
  targetRoot: string, record: ApplyUndoRecord, entry: UndoFileBackup, safeBlobDir: string | undefined, gitBlobs: Map<string, Buffer>,
): boolean {
  if (!entry.existed || entry.isDir || entry.isSymlink) return true;
  if (entry.restoreFromGitBase) {
    if (!entry.pre) return false;
    const blob = record.baseCommit ? readGitBlobAtCommit(targetRoot, record.baseCommit, entry.relPath) : null;
    if (!blob) return false;
    gitBlobs.set(entry.relPath, blob);
    return true;
  }
  if (entry.blobPath) return isSafeUndoBlobFile(safeBlobDir, entry.blobPath);
  return !entry.skippedTooLarge && typeof entry.contentBase64 === "string";
}
function precheckUndoEntries(rootCwd: string, targetRoot: string, record: ApplyUndoRecord, safeBlobDir?: string): {
  safeEntries: UndoFileBackup[]; skippedFiles: string[]; driftedFiles: string[]; missingFingerprint: boolean; gitBlobs: Map<string, Buffer>;
} {
  const entries = record.files ?? [], knownPaths = new Set(entries.map((e) => e.relPath));
  const safeEntries: UndoFileBackup[] = [], skippedFiles: string[] = [], driftedFiles: string[] = [], gitBlobs = new Map<string, Buffer>();
  let missingFingerprint = false;
  const realRoot = safeRealpath(path.resolve(rootCwd));
  for (const entry of entries) {
    const projRel = targetRoot !== realRoot ? normalizeRelPath(path.relative(realRoot, path.join(targetRoot, entry.relPath))) : entry.relPath;
    if (parentEscapesWorkspace(targetRoot, entry.relPath) || (targetRoot !== realRoot && parentEscapesWorkspace(realRoot, projRel))) { skippedFiles.push(entry.relPath); continue; }
    if (!entry.after) { missingFingerprint = true; driftedFiles.push(entry.relPath); continue; }
    if (hasSymlinkAncestor(targetRoot, entry.relPath)) { driftedFiles.push(entry.relPath); continue; }
    const currentFp = captureWorkspaceFingerprint(targetRoot, entry.relPath);
    if (entry.after.kind === "too_large" || currentFp.kind === "too_large") { skippedFiles.push(entry.relPath); continue; }
    if (!fingerprintsEqual(currentFp, entry.after) || (currentFp.kind === "dir" && !entry.isDir && hasUnexpectedDirChildren(targetRoot, entry.relPath, knownPaths))) {
      driftedFiles.push(entry.relPath); continue;
    }
    if (!verifyRestorableBackupSource(targetRoot, record, entry, safeBlobDir, gitBlobs)) { skippedFiles.push(entry.relPath); continue; }
    safeEntries.push(entry);
  }
  return { safeEntries, skippedFiles, driftedFiles, missingFingerprint, gitBlobs };
}
function restoreSingleContentEntry(targetRoot: string, entry: UndoFileBackup, gitBlobs: ReadonlyMap<string, Buffer>): boolean {
  if (hasSymlinkAncestor(targetRoot, entry.relPath)) return false;
  const abs = path.join(targetRoot, entry.relPath);
  const cur = safeLstat(abs);
  if (cur && (entry.isSymlink || cur.isSymbolicLink() || cur.isDirectory())) rmSync(abs, { force: true, recursive: cur.isDirectory() });
  mkdirSync(path.dirname(abs), { recursive: true });
  if (entry.isSymlink && typeof entry.symlinkTarget === "string") {
    symlinkSync(entry.symlinkTarget, abs);
  } else if (entry.blobPath) {
    copyFileSync(entry.blobPath, abs, constants.COPYFILE_FICLONE);
    if (typeof entry.mode === "number") { try { chmodSync(abs, entry.mode); } catch (err) { void err; } }
  } else {
    const data = entry.restoreFromGitBase ? gitBlobs.get(entry.relPath)! : Buffer.from(entry.contentBase64!, "base64");
    writeFileSync(abs, data);
    if (typeof entry.mode === "number") { try { chmodSync(abs, entry.mode); } catch (err) { void err; } }
  }
  return true;
}
export function restoreLastApplyUndo(cwd: string, expectedRunId?: string): RestoreUndoResult {
  const undoFile = path.join(cwd, UNDO_FILE_REL);
  if (!existsSync(undoFile)) return failUndo("当前项目没有可撤回的最近一次写回记录。");
  let record: ApplyUndoRecord;
  try { record = JSON.parse(readFileSync(undoFile, "utf8")) as ApplyUndoRecord; }
  catch { return failUndo("撤回记录文件已损坏，无法自动撤回。"); }
  if (expectedRunId && record.runId !== expectedRunId) return failUndo("撤回记录不属于当前计划，已跳过恢复。");
  const targetRoot = resolveSafeUndoTargetRoot(cwd, record.targetRoot);
  if (!targetRoot) return failUndo("撤回已中止：撤回记录中的 targetRoot 越界当前工作区。");
  const safeBlobDir = record.undoBlobDir && isSafeUndoBlobDir(targetRoot, record.undoBlobDir) ? record.undoBlobDir : undefined;
  const check = precheckUndoEntries(cwd, targetRoot, record, safeBlobDir);
  if (check.driftedFiles.length > 0) {
    const list = [...check.driftedFiles].sort().join(", ");
    const msg = check.missingFingerprint
      ? `撤回已中止：撤回记录缺少写后指纹校验信息（${list}），为防覆盖人工改动未修改任何文件，记录已保留在 ${UNDO_FILE_REL}。`
      : `撤回已中止：以下文件在写回后已有后续改动（${list}），继续撤回会覆盖或误删人工编辑。未修改任何文件，恢复材料已保留在 ${UNDO_FILE_REL}。`;
    return failUndo(msg, check.skippedFiles, check.driftedFiles);
  }
  if (check.skippedFiles.length > 0) {
    const list = [...check.skippedFiles].sort().join(", ");
    return failUndo(`撤回已中止：以下文件缺少完整恢复副本（${list}），无法保证完整一键还原。未修改任何文件，恢复材料已保留在 ${UNDO_FILE_REL}。`, check.skippedFiles);
  }
  const restoredFiles: string[] = [];
  for (const entry of check.safeEntries.filter((e) => !e.existed).sort((a, b) => b.relPath.length - a.relPath.length)) {
    if (hasSymlinkAncestor(targetRoot, entry.relPath)) continue;
    const abs = path.join(targetRoot, entry.relPath), cur = safeLstat(abs);
    if (cur) rmSync(abs, { force: true, recursive: cur.isDirectory() });
    pruneEmptyParents(targetRoot, entry.relPath, entry.keepParentDir);
    restoredFiles.push(entry.relPath);
  }
  for (const entry of check.safeEntries.filter((e) => e.existed && e.isDir).sort((a, b) => a.relPath.length - b.relPath.length)) {
    if (hasSymlinkAncestor(targetRoot, entry.relPath)) continue;
    const abs = path.join(targetRoot, entry.relPath), cur = safeLstat(abs);
    if (cur && !cur.isDirectory()) rmSync(abs, { force: true });
    mkdirSync(abs, { recursive: true }); restoredFiles.push(entry.relPath);
  }
  for (const entry of check.safeEntries.filter((e) => e.existed && !e.isDir)) {
    if (restoreSingleContentEntry(targetRoot, entry, check.gitBlobs)) restoredFiles.push(entry.relPath);
  }
  const mismatched = check.safeEntries.filter((e) => e.pre && !fingerprintsEqual(captureWorkspaceFingerprint(targetRoot, e.relPath), e.pre)).map((e) => e.relPath);
  if (mismatched.length > 0) return failUndo(`撤回校验未通过：恢复后的文件指纹与写前原件不一致（${mismatched.sort().join(", ")}），已保留 ${UNDO_FILE_REL} 供核对。`, mismatched);
  if (safeBlobDir && existsSync(safeBlobDir)) rmSync(safeBlobDir, { recursive: true, force: true });
  rmSync(undoFile, { force: true });
  return { ok: true, restoredFiles: restoredFiles.sort(), skippedFiles: [], driftedFiles: [] };
}
