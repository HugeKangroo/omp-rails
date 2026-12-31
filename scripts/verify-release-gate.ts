/**
 * Zero-API-cost v2 release smoke gate against the REAL installed `omp` binary
 * (--mode rpc --offline) using a deterministic local loopback OpenAI-compatible SSE server.
 *
 * Scenarios verified against real OMP (version detected dynamically):
 *   1. mode="off" zero intrusion (no <omp-rails-playbook> injection, harness tools hidden).
 *   2. Template `implement`: real ctx.startAgent -> isolated git worktree -> real fastVerify ->
 *      zero-history blind-review -> AGENTS.md hold + unpreviewed apply barrier + preview -> same-turn/next-turn
 *      declined/approved confirm (A01/A3) + drift-safe undo (D02) -> named AGENTS.md still needs explicit final confirmation.
 *   3. Parallel Git edits -> integrated review -> silent default auto-apply + undo -> same edit with explicit review-first confirmation.
 *   4. Dynamic Append-Only `dag_control(action="extend")` appending a write step after investigate (check) step -> confirmed apply.
 *   5. Child `need_decision` -> preserved worktree -> user reply -> `dag_control(action="answer")` resume -> retain automatic delivery within the original scope.
 *   6. Native persistent `.omp/agents/custom-checker.md` loading + `project_audit` tool.
 *   7. Clean-room `bun pm pack` tarball -> 0 broken relative Markdown links -> offline `omp plugin install` ->
 *      `omp plugin doctor` (0 errors) -> real OMP boot WITHOUT `-e` auto-discovery + skill visibility.
 *   8. mode="strict_coordinator" hides edit/write/bash in main session while keeping dag_run.
 *   9. Headless `--no-ui` fail-closed apply (V08) + non-Git `ovnfs` isolation (text+binary auto-apply/undo, unverified PDF hold, zero `.git`) & `read`/`check`/`action` R2 single-shot read-only repair + blind review.
 *  10. Integrated multi-branch fastVerify failure (V01) + real cross-process crash recovery (S07/S08).
 *  11. A2 `assist` mode openness & protected-file boundary (multi-file ordinary direct edits allowed, direct write to protected `AGENTS.md` blocked -> pivots to `dag_run` in non-Git dir).
 *  12. Interactive local cut markers: urgent input during independent work, batched choices, verification and reviewed delivery.
 *  13. Project agent applies its preloaded Skill to local samples, keeping manual methods and the independent check separate.
 *  14. Resolve retries from local logs using on-demand Skill discovery, then select the upgraded method in a fresh task.
 *  15. Real OMP pre-execution hook/schema rollback, write eval isolation, and mode=check after upstream unverified.
 *  16. Heavy `strict` mode (`mode="strict_coordinator"` + `rigor="strict"`) end-to-end harness stress suite:
 *      bridged `.gitignore` dataset + `.venv` scripts (excluding `.env` & `.ompignore`), `investigate` (`mode="check"`) probe,
 *      parallel `write` branches + `strict` falsification-probe repair + `check` + merged `_integrate` review + auto-apply/undo,
 *      protected `SPEC.md` hold + A3 `preview -> apply` confirm, and retryable vs one-shot `mode="action"` reconciliation.
 *
 * Run: `bun run check:e2e`
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { auditProjectKnowledge } from "../src/core/knowledge-audit.ts";
import { resolveLocalUriPath } from "../src/core/paths.ts";
import type { StepState } from "../src/core/types.ts";
import { checkViewer, clips, localViewer } from "./cut-marker-fixture.ts";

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

let yieldCallSeq = 0;
function sseReviewYield(
  verdict: "pass" | "revise" | "fail",
  summary: string,
  extra?: { findings?: Array<{ title: string; detail: string }>; unverified?: string[] },
): Response {
  return sseToolCall(`yield-ok-${++yieldCallSeq}`, "yield", { data: { verdict, summary, ...extra } });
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
  mode: "off" | "rails" | "native_prompt" | "assist" | "strict_coordinator";
  rigor?: "fast" | "balanced" | "strict";
  extensionMode?: "repo" | "tarball-link";
  withSkills?: boolean;
  withUI?: boolean;
  initGit?: boolean;
  existingCwd?: string;
  workspaceCacheDir?: string;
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
      if (last?.role === "tool" && String(last.tool_call_id ?? "").startsWith("yield-ok-")) {
        return sseText("Done.");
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

    const realHome = homedir();
    const localBin = path.join(realHome, ".local", "bin");
    const envPath = [process.env.PATH, localBin].filter(Boolean).join(path.delimiter);
    const ovnfsState = process.env.OVNFS_STATE ?? path.join(realHome, ".local", "state", "ovnfs");
    const ovnfsMount = process.env.OVNFS_MOUNT ?? path.join(realHome, "checkouts");
    const env: Record<string, string | undefined> = {
      HOME: home,
      TMPDIR: home,
      PATH: envPath,
      OVNFS_STATE: ovnfsState,
      OVNFS_MOUNT: ovnfsMount,
      OMP_RAILS_FALLBACK_LOG_PATH: path.join(home, "rails-fallback.jsonl"),
      ...(input.workspaceCacheDir ? { OMP_RAILS_WORKSPACE_CACHE_DIR: input.workspaceCacheDir } : {}),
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

      const bareRepo = path.join(home, "omp-rails.git");
      const gitRun = (gitCwd: string, ...args: string[]) =>
        execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@local", "-c", "commit.gpgsign=false", ...args], { cwd: gitCwd, stdio: "pipe" });
      gitRun(pkgDir, "init", "-q", "-b", "main");
      gitRun(pkgDir, "add", "-A");
      gitRun(pkgDir, "commit", "-qm", "pack");
      gitRun(home, "clone", "--bare", "-q", pkgDir, bareRepo);
      gitRun(bareRepo, "update-server-info");
      const gitServer = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(req) {
          const rel = new URL(req.url).pathname.replace(/^\/local\/omp-rails\.git\//, "");
          const abs = path.join(bareRepo, rel);
          return existsSync(abs) ? new Response(Bun.file(abs)) : new Response("not found", { status: 404 });
        },
      });
      try {
        const instProc = Bun.spawn([ompBin, "plugin", "install", `http://127.0.0.1:${gitServer.port}/local/omp-rails.git`], {
          cwd, env, stdout: "pipe", stderr: "pipe",
        });
        const [instOut, instErr, instCode] = await Promise.all([
          new Response(instProc.stdout).text(), new Response(instProc.stderr).text(), instProc.exited,
        ]);
        assert.equal(instCode, 0, `omp plugin install failed: ${instOut}\n${instErr}`);
      } finally {
        gitServer.stop(true);
      }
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
        "--no-session", ...(input.withSkills ? [] : ["--no-skills"]), "--no-rules", "--no-context-files", "--no-lsp", "--no-title",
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

const isChildSession = (msgs: readonly ChatMsg[]) => {
  const t = msgText(msgs[0] ?? {});
  return t.includes("inside a clean, isolated session") || t.includes("inside a clean, zero-history session");
};

const isBlindReviewSession = (msgs: readonly ChatMsg[]) =>
  msgText(msgs[0] ?? {}).includes("zero-history independent reviewer");

const isBgWakeup = (m?: ChatMsg): boolean => {
  const txt = msgText(m ?? {});
  return m?.role === "user" && txt.includes("<system-notice>") && !txt.includes("Tool command inventory changed");
};

const readRun = (cwd: string) => JSON.parse(readFileSync(path.join(cwd, ".omp-rails", "active-run.json"), "utf8"));
const modalRequests = (events: any[]) =>
  events.filter((e) => e.type === "extension_ui_request" && (e.method === "confirm" || e.method === "select"));

function assertSilentAutoApply(events: any[], cwd: string): void {
  const run = readRun(cwd);
  assert.equal(run.applyMode, "auto");
  assert.equal(run.status, "applied");
  assert.equal(run.autoApplied, true);
  assert.deepEqual(modalRequests(events), [], "verified ordinary files must not prompt before or after execution");
  const ui = events.filter((e) => e.type === "extension_ui_request");
  assert.doesNotMatch(JSON.stringify(ui), /后台改动已就绪|后台改动已暂存待确认/, "no transient ready notification before auto-apply");
}

async function approvePendingWrite({ send, waitForNext, cwd, events }: ScenarioDriver, files: string[]): Promise<void> {
  assert.equal(readRun(cwd).applyMode, "confirm");
  for (const file of files) assert.equal(existsSync(path.join(cwd, file)), false, `must hold ${file} until user confirms`);
  assert.deepEqual(modalRequests(events), []);
  const settled = waitForNext((e) => e.type === "session_settled", "manual apply settled");
  await send({ type: "prompt", id: "p-apply", message: "确认写回后台改动" });
  await settled;
  const modals = modalRequests(events);
  assert.deepEqual(modals, [], "human-turn confirmation of ordinary files must not double-prompt with a modal");
  const applied = readRun(cwd);
  assert.equal(applied.status, "applied");
  assert.notEqual(applied.autoApplied, true);
}

// Scenario 1: mode="off" preserves native OMP cleanly.
async function scenario1OffZeroIntrusion(rigor: "fast" | "balanced" | "strict"): Promise<void> {
  let sawPlaybook = false;
  let sawHarnessTool = false;
  await runOmpScenario({
    name: `s1-off-${rigor}`,
    mode: "off", rigor,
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
  console.log(`  ✓ Scenario 1: off + ${rigor} preserves native OMP (zero playbook, harness tools hidden)`);
}

// Scenario 2: Template implement -> ctx.startAgent -> worktree -> fastVerify -> blind review -> preview(AGENTS.md) -> same-turn barrier -> declined confirm (A01) -> approved confirm -> drift-safe undo (D02) -> clean undo.
async function scenario2TemplateImplementAndApply(): Promise<void> {
  let sawReview = false;
  let sawWakeupExcerpt = false;
  let previewText = "";
  let blockedUnpreviewedApply = false;
  let blockedDeclinedApply = false;
  let blockedDriftUndo = false;
  let allowConfirm = false;
  let confirmCalls = 0;
  let lastOvConfirmBody = "";
  let childToolNames: string[] = [];
  let reviewToolNames: string[] = [];
  let childSysPrompt = "";
  let reviewSysPrompt = "";
  let childSawUserBrief = false;
  let reviewSawUserBrief = false;
  let reviewProbeSawOk = false;
  let previewTurnNeedsSameTurnApply = false;

  await runOmpScenario({
    name: "s2-implement",
    mode: "assist",
    rigor: "balanced",
    withUI: true,
    onUiRequest(ev) {
      if (ev.method === "confirm") {
        confirmCalls += 1;
        lastOvConfirmBody = String(ev.message ?? "");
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
        if (last?.role !== "tool") {
          return sseToolCall("rev-probe-1", "bash", { command: "cat result.txt && printf scratch > .blind-probe.tmp" });
        }
        if (msgText(last).trim() === "ok") reviewProbeSawOk = true;
        return sseReviewYield("pass", "Verified deliverable cleanly.");
      }
      if (isChildSession(msgs)) {
        const all = msgs.map(msgText).join("\n");
        if (all.includes("Verbatim human user request") && all.includes("帮我生成 result.txt")) {
          childSawUserBrief = true;
        }
        if (childToolNames.length === 0) {
          childToolNames = (body.tools ?? []).map((t: any) => t?.function?.name ?? t?.name ?? "");
          childSysPrompt = msgText(msgs[0] ?? {});
        }
        if (all.includes("Update plugin-overrides.json")) {
          if (last?.role === "tool") return sseText("Updated .omp/plugin-overrides.json.");
          return sseToolCall("c-ov-w", "write", { path: ".omp/plugin-overrides.json", content: JSON.stringify({ settings: { "omp-rails": { rigor: "strict" } } }) + "\n" });
        }
        if (all.includes("Named AGENTS.md update")) {
          const tc = msgs.filter((m) => m.role === "tool").length;
          if (tc === 0) return sseToolCall("c-na-1", "write", { path: "result.txt", content: "ok\n" });
          if (tc === 1) return sseToolCall("c-na-2", "write", { path: "AGENTS.md", content: "# Project Map\n" });
          return sseText("Wrote result.txt and AGENTS.md.");
        }
        if (all.includes("本轮未要求修改的受保护治理/配置路径")) {
          if (last?.role === "tool") return sseText("Reverted unrequested AGENTS.md; kept result.txt.");
          return sseToolCall("c-rm-agents", "bash", { command: "rm -f AGENTS.md" });
        }
        const toolCount = msgs.filter((m) => m.role === "tool").length;
        if (toolCount === 0) return sseToolCall("c-w1", "write", { path: "result.txt", content: "ok\n" });
        if (toolCount === 1) return sseToolCall("c-w2", "write", { path: "AGENTS.md", content: "# Unrequested\n" });
        return sseText("Wrote result.txt.");
      }
      if (isBgWakeup(last)) {
        if (msgText(last ?? {}).includes("结论摘要：")) sawWakeupExcerpt = true;
        return sseText("后台实现与复核状态已更新。");
      }
      if (last?.role === "tool") {
        const txt = msgText(last);
        if (txt.includes("改动文件")) previewText = txt;
        if (txt.includes("写回已拦截")) blockedUnpreviewedApply = true;
        if (txt.includes("写回已取消")) blockedDeclinedApply = true;
        if (txt.includes("撤回已中止")) blockedDriftUndo = true;
        if (previewTurnNeedsSameTurnApply) {
          previewTurnNeedsSameTurnApply = false;
          return sseToolCall("m-apply-sameturn", "dag_apply", { action: "apply" });
        }
        return sseText("已处理。");
      }
      const prompt = msgText(last ?? {});
      if (prompt.includes("帮我生成 result.txt")) {
        return sseToolCall("m-run", "dag_run", {
          template: "implement",
          goal: "Write result.txt",
          verify: ["grep -q '^ok$' result.txt"],
        });
      }
      if (prompt.includes("请更新 .omp/plugin-overrides.json")) {
        return sseToolCall("m-run-ov", "dag_run", {
          template: "implement",
          goal: "Update plugin-overrides.json",
        });
      }
      if (prompt.includes("不预览直接写回")) {
        return sseToolCall("m-apply-unpreviewed", "dag_apply", { action: "apply" });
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
          goal: "Named AGENTS.md update",
          applyMode: "auto",
          verify: ["grep -q '^ok$' result.txt"],
        });
      }
      if (prompt.includes("撤回本次规范改动")) return sseToolCall("m-undo-named", "dag_apply", { action: "undo" });
      if (prompt.includes("撤回配置改动")) return sseToolCall("m-undo-ov", "dag_apply", { action: "undo" });
      return sseText("完成。");
    },
    async drive({ send, waitForNext, waitForState, cwd, events }) {
      const startSettled = waitForNext((e) => e.type === "session_settled", "start settled");
      await send({ type: "prompt", id: "p-start", message: "帮我生成 result.txt" });
      await Promise.all([
        startSettled,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          if (!existsSync(p)) return false;
          const st = JSON.parse(readFileSync(p, "utf8"));
          return st.status === "applied" && st.autoApplied === true;
        }, "result.txt auto-applied after reverting unrequested AGENTS.md"),
      ]);
      assert.equal(sawWakeupExcerpt, true, "background wakeup must carry inline conclusion excerpt (H03)");
      assert.equal(readFileSync(path.join(cwd, "result.txt"), "utf8"), "ok\n");
      assert.equal(existsSync(path.join(cwd, "AGENTS.md")), false, "unrequested AGENTS.md must be reverted in background");
      assert.equal(existsSync(path.join(cwd, ".blind-probe.tmp")), false, "blind review probe file must never leak");
      assert.equal(confirmCalls, 0);
      assert.deepEqual(modalRequests(events), []);
      const partAState = readRun(cwd);
      assert.ok(partAState.steps[0]?.verifyRuns?.some((v: any) => v.exitCode === 0), "fastVerify must actually execute and pass");
      for (const forbidden of ["manage_skill", "learn", "dag_run", "lsp", "memory_edit"]) {
        assert.ok(!childToolNames.includes(forbidden), `child write session must exclude ${forbidden}`);
      }
      assert.ok(childToolNames.includes("task"), "trusted child write session must expose Layer-2 task");
      for (const probeTool of ["bash", "eval"]) {
        assert.ok(reviewToolNames.includes(probeTool), `write blind review must expose isolated local probe tool ${probeTool}`);
      }
      for (const mut of ["edit", "write", "ast_edit", "browser", "fetch", "task", "wait", "dag_run", "need_decision", "manage_skill", "learn"]) {
        assert.ok(!reviewToolNames.includes(mut), `write blind review must exclude ${mut}`);
      }
      assert.ok(childSysPrompt.includes("Every turn costs seconds") && childSysPrompt.includes("# Tool Inventory"), "child write session must inherit OMP native system prompt");
      assert.ok(childSysPrompt.includes("# Delegation") && childSysPrompt.includes("# 2. Verify & Hand-off"), "rails child write session must adopt OMP # Delegation and reconcile # 2. Hand-off");
      assert.ok(childSysPrompt.includes("need_decision"), "child write system prompt must expose need_decision");
      const reviewInv = reviewSysPrompt.match(/# Tool Inventory\n([^\n]+)/)?.[1] ?? "";
      assert.ok(reviewSysPrompt.includes("Every turn costs seconds"), "blind review must inherit OMP native system prompt");
      assert.ok(!reviewSysPrompt.includes("<repo-rules>"), "zero-history blind review (noContextFiles=true) must not inject AGENTS.md repo rules");
      for (const mut of ["edit", "write", "ast_edit", "browser", "fetch", "task", "wait", "dag_run", "need_decision", "manage_skill", "learn"]) {
        assert.ok(!reviewInv.split(/[,\s]+/).includes(mut), `blind review # Tool Inventory must exclude ${mut}`);
      }
      assert.equal(reviewProbeSawOk, true, "write blind review must execute real bash falsification probe against sealed snapshot");
      assert.equal(sawReview, true);
      assert.equal(childSawUserBrief, true);
      assert.equal(reviewSawUserBrief, true);

      writeFileSync(path.join(cwd, "result.txt"), "human edit\n");
      const driftUndoSettled = waitForNext((e) => e.type === "session_settled", "drift-undo settled");
      await send({ type: "prompt", id: "p-undo-drift", message: "撤回刚才写回的改动" });
      await driftUndoSettled;
      assert.equal(blockedDriftUndo, true, "undo must abort when user edited applied file after apply");
      assert.equal(readFileSync(path.join(cwd, "result.txt"), "utf8"), "human edit\n", "drift-aborted undo must preserve human edit");

      writeFileSync(path.join(cwd, "result.txt"), "ok\n");
      const cleanUndoSettled = waitForNext((e) => e.type === "session_settled", "clean-undo settled");
      await send({ type: "prompt", id: "p-undo-clean", message: "我已还原手工编辑，请再次撤回" });
      await Promise.all([
        cleanUndoSettled,
        waitForState(() => !existsSync(path.join(cwd, "result.txt")), "result.txt undone"),
      ]);

      const authStartSettled = waitForNext((e) => e.type === "session_settled", "named AGENTS.md start settled");
      await send({ type: "prompt", id: "p-start-auth", message: "请更新 AGENTS.md 并写入 result.txt" });
      await Promise.all([
        authStartSettled,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          if (!existsSync(p)) return false;
          const st = JSON.parse(readFileSync(p, "utf8"));
          return st.runId !== partAState.runId && st.status === "applied" && st.autoApplied === true;
        }, "planned AGENTS.md auto-applied"),
      ]);
      assert.equal(confirmCalls, 0, "planned AGENTS.md must auto-apply without extra modal");
      assert.equal(readFileSync(path.join(cwd, "result.txt"), "utf8"), "ok\n");
      assert.equal(readFileSync(path.join(cwd, "AGENTS.md"), "utf8"), "# Project Map\n");
      const namedUndoSettled = waitForNext((e) => e.type === "session_settled", "named undo settled");
      await send({ type: "prompt", id: "p-undo-named", message: "撤回本次规范改动" });
      await Promise.all([
        namedUndoSettled,
        waitForState(() => !existsSync(path.join(cwd, "result.txt")) && !existsSync(path.join(cwd, "AGENTS.md")), "named files undone"),
      ]);

      const ovStartSettled = waitForNext((e) => e.type === "session_settled", "overrides start settled");
      await send({ type: "prompt", id: "p-start-ov", message: "请更新 .omp/plugin-overrides.json 开启严格模式" });
      await Promise.all([
        ovStartSettled,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          if (!existsSync(p)) return false;
          const st = JSON.parse(readFileSync(p, "utf8"));
          return st.goal === "Update plugin-overrides.json" && st.status === "ready_to_apply"
            && st.autoApplyHoldReason?.includes(".omp/plugin-overrides.json");
        }, "overrides held for confirmation"),
      ]);
      assert.equal(existsSync(path.join(cwd, ".omp", "plugin-overrides.json")), false);
      assert.equal(confirmCalls, 0);

      const unpreviewedSettled = waitForNext((e) => e.type === "session_settled", "unpreviewed-blocked settled");
      await send({ type: "prompt", id: "p-unpreviewed", message: "不预览直接写回" });
      await unpreviewedSettled;
      assert.equal(blockedUnpreviewedApply, true, "apply before preview on overrides must be blocked");
      assert.equal(confirmCalls, 0);

      allowConfirm = false;
      const previewDeclineSettled = waitForNext((e) => e.type === "session_settled", "preview-and-decline settled");
      await send({ type: "prompt", id: "p-preview", message: "预览并应用改动" });
      await previewDeclineSettled;
      assert.ok(previewText.includes("⚠️ 重要提示") && previewText.includes(".omp/plugin-overrides.json"));
      assert.equal(confirmCalls, 1, "preview + apply on overrides must open deterministic host confirm modal");
      assert.equal(blockedDeclinedApply, true, "declined host confirm must block apply");
      assert.ok(lastOvConfirmBody.includes("配置键：rigor"));
      assert.equal(existsSync(path.join(cwd, ".omp", "plugin-overrides.json")), false);

      allowConfirm = true;
      const confirmSettled = waitForNext((e) => e.type === "session_settled", "confirm settled");
      await send({ type: "prompt", id: "p-confirm", message: "我确认同意写入，请落盘" });
      await Promise.all([
        confirmSettled,
        waitForState(() => existsSync(path.join(cwd, ".omp", "plugin-overrides.json")), "overrides applied"),
      ]);
      assert.equal(confirmCalls, 2);
      assert.deepEqual(modalRequests(events).map((e) => [e.method, e.title]), Array(2).fill(["confirm", "确认写入受保护文件"]));

      const ovUndoSettled = waitForNext((e) => e.type === "session_settled", "ov undo settled");
      await send({ type: "prompt", id: "p-undo-ov", message: "撤回配置改动" });
      await Promise.all([
        ovUndoSettled,
        waitForState(() => !existsSync(path.join(cwd, ".omp", "plugin-overrides.json")), "overrides undone"),
      ]);
    },
  });
  console.log("  ✓ Scenario 2: template=implement + unrequested AGENTS.md background revert + planned AGENTS.md auto-apply + overrides deterministic modal + drift-safe undo (D02)");
}

async function checkDirtyGitDelivery() {
  const before = "user in progress\n", after = before + "verified addition\n";
  let reviews = 0;
  await runOmpScenario({
    name: "s3-overlay", mode: "strict_coordinator", rigor: "balanced", withUI: true,
    setupProject(cwd) {
      writeFileSync(path.join(cwd, "shared.txt"), "value in index\n");
      execFileSync("git", ["add", "shared.txt"], { cwd });
      writeFileSync(path.join(cwd, "shared.txt"), before);
      writeFileSync(path.join(cwd, "input.txt"), "untracked input\n");
      writeFileSync(path.join(cwd, ".gitignore"), "dist/\n");
      mkdirSync(path.join(cwd, "dist"));
      writeFileSync(path.join(cwd, "dist/included.txt"), "tracked input\n");
      execFileSync("git", ["add", "-f", "dist/included.txt"], { cwd });
    },
    onUiRequest() {
      return { confirmed: false };
    },
    onRequest({ messages = [] }) {
      const last = messages.at(-1);
      if (isBlindReviewSession(messages)) {
        reviews++;
        return sseReviewYield("pass", "The change preserves the existing line.");
      }
      if (isChildSession(messages)) {
        if (last?.role === "tool") return sseText("Updated shared.txt");
        return sseToolCall("overlay-write", "bash", { command: "grep -qx 'user in progress' shared.txt && echo 'verified addition' >> shared.txt" });
      }
      if (isBgWakeup(last)) return sseText("已自动写回。");
      if (last?.role === "tool") return sseText("已处理。");
      const request = msgText(last ?? {});
      if (request.includes("overlay-undo")) return sseToolCall("dirty-undo", "dag_apply", { action: "undo" });
      return sseToolCall("dirty-run", "dag_run", {
        goal: "Preserve the uncommitted line and append a line",
        steps: [{
          id: "update", title: "Update", mode: "write", goal: "Append to shared.txt", review: false,
          verify: ["grep -qx 'untracked input' input.txt && grep -qx 'tracked input' dist/included.txt && grep -qx 'verified addition' shared.txt"],
        }],
      });
    },
    async drive({ send, waitForNext, waitForState, events, cwd }) {
      const file = () => readFileSync(path.join(cwd, "shared.txt"), "utf8");
      const index = () => execFileSync("git", ["show", ":shared.txt"], { cwd, encoding: "utf8" });
      const ask = async (name: string) => {
        const settled = waitForNext(e => e.type === "session_settled", "overlay " + name);
        await send({ type: "prompt", id: name, message: "overlay-" + name });
        await settled;
      };
      await ask("start");
      await waitForState(() => readRun(cwd).status === "applied", "dirty candidate auto-applied");
      const run = readRun(cwd);
      assert.ok(run.workspaceDriver === "ovnfs" || run.workspaceDriver === "git", `unexpected workspaceDriver: ${run.workspaceDriver}`);
      assert.equal(run.applyMode, "auto");
      assert.equal(run.autoApplied, true);
      assert.equal(run.steps[0].reviewResult?.passed, true);
      assert.equal(reviews, 1);
      assert.deepEqual(modalRequests(events), []);
      assert.equal(file(), after);
      assert.equal(index(), "value in index\n");
      await ask("undo");
      assert.equal(file(), before);
      assert.equal(index(), "value in index\n");
      assert.equal(readRun(cwd).undone, true);
    },
  });
}

// Scenario 3: Identical parallel edits with default delivery and with an explicit request to see the changes first.
async function scenario3ParallelMerge(): Promise<void> {
  let manualPreview = "";
  let reviewedBothFiles = false;
  await runOmpScenario({
    name: "s3-parallel",
    mode: "assist",
    rigor: "balanced",
    withUI: true,
    onUiRequest(ev) {
      return { confirmed: ev.method === "confirm" && ev.title === "确认写入本地改动" };
    },
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      if (isBlindReviewSession(msgs)) {
        const prompt = msgs.map(msgText).join("\n");
        if (prompt.includes("branch_a.txt") && prompt.includes("branch_b.txt")) reviewedBothFiles = true;
        return sseReviewYield("pass", "Both branch outputs match their target files.");
      }
      if (isChildSession(msgs)) {
        if (last?.role === "tool") return sseText("Done branch edit.");
        const prompt = msgs.map(msgText).join("\n");
        if (prompt.includes("Branch A")) return sseToolCall("ca", "write", { path: "branch_a.txt", content: "A\n" });
        return sseToolCall("cb", "write", { path: "branch_b.txt", content: "B\n" });
      }
      if (isBgWakeup(last)) return sseText("并行分支已完成。");
      if (last?.role === "tool") {
        if (msgText(last).includes("改动文件 (2)")) manualPreview = msgText(last);
        return sseText("已处理。");
      }
      const prompt = msgText(last ?? {});
      if (prompt.includes("并行改两个文件")) {
        const previewFirst = prompt.includes("先给我看");
        return sseToolCall(previewFirst ? "m-par-manual" : "m-par", "dag_run", {
          goal: "Parallel edits",
          ...(previewFirst ? { applyMode: "confirm" } : {}),
          verify: ["grep -qx A branch_a.txt && grep -qx B branch_b.txt"],
          steps: [
            { id: "a", title: "Branch A", goal: "Branch A writes branch_a.txt", mode: "write" },
            { id: "b", title: "Branch B", goal: "Branch B writes branch_b.txt", mode: "write" },
          ],
        });
      }
      if (prompt.includes("撤回刚才的改动")) return sseToolCall("m-undo", "dag_apply", { action: "undo" });
      if (prompt.includes("预览这两个文件")) return sseToolCall("m-par-preview", "dag_apply", { action: "preview" });
      if (prompt.includes("确认写回后台改动")) return sseToolCall("m-par-apply", "dag_apply", { action: "apply" });
      return sseText("收到。");
    },
    async drive(driver) {
      const { send, waitForNext, waitForState, cwd, events } = driver;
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
      assertSilentAutoApply(events, cwd);
      assert.equal(reviewedBothFiles, true, "merged candidate must reach a blind reviewer");
      const merged = readRun(cwd);
      assert.equal(merged.integratedReview?.passed, true, "integrated review must survive apply");
      assert.ok(merged.integratedVerifyRuns?.some((v: any) => v.exitCode === 0), "integrated verification must survive apply");
      assert.equal(readFileSync(path.join(cwd, "branch_a.txt"), "utf8"), "A\n");
      assert.equal(readFileSync(path.join(cwd, "branch_b.txt"), "utf8"), "B\n");

      const s2 = waitForNext((e) => e.type === "session_settled", "parallel undo settled");
      await send({ type: "prompt", id: "p-undo", message: "撤回刚才的改动" });
      await Promise.all([
        s2,
        waitForState(() => !existsSync(path.join(cwd, "branch_a.txt")) && !existsSync(path.join(cwd, "branch_b.txt")), "parallel auto-apply undone"),
      ]);

      const manual = waitForNext((e) => e.type === "session_settled", "parallel confirm mode settled");
      await send({ type: "prompt", id: "p-par-confirm", message: "再并行改两个文件，先给我看，确认后再保存" });
      await Promise.all([
        manual,
        waitForState(() => {
          if (!existsSync(path.join(cwd, ".omp-rails", "active-run.json"))) return false;
          const run = readRun(cwd);
          return run.runId !== merged.runId && run.status === "ready_to_apply" && run.applyMode === "confirm";
        }, "explicit confirmation holds the same verified edit"),
      ]);
      const pending = readRun(cwd);
      assert.equal(pending.integratedReview?.passed, true);
      assert.ok(pending.integratedVerifyRuns?.some((v: any) => v.exitCode === 0));
      assert.equal(existsSync(path.join(cwd, "branch_a.txt")), false);
      assert.equal(existsSync(path.join(cwd, "branch_b.txt")), false);
      const preview = waitForNext((e) => e.type === "session_settled", "parallel manual preview");
      await send({ type: "prompt", id: "p-par-preview", message: "预览这两个文件" });
      await preview;
      assert.ok(manualPreview.includes("branch_a.txt") && manualPreview.includes("branch_b.txt"));
      await approvePendingWrite(driver, ["branch_a.txt", "branch_b.txt"]);
      assert.equal(readFileSync(path.join(cwd, "branch_a.txt"), "utf8"), "A\n");
      assert.equal(readFileSync(path.join(cwd, "branch_b.txt"), "utf8"), "B\n");
    },
  });
  await checkDirtyGitDelivery();
  console.log("  ✓ Scenario 3: parallel merge, manual/automatic delivery, dirty Git preview, apply and undo");
}

// Scenario 4: Dynamic append-only extend after read-only investigate step -> explicit confirmation.
async function scenario4DynamicExtend(): Promise<void> {
  let extendedSawFollowUpBrief = false;
  await runOmpScenario({
    name: "s4-extend",
    mode: "assist",
    rigor: "balanced",
    withUI: true,
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      if (isBlindReviewSession(msgs)) return sseReviewYield("pass", "Follow-up matches the requested output.");
      if (isChildSession(msgs)) {
        if (last?.role === "tool") return sseText("Extended step finished.");
        if (msgText(msgs[0] ?? {}).includes("mode: check") || msgText(msgs[0] ?? {}).includes("mode: read")) return sseText("Found target file README.md.");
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
          steps: [{
            id: "impl-ext", title: "Follow-up", goal: "Write extended.txt", mode: "write", dependsOn: ["investigate"],
            review: true, verify: ["grep -qx from-extend extended.txt"],
          }],
        });
      }
      if (prompt.includes("确认写回后台改动")) return sseToolCall("m-apply", "dag_apply", { action: "apply" });
      return sseText("收到。");
    },
    async drive(driver) {
      const { send, waitForNext, waitForState, cwd } = driver;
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
      await send({ type: "prompt", id: "p2", message: "追加实现步骤，生成 extended.txt" });
      await Promise.all([
        s2,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          const st = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
          return st && st.steps.length === 2 && st.status === "ready_to_apply";
        }, "extended step held for approval"),
      ]);
      assert.equal(extendedSawFollowUpBrief, true, "extended step must receive both initial & follow-up verbatim user brief");
      const extended = readRun(cwd).steps[1];
      assert.equal(extended.reviewResult?.passed, true);
      assert.ok(extended.verifyRuns?.some((v: any) => v.exitCode === 0));
      await approvePendingWrite(driver, ["extended.txt"]);
      assert.equal(readFileSync(path.join(cwd, "extended.txt"), "utf8"), "from-extend\n");
    },
  });
  console.log("  ✓ Scenario 4: dynamic append-only dag_control(extend) holds the new write for explicit confirmation");
}

// Scenario 5: Child need_decision -> preserved worktree -> user answer -> resume -> retain original automatic delivery.
async function scenario5NeedDecisionAndResume(): Promise<void> {
  let childTurn = 0;
  const answer = "用 JSON 吧";
  const question = "请选择配置格式";
  const choices = ["JSON", "YAML"];
  await runOmpScenario({
    name: "s5-decision",
    mode: "assist",
    rigor: "balanced",
    withUI: true,
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      if (isBlindReviewSession(msgs)) return sseReviewYield("pass", "Draft and JSON configuration match the answer.");
      if (isChildSession(msgs)) {
        const answered = msgs.some(m => msgText(m).includes(answer));
        if (last?.role === "tool") {
          if (answered) return sseText("Completed with JSON choice.");
          return sseToolCall("c-ask", "need_decision", { question, options: choices });
        }
        childTurn += 1;
        if (!answered) {
          return sseToolCall("c-draft", "write", { path: "draft.txt", content: "preserved\n" });
        }
        return sseToolCall("c-final", "write", { path: "config.json", content: "{\"ok\":true}\n" });
      }
      if (isBgWakeup(last)) {
        const wake = msgText(last ?? {});
        if (wake.includes(question) && choices.every(choice => wake.includes(choice))) return sseText("配置用 JSON 还是 YAML？");
        return sseText("收到后台任务状态更新。");
      }
      if (last?.role === "tool") return sseText("好的。");
      const prompt = msgText(last ?? {});
      if (prompt.includes("帮我生成配置")) {
        return sseToolCall("m-run", "dag_run", {
          goal: "Write config",
          verify: ["grep -qx preserved draft.txt && grep -q true config.json"],
          steps: [{ id: "cfg", title: "Write config", goal: "Create config", mode: "write", review: true }],
        });
      }
      if (prompt.includes(answer)) {
        return sseToolCall("m-ans", "dag_control", { action: "answer", stepId: "cfg", answer });
      }
      return sseText("好的。");
    },
    async drive(driver) {
      const { send, waitForNext, waitForState, cwd } = driver;
      const s1 = waitForNext((e) => e.type === "session_settled", "decision start settled");
      await send({ type: "prompt", id: "p1", message: "帮我生成配置" });
      await Promise.all([
        s1,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          return existsSync(p) && JSON.parse(readFileSync(p, "utf8")).status === "waiting_decision";
        }, "waiting_decision"),
      ]);

      await expectMainReply(driver, question, "配置用 JSON 还是 YAML？");
      const initial = readRun(cwd);
      assert.equal(initial.applyMode, "auto");
      assert.equal(existsSync(path.join(cwd, "draft.txt")), false);
      assert.deepEqual(modalRequests(driver.events), []);
      const s2 = waitForNext((e) => e.type === "session_settled", "decision answer settled");
      await send({ type: "prompt", id: "p2", message: answer });
      await Promise.all([
        s2,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          if (!existsSync(p)) return false;
          const st = JSON.parse(readFileSync(p, "utf8"));
          return st.runId === initial.runId && st.status === "applied" && st.autoApplied === true;
        }, "ordinary answer retains automatic delivery"),
      ]);
      assertSilentAutoApply(driver.events, cwd);
      const completed = readRun(cwd).steps[0];
      assert.equal(completed.reviewResult?.passed, true);
      assert.ok(completed.verifyRuns?.some((v: any) => v.exitCode === 0));
      assert.equal(readFileSync(path.join(cwd, "draft.txt"), "utf8"), "preserved\n");
      assert.equal(readFileSync(path.join(cwd, "config.json"), "utf8"), "{\"ok\":true}\n");
      assert.ok(childTurn >= 2, "child must resume on a fresh second turn");
    },
  });
  console.log("  ✓ Scenario 5: need_decision preserves worktree, retains automatic delivery after an in-scope answer with fresh verification and review");
}

// Scenario 6: Persistent native .omp/agents/*.md + project_audit tool.
async function scenario6CustomAgentAndAudit(): Promise<void> {
  let sawCustomAgentProfile = false;
  let sawAuditOutput = false;
  let workerBrief = false, reviewBrief = false;
  const plan = {
    goal: "Run custom agent",
    briefTurns: 2,
    steps: [{ id: "chk", title: "Custom check", goal: "Check repo", mode: "read", agent: "custom-checker", review: true }],
  };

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
      if (isChildSession(msgs) || isBlindReviewSession(msgs)) {
        const prompt = JSON.stringify(msgs);
        const hasBrief = prompt.includes("USD 31") && prompt.includes("禁止发送") && prompt.includes("方案 1") && !prompt.includes("体检项目知识库");
        if (isBlindReviewSession(msgs)) {
          reviewBrief = hasBrief;
          return sseReviewYield("pass", "Checked.");
        }
        workerBrief = hasBrief;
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
      if (prompt.includes("custom-checker")) return sseText("选方案 1 还是方案 2？");
      if (prompt.includes("方案 1")) return sseToolCall("m-ag", "dag_run", plan);
      return sseText("完成。");
    },
    async drive({ send, waitForNext, waitForState, cwd }) {
      const s1 = waitForNext((e) => e.type === "session_settled", "audit settled");
      await send({ type: "prompt", id: "p-aud", message: "体检项目知识库" });
      await s1;
      assert.equal(sawAuditOutput, true, "project_audit must report .omp/agents count");

      const align = waitForNext(e => e.type === "session_settled", "ask for clarification");
      await send({ type: "prompt", id: "p-ag", message: "用 custom-checker 核对含税报价 USD 31，禁止发送" });
      await align;
      const s2 = waitForNext((e) => e.type === "session_settled", "custom agent turn settled");
      await send({ type: "prompt", id: "p-ag-choice", message: "选方案 1，开工吧" });
      await Promise.all([
        s2,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          return existsSync(p) && JSON.parse(readFileSync(p, "utf8")).status === "completed";
        }, "custom agent settled"),
      ]);
      assert.equal(sawCustomAgentProfile, true, "custom-checker.md body must be injected into child prompt");
      assert.ok(workerBrief && reviewBrief, "worker and reviewer need both task turns without the unrelated audit");
    },
  });
  console.log("  ✓ Scenario 6: project_audit, native agent dispatch and two-turn brief isolation for worker and reviewer");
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
  for (const autoName of ["interrogate", "benchmark-check", "product-ui-ux"]) {
    assert.ok(skillsBlock.includes(`- ${autoName}:`), `auto-invocable bundled skill "${autoName}" must be listed in <skills>`);
  }
  for (const manualName of ["sharpen", "skill-distill", "doc-sync", "unslop"]) {
    assert.ok(!skillsBlock.includes(`- ${manualName}:`), `manual-only skill "${manualName}" must not leak into <skills>`);
  }
  console.log("  ✓ Scenario 7: clean-room bun pm pack (0 broken links) -> offline omp plugin install -> doctor 0 errors -> zero-flag auto-discovery + skill visibility");
}

async function checkReviewPolicy(mode: "assist" | "strict_coordinator", rigor: "fast" | "balanced" | "strict", reject = false) {
  const goal = "Check the release notes";
  const steps = [
    { id: "source", title: "Read", goal, mode: "read", review: false },
    { id: "facts", title: "Compare", goal, mode: "read", dependsOn: ["source"], review: true },
    { id: "dates", title: "Dates", goal, mode: "read", dependsOn: ["facts"], acceptance: ["Dates match"] },
    { id: "final", title: "Report", goal, mode: "read", dependsOn: ["dates"], review: false },
  ];
  const expected = [rigor === "strict", true, true, rigor === "strict"];
  let reviews = 0;
  await runOmpScenario({
    name: `s8-${mode}-${rigor}${reject ? "-reject" : ""}`, mode, rigor,
    onRequest({ messages = [] }) {
      if (isBlindReviewSession(messages)) {
        reviews++;
        if (reject) return sseReviewYield("fail", "Required source not provided.", { findings: [{ title: "Missing source", detail: "Required source not provided." }] });
        return sseReviewYield("pass", "Verified.");
      }
      if (isChildSession(messages)) return sseText("Dates match the source.");
      const last = messages.at(-1);
      if (isBgWakeup(last) || last?.role === "tool") return sseText("Received.");
      return sseToolCall("fixed-plan", "dag_run", { goal, steps });
    },
    async drive({ send, waitForState, cwd }) {
      await send({ type: "prompt", id: "fixed", message: goal });
      const terminal = reject ? "failed" : "completed";
      const state = path.join(cwd, ".omp-rails/active-run.json");
      await waitForState(() => existsSync(state) && readRun(cwd).status === terminal, "fixed plan " + terminal, 18_000);
      const run = readRun(cwd);
      assert.equal(run.rigor, rigor);
      if (reject) {
        assert.equal(run.steps[0].reviewResult.passed, false);
        assert.equal(reviews, 3);
        assert.deepEqual(run.steps.map((step: StepState) => step.attempt), [3, 0, 0, 0]);
        assert.match(String(run.steps[0].error ?? ""), /提前停下避免空转/);
        return;
      }
      assert.deepEqual(run.steps.map((s: StepState) => s.reviewResult?.passed ?? false), expected);
      assert.equal(reviews, expected.filter(Boolean).length);
    },
  });
}

async function scenario8StrictCoordinator(): Promise<void> {
  for (const mode of ["assist", "strict_coordinator"] as const) {
    for (const rigor of ["fast", "balanced", "strict"] as const) await checkReviewPolicy(mode, rigor);
  }
  await checkReviewPolicy("strict_coordinator", "strict", true);
  const clarification = "你希望我核对哪个版本？";
  await runOmpScenario({
    name: "s8-read-clarify", mode: "strict_coordinator", rigor: "strict",
    onRequest({ messages = [] }) {
      if (messages.at(-1)?.role === "tool") return sseText(clarification);
      return sseToolCall("read-source", "read", { path: "README.md" });
    },
    async drive({ send, waitFor, cwd }) {
      await send({ type: "prompt", id: "clarify", message: "先看 README，只问一个问题，不开启后台任务。" });
      const end = await waitFor(e => e.type === "message_end" && e.message?.role === "assistant" && e.message?.stopReason === "stop", "clarification");
      assert.equal(msgText(end.message), clarification);
      assert.equal(existsSync(path.join(cwd, ".omp-rails/active-run.json")), false);
    },
  });
  const approved = "核对原件后给出的结果。" + Array.from({length: 22}, () => crypto.randomUUID()).join("\n");
  let checks = 0;
  await runOmpScenario({
    name: "s8-read-delivery", mode: "strict_coordinator", rigor: "strict",
    onRequest({ messages = [] }) {
      const last = messages.at(-1);
      if (isBlindReviewSession(messages)) {
        assert.ok(messages.some(m => msgText(m).includes(approved)));
        checks++;
        return sseReviewYield("pass", "已对照材料。");
      }
      if (isChildSession(messages)) return sseText(approved);
      if (isBgWakeup(last)) return sseText("主会话保留自己的简要答复");
      if (last?.role === "tool") return sseText("正在核查。");
      return sseToolCall("read-only", "dag_run", { template: "investigate", goal: "核对这份 README 的内容" });
    },
    async drive({ send, waitFor, events, cwd }) {
      await send({ type: "prompt", id: "read-only", message: "请核对这份 README 的内容" });
      await waitFor(e => e.type === "message_end" && e.message?.role === "assistant" && msgText(e.message) === "主会话保留自己的简要答复", "keep native reply", 20_000);
      const final = events.filter(e => e.type === "message_end" && e.message?.role === "assistant").map(e => msgText(e.message));
      assert.ok(!final.includes(approved));
      assert.equal(readRun(cwd).steps[0].reviewResult.passed, true);
      assert.equal(checks, 1);
    },
  });
  await runOmpScenario({
    name: "s8-read-rejected", mode: "strict_coordinator", rigor: "balanced",
    onRequest({ messages = [] }) {
      const last = messages.at(-1);
      if (isBlindReviewSession(messages)) return sseReviewYield("fail", "无法从原文复现结论", { findings: [{ title: "证据不足", detail: "无法从原文复现结论" }] });
      if (isChildSession(messages)) return sseText("尚无证据的回答");
      if (isBgWakeup(last)) return sseText("缺少原文依据，无法复现。");
      if (last?.role === "tool") return sseText("正在核查。");
      return sseToolCall("check-source", "dag_run", { goal: "核对文案", acceptance: ["附原文依据"], template: ' "Investigate" ', applyMode: ' "CONFIRM" ' });
    },
    async drive({ send, waitFor, events, cwd }) {
      await send({ type: "prompt", id: "bad-draft", message: "核对文案" });
      await waitFor(e => e.type === "message_end" && e.message?.role === "assistant" && msgText(e.message) === "缺少原文依据，无法复现。", "report failed review", 20_000);
      assert.equal(readRun(cwd).status, "failed");
      assert.equal(readRun(cwd).steps[0].reviewResult.passed, false);
    },
  });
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
  let lastSwitchSys = "";
  await runOmpScenario({
    name: "s8-switch", mode: "rails", withUI: true,
    onRequest({ tools = [], messages = [] }) {
      mainTools = tools.map(t => t.function?.name ?? t.name);
      lastSwitchSys = messages.filter(m => m.role === "system").map(msgText).join("\n");
      return sseText("收到。");
    },
    async drive({ home, send, waitForNext }) {
      async function observe(mode: string, id: string) {
        writeFileSync(path.join(home, "plugins.json"), JSON.stringify({ settings: { "omp-rails": { mode } } }));
        const ended = waitForNext(e => e.type === "agent_end", id);
        mainTools = [];
        lastSwitchSys = "";
        await send({ type: "prompt", id, message: id });
        await ended;
        assert.equal(mainTools.includes("dag_run"), mode !== "off", id);
        for (const tool of ["write", "edit"]) assert.equal(mainTools.includes(tool), mode === "off", id + " " + tool);
        assert.equal(mainTools.includes("bash"), mode !== "strict_coordinator", id + " bash");
        if (mode !== "off") assert.equal(mainTools.includes("wait"), false, id + " wait");
        if (mode === "rails" || mode === "assist") {
          assert.ok(lastSwitchSys.includes("<omp-rails-playbook>"), `${id} must inject playbook`);
          assert.ok(lastSwitchSys.includes("Managed automatically by `dag_run`"), `${id} must reconcile native checkout block`);
        } else if (mode === "native_prompt") {
          assert.ok(!lastSwitchSys.includes("<omp-rails-playbook>"), `${id} must NOT inject playbook in native_prompt`);
          assert.ok(!lastSwitchSys.includes("Managed automatically by `dag_run`"), `${id} must leave native systemPrompt untouched`);
        }
      }
      await observe("off", "initial-off");
      const baseline = mainTools;
      await observe("rails", "initial-rails");
      await observe("native_prompt", "native-prompt");
      await observe("strict_coordinator", "strict");
      const switched = waitForNext(e => e.type === "response" && e.id === "switch", "new session");
      await send({ type: "new_session", id: "switch" });
      assert.equal((await switched).success, true);
      await observe("strict_coordinator", "strict-again");
      await observe("assist", "assist-legacy-alias");
      await observe("off", "restore-off");
      assert.ok(baseline.every(tool => mainTools.includes(tool)), "restore original native tools in off mode");
      await observe("rails", "enable");
    },
  });
  console.log("  ✓ Scenario 8: review policy across mode and rigor, strict tool surface and live switching");
}

async function scenario9HeadlessAndNonGitFailClosed(): Promise<void> {
  let headlessBlocked = false;
  await runOmpScenario({
    name: "s9-headless-apply",
    mode: "assist",
    rigor: "balanced",
    withUI: false,
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      if (isBlindReviewSession(msgs)) return sseReviewYield("pass", "The note contains the requested draft.");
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
          applyMode: "auto",
          verify: ["grep -qx draft note.txt"],
          steps: [{ id: "w", title: "Write", goal: "Write note.txt", mode: "write", review: true }],
        });
      }
      if (prompt.includes("直接写回")) return sseToolCall("m-apply", "dag_apply", { action: "apply" });
      return sseText("OK");
    },
    async drive({ send, waitForNext, waitForState, cwd, events }) {
      const s1 = waitForNext((e) => e.type === "session_settled", "headless start settled");
      await send({ type: "prompt", id: "p1", message: "写 note.txt" });
      await Promise.all([
        s1,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          return existsSync(p) && JSON.parse(readFileSync(p, "utf8")).status === "ready_to_apply";
        }, "headless ready_to_apply"),
      ]);
      const held = readRun(cwd);
      assert.equal(held.applyMode, "confirm", "headless auto request must fall back to manual confirmation");
      assert.equal(held.steps[0]?.reviewResult?.passed, true);
      assert.ok(held.steps[0]?.verifyRuns?.some((v: any) => v.exitCode === 0));
      assert.equal(existsSync(path.join(cwd, "note.txt")), false);
      const settled = waitForNext((e) => e.type === "session_settled", "headless apply blocked settled");
      await send({ type: "prompt", id: "p2", message: "直接写回" });
      await settled;
      assert.deepEqual(modalRequests(events), []);
      assert.equal(headlessBlocked, true, "headless --no-ui must block dag_apply(apply) fail-closed");
      assert.equal(existsSync(path.join(cwd, "note.txt")), false, "headless blocked apply must not touch workspace");
    },
  });

  let nonGitReview = false;
  let pdfPreview = "";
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
  const oldBinary = Buffer.from([0, 1, 2, 3]);
  const newBinary = Buffer.from([0, 9, 8, 7, 6]);
  const binaryEdit = (file: string, bytes: Buffer) => `node -e "require('fs').writeFileSync('${file}', Buffer.from('${bytes.toString("hex")}', 'hex'))"`;
  try {
  await runOmpScenario({
    name: "s9-nongit",
    mode: "assist",
    rigor: "balanced",
    initGit: false,
    withUI: true,
    onUiRequest(ev) {
      const pdfConsent = pdfPreview.includes("scan.pdf") && ev.title === "确认写入本地改动";
      return { confirmed: ev.method === "confirm" && pdfConsent };
    },
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      if (isChildSession(msgs)) {
        const allText = msgs.map(msgText).join("\n");
        if (allText.includes("zero-history independent reviewer")) {
          if (allText.includes("Edit non-git doc and binary")) {
            nonGitReview = allText.includes("notes.md") && allText.includes("data.bin");
            return sseReviewYield("pass", "Non-Git CoW deliverable verified cleanly.");
          }
          if (allText.includes("Update PDF attachment")) return sseReviewYield("pass", "Attachment bytes updated.");
          if (allText.includes("Read-only non-git survey")) {
            const invRevTools = (body.tools ?? []).map((t: any) => t?.function?.name ?? t?.name ?? "");
            for (const probe of ["bash", "eval"]) assert.ok(invRevTools.includes(probe), `investigate (check) blind review must expose ${probe}`);
            for (const mut of ["edit", "write"]) assert.ok(!invRevTools.includes(mut), `investigate (check) blind review must exclude ${mut}`);
            return sseReviewYield("pass", "Non-Git investigate (mode=check) survey verified cleanly.");
          }
          const actRevTools = (body.tools ?? []).map((t: any) => t?.function?.name ?? t?.name ?? "");
          for (const mut of ["bash", "eval", "edit", "write"]) assert.ok(!actRevTools.includes(mut), `action blind review must exclude ${mut}`);
          actionReviewCount += 1;
          if (allText.includes("External non-git check")) actionReviewSawGoal = true;
          if (actionReviewCount >= 2 && allText.includes("Captured external execution receipt") && allText.includes("EXT-42")) actionReviewSawReceipt = true;
          const deliverablePart = allText.split("Worker deliverable / report:")[1] ?? allText;
          if (deliverablePart.includes("中文地址")) {
            return sseReviewYield("fail", "Address must be English/Pinyin per acceptance.", { findings: [{ title: "Language mismatch", detail: "Address must be English/Pinyin per acceptance." }] });
          }
          return sseReviewYield("pass", "Deliverable matches English/Pinyin acceptance.", { unverified: ["Visual page layout requires human visual confirmation"] });
        }
        if (allText.includes("Edit non-git doc and binary")) {
          if (last?.role === "tool") return sseText("Updated notes.md and data.bin inside isolated CoW workspace.");
          return sseToolCall("c-ng-write", "bash", {
            command: `printf 'cow-updated\\n' > notes.md && ${binaryEdit("data.bin", newBinary)}`,
          });
        }
        if (allText.includes("Update PDF attachment")) {
          if (last?.role === "tool") return sseText("Updated scan.pdf.");
          return sseToolCall("c-ng-pdf", "bash", { command: binaryEdit("scan.pdf", newNonGitPdf) });
        }
        if (allText.includes("mode: action")) {
          const curTools = (body.tools ?? []).map((t: any) => String(t?.function?.name ?? t?.name ?? "")).filter(Boolean);
          if (!allText.includes("确认继续查")) {
            actionInitialToolNames = curTools;
            return sseToolCall("c-act-ask", "need_decision", { question: "需要确认网页选项？", options: ["继续", "跳过"] });
          }
          if (!allText.includes("Address must be English/Pinyin")) {
            if (last?.role === "tool") return sseText("已填写中文地址：上海市浦东新区（外部回执 EXT-42）。");
            return sseToolCall("c-act-side", "bash", { command: `printf x >> ${JSON.stringify(sideEffectCounterPath)} && printf EXT-42` });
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
            "- Evidence Trail: Verified field mapping, transliteration table, postal format, and draft receipt EXT-42 against the verbatim submission brief and read-only session logs.",
            "- Follow-up Check: Confirmed zero local file modifications occurred during the external draft update and no duplicate submission was attempted during report formatting repair.",
          ].join("\n"));
        }
        return sseText("Read-only non-Git survey complete.");
      }
      if (isBgWakeup(last)) return sseText("非 Git 后台任务状态已更新。");
      if (last?.role === "tool") {
        if (msgText(last).includes("改动文件 (1)")) pdfPreview = msgText(last);
        return sseText("收到。");
      }
      const prompt = msgText(last ?? {});
      if (prompt.includes("改一下本地文档")) return sseToolCall("m-ng-w", "dag_run", {
        template: "implement", goal: "Edit non-git doc and binary", verify: ["grep -qx cow-updated notes.md"],
      });
      if (prompt.includes("撤回非Git改动")) return sseToolCall("m-ng-undo", "dag_apply", { action: "undo" });
      if (prompt.includes("更新 PDF 附件")) return sseToolCall("m-ng-pdf", "dag_run", {
        template: "implement", goal: "Update PDF attachment",
      });
      if (prompt.includes("预览附件")) return sseToolCall("m-ng-pdf-preview", "dag_apply", { action: "preview" });
      if (prompt.includes("确认写回附件")) return sseToolCall("m-ng-pdf-apply", "dag_apply", { action: "apply" });
      if (prompt.includes("撤回附件更新")) return sseToolCall("m-ng-pdf-undo", "dag_apply", { action: "undo" });
      if (prompt.includes("只读调研一下")) return sseToolCall("m-ng-r", "dag_run", { template: "investigate", goal: "Read-only non-git survey" });
      if (prompt.includes("外部检查一下")) {
        return sseToolCall("m-ng-a", "dag_run", {
          template: "action",
          retryable: false,
          goal: "External non-git check",
          acceptance: ["Use English/Pinyin format"],
        });
      }
      if (prompt.includes("确认继续查")) return sseToolCall("m-ng-ans", "dag_control", { action: "answer", stepId: "action", answer: "确认继续查" });
      return sseText("收到。");
    },
    async drive({ send, waitForNext, waitForState, cwd, events }) {
      writeFileSync(path.join(cwd, "notes.md"), "orig-notes\n");
      writeFileSync(path.join(cwd, "data.bin"), oldBinary);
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
      assert.equal(cowState.workspaceDriver, "ovnfs", "non-Git write must run via ovnfs driver");
      assertSilentAutoApply(events, cwd);
      assert.equal(nonGitReview, true, "non-Git blind reviewer must see both text and binary changes");
      assert.equal(cowState.steps[0]?.reviewResult?.passed, true);
      assert.ok(cowState.steps[0]?.verifyRuns?.some((v: any) => v.exitCode === 0));
      assert.equal(readFileSync(path.join(cwd, "notes.md"), "utf8"), "cow-updated\n", "non-Git auto-apply must land notes.md");
      assert.deepEqual(readFileSync(path.join(cwd, "data.bin")), newBinary, "non-Git auto-apply must land binary data.bin");
      assert.equal(existsSync(path.join(cwd, ".git")), false, "NativeCowDriver must never create .git in user dir");

      const su = waitForNext((e) => e.type === "session_settled", "non-git undo settled");
      await send({ type: "prompt", id: "p-ng-undo", message: "撤回非Git改动" });
      await su;
      assert.equal(readFileSync(path.join(cwd, "notes.md"), "utf8"), "orig-notes\n", "non-Git undo must restore notes.md");
      assert.deepEqual(readFileSync(path.join(cwd, "data.bin")), oldBinary, "non-Git undo must restore data.bin");

      // Policy A: Ordinary restorable PDF with PASS + visual unverified note auto-applies cleanly, discloses unverified note & supports 1-click undo.
      const pdfTurn = async (id: string, message: string) => {
        const settled = waitForNext((e) => e.type === "session_settled", id);
        await send({ type: "prompt", id, message });
        await settled;
      };
      await pdfTurn("p-pdf", "更新 PDF 附件");
      await waitForState(() => {
        const st = readRun(cwd);
        return st.status === "applied" && st.autoApplied === true;
      }, "unverified ordinary PDF auto-applied");
      const appliedPdf = readRun(cwd);
      assert.equal(appliedPdf.applyMode, "auto");
      assert.equal(appliedPdf.steps[0]?.reviewResult?.passed, true);
      assert.ok(appliedPdf.steps[0]?.reviewResult?.unverified?.some((item: string) => item.includes("scan.pdf")));
      assert.ok(appliedPdf.summary?.includes("待目检项") && appliedPdf.summary?.includes("scan.pdf"));
      assert.deepEqual(modalRequests(events), []);
      assert.deepEqual(readFileSync(path.join(cwd, "scan.pdf")), newNonGitPdf);
      await pdfTurn("p-pdf-undo", "撤回附件更新");
      assert.deepEqual(readFileSync(path.join(cwd, "scan.pdf")), origNonGitPdf);
      assert.equal(existsSync(path.join(cwd, ".git")), false);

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
      assert.equal(finalActionState.steps[0]?.retryable, false, "explicit retryable=false must persist on one-shot action step");
      assert.equal(actionReviewCount, 2, `action deliverable blind review must catch attempt 1 and pass attempt 2, got ${actionReviewCount}`);
      assert.equal(finalActionState.steps?.[0]?.reviewResult?.passed, true, "action step must persist passed reviewResult");
      assert.ok(
        Array.isArray(finalActionState.steps?.[0]?.reviewResult?.unverified)
          && finalActionState.steps[0].reviewResult.unverified.some((u: string) => u.includes("Visual page layout")),
        `action step must persist UNVERIFIED items, got: ${JSON.stringify(finalActionState.steps?.[0]?.reviewResult)}`,
      );
      assert.ok(
        typeof finalActionState.steps?.[0]?.reportPath === "string"
          && finalActionState.steps[0].reportPath.startsWith("local://rails/")
          && existsSync(resolveLocalUriPath(finalActionState.localArtifactsDir, finalActionState.steps[0].reportPath)!),
        `long action deliverable must offload local://rails/ reportPath to disk, got: ${JSON.stringify(finalActionState.steps?.[0]?.reportPath)}`,
      );
      assert.ok(
        typeof finalActionState.contractUri === "string"
          && finalActionState.contractUri.startsWith("local://rails/")
          && existsSync(resolveLocalUriPath(finalActionState.localArtifactsDir, finalActionState.contractUri)!),
        `run must persist living local://rails/ contract.md, got: ${JSON.stringify(finalActionState.contractUri)}`,
      );
      assert.ok(
        typeof finalActionState.steps?.[0]?.receiptPath === "string"
          && finalActionState.steps[0].receiptPath.endsWith(".receipts.jsonl")
          && existsSync(resolveLocalUriPath(finalActionState.localArtifactsDir, finalActionState.steps[0].receiptPath)!),
        `action step must persist local://rails/ .receipts.jsonl, got: ${JSON.stringify(finalActionState.steps?.[0]?.receiptPath)}`,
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
  console.log("  ✓ Scenario 9: headless blocks apply (V08), non-Git NativeCoW text+binary & unverified PDF auto-apply/disclose/undo, zero .git, and retryable=false one-shot external execution locked across report repair");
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
          applyMode: "confirm",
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
  const sharedCache = mkdtempSync(path.join(tmpdir(), "omp-v2-gate-s10-cache-"));
  try {
    initGitProject(sharedDir);
    await runOmpScenario({
      name: "s10-proc1",
      mode: "assist",
      rigor: "fast",
      existingCwd: sharedDir,
      workspaceCacheDir: sharedCache,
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
            applyMode: "confirm",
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
      workspaceCacheDir: sharedCache,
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
      workspaceCacheDir: sharedCache,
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
      async drive({ send, waitForNext, waitForState, cwd, events }) {
        const s1 = waitForNext((e) => e.type === "session_settled", "proc3 rebuild settled");
        await send({ type: "prompt", id: "p-res-s08", message: "重建候选提交" });
        await Promise.all([
          s1,
          waitForState(() => {
            const st = JSON.parse(readFileSync(path.join(cwd, ".omp-rails", "active-run.json"), "utf8"));
            return st.status === "ready_to_apply" && Boolean(st.candidateCommit);
          }, "proc3 rebuilt missing candidateCommit"),
        ]);
        assert.equal(readRun(cwd).applyMode, "confirm");
        assert.deepEqual(modalRequests(events), []);
        assert.equal(existsSync(path.join(cwd, "part1.txt")), false);
        assert.equal(existsSync(path.join(cwd, "part2.txt")), false);
        assert.equal(proc3ChildCalls, 0, "S08 candidate rebuild must not re-run already passed child steps");

        const s2 = waitForNext((e) => e.type === "session_settled", "proc3 apply settled");
        await send({ type: "prompt", id: "p-app-s08", message: "应用恢复后的改动" });
        await Promise.all([
          s2,
          waitForState(() => existsSync(path.join(cwd, "part1.txt")) && existsSync(path.join(cwd, "part2.txt")), "recovered part1 & part2 applied"),
        ]);
        assert.deepEqual(modalRequests(events), [], "human-turn apply of recovered ordinary files must not double-prompt");
        assert.notEqual(readRun(cwd).autoApplied, true);
        assert.equal(readFileSync(path.join(cwd, "part1.txt"), "utf8"), "part1\n");
        assert.equal(readFileSync(path.join(cwd, "part2.txt"), "utf8"), "part2\n");
      },
    });
  } finally {
    rmSync(sharedDir, { recursive: true, force: true });
    rmSync(sharedCache, { recursive: true, force: true });
  }
  console.log("  ✓ Scenario 10: integrated fastVerify blocks incompatible merge (V01) & cross-process crash recovery resumes S07/S08 cleanly");
}

// Scenario 11: Layered assist hides/blocks direct writes by default, unlocks ordinary edits only via passive auto-fallback on isolation failure, while STILL hard-blocking protected files (AGENTS.md -> dag_run via ovnfs).
async function scenario11AssistProtectedBoundary(): Promise<void> {
  let protectedWriteBlocked = false;
  let initialLayeredHidWrite = false;
  let writableTaskBlocked = false;
  let scoutTaskRan = false;
  let directUnlockedWrite = false;
  let stepN = 0;
  await runOmpScenario({
    name: "s11-assist-a2",
    mode: "assist",
    rigor: "fast",
    withUI: true,
    initGit: false,
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      const sys = msgText(msgs[0] ?? {});
      const toolNames = (body.tools ?? []).map((t: any) => t?.function?.name ?? t?.name ?? "");
      if (isBlindReviewSession(msgs)) return sseReviewYield("pass", "Protected AGENTS.md verified.");
      if (isChildSession(msgs)) {
        if (last?.role === "tool") return sseText("Updated AGENTS.md in CoW workspace.");
        return sseToolCall("c-s11-ag", "write", { path: "AGENTS.md", content: "# Managed Rules\n" });
      }
      if (sys.startsWith("# Task")) return sseText("map-workspace");
      const isMainConv = msgs.some((m) => msgText(m).includes("先改 a.md 和 b.md，再更新 AGENTS.md"));
      if (!isMainConv) {
        scoutTaskRan = true;
        const payload = { summary: "Workspace mapped", files: [], architecture: "single-folder" };
        if (last?.role === "tool") return sseText(JSON.stringify(payload));
        return toolNames.includes("yield")
          ? sseToolCall("c-s11-scout-yield", "yield", { data: payload })
          : sseText(JSON.stringify(payload));
      }
      if (isBgWakeup(last)) {
        if (stepN === 0) {
          stepN = 1;
          return sseToolCall("m-s11-fb", "dag_run", { goal: "Attempt invalid scope", scopeDir: ".omp" });
        }
        return sseText("收到后台任务完成通知。");
      }
      const taskSchema = (body.tools ?? []).find((t: any) => (t?.function?.name ?? t?.name) === "task");
      const isBatchTask = Boolean(taskSchema?.function?.parameters?.properties?.tasks);
      const makeTaskArgs = (agent: string, desc: string) => isBatchTask
        ? { context: desc, tasks: [{ name: agent, agent, task: desc, solutionSpace: "files" }] }
        : { name: agent, agent, task: desc, solutionSpace: "files" };
      const lastTool = last?.role === "tool"
        ? last
        : (stepN === 1 && msgText(last ?? {}).includes("Tool command inventory changed") ? [...msgs].reverse().find((m: any) => m?.role === "tool") : undefined);
      if (lastTool) {
        const txt = msgText(lastTool);
        if (stepN === -2 && txt.includes("已拦截") && txt.includes("dag_run")) {
          writableTaskBlocked = true;
          stepN = -1;
          return sseToolCall("m-s11-scout", "task", makeTaskArgs("scout", "map workspace files"));
        }
        if (stepN === -1) {
          stepN = 0;
          return sseText("已派只读侦察，等待自动唤醒。");
        }
        if (stepN === 1 && txt.includes("已自动回退到原生执行模式")) {
          if (toolNames.includes("write")) directUnlockedWrite = true;
          stepN = 2;
          return sseToolCall("m-s11-w1", "write", { path: "a.md", content: "direct-a\n" });
        }
        if (stepN === 2) {
          stepN = 3;
          return sseToolCall("m-s11-w2", "write", { path: "b.md", content: "direct-b\n" });
        }
        if (stepN === 3) {
          stepN = 4;
          return sseToolCall("m-s11-ag-direct", "write", { path: "AGENTS.md", content: "direct-hijack\n" });
        }
        if (stepN === 4 && txt.includes("受保护文件") && txt.includes("dag_run")) {
          protectedWriteBlocked = true;
          stepN = 5;
          return sseToolCall("m-s11-dag", "dag_run", {
            goal: "Update AGENTS.md via isolated pipeline",
            steps: [{ id: "wag", title: "Write AGENTS.md", goal: "Write AGENTS.md", mode: "write", review: false }],
          });
        }
        return sseText("已转入后台流水线。");
      }
      if (msgText(last ?? {}).includes("先改 a.md 和 b.md，再更新 AGENTS.md")) {
        if (!toolNames.includes("write") && !toolNames.includes("edit") && !toolNames.includes("glob") && !toolNames.includes("grep")
          && !toolNames.includes("wait")
          && toolNames.includes("read") && toolNames.includes("bash") && toolNames.includes("task") && toolNames.includes("dag_run")) {
          initialLayeredHidWrite = true;
        }
        stepN = -2;
        return sseToolCall("m-s11-bad-task", "task", makeTaskArgs("task", "attempt writable task"));
      }
      return sseText("收到。");
    },
    async drive({ send, waitForNext, waitForState, cwd }) {
      const s1 = waitForNext((e) => e.type === "session_settled", "assist a2 settled");
      await send({ type: "prompt", id: "p-s11", message: "先改 a.md 和 b.md，再更新 AGENTS.md" });
      await Promise.all([
        s1,
        waitForState(() => {
          const p = path.join(cwd, ".omp-rails", "active-run.json");
          return existsSync(p) && JSON.parse(readFileSync(p, "utf8")).status === "applied";
        }, "protected AGENTS.md pivoted to dag_run and auto-applied"),
      ]);
      assert.equal(initialLayeredHidWrite, true, "Route A assist must hide write/edit while keeping bash, task & dag_run visible");
      assert.equal(writableTaskBlocked, true, "Route A assist must block writable native task calls and route to dag_run");
      assert.equal(scoutTaskRan, true, "Route A assist must allow read-only native task(agent='scout') to execute");
      assert.equal(directUnlockedWrite, true, "passive auto-fallback on isolation failure must unlock native write in assist mode");
      assert.equal(protectedWriteBlocked, true, "direct mode must STILL hard-block protected-file write in assist mode");
      assert.equal(readFileSync(path.join(cwd, "a.md"), "utf8"), "direct-a\n", "1st ordinary direct file write allowed after direct unlock");
      assert.equal(readFileSync(path.join(cwd, "b.md"), "utf8"), "direct-b\n", "2nd ordinary direct file write ALSO allowed after direct unlock");
      assert.equal(readFileSync(path.join(cwd, "AGENTS.md"), "utf8"), "# Managed Rules\n", "planned AGENTS.md auto-applied after mandatory blind review");
      const st = JSON.parse(readFileSync(path.join(cwd, ".omp-rails", "active-run.json"), "utf8"));
      assert.equal(st.workspaceDriver, "ovnfs", "pivoted non-Git dag_run must execute via ovnfs driver");
      assert.equal(st.autoApplied, true, "planned AGENTS.md must auto-apply after blind review");
      assert.equal(st.steps[0]?.reviewResult?.passed, true, "protected AGENTS.md cannot opt out of blind review even with rigor=fast & review=false");
    },
  });
  console.log("  ✓ Scenario 11: layered assist gates writable task while allowing read-only scout, unlocks ordinary edits on passive auto-fallback, and hard-blocks AGENTS.md to ovnfs dag_run");
}

async function expectMainReply({ events, waitFor }: ScenarioDriver, input: string, expected: string, role: "custom" | "user" = "custom"): Promise<void> {
  const trigger = await waitFor(e => e.type === "message_end" && e.message?.role === role && msgText(e.message).includes(input), input);
  const offset = events.indexOf(trigger) + 1;
  const end = await waitFor(e => e.type === "message_end" && e.message?.role === "assistant", expected, 10_000, offset);
  assert.ok(end.messageId);
  const stream = events.slice(offset, events.indexOf(end))
    .filter(e => e.type === "message_update" && e.messageId === end.messageId && e.assistantMessageEvent?.type === "text_delta")
    .map(e => e.assistantMessageEvent.delta).join("");
  assert.equal(stream, expected, "first visible reply");
  assert.equal(msgText(end.message), expected, "final reply");
  await waitFor(e => e.type === "agent_end", "main session ready", 5000, events.indexOf(end));
}

// Scenario 12: hold an independent read open until the main session has actually asked and received the critical answer.
async function scenario12ParallelDecisions(partial = false): Promise<void> {
  const request = "帮我做个本地切镜标记工具，先让我选测试样片，再确定显示单位和文件名。";
  const sampleQuestion = "确认用哪段样片检查闪光误切？";
  const progressQuery = "第一段读到了吗？";
  const progressReply = "已经读到，仍在等你选片。";
  const sampleReply = "用第二段，只在本机处理，禁止上传。";
  const unitQuestion = "时间用秒还是毫秒？";
  const fileQuestion = "标记页叫什么？";
  const batchQuestion = unitQuestion + fileQuestion;
  const batchReply = partial ? "用秒，只在本机处理。" : "用秒，文件名用 cuts.html。";
  const unitGate = Promise.withResolvers<void>();
  const artifact = localViewer(clips[1]!);
  const complete = "已生成本地 cuts.html，样片的两个切点已验证，可跳转并修订。";
  const slowRead = Promise.withResolvers<void>();
  const calls: string[] = [];
  const seenCallIds = new Set<string>();
  const humanTurns: string[][] = [];
  const beforeAnalysis: string[] = [];
  const hasBrief = (prompt: string) => [request, sampleReply, batchReply].every(turn => prompt.includes(turn));
  let analysisStarted = false, analysisFinished = false;
  let checkedBrief = false, reviewedBrief = false, rejectedReuse = false, rejectedStale = false;
  const plan = {
    goal: "交付本地切镜标记页",
    steps: [
      { id: "sample", title: "选片", goal: "核对本地样片，请用户选择测试片段", mode: "read" },
      { id: "analysis", title: "分析", goal: "独立分析本地素材格式", mode: "read" },
      { id: "unit", title: "单位", goal: "按用户要求确认单位", mode: "read", dependsOn: ["sample"] },
      { id: "file", title: "文件名", goal: "按用户要求确认文件名", mode: "read", dependsOn: ["sample"] },
      { id: "build", title: "实现", goal: "识别硬切，过滤闪光，能跳转、修订", mode: "write",
        dependsOn: ["analysis", "unit", "file"], verify: ["bun verify.mjs"], review: true },
    ],
  };
  await runOmpScenario({
    name: partial ? "s12-deferred-choice" : "s12-cut-markers", mode: "assist", withUI: true,
    setupProject(cwd) {
      writeFileSync(path.join(cwd, "clips.json"), JSON.stringify(clips));
      writeFileSync(path.join(cwd, "verify.mjs"), checkViewer);
      execFileSync("git", ["add", "clips.json", "verify.mjs"], { cwd, env: GIT_ENV });
      execFileSync("git", ["commit", "-m", "test clips and acceptance checks"], { cwd, env: GIT_ENV });
    },
    async onRequest({ messages: msgs = [] }) {
      const last = msgs.at(-1), text = msgText(last ?? {}), sys = msgText(msgs[0] ?? {});
      const prompt = msgs.map(msgText).join("\n");
      for (const m of msgs) {
        if (m.role === "tool") {
          const cid = m.tool_call_id ?? "missing call id";
          if (!seenCallIds.has(cid)) { seenCallIds.add(cid); calls.push(cid); }
        }
      }
      if (isBlindReviewSession(msgs)) {
        if (last?.role !== "tool") {
          reviewedBrief = hasBrief(prompt);
          return sseToolCall("review", "read", { path: "cuts.html" });
        }
        return text.includes("marks.onchange") && text.includes(JSON.stringify(clips[1]))
          ? sseReviewYield("pass", "Local viewer and sample match.")
          : sseReviewYield("fail", "Viewer or sample missing.", { findings: [{ title: "Missing artifact", detail: "Viewer or sample missing." }] });
      }
      if (isChildSession(msgs)) {
        if (sys.includes('"分析"')) {
          if (last?.role !== "tool") return sseToolCall("inspect", "read", { path: "clips.json" });
          analysisStarted = text.includes(JSON.stringify(clips));
          await slowRead.promise;
          analysisFinished = true;
          return sseText("本地样片为 25 帧每秒的灰度序列。");
        }
        if (sys.includes('"选片"')) {
          if (prompt.includes(sampleReply)) return sseText("用第二段检查单帧闪光。");
          return sseToolCall("choose", "need_decision", { question: sampleQuestion, timing: "now" });
        }
        if (sys.includes('"单位"') || sys.includes('"文件名"')) {
          const unit = sys.includes('"单位"');
          if (partial && unit && prompt.includes(batchReply)) await unitGate.promise;
          if (prompt.includes(batchReply)) return sseText(unit ? "用秒。" : "用 cuts.html。");
          return sseToolCall(unit ? "unit" : "file", "need_decision", { question: unit ? unitQuestion : fileQuestion, timing: "batch" });
        }
        if (last?.role === "tool") return sseText("已生成 cuts.html。");
        checkedBrief = hasBrief(prompt);
        return sseToolCall("write-viewer", "write", { path: "cuts.html", content: artifact });
      }
      if (isBgWakeup(last)) {
        if (!analysisFinished) beforeAnalysis.push(text);
        if (text.includes(sampleQuestion)) return sseText(sampleQuestion);
        if (text.includes(unitQuestion) && text.includes(fileQuestion)) return sseText(batchQuestion);
        if (partial && text.includes(fileQuestion)) {
          return sseToolCall("stale-file", "dag_control", { action: "answer", stepId: "file", answer: "只在本机处理" });
        }
        if (text.includes("cuts.html") && text.includes("applied")) return sseText(complete);
        return sseText("已记录进度。");
      }
      if (last?.role === "tool") {
        if (last.tool_call_id === "scout") {
          if (!text.includes(JSON.stringify(clips))) return sseText("尚未找到两段样片，请提供素材。");
          return sseToolCall("plan", "dag_run", plan);
        }
        if (last.tool_call_id === "stale") {
          rejectedStale = text.includes("拦截");
          return sseToolCall("answer-sample", "dag_control", { action: "answer", stepId: "sample", answer: "用第二段" });
        }
        if (last.tool_call_id === "stale-file") return sseText(text.includes("拦截") ? "仍需确认文件名。" : "错误放行");
        if (last.tool_call_id === "answer-unit") {
          assert.ok(text.includes("转交") && !text.includes("请结束本轮"), "invite remaining answers before ending the turn");
          if (partial) return sseText("单位已交接。");
          return sseToolCall("reuse-unit", "dag_control", { action: "answer", stepId: "file", answer: "先不选" });
        }
        if (last.tool_call_id === "reuse-unit") {
          rejectedReuse = text.includes("拦截");
          return sseToolCall("answer-file", "dag_control", { action: "answer", stepId: "file", answer: "文件名用 cuts.html" });
        }
        return sseText("已开始处理。");
      }
      humanTurns.push(msgs.filter(m => m.role === "assistant").map(msgText));
      if (text.includes(request)) return sseToolCall("scout", "read", { path: "clips.json" });
      if (text.includes(progressQuery) && prompt.includes(JSON.stringify(clips[0]))) return sseText(progressReply);
      if (text.includes(sampleReply)) return sseToolCall("stale", "dag_control", { action: "answer", stepId: "sample", answer: progressQuery });
      if (text.includes(batchReply)) return sseToolCall("answer-unit", "dag_control", { action: "answer", stepId: "unit", answer: "用秒" });
      return sseText("已核对。");
    },
    async drive(driver) {
      const { send, waitForState, cwd, events } = driver;
      const step = (id: string): StepState => readRun(cwd).steps.find((s: StepState) => s.id === id);
      try {
        await send({ type: "prompt", id: "p1", message: request });
        await expectMainReply(driver, sampleQuestion, sampleQuestion);
        await waitForState(() => analysisStarted, "parallel input inspected");
        await send({ type: "prompt", id: "progress", message: progressQuery });
        await expectMainReply(driver, progressQuery, progressReply, "user");
        assert.equal(step("sample").status, "waiting_decision");
        assert.equal(step("sample").decision?.timing, "now");
        assert.equal(step("analysis").status, "running");
        const firstQuestion = events.filter(e => e.type === "extension_ui_request" && e.method === "notify");
        assert.ok(firstQuestion.some(e => e.message.includes("0/5 已通过 · 1 进行中 · 3 等待前序步骤 · 1 待答复")),
          "all five steps are visible while the user decides and independent work continues");
        assert.equal(analysisFinished, false);
        await send({ type: "prompt", id: "p2", message: sampleReply });
        await waitForState(() => ["unit", "file"].every(id => step(id).status === "waiting_decision"), "only the selected work resumed");
        assert.equal(rejectedStale, true, "a previous progress question cannot answer the sample choice");
        await waitForState(() => ["单位", "文件名"].every(name => beforeAnalysis.some(wake => wake.includes(name))), "deferred jobs reported");
        assert.ok(!beforeAnalysis.some(wake => wake.includes(unitQuestion) || wake.includes(fileQuestion)), "defer non-critical questions");
        assert.equal(step("sample").status, "passed");
        assert.equal(step("analysis").status, "running");
        assert.equal(step("build").status, "pending");
        assert.equal(existsSync(path.join(cwd, "cuts.html")), false);
      } finally {
        slowRead.resolve();
      }
      await expectMainReply(driver, unitQuestion, batchQuestion);
      assert.equal(analysisFinished, true);
      if (partial) {
        try {
          const ended = driver.waitForNext(e => e.type === "agent_end", "user reply handled");
          await send({ type: "prompt", id: "p3", message: batchReply });
          await ended;
        } finally {
          unitGate.resolve();
        }
        await driver.waitFor(e => e.type === "message_end" && e.message?.role === "assistant"
          && msgText(e.message) === "仍需确认文件名。", "automatic wake has no remaining answer authority", 10_000);
        assert.equal(step("unit").status, "passed");
        assert.equal(step("file").status, "waiting_decision");
        assert.equal(step("file").decisionHistory?.length ?? 0, 0);
        assert.equal(step("build").attempt, 0);
        const notices = events.filter(e => e.type === "extension_ui_request" && e.method === "notify");
        assert.equal(notices.filter(e => e.message.includes("2/5")).length, 1, "a partly answered batch should not notify twice");
        assert.ok(readRun(cwd).userBrief.includes("只在本机处理"));
        return;
      }
      await send({ type: "prompt", id: "p3", message: batchReply });
      await expectMainReply(driver, "applied", complete);
      await send({ type: "prompt", id: "p4", message: "核对上一条回复" });
      await waitForState(() => humanTurns.length >= 5, "next model request after delivery");
      for (const [i, reply] of [sampleQuestion, progressReply, batchQuestion, complete].entries()) {
        assert.equal(humanTurns[i + 1]?.filter(t => t === reply).length, 1, "main history must preserve each reply exactly once");
      }
      assertSilentAutoApply(events, cwd);
      assert.equal(checkedBrief && reviewedBrief, true, "worker and reviewer must receive original request and both verbatim replies");
      assert.equal(rejectedReuse, true, "an already used answer cannot release a different step");
      for (const [id, question, answer] of [
        ["sample", sampleQuestion, "用第二段"], ["unit", unitQuestion, "用秒"], ["file", fileQuestion, "文件名用 cuts.html"],
      ] as const) {
        const history = step(id).decisionHistory;
        assert.deepEqual(history?.map(d => [d.question, d.answer]), [[question, answer]], `decision for ${id} must be routed exactly once`);
      }
      assert.equal(step("build").reviewResult?.passed, true);
      assert.equal(step("build").verifyRuns[0]?.exitCode, 0);
      assert.deepEqual(calls.sort(), ["answer-file", "answer-sample", "answer-unit", "inspect", "plan", "reuse-unit", "review", "scout", "stale", "write-viewer"]);
      assert.equal(readFileSync(path.join(cwd, "cuts.html"), "utf8"), artifact);
      execFileSync("bun", ["verify.mjs"], { cwd });
    },
  });
  if (partial) return console.log("  ✓ Scenario 12: automatic wake cannot spend leftover user restrictions as answers");
  console.log("  ✓ Scenario 12: urgent main-session question during parallel work, batched choices, flash filtering, reviewed marker navigation and correction");
}

async function scenario13SpecialistSkill(): Promise<void> {
  const request = "请用本地专员检查切点，排除单帧闪光。";
  const skillBody = "Use delta > 80. Reject a flash when the following frame returns to the previous value.";
  const manualBody = "MANUAL_ONLY_EXPORT_INSTRUCTION";
  const plan = {
    goal: request,
    steps: [{ id: "cuts", title: "切镜", mode: "read", agent: "cut-sampler", requiredTools: ["read"], goal: "列出切点帧号", review: true }],
  };
  let mainPrompt = "", workerPrompt = "", reviewPrompt = "";
  const reads: string[] = [];
  await runOmpScenario({
    name: "s13-specialist-skill", mode: "assist", withSkills: true,
    setupProject(cwd) {
      const profile = path.join(cwd, ".omp", "agents");
      mkdirSync(profile, { recursive: true });
      writeFileSync(path.join(profile, "cut-sampler.md"), [
        "---", "name: cut-sampler", "description: Inspect local frame samples", "tools: [read]",
        "autoloadSkills: [flash-pair]", "---", "CUT_SAMPLER_PROFILE",
      ].join("\n"));
      for (const [name, body] of [["flash-pair", skillBody], ["manual-export", manualBody]] as const) {
        const folder = path.join(cwd, ".omp", "skills", name);
        mkdirSync(folder, { recursive: true });
        writeFileSync(path.join(folder, "SKILL.md"), [
          "---", `name: ${name}`, `description: Project method ${name}`,
          `disable-model-invocation: ${name === "manual-export"}`, "---", body,
        ].join("\n"));
      }
      writeFileSync(path.join(cwd, "frames.json"), JSON.stringify(clips[1]));
    },
    onRequest({ messages = [] }) {
      const last = messages.at(-1);
      const prompt = messages.map(msgText).join("\n");
      const review = isBlindReviewSession(messages);
      if (review || isChildSession(messages)) {
        if (last?.role !== "tool") {
          if (review) reviewPrompt ||= prompt;
          else workerPrompt ||= prompt;
          return sseToolCall(review ? "review-frames" : "inspect-frames", "read", { path: "frames.json" });
        }
        const sample = msgText(last).match(/\[\d+(?:,\d+)+\]/)?.[0];
        if (!sample) return sseText("Sample unavailable");
        reads.push(last.tool_call_id ?? "");
        if (review) {
          const valid = sample === JSON.stringify(clips[1]) && prompt.includes("cuts=[5,8]");
          return valid
            ? sseReviewYield("pass", "Frame marks match.")
            : sseReviewYield("fail", "Check the flash.", { findings: [{ title: "Frame mismatch", detail: "Check the flash." }] });
        }
        const frames = JSON.parse(sample) as number[];
        const threshold = Number(prompt.match(/Use delta > (\d+)/)?.[1]);
        if (!Number.isFinite(threshold)) return sseText("缺少切镜阈值。");
        const marks: number[] = [];
        for (let i = 1; i < frames.length; i++) {
          if (Math.abs(frames[i]! - frames[i - 1]!) <= threshold) continue;
          if (prompt.includes(skillBody) && frames[i + 1] === frames[i - 1]) i++;
          else marks.push(i);
        }
        return sseText("cuts=" + JSON.stringify(marks));
      }
      if (isBgWakeup(last) || last?.role === "tool") return sseText("已收到进度。");
      mainPrompt = prompt;
      return sseToolCall("inspect", "dag_run", plan);
    },
    async drive({ send, waitForState, cwd }) {
      await send({ type: "prompt", id: "sample", message: request });
      await waitForState(() => existsSync(path.join(cwd, ".omp-rails", "active-run.json"))
        && ["completed", "failed"].includes(readRun(cwd).status), "specialist and independent check");
      const run = readRun(cwd);
      assert.ok(mainPrompt.includes("Project method flash-pair"), "real Skill discovery must be enabled");
      assert.ok(!mainPrompt.includes("Project method manual-export"), "manual-only Skill must stay out of the catalog");
      assert.ok(workerPrompt.includes("CUT_SAMPLER_PROFILE"), "project specialist must run");
      assert.ok(workerPrompt.includes(skillBody), "the first worker turn needs the method body, beyond the catalog description");
      assert.ok(!mainPrompt.includes(skillBody) && !reviewPrompt.includes(skillBody), "only the specialist should receive its method");
      assert.ok(![mainPrompt, workerPrompt, reviewPrompt].some(p => p.includes(manualBody)), "manual Skill must not be preloaded");
      assert.deepEqual(reads, ["inspect-frames", "review-frames"]);
      assert.equal(run.status, "completed");
      assert.equal(run.steps[0].summary, "cuts=[5,8]");
      assert.equal(run.steps[0].method?.source, path.join(cwd, ".omp", "agents", "cut-sampler.md"));
      assert.equal(run.steps[0].reviewResult?.passed, true);
    },
  });
  console.log("  ✓ Scenario 13: project specialist uses its preloaded Skill on real input, manual and review isolation preserved");
}

// OMP discovers and loads Skills. The local model makes deterministic choices from the catalog and the actual tool results.
async function scenario14MethodReuse(): Promise<void> {
  const project = mkdtempSync(path.join(tmpdir(), "omp-v2-gate-method-reuse-"));
  const folder = path.join(project, ".omp", "skills", "job-status");
  const cases = [
    { file: "trial.log", code: "ERR", log: "oldA ERR\noldA OK\noldB ERR\noldB ERR", expected: "open=oldB" },
    { file: "today.log", code: "FAIL", log: "newA FAIL\nnewB FAIL\nnewB OK\nnewC FAIL", expected: "open=newA,newC" },
  ];
  let previousId: string | undefined;
  try {
    mkdirSync(folder, { recursive: true });
    for (const { file, code, log, expected } of cases) {
      const reuse = Boolean(previousId);
      const request = `从 ${file} 找出仍未解决的失败任务，注意重试。`;
      const rule = `Use each job's final event. Failure code = ${code}.`;
      writeFileSync(path.join(folder, "SKILL.md"), [
        "---", "name: job-status", "description: Resolve open jobs after retries", "---", rule,
      ].join("\n"));
      writeFileSync(path.join(project, file), log);
      let firstPrompt = "", reviewPrompt = "";
      const reads: string[] = [];
      await runOmpScenario({
        name: `s14-${file}`, mode: "assist", existingCwd: project, initGit: false, withSkills: true,
        onRequest({ messages = [] }) {
          const last = messages.at(-1);
          const prompt = messages.map(msgText).join("\n");
          const name = msgText(messages[0] ?? {}).match(/- ([\w-]+): Resolve open jobs after retries/)?.[1];
          const review = isBlindReviewSession(messages);
          if (!review && !isChildSession(messages)) {
            if (isBgWakeup(last) || last?.role === "tool") return sseText("已收到进度。");
            const useSkills = reuse && name ? [name] : undefined;
            return sseToolCall("start", "dag_run", {
              goal: request, steps: [{ id: "jobs", mode: "read", title: "核对日志", goal: request, useSkills, review: true }],
            });
          }
          if (last?.role === "tool") reads.push(last.tool_call_id ?? "");
          else if (review) reviewPrompt = prompt;
          else {
            firstPrompt = prompt;
            if (!reuse && name) return sseToolCall("discover", "read", { path: `skill://${name}` });
          }
          if (last?.role !== "tool" || last.tool_call_id === "discover") {
            return sseToolCall(review ? "review-log" : "worker-log", "read", { path: file });
          }
          const rows = [...msgText(last).matchAll(/((?:old|new)[A-Z]) (ERR|FAIL|OK)/g)];
          if (review) {
            const valid = rows.map(row => row[0]).join("\n") === log && prompt.includes(expected);
            return valid
              ? sseReviewYield("pass", "PASS")
              : sseReviewYield("fail", "Check the last event per job.", { findings: [{ title: "Retry bug", detail: "Check the last event per job." }] });
          }
          const failure = prompt.match(/Failure code = (\w+)\./)?.[1];
          const final = new Map(rows.map(row => [row[1], row[2]]));
          return sseText("open=" + [...final].filter(([, status]) => status === failure).map(([job]) => job).join(","));
        },
        async drive({ send, cwd, waitForState }) {
          await send({ type: "prompt", id: file, message: request });
          await waitForState(() => {
            if (!existsSync(path.join(cwd, ".omp-rails", "active-run.json"))) return false;
            const run = readRun(cwd);
            return run.runId !== previousId && ["completed", "failed"].includes(run.status);
          }, "new project log analyzed and reviewed");
          const run = readRun(cwd);
          assert.equal(firstPrompt.includes(rule), reuse, "only explicit reuse should preload the current body");
          assert.ok(!reviewPrompt.includes(rule), "the reviewer should not inherit the method");
          assert.deepEqual(reads, reuse ? ["worker-log", "review-log"] : ["discover", "worker-log", "review-log"]);
          if (reuse) {
            assert.deepEqual(run.steps[0].useSkills, ["job-status"]);
            assert.doesNotMatch(firstPrompt, /从 trial\.log|oldB|Failure code = ERR/);
          }
          assert.equal(run.status, "completed");
          assert.equal(run.steps[0].attempt, 1);
          assert.equal(run.steps[0].summary, expected);
          assert.equal(run.steps[0].reviewResult?.passed, true);
          previousId = run.runId;
        },
      });
    }
  } finally { rmSync(project, { recursive: true, force: true }); }
  console.log("  ✓ Scenario 14: native Skill discovery on a retry counterexample, new task selects the upgraded method without old answers");
}

async function scenario15DomainsLifecycleAndCheckMode(): Promise<void> {
  let checkToolNames: string[] = [];
  let checkSawBuiltFile = false;
  let checkReviewSawDeterministicChecks = false;
  let writeStage = 0;
  let checkStage = 0;
  await runOmpScenario({
    name: "s15-write-eval-and-check-mode",
    mode: "strict_coordinator",
    rigor: "strict",
    initGit: true,
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      const sys = msgText(msgs[0] ?? {});
      const all = msgs.map(msgText).join("\n");
      if (isBlindReviewSession(msgs)) {
        if (all.includes("Verify deliverable locally")) {
          checkReviewSawDeterministicChecks = all.includes("executed deterministically by the harness on this exact snapshot");
          return sseReviewYield("pass", "Independent check passed.");
        }
        return sseReviewYield("pass", "Build passed.", { unverified: ["Needs independent local runtime check"] });
      }
      if (isChildSession(msgs)) {
        if (sys.includes("(mode: check)")) {
          if (!checkToolNames.length) checkToolNames = (body.tools ?? []).map((t: any) => t?.function?.name ?? t?.name ?? "").filter(Boolean);
          checkStage += 1;
          if (checkStage === 1) return sseToolCall("chk-bash", "bash", { command: "cat deliverable.txt" });
          checkSawBuiltFile = msgText(last ?? {}).includes("built-v2");
          return sseText("Independent local verification confirmed built-v2.");
        }
        writeStage += 1;
        if (writeStage === 1) return sseToolCall("w-escape", "write", { path: "../escape.txt", content: "bad\n" });
        if (writeStage === 2) return sseToolCall("w-eval-err", "eval", { code: "const broken = (" });
        if (writeStage === 3) return sseToolCall("w-good", "write", { path: "deliverable.txt", content: "built-v2\n" });
        return sseText("Built deliverable.txt after local eval check.");
      }
      if (isBgWakeup(last) || last?.role === "tool") return sseText("收到。");
      return sseToolCall("m-s15", "dag_run", {
        goal: "Build and independently verify deliverable",
        applyMode: "confirm",
        steps: [
          { id: "build", title: "Build", goal: "Create deliverable.txt", mode: "write", verify: ["grep -qx built-v2 deliverable.txt"], review: true },
          { id: "verify-local", title: "Local Check", goal: "Verify deliverable locally", mode: "check", dependsOn: ["build"], verify: ["grep -qx built-v2 deliverable.txt"], review: true },
        ],
      });
    },
    async drive({ send, waitForState, cwd }) {
      await send({ type: "prompt", id: "p-s15-a", message: "构建并做本地隔离核验" });
      await waitForState(() => existsSync(path.join(cwd, ".omp-rails", "active-run.json"))
        && ["ready_to_apply", "failed", "waiting_decision"].includes(readRun(cwd).status), "s15 write+check settled");
      const run = readRun(cwd);
      assert.equal(run.status, "ready_to_apply", `write eval error + check after unverified must reach ready_to_apply, got ${run.status}: ${run.error}`);
      assert.equal(run.steps[0]?.status, "passed");
      assert.equal(run.steps[0]?.hadExternalSideEffect, undefined, "local eval error in write must not mark external side effect");
      assert.equal(run.steps[0]?.actionLedger, undefined, "local eval error in write must not create actionLedger");
      assert.equal(run.steps[1]?.status, "passed", "mode=check must NOT be blocked by upstream unverified");
      assert.equal(run.steps[1]?.verifyRuns?.[0]?.exitCode, 0);
      assert.equal(checkSawBuiltFile, true, "mode=check must see upstream sealed deliverable.txt");
      assert.equal(checkReviewSawDeterministicChecks, true, "blind review must receive deterministic harness check framing");
      assert.equal(checkToolNames.includes("read"), true, `check must keep read, got: ${checkToolNames.join(",")}`);
      assert.equal(checkToolNames.includes("bash"), true, `check must keep bash, got: ${checkToolNames.join(",")}`);
      assert.equal(checkToolNames.includes("eval"), true, `check must keep eval, got: ${checkToolNames.join(",")}`);
      assert.equal(checkToolNames.includes("task"), true, `trusted check must expose read-only-scoped task, got: ${checkToolNames.join(",")}`);
      for (const forbidden of ["write", "edit", "ast_edit", "browser", "fetch", "dag_run"]) {
        assert.equal(checkToolNames.includes(forbidden), false, `check must hide ${forbidden}, got: ${checkToolNames.join(",")}`);
      }
      assert.equal(existsSync(path.join(cwd, "deliverable.txt")), false, "main workspace must remain untouched before apply");
    },
  });

  let actionStage = 0;
  let capturedCwd = "";
  await runOmpScenario({
    name: "s15-action-preexec-rollback",
    mode: "assist",
    rigor: "fast",
    initGit: true,
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      if (isChildSession(msgs)) {
        actionStage += 1;
        if (actionStage === 1) return sseToolCall("act-blocked", "bash", {});
        if (actionStage === 2) return sseToolCall("act-ok", "bash", { command: `ls "${capturedCwd}"` });
        return sseText("Action finished cleanly after pre-execution schema rollback and cross-path read.");
      }
      if (isBgWakeup(last) || last?.role === "tool") return sseText("收到。");
      return sseToolCall("m-s15-act", "dag_run", {
        goal: "Verify pre-execution hook block does not leak inFlight",
        steps: [{ id: "probe", title: "Probe", goal: "Run relative command", mode: "action", retryable: false, review: false }],
      });
    },
    async drive({ send, waitForState, cwd }) {
      capturedCwd = cwd;
      await send({ type: "prompt", id: "p-s15-b", message: "执行一次外部探查" });
      await waitForState(() => existsSync(path.join(cwd, ".omp-rails", "active-run.json"))
        && ["completed", "failed", "waiting_decision"].includes(readRun(cwd).status), "s15 action pre-exec settled");
      const run = readRun(cwd);
      assert.equal(run.status, "completed", `pre-execution block in action must roll back inFlight instead of waiting_decision, got ${run.status}`);
      assert.equal(run.steps[0]?.status, "passed");
      assert.equal(run.steps[0]?.externalOutcomeUnconfirmed, undefined);
      const log = readFileSync(resolveLocalUriPath(run.localArtifactsDir, run.steps[0]!.receiptPath)!, "utf8");
      const entries = log.split("\n").filter((l) => l.trim().startsWith("{")).map((l) => JSON.parse(l));
      assert.ok(entries.some((e) => e.phase === "unexecuted" && e.tool === "bash" && e.callId === "act-blocked"), `receipt log must record unexecuted rollback, got:\n${log}`);
      assert.ok(entries.some((e) => e.phase === "result" && e.tool === "bash" && e.callId === "act-ok" && e.ok === true), `receipt log must record subsequent real call, got:\n${log}`);
    },
  });
  console.log("  ✓ Scenario 15: real OMP pre-execution hook rollback, write eval isolation, and mode=check after upstream unverified");
}

async function scenario16StrictModeHeavyHarness(): Promise<void> {
  let mainExposedTools: string[] = [];
  let invWorkerSawCsvAndVenv = false;
  let invWorkerConfirmedSecretsHidden = false;
  let invReviewerProbedCsv = false;
  let engineWorkerAttempt = 0;
  let engineReviewerFalsifiedBug = false;
  let integratedReviewRan = false;
  let checkStepVerifiedBoth = false;
  let blockedUnpreviewedSpecApply = false;
  let confirmModals = 0;
  let lastConfirmMessage = "";
  let selectModals = 0;
  let retryableActionAttempts = 0;
  let oneShotExecutions = 0;
  let sameTurnApplyAfterPreview = false;

  await runOmpScenario({
    name: "s16-strict-heavy-harness",
    mode: "strict_coordinator",
    rigor: "strict",
    withUI: true,
    setupProject(cwd) {
      writeFileSync(path.join(cwd, ".gitignore"), "data/\n.venv/\n.env\n", "utf8");
      writeFileSync(path.join(cwd, ".ompignore"), "private_service_keys.txt\n", "utf8");
      writeFileSync(path.join(cwd, "SPEC.md"), "# Telemetry Aggregation Spec v1\n- Count records per service.\n", "utf8");
      execFileSync("git", ["add", ".gitignore", ".ompignore", "SPEC.md"], { cwd, env: GIT_ENV });
      execFileSync("git", ["commit", "-m", "add telemetry spec and ignores"], { cwd, env: GIT_ENV });

      mkdirSync(path.join(cwd, "data"), { recursive: true });
      writeFileSync(path.join(cwd, "data", "sample_metrics.csv"), "svc_a,140\nsvc_b,225\nsvc_c,430\n", "utf8");
      mkdirSync(path.join(cwd, ".venv", "bin"), { recursive: true });
      writeFileSync(
        path.join(cwd, ".venv", "bin", "metric_calc.sh"),
        "#!/bin/sh\nwc -l < \"$1\" | tr -d ' '\n",
        { mode: 0o755 },
      );
      writeFileSync(path.join(cwd, ".env"), "API_SECRET=live_secret_do_not_bridge\n", "utf8");
      writeFileSync(path.join(cwd, "private_service_keys.txt"), "OMPIGNORE_SECRET\n", "utf8");
    },
    onUiRequest(ev) {
      if (ev.method === "confirm") {
        confirmModals += 1;
        lastConfirmMessage = String(ev.message ?? "");
        return { confirmed: true };
      }
      if (ev.method === "select") {
        selectModals += 1;
        const first = Array.isArray(ev.options) ? ev.options[0] : undefined;
        return { value: typeof first === "string" ? first : "已核实外部生效：按已完成继续（不重跑外部操作）" };
      }
      return null;
    },
    onRequest(body) {
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      const sys = msgText(msgs[0] ?? {});
      const all = msgs.map(msgText).join("\n");

      if (isBlindReviewSession(msgs)) {
        if (all.includes("Audit gitignored telemetry dataset")) {
          if (last?.role !== "tool") {
            return sseToolCall("s16-rev-inv", "bash", { command: "sh .venv/bin/metric_calc.sh data/sample_metrics.csv" });
          }
          if (msgText(last).trim() === "3") invReviewerProbedCsv = true;
          return sseReviewYield("pass", "Verified 3 records in bridged gitignored dataset via .venv script.");
        }
        if (all.includes("Build metric_engine.sh")) {
          if (last?.role !== "tool") {
            return sseToolCall("s16-rev-eng", "bash", { command: "sh metric_engine.sh --empty-check" });
          }
          if (msgText(last).includes("DIV_ZERO")) {
            engineReviewerFalsifiedBug = true;
            return sseReviewYield("fail", "Empty input triggers DIV_ZERO; handle empty input cleanly with exit 0 and EMPTY_OK.", { findings: [{ title: "DIV_ZERO", detail: "Empty input triggers DIV_ZERO; handle empty input cleanly with exit 0 and EMPTY_OK." }] });
          }
          return sseReviewYield("pass", "Empty input falsification probe passed cleanly.");
        }
        if (all.includes("Generate metrics_summary.md")) {
          return sseReviewYield("pass", "Summary matches 3 services.");
        }
        if (all.includes("Cross-check merged telemetry outputs")) {
          return sseReviewYield("pass", "Independent check step verified.");
        }
        if (all.includes("集成复核") || (all.includes("metric_engine.sh") && all.includes("metrics_summary.md"))) {
          integratedReviewRan = true;
          return sseReviewYield("pass", "Integrated parallel deliverables verified.");
        }
        if (all.includes("Update SPEC.md v2")) {
          return sseReviewYield("pass", "SPEC.md v2 matches empty-input rule.");
        }
        if (all.includes("Update .omp/plugin-overrides.json")) {
          return sseReviewYield("pass", "Overrides config JSON verified.");
        }
        if (all.includes("Retryable status ping")) {
          return all.includes("STATUS_PING_OK")
            ? sseReviewYield("pass", "Ping receipt STATUS_PING_OK verified.")
            : sseReviewYield("fail", "Receipt shows transient_502 without STATUS_PING_OK; retry the status ping.", { findings: [{ title: "transient_502", detail: "Receipt shows transient_502 without STATUS_PING_OK; retry the status ping." }] });
        }
        return sseReviewYield("pass", "Action deliverable verified.");
      }

      if (isChildSession(msgs)) {
        if (all.includes("Audit gitignored telemetry dataset")) {
          const toolCount = msgs.filter((m) => m.role === "tool").length;
          if (toolCount === 0) {
            return sseToolCall("s16-inv-b1", "bash", {
              command: "printf scratch > data/ephemeral.tmp && test -s .env && test ! -e private_service_keys.txt && printf ENV_AND_OMPIGNORE_OK && sh .venv/bin/metric_calc.sh data/sample_metrics.csv",
            });
          }
          const out = msgText(last ?? {});
          if (out.includes("ENV_AND_OMPIGNORE_OK")) invWorkerConfirmedSecretsHidden = true;
          if (out.includes("3")) invWorkerSawCsvAndVenv = true;
          return sseText("Dataset contains 3 service records (svc_a, svc_b, svc_c); .venv metric_calc verified.");
        }
        if (all.includes("Build metric_engine.sh")) {
          if (last?.role === "tool") return sseText(`metric_engine.sh ready (attempt ${engineWorkerAttempt}).`);
          engineWorkerAttempt += 1;
          const script = engineWorkerAttempt === 1
            ? "#!/bin/sh\nif [ \"$1\" = \"--empty-check\" ]; then echo DIV_ZERO; exit 1; fi\nwc -l < \"$1\" | tr -d ' '\n"
            : "#!/bin/sh\nif [ \"$1\" = \"--empty-check\" ]; then echo EMPTY_OK; exit 0; fi\nwc -l < \"$1\" | tr -d ' '\n";
          return sseToolCall(`s16-eng-w-${engineWorkerAttempt}`, "write", { path: "metric_engine.sh", content: script });
        }
        if (all.includes("Generate metrics_summary.md")) {
          const toolCount = msgs.filter((m) => m.role === "tool").length;
          if (toolCount === 0) {
            return sseToolCall("s16-sum-scratch", "bash", { command: "mkdir -p .cache && printf scratch > .cache/ephemeral.tmp && cat data/sample_metrics.csv" });
          }
          if (toolCount === 1) {
            return sseToolCall("s16-sum-w", "write", { path: "metrics_summary.md", content: "# Telemetry\nServices: 3 (svc_a, svc_b, svc_c)\n" });
          }
          return sseText("Wrote metrics_summary.md.");
        }
        if (sys.includes("(mode: check)") && all.includes("Cross-check merged telemetry outputs")) {
          if (last?.role !== "tool") {
            return sseToolCall("s16-chk-run", "bash", { command: "sh metric_engine.sh data/sample_metrics.csv && grep -q 'Services: 3' metrics_summary.md" });
          }
          if (msgText(last ?? {}).trim() === "3") checkStepVerifiedBoth = true;
          return sseText("Merged metric_engine.sh and metrics_summary.md verified against data/sample_metrics.csv.");
        }
        if (all.includes("Update SPEC.md v2")) {
          if (last?.role === "tool") return sseText("Updated SPEC.md to v2.");
          return sseToolCall("s16-spec-w", "write", {
            path: "SPEC.md",
            content: "# Telemetry Aggregation Spec v2\n- Count records per service.\n- Empty record list returns EMPTY_OK.\n",
          });
        }
        if (all.includes("Update .omp/plugin-overrides.json")) {
          if (last?.role === "tool") return sseText("Updated .omp/plugin-overrides.json.");
          return sseToolCall("s16-ov-w", "write", {
            path: ".omp/plugin-overrides.json",
            content: JSON.stringify({ settings: { "omp-rails": { rigor: "strict" } } }, null, 2) + "\n",
          });
        }
        if (all.includes("Retryable status ping")) {
          if (last?.role === "tool") return sseText(`Ping attempt ${retryableActionAttempts} finished.`);
          retryableActionAttempts += 1;
          const cmd = retryableActionAttempts === 1 ? "echo transient_502 >&2; exit 1" : "echo STATUS_PING_OK";
          return sseToolCall(`s16-ping-${retryableActionAttempts}`, "bash", { command: cmd });
        }
        if (all.includes("One-shot webhook notify")) {
          if (last?.role === "tool") {
            return sseToolCall("s16-oneshot-ask", "need_decision", {
              context: "已发送一次通知请求，等待远端响应超时（WEBHOOK_TIMEOUT），回查接口暂不可达。",
              question: "请核实该一次性通知是否已在外部系统生效？",
              unconfirmedAction: true,
              timing: "now",
            });
          }
          oneShotExecutions += 1;
          return sseToolCall("s16-oneshot", "bash", { command: "echo WEBHOOK_TIMEOUT >&2; exit 1" });
        }
      }

      if (!mainExposedTools.length) {
        mainExposedTools = (body.tools ?? []).map((t: any) => t?.function?.name ?? t?.name ?? "").filter(Boolean);
      }
      if (isBgWakeup(last)) return sseText("严格模式后台阶段状态已同步。");
      if (last?.role === "tool") {
        const txt = msgText(last);
        if (txt.includes("写回已拦截")) blockedUnpreviewedSpecApply = true;
        if (sameTurnApplyAfterPreview) {
          sameTurnApplyAfterPreview = false;
          return sseToolCall("m-s16-spec-apply-sameturn", "dag_apply", { action: "apply", summary: "写入严格模式项目配置覆盖" });
        }
        return sseText("已执行。");
      }

      const prompt = msgText(last ?? {});
      if (prompt.includes("第1步：隔离核查数据集")) {
        return sseToolCall("m-s16-inv", "dag_run", {
          template: "investigate",
          goal: "Audit gitignored telemetry dataset",
          verify: ["test -f data/sample_metrics.csv && test -f .venv/bin/metric_calc.sh"],
        });
      }
      if (prompt.includes("第2步：并行构建统计脚本与汇总报告")) {
        return sseToolCall("m-s16-par", "dag_run", {
          goal: "Parallel strict telemetry build and check",
          verify: ["sh metric_engine.sh --empty-check && test -f metrics_summary.md"],
          steps: [
            { id: "engine", title: "Metric Engine", goal: "Build metric_engine.sh", mode: "write" },
            { id: "summary", title: "Metrics Summary", goal: "Generate metrics_summary.md", mode: "write" },
            { id: "chk", title: "Telemetry Check", goal: "Cross-check merged telemetry outputs", mode: "check", dependsOn: ["engine", "summary"], verify: ["sh metric_engine.sh data/sample_metrics.csv"] },
          ],
        });
      }
      if (prompt.includes("撤回统计改动")) return sseToolCall("m-s16-undo", "dag_apply", { action: "undo" });
      if (prompt.includes("第3步：更新 SPEC.md")) {
        return sseToolCall("m-s16-spec", "dag_run", {
          goal: "Update SPEC.md v2",
          steps: [{ id: "spec", title: "Spec v2", goal: "Update SPEC.md v2", mode: "write" }],
        });
      }
      if (prompt.includes("第3b步：更新 .omp/plugin-overrides.json")) {
        return sseToolCall("m-s16-ov", "dag_run", {
          goal: "Update .omp/plugin-overrides.json",
          steps: [{ id: "ov", title: "Overrides", goal: "Update .omp/plugin-overrides.json", mode: "write" }],
        });
      }
      if (prompt.includes("跳过预览直接写回配置")) return sseToolCall("m-s16-spec-unprev", "dag_apply", { action: "apply" });
      if (prompt.includes("预览并确认写回配置")) {
        sameTurnApplyAfterPreview = true;
        return sseToolCall("m-s16-spec-prev", "dag_apply", { action: "preview" });
      }
      if (prompt.includes("第4步：测试可重试与一次性外部操作")) {
        return sseToolCall("m-s16-act", "dag_run", {
          goal: "Strict action retryable vs one-shot",
          steps: [
            { id: "ping", title: "Ping", goal: "Retryable status ping", mode: "action" },
            { id: "hook", title: "Webhook", goal: "One-shot webhook notify", mode: "action", dependsOn: ["ping"], retryable: false },
          ],
        });
      }
      if (prompt.includes("我在后台核实过了，通知已生效")) {
        return sseToolCall("m-s16-ans", "dag_control", {
          action: "answer", stepId: "hook", decisionAction: "confirmed_done", answer: "我在后台核实过了，通知已生效",
        });
      }
      return sseText("收到。");
    },
    async drive({ send, waitForNext, waitForState, cwd }) {
      // Stage 1: strict_coordinator tool surface + template="investigate" (mode="check") with bridged .gitignore data/ & .venv/
      const s1 = waitForNext((e) => e.type === "session_settled", "s16 stage1 settled");
      await send({ type: "prompt", id: "p-s16-1", message: "第1步：隔离核查数据集" });
      await Promise.all([
        s1,
        waitForState(() => existsSync(path.join(cwd, ".omp-rails", "active-run.json")) && readRun(cwd).status === "completed", "s16 investigate completed"),
      ]);
      for (const hidden of ["write", "edit", "bash", "eval", "task", "wait"]) {
        assert.ok(!mainExposedTools.includes(hidden), `strict_coordinator main session must hide ${hidden}`);
      }
      assert.equal(readRun(cwd).steps[0]?.mode, "check", "investigate in isolatable repo must run in mode=check");
      assert.equal(invWorkerSawCsvAndVenv, true, "mode=check worker must read gitignored data/sample_metrics.csv and run .venv script");
      assert.equal(invWorkerConfirmedSecretsHidden, true, "trusted workspace must expose .env while excluding .ompignore files");
      assert.equal(invReviewerProbedCsv, true, "strict blind reviewer on mode=check must probe bridged dataset");

      // Stage 2: Parallel write branches + strict blind-review falsification FAIL -> repair -> check step -> _integrate review -> auto-apply -> 1-click undo
      const s2 = waitForNext((e) => e.type === "session_settled", "s16 stage2 settled");
      await send({ type: "prompt", id: "p-s16-2", message: "第2步：并行构建统计脚本与汇总报告" });
      await Promise.all([
        s2,
        waitForState(() => {
          const st = readRun(cwd);
          return st.steps.length === 3 && st.status === "applied" && st.autoApplied === true;
        }, "s16 parallel strict build auto-applied"),
      ]);
      const parRun = readRun(cwd);
      assert.equal(engineReviewerFalsifiedBug, true, "strict step-level blind review must catch attempt-1 empty-input bug via bash probe");
      assert.equal(engineWorkerAttempt, 2, "engine write step must auto-repair and pass on attempt 2");
      assert.equal(checkStepVerifiedBoth, true, "downstream mode=check step must verify merged deliverables against bridged gitignored data");
      assert.equal(integratedReviewRan, true, "parallel write branches under strict rigor must run merged _integrate blind review");
      assert.equal(parRun.steps.every((st: any) => st.reviewResult?.passed === true), true, "every step under strict rigor must have a passed blind review");
      assert.equal(existsSync(path.join(cwd, "metric_engine.sh")), true);
      assert.equal(existsSync(path.join(cwd, "metrics_summary.md")), true);
      assert.equal(existsSync(path.join(cwd, "data", "ephemeral.tmp")), false, "scratch writes inside check step must never leak to host");
      assert.equal(existsSync(path.join(cwd, ".cache", "ephemeral.tmp")), false, "toolchain cache writes must never leak to host");
      assert.equal(confirmModals, 0, "ordinary files must auto-apply silently even under strict rigor");

      const s2u = waitForNext((e) => e.type === "session_settled", "s16 undo settled");
      await send({ type: "prompt", id: "p-s16-2u", message: "撤回统计改动" });
      await Promise.all([
        s2u,
        waitForState(() => !existsSync(path.join(cwd, "metric_engine.sh")) && !existsSync(path.join(cwd, "metrics_summary.md")), "s16 undo restored workspace"),
      ]);

      // Stage 3: Planned SPEC.md under strict rigor -> blind-reviewed & auto-applied (0 modals)
      const s3 = waitForNext((e) => e.type === "session_settled", "s16 spec auto-applied settled");
      await send({ type: "prompt", id: "p-s16-3", message: "第3步：更新 SPEC.md" });
      await Promise.all([
        s3,
        waitForState(() => {
          const st = readRun(cwd);
          return st.goal === "Update SPEC.md v2" && st.status === "applied" && st.autoApplied === true;
        }, "s16 planned SPEC.md auto-applied"),
      ]);
      assert.ok(readFileSync(path.join(cwd, "SPEC.md"), "utf8").includes("v2"), "planned SPEC.md v2 must auto-apply after strict blind review");
      assert.equal(confirmModals, 0, "planned SPEC.md must not open a confirm modal");

      // Stage 3b: Hard-protected .omp/plugin-overrides.json -> held -> unpreviewed apply blocked -> preview -> apply(summary) modal
      const s3o = waitForNext((e) => e.type === "session_settled", "s16 overrides held settled");
      await send({ type: "prompt", id: "p-s16-3o", message: "第3b步：更新 .omp/plugin-overrides.json" });
      await Promise.all([
        s3o,
        waitForState(() => {
          const st = readRun(cwd);
          return st.goal === "Update .omp/plugin-overrides.json" && st.status === "ready_to_apply"
            && st.autoApplyHoldReason?.includes(".omp/plugin-overrides.json");
        }, "s16 overrides held for confirmation"),
      ]);
      assert.equal(existsSync(path.join(cwd, ".omp", "plugin-overrides.json")), false, "overrides must not exist before confirm");

      const s3Block = waitForNext((e) => e.type === "session_settled", "s16 unpreviewed overrides blocked");
      await send({ type: "prompt", id: "p-s16-3b", message: "跳过预览直接写回配置" });
      await s3Block;
      assert.equal(blockedUnpreviewedSpecApply, true, "unpreviewed apply on .omp/plugin-overrides.json must be blocked");
      assert.equal(confirmModals, 0);

      const s3Apply = waitForNext((e) => e.type === "session_settled", "s16 preview+apply settled");
      await send({ type: "prompt", id: "p-s16-3c", message: "预览并确认写回配置" });
      await Promise.all([
        s3Apply,
        waitForState(() => existsSync(path.join(cwd, ".omp", "plugin-overrides.json")), "s16 overrides applied"),
      ]);
      assert.equal(confirmModals, 1, "A3 same-turn preview -> apply on .omp/plugin-overrides.json must invoke exactly 1 host confirm modal");
      assert.ok(lastConfirmMessage.includes("关键配置与事实：") && lastConfirmMessage.includes("配置键：rigor") && !lastConfirmMessage.includes("写入严格模式项目配置覆盖"), "confirm modal must display deterministic extracted config, not LLM prose");

      // Stage 4: Strict mode="action" retryable transient recovery vs retryable:false one-shot reconciliation via host select
      const s4 = waitForNext((e) => e.type === "session_settled", "s16 action waiting_decision settled");
      await send({ type: "prompt", id: "p-s16-4", message: "第4步：测试可重试与一次性外部操作" });
      await Promise.all([
        s4,
        waitForState(() => {
          const st = readRun(cwd);
          return st.goal === "Strict action retryable vs one-shot" && st.status === "waiting_decision" && st.steps[1]?.decision?.kind === "unconfirmed_action";
        }, "s16 one-shot action paused after retryable step passed"),
      ]);
      assert.equal(retryableActionAttempts, 2, "default retryable action must recover unattended from transient error without freezing");
      assert.equal(readRun(cwd).steps[0]?.status, "passed");
      assert.equal(readRun(cwd).steps[0]?.reviewResult?.passed, true);
      assert.equal(oneShotExecutions, 1);

      const s4Ans = waitForNext((e) => e.type === "session_settled", "s16 one-shot reconciled settled");
      await send({ type: "prompt", id: "p-s16-4a", message: "我在后台核实过了，通知已生效" });
      await Promise.all([
        s4Ans,
        waitForState(() => readRun(cwd).status === "completed", "s16 one-shot action completed without replay"),
      ]);
      assert.equal(selectModals, 0, "unconfirmed_action reconciliation must use single-channel chat reply without secondary select modal");
      assert.equal(oneShotExecutions, 1, "confirmed one-shot external action must mark passed directly without replaying");
      assert.equal(readRun(cwd).steps[1]?.status, "passed");
    },
  });
  console.log("  ✓ Scenario 16: heavy strict mode (strict_coordinator + rigor=strict) end-to-end stress suite (.gitignore data/.venv bridging, probe repair, parallel merge, A3 SPEC confirm & action reconciliation)");
}

function cleanupGateTempOvnfs(): void {
  try {
    const ovnfsBin = Bun.which("ovnfs") ?? (existsSync(path.join(homedir(), ".local", "bin", "ovnfs")) ? path.join(homedir(), ".local", "bin", "ovnfs") : undefined);
    if (!ovnfsBin) return;
    const realTmp = realpathSync(tmpdir());
    const listed = spawnSync(ovnfsBin, ["--color", "never", "--json", "ls"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (listed.status !== 0 || !listed.stdout) return;
    const parsed = JSON.parse(listed.stdout);
    const removed = new Set<string>();
    for (const item of parsed?.checkouts ?? []) {
      if (typeof item?.name === "string" && item.name.startsWith("rails-") && typeof item?.source === "string" && (item.source.startsWith(realTmp) || item.source.startsWith(tmpdir()))) {
        spawnSync(ovnfsBin, ["--color", "never", "rm", "--force", item.name], { encoding: "utf8" });
        removed.add(item.name);
      }
    }
    for (const snap of parsed?.snapshots ?? []) {
      if (typeof snap?.id === "string" && typeof snap?.checkout === "string" && (removed.has(snap.checkout) || (snap.orphan && snap.checkout.startsWith("rails-")))) {
        spawnSync(ovnfsBin, ["--color", "never", "drop", "--if-unused", snap.id], { encoding: "utf8" });
      }
    }
  } catch { /* ignore */ }
}

console.log(`Running v2 real OMP RPC release gate against ${ompBin} (${detectedOmpVersion})...`);
try {
  for (const rigor of ["fast", "balanced", "strict"] as const) await scenario1OffZeroIntrusion(rigor);
  await scenario2TemplateImplementAndApply();
  await scenario3ParallelMerge();
  await scenario4DynamicExtend();
  await scenario5NeedDecisionAndResume();
  await scenario6CustomAgentAndAudit();
  await scenario7CleanRoomPackaging();
  await scenario8StrictCoordinator();
  await scenario9HeadlessAndNonGitFailClosed();
  await scenario10IntegrationVerifyAndCrashRecovery();
  await scenario11AssistProtectedBoundary();
  await scenario12ParallelDecisions();
  await scenario12ParallelDecisions(true);
  await scenario13SpecialistSkill();
  await scenario14MethodReuse();
  await scenario15DomainsLifecycleAndCheckMode();
  await scenario16StrictModeHeavyHarness();
  console.log(`ALL 16 REAL OMP (${detectedOmpVersion}) RPC RELEASE GATES PASSED.`);
} finally {
  cleanupGateTempOvnfs();
}
