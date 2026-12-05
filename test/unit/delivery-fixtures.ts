import path from "node:path";
import { hashFileExactSync } from "../../src/core/fs.ts";
import type { ArtifactRecord } from "../../src/core/types.ts";

// Test writers that build receipts by hand must name the actual files they produced.
export function changedFiles(cwd: string, ...names: string[]): ArtifactRecord[] {
  return names.map((name) => {
    const digest = hashFileExactSync(path.join(cwd, name));
    if (!digest) throw new Error(`Missing fixture output ${name}`);
    return { path: name, role: "changed", ...digest };
  });
}
