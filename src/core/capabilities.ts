import type { HostToolMeta, ObservedToolCall, RoleCapability, RoleSpec } from "./types.ts";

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
const LOCAL_MUTATION_CAPS: ReadonlySet<RoleCapability> = new Set(["fs_write", "exec", "state_mutate", "mcp"]);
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

export const roleAllowsMcp = (role: RoleSpec | null | undefined): boolean =>
  Boolean(role?.permissions.mcp === true || role?.permissions.capabilities?.includes("mcp"));

export function isHostToolPermitted(
  role: RoleSpec, tool: string | HostToolMeta, mode: "foreground" | "stage", readOnly: boolean, dispatch: boolean,
): boolean {
  const name = hostToolName(tool);
  if (role.permissions.denyTools?.includes(name)) return false;
  const cap = classifyHostTool(tool);
  if (dispatch && cap !== "unknown" && COORD_BLOCKED_CAPS.has(cap)) return false;
  if (readOnly && ((cap !== "unknown" && STRICT_RO_BLOCKED_CAPS.has(cap)) || name === "eval" || name === "python")) return false;
  if (cap === "ui_interact" && mode === "stage") return false;

  const explicitTools = role.permissions.tools ? new Set<string>(role.permissions.tools) : null;
  const caps = role.permissions.capabilities ? new Set<RoleCapability>(role.permissions.capabilities) : null;
  const allowMcpWildcard = roleAllowsMcp(role) && !(role.permissions.tools?.some((t) => t.startsWith("mcp_")) ?? false);
  if (allowMcpWildcard && name.startsWith("mcp_")) return true;

  if (explicitTools || caps) {
    if (explicitTools?.has(name)) return true;
    if (caps && cap !== "unknown" && caps.has(cap)) return true;
    return false;
  }
  if (readOnly) return cap !== "unknown" && READONLY_CAPABILITIES.has(cap);
  return true;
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
  role: RoleSpec, readOnly: boolean, observedCalls: readonly ObservedToolCall[], isCompanion: (name: string) => boolean,
): boolean {
  if (!readOnly || observedCalls.length === 0) return false;
  return !observedCalls.some((c) => {
    if (c.toolName === "enhance_job") return true;
    if (isCompanion(c.toolName)) return false;
    const cap = classifyHostTool(c.toolName);
    return cap === "unknown" || !PURE_READONLY_CAPABILITIES.has(cap);
  });
}
