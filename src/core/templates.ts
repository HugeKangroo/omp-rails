import { assertAcyclicAndBounded, cleanStringList, extendDagSteps, findTerminalModeIds } from "./dag-graph.ts";
import type { ActionRetry, ConflictSources, RigorMode, RunState, StepInput, StepState, TemplateName } from "./types.ts";

const mergeLists = (a?: readonly string[], b?: readonly string[]): string[] | undefined => {
  const out = [...new Set([...(a ?? []), ...(b ?? [])])];
  return out.length > 0 ? out : undefined;
};

const EXEC_MODES = new Set(["action", "write"]);
const WRITE_MODES = new Set(["write"]);

export function normalizeCustomPlanSteps(steps: readonly StepInput[], acceptance?: readonly string[], verify?: readonly string[]): StepInput[] {
  if (verify?.length && !steps.some((s) => s.mode !== "read")) {
    throw new Error('顶层 verify 命令无法挂到纯只读 (mode="read") 计划；如需命令校验请至少包含 mode="action" 或 "write" 步骤。');
  }
  const referenced = new Set(steps.flatMap((s) => s.dependsOn ?? []));
  const terminalExec = findTerminalModeIds(steps, EXEC_MODES);
  const terminalWrites = findTerminalModeIds(steps, WRITE_MODES);
  const parallelWrites = terminalWrites.size >= 2;
  return steps.map((s) => {
    const attachVerify = terminalExec.has(s.id) && !(parallelWrites && terminalWrites.has(s.id));
    const attachAcc = (!referenced.has(s.id) || terminalWrites.has(s.id)) && !(parallelWrites && terminalWrites.has(s.id));
    const local = cleanStringList(s.verify);
    const mergedVerify = attachVerify && verify?.length ? [...verify, ...(local ?? []).filter((v) => !verify.includes(v))] : local;
    const mergedAcc = attachAcc ? mergeLists(acceptance, cleanStringList(s.acceptance)) : cleanStringList(s.acceptance);
    return { ...s, ...(mergedVerify ? { verify: mergedVerify } : {}), ...(mergedAcc ? { acceptance: mergedAcc } : {}) };
  });
}

export function planExtendedSteps(run: RunState, additions: readonly StepInput[], retry?: ActionRetry): StepState[] {
  const steps = extendDagSteps(run.steps, additions, retry);
  const added = steps.slice(run.steps.length);
  const normalized = normalizeCustomPlanSteps(added, run.acceptance, added.some((s) => s.mode === "write") ? run.verify : undefined);
  const restored = new Set<string>(), intermediate = new Set<string>();
  const repairs = added.filter((s) => s.mode === "write" && s.dependsOn.length === 2);
  function matchRepair(sources?: ConflictSources): StepState | undefined {
    if (!sources || run.budgetStopped) return;
    const repair = repairs.find((s) => s.dependsOn.includes(sources.incoming) && s.dependsOn.some((id) => sources.merged.includes(id)));
    if (repair) repair.allowConflictWorktree = true;
    return repair;
  }
  matchRepair(run.conflictSources);
  for (const [i, step] of run.steps.entries()) {
    if (step.status !== "failed" || step.attempt || step.supersededByFirstPass || !step.conflictFiles?.length) continue;
    const repair = matchRepair(step.conflictSources);
    if (!repair) continue;
    intermediate.add(repair.id);
    restored.add(step.id);
    steps[i] = {
      ...step, originalDependsOn: step.originalDependsOn ?? step.dependsOn, dependsOn: [...step.dependsOn, repair.id],
      status: "pending", error: undefined, finishedAt: undefined, conflictSources: undefined, conflictFiles: undefined,
    };
  }
  for (const parent of restored) {
    for (const [i, step] of steps.entries()) {
      if (step.status !== "skipped" || step.supersededByFirstPass || !step.dependsOn.includes(parent)) continue;
      steps[i] = { ...step, status: "pending", finishedAt: undefined };
      restored.add(step.id);
    }
  }
  for (const [i, step] of added.entries()) {
    if (intermediate.has(step.id)) continue;
    step.acceptance = normalized[i]!.acceptance;
    step.verify = normalized[i]!.verify;
  }
  assertAcyclicAndBounded(steps, true);
  return steps;
}

export interface ExpandTemplateInput {
  template: TemplateName; goal: string; context?: string; rigor: RigorMode;
  acceptance?: string[]; verify?: string[]; branches?: string[]; branchMode?: "read" | "action"; retryable?: boolean;
}

export function expandTemplateSteps(input: ExpandTemplateInput): StepInput[] {
  const fullGoal = `${input.goal.trim()}${input.context?.trim() ? `\n\n背景与约束：\n${input.context.trim()}` : ""}`;
  const review = input.rigor === "strict" ? true : undefined;
  const retryOpt = typeof input.retryable === "boolean" ? { retryable: input.retryable } : {};
  if (input.template === "investigate") {
    if (input.verify?.length) throw new Error('template="investigate" 为严格只读模式，不支持 verify 命令；如需命令/外部校验请改用 template="action" 或 "implement"。');
    return [{
      id: "investigate", title: "深度调研与事实核验", mode: "read", acceptance: input.acceptance, review,
      goal: `围绕目标做只读调研与交叉核验，核对原始文档/源码/数据与关键数值；区分已核查事实与推论，证据不足时如实说明缺口与未覆盖范围（不凑数猜测），给出清晰结论与建议下一步。\n\n目标：${fullGoal}`,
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
    const refNote = input.acceptance?.length ? `\n\n最终验收标准参考（供制定改动方案覆盖，非本只读分析步的落地验收项）：\n- ${input.acceptance.join("\n- ")}` : "";
    return [
      { id: "analyze", title: "影响面分析", mode: "read", goal: `先只读分析受影响模块、调用方、边界与潜在回归点，并用「事前验尸」视角列出最可能导致改动失败的 2–3 个隐含风险点，输出简洁改动方案。\n\n目标：${fullGoal}${refNote}` },
      { id: "refactor", title: "隔离重构实现", mode: "write", dependsOn: ["analyze"], acceptance: input.acceptance, verify: input.verify, review, goal: `依据上游分析方案完成重构，保持行为与契约一致，补全必要测试。\n\n目标：${fullGoal}` },
    ];
  }
  const branchGoals = (input.branches ?? []).map((b) => b.trim()).filter(Boolean);
  if (branchGoals.length === 1) throw new Error('template="swarm_explore" 的 branches 至少需提供 2 路（或省略 branches 使用默认 2 路对比）；单路探索请用 template="investigate" 或 "action"。');
  if (branchGoals.length > 4) throw new Error(`template="swarm_explore" 最多支持 4 路并行分支（当前传入 ${branchGoals.length} 路），请拆分批次执行。`);
  const bMode = input.branchMode === "action" ? "action" : "read";
  if (bMode === "read" && input.verify?.length) throw new Error('template="swarm_explore" 在默认只读分支下不支持 verify 命令；如需命令校验请设 branchMode="action"。');
  const refNote = input.acceptance?.length ? `\n\n最终综合标准参考（供本分支收集对应证据）：\n- ${input.acceptance.join("\n- ")}` : "";
  const specs = branchGoals.length >= 2
    ? branchGoals.map((b, idx) => `探索方向 ${idx + 1}：${b}\n\n目标：${fullGoal}${refNote}`)
    : [`方向 A（稳妥务实方案）：围绕目标提出并验证最直接、低风险的可行路径。\n\n目标：${fullGoal}${refNote}`, `方向 B（系统或替代方案）：围绕目标从第一性原理探索更彻底或更优的替代路径。\n\n目标：${fullGoal}${refNote}`];
  const branchIds = specs.map((_, idx) => `explore-${idx + 1}`);
  const steps: StepInput[] = specs.map((goal, idx) => ({
    id: branchIds[idx]!, title: `并行探索 ${idx + 1}`, goal, mode: bMode,
    ...(bMode === "action" ? retryOpt : {}), ...(bMode === "action" && input.verify?.length ? { verify: input.verify } : {}),
  }));
  steps.push({
    id: "synthesize", title: "多路汇合综合", mode: "read", dependsOn: branchIds, join: "all",
    acceptance: input.acceptance, review: input.rigor === "fast" ? undefined : true,
    goal: "综合所有并行探索分支的事实、数据与依据：按核心机制与关键差异去重，如实保留分歧、未覆盖盲区与未核实项；"
      + "按目标实际需要输出中立对照表或汇总结论（仅在目标要求选型或给方案时再给出推荐方案、落地步骤及转向条件），"
      + `并从「事前验尸」视角点出最可能导致整体失败的 2–3 个隐含风险。\n\n目标：${fullGoal}`,
  });
  return steps;
}
