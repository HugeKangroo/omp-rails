import { summarizeToolCall, type TurnTracker } from "../core/policy.ts";
import type { ModelSettingsReader } from "../core/settings.ts";
import type { HostToolMeta } from "../core/types.ts";

export const toolExecutionEvents = ["tool_execution_start", "tool_execution_update", "tool_execution_end"] as const;
export type ToolExecutionEvent = typeof toolExecutionEvents[number];

export function hostToolCallId(event: unknown): string | undefined {
  if (!event || typeof event !== "object") return;
  const { toolCallId, id } = event as Record<string, unknown>;
  const value = toolCallId ?? id;
  return typeof value === "string" && value ? value : undefined;
}

// Extension callbacks and session subscribers can report the same invocation.
// Only a new start or completion should notify the stage observer.
export function trackHostToolEvent(
  tracker: TurnTracker, cwd: string, type: ToolExecutionEvent, event: unknown, stageId?: string,
) {
  if (!event || typeof event !== "object") return;
  const ev = event as Record<string, unknown>, id = hostToolCallId(ev);
  if (type === "tool_execution_update") {
    if (id && tracker.recordToolExecutionUpdate(id)) return { type };
    return;
  }
  const name = ev.toolName ?? ev.name, toolName = typeof name === "string" ? name : "unknown";
  const input = ev.args ?? ev.input;
  if (type === "tool_execution_start") {
    if (tracker.recordToolExecutionStart(toolName, input, id)) return { type, summary: summarizeToolCall(toolName, input) };
    return;
  }
  if (id && tracker.hasObservedCall(id)) return;
  const result = ev.result && typeof ev.result === "object" ? ev.result as Record<string, unknown> : undefined;
  const call = tracker.recordToolExecutionEnd(cwd, {
    toolCallId: id, toolName, input, result: ev.result, output: ev.output, details: ev.details,
    exitCode: typeof ev.exitCode === "number" ? ev.exitCode : undefined,
    isError: Boolean(ev.isError ?? result?.isError), stageId,
  });
  return { type, call };
}

export interface OmpCustomUiOptions {
  overlay?: boolean;
  fullscreen?: boolean;
  mouse?: "off" | "click" | "all";
  signal?: AbortSignal;
}

export interface OmpComposerKeyEvent {
  id?: string;
  key?: string;
  raw?: string;
  kind?: "press" | "repeat" | "release";
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
  super?: boolean;
}

export interface OmpUiLike {
  notify?: (message: string, level?: "info" | "warning" | "error" | "success") => void;
  confirm?: (title: string, detail?: string) => Promise<boolean>;
  select?: (title: string, items: unknown[]) => Promise<unknown>;
  input?: (title: string, placeholder?: string) => Promise<string | undefined>;
  setStatus?: (key: string, value: string | undefined) => void;
  setWidget?: (key: string, widget: unknown) => void;
  custom?: <T = unknown>(
    factory: (tui: any, theme: any, kb: any, done: (val: T) => void) => any,
    options?: OmpCustomUiOptions,
  ) => Promise<T>;
  composer?: {
    addKeyHandler?: (handler: (key: OmpComposerKeyEvent) => boolean) => () => void;
  };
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
  isProjectTrusted?: boolean | ((cwd: string) => boolean);
  isSubagent?: boolean;
  parentSessionId?: string;
  settings?: ModelRoleSettings;
  model?: unknown;
  ui?: OmpUiLike;
  isIdle?: () => boolean;
  keybindings?: { matches?: (key: unknown, action: string) => boolean; keysFor?: (action: string) => string[] };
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
  settings?: ModelRoleSettings;
  pi?: {
    settings?: ModelRoleSettings;
    getKeybindings?(): { keysFor(action: "app.tools.expand"): string[] };
    formatKeyHints?(keys: readonly string[]): string;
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

export function toolExpansionHint(sdk: OmpHostExtensionApi["pi"]): string {
  try {
    const keys = sdk?.getKeybindings?.().keysFor("app.tools.expand");
    return keys?.length ? sdk?.formatKeyHints?.(keys) ?? keys.join("/") : "";
  } catch { return ""; }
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

interface ModelRoleSettings {
  getModelRole?(tag: string): unknown;
  getModelRoles?(): Record<string, unknown> | undefined;
  modelRoles?: Record<string, unknown>;
}

export function modelSettingsReader(
  pi: Pick<OmpHostExtensionApi, "pi" | "settings" | "getThinkingLevel"> | undefined,
  ctx: Pick<OmpHostContext, "settings"> | undefined,
): ModelSettingsReader {
  return {
    getThinkingLevel: () => pi?.getThinkingLevel?.(),
    readModelRole(tag) {
      for (const settings of [ctx?.settings, pi?.pi?.settings, pi?.settings]) {
        const raw = settings?.getModelRole?.(tag) ?? settings?.getModelRoles?.()?.[tag] ?? settings?.modelRoles?.[tag];
        if (typeof raw === "string" && raw.trim()) return raw.trim();
      }
      return undefined;
    },
  };
}

// A boolean or zero-argument callback describes only the origin project.
export function hostTrust(ctx: OmpHostContext | undefined, target: string, isOrigin: boolean): boolean {
  const trust = ctx?.isProjectTrusted;
  if (typeof trust === "function") {
    if (trust.length >= 1) return trust.call(ctx, target) === true;
    return isOrigin && Reflect.apply(trust, ctx, []) === true;
  }
  return isOrigin && (trust ?? true);
}
