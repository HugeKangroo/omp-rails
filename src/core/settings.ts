import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { resolveSafeTargetRealpath, safeLstat, writeFileAtomic } from "./paths.ts";
import {
  PARALLELISM_MODES, RAILS_MODES, RIGOR_MODES,
  type ParallelismMode, type RailsMode, type RailsSettings, type RigorMode, type RigorPolicy, type UsageSummary,
} from "./types.ts";
export const PLUGIN_NAME = "omp-rails";
export const RAILS_BRAIN_ROLE = "rails-brain";
export const RAILS_WORKER_ROLE = "rails-worker";
export const DEFAULT_SETTINGS: RailsSettings = {
  actionRetry: "auto", mode: "rails", rigor: "balanced", brainModel: "", workerModel: "", parallelism: "auto",
};
const RIGOR_POLICIES: Readonly<Record<RigorMode, RigorPolicy>> = {
  fast: { maxRepairRounds: 1, blindReviewMode: "auto", escalateAfterFailures: 2 },
  balanced: { maxRepairRounds: 2, blindReviewMode: "auto", escalateAfterFailures: 2 },
  strict: { maxRepairRounds: 3, blindReviewMode: "always", escalateAfterFailures: 1 },
};
export const getRigorPolicy = (rigor: RigorMode): RigorPolicy => RIGOR_POLICIES[rigor];
const MODE_SET = new Set<string>(RAILS_MODES), RIGOR_SET = new Set<string>(RIGOR_MODES);
const PARALLELISM_SET = new Set<string>(PARALLELISM_MODES);
const THINKING_SET = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"]);
export function resolveDefaultPluginLockPath(explicitProfile?: string): string {
  const envLock = process.env.OMP_RAILS_PLUGIN_LOCK_PATH?.trim();
  if (envLock) return envLock;
  const profile = (explicitProfile ?? process.env.OMP_PROFILE ?? process.env.PI_PROFILE)?.trim();
  if (profile) return path.join(homedir(), ".omp", "profiles", profile, "plugins", "omp-plugins.lock.json");
  const agentDir = (process.env.OMP_CODING_AGENT_DIR ?? process.env.PI_CODING_AGENT_DIR)?.trim();
  const xdgData = process.env.XDG_DATA_HOME?.trim();
  for (const base of [agentDir && path.resolve(agentDir, ".."), xdgData && path.join(xdgData, "omp")]) {
    const candidate = base && path.join(base, "plugins", "omp-plugins.lock.json");
    if (candidate && existsSync(candidate)) return candidate;
  }
  return path.join(homedir(), ".omp", "plugins", "omp-plugins.lock.json");
}
const asRecord = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
export function getOmpSettings(raw: any): any {
  try {
    const s = raw && typeof raw === "object" && "pi" in raw ? raw.pi?.settings : raw;
    if (s && typeof s === "object") { void s.getGlobalSettings; return s; }
  } catch { return undefined; }
}
export function readJsonRecord(filePath: string, onWarning?: (msg: string) => void): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try { return asRecord(JSON.parse(readFileSync(filePath, "utf8"))); }
  catch (err) {
    onWarning?.(`Ignored malformed JSON file ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}
export function readPluginOverrideSettings(filePath: string, onWarning?: (msg: string) => void): {
  validJson: boolean; section: Record<string, unknown> | undefined;
} {
  const json = readJsonRecord(filePath, onWarning);
  return { validJson: json !== null, section: asRecord(asRecord(json?.settings)?.[PLUGIN_NAME]) ?? undefined };
}
function collectProjectOverrideFiles(cwd: string): string[] {
  const start = path.resolve(cwd), stopRoots = new Set([path.resolve(homedir()), path.resolve(tmpdir()), path.parse(start).root]);
  const dirs: string[] = [];
  for (let current = start; ; ) {
    dirs.unshift(current);
    if (existsSync(path.join(current, ".git"))) break;
    const parent = path.dirname(current);
    if (parent === current || stopRoots.has(parent)) break;
    current = parent;
  }
  return dirs.map((dir) => path.join(dir, ".omp", "plugin-overrides.json"));
}
function parseModeValue(raw: unknown): RailsMode | undefined {
  if (raw === false || raw === null) return "off";
  if (raw === true) return "rails";
  if (typeof raw !== "string") return undefined;
  const low = raw.trim().toLowerCase();
  if (MODE_SET.has(low)) return low as RailsMode;
  if (low === "assist" || low === "on" || low === "true" || low === "enabled") return "rails";
  if (low === "native-prompt" || low === "native") return "native_prompt";
  if (low === "coordinator" || low === "strict") return "strict_coordinator";
  return low === "false" || low === "none" || low === "disabled" ? "off" : undefined;
}
function parseModelSetting(raw: unknown): string | undefined {
  if (raw === null) return "";
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.toLowerCase() === "inherit" ? "" : trimmed;
}
function parseParallelismSetting(raw: unknown): ParallelismMode | undefined {
  if (raw === 25 || raw === 50 || raw === 75 || raw === 100) return `${raw}%` as ParallelismMode;
  if (typeof raw !== "string") return undefined;
  const low = raw.trim().toLowerCase();
  if (PARALLELISM_SET.has(low)) return low as ParallelismMode;
  if (low === "25" || low === "50" || low === "75" || low === "100") return `${low}%` as ParallelismMode;
  return undefined;
}
function applyRawSettings(target: RailsSettings, raw: unknown): void {
  const rec = asRecord(raw);
  if (!rec) return;
  if (rec.actionRetry === "auto" || rec.actionRetry === "hold") target.actionRetry = rec.actionRetry;
  const modeVal = parseModeValue(rec.mode);
  if (modeVal !== undefined) target.mode = modeVal;
  if (typeof rec.rigor === "string" && RIGOR_SET.has(rec.rigor.trim().toLowerCase())) target.rigor = rec.rigor.trim().toLowerCase() as RigorMode;
  const brainVal = parseModelSetting(rec.brainModel), workerVal = parseModelSetting(rec.workerModel);
  if (brainVal !== undefined) target.brainModel = brainVal;
  if (workerVal !== undefined) target.workerModel = workerVal;
  const parVal = parseParallelismSetting(rec.parallelism);
  if (parVal !== undefined) target.parallelism = parVal;
}
export function persistParallelismSetting(
  value: Exclude<ParallelismMode, "calibrate">, options?: { pluginLockPath?: string; profile?: string },
): string {
  const lockPath = options?.pluginLockPath ?? resolveDefaultPluginLockPath(options?.profile);
  const existing = readJsonRecord(lockPath) ?? {};
  const settingsObj = { ...(asRecord(existing.settings) ?? {}) };
  settingsObj[PLUGIN_NAME] = { ...(asRecord(settingsObj[PLUGIN_NAME]) ?? {}), parallelism: value };
  writeFileAtomic(lockPath, JSON.stringify({ ...existing, settings: settingsObj }, null, 2) + "\n");
  settingsCache.clear();
  return lockPath;
}
interface LoadSettingsOptions { cwd: string; isProjectTrusted?: boolean; pluginLockPath?: string; profile?: string; onWarning?: (msg: string) => void; }
export function forEachProjectOverride(
  cwd: string, isProjectTrusted: boolean, label: string,
  onWarning: ((msg: string) => void) | undefined, fn: (file: string, root: string) => void,
): void {
  if (!isProjectTrusted) return;
  for (const file of collectProjectOverrideFiles(cwd)) {
    if (!safeLstat(file)) continue;
    const root = path.dirname(path.dirname(file));
    if (resolveSafeTargetRealpath(root, file).escapesWorkspace || !safeLstat(file, true)?.isFile()) {
      onWarning?.(`Ignored invalid ${label} file ${file}.`);
      continue;
    }
    fn(file, root);
  }
}
const settingsCache = new Map<string, { sig: string; value: RailsSettings }>();
function settingsFileSig(files: readonly string[]): string {
  return files.map((f) => {
    const st = statSync(f, { bigint: true, throwIfNoEntry: false });
    return st ? `${f}:${st.mtimeNs}:${st.size}` : `${f}:0`;
  }).join("|");
}
export function loadRailsSettings(options: LoadSettingsOptions): RailsSettings {
  const lockPath = options.pluginLockPath ?? resolveDefaultPluginLockPath(options.profile);
  const trusted = options.isProjectTrusted === true, useCache = !options.onWarning;
  const sig = useCache ? settingsFileSig([lockPath, ...(trusted ? collectProjectOverrideFiles(options.cwd) : [])]) : "";
  const cacheKey = useCache ? `${path.resolve(options.cwd)}::${trusted}::${lockPath}` : "";
  const hit = useCache ? settingsCache.get(cacheKey) : undefined;
  if (hit && hit.sig === sig) return { ...hit.value };
  const effective: RailsSettings = { ...DEFAULT_SETTINGS };
  applyRawSettings(effective, readPluginOverrideSettings(lockPath, options.onWarning).section);
  forEachProjectOverride(options.cwd, trusted, "settings", options.onWarning, (file) => {
    applyRawSettings(effective, readPluginOverrideSettings(file, options.onWarning).section);
  });
  if (useCache) {
    if (settingsCache.size >= 32) settingsCache.clear();
    settingsCache.set(cacheKey, { sig, value: { ...effective } });
  }
  return effective;
}
function splitModelThinkingSuffix(spec: string): { base: string; thinking?: string } {
  const trimmed = spec.trim();
  const idx = trimmed.lastIndexOf(":");
  if (idx <= 0) return { base: trimmed };
  const suffix = trimmed.slice(idx + 1).trim().toLowerCase();
  if (!THINKING_SET.has(suffix)) return { base: trimmed };
  const base = trimmed.slice(0, idx).trim();
  return base ? { base, thinking: suffix } : { base: trimmed };
}
export function normalizeModelSpec(spec: string | undefined): string | undefined {
  const trimmed = spec?.trim();
  if (!trimmed || trimmed.toLowerCase() === "inherit") return undefined;
  const { base, thinking } = splitModelThinkingSuffix(trimmed);
  if (!base || base.toLowerCase() === "inherit") return undefined;
  return thinking ? `${base}:${thinking}` : base;
}
export function normalizeCustomAgentModel(agentSpec?: { source?: string; model?: string | string[] } | null): string | undefined {
  if (!agentSpec || agentSpec.source === "bundled") return undefined;
  return normalizeModelSpec(Array.isArray(agentSpec.model) ? agentSpec.model[0] : agentSpec.model);
}
type OmpModelRoles = { getModelRole?: (role: string) => string | undefined };
type ResolvedModel = { model: unknown; thinking?: string };
export function readOmpModelRole(ompSettings: unknown, role: string): string | undefined {
  const live = getOmpSettings(ompSettings) as OmpModelRoles | undefined;
  const val = typeof live?.getModelRole === "function" ? live.getModelRole(role) : undefined;
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}
export function resolveRailsRoleModelSpec(ompSettings: OmpModelRoles | undefined, role: string, legacySpec?: string): string | undefined {
  return readOmpModelRole(ompSettings, role) ? `@${role}` : normalizeModelSpec(legacySpec);
}
export function ensureRailsModelTags(pi: any, options?: { sync?: boolean }): boolean {
  if (process.env.OMP_RAILS_SKIP_MODEL_TAG_SYNC === "1") return false;
  const ompSettings = getOmpSettings(pi);
  if (typeof ompSettings?.getGlobalSettings !== "function" || typeof ompSettings?.getAgentDir !== "function") return false;
  const agentDir = ompSettings.getAgentDir();
  if (typeof agentDir !== "string" || !agentDir.trim()) return false;
  const existing = asRecord(ompSettings.getGlobalSettings()?.modelTags) ?? {};
  const hasBrain = Object.hasOwn(existing, RAILS_BRAIN_ROLE), hasWorker = Object.hasOwn(existing, RAILS_WORKER_ROLE);
  if (hasBrain && hasWorker) return false;
  const merged = {
    ...existing,
    ...(hasBrain ? {} : { [RAILS_BRAIN_ROLE]: { name: "Rails Brain", color: "accent" } }),
    ...(hasWorker ? {} : { [RAILS_WORKER_ROLE]: { name: "Rails Worker", color: "warning" } }),
  };
  const exe = path.basename(process.execPath).toLowerCase();
  const bin = exe && !exe.startsWith("bun") && !exe.startsWith("node") ? process.execPath : (process.env.OMP_COMMAND?.trim() || "omp");
  const args = ["config", "set", "modelTags", JSON.stringify(merged)];
  const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
  try {
    if (options?.sync) spawnSync(bin, args, { env, stdio: "ignore" });
    else { const child = spawn(bin, args, { env, stdio: "ignore" }); child.on("error", () => undefined); child.unref(); }
    return true;
  } catch (err) { void err; return false; }
}
export function listHostModels(hostCtx: any): any[] {
  const listed = hostCtx?.models?.list?.();
  const reg = hostCtx?.modelRegistry;
  let registry: unknown;
  try {
    const available = reg?.getAvailable?.();
    registry = Array.isArray(available) && available.length ? available : reg?.getAll?.();
  } catch { registry = []; }
  const models = new Map<string, any>();
  for (const m of [listed, registry].filter(Array.isArray).flat()) {
    if (!m || typeof m !== "object") continue;
    const key = m.provider && m.id ? `${m.provider}/${m.id}` : String(m.id ?? "");
    if (key && !models.has(key)) models.set(key, m);
  }
  return [...models.values()];
}
const findModelBySpec = (models: readonly any[], spec: string): any | undefined => models.find((m) => m && (`${m.provider}/${m.id}` === spec || m.id === spec));
function lookupRoleEntries(base: string, ompSettings: OmpModelRoles | undefined, seenRoles: ReadonlySet<string>): { role: string; entries: string[] } | null {
  if (seenRoles.size >= 4) return null;
  const role = (base.startsWith("@") ? base.slice(1) : base).toLowerCase();
  const roleVal = !role || role.includes("/") || seenRoles.has(role) ? undefined : readOmpModelRole(ompSettings, role);
  const entries = roleVal ? roleVal.split(",").map((s) => s.trim()).filter(Boolean) : [];
  return entries.length ? { role, entries } : null;
}
function resolveSingleModelEntry(
  rawEntry: string, inheritedThinking: string | undefined, hostCtx: any, models: readonly any[],
  ompSettings: OmpModelRoles | undefined, seenRoles: ReadonlySet<string>,
): ResolvedModel | null {
  const normalized = normalizeModelSpec(rawEntry);
  if (!normalized) return null;
  const exactFull = findModelBySpec(models, normalized);
  if (exactFull) return { model: exactFull, ...(inheritedThinking ? { thinking: inheritedThinking } : {}) };
  const { base, thinking: localThinking } = splitModelThinkingSuffix(normalized);
  let thinking = inheritedThinking ?? localThinking;
  const roleHit = lookupRoleEntries(base, ompSettings, seenRoles);
  if (roleHit) {
    if (!thinking) thinking = splitModelThinkingSuffix(roleHit.entries[0]!).thinking;
    const nextSeen = new Set(seenRoles); nextSeen.add(roleHit.role);
    for (const item of roleHit.entries) {
      const hit = resolveSingleModelEntry(item, thinking, hostCtx, models, ompSettings, nextSeen);
      if (hit) return hit;
    }
  }
  const hostResolve = hostCtx?.models?.resolve;
  const resolved = hostResolve?.(normalized)
    ?? hostResolve?.(base)
    ?? (!base.startsWith("@") && !base.includes("/") ? hostResolve?.(`@${base.toLowerCase()}`) : undefined)
    ?? findModelBySpec(models, base);
  return resolved != null ? { model: resolved, ...(thinking ? { thinking } : {}) } : null;
}
export function resolveExplicitModelSpec(spec: string | undefined, hostCtx: any, ompSettings?: OmpModelRoles): ResolvedModel | null {
  const normalized = normalizeModelSpec(spec);
  return normalized ? resolveSingleModelEntry(normalized, undefined, hostCtx, listHostModels(hostCtx), ompSettings, new Set()) : null;
}
export function resolveModelSpec(spec: string | undefined, hostCtx: any, ompSettings?: OmpModelRoles): ResolvedModel {
  const normalized = normalizeModelSpec(spec);
  if (!normalized) return { model: hostCtx?.model };
  const hit = resolveExplicitModelSpec(normalized, hostCtx, ompSettings);
  if (hit) return hit;
  const { thinking } = splitModelThinkingSuffix(normalized);
  return { model: hostCtx?.model, ...(thinking ? { thinking } : {}) };
}
export const ZERO_USAGE: UsageSummary = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
export const addUsage = (a: UsageSummary, b: UsageSummary): UsageSummary => ({
  inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens, costUsd: a.costUsd + b.costUsd,
});
export function normalizeUsageSummary(raw: unknown): UsageSummary | null {
  const u = asRecord(raw);
  if (!u) return null;
  const inputTokens = typeof u.inputTokens === "number" ? u.inputTokens : (typeof u.input === "number" ? u.input : undefined);
  const outputTokens = typeof u.outputTokens === "number" ? u.outputTokens : (typeof u.output === "number" ? u.output : undefined);
  const costObj = asRecord(u.cost);
  const costUsd = typeof u.costUsd === "number" ? u.costUsd : (typeof costObj?.total === "number" ? costObj.total : (typeof u.cost === "number" ? u.cost : 0));
  if (inputTokens === undefined && outputTokens === undefined) return null;
  return { inputTokens: Number.isFinite(inputTokens) ? inputTokens! : 0, outputTokens: Number.isFinite(outputTokens) ? outputTokens! : 0, costUsd: Number.isFinite(costUsd) ? costUsd : 0 };
}
export function modelSupportsImage(model: unknown): boolean | undefined {
  const input = model && typeof model === "object" ? (model as { input?: unknown }).input : undefined;
  return Array.isArray(input) ? input.some((m) => typeof m === "string" && m.toLowerCase() === "image") : undefined;
}
export function modelIdentity(model: unknown): string {
  if (!model || typeof model !== "object") return "";
  const m = model as { provider?: unknown; id?: unknown }, id = typeof m.id === "string" ? m.id.trim() : "";
  if (!id) return "";
  const provider = typeof m.provider === "string" ? m.provider.trim() : "";
  return provider ? `${provider}/${id}` : id;
}
const INFRA_HTTP_STATUSES = new Set([401, 402, 403, 408, 429, 500, 502, 503, 504, 529]);
const INFRA_ERROR_CODE_RE = /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ERR_NETWORK|RATE_LIMIT|INSUFFICIENT_QUOTA)$/i;
const MODEL_INFRA_ERROR_RE = new RegExp([
  "rate[_\\s-]limit|overloaded|service[_\\s-]unavailable|bad gateway|gateway timeout",
  "econnreset|econnrefused|etimedout|enotfound|ehostunreach|enetunreach|fetch failed|socket hang up",
  "usage[_\\s-]limit|insufficient[_\\s-]quota|authentication_error|invalid[_\\s-]api[_\\s-]key|model_not_found",
  "\\b(?:http|status|code|error)\\s*[:=]?\\s*(?:401|402|403|408|429|500|502|503|504|529)\\b",
].join("|"), "i");
export const isModelInfraError = (raw?: unknown): boolean => {
  if (!raw) return false;
  if (typeof raw === "string") return MODEL_INFRA_ERROR_RE.test(raw);
  if (typeof raw !== "object") return false;
  const r = raw as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown };
  const s = typeof r.status === "number" ? r.status : r.statusCode;
  return (typeof s === "number" && INFRA_HTTP_STATUSES.has(s)) || (typeof r.code === "string" && INFRA_ERROR_CODE_RE.test(r.code)) || (typeof r.message === "string" && MODEL_INFRA_ERROR_RE.test(r.message));
};
const MODEL_COOLDOWN_MS = 60_000;
const unavailableModels = new Map<string, number>();
export function resetModelAvailabilityCache(): void { unavailableModels.clear(); }
export function isModelCoolingDown(id: string): boolean {
  const until = id ? unavailableModels.get(id) : undefined;
  if (!until) return false;
  if (Date.now() < until) return true;
  unavailableModels.delete(id);
  return false;
}
export function markModelUnavailable(id: string): void {
  if (!id) return;
  if (unavailableModels.size >= 32) unavailableModels.clear();
  unavailableModels.set(id, Date.now() + MODEL_COOLDOWN_MS);
}
const QUERY_TOOLS = new Set(["read", "grep", "glob", "find", "ast_grep", "web_search", "wait", "ask", "todo"]);
const SESSION_META_TOOLS = new Set([
  "learn", "manage_skill", "context_notes", "new_context", "update_notes",
  "resolve", "reject", "propose", "report_issue", "goal", "think", "video_read",
]);
export function isHostReadOnlyTool(pi: any, toolName: string): boolean {
  if (!toolName) return false;
  if (typeof pi?.pi?.isReadOnlyAgent === "function") { try { return Boolean(pi.pi.isReadOnlyAgent({ tools: [toolName] })); } catch (err) { void err; } }
  return QUERY_TOOLS.has(toolName);
}
function hasNativeToolEntry(raw: unknown, name: string): boolean {
  if (!raw || typeof raw !== "object") return false;
  if (raw instanceof Set) return raw.has(name);
  if (Array.isArray(raw)) return raw.includes(name);
  return Object.hasOwn(raw, name);
}
export function isHostSessionMetaTool(pi: any, toolName: string): boolean {
  if (!toolName) return false;
  if (hasNativeToolEntry(pi?.pi?.SPECIAL_TOOL_NAMES, toolName) || hasNativeToolEntry(pi?.pi?.HIDDEN_TOOLS, toolName)) return true;
  return SESSION_META_TOOLS.has(toolName.toLowerCase());
}
