import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { AssertionOp, CheckAssertionSpec, ObservedToolCall, VerificationCheckItem, VerificationScope } from "../core/types.ts";
import type { FlowNodeSpec } from "../core/graph-types.ts";
import { resolveSafeTargetRealpath } from "../core/fs.ts";
import { mergeExitContracts } from "../core/scope.ts";
import type { GateMetrics } from "./gate-metrics.ts";
import { commandSucceeded } from "../core/command-observation.ts";
import { extractUnderlyingTestCmd } from "./evidence.ts";

export { parseCheckAssertionsInput } from "../core/assertions.ts";
const INTERROGATIVE_DIAG_RE = /(?:是否|能否|能不能|是不是|查明|确认是否|检查是否|判断能否|核查是否|核实是否|\bwhether\b|\bif\s+it\s+is\b|\bdetermine\s+(?:if|whether)\b)/i;
const COMMAND_CTX_RE = /(?:运行|执行|跑|返回\s*0|退出(?:码)?\s*(?:为|=)?\s*0|\bexit(?:\s*code)?\s*(?:=|==|:)?\s*0\b|\b(?:python3?|bun|node|pytest|npm|cargo|go\s+test|sh|bash)\b)/i;
const MACHINE_PRED_RE = /(?<![A-Za-z0-9_./-])([A-Za-z_][A-Za-z0-9_.-]{1,32})\s*(==|!=|>=|<=|=|>|<)\s*(-?\d+(?:\.\d+)?)(?![A-Za-z0-9_.-])/g;
const COMMAND_EXTRACT_RE = /\b((?:python3?|bun|node|pytest|npm|pnpm|yarn|cargo|go)\s+[A-Za-z0-9_./-]+(?:\s+[A-Za-z0-9_./-]+){0,3})/;
const IGNORED_PRED_FIELDS = new Set(["exit", "code", "status", "exit_code", "exitcode", "rev", "port", "pid", "http", "utf", "sha", "sha256", "line", "lines", "python", "python3", "node", "bun"]);
const CLI_PARAM_EQ_FIELDS = new Set(["timeout", "batch_size", "batchsize", "workers", "threads", "epochs", "seed", "retries", "concurrency", "jobs", "depth", "width", "height", "limit", "lr"]);
const CLI_ARG_PREFIX_RE = /(?:--|\b(?:with|using|set|env)\s+|\(\s*)$/i;
const ENV_BEFORE_CMD_RE = /^\s+(?:python3?|bun|node|pytest|npm|pnpm|yarn|cargo|go|sh|bash|uv)\b/;
const STRICT_NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

const OP_MAP: Readonly<Record<string, AssertionOp>> = { "=": "eq", "==": "eq", "!=": "ne", ">": "gt", ">=": "gte", "<": "lt", "<=": "lte" };
const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A checkpoint retains the launch graph for inspection. At dispatch only its
// projected assertions follow a revision. A node's own rules remain binding.
export function bindLiveAssertions(node: FlowNodeSpec, current?: CheckAssertionSpec[]): FlowNodeSpec {
  if (!node.mandateAssertionIds || !current) return node;
  const projected = new Set(node.mandateAssertionIds);
  const local = node.checkAssertions?.filter(a => !projected.has(a.id));
  const checks = mergeExitContracts({ checkAssertions: local }, { checkAssertions: current });
  return { ...node, checkAssertions: checks.checkAssertions };
}

export function extractExplicitMachineCommandAssertions(acceptance: readonly string[]): CheckAssertionSpec[] {
  const out: CheckAssertionSpec[] = [], seen = new Set<string>();
  for (const raw of acceptance) {
    const line = raw.trim();
    if (!line || INTERROGATIVE_DIAG_RE.test(line) || !COMMAND_CTX_RE.test(line)) continue;
    const cmdMatch = COMMAND_EXTRACT_RE.exec(line);
    const command = cmdMatch?.[1]?.trim();
    for (const m of line.matchAll(MACHINE_PRED_RE)) {
      const field = m[1]!.trim(), opTok = m[2]!, num = Number(m[3]!);
      if (!Number.isFinite(num) || IGNORED_PRED_FIELDS.has(field.toLowerCase())) continue;
      if (opTok === "=") {
        const idx = m.index ?? 0;
        const pre = line.slice(Math.max(0, idx - 12), idx);
        const post = line.slice(idx + m[0].length, idx + m[0].length + 24);
        if (CLI_PARAM_EQ_FIELDS.has(field.toLowerCase()) || CLI_ARG_PREFIX_RE.test(pre) || (/^[A-Z][A-Z0-9_]+$/.test(field) && ENV_BEFORE_CMD_RE.test(post))) {
          continue;
        }
      }
      const op = OP_MAP[opTok]; if (!op) continue;
      const id = `assert:${field}:${op}:${num}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ id, label: `${field} ${opTok} ${num}`, ...(command ? { command } : {}), field, op, value: num, required: true });
    }
  }
  return out;
}

function getDotPath(obj: unknown, dotPath: string): unknown {
  let cur: unknown = obj;
  for (const seg of dotPath.split(".").filter(Boolean)) {
    if (!cur || typeof cur !== "object" || !Object.hasOwn(cur, seg)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function parseScalar(raw: string): number | string | boolean {
  const clean = raw.trim().replace(/^["']|["']$/g, "");
  if (clean === "true") return true;
  if (clean === "false") return false;
  if (STRICT_NUM_RE.test(clean)) { const n = Number(clean); if (Number.isFinite(n)) return n; }
  return clean;
}

function* iterBalancedJsonObjects(text: string): Generator<string> {
  let depth = 0, start = -1, inStr = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inStr = false;
      continue;
    }
    if (ch === "\"") { inStr = true; continue; }
    if (ch === "{") { if (depth === 0) start = i; depth += 1; }
    else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) { yield text.slice(start, i + 1); start = -1; }
    }
  }
}

export function extractObservedFieldFromText(text: string, field?: string): { found: true; value: number | string | boolean } | { found: false } {
  if (!field) return text.trim() ? { found: true, value: text.trim() } : { found: false };
  for (const jsonBlock of iterBalancedJsonObjects(text)) {
    try {
      const val = getDotPath(JSON.parse(jsonBlock), field);
      if (typeof val === "number" || typeof val === "string" || typeof val === "boolean") return { found: true, value: val };
    } catch {}
  }
  const kvRe = new RegExp(`(?<![A-Za-z0-9_.-])["']?${escRe(field)}["']?\\s*[:=]\\s*([^\\s,;|\\]}]+)`, "i");
  const hit = kvRe.exec(text);
  return hit?.[1] !== undefined ? { found: true, value: parseScalar(hit[1]) } : { found: false };
}

export function compareAssertionValue(observed: number | string | boolean, op: AssertionOp, expected: number | string | boolean): boolean {
  if (op === "contains") return String(observed).includes(String(expected));
  if (op === "regex") { try { return new RegExp(String(expected)).test(String(observed)); } catch { return false; } }
  const nObs = typeof observed === "number" ? observed : (typeof observed === "string" && STRICT_NUM_RE.test(observed.trim()) ? Number(observed.trim()) : NaN);
  const nExp = typeof expected === "number" ? expected : (typeof expected === "string" && STRICT_NUM_RE.test(expected.trim()) ? Number(expected.trim()) : NaN);
  if (Number.isFinite(nObs) && Number.isFinite(nExp)) {
    if (op === "eq") return Math.abs(nObs - nExp) <= 1e-6;
    if (op === "ne") return Math.abs(nObs - nExp) > 1e-6;
    if (op === "gt") return nObs > nExp;
    if (op === "gte") return nObs >= nExp;
    if (op === "lt") return nObs < nExp;
    if (op === "lte") return nObs <= nExp;
  }
  if (op === "eq") return String(observed).trim() === String(expected).trim();
  if (op === "ne") return String(observed).trim() !== String(expected).trim();
  return false;
}

function isAssertionDisclosed(a: CheckAssertionSpec, scope?: VerificationScope): boolean {
  if (!scope) return false;
  const open = [...(scope.unchecked ?? []), ...(scope.environmentGaps ?? []), ...(scope.checks ?? []).filter((c) => c.status !== "passed").flatMap((c) => [c.id, c.label ?? "", c.detail ?? ""])].map((s) => s.toLowerCase());
  const keys = [a.id, a.label, a.field, a.filePath].filter((x): x is string => Boolean(x?.trim())).map((x) => x.toLowerCase());
  return open.some((txt) => keys.some((k) => txt.includes(k)));
}

export function evaluateCheckAssertions(input: {
  cwd: string; assertions: readonly CheckAssertionSpec[]; observedCalls: readonly ObservedToolCall[];
  workspaceRoot?: string; gateMetrics?: GateMetrics; gateStdout?: string; gateCommand?: string; stageId?: string; currentTreeFp?: string; scope?: VerificationScope;
}): { checks: VerificationCheckItem[]; failures: string[]; pending: string[] } {
  const checks: VerificationCheckItem[] = [], failures: string[] = [], pending: string[] = [];
  const validCalls = input.observedCalls.filter(c => commandSucceeded(c)
    && (!input.stageId || !c.stageId || c.stageId === input.stageId)
    && (!input.currentTreeFp || !c.testedTreeFingerprint || c.testedTreeFingerprint === input.currentTreeFp));

  for (const a of input.assertions) {
    const expectedRule = `${a.field ?? "output"} ${a.op} ${String(a.value)}`, req = a.required !== false;
    type Measured = { ref: string; label: string; obs: { value: string | number | boolean } };
    const foundObs: Measured[] = [];
    const add = (text: string, ref: string, label: string, metrics?: Record<string, number>) => {
      if (a.field && metrics && Object.hasOwn(metrics, a.field)) {
        foundObs.push({ ref, label, obs: { value: metrics[a.field]! } });
      } else {
        const obs = extractObservedFieldFromText(text, a.field);
        if (obs.found) foundObs.push({ ref, label, obs });
      }
    };
    const measured = input.gateMetrics;
    const addGateObservation = () => {
      const file = a.field ? measured?.source : undefined;
      const ref = file ?? `gate:${input.stageId ?? "gate"}`, label = file ?? input.gateCommand ?? "gate";
      if (a.field && measured?.document !== undefined) {
        const value = measured.metrics && Object.hasOwn(measured.metrics, a.field)
          ? measured.metrics[a.field] : getDotPath(measured.document, a.field);
        if (typeof value === "number" && Number.isFinite(value)) foundObs.push({ ref, label, obs: { value } });
        else if ((typeof value === "string" || typeof value === "boolean") && typeof a.value !== "number") {
          foundObs.push({ ref, label, obs: { value } });
        }
        return;
      }
      add(input.gateStdout ?? "", ref, label);
    };
    if (a.filePath) {
      const abs = path.resolve(input.cwd, a.filePath);
      const source = measured?.source;
      if (source && a.field && path.resolve(input.cwd, source) === abs) {
        addGateObservation();
      } else {
        const file = resolveSafeTargetRealpath(input.workspaceRoot ?? input.cwd, abs);
        if (!file.escapesWorkspace) {
          try {
            if (statSync(file.resolvedPath).isFile()) add(readFileSync(file.resolvedPath, "utf8"), a.filePath, a.filePath);
          } catch { /* Missing or unreadable input stays pending. */ }
        }
      }
    } else {
      const normCmd = (s: string) => s.toLowerCase().replace(/(^|\s)\.\//g, "$1").trim();
      const splitExecStmts = (raw: string): string[] => {
        const out: string[] = []; let cur = "", q: "'" | '"' | null = null, esc = false;
        for (let i = 0; i < raw.length; i += 1) {
          const ch = raw[i]!;
          if (esc) { cur += ch; esc = false; continue; }
          if (ch === "\\" && q !== "'") { cur += ch; esc = true; continue; }
          if (q) { if (ch === q) q = null; cur += ch; continue; }
          if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
          if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]!))) { while (i < raw.length && raw[i] !== "\n") i += 1; out.push(cur); cur = ""; continue; }
          if (ch === ";" || ch === "\n" || ch === "|" || (ch === "&" && raw[i + 1] === "&")) {
            if ((ch === "&" || ch === "|") && raw[i + 1] === ch) i += 1;
            out.push(cur); cur = ""; continue;
          }
          cur += ch;
        }
        if (cur) out.push(cur);
        return out.map((s) => s.trim()).filter((s) => s.length > 0 && !/^(?:echo|printf|true|:)(?:\s|$)/i.test(s));
      };
      const matchesCommand = (raw: string): boolean => {
        if (!wantCmd) return true;
        const wantRaw = normCmd(a.command!);
        return splitExecStmts(raw).some((stmt) => {
          const sKey = normCmd(extractUnderlyingTestCmd(stmt)), sNorm = normCmd(stmt);
          return sKey.includes(wantCmd) || sNorm.includes(wantRaw);
        });
      };
      const wantCmd = a.command ? normCmd(extractUnderlyingTestCmd(a.command)) : null;
      if (input.gateStdout !== undefined && matchesCommand(input.gateCommand ?? "")) addGateObservation();
      for (const c of validCalls) {
        const rawCmd = c.command ?? "";
        if (!matchesCommand(rawCmd)) continue;
        const text = c.outputTail ? `${c.outputSnippet ?? ""}\n${c.outputTail}` : (c.outputSnippet ?? "");
        add(text, c.toolCallId, rawCmd || c.toolName, c.metrics);
      }
    }

    if (foundObs.length === 0) {
      const detail = `missing measured observation for ${expectedRule}${a.command ? ` from "${a.command}"` : a.filePath ? ` in "${a.filePath}"` : ""}`;
      checks.push({ id: a.id, ...(a.label ? { label: a.label } : {}), ...(a.filePath ? { artifactPath: a.filePath } : {}), status: "pending", source: "structured", judge: "measured", expectedRule, detail });
      if (req && !isAssertionDisclosed(a, input.scope)) pending.push(`Check "${a.id}" (${expectedRule}) has no measured observation yet (${detail}).`);
      continue;
    }
    const distinctVals = [...new Set(foundObs.map((x) => String(x.obs.value)))];
    const allPassRange = a.op !== "eq" && foundObs.every((x) => compareAssertionValue(x.obs.value, a.op, a.value));
    if (distinctVals.length > 1 && !allPassRange) {
      const detail = `conflicting observed values [${distinctVals.join(", ")}] for ${expectedRule}`;
      checks.push({ id: a.id, ...(a.label ? { label: a.label } : {}), status: "failed", source: "structured", judge: "measured", expectedRule, detail });
      if (req) failures.push(`Check "${a.id}" failed: ${detail}.`);
      continue;
    }
    const latest = foundObs.at(-1)!, ok = compareAssertionValue(latest.obs.value, a.op, a.value);
    const detail = ok ? `observed ${String(latest.obs.value)} satisfies ${expectedRule}` : `expected ${expectedRule}, observed ${String(latest.obs.value)} from "${latest.label}"`;
    checks.push({
      id: a.id, ...(a.label ? { label: a.label } : {}), ...(a.filePath ? { artifactPath: a.filePath } : {}),
      status: ok ? "passed" : "failed", source: "structured", judge: "measured",
      observedValue: latest.obs.value, expectedRule, evidenceRef: latest.ref, detail,
    });
    if (!ok && req) failures.push(`Check "${a.id}" failed: ${detail}.`);
  }
  return { checks, failures, pending };
}

export function runHandoffCheckAssertions(input: {
  cwd: string; roleId: string; verdict: string; isConsultation?: boolean; readOnly: boolean; includeUserGlobal: boolean;
  roleAssertions?: readonly CheckAssertionSpec[]; nodeAssertions?: readonly CheckAssertionSpec[];
  mandateAssertions?: readonly CheckAssertionSpec[]; effectiveAcceptance: readonly string[];
  observedCalls: readonly ObservedToolCall[]; stageId?: string; currentTreeFp?: string; scope?: VerificationScope;
}): VerificationScope | undefined {
  // Only identical assertions are redundant. Reusing an id must never suppress
  // a stricter node threshold, a different source, or a required mandate check.
  const seen = new Map<string, string>();
  const dedupe = (specs: readonly CheckAssertionSpec[]) => specs.filter(a => {
    const key = JSON.stringify([a.field, a.filePath, a.command, a.op, a.value, a.required !== false]);
    const previous = seen.get(a.id);
    if (previous && previous !== key) throw new Error(`Conflicting check assertion definitions for "${a.id}".`);
    seen.set(a.id, key);
    return previous === undefined;
  });
  const stageSpecs = dedupe([...(input.roleAssertions ?? []), ...(input.nodeAssertions ?? [])]);
  const globalSpecs = dedupe([...(input.mandateAssertions ?? []), ...extractExplicitMachineCommandAssertions(input.effectiveAcceptance)]);
  if (stageSpecs.length === 0 && globalSpecs.length === 0) return input.scope;
  const evalStage = stageSpecs.length > 0 ? evaluateCheckAssertions({ cwd: input.cwd, assertions: stageSpecs, observedCalls: input.observedCalls, stageId: input.stageId, currentTreeFp: input.currentTreeFp, scope: input.scope }) : { checks: [], failures: [], pending: [] };
  const evalGlobal = globalSpecs.length > 0 ? evaluateCheckAssertions({ cwd: input.cwd, assertions: globalSpecs, observedCalls: input.observedCalls, stageId: input.stageId, currentTreeFp: input.currentTreeFp, scope: input.scope }) : { checks: [], failures: [], pending: [] };
  const measured = [...evalStage.checks, ...evalGlobal.checks];
  if (input.verdict === "ready" && !input.isConsultation) {
    const blocked = [...evalStage.failures, ...evalStage.pending, ...evalGlobal.failures, ...(input.includeUserGlobal || input.readOnly ? evalGlobal.pending : [])];
    if (blocked.length > 0) {
      throw new Error(`Role "${input.roleId}" cannot submit verdict="ready": host-evaluated check assertion(s) did not pass (${blocked.join(" | ")}). Fix the target and re-verify, or submit verdict="rejected" / "blocked" with the observed measurement.`);
    }
  }
  const byId = new Map<string, VerificationCheckItem>();
  for (const c of input.scope?.checks ?? []) byId.set(c.id, c);
  for (const c of measured) byId.set(c.id, c);
  const mergedChecks = [...byId.values()];
  const passedIds = measured.filter((c) => c.status === "passed").map((c) => c.label ?? c.id);
  return {
    checked: [...new Set([...(input.scope?.checked ?? []), ...passedIds])],
    ...(input.scope?.unchecked?.length ? { unchecked: input.scope.unchecked } : {}),
    ...(input.scope?.environmentGaps?.length ? { environmentGaps: input.scope.environmentGaps } : {}),
    ...(mergedChecks.length > 0 ? { checks: mergedChecks } : {}),
  };
}
