import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { extractMarkdownToc } from "../core/deliverable.ts";
import { shortHash } from "../core/loop-guard.ts";
import { hasSymlinkAncestor, normalizeRelPath, pruneEmptyParents, SAFE_RUN_ID_RE, safeLstat, writeFileAtomic } from "../core/paths.ts";
import type { RunState, StepState } from "../core/types.ts";
import { captureWorkspaceFingerprint } from "./fs-diff.ts";

const REPORT_DIR = ".omp-rails/reports";
const REPORT_REFERENCE = /(?<![\w./-])(?:\.\/)?\.omp-rails\/reports\/[\w-]+\/[\w.-]+\.md(?![\w/-]|\.[\w-])/g;
const MAX_SUMMARY_CHARS = 600, MAX_USER_BRIEF_CHARS = 1_200;
export const trimSummary = (text: string): string => (text.length > MAX_SUMMARY_CHARS ? `${text.slice(0, MAX_SUMMARY_CHARS)}…` : text);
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
  const prev = run.userBriefPath ? readFileSync(run.userBriefPath, "utf8").trim() : run.userBrief?.trim();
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
  step.reportSha256 = off.reportPath ? createHash("sha256").update(text).digest("hex") : undefined;
  const summary = trimSummary(text);
  if (off.reportPath) return { summary: `${summary}\n[完整报告: ${off.reportPath}]` };
  return { summary, ...(off.offloadError ? { offloadError: off.offloadError } : {}) };
}

export function citedReportPaths(run: RunState) {
  return Object.entries(run.reportInputs ?? {}).map(([rel, hash]) => {
    if (!hash || rel.match(REPORT_REFERENCE)?.[0] !== rel || captureWorkspaceFingerprint(run.cwd, rel).sha256 !== hash) {
      throw new Error(`无法核对已完成报告的原件，请先检查引用或内容是否已变更。${rel}`);
    }
    return path.join(run.cwd, rel);
  });
}
export function retainReportInputs(prior: RunState, next: RunState, prompts?: readonly string[]): void {
  const completed = prior.status === "completed" || prior.status === "applied";
  const plan = [next.goal, next.context, prompts, next.acceptance,
    ...next.steps.flatMap(s => [s.goal, s.instructions, s.acceptance, s.handoff?.acceptance])];
  const text = plan.flat().join("\n").replaceAll("\\", "/").replaceAll(`${normalizeRelPath(prior.cwd)}/${REPORT_DIR}/`, `${REPORT_DIR}/`);
  for (const match of text.match(REPORT_REFERENCE) ?? []) {
    const rel = normalizeRelPath(match);
    if (prior.reportInputs?.[rel]) throw new Error(`该报告仅保留至本次复核结束，请先另存所需材料。${rel}`);
    if (!rel.startsWith(`${REPORT_DIR}/${prior.runId}/`)) continue;
    const step = prior.steps.find(s => s.reportPath === path.join(prior.cwd, rel) && s.status === "passed");
    if (!completed || !step?.reportSha256) throw new Error(`没有可复核的已完成报告。${rel}`);
    next.reportInputs ??= {};
    next.reportInputs[rel] = step.reportSha256;
  }
  citedReportPaths(next);
}
export function cleanupReports(prior: RunState, next?: RunState): void {
  const { cwd } = prior;
  const dir = `${REPORT_DIR}/${prior.runId}`;
  if (hasSymlinkAncestor(cwd, dir) || safeLstat(path.join(cwd, dir))?.isSymbolicLink()) return;
  if (next?.reportInputs) {
    for (const entry of readdirSync(path.join(cwd, dir))) {
      if (!next.reportInputs[`${dir}/${entry}`]) rmSync(path.join(cwd, dir, entry), { recursive: true, force: true });
    }
  } else rmSync(path.join(cwd, dir), { recursive: true, force: true });
  if (!next) return;
  for (const [rel, hash] of Object.entries(prior.reportInputs ?? {})) {
    if (rel.match(REPORT_REFERENCE)?.[0] !== rel || !hash || captureWorkspaceFingerprint(cwd, rel).sha256 !== hash) continue;
    rmSync(path.join(cwd, rel), { force: true });
    pruneEmptyParents(cwd, rel, REPORT_DIR);
  }
}
