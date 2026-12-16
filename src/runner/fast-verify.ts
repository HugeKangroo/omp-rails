import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { hasSymlinkAncestor, isProtectedRepoRelPath, matchesGlobList, normalizeRelPath, normalizeSafeGlobPattern, referencesOriginalWorkspace, safeLstat } from "../core/paths.ts";
import { forEachProjectOverride, PLUGIN_NAME, readJsonRecord } from "../core/settings.ts";
import { cleanToolResultText } from "../core/tool-observation.ts";
import type { StepVerifyEntry } from "../core/types.ts";
import { hashFileStreaming, loadCowIgnoreGlobs, MAX_SCOPED_ANCESTOR_FILES, scopedAncestorFiles, SMALL_EAGER_HASH_BYTES } from "./cow-manifest.ts";

export interface FastVerifyRule { id: string; command: string; when?: readonly string[]; inputs?: readonly string[]; label?: string; timeoutSec: number; }
export interface FastVerifyFailure {
  id: string; label?: string; command: string; exitCode: number; timedOut: boolean; timeoutSec?: number; aborted?: boolean; configError?: boolean; outputTail: string;
}
export interface FastVerifyOutcome { ok: boolean; aborted?: boolean; ran: StepVerifyEntry[]; failed?: FastVerifyFailure; }
export interface ScopedVerifyInputSummary { files: string[]; hash: string; incompleteReason?: string; }
const MAX_PROJECT_RULES = 5, MAX_EXTRA_RULES = 5, MAX_COMMAND_CHARS = 500, MAX_OUTPUT_TAIL_CHARS = 800;
const MAX_CAPTURE_CHARS = 2 * 1024 * 1024, DEFAULT_TIMEOUT_SEC = 90, MIN_TIMEOUT_SEC = 5, MAX_TIMEOUT_SEC = 600;
const MAX_DECLARED_INPUT_FILES = 64, MAX_DECLARED_INPUT_BYTES = 64 * 1024 * 1024;
function normalizeInputPath(item: unknown): string | null {
  const rel = typeof item === "string" ? normalizeRelPath(item.trim()) : "";
  return isProtectedRepoRelPath(rel) ? null : rel;
}
function parseRuleList(raw: unknown, normalize: (item: unknown) => string | null, limit = Infinity): string[] | null | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > limit) return null;
  const normalized = Array.from(raw, normalize);
  return normalized.every((item): item is string => Boolean(item)) ? [...new Set(normalized)] : null;
}
function parseRule(raw: unknown, index: number, cwd: string): FastVerifyRule | null {
  if (typeof raw === "string") raw = { command: raw };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>, command = typeof rec.command === "string" ? rec.command.trim() : "";
  if (!command || command.length > MAX_COMMAND_CHARS || /[\x00\r\n]/.test(command)) return null;
  const when = parseRuleList(rec.when, (item) => normalizeSafeGlobPattern(item, cwd));
  const inputs = parseRuleList(rec.inputs, normalizeInputPath, 32);
  if (when === null || inputs === null) return null;
  const rawT = rec.timeoutSec;
  const timeoutSec = typeof rawT === "number" && Number.isFinite(rawT) && rawT > 0 ? Math.max(MIN_TIMEOUT_SEC, Math.min(MAX_TIMEOUT_SEC, Math.round(rawT))) : DEFAULT_TIMEOUT_SEC;
  const id = (typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `verify-${index + 1}`).slice(0, 48);
  const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : undefined;
  return { id, command, timeoutSec, ...(when ? { when } : {}), ...(inputs ? { inputs } : {}), ...(label ? { label } : {}) };
}
function parseRules(raw: readonly unknown[], cwd: string) {
  const rules = Array.from(raw, (item, index) => parseRule(item, index, cwd));
  return rules.every(rule => rule !== null) ? { rules } : { rules: [], invalid: rules.indexOf(null) };
}
export function loadProjectFastVerifyRulesStrict(
  cwd: string, isProjectTrusted: boolean, onWarning?: (msg: string) => void,
): { rules: FastVerifyRule[]; error?: string } {
  let rules: FastVerifyRule[] | undefined, configError: string | undefined;
  forEachProjectOverride(cwd, isProjectTrusted, "fastVerifyCommands", onWarning, (file, root) => {
    const json = readJsonRecord(file, onWarning);
    if (!json) { configError = `项目配置 ${file} JSON 语法无效，已拒绝静默跳过 fastVerifyCommands。`; rules = []; return; }
    const raw = (json.settings as Record<string, { fastVerifyCommands?: unknown } | undefined> | undefined)?.[PLUGIN_NAME]?.fastVerifyCommands;
    if (raw === undefined) return;
    if (!Array.isArray(raw)) { configError = `项目配置 ${file} 中的 fastVerifyCommands 格式无效（须为数组）。`; rules = []; return; }
    if (raw.length > MAX_PROJECT_RULES) { configError = `项目配置 fastVerifyCommands 数量 (${raw.length}) 超过上限 (${MAX_PROJECT_RULES})，已拒绝静默跳过多余校验。`; rules = []; return; }
    const parsed = parseRules(raw, root);
    rules = parsed.rules;
    configError = parsed.invalid === undefined ? undefined : `项目配置 fastVerifyCommands 第 ${parsed.invalid + 1} 条规则格式无效，已拒绝静默跳过。`;
  });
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
  if (failed.configError) return `校验未执行（${failed.id}）：${failed.outputTail}`;
  const title = failed.label ? `${failed.id} (${failed.label})` : failed.id;
  if (failed.timedOut) {
    const sec = failed.timeoutSec ? ` (${failed.timeoutSec}s)` : "";
    return `校验命令 "${title}" [${failed.command}] 执行超时${sec}，并非代码断言失败（请先排查是否存在死循环/阻塞或构建过慢，切勿盲目改写逻辑）：\n${failed.outputTail}`;
  }
  return `校验命令 "${title}" [${failed.command}] 失败 (exit ${failed.exitCode}${failed.aborted ? ", aborted" : ""}):\n${failed.outputTail}`;
}
export interface RunFastVerifyInput {
  cwd: string; projectCwd?: string; configCwd?: string; repoRoot?: string; isProjectTrusted: boolean; changedFiles: readonly string[];
  extraCommands?: readonly string[]; maxExtraRules?: number; rules?: readonly FastVerifyRule[]; configError?: string;
  scopedIncompleteReason?: string; signal?: AbortSignal;
}
export interface VerifyConfigSnapshot { hash: string; rules: FastVerifyRule[]; error?: string; scopedInputs?: ScopedVerifyInputSummary; }
const VERIFY_ENGINE_VERSION = 7;
export function collectScopedVerifyInputs(repoRoot: string, scopeDir: string, rules: readonly FastVerifyRule[]): ScopedVerifyInputSummary {
  const scopeNorm = normalizeRelPath(scopeDir), declared = [...new Set(rules.flatMap((r) => r.inputs ?? []))].sort();
  const allDeclared = rules.length > 0 && rules.every((r) => Boolean(r.inputs?.length));
  const files: string[] = [], omitted: string[] = [], digestParts: string[] = [];
  const checkFile = (rel: string, maxBytes: number, countCap?: { n: number; max: number }): void => {
    if (hasSymlinkAncestor(repoRoot, rel)) { omitted.push(`${rel} (symlink)`); return; }
    const abs = path.join(repoRoot, rel), st = safeLstat(abs);
    if (!st) { digestParts.push(`M:${rel}`); return; }
    if (countCap && countCap.n >= countCap.max) { omitted.push(rel); return; }
    if (!st.isFile() || st.isSymbolicLink() || st.size > maxBytes) {
      omitted.push(`${rel} (>${Math.round(maxBytes / (1024 * 1024))}MiB或非普通文件)`); return;
    }
    if (countCap) countCap.n += 1;
    files.push(rel);
    digestParts.push(`F:${rel}:${st.size}:${hashFileStreaming(abs, maxBytes) ?? "unreadable"}`);
  };
  for (const rel of declared.slice(0, MAX_DECLARED_INPUT_FILES)) checkFile(rel, MAX_DECLARED_INPUT_BYTES);
  for (const rel of declared.slice(MAX_DECLARED_INPUT_FILES)) omitted.push(rel);
  if (!allDeclared) {
    const seen = new Set(declared), cap = { n: 0, max: MAX_SCOPED_ANCESTOR_FILES };
    for (const rel of scopedAncestorFiles(repoRoot, scopeNorm, loadCowIgnoreGlobs(repoRoot))) {
      if (!seen.has(rel)) checkFile(rel, SMALL_EAGER_HASH_BYTES, cap);
    }
  }
  const incompleteReason = omitted.length > 0
    ? `超出暂存上限或单文件限制（遗漏 ${omitted.length} 项：${omitted.slice(0, 4).join(", ")}${omitted.length > 4 ? "…" : ""}）`
    : undefined;
  const hash = createHash("sha256").update(JSON.stringify({ s: scopeNorm, d: digestParts.sort(), inc: incompleteReason ?? null })).digest("hex").slice(0, 16);
  return { files: files.sort(), hash, ...(incompleteReason ? { incompleteReason } : {}) };
}
const orderedCommands = (xs?: readonly string[]) => (xs ?? []).map((x) => typeof x === "string" ? x.trim() : "").filter(Boolean);
export function snapshotVerifyConfig(
  configCwd: string, isProjectTrusted: boolean, rigor: string, extraCommands?: readonly string[],
  scopeOptions?: { repoRoot?: string; scopeDir?: string },
): VerifyConfigSnapshot {
  const loaded = loadProjectFastVerifyRulesStrict(configCwd, isProjectTrusted);
  const scopedInputs = isProjectTrusted && scopeOptions?.scopeDir && scopeOptions.repoRoot && loaded.rules.length > 0 && !loaded.error
    ? collectScopedVerifyInputs(scopeOptions.repoRoot, scopeOptions.scopeDir, loaded.rules)
    : undefined;
  const payload = JSON.stringify({
    v: VERIFY_ENGINE_VERSION, trusted: isProjectTrusted, rigor, error: loaded.error ?? null,
    rules: loaded.rules.map((r) => ({ id: r.id, c: r.command, w: r.when ?? null, i: r.inputs ?? null, t: r.timeoutSec })),
    extra: orderedCommands(extraCommands),
    ...(scopedInputs ? { scopedHash: scopedInputs.hash } : {}),
  });
  const hash = createHash("sha256").update(payload).digest("hex").slice(0, 16);
  return { hash, rules: loaded.rules, ...(loaded.error ? { error: loaded.error } : {}), ...(scopedInputs ? { scopedInputs } : {}) };
}
export const computeVerifyConfigHash = (...args: Parameters<typeof snapshotVerifyConfig>) => snapshotVerifyConfig(...args).hash;
export function resolveDueVerifyEntries(input: RunFastVerifyInput): { entries?: Array<{ rule: FastVerifyRule; cwd: string }>; failed?: FastVerifyFailure } {
  const baselineCwd = input.configCwd ?? input.cwd, maxExtra = input.maxExtraRules ?? MAX_EXTRA_RULES;
  const rawExtra = orderedCommands(input.extraCommands);
  const reject = (id: string, outputTail: string, command = "fastVerifyCommands") =>
    ({ failed: { id, command, exitCode: 1, timedOut: false, configError: true, outputTail } });
  if (!input.isProjectTrusted) return rawExtra.length ? reject("verify-trust", "项目未受信任，无法运行必需的校验命令。", "verify") : { entries: [] };
  if (rawExtra.length > maxExtra) {
    const tail = `附加校验命令数量 (${rawExtra.length}) 超过上限 (${maxExtra})，已拒绝静默跳过多余校验。`;
    return reject("verify-limit", tail, rawExtra[maxExtra]);
  }
  const { rules: extraRules, invalid } = parseRules(rawExtra, baselineCwd);
  if (invalid !== undefined) return reject(`verify-${invalid + 1}`, "附加校验命令格式无效（包含换行或超出长度上限）。", rawExtra[invalid]!.slice(0, 120));
  const loaded = input.rules || input.configError ? { rules: input.rules ?? [], error: input.configError } : loadProjectFastVerifyRulesStrict(baselineCwd, true);
  if (loaded.error) return reject("verify-config", loaded.error);
  const changed = input.changedFiles.map(normalizeRelPath).filter(Boolean), projCwd = input.projectCwd ?? input.cwd;
  const dueProjectRules = loaded.rules.filter((r) => !r.when || changed.some((f) => matchesGlobList(f, r.when!)));
  if (dueProjectRules.length > 0 && input.scopedIncompleteReason) {
    const tail = `缺少项目校验所需完整上下文（${input.scopedIncompleteReason}）；请扩大 scopeDir 范围或在 fastVerifyCommands 规则中通过 inputs 显式声明所需依赖文件。`;
    return reject("verify-scope", tail);
  }
  const entries = [...extraRules.map((rule) => ({ rule, cwd: input.cwd })), ...dueProjectRules.map((rule) => ({ rule, cwd: projCwd }))];
  for (const { rule, cwd } of entries) {
    if (referencesOriginalWorkspace(input.repoRoot ?? baselineCwd, cwd, rule.command)) return reject(rule.id, "校验命令指向原项目，请在副本中使用相对路径。", rule.command);
  }
  return { entries };
}

export function hasVerifiedCommands(input: RunFastVerifyInput, checks: readonly StepVerifyEntry[]): boolean {
  const { entries } = resolveDueVerifyEntries(input);
  return entries?.length === checks.length && entries.every(({ rule }, i) => checks[i]?.command === rule.command && checks[i]!.exitCode === 0);
}
export async function runFastVerifyChecks(input: RunFastVerifyInput): Promise<FastVerifyOutcome> {
  const resolved = resolveDueVerifyEntries(input);
  if (resolved.failed) return { ok: false, ran: [], failed: resolved.failed };
  const ran: StepVerifyEntry[] = [];
  for (const { rule, cwd: runCwd } of resolved.entries ?? []) {
    const aborted = { ok: false, aborted: true, ran, failed: { id: rule.id, command: rule.command, exitCode: 130, timedOut: false, aborted: true, outputTail: "Aborted" } };
    if (input.signal?.aborted) return aborted;
    const res = await runCommandAsync(runCwd, rule, input.signal);
    const entry: StepVerifyEntry = { id: rule.id, command: rule.command, exitCode: res.exitCode, outputTail: res.outputTail };
    ran.push(entry);
    if (res.aborted || input.signal?.aborted) return { ...aborted, failed: { ...aborted.failed, outputTail: res.outputTail || "Aborted" } };
    if (res.timedOut || res.exitCode !== 0 || res.errorMessage) {
      const code = res.timedOut && res.exitCode === 0 ? 124 : res.exitCode;
      entry.exitCode = code;
      const failed = { id: rule.id, ...(rule.label ? { label: rule.label } : {}), command: rule.command, exitCode: code, timedOut: res.timedOut, timeoutSec: rule.timeoutSec, outputTail: res.outputTail || res.errorMessage || `(exit ${code})` };
      return { ok: false, ran, failed };
    }
  }
  return { ok: true, ran };
}
