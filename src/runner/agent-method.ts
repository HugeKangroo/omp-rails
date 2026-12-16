import type { DiscoveredAgentSpec, ExecuteStepTurnInput } from "./step-prompt.ts";

interface NativeSkill { name: string; filePath: string; hide?: boolean; }

export function prepareMethod(input: ExecuteStepTurnInput, agent: DiscoveredAgentSpec | null) {
  const { step, hostCtx, pi, isProjectTrusted, noContextFiles } = input;
  const saved = step.method;
  const source = agent?.filePath ?? agent?.source;
  const profile = saved?.profile ?? agent?.systemPrompt ?? agent?.prompt ?? "";
  const selected = saved?.skills.map(s => s.name) ?? [...new Set([...(agent?.autoloadSkills ?? []), ...(step.useSkills ?? [])])];
  if (!isProjectTrusted || noContextFiles) {
    if (saved || step.useSkills?.length) throw new Error("当前会话不允许采用此前指定的方法。");
    return { skills: [], profile, output: undefined };
  }
  const declaredOutput = agent?.structured ? agent.output : undefined;
  const output = saved ? saved.output : declaredOutput;
  if (output !== undefined && typeof pi.pi.finalizeSubprocessOutput !== "function") throw new Error("当前 OMP 不支持专员声明的结构化输出校验。");
  if (saved && saved.source !== source) throw new Error("专员来源已变化，请核对原定义后再继续。");
  const available: readonly NativeSkill[] | undefined = hostCtx?.skills;
  if (!available && (selected.length || agent?.skills)) throw new Error("宿主没有提供可用 Skill 清单，无法核对指定方法。");
  const allowed: readonly NativeSkill[] | undefined = agent?.skills
    ? pi.pi.filterSkillsByAllowlist(available, agent.skills)
    : available;
  const skills = allowed?.slice();
  const preload = selected.map((name, index) => {
    const skill = available?.find(s => s.name === name && !s.hide);
    const listed = allowed?.some(s => s.name === name);
    if (!skill || (!listed && !agent?.autoloadSkills?.includes(name))) {
      throw new Error(`无法自动加载 Skill "${name}"。请检查可用范围、手动限制或改用其他方法。`);
    }
    if (saved && saved.skills[index]!.path !== skill.filePath) throw new Error(`Skill "${name}" 来源已变化，请核对后继续。`);
    if (!listed) skills!.push({ ...skill, hide: true });
    return skill;
  });
  async function load(session: any) {
    if (!agent && !preload.length) return;
    if (!saved) {
      const snapshots = await Promise.all(preload.map(async skill => {
        const { message, details } = await pi.pi.buildSkillPromptMessage(skill, { args: "" }, "autoload", session);
        return { name: skill.name, path: details.path, message };
      }));
      step.method = { source, profile, output, skills: snapshots };
      input.persist?.();
    }
    for (const { name, path, message } of step.method!.skills) {
      await session.sendCustomMessage({
        customType: pi.pi.SKILL_PROMPT_MESSAGE_TYPE, content: message, display: false, details: { name, path },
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
  if (result?.status === "valid" && JSON.stringify(result.data) === JSON.stringify(data)) return;
  return `请按专员 output 修正 JSON 字段与类型。\n${result?.error ?? "未通过 OMP 结构校验。"}`;
}
