import type { StepState } from "./types.ts";
import { requiresExternalConfirmation } from "./receipts.ts";
export type ReconciliationDecision = "confirmed" | "failed" | "retry" | "cancel_run" | "keep_paused";
export type ExplicitDecisionAction = "accept" | "confirmed_done" | "retry_once" | "keep_paused" | "cancel_step" | "cancel_run";
export interface InterpretedDecision {
  text: string; action: "accept" | "cancel_step" | "cancel_run"; held?: boolean; confirmed?: boolean; failed?: boolean; retry?: boolean;
}
const CANCEL_COMMAND_RE = /^(?:请)?(?:停止|停下|取消|终止|stop|cancel|abort)[。.!！]?$/i;
const WHOLE_RUN_CANCEL_RE = /^(?:请|还是|那|那就|干脆)?(?:取消(?:本次|整个|全部|当前)?任务|取消整个计划|停止(?:本次|整个|当前)?任务|全部取消|cancel\s+(?:the\s+)?(?:whole\s+)?(?:run|plan|task)|abort\s+(?:run|plan|task))[。.!！]?$/i;
const ONLY_STEP_CANCEL_RE = /^(?:请)?(?:仅取消(?:此|该|本)步骤|只取消(?:这|此|该|本)一步|cancel\s+(?:this\s+)?step\s+only)[。.!！]?$/i;
const CONFIRMED_FAILED_RE = /^(?:已确认未成功|确认失败|未成功)[。.!！]?$/i;
const QUESTION_RE = /[?？]\s*$|^(?:请问|能否|能不能|可否|可以吗)[^。!！\n]*$|[吗][。.!！]?\s*$/i;
const PAUSE_RE = /^(?:请)?(?:先)?(?:暂停|保持暂停|稍后|稍等|先等|等等|等我|挂起|先不选|(?:仍然|暂时)?无法核实|暂未核实(?:清楚)?|(?:pause|hold|wait))[。.!！]?\s*$|(?:稍后定|（保持暂停）)[。.!！]?\s*$/i;
const HELD_PAUSE_OPT_RE = /保持暂停|暂未核实|无法核实|稍后再查|稍后再决定/;
const HELD_RETRY_OPT_RE = /重新执行|未生效/;
const HELD_UNCERTAIN_RE = /不明|未知/;
const HELD_CONFIRMED_OPT_RE = /已生效|核实完成|确认已|确认放行/;
const EXPLICIT_CONFIRMED_RE = /^(?:已人工核实完成|已核实完成|已确认完成|确认完成|已完成|已确认外部已生效|confirmed(?:\s+complete)?|verified(?:\s+complete)?)[。.!！]?$/i;
const OPT_MARKER_RE = /^(?:[（(]\s*([a-z]|\d+)\s*[）)]|([a-z]|\d+)\s*(?:[.)、:：,，\-—]|\s+))\s*/i;
export const isPauseOrQuestion = (text: string): boolean => {
  const s = text.trim();
  return !s || PAUSE_RE.test(s) || QUESTION_RE.test(s);
};
export const cancelsRun = (text: string): boolean =>
  CANCEL_COMMAND_RE.test(text.trim()) || text.split(/[,，;；。\n]/).some((p) => WHOLE_RUN_CANCEL_RE.test(p.trim()));
function parseOption(raw: string): { full: string; marker?: string; body: string } {
  const full = raw.trim().replace(/\s+/g, " ").toLowerCase();
  const m = OPT_MARKER_RE.exec(full);
  if (!m) return { full, body: full };
  const body = full.slice(m[0].length).trim();
  return body ? { full, marker: (m[1] ?? m[2])!.toLowerCase(), body } : { full, body: full };
}
function matchSingleOption(raw: string, opts: readonly string[], parsed: ReturnType<typeof parseOption>[]) {
  const rawToken = raw.trim().replace(/[。.!！]+$/, "").replace(/\s+/g, " ");
  const pref = /^(?:请|那就|我|就)?(?:选(?:择|项)?|用|走|采纳)?\s*(?:方案|选项|option|choice)?\s*([a-z]|\d+)(?:(?:\s*[:：,，.—\-]\s*|\s+)(.+))?$/i.exec(rawToken);
  const value = (pref && !pref[2] ? pref[1]! : rawToken).toLowerCase();
  const exact = parsed.findIndex((p) => p.full === value || p.body === value || (pref?.[2] ? p.body === pref[2].trim().toLowerCase() : false));
  if (exact >= 0) return { text: opts[exact]!.trim(), meaning: opts[exact]!.trim() };
  if (/^\d+$/.test(value)) {
    const picked = opts[Number(value) - 1]?.trim();
    return picked ? { text: picked, meaning: picked } : { outOfRange: true };
  }
  if (/^[a-z]$/.test(value)) {
    const byMarker = parsed.flatMap((p, i) => (p.marker === value ? [i] : []));
    const hasLetterMarkers = parsed.some((p) => Boolean(p.marker && /^[a-z]$/.test(p.marker)));
    const idx = byMarker.length === 1 ? byMarker[0]! : (hasLetterMarkers ? -1 : value.charCodeAt(0) - 97);
    const picked = opts[idx]?.trim();
    return picked ? { text: picked, meaning: picked } : { outOfRange: true };
  }
  return undefined;
}
export function resolveOptionIndex(answer: string, opts?: readonly string[]): { text?: string; meaning?: string; outOfRange?: boolean } | undefined {
  if (!opts?.length) return undefined;
  const parsed = opts.map(parseOption);
  const direct = matchSingleOption(answer, opts, parsed);
  if (direct) return direct;
  const clauses = answer.split(/[,，;；。?？!！\n]+/).map((c) => c.trim()).filter(Boolean);
  if (clauses.length < 2) return undefined;
  const hits = clauses.map((c) => matchSingleOption(c, opts, parsed)).filter((h) => h && !h.outOfRange);
  return hits.length === 1 ? hits[0] : undefined;
}
function interpretVerifiedReconciliation(verified: ReconciliationDecision): InterpretedDecision | undefined {
  if (verified === "keep_paused") return undefined;
  if (verified === "cancel_run") return { text: "取消本次任务", action: "cancel_run" };
  if (verified === "confirmed") return { text: "已确认外部已生效", action: "accept", held: true, confirmed: true, failed: false };
  const text = verified === "retry" ? "已确认外部未生效，重新执行一次" : "已确认未成功";
  return { text, action: "accept", held: true, confirmed: false, failed: true, retry: verified === "retry" };
}
function interpretExplicitAction(
  action: ExplicitDecisionAction, held: boolean, raw: string, resolvedText: string | undefined,
): InterpretedDecision | undefined {
  if (action === "keep_paused") return undefined;
  if (action === "cancel_run") return { text: resolvedText ?? (raw || "取消本次任务"), action: "cancel_run" };
  if (action === "confirmed_done") return { text: resolvedText ?? (raw || "已确认外部已生效"), action: "accept", held: true, confirmed: true, failed: false };
  if (action === "retry_once") return { text: resolvedText ?? (raw || "已确认外部未生效，重新执行一次"), action: "accept", held: true, confirmed: false, failed: true, retry: true };
  if (action === "cancel_step") return held ? undefined : { text: resolvedText ?? (raw || "仅取消当前步骤"), action: "cancel_step" };
  return held ? undefined : { text: resolvedText ?? raw, action: "accept", held: false, confirmed: false, failed: false };
}
function interpretHeldDecision(raw: string, meaning: string, resolvedText: string | undefined, matchedOpt: boolean, retry: boolean): InterpretedDecision | undefined {
  if (HELD_PAUSE_OPT_RE.test(meaning) || isPauseOrQuestion(raw) || isPauseOrQuestion(meaning) || (!matchedOpt && HELD_UNCERTAIN_RE.test(raw))) return undefined;
  if (cancelsRun(meaning) || (matchedOpt && meaning.includes("取消"))) return { text: meaning, action: "cancel_run" };
  if (retry || (matchedOpt && HELD_RETRY_OPT_RE.test(meaning))) {
    return { text: resolvedText ?? raw, action: "accept", held: true, confirmed: false, failed: true, retry: true };
  }
  const failed = CONFIRMED_FAILED_RE.test(meaning);
  if (failed) return { text: meaning, action: "cancel_run" };
  const confirmed = EXPLICIT_CONFIRMED_RE.test(meaning) || (matchedOpt && HELD_CONFIRMED_OPT_RE.test(meaning) && !HELD_UNCERTAIN_RE.test(meaning));
  return confirmed ? { text: resolvedText ?? raw, action: "accept", held: true, confirmed: true, failed: false } : undefined;
}
export function interpretDecision(
  step: StepState, answer: string, retry = false, verified?: ReconciliationDecision, decisionAction?: ExplicitDecisionAction,
): InterpretedDecision | undefined {
  if (verified) return interpretVerifiedReconciliation(verified);
  const raw = answer.trim(), held = requiresExternalConfirmation(step);
  const resolved = raw ? resolveOptionIndex(raw, step.decision?.options) : undefined;
  if (resolved?.outOfRange) return undefined;
  if (decisionAction && (decisionAction !== "accept" || !held)) return interpretExplicitAction(decisionAction, held, raw, resolved?.text);
  if (!raw) return undefined;
  const meaning = resolved?.meaning ?? raw;
  if (ONLY_STEP_CANCEL_RE.test(meaning)) return { text: meaning, action: "cancel_step" };
  if (held) return interpretHeldDecision(raw, meaning, resolved?.text, Boolean(resolved?.meaning), retry);
  if (PAUSE_RE.test(meaning) || (!resolved && isPauseOrQuestion(raw))) return undefined;
  if (cancelsRun(meaning)) return { text: meaning, action: "cancel_run" };
  return { text: resolved?.text ?? raw, action: "accept", held: false, confirmed: false, failed: false };
}
