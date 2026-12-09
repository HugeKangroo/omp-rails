import { spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, fstatSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { recordDiagnostic } from "../core/diagnostics.ts";
import { hashFileExactSync, verifyArtifactDigest, type SnapshotEntry } from "../core/fs.ts";
import type {
  ArtifactRecord, ConsultationRecord, HandoffVerdict, VerificationScope, VerifiedFact,
} from "../core/types.ts";

export const MEDIA_DELIVERABLE_EXT_RE = /\.(?:wav|mp4|mov|mkv|webm|m4a|mp3|flac)$/i;
export const IMAGE_ARTIFACT_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|tiff?|ppm|pgm|svg)$/i;
export const VIDEO_ARTIFACT_EXT_RE = /\.(?:mp4|mov|mkv|webm|avi|m4v)$/i;
export const VISUAL_ARTIFACT_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|tiff?|ppm|pgm|mp4|mov|mkv|webm|avi|m4v|svg)$/i;
export const CREATIVE_MEDIA_EXT_RE = /\.(?:mp4|mov|mkv|webm|avi|m4v|wav|mp3|flac|aac|m4a|ogg|png|jpe?g|webp|ppm)$/i;

const PROTECT_ORIGINAL_RE = /(?:(?:不要|别|勿|不得|禁止|切勿|不能|不可|无需|避免)\s*(?:覆盖|覆写|替换|修改|改动|删除|删掉|破坏|重剪|重渲染|改写)|保留\s*[A-Za-z0-9_./-]+\.[A-Za-z0-9]{2,6}\s*(?:不动|不变|不改)|保留(?:现在|当前|现有|目前|这|此|原|旧|首)?(?:这|那|一)?(?:版|版本|成片|片子?|文件|视频|音频|图|图片|素材|原件|原版|原片|成品)|(?:现在|当前|现有|目前|这|原|旧|首)(?:这|一)?(?:版|版本|成片|片子?|文件|视频|音频|图|素材|原件|成品)[^，。；\n]{0,16}(?:保留|留着|不动|不变|不要动|不得改|勿动|不改|别动|别改)|\b(?:do\s+not|don['’]?t|never|must\s+not)\s+(?:overwrite|replace|modify|delete|remove|touch)\b|\b(?:keep|preserve|retain)\s+(?:the\s+)?(?:original|existing|current|previous|this|old|v1|baseline)\b)/i;
const AFFIRMATIVE_REPLACE_RE = new RegExp(
  "(?<!不要|别|勿|不得|禁止|不能|不可|切勿|避免|不|do\\s+not\\s+|don't\\s+|don’t\\s+|never\\s+)" +
  "(?:原地(?:覆写|覆盖|替换)|直接(?:覆写|覆盖|替换)原|覆盖原文件|覆写原文件|替换原文件" +
  "|\\b(?:overwrite|replace)\\s+(?:[^\\s,;!?]+\\s+)?in[\\s-]?place\\b|\\boverwrite\\s+(?:existing|original)\\b)",
  "i",
);
const MAX_PROTECTED_BACKUP_BYTES = 128 * 1024 * 1024;
const PIXEL_MATCH_MAX_MAE = 26;
const VISUAL_APPEARANCE_CLAIM_RE = /(?:颜色|纯红|纯蓝|纯绿|纯黑|纯白|红色|蓝色|绿色|偏红|偏蓝|偏暗|偏亮|黑帧|全黑|画面|构图|叠化|溶解|硬切|跳切|残影|鬼影|穿帮|水印|字幕位置|观感|目视|\b(?:color|red|blue|green|dark|bright|black\s+frame|dissolve|hard\s+cut|jump\s+cut|ghosting|watermark|composition|looks\s+like|visually\s+verified)\b)/i;
const TECH_METADATA_ONLY_RE = /(?:技术参数|规格报告|元数据|分辨率|宽高|帧率|时长|编码|声道|采样率|ffprobe|\b(?:technical\s+(?:spec|params?|report)|metadata|dimensions|resolution|bitrate|codec|sample\s*rate)\b)/i;
const VISUAL_CREATION_OR_APPEARANCE_GOAL_RE = /(?:颜色|画面|构图|画质|视觉|剪辑|重剪|过渡|衔接|节奏|渲染|调色|调亮|生成.{0,8}图|看图|\b(?:color|visual|appearance|render|re-?cut|transition|pacing|brighten|generate\s+.*image|swatch|frame\s+check)\b)/i;
const VISUAL_GAP_DISCLOSED_RE = /(?:vision|visual|unseen|cannot\s+see|not\s+inspected\s+visually|未看图|未目视|无法看图|无视觉|未做视觉|仅元数据|仅静态)/i;

const NON_MEDIA_TARGET_RE = new RegExp(
  [
    "package\\.json|tsconfig\\.json|agents\\.md|readme\\.md|bun\\.lock|yarn\\.lock|Cargo\\.toml|pyproject\\.toml",
    "\\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|php|css|scss|html|sql|md|json|ya?ml|toml|lock)\\b",
    "\\b(?:api|apis|schema|interface|signature|behavior|tests?|endpoint|config)\\b|接口|签名|测试|配置",
  ].join("|"),
  "i",
);
const MEDIA_TARGET_HINT_RE = new RegExp(
  [
    "视频|音频|图|图片|照片|素材|成片|片子?|原片|原版|原件|原图|画面|音轨",
    "\\.(?:mp4|mov|mkv|webm|avi|m4v|wav|mp3|flac|aac|m4a|ogg|png|jpe?g|webp|ppm|svg)\\b",
    "\\b(?:media|video|audio|image|photo|clip|render|frame|track)\\b",
  ].join("|"),
  "i",
);
const STRONG_VISUAL_INSPECT_RE = new RegExp(
  [
    "纯红|纯蓝|纯绿|纯黑|纯白|黑帧|全黑|画面|构图|叠化|溶解|硬切|跳切|残影|鬼影|穿帮|水印|字幕位置|观感|目视|片头|片尾|视频|成片|颜色诊断",
    "\\b(?:black\\s+frame|dissolve|hard\\s+cut|jump\\s+cut|ghosting|watermark|composition|looks\\s+like|visually\\s+verified)\\b",
  ].join("|"),
  "i",
);

export function hasOriginalMediaProtectionIntent(text: string): boolean {
  if (!PROTECT_ORIGINAL_RE.test(text)) return false;
  const clauses = text.split(/[;；。！？!?\n]+|\.\s+/);
  return clauses.some((clause) => {
    if (!PROTECT_ORIGINAL_RE.test(clause)) return false;
    if (NON_MEDIA_TARGET_RE.test(clause) && !MEDIA_TARGET_HINT_RE.test(clause)) return false;
    return true;
  });
}
export const hasAffirmativeReplaceInPlaceIntent = (text: string): boolean => !hasOriginalMediaProtectionIntent(text) && AFFIRMATIVE_REPLACE_RE.test(text);

export function backupProtectedMediaBaselines(cwd: string, scopeText: string, baseline: ReadonlyMap<string, SnapshotEntry> | null | undefined): void {
  if (!baseline || !hasOriginalMediaProtectionIntent(scopeText)) return;
  const dir = path.join(cwd, ".omp-enhance", "baselines");
  for (const [relPath, entry] of baseline) {
    if (!CREATIVE_MEDIA_EXT_RE.test(relPath) || entry.byteSize > MAX_PROTECTED_BACKUP_BYTES || entry.digestKind === "symlink") continue;
    const dest = path.join(dir, `${entry.sha256}${path.extname(relPath).toLowerCase()}`);
    if (existsSync(dest)) continue;
    const src = path.resolve(cwd, relPath); if (!existsSync(src)) continue;
    try {
      if (!verifyArtifactDigest(src, entry, { requireStrongHash: true }).ok) continue;
      mkdirSync(dir, { recursive: true });
      copyFileSync(src, dest);
    } catch (error) {
      recordDiagnostic("media:baseline_backup", `Failed to preserve media baseline "${relPath}".`, { cwd, error });
    }
  }
}
const videoThumbCache = new Map<string, { frames: Buffer; count: number } | null>();
function decodeVideoThumbFrames(videoAbs: string, videoSha: string): { frames: Buffer; count: number } | null {
  const key = `${videoAbs}\0${videoSha}`; if (videoThumbCache.has(key)) return videoThumbCache.get(key)!;
  const run = (vf: string, extra: string[] = []): Buffer | null => {
    const r = spawnSync("ffmpeg", ["-v", "error", "-i", videoAbs, ...extra, "-vf", vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { timeout: 8000, maxBuffer: 4 * 1024 * 1024 });
    return r.status === 0 && Buffer.isBuffer(r.stdout) && r.stdout.length >= 192 ? r.stdout : null;
  };
  let sampleFps = 2;
  const durProbe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", videoAbs], { encoding: "utf8", timeout: 3000 });
  const dur = Number((durProbe.stdout ?? "").trim());
  if (Number.isFinite(dur) && dur > 60) sampleFps = Math.max(0.2, Math.min(2, Math.floor((118 / dur) * 100) / 100));
  const buf = run(`fps=${sampleFps},scale=8:8`, ["-frames:v", "120"]) ?? run("scale=8:8", ["-frames:v", "1"]);
  const val = buf ? { frames: buf, count: Math.floor(buf.length / 192) } : null;
  if (videoThumbCache.size >= 16) videoThumbCache.delete(videoThumbCache.keys().next().value!);
  videoThumbCache.set(key, val); return val;
}
function minMaeAgainstVideo(tile: Buffer, video: { frames: Buffer; count: number }): number {
  let best = 255;
  for (let f = 0; f < video.count; f++) {
    let sum = 0; const base = f * 192;
    for (let i = 0; i < 192; i++) sum += Math.abs(video.frames[base + i]! - tile[i]!);
    const mae = sum / 192; if (mae < best) best = mae; if (best <= 2) return best;
  }
  return best;
}
function sliceRgbTile(buf: Buffer, totalW: number, x0: number, y0: number): Buffer {
  const out = Buffer.allocUnsafe(192);
  for (let y = 0; y < 8; y++) buf.copy(out, y * 24, ((y0 + y) * totalW + x0) * 3, ((y0 + y) * totalW + x0 + 8) * 3);
  return out;
}
function decodeImageRgb(imageAbs: string, w: number, h: number): Buffer | null {
  const r = spawnSync("ffmpeg", ["-v", "error", "-i", imageAbs, "-frames:v", "1", "-vf", `scale=${w}:${h}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { timeout: 4000, maxBuffer: 512 * 1024 });
  return r.status === 0 && Buffer.isBuffer(r.stdout) && r.stdout.length >= w * h * 3 ? r.stdout : null;
}
export function verifySampleMatchesVideo(videoAbs: string, videoSha: string, imageAbs: string): { decodable: boolean; matched: boolean; mae?: number } {
  const vid = decodeVideoThumbFrames(videoAbs, videoSha); if (!vid) return { decodable: false, matched: false };
  const single = decodeImageRgb(imageAbs, 8, 8); if (!single) return { decodable: true, matched: false };
  let best = minMaeAgainstVideo(single, vid);
  if (best <= PIXEL_MATCH_MAX_MAE) return { decodable: true, matched: true, mae: Math.round(best * 100) / 100 };
  const grid = decodeImageRgb(imageAbs, 16, 16);
  if (grid) for (const [qx, qy] of [[0, 0], [8, 0], [0, 8], [8, 8]] as const) {
    best = Math.min(best, minMaeAgainstVideo(sliceRgbTile(grid, 16, qx, qy), vid));
    if (best <= PIXEL_MATCH_MAX_MAE) return { decodable: true, matched: true, mae: Math.round(best * 100) / 100 };
  }
  const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", imageAbs], { encoding: "utf8", timeout: 3000 });
  const [iw, ih] = (probe.stdout ?? "").trim().split(",").map(Number);
  if (Number.isFinite(iw) && Number.isFinite(ih) && iw! > 0 && ih! > 0 && iw! / ih! >= 2.2) {
    const cols = Math.min(8, Math.max(2, Math.round((iw! / ih!) / 1.77))), strip = decodeImageRgb(imageAbs, cols * 8, 8);
    if (strip) for (let c = 0; c < cols; c++) {
      best = Math.min(best, minMaeAgainstVideo(sliceRgbTile(strip, cols * 8, c * 8, 0), vid));
      if (best <= PIXEL_MATCH_MAX_MAE) return { decodable: true, matched: true, mae: Math.round(best * 100) / 100 };
    }
  }
  return { decodable: true, matched: false, mae: Math.round(best * 100) / 100 };
}
const resolveInspectedSampleAbs = (cwd: string, f: { path: string; storedPath?: string }): string | null =>
  [f.storedPath ? path.resolve(cwd, f.storedPath) : null, path.isAbsolute(f.path) ? f.path : path.resolve(cwd, f.path)].find((c): c is string => Boolean(c && existsSync(c))) ?? null;
function isVideoCoveredByVision(cwd: string, videoAbs: string, videoSha: string, consultations: readonly ConsultationRecord[], baselineSnapshot?: ReadonlyMap<string, SnapshotEntry> | null): boolean {
  const videoDecodable = Boolean(decodeVideoThumbFrames(videoAbs, videoSha));
  return consultations.some((c) => {
    const files = c.inspectedFiles ?? [];
    if (files.some((f) => f.sha256 === videoSha)) return true;
    if (!(c.sourceArtifacts ?? []).some((s) => s.sha256 === videoSha)) return false;
    for (const f of files) {
      if (!IMAGE_ARTIFACT_EXT_RE.test(f.path)) continue;
      const sampleAbs = resolveInspectedSampleAbs(cwd, f);
      if (videoDecodable) { if (sampleAbs && verifySampleMatchesVideo(videoAbs, videoSha, sampleAbs).matched) return true; continue; }
      if (baselineSnapshot?.get(f.path)?.sha256 !== f.sha256) return true;
    }
    return false;
  });
}
export function verifyTextOnlyVisualConsultations(input: {
  cwd: string; roleId: string; artifacts: readonly ArtifactRecord[]; consultations?: readonly ConsultationRecord[];
  baselineSnapshot?: ReadonlyMap<string, SnapshotEntry> | null; explicitRelPaths?: ReadonlySet<string>;
  afterPaths?: readonly string[]; mandateScopeText?: string; summary?: string; verifiedFacts?: readonly VerifiedFact[]; scope?: VerificationScope;
}): void {
  const completedVision = (input.consultations ?? []).filter((c) => c.targetRole === "vision" && c.verdict === "ready");
  const changedVisual = input.artifacts.filter((a) => a.role !== "inspected" && VISUAL_ARTIFACT_EXT_RE.test(a.path));
  const changedVideos = changedVisual.filter((a) => VIDEO_ARTIFACT_EXT_RE.test(a.path)), changedImages = changedVisual.filter((a) => IMAGE_ARTIFACT_EXT_RE.test(a.path));
  const scopeText = input.mandateScopeText ?? "", hasVisualClaim = VISUAL_APPEARANCE_CLAIM_RE.test([input.summary ?? "", ...(input.verifiedFacts ?? []).map((f) => f.claim)].join("\n"));
  const isTechOnly = TECH_METADATA_ONLY_RE.test(scopeText) && !VISUAL_CREATION_OR_APPEARANCE_GOAL_RE.test(scopeText);
  const explicitSet = input.explicitRelPaths ?? new Set<string>(), explicitNonVisualOnly = explicitSet.size > 0 && [...explicitSet].every((p) => !VISUAL_ARTIFACT_EXT_RE.test(p));
  const requiredImages = changedImages.filter((img) => explicitSet.has(img.path) || Boolean(scopeText && (scopeText.includes(img.path) || scopeText.includes(path.basename(img.path)))) || (changedVideos.length === 0 && !explicitNonVisualOnly && (!isTechOnly || hasVisualClaim)));
  const visual = [...changedVideos, ...requiredImages], uncovered: string[] = [];
  for (const art of visual) {
    const abs = path.resolve(input.cwd, art.path), live = existsSync(abs) ? hashFileExactSync(abs) : null;
    if (!live) { uncovered.push(`${art.path} (missing on disk)`); continue; }
    const sha = live.sha256, isVid = VIDEO_ARTIFACT_EXT_RE.test(art.path);
    const covered = isVid ? isVideoCoveredByVision(input.cwd, abs, sha, completedVision, input.baselineSnapshot) : completedVision.some((c) => (c.inspectedFiles ?? []).some((f) => f.sha256 === sha));
    if (!covered) uncovered.push(`${art.path} (sha256=${sha.slice(0, 12)})`);
    else {
      const covering = completedVision.filter((c) => isVid ? isVideoCoveredByVision(input.cwd, abs, sha, [c], input.baselineSnapshot) : (c.inspectedFiles ?? []).some((f) => f.sha256 === sha));
      const allUncovered = covering.length > 0 && covering.every((c) => (c.uncoveredItems?.length ?? 0) > 0);
      const claimConfirmed = /(?:已确认|确认.*(?:最后一帧|尾帧|片尾|结尾)|(?:视觉|画面|渲染|视频|图像).{0,12}(?:验收通过|检查通过|无问题|正常|完好|无误|全部通过)|(?:全部|所有).{0,12}(?:已验证|已确认|通过|核验)|(?:confirmed|verified).*(?:final|last)\s+frame|all\s+frames\s+(?:verified|checked|ok)|visual(?:ly)?\s+(?:verified|confirmed|passed|clean))/i.test(input.summary ?? "");
      const disclosed = [...(input.scope?.unchecked ?? []), ...(input.scope?.environmentGaps ?? [])].length > 0 || Boolean(input.scope?.checks?.some((x) => x.status !== "passed"));
      if (allUncovered && claimConfirmed && !disclosed) uncovered.push(`${art.path} (vision reported uncovered: ${covering.at(-1)!.uncoveredItems!.join("; ")})`);
    }
  }
  if (uncovered.length > 0) throw new Error(`Role "${input.roleId}" is running on a text-only model (visionCapable=false) and visual deliverable(s) lack a completed "vision" consultation bound to their current content SHA-256 and verified sample provenance: ${uncovered.slice(0, 6).join(", ")}. Inspect the exact final version (or extracted frames from this version) via enhance_handoff(toTarget="vision", delegateNow=true, verdict="ready", artifactPaths=[...], summary="...") before final verdict="ready" (or submit verdict="blocked" / "needs_input").`);
  if (visual.length === 0 && hasVisualClaim) {
    const gapDisclosed = [...(input.scope?.unchecked ?? []), ...(input.scope?.environmentGaps ?? [])].some((t) => VISUAL_GAP_DISCLOSED_RE.test(t));
    const wsVisualPaths = (input.afterPaths ?? []).filter((p) => VISUAL_ARTIFACT_EXT_RE.test(p));
    const claimCorpus = [input.summary ?? "", ...(input.verifiedFacts ?? []).map((f) => f.claim), scopeText].join("\n");
    const targetsWorkspaceVisual = STRONG_VISUAL_INSPECT_RE.test(claimCorpus)
      || wsVisualPaths.some((vp) => claimCorpus.includes(vp) || claimCorpus.includes(path.basename(vp)));
    if (!gapDisclosed && wsVisualPaths.length > 0 && targetsWorkspaceVisual) {
      const hasBound = completedVision.some((c) => {
        const files = c.inspectedFiles ?? [];
        if (!files.some((f) => IMAGE_ARTIFACT_EXT_RE.test(f.path) || VIDEO_ARTIFACT_EXT_RE.test(f.path))) return false;
        return wsVisualPaths.some((vp) => {
          const abs = path.resolve(input.cwd, vp), h = hashFileExactSync(abs); if (!h) return false;
          return VIDEO_ARTIFACT_EXT_RE.test(vp)
            ? isVideoCoveredByVision(input.cwd, abs, h.sha256, [c], input.baselineSnapshot) || files.some((f) => { const s = IMAGE_ARTIFACT_EXT_RE.test(f.path) ? resolveInspectedSampleAbs(input.cwd, f) : null; return Boolean(s && verifySampleMatchesVideo(abs, h.sha256, s).matched); })
            : files.some((f) => f.sha256 === h.sha256);
        });
      });
      if (!hasBound) throw new Error(`Role "${input.roleId}" is running on a text-only model (visionCapable=false) and makes visual appearance claim(s) without a completed "vision" consultation bound to the workspace media. Delegate visual inspection to "vision" or disclose the visual limitation in verificationScope.environmentGaps.`);
    }
  }
}
export function evaluateCreativeMediaIntegrity(input: { cwd: string; verdict: HandoffVerdict; isConsultation?: boolean; mandateScopeText: string; baselineSnapshot?: ReadonlyMap<string, SnapshotEntry> | null; turnChangedSet: ReadonlySet<string>; deletedSet: ReadonlySet<string>; }): string[] {
  if (!input.baselineSnapshot || input.isConsultation) return [];
  const protect = hasOriginalMediaProtectionIntent(input.mandateScopeText), allowReplace = hasAffirmativeReplaceInPlaceIntent(input.mandateScopeText), baseCounts = new Map<string, number>();
  for (const p of input.baselineSnapshot.keys()) { const b = path.basename(p).toLowerCase(); baseCounts.set(b, (baseCounts.get(b) ?? 0) + 1); }
  const isExplicitDeleteAllowed = (rel: string): boolean => {
    const normRel = rel.replace(/^\.\//, "").replaceAll("\\", "/"), esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pat = (baseCounts.get(path.basename(normRel).toLowerCase()) ?? 0) === 1 ? `(?:(?<![A-Za-z0-9_./-])${esc(normRel)}|(?<![A-Za-z0-9_./-])${esc(path.basename(normRel))})(?![A-Za-z0-9_./-])` : `(?<![A-Za-z0-9_./-])${esc(normRel)}(?![A-Za-z0-9_./-])`;
    if (new RegExp(`(?:保留|不动|不删|不要删|不得(?:删|改)|勿删|\\bkeep\\b|\\bpreserve\\b|\\bdo\\s+not\\s+(?:delete|modify|touch)\\b)[^，,。；;\\n]{0,24}${pat}`, "i").test(input.mandateScopeText)) return false;
    return new RegExp(`(?:删除|移除|清理|删掉|delete|remove)[^，,。；;\\n]{0,48}${pat}|${pat}[^，,。；;\\n]{0,32}(?:不存在|已删除|does\\s+not\\s+exist)`, "i").test(input.mandateScopeText);
  };
  const overwritten = [...input.turnChangedSet].sort().filter((p) => input.baselineSnapshot!.has(p) && CREATIVE_MEDIA_EXT_RE.test(p));
  const deleted = [...input.deletedSet].sort().filter((p) => input.baselineSnapshot!.has(p) && CREATIVE_MEDIA_EXT_RE.test(p) && !isExplicitDeleteAllowed(p));
  if (!overwritten.length && !deleted.length) return [];
  const describe = (relPath: string, verb: "overwritten" | "deleted"): string => {
    const prev = input.baselineSnapshot!.get(relPath)!, bak = path.join(input.cwd, ".omp-enhance", "baselines", `${prev.sha256}${path.extname(relPath).toLowerCase()}`);
    const bakValid = existsSync(bak) && statSync(bak).isFile() && verifyArtifactDigest(bak, prev, { requireStrongHash: true }).ok;
    return `Creative media file "${relPath}" was ${verb} (original baselineSha256=${prev.sha256}${bakValid ? `; immutable baseline preserved at .omp-enhance/baselines/${path.basename(bak)}` : ""})`;
  };
  const issues = [...overwritten.map((p) => describe(p, "overwritten")), ...deleted.map((p) => describe(p, "deleted"))];
  if (protect && input.verdict === "ready") throw new Error(`Protected original media file(s) cannot be modified or deleted under this Mandate: ${issues.join("; ")}. Restore the original file and write a separately named candidate instead.`);
  return protect || !allowReplace ? issues.map((msg) => `${msg} without affirmative replace-in-place instruction; prefer preserving original deliverables and writing a separately named candidate for A/B comparison.`) : [];
}
interface ExpectedMediaSpec { durationSec?: number; exactDuration?: boolean; sampleRate?: number; channels?: number; fps?: number; width?: number; height?: number; requireAudio?: boolean; }
interface MeasuredMediaSpec { durationSec?: number; sampleRate?: number; channels?: number; fps?: number; width?: number; height?: number; hasAudio: boolean; }
function parseExpectedMediaSpecs(clause: string, isVideo: boolean): ExpectedMediaSpec | null {
  const spec: ExpectedMediaSpec = {};
  const dur = /(?<![0-9A-Za-z_])(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds|秒)(?![a-zA-Z0-9_])/i.exec(clause);
  if (dur && !/^(?:19|20)\d0s$/i.test(dur[0].trim())) { spec.durationSec = Number(dur[1]); spec.exactDuration = /exact|精确/i.test(clause); }
  const sr = /(\d+(?:\.\d+)?)\s*(k?hz)\b/i.exec(clause); if (sr) spec.sampleRate = Math.round(Number(sr[1]) * (sr[2]!.toLowerCase() === "khz" ? 1000 : 1));
  const ch = /(\d+)\s*(?:ch\b|channels?\b|声道)/i.exec(clause);
  if (ch) spec.channels = Number(ch[1]); else if (/\bstereo\b|双声道|立体声/i.test(clause)) spec.channels = 2; else if (/\bmono\b|单声道/i.test(clause)) spec.channels = 1;
  const fps = /(\d+(?:\.\d+)?)\s*fps\b/i.exec(clause); if (fps) spec.fps = Number(fps[1]);
  const res = /\b(\d{3,4})\s*[x×]\s*(\d{3,4})\b/.exec(clause);
  if (res) { spec.width = Number(res[1]); spec.height = Number(res[2]); } else if (/\b1080p\b/i.test(clause)) spec.height = 1080; else if (/\b720p\b/i.test(clause)) spec.height = 720;
  if (isVideo && /\b(?:with\s+audio|audio\s+track|sound\s+track)\b|含音轨|带音轨|有音轨|音轨/i.test(clause)) spec.requireAudio = true;
  return Object.keys(spec).length > 0 ? spec : null;
}
function inspectWavHeader(absPath: string, relPath: string, criterion: string): MeasuredMediaSpec {
  const fd = openSync(absPath, "r");
  try {
    const fileSize = fstatSync(fd).size;
    if (fileSize < 44) throw new Error(`Deliverable "${relPath}" is not a valid RIFF/WAVE file for "${criterion}".`);
    const head = Buffer.allocUnsafe(12);
    if (readSync(fd, head, 0, 12, 0) < 12 || head.toString("ascii", 0, 4) !== "RIFF" || head.toString("ascii", 8, 12) !== "WAVE") {
      throw new Error(`Deliverable "${relPath}" is not a valid RIFF/WAVE file for "${criterion}".`);
    }
    let channels: number | undefined, sampleRate: number | undefined, byteRate: number | undefined, dataSize: number | undefined, off = 12;
    const hdr = Buffer.allocUnsafe(24);
    while (off + 8 <= fileSize) {
      if (readSync(fd, hdr, 0, 8, off) < 8) break;
      const id = hdr.toString("ascii", 0, 4), size = hdr.readUInt32LE(4);
      if (id === "fmt " && off + 24 <= fileSize && readSync(fd, hdr, 8, 16, off + 8) === 16) {
        channels = hdr.readUInt16LE(10); sampleRate = hdr.readUInt32LE(12); byteRate = hdr.readUInt32LE(16);
      } else if (id === "data") {
        dataSize = Math.min(size, Math.max(0, fileSize - (off + 8)));
      }
      if (channels && sampleRate && byteRate && dataSize !== undefined) break;
      const step = 8 + size + (size % 2);
      if (step <= 0) break;
      off += step;
    }
    if (!channels || !sampleRate || !byteRate || dataSize === undefined) {
      throw new Error(`Deliverable "${relPath}" has incomplete WAV fmt/data chunks for "${criterion}".`);
    }
    return { durationSec: dataSize / byteRate, sampleRate, channels, hasAudio: true };
  } finally { closeSync(fd); }
}
const parseFraction = (raw: unknown): number | undefined => {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const [n, d] = raw.split("/").map(Number);
  return Number.isFinite(n) && Number.isFinite(d) && d! > 0 ? n! / d! : (Number.isFinite(n) && n! > 0 ? n : undefined);
};
function inspectViaFfprobe(absPath: string, relPath: string, criterion: string, scope?: VerificationScope): MeasuredMediaSpec | null {
  const res = spawnSync("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", absPath], { encoding: "utf8", timeout: 5000 });
  if ((res.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    if (scope?.environmentGaps?.some((g) => /ffprobe|media|video|audio|视频|音频|媒体/i.test(g))) return null;
    throw new Error(`Cannot verify media deliverable "${relPath}" for "${criterion}": ffprobe not installed (disclose in verificationScope.environmentGaps).`);
  }
  if (res.status !== 0) throw new Error(`Deliverable "${relPath}" failed ffprobe media check for "${criterion}": ${(res.stderr || res.stdout || "invalid stream").trim().slice(0, 160)}`);
  let parsed: { format?: { duration?: string }; streams?: Array<Record<string, unknown>> };
  try { parsed = JSON.parse(res.stdout || "{}"); } catch { throw new Error(`Invalid ffprobe JSON while checking "${relPath}".`); }
  const streams = parsed.streams ?? [], v = streams.find((s) => s.codec_type === "video"), a = streams.find((s) => s.codec_type === "audio");
  const rawDur = Number(parsed.format?.duration ?? v?.duration ?? a?.duration);
  return {
    ...(Number.isFinite(rawDur) && rawDur > 0 ? { durationSec: rawDur } : {}), ...(v && typeof v.width === "number" ? { width: v.width } : {}), ...(v && typeof v.height === "number" ? { height: v.height } : {}),
    ...(v ? { fps: parseFraction(v.avg_frame_rate) ?? parseFraction(v.r_frame_rate) } : {}), hasAudio: Boolean(a),
    ...(a && Number.isFinite(Number(a.sample_rate)) ? { sampleRate: Number(a.sample_rate) } : {}), ...(a && typeof a.channels === "number" ? { channels: a.channels } : {}),
  };
}
export function verifyMediaDeliverableSpec(absPath: string, relPath: string, clause: string, criterion: string, scope?: VerificationScope): void {
  const isWav = relPath.toLowerCase().endsWith(".wav"), expected = parseExpectedMediaSpecs(clause, /\.(?:mp4|mov|mkv|webm)$/i.test(relPath));
  if (!expected) return;
  const measured = isWav ? inspectWavHeader(absPath, relPath, criterion) : inspectViaFfprobe(absPath, relPath, criterion, scope);
  if (!measured) return;
  const errs: string[] = [];
  if (expected.durationSec !== undefined && (measured.durationSec === undefined || Math.abs(measured.durationSec - expected.durationSec) > (expected.exactDuration ? 0.08 : 0.6))) errs.push(`duration ${measured.durationSec?.toFixed(2) ?? "missing"}s != expected ${expected.durationSec}s`);
  if (expected.sampleRate !== undefined && measured.sampleRate !== expected.sampleRate) errs.push(`sampleRate ${measured.sampleRate ?? "missing"}Hz != expected ${expected.sampleRate}Hz`);
  if (expected.channels !== undefined && measured.channels !== expected.channels) errs.push(`channels ${measured.channels ?? "missing"} != expected ${expected.channels}`);
  if (expected.fps !== undefined && (measured.fps === undefined || Math.abs(measured.fps - expected.fps) > 0.5)) errs.push(`fps ${measured.fps?.toFixed(2) ?? "missing"} != expected ${expected.fps}`);
  if (expected.width !== undefined && measured.width !== expected.width) errs.push(`width ${measured.width ?? "missing"} != expected ${expected.width}`);
  if (expected.height !== undefined && measured.height !== expected.height) errs.push(`height ${measured.height ?? "missing"} != expected ${expected.height}`);
  if (expected.requireAudio && !measured.hasAudio) errs.push("missing required audio track");
  if (errs.length > 0) throw new Error(`Deliverable "${relPath}" failed media spec check for "${criterion}": ${errs.join("; ")}.`);
}
