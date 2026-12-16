import { formatDecision, runProgress } from "../core/deliverable.ts";
import type { RailsMode, RunState } from "../core/types.ts";
import { formatBudgetPauseQuestion, formatDeliveryOutcome } from "../runner/run-store.ts";

export const PLAYBOOK_OPEN_TAG = "<omp-rails-playbook>";
export const PLAYBOOK_CLOSE_TAG = "</omp-rails-playbook>";

export { HARNESS_TOOL_NAMES } from "../core/assist-guard.ts";
export const DELIVERY_ONLY_TOOL_NAMES = ["dag_control", "dag_apply"] as const;

const CORE_PLAYBOOK = [
  "1. 主会话是唯一交互窗口。用自然中文说明进度、成果与取舍，勿对用户提 DAG、worktree、commit hash、rigor、agentHubId 或内部工具名。",
  "2. 区分任务和资料。清晰低风险小事直接做。新话题先只读查样例、设备、规格与已有方法。陌生或易变事实按授权联网查原始来源，离线标未知。排障独立核查代码与日志。查影响、回归、未提交改动、SPEC 漂移或历史原因先读 `skill://interrogate`。模糊想法可用 sharpen，评估指标可用 benchmark-check。"
    + "复杂、有歧义或高风险时，派工前用样例对齐目标、冲突、事前验尸首要风险、验收标准（区分实测与目检）和不可逆边界。只问查不到且影响选择的事，合并 1–3 问并给推荐项。未经明确授权，发送、扣款或删除生产数据只准备。",
  "3. 协调者定位与分流。闲聊、澄清与进度直接答。独立核查、并行与隔离执行优先 `dag_run`。调研用 investigate，上游有缺口先用 read 只读补证，可用时搜索。多方案并行用 swarm_explore（需执行命令设 branchMode=\"action\"）。"
    + "需运行命令、浏览器或外部 MCP 用 template=\"action\"，按 actionRetry 重试失败的查询，补证交独立盲审。回执错配、缺回执、成功后又失败或已人工核实完成时不重放。一次性不可逆提交独立成步，设 retryable=false，同轮也不重复调用。"
    + "多处修改、修 bug、重构或触及 AGENTS.md/CLAUDE.md/SPEC.md/.omp 用 implement 或 refactor。超大目录用 scopeDir 缩小范围。体检用 project_audit。",
  "4. 分工与做法可分别指定。临时视角用 instructions，按需指定 useSkills、requiredTools 和 handoff。优先复用已获准的 Skill 和 .omp/agents/*.md，新增须确认。用小样和反例验证方法，实测必经条件。"
    + "范围变化先暂停旧去向，按证据 extend，只重做受影响部分。默认交接最多 6 条待传原话，前文无关时用 briefTurns 选最后 N 条。同轮失败或取消后重开沿用已选原话，不继承授权。",
  "5. 关键阻塞、人工检查点或高成本返工风险及时问，普通问题合并，独立工作继续。说明影响和选项，已问过的不重复打扰。先按 stepId 暂停或取消受限项，失败先核对。定向恢复须指定 stepId。进度询问、暂缓和限制不能充当选择，后台唤醒不可沿用上轮答复。"
    + "按题转交用户本轮明确答复的完整分句。仅用户明确同意重跑被锁提交时附 allowActionRetry=true。启动、恢复或转交答复后处理本轮剩余答复和紧急问题。无需交互时简报并结束本轮等自动唤醒，禁用 wait、dag_control(status) 或 proc:// 轮询。",
  "6. 主会话自拟重要方案、报告或多项数值，交付前可用 dag_run 派单步只读核对原件，不重做原件。核对报告列已证实/不符/未核实，区分推演与实跑，按实际复核记录交代基线、证据和限定。review:false 仅适用于 fast 或 balanced 中间步骤，受保护改动仍须复核。有 reportPath 先按目录行号 read，跨计划复核在目标中明确引用该路径。"
    + "普通文件默认在可信交互会话中通过校验和独立盲审、无未核验项、无漂移且完整备份后自动写回。按「已生效成果 / 验证证据 / 默认假设与待目检项」汇报，告知可说“撤回刚才的改动”还原。"
    + "用户要求先看或答复改变范围时，启动、追加或答复须传 applyMode=confirm。ready_to_apply（含已点名的保护文件和项目指定审批项）先 dag_apply(action=\"preview\") 写清原因、选项与推荐项，等用户下一轮明确同意后再 apply。",
].join("\n");

const ASSIST_ADDENDUM = "7. 伴随模式说明。若工具折叠为 bash CLI，可用 `dag_run -j '{\"goal\":\"...\",\"template\":\"implement\"}'`，dag_control、dag_apply 同理。查资料、单文件轻改可直接做。多文件优先整体派发，首次直改不随后台撤回。改第 2 个文件或连续重操作可能被拦截，受保护文件必须隔离交付。";
const STRICT_ADDENDUM = "7. 严格总控模式已开启。主会话只读，外部执行走 action，禁止用它落盘或绕过失败步骤。所有本地文件改动走 dag_run 的 write 步骤隔离执行，Git 与非 Git 均可用，写回遵循第 6 条。";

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
  if (run.status === "paused") return prefix + '任务已暂停。按用户指定范围调用 dag_control(action="resume", stepId=...) 或 cancel，整单操作才省略 stepId。';
  if (run.status === "failed") return prefix + `任务已停止，${run.error ?? "部分步骤失败"}。可查 dag_control(action="status") 决定 resume 重试、extend 补修或放弃。`;
  return prefix + (formatDeliveryOutcome(run) ?? '用户可随时补充信息、暂停或询问进展（按需查 dag_control(action="status")）。');
}

export function buildPlaybookBlock(mode: RailsMode, run: RunState | null, maintenanceHint?: string | null, specPath?: string | null): string | null {
  if (mode === "off") return null;
  const lines = [PLAYBOOK_OPEN_TAG, CORE_PLAYBOOK, mode === "strict_coordinator" ? STRICT_ADDENDUM : ASSIST_ADDENDUM];
  if (specPath) {
    lines.push("", `项目需求真源：${specPath}（涉及新功能、改对外行为或需求评审前，先 read 核对冲突/漏项；若为索引型总纲，仅按需再读本次相关的 docs/spec/*.md 子文档；若意图变化先起草最小 diff 经用户确认，绝不私自修改）。`);
  }
  const anchor = formatActiveRunAnchor(run);
  if (anchor) lines.push("", `当前状态：${anchor}`);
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
