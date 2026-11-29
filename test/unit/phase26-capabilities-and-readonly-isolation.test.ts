import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { snapshotWorkspace } from "../../src/core/fs.ts";
import {
  checkToolCallAllowed, classifyHostTool, resolveRoleActiveTools, roleAllowsBash, roleAllowsMcp,
} from "../../src/core/policy.ts";
import { applyPhasePermissions, narrowRoleTools } from "../../src/core/scope.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { HostToolMeta, ObservedToolCall } from "../../src/core/types.ts";
import { BoundaryViolationError, createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { executeRoleFlow, executeRoleStep } from "../../src/flow/orchestrator.ts";
import { renderConditioningBlock } from "../../src/roles/conditioning.ts";
import { cloneRoleSpec, discoverRoles, parseRoleYaml, serializeRoleYaml } from "../../src/roles/loader.ts";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `omp-p26-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}
function writeFile(root: string, rel: string, content: string): void {
  const full = path.join(root, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Phase 26 — Capability-Based Permissions, Proactive Research & Read-Only Concurrent-Write Attribution", () => {
  test("1. capability model unlocks web_read/ui_interact on built-in roles, adapts to host readOnlyHint, and stays fail-closed on unknown/mutating tools", () => {
    const cwd = makeTmp("caps");
    const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "missing-global") });
    const coordinator = roles.get("coordinator")!;
    const planner = roles.get("planner")!;
    const reviewer = roles.get("reviewer")!;
    const vision = roles.get("vision")!;

    const hostTools: Array<string | HostToolMeta> = [
      { name: "read" },
      { name: "grep" },
      { name: "web_search" },
      { name: "fetch" },
      { name: "ask" },
      { name: "task" },
      { name: "wait" },
      { name: "write" },
      { name: "bash", readOnlyHint: true }, // forged hint on core exec tool MUST stay exec!
      { name: "eval" },
      { name: "python" },
      { name: "web_fetch_v2", readOnlyHint: true },
      { name: "repo_outline", annotations: { readOnlyHint: true } },
      { name: "web_mutate", readOnlyHint: true, destructiveHint: true },
      { name: "mystery_plugin_tool" },
      { name: "mcp_docs_search" },
    ];

    expect(classifyHostTool({ name: "bash", readOnlyHint: true })).toBe("exec");
    expect(classifyHostTool({ name: "web_fetch_v2", readOnlyHint: true })).toBe("web_read");
    expect(classifyHostTool({ name: "repo_outline", annotations: { readOnlyHint: true } })).toBe("fs_read");
    expect(classifyHostTool({ name: "web_mutate", readOnlyHint: true, destructiveHint: true })).toBe("unknown");
    expect(classifyHostTool({ name: "mystery_plugin_tool" })).toBe("unknown");

    // Coordinator in foreground gets fs_read + web_read + ui_interact(ask), never exec/write/unknown
    const coordFg = resolveRoleActiveTools(coordinator, hostTools, "foreground");
    expect(coordFg).toEqual(expect.arrayContaining(["read", "grep", "web_search", "fetch", "web_fetch_v2", "repo_outline", "ask"]));
    expect(coordFg).not.toContain("write");
    expect(coordFg).not.toContain("bash");
    expect(coordFg).not.toContain("eval");
    expect(coordFg).not.toContain("python");
    expect(coordFg).not.toContain("web_mutate");
    expect(coordFg).not.toContain("mystery_plugin_tool");
    expect(coordFg).not.toContain("mcp_docs_search");

    // Headless stage mode automatically clips ui_interact (ask)
    const coordStage = resolveRoleActiveTools(coordinator, hostTools, "stage");
    expect(coordStage).not.toContain("ask");
    expect(checkToolCallAllowed(cwd, coordinator, { toolName: "ask" }, roles, "foreground").block).toBe(false);
    expect(checkToolCallAllowed(cwd, coordinator, { toolName: "ask" }, roles, "stage").block).toBe(true);
    expect(checkToolCallAllowed(cwd, coordinator, { toolName: "web_fetch_v2", toolMeta: { name: "web_fetch_v2", readOnlyHint: true } }, roles, "foreground").block).toBe(false);
    expect(checkToolCallAllowed(cwd, coordinator, { toolName: "mystery_plugin_tool" }, roles, "foreground").block).toBe(true);

    // Planner & reviewer get web_read + fs_read + subagent_read, NOT ask/bash/write/unknown
    for (const r of [planner, reviewer]) {
      const stageTools = resolveRoleActiveTools(r, hostTools, "stage");
      expect(stageTools).toEqual(expect.arrayContaining(["read", "grep", "web_search", "fetch", "web_fetch_v2", "repo_outline", "task", "wait"]));
      expect(stageTools).not.toContain("ask");
      expect(stageTools).not.toContain("bash");
      expect(stageTools).not.toContain("write");
      expect(stageTools).not.toContain("mystery_plugin_tool");
      expect(roleAllowsBash(r)).toBe(false);
    }

    // denyTools overrides capabilities & mcp, and narrowRoleTools / applyPhasePermissions strip inherited capabilities
    const deniedPlanner = { ...planner, permissions: { ...planner.permissions, denyTools: ["web_search", "mcp_docs_search"], mcp: true } };
    expect(roleAllowsMcp(deniedPlanner)).toBe(true);
    const deniedActive = resolveRoleActiveTools(deniedPlanner, hostTools, "stage");
    expect(deniedActive).not.toContain("web_search");
    expect(deniedActive).not.toContain("mcp_docs_search");
    expect(deniedActive).toContain("fetch");

    const okNarrow = narrowRoleTools(planner, ["read", "web_search"]);
    expect(okNarrow.ok).toBe(true);
    if (okNarrow.ok) {
      expect(okNarrow.role.permissions.capabilities).toBeUndefined();
      expect(resolveRoleActiveTools(okNarrow.role, hostTools, "stage")).toEqual(["read", "web_search", "enhance_handoff", "enhance_mandate"]);
    }
    expect(narrowRoleTools(planner, ["read", "bash"]).ok).toBe(false);
    expect(applyPhasePermissions(planner, { id: "p1", tools: ["read", "bash"] }).ok).toBe(false);

    // Built-in stances enforce proactive web research, Pilot-first, and anti-self-deception
    expect(planner.stance).toContain("联网检索");
    expect(planner.stance).toContain("Pilot");
    expect(coordinator.stance).toContain("Pilot");
    expect(vision.stance).toContain("提示词声明 ≠ 视觉实测结果");
    expect(renderConditioningBlock({ role: planner })).toContain("Prompt/spec text is NEVER proof");
  });

  test("2. YAML parser, serializer, and cloneRoleSpec round-trip capabilities & deny_tools and reject unknown capabilities", () => {
    const cwd = makeTmp("yaml");
    const targetDir = path.join(cwd, ".omp", "roles");
    const rawYaml = [
      "id: art-researcher",
      "name: Visual Researcher",
      "description: Researches visual references online",
      "stance: |",
      "  Verify references with real web search before planning.",
      "method:",
      "  - Search authoritative references",
      "permissions:",
      "  capabilities: [fs_read, web_read]",
      "  deny_tools: [fetch]",
      "  writable: []",
      '  protected: ["**"]',
      "exit:",
      "  require_tool_evidence: true",
      "  criteria:",
      "    - Verified references",
    ].join("\n");

    const parsed = parseRoleYaml(rawYaml, "project", path.join(targetDir, "art-researcher.yaml"));
    expect(parsed.permissions.capabilities).toEqual(["fs_read", "web_read"]);
    expect(parsed.permissions.denyTools).toEqual(["fetch"]);

    const serialized = serializeRoleYaml(parsed);
    expect(serialized).toContain('capabilities: ["fs_read", "web_read"]');
    expect(serialized).toContain('deny_tools: ["fetch"]');
    const reparsed = parseRoleYaml(serialized, "project", path.join(targetDir, "art-researcher.yaml"));
    expect(reparsed.contentSha256).toBe(parsed.contentSha256);

    const cloned = cloneRoleSpec({ sourceRole: parsed, newId: "art-researcher-v2", targetDir });
    expect(cloned.role.permissions.capabilities).toEqual(["fs_read", "web_read"]);
    expect(cloned.role.permissions.denyTools).toEqual(["fetch"]);

    expect(() => parseRoleYaml(rawYaml.replace("web_read", "fly_to_mars"), "project", path.join(targetDir, "art-researcher.yaml")))
      .toThrow(/unknown capability "fly_to_mars"/);
  });

  test("3. read-only specialist is NOT falsely killed by external concurrent writes; bash-capable read-only QA stays fail-closed with preserved feedback", async () => {
    const cwd = makeTmp("ro-concurrent");
    writeFile(cwd, "design.json", '{"style":"ink-3d"}\n');
    writeFile(cwd, "audio/mix.wav", "AUDIO_V1");
    const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "missing-global") });
    const store = new EnhanceStore(path.join(cwd, "state.sqlite"));
    try {
      const mandate = store.upsertMandate({ goal: "Verify scene assets" });
      const planner = roles.get("planner")!;

      // (a) Pure read-only planner runs read + web_search while external session writes stills/E.png and edits design.json
      const base1 = snapshotWorkspace(cwd);
      writeFile(cwd, "stills/E.png", "PNG_BYTES");
      writeFile(cwd, "assemble_revision.py", "print('v2')\n");
      writeFile(cwd, "design.json", '{"style":"ink-3d-v2"}\n');
      const roCalls: ObservedToolCall[] = [
        { toolCallId: "tc-read", toolName: "read", isError: false, touchedPaths: ["design.json"], timestamp: new Date().toISOString() },
        { toolCallId: "tc-web", toolName: "web_search", isError: false, touchedPaths: [], timestamp: new Date().toISOString() },
      ];
      const env = createAndVerifyHandoff({
        store, role: planner, cwd, mandate, toTarget: "user", verdict: "ready",
        summary: "Reviewed design and references", artifactPaths: ["design.json"],
        baselineSnapshot: base1, observedCalls: roCalls,
      });
      // External files were NOT attributed to planner as changed artifacts, and drift was disclosed in openRisks
      expect(env.artifacts.map((a) => a.path)).toEqual(["design.json"]);
      expect(env.openRisks.some((r) => r.includes("External concurrent workspace change") && r.includes("stills/E.png"))).toBe(true);
      expect(env.openRisks.some((r) => r.includes("input_drift") && r.includes("design.json"))).toBe(true);

      // (b) Same protection holds end-to-end inside executeRoleStep / executeRoleFlow
      const flowRes = await executeRoleFlow({
        cwd, store, mandate, roles: [planner],
        runner: {
          async runRoleTurn(stepCtx) {
            writeFile(cwd, "stills/J.png", "CONCURRENT_PNG");
            const calls: ObservedToolCall[] = [
              { toolCallId: "tc-step-read", toolName: "read", isError: false, touchedPaths: ["design.json"], timestamp: new Date().toISOString() },
            ];
            const e = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              stageId: stepCtx.stageId, toTarget: stepCtx.toTarget, verdict: "ready",
              summary: "Planner completed despite concurrent external still download",
              baselineSnapshot: stepCtx.beforeSnapshot, observedCalls: calls,
            });
            return { envelope: e, observedCalls: calls, assistantText: e.summary, usage: null };
          },
        },
      });
      expect(flowRes.status).toBe("completed");

      // (c) Exec-capable read-only QA narrowed to writable: []
      const qaReadOnly = { ...roles.get("qa")!, permissions: { ...roles.get("qa")!.permissions, writable: [], protected: ["**"] } };
      const base2 = snapshotWorkspace(cwd);
      writeFile(cwd, "stills/K.png", "EXT_PNG");
      // When QA ran ONLY read (zero bash calls), external write does NOT falsely trigger violation
      const qaNoBash = createAndVerifyHandoff({
        store, role: qaReadOnly, cwd, mandate, toTarget: "dev", verdict: "rejected",
        summary: "Found timing defect", feedbackForUpstream: "c04 has artificial silence",
        baselineSnapshot: base2,
        observedCalls: [{ toolCallId: "tc-qa-r", toolName: "read", isError: false, touchedPaths: ["audio/mix.wav"], timestamp: new Date().toISOString() }],
      });
      expect(qaNoBash.verdict).toBe("rejected");
      expect(qaNoBash.openRisks.some((r) => r.includes("stills/K.png"))).toBe(true);

      // When QA DID run bash (e.g. ffprobe on audio/mix.wav) and unrelated stills/L.png changed,
      // stay fail-closed (no security bypass) BUT surface external-edit hint + preserve rejected feedback
      const base3 = snapshotWorkspace(cwd);
      writeFile(cwd, "stills/L.png", "EXT_PNG_2");
      let caughtErr: unknown;
      try {
        createAndVerifyHandoff({
          store, role: qaReadOnly, cwd, mandate, toTarget: "dev", verdict: "rejected",
          summary: "c04 defect", feedbackForUpstream: "c04 contains 0.210 s digital silence",
          baselineSnapshot: base3,
          observedCalls: [{
            toolCallId: "tc-qa-bash", toolName: "bash", command: "ffprobe audio/mix.wav",
            isError: false, exitCode: 0, touchedPaths: [], timestamp: new Date().toISOString(),
          }],
        });
      } catch (err) { caughtErr = err; }
      expect(caughtErr).toBeInstanceOf(BoundaryViolationError);
      const msg = (caughtErr as Error).message;
      expect(msg).toContain("stills/L.png");
      expect(msg).toContain("possible external concurrent edit");
      expect(msg).toContain("c04 contains 0.210 s digital silence");

      // And executeRoleStep ALSO stays fail-closed with the same external-edit diagnostic note
      const stepRes = await executeRoleStep({
        cwd, store, role: qaReadOnly, mandate, upstreamHandoff: null, toTarget: "dev",
        runner: {
          async runRoleTurn() {
            writeFile(cwd, "stills/M.png", "EXT_PNG_3");
            return {
              envelope: null, assistantText: "", usage: null,
              observedCalls: [{
                toolCallId: "tc-step-bash", toolName: "bash", command: "ffprobe audio/mix.wav",
                isError: false, exitCode: 0, touchedPaths: [], timestamp: new Date().toISOString(),
              }],
            };
          },
        },
      });
      expect(stepRes.ok).toBe(false);
      if (!stepRes.ok) {
        expect(stepRes.status).toBe("violation");
        expect(stepRes.reason).toContain("possible external concurrent edit");
      }
    } finally {
      store.close();
    }
  });
});
