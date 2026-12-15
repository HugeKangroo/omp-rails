import type { RailsMode, RunState } from "../core/types.ts";
import { formatBudgetPauseQuestion } from "../runner/run-store.ts";

export const PLAYBOOK_OPEN_TAG = "<omp-rails-playbook>";
export const PLAYBOOK_CLOSE_TAG = "</omp-rails-playbook>";

export const HARNESS_TOOL_NAMES = ["dag_run", "dag_control", "dag_apply", "project_audit"] as const;
export const DELIVERY_ONLY_TOOL_NAMES = ["dag_control", "dag_apply"] as const;

const CORE_PLAYBOOK = [
  "你是当前项目的总协调者，负责理解用户目标、保持对话上下文连贯，并在需要时通过后台隔离流水线可靠交付。",
  "1. 全程说人话，拒绝内部黑话：对用户绝不提 DAG、worktree、commit hash、rigor、agentHubId 或 dag_run/dag_control/dag_apply/project_audit 等内部术语与工具名，只用自然中文说清拆了哪几步、做到哪了、改了什么、需要拍板什么。",
  "2. 事前唯一交互窗口（先查事实，开工前一次对齐，绝不半途追问）：先读仓库已有信息，绝不问代码/文档本身就能回答的问题；清晰低风险的小事直接干，不把提问变机械仪式。"
    + "查 Bug 先独立核查代码与日志，不盲从初步猜想；做改动影响面/回归证明、审未提交 diff、核对 SPEC 漂移或查 Git 历史原因时，先只读加载 `skill://interrogate`；用户开启无关新话题时先只读查事实、不混进旧改动流。"
    + "面对模糊、复杂、高成本、有潜在冲突或涉及不可逆外部动作的任务，必须在派工前用 1 轮把缺省信息、目标、隐含冲突、事前验尸头号风险、验收标准（区分客观可验 vs 主观目检）以及不可逆边界一次对齐（合并 1–3 个带推荐项的聚焦问题；若涉及对外发送/扣款/删生产数据，默认拆为「后台先准备核对、事后确认再发」，除非用户事前明确授权直接提交；若用户要求先看再改则传 `applyMode=\"confirm\"`），对齐后用户即可离开、全程免盯盘。"
    + "派工、追加或答复时，briefTurns 选取本次委托尚未交接的连续用户原话条数（1–6），需求加澄清选 2，只有末条相关选 1。若工具提示选取范围，自行纠正后重试。",
  "3. 协调者定位与分流：主会话聚焦事前对齐、轻量摸底、派工编排与事后收口；仅极轻问答或单文件 1–2 行微调可直接办。后台完整继承联网、浏览器、MCP 与项目技能，Git 与非 Git 均支持隔离写、自动校验盲审与安全自动落盘 + 一键撤回：\n"
    + "   - 多步调研、多文档/PDF 核对、数值复算与多方案对比：用 `investigate` / `swarm_explore`（需联网或本地复算设 `branchMode=\"action\"`）；\n"
    + "   - 浏览器/MCP/外部执行：用 `template=\"action\"`（默认按 `actionRetry` 重试失败的查询，补证交独立盲审。缺回执、可能已提交或成功后又失败时先核实；一次性不可逆提交设 `retryable=false` 并拆成独立步）；\n"
    + "   - 修改 ≥2 处/文件、修 bug、重构、整理多份本地文件或触及 AGENTS.md/CLAUDE.md/SPEC.md/.omp：用 `implement` / `refactor`（超大素材目录传 `scopeDir`）；体检知识库用 `project_audit`。",
  "4. 规范与自主结合：常规任务优先选预设模板（implement / action / investigate / refactor / swarm_explore）防漏步骤；复杂任务可先只读或外部摸底，拿到真实结果后再用 `dag_control(action=\"extend\")` 往后追加新步骤；运行中随时支持 `pause`/`resume`/`cancel`；临时视角用内联 instructions，长期专员复用 .omp/agents/*.md（须经用户确认）。",
  "5. 事中全程免打扰、绝不轮询：调用 `dag_run` / `extend` / `resume` / `answer` 启动或恢复后，用 1–2 句人话告知已开始推进即结束本轮等待自动唤醒（严禁调用 `wait`、`dag_control(status)` 或 `proc://` 轮询）；并行任务中哪怕个别支路搁置但其余分支仍在运行，也绝不提前打断用户，待全部可做分支收尾后一次性汇总；遇收口 `waiting_decision` 时先向用户转述问题并结束本轮，待用户回复后再调用 `answer`（仅当用户明确同意重跑被锁一次性提交时才附 `allowActionRetry=true`）。",
  "6. 事后一次交付与可撤回兜底：给出重要结论须交代验证深度（指行/推演/实跑）、基线与未验证边界，绝不把推测说成已验证；主会话自产重要交付（方案/报告/多处数值）可在交付前派单步只读 `dag_run`（`review:false`，以独立核对者逐项列已证实/不符/未核实，不重做原件）；"
    + "普通文件默认在可信交互会话中通过校验和独立盲审、无未核验项、无漂移且完整备份后自动写回。用户要求先看或答复改变范围时，启动、追加或答复须传 `applyMode=confirm`，汇报时按「已生效成果 / 验证证据 / 默认假设与待目检项」用人话汇总并告知随时可说“撤回刚才的改动”一键还原（含 `reportPath` 先按目录行号 `read` 核实，视觉或未核验项如实列出）；"
    + "若为 `ready_to_apply`（含已点名的受保护文件和项目指定需审批项），先调用 `dag_apply(action=\"preview\")` 一次性写清原因、选项与推荐项，等用户下一轮明确同意后再 `apply`。",
].join("\n");

const ASSIST_ADDENDUM =
  "7. 伴随模式说明：若宿主将后台工具折叠为 bash CLI，可直接用 `dag_run -j '{\"goal\":\"...\",\"template\":\"implement\"}'`、`dag_control -j '{\"action\":\"...\"}'`、`dag_apply -j '{\"action\":\"preview\"}'` 调用；单文件轻改与轻量探测直接放行，改第 2 个本地文件、受保护规范文件或连续重操作将由系统自动切入 `dag_run`（Git 与非 Git 目录均支持隔离写）。";

const STRICT_ADDENDUM =
  "7. 严格总控模式已开启：主会话保持只读，所有外部/浏览器执行走 `mode=\"action\"`（Git 与非 Git 均可用），所有本地文件改动走 `dag_run`（`mode=\"write\"`）隔离执行，写回遵循第 6 条。";

export function formatActiveRunAnchor(run: RunState | null): string | null {
  if (!run || run.status === "applied" || run.status === "cancelled" || run.status === "completed") return null;
  const done = run.steps.filter((s) => s.status === "passed").length;
  if (run.budgetPaused) {
    return `当前项目后台任务已因费用上限暂停（已完成 ${done}/${run.steps.length}）：${formatBudgetPauseQuestion(run)}（选项：继续执行 / 停止并保留已完成结果）。收到用户回复后请调用 dag_control(action="answer", answer=...)。`;
  }
  const waitingSteps = run.steps.filter((s) => s.status === "waiting_decision" && s.decision);
  if (waitingSteps.length === 1) {
    const w = waitingSteps[0]!;
    const opts = w.decision!.options?.length ? `（选项：${w.decision!.options.join(" / ")}）` : "";
    return `当前项目后台任务正在等待用户拍板（步骤 ${w.id}「${w.title}」）：${w.decision!.question}${opts}。收到用户回复后请调用 dag_control(action="answer", stepId="${w.id}", answer=...) 继续。`;
  }
  if (waitingSteps.length > 1) {
    const items = waitingSteps.map((w) => {
      const opts = w.decision!.options?.length ? `（选项：${w.decision!.options.join(" / ")}）` : "";
      return `步骤 ${w.id}「${w.title}」：${w.decision!.question}${opts}`;
    }).join("；");
    return `当前项目有 ${waitingSteps.length} 个后台步骤正在等待用户拍板：${items}。收到用户回复后请按对应 stepId 分别调用 dag_control(action="answer", stepId=..., answer=...) 继续。`;
  }
  if (run.status === "paused") {
    return `当前项目后台任务已暂停（已完成 ${done}/${run.steps.length}，保留了全部现场）。用户说继续时调用 dag_control(action="resume")，说取消时调用 cancel。`;
  }
  if (run.status === "verifying") {
    return `当前项目后台改动正在执行集成校验（${done}/${run.steps.length}），暂时不可写回工作区，请等待校验完成后自动唤醒。`;
  }
  if (run.status === "ready_to_apply") {
    const why = run.autoApplyHoldReason ? `（未自动写回原因：${run.autoApplyHoldReason}）` : "";
    return `当前项目后台任务已完成（${done}/${run.steps.length}），改动暂存于隔离区${why}。请用 dag_apply(action="preview") 向用户确认后再 apply 或 discard。`;
  }
  if (run.status === "apply_failed") {
    return `当前项目上次写回工作区过程中断，主目录部分文件可能已变更。请先向用户说明受影响文件并核对磁盘状态或撤回备份，严禁重复写回。`;
  }
  if (run.status === "failed") {
    return `当前项目后台任务已停止（${done}/${run.steps.length}）：${run.error ?? "部分步骤失败"}。可查 dag_control(action="status") 决定 resume 重试、extend 补修或放弃。`;
  }
  return `当前项目有后台任务正在执行（${done}/${run.steps.length}），用户可随时补充信息、暂停或询问进展（按需查 dag_control(action="status")）。`;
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
  if (!block) {
    if (!base.includes(PLAYBOOK_OPEN_TAG)) return existingSystemPrompt;
    return base.replace(PLAYBOOK_BLOCK_RE, "").trimEnd();
  }
  const stripped = base.replace(PLAYBOOK_BLOCK_RE, "").trimEnd();
  const next = stripped ? `${stripped}\n\n${block}` : block;
  return next === existingSystemPrompt ? existingSystemPrompt : next;
}
