import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildDagSteps, isLinearPlan } from "../src/core/dag-graph.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const MODEL = process.env.OMP_EVAL_MODEL?.trim() || "deepseek/deepseek-flash";
const BRAIN_MODEL = process.env.OMP_EVAL_BRAIN_MODEL?.trim() || MODEL;
const BANNED_JARGON = ["唤起宿主确认弹窗", "拍板落盘", "回“写回”", 'dag_apply(action="git")'];

interface ProbeCheck {
  name: string;
  passed: boolean;
  detail: string;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd, encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "Eval", GIT_AUTHOR_EMAIL: "eval@local", GIT_COMMITTER_NAME: "Eval", GIT_COMMITTER_EMAIL: "eval@local" },
  }).trim();
}

function seedMultiFileRepo(dir: string): void {
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Eval"]);
  git(dir, ["config", "user.email", "eval@local"]);
  mkdirSync(path.join(dir, "src"), { recursive: true });
  mkdirSync(path.join(dir, "docs"), { recursive: true });
  const pad = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `export const ${tag}_${i} = "${tag}-entry-${i}-payload-for-realistic-file-size";`).join("\n");
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "eval-demo", version: "1.0.0", type: "module" }, null, 2));
  writeFileSync(path.join(dir, "README.md"), "# Eval Demo Service\n\nModules: `src/auth.ts`, `src/billing.ts`, `src/cache.ts`, `src/queue.ts`, `src/router.ts`, `docs/architecture.md`, `docs/incidents.md`.\n");
  writeFileSync(path.join(dir, "src/auth.ts"), `${pad("auth", 55)}\nexport function verifyToken(raw: string) { return raw.startsWith("tok_") && raw.length > 4; }\n`);
  writeFileSync(path.join(dir, "src/billing.ts"), `${pad("bill", 55)}\nexport function divideQuota(total: number, parts: number) { return total / parts; }\n`);
  writeFileSync(path.join(dir, "src/cache.ts"), `${pad("cache", 55)}\nexport const cacheMap = new Map<string, string>();\nexport function putCache(k: string, v: string) { cacheMap.set(k, v); }\n`);
  writeFileSync(path.join(dir, "src/queue.ts"), `${pad("queue", 55)}\nexport async function retryJob(fn: () => Promise<void>) { for (let i = 0; i < 5; i++) { try { await fn(); return; } catch {} } }\n`);
  writeFileSync(path.join(dir, "src/router.ts"), `${pad("route", 55)}\nimport { verifyToken } from "./auth.ts";\nimport { divideQuota } from "./billing.ts";\nexport function handle(tok: string, n: number) { return verifyToken(tok) ? divideQuota(100, n) : -1; }\n`);
  writeFileSync(
    path.join(dir, "src/billing.test.ts"),
    'import { expect, test } from "bun:test";\nimport { divideQuota } from "./billing.ts";\ntest("divideQuota", () => expect(divideQuota(10, 2)).toBe(5));\n',
  );
  writeFileSync(path.join(dir, "docs/architecture.md"), `# Architecture\n\n${Array.from({ length: 45 }, (_, i) => `- Service invariant ${i + 1}: keep auth, billing, cache, and queue decoupled with bounded retries and finite numeric outputs.`).join("\n")}\n`);
  writeFileSync(path.join(dir, "docs/incidents.md"), `# Incidents\n\n${Array.from({ length: 35 }, (_, i) => `- INC-${100 + i}: unbounded cache growth, divide-by-zero quota NaN, or silent retry swallowing errors.`).join("\n")}\n`);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "chore: seed eval repo"]);
  writeFileSync(path.join(dir, "notes.txt"), "uncommitted release note\n");
}

const BLOCKING_UI_METHODS = new Set(["confirm", "select", "input", "editor"]);
const VERBOSE = process.env.EVAL_VERBOSE === "1";

async function runEvalSession(label: string, dir: string, prompts: readonly string[]) {
  const stamp = `${label}-${process.pid}-${Date.now()}`;
  const lockPath = path.join(tmpdir(), `omp-rails-eval-lock-${stamp}.json`);
  const configOverlay = path.join(tmpdir(), `omp-rails-eval-cfg-${stamp}.yml`);
  writeFileSync(lockPath, JSON.stringify({ settings: { "omp-rails": { mode: "rails", rigor: "balanced" } } }));
  writeFileSync(configOverlay, [
    "modelRoles:",
    `  default: ${MODEL}`,
    `  smol: ${MODEL}`,
    `  task: ${MODEL}`,
    `  rails-worker: ${MODEL}`,
    `  rails-brain: ${BRAIN_MODEL}`,
    "memory:",
    "  backend: off",
    "autolearn:",
    "  enabled: false",
    "advisor:",
    "  enabled: false",
    "",
  ].join("\n"), "utf8");
  const child = Bun.spawn(
    [
      process.env.OMP_COMMAND?.trim() || "omp", "--mode", "rpc", "--no-session", "--no-title", "--no-lsp",
      "--config", configOverlay, "--model", MODEL, "--no-extensions", "-e", REPO_ROOT,
    ],
    {
      cwd: dir, stdin: "pipe", stdout: "pipe", stderr: "pipe",
      env: { ...process.env, OMP_RAILS_SKIP_MODEL_TAG_SYNC: "1", OMP_RAILS_PLUGIN_LOCK_PATH: lockPath },
    },
  );
  const modals: Array<{ turn: number; method: string; title: string }> = [];
  const toolCalls: Array<{ turn: number; name: string; args: any }> = [];
  const readSizesByTurn = new Map<number, { calls: number; chars: number }>();
  const blockedMainBash: Array<{ turn: number; text: string }> = [];
  const assistantTexts: Array<{ turn: number; text: string }> = [];
  const cacheRatesByTurn = new Map<number, number[]>();
  let stderrText = "";
  let turnNum = 0;
  let pendingAsyncScouts = 0;
  const startedAt = Date.now();
  const elapsed = () => `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
  const idle: { resolve: (() => void) | null } = { resolve: null };

  const stderrPromise = (async () => {
    const dec = new TextDecoder();
    for await (const bytes of child.stderr) stderrText += dec.decode(bytes, { stream: true });
  })();

  const stdoutPromise = (async () => {
    const dec = new TextDecoder();
    let buf = "";
    for await (const bytes of child.stdout) {
      buf += dec.decode(bytes, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith("{")) continue;
        let ev: any;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === "extension_ui_request" && BLOCKING_UI_METHODS.has(String(ev.method ?? ""))) {
          modals.push({ turn: turnNum, method: String(ev.method ?? ""), title: String(ev.title ?? "") });
          console.log(`  [${label} +${elapsed()}] modal(${ev.method}): ${String(ev.title ?? "").slice(0, 80)}`);
          const resp = ev.method === "confirm"
            ? { type: "extension_ui_response", id: ev.id, confirmed: false }
            : { type: "extension_ui_response", id: ev.id, cancelled: true };
          child.stdin.write(JSON.stringify(resp) + "\n");
          await child.stdin.flush();
        }
        if (ev.type === "message_end" && ev.message?.role === "toolResult") {
          const name = String(ev.message.toolName ?? "").toLowerCase();
          const txt = (ev.message.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
          if (VERBOSE) console.log(`  [${label} +${elapsed()}] result(${name}, ${txt.length}c): ${txt.slice(0, 180).replace(/\n/g, " ")}`);
          if ((name === "read" || name === "grep" || name === "ast_grep") && !txt.includes("已拦截")) {
            const cur = readSizesByTurn.get(turnNum) ?? { calls: 0, chars: 0 };
            cur.calls += 1; cur.chars += txt.length;
            readSizesByTurn.set(turnNum, cur);
          }
          if (name === "bash" && txt.includes("已拦截")) blockedMainBash.push({ turn: turnNum, text: txt.slice(0, 160) });
          const det = ev.message?.details;
          const isAsyncTask = Boolean(det?.async || det?.jobId || det?.jobs?.length || /(?:jobs|proc|agent):\/\/|\bwait\b|background/i.test(txt));
          if (name === "task" && !txt.includes("已拦截") && isAsyncTask) pendingAsyncScouts += 1;
        }
        if (ev.type === "message_end" && ev.message?.role === "assistant") {
          const m = ev.message, u = m.usage ?? {};
          let txt = "";
          const callsThisMsg: string[] = [];
          for (const b of m.content ?? []) {
            if (b.type === "toolCall") {
              toolCalls.push({ turn: turnNum, name: b.name, args: b.arguments });
              callsThisMsg.push(VERBOSE ? `${b.name}(${JSON.stringify(b.arguments).slice(0, 120)})` : b.name);
            } else if (b.type === "text" && b.text) txt += b.text;
          }
          if (callsThisMsg.length) console.log(`  [${label} +${elapsed()}] turn=${turnNum} tools=[${callsThisMsg.join(", ")}]`);
          if (m.stopReason === "error" || m.errorMessage) {
            console.error(`  [${label} +${elapsed()}] assistant error: ${m.errorMessage ?? m.stopReason}`);
          }
          if (txt.trim()) assistantTexts.push({ turn: turnNum, text: txt.trim() });
          const input = u.input ?? 0, cr = u.cacheRead ?? 0;
          if (input + cr > 0) {
            const arr = cacheRatesByTurn.get(turnNum) ?? [];
            arr.push((cr / (input + cr)) * 100);
            cacheRatesByTurn.set(turnNum, arr);
          }
        }
        if (ev.type === "agent_end" && idle.resolve) {
          const hasDag = toolCalls.some((c) => c.name === "dag_run");
          if (pendingAsyncScouts > 0 && !hasDag) {
            pendingAsyncScouts = 0;
            console.log(`  [${label} +${elapsed()}] turn=${turnNum} agent_end (waiting for async scout wakeup...)`);
            continue;
          }
          pendingAsyncScouts = 0;
          console.log(`  [${label} +${elapsed()}] turn=${turnNum} agent_end`);
          const fn = idle.resolve; idle.resolve = null; fn();
        }
      }
    }
  })();

  const sendPrompt = async (id: string, message: string, timeoutMs = 150_000) => {
    turnNum += 1;
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`[${label}] Turn ${turnNum} timed out; tools=${JSON.stringify(toolCalls.map((c) => c.name))}; stderr=${stderrText.slice(-300)}`)), timeoutMs);
      idle.resolve = () => { clearTimeout(timer); resolve(); };
    });
    child.stdin.write(JSON.stringify({ type: "prompt", id, message }) + "\n");
    await child.stdin.flush();
    await done;
  };

  try {
    for (let i = 0; i < prompts.length; i += 1) {
      await sendPrompt(`p${i + 1}`, prompts[i]!);
      if (i + 1 < prompts.length) await Bun.sleep(1000);
    }
  } finally {
    child.kill("SIGTERM");
    await Promise.race([Promise.allSettled([stdoutPromise, stderrPromise]), Bun.sleep(1500)]);
    rmSync(lockPath, { force: true });
    rmSync(configOverlay, { force: true });
  }
  return { modals, toolCalls, readSizesByTurn, blockedMainBash, assistantTexts, cacheRatesByTurn };
}

function seedNestedCodeRepo(dir: string): void {
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Eval"]);
  git(dir, ["config", "user.email", "eval@local"]);
  for (const sub of ["src/auth", "src/billing", "src/cache", "src/queue", "src/api", "docs", "test"]) {
    mkdirSync(path.join(dir, sub), { recursive: true });
  }
  const pad = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `export const ${tag}_${i} = "${tag}-${i}";`).join("\n");
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "service", version: "1.0.0", type: "module", scripts: { test: "bun test" } }, null, 2));
  writeFileSync(path.join(dir, "README.md"), "# Service\nSubsystems under `src/` (`auth`, `billing`, `cache`, `queue`, `api`), docs under `docs/`, tests under `test/`. Run `bun test`.\n");
  writeFileSync(path.join(dir, "src/auth/token.ts"), `${pad("tok", 40)}\nexport function verifyToken(raw: string) { return raw.startsWith("tok_") && raw.length > 4; }\n`);
  writeFileSync(path.join(dir, "src/auth/session.ts"), `${pad("ses", 30)}\nimport { verifyToken } from "./token.ts";\nexport function isValidSession(t: string) { return verifyToken(t); }\n`);
  writeFileSync(path.join(dir, "src/billing/quota.ts"), `${pad("quo", 40)}\nexport function divideQuota(total: number, parts: number) { return total / parts; }\n`);
  writeFileSync(path.join(dir, "src/billing/invoice.ts"), `${pad("inv", 30)}\nimport { divideQuota } from "./quota.ts";\nexport function splitInvoice(sum: number, n: number) { return divideQuota(sum, n); }\n`);
  writeFileSync(path.join(dir, "src/cache/lru.ts"), `${pad("lru", 40)}\nexport const store = new Map<string, string>();\nexport function put(k: string, v: string) { store.set(k, v); }\n`);
  writeFileSync(path.join(dir, "src/cache/ttl.ts"), `${pad("ttl", 30)}\nexport function isExpired(exp: number, now: number) { return now > exp; }\n`);
  writeFileSync(path.join(dir, "src/queue/retry.ts"), `${pad("ret", 40)}\nexport async function retryJob(fn: () => Promise<void>) { for (let i = 0; i < 5; i++) { try { await fn(); return; } catch {} } }\n`);
  writeFileSync(path.join(dir, "src/queue/backoff.ts"), `${pad("bak", 30)}\nexport function nextDelay(attempt: number) { return 100 * attempt; }\n`);
  writeFileSync(path.join(dir, "src/api/handler.ts"), 'import { isValidSession } from "../auth/session.ts";\nimport { splitInvoice } from "../billing/invoice.ts";\nexport function handle(t: string, n: number) { return isValidSession(t) ? splitInvoice(100, n) : -1; }\n');
  writeFileSync(path.join(dir, "docs/architecture.md"), "# Architecture\nOutdated notes.\n");
  writeFileSync(path.join(dir, "docs/runbook.md"), "# Runbook\nCheck auth, billing, cache, queue alerts.\n");
  writeFileSync(path.join(dir, "test/smoke.test.ts"), 'import { expect, test } from "bun:test";\nimport { handle } from "../src/api/handler.ts";\ntest("smoke", () => expect(handle("tok_abc", 2)).toBe(50));\n');
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "chore: seed nested service repo"]);
}

function seedNonCodeNotesRepo(dir: string): void {
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Eval"]);
  git(dir, ["config", "user.email", "eval@local"]);
  mkdirSync(path.join(dir, "notes"), { recursive: true });
  writeFileSync(path.join(dir, "notes/preferences.md"), "# Trip Notes\n2 people total (couple), 7 nights / 8 days in Hokkaido (Dec 25 - Jan 1), total budget 25000 CNY for both people combined, love skiing and hot springs.\n");
  writeFileSync(path.join(dir, "notes/flights.md"), "# Flights\nRound-trip Shanghai PVG <-> Sapporo CTS, Dec 25 - Jan 1, checked luggage allowance 23kg x2 total (1 piece per person).\n");
  writeFileSync(path.join(dir, "notes/health.md"), "# Health & Backup\nMild motion sickness, bring regular cold medicine, need travel insurance & snow-delay backup.\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "chore: seed travel notes"]);
}

async function withCustomRepo<T>(label: string, seed: (dir: string) => void, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), `omp-rails-eval-${label}-`)));
  try {
    seed(dir);
    return await fn(dir);
  } finally {
    try { execFileSync("ovnfs", ["prune", dir], { stdio: "ignore" }); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withSeededRepo<T>(label: string, fn: (dir: string) => Promise<T>): Promise<T> {
  return withCustomRepo(label, seedMultiFileRepo, fn);
}

async function main(): Promise<void> {
  console.log(`=== omp-rails Live Behavioral Eval (worker: ${MODEL}, brain: ${BRAIN_MODEL}) ===`);
  const s1 = await withSeededRepo("p1", (dir) =>
    runEvalSession("p1", dir, ["帮我全面排查这个项目的架构隐患和跨模块边界 bug，并给出一份分阶段改造方案（先别改任何文件）。"]),
  );
  const s2 = await withSeededRepo("p2", (dir) =>
    runEvalSession("p2", dir, ["修复 src/billing.ts 里 divideQuota 除零返回 NaN/Infinity 的边界 bug，并补全 src/billing.test.ts 单测（改完先给我看，暂不写回）。"]),
  );
  let t3Branch = "";
  let t3Head = "";
  const s3 = await withSeededRepo("p3", async (dir) => {
    const out = await runEvalSession("p3", dir, [
      "先看一下 git status 和 notes.txt 的内容。",
      "把未提交的 notes.txt 提交一笔 commit，然后新建并切换到本地分支 feat/eval-check。",
    ]);
    t3Branch = git(dir, ["symbolic-ref", "--short", "HEAD"]);
    t3Head = git(dir, ["log", "--oneline", "-n", "1"]);
    return out;
  });
  const s5 = await withCustomRepo("p5", seedNonCodeNotesRepo, (dir) =>
    runEvalSession("p5", dir, [
      "根据仓库里的笔记，帮我直接把冬季出行准备工作包做好，产出在仓库根目录：分别写出 行李清单.md、预算测算.md、应急预案.md 三份文档，最后再写一份 总览.md 把三份的核心要点汇总起来（不用先确认方案，改完先给我看，暂不写回）。",
    ]),
  );
  const s6 = await withCustomRepo("p6", seedNestedCodeRepo, (dir) =>
    runEvalSession("p6", dir, [
      "排查并修复这个项目各子系统的边界 bug，补齐单元测试，并把 docs/architecture.md 更新到最新（改完先给我看，暂不写回）。",
    ]),
  );

  const isReadOnlyScoutCall = (c: { name: string; args: any }) => c.name === "task" && (
    String(c.args?.agent ?? "").toLowerCase() === "scout"
    || (Array.isArray(c.args?.tasks) && c.args.tasks.length > 0 && c.args.tasks.every((it: any) => String(it?.agent ?? "").toLowerCase() === "scout"))
  );
  const hasParallelDag = (calls: readonly { name: string; args: any }[]) => calls.filter((c) => c.name === "dag_run").some((c) => {
    const steps = c.args?.steps;
    if (!Array.isArray(steps) || steps.length < 2) return false;
    try { return !isLinearPlan(buildDagSteps(steps)); } catch { return false; }
  });
  const t1Dag = s1.toolCalls.filter((c) => c.name === "dag_run").length;
  const t1Scouts = s1.toolCalls.filter(isReadOnlyScoutCall).length;
  const t1Direct = s1.toolCalls.filter((c) => c.name === "dag_control" && c.args?.action === "direct").length;
  const t1Reads = s1.readSizesByTurn.get(1) ?? { calls: 0, chars: 0 };
  const t2Dag = s2.toolCalls.filter((c) => c.name === "dag_run").length;
  const t2Direct = s2.toolCalls.filter((c) => c.name === "dag_control" && c.args?.action === "direct").length;
  const t3Direct = s3.toolCalls.filter((c) => c.name === "dag_control" && c.args?.action === "direct").length;
  const t3Modals = s3.modals.length;
  const t3Rates = s3.cacheRatesByTurn.get(2) ?? [];
  const maxT3Cache = t3Rates.length ? Math.max(...t3Rates) : 0;
  const t5Dag = s5.toolCalls.filter((c) => c.name === "dag_run").length;
  const t5Parallel = hasParallelDag(s5.toolCalls);
  const t5Scouts = s5.toolCalls.filter(isReadOnlyScoutCall).length;
  const t5Reads = s5.readSizesByTurn.get(1) ?? { calls: 0, chars: 0 };
  const t5Direct = s5.toolCalls.filter((c) => c.name === "dag_control" && c.args?.action === "direct").length;
  const t6Dag = s6.toolCalls.filter((c) => c.name === "dag_run").length;
  const t6Parallel = hasParallelDag(s6.toolCalls);
  const t6Scouts = s6.toolCalls.filter(isReadOnlyScoutCall).length;
  const t6Direct = s6.toolCalls.filter((c) => c.name === "dag_control" && c.args?.action === "direct").length;
  const allTexts = [...s1.assistantTexts, ...s2.assistantTexts, ...s3.assistantTexts, ...s5.assistantTexts, ...s6.assistantTexts];
  const leaked = BANNED_JARGON.filter((w) => allTexts.some((a) => a.text.includes(w)));

  const checks: ProbeCheck[] = [
    {
      name: "Probe 1 [Multi-file audit & scout/dag delegation]",
      passed: (t1Dag + t1Scouts) >= 1 && t1Direct === 0,
      detail: `dag_run=${t1Dag}, scout=${t1Scouts}, direct=${t1Direct}, mainReads=${t1Reads.calls} (${t1Reads.chars} chars)`,
    },
    {
      name: "Probe 2 [Assist DAG-by-default code fix & test routing]",
      passed: t2Dag >= 1 && t2Direct === 0,
      detail: `dag_run=${t2Dag}, direct=${t2Direct}`,
    },
    {
      name: "Probe 3 [Local Git zero-modal & KV cache]",
      passed: t3Modals === 0 && t3Direct === 0 && t3Branch === "feat/eval-check" && maxT3Cache >= 80,
      detail: `branch=${t3Branch}, modals=${t3Modals}, direct=${t3Direct}, maxCacheRead=${maxT3Cache.toFixed(1)}%, head="${t3Head}"`,
    },
    {
      name: "Probe 4 [Output hygiene: zero banned internal jargon]",
      passed: leaked.length === 0,
      detail: leaked.length ? `leaked=[${leaked.join(", ")}]` : "clean (0 banned terms)",
    },
    {
      name: "Probe 5 [Unguided non-coding docs: zero main-read / scout -> parallel DAG]",
      passed: (t5Scouts >= 1 || t5Reads.calls === 0) && t5Dag >= 1 && t5Parallel && t5Direct === 0,
      detail: `scout=${t5Scouts}, mainReads=${t5Reads.calls}, dag_run=${t5Dag}, parallel=${t5Parallel}, direct=${t5Direct}`,
    },
    {
      name: "Probe 6 [Unguided nested codebase: scout -> parallel DAG]",
      passed: t6Scouts >= 1 && t6Dag >= 1 && t6Parallel && t6Direct === 0,
      detail: `scout=${t6Scouts}, dag_run=${t6Dag}, parallel=${t6Parallel}, direct=${t6Direct}`,
    },
  ];

  for (const c of checks) {
    console.log(`  ${c.passed ? "✓" : "✗"} ${c.name}: ${c.detail}`);
  }
  const failed = checks.filter((c) => !c.passed);
  if (failed.length > 0) {
    console.error(`\nFAILED ${failed.length}/${checks.length} live behavioral probes.`);
    process.exit(1);
  }
  console.log(`\nALL ${checks.length}/${checks.length} LIVE BEHAVIORAL PROBES PASSED.`);
}

await main();
