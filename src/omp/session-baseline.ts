import { recordDiagnostic } from "../core/diagnostics.ts";
import { isCompanionTool, resolveRoleActiveTools } from "../core/policy.ts";
import { extractModelSpecThinking, resolveEffectiveRoleModelSpec, resolveModelSpec } from "../core/settings.ts";
import { modelSettingsReader } from "./host-adapter.ts";
import type { EnhanceSettings, RoleSpec } from "../core/types.ts";

function sameModel(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const ma = a as { provider?: unknown; id?: unknown }, mb = b as { provider?: unknown; id?: unknown };
  return Boolean(ma.id && ma.provider === mb.provider && ma.id === mb.id);
}

type SessionBaselineState = {
  baseModel: unknown; baseThinking?: string; baseActiveTools?: string[];
  modelOverridden: boolean; overriddenModel: unknown;
  thinkingOverridden: boolean; overriddenThinking?: string;
  toolsOverridden: boolean; appliedTools: string[]; manuallyDisabled: Set<string>;
};
const emptyBaselineState = (): SessionBaselineState => ({
  baseModel: undefined, modelOverridden: false, overriddenModel: undefined,
  thinkingOverridden: false, toolsOverridden: false, appliedTools: [], manuallyDisabled: new Set(),
});

export class SessionBaselineManager {
  private st: SessionBaselineState = emptyBaselineState();

  setActiveSession(_sessionId: string): void {}

  reconcileManualChanges(pi: any, ctx: any, _sessionId?: string): void {
    const st = this.st;
    this.reconcileTools(pi, st);
    const curModel = ctx?.model;
    if (curModel !== undefined && (!st.modelOverridden || !sameModel(curModel, st.overriddenModel))) {
      st.baseModel = curModel; st.modelOverridden = false; st.overriddenModel = undefined;
    }
    const curThinking = pi?.getThinkingLevel?.();
    if (typeof curThinking === "string" && (!st.thinkingOverridden || curThinking !== st.overriddenThinking)) {
      st.baseThinking = curThinking; st.thinkingOverridden = false; st.overriddenThinking = undefined;
    }
  }

  private reconcileTools(pi: any, st: SessionBaselineState): void {
    if (!st.toolsOverridden) return;
    const live = this.getLiveActiveToolsIfReliable(pi);
    if (!live) return;
    const removed = st.appliedTools.filter(t => !live.includes(t));
    const added = live.filter(t => !st.appliedTools.includes(t));
    for (const t of removed) st.manuallyDisabled.add(t);
    for (const t of added) st.manuallyDisabled.delete(t);
    if (st.baseActiveTools) {
      st.baseActiveTools = [...new Set([...st.baseActiveTools, ...added])]
        .filter(t => !isCompanionTool(t) && !removed.includes(t));
    }
    st.appliedTools = live;
  }

  async applyToolOverrides(role: RoleSpec | null, pi: any, _sessionId?: string): Promise<void> {
    if (typeof pi?.setActiveTools !== "function") return;
    const st = this.st;
    this.reconcileTools(pi, st);
    const current = this.getLiveActiveToolsIfReliable(pi);
    if (!role) {
      if (st.toolsOverridden && st.baseActiveTools) await pi.setActiveTools([...st.baseActiveTools]);
      else if (current?.some(isCompanionTool)) await pi.setActiveTools(current.filter(n => !isCompanionTool(n)));
      st.toolsOverridden = false;
      st.appliedTools = [];
      st.manuallyDisabled.clear();
      return;
    }
    const allTools = pi.getAllTools?.() ?? current;
    if (!allTools) return;
    const base = current ?? allTools.map((t: { name: string }) => t.name);
    const desired = resolveRoleActiveTools(role, allTools, "foreground").filter(t => !st.manuallyDisabled.has(t));
    await pi.setActiveTools(desired);
    if (!st.toolsOverridden) st.baseActiveTools = base.filter((n: string) => !isCompanionTool(n));
    st.toolsOverridden = true;
    st.appliedTools = this.getLiveActiveToolsIfReliable(pi) ?? desired;
  }

  async applyPhaseTools(pi: any, desiredTools: readonly string[], _sessionId?: string): Promise<void> {
    if (typeof pi?.setActiveTools !== "function") return;
    const st = this.st;
    this.reconcileTools(pi, st);
    const filtered = desiredTools.filter((t) => !st.manuallyDisabled.has(t));
    if (!st.toolsOverridden) {
      const current = this.getLiveActiveToolsIfReliable(pi);
      if (current) st.baseActiveTools = current.filter((n) => !isCompanionTool(n));
    }
    try {
      await pi.setActiveTools(filtered);
      st.toolsOverridden = true;
      st.appliedTools = this.getLiveActiveToolsIfReliable(pi) ?? [...filtered];
    } catch (err) {
      recordDiagnostic("baseline:phase-tools", "Failed to apply phase active tools", { error: err });
    }
  }

  getLiveActiveToolsIfReliable(pi: any): string[] | null {
    // A strict subset (even []) is authoritative when the user disables tools.
    const live = pi?.getActiveTools?.();
    return Array.isArray(live) ? live.filter((t: unknown): t is string => typeof t === "string") : null;
  }

  async applyRoleOverrides(_sessionId: string, role: RoleSpec | null, pi: any, ctx: any, settings?: EnhanceSettings): Promise<void> {
    const st = this.st;
    this.reconcileManualChanges(pi, ctx);
    const reader = modelSettingsReader(pi, ctx);
    const effModelSpec = role ? resolveEffectiveRoleModelSpec(role, settings) : undefined;
    const baseCtx = st.modelOverridden && st.baseModel !== undefined && ctx && typeof ctx === "object"
      ? Object.create(ctx, { model: { value: st.baseModel, enumerable: true } }) : ctx;
    const resolvedModel = effModelSpec && effModelSpec !== "inherit" ? resolveModelSpec(effModelSpec, baseCtx, reader) : undefined;
    if (resolvedModel && typeof pi?.setModel === "function") {
      if (!st.modelOverridden) st.baseModel = ctx?.model ?? st.baseModel;
      await pi.setModel(resolvedModel);
      const restoredToBase = st.modelOverridden && st.baseModel !== undefined && sameModel(resolvedModel, st.baseModel);
      st.modelOverridden = !restoredToBase;
      st.overriddenModel = restoredToBase ? undefined : resolvedModel;
    } else if (st.modelOverridden) {
      if (st.baseModel !== undefined && typeof pi?.setModel === "function") await pi.setModel(st.baseModel);
      st.modelOverridden = false; st.overriddenModel = undefined;
    }
    const effectiveThinking = role?.thinking && role.thinking !== "inherit"
      ? role.thinking
      : (effModelSpec && effModelSpec !== "inherit" ? extractModelSpecThinking(effModelSpec, reader, ctx, resolvedModel) : undefined);
    if (effectiveThinking && typeof pi?.setThinkingLevel === "function") {
      if (!st.thinkingOverridden) st.baseThinking = pi?.getThinkingLevel?.() ?? st.baseThinking;
      pi.setThinkingLevel(effectiveThinking); st.thinkingOverridden = true; st.overriddenThinking = effectiveThinking;
    } else if (!effectiveThinking && st.thinkingOverridden) {
      if (st.baseThinking !== undefined && typeof pi?.setThinkingLevel === "function") pi.setThinkingLevel(st.baseThinking);
      st.thinkingOverridden = false; st.overriddenThinking = undefined;
    }
  }
  clear(): void { this.st = emptyBaselineState(); }
}
