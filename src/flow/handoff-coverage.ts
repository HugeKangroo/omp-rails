import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ArtifactRecord, EvidenceContractSpec, ExpectedCoverageSpec, Mandate, ObservedToolCall, VerificationScope, VerifiedFact } from "../core/types.ts";
import { stripEvidenceSelectorAndNotes } from "./evidence.ts";
import { MEDIA_DELIVERABLE_EXT_RE, verifyMediaDeliverableSpec } from "./media-check.ts";

export { aggregatePendingVerification, buildInheritedCheckSeeds, filterActiveRevisionEnvelopes, formatOpenCheckLabel, type AggregatedVerificationLedger, type LiveArtifactState } from "./verification-ledger.ts";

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
  return (typeof actual === "string" ? actual : String(actual)).trim() === expected.trim();
}

export function isMissingKeyDisclosed(missingKey: string | number, scope?: VerificationScope): boolean {
  const keyStr = String(missingKey).trim();
  if (!keyStr || !scope) return false;
  const openTexts = [...(scope.unchecked ?? []), ...(scope.environmentGaps ?? []), ...(scope.checks ?? []).filter((c) => c.status !== "passed").flatMap((c) => [c.id, c.label ?? "", c.detail ?? ""])].filter(Boolean);
  if (openTexts.length === 0) return false;
  const boundaryRe = new RegExp(`(?<![A-Za-z0-9_.-])${escapeRe(keyStr)}(?![A-Za-z0-9_.-])`, "i");
  return openTexts.some((t) => boundaryRe.test(t));
}

export function verifyDeliverableCoverage(cwd: string, specs: readonly ExpectedCoverageSpec[], scope?: VerificationScope): void {
  for (const spec of specs) {
    const data = readJsonAtPath(path.resolve(cwd, spec.filePath));
    const rows = data !== undefined ? extractCoverageArray(data, spec.arrayPath) : null;
    if (!rows) {
      if (isMissingKeyDisclosed(spec.filePath, scope) || (spec.label && isMissingKeyDisclosed(spec.label, scope))) continue;
      throw new Error(`Incomplete deliverable coverage in "${spec.filePath}": expected JSON array${spec.arrayPath ? ` at "${spec.arrayPath}"` : ""} with ${spec.requiredKeys.length} required ${spec.keyField} item(s).`);
    }
    const actualVals = rows.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object" && !Array.isArray(r))).map((r) => r[spec.keyField]);
    const missing = spec.requiredKeys.filter((req) => !actualVals.some((val) => keyMatches(val, req)));
    if (missing.length === 0 || missing.every((k) => isMissingKeyDisclosed(k, scope))) continue;
    throw new Error(`Incomplete deliverable coverage in "${spec.filePath}"${spec.label ? ` (${spec.label})` : ""}: missing required ${spec.keyField} item(s) [${missing.join(", ")}]. Backfill the missing item(s) or explicitly record them in verificationScope.checks / unchecked / environmentGaps.`);
  }
}

const FULL_COMPLETION_CLAIM_RE = /(?:(?:全部|所有)[^。！？.!?\n]{0,16}(?:通过|完成|检查|覆盖|验证)|完整(?:覆盖|通过)|引擎导入(?:已)?通过|已通过(?:目标)?引擎导入|all\s+(?:checked|verified|passed|complete|cases\s+covered)|fully\s+verified|engine\s+import\s+(?:passed|verified))/i;
const toSnakeKey = (k: string): string => k.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[-\s]+/g, "_").toLowerCase();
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
    if (typeof exp === "number" && typeof act === "number" && exp > 0 && act < exp) gaps.push(`${contract.actualCountField}=${act} < ${contract.expectedCountField}=${exp}`);
  }
  if (contract.hasMoreField && rec[contract.hasMoreField] === true) gaps.push(`${contract.hasMoreField}=true`);
  if (contract.cursorField) { const cur = rec[contract.cursorField]; if (typeof cur === "string" && cur.trim() && cur.trim().toLowerCase() !== "done") gaps.push(`${contract.cursorField}=${cur}`); }
  if (contract.missingArrayField) { const arr = rec[contract.missingArrayField]; if (Array.isArray(arr) && arr.length > 0) gaps.push(`${contract.missingArrayField}=[${arr.slice(0, 4).join(", ")}]`); }
  if (contract.checkStatusField) {
    const st = rec[contract.checkStatusField], bad = new Set((contract.incompleteStatusValues ?? [...INCOMPLETE_STATUS_VALS]).map((s) => s.toLowerCase()));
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

const ACCEPTANCE_FILE_TOKEN_RE = /(?:^|[\s`"'(\[（【：:,，])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z][A-Za-z0-9]{0,7})(?=$|[\s`"'.,;:!?)\]）】。，；！？])/g;
const NON_FILE_EXTS = new Set(["com", "org", "net", "io", "dev", "ai", "edu", "gov", "eg", "ie", "vs", "etc"]);
const EXCLUDE_DELIVERY_CTX_RE = /(?:\b(?:no|not|without|drop|dropped|exclude|excluded|omit|omitted|obsolete|cancel|cancelled|avoid|never|forbid|forbidden|missing|non-deliverable|do\s+not\s+deliver)\b|不要|不得|不把|未把|不将|未将|不作|未作|不作为|非作为|不是交付|非交付|不用交|不算交付|不保留|不生成|不交付|不产|不再|去掉|取消|作废|排除|不应|未生成|未交付|未落盘|没有|不含|未含|禁止|无需)/i;
const MUST_BE_ABSENT_CTX_RE = /(?:\b(?:remove|removed|delete|deleted|absent|must\s+not\s+exist|does\s+not\s+exist|no\s+longer\s+exists?)\b|删除|移除|清理|删掉|不存在|已删|已删除|清空)/i;
const COMMAND_RUNNER_PREFIX_RE = /\b(?:python3?|bun|node|bash|sh|zsh|pytest|vitest|npx|uv\s+run)\s+$/i;
const ACCEPTANCE_CLAUSE_SPLIT_RE = /[;；。！？!?\n]+|(?:\s*[,，]\s*)(?=(?:do\s+not|don['’]?t|no\b|not\b|without\b|never\b|avoid\b|不要|不得|不再|不把|未把|不保留|不生成|不交付|无需|禁止|删除|移除))/i;

const USER_PROMPT_OUTPUT_CLAUSE_RE = /(?:生成|输出|写出|写入|整理到|另交|一并交|同时交|交付|导出|存为|放进|保存为|\b(?:write|output|produce|generate|deliver|export|save)\b)/i;

export function getEffectiveMandateAcceptance(
  mandate: Mandate, opts?: { nodeId?: string; stageKey?: string; nodeAcceptance?: readonly string[]; includeUserGlobal?: boolean; includeAllDrafts?: boolean },
): string[] {
  const out: string[] = [];
  if (opts?.includeUserGlobal !== false) {
    out.push(...mandate.acceptance);
    if (mandate.rev === 1 && mandate.userPrompt) {
      for (const c of mandate.userPrompt.split(ACCEPTANCE_CLAUSE_SPLIT_RE)) {
        if (USER_PROMPT_OUTPUT_CLAUSE_RE.test(c)) out.push(c.trim());
      }
    }
  }
  if (opts?.nodeAcceptance?.length) out.push(...opts.nodeAcceptance);
  const draft = mandate.stageDraft?.baseRev === mandate.rev ? mandate.stageDraft : null;
  const entryKey = opts?.nodeId ?? opts?.stageKey;
  if (draft) {
    if (opts?.includeAllDrafts !== false || !entryKey) out.push(...draft.acceptance);
    else if (draft.entries?.[entryKey]) out.push(...draft.entries[entryKey]!.acceptance);
  }
  return [...new Set(out.map((s) => s.trim()).filter(Boolean))];
}

export function getEffectiveMandateConstraints(mandate: Mandate, opts?: { nodeId?: string; stageKey?: string; includeAllDrafts?: boolean }): string[] {
  const out = [...mandate.constraints];
  const draft = mandate.stageDraft?.baseRev === mandate.rev ? mandate.stageDraft : null;
  const entryKey = opts?.nodeId ?? opts?.stageKey;
  if (draft) {
    if (opts?.includeAllDrafts !== false || !entryKey) out.push(...draft.constraints);
    else if (draft.entries?.[entryKey]) out.push(...draft.entries[entryKey]!.constraints);
  }
  return [...new Set(out.map((s) => s.trim()).filter(Boolean))];
}

export function extractAcceptanceFileRefs(acceptance: readonly string[]): {
  required: Array<{ path: string; clause: string; criterion: string }>;
  negated: string[];
  excludedFromDelivery: string[];
  mustBeAbsent: Array<{ path: string; clause: string; criterion: string }>;
} {
  const required: Array<{ path: string; clause: string; criterion: string }> = [];
  const mustBeAbsent: Array<{ path: string; clause: string; criterion: string }> = [];
  const reqPathSet = new Set<string>(), reqCondSet = new Set<string>(), negSet = new Set<string>(), exclSet = new Set<string>(), absSet = new Set<string>();
  for (const criterion of acceptance) {
    for (const rawClause of criterion.split(ACCEPTANCE_CLAUSE_SPLIT_RE)) {
      const clause = rawClause.trim();
      if (!clause) continue;
      for (const m of clause.matchAll(ACCEPTANCE_FILE_TOKEN_RE)) {
        const token = m[1]!.replace(/^\.\//, "");
        const idx = (m.index ?? 0) + m[0].indexOf(m[1]!);
        if ((idx >= 3 && clause.slice(idx - 3, idx) === "://") || (idx >= 1 && clause[idx - 1] === "@")) continue;
        if (NON_FILE_EXTS.has(token.slice(token.lastIndexOf(".") + 1).toLowerCase())) continue;
        const prefix = clause.slice(Math.max(0, idx - 32), idx);
        const suffix = clause.slice(idx + m[1]!.length, idx + m[1]!.length + 48);
        if (COMMAND_RUNNER_PREFIX_RE.test(prefix)) continue;
        const key = token.toLowerCase();
        const isExcl = EXCLUDE_DELIVERY_CTX_RE.test(prefix) || EXCLUDE_DELIVERY_CTX_RE.test(suffix);
        const isAbs = MUST_BE_ABSENT_CTX_RE.test(prefix) || MUST_BE_ABSENT_CTX_RE.test(suffix);
        if (isExcl || isAbs) {
          negSet.add(token);
          if (isAbs && !isExcl && !absSet.has(key)) { absSet.add(key); mustBeAbsent.push({ path: token, clause, criterion }); }
          else exclSet.add(token);
          continue;
        }
        reqPathSet.add(key);
        const condKey = `${key}\0${clause.toLowerCase().replace(/\s+/g, " ")}`;
        if (!reqCondSet.has(condKey)) { reqCondSet.add(condKey); required.push({ path: token, clause, criterion }); }
      }
    }
  }
  const notReq = (p: string) => !reqPathSet.has(p.toLowerCase());
  return { required, negated: [...negSet].filter(notReq), excludedFromDelivery: [...exclSet].filter(notReq), mustBeAbsent: mustBeAbsent.filter((a) => notReq(a.path)) };
}

function verifyPpmDeliverableContent(absPath: string, relPath: string, clause: string, criterion: string): void {
  const buf = readFileSync(absPath);
  let i = 0;
  const tokens: string[] = [];
  const isWs = (b: number) => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
  while (tokens.length < 4 && i < buf.length) {
    while (i < buf.length && (isWs(buf[i]!) || buf[i] === 0x23)) {
      if (buf[i] === 0x23) { while (i < buf.length && buf[i] !== 0x0a) i++; } else i++;
    }
    const start = i;
    while (i < buf.length && !isWs(buf[i]!) && buf[i] !== 0x23) i++;
    if (i > start) tokens.push(buf.subarray(start, i).toString("ascii"));
  }
  const [magic, wStr, hStr, mStr] = tokens;
  const w = Number(wStr), h = Number(hStr), maxv = Number(mStr);
  if (tokens.length < 4 || (magic !== "P6" && magic !== "P3") || !Number.isInteger(w) || !Number.isInteger(h) || !Number.isInteger(maxv) || w <= 0 || h <= 0 || maxv <= 0 || maxv > 65535) {
    throw new Error(`Deliverable "${relPath}" is not a valid PPM image (${tokens.join(" ") || "empty"}).`);
  }
  const count = w * h, pixels: Array<[number, number, number]> = [];
  if (magic === "P6") {
    if (i >= buf.length || !isWs(buf[i]!)) throw new Error(`Deliverable "${relPath}" has malformed P6 header.`);
    i += 1;
    const bpc = maxv < 256 ? 1 : 2, need = count * 3 * bpc;
    if (buf.length - i < need) throw new Error(`Deliverable "${relPath}" has truncated P6 pixel payload (${buf.length - i}B < ${need}B).`);
    for (let p = 0; p < count; p++) {
      const o = i + p * 3 * bpc;
      pixels.push(bpc === 1 ? [buf[o]!, buf[o + 1]!, buf[o + 2]!] : [buf.readUInt16BE(o), buf.readUInt16BE(o + 2), buf.readUInt16BE(o + 4)]);
    }
  } else {
    const nums = buf.subarray(i).toString("ascii").replace(/#[^\n]*/g, "").trim().split(/\s+/).map(Number);
    if (nums.length < count * 3 || nums.some((n) => !Number.isInteger(n))) throw new Error(`Deliverable "${relPath}" has invalid P3 pixel payload.`);
    for (let p = 0; p < count; p++) pixels.push([nums[p * 3]!, nums[p * 3 + 1]!, nums[p * 3 + 2]!]);
  }
  const dimM = /\b(\d+)\s*[x×]\s*(\d+)\b/i.exec(clause);
  const expCount = dimM ? Number(dimM[1]) * Number(dimM[2]) : (/\b(?:four|4)\s+(?:pure\s+\w+\s+)?pixels?\b|(?:四|4)\s*个?(?:纯[红蓝绿白黑])?像素/i.test(clause) ? 4 : null);
  if (expCount !== null && count !== expCount) {
    throw new Error(`Deliverable "${relPath}" failed pixel count check for "${criterion}": expected ${expCount} pixel(s), found ${count} (${w}x${h}).`);
  }
  const colorRule: Array<[RegExp, string, [number, number, number]]> = [
    [/pure\s+red|\ball\s+red\b|纯红|全红|\(255,\s*0,\s*0\)/i, "pure red", [maxv, 0, 0]],
    [/pure\s+blue|\ball\s+blue\b|纯蓝|全蓝|\(0,\s*0,\s*255\)/i, "pure blue", [0, 0, maxv]],
    [/pure\s+green|\ball\s+green\b|纯绿|全绿|\(0,\s*255,\s*0\)/i, "pure green", [0, maxv, 0]],
    [/pure\s+white|\ball\s+white\b|纯白|全白|\(255,\s*255,\s*255\)/i, "pure white", [maxv, maxv, maxv]],
    [/pure\s+black|\ball\s+black\b|纯黑|全黑|\(0,\s*0,\s*0\)/i, "pure black", [0, 0, 0]],
  ];
  const hit = colorRule.find(([re]) => re.test(clause));
  if (hit) {
    const [, cname, [er, eg, eb]] = hit;
    const bad = pixels.find(([r, g, b]) => r !== er || g !== eg || b !== eb);
    if (bad) {
      throw new Error(`Deliverable "${relPath}" failed PPM pixel color check for "${criterion}": expected all ${count} pixel(s) to be ${cname} (${er},${eg},${eb}), found (${bad[0]},${bad[1]},${bad[2]}).`);
    }
  }
}

export function verifyAcceptanceDeliverables(input: {
  cwd?: string; mandate: Mandate; afterPaths: readonly string[]; artifacts: readonly ArtifactRecord[];
  observedCalls: readonly ObservedToolCall[]; verifiedFacts: readonly VerifiedFact[];
  scope?: VerificationScope; finalDiskCheck?: boolean;
  nodeId?: string; roleId?: string; nodeAcceptance?: readonly string[]; readOnly?: boolean; includeUserGlobal?: boolean;
}): void {
  const includeGlobal = input.includeUserGlobal ?? (input.finalDiskCheck === true || !input.nodeId);
  const effectiveCriteria = getEffectiveMandateAcceptance(input.mandate, {
    nodeId: input.nodeId, stageKey: input.roleId, nodeAcceptance: input.nodeAcceptance,
    includeUserGlobal: includeGlobal,
    includeAllDrafts: input.finalDiskCheck === true || includeGlobal,
  });
  if (effectiveCriteria.length === 0) return;
  const { required: requiredFiles, mustBeAbsent } = extractAcceptanceFileRefs(effectiveCriteria);
  if (requiredFiles.length === 0 && mustBeAbsent.length === 0) return;
  const afterSet = new Set(input.afterPaths);
  const touchedSet = new Set<string>([
    ...input.artifacts.map((a) => a.path),
    ...input.observedCalls.flatMap((c) => c.touchedPaths ?? []).map((p) => p.replace(/^\.\//, "")),
  ]);
  const enforceMissing = input.finalDiskCheck === true || (includeGlobal && input.mandate.rev > 1) || !input.readOnly;
  if (enforceMissing) {
    for (const absReq of mustBeAbsent) {
      const hit = absReq.path.includes("/") ? (afterSet.has(absReq.path) ? absReq.path : undefined) : input.afterPaths.find((p) => p === absReq.path || p.endsWith(`/${absReq.path}`));
      if (hit && !isMissingKeyDisclosed(absReq.path, input.scope)) {
        throw new Error(`Deliverable "${hit}" must be removed/absent for mandate rev ${input.mandate.rev} acceptance ("${absReq.criterion}"). Delete "${hit}" or disclose why it remains in verificationScope.`);
      }
    }
  }
  for (const req of requiredFiles) {
    const isRelPath = req.path.includes("/");
    const matched = afterSet.has(req.path) ? req.path : (!isRelPath ? input.afterPaths.find((p) => p.endsWith(`/${req.path}`)) : undefined);
    const checkContent = (hit: string): void => {
      if (!input.cwd || isMissingKeyDisclosed(req.path, input.scope)) return;
      const abs = path.resolve(input.cwd, hit);
      if (hit.toLowerCase().endsWith(".ppm")) verifyPpmDeliverableContent(abs, hit, req.clause, req.criterion);
      else if (MEDIA_DELIVERABLE_EXT_RE.test(hit)) verifyMediaDeliverableSpec(abs, hit, req.clause, req.criterion, input.scope);
    };
    if (!enforceMissing) { if (matched) checkContent(matched); continue; }
    if (!matched) {
      if (isMissingKeyDisclosed(req.path, input.scope)) continue;
      throw new Error(`Missing required deliverable "${req.path}" for mandate rev ${input.mandate.rev} acceptance ("${req.criterion}"). Create and verify "${req.path}" or explicitly disclose the gap in verificationScope.`);
    }
    if (!input.finalDiskCheck && input.mandate.rev > 1) {
      const wasTouched = touchedSet.has(matched) || touchedSet.has(req.path) || input.verifiedFacts.some((f) => f.evidenceRef.includes(matched) || f.evidenceRef.includes(req.path));
      if (!wasTouched && !isMissingKeyDisclosed(req.path, input.scope)) {
        throw new Error(`Unverified deliverable "${matched}" for mandate rev ${input.mandate.rev} acceptance ("${req.criterion}"): deliverable was not written or verified during this revision.`);
      }
    }
    checkContent(matched);
  }
}

function collectOpenDisclosureTexts(scope?: VerificationScope): string[] {
  if (!scope) return [];
  return [...(scope.unchecked ?? []), ...(scope.environmentGaps ?? []), ...(scope.checks ?? []).filter((c) => c.status !== "passed").flatMap((c) => [c.id, c.label ?? "", c.artifactPath ?? "", c.detail ?? ""])].map((s) => s.trim()).filter(Boolean);
}
const GAP_STOP_TOKENS = new Set(["status", "value", "true", "false", "item", "items", "count", "total", "checked", "expected", "actual", "result", "state"]);
function isSingleEvidenceGapDisclosed(filePath: string | undefined, gap: string, scope?: VerificationScope): boolean {
  const openTexts = collectOpenDisclosureTexts(scope);
  if (openTexts.length === 0) return false;
  if (filePath && openTexts.some((t) => t.toLowerCase().includes(filePath.toLowerCase()) || t.toLowerCase().includes(path.basename(filePath).toLowerCase()))) return true;
  const ratio = /^([^=]+)=(\d+)\s*<\s*([^=]+)=(\d+)$/.exec(gap.trim());
  if (ratio) {
    const [, actField, actVal, expField, expVal] = ratio;
    if (openTexts.some((t) => new RegExp(`(?<!\\d)${actVal}\\s*\\/\\s*${expVal}(?!\\d)`).test(t))) return true;
    const nounTokens = [...toSnakeKey(actField!).split("_"), ...toSnakeKey(expField!).split("_")].filter((t) => t.length >= 3 && !GAP_STOP_TOKENS.has(t));
    return nounTokens.length > 0 && openTexts.some((t) => nounTokens.some((tok) => new RegExp(`\\b${escapeRe(tok)}\\b`, "i").test(t)));
  }
  const arrMatch = /^([^=]+)=\[([^\]]+)\]$/.exec(gap.trim());
  if (arrMatch) {
    const keys = arrMatch[2]!.split(",").map((s) => s.trim()).filter(Boolean);
    if (keys.length > 0 && keys.every((k) => isMissingKeyDisclosed(k, scope))) return true;
  }
  const eqMatch = /^([^=]+)=(.+)$/.exec(gap.trim());
  if (eqMatch) {
    const snakeField = toSnakeKey(eqMatch[1]!);
    if (snakeField === "has_more" || snakeField === "partial" || snakeField === "incomplete" || snakeField === "truncated" || snakeField.includes("cursor")) {
      return openTexts.some((t) => /(?:cursor|page|more|truncat|partial|incomplete|分页|未完|截断|部分)/i.test(t));
    }
    const tokens = snakeField.split("_").filter((t) => t.length >= 3 && !GAP_STOP_TOKENS.has(t));
    return tokens.length > 0 && openTexts.some((t) => tokens.some((tok) => new RegExp(`\\b${escapeRe(tok)}\\b`, "i").test(t)));
  }
  return false;
}
export function verifyEvidenceGapConsistency(
  cwd: string, observedCalls: readonly ObservedToolCall[], verifiedFacts: readonly VerifiedFact[],
  summary: string, scope?: VerificationScope, contracts?: readonly EvidenceContractSpec[],
): void {
  const hasContracts = Boolean(contracts && contracts.length > 0);
  if (hasContracts) {
    for (const contract of contracts!) {
      if (!contract.filePath) continue;
      const parsed = readJsonAtPath(path.resolve(cwd, contract.filePath));
      if (parsed === undefined) continue;
      const gaps = detectStructuredEvidenceGaps(parsed, [contract]).filter((g) => !isSingleEvidenceGapDisclosed(contract.filePath, g, scope));
      if (gaps.length > 0) throw new Error(`Contradictory ready handoff: evidence contract "${contract.filePath}" reports incomplete/unverified state (${gaps.join("; ")}), yet ready handoff did not record the gap in verificationScope.checks / unchecked / environmentGaps.`);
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
  const inspectRef = (ref: string): Array<{ filePath?: string; gap: string }> => {
    const found: Array<{ filePath?: string; gap: string }> = [], seen = new Set<string>();
    const add = (filePath: string | undefined, list: readonly string[]) => {
      for (const gap of list) { const k = `${filePath ?? ""}\0${gap}`; if (!seen.has(k)) { seen.add(k); found.push({ filePath, gap }); } }
    };
    const call = callById.get(ref);
    if (call) {
      for (const text of [call.outputSnippet, call.outputTail]) {
        if (text) for (const obj of tryExtractJsonObjects(text)) add(undefined, detectStructuredEvidenceGaps(obj, matchContracts()));
      }
      for (const p of call.touchedPaths ?? []) {
        if (!p.toLowerCase().endsWith(".json")) continue;
        const parsed = readJsonAtPath(path.resolve(cwd, p));
        if (parsed !== undefined) add(p, detectStructuredEvidenceGaps(parsed, matchContracts(p)));
      }
    } else {
      const stripped = stripEvidenceSelectorAndNotes(ref);
      if (stripped.toLowerCase().endsWith(".json")) {
        const parsed = readJsonAtPath(path.resolve(cwd, stripped));
        if (parsed !== undefined) add(stripped, detectStructuredEvidenceGaps(parsed, matchContracts(stripped)));
      }
    }
    return found;
  };
  for (const fact of verifiedFacts) {
    const undisclosed = inspectRef(fact.evidenceRef.trim()).filter((it) => !isSingleEvidenceGapDisclosed(it.filePath, it.gap, scope));
    if (undisclosed.length > 0) throw new Error(`Contradictory ready handoff: evidence "${fact.evidenceRef}" reports incomplete/unverified state (${undisclosed.map((u) => u.gap).join("; ")}), yet claim "${fact.claim}" asserts full completion without recording the gap in verificationScope.checks / unchecked / environmentGaps.`);
  }
}
