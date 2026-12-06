// OMP sends both message deltas and full histories, with or without session entry wrappers.
export type ForegroundTurnKind = "human" | "human_retry" | "advisor" | "extension" | "btw" | "unknown";
export type NonHumanTurnOrigin = Exclude<ForegroundTurnKind, "human" | "human_retry">;

export function isAdvisorAgentCtx(ctx: any): boolean {
  if (ctx?.isAdvisor === true) return true;
  const a = ctx?.agent;
  const names = typeof a === "string" ? [a] : [a?.id, a?.name, a?.kind, a?.role, a?.type];
  return names.some((name) => typeof name === "string" && /\b(?:advisor|watchdog)\b/i.test(name));
}

const customType = (m: any) => String(m?.customType ?? "").toLowerCase();
export const isAdvisorMessage = (m: any) =>
  m?.role === "advisor" || customType(m) === "advisor" || customType(m).startsWith("advisor-");
export const isExtensionWakeupMessage = (m: any) => customType(m) === "omp-enhance-flow-event";
export const isBtwMessage = (m: any) => customType(m) === "omp-enhance-btw";

export function hostMessages(entries: unknown): any[] {
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((raw) => {
    const m = raw?.message ?? raw;
    if (!m || typeof m !== "object") return [];
    const msg = !m.customType && raw.customType ? { ...m, customType: raw.customType } : m;
    return msg.role || msg.stopReason || isAdvisorMessage(msg) || isExtensionWakeupMessage(msg) || isBtwMessage(msg)
      || customType(msg) === "omp-enhance-skill" ? [msg] : [];
  });
}

export function sliceMessagesAfterLastUser(messages: readonly any[]): any[] {
  const normalized = hostMessages(messages);
  for (let i = normalized.length - 1; i >= 0; i--) {
    if (normalized[i].role === "user") return normalized.slice(i + 1);
  }
  return normalized;
}

export function visibleText(m: any): string {
  const content = m?.content ?? m?.text;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.map((p) => typeof p === "string" ? p : p?.type === "text" && typeof p.text === "string" ? p.text : "").join("\n").trim();
}

export const isToolBlock = (p: any) => p?.type === "toolCall" || p?.type === "toolUse" || p?.type === "tool_use";

function readTurnEvidence(event: any, ctx: any) {
  // Take each source once. getBranch() may advance between host events.
  const branch = ctx?.sessionManager?.getBranch?.() ?? [];
  const tails = [sliceMessagesAfterLastUser(event?.messages ?? []), sliceMessagesAfterLastUser(branch)];
  const triggers = [event?.triggerReason, ctx?.turnOrigin].map((v) => String(v ?? "").toLowerCase());
  let origin: NonHumanTurnOrigin | null = null;
  if (isAdvisorAgentCtx(ctx) || triggers.includes("advisor") || triggers.includes("watchdog") || tails.some((t) => t.some(isAdvisorMessage))) origin = "advisor";
  else if (triggers.includes("btw") || tails.some(t => t.some(isBtwMessage))) origin = "btw";
  else if (triggers.includes("unknown")) origin = "unknown";
  else if (triggers.includes("extension") || tails.some(t => t.some(isExtensionWakeupMessage))) origin = "extension";
  const developerTail = tails.some((tail) => tail.at(-1)?.role === "developer" && tail.at(-2)?.role === "assistant");
  return { origin, developerTail, branch };
}

export function detectNonHumanTurnOrigin(event: any, ctx: any) {
  return readTurnEvidence(event, ctx).origin;
}

export function isHostAutoRetryTail(event: any, ctx: any): boolean {
  const evidence = readTurnEvidence(event, ctx);
  return !evidence.origin && evidence.developerTail;
}

function continues(event: any, evidence: ReturnType<typeof readTurnEvidence>): boolean {
  return !evidence.origin && (event?.willContinue === true || evidence.developerTail);
}

export function isHostAutoRetryAgentEnd(event: any, ctx: any): boolean {
  return continues(event, readTurnEvidence(event, ctx));
}

interface ForegroundTurn {
  kind: ForegroundTurnKind;
  phase: "active" | "idle";
  // Independent host identities for the committed user entry and the input hook.
  // OMP can emit before_agent_start before committing the new branch entry.
  branchKey?: string;
  inputId?: string;
}

function branchBoundary(entries: unknown) {
  const messages = hostMessages(entries);
  const users = messages.filter((m) => m.role === "user");
  const last = users.at(-1);
  return {
    key: last ? JSON.stringify([users.length, last.id, last.timestamp, visibleText(last)]) : undefined,
    atUser: messages.at(-1)?.role === "user",
  };
}

// A queued input is not evidence that the currently executing agent changed origin.
// Only a fresh user boundary can promote an unknown/advisory turn to human.
export class ForegroundTurns {
  private readonly turns = new Map<string, ForegroundTurn>();

  isBtwTurn(id: string): boolean { return this.turns.get(id)?.kind === "btw"; }

  currentInputId(id: string): string | undefined {
    const turn = this.turns.get(id);
    return turn?.kind === "human" || turn?.kind === "human_retry" ? turn.inputId : undefined;
  }

  start(id: string, event: any, ctx: any, before?: { inputId?: string; prompt: string }): void {
    const previous = this.turns.get(id);
    const evidence = readTurnEvidence(event, ctx);
    const explicit = evidence.origin;
    const branch = branchBoundary(evidence.branch);
    let kind: ForegroundTurnKind;
    if (previous?.kind === "btw") kind = "btw";
    else if (previous?.phase === "active" && previous.kind === "unknown" && !before && explicit === "extension") kind = "unknown";
    else if (previous?.kind === "advisor" && explicit) kind = "advisor";
    else if (explicit) kind = explicit;
    else if (before && (
      (before.inputId && before.inputId !== previous?.inputId)
      || (branch.atUser && branch.key !== previous?.branchKey)
      || (!previous && !branch.key && before.prompt)
    )) kind = "human";
    else if (previous?.phase === "active") kind = previous.kind;
    else if (previous?.kind === "human_retry") kind = "human_retry";
    else kind = "unknown";
    this.turns.set(id, { phase: "active", kind, branchKey: branch.key, inputId: before?.inputId ?? previous?.inputId });
  }

  message(id: string, event: any, ctx?: any, inputId?: string): void {
    const m = hostMessages([event])[0];
    const previous = this.turns.get(id);
    let kind: ForegroundTurnKind;
    if (isBtwMessage(m)) kind = "btw";
    else if (previous?.kind === "btw") return;
    else if (isAdvisorMessage(m)) kind = "advisor";
    else if (m?.role === "user") kind = "human";
    else if (previous?.kind === "advisor" || (previous?.phase === "active" && previous.kind === "unknown")) return;
    else if (isExtensionWakeupMessage(m)) kind = "extension";
    else if (customType(m) === "omp-enhance-skill") kind = "human";
    else return;
    this.turns.set(id, { phase: "active", kind, branchKey: branchBoundary(ctx?.sessionManager?.getBranch?.()).key, inputId: m?.role === "user" ? inputId : previous?.inputId });
  }

  origin(id: string, ctx?: any, event?: any): NonHumanTurnOrigin | null {
    const current = this.turns.get(id);
    const evidence = readTurnEvidence(event, ctx);
    const live = evidence.origin;
    if (current?.kind === "btw") return "btw";
    if (live === "advisor" || (current?.phase === "active" && current.kind === "advisor")) return "advisor";
    if (live === "btw" || live === "unknown") return live;
    if (current?.phase === "active" && current.kind === "unknown") return "unknown";
    if (live) return live;
    // Cold attachment has no previously authenticated turn. Only a current
    // user boundary can authorize a tool before the first lifecycle event.
    if (!current) return branchBoundary(evidence.branch).atUser ? null : "unknown";
    if (current.kind === "extension" || current.kind === "unknown") return current.kind;
    return null;
  }

  end(id: string, event: any, ctx: any): "retry" | "human" | "other" {
    const previous = this.turns.get(id);
    const evidence = readTurnEvidence(event, ctx);
    const human = (previous?.kind === "human" || previous?.kind === "human_retry") && !evidence.origin;
    const retry = human && continues(event, evidence);
    if (previous?.kind === "btw" && (event?.willContinue === true || evidence.developerTail)) return "retry";
    if (previous) this.turns.set(id, {
      phase: "idle", kind: retry ? "human_retry" : "unknown",
      branchKey: branchBoundary(evidence.branch).key, inputId: previous.inputId,
    });
    return retry ? "retry" : human ? "human" : "other";
  }

  clear(): void { this.turns.clear(); }
}
