/**
 * Zero-API-cost v2 release smoke gate against the REAL installed `omp` binary
 * (--mode rpc --offline) using a deterministic local loopback OpenAI-compatible SSE server.
 *
 * Scenarios verified against real OMP (version detected dynamically):
 *   1. mode="off" zero intrusion (no <omp-rails-playbook> injection, harness tools hidden).
 *   2. Template `implement`: real ctx.startAgent -> isolated git worktree -> real fastVerify ->
 *      zero-history blind-review -> Option A unsolicited AGENTS.md hold + preview + same-turn barrier +
 *      declined/approved confirm (A01) + drift-safe undo (D02) -> Option A user-authorized AGENTS.md auto-apply + 1-click undo.
 *   3. Parallel DAG write branches -> real git merge -> unattended auto-apply (0 modals) + 1-click undo.
 *   4. Dynamic Append-Only `dag_control(action="extend")` appending a write step after read step -> unattended auto-apply.
 *   5. Child `need_decision` -> preserved worktree -> user reply -> `dag_control(action="answer")` resume -> unattended auto-apply.
 *   6. Native persistent `.omp/agents/custom-checker.md` loading + `project_audit` tool.
 *   7. Clean-room `bun pm pack` tarball -> 0 broken relative Markdown links -> `omp plugin link` ->
 *      `omp plugin doctor` (0 errors) -> real OMP boot WITHOUT `-e` auto-discovery + skill visibility.
 *   8. mode="strict_coordinator" hides edit/write/bash in main session while keeping dag_run.
 *   9. Headless `--no-ui` fail-closed apply (V08) + non-Git real `NativeCowDriver` isolated write (text+binary apply/undo, zero `.git`) & `read`/`action` R2 single-shot read-only repair + blind review.
 *  10. Integrated multi-branch fastVerify failure (V01) + real cross-process crash recovery (S07/S08).
 *  11. Route A deterministic hard cut-off in `assist` mode (1st file allowed, 2nd file blocked at `tool_call` forcing `dag_run` in non-Git dir).
 *
 * Run: `bun run check:e2e`
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { auditProjectKnowledge } from "../src/core/knowledge-audit.ts";

type ChatMsg = { role?: string; content?: unknown; tool_calls?: unknown[]; tool_call_id?: string };

const root = path.resolve(import.meta.dir, "..");
const ompBin = process.env.OMP_COMMAND ?? "omp";
const detectedOmpVersion = (() => {
  const ver = spawnSync(ompBin, ["--version"], { encoding: "utf8" });
  return (ver.stdout || ver.stderr || "unknown").trim().split(/\r?\n/)[0] || "unknown";
})();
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
  waitFor: (pred: (ev: any) => boolean, label: string, timeoutMs?: number, fromIndex?: number) => Promise<any>;
  waitForNext: (pred: (ev: any) => boolean, label: string, timeoutMs?: number) => Promise<any>;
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
  withUI?: boolean;
  initGit?: boolean;
  existingCwd?: string;
  setupProject?: (cwd: string) => void;
  onUiRequest?: (ev: any) => { confirmed?: boolean; value?: string; cancelled?: boolean } | null;
  onRequest: (body: { messages?: ChatMsg[]; tools?: any[] }) => Response | Promise<Response>;
  drive: (ctx: ScenarioDriver) => Promise<void>;
}): Promise<void> {
  const home = mkdtempSync(path.join(tmpdir(), `omp-v2-gate-${input.name}-`));
  const cwd = input.existingCwd ?? path.join(home, "project");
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
      const pkgAudit = auditProjectKnowledge(pkgDir);
      const brokenLinks = pkgAudit.findings.filter((f) => f.code === "broken_doc_link");
      assert.equal(
        brokenLinks.length,
        0,
        `unpacked tarball must have 0 broken relative Markdown links:\n${brokenLinks.map((f) => `  - ${f.path}: ${f.message}`).join("\n")}`,
      );
      const auditErrors = pkgAudit.findings.filter((f) => f.severity === "error");
      assert.equal(
        auditErrors.length,
        0,
        `unpacked tarball must have 0 project_audit errors:\n${auditErrors.map((f) => `  - ${f.path}: ${f.message}`).join("\n")}`,
      );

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
        ompBin, "--mode", "rpc", ...(input.withUI ? [] : ["--no-ui"]), "--model", "lab/primary", "--offline",
        "--no-session", "--no-rules", "--no-context-files", "--no-lsp", "--no-title",
      ];
    } else {
      writeFileSync(lock, JSON.stringify({ settings: { "omp-rails": pluginSettings } }));
      env.OMP_RAILS_PLUGIN_LOCK_PATH = lock;
      cmd = [
        ompBin, "--mode", "rpc", ...(input.withUI ? [] : ["--no-ui"]), "--model", "lab/primary", "--offline",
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
          if (ev?.type === "extension_ui_request" && (ev.method === "confirm" || ev.method === "select")) {
            const reply = input.onUiRequest ? input.onUiRequest(ev) : { confirmed: true };
            if (reply) {
              child.stdin.write(JSON.stringify({ type: "extension_ui_response", id: ev.id, ...reply }) + "\n");
              await child.stdin.flush();
            }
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
    const waitFor = (pred: (ev: any) => boolean, label: string, timeoutMs = 25_000, fromIndex = 0): Promise<any> => {
      const existing = events.slice(fromIndex).find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`[${input.name}] Timed out waiting for "${label}".\nEvents: ${events.map((e) => e.type).join(", ")}\nRequests:\n${reqTrace.join("\n")}\nStderr: ${stderrBuf.slice(-800)}`));
        }, timeoutMs);
        waiters.push({ pred, resolve: (ev) => { clearTimeout(timer); resolve(ev); } });
      });
    };
    const waitForNext = (pred: (ev: any) => boolean, label: string, timeoutMs = 25_000): Promise<any> =>
      waitFor(pred, label, timeoutMs, events.length);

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
      await input.drive({ send, waitFor, waitForNext, waitForState, events, cwd, home });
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

const isChildSession = (msgs: readonly ChatMsg[]) =>
  msgText(msgs[0] ?? {}).includes("inside a clean, isolated session");

const isBlindReviewSession = (msgs: readonly ChatMsg[]) =>
  msgText(msgs[0] ?? {}).includes("zero-history independent reviewer");

const isBgWakeup = (m?: ChatMsg): boolean =>
  m?.role === "user" && msgText(m).includes("<system-notice>");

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
    async drive({ send, waitForNext }) {
      const settled = waitForNext((e) => e.type === "session_settled", "off settled");
      await send({ type: "prompt", id: "p1", message: "hello" });
      await settled;
    },
  });
  assert.equal(sawPlaybook, false, "mode=off must not inject playbook");
  assert.equal(sawHarnessTool, false, "mode=off must hide dag_run from active tools & directory");
  console.log("  ✓ Scenario 1: mode=off preserves native OMP (zero playbook, harness tools hidden)");
}

// Scenario 2: Template implement -> ctx.startAgent -> worktree -> fastVerify -> blind review -> preview(AGENTS.md) -> same-turn barrier -> declined confirm (A01) -> approved confirm -> drift-safe undo (D02) -> clean undo.
async function scenario2TemplateImplementAndApply(): Promise<void> {
  let sawReview = false;
  let sawWakeupExcerpt = false;
  let previewText = "";
  let blockedSameTurnApply = false;
  let blockedDeclinedApply = false;
  let blockedDriftUndo = false;
  let allowConfirm = false;
  let confirmCalls = 0;
  let childToolNames: string[] = [];
  let reviewToolNames: string[] = [];
  let childSysPrompt = "";
  let reviewSysPrompt = "";
  let childSawUserBrief = false;
  let reviewSawUserBrief = false;
  let previewTurnNeedsSameTurnApply = false;

  await runOmpScenario({
    name: "s2-implement",
    mode: "assist",
    rigor: "balanced",
    withUI: true,
    onUiRequest(ev) {
      if (ev.method === "confirm") {
        confirmCalls += 1;
        return { confirmed: allowConfirm };
      }
      return null;
    },
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      if (isBlindReviewSession(msgs)) {
        sawReview = true;
        if (msgs.map(msgText).join("\n").includes("Verbatim human user request") && msgs.map(msgText).join("\n").includes("帮我生成 result.txt")) {
          reviewSawUserBrief = true;
        }
        if (reviewToolNames.length === 0) {
          reviewToolNames = (body.tools ?? []).map((t: any) => t?.function?.name ?? t?.name ?? "");
          reviewSysPrompt = msgText(msgs[0] ?? {});
        }
        return sseText("VERDICT: PASS\nVerified result.txt and AGENTS.md cleanly.");
      }
      if (isChildSession(msgs)) {
        if (msgs.map(msgText).join("\n").includes("Verbatim human user request") && msgs.map(msgText).join("\n").includes("帮我生成 result.txt")) {
          childSawUserBrief = true;
        }
        if (childToolNames.length === 0) {
          childToolNames = (body.tools ?? []).map((t: any) => t?.function?.name ?? t?.name ?? "");
          childSysPrompt = msgText(msgs[0] ?? {});
        }
        const toolCount = msgs.filter((m) => m.role === "tool").length;
        if (toolCount === 0) return sseToolCall("c-w1", "write", { path: "result.txt", content: "ok\n" });
        if (toolCount === 1) return sseToolCall("c-w2", "write", { path: "AGENTS.md", content: "# Project Map\n" });
        return sseText("Wrote result.txt and AGENTS.md.");
      }
      if (isBgWakeup(last)) {
        if (msgText(last ?? {}).includes("结论摘要：")) sawWakeupExcerpt = true;
        return sseText("后台实现与复核已完成，等待你的预览与确认指令。");
      }
      if (last?.role === "tool") {
        const txt = msgText(last);
        if (txt.includes("改动文件")) previewText = txt;
        if (txt.includes("写回已拦截")) blockedSameTurnApply = true;
        if (txt.includes("写回已取消")) blockedDeclinedApply = true;
        if (txt.includes("撤回已中止")) blockedDriftUndo = true;
        if (previewTurnNeedsSameTurnApply) {
          previewTurnNeedsSameTurnApply = false;
          return sseToolCall("m-apply-blocked", "dag_apply", { action: "apply" });
        }
        return sseText("已处理。");
      }
      const prompt = msgText(last ?? {});
      if (prompt.includes("帮我生成 result.txt")) {
        return sseToolCall("m-run", "dag_run", {
          template: "implement",
          goal: "Write result.txt and update AGENTS.md",
          verify: ["grep -q '^ok$' result.txt"],
        });
      }
      if (prompt.includes("预览并应用改动")) {
        previewTurnNeedsSameTurnApply = true;
        return sseToolCall("m-prev", "dag_apply", { action: "preview" });
      }
      if (prompt.includes("不同意，先别写入")) {
        return sseToolCall("m-apply-declined", "dag_apply", { action: "apply" });
      }
      if (prompt.includes("我确认同意写入")) {
        return sseToolCall("m-apply-confirmed", "dag_apply", { action: "apply" });
      }
      if (prompt.includes("撤回刚才写回的改动")) {
        return sseToolCall("m-undo-drift", "dag_apply", { action: "undo" });
      }
      if (prompt.includes("我已还原手工编辑")) {
        return sseToolCall("m-undo-clean", "dag_apply", { action: "undo" });
      }
      if (prompt.includes("请更新 AGENTS.md 并写入 result.txt")) {
        return sseToolCall("m-run-auth", "dag_run", {
          template: "implement",
          goal: "Authorized AGENTS.md update",
          verify: ["grep -q '^ok$' result.txt"],
        });
      }
      if (prompt.includes("撤回自动落盘的改动")) {
        return sseToolCall("m-undo-auto", "dag_apply", { action: "undo" });
      }
      return sseText("完成。");
    },
    async drive({ send, waitForNext, waitForState, cwd }) {
      const startSettled = waitForNext((e) => e.type === "session_settled", "start settled");
      await send({ type: "prompt", id: "p-start", message: "帮我生成 result.txt" });
      await Promise.all([
        startSettled,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          if (!existsSync(p)) return false;
          const st = JSON.parse(readFileSync(p, "utf8"));
          return st.status === "ready_to_apply";
        }, "run ready_to_apply"),
      ]);
      assert.equal(existsSync(path.join(cwd, "result.txt")), false, "worktree must isolate real workspace before apply");
      assert.equal(sawWakeupExcerpt, true, "background wakeup must carry inline conclusion excerpt (H03)");
      const readyState = JSON.parse(readFileSync(path.join(cwd, ".omp-rails", "active-run.json"), "utf8"));
      assert.ok(String(readyState.autoApplyHoldReason ?? "").includes("AGENTS.md"), `unsolicited AGENTS.md must hold auto-apply, got: ${readyState.autoApplyHoldReason}`);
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

      const previewSettled = waitForNext((e) => e.type === "session_settled", "preview-blocked settled");
      await send({ type: "prompt", id: "p-preview", message: "预览并应用改动" });
      await previewSettled;
      assert.equal(blockedSameTurnApply, true, "same-turn apply after preview on AGENTS.md must be blocked");
      assert.equal(existsSync(path.join(cwd, "result.txt")), false, "blocked same-turn apply must not touch workspace");
      assert.ok(previewText.includes("⚠️ 重要提示") && previewText.includes("AGENTS.md"), "preview must emit governance warning for AGENTS.md");

      allowConfirm = false;
      const declineSettled = waitForNext((e) => e.type === "session_settled", "decline-apply settled");
      await send({ type: "prompt", id: "p-decline", message: "不同意，先别写入，请解释 AGENTS.md 的内容" });
      await declineSettled;
      assert.equal(confirmCalls, 1, "declined apply must trigger host UI confirm dialog");
      assert.equal(blockedDeclinedApply, true, "declined host confirm must block apply even if model calls dag_apply(apply)");
      assert.equal(existsSync(path.join(cwd, "result.txt")), false, "declined apply must not write result.txt");
      assert.equal(existsSync(path.join(cwd, "AGENTS.md")), false, "declined apply must not write AGENTS.md");

      allowConfirm = true;
      const confirmSettled = waitForNext((e) => e.type === "session_settled", "confirm settled");
      await send({ type: "prompt", id: "p-confirm", message: "我确认同意写入 AGENTS.md，请落盘" });
      await Promise.all([
        confirmSettled,
        waitForState(() => existsSync(path.join(cwd, "result.txt")), "result.txt applied"),
      ]);
      assert.equal(confirmCalls, 2, "approved apply must trigger host UI confirm dialog");
      assert.equal(readFileSync(path.join(cwd, "result.txt"), "utf8"), "ok\n");
      assert.equal(readFileSync(path.join(cwd, "AGENTS.md"), "utf8"), "# Project Map\n");
      assert.equal(sawReview, true, "blind review must trigger on balanced rigor when AGENTS.md changes");
      assert.equal(childSawUserBrief, true, "child worker must receive verbatim human user request");
      assert.equal(reviewSawUserBrief, true, "zero-history blind review must receive verbatim human user request");

      writeFileSync(path.join(cwd, "result.txt"), "human edit\n");
      const driftUndoSettled = waitForNext((e) => e.type === "session_settled", "drift-undo settled");
      await send({ type: "prompt", id: "p-undo-drift", message: "撤回刚才写回的改动" });
      await driftUndoSettled;
      assert.equal(blockedDriftUndo, true, "undo must abort when user edited applied file after apply");
      assert.equal(readFileSync(path.join(cwd, "result.txt"), "utf8"), "human edit\n", "drift-aborted undo must preserve human edit");
      assert.equal(existsSync(path.join(cwd, "AGENTS.md")), true, "drift-aborted undo must not touch other applied files");

      writeFileSync(path.join(cwd, "result.txt"), "ok\n");
      const cleanUndoSettled = waitForNext((e) => e.type === "session_settled", "clean-undo settled");
      await send({ type: "prompt", id: "p-undo-clean", message: "我已还原手工编辑，请再次撤回" });
      await Promise.all([
        cleanUndoSettled,
        waitForState(() => !existsSync(path.join(cwd, "result.txt")) && !existsSync(path.join(cwd, "AGENTS.md")), "applied files undone"),
      ]);

      // Option A authorized AGENTS.md update auto-applies with 0 additional confirm dialogs & supports 1-click undo:
      const authStartSettled = waitForNext((e) => e.type === "session_settled", "option-a auth start settled");
      await send({ type: "prompt", id: "p-start-auth", message: "请更新 AGENTS.md 并写入 result.txt" });
      await Promise.all([
        authStartSettled,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          if (!existsSync(p)) return false;
          const st = JSON.parse(readFileSync(p, "utf8"));
          return st.status === "applied" && st.autoApplied === true;
        }, "option-a authorized auto-applied"),
      ]);
      assert.equal(confirmCalls, 2, "Option A authorized AGENTS.md must auto-apply without extra confirm modal");
      assert.equal(readFileSync(path.join(cwd, "result.txt"), "utf8"), "ok\n");
      assert.equal(readFileSync(path.join(cwd, "AGENTS.md"), "utf8"), "# Project Map\n");

      const autoUndoSettled = waitForNext((e) => e.type === "session_settled", "option-a auto undo settled");
      await send({ type: "prompt", id: "p-undo-auto", message: "撤回自动落盘的改动" });
      await Promise.all([
        autoUndoSettled,
        waitForState(() => !existsSync(path.join(cwd, "result.txt")) && !existsSync(path.join(cwd, "AGENTS.md")), "auto-applied files undone"),
      ]);
    },
  });
  console.log("  ✓ Scenario 2: template=implement + fastVerify + blind review + Option A unsolicited hold/confirm (A01) + drift-safe undo (D02) + Option A authorized auto-apply/undo");
}

// Scenario 3: Parallel DAG worktree merge -> unattended auto-apply (0 modals) + 1-click undo.
async function scenario3ParallelMerge(): Promise<void> {
  let confirmCalls = 0;
  await runOmpScenario({
    name: "s3-parallel",
    mode: "assist",
    rigor: "fast",
    withUI: true,
    onUiRequest: () => { confirmCalls += 1; return { confirmed: true }; },
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      if (isChildSession(msgs)) {
        if (last?.role === "tool") return sseText("Done branch edit.");
        const prompt = msgs.map(msgText).join("\n");
        if (prompt.includes("Branch A")) return sseToolCall("ca", "write", { path: "branch_a.txt", content: "A\n" });
        return sseToolCall("cb", "write", { path: "branch_b.txt", content: "B\n" });
      }
      if (isBgWakeup(last)) return sseText("并行分支已完成并自动生效。");
      if (last?.role === "tool") return sseText("已处理。");
      const prompt = msgText(last ?? {});
      if (prompt.includes("并行改两个文件")) {
        return sseToolCall("m-par", "dag_run", {
          goal: "Parallel edits",
          steps: [
            { id: "a", title: "Branch A", goal: "Branch A writes branch_a.txt", mode: "write", review: false },
            { id: "b", title: "Branch B", goal: "Branch B writes branch_b.txt", mode: "write", review: false },
          ],
        });
      }
      if (prompt.includes("撤回刚才的改动")) return sseToolCall("m-undo", "dag_apply", { action: "undo" });
      return sseText("收到。");
    },
    async drive({ send, waitForNext, waitForState, cwd }) {
      const s1 = waitForNext((e) => e.type === "session_settled", "parallel start settled");
      await send({ type: "prompt", id: "p-par", message: "并行改两个文件" });
      await Promise.all([
        s1,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          if (!existsSync(p)) return false;
          const st = JSON.parse(readFileSync(p, "utf8"));
          return st.status === "applied" && st.autoApplied === true;
        }, "parallel auto-applied"),
      ]);
      assert.equal(confirmCalls, 0, "ordinary parallel merge must auto-apply with 0 confirm modals");
      assert.equal(readFileSync(path.join(cwd, "branch_a.txt"), "utf8"), "A\n");
      assert.equal(readFileSync(path.join(cwd, "branch_b.txt"), "utf8"), "B\n");

      const s2 = waitForNext((e) => e.type === "session_settled", "parallel undo settled");
      await send({ type: "prompt", id: "p-undo", message: "撤回刚才的改动" });
      await Promise.all([
        s2,
        waitForState(() => !existsSync(path.join(cwd, "branch_a.txt")) && !existsSync(path.join(cwd, "branch_b.txt")), "parallel auto-apply undone"),
      ]);
    },
  });
  console.log("  ✓ Scenario 3: parallel DAG worktree lanes merge cleanly, auto-apply unattended (0 modals) & 1-click undo via real OMP RPC");
}

// Scenario 4: Dynamic append-only extend after read-only investigate step -> unattended auto-apply.
async function scenario4DynamicExtend(): Promise<void> {
  let confirmCalls = 0;
  let extendedSawFollowUpBrief = false;
  await runOmpScenario({
    name: "s4-extend",
    mode: "assist",
    rigor: "fast",
    withUI: true,
    onUiRequest: () => { confirmCalls += 1; return { confirmed: true }; },
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      if (isChildSession(msgs)) {
        if (last?.role === "tool") return sseText("Extended step finished.");
        if (msgText(msgs[0] ?? {}).includes("mode: read")) return sseText("Found target file README.md.");
        const all = msgs.map(msgText).join("\n");
        if (all.includes("先调研") && all.includes("Follow-up user input") && all.includes("追加实现步骤")) {
          extendedSawFollowUpBrief = true;
        }
        return sseToolCall("ce", "write", { path: "extended.txt", content: "from-extend\n" });
      }
      if (isBgWakeup(last)) return sseText("收到后台进度通知。");
      if (last?.role === "tool") return sseText("收到。");
      const prompt = msgText(last ?? {});
      if (prompt.includes("先调研")) {
        return sseToolCall("m-inv", "dag_run", { template: "investigate", goal: "Explore repo" });
      }
      if (prompt.includes("追加实现步骤")) {
        return sseToolCall("m-ext", "dag_control", {
          action: "extend",
          steps: [{ id: "impl-ext", title: "Follow-up", goal: "Write extended.txt", mode: "write", dependsOn: ["investigate"], review: false }],
        });
      }
      return sseText("收到。");
    },
    async drive({ send, waitForNext, waitForState, cwd }) {
      const s1 = waitForNext((e) => e.type === "session_settled", "investigate turn settled");
      await send({ type: "prompt", id: "p1", message: "先调研" });
      await Promise.all([
        s1,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          return existsSync(p) && JSON.parse(readFileSync(p, "utf8")).status === "completed";
        }, "investigate settled"),
      ]);

      const s2 = waitForNext((e) => e.type === "session_settled", "extend turn settled");
      await send({ type: "prompt", id: "p2", message: "追加实现步骤" });
      await Promise.all([
        s2,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          const st = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
          return st && st.steps.length === 2 && st.status === "applied" && st.autoApplied === true;
        }, "extended step auto-applied"),
      ]);
      assert.equal(confirmCalls, 0, "extended write step must auto-apply with 0 confirm modals");
      assert.equal(extendedSawFollowUpBrief, true, "extended step must receive both initial & follow-up verbatim user brief");
      assert.equal(readFileSync(path.join(cwd, "extended.txt"), "utf8"), "from-extend\n");
    },
  });
  console.log("  ✓ Scenario 4: dynamic append-only dag_control(extend) adds, executes & auto-applies downstream write step");
}

// Scenario 5: Child need_decision -> preserved worktree -> user answer -> resume -> unattended auto-apply.
async function scenario5NeedDecisionAndResume(): Promise<void> {
  let childTurn = 0;
  let confirmCalls = 0;
  await runOmpScenario({
    name: "s5-decision",
    mode: "assist",
    rigor: "fast",
    withUI: true,
    onUiRequest: () => { confirmCalls += 1; return { confirmed: true }; },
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
      if (isBgWakeup(last)) return sseText("收到后台任务状态更新。");
      if (last?.role === "tool") return sseText("好的。");
      const prompt = msgText(last ?? {});
      if (prompt.includes("帮我生成配置")) {
        return sseToolCall("m-run", "dag_run", {
          goal: "Write config",
          steps: [{ id: "cfg", title: "Write config", goal: "Create config", mode: "write", review: false }],
        });
      }
      if (prompt.includes("用 JSON 吧")) {
        return sseToolCall("m-ans", "dag_control", { action: "answer", stepId: "cfg", answer: "Use JSON" });
      }
      return sseText("好的。");
    },
    async drive({ send, waitForNext, waitForState, cwd }) {
      const s1 = waitForNext((e) => e.type === "session_settled", "decision start settled");
      await send({ type: "prompt", id: "p1", message: "帮我生成配置" });
      await Promise.all([
        s1,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          return existsSync(p) && JSON.parse(readFileSync(p, "utf8")).status === "waiting_decision";
        }, "waiting_decision"),
      ]);

      const s2 = waitForNext((e) => e.type === "session_settled", "decision answer settled");
      await send({ type: "prompt", id: "p2", message: "用 JSON 吧" });
      await Promise.all([
        s2,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          if (!existsSync(p)) return false;
          const st = JSON.parse(readFileSync(p, "utf8"));
          return st.status === "applied" && st.autoApplied === true;
        }, "resumed auto-applied"),
      ]);
      assert.equal(confirmCalls, 0, "resumed decision step must auto-apply with 0 confirm modals");
      assert.equal(readFileSync(path.join(cwd, "draft.txt"), "utf8"), "preserved\n");
      assert.equal(readFileSync(path.join(cwd, "config.json"), "utf8"), "{\"ok\":true}\n");
      assert.ok(childTurn >= 2, "child must resume on a fresh second turn");
    },
  });
  console.log("  ✓ Scenario 5: need_decision preserves worktree, resumes via dag_control(answer) & auto-applies cleanly");
}

// Scenario 6: Persistent native .omp/agents/*.md + project_audit tool.
async function scenario6CustomAgentAndAudit(): Promise<void> {
  let sawCustomAgentProfile = false;
  let sawAuditOutput = false;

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
      if (isBgWakeup(last)) return sseText("后台自定义检查已完成。");
      if (last?.role === "tool") {
        if (msgText(last).includes("自定义 Agent 1 个")) sawAuditOutput = true;
        return sseText("体检完成。");
      }
      const prompt = msgText(last ?? {});
      if (prompt.includes("体检项目知识库")) return sseToolCall("m-aud", "project_audit", {});
      if (prompt.includes("custom-checker")) {
        return sseToolCall("m-ag", "dag_run", {
          goal: "Run custom agent",
          steps: [{ id: "chk", title: "Custom check", goal: "Check repo", mode: "read", agent: "custom-checker" }],
        });
      }
      return sseText("完成。");
    },
    async drive({ send, waitForNext, waitForState, cwd }) {
      const s1 = waitForNext((e) => e.type === "session_settled", "audit settled");
      await send({ type: "prompt", id: "p-aud", message: "体检项目知识库" });
      await s1;
      assert.equal(sawAuditOutput, true, "project_audit must report .omp/agents count");

      const s2 = waitForNext((e) => e.type === "session_settled", "custom agent turn settled");
      await send({ type: "prompt", id: "p-ag", message: "用 custom-checker 跑一次检查" });
      await Promise.all([
        s2,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          return existsSync(p) && JSON.parse(readFileSync(p, "utf8")).status === "completed";
        }, "custom agent settled"),
      ]);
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
    async drive({ send, waitForNext }) {
      const settled = waitForNext((e) => e.type === "session_settled", "tarball settled");
      await send({ type: "prompt", id: "p-tar", message: "帮我检查项目文档" });
      await settled;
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
  console.log("  ✓ Scenario 7: clean-room bun pm pack (0 broken links) -> omp plugin link -> doctor 0 errors -> zero-flag auto-discovery + skill visibility");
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
    async drive({ send, waitForNext }) {
      const settled = waitForNext((e) => e.type === "session_settled", "strict settled");
      await send({ type: "prompt", id: "p-strict", message: "hello" });
      await settled;
    },
  });
  assert.equal(sawStrictPlaybook, true, "strict_coordinator must inject strict addendum");
  assert.ok(mainTools.includes("dag_run"), "strict_coordinator must keep dag_run");
  for (const mut of ["edit", "write", "bash"]) {
    assert.ok(!mainTools.includes(mut), `strict_coordinator must hide native ${mut} from main session`);
  }
  console.log("  ✓ Scenario 8: strict_coordinator hides edit/write/bash from real OMP main session while keeping dag_run");
}

async function scenario9HeadlessAndNonGitFailClosed(): Promise<void> {
  let headlessBlocked = false;
  await runOmpScenario({
    name: "s9-headless-apply",
    mode: "assist",
    rigor: "fast",
    withUI: false,
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      if (isChildSession(msgs)) {
        if (last?.role === "tool") return sseText("Wrote note.txt.");
        return sseToolCall("c-note", "write", { path: "note.txt", content: "draft\n" });
      }
      if (isBgWakeup(last)) return sseText("后台写入已完成。");
      if (last?.role === "tool") {
        if (msgText(last).includes("无宿主交互确认界面")) headlessBlocked = true;
        return sseText("OK");
      }
      const prompt = msgText(last ?? {});
      if (prompt.includes("写 note.txt")) {
        return sseToolCall("m-run", "dag_run", {
          goal: "Write note",
          steps: [{ id: "w", title: "Write", goal: "Write note.txt", mode: "write", review: false }],
        });
      }
      if (prompt.includes("直接写回")) return sseToolCall("m-apply", "dag_apply", { action: "apply" });
      return sseText("OK");
    },
    async drive({ send, waitForNext, waitForState, cwd }) {
      const s1 = waitForNext((e) => e.type === "session_settled", "headless start settled");
      await send({ type: "prompt", id: "p1", message: "写 note.txt" });
      await Promise.all([
        s1,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          return existsSync(p) && JSON.parse(readFileSync(p, "utf8")).status === "ready_to_apply";
        }, "headless ready_to_apply"),
      ]);
      const settled = waitForNext((e) => e.type === "session_settled", "headless apply blocked settled");
      await send({ type: "prompt", id: "p2", message: "直接写回" });
      await settled;
      assert.equal(headlessBlocked, true, "headless --no-ui must block dag_apply(apply) fail-closed");
      assert.equal(existsSync(path.join(cwd, "note.txt")), false, "headless blocked apply must not touch workspace");
    },
  });

  let nonGitPreviewText = "";
  let nonGitConfirmCalls = 0;
  let actionInitialToolNames: string[] = [];
  let actionRepairToolNames: string[] = [];
  let actionRepairSawReceipt = false;
  let actionReviewSawGoal = false;
  let actionReviewSawReceipt = false;
  let actionReviewCount = 0;
  const sideEffectCounterPath = path.join(tmpdir(), `omp-rails-s9-r2-${process.pid}-${Date.now()}.txt`);
  writeFileSync(sideEffectCounterPath, "", "utf8");
  const origNonGitPdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x00, 0x01, 0x02]);
  const newNonGitPdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x00, 0x09, 0x09, 0x09]);
  try {
  await runOmpScenario({
    name: "s9-nongit",
    mode: "assist",
    rigor: "balanced",
    initGit: false,
    withUI: true,
    onUiRequest() {
      nonGitConfirmCalls += 1;
      return { confirmed: true };
    },
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      if (isChildSession(msgs)) {
        const allText = msgs.map(msgText).join("\n");
        if (allText.includes("zero-history independent reviewer")) {
          if (allText.includes("Edit non-git doc and binary")) {
            return sseText("VERDICT: PASS\nNon-Git CoW deliverable verified cleanly.");
          }
          if (allText.includes("Read-only non-git survey")) {
            return sseText("VERDICT: PASS\nRead-only survey verified cleanly.");
          }
          actionReviewCount += 1;
          if (allText.includes("External non-git check")) actionReviewSawGoal = true;
          if (actionReviewCount >= 2 && allText.includes("Captured external execution receipt") && allText.includes("EXT-42")) actionReviewSawReceipt = true;
          const deliverablePart = allText.split("Worker deliverable / report:")[1] ?? allText;
          if (deliverablePart.includes("中文地址")) {
            return sseText("VERDICT: FAIL\n- Address must be English/Pinyin per acceptance.");
          }
          return sseText("VERDICT: PASS\nDeliverable matches English/Pinyin acceptance.\nUNVERIFIED:\n- Visual page layout requires human visual confirmation");
        }
        if (allText.includes("Edit non-git doc and binary")) {
          if (last?.role === "tool") return sseText("Updated notes.md and scan.pdf inside isolated CoW workspace.");
          return sseToolCall("c-ng-write", "bash", {
            command: `printf 'cow-updated\\n' > notes.md && node -e "require('fs').writeFileSync('scan.pdf', Buffer.from([0x25,0x50,0x44,0x46,0x2d,0x31,0x2e,0x34,0x00,0x09,0x09,0x09]))"`,
          });
        }
        if (allText.includes("mode: action")) {
          const curTools = (body.tools ?? []).map((t: any) => String(t?.function?.name ?? t?.name ?? "")).filter(Boolean);
          if (!allText.includes("确认继续查")) {
            actionInitialToolNames = curTools;
            return sseToolCall("c-act-ask", "need_decision", { question: "需要确认网页选项？", options: ["继续", "跳过"] });
          }
          if (!allText.includes("Address must be English/Pinyin")) {
            if (last?.role === "tool") return sseText("已填写中文地址：上海市浦东新区（外部回执 EXT-42）。");
            return sseToolCall("c-act-side", "bash", { command: `printf x >> ${JSON.stringify(sideEffectCounterPath)}` });
          }
          actionRepairToolNames = curTools;
          if (allText.includes("EXT-42")) actionRepairSawReceipt = true;
          return sseText([
            "# Delivery Summary",
            "Corrected the delivery report formatting to standard English and Pinyin based on captured receipt EXT-42 without repeating any external submission.",
            "All mandatory contact, postal code, district, and municipality inputs passed client-side validation with zero warnings.",
            "Cross-checked the transliteration against the traveler passport record and confirmed exact spelling alignment across all fields.",
            "## Verified Fields",
            "- Street Address: Room 1003, Building 24, Jinhe Xinyuan Residential Quarter, Century Avenue Corridor.",
            "- District and Municipality: Pudong New Area, Shanghai Municipality, Postal Code 200120, People's Republic of China.",
            "- Submission Status: Draft saved cleanly on the remote portal without touching any local workspace files.",
            "- Remaining Scope: Subjective visual layout, button spacing, and print preview alignment still require human visual confirmation.",
          ].join("\n"));
        }
        return sseText("Read-only non-Git survey complete.");
      }
      if (isBgWakeup(last)) return sseText("非 Git 后台任务状态已更新。");
      if (last?.role === "tool") {
        const txt = msgText(last);
        if (txt.includes("改动文件 (2)")) nonGitPreviewText = txt;
        return sseText("收到。");
      }
      const prompt = msgText(last ?? {});
      if (prompt.includes("改一下本地文档")) return sseToolCall("m-ng-w", "dag_run", { template: "implement", goal: "Edit non-git doc and binary" });
      if (prompt.includes("撤回非Git改动")) return sseToolCall("m-ng-undo", "dag_apply", { action: "undo" });
      if (prompt.includes("只读调研一下")) return sseToolCall("m-ng-r", "dag_run", { template: "investigate", goal: "Read-only non-git survey" });
      if (prompt.includes("外部检查一下")) {
        return sseToolCall("m-ng-a", "dag_run", {
          template: "action",
          goal: "External non-git check",
          retryable: false,
          acceptance: ["Use English/Pinyin format"],
        });
      }
      if (prompt.includes("确认继续查")) return sseToolCall("m-ng-ans", "dag_control", { action: "answer", stepId: "action", answer: "确认继续查" });
      return sseText("收到。");
    },
    async drive({ send, waitForNext, waitForState, cwd }) {
      writeFileSync(path.join(cwd, "notes.md"), "orig-notes\n");
      writeFileSync(path.join(cwd, "scan.pdf"), origNonGitPdf);
      const s1 = waitForNext((e) => e.type === "session_settled", "non-git cow write settled");
      await send({ type: "prompt", id: "p-ng-w", message: "改一下本地文档" });
      await Promise.all([
        s1,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          if (!existsSync(p)) return false;
          const st = JSON.parse(readFileSync(p, "utf8"));
          return st.status === "applied" && st.autoApplied === true;
        }, "non-git cow write auto-applied"),
      ]);
      const cowState = JSON.parse(readFileSync(path.join(cwd, ".omp-rails", "active-run.json"), "utf8"));
      assert.equal(cowState.workspaceDriver, "native_cow", "non-Git write must run via native_cow driver");
      assert.equal(nonGitConfirmCalls, 0, "non-Git verified ordinary edit must auto-apply with 0 confirm modals");
      assert.equal(readFileSync(path.join(cwd, "notes.md"), "utf8"), "cow-updated\n", "non-Git auto-apply must land notes.md");
      assert.equal(readFileSync(path.join(cwd, "scan.pdf")).equals(newNonGitPdf), true, "non-Git auto-apply must land binary scan.pdf");
      assert.equal(existsSync(path.join(cwd, ".git")), false, "NativeCowDriver must never create .git in user dir");

      const su = waitForNext((e) => e.type === "session_settled", "non-git undo settled");
      await send({ type: "prompt", id: "p-ng-undo", message: "撤回非Git改动" });
      await su;
      assert.equal(readFileSync(path.join(cwd, "notes.md"), "utf8"), "orig-notes\n", "non-Git undo must restore notes.md");
      assert.equal(readFileSync(path.join(cwd, "scan.pdf")).equals(origNonGitPdf), true, "non-Git undo must restore binary scan.pdf");
      void nonGitPreviewText;

      const s2 = waitForNext((e) => e.type === "session_settled", "non-git read turn settled");
      await send({ type: "prompt", id: "p-ng-r", message: "只读调研一下" });
      await Promise.all([
        s2,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          return existsSync(p) && JSON.parse(readFileSync(p, "utf8")).status === "completed";
        }, "non-git read-only completed"),
      ]);
      const s3 = waitForNext((e) => e.type === "session_settled", "non-git action waiting_decision settled");
      await send({ type: "prompt", id: "p-ng-a", message: "外部检查一下" });
      await Promise.all([
        s3,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          if (!existsSync(p)) return false;
          const st = JSON.parse(readFileSync(p, "utf8"));
          return st.status === "waiting_decision" && st.steps?.[0]?.id === "action";
        }, "non-git action waiting_decision"),
      ]);
      const s4 = waitForNext((e) => e.type === "session_settled", "non-git action reviewed & repaired completed");
      await send({ type: "prompt", id: "p-ng-ans", message: "确认继续查" });
      await Promise.all([
        s4,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          if (!existsSync(p)) return false;
          const st = JSON.parse(readFileSync(p, "utf8"));
          return st.status === "completed" && st.steps?.[0]?.id === "action";
        }, "non-git action completed after blind-review repair"),
      ]);
      const finalActionState = JSON.parse(readFileSync(path.join(cwd, ".omp-rails", "active-run.json"), "utf8"));
      assert.equal(actionReviewCount, 2, `action deliverable blind review must catch attempt 1 and pass attempt 2, got ${actionReviewCount}`);
      assert.equal(finalActionState.steps?.[0]?.reviewResult?.passed, true, "action step must persist passed reviewResult");
      assert.ok(
        Array.isArray(finalActionState.steps?.[0]?.reviewResult?.unverified)
          && finalActionState.steps[0].reviewResult.unverified.some((u: string) => u.includes("Visual page layout")),
        `action step must persist UNVERIFIED items, got: ${JSON.stringify(finalActionState.steps?.[0]?.reviewResult)}`,
      );
      assert.ok(
        typeof finalActionState.steps?.[0]?.reportPath === "string" && existsSync(finalActionState.steps[0].reportPath),
        "long action deliverable must offload reportPath to disk",
      );
      assert.ok(
        Array.isArray(finalActionState.steps?.[0]?.reportToc)
          && finalActionState.steps[0].reportToc.some((h: string) => h.includes("# Delivery Summary"))
          && finalActionState.steps[0].reportToc.some((h: string) => h.includes("## Verified Fields")),
        `long action deliverable must persist reportToc, got: ${JSON.stringify(finalActionState.steps?.[0]?.reportToc)}`,
      );
      assert.equal(actionInitialToolNames.includes("bash"), true, `action child must keep bash, got: ${actionInitialToolNames.join(",")}`);
      assert.equal(actionInitialToolNames.includes("eval"), true, `action child must keep eval/browser, got: ${actionInitialToolNames.join(",")}`);
      assert.equal(actionInitialToolNames.includes("write"), false, `action child must hide write, got: ${actionInitialToolNames.join(",")}`);
      assert.equal(actionInitialToolNames.includes("edit"), false, `action child must hide edit, got: ${actionInitialToolNames.join(",")}`);
      assert.equal(actionInitialToolNames.includes("dag_run"), false, `action child must NEVER re-enter omp-rails, got: ${actionInitialToolNames.join(",")}`);
      assert.equal(readFileSync(sideEffectCounterPath, "utf8").length, 1, "R2: external side effect must run strictly once across review repair");
      assert.equal(actionRepairToolNames.includes("bash"), false, `R2: post-side-effect repair must strip bash, got: ${actionRepairToolNames.join(",")}`);
      assert.equal(actionRepairToolNames.includes("eval"), false, `R2: post-side-effect repair must strip eval, got: ${actionRepairToolNames.join(",")}`);
      assert.equal(actionRepairSawReceipt, true, "R2: post-side-effect repair must receive attempt 1 receipt (EXT-42)");
      assert.equal(actionReviewSawGoal, true, "R6: blind review must receive overall plan goal");
      assert.equal(actionReviewSawReceipt, true, "D3: blind review 2 must receive captured external receipt (EXT-42)");
    },
  });
  } finally {
    rmSync(sideEffectCounterPath, { force: true });
  }
  console.log("  ✓ Scenario 9: headless --no-ui blocks apply (V08), non-Git runs real NativeCoW isolated write (text+binary apply/undo, zero .git) & read/action R2 single-shot repair + blind review");
}

// Scenario 10: Integrated candidate fastVerify failure + N01 verifying barrier & real cross-process crash recovery (S07/S08).
async function scenario10IntegrationVerifyAndCrashRecovery(): Promise<void> {
  let earlyConfirmCalls = 0;
  let blockedDuringVerifying = false;
  await runOmpScenario({
    name: "s10-v01",
    mode: "assist",
    rigor: "fast",
    withUI: true,
    onUiRequest() {
      earlyConfirmCalls += 1;
      return { confirmed: true };
    },
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      if (isChildSession(msgs)) {
        if (last?.role === "tool") return sseText("Branch edit done.");
        const prompt = msgs.map(msgText).join("\n");
        if (prompt.includes("Branch A")) return sseToolCall("ca", "write", { path: "a.txt", content: "A\n" });
        return sseToolCall("cb", "write", { path: "b.txt", content: "B\n" });
      }
      if (isBgWakeup(last)) return sseText("收到并行任务完成通知。");
      if (last?.role === "tool") {
        if (msgText(last).includes("集成校验中")) blockedDuringVerifying = true;
        return sseText("已处理。");
      }
      const prompt = msgText(last ?? {});
      if (prompt.includes("并行执行两个互斥分支")) {
        const mutex = "if [ -f a.txt ] && [ -f b.txt ]; then sleep 2; exit 17; fi";
        return sseToolCall("m-v01", "dag_run", {
          goal: "Parallel mutually incompatible edits",
          steps: [
            { id: "a", title: "Branch A", goal: "Branch A writes a.txt", mode: "write", review: false, verify: [mutex] },
            { id: "b", title: "Branch B", goal: "Branch B writes b.txt", mode: "write", review: false, verify: [mutex] },
          ],
        });
      }
      if (prompt.includes("现在立即写回")) return sseToolCall("m-early-apply", "dag_apply", { action: "apply" });
      return sseText("收到。");
    },
    async drive({ send, waitForNext, waitForState, cwd }) {
      const s1 = waitForNext((e) => e.type === "session_settled", "v01 start + verify settled");
      await send({ type: "prompt", id: "p-v01", message: "并行执行两个互斥分支" });
      await waitForState(() => {
        const p = path.join(cwd, ".omp-rails", "active-run.json");
        return existsSync(p) && JSON.parse(readFileSync(p, "utf8")).status === "verifying";
      }, "entered verifying state");
      await send({ type: "prompt", id: "p-early-apply", message: "现在立即写回" });
      await Promise.all([
        s1,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          return existsSync(p) && JSON.parse(readFileSync(p, "utf8")).status === "failed";
        }, "integrated verify failed"),
      ]);
      const st = JSON.parse(readFileSync(path.join(cwd, ".omp-rails", "active-run.json"), "utf8"));
      assert.equal(earlyConfirmCalls, 0, "apply during verifying must never open confirm dialog (N01)");
      assert.equal(blockedDuringVerifying, true, "apply during verifying must be explicitly blocked (N01)");
      assert.equal(existsSync(path.join(cwd, "a.txt")), false, "failed candidate must never land a.txt");
      assert.equal(existsSync(path.join(cwd, "b.txt")), false, "failed candidate must never land b.txt");
      assert.equal(st.status, "failed", "integrated candidate failing fastVerify must fail the run (V01)");
      assert.equal(st.candidateCommit, undefined, "failed integrated verification must clear candidateCommit");
      assert.ok(String(st.error ?? "").includes("集成复验失败"), `expected integrated verify failure reason, got: ${st.error}`);
      assert.equal(st.steps.every((s: any) => s.status === "passed"), true, "both individual branches passed before merge");
    },
  });

  const sharedDir = mkdtempSync(path.join(tmpdir(), "omp-v2-gate-s10-crash-"));
  try {
    initGitProject(sharedDir);
    await runOmpScenario({
      name: "s10-proc1",
      mode: "assist",
      rigor: "fast",
      existingCwd: sharedDir,
      initGit: false,
      onRequest(body) {
        const msgs = body.messages ?? [];
        const last = msgs.at(-1);
        if (isChildSession(msgs)) {
          if (last?.role === "tool") return sseText("Part 1 written.");
          return sseToolCall("c-p1", "write", { path: "part1.txt", content: "part1\n" });
        }
        if (isBgWakeup(last)) return sseText("收到第一阶段完成通知。");
        if (last?.role === "tool") return sseText("已启动第一阶段。");
        if (msgText(last ?? {}).includes("执行第一阶段")) {
          return sseToolCall("m-p1", "dag_run", {
            goal: "Two-phase recovery test",
            steps: [{ id: "s1", title: "Part 1", goal: "Write part1.txt", mode: "write", review: false }],
          });
        }
        return sseText("收到。");
      },
      async drive({ send, waitForNext, waitForState, cwd }) {
        const s1 = waitForNext((e) => e.type === "session_settled", "proc1 start settled");
        await send({ type: "prompt", id: "p-proc1", message: "执行第一阶段" });
        await Promise.all([
          s1,
          waitForState(() => {
            const p = path.join(cwd, ".omp-rails", "active-run.json");
            return existsSync(p) && JSON.parse(readFileSync(p, "utf8")).status === "ready_to_apply";
          }, "proc1 s1 ready_to_apply"),
        ]);
      },
    });

    const runFile = path.join(sharedDir, ".omp-rails", "active-run.json");
    const crashedS07 = JSON.parse(readFileSync(runFile, "utf8"));
    assert.ok(crashedS07.steps[0]?.commitSha, "proc1 s1 must have a real git commitSha");
    crashedS07.status = "running";
    delete crashedS07.candidateCommit;
    delete crashedS07.candidateBranch;
    delete crashedS07.candidateWorktree;
    crashedS07.steps.push({
      id: "s2",
      title: "Part 2",
      goal: "Write part2.txt on top of part1.txt",
      mode: "write",
      dependsOn: ["s1"],
      review: false,
      status: "pending",
      attempts: 0,
      changedFiles: [],
      verifyRuns: [],
    });
    writeFileSync(runFile, JSON.stringify(crashedS07, null, 2));

    await runOmpScenario({
      name: "s10-proc2-s07",
      mode: "assist",
      rigor: "fast",
      existingCwd: sharedDir,
      initGit: false,
      onRequest(body) {
        const msgs = body.messages ?? [];
        const last = msgs.at(-1);
        if (isChildSession(msgs)) {
          if (last?.role === "tool") return sseText("Part 2 written.");
          return sseToolCall("c-p2", "write", { path: "part2.txt", content: "part2\n" });
        }
        if (isBgWakeup(last)) return sseText("收到第二阶段完成通知。");
        if (last?.role === "tool") return sseText("已从崩溃点恢复并派发第二阶段。");
        if (msgText(last ?? {}).includes("恢复未完成的后台计划")) {
          return sseToolCall("m-res-s07", "dag_control", { action: "resume" });
        }
        return sseText("收到。");
      },
      async drive({ send, waitForNext, waitForState, cwd }) {
        const s1 = waitForNext((e) => e.type === "session_settled", "proc2 resume settled");
        await send({ type: "prompt", id: "p-res-s07", message: "恢复未完成的后台计划" });
        await Promise.all([
          s1,
          waitForState(() => {
            const st = JSON.parse(readFileSync(path.join(cwd, ".omp-rails", "active-run.json"), "utf8"));
            return st.steps.length === 2 && st.steps[1]?.status === "passed" && st.status === "ready_to_apply";
          }, "proc2 s2 completed and integrated"),
        ]);
      },
    });

    const crashedS08 = JSON.parse(readFileSync(runFile, "utf8"));
    crashedS08.status = "running";
    delete crashedS08.candidateCommit;
    delete crashedS08.candidateBranch;
    delete crashedS08.candidateWorktree;
    writeFileSync(runFile, JSON.stringify(crashedS08, null, 2));

    let proc3ChildCalls = 0;
    await runOmpScenario({
      name: "s10-proc3-s08",
      mode: "assist",
      rigor: "fast",
      existingCwd: sharedDir,
      initGit: false,
      withUI: true,
      onUiRequest: () => ({ confirmed: true }),
      onRequest(body) {
        const msgs = body.messages ?? [];
        const last = msgs.at(-1);
        if (isChildSession(msgs)) {
          proc3ChildCalls += 1;
          return sseText("Unexpected child call");
        }
        if (isBgWakeup(last)) return sseText("收到恢复通知。");
        if (last?.role === "tool") return sseText("已处理。");
        const prompt = msgText(last ?? {});
        if (prompt.includes("重建候选提交")) return sseToolCall("m-res-s08", "dag_control", { action: "resume" });
        if (prompt.includes("应用恢复后的改动")) return sseToolCall("m-app-s08", "dag_apply", { action: "apply" });
        return sseText("收到。");
      },
      async drive({ send, waitForNext, waitForState, cwd }) {
        const s1 = waitForNext((e) => e.type === "session_settled", "proc3 rebuild settled");
        await send({ type: "prompt", id: "p-res-s08", message: "重建候选提交" });
        await Promise.all([
          s1,
          waitForState(() => {
            const st = JSON.parse(readFileSync(path.join(cwd, ".omp-rails", "active-run.json"), "utf8"));
            return st.status === "ready_to_apply" && Boolean(st.candidateCommit);
          }, "proc3 rebuilt missing candidateCommit"),
        ]);
        assert.equal(proc3ChildCalls, 0, "S08 candidate rebuild must not re-run already passed child steps");

        const s2 = waitForNext((e) => e.type === "session_settled", "proc3 apply settled");
        await send({ type: "prompt", id: "p-app-s08", message: "应用恢复后的改动" });
        await Promise.all([
          s2,
          waitForState(() => existsSync(path.join(cwd, "part1.txt")) && existsSync(path.join(cwd, "part2.txt")), "recovered part1 & part2 applied"),
        ]);
        assert.equal(readFileSync(path.join(cwd, "part1.txt"), "utf8"), "part1\n");
        assert.equal(readFileSync(path.join(cwd, "part2.txt"), "utf8"), "part2\n");
      },
    });
  } finally {
    rmSync(sharedDir, { recursive: true, force: true });
  }
  console.log("  ✓ Scenario 10: integrated fastVerify blocks incompatible merge (V01) & cross-process crash recovery resumes S07/S08 cleanly");
}

// Scenario 11: Route A deterministic hard cut-off in assist mode (1st file allowed, 2nd file blocked -> dag_run via NativeCowDriver).
async function scenario11AssistRouteAHardCutOff(): Promise<void> {
  let secondWriteBlocked = false;
  let stepN = 0;
  await runOmpScenario({
    name: "s11-route-a",
    mode: "assist",
    rigor: "fast",
    initGit: false,
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      if (isChildSession(msgs)) {
        if (last?.role === "tool") return sseText("Updated b.md in CoW workspace.");
        return sseToolCall("c-s11-b", "write", { path: "b.md", content: "from-dag\n" });
      }
      if (isBgWakeup(last)) return sseText("收到后台任务完成通知。");
      if (last?.role === "tool") {
        const txt = msgText(last);
        if (stepN === 1) {
          stepN = 2;
          return sseToolCall("m-s11-w2", "write", { path: "b.md", content: "direct-b\n" });
        }
        if (stepN === 2 && txt.includes("[omp-rails coordinator]") && txt.includes("dag_run")) {
          secondWriteBlocked = true;
          stepN = 3;
          return sseToolCall("m-s11-dag", "dag_run", {
            goal: "Update b.md via isolated pipeline",
            steps: [{ id: "wb", title: "Write b", goal: "Write b.md", mode: "write", review: false }],
          });
        }
        return sseText("已转入后台流水线。");
      }
      if (msgText(last ?? {}).includes("先改 a.md 再改 b.md")) {
        stepN = 1;
        return sseToolCall("m-s11-w1", "write", { path: "a.md", content: "direct-a\n" });
      }
      return sseText("收到。");
    },
    async drive({ send, waitForNext, waitForState, cwd }) {
      const s1 = waitForNext((e) => e.type === "session_settled", "route-a cut-off settled");
      await send({ type: "prompt", id: "p-s11", message: "先改 a.md 再改 b.md" });
      await Promise.all([
        s1,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          return existsSync(p) && JSON.parse(readFileSync(p, "utf8")).status === "ready_to_apply";
        }, "route-a pivoted to dag_run ready_to_apply"),
      ]);
      assert.equal(secondWriteBlocked, true, "Route A must hard-block 2nd distinct direct local file write in assist mode");
      assert.equal(readFileSync(path.join(cwd, "a.md"), "utf8"), "direct-a\n", "1st direct file write must remain fast & allowed");
      assert.equal(existsSync(path.join(cwd, "b.md")), false, "blocked 2nd file must NOT be written directly to host before apply");
      const st = JSON.parse(readFileSync(path.join(cwd, ".omp-rails", "active-run.json"), "utf8"));
      assert.equal(st.workspaceDriver, "native_cow", "pivoted non-Git dag_run must execute via NativeCowDriver");
    },
  });
  console.log("  ✓ Scenario 11: assist Route A allows 1st file edit, hard-blocks 2nd direct file edit & pivots cleanly into non-Git NativeCoW dag_run");
}

console.log(`Running v2 real OMP RPC release gate against ${ompBin} (${detectedOmpVersion})...`);
await scenario1OffZeroIntrusion();
await scenario2TemplateImplementAndApply();
await scenario3ParallelMerge();
await scenario4DynamicExtend();
await scenario5NeedDecisionAndResume();
await scenario6CustomAgentAndAudit();
await scenario7CleanRoomPackaging();
await scenario8StrictCoordinator();
await scenario9HeadlessAndNonGitFailClosed();
await scenario10IntegrationVerifyAndCrashRecovery();
await scenario11AssistRouteAHardCutOff();
console.log(`ALL 11 REAL OMP (${detectedOmpVersion}) RPC RELEASE GATES PASSED.`);
