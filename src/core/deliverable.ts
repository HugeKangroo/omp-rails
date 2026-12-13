import { existsSync } from "node:fs";
import path from "node:path";
import { normalizeRelPath, resolveSafeTargetRealpath } from "./paths.ts";
import type { StepArtifacts, StepDecisionRecord } from "./types.ts";

const VISUAL_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg", ".pdf"]);
const MEDIA_3D_EXTS = new Set([
  ".glb", ".gltf", ".obj", ".fbx", ".blend", ".stl", ".usd", ".usdz",
  ".mp4", ".mov", ".mkv", ".webm", ".avi", ".mp3", ".wav", ".flac", ".ogg",
  ".tscn", ".tres", ".unity", ".prefab", ".uasset", ".umap",
]);

const HEADING_RE = /^(#{1,3})\s+(.+?)(?:\s+#+)?\s*$/;
const OPEN_FENCE_RE = /^(`{3,}|~{3,})/;
const BACKTICK_PATH_RE = /`([^`\n]{2,220})`/g;
const MD_LINK_PATH_RE = /!?\[[^\]]*\]\(([^)\n]{2,220})\)/g;
const ALL_ARTIFACT_EXT_ALT = [...VISUAL_EXTS, ...MEDIA_3D_EXTS].map((e) => e.slice(1)).join("|");
const BARE_MEDIA_PATH_RE = new RegExp(
  `(?:^|[\\s([{"'])((?:\\.?\\.?\\/)?[a-zA-Z0-9_\\u4e00-\\u9fff./-]+\\.(?:${ALL_ARTIFACT_EXT_ALT}))(?=$|[\\s)\\]}"',;:!?])`,
  "gi",
);

export interface UpstreamDeliverable {
  id: string;
  title: string;
  summary: string;
  reportPath?: string;
  reportToc?: string[];
  artifacts?: StepArtifacts;
  unverified?: string[];
  decisionHistory?: StepDecisionRecord[];
}

export function extractMarkdownToc(text: string, maxEntries = 10): string[] {
  const lines = text.split(/\r?\n/);
  const raw: Array<{ line: number; level: number; title: string }> = [];
  let openFence: { ch: "`" | "~"; len: number } | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (openFence) {
      if ((openFence.ch === "`" ? /^`+$/ : /^~+$/).test(trimmed) && trimmed.length >= openFence.len) openFence = null;
      continue;
    }
    const fm = OPEN_FENCE_RE.exec(trimmed);
    if (fm) { openFence = { ch: fm[1]![0] as "`" | "~", len: fm[1]!.length }; continue; }
    const m = HEADING_RE.exec(trimmed);
    if (!m) continue;
    const title = m[2]!.replace(/\s+/g, " ").trim().slice(0, 72);
    if (title) raw.push({ line: i + 1, level: m[1]!.length, title });
  }
  if (raw.length === 0) return [];
  const totalLines = lines.length;
  const out: string[] = [];
  for (let i = 0; i < raw.length && out.length < maxEntries; i += 1) {
    const cur = raw[i]!;
    const endLine = i + 1 < raw.length ? Math.max(cur.line, raw[i + 1]!.line - 1) : totalLines;
    out.push(`L${cur.line}-L${endLine} ${"#".repeat(cur.level)} ${cur.title}`);
  }
  return out;
}

function cleanCandidatePath(raw: string, decodePercent = false): string {
  const trimmed = raw.trim().replace(/^["'<(]+|[>"'),.;:!?]+$/g, "");
  if (!trimmed || /^(?:https?|mailto|data|file|agent|local|skill|proc):/i.test(trimmed)) return "";
  let target = trimmed;
  if (decodePercent) { try { target = decodeURIComponent(trimmed); } catch { target = trimmed; } }
  return normalizeRelPath(target);
}

function extractMentionedPaths(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(BACKTICK_PATH_RE)) { const p = cleanCandidatePath(m[1]!); if (p && p.includes(".")) out.add(p); }
  for (const m of text.matchAll(MD_LINK_PATH_RE)) {
    const raw = m[1]!.trim();
    const linkTarget = /^<([^>\n]+)>$/.exec(raw)?.[1] ?? raw.replace(/\s+["'][^"']*["']\s*$/, "");
    const p = cleanCandidatePath(linkTarget, true);
    if (p && p.includes(".")) out.add(p);
  }
  for (const m of text.matchAll(BARE_MEDIA_PATH_RE)) { const p = cleanCandidatePath(m[1]!); if (p) out.add(p); }
  return [...out];
}

function classifyByExt(relPath: string): "visual" | "media3d" | null {
  const ext = path.posix.extname(relPath).toLowerCase();
  if (VISUAL_EXTS.has(ext)) return "visual";
  if (MEDIA_3D_EXTS.has(ext)) return "media3d";
  return null;
}

export function classifyDeliverableArtifacts(
  cwd: string,
  changedFiles: readonly string[],
  reportText?: string,
): StepArtifacts | undefined {
  const visual = new Set<string>();
  const media3d = new Set<string>();
  const add = (raw: string): void => {
    const norm = cleanCandidatePath(raw);
    if (!norm) return;
    const kind = classifyByExt(norm);
    if (!kind) return;
    const abs = path.isAbsolute(norm) ? norm : path.resolve(cwd, norm);
    const safe = resolveSafeTargetRealpath(cwd, abs);
    if (safe.escapesWorkspace || !safe.relPath) return;
    if (!existsSync(abs)) return;
    if (kind === "visual") visual.add(safe.relPath);
    else media3d.add(safe.relPath);
  };
  for (const f of changedFiles) add(f);
  if (reportText) for (const f of extractMentionedPaths(reportText)) add(f);
  if (visual.size === 0 && media3d.size === 0) return undefined;
  return {
    ...(visual.size > 0 ? { visual: [...visual].sort() } : {}),
    ...(media3d.size > 0 ? { media3d: [...media3d].sort() } : {}),
  };
}

export function formatArtifactManifestLines(artifacts?: StepArtifacts): string[] {
  if (!artifacts) return [];
  const lines: string[] = [];
  if (artifacts.visual?.length) lines.push(`Visual artifacts (inspect directly via \`read\`): ${artifacts.visual.join(", ")}`);
  if (artifacts.media3d?.length) lines.push(`3D/Media/Game binary artifacts: ${artifacts.media3d.join(", ")}`);
  return lines;
}

export function formatUpstreamDeliverable(u: UpstreamDeliverable): string {
  const lines = [`- [${u.id}] ${u.title}:\n${u.summary}`];
  if (u.reportToc?.length) lines.push(`  Outline (TOC): ${u.reportToc.join(" | ")}`);
  for (const artLine of formatArtifactManifestLines(u.artifacts)) lines.push(`  ${artLine}`);
  if (u.decisionHistory?.length) {
    const qa = u.decisionHistory.map((d) => `${d.question} -> ${d.answer}`).join("; ");
    lines.push(`  Confirmed human decisions: ${qa}`);
  }
  if (u.unverified?.length) lines.push(`  Unverified gaps from upstream review: ${u.unverified.join("; ")}`);
  if (u.reportPath) {
    lines.push(`  Full report: ${u.reportPath} (L1 above is an index; use \`read\` with line ranges from Outline whenever you need exact figures, details, or full context)`);
  }
  return lines.join("\n");
}
