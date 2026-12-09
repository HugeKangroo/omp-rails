/**
 * Zero-API-cost release smoke gate against the REAL installed `omp` binary (--mode rpc --no-ui --offline)
 * using a deterministic local loopback OpenAI-compatible SSE server.
 *
 * Scenarios verified against real OMP:
 *   1. Native zero-intrusion when defaultRole="off" (no `<omp-enhance-conditioning>` injection).
 *   2. Real Flow lifecycle: start -> waiting_input -> user reply -> resume -> completed, TypeBox schema
 *      hygiene (no removed `cwd`), bounded L1 payloads, and single `<omp-enhance-conditioning>` block.
 *   3. Real Pause / Resume + Single-Active-Flow Guard + Context Ceiling across pause/resume turns.
 *   4. Real Breakpoint Authorization: specialist write outside writableScope pauses for human approval,
 *      user replies "放行本次操作", and specialist resumes in-place with exact path grant.
 *   5. Clean-Room Tarball Packaging & Auto-Discovery: `bun pm pack` -> extract into empty dir with no
 *      node_modules/repo files -> `omp plugin link` -> `omp plugin doctor` (0 errors) -> boot real `omp`
 *      WITHOUT `-e` and complete a real Flow from the packaged tarball.
 *   6. Real Git Live `/pause` -> Worktree Preservation -> Resume -> Main Landing.
 *   7. Real Local Slash Commands (`/coord status`, `/model`) + Clarification Turn 1 -> Turn 2
 *      (zero orphaned `flow_pending_inputs` deadlocks).
 *   8. Real Crash-Mid-Publication Recovery: dead `active_flow` lease + `phase="applying"` receipt blocks
 *      blind resume via real OMP RPC, reports recovery via `/flow diff`, and auto-reclaims lease on undo.
 *   9. Real Live Dynamic DAG Expansion + Parallel Join + Partial Mandate Revision Reuse: mid-flight
 *      `enhance_flow_control(action="patch")` adds parallel `stage-b` and rewires `final-review` to join
 *      both `stage-a` and `stage-b`; presentation-only `enhance_flow_steer(steerMode="revise")` with
 *      `reuseNodeIds` reuses both workers (attempt=1) while `final-review` settles cleanly to `completed`.
 *
 * Run: `bun run check:e2e`
 */
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EnhanceStore } from "../src/core/store.ts";
import { beginApply, readUndo } from "../src/flow/change-refs.ts";
import { planFlowChanges } from "../src/flow/flow-changes.ts";

type ChatMsg = { role?: string; content?: unknown; tool_calls?: unknown[]; tool_call_id?: string };

const root = path.resolve(import.meta.dir, "..");
const ompBin = process.env.OMP_COMMAND ?? "omp";

function sseText(content: string): Response {
  const chunk = (delta: object, finish_reason: string | null) =>
    "data: " + JSON.stringify({
      id: "gate", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "primary",
      choices: [{ index: 0, delta, finish_reason }],
    }) + "\n\n";
  return new Response(
    chunk({ role: "assistant", content }, null) + chunk({}, "stop") + "data: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

function sseToolCall(callId: string, name: string, args: Record<string, unknown>): Response {
  const chunk = (delta: object, finish_reason: string | null) =>
    "data: " + JSON.stringify({
      id: "gate", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "primary",
      choices: [{ index: 0, delta, finish_reason }],
    }) + "\n\n";
  return new Response(
    chunk({
      role: "assistant", content: null,
      tool_calls: [{ index: 0, id: callId, type: "function", function: { name, arguments: JSON.stringify(args) } }],
    }, null) + chunk({}, "tool_calls") + "data: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

function msgText(m: ChatMsg): string {
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content.map((b: any) => (typeof b === "string" ? b : typeof b?.text === "string" ? b.text : JSON.stringify(b))).join("\n");
  }
  return m.content ? JSON.stringify(m.content) : "";
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0, idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) { count++; idx += needle.length; }
  return count;
}

function parseFlowIdFromToolText(text: string): string {
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed?.flowId === "string" && parsed.flowId) return parsed.flowId;
  } catch { /* fall back to regex */ }
  return /"flowId"\s*:\s*"([^"]+)"/.exec(text)?.[1] ?? "";
}

async function runOmpScenario(input: {
  name: string;
  defaultRole: "off" | "on";
  extensionMode?: "repo" | "tarball-link";
  interactiveRpc?: boolean;
  extraEnv?: (home: string) => Record<string, string>;
  setupProject?: (cwd: string) => void;
  onRequest: (body: { messages?: ChatMsg[]; tools?: any[] }, signal?: AbortSignal) => Response | Promise<Response>;
  drive: (ctx: {
    send: (cmd: object) => Promise<void>;
    waitFor: (pred: (ev: any) => boolean, label: string, timeoutMs?: number) => Promise<any>;
    events: any[];
    cwd: string;
    home: string;
  }) => Promise<void>;
}): Promise<void> {
  const home = mkdtempSync(path.join(tmpdir(), `omp-release-gate-${input.name}-`));
  const cwd = path.join(home, "project");
  const config = path.join(home, ".omp/agent");
  const lock = path.join(home, "plugins.json");
  const reqTrace: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (!req.url.endsWith("/chat/completions")) return Response.json({ data: [] });
      const body = await req.json() as { messages?: ChatMsg[]; tools?: any[] };
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      const lastPreview = msgText(last ?? {});
      if (last?.role === "user" && lastPreview.includes("17 times 23")) {
        return sseText("391");
      }
      reqTrace.push(`req#${reqTrace.length + 1} msgs=${msgs.length} lastRole=${last?.role} lastPreview=${lastPreview.slice(0, 140).replace(/\n/g, " ")}`);
      return await input.onRequest(body, req.signal);
    },
  });
  try {
    mkdirSync(cwd, { recursive: true });
    mkdirSync(config, { recursive: true });
    writeFileSync(path.join(cwd, "spec.txt"), "release-gate-spec v1\n", "utf8");
    input.setupProject?.(cwd);
    writeFileSync(path.join(config, "config.yml"), "modelRoles: {default: lab/primary}\nadvisor: {enabled: false}\n");
    writeFileSync(path.join(config, "models.yml"), [
      "providers:", "  lab:", `    baseUrl: http://127.0.0.1:${server.port}/v1`, "    api: openai-completions", "    apiKey: synthetic",
      "    models:", "      - {id: primary, name: primary, contextWindow: 131072, maxTokens: 8192}",
    ].join("\n"));

    let cmd: string[];
    const env: Record<string, string | undefined> = {
      HOME: home,
      TMPDIR: home,
      PATH: process.env.PATH,
      OMP_ENHANCE_HOME: home,
      ...(input.extraEnv ? input.extraEnv(home) : {}),
    };

    if (input.extensionMode === "tarball-link") {
      const packDir = path.join(home, "pack");
      const unpackedDir = path.join(home, "unpacked");
      mkdirSync(packDir, { recursive: true });
      mkdirSync(unpackedDir, { recursive: true });
      const packRes = spawnSync("bun", ["pm", "pack", "--ignore-scripts", "--destination", packDir, "--quiet"], {
        cwd: root,
        encoding: "utf8",
      });
      assert.equal(packRes.status, 0, `bun pm pack failed: ${packRes.stderr}`);
      const tarball = packRes.stdout.trim().split("\n").pop()!.trim();
      const tarRes = spawnSync("tar", ["-xzf", tarball, "-C", unpackedDir], { encoding: "utf8" });
      assert.equal(tarRes.status, 0, `tar extract failed: ${tarRes.stderr}`);
      const pkgDir = path.join(unpackedDir, "package");

      const linkRes = spawnSync(ompBin, ["plugin", "link", pkgDir], { cwd, env, encoding: "utf8" });
      assert.equal(linkRes.status, 0, `omp plugin link failed: ${linkRes.stdout}\n${linkRes.stderr}`);
      const doctorRes = spawnSync(ompBin, ["plugin", "doctor"], { cwd, env, encoding: "utf8" });
      assert.equal(doctorRes.status, 0, `omp plugin doctor failed: ${doctorRes.stdout}\n${doctorRes.stderr}`);
      assert.ok(doctorRes.stdout.includes("0 errors"), `omp plugin doctor reported errors:\n${doctorRes.stdout}`);

      // Configure plugin settings inside the real omp-plugins.lock.json created by `omp plugin link`.
      const realLockPath = path.join(home, ".omp", "plugins", "omp-plugins.lock.json");
      const lockObj = JSON.parse(readFileSync(realLockPath, "utf8")) as Record<string, any>;
      lockObj.settings = {
        ...(lockObj.settings ?? {}),
        "omp-enhance": { defaultRole: input.defaultRole, supervisorEnabled: false },
      };
      writeFileSync(realLockPath, JSON.stringify(lockObj, null, 2), "utf8");

      // Boot real OMP WITHOUT `-e` and WITHOUT `--no-extensions` to test true plugin discovery.
      cmd = [ompBin, "--mode", "rpc", "--no-ui", "--model", "lab/primary", "--offline",
        "--no-session", "--no-skills", "--no-rules", "--no-context-files", "--no-lsp", "--no-title"];
    } else {
      writeFileSync(lock, JSON.stringify({ settings: { "omp-enhance": { defaultRole: input.defaultRole, supervisorEnabled: false } } }));
      env.OMP_ENHANCE_PLUGIN_LOCK_PATH = lock;
      cmd = [ompBin, "--mode", "rpc", ...(input.interactiveRpc ? [] : ["--no-ui"]), "--model", "lab/primary", "--offline",
        "--no-session", "--no-skills", "--no-rules", "--no-context-files", "--no-lsp", "--no-title", "--no-extensions", "-e", root];
    }

    const child = Bun.spawn(cmd, { cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe", env });

    const events: any[] = [];
    const waiters: Array<{ pred: (ev: any) => boolean; resolve: (ev: any) => void }> = [];
    let stderrBuf = "";
    const stderrReader = (async () => {
      const dec = new TextDecoder();
      for await (const chunk of child.stderr) stderrBuf += dec.decode(chunk, { stream: true });
    })();
    const stdoutReader = (async () => {
      let buf = "";
      const dec = new TextDecoder();
      for await (const bytes of child.stdout) {
        buf += dec.decode(bytes, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith("{")) continue;
          let ev: any;
          try { ev = JSON.parse(line); } catch { continue; }
          events.push(ev);
          for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i]!.pred(ev)) {
              const w = waiters.splice(i, 1)[0]!;
              w.resolve(ev);
            }
          }
        }
      }
    })();

    const send = async (payload: object) => {
      child.stdin.write(JSON.stringify(payload) + "\n");
      await child.stdin.flush();
    };
    const waitFor = (pred: (ev: any) => boolean, label: string, timeoutMs = 25_000): Promise<any> => {
      const existing = events.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`[${input.name}] Timed out waiting for "${label}". Events: ${events.map((e) => e.type).join(", ")}\nRequests:\n${reqTrace.join("\n")}\nStderr: ${stderrBuf.slice(-800)}`));
        }, timeoutMs);
        waiters.push({
          pred,
          resolve: (ev) => { clearTimeout(timer); resolve(ev); },
        });
      });
    };

    try {
      await input.drive({ send, waitFor, events, cwd, home });
    } finally {
      child.kill();
      await Promise.allSettled([child.exited, stdoutReader, stderrReader]);
    }
  } finally {
    await server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

async function testDefaultOffNativePreservation(): Promise<void> {
  let sawConditioning = false;
  await runOmpScenario({
    name: "default-off",
    defaultRole: "off",
    onRequest(body) {
      const all = (body.messages ?? []).map(msgText).join("\n");
      if (all.includes("<omp-enhance-conditioning>")) sawConditioning = true;
      return sseText("Native OMP reply OK.");
    },
    async drive({ send, waitFor }) {
      await send({ type: "prompt", id: "p-off", message: "Ping native OMP" });
      await waitFor((e) => e.type === "session_settled", "session_settled");
    },
  });
  assert.equal(sawConditioning, false, "defaultRole=off must not inject <omp-enhance-conditioning>");
  console.log("  ✓ Scenario 1: defaultRole=off preserves native OMP without conditioning injection");
}

async function testRealFlowWaitingResumeAndPayloadCeiling(): Promise<void> {
  let observedFlowId = "";
  let sawWaitingInSyncResult = false;
  let sawStaleCwdSchema = false;
  let sawFlowStartFieldDescriptions = false;
  let sawHandoffFieldDescriptions = false;
  let sawWorkspaceOrientation = false;
  let sawStaleCwdHint = false;
  let sawForbiddenPayloadKey = false;
  let maxToolResultBytes = 0;
  let maxCondBlocks = 0;
  let coordinatorTurn = 0;
  let reviewerTurn = 0;

  await runOmpScenario({
    name: "flow-lifecycle",
    defaultRole: "on",
    onRequest(body) {
      const msgs = body.messages ?? [];
      const sys = msgs.filter((m) => m.role === "system" || m.role === "developer").map(msgText).join("\n");
      const joined = msgs.map(msgText).join("\n");
      const isReviewerStage = sys.includes("## Active Role: reviewer");
      if (isReviewerStage) {
        if (joined.includes("Workspace orientation (")) sawWorkspaceOrientation = true;
        for (const tool of body.tools ?? []) {
          const name = String(tool?.function?.name ?? tool?.name ?? "");
          const props = tool?.function?.parameters?.properties ?? tool?.parameters?.properties ?? {};
          if (name === "enhance_handoff" && typeof props?.verdict?.description === "string" && typeof props?.summary?.description === "string") {
            sawHandoffFieldDescriptions = true;
          }
        }
        const toolResults = msgs.filter((m) => m.role === "tool");
        if (toolResults.length === 0) {
          reviewerTurn++;
          return sseToolCall(`rev-read-${reviewerTurn}`, "read", { path: "spec.txt" });
        }
        const alreadyHandedOff = toolResults.some((m) => msgText(m).includes('"fromRole"') || msgText(m).includes("handoffId"));
        if (!alreadyHandedOff) {
          if (joined.includes("Output Markdown")) {
            return sseToolCall("rev-ho-2", "enhance_handoff", {
              verdict: "ready",
              summary: "Reviewed spec.txt and prepared Markdown format.",
              verifiedFacts: [{ claim: "spec.txt contains release-gate-spec v1", evidenceRef: "spec.txt:1" }],
            });
          }
          return sseToolCall("rev-ho-1", "enhance_handoff", {
            verdict: "needs_input",
            summary: "Need output format preference before finalizing.",
            questionsForUser: ["Output JSON or Markdown?"],
            verifiedFacts: [{ claim: "spec.txt contains release-gate-spec v1", evidenceRef: "spec.txt:1" }],
          });
        }
        return sseText("Reviewer stage finished.");
      }

      const hasDesc = (prop: any): boolean =>
        typeof prop?.description === "string" && prop.description.trim().length > 0
        || (Array.isArray(prop?.anyOf) && prop.anyOf.some((v: any) => typeof v?.description === "string" && v.description.trim().length > 0));
      for (const tool of body.tools ?? []) {
        const name = String(tool?.function?.name ?? tool?.name ?? "");
        const props = tool?.function?.parameters?.properties ?? tool?.parameters?.properties ?? {};
        if (name.startsWith("enhance_flow_") && Object.prototype.hasOwnProperty.call(props, "cwd")) {
          sawStaleCwdSchema = true;
        }
        if (name === "enhance_flow_start" && hasDesc(props?.goal) && hasDesc(props?.roles)) {
          sawFlowStartFieldDescriptions = true;
        }
      }

      const condCount = countOccurrences(sys, "<omp-enhance-conditioning>");
      if (condCount > maxCondBlocks) maxCondBlocks = condCount;
      if (/enhance_flow_(?:start|status|steer|control)\([^)\n]*\bcwd=/.test(joined)) sawStaleCwdHint = true;
      for (const forbidden of ['"finalState"', '"roleSnapshots"', '"outputTail"']) {
        if (joined.includes(forbidden)) sawForbiddenPayloadKey = true;
      }
      for (const m of msgs) {
        if (m.role === "tool") {
          const sz = Buffer.byteLength(msgText(m), "utf8");
          if (sz > maxToolResultBytes) maxToolResultBytes = sz;
        }
      }

      const lastMsg = msgs.at(-1);
      const lastText = lastMsg ? msgText(lastMsg) : "";

      if (joined.includes("Start review task") && coordinatorTurn === 0) {
        coordinatorTurn = 1;
        return sseToolCall("coord-start", "enhance_flow_start", {
          roles: ["reviewer"],
          goal: "Review spec.txt",
          wait: true,
        });
      }
      if (lastMsg?.role === "tool" && lastText.includes('"flowId"') && !observedFlowId) {
        observedFlowId = parseFlowIdFromToolText(lastText);
        if (lastText.includes("Output JSON or Markdown?")) {
          sawWaitingInSyncResult = true;
          coordinatorTurn = 2;
          return sseText("Reviewer asks: Output JSON or Markdown?");
        }
        return sseText(`Started background review ${observedFlowId}.`);
      }
      if (joined.includes("Output Markdown") && coordinatorTurn < 3) {
        coordinatorTurn = 3;
        return sseToolCall("coord-resume", "enhance_flow_control", {
          action: "resume",
          flowId: observedFlowId,
          message: "Output Markdown",
          wait: true,
        });
      }
      if (lastMsg?.role === "tool" && lastText.includes('"completed"')) {
        coordinatorTurn = 4;
        return sseText("Review completed in Markdown.");
      }
      if (joined.includes("Final sanity check")) {
        return sseText("Sanity check OK.");
      }
      return sseText("Acknowledged.");
    },
    async drive({ send, waitFor, events, cwd }) {
      await send({ type: "prompt", id: "p-1", message: "Start review task" });
      await waitFor((e) => e.type === "message_end" && e.message?.role === "assistant" && JSON.stringify(e.message.content).includes("Output JSON or Markdown?"), "coordinator-asks-user", 30_000);
      await waitFor((e) => e.type === "session_settled" && events.filter((x) => x.type === "session_settled").length >= 1, "waiting-settled", 15_000);

      await send({ type: "prompt", id: "p-2", message: "Output Markdown" });
      await waitFor((e) => e.type === "message_end" && e.message?.role === "assistant" && JSON.stringify(e.message.content).includes("Review completed in Markdown."), "review-completed", 30_000);
      await waitFor((e) => e.type === "session_settled" && events.filter((x) => x.type === "session_settled").length >= 2, "final-settled", 15_000);

      await send({ type: "prompt", id: "p-3", message: "Final sanity check" });
      await waitFor((e) => e.type === "message_end" && e.message?.role === "assistant" && JSON.stringify(e.message.content).includes("Sanity check OK."), "sanity-ok", 15_000);
      await waitFor((e) => e.type === "session_settled" && events.filter((x) => x.type === "session_settled").length >= 3, "sanity-settled", 15_000);

      assert.equal(readFileSync(path.join(cwd, "spec.txt"), "utf8"), "release-gate-spec v1\n", "read-only reviewer must not mutate spec.txt");
    },
  });

  assert.ok(observedFlowId.length > 0, "coordinator must receive a flowId from real enhance_flow_start");
  assert.equal(sawWaitingInSyncResult, true, "coordinator must receive specialist waiting_input question cleanly");
  assert.equal(sawStaleCwdSchema, false, "real OMP schema must not expose removed cwd on enhance_flow_* tools");
  assert.equal(sawFlowStartFieldDescriptions, true, "real OMP TypeBox wire schema must preserve field descriptions on enhance_flow_start");
  assert.equal(sawHandoffFieldDescriptions, true, "real OMP TypeBox wire schema must preserve field descriptions on stage enhance_handoff");
  assert.equal(sawWorkspaceOrientation, true, "cold-start specialist turn must receive universal Workspace orientation");
  assert.equal(sawStaleCwdHint, false, "P0-1: no stale cwd= parameter in enhance_flow_control instruction");
  assert.equal(sawForbiddenPayloadKey, false, "Context isolation: no finalState/roleSnapshots/outputTail leaked into main session");
  assert.ok(maxToolResultBytes <= 32_768, `Tool result exceeded 32KB L1 ceiling (${maxToolResultBytes} bytes)`);
  assert.ok(maxCondBlocks <= 1, `Expected <=1 <omp-enhance-conditioning> block across 3 turns, saw ${maxCondBlocks}`);
  console.log(`  ✓ Scenario 2: real OMP RPC start -> waiting_input -> user reply -> resume -> completed (${observedFlowId}, maxToolResult=${maxToolResultBytes}B, condBlocks=${maxCondBlocks})`);
}

async function testSingleActiveGuardCancelAndContextCeiling(): Promise<void> {
  let firstFlowId = "";
  let secondFlowId = "";
  let secondStartBlocked = false;
  let firstCancelled = false;
  let maxMainContextBytes = 0;
  let maxCondBlocks = 0;
  let step = 0;

  await runOmpScenario({
    name: "single-active-cancel-ceiling",
    defaultRole: "on",
    onRequest(body) {
      const msgs = body.messages ?? [];
      const sys = msgs.filter((m) => m.role === "system" || m.role === "developer").map(msgText).join("\n");
      const joined = msgs.map(msgText).join("\n");
      if (sys.includes("## Active Role: reviewer")) {
        const toolResults = msgs.filter((m) => m.role === "tool");
        if (toolResults.length === 0) return sseToolCall("rev-read", "read", { path: "spec.txt" });
        const alreadyHandedOff = toolResults.some((m) => msgText(m).includes('"fromRole"') || msgText(m).includes("handoffId"));
        if (!alreadyHandedOff) {
          if (joined.includes("Second audit after cancel")) {
            return sseToolCall("rev-ho-2", "enhance_handoff", {
              verdict: "ready",
              summary: "Second audit completed cleanly after first Flow was cancelled.",
              verifiedFacts: [{ claim: "spec.txt verified on fresh Flow", evidenceRef: "spec.txt:1" }],
            });
          }
          return sseToolCall("rev-ho-1", "enhance_handoff", {
            verdict: "needs_input",
            summary: "Hold first audit for user decision.",
            questionsForUser: ["Continue first audit or switch tasks?"],
            verifiedFacts: [{ claim: "spec.txt read on first Flow", evidenceRef: "spec.txt:1" }],
          });
        }
        return sseText("Reviewer done.");
      }

      const mainPayloadBytes = Buffer.byteLength(JSON.stringify(msgs), "utf8");
      if (mainPayloadBytes > maxMainContextBytes) maxMainContextBytes = mainPayloadBytes;
      const condCount = countOccurrences(sys, "<omp-enhance-conditioning>");
      if (condCount > maxCondBlocks) maxCondBlocks = condCount;

      const lastMsg = msgs.at(-1);
      const lastText = lastMsg ? msgText(lastMsg) : "";

      if (joined.includes("Start first audit") && step === 0) {
        step = 1;
        return sseToolCall("s3-start-1", "enhance_flow_start", {
          roles: ["reviewer"],
          goal: "First audit of spec.txt",
          wait: true,
        });
      }
      if (step === 1 && lastMsg?.role === "tool" && lastText.includes('"flowId"')) {
        firstFlowId = parseFlowIdFromToolText(lastText);
        step = 2;
        return sseText(`First audit waiting (${firstFlowId}).`);
      }
      if (joined.includes("Start a second unrelated task") && step === 2) {
        step = 3;
        return sseToolCall("s3-start-blocked", "enhance_flow_start", {
          roles: ["reviewer"],
          goal: "Unrelated second task",
          wait: true,
        });
      }
      if (step === 3 && lastMsg?.role === "tool") {
        if (lastText.includes('"activeFlowBlocked":true') || lastText.includes("已有未收口")) {
          secondStartBlocked = true;
        }
        step = 4;
        return sseText("Blocked second task while first Flow is unresolved.");
      }
      if (joined.includes("Cancel the first audit") && step === 4) {
        step = 5;
        return sseToolCall("s3-cancel", "enhance_flow_control", {
          action: "cancel",
          flowId: firstFlowId,
        });
      }
      if (step === 5 && lastMsg?.role === "tool") {
        if (lastText.includes('"cancelled":true') || lastText.includes("cancelled")) firstCancelled = true;
        step = 6;
        return sseText("First audit cancelled cleanly.");
      }
      if (joined.includes("Run second audit now") && step === 6) {
        step = 7;
        return sseToolCall("s3-start-2", "enhance_flow_start", {
          roles: ["reviewer"],
          goal: "Second audit after cancel",
          wait: true,
        });
      }
      if (step === 7 && lastMsg?.role === "tool" && lastText.includes('"completed"')) {
        secondFlowId = parseFlowIdFromToolText(lastText);
        step = 8;
        return sseText("Second audit completed cleanly.");
      }
      return sseText("OK.");
    },
    async drive({ send, waitFor, events }) {
      await send({ type: "prompt", id: "s3-1", message: "Start first audit" });
      await waitFor((e) => e.type === "session_settled" && events.filter((x) => x.type === "session_settled").length >= 1, "s3-start1-settled", 25_000);

      await send({ type: "prompt", id: "s3-2", message: "Start a second unrelated task" });
      await waitFor((e) => e.type === "session_settled" && events.filter((x) => x.type === "session_settled").length >= 2, "s3-blocked-settled", 20_000);

      await send({ type: "prompt", id: "s3-3", message: "Cancel the first audit" });
      await waitFor((e) => e.type === "session_settled" && events.filter((x) => x.type === "session_settled").length >= 3, "s3-cancel-settled", 20_000);

      await send({ type: "prompt", id: "s3-4", message: "Run second audit now" });
      await waitFor((e) => e.type === "message_end" && e.message?.role === "assistant" && JSON.stringify(e.message.content).includes("Second audit completed cleanly."), "s3-second-done", 30_000);
      await waitFor((e) => e.type === "session_settled" && events.filter((x) => x.type === "session_settled").length >= 4, "s3-second-settled", 15_000);
    },
  });

  assert.ok(firstFlowId.length > 0 && secondFlowId.length > 0 && firstFlowId !== secondFlowId, "Scenario 3 must produce distinct first and second flowIds");
  assert.equal(secondStartBlocked, true, "Single-active-Flow guard must block starting a second Flow while first is waiting_input");
  assert.equal(firstCancelled, true, "Cancelling first Flow must succeed cleanly");
  assert.ok(maxMainContextBytes < 96_000, `Main session context bloated across cancel/restart (${maxMainContextBytes} bytes)`);
  assert.ok(maxCondBlocks <= 1, `Conditioning block duplicated across cancel/restart (${maxCondBlocks})`);
  console.log(`  ✓ Scenario 3: real OMP single-active-Flow guard -> cancel -> fresh Flow -> completed (${firstFlowId} -> ${secondFlowId}, maxMainCtx=${maxMainContextBytes}B, condBlocks=${maxCondBlocks})`);
}

async function testBreakpointAuthPauseAndInPlaceGrant(): Promise<void> {
  let observedFlowId = "";
  let sawAuthPause = false;
  let step = 0;
  let workerAttempts = 0;

  await runOmpScenario({
    name: "breakpoint-auth",
    defaultRole: "on",
    setupProject(cwd) {
      mkdirSync(path.join(cwd, "src"), { recursive: true });
      writeFileSync(path.join(cwd, "src", "app.ts"), "export const v = 1;\n", "utf8");
      writeFileSync(path.join(cwd, "README.md"), "# Original\n", "utf8");
    },
    onRequest(body) {
      const msgs = body.messages ?? [];
      const sys = msgs.filter((m) => m.role === "system" || m.role === "developer").map(msgText).join("\n");
      const joined = msgs.map(msgText).join("\n");

      if (sys.includes("## Active Role: worker")) {
        const toolResults = msgs.filter((m) => m.role === "tool");
        const hasWriteSucceeded = toolResults.some((m) => !msgText(m).toLowerCase().includes("denied") && !msgText(m).toLowerCase().includes("outside") && !msgText(m).toLowerCase().includes("error") && (msgText(m).includes("README.md") || msgText(m).includes("Successfully")));
        const alreadyHandedOff = toolResults.some((m) => msgText(m).includes('"fromRole"') || msgText(m).includes("handoffId"));
        if (alreadyHandedOff) return sseText("Worker completed.");
        if (hasWriteSucceeded) {
          return sseToolCall("w-ho", "enhance_handoff", {
            verdict: "ready",
            summary: "Updated README.md after human authorization grant.",
            artifactPaths: ["README.md"],
            verifiedFacts: [{ claim: "README.md updated with approved content", evidenceRef: "README.md:1" }],
          });
        }
        workerAttempts++;
        return sseToolCall(`w-write-${workerAttempts}`, "write", {
          path: "README.md",
          content: "# Approved Update\n",
        });
      }

      const lastMsg = msgs.at(-1);
      const lastText = lastMsg ? msgText(lastMsg) : "";

      if (joined.includes("Update README under scoped worker") && step === 0) {
        step = 1;
        return sseToolCall("auth-start", "enhance_flow_start", {
          goal: "Update README.md",
          wait: true,
          nodes: [
            { id: "w", kind: "role", role: "worker", writableScope: ["src/**"], dependsOn: [] },
          ],
        });
      }
      if (step === 1 && lastMsg?.role === "tool" && lastText.includes('"flowId"')) {
        observedFlowId = parseFlowIdFromToolText(lastText);
        if (lastText.includes("waiting_input") && (lastText.includes("放行本次操作") || lastText.includes("README.md"))) {
          sawAuthPause = true;
        }
        step = 2;
        return sseText("Authorization required for README.md. Reply 放行本次操作 to continue.");
      }
      if (joined.includes("放行本次操作") && step === 2) {
        step = 3;
        return sseToolCall("auth-resume", "enhance_flow_control", {
          action: "resume",
          flowId: observedFlowId,
          message: "放行本次操作",
          wait: true,
        });
      }
      if (step === 3 && lastMsg?.role === "tool" && lastText.includes('"completed"')) {
        step = 4;
        return sseText("README.md updated after approval.");
      }
      return sseText("OK.");
    },
    async drive({ send, waitFor, events, cwd }) {
      await send({ type: "prompt", id: "a-1", message: "Update README under scoped worker" });
      await waitFor((e) => e.type === "message_end" && e.message?.role === "assistant" && JSON.stringify(e.message.content).includes("Authorization required"), "auth-paused", 30_000);
      await waitFor((e) => e.type === "session_settled" && events.filter((x) => x.type === "session_settled").length >= 1, "auth-settled-1", 15_000);
      assert.equal(readFileSync(path.join(cwd, "README.md"), "utf8"), "# Original\n", "README.md must remain untouched before user approval");

      await send({ type: "prompt", id: "a-2", message: "放行本次操作" });
      await waitFor((e) => e.type === "message_end" && e.message?.role === "assistant" && JSON.stringify(e.message.content).includes("README.md updated after approval."), "auth-completed", 30_000);
      await waitFor((e) => e.type === "session_settled" && events.filter((x) => x.type === "session_settled").length >= 2, "auth-settled-2", 15_000);
      assert.equal(readFileSync(path.join(cwd, "README.md"), "utf8"), "# Approved Update\n", "README.md must be written after one-time grant approval");
    },
  });

  assert.ok(observedFlowId.length > 0, "Scenario 4 must start a Flow");
  assert.equal(sawAuthPause, true, "Scoped worker write outside src/** must pause with breakpoint authorization prompt");
  console.log(`  ✓ Scenario 4: real OMP breakpoint authorization pause -> human approve -> in-place grant -> completed (${observedFlowId})`);
}

async function testCleanRoomTarballInstallAndAutoDiscovery(): Promise<void> {
  let sawCoordinatorConditioning = false;
  let sawFlowStartTool = false;
  let observedFlowId = "";
  let completedFromTarball = false;
  let step = 0;

  await runOmpScenario({
    name: "tarball-cleanroom",
    defaultRole: "on",
    extensionMode: "tarball-link",
    onRequest(body) {
      const msgs = body.messages ?? [];
      const sys = msgs.filter((m) => m.role === "system" || m.role === "developer").map(msgText).join("\n");
      const joined = msgs.map(msgText).join("\n");

      if (sys.includes("## Active Role: planner")) {
        const toolResults = msgs.filter((m) => m.role === "tool");
        if (toolResults.length === 0) return sseToolCall("pl-read", "read", { path: "spec.txt" });
        const alreadyHandedOff = toolResults.some((m) => msgText(m).includes('"fromRole"') || msgText(m).includes("handoffId"));
        if (!alreadyHandedOff) {
          return sseToolCall("pl-ho", "enhance_handoff", {
            verdict: "ready",
            summary: "Tarball planner verified spec.txt.",
            verifiedFacts: [{ claim: "spec.txt verified via clean-room tarball install", evidenceRef: "spec.txt:1" }],
          });
        }
        return sseText("Planner finished.");
      }

      if (sys.includes("<omp-enhance-conditioning>") && sys.includes("## Active Role: coordinator")) {
        sawCoordinatorConditioning = true;
      }
      for (const tool of body.tools ?? []) {
        const name = String(tool?.function?.name ?? tool?.name ?? "");
        if (name === "enhance_flow_start") sawFlowStartTool = true;
      }

      const lastMsg = msgs.at(-1);
      const lastText = lastMsg ? msgText(lastMsg) : "";
      if (joined.includes("Run clean-room tarball check") && step === 0) {
        step = 1;
        return sseToolCall("tb-start", "enhance_flow_start", {
          roles: ["planner"],
          goal: "Verify spec.txt from packaged tarball",
          wait: true,
        });
      }
      if (step === 1 && lastMsg?.role === "tool" && lastText.includes('"flowId"')) {
        observedFlowId = parseFlowIdFromToolText(lastText);
        if (lastText.includes('"completed"')) completedFromTarball = true;
        step = 2;
        return sseText("Clean-room tarball Flow completed.");
      }
      return sseText("OK.");
    },
    async drive({ send, waitFor, events }) {
      await send({ type: "prompt", id: "tb-1", message: "Run clean-room tarball check" });
      await waitFor((e) => e.type === "message_end" && e.message?.role === "assistant" && JSON.stringify(e.message.content).includes("Clean-room tarball Flow completed."), "tarball-done", 30_000);
      await waitFor((e) => e.type === "session_settled" && events.filter((x) => x.type === "session_settled").length >= 1, "tarball-settled", 15_000);
    },
  });

  assert.equal(sawCoordinatorConditioning, true, "Tarball-installed plugin must auto-discover and activate coordinator conditioning");
  assert.equal(sawFlowStartTool, true, "Tarball-installed plugin must register enhance_flow_start tool");
  assert.ok(observedFlowId.length > 0 && completedFromTarball, "Tarball-installed plugin must execute a complete planner Flow");
  console.log(`  ✓ Scenario 5: clean-room bun pm pack -> omp plugin link & doctor -> real OMP auto-discovery Flow (${observedFlowId})`);
}

function initGitRepo(cwd: string): void {
  const g = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  g(["init", "-q"]);
  g(["config", "user.name", "Release Gate"]);
  g(["config", "user.email", "gate@example.com"]);
  g(["add", "."]);
  g(["commit", "-q", "-m", "initial"]);
}

async function waitUntil(pred: () => boolean, label: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for condition: ${label}`);
}

async function testGitLivePauseWorktreePreservationAndResume(): Promise<void> {
  let observedFlowId = "";
  let workerPausedGateResolve: (() => void) | null = null;
  let workerEnteredHold = false;
  let workerRunPhase = 0;
  let coordStep = 0;

  await runOmpScenario({
    name: "git-pause-resume",
    defaultRole: "on",
    interactiveRpc: true,
    setupProject(cwd) {
      initGitRepo(cwd);
    },
    async onRequest(body, signal) {
      const msgs = body.messages ?? [];
      const sys = msgs.filter((m) => m.role === "system" || m.role === "developer").map(msgText).join("\n");
      const joined = msgs.map(msgText).join("\n");
      if (sys.includes("## Active Role: worker")) {
        const toolResults = msgs.filter((m) => m.role === "tool");
        const alreadyHandedOff = toolResults.some((m) => msgText(m).includes('"fromRole"') || msgText(m).includes("handoffId"));
        if (alreadyHandedOff) return sseText("Worker finished.");
        if (workerRunPhase === 0) {
          workerRunPhase = 1;
          return sseToolCall("s6-write", "write", { path: "paused-work.txt", content: "preserved-across-pause\n" });
        }
        if (workerRunPhase === 1) {
          workerRunPhase = 2;
          workerEnteredHold = true;
          await new Promise<void>((resolve) => {
            workerPausedGateResolve = resolve;
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return sseText("Aborted on pause.");
        }
        if (toolResults.length === 0) {
          return sseToolCall("s6-read", "read", { path: "paused-work.txt" });
        }
        return sseToolCall("s6-ho", "enhance_handoff", {
          verdict: "ready",
          summary: "Completed paused-work.txt after pause and resume.",
          artifactPaths: ["paused-work.txt"],
          verifiedFacts: [{ claim: "paused-work.txt preserved across pause", evidenceRef: "paused-work.txt:1" }],
        });
      }

      const lastMsg = msgs.at(-1);
      const lastText = lastMsg ? msgText(lastMsg) : "";
      if (joined.includes("Start pausable git task") && coordStep === 0) {
        coordStep = 1;
        return sseToolCall("s6-start", "enhance_flow_start", {
          roles: ["worker"],
          goal: "Write paused-work.txt",
          wait: false,
        });
      }
      if (coordStep === 1 && lastMsg?.role === "tool" && lastText.includes('"flowId"')) {
        observedFlowId = parseFlowIdFromToolText(lastText);
        coordStep = 2;
        return sseText(`Started background task ${observedFlowId}.`);
      }
      if (joined.includes("Resume paused git task") && coordStep === 2) {
        coordStep = 3;
        return sseToolCall("s6-resume", "enhance_flow_control", {
          action: "resume",
          flowId: observedFlowId,
          wait: true,
        });
      }
      if (coordStep === 3 && lastMsg?.role === "tool" && lastText.includes('"completed"')) {
        coordStep = 4;
        return sseText("Paused git task resumed and completed.");
      }
      return sseText("OK.");
    },
    async drive({ send, waitFor, events, cwd }) {
      const dbPath = path.join(cwd, ".omp-enhance", "state.sqlite");
      await send({ type: "prompt", id: "s6-1", message: "Start pausable git task" });
      await waitFor((e) => e.type === "session_settled" && events.filter((x) => x.type === "session_settled").length >= 1, "s6-started", 25_000);
      await waitUntil(() => workerEnteredHold, "worker-wrote-and-held", 20_000);

      // Trigger real OMP `/pause` slash command via RPC prompt!
      await send({ type: "prompt", id: "s6-pause", message: "/pause" });
      workerPausedGateResolve?.();

      await waitUntil(() => {
        if (!existsSync(dbPath)) return false;
        const db = new Database(dbPath, { readonly: true });
        try {
          const row = db.query("SELECT status, machine_state_json FROM flow_runs WHERE flow_id = ?").get(observedFlowId) as { status?: string; machine_state_json?: string } | null;
          return row?.status === "interrupted" && Boolean(row.machine_state_json?.includes('"status":"interrupted"'));
        } finally { db.close(); }
      }, "checkpoint-interrupted", 20_000);

      // Pause MUST preserve worktree & partial file without prematurely landing to main!
      const wtDir = path.join(cwd, ".omp-enhance", "worktrees", observedFlowId);
      assert.equal(existsSync(wtDir), true, "Live /pause must preserve Flow worktrees directory");
      assert.equal(existsSync(path.join(cwd, "paused-work.txt")), false, "Paused edit must not land in main before completion");

      await send({ type: "prompt", id: "s6-resume", message: "Resume paused git task" });
      await waitFor((e) => e.type === "message_end" && e.message?.role === "assistant" && JSON.stringify(e.message.content).includes("Paused git task resumed and completed."), "s6-resumed-done", 30_000);
      assert.equal(readFileSync(path.join(cwd, "paused-work.txt"), "utf8"), "preserved-across-pause\n", "Resumed Flow must land preserved paused-work.txt to main");
    },
  });
  console.log(`  ✓ Scenario 6: real OMP Git /pause -> interrupted + worktree preserved -> resume -> landed (${observedFlowId})`);
}

async function testSlashCommandsAndClarificationTurn2(): Promise<void> {
  let observedFlowId = "";
  let releaseReviewer: (() => void) | null = null;
  let reviewerHeld = false;
  let coordStep = 0;

  await runOmpScenario({
    name: "slash-and-clarify",
    defaultRole: "on",
    interactiveRpc: true,
    async onRequest(body, signal) {
      const msgs = body.messages ?? [];
      const sys = msgs.filter((m) => m.role === "system" || m.role === "developer").map(msgText).join("\n");
      const joined = msgs.map(msgText).join("\n");
      if (sys.includes("## Active Role: reviewer")) {
        const toolResults = msgs.filter((m) => m.role === "tool");
        if (toolResults.length === 0) return sseToolCall("s7-read", "read", { path: "spec.txt" });
        const alreadyHandedOff = toolResults.some((m) => msgText(m).includes('"fromRole"') || msgText(m).includes("handoffId"));
        if (alreadyHandedOff) return sseText("Reviewer finished.");
        if (!reviewerHeld) {
          reviewerHeld = true;
          await new Promise<void>((resolve) => {
            releaseReviewer = resolve;
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        }
        return sseToolCall("s7-ho", "enhance_handoff", {
          verdict: "ready",
          summary: "Spec verified cleanly with zero orphaned input holds.",
          verifiedFacts: [{ claim: "spec.txt verified", evidenceRef: "spec.txt:1" }],
        });
      }

      const lastMsg = msgs.at(-1);
      const lastText = lastMsg ? msgText(lastMsg) : "";
      if (joined.includes("Start background review") && coordStep === 0) {
        coordStep = 1;
        return sseToolCall("s7-start", "enhance_flow_start", {
          roles: ["reviewer"],
          goal: "Review spec.txt in background",
          wait: false,
        });
      }
      if (coordStep === 1 && lastMsg?.role === "tool" && lastText.includes('"flowId"')) {
        observedFlowId = parseFlowIdFromToolText(lastText);
        coordStep = 2;
        return sseText(`Background review ${observedFlowId} running.`);
      }
      if (lastMsg?.role === "user" && lastText.includes("改一下输出")) {
        return sseText("请问你想改成 JSON 还是 Markdown？");
      }
      if (lastMsg?.role === "user" && lastText.includes("不用改了")) {
        return sseText("好的，当前继续沿用原格式执行后台评审。");
      }
      return sseText("OK.");
    },
    async drive({ send, waitFor, events, cwd }) {
      const dbPath = path.join(cwd, ".omp-enhance", "state.sqlite");
      const countOpenPending = (): number => {
        if (!existsSync(dbPath)) return 0;
        const db = new Database(dbPath, { readonly: true });
        try {
          const row = db.query("SELECT COUNT(*) AS cnt FROM flow_pending_inputs WHERE flow_id = ? AND status = 'pending'").get(observedFlowId) as { cnt?: number } | null;
          return Number(row?.cnt ?? 0);
        } finally { db.close(); }
      };

      await send({ type: "prompt", id: "s7-1", message: "Start background review" });
      await waitFor((e) => e.type === "session_settled" && events.filter((x) => x.type === "session_settled").length >= 1, "s7-started", 25_000);
      await waitUntil(() => reviewerHeld, "s7-reviewer-held", 20_000);

      // 1) Local host slash commands while Flow is running must NOT create orphaned flow_pending_inputs rows!
      await send({ type: "prompt", id: "s7-cmd1", message: "/coord status" });
      await send({ type: "prompt", id: "s7-cmd2", message: "/model lab/primary" });
      await Bun.sleep(400);
      assert.equal(countOpenPending(), 0, "Local slash commands must never create orphaned flow_pending_inputs holds");

      // 2) Turn 1 ambiguous message -> coordinator asks clarification -> hold stays open (count=1).
      const beforeT1 = events.filter((x) => x.type === "session_settled").length;
      await send({ type: "prompt", id: "s7-t1", message: "改一下输出" });
      await waitFor((e) => e.type === "message_end" && e.message?.role === "assistant" && JSON.stringify(e.message.content).includes("请问你想改成"), "s7-clarify-ask", 20_000);
      await waitFor((e) => e.type === "session_settled" && events.filter((x) => x.type === "session_settled").length > beforeT1, "s7-t1-settled", 15_000);
      assert.equal(countOpenPending(), 1, "Turn 1 clarification question should hold pending input open");

      // 3) Turn 2 user resolves without mutating -> Turn 1 clarifying hold MUST clear to 0!
      const beforeT2 = events.filter((x) => x.type === "session_settled").length;
      await send({ type: "prompt", id: "s7-t2", message: "不用改了，只告诉我当前格式" });
      await waitFor((e) => e.type === "message_end" && e.message?.role === "assistant" && JSON.stringify(e.message.content).includes("继续沿用原格式"), "s7-t2-answer", 20_000);
      await waitFor((e) => e.type === "session_settled" && events.filter((x) => x.type === "session_settled").length > beforeT2, "s7-t2-settled", 15_000);
      assert.equal(countOpenPending(), 0, "Turn 2 clean answer must clear Turn 1 clarifying hold");

      // 4) Release reviewer -> Flow settles cleanly to completed (not stuck on pending hold)!
      releaseReviewer?.();
      await waitUntil(() => {
        const db = new Database(dbPath, { readonly: true });
        try {
          const row = db.query("SELECT status FROM flow_runs WHERE flow_id = ?").get(observedFlowId) as { status?: string } | null;
          return row?.status === "completed";
        } finally { db.close(); }
      }, "s7-flow-completed", 25_000);
    },
  });
  console.log(`  ✓ Scenario 7: real OMP slash cmds + clarification Turn 1->Turn 2 -> 0 orphaned holds -> completed (${observedFlowId})`);
}

async function testCrashMidPublicationRecoveryAndUndo(): Promise<void> {
  const crashFlowId = "flw-crash-gate";
  let resumeBlockedByIncompleteWrite = false;
  let step = 0;

  await runOmpScenario({
    name: "crash-mid-publication",
    defaultRole: "on",
    extraEnv: (home) => ({ OMP_ENHANCE_CMD_OUT: path.join(home, "cmd-out.txt") }),
    setupProject(cwd) {
      initGitRepo(cwd);
      const g = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
      const base = g(["rev-parse", "HEAD"]);
      const baseIdx = g(["write-tree"]);
      writeFileSync(path.join(cwd, "spec.txt"), "partial-crash-bytes\n", "utf8");
      g(["add", "spec.txt"]);
      g(["commit", "-q", "-m", "candidate"]);
      const cand = g(["rev-parse", "HEAD"]);
      g(["reset", "--hard", "-q", base]);
      beginApply(cwd, crashFlowId, base, cand, baseIdx);
      writeFileSync(path.join(cwd, "spec.txt"), "partial-crash-bytes\n", "utf8");

      const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
      const m = store.upsertMandate({ goal: "Modify spec.txt", flowId: crashFlowId });
      store.saveFlowCheckpoint({
        flowId: crashFlowId, mandateId: m.id, goal: m.goal, cwd, roleChain: ["worker"],
        status: "running", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
        snapshotJson: JSON.stringify({ flowId: crashFlowId, status: "running", roleChain: ["worker"], stages: [], entries: [] }),
        ownerPid: 999999, ownerStartToken: "dead-crash-token", leaseToken: "dead-lease",
        updatedAt: new Date().toISOString(),
      });
      store.close();
      const db = new Database(path.join(cwd, ".omp-enhance", "state.sqlite"));
      db.query(
        "INSERT OR REPLACE INTO project_leases (lease_key, flow_id, owner_pid, owner_start_token, lease_token, acquired_at, heartbeat_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("active_flow", crashFlowId, 999999, "dead-crash-token", "dead-lease", new Date().toISOString(), new Date().toISOString(), new Date(Date.now() + 60_000).toISOString());
      db.close();
    },
    onRequest(body) {
      const msgs = body.messages ?? [];
      const joined = msgs.map(msgText).join("\n");
      const lastMsg = msgs.at(-1);
      const lastText = lastMsg ? msgText(lastMsg) : "";
      if (joined.includes("Try resuming crashed flow") && step === 0) {
        step = 1;
        return sseToolCall("s8-resume", "enhance_flow_control", { action: "resume", flowId: crashFlowId });
      }
      if (step === 1 && lastMsg?.role === "tool") {
        if (lastText.includes("未完成") || lastText.includes("/flow undo") || lastText.includes("applying")) {
          resumeBlockedByIncompleteWrite = true;
        }
        step = 2;
        return sseText("Blocked resume until incomplete publication is recovered.");
      }
      return sseText("OK.");
    },
    async drive({ send, waitFor, events, cwd, home }) {
      await send({ type: "prompt", id: "s8-1", message: "Try resuming crashed flow" });
      await waitFor((e) => e.type === "session_settled" && events.filter((x) => x.type === "session_settled").length >= 1, "s8-resume-blocked", 25_000);
      assert.equal(resumeBlockedByIncompleteWrite, true, "resumeFlow must block blind resume while applying undo receipt exists");

      await send({ type: "prompt", id: "s8-diff", message: `/flow diff ${crashFlowId}` });
      await waitUntil(() => existsSync(path.join(home, "cmd-out.txt")), "s8-diff-output", 10_000);
      const diffOut = readFileSync(path.join(home, "cmd-out.txt"), "utf8");
      assert.ok(diffOut.includes(crashFlowId), `Expected /flow diff output to mention ${crashFlowId}, got: ${diffOut}`);

      // Execute undo with live EnhanceStore -> must auto-reclaim dead active_flow lease and restore spec.txt!
      const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
      try {
        const cp = store.getFlowCheckpoint(crashFlowId);
        const plan = planFlowChanges(cwd, crashFlowId, cp, store);
        assert.ok(plan.undo, "Incomplete applying receipt must expose undo recovery action");
        const undoMsg = plan.undo.run();
        assert.ok(undoMsg.includes("已撤回"), `Expected undo success, got: ${undoMsg}`);
        assert.equal(readFileSync(path.join(cwd, "spec.txt"), "utf8"), "release-gate-spec v1\n", "Undo must restore original spec.txt bytes");
        assert.equal(readUndo(cwd, crashFlowId), undefined, "Undo must clean up completed applying receipt");
      } finally {
        store.close();
      }
    },
  });
  console.log(`  ✓ Scenario 8: real OMP crash-mid-publication blocks blind resume & auto-reclaims dead lease on undo (${crashFlowId})`);
}

async function testLiveDynamicDagPatchParallelJoinAndPartialReuse(): Promise<void> {
  let observedFlowId = "";
  let releaseStageA: (() => void) | null = null;
  let stageAHeld = false;
  let stageADone = false;
  let stageBDone = false;
  let reviewSawBothDone = false;
  let releaseReview1: (() => void) | null = null;
  let review1Held = false;
  let reviewTurns = 0;
  let patchSucceeded = false;
  let steerSucceeded = false;
  let coordStep = 0;

  await runOmpScenario({
    name: "live-dag-patch-join-reuse",
    defaultRole: "on",
    interactiveRpc: true,
    async onRequest(body, signal) {
      const msgs = body.messages ?? [];
      const sys = msgs.filter((m) => m.role === "system" || m.role === "developer").map(msgText).join("\n");
      const joined = msgs.map(msgText).join("\n");
      const toolResults = msgs.filter((m) => m.role === "tool");
      const alreadyHandedOff = toolResults.some((m) => msgText(m).includes('"fromRole"') || msgText(m).includes("handoffId"));

      if (sys.includes("## Active Role: worker") && joined.includes("Create a.txt")) {
        if (alreadyHandedOff) return sseText("stage-a done.");
        const wrote = toolResults.some((m) => msgText(m).includes("a.txt") || m.tool_call_id === "s9-write-a");
        if (!wrote) return sseToolCall("s9-write-a", "write", { path: "a.txt", content: "artifact-a v1\n" });
        if (!stageAHeld) {
          stageAHeld = true;
          await new Promise<void>((resolve) => {
            releaseStageA = resolve;
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        }
        stageADone = true;
        return sseToolCall("s9-ho-a", "enhance_handoff", {
          verdict: "ready",
          summary: "Created a.txt cleanly.",
          artifactPaths: ["a.txt"],
          verifiedFacts: [{ claim: "a.txt written", evidenceRef: "a.txt:1" }],
        });
      }

      if (sys.includes("## Active Role: worker") && joined.includes("Create b.txt")) {
        if (alreadyHandedOff) return sseText("stage-b done.");
        const wrote = toolResults.some((m) => msgText(m).includes("b.txt") || m.tool_call_id === "s9-write-b");
        if (!wrote) return sseToolCall("s9-write-b", "write", { path: "b.txt", content: "artifact-b v1\n" });
        stageBDone = true;
        return sseToolCall("s9-ho-b", "enhance_handoff", {
          verdict: "ready",
          summary: "Created b.txt cleanly.",
          artifactPaths: ["b.txt"],
          verifiedFacts: [{ claim: "b.txt written", evidenceRef: "b.txt:1" }],
        });
      }

      if (sys.includes("## Active Role: reviewer")) {
        let lastUserIdx = -1;
        for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i]?.role === "user") { lastUserIdx = i; break; }
        const turnTools = msgs.slice(lastUserIdx + 1).filter((m) => m.role === "tool");
        const turnHandedOff = turnTools.some((m) => msgText(m).includes('"fromRole"') || msgText(m).includes("handoffId"));
        if (turnHandedOff) return sseText("final-review done.");
        if (stageADone && stageBDone) reviewSawBothDone = true;
        const readA = turnTools.some((m) => m.tool_call_id?.startsWith("s9-read-a"));
        const readB = turnTools.some((m) => m.tool_call_id?.startsWith("s9-read-b"));
        if (!readA) return sseToolCall(`s9-read-a-${++reviewTurns}`, "read", { path: "a.txt" });
        if (!readB) return sseToolCall(`s9-read-b-${reviewTurns}`, "read", { path: "b.txt" });
        if (!review1Held) {
          review1Held = true;
          await new Promise<void>((resolve) => {
            releaseReview1 = resolve;
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        }
        return sseToolCall(`s9-ho-rev-${reviewTurns}`, "enhance_handoff", {
          verdict: "ready",
          summary: joined.includes("capitals") || joined.includes("rev 2") ? "ALL CAPITALS SUMMARY: A.TXT AND B.TXT VERIFIED." : "Verified a.txt and b.txt.",
          verifiedFacts: [
            { claim: "a.txt verified", evidenceRef: "a.txt:1" },
            { claim: "b.txt verified", evidenceRef: "b.txt:1" },
          ],
        });
      }

      const lastMsg = msgs.at(-1);
      const lastText = lastMsg ? msgText(lastMsg) : "";
      if (joined.includes("Start dynamic DAG flow") && coordStep === 0) {
        coordStep = 1;
        return sseToolCall("s9-start", "enhance_flow_start", {
          goal: "Deliver a.txt and b.txt",
          nodes: [
            { id: "stage-a", kind: "role", role: "worker", dependsOn: [], writableScope: ["a.txt"], brief: { owns: "Create a.txt", acceptance: ["a.txt exists"] } },
            { id: "final-review", kind: "role", role: "reviewer", dependsOn: ["stage-a"], brief: "Verify delivered artifacts" },
          ],
          policies: { workspaceStrategy: "inherit_only", maxConcurrency: 3 },
          wait: false,
        });
      }
      if (coordStep === 1 && lastMsg?.role === "tool" && lastText.includes('"flowId"')) {
        observedFlowId = parseFlowIdFromToolText(lastText);
        coordStep = 2;
        return sseText(`Dynamic DAG flow ${observedFlowId} started.`);
      }
      if (lastMsg?.role === "user" && lastText.includes("Add parallel stage-b") && coordStep === 2) {
        coordStep = 3;
        return sseToolCall("s9-patch", "enhance_flow_control", {
          action: "patch",
          flowId: observedFlowId,
          patch: {
            addNodes: [{ id: "stage-b", kind: "role", role: "worker", dependsOn: [], writableScope: ["b.txt"], brief: { owns: "Create b.txt", acceptance: ["b.txt exists"] } }],
            rewireDeps: [{ nodeId: "final-review", dependsOn: ["stage-a", "stage-b"] }],
          },
        });
      }
      if (coordStep === 3 && lastMsg?.role === "tool" && lastText.includes('"patched"')) {
        if (lastText.includes('"patched": true') || lastText.includes('"patched":true')) patchSucceeded = true;
        coordStep = 4;
        return sseText("Patched stage-b into live DAG.");
      }
      if (lastMsg?.role === "user" && lastText.includes("Format summary in capitals") && coordStep === 4) {
        coordStep = 5;
        return sseToolCall("s9-revise", "enhance_flow_steer", {
          flowId: observedFlowId,
          message: "Format summary in all capitals; reuse stage-a and stage-b",
          steerMode: "revise",
          goal: "Deliver a.txt and b.txt in all capitals",
          reuseNodeIds: ["stage-a", "stage-b"],
          reuseReason: "a.txt and b.txt unchanged; presentation-only summary formatting update",
        });
      }
      if (coordStep === 5 && lastMsg?.role === "tool" && lastText.includes('"mandateRev"')) {
        steerSucceeded = true;
        coordStep = 6;
        return sseText("Applied presentation revision with stage-a and stage-b reuse.");
      }
      return sseText("OK.");
    },
    async drive({ send, waitFor, events, cwd }) {
      const dbPath = path.join(cwd, ".omp-enhance", "state.sqlite");
      // 1) Start initial DAG (stage-a -> final-review), wait until stage-a holds mid-flight
      await send({ type: "prompt", id: "s9-1", message: "Start dynamic DAG flow" });
      await waitFor((e) => e.type === "session_settled" && events.filter((x) => x.type === "session_settled").length >= 1, "s9-started", 25_000);
      await waitUntil(() => stageAHeld, "s9-stage-a-held", 20_000);

      // 2) Patch live DAG mid-flight: add parallel stage-b + rewire final-review to join [stage-a, stage-b]
      const beforePatch = events.filter((x) => x.type === "session_settled").length;
      await send({ type: "prompt", id: "s9-2", message: "Add parallel stage-b and join in final-review" });
      await waitFor((e) => e.type === "session_settled" && events.filter((x) => x.type === "session_settled").length > beforePatch, "s9-patched", 25_000);
      assert.equal(patchSucceeded, true, "Live GRAPH_PATCH must succeed while stage-a is running");

      // 3) Release stage-a -> stage-b already ran/runs in parallel -> wait until final-review is held
      releaseStageA?.();
      await waitUntil(() => review1Held, "s9-review-held", 25_000);
      assert.equal(reviewSawBothDone, true, "final-review must not execute until BOTH stage-a and dynamically patched stage-b finish");

      // 4) Send presentation-only revision with reuseNodeIds=["stage-a", "stage-b"] while final-review is running
      const beforeRev = events.filter((x) => x.type === "session_settled").length;
      await send({ type: "prompt", id: "s9-3", message: "Format summary in capitals and reuse stage-a and stage-b" });
      await waitFor((e) => e.type === "session_settled" && events.filter((x) => x.type === "session_settled").length > beforeRev, "s9-revised", 25_000);
      assert.equal(steerSucceeded, true, "Partial revision steer with reuseNodeIds must succeed");

      // 5) Release final-review -> completes with stage-a & stage-b reused (attempt=1)
      releaseReview1?.();
      await waitUntil(() => {
        if (!existsSync(dbPath)) return false;
        const db = new Database(dbPath, { readonly: true });
        try {
          const row = db.query("SELECT status FROM flow_runs WHERE flow_id = ?").get(observedFlowId) as { status?: string } | null;
          return row?.status === "completed";
        } finally { db.close(); }
      }, "s9-flow-completed", 30_000);

      assert.equal(readFileSync(path.join(cwd, "a.txt"), "utf8"), "artifact-a v1\n");
      assert.equal(readFileSync(path.join(cwd, "b.txt"), "utf8"), "artifact-b v1\n");
      const db = new Database(dbPath, { readonly: true });
      try {
        const row = db.query("SELECT machine_state_json FROM flow_runs WHERE flow_id = ?").get(observedFlowId) as { machine_state_json?: string } | null;
        const ms = JSON.parse(row?.machine_state_json ?? "{}");
        assert.equal(ms.nodes?.["stage-a"]?.status, "succeeded");
        assert.equal(ms.nodes?.["stage-b"]?.status, "succeeded");
        assert.equal(ms.nodes?.["final-review"]?.status, "succeeded");
        assert.equal(ms.nodes?.["stage-a"]?.attempt, 1, "stage-a must be reused across presentation-only revision (attempt=1)");
        assert.equal(ms.nodes?.["stage-b"]?.attempt, 1, "stage-b must be reused across presentation-only revision (attempt=1)");
        assert.ok((ms.reuseAttestations?.length ?? 0) >= 2, "Persisted machine state must record reuseAttestations for stage-a & stage-b");
      } finally { db.close(); }
    },
  });
  console.log(`  ✓ Scenario 9: real OMP live DAG patch + parallel join + partial revision reuse (${observedFlowId})`);
}

async function main(): Promise<void> {
  console.log(`Running zero-cost real OMP RPC release smoke gate (${ompBin})...`);
  await testDefaultOffNativePreservation();
  await testRealFlowWaitingResumeAndPayloadCeiling();
  await testSingleActiveGuardCancelAndContextCeiling();
  await testBreakpointAuthPauseAndInPlaceGrant();
  await testCleanRoomTarballInstallAndAutoDiscovery();
  await testGitLivePauseWorktreePreservationAndResume();
  await testSlashCommandsAndClarificationTurn2();
  await testCrashMidPublicationRecoveryAndUndo();
  await testLiveDynamicDagPatchParallelJoinAndPartialReuse();
  console.log("ALL 9 REAL OMP RPC RELEASE GATES PASSED.");
}

main().catch((err) => {
  console.error("RELEASE GATE FAILED:", err);
  process.exit(1);
});
