import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { hashFileExactSync, type SnapshotEntry } from "../core/fs.ts";
import type { ArtifactRecord, ConsultationRecord, HandoffVerdict, VerificationScope } from "../core/types.ts";

export const MEDIA_DELIVERABLE_EXT_RE = /\.(?:wav|mp4|mov|mkv|webm|m4a|mp3|flac)$/i;
export const IMAGE_ARTIFACT_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|tiff?|ppm|pgm|svg)$/i;
export const VIDEO_ARTIFACT_EXT_RE = /\.(?:mp4|mov|mkv|webm|avi|m4v)$/i;
export const VISUAL_ARTIFACT_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|tiff?|ppm|pgm|mp4|mov|mkv|webm|avi|m4v|svg)$/i;
export const CREATIVE_MEDIA_EXT_RE = /\.(?:mp4|mov|mkv|webm|avi|m4v|wav|mp3|flac|aac|m4a|ogg|png|jpe?g|webp|ppm)$/i;

const PROTECT_ORIGINAL_RE = /(?:(?:不要|别|勿|不得|禁止|切勿|不能|不可|无需|避免)\s*(?:覆盖|覆写|替换|修改|改动|删除|删掉|破坏)|保留原(?:文件|片|版|视频|音频|图|始|件)|原(?:文件|片|版|始|件)[^，。；\n]{0,16}(?:保留|不动|不变|不要动|不得改|勿动)|\b(?:do\s+not|don['’]?t|never|must\s+not)\s+(?:overwrite|replace|modify|delete|remove)\b|\b(?:keep|preserve|retain)\s+(?:the\s+)?(?:original|existing|source)\b)/i;
const AFFIRMATIVE_REPLACE_RE = /(?<!不要|别|勿|不得|禁止|不能|不可|切勿|避免|不|do\s+not\s+|don't\s+|don’t\s+|never\s+)(?:原地(?:覆写|覆盖|替换)|直接(?:覆写|覆盖|替换)原|覆盖原文件|覆写原文件|替换原文件|\boverwrite\s+(?:in[\s-]?place|existing|original)\b|\breplace\s+in[\s-]?place\b)/i;
const MAX_PROTECTED_BACKUP_BYTES = 128 * 1024 * 1024;

export const hasOriginalMediaProtectionIntent = (text: string): boolean => PROTECT_ORIGINAL_RE.test(text);
export const hasAffirmativeReplaceInPlaceIntent = (text: string): boolean => !PROTECT_ORIGINAL_RE.test(text) && AFFIRMATIVE_REPLACE_RE.test(text);

export function backupProtectedMediaBaselines(
  cwd: string, scopeText: string, baseline: ReadonlyMap<string, SnapshotEntry> | null | undefined,
): void {
  if (!baseline || !hasOriginalMediaProtectionIntent(scopeText)) return;
  const dir = path.join(cwd, ".omp-enhance", "baselines");
  for (const [relPath, entry] of baseline) {
    if (!CREATIVE_MEDIA_EXT_RE.test(relPath) || entry.byteSize > MAX_PROTECTED_BACKUP_BYTES) continue;
    const src = path.resolve(cwd, relPath);
    if (!existsSync(src)) continue;
    try {
      const exact = entry.digestKind === "sha256" ? entry : hashFileExactSync(src);
      if (!exact) continue;
      mkdirSync(dir, { recursive: true });
      const dest = path.join(dir, `${exact.sha256}${path.extname(relPath).toLowerCase()}`);
      if (!existsSync(dest)) copyFileSync(src, dest);
    } catch {}
  }
}

export function verifyTextOnlyVisualConsultations(input: {
  cwd: string; roleId: string; artifacts: readonly ArtifactRecord[]; consultations?: readonly ConsultationRecord[];
}): void {
  const visual = input.artifacts.filter((a) => a.role !== "inspected" && VISUAL_ARTIFACT_EXT_RE.test(a.path));
  if (visual.length === 0) return;
  const completedVision = (input.consultations ?? []).filter((c) => c.targetRole === "vision" && c.verdict === "ready");
  const uncovered: string[] = [];
  for (const art of visual) {
    const abs = path.resolve(input.cwd, art.path);
    const live = existsSync(abs) ? hashFileExactSync(abs) : null;
    if (!live) { uncovered.push(`${art.path} (missing on disk)`); continue; }
    const sha = live.sha256;
    const isVideo = VIDEO_ARTIFACT_EXT_RE.test(art.path);
    const covered = completedVision.some((c) => {
      const files = c.inspectedFiles ?? [];
      if (!isVideo) return files.some((f) => f.sha256 === sha);
      const sawImage = files.some((f) => IMAGE_ARTIFACT_EXT_RE.test(f.path));
      const boundSource = (c.sourceArtifacts ?? []).some((s) => s.sha256 === sha) || files.some((f) => f.sha256 === sha);
      return sawImage && boundSource;
    });
    if (!covered) uncovered.push(`${art.path} (sha256=${sha.slice(0, 12)})`);
  }
  if (uncovered.length > 0) {
    throw new Error(
      `Role "${input.roleId}" is running on a text-only model (visionCapable=false) and visual deliverable(s) lack a completed "vision" consultation bound to their current content SHA-256: ${uncovered.slice(0, 6).join(", ")}. Inspect the exact final version (or extracted frames after rendering this version) via enhance_handoff(toTarget="vision", delegateNow=true, verdict="ready", artifactPaths=[...], summary="...") before final verdict="ready" (or submit verdict="blocked" / "needs_input").`,
    );
  }
}

export function evaluateCreativeMediaIntegrity(input: {
  cwd: string; verdict: HandoffVerdict; isConsultation?: boolean; mandateScopeText: string;
  baselineSnapshot?: ReadonlyMap<string, SnapshotEntry> | null;
  turnChangedSet: ReadonlySet<string>; deletedSet: ReadonlySet<string>;
}): string[] {
  if (!input.baselineSnapshot || input.isConsultation) return [];
  const protect = hasOriginalMediaProtectionIntent(input.mandateScopeText);
  const allowReplace = hasAffirmativeReplaceInPlaceIntent(input.mandateScopeText);
  const overwritten = [...input.turnChangedSet].sort().filter((p) => input.baselineSnapshot!.has(p) && CREATIVE_MEDIA_EXT_RE.test(p));
  const deleted = [...input.deletedSet].sort().filter((p) => input.baselineSnapshot!.has(p) && CREATIVE_MEDIA_EXT_RE.test(p));
  if (overwritten.length === 0 && deleted.length === 0) return [];
  const describe = (relPath: string, verb: "overwritten" | "deleted"): string => {
    const prev = input.baselineSnapshot!.get(relPath)!;
    const bak = path.join(input.cwd, ".omp-enhance", "baselines", `${prev.sha256}${path.extname(relPath).toLowerCase()}`);
    const bakNote = existsSync(bak) && statSync(bak).isFile() ? `; immutable baseline preserved at .omp-enhance/baselines/${path.basename(bak)}` : "";
    return `Creative media file "${relPath}" was ${verb} (original baselineSha256=${prev.sha256}${bakNote})`;
  };
  const issues = [...overwritten.map((p) => describe(p, "overwritten")), ...deleted.map((p) => describe(p, "deleted"))];
  if (protect && input.verdict === "ready") {
    throw new Error(`Protected original media file(s) cannot be modified or deleted under this Mandate: ${issues.join("; ")}. Restore the original file and write a separately named candidate instead.`);
  }
  if (protect || !allowReplace) {
    return issues.map((msg) => `${msg} without affirmative replace-in-place instruction; prefer preserving original deliverables and writing a separately named candidate for A/B comparison.`);
  }
  return [];
}

interface ExpectedMediaSpec {
  durationSec?: number; exactDuration?: boolean; sampleRate?: number; channels?: number;
  fps?: number; width?: number; height?: number; requireAudio?: boolean;
}
interface MeasuredMediaSpec {
  durationSec?: number; sampleRate?: number; channels?: number;
  fps?: number; width?: number; height?: number; hasAudio: boolean;
}

function parseExpectedMediaSpecs(clause: string, isVideo: boolean): ExpectedMediaSpec | null {
  const spec: ExpectedMediaSpec = {};
  const dur = /(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds|秒)(?![a-zA-Z])/i.exec(clause);
  if (dur) { spec.durationSec = Number(dur[1]); spec.exactDuration = /exact|精确/i.test(clause); }
  const sr = /(\d+(?:\.\d+)?)\s*(k?hz)\b/i.exec(clause);
  if (sr) spec.sampleRate = Math.round(Number(sr[1]) * (sr[2]!.toLowerCase() === "khz" ? 1000 : 1));
  const ch = /(\d+)\s*(?:ch\b|channels?\b|声道)/i.exec(clause);
  if (ch) spec.channels = Number(ch[1]);
  else if (/\bstereo\b|双声道|立体声/i.test(clause)) spec.channels = 2;
  else if (/\bmono\b|单声道/i.test(clause)) spec.channels = 1;
  const fps = /(\d+(?:\.\d+)?)\s*fps\b/i.exec(clause);
  if (fps) spec.fps = Number(fps[1]);
  const res = /\b(\d{3,4})\s*[x×]\s*(\d{3,4})\b/.exec(clause);
  if (res) { spec.width = Number(res[1]); spec.height = Number(res[2]); }
  else if (/\b1080p\b/i.test(clause)) spec.height = 1080;
  else if (/\b720p\b/i.test(clause)) spec.height = 720;
  if (isVideo && /\b(?:with\s+audio|audio\s+track|sound\s+track)\b|含音轨|带音轨|有音轨|音轨/i.test(clause)) spec.requireAudio = true;
  return Object.keys(spec).length > 0 ? spec : null;
}

function inspectWavHeader(absPath: string, relPath: string, criterion: string): MeasuredMediaSpec {
  const buf = readFileSync(absPath);
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error(`Deliverable "${relPath}" is not a valid RIFF/WAVE file for "${criterion}".`);
  }
  let channels: number | undefined, sampleRate: number | undefined, byteRate: number | undefined, dataSize: number | undefined, off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4), size = buf.readUInt32LE(off + 4);
    if (id === "fmt " && off + 24 <= buf.length) { channels = buf.readUInt16LE(off + 10); sampleRate = buf.readUInt32LE(off + 12); byteRate = buf.readUInt32LE(off + 16); }
    else if (id === "data") dataSize = Math.min(size, Math.max(0, buf.length - (off + 8)));
    off += 8 + size + (size % 2);
  }
  if (!channels || !sampleRate || !byteRate || dataSize === undefined) throw new Error(`Deliverable "${relPath}" has incomplete WAV fmt/data chunks for "${criterion}".`);
  return { durationSec: dataSize / byteRate, sampleRate, channels, hasAudio: true };
}

function parseFraction(raw: unknown): number | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const [n, d] = raw.split("/").map(Number);
  return Number.isFinite(n) && Number.isFinite(d) && d! > 0 ? n! / d! : (Number.isFinite(n) && n! > 0 ? n : undefined);
}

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
    ...(Number.isFinite(rawDur) && rawDur > 0 ? { durationSec: rawDur } : {}),
    ...(v && typeof v.width === "number" ? { width: v.width } : {}), ...(v && typeof v.height === "number" ? { height: v.height } : {}),
    ...(v ? { fps: parseFraction(v.avg_frame_rate) ?? parseFraction(v.r_frame_rate) } : {}), hasAudio: Boolean(a),
    ...(a && Number.isFinite(Number(a.sample_rate)) ? { sampleRate: Number(a.sample_rate) } : {}),
    ...(a && typeof a.channels === "number" ? { channels: a.channels } : {}),
  };
}

export function verifyMediaDeliverableSpec(absPath: string, relPath: string, clause: string, criterion: string, scope?: VerificationScope): void {
  const isWav = relPath.toLowerCase().endsWith(".wav"), isVideo = /\.(?:mp4|mov|mkv|webm)$/i.test(relPath);
  const expected = parseExpectedMediaSpecs(clause, isVideo);
  if (!expected) return;
  const measured = isWav ? inspectWavHeader(absPath, relPath, criterion) : inspectViaFfprobe(absPath, relPath, criterion, scope);
  if (!measured) return;
  const errs: string[] = [];
  if (expected.durationSec !== undefined && (measured.durationSec === undefined || Math.abs(measured.durationSec - expected.durationSec) > (expected.exactDuration ? 0.08 : 0.6))) {
    errs.push(`duration ${measured.durationSec?.toFixed(2) ?? "missing"}s != expected ${expected.durationSec}s`);
  }
  if (expected.sampleRate !== undefined && measured.sampleRate !== expected.sampleRate) errs.push(`sampleRate ${measured.sampleRate ?? "missing"}Hz != expected ${expected.sampleRate}Hz`);
  if (expected.channels !== undefined && measured.channels !== expected.channels) errs.push(`channels ${measured.channels ?? "missing"} != expected ${expected.channels}`);
  if (expected.fps !== undefined && (measured.fps === undefined || Math.abs(measured.fps - expected.fps) > 0.5)) errs.push(`fps ${measured.fps?.toFixed(2) ?? "missing"} != expected ${expected.fps}`);
  if (expected.width !== undefined && measured.width !== expected.width) errs.push(`width ${measured.width ?? "missing"} != expected ${expected.width}`);
  if (expected.height !== undefined && measured.height !== expected.height) errs.push(`height ${measured.height ?? "missing"} != expected ${expected.height}`);
  if (expected.requireAudio && !measured.hasAudio) errs.push("missing required audio track");
  if (errs.length > 0) throw new Error(`Deliverable "${relPath}" failed media spec check for "${criterion}": ${errs.join("; ")}.`);
}
