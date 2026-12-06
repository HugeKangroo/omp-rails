import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EnhanceStore, JobIdempotencyConflictError } from "../../src/core/store.ts";
import type { ObservedToolCall } from "../../src/core/types.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { verifyAcceptanceDeliverables } from "../../src/flow/handoff-coverage.ts";
import { executeRoleStep, type RoleSessionRunner } from "../../src/flow/orchestrator.ts";
import ompEnhanceExtension from "../../src/entry.ts";
import { collectWaitingCandidateDigests, computeWaitingQuestionKey, enrichAuthoritativeFlowPayload } from "../../src/omp/flow-delivery.ts";
import { classifyBusyUserInput } from "../../src/omp/flow-input-sync.ts";
import { formatFlowEventReport } from "../../src/omp/hub-helpers.ts";
import { createManagedWorkspace } from "../../src/omp/workspace.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `omp-p27-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}
function writeFile(root: string, rel: string, content: string | Buffer): void {
  const full = path.join(root, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function makePcmWav(durationSec: number, sampleRate: number, channels: number): Buffer {
  const bitsPerSample = 16;
  const numFrames = Math.round(durationSec * sampleRate);
  const dataSize = numFrames * channels * (bitsPerSample / 8);
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * (bitsPerSample / 8), 28);
  buf.writeUInt16LE(channels * (bitsPerSample / 8), 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function createHarness(opts: { cwd: string; globalDir: string; lockPath: string; runner: RoleSessionRunner }) {
  const handlers = new Map<string, Array<(ev: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const pi = {
    on(event: string, fn: (ev: any, ctx: any) => any) {
      const list = handlers.get(event) ?? []; list.push(fn); handlers.set(event, list);
    },
    registerTool(def: any) { tools.set(def.name, def); },
    registerCommand() {},
    getAllTools: () => ["read", "grep", "web_search", "ask", "write", "edit", "bash"].map((name) => ({ name })),
    getActiveTools: () => ["read", "grep", "web_search", "ask", "write", "edit", "bash"],
    async setActiveTools() {},
    sendMessage() {},
    pi: { settings: {} },
  };
  ompEnhanceExtension(pi as any, {
    globalRolesDir: opts.globalDir, pluginLockPath: opts.lockPath,
    runnerFactory: () => opts.runner,
  });
  return {
    tools,
    async emit(event: string, ev: any, ctx: any) {
      for (const fn of handlers.get(event) ?? []) await fn(ev, ctx);
    },
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Phase 27 — Interruption Clarity (steerMode/pause) & GPT genVideos Review Fixes", () => {
  test("1. classifies explanatory queries, soft pauses, and cancels cleanly; steerMode='supplement' injects live without preempting; soft pause preserves resumable checkpoint", async () => {
    expect(classifyBusyUserInput("你这里是用什么深度模型生成的？")).toBe("query");
    expect(classifyBusyUserInput("为什么不用 GPT 生图？")).toBe("query");
    expect(classifyBusyUserInput("Why did you pick Qwen?")).toBe("query");
    expect(classifyBusyUserInput("为什么不换成 GPT 生图，赶紧改用 GPT？")).toBe("pending");
    expect(classifyBusyUserInput("先停一下")).toBe("pause");
    expect(classifyBusyUserInput("暂停一下")).toBe("pause");
    expect(classifyBusyUserInput("hold on")).toBe("pause");
    expect(classifyBusyUserInput("算了取消吧")).toBe("cancel");
    expect(classifyBusyUserInput("cancel this flow")).toBe("cancel");

    const cwd = makeTmp("int-modes");
    const globalDir = makeTmp("int-global");
    const lockPath = path.join(makeTmp("int-lock"), "omp-plugins.lock.json");
    writeFile(path.dirname(lockPath), path.basename(lockPath), JSON.stringify({ settings: { "omp-enhance": { flowRoutingMode: "auto", defaultRole: "coordinator" } } }));

    let releaseStage1!: () => void;
    let stage1Started!: () => void;
    const stage1StartedP = new Promise<void>((r) => { stage1Started = r; });
    const receivedSteers: string[] = [];
    let preemptedCount = 0;
    let runCount = 0;

    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        runCount += 1;
        const myRun = runCount;
        stepCtx.observer?.bindControls?.({
          async steer(msg) { receivedSteers.push(msg); },
          async abort() { releaseStage1?.(); },
          async preemptForRevision() { preemptedCount += 1; releaseStage1?.(); },
        }, stepCtx.stageId);
        if (myRun === 1) {
          stage1Started();
          await new Promise<void>((r) => { releaseStage1 = r; });
        }
        const call: ObservedToolCall = { toolCallId: `tc-${myRun}`, toolName: "bash", isError: false, exitCode: 0, touchedPaths: [], timestamp: new Date().toISOString() };
        const env = createAndVerifyHandoff({
          store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
          stageId: stepCtx.stageId, toTarget: stepCtx.toTarget, verdict: "ready",
          summary: `Completed run ${myRun}`, baselineSnapshot: stepCtx.beforeSnapshot, observedCalls: [call],
        });
        return { envelope: env, observedCalls: [call], assistantText: env.summary, usage: null };
      },
    };

    const h = createHarness({ cwd, globalDir, lockPath, runner });
    const ctx = { cwd, hasUI: true, sessionManager: { getSessionId: () => "sess-1" }, ui: { setWidget() {}, setStatus() {}, notify() {} } };
    await h.emit("session_start", {}, ctx);
    const startOut = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("st1", {
      roles: ["dev"], goal: "Generate character pilot",
    }, null, null, ctx)).content[0].text);
    const flowId = startOut.flowId as string;
    await stage1StartedP;

    // Supplement steer with breaking field (goal) is rejected fast
    await h.emit("message_end", { message: { role: "user", content: "Switch" } }, ctx);
    const badSupp = JSON.parse((await h.tools.get("enhance_flow_steer")!.execute("s-bad", {
      flowId, steerMode: "supplement", message: "Switch", goal: "Brand new goal",
    }, null, null, ctx)).content[0].text);
    expect(badSupp.error).toContain('steerMode="supplement"');

    // Valid supplement steer injects message + additive constraints live WITHOUT preempting or bumping rev
    await h.emit("message_end", { message: { role: "user", content: "避开原游戏旧3D素材" } }, ctx);
    const suppOut = JSON.parse((await h.tools.get("enhance_flow_steer")!.execute("s-ok", {
      flowId, steerMode: "supplement", message: "避开原游戏旧3D素材", constraints: ["Use hand-drawn 2D portraits only"],
    }, null, null, ctx)).content[0].text);
    expect(suppOut.ok).toBe(true);
    expect(suppOut.steerMode).toBe("supplement");
    expect(suppOut.mandateRev).toBe(1);
    expect(preemptedCount).toBe(0);
    expect(receivedSteers.some((s) => s.includes("避开原游戏旧3D素材") && s.includes("Use hand-drawn 2D portraits only"))).toBe(true);

    // Soft pause halts cleanly as resumable interrupted checkpoint, NOT cancelled
    await h.emit("message_end", { message: { role: "user", content: "暂停，我先看一下定妆图。" } }, ctx);
    const pauseOut = JSON.parse((await h.tools.get("enhance_flow_control")!.execute("p1", {
      action: "pause", flowId, message: "我先看一下定妆图",
    }, null, null, ctx)).content[0].text);
    expect(pauseOut.paused).toBe(true);
    expect(pauseOut.resumable).toBe(true);
    expect(pauseOut.status).toBe("interrupted");
    expect(pauseOut.reason).toContain("Paused by user");

    // Resuming from soft pause completes cleanly
    await h.emit("message_end", { message: { role: "user", content: "可以继续。" } }, ctx);
    const resOut = JSON.parse((await h.tools.get("enhance_flow_control")!.execute("r1", {
      action: "resume", flowId, wait: true,
    }, null, null, ctx)).content[0].text);
    expect(resOut.status).toBe("completed");
    await h.emit("session_shutdown", {}, ctx);
  });

  test("2. GPT #1 (P0): built-in QA read-only turn returns rejected (not violation) despite concurrent subproject writes; bash QA stays fail-closed and preserves Flow Board findings", async () => {
    const cwd = makeTmp("gpt1");
    writeFile(cwd, "src/app.ts", "export const x = 1;\n");
    writeFile(cwd, "productions/pal3-opening-v2/audio/cues.json", '{"c04":{"inserted_silence":0.21}}\n');
    // Simulate nested child project with its own .omp-enhance directory
    writeFile(cwd, "productions/pal3-opening-v2/.omp-enhance/.gitignore", "*\n");

    const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "missing") });
    const builtInQa = roles.get("qa")!;
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const mandate = store.upsertMandate({ goal: "Verify PAL3 audio trim-only contract" });

      // (a) Built-in QA (writable: ["test/**"]) runs ONLY read on audio/cues.json while child subproject writes assemble_revision.py
      const stepReadOnly = await executeRoleStep({
        cwd, store, role: builtInQa, mandate, upstreamHandoff: null, toTarget: "dev",
        runner: {
          async runRoleTurn(stepCtx) {
            writeFile(cwd, "productions/pal3-opening-v2/assemble_revision.py", "# written by child flow\n");
            writeFile(cwd, "productions/pal3-opening-v2/stills/E.png", "PNG_V1");
            const calls: ObservedToolCall[] = [
              { toolCallId: "tc-qa-read", toolName: "read", isError: false, touchedPaths: ["productions/pal3-opening-v2/audio/cues.json"], timestamp: new Date().toISOString() },
            ];
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              stageId: stepCtx.stageId, toTarget: stepCtx.toTarget, verdict: "rejected",
              summary: "c04 is not trim-only", feedbackForUpstream: "c04 contains 0.210 s artificial digital silence",
              baselineSnapshot: stepCtx.beforeSnapshot, observedCalls: calls,
            });
            return { envelope: env, observedCalls: calls, assistantText: env.summary, usage: null };
          },
        },
      });
      expect(stepReadOnly.ok).toBe(true);
      if (stepReadOnly.ok) {
        expect(stepReadOnly.envelope.verdict).toBe("rejected");
        expect(stepReadOnly.envelope.feedbackForUpstream).toContain("0.210 s");
        expect(stepReadOnly.envelope.openRisks.some((r) => r.includes("assemble_revision.py"))).toBe(true);
      }

      // (b) True QA tampering via bash on protected src/app.ts STILL fails closed as violation
      const stepTamper = await executeRoleStep({
        cwd, store, role: builtInQa, mandate, upstreamHandoff: null, toTarget: "dev",
        runner: {
          async runRoleTurn() {
            writeFile(cwd, "src/app.ts", "export const x = 999;\n");
            return {
              envelope: null, assistantText: "", usage: null,
              observedCalls: [{ toolCallId: "tc-tamper", toolName: "bash", command: "sed -i s/1/999/ src/app.ts", isError: false, exitCode: 0, touchedPaths: [], timestamp: new Date().toISOString() }],
            };
          },
        },
      });
      expect(stepTamper.ok).toBe(false);
      if (!stepTamper.ok) expect(stepTamper.status).toBe("violation");

      // (c) Bash QA with concurrent nested-subproject write stays fail-closed AND preserves Flow Board defect finding
      const flowId = "flow-audio-viol";
      store.saveFlowCheckpoint({
        flowId, mandateId: mandate.id, goal: mandate.goal, cwd, roleChain: ["dev", "qa"],
        status: "running", currentIndex: 1, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
        snapshotJson: "{}", updatedAt: new Date().toISOString(),
      });
      store.appendFlowBoardEvent(flowId, {
        nodeId: "audio_qa", kind: "finding", speaker: "qa", target: "dev",
        text: "QA VERDICT: REJECTED — c04 contains 0.210 s artificial silence",
      });
      const stepBashSub = await executeRoleStep({
        cwd, store, flowId, role: builtInQa, mandate, upstreamHandoff: null, toTarget: "dev",
        runner: {
          async runRoleTurn() {
            writeFile(cwd, "productions/pal3-opening-v2/stills/J.png", "PNG_V2");
            return {
              envelope: null, assistantText: "", usage: null,
              observedCalls: [{ toolCallId: "tc-ffprobe", toolName: "bash", command: "ffprobe audio/mix.wav", isError: false, exitCode: 0, touchedPaths: [], timestamp: new Date().toISOString() }],
            };
          },
        },
      });
      expect(stepBashSub.ok).toBe(false);
      if (!stepBashSub.ok) {
        expect(stepBashSub.status).toBe("violation");
        expect(stepBashSub.reason).toContain("nested subproject(s): productions/pal3-opening-v2");
        expect(stepBashSub.reason).toContain("Preserved findings:");
        expect(stepBashSub.reason).toContain("0.210 s artificial silence");
      }

      const ws = createManagedWorkspace({ getAllTools: () => [] }, cwd, true, { globalRolesDir: path.join(cwd, "missing") });
      try {
        const enriched = enrichAuthoritativeFlowPayload(ws, { flowId, status: "violation" });
        expect(enriched.preservedFindings).toEqual(["QA VERDICT: REJECTED — c04 contains 0.210 s artificial silence"]);
        const report = formatFlowEventReport({
          targetWs: ws, originWs: ws, ctx: { cwd }, flowId, mandate, roleChain: ["dev", "qa"],
          result: { status: "violation", steps: [], finalEnvelope: null, reason: "boundary violation" },
        });
        expect(report).toContain("Preserved findings (do NOT drop despite violation):");
        expect(report).toContain("0.210 s artificial silence");
      } finally { ws.room.dispose(); ws.store.close(); }
    } finally { store.close(); }
  });

  test("3. GPT #3: overwriting same-path candidate image (stills/07.png v1 -> v2) yields distinct waitingQuestionKeys", () => {
    const cwd = makeTmp("gpt3");
    writeFile(cwd, "stills/07.png", "COUNTER_SHORT_V1");
    const ws = createManagedWorkspace({ getAllTools: () => [] }, cwd, true, { globalRolesDir: path.join(cwd, "missing") });
    try {
      const mandate = ws.store.upsertMandate({ goal: "Approve shot 07 layout" });
      ws.store.recordArtifacts(mandate.id, [{ path: "stills/07.png", sha256: "11111111deadbeef", byteSize: 16, role: "changed" }]);
      const snap = ws.room.getSnapshot();
      const c1 = collectWaitingCandidateDigests(ws, mandate.id);
      expect(c1).toHaveLength(1);
      const k1 = computeWaitingQuestionKey(snap, "Please approve stills/07.png", { candidateArtifacts: c1 });
      // Replace same path with revised v2 image while keeping identical waiting stage, prompt, and reason
      writeFile(cwd, "stills/07.png", "COUNTER_FIXED_V2_LONGER");
      const c2 = collectWaitingCandidateDigests(ws, mandate.id);
      expect(c2).toHaveLength(1);
      expect(c2[0]!.sha256).not.toBe(c1[0]!.sha256);
      const k2 = computeWaitingQuestionKey(snap, "Please approve stills/07.png", { candidateArtifacts: c2 });
      expect(k1).not.toBe(k2);
    } finally { ws.room.dispose(); ws.store.close(); }
  });

  test("4. GPT #4: job inputDigest tracks script-directory relative files (film.json), and media spec check verifies WAV header & ffprobe video specs", () => {
    const cwd = makeTmp("gpt4");
    writeFile(cwd, "productions/pal3-opening-v2/film.json", '{"shot1":"short counter"}\n');
    writeFile(cwd, "productions/pal3-opening-v2/assemble_revision.py", 'from pathlib import Path\ndata = (Path(__file__).parent / "film.json").read_text()\nprint(len(data))\n');

    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const mandate = store.upsertMandate({ goal: "Assemble revision" });
      const cmd = "python3 productions/pal3-opening-v2/assemble_revision.py";
      const mkJob = (jobId: string) => ({
        jobId, mandateId: mandate.id, hypothesisId: null, idempotencyKey: "assemble-v2", command: cmd, cwd,
        pid: 0, pgid: 0, ownerPid: process.pid, processStartToken: null,
        logPath: path.join(cwd, `${jobId}.log`), exitFilePath: path.join(cwd, `${jobId}.exit`),
        status: "running" as const, exitCode: null, startedAt: new Date().toISOString(), endedAt: null,
      });
      const r1 = store.reserveBackgroundJob(mkJob("job-1"), null);
      expect(r1.action).toBe("reserved");

      // Same command + unchanged film.json -> deduplicates cleanly
      const r2 = store.reserveBackgroundJob(mkJob("job-2"), null);
      expect(r2.action).toBe("reused");

      // Modify shot1 in productions/pal3-opening-v2/film.json -> inputDigest MUST change and reject stale reuse!
      writeFile(cwd, "productions/pal3-opening-v2/film.json", '{"shot1":"wide timber counter with abacus"}\n');
      expect(() => store.reserveBackgroundJob(mkJob("job-3"), null)).toThrow(JobIdempotencyConflictError);

      // WAV header media spec check (pure binary, no external binaries required)
      const wavMandate = store.upsertMandate({
        goal: "Render mix.wav",
        acceptance: ["Deliver audio/mix.wav with exactly 2.0 s, 48000 Hz, 2 channels"],
      });
      writeFile(cwd, "audio/mix.wav", makePcmWav(2.0, 48000, 2));
      expect(() => verifyAcceptanceDeliverables({
        cwd, mandate: wavMandate, afterPaths: ["audio/mix.wav"], artifacts: [], observedCalls: [], verifiedFacts: [],
      })).not.toThrow();

      // Bad WAV (0.5s, 16kHz, mono) MUST be rejected!
      writeFile(cwd, "audio/mix.wav", makePcmWav(0.5, 16000, 1));
      expect(() => verifyAcceptanceDeliverables({
        cwd, mandate: wavMandate, afterPaths: ["audio/mix.wav"], artifacts: [], observedCalls: [], verifiedFacts: [],
      })).toThrow(/failed media spec check.*duration.*sampleRate.*channels/);

      // Real ffprobe video spec check when ffmpeg + ffprobe are available
      const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;
      if (hasFfmpeg) {
        const badClip = path.join(cwd, "final.mp4");
        spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=blue:s=640x360:r=16:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", badClip]);
        const vidMandate = store.upsertMandate({
          goal: "Render opening video",
          acceptance: ["Deliver final.mp4 as 60 s, 24 fps, 1280x720, with audio"],
        });
        expect(() => verifyAcceptanceDeliverables({
          cwd, mandate: vidMandate, afterPaths: ["final.mp4"], artifacts: [], observedCalls: [], verifiedFacts: [],
        })).toThrow(/failed media spec check.*duration.*fps.*width.*height.*missing required audio track/);

        const goodClip = path.join(cwd, "good.mp4");
        spawnSync("ffmpeg", [
          "-y", "-f", "lavfi", "-i", "color=c=red:s=1280x720:r=24:d=2",
          "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
          "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", goodClip,
        ]);
        const goodMandate = store.upsertMandate({
          goal: "Render valid 2s clip",
          acceptance: ["Deliver good.mp4 as 2 s, 24 fps, 1280x720, with audio"],
        });
        expect(() => verifyAcceptanceDeliverables({
          cwd, mandate: goodMandate, afterPaths: ["good.mp4"], artifacts: [], observedCalls: [], verifiedFacts: [],
        })).not.toThrow();
      }
    } finally { store.close(); }
  });
});
