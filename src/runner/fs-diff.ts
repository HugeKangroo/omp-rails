import {
  chmodSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, openSync, readFileSync,
  readlinkSync, readSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  cleanDiskRelPath, everyDescendant, hasSymlinkAncestor, isProtectedRepoRelPath, normalizeRelPath,
  parentEscapesWorkspace, pruneEmptyParents, resolveSafeTargetRealpath, SAFE_RUN_ID_RE, safeLstat, safeRealpath, safeRemoveTree, writeFileAtomic,
} from "../core/paths.ts";
import { resolveCowProjectCacheBase } from "./iso-clone.ts";
import { gitPathAbsentAtCommit, readGitBlobAtCommit } from "./worktree.ts";
export const COPY_MAX_BYTES = 512 * 1024 * 1024;
export const MAX_VERIFIED_HASH_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_STREAM_HASH_BYTES = 512 * 1024 * 1024;
const MAX_UNDO_FILE_BYTES = 2 * 1024 * 1024, MAX_HASH_FILE_BYTES = 32 * 1024 * 1024, MAX_SELF_APPLIED_ENTRIES = 256, MAX_UNDO_HISTORY = 5;
const UNDO_FILE_REL = ".omp-rails/last-apply-undo.json";
export function hashFileStreaming(absPath: string, maxBytes = MAX_STREAM_HASH_BYTES): string | undefined {
  const st = safeLstat(absPath);
  if (!st || !st.isFile() || st.size > maxBytes) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(absPath, "r");
    const hasher = new Bun.CryptoHasher("sha256"), buf = Buffer.allocUnsafe(262_144);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hasher.update(n === buf.length ? buf : buf.subarray(0, n));
    }
    return hasher.digest("hex");
  } catch { return undefined; }
  finally { if (fd !== undefined) { try { closeSync(fd); } catch (err) { void err; } } }
}
export interface FileFingerprint { exists: boolean; kind?: "file" | "symlink" | "dir" | "too_large" | "other"; sha256?: string; size?: number; mode?: number; symlinkTarget?: string; }
interface UndoFileBackup {
  relPath: string; existed: boolean; isDir?: boolean; isSymlink?: boolean; symlinkTarget?: string;
  mode?: number; contentBase64?: string; blobPath?: string; restoreFromGitBase?: boolean; skippedTooLarge?: boolean;
  keepParentDir?: string; pre?: FileFingerprint; after?: FileFingerprint;
}
interface StaleUndoBlobRef { dir: string; targetRoot?: string; }
interface ApplyUndoRecord {
  version: 2; runId: string; baseCommit?: string; candidateCommit?: string; targetRoot?: string;
  undoBlobDir?: string; prevUndoBlobDirs?: StaleUndoBlobRef[]; appliedAt: number; files: UndoFileBackup[];
  selfApplied?: Record<string, FileFingerprint>; history?: ApplyUndoRecord[];
}
export interface RestoreUndoResult { ok: boolean; runId?: string; restoredFiles: string[]; skippedFiles: string[]; driftedFiles: string[]; error?: string; }
function captureFileFingerprint(absPath: string, maxHashBytes = MAX_VERIFIED_HASH_BYTES): FileFingerprint {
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
function gitBaseMatchesDiskBytes(cwd: string, baseCommit: string | undefined, relPath: string, abs: string): boolean {
  if (!baseCommit) return false;
  const blob = readGitBlobAtCommit(cwd, baseCommit, relPath);
  if (blob) return blob.equals(readFileSync(abs));
  if (gitPathAbsentAtCommit(cwd, baseCommit, relPath)) return false;
  throw new Error(`无法读取基线文件：${relPath}`);
}
const writeUndoRaw = (cwd: string, raw: string): void => writeFileAtomic(path.join(cwd, UNDO_FILE_REL), raw);
export function readUndoRecordRaw(cwd: string): string | null {
  const file = path.join(cwd, UNDO_FILE_REL);
  return safeLstat(file) ? readFileSync(file, "utf8") : null;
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
    if (options?.candidateDir) {
      if (hasSymlinkAncestor(options.candidateDir, relPath)) throw new Error(`候选改动使 ${relPath} 的上级路径变为符号链接，无法安全撤回。请保留原目录或改用独立的链接路径后再预览。`);
      const cSt = safeLstat(path.join(options.candidateDir, relPath));
      if (cSt && cSt.isFile() && !cSt.isSymbolicLink() && cSt.size > hashCap) { out.add(relPath); continue; }
    }
    if (hasSymlinkAncestor(cwd, relPath)) continue;
    const abs = path.join(cwd, relPath), st = safeLstat(abs);
    if (!st?.isFile()) continue;
    if (st.size > hashCap || (st.size > Math.max(MAX_UNDO_FILE_BYTES, cowCap)
      && (st.size > MAX_HASH_FILE_BYTES || !gitBaseMatchesDiskBytes(cwd, baseCommit, relPath, abs)))) out.add(relPath);
  }
  return [...out].sort();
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
  const blobDir = options?.runId && path.join(resolveCowProjectCacheBase(cwd), "undo-blobs", options.runId);
  const backups = targetFiles.map((raw): UndoFileBackup => {
    const relPath = cleanDiskRelPath(raw), abs = path.join(cwd, relPath);
    if (parentEscapesWorkspace(cwd, relPath)) throw new Error(`文件路径越界或受保护：${relPath}`);
    const pre = captureWorkspaceFingerprint(cwd, relPath), entry = { relPath, existed: pre.exists, pre, mode: pre.mode };
    if (!pre.exists) return { ...entry, keepParentDir: findDeepestExistingParentDir(cwd, relPath) };
    if (pre.kind === "dir") return { ...entry, isDir: true };
    if (pre.kind === "symlink") return { ...entry, isSymlink: true, symlinkTarget: pre.symlinkTarget };
    if (pre.kind === "too_large") return { ...entry, skippedTooLarge: true };
    if (pre.kind !== "file" || !pre.sha256) throw new Error(`无法读取原件或文件类型不支持：${relPath}`);
    if (pre.size! <= MAX_UNDO_FILE_BYTES) return { ...entry, contentBase64: readFileSync(abs).toString("base64") };
    if (pre.size! <= MAX_HASH_FILE_BYTES && gitBaseMatchesDiskBytes(cwd, options?.baseCommit, relPath, abs)) return { ...entry, restoreFromGitBase: true };
    if (pre.size! > (options?.cowUndoCapBytes ?? 0)) return { ...entry, skippedTooLarge: true };
    if (!blobDir || !isSafeUndoBlobDir(cwd, blobDir)) throw new Error(`备份目录无效：${relPath}`);
    mkdirSync(blobDir, { recursive: true });
    const blobPath = path.join(blobDir, `${crypto.randomUUID()}.blob`);
    copyFileSync(abs, blobPath, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
    return { ...entry, blobPath };
  });
  for (const entry of backups) {
    if (!entry.skippedTooLarge && !verifyRestorableBackupSource(cwd, options?.baseCommit, entry, blobDir)) throw new Error(`备份与原件不符：${entry.relPath}`);
  }
  return backups;
}
function parseUndoJson(raw: string | null): Partial<ApplyUndoRecord> | null {
  if (!raw) return null;
  try { return JSON.parse(raw) as Partial<ApplyUndoRecord>; } catch (err) { void err; return null; }
}
function flattenUndoStack(raw: Partial<ApplyUndoRecord> | null): ApplyUndoRecord[] {
  if (!raw || typeof raw.runId !== "string" || !Array.isArray(raw.files)) return [];
  const strip = (r: Partial<ApplyUndoRecord>): ApplyUndoRecord => {
    const { history: _h, selfApplied: _s, prevUndoBlobDirs: _p, ...rest } = r;
    return rest as ApplyUndoRecord;
  };
  const peers = Array.isArray(raw.history)
    ? raw.history.filter((r): r is ApplyUndoRecord => Boolean(r && typeof r.runId === "string" && Array.isArray(r.files))).map(strip)
    : [];
  return [strip(raw), ...peers];
}
function collectCarryBlobs(prev: Partial<ApplyUndoRecord> | null, keepDir?: string): StaleUndoBlobRef[] {
  const map = new Map<string, StaleUndoBlobRef>();
  for (const ref of prev?.prevUndoBlobDirs ?? []) if (ref?.dir && ref.dir !== keepDir) map.set(ref.dir, ref);
  for (const rec of flattenUndoStack(prev)) {
    if (rec.undoBlobDir && rec.undoBlobDir !== keepDir) map.set(rec.undoBlobDir, { dir: rec.undoBlobDir, targetRoot: rec.targetRoot });
  }
  return [...map.values()];
}
function cleanupStaleBlobRefs(cwd: string, refs: readonly StaleUndoBlobRef[], keepDirs: ReadonlySet<string>): void {
  for (const ref of refs) {
    if (!ref.dir || keepDirs.has(ref.dir)) continue;
    const safeTarget = resolveSafeUndoTargetRoot(cwd, ref.targetRoot);
    if (safeTarget && isSafeUndoBlobDir(safeTarget, ref.dir)) safeRemoveTree(ref.dir);
  }
}
const toUndoProjectRel = (realRoot: string, targetRoot: string, relPath: string): string =>
  targetRoot !== realRoot ? normalizeRelPath(path.relative(realRoot, path.join(targetRoot, relPath))) : normalizeRelPath(relPath);
const isTrackableSelfAppliedFingerprint = (fp: unknown): fp is FileFingerprint =>
  Boolean(fp && typeof fp === "object" && typeof (fp as FileFingerprint).exists === "boolean" && (fp as FileFingerprint).kind !== "too_large" && (fp as FileFingerprint).kind !== "other");
const matchesSelfAppliedFingerprint = (realRoot: string, rel: string, fp: unknown): fp is FileFingerprint =>
  Boolean(rel && !hasSymlinkAncestor(realRoot, rel) && isTrackableSelfAppliedFingerprint(fp) && fingerprintsEqual(captureWorkspaceFingerprint(realRoot, rel), fp));
function computeNextSelfApplied(
  cwd: string, prev: Record<string, FileFingerprint> | undefined,
  backups: readonly UndoFileBackup[], targetRoot: string | undefined, autoApplied: boolean,
): Record<string, FileFingerprint> | undefined {
  const realRoot = safeRealpath(path.resolve(cwd)), safeTarget = resolveSafeUndoTargetRoot(cwd, targetRoot) ?? realRoot;
  const next = new Map<string, FileFingerprint>();
  for (const [rawRel, fp] of Object.entries(prev ?? {})) {
    const rel = normalizeRelPath(rawRel);
    if (matchesSelfAppliedFingerprint(realRoot, rel, fp)) next.set(rel, fp);
  }
  for (const entry of backups) {
    const projRel = toUndoProjectRel(realRoot, safeTarget, entry.relPath);
    next.delete(projRel);
    if (autoApplied && isTrackableSelfAppliedFingerprint(entry.after)) next.set(projRel, entry.after);
  }
  const entries = [...next.entries()].slice(-MAX_SELF_APPLIED_ENTRIES);
  return entries.length ? Object.fromEntries(entries) : undefined;
}
export function filterUserInputEdits(cwd: string, inputEdits: readonly string[]): string[] {
  if (!inputEdits.length) return [];
  const selfApplied = parseUndoJson(readUndoRecordRaw(cwd))?.selfApplied;
  if (!selfApplied || typeof selfApplied !== "object") return [...inputEdits];
  const realRoot = safeRealpath(path.resolve(cwd));
  return inputEdits.filter((raw) => {
    const rel = normalizeRelPath(raw);
    return !Object.hasOwn(selfApplied, rel) || !matchesSelfAppliedFingerprint(realRoot, rel, selfApplied[rel]);
  });
}
const blobDirOf = (backups: readonly UndoFileBackup[]): string | undefined => {
  const firstBlob = backups.find((b) => b.blobPath)?.blobPath;
  return firstBlob ? path.dirname(firstBlob) : undefined;
};
export function saveApplyUndoRecord(
  cwd: string, meta: { runId: string; baseCommit?: string; candidateCommit?: string; targetRoot?: string; autoApplied?: boolean },
  preBackups: readonly UndoFileBackup[], finalized: boolean,
): void {
  const prevRecord = parseUndoJson(readUndoRecordRaw(cwd)), undoBlobDir = blobDirOf(preBackups);
  const carried = collectCarryBlobs(prevRecord, undoBlobDir);
  const prevStack = flattenUndoStack(prevRecord);
  const history = prevStack.filter((r) => r.runId !== meta.runId && r.files.some((f) => Boolean(f.after))).slice(0, MAX_UNDO_HISTORY - 1);
  const selfApplied = finalized
    ? computeNextSelfApplied(cwd, prevRecord?.selfApplied, preBackups, meta.targetRoot, meta.autoApplied === true)
    : prevRecord?.selfApplied;
  const record: ApplyUndoRecord = {
    version: 2, runId: meta.runId, appliedAt: Date.now(), files: [...preBackups],
    ...(meta.baseCommit ? { baseCommit: meta.baseCommit } : {}), ...(meta.candidateCommit ? { candidateCommit: meta.candidateCommit } : {}),
    ...(meta.targetRoot && meta.targetRoot !== cwd ? { targetRoot: meta.targetRoot } : {}),
    ...(undoBlobDir ? { undoBlobDir } : {}), ...(!finalized && carried.length > 0 ? { prevUndoBlobDirs: carried } : {}),
    ...(selfApplied ? { selfApplied } : {}), ...(history.length > 0 ? { history } : {}),
  };
  writeUndoRaw(cwd, JSON.stringify(record, null, 2));
  if (finalized && carried.length > 0) {
    const keepDirs = new Set([undoBlobDir, ...history.map((h) => h.undoBlobDir)].filter((d): d is string => Boolean(d)));
    cleanupStaleBlobRefs(cwd, carried, keepDirs);
  }
}
export function rollbackPreApplyUndoRecord(cwd: string, prevRaw: string | null, failedBackups: readonly UndoFileBackup[], failedTargetRoot?: string): void {
  const undoFile = path.join(cwd, UNDO_FILE_REL), failedDir = blobDirOf(failedBackups);
  if (prevRaw !== null) writeUndoRaw(cwd, prevRaw); else rmSync(undoFile, { force: true });
  if (!failedDir) return;
  const prevParsed = parseUndoJson(prevRaw);
  const prevKeep = new Set([
    ...flattenUndoStack(prevParsed).map((r) => r.undoBlobDir),
    ...(prevParsed?.prevUndoBlobDirs ?? []).map((r) => r.dir),
  ].filter((d): d is string => Boolean(d)));
  if (!prevKeep.has(failedDir)) cleanupStaleBlobRefs(cwd, [{ dir: failedDir, targetRoot: failedTargetRoot }], prevKeep);
}
function failUndo(error: string, skippedFiles: string[] = [], driftedFiles: string[] = []): RestoreUndoResult {
  return { ok: false, restoredFiles: [], skippedFiles: skippedFiles.sort(), driftedFiles: driftedFiles.sort(), error };
}
function hasUnexpectedDirChildren(cwd: string, dirRel: string, knownPaths: ReadonlySet<string>): boolean {
  return !everyDescendant(cwd, dirRel, (rel, entry) => entry.isDirectory() || knownPaths.has(rel));
}
function verifyRestorableBackupSource(
  targetRoot: string, baseCommit: string | undefined, entry: UndoFileBackup, safeBlobDir?: string, gitBlobs?: Map<string, Buffer>,
): boolean {
  if (!entry.existed || entry.isDir) return true;
  if (entry.isSymlink) return typeof entry.symlinkTarget === "string" && entry.symlinkTarget === entry.pre?.symlinkTarget;
  const hash = entry.pre?.sha256;
  if (!hash || entry.skippedTooLarge) return false;
  if (entry.blobPath) return isSafeUndoBlobFile(safeBlobDir, entry.blobPath) && hashFileStreaming(entry.blobPath, MAX_VERIFIED_HASH_BYTES) === hash;
  if (entry.restoreFromGitBase && baseCommit) {
    const blob = readGitBlobAtCommit(targetRoot, baseCommit, entry.relPath);
    if (!blob || Bun.SHA256.hash(blob, "hex") !== hash) return false;
    gitBlobs?.set(entry.relPath, blob);
    return true;
  }
  return typeof entry.contentBase64 === "string" && Bun.SHA256.hash(Buffer.from(entry.contentBase64, "base64"), "hex") === hash;
}
function precheckUndoEntries(rootCwd: string, targetRoot: string, record: ApplyUndoRecord, safeBlobDir?: string): {
  safeEntries: UndoFileBackup[]; skippedFiles: string[]; driftedFiles: string[]; missingFingerprint: boolean; gitBlobs: Map<string, Buffer>;
} {
  const entries = record.files ?? [], knownPaths = new Set(entries.map((e) => e.relPath));
  const safeEntries: UndoFileBackup[] = [], skippedFiles: string[] = [], driftedFiles: string[] = [], gitBlobs = new Map<string, Buffer>();
  let missingFingerprint = false;
  const realRoot = safeRealpath(path.resolve(rootCwd));
  for (const entry of entries) {
    const projRel = toUndoProjectRel(realRoot, targetRoot, entry.relPath);
    if (parentEscapesWorkspace(targetRoot, entry.relPath) || (targetRoot !== realRoot && parentEscapesWorkspace(realRoot, projRel))) { skippedFiles.push(entry.relPath); continue; }
    if (!entry.after) { missingFingerprint = true; driftedFiles.push(entry.relPath); continue; }
    if (hasSymlinkAncestor(targetRoot, entry.relPath)) { driftedFiles.push(entry.relPath); continue; }
    const currentFp = captureWorkspaceFingerprint(targetRoot, entry.relPath);
    if (entry.after.kind === "too_large" || currentFp.kind === "too_large") { skippedFiles.push(entry.relPath); continue; }
    if (!fingerprintsEqual(currentFp, entry.after) || (currentFp.kind === "dir" && !entry.isDir && hasUnexpectedDirChildren(targetRoot, entry.relPath, knownPaths))) {
      driftedFiles.push(entry.relPath); continue;
    }
    if (!verifyRestorableBackupSource(targetRoot, record.baseCommit, entry, safeBlobDir, gitBlobs)) { skippedFiles.push(entry.relPath); continue; }
    safeEntries.push(entry);
  }
  return { safeEntries, skippedFiles, driftedFiles, missingFingerprint, gitBlobs };
}
function restoreUndoEntry(targetRoot: string, entry: UndoFileBackup, gitBlobs: ReadonlyMap<string, Buffer>): boolean {
  if (hasSymlinkAncestor(targetRoot, entry.relPath)) return false;
  const abs = path.join(targetRoot, entry.relPath), cur = safeLstat(abs);
  if (!entry.existed) {
    if (cur) rmSync(abs, { force: true, recursive: cur.isDirectory() });
    pruneEmptyParents(targetRoot, entry.relPath, entry.keepParentDir);
    return true;
  }
  if (entry.isDir) {
    if (cur && !cur.isDirectory()) rmSync(abs, { force: true });
    mkdirSync(abs, { recursive: true });
    return true;
  }
  if (cur && (entry.isSymlink || cur.isSymbolicLink() || cur.isDirectory())) rmSync(abs, { force: true, recursive: cur.isDirectory() });
  mkdirSync(path.dirname(abs), { recursive: true });
  if (entry.isSymlink && typeof entry.symlinkTarget === "string") { symlinkSync(entry.symlinkTarget, abs); return true; }
  if (entry.blobPath) copyFileSync(entry.blobPath, abs, constants.COPYFILE_FICLONE);
  else writeFileSync(abs, entry.restoreFromGitBase ? gitBlobs.get(entry.relPath)! : Buffer.from(entry.contentBase64!, "base64"));
  if (typeof entry.mode === "number") { try { chmodSync(abs, entry.mode); } catch (err) { void err; } }
  return true;
}
export function restoreLastApplyUndo(cwd: string, expectedRunId?: string): RestoreUndoResult {
  const undoFile = path.join(cwd, UNDO_FILE_REL);
  if (!existsSync(undoFile)) return failUndo("当前项目没有可撤回的最近一次写回记录。");
  const rawRecord = parseUndoJson(readUndoRecordRaw(cwd)), stack = flattenUndoStack(rawRecord);
  if (!stack.length) return failUndo("撤回记录文件已损坏，无法自动撤回。");
  const idx = expectedRunId ? stack.findIndex((r) => r.runId === expectedRunId) : 0;
  if (idx < 0) return failUndo("撤回记录不属于当前计划，已跳过恢复。");
  const record = stack[idx]!;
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
  const ordered = [
    ...check.safeEntries.filter((e) => !e.existed).sort((a, b) => b.relPath.length - a.relPath.length),
    ...check.safeEntries.filter((e) => e.existed && e.isDir).sort((a, b) => a.relPath.length - b.relPath.length),
    ...check.safeEntries.filter((e) => e.existed && !e.isDir),
  ];
  const restoredFiles = ordered.filter((entry) => restoreUndoEntry(targetRoot, entry, check.gitBlobs)).map((e) => e.relPath);
  const mismatched = check.safeEntries.filter((e) => e.pre && !fingerprintsEqual(captureWorkspaceFingerprint(targetRoot, e.relPath), e.pre)).map((e) => e.relPath);
  if (mismatched.length > 0) return failUndo(`撤回校验未通过：恢复后的文件指纹与写前原件不一致（${mismatched.sort().join(", ")}），已保留 ${UNDO_FILE_REL} 供核对。`, mismatched);
  const remaining = stack.filter((_, i) => i !== idx);
  if (safeBlobDir && !remaining.some((r) => r.undoBlobDir === safeBlobDir)) safeRemoveTree(safeBlobDir);
  if (!remaining.length) rmSync(undoFile, { force: true });
  else {
    const realRoot = safeRealpath(path.resolve(cwd)), nextSelf = { ...(rawRecord?.selfApplied ?? {}) };
    for (const entry of check.safeEntries) delete nextSelf[toUndoProjectRel(realRoot, targetRoot, entry.relPath)];
    const hasSelf = Object.keys(nextSelf).length > 0;
    const nextTop: ApplyUndoRecord = { ...remaining[0]!, ...(hasSelf ? { selfApplied: nextSelf } : {}), ...(remaining.length > 1 ? { history: remaining.slice(1) } : {}) };
    writeUndoRaw(cwd, JSON.stringify(nextTop, null, 2));
  }
  return { ok: true, runId: record.runId, restoredFiles: restoredFiles.sort(), skippedFiles: [], driftedFiles: [] };
}
