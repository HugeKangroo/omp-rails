import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import type { HostToolMeta, ObservedToolCall, RoleCapability, RolePermissions, RoleSpec } from "./types.ts";

const TOOL_CAP_MAP: Readonly<Record<string, RoleCapability>> = {
  read: "fs_read", grep: "fs_read", glob: "fs_read", find: "fs_read", ls: "fs_read", lsp: "fs_read", todo: "fs_read",
  web_search: "web_read", fetch: "web_read", web_fetch: "web_read", search_web: "web_read",
  ask: "ui_interact",
  task: "subagent_read", wait: "subagent_read",
  write: "fs_write", edit: "fs_write", apply_patch: "fs_write", ast_edit: "fs_write",
  bash: "exec", eval: "exec", python: "exec",
  manage_skill: "state_mutate", learn: "state_mutate", memory_edit: "state_mutate",
  retain: "state_mutate", context_notes: "state_mutate", new_context: "state_mutate",
};

const WEB_TOOL_NAME_RE = /^(?:web|http|fetch|search|browse)/i;
export const PURE_READONLY_CAPABILITIES: ReadonlySet<RoleCapability> = new Set(["fs_read", "web_read", "ui_interact"]);
const READONLY_CAPABILITIES: ReadonlySet<RoleCapability> = new Set(["fs_read", "web_read", "ui_interact", "subagent_read"]);
const LOCAL_MUTATION_CAPS: ReadonlySet<RoleCapability> = new Set(["fs_write", "exec", "state_mutate"]);
const STRICT_RO_BLOCKED_CAPS: ReadonlySet<RoleCapability> = new Set(["fs_write", "state_mutate"]);
const COORD_BLOCKED_CAPS: ReadonlySet<RoleCapability> = new Set(["fs_write", "exec", "state_mutate"]);

export const hostToolName = (tool: string | HostToolMeta): string => (typeof tool === "string" ? tool : tool.name);

export function classifyHostTool(tool: string | HostToolMeta): RoleCapability | "unknown" {
  const name = hostToolName(tool);
  const known = TOOL_CAP_MAP[name];
  if (known) return known;
  if (name.startsWith("mcp_")) return "mcp";
  if (typeof tool !== "string") {
    const ro = tool.readOnlyHint === true || tool.annotations?.readOnlyHint === true;
    const dest = tool.destructiveHint === true || tool.annotations?.destructiveHint === true;
    if (ro && !dest) return WEB_TOOL_NAME_RE.test(name) ? "web_read" : "fs_read";
  }
  return "unknown";
}

// The persisted vocabulary remains mcp, capabilities and tools. Interpret it
// once for discovery, call enforcement, delegation, and the Studio preview.
// Legacy mcp:true alongside ordinary local tools explicitly enables all MCP.
export function resolveMcpGrant(p: RolePermissions): "off" | "all" | readonly string[] {
  const group = p.capabilities?.includes("mcp");
  if (p.mcp === false || p.tools?.length === 0 || (!p.mcp && !group)) return "off";
  const names = p.tools?.filter(t => t.startsWith("mcp_"));
  if (names?.length) {
    const allowed = names.filter(name => !p.denyTools?.includes(name));
    return allowed.length ? allowed : "off";
  }
  return "all";
}

export const roleAllowsMcp = (role: RoleSpec | null | undefined): boolean =>
  !!role && resolveMcpGrant(role.permissions) !== "off";

export function restrictToNamedTools(base: RolePermissions, tools: readonly string[]): RolePermissions {
  const grant = resolveMcpGrant(base);
  const allowed = tools.filter(t => !t.startsWith("mcp_") || grant === "all" || (grant !== "off" && grant.includes(t)));
  const next = { ...base, tools: allowed, mcp: allowed.some(t => t.startsWith("mcp_")) };
  delete next.capabilities;
  return next;
}

export function isHostToolPermitted(
  role: RoleSpec, tool: string | HostToolMeta, mode: "foreground" | "stage", readOnly: boolean, dispatch: boolean,
): boolean {
  const name = hostToolName(tool);
  if (role.permissions.denyTools?.includes(name)) return false;
  const cap = classifyHostTool(tool);
  if (dispatch && cap !== "unknown" && COORD_BLOCKED_CAPS.has(cap)) return false;
  if (readOnly && ((cap !== "unknown" && STRICT_RO_BLOCKED_CAPS.has(cap)) || name === "eval" || name === "python")) return false;
  if (cap === "ui_interact" && mode === "stage") return false;

  if (cap === "mcp") {
    const grant = resolveMcpGrant(role.permissions);
    return grant === "all" || (grant !== "off" && grant.includes(name));
  }
  const explicitTools = role.permissions.tools ? new Set<string>(role.permissions.tools) : null;
  const caps = role.permissions.capabilities ? new Set<RoleCapability>(role.permissions.capabilities) : null;

  if (explicitTools || caps) {
    if (explicitTools?.has(name)) return true;
    if (caps && cap !== "unknown" && caps.has(cap)) return true;
    return false;
  }
  if (readOnly) return cap !== "unknown" && READONLY_CAPABILITIES.has(cap);
  if (dispatch) return cap !== "unknown" && READONLY_CAPABILITIES.has(cap);
  // Background stages never inherit global state_mutate tools (manage_skill/learn/memory_edit/retain)
  // unless explicitly granted in the role's tools or capabilities.
  if (mode === "stage" && cap === "state_mutate") return false;
  return true;
}

// Materialize the intersection using the host classifier's own inventory, so
// e.g. a parent's explicit "edit" cannot become the child's whole fs_write cap.
// Unknown extension names survive only when both policies permit that name.
export function intersectStageTools(parent: RoleSpec, child: RoleSpec, parentReadOnly: boolean, childReadOnly: boolean): RoleSpec {
  const a = parent.permissions, b = child.permissions;
  const denyTools = [...new Set([...(a.denyTools ?? []), ...(b.denyTools ?? [])])];
  const inherited = { ...b, ...(a.transcriptScope ? { transcriptScope: a.transcriptScope } : {}), denyTools };
  const unrestricted = (p: typeof a, ro: boolean) => !ro && !p.dispatch && !p.tools && !p.capabilities;
  const mcp = roleAllowsMcp(parent) && roleAllowsMcp(child);
  if (unrestricted(a, parentReadOnly) && unrestricted(b, childReadOnly)) {
    return { ...child, permissions: { ...inherited, mcp } };
  }
  const names = new Set([...Object.keys(TOOL_CAP_MAP), ...(a.tools ?? []), ...(b.tools ?? [])]);
  const tools = [...names].filter(name =>
    (!name.startsWith("mcp_") || mcp)
    && isHostToolPermitted(parent, name, "stage", parentReadOnly, Boolean(a.dispatch))
    && isHostToolPermitted(child, name, "stage", childReadOnly, Boolean(b.dispatch)));
  const all = resolveMcpGrant(a) === "all" && resolveMcpGrant(b) === "all";
  const permissions = restrictToNamedTools(inherited, tools);
  if (all) {
    permissions.mcp = true;
    permissions.capabilities = ["mcp"];
    if (!permissions.tools?.length) delete permissions.tools;
  }
  return { ...child, permissions };
}

export function roleHasLocalMutationCapability(role: RoleSpec, readOnly: boolean): boolean {
  if (!readOnly || roleAllowsMcp(role)) return true;
  const { tools, capabilities, denyTools } = role.permissions;
  const denied = new Set(denyTools ?? []);
  if (capabilities?.some((c) => LOCAL_MUTATION_CAPS.has(c))) return true;
  if (tools?.some((t) => {
    if (denied.has(t)) return false;
    const cap = classifyHostTool(t);
    return cap === "unknown" || LOCAL_MUTATION_CAPS.has(cap);
  })) return true;
  return false;
}

export function isPhysicallyReadOnlyTurn(
  _role: RoleSpec, _readOnly: boolean, observedCalls: readonly ObservedToolCall[], isCompanion: (name: string) => boolean,
): boolean {
  if (observedCalls.length === 0) return false;
  return !observedCalls.some((c) => {
    if (c.toolName === "enhance_job") return true;
    if (isCompanion(c.toolName)) return false;
    const cap = classifyHostTool(c.toolName);
    return cap === "unknown" || !PURE_READONLY_CAPABILITIES.has(cap);
  });
}

export interface StageGuardContext { stageTempDir?: string; allowedExternalPaths?: readonly string[] }
const STAGE_READ_TOOLS = new Set(["read", "glob", "find", "grep", "ls"]);
const SHARED_TMP_PREFIX_RE = /^(?:\/private)?\/(?:var\/)?tmp(?:\/|$)/;
const STAGE_READ_SELECTOR_RE = /(?:#L\d+(?:-L?\d+)?|:\d+(?:-\d+)?(?::\d+)?|:(?:raw|summary))$/i;

function safeReal(p: string): string {
  const res = path.resolve(p);
  try { return realpathSync(res); } catch {}
  let cur = res, tail: string[] = [];
  while (cur !== path.dirname(cur)) {
    if (existsSync(cur)) { try { return path.join(realpathSync(cur), ...tail); } catch { break; } }
    tail.unshift(path.basename(cur)); cur = path.dirname(cur);
  }
  return res;
}
const isInsideRoot = (target: string, root: string): boolean => {
  const tReal = safeReal(target), rReal = safeReal(root);
  return tReal === rReal || tReal.startsWith(`${rReal}${path.sep}`);
};

export function checkStageHygieneGuard(
  cwd: string, toolName: string, record: Record<string, unknown>, stageGuard?: StageGuardContext,
): { block: boolean; reason?: string } {
  if (toolName === "bash") {
    const cmd = typeof record.command === "string" ? record.command : (typeof record.cmd === "string" ? record.cmd : "");
    if (!cmd.trim()) return { block: false };
    const tmpDir = stageGuard?.stageTempDir;
    for (const stmt of cmd.split(/(?:&&|\|\||[;\n|])/)) {
      const rmM = /(?:^|\s)(?:\/bin\/)?rm\s+([\s\S]+)$/.exec(stmt.trim());
      if (rmM) {
        for (const rawTok of rmM[1]!.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? []) {
          if (rawTok.startsWith("-")) continue;
          const tok = rawTok.replace(/^["']|["']$/g, "");
          if (/[*?[\]]/.test(tok) && SHARED_TMP_PREFIX_RE.test(tok)) {
            const prefix = tok.replace(/[*?[\]].*$/, "").replace(/\/+$/, "") || "/";
            if (!tmpDir || !isInsideRoot(prefix, tmpDir)) {
              return { block: true, reason: `Blocked destructive wildcard deletion on shared temp directory ("${tok}"). Write temporary files only inside StageTempDir${tmpDir ? ` (${tmpDir})` : ""}; the host cleans it automatically.` };
            }
          }
        }
      }
      const findM = /\bfind\s+(["']?(?:\/private)?\/(?:var\/)?tmp[^\s;|&"']*["']?)\b[^\n;|&]*-delete\b/i.exec(stmt);
      if (findM) {
        const rootTok = findM[1]!.replace(/^["']|["']$/g, "");
        if (!tmpDir || !isInsideRoot(rootTok, tmpDir)) {
          return { block: true, reason: `Blocked destructive find -delete on shared temp directory ("${rootTok}"). Use StageTempDir only.` };
        }
      }
    }
    return { block: false };
  }
  if (!STAGE_READ_TOOLS.has(toolName)) return { block: false };
  const rawPaths = [record.path, record.file_path, record.filePath, record.dir, record.directory, ...(Array.isArray(record.paths) ? record.paths : [])].filter((v): v is string => typeof v === "string" && Boolean(v.trim()));
  for (const raw of rawPaths) {
    const clean = raw.trim().replace(STAGE_READ_SELECTOR_RE, "").trim();
    if (!clean || /^https?:\/\//i.test(clean)) continue;
    const abs = path.resolve(cwd, clean);
    if (isInsideRoot(abs, cwd)) continue;
    if (stageGuard?.stageTempDir && isInsideRoot(abs, stageGuard.stageTempDir)) continue;
    if (stageGuard?.allowedExternalPaths?.some((ap) => isInsideRoot(abs, ap))) continue;
    return { block: true, reason: `Blocked read outside task workspace boundary ("${raw}"). Only workspace files, StageTempDir, or external paths explicitly referenced in the mandate/upstream handoff may be read.` };
  }
  return { block: false };
}
