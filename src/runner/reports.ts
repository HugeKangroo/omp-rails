import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { extractControlPlaneSummary } from "../core/context-economy.ts";
import { collectUpstreamDeliverables, extractMarkdownToc } from "../core/deliverable.ts";
import { hasSymlinkAncestor, SAFE_RUN_ID_RE, safeLstat, writeFileAtomic } from "../core/paths.ts";
import { shortHash } from "../core/tool-observation.ts";
import type { RunState, StepState } from "../core/types.ts";

const REPORT_DIR = ".omp-rails/reports";
const MAX_SUMMARY_CHARS = 600, MAX_USER_BRIEF_CHARS = 1_200, MAX_RETAINED_REPORT_DIRS = 6;
export const trimSummary = (text: string): string => extractControlPlaneSummary(text, MAX_SUMMARY_CHARS);

export function offloadPreviewPatch(cwd: string, runId: string, diffPatch: string): string | undefined {
  if (!diffPatch.trim() || !SAFE_RUN_ID_RE.test(runId)) return undefined;
  const abs = path.join(cwd, REPORT_DIR, runId, "_preview.diff");
  try {
    writeFileAtomic(abs, diffPatch);
    return abs;
  } catch { return undefined; }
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
  const off = offloadMarkdownReport(run.cwd, run.runId, "_user-brief", combined, MAX_USER_BRIEF_CHARS);
  if (off.offloadError) throw new Error(off.offloadError);
  run.userBriefPath = off.reportPath;
  run.userBrief = off.reportPath
    ? `${combined.slice(0, 600)}\n…(omitted ${combined.length - MAX_USER_BRIEF_CHARS} chars; read full verbatim file above)…\n${combined.slice(-600)}`
    : combined;
}

export function offloadStepSummary(run: RunState, step: StepState, text: string): { summary: string; offloadError?: string } {
  const off = offloadMarkdownReport(run.cwd, run.runId, step.id.replace(/[^a-zA-Z0-9_-]/g, "_"), text);
  step.reportPath = off.reportPath;
  step.reportToc = off.reportToc;
  const summary = trimSummary(text);
  if (off.reportPath) return { summary: `${summary}\n[完整报告: ${off.reportPath}]` };
  return { summary, ...(off.offloadError ? { offloadError: off.offloadError } : {}) };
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
