import { collectRecentDeliveryAnchors } from "../core/context-economy.ts";
import { MAX_CONCURRENT_LANES, MAX_CONCURRENT_PLANS } from "../core/dag-graph.ts";
import { computeInnerSubagentQuota, type PoolBudget } from "../core/resource-pool.ts";
import { countSessionActiveLanes, formatDecision, isPlanSlotOccupied, runProgress, summarizeRunWriteScope } from "../core/deliverable.ts";
import { extractContentText } from "../core/tool-observation.ts";
import { isGuidedMode, usesRailsPrompt, type RailsMode, type RunState } from "../core/types.ts";
import { formatDeliveryOutcome } from "../runner/run-store.ts";
export const PLAYBOOK_OPEN_TAG = "<omp-rails-playbook>";
export const PLAYBOOK_CLOSE_TAG = "</omp-rails-playbook>";
export const STATE_OPEN_TAG = "<omp-rails-state>";
export const STATE_CLOSE_TAG = "</omp-rails-state>";
export const DELIVERY_ONLY_TOOL_NAMES = ["dag_control", "dag_apply"] as const;
const CORE_MODEL = "## 主会话职责与边界\n"
  + "主会话负责对齐、规划拆解与交付；上下文是稀缺资源，深读、多文件分析、改文件、跑测与外部操作交由 dag_run 隔离执行"
  + "（含 .gitignore 与未提交改动，自动校验、盲审与自动写回）。";
const RAILS_MODE_GUIDE = "当前为 Rails 模式：\n"
  + '- 保留文件/图片/报告/skill:// 的 read、只读 task(agent="scout")（禁省 agent）、元工具与纯本地 Git（原生 bash）；'
  + "探路派 scout 摸清模块边界后立即拆并行 steps[]（勿在主会话逐个 read 各模块源码），其余默认走 dag_run，派完停轮。\n"
  + "- 同目标 2+ 独立模块拆并行 steps[]（共享接口写 context，汇总才挂 dependsOn，勿挤成单步）；"
  + "续补/改向用 extend/steer；无关不重叠的新任务可并开（限 3）。\n"
  + "- AGENTS.md/CLAUDE.md/SPEC.md/.omp/** 禁直写，须走 dag_run 隔离盲审（授权改规则时传 authorizedProtectedPaths）。";
const STRICT_MODE_GUIDE = "当前为严格总控模式：所有深读、命令、write、check、action 一律交由 dag_run 隔离执行（含 2+ 独立模块时一次拆并行 steps[]，勿挤成单步；普通改动默认自动写回）。";
const ALIGN_AND_REPORT_GUIDE = "## 对齐与自明沟通\n"
  + "- 仓内事实先查；开放选型背景少先查成熟先例再按约束取舍（无契合走第一性原理）；清晰任务直派，有歧义/取舍/高风险先复述理解的目标、计划、验收标准与事前验尸风险。\n"
  + "- 表达守自明性（说清楚不压缩、不限篇幅），直说 `git worktree`/分支/提交/`diff`/`.gitignore`/真实路径（禁硬造代称），仅隐去插件私有标识符（运行中引 `agent://<id>`）；"
  + "调 ask 前正文交代阶段、已查事实与取舍（禁零铺垫甩表单），选项写清后果与唯一推荐理由，纯知会与待拍板分开。\n"
  + "- 交付交代「已生效成果 / 验证证据 / 默认假设与待目检项」（改规则文档开头逐项说明）；未完只报进展等唤醒。";
interface HostPromptPatchRule { id: string; pattern: RegExp; replace: (mode: "rails" | "strict_coordinator") => string; }
const HOST_PROMPT_PATCH_RULES: readonly HostPromptPatchRule[] = [
  {
    id: "tone",
    pattern: /^# Tone\n[\s\S]*?(?=\n\n(?:# |⁂ )|\n(?:# |⁂ )|$(?![\s\S]))/m,
    replace: () => "# Tone\n"
      + "- Plain, self-evident language: clear, complete sentences without filler, cheerleading, or cryptic fragments.\n"
      + "- Self-evident communication: hide ONLY plugin-private identifiers (e.g. dag_run, dag_control, dag_apply, rigor, ActorCell, unconfirmed_action); "
      + "name standard engineering & Git facts directly as-is (git worktree, branch, commit, diff, patch, .gitignore, symlink, exact paths, CLI commands, HTTP codes) — "
      + "NEVER invent euphemisms or awkwardly translate standard technical terms.\n"
      + "- Narrative continuity: every question or confirmation must state (1) current stage & verified facts, (2) why input is needed & whether any external mutation ran, "
      + "and (3) concrete action + direct consequence per option (with 1 recommended choice + reason); separate pure notices from decisions.",
  },
  {
    id: "specialized_dir_read",
    pattern: /^- File\/directory reads: `read` \(directory lists entries\)\.$/m,
    replace: (mode) => (mode === "strict_coordinator"
      ? "- Known concrete files: `read` (repo exploration & deep analysis → `dag_run`)."
      : '- Known concrete files/images/local://|agent://|skill://|rule://: `read` (directory listing, repo search & web/URL fetch → read-only `task(agent="scout")` or `dag_run`; '
        + 'main-session `bash` is local `git` only — shell commands & JS `eval` `browser.*` run in `dag_run`).'),
  },
  {
    id: "separate_checkouts",
    pattern: /^# Separate checkouts\n[\s\S]*?(?=\n\n(?:# |⁂ )|\n(?:# |⁂ )|$(?![\s\S]))/m,
    replace: () => "# Separate checkouts\nManaged automatically by `dag_run` (do NOT run `ovnfs` CLI manually in the main session).",
  },
  {
    id: "delegation",
    pattern: /^# Delegation\n[\s\S]*?(?=\n\n(?:# |⁂ )|\n(?:# |⁂ )|$(?![\s\S]))/m,
    replace: (mode) => (mode === "strict_coordinator"
      ? "# Delegation\n- Route exploration, verification, edits, and external ops through `dag_run` "
        + "(split 2+ independent tracks into parallel `steps[]`). Brief and end turn for automatic wakeup."
      : "# Delegation\n"
        + '- Main-session `task` is restricted to explicit read-only agents (e.g. `agent: "scout"`, `"security-reviewer"`, or project read-only `.omp/agents/*.md`) inside `tasks[]` — '
        + "NEVER omit `agent` or use `task` for edits/checks. Once `scout` maps module boundaries, IMMEDIATELY dispatch parallel `dag_run` `steps[]` per module "
        + "(NEVER `read` all source files in the main session to pre-diagnose bugs — isolated workers inspect & fix their own module files; never pair `scout` + `dag_run`).\n"
        + "- Three-way parallel & resource dispatch (by task complexity, directory/file boundaries, and true dependencies): "
        + "(1) same-goal independent write scopes, heterogeneous tracks, or modes -> ONE `dag_run` with parallel `steps[]` "
        + "(inline shared API/type contracts in `context` or add a fast contract step; "
        + "minimize critical-path latency using live `N` outer lanes & inner `M`; `dependsOn` ONLY on synthesis/verify); "
        + "(2) same-goal continuation, repair, or edits overlapping an active plan's write scope -> `dag_control(action=\"extend\"|\"steer\", runId?)`; "
        + `(3) unrelated task while another plan runs -> check \`<omp-rails-state>\` slots (max ${MAX_CONCURRENT_PLANS} plans sharing adaptive fair-share lanes) & write scopes: `
        + "if a slot is free and write files do not overlap, launch a separate `dag_run` (pass `maxConcurrency: 1|2` for heavy builds/tests; "
        + "never merge multi-module steps into 1 giant step just because lanes are busy; pass explicit `runId` to `dag_control`/`dag_apply` when 2+ plans coexist).\n"
        + '- Pure event-driven dispatch: after launching `task(scout)` or `dag_run`, brief concisely and end your turn immediately for automatic wakeup '
        + '(cancel via `dag_control(action="cancel")`; never poll status or kill via `proc://.../kill`).'),
  },
  {
    id: "workflow",
    pattern: /^⁂ Workflow\n[\s\S]*?(?=\n\n⁂ |\n⁂ |$(?![\s\S]))/m,
    replace: () => "⁂ Workflow\n"
      + "Execution, file edits, checks, and cleanup run inside isolated `dag_run` steps (auto-verified, blind-reviewed, and auto-applied with 1-click undo; "
      + "workers inherit full OMP engineering & verify workflows). Main session explores via `scout`/`read`, aligns when needed, dispatches `dag_run`, and reports outcomes.",
  },
  {
    id: "critical_main",
    pattern: /^⁂ Critical\n<critical>[\s\S]*?<\/critical>/m,
    replace: () => "⁂ Critical\n<critical>\n"
      + "- Route all file edits, tests, scripts, and non-Git commands to `dag_run` "
      + '(only pure local `git` runs in main-session `bash`; known files use `read`, repo search uses `task(agent="scout")`).\n'
      + "- Discover repo facts via `scout`/`read` first (NEVER ask the user for facts tools can find); "
      + "when local context is sparse on open architecture, algorithm, UX, or SDK choices, survey mature prior art & known pitfalls first "
      + "(via read-only `task(agent=\"scout\")` for quick lookups, or `dag_run` `investigate`/`swarm_explore` for multi-source research — never crawl remote URLs in the main session) "
      + "and filter through project constraints (use first principles when no prior art fits); "
      + "dispatch clear reversible tasks directly, and align concisely with a recommendation first only on genuine ambiguity, multi-path trade-offs, or irreversible/protected risks.\n</critical>",
  },
  {
    id: "critical_context",
    pattern: /<critical>\n- Each response MUST advance the task;[\s\S]*?<\/critical>/,
    replace: () => "<critical>\n"
      + "- Async `scout` / `dag_run`: brief and end turn immediately for automatic wakeup — never poll or yield premature conclusions while runs are active.\n"
      + "- When `dag_run` handles changes/checks, report its verified outcomes, evidence, and unverified boundaries directly without re-running identical checks in the main session.\n</critical>",
  },
];
export const HOST_PROMPT_ANCHOR_IDS = HOST_PROMPT_PATCH_RULES.map((r) => r.id);
const toRunList = (raw: RunState | readonly RunState[] | null): RunState[] => Array.isArray(raw) ? [...raw] : (raw ? [raw as RunState] : []);
const promptStringParts = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.filter((p): p is string => typeof p === "string") : (typeof raw === "string" ? [raw] : []);
export function inspectHostPromptAnchors(existingSystemPrompt: unknown): { matched: string[]; missing: string[] } {
  const parts = promptStringParts(existingSystemPrompt), matched: string[] = [], missing: string[] = [];
  for (const rule of HOST_PROMPT_PATCH_RULES) (parts.some((p) => rule.pattern.test(p)) ? matched : missing).push(rule.id);
  return { matched, missing };
}
export function detectHostPromptAnchorDrift(existingSystemPrompt: unknown): string[] {
  const parts = promptStringParts(existingSystemPrompt), joined = parts.join("\n");
  if (!joined.includes("# Engineering") && !joined.includes("⁂ Runtime")) return [];
  return inspectHostPromptAnchors(parts).missing.filter((id) => id !== "separate_checkouts" || joined.includes("# Separate checkouts"));
}
function patchNativePartForRails(text: string, mode: "rails" | "strict_coordinator"): string {
  let out = text;
  for (const rule of HOST_PROMPT_PATCH_RULES) if (rule.pattern.test(out)) out = out.replace(rule.pattern, () => rule.replace(mode));
  return out;
}
function formatRecentDeliveriesBlock(runs: readonly RunState[]): string | null {
  const seen = new Set<string>();
  const anchors = runs.flatMap((r) => collectRecentDeliveryAnchors(r)).filter((a) => {
    const k = `${a.runId ?? ""}::${a.goal}`;
    return seen.has(k) ? false : (seen.add(k), true);
  }).slice(-4);
  if (!anchors.length) return null;
  const rows = anchors.map((a) => `- [${a.status === "applied" ? `已写回${a.appliedCount ? ` ${a.appliedCount} 文件` : ""}` : "已完成"}] ${a.goal}：${a.summary}${a.reportDir ? ` · 报告目录 ${a.reportDir}` : ""}`);
  return `近期已完成交付索引（跨话题勿自动继承，按需 read 报告或用 briefTurns 切开）：\n${rows.join("\n")}`;
}
function formatRunPhaseGuide(run: RunState, deferBatch = false): string | null {
  const { waiting, due } = runProgress(run);
  if (run.status === "waiting_decision" || (waiting.length > 0 && (!deferBatch || due.length > 0))) {
    return "当前阶段规程（待拍板）：用完整叙事交代「已做到哪、查明了什么、是否已发出外部请求、各选项具体后果与推荐理由」，"
      + "勿重复问已问过的问题。须等用户回复后才调 dag_control(action=\"answer\", decisionAction=...)（唤醒回合不可自答）；"
      + "confirmed_done 直接标完成不重跑，retry_once 重执行一次，keep_paused 保持暂停，cancel_run 取消（无二次弹窗，勿再弹 ask 重复确认）。";
  }
  if (run.status === "running" || run.status === "verifying") {
    return "当前阶段规程（运行中）：简报进展并立即结束本轮等待自动唤醒，勿轮询 dag_control(status) 或用 proc://.../kill 中止步骤；"
      + '后台未完切勿拿主会话粗读提前下最终结论；改需求用 dag_control(action="steer")（排队用 deliverAs="followUp"），已无需继续欲放弃时调 cancel（禁调 steer 催停），追加下游用 extend。';
  }
  if (run.status === "ready_to_apply") {
    if (run.autoApplyHoldKind === "conflict") {
      return "当前阶段规程（基线冲突自愈）：目标文件发生并发冲突或新基线复验未过，直接调 apply 亦无法写回，严禁向用户索要写回确认；"
        + "先用 dag_apply(action=\"preview\") 与 read 对比当前工作区原件，兼容则调 discard 后派新 dag_run 基于最新文件合入自动落盘，仅真业务矛盾才带两边具体差异问用户。";
    }
    return "当前阶段规程（待确认写回）：先调 dag_apply(action=\"preview\") 核对差异与未核验项；"
      + "在正文用言简意赅、逻辑清晰的人话交代改动要点及为何需确认（可直说 git worktree/diff/.gitignore 等通用概念，勿露插件私有标识符；"
      + "纯知会备注与待确认事项分开），汇报后直接结束本轮等待用户回复确认写回（勿先调 ask 造成双重确认）；"
      + "返回 rejected_by_user 时立即停轮告知用户，严禁重试或手动复制绕过。";
  }
  if (run.status === "paused" || run.status === "failed" || run.status === "apply_failed") {
    const intr = run.status === "paused" && run.interrupted ? "（上次因会话退出中断，可直接调 dag_control(action=\"resume\") 继续）" : "";
    const nextHint = run.status === "failed"
      ? "若系陌生外部依赖/方案卡点，先查一手文档或成熟先例（派 scout 或后台核查）核实根因再 resume/extend，勿盲目原样重试（重试仅传 stepId 调 resume 保留已通过成果）。"
      : "已完成步骤与断点均已保留，调 dag_control(action=\"resume\") 可从断点接续；写回中断须先核对磁盘或撤回，勿重复写回。";
    return `当前阶段规程（已暂停/失败）：如实说明未完成项、原因或磁盘影响，切勿汇报已完成。${intr}${nextHint}`;
  }
  return null;
}
export function formatActiveRunAnchor(run: RunState | null, deferBatch = false): string | null {
  if (!run || run.status === "applied" || run.status === "cancelled" || run.status === "completed") return null;
  const { summary, waiting, due } = runProgress(run);
  const prefix = `后台步骤 ${summary}。\n`;
  if (waiting.length) {
    if (deferBatch && due.length === 0) return `${prefix}共 ${waiting.length} 个暂缓问题，等并行步骤完成或用户自然交互时合并询问（本轮暂不提前打断）。`;
    const when = due.length ? `本次先问 ${due.length} 个` : "等自然交互或收尾时合并询问";
    const items = (due.length ? due : waiting).map(formatDecision).join("；");
    return `${prefix}共 ${waiting.length} 个问题，${when}。\n${items}。按对应 stepId 分别调用 dag_control(action="answer", stepId=..., answer=...)。`;
  }
  return prefix + formatDeliveryOutcome(run);
}
export const isWakeupPromptText = (text: unknown): boolean =>
  typeof text === "string" && (text.includes("<system-notice>") || text.includes("<agent-notification>"));
export function isWakeupTailMessage(messages: unknown): boolean {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  const last = messages[messages.length - 1] as { role?: unknown; content?: unknown } | undefined;
  return Boolean(last && (last.role === "custom" || isWakeupPromptText(extractContentText(last.content))));
}
export function buildStaticPlaybookBlock(
  mode: RailsMode, specPath?: string | null, capacity?: { maxOuterLanes: number; totalSubagentPool: number } | null,
  extra?: { flows?: ReadonlyArray<{ name: string; description: string }>; distinctBrain?: boolean },
): string | null {
  if (!usesRailsPrompt(mode)) return null;
  const specLine = specPath ? `\n\n项目需求真源：${specPath}（后台自动核对；未拍板分叉先对齐或标 [待确认]，禁擅自脑补硬规则）。` : "";
  const capLine = capacity
    ? `\n并发池基线：单计划最多 N=${capacity.maxOuterLanes} 路步骤并行、总子代理池 P=${capacity.totalSubagentPool}（单步内层上限 M1=${computeInnerSubagentQuota(capacity, 1)}）；2+ 独立模块/写集须一次拆并行 steps[]（勿把多模块挤成单步）。`
    : "";
  const flowLine = extra?.flows?.length
    ? `\n项目声明式流程（dag_run 传 flow="<name>" 复用）：${extra.flows.map((f) => `${f.name}（${f.description.slice(0, 60)}）`).join("；")}。`
    : "";
  const brainLine = extra?.distinctBrain
    ? "\n独立规划已启用：模块边界已知时直接传并行 steps[]；边界未知需先进仓深探再拆解时可仅传 goal（传 replan=false 跳过自动重规划）。"
    : "";
  const head = `${PLAYBOOK_OPEN_TAG}\n${CORE_MODEL}\n${mode === "strict_coordinator" ? STRICT_MODE_GUIDE : RAILS_MODE_GUIDE}\n\n${ALIGN_AND_REPORT_GUIDE}`;
  return `${head}${specLine}${capLine}${flowLine}${brainLine}\n${PLAYBOOK_CLOSE_TAG}`;
}
function formatVisibleRunsState(runs: readonly RunState[], deferBatch: boolean, poolBudget?: PoolBudget): string[] {
  const visible = runs.filter((r) => !["applied", "cancelled", "completed"].includes(r.status));
  if (!visible.length) return [];
  const occupied = runs.filter(isPlanSlotOccupied).length, lanes = countSessionActiveLanes(runs);
  const maxLanes = poolBudget?.maxOuterLanes ?? MAX_CONCURRENT_LANES;
  const innerTag = poolBudget ? ` · 单步内层并发 M=${computeInnerSubagentQuota(poolBudget, Math.max(1, lanes))}` : "";
  const capLine = `后台并发水位：计划槽位 ${occupied}/${MAX_CONCURRENT_PLANS} · 活跃车道 ${lanes}/${maxLanes}${innerTag}`;
  if (visible.length === 1) {
    const only = visible[0]!, anchor = formatActiveRunAnchor(only, deferBatch);
    if (!anchor) return [];
    const guide = formatRunPhaseGuide(only, deferBatch);
    const head = `当前状态（${capLine} · ${summarizeRunWriteScope(only)}）：${anchor}`;
    return [guide ? `${head}\n${guide}` : head];
  }
  const rows = visible.map((r) => {
    const anchor = formatActiveRunAnchor(r, deferBatch) ?? r.status;
    return `- [${r.runId}] 目标「${r.goal.slice(0, 48)}」（${r.status} · ${summarizeRunWriteScope(r)}）：${anchor.replace(/\n/g, " ")}`;
  });
  const guides = [...new Set(visible.map((r) => formatRunPhaseGuide(r, deferBatch)).filter((g): g is string => Boolean(g)))];
  return [
    `${capLine}；多计划并存时调用 dag_control / dag_apply 须显式传目标 runId；先完成某个计划时只汇报该计划成果，勿误报其他在跑计划已收工。\n${rows.join("\n")}`,
    ...guides,
  ];
}
export function buildDynamicRunStateBlock(
  mode: RailsMode, runOrRuns: RunState | readonly RunState[] | null, maintenanceHint?: string | null,
  directReason?: string | null, deferBatch = false, poolBudget?: PoolBudget,
): string | null {
  if (mode === "off") return null;
  if (isGuidedMode(mode) && directReason) {
    return `${STATE_OPEN_TAG}\n当前会话已回退为原生执行模式（${directReason}）：普通文件、脚本、搜索与自测请直接使用原生工具处理并验证，无需走 dag_run；`
      + `受保护文件（AGENTS.md/CLAUDE.md/SPEC.md/.omp/**）仍禁止直写，须经 dag_run 隔离复核（新开会话后自动恢复隔离执行）。\n${STATE_CLOSE_TAG}`;
  }
  const runs = toRunList(runOrRuns);
  const sections: string[] = [];
  const recentBlock = formatRecentDeliveriesBlock(runs);
  if (recentBlock) sections.push(recentBlock);
  sections.push(...formatVisibleRunsState(runs, deferBatch, poolBudget));
  if (maintenanceHint) {
    sections.push(
      `项目知识库轻提醒（一次性）：检测到 ${maintenanceHint}；仅在自然合适的时机（绝不打断当前主诉求），`
      + "顺口询问用户是否需要整理（优先脚本与单一真源文档，触及 AGENTS.md/CLAUDE.md/.omp 须经 dag_run 隔离复核）。",
    );
  }
  return sections.length ? `${STATE_OPEN_TAG}\n${sections.join("\n\n")}\n${STATE_CLOSE_TAG}` : null;
}
export function buildPlaybookBlock(mode: RailsMode, run: RunState | null, maintenanceHint?: string | null, specPath?: string | null, directReason?: string | null): string | null {
  if (mode === "off") return null;
  return [buildStaticPlaybookBlock(mode, specPath), buildDynamicRunStateBlock(mode, run, maintenanceHint, directReason)].filter(Boolean).join("\n\n") || null;
}
const PLAYBOOK_BLOCK_RE = /<omp-rails-playbook>[\s\S]*?<\/omp-rails-playbook>\s*/g;
export function injectPlaybookOnce(existingSystemPrompt: unknown, block: string | null): unknown {
  const array = Array.isArray(existingSystemPrompt), parts = array ? existingSystemPrompt : [existingSystemPrompt];
  const cleaned = parts.flatMap(part => {
    if (typeof part !== "string" || !part.includes(PLAYBOOK_OPEN_TAG)) return [part];
    const text = part.replace(PLAYBOOK_BLOCK_RE, "").trimEnd();
    return text ? [text] : [];
  });
  if (block) cleaned.push(block);
  if (parts.length === cleaned.length && cleaned.every((value, i) => parts[i] === value)) return existingSystemPrompt;
  return array ? cleaned : cleaned.filter(value => typeof value === "string" && value.trim()).join("\n\n");
}
export function reconcileHostSystemPrompt(existingSystemPrompt: unknown, mode: RailsMode, block: string | null): unknown {
  if (!usesRailsPrompt(mode)) return injectPlaybookOnce(existingSystemPrompt, null);
  const railsMode = mode === "strict_coordinator" ? "strict_coordinator" : "rails";
  const array = Array.isArray(existingSystemPrompt), parts = array ? existingSystemPrompt : [existingSystemPrompt];
  const reconciled = parts.map((part) => (typeof part === "string" && !part.includes(PLAYBOOK_OPEN_TAG) ? patchNativePartForRails(part, railsMode) : part));
  const unchanged = reconciled.length === parts.length && reconciled.every((value, i) => parts[i] === value);
  return injectPlaybookOnce(unchanged ? existingSystemPrompt : (array ? reconciled : reconciled[0]), block);
}
