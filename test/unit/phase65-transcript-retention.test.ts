import { afterEach, expect, test } from "bun:test";
import { existsSync, linkSync, realpathSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { formatStageTranscriptPreview, listFlowTranscriptFiles, persistStageTranscript, pruneArchivedTranscriptDirs } from "../../src/core/transcript.ts";

const roots: string[] = [];
function project() {
  const cwd = mkdtempSync(path.join(tmpdir(), "omp-retention-"));
  roots.push(cwd);
  return cwd;
}
afterEach(() => { for (const cwd of roots.splice(0)) rmSync(cwd, { recursive: true, force: true }); });

function save(cwd: string, flowId: string, stageId = "s", maxRetainedFlows = 1) {
  return persistStageTranscript({
    projectCwd: cwd, flowId, stageId, maxRetainedFlows, execCwd: cwd, roleId: "dev", modelLabel: "fixture",
    startedAt: "2026-12-05", endedAt: "2026-12-05", verdict: "ready", messages: [], observedCalls: [], usage: null, assistantText: "done",
  });
}

test.each([".omp-enhance", ".omp-enhance/transcripts", ".omp-enhance/transcripts/f"])(
  "a redirected %s preserves adjacent project contents and rejects new transcripts", boundary => {
    const cwd = project(), other = project();
    mkdirSync(path.join(other, "unrelated"));
    const target = path.join(cwd, boundary);
    mkdirSync(path.dirname(target), { recursive: true });
    symlinkSync(other, target);
    expect(save(cwd, "f")).toBeNull();
    expect(pruneArchivedTranscriptDirs(cwd, "current", 1)).toBe(0);
    expect(readdirSync(other)).toEqual(["unrelated"]);
    expect(listFlowTranscriptFiles(cwd, "f")).toEqual([]);
  },
);

test("retention removes only registered, unmodified files, keeping unrelated contents and the newest flow", () => {
  const cwd = project();
  const original = path.join(cwd, save(cwd, "old")!);
  const foreign = path.join(path.dirname(original), "notes");
  writeFileSync(foreign, "keep");
  const root = path.dirname(path.dirname(original));
  mkdirSync(path.join(root, "user-folder"));
  expect(save(cwd, "new")).toBeTruthy();
  expect(existsSync(original)).toBe(false);
  expect(readFileSync(foreign, "utf8")).toBe("keep");
  expect(existsSync(path.join(root, "user-folder"))).toBe(true);
  expect(save(cwd, "new")).toBeTruthy();
  expect(save(cwd, "latest")).toBeTruthy();
  expect(existsSync(path.join(root, "new"))).toBe(false);
  expect(listFlowTranscriptFiles(cwd, "latest")).toHaveLength(1);
});

test.each(["modified", "hardlink", "replacement", "symlink"])("foreign %s survives write and retention", kind => {
  const cwd = project(), other = project();
  const file = path.join(cwd, save(cwd, "old")!);
  if (kind === "replacement") {
    renameSync(path.dirname(file), path.join(cwd, "retired"));
    mkdirSync(path.dirname(file));
    writeFileSync(file, "outside ownership");
  } else if (kind === "hardlink") {
    linkSync(file, path.join(other, "copy"));
  } else if (kind === "symlink") {
    rmSync(file);
    writeFileSync(path.join(other, "target"), "outside ownership");
    symlinkSync(path.join(other, "target"), file);
  } else writeFileSync(file, "outside ownership");
  const before = readFileSync(file, "utf8");
  expect(save(cwd, "old")).toBeNull();
  expect(save(cwd, "next")).toBeTruthy();
  expect(readFileSync(file, "utf8")).toBe(before);
});

test("dot and punctuation IDs stay inside the registry with distinct names", () => {
  const cwd = project();
  const paths = ["..", "a/b", "a_b"].map(id => save(cwd, id, ".", 3));
  expect(new Set(paths).size).toBe(3);
  for (const p of paths) expect(p?.split("/").slice(0, 2)).toEqual([".omp-enhance", "transcripts"]);
});

test("absolute transcript paths from either spelling of the project root identify the same stage", () => {
  const real = project(), alias = path.join(project(), "checkout");
  symlinkSync(real, alias);
  const rel = save(alias, "aliased")!;
  const content = formatStageTranscriptPreview(alias, path.join(alias, rel));
  expect(content.join(" ")).toContain("阶段 s");
  expect(formatStageTranscriptPreview(alias, path.join(realpathSync(real), rel))).toEqual(content);
});
