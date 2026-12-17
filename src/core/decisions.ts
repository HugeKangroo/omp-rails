import type { StepState } from "./types.ts";
import { externalIssue } from "./receipts.ts";

export const STOP_ANSWER_RE = /^(?:请)?(?:停止(?:并保留已完成结果)?|停下|不继续|不用继续|不要加钱|不加钱|别加钱|不提高|不同意|拒绝|取消|算了|保留已完成|stop|cancel|abort|decline|reject|don'?t\s+continue|no)[。.!！]?$/i;
const CANCEL_COMMAND_RE = /^(?:请)?(?:停止|停下|取消|终止|stop|cancel|abort)[。.!！]?$/i;
const WHOLE_RUN_CANCEL_RE = /^(?:请)?(?:取消(?:本次|整个|全部|当前)?任务|取消整个计划|停止(?:本次|整个|当前)?任务|全部取消|cancel\s+(?:the\s+)?(?:whole\s+)?(?:run|plan|task)|abort\s+(?:run|plan|task))[。.!！]?$/i;
const ONLY_STEP_CANCEL_RE = /^(?:请)?(?:仅取消(?:此|该|本)步骤|只取消(?:这|此|该|本)一步|cancel\s+(?:this\s+)?step\s+only)[。.!！]?$/i;
const CONFIRMED_FAILED_RE = /^(?:已确认未成功|确认失败|未成功)$/i;
const QUESTION_ANSWER_RE = /[?？](?:\s|$)|^(?:请问|是否|是不是|能否|能不能|可否|可以吗|(?:can|could|should|would|did|is|has)\b)|[吗么呢][。.!！]?$/i;
const PAUSE_ANSWER_RE = /^(?:请)?(?:先)?(?:暂停|保持暂停|稍后|稍等|先等|等等|等我|挂起|(?:pause|hold|wait)\b)|（保持暂停）$/i;
const EXPLICIT_CONFIRMED_RE = /^(?:已人工核实完成|已核实完成|已确认完成|确认完成|已完成|confirmed(?:\s+complete)?|verified(?:\s+complete)?)[。.!！]?$/i;
export const isStopAnswer = (text: string): boolean => STOP_ANSWER_RE.test(text.trim()) || WHOLE_RUN_CANCEL_RE.test(text.trim());
function resolveOptionAnswer(answer: string, opts?: readonly string[]) {
  const text = answer.trim();
  if (!opts?.length) return { text, meaning: text };
  const value = text.replace(/[。.!！]$/, "").toLowerCase();
  const choice = value.replace(/^(?:我?(?:用|选(?:择)?)|use\s+|choose\s+)\s*/, "").replace(/\s*吧$/, "");
  const numeric = /^\d+$/.test(choice);
  const ordinal = /^第([一二三四五六七八九十])[项个]$/.exec(choice);
  const labels = opts.map(option => option.trim().toLowerCase());
  let index = labels.indexOf(value);
  if (numeric) index = Number(choice) - 1;
  else if (ordinal) index = "一二三四五六七八九十".indexOf(ordinal[1]!);
  else if (index < 0) index = labels.indexOf(choice);
  const meaning = opts[index]?.trim();
  if (meaning) return { text: numeric ? meaning : text, meaning };
  if (value.startsWith("确认") && labels.filter(label => value.includes(label)).length === 1
    && labels.some(label => value.startsWith("确认" + label))) return { text, meaning: text };
  const prefixed = opts.filter((opt, idx) => {
    const label = labels[idx]!;
    if (!label || !value.startsWith(label)) return false;
    const rest = value.slice(label.length);
    if (!/^(?:\s*[（(][^）)]*[）)])?(?:\s*[:：—-]|$)/.test(rest)) return false;
    return !labels.some((other, j) => j !== idx && other && value.includes(other));
  });
  if (prefixed.length === 1) return { text, meaning: prefixed[0]!.trim() };
}

function cancelsRun(text: string): boolean {
  return CANCEL_COMMAND_RE.test(text) || text.split(/[,，;；。\n]/).some(part => WHOLE_RUN_CANCEL_RE.test(part.trim()));
}

export function interpretDecision(step: StepState, answer: string, retry = false) {
  const { kind, options } = step.decision!;
  const held = kind === "unconfirmed_action" || Boolean(externalIssue(step));
  const resolved = resolveOptionAnswer(answer, options);
  const text = resolved?.meaning ?? answer.trim();
  if (!text || QUESTION_ANSWER_RE.test(text) || PAUSE_ANSWER_RE.test(text)) return;
  const failed = held && CONFIRMED_FAILED_RE.test(text);
  if (cancelsRun(text) || (failed && !step.supersededByFirstPass)) return { text, action: "cancel_run" } as const;
  if (step.supersededByFirstPass && (retry || !held || ONLY_STEP_CANCEL_RE.test(text))) return;
  if (ONLY_STEP_CANCEL_RE.test(text)) return { text, action: "cancel_step" } as const;
  const confirmed = held && EXPLICIT_CONFIRMED_RE.test(text);
  if (held && !retry && !confirmed && !failed) return;
  if (!held && !retry && !resolved && options?.some(o => !PAUSE_ANSWER_RE.test(o) && !isStopAnswer(o))) return;
  return { text: resolved?.text ?? text, action: "accept", held, confirmed, failed } as const;
}
