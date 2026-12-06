import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import "./phase69-task-anchors.ts";
import "./phase69-transcript-query.ts";
import "./phase69-tool-observation.ts";

test("the real OMP provider receives the restored task anchor and the annotated read result", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "phase69-loopback-"));
  const cwd = path.join(root, "project"), config = path.join(root, ".omp/agent");
  const messages: Array<Array<{ role: string; content: unknown }>> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (!req.url.endsWith("/chat/completions")) return Response.json({ data: [] });
      const body = await req.json();
      const stage = JSON.stringify(body.messages).includes("phase69-stage-input");
      if (stage) messages.push(body.messages);
      const read = stage && messages.length === 1;
      const delta = read ? { role: "assistant", tool_calls: [{
        index: 0, id: "phase69-read", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "page.json" }) },
      }] } : { role: "assistant", content: "done" };
      const chunk = (delta: object, finish_reason: string | null) => "data: " + JSON.stringify({
        id: "phase69", object: "chat.completion.chunk", created: 1, model: "primary", choices: [{ index: 0, delta, finish_reason }],
      }) + "\n\n";
      return new Response(chunk(delta, null) + chunk({}, read ? "tool_calls" : "stop") + "data: [DONE]\n\n",
        { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  try {
    mkdirSync(cwd);
    mkdirSync(config, { recursive: true });
    writeFileSync(path.join(cwd, "page.json"), JSON.stringify({ item: "phase69-first-item", has_more: true }));
    writeFileSync(path.join(config, "config.yml"), "modelRoles: {default: lab/primary}\nadvisor: {enabled: false}\n");
    writeFileSync(path.join(config, "models.yml"), [
      "providers:", "  lab:", `    baseUrl: http://127.0.0.1:${server.port}/v1`, "    api: openai-completions", "    apiKey: synthetic",
      "    models:", "      - {id: primary, name: primary, contextWindow: 131072, maxTokens: 8192}",
    ].join("\n"));
    const bin = process.env.OMP_COMMAND ?? path.join(homedir(), ".local/bin/omp");
    const proc = Bun.spawn([bin, "--mode", "rpc", "--model", "lab/primary", "--no-ui", "--offline", "--no-session",
      "--no-skills", "--no-rules", "--no-context-files", "--no-lsp", "--no-title", "--no-extensions",
      "-e", path.join(import.meta.dir, "phase69-stage-host.ts")], {
      cwd, env: { PATH: process.env.PATH, HOME: root, OMP_ENHANCE_HOME: root }, stdin: "ignore", stdout: "ignore", stderr: "pipe",
    });
    const timer = setTimeout(() => proc.kill("SIGKILL"), 25_000);
    try {
      const [code, diagnostic] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      expect(code, diagnostic).toBe(0);
      const outcome = await Bun.file(path.join(cwd, "probe-result.json")).json();
      expect(outcome.error).toBeUndefined();
      const first = JSON.stringify(messages[0]);
      expect(first).toContain("phase69-native-summary");
      expect(first.match(/<omp-enhance-task-anchor>/g)).toHaveLength(1);
      expect(first.indexOf("phase69-native-summary")).toBeLessThan(first.indexOf("<omp-enhance-task-anchor>"));
      expect(first).toContain("phase69-anchor-constraint");
      const tool = messages[1]?.find(message => message.role === "tool");
      expect(JSON.stringify(tool?.content)).toContain("phase69-first-item");
      expect(JSON.stringify(tool?.content)).toContain("[omp-enhance observation]");
      expect(outcome.calls.find((call: { toolName: string }) => call.toolName === "read")?.observationSignals).toEqual(["partial_pagination"]);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    await server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
