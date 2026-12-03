import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { extractExternalSourcesFromTool, verifyExternalEvidenceRef } from "../../src/core/external-sources.ts";
import { TurnTracker } from "../../src/core/policy.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { ArtifactRecord, ConsultationRecord } from "../../src/core/types.ts";
import { extractAcceptanceFileRefs } from "../../src/flow/handoff-coverage.ts";
import { evaluateCreativeMediaIntegrity, verifyTextOnlyVisualConsultations } from "../../src/flow/media-check.ts";
import { executeRoleStep } from "../../src/flow/orchestrator.ts";
import { captureConsultationSourceArtifacts } from "../../src/omp/session-pool.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

// All cases report actual results; file and database fixtures live under the temporary directory.
const cwd = mkdtempSync(path.join(tmpdir(), "enhance-phase32b-evidence-"));
function observe(run: () => unknown) {
  try { return { accepted: true, detail: run() ?? null }; }
  catch (e) { return { accepted: false, detail: String(e) }; }
}

function excludedDeliverables() {
  const file = "archive/old.csv";
  return ["未把", "不把"].map(negation => {
    const instruction = negation + " " + file + " 作为交付物报告";
    return { instruction, expectedRequired: [], ...extractAcceptanceFileRefs([instruction]) };
  });
}

async function sharedReadAttribution(target: "src/record.txt" | "README.md") {
  const root = mkdtempSync(path.join(cwd, "shared-"));
  const file = path.join(root, "src/record.txt");
  const external = "human revision\nline two\n";
  mkdirSync(path.join(root, "src"));
  writeFileSync(file, "original\n");
  writeFileSync(path.join(root, "README.md"), "info\n");
  const store = new EnhanceStore(path.join(root, ".omp-enhance/state.sqlite"));
  try {
    const qa = discoverRoles({ cwd: root, globalRolesDir: path.join(root, "no-roles") }).get("qa")!;
    const started = Promise.withResolvers<void>();
    const saved = Promise.withResolvers<void>();
    const command = "wc -l " + target;
    const run = executeRoleStep({
      cwd: root, store, role: qa, mandate: store.upsertMandate({ goal: "Count the lines." }),
      toTarget: "user", upstreamHandoff: null, runner: {
        async runRoleTurn() {
          const tracker = new TurnTracker();
          tracker.beginTurn(root, false);
          tracker.recordToolExecutionStart("bash", { command }, "count");
          started.resolve();
          await saved.promise;
          const output = execFileSync("wc", ["-l", target], { cwd: root, encoding: "utf8" });
          tracker.recordToolExecutionEnd(root, { toolName: "bash", toolCallId: "count", args: { command }, exitCode: 0, output });
          return { assistantText: "", envelope: null, usage: null, observedCalls: tracker.getObservedCalls() };
        },
      },
    });
    await started.promise;
    try { writeFileSync(file, external); } finally { saved.resolve(); }
    const result = await run;
    return { target, expected: external, actual: readFileSync(file, "utf8"), outcome: result.ok ? "ok" : result.status };
  } finally { store.close(); }
}

function mediaCleanup() {
  const paths = ["draft/hero.ppm", "master/hero.ppm", "master/original.ppm"];
  const baseline = new Map(paths.map(p => [p, { sha256: createHash("sha256").update(p).digest("hex"), byteSize: p.length }]));
  const generic = "保留原片；只允许删除 draft/hero.ppm。";
  const specific = "只允许删除 draft/hero.ppm，保留 master/hero.ppm 不动。";
  return [generic, specific].flatMap(instruction => paths.map(missing => ({
    instruction, missing, expectedAccept: missing === paths[0],
    ...observe(() => evaluateCreativeMediaIntegrity({
      cwd, verdict: "ready", mandateScopeText: instruction, baselineSnapshot: baseline,
      deletedSet: new Set([missing]), turnChangedSet: new Set(),
    })),
  })));
}

function clauseEvidence() {
  const url = "https://example.org/sample-format";
  const delivered = [
    ["correct", "Section 6.3 Initial count\nNew containers start with zero records."],
    ["otherSection", "Section 6.30 Output media\nA transport MAY use two channels."],
    ["crossReference", "1.1 Overview\nFor the initial count, see Section 6.3 later in this document."],
    ["tocOnly", "Contents\nSection 6.3 Initial count ........ page 143"],
    ["missing", "1.1 Overview\nEach container has an identifier."],
  ];
  return delivered.map(([id, fragment]) => {
    const sources = extractExternalSourcesFromTool({
      toolName: "read", args: { url, offset: 1, limit: 40 }, toolCallId: id!,
      accessedAt: new Date().toISOString(), details: { truncated: true, startLine: 1, endLine: 40, totalLines: 800 },
      rawText: "Showing lines 1-40 of 800\n" + fragment + "\n" + "x".repeat(1200),
    });
    return { id, fragment, expectedAccept: id === "correct", ...observe(() => {
      const v = verifyExternalEvidenceRef({
        rawRef: url + " Section 6.3", label: "Section 6.3 requires the initial count to be zero", basis: "verified_source",
        sources, validCallIds: [id!],
      });
      return v.isExternal ? v.thinWarning ?? "verified without warning" : "not external";
    }) };
  });
}

function timedVision() {
  const ffmpeg = (args: string[]) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", ...args], { cwd });
  const hash = (name: string) => createHash("sha256").update(readFileSync(path.join(cwd, name))).digest("hex");
  return [["red", "red"], ["red", "blue"], ["blue", "blue"]].map(([start, end]) => {
    const file = [start, end].join("-") + ".mp4";
    ffmpeg(["-f", "lavfi", "-i", "color=c=" + start + ":s=32x32:r=4:d=1", "-f", "lavfi", "-i",
      "color=c=" + end + ":s=32x32:r=4:d=1", "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0", "-c:v", "libx264", file]);
    // Both red-opening arms inspect an actual frame extracted from that final.
    // The all-blue arm offers the previous video's red frame as a negative control.
    const sample = start === "red" ? file + "-opening.ppm" : "red-blue.mp4-opening.ppm";
    if (start === "red") ffmpeg(["-i", file, "-frames:v", "1", sample]);
    const pixels = ffmpeg(["-sseof", "-0.25", "-i", file, "-frames:v", "1", "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
    if (pixels.length !== 3) throw new Error("Missing independent final-frame pixel");
    const art: ArtifactRecord = { path: file, sha256: hash(file), role: "changed", byteSize: readFileSync(path.join(cwd, file)).length };
    const review: ConsultationRecord = {
      verdict: "ready", targetRole: "vision", inspectedPaths: [sample],
      inspectedFiles: [{ path: sample, sha256: hash(sample) }],
      sourceArtifacts: captureConsultationSourceArtifacts(cwd, [art]), returnedAt: new Date().toISOString(),
      observations: ["样片为红色。"], uncoveredItems: ["未检查片尾。"],
    };
    return { file, sourceSha256: art.sha256, finalRgb: [...pixels], expectedFinalRed: end === "red",
      ...observe(() => verifyTextOnlyVisualConsultations({
        cwd, roleId: "dev", mandateScopeText: "片尾最后一帧必须是红色。", summary: "已确认最后一帧为红色。",
        artifacts: [art], consultations: [review],
      })) };
  });
}

try {
  const sharedRead = [await sharedReadAttribution("src/record.txt"), await sharedReadAttribution("README.md")];
  console.log(JSON.stringify({ sharedRead, excludedDeliverables: excludedDeliverables(), mediaCleanup: mediaCleanup(), clauses: clauseEvidence(), timedVision: timedVision() }, null, 2));
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
