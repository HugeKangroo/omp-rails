import type { StepState } from "./types.ts";
import { externalIssue } from "./receipts.ts";

export type ReconciliationDecision = "confirmed" | "failed" | "retry" | "cancel_run" | "keep_paused";

export const STOP_ANSWER_RE = /^(?:请)?(?:停止(?:并?保留(?:已完成)?结果)?|停下|停吧|不(?:用|要)?继续了?|别继续了?|不要加(?:钱|了)|不加(?:钱|了)|别加(?:钱|了)|不提高|不同意|拒绝|取消|算了吧?|保留已完成|stop|cancel|abort|decline|reject|don'?t\s+continue|no)[。.!！]?$/i;
const CANCEL_COMMAND_RE = /^(?:请)?(?:停止|停下|停吧|取消|终止|stop|cancel|abort)[。.!！]?$/i;
const WHOLE_RUN_CANCEL_RE = /^(?:请)?(?:取消(?:本次|整个|全部|当前)?任务|取消整个计划|停止(?:本次|整个|当前)?任务|全部取消|cancel\s+(?:the\s+)?(?:whole\s+)?(?:run|plan|task)|abort\s+(?:run|plan|task))[。.!！]?$/i;
const ONLY_STEP_CANCEL_RE = /^(?:请)?(?:仅取消(?:此|该|本)步骤|只取消(?:这|此|该|本)一步|cancel\s+(?:this\s+)?step\s+only)[。.!！]?$/i;
const CONFIRMED_FAILED_RE = /^(?:(?:已(?:经)?|确实)?(?:确认|核实)?(?:未成功|没(?:有)?成功|失败)|已确认未成功|确认失败|未成功)[。.!！]?$/i;
const QUESTION_ANSWER_RE = /[?？](?:\s|$)|^(?:请问|是否|是不是|能否|能不能|可否|可以吗|(?:can|could|should|would|did|is|has)\b)|(?:进展|进度|状态).*(?:如何|怎样|怎么样)[。.!！]?$|[吗么呢][。.!！]?$/i;
const PAUSE_ANSWER_RE = /^(?:请)?(?:先)?(?:暂停|保持暂停|稍后|稍等|先等|等等|等我|挂起|先不选|先不定|(?:仍然|暂时)?无法核实|(?:pause|hold|wait)\b)|(?:稍后定|待定|再定|（保持暂停）)[。.!！]?$/i;
const EXPLICIT_CONFIRMED_RE = /^(?:(?:已(?:经)?(?:人工)?(?:核实|确认)[,，]?\s*完成|已(?:经)?完成|确认完成|人工核实完成)了?|confirmed(?:\s+complete)?|verified(?:\s+complete)?)[。.!！]?$/i;
const OPT_MARKER_RE = /^(?:[（(]\s*([a-z]|\d+)\s*[）)]|([a-z]|\d+)\s*(?:[.)、:：,，\-—]|\s+))\s*/i;
const CHOICE_PREFIX_RE = /^(?:(?:我?(?:就)?(?:用|选(?:择)?(?!项)|按|同意|走|采用)\s*)+|(?:use|choose|pick|option|plan)\s+)/i;
const LABEL_WORD_RE = /^(?:方案|选项)\s*/;
const CHOICE_SUFFIX_RE = /\s*(?:吧|好了|就行|即可)$/;
const NEGATION_ONLY_RE = /^(?:不要|不用|别用|别选|不选|排除|否决|don'?t\b|not\b)/i;
const INDECISION_RE = /(?:还是|或者|或|\bor\b)/i;
const BUDGET_OPTIONS = ["继续执行", "停止并保留已完成结果"] as const;

export const isStopAnswer = (text: string): boolean => STOP_ANSWER_RE.test(text.trim()) || WHOLE_RUN_CANCEL_RE.test(text.trim());
export const isDeferralOrQuestion = (text: string): boolean => {
  const s = text.trim();
  return !s || QUESTION_ANSWER_RE.test(s) || PAUSE_ANSWER_RE.test(s);
};
export function cancelsRun(text: string): boolean {
  return CANCEL_COMMAND_RE.test(text.trim()) || text.split(/[,，;；。\n]/).some(part => WHOLE_RUN_CANCEL_RE.test(part.trim()));
}

function parseOption(raw: string): { full: string; marker?: string; body: string } {
  const full = raw.trim().replace(/\s+/g, " ").toLowerCase();
  const m = OPT_MARKER_RE.exec(full);
  if (!m) return { full, body: full };
  const body = full.slice(m[0].length).trim();
  return body ? { full, marker: (m[1] ?? m[2])!.toLowerCase(), body } : { full, body: full };
}

function resolveOptionShorthand(answer: string, opts?: readonly string[]): { text?: string; meaning?: string; outOfRange?: boolean } | undefined {
  if (!opts?.length) return;
  const text = answer.trim();
  const value = text.replace(/[。.!！]+$/, "").replace(/\s+/g, " ").toLowerCase();
  const parsed = opts.map(parseOption);
  const exact = parsed.findIndex((p) => p.full === value || p.body === value);
  if (exact >= 0) return { text, meaning: opts[exact]!.trim() };
  if (NEGATION_ONLY_RE.test(value)) return;
  const choice = value.replace(CHOICE_PREFIX_RE, "").replace(LABEL_WORD_RE, "").replace(CHOICE_SUFFIX_RE, "").trim();
  if (/^\d+$/.test(choice)) {
    const picked = opts[Number(choice) - 1]?.trim();
    return picked ? { text: picked, meaning: picked } : { outOfRange: true };
  }
  const ordinal = /^第([一二三四五六七八九十])[项个]$/.exec(choice);
  if (ordinal) {
    const picked = opts["一二三四五六七八九十".indexOf(ordinal[1]!)]?.trim();
    return picked ? { text, meaning: picked } : { outOfRange: true };
  }
  const letter = /^(?:第\s*)?([a-z])(?:\s*[项个])?$/i.exec(choice)?.[1]?.toLowerCase();
  if (letter) {
    const byMarker = parsed.flatMap((p, i) => (p.marker === letter ? [i] : []));
    const hasLetterMarkers = parsed.some((p) => Boolean(p.marker && /^[a-z]$/.test(p.marker)));
    const idx = byMarker.length === 1 ? byMarker[0]! : (hasLetterMarkers ? -1 : letter.charCodeAt(0) - 97);
    const picked = opts[idx]?.trim();
    return picked ? { text: picked, meaning: picked } : { outOfRange: true };
  }
  const matched = parsed.flatMap((p, i) => (p.full === choice || p.body === choice ? [i] : []));
  if (matched.length === 1) return { text, meaning: opts[matched[0]!]!.trim() };
}

export const resolveOptionMeaning = (answer: string, opts?: readonly string[]): string | undefined =>
  resolveOptionShorthand(answer, opts)?.meaning;

function isIndecisiveChoice(raw: string, opts?: readonly string[]): boolean {
  if (!opts?.length) return false;
  const low = raw.trim().toLowerCase();
  if (NEGATION_ONLY_RE.test(low) && !/[,，;；。\n]/.test(low)) return true;
  if (!INDECISION_RE.test(low)) return false;
  const parsed = opts.map(parseOption);
  const hits = parsed.filter((p) => low.includes(p.full) || (p.body && low.includes(p.body))
    || (p.marker && new RegExp(`(?:^|[\\s，,、或])${p.marker}(?:$|[\\s，,、或])`, "i").test(low)));
  return hits.length >= 2;
}

export function interpretBudgetDecision(answer: string): "continue" | "stop" | undefined {
  const raw = answer.trim();
  if (isDeferralOrQuestion(raw)) return;
  if (isStopAnswer(raw) || cancelsRun(raw)) return "stop";
  const resolved = resolveOptionShorthand(raw, BUDGET_OPTIONS);
  if (resolved?.outOfRange) return;
  if (resolved?.meaning) return isStopAnswer(resolved.meaning) ? "stop" : "continue";
  if (NEGATION_ONLY_RE.test(raw)) return "stop";
  return "continue";
}

function interpretVerifiedReconciliation(raw: string, verified: ReconciliationDecision) {
  if (verified === "keep_paused") return;
  if (verified === "cancel_run") return { text: raw || "取消本次任务", action: "cancel_run" } as const;
  return {
    text: raw || (verified === "confirmed" ? "已人工核实完成" : "已确认未成功"),
    action: "accept", held: true, confirmed: verified === "confirmed", failed: verified !== "confirmed",
  } as const;
}

export function interpretDecision(step: StepState, answer: string, retry = false, verified?: ReconciliationDecision) {
  const raw = answer.trim();
  if (verified) return interpretVerifiedReconciliation(raw, verified);
  if (isDeferralOrQuestion(raw)) return;
  const { kind, options } = step.decision!;
  const held = kind === "unconfirmed_action" || Boolean(externalIssue(step));
  const resolved = resolveOptionShorthand(raw, options);
  if (resolved?.outOfRange) return;
  const meaning = resolved?.meaning ?? raw;
  if (isDeferralOrQuestion(meaning)) return;
  const failed = held && CONFIRMED_FAILED_RE.test(meaning);
  if (cancelsRun(meaning) || (failed && !step.supersededByFirstPass && !retry)) return { text: meaning, action: "cancel_run" } as const;
  if (step.supersededByFirstPass && (retry || !held || ONLY_STEP_CANCEL_RE.test(meaning))) return;
  if (ONLY_STEP_CANCEL_RE.test(meaning)) return { text: meaning, action: "cancel_step" } as const;
  const confirmed = held && EXPLICIT_CONFIRMED_RE.test(meaning);
  if (held ? (!retry && !confirmed && !failed) : (!retry && isIndecisiveChoice(raw, options))) return;
  return { text: resolved?.text ?? raw, action: "accept", held, confirmed, failed } as const;
}
