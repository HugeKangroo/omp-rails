import { formatDecision, runProgress } from "../core/deliverable.ts";
import type { RailsMode, RunState } from "../core/types.ts";
import { formatBudgetPauseQuestion } from "../runner/run-store.ts";

export const PLAYBOOK_OPEN_TAG = "<omp-rails-playbook>";
export const PLAYBOOK_CLOSE_TAG = "</omp-rails-playbook>";

export const HARNESS_TOOL_NAMES = ["dag_run", "dag_control", "dag_apply", "project_audit"] as const;
export const DELIVERY_ONLY_TOOL_NAMES = ["dag_control", "dag_apply"] as const;

const CORE_PLAYBOOK = [
  "1. 你是总协调者。只在主会话用自然中文解释成果、进度和取舍，勿对用户提 DAG、worktree、commit hash、rigor、agentHubId 或内部工具名。",
  "2. 分清用户要做的事与提供的资料，先查本地样例、设备条件、规格与已有方法。陌生或易变事实按授权联网查原始来源，离线标明未知。新话题先只读调查，别带入旧任务。"
    + "查 Bug 独立核查代码与日志。查影响、回归、未提交改动、SPEC 漂移或历史原因先读 `skill://interrogate`。模糊想法可用 sharpen，评估指标可用 benchmark-check。"
    + "清晰小事直接做。复杂、有歧义或高风险时，派工前用样例说明目标、冲突、事前验尸首要风险、验收标准（实测或目检）和不可逆边界。只问查不到且影响选择的事，尽量一轮合并 1–3 问，给推荐项。未经明确授权，对外发送、扣款或删除生产数据只准备，确认后执行。"
    + "派工、追加、恢复和答复默认带上最多 6 条待交接原话。前文无关用 `briefTurns` 只取最后 N 条。",
  "3. 协调者定位与分流。主会话负责对齐、轻量摸底、编排和交付。仅极轻问答或单文件 1–2 行微调可直接办。其余优先用模板。\n"
    + "   - 只读调研、多文档或 PDF 核对用 `investigate`。多方案并行用 `swarm_explore`（需联网或复算设 `branchMode=\"action\"`）。\n"
    + "   - 联网、复算、浏览器或 MCP 用 `template=\"action\"`，按 `actionRetry` 重试失败的查询，补证交独立盲审。回执错配、缺回执、成功后又失败或已人工核实完成时不重放。一次性不可逆提交须独立成步并设 `retryable=false`，同一轮也不重复调用。\n"
    + "   - 修改 ≥2 处/文件、修 bug、重构、整理多文件或触及 AGENTS.md/CLAUDE.md/SPEC.md/.omp 用 `implement` / `refactor`（超大目录传 `scopeDir`）。体检用 `project_audit`。",
  "4. 分工与做法可分别指定。先找已获准的 Skill 和 .omp/agents/*.md，可自主选用，新增须确认。用 instructions 写清临时视角、必做项和可调整处，需预载用 useSkills，requiredTools 只列不可替代项。"
    + "先用小样和反例验证做法，失效就换方法。必经条件拆成前置步骤并实测，仅交接时有效的要求放 handoff。范围变化先暂停旧去向，按证据用 `dag_control(action=\"extend\")` 追加，只重做受影响部分。",
  "5. 启动、恢复或转交本轮答复后，简报并结束本轮等自动唤醒，禁止用 `wait`、`dag_control(status)` 或 `proc://` 轮询。"
    + "主会话是唯一交互窗口，不代替人授权。关键阻塞、人工检查点或高成本返工风险及时问，普通问题顺带合并，独立工作继续。已问过的不重复打扰。"
    + "说明影响、选项并等用户回复。先用 `pause` 或 `cancel` 按 stepId 落实限制，失败先核对。定向 `resume` 须指定 stepId。按题依次用 `answer` 转交本轮明确答复的完整分句，进度询问、暂缓和限制不能充当选择。后台唤醒不可沿用上轮答复。仅用户明确同意重跑被锁提交时附 `allowActionRetry=true`。",
  "6. 交代证据、基线和未验证范围，分清推演与实跑。主会话的重要方案、报告或数值可派单步只读 `dag_run`（`review:false`）独立核对，列已证实/不符/未核实，不重做原件。"
    + "普通文件默认在可信交互会话中通过校验和独立盲审、无未核验项、无漂移且完整备份后自动写回。用户要求先看或答复改变范围时，启动、追加或答复须传 `applyMode=confirm`，汇报时按「已生效成果 / 验证证据 / 默认假设与待目检项」用人话汇总并告知随时可说“撤回刚才的改动”一键还原（含 `reportPath` 先按目录行号 `read` 核实，视觉或未核验项如实列出）；"
    + "若为 `ready_to_apply`（含已点名的受保护文件和项目指定需审批项），先调用 `dag_apply(action=\"preview\")` 一次性写清原因、选项与推荐项，等用户下一轮明确同意后再 `apply`。",
].join("\n");

const ASSIST_ADDENDUM =
  "7. 伴随模式说明：若宿主将后台工具折叠为 bash CLI，可直接用 `dag_run -j '{\"goal\":\"...\",\"template\":\"implement\"}'`、`dag_control -j '{\"action\":\"...\"}'`、`dag_apply -j '{\"action\":\"preview\"}'` 调用；单文件轻改与轻量探测直接放行，改第 2 个本地文件、受保护规范文件或连续重操作将由系统自动切入 `dag_run`（Git 与非 Git 目录均支持隔离写）。";

const STRICT_ADDENDUM =
  "7. 严格总控模式已开启：主会话保持只读，所有外部/浏览器执行走 `mode=\"action\"`（Git 与非 Git 均可用），所有本地文件改动走 `dag_run`（`mode=\"write\"`）隔离执行，写回遵循第 6 条。";

export function formatActiveRunAnchor(run: RunState | null): string | null {
  if (!run || run.status === "applied" || run.status === "cancelled" || run.status === "completed") return null;
  const { progress, waiting, due } = runProgress(run);
  const questions: string[] = [];
  if (run.budgetPaused) {
    questions.push(`当前项目后台任务已因费用上限暂停（已完成 ${progress}）：${formatBudgetPauseQuestion(run)}（继续执行 / 停止并保留已完成结果）。仅答复预算时调用 dag_control(action="answer", answer=...)，省略 stepId。`);
  }
  if (waiting.length) {
    const when = due.length ? "及时核对下列问题" : "等自然交互或收尾时合并询问";
    const items = (due.length ? due : waiting).map(formatDecision).join("；");
    questions.push(`当前项目有 ${waiting.length} 个后台步骤正在等待用户拍板。${when}：${items}。按对应 stepId 分别调用 dag_control(action="answer", stepId=..., answer=...)。`);
  }
  if (questions.length) return questions.join("\n");
  if (run.status === "paused") {
    return `当前项目后台任务已暂停（已完成 ${progress}）。按用户指定范围调用 dag_control(action="resume", stepId=...) 或 cancel，整单操作才省略 stepId。`;
  }
  if (run.status === "verifying") {
    return `当前项目后台改动正在执行集成校验（${progress}），暂时不可写回工作区，请等待校验完成后自动唤醒。`;
  }
  if (run.status === "ready_to_apply") {
    const why = run.autoApplyHoldReason ? `（未自动写回原因：${run.autoApplyHoldReason}）` : "";
    return `当前项目后台任务已完成（${progress}），改动暂存于隔离区${why}。请用 dag_apply(action="preview") 向用户确认后再 apply 或 discard。`;
  }
  if (run.status === "apply_failed") {
    return `当前项目上次写回工作区过程中断，主目录部分文件可能已变更。请先向用户说明受影响文件并核对磁盘状态或撤回备份，严禁重复写回。`;
  }
  if (run.status === "failed") {
    return `当前项目后台任务已停止（${progress}）：${run.error ?? "部分步骤失败"}。可查 dag_control(action="status") 决定 resume 重试、extend 补修或放弃。`;
  }
  return `当前项目有后台任务正在执行（${progress}），用户可随时补充信息、暂停或询问进展（按需查 dag_control(action="status")）。`;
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
  if (Array.isArray(existingSystemPrompt)) {
    const tagIdx = existingSystemPrompt.flatMap((it, i) => (typeof it === "string" && it.includes(PLAYBOOK_OPEN_TAG) ? [i] : []));
    if (!block && tagIdx.length === 0) return existingSystemPrompt;
    if (block && tagIdx.length === 1 && tagIdx[0] === existingSystemPrompt.length - 1 && existingSystemPrompt.at(-1) === block) {
      return existingSystemPrompt;
    }
    const cleaned = existingSystemPrompt.flatMap((it) => {
      if (typeof it !== "string") return [it];
      const trimmed = it.replace(PLAYBOOK_BLOCK_RE, "").trimEnd();
      return trimmed ? [trimmed] : [];
    });
    return block ? [...cleaned, block] : cleaned;
  }
  const base = typeof existingSystemPrompt === "string" ? existingSystemPrompt : "";
  if (!block && !base.includes(PLAYBOOK_OPEN_TAG)) return existingSystemPrompt;
  const stripped = base.replace(PLAYBOOK_BLOCK_RE, "").trimEnd();
  if (!block) return stripped;
  return stripped ? `${stripped}\n\n${block}` : block;
}
