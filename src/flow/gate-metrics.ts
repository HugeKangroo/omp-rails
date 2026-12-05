import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { resolveSafeTargetRealpath } from "../core/fs.ts";
import { commandJson, numericMetrics } from "../core/json-metrics.ts";

export interface GateMetrics {
  metrics?: Record<string, number>;
  source?: string;
  document?: unknown;
  error?: string;
}

// A configured artifact is authoritative, including when malformed or missing.
// Without a file, a JSON stdout result is optional unless "-" explicitly requires it.
export function readGateMetrics(root: string, cwd: string, requested: string | undefined, stdout: string): GateMetrics {
  const source = requested && requested !== "-" ? requested : undefined;
  let doc: unknown;
  if (source) {
    const file = resolveSafeTargetRealpath(root, path.resolve(cwd, source));
    if (file.escapesWorkspace) return { error: `Metrics file escapes workspace: ${source}` };
    try {
      if (!statSync(file.resolvedPath).isFile()) return { error: `Not a metrics file: ${source}` };
      doc = JSON.parse(readFileSync(file.resolvedPath, "utf8"));
    } catch (error) {
      return { error: (error as NodeJS.ErrnoException).code === "ENOENT" ? `Missing metrics file ${source}` : `Invalid JSON in ${source}` };
    }
  } else doc = commandJson(stdout);
  const metrics = numericMetrics(doc);
  if (Object.keys(metrics).length) return { metrics, source, document: doc };
  return requested ? { error: `No finite numeric JSON metrics in ${source ?? "stdout"}` } : { document: doc };
}
