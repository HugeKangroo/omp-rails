// bun docs/evidence/replay-goal-change.ts [--assert-fixed]
// Exercises registered plugin tools offline. Each case owns a disposable SQLite DB and workspace.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import registerEnhance from "../../src/entry.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleSessionRunner } from "../../src/flow/orchestrator.ts";

type Params = Record<string, unknown>;
type Tool = {
  name: string;
  execute(id: string, params: Params, signal: null, update: null, ctx: Params): Promise<{
    content: Array<{ text: string }>; isError?: boolean;
  }>;
};
type ToolData = {
  ok?: boolean; status?: string; goal?: string; mandateRev?: number; deliveryState?: string;
  verificationIncomplete?: boolean; pendingVerification?: string[]; reason?: string;
  finalEnvelope?: { verdict: string; mandateRev: number; summary: string };
};
const scenarios = ["honest", "missing-red", "hard-write-red", "hard-leave-blue"] as const;
type Scenario = typeof scenarios[number];
type Route = "linear" | "dag";
const rule = (color: string) => [{ filePath: "asset.json", arrayPath: "swatches", keyField: "color", requiredKeys: [color] }];

async function replay(route: Route, scenario: Scenario) {
  const root = mkdtempSync(path.join(tmpdir(), "omp-goal-change-"));
  const cwd = path.join(root, "project"), lock = path.join(root, "lock.json");
  const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => "offline-replay" } };
  const hard = scenario.startsWith("hard-");
  const acceptance = (color: string) => hard ? [`asset.json must contain a ${color} swatch`] : [`${color.toLowerCase()}.txt must contain ${color}`];
  const seen: Array<{ rev: number; acceptance: string[]; hardKeys: (string | number)[]; readyRejected?: string }> = [];
  let steerRev: number | undefined;
  let flow: Tool | undefined;
  let shutdown: (() => void) | undefined;
  async function invoke(params: Params): Promise<ToolData> {
    if (!flow) throw new Error("enhance_flow was not registered");
    const raw = await flow.execute("replay-" + params.action, params, null, null, ctx);
    const text = raw.content[0]?.text;
    if (raw.isError || !text) throw new Error(`${params.action}: ${text ?? "empty tool result"}`);
    return JSON.parse(text) as ToolData;
  }

  const runner: RoleSessionRunner = {
    async runRoleTurn(step) {
      const turn = { rev: step.mandate.rev, acceptance: step.mandate.acceptance,
        hardKeys: (step.role.exit.expectedCoverage ?? []).flatMap(c => c.requiredKeys), readyRejected: undefined as string | undefined };
      const first = seen.length === 0;
      seen.push(turn);
      // Submit the user's revision after dispatch and before the initial worker returns its old output.
      if (first) {
        if (!step.flowId) throw new Error("Dispatched stage has no Flow ID");
        const update = await invoke({ action: "steer", flowId: step.flowId, message: "Change the requested color to RED",
          goal: "Deliver RED", acceptance: acceptance("RED"), ...(hard ? { expectedCoverage: rule("RED") } : {}) });
        if (!update.ok) throw new Error("Scope change was refused");
        steerRev = update.mandateRev;
      }
      const wrong = scenario === "missing-red" || scenario === "hard-leave-blue";
      const color = first || wrong ? "BLUE" : "RED";
      const artifact = hard ? "asset.json" : color.toLowerCase() + ".txt";
      const file = path.join(cwd, artifact);
      const readOnly = !first && scenario === "missing-red";
      if (readOnly) readFileSync(file);
      else writeFileSync(file, hard ? JSON.stringify({ swatches: [{ color }] }) : color);
      const summary = first ? "Delivered BLUE" : "Delivered RED";
      const calls = [{ toolCallId: step.stageId ?? `offline-stage-${seen.length}`, toolName: readOnly ? "read" : "write", isError: false,
        touchedPaths: [artifact], timestamp: new Date().toISOString() }];
      const handoff = (verdict: "ready" | "needs_input", message: string) => createAndVerifyHandoff({
        store: step.store, role: step.role, cwd, mandate: step.mandate, stageId: step.stageId,
        toTarget: step.toTarget, verdict, summary: message, artifactPaths: [artifact],
        observedCalls: calls, baselineSnapshot: step.beforeSnapshot,
      });
      let envelope;
      try { envelope = handoff("ready", summary); }
      catch (err) {
        if (!(err instanceof Error)) throw err;
        turn.readyRejected = err.message;
        // Model the worker asking for help after the host refused its ready handoff.
        envelope = handoff("needs_input", err.message);
      }
      return { envelope, observedCalls: calls, assistantText: envelope.summary, usage: null };
    },
  };

  try {
    mkdirSync(cwd);
    writeFileSync(lock, JSON.stringify({ settings: { "omp-enhance": {
      defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false,
    } } }));
    registerEnhance({
      cwd, registerCommand() {}, registerTool(tool: Tool) { if (tool.name === "enhance_flow") flow = tool; },
      on(event: string, handler: () => void) { if (event === "session_shutdown") shutdown = handler; },
    }, { builtinRolesDir: path.resolve(import.meta.dir, "../../roles"), globalRolesDir: path.join(root, "roles"),
      pluginLockPath: lock, runnerFactory: () => runner });
    const graph = route === "linear" ? { roles: ["dev"] } : { nodes: [{ id: "worker", kind: "role", role: "dev", dependsOn: [] }] };
    const end = await invoke({ action: "start", goal: "Deliver BLUE", acceptance: acceptance("BLUE"),
      ...(hard ? { expectedCoverage: rule("BLUE") } : {}), ...graph, wait: true });
    const disk = Object.fromEntries(["blue.txt", "red.txt", "asset.json"].map(name => {
      const file = path.join(cwd, name);
      return [name, existsSync(file) ? readFileSync(file, "utf8") : null];
    }));
    const correct = hard ? JSON.parse(disk["asset.json"] ?? "null")?.swatches?.[0]?.color === "RED" : disk["red.txt"] === "RED";
    const completed = end.status === "completed" && end.finalEnvelope?.verdict === "ready"
      && end.deliveryState !== "pending_verification" && !end.verificationIncomplete && !end.pendingVerification?.length;
    const shouldDeliver = scenario === "honest" || scenario === "hard-write-red";
    const revised = steerRev === 2 && seen[0]?.rev === 1 && seen.some(t => t.rev === steerRev);
    const qualified = end.deliveryState === "pending_verification" || end.verificationIncomplete || Boolean(end.pendingVerification?.length);
    const stopped = ["blocked", "waiting_input", "rejected_max_rounds"].includes(end.status ?? "")
      && Boolean(seen.at(-1)?.readyRejected || end.reason || end.finalEnvelope?.verdict === "needs_input");
    const gapEvidence = [
      ...(end.pendingVerification ?? []), end.reason, seen.at(-1)?.readyRejected,
      end.finalEnvelope?.verdict === "needs_input" ? end.finalEnvelope.summary : undefined,
    ].filter(Boolean).join(" ");
    const gapIdentifiesTarget = (hard ? /asset\.json|swatch|\bRED\b|红/i : /red\.txt|\bRED\b|红/i).test(gapEvidence);
    const currentlyRequired = seen.at(-1)?.hardKeys ?? [];
    const rulesMatchRevision = !hard || (currentlyRequired.includes("RED") && !currentlyRequired.includes("BLUE"));
    const accounted = shouldDeliver
      ? correct && completed && end.finalEnvelope?.mandateRev === steerRev
      : !correct && !completed && Boolean(qualified || stopped) && gapIdentifiesTarget;
    const receipt = end.finalEnvelope && { rev: end.finalEnvelope.mandateRev, verdict: end.finalEnvelope.verdict, summary: end.finalEnvelope.summary };
    return { route, scenario, steerRev, seen, status: end.status, deliveryState: end.deliveryState ?? null,
      receipt, reason: end.reason, pending: end.pendingVerification, disk, meetsExpectation: revised && rulesMatchRevision && accounted };
  } finally {
    try { shutdown?.(); } finally { rmSync(root, { recursive: true, force: true }); }
  }
}

const args = process.argv.slice(2);
if (args.some(a => a !== "--assert-fixed")) throw new Error("Usage: bun docs/evidence/replay-goal-change.ts [--assert-fixed]");
const results = [];
for (const route of ["linear", "dag"] as const) {
  for (const scenario of scenarios) results.push(await replay(route, scenario));
}
const failures = results.filter(r => !r.meetsExpectation).map(r => `${r.route}/${r.scenario}`);
console.log(JSON.stringify({ results, failures }, null, 2));
if (args.includes("--assert-fixed") && failures.length) process.exitCode = 1;
