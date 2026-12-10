import { spawn } from "node:child_process";
import { lstatSync, statSync, type Stats } from "node:fs";
import path from "node:path";
import { matchesGlobList, normalizeRelPath, resolveSafeTargetRealpath, staticPrefixOfGlob } from "../core/paths.ts";
import { collectProjectOverrideFiles, PLUGIN_NAME, readJsonRecord } from "../core/settings.ts";
import { cleanToolResultText } from "../core/tool-observation.ts";
import type { StepVerifyEntry } from "../core/types.ts";

export interface FastVerifyRule {
  id: string;
  command: string;
  when?: readonly string[];
  label?: string;
  timeoutSec: number;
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
  ran: StepVerifyEntry[];
  failed?: FastVerifyFailure;
}

const MAX_FAST_VERIFY_RULES = 5;
const MAX_COMMAND_CHARS = 500;
const MAX_OUTPUT_TAIL_CHARS = 800;
const DEFAULT_TIMEOUT_SEC = 45;
const MIN_TIMEOUT_SEC = 5;
const MAX_TIMEOUT_SEC = 180;

function pathStat(file: string, follow = false): Stats | undefined {
  try {
    return (follow ? statSync : lstatSync)(file, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function parseWhenGlobs(raw: unknown, cwd: string): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") return null;
    const trimmed = normalizeRelPath(item.trim());
    if (!trimmed || /[\x00-\x1f]/.test(trimmed) || trimmed.startsWith("/") || /(?:^|\/)\.\.(?:\/|$)/.test(trimmed)) return null;
    const prefix = staticPrefixOfGlob(trimmed);
    if (prefix && resolveSafeTargetRealpath(cwd, prefix).escapesWorkspace) return null;
    out.add(trimmed);
  }
  return [...out];
}

function parseRule(raw: unknown, index: number, cwd: string): FastVerifyRule | null {
  if (typeof raw === "string") {
    const command = raw.trim();
    if (!command || command.length > MAX_COMMAND_CHARS || /[\x00\r\n]/.test(command)) return null;
    return { id: `verify-${index + 1}`, command, timeoutSec: DEFAULT_TIMEOUT_SEC };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const command = typeof rec.command === "string" ? rec.command.trim() : "";
  if (!command || command.length > MAX_COMMAND_CHARS || /[\x00\r\n]/.test(command)) return null;
  let when: string[] | undefined;
  if (rec.when !== undefined) {
    const parsed = parseWhenGlobs(rec.when, cwd);
    if (!parsed) return null;
    when = parsed;
  }
  const id = (typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `verify-${index + 1}`).slice(0, 48);
  const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : undefined;
  const timeoutSec = typeof rec.timeoutSec === "number" && Number.isFinite(rec.timeoutSec) && rec.timeoutSec > 0
    ? Math.max(MIN_TIMEOUT_SEC, Math.min(MAX_TIMEOUT_SEC, Math.round(rec.timeoutSec)))
    : DEFAULT_TIMEOUT_SEC;
  return { id, command, timeoutSec, ...(when ? { when } : {}), ...(label ? { label } : {}) };
}

export function loadProjectFastVerifyRules(
  cwd: string,
  isProjectTrusted: boolean,
  onWarning?: (msg: string) => void,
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
      onWarning?.(`Ignored fastVerifyCommands in ${file}: expected array.`);
      continue;
    }
    const valid = raw.map((item, idx) => parseRule(item, idx, cwd)).filter((r): r is FastVerifyRule => r !== null);
    rules = valid.slice(0, MAX_FAST_VERIFY_RULES);
  }
  return rules ?? [];
}

function trimTail(raw: string): string {
  const cleaned = cleanToolResultText(raw);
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
    let out = "";
    let settled = false;
    let timedOut = false;

    const append = (chunk: Buffer) => {
      if (out.length >= MAX_CAPTURE_BYTES) return;
      out += chunk.toString("utf8").slice(0, MAX_CAPTURE_BYTES - out.length);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);

    const killChild = () => {
      try { child.kill("SIGTERM"); } catch { return; }
      const hard = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { return; }
      }, 1_000);
      hard.unref?.();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, rule.timeoutSec * 1_000);
    timer.unref?.();

    const onAbort = () => killChild();
    signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (exitCode: number, errorMessage?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode, timedOut, outputTail: trimTail(out), ...(errorMessage ? { errorMessage } : {}) });
    };
    child.on("error", (err) => finish(1, err.message));
    child.on("close", (code) => finish(typeof code === "number" ? code : (timedOut ? 124 : 1)));
  });
}

export function formatFastVerifyFailure(failed: FastVerifyFailure): string {
  const title = failed.label ? `${failed.id} (${failed.label})` : failed.id;
  const suffix = failed.timedOut ? ", timed out" : "";
  return `校验命令 "${title}" [${failed.command}] 失败 (exit ${failed.exitCode}${suffix}):\n${failed.outputTail}`;
}

export interface RunFastVerifyInput {
  cwd: string;
  configCwd?: string;
  isProjectTrusted: boolean;
  changedFiles: readonly string[];
  extraCommands?: readonly string[];
  rules?: readonly FastVerifyRule[];
  signal?: AbortSignal;
}

export async function runFastVerifyChecks(input: RunFastVerifyInput): Promise<FastVerifyOutcome> {
  if (!input.isProjectTrusted || input.changedFiles.length === 0) return { ok: true, ran: [] };

  const projectRules = input.rules ?? (() => {
    const local = loadProjectFastVerifyRules(input.cwd, true);
    if (local.length > 0 || !input.configCwd || path.resolve(input.configCwd) === path.resolve(input.cwd)) return local;
    return loadProjectFastVerifyRules(input.configCwd, true);
  })();
  const extraRules = (input.extraCommands ?? [])
    .map((cmd, idx) => parseRule(cmd, projectRules.length + idx, input.cwd))
    .filter((r): r is FastVerifyRule => r !== null);

  const changed = input.changedFiles.map(normalizeRelPath).filter(Boolean);
  const dueRules = [...projectRules, ...extraRules]
    .filter((r) => !r.when || changed.some((f) => matchesGlobList(f, r.when!)))
    .slice(0, MAX_FAST_VERIFY_RULES);
  if (dueRules.length === 0) return { ok: true, ran: [] };

  const ran: StepVerifyEntry[] = [];
  for (const rule of dueRules) {
    if (input.signal?.aborted) {
      return {
        ok: false,
        ran,
        failed: { id: rule.id, command: rule.command, exitCode: 130, timedOut: false, outputTail: "Aborted" },
      };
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
