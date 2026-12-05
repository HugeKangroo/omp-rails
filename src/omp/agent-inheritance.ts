import { resolveSoloHarnessSpec } from "../core/solo-harness.ts";
import { isRoleReadOnly, roleAllowsMcp } from "../core/policy.ts";
import type { EnhanceSettings, RoleSpec, SoloExtensionInheritMode } from "../core/types.ts";

export const CHILD_SESSION_REENTRY_ENV = "OMP_ENHANCE_IN_CHILD_SESSION";

let activeChildCreateCount = 0;
let savedOuterReentryEnv: string | undefined;

export interface AgentInheritanceProfile {
  mode: "foreground" | "stage" | "supervisor";
  roleId: string;
  readOnly: boolean;
  noContextFiles: boolean;
  enableMCP: boolean;
  enableLsp: boolean;
  enableMemory: boolean;
  extensionMode: SoloExtensionInheritMode;
  disableExtensionDiscovery: boolean;
  readOnlyBashSandbox: boolean;
  bindProcessState: false;
  autoApprove: true;
  hasUI: false;
}

export function isRecursiveExtensionReentry(rawPi: any): boolean {
  if (activeChildCreateCount > 0 || process.env[CHILD_SESSION_REENTRY_ENV] === "1") return true;
  if (typeof rawPi?.taskDepth === "number" && rawPi.taskDepth > 0) return true;
  const agentId = typeof rawPi?.agentId === "string"
    ? rawPi.agentId
    : (typeof rawPi?.pi?.agentId === "string" ? rawPi.pi.agentId : "");
  if (/^enhance-(?:stage|sup)-/.test(agentId)) return true;
  return false;
}

export async function withChildSessionReentryGuard<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (activeChildCreateCount === 0) savedOuterReentryEnv = process.env[CHILD_SESSION_REENTRY_ENV];
  activeChildCreateCount += 1;
  process.env[CHILD_SESSION_REENTRY_ENV] = "1";
  // Abort requests do not stop SDK discovery. Keep both guards until the
  // creation promise actually settles, including overlapping child creates.
  try {
    return await fn();
  } finally {
    activeChildCreateCount -= 1;
    if (activeChildCreateCount === 0) {
      if (savedOuterReentryEnv === undefined) delete process.env[CHILD_SESSION_REENTRY_ENV];
      else process.env[CHILD_SESSION_REENTRY_ENV] = savedOuterReentryEnv;
      savedOuterReentryEnv = undefined;
    }
  }
}

export function resolveAgentInheritanceProfile(input: {
  role: RoleSpec;
  settings?: EnhanceSettings;
  allowedTools: readonly string[];
  isProjectTrusted: boolean;
  mode: "foreground" | "stage" | "supervisor";
}): AgentInheritanceProfile {
  const readOnly = isRoleReadOnly(input.role);
  if (input.mode === "supervisor") {
    return {
      mode: "supervisor",
      roleId: input.role.id,
      readOnly: true,
      noContextFiles: true,
      enableMCP: false,
      enableLsp: false,
      enableMemory: false,
      extensionMode: "off",
      disableExtensionDiscovery: true,
      readOnlyBashSandbox: false,
      bindProcessState: false,
      autoApprove: true,
      hasUI: false,
    };
  }
  const { inheritance } = resolveSoloHarnessSpec(input.role, input.settings, { foreground: input.mode === "foreground" });
  const safeInherit = Boolean(
    input.mode === "stage"
    && inheritance.extensions === "safe_inherit"
    && input.isProjectTrusted,
  );
  const extensionMode: SoloExtensionInheritMode = safeInherit ? "safe_inherit" : "off";
  return {
    mode: input.mode,
    roleId: input.role.id,
    readOnly,
    noContextFiles: !inheritance.contextFiles,
    enableMCP: Boolean(inheritance.mcp !== "off" && input.isProjectTrusted && roleAllowsMcp(input.role)),
    enableLsp: input.allowedTools.includes("lsp"),
    enableMemory: inheritance.memory === "inherit",
    extensionMode,
    disableExtensionDiscovery: extensionMode !== "safe_inherit",
    readOnlyBashSandbox: Boolean(readOnly && input.allowedTools.includes("bash")),
    bindProcessState: false,
    autoApprove: true,
    hasUI: false,
  };
}
