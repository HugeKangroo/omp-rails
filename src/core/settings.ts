import { existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { canRoleDispatch, isRoleReadOnly, roleAllowsBash } from "./policy.ts";
import {
  RIGOR_MODES, ROLE_THINKING_LEVELS,
  type EnhanceSettings, type FlowRoutingMode, type RigorMode, type RoleSpec,
  type RoleThinkingLevel, type SoloBlindCritiqueMode, type UsageSummary,
} from "./types.ts";

export const PLUGIN_NAME = "omp-enhance";
export const PUBLIC_ENHANCE_SETTING_KEYS = ["defaultRole", "rigor", "brainModel", "workerModel", "flowMaxCostUsd"] as const;
export type PublicEnhanceSettingKey = (typeof PUBLIC_ENHANCE_SETTING_KEYS)[number];
export const RIGOR_POLICY_DEFAULTS: Readonly<Record<RigorMode, {
  soloBlindCritiqueMode: SoloBlindCritiqueMode;
  flowMaxRepairRounds: number;
  supervisorInitialDelaySec: number;
  escalateToBrainAfterFailures: number;
}>> = {
  fast: { soloBlindCritiqueMode: "auto", flowMaxRepairRounds: 1, supervisorInitialDelaySec: 45, escalateToBrainAfterFailures: 2 },
  balanced: { soloBlindCritiqueMode: "auto", flowMaxRepairRounds: 2, supervisorInitialDelaySec: 30, escalateToBrainAfterFailures: 2 },
  strict: { soloBlindCritiqueMode: "always", flowMaxRepairRounds: 3, supervisorInitialDelaySec: 20, escalateToBrainAfterFailures: 1 },
};
export const OMP_MODEL_ROLE_IDS = ["default", "smol", "slow", "vision", "plan", "commit", "tiny", "memory", "task", "advisor", "widget", "image", "web", "speech", "dictation", "judge"] as const;

const MODEL_ROLE_SET = new Set<string>(OMP_MODEL_ROLE_IDS);
const RIGOR_MODE_SET = new Set<string>(RIGOR_MODES);
const THINKING_SET = new Set<string>(ROLE_THINKING_LEVELS);
const EXPLICIT_THINKING_SET = new Set<string>(ROLE_THINKING_LEVELS.filter((level) => level !== "inherit"));
const ROUTING_MODES = new Set<string>(["ask", "auto", "manual"]);
const CRITIQUE_MODES = new Set<string>(["auto", "always", "off"]);
const ROUTING_STRICTNESS: Record<FlowRoutingMode, number> = { auto: 0, ask: 1, manual: 2 };
const BOOL_TRUE = new Set(["true", "1", "yes", "on"]), BOOL_FALSE = new Set(["false", "0", "no", "off"]);
const DEFAULT_ROLE_OFF = new Set(["", "off", "false", "none", "null", "0", "no", "disabled"]), DEFAULT_ROLE_ON = new Set(["on", "true", "1", "yes", "enabled"]);
const clampInt = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, Math.round(value)));
export const stricterRoutingMode = (a: FlowRoutingMode, b: FlowRoutingMode): FlowRoutingMode => ROUTING_STRICTNESS[b] > ROUTING_STRICTNESS[a] ? b : a;

export function resolveDefaultRoleId(roles: ReadonlyMap<string, RoleSpec>, settings: EnhanceSettings, onWarning?: (warning: string) => void): string | null {
  if (settings.defaultRole === null) return null;
  const configured = roles.get(settings.defaultRole);
  if (configured && configured.internal !== true) return configured.id;
  const fallback = roles.has("coordinator") ? "coordinator" : null;
  onWarning?.(`Unknown defaultRole "${settings.defaultRole}"; falling back to ${fallback ?? "off"}.`);
  return fallback;
}

export const DEFAULT_ENHANCE_SETTINGS: EnhanceSettings = {
  defaultRole: null, rigor: "balanced", showStatusBar: true, supervisorEnabled: true, supervisorModel: "@advisor",
  supervisorThinking: "inherit", supervisorInitialDelaySec: 30, flowMaxRepairRounds: 2, flowRoutingMode: "auto",
  brainModel: "", workerModel: "", escalateToBrainAfterFailures: 2, enabledPacks: [],
  flowMaxCostUsd: 0, flowMaxWallClockSec: 0,
  soloBlindCritiqueMode: "auto", inheritSafeExtensions: false,
};

export type SettingSourceLayer = "default" | "global" | "project";
export interface SettingSourceInfo { layer: SettingSourceLayer; filePath?: string }
export type EnhanceSettingKey = keyof EnhanceSettings;
export interface EnhanceSettingsWithSources {
  settings: EnhanceSettings;
  sources: Record<EnhanceSettingKey, SettingSourceInfo>;
}

export interface LoadEnhanceSettingsOptions {
  cwd: string; pluginLockPath?: string; profile?: string; isProjectTrusted?: boolean; onWarning?: (warning: string) => void;
}

export function resolveActiveOmpProfile(explicitProfile?: string): string | undefined {
  const trimmed = (explicitProfile ?? process.env.OMP_PROFILE ?? process.env.PI_PROFILE)?.trim();
  return trimmed || undefined;
}

export function resolveDefaultPluginLockPath(explicitProfile?: string): string {
  if (process.env.OMP_ENHANCE_PLUGIN_LOCK_PATH?.trim()) return process.env.OMP_ENHANCE_PLUGIN_LOCK_PATH.trim();
  const profile = resolveActiveOmpProfile(explicitProfile);
  if (profile) return path.join(homedir(), ".omp", "profiles", profile, "plugins", "omp-plugins.lock.json");
  const agentDir = process.env.OMP_CODING_AGENT_DIR ?? process.env.PI_CODING_AGENT_DIR;
  if (agentDir?.trim()) { const c = path.join(path.resolve(agentDir.trim(), ".."), "plugins", "omp-plugins.lock.json"); if (existsSync(c)) return c; }
  return path.join(homedir(), ".omp", "plugins", "omp-plugins.lock.json");
}
export function resolveDefaultGlobalRolesDir(explicitProfile?: string): string {
  if (process.env.OMP_ENHANCE_GLOBAL_ROLES_DIR?.trim()) return process.env.OMP_ENHANCE_GLOBAL_ROLES_DIR.trim();
  const profile = resolveActiveOmpProfile(explicitProfile);
  if (profile) { const d = path.join(homedir(), ".omp", "profiles", profile, "enhance", "roles"); if (existsSync(d)) return d; }
  return path.join(homedir(), ".omp", "enhance", "roles");
}
export function readJsonRecord(filePath: string, onWarning?: (warning: string) => void): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try { const p: unknown = JSON.parse(readFileSync(filePath, "utf8")); return p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : null; }
  catch (error) { onWarning?.(`Ignored malformed settings file ${filePath}: ${error instanceof Error ? error.message : String(error)}`); return null; }
}
export function collectProjectOverrideFiles(cwd: string): string[] {
  const start = path.resolve(cwd), stopRoots = new Set<string>([path.resolve(homedir()), path.resolve(tmpdir()), path.parse(start).root]), dirs: string[] = [];
  for (let current = start; ; ) {
    dirs.unshift(current);
    if (existsSync(path.join(current, ".git"))) break;
    const parent = path.dirname(current);
    if (parent === current || stopRoots.has(parent)) break;
    current = parent;
  }
  return dirs.map((dir) => path.join(dir, ".omp", "plugin-overrides.json"));
}
function parseBoolSetting(key: string, val: unknown, onWarning?: (w: string) => void): boolean | undefined {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") { const low = val.trim().toLowerCase(); if (BOOL_TRUE.has(low)) return true; if (BOOL_FALSE.has(low)) return false; }
  if (val !== undefined) onWarning?.(`Ignored invalid setting "${key}": expected boolean, got ${JSON.stringify(val)}.`);
  return undefined;
}
function parseIntSetting(key: string, val: unknown, min: number, max: number, onWarning?: (w: string) => void): number | undefined {
  if (typeof val === "number" && Number.isFinite(val)) return clampInt(val, min, max);
  if (typeof val === "string" && /^-?\d+(?:\.\d+)?$/.test(val.trim())) return clampInt(Number(val.trim()), min, max);
  if (val !== undefined) onWarning?.(`Ignored invalid setting "${key}": expected number, got ${JSON.stringify(val)}.`);
  return undefined;
}
function parseFloatSetting(key: string, val: unknown, min: number, max: number, onWarning?: (w: string) => void): number | undefined {
  if (typeof val === "number" && Number.isFinite(val)) return Math.min(max, Math.max(min, val));
  if (typeof val === "string" && /^-?\d+(?:\.\d+)?$/.test(val.trim())) return Math.min(max, Math.max(min, Number(val.trim())));
  if (val !== undefined) onWarning?.(`Ignored invalid setting "${key}": expected number, got ${JSON.stringify(val)}.`);
  return undefined;
}
function applyRawPatch(
  target: EnhanceSettings,
  raw: unknown,
  onWarning?: (w: string) => void,
  layer: "global" | "project" = "project",
): EnhanceSettingKey[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const r = raw as Record<string, unknown>, applied: EnhanceSettingKey[] = [];
  let globalRigorWins = false;
  if (r.defaultRole !== undefined) {
    if (r.defaultRole === null || r.defaultRole === false) { target.defaultRole = null; applied.push("defaultRole"); }
    else if (r.defaultRole === true) { target.defaultRole = "coordinator"; applied.push("defaultRole"); }
    else if (typeof r.defaultRole === "string") { const t = r.defaultRole.trim(), low = t.toLowerCase(); target.defaultRole = DEFAULT_ROLE_OFF.has(low) ? null : DEFAULT_ROLE_ON.has(low) ? "coordinator" : t; applied.push("defaultRole"); }
    else onWarning?.(`Ignored invalid setting "defaultRole": ${JSON.stringify(r.defaultRole)}.`);
  }
  if (r.rigor !== undefined) {
    const low = typeof r.rigor === "string" ? r.rigor.trim().toLowerCase() : "";
    if (low && RIGOR_MODE_SET.has(low)) {
      const mode = low as RigorMode;
      const derived = RIGOR_POLICY_DEFAULTS[mode];
      target.rigor = mode;
      target.soloBlindCritiqueMode = derived.soloBlindCritiqueMode;
      target.flowMaxRepairRounds = derived.flowMaxRepairRounds;
      target.supervisorInitialDelaySec = derived.supervisorInitialDelaySec;
      target.escalateToBrainAfterFailures = derived.escalateToBrainAfterFailures;
      applied.push("rigor", "soloBlindCritiqueMode", "flowMaxRepairRounds", "supervisorInitialDelaySec", "escalateToBrainAfterFailures");
      if (layer === "global") globalRigorWins = true;
    } else onWarning?.(`Ignored invalid setting "rigor": ${JSON.stringify(r.rigor)}.`);
  }
  const warnSupersededGlobal = (key: string): void => {
    onWarning?.(
      `Global setting "${key}" was superseded by rigor="${target.rigor}"; use .omp/plugin-overrides.json for project-specific overrides.`,
    );
  };
  const showBar = parseBoolSetting("showStatusBar", r.showStatusBar, onWarning); if (showBar !== undefined) { target.showStatusBar = showBar; applied.push("showStatusBar"); }
  const supOn = parseBoolSetting("supervisorEnabled", r.supervisorEnabled, onWarning); if (supOn !== undefined) { target.supervisorEnabled = supOn; applied.push("supervisorEnabled"); }
  if (r.supervisorModel !== undefined) {
    if (r.supervisorModel === null || (typeof r.supervisorModel === "string" && !r.supervisorModel.trim())) { target.supervisorModel = DEFAULT_ENHANCE_SETTINGS.supervisorModel; applied.push("supervisorModel"); }
    else if (typeof r.supervisorModel === "string") { target.supervisorModel = r.supervisorModel.trim(); applied.push("supervisorModel"); }
    else onWarning?.(`Ignored invalid setting "supervisorModel": ${JSON.stringify(r.supervisorModel)}.`);
  }
  if (r.supervisorThinking !== undefined) {
    const low = typeof r.supervisorThinking === "string" ? r.supervisorThinking.trim().toLowerCase() : "";
    if (low && THINKING_SET.has(low)) { target.supervisorThinking = low as RoleThinkingLevel; applied.push("supervisorThinking"); }
    else onWarning?.(`Ignored invalid setting "supervisorThinking": ${JSON.stringify(r.supervisorThinking)}.`);
  }
  if (r.supervisorInitialDelaySec !== undefined && globalRigorWins) {
    warnSupersededGlobal("supervisorInitialDelaySec");
  } else {
    const delaySec = parseIntSetting("supervisorInitialDelaySec", r.supervisorInitialDelaySec, 5, 600, onWarning);
    if (delaySec !== undefined) { target.supervisorInitialDelaySec = delaySec; applied.push("supervisorInitialDelaySec"); }
  }
  if (r.flowMaxRepairRounds !== undefined && globalRigorWins) {
    warnSupersededGlobal("flowMaxRepairRounds");
  } else {
    const maxRep = parseIntSetting("flowMaxRepairRounds", r.flowMaxRepairRounds, 0, 10, onWarning);
    if (maxRep !== undefined) { target.flowMaxRepairRounds = maxRep; applied.push("flowMaxRepairRounds"); }
  }
  if (r.flowRoutingMode !== undefined) {
    const low = typeof r.flowRoutingMode === "string" ? r.flowRoutingMode.trim().toLowerCase() : "";
    if (low && ROUTING_MODES.has(low)) { target.flowRoutingMode = low as FlowRoutingMode; applied.push("flowRoutingMode"); }
    else onWarning?.(`Ignored invalid setting "flowRoutingMode": ${JSON.stringify(r.flowRoutingMode)}.`);
  }
  for (const key of ["brainModel", "workerModel"] as const) {
    if (r[key] !== undefined) {
      if (r[key] === null) { target[key] = ""; applied.push(key); } else if (typeof r[key] === "string") { target[key] = r[key].trim(); applied.push(key); }
      else onWarning?.(`Ignored invalid setting "${key}": ${JSON.stringify(r[key])}.`);
    }
  }
  if (r.escalateToBrainAfterFailures !== undefined && globalRigorWins) {
    warnSupersededGlobal("escalateToBrainAfterFailures");
  } else {
    const escAfter = parseIntSetting("escalateToBrainAfterFailures", r.escalateToBrainAfterFailures, 0, 6, onWarning);
    if (escAfter !== undefined) { target.escalateToBrainAfterFailures = escAfter; applied.push("escalateToBrainAfterFailures"); }
  }
  if (r.enabledPacks !== undefined) {
    if (r.enabledPacks === null) { target.enabledPacks = []; applied.push("enabledPacks"); }
    else if (typeof r.enabledPacks === "string") { target.enabledPacks = [...new Set(r.enabledPacks.split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean))]; applied.push("enabledPacks"); }
    else if (Array.isArray(r.enabledPacks) && r.enabledPacks.every((v) => typeof v === "string")) { target.enabledPacks = [...new Set((r.enabledPacks as string[]).map((s) => s.trim().toLowerCase()).filter(Boolean))]; applied.push("enabledPacks"); }
    else onWarning?.(`Ignored invalid setting "enabledPacks": ${JSON.stringify(r.enabledPacks)}.`);
  }
  const maxCost = parseFloatSetting("flowMaxCostUsd", r.flowMaxCostUsd, 0, 1_000, onWarning);
  if (maxCost !== undefined) { target.flowMaxCostUsd = maxCost; applied.push("flowMaxCostUsd"); }
  const maxWall = parseIntSetting("flowMaxWallClockSec", r.flowMaxWallClockSec, 0, 86_400, onWarning);
  if (maxWall !== undefined) { target.flowMaxWallClockSec = maxWall; applied.push("flowMaxWallClockSec"); }
  if (r.soloBlindCritiqueMode !== undefined) {
    if (globalRigorWins) {
      warnSupersededGlobal("soloBlindCritiqueMode");
    } else {
      const low = typeof r.soloBlindCritiqueMode === "string" ? r.soloBlindCritiqueMode.trim().toLowerCase() : "";
      if (low && CRITIQUE_MODES.has(low)) { target.soloBlindCritiqueMode = low as SoloBlindCritiqueMode; applied.push("soloBlindCritiqueMode"); }
      else onWarning?.(`Ignored invalid setting "soloBlindCritiqueMode": ${JSON.stringify(r.soloBlindCritiqueMode)}.`);
    }
  }
  const inhExt = parseBoolSetting("inheritSafeExtensions", r.inheritSafeExtensions, onWarning);
  if (inhExt !== undefined) { target.inheritSafeExtensions = inhExt; applied.push("inheritSafeExtensions"); }
  return applied;
}
export function loadEnhanceSettingsWithSources(options: LoadEnhanceSettingsOptions): EnhanceSettingsWithSources {
  const effective: EnhanceSettings = { ...DEFAULT_ENHANCE_SETTINGS, enabledPacks: [...(DEFAULT_ENHANCE_SETTINGS.enabledPacks ?? [])] };
  const sources = Object.fromEntries(Object.keys(DEFAULT_ENHANCE_SETTINGS).map((k) => [k, { layer: "default" }])) as Record<EnhanceSettingKey, SettingSourceInfo>;
  const lockPath = options.pluginLockPath ?? resolveDefaultPluginLockPath(options.profile), lock = readJsonRecord(lockPath, options.onWarning);
  for (const k of applyRawPatch(
    effective,
    (lock?.settings as Record<string, unknown> | undefined)?.[PLUGIN_NAME],
    options.onWarning,
    "global",
  )) sources[k] = { layer: "global", filePath: lockPath };
  const enhanceYaml = path.join(options.cwd, ".omp", "enhance.yaml"), enhanceYml = path.join(options.cwd, ".omp", "enhance.yml");
  if (options.isProjectTrusted === false) {
    if (existsSync(path.join(options.cwd, ".omp", "plugin-overrides.json")) || existsSync(enhanceYaml) || existsSync(enhanceYml)) options.onWarning?.(`Skipped untrusted project settings in ${path.join(options.cwd, ".omp")} (workspace is not trusted).`);
    return { settings: effective, sources };
  }
  for (const overrideFile of collectProjectOverrideFiles(options.cwd)) {
    const proj = readJsonRecord(overrideFile, options.onWarning);
    for (const k of applyRawPatch(
      effective,
      (proj?.settings as Record<string, unknown> | undefined)?.[PLUGIN_NAME],
      options.onWarning,
      "project",
    )) sources[k] = { layer: "project", filePath: overrideFile };
  }
  const deprecatedFile = existsSync(enhanceYaml) ? enhanceYaml : (existsSync(enhanceYml) ? enhanceYml : null);
  if (deprecatedFile) options.onWarning?.(`Deprecated config file ${deprecatedFile} is ignored; configure omp-enhance exclusively via OMP /settings → Plugins or .omp/plugin-overrides.json.`);
  return { settings: effective, sources };
}

export const loadEnhanceSettings = (options: LoadEnhanceSettingsOptions): EnhanceSettings => loadEnhanceSettingsWithSources(options).settings;

export function splitModelThinkingSuffix(spec: string): { base: string; thinking?: Exclude<RoleThinkingLevel, "inherit"> } {
  const trimmed = spec.trim(), idx = trimmed.lastIndexOf(":");
  if (idx <= 0) return { base: trimmed };
  const suffix = trimmed.slice(idx + 1).trim().toLowerCase();
  if (!EXPLICIT_THINKING_SET.has(suffix)) return { base: trimmed };
  const base = trimmed.slice(0, idx).trim();
  return base ? { base, thinking: suffix as Exclude<RoleThinkingLevel, "inherit"> } : { base: trimmed };
}

export function normalizeModelSpec(spec: string | undefined): string | undefined {
  const trimmed = spec?.trim();
  if (!trimmed || trimmed === "inherit") return undefined;
  const { base, thinking } = splitModelThinkingSuffix(trimmed);
  if (!base || base === "inherit") return undefined;
  const normBase = base.startsWith("@") || !MODEL_ROLE_SET.has(base) ? base : `@${base}`;
  return thinking ? `${normBase}:${thinking}` : normBase;
}

export const modelSupportsVision = (model: unknown): boolean | null =>
  model && typeof model === "object" && Array.isArray((model as { input?: unknown }).input)
    ? ((model as { input: unknown[] }).input).includes("image")
    : null;

export interface ModelSettingsReader {
  readModelRole?: (roleTag: string) => string | undefined;
  getThinkingLevel?: () => string | undefined;
}

export function listHostModels(hostCtx: any): any[] {
  const fromLegacy: any[] = Array.isArray(hostCtx?.models?.list?.()) ? hostCtx.models.list() : [];
  const reg = hostCtx?.modelRegistry;
  let fromReg: any[] = [];
  if (reg) {
    try {
      const avail = typeof reg.getAvailable === "function" ? reg.getAvailable() : null;
      const all = !Array.isArray(avail) || avail.length === 0
        ? (typeof reg.getAll === "function" ? reg.getAll() : null)
        : avail;
      if (Array.isArray(all)) fromReg = all;
    } catch { /* Unavailable registry falls back to legacy models.list(). */ }
  }
  const seen = new Set<string>(), out: any[] = [];
  for (const m of [...fromLegacy, ...fromReg]) {
    if (!m || typeof m !== "object") continue;
    const key = m.provider && m.id ? `${m.provider}/${m.id}` : String(m.id ?? "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out;
}

function resolveModelSpecInner(spec: string | undefined, hostCtx: any, settingsReader: ModelSettingsReader | undefined, visitedRoles: Set<string>): unknown {
  const normalized = normalizeModelSpec(spec);
  if (!normalized) return hostCtx?.model;
  const list = listHostModels(hostCtx);
  if (!normalized.startsWith("@")) {
    const literalMatch = list.find((m) => m && (`${m.provider}/${m.id}` === normalized || m.id === normalized));
    if (literalMatch !== undefined) return literalMatch;
  }
  const { base } = splitModelThinkingSuffix(normalized);
  if (base.startsWith("@")) {
    const roleTag = base.slice(1);
    let resolved = hostCtx?.models?.resolve?.(base);
    if ((resolved === undefined || resolved === null) && !visitedRoles.has(roleTag)) {
      const configured = settingsReader?.readModelRole?.(roleTag)?.split(",")[0]?.trim();
      if (configured) { const nextVisited = new Set(visitedRoles); nextVisited.add(roleTag); resolved = resolveModelSpecInner(configured, hostCtx, settingsReader, nextVisited); }
    }
    if (base === "@vision") {
      if (resolved !== undefined && resolved !== null && modelSupportsVision(resolved) !== false) return resolved;
      if (modelSupportsVision(hostCtx?.model) === true) return hostCtx.model;
      return list.find((m) => modelSupportsVision(m) === true) ?? (resolved !== undefined && resolved !== null ? resolved : hostCtx?.model);
    }
    return resolved !== undefined && resolved !== null ? resolved : hostCtx?.model;
  }
  const resolved = (normalized !== base ? hostCtx?.models?.resolve?.(normalized) : undefined) ?? hostCtx?.models?.resolve?.(base);
  if (resolved !== undefined && resolved !== null) return resolved;
  return list.find((m) => m && (`${m.provider}/${m.id}` === base || m.id === base)) ?? hostCtx?.model;
}

export const resolveModelSpec = (spec: string | undefined, hostCtx: any, settingsReader?: ModelSettingsReader): unknown => resolveModelSpecInner(spec, hostCtx, settingsReader, new Set<string>());

export function extractModelSpecThinking(spec: string | undefined, settingsReader: ModelSettingsReader | undefined, hostCtx: any, resolvedModel?: unknown): Exclude<RoleThinkingLevel, "inherit"> | undefined {
  const normalized = normalizeModelSpec(spec);
  if (!normalized) return undefined;
  const list = listHostModels(hostCtx);
  if (!normalized.startsWith("@") && list.some((m) => m && (`${m.provider}/${m.id}` === normalized || m.id === normalized))) return undefined;
  const { base, thinking } = splitModelThinkingSuffix(normalized);
  if (thinking) return thinking;
  if (!base.startsWith("@")) return undefined;
  if (base === "@vision") {
    const directVision = hostCtx?.models?.resolve?.("@vision");
    if (directVision !== undefined && directVision !== null && modelSupportsVision(directVision) === false && resolvedModel !== directVision) return undefined;
  }
  const visited = new Set<string>();
  let roleTag = base.slice(1);
  while (roleTag && !visited.has(roleTag) && visited.size < 8) {
    visited.add(roleTag);
    const nextNorm = normalizeModelSpec(settingsReader?.readModelRole?.(roleTag)?.split(",")[0]?.trim());
    if (!nextNorm) return undefined;
    if (!nextNorm.startsWith("@") && list.some((m) => m && (`${m.provider}/${m.id}` === nextNorm || m.id === nextNorm))) return undefined;
    const parsed = splitModelThinkingSuffix(nextNorm);
    if (parsed.thinking) return parsed.thinking;
    if (!parsed.base.startsWith("@")) return undefined;
    roleTag = parsed.base.slice(1);
  }
  return undefined;
}

export function isVisionSpecialistRole(role: Pick<RoleSpec, "id" | "model"> | null | undefined): boolean {
  if (!role) return false;
  return role.id === "vision" || normalizeModelSpec(role.model) === "@vision";
}

export function isBrainRole(role: RoleSpec): boolean {
  if (role.tier === "brain") return true;
  if (role.tier === "worker") return false;
  if (canRoleDispatch(role)) return true;
  if (isVisionSpecialistRole(role)) return false;
  return isRoleReadOnly(role) && !roleAllowsBash(role);
}

export function resolveEffectiveRoleModelSpec(role: RoleSpec, settings: EnhanceSettings = DEFAULT_ENHANCE_SETTINGS): string | undefined {
  if (role.id === "supervisor") return role.source !== "builtin" && role.model !== undefined ? role.model : settings.supervisorModel;
  if (role.model !== undefined && role.model !== "inherit") return role.model;
  if (role.internal === true) return role.model;
  const paired = isBrainRole(role) ? settings.brainModel?.trim() : settings.workerModel?.trim();
  return paired || role.model;
}

export function resolveRoleRuntimeConfig(
  role: RoleSpec, settingsReader: ModelSettingsReader | undefined, hostCtx: any, settings: EnhanceSettings = DEFAULT_ENHANCE_SETTINGS,
): { model: unknown; thinkingLevel: string | undefined } {
  const isSup = role.id === "supervisor";
  const modelSpec = resolveEffectiveRoleModelSpec(role, settings);
  const thinkSpec = isSup ? (role.source !== "builtin" && role.thinking !== undefined ? role.thinking : settings.supervisorThinking) : role.thinking;
  const model = resolveModelSpec(modelSpec, hostCtx, settingsReader);
  const explicitThinking = thinkSpec && thinkSpec !== "inherit" ? thinkSpec : undefined;
  const roleSuffixThinking = explicitThinking ? undefined : extractModelSpecThinking(modelSpec, settingsReader, hostCtx, model);
  return { model, thinkingLevel: explicitThinking ?? roleSuffixThinking ?? settingsReader?.getThinkingLevel?.() };
}

export function normalizeUsageSummary(raw: unknown): UsageSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const u = raw as Record<string, unknown>;
  const inputTokens = typeof u.inputTokens === "number" ? u.inputTokens : typeof u.input === "number" ? u.input : undefined;
  const outputTokens = typeof u.outputTokens === "number" ? u.outputTokens : typeof u.output === "number" ? u.output : undefined;
  const costObj = typeof u.cost === "object" && u.cost !== null ? (u.cost as Record<string, unknown>) : null;
  const costUsd = typeof u.costUsd === "number" ? u.costUsd : typeof costObj?.total === "number" ? costObj.total : typeof u.cost === "number" ? u.cost : 0;
  if (inputTokens === undefined && outputTokens === undefined) return null;
  return {
    inputTokens: Number.isFinite(inputTokens) ? inputTokens! : 0,
    outputTokens: Number.isFinite(outputTokens) ? outputTokens! : 0,
    costUsd: Number.isFinite(costUsd) ? costUsd : 0,
  };
}
