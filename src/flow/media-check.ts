import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { VerificationScope } from "../core/types.ts";

export const MEDIA_DELIVERABLE_EXT_RE = /\.(?:wav|mp4|mov|mkv|webm|m4a|mp3|flac)$/i;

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
