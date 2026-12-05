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

// Preserve the original turn receipt. For delivery and critique, an inspected
// human resolution replaces the competing branch digests just like a new edit.
export function resolutionDelivery(env: HandoffEnvelope, resolution?: MergeConflict): HandoffEnvelope {
  if (!resolution) return env;
  return {
    ...env,
    artifacts: env.artifacts.map(a => a.role === "inspected" && resolution.conflicts.includes(a.path) ? { ...a, role: "changed" } : a),
  };
}
