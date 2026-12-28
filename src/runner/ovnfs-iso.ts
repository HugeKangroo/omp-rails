import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { hasConflictMarkers, matchesGlobList, normalizeRelPath, safeLstat, safeRealpath, writeFileAtomic } from "../core/paths.ts";
import { captureWorkspaceFingerprint, fingerprintsEqual } from "./fs-diff.ts";
import { assertAllowedCowCacheDir, copyEntryAtomic, filterOmpIgnoredPaths, isAllowedCowCacheDir, loadCowIgnoreGlobs, parseBaseRunMeta, prepareRunCacheDir, removeCacheRunDir, resolveOvnfsCommand } from "./iso-clone.ts";
import {
  commitStepChanges, ensurePrivateCacheExcluded, findUnresolvedConflictFiles, listUnmergedConflictPaths, mergeCommitsIntoWorktree,
  runGit, runGitBuffer, sealDirtyBaseCommit, TOOLCHAIN_CACHE_DIRS, type CandidatePreview, type CommitStepResult, type MergeResult, type WorktreeHandle,
} from "./worktree.ts";
export { inspectOvnfsReadiness, resolveOvnfsCommand, type OvnfsReadiness } from "./iso-clone.ts";
export const OVNFS_SNAP_PREFIX = "ovnfs-";
const VALID_OVNFS_SNAP_RE = /^ovnfs-s\d+$/;
const TRUSTED_VENV_RULES = ["local .venv", "local venv", "local .tox", "local .nox"];
const SECRET_HIDDEN_RULES = ["hidden .env", "hidden .env.*", "hidden *.env", "hidden *.pem", "hidden *.key"];
const CACHE_EXHAUST_RULE = `cache cachedir | ${TOOLCHAIN_CACHE_DIRS.join(" | ")} | *.pyc | .DS_Store`;
const ascPath = (a: { path: string }, b: { path: string }): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const OVNFS_MAX_CO_LEN = 60;
const shortHash4 = (raw: string): string => new Bun.CryptoHasher("sha256").update(raw).digest("hex").slice(0, 4);
export function coSlug(raw: string, max = 16): string {
  const low = raw.toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/^-+|-+$/g, "");
  if (low && low === raw && low.length <= max) return low;
  const head = (low || "x").slice(0, Math.max(1, max - 5)).replace(/-+$/g, "") || "x";
  return `${head}-${shortHash4(raw)}`;
}
export function buildOvnfsCheckoutName(prefix: string, middle: string, rawId?: string): string {
  const tag = randomUUID().slice(0, 6), fixed = `${prefix}-${middle}-`, budget = OVNFS_MAX_CO_LEN - fixed.length - 7;
  if (!rawId) return `${fixed}${tag}`.slice(0, OVNFS_MAX_CO_LEN);
  return budget >= 6 ? `${fixed}${coSlug(rawId, budget)}-${tag}` : `${fixed}${shortHash4(rawId)}-${tag}`;
}
export interface OvnfsRunMeta {
  binary: string; targetRoot: string; mountSource: string; mountDir: string; mountScopeRel?: string;
  prefix: string; baseCheckout: string; baseCheckoutPath: string; baseSnap: string;
  isGit: boolean; isProjectTrusted: boolean; inputEdits: string[]; hostBaseCommit?: string; snapshots: string[];
}
export interface OvnfsPreparedApply { cacheDir: string; baseRef: string; candidateRef: string; appliedFiles: string[]; changes?: OvnfsDiffChange[]; }
interface OvnfsDiffChange { path: string; status: string; }
interface OvnfsDiffStat { path: string; added?: number; deleted?: number; binary?: boolean; }
interface OvnfsDiffReply { from?: string; changes?: OvnfsDiffChange[]; stat?: OvnfsDiffStat[]; patch?: string; }
interface OvnfsListReply { checkouts?: Array<{ name?: string }>; snapshots?: Array<{ id?: string; checkout?: string; orphan?: boolean }>; }
const EMPTY_META: OvnfsRunMeta = {
  binary: "", targetRoot: "", mountSource: "", mountDir: "", prefix: "", baseCheckout: "",
  baseCheckoutPath: "", baseSnap: "", isGit: false, isProjectTrusted: false, inputEdits: [], snapshots: [],
};
export const isValidOvnfsSnapRef = (ref?: string): boolean => Boolean(ref && VALID_OVNFS_SNAP_RE.test(ref));
export const wrapOvnfsSnap = (snapId: string): string => `${OVNFS_SNAP_PREFIX}${snapId}`;
export const unwrapOvnfsSnap = (ref: string): string => (ref.startsWith(OVNFS_SNAP_PREFIX) ? ref.slice(OVNFS_SNAP_PREFIX.length) : ref);
const ovnfsMetaPath = (cacheDir: string): string => path.join(cacheDir, "ovnfs-meta.json");
export const hasOvnfsRunStore = (cacheDir?: string): boolean => Boolean(cacheDir && existsSync(ovnfsMetaPath(cacheDir)));
const projHashOf = (targetRoot: string): string => new Bun.CryptoHasher("sha256").update(safeRealpath(targetRoot)).digest("hex").slice(0, 8);
function runOvnfsJson<T = any>(binary: string, args: readonly string[]): T {
  const res = spawnSync(binary, ["--color", "never", "--json", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (res.status !== 0 || res.error) throw new Error(`ovnfs ${args[0] ?? ""} 失败：${(res.stderr || res.stdout || res.error?.message || `exit ${res.status}`).trim()}`);
  const text = (res.stdout ?? "").trim();
  return text ? (JSON.parse(text) as T) : ({} as T);
}
function runOvnfsQuiet(binary: string, args: readonly string[]): void {
  try { spawnSync(binary, ["--color", "never", ...args], { encoding: "utf8" }); } catch (err) { void err; }
}
const ovnfsRmQuiet = (binary: string, name: string): void => runOvnfsQuiet(binary, ["rm", "--force", name]);
const ovnfsDropQuiet = (binary: string, snap: string): void => runOvnfsQuiet(binary, ["drop", "--if-unused", snap]);
function listOvnfsState(binary: string): OvnfsListReply {
  try { return runOvnfsJson<OvnfsListReply>(binary, ["ls"]); } catch (err) { void err; return {}; }
}
function buildOvnfsRules(targetRoot: string, isProjectTrusted: boolean): string[] {
  const ompGlobs = loadCowIgnoreGlobs(targetRoot);
  const hiddenOmp = ompGlobs.map((g) => g.replace(/^\*\*\/+/, "").trim()).filter((g) => g && !/[\r\n]/.test(g)).map((g) => `hidden ${g}`);
  const extra = isProjectTrusted
    ? TRUSTED_VENV_RULES.filter((r) => !matchesGlobList(r.slice(6), ompGlobs) && !matchesGlobList(`${r.slice(6)}/`, ompGlobs))
    : SECRET_HIDDEN_RULES;
  return [...new Set(["hidden .omp-rails/", ...hiddenOmp, ...extra, CACHE_EXHAUST_RULE, "source *"])];
}
export function readOvnfsRunMeta(cacheDir?: string): OvnfsRunMeta {
  const base = cacheDir ? parseBaseRunMeta(ovnfsMetaPath(cacheDir)) : null;
  const rec = base?.raw as Partial<OvnfsRunMeta> | undefined;
  if (!base || !rec || typeof rec.binary !== "string" || typeof rec.baseCheckout !== "string") return EMPTY_META;
  const snapshots = Array.isArray(rec.snapshots) ? rec.snapshots.filter((x): x is string => typeof x === "string") : [];
  return {
    ...EMPTY_META, binary: rec.binary, targetRoot: base.targetRoot, mountSource: rec.mountSource ?? "",
    mountDir: rec.mountDir ?? "", ...(typeof rec.mountScopeRel === "string" ? { mountScopeRel: rec.mountScopeRel } : {}),
    prefix: rec.prefix ?? "", baseCheckout: rec.baseCheckout, baseCheckoutPath: rec.baseCheckoutPath ?? "",
    baseSnap: rec.baseSnap ?? "", isGit: rec.isGit === true, isProjectTrusted: base.isProjectTrusted,
    inputEdits: base.inputEdits, snapshots, ...(base.hostBaseCommit ? { hostBaseCommit: base.hostBaseCommit } : {}),
  };
}
function loadCheckedOvnfsMeta(cacheDir: string): OvnfsRunMeta {
  assertAllowedCowCacheDir(cacheDir);
  return readOvnfsRunMeta(cacheDir);
}
const saveOvnfsRunMeta = (cacheDir: string, meta: OvnfsRunMeta): void => writeFileAtomic(ovnfsMetaPath(cacheDir), JSON.stringify(meta));
function snapAndRecord(cacheDir: string, meta: OvnfsRunMeta, coName: string, label: string): string {
  const snapId = runOvnfsJson<{ snapshot: { id: string } }>(meta.binary, ["snap", coName, "-m", label.slice(0, 40)]).snapshot.id;
  if (!meta.snapshots.includes(snapId)) { meta.snapshots.push(snapId); saveOvnfsRunMeta(cacheDir, meta); }
  return snapId;
}
function resolveCheckoutIdentity(meta: OvnfsRunMeta, workDir: string): { coName: string; coRoot: string } {
  const realWork = safeRealpath(workDir), realMount = safeRealpath(meta.mountDir);
  if (!realMount || !realWork.startsWith(realMount + path.sep)) throw new Error(`隔离工作区路径越界：${workDir}`);
  const coName = realWork.slice(realMount.length + 1).split(path.sep)[0] ?? "";
  if (!coName || !coName.startsWith(`${meta.prefix}-`)) throw new Error(`非法 ovnfs checkout 名称：${coName}`);
  return { coName, coRoot: path.join(realMount, coName) };
}
const baseTargetDirOf = (meta: OvnfsRunMeta): string =>
  meta.mountScopeRel ? path.join(meta.baseCheckoutPath, meta.mountScopeRel) : meta.baseCheckoutPath;
function diffScoped(
  meta: OvnfsRunMeta, coName: string, baseSnap: string, strictScope: boolean, withPreview = false,
): { changes: OvnfsDiffChange[]; stat: OvnfsDiffStat[]; patch: string } {
  const reply = runOvnfsJson<OvnfsDiffReply>(meta.binary, ["diff", coName, baseSnap, ...(withPreview ? ["--stat", "--patch"] : [])]);
  const out: OvnfsDiffChange[] = [], escaped: string[] = [];
  const pfx = meta.mountScopeRel ? `${meta.mountScopeRel}/` : "";
  for (const ch of reply.changes ?? []) {
    const rel = normalizeRelPath(ch.path);
    if (!rel || rel === ".omp-rails" || rel.startsWith(".omp-rails/")) continue;
    if (!pfx) out.push({ path: rel, status: ch.status });
    else if (rel.startsWith(pfx)) out.push({ path: rel.slice(pfx.length), status: ch.status });
    else escaped.push(rel);
  }
  if (strictScope && escaped.length > 0) throw new Error(`检测到 scopeDir 范围外修改（${escaped.slice(0, 6).join(", ")}），已阻断封存。`);
  return { changes: out.sort(ascPath), stat: reply.stat ?? [], patch: reply.patch ?? "" };
}
function applyScopedChanges(
  srcWork: string, dstRoot: string, changes: readonly OvnfsDiffChange[],
  apply?: { beforeWrite: (rel: string) => void; touched: Set<string> },
): void {
  for (const ch of changes.filter((c) => c.status === "D").sort((a, b) => b.path.length - a.path.length)) copyEntryAtomic(srcWork, dstRoot, ch.path, "D", apply);
  for (const ch of changes.filter((c) => c.status !== "D")) copyEntryAtomic(srcWork, dstRoot, ch.path, ch.status, apply);
}
function withEphemeralCheckout<T>(
  meta: OvnfsRunMeta, ref: string, tag: string, fn: (co: { coName: string; coRoot: string; workDir: string }) => T, candidateDir?: string,
): T {
  if (candidateDir) return fn({ ...resolveCheckoutIdentity(meta, candidateDir), workDir: candidateDir });
  const coName = buildOvnfsCheckoutName(meta.prefix, "i", tag);
  const reply = runOvnfsJson<{ checkout: { path: string } }>(meta.binary, ["new", "--from", unwrapOvnfsSnap(ref), "--name", coName]);
  const coRoot = safeRealpath(reply.checkout.path);
  const workDir = meta.mountScopeRel ? path.join(coRoot, meta.mountScopeRel) : coRoot;
  try { return fn({ coName, coRoot, workDir }); }
  finally { ovnfsRmQuiet(meta.binary, coName); }
}
export function initOvnfsRun(input: {
  binary: string; targetRoot: string; runId: string; isGit: boolean; headSha?: string;
  isProjectTrusted: boolean; dirtyInputs?: { gitFiles: string[]; edits: string[] };
}): { baseCommit: string; cacheDir: string } {
  const realTarget = safeRealpath(input.targetRoot);
  const cacheDir = prepareRunCacheDir(realTarget, input.runId);
  mkdirSync(cacheDir, { recursive: true });
  const prefix = `rails-${projHashOf(realTarget)}-${coSlug(input.runId, 16)}`, baseCheckout = buildOvnfsCheckoutName(prefix, "base");
  const ruleArgs = buildOvnfsRules(realTarget, input.isProjectTrusted).flatMap((r) => ["--rule", r]);
  const created = runOvnfsJson<{ checkout: { path: string; git?: boolean }; capture?: { root?: string } }>(
    input.binary, ["new", realTarget, "--name", baseCheckout, ...ruleArgs],
  );
  const baseCheckoutPath = safeRealpath(created.checkout.path);
  const mountSource = safeRealpath(created.capture?.root || realTarget);
  const mountScopeRel = mountSource !== realTarget ? normalizeRelPath(path.relative(mountSource, realTarget)) : undefined;
  const isDirty = Boolean(input.dirtyInputs) || !input.headSha;
  if (input.isGit && isDirty) {
    try { ensurePrivateCacheExcluded(baseCheckoutPath); sealDirtyBaseCommit(baseCheckoutPath); } catch (err) { ovnfsRmQuiet(input.binary, baseCheckout); throw err; }
  }
  const baseSnap = runOvnfsJson<{ snapshot: { id: string } }>(input.binary, ["snap", baseCheckout, "-m", "base"]).snapshot.id;
  const inputEdits = filterOmpIgnoredPaths(realTarget, input.dirtyInputs?.edits);
  const meta: OvnfsRunMeta = {
    binary: input.binary, targetRoot: realTarget, mountSource, mountDir: path.dirname(baseCheckoutPath),
    ...(mountScopeRel ? { mountScopeRel } : {}), prefix, baseCheckout, baseCheckoutPath, baseSnap,
    isGit: input.isGit && created.checkout.git !== false && !mountScopeRel,
    isProjectTrusted: input.isProjectTrusted, inputEdits,
    ...(input.isGit && !isDirty && input.headSha ? { hostBaseCommit: input.headSha } : {}), snapshots: [baseSnap],
  };
  saveOvnfsRunMeta(cacheDir, meta);
  return { baseCommit: wrapOvnfsSnap(baseSnap), cacheDir };
}
export function ovnfsCreateWorkspace(input: {
  cacheDir: string; kind: "step" | "clean" | "verify" | "integrate"; id: string; baseRef: string;
}): WorktreeHandle {
  const meta = loadCheckedOvnfsMeta(input.cacheDir);
  if (!meta.binary) throw new Error("ovnfs 隔离元数据缺失，无法创建工作区。");
  const coName = buildOvnfsCheckoutName(meta.prefix, input.kind === "step" ? "s" : `i-${input.kind}`, input.id);
  const targetSnap = unwrapOvnfsSnap(input.baseRef);
  const directSnap = targetSnap === meta.baseSnap || (input.kind === "clean" && (input.id === "preview" || input.id === "artifact"));
  const coRoot = safeRealpath(
    runOvnfsJson<{ checkout: { path: string } }>(meta.binary, ["new", "--from", directSnap ? targetSnap : meta.baseSnap, "--name", coName]).checkout.path,
  );
  const worktreePath = meta.mountScopeRel ? path.join(coRoot, meta.mountScopeRel) : coRoot;
  if (!directSnap) {
    try {
      withEphemeralCheckout(meta, input.baseRef, "mat", ({ coName: srcCo, coRoot: srcRoot, workDir: srcWork }) => {
        applyScopedChanges(srcWork, worktreePath, diffScoped(meta, srcCo, meta.baseSnap, false).changes);
        if (meta.isGit && (!runGit(coRoot, ["fetch", srcRoot, "HEAD"]).ok || !runGit(coRoot, ["reset", "-q", "FETCH_HEAD"]).ok)) {
          throw new Error("ovnfs 同步候选 Git 基线失败。");
        }
      });
    } catch (err) { ovnfsRmQuiet(meta.binary, coName); throw err; }
  }
  const branchName = input.kind === "step" ? `ovnfs:${coName}` : `/_internal/${input.kind}/ovnfs:${coName}`;
  return { worktreePath, ...(meta.mountScopeRel ? { stageRoot: coRoot } : {}), branchName, baseCommit: input.baseRef };
}
export function ovnfsSealStepChanges(
  cacheDir: string, workDir: string, stepId: string, title: string, baseRef: string, isMerge = false, prevRef?: string,
): CommitStepResult {
  const meta = loadCheckedOvnfsMeta(cacheDir);
  const { coName, coRoot } = resolveCheckoutIdentity(meta, workDir);
  if (meta.isGit) {
    ensurePrivateCacheExcluded(coRoot);
    commitStepChanges(coRoot, stepId, title);
    if (existsSync(path.join(coRoot, ".gitattributes")) && runGit(coRoot, ["rev-parse", "--verify", "HEAD"]).ok) {
      runGit(coRoot, ["rm", "-rf", "-q", "--cached", "."]);
      runGit(coRoot, ["reset", "--hard", "HEAD"]);
    }
  }
  const changedFiles = diffScoped(meta, coName, unwrapOvnfsSnap(baseRef), true).changes.map((c) => c.path);
  if (changedFiles.length === 0 && !isMerge) return { changedFiles: [] };
  if (!isMerge && prevRef && ovnfsSnapshotExists(cacheDir, prevRef) && diffScoped(meta, coName, unwrapOvnfsSnap(prevRef), false).changes.length === 0) {
    return { commitSha: prevRef, changedFiles };
  }
  const snapId = snapAndRecord(cacheDir, meta, coName, stepId);
  return { commitSha: wrapOvnfsSnap(snapId), changedFiles, ...(isMerge ? { isMergeCommit: true } : {}) };
}
const listGitTrackedSubset = (coRoot: string, ref: string, paths: readonly string[]): Set<string> => {
  if (!ref || !paths.length) return new Set();
  const res = runGitBuffer(coRoot, ["--literal-pathspecs", "ls-tree", "-r", "-z", "--name-only", ref, "--", ...paths]);
  return res.ok ? new Set(res.stdout.toString("utf8").split("\0").filter(Boolean)) : new Set();
};
const findFsMergeConflicts = (workDir: string, theirsWork: string, oursSet: ReadonlySet<string>, changes: readonly OvnfsDiffChange[]): string[] =>
  changes.filter((ch) => oursSet.has(ch.path) && !fingerprintsEqual(captureWorkspaceFingerprint(workDir, ch.path), captureWorkspaceFingerprint(theirsWork, ch.path)))
    .map((ch) => ch.path).sort();
function mergeGitTrackedParent(
  coRoot: string, workDir: string, theirsRoot: string, theirsWork: string, oursSet: ReadonlySet<string>,
  theirsList: readonly OvnfsDiffChange[], ref: string, options: { keepConflicts?: boolean },
): Set<string> | MergeResult {
  const fetched = runGit(coRoot, ["fetch", theirsRoot, "HEAD"]);
  if (!fetched.ok) return { ok: false, conflictFiles: [], error: fetched.stderr.trim() || `git fetch failed for ${ref}` };
  const paths = theirsList.map((c) => c.path), mbRes = runGit(coRoot, ["merge-base", "HEAD", "FETCH_HEAD"]);
  const inHead = listGitTrackedSubset(coRoot, "HEAD", paths), inTheirs = listGitTrackedSubset(coRoot, "FETCH_HEAD", paths);
  const inBase = listGitTrackedSubset(coRoot, mbRes.ok ? mbRes.stdout.trim() : "", paths);
  const mixed = theirsList.filter((ch) => !((inHead.has(ch.path) || inBase.has(ch.path)) && (inTheirs.has(ch.path) || inBase.has(ch.path))));
  const pre = findFsMergeConflicts(workDir, theirsWork, oursSet, mixed);
  if (pre.length) return { ok: false, conflictFiles: pre, binaryConflict: true, error: `Merge conflict on ${pre.join(", ")}` };
  for (const ch of theirsList) {
    if (!oursSet.has(ch.path) && inTheirs.has(ch.path) && !inHead.has(ch.path) && safeLstat(path.join(workDir, ch.path))) copyEntryAtomic(theirsWork, workDir, ch.path, "D");
  }
  const gm = mergeCommitsIntoWorktree(coRoot, ["FETCH_HEAD"], options);
  return gm.ok ? new Set(paths.filter((p) => inTheirs.has(p) || inBase.has(p))) : gm;
}
export function ovnfsMergeSnapshots(
  cacheDir: string, workDir: string, commonBaseRef: string, parentRefs: readonly string[], options: { keepConflicts?: boolean } = {},
): MergeResult {
  const meta = loadCheckedOvnfsMeta(cacheDir), { coName, coRoot } = resolveCheckoutIdentity(meta, workDir), lcaSnap = unwrapOvnfsSnap(commonBaseRef);
  for (const ref of parentRefs) {
    const res = withEphemeralCheckout(meta, ref, "merge", ({ coName: theirsName, coRoot: theirsRoot, workDir: theirsWork }) => {
      const oursSet = new Set(diffScoped(meta, coName, lcaSnap, false).changes.map((c) => c.path));
      const theirsList = diffScoped(meta, theirsName, lcaSnap, false).changes;
      const gitRes = meta.isGit ? mergeGitTrackedParent(coRoot, workDir, theirsRoot, theirsWork, oursSet, theirsList, ref, options) : null;
      if (gitRes && !(gitRes instanceof Set)) return gitRes;
      const fsTheirs = gitRes ? theirsList.filter((c) => !gitRes.has(c.path)) : theirsList;
      const conflicts = findFsMergeConflicts(workDir, theirsWork, oursSet, fsTheirs);
      if (conflicts.length) {
        const msg = meta.isGit ? "" : "（非 Git 目录并行分支修改了同一文件，请改为串行写步骤或显式拆分文件范围）";
        return { ok: false, conflictFiles: conflicts, ...(meta.isGit ? { binaryConflict: true } : {}), error: `Merge conflict on ${conflicts.join(", ")}${msg}` };
      }
      for (const ch of fsTheirs) if (!oursSet.has(ch.path)) copyEntryAtomic(theirsWork, workDir, ch.path, ch.status);
      return { ok: true, conflictFiles: [] } as MergeResult;
    });
    if (!res.ok) return res;
  }
  return { ok: true, headSha: wrapOvnfsSnap(snapAndRecord(cacheDir, meta, coName, "merge")), conflictFiles: [] };
}
export function ovnfsSnapshotExists(cacheDir: string, ref?: string): boolean {
  if (!cacheDir || !isValidOvnfsSnapRef(ref) || !hasOvnfsRunStore(cacheDir)) return false;
  const meta = readOvnfsRunMeta(cacheDir);
  return Boolean(meta.binary && existsSync(meta.baseCheckoutPath) && meta.snapshots.includes(unwrapOvnfsSnap(ref!)));
}
export function ovnfsIsWorkspaceCleanAt(cacheDir: string, verifyDir: string, expectedRef?: string): boolean {
  if (!expectedRef || !ovnfsSnapshotExists(cacheDir, expectedRef)) return false;
  const meta = readOvnfsRunMeta(cacheDir);
  return diffScoped(meta, resolveCheckoutIdentity(meta, verifyDir).coName, unwrapOvnfsSnap(expectedRef), false).changes.length === 0;
}
export const ovnfsListChangedFilesBetween = (cacheDir: string, baseRef: string, headRef: string, candidateDir?: string): string[] => {
  const meta = readOvnfsRunMeta(cacheDir);
  return withEphemeralCheckout(meta, headRef, "diff", ({ coName }) =>
    diffScoped(meta, coName, unwrapOvnfsSnap(baseRef), false).changes.map((c) => c.path), candidateDir);
};
export function ovnfsBuildPreview(
  cacheDir: string, baseRef: string, candidateRef: string, options?: { omitPatch?: boolean; candidateDir?: string },
): CandidatePreview {
  const meta = readOvnfsRunMeta(cacheDir), withPreview = !options?.omitPatch;
  return withEphemeralCheckout(meta, candidateRef, "prev", ({ coName }) => {
    const { changes, stat, patch } = diffScoped(meta, coName, unwrapOvnfsSnap(baseRef), false, withPreview);
    const changedFiles = changes.map((c) => c.path), editSet = new Set(meta.inputEdits);
    const overlapped = changedFiles.filter((f) => editSet.has(f));
    const diffStat = withPreview ? stat.map((s) => ` ${s.path} | ${s.binary ? "Bin" : `+${s.added ?? 0} -${s.deleted ?? 0}`}`).join("\n") : "";
    return { changedFiles, ...(overlapped.length ? { inputEdits: overlapped } : {}), diffStat, diffPatch: withPreview ? patch : "", truncated: false };
  }, options?.candidateDir);
}
export function ovnfsCheckBaselineDrift(targetRoot: string, cacheDir: string, files: readonly string[]): string[] {
  const meta = readOvnfsRunMeta(cacheDir), baseDir = baseTargetDirOf(meta);
  if (!existsSync(baseDir)) return [...files];
  return [...new Set([...files, ...meta.inputEdits])]
    .filter((rel) => !fingerprintsEqual(captureWorkspaceFingerprint(baseDir, rel), captureWorkspaceFingerprint(targetRoot, rel)))
    .sort();
}
export function ovnfsPrepareApply(
  targetRoot: string, cacheDir: string, baseRef: string, candidateRef: string, candidateDir?: string,
): { ok: boolean; appliedFiles: string[]; ovnfsApply?: OvnfsPreparedApply; error?: string } {
  const fail = (error: string) => ({ ok: false, appliedFiles: [] as string[], error });
  if (!ovnfsSnapshotExists(cacheDir, baseRef) || !ovnfsSnapshotExists(cacheDir, candidateRef)) return fail("候选隔离快照已缺失，无法安全写回主目录。");
  const meta = readOvnfsRunMeta(cacheDir);
  if (meta.hostBaseCommit) {
    const head = runGit(meta.mountSource, ["rev-parse", "HEAD"]);
    if (!head.ok || head.stdout.trim() !== meta.hostBaseCommit) return fail("当前仓库基线已变更，候选改动仅在旧基线上校验过，已阻止直接写回。");
  }
  const changes = withEphemeralCheckout(meta, candidateRef, "diff", ({ coName }) =>
    diffScoped(meta, coName, unwrapOvnfsSnap(baseRef), true).changes, candidateDir);
  const appliedFiles = changes.map((c) => c.path);
  if (appliedFiles.length === 0) return { ok: true, appliedFiles: [], ovnfsApply: { cacheDir, baseRef, candidateRef, appliedFiles: [], changes: [] } };
  const drifted = ovnfsCheckBaselineDrift(targetRoot, cacheDir, appliedFiles);
  if (drifted.length > 0) return fail(`工作区原件已变化或与待写回文件重叠（${drifted.join(", ")}），已阻止直接写回。请核对或基于最新文件重跑。`);
  return { ok: true, appliedFiles, ovnfsApply: { cacheDir, baseRef, candidateRef, appliedFiles, changes } };
}
export function ovnfsApplyPrepared(
  targetRoot: string, prepared: OvnfsPreparedApply, beforeWrite: (rel: string) => void, candidateDir?: string,
): { ok: boolean; touched: Set<string>; error?: string } {
  const touched = new Set<string>();
  try {
    const meta = readOvnfsRunMeta(prepared.cacheDir);
    withEphemeralCheckout(meta, prepared.candidateRef, "apply", ({ coName, workDir }) => {
      const changes = prepared.changes ?? diffScoped(meta, coName, unwrapOvnfsSnap(prepared.baseRef), true).changes;
      applyScopedChanges(workDir, targetRoot, changes, { beforeWrite, touched });
    }, candidateDir);
    return { ok: true, touched };
  } catch (err) { return { ok: false, touched, error: err instanceof Error ? err.message : String(err) }; }
}
function ovnfsGitCoRoot(cacheDir: string, workDir: string): string | null {
  const meta = readOvnfsRunMeta(cacheDir);
  return meta.isGit ? resolveCheckoutIdentity(meta, workDir).coRoot : null;
}
export function ovnfsFindUnresolvedConflicts(cacheDir: string, workDir: string, files: readonly string[], baseRef?: string): string[] {
  const gitRoot = ovnfsGitCoRoot(cacheDir, workDir);
  if (gitRoot) return findUnresolvedConflictFiles(gitRoot, files);
  const meta = readOvnfsRunMeta(cacheDir), unresolved: string[] = [], baseDir = baseRef ? baseTargetDirOf(meta) : undefined;
  for (const rel of files) {
    const abs = path.join(workDir, rel);
    if (!safeLstat(abs)?.isFile()) continue;
    try {
      const baseText = baseDir && safeLstat(path.join(baseDir, rel))?.isFile() ? readFileSync(path.join(baseDir, rel), "utf8") : undefined;
      if (hasConflictMarkers(rel, readFileSync(abs, "utf8"), baseText)) unresolved.push(rel);
    } catch (err) { void err; }
  }
  return unresolved.sort();
}
export function ovnfsListUnmergedPaths(cacheDir: string, workDir: string): string[] {
  const gitRoot = ovnfsGitCoRoot(cacheDir, workDir);
  return gitRoot ? listUnmergedConflictPaths(gitRoot) : [];
}
export function ovnfsRemoveWorkspace(cacheDir: string, workDir?: string): void {
  if (!cacheDir || !workDir || !isAllowedCowCacheDir(cacheDir) || !hasOvnfsRunStore(cacheDir)) return;
  try { const meta = readOvnfsRunMeta(cacheDir); ovnfsRmQuiet(meta.binary, resolveCheckoutIdentity(meta, workDir).coName); } catch (err) { void err; }
}
export function ovnfsCleanupRun(cacheDir?: string): void {
  if (!cacheDir || !isAllowedCowCacheDir(cacheDir)) return;
  if (hasOvnfsRunStore(cacheDir)) {
    const meta = readOvnfsRunMeta(cacheDir);
    if (meta.binary && meta.prefix) {
      const names = (listOvnfsState(meta.binary).checkouts ?? []).map((c) => c.name ?? "").filter((n) => n.startsWith(`${meta.prefix}-`));
      for (const name of new Set([...names, meta.baseCheckout])) ovnfsRmQuiet(meta.binary, name);
      for (const snap of meta.snapshots) ovnfsDropQuiet(meta.binary, snap);
    }
  }
  removeCacheRunDir(cacheDir);
}
export function pruneOrphanOvnfsCheckouts(targetRoot: string, keepRunIds: ReadonlySet<string>, ompSettings?: any): number {
  const binary = resolveOvnfsCommand(ompSettings);
  if (!binary) return 0;
  const pfx = `rails-${projHashOf(targetRoot)}-`, keep = [...keepRunIds].flatMap((id) => [`${coSlug(id, 16)}-`, `${id.toLowerCase()}-`]);
  const isOrphan = (name = ""): boolean => name.startsWith(pfx) && !keep.some((k) => name.slice(pfx.length).startsWith(k));
  const listed = listOvnfsState(binary), orphans = (listed.checkouts ?? []).map((c) => c.name ?? "").filter(isOrphan);
  for (const name of orphans) ovnfsRmQuiet(binary, name);
  for (const s of listed.snapshots ?? []) if (s.orphan && s.id && isOrphan(s.checkout)) ovnfsDropQuiet(binary, s.id);
  return orphans.length;
}
export function isAllowedOvnfsWorkPath(cacheDir: string, workPath: string, runId?: string): boolean {
  if (!path.isAbsolute(workPath)) return false;
  if (hasOvnfsRunStore(cacheDir)) {
    try { resolveCheckoutIdentity(readOvnfsRunMeta(cacheDir), workPath); return true; } catch { return false; }
  }
  const segs = path.normalize(workPath).split(path.sep);
  if (segs.includes("..")) return false;
  const tags = runId ? [`-${coSlug(runId, 16)}-`, `-${runId.toLowerCase()}-`] : ["-"];
  return segs.some((seg) => /^rails-[a-f0-9]{8}-[a-z0-9][a-z0-9._-]*$/.test(seg) && tags.some((t) => seg.includes(t)));
}
