import type { DiscoveredAgentSpec, ExecuteStepTurnInput } from "./step-prompt.ts";

interface NativeSkill { name: string; filePath: string; hide?: boolean; }

export function prepareMethod(input: ExecuteStepTurnInput, agent: DiscoveredAgentSpec | null) {
  const { step, hostCtx, pi, isProjectTrusted, noContextFiles } = input;
  const source = agent?.filePath ?? agent?.source;
  const profile = agent?.systemPrompt ?? agent?.prompt ?? "";
  const explicitNames = new Set(step.useSkills ?? []);
  const selected = [...new Set([...(agent?.autoloadSkills ?? []), ...explicitNames])];
  if (!isProjectTrusted || noContextFiles) {
    if (step.useSkills?.length) throw new Error("当前会话不允许采用此前指定的方法。");
    return { skills: [], profile, output: undefined };
  }
  const output = agent?.structured ? agent.output : undefined;
  if (output !== undefined && typeof pi.pi.finalizeSubprocessOutput !== "function") {
    throw new Error("当前 OMP 不支持专员声明的结构化输出校验。");
  }
  const available: readonly NativeSkill[] | undefined = hostCtx?.skills;
  if (!available && (selected.length || agent?.skills)) {
    throw new Error("宿主没有提供可用 Skill 清单，无法核对指定方法。");
  }
  const allowed: readonly NativeSkill[] | undefined = agent?.skills
    ? pi.pi.filterSkillsByAllowlist(available, agent.skills)
    : available;
  const skills = allowed?.slice();
  const preload = selected.map((name) => {
    const isExplicit = explicitNames.has(name);
    const skill = available?.find((s) => s.name === name && (!s.hide || isExplicit));
    const listed = allowed?.some((s) => s.name === name);
    if (!skill || (!listed && !isExplicit && !agent?.autoloadSkills?.includes(name))) {
      throw new Error(`无法自动加载 Skill "${name}"。请检查可用范围、手动限制或改用其他方法。`);
    }
    if (!listed) skills!.push({ ...skill, hide: true });
    return skill;
  });
  async function load(session: any) {
    if (!agent && !preload.length) return;
    if (output !== undefined || preload.length > 0 || source) {
      step.method = {
        ...(source ? { source } : {}),
        ...(output !== undefined ? { output } : {}),
        skills: preload.map((s) => ({ name: s.name, path: s.filePath })),
      };
      input.persist?.();
    }
    for (const skill of preload) {
      const { message, details } = await pi.pi.buildSkillPromptMessage(skill, { args: "" }, "autoload", session);
      await session.sendCustomMessage({
        customType: pi.pi.SKILL_PROMPT_MESSAGE_TYPE, content: message, display: false, details: { name: skill.name, path: details.path },
      }, { triggerTurn: false });
    }
  }
  return { skills, profile, output, load };
}

export function outputMismatch(pi: any, outputSchema: unknown, text: string): string | undefined {
  if (outputSchema === undefined) return;
  let data: unknown;
  try { data = JSON.parse(text); }
  catch { return "请只返回符合专员 output 要求的 JSON，不要附加说明或代码围栏。"; }
  const result = pi?.pi?.finalizeSubprocessOutput?.({
    rawOutput: JSON.stringify({ data }), outputSchema, outputSchemaMode: "strict",
    exitCode: 0, stderr: "", doneAborted: false, signalAborted: false,
  })?.structuredOutput;
  if (result?.status === "valid") return;
  return `请按专员 output 修正 JSON 字段与类型。\n${result?.error ?? "未通过 OMP 结构校验。"}`;
}
