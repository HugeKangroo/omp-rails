import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { extractControlPlaneSummary, extractSemanticSummarySection } from "../core/context-economy.ts";
import { collectAncestorDistances } from "../core/dag-graph.ts";
import {
  classifyDeliverableArtifacts, collectUpstreamDeliverables, extractMarkdownToc,
  extractReferencedReportPaths, isVisualArtifactExt, mergeStepArtifacts,
} from "../core/deliverable.ts";
import {
  hasSymlinkAncestor, normalizeRelPath, readOptionalText, readSortedDirEntries,
  resolveSafeTargetRealpath, SAFE_RUN_ID_RE, safeLstat, safeRealpath, safeRemoveTree, writeFileAtomic,
} from "../core/paths.ts";
import { shortHash } from "../core/tool-observation.ts";
import type { RunState, StepArtifacts, StepState } from "../core/types.ts";
import { resolveReadableArtifactPaths } from "./workspace-driver.ts";

const REPORT_DIR = ".omp-rails/reports";
export const STEP_UI_VERIFY_REL = ".omp-rails/ui-verify";
const MAX_STAGED_PREVIEWS = 16, MAX_STAGED_PREVIEW_BYTES = 32 * 1024 * 1024;
const MAX_SUMMARY_CHARS = 600, MAX_USER_BRIEF_FILE_CHARS = 1_200, MAX_INLINE_BRIEF_STATE_CHARS = 16_000, MAX_RETAINED_REPORT_DIRS = 6;
const SEMANTIC_SUMMARY_MAX_CHARS = 2_400, INLINE_SHORT_REPORT_CHARS = 1_200;
export const trimSummary = (text: string): string => extractControlPlaneSummary(text, MAX_SUMMARY_CHARS);
export const safeReportStem = (id: string): string => id.replace(/[^a-zA-Z0-9_-]/g, "_");

function writeReportFile(
  cwd: string, runId: string, relFile: string, content: string, action: string, dedupe = false,
): { path?: string; offloadError?: string } {
  if (!SAFE_RUN_ID_RE.test(runId)) return { offloadError: `runId "${runId}" 非法，无法${action}。` };
  const dir = path.join(cwd, REPORT_DIR, runId);
  let abs = path.join(dir, relFile);
  try {
    if (dedupe && existsSync(abs) && readFileSync(abs, "utf8") !== content) {
      const ext = path.extname(relFile), stem = relFile.slice(0, relFile.length - ext.length);
      abs = path.join(dir, `${stem}.${shortHash(content)}${ext}`);
    }
    writeFileAtomic(abs, content);
    return { path: abs };
  } catch (err) {
    return { offloadError: `无法${action} (${abs}): ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function offloadPreviewPatch(cwd: string, runId: string, diffPatch: string): string | undefined {
  return offloadDiffPatch(cwd, runId, "_preview", diffPatch).diffPath;
}

export function offloadDiffPatch(
  cwd: string, runId: string, fileBase: string, diffPatch: string,
): { diffPath?: string; offloadError?: string } {
  if (!diffPatch.trim()) return {};
  const res = writeReportFile(cwd, runId, `${fileBase}.diff`, diffPatch, "写入差异文件");
  return res.path ? { diffPath: res.path } : { offloadError: res.offloadError };
}

export function saveStepRepairDraft(
  run: RunState, step: StepState, text: string,
): { draftPath?: string; draftToc?: string[]; offloadError?: string } {
  if (!text.trim()) return {};
  const off = offloadMarkdownReport(run.cwd, run.runId, `${safeReportStem(step.id)}.draft`, text, 0, false, Infinity);
  if (!off.reportPath) return { offloadError: off.offloadError };
  return { draftPath: off.reportPath, ...(off.reportToc ? { draftToc: off.reportToc } : {}) };
}

export function removeStepRepairDraft(draftPath?: string): void {
  if (!draftPath || !existsSync(draftPath)) return;
  try { rmSync(draftPath, { force: true }); } catch (err) { void err; }
}

export function offloadMarkdownReport(
  cwd: string, runId: string, fileBase: string, text: string, threshold = MAX_SUMMARY_CHARS, dedupe = false, maxToc?: number,
): { reportPath?: string; reportToc?: string[]; offloadError?: string } {
  if (text.length <= threshold) return {};
  const res = writeReportFile(cwd, runId, `${fileBase}.md`, text, "写入完整报告", dedupe);
  if (!res.path) return { offloadError: res.offloadError };
  const toc = extractMarkdownToc(text, maxToc);
  return { reportPath: res.path, ...(toc.length > 0 ? { reportToc: toc } : {}) };
}

export function applyUserBrief(run: RunState, humanPrompts?: readonly string[]): void {
  const fresh = (humanPrompts ?? []).map((p) => p.trim()).filter(Boolean);
  if (fresh.length === 0) return;
  const block = fresh.length === 1 ? fresh[0]! : fresh.map((p, i) => `[${i + 1}] ${p}`).join("\n\n");
  const prev = run.userBriefPath && existsSync(run.userBriefPath) ? readFileSync(run.userBriefPath, "utf8").trim() : run.userBrief?.trim();
  const combined = prev ? `${prev}\n\n--- Follow-up user input ---\n${block}` : block;
  const off = offloadMarkdownReport(run.cwd, run.runId, "_user-brief", combined, MAX_USER_BRIEF_FILE_CHARS, true);
  if (off.offloadError) throw new Error(off.offloadError);
  run.userBriefPath = off.reportPath;
  run.userBrief = combined.length <= MAX_INLINE_BRIEF_STATE_CHARS ? combined : undefined;
}

export function offloadStepSummary(run: RunState, step: StepState, text: string): { summary: string; offloadError?: string } {
  const off = offloadMarkdownReport(run.cwd, run.runId, safeReportStem(step.id), text);
  step.reportPath = off.reportPath;
  step.reportToc = off.reportToc;
  const semantic = extractSemanticSummarySection(text, {
    headingMaxChars: SEMANTIC_SUMMARY_MAX_CHARS,
    inlineMaxChars: INLINE_SHORT_REPORT_CHARS,
  });
  const body = semantic.text
    || (off.reportPath ? `已产出完整报告（${text.trim().length} 字符，按需 read 完整报告文件查阅）。` : trimSummary(text));
  if (off.reportPath) return { summary: `${body}\n[完整报告: ${off.reportPath}]` };
  return { summary: body, ...(off.offloadError ? { offloadError: off.offloadError } : {}) };
}

function collectStepSteerNotes(run: RunState, step?: Pick<StepState, "id" | "dependsOn" | "steerNotes">): string[] {
  if (!step) return [];
  const byId = new Map(run.steps.map((s) => [s.id, s]));
  const dists = [...collectAncestorDistances(step.dependsOn, byId)].sort((a, b) => b[1] - a[1]);
  const notes = new Set<string>();
  for (const [id] of dists) for (const n of byId.get(id)?.steerNotes ?? []) notes.add(n);
  for (const n of (byId.get(step.id)?.steerNotes ?? step.steerNotes ?? [])) notes.add(n);
  return [...notes];
}
export function briefVersion(run: RunState, step?: Pick<StepState, "id" | "dependsOn" | "steerNotes">): string {
  const base = run.userBriefPath ?? shortHash(run.userBrief ?? "");
  const notes = collectStepSteerNotes(run, step);
  return notes.length ? `${base}::${shortHash(notes.join("\n"))}` : base;
}

export function changesSince(run: RunState, step: StepState): string[] {
  if (step.basisBrief && step.basisBrief !== briefVersion(run, step)) {
    return ["New user input since this attempt. Compare with the original request and keep unaffected work."];
  }
  return [];
}

export function planContext(run: RunState, step?: Pick<StepState, "id" | "dependsOn" | "steerNotes">) {
  const notes = collectStepSteerNotes(run, step);
  const base = { runGoal: run.goal, runContext: run.context, runAcceptance: run.acceptance, runVerify: run.verify };
  if (!notes.length) return { ...base, userBrief: run.userBrief, userBriefPath: run.userBriefPath };
  const orig = (run.userBrief ?? readOptionalText(run.userBriefPath) ?? "").trim();
  const userBrief = [orig, `--- Follow-up user input ---\n${notes.join("\n")}`].filter(Boolean).join("\n\n");
  return { ...base, userBrief, userBriefPath: undefined };
}

const isStageableFile = (abs: string): boolean => {
  const st = safeLstat(abs);
  return Boolean(st && st.isFile() && !st.isSymbolicLink() && st.size > 0 && st.size <= MAX_STAGED_PREVIEW_BYTES);
};
function walkUiVerifyPreviews(root: string, dir: string, relBase: string, depth: number, out: Array<{ srcAbs: string; destRel: string }>, seen: Set<string>): void {
  if (depth > 3 || out.length >= MAX_STAGED_PREVIEWS) return;
  for (const entry of readSortedDirEntries(dir)) {
    if (out.length >= MAX_STAGED_PREVIEWS || entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name), rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) { walkUiVerifyPreviews(root, full, rel, depth + 1, out, seen); continue; }
    if (!entry.isFile() || !isVisualArtifactExt(entry.name) || !isStageableFile(full)) continue;
    const real = safeRealpath(full);
    if (!seen.has(real)) { seen.add(real); out.push({ srcAbs: full, destRel: rel }); }
  }
}
function collectStagedPreviewSources(
  workDir: string, verifyDir: string, changedSet: ReadonlySet<string>, reportText: string,
): Array<{ srcAbs: string; destRel: string }> {
  const out: Array<{ srcAbs: string; destRel: string }> = [], seen = new Set<string>();
  const uiVerifyAbs = path.join(workDir, STEP_UI_VERIFY_REL);
  if (!hasSymlinkAncestor(workDir, STEP_UI_VERIFY_REL) && safeLstat(uiVerifyAbs)?.isDirectory()) {
    walkUiVerifyPreviews(uiVerifyAbs, uiVerifyAbs, "", 0, out, seen);
  }
  if (workDir === verifyDir || !reportText.trim() || out.length >= MAX_STAGED_PREVIEWS) return out;
  for (const rawRel of extractReferencedReportPaths(reportText)) {
    if (out.length >= MAX_STAGED_PREVIEWS) break;
    const rel = normalizeRelPath(rawRel);
    if (!isVisualArtifactExt(rel) || changedSet.has(rel) || rel.startsWith(".omp-rails/") || rel === ".git" || rel.startsWith(".git/")) continue;
    const safe = resolveSafeTargetRealpath(workDir, path.resolve(workDir, rel));
    if (safe.escapesWorkspace || !safe.relPath || changedSet.has(safe.relPath) || hasSymlinkAncestor(workDir, safe.relPath)) continue;
    if (safeLstat(path.join(verifyDir, safe.relPath))) continue;
    if (!isStageableFile(safe.resolvedPath) || seen.has(safe.resolvedPath)) continue;
    seen.add(safe.resolvedPath);
    out.push({ srcAbs: safe.resolvedPath, destRel: path.posix.join("cited", safe.relPath) });
  }
  return out;
}
export function collectAndStageStepArtifacts(input: {
  repoCwd: string; runId: string; stepId: string; workDir: string; verifyDir: string;
  changedFiles?: readonly string[]; reportText?: string; changedOnly?: boolean;
}): StepArtifacts | undefined {
  const uiVerifyRel = `${REPORT_DIR}/${input.runId}/ui-verify`, destRoot = path.join(input.repoCwd, uiVerifyRel, safeReportStem(input.stepId));
  const canStage = SAFE_RUN_ID_RE.test(input.runId) && !hasSymlinkAncestor(input.repoCwd, uiVerifyRel);
  if (canStage) safeRemoveTree(destRoot);
  const changed = input.changedFiles ?? [], reportText = input.reportText ?? "";
  const stagedVisual: string[] = [];
  if (canStage) {
    for (const src of collectStagedPreviewSources(input.workDir, input.verifyDir, new Set(changed), reportText)) {
      const dst = path.join(destRoot, src.destRel);
      try {
        mkdirSync(path.dirname(dst), { recursive: true });
        copyFileSync(src.srcAbs, dst, constants.COPYFILE_FICLONE);
        stagedVisual.push(safeRealpath(dst));
      } catch (err) { void err; }
    }
  }
  const base = classifyDeliverableArtifacts(input.verifyDir, changed, reportText, input.changedOnly === true);
  return mergeStepArtifacts(base, stagedVisual.length ? { visual: stagedVisual } : undefined);
}
export function upstreamEvidence(run: RunState, step: StepState) {
  const list = collectUpstreamDeliverables(run, step, (source) => changesSince(run, source));
  if (step.mode !== "read" || !run.baseCommit || run.status === "applied" || run.status === "completed") return list;
  const byId = new Map(run.steps.map((s) => [s.id, s]));
  return list.map((u) => {
    const source = byId.get(u.id);
    if (!source || !u.artifacts) return u;
    const visual = u.artifacts.visual?.length ? resolveReadableArtifactPaths(run, source, u.artifacts.visual) : undefined;
    const media3d = u.artifacts.media3d?.length ? resolveReadableArtifactPaths(run, source, u.artifacts.media3d) : undefined;
    return { ...u, artifacts: { ...(visual ? { visual } : {}), ...(media3d ? { media3d } : {}) } };
  });
}

export function cleanupReports(prior: RunState, keepRecentCompleted = false): void {
  const { cwd } = prior;
  const dirRel = `${REPORT_DIR}/${prior.runId}`;
  if (hasSymlinkAncestor(cwd, dirRel) || safeLstat(path.join(cwd, dirRel))?.isSymbolicLink()) return;
  if (!keepRecentCompleted || (prior.status !== "completed" && prior.status !== "applied")) {
    safeRemoveTree(path.join(cwd, dirRel));
    return;
  }
  const rootAbs = path.join(cwd, REPORT_DIR);
  if (!safeLstat(rootAbs)?.isDirectory()) return;
  try {
    const dirs = readdirSync(rootAbs, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.isSymbolicLink() && SAFE_RUN_ID_RE.test(e.name))
      .map((e) => ({ name: e.name, mtimeMs: safeLstat(path.join(rootAbs, e.name))?.mtimeMs ?? 0 }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of dirs.slice(MAX_RETAINED_REPORT_DIRS)) safeRemoveTree(path.join(rootAbs, old.name));
  } catch (err) { void err; }
}
