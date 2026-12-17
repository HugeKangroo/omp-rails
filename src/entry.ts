import { existsSync } from "node:fs";
import path from "node:path";
import { createAssistDelegationGuard, isHarnessToolCall } from "./core/assist-guard.ts";
import { runProgress } from "./core/deliverable.ts";
import { collectSensitiveGovernance, findProjectSpecPath, loadProjectDocSyncRules } from "./core/doc-governance.ts";
import {
  auditProjectKnowledge, auditProjectKnowledgeCached, formatKnowledgeAuditReport,
  summarizeKnowledgeMaintenanceHint,
} from "./core/knowledge-audit.ts";
import { normalizeRelPath, normalizeSessionId, resolveSafeTargetRealpath, safeRealpath } from "./core/paths.ts";
import { isHostReadOnlyTool, loadRailsSettings } from "./core/settings.ts";
import { extractDirectWritePaths, isUnexecutedToolResult } from "./core/tool-observation.ts";
import type { RailsSettings, RunState } from "./core/types.ts";
import { buildPlaybookBlock, DELIVERY_ONLY_TOOL_NAMES, HARNESS_TOOL_NAMES, injectPlaybookOnce } from "./host/playbook.ts";
import { budgetKey, formatReadOnlyDagSummary, questionKey, syncHostStatusUi } from "./host/status-ui.ts";
import { registerHarnessTools, type ReplyScope, type ToolBindingDeps } from "./host/tools.ts";
import { DagScheduler, runNeedsDeliveryTools } from "./runner/dag-scheduler.ts";
import { isRecursiveExtensionReentry } from "./runner/step-executor.ts";
import { probeWorkspace } from "./runner/workspace-driver.ts";
import { inspectGitRepo } from "./runner/worktree.ts";

const HARNESS_TOOL_SET = new Set<string>(HARNESS_TOOL_NAMES);

function resolveProjectTrust(ctx: any, cwd: string): boolean {
  const raw = ctx?.isProjectTrusted;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "function") { try { return raw.call(ctx, cwd) === true; } catch { return false; } }
  return false;
}

function sameToolSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return setA.size === b.length && b.every((item) => setA.has(item));
}

function guardDirectWrite(ev: any, cwd: string, repoRoot: string, trusted: boolean): { block: true; reason: string } | undefined {
  const paths = extractDirectWritePaths(ev);
  if (!paths.length) return;
  const base = safeRealpath(cwd), root = safeRealpath(repoRoot), prefix = path.resolve(cwd) + path.sep;
  const files = paths.map((file) => {
    const abs = path.resolve(base, file.startsWith(prefix) ? path.relative(cwd, file) : file);
    if (abs.startsWith(root + path.sep)) return normalizeRelPath(path.relative(root, abs));
    const parent = resolveSafeTargetRealpath(root, path.dirname(abs));
    return parent.escapesWorkspace ? "" : path.posix.join(parent.relPath, path.basename(abs));
  }).filter(Boolean);
  if (!files.length) return;
  const rules = loadProjectDocSyncRules(cwd, trusted);
  const { sensitive } = collectSensitiveGovernance(base, root, files, path.relative(root, base), rules);
  if (!sensitive.size) return;
  return {
    block: true,
    reason: `本次修改已拦截，未执行。受保护文件（${[...sensitive].join(", ")}）须用 dag_run 隔离修改，预览并经用户确认后写回。若工具折叠到 bash，可用 dag_run -j '{"goal":"...","template":"implement"}'，勿直接覆写。`,
  };
}

function createToolSurfaceManager(pi: any) {
  let prior: { cwd: string; baseline: string[]; applied: string[] } | undefined;
  return async (mode: RailsSettings["mode"], keepDeliveryTools: boolean, ctx: any) => {
    if (typeof pi?.setActiveTools !== "function" || typeof pi?.getActiveTools !== "function") return false;
    try {
      const active: string[] = pi.getActiveTools();
      const strict = mode === "strict_coordinator";
      const cwd = ctx?.cwd ?? process.cwd();
      const retained = prior && prior.cwd === cwd && sameToolSet(active, prior.applied) ? prior : undefined;
      if (strict && retained) return;
      const baseline = retained?.baseline ?? active.filter(t => !HARNESS_TOOL_SET.has(t));
      const visible = strict ? baseline.filter(t => t !== "wait" && isHostReadOnlyTool(pi, t)) : baseline;
      const whenOff = keepDeliveryTools ? DELIVERY_ONLY_TOOL_NAMES : [];
      const next = [...new Set([...visible, ...(mode === "off" ? whenOff : HARNESS_TOOL_NAMES)])];
      if (!sameToolSet(active, next)) await pi.setActiveTools(next);
      prior = strict ? { cwd, baseline, applied: [...pi.getActiveTools()] } : undefined;
    } catch {
      ctx.ui?.notify?.("工具列表同步失败，部分工具可能暂时不可用。下一轮会重试。", "warning");
    }
  };
}

function resolveSessionId(ctx: any): string | undefined {
  const sm = ctx?.sessionManager;
  const file = typeof sm?.getSessionFile === "function" ? sm.getSessionFile() : undefined;
  if (typeof file !== "string" || !file.trim()) return undefined;
  const id = typeof sm?.getSessionId === "function" ? sm.getSessionId() : undefined;
  return normalizeSessionId(typeof id === "string" ? id : undefined);
}

function registerDiagnosticCommands(deps: ToolBindingDeps): void {
  const { pi, getScheduler, resolveRepoRoot } = deps;
  const register = (name: string, description: string, runCmd: (args: string, ctx: any, cwd: string) => Promise<string> | string) => pi.registerCommand(name, {
    description,
    handler: async (args: string, ctx: any) => {
      const text = await runCmd(String(args ?? ""), ctx, ctx?.cwd ?? process.cwd());
      if (typeof pi?.sendMessage === "function") {
        try { pi.sendMessage({ customType: `omp-rails-${name}`, content: text, display: true }, { triggerTurn: false }); return; }
        catch (err) { void err; }
      }
      if (ctx?.ui?.notify) ctx.ui.notify(text, "info");
      else console.log(text);
    },
  });
  register("dag", "查看当前会话后台任务进度摘要（只读）",
    (_args, ctx, cwd) => formatReadOnlyDagSummary(getScheduler(cwd, ctx).hydrate(cwd)));
  register("audit", "执行零成本项目知识库只读体检（AGENTS.md / SPEC.md 与活文档膨胀 / 死链 / .omp/skills / .omp/agents）",
    (_args, _ctx, cwd) => formatKnowledgeAuditReport(auditProjectKnowledge(resolveRepoRoot(cwd))));
}

const INTERNAL_STATE_PATH_RE = /(?:^|[\s"'`=:/\\])(?:\.omp-rails\/(?:runs|worktrees|active-run\.json)|\.omp\/rails-workspaces)(?:$|[\s"'`:/\\;,)])/;
const NON_FS_TOOLS = new Set(["ask", "web_search", "todo", "todo_write", "wait"]);
const PATH_INSPECT_TOOLS = new Set(["read", "grep", "glob", "find", "ls", "view_file", "list_dir", "lsp", "ast_grep"]);
const PATH_FIELD_KEYS = ["path", "file_path", "dir", "cwd", "directory", "root", "paths", "files"] as const;

function collectRunIsolationRoots(run: RunState): string[] {
  const roots = new Set<string>();
  for (const dir of [run.candidateWorktree, run.workspaceCacheDir, ...run.steps.map((s) => s.worktreePath)]) {
    if (typeof dir === "string" && dir.trim()) roots.add(dir.trim());
  }
  return [...roots];
}

function extractIsolationProbeText(ev: any): string {
  const low = String(ev?.toolName ?? "").toLowerCase();
  if (NON_FS_TOOLS.has(low)) return "";
  const inp = ev?.input;
  if (PATH_INSPECT_TOOLS.has(low) && inp && typeof inp === "object" && !Array.isArray(inp)) {
    const fields = PATH_FIELD_KEYS.map((k) => (inp as Record<string, unknown>)[k]).filter((v) => v !== undefined);
    return fields.length ? JSON.stringify(fields) : "";
  }
  return typeof inp === "string" ? inp : JSON.stringify(inp ?? "");
}

function guardInternalIsolationAccess(ev: any, run: RunState | null): { block: true; reason: string } | undefined {
  if (!run || !runNeedsDeliveryTools(run)) return undefined;
  const raw = extractIsolationProbeText(ev);
  if (!raw) return undefined;
  if (!INTERNAL_STATE_PATH_RE.test(raw) && !collectRunIsolationRoots(run).some((dir) => raw.includes(dir))) return undefined;
  return {
    block: true,
    reason: "本次操作已拦截，未执行。禁止主会话直接读取插件内部运行状态或访问隔离工作区；"
      + "查看状态与差异请用 dag_control / dag_apply preview，写回必须经 dag_apply apply 取得用户确认，不可手工复制绕过。",
  };
}

function guardActiveRunWaitPoll(ev: any, scheduler: DagScheduler): { block: true; reason: string } | undefined {
  if (String(ev?.toolName ?? "").toLowerCase() !== "wait" || !scheduler.hasOwnedActiveRun()) return undefined;
  const run = scheduler.getRun(), runId = run?.runId ?? "";
  const hubIds = new Set<string>(run ? run.steps.flatMap((s) => (s.agentHubId ? [s.agentHubId] : [])) : []);
  const ids = Array.isArray(ev?.input?.ids) ? ev.input.ids : (Array.isArray(ev?.input?.jobs) ? ev.input.jobs : []);
  if (ids.length > 0 && !ids.some((id: unknown) => typeof id === "string" && (hubIds.has(id) || (Boolean(runId) && id.includes(runId))))) return undefined;
  return {
    block: true,
    reason: "本次 wait 已拦截，未执行。后台任务完成或需要用户确认时会自动唤醒主会话。若无待转达的问题或答复，简报进度后结束本轮，无需轮询。",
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

function extractAskHumanAnswers(ev: any): string[] {
  if (String(ev?.toolName ?? "").toLowerCase() !== "ask" || ev?.isError === true) return [];
  const details = ev?.details && typeof ev.details === "object" && !Array.isArray(ev.details) ? ev.details as Record<string, unknown> : undefined;
  if (!details || isUnexecutedToolResult(details) || details.timedOut === true || !Array.isArray(details.answers)) return [];
  const out: string[] = [];
  const pushClean = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const cleaned = raw.trim().replace(/^(?:Other|其他)\s*[:：]\s*/i, "").trim();
    if (cleaned) out.push(cleaned);
  };
  for (const item of details.answers) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.timedOut === true) continue;
    if (typeof rec.answer === "string") pushClean(rec.answer);
    else {
      if (Array.isArray(rec.selectedOptions)) for (const opt of rec.selectedOptions) pushClean(opt);
      pushClean(rec.customInput);
    }
  }
  return out;
}

function buildReplyScope(run: RunState | null, original: string | undefined, prev?: ReplyScope): ReplyScope | undefined {
  if (!run || !original) return undefined;
  const keep = prev && prev.runId === run.runId;
  return {
    runId: run.runId, questions: new Set(runProgress(run).waiting.map(questionKey)), budget: budgetKey(run),
    original, paused: keep ? new Set(prev.paused) : new Set(),
    ...(keep && prev.restrictionFailed ? { restrictionFailed: true } : {}),
  };
}

function createTurnTracker(pi: any) {
  let turn = 0, wakeup = 0, lastPromptAt = 0, epoch = 0, sawInput = false;
  let reply: ReplyScope | undefined;
  let prompt: { cwd: string; texts: string[] } | undefined;
  let handoff: { cwd: string; runId: string; texts: string[] } | undefined;
  const markHumanTurn = (text: unknown, cwd = process.cwd(), advanceTurn = true) => {
    if (advanceTurn) turn++;
    lastPromptAt = 0;
    handoff = undefined;
    if (prompt?.cwd !== cwd) prompt = { cwd, texts: [] };
    if (typeof text !== "string" || !text.trim()) return;
    lastPromptAt = Date.now();
    prompt.texts.push(text.trim());
    if (prompt.texts.length > 6) prompt.texts = prompt.texts.slice(-6);
  };
  pi.on("input", (ev: any, ctx: any) => {
    sawInput = true;
    reply = undefined;
    if (ev?.source !== "extension") markHumanTurn(ev?.text, ctx?.cwd);
    else lastPromptAt = 0;
  });
  const endAgent = () => {
    reply = undefined;
    sawInput = false;
    lastPromptAt = 0;
  };
  pi.on("agent_end", endAgent);
  return {
    reset() {
      epoch++;
      endAgent();
      prompt = undefined;
      handoff = undefined;
    },
    beforeAgentStart(ev: any, ctx: any, run: RunState | null) {
      if (handoff && (handoff.cwd !== ctx?.cwd || handoff.runId !== run?.runId || run.status === "completed" || run.status === "applied")) handoff = undefined;
      if (ev?.reason !== "prompt") {
        wakeup++;
        lastPromptAt = 0;
        prompt = undefined;
      } else if (!sawInput) markHumanTurn(ev?.prompt, ctx?.cwd);
      else if (reply) return;
      const original = prompt?.cwd === ctx.cwd ? prompt?.texts.at(-1) : undefined;
      reply = lastPromptAt ? buildReplyScope(run, original) : undefined;
    },
    recordAskReply(answers: readonly string[], cwd = process.cwd(), run: RunState | null = null) {
      const cleaned = answers.map((a) => a.trim()).filter(Boolean);
      if (!cleaned.length) return;
      const text = cleaned.join("\n");
      markHumanTurn(text, cwd, false);
      reply = buildReplyScope(run, text, reply);
    },
    currentReply: () => reply,
    getTurnState: () => ({ epoch, turn, lastPromptAt }),
    assistTurnKey: () => `${epoch}:${turn}:${wakeup}`,
    currentPrompts(cwd: string, params?: Record<string, unknown>, previous?: RunState | null) {
      const pending = prompt?.cwd === cwd ? prompt.texts : [];
      const count = pending.length;
      const turns = params?.briefTurns;
      if (turns !== undefined && (typeof turns !== "number" || !Number.isInteger(turns) || turns < 1)) {
        throw new Error("briefTurns 必须为正整数，省略或超出条数时使用全部待交接原话。");
      }
      const restart = previous && (previous.status === "failed" || previous.status === "cancelled");
      const texts = restart && handoff?.cwd === cwd && handoff.runId === previous.runId ? handoff.texts : pending;
      const humanPrompts = texts.slice(turns === undefined ? 0 : -turns);
      const consume = (runId?: string) => {
        pending.splice(0, count);
        if (!runId) handoff = undefined;
        else if (previous !== undefined) handoff = { cwd, runId, texts: humanPrompts };
      };
      return { humanPrompts, consume };
    },
  };
}

function createExtensionRuntimeCaches() {
  const schedulers = new Map<string, DagScheduler>();
  const shownMaintenanceHints = new Map<string, string>();
  const gitRootCache = new Map<string, string>();
  const canWriteCache = new Map<string, boolean>();
  const canWriteInDir = (cwd: string): boolean => {
    const abs = path.resolve(cwd);
    if (!canWriteCache.has(abs)) canWriteCache.set(abs, probeWorkspace(abs).canWrite);
    return canWriteCache.get(abs)!;
  };
  const resolveRepoKey = (cwd: string): string => {
    const abs = path.resolve(cwd);
    const cached = gitRootCache.get(abs);
    if (cached && existsSync(path.join(cached, ".git"))) return cached;
    const info = inspectGitRepo(abs);
    if (info.isGit) gitRootCache.set(abs, info.root);
    return info.root || abs;
  };
  const scopeKeyOf = (cwd: string, ctx?: any): string => {
    const repoKey = resolveRepoKey(cwd), sid = resolveSessionId(ctx);
    return sid ? `${repoKey}::${sid}` : repoKey;
  };
  const getScheduler = (cwd: string, ctx?: any): DagScheduler => {
    const sid = resolveSessionId(ctx), key = scopeKeyOf(cwd, ctx);
    let inst = schedulers.get(key);
    if (!inst) { inst = new DagScheduler(sid); schedulers.set(key, inst); }
    return inst;
  };
  return { schedulers, shownMaintenanceHints, canWriteInDir, resolveRepoKey, scopeKeyOf, getScheduler };
}

export default function railsExtension(pi: any): void {
  if (isRecursiveExtensionReentry(pi)) return;

  const { schedulers, shownMaintenanceHints, canWriteInDir, resolveRepoKey, scopeKeyOf, getScheduler } = createExtensionRuntimeCaches();
  const toolSurface = createToolSurfaceManager(pi);
  const turns = createTurnTracker(pi);

  const loadSettings = (ctx: any, cwd: string, isProjectTrusted = resolveProjectTrust(ctx, cwd)) => loadRailsSettings({ cwd, isProjectTrusted });

  const syncSessionSurface = async (ctx: any, resetHint: boolean) => {
    const cwd = ctx?.cwd ?? process.cwd(), repoKey = resolveRepoKey(cwd), scopeKey = scopeKeyOf(cwd, ctx);
    if (resetHint) {
      shownMaintenanceHints.delete(scopeKey);
      turns.reset();
    }
    const settings = loadSettings(ctx, cwd);
    const scheduler = getScheduler(cwd, ctx);
    const run = scheduler.hydrate(cwd);
    syncHostStatusUi(ctx, settings.mode, run);
    await toolSurface(settings.mode, runNeedsDeliveryTools(run), ctx);
    return { cwd, repoKey, scopeKey, settings, run };
  };

  const assistGuard = createAssistDelegationGuard(pi, (cwd, ctx) => runNeedsDeliveryTools(getScheduler(cwd, ctx).getRun()));
  const bindings = {
    pi, getScheduler, resolveRepoRoot: resolveRepoKey, resolveSessionId, resolveTrust: resolveProjectTrust, loadSettings,
    getTurnState: turns.getTurnState, currentPrompts: turns.currentPrompts, currentReply: turns.currentReply,
  };
  registerHarnessTools(bindings);
  registerDiagnosticCommands(bindings);

  for (const event of ["session_start", "session_switch", "session_branch"]) {
    pi.on(event, async (_ev: any, ctx: any) => { await syncSessionSurface(ctx, true); });
  }
  for (const event of ["tool_call", "tool_result"]) pi.on(event, (ev: any, ctx: any) => {
    const cwd = ctx?.cwd ?? process.cwd(), repoRoot = resolveRepoKey(cwd);
    const trusted = resolveProjectTrust(ctx, cwd);
    const settings = loadSettings(ctx, cwd, trusted);
    if (event === "tool_result") {
      const askAnswers = extractAskHumanAnswers(ev);
      if (askAnswers.length) turns.recordAskReply(askAnswers, cwd, getScheduler(cwd, ctx).getRun());
      if (settings.mode === "assist") return assistGuard.afterToolResult(turns.assistTurnKey(), ev, cwd, () => canWriteInDir(cwd), ctx, repoRoot, trusted);
      return;
    }
    if (settings.mode === "off") return undefined;
    const scheduler = getScheduler(cwd, ctx);
    const waitBlock = guardActiveRunWaitPoll(ev, scheduler);
    if (waitBlock) return waitBlock;
    const name = ev?.toolName;
    const harnessCall = Boolean(name && isHarnessToolCall(name, ev));
    if (!harnessCall) {
      const isoBlock = guardInternalIsolationAccess(ev, scheduler.getRun());
      if (isoBlock) return isoBlock;
    }
    const readOnly = !name || name === "wait" || harnessCall || isHostReadOnlyTool(pi, name);
    if (!readOnly) {
      const blocked = guardDirectWrite(ev, cwd, repoRoot, trusted);
      if (blocked) return blocked;
      if (settings.mode === "strict_coordinator") return { block: true, reason: `本次 ${name} 已拦截，未执行。严格总控模式下主会话只允许读取和调度。核查请用 read、grep 等原生只读工具，写入或外部操作交由 dag_run 执行。` };
    }
    if (settings.mode !== "assist") return;
    return assistGuard.beforeToolCall(turns.assistTurnKey(), ev, cwd, () => canWriteInDir(cwd), ctx, repoRoot, trusted);
  });

  pi.on("before_agent_start", async (ev: any, ctx: any) => {
    const { repoKey, scopeKey, settings, run } = await syncSessionSurface(ctx, false);
    turns.beforeAgentStart(ev, ctx, run);
    if (settings.mode === "off") {
      const stripped = injectPlaybookOnce(ev?.systemPrompt, null);
      return stripped !== ev?.systemPrompt ? { systemPrompt: stripped } : undefined;
    }
    let onceHint: string | null = null;
    try {
      const rawHint = summarizeKnowledgeMaintenanceHint(auditProjectKnowledgeCached(repoKey), { includeMissingAgents: false });
      if (rawHint && shownMaintenanceHints.get(scopeKey) !== rawHint) { shownMaintenanceHints.set(scopeKey, rawHint); onceHint = rawHint; }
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
