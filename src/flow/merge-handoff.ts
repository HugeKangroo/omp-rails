import { createHash } from "node:crypto";
import { normalizeRelPath } from "../core/fs.ts";
import type { ObservedToolCall } from "../core/types.ts";
import type { MergeConflict } from "../core/graph-types.ts";
import type { HandoffEnvelope } from "../core/types.ts";

export function assertResolutionCoverage(
  conflicts: readonly string[],
  env: Pick<HandoffEnvelope, "artifacts" | "deletedFiles">,
  declared?: ReadonlySet<string>,
) {
  const allowed = new Set(conflicts);
  const writes = [...env.artifacts.filter(a => a.role !== "inspected").map(a => a.path), ...(env.deletedFiles ?? [])];
  const outside = writes.filter(file => !allowed.has(file));
  if (outside.length) throw new Error(`Resolver reported changes outside the conflict set: ${outside.join(", ")}`);

  // A tool declaration alone cannot stand in for an actual digest or a verified deletion.
  const reported = new Set([...env.artifacts.map(a => a.path), ...(env.deletedFiles ?? [])]);
  const missing = conflicts.filter(file => !reported.has(file) || (declared && !declared.has(file)));
  if (missing.length) throw new Error(`Resolver must report every resolved file, including deletions. Missing: ${missing.join(", ")}`);
}

// The role may inspect a human fix without editing it. Require an observation
// from this turn of these exact bytes. Never infer a read from the final disk.
export function assertResolutionReads(
  conflicts: readonly string[], artifacts: HandoffEnvelope["artifacts"], calls: readonly ObservedToolCall[], stageId?: string,
) {
  for (const artifact of artifacts) {
    if (artifact.role !== "inspected" || !conflicts.includes(artifact.path)) continue;
    const observed = calls.some(call => {
      if (call.toolName !== "read" || call.isError || call.truncated || (call.executionOutcome && call.executionOutcome !== "ok")) return false;
      if ((call.stageId && call.stageId !== stageId) || (call.shownLineStart ?? 1) > 1 || (call.shownLineEnd ?? Infinity) < (call.totalLines ?? 0)) return false;
      if (call.touchedPaths.length !== 1 || normalizeRelPath(call.touchedPaths[0]!) !== artifact.path) return false;
      if (call.readDigests) return Object.entries(call.readDigests).some(([file, digest]) => normalizeRelPath(file) === artifact.path && digest === artifact.sha256);
      // Older runners return only the raw result. A partial snippet cannot attest a whole file.
      return call.outputSnippet !== undefined && createHash("sha256").update(call.outputSnippet).digest("hex") === artifact.sha256;
    });
    if (!observed) throw new Error("Resolver must read the current version of " + artifact.path + " in this stage before confirming a human fix.");
  }
}

// Preserve the original turn receipt. For delivery and critique, an inspected
// human resolution replaces the competing branch digests just like a new edit.
export function resolutionDelivery(env: HandoffEnvelope, resolution?: MergeConflict): HandoffEnvelope {
  if (!resolution) return env;
  return {
    ...env,
    artifacts: env.artifacts.map(a => a.role === "inspected" && resolution.conflicts.includes(a.path) ? { ...a, role: "changed" } : a),
  };
}
