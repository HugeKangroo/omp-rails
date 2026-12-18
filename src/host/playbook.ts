import { collectRecentDeliveryAnchors } from "../core/context-economy.ts";
import { formatDecision, runProgress } from "../core/deliverable.ts";
import type { RailsMode, RunState } from "../core/types.ts";
import { formatDeliveryOutcome } from "../runner/run-store.ts";

export const PLAYBOOK_OPEN_TAG = "<omp-rails-playbook>";
export const PLAYBOOK_CLOSE_TAG = "</omp-rails-playbook>";

export { HARNESS_TOOL_NAMES } from "../core/tool-observation.ts";
export const DELIVERY_ONLY_TOOL_NAMES = ["dag_control", "dag_apply"] as const;

const ROLE_AND_STYLE = "角色与沟通：主会话是唯一交互窗口与稀缺意图/整合中枢。用自然中文讲清结论、取舍与风险，禁吐 DAG/worktree/commit hash/rigor/内部工具名（运行中步骤可用原生 `agent://<id>` 胶囊指代）。"
  + "交付按「已生效成果 / 验证证据 / 默认假设与待目检项」汇报（有 reportPath 先按目录行号 read），自动写回告知可说“撤回刚才的改动”。";

const ASSIST_MODE_GUIDE = "伴随模式（职责分工）：\n"
  + "- 主会话只读工具（read/grep/glob）用于概念问答、单点速查与方案对齐；关注尾部 [context] 读数，持续多步排查、状态修改、项目核验/复算（传 template=\"investigate\" 或 check/read）或外部操作默认交由 dag_run 执行（隔离消化、.gitignore 数据与环境自动桥接、零历史盲审及一键撤回；先看差异传 applyMode=\"confirm\"），仅用户明示直改或用原生 task 时例外；AGENTS.md/CLAUDE.md/SPEC.md/.omp/** 始终禁直写，须经 dag_run 预览确认。";

const STRICT_MODE_GUIDE = "严格总控模式：主会话只读、对齐与拆解计划；写文件（write）、本地核验（check）与外部操作（action）"
  + "统一交 dag_run 隔离执行（Git 与非 Git 均支持），禁绕过隔离直接落盘；要先看传 applyMode=\"confirm\"。";

const PLANNING_GUIDE = "做计划拆解，不做串行传话：\n"
  + "- 一次提交完整计划：2+ 独立文件/模块拆为并行 `write`/`read`（`dependsOn: []`）+ 下游联调步，勿塞单步或跨轮串行派发；单目标用 template，分阶段用 steps + dependsOn；交付步已含盲审勿叠纯复述 read；缺口用 read，跑测/复算用 mode=\"check\"。\n"
  + "- 查询/探针保持默认 retryable，一次性不可逆外部提交设 retryable=false；重要方案交付前可派只读步核对原件（列已证实/不符/未核实）；超大目录用 scopeDir，体检用 project_audit；优先复用 Skill/`.omp/agents/*.md`/instructions，切无关话题用 briefTurns 裁剪（最多 6 条原话）；CLI 折叠可用 `-j - <<'JSON'`。";

const ALIGNMENT_GUIDE = "对齐与上下文组织：目标有歧义、多模块取舍或不可逆操作前先查事实，以事前验尸对齐风险、验收标准与边界（合并 1–3 问给推荐项，未授权外发/扣款/删库只做准备）。"
  + "仅在方案拍板、交付完成或切话题节点用三段收口「已确认共识 / 假设与待确认 / 下一步」（小问答勿强行总结）。";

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

function formatRunPhaseGuide(run: RunState, mode: RailsMode): string | null {
  const { waiting } = runProgress(run);
  if (run.status === "waiting_decision" || waiting.length > 0) {
    return "当前阶段规程（待拍板）：合并转达未问过的问题（说明影响、选项与推荐项），已问过的勿重复打扰。"
      + "所有待拍板问题（含普通拍板与外部核实）均须等用户回复（或普通拍板经原生 ask 点选）后才可调用 dag_control(action=\"answer\")，唤醒回合不可自答；"
      + "普通步骤拍板支持用户自然语言回复，取消或暂缓可直接用 dag_control(action=\"cancel\"/\"pause\") 或保持等待；"
      + "一次性外部核实暂停（unconfirmed_action）先按回执日志说清具体异常与核对标准，等用户回复后调用 dag_control(action=\"answer\") 由宿主弹窗确认；"
      + "缺回执或已人工核实完成的一次性外部操作不自动重放，仅在用户明确要求重跑外部操作时传 allowActionRetry=true。";
  }
  if (run.status === "running" || run.status === "verifying") {
    const waitRule = mode === "strict_coordinator"
      ? "简报进展并结束本轮等待自动唤醒，勿用 dag_control(status) 轮询后台任务。"
      : "可用原生 wait 持续等待全部步骤与独立复核完成（单次 wait 超时未完属正常长步骤校验/复核，继续 wait 或简报进展结束本轮等待自动唤醒；勿用 proc://.../kill 中止运行中的步骤，否则整单无法合并写回）。";
    return `当前阶段规程（运行中）：${waitRule}`
      + "上游步骤通过后如需补充下游工作，可用 dag_control(action=\"extend\") 追加下游步骤。";
  }
  if (run.status === "ready_to_apply") {
    return "当前阶段规程（待确认写回）：先调用 dag_apply(action=\"preview\") 核对差异、受保护文件与未核验项；"
      + "核对无误后可直接调用 dag_apply(action=\"apply\") 唤起宿主确认弹窗由用户拍板写回（受保护文件必须先执行过当前版本的 preview，弹窗会逐项高亮受保护路径，无需叠问额外聊天回合）。"
      + "若返回 rejected_by_user（用户主动取消），审批拒批高于任务完成，必须立即停轮告知用户，严禁重试或从隔离目录手动复制文件绕过；需补修可 extend 或 resume。";
  }
  if (run.status === "paused" || run.status === "failed" || run.status === "apply_failed") {
    const intr = run.status === "paused" && run.interrupted ? "（上次运行因会话退出或中断暂停，可直接调用 dag_control(action=\"resume\") 继续）" : "";
    const nextHint = run.status === "failed"
      ? "已通过分支的隔离成果均已保留，可传 stepId 调用 dag_control(action=\"resume\") 仅重跑受阻步骤、extend 追加补修，或对用户新任务直接调用 dag_run 开启新计划。"
      : "已完成步骤与待复核断点均已保留，调用 dag_control(action=\"resume\", stepId=...) 或整单 resume 可直接从断点接续，无需重跑已完成步骤；写回中断须先核对磁盘或撤回，勿重复写回。";
    return `当前阶段规程（已暂停/失败）：如实说明未完成项、暂停/失败原因或磁盘影响，切勿汇报已完成。${intr}${nextHint}`;
  }
  return null;
}

export function formatActiveRunAnchor(run: RunState | null): string | null {
  if (!run || run.status === "applied" || run.status === "cancelled" || run.status === "completed") return null;
  const { summary, waiting, due } = runProgress(run);
  const prefix = `后台步骤 ${summary}。\n`;
  if (waiting.length) {
    const when = due.length ? `本次先问 ${due.length} 个` : "等自然交互或收尾时合并询问";
    const items = (due.length ? due : waiting).map(formatDecision).join("；");
    return `${prefix}共 ${waiting.length} 个问题，${when}。\n${items}。按对应 stepId 分别调用 dag_control(action="answer", stepId=..., answer=...)。`;
  }
  return prefix + formatDeliveryOutcome(run);
}

export function buildPlaybookBlock(mode: RailsMode, run: RunState | null, maintenanceHint?: string | null, specPath?: string | null): string | null {
  if (mode === "off") return null;
  const lines = [
    PLAYBOOK_OPEN_TAG,
    ROLE_AND_STYLE,
    mode === "strict_coordinator" ? STRICT_MODE_GUIDE : ASSIST_MODE_GUIDE,
    PLANNING_GUIDE,
    ALIGNMENT_GUIDE,
  ];
  if (specPath) {
    lines.push("", `项目需求真源：${specPath}（涉及新功能、改对外行为或需求评审前，先 read 核对冲突/漏项；若为索引型总纲，仅按需再读本次相关的 docs/spec/*.md 子文档；若意图变化先起草最小 diff 经用户确认，绝不私自修改）。`);
  }
  const recentBlock = formatRecentDeliveriesBlock(run);
  if (recentBlock) lines.push("", recentBlock);
  const anchor = formatActiveRunAnchor(run);
  if (anchor) {
    const phaseGuide = formatRunPhaseGuide(run!, mode);
    lines.push("", `当前状态：${anchor}`);
    if (phaseGuide) lines.push(phaseGuide);
  }
  if (maintenanceHint) {
    lines.push("", `项目知识库轻提醒（一次性）：检测到 ${maintenanceHint}；仅在自然合适的时机（绝不打断当前主诉求），顺口用一句话问用户是否需要整理（优先脚本与单一真源文档，触及 AGENTS.md/CLAUDE.md/.omp 须先预览确认）。`);
  }
  lines.push(PLAYBOOK_CLOSE_TAG);
  return lines.join("\n");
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
