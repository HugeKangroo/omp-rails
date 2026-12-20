import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { extractControlPlaneSummary, extractSemanticSummarySection } from "../core/context-economy.ts";
import { collectUpstreamDeliverables, extractMarkdownToc } from "../core/deliverable.ts";
import { hasSymlinkAncestor, SAFE_RUN_ID_RE, safeLstat, writeFileAtomic } from "../core/paths.ts";
import { shortHash } from "../core/tool-observation.ts";
import type { RunState, StepState } from "../core/types.ts";

const REPORT_DIR = ".omp-rails/reports";
const MAX_SUMMARY_CHARS = 600, MAX_USER_BRIEF_FILE_CHARS = 1_200, MAX_INLINE_BRIEF_STATE_CHARS = 16_000, MAX_RETAINED_REPORT_DIRS = 6;
const SEMANTIC_SUMMARY_MAX_CHARS = 2_400, INLINE_SHORT_REPORT_CHARS = 1_200;
export const trimSummary = (text: string): string => extractControlPlaneSummary(text, MAX_SUMMARY_CHARS);

export function offloadPreviewPatch(cwd: string, runId: string, diffPatch: string): string | undefined {
  return offloadDiffPatch(cwd, runId, "_preview", diffPatch).diffPath;
}

export function offloadDiffPatch(
  cwd: string, runId: string, fileBase: string, diffPatch: string,
): { diffPath?: string; offloadError?: string } {
  if (!diffPatch.trim()) return {};
  if (!SAFE_RUN_ID_RE.test(runId)) return { offloadError: `runId "${runId}" 非法，无法写入差异文件。` };
  const abs = path.join(cwd, REPORT_DIR, runId, `${fileBase}.diff`);
  try {
    writeFileAtomic(abs, diffPatch);
    return { diffPath: abs };
  } catch (err) {
    return { offloadError: `无法写入差异文件 (${abs}): ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function saveStepRepairDraft(
  run: RunState, step: StepState, text: string,
): { draftPath?: string; draftToc?: string[]; offloadError?: string } {
  if (!text.trim()) return {};
  if (!SAFE_RUN_ID_RE.test(run.runId)) return { offloadError: `runId "${run.runId}" 非法，无法保存返工草稿。` };
  const safeBase = step.id.replace(/[^a-zA-Z0-9_-]/g, "_");
  const abs = path.join(run.cwd, REPORT_DIR, run.runId, `${safeBase}.draft.md`);
  try {
    writeFileAtomic(abs, text);
    const toc = extractMarkdownToc(text, Infinity);
    return { draftPath: abs, ...(toc.length > 0 ? { draftToc: toc } : {}) };
  } catch (err) {
    return { offloadError: `无法保存返工草稿 (${abs}): ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function removeStepRepairDraft(draftPath?: string): void {
  if (!draftPath || !existsSync(draftPath)) return;
  try { rmSync(draftPath, { force: true }); } catch (err) { void err; }
}

export function offloadMarkdownReport(
  cwd: string, runId: string, fileBase: string, text: string, threshold = MAX_SUMMARY_CHARS,
): { reportPath?: string; reportToc?: string[]; offloadError?: string } {
  if (text.length <= threshold) return {};
  if (!SAFE_RUN_ID_RE.test(runId)) return { offloadError: `runId "${runId}" 非法，无法写入完整报告。` };
  const dir = path.join(cwd, REPORT_DIR, runId);
  let abs = path.join(dir, `${fileBase}.md`);
  try {
    if (existsSync(abs) && readFileSync(abs, "utf8") !== text) abs = path.join(dir, `${fileBase}.${shortHash(text)}.md`);
    writeFileAtomic(abs, text);
    const toc = extractMarkdownToc(text);
    return { reportPath: abs, ...(toc.length > 0 ? { reportToc: toc } : {}) };
  } catch (err) { return { offloadError: `无法写入完整报告 (${abs}): ${err instanceof Error ? err.message : String(err)}` }; }
}

export function applyUserBrief(run: RunState, humanPrompts?: readonly string[]): void {
  const fresh = (humanPrompts ?? []).map((p) => p.trim()).filter(Boolean);
  if (fresh.length === 0) return;
  const block = fresh.length === 1 ? fresh[0]! : fresh.map((p, i) => `[${i + 1}] ${p}`).join("\n\n");
  const prev = run.userBriefPath && existsSync(run.userBriefPath) ? readFileSync(run.userBriefPath, "utf8").trim() : run.userBrief?.trim();
  const combined = prev ? `${prev}\n\n--- Follow-up user input ---\n${block}` : block;
  const off = offloadMarkdownReport(run.cwd, run.runId, "_user-brief", combined, MAX_USER_BRIEF_FILE_CHARS);
  if (off.offloadError) throw new Error(off.offloadError);
  run.userBriefPath = off.reportPath;
  run.userBrief = combined.length <= MAX_INLINE_BRIEF_STATE_CHARS ? combined : undefined;
}

export function offloadStepSummary(run: RunState, step: StepState, text: string): { summary: string; offloadError?: string } {
  const off = offloadMarkdownReport(run.cwd, run.runId, step.id.replace(/[^a-zA-Z0-9_-]/g, "_"), text);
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

export const briefVersion = (run: RunState): string => run.userBriefPath ?? shortHash(run.userBrief ?? "");

export function changesSince(run: RunState, step: StepState): string[] {
  if (step.basisBrief && step.basisBrief !== briefVersion(run)) {
    return ["New user input since this attempt. Compare with the original request and keep unaffected work."];
  }
  return [];
}

export function planContext(run: RunState) {
  return {
    runGoal: run.goal, runContext: run.context, runAcceptance: run.acceptance, runVerify: run.verify,
    userBrief: run.userBrief, userBriefPath: run.userBriefPath,
  };
}

export function upstreamEvidence(run: RunState, step: StepState) {
  return collectUpstreamDeliverables(run, step, (source) => changesSince(run, source));
}

export function cleanupReports(prior: RunState, keepRecentCompleted = false): void {
  const { cwd } = prior;
  const dirRel = `${REPORT_DIR}/${prior.runId}`;
  if (hasSymlinkAncestor(cwd, dirRel) || safeLstat(path.join(cwd, dirRel))?.isSymbolicLink()) return;
  if (!keepRecentCompleted || (prior.status !== "completed" && prior.status !== "applied")) {
    rmSync(path.join(cwd, dirRel), { recursive: true, force: true });
    return;
  }
  const rootAbs = path.join(cwd, REPORT_DIR);
  if (!safeLstat(rootAbs)?.isDirectory()) return;
  try {
    const dirs = readdirSync(rootAbs, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.isSymbolicLink() && SAFE_RUN_ID_RE.test(e.name))
      .map((e) => ({ name: e.name, mtimeMs: safeLstat(path.join(rootAbs, e.name))?.mtimeMs ?? 0 }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of dirs.slice(MAX_RETAINED_REPORT_DIRS)) {
      rmSync(path.join(rootAbs, old.name), { recursive: true, force: true });
    }
  } catch (err) { void err; }
}
