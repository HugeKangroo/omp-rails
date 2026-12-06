import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { detectDocDrift, loadProjectDocSyncRules, type DocSyncRule } from "../../src/core/doc-drift.ts";

const workspaces: string[] = [];
afterEach(() => { for (const cwd of workspaces.splice(0)) rmSync(cwd, { recursive: true, force: true }); });
function project() {
  const cwd = mkdtempSync(path.join(tmpdir(), "phase71-approval-"));
  workspaces.push(cwd);
  return cwd;
}
const when = ["src/public.ts"];
function hint(cwd: string, rules: DocSyncRule[]) { return detectDocDrift({ cwd, changedFiles: when, rules })!; }

test("approval follows overlapping concrete and glob targets in either rule order", () => {
  const cwd = project();
  const rules = [
    { when, docs: ["docs/v1/guide.md", "docs/*/faq.md"] },
    { when, docs: ["docs/*/guide.md"], requireApproval: true },
  ];
  for (const order of [rules, [...rules].reverse()]) {
    const { suggestedDocs, approvalRequiredDocs } = hint(cwd, order);
    expect(suggestedDocs).toEqual(["docs/*/faq.md"]);
    expect(approvalRequiredDocs).toContain("docs/*/guide.md");
  }
});

test("brace alternatives crossing directories are classified individually, including nested alternatives", () => {
  const cwd = project(), rule = { when, docs: ["docs/{draft/{intro.md,AGENTS.md},guide.md}"] };
  expect(hint(cwd, [rule])).toMatchObject({
    suggestedDocs: ["docs/draft/intro.md", "docs/guide.md"], approvalRequiredDocs: ["docs/draft/AGENTS.md"],
  });
  const onlyOrdinary = hint(cwd, [{ when, docs: ["docs/{draft/intro.md,guide.md}"] }]);
  expect(onlyOrdinary.approvalRequiredDocs).toEqual([]);
});

test("a wildcard alias to an approved document or an instruction inherits approval", () => {
  const cwd = project();
  for (const dir of ["v1", "policy"]) mkdirSync(path.join(cwd, "docs", dir), { recursive: true });
  writeFileSync(path.join(cwd, "docs/policy/style.md"), "style");
  writeFileSync(path.join(cwd, "docs/policy/AGENTS.md"), "instructions");
  symlinkSync("../policy/style.md", path.join(cwd, "docs/v1/guide.md"));
  symlinkSync("../policy/AGENTS.md", path.join(cwd, "docs/v1/notes.md"));
  const { suggestedDocs, approvalRequiredDocs } = hint(cwd, [
    { when, docs: ["docs/*/guide.md", "docs/*/notes.md", "docs/overview.md"] },
    { when, docs: ["docs/policy/style.md"], requireApproval: true },
  ]);
  expect(suggestedDocs).toEqual(["docs/overview.md"]);
  expect(approvalRequiredDocs).toContain("docs/*/notes.md");
  expect(approvalRequiredDocs).toContain("docs/policy/style.md");
});

test("instruction basenames stay protected when they are links to ordinary files", () => {
  const cwd = project();
  mkdirSync(path.join(cwd, "docs"));
  writeFileSync(path.join(cwd, "docs/context.md"), "context");
  symlinkSync("docs/context.md", path.join(cwd, "CLAUDE.md"));
  expect(hint(cwd, [{ when, docs: ["CLAUDE.md", "docs/context.md", "docs/help.md"] }])).toMatchObject({
    suggestedDocs: ["docs/help.md"], approvalRequiredDocs: ["CLAUDE.md", "docs/context.md"],
  });
});

test("instruction filenames require approval case-insensitively even when absent or symlinked", () => {
  const missing = project();
  expect(hint(missing, [{ when, docs: ["agents.md", "sub/Claude.md", "docs/a*.md", "docs/readme.md"] }])).toMatchObject({
    suggestedDocs: ["docs/readme.md"],
    approvalRequiredDocs: ["agents.md", "docs/a*.md", "sub/Claude.md"],
  });
  const linked = project();
  mkdirSync(path.join(linked, "docs"), { recursive: true });
  writeFileSync(path.join(linked, "agents.md"), "instructions");
  symlinkSync("../agents.md", path.join(linked, "docs/guide.md"));
  expect(hint(linked, [{ when, docs: ["docs/guide.md", "docs/help.md"] }])).toMatchObject({
    suggestedDocs: ["docs/help.md"],
    approvalRequiredDocs: ["docs/guide.md"],
  });
});

test("validate paths after brace expansion, and keep excessively complex targets proposal-only", () => {
  const cwd = project(), notes: string[] = [];
  const unsafe = { when, docs: ["docs/{.,draft}./guide.md"] };
  mkdirSync(path.join(cwd, ".omp"));
  writeFileSync(path.join(cwd, "README.md"), "# readme\n");
  writeFileSync(path.join(cwd, ".omp/plugin-overrides.json"), JSON.stringify({ settings: { "omp-enhance": { docSyncRules: [unsafe] } } }));
  expect(loadProjectDocSyncRules(cwd, true, message => notes.push(message))).toBeUndefined();
  expect(notes).toHaveLength(1);
  expect(detectDocDrift({ cwd, changedFiles: ["package.json"], isProjectTrusted: true })?.suggestedDocs).toEqual(["README.md"]);
  const broad = "docs/" + "{a,b}".repeat(10) + "/guide.md";
  expect(hint(cwd, [{ when, docs: [broad] }])).toMatchObject({ suggestedDocs: [], approvalRequiredDocs: [broad] });
});
