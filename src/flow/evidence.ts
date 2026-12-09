import { commandSucceeded, isCommandObservation, jobResult, jobTestedTree } from "../core/command-observation.ts";
import { readFileSync } from "node:fs";
import { computeSnapshotFingerprint, type SnapshotEntry } from "../core/fs.ts";
import { WRITE_TOOLS } from "../core/policy.ts";
import type { EnhanceStore } from "../core/store.ts";
import type { ObservedToolCall, VerificationEvidenceRecord } from "../core/types.ts";
export { verifyAlgoDeliverables } from "./algo-evidence.ts";

export const MAX_LINE_CHECK_BYTES = 32 * 1024 * 1024;
const SEGMENT_ENV_PREFIX_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)*/;
const SEGMENT_WRAPPER_PREFIX_RE = /^(?:(?:time|nohup)\s+|timeout\s+(?:-\S+\s+)*\S+\s+|env\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)*/;
const NON_TEST_TRIVIAL_CMD_RE = /^(?:echo|printf|cat|ls|pwd|true|false|sleep|cd|export|unset|whoami|date|uname)\b/i;
const EXPLORATORY_INSPECT_CMD_RE = /^(?:ls|find|stat|cat|head|tail|wc|sort|uniq|cut|tr|grep|egrep|fgrep|rg|sed|awk|file|du|df|pwd|echo|printf|which|type|dirname|basename|realpath|readlink|shasum|sha256sum|md5|md5sum|cksum|tree|xargs|tee|nl|column|true|false|sleep|cd|export|unset|whoami|date|uname)\b/i;
const SEGMENT_TEST_RUNNER_RE = new RegExp([
  "^(?:bunx|bun\\s+x)\\s+(?:tsc|vitest|jest|playwright|mocha)\\b",
  "^bun\\s+(?:test\\b|run\\s+(?:test|check|typecheck|verify|unit|e2e|lint)[\\w:-]*\\b)",
  "^(?:npm|pnpm|yarn)\\s+(?:test\\b|exec\\s+(?:vitest|jest|tsc|playwright|mocha)\\b|run\\s+(?:test|check|typecheck|verify|unit|e2e|lint)[\\w:-]*\\b)",
  "^(?:npx\\s+)?(?:vitest|jest|mocha|ava|tap|tsc|ctest|rspec|phpunit)\\b",
  "^(?:npx\\s+)?(?:playwright\\s+test|cypress\\s+run)\\b",
  "^(?:(?:uv|poetry|pipenv)\\s+run\\s+)?(?:(?:[\\w./-]+/)?\\.?venv/bin/)?(?:pytest|py\\.test|tox|nox)\\b",
  "^(?:(?:uv|poetry|pipenv)\\s+run\\s+)?(?:(?:[\\w./-]+/)?\\.?venv/bin/)?python3?\\s+-m\\s+(?:pytest|unittest)\\b",
  "^node\\s+--test\\b", "^deno\\s+test\\b", "^go\\s+test\\b",
  "^cargo\\s+(?:test|nextest|check)\\b", "^bundle\\s+exec\\s+rspec\\b", "^mvn\\s+(?:test|verify)\\b",
  "^gradle\\s+(?:test|check)\\b", "^dotnet\\s+test\\b", "^zig\\s+build\\s+test\\b", "^make\\s+(?:test|check)\\b",
].join("|"), "i");
const TEST_OUTPUT_FAILURE_RE = /(?:^|\n)\s*(?:\(fail\)\s|FAIL(?:ED)?\b[:\s])|\b[1-9]\d*\s+fail(?:ed|ures?)?\b/i;
const SHELL_PIPEFAIL_ON_RE = /^set\s+(?:-[A-Za-z]*o\s+pipefail|-o\s+pipefail)\b/;
const SHELL_PIPEFAIL_OFF_RE = /^set\s+\+o\s+pipefail\b/;
const SHELL_ERREXIT_ON_RE = /^set\s+(?:-[A-Za-z]*e[A-Za-z]*\b|-o\s+errexit\b)/;
const SHELL_ERREXIT_OFF_RE = /^set\s+(?:\+[A-Za-z]*e[A-Za-z]*\b|\+o\s+errexit\b)/;
const SHELL_CONDITIONAL_RE = /\b(?:if|then|elif|else|fi|while|until|case)\b/;
const SHELL_BG_OP_RE = /(?:^|[^&>])&(?!&|>)/;
const LEADING_ENV_TOKEN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"]*)"|'([^']*)'|([^\s]+))(?:\s+|$)/;
const WRAPPER_ONLY_RE = /^(?:(?:time|nohup)\s+|timeout\s+(?:-\S+\s+)*\S+\s+)/;
const CD_STMT_RE = /^cd\s+(.+)$/, EXPORT_STMT_RE = /^export\s+(.+)$/;

const stripSegmentPrefixes = (rawSeg: string): string =>
  rawSeg.trim().replace(/^[()]+|[()]+$/g, "").trim().replace(SEGMENT_ENV_PREFIX_RE, "").replace(SEGMENT_WRAPPER_PREFIX_RE, "").trim();

function isTestRunnerSegment(rawSeg: string): boolean {
  const seg = stripSegmentPrefixes(rawSeg);
  return Boolean(seg && !NON_TEST_TRIVIAL_CMD_RE.test(seg) && SEGMENT_TEST_RUNNER_RE.test(seg));
}

function isSubstantiveCommandSegment(rawSeg: string): boolean {
  const seg = stripSegmentPrefixes(rawSeg);
  return Boolean(seg && !NON_TEST_TRIVIAL_CMD_RE.test(seg) && !EXPLORATORY_INSPECT_CMD_RE.test(seg));
}

function stripQuotedShellLiterals(raw: string): string {
  let out = "", quote: "'" | '"' | null = null, esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (esc) { esc = false; out += " "; continue; }
    if (ch === "\\" && quote !== "'") { esc = true; out += " "; continue; }
    if (quote) {
      if (ch === quote) quote = null;
      out += " ";
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; out += " "; continue; }
    out += ch;
  }
  return out;
}

function splitShellStatements(rawCommand: string): Array<{ prevOp: string | null; stmt: string; nextOp: string | null }> {
  const out: Array<{ prevOp: string | null; stmt: string; nextOp: string | null }> = [];
  let quote: "'" | '"' | null = null, esc = false, start = 0, prevOp: string | null = null;
  const pushStmt = (end: number, nextOp: string | null) => {
    const stmt = rawCommand.slice(start, end).trim();
    if (stmt) out.push({ prevOp, stmt, nextOp });
    prevOp = nextOp;
  };
  for (let i = 0; i < rawCommand.length; i++) {
    const ch = rawCommand[i]!;
    if (esc) { esc = false; continue; }
    if (ch === "\\" && quote !== "'") { esc = true; continue; }
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    const two = rawCommand.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      pushStmt(i, two);
      i += 1;
      start = i + 1;
    } else if (ch === ";" || ch === "\n") {
      pushStmt(i, ch);
      start = i + 1;
    }
  }
  pushStmt(rawCommand.length, null);
  return out;
}

function splitShellPipeStages(stmt: string): string[] {
  const stages: string[] = [];
  let quote: "'" | '"' | null = null, esc = false, start = 0;
  for (let i = 0; i < stmt.length; i++) {
    const ch = stmt[i]!;
    if (esc) { esc = false; continue; }
    if (ch === "\\" && quote !== "'") { esc = true; continue; }
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "|" && stmt[i + 1] !== "|" && stmt[i - 1] !== "|") {
      stages.push(stmt.slice(start, i));
      start = i + 1;
    }
  }
  stages.push(stmt.slice(start));
  return stages;
}

function isVerifiableShellStage(rawCommand: string, matchStage: (stage: string) => boolean): boolean {
  const trimmed = rawCommand.trim();
  const unquoted = stripQuotedShellLiterals(trimmed);
  if (!trimmed || SHELL_CONDITIONAL_RE.test(unquoted) || SHELL_BG_OP_RE.test(unquoted)) return false;
  const statements = splitShellStatements(trimmed);
  let hasPipefail = false, hasErrexit = false;
  for (let i = 0; i < statements.length; i++) {
    const { prevOp, stmt, nextOp } = statements[i]!;
    if (SHELL_PIPEFAIL_ON_RE.test(stmt)) hasPipefail = true;
    else if (SHELL_PIPEFAIL_OFF_RE.test(stmt)) hasPipefail = false;
    if (SHELL_ERREXIT_ON_RE.test(stmt)) hasErrexit = true;
    else if (SHELL_ERREXIT_OFF_RE.test(stmt)) hasErrexit = false;
    const pipeStages = splitShellPipeStages(stmt), hitIdx = pipeStages.findIndex(matchStage);
    if (hitIdx < 0 || (hitIdx < pipeStages.length - 1 && !hasPipefail) || prevOp === "||" || nextOp === "||") continue;
    let maskedLater = false;
    for (let j = i; j < statements.length; j++) {
      const op = statements[j]!.nextOp;
      if (op === "||" || ((op === ";" || op === "\n") && j < statements.length - 1 && !hasErrexit)) { maskedLater = true; break; }
    }
    if (!maskedLater) return true;
  }
  return false;
}

export const isRecognizedTestCommand = (rawCommand: string): boolean => isVerifiableShellStage(rawCommand, isTestRunnerSegment);
export const hasTestFailureOutput = (output?: string | null): boolean => Boolean(output && TEST_OUTPUT_FAILURE_RE.test(output));
const normalizeTestCmdKey = (cmd: string): string => cmd.trim().replace(/\s+/g, " ");

function parseEnvAssignments(raw: string): { envs: Record<string, string>; rest: string } {
  const envs: Record<string, string> = {};
  let rest = raw.trim();
  while (rest) {
    if (rest.startsWith("env ")) { rest = rest.slice(4).trim(); continue; }
    const wrapper = WRAPPER_ONLY_RE.exec(rest);
    if (wrapper) { rest = rest.slice(wrapper[0].length).trim(); continue; }
    const m = LEADING_ENV_TOKEN_RE.exec(rest);
    if (!m) break;
    envs[m[1]!] = m[2] ?? m[3] ?? m[4] ?? "";
    rest = rest.slice(m[0].length).trim();
  }
  return { envs, rest };
}

function formatCanonicalEnvPrefix(envs: Record<string, string>): string {
  const keys = Object.keys(envs).sort();
  return keys.length === 0 ? "" : keys.map((k) => (/\s/.test(envs[k]!) ? `${k}="${envs[k]!}"` : `${k}=${envs[k]!}`)).join(" ");
}

const HARMLESS_STREAM_REDIR_RE = /(?:^|\s)(?:2>&1|1>&2|>&2|&>\s*\/dev\/null|[12]?>\s*\/dev\/null)(?=\s|$)/g;
const stripHarmlessRedirs = (cmd: string): string => cmd.replace(HARMLESS_STREAM_REDIR_RE, " ").trim();

function buildCanonicalStageKey(rawStage: string, activeCd: string | null, exportedEnv: Readonly<Record<string, string>>): string {
  const { envs, rest } = parseEnvAssignments(stripHarmlessRedirs(rawStage.trim().replace(/^[()]+|[()]+$/g, "").trim()));
  const envPrefix = formatCanonicalEnvPrefix({ ...exportedEnv, ...envs });
  const cmdPart = normalizeTestCmdKey(envPrefix ? `${envPrefix} ${rest}` : rest);
  return activeCd ? `cd ${normalizeTestCmdKey(activeCd)} && ${cmdPart}` : cmdPart;
}

interface ParsedCommandStage { rawStage: string; canonicalKey: string; isRunner: boolean }

function parseCommandStages(rawCommand: string): ParsedCommandStage[] {
  const exportedEnv: Record<string, string> = {}, stages: ParsedCommandStage[] = [];
  let activeCd: string | null = null;
  for (const { stmt } of splitShellStatements(rawCommand)) {
    const trimmed = stmt.trim().replace(/^[()]+|[()]+$/g, "").trim();
    if (!trimmed) continue;
    if (!trimmed.includes("|")) {
      const cdMatch = CD_STMT_RE.exec(trimmed); if (cdMatch) { activeCd = cdMatch[1]!.trim(); continue; }
      const expMatch = EXPORT_STMT_RE.exec(trimmed); if (expMatch) { Object.assign(exportedEnv, parseEnvAssignments(expMatch[1]!).envs); continue; }
    }
    for (const rawStage of stmt.split("|")) {
      const s = rawStage.trim();
      if (s) stages.push({ rawStage: s, canonicalKey: buildCanonicalStageKey(s, activeCd, exportedEnv), isRunner: isTestRunnerSegment(s) });
    }
  }
  return stages;
}

export function extractUnderlyingTestCmd(rawCommand: string): string {
  const stages = parseCommandStages(rawCommand), runnerKeys = stages.filter((s) => s.isRunner).map((s) => s.canonicalKey);
  if (runnerKeys.length > 0) return normalizeTestCmdKey(runnerKeys.join(" && "));
  return stages[0]?.canonicalKey ? normalizeTestCmdKey(stages[0].canonicalKey) : normalizeTestCmdKey(rawCommand);
}

export function resolveJobExecution(call: ObservedToolCall, store: EnhanceStore, mandate?: { id: string; rev: number } | null) {
  const reported = jobResult(call.outputSnippet);
  const id = call.jobId ?? reported?.jobId;
  const job = id && store.getJob(id);
  if (!job || !isCommandObservation(call) || !job.executionTreeFingerprint
      || jobTestedTree(job) !== call.testedTreeFingerprint || !job.endedAt
      || !["completed", "failed"].includes(job.status) || !Number.isInteger(job.exitCode) || job.exitCode !== call.exitCode
      || (call.command && call.command.trim() !== job.command.trim())
      || (reported && (reported.jobId !== id || reported.status !== job.status || reported.exitCode !== job.exitCode))
      || (mandate !== undefined && (mandate?.id !== job.mandateId || mandate?.rev !== job.mandateRev))) return;
  return job;
}

function resolveCallShellInfo(call: ObservedToolCall, store: EnhanceStore) {
  if (!isCommandObservation(call)) return null;
  if (call.toolName === "enhance_job") {
    const job = resolveJobExecution(call, store);
    return job ? { cmd: job.command.trim(), statusOk: job.status === "completed" && commandSucceeded(call), exitCode: job.exitCode! } : null;
  }
  return call.command?.trim() ? { cmd: call.command.trim(), statusOk: commandSucceeded(call), exitCode: call.exitCode ?? 0 } : null;
}

export function classifyTestCall(call: ObservedToolCall, store: EnhanceStore, requiredCheckKeys?: ReadonlySet<string>, anyCommand = false): {
  kind: "passed" | "failed" | "unverifiable" | "none"; command?: string; keys?: string[]; exitCode?: number; outputShowedFailure?: boolean;
} {
  const info = resolveCallShellInfo(call, store);
  if (!info) return { kind: "none" };
  const { cmd, statusOk, exitCode } = info, recognizedTest = isRecognizedTestCommand(cmd), stages = parseCommandStages(cmd);
  const runnerStages = stages.filter((s) => s.isRunner), mentionsRunner = recognizedTest || runnerStages.length > 0;
  const substantive = anyCommand && stages.some((s) => isSubstantiveCommandSegment(s.rawStage));
  const verifiableAny = anyCommand && isVerifiableShellStage(cmd, isSubstantiveCommandSegment);
  const matchedReqStages = requiredCheckKeys?.size ? stages.filter((s) => requiredCheckKeys.has(s.canonicalKey)) : [];
  const fullCanonical = extractUnderlyingTestCmd(cmd), fullMatchesReq = Boolean(requiredCheckKeys?.has(fullCanonical));
  if (!mentionsRunner && !substantive && matchedReqStages.length === 0 && !fullMatchesReq) return { kind: "none" };
  const outputShowedFailure = mentionsRunner
    ? Boolean(call.outputShowedFailure || hasTestFailureOutput(call.outputSnippet) || hasTestFailureOutput(call.outputTail))
    : false;
  const keys = [...new Set([...runnerStages.map((s) => s.canonicalKey), ...matchedReqStages.map((s) => s.canonicalKey), ...(fullMatchesReq || substantive ? [fullCanonical] : [])])];
  if (keys.length === 0) keys.push(fullCanonical);
  const reqVerifiable = matchedReqStages.length > 0
    ? matchedReqStages.every((ms) => isVerifiableShellStage(cmd, (rawSt) => rawSt.trim() === ms.rawStage))
    : fullMatchesReq ? isVerifiableShellStage(cmd, (rawSt) => rawSt.trim() === (stages[0]?.rawStage ?? cmd.trim())) : false;
  const verifiable = mentionsRunner ? recognizedTest : (substantive ? verifiableAny : reqVerifiable);
  if (!verifiable) return { kind: "unverifiable", command: cmd, keys, exitCode: outputShowedFailure ? 1 : exitCode, outputShowedFailure };
  if (!statusOk || outputShowedFailure) return { kind: "failed", command: cmd, keys, exitCode: exitCode !== 0 ? exitCode : 1, outputShowedFailure };
  return { kind: "passed", command: cmd, keys, exitCode: 0 };
}

const READ_ONLY_OBSERVED_TOOLS = new Set(["read", "grep", "glob", "find", "ls"]);

function verifyShellExecutionGate(
  roleId: string, observedCalls: readonly ObservedToolCall[], after: ReadonlyMap<string, SnapshotEntry>,
  store: EnhanceStore, stageId: string | undefined, requiredChecks: readonly string[] | undefined, anyCommand: boolean,
): VerificationEvidenceRecord[] {
  const currentTreeFp = computeSnapshotFingerprint(after);
  let lastMutationIdx = -1;
  observedCalls.forEach((c, i) => { if (!c.isError && (WRITE_TOOLS[c.toolName] || (!READ_ONLY_OBSERVED_TOOLS.has(c.toolName) && c.touchedPaths.length > 0))) lastMutationIdx = i; });
  const reqEntries = (requiredChecks ?? []).map((raw) => raw.trim()).filter(Boolean).map((raw) => ({ raw, key: extractUnderlyingTestCmd(raw) }));
  const requiredCheckKeys = new Set(reqEntries.map((r) => r.key));
  let sawPreMutationTest = false, sawStaleTest = false, sawUnverifiableTest = false, passedOnCurrentTree = 0;
  const latestByCmd = new Map<string, {
    status: "passed" | "failed" | "unverifiable";
    command: string;
    canonicalKey: string;
    exitCode: number;
    outputShowedFailure?: boolean;
    beforeMutation?: boolean;
  }>();
  const evidenceRecords: VerificationEvidenceRecord[] = [];
  const toRecord = (c: ObservedToolCall, command: string, exitCode: number): VerificationEvidenceRecord => ({
    ...(c.metrics ? { metrics: c.metrics } : {}),
    command, exitCode, outputSnippet: c.outputSnippet ?? c.summary ?? "",
    testedTreeFingerprint: c.testedTreeFingerprint ?? currentTreeFp, toolCallId: c.toolCallId,
    ...(c.stageId ?? stageId ? { stageId: c.stageId ?? stageId } : {}),
  });

  observedCalls.forEach((c, i) => {
    const cls = classifyTestCall(c, store, requiredCheckKeys, anyCommand);
    if (cls.kind === "none") return;
    const sameStage = !stageId || !c.stageId || c.stageId === stageId, cmd = cls.command!;
    const keys = cls.keys?.length ? cls.keys : [normalizeTestCmdKey(cmd)];
    if (cls.kind === "unverifiable") {
      sawUnverifiableTest = true;
      if (sameStage) {
        evidenceRecords.push(toRecord(c, cmd, cls.exitCode ?? 1));
        for (const key of keys) latestByCmd.set(key, { status: "unverifiable", command: cmd, canonicalKey: key, exitCode: cls.exitCode ?? 1, outputShowedFailure: cls.outputShowedFailure });
      }
      return;
    }
    if (cls.kind === "failed") {
      if (sameStage) {
        evidenceRecords.push(toRecord(c, cmd, cls.exitCode ?? 1));
        for (const key of keys) latestByCmd.set(key, { status: "failed", command: cmd, canonicalKey: key, exitCode: cls.exitCode ?? 1, beforeMutation: i <= lastMutationIdx });
      }
      return;
    }
    if (i <= lastMutationIdx) { sawPreMutationTest = true; return; }
    if (!sameStage || (c.testedTreeFingerprint && c.testedTreeFingerprint !== currentTreeFp)) { sawStaleTest = true; return; }
    evidenceRecords.push(toRecord(c, cmd, 0));
    for (const key of keys) latestByCmd.set(key, { status: "passed", command: cmd, canonicalKey: key, exitCode: 0 });
    passedOnCurrentTree += 1;
  });

  const label = anyCommand ? "verification command" : "test";
  const passedCmds = [...latestByCmd.values()].filter((v) => v.status === "passed").map((v) => v.canonicalKey);
  const coveredByBroaderPass = (f: { status: string; canonicalKey: string; beforeMutation?: boolean }): boolean =>
    f.status === "failed" && f.beforeMutation === true && !requiredCheckKeys.has(f.canonicalKey)
    && passedCmds.some((p) => f.canonicalKey.startsWith(`${p} `));
  const stillBlocking = [...latestByCmd.values()].filter((v) => v.status !== "passed" && !coveredByBroaderPass(v));
  if (stillBlocking.length > 0) {
    const details = stillBlocking.map((f) => f.status === "unverifiable"
      ? `"${f.command}" (${f.outputShowedFailure ? "masked failure / unverifiable pipe" : "masked or unverifiable exit status"}; re-run cleanly without pipe/masking as: "${f.canonicalKey}")`
      : `"${f.command}" (exit=${f.exitCode}; fix failure and re-run "${f.canonicalKey}" cleanly)`).join(", ");
    const passHint = passedCmds.length > 0 ? ` (already passed cleanly: ${passedCmds.join(", ")})` : "";
    throw new Error(`Role "${roleId}" cannot submit verdict="ready": failing or unverifiable ${label}(s) were not re-run cleanly to pass: ${details}${passHint}.`);
  }
  if (reqEntries.length > 0) {
    const unmet = reqEntries.filter((req) => latestByCmd.get(req.key)?.status !== "passed");
    if (unmet.length > 0) throw new Error(`Role "${roleId}" cannot submit verdict="ready": required check(s) were not verified on the current workspace state: ${unmet.map((u) => `"${u.raw}"`).join(", ")}.`);
  }
  if (passedOnCurrentTree === 0) {
    if (sawUnverifiableTest) throw new Error(`Role "${roleId}" cannot submit verdict="ready": ${label} exit status was masked or unverifiable (avoid piping into tee/tail without "set -o pipefail", avoid "|| true" or trailing commands, and ensure zero failures).`);
    if (sawPreMutationTest) throw new Error(`Role "${roleId}" modified files after the last ${label} execution; re-run verification against the final workspace state before submitting verdict="ready".`);
    if (sawStaleTest) throw new Error(`Role "${roleId}" workspace changed after the last verified ${label} execution (or only prior-stage runs were observed); re-run against the current workspace state before submitting verdict="ready".`);
    throw new Error(anyCommand
      ? `Role "${roleId}" cannot submit verdict="ready" without a completed zero-exit verification command in this turn (e.g. a Python/Node check script, ffprobe, data validator, or test runner; trivial commands like pwd/ls/echo and background launches do not qualify).`
      : `Role "${roleId}" cannot submit verdict="ready" without a completed zero-exit test command in this turn (e.g. bun test, pytest, npm test, vitest, go test, cargo test; background launches and non-test shell commands like pwd/ls do not qualify).`);
  }
  return evidenceRecords;
}

export const verifyQaTestExecution = (
  roleId: string, observedCalls: readonly ObservedToolCall[], after: ReadonlyMap<string, SnapshotEntry>,
  store: EnhanceStore, stageId?: string, requiredChecks?: readonly string[],
): VerificationEvidenceRecord[] => verifyShellExecutionGate(roleId, observedCalls, after, store, stageId, requiredChecks, false);

export const verifyCommandExecutionEvidence = (
  roleId: string, observedCalls: readonly ObservedToolCall[], after: ReadonlyMap<string, SnapshotEntry>,
  store: EnhanceStore, stageId?: string, requiredChecks?: readonly string[],
): VerificationEvidenceRecord[] => verifyShellExecutionGate(roleId, observedCalls, after, store, stageId, requiredChecks, true);

const stripTrailingEvidenceNotes = (rawRef: string): string =>
  rawRef.trim().replace(/\s+\([^)]*\)\s*$/, "").replace(/\s+(?:—|--)\s+[\s\S]*$/, "").replace(/\s*(?:;\s+|；)[\s\S]*$/, "").replace(/\s+§[\s\S]*$/, "").replace(/\s+\([^)]*\)\s*$/, "").trim();

const HASH_LINE_LIST_RE = /#(L\d+(?:-L?\d+)?(?:\s*,\s*L?\d+(?:-L?\d+)?)*)$/i;
const COLON_LINE_LIST_RE = /:(\d+(?:-\d+)?(?:\s*,\s*\d+(?:-\d+)?)*)(?::\d+)?$/;

export function extractEvidenceLineRanges(rawRef: string): Array<{ start: number; end: number; malformed?: boolean }> {
  const cleaned = stripTrailingEvidenceNotes(rawRef).replace(/:(?:raw|summary)$/i, "").trim();
  const match = HASH_LINE_LIST_RE.exec(cleaned) ?? COLON_LINE_LIST_RE.exec(cleaned);
  if (!match) return [];
  return match[1]!.split(",").map((part) => {
    const m = /^L?(\d+)(?:-L?(\d+))?$/i.exec(part.trim());
    if (!m) return { start: 0, end: 0, malformed: true };
    const start = Number(m[1]), end = m[2] ? Number(m[2]) : start;
    return { start, end, malformed: start < 1 || end < start };
  });
}

export function extractEvidenceLineRange(rawRef: string): { start: number; end: number; malformed?: boolean } | null {
  const ranges = extractEvidenceLineRanges(rawRef);
  if (!ranges.length) return null;
  const bad = ranges.find((r) => r.malformed);
  return bad ?? { start: Math.min(...ranges.map((r) => r.start)), end: Math.max(...ranges.map((r) => r.end)), malformed: false };
}

export function stripEvidenceSelectorAndNotes(rawRef: string): string {
  let s = stripTrailingEvidenceNotes(rawRef), prev = "";
  while (s && s !== prev) {
    prev = s;
    s = s.replace(/:(?:raw|summary)$/i, "").replace(HASH_LINE_LIST_RE, "").replace(COLON_LINE_LIST_RE, "").trim();
  }
  return s;
}

const COMPOUND_REF_LIKE_RE = /^(?:https?:\/\/|call_|@|consultation:)|(?::\d|#L\d|\.[A-Za-z0-9]{1,8}(?:$|[:#\s(—-]))/i;

export function splitCompoundEvidenceRefs(rawRef: string): string[] | null {
  const trimmed = rawRef.trim();
  if (!trimmed || /^https?:\/\/\S+$/i.test(trimmed)) return null;
  if (/\s+\+\s+/.test(trimmed)) {
    const parts = trimmed.split(/\s+\+\s+/).map((p) => p.trim()).filter(Boolean);
    return parts.length >= 2 && parts.length <= 8 ? parts : null;
  }
  if (/[;；]/.test(trimmed)) {
    const parts = trimmed.split(/\s*[;；]\s*/).map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2 && parts.length <= 8 && parts.every((p) => COMPOUND_REF_LIKE_RE.test(p))) {
      return parts;
    }
  }
  return null;
}

export function countFileLines(filePath: string): number {
  const raw = readFileSync(filePath, "utf8");
  if (raw.length === 0) return 0;
  return (raw.endsWith("\n") ? raw.slice(0, -1) : raw).replace(/\r/g, "").split("\n").length;
}

const TASK_MISSING_TOOL_RE = /\bTool\s+["'`]?([a-zA-Z0-9_.:-]+)["'`]?\s+(?:not\s+found|is\s+not\s+available|unavailable)\b|\bUnknown\s+tool\s*[:=]\s*["'`]?([a-zA-Z0-9_.:-]+)["'`]?/i;
export interface TaskToolGapFinding { toolCallId: string; missingTool: string; subagentRole?: string; detail: string }

export function findUnresolvedTaskToolGaps(observedCalls: readonly ObservedToolCall[]): TaskToolGapFinding[] {
  const findings: TaskToolGapFinding[] = [];
  for (let i = 0; i < observedCalls.length; i++) {
    const c = observedCalls[i]!;
    if (c.toolName !== "task") continue;
    const text = [c.outputSnippet ?? "", c.subagentSummary ?? "", c.summary ?? ""].join("\n");
    const m = TASK_MISSING_TOOL_RE.exec(text);
    const missingTool = (m?.[1] ?? m?.[2] ?? "").trim();
    if (!m || !missingTool) continue;
    const later = observedCalls.slice(i + 1);
    const recovered = later.some((lc) =>
      (!lc.isError && lc.toolName === missingTool)
      || (!lc.isError && lc.toolName !== "task" && (Boolean(WRITE_TOOLS[lc.toolName]) || lc.toolName === "bash" || lc.toolName === "enhance_job" || lc.touchedPaths.length > 0))
      || (lc.toolName === "task" && !lc.isError && !TASK_MISSING_TOOL_RE.test([lc.outputSnippet ?? "", lc.subagentSummary ?? "", lc.summary ?? ""].join("\n"))),
    );
    if (!recovered) findings.push({ toolCallId: c.toolCallId, missingTool, ...(c.subagentRole ? { subagentRole: c.subagentRole } : {}), detail: m[0] });
  }
  return findings;
}
