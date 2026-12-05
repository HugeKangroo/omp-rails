import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { formatStageTranscriptPreview, listFlowTranscriptFiles } from "../../src/core/transcript.ts";
import ompEnhance from "../../src/entry.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { inspectFlowDiff, undoFlowChanges } from "../../src/flow/worktree.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "..", "..", "roles");

function initGitRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omp-wt-undo-"));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  spawnSync("git", ["config", "user.name", "Test"], { cwd: dir });
  spawnSync("git", ["config", "user.email", "test@local"], { cwd: dir });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    writeFileSync(abs, content, "utf8");
  }
  spawnSync("git", ["add", "."], { cwd: dir });
  spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

describe("Phase 2a: Specialist Transcript Persistence & Default Git Worktree Sandbox + Undo", () => {
  test("1. Persists full child session JSONL transcript in main project .omp-enhance/transcripts/ and exposes via /flow logs", async () => {
    const cwd = initGitRepo({ "app.txt": "v1\n", ".gitignore": ".omp-enhance/\n" });
    const globalDir = mkdtempSync(path.join(tmpdir(), "omp-g-"));
    const lockPath = path.join(globalDir, "omp-plugins.lock.json");
    writeFileSync(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));

    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    const messages: string[] = [];
    const pi: any = {
      cwd,
      on() {},
      registerMessageRenderer() {},
      registerTool(spec: any) { tools.set(spec.name, spec); },
      registerCommand(name: string, spec: any) { commands.set(name, spec); },
      getAllTools: () => ["read", "write", "edit", "grep", "bash"],
      sendMessage(msg: any) { messages.push(String(msg?.content ?? "")); return true; },
      pi: {
        settings: {},
        SessionManager: { inMemory: () => ({}) },
        createAgentSession: async (cfg: any) => {
          const handoffTool = cfg.customTools.find((t: any) => t.name === "enhance_handoff");
          const sessionMsgs: any[] = [];
          const session = {
            messages: sessionMsgs,
            getLastAssistantText: () => "Updated app.txt to v2 in isolated sandbox.",
            prompt: async (promptText: string) => {
              sessionMsgs.push({ role: "user", content: promptText });
              // While running inside sandbox, main cwd MUST still be untouched ("v1\n")!
              expect(readFileSync(path.join(cwd, "app.txt"), "utf8")).toBe("v1\n");
              expect(path.resolve(cfg.cwd)).not.toBe(path.resolve(cwd));
              writeFileSync(path.join(cfg.cwd, "app.txt"), "v2-from-sandbox\n", "utf8");
              sessionMsgs.push({
                role: "assistant",
                content: [
                  { type: "text", text: "Modifying app.txt cleanly." },
                  { type: "toolCall", id: "tc-ho", name: "enhance_handoff", arguments: { verdict: "ready", summary: "Updated app.txt" } },
                ],
              });
              await handoffTool.execute("tc-ho", {
                verdict: "ready",
                summary: "Updated app.txt to v2",
                artifactPaths: ["app.txt"],
              });
            },
            abort: async () => {},
            dispose: async () => {},
          };
          return { session };
        },
      },
    };
    const ctx = { cwd, hasUI: false, isProjectTrusted: () => true };
    ompEnhance(pi, { globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, pluginLockPath: lockPath });

    try {
      const resRaw = await tools.get("enhance_flow_start")!.execute("c-start", {
        roles: ["worker"],
        goal: "Update app.txt to v2",
        wait: true,
      }, undefined, undefined, ctx);
      const res = JSON.parse(resRaw.content[0].text);
      expect(res.status).toBe("completed");
      // Auto-applied cleanly to main workspace!
      expect(readFileSync(path.join(cwd, "app.txt"), "utf8")).toBe("v2-from-sandbox\n");

      // Transcript JSONL persisted in main project (survived sandbox cleanup!)
      const transcripts = listFlowTranscriptFiles(cwd, res.flowId);
      expect(transcripts.length).toBe(1);
      expect(existsSync(path.join(cwd, transcripts[0]!))).toBe(true);
      expect(res.finalEnvelope.transcriptPath).toBe(transcripts[0]);

      const preview = formatStageTranscriptPreview(cwd, transcripts[0]!);
      expect(preview.join("\n")).toContain("Modifying app.txt cleanly.");

      // /flow logs outputs specialist transcript
      messages.length = 0;
      await commands.get("flow")!.handler(`logs ${res.flowId}`, ctx);
      expect(messages.at(-1)).toContain("Modifying app.txt cleanly.");

      // /flow diff inspects landed changes
      messages.length = 0;
      await commands.get("flow")!.handler(`diff ${res.flowId}`, ctx);
      expect(messages.at(-1)).toContain("+v2-from-sandbox");

      // Without an affirmative UI decision the registered command must leave both the file and receipt intact.
      for (const prompt of [undefined, async () => false, async () => undefined]) {
        await commands.get("flow")!.handler(`undo ${res.flowId}`, { ...ctx, ui: { confirm: prompt } });
        expect(messages.at(-1)).toContain("放弃");
        expect(readFileSync(path.join(cwd, "app.txt"), "utf8")).toContain("v2-from-sandbox");
      }
      messages.length = 0;
      await commands.get("flow")!.handler(`undo ${res.flowId}`, { ...ctx, hasUI: true, ui: { confirm: async () => true } });
      expect(messages.at(-1)).toContain("已撤回");
      expect(readFileSync(path.join(cwd, "app.txt"), "utf8")).toBe("v1\n");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(globalDir, { recursive: true, force: true });
    }
  });

  test("2. Aborted/failed writable Flow in Git repo leaves main working tree 100% untouched, and concurrent user edit pauses safely with preview branch", async () => {
    const cwd = initGitRepo({ "shared.txt": "ORIGINAL\n", ".gitignore": ".omp-enhance/\n" });
    const globalDir = mkdtempSync(path.join(tmpdir(), "omp-g2-"));
    const lockPath = path.join(globalDir, "omp-plugins.lock.json");
    writeFileSync(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));

    let mode: "fail_midway" | "user_conflict" = "fail_midway";
    const tools = new Map<string, any>();
    const pi: any = {
      cwd,
      on() {},
      registerMessageRenderer() {},
      registerTool(spec: any) { tools.set(spec.name, spec); },
      registerCommand() {},
      getAllTools: () => ["read", "write", "edit", "grep", "bash"],
    };
    const ctx = { cwd, hasUI: false, isProjectTrusted: () => true };
    ompEnhance(pi, {
      globalRolesDir: globalDir,
      builtinRolesDir: BUILTIN_ROLES_DIR,
      pluginLockPath: lockPath,
      runnerFactory: () => ({
        async runRoleTurn(stepCtx) {
          // Mutate file inside sandbox
          writeFileSync(path.join(stepCtx.cwd, "shared.txt"), "WORKER_EDIT\n", "utf8");
          if (mode === "fail_midway") {
            return { envelope: null, observedCalls: [], assistantText: "", usage: null, hostError: "500 Simulated crash", retryableHostError: false };
          }
          // Simulate user concurrently editing the SAME file in main working tree while worker ran!
          writeFileSync(path.join(cwd, "shared.txt"), "USER_CONCURRENT_EDIT\n", "utf8");
          const ho = createAndVerifyHandoff({
            store: stepCtx.store,
            role: stepCtx.role,
            cwd: stepCtx.cwd,
            mandate: stepCtx.mandate,
            verdict: "ready",
            summary: "Edited shared.txt",
            artifactPaths: ["shared.txt"],
          });
          return { envelope: ho, observedCalls: [], assistantText: "done", usage: null };
        },
      }),
    });

    try {
      // Case A: Mid-stage failure -> main working tree stays 100% ORIGINAL!
      const crashRes = JSON.parse((await tools.get("enhance_flow_start")!.execute("c1", { roles: ["worker"], goal: "Crash test", wait: true }, undefined, undefined, ctx)).content[0].text);
      expect(crashRes.status).toBe("failed");
      expect(readFileSync(path.join(cwd, "shared.txt"), "utf8")).toBe("ORIGINAL\n");

      // Case B: Concurrent user edit during background run -> pauses in waiting_input, preserves user's edit AND saves preview branch!
      mode = "user_conflict";
      const confRes = JSON.parse((await tools.get("enhance_flow_start")!.execute("c2", { roles: ["worker"], goal: "Conflict test", wait: true }, undefined, undefined, ctx)).content[0].text);
      expect(confRes.status).toBe("waiting_input");
      expect(confRes.mergedRef).toBeTruthy();
      expect(readFileSync(path.join(cwd, "shared.txt"), "utf8")).toBe("USER_CONCURRENT_EDIT\n");
      expect(inspectFlowDiff(cwd, confRes.flowId).ok).toBe(false); // Not applied yet
      expect(undoFlowChanges(cwd, confRes.flowId).ok).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(globalDir, { recursive: true, force: true });
    }
  });
});
