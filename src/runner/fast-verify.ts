import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, statSync, type Stats } from "node:fs";
import path from "node:path";
import { matchesGlobList, normalizeRelPath, resolveSafeTargetRealpath, staticPrefixOfGlob } from "../core/paths.ts";
import { collectProjectOverrideFiles, PLUGIN_NAME, readJsonRecord } from "../core/settings.ts";
import { cleanToolResultText } from "../core/tool-observation.ts";
import type { StepVerifyEntry } from "../core/types.ts";

export interface FastVerifyRule { id: string; command: string; when?: readonly string[]; label?: string; timeoutSec: number; }
export interface FastVerifyFailure {
  id: string; label?: string; command: string; exitCode: number; timedOut: boolean; timeoutSec?: number; aborted?: boolean; configError?: boolean; outputTail: string;
}
export interface FastVerifyOutcome { ok: boolean; aborted?: boolean; ran: StepVerifyEntry[]; failed?: FastVerifyFailure; }

const MAX_PROJECT_RULES = 5, MAX_EXTRA_RULES = 5, MAX_COMMAND_CHARS = 500, MAX_OUTPUT_TAIL_CHARS = 800;
const MAX_CAPTURE_CHARS = 2 * 1024 * 1024, DEFAULT_TIMEOUT_SEC = 90, MIN_TIMEOUT_SEC = 5, MAX_TIMEOUT_SEC = 600;

function pathStat(file: string, follow = false): Stats | undefined {
  try { return (follow ? statSync : lstatSync)(file, { throwIfNoEntry: false }); } catch { return undefined; }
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

export function loadProjectFastVerifyRulesStrict(
  cwd: string,
  isProjectTrusted: boolean,
  onWarning?: (msg: string) => void,
): { rules: FastVerifyRule[]; error?: string } {
  if (!isProjectTrusted) return { rules: [] };
  let rules: FastVerifyRule[] | undefined;
  let configError: string | undefined;
  for (const file of collectProjectOverrideFiles(cwd)) {
    if (!pathStat(file)) continue;
    const root = path.dirname(path.dirname(file));
    if (resolveSafeTargetRealpath(root, file).escapesWorkspace || !pathStat(file, true)?.isFile()) {
      onWarning?.(`Ignored invalid fastVerifyCommands file ${file}.`);
      continue;
    }
    const json = readJsonRecord(file, onWarning);
    if (!json) { configError = `项目配置 ${file} JSON 语法无效，已拒绝静默跳过 fastVerifyCommands。`; rules = []; continue; }
    const raw = (json.settings as Record<string, { fastVerifyCommands?: unknown } | undefined> | undefined)?.[PLUGIN_NAME]?.fastVerifyCommands;
    if (raw === undefined) continue;
    if (!Array.isArray(raw)) { configError = `项目配置 ${file} 中的 fastVerifyCommands 格式无效（须为数组）。`; rules = []; continue; }
    if (raw.length > MAX_PROJECT_RULES) { configError = `项目配置 fastVerifyCommands 数量 (${raw.length}) 超过上限 (${MAX_PROJECT_RULES})，已拒绝静默跳过多余校验。`; rules = []; continue; }
    const parsed: FastVerifyRule[] = [];
    configError = undefined;
    for (let idx = 0; idx < raw.length; idx += 1) {
      const item = parseRule(raw[idx], idx, root);
      if (!item) { configError = `项目配置 fastVerifyCommands 第 ${idx + 1} 条规则格式无效，已拒绝静默跳过。`; parsed.length = 0; break; }
      parsed.push(item);
    }
    rules = parsed;
  }
  return { rules: rules ?? [], ...(configError ? { error: configError } : {}) };
}

function trimTail(raw: string): string {
  const cleaned = cleanToolResultText(raw);
  return cleaned.length > MAX_OUTPUT_TAIL_CHARS ? `…${cleaned.slice(-MAX_OUTPUT_TAIL_CHARS)}` : cleaned;
}

function killProcessGroup(pid: number | undefined, sig: "SIGTERM" | "SIGKILL"): void {
  if (!pid || pid <= 0) return;
  try { process.kill(-pid, sig); } catch { try { process.kill(pid, sig); } catch (err) { void err; } }
}

function runCommandAsync(
  cwd: string, rule: FastVerifyRule, signal?: AbortSignal,
): Promise<{ exitCode: number; timedOut: boolean; aborted: boolean; outputTail: string; errorMessage?: string }> {
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", rule.command], {
      cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1", OMP_RAILS_FAST_VERIFY: "1" },
    });
    const outDec = new TextDecoder("utf-8"), errDec = new TextDecoder("utf-8");
    let out = "", settled = false, timedOut = false, aborted = false, hardTimer: ReturnType<typeof setTimeout> | null = null;
    const appendText = (text: string) => { if (!text) return; out += text; if (out.length > MAX_CAPTURE_CHARS) out = out.slice(-MAX_CAPTURE_CHARS); };
    child.stdout?.on("data", (chunk: Buffer) => appendText(outDec.decode(chunk, { stream: true })));
    child.stderr?.on("data", (chunk: Buffer) => appendText(errDec.decode(chunk, { stream: true })));
    const killChild = () => {
      killProcessGroup(child.pid, "SIGTERM");
      if (!hardTimer) { hardTimer = setTimeout(() => killProcessGroup(child.pid, "SIGKILL"), 1_000); hardTimer.unref?.(); }
    };
    const timer = setTimeout(() => { timedOut = true; killChild(); }, rule.timeoutSec * 1_000);
    timer.unref?.();
    const onAbort = () => { aborted = true; killChild(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (exitCode: number, errorMessage?: string) => {
      if (settled) return;
      settled = true; clearTimeout(timer); if (hardTimer) clearTimeout(hardTimer); signal?.removeEventListener("abort", onAbort);
      appendText(outDec.decode()); appendText(errDec.decode());
      resolve({ exitCode, timedOut, aborted, outputTail: trimTail(out), ...(errorMessage ? { errorMessage } : {}) });
    };
    child.on("error", (err) => finish(1, err.message));
    child.on("close", (code) => finish(typeof code === "number" ? code : (aborted ? 130 : (timedOut ? 124 : 1))));
  });
}

export function formatFastVerifyFailure(failed: FastVerifyFailure): string {
  const title = failed.label ? `${failed.id} (${failed.label})` : failed.id;
  if (failed.timedOut) {
    const sec = failed.timeoutSec ? ` (${failed.timeoutSec}s)` : "";
    return `校验命令 "${title}" [${failed.command}] 执行超时${sec}，并非代码断言失败（请先排查是否存在死循环/阻塞或构建过慢，切勿盲目改写逻辑）：\n${failed.outputTail}`;
  }
  const suffix = failed.aborted ? ", aborted" : "";
  return `校验命令 "${title}" [${failed.command}] 失败 (exit ${failed.exitCode}${suffix}):\n${failed.outputTail}`;
}

export interface RunFastVerifyInput {
  cwd: string; projectCwd?: string; configCwd?: string; isProjectTrusted: boolean; changedFiles: readonly string[];
  extraCommands?: readonly string[]; maxExtraRules?: number; rules?: readonly FastVerifyRule[]; configError?: string; signal?: AbortSignal;
}

export interface VerifyConfigSnapshot { hash: string; rules: FastVerifyRule[]; error?: string; }

const VERIFY_ENGINE_VERSION = 2;

export function snapshotVerifyConfig(
  configCwd: string, isProjectTrusted: boolean, rigor: string, extraCommands?: readonly string[],
): VerifyConfigSnapshot {
  const loaded = loadProjectFastVerifyRulesStrict(configCwd, isProjectTrusted);
  const payload = JSON.stringify({
    v: VERIFY_ENGINE_VERSION, trusted: isProjectTrusted, rigor, error: loaded.error ?? null,
    rules: loaded.rules.map((r) => ({ id: r.id, c: r.command, w: r.when ?? null, t: r.timeoutSec })),
    extra: [...new Set((extraCommands ?? []).map((c) => c.trim()).filter(Boolean))].sort(),
  });
  const hash = createHash("sha256").update(payload).digest("hex").slice(0, 16);
  return { hash, rules: loaded.rules, ...(loaded.error ? { error: loaded.error } : {}) };
}

export function computeVerifyConfigHash(
  configCwd: string, isProjectTrusted: boolean, rigor: string, extraCommands?: readonly string[],
): string {
  return snapshotVerifyConfig(configCwd, isProjectTrusted, rigor, extraCommands).hash;
}

function resolveDueVerifyEntries(input: RunFastVerifyInput): { entries?: Array<{ rule: FastVerifyRule; cwd: string }>; failed?: FastVerifyFailure } {
  const baselineCwd = input.configCwd ?? input.cwd, maxExtra = input.maxExtraRules ?? MAX_EXTRA_RULES;
  const rawExtra = (input.extraCommands ?? []).map((cmd) => (typeof cmd === "string" ? cmd.trim() : "")).filter(Boolean);
  if (rawExtra.length > maxExtra) {
    return { failed: { id: "verify-limit", command: rawExtra[maxExtra]!, exitCode: 1, timedOut: false, configError: true, outputTail: `附加校验命令数量 (${rawExtra.length}) 超过上限 (${maxExtra})，已拒绝静默跳过多余校验。` } };
  }
  const extraRules: FastVerifyRule[] = [];
  for (let idx = 0; idx < rawExtra.length; idx += 1) {
    const parsed = parseRule(rawExtra[idx], idx, baselineCwd);
    if (!parsed) return { failed: { id: `verify-${idx + 1}`, command: rawExtra[idx]!.slice(0, 120), exitCode: 1, timedOut: false, configError: true, outputTail: "附加校验命令格式无效（包含换行或超出长度上限）。" } };
    extraRules.push(parsed);
  }
  if (input.configError) return { failed: { id: "verify-config", command: "fastVerifyCommands", exitCode: 1, timedOut: false, configError: true, outputTail: input.configError } };
  let projectRules: readonly FastVerifyRule[] = input.rules ?? [];
  if (!input.rules) {
    const loaded = loadProjectFastVerifyRulesStrict(baselineCwd, true);
    if (loaded.error) return { failed: { id: "verify-config", command: "fastVerifyCommands", exitCode: 1, timedOut: false, configError: true, outputTail: loaded.error } };
    projectRules = loaded.rules;
  }
  const changed = input.changedFiles.map(normalizeRelPath).filter(Boolean), projCwd = input.projectCwd ?? input.cwd;
  return {
    entries: [
      ...extraRules.map((rule) => ({ rule, cwd: input.cwd })),
      ...projectRules.filter((r) => !r.when || (changed.length > 0 && changed.some((f) => matchesGlobList(f, r.when!)))).map((rule) => ({ rule, cwd: projCwd })),
    ],
  };
}

export async function runFastVerifyChecks(input: RunFastVerifyInput): Promise<FastVerifyOutcome> {
  if (!input.isProjectTrusted) return { ok: true, ran: [] };
  const resolved = resolveDueVerifyEntries(input);
  if (resolved.failed) return { ok: false, ran: [], failed: resolved.failed };
  const dueEntries = resolved.entries ?? [];
  if (dueEntries.length === 0) return { ok: true, ran: [] };

  const ran: StepVerifyEntry[] = [];
  for (const { rule, cwd: runCwd } of dueEntries) {
    if (input.signal?.aborted) {
      return { ok: false, aborted: true, ran, failed: { id: rule.id, command: rule.command, exitCode: 130, timedOut: false, aborted: true, outputTail: "Aborted" } };
    }
    const res = await runCommandAsync(runCwd, rule, input.signal);
    const entry: StepVerifyEntry = { id: rule.id, command: rule.command, exitCode: res.exitCode, outputTail: res.outputTail };
    ran.push(entry);
    if (res.aborted || input.signal?.aborted) {
      return { ok: false, aborted: true, ran, failed: { id: rule.id, command: rule.command, exitCode: 130, timedOut: false, aborted: true, outputTail: res.outputTail || "Aborted" } };
    }
    if (res.timedOut || res.exitCode !== 0 || res.errorMessage) {
      const code = res.timedOut && res.exitCode === 0 ? 124 : res.exitCode;
      entry.exitCode = code;
      return {
        ok: false, ran,
        failed: {
          id: rule.id, ...(rule.label ? { label: rule.label } : {}), command: rule.command, exitCode: code,
          timedOut: res.timedOut, timeoutSec: rule.timeoutSec, outputTail: res.outputTail || res.errorMessage || `(exit ${code})`,
        },
      };
    }
  }
  return { ok: true, ran };
}
