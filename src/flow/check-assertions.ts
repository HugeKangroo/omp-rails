import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { AssertionOp, CheckAssertionSpec, ObservedToolCall, VerificationCheckItem, VerificationScope } from "../core/types.ts";
import { extractUnderlyingTestCmd } from "./evidence.ts";

const VALID_OPS = new Set<AssertionOp>(["eq", "ne", "gt", "gte", "lt", "lte", "contains", "regex"]);
const INTERROGATIVE_DIAG_RE = /(?:是否|能否|能不能|是不是|查明|确认是否|检查是否|判断能否|核查是否|核实是否|\bwhether\b|\bif\s+it\s+is\b|\bdetermine\s+(?:if|whether)\b)/i;
const COMMAND_CTX_RE = /(?:运行|执行|跑|返回\s*0|退出(?:码)?\s*(?:为|=)?\s*0|\bexit(?:\s*code)?\s*(?:=|==|:)?\s*0\b|\b(?:python3?|bun|node|pytest|npm|cargo|go\s+test|sh|bash)\b)/i;
const MACHINE_PRED_RE = /(?<![A-Za-z0-9_./-])([A-Za-z_][A-Za-z0-9_.-]{1,32})\s*(==|!=|>=|<=|=|>|<)\s*(-?\d+(?:\.\d+)?)(?![A-Za-z0-9_.-])/g;
const COMMAND_EXTRACT_RE = /\b((?:python3?|bun|node|pytest|npm|pnpm|yarn|cargo|go)\s+[A-Za-z0-9_./-]+(?:\s+[A-Za-z0-9_./-]+){0,3})/;
const IGNORED_PRED_FIELDS = new Set(["exit", "code", "status", "exit_code", "exitcode", "rev", "port", "pid", "http", "utf", "sha", "sha256", "line", "lines", "python", "python3", "node", "bun"]);
const STRICT_NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

const OP_MAP: Readonly<Record<string, AssertionOp>> = { "=": "eq", "==": "eq", "!=": "ne", ">": "gt", ">=": "gte", "<": "lt", "<=": "lte" };
const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function parseCheckAssertionsInput(raw: unknown): CheckAssertionSpec[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: CheckAssertionSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    const id = typeof r.id === "string" && r.id.trim() ? r.id.trim() : "";
    const op = typeof r.op === "string" ? (r.op.trim() as AssertionOp) : ("" as AssertionOp);
    const val = r.value;
    const validVal = typeof val === "string" || typeof val === "boolean" || (typeof val === "number" && Number.isFinite(val));
    if (!id || !VALID_OPS.has(op) || !validVal) continue;
    out.push({
      id, op, value: val,
      ...(typeof r.label === "string" && r.label.trim() ? { label: r.label.trim() } : {}),
      ...(typeof r.command === "string" && r.command.trim() ? { command: r.command.trim() } : {}),
      ...(typeof r.filePath === "string" && r.filePath.trim() ? { filePath: r.filePath.trim() } : {}),
      ...(typeof r.field === "string" && r.field.trim() ? { field: r.field.trim() } : {}),
      ...(typeof r.required === "boolean" ? { required: r.required } : {}),
    });
  }
  return out;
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
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return undefined;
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

export function extractObservedFieldFromText(text: string, field?: string): { found: true; value: number | string | boolean } | { found: false } {
  if (!field) return text.trim() ? { found: true, value: text.trim() } : { found: false };
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      const val = getDotPath(JSON.parse(trimmed), field);
      if (typeof val === "number" || typeof val === "string" || typeof val === "boolean") return { found: true, value: val };
    } catch {}
  }
  for (const ln of text.split(/\r?\n/)) {
    const t = ln.trim();
    if (t.startsWith("{") && t.endsWith("}")) {
      try {
        const val = getDotPath(JSON.parse(t), field);
        if (typeof val === "number" || typeof val === "string" || typeof val === "boolean") return { found: true, value: val };
      } catch {}
    }
  }
  const kvRe = new RegExp(`(?<![A-Za-z0-9_.-])${escRe(field)}\\s*[:=]\\s*([^\\s,;|\\]}]+)`, "i");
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
    if (op === "gte") return nObs >= nExp - 1e-9;
    if (op === "lt") return nObs < nExp;
    if (op === "lte") return nObs <= nExp + 1e-9;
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
  gateStdout?: string; gateCommand?: string; stageId?: string; currentTreeFp?: string; scope?: VerificationScope;
}): { checks: VerificationCheckItem[]; failures: string[]; pending: string[] } {
  const checks: VerificationCheckItem[] = [], failures: string[] = [], pending: string[] = [];
  const validCalls = input.observedCalls.filter((c) => !c.isError && !c.isBackgroundLaunch && (c.toolName === "bash" || c.toolName === "enhance_job") && (c.exitCode === undefined || c.exitCode === 0) && (!input.stageId || !c.stageId || c.stageId === input.stageId) && (!input.currentTreeFp || !c.testedTreeFingerprint || c.testedTreeFingerprint === input.currentTreeFp));

  for (const a of input.assertions) {
    const expectedRule = `${a.field ?? "output"} ${a.op} ${String(a.value)}`, req = a.required !== false;
    const sources: Array<{ text: string; ref: string; label: string }> = [];
    if (a.filePath) {
      const abs = path.resolve(input.cwd, a.filePath);
      if (existsSync(abs)) { try { sources.push({ text: readFileSync(abs, "utf8"), ref: a.filePath, label: a.filePath }); } catch {} }
    } else {
      const normCmd = (s: string) => s.toLowerCase().replace(/(^|\s)\.\//g, "$1").trim();
      const wantCmd = a.command ? normCmd(extractUnderlyingTestCmd(a.command)) : null;
      if (input.gateStdout !== undefined) {
        const gKey = input.gateCommand ? normCmd(extractUnderlyingTestCmd(input.gateCommand)) : "";
        if (!wantCmd || gKey.includes(wantCmd) || normCmd(input.gateCommand ?? "").includes(normCmd(a.command!))) {
          sources.push({ text: input.gateStdout, ref: `gate:${input.stageId ?? "gate"}`, label: input.gateCommand ?? "gate" });
        }
      }
      for (const c of validCalls) {
        const rawCmd = c.command ?? "", cKey = rawCmd ? normCmd(extractUnderlyingTestCmd(rawCmd)) : "";
        if (wantCmd && !cKey.includes(wantCmd) && !normCmd(rawCmd).includes(normCmd(a.command!))) continue;
        if (c.outputSnippet) sources.push({ text: c.outputSnippet, ref: c.toolCallId, label: rawCmd || c.toolName });
      }
    }

    const foundObs = sources.map((s) => ({ ...s, obs: extractObservedFieldFromText(s.text, a.field) })).filter((x): x is { text: string; ref: string; label: string; obs: { found: true; value: number | string | boolean } } => x.obs.found);
    if (foundObs.length === 0) {
      const detail = `missing measured observation for ${expectedRule}${a.command ? ` from "${a.command}"` : a.filePath ? ` in "${a.filePath}"` : ""}`;
      checks.push({ id: a.id, ...(a.label ? { label: a.label } : {}), ...(a.filePath ? { artifactPath: a.filePath } : {}), status: "pending", source: "structured", judge: "measured", expectedRule, detail });
      if (req && !isAssertionDisclosed(a, input.scope)) pending.push(`Check "${a.id}" (${expectedRule}) has no measured observation yet (${detail}).`);
      continue;
    }
    const distinctVals = [...new Set(foundObs.map((x) => String(x.obs.value)))];
    if (distinctVals.length > 1) {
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
  const dedupe = (specs: readonly CheckAssertionSpec[], seenIds: Set<string>, seenSigs: Set<string>) => {
    const out: CheckAssertionSpec[] = [];
    for (const s of specs) {
      const sig = `${(s.field ?? "").toLowerCase()}|${s.op}|${String(s.value)}|${(s.filePath ?? "").toLowerCase()}`;
      if (seenIds.has(s.id) || (s.field && seenSigs.has(sig))) continue;
      seenIds.add(s.id); if (s.field) seenSigs.add(sig); out.push(s);
    }
    return out;
  };
  const seenIds = new Set<string>(), seenSigs = new Set<string>();
  const stageSpecs = dedupe([...(input.roleAssertions ?? []), ...(input.nodeAssertions ?? [])], seenIds, seenSigs);
  const globalSpecs = dedupe([...(input.mandateAssertions ?? []), ...extractExplicitMachineCommandAssertions(input.effectiveAcceptance)], seenIds, seenSigs);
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
