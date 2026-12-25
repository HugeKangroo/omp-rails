import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HOST_PROMPT_ANCHOR_IDS, inspectHostPromptAnchors } from "../src/host/playbook.ts";

interface ApiSpec {
  path: string;
  expected: "function" | "object" | "string";
  required: boolean;
  usedBy: string;
}

interface BundledAgentEntry {
  readOnly: boolean;
  tools: string[];
}

interface HostSnapshot {
  ompVersion: string;
  apiTypes: Record<string, string>;
  piExports: string[];
  nativeTools: string[];
  readOnlyMap: Record<string, boolean | null>;
  bundledAgents: Record<string, BundledAgentEntry>;
  criticalBlocks: string[];
  promptHeadings: string[];
  promptConflictLines: string[];
  normalizedPromptHash: string;
  matchedAnchors: string[];
}

const BASELINE_PATH = path.resolve(import.meta.dir, "omp-host-baseline.json");
const HARNESS_TOOLS = new Set(["dag_run", "dag_control", "dag_apply", "project_audit"]);
const KEY_TOOL_PROBES = [
  "read", "glob", "grep", "find", "ast_grep", "web_search", "ask", "todo", "wait", "learn",
  "bash", "edit", "write", "task", "memory_edit", "retain", "recall", "reflect", "report_issue", "manage_skill",
];

const API_CONTRACT: readonly ApiSpec[] = [
  { path: "pi.registerTool", expected: "function", required: true, usedBy: "src/host/tools.ts" },
  { path: "pi.registerCommand", expected: "function", required: true, usedBy: "src/host/status-ui.ts" },
  { path: "pi.on", expected: "function", required: true, usedBy: "src/entry.ts" },
  { path: "pi.getActiveTools", expected: "function", required: true, usedBy: "src/entry.ts" },
  { path: "pi.setActiveTools", expected: "function", required: true, usedBy: "src/entry.ts" },
  { path: "pi.getAllTools", expected: "function", required: false, usedBy: "src/core/tool-observation.ts" },
  { path: "pi.sendMessage", expected: "function", required: true, usedBy: "src/host/status-ui.ts" },
  { path: "pi.getThinkingLevel", expected: "function", required: false, usedBy: "src/runner/step-executor.ts" },
  { path: "pi.typebox", expected: "object", required: false, usedBy: "src/host/tools.ts" },
  { path: "pi.arktype.withJsonSchema", expected: "function", required: false, usedBy: "src/host/tools.ts" },
  { path: "pi.pi.createAgentSession", expected: "function", required: true, usedBy: "src/runner/step-executor.ts" },
  { path: "pi.pi.createSubagentSettings", expected: "function", required: true, usedBy: "src/runner/step-executor.ts" },
  { path: "pi.pi.MEMORY_OFF_SETTINGS", expected: "object", required: false, usedBy: "src/runner/step-executor.ts" },
  { path: "pi.pi.subagentLspWritethroughSettings", expected: "function", required: false, usedBy: "src/runner/step-executor.ts" },
  { path: "pi.pi.discoverAgents", expected: "function", required: true, usedBy: "src/runner/step-executor.ts" },
  { path: "pi.pi.isReadOnlyAgent", expected: "function", required: true, usedBy: "src/core/settings.ts" },
  { path: "pi.pi.READ_ONLY_TOOL_NAMES", expected: "object", required: false, usedBy: "src/core/settings.ts" },
  { path: "pi.pi.SPECIAL_TOOL_NAMES", expected: "object", required: false, usedBy: "src/core/settings.ts" },
  { path: "pi.pi.HIDDEN_TOOLS", expected: "object", required: false, usedBy: "src/core/settings.ts" },
  { path: "pi.pi.finalizeSubprocessOutput", expected: "function", required: true, usedBy: "src/runner/agent-method.ts" },
  { path: "pi.pi.filterSkillsByAllowlist", expected: "function", required: true, usedBy: "src/runner/agent-method.ts" },
  { path: "pi.pi.buildSkillPromptMessage", expected: "function", required: true, usedBy: "src/runner/agent-method.ts" },
  { path: "pi.pi.SKILL_PROMPT_MESSAGE_TYPE", expected: "string", required: true, usedBy: "src/runner/agent-method.ts" },
  { path: "pi.pi.SessionManager.inMemory", expected: "function", required: false, usedBy: "src/runner/step-executor.ts" },
  { path: "pi.pi.settings", expected: "object", required: false, usedBy: "src/runner/step-executor.ts, src/runner/blind-review.ts" },
  { path: "ctx.startAgent", expected: "function", required: true, usedBy: "src/host/subagent-bridge.ts" },
  { path: "ctx.ui.confirm", expected: "function", required: true, usedBy: "src/host/approval.ts" },
  { path: "ctx.ui.select", expected: "function", required: true, usedBy: "src/host/approval.ts" },
  { path: "ctx.ui.notify", expected: "function", required: true, usedBy: "src/host/status-ui.ts" },
  { path: "ctx.ui.setStatus", expected: "function", required: true, usedBy: "src/host/status-ui.ts" },
  { path: "ctx.sessionManager.getSessionFile", expected: "function", required: true, usedBy: "src/entry.ts" },
  { path: "ctx.sessionManager.getSessionId", expected: "function", required: true, usedBy: "src/entry.ts" },
  { path: "ctx.getContextUsage", expected: "function", required: false, usedBy: "src/core/context-economy.ts" },
  { path: "ctx.modelRegistry", expected: "object", required: false, usedBy: "src/core/settings.ts, src/runner/step-executor.ts" },
];

function parseArgs(argv: readonly string[]) {
  let binary = process.env.OMP_COMMAND?.trim() || "omp";
  let update = false;
  let strict = false;
  let showNotes = false;
  let jsonOut = "";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--update") update = true;
    else if (a === "--strict") strict = true;
    else if (a === "--notes") showNotes = true;
    else if (a === "--binary" && argv[i + 1]) binary = argv[++i]!;
    else if (a === "--json" && argv[i + 1]) jsonOut = argv[++i]!;
  }
  return { binary, update, strict, showNotes, jsonOut };
}

function getOmpVersion(binary: string): string {
  const res = spawnSync(binary, ["--version"], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(`Failed to execute ${binary} --version: ${res.stderr || res.error?.message}`);
  return (res.stdout || res.stderr || "").trim().split(/\r?\n/)[0]?.trim() || "unknown";
}

function normalizeHostPrompt(rawPrompt: unknown): {
  criticalBlocks: string[];
  promptHeadings: string[];
  promptConflictLines: string[];
  normalizedPromptHash: string;
} {
  const parts = Array.isArray(rawPrompt)
    ? rawPrompt.filter((p): p is string => typeof p === "string")
    : (typeof rawPrompt === "string" ? [rawPrompt] : []);
  const joined = parts
    .filter((p) => !p.includes("<omp-rails-playbook>") && !p.includes("<memories>"))
    .join("\n\n")
    .replace(/<omp-rails-playbook>[\s\S]*?<\/omp-rails-playbook>/g, "")
    .replace(/<memories>[\s\S]*?<\/memories>/g, "")
    .replace(/<skills>[\s\S]*?<\/skills>/g, "<skills>(redacted)</skills>")
    .replace(/<workstation>[\s\S]*?<\/workstation>/g, "<workstation>(redacted)</workstation>")
    .replace(/<project-context>[\s\S]*?<\/project-context>/g, "<project-context>(redacted)</project-context>")
    .replace(/\/Users\/[^\s"'`)]+/g, "<HOME>")
    .replace(/\/home\/[^\s"'`)]+/g, "<HOME>")
    .replace(/\/root\/[^\s"'`)]+/g, "<HOME>")
    .replace(/\/private\/var\/[^\s"'`)]+/g, "<TMP>")
    .replace(/\/var\/folders\/[^\s"'`)]+/g, "<TMP>")
    .replace(/\/tmp\/[^\s"'`)]+/g, "<TMP>")
    .replace(/Today:\s*\d{4}-\d{2}-\d{2}/g, "Today: <DATE>");

  const criticalBlocks: string[] = [];
  for (const m of joined.matchAll(/<critical>([\s\S]*?)<\/critical>/gi)) {
    const body = m[1]!.trim().replace(/[ \t]+/g, " ");
    if (body) criticalBlocks.push(body);
  }
  const lines = joined.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const promptHeadings = [...new Set(lines.filter((l) => /^#{1,2}\s+/.test(l)))];
  const promptConflictLines = [...new Set(lines.filter((l) =>
    !/^#{1,3}\s+/.test(l)
    && /\b(MUST default to|do not ask for confirmation|NEVER ask for|Question or investigation|completion only stopping|Before yielding, MUST verify|Ask before destructive)\b/i.test(l),
  ))];
  const normalizedPromptHash = createHash("sha256").update(joined.trim()).digest("hex").slice(0, 16);
  return { criticalBlocks, promptHeadings, promptConflictLines, normalizedPromptHash };
}

async function probeHost(binary: string): Promise<HostSnapshot> {
  const ompVersion = getOmpVersion(binary);
  const tmpRoot = mkdtempSync(path.join(tmpdir(), "rails-omp-compat-"));
  const extPath = path.join(tmpRoot, "compat-probe.ts");
  const promptOutPath = path.join(tmpRoot, "captured-prompt.json");
  const contractPaths = API_CONTRACT.map((c) => c.path);

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      const body = [
        `data: ${JSON.stringify({ id: "cmpl-compat", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}`,
        `data: ${JSON.stringify({ id: "cmpl-compat", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
        "data: [DONE]",
        "",
      ].join("\n\n");
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });

  writeFileSync(extPath, `
import { writeFileSync } from "node:fs";
const PATHS = ${JSON.stringify(contractPaths)};
const KEY_TOOLS = ${JSON.stringify(KEY_TOOL_PROBES)};
const HARNESS = new Set(${JSON.stringify([...HARNESS_TOOLS])});
const PROMPT_OUT = ${JSON.stringify(promptOutPath)};
function typeAt(root: any, dotted: string): string {
  let cur = root;
  for (const seg of dotted.split(".")) {
    if (cur == null) return "undefined";
    cur = cur[seg];
  }
  return cur === null ? "null" : typeof cur;
}
export default function(pi: any) {
  let emitted = false;
  let capturedPrompt = false;
  pi.on("session_start", async (_ev: any, ctx: any) => {
    if (emitted) return;
    emitted = true;
    const apiTypes: Record<string, string> = {};
    for (const p of PATHS) apiTypes[p] = typeAt({ pi, ctx }, p);
    const piExports = pi?.pi && typeof pi.pi === "object" ? Object.keys(pi.pi).sort() : [];
    const allRaw = typeof pi.getAllTools === "function" ? pi.getAllTools() : [];
    const allNames = (Array.isArray(allRaw) ? allRaw : [])
      .map((t: any) => (typeof t === "string" ? t : t?.name))
      .filter((n: any): n is string => typeof n === "string" && !HARNESS.has(n));
    const activeNames = (typeof pi.getActiveTools === "function" ? pi.getActiveTools() : [])
      .filter((n: any): n is string => typeof n === "string" && !HARNESS.has(n));
    const nativeTools = [...new Set([...allNames, ...activeNames])].sort();
    const roNames = [...new Set([...nativeTools, ...KEY_TOOLS])].sort();
    const readOnlyMap: Record<string, boolean | null> = {};
    for (const n of roNames) {
      if (typeof pi?.pi?.isReadOnlyAgent === "function") {
        try { readOnlyMap[n] = Boolean(pi.pi.isReadOnlyAgent({ tools: [n] })); }
        catch { readOnlyMap[n] = null; }
      } else readOnlyMap[n] = null;
    }
    const bundledAgents: Record<string, { readOnly: boolean; tools: string[] }> = {};
    try {
      const rawAgents = typeof pi?.pi?.BUNDLED_AGENTS === "function"
        ? pi.pi.BUNDLED_AGENTS()
        : (Array.isArray(pi?.pi?.BUNDLED_AGENTS) ? pi.pi.BUNDLED_AGENTS : (typeof pi?.pi?.discoverAgents === "function" ? (await pi.pi.discoverAgents(ctx.cwd))?.agents : []));
      for (const a of (Array.isArray(rawAgents) ? rawAgents : [])) {
        if (a?.source && a.source !== "bundled") continue;
        const name = typeof a?.name === "string" ? a.name.trim() : "";
        if (!name) continue;
        const tools = Array.isArray(a?.tools) ? [...a.tools].map(String).sort() : [];
        let readOnly = false;
        try { readOnly = Boolean(pi?.pi?.isReadOnlyAgent?.(a)); } catch {}
        bundledAgents[name] = { readOnly, tools };
      }
    } catch {}
    console.error("OMP_COMPAT_PROBE=" + JSON.stringify({ apiTypes, piExports, nativeTools, readOnlyMap, bundledAgents }));
  });
  pi.on("before_agent_start", (ev: any) => {
    if (capturedPrompt) return;
    capturedPrompt = true;
    writeFileSync(PROMPT_OUT, JSON.stringify(ev?.systemPrompt ?? ""), "utf8");
    console.error("OMP_COMPAT_PROMPT=ok");
  });
}
`, "utf8");

  const agentDir = path.join(tmpRoot, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(path.join(agentDir, "models.yml"), [
    "providers:",
    "  compat-probe:",
    `    baseUrl: http://127.0.0.1:${server.port}/v1`,
    "    api: openai-completions",
    "    apiKey: stub",
    "    models:",
    "      - id: probe-model",
    "        name: Probe Model",
    "",
  ].join("\n"), "utf8");
  writeFileSync(path.join(agentDir, "config.yml"), [
    "modelRoles:",
    "  default: compat-probe/probe-model",
    "astGrep:",
    "  enabled: true",
    "autolearn:",
    "  enabled: true",
    "memory:",
    "  backend: mnemopi",
    "browser:",
    "  enabled: true",
    "  relay: true",
    "",
  ].join("\n"), "utf8");
  const lockPath = path.join(tmpRoot, "omp-plugins.lock.json");
  writeFileSync(lockPath, JSON.stringify({ settings: { "omp-rails": { mode: "off" } } }), "utf8");
  const stubBinDir = path.join(tmpRoot, "bin");
  mkdirSync(stubBinDir, { recursive: true });
  const stubOvnfs = path.join(stubBinDir, "ovnfs");
  writeFileSync(stubOvnfs, "#!/bin/sh\necho \"ovnfs 0.1.0\"\n", "utf8");
  chmodSync(stubOvnfs, 0o755);
  const effectivePath = `${process.env.PATH ?? "/usr/bin:/bin"}:${stubBinDir}`;
  try {
    const proc = spawn(binary, ["--mode", "rpc", "--cwd", tmpRoot, "--no-session", "--model", "compat-probe/probe-model", "-e", extPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PATH: effectivePath, PI_CODING_AGENT_DIR: agentDir, OMP_CODING_AGENT_DIR: agentDir, OMP_RAILS_PLUGIN_LOCK_PATH: lockPath },
    });
    let stderr = "";
    type ProbePayload = {
      apiTypes: Record<string, string>;
      piExports: string[];
      nativeTools: string[];
      readOnlyMap: Record<string, boolean | null>;
      bundledAgents: Record<string, BundledAgentEntry>;
    };
    const { probeData, systemPrompt } = await new Promise<{ probeData: ProbePayload; systemPrompt: unknown }>((resolve, reject) => {
      let capturedProbe: ProbePayload | null = null;
      let capturedPrompt: unknown = null;
      const timer = setTimeout(() => { proc.kill(); reject(new Error(`Timed out probing ${binary} (20s); stderr=${stderr.slice(-400)}`)); }, 20_000);
      const tryFinish = () => {
        if (capturedProbe && capturedPrompt !== null) {
          clearTimeout(timer);
          proc.kill();
          resolve({ probeData: capturedProbe, systemPrompt: capturedPrompt });
        }
      };
      proc.stderr.on("data", (d) => {
        stderr += d.toString();
        for (const line of stderr.split("\n")) {
          const idx = line.indexOf("OMP_COMPAT_PROBE=");
          if (idx >= 0 && !capturedProbe) {
            try { capturedProbe = JSON.parse(line.slice(idx + "OMP_COMPAT_PROBE=".length)); } catch {}
          }
          if (line.includes("OMP_COMPAT_PROMPT=ok") && capturedPrompt === null && existsSync(promptOutPath)) {
            try { capturedPrompt = JSON.parse(readFileSync(promptOutPath, "utf8")); } catch {}
          }
        }
        tryFinish();
      });
      proc.stdout.on("data", () => undefined);
      proc.stdin.write(JSON.stringify({ id: "compat-prompt", type: "prompt", message: "ping" }) + "\n");
    });

    const promptInfo = normalizeHostPrompt(systemPrompt);
    const anchorCheck = inspectHostPromptAnchors(systemPrompt);
    return { ompVersion, ...probeData, ...promptInfo, matchedAnchors: anchorCheck.matched };
  } finally {
    server.stop(true);
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function diffLists(label: string, prev: readonly string[], curr: readonly string[]): string[] {
  const prevSet = new Set(prev), currSet = new Set(curr);
  const added = curr.filter((x) => !prevSet.has(x));
  const removed = prev.filter((x) => !currSet.has(x));
  const out: string[] = [];
  if (added.length) out.push(`  + ${label} added (${added.length}): ${added.join(", ")}`);
  if (removed.length) out.push(`  - ${label} removed (${removed.length}): ${removed.join(", ")}`);
  return out;
}

function diffBundledAgents(prev: Record<string, BundledAgentEntry> | undefined, curr: Record<string, BundledAgentEntry>): string[] {
  const out: string[] = [];
  const base = prev ?? {};
  const names = [...new Set([...Object.keys(base), ...Object.keys(curr)])].sort();
  for (const name of names) {
    const a = base[name], b = curr[name];
    if (!a && b) out.push(`  + Bundled agent added: ${name} (readOnly=${b.readOnly}, tools=[${b.tools.join(", ")}])`);
    else if (a && !b) out.push(`  - Bundled agent removed: ${name}`);
    else if (a && b && (a.readOnly !== b.readOnly || a.tools.join(",") !== b.tools.join(","))) {
      out.push(`  ~ Bundled agent changed: ${name} (readOnly ${a.readOnly}->${b.readOnly}; tools [${a.tools.join(", ")}] -> [${b.tools.join(", ")}])`);
    }
  }
  return out;
}

function fetchUpstreamNotes(fromVer: string, toVer: string): void {
  const clean = (v: string) => v.replace(/^omp\//i, "").replace(/^v/i, "");
  const a = clean(fromVer), b = clean(toVer);
  if (!a || !b || a === b) return;
  const res = spawnSync("gh", ["api", `repos/can1357/oh-my-pi/compare/v${a}...v${b}`, "--jq", ".commits[].commit.message | split(\"\\n\")[0]"], { encoding: "utf8" });
  if (res.status !== 0 || !res.stdout.trim()) {
    console.log(`\nUpstream notes (${a}..${b}): unavailable via gh api (${res.stderr?.trim() || "no data"}).`);
    return;
  }
  const relevantRe = /(extension|subagent|createAgentSession|isReadOnlyAgent|discoverAgents|system.?prompt|critical|startAgent|\bwait\b|\bask\b|skill|tool|rpc|plugin|settings|loop.?guard|ovnfs|iso)/i;
  const subjects = res.stdout.trim().split("\n").map((l) => l.trim()).filter((l) => l && !/^Merge\b/i.test(l));
  const matched = subjects.filter((s) => relevantRe.test(s));
  console.log(`\n=== Upstream OMP commits (v${a}..v${b}): ${matched.length} relevant / ${subjects.length} total ===`);
  for (const m of matched.slice(0, 25)) console.log(`  * ${m}`);
}

const opts = parseArgs(process.argv.slice(2));
const current = await probeHost(opts.binary);

console.log(`=== OMP Host Compatibility Check (${current.ompVersion}) ===`);

const contractFailures: string[] = [];
const optionalMissing: string[] = [];
for (const spec of API_CONTRACT) {
  const got = current.apiTypes[spec.path] ?? "undefined";
  if (got !== spec.expected) {
    const msg = `${spec.path}: expected ${spec.expected}, got ${got} (used by ${spec.usedBy})`;
    if (spec.required) contractFailures.push(msg);
    else optionalMissing.push(msg);
  }
}

const requiredTotal = API_CONTRACT.filter((c) => c.required).length;
console.log(`Required host APIs: ${requiredTotal - contractFailures.length}/${requiredTotal} OK`);
const missingAnchors = HOST_PROMPT_ANCHOR_IDS.filter((id) => !current.matchedAnchors.includes(id));
console.log(`Host prompt reconcile anchors: ${HOST_PROMPT_ANCHOR_IDS.length - missingAnchors.length}/${HOST_PROMPT_ANCHOR_IDS.length} OK`);
console.log(`pi.pi exports: ${current.piExports.length} · Bundled agents: ${Object.keys(current.bundledAgents).sort().join(", ") || "(none)"}`);
if (missingAnchors.length) console.error(`  ! Missing prompt reconcile anchors: ${missingAnchors.join(", ")}`);
if (optionalMissing.length) {
  console.log(`Optional host APIs absent (${optionalMissing.length}):`);
  for (const m of optionalMissing) console.log(`  ~ ${m}`);
}

if (opts.update || !existsSync(BASELINE_PATH)) {
  if (contractFailures.length) {
    console.error("\nCRITICAL: Missing or broken required OMP host APIs:");
    for (const f of contractFailures) console.error(`  ✗ ${f}`);
    process.exit(1);
  }
  writeFileSync(BASELINE_PATH, JSON.stringify(current, null, 2) + "\n", "utf8");
  console.log(`Baseline updated: ${path.relative(process.cwd(), BASELINE_PATH)} (${current.ompVersion})`);
  console.log(`Native tools (${current.nativeTools.length}), pi.pi exports (${current.piExports.length}), bundled agents (${Object.keys(current.bundledAgents).length}), critical blocks (${current.criticalBlocks.length}), prompt hash (${current.normalizedPromptHash}).`);
  process.exit(0);
}

const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as HostSnapshot;
const drifts: string[] = [];

if (baseline.ompVersion !== current.ompVersion) drifts.push(`Version changed: ${baseline.ompVersion} -> ${current.ompVersion}`);
for (const spec of API_CONTRACT) {
  const prev = baseline.apiTypes[spec.path] ?? "undefined";
  const curr = current.apiTypes[spec.path] ?? "undefined";
  if (prev !== curr) drifts.push(`API type changed: ${spec.path} (${prev} -> ${curr})`);
}
drifts.push(...diffLists("pi.pi exports", baseline.piExports ?? [], current.piExports));
drifts.push(...diffLists("Native tools", baseline.nativeTools, current.nativeTools));
drifts.push(...diffBundledAgents(baseline.bundledAgents, current.bundledAgents));

const allRoTools = [...new Set([...Object.keys(baseline.readOnlyMap), ...Object.keys(current.readOnlyMap)])].sort();
for (const t of allRoTools) {
  const prev = baseline.readOnlyMap[t];
  const curr = current.readOnlyMap[t];
  if (prev !== curr) drifts.push(`isReadOnlyAgent(${t}) changed: ${String(prev)} -> ${String(curr)}`);
}

if (missingAnchors.length) drifts.push(`Host prompt reconcile anchors missing (${missingAnchors.join(", ")})`);

let nonStructuralPromptNote: string | null = null;
if (baseline.normalizedPromptHash !== current.normalizedPromptHash) {
  const promptDiffs: string[] = [];
  promptDiffs.push(...diffLists("Prompt headings", baseline.promptHeadings, current.promptHeadings));
  promptDiffs.push(...diffLists("Conflict-sensitive lines", baseline.promptConflictLines, current.promptConflictLines));
  const prevCrit = new Set(baseline.criticalBlocks), currCrit = new Set(current.criticalBlocks);
  for (const b of current.criticalBlocks) if (!prevCrit.has(b)) promptDiffs.push(`  + <critical> added/changed:\n      ${b.replace(/\n/g, "\n      ")}`);
  for (const b of baseline.criticalBlocks) if (!currCrit.has(b)) promptDiffs.push(`  - <critical> removed/changed:\n      ${b.replace(/\n/g, "\n      ")}`);
  if (promptDiffs.length || missingAnchors.length) {
    drifts.push(`Full systemPrompt changed (hash ${baseline.normalizedPromptHash} -> ${current.normalizedPromptHash})`);
    drifts.push(...promptDiffs);
  } else {
    nonStructuralPromptNote = `Note: non-structural prompt text hash differs (${baseline.normalizedPromptHash} -> ${current.normalizedPromptHash}); headings, conflict lines, <critical> blocks, and 7/7 anchors match.`;
  }
}

if (opts.jsonOut) {
  writeFileSync(opts.jsonOut, JSON.stringify({
    ompVersion: current.ompVersion,
    baselineVersion: baseline.ompVersion,
    requiredApisOk: requiredTotal - contractFailures.length,
    requiredApisTotal: requiredTotal,
    contractFailures,
    optionalMissing,
    matchedAnchors: current.matchedAnchors,
    missingAnchors,
    totalAnchors: HOST_PROMPT_ANCHOR_IDS.length,
    drifts,
  }, null, 2) + "\n", "utf8");
}

if (contractFailures.length) {
  console.error("\nCRITICAL: Missing or broken required OMP host APIs:");
  for (const f of contractFailures) console.error(`  ✗ ${f}`);
  process.exit(1);
}

if (drifts.length === 0) {
  if (nonStructuralPromptNote) console.log(nonStructuralPromptNote);
  console.log(`Zero drift vs baseline (${baseline.ompVersion}). All host APIs, pi.pi exports, bundled agents, tool classifications, and 7/7 prompt anchors match.`);
  process.exit(0);
}

console.log(`\nDrift detected vs baseline (${baseline.ompVersion}):`);
for (const d of drifts) console.log(d);
if (opts.showNotes && baseline.ompVersion !== current.ompVersion) fetchUpstreamNotes(baseline.ompVersion, current.ompVersion);
console.log(`\nNext steps:`);
console.log(`  1. Run full E2E against this binary: OMP_COMMAND=${JSON.stringify(opts.binary)} bun run check:e2e`);
console.log(`  2. After reviewing/adapting to any drift, refresh baseline: bun run check:omp -- --binary ${JSON.stringify(opts.binary)} --update`);

if (opts.strict) process.exit(1);
