import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import "./phase60-host.ts";
import "./phase60-studio.ts";
import "./phase60-drawer.ts";
import "./phase60-git.ts";

test("Bun packs stable user docs and runtime assets but excludes local review, evidence and phase reports", () => {
  const root = path.resolve(import.meta.dir, "../.."), cwd = mkdtempSync(path.join(tmpdir(), "phase60-pack-"));
  const shipped = ["README.md", "src/entry.ts", "roles/worker.yaml", "skills/demo/SKILL.md",
    ...["architecture", "protocol-and-roles", "algo-workflow-and-report", "development"].map(name => `docs/${name}.md`)];
  const local = ["AGENTS.md", "docs/review-local.md", "docs/evidence/secret.zip", "docs/phase12-local.md", "docs/roadmap.md", "test/fixture.ts"];
  try {
    copyFileSync(path.join(root, "package.json"), path.join(cwd, "package.json"));
    for (const file of [...shipped, ...local]) {
      mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      writeFileSync(path.join(cwd, file), "fixture");
    }
    const output = execFileSync(process.execPath, ["pm", "pack", "--dry-run"], { cwd, encoding: "utf8" });
    const files = [...output.matchAll(/^packed\s+\S+\s+(.+)$/gm)].map(m => m[1]!.trim());
    expect(files.sort()).toEqual(["package.json", ...shipped].sort());
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
