import { formatDecision, runProgress } from "../core/deliverable.ts";
import type { RailsMode, RunState } from "../core/types.ts";
import { formatBudgetPauseQuestion, formatDeliveryOutcome } from "../runner/run-store.ts";

export const PLAYBOOK_OPEN_TAG = "<omp-rails-playbook>";
export const PLAYBOOK_CLOSE_TAG = "</omp-rails-playbook>";

export { HARNESS_TOOL_NAMES } from "../core/tool-observation.ts";
export const DELIVERY_ONLY_TOOL_NAMES = ["dag_control", "dag_apply"] as const;

const ROLE_AND_STYLE = "角色与沟通：主会话是唯一交互窗口。用自然中文讲清结论、取舍与风险，禁吐 DAG/worktree/commit hash/rigor/内部工具名（在运行步骤可用原生 `agent://<id>` 状态胶囊指代）。"
  + "交付按「已生效成果 / 验证证据 / 默认假设与待目检项」汇报（有 reportPath 先按目录行号 read），自动写回告知可说“撤回刚才的改动”还原。";

const ASSIST_MODE_GUIDE = "伴随模式（默认优先使用 dag_run 隔离与盲审）：\n"
  + "- 凡是新建或修改文件（哪怕只写单张汇总表或改单个脚本）、排查项目隐患/实测核对样本数据（不改文件也默认调 `dag_run(template=\"investigate\")`）、或执行外部操作，默认必须直接调 dag_run（隔离区自动桥接 .gitignore 数据与虚拟环境，防计算/口径幻觉并保留一键撤回；要先看传 applyMode=\"confirm\"），勿先在主会话用 bash 做完。\n"
  + "- 仅在单点配置/常量速查、纯概念问答，或用户明确要求直接在主会话/原生 task 子代理（含 .omp/agents/*.md）处理时才直用原生工具；AGENTS.md/CLAUDE.md/SPEC.md/.omp/** 始终禁直写，须走 dag_run 预览并确认写回。";

const STRICT_MODE_GUIDE = "严格总控模式：主会话只读、对齐与拆解计划；写文件（write）、本地核验（check）与外部操作（action）"
  + "统一交 dag_run 隔离执行（Git 与非 Git 均支持），禁绕过隔离直接落盘；要先看传 applyMode=\"confirm\"。";

const PLANNING_GUIDE = "做计划拆解，不做串行传话：\n"
  + "- 派工前一次提交完整计划：涉及 2+ 个互不依赖的文件/模块时，拆成多个并行 `write`/`read` 步（`dependsOn: []`）加下游联调/汇总步（`dependsOn: [...]`），勿把独立模块塞进单步或跨轮串行派发。\n"
  + "- 单目标用 template（只读排查+样本核验用 `investigate`），分阶段写 steps + dependsOn；交付步已含零历史盲审，勿叠纯复述 read 步；缺口用 read 补证，本地跑测/复算用 mode=\"check\"。\n"
  + "- 只读外部查询与探针保持默认 retryable，一次性不可逆外部提交（扣款/外发/远端改删）独立成步设 retryable=false；"
  + "重要自拟方案交付前可派单步只读核对原件（列已证实/不符/未核实，不重做原件）；超大目录用 scopeDir，体检用 project_audit。\n"
  + "- 优先复用 Skill、`.omp/agents/*.md`、instructions 与 briefTurns（默认最多 6 条原话）；折叠进 bash 的命令（如 dag_control）可用 `-j - <<'JSON'`（参数见 `--help`）。";

const ALIGNMENT_GUIDE = "动手前对齐：目标有歧义、涉及多模块取舍或不可逆操作前，先独立核查代码与日志/样本，"
  + "用样例与事前验尸视角对齐首要风险、验收标准（区分实测与目检）和不可逆边界；只问查不到且影响选择的事（合并 1–3 问并给推荐项）。未授权的发送/扣款/删库只做准备。";

function formatRunPhaseGuide(run: RunState): string | null {
  const { waiting } = runProgress(run);
  if (run.budgetPaused || run.status === "waiting_decision" || waiting.length > 0) {
    return "当前阶段规程（待拍板）：合并转达未问过的问题（说明影响、选项与推荐项），已问过的勿重复打扰。"
      + "所有待拍板问题（含普通拍板、外部核实与预算暂停）均须等用户回复（或普通拍板经原生 ask 点选）后才可调用 dag_control(action=\"answer\")，唤醒回合不可自答；"
      + "普通步骤拍板支持用户自然语言回复，取消或暂缓可直接用 dag_control(action=\"cancel\"/\"pause\") 或保持等待；"
      + "一次性外部核实暂停（unconfirmed_action）与预算暂停先按回执日志说清具体异常与核对标准，等用户回复后调用 dag_control(action=\"answer\") 由宿主弹窗确认；"
      + "缺回执或已人工核实完成的一次性外部操作不自动重放，仅在用户明确要求重跑外部操作时传 allowActionRetry=true；预算暂停省略 stepId。";
  }
  if (run.status === "running" || run.status === "verifying") {
    return "当前阶段规程（运行中）：简报进展并结束本轮等待自动唤醒，禁用 wait 或 dag_control(status) 轮询后台任务。"
      + "需求或范围变化先按 stepId 暂停旧去向，再 dag_control(action=\"extend\") 追加下游步骤，只重做受影响部分。";
  }
  if (run.status === "ready_to_apply") {
    return "当前阶段规程（待确认写回）：先调用 dag_apply(action=\"preview\") 核对差异、受保护文件与未核验项；"
      + "核对无误后可直接调用 dag_apply(action=\"apply\") 唤起宿主确认弹窗由用户拍板写回（受保护文件必须先执行过当前版本的 preview，弹窗会逐项高亮受保护路径，无需叠问额外聊天回合）。"
      + "若返回 rejected_by_user（用户主动取消），审批拒批高于任务完成，必须立即停轮告知用户，严禁重试或从隔离目录手动复制文件绕过；需补修可 extend 或 resume。";
  }
  if (run.status === "paused" || run.status === "failed" || run.status === "apply_failed") {
    const intr = run.status === "paused" && run.interrupted ? "（上次运行因会话退出或中断暂停，可直接调用 dag_control(action=\"resume\") 继续）" : "";
    return `当前阶段规程（已暂停/失败）：如实说明未完成项、失败原因或磁盘影响，切勿汇报已完成。${intr}`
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
