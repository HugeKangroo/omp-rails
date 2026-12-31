import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { extractControlPlaneSummary, extractSemanticSummarySection } from "../core/context-economy.ts";
import { collectAncestorDistances } from "../core/dag-graph.ts";
import { classifyDeliverableArtifacts, collectUpstreamDeliverables, extractReferencedReportPaths, isVisualArtifactExt, mergeStepArtifacts } from "../core/deliverable.ts";
import type { GovernanceHighlight } from "../core/doc-governance.ts";
import { hasSymlinkAncestor, normalizeRelPath, readOptionalText, readSortedDirEntries, resolveHostLocalRoot, resolveLocalUriPath, resolveSafeTargetRealpath,
  SAFE_RUN_ID_RE, safeLstat, safeRealpath, safeRemoveTree, toLocalRailUri, writeFileAtomic } from "../core/paths.ts";
import { shortHash } from "../core/tool-observation.ts";
import type { RunState, StepArtifacts, StepState } from "../core/types.ts";
import { resolveReadableArtifactPaths } from "./workspace-driver.ts";
export const STEP_UI_VERIFY_REL = ".omp-rails/ui-verify";
const MAX_STAGED_PREVIEWS = 16, MAX_STAGED_PREVIEW_BYTES = 32 * 1024 * 1024;
const MAX_SUMMARY_CHARS = 600, MAX_USER_BRIEF_FILE_CHARS = 1_200, MAX_INLINE_BRIEF_STATE_CHARS = 16_000, MAX_RETAINED_REPORT_DIRS = 6;
const SEMANTIC_SUMMARY_MAX_CHARS = 2_400, INLINE_SHORT_REPORT_CHARS = 1_200;
export const safeReportStem = (id: string): string => id.replace(/[^a-zA-Z0-9_-]/g, "_");
export const ensureRunLocalRoot = (run: RunState, hostCtx?: any): string =>
  (run.localArtifactsDir ??= resolveHostLocalRoot(hostCtx, run.cwd, run.sessionId));
export function writeLocalRailFile(
  run: RunState, relFile: string, content: string, action: string, dedupe = false, hostCtx?: any,
): { uri?: string; offloadError?: string } {
  if (!SAFE_RUN_ID_RE.test(run.runId)) return { offloadError: `runId "${run.runId}" 非法，无法${action}。` };
  let actualRel = normalizeRelPath(relFile).replace(/^\/+/, "");
  const dir = path.join(ensureRunLocalRoot(run, hostCtx), "rails", run.runId);
  let abs = path.join(dir, actualRel);
  try {
    if (dedupe && existsSync(abs) && readFileSync(abs, "utf8") !== content) {
      const ext = path.extname(actualRel);
      actualRel = `${actualRel.slice(0, actualRel.length - ext.length)}.${shortHash(content)}${ext}`;
      abs = path.join(dir, actualRel);
    }
    writeFileAtomic(abs, content);
    return { uri: toLocalRailUri(run.runId, actualRel) };
  } catch (err) {
    return { offloadError: `无法${action} (${abs}): ${err instanceof Error ? err.message : String(err)}` };
  }
}
export const readRunUserBrief = (run: Pick<RunState, "userBrief" | "userBriefPath" | "localArtifactsDir">): string =>
  (readOptionalText(run.userBriefPath, run.localArtifactsDir) ?? run.userBrief ?? "").trim();
export function buildRunGovernanceAuthInput(
  run: RunState, isProjectTrusted: boolean, steps: readonly StepState[], changedFiles: readonly string[],
  inspectRoot?: string, governance?: GovernanceHighlight,
) {
  const qa = steps.flatMap((s) => (s.decisionHistory ?? []).map((d) => `${d.question}\n${d.answer}`));
  return {
    cwd: run.cwd, configCwd: run.launchCwd, scopeDir: run.scopeDir, inspectRoot, changedFiles, isProjectTrusted, governance,
    planTexts: [readRunUserBrief(run), ...qa].filter(Boolean), authorizedProtectedPaths: run.authorizedProtectedPaths,
    writeStepTexts: steps.map((s) => [s.title, s.goal, s.instructions, ...(s.acceptance ?? [])].filter(Boolean).join("\n")),
  };
}
export function syncRunContract(run: RunState, hostCtx?: any): void {
  const sections = [`# Task Contract (${run.runId})`, `## Goal\n${run.goal}`];
  const addList = (title: string, items?: readonly string[]) => { if (items?.length) sections.push(`## ${title}\n- ${items.join("\n- ")}`); };
  if (run.context?.trim()) sections.push(`## Context & Constraints\n${run.context.trim()}`);
  addList("Acceptance Rubric", run.acceptance);
  addList("Automated Verification", run.verify);
  addList("Frozen Read-Only Paths", run.immutablePaths);
  const fullBrief = readRunUserBrief(run);
  if (fullBrief) sections.push(`## Verbatim User Brief\n${fullBrief}`);
  addList("Mid-Run Guidance", run.steps.flatMap((s) => s.steerNotes ?? []));
  addList("Confirmed Human Decisions", run.steps.flatMap((s) => (s.decisionHistory ?? []).map((d) => `[${s.id}] Q: ${d.question} -> A: ${d.answer}`)));
  if (run.replanCount) addList("Plan Steps", run.steps.map((s) => `${s.id} (${s.mode}${s.dependsOn.length ? `, dependsOn: ${s.dependsOn.join("/")}` : ""}): ${s.title}`));
  const res = writeLocalRailFile(run, "contract.md", sections.join("\n\n") + "\n", "写入任务契约", false, hostCtx);
  if (res.uri) run.contractUri = res.uri;
}
export function offloadDiffPatch(run: RunState, fileBase: string, diffPatch: string, hostCtx?: any): { diffPath?: string; offloadError?: string } {
  if (!diffPatch.trim()) return {};
  const res = writeLocalRailFile(run, `${fileBase}.diff`, diffPatch, "写入差异文件", false, hostCtx);
  return res.uri ? { diffPath: res.uri } : { offloadError: res.offloadError };
}
export function saveStepRepairDraft(run: RunState, step: StepState, text: string): { draftPath?: string; offloadError?: string } {
  const off = text.trim() ? offloadMarkdownReport(run, `${safeReportStem(step.id)}.draft`, text, 0, false) : {};
  return off.reportPath ? { draftPath: off.reportPath } : { offloadError: off.offloadError };
}
export function removeStepRepairDraft(draftPath?: string, localRoot?: string): void {
  const abs = resolveLocalUriPath(localRoot, draftPath);
  if (abs && existsSync(abs)) { try { rmSync(abs, { force: true }); } catch (err) { void err; } }
}
export function offloadMarkdownReport(
  run: RunState, fileBase: string, text: string, threshold = INLINE_SHORT_REPORT_CHARS, dedupe = false, hostCtx?: any,
): { reportPath?: string; offloadError?: string } {
  if (text.length <= threshold) return {};
  const res = writeLocalRailFile(run, `${fileBase}.md`, text, "写入完整报告", dedupe, hostCtx);
  return res.uri ? { reportPath: res.uri } : { offloadError: res.offloadError };
}
export function applyUserBrief(run: RunState, humanPrompts?: readonly string[], hostCtx?: any): void {
  const fresh = (humanPrompts ?? []).map((p) => p.trim()).filter(Boolean);
  if (!fresh.length) { if (!run.contractUri) syncRunContract(run, hostCtx); return; }
  const block = fresh.length === 1 ? fresh[0]! : fresh.map((p, i) => `[${i + 1}] ${p}`).join("\n\n");
  const prev = readRunUserBrief(run);
  const combined = prev ? `${prev}\n\n--- Follow-up user input ---\n${block}` : block;
  const off = offloadMarkdownReport(run, "_user-brief", combined, MAX_USER_BRIEF_FILE_CHARS, true, hostCtx);
  if (off.offloadError) throw new Error(off.offloadError);
  run.userBriefPath = off.reportPath;
  run.userBrief = combined.length <= MAX_INLINE_BRIEF_STATE_CHARS ? combined : undefined;
  syncRunContract(run, hostCtx);
}
export function offloadStepSummary(run: RunState, step: StepState, text: string): { summary: string; offloadError?: string } {
  const off = offloadMarkdownReport(run, safeReportStem(step.id), text, INLINE_SHORT_REPORT_CHARS, true);
  step.reportPath = off.reportPath;
  const semantic = extractSemanticSummarySection(text, { headingMaxChars: SEMANTIC_SUMMARY_MAX_CHARS, inlineMaxChars: INLINE_SHORT_REPORT_CHARS });
  const body = semantic.text || (off.reportPath ? `已产出完整报告（${text.trim().length} 字符，按需 read 完整报告文件查阅）。` : extractControlPlaneSummary(text, MAX_SUMMARY_CHARS));
  return off.reportPath ? { summary: `${body}\n[完整报告: ${off.reportPath}]` } : { summary: body, ...(off.offloadError ? { offloadError: off.offloadError } : {}) };
}
function collectStepSteerNotes(run: RunState, step?: Pick<StepState, "id" | "dependsOn" | "steerNotes">): string[] {
  if (!step) return [];
  const byId = new Map(run.steps.map((s) => [s.id, s]));
  const notes = new Set<string>();
  for (const [id] of [...collectAncestorDistances(step.dependsOn, byId)].sort((a, b) => b[1] - a[1])) for (const n of byId.get(id)?.steerNotes ?? []) notes.add(n);
  for (const n of (byId.get(step.id)?.steerNotes ?? step.steerNotes ?? [])) notes.add(n);
  return [...notes];
}
export function briefVersion(run: RunState, step?: Pick<StepState, "id" | "dependsOn" | "steerNotes">): string {
  const base = run.userBriefPath ?? shortHash(run.userBrief ?? ""), notes = collectStepSteerNotes(run, step);
  return notes.length ? `${base}::${shortHash(notes.join("\n"))}` : base;
}
export const changesSince = (run: RunState, step: StepState): string[] =>
  step.basisBrief && step.basisBrief !== briefVersion(run, step)
    ? ["New user input since this attempt. Compare with the original request and keep unaffected work."]
    : [];
export function planContext(run: RunState, step?: Pick<StepState, "id" | "dependsOn" | "steerNotes">) {
  const notes = collectStepSteerNotes(run, step);
  const base = { runGoal: run.goal, runContext: run.context, runAcceptance: run.acceptance, runVerify: run.verify, contractUri: run.contractUri, localArtifactsDir: run.localArtifactsDir };
  if (!notes.length) return { ...base, userBrief: run.userBrief, userBriefPath: run.userBriefPath };
  const orig = readRunUserBrief(run);
  return { ...base, userBrief: [orig, `--- Follow-up user input ---\n${notes.join("\n")}`].filter(Boolean).join("\n\n"), userBriefPath: undefined };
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
export function collectAndStageStepArtifacts(input: { run: RunState; stepId: string; workDir: string; verifyDir: string; changedFiles?: readonly string[]; reportText?: string; changedOnly?: boolean }): StepArtifacts | undefined {
  const { run } = input, stem = safeReportStem(input.stepId), canStage = SAFE_RUN_ID_RE.test(run.runId);
  const changed = input.changedFiles ?? [], reportText = input.reportText ?? "", stagedVisual: string[] = [];
  if (canStage) {
    const destRoot = path.join(ensureRunLocalRoot(run), "rails", run.runId, "ui-verify", stem);
    safeRemoveTree(destRoot);
    for (const src of collectStagedPreviewSources(input.workDir, input.verifyDir, new Set(changed), reportText)) {
      const dst = path.join(destRoot, src.destRel);
      try {
        mkdirSync(path.dirname(dst), { recursive: true });
        copyFileSync(src.srcAbs, dst, constants.COPYFILE_FICLONE);
        stagedVisual.push(toLocalRailUri(run.runId, path.posix.join("ui-verify", stem, src.destRel)));
      } catch (err) { void err; }
    }
  }
  return mergeStepArtifacts(classifyDeliverableArtifacts(input.verifyDir, changed, reportText, input.changedOnly === true), stagedVisual.length ? { visual: stagedVisual } : undefined);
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
function cleanupReportsPrune(rootAbs: string, runId: string, keep: boolean): void {
  if (!safeLstat(rootAbs)?.isDirectory()) return;
  if (!keep) { safeRemoveTree(path.join(rootAbs, runId)); return; }
  try {
    const dirs = readdirSync(rootAbs, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.isSymbolicLink() && SAFE_RUN_ID_RE.test(e.name))
      .map((e) => ({ name: e.name, mtimeMs: safeLstat(path.join(rootAbs, e.name))?.mtimeMs ?? 0 }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of dirs.slice(MAX_RETAINED_REPORT_DIRS)) safeRemoveTree(path.join(rootAbs, old.name));
  } catch (err) { void err; }
}
export function cleanupReports(prior: RunState, keepRecentCompleted = false): void {
  if (prior.localArtifactsDir) cleanupReportsPrune(path.join(prior.localArtifactsDir, "rails"), prior.runId, keepRecentCompleted && (prior.status === "completed" || prior.status === "applied"));
}
