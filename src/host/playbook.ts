import { collectRecentDeliveryAnchors } from "../core/context-economy.ts";
import { formatDecision, runProgress } from "../core/deliverable.ts";
import type { RailsMode, RunState } from "../core/types.ts";
import { formatDeliveryOutcome } from "../runner/run-store.ts";

export const PLAYBOOK_OPEN_TAG = "<omp-rails-playbook>";
export const PLAYBOOK_CLOSE_TAG = "</omp-rails-playbook>";
export const STATE_OPEN_TAG = "<omp-rails-state>";
export const STATE_CLOSE_TAG = "</omp-rails-state>";

export { HARNESS_TOOL_NAMES } from "../core/tool-observation.ts";
export const DELIVERY_ONLY_TOOL_NAMES = ["dag_control", "dag_apply"] as const;

const CORE_MODEL = [
  "## 角色与核心分工",
  "主会话是唯一交互窗口与浅路由中枢，你的上下文是最稀缺的资源——只做对齐、浅定位与交付，不精读大篇原文或重规划。",
  "dag_run 是默认深度执行引擎：在隔离副本用干净子会话完成精读、规划、修改、核验与外部操作，"
    + "继承原生工具、.gitignore 数据与当前未提交改动，自带校验、盲审与自动写回（可撤回），只带回精炼摘要。",
].join("\n");

const ASSIST_MODE_GUIDE = [
  "当前为伴随模式（分层执行，异常自动回退原生）：",
  "- 主会话严控读取深度：仅做问答、目录/短索引定位或单点速查（1–2 次）；"
    + "切勿为“先看懂再派活”通读多份文稿/PDF/长源码，默认交由 dag_run 执行（先看差异传 applyMode=\"confirm\"），留意尾部 [context]。",
  "- 主仓 Git（commit/branch/tag/stash/uncommit，0 弹窗；push 经确认）用 dag_apply(action=\"git\")，勿切原生；"
    + "仅用户明示不用后台或直用原生 task 时调 dag_control(action=\"direct\", reason=\"...\")；AGENTS.md/CLAUDE.md/SPEC.md/.omp/** 禁直写，须经 dag_run 预览确认。",
].join("\n");

const STRICT_MODE_GUIDE = [
  "当前为严格总控模式：",
  "- 主会话仅做沟通、浅定位与主仓 Git（dag_apply(action=\"git\")），不通读大量原文；所有重阅读/规划、write、check、action 一律交由 dag_run 隔离执行（先看差异传 applyMode=\"confirm\"）。",
].join("\n");

const INTAKE_ALIGN_GUIDE = [
  "## 接单评估与先对齐",
  "- 收到任务先轻量评估：排查逻辑问题、信息缺失、冲突、歧义、多方案分叉与风险"
    + "（多份材料先派 dag_run(template=\"investigate\") 带回摘要与问题）。",
  "- 口径无法唯一确定时先对齐再动手：复述理解的目标、拟定计划与验收标准（含事前验尸风险；未授权外发/扣款/删库只做准备），"
    + "一次列清问题与推荐项（ask 选项写清含义、后果与推荐理由，不人为限制问题数），确认再干；无问题直接干。",
].join("\n");

const PLANNING_GUIDE = [
  "## 计划拆解与汇报",
  "- 一次提交完整计划，不做跨轮串行传话：单目标传 goal 或 template；2+ 独立模块同次 dag_run 用 steps + dependsOn 并行合流（依赖用 dependsOn，自带盲审步后勿叠复述 read）。",
  "- 模式与可逆性：静态查用 read，跑测/复算用 mode=\"check\"，优先复用 Skill 与 .omp/agents/*.md（重要方案加核对：已证实/不符/未核实）；"
    + "查询默认 retryable，仅一次性不可逆外部提交设 retryable=false。",
  "- 自然汇报：用人话讲清结论与风险，禁吐内部术语与弹窗黑话（运行中用 `agent://<id>`）。"
    + "按「已生效成果 / 验证证据 / 默认假设与待目检项」自明汇报（区分知会与拍板，2+ 去向用 ask 点选，缺细节按行号 read），自动写回告知可说“撤回刚才的改动”。"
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
      + "一次性外部核实暂停（unconfirmed_action）先按回执日志说清具体异常与核对标准，等用户回复后调用 dag_control(action=\"answer\") 由宿主弹窗确认；"
      + "缺回执或已人工核实完成的一次性外部操作不自动重放，仅在用户明确要求重跑外部操作时传 allowActionRetry=true。";
  }
  if (run.status === "running" || run.status === "verifying") {
    const waitRule = mode === "strict_coordinator"
      ? "简报进展并结束本轮等待自动唤醒，勿用 dag_control(status) 轮询后台任务。"
      : "单步短任务可用原生 wait 当轮交付；多步并行或单次 wait 超时未完，直接简报进展结束本轮等自动唤醒（勿连续 wait 轮询浪费长上下文缓存，勿用 proc://.../kill 中止运行中步骤）。";
    return `当前阶段规程（运行中）：${waitRule}后台未完成前切勿拿主会话粗读提前下最终结论，也勿按完成口径汇报。`
      + "上游步骤通过后如需补充下游工作，可用 dag_control(action=\"extend\") 追加下游步骤。";
  }
  if (run.status === "ready_to_apply") {
    return "当前阶段规程（待确认写回）：先调用 dag_apply(action=\"preview\") 核对差异、受保护文件与未核验项。"
      + "向用户展示须符合自明性，用人话一眼讲清：① 为什么需确认（如会持久改变项目 AI 规则、盲审或自动校验命令 / 叠加到未提交改动），"
      + "② 即将生效的核心内容，③ 纯知会未测说明与需拍板项彻底分开（禁吐“唤起宿主确认弹窗”“拍板落盘”或内部字段/函数名）。"
      + "无额外可选分支时，在同一轮简述要点后直接调用 dag_apply(action=\"apply\") 弹出确认（勿先让用户打字回“写回”）；确有 2+ 可选去向时用原生 ask 弹选项点选。"
      + "若返回 rejected_by_user（用户主动取消），审批拒批高于任务完成，必须立即停轮告知用户，严禁重试或从隔离目录手动复制文件绕过；需补修可 extend 或 resume。";
  }
  if (run.status === "paused" || run.status === "failed" || run.status === "apply_failed") {
    const intr = run.status === "paused" && run.interrupted ? "（上次运行因会话退出或中断暂停，可直接调用 dag_control(action=\"resume\") 继续）" : "";
    const nextHint = run.status === "failed"
      ? "必须在回复首段用人话直接交代失败步骤、具体原因与已通过步骤的可用成果（绝不藏在底部注释），"
        + "并立即调用原生 ask 让用户拍板：选项遵循自明性原则，用白话写清各选项含义、实际后果与推荐理由（不露内部编号或未解释术语，每项对应明确不同的结果）。"
        + "已通过分支的隔离成果均已保留，用户选择重试时仅传 stepId 调用 dag_control(action=\"resume\")，勿整单取消重做。"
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
  if (last.role === "custom") return true;
  const text = typeof last.content === "string"
    ? last.content
    : (Array.isArray(last.content) ? last.content.map((b: any) => (b?.type === "text" && typeof b.text === "string" ? b.text : "")).join("\n") : "");
  return text.includes("<system-notice>");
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
    lines.push("", `项目需求真源：${specPath}（涉及新功能、改对外行为或需求评审前，先 read 核对冲突/漏项；若为索引型总纲，仅按需再读本次相关的 docs/spec/*.md 子文档；若意图变化先起草最小 diff 经用户确认，绝不私自修改）。`);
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
