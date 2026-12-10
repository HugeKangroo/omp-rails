import { isCommandObservation, jobResult } from "./command-observation.ts";
import { commandJson, numericMetrics } from "./json-metrics.ts";
import { cleanToolResultText, isUnexecutedToolResult, observeToolExecutionResult } from "./tool-observation.ts";
import { ToolActivity } from "./tool-activity.ts";
import { WorkspaceSnapshotCursor } from "./snapshot-cursor.ts";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import type { ConsultationRecord, HostToolMeta, ObservedToolCall, RoleSpec, SupervisorActiveTool } from "./types.ts";
import { extractExternalSourcesFromTool, extractSubagentReceiptMeta, extractTruncationMeta } from "./external-sources.ts";
import {
  captureReadToolDigests, computeSnapshotFingerprint, DEFAULT_SKIP_DIRS, hasExplicitSkillWriteGrant,
  isConfigIntegrityPath, isExplicitBashWriteTarget, isProjectSkillPath, matchesGlobList,
  resolveSafeTargetRealpath, resolveWorkspaceRealpath, snapshotConfigIntegrity, snapshotSinglePathSync,
  snapshotWorkspace, type SnapshotEntry,
} from "./fs.ts";
import { checkStageHygieneGuard, classifyHostTool, hostToolName, isHostToolPermitted, isPhysicallyReadOnlyTurn, roleAllowsMcp, roleHasLocalMutationCapability, type StageGuardContext } from "./capabilities.ts";
import { expandBraceAlternatives, isWriteTargetPatternContainedIn } from "./glob-scope.ts";
export { checkStageHygieneGuard, classifyHostTool, isHostToolPermitted, isPhysicallyReadOnlyTurn, roleAllowsMcp, roleHasLocalMutationCapability, type StageGuardContext };
export const FLOW_TOOL_NAMES = ["enhance_flow_start", "enhance_flow_status", "enhance_flow_steer", "enhance_flow_control"] as const;
export const COMPANION_TOOL_NAMES = ["enhance_mandate", "enhance_handoff", ...FLOW_TOOL_NAMES, "enhance_job"] as const;
export const STAGE_ONLY_COMPANION_TOOL_NAMES = ["enhance_spawn_subagents"] as const;
export const READONLY_SUBAGENTS = ["scout", "reviewer", "security-reviewer"] as const;
export const WRITE_TOOLS: Readonly<Record<string, true>> = { write: true, edit: true, apply_patch: true, ast_edit: true };
export const MUTATING_HOST_TOOLS = ["write", "edit", "apply_patch", "ast_edit", "bash", "eval", "python", "manage_skill", "learn", "memory_edit", "retain", "context_notes", "new_context"] as const;
export const DEFAULT_READONLY_TOOLS = ["read", "grep", "glob", "find", "lsp", "web_search", "fetch", "web_fetch", "task", "wait"] as const;
const GLOB_META = /[*?[\]{}]/, READONLY_SUBAGENT_SET = new Set<string>(READONLY_SUBAGENTS);
const STRICT_READONLY_BLOCKED_TOOLS = new Set<string>(["write", "edit", "apply_patch", "ast_edit", "eval", "python", "manage_skill", "learn", "memory_edit", "retain", "context_notes", "new_context"]);
const COORDINATOR_BLOCKED_DIRECT_TOOLS = new Set<string>([...MUTATING_HOST_TOOLS]);
const FG_COORD_HINT = "(/coord off 退回标准 OMP，或 /coord 切回总秘书)";
const BG_LAUNCH_OUTPUT_RE = /^\s*(?:Started background job|Background job started|Launched background|bg_[a-zA-Z0-9_-]+\s+started)\b/i;

export const isFlowCompanionTool = (toolName: string): boolean => (FLOW_TOOL_NAMES as readonly string[]).includes(toolName);
export const isCompanionTool = (toolName: string): boolean =>
  (COMPANION_TOOL_NAMES as readonly string[]).includes(toolName)
  || (STAGE_ONLY_COMPANION_TOOL_NAMES as readonly string[]).includes(toolName);
export const isInternalRole = (role: RoleSpec | null | undefined): boolean => Boolean(role?.internal || role?.id === "supervisor");
export const canRoleDispatch = (role: RoleSpec | null | undefined): boolean => Boolean(role?.permissions.dispatch);
export function isRoleReadOnly(role: RoleSpec | null | undefined): boolean {
  return role ? (role.permissions.writable !== undefined ? role.permissions.writable.length === 0 : (role.permissions.protected ?? []).includes("**")) : false;
}
export const hasWriteBoundary = (role: RoleSpec | null | undefined): boolean =>
  Boolean(role && (role.permissions.writable !== undefined || (role.permissions.protected?.length ?? 0) > 0));
export function roleAllowsBash(role: RoleSpec | null | undefined): boolean {
  if (!role) return true;
  if (role.permissions.denyTools?.includes("bash")) return false;
  if (role.permissions.tools !== undefined || role.permissions.capabilities !== undefined) return Boolean(role.permissions.tools?.includes("bash") || role.permissions.capabilities?.includes("exec"));
  return !isRoleReadOnly(role);
}

export function canRoleDelegateTo(
  fromRole: RoleSpec | null | undefined,
  targetRole: RoleSpec | null | undefined,
  opts?: { allowSameRoleFork?: boolean },
): { allowed: boolean; reason?: string } {
  if (!targetRole) return { allowed: false, reason: "Unknown delegation target role." };
  if (isInternalRole(targetRole)) return { allowed: false, reason: `Role "${targetRole.id}" is an internal monitor and cannot be delegated to.` };
  if (canRoleDispatch(targetRole)) return { allowed: false, reason: `Coordinator role "${targetRole.id}" cannot be a subagent delegation target.` };
  const fromBaseId = fromRole?.id.split("__", 1)[0];
  const targetBaseId = targetRole.id.split("__", 1)[0];
  if (fromRole && fromBaseId === targetBaseId) {
    const canFork = Boolean(opts?.allowSameRoleFork && fromBaseId !== "vision" && !canRoleDispatch(fromRole));
    if (!canFork) return { allowed: false, reason: `Role "${fromRole.id}" cannot delegate to itself.` };
  }
  if (fromRole && isRoleReadOnly(fromRole) && !canRoleDispatch(fromRole) && !isRoleReadOnly(targetRole)) {
    return { allowed: false, reason: `Read-only role "${fromRole.id}" cannot escalate write privileges by delegating to "${targetRole.id}".` };
  }
  return { allowed: true };
}

export function canRoleUseCompanionTool(
  role: RoleSpec | null | undefined, toolName: string, action?: string, targetRoles?: readonly RoleSpec[],
): { allowed: boolean; reason?: string } {
  if (role?.permissions.denyTools?.includes(toolName)) return { allowed: false, reason: `Role "${role.id}" explicitly denies "${toolName}".` };
  if (toolName === "enhance_mandate" && action === "read_transcript" && role?.permissions.transcriptScope === "none") {
    return { allowed: false, reason: "Stage archives are withheld during independent blind review" };
  }
  if (!role || toolName === "enhance_mandate") return { allowed: true };
  const norm = action?.trim().toLowerCase();
  if (canRoleDispatch(role)) {
    if (toolName === "enhance_handoff") return { allowed: false, reason: `Role "${role.id}" dispatches specialists via enhance_flow_start and never submits stage handoffs directly.` };
    if (isFlowCompanionTool(toolName)) return { allowed: true };
    if (toolName === "enhance_job") {
      if (norm === "list" || norm === "reconcile" || norm === "tail" || norm === "watch" || norm === "cancel") return { allowed: true };
      return { allowed: false, reason: `Role "${role.id}" never spawns shell commands directly — dispatch a specialist (e.g. ["worker"] or ["algo"]) via enhance_flow_start to run background jobs.` };
    }
    return { allowed: false, reason: `Unknown companion tool "${toolName}".` };
  }
  if (toolName === "enhance_handoff" || toolName === "enhance_spawn_subagents") return { allowed: true };
  if (toolName === "enhance_job") {
    if (norm === "list" || norm === "tail" || norm === "reconcile") return { allowed: true };
    if (isRoleReadOnly(role) || !roleAllowsBash(role)) {
      return { allowed: false, reason: `Role "${role.id}" does not permit background shell job execution (requires bash + non-readonly permissions).` };
    }
    return { allowed: true };
  }
  if (toolName === "enhance_flow_status") return { allowed: true };
  if (toolName === "enhance_flow_control") {
    if (norm === "cancel" || norm === "pause") return { allowed: true };
    if (isRoleReadOnly(role)) return { allowed: false, reason: `Read-only role "${role.id}" cannot start or steer write-capable Flows.` };
    return { allowed: true };
  }
  if (toolName === "enhance_flow_start" || toolName === "enhance_flow_steer") {
    if (isRoleReadOnly(role)) {
      if (toolName === "enhance_flow_start" && targetRoles && targetRoles.length > 0 && targetRoles.every((r) => isRoleReadOnly(r))) return { allowed: true };
      return { allowed: false, reason: `Read-only role "${role.id}" cannot start or steer write-capable Flows.` };
    }
    return { allowed: true };
  }
  return { allowed: false, reason: `Unknown companion tool "${toolName}".` };
}

export function resolveEffectiveActiveTools(role: RoleSpec | null | undefined, allAvailableTools: readonly (string | HostToolMeta)[], mode: "foreground" | "stage" = "foreground"): string[] | null {
  return role ? resolveRoleActiveTools(role, allAvailableTools, mode) : null;
}

export function resolveRoleActiveTools(role: RoleSpec, allAvailableTools: readonly (string | HostToolMeta)[], mode: "foreground" | "stage" = "foreground"): string[] {
  const readOnly = isRoleReadOnly(role), dispatch = canRoleDispatch(role);
  const hostFiltered = allAvailableTools.filter((t) => { const n = hostToolName(t); return !isCompanionTool(n) && isHostToolPermitted(role, t, mode, readOnly, dispatch); }).map(hostToolName);
  const baseCompanions = dispatch
    ? ["enhance_mandate", ...FLOW_TOOL_NAMES, "enhance_job"]
    : (mode === "stage"
      ? ["enhance_handoff", "enhance_mandate"]
      : [
          "enhance_mandate",
          "enhance_handoff",
          ...FLOW_TOOL_NAMES.filter((name) => name === "enhance_flow_start" || canRoleUseCompanionTool(role, name).allowed),
        ]);
  if (!dispatch && canRoleUseCompanionTool(role, "enhance_job", "start").allowed) baseCompanions.push("enhance_job");
  return [...new Set([...hostFiltered, ...baseCompanions.filter(name => !role.permissions.denyTools?.includes(name))])];
}

export function extractTaskSubagents(input: unknown): string[] {
  const r = typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  if (Array.isArray(r.tasks) && r.tasks.length > 0) {
    return r.tasks.map((it) => {
      const a = typeof it === "object" && it !== null ? (it as Record<string, unknown>).agent : undefined;
      return typeof a === "string" && a.trim() ? a.trim() : "task";
    });
  }
  return [typeof r.agent === "string" && r.agent.trim() ? r.agent.trim() : "task"];
}

export function summarizeToolCall(toolName: string, input: unknown): string {
  const r = typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const clip = (s: string, n = 44): string => { const c = s.replace(/\s+/g, " ").trim(); const lim = /^https?:\/\//i.test(c) ? 200 : n; return c.length > lim ? `${c.slice(0, lim - 1)}…` : c; };
  if (toolName === "task") return `task → ${extractTaskSubagents(input).join(", ")}`;
  for (const key of ["command", "cmd", "url", "path", "file_path", "filePath", "pattern", "query", "summary"] as const) {
    if (typeof r[key] === "string" && r[key]!.trim()) return `${toolName} ${clip(String(r[key]))}`;
  }
  return Array.isArray(r.paths) && typeof r.paths[0] === "string" ? `${toolName} ${clip(String(r.paths[0]))}` : toolName;
}

function extractRawWriteTargets(toolName: string, input: unknown): { targets: string[]; invalid: boolean } {
  if (!WRITE_TOOLS[toolName]) return { targets: [], invalid: false };
  const record = typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const targets: string[] = [];
  let invalid = false;
  const add = (v: unknown): void => { if (typeof v === "string" && v.trim()) targets.push(v.trim()); };
  const addArray = (arr: unknown): void => {
    if (!Array.isArray(arr)) return;
    if (arr.length === 0) { invalid = true; return; }
    for (const item of arr) { if (typeof item !== "string" || !item.trim()) invalid = true; else targets.push(item.trim()); }
  };
  const rawPath = typeof record.path === "string" && record.path.trim() ? record.path.trim() : undefined;
  if (record.glob !== undefined) {
    if (typeof record.glob !== "string" || !record.glob.trim()) invalid = true;
    else targets.push(rawPath ? `${rawPath.replace(/\/+$/, "")}/${record.glob.trim().replace(/^\/+/, "")}` : record.glob.trim());
  } else if (rawPath) targets.push(rawPath);
  for (const k of ["file_path", "filePath", "target_file", "destination"] as const) add(record[k]);
  addArray(record.paths); addArray(record.files);
  if (Array.isArray(record.edits)) {
    for (const edit of record.edits) {
      if (typeof edit === "object" && edit !== null) {
        const er = edit as Record<string, unknown>;
        add(er.path); add(er.file_path); add(er.filePath);
      }
    }
  }
  if (toolName === "apply_patch") {
    for (const key of ["patch", "input", "diff"] as const) {
      const text = record[key];
      if (typeof text !== "string") continue;
      for (const m of text.matchAll(/^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/gm)) add(m[1]);
      for (const m of text.matchAll(/^\*\*\* Move to:\s*(.+)$/gm)) add(m[1]);
    }
  }
  return { targets, invalid };
}

const isExistingDir = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };

function staticPrefixOfGlob(raw: string): string {
  const norm = raw.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (!norm || norm === ".") return "";
  const segs: string[] = [];
  for (const seg of norm.split("/")) { if (GLOB_META.test(seg)) break; segs.push(seg); }
  return segs.join("/");
}

function validateWriteTarget(cwd: string, rawTarget: string, role: RoleSpec, mode: "foreground" | "stage" = "stage"): { block: boolean; reason?: string } {
  const writable = role.permissions.writable, protectedGlobs = role.permissions.protected ?? [];
  const grantedPaths = role.permissions.grantedPaths;
  const hasExplicitBoundary = hasWriteBoundary(role);
  const enforceWorkspaceEscape = hasExplicitBoundary || mode === "stage";
  if (!GLOB_META.test(rawTarget)) {
    const resolved = resolveSafeTargetRealpath(cwd, rawTarget);
    if (resolved.escapesWorkspace) {
      if (enforceWorkspaceEscape) return { block: true, reason: `Path "${rawTarget}" escapes the workspace boundary.` };
      return { block: false };
    }
    if (resolved.relPath !== "" && isConfigIntegrityPath(resolved.relPath)) {
      return { block: true, reason: `Path "${resolved.relPath}" is a protected host configuration path and cannot be modified.` };
    }
    if (resolved.relPath !== "" && !isExistingDir(resolved.resolvedPath)) {
      if (grantedPaths?.includes(resolved.relPath)) return { block: false };
      if (mode === "stage" && isProjectSkillPath(resolved.relPath) && !hasExplicitSkillWriteGrant(role.permissions, resolved.relPath)) {
        return { block: true, reason: `Path "${resolved.relPath}" is protected for role "${role.id}" (project skills require explicit user approval).` };
      }
      if (matchesGlobList(resolved.relPath, protectedGlobs)) return { block: true, reason: `Path "${resolved.relPath}" is protected for role "${role.id}".` };
      if (writable && !matchesGlobList(resolved.relPath, writable)) return { block: true, reason: `Path "${resolved.relPath}" is outside the writable globs for role "${role.id}".` };
      return { block: false };
    }
  }

  const slashNorm = rawTarget.trim().replaceAll("\\", "/");
  const rootLead = slashNorm.startsWith("/") ? "/" : (/^[a-zA-Z]:\//.exec(slashNorm)?.[0] ?? "");
  const restSegs = slashNorm.slice(rootLead.length).replace(/^(?:\.\/)+/, "").split("/").filter(Boolean);
  const staticSegs: string[] = [];
  for (const seg of restSegs) { if (GLOB_META.test(seg)) break; staticSegs.push(seg); }
  const prefixTarget = rootLead ? `${rootLead}${staticSegs.join("/")}` : (staticSegs.join("/") || ".");
  const resolvedBase = resolveSafeTargetRealpath(cwd, prefixTarget);
  if (resolvedBase.escapesWorkspace) {
    if (enforceWorkspaceEscape) return { block: true, reason: `Path "${rawTarget}" escapes the workspace boundary.` };
    return { block: false };
  }
  const subRoot = resolvedBase.relPath;
  if (subRoot && (subRoot.toLowerCase() === ".omp" || isConfigIntegrityPath(subRoot))) {
    return { block: true, reason: `Target "${rawTarget}" overlaps protected host configuration path "${subRoot}".` };
  }
  const skillProbe = (p: string) => (p.toLowerCase() === ".omp/skills" || !isProjectSkillPath(p) ? ".omp/skills/x/SKILL.md" : p);
  if (mode === "stage" && subRoot && isProjectSkillPath(subRoot) && !hasExplicitSkillWriteGrant(role.permissions, skillProbe(subRoot))) {
    return { block: true, reason: `Target "${rawTarget}" overlaps protected path ".omp/skills/**" for role "${role.id}" (project skills require explicit user approval).` };
  }
  const tailSegs = restSegs.slice(staticSegs.length);
  const fullTargetGlob = tailSegs.length > 0 ? (subRoot ? `${subRoot}/${tailSegs.join("/")}` : tailSegs.join("/")) : (subRoot ? `${subRoot}/**` : "**");
  const expandedBranches = expandBraceAlternatives(fullTargetGlob);
  if (!expandedBranches) {
    return { block: true, reason: `Target "${rawTarget}" uses an unprovable or unbalanced glob pattern for role "${role.id}".` };
  }
  const cfgCanaries = [".omp/plugin-overrides.json", ".omp/enhance.yaml", ".omp/enhance.yml", ".omp/roles/x.yaml"];
  for (const branch of expandedBranches) {
    if (branch.split("/").includes("..") || (enforceWorkspaceEscape && (branch.startsWith("/") || /^[a-zA-Z]:\//.test(branch)))) {
      return { block: true, reason: `Target "${rawTarget}" contains parent/root traversal in glob pattern.` };
    }
    const bPre = staticPrefixOfGlob(branch);
    if (bPre.toLowerCase() === ".omp" || isConfigIntegrityPath(bPre) || cfgCanaries.some((c) => matchesGlobList(c, [branch]))) {
      return { block: true, reason: `Target "${rawTarget}" overlaps protected host configuration path.` };
    }
    if (mode === "stage" && (isProjectSkillPath(bPre) || matchesGlobList(".omp/skills/x/SKILL.md", [branch])) && !hasExplicitSkillWriteGrant(role.permissions, skillProbe(bPre))) {
      return { block: true, reason: `Target "${rawTarget}" overlaps protected path ".omp/skills/**" for role "${role.id}" (project skills require explicit user approval).` };
    }
  }
  if (!subRoot) {
    if (!hasExplicitBoundary) return { block: false };
    return { block: true, reason: `Role "${role.id}" restricts write paths; "${rawTarget}" must target a bounded subdirectory or file.` };
  }
  if (!hasExplicitBoundary) return { block: false };
  const toProbe = (branch: string): string =>
    branch.split("/").map((s) => (s === "**" ? "__sub__" : s.replace(/\*\*/g, "__sub__").replace(/[*?]/g, "x").replace(/\[[^\]]*\]/g, "x"))).join("/");
  const probes = [...new Set([...expandedBranches.map(toProbe), `${subRoot}/__probe__`])];

  for (const pGlob of protectedGlobs) {
    const pPre = staticPrefixOfGlob(pGlob);
    if (!pPre || pPre === subRoot || pPre.startsWith(`${subRoot}/`) || subRoot.startsWith(`${pPre}/`)) {
      return { block: true, reason: `Target "${rawTarget}" overlaps protected path "${pGlob}" for role "${role.id}".` };
    }
  }
  if (probes.some((p) => matchesGlobList(p, protectedGlobs))) return { block: true, reason: `Target "${rawTarget}" is protected for role "${role.id}".` };
  if (writable && !isWriteTargetPatternContainedIn(fullTargetGlob, writable)) {
    return { block: true, reason: `Target "${rawTarget}" is outside the writable globs for role "${role.id}".` };
  }

  if (existsSync(resolvedBase.resolvedPath)) {
    const realCwd = resolveWorkspaceRealpath(cwd);
    const stack = [resolvedBase.resolvedPath];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (DEFAULT_SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name), safe = resolveSafeTargetRealpath(cwd, full, realCwd);
        if (safe.escapesWorkspace) return { block: true, reason: `Symlink "${safe.relPath}" inside "${subRoot}" escapes workspace.` };
        const checkPath = entry.isDirectory() || (entry.isSymbolicLink() && isExistingDir(safe.resolvedPath)) ? `${safe.relPath}/__probe__` : safe.relPath;
        if (matchesGlobList(safe.relPath, protectedGlobs) || matchesGlobList(checkPath, protectedGlobs)) {
          return { block: true, reason: `Path "${safe.relPath}" inside "${subRoot}" is protected for role "${role.id}".` };
        }
        if (entry.isSymbolicLink() && writable && !matchesGlobList(checkPath, writable)) {
          return { block: true, reason: `Symlink "${entry.name}" inside "${subRoot}" points outside writable globs for role "${role.id}".` };
        }
        if (entry.isDirectory()) stack.push(full);
      }
    }
  }
  return { block: false };
}

export function extractWriteTargetPaths(cwd: string, toolName: string, input: unknown): string[] {
  const { targets } = extractRawWriteTargets(toolName, input);
  const resolved = targets.filter((t) => !GLOB_META.test(t)).flatMap((target) => {
    const safe = resolveSafeTargetRealpath(cwd, target);
    if (!safe.escapesWorkspace && (safe.relPath === "" || isExistingDir(safe.resolvedPath))) return [];
    return [safe.escapesWorkspace ? `../${safe.relPath.replace(/^(?:\.\.\/)+/, "")}` : safe.relPath];
  });
  return [...new Set(resolved)];
}
const READ_TIME_SELECTOR_RE = /(?::\d+(?:\.\d+)?s?(?:-\d+(?:\.\d+)?s?)?(?::raw)?|:raw)$/i;
function extractObservedTouchedPaths(cwd: string, toolName: string, input: unknown): string[] {
  if (WRITE_TOOLS[toolName]) return extractWriteTargetPaths(cwd, toolName, input);
  if (toolName !== "read") return [];
  const r = typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const raw = [r.path, r.file_path, r.filePath, ...(Array.isArray(r.paths) ? r.paths : [])].filter((v): v is string => typeof v === "string" && Boolean(v.trim()));
  return [...new Set(raw.flatMap((t) => {
    const clean = t.trim().replace(READ_TIME_SELECTOR_RE, "");
    if (!clean || /^https?:\/\//i.test(clean)) return [];
    const s = resolveSafeTargetRealpath(cwd, clean);
    if (!s.escapesWorkspace && s.relPath && !isExistingDir(s.resolvedPath)) return [s.relPath];
    return s.escapesWorkspace && existsSync(s.resolvedPath) && !isExistingDir(s.resolvedPath) ? [s.resolvedPath] : [];
  }))];
}

export function checkToolCallAllowed(
  cwd: string, role: RoleSpec | null, event: { toolName: string; input?: unknown; toolMeta?: HostToolMeta },
  rolesMap?: ReadonlyMap<string, RoleSpec>, mode: "foreground" | "stage" = "foreground", stageGuard?: StageGuardContext,
): { block: boolean; reason?: string } {
  if (!role) return { block: false };
  const record = typeof event.input === "object" && event.input !== null && !Array.isArray(event.input) ? (event.input as Record<string, unknown>) : {};
  const addFgHint = (reason: string): string => (mode === "foreground" ? `${reason} ${FG_COORD_HINT}` : reason);

  if (isCompanionTool(event.toolName)) {
    const action = typeof record.action === "string" ? record.action : undefined;
    if (event.toolName === "enhance_handoff" && record.delegateNow === true) {
      const targetId = typeof record.toTarget === "string" ? record.toTarget.trim() : "";
      const allowFork = record.delegationMode === "work_package";
      if (targetId && targetId !== "user") {
        if (targetId === "supervisor") return { block: true, reason: 'Role "supervisor" cannot be a delegation target.' };
        if (rolesMap) {
          const check = canRoleDelegateTo(role, rolesMap.get(targetId), { allowSameRoleFork: allowFork });
          if (!check.allowed) return { block: true, reason: check.reason };
        } else if (targetId === role.id && !allowFork) {
          return { block: true, reason: `Role "${role.id}" cannot delegate to itself.` };
        }
      }
    }
    const targetRoles = event.toolName === "enhance_flow_start" && rolesMap && Array.isArray(record.roles)
      ? record.roles.map((id) => (typeof id === "string" ? rolesMap.get(id.trim()) : undefined)).filter((r): r is RoleSpec => Boolean(r))
      : undefined;
    const spawnsViaWatch = event.toolName === "enhance_job" && action?.trim().toLowerCase() === "watch"
      && typeof record.command === "string" && Boolean(record.command.trim()) && !(typeof record.jobId === "string" && record.jobId.trim());
    const compCheck = canRoleUseCompanionTool(
      role, event.toolName, spawnsViaWatch ? "start" : (action ?? (event.toolName === "enhance_job" ? "start" : undefined)), targetRoles,
    );
    return compCheck.allowed ? { block: false } : { block: true, reason: compCheck.reason };
  }

  const readOnly = isRoleReadOnly(role), dispatch = canRoleDispatch(role);
  if (dispatch && COORDINATOR_BLOCKED_DIRECT_TOOLS.has(event.toolName)) return { block: true, reason: `Role "${role.id}" is a pure coordinator and never mutates files or runs shell commands directly — dispatch a background specialist (e.g. ["worker"] or ["worker","verifier"]) via enhance_flow_start instead.` };
  if (!isHostToolPermitted(role, event.toolMeta ?? event.toolName, mode, readOnly, dispatch)) {
    const isMut = Boolean(WRITE_TOOLS[event.toolName] || COORDINATOR_BLOCKED_DIRECT_TOOLS.has(event.toolName));
    if (readOnly && STRICT_READONLY_BLOCKED_TOOLS.has(event.toolName)) return { block: true, reason: addFgHint(`Role "${role.id}" is read-only; tool "${event.toolName}" is not permitted.`) };
    if (readOnly && event.toolName === "bash" && !role.permissions.tools && !role.permissions.capabilities) return { block: true, reason: addFgHint(`Role "${role.id}" is read-only; bash is not permitted.`) };
    const base = `Role "${role.id}" does not permit tool "${event.toolName}".`;
    return { block: true, reason: !dispatch && isMut ? addFgHint(base) : base };
  }
  if (mode === "stage") { const hyg = checkStageHygieneGuard(cwd, event.toolName, record, stageGuard); if (hyg.block) return hyg; }
  const boundary = hasWriteBoundary(role);
  if (event.toolName === "task") {
    if (boundary || mode === "stage") {
      const forbidden = extractTaskSubagents(event.input).find((agent) => !READONLY_SUBAGENT_SET.has(agent));
      if (forbidden) {
        const msg = mode === "stage" && !boundary
          ? `Managed stage "${role.id}" restricts native task to read-only exploration (${READONLY_SUBAGENTS.join(", ")}); `
            + `use enhance_spawn_subagents for managed subagent work (blocked "${forbidden}").`
          : `Role "${role.id}" restricts write paths and may only spawn read-only subagents (${READONLY_SUBAGENTS.join(", ")}); blocked "${forbidden}".`;
        return { block: true, reason: msg };
      }
    }
    return { block: false };
  }
  if (!WRITE_TOOLS[event.toolName]) return { block: false };
  if (role.permissions.writable?.length === 0) return { block: true, reason: addFgHint(`Role "${role.id}" is read-only; write operations are not permitted.`) };
  const { targets: rawTargets, invalid } = extractRawWriteTargets(event.toolName, event.input);
  if (invalid || (boundary && rawTargets.length === 0)) {
    return { block: true, reason: addFgHint(`Role "${role.id}" restricts write paths and could not verify target path for "${event.toolName}".`) };
  }
  for (const rawTarget of rawTargets) {
    const res = validateWriteTarget(cwd, rawTarget, role, mode);
    if (res.block) return { block: true, reason: res.reason ? addFgHint(res.reason) : undefined };
  }
  return { block: false };
}

export function isValidExecutionEvidence(
  toolName: string, isError: boolean, call?: Pick<ObservedToolCall, "isBackgroundLaunch" | "exitCode">,
): boolean {
  if (isError || call?.isBackgroundLaunch || (typeof call?.exitCode === "number" && call.exitCode !== 0)) return false;
  if (toolName === "enhance_job") return call?.exitCode !== null;
  return !isCompanionTool(toolName) && Boolean(toolName && toolName !== "unknown");
}

const TEST_FAILURE_TAIL_RE = /(?:^|\n)\s*(?:\(fail\)\s|FAIL(?:ED)?\b[:\s])|\b[1-9]\d*\s+fail(?:ed|ures?)?\b/i;

function extractToolOutcomeMeta(
  toolName: string, args: unknown,
  event: { toolCallId?: string; isError?: boolean; result?: unknown; output?: unknown; details?: unknown; exitCode?: number | null },
  accessedAt: string, observation: ReturnType<typeof observeToolExecutionResult>,
): Pick<ObservedToolCall,
  "command" | "jobId" | "exitCode" | "metrics" | "outputSnippet" | "outputTail" | "outputShowedFailure" | "isBackgroundLaunch" | "externalSources" |
  "subagentRole" | "subagentSummary" | "executionOutcome" | "testedTreeFingerprint" | "shownLineStart" | "shownLineEnd" | "totalLines" | "observationSignals"
> {
  const rec = typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  const isExec = toolName === "bash" || toolName === "enhance_job";
  const rawCmd = isExec ? ([rec.command, rec.cmd].find((v): v is string => typeof v === "string" && Boolean(v.trim()))?.trim()) : undefined;
  const rawText = cleanToolResultText(observation.text ?? "");
  const outputSnippet = rawText ? (rawText.length > 240 ? `${rawText.slice(0, 239)}…` : rawText) : undefined;
  const outputTail = isExec && rawText.length > 240 ? rawText.slice(-2048) : undefined;
  const outputShowedFailure = isExec && TEST_FAILURE_TAIL_RE.test(rawText) ? true : undefined;
  const { details } = observation;
  const isSyntheticNotExecuted = isUnexecutedToolResult(details);
  const action = typeof rec.action === "string" ? rec.action.trim().toLowerCase() : "";
  const job = toolName === "enhance_job" ? jobResult(rawText) : undefined;
  const terminalJob = job?.status === "completed" || job?.status === "failed";
  const isNonExecJobAction = toolName === "enhance_job" && (action === "list" || action === "cancel" || (action === "tail" && !terminalJob));
  const isBackgroundLaunch = !isSyntheticNotExecuted && ((toolName === "enhance_job" && (action === "start" || (!action && Boolean(rawCmd)))) ||
    (toolName === "bash" && (rec.background === true || rec.run_in_background === true || rec.async === true || details?.background === true || BG_LAUNCH_OUTPUT_RE.test(rawText))));

  let exitCode: number | null | undefined = event.exitCode;
  if (exitCode === undefined && details) exitCode = typeof details.exitCode === "number" ? details.exitCode : (typeof details.code === "number" ? details.code : undefined);
  if (isNonExecJobAction || (job?.status && !terminalJob)) exitCode = null;
  else if (exitCode === undefined && job?.exitCode !== undefined) exitCode = job.exitCode;
  // A read/search result may quote another command's exit message; for shell commands prefer the final status line.
  if (isExec && !isNonExecJobAction && exitCode === undefined && rawText) {
    const matches = [...rawText.matchAll(/(?:Exit code:|exited with code)\s*(-?\d+)/gi)];
    const last = matches.at(-1);
    if (last) exitCode = Number.parseInt(last[1]!, 10);
  }
  if (exitCode === undefined && (isExec || event.result !== undefined || event.output !== undefined)) {
    exitCode = isBackgroundLaunch || (toolName === "enhance_job" && !terminalJob) ? null : (event.isError || isSyntheticNotExecuted ? 1 : 0);
  }
  const executionOutcome: ObservedToolCall["executionOutcome"] = isSyntheticNotExecuted
    ? "not_executed"
    : (event.isError || job?.status === "failed" || (typeof exitCode === "number" && exitCode !== 0))
      ? "error"
      : "ok";
  const okOutcome = executionOutcome === "ok";
  const externalSources = okOutcome ? extractExternalSourcesFromTool({
    toolName, args, rawText, details, toolCallId: event.toolCallId ?? "call", accessedAt,
  }) : [];
  const metrics = isExec && !isNonExecJobAction && okOutcome && !isBackgroundLaunch ? numericMetrics(commandJson(rawText)) : {};
  const subMeta = okOutcome ? extractSubagentReceiptMeta(toolName, args, rawText, details) : {};
  return {
    executionOutcome,
    ...(okOutcome && observation.signals.length ? { observationSignals: observation.signals.map(signal => signal.code) } : {}),
    ...(toolName === "read" ? extractTruncationMeta(rawText, details, rec) : {}),
    ...(terminalJob && job.jobId && typeof exitCode === "number" && job.exitCode === exitCode ? { jobId: job.jobId } : {}),
    ...(terminalJob && job.jobId && job.testedTreeFingerprint ? { testedTreeFingerprint: job.testedTreeFingerprint } : {}),
    ...(rawCmd !== undefined ? { command: rawCmd } : {}), ...(exitCode !== undefined ? { exitCode } : {}),
    ...(Object.keys(metrics).length ? { metrics } : {}),
    ...(outputSnippet !== undefined ? { outputSnippet } : {}), ...(outputTail !== undefined ? { outputTail } : {}),
    ...(outputShowedFailure ? { outputShowedFailure } : {}), ...(isBackgroundLaunch ? { isBackgroundLaunch: true } : {}),
    ...(externalSources.length > 0 ? { externalSources } : {}), ...subMeta,
  };
}

export class TurnTracker {
  onSnapshotRulesChanged?: (after: ReadonlyMap<string, SnapshotEntry>) => void;
  private readonly snap = {
    baseline: null as ReadonlyMap<string, SnapshotEntry> | null,
    cursor: null as WorkspaceSnapshotCursor | null,
    configBaseline: null as ReadonlyMap<string, SnapshotEntry> | null,
    lastCwd: null as string | null,
  };
  private readonly rec = {
    calls: new Map<string, ObservedToolCall>(),
    consultations: [] as ConsultationRecord[],
    observedMandateRevs: new Map<string, number>(),
  };
  private readonly activity: ToolActivity;
  private readonly turn = { open: false, failed: false };

  constructor(now: () => number = () => Date.now()) { this.activity = new ToolActivity(now); }
  get baseline(): ReadonlyMap<string, SnapshotEntry> | null { return this.snap.baseline; }
  resetTurn(cwd?: string): void {
    if (cwd) this.snap.lastCwd = cwd;
    this.snap.baseline = null; this.snap.cursor = null; this.snap.configBaseline = null;
    this.rec.calls.clear(); this.rec.consultations = []; this.rec.observedMandateRevs.clear();
    this.activity.reset(); this.turn.open = false; this.turn.failed = false;
  }
  beginTurn(cwd: string, preserveIfIncomplete = true, opts?: {
    skipWorkspaceSnapshot?: boolean;
    beforeSnapshot?: ReadonlyMap<string, SnapshotEntry>;
    beforeConfigSnapshot?: ReadonlyMap<string, SnapshotEntry>;
  }): void {
    this.snap.lastCwd = cwd;
    if (preserveIfIncomplete && this.turn.open && (this.snap.baseline !== null || opts?.skipWorkspaceSnapshot)) return;
    if (opts?.skipWorkspaceSnapshot) {
      this.snap.baseline = null; this.snap.cursor = null; this.snap.configBaseline = null;
    } else {
      this.snap.baseline = opts?.beforeSnapshot ?? snapshotWorkspace(cwd);
      this.snap.cursor = new WorkspaceSnapshotCursor(cwd, this.snap.baseline);
      this.snap.configBaseline = opts?.beforeConfigSnapshot ?? snapshotConfigIntegrity(cwd);
    }
    this.rec.calls.clear(); this.rec.consultations = []; this.activity.reset(); this.turn.open = true; this.turn.failed = false;
  }
  recordObservedMandateRev(mandateId: string, rev: number, overwrite = false): void { if (overwrite || !this.rec.observedMandateRevs.has(mandateId)) this.rec.observedMandateRevs.set(mandateId, rev); }
  getObservedMandateRev(mandateId: string): number | undefined { return this.rec.observedMandateRevs.get(mandateId); }
  recordConsultation(rec: ConsultationRecord): void { this.rec.consultations.push(rec); }
  getConsultations(): ConsultationRecord[] { return [...this.rec.consultations]; }
  markTurnFailed(): void { this.turn.failed = true; this.activity.reset(); }
  completeTurn(): void { this.turn.open = false; this.turn.failed = false; this.activity.reset(); this.rec.observedMandateRevs.clear(); }
  checkToolCallAllowed(cwd: string, role: RoleSpec | null, event: { toolName: string; input?: unknown; toolMeta?: HostToolMeta }, rolesMap?: ReadonlyMap<string, RoleSpec>, mode: "foreground" | "stage" = "foreground", stageGuard?: StageGuardContext): { block: boolean; reason?: string } {
    return checkToolCallAllowed(cwd, role, event, rolesMap, mode, stageGuard);
  }
  recordToolExecutionStart(toolName: string, input?: unknown, toolCallId?: string): boolean {
    if (toolCallId && this.rec.calls.has(toolCallId)) return false;
    const active = this.activity.start(toolCallId, toolName, summarizeToolCall(toolName, input), input);
    if (!active) return false;
    if (this.snap.lastCwd && (toolName === "read" || toolName === "grep" || toolName === "glob" || toolName === "find")) {
      const shas = new Map<string, string>();
      for (const rel of extractObservedTouchedPaths(this.snap.lastCwd, toolName, input)) { const h = snapshotSinglePathSync(path.resolve(this.snap.lastCwd, rel))?.sha256; if (h) shas.set(rel, h); }
      if (shas.size > 0) active.preShas = shas;
    }
    return true;
  }
  recordToolExecutionUpdate(toolCallId: string): boolean { return this.activity.update(toolCallId); }
  hasObservedCall(toolCallId: string): boolean { return this.rec.calls.has(toolCallId); }
  recordToolExecutionEnd(cwd: string, event: {
    toolCallId?: string; toolName: string; args?: unknown; input?: unknown; result?: unknown; output?: unknown;
    details?: unknown; exitCode?: number | null; isError?: boolean; stageId?: string;
  }, historical?: { endedMs?: number }): ObservedToolCall {
    const prior = event.toolCallId && this.rec.calls.get(event.toolCallId);
    if (prior) return prior;
    const active = this.activity.take(event.toolCallId, event.toolName);
    const toolCallId = event.toolCallId || active?.toolCallId || crypto.randomUUID();
    const effArgs = event.args ?? event.input ?? active?.input, preShas = active?.preShas;
    const endedMs = historical?.endedMs ?? this.activity.now();
    const observation = observeToolExecutionResult(event, effArgs), accessedAt = new Date(endedMs).toISOString();
    const meta = extractToolOutcomeMeta(event.toolName, effArgs, { ...event, toolCallId }, accessedAt, observation);
    const touchedPaths = extractObservedTouchedPaths(cwd, event.toolName, effArgs), okExec = meta.executionOutcome === "ok";
    const captureTree = event.toolName === "bash" && isCommandObservation({ toolName: event.toolName, ...meta });
    const base = this.snap.cursor?.snapshot ?? this.snap.baseline, edit = Object.hasOwn(WRITE_TOOLS, event.toolName);
    const jobAction = event.toolName === "enhance_job" && effArgs && typeof effArgs === "object" ? String((effArgs as Record<string, unknown>).action ?? "").trim().toLowerCase() : "";
    const mutating = edit || event.toolName === "bash" || event.toolName === "eval" || event.toolName === "python"
      || (event.toolName === "enhance_job" && jobAction !== "list" && (jobAction !== "tail" || meta.exitCode !== null));
    let current: ReadonlyMap<string, SnapshotEntry> | undefined, auditSnapshot: ReadonlyMap<string, SnapshotEntry> | undefined;
    if (mutating && (this.snap.cursor || captureTree || edit)) {
      if (this.snap.cursor) current = this.snap.cursor.refresh(cwd, (after) => { auditSnapshot = after; });
      else { current = snapshotWorkspace(cwd); this.snap.cursor = new WorkspaceSnapshotCursor(cwd, current); }
    }
    const curSnap = captureTree ? current : undefined, writtenDigests: Record<string, string | null> = {};
    const readDigests = okExec ? captureReadToolDigests(cwd, event.toolName, touchedPaths, observation.text, preShas, this.snap.baseline, meta) : {};
    if (okExec && edit) {
      for (const rel of touchedPaths) writtenDigests[rel] = snapshotSinglePathSync(path.resolve(cwd, rel))?.sha256 ?? null;
    } else if (okExec && curSnap && base && meta.command) {
      for (const [rel, ent] of curSnap) if (base.get(rel)?.sha256 !== ent.sha256 && isExplicitBashWriteTarget(meta.command, rel)) writtenDigests[rel] = ent.sha256;
      for (const rel of base.keys()) if (!curSnap.has(rel) && isExplicitBashWriteTarget(meta.command, rel)) writtenDigests[rel] = null;
    }
    const call: ObservedToolCall = {
      toolCallId, toolName: event.toolName, isError: event.isError ?? false, touchedPaths, timestamp: accessedAt,
      summary: summarizeToolCall(event.toolName, effArgs), ...meta, ...(event.stageId ? { stageId: event.stageId } : {}),
      ...(curSnap ? { testedTreeFingerprint: computeSnapshotFingerprint(curSnap) } : {}),
      ...(Object.keys(writtenDigests).length > 0 ? { writtenDigests } : {}), ...(Object.keys(readDigests).length > 0 ? { readDigests } : {}),
    };
    this.rec.calls.set(call.toolCallId, call);
    this.activity.complete(call, historical ? historical.endedMs : endedMs, Boolean(historical));
    if (auditSnapshot) this.onSnapshotRulesChanged?.(auditSnapshot);
    return call;
  }
  getActiveTool(): SupervisorActiveTool | null { return this.activity.current(); }
  getToolRevision(): number { return this.activity.revision; }
  getLastCompletedError() { return this.activity.lastCompletedError; }
  getObservedCalls(): ObservedToolCall[] { return [...this.rec.calls.values()]; }
  getBaselineSnapshot(cwd?: string): ReadonlyMap<string, SnapshotEntry> | null {
    const target = cwd ?? this.snap.lastCwd;
    if (this.snap.baseline === null && target) { this.snap.baseline = snapshotWorkspace(target); this.snap.cursor = new WorkspaceSnapshotCursor(target, this.snap.baseline); }
    return this.snap.baseline;
  }
  getBaselineConfigSnapshot(cwd?: string): ReadonlyMap<string, SnapshotEntry> | null { const target = cwd ?? this.snap.lastCwd; if (this.snap.configBaseline === null && target) this.snap.configBaseline = snapshotConfigIntegrity(target); return this.snap.configBaseline; }
}
