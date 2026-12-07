import { recordDiagnostic } from "../core/diagnostics.ts";
import { isCheckpointResumable } from "../flow/state.ts";
import { executePauseFlow } from "./flow-control.ts";
import { extractIncomingHostInput } from "./flow-input-sync.ts";
import { resumeFlow } from "./flow-resume.ts";
import type { OmpComposerKeyEvent } from "./host-adapter.ts";
import { collectResumableFlowCandidates } from "./hub-helpers.ts";
import type { WorkspaceHub } from "./hub.ts";

const PAUSE_SLASH_CMD_RE = /^\/pause(?:\s+([\s\S]*))?$/i;

function notifyUser(ctx: any, message: string, level: "info" | "warning" | "error" = "info"): void {
  if (typeof ctx?.ui?.notify === "function") {
    try { ctx.ui.notify(message, level); return; } catch {}
  }
}

export function handleHostPauseInput(
  event: unknown,
  ctx: any,
  hub: WorkspaceHub,
): Promise<{ handled: true }> | undefined {
  const incoming = extractIncomingHostInput(event);
  if (!incoming) return undefined;
  const match = PAUSE_SLASH_CMD_RE.exec(incoming.text);
  if (!match) return undefined;
  const arg = (match[1] ?? "").trim();
  // Allow explicitly falling through to OMP's native global freeze screen.
  if (arg === "--freeze" || arg === "--native") return undefined;

  const originWs = hub.getWorkspace(ctx);
  const allWorkspaces = hub.hydrateTrackedWorkspaces(originWs, ctx);
  const running = allWorkspaces.filter((w) => {
    const snap = w.room.getSnapshot();
    return w.room.hasActiveLeaseOwnership() && snap.status === "running" && Boolean(snap.flowId);
  });
  // No locally running Enhance Flow: pass straight through to OMP's native /pause freeze screen.
  if (running.length === 0) return undefined;

  return (async (): Promise<{ handled: true }> => {
    const targets = arg
      ? running.filter((w) => w.room.getSnapshot().flowId === arg)
      : running;
    if (arg && targets.length === 0) {
      const msg = `未找到本窗正在运行的后台任务 "${arg}"。`;
      originWs.emitMessage(ctx, msg);
      return { handled: true };
    }
    const pausedIds: string[] = [];
    const errors: string[] = [];
    for (const targetWs of targets) {
      const flowId = targetWs.room.getSnapshot().flowId ?? undefined;
      try {
        const res = await executePauseFlow(hub, originWs, { flowId, cwd: targetWs.cwd, message: "Paused via /pause" }, ctx);
        if (res.paused && res.flowId) pausedIds.push(res.flowId);
        else errors.push(`${flowId ?? targetWs.cwd}: ${res.reason ?? "未能确认暂停"}`);
      } catch (err) {
        recordDiagnostic("shortcut:pause", `Failed to pause running Flow ${flowId ?? ""} via /pause`, { cwd: targetWs.cwd, error: err });
        errors.push(`${flowId ?? targetWs.cwd}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const parts: string[] = [];
    if (pausedIds.length === 1) {
      parts.push(`⏸ 已暂停后台任务 ${pausedIds[0]}（检查点已落盘，主会话已释放；按 F5 或在 /flow 中按 F5/r 可随时续跑）`);
    } else if (pausedIds.length > 1) {
      parts.push(`⏸ 已暂停 ${pausedIds.length} 个后台任务 (${pausedIds.join(", ")})（检查点已落盘，主会话已释放；在 /flow 中选择目标后按 F5/r 续跑）`);
    }
    if (errors.length > 0) parts.push(`⚠ 未能暂停: ${errors.join("；")}`);
    if (parts.length > 0) originWs.emitMessage(ctx, parts.join("\n"));
    return { handled: true };
  })();
}

function matchesHostRetryKey(ctx: any, key: OmpComposerKeyEvent): boolean {
  const kb = ctx?.keybindings;
  if (kb && typeof kb.matches === "function") {
    try { return Boolean(kb.matches(key, "app.retry")); } catch {}
  }
  const id = typeof key.id === "string" ? key.id.toLowerCase() : typeof key.key === "string" ? key.key.toLowerCase() : "";
  return id === "f5" || id === "alt+r";
}

function hasHostRetryableAssistantTurn(ctx: any): boolean {
  const fn = ctx?.sessionManager?.getBranch ?? ctx?.sessionManager?.getEntries;
  if (typeof fn === "function") {
    try {
      const entries: any[] = fn.call(ctx.sessionManager) ?? [];
      for (let i = entries.length - 1; i >= 0; i--) {
        const m = entries[i]?.type === "message" ? entries[i].message : entries[i];
        if (!m || typeof m !== "object") continue;
        if (m.role === "assistant") return m.stopReason === "error" || m.stopReason === "aborted";
        if (m.role === "user") return false;
      }
    } catch {}
  }
  const direct = ctx?.getLastAssistantMessage?.();
  return Boolean(direct && (direct.stopReason === "error" || direct.stopReason === "aborted"));
}

export function attachHostRetryShortcut(hub: WorkspaceHub, ctx: any): (() => void) | undefined {
  const addKeyHandler = ctx?.ui?.composer?.addKeyHandler;
  if (typeof addKeyHandler !== "function") return undefined;
  let resuming = false;
  return addKeyHandler((key: OmpComposerKeyEvent): boolean => {
    if (!key || key.kind === "release" || key.kind === "repeat") return false;
    if (!matchesHostRetryKey(ctx, key)) return false;
    // Preserve OMP native F5 retry whenever the main session is busy or its latest turn failed.
    if (ctx?.isIdle?.() === false || hasHostRetryableAssistantTurn(ctx)) return false;

    let originWs;
    let allWorkspaces;
    try {
      originWs = hub.getWorkspace(ctx);
      allWorkspaces = hub.hydrateTrackedWorkspaces(originWs, ctx);
    } catch {
      return false;
    }
    const allCandidates = collectResumableFlowCandidates(allWorkspaces);
    const localCandidates = allCandidates.filter((c) => c.ws.cwd === originWs.cwd);
    const candidates = localCandidates.length > 0 ? localCandidates : allCandidates;
    if (candidates.length === 0) return false;

    if (resuming) {
      notifyUser(ctx, "正在续跑后台任务，请稍候…", "info");
      return true;
    }
    if (candidates.length > 1) {
      const ids = candidates.slice(0, 4).map((c) => c.flowId).join(", ");
      notifyUser(ctx, `存在 ${candidates.length} 个可续跑任务 (${ids})，请打开 /flow 选择目标后按 F5 续跑。`, "info");
      return true;
    }
    const cand = candidates[0]!;
    if (cand.status === "waiting_input") {
      notifyUser(ctx, `⏸ 任务 ${cand.flowId} 正等待你在主会话拍板/回复，无法按 F5 跳过。请直接输入回复或打开 /flow 查看详情。`, "warning");
      return true;
    }
    const cp = !cand.ws.store.isClosed() ? cand.ws.store.getFlowCheckpoint(cand.flowId) : null;
    if (!cp || !isCheckpointResumable(cp)) return false;

    resuming = true;
    notifyUser(ctx, `▶ 正在续跑后台任务 ${cand.flowId}…`, "info");
    void resumeFlow({
      hub, originWs, ctx, activeRole: null,
      source: { kind: "drawer", version: cp.stateVersion },
      params: { cwd: cand.ws.cwd, flowId: cand.flowId },
      toolResult: (value) => value,
    }).then(
      (res: any) => {
        if (res?.resumed === true) {
          notifyUser(ctx, `▶ 已续跑后台任务 ${cand.flowId}（后台执行中，输入 /flow 查看实时动态）`, "info");
        } else {
          const reason = res?.error ?? res?.reason ?? "未能确认续跑，请查看 /flow 状态";
          notifyUser(ctx, `⚠ 未能续跑 ${cand.flowId}: ${reason}`, "warning");
        }
      },
      (err: unknown) => {
        recordDiagnostic("shortcut:f5", `Failed to resume Flow ${cand.flowId} via F5 shortcut`, { cwd: cand.ws.cwd, error: err });
        notifyUser(ctx, `⚠ 续跑 ${cand.flowId} 失败: ${err instanceof Error ? err.message : String(err)}`, "warning");
      },
    ).finally(() => { resuming = false; });
    return true;
  });
}
