import type { HostToolMeta } from "../core/types.ts";

export interface OmpUiLike {
  notify?: (message: string, level?: "info" | "warning" | "error" | "success") => void;
  confirm?: (title: string, detail?: string) => Promise<boolean>;
  select?: (title: string, items: unknown[]) => Promise<unknown>;
  input?: (title: string, placeholder?: string) => Promise<string | undefined>;
  setStatus?: (key: string, value: string | undefined) => void;
  setWidget?: (key: string, widget: unknown) => void;
  custom?: <T = unknown>(factory: (tui: any, theme: any, kb: any, done: (val: T) => void) => any) => Promise<T>;
}

export interface OmpSessionManagerLike {
  getSessionId?: () => string | undefined;
  getSessionFile?: () => string | undefined;
  getBranch?: () => unknown[];
  getEntries?: () => unknown[];
}

export interface OmpHostContext {
  cwd?: string;
  hasUI?: boolean;
  isProjectTrusted?: boolean;
  isSubagent?: boolean;
  parentSessionId?: string;
  model?: unknown;
  ui?: OmpUiLike;
  sessionManager?: OmpSessionManagerLike;
  modelRegistry?: { getAvailable?: () => unknown[]; find?: (provider: string, id: string) => unknown };
  getLastAssistantMessage?: () => { usage?: unknown } | undefined;
  invokeTool?: (name: string, params: Record<string, unknown>) => Promise<unknown>;
}

export interface OmpToolRegistration {
  name: string;
  label: string;
  description: string;
  approval?: "read" | "write" | "exec";
  parameters: unknown;
  execute: (toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: unknown, ctx: OmpHostContext) => Promise<unknown>;
}

export interface OmpCommandRegistration {
  description: string;
  handler: (args: string, ctx: OmpHostContext) => Promise<void> | void;
  getArgumentCompletions?: (prefix: string) => Array<{ value: string; label?: string; description?: string }> | string[];
}

export interface OmpHostExtensionApi {
  on(event: string, handler: (...args: any[]) => unknown): void;
  registerTool(tool: OmpToolRegistration): void;
  registerCommand(name: string, cmd: OmpCommandRegistration): void;
  registerMessageRenderer?(type: string, renderer: (...args: any[]) => unknown): void;
  getAllTools?(): Array<HostToolMeta & Record<string, unknown>>;
  getActiveTools?(): string[];
  setActiveTools?(names: string[]): Promise<void> | void;
  setModel?(model: unknown): Promise<void> | void;
  getThinkingLevel?(): string | undefined;
  setThinkingLevel?(level: string): void;
  sendMessage?(msg: unknown, opts?: unknown): void;
  appendEntry?(type: string, data: unknown): void;
  typebox?: { Type?: Record<string, (...args: any[]) => unknown> };
  pi?: {
    BUILTIN_TOOLS?: Record<string, unknown>;
    createAgentSession?: (cfg: Record<string, unknown>) => Promise<{ session: any }>;
  };
}

export interface OmpHostCapabilities {
  hasTypebox: boolean;
  hasSessionFactory: boolean;
  hasBuiltinToolsRegistry: boolean;
  hasMessageRenderer: boolean;
  hasToolManagement: boolean;
}

export interface AdaptedOmpHost {
  readonly raw: OmpHostExtensionApi;
  readonly capabilities: OmpHostCapabilities;
}

export function adaptOmpHost(rawPi: unknown): AdaptedOmpHost {
  const pi = (rawPi && typeof rawPi === "object" ? rawPi : {}) as OmpHostExtensionApi;
  return {
    raw: pi,
    capabilities: {
      hasTypebox: Boolean(pi.typebox?.Type),
      hasSessionFactory: typeof pi.pi?.createAgentSession === "function",
      hasBuiltinToolsRegistry: Boolean(pi.pi?.BUILTIN_TOOLS && typeof pi.pi.BUILTIN_TOOLS === "object"),
      hasMessageRenderer: typeof pi.registerMessageRenderer === "function",
      hasToolManagement: typeof pi.getAllTools === "function" && typeof pi.setActiveTools === "function",
    },
  };
}
