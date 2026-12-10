import path from "node:path";
import {
  auditProjectKnowledge, auditProjectKnowledgeCached, formatKnowledgeAuditReport,
  summarizeKnowledgeMaintenanceHint,
} from "./core/knowledge-audit.ts";
import { loadEnhanceSettings } from "./core/settings.ts";
import type { EnhanceSettings } from "./core/types.ts";
import { buildPlaybookBlock, HARNESS_TOOL_NAMES, injectPlaybookOnce, STRICT_COORDINATOR_ALLOWED_TOOLS } from "./host/playbook.ts";
import { formatReadOnlyDagSummary, syncHostStatusUi } from "./host/status-ui.ts";
import { registerHarnessTools } from "./host/tools.ts";
import { DagScheduler, isRunActive } from "./runner/dag-scheduler.ts";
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

async function applyToolSurfaceForMode(pi: any, mode: EnhanceSettings["mode"]): Promise<void> {
  if (typeof pi?.setActiveTools !== "function" || typeof pi?.getActiveTools !== "function") return;
  try {
    const active: string[] = Array.isArray(pi.getActiveTools()) ? pi.getActiveTools() : [];
    const harnessSet = new Set<string>(HARNESS_TOOL_NAMES);
    if (mode === "off") {
      const filtered = active.filter((t) => !harnessSet.has(t));
      if (filtered.length !== active.length) await pi.setActiveTools(filtered);
      return;
    }
    if (mode === "assist") {
      const missing = HARNESS_TOOL_NAMES.filter((t) => !active.includes(t));
      if (missing.length > 0) await pi.setActiveTools([...active, ...missing]);
      return;
    }
    if (mode === "strict_coordinator") {
      const allowed = new Set<string>(STRICT_COORDINATOR_ALLOWED_TOOLS);
      const next = [...new Set([...active.filter((t) => allowed.has(t)), ...HARNESS_TOOL_NAMES])];
      await pi.setActiveTools(next);
    }
  } catch (err) {
    void err;
  }
}

export default function enhanceExtension(pi: any): void {
  if (isRecursiveExtensionReentry(pi)) return;

  const schedulers = new Map<string, DagScheduler>();
  const shownMaintenanceHints = new Map<string, string>();
  const getScheduler = (cwd: string): DagScheduler => {
    const key = inspectGitRepo(cwd).root || path.resolve(cwd);
    let inst = schedulers.get(key);
    if (!inst) {
      inst = new DagScheduler();
      schedulers.set(key, inst);
    }
    return inst;
  };

  const loadSettings = (_ctx: any, cwd: string, isTrusted: boolean): EnhanceSettings =>
    loadEnhanceSettings({ cwd, isProjectTrusted: isTrusted });

  registerHarnessTools({
    pi,
    getScheduler,
    resolveTrust: resolveProjectTrust,
    loadSettings,
  });

  pi.registerCommand("dag", {
    description: "查看当前项目后台任务计划的只读进度摘要（日常直接自然语言对话即可）",
    handler: async (_args: string, ctx: any) => {
      const cwd = ctx?.cwd ?? process.cwd();
      const scheduler = getScheduler(cwd);
      const run = scheduler.hydrate(cwd);
      const text = formatReadOnlyDagSummary(run);
      if (ctx?.ui?.notify) ctx.ui.notify(text, "info");
      else console.log(text);
    },
  });

  pi.registerCommand("audit", {
    description: "执行零成本项目知识库只读体检（AGENTS.md / 文档死链 / .omp/skills / .omp/agents）",
    handler: async (_args: string, ctx: any) => {
      const cwd = ctx?.cwd ?? process.cwd();
      const text = formatKnowledgeAuditReport(auditProjectKnowledge(cwd));
      if (ctx?.ui?.notify) ctx.ui.notify(text, "info");
      else console.log(text);
    },
  });

  pi.on("session_start", async (_ev: any, ctx: any) => {
    const cwd = ctx?.cwd ?? process.cwd();
    const isTrusted = resolveProjectTrust(ctx, cwd);
    const settings = loadSettings(ctx, cwd, isTrusted);
    const run = getScheduler(cwd).hydrate(cwd);
    syncHostStatusUi(ctx, settings.mode, run);
    if (settings.mode === "off" && !isRunActive(run)) {
      await applyToolSurfaceForMode(pi, "off");
    } else {
      await applyToolSurfaceForMode(pi, settings.mode);
    }
  });

  pi.on("before_agent_start", async (ev: any, ctx: any) => {
    const cwd = ctx?.cwd ?? process.cwd();
    const isTrusted = resolveProjectTrust(ctx, cwd);
    const settings = loadSettings(ctx, cwd, isTrusted);
    const run = getScheduler(cwd).hydrate(cwd);
    syncHostStatusUi(ctx, settings.mode, run);

    if (settings.mode === "off" && !isRunActive(run)) {
      await applyToolSurfaceForMode(pi, "off");
      return undefined;
    }
    await applyToolSurfaceForMode(pi, settings.mode);
    const repoKey = inspectGitRepo(cwd).root || path.resolve(cwd);
    const rawHint = summarizeKnowledgeMaintenanceHint(auditProjectKnowledgeCached(repoKey), { includeMissingAgents: false });
    let onceHint: string | null = null;
    if (rawHint && shownMaintenanceHints.get(repoKey) !== rawHint) {
      shownMaintenanceHints.set(repoKey, rawHint);
      onceHint = rawHint;
    }
    const block = buildPlaybookBlock(settings.mode, run, onceHint);
    const nextPrompt = injectPlaybookOnce(ev?.systemPrompt, block);
    if (nextPrompt !== ev?.systemPrompt) {
      return { systemPrompt: nextPrompt };
    }
    return undefined;
  });

  pi.on("session_shutdown", (_ev: any, ctx: any) => {
    const cwd = ctx?.cwd ?? process.cwd();
    syncHostStatusUi(ctx, "off", null);
    const run = getScheduler(cwd).getRun();
    if (run && run.status === "running") {
      getScheduler(cwd).pauseRun();
    }
  });
}
