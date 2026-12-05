import { normalizeUsageSummary } from "../core/settings.ts";
import type { SupervisorDecision, UsageSummary } from "../core/types.ts";

interface SessionUsageSource {
  messages?: Array<{ role?: string; usage?: unknown }>;
  getLastAssistantMessage?: () => { usage?: unknown } | null;
}

export function extractSessionUsage(session: SessionUsageSource | null, startIndex = 0): UsageSummary | null {
  if (Array.isArray(session?.messages)) {
    const messages = session.messages;
    let inputTokens = 0, outputTokens = 0, costUsd = 0, found = false;
    for (let i = Math.max(0, startIndex); i < messages.length; i++) {
      const msg = messages[i];
      if (msg?.role !== "assistant") continue;
      const u = normalizeUsageSummary(msg.usage);
      if (u) { found = true; inputTokens += u.inputTokens; outputTokens += u.outputTokens; costUsd += u.costUsd; }
    }
    if (found) return { inputTokens, outputTokens, costUsd };
    if (startIndex > 0 || messages.length > 0) return null;
  }
  return normalizeUsageSummary(session?.getLastAssistantMessage?.()?.usage);
}

export function stageUsage(base: UsageSummary | null, decisions: readonly SupervisorDecision[]): UsageSummary | null {
  let total = base ? { ...base } : null;
  for (const { usage } of decisions) {
    if (!usage) continue;
    total ??= { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    total.inputTokens += usage.inputTokens;
    total.outputTokens += usage.outputTokens;
    total.costUsd += usage.costUsd;
  }
  return total;
}
