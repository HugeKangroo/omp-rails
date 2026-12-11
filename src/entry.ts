import { existsSync } from "node:fs";
import path from "node:path";
import { findProjectSpecPath } from "./core/doc-governance.ts";
import {
  auditProjectKnowledge, auditProjectKnowledgeCached, formatKnowledgeAuditReport,
  summarizeKnowledgeMaintenanceHint,
} from "./core/knowledge-audit.ts";
import { loadRailsSettings } from "./core/settings.ts";
import type { RailsSettings } from "./core/types.ts";
import {
  buildPlaybookBlock, DELIVERY_ONLY_TOOL_NAMES, HARNESS_TOOL_NAMES, injectPlaybookOnce,
  STRICT_COORDINATOR_ALLOWED_TOOLS,
} from "./host/playbook.ts";
import { formatReadOnlyDagSummary, syncHostStatusUi } from "./host/status-ui.ts";
import { registerHarnessTools } from "./host/tools.ts";
import { DagScheduler, runNeedsDeliveryTools } from "./runner/dag-scheduler.ts";
import { isRecursiveExtensionReentry } from "./runner/step-executor.ts";
import { inspectGitRepo } from "./runner/worktree.ts";

function resolveProjectTrust(ctx: any, cwd: string): boolean {
  const raw = ctx?.isProjectTrusted;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "function") {
    try {
      return Boolean(raw(cwd));
    } catch {
      return false;
    }
  }
  return false;
}

function sameToolSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  if (setA.size !== b.length) return false;
  return b.every((item) => setA.has(item));
}

function createToolSurfaceManager(pi: any) {
  let strictBaselineTools: string[] | null = null;
  const harnessSet = new Set<string>(HARNESS_TOOL_NAMES);
  const deliverySet = new Set<string>(DELIVERY_ONLY_TOOL_NAMES);
  const strictAllowedSet = new Set<string>(STRICT_COORDINATOR_ALLOWED_TOOLS);

  const apply = async (mode: RailsSettings["mode"], keepDeliveryTools: boolean): Promise<boolean> => {
    if (typeof pi?.setActiveTools !== "function" || typeof pi?.getActiveTools !== "function") return false;
    try {
      const active: string[] = Array.isArray(pi.getActiveTools()) ? pi.getActiveTools() : [];
      let next: string[];
      let clearBaseline = false;

      if (mode === "strict_coordinator") {
        if (strictBaselineTools === null) {
          strictBaselineTools = active.filter((t) => !harnessSet.has(t));
        }
        next = [...new Set([...active.filter((t) => strictAllowedSet.has(t)), ...HARNESS_TOOL_NAMES])];
      } else {
        const baseNative = strictBaselineTools !== null
          ? [...new Set([...strictBaselineTools, ...active.filter((t) => !harnessSet.has(t))])]
          : active.filter((t) => !harnessSet.has(t));
        clearBaseline = true;
        if (mode === "off") {
          next = keepDeliveryTools
            ? [...new Set([...baseNative, ...DELIVERY_ONLY_TOOL_NAMES])]
            : baseNative.filter((t) => !deliverySet.has(t));
        } else {
          next = [...new Set([...baseNative, ...HARNESS_TOOL_NAMES])];
        }
      }

      if (sameToolSet(active, next)) {
        if (clearBaseline) strictBaselineTools = null;
        return false;
      }
      await pi.setActiveTools(next);
      if (clearBaseline) strictBaselineTools = null;
      return true;
    } catch (err) {
      void err;
      return false;
    }
  };
  return { apply, resetBaseline: () => { strictBaselineTools = null; } };
}

function registerDiagnosticCommands(
  pi: any,
  getScheduler: (cwd: string) => DagScheduler,
  resolveRepoRoot: (cwd: string) => string,
): void {
  pi.registerCommand("dag", {
    description: "查看当前项目后台任务计划的只读进度摘要（日常直接自然语言对话即可）",
    handler: async (_args: string, ctx: any) => {
      const cwd = ctx?.cwd ?? process.cwd();
      const text = formatReadOnlyDagSummary(getScheduler(cwd).hydrate(cwd));
      if (ctx?.ui?.notify) ctx.ui.notify(text, "info");
      else console.log(text);
    },
  });

  pi.registerCommand("audit", {
    description: "执行零成本项目知识库只读体检（AGENTS.md / SPEC.md 与活文档膨胀 / 死链 / .omp/skills / .omp/agents）",
    handler: async (_args: string, ctx: any) => {
      const cwd = ctx?.cwd ?? process.cwd();
      const text = formatKnowledgeAuditReport(auditProjectKnowledge(resolveRepoRoot(cwd)));
      if (ctx?.ui?.notify) ctx.ui.notify(text, "info");
      else console.log(text);
    },
  });
}

export default function railsExtension(pi: any): void {
  if (isRecursiveExtensionReentry(pi)) return;

  const schedulers = new Map<string, DagScheduler>();
  const shownMaintenanceHints = new Map<string, string>();
  const gitRootCache = new Map<string, string>();
  const toolSurface = createToolSurfaceManager(pi);

  const resolveRepoKey = (cwd: string): string => {
    const abs = path.resolve(cwd);
    const cached = gitRootCache.get(abs);
    if (cached && existsSync(path.join(cached, ".git"))) return cached;
    const info = inspectGitRepo(abs);
    if (info.isGit) gitRootCache.set(abs, info.root);
    return info.root || abs;
  };

  const getScheduler = (cwd: string): DagScheduler => {
    const key = resolveRepoKey(cwd);
    let inst = schedulers.get(key);
    if (!inst) {
      inst = new DagScheduler();
      schedulers.set(key, inst);
    }
    return inst;
  };

  const loadSettings = (_ctx: any, cwd: string, isTrusted: boolean): RailsSettings =>
    loadRailsSettings({ cwd, isProjectTrusted: isTrusted });

  const syncSessionSurface = async (ctx: any, resetHint: boolean): Promise<void> => {
    const cwd = ctx?.cwd ?? process.cwd();
    const repoKey = resolveRepoKey(cwd);
    if (resetHint) {
      shownMaintenanceHints.delete(repoKey);
      toolSurface.resetBaseline();
    }
    const isTrusted = resolveProjectTrust(ctx, cwd);
    const settings = loadSettings(ctx, cwd, isTrusted);
    const run = getScheduler(cwd).hydrate(cwd);
    syncHostStatusUi(ctx, settings.mode, run);
    await toolSurface.apply(settings.mode, runNeedsDeliveryTools(run));
  };

  registerHarnessTools({
    pi,
    getScheduler,
    resolveRepoRoot: resolveRepoKey,
    resolveTrust: resolveProjectTrust,
    loadSettings,
  });
  registerDiagnosticCommands(pi, getScheduler, resolveRepoKey);

  pi.on("session_start", async (_ev: any, ctx: any) => {
    await syncSessionSurface(ctx, false);
  });

  pi.on("session_switch", async (_ev: any, ctx: any) => {
    await syncSessionSurface(ctx, true);
  });

  pi.on("session_branch", async (_ev: any, ctx: any) => {
    await syncSessionSurface(ctx, true);
  });

  pi.on("before_agent_start", async (ev: any, ctx: any) => {
    const cwd = ctx?.cwd ?? process.cwd();
    const isTrusted = resolveProjectTrust(ctx, cwd);
    const settings = loadSettings(ctx, cwd, isTrusted);
    const run = getScheduler(cwd).hydrate(cwd);
    const needsDelivery = runNeedsDeliveryTools(run);
    syncHostStatusUi(ctx, settings.mode, run);

    await toolSurface.apply(settings.mode, needsDelivery);
    if (settings.mode === "off") {
      const stripped = injectPlaybookOnce(ev?.systemPrompt, null);
      return stripped !== ev?.systemPrompt ? { systemPrompt: stripped } : undefined;
    }

    const repoKey = resolveRepoKey(cwd);
    let onceHint: string | null = null;
    try {
      const rawHint = summarizeKnowledgeMaintenanceHint(auditProjectKnowledgeCached(repoKey), { includeMissingAgents: false });
      if (rawHint && shownMaintenanceHints.get(repoKey) !== rawHint) {
        shownMaintenanceHints.set(repoKey, rawHint);
        onceHint = rawHint;
      }
    } catch (err) {
      void err;
    }

    const block = buildPlaybookBlock(settings.mode, run, onceHint, findProjectSpecPath(repoKey));
    const nextPrompt = injectPlaybookOnce(ev?.systemPrompt, block);
    return nextPrompt !== ev?.systemPrompt ? { systemPrompt: nextPrompt } : undefined;
  });

  pi.on("session_shutdown", async (_ev: any, ctx: any) => {
    syncHostStatusUi(ctx, "off", null);
    const waitList: Promise<void>[] = [];
    for (const scheduler of schedulers.values()) {
      const run = scheduler.getRun();
      if (run && run.status === "running") {
        try { scheduler.pauseRun(); } catch (err) { void err; }
      }
      waitList.push(scheduler.waitForIdle());
    }
    if (waitList.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(waitList),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, 1_500); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  });
}
