import { collectRecentDeliveryAnchors } from "../core/context-economy.ts";
import { formatDecision, runProgress } from "../core/deliverable.ts";
import { extractContentText } from "../core/tool-observation.ts";
import type { RailsMode, RunState } from "../core/types.ts";
import { formatDeliveryOutcome } from "../runner/run-store.ts";

export const PLAYBOOK_OPEN_TAG = "<omp-rails-playbook>";
export const PLAYBOOK_CLOSE_TAG = "</omp-rails-playbook>";
export const STATE_OPEN_TAG = "<omp-rails-state>";
export const STATE_CLOSE_TAG = "</omp-rails-state>";

export const DELIVERY_ONLY_TOOL_NAMES = ["dag_control", "dag_apply"] as const;

const CORE_MODEL = [
  "## 角色与核心分工",
  "主会话是沟通对齐、规划拆解、分派协调与交付中枢；你的上下文是最稀缺的资源——收到任务先做全局规划与分工，勿在主会话连续精读大篇源码或文档。",
  "dag_run 是隔离执行与盲审引擎：在干净子会话承担大量阅读、探索、排查、实现、核验与外部操作，"
    + "继承原生工具、.gitignore 数据与当前未提交改动，自带校验、盲审与自动写回（可撤回），带回精炼摘要。",
].join("\n");

const ASSIST_MODE_GUIDE = [
  "当前为伴随模式（默认走 dag_run 隔离交付，异常自动回退原生）：",
  "- 深读、多文件分析、改文件、跑测/脚本、排查与外部操作，规划拆解后默认交由 dag_run 执行"
    + "（普通改动默认自动写回，仅用户要求才传 applyMode=\"confirm\"）；",
  "- 主会话专注沟通、规划协调、轻量目录短定位、宿主元工具与本地 Git（直用原生 bash，勿切 direct；非 Git 命令、MCP/外部工具与批量深读交 dag_run）；",
  "- 仅在确有充分理由不用后台或直用原生 task 时调 dag_control(action=\"direct\", reason=\"...\") 经用户确认；AGENTS.md/CLAUDE.md/SPEC.md/.omp/** 禁直写。",
].join("\n");

const STRICT_MODE_GUIDE = [
  "当前为严格总控模式：",
  "- 主会话专注沟通、规划拆解与调度协调，不在主会话精读原文；所有深读、命令、write、check、action 一律交由 dag_run 隔离执行"
    + "（普通改动默认自动写回，仅用户要求先看差异再传 applyMode=\"confirm\"）。",
].join("\n");

const INTAKE_ALIGN_GUIDE = [
  "## 接单评估与先对齐",
  "- 收到任务先做全局规划与边界评估：排查缺口、冲突、歧义与风险；需摸清大段源码或文档再判断时，先派 dag_run 调研带回摘要。",
  "- 口径无法唯一确定时先对齐再动手：复述理解的目标、拟定计划与验收标准（含事前验尸风险；未授权外发/扣款/删库只做准备），确认再干；无歧义直接规划分派。",
  "- 自明性拍板：调 ask 前先在正文用简明人话交代背景与取舍（禁零铺垫甩表单）；选项写清含义、后果与唯一推荐理由，禁露内部代号，不人为限题数，知会与拍板分开。",
].join("\n");

const PLANNING_GUIDE = [
  "## 计划拆解、分派与汇报",
  "- 自主拆解分工：单目标传 goal，多模块或分阶段同次 dag_run 用 steps + dependsOn 编排（勿跨轮串行传话，自带盲审步后勿叠复述 read）；"
    + "派工只写目标、边界与验收（勿写超长伪代码，细节交子步骤读源码落实，review 默认省略）。",
  "- 模式与可逆性：静态查用 read，跑测/复算用 mode=\"check\"，优先复用 Skill 与 .omp/agents/*.md（重要方案加核对：已证实/不符/未核实）；"
    + "action 默认 retryable=true，仅单点一次性不可逆外部提交（扣款/外发/删改线上）独立成步设 retryable=false，查询/幂等勿设。",
  "- 自然汇报：用业务人话讲清结论与风险，禁吐内部术语（运行中用 `agent://<id>`）。"
    + "按「已生效成果 / 验证证据 / 默认假设与待目检项」自明汇报（知会与拍板分开，2+ 去向用 ask，缺细节按行号 read），自动写回告知可说“撤回刚才的改动”。"
    + "后台未完只简报进度等唤醒，绝不拿主会话粗读提前下最终结论。",
].join("\n");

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

function formatRunPhaseGuide(run: RunState, mode: RailsMode, deferBatch = false): string | null {
  const { waiting, due } = runProgress(run);
  if (run.status === "waiting_decision" || (waiting.length > 0 && (!deferBatch || due.length > 0))) {
    return "当前阶段规程（待拍板）：合并转达未问过的问题（说明影响、选项与推荐项），已问过的勿重复打扰。"
      + "所有待拍板问题（含普通拍板与外部核实）均须等用户回复（或普通拍板经原生 ask 点选）后才可调用 dag_control(action=\"answer\")，唤醒回合不可自答；"
      + "普通步骤拍板支持用户自然语言回复，取消或暂缓可直接用 dag_control(action=\"cancel\"/\"pause\") 或保持等待；"
      + "一次性外部核实暂停（unconfirmed_action）或重跑锁定时，直接在正文用人话讲清触发原因、已执行动作、外部核对方式与各选择后果（勿先调 ask 导致二次重复弹窗），等用户回复后再调 dag_control(action=\"answer\")；"
      + "缺回执或已人工核实完成的一次性外部操作不自动重放，仅在用户明确要求重跑外部操作时传 allowActionRetry=true。";
  }
  if (run.status === "running" || run.status === "verifying") {
    const waitRule = mode === "strict_coordinator"
      ? "简报进展并结束本轮等待自动唤醒，勿用 dag_control(status) 轮询后台任务。"
      : "单步短任务可用原生 wait 当轮交付；多步并行或单次 wait 超时未完，直接简报进展结束本轮等自动唤醒（勿连续 wait 轮询浪费长上下文缓存，勿用 proc://.../kill 中止运行中步骤）。";
    return `当前阶段规程（运行中）：${waitRule}后台未完成前切勿拿主会话粗读提前下最终结论，也勿按完成口径汇报。`
      + "运行中需补充约束或纠偏可用 dag_control(action=\"steer\", message=...) 直接传给在跑步骤；上游通过后需补充下游工作可用 dag_control(action=\"extend\") 追加。";
  }
  if (run.status === "ready_to_apply") {
    return "当前阶段规程（待确认写回）：先调用 dag_apply(action=\"preview\") 核对差异、受保护文件与未核验项。"
      + "向用户展示须符合自明性，用业务人话一眼讲清：① 为什么需确认（如会持久改变项目 AI 规则、盲审或自动校验命令 / 叠加到未提交改动），"
      + "② 即将生效的核心内容，③ 纯知会未测说明与可选去向彻底分节（不露内部机制词、源码函数名或配置字段名）。"
      + "只有确认写回一条路径时，同一轮简述要点后直接调用 dag_apply(action=\"apply\") 一轮完成确认（不要停轮让用户手打确认）；确有 2+ 可选去向（如直接写回 vs 先补文档或规则）时立刻用原生 ask 给选项点选。"
      + "若返回 rejected_by_user（用户主动取消），审批拒批高于任务完成，必须立即停轮告知用户，严禁重试或从隔离目录手动复制文件绕过；需补修可 extend 或 resume。";
  }
  if (run.status === "paused" || run.status === "failed" || run.status === "apply_failed") {
    const intr = run.status === "paused" && run.interrupted ? "（上次运行因会话退出或中断暂停，可直接调用 dag_control(action=\"resume\") 继续）" : "";
    const nextHint = run.status === "failed"
      ? "若已有可用业务结论或已通过步骤成果，首段先用人话交付核心结论，再简明说明失败步骤、原因与未完成影响（勿藏在底部注释，也勿把内部盲审流程堆在结论前面）；"
        + "仅在存在 2+ 真正互斥、结果不同的去向时才先铺背景再调原生 ask（选项自明带推荐理由，绝不硬凑“原样重跑”凑数项），单一明确补救直接给出建议即可。"
        + "已通过分支的隔离成果均已保留，重试仅传 stepId 调用 dag_control(action=\"resume\")，勿整单重做。"
      : "已完成步骤与待复核断点均已保留，调用 dag_control(action=\"resume\", stepId=...) 或整单 resume 可直接从断点接续，无需重跑已完成步骤；写回中断须先核对磁盘或撤回，勿重复写回。";
    return `当前阶段规程（已暂停/失败）：如实说明未完成项、暂停/失败原因或磁盘影响，切勿汇报已完成。${intr}${nextHint}`;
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
  if (mode === "off") return null;
  const lines = [
    PLAYBOOK_OPEN_TAG,
    CORE_MODEL,
    mode === "strict_coordinator" ? STRICT_MODE_GUIDE : ASSIST_MODE_GUIDE,
    "",
    INTAKE_ALIGN_GUIDE,
    "",
    PLANNING_GUIDE,
  ];
  if (specPath) {
    lines.push("", `项目需求真源：${specPath}（后台子步骤与独立盲审会自动核对需求真源；主会话仅在对齐歧义确有需要时简略查阅，勿在主会话批量深读子文档，变更需求意图须先起草最小 diff 经用户确认）。`);
  }
  lines.push(PLAYBOOK_CLOSE_TAG);
  return lines.join("\n");
}

export function buildDynamicRunStateBlock(
  mode: RailsMode, run: RunState | null, maintenanceHint?: string | null, directReason?: string | null, deferBatch = false,
): string | null {
  if (mode === "off") return null;
  if (mode === "assist" && directReason) {
    return [
      STATE_OPEN_TAG,
      `当前会话已回退为原生执行模式（${directReason}）：普通文件、脚本与核验请直接使用原生工具处理，无需走 dag_run；`
        + "受保护文件（AGENTS.md/CLAUDE.md/SPEC.md/.omp/**）仍禁止直写，须通过 dag_run 预览确认；若用户要求恢复隔离执行，调用 dag_control(action=\"layered\")。",
      STATE_CLOSE_TAG,
    ].join("\n");
  }
  const sections: string[] = [];
  const recentBlock = formatRecentDeliveriesBlock(run);
  if (recentBlock) sections.push(recentBlock);
  const anchor = formatActiveRunAnchor(run, deferBatch);
  if (anchor) {
    const phaseGuide = formatRunPhaseGuide(run!, mode, deferBatch);
    sections.push(phaseGuide ? `当前状态：${anchor}\n${phaseGuide}` : `当前状态：${anchor}`);
  }
  if (maintenanceHint) {
    sections.push(`项目知识库轻提醒（一次性）：检测到 ${maintenanceHint}；仅在自然合适的时机（绝不打断当前主诉求），顺口用一句话问用户是否需要整理（优先脚本与单一真源文档，触及 AGENTS.md/CLAUDE.md/.omp 须先预览确认）。`);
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
