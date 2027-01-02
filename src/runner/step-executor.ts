import { tmpdir } from "node:os";
import path from "node:path";
import { buildYieldCustomTool, classifyTurnOutcome, enrichAgentFrontmatter, prepareMethod } from "./agent-method.ts";
import { hasExplicitExternalMutatingGrant, intersectCapabilityGrants, resolveEffectiveStepGrant } from "../core/capability-grant.ts";
import { isStepRetryable } from "../core/dag-graph.ts";
import { REPLAN_OUTPUT_SCHEMA } from "../core/flow-loader.ts";
import { asRecord, isLocalUri, mergedWorkflowz, resolveSafeTargetRealpath, stripUriSelectors } from "../core/paths.ts";
import { evaluateToolPolicy, readBundledAgents, resolveReadOnlyAgentNames } from "../core/policy.ts";
import { addUsage, getOmpSettings, isModelCoolingDown, isModelInfraError, markModelUnavailable, modelIdentity, ZERO_USAGE } from "../core/settings.ts";
import { createToolLifecycleTracker, extractContentText, isToolAllowedByGrant, isToolAllowedInMode, isUnexecutedToolResult,
  queryHint, redactReceiptText, sanitizeReceiptText, type ToolLifecycleTracker } from "../core/tool-observation.ts";
import type { CapabilityGrant, CapabilityGrantOverride, StepDecisionRequest, StepMode } from "../core/types.ts";
import { clearActiveChildScope, disposeSessionSlot, drainInnerLeases, reapChildExecutionTree, registerActiveChildScope, releaseInnerLease,
  settleChildSession, trackInnerLease, withChildReentryGuard, type StepSessionHandle, type StepSessionSlot } from "./child-scope.ts";
import {
  appendStepSystemPrompt, buildChildAgentIdentity, buildNeedDecisionTool, buildPromptForModel, buildStepSystemPrompt, buildStepUserPrompt, classifyDirectUserSteer, pickModelSpec,
  reconcileChildSystemPrompt, resolveChildModelAndThinking, resolveRepairLock, type DiscoveredAgentSpec, type ExecuteStepTurnInput, type ExecuteStepTurnResult,
  type SteerDeliveryMode,
} from "./step-prompt.ts";
export { appendStepSystemPrompt, buildStepUserPrompt, classifyTurnOutcome, pickModelSpec, type DiscoveredAgentSpec, type ExecuteStepTurnInput };
const REVIEWER_TRIM_TOOLS = new Set(["web_search", "debug", "todo"]);
const listDiscoveredAgents = async (pi: any, cwd: string): Promise<DiscoveredAgentSpec[]> =>
  typeof pi?.pi?.discoverAgents === "function" ? ((await pi.pi.discoverAgents(cwd))?.agents ?? []) : [];
export async function resolveNativeAgentSpec(
  input: { pi: any; cwd: string; isProjectTrusted: boolean; agentName?: string; projectOnly?: boolean; customOnly?: boolean },
): Promise<DiscoveredAgentSpec | null> {
  if (!input.agentName?.trim()) return null;
  try {
    const list = await listDiscoveredAgents(input.pi, input.cwd);
    const target = input.agentName.trim().toLowerCase(), match = list.find((a) => a?.name?.toLowerCase() === target);
    if (!match) return null;
    if (input.projectOnly) return match.source === "project" && input.isProjectTrusted ? enrichAgentFrontmatter(match, input.cwd, true) : null;
    if (input.customOnly) return match.source !== "bundled" && (match.source !== "project" || input.isProjectTrusted) ? enrichAgentFrontmatter(match, input.cwd, input.isProjectTrusted) : null;
    if (!input.isProjectTrusted && match.source === "project") {
      return (readBundledAgents(input.pi) as DiscoveredAgentSpec[]).find((a) => a?.name?.toLowerCase() === target) ?? null;
    }
    return enrichAgentFrontmatter(match, input.cwd, input.isProjectTrusted);
  } catch { return null; }
}
const FALLBACK_MEMORY_OFF: Record<string, unknown> = { "memory.backend": "off", "autolearn.enabled": false };
export function buildIsolatedChildSettings(
  pi: any, servers?: string[], readSummarize?: boolean, isolatedWorkspace = false, enableWorkflowz = false, innerMaxConcurrency?: number, enableEval = enableWorkflowz,
): unknown {
  const base = getOmpSettings(pi);
  if (!base) return undefined;
  const memOff = asRecord(pi?.pi?.MEMORY_OFF_SETTINGS) ?? FALLBACK_MEMORY_OFF;
  const lspOff = asRecord(pi?.pi?.subagentLspWritethroughSettings?.(base)) ?? {};
  const overrides = {
    ...memOff, ...lspOff, "advisor.enabled": false, "todo.reminders": false, "launch.persist": false, "launch.ownerNotifications": false,
    ...(isolatedWorkspace ? { "workspace.additionalDirectories": [] } : {}),
    ...(servers?.length ? { "mcp.allowedServers": servers } : {}),
    ...(readSummarize === false ? { "read.summarize.enabled": false } : {}),
    ...(enableWorkflowz ? {
      "task.maxRecursionDepth": 2, ...(enableEval ? { "eval.tools.enabled": true } : {}), "task.isolation.enabled": false,
      ...(innerMaxConcurrency && innerMaxConcurrency >= 1 ? { "task.maxConcurrency": Math.floor(innerMaxConcurrency) } : {}),
    } : {}),
  };
  if (typeof pi?.pi?.createSubagentSettings === "function") { try { return pi.pi.createSubagentSettings(base, overrides); } catch (err) { void err; } }
  if (typeof base.overlay === "function") { try { return base.overlay(overrides, { derived: true }); } catch (err) { void err; } }
  return undefined;
}
function resolveScopedSpawns(agent: DiscoveredAgentSpec | null, scopeMode: StepMode, enableWorkflowz: boolean, readOnlyAgents?: ReadonlySet<string>, grant?: CapabilityGrant): string | undefined {
  const aa = grant?.delegate?.allowedAgents;
  if (enableWorkflowz && Array.isArray(aa)) return aa.join(",");
  const declared = Array.isArray(agent?.spawns) ? agent.spawns : agent?.spawns?.split(",").map((s) => s.trim()).filter(Boolean);
  const restrictRo = aa === "read_only" || (grant ? grant.fs !== "write" : scopeMode !== "write");
  if (!enableWorkflowz || !restrictRo) return agent ? (declared?.join(",") ?? "") : (enableWorkflowz ? undefined : "");
  const ro = [...(readOnlyAgents ?? [])];
  if (!agent) return ro.join(",");
  if (!declared) return "";
  if (declared.includes("*")) return ro.join(",");
  return (readOnlyAgents ? declared.filter((n) => ro.includes(n.toLowerCase())) : declared).join(",");
}
function childCapabilities(
  pi: any, isTrusted: boolean, fullOmp: boolean, agent: DiscoveredAgentSpec | null, scopeMode: StepMode,
  isolatedWorkspace: boolean, enableWorkflowz: boolean, readOnlyAgents?: ReadonlySet<string>, innerMaxConcurrency?: number,
  grant?: CapabilityGrant,
) {
  const allowMcp = isTrusted && (grant
    ? (grant.external !== "none" || Boolean(agent?.mcp?.length)) && (!grant.tools?.mcpServers || grant.tools.mcpServers.length > 0)
    : fullOmp && (scopeMode !== "read" || Boolean(agent?.mcp?.length)));
  const grantMcps = grant?.tools?.mcpServers;
  let servers: string[] | undefined = allowMcp
    ? (agent?.mcp && grantMcps ? agent.mcp.filter((m) => grantMcps.some((g) => g.toLowerCase() === m.toLowerCase())) : (grantMcps ?? agent?.mcp))
    : [];
  if (allowMcp && typeof pi?.getAllTools === "function") {
    const mounted = new Set((pi.getAllTools() ?? []).map((t: { mcpServerName?: string }) => t?.mcpServerName).filter(Boolean));
    servers = servers ? servers.filter(name => mounted.has(name)) : (mounted.size > 0 ? undefined : []);
  }
  const cappedConc = grant?.delegate?.maxConcurrency && innerMaxConcurrency
    ? Math.min(grant.delegate.maxConcurrency, innerMaxConcurrency)
    : (grant?.delegate?.maxConcurrency ?? innerMaxConcurrency);
  const settings = buildIsolatedChildSettings(pi, servers, agent?.readSummarize, isolatedWorkspace, enableWorkflowz, cappedConc, !grant || grant.exec !== "none");
  const enableMCP = Boolean(allowMcp) && (servers === undefined || (servers.length > 0 && Boolean(settings)));
  return { settings, enableMCP, spawns: resolveScopedSpawns(agent, scopeMode, enableWorkflowz, readOnlyAgents, grant) };
}
export async function applyChildToolScope(
  childSession: any, pi: any, mode: StepMode, agentSpec: DiscoveredAgentSpec | null, allowDecision = mode !== "read", fallbackOnEmpty = false,
  requiredTools?: readonly string[], readOnlyRepair = false, enableWorkflowz = false, grant?: CapabilityGrant,
): Promise<string[] | null> {
  if (typeof childSession?.getActiveToolNames !== "function" || typeof childSession?.setActiveToolsByName !== "function") {
    if (requiredTools?.length) throw new Error(`宿主无法核对必要工具 ${requiredTools.join(", ")}。`);
    return null;
  }
  const allow = (name: string) => grant ? isToolAllowedByGrant(pi, grant, name, enableWorkflowz) : isToolAllowedInMode(pi, mode, name, readOnlyRepair, enableWorkflowz);
  const enabledTools = (): string[] => childSession.getEnabledToolNames?.() ?? childSession.getActiveToolNames();
  const enabled = enabledTools(), allMounted = new Set<string>(childSession.getAllToolNames?.() ?? enabled);
  const declaredRaw = agentSpec?.tools;
  const available = declaredRaw?.length ? declaredRaw.filter(t => allMounted.has(t)) : enabled;
  let scoped = available.filter(allow);
  if (!allowDecision && !declaredRaw?.length) {
    scoped = scoped.filter((name) => !REVIEWER_TRIM_TOOLS.has(name.toLowerCase()) || Boolean(requiredTools?.includes(name)));
  }
  if (declaredRaw?.length && !scoped.length) {
    if (fallbackOnEmpty) scoped = enabled.filter(allow);
    else throw new Error(`专员 "${agentSpec!.name}" 声明的工具 [${declaredRaw.join(", ")}] 在当前 ${mode} 模式下均不可用，已拒绝静默回退开放其他工具。`);
  }
  if (allowDecision && allMounted.has("need_decision") && !scoped.includes("need_decision")) scoped.push("need_decision");
  if (allMounted.has("yield") && !scoped.includes("yield")) scoped.push("yield");
  await childSession.setActiveToolsByName(scoped);
  if (requiredTools?.length) {
    const active = new Set(enabledTools());
    const missing = requiredTools.filter(name => !scoped.includes(name) || !active.has(name));
    if (missing.length) throw new Error(`该步骤缺少必要工具 ${missing.join(", ")}，请检查授权或调整方法。`);
  }
  return scoped;
}
const normalizeCallId = (raw: unknown): string | undefined => typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
function buildChildModeGuardExtension(
  pi: any, mode: StepMode, workDir: string, repoRoot: string, readOnlyRepair: boolean,
  onReadPath: (rel: string) => void, tracker: ToolLifecycleTracker, immutablePaths?: readonly string[],
  isTrusted = false, readOnlyAgents?: ReadonlySet<string>, innerLeases?: Map<string, number>,
  grant?: CapabilityGrant, explicitExternalMutating?: boolean, requiredTools?: readonly string[], allowedReadRoots?: readonly string[],
) {
  return (childPi: any) => {
    childPi.on("tool_call", (ev: any) => {
      const decision = evaluateToolPolicy({
        actor: "worker", pi, ev, cwd: workDir, repoRoot: workDir, trusted: isTrusted,
        mode: "rails", directActive: true, stepMode: mode, readOnlyRepair, immutablePaths, readOnlyAgents,
        grant, explicitExternalMutating, requiredTools, allowedReadRoots,
      });
      if (decision.action === "block") return { block: true, reason: decision.reason };
      if (innerLeases && String(ev?.toolName ?? "").toLowerCase() === "task") {
        const count = Array.isArray(ev?.input?.tasks) ? Math.max(1, ev.input.tasks.length) : 1;
        trackInnerLease(innerLeases, normalizeCallId(ev?.toolCallId) ?? `anon-${Date.now()}-${Math.random()}`, count);
      }
      return undefined;
    });
    childPi.on("tool_result", (ev: any) => {
      const details = asRecord(ev?.details) ?? undefined;
      const rawName = String(ev?.toolName ?? ""), callId = normalizeCallId(ev?.toolCallId);
      if (rawName.toLowerCase() === "task") releaseInnerLease(innerLeases, callId);
      if (!isUnexecutedToolResult(details) && ev?.isError !== true && rawName.toLowerCase() === "read" && !ev?.input?.rev) {
        const body = extractContentText(ev.content);
        const rawPath = typeof ev?.input?.path === "string" ? ev.input.path : (typeof ev?.input?.file_path === "string" ? ev.input.file_path : "");
        if (!/\b\d+ln elided\b|lines truncated to \d+ chars/i.test(body) && rawPath.trim()) {
          const trimmed = rawPath.trim();
          if (isLocalUri(trimmed)) {
            onReadPath(stripUriSelectors(trimmed));
            if (typeof details?.resolvedPath === "string") onReadPath(details.resolvedPath);
          } else if (!/^[a-z][a-z\d+.-]*:\/\//i.test(trimmed)) {
            const abs = path.resolve(workDir, trimmed), safe = resolveSafeTargetRealpath(workDir, abs);
            if (!safe.escapesWorkspace && safe.relPath) onReadPath(safe.relPath);
          }
        }
      }
      tracker.onResult(rawName, callId, ev?.input, details, () => {
        const hint = sanitizeReceiptText(queryHint(ev.input), 260);
        const rawText = (hint ? `target=${hint} • ` : "") + extractContentText(ev.content);
        const snippet = sanitizeReceiptText(rawText, 600), fullReceipt = redactReceiptText(rawText);
        const isErr = ev?.isError === true || (typeof details?.exitCode === "number" && details.exitCode !== 0);
        return { ...(isErr ? { isError: true } : {}), ...(snippet ? { receipt: snippet } : {}), ...(fullReceipt ? { fullReceipt } : {}) };
      });
      return undefined;
    });
  };
}
function subscribeChildSession(
  childSession: any, stepTitle: string, tracker: ToolLifecycleTracker, initialPrompt: string,
  onActivity?: (label: string) => void, onMessage?: (msg: unknown) => void, onDirectUserSteer?: (text: string) => void, onHeartbeat?: () => void,
): (() => void) | undefined {
  if (typeof childSession?.subscribe !== "function") return undefined;
  let initialPromptSeen = false;
  return childSession.subscribe((ev: any) => {
    onHeartbeat?.();
    if (ev?.type === "tool_execution_start" && typeof ev.toolName === "string") {
      onActivity?.(`${stepTitle}: ${ev.toolName}`);
      tracker.onStart(ev.toolName, normalizeCallId(ev?.toolCallId), ev.args ?? ev.input);
    } else if (ev?.type === "tool_execution_end" && typeof ev.toolName === "string") {
      tracker.onEnd(ev.toolName, normalizeCallId(ev?.toolCallId), ev?.isError === true);
    } else if (ev?.type === "message_end" && ev.message) {
      const role = ev.message.role;
      if (role === "user" || role === "assistant" || role === "toolResult") onMessage?.(ev.message);
      if (onDirectUserSteer) {
        const direct = classifyDirectUserSteer(ev.message, initialPrompt, initialPromptSeen);
        if (direct.matchedInitial) initialPromptSeen = true;
        else if (direct.text) onDirectUserSteer(direct.text);
      }
    }
  });
}
export function createSharedChildSessionManager(pi: any, hostCtx: any, workDir: string, localArtifactsDir?: string) {
  const inMem = pi?.pi?.SessionManager?.inMemory?.(workDir);
  if (!inMem || typeof inMem.adoptArtifactManager !== "function") return inMem;
  const bindSid = (sid?: string) => {
    if (!sid) return;
    const orig = typeof inMem.continuesSession === "function" ? inMem.continuesSession.bind(inMem) : undefined;
    inMem.getSessionId = () => sid;
    if (orig) inMem.continuesSession = (id: string) => id === sid || orig(id);
  };
  const sm = hostCtx?.sessionManager, parentAm = sm?.getArtifactManager?.();
  if (localArtifactsDir && path.basename(localArtifactsDir) === "local") {
    inMem.adoptArtifactManager({ dir: localArtifactsDir, sessionDir: path.dirname(localArtifactsDir) });
  } else if (localArtifactsDir && (!parentAm || parentAm.dir !== localArtifactsDir)) {
    inMem.adoptArtifactManager({ dir: localArtifactsDir, sessionDir: null }); bindSid(path.basename(localArtifactsDir));
  } else if (parentAm) {
    inMem.adoptArtifactManager(parentAm);
    if (!sm?.getArtifactsDir?.()) bindSid(sm?.getSessionId?.());
  }
  return inMem;
}
const computeRuntimeFlags = (input: ExecuteStepTurnInput, agentSpec: DiscoveredAgentSpec | null, grant: CapabilityGrant, repairLock: boolean) => {
  const allowReviewDelegate = Boolean(agentSpec?.grant?.delegate?.maxDepth);
  const fullOmp = input.isProjectTrusted && input.noContextFiles !== true && (grant.external !== "none" || grant.fs === "write" || Boolean(agentSpec?.mcp?.length));
  const hasWf = mergedWorkflowz(agentSpec, input.step).length > 0;
  const enableWorkflowz = input.isProjectTrusted && !repairLock && ((grant.delegate?.maxDepth ?? 0) >= 1 || (hasWf && grant.exec !== "none"))
    && (input.noContextFiles !== true || allowReviewDelegate);
  const wantsLsp = grant.fs === "write" || grant.exec === "probe_or_verify" || Boolean(agentSpec?.tools?.includes("lsp") || input.step.requiredTools?.includes("lsp"));
  return { fullOmp, enableWorkflowz, enableLsp: wantsLsp && (fullOmp || grant.exec === "probe_or_verify" || Boolean(agentSpec?.tools?.includes("lsp"))) };
};
function collectAllowedReadRoots(input: ExecuteStepTurnInput, grant: CapabilityGrant): string[] {
  const roots = new Set<string>(grant.fs !== "none" ? [input.repoRoot, ...(input.launchCwd ? [input.launchCwd] : [])] : []);
  if (grant.exec !== "none") { roots.add(tmpdir()); roots.add("/tmp"); }
  if (grant.uris?.local !== "none" && input.localArtifactsDir) roots.add(input.localArtifactsDir);
  for (const s of (input.hostCtx?.skills ?? []) as Array<{ filePath?: unknown }>) if (typeof s?.filePath === "string" && s.filePath.trim()) roots.add(path.dirname(s.filePath));
  return [...roots];
}
async function collectDiscoveredAgentGrants(pi: any, cwd: string, isTrusted: boolean): Promise<Map<string, CapabilityGrantOverride>> {
  const out = new Map<string, CapabilityGrantOverride>();
  try { for (const a of await listDiscoveredAgents(pi, cwd)) {
    if (!a?.name || (!isTrusted && a.source === "project")) continue;
    const g = enrichAgentFrontmatter(a, cwd, isTrusted).grant;
    if (g) out.set(a.name.trim().toLowerCase(), g);
  } } catch (err) { void err; }
  return out;
}
async function resolveAttemptContext(input: ExecuteStepTurnInput, agentSpec: DiscoveredAgentSpec | null) {
  const { effectiveInput, repairLock, scopeMode } = resolveRepairLock(input);
  const isolatedWorkspace = input.noContextFiles === true || path.resolve(input.workDir) !== path.resolve(input.repoRoot);
  const allowReviewDelegate = Boolean(agentSpec?.grant?.delegate?.maxDepth);
  const needRo = input.isProjectTrusted && (input.noContextFiles !== true || allowReviewDelegate);
  const roAgents = needRo && typeof input.pi?.pi?.isReadOnlyAgent === "function"
    ? await resolveReadOnlyAgentNames(input.pi, input.launchCwd ?? input.repoRoot, input.isProjectTrusted) : undefined;
  const baseGrant = input.grant
    ? (agentSpec?.grant ? intersectCapabilityGrants(input.grant, agentSpec.grant, roAgents) : input.grant)
    : resolveEffectiveStepGrant({
        pi: input.pi, cwd: input.launchCwd ?? input.repoRoot, isProjectTrusted: input.isProjectTrusted,
        step: effectiveInput.step, runGrant: input.runGrant, agentGrant: agentSpec?.grant, hasWorkflowz: mergedWorkflowz(agentSpec).length > 0,
        readOnlyRepair: repairLock, immutablePaths: input.immutablePaths, readOnlyAgents: roAgents, isolatedWorkspace,
      });
  const effectiveGrant = !isolatedWorkspace && effectiveInput.step.mode === "read"
    ? intersectCapabilityGrants(baseGrant, { exec: "none" }, roAgents) : baseGrant;
  const explicitExternalMutating = input.explicitExternalMutating ?? hasExplicitExternalMutatingGrant(input.step, input.runGrant, agentSpec?.grant);
  const flags = computeRuntimeFlags(input, agentSpec, effectiveGrant, repairLock);
  const agentGrants = flags.enableWorkflowz ? await collectDiscoveredAgentGrants(input.pi, input.launchCwd ?? input.repoRoot, input.isProjectTrusted) : undefined;
  return { effectiveInput, repairLock, scopeMode, isolatedWorkspace, roAgents, effectiveGrant, explicitExternalMutating, agentGrants, ...flags };
}
const allowsDecision = (input: ExecuteStepTurnInput): boolean =>
  input.noContextFiles !== true && input.step.mode !== "check" && input.step.kind !== "replan";
async function openAndRunAttempt(
  input: ExecuteStepTurnInput, agentSpec: DiscoveredAgentSpec | null, model: unknown, thinkingLevel: string | undefined, customPrompt?: string,
): Promise<{ res: ExecuteStepTurnResult; handle?: StepSessionHandle }> {
  let decision: StepDecisionRequest | undefined, childSession: any = null, disposed = false, turnCount = 0;
  let effectiveOutputSchema: unknown, yieldTool: ReturnType<typeof buildYieldCustomTool> = null;
  const readPaths = new Set<string>(), ctx = await resolveAttemptContext(input, agentSpec);
  const { effectiveInput, repairLock, scopeMode, isolatedWorkspace, roAgents, effectiveGrant, explicitExternalMutating, agentGrants, fullOmp, enableWorkflowz, enableLsp } = ctx;
  const allowedReadRoots = collectAllowedReadRoots(input, effectiveGrant);
  const tracker = createToolLifecycleTracker(input.pi, input.step.mode, input.onExternalSideEffect, repairLock ? undefined : effectiveGrant);
  const safeAbortChild = (): void => { try { Promise.resolve(childSession?.abort?.()).catch(() => undefined); } catch (err) { void err; } };
  const allowDecision = allowsDecision(input), identity = buildChildAgentIdentity(input), innerLeases = new Map<string, number>();
  const imm = effectiveGrant.immutablePaths ?? input.immutablePaths;
  if (allowDecision || enableWorkflowz) {
    registerActiveChildScope(identity.agentId, {
      stepMode: input.step.mode, workDir: input.workDir, immutablePaths: imm, readOnlyRepair: repairLock,
      readOnlyAgents: roAgents, grant: effectiveGrant, explicitExternalMutating, agentGrants, allowedReadRoots,
    });
  }
  const guardExtension = buildChildModeGuardExtension(
    input.pi, input.step.mode, input.workDir, input.repoRoot, repairLock, (rel) => readPaths.add(rel), tracker,
    imm, input.isProjectTrusted, roAgents, innerLeases, effectiveGrant, explicitExternalMutating, input.step.requiredTools, allowedReadRoots,
  );
  const dispose = async (): Promise<void> => {
    if (disposed) return; disposed = true;
    clearActiveChildScope(identity.agentId); drainInnerLeases(innerLeases);
    await reapChildExecutionTree(childSession, input.pi, true);
    try { await childSession?.dispose?.(); } catch (err) { void err; }
  };
  const classifySlice = (sliceFrom: number, externalAborted: boolean, thrownErr?: unknown): ExecuteStepTurnResult => {
    const all = Array.isArray(childSession?.messages) ? childSession.messages : [];
    return classifyTurnOutcome(sliceFrom > 0 && all.length > sliceFrom ? all.slice(sliceFrom) : all, {
      decision, externalAborted, thrownErr, readPaths: [...readPaths], hadExternalSideEffect: tracker.hadExternalSideEffect(),
      pi: input.pi, outputSchema: effectiveOutputSchema,
    });
  };
  try {
    const method = prepareMethod(input, agentSpec);
    effectiveOutputSchema = input.outputSchema ?? (input.step.kind === "replan" ? REPLAN_OUTPUT_SCHEMA : (input.step.output ?? method.output));
    yieldTool = buildYieldCustomTool(input.pi, effectiveOutputSchema);
    const customTools = [...(allowDecision ? [buildNeedDecisionTool((req) => { decision = req; safeAbortChild(); })] : []), ...(yieldTool ? [yieldTool] : [])];
    const inMem = createSharedChildSessionManager(input.pi, input.hostCtx, input.workDir, input.localArtifactsDir);
    const userOutput = input.noContextFiles || input.step.kind === "replan" ? undefined : (input.step.output ?? method.output);
    const promptAgent = agentSpec ? { ...agentSpec, systemPrompt: method.profile, output: userOutput, workflowz: method.workflowz, workflows: method.workflowz }
      : (method.workflowz.length || userOutput !== undefined ? { name: "step", output: userOutput, workflowz: method.workflowz, workflows: method.workflowz } : null);
    const stepPromptBlock = await buildStepSystemPrompt({ ...effectiveInput, grant: effectiveGrant }, promptAgent);
    const created = await withChildReentryGuard<any>(() => input.pi.pi.createAgentSession({
      cwd: input.workDir, ...identity, taskDepth: 1, modelRegistry: input.hostCtx?.modelRegistry,
      ...(inMem ? { sessionManager: inMem } : {}), ...(model ? { model } : {}), ...(thinkingLevel ? { thinkingLevel } : {}),
      ...childCapabilities(input.pi, input.isProjectTrusted, fullOmp, agentSpec, scopeMode, isolatedWorkspace, enableWorkflowz, roAgents, input.innerSubagentQuota, effectiveGrant),
      hasUI: false, autoApprove: true, memoryEnabled: false, bindProcessState: false, noContextFiles: input.noContextFiles === true,
      enableLsp, skills: method.skills, promptTemplates: [], slashCommands: [],
      ...(fullOmp ? {} : { disableExtensionDiscovery: true, preloadedCustomToolPaths: [] }),
      systemPrompt: (base: unknown) => reconcileChildSystemPrompt(base, effectiveInput.settings.mode, effectiveInput.step.mode, stepPromptBlock, input.noContextFiles === true, effectiveGrant),
      customTools,
      preloadedPreparedExtensions: [{ path: "<omp-rails-guard>", resolvedPath: "<omp-rails-guard>", factory: guardExtension, error: null }],
    }));
    childSession = created.session;
    if (!input.signal?.aborted) {
      await applyChildToolScope(
        childSession, input.pi, scopeMode, agentSpec, allowDecision, repairLock,
        repairLock ? undefined : input.step.requiredTools, repairLock, enableWorkflowz, effectiveGrant,
      );
      await method.load?.(childSession);
    }
    if (input.signal?.aborted) { const res = classifySlice(0, true); await dispose(); return { res }; }
  } catch (err) { const res = classifySlice(0, Boolean(input.signal?.aborted), err); await dispose(); return { res }; }
  const handle: StepSessionHandle = {
    readOnlyRepair: repairLock, dispose,
    promptTurn: async (promptText: string, hooks: ExecuteStepTurnInput) => {
      if (hooks.signal?.aborted) return { outcome: "aborted", assistantText: "", usage: ZERO_USAGE };
      decision = undefined;
      readPaths.clear();
      const prevLen = Array.isArray(childSession?.messages) ? childSession.messages.length : 0;
      const sliceFrom = (turnCount += 1) === 1 ? 0 : prevLen;
      hooks.signal?.addEventListener("abort", safeAbortChild, { once: true });
      const onDirectSteer = input.noContextFiles === true ? undefined : hooks.onDirectUserSteer;
      const unsubscribe = subscribeChildSession(childSession, input.step.title, tracker, promptText.trim(), hooks.onActivity, hooks.onMessage, onDirectSteer, hooks.onHeartbeat);
      if (input.noContextFiles !== true && hooks.onRegisterSteer) {
        hooks.onRegisterSteer(async (text: string, mode: SteerDeliveryMode) => {
          const fn = mode === "followUp" ? childSession?.followUp : childSession?.steer;
          if (typeof fn === "function") await fn.call(childSession, text);
          else if (typeof childSession?.steer === "function") await childSession.steer(text);
          else throw new Error("当前子会话不支持实时纠偏。");
        });
      }
      try {
        yieldTool?.resetTurnState();
        hooks.onActivity?.(`${input.step.title}: 运行中`);
        await childSession.prompt(promptText);
        await settleChildSession(childSession, hooks.signal, () => Boolean(decision));
        return classifySlice(sliceFrom, Boolean(hooks.signal?.aborted));
      } catch (err) { return classifySlice(sliceFrom, Boolean(hooks.signal?.aborted), err); }
      finally {
        hooks.onRegisterSteer?.(null); unsubscribe?.(); hooks.signal?.removeEventListener("abort", safeAbortChild);
        await reapChildExecutionTree(childSession, input.pi, false);
      }
    },
  };
  return { res: await handle.promptTurn(buildPromptForModel(input, model, customPrompt), input), handle };
}
const formatFallbackNote = (from: string, to: string): string => `所配模型 (${from}) 不可用，已自动回退当前会话模型 (${to})`;
async function maybeFallbackInfraAttempt(
  input: ExecuteStepTurnInput, agentSpec: DiscoveredAgentSpec | null, customPrompt: string | undefined,
  primaryId: string, host: { model: unknown; id: string; thinking?: string }, current: { res: ExecuteStepTurnResult; handle?: StepSessionHandle },
): Promise<{ res: ExecuteStepTurnResult; handle?: StepSessionHandle }> {
  const { res } = current;
  if (res.outcome !== "error" || res.truncated || !isModelInfraError(res.error) || !host.model || !primaryId || !host.id || primaryId === host.id) return current;
  const safeToRetry = !res.hadExternalSideEffect || input.noContextFiles === true || input.step.mode !== "action" || isStepRetryable(input.step);
  markModelUnavailable(primaryId);
  if (!safeToRetry || input.signal?.aborted) return current;
  await current.handle?.dispose();
  input.onActivity?.(`${input.step.title}: 所配模型不可用，回退当前会话模型重试`);
  const fb = await openAndRunAttempt(input, agentSpec, host.model, host.thinking, customPrompt);
  const note = formatFallbackNote(primaryId, host.id);
  if (fb.handle) fb.handle.modelFallbackNote = note;
  return { handle: fb.handle, res: { ...fb.res, usage: addUsage(res.usage, fb.res.usage), modelFallbackNote: note } };
}
export async function executeStepTurn(input: ExecuteStepTurnInput, slot?: StepSessionSlot, customPrompt?: string): Promise<ExecuteStepTurnResult> {
  if (input.signal?.aborted) { await disposeSessionSlot(slot); return { outcome: "aborted", assistantText: "", usage: ZERO_USAGE }; }
  const { repairLock } = resolveRepairLock(input);
  if (slot?.handle && slot.handle.readOnlyRepair !== repairLock) await disposeSessionSlot(slot);
  if (slot?.handle) {
    const note = slot.handle.modelFallbackNote, res = await slot.handle.promptTurn(buildPromptForModel(input, input.hostCtx?.model, customPrompt), input);
    if (res.outcome !== "done") await disposeSessionSlot(slot);
    return note && !res.modelFallbackNote ? { ...res, modelFallbackNote: note } : res;
  }
  const agentSpec = input.reviewerSpec !== undefined
    ? input.reviewerSpec
    : await resolveNativeAgentSpec({ pi: input.pi, cwd: input.launchCwd ?? input.repoRoot, isProjectTrusted: input.isProjectTrusted, agentName: input.step.agent });
  const agentName = input.step.agent?.trim();
  if (input.reviewerSpec === undefined && agentName && !agentSpec) {
    const missingApi = typeof input.pi?.pi?.discoverAgents !== "function" ? "（当前宿主未提供 discoverAgents 接口，拒绝静默回退为普通会话）" : "";
    const error = `未找到指定的专员定义 "${agentName}"${missingApi}（请确认 .omp/agents/${agentName}.md 存在或为内置专员名；临时视角请改用内联 instructions）。`;
    return { outcome: "error", assistantText: "", usage: ZERO_USAGE, error };
  }
  const primary = resolveChildModelAndThinking(input, agentSpec), primaryId = modelIdentity(primary.model);
  const host = { model: input.hostCtx?.model, id: modelIdentity(input.hostCtx?.model), thinking: primary.hostThinking };
  const cooldown = Boolean(host.model && primaryId && host.id && primaryId !== host.id && isModelCoolingDown(primaryId));
  let attempt = await openAndRunAttempt(input, agentSpec, cooldown ? host.model : primary.model, cooldown ? host.thinking : primary.thinkingLevel, customPrompt);
  if (cooldown) {
    const note = formatFallbackNote(primaryId, host.id);
    attempt.res = { ...attempt.res, modelFallbackNote: note };
    if (attempt.handle) attempt.handle.modelFallbackNote = note;
  } else attempt = await maybeFallbackInfraAttempt(input, agentSpec, customPrompt, primaryId, host, attempt);
  if (!slot || attempt.res.outcome !== "done") await attempt.handle?.dispose();
  else slot.handle = attempt.handle;
  return attempt.res;
}
