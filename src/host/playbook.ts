import { collectRecentDeliveryAnchors } from "../core/context-economy.ts";
import { formatDecision, runProgress } from "../core/deliverable.ts";
import { extractContentText } from "../core/tool-observation.ts";
import { isGuidedMode, usesRailsPrompt, type RailsMode, type RunState } from "../core/types.ts";
import { formatDeliveryOutcome } from "../runner/run-store.ts";

export const PLAYBOOK_OPEN_TAG = "<omp-rails-playbook>";
export const PLAYBOOK_CLOSE_TAG = "</omp-rails-playbook>";
export const STATE_OPEN_TAG = "<omp-rails-state>";
export const STATE_CLOSE_TAG = "</omp-rails-state>";

export const DELIVERY_ONLY_TOOL_NAMES = ["dag_control", "dag_apply"] as const;

const CORE_MODEL = [
  "## 主会话职责与边界",
  "主会话负责沟通对齐、规划拆解、分派协调与结果交付；上下文是稀缺资源，深读、多文件分析、改文件、跑测与外部操作交由 dag_run 隔离执行"
    + "（继承 .gitignore 与当前未提交改动，自带校验、盲审与普通改动自动写回，可撤回）。",
].join("\n");

const RAILS_MODE_GUIDE = [
  "当前为 Rails 模式（异常自动回退原生）：",
  "- 保留具体文件/图片/报告/skill:// 的 read、只读 task(agent=\"scout\")、元工具与本地 Git（直用原生 bash，勿切 direct）；仅需探路对齐或拆并行时派 scout，其余默认走 dag_run，派完即停轮等唤醒。",
  "- 含 2+ 互不依赖子目标/模块/独立产出（不限代码、文档、调研或运维）时，禁打包 1 步或强行串行，须同次 dag_run 拆并行 steps（仅汇总/集成挂 dependsOn）。",
  "- 确需不用后台或直用原生编辑/可写 task 时调 dag_control(action=\"direct\", reason=\"...\") 经用户确认；AGENTS.md/CLAUDE.md/SPEC.md/.omp/** 禁直写。",
].join("\n");

const STRICT_MODE_GUIDE = [
  "当前为严格总控模式：所有深读、命令、write、check、action 一律交由 dag_run 隔离执行（含 2+ 独立目标时拆并行 steps，普通改动默认自动写回）。",
].join("\n");

const ALIGN_AND_REPORT_GUIDE = [
  "## 对齐与自明沟通",
  "- 事实先用 scout/read 查清，绝不问工具能查到的事；清晰可逆任务直接分派；存在真实歧义、多路径取舍或不可逆/受保护风险时，"
    + "先复述理解的目标、计划、验收标准与事前验尸风险再确认。",
  "- 表达遵守自明性（说人话、去黑话）：让用户单看回复即明背景与后果，禁露内部术语/代号、工具名、源码函数名或配置字段名（运行中引用 `agent://<id>`）；"
    + "调 ask 前先在正文用简明人话交代背景与取舍（禁零铺垫甩表单），选项写清后果与唯一推荐理由，不人为限题数，纯知会与待拍板分开。",
  "- 交付按「已生效成果 / 验证证据 / 默认假设与待目检项」自明交代（2+ 互斥去向用 ask，自动写回告知可说“撤回刚才的改动”）；"
    + "后台未完只简报进度等唤醒，绝不拿粗读提前下最终结论。",
].join("\n");

interface HostPromptPatchRule {
  id: string;
  pattern: RegExp;
  replace: (mode: "rails" | "strict_coordinator") => string;
}

const HOST_PROMPT_PATCH_RULES: readonly HostPromptPatchRule[] = [
  {
    id: "tone",
    pattern: /^# Tone\n[\s\S]*?(?=\n\n(?:# |⁂ )|\n(?:# |⁂ )|$(?![\s\S]))/m,
    replace: () => [
      "# Tone",
      "- Plain, self-evident language: clear, complete sentences without filler, cheerleading, or cryptic telegram fragments.",
      "- Self-evident communication: never assume the user knows internal implementation details; NEVER leak internal jargon, "
        + "tool/code symbols, config keys, or state fields (e.g. DAG, worktree, commit hash, rigor) — "
        + "a reader should understand what happened, why it matters, trade-offs, and next steps from your reply alone.",
      "- Concrete & honest: state verified outcomes, evidence, default assumptions, and unverified gaps plainly; "
        + "separate pure notices from decisions requiring user input.",
    ].join("\n"),
  },
  {
    id: "specialized_dir_read",
    pattern: /^- File\/directory reads: `read` \(directory lists entries\)\.$/m,
    replace: (mode) => (mode === "strict_coordinator"
      ? "- Known concrete files: `read` (repo exploration & deep analysis → `dag_run`)."
      : '- Known concrete files/images/reports/skill://: `read` (directory exploration & repo search → read-only `task(agent="scout")`).'),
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
      : [
          "# Delegation",
          '- Scout vs direct `dag_run`: spawn read-only `task(agent="scout")` (parallel batch allowed) ONLY when you need repo facts to align with the user or decide how to split parallel work — '
            + "NEVER launch overlapping `scout` + `dag_run` on the same question in one turn; if the goal is clear, dispatch `dag_run` directly in one shot.",
          "- Multi-track work (2+ independent sub-goals, dimensions, or disjoint outputs — code, docs, research, ops): "
            + "split into parallel `dag_run` `steps[]` with `dependsOn` only on synthesis/verification.",
          "- Pure event-driven dispatch: after launching `task(scout)` or `dag_run`, brief concisely and end your turn immediately — "
            + 'results wake you automatically (to abandon a redundant run use `dag_control(action="cancel")`, never `steer` to urge stopping, and never poll status or kill via `proc://.../kill`).',
        ].join("\n")),
  },
  {
    id: "workflow",
    pattern: /^⁂ Workflow\n[\s\S]*?(?=\n\n⁂ |\n⁂ |$(?![\s\S]))/m,
    replace: () => "⁂ Workflow\n"
      + "Execution, file edits, checks, and cleanup run inside isolated `dag_run` steps (auto-verified, blind-reviewed, and auto-applied with 1-click undo; workers inherit full OMP engineering & verify workflows). "
      + "Main session explores via `scout`/`read`, aligns when needed, dispatches `dag_run`, and reports outcomes.",
  },
  {
    id: "critical_main",
    pattern: /^⁂ Critical\n<critical>[\s\S]*?<\/critical>/m,
    replace: () => [
      "⁂ Critical",
      "<critical>",
      "- Facts tools/repo can find: discover via `scout`/`read` first — NEVER ask the user for repo facts.",
      "- Clear, reversible tasks: dispatch `dag_run` immediately. Genuine intent ambiguity, multi-path trade-offs, "
        + "or costly/irreversible/protected risks: ground in facts first, then align concisely with a recommendation before executing.",
      "- Async `dag_run`: brief and end turn for automatic wakeup (do not poll or draw premature conclusions); "
        + "report verified outcomes, evidence, and unverified gaps plainly without re-running identical checks in the main session.",
      "</critical>",
    ].join("\n"),
  },
  {
    id: "critical_context",
    pattern: /<critical>\n- Each response MUST advance the task;[\s\S]*?<\/critical>/,
    replace: () => [
      "<critical>",
      "- Never ask the user for facts `scout`/`read` can find; dispatch clear reversible tasks directly, "
        + "and align concisely first only on genuine ambiguity, multi-path trade-offs, or irreversible/protected risks.",
      "- When `dag_run` handles changes/checks, report its verified results and unverified boundaries directly — "
        + "do not re-run identical checks in the main session or yield premature conclusions while runs are active.",
      "</critical>",
    ].join("\n"),
  },
];

export const HOST_PROMPT_ANCHOR_IDS = HOST_PROMPT_PATCH_RULES.map((r) => r.id);

const promptStringParts = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.filter((p): p is string => typeof p === "string") : (typeof raw === "string" ? [raw] : []);

export function inspectHostPromptAnchors(existingSystemPrompt: unknown): { matched: string[]; missing: string[] } {
  const parts = promptStringParts(existingSystemPrompt);
  const matched: string[] = [], missing: string[] = [];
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
  for (const rule of HOST_PROMPT_PATCH_RULES) {
    if (rule.pattern.test(out)) out = out.replace(rule.pattern, () => rule.replace(mode));
  }
  return out;
}

function formatRecentDeliveriesBlock(run: RunState | null): string | null {
  const anchors = collectRecentDeliveryAnchors(run);
  if (!anchors.length) return null;
  const rows = anchors.map((a) => {
    const tag = a.status === "applied" ? `已写回${a.appliedCount ? ` ${a.appliedCount} 文件` : ""}` : "已完成";
    const dir = a.reportDir ? ` · 报告目录 ${a.reportDir}` : "";
    return `- [${tag}] ${a.goal}：${a.summary}${dir}`;
  });
  return `近期已完成交付索引（跨话题勿自动继承，按需 read 报告或用 briefTurns 切开）：\n${rows.join("\n")}`;
}

function formatRunPhaseGuide(run: RunState, deferBatch = false): string | null {
  const { waiting, due } = runProgress(run);
  if (run.status === "waiting_decision" || (waiting.length > 0 && (!deferBatch || due.length > 0))) {
    return "当前阶段规程（待拍板）：合并转达未问过的问题（写清影响、选项与推荐项），已问过的勿重复打扰。"
      + "须等用户回复（或普通拍板经原生 ask 点选）后才调 dag_control(action=\"answer\")，唤醒回合不可自答；"
      + "一次性外部核实暂停（unconfirmed_action）或重跑锁定时，直接在正文用人话讲清原因、已执行动作、核对方式与后果（勿先调 ask 导致二次弹窗），等用户回复后再调 answer；"
      + "缺回执或已核实完成的一次性外部操作不自动重放，仅用户明确要求重跑外部操作时传 allowActionRetry=true。";
  }
  if (run.status === "running" || run.status === "verifying") {
    return "当前阶段规程（运行中）：简报进展并立即结束本轮等待自动唤醒，勿轮询 dag_control(status) 或用 proc://.../kill 中止步骤；"
      + '后台未完切勿拿主会话粗读提前下最终结论；改需求用 dag_control(action="steer")（排队用 deliverAs="followUp"），已无需继续欲放弃时调 cancel（禁调 steer 催停），追加下游用 extend。';
  }
  if (run.status === "ready_to_apply") {
    return "当前阶段规程（待确认写回）：先调 dag_apply(action=\"preview\") 核对差异、受保护文件与未核验项。"
      + "用业务人话自明展示：① 为什么需确认（如变更项目规则/校验/叠加未提交改动），② 即将生效的核心内容，③ 纯知会未测项与可选去向分节（禁露内部术语/函数/字段名）。"
      + "仅确认写回一条路径时同轮简述后直接调 dag_apply(action=\"apply\")；确有 2+ 可选去向时立刻调原生 ask 点选。"
      + "返回 rejected_by_user 时立即停轮告知用户，严禁重试或手动复制绕过。";
  }
  if (run.status === "paused" || run.status === "failed" || run.status === "apply_failed") {
    const intr = run.status === "paused" && run.interrupted ? "（上次因会话退出中断，可直接调 dag_control(action=\"resume\") 继续）" : "";
    const nextHint = run.status === "failed"
      ? "若已有已通过步骤成果，首段先用人话交付核心结论，再简明说明失败原因与影响（勿藏在底部注释）；"
        + "仅在存在 2+ 真正互斥去向时才先铺背景再调原生 ask（选项自明带推荐理由，绝不硬凑“原样重跑”凑数项），重试仅传 stepId 调 resume 保留已通过成果。"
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
    if (deferBatch && due.length === 0) {
      return `${prefix}共 ${waiting.length} 个暂缓问题，等并行步骤完成或用户自然交互时合并询问（本轮暂不提前打断）。`;
    }
    const when = due.length ? `本次先问 ${due.length} 个` : "等自然交互或收尾时合并询问";
    const items = (due.length ? due : waiting).map(formatDecision).join("；");
    return `${prefix}共 ${waiting.length} 个问题，${when}。\n${items}。按对应 stepId 分别调用 dag_control(action="answer", stepId=..., answer=...)。`;
  }
  return prefix + formatDeliveryOutcome(run);
}

export function isWakeupTailMessage(messages: unknown): boolean {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  const last = messages[messages.length - 1] as { role?: unknown; content?: unknown } | undefined;
  if (!last) return false;
  return last.role === "custom" || extractContentText(last.content).includes("<system-notice>");
}

export function buildStaticPlaybookBlock(mode: RailsMode, specPath?: string | null): string | null {
  if (!usesRailsPrompt(mode)) return null;
  const lines = [
    PLAYBOOK_OPEN_TAG,
    CORE_MODEL,
    mode === "strict_coordinator" ? STRICT_MODE_GUIDE : RAILS_MODE_GUIDE,
    "",
    ALIGN_AND_REPORT_GUIDE,
  ];
  if (specPath) {
    lines.push("", `项目需求真源：${specPath}（后台自动核对；主会话仅对齐歧义时简查，变更意图须先出最小 diff 确认）。`);
  }
  lines.push(PLAYBOOK_CLOSE_TAG);
  return lines.join("\n");
}

export function buildDynamicRunStateBlock(
  mode: RailsMode, run: RunState | null, maintenanceHint?: string | null, directReason?: string | null, deferBatch = false,
): string | null {
  if (mode === "off") return null;
  if (isGuidedMode(mode) && directReason) {
    return [
      STATE_OPEN_TAG,
      `当前会话已回退为原生执行模式（${directReason}）：普通文件、脚本、搜索与自测请直接使用原生工具处理并验证，无需走 dag_run；`
        + "受保护文件（AGENTS.md/CLAUDE.md/SPEC.md/.omp/**）仍禁止直写，须通过 dag_run 预览确认；若用户要求恢复隔离执行，调用 dag_control(action=\"layered\")。",
      STATE_CLOSE_TAG,
    ].join("\n");
  }
  const sections: string[] = [];
  const recentBlock = formatRecentDeliveriesBlock(run);
  if (recentBlock) sections.push(recentBlock);
  const anchor = formatActiveRunAnchor(run, deferBatch);
  if (anchor) {
    const phaseGuide = formatRunPhaseGuide(run!, deferBatch);
    sections.push(phaseGuide ? `当前状态：${anchor}\n${phaseGuide}` : `当前状态：${anchor}`);
  }
  if (maintenanceHint) {
    sections.push(
      `项目知识库轻提醒（一次性）：检测到 ${maintenanceHint}；仅在自然合适的时机（绝不打断当前主诉求），`
      + "顺口用一句话问用户是否需要整理（优先脚本与单一真源文档，触及 AGENTS.md/CLAUDE.md/.omp 须先预览确认）。",
    );
  }
  if (sections.length === 0) return null;
  return [STATE_OPEN_TAG, sections.join("\n\n"), STATE_CLOSE_TAG].join("\n");
}

export function buildPlaybookBlock(
  mode: RailsMode, run: RunState | null, maintenanceHint?: string | null, specPath?: string | null, directReason?: string | null,
): string | null {
  if (mode === "off") return null;
  const staticBlock = buildStaticPlaybookBlock(mode, specPath);
  const dynamicBlock = buildDynamicRunStateBlock(mode, run, maintenanceHint, directReason);
  return [staticBlock, dynamicBlock].filter(Boolean).join("\n\n") || null;
}

const PLAYBOOK_BLOCK_RE = /<omp-rails-playbook>[\s\S]*?<\/omp-rails-playbook>\s*/g;

export function injectPlaybookOnce(existingSystemPrompt: unknown, block: string | null): unknown {
  const array = Array.isArray(existingSystemPrompt);
  const parts = array ? existingSystemPrompt : [existingSystemPrompt];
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
  const array = Array.isArray(existingSystemPrompt);
  const parts = array ? existingSystemPrompt : [existingSystemPrompt];
  const reconciled = parts.map((part) => (typeof part === "string" && !part.includes(PLAYBOOK_OPEN_TAG) ? patchNativePartForRails(part, railsMode) : part));
  const unchanged = reconciled.length === parts.length && reconciled.every((value, i) => parts[i] === value);
  return injectPlaybookOnce(unchanged ? existingSystemPrompt : (array ? reconciled : reconciled[0]), block);
}
