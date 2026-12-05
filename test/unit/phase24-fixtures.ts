import { afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RoleSessionRunner } from "../../src/flow/orchestrator.ts";
import ompEnhance from "../../src/entry.ts";

const tempDirs: string[] = [];
const builtinRolesDir = path.resolve(import.meta.dir, "../../roles");

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createHarness(input: {
  cwd: string;
  globalDir: string;
  lockPath: string;
  runner?: RoleSessionRunner;
  branchEntries?: any[];
  initialTools?: string[];
  initialModel?: any;
  initialThinking?: string;
}) {
  const handlers = new Map<string, Array<(ev: any, ctx: any) => any>>();
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const sentMessages: Array<{ content: string; customType?: string }> = [];
  const entries = input.branchEntries ?? [];
  let activeTools = [...(input.initialTools ?? ["read", "write", "edit", "grep", "bash", "enhance_flow_start", "enhance_flow_status", "enhance_flow_steer", "enhance_flow_control", "enhance_handoff", "enhance_mandate", "enhance_job"])];
  let currentModel = input.initialModel ?? { provider: "openai", id: "gpt-default" };
  let currentThinking = input.initialThinking ?? "low";
  const allTools = [
    { name: "read" }, { name: "write" }, { name: "edit" }, { name: "grep" }, { name: "bash" },
    { name: "enhance_flow_start" }, { name: "enhance_flow_status" }, { name: "enhance_flow_steer" }, { name: "enhance_flow_control" },
    { name: "enhance_handoff" }, { name: "enhance_mandate" }, { name: "enhance_job" },
  ];

  const pi: any = {
    cwd: input.cwd,
    on(event: string, fn: (ev: any, ctx: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand(name: string, spec: any) { commands.set(name, spec); },
    registerTool(spec: any) { tools.set(spec.name, spec); },
    sendMessage(msg: any) { sentMessages.push(msg); },
    appendEntry(customType: string, data: any) {
      entries.push({ type: "custom", id: `e-${entries.length + 1}`, customType, data });
    },
    getAllTools: () => allTools,
    getActiveTools: () => [...activeTools],
    setActiveTools: async (next: string[]) => { activeTools = [...next]; },
    setModel: async (m: any) => { currentModel = m; },
    getThinkingLevel: () => currentThinking,
    setThinkingLevel: (lvl: string) => { currentThinking = lvl; },
    pi: { settings: {} },
  };

  ompEnhance(pi, {
    globalRolesDir: input.globalDir,
    builtinRolesDir,
    pluginLockPath: input.lockPath,
    ...(input.runner ? { runnerFactory: () => input.runner! } : {}),
  });

  const emit = async (event: string, ev: any, ctx: any) => {
    let last: any;
    for (const fn of handlers.get(event) ?? []) last = await fn(ev, ctx);
    return last;
  };

  const makeCtx = (opts: {
    sessionId?: string;
    hasUI?: boolean;
    isProjectTrusted?: ((dir?: string) => boolean) | boolean;
    confirm?: (title: string, msg: string) => Promise<boolean>;
    models?: Record<string, any>;
  } = {}) => {
    const statuses = new Map<string, string | undefined>();
    const warnings: string[] = [];
    const modelMap = opts.models ?? {
      "@slow": { provider: "openai", id: "gpt-slow" },
      "@smol": { provider: "openai", id: "gpt-smol" },
      "@advisor": { provider: "openai", id: "gpt-advisor" },
    };
    const trustFn = typeof opts.isProjectTrusted === "function"
      ? opts.isProjectTrusted
      : typeof opts.isProjectTrusted === "boolean"
        ? () => opts.isProjectTrusted
        : undefined;
    const ctx: any = {
      cwd: input.cwd,
      hasUI: opts.hasUI ?? false,
      get model() { return currentModel; },
      models: {
        resolve: (spec: string) => modelMap[spec],
        list: () => [currentModel, ...Object.values(modelMap)],
      },
      sessionManager: {
        getSessionId: () => opts.sessionId ?? "sess-1",
        getBranch: () => entries,
      },
      ui: {
        setStatus: (k: string, v: string | undefined) => statuses.set(k, v),
        setWidget: () => {},
        notify: (m: string) => warnings.push(m),
        ...(opts.confirm ? { confirm: opts.confirm } : {}),
      },
      ...(trustFn ? { isProjectTrusted: trustFn } : {}),
    };
    return { ctx, statuses, warnings };
  };

  return {
    pi, commands, tools, sentMessages, entries, emit, makeCtx,
    getActiveTools: () => [...activeTools],
    getModel: () => currentModel,
    setHostModel: (m: any) => { currentModel = m; },
    getThinking: () => currentThinking,
  };
}

export { builtinRolesDir, makeTempDir, writeText, createHarness };
