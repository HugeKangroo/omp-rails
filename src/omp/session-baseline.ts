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

export class SessionBaselineManager {
  private baseModel: unknown = undefined;
  private baseThinking: string | undefined = undefined;
  private baseActiveTools: string[] | undefined = undefined;
  private modelOverridden = false;
  private overriddenModel: unknown = undefined;
  private thinkingOverridden = false;
  private overriddenThinking: string | undefined = undefined;
  private toolsOverridden = false;
  private appliedTools: string[] = [];
  private manuallyDisabled = new Set<string>();

  reconcileManualChanges(pi: any, ctx: any): void {
    this.reconcileTools(pi);
    const curModel = ctx?.model;
    if (curModel !== undefined) {
      if (!this.modelOverridden || !sameModel(curModel, this.overriddenModel)) {
        this.baseModel = curModel; this.modelOverridden = false; this.overriddenModel = undefined;
      }
    }
    const curThinking = pi?.getThinkingLevel?.();
    if (typeof curThinking === "string") {
      if (!this.thinkingOverridden || curThinking !== this.overriddenThinking) {
        this.baseThinking = curThinking; this.thinkingOverridden = false; this.overriddenThinking = undefined;
      }
    }
  }

  private reconcileTools(pi: any): void {
    if (!this.toolsOverridden) return;
    const live = this.getLiveActiveToolsIfReliable(pi);
    if (!live) return;
    const removed = this.appliedTools.filter(t => !live.includes(t));
    const added = live.filter(t => !this.appliedTools.includes(t));
    for (const t of removed) this.manuallyDisabled.add(t);
    for (const t of added) this.manuallyDisabled.delete(t);
    if (this.baseActiveTools) {
      this.baseActiveTools = [...new Set([...this.baseActiveTools, ...added])]
        .filter(t => !isCompanionTool(t) && !removed.includes(t));
    }
    this.appliedTools = live;
  }

  async applyToolOverrides(role: RoleSpec | null, pi: any): Promise<void> {
    if (typeof pi?.setActiveTools !== "function") return;
    this.reconcileTools(pi);
    const current = this.getLiveActiveToolsIfReliable(pi);
    if (!role) {
      if (this.toolsOverridden && this.baseActiveTools) await pi.setActiveTools([...this.baseActiveTools]);
      else if (current?.some(isCompanionTool)) await pi.setActiveTools(current.filter(n => !isCompanionTool(n)));
      this.toolsOverridden = false;
      this.appliedTools = [];
      this.manuallyDisabled.clear();
      return;
    }
    const allTools = pi.getAllTools?.() ?? current;
    if (!allTools) return;
    const base = current ?? allTools.map((t: { name: string }) => t.name);
    const desired = resolveRoleActiveTools(role, allTools, "foreground").filter(t => !this.manuallyDisabled.has(t));
    await pi.setActiveTools(desired);
    if (!this.toolsOverridden) this.baseActiveTools = base.filter((n: string) => !isCompanionTool(n));
    this.toolsOverridden = true;
    this.appliedTools = this.getLiveActiveToolsIfReliable(pi) ?? desired;
  }

  async applyPhaseTools(pi: any, desiredTools: readonly string[]): Promise<void> {
    if (typeof pi?.setActiveTools !== "function") return;
    this.reconcileTools(pi);
    const filtered = desiredTools.filter((t) => !this.manuallyDisabled.has(t));
    if (!this.toolsOverridden) {
      const current = this.getLiveActiveToolsIfReliable(pi);
      if (current) this.baseActiveTools = current.filter((n) => !isCompanionTool(n));
    }
    try {
      await pi.setActiveTools(filtered);
      this.toolsOverridden = true;
      this.appliedTools = this.getLiveActiveToolsIfReliable(pi) ?? [...filtered];
    } catch {}
  }

  getLiveActiveToolsIfReliable(pi: any): string[] | null {
    // A strict subset (even []) is authoritative when the user disables tools.
    const live = pi?.getActiveTools?.();
    return Array.isArray(live) ? live.filter((t: unknown): t is string => typeof t === "string") : null;
  }

  async applyRoleOverrides(_sessionId: string, role: RoleSpec | null, pi: any, ctx: any, settings?: EnhanceSettings): Promise<void> {
    this.reconcileManualChanges(pi, ctx);
    const reader = modelSettingsReader(pi, ctx);
    const effModelSpec = role ? resolveEffectiveRoleModelSpec(role, settings) : undefined;
    let resolvedModel: unknown = undefined;
    if (effModelSpec && effModelSpec !== "inherit") {
      if (!this.modelOverridden) this.baseModel = ctx?.model ?? this.baseModel;
      resolvedModel = resolveModelSpec(effModelSpec, ctx, reader);
      if (resolvedModel && typeof pi?.setModel === "function") {
        await pi.setModel(resolvedModel); this.modelOverridden = true; this.overriddenModel = resolvedModel;
      }
    } else if (this.modelOverridden) {
      if (this.baseModel !== undefined && typeof pi?.setModel === "function") await pi.setModel(this.baseModel);
      this.modelOverridden = false; this.overriddenModel = undefined;
    }
    const effectiveThinking = role?.thinking && role.thinking !== "inherit"
      ? role.thinking
      : (effModelSpec && effModelSpec !== "inherit" ? extractModelSpecThinking(effModelSpec, reader, ctx, resolvedModel) : undefined);
    if (effectiveThinking) {
      if (!this.thinkingOverridden) this.baseThinking = pi?.getThinkingLevel?.() ?? this.baseThinking;
      if (typeof pi?.setThinkingLevel === "function") {
        pi.setThinkingLevel(effectiveThinking); this.thinkingOverridden = true; this.overriddenThinking = effectiveThinking;
      }
    } else if (this.thinkingOverridden) {
      if (this.baseThinking !== undefined && typeof pi?.setThinkingLevel === "function") pi.setThinkingLevel(this.baseThinking);
      this.thinkingOverridden = false; this.overriddenThinking = undefined;
    }
  }

  clear(): void {
    this.baseModel = undefined; this.baseThinking = undefined; this.baseActiveTools = undefined;
    this.modelOverridden = false; this.overriddenModel = undefined;
    this.thinkingOverridden = false; this.overriddenThinking = undefined; this.toolsOverridden = false;
    this.appliedTools = []; this.manuallyDisabled.clear();
  }
}
