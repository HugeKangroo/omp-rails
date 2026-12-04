import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { recordDiagnostic } from "../core/diagnostics.ts";
import { isWorkPackageNodeSpec, type FlowMachineState, type FlowNodeSpec } from "../core/graph-types.ts";
import { isInternalRole, isRoleReadOnly } from "../core/policy.ts";
import type { EnhanceStore } from "../core/store.ts";
import type {
  EnhanceSettings, HandoffEnvelope, Mandate, RoleSpec, SoloBlindCritiqueMode, SoloHarnessSpec, UsageSummary,
} from "../core/types.ts";
import { appendDecisionTrailRow } from "./decision-trail.ts";
import { executeRoleStep, type FlowObserver, type RoleSessionRunner, type RoleSupervisorConfig } from "./orchestrator.ts";

const HIGH_RISK_PATH_RE = /(?:^|\/)(?:auth|security|crypto|billing|payment|migration|schema|policy|sandbox|permissions)\b/i;
const MAX_LINE_SCAN_BYTES = 512 * 1024;
const MAX_DIFF_EXCERPT_CHARS = 6_000;
const RISK_MIN_FILES = 2;
const RISK_MIN_DIFF_LINES = 40;

export function resolveSoloHarnessSpec(
  role: RoleSpec,
  settings?: Partial<EnhanceSettings>,
  opts?: { foreground?: boolean; delegatedToOuterArmy?: boolean },
): SoloHarnessSpec {
  const ro = isRoleReadOnly(role);
  const cfgMode = settings?.soloBlindCritiqueMode ?? "auto";
  const critiqueMode: SoloHarnessSpec["blindCritique"]["mode"] = opts?.delegatedToOuterArmy
    ? "delegated_to_outer_army"
    : ro
      ? "off"
      : cfgMode === "always"
        ? "always"
        : cfgMode === "off"
          ? "off"
          : "auto_by_risk";
  return {
    executionMode: role.workflow && role.workflow.phases.length > 0 ? "explicit_phases" : "autonomous",
    inheritance: {
      contextFiles: true,
      mcp: "trusted_only",
      extensions: settings?.inheritSafeExtensions ? "safe_inherit" : "off",
      memory: opts?.foreground ? "inherit" : "isolated",
    },
    localSwarm: {
      enabled: !ro || Boolean(role.permissions.dispatch),
      allowSameRoleFork: !ro,
      maxFanout: 3,
      maxNestingDepth: 1,
      joinPolicies: ["all", "any", "judge"],
    },
    blindCritique: {
      mode: critiqueMode,
      maxRounds: critiqueMode === "off" || critiqueMode === "delegated_to_outer_army"
        ? 0
        : Math.min(2, settings?.flowMaxRepairRounds ?? 2),
    },
  };
}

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
      if (n.kind === "role" && n.role) {
        const r = roleOf(n.role);
        if (r && (isRoleReadOnly(r) || r.independentVerification === true || r.id === "verifier" || r.id === "reviewer" || r.id === "qa")) {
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

export function estimateChangedLines(cwd: string, changedPaths: readonly string[]): number {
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
    if (accounted.has(rel)) continue;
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
  reason: string;
  riskSignals: string[];
  changedPaths: string[];
  changedLines: number;
}

export function evaluateBlindCritiqueTrigger(input: {
  mode?: SoloBlindCritiqueMode;
  cwd: string;
  state: FlowMachineState;
  nodeSpec: FlowNodeSpec;
  authorRole: RoleSpec;
  envelope: HandoffEnvelope;
  attempt: number;
  repairRound: number;
  roleOf: (roleId: string) => RoleSpec | undefined;
}): BlindCritiqueTriggerResult {
  const mode = input.mode ?? "off";
  const changedPaths = collectChangedPaths(input.envelope);
  const skip = (reason: string, delegated = false): BlindCritiqueTriggerResult => ({
    shouldCritique: false, delegatedToOuterArmy: delegated, reason, riskSignals: [], changedPaths, changedLines: 0,
  });
  if (mode === "off") return skip("disabled_by_policy");
  if (isRoleReadOnly(input.authorRole)) return skip("author_is_readonly");
  if (isWorkPackageNodeSpec(input.nodeSpec)) return skip("work_package_child");
  if (input.nodeSpec.isWorkflowPhase && mode !== "always") return skip("explicit_workflow_phase");
  if (hasDownstreamIndependentCritic(input.state, input.nodeSpec.id, input.roleOf)) {
    return skip("delegated_to_outer_army", true);
  }
  const changedLines = estimateChangedLines(input.cwd, changedPaths);
  if (mode === "always") {
    return {
      shouldCritique: true, delegatedToOuterArmy: false, reason: "policy_always",
      riskSignals: ["policy:always"], changedPaths, changedLines,
    };
  }
  const rt = input.state.nodes[input.nodeSpec.id];
  const hadRealRetry = Boolean(rt?.lastError) || (rt?.triedModels.length ?? 0) > 1;
  const signals: string[] = [];
  if (changedPaths.length >= RISK_MIN_FILES) signals.push(`multi_file:${changedPaths.length}`);
  if (changedLines >= RISK_MIN_DIFF_LINES) signals.push(`diff_lines:${changedLines}`);
  if (hadRealRetry) signals.push("prior_retry");
  if (changedPaths.some((p) => HIGH_RISK_PATH_RE.test(p))) signals.push("high_risk_path");
  return {
    shouldCritique: signals.length > 0,
    delegatedToOuterArmy: false,
    reason: signals.length > 0 ? `risk:${signals.join(",")}` : "low_risk_fast_pass",
    riskSignals: signals,
    changedPaths,
    changedLines,
  };
}

export function selectBlindCriticRole(roles: ReadonlyMap<string, RoleSpec>, authorRoleId: string): RoleSpec | null {
  const baseAuthor = authorRoleId.split("__")[0] ?? authorRoleId;
  const preferred = ["reviewer", "verifier"];
  let picked: RoleSpec | undefined;
  for (const id of preferred) {
    const r = roles.get(id);
    if (r && r.id !== baseAuthor && !isInternalRole(r) && isRoleReadOnly(r)) { picked = r; break; }
  }
  if (!picked) {
    picked = [...roles.values()].find((r) => r.id !== baseAuthor && !isInternalRole(r) && !r.permissions.dispatch && isRoleReadOnly(r));
  }
  if (!picked) return null;
  return {
    ...picked,
    independentVerification: true,
    permissions: { ...picked.permissions, writable: [], protected: ["**"] },
    exit: { ...picked.exit, requireCommandVerification: false, requireTestExecution: false },
  };
}

function captureDiffExcerpt(cwd: string, changedPaths: readonly string[]): string {
  if (changedPaths.length === 0) return "(no file diffs captured)";
  try {
    const out = execFileSync("git", ["diff", "HEAD", "--", ...changedPaths.slice(0, 16)], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2_000,
    }).trim();
    if (out) return out.length > MAX_DIFF_EXCERPT_CHARS ? `${out.slice(0, MAX_DIFF_EXCERPT_CHARS)}\n...(truncated)` : out;
  } catch {}
  return `Changed files: ${changedPaths.join(", ")}`;
}

function buildBlindCritiqueBrief(mandate: Mandate, envelope: HandoffEnvelope, diffExcerpt: string, riskSignals: readonly string[]): string {
  const evLines = (envelope.verificationEvidence ?? []).slice(0, 8)
    .map((e) => `- \`${e.command}\` => exit ${e.exitCode}: ${(e.outputSnippet || "").slice(0, 200)}`);
  const artLines = envelope.artifacts.filter((a) => a.role !== "inspected").slice(0, 16)
    .map((a) => `- ${a.path} [${a.role}] sha256=${a.sha256.slice(0, 12)}`);
  return [
    "Independent Blind Critique (clean context; author reasoning intentionally withheld):",
    `Risk trigger(s): ${riskSignals.join(", ")}`,
    `Original Goal: ${mandate.goal}`,
    ...(mandate.constraints.length ? [`Constraints: ${mandate.constraints.join(" | ")}`] : []),
    ...(mandate.acceptance.length ? [`Acceptance Criteria: ${mandate.acceptance.join(" | ")}`] : []),
    "Delivered Artifacts:",
    ...(artLines.length ? artLines : ["- (none)"]),
    ...(envelope.deletedFiles?.length ? [`Deleted Files: ${envelope.deletedFiles.join(", ")}`] : []),
    "Observed Verification Evidence:",
    ...(evLines.length ? evLines : ["- (no command verification evidence recorded)"]),
    "Workspace Diff Excerpt:",
    diffExcerpt,
    "Inspect actual files directly. Return verdict='ready' ONLY if deliverables satisfy goal & acceptance with no concrete defects or hallucinated claims;",
    "otherwise return verdict='rejected' with exact file/line feedbackForUpstream.",
  ].join("\n");
}

export interface BlindCritiqueOutcome {
  action: "pass" | "reject";
  trigger: BlindCritiqueTriggerResult;
  criticEnvelope?: HandoffEnvelope;
  feedback?: string;
  usage?: UsageSummary | null;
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
  observer?: FlowObserver;
  supervisor?: RoleSupervisorConfig;
  signal?: AbortSignal;
  enabledPacks?: readonly string[];
}): Promise<BlindCritiqueOutcome> {
  const trigger = evaluateBlindCritiqueTrigger({
    mode: input.state.spec.policies.soloBlindCritiqueMode,
    cwd: input.cwd, state: input.state, nodeSpec: input.nodeSpec, authorRole: input.authorRole,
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
  const criticRole = selectBlindCriticRole(input.roles, input.authorRole.id);
  if (!criticRole) return { action: "pass", trigger: { ...trigger, shouldCritique: false, reason: "no_critic_role_available" } };

  const diffExcerpt = captureDiffExcerpt(input.cwd, trigger.changedPaths);
  const brief = buildBlindCritiqueBrief(input.mandate, input.envelope, diffExcerpt, trigger.riskSignals);
  const criticStageId = `${input.stageId}__blind_critic`;
  let criticRes: Awaited<ReturnType<typeof executeRoleStep>>;
  try {
    criticRes = await executeRoleStep({
      cwd: input.cwd, projectCwd: input.projectCwd, store: input.store, role: criticRole, mandate: input.mandate,
      upstreamHandoff: null, upstreamHandoffs: [], userSteers: [], toTarget: input.nodeSpec.id,
      repairTargetRoleId: input.nodeSpec.id, flowId: input.state.flowId, nodeId: `${input.nodeSpec.id}__critic`,
      sessionSlotId: criticStageId, isFinalContractStage: false, availableRoles: [...input.roles.values()],
      ...(input.enabledPacks ? { enabledPacks: input.enabledPacks } : {}),
      runner: input.runner, stageId: criticStageId, round: input.repairRound,
      observer: input.observer, supervisor: input.supervisor, signal: input.signal,
      reuseSession: false, keepSessionWarm: false, nodeBrief: brief,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    recordDiagnostic("flow:blind_critique", `Blind critique threw: ${msg}`, { cwd: input.projectCwd, error: err });
    return { action: "pass", trigger };
  }

  if (!criticRes.ok) {
    recordDiagnostic("flow:blind_critique", `Blind critique inconclusive (${criticRes.status}): ${criticRes.reason}`, { cwd: input.projectCwd });
    appendDecisionTrailRow(input.projectCwd, input.state.flowId, {
      phase: "blind_critique", decision: `critic:${criticRole.id}`, why: trigger.reason,
      evidence: criticRes.reason.slice(0, 120), result: `inconclusive:${criticRes.status}`,
    });
    return { action: "pass", trigger, usage: criticRes.observedUsage ?? null };
  }

  const cEnv = criticRes.envelope;
  if (cEnv.observedUsage) {
    const prev = input.state.totalUsage ?? { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    input.state.totalUsage = {
      inputTokens: prev.inputTokens + cEnv.observedUsage.inputTokens,
      outputTokens: prev.outputTokens + cEnv.observedUsage.outputTokens,
      costUsd: prev.costUsd + cEnv.observedUsage.costUsd,
    };
  }
  appendDecisionTrailRow(input.projectCwd, input.state.flowId, {
    phase: "blind_critique", decision: `critic:${criticRole.id}`, why: trigger.reason,
    evidence: cEnv.id, result: cEnv.verdict,
  });
  if (cEnv.verdict === "rejected") {
    const feedback = `[Blind Critique (${criticRole.id})] ${cEnv.feedbackForUpstream ?? cEnv.summary}`;
    return { action: "reject", trigger, criticEnvelope: cEnv, feedback, usage: cEnv.observedUsage ?? null };
  }
  return { action: "pass", trigger, criticEnvelope: cEnv, usage: cEnv.observedUsage ?? null };
}
