import { existsSync } from "node:fs";
import path from "node:path";
import { findProjectSpecPath, isPathSensitiveInDir } from "./core/doc-governance.ts";
import {
  auditProjectKnowledge, auditProjectKnowledgeCached, formatKnowledgeAuditReport,
  summarizeKnowledgeMaintenanceHint,
} from "./core/knowledge-audit.ts";
import { normalizeRelPath } from "./core/paths.ts";
import { isHostReadOnlyTool, loadRailsSettings } from "./core/settings.ts";
import { isUnexecutedToolResult, LOCAL_FILE_MUTATE_TOOLS } from "./core/tool-observation.ts";
import type { RailsSettings } from "./core/types.ts";
import { buildPlaybookBlock, DELIVERY_ONLY_TOOL_NAMES, HARNESS_TOOL_NAMES, injectPlaybookOnce } from "./host/playbook.ts";
import { formatReadOnlyDagSummary, syncHostStatusUi } from "./host/status-ui.ts";
import { registerHarnessTools } from "./host/tools.ts";
import { DagScheduler, runNeedsDeliveryTools } from "./runner/dag-scheduler.ts";
import { isRecursiveExtensionReentry } from "./runner/step-executor.ts";
import { inspectGitRepo } from "./runner/worktree.ts";

const HARNESS_TOOL_SET = new Set<string>(HARNESS_TOOL_NAMES);
const HARNESS_CLI_RE = /^\s*(?:dag_run|dag_control|dag_apply|project_audit)\b/;
const COORD_NUDGE_TAG = "[omp-rails coordinator]";

function appendCoordinatorNotice(content: unknown, notice: string): unknown[] | undefined {
  if (typeof content === "string") {
    return content.includes(COORD_NUDGE_TAG) ? undefined : [{ type: "text", text: content }, { type: "text", text: notice }];
  }
  if (!Array.isArray(content)) return undefined;
  const last = content.at(-1) as { text?: unknown } | undefined;
  if (typeof last?.text === "string" && last.text.includes(COORD_NUDGE_TAG)) return undefined;
  return [...content, { type: "text", text: notice }];
}

function formatAssistNudgeNotice(escalate: boolean, editedCount: number, substantiveCalls: number): string {
  const reason = editedCount >= 2 && !escalate ? `直接修改了 ${editedCount} 个本地文件` : `连续执行了 ${substantiveCalls} 次实质工具调用`;
  if (escalate) {
    return `⚠️ ${COORD_NUDGE_TAG} 再次提醒：你仍在主会话${reason}！后台 dag_run 完整继承联网搜索、浏览器、MCP 与项目技能；`
      + '请立即停止在主会话代办，立刻把剩余核验与综合派入 dag_run（不改仓库跑脚本可设 mode="action", retryable=true）。';
  }
  return `${COORD_NUDGE_TAG} 你正在主会话${reason}（无流程编排与零历史盲审，且会膨胀主上下文）；`
    + '后台步骤完整继承联网、浏览器、MCP 与技能，请优先派入 dag_run（研究/不改仓库跑脚本可用 mode="action", retryable=true）并附 acceptance。';
}

function isHarnessToolCall(toolName: string, ev: any): boolean {
  if (HARNESS_TOOL_SET.has(toolName)) return true;
  return toolName === "bash" && typeof ev?.input?.command === "string" && HARNESS_CLI_RE.test(ev.input.command);
}

function createAssistDelegationTracker(pi: any) {
  let turnKey = "", usedHarness = false, nudgeCount = 0, totalCalls = 0, substantiveCalls = 0;
  const editedPaths = new Set<string>();
  return (currentTurnKey: string, ev: any, cwd: string): { content: unknown[] } | undefined => {
    if (turnKey !== currentTurnKey) { turnKey = currentTurnKey; usedHarness = false; nudgeCount = 0; totalCalls = 0; substantiveCalls = 0; editedPaths.clear(); }
    const toolName = String(ev?.toolName ?? "");
    if (!toolName || isHarnessToolCall(toolName, ev)) { if (toolName) usedHarness = true; return undefined; }
    const details = ev?.details && typeof ev.details === "object" && !Array.isArray(ev.details) ? ev.details as Record<string, unknown> : undefined;
    if (usedHarness || ev?.isError === true || isUnexecutedToolResult(details)) return undefined;
    const low = toolName.toLowerCase();
    totalCalls += 1;
    const isMut = LOCAL_FILE_MUTATE_TOOLS.has(low);
    if (isMut) for (const p of extractDirectWritePaths(ev)) editedPaths.add(path.resolve(cwd, p));
    const isSub = isMut || !isHostReadOnlyTool(pi, toolName) || low === "web_search";
    if (isSub) substantiveCalls += 1;
    const firstHit = nudgeCount === 0 && (editedPaths.size >= 2 || substantiveCalls >= 6 || (totalCalls >= 14 && substantiveCalls >= 2));
    const escalateHit = nudgeCount >= 1 && isSub && substantiveCalls >= 12 && substantiveCalls % 6 === 0;
    if (!firstHit && !escalateHit) return undefined;
    nudgeCount += 1;
    const next = appendCoordinatorNotice(ev?.content, formatAssistNudgeNotice(escalateHit, editedPaths.size, substantiveCalls));
    return next ? { content: next } : undefined;
  };
}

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

function extractDirectWritePaths(ev: any): string[] {
  const inp = ev?.input;
  if (!inp || typeof inp !== "object") return [];
  const out = new Set<string>();
  const add = (raw: unknown): void => {
    if (typeof raw !== "string") return;
    const cleaned = raw.trim().replace(/^["']|["']$/g, "");
    if (cleaned && cleaned !== "/dev/null") out.add(cleaned);
  };
  add(inp.path);
  add(inp.file_path);
  for (const list of [inp.paths, inp.files]) if (Array.isArray(list)) for (const p of list) add(p);
  for (const blob of [inp.input, inp.patch, inp.diff]) {
    if (typeof blob !== "string") continue;
    for (const m of blob.matchAll(/^@@:(?:open|create|delete|move|rename|write)\s+(.+)$/gm)) {
      for (const seg of m[1]!.split(/\s*->\s*/)) add(seg);
    }
    for (const m of blob.matchAll(/^\*\*\*\s+(?:Update|Add|Delete|Move to)\s+File:\s+(.+)$/gm)) add(m[1]);
  }
  return [...out];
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
    reason: `受保护的规范/需求/技能文件 (${blocked.join(", ")}) 不能在主会话直接修改，必须经后台隔离流水线并预览确认（独立 Git worktree 隔离执行，保留既有未提交改动）。请改用 dag_run（bash 中可直接执行：dag_run -j '{"goal":"...","template":"implement"}'），完成后用 dag_apply -j '{"action":"preview"}' 给用户确认；切勿改用 bash 直接覆写文件。`,
  };
}

function createToolSurfaceManager(pi: any) {
  let strictBaselineTools: string[] | null = null;
  const deliverySet = new Set<string>(DELIVERY_ONLY_TOOL_NAMES);

  const apply = async (mode: RailsSettings["mode"], keepDeliveryTools: boolean): Promise<boolean> => {
    if (typeof pi?.setActiveTools !== "function" || typeof pi?.getActiveTools !== "function") return false;
    try {
      const active: string[] = Array.isArray(pi.getActiveTools()) ? pi.getActiveTools() : [];
      let next: string[];
      let clearBaseline = false;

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

export default function railsExtension(pi: any): void {
  if (isRecursiveExtensionReentry(pi)) return;

  const schedulers = new Map<string, DagScheduler>();
  const shownMaintenanceHints = new Map<string, string>();
  const gitRootCache = new Map<string, string>();
  const toolSurface = createToolSurfaceManager(pi);
  const trackAssistDelegation = createAssistDelegationTracker(pi);
  let humanTurn = 0;
  let lastHumanPromptAt = 0;
  let sessionEpoch = 0;
  const markHumanTurn = (): void => { humanTurn += 1; lastHumanPromptAt = Date.now(); };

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

  const syncSessionSurface = async (ctx: any, resetHint: boolean): Promise<void> => {
    const cwd = ctx?.cwd ?? process.cwd();
    const repoKey = resolveRepoKey(cwd);
    if (resetHint) { shownMaintenanceHints.delete(repoKey); toolSurface.resetBaseline(); sessionEpoch += 1; }
    const settings = loadSettings(ctx, cwd, resolveProjectTrust(ctx, cwd));
    const run = getScheduler(cwd).hydrate(cwd);
    syncHostStatusUi(ctx, settings.mode, run);
    await toolSurface.apply(settings.mode, runNeedsDeliveryTools(run));
  };

  registerHarnessTools({
    pi, getScheduler, resolveRepoRoot: resolveRepoKey, resolveTrust: resolveProjectTrust,
    loadSettings, getTurnState: () => ({ epoch: sessionEpoch, turn: humanTurn, lastPromptAt: lastHumanPromptAt }),
  });
  registerDiagnosticCommands(pi, getScheduler, resolveRepoKey);

  pi.on("session_start", async (_ev: any, ctx: any) => { await syncSessionSurface(ctx, false); });
  pi.on("session_switch", async (_ev: any, ctx: any) => { await syncSessionSurface(ctx, true); });
  pi.on("session_branch", async (_ev: any, ctx: any) => { await syncSessionSurface(ctx, true); });
  pi.on("input", (ev: any) => { if (ev?.source !== "extension") markHumanTurn(); });

  pi.on("tool_call", (ev: any, ctx: any) => {
    const cwd = ctx?.cwd ?? process.cwd();
    const settings = loadSettings(ctx, cwd, resolveProjectTrust(ctx, cwd));
    if (settings.mode === "off") return undefined;
    const waitBlock = guardActiveRunWaitPoll(ev, getScheduler(cwd));
    if (waitBlock) return waitBlock;
    return settings.mode === "assist" ? guardAssistSensitiveWrite(pi, ev, cwd, resolveRepoKey(cwd)) : undefined;
  });

  pi.on("tool_result", (ev: any, ctx: any) => {
    const cwd = ctx?.cwd ?? process.cwd();
    const settings = loadSettings(ctx, cwd, resolveProjectTrust(ctx, cwd));
    if (settings.mode !== "assist") return undefined;
    return trackAssistDelegation(`${sessionEpoch}:${humanTurn}`, ev, cwd);
  });

  pi.on("before_agent_start", async (ev: any, ctx: any) => {
    if (ev?.reason === "prompt") markHumanTurn();
    const cwd = ctx?.cwd ?? process.cwd();
    const settings = loadSettings(ctx, cwd, resolveProjectTrust(ctx, cwd));
    const run = getScheduler(cwd).hydrate(cwd);
    syncHostStatusUi(ctx, settings.mode, run);
    await toolSurface.apply(settings.mode, runNeedsDeliveryTools(run));
    if (settings.mode === "off") {
      const stripped = injectPlaybookOnce(ev?.systemPrompt, null);
      return stripped !== ev?.systemPrompt ? { systemPrompt: stripped } : undefined;
    }
    const repoKey = resolveRepoKey(cwd);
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
    const waitList: Promise<void>[] = [];
    for (const scheduler of schedulers.values()) {
      if (scheduler.hasOwnedActiveRun()) { try { scheduler.pauseRun(); } catch (err) { void err; } }
      waitList.push(scheduler.waitForIdle());
    }
    if (waitList.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.allSettled(waitList), new Promise<void>((resolve) => { timer = setTimeout(resolve, 1_500); })]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  });
}
