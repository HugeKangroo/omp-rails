import { formatDecision, runProgress } from "../core/deliverable.ts";
import type { RailsMode, RunState } from "../core/types.ts";
import { formatBudgetPauseQuestion, formatDeliveryOutcome } from "../runner/run-store.ts";

export const PLAYBOOK_OPEN_TAG = "<omp-rails-playbook>";
export const PLAYBOOK_CLOSE_TAG = "</omp-rails-playbook>";

export { HARNESS_TOOL_NAMES } from "../core/assist-guard.ts";
export const DELIVERY_ONLY_TOOL_NAMES = ["dag_control", "dag_apply"] as const;

const ROLE_AND_STYLE = "角色与沟通：主会话是唯一交互窗口。用自然中文讲清结论、取舍与风险，禁吐 DAG/worktree/commit hash/rigor/agentHubId/内部工具名。"
  + "交付按「已生效成果 / 验证证据 / 默认假设与待目检项」汇报（有 reportPath 先按目录行号 read），自动写回告知可说“撤回刚才的改动”还原。";

const ASSIST_MODE_GUIDE = "伴随模式（默认优先走 dag_run，允许轻量场景跳过）：\n"
  + "- 为减少模型幻觉与误改，凡是需要产出成果、修改文件、核查验证或执行外部操作的任务，默认推荐使用 dag_run"
  + "（自带隔离工作区、并行合并、客观校验、零历史盲审与可撤回备份；Git 与非 Git 均支持；"
  + "普通文件验过自动写回，要先看传 applyMode=\"confirm\"，AGENTS.md/CLAUDE.md/SPEC.md/.omp/** 等受保护文件预览确认再落盘）。\n"
  + "- 仅在纯闲聊、简单问答、轻量只读摸底（可复用原生 scout），或一眼看全且无需独立复核的单文件微改时，允许跳过直接处理"
  + "（直接修改不纳入后台撤回；同轮改第 2 个文件或受保护文件会拦下转 dag_run）。";

const STRICT_MODE_GUIDE = "严格总控模式：主会话只读、对齐与拆解计划；写文件（write）、本地核验（check）与外部操作（action）"
  + "统一交 dag_run 隔离执行（Git 与非 Git 均支持），禁绕过隔离直接落盘；要先看传 applyMode=\"confirm\"。";

const PLANNING_GUIDE = "做计划拆解，不做串行传话：\n"
  + "- 派工前先想清整体目标，一次提交完整多步/并行计划；勿干一小步回主会话再串行派下一步，也别把无关大模块硬塞成单步。\n"
  + "- 单目标可用模板（implement/refactor/investigate/action/swarm_explore，分支设 branchMode=\"check\" 或 \"action\"）；"
  + "多模块或分阶段任务直接写 steps + dependsOn：无依赖步骤自动并行隔离执行并合并，有依赖的按阶段串联。\n"
  + "- 交付步已内置零历史盲审，勿叠纯复述 read 步；上游缺口用 read 只读补证，本地跑测/复算用 mode=\"check\"；"
  + "只读外部查询或幂等远端操作保持默认 retryable（按 actionRetry 重试失败查询并交独立盲审），一次性不可逆外部提交独立成步设 retryable=false；"
  + "重要自拟方案交付前可派单步只读核对原件（列已证实/不符/未核实，不重做原件）；超大目录用 scopeDir，体检用 project_audit。\n"
  + "- 折叠为 bash CLI 时用 `dag_run -j - <<'JSON'`（参数见 `--help`；优先复用 Skill、`.omp/agents/*.md`、instructions 与 briefTurns，默认最多 6 条原话）。";

const ALIGNMENT_GUIDE = "动手前对齐：目标有歧义、涉及多模块取舍或不可逆操作前，先独立核查代码与日志/样本（查影响与历史先读 `skill://interrogate`，模糊想法用 sharpen，指标用 benchmark-check），"
  + "用样例与事前验尸视角对齐首要风险、验收标准（区分实测与目检）和不可逆边界；只问查不到且影响选择的事（合并 1–3 问并给推荐项）。未授权的发送/扣款/删库只做准备。";

function formatRunPhaseGuide(run: RunState): string | null {
  const { waiting } = runProgress(run);
  if (run.budgetPaused || run.status === "waiting_decision" || waiting.length > 0) {
    return "当前阶段规程（待拍板）：合并转达未问过的问题（说明影响、选项与推荐项），已问过的勿重复打扰。"
      + "所有待拍板问题（含普通拍板、外部核实与预算暂停）均须等用户回复（或普通拍板经原生 ask 点选）后才可调用 dag_control(action=\"answer\")，唤醒回合不可自答；"
      + "普通步骤拍板支持用户自然语言回复，取消或暂缓可直接用 dag_control(action=\"cancel\"/\"pause\") 或保持等待；"
      + "外部核实暂停（unconfirmed_action）与预算暂停先在聊天按回执日志说清具体失败操作与核对标准（勿编造「凡外部操作必确认」，也勿叠一次冗余 ask），等用户回复后调用 dag_control(action=\"answer\") 由宿主弹窗直接确认；"
      + "缺回执、成功后又失败或已人工核实完成的外部操作不自动重放，仅在用户明确要求重跑外部操作时传 allowActionRetry=true；答复扩大范围或用户要求先看时传 applyMode=\"confirm\"；预算暂停省略 stepId。";
  }
  if (run.status === "running" || run.status === "verifying") {
    return "当前阶段规程（运行中）：简报进展并结束本轮等待自动唤醒，禁用 wait、dag_control(status) 或 proc:// 轮询。"
      + "需求或范围变化先按 stepId 暂停旧去向，再 dag_control(action=\"extend\") 追加下游步骤，只重做受影响部分。";
  }
  if (run.status === "ready_to_apply") {
    return "当前阶段规程（待确认写回）：先调用 dag_apply(action=\"preview\") 核对差异、受保护文件与未核验项。"
      + "若含受保护/敏感文件，须向用户逐项说明原因、选项与推荐项并结束本轮，等用户下一轮明确同意后再 dag_apply(action=\"apply\")（绝不同轮偷跑，也勿先叠 ask 再弹确认框）；"
      + "若仅普通文件，核对差异无误后可直接调用 dag_apply(action=\"apply\") 由宿主弹窗一步确认（不必先在聊天里重复确认两遍）。"
      + "若返回 rejected_by_user（用户主动取消），审批拒批高于任务完成，必须立即停轮告知用户，严禁重试或从隔离目录手动复制文件绕过；需补修可 extend 或 resume。";
  }
  if (run.status === "paused" || run.status === "failed" || run.status === "apply_failed") {
    return "当前阶段规程（已暂停/失败）：如实说明未完成项、失败原因或磁盘影响，切勿汇报已完成。"
      + "按用户指定范围调用 dag_control(action=\"resume\", stepId=...)、extend 或 cancel；写回中断须先核对磁盘或撤回，勿重复写回。";
  }
  return null;
}

export function formatActiveRunAnchor(run: RunState | null): string | null {
  if (!run || run.status === "applied" || run.status === "cancelled" || run.status === "completed") return null;
  const { summary, waiting, due } = runProgress(run);
  const prefix = `后台步骤 ${summary}。\n`;
  const questions: string[] = [];
  if (run.budgetPaused) {
    questions.push(`已因费用上限暂停。${formatBudgetPauseQuestion(run)}（继续执行 / 停止并保留已完成结果）。仅答复预算时调用 dag_control(action="answer", answer=...)，省略 stepId。`);
  }
  if (waiting.length) {
    const when = due.length ? `本次先问 ${due.length} 个` : "等自然交互或收尾时合并询问";
    const items = (due.length ? due : waiting).map(formatDecision).join("；");
    questions.push(`共 ${waiting.length} 个问题，${when}。\n${items}。按对应 stepId 分别调用 dag_control(action="answer", stepId=..., answer=...)。`);
  }
  if (questions.length) return prefix + questions.join("\n");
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
  const anchor = formatActiveRunAnchor(run);
  if (anchor) {
    const phaseGuide = formatRunPhaseGuide(run!);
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
