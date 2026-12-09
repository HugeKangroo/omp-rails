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
 *
 * Run: `bun run check:e2e`
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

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
  setupProject?: (cwd: string) => void;
  onRequest: (body: { messages?: ChatMsg[]; tools?: any[] }) => Response | Promise<Response>;
  drive: (ctx: {
    send: (cmd: object) => Promise<void>;
    waitFor: (pred: (ev: any) => boolean, label: string, timeoutMs?: number) => Promise<any>;
    events: any[];
    cwd: string;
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
      return await input.onRequest(body);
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
      cmd = [ompBin, "--mode", "rpc", "--no-ui", "--model", "lab/primary", "--offline",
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
      await input.drive({ send, waitFor, events, cwd });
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

async function main(): Promise<void> {
  console.log(`Running zero-cost real OMP RPC release smoke gate (${ompBin})...`);
  await testDefaultOffNativePreservation();
  await testRealFlowWaitingResumeAndPayloadCeiling();
  await testSingleActiveGuardCancelAndContextCeiling();
  await testBreakpointAuthPauseAndInPlaceGrant();
  await testCleanRoomTarballInstallAndAutoDiscovery();
  console.log("ALL 5 REAL OMP RPC RELEASE GATES PASSED.");
}

main().catch((err) => {
  console.error("RELEASE GATE FAILED:", err);
  process.exit(1);
});
