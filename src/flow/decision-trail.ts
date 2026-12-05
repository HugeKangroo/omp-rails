import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { FlowCommand, FlowEvent, FlowMachineState } from "../core/graph-types.ts";
import type { EnhanceStore } from "../core/store.ts";
import type { FlowStageTrace, HandoffEnvelope } from "../core/types.ts";

export const DECISION_TRAIL_HEADER = "ts\tphase\tdecision\twhy\tevidence\tresult";
const FORMULA_PREFIX_RE = /^[=+\-@]/;

export interface DecisionTrailRow { ts: string; phase: string; decision: string; why: string; evidence: string; result: string }
export interface DecisionTrailAuditIssue { line: number; reason: string; row: DecisionTrailRow }
export interface DecisionTrailAuditResult { ok: boolean; path: string; exists: boolean; rows: DecisionTrailRow[]; issues: DecisionTrailAuditIssue[] }

export function getDecisionTrailPath(cwd: string, flowId: string): string {
  const safeId = flowId.trim().replace(/[^a-zA-Z0-9._-]/g, "_") || "flow";
  return path.join(path.resolve(cwd), ".omp-enhance", "trails", `${safeId}.tsv`);
}

export function sanitizeTsvCell(raw: string | undefined | null, maxLen = 400): string {
  const collapsed = String(raw ?? "").replace(/[\t\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  const clipped = collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1)}…` : collapsed;
  return FORMULA_PREFIX_RE.test(clipped) ? `'${clipped}` : clipped;
}

export function appendDecisionTrailRow(cwd: string, flowId: string, row: Omit<DecisionTrailRow, "ts"> & { ts?: string }): string {
  const filePath = getDecisionTrailPath(cwd, flowId);
  try {
    mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const needsHeader = !existsSync(filePath);
    const ts = row.ts ?? new Date().toISOString();
    const line = [ts, row.phase, row.decision, row.why, row.evidence, row.result].map((v) => sanitizeTsvCell(v)).join("\t");
    appendFileSync(filePath, `${needsHeader ? `${DECISION_TRAIL_HEADER}\n` : ""}${line}\n`, "utf8");
  } catch {}
  return filePath;
}

export function readDecisionTrail(cwd: string, flowId: string): DecisionTrailRow[] {
  const filePath = getDecisionTrailPath(cwd, flowId);
  if (!existsSync(filePath)) return [];
  try {
    const lines = readFileSync(filePath, "utf8").split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length === 0) return [];
    const start = lines[0] === DECISION_TRAIL_HEADER ? 1 : 0;
    return lines.slice(start).map((line) => {
      const [ts = "", phase = "", decision = "", why = "", evidence = "", result = ""] = line.split("\t");
      return { ts, phase, decision, why, evidence, result };
    });
  } catch { return []; }
}

export function auditDecisionTrail(cwd: string, flowId: string, store?: EnhanceStore): DecisionTrailAuditResult {
  const filePath = getDecisionTrailPath(cwd, flowId);
  if (!existsSync(filePath)) return { ok: false, path: filePath, exists: false, rows: [], issues: [] };
  const rows = readDecisionTrail(cwd, flowId);
  const issues: DecisionTrailAuditIssue[] = [];
  const storeReady = Boolean(store && !store.isClosed());
  const checkpoint = storeReady ? store!.getFlowCheckpoint(flowId) : null;
  let stages: FlowStageTrace[] = [];
  if (checkpoint) {
    try { stages = JSON.parse(checkpoint.snapshotJson).stages ?? []; } catch { /* no matching stage below */ }
  }
  const byId = new Map(stages.map(stage => [stage.stageId, stage]));
  rows.forEach((row, idx) => {
    const line = idx + 2;
    if (!row.phase || !row.decision || !row.result) issues.push({ line, reason: "Missing required phase/decision/result cell.", row });
    if (!row.evidence) issues.push({ line, reason: "Missing evidence pointer.", row });
    else if (storeReady && row.evidence.startsWith("handoff:")) {
      const hid = row.evidence.slice("handoff:".length).trim();
      const env = hid && store!.getHandoff(hid);
      const issue = (reason: string) => issues.push({ line, reason, row });
      if (!env) { issue(`Unverifiable handoff evidence "${row.evidence}" not found in store.`); return; }
      if (checkpoint && env.mandateId !== checkpoint.mandateId) issue(`交接 ${hid} 属于另一项委托`);
      if (env.nodeId && row.decision.startsWith("node:") && row.decision.slice(5) !== env.nodeId) issue(`交接节点不匹配 ${env.nodeId}`);
      const stage = env.stageId ? byId.get(env.stageId) : undefined;
      // Synthetic gates and legacy receipts can lack a recorded role turn.
      if (checkpoint && env.stageId && !env.isGateHandoff && !stage) issue(`未找到交接阶段 stage_id=${env.stageId}`);
      if (stage?.nodeId && env.nodeId && stage.nodeId !== env.nodeId) issue(`交接阶段与节点不匹配 ${stage.stageId}`);
      for (const proof of env.verificationEvidence ?? []) {
        if (proof.stageId && env.stageId && proof.stageId !== env.stageId) issue(`工具证据阶段不匹配 ${proof.stageId}`);
        if (!stage || env.isGateHandoff) continue;
        const call = stage.calls.find(c => c.toolCallId === proof.toolCallId);
        if (!call || (call.stageId && call.stageId !== stage.stageId)
          || (call.command && call.command !== proof.command) || (call.exitCode != null && call.exitCode !== proof.exitCode)) {
          issue(`无法核对阶段 ${stage.stageId} 的工具证据 ${proof.toolCallId}`);
        }
      }
    }
  });
  return { ok: issues.length === 0, path: filePath, exists: true, rows, issues };
}

export function formatDecisionTrail(audit: DecisionTrailAuditResult, maxRows = 25): string {
  if (!audit.exists) return `未找到决策审计轨迹: ${audit.path}`;
  const badge = audit.ok ? `✓ audited (${audit.rows.length} rows)` : `⚠ ${audit.issues.length} audit issue(s) across ${audit.rows.length} rows`;
  const shown = audit.rows.slice(-maxRows);
  const lines = [`Decision Trail · ${badge}`, `Path: ${audit.path}`];
  for (const r of shown) lines.push(`- [${r.phase}] ${r.decision} → ${r.result} | why=${r.why} | ev=${r.evidence}`);
  for (const iss of audit.issues.slice(0, 5)) lines.push(`! line ${iss.line}: ${iss.reason}`);
  return lines.join("\n");
}

export function recordFlowEventToDecisionTrail(
  cwd: string, flowId: string, ev: FlowEvent, state: FlowMachineState, commands: readonly FlowCommand[],
): void {
  const add = (phase: string, decision: string, why: string, evidence: string, result: string) =>
    appendDecisionTrailRow(cwd, flowId, { phase, decision, why, evidence, result });
  if (ev.type === "FLOW_START") add("start", `preset:${state.spec.preset ?? "custom"}`, state.spec.goal, `mandate:${state.mandateId}`, `${state.status} (${state.nodeOrder.length} nodes)`);
  else if (ev.type === "FLOW_RESUME") add("resume", `resume:${ev.targetNodeId ?? "flow"}`, ev.replyText ?? "resume flow", `flow:${flowId}`, state.status);
  else if (ev.type === "NODE_SUCCEEDED") add("node_done", `node:${ev.nodeId}`, ev.handoff.summary, `handoff:${ev.handoff.id}`, "succeeded");
  else if (ev.type === "NODE_REJECTED") add("node_rejected", `node:${ev.nodeId}`, ev.feedback, `handoff:${ev.handoff.id}`, `round=${state.repairRound} (${state.status})`);
  else if (ev.type === "GATE_COMPLETED") add("gate", `gate:${ev.nodeId}`, ev.evidence.command, ev.handoff ? `handoff:${ev.handoff.id}` : `exit:${ev.evidence.exitCode}`, ev.passed ? "pass" : `fail(exit=${ev.evidence.exitCode})`);
  else if (ev.type === "MERGE_COMPLETED") add("merge", `merge:${ev.nodeId}`, ev.summary, ev.handoff ? `handoff:${ev.handoff.id}` : (ev.mergedRef ?? `node:${ev.nodeId}`), ev.ok ? "merged" : "conflict");
  else if (ev.type === "MANDATE_REVISED") add("mandate_revised", `rev:${ev.mandateRev}`, ev.goal, `nodes:${ev.targetNodeIds.join(",") || "none"}`, state.status);
  else if (ev.type === "GRAPH_PATCH") add("graph_patch", `add=${ev.patch.addNodes?.length ?? 0},skip=${ev.patch.skipNodeIds?.length ?? 0}`, `rewire=${ev.patch.rewireDeps?.length ?? 0}`, `flow:${flowId}`, state.status);
  for (const cmd of commands) {
    if (cmd.type === "APPEND_BOARD" && cmd.entry.speaker === "orchestrator") {
      add("escalate", `node:${cmd.entry.nodeId ?? "flow"}`, cmd.entry.text, `node:${cmd.entry.nodeId ?? "flow"}`, "escalated_to_brain");
    } else if (cmd.type === "SWITCH_MODEL_AND_RESUME") {
      add("escalate", `fallback:${cmd.nodeId}`, cmd.reason, `node:${cmd.nodeId}`, `model:${cmd.nextModel}`);
    }
  }
}

export function recordFlowSettledToDecisionTrail(
  cwd: string, flowId: string, status: string, state: FlowMachineState, finalEnvelope: HandoffEnvelope | null,
): void {
  appendDecisionTrailRow(cwd, flowId, {
    phase: "settled",
    decision: `flow:${status}`,
    why: state.reason ?? finalEnvelope?.summary ?? state.spec.goal,
    evidence: finalEnvelope ? `handoff:${finalEnvelope.id}` : `flow:${flowId}`,
    result: status,
  });
}
