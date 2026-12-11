/**
 * Zero-API-cost v2 release smoke gate against the REAL installed `omp` binary
 * (--mode rpc --no-ui --offline) using a deterministic local loopback OpenAI-compatible SSE server.
 *
 * Scenarios verified against real OMP 19.4.9:
 *   1. mode="off" zero intrusion (no <omp-rails-playbook> injection, harness tools hidden).
 *   2. Template `implement`: real ctx.startAgent -> isolated git worktree -> real fastVerify ->
 *      zero-history blind-review -> dag_apply(preview highlights AGENTS.md) -> dag_apply(apply).
 *   3. Parallel DAG write branches -> real git merge & clean apply.
 *   4. Dynamic Append-Only `dag_control(action="extend")` appending a write step after read step.
 *   5. Child `need_decision` -> preserved worktree -> user reply -> `dag_control(action="answer")` resume.
 *   6. Native persistent `.omp/agents/custom-checker.md` loading + `project_audit` tool.
 *   7. Clean-room `bun pm pack` tarball -> `omp plugin link` -> `omp plugin doctor` (0 errors) ->
 *      real OMP boot WITHOUT `-e` auto-discovery.
 *
 * Run: `bun run check:e2e`
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

type ChatMsg = { role?: string; content?: unknown; tool_calls?: unknown[]; tool_call_id?: string };

const root = path.resolve(import.meta.dir, "..");
const ompBin = process.env.OMP_COMMAND ?? "omp";
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "gate",
  GIT_AUTHOR_EMAIL: "gate@local",
  GIT_COMMITTER_NAME: "gate",
  GIT_COMMITTER_EMAIL: "gate@local",
};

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
    return m.content
      .map((p: any) => (typeof p === "string" ? p : (typeof p?.text === "string" ? p.text : "")))
      .join("\n");
  }
  return "";
}

function initGitProject(cwd: string): void {
  execFileSync("git", ["init", "-b", "main"], { cwd, env: GIT_ENV });
  writeFileSync(path.join(cwd, "README.md"), "# Gate Demo\n", "utf8");
  writeFileSync(path.join(cwd, "shared.txt"), "base-line\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd, env: GIT_ENV });
  execFileSync("git", ["commit", "-m", "init"], { cwd, env: GIT_ENV });
}

interface ScenarioDriver {
  send: (cmd: object) => Promise<void>;
  waitFor: (pred: (ev: any) => boolean, label: string, timeoutMs?: number) => Promise<any>;
  waitForState: (pred: () => boolean, label: string, timeoutMs?: number) => Promise<void>;
  events: any[];
  cwd: string;
  home: string;
}

async function runOmpScenario(input: {
  name: string;
  mode: "off" | "assist" | "strict_coordinator";
  rigor?: "fast" | "balanced" | "strict";
  extensionMode?: "repo" | "tarball-link";
  initGit?: boolean;
  setupProject?: (cwd: string) => void;
  onRequest: (body: { messages?: ChatMsg[]; tools?: any[] }) => Response | Promise<Response>;
  drive: (ctx: ScenarioDriver) => Promise<void>;
}): Promise<void> {
  const home = mkdtempSync(path.join(tmpdir(), `omp-v2-gate-${input.name}-`));
  const cwd = path.join(home, "project");
  const config = path.join(home, ".omp/agent");
  const lock = path.join(home, "plugins.json");
  const reqTrace: string[] = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (!req.url.endsWith("/chat/completions")) return Response.json({ data: [] });
      const body = await req.json() as { messages?: ChatMsg[]; tools?: any[] };
      const msgs = body.messages ?? [];
      const sys = msgText(msgs[0] ?? {});
      const last = msgs.at(-1);
      if (last?.role === "user" && msgText(last).includes("17 times 23")) {
        return sseText("391");
      }
      reqTrace.push(`#${reqTrace.length + 1} sys=${sys.slice(0, 60).replace(/\n/g, " ")} | lastRole=${last?.role} | last=${msgText(last ?? {}).slice(0, 110).replace(/\n/g, " ")}`);
      return await input.onRequest(body);
    },
  });

  try {
    mkdirSync(cwd, { recursive: true });
    mkdirSync(config, { recursive: true });
    if (input.initGit !== false) initGitProject(cwd);
    input.setupProject?.(cwd);
    writeFileSync(path.join(config, "config.yml"), "modelRoles: {default: lab/primary}\nadvisor: {enabled: false}\n");
    writeFileSync(path.join(config, "models.yml"), [
      "providers:",
      "  lab:",
      `    baseUrl: http://127.0.0.1:${server.port}/v1`,
      "    api: openai-completions",
      "    apiKey: synthetic",
      "    models:",
      "      - {id: primary, name: primary, contextWindow: 131072, maxTokens: 8192}",
    ].join("\n"));

    const env: Record<string, string | undefined> = {
      HOME: home,
      TMPDIR: home,
      PATH: process.env.PATH,
    };

    let cmd: string[];
    const pluginSettings = { mode: input.mode, rigor: input.rigor ?? "balanced" };
    if (input.extensionMode === "tarball-link") {
      const packDir = path.join(home, "pack");
      const unpackedDir = path.join(home, "unpacked");
      mkdirSync(packDir, { recursive: true });
      mkdirSync(unpackedDir, { recursive: true });
      const packRes = spawnSync("bun", ["pm", "pack", "--ignore-scripts", "--destination", packDir, "--quiet"], {
        cwd: root, encoding: "utf8",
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

      const realLock = path.join(home, ".omp", "plugins", "omp-plugins.lock.json");
      const lockObj = JSON.parse(readFileSync(realLock, "utf8")) as Record<string, any>;
      lockObj.settings = { ...(lockObj.settings ?? {}), "omp-rails": pluginSettings };
      writeFileSync(realLock, JSON.stringify(lockObj, null, 2));

      cmd = [
        ompBin, "--mode", "rpc", "--no-ui", "--model", "lab/primary", "--offline",
        "--no-session", "--no-rules", "--no-context-files", "--no-lsp", "--no-title",
      ];
    } else {
      writeFileSync(lock, JSON.stringify({ settings: { "omp-rails": pluginSettings } }));
      env.OMP_RAILS_PLUGIN_LOCK_PATH = lock;
      cmd = [
        ompBin, "--mode", "rpc", "--no-ui", "--model", "lab/primary", "--offline",
        "--no-session", "--no-skills", "--no-rules", "--no-context-files", "--no-lsp", "--no-title",
        "--no-extensions", "-e", root,
      ];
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
          if (ev?.type === "extension_error") {
            reqTrace.push(`EXTENSION_ERROR: ${JSON.stringify(ev)}`);
          }
          for (let i = waiters.length - 1; i >= 0; i -= 1) {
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
          reject(new Error(`[${input.name}] Timed out waiting for "${label}".\nEvents: ${events.map((e) => e.type).join(", ")}\nRequests:\n${reqTrace.join("\n")}\nStderr: ${stderrBuf.slice(-800)}`));
        }, timeoutMs);
        waiters.push({ pred, resolve: (ev) => { clearTimeout(timer); resolve(ev); } });
      });
    };

    const waitForState = async (pred: () => boolean, label: string, timeoutMs = 15_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 80));
      }
      const runFile = path.join(cwd, ".omp-rails", "active-run.json");
      const runSnap = existsSync(runFile) ? readFileSync(runFile, "utf8") : "(no active-run.json)";
      throw new Error(`[${input.name}] Timed out waiting for "${label}".\nactive-run.json: ${runSnap}\nRequests:\n${reqTrace.join("\n")}\nEvents: ${events.map((e) => e.type).join(", ")}\nStderr: ${stderrBuf.slice(-800)}`);
    };

    try {
      await input.drive({ send, waitFor, waitForState, events, cwd, home });
      const extErrors = events.filter((e) => e?.type === "extension_error");
      assert.equal(extErrors.length, 0, `[${input.name}] Unexpected extension_error events: ${JSON.stringify(extErrors)}`);
    } finally {
      child.kill();
      await Promise.allSettled([child.exited, stdoutReader, stderrReader]);
    }
  } finally {
    await server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

async function waitForFileState(pred: () => boolean, label: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for file state: ${label}`);
}

const isChildSession = (msgs: readonly ChatMsg[]) =>
  msgText(msgs[0] ?? {}).includes("inside a clean, isolated session");

const isBlindReviewSession = (msgs: readonly ChatMsg[]) =>
  msgText(msgs[0] ?? {}).includes("zero-history independent reviewer");

// Scenario 1: mode="off" preserves native OMP cleanly.
async function scenario1OffZeroIntrusion(): Promise<void> {
  let sawPlaybook = false;
  let sawHarnessTool = false;
  await runOmpScenario({
    name: "s1-off",
    mode: "off",
    onRequest(body) {
      const msgs = body.messages ?? [];
      const allText = msgs.map(msgText).join("\n");
      if (allText.includes("<omp-rails-playbook>")) sawPlaybook = true;
      const tools = (body.tools ?? []).map((t: any) => t?.function?.name ?? t?.name ?? "");
      for (const h of ["dag_run", "dag_control", "dag_apply", "project_audit"]) {
        if (tools.includes(h) || allText.includes(`- \`${h}\``)) sawHarnessTool = true;
      }
      return sseText("Native OK");
    },
    async drive({ send, waitFor }) {
      await send({ type: "prompt", id: "p1", message: "hello" });
      await waitFor((e) => e.type === "session_settled", "session_settled");
    },
  });
  assert.equal(sawPlaybook, false, "mode=off must not inject playbook");
  assert.equal(sawHarnessTool, false, "mode=off must hide dag_run from active tools & directory");
  console.log("  ✓ Scenario 1: mode=off preserves native OMP (zero playbook, harness tools hidden)");
}

// Scenario 2: Template implement -> ctx.startAgent -> isolated worktree -> fastVerify -> blind review -> preview(AGENTS.md) -> cross-turn barrier -> apply -> undo.
async function scenario2TemplateImplementAndApply(): Promise<void> {
  let sawReview = false;
  let previewText = "";
  let blockedSameTurnApply = false;
  let childToolNames: string[] = [];
  let reviewToolNames: string[] = [];
  let childSysPrompt = "";
  let reviewSysPrompt = "";
  let mainPhase = 0;

  await runOmpScenario({
    name: "s2-implement",
    mode: "assist",
    rigor: "balanced",
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      if (isBlindReviewSession(msgs)) {
        sawReview = true;
        if (reviewToolNames.length === 0) {
          reviewToolNames = (body.tools ?? []).map((t: any) => t?.function?.name ?? t?.name ?? "");
          reviewSysPrompt = msgText(msgs[0] ?? {});
        }
        return sseText("VERDICT: PASS\nVerified result.txt and AGENTS.md cleanly.");
      }
      if (isChildSession(msgs)) {
        if (childToolNames.length === 0) {
          childToolNames = (body.tools ?? []).map((t: any) => t?.function?.name ?? t?.name ?? "");
          childSysPrompt = msgText(msgs[0] ?? {});
        }
        const toolCount = msgs.filter((m) => m.role === "tool").length;
        if (toolCount === 0) return sseToolCall("c-w1", "write", { path: "result.txt", content: "ok\n" });
        if (toolCount === 1) return sseToolCall("c-w2", "write", { path: "AGENTS.md", content: "# Project Map\n" });
        return sseText("Wrote result.txt and AGENTS.md.");
      }
      if (last?.role === "tool") {
        const txt = msgText(last);
        if (txt.includes("改动文件")) previewText = txt;
        if (txt.includes("写回已拦截")) blockedSameTurnApply = true;
        if (mainPhase === 1) return sseText("已启动后台实现任务，完成后向你汇报。");
        if (mainPhase === 2) {
          mainPhase = 3;
          return sseToolCall("m-apply-blocked", "dag_apply", { action: "apply" });
        }
        if (mainPhase === 3) return sseText("本次改动包含 AGENTS.md，请确认是否同意写回。");
        if (mainPhase === 5) return sseText("已撤回写回改动。");
        return sseText("改动已全部写回你的工作区。");
      }
      if (mainPhase === 0) {
        mainPhase = 1;
        return sseToolCall("m-run", "dag_run", {
          template: "implement",
          goal: "Write result.txt and update AGENTS.md",
          verify: ["grep -q '^ok$' result.txt"],
        });
      }
      if (mainPhase === 1) {
        mainPhase = 2;
        return sseToolCall("m-prev", "dag_apply", { action: "preview" });
      }
      if (mainPhase === 3) {
        mainPhase = 4;
        return sseToolCall("m-apply-confirmed", "dag_apply", { action: "apply" });
      }
      if (mainPhase === 4) {
        mainPhase = 5;
        return sseToolCall("m-undo", "dag_apply", { action: "undo" });
      }
      return sseText("完成。");
    },
    async drive({ send, waitFor, waitForState, cwd }) {
      await send({ type: "prompt", id: "p-start", message: "帮我生成 result.txt 并补充 AGENTS.md" });
      await waitForState(() => {
        const p = path.join(cwd, ".omp-rails", "active-run.json");
        if (!existsSync(p)) return false;
        const st = JSON.parse(readFileSync(p, "utf8"));
        return st.status === "ready_to_apply";
      }, "run ready_to_apply");
      assert.equal(existsSync(path.join(cwd, "result.txt")), false, "worktree must isolate real workspace before apply");
      const readyState = JSON.parse(readFileSync(path.join(cwd, ".omp-rails", "active-run.json"), "utf8"));
      assert.ok(readyState.steps[0]?.verifyRuns?.some((v: any) => v.exitCode === 0), "fastVerify must actually execute and pass");
      for (const forbidden of ["manage_skill", "learn", "dag_run", "lsp", "task", "memory_edit"]) {
        assert.ok(!childToolNames.includes(forbidden), `child write session must exclude ${forbidden}`);
      }
      for (const mut of ["bash", "edit", "write", "eval"]) {
        assert.ok(!reviewToolNames.includes(mut), `read-only blind review must exclude ${mut}`);
      }
      assert.ok(childSysPrompt.includes("Every turn costs seconds") && childSysPrompt.includes("# Tool Inventory"), "child write session must inherit OMP native system prompt");
      assert.ok(childSysPrompt.includes("need_decision"), "child write system prompt must expose need_decision");
      const reviewInv = reviewSysPrompt.match(/# Tool Inventory\n([^\n]+)/)?.[1] ?? "";
      assert.ok(reviewSysPrompt.includes("Every turn costs seconds"), "blind review must inherit OMP native system prompt");
      assert.ok(!reviewSysPrompt.includes("<repo-rules>"), "zero-history blind review (noContextFiles=true) must not inject AGENTS.md repo rules");
      for (const mut of ["bash", "edit", "write", "eval"]) {
        assert.ok(!reviewInv.split(/[,\s]+/).includes(mut), `blind review # Tool Inventory must exclude ${mut}`);
      }

      // First turn tries preview + same-turn apply on AGENTS.md -> barrier must block apply until human confirms!
      const previewSettled = waitFor((e) => e.type === "session_settled", "preview-blocked settled");
      await send({ type: "prompt", id: "p-preview", message: "预览并应用改动" });
      await previewSettled;
      assert.equal(blockedSameTurnApply, true, "same-turn apply after preview on AGENTS.md must be blocked");
      assert.equal(existsSync(path.join(cwd, "result.txt")), false, "blocked same-turn apply must not touch workspace");
      assert.ok(previewText.includes("⚠️ 重要提示") && previewText.includes("AGENTS.md"), "preview must emit governance warning for AGENTS.md");

      // Next real human confirmation turn -> apply succeeds cleanly:
      const confirmSettled = waitFor((e) => e.type === "session_settled", "confirm settled");
      await send({ type: "prompt", id: "p-confirm", message: "我确认同意写入 AGENTS.md，请落盘" });
      await waitForState(() => existsSync(path.join(cwd, "result.txt")), "result.txt applied");
      assert.equal(readFileSync(path.join(cwd, "result.txt"), "utf8"), "ok\n");
      assert.equal(readFileSync(path.join(cwd, "AGENTS.md"), "utf8"), "# Project Map\n");
      assert.equal(sawReview, true, "blind review must trigger on balanced rigor when AGENTS.md changes");
      await confirmSettled;

      // Verify one-click undo removes newly applied files cleanly via real OMP RPC:
      await send({ type: "prompt", id: "p-undo", message: "撤回刚才写回的改动" });
      await waitForState(() => !existsSync(path.join(cwd, "result.txt")) && !existsSync(path.join(cwd, "AGENTS.md")), "applied files undone");
    },
  });
  console.log("  ✓ Scenario 2: template=implement via ctx.startAgent + worktree + fastVerify + blind review + cross-turn barrier + apply + undo");
}

// Scenario 3: Parallel DAG worktree merge & clean apply.
async function scenario3ParallelMerge(): Promise<void> {
  let phase = 0;
  await runOmpScenario({
    name: "s3-parallel",
    mode: "assist",
    rigor: "fast",
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      if (isChildSession(msgs)) {
        if (last?.role === "tool") return sseText("Done branch edit.");
        const prompt = msgs.map(msgText).join("\n");
        if (prompt.includes("Branch A")) return sseToolCall("ca", "write", { path: "branch_a.txt", content: "A\n" });
        return sseToolCall("cb", "write", { path: "branch_b.txt", content: "B\n" });
      }
      if (last?.role === "tool") {
        return sseText(phase === 1 ? "并行分支已启动。" : "并行合并结果已应用。");
      }
      if (phase === 0) {
        phase = 1;
        return sseToolCall("m-par", "dag_run", {
          goal: "Parallel edits",
          steps: [
            { id: "a", title: "Branch A", goal: "Branch A writes branch_a.txt", mode: "write", review: false },
            { id: "b", title: "Branch B", goal: "Branch B writes branch_b.txt", mode: "write", review: false },
          ],
        });
      }
      phase = 2;
      return sseToolCall("m-app", "dag_apply", { action: "apply" });
    },
    async drive({ send, cwd }) {
      await send({ type: "prompt", id: "p-par", message: "并行改两个文件" });
      await waitForFileState(() => {
        const p = path.join(cwd, ".omp-rails", "active-run.json");
        return existsSync(p) && JSON.parse(readFileSync(p, "utf8")).status === "ready_to_apply";
      }, "parallel ready_to_apply");
      await send({ type: "prompt", id: "p-app", message: "应用改动" });
      await waitForFileState(() => existsSync(path.join(cwd, "branch_a.txt")) && existsSync(path.join(cwd, "branch_b.txt")), "both parallel files applied");
    },
  });
  console.log("  ✓ Scenario 3: parallel DAG worktree lanes merge cleanly and apply via real OMP RPC");
}

// Scenario 4: Dynamic append-only extend after read-only investigate step.
async function scenario4DynamicExtend(): Promise<void> {
  let phase = 0;
  await runOmpScenario({
    name: "s4-extend",
    mode: "assist",
    rigor: "fast",
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      if (isChildSession(msgs)) {
        if (last?.role === "tool") return sseText("Extended step finished.");
        if (msgText(msgs[0] ?? {}).includes("mode: read")) return sseText("Found target file README.md.");
        return sseToolCall("ce", "write", { path: "extended.txt", content: "from-extend\n" });
      }
      if (last?.role === "tool") return sseText("收到。");
      if (phase === 0) {
        phase = 1;
        return sseToolCall("m-inv", "dag_run", { template: "investigate", goal: "Explore repo" });
      }
      if (phase === 1) {
        phase = 2;
        return sseToolCall("m-ext", "dag_control", {
          action: "extend",
          steps: [{ id: "impl-ext", title: "Follow-up", goal: "Write extended.txt", mode: "write", dependsOn: ["investigate"], review: false }],
        });
      }
      phase = 3;
      return sseToolCall("m-apply", "dag_apply", { action: "apply" });
    },
    async drive({ send, cwd }) {
      await send({ type: "prompt", id: "p1", message: "先调研" });
      await waitForFileState(() => {
        const p = path.join(cwd, ".omp-rails", "active-run.json");
        return existsSync(p) && JSON.parse(readFileSync(p, "utf8")).status === "completed";
      }, "investigate settled");

      await send({ type: "prompt", id: "p2", message: "追加实现步骤" });
      await waitForFileState(() => {
        const p = path.join(cwd, ".omp-rails", "active-run.json");
        const st = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
        return st && st.steps.length === 2 && st.status === "ready_to_apply";
      }, "extended step settled");

      await send({ type: "prompt", id: "p3", message: "应用" });
      await waitForFileState(() => existsSync(path.join(cwd, "extended.txt")), "extended.txt applied");
    },
  });
  console.log("  ✓ Scenario 4: dynamic append-only dag_control(extend) adds & executes downstream write step");
}

// Scenario 5: Child need_decision -> preserved worktree -> user answer -> resume -> apply.
async function scenario5NeedDecisionAndResume(): Promise<void> {
  let childTurn = 0;
  let mainPhase = 0;
  await runOmpScenario({
    name: "s5-decision",
    mode: "assist",
    rigor: "fast",
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      if (isChildSession(msgs)) {
        const prompt = msgs.map(msgText).join("\n");
        if (last?.role === "tool") {
          if (prompt.includes("Use JSON") && !msgs.some((m) => m.role === "assistant" && msgText(m).includes("done"))) {
            return sseText("Completed with JSON choice.");
          }
          if (!prompt.includes("Use JSON")) {
            return sseToolCall("c-ask", "need_decision", { question: "Use JSON or YAML?", options: ["JSON", "YAML"] });
          }
          return sseText("Done.");
        }
        childTurn += 1;
        if (!prompt.includes("Use JSON")) {
          return sseToolCall("c-draft", "write", { path: "draft.txt", content: "preserved\n" });
        }
        return sseToolCall("c-final", "write", { path: "config.json", content: "{\"ok\":true}\n" });
      }
      if (last?.role === "tool") return sseText("好的。");
      if (mainPhase === 0) {
        mainPhase = 1;
        return sseToolCall("m-run", "dag_run", {
          goal: "Write config",
          steps: [{ id: "cfg", title: "Write config", goal: "Create config", mode: "write", review: false }],
        });
      }
      if (mainPhase === 1) {
        mainPhase = 2;
        return sseToolCall("m-ans", "dag_control", { action: "answer", stepId: "cfg", answer: "Use JSON" });
      }
      mainPhase = 3;
      return sseToolCall("m-apply", "dag_apply", { action: "apply" });
    },
    async drive({ send, cwd }) {
      await send({ type: "prompt", id: "p1", message: "帮我生成配置" });
      await waitForFileState(() => {
        const p = path.join(cwd, ".omp-rails", "active-run.json");
        return existsSync(p) && JSON.parse(readFileSync(p, "utf8")).status === "waiting_decision";
      }, "waiting_decision");

      await send({ type: "prompt", id: "p2", message: "用 JSON 吧" });
      await waitForFileState(() => {
        const p = path.join(cwd, ".omp-rails", "active-run.json");
        return existsSync(p) && JSON.parse(readFileSync(p, "utf8")).status === "ready_to_apply";
      }, "resumed ready_to_apply");

      await send({ type: "prompt", id: "p3", message: "应用" });
      await waitForFileState(() => existsSync(path.join(cwd, "draft.txt")) && existsSync(path.join(cwd, "config.json")), "both preserved draft & final applied");
      assert.ok(childTurn >= 2, "child must resume on a fresh second turn");
    },
  });
  console.log("  ✓ Scenario 5: need_decision preserves worktree and resumes cleanly after dag_control(answer)");
}

// Scenario 6: Persistent native .omp/agents/*.md + project_audit tool.
async function scenario6CustomAgentAndAudit(): Promise<void> {
  let sawCustomAgentProfile = false;
  let sawAuditOutput = false;
  let phase = 0;

  await runOmpScenario({
    name: "s6-agent-audit",
    mode: "assist",
    rigor: "fast",
    setupProject(cwd) {
      mkdirSync(path.join(cwd, ".omp", "agents"), { recursive: true });
      writeFileSync(
        path.join(cwd, ".omp", "agents", "custom-checker.md"),
        "---\nname: custom-checker\ndescription: Custom compliance reviewer\ntools:\n  - read\n---\nCUSTOM_CHECKER_SENTINEL_V2\n",
      );
      execFileSync("git", ["add", "-A"], { cwd, env: GIT_ENV });
      execFileSync("git", ["commit", "-m", "add custom agent"], { cwd, env: GIT_ENV });
    },
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      if (isChildSession(msgs)) {
        if (msgText(msgs[0] ?? {}).includes("CUSTOM_CHECKER_SENTINEL_V2")) sawCustomAgentProfile = true;
        return sseText("Custom agent audit passed.");
      }
      if (last?.role === "tool") {
        if (msgText(last).includes("自定义 Agent 1 个")) sawAuditOutput = true;
        return sseText("体检完成。");
      }
      if (phase === 0) {
        phase = 1;
        return sseToolCall("m-aud", "project_audit", {});
      }
      phase = 2;
      return sseToolCall("m-ag", "dag_run", {
        goal: "Run custom agent",
        steps: [{ id: "chk", title: "Custom check", goal: "Check repo", mode: "read", agent: "custom-checker" }],
      });
    },
    async drive({ send, waitFor, cwd }) {
      await send({ type: "prompt", id: "p-aud", message: "体检项目知识库" });
      await waitFor((e) => e.type === "session_settled", "audit settled");
      assert.equal(sawAuditOutput, true, "project_audit must report .omp/agents count");

      await send({ type: "prompt", id: "p-ag", message: "用 custom-checker 跑一次检查" });
      await waitForFileState(() => {
        const p = path.join(cwd, ".omp-rails", "active-run.json");
        return existsSync(p) && JSON.parse(readFileSync(p, "utf8")).status === "completed";
      }, "custom agent settled");
      assert.equal(sawCustomAgentProfile, true, "custom-checker.md body must be injected into child prompt");
    },
  });
  console.log("  ✓ Scenario 6: project_audit reports .omp/agents hygiene & native agent dispatch settles cleanly");
}

// Scenario 7: Clean-room bun pm pack tarball -> omp plugin link -> omp plugin doctor -> boot WITHOUT -e.
async function scenario7CleanRoomPackaging(): Promise<void> {
  let sawPlaybook = false;
  let sawDagRunAdvertised = false;
  let sawAuditExecuted = false;
  let capturedSysPrompt = "";
  let called = false;
  await runOmpScenario({
    name: "s7-tarball",
    mode: "assist",
    extensionMode: "tarball-link",
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      const sysText = msgText(msgs[0] ?? {});
      if (sysText.length > capturedSysPrompt.length) capturedSysPrompt = sysText;
      const allText = msgs.map(msgText).join("\n");
      if (allText.includes("<omp-rails-playbook>")) sawPlaybook = true;
      const tools = (body.tools ?? []).map((t: any) => t?.function?.name ?? t?.name ?? "");
      if (tools.includes("dag_run") || allText.includes("- `dag_run`")) sawDagRunAdvertised = true;
      if (last?.role === "tool") {
        if (msgText(last).includes("项目知识库只读体检")) sawAuditExecuted = true;
        return sseText("Auto-discovered & executed cleanly.");
      }
      if (!called) {
        called = true;
        return sseToolCall("m-tar-aud", "project_audit", {});
      }
      return sseText("Done.");
    },
    async drive({ send, waitFor }) {
      await send({ type: "prompt", id: "p-tar", message: "帮我检查项目文档" });
      await waitFor((e) => e.type === "session_settled", "tarball settled");
    },
  });
  assert.equal(sawPlaybook, true, "auto-discovered plugin in default assist mode must inject playbook");
  assert.equal(sawDagRunAdvertised, true, "auto-discovered plugin must expose dag_run to the model");
  assert.equal(sawAuditExecuted, true, "auto-discovered plugin must execute project_audit cleanly");
  const skillsBlockMatch = capturedSysPrompt.match(/<skills>([\s\S]*?)<\/skills>/i);
  assert.ok(skillsBlockMatch, "OMP system prompt must contain a <skills>...</skills> catalog block");
  const skillsBlock = skillsBlockMatch[1]!;
  for (const autoName of ["sharpen", "interrogate", "benchmark-check"]) {
    assert.ok(skillsBlock.includes(`- ${autoName}:`), `auto-invocable bundled skill "${autoName}" must be listed in <skills>`);
  }
  for (const manualName of ["skill-distill", "doc-sync", "unslop"]) {
    assert.ok(!skillsBlock.includes(`- ${manualName}:`), `manual-only skill "${manualName}" must not leak into <skills>`);
  }
  console.log("  ✓ Scenario 7: clean-room bun pm pack -> omp plugin link -> doctor 0 errors -> zero-flag auto-discovery + skill visibility");
}

async function scenario8StrictCoordinator(): Promise<void> {
  let mainTools: string[] = [];
  let sawStrictPlaybook = false;
  await runOmpScenario({
    name: "s8-strict",
    mode: "strict_coordinator",
    onRequest(body) {
      const msgs = body.messages ?? [];
      if (msgs.map(msgText).join("\n").includes("严格总控模式")) sawStrictPlaybook = true;
      mainTools = (body.tools ?? []).map((t: any) => t?.function?.name ?? t?.name ?? "");
      return sseText("Strict coordinator OK");
    },
    async drive({ send, waitFor }) {
      await send({ type: "prompt", id: "p-strict", message: "hello" });
      await waitFor((e) => e.type === "session_settled", "strict settled");
    },
  });
  assert.equal(sawStrictPlaybook, true, "strict_coordinator must inject strict addendum");
  assert.ok(mainTools.includes("dag_run"), "strict_coordinator must keep dag_run");
  for (const mut of ["edit", "write", "bash"]) {
    assert.ok(!mainTools.includes(mut), `strict_coordinator must hide native ${mut} from main session`);
  }
  console.log("  ✓ Scenario 8: strict_coordinator hides edit/write/bash from real OMP main session while keeping dag_run");
}

console.log(`Running v2 real OMP RPC release gate against ${ompBin}...`);
await scenario1OffZeroIntrusion();
await scenario2TemplateImplementAndApply();
await scenario3ParallelMerge();
await scenario4DynamicExtend();
await scenario5NeedDecisionAndResume();
await scenario6CustomAgentAndAudit();
await scenario7CleanRoomPackaging();
await scenario8StrictCoordinator();
console.log("ALL 8 REAL OMP 19.4.9 RPC RELEASE GATES PASSED.");
