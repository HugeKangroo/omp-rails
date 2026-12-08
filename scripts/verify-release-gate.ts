/**
 * Zero-API-cost release smoke gate against the REAL installed `omp` binary (--mode rpc --no-ui --offline)
 * using a deterministic local loopback OpenAI-compatible SSE server.
 *
 * Verifies real OMP TypeBox validation, real child `createAgentSession` spawning,
 * waiting_input receipt expansion on user reply (P0-2), proxy/resume without stale `cwd=` (P0-1),
 * bounded Flow payloads (no `finalState`/`roleSnapshots`/`outputTail` leakage),
 * single `<omp-enhance-conditioning>` block, and untouched native defaultRole="off" mode.
 *
 * Run: `bun run check:e2e`
 */
import assert from "node:assert/strict";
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

async function runOmpScenario(input: {
  name: string;
  defaultRole: "off" | "on";
  onRequest: (body: { messages?: ChatMsg[]; tools?: any[] }) => Response;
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
      reqTrace.push(`req#${reqTrace.length + 1} msgs=${msgs.length} lastRole=${last?.role} lastPreview=${msgText(last ?? {}).slice(0, 140).replace(/\n/g, " ")}`);
      return input.onRequest(body);
    },
  });
  try {
    mkdirSync(cwd, { recursive: true });
    mkdirSync(config, { recursive: true });
    writeFileSync(path.join(cwd, "spec.txt"), "release-gate-spec v1\n", "utf8");
    writeFileSync(lock, JSON.stringify({ settings: { "omp-enhance": { defaultRole: input.defaultRole, supervisorEnabled: false } } }));
    writeFileSync(path.join(config, "config.yml"), "modelRoles: {default: lab/primary}\nadvisor: {enabled: false}\n");
    writeFileSync(path.join(config, "models.yml"), [
      "providers:", "  lab:", `    baseUrl: http://127.0.0.1:${server.port}/v1`, "    api: openai-completions", "    apiKey: synthetic",
      "    models:", "      - {id: primary, name: primary, contextWindow: 131072, maxTokens: 8192}",
    ].join("\n"));

    const cmd = [ompBin, "--mode", "rpc", "--no-ui", "--model", "lab/primary", "--offline",
      "--no-session", "--no-skills", "--no-rules", "--no-context-files", "--no-lsp", "--no-title", "--no-extensions", "-e", root];
    const child = Bun.spawn(cmd, {
      cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe",
      env: { HOME: home, TMPDIR: home, PATH: process.env.PATH, OMP_ENHANCE_HOME: home, OMP_ENHANCE_PLUGIN_LOCK_PATH: lock },
    });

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

      // Verify real OMP tool schemas never advertise removed `cwd` on enhance_flow_* tools.
      for (const tool of body.tools ?? []) {
        const name = String(tool?.function?.name ?? tool?.name ?? "");
        const props = tool?.function?.parameters?.properties ?? tool?.parameters?.properties ?? {};
        if (name.startsWith("enhance_flow_") && Object.prototype.hasOwnProperty.call(props, "cwd")) {
          sawStaleCwdSchema = true;
        }
      }

      // Coordinator / foreground requests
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
        try {
          const parsed = JSON.parse(lastText);
          observedFlowId = String(parsed.flowId ?? "");
        } catch {
          observedFlowId = /"flowId"\s*:\s*"([^"]+)"/.exec(lastText)?.[1] ?? "";
        }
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
  assert.equal(sawStaleCwdHint, false, "P0-1: no stale cwd= parameter in enhance_flow_control instruction");
  assert.equal(sawForbiddenPayloadKey, false, "Context isolation: no finalState/roleSnapshots/outputTail leaked into main session");
  assert.ok(maxToolResultBytes <= 32_768, `Tool result exceeded 32KB L1 ceiling (${maxToolResultBytes} bytes)`);
  assert.ok(maxCondBlocks <= 1, `Expected <=1 <omp-enhance-conditioning> block across 3 turns, saw ${maxCondBlocks}`);
  console.log(`  ✓ Scenario 2: real OMP RPC start -> waiting_input -> user reply -> resume -> completed (${observedFlowId}, maxToolResult=${maxToolResultBytes}B, condBlocks=${maxCondBlocks})`);
}

async function main(): Promise<void> {
  console.log(`Running zero-cost real OMP RPC release smoke gate (${ompBin})...`);
  await testDefaultOffNativePreservation();
  await testRealFlowWaitingResumeAndPayloadCeiling();
  console.log("ALL REAL OMP RPC RELEASE GATES PASSED.");
}

main().catch((err) => {
  console.error("RELEASE GATE FAILED:", err);
  process.exit(1);
});
