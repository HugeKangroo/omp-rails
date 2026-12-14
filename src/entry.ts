import { existsSync } from "node:fs";
import path from "node:path";
import { createAssistDelegationGuard, extractDirectWritePaths } from "./core/assist-guard.ts";
import { findProjectSpecPath, isPathSensitiveInDir } from "./core/doc-governance.ts";
import {
  auditProjectKnowledge, auditProjectKnowledgeCached, formatKnowledgeAuditReport,
  summarizeKnowledgeMaintenanceHint,
} from "./core/knowledge-audit.ts";
import { normalizeRelPath } from "./core/paths.ts";
import { isHostReadOnlyTool, loadRailsSettings } from "./core/settings.ts";
import type { RailsSettings } from "./core/types.ts";
import { buildPlaybookBlock, DELIVERY_ONLY_TOOL_NAMES, HARNESS_TOOL_NAMES, injectPlaybookOnce } from "./host/playbook.ts";
import { formatReadOnlyDagSummary, syncHostStatusUi } from "./host/status-ui.ts";
import { registerHarnessTools } from "./host/tools.ts";
import { DagScheduler, runNeedsDeliveryTools } from "./runner/dag-scheduler.ts";
import { isRecursiveExtensionReentry } from "./runner/step-executor.ts";
import { probeWorkspace } from "./runner/workspace-driver.ts";
import { inspectGitRepo } from "./runner/worktree.ts";

const HARNESS_TOOL_SET = new Set<string>(HARNESS_TOOL_NAMES);

function resolveProjectTrust(ctx: any, cwd: string): boolean {
  const raw = ctx?.isProjectTrusted;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "function") { try { return Boolean(raw(cwd)); } catch { return false; } }
  return false;
}

function sameToolSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return setA.size === b.length && b.every((item) => setA.has(item));
}

function guardAssistSensitiveWrite(pi: any, ev: any, cwd: string, repoRoot: string): { block: true; reason: string } | undefined {
  const toolName = String(ev?.toolName ?? "");
  if (!toolName || HARNESS_TOOL_SET.has(toolName) || isHostReadOnlyTool(pi, toolName)) return undefined;
  const blocked: string[] = [];
  for (const rawPath of extractDirectWritePaths(ev)) {
    const abs = path.resolve(cwd, rawPath);
    const rel = normalizeRelPath(path.relative(repoRoot, abs));
    if (!rel || rel === "." || rel === ".." || rel.startsWith("../")) continue;
    const subRel = normalizeRelPath(path.relative(cwd, abs));
    const hit = isPathSensitiveInDir(repoRoot, rel)
      || (cwd !== repoRoot && Boolean(subRel) && !subRel.startsWith("../") && isPathSensitiveInDir(cwd, subRel));
    if (hit) blocked.push(rel);
  }
  if (blocked.length === 0) return undefined;
  return {
    block: true,
    reason: `受保护的规范/需求/技能文件 (${blocked.join(", ")}) 不能在主会话直接修改，请改用 dag_run 隔离校验后交付（bash 中可直接执行：dag_run -j '{"goal":"...","template":"implement"}'）；切勿改用 bash 直接覆写文件。`,
  };
}

function createToolSurfaceManager(pi: any) {
  let strictBaselineTools: string[] | null = null;
  const deliverySet = new Set<string>(DELIVERY_ONLY_TOOL_NAMES);
  const apply = async (mode: RailsSettings["mode"], keepDeliveryTools: boolean): Promise<boolean> => {
    if (typeof pi?.setActiveTools !== "function" || typeof pi?.getActiveTools !== "function") return false;
    try {
      const active: string[] = Array.isArray(pi.getActiveTools()) ? pi.getActiveTools() : [];
      let next: string[], clearBaseline = false;
      if (mode === "strict_coordinator") {
        if (strictBaselineTools === null) strictBaselineTools = active.filter((t) => !HARNESS_TOOL_SET.has(t));
        next = [...new Set([...active.filter((t) => !HARNESS_TOOL_SET.has(t) && t !== "wait" && isHostReadOnlyTool(pi, t)), ...HARNESS_TOOL_NAMES])];
      } else {
        const baseNative = strictBaselineTools !== null
          ? [...new Set([...strictBaselineTools, ...active.filter((t) => !HARNESS_TOOL_SET.has(t))])]
          : active.filter((t) => !HARNESS_TOOL_SET.has(t));
        clearBaseline = true;
        next = mode === "off"
          ? (keepDeliveryTools ? [...new Set([...baseNative, ...DELIVERY_ONLY_TOOL_NAMES])] : baseNative.filter((t) => !deliverySet.has(t)))
          : [...new Set([...baseNative, ...HARNESS_TOOL_NAMES])];
      }
      if (sameToolSet(active, next)) { if (clearBaseline) strictBaselineTools = null; return false; }
      await pi.setActiveTools(next);
      if (clearBaseline) strictBaselineTools = null;
      return true;
    } catch (err) { void err; return false; }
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

function guardActiveRunWaitPoll(ev: any, scheduler: DagScheduler): { block: true; reason: string } | undefined {
  if (String(ev?.toolName ?? "").toLowerCase() !== "wait" || !scheduler.hasOwnedActiveRun()) return undefined;
  const run = scheduler.getRun(), runId = run?.runId ?? "";
  const hubIds = new Set<string>(run ? run.steps.flatMap((s) => (s.agentHubId ? [s.agentHubId] : [])) : []);
  const ids = Array.isArray(ev?.input?.ids) ? ev.input.ids : (Array.isArray(ev?.input?.jobs) ? ev.input.jobs : []);
  if (ids.length > 0 && !ids.some((id: unknown) => typeof id === "string" && (hubIds.has(id) || (Boolean(runId) && id.includes(runId))))) return undefined;
  return {
    block: true,
    reason: "后台任务由 omp-rails 托管并会在完成或需要拍板时自动唤醒，禁止调用 wait 阻塞轮询；请用 1–2 句人话告知用户进展并立即结束本轮。",
  };
}

async function shutdownSchedulers(schedulers: Iterable<DagScheduler>): Promise<void> {
  const waitList: Promise<void>[] = [];
  for (const scheduler of schedulers) {
    if (scheduler.hasOwnedActiveRun()) { try { scheduler.pauseRun(); } catch (err) { void err; } }
    waitList.push(scheduler.waitForIdle());
  }
  if (waitList.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { await Promise.race([Promise.allSettled(waitList), new Promise<void>((resolve) => { timer = setTimeout(resolve, 1_500); })]); }
  finally { if (timer) clearTimeout(timer); }
}

export default function railsExtension(pi: any): void {
  if (isRecursiveExtensionReentry(pi)) return;

  const schedulers = new Map<string, DagScheduler>();
  const shownMaintenanceHints = new Map<string, string>();
  const gitRootCache = new Map<string, string>();
  const toolSurface = createToolSurfaceManager(pi);
  const assistGuard = createAssistDelegationGuard(pi);
  const canWriteCache = new Map<string, boolean>();
  const canWriteInDir = (cwd: string): boolean => {
    const abs = path.resolve(cwd);
    const hit = canWriteCache.get(abs);
    if (hit !== undefined) return hit;
    const ok = probeWorkspace(abs).canWrite;
    canWriteCache.set(abs, ok);
    return ok;
  };
  let humanTurn = 0, wakeupTurn = 0, lastHumanPromptAt = 0, sessionEpoch = 0;
  const recentHumanPrompts: string[] = [];
  const markHumanTurn = (text?: unknown): void => {
    humanTurn += 1; lastHumanPromptAt = Date.now();
    const cleaned = typeof text === "string" ? text.trim() : "";
    if (cleaned && recentHumanPrompts.at(-1) !== cleaned) {
      recentHumanPrompts.push(cleaned);
      if (recentHumanPrompts.length > 6) recentHumanPrompts.shift();
    }
  };
  const assistTurnKey = (): string => `${sessionEpoch}:${humanTurn}:${wakeupTurn}`;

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
    if (!inst) { inst = new DagScheduler(); schedulers.set(key, inst); }
    return inst;
  };

  const loadSettings = (_ctx: any, cwd: string, isTrusted: boolean): RailsSettings =>
    loadRailsSettings({ cwd, isProjectTrusted: isTrusted });

  const syncSessionSurface = async (ctx: any, resetHint: boolean) => {
    const cwd = ctx?.cwd ?? process.cwd(), repoKey = resolveRepoKey(cwd);
    if (resetHint) { shownMaintenanceHints.delete(repoKey); toolSurface.resetBaseline(); sessionEpoch += 1; recentHumanPrompts.length = 0; }
    const settings = loadSettings(ctx, cwd, resolveProjectTrust(ctx, cwd));
    const run = getScheduler(cwd).hydrate(cwd);
    syncHostStatusUi(ctx, settings.mode, run);
    await toolSurface.apply(settings.mode, runNeedsDeliveryTools(run));
    return { cwd, repoKey, settings, run };
  };

  registerHarnessTools({
    pi, getScheduler, resolveRepoRoot: resolveRepoKey, resolveTrust: resolveProjectTrust,
    loadSettings, getTurnState: () => ({ epoch: sessionEpoch, turn: humanTurn, lastPromptAt: lastHumanPromptAt }),
    consumeHumanPrompts: () => recentHumanPrompts.splice(0),
  });
  registerDiagnosticCommands(pi, getScheduler, resolveRepoKey);

  pi.on("session_start", async (_ev: any, ctx: any) => { await syncSessionSurface(ctx, false); });
  pi.on("session_switch", async (_ev: any, ctx: any) => { await syncSessionSurface(ctx, true); });
  pi.on("session_branch", async (_ev: any, ctx: any) => { await syncSessionSurface(ctx, true); });
  pi.on("input", (ev: any) => { if (ev?.source !== "extension") markHumanTurn(ev?.text); });

  pi.on("tool_call", (ev: any, ctx: any) => {
    const cwd = ctx?.cwd ?? process.cwd();
    const settings = loadSettings(ctx, cwd, resolveProjectTrust(ctx, cwd));
    if (settings.mode === "off") return undefined;
    const waitBlock = guardActiveRunWaitPoll(ev, getScheduler(cwd));
    if (waitBlock) return waitBlock;
    if (settings.mode !== "assist") return undefined;
    const sensBlock = guardAssistSensitiveWrite(pi, ev, cwd, resolveRepoKey(cwd));
    if (sensBlock) return sensBlock;
    return assistGuard.beforeToolCall(assistTurnKey(), ev, cwd, () => canWriteInDir(cwd));
  });

  pi.on("tool_result", (ev: any, ctx: any) => {
    const cwd = ctx?.cwd ?? process.cwd();
    const settings = loadSettings(ctx, cwd, resolveProjectTrust(ctx, cwd));
    if (settings.mode !== "assist") return undefined;
    return assistGuard.afterToolResult(assistTurnKey(), ev, cwd, () => canWriteInDir(cwd));
  });

  pi.on("before_agent_start", async (ev: any, ctx: any) => {
    if (ev?.reason === "prompt") markHumanTurn(ev?.prompt); else wakeupTurn += 1;
    const { repoKey, settings, run } = await syncSessionSurface(ctx, false);
    if (settings.mode === "off") {
      const stripped = injectPlaybookOnce(ev?.systemPrompt, null);
      return stripped !== ev?.systemPrompt ? { systemPrompt: stripped } : undefined;
    }
    let onceHint: string | null = null;
    try {
      const rawHint = summarizeKnowledgeMaintenanceHint(auditProjectKnowledgeCached(repoKey), { includeMissingAgents: false });
      if (rawHint && shownMaintenanceHints.get(repoKey) !== rawHint) { shownMaintenanceHints.set(repoKey, rawHint); onceHint = rawHint; }
    } catch (err) { void err; }
    const block = buildPlaybookBlock(settings.mode, run, onceHint, findProjectSpecPath(repoKey));
    const nextPrompt = injectPlaybookOnce(ev?.systemPrompt, block);
    return nextPrompt !== ev?.systemPrompt ? { systemPrompt: nextPrompt } : undefined;
  });

  pi.on("session_shutdown", async (_ev: any, ctx: any) => {
    syncHostStatusUi(ctx, "off", null);
    await shutdownSchedulers(schedulers.values());
  });
}
