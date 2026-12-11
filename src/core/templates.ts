import type { RigorMode, StepInput, TemplateName } from "./types.ts";

export interface ExpandTemplateInput {
  template: TemplateName;
  goal: string;
  context?: string;
  rigor: RigorMode;
  acceptance?: string[];
  verify?: string[];
  branches?: string[];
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
          title: "只读调研分析",
          goal: `围绕目标做只读调研，定位关键文件、根因与可行方案；区分已核查事实与推论，证据不足时如实说明缺口与未覆盖范围（不凑数猜测），给出清晰结论与建议下一步。\n\n目标：${fullGoal}`,
          mode: "read",
          agent: "scout",
          acceptance: input.acceptance,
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

    case "refactor":
      return [
        {
          id: "analyze",
          title: "影响面分析",
          goal: `先只读分析受影响模块、调用方、边界与潜在回归点，输出简洁改动方案。\n\n目标：${fullGoal}`,
          mode: "read",
          agent: "scout",
          acceptance: input.acceptance,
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

    case "swarm_explore": {
      const branchGoals = (input.branches ?? []).map((b) => b.trim()).filter(Boolean).slice(0, 3);
      const specs = branchGoals.length >= 2
        ? branchGoals.map((b, idx) => `探索方向 ${idx + 1}：${b}\n\n目标：${fullGoal}`)
        : [
            `方向 A（稳妥最小改动）：围绕目标提出并验证最直接、低风险的方案。\n\n目标：${fullGoal}`,
            `方向 B（结构性根治）：围绕目标从第一性原理探索更干净或更彻底的方案。\n\n目标：${fullGoal}`,
          ];
      const branchIds: string[] = [];
      const steps: StepInput[] = specs.map((branchGoal, idx) => {
        const id = `explore-${idx + 1}`;
        branchIds.push(id);
        return {
          id,
          title: `并行探索 ${idx + 1}`,
          goal: branchGoal,
          mode: "read",
          agent: "scout",
          acceptance: input.acceptance,
        };
      });
      steps.push({
        id: "synthesize",
        title: "多路汇合裁决",
        goal: "综合所有并行探索分支的事实与依据：按核心根因与机制去重，标出未覆盖盲区与关键取舍（可靠性/成本/复杂度），"
          + `给出唯一推荐方案、落地步骤及放弃或转向的判定条件。\n\n目标：${fullGoal}`,
        mode: "read",
        dependsOn: branchIds,
        join: "all",
        acceptance: input.acceptance,
      });
      return steps;
    }
  }
}
