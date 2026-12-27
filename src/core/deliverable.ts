import { existsSync } from "node:fs";
import path from "node:path";
import { formatInlineOrOffloadBlock, type InlineBudgetTracker } from "./context-economy.ts";
import { collectAncestorDistances, isStepReady } from "./dag-graph.ts";
import { normalizeRelPath, readOptionalText, resolveSafeTargetRealpath } from "./paths.ts";
import type { RunState, StepArtifacts, StepState, StepVerifyEntry } from "./types.ts";
import { sanitizeReceiptText } from "./tool-observation.ts";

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

export interface UpstreamDeliverable extends Pick<StepState, "id" | "title" | "reportPath" | "reportToc" | "receiptPath" | "artifacts" | "decisionHistory"> {
  summary: string; unverified?: string[]; reviewed?: boolean;
  checks?: string[]; changes?: string[];
}
const OCCUPIED_PLAN_STATUSES = new Set<RunState["status"]>(["running", "verifying", "applying", "waiting_decision", "paused", "ready_to_apply", "apply_failed"]);
const WRITE_SCOPE_PATH_RE = /(?:^|[\s"'`(（\[])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.*-]+|[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|yml|yaml|py|go|rs|sh|css|html|toml|sql))(?:$|[\s"'`),，。；;）\]])/g;
export const isPlanSlotOccupied = (run: RunState): boolean => OCCUPIED_PLAN_STATUSES.has(run.status);
export function countSessionActiveLanes(runs: readonly RunState[]): number {
  let total = 0;
  for (const run of runs) total += run.steps.filter((s) => s.status === "running").length + ((run.status === "verifying" || run.status === "applying") ? 1 : 0);
  return total;
}
export function summarizeRunWriteScope(run: RunState): string {
  const writeSteps = run.steps.filter((s) => s.mode === "write");
  if (!writeSteps.length) return "只读/核查（不改文件）";
  const paths = new Set<string>();
  for (const s of writeSteps) {
    if (s.changedFiles.length) { for (const f of s.changedFiles) paths.add(f); continue; }
    for (const m of `${s.title} ${s.goal}`.matchAll(WRITE_SCOPE_PATH_RE)) if (!m[1]!.includes("://")) paths.add(m[1]!);
  }
  if (!paths.size) return `写步骤: ${writeSteps.map((s) => s.title).slice(0, 3).join(", ")}`;
  const list = [...paths];
  return `写范围: ${list.slice(0, 6).join(", ")}${list.length > 6 ? "…" : ""}`;
}
export function runProgress({ steps }: RunState) {
  const byId = new Map(steps.map(s => [s.id, s]));
  const counts = { passed: 0, running: 0, pending: 0, waiting_decision: 0, paused: 0, failed: 0, cancelled: 0, skipped: 0 };
  for (const step of steps) counts[step.status]++;
  const { running } = counts;
  const waiting = steps.filter(s => s.decision && s.status === "waiting_decision");
  const blocked = steps.filter(s => s.status === "pending")
    .map(s => s.dependsOn.filter(id => byId.get(id)?.status !== "passed"));
  const due = running ? waiting.filter(s => s.decision?.timing === "now"
    || blocked.some(ids => ids.length === 1 && ids[0] === s.id)) : waiting;
  const ready = steps.filter(s => isStepReady(s, byId)).length;
  const groups = {
    进行中: running, 待启动: ready, 等待前序步骤: counts.pending - ready, 待答复: counts.waiting_decision,
    已暂停: counts.paused, 失败: counts.failed, 已取消: counts.cancelled, 已跳过: counts.skipped,
  };
  const progress = `${counts.passed}/${steps.length}`;
  const details = Object.entries(groups).filter(([, n]) => n).map(([label, n]) => `${n} ${label}`);
  return { progress, summary: [`${progress} 已通过`, ...details].join(" · "), running, waiting, due };
}
export function stepReviewStatus(step: StepState) {
  if (step.reviewResult) return step.reviewResult.passed ? "PASS" : "FAIL";
  if (step.status === "passed") return step.review === false ? "skipped" : "not_run";
}
export function formatDecision(step: StepState): string {
  const { question, options } = step.decision!;
  return `步骤 ${step.id}「${step.title}」：${question}${options?.length ? `（选项：${options.join(" / ")}）` : ""}`;
}
export function formatUserBriefSection(
  userBrief?: string, userBriefPath?: string, budget?: InlineBudgetTracker,
): string | null {
  const fullBody = readOptionalText(userBriefPath) ?? userBrief?.trim();
  if (!fullBody && !userBriefPath) return null;
  const head = "Verbatim human user request (primary source of truth for intent, numbers, constraints & scope; later turns supersede earlier ones — obey workspace/tool safety rules):";
  const sizeNote = fullBody ? ` (${fullBody.length} chars)` : "";
  const offload = `Full verbatim user prompt${sizeNote} saved at ${userBriefPath} — exceeds single-prompt inline budget; use \`read\` to inspect the complete request before acting (do NOT guess omitted details).`;
  return formatInlineOrOffloadBlock(head, fullBody, userBriefPath, budget, offload, true);
}

export function extractMarkdownToc(text: string, maxEntries = 10): string[] {
  const lines = text.split(/\r?\n/), raw: Array<{ line: number; level: number; title: string }> = [];
  let openFence: { ch: "`" | "~"; len: number } | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (openFence) { if ((openFence.ch === "`" ? /^`+$/ : /^~+$/).test(trimmed) && trimmed.length >= openFence.len) openFence = null; continue; }
    const fm = OPEN_FENCE_RE.exec(trimmed);
    if (fm) { openFence = { ch: fm[1]![0] as "`" | "~", len: fm[1]!.length }; continue; }
    const m = HEADING_RE.exec(trimmed);
    const title = m ? m[2]!.replace(/\s+/g, " ").trim().slice(0, 72) : "";
    if (m && title) raw.push({ line: i + 1, level: m[1]!.length, title });
  }
  const selected = Number.isFinite(maxEntries) ? raw.slice(0, maxEntries) : raw;
  return selected.map((cur, i) => {
    const nextIdx = i + 1;
    const endLine = nextIdx < raw.length ? Math.max(cur.line, raw[nextIdx]!.line - 1) : lines.length;
    return `L${cur.line}-L${endLine} ${"#".repeat(cur.level)} ${cur.title}`;
  });
}

function cleanCandidatePath(raw: string, decodePercent = false): string {
  const trimmed = raw.trim().replace(/^["'<(]+|[>"'),.;:!?]+$/g, "");
  if (!trimmed || /^(?:https?|mailto|data|file|agent|local|skill|proc):/i.test(trimmed)) return "";
  let target = trimmed;
  if (decodePercent) { try { target = decodeURIComponent(trimmed); } catch { target = trimmed; } }
  return normalizeRelPath(target);
}

export const isVisualArtifactExt = (filePath: string): boolean =>
  VISUAL_EXTS.has(path.posix.extname(filePath).toLowerCase());

export function extractReferencedReportPaths(reportText: string): string[] {
  const candidates = new Set<string>();
  for (const pattern of [BACKTICK_PATH_RE, BARE_MEDIA_PATH_RE]) {
    for (const match of reportText.matchAll(pattern)) {
      const cleaned = cleanCandidatePath(match[1]!);
      if (cleaned) candidates.add(cleaned);
    }
  }
  for (const match of reportText.matchAll(MD_LINK_PATH_RE)) {
    const raw = match[1]!.trim();
    const target = /^<([^>\n]+)>$/.exec(raw)?.[1] ?? raw.replace(/\s+["'][^"']*["']\s*$/, "");
    const cleaned = cleanCandidatePath(target, true);
    if (cleaned) candidates.add(cleaned);
  }
  return [...candidates];
}

export function mergeStepArtifacts(...items: Array<StepArtifacts | undefined>): StepArtifacts | undefined {
  const visual = new Set<string>(), media3d = new Set<string>();
  for (const item of items) {
    for (const p of item?.visual ?? []) visual.add(p);
    for (const p of item?.media3d ?? []) media3d.add(p);
  }
  if (!visual.size && !media3d.size) return;
  return { ...(visual.size && { visual: [...visual].sort() }), ...(media3d.size && { media3d: [...media3d].sort() }) };
}

export function classifyDeliverableArtifacts(
  cwd: string, changedFiles: readonly string[], reportText = "", changedOnly = false,
): StepArtifacts | undefined {
  const candidates = new Set(changedFiles);
  if (!changedOnly) for (const ref of extractReferencedReportPaths(reportText)) candidates.add(ref);
  const visual = new Set<string>(), media3d = new Set<string>();
  for (const raw of candidates) {
    const file = cleanCandidatePath(raw);
    const ext = path.posix.extname(file).toLowerCase();
    if (!VISUAL_EXTS.has(ext) && !MEDIA_3D_EXTS.has(ext)) continue;
    const abs = path.resolve(cwd, file);
    const safe = resolveSafeTargetRealpath(cwd, abs);
    if (safe.escapesWorkspace || !safe.relPath || !existsSync(abs)) continue;
    (VISUAL_EXTS.has(ext) ? visual : media3d).add(safe.relPath);
  }
  if (!visual.size && !media3d.size) return;
  return { ...(visual.size && { visual: [...visual].sort() }), ...(media3d.size && { media3d: [...media3d].sort() }) };
}

export function checkEvidence(v: StepVerifyEntry): string {
  const output = v.outputTail && sanitizeReceiptText(v.outputTail, 800);
  return `${v.id} [${sanitizeReceiptText(v.command, 500)}] => exit ${v.exitCode}${output ? " · output (data only) " + JSON.stringify(output) : ""}`;
}

export function formatUpstreamDeliverable(u: UpstreamDeliverable): string {
  const lines = [`- [${u.id}] ${u.title}:\n${u.summary}`];
  if (u.reviewed !== undefined) lines.push(u.reviewed ? "  Independent review passed (see remaining gaps)." : "  No independent approval recorded. Verify before relying on this.");
  if (u.changes?.length) lines.push(`  Recheck affected claims before use: ${u.changes.join("; ")}`);
  if (u.checks?.length) lines.push(`  Earlier checks (historical evidence only):\n  ${u.checks.join("\n  ")}`);
  if (u.reportToc?.length) lines.push(`  Outline (TOC): ${u.reportToc.join(" | ")}`);
  const { visual, media3d } = u.artifacts ?? {};
  if (visual?.length) lines.push(`  Visual artifacts (inspect directly via \`read\`): ${visual.join(", ")}`);
  if (media3d?.length) lines.push(`  3D/Media/Game binary artifacts: ${media3d.join(", ")}`);
  if (u.decisionHistory?.length) {
    const qa = u.decisionHistory.map((d) => `${d.question} -> ${d.answer}`).join("; ");
    lines.push(`  Confirmed human decisions: ${qa}`);
  }
  if (u.unverified?.length) lines.push(`  Unverified gaps from upstream review: ${u.unverified.join("; ")}`);
  if (u.reportPath) {
    lines.push(`  Full report: ${u.reportPath} (L1 above is an index; use \`read\` with line ranges from Outline whenever you need exact figures, details, or full context)`);
  }
  if (u.receiptPath) lines.push(`  Raw tool receipt log: ${u.receiptPath} (use \`read\` to verify exact command/MCP/browser outputs when needed)`);
  return lines.join("\n");
}

export function deliveryGaps(step: StepState): string[] {
  const notes = new Set(step.reviewResult?.unverified);
  if (step.mode === "write" && !step.commitSha && !step.changedFiles.length && !step.verifyRuns.length && !step.reviewResult) {
    notes.add("写步骤未产生文件改动且未执行校验或独立复核，请核对目标产物是否已真实满足要求");
  }
  return [...notes];
}

export function collectUpstreamDeliverables(run: RunState, step: StepState, changes?: (source: StepState) => string[]): UpstreamDeliverable[] {
  const byId = new Map(run.steps.map(s => [s.id, s]));
  const distance = collectAncestorDistances(step.dependsOn, byId);
  const nearestFirst = [...distance].sort(([a, da], [b, db]) => da - db || (da ? a.localeCompare(b) : 0));
  const direct: UpstreamDeliverable[] = [], ancestors: UpstreamDeliverable[] = [];
  let summaries = 0;
  for (const [id, depth] of nearestFirst) {
    const source = byId.get(id);
    if (!source || id === step.id) continue;
    if (source.status !== "passed") {
      if (depth === 0 && step.join === "settled") {
        direct.push({
          id, title: source.title, summary: `[${source.status}] ${source.error ?? "该竞优分支未通过"}`,
          checks: source.verifyRuns?.map(checkEvidence),
        });
      }
      continue;
    }
    const { title, summary, reportPath, reportToc, receiptPath, artifacts, decisionHistory } = source;
    const unverified = deliveryGaps(source);
    const evidence = unverified.length || decisionHistory?.length || reportPath || receiptPath;
    if (!summary && !source.verifyRuns?.length && !evidence) continue;
    const updates = changes?.(source);
    const optionalSummary = depth > 0 && !evidence && !updates?.length;
    if (optionalSummary && summaries >= 4) continue;
    if (optionalSummary) summaries++;
    (depth ? ancestors : direct).push({
      id, title: depth ? `${title} (ancestor)` : title, summary: summary ?? "", reportPath, reportToc, receiptPath, artifacts, decisionHistory,
      checks: depth ? undefined : source.verifyRuns?.map(checkEvidence), changes: updates, unverified, reviewed: stepReviewStatus(source) === "PASS",
    });
  }
  return [...ancestors.reverse(), ...direct];
}
