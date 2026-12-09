import { resolveSoloHarnessSpec } from "../core/solo-harness.ts";
export { resolveSoloHarnessSpec };
import type { StageUsage } from "./usage-ledger.ts";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { recordDiagnostic } from "../core/diagnostics.ts";
import { isWorkPackageNodeSpec, type FlowMachineState, type FlowNodeSpec } from "../core/graph-types.ts";
import { canRoleDispatch, isInternalRole, isRoleReadOnly } from "../core/policy.ts";
import type { EnhanceStore } from "../core/store.ts";
import type {
  HandoffEnvelope, Mandate, RoleSpec, SoloBlindCritiqueMode, UsageSummary,
} from "../core/types.ts";
import { appendDecisionTrailRow } from "./decision-trail.ts";
import {
  classifyTaskExecutionTier,
  hasMandateVerificationContract,
  isContractDocPath,
  isHighRiskPath,
  isPlainProseDocPath,
  type TaskExecutionTier,
} from "./execution-tier.ts";
import { executeRoleStep, type FlowObserver, type RoleSessionRunner, type RoleSupervisorConfig } from "./stage-runner.ts";

const MAX_LINE_SCAN_BYTES = 512 * 1024;
const MAX_DIFF_EXCERPT_CHARS = 10_000;
const MAX_NEW_FILE_PREVIEW_BYTES = 256 * 1024;
const MAX_NEW_FILE_PREVIEW_CHARS = 2_400;
const RISK_MIN_FILES = 2;
const RISK_MIN_DIFF_LINES = 40;

export function hasDownstreamIndependentCritic(
  state: FlowMachineState,
  nodeId: string,
  roleOf: (roleId: string) => RoleSpec | undefined,
): boolean {
  const visited = new Set<string>([nodeId]);
  const queue = [nodeId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const n of state.spec.nodes) {
      if (visited.has(n.id) || isWorkPackageNodeSpec(n)) continue;
      if (!n.dependsOn.includes(cur)) continue;
      if (state.nodes[n.id]?.status === "skipped") continue;
      visited.add(n.id);
      queue.push(n.id);
      if (n.kind === "gate") return true;
      if (n.kind === "role" && n.role) {
        const r = roleOf(n.role);
        if (
          r
          && (
            r.independentVerification === true
            || r.id === "verifier"
            || r.id === "reviewer"
            || r.id === "qa"
            || r.exit.requireTestExecution === true
            || r.exit.requireCommandVerification === true
          )
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function collectChangedPaths(envelope: HandoffEnvelope): string[] {
  const paths = new Set<string>();
  for (const a of envelope.artifacts) {
    if (a.role !== "inspected" && a.path) paths.add(a.path);
  }
  for (const d of envelope.deletedFiles ?? []) {
    if (d) paths.add(d);
  }
  return [...paths];
}

export function estimateChangedLines(
  cwd: string,
  changedPaths: readonly string[],
  existingPaths?: ReadonlySet<string>,
): number {
  if (changedPaths.length === 0) return 0;
  let total = 0;
  const accounted = new Set<string>();
  try {
    const out = execFileSync("git", ["diff", "--numstat", "HEAD", "--", ...changedPaths.slice(0, 32)], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2_000,
    });
    for (const line of out.split("\n")) {
      const m = /^(\d+)\t(\d+)\t(.+)$/.exec(line.trim());
      if (!m) continue;
      total += Number(m[1]) + Number(m[2]);
      accounted.add(m[3]!);
    }
  } catch {}
  for (const rel of changedPaths.slice(0, 32)) {
    const norm = rel.replaceAll("\\", "/");
    if (accounted.has(rel) || accounted.has(norm)) continue;
    // Without Git diff, counting the entire pre-existing prose document exaggerates small edits.
    if (existingPaths?.has(norm) && isPlainProseDocPath(norm)) continue;
    const abs = path.resolve(cwd, rel);
    if (!existsSync(abs)) continue;
    try {
      const st = statSync(abs);
      if (!st.isFile() || st.size > MAX_LINE_SCAN_BYTES) continue;
      const buf = readFileSync(abs);
      if (buf.includes(0)) continue;
      total += buf.toString("utf8").split("\n").length;
    } catch {}
  }
  return total;
}

export interface BlindCritiqueTriggerResult {
  shouldCritique: boolean;
  delegatedToOuterArmy: boolean;
  executionTier?: TaskExecutionTier;
  reason: string;
  riskSignals: string[];
  changedPaths: string[];
  changedLines: number;
}

export function evaluateBlindCritiqueTrigger(input: {
  mode?: SoloBlindCritiqueMode;
  cwd: string;
  store?: EnhanceStore;
  state: FlowMachineState;
  nodeSpec: FlowNodeSpec;
  authorRole: RoleSpec;
  envelope: HandoffEnvelope;
  attempt: number;
  repairRound: number;
  roleOf: (roleId: string) => RoleSpec | undefined;
}): BlindCritiqueTriggerResult {
  const policy = resolveSoloHarnessSpec(input.authorRole, {
    soloBlindCritiqueMode: input.mode ?? "off", flowMaxRepairRounds: input.state.spec.policies.maxRepairRounds,
  }, { delegatedToOuterArmy: hasDownstreamIndependentCritic(input.state, input.nodeSpec.id, input.roleOf) });
  const mode = policy.blindCritique.mode;
  const changedPaths = collectChangedPaths(input.envelope);
  const skip = (reason: string, delegated = false): BlindCritiqueTriggerResult => ({
    shouldCritique: false, delegatedToOuterArmy: delegated, reason, riskSignals: [], changedPaths, changedLines: 0,
  });
  if (mode === "off") return skip(isRoleReadOnly(input.authorRole) ? "author_is_readonly" : "disabled_by_policy");
  if (isWorkPackageNodeSpec(input.nodeSpec)) return skip("work_package_child");
  if (input.nodeSpec.isWorkflowPhase && mode !== "always") return skip("explicit_workflow_phase");
  if (mode === "delegated_to_outer_army") {
    return skip("delegated_to_outer_army", true);
  }
  if (mode === "always") {
    const baseline = input.store && !input.store.isClosed()
      ? input.store.getWorkspaceBaseline(input.state.flowId, input.state.mandateId) : null;
    const existingPaths = baseline ? new Set(baseline.keys()) : undefined;
    const changedLines = estimateChangedLines(input.cwd, changedPaths, existingPaths);
    return {
      shouldCritique: true, delegatedToOuterArmy: false, executionTier: "strict", reason: "policy_always",
      riskSignals: ["policy:always"], changedPaths, changedLines,
    };
  }
  const rt = input.state.nodes[input.nodeSpec.id];
  const hadRealRetry = Boolean(rt?.lastError) || (rt?.triedModels.length ?? 0) > 1;
  const mandate = input.store && !input.store.isClosed()
    ? input.store.getMandate(input.state.mandateId) : null;
  const hasNodeContract = Boolean(
    (input.nodeSpec.expectedCoverage?.length ?? 0) > 0
    || (input.nodeSpec.evidenceContracts?.length ?? 0) > 0
    || (input.nodeSpec.checkAssertions?.length ?? 0) > 0,
  );
  const topLevelNodes = input.state.spec.nodes.filter((n) => !isWorkPackageNodeSpec(n));
  const tierResult = classifyTaskExecutionTier({
    role: input.authorRole,
    changedPaths,
    isMultiRoleOrGraph: topLevelNodes.length > 1,
    hasExplicitVerificationContract: hasNodeContract || hasMandateVerificationContract(mandate),
    hasPriorRetry: hadRealRetry,
  });
  if (tierResult.tier === "light") {
    return {
      shouldCritique: false, delegatedToOuterArmy: false, executionTier: "light",
      reason: "light_task_tier", riskSignals: [], changedPaths, changedLines: 0,
    };
  }
  const baseline = input.store && !input.store.isClosed()
    ? input.store.getWorkspaceBaseline(input.state.flowId, input.state.mandateId) : null;
  const existingPaths = baseline ? new Set(baseline.keys()) : undefined;
  const changedLines = estimateChangedLines(input.cwd, changedPaths, existingPaths);
  const signals: string[] = [];
  if (changedPaths.length >= RISK_MIN_FILES) signals.push(`multi_file:${changedPaths.length}`);
  if (changedLines >= RISK_MIN_DIFF_LINES) signals.push(`diff_lines:${changedLines}`);
  if (hadRealRetry) signals.push("prior_retry");
  if (changedPaths.some(isHighRiskPath)) signals.push("high_risk_path");
  if (changedPaths.some(isContractDocPath)) signals.push("contract_doc");
  return {
    shouldCritique: signals.length > 0,
    delegatedToOuterArmy: false,
    executionTier: "strict",
    reason: signals.length > 0 ? `risk:${signals.join(",")}` : "low_risk_fast_pass",
    riskSignals: signals,
    changedPaths,
    changedLines,
  };
}

export function selectBlindCriticRole(roles: ReadonlyMap<string, RoleSpec>, authorRoleId: string, excluded: ReadonlySet<string> = new Set()): RoleSpec | null {
  const baseAuthor = authorRoleId.split("__")[0] ?? authorRoleId;
  const preferred = ["reviewer", "verifier"];
  let picked: RoleSpec | undefined;
  for (const id of preferred) {
    const r = roles.get(id);
    if (r && r.id !== baseAuthor && !excluded.has(r.id) && !isInternalRole(r) && isRoleReadOnly(r)) { picked = r; break; }
  }
  if (!picked) {
    picked = [...roles.values()].find((r) => r.id !== baseAuthor && !excluded.has(r.id) && !isInternalRole(r) && !canRoleDispatch(r) && isRoleReadOnly(r));
  }
  if (!picked) return null;
  return {
    ...picked,
    independentVerification: true,
    permissions: { ...picked.permissions, writable: [], protected: ["**"], transcriptScope: "none" },
    exit: { ...picked.exit, requireCommandVerification: false, requireTestExecution: false },
  };
}

function readNewFilePreview(cwd: string, relPath: string, budgetChars: number): string | null {
  if (budgetChars < 120) return null;
  const abs = path.resolve(cwd, relPath);
  if (!existsSync(abs)) return null;
  try {
    const st = statSync(abs);
    if (!st.isFile() || st.size > MAX_NEW_FILE_PREVIEW_BYTES) return null;
    const buf = readFileSync(abs);
    if (buf.includes(0)) return `=== New/Untracked File: ${relPath} (binary, ${st.size}B) ===`;
    const text = buf.toString("utf8");
    const lineCount = text.length === 0 ? 0 : text.split("\n").length;
    const limit = Math.min(budgetChars, MAX_NEW_FILE_PREVIEW_CHARS);
    const body = text.length > limit ? `${text.slice(0, limit)}\n...(truncated)` : text;
    return `=== New/Untracked File: ${relPath} (${lineCount} lines) ===\n${body}`;
  } catch {
    return null;
  }
}

export function captureDiffExcerpt(cwd: string, changedPaths: readonly string[]): string {
  if (changedPaths.length === 0) return "(no file diffs captured)";
  const sections: string[] = [];
  const coveredInDiff = new Set<string>();
  let usedChars = 0;

  try {
    const out = execFileSync("git", ["diff", "HEAD", "--", ...changedPaths.slice(0, 16)], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2_000,
    }).trim();
    if (out) {
      for (const m of out.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) {
        coveredInDiff.add(m[1]!.replaceAll("\\", "/"));
        coveredInDiff.add(m[2]!.replaceAll("\\", "/"));
      }
      const clipped = out.length > MAX_DIFF_EXCERPT_CHARS
        ? `${out.slice(0, MAX_DIFF_EXCERPT_CHARS)}\n...(truncated)`
        : out;
      sections.push(clipped);
      usedChars += clipped.length;
    }
  } catch { /* non-Git workspace or missing HEAD; fall through to direct file previews */ }

  // Include newly created untracked files (invisible to `git diff HEAD`) and non-Git changed files.
  const uncovered = changedPaths
    .slice(0, 16)
    .filter((p) => !coveredInDiff.has(p.replaceAll("\\", "/")));
  for (const rel of uncovered) {
    const remaining = MAX_DIFF_EXCERPT_CHARS - usedChars - 2;
    if (remaining < 160) break;
    const preview = readNewFilePreview(cwd, rel, remaining);
    if (!preview) continue;
    sections.push(preview);
    usedChars += preview.length + 2;
  }

  return sections.length > 0 ? sections.join("\n\n") : `Changed files: ${changedPaths.join(", ")}`;
}

function buildBlindCritiqueBrief(
  mandate: Mandate,
  envelope: HandoffEnvelope,
  diffExcerpt: string,
  riskSignals: readonly string[],
  critiqueClarifications?: ReadonlyArray<{ questions: string[]; answer: string }>,
): string {
  const evLines = (envelope.verificationEvidence ?? []).slice(0, 8)
    .map((e) => `- \`${e.command}\` => exit ${e.exitCode}: ${(e.outputSnippet || "").slice(0, 200)}`);
  const artLines = envelope.artifacts.filter((a) => a.role !== "inspected").slice(0, 16)
    .map((a) => `- ${a.path} [${a.role}] sha256=${a.sha256.slice(0, 12)}`);
  const qaLines = (critiqueClarifications ?? []).slice(-6).flatMap((qa) => [
    `- Prior Critic Question(s): ${qa.questions.join(" | ")}`,
    `  Direct User Answer: ${qa.answer}`,
  ]);
  return [
    "Independent Blind Critique (clean context; author reasoning intentionally withheld):",
    `Risk trigger(s): ${riskSignals.join(", ")}`,
    `Original Goal: ${mandate.goal}`,
    ...(mandate.constraints.length ? [`Constraints: ${mandate.constraints.join(" | ")}`] : []),
    ...(mandate.acceptance.length ? [`Acceptance Criteria: ${mandate.acceptance.join(" | ")}`] : []),
    ...(qaLines.length ? ["Resolved User Clarifications to Prior Critique Questions:", ...qaLines] : []),
    "Delivered Artifacts:",
    ...(artLines.length ? artLines : ["- (none)"]),
    ...(envelope.deletedFiles?.length ? [`Deleted Files: ${envelope.deletedFiles.join(", ")}`] : []),
    "Observed Verification Evidence:",
    ...(evLines.length ? evLines : ["- (no command verification evidence recorded)"]),
    "Workspace Diff Excerpt:",
    diffExcerpt,
    "Inspect actual files directly. Return verdict='ready' ONLY if deliverables satisfy goal & acceptance with no concrete defects or hallucinated claims;",
    "otherwise return verdict='rejected' with exact file/line feedbackForUpstream.",
    "VerificationScope rule: Put ONLY unsatisfied mandate-required acceptance checks or missing mandate-required target runtime environments",
    "into verificationScope.unchecked / environmentGaps; NEVER list this read-only critic's own lack of shell/git/sha256 tools",
    "(the host already computes artifact digests) or out-of-scope live actions not required by the mandate — record FYI observations in openRisks instead.",
  ].join("\n");
}

export interface BlindCritiqueOutcome {
  action: "pass" | "reject" | "block" | "needs_input";
  trigger: BlindCritiqueTriggerResult;
  criticEnvelope?: HandoffEnvelope;
  feedback?: string;
  blockReason?: string;
  questionsForUser?: string[];
  escalationTarget?: "coordinator" | "user";
  skippedNote?: string;
  usage?: UsageSummary | null;
  usageKey?: string;
}

function formatTouchedFiles(changedPaths: readonly string[]): string {
  if (changedPaths.length === 0) return "（无文件变更）";
  const head = changedPaths.slice(0, 6).join(", ");
  return changedPaths.length > 6 ? `${head} 等 ${changedPaths.length} 个文件` : head;
}

function formatAlwaysBlockReason(input: {
  kind: "missing_critic_role" | "critic_runtime_error" | "critic_blocked";
  criticRoleId?: string;
  detail: string;
  changedPaths: readonly string[];
}): string {
  const files = formatTouchedFiles(input.changedPaths);
  const cleanDetail = input.detail.replace(/\s+/g, " ").trim().slice(0, 240) || "无详细说明";
  if (input.kind === "missing_critic_role") {
    return [
      "【独立盲审未完成 · 已按 always 策略拦截自动落地】",
      `原因：当前环境未找到可用的只读评审角色（如 reviewer / verifier），无法执行强制独立盲审（${cleanDetail}）。`,
      `受影响文件：${files}（尚未自动写回主目录）。`,
      "请你处理：1) 通过 /role 恢复或创建只读评审角色后重试；2) 或在 /settings 将 rigor 调为 balanced / fast（或将 soloBlindCritiqueMode 改为 auto / off）后继续交付。",
    ].join(" ");
  }
  if (input.kind === "critic_blocked") {
    return [
      "【独立盲审受阻 · 已按 always 策略拦截自动落地】",
      `评审员：${input.criticRoleId ?? "reviewer"} 返回 blocked；说明：${cleanDetail}。`,
      `受影响文件：${files}（尚未自动写回主目录）。`,
      "请你处理：1) 按上述受阻说明补齐依赖或环境后在 /coord 回复重试；2) 或人工复核改动后，将 rigor 调为 balanced / fast（或 soloBlindCritiqueMode 调整为 auto / off）放行。",
    ].join(" ");
  }
  return [
    "【独立盲审执行异常 · 已按 always 策略拦截自动落地】",
    `评审员：${input.criticRoleId ?? "reviewer"}；报错摘要：${cleanDetail}。`,
    `受影响文件：${files}（尚未自动写回主目录）。`,
    "请你处理：1) 检查模型额度/网络或切换更稳定的评审模型后在 /coord 回复重试；2) 如确认无需盲审，可在 /settings 将 rigor 调为 balanced / fast（或将 soloBlindCritiqueMode 改为 auto / off）。",
  ].join(" ");
}

export async function maybeRunSoloBlindCritique(input: {
  cwd: string;
  projectCwd: string;
  store: EnhanceStore;
  state: FlowMachineState;
  nodeSpec: FlowNodeSpec;
  stageId: string;
  attempt: number;
  repairRound: number;
  authorRole: RoleSpec;
  mandate: Mandate;
  envelope: HandoffEnvelope;
  roles: ReadonlyMap<string, RoleSpec>;
  roleOf: (roleId: string) => RoleSpec | undefined;
  runner: RoleSessionRunner;
  onStageUsage?: (charge: StageUsage) => void;
  observer?: FlowObserver;
  supervisor?: RoleSupervisorConfig;
  signal?: AbortSignal;
  enabledPacks?: readonly string[];
  critiqueClarifications?: ReadonlyArray<{ questions: string[]; answer: string }>;
}): Promise<BlindCritiqueOutcome> {
  const mode = input.state.spec.policies.soloBlindCritiqueMode ?? "off";
  const trigger = evaluateBlindCritiqueTrigger({
    mode,
    cwd: input.cwd, store: input.store, state: input.state, nodeSpec: input.nodeSpec, authorRole: input.authorRole,
    envelope: input.envelope, attempt: input.attempt, repairRound: input.repairRound, roleOf: input.roleOf,
  });
  if (!trigger.shouldCritique) {
    if (trigger.delegatedToOuterArmy) {
      appendDecisionTrailRow(input.projectCwd, input.state.flowId, {
        phase: "blind_critique", decision: "delegated_to_outer_army",
        why: `Node "${input.nodeSpec.id}" already has downstream independent critic`,
        evidence: input.envelope.id, result: "skipped",
      });
    }
    return { action: "pass", trigger };
  }
  const strictAlways = resolveSoloHarnessSpec(input.authorRole, { soloBlindCritiqueMode: mode }).blindCritique.mode === "always";
  const criticRole = selectBlindCriticRole(input.roles, input.authorRole.id);
  if (!criticRole) {
    const tr = { ...trigger, shouldCritique: false, reason: "no_critic_role_available" };
    appendDecisionTrailRow(input.projectCwd, input.state.flowId, {
      phase: "blind_critique", decision: "critic:missing", why: trigger.reason,
      evidence: input.envelope.id, result: strictAlways ? "blocked:always" : "skipped:auto",
    });
    if (strictAlways) {
      return {
        action: "block",
        trigger: tr,
        blockReason: formatAlwaysBlockReason({
          kind: "missing_critic_role", detail: "no read-only critic role found", changedPaths: trigger.changedPaths,
        }),
      };
    }
    return {
      action: "pass",
      trigger: tr,
      skippedNote: "blind_critique_skipped:no_critic_role_available（未找到可用只读评审角色，已按 auto 降级放行）",
    };
  }

  const diffExcerpt = captureDiffExcerpt(input.cwd, trigger.changedPaths);
  const brief = buildBlindCritiqueBrief(input.mandate, input.envelope, diffExcerpt, trigger.riskSignals, input.critiqueClarifications);
  const criticStageId = `${input.stageId}__blind_critic`;
  let criticRes: Awaited<ReturnType<typeof executeRoleStep>>;
  try {
    criticRes = await executeRoleStep({
      cwd: input.cwd, projectCwd: input.projectCwd, store: input.store, role: criticRole, mandate: input.mandate,
      upstreamHandoff: null, upstreamHandoffs: [], userSteers: [], toTarget: input.nodeSpec.id,
      repairTargetRoleId: input.nodeSpec.id, flowId: input.state.flowId, nodeId: `${input.nodeSpec.id}__critic`,
      sessionSlotId: criticStageId, isFinalContractStage: false, availableRoles: [...input.roles.values()],
      ...(input.enabledPacks ? { enabledPacks: input.enabledPacks } : {}),
      runner: input.runner, onStageUsage: input.onStageUsage, stageId: criticStageId, round: input.repairRound,
      observer: input.observer, supervisor: input.supervisor, signal: input.signal,
      reuseSession: false, keepSessionWarm: false, nodeBrief: brief,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    recordDiagnostic("flow:blind_critique", `Blind critique threw: ${msg}`, { cwd: input.projectCwd, error: err });
    appendDecisionTrailRow(input.projectCwd, input.state.flowId, {
      phase: "blind_critique", decision: `critic:${criticRole.id}`, why: trigger.reason,
      evidence: msg.slice(0, 120), result: strictAlways ? "blocked:exception" : "inconclusive:exception",
    });
    if (strictAlways) {
      return {
        action: "block",
        trigger,
        blockReason: formatAlwaysBlockReason({
          kind: "critic_runtime_error", criticRoleId: criticRole.id, detail: msg, changedPaths: trigger.changedPaths,
        }),
      };
    }
    return {
      action: "pass",
      trigger,
      skippedNote: `blind_critique_skipped:exception（${criticRole.id} 异常：${msg.slice(0, 120)}，已按 auto 降级放行）`,
    };
  }

  if (!criticRes.ok) {
    recordDiagnostic("flow:blind_critique", `Blind critique inconclusive (${criticRes.status}): ${criticRes.reason}`, { cwd: input.projectCwd });
    appendDecisionTrailRow(input.projectCwd, input.state.flowId, {
      phase: "blind_critique", decision: `critic:${criticRole.id}`, why: trigger.reason,
      evidence: criticRes.reason.slice(0, 120), result: strictAlways ? `blocked:${criticRes.status}` : `inconclusive:${criticRes.status}`,
    });
    if (strictAlways) {
      return {
        action: "block",
        trigger,
        blockReason: formatAlwaysBlockReason({
          kind: "critic_runtime_error",
          criticRoleId: criticRole.id,
          detail: `${criticRes.status}: ${criticRes.reason}`,
          changedPaths: trigger.changedPaths,
        }),
        usage: criticRes.observedUsage ?? null,
        usageKey: criticStageId,
      };
    }
    return {
      action: "pass",
      trigger,
      skippedNote: `blind_critique_skipped:${criticRes.status}（${criticRole.id} 未完成：${criticRes.reason.slice(0, 120)}，已按 auto 降级放行）`,
      usage: criticRes.observedUsage ?? null,
      usageKey: criticStageId,
    };
  }

  const cEnv = criticRes.envelope;
  appendDecisionTrailRow(input.projectCwd, input.state.flowId, {
    phase: "blind_critique", decision: `critic:${criticRole.id}`, why: trigger.reason,
    evidence: cEnv.id, result: cEnv.verdict,
  });
  if (cEnv.verdict === "rejected") {
    const feedback = `[Blind Critique (${criticRole.id})] ${cEnv.feedbackForUpstream ?? cEnv.summary}`;
    return { action: "reject", trigger, criticEnvelope: cEnv, feedback, usage: cEnv.observedUsage ?? null };
  }
  if (cEnv.verdict === "blocked") {
    if (strictAlways) {
      return {
        action: "block",
        trigger,
        criticEnvelope: cEnv,
        blockReason: formatAlwaysBlockReason({
          kind: "critic_blocked", criticRoleId: criticRole.id, detail: cEnv.summary, changedPaths: trigger.changedPaths,
        }),
        usage: cEnv.observedUsage ?? null,
      };
    }
    return {
      action: "pass",
      trigger,
      criticEnvelope: cEnv,
      skippedNote: `blind_critique_skipped:critic_blocked（${criticRole.id} 受阻：${cEnv.summary.slice(0, 120)}，已按 auto 降级放行）`,
      usage: cEnv.observedUsage ?? null,
    };
  }
  if (cEnv.verdict === "needs_input") {
    const rawQs = cEnv.questionsForUser?.length ? cEnv.questionsForUser : [cEnv.summary];
    if (strictAlways) {
      const files = formatTouchedFiles(trigger.changedPaths);
      const formattedQs = rawQs.map(
        (q) => `【独立盲审需要确认 · 已按 always 策略暂停自动落地】评审员 ${criticRole.id} 复核 ${files} 时存在未决问题：${q}（请直接答复决定或说明是否放行）`,
      );
      return {
        action: "needs_input",
        trigger,
        criticEnvelope: cEnv,
        questionsForUser: formattedQs,
        escalationTarget: cEnv.escalationTarget ?? "user",
        usage: cEnv.observedUsage ?? null,
      };
    }
    return {
      action: "pass",
      trigger,
      criticEnvelope: cEnv,
      skippedNote: `blind_critique_skipped:critic_needs_input（${criticRole.id} 有未决疑问：${rawQs[0]!.slice(0, 120)}，已按 auto 降级放行）`,
      usage: cEnv.observedUsage ?? null,
    };
  }
  return { action: "pass", trigger, criticEnvelope: cEnv, usage: cEnv.observedUsage ?? null };
}
