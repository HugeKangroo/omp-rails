import { inferStepModeFromGrant } from "./capability-grant.ts";
import { assertAcyclicAndBounded, assertValidVerifyCommands, extendDagSteps, findTerminalModeIds } from "./dag-graph.ts";
import { cleanStringList } from "./paths.ts";
import type { ActionRetry, ConflictSources, DeliveryPolicy, RigorMode, RunState, StepInput, StepState, TemplateName } from "./types.ts";
const EXEC_MODES = new Set(["check", "action", "write"]);
const WRITE_MODES = new Set(["write"]);
export function normalizeCustomPlanSteps(steps: readonly StepInput[], acceptance?: readonly string[], verify?: readonly string[], deliveryPolicy?: DeliveryPolicy): StepInput[] {
  assertValidVerifyCommands(cleanStringList(verify), "Top-level plan");
  const resolved = steps.map((s) => ({ ...s, mode: s.mode ?? inferStepModeFromGrant(s.grant) }));
  if (verify?.length && !resolved.some(s => Boolean(s.mode && EXEC_MODES.has(s.mode)))) {
    throw new Error("顶层 verify 用于实际执行命令，需要 write、check 或 action 步骤。纯只读补查请省略 verify。");
  }
  const referenced = new Set(resolved.flatMap((s) => s.dependsOn ?? []));
  const terminalExec = findTerminalModeIds(resolved, EXEC_MODES);
  const terminalWrites = findTerminalModeIds(resolved, WRITE_MODES);
  return resolved.map((s) => {
    const step = { ...s, verify: cleanStringList(s.verify), acceptance: cleanStringList(s.acceptance) };
    if (deliveryPolicy !== "select" && terminalWrites.size >= 2 && terminalWrites.has(s.id)) return step;
    if (terminalExec.has(s.id) && verify?.length) step.verify = [...verify, ...(step.verify ?? []).filter(v => !verify.includes(v))];
    if (!referenced.has(s.id) || terminalWrites.has(s.id)) {
      const criteria = new Set([...(acceptance ?? []), ...(step.acceptance ?? [])]);
      if (criteria.size) step.acceptance = [...criteria];
    }
    return step;
  });
}
export function planExtendedSteps(run: RunState, additions: readonly StepInput[], retry?: ActionRetry): StepState[] {
  const steps = extendDagSteps(run.steps, additions, retry);
  const added = steps.slice(run.steps.length);
  const needsTopVerify = added.some((s) => s.mode === "write")
    || Boolean(run.verify?.length && !run.steps.some((s) => EXEC_MODES.has(s.mode)) && !added.some((s) => s.kind === "replan"));
  const normalized = normalizeCustomPlanSteps(added, run.acceptance, needsTopVerify ? run.verify : undefined);
  const restored = new Set<string>(), intermediate = new Set<string>();
  const repairs = added.filter((s) => s.mode === "write" && s.dependsOn.length === 2);
  function matchRepair(sources?: ConflictSources): StepState | undefined {
    if (!sources) return;
    const repair = repairs.find((s) => s.dependsOn.includes(sources.incoming) && s.dependsOn.some((id) => sources.merged.includes(id)));
    if (repair) repair.allowConflictWorktree = true;
    return repair;
  }
  matchRepair(run.conflictSources);
  for (const [i, step] of run.steps.entries()) {
    if (step.status !== "failed" || step.attempt || !step.conflictFiles?.length) continue;
    const repair = matchRepair(step.conflictSources);
    if (!repair) continue;
    intermediate.add(repair.id);
    restored.add(step.id);
    steps[i] = {
      ...step, originalDependsOn: step.originalDependsOn ?? step.dependsOn, dependsOn: [...step.dependsOn, repair.id],
      status: "pending", error: undefined, finishedAt: undefined, conflictSources: undefined, conflictFiles: undefined,
    };
  }
  restoreSkippedDependents(steps, restored, "pending");
  for (const [i, step] of added.entries()) {
    if (intermediate.has(step.id)) continue;
    step.acceptance = normalized[i]!.acceptance;
    step.verify = normalized[i]!.verify;
  }
  assertAcyclicAndBounded(steps);
  return steps;
}
export function restoreSkippedDependents(steps: StepState[], restored: Set<string>, status: "pending" | "paused"): void {
  for (const parent of restored) {
    for (const [i, step] of steps.entries()) {
      if (step.status !== "skipped" || !step.dependsOn.includes(parent)) continue;
      steps[i] = { ...step, status, finishedAt: undefined };
      restored.add(step.id);
    }
  }
}
export interface ExpandTemplateInput {
  template: TemplateName; goal: string; context?: string; rigor: RigorMode;
  acceptance?: string[]; verify?: string[]; branches?: string[]; branchMode?: "read" | "check" | "action" | "write";
  retryable?: boolean; canWrite?: boolean;
}
function expandSwarmExploreSteps(input: ExpandTemplateInput, fullGoal: string, retryOpt: { retryable?: boolean }): StepInput[] {
  const branchGoals = (input.branches ?? []).map((b) => b.trim()).filter(Boolean);
  if (branchGoals.length === 1) throw new Error('template="swarm_explore" 的 branches 至少需提供 2 路（或省略 branches 使用默认 2 路对比）；单路探索请用 template="investigate" 或 "action"。');
  if (branchGoals.length > 4) throw new Error(`template="swarm_explore" 最多支持 4 路并行分支（当前传入 ${branchGoals.length} 路），请拆分批次执行。`);
  const bMode = input.branchMode === "action" || input.branchMode === "check" || input.branchMode === "write" ? input.branchMode : "read";
  if (bMode === "read" && input.verify?.length) throw new Error('template="swarm_explore" 在默认只读分支下不支持 verify 命令；如需本地命令校验请设 branchMode="check" 或 "write"，外部工具设 branchMode="action"。');
  const specs = branchGoals.length >= 2
    ? branchGoals.map((b, idx) => `探索方向 ${idx + 1}：${b}`)
    : [
      "方向 A（业界成熟先例 / 主流基线方案）：调研并核实同类问题的成熟开源/工业惯例、现成标准与已知踩坑点，结合当前项目约束验证低风险借力路径。",
      "方向 B（第一性原理 / 轻量化定制方案）：从项目底层硬约束与本质目标出发，剥离不合体量的惯性复杂度，探索更直接或突破性的定制路径。",
    ];
  const branchIds = specs.map((_, idx) => `explore-${idx + 1}`);
  const steps: StepInput[] = specs.map((goal, idx) => ({
    id: branchIds[idx]!, title: bMode === "write" ? `竞优方案 ${idx + 1}` : `并行探索 ${idx + 1}`, goal: `${goal}\n\n目标：${fullGoal}`, mode: bMode,
    ...(bMode === "action" ? retryOpt : {}), ...(bMode !== "read" && input.verify?.length ? { verify: input.verify } : {}),
    ...(bMode === "write" && input.acceptance?.length ? { acceptance: input.acceptance } : {}),
  }));
  steps.push({
    id: "synthesize", title: bMode === "write" ? "竞优对比与推荐" : "多路汇合综合", mode: "read", dependsOn: branchIds, join: bMode === "write" ? "settled" : "all",
    acceptance: input.acceptance, review: input.rigor === "fast" ? undefined : true,
    goal: (bMode === "write"
      ? "对比所有并行竞优写分支的实测验证结果、改动范围、失败原因与核心权衡（切勿合并各路代码），输出中立对照表并明确给出推荐晋升的唯一分支 id 或建议全部放弃及依据。"
      : "综合所有并行探索分支的事实、数据与依据：按核心机制与关键差异去重，如实保留分歧、未覆盖盲区与未核实项；"
        + "对照当前项目约束评估成熟先例的适配度（契合优先借力；若偏离成熟做法，写清具体约束依据与第一性原理理由），"
        + "按目标实际需要输出中立对照表或汇总结论（仅在目标要求选型或给方案时再给出推荐方案、落地步骤及转向条件），"
        + "并从「事前验尸」视角点出最可能导致整体失败的 2–3 个隐含风险。")
      + `\n\n目标：${fullGoal}`,
  });
  return steps;
}
export function expandTemplateSteps(input: ExpandTemplateInput): StepInput[] {
  const fullGoal = `${input.goal.trim()}${input.context?.trim() ? `\n\n背景与约束：\n${input.context.trim()}` : ""}`;
  const review = input.rigor === "strict" ? true : undefined;
  const retryOpt = typeof input.retryable === "boolean" ? { retryable: input.retryable } : {};
  if (input.template === "investigate") {
    const mode = input.canWrite === false ? "read" : "check";
    if (mode === "read" && input.verify?.length) {
      throw new Error('当前目录无法建立隔离工作区，template="investigate" 退化为纯只读模式，暂不支持 verify 命令。');
    }
    return [{
      id: "investigate", title: "深度调研与事实核验", mode, acceptance: input.acceptance,
      ...(mode === "check" && input.verify?.length ? { verify: input.verify } : {}), review,
      goal: "围绕目标做深度调研与交叉核验，可按需运行本地只读探针/脚本验证原始文档、源码、数据与关键数值（严禁改写目标交付文件）；"
        + "若涉及开放架构/算法/体验选型、外部 SDK 或陌生领域，同时检索业界成熟先例、官方标准与已知踩坑/失效边界，"
        + "结合当前项目约束过筛（有契合先例优先借力，无合适先例或约束特殊时写明依据并回到第一性原理推演）；"
        + "区分已核查事实与推论，证据不足时如实说明缺口与未覆盖范围（不凑数猜测），"
        + `直接写给用户，遵守原文格式、语言与篇幅；交付前复查引用位置与步骤可行性，勿追加无关说明。\n\n目标：${fullGoal}`,
    }];
  }
  if (input.template === "action") {
    return [{
      id: "action", title: "外部工具执行与核查", mode: "action", acceptance: input.acceptance, verify: input.verify, review, ...retryOpt,
      goal: `使用完整 OMP 原生外部/交互能力（浏览器/eval、MCP、LSP、命令等）完成以下目标，不修改本地项目文件；完成后逐项核对验收标准并汇报事实结果与未核实边界。\n\n目标：${fullGoal}`,
    }];
  }
  if (input.template === "implement") {
    return [{ id: "implement", title: "实现与验证", mode: "write", acceptance: input.acceptance, verify: input.verify, review, goal: `在隔离工作区完成以下目标的改动，并确保相关检查与测试通过。\n\n目标：${fullGoal}` }];
  }
  if (input.template === "refactor") {
    return [
      { id: "analyze", title: "影响面分析", mode: "read", goal: `先只读分析受影响模块、调用方、边界与潜在回归点，并用「事前验尸」视角列出最可能导致改动失败的 2–3 个隐含风险点，输出简洁改动方案。\n\n目标：${fullGoal}` },
      { id: "refactor", title: "隔离重构实现", mode: "write", dependsOn: ["analyze"], acceptance: input.acceptance, verify: input.verify, review, goal: `依据上游分析方案完成重构，保持行为与契约一致，补全必要测试。\n\n目标：${fullGoal}` },
    ];
  }
  return expandSwarmExploreSteps(input, fullGoal, retryOpt);
}
