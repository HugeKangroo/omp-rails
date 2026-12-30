import { homedir } from "node:os";
import path from "node:path";
import { findImmutableViolations, findWritablePathViolations, loadProjectImmutablePaths, normalizeImmutablePatterns } from "./doc-governance.ts";
import { asRecord, cleanStringList, matchesGlobList, normalizeRelPath, resolveSafeTargetRealpath, safeRealpath, stripUriSelectors } from "./paths.ts";
import { forEachProjectOverride, getOmpSettings, readPluginOverrideSettings } from "./settings.ts";
import type { AllowedAgentsSpec, CapabilityGrant, CapabilityGrantOverride, ExecCapability, ExternalCapability, FsCapability, LocalUriAccess, StepInput, StepMode } from "./types.ts";
export const FS_RANK: Record<FsCapability, number> = { none: 0, read: 1, write: 2 };
export const EXEC_RANK: Record<ExecCapability, number> = { none: 0, probe_or_verify: 1, full: 2 };
export const EXT_RANK: Record<ExternalCapability, number> = { none: 0, read_only: 1, mutating: 2 };
const LOCAL_URI_RANK: Record<LocalUriAccess, number> = { none: 0, read_shared: 1, write_flow: 2 };
const SENSITIVE_HOME_DIRS = [".omp", ".ssh", ".gnupg", ".aws"];
const minBy = <T extends string>(a: T, b: T, rank: Record<T, number>): T => (rank[a] <= rank[b] ? a : b);
const uniqStrings = (items: readonly string[]): string[] => [...new Set(items.filter(Boolean))];
const expandHome = (raw: string): string => raw === "~" ? homedir() : (raw.startsWith("~/") ? path.join(homedir(), raw.slice(2)) : raw);
const globBase = (pattern: string): string => {
  const segs: string[] = [];
  for (const s of normalizeRelPath(pattern).split("/")) {
    if (!s || /[*?[\]{}!]/.test(s)) break;
    segs.push(s);
  }
  return segs.join("/") || ".";
};
export function isSensitiveExternalPath(absPath: string): boolean {
  const norm = safeRealpath(absPath);
  return SENSITIVE_HOME_DIRS.some((d) => {
    const blocked = safeRealpath(path.join(homedir(), d));
    return norm === blocked || norm.startsWith(blocked + path.sep);
  });
}
export function normalizeExternalPathPrefix(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const expanded = expandHome(raw.trim());
  if (!expanded || !path.isAbsolute(expanded) || expanded.includes("\0")) return null;
  const norm = safeRealpath(expanded);
  return isSensitiveExternalPath(norm) ? null : norm;
}
export function normalizeDeniedPathEntry(raw: unknown, cwd: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  if (trimmed === "~" || trimmed.startsWith("~/") || path.isAbsolute(trimmed)) return safeRealpath(expandHome(trimmed));
  return normalizeImmutablePatterns(cwd, [trimmed])[0] ?? null;
}
export function normalizeSshUriPrefix(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\/+$/, "");
  const m = /^ssh:\/\/([^/\s?#]+)(\/.*)?$/i.exec(trimmed);
  if (!m) return null;
  const p = path.posix.normalize(m[2] || "/");
  return `ssh://${m[1]!.toLowerCase()}${p === "/" ? "" : p.replace(/\/+$/, "")}`;
}
export const isPathUnderPrefix = (target: string, prefix: string): boolean => {
  const normP = prefix.replace(/\/+$/, "");
  if (!normP) return false;
  return target === normP || target.startsWith(normP + (normP.includes("/") ? "/" : path.sep)) || target.startsWith(normP + "/");
};
export function matchesDeniedPath(rawTarget: string, resolvedAbs: string, cwd: string, deniedPaths?: readonly string[]): boolean {
  if (!deniedPaths?.length) return false;
  const normAbs = safeRealpath(resolvedAbs), root = safeRealpath(cwd), base = path.posix.basename(normalizeRelPath(normAbs));
  const rel = normAbs === root ? "." : (normAbs.startsWith(root + path.sep) ? normalizeRelPath(path.relative(root, normAbs)) : "");
  const rawRel = normalizeRelPath(rawTarget);
  for (const entry of deniedPaths) {
    if (path.isAbsolute(entry)) {
      if (isPathUnderPrefix(normAbs, safeRealpath(entry))) return true;
    } else if ((rel && matchesGlobList(rel, [entry])) || (!path.isAbsolute(rawTarget) && matchesGlobList(rawRel, [entry])) || (!entry.includes("/") && matchesGlobList(base, [entry]))) {
      return true;
    }
  }
  return false;
}
export function modeToCapabilityGrant(mode: StepMode, opts?: { readOnlyRepair?: boolean; oneShotIrreversible?: boolean }): CapabilityGrant {
  const oneShot = opts?.oneShotIrreversible ? { oneShotIrreversible: true } : {};
  if (mode === "read") {
    const delegate = opts?.readOnlyRepair ? { maxDepth: 0 as const } : { maxDepth: 1 as const, allowedAgents: "read_only" as const };
    return { fs: "read", uris: { local: "read_shared" }, exec: "none", external: "none", delegate };
  }
  if (mode === "check") return { fs: "read", uris: { local: "read_shared" }, exec: "probe_or_verify", external: "none", delegate: { maxDepth: 1, allowedAgents: "read_only" } };
  if (mode === "action") {
    return opts?.readOnlyRepair
      ? { fs: "read", uris: { local: "read_shared" }, exec: "none", external: "read_only", ...oneShot, tools: { allowMutatingMcp: false }, delegate: { maxDepth: 0 } }
      : { fs: "read", uris: { local: "write_flow" }, exec: "full", external: "mutating", ...oneShot, tools: { allowMutatingMcp: true }, delegate: { maxDepth: 1, allowedAgents: "read_only" } };
  }
  return opts?.readOnlyRepair
    ? { fs: "write", uris: { local: "write_flow" }, exec: "full", external: "read_only", tools: { allowMutatingMcp: false }, delegate: { maxDepth: 0 } }
    : { fs: "write", uris: { local: "write_flow" }, exec: "full", external: "mutating", tools: { allowMutatingMcp: true }, delegate: { maxDepth: 1, allowedAgents: "*" } };
}
export function inferStepModeFromGrant(grant?: CapabilityGrantOverride): StepMode | undefined {
  if (!grant) return undefined;
  if (grant.fs === "write" || (grant.writablePaths && grant.writablePaths.length > 0)) return "write";
  if (grant.external === "mutating" || grant.oneShotIrreversible || grant.uris?.ssh?.write?.length) return "action";
  if (grant.exec === "probe_or_verify" || grant.exec === "full") return grant.external === "read_only" ? "action" : "check";
  return "read";
}
function parseExternalPaths(raw: unknown): { read?: string[]; write?: string[] } | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const read = Array.isArray(rec.read) ? rec.read.map(normalizeExternalPathPrefix).filter((x): x is string => x !== null) : undefined;
  const write = Array.isArray(rec.write) ? rec.write.map(normalizeExternalPathPrefix).filter((x): x is string => x !== null) : undefined;
  if (read === undefined && write === undefined) return undefined;
  return { ...(read !== undefined ? { read: uniqStrings(read) } : {}), ...(write !== undefined ? { write: uniqStrings(write) } : {}) };
}
function parseUris(raw: unknown): CapabilityGrant["uris"] | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const local = typeof rec.local === "string" && rec.local in LOCAL_URI_RANK ? rec.local as LocalUriAccess : undefined;
  const sshRec = asRecord(rec.ssh);
  const sshRead = Array.isArray(sshRec?.read) ? sshRec.read.map(normalizeSshUriPrefix).filter((x): x is string => x !== null) : undefined;
  const sshWrite = Array.isArray(sshRec?.write) ? sshRec.write.map(normalizeSshUriPrefix).filter((x): x is string => x !== null) : undefined;
  const ssh = sshRead !== undefined || sshWrite !== undefined
    ? { ...(sshRead !== undefined ? { read: uniqStrings(sshRead) } : {}), ...(sshWrite !== undefined ? { write: uniqStrings(sshWrite) } : {}) }
    : undefined;
  if (!local && !ssh) return undefined;
  return { ...(local ? { local } : {}), ...(ssh ? { ssh } : {}) };
}
function parseDelegate(raw: unknown): CapabilityGrant["delegate"] | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const depth = rec.maxDepth === 0 || rec.maxDepth === 1 || rec.maxDepth === 2 ? rec.maxDepth : undefined;
  const maxConc = typeof rec.maxConcurrency === "number" && Number.isInteger(rec.maxConcurrency) && rec.maxConcurrency >= 1 ? rec.maxConcurrency : undefined;
  const aa = rec.allowedAgents === "read_only" || rec.allowedAgents === "*" ? rec.allowedAgents : cleanStringList(rec.allowedAgents);
  if (depth === undefined && maxConc === undefined && aa === undefined) return undefined;
  return { maxDepth: depth ?? 1, ...(maxConc !== undefined ? { maxConcurrency: maxConc } : {}), ...(aa !== undefined ? { allowedAgents: aa } : {}) };
}
function parseToolsOverride(raw: unknown): CapabilityGrant["tools"] | undefined {
  const toolsRec = asRecord(raw);
  if (!toolsRec) return undefined;
  const allow = cleanStringList(toolsRec.allow), deny = cleanStringList(toolsRec.deny), mcpServers = cleanStringList(toolsRec.mcpServers);
  const allowMutatingMcp = typeof toolsRec.allowMutatingMcp === "boolean" ? toolsRec.allowMutatingMcp : undefined;
  if (allow === undefined && deny === undefined && mcpServers === undefined && allowMutatingMcp === undefined) return undefined;
  return {
    ...(allow !== undefined ? { allow: uniqStrings(allow) } : {}), ...(deny !== undefined ? { deny: uniqStrings(deny) } : {}),
    ...(mcpServers !== undefined ? { mcpServers: uniqStrings(mcpServers) } : {}), ...(allowMutatingMcp !== undefined ? { allowMutatingMcp } : {}),
  };
}
export function parseCapabilityGrantOverride(raw: unknown, cwd: string): CapabilityGrantOverride | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const out: CapabilityGrantOverride = {};
  if (typeof rec.fs === "string" && rec.fs in FS_RANK) out.fs = rec.fs as FsCapability;
  if (typeof rec.exec === "string" && rec.exec in EXEC_RANK) out.exec = rec.exec as ExecCapability;
  if (typeof rec.external === "string" && rec.external in EXT_RANK) out.external = rec.external as ExternalCapability;
  if (typeof rec.oneShotIrreversible === "boolean") out.oneShotIrreversible = rec.oneShotIrreversible;
  if (Array.isArray(rec.writablePaths)) out.writablePaths = rec.writablePaths.length === 0 ? [] : normalizeImmutablePatterns(cwd, rec.writablePaths);
  if (Array.isArray(rec.immutablePaths)) out.immutablePaths = normalizeImmutablePatterns(cwd, rec.immutablePaths);
  if (Array.isArray(rec.deniedPaths)) out.deniedPaths = uniqStrings(rec.deniedPaths.map((x) => normalizeDeniedPathEntry(x, cwd)).filter((x): x is string => x !== null));
  const extPaths = parseExternalPaths(rec.externalPaths), uris = parseUris(rec.uris);
  const tools = parseToolsOverride(rec.tools), delegate = parseDelegate(rec.delegate);
  if (extPaths) out.externalPaths = extPaths;
  if (uris) out.uris = uris;
  if (tools) out.tools = tools;
  if (delegate) out.delegate = delegate;
  return Object.keys(out).length ? out : undefined;
}
function intersectPrefixLists(parent?: readonly string[], child?: readonly string[]): string[] | undefined {
  if (parent === undefined && child === undefined) return undefined;
  if (parent === undefined) return [...child!];
  if (child === undefined) return [...parent];
  const out = new Set<string>();
  for (const c of child) if (parent.some((p) => isPathUnderPrefix(c, p))) out.add(c);
  for (const p of parent) if (child.some((c) => isPathUnderPrefix(p, c))) out.add(p);
  return [...out];
}
function intersectGlobLists(parent?: readonly string[], child?: readonly string[]): string[] | undefined {
  if (parent === undefined && child === undefined) return undefined;
  if (parent === undefined) return [...child!];
  if (child === undefined) return [...parent];
  const covered = (cand: string, group: readonly string[]) => {
    const base = globBase(cand);
    return group.some((g) => g === cand || matchesGlobList(base, [g]) || base.startsWith(`${globBase(g)}/`));
  };
  return uniqStrings([...child.filter((c) => covered(c, parent)), ...parent.filter((p) => covered(p, child))]);
}
function intersectLowerStrings(parent?: readonly string[], child?: readonly string[]): string[] | undefined {
  if (parent === undefined && child === undefined) return undefined;
  if (parent === undefined) return [...child!];
  if (child === undefined) return [...parent];
  const pSet = new Set(parent.map((s) => s.toLowerCase()));
  return uniqStrings(child.filter((s) => pSet.has(s.toLowerCase())));
}
function intersectAllowedAgents(parent?: AllowedAgentsSpec, child?: AllowedAgentsSpec, readOnlyAgents?: ReadonlySet<string>): AllowedAgentsSpec | undefined {
  if (parent === undefined && child === undefined) return undefined;
  if (parent === undefined) return child;
  if (child === undefined || child === "*") return parent;
  if (parent === "*") return child;
  const ro = readOnlyAgents ?? new Set(["scout"]);
  if (parent === "read_only" && child === "read_only") return "read_only";
  if (parent === "read_only") return Array.isArray(child) ? child.filter((n) => ro.has(n.toLowerCase())) : "read_only";
  if (child === "read_only") return Array.isArray(parent) ? parent.filter((n) => ro.has(n.toLowerCase())) : "read_only";
  return intersectLowerStrings(parent, child) ?? [];
}
function intersectGrantTools(parent: CapabilityGrant, child: CapabilityGrantOverride, external: ExternalCapability) {
  const allow = intersectLowerStrings(parent.tools?.allow, child.tools?.allow);
  const deny = uniqStrings([...(parent.tools?.deny ?? []), ...(child.tools?.deny ?? [])]);
  const mcpServers = intersectLowerStrings(parent.tools?.mcpServers, child.tools?.mcpServers);
  const allowMutatingMcp = (parent.tools?.allowMutatingMcp ?? (parent.external === "mutating"))
    && (child.tools?.allowMutatingMcp ?? true) && external === "mutating";
  return { ...(allow !== undefined ? { allow } : {}), ...(deny.length ? { deny } : {}), ...(mcpServers !== undefined ? { mcpServers } : {}), allowMutatingMcp };
}
function intersectGrantDelegate(parent: CapabilityGrant, child: CapabilityGrantOverride, readOnlyAgents?: ReadonlySet<string>) {
  const pMax = parent.delegate?.maxDepth ?? 0, maxDepth = Math.min(pMax, child.delegate?.maxDepth ?? pMax) as 0 | 1 | 2;
  const pConc = parent.delegate?.maxConcurrency, cConc = child.delegate?.maxConcurrency;
  const maxConc = pConc !== undefined && cConc !== undefined ? Math.min(pConc, cConc) : (cConc ?? pConc);
  const allowedAgents = maxDepth === 0 ? [] : intersectAllowedAgents(parent.delegate?.allowedAgents, child.delegate?.allowedAgents, readOnlyAgents);
  return { maxDepth, ...(maxConc !== undefined ? { maxConcurrency: maxConc } : {}), ...(allowedAgents !== undefined ? { allowedAgents } : {}) };
}
function intersectGrantUris(parent: CapabilityGrant, child: CapabilityGrantOverride, external: ExternalCapability): NonNullable<CapabilityGrant["uris"]> {
  const pLocal = parent.uris?.local ?? "write_flow";
  const local = minBy(pLocal, child.uris?.local ?? pLocal, LOCAL_URI_RANK);
  const sshRead = external === "none" ? [] : intersectPrefixLists(parent.uris?.ssh?.read, child.uris?.ssh?.read);
  const sshWrite = external !== "mutating" ? [] : intersectPrefixLists(parent.uris?.ssh?.write, child.uris?.ssh?.write);
  return {
    local,
    ...(sshRead !== undefined || sshWrite !== undefined ? { ssh: { ...(sshRead !== undefined ? { read: sshRead } : {}), ...(sshWrite !== undefined ? { write: sshWrite } : {}) } } : {}),
  };
}
export function intersectCapabilityGrants(parent: CapabilityGrant, child?: CapabilityGrantOverride, readOnlyAgents?: ReadonlySet<string>): CapabilityGrant {
  if (!child) return structuredClone(parent);
  const fs = minBy(parent.fs, child.fs ?? parent.fs, FS_RANK);
  const exec = minBy(parent.exec, child.exec ?? parent.exec, EXEC_RANK);
  const external = minBy(parent.external, child.external ?? parent.external, EXT_RANK);
  const writablePaths = fs !== "write" ? [] : intersectGlobLists(parent.writablePaths, child.writablePaths);
  const immutablePaths = uniqStrings([...(parent.immutablePaths ?? []), ...(child.immutablePaths ?? [])]);
  const deniedPaths = uniqStrings([...(parent.deniedPaths ?? []), ...(child.deniedPaths ?? [])]);
  const extRead = intersectPrefixLists(parent.externalPaths?.read, child.externalPaths?.read);
  const extWrite = fs !== "write" && external !== "mutating" ? [] : intersectPrefixLists(parent.externalPaths?.write, child.externalPaths?.write);
  const externalPaths = extRead !== undefined || extWrite !== undefined
    ? { ...(extRead !== undefined ? { read: extRead } : {}), ...(extWrite !== undefined ? { write: extWrite } : {}) }
    : undefined;
  return {
    fs, exec, external, ...(parent.oneShotIrreversible || child.oneShotIrreversible ? { oneShotIrreversible: true } : {}),
    ...(writablePaths !== undefined ? { writablePaths } : {}), ...(immutablePaths.length ? { immutablePaths } : {}),
    ...(deniedPaths.length ? { deniedPaths } : {}), ...(externalPaths ? { externalPaths } : {}),
    uris: intersectGrantUris(parent, child, external), tools: intersectGrantTools(parent, child, external),
    delegate: intersectGrantDelegate(parent, child, readOnlyAgents),
  };
}
export function deriveSubagentGrant(parent: CapabilityGrant, subOverride?: CapabilityGrantOverride, readOnlyAgents?: ReadonlySet<string>): CapabilityGrant {
  const nextDepth = Math.max(0, (parent.delegate?.maxDepth ?? 0) - 1) as 0 | 1 | 2;
  const lowered: CapabilityGrant = { ...parent, delegate: { ...parent.delegate, maxDepth: nextDepth, ...(nextDepth === 0 ? { allowedAgents: [] } : {}) } };
  return intersectCapabilityGrants(lowered, subOverride, readOnlyAgents);
}
export function resolveHostConfigCeiling(pi: any, cwd: string, isProjectTrusted: boolean, isolatedWrite = false): CapabilityGrant {
  const global = asRecord(getOmpSettings(pi)?.getGlobalSettings?.());
  const toolsCfg = asRecord(global?.tools), approvalMap = asRecord(toolsCfg?.approval);
  const deniedPaths = uniqStrings((cleanStringList(toolsCfg?.restrictedFolders) ?? []).map((x) => normalizeDeniedPathEntry(x, cwd)).filter((x): x is string => x !== null));
  const deniedTools = approvalMap ? Object.entries(approvalMap).filter(([, v]) => v === "deny").map(([k]) => k) : [];
  if (!isProjectTrusted) {
    return {
      fs: isolatedWrite ? "write" : "read", ...(isolatedWrite ? {} : { writablePaths: [] }),
      ...(deniedPaths.length ? { deniedPaths } : {}), externalPaths: { read: [], write: [] },
      uris: { local: "read_shared", ssh: { read: [], write: [] } },
      exec: isolatedWrite ? "full" : "probe_or_verify", external: "none",
      tools: { ...(deniedTools.length ? { deny: deniedTools } : {}), mcpServers: [], allowMutatingMcp: false },
      delegate: { maxDepth: 0, allowedAgents: [] },
    };
  }
  let ceiling: CapabilityGrant = {
    fs: "write", immutablePaths: loadProjectImmutablePaths(cwd, true),
    ...(deniedPaths.length ? { deniedPaths } : {}), uris: { local: "write_flow" },
    exec: "full", external: "mutating",
    tools: { ...(deniedTools.length ? { deny: deniedTools } : {}), allowMutatingMcp: true },
    delegate: { maxDepth: 2, allowedAgents: "*" },
  };
  forEachProjectOverride(cwd, true, "ceiling", undefined, (file, root) => {
    const sec = readPluginOverrideSettings(file).section;
    if (!sec) return;
    const ext = parseExternalPaths(sec.externalPaths);
    const denied = Array.isArray(sec.deniedPaths) ? sec.deniedPaths.map((x) => normalizeDeniedPathEntry(x, root)).filter((x): x is string => x !== null) : [];
    const custom = parseCapabilityGrantOverride(sec.ceiling, root);
    if (ext || denied.length) ceiling = { ...ceiling, ...(ext ? { externalPaths: ext } : {}), ...(denied.length ? { deniedPaths: uniqStrings([...(ceiling.deniedPaths ?? []), ...denied]) } : {}) };
    if (custom) ceiling = intersectCapabilityGrants(ceiling, custom);
  });
  return ceiling;
}
const maxBy = <T extends string>(a: T, b: T, rank: Record<T, number>): T => (rank[a] >= rank[b] ? a : b);
function widenPresetForOverrides(base: CapabilityGrant, hasWf: boolean, ...overrides: (CapabilityGrantOverride | undefined)[]): CapabilityGrant {
  let exec = hasWf && base.exec === "none" ? "probe_or_verify" : base.exec, external = base.external;
  let local = base.uris?.local ?? "read_shared", maxDepth: number = hasWf && !(base.delegate?.maxDepth) ? 1 : (base.delegate?.maxDepth ?? 0);
  for (const ov of overrides) {
    if (ov?.exec) exec = maxBy(exec, ov.exec, EXEC_RANK);
    if (ov?.external) external = maxBy(external, ov.external, EXT_RANK);
    if (ov?.uris?.local) local = maxBy(local, ov.uris.local, LOCAL_URI_RANK);
    if (ov?.delegate?.maxDepth !== undefined) maxDepth = Math.max(maxDepth, ov.delegate.maxDepth);
  }
  const allowedAgents = maxDepth === 0 ? [] : (base.fs === "write" ? "*" : "read_only");
  return {
    ...base, exec, external, uris: { ...base.uris, local },
    tools: { ...base.tools, allowMutatingMcp: external === "mutating" },
    delegate: { ...base.delegate, maxDepth: maxDepth as 0 | 1 | 2, allowedAgents },
  };
}
export function resolveEffectiveStepGrant(input: {
  pi?: any; cwd: string; isProjectTrusted: boolean; step: Pick<StepInput, "mode" | "retryable" | "grant" | "workflowz" | "workflows">;
  runGrant?: CapabilityGrantOverride; agentGrant?: CapabilityGrantOverride; hasWorkflowz?: boolean;
  readOnlyRepair?: boolean; immutablePaths?: readonly string[]; readOnlyAgents?: ReadonlySet<string>; isolatedWorkspace?: boolean;
}): CapabilityGrant {
  const mode = input.step.mode ?? inferStepModeFromGrant(input.step.grant) ?? "write";
  const oneShot = input.step.grant?.oneShotIrreversible === true || (mode === "action" && input.step.retryable === false);
  const ceiling = resolveHostConfigCeiling(input.pi, input.cwd, input.isProjectTrusted, Boolean(input.isolatedWorkspace && mode === "write"));
  const flowBound = intersectCapabilityGrants(ceiling, input.runGrant, input.readOnlyAgents);
  const rawBase = modeToCapabilityGrant(mode, { readOnlyRepair: input.readOnlyRepair, oneShotIrreversible: oneShot });
  const hasWf = Boolean(input.hasWorkflowz || input.step.workflowz?.length || input.step.workflows?.length);
  const base = input.readOnlyRepair ? rawBase : widenPresetForOverrides(rawBase, hasWf, input.agentGrant, input.step.grant);
  const withAgent = !input.readOnlyRepair && input.agentGrant ? intersectCapabilityGrants(base, input.agentGrant, input.readOnlyAgents) : base;
  const stepOverride = !input.readOnlyRepair && input.immutablePaths?.length
    ? { ...input.step.grant, immutablePaths: uniqStrings([...(input.step.grant?.immutablePaths ?? []), ...input.immutablePaths]) }
    : input.step.grant;
  const final = intersectCapabilityGrants(flowBound, intersectCapabilityGrants(withAgent, stepOverride, input.readOnlyAgents), input.readOnlyAgents);
  return {
    ...final, externalPaths: final.externalPaths ?? { read: [], write: [] },
    uris: { local: final.uris?.local ?? "read_shared", ssh: final.uris?.ssh ?? { read: [], write: [] } },
  };
}
export const hasExplicitExternalMutatingGrant = (
  step?: Pick<StepInput, "grant">, runGrant?: CapabilityGrantOverride, agentGrant?: CapabilityGrantOverride,
): boolean => Boolean(step?.grant?.external === "mutating" || step?.grant?.oneShotIrreversible === true || runGrant?.external === "mutating" || agentGrant?.external === "mutating");
export function resolveReviewerGrant(stepGrant: CapabilityGrant, oneShotIrreversible = false, readOnlyAgents?: ReadonlySet<string>, allowDelegate = false): CapabilityGrant {
  const canDelegate = allowDelegate && !oneShotIrreversible;
  return intersectCapabilityGrants(stepGrant, {
    fs: "read", writablePaths: [], externalPaths: { read: stepGrant.externalPaths?.read ?? [], write: [] },
    uris: { local: "read_shared", ssh: { read: stepGrant.uris?.ssh?.read ?? [], write: [] } },
    exec: oneShotIrreversible ? "none" : "probe_or_verify", external: "read_only",
    tools: { allowMutatingMcp: false }, delegate: { maxDepth: canDelegate ? 1 : 0, allowedAgents: canDelegate ? "read_only" : [] },
  }, readOnlyAgents);
}
const URI_SCHEME_RE = /^[a-z][a-z\d+.-]*:\/\//i;
const SAFE_AGENT_URI_RE = /^agent:\/\/(?!all(?:$|\/|\?)|peers(?:$|\/|\?))\S+$/i;
const SAFE_LOCAL_FLOW_URI_RE = /^local:\/\/(?!rails(?:\/|$|\?))\S+$/i;
function matchHostBashPattern(command: string, pattern: unknown): boolean {
  if (typeof pattern !== "string" || !pattern.trim()) return false;
  const esc = pattern.trim().replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`(?:^|[;&|\\n]\\s*)${esc}(?:$|[\\s;&|\\n])`, "i").test(command);
}
export function checkWorkerApprovalTier(pi: any, rawName: string, ev: any, grant?: CapabilityGrant, explicitExternalMutating?: boolean, requiredTools?: readonly string[]): string | null {
  const global = asRecord(getOmpSettings(pi)?.getGlobalSettings?.()), low = rawName.toLowerCase();
  const explicitMut = grant?.external === "mutating" && explicitExternalMutating === true;
  if (low === "bash" && typeof ev?.input?.command === "string") {
    const pats = asRecord(global?.bash)?.patterns;
    for (const pat of Array.isArray(pats) ? pats : []) {
      const rule = pat?.approval ?? pat?.action, match = pat?.match ?? pat?.pattern;
      if ((rule !== "deny" && rule !== "prompt") || !matchHostBashPattern(ev.input.command, match)) continue;
      if (rule === "deny") return `宿主全局规则已禁止执行该命令（${match}）。`;
      if (!explicitMut) return `该命令命中宿主确认级规则（${match}），后台自动放行下已拦截；请调用 need_decision 或显式授权 external="mutating"。`;
    }
    return null;
  }
  const approval = asRecord(asRecord(global?.tools)?.approval)?.[rawName];
  if (approval === "deny") return `宿主全局规则已禁止调用工具 ${rawName}。`;
  const allowed = explicitMut || Boolean(grant?.tools?.allow?.some((a) => a.toLowerCase() === low)) || Boolean(requiredTools?.includes(rawName));
  return approval === "prompt" && !allowed
    ? `工具 ${rawName} 命中宿主确认级规则，后台自动放行下已拦截；请调用 need_decision 或显式授权 external="mutating"。`
    : null;
}
function checkSingleWorkerUriTarget(file: string, isWrite: boolean, grant?: CapabilityGrant): string | null {
  if (isWrite && /^local:\/\/rails(?:\/|$|\?)/i.test(file)) return "local://rails/ 仅调度器可写（存放只读活契约与客观工具回执），共享草稿请写入 local://flow/。";
  if (/^local:\/\//i.test(file)) {
    const blocked = isWrite ? (grant?.uris?.local ?? "write_flow") !== "write_flow" : grant?.uris?.local === "none";
    return blocked ? `当前授权不允许${isWrite ? "写入" : "读取"} ${file}。` : null;
  }
  if (/^ssh:\/\//i.test(file)) {
    const uri = normalizeSshUriPrefix(file);
    const allowed = isWrite
      ? (grant?.external === "mutating" ? grant.uris?.ssh?.write ?? [] : [])
      : (grant?.external !== "none" ? [...(grant?.uris?.ssh?.read ?? []), ...(grant?.uris?.ssh?.write ?? [])] : []);
    return !uri || !allowed.some((p) => isPathUnderPrefix(uri, p)) ? `当前授权不允许${isWrite ? "写入" : "读取"}远端 URI ${file}。` : null;
  }
  return isWrite && !SAFE_AGENT_URI_RE.test(file) && !SAFE_LOCAL_FLOW_URI_RE.test(file)
    ? "隔离步骤写工具仅允许修改当前副本内相对路径文件或 local://flow/ 交接空间，禁止写入 ssh://、proc:// 等外部或宿主 URI。"
    : null;
}
export function normalizeRepoTargets(rawPaths: readonly string[], cwd: string, repoRoot = cwd): string[] {
  const base = safeRealpath(cwd), root = safeRealpath(repoRoot), prefix = path.resolve(cwd) + path.sep;
  return rawPaths.map((file) => {
    const abs = path.resolve(base, file.startsWith(prefix) ? path.relative(cwd, file) : file);
    if (abs === root) return ".";
    if (abs.startsWith(root + path.sep)) return normalizeRelPath(path.relative(root, abs));
    const parent = resolveSafeTargetRealpath(root, path.dirname(abs));
    return parent.escapesWorkspace ? "" : path.posix.join(parent.relPath, path.basename(abs));
  }).filter(Boolean);
}
function checkSingleWorkerTarget(file: string, cwd: string, isWrite: boolean, grant?: CapabilityGrant, allowedReadRoots?: readonly string[]): string | null {
  if (URI_SCHEME_RE.test(file)) return checkSingleWorkerUriTarget(file, isWrite, grant);
  const clean = stripUriSelectors(file) || file, safe = resolveSafeTargetRealpath(cwd, clean);
  const abs = path.isAbsolute(clean) ? safeRealpath(clean) : safe.resolvedPath;
  if (matchesDeniedPath(clean, abs, cwd, grant?.deniedPaths)) return `本次操作已拦截：路径 ${file} 命中禁读/禁访边界（deniedPaths）。`;
  if (!safe.escapesWorkspace) return null;
  if (isWrite) return (grant?.externalPaths?.write ?? []).some((p) => isPathUnderPrefix(abs, p)) ? null : "请使用当前副本内的文件路径，交付由主会话处理。";
  if (!grant?.externalPaths) return null;
  const readRoots = [...(grant.externalPaths.read ?? []), ...(grant.externalPaths.write ?? []), ...(allowedReadRoots ?? []).map(safeRealpath)];
  return readRoots.some((p) => isPathUnderPrefix(abs, p)) ? null : `本次操作已拦截：路径 ${file} 超出工作区且未在 externalPaths.read 中授权。`;
}
export function checkWorkerTargetPaths(
  targets: readonly string[], cwd: string, isWrite: boolean, grant?: CapabilityGrant, fallbackImmutable?: readonly string[], allowedReadRoots?: readonly string[],
): string | null {
  for (const file of targets) { const hit = checkSingleWorkerTarget(file, cwd, isWrite, grant, allowedReadRoots); if (hit) return hit; }
  if (!isWrite) return null;
  const rels = normalizeRepoTargets(targets.filter((f) => !URI_SCHEME_RE.test(f) && !resolveSafeTargetRealpath(cwd, f).escapesWorkspace), cwd);
  const imm = grant?.immutablePaths ?? fallbackImmutable, hits = imm?.length ? findImmutableViolations(rels, imm) : [];
  if (hits.length) return `本次修改已拦截，未执行。文件（${hits.join(", ")}）属于冻结只读路径，禁止在执行期间修改；请只修改允许改动的实现代码。`;
  const out = grant?.writablePaths !== undefined ? findWritablePathViolations(rels, grant.writablePaths) : [];
  return out.length ? `本次修改已拦截，未执行。文件（${out.join(", ")}）超出当前授权可写范围（writablePaths）。` : null;
}
