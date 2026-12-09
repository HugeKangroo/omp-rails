import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { recordDiagnostic } from "../core/diagnostics.ts";
import type { FlowCommand, FlowEvent, FlowMachineState } from "../core/graph-types.ts";
import type { EnhanceStore } from "../core/store.ts";
import { createTrailVerifier } from "./trail-evidence.ts";
import type { HandoffEnvelope } from "../core/types.ts";

export const DECISION_TRAIL_HEADER = "ts\tphase\tdecision\twhy\tevidence\tresult";
const FORMULA_PREFIX_RE = /^[=+\-@]/;

export interface DecisionTrailRow { ts: string; phase: string; decision: string; why: string; evidence: string; result: string }
export interface DecisionTrailAuditIssue { line: number; reason: string; row: DecisionTrailRow }
export interface DecisionTrailAuditResult {
  ok: boolean; path: string; exists: boolean; rows: DecisionTrailRow[]; issues: DecisionTrailAuditIssue[];
  recordedExecutions?: number; recordedFailures?: number;
}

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
  } catch (err) { recordDiagnostic("trail:append", `Failed to append decision trail for "${flowId}"`, { cwd, error: err }); }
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
  const verifier = store && !store.isClosed() ? createTrailVerifier(store, flowId, sanitizeTsvCell) : null;
  let lastSettlement = 0;
  rows.forEach((row, idx) => {
    const line = idx + 2;
    if (!row.phase || !row.decision || !row.result) issues.push({ line, reason: "Missing required phase/decision/result cell.", row });
    if (!row.evidence) issues.push({ line, reason: "Missing evidence pointer.", row });
    else if (row.phase === "settled" || row.decision.startsWith("flow:") || row.evidence.startsWith("settlement:")) {
      const issue = (reason: string) => issues.push({ line, reason, row });
      const seq = Number(/^settlement:(\d+)@/.exec(row.evidence)?.[1]);
      const event = store && Number.isSafeInteger(seq) && seq > lastSettlement && store.getFlowSettlement(flowId, seq);
      if (!event || !verifier || row.phase !== "settled" || row.decision !== "flow:" + event.status || row.result !== event.status
          || row.ts !== event.createdAt || row.why !== sanitizeTsvCell(event.reason)
          || row.evidence !== settlementPointer(seq, event, flowId)) issue("无法核对本次结算的状态、版本或收据");
      else {
        lastSettlement = seq;
        if (event.handoffId) {
          const env = store!.getHandoff(event.handoffId);
          if (!env || env.mandateId !== event.mandateId) issue("结算关联的交接委托不匹配");
          else {
            try { verifier.verify(event.handoffId, row, issue); }
            catch { issue("结算关联的交接记录不完整或格式错误"); }
          }
        }
      }
    } else if (row.evidence.startsWith("handoff:")) {
      const issue = (reason: string) => issues.push({ line, reason, row });
      if (!verifier) issue("缺少任务存储，无法核对交接");
      else {
        try { verifier.verify(row.evidence.slice("handoff:".length).trim(), row, issue); }
        catch { issue("交接记录不完整或格式错误，无法核验"); }
      }
    } else if (["gate", "node_done", "node_rejected"].includes(row.phase)) {
      issues.push({ line, reason: "缺少交接或门禁执行收据", row });
    }
  });
  return {
    ok: rows.length > 0 && issues.length === 0, path: filePath, exists: true, rows, issues,
    recordedExecutions: verifier?.executions.size, recordedFailures: verifier?.failures.size,
  };
}

export function formatDecisionTrail(audit: DecisionTrailAuditResult, maxRows = 25): string {
  if (!audit.exists) return `未找到决策审计轨迹: ${audit.path}`;
  const badge = !audit.rows.length ? "无可核验记录" : audit.ok ? `✓ audited (${audit.rows.length} rows)` : `⚠ ${audit.issues.length} audit issue(s) across ${audit.rows.length} rows`;
  const counts = " · execution records matched: " + (audit.recordedExecutions ?? 0) + " · failed executions: " + (audit.recordedFailures ?? 0);
  const shown = audit.rows.slice(-maxRows);
  const lines = [`Decision Trail · ${badge}` + counts, `Path: ${audit.path}`];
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
  else if (ev.type === "FLOW_CONTINUE") add("resume", "resume:flow", "Dispatch accepted reply", `flow:${flowId}`, state.status);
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

function settlementPointer(seq: number, event: { mandateRev: number; state_version: number | null; handoffId: string | null }, flowId: string) {
  const source = event.handoffId ? "handoff:" + event.handoffId : "flow:" + flowId;
  return `settlement:${seq}@${event.mandateRev}/${event.state_version ?? "standalone"} ${source}`;
}

export function recordFlowSettledToDecisionTrail(
  store: EnhanceStore, cwd: string, flowId: string, status: string, state: FlowMachineState, finalEnvelope: HandoffEnvelope | null,
): void {
  if (store.isClosed()) return;
  const reason = state.reason ?? finalEnvelope?.summary ?? state.spec.goal;
  const createdAt = new Date().toISOString(), handoffId = finalEnvelope?.id ?? null;
  const mandateRev = state.reconciledMandateRev ?? state.initialMandateRev ?? finalEnvelope?.mandateRev ?? 1;
  const event = store.appendFlowSettlement({ flowId, mandateId: state.mandateId, mandateRev, status, handoffId, reason, createdAt });
  appendDecisionTrailRow(cwd, flowId, {
    ts: createdAt, phase: "settled", decision: "flow:" + status, why: reason,
    evidence: settlementPointer(event.seq, { ...event, mandateRev, handoffId }, flowId), result: status,
  });
}
