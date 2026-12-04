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
  if (activeChildCreateCount === 0) savedOuterReentryEnv = process.env[CHILD_SESSION_REENTRY_ENV];
  activeChildCreateCount += 1;
  process.env[CHILD_SESSION_REENTRY_ENV] = "1";
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    activeChildCreateCount = Math.max(0, activeChildCreateCount - 1);
    if (activeChildCreateCount === 0) {
      if (savedOuterReentryEnv === undefined) delete process.env[CHILD_SESSION_REENTRY_ENV];
      else process.env[CHILD_SESSION_REENTRY_ENV] = savedOuterReentryEnv;
      savedOuterReentryEnv = undefined;
    }
  };
  signal?.addEventListener("abort", release, { once: true });
  try {
    return await fn();
  } finally {
    signal?.removeEventListener("abort", release);
    release();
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
  const safeInherit = Boolean(
    input.mode === "stage"
    && input.settings?.inheritSafeExtensions === true
    && input.isProjectTrusted,
  );
  const extensionMode: SoloExtensionInheritMode = safeInherit ? "safe_inherit" : "off";
  return {
    mode: input.mode,
    roleId: input.role.id,
    readOnly,
    noContextFiles: false,
    enableMCP: Boolean(input.isProjectTrusted && roleAllowsMcp(input.role)),
    enableLsp: input.allowedTools.includes("lsp"),
    enableMemory: false,
    extensionMode,
    disableExtensionDiscovery: extensionMode !== "safe_inherit",
    readOnlyBashSandbox: Boolean(readOnly && input.allowedTools.includes("bash")),
    bindProcessState: false,
    autoApprove: true,
    hasUI: false,
  };
}
