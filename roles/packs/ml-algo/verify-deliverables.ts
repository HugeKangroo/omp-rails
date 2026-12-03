#!/usr/bin/env bun
import path from "node:path";
import { snapshotWorkspace } from "../../../src/core/fs.ts";
import { verifyAlgoDeliverables } from "../../../src/flow/algo-evidence.ts";

const cwd = path.resolve(process.argv[2] ?? process.cwd());
const snap = snapshotWorkspace(cwd);
const paths = [...snap.keys()];

try {
  verifyAlgoDeliverables({
    roleId: "algo",
    resolvedCwd: cwd,
    after: snap,
    afterPaths: paths,
    hasBaselineSnapshot: false,
    turnChangedSet: new Set(paths),
    mandateMetricsSet: new Set(paths),
    explicitRelPaths: new Set(paths),
  });
  console.log(JSON.stringify({ ok: true, cwd, verifiedFiles: paths.length }));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
