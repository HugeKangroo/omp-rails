import { recordDiagnostic } from "../core/diagnostics.ts";
import { isDirectResumableStatus } from "../core/flow-recovery.ts";
import { projectDeadCheckpointAsInterrupted } from "../core/store.ts";
import { isCheckpointResumable } from "../flow/state.ts";
import { executePauseFlow } from "./flow-control.ts";
import { extractIncomingHostInput } from "./flow-input-sync.ts";
import { resumeFlow } from "./flow-resume.ts";
import type { OmpComposerKeyEvent } from "./host-adapter.ts";
import type { WorkspaceHub } from "./hub.ts";
import { decodeTerminalInput, isEnhanceOverlayActive } from "../ui/kit.ts";

const PAUSE_SLASH_CMD_RE = /^\/pause(?:\s+([\s\S]*))?$/i;

function notifyUser(ctx: any, message: string, level: "info" | "warning" | "error" = "info"): void {
  if (typeof ctx?.ui?.notify === "function") {
    try { ctx.ui.notify(message, level); return; } catch (error) { recordDiagnostic("shortcut:notify", "Host UI notify failed", { error }); }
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
  const snap = originWs.room.getSnapshot();
  const runningId = originWs.room.hasActiveLeaseOwnership() && snap.status === "running" && snap.flowId ? snap.flowId : null;
  // No locally running Enhance Flow in this project: pass straight through to OMP's native /pause freeze screen.
  if (!runningId) return undefined;

  return (async (): Promise<{ handled: true }> => {
    if (arg && arg !== runningId) {
      originWs.emitMessage(ctx, `未找到当前项目正在运行的后台任务 "${arg}"（当前运行中: ${runningId}）。`);
      return { handled: true };
    }
    try {
      const res = await executePauseFlow(hub, originWs, { flowId: runningId, cwd: originWs.cwd, message: "Paused via /pause" }, ctx);
      if (res.paused && res.flowId) {
        originWs.emitMessage(ctx, `⏸ 已暂停后台任务 ${res.flowId}（检查点已落盘，主会话已释放；按 F5 或在 /flow 中按 F5/r 可随时续跑）`);
      } else {
        originWs.emitMessage(ctx, `⚠ 未能暂停 ${runningId}: ${res.reason ?? "未能确认暂停"}`);
      }
    } catch (err) {
      recordDiagnostic("shortcut:pause", `Failed to pause running Flow ${runningId} via /pause`, { cwd: originWs.cwd, error: err });
      originWs.emitMessage(ctx, `⚠ 暂停失败: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { handled: true };
  })();
}

function matchesHostRetryKey(ctx: any, key: OmpComposerKeyEvent, pi?: any): boolean {
  const kb = ctx?.keybindings ?? pi?.pi?.getKeybindings?.() ?? pi?.getKeybindings?.();
  if (kb && typeof kb.matches === "function") {
    try { return Boolean(kb.matches(key, "app.retry")); } catch (error) { recordDiagnostic("shortcut:keymatch", "Host keybinding match failed", { error }); }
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
    } catch (error) { recordDiagnostic("shortcut:turn", "Failed to inspect session branch for retryable turn", { error }); }
  }
  const direct = ctx?.getLastAssistantMessage?.();
  return Boolean(direct && (direct.stopReason === "error" || direct.stopReason === "aborted"));
}

export function attachHostRetryShortcut(hub: WorkspaceHub, ctx: any, pi?: any): (() => void) | undefined {
  const addKeyHandler = ctx?.ui?.composer?.addKeyHandler;
  const onTerminalInput = ctx?.ui?.onTerminalInput;
  if (typeof addKeyHandler !== "function" && typeof onTerminalInput !== "function") return undefined;
  let resuming = false;
  const triggerRetry = (): boolean => {
    // Never hijack F5/Alt+R while a fullscreen /flow or /role overlay is active,
    // or while the main session is busy / its latest turn failed (OMP native F5 retry).
    if (isEnhanceOverlayActive() || ctx?.isIdle?.() === false || hasHostRetryableAssistantTurn(ctx)) return false;

    let originWs;
    try {
      originWs = hub.getWorkspace(ctx);
    } catch {
      return false;
    }
    // Single-project single-active-Flow: inspect ONLY the current/latest Flow of this project.
    // Never interrupt a running Flow, never resurrect a cancelled Flow, and never dig past a newer
    // completed/cancelled Flow to resurrect an older historical failure.
    const liveSnap = originWs.room.getSnapshot();
    if (originWs.room.hasActiveLeaseOwnership() && liveSnap.status === "running") return false;
    if (originWs.store.isClosed()) return false;
    const rawLatest = originWs.store.listFlowCheckpoints(1)[0] ?? null;
    if (!rawLatest) return false;
    const latest = projectDeadCheckpointAsInterrupted(rawLatest);

    if (latest.status === "waiting_input") {
      notifyUser(ctx, `⏸ 任务 ${latest.flowId} 正等待你在主会话拍板/回复，无法按 F5 跳过。请直接输入回复或打开 /flow 查看详情。`, "warning");
      return true;
    }
    if (!isDirectResumableStatus(latest.status) || !isCheckpointResumable(latest)) return false;

    if (resuming) {
      notifyUser(ctx, "正在续跑后台任务，请稍候…", "info");
      return true;
    }
    const flowId = latest.flowId;

    resuming = true;
    notifyUser(ctx, `▶ 正在续跑后台任务 ${flowId}…`, "info");
    void resumeFlow({
      hub, originWs, ctx, activeRole: null,
      source: { kind: "drawer", version: latest.stateVersion },
      params: { flowId },
      toolResult: (value) => value,
    }).then(
      (res: any) => {
        if (res?.resumed === true) {
          notifyUser(ctx, `▶ 已续跑后台任务 ${flowId}（后台执行中，输入 /flow 查看实时动态）`, "info");
        } else {
          const reason = res?.error ?? res?.reason ?? "未能确认续跑，请查看 /flow 状态";
          notifyUser(ctx, `⚠ 未能续跑 ${flowId}: ${reason}`, "warning");
        }
      },
      (err: unknown) => {
        recordDiagnostic("shortcut:f5", `Failed to resume Flow ${flowId} via F5 shortcut`, { cwd: originWs.cwd, error: err });
        notifyUser(ctx, `⚠ 续跑 ${flowId} 失败: ${err instanceof Error ? err.message : String(err)}`, "warning");
      },
    ).finally(() => { resuming = false; });
    return true;
  };
  const disposers: Array<() => void> = [];
  if (typeof addKeyHandler === "function") {
    const offKey = addKeyHandler((key: OmpComposerKeyEvent): boolean => {
      if (!key || key.kind === "release" || key.kind === "repeat") return false;
      if (!matchesHostRetryKey(ctx, key, pi)) return false;
      return triggerRetry();
    });
    if (typeof offKey === "function") disposers.push(offKey);
  } else if (typeof onTerminalInput === "function") {
    const offTerm = onTerminalInput((data: string) => {
      if (isEnhanceOverlayActive()) return undefined;
      const ev = decodeTerminalInput(data);
      if (ev?.kind !== "key") return undefined;
      if (!matchesHostRetryKey(ctx, { id: ev.canonicalId, key: ev.key }, pi)) return undefined;
      return triggerRetry() ? { consume: true } : undefined;
    });
    if (typeof offTerm === "function") disposers.push(offTerm);
  }
  return disposers.length > 0 ? () => { for (const d of disposers) { try { d(); } catch (error) { recordDiagnostic("shortcut:dispose", "Shortcut disposer threw", { error }); } } } : undefined;
}
