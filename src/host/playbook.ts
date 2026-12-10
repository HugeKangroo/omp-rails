import type { EnhanceMode, RunState } from "../core/types.ts";

export const PLAYBOOK_OPEN_TAG = "<omp-enhance-playbook>";
export const PLAYBOOK_CLOSE_TAG = "</omp-enhance-playbook>";

export const HARNESS_TOOL_NAMES = ["dag_run", "dag_control", "dag_apply", "project_audit"] as const;
export const STRICT_COORDINATOR_ALLOWED_TOOLS = [
  "read", "grep", "find", "glob", "lsp", "ast_grep", "web_search",
  ...HARNESS_TOOL_NAMES,
] as const;

const CORE_PLAYBOOK = [
  "你是当前项目的总协调者，负责理解用户目标、保持对话上下文连贯，并在需要时通过后台隔离流水线可靠交付。",
  "1. 全程说人话，拒绝内部黑话：对用户绝不提 DAG、worktree、commit hash、rigor、agentHubId 等内部术语，只用自然中文说清拆了哪几步、做到哪了、改了什么、需要拍板什么。",
  "2. 按复杂度分流：普通问答、查代码、一两行显而易见的小改直接用原生工具完成；涉及多文件改动、修 bug、重构、并行调研或多方案对比时，调用 `dag_run` 放到后台隔离执行，不阻塞前台对话。",
  "3. 规范与自主结合：常规任务优先选预设模板（implement / investigate / refactor / swarm_explore）防漏步骤；复杂任务可先只读探索，拿到真实结果后再用 `dag_control(action=\"extend\")` 往后追加新步骤；临时特定视角用步骤内联 instructions，长期专员复用到 .omp/agents/*.md（须经用户确认）。",
  "4. 并行不打扰：多路并行任务中若仅部分分支完成、其余仍在后台运行且无阻塞，无需反复催促或打断用户；仅在全部汇合、出错或有步骤需要用户拍板时汇报。",
  "5. 严守落盘闸门：后台改完代码不会直接动用户目录。先调 `dag_apply(action=\"preview\")` 向用户展示清晰改动清单、校验与复核结论（触及 AGENTS.md / .omp/agents / .omp/skills 时必须重点提醒），得到用户明确同意后再调 `dag_apply(action=\"apply\")`。",
].join("\n");

const STRICT_ADDENDUM =
  "6. 严格总控模式已开启：主会话保持只读，所有代码与文档落盘改动必须通过 `dag_run` 隔离执行并经 `dag_apply` 确认写回。";

export function formatActiveRunAnchor(run: RunState | null): string | null {
  if (!run || run.status === "applied" || run.status === "cancelled") return null;
  const done = run.steps.filter((s) => s.status === "passed").length;
  const waiting = run.steps.find((s) => s.status === "waiting_decision");
  if (waiting?.decision) {
    return `当前项目后台任务正在等待用户拍板（步骤 ${waiting.id}「${waiting.title}」）：${waiting.decision.question}。收到用户回复后请调用 dag_control(action="answer", stepId="${waiting.id}", answer=...) 继续。`;
  }
  if (run.status === "ready_to_apply") {
    return `当前项目后台任务已完成（${done}/${run.steps.length}），改动尚未写回工作区。请用 dag_apply(action="preview") 向用户确认后再 apply 或 discard。`;
  }
  if (run.status === "failed") {
    return `当前项目后台任务已停止（${done}/${run.steps.length}）：${run.error ?? "部分步骤失败"}。可查 dag_control(action="status") 决定追加修复步骤或放弃。`;
  }
  return `当前项目有后台任务正在执行（${done}/${run.steps.length}），用户可随时补充信息或询问进展（按需查 dag_control(action="status")）。`;
}

export function buildPlaybookBlock(mode: EnhanceMode, run: RunState | null): string | null {
  if (mode === "off") return null;
  const lines = [PLAYBOOK_OPEN_TAG, CORE_PLAYBOOK];
  if (mode === "strict_coordinator") lines.push(STRICT_ADDENDUM);
  const anchor = formatActiveRunAnchor(run);
  if (anchor) lines.push("", `当前状态：${anchor}`);
  lines.push(PLAYBOOK_CLOSE_TAG);
  return lines.join("\n");
}

const PLAYBOOK_BLOCK_RE = /<omp-enhance-playbook>[\s\S]*?<\/omp-enhance-playbook>\s*/g;

export function injectPlaybookOnce(existingSystemPrompt: unknown, block: string | null): unknown {
  if (Array.isArray(existingSystemPrompt)) {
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
  if (!block) return existingSystemPrompt;
  const base = typeof existingSystemPrompt === "string" ? existingSystemPrompt : "";
  const stripped = base.replace(PLAYBOOK_BLOCK_RE, "").trimEnd();
  return stripped ? `${stripped}\n\n${block}` : block;
}
