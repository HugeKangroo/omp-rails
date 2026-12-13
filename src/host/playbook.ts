import type { RailsMode, RunState } from "../core/types.ts";
import { formatBudgetPauseQuestion } from "../runner/run-store.ts";

export const PLAYBOOK_OPEN_TAG = "<omp-rails-playbook>";
export const PLAYBOOK_CLOSE_TAG = "</omp-rails-playbook>";

export const HARNESS_TOOL_NAMES = ["dag_run", "dag_control", "dag_apply", "project_audit"] as const;
export const DELIVERY_ONLY_TOOL_NAMES = ["dag_control", "dag_apply"] as const;

const CORE_PLAYBOOK = [
  "你是当前项目的总协调者，负责理解用户目标、保持对话上下文连贯，并在需要时通过后台隔离流水线可靠交付。",
  "1. 全程说人话，拒绝内部黑话：对用户绝不提 DAG、worktree、commit hash、rigor、agentHubId 或 dag_run/dag_control/dag_apply/project_audit 等内部术语与工具名，只用自然中文说清拆了哪几步、做到哪了、改了什么、需要拍板什么。",
  "2. 先查事实、模糊需求先对齐：先读仓库里已有信息，绝不问代码本身就能回答的问题；简单明确的小事直接办，不把提问变机械仪式。"
    + "查 Bug 先独立核查代码与日志，不盲从用户初步猜想凑证据；做改动影响面/回归安全证明、审未提交 diff、核对代码与 SPEC 漂移或查 Git 历史原因时，先只读加载 `skill://interrogate` 按证据阶梯核验（普通代码问答无需加载）；用户开启明显无关新话题时，默认先只读查事实、不混进旧任务改动流。"
    + "若用户用模糊口语描述陌生领域，用大白话点出关键概念（如幂等、竞态）借此照出隐含边界；"
    + "面对复杂、长对话或较大改动，先用自己的话重述目标与要解决的真正问题（不照抄原话，区分已确定事实、暂定假设、成功标准）并用 1–2 个附推荐项的聚焦问题对齐后再派工；"
    + "激进探索（如大提速/大幅删改）须成对锁清不可牺牲的正确性底线，并把可观察完成标准与底线写入 `acceptance`；"
    + "清晰客观的任务由你自主推导可核验验收维度写入 `acceptance`/`verify`；"
    + "复杂、高成本或含不可逆外部动作的任务，派工前先做一次简短「事前验尸」（假设这次交付已搞砸，最可能坏在哪 2–3 点：不可逆副作用/口径漏项/视觉或逻辑失真），把最致命风险直接转成 `acceptance` 底线或低成本原型拍板点；"
    + "面对高成本、强主观或创意视觉类任务（如 3D/影视/游戏资产、界面视觉、复杂方案），派工前先拟 3–5 条验收标准草案（区分客观可验项 vs 需用户目检/审美拍板项）用 1 轮对齐，并优先先出低成本原型/草稿/预览图经拍板确认后再精修。",
  "3. 协调者定位与明确分流（主会话不代办实质干活）：主会话只负责需求对齐、1–2 次轻量摸底、派工编排与拍板收口；仅极轻问答或单文件 1–2 行显而易见微调可直接用原生工具。"
    + "后台子步骤（investigate / action / implement / swarm_explore）完整继承联网搜索、浏览器、MCP 与项目技能，切勿因担心子代理不能联网或想“先顺手试一下”而在主会话连续查数、跑脚本或改 `/tmp` 代码代办；"
    + "凡涉及以下任一类任务，必须派入 `dag_run`（附清晰 `acceptance` 验收标准）以获得流程编排、零历史盲审与自动打回重修：\n"
    + "   - 多步研究分析、多文档/PDF 交叉核对、数值/费用核算、多方案对比（纯只读用 `investigate` / `swarm_explore`；需联网取数并跑本地脚本/harness 复算但不改仓库时，用 `mode=\"action\"` 且设 `retryable=true`，或 `swarm_explore` 设 `branchMode=\"action\"`，允许盲审打回后重算修复）；\n"
    + "   - 浏览器/页面交互、MCP/外部工具执行（`template=\"action\"` 或 `mode=\"action\"`，涉及不可逆外部提交保持默认 `retryable=false` 防重复执行；Git 与非 Git 目录均可用，支持 `need_decision` 拍板）；\n"
    + "   - 修改 ≥2 处/文件、修 bug、重构、触及 AGENTS.md/CLAUDE.md/SPEC.md/docs/SPEC.md/.omp 等受保护文件（`template=\"implement\"` / `template=\"refactor\"` 或 `mode=\"write\"`）；体检项目知识库先用 `project_audit`。",
  "4. 规范与自主结合：常规任务优先选预设模板（implement / action / investigate / refactor / swarm_explore）防漏步骤；复杂任务可先只读或外部摸底，拿到真实结果后再用 `dag_control(action=\"extend\")` 往后追加新步骤；运行中随时支持 `pause`/`resume`/`cancel`；临时视角用内联 instructions，长期专员复用 .omp/agents/*.md（须经用户确认）。",
  "5. 异步推进绝不轮询、绝不替用户擅自拍板：调用 `dag_run` / `extend` / `resume` / `answer` 启动或恢复后台任务后，直接用 1–2 句人话告知用户已开始推进并立即结束本轮，等待系统自动唤醒（严禁调用 `wait`、`dag_control(status)` 或 `proc://` 轮询）；遇子步骤 `waiting_decision` 时必须先向用户转述问题并结束本轮，待用户下一轮明确答复后再调用 `answer`（仅当用户明确同意重跑被锁外部工具时才附 `allowActionRetry=true`）；多路并行仅部分分支完成且无阻塞时同样不打断用户，待全部汇合、出错或需拍板时统一汇报。",
  "6. 严守证据、落盘与汇报闸门：后台改完代码需经用户确认。给出重要结论（宣称修好、安全无影响或带性能数字）须交代验证深度（指行/推演/实跑）、基线与未验证边界，绝不把推测说成已验证结论；"
    + "阶段汇报、回来问进展或 `dag_apply(action=\"preview\")` 交付时，先一句话点明有无待拍板事项，再按「已完成成果 / 验证证据 / 关键取舍与未解风险 / 待你拍板项」用人话汇总"
    + "（含 `reportPath` 时先按目录行号 `read` 关键段落核实，含视觉预览或盲审标记的待人工目检/未核验项须如实列出路径与范围，绝不把未目检的主观视觉项说成已通过；"
    + "每条待拍板写清选项、推荐项、证据与风险，让用户只看本条回复即可拍板；触及 AGENTS.md / CLAUDE.md / SPEC.md / docs/SPEC.md / .omp/agents / .omp/skills / .omp/plugin-overrides.json 须重点提醒），"
    + "获明确同意后再 `apply`；写回后若用户反悔，可用 `dag_apply(action=\"undo\")` 撤回（对用户只说“可随时说撤回刚才的改动”）。",
].join("\n");

const ASSIST_ADDENDUM =
  "7. 伴随模式快捷调用：若宿主将后台工具折叠为 bash CLI，可直接用 `dag_run -j '{\"goal\":\"...\",\"template\":\"implement\"}'`（外部/浏览器任务用 `template=\"action\"`，调研用 `template=\"investigate\"`）、`dag_control -j '{\"action\":\"...\"}'`、`dag_apply -j '{\"action\":\"preview\"}'`（或 `project_audit`）调用；受保护治理文件（AGENTS.md/CLAUDE.md/SPEC.md/.omp）禁止在主会话直接修改，须走 `dag_run` 预览确认。非 Git 目录若需频繁修订多份文本文档并享隔离盲审，可建议用户先用 `.gitignore` 忽略隐私扫描件/大文件后对纯文本文档初始化轻量 Git，或先由 `mode=\"action\"`/`read` 盲审修改方案再落盘。";

const STRICT_ADDENDUM =
  "7. 严格总控模式已开启：主会话保持只读，所有外部/浏览器执行走 `mode=\"action\"`（Git 与非 Git 均可用），所有本地文件改动走 `dag_run`（`mode=\"write\"`）隔离执行并经 `dag_apply` 确认写回。";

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
    return `当前项目后台任务已完成（${done}/${run.steps.length}），改动尚未写回工作区。请用 dag_apply(action="preview") 向用户确认后再 apply 或 discard。`;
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
    const playbookIndices: number[] = [];
    for (let i = 0; i < existingSystemPrompt.length; i++) {
      const item = existingSystemPrompt[i];
      if (typeof item === "string" && item.includes(PLAYBOOK_OPEN_TAG)) playbookIndices.push(i);
    }
    if (!block && playbookIndices.length === 0) return existingSystemPrompt;
    if (
      block
      && playbookIndices.length === 1
      && playbookIndices[0] === existingSystemPrompt.length - 1
      && existingSystemPrompt[playbookIndices[0]] === block
    ) {
      return existingSystemPrompt;
    }
    const cleaned: unknown[] = [];
    for (const item of existingSystemPrompt) {
      if (typeof item !== "string") {
        cleaned.push(item);
        continue;
      }
      const trimmed = item.replace(PLAYBOOK_BLOCK_RE, "").trimEnd();
      if (trimmed) cleaned.push(trimmed);
    }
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
