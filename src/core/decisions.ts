import type { StepState } from "./types.ts";
import { externalIssue } from "./receipts.ts";

export const STOP_ANSWER_RE = /^(?:请)?(?:停止(?:并?保留(?:已完成)?结果)?|停下|停吧|不(?:用|要)?继续了?|别继续了?|不要加(?:钱|了)|不加(?:钱|了)|别加(?:钱|了)|不提高|不同意|拒绝|取消|算了吧?|保留已完成|stop|cancel|abort|decline|reject|don'?t\s+continue|no)[。.!！]?$/i;
const CANCEL_COMMAND_RE = /^(?:请)?(?:停止|停下|停吧|取消|终止|stop|cancel|abort)[。.!！]?$/i;
const WHOLE_RUN_CANCEL_RE = /^(?:请)?(?:取消(?:本次|整个|全部|当前)?任务|取消整个计划|停止(?:本次|整个|当前)?任务|全部取消|cancel\s+(?:the\s+)?(?:whole\s+)?(?:run|plan|task)|abort\s+(?:run|plan|task))[。.!！]?$/i;
const ONLY_STEP_CANCEL_RE = /^(?:请)?(?:仅取消(?:此|该|本)步骤|只取消(?:这|此|该|本)一步|cancel\s+(?:this\s+)?step\s+only)[。.!！]?$/i;
const CONFIRMED_FAILED_RE = /^(?:(?:已(?:经)?|确实)?(?:确认|核实)?(?:未成功|没(?:有)?成功|失败)|已确认未成功|确认失败|未成功)[。.!！]?$/i;
const QUESTION_ANSWER_RE = /[?？](?:\s|$)|^(?:请问|是否|是不是|能否|能不能|可否|可以吗|(?:can|could|should|would|did|is|has)\b)|[吗么呢][。.!！]?$/i;
const PAUSE_ANSWER_RE = /^(?:请)?(?:先)?(?:暂停|保持暂停|稍后|稍等|先等|等等|等我|挂起|(?:pause|hold|wait)\b)|（保持暂停）$/i;
const EXPLICIT_CONFIRMED_RE = /^(?:(?:已(?:经)?(?:人工)?(?:核实|确认)[,，]?\s*完成|已(?:经)?完成|确认完成|人工核实完成)了?|confirmed(?:\s+complete)?|verified(?:\s+complete)?)[。.!！]?$/i;
const OPT_MARKER_RE = /^(?:[（(]\s*([a-z]|\d+)\s*[）)]|([a-z]|\d+)\s*(?:[（(][^）)]*[）)]\s*)?(?:[.)、:：,，\-—]|\s+))\s*/i;
const CHOICE_PREFIX_RE = /^(?:(?:我?(?:就)?(?:用|选(?:择)?(?!项)|按|同意|走|采用)\s*)+|(?:use|choose|pick|option|plan)\s+)/i;
const LABEL_WORD_RE = /^(?:方案|选项)\s*/;
const CHOICE_SUFFIX_RE = /\s*(?:吧|好了|就行|即可)$/;
const LETTER_CHOICE_RE = /^(?:第\s*)?([a-z])(?:\s*[项个])?$/i;
const NEGATION_CHOICE_RE = /^(?:不要|不用|别用|别选|不选|排除|否决|don'?t\b|not\b)/i;
const LEAD_AFFIRM_RE = /^(?:(?:好(?:的)?|行|可以|嗯|没问题|同意|确认|ok(?:ay)?|yes|sure)\s*[,，、:：\s]+)+/i;
const OUTER_WRAP_PAIRS: ReadonlyArray<[string, string]> = [
  ["「", "」"], ["『", "』"], ["“", "”"], ['"', '"'], ["'", "'"], ["`", "`"], ["（", "）"], ["(", ")"], ["【", "】"], ["[", "]"],
];
const BUDGET_OPTIONS = ["继续执行", "停止并保留已完成结果"] as const;
const BUDGET_CONTINUE_RE = /^(?:(?:continue|proceed|approve|raise|increase|ok|yes)\b|继续|同意|批准|提高|调高|上调|追加|加预算|加钱|\$?\d+(?:\.\d+)?)/i;
const BUDGET_KEYWORD_RE = /(?:继续|提高|调高|上调|上限|预算|美元|usd|\$\d)/i;

export const isStopAnswer = (text: string): boolean => STOP_ANSWER_RE.test(text.trim()) || WHOLE_RUN_CANCEL_RE.test(text.trim());

interface ParsedOption { full: string; marker?: string; body: string; }

function stripOuterWrappers(raw: string): string {
  let cur = raw.trim();
  for (let i = 0; i < 2; i += 1) {
    const pair = OUTER_WRAP_PAIRS.find(([l, r]) => cur.length > 2 && cur.startsWith(l) && cur.endsWith(r) && !cur.slice(1, -1).includes(r));
    if (!pair) break;
    cur = cur.slice(1, -1).trim();
  }
  return cur;
}

function stripLeadAffirm(raw: string): string {
  const rest = raw.replace(LEAD_AFFIRM_RE, "").trim();
  return rest || raw.trim();
}

function parseOptionLabel(raw: string): ParsedOption {
  const full = raw.trim().replace(/\s+/g, " ").toLowerCase();
  const m = OPT_MARKER_RE.exec(full);
  if (!m) return { full, body: full };
  const marker = (m[1] ?? m[2])!.toLowerCase();
  const body = full.slice(m[0].length).trim();
  return body ? { full, marker, body } : { full, body: full };
}

function markerMatches(marker: string, option: ParsedOption, idx: number): boolean {
  if (option.marker === marker) return true;
  if (/^\d+$/.test(marker)) return Number(marker) - 1 === idx;
  if (/^[a-z]$/.test(marker) && !(option.marker && /^[a-z]$/.test(option.marker))) return marker.charCodeAt(0) - 97 === idx;
  return false;
}

function matchLetterIndex(letter: string, parsed: readonly ParsedOption[]): number {
  const byMarker = parsed.flatMap((p, idx) => (p.marker === letter ? [idx] : []));
  if (byMarker.length === 1) return byMarker[0]!;
  if (parsed.some((p) => Boolean(p.marker && /^[a-z]$/.test(p.marker)))) return -1;
  const idx = letter.charCodeAt(0) - 97;
  return idx >= 0 && idx < parsed.length ? idx : -1;
}

function matchPrefixedLabel(value: string, parsed: readonly ParsedOption[], opts: readonly string[], marker?: string): string | undefined {
  const hits = parsed.flatMap((p, idx) => {
    if (marker && !markerMatches(marker, p, idx)) return [];
    const base = [p.full, p.body].find((cand) => {
      if (!cand || !value.startsWith(cand)) return false;
      return /^(?:\s*[（(][^）)]*[）)])?(?:\s*[:：—-]|$)/.test(value.slice(cand.length));
    });
    if (!base) return [];
    const conflicts = parsed.some((other, j) => j !== idx && (value.includes(other.full) || (other.body && value.includes(other.body))));
    return conflicts ? [] : [opts[idx]!.trim()];
  });
  return hits.length === 1 ? hits[0] : undefined;
}

function resolveOptionAnswer(answer: string, opts?: readonly string[]) {
  const text = answer.trim();
  if (!opts?.length) return { text, meaning: text };
  const rawValue = text.replace(/[。.!！]+$/, "").replace(/\s+/g, " ").toLowerCase();
  const value = stripOuterWrappers(rawValue);
  const parsed = opts.map(parseOptionLabel);
  const exactFull = parsed.findIndex((p) => p.full === rawValue || p.full === value);
  if (exactFull >= 0) return { text, meaning: opts[exactFull]!.trim() };
  const lead = stripOuterWrappers(stripLeadAffirm(value));
  if (NEGATION_CHOICE_RE.test(value) || NEGATION_CHOICE_RE.test(lead)) return;
  const choice = stripOuterWrappers(
    stripOuterWrappers(lead.replace(CHOICE_PREFIX_RE, "").replace(LABEL_WORD_RE, "").trim())
      .replace(CHOICE_SUFFIX_RE, "")
      .trim(),
  );
  const numeric = /^\d+$/.test(choice);
  const ordinal = /^第([一二三四五六七八九十])[项个]$/.exec(choice);
  const letter = LETTER_CHOICE_RE.exec(choice)?.[1]?.toLowerCase();
  const cp = parseOptionLabel(choice);
  let index = -1;
  if (numeric) index = Number(choice) - 1;
  else if (ordinal) index = "一二三四五六七八九十".indexOf(ordinal[1]!);
  else if (letter) index = matchLetterIndex(letter, parsed);
  else {
    const hits = parsed.flatMap((p, i) => (
      p.full === lead || p.full === choice || p.body === value || p.body === lead || p.body === choice
      || (cp.marker && markerMatches(cp.marker, p, i) && cp.body === p.body) ? [i] : []
    ));
    if (hits.length === 1) index = hits[0]!;
  }
  const meaning = opts[index]?.trim();
  if (meaning) return { text: numeric || letter ? meaning : text, meaning };
  if (value.startsWith("确认") && parsed.filter((p) => value.includes(p.full)).length === 1
    && parsed.some((p) => value.startsWith("确认" + p.full))) return { text, meaning: text };
  const prefixed = matchPrefixedLabel(lead, parsed, opts)
    ?? (cp.marker ? matchPrefixedLabel(cp.body, parsed, opts, cp.marker) : undefined);
  if (prefixed) return { text, meaning: prefixed };
}

const isDeferralOrQuestion = (text: string): boolean => !text || QUESTION_ANSWER_RE.test(text) || PAUSE_ANSWER_RE.test(text);
const hasSubstantiveOptions = (options?: readonly string[]): boolean => Boolean(options?.some((o) => !PAUSE_ANSWER_RE.test(o) && !isStopAnswer(o)));

function cancelsRun(text: string): boolean {
  return CANCEL_COMMAND_RE.test(text) || text.split(/[,，;；。\n]/).some(part => WHOLE_RUN_CANCEL_RE.test(part.trim()));
}

export function interpretBudgetDecision(answer: string): "continue" | "stop" | undefined {
  const raw = answer.trim();
  const clean = stripOuterWrappers(stripLeadAffirm(raw));
  if (isDeferralOrQuestion(raw) || isDeferralOrQuestion(clean)) return;
  if (isStopAnswer(raw) || isStopAnswer(clean) || cancelsRun(clean)) return "stop";
  const resolved = resolveOptionAnswer(raw, BUDGET_OPTIONS);
  if (resolved) return isStopAnswer(resolved.meaning) ? "stop" : "continue";
  if (NEGATION_CHOICE_RE.test(clean)) return "stop";
  if (BUDGET_CONTINUE_RE.test(clean) || BUDGET_KEYWORD_RE.test(clean)) return "continue";
}

export function interpretDecision(step: StepState, answer: string, retry = false) {
  const raw = answer.trim();
  if (isDeferralOrQuestion(raw)) return;
  const { kind, options } = step.decision!;
  const held = kind === "unconfirmed_action" || Boolean(externalIssue(step));
  const resolved = resolveOptionAnswer(raw, options);
  const text = resolved?.meaning ?? raw;
  const clean = resolved ? text : stripOuterWrappers(stripLeadAffirm(text));
  if (isDeferralOrQuestion(clean)) return;
  const failed = held && CONFIRMED_FAILED_RE.test(clean);
  if (cancelsRun(clean) || (failed && !step.supersededByFirstPass && !retry)) return { text, action: "cancel_run" } as const;
  if (step.supersededByFirstPass && (retry || !held || ONLY_STEP_CANCEL_RE.test(clean))) return;
  if (ONLY_STEP_CANCEL_RE.test(clean)) return { text, action: "cancel_step" } as const;
  const confirmed = held && EXPLICIT_CONFIRMED_RE.test(clean);
  if (held ? (!retry && !confirmed && !failed) : (!retry && !resolved && hasSubstantiveOptions(options))) return;
  return { text: resolved?.text ?? text, action: "accept", held, confirmed, failed } as const;
}
