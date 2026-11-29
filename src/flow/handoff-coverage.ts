import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type {
  EvidenceContractSpec, ExpectedCoverageSpec, ObservedToolCall, VerificationScope, VerifiedFact,
} from "../core/types.ts";
import { stripEvidenceSelectorAndNotes } from "./evidence.ts";

export {
  aggregatePendingVerification,
  buildInheritedCheckSeeds,
  formatOpenCheckLabel,
  type AggregatedVerificationLedger,
  type LiveArtifactState,
} from "./verification-ledger.ts";

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function readJsonAtPath(absPath: string): unknown {
  if (!existsSync(absPath)) return undefined;
  try { return JSON.parse(readFileSync(absPath, "utf8")); } catch { return undefined; }
}

function extractCoverageArray(data: unknown, arrayPath?: string): unknown[] | null {
  let cur: unknown = data;
  if (arrayPath) {
    for (const seg of arrayPath.split(".").filter(Boolean)) {
      if (!cur || typeof cur !== "object" || Array.isArray(cur)) return null;
      cur = (cur as Record<string, unknown>)[seg];
    }
  }
  return Array.isArray(cur) ? cur : null;
}

const STRICT_NUM_STR_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

export function keyMatches(actual: unknown, expected: string | number): boolean {
  if (actual === null || actual === undefined || typeof actual === "boolean" || typeof actual === "object") return false;
  if (typeof expected === "number") {
    if (typeof actual === "number") return Number.isFinite(actual) && Math.abs(actual - expected) <= 1e-6;
    if (typeof actual === "string") {
      const trimmed = actual.trim();
      if (!STRICT_NUM_STR_RE.test(trimmed)) return false;
      const n = Number(trimmed);
      return Number.isFinite(n) && Math.abs(n - expected) <= 1e-6;
    }
    return false;
  }
  return typeof actual === "string" ? actual.trim() === expected.trim() : String(actual).trim() === expected.trim();
}

export function isMissingKeyDisclosed(missingKey: string | number, scope?: VerificationScope): boolean {
  const keyStr = String(missingKey).trim();
  if (!keyStr || !scope) return false;
  const openTexts = [
    ...(scope.unchecked ?? []),
    ...(scope.environmentGaps ?? []),
    ...(scope.checks ?? []).filter((c) => c.status !== "passed").flatMap((c) => [c.id, c.label ?? "", c.detail ?? ""]),
  ].filter(Boolean);
  if (openTexts.length === 0) return false;
  const boundaryRe = new RegExp(`(?<![A-Za-z0-9_.-])${escapeRe(keyStr)}(?![A-Za-z0-9_.-])`, "i");
  return openTexts.some((t) => boundaryRe.test(t));
}

export function verifyDeliverableCoverage(
  cwd: string,
  specs: readonly ExpectedCoverageSpec[],
  scope?: VerificationScope,
): void {
  for (const spec of specs) {
    const abs = path.resolve(cwd, spec.filePath);
    const data = readJsonAtPath(abs);
    const rows = data !== undefined ? extractCoverageArray(data, spec.arrayPath) : null;
    if (!rows) {
      if (isMissingKeyDisclosed(spec.filePath, scope) || (spec.label && isMissingKeyDisclosed(spec.label, scope))) continue;
      throw new Error(
        `Incomplete deliverable coverage in "${spec.filePath}": expected JSON array${spec.arrayPath ? ` at "${spec.arrayPath}"` : ""} with ${spec.requiredKeys.length} required ${spec.keyField} item(s).`,
      );
    }
    const actualVals = rows
      .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object" && !Array.isArray(r)))
      .map((r) => r[spec.keyField]);
    const missing = spec.requiredKeys.filter((req) => !actualVals.some((val) => keyMatches(val, req)));
    if (missing.length === 0) continue;
    const allDisclosed = missing.every((k) => isMissingKeyDisclosed(k, scope));
    if (!allDisclosed) {
      const tag = spec.label ? ` (${spec.label})` : "";
      throw new Error(
        `Incomplete deliverable coverage in "${spec.filePath}"${tag}: missing required ${spec.keyField} item(s) [${missing.join(", ")}]. Backfill the missing item(s) or explicitly record them in verificationScope.checks / unchecked / environmentGaps.`,
      );
    }
  }
}

const FULL_COMPLETION_CLAIM_RE =
  /(?:(?:全部|所有)[^。！？.!?\n]{0,16}(?:通过|完成|检查|覆盖|验证)|完整(?:覆盖|通过)|引擎导入(?:已)?通过|已通过(?:目标)?引擎导入|all\s+(?:checked|verified|passed|complete|cases\s+covered)|fully\s+verified|engine\s+import\s+(?:passed|verified))/i;

const toSnakeKey = (k: string): string =>
  k.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[-\s]+/g, "_").toLowerCase();

const ACTUAL_PREFIX_RE = /^(?:checked|inspected|verified|completed|returned|passed|scanned|processed)(?:_(.+))?$/;
const EXPECTED_PREFIX_RE = /^(?:expected|total|required)(?:_(.+))?$/;
const EXPLICIT_GAP_ARRAY_KEYS = new Set(["missing", "missing_items", "missing_keys", "unverified", "pending_checks", "unchecked", "environment_gaps"]);
const EXPLICIT_FALSE_KEYS = new Set(["engine_verified", "engine_import_verified", "target_engine_run", "engine_run", "import_verified", "all_verified"]);
const CHECK_STATUS_KEY_RE = /(?:engine|import|verification|precheck|check_status|audit_status|run_status)/;
const INCOMPLETE_STATUS_VALS = new Set(["partial", "incomplete", "not_run", "missing", "unavailable", "unverified", "pending", "skipped", "failed"]);

function evaluateContractOnRecord(rec: Record<string, unknown>, contract: EvidenceContractSpec): string[] {
  const gaps: string[] = [];
  if (contract.expectedCountField && contract.actualCountField) {
    const exp = rec[contract.expectedCountField], act = rec[contract.actualCountField];
    if (typeof exp === "number" && typeof act === "number" && exp > 0 && act < exp) {
      gaps.push(`${contract.actualCountField}=${act} < ${contract.expectedCountField}=${exp}`);
    }
  }
  if (contract.hasMoreField && rec[contract.hasMoreField] === true) gaps.push(`${contract.hasMoreField}=true`);
  if (contract.cursorField) {
    const cur = rec[contract.cursorField];
    if (typeof cur === "string" && cur.trim() && cur.trim().toLowerCase() !== "done") gaps.push(`${contract.cursorField}=${cur}`);
  }
  if (contract.missingArrayField) {
    const arr = rec[contract.missingArrayField];
    if (Array.isArray(arr) && arr.length > 0) gaps.push(`${contract.missingArrayField}=[${arr.slice(0, 4).join(", ")}]`);
  }
  if (contract.checkStatusField) {
    const st = rec[contract.checkStatusField];
    const bad = new Set((contract.incompleteStatusValues ?? [...INCOMPLETE_STATUS_VALS]).map((s) => s.toLowerCase()));
    if (typeof st === "string" && bad.has(st.trim().toLowerCase())) gaps.push(`${contract.checkStatusField}=${st}`);
    if (st === false) gaps.push(`${contract.checkStatusField}=false`);
  }
  return gaps;
}

export function detectStructuredEvidenceGaps(
  node: unknown,
  contracts?: readonly EvidenceContractSpec[],
  depth = 0,
): string[] {
  if (depth > 4 || !node || typeof node !== "object") return [];
  if (Array.isArray(node)) return []; // Never scan business entity arrays for generic item status!
  const rec = node as Record<string, unknown>;
  if (contracts && contracts.length > 0) {
    return [...new Set(contracts.flatMap((c) => evaluateContractOnRecord(rec, c)))];
  }
  const gaps: string[] = [];
  const entries = Object.entries(rec).map(([rawKey, val]) => ({ rawKey, snake: toSnakeKey(rawKey), val }));
  const expectedByNoun = new Map<string, { rawKey: string; n: number }>();
  for (const e of entries) {
    if (typeof e.val === "number" && Number.isFinite(e.val) && e.val > 0) {
      const m = EXPECTED_PREFIX_RE.exec(e.snake);
      if (m) expectedByNoun.set(m[1] ?? "", { rawKey: e.rawKey, n: e.val });
    }
  }
  for (const e of entries) {
    if (typeof e.val === "number" && Number.isFinite(e.val)) {
      const m = ACTUAL_PREFIX_RE.exec(e.snake);
      if (m) {
        const noun = m[1] ?? "";
        const exp = expectedByNoun.get(noun) ?? (noun === "count" ? expectedByNoun.get("") : expectedByNoun.get(`${noun}_count`));
        if (exp && e.val < exp.n) gaps.push(`${e.rawKey}=${e.val} < ${exp.rawKey}=${exp.n}`);
      }
    }
    if (EXPLICIT_GAP_ARRAY_KEYS.has(e.snake) && Array.isArray(e.val) && e.val.length > 0) {
      gaps.push(`${e.rawKey}=[${e.val.slice(0, 4).join(", ")}]`);
    }
    if (EXPLICIT_FALSE_KEYS.has(e.snake) && e.val === false) gaps.push(`${e.rawKey}=false`);
    if ((e.snake === "partial" || e.snake === "incomplete" || e.snake === "has_more" || e.snake === "truncated") && e.val === true) {
      gaps.push(`${e.rawKey}=true`);
    }
    if (e.snake === "status" && typeof e.val === "string" && (e.val.trim().toLowerCase() === "partial" || e.val.trim().toLowerCase() === "incomplete")) {
      gaps.push(`${e.rawKey}=${e.val}`);
    }
    if (CHECK_STATUS_KEY_RE.test(e.snake)) {
      if (e.val === false) gaps.push(`${e.rawKey}=false`);
      if (typeof e.val === "string" && INCOMPLETE_STATUS_VALS.has(e.val.trim().toLowerCase())) gaps.push(`${e.rawKey}=${e.val}`);
    }
    if (e.val && typeof e.val === "object" && !Array.isArray(e.val)) {
      gaps.push(...detectStructuredEvidenceGaps(e.val, undefined, depth + 1));
    }
  }
  return [...new Set(gaps)];
}

function tryExtractJsonObjects(raw: string): unknown[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try { return [JSON.parse(trimmed)]; } catch {}
  const first = trimmed.indexOf("{"), last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) {
    try { return [JSON.parse(trimmed.slice(first, last + 1))]; } catch {}
  }
  return [];
}

export function verifyEvidenceGapConsistency(
  cwd: string,
  observedCalls: readonly ObservedToolCall[],
  verifiedFacts: readonly VerifiedFact[],
  summary: string,
  scope?: VerificationScope,
  contracts?: readonly EvidenceContractSpec[],
): void {
  const hasOpenScope = (scope?.unchecked?.length ?? 0) > 0
    || (scope?.environmentGaps?.length ?? 0) > 0
    || Boolean(scope?.checks?.some((c) => c.status !== "passed"));
  if (hasOpenScope) return;
  const hasContracts = Boolean(contracts && contracts.length > 0);
  if (hasContracts) {
    for (const contract of contracts!) {
      if (!contract.filePath) continue;
      const parsed = readJsonAtPath(path.resolve(cwd, contract.filePath));
      if (parsed === undefined) continue;
      const gaps = detectStructuredEvidenceGaps(parsed, [contract]);
      if (gaps.length > 0) {
        throw new Error(
          `Contradictory ready handoff: evidence contract "${contract.filePath}" reports incomplete/unverified state (${gaps.join("; ")}), yet ready handoff did not record the gap in verificationScope.checks / unchecked / environmentGaps.`,
        );
      }
    }
  }
  const claimTexts = [summary, ...verifiedFacts.map((f) => f.claim)];
  if (!hasContracts && !claimTexts.some((t) => FULL_COMPLETION_CLAIM_RE.test(t))) return;
  const callById = new Map(observedCalls.map((c) => [c.toolCallId, c]));
  const matchContracts = (relPath?: string): readonly EvidenceContractSpec[] | undefined => {
    if (!contracts?.length) return undefined;
    const filtered = relPath ? contracts.filter((c) => !c.filePath || c.filePath === relPath) : contracts;
    return filtered.length > 0 ? filtered : undefined;
  };
  const inspectRef = (ref: string): string[] => {
    const found: string[] = [];
    const call = callById.get(ref);
    if (call) {
      if (call.outputSnippet) {
        for (const obj of tryExtractJsonObjects(call.outputSnippet)) found.push(...detectStructuredEvidenceGaps(obj, matchContracts()));
      }
      for (const p of call.touchedPaths ?? []) {
        if (!p.toLowerCase().endsWith(".json")) continue;
        const parsed = readJsonAtPath(path.resolve(cwd, p));
        if (parsed !== undefined) found.push(...detectStructuredEvidenceGaps(parsed, matchContracts(p)));
      }
    } else {
      const stripped = stripEvidenceSelectorAndNotes(ref);
      if (stripped.toLowerCase().endsWith(".json")) {
        const parsed = readJsonAtPath(path.resolve(cwd, stripped));
        if (parsed !== undefined) found.push(...detectStructuredEvidenceGaps(parsed, matchContracts(stripped)));
      }
    }
    return [...new Set(found)];
  };
  for (const fact of verifiedFacts) {
    const gaps = inspectRef(fact.evidenceRef.trim());
    if (gaps.length > 0) {
      throw new Error(
        `Contradictory ready handoff: evidence "${fact.evidenceRef}" reports incomplete/unverified state (${gaps.join("; ")}), yet claim "${fact.claim}" asserts full completion without recording the gap in verificationScope.checks / unchecked / environmentGaps.`,
      );
    }
  }
}
