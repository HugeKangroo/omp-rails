// Run with bun scripts/probe-phase59-host.ts. Real OMP RPC, synthetic loopback model.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const home = mkdtempSync(path.join(tmpdir(), "phase59-omp-"));
const cwd = path.join(home, "project"), config = path.join(home, ".omp/agent");
const lock = path.join(home, "plugins.json");
const answer = "我现在就调用工具检查项目。";
let requests = 0;
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    if (!req.url.endsWith("/chat/completions")) return Response.json({ data: [] });
    // OMP also sends provider capability probes that are outside the agent turn.
    const body = await req.json() as { messages?: unknown[] };
    const foreground = JSON.stringify(body.messages).includes("Check the project");
    if (foreground) requests++;
    const chunk = (delta: object, finish_reason: string | null) => "data: " + JSON.stringify({
      id: "test", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "primary",
      choices: [{ index: 0, delta, finish_reason }],
    }) + "\n\n";
    return new Response(chunk({ role: "assistant", content: foreground ? answer : "391" }, null) + chunk({}, "stop") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  },
});
try {
  mkdirSync(cwd);
  mkdirSync(config, { recursive: true });
  writeFileSync(lock, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "on" } } }));
  writeFileSync(path.join(config, "config.yml"), "modelRoles: {default: lab/primary}\nadvisor: {enabled: false}\n");
  writeFileSync(path.join(config, "models.yml"), [
    "providers:", "  lab:", `    baseUrl: http://127.0.0.1:${server.port}/v1`, "    api: openai-completions", "    apiKey: synthetic",
    "    models:", "      - {id: primary, name: primary, contextWindow: 131072, maxTokens: 8192}",
  ].join("\n"));
  const cmd = [process.env.OMP_COMMAND ?? "omp", "--mode", "rpc", "--no-ui", "--model", "lab/primary", "--offline",
    "--no-session", "--no-skills", "--no-rules", "--no-context-files", "--no-lsp", "--no-title", "--no-extensions", "-e", root];
  const child = Bun.spawn(cmd, {
    cwd, stdin: "pipe", stdout: "pipe", stderr: "inherit",
    env: { HOME: home, TMPDIR: home, PATH: process.env.PATH, OMP_ENHANCE_HOME: home, OMP_ENHANCE_PLUGIN_LOCK_PATH: lock },
  });
  const events: string[] = [], notices: string[] = [];
  let replies = 0;
  const timeout = setTimeout(() => child.kill("SIGKILL"), 20_000);
  try {
    child.stdin.write(JSON.stringify({ type: "prompt", id: "turn", message: "Check the project" }) + "\n");
    await child.stdin.flush();
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const bytes of child.stdout) {
      buffer += decoder.decode(bytes, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith("{")) continue;
        const event = JSON.parse(line);
        events.push(event.type);
        if (event.type === "message_end" && event.message?.role === "assistant") {
          replies++;
          assert.equal(event.message.stopReason, "stop");
          assert(JSON.stringify(event.message.content).includes(answer));
        }
        if (event.type === "message_end" && event.message?.customType === "omp-enhance" && event.message.display) {
          assert.equal(event.message.excludeFromContext, true);
          notices.push(String(event.message.content));
        }
      }
      if (events.includes("session_settled")) break;
    }
    assert(events.includes("session_settled"), events.join(", "));
    assert.equal(events.filter(type => type === "agent_end").length, 1);
    assert.equal(replies, 1);
    assert(!events.includes("tool_execution_start"));
    assert.equal(requests, 1);
    assert.equal(notices.length, 1, JSON.stringify({ events, notices }));
    assert.match(notices[0]!, /本轮未执行工具调用/);
    console.info("OMP RPC", { requests, events, notices });
  } finally {
    clearTimeout(timeout);
    child.kill();
    await child.exited;
  }
} finally {
  await server.stop(true);
  rmSync(home, { recursive: true, force: true });
}
