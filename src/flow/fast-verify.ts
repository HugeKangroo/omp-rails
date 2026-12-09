import { spawn, spawnSync } from "node:child_process";
import { lstatSync, statSync, type Stats } from "node:fs";
import path from "node:path";
import { runWithDiagnostic } from "../core/diagnostics.ts";
import { docPatternAlternatives } from "../core/doc-approval.ts";
import {
  diffSnapshots, matchesGlobList, normalizeRelPath, resolveSafeTargetRealpath,
  snapshotWorkspace, type SnapshotEntry,
} from "../core/fs.ts";
import { isRoleReadOnly, roleAllowsBash, WRITE_TOOLS } from "../core/policy.ts";
import { staticPrefixOfGlob, validateScopePattern } from "../core/scope.ts";
import { collectProjectOverrideFiles, PLUGIN_NAME, readJsonRecord } from "../core/settings.ts";
import { cleanToolResultText } from "../core/tool-observation.ts";
import type { HandoffVerdict, ObservedToolCall, RoleSpec } from "../core/types.ts";

export interface FastVerifyRule {
  id: string;
  command: string;
  when?: readonly string[];
  label?: string;
  timeoutSec: number;
}

export interface FastVerifyRunEntry {
  id: string;
  command: string;
  exitCode: number;
  skippedAlreadyVerified?: boolean;
  outputTail?: string;
}

export interface FastVerifyFailure {
  id: string;
  label?: string;
  command: string;
  exitCode: number;
  timedOut: boolean;
  outputTail: string;
}

export interface FastVerifyOutcome {
  ok: boolean;
  ran: FastVerifyRunEntry[];
  failed?: FastVerifyFailure;
}

const MAX_FAST_VERIFY_RULES = 5;
const MAX_COMMAND_CHARS = 500;
const MAX_OUTPUT_TAIL_CHARS = 800;
const DEFAULT_TIMEOUT_SEC = 30;
const MIN_TIMEOUT_SEC = 5;
const MAX_TIMEOUT_SEC = 120;
const SAFE_NON_MUTATING_TOOLS = new Set([
  "read", "grep", "glob", "find", "ls", "view_file", "list_dir", "web_search", "web_fetch", "fetch",
]);

function pathStat(file: string, follow = false): Stats | undefined {
  try { return (follow ? statSync : lstatSync)(file, { throwIfNoEntry: false }); } catch { return undefined; }
}

function relativeGlob(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = normalizeRelPath(raw);
  if (validateScopePattern(value) || path.win32.parse(value).root || /[\x00-\x1f]/.test(value)) return null;
  const normalized = path.posix.normalize(value);
  return normalized === "." || normalized === "./" ? null : normalized;
}

function parseWhenGlobs(raw: unknown, cwd: string): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out = new Set<string>();
  for (const item of raw) {
    const pattern = typeof item === "string" ? relativeGlob(item.trim()) : null;
    if (!pattern || /(?:^|[/{,])\.\.(?=$|[/},])|[{,](?:\/|[a-z]:\/)/i.test(pattern)) return null;
    for (const branch of docPatternAlternatives(pattern) ?? [pattern]) {
      if (!relativeGlob(branch)) return null;
      const prefix = staticPrefixOfGlob(branch);
      if (prefix && resolveSafeTargetRealpath(cwd, prefix).escapesWorkspace) return null;
    }
    out.add(pattern);
  }
  return [...out];
}

function parseFastVerifyRule(raw: unknown, index: number, cwd: string): FastVerifyRule | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const command = typeof rec.command === "string" ? rec.command.trim() : "";
  if (!command || command.length > MAX_COMMAND_CHARS || /[\x00\r\n]/.test(command)) return null;
  if (rec.id !== undefined && (typeof rec.id !== "string" || !rec.id.trim())) return null;
  if (rec.label !== undefined && typeof rec.label !== "string") return null;
  if (rec.timeoutSec !== undefined && (typeof rec.timeoutSec !== "number" || !Number.isFinite(rec.timeoutSec) || rec.timeoutSec <= 0)) {
    return null;
  }
  let when: string[] | undefined;
  if (rec.when !== undefined) {
    const parsedWhen = parseWhenGlobs(rec.when, cwd);
    if (!parsedWhen) return null;
    when = parsedWhen;
  }
  const id = (typeof rec.id === "string" ? rec.id.trim() : `verify-${index + 1}`).slice(0, 48);
  const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim().replace(/\s+/g, " ") : undefined;
  const timeoutSec = rec.timeoutSec !== undefined
    ? Math.max(MIN_TIMEOUT_SEC, Math.min(MAX_TIMEOUT_SEC, Math.round(rec.timeoutSec)))
    : DEFAULT_TIMEOUT_SEC;
  return {
    id, command, timeoutSec,
    ...(when ? { when } : {}),
    ...(label ? { label } : {}),
  };
}

/**
 * Loads opt-in `fastVerifyCommands` from `.omp/plugin-overrides.json` for trusted projects only.
 * Fail-closed: untrusted projects and malformed entries are ignored cleanly.
 */
export function loadProjectFastVerifyRules(
  cwd: string,
  isProjectTrusted: boolean,
  onWarning?: (message: string) => void,
): FastVerifyRule[] {
  if (!isProjectTrusted) return [];
  let rules: FastVerifyRule[] | undefined;
  for (const file of collectProjectOverrideFiles(cwd)) {
    if (!pathStat(file)) continue;
    const root = path.dirname(path.dirname(file));
    if (resolveSafeTargetRealpath(root, file).escapesWorkspace || !pathStat(file, true)?.isFile()) {
      onWarning?.(`Ignored invalid fastVerifyCommands file ${file}.`);
      continue;
    }
    const json = readJsonRecord(file, onWarning);
    const settings = json?.settings as Record<string, { fastVerifyCommands?: unknown } | undefined> | undefined;
    const raw = settings?.[PLUGIN_NAME]?.fastVerifyCommands;
    if (raw === undefined) continue;
    if (!Array.isArray(raw)) {
      onWarning?.(`Ignored fastVerifyCommands in ${file}: expected an array.`);
      continue;
    }
    const valid: FastVerifyRule[] = [];
    for (const [i, item] of raw.entries()) {
      const parsed = parseFastVerifyRule(item, i, cwd);
      if (parsed) valid.push(parsed);
      else onWarning?.(`Ignored invalid fastVerifyCommands[${i}] in ${file}.`);
    }
    if (valid.length > MAX_FAST_VERIFY_RULES) {
      onWarning?.(`Truncated fastVerifyCommands in ${file} to first ${MAX_FAST_VERIFY_RULES} rules.`);
    }
    if (valid.length > 0 || raw.length === 0) rules = valid.slice(0, MAX_FAST_VERIFY_RULES);
  }
  return rules ?? [];
}

const normalizeCmd = (cmd: string): string => cmd.trim().replace(/\s+/g, " ");

function commandMatchesRule(observedCmd: string | undefined, ruleCmd: string): boolean {
  if (!observedCmd) return false;
  const target = normalizeCmd(ruleCmd);
  const full = normalizeCmd(observedCmd);
  if (full === target) return true;
  // Split only on `&&` so an overall exitCode === 0 guarantees every chained segment succeeded.
  return full.split(/\s*&&\s*/).some((seg) => normalizeCmd(seg) === target);
}

function findRecentlyVerifiedRuleIds(
  observedCalls: readonly ObservedToolCall[],
  dueRules: readonly FastVerifyRule[],
): Set<string> {
  const verified = new Set<string>();
  for (let i = observedCalls.length - 1; i >= 0; i -= 1) {
    const call = observedCalls[i]!;
    if (call.executionOutcome === "not_executed") continue;
    if (WRITE_TOOLS[call.toolName]) break;
    if (call.toolName === "bash") {
      const passed = !call.isError
        && call.executionOutcome !== "error"
        && (call.exitCode === undefined || call.exitCode === 0);
      if (!passed) break;
      const matched = dueRules.filter((r) => commandMatchesRule(call.command, r.command));
      if (matched.length === 0) break;
      for (const r of matched) verified.add(r.id);
      continue;
    }
    if (call.toolName.startsWith("enhance_") || SAFE_NON_MUTATING_TOOLS.has(call.toolName)) continue;
    break;
  }
  return verified;
}

export function formatFastVerifyFailure(failed: FastVerifyFailure): string {
  const title = failed.label ? `${failed.id} (${failed.label})` : failed.id;
  const suffix = failed.timedOut ? ", timed out" : "";
  return `Project fast-verify "${title}" [${failed.command}] failed (exit ${failed.exitCode}${suffix}):\n${failed.outputTail}`;
}

export interface FastVerifyCheckInput {
  cwd: string;
  configCwd?: string;
  role: RoleSpec;
  verdict: HandoffVerdict;
  isConsultation?: boolean;
  isProjectTrusted: boolean;
  baselineSnapshot: ReadonlyMap<string, SnapshotEntry> | null;
  observedCalls: readonly ObservedToolCall[];
  changedPaths?: readonly string[];
  rules?: readonly FastVerifyRule[];
  signal?: AbortSignal;
  onWarning?: (message: string) => void;
}

function resolveDueFastVerifyRules(input: FastVerifyCheckInput): { dueRules: FastVerifyRule[]; alreadyVerified: Set<string> } | null {
  if (!input.isProjectTrusted || input.isConsultation || input.verdict !== "ready") return null;
  if (isRoleReadOnly(input.role) || !roleAllowsBash(input.role)) return null;
  const rules = input.rules ?? (() => {
    const local = loadProjectFastVerifyRules(input.cwd, true, input.onWarning);
    if (local.length > 0 || !input.configCwd || path.resolve(input.configCwd) === path.resolve(input.cwd)) return local;
    return loadProjectFastVerifyRules(input.configCwd, true, input.onWarning);
  })();
  if (rules.length === 0) return null;
  let changedPaths: string[];
  if (input.changedPaths) {
    changedPaths = input.changedPaths.map(normalizeRelPath).filter(Boolean);
  } else {
    if (!input.baselineSnapshot) return null;
    const diff = diffSnapshots(input.baselineSnapshot, snapshotWorkspace(input.cwd));
    changedPaths = [...new Set([...diff.added, ...diff.modified, ...diff.deleted])];
  }
  if (changedPaths.length === 0) return null;
  const dueRules = rules.filter((r) => !r.when || changedPaths.some((p) => matchesGlobList(p, r.when!)));
  if (dueRules.length === 0) return null;
  return { dueRules, alreadyVerified: findRecentlyVerifiedRuleIds(input.observedCalls, dueRules) };
}

function trimFastVerifyTail(rawOut: string): string {
  const cleaned = cleanToolResultText(rawOut);
  return cleaned.length > MAX_OUTPUT_TAIL_CHARS ? `…${cleaned.slice(-MAX_OUTPUT_TAIL_CHARS)}` : cleaned;
}

function runCommandAsync(
  cwd: string,
  rule: FastVerifyRule,
  signal?: AbortSignal,
): Promise<{ exitCode: number; timedOut: boolean; outputTail: string; errorMessage?: string }> {
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", rule.command], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CI: "1", OMP_ENHANCE_FAST_VERIFY: "1" },
    });
    const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
    let out = "", settled = false, timedOut = false;
    const append = (chunk: Buffer) => {
      if (out.length >= MAX_CAPTURE_BYTES) return;
      out += chunk.toString("utf8").slice(0, MAX_CAPTURE_BYTES - out.length);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const killChild = () => {
      runWithDiagnostic("fast-verify:kill", "SIGTERM child", () => child.kill("SIGTERM"));
      const hard = setTimeout(() => { runWithDiagnostic("fast-verify:kill", "SIGKILL child", () => child.kill("SIGKILL")); }, 1_000);
      hard.unref?.();
    };
    const timer = setTimeout(() => { timedOut = true; killChild(); }, rule.timeoutSec * 1000);
    timer.unref?.();
    const onAbort = () => killChild();
    signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (exitCode: number, errorMessage?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode, timedOut, outputTail: trimFastVerifyTail(out), ...(errorMessage ? { errorMessage } : {}) });
    };
    child.on("error", (err) => finish(1, err.message));
    child.on("close", (code) => finish(typeof code === "number" ? code : (timedOut ? 124 : 1)));
  });
}

export async function runProjectFastVerifyChecksAsync(input: FastVerifyCheckInput): Promise<FastVerifyOutcome> {
  const resolved = resolveDueFastVerifyRules(input);
  if (!resolved) return { ok: true, ran: [] };
  const ran: FastVerifyRunEntry[] = [];
  for (const rule of resolved.dueRules) {
    if (resolved.alreadyVerified.has(rule.id)) {
      ran.push({ id: rule.id, command: rule.command, exitCode: 0, skippedAlreadyVerified: true });
      continue;
    }
    const res = await runCommandAsync(input.cwd, rule, input.signal);
    if (res.exitCode !== 0 || res.errorMessage) {
      return {
        ok: false,
        ran,
        failed: {
          id: rule.id,
          ...(rule.label ? { label: rule.label } : {}),
          command: rule.command,
          exitCode: res.exitCode,
          timedOut: res.timedOut,
          outputTail: res.outputTail || res.errorMessage || `(exit ${res.exitCode})`,
        },
      };
    }
    ran.push({ id: rule.id, command: rule.command, exitCode: 0, outputTail: res.outputTail });
  }
  return { ok: true, ran };
}

export function runProjectFastVerifyChecks(input: FastVerifyCheckInput): FastVerifyOutcome {
  const resolved = resolveDueFastVerifyRules(input);
  if (!resolved) return { ok: true, ran: [] };
  const ran: FastVerifyRunEntry[] = [];
  for (const rule of resolved.dueRules) {
    if (resolved.alreadyVerified.has(rule.id)) {
      ran.push({ id: rule.id, command: rule.command, exitCode: 0, skippedAlreadyVerified: true });
      continue;
    }
    const res = spawnSync("sh", ["-c", rule.command], {
      cwd: input.cwd,
      timeout: rule.timeoutSec * 1000,
      encoding: "utf8",
      maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, CI: "1", OMP_ENHANCE_FAST_VERIFY: "1" },
    });
    const outputTail = trimFastVerifyTail([res.stdout ?? "", res.stderr ?? ""].filter(Boolean).join("\n"));
    const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code;
    const timedOut = errCode === "ETIMEDOUT";
    const exitCode = typeof res.status === "number" ? res.status : (timedOut ? 124 : 1);
    if (exitCode !== 0 || res.error) {
      return {
        ok: false,
        ran,
        failed: {
          id: rule.id,
          ...(rule.label ? { label: rule.label } : {}),
          command: rule.command,
          exitCode,
          timedOut,
          outputTail: outputTail || (res.error ? res.error.message : `(exit ${exitCode})`),
        },
      };
    }
    ran.push({ id: rule.id, command: rule.command, exitCode: 0, outputTail });
  }
  return { ok: true, ran };
}
