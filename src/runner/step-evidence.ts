import { collectUpstreamDeliverables } from "../core/deliverable.ts";
import { shortHash } from "../core/loop-guard.ts";
import { isProtectedRepoRelPath } from "../core/paths.ts";
import type { RunState, StepState } from "../core/types.ts";
import { citedReportPaths } from "./reports.ts";
import { SMALL_EAGER_HASH_BYTES } from "./cow-manifest.ts";
import { captureWorkspaceFingerprint } from "./fs-diff.ts";

export const briefVersion = (run: RunState) => run.userBriefPath ?? shortHash(run.userBrief ?? "");

function digest(dir: string, file: string) {
  if (isProtectedRepoRelPath(file)) return;
  try { return captureWorkspaceFingerprint(dir, file, SMALL_EAGER_HASH_BYTES).sha256; }
  catch { return undefined; }
}
export function recordSource(step: StepState, dir: string, file: string) {
  const files = step.basis?.files;
  if (!files || step.mode === "write" || files.length >= 8 || isProtectedRepoRelPath(file) || files.some(f => f.path === file)) return;
  files.push({ path: file, sha256: digest(dir, file) });
}
export function sourceChanges(step: StepState, dir: string): string[] {
  const changes: string[] = [];
  for (const file of step.basis?.files ?? []) {
    const current = digest(dir, file.path);
    if (!current || !file.sha256) changes.push(`Version unknown: ${file.path}`);
    else if (current !== file.sha256) changes.push(`Source changed: ${file.path}`);
  }
  return changes;
}
export function changesSince(run: RunState, step: StepState, dir: string): string[] {
  const changes = sourceChanges(step, dir);
  if (step.basis && step.basis.brief !== briefVersion(run)) changes.unshift("New user input since this attempt. Compare with the original request and keep unaffected work.");
  return changes;
}
export function planContext(run: RunState) {
  return {
    reportPaths: citedReportPaths(run), runGoal: run.goal, runContext: run.context, runAcceptance: run.acceptance, runVerify: run.verify,
    userBrief: run.userBrief, userBriefPath: run.userBriefPath,
  };
}
export function upstreamEvidence(run: RunState, step: StepState, dir: string) {
  return collectUpstreamDeliverables(run, step, source => changesSince(run, source, dir));
}
