import type { RigorMode, StepInput, TemplateName } from "./types.ts";

export interface ExpandTemplateInput {
  template: TemplateName;
  goal: string;
  context?: string;
  rigor: RigorMode;
  acceptance?: string[];
  verify?: string[];
  branches?: string[];
  branchMode?: "read" | "action";
}

export function expandTemplateSteps(input: ExpandTemplateInput): StepInput[] {
  const ctxNote = input.context?.trim() ? `\n\n背景与约束：\n${input.context.trim()}` : "";
  const fullGoal = `${input.goal.trim()}${ctxNote}`;
  const reviewFlag = input.rigor === "strict" ? true : undefined;

  switch (input.template) {
    case "investigate":
      return [
        {
          id: "investigate",
          title: "深度调研与事实核验",
          goal: `围绕目标做只读调研与交叉核验，核对原始文档/源码/数据与关键数值；区分已核查事实与推论，证据不足时如实说明缺口与未覆盖范围（不凑数猜测），给出清晰结论与建议下一步。\n\n目标：${fullGoal}`,
          mode: "read",
          acceptance: input.acceptance,
          verify: input.verify,
          review: reviewFlag,
        },
      ];

    case "action":
      return [
        {
          id: "action",
          title: "外部工具执行与核查",
          goal: `使用完整 OMP 原生外部/交互能力（浏览器/eval、MCP、LSP、命令等）完成以下目标，不修改本地项目文件；完成后逐项核对验收标准并汇报事实结果与未核实边界。\n\n目标：${fullGoal}`,
          mode: "action",
          acceptance: input.acceptance,
          verify: input.verify,
          review: reviewFlag,
        },
      ];

    case "implement":
      return [
        {
          id: "implement",
          title: "实现与验证",
          goal: `在隔离工作区完成以下目标的改动，并确保相关检查与测试通过。\n\n目标：${fullGoal}`,
          mode: "write",
          acceptance: input.acceptance,
          verify: input.verify,
          review: reviewFlag,
        },
      ];

    case "refactor": {
      const refNote = input.acceptance?.length
        ? `\n\n最终验收标准参考（供制定改动方案覆盖，非本只读分析步的落地验收项）：\n- ${input.acceptance.join("\n- ")}`
        : "";
      return [
        {
          id: "analyze",
          title: "影响面分析",
          goal: `先只读分析受影响模块、调用方、边界与潜在回归点，输出简洁改动方案。\n\n目标：${fullGoal}${refNote}`,
          mode: "read",
        },
        {
          id: "refactor",
          title: "隔离重构实现",
          goal: `依据上游分析方案完成重构，保持行为与契约一致，补全必要测试。\n\n目标：${fullGoal}`,
          mode: "write",
          dependsOn: ["analyze"],
          acceptance: input.acceptance,
          verify: input.verify,
          review: reviewFlag,
        },
      ];
    }

    case "swarm_explore": {
      const branchGoals = (input.branches ?? []).map((b) => b.trim()).filter(Boolean).slice(0, 3);
      const refNote = input.acceptance?.length
        ? `\n\n最终综合标准参考（供本分支收集对应证据）：\n- ${input.acceptance.join("\n- ")}`
        : "";
      const specs = branchGoals.length >= 2
        ? branchGoals.map((b, idx) => `探索方向 ${idx + 1}：${b}\n\n目标：${fullGoal}${refNote}`)
        : [
            `方向 A（稳妥务实方案）：围绕目标提出并验证最直接、低风险的可行路径。\n\n目标：${fullGoal}${refNote}`,
            `方向 B（系统或替代方案）：围绕目标从第一性原理探索更彻底或更优的替代路径。\n\n目标：${fullGoal}${refNote}`,
          ];
      const branchIds: string[] = [];
      const bMode = input.branchMode === "action" ? "action" : "read";
      const steps: StepInput[] = specs.map((branchGoal, idx) => {
        const id = `explore-${idx + 1}`;
        branchIds.push(id);
        return {
          id,
          title: `并行探索 ${idx + 1}`,
          goal: branchGoal,
          mode: bMode,
        };
      });
      steps.push({
        id: "synthesize",
        title: "多路汇合裁决",
        goal: "综合所有并行探索分支的事实、数据与依据：按核心机制与关键差异去重，标出未覆盖盲区与关键取舍（可靠性/成本/复杂度），"
          + `给出唯一推荐方案、落地步骤及放弃或转向的判定条件。\n\n目标：${fullGoal}`,
        mode: "read",
        dependsOn: branchIds,
        join: "all",
        acceptance: input.acceptance,
        review: input.rigor === "fast" ? undefined : true,
      });
      return steps;
    }
  }
}
