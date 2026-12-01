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
const SEGMENT_TEST_RUNNER_RE = new RegExp([
  "^bun\\s+(?:test\\b|x\\s+(?:tsc|vitest|jest|playwright|mocha)\\b|run\\s+(?:test|check|typecheck|verify)[\\w:-]*\\b)",
  "^(?:npm|pnpm|yarn)\\s+(?:test\\b|run\\s+(?:test|check|typecheck|verify)[\\w:-]*\\b)",
  "^(?:npx\\s+)?(?:vitest|jest|mocha|ava|tap|tsc|ctest|rspec|phpunit)\\b",
  "^(?:npx\\s+)?(?:playwright\\s+test|cypress\\s+run)\\b", "^(?:pytest|py\\.test|tox|nox)\\b",
  "^python3?\\s+-m\\s+(?:pytest|unittest)\\b", "^node\\s+--test\\b", "^go\\s+test\\b",
  "^cargo\\s+(?:test|nextest|check)\\b", "^bundle\\s+exec\\s+rspec\\b", "^mvn\\s+(?:test|verify)\\b",
  "^gradle\\s+(?:test|check)\\b", "^dotnet\\s+test\\b", "^zig\\s+build\\s+test\\b", "^make\\s+(?:test|check)\\b",
].join("|"), "i");
const TEST_OUTPUT_FAILURE_RE = /(?:^|\n)\s*(?:\(fail\)\s|FAIL(?:ED)?\b[:\s])|\b[1-9]\d*\s+fail(?:ed|ures?)?\b/i;
const SHELL_PIPEFAIL_RE = /\bset\s+(?:-[A-Za-z]*o\s+pipefail|-o\s+pipefail)\b/;
const SHELL_ERREXIT_RE = /\bset\s+(?:-[A-Za-z]*e[A-Za-z]*\b|-o\s+errexit\b)/;
const SHELL_CONDITIONAL_RE = /\b(?:if|then|elif|else|fi|while|until|case)\b/;
const SHELL_BG_OP_RE = /(?:^|[^&>])&(?!&|>)/;
const LEADING_ENV_TOKEN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"]*)"|'([^']*)'|([^\s]+))(?:\s+|$)/;
const WRAPPER_ONLY_RE = /^(?:(?:time|nohup)\s+|timeout\s+(?:-\S+\s+)*\S+\s+)/;
const CD_STMT_RE = /^cd\s+(.+)$/, EXPORT_STMT_RE = /^export\s+(.+)$/;

function isTestRunnerSegment(rawSeg: string): boolean {
  const seg = rawSeg.trim().replace(/^[()]+|[()]+$/g, "").trim().replace(SEGMENT_ENV_PREFIX_RE, "").replace(SEGMENT_WRAPPER_PREFIX_RE, "").trim();
  return Boolean(seg && !NON_TEST_TRIVIAL_CMD_RE.test(seg) && SEGMENT_TEST_RUNNER_RE.test(seg));
}

function splitShellStatements(rawCommand: string): Array<{ prevOp: string | null; stmt: string; nextOp: string | null }> {
  const tokens = rawCommand.split(/(\&\&|\|\||;|\n)/), out: Array<{ prevOp: string | null; stmt: string; nextOp: string | null }> = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const stmt = (tokens[i] ?? "").trim();
    if (stmt) out.push({ prevOp: i > 0 ? (tokens[i - 1] ?? null) : null, stmt, nextOp: tokens[i + 1] ?? null });
  }
  return out;
}

function isVerifiableShellStage(rawCommand: string, matchStage: (stage: string) => boolean): boolean {
  const trimmed = rawCommand.trim();
  if (!trimmed || SHELL_CONDITIONAL_RE.test(trimmed) || SHELL_BG_OP_RE.test(trimmed)) return false;
  const statements = splitShellStatements(trimmed);
  let hasPipefail = false, hasErrexit = false;
  for (let i = 0; i < statements.length; i++) {
    const { prevOp, stmt, nextOp } = statements[i]!;
    if (SHELL_PIPEFAIL_RE.test(stmt)) hasPipefail = true;
    if (SHELL_ERREXIT_RE.test(stmt)) hasErrexit = true;
    const pipeStages = stmt.split("|"), hitIdx = pipeStages.findIndex(matchStage);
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

function buildCanonicalStageKey(rawStage: string, activeCd: string | null, exportedEnv: Readonly<Record<string, string>>): string {
  const { envs, rest } = parseEnvAssignments(rawStage.trim().replace(/^[()]+|[()]+$/g, "").trim());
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

function resolveCallShellInfo(call: ObservedToolCall, store: EnhanceStore): { cmd: string; statusOk: boolean; exitCode: number } | null {
  if (call.isBackgroundLaunch || (call.toolName !== "bash" && call.toolName !== "enhance_job")) return null;
  let cmd = call.command?.trim() ?? "", statusOk = !call.isError && (call.exitCode === undefined || call.exitCode === 0);
  let ec = typeof call.exitCode === "number" ? call.exitCode : 0;
  if (call.toolName === "enhance_job" && call.outputSnippet?.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(call.outputSnippet) as { status?: unknown; exitCode?: unknown; job?: { jobId?: unknown; command?: unknown; status?: unknown; exitCode?: unknown } };
      const st = parsed.status ?? parsed.job?.status, rawEc = parsed.exitCode ?? parsed.job?.exitCode;
      if (typeof rawEc === "number") ec = rawEc;
      if ((typeof st === "string" && st !== "completed") || ec !== 0) statusOk = false;
      if (!cmd && typeof parsed.job?.command === "string") cmd = parsed.job.command.trim();
      if (!cmd && typeof parsed.job?.jobId === "string") {
        const job = store.getJob(parsed.job.jobId);
        if (job) { cmd = job.command.trim(); if (job.status !== "completed" || job.exitCode !== 0) { statusOk = false; ec = job.exitCode ?? 1; } }
      }
    } catch {}
  }
  return cmd ? { cmd, statusOk, exitCode: ec } : null;
}

function classifyTestCall(call: ObservedToolCall, store: EnhanceStore, requiredCheckKeys?: ReadonlySet<string>): {
  kind: "passed" | "failed" | "unverifiable" | "none"; command?: string; keys?: string[]; exitCode?: number; outputShowedFailure?: boolean;
} {
  const info = resolveCallShellInfo(call, store);
  if (!info) return { kind: "none" };
  const { cmd, statusOk, exitCode } = info, recognized = isRecognizedTestCommand(cmd), stages = parseCommandStages(cmd);
  const runnerStages = stages.filter((s) => s.isRunner), mentionsRunner = recognized || runnerStages.length > 0;
  const matchedReqStages = requiredCheckKeys?.size ? stages.filter((s) => requiredCheckKeys.has(s.canonicalKey)) : [];
  const fullCanonical = extractUnderlyingTestCmd(cmd), fullMatchesReq = Boolean(requiredCheckKeys?.has(fullCanonical));
  if (!mentionsRunner && matchedReqStages.length === 0 && !fullMatchesReq) return { kind: "none" };
  const outputShowedFailure = hasTestFailureOutput(call.outputSnippet);
  const keys = [...new Set([...runnerStages.map((s) => s.canonicalKey), ...matchedReqStages.map((s) => s.canonicalKey), ...(fullMatchesReq ? [fullCanonical] : [])])];
  if (keys.length === 0) keys.push(fullCanonical);
  const reqVerifiable = matchedReqStages.length > 0
    ? matchedReqStages.every((ms) => isVerifiableShellStage(cmd, (rawSt) => rawSt.trim() === ms.rawStage))
    : fullMatchesReq ? isVerifiableShellStage(cmd, (rawSt) => rawSt.trim() === (stages[0]?.rawStage ?? cmd.trim())) : false;
  if (!(mentionsRunner ? recognized : reqVerifiable)) return { kind: "unverifiable", command: cmd, keys, exitCode: outputShowedFailure ? 1 : exitCode, outputShowedFailure };
  if (!statusOk || outputShowedFailure) return { kind: "failed", command: cmd, keys, exitCode: exitCode !== 0 ? exitCode : 1, outputShowedFailure };
  return { kind: "passed", command: cmd, keys, exitCode: 0 };
}

const READ_ONLY_OBSERVED_TOOLS = new Set(["read", "grep", "glob", "find", "ls"]);

export function verifyQaTestExecution(
  roleId: string, observedCalls: readonly ObservedToolCall[], after: ReadonlyMap<string, SnapshotEntry>,
  store: EnhanceStore, stageId?: string, requiredChecks?: readonly string[],
): VerificationEvidenceRecord[] {
  const currentTreeFp = computeSnapshotFingerprint(after);
  let lastMutationIdx = -1;
  observedCalls.forEach((c, i) => { if (!c.isError && (WRITE_TOOLS[c.toolName] || (!READ_ONLY_OBSERVED_TOOLS.has(c.toolName) && c.touchedPaths.length > 0))) lastMutationIdx = i; });
  const reqEntries = (requiredChecks ?? []).map((raw) => raw.trim()).filter(Boolean).map((raw) => ({ raw, key: extractUnderlyingTestCmd(raw) }));
  const requiredCheckKeys = new Set(reqEntries.map((r) => r.key));
  let sawPreMutationTest = false, sawStaleTest = false, sawUnverifiableTest = false, passedOnCurrentTree = 0;
  const latestByCmd = new Map<string, { status: "passed" | "failed" | "unverifiable"; command: string; exitCode: number; outputShowedFailure?: boolean }>();
  const evidenceRecords: VerificationEvidenceRecord[] = [];
  const toRecord = (c: ObservedToolCall, command: string, exitCode: number): VerificationEvidenceRecord => ({
    command, exitCode, outputSnippet: c.outputSnippet ?? c.summary ?? "",
    testedTreeFingerprint: c.testedTreeFingerprint ?? currentTreeFp, toolCallId: c.toolCallId,
    ...(c.stageId ?? stageId ? { stageId: c.stageId ?? stageId } : {}),
  });

  observedCalls.forEach((c, i) => {
    const cls = classifyTestCall(c, store, requiredCheckKeys);
    if (cls.kind === "none") return;
    const sameStage = !stageId || !c.stageId || c.stageId === stageId, cmd = cls.command!;
    const keys = cls.keys?.length ? cls.keys : [normalizeTestCmdKey(cmd)];
    if (cls.kind === "unverifiable") {
      sawUnverifiableTest = true;
      if (sameStage) {
        evidenceRecords.push(toRecord(c, cmd, cls.exitCode ?? 1));
        for (const key of keys) latestByCmd.set(key, { status: "unverifiable", command: cmd, exitCode: cls.exitCode ?? 1, outputShowedFailure: cls.outputShowedFailure });
      }
      return;
    }
    if (cls.kind === "failed") {
      if (sameStage) {
        evidenceRecords.push(toRecord(c, cmd, cls.exitCode ?? 1));
        for (const key of keys) latestByCmd.set(key, { status: "failed", command: cmd, exitCode: cls.exitCode ?? 1 });
      }
      return;
    }
    if (i <= lastMutationIdx) { sawPreMutationTest = true; return; }
    if (!sameStage || (c.testedTreeFingerprint && c.testedTreeFingerprint !== currentTreeFp)) { sawStaleTest = true; return; }
    evidenceRecords.push(toRecord(c, cmd, 0));
    for (const key of keys) latestByCmd.set(key, { status: "passed", command: cmd, exitCode: 0 });
    passedOnCurrentTree += 1;
  });

  const stillBlocking = [...latestByCmd.values()].filter((v) => v.status !== "passed");
  if (stillBlocking.length > 0) {
    const details = stillBlocking.map((f) => f.status === "unverifiable" ? `"${f.command}" (${f.outputShowedFailure ? "masked failure / unverifiable pipe" : "masked or unverifiable exit status"})` : `"${f.command}" (exit=${f.exitCode})`).join(", ");
    throw new Error(`Role "${roleId}" cannot submit verdict="ready": failing or unverifiable test command(s) were not re-run cleanly to pass: ${details}.`);
  }
  if (reqEntries.length > 0) {
    const unmet = reqEntries.filter((req) => latestByCmd.get(req.key)?.status !== "passed");
    if (unmet.length > 0) throw new Error(`Role "${roleId}" cannot submit verdict="ready": required check(s) were not verified on the current workspace state: ${unmet.map((u) => `"${u.raw}"`).join(", ")}.`);
  }
  if (passedOnCurrentTree === 0) {
    if (sawUnverifiableTest) throw new Error(`Role "${roleId}" cannot submit verdict="ready": test command exit status was masked or unverifiable (avoid piping tests into tee/tail without "set -o pipefail", avoid "|| true" or trailing commands, and ensure zero failing tests).`);
    if (sawPreMutationTest) throw new Error(`Role "${roleId}" modified files after the last test execution; re-run tests against the final workspace state before submitting verdict="ready".`);
    if (sawStaleTest) throw new Error(`Role "${roleId}" workspace changed after the last verified test execution (or only prior-stage tests were observed); re-run tests against the current workspace state before submitting verdict="ready".`);
    throw new Error(`Role "${roleId}" cannot submit verdict="ready" without a completed zero-exit test command in this turn (e.g. bun test, pytest, npm test, vitest, go test, cargo test; background launches and non-test shell commands like pwd/ls do not qualify).`);
  }
  return evidenceRecords;
}

const stripTrailingEvidenceNotes = (rawRef: string): string =>
  rawRef.trim().replace(/\s+\([^)]*\)\s*$/, "").replace(/\s+(?:—|--)\s+[\s\S]*$/, "").replace(/\s*(?:;\s+|；)[\s\S]*$/, "").replace(/\s+§[\s\S]*$/, "").replace(/\s+\([^)]*\)\s*$/, "").trim();

export function extractEvidenceLineRange(rawRef: string): { start: number; end: number; malformed?: boolean } | null {
  const cleaned = stripTrailingEvidenceNotes(rawRef).replace(/:(?:raw|summary)$/i, "").trim();
  const m = /#L(\d+)(?:-L?(\d+))?$/i.exec(cleaned) ?? /:(\d+)(?:-(\d+))?(?::\d+)?$/.exec(cleaned);
  if (!m) return null;
  const start = Number(m[1]), end = m[2] ? Number(m[2]) : start;
  return { start, end, malformed: start < 1 || end < start };
}

export function stripEvidenceSelectorAndNotes(rawRef: string): string {
  let s = stripTrailingEvidenceNotes(rawRef), prev = "";
  while (s && s !== prev) { prev = s; s = s.replace(/:(?:raw|summary)$/i, "").replace(/#L\d+(?:-L?\d+)?$/i, "").replace(/:\d+(?:-\d+)?(?::\d+)?$/i, "").trim(); }
  return s;
}

export function countFileLines(filePath: string): number {
  const raw = readFileSync(filePath, "utf8");
  if (raw.length === 0) return 0;
  return (raw.endsWith("\n") ? raw.slice(0, -1) : raw).replace(/\r/g, "").split("\n").length;
}
