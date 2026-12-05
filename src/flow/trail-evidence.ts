import { isDeepStrictEqual } from "node:util";
import { jobResult } from "../core/command-observation.ts";
import type { EnhanceStore } from "../core/store.ts";
import { isGateEnvelope, type FlowStageTrace, type HandoffEnvelope, type VerificationEvidenceRecord } from "../core/types.ts";
import { classifyTestCall, extractUnderlyingTestCmd } from "./evidence.ts";
import { gateReceipt } from "./gate-receipt.ts";

function observedResult(store: EnhanceStore, stage: FlowStageTrace, proof: VerificationEvidenceRecord) {
  const calls = stage.calls.filter(c => c.toolCallId === proof.toolCallId);
  const call = calls.length === 1 ? calls[0] : undefined;
  if (!call || !proof.toolCallId || proof.testedCommitSha !== undefined || call.stageId !== stage.stageId || proof.stageId !== stage.stageId
      || !proof.testedTreeFingerprint || call.testedTreeFingerprint !== proof.testedTreeFingerprint
      || typeof call.isError !== "boolean" || !Number.isInteger(call.exitCode) || !["ok", "error"].includes(call.executionOutcome ?? "")
      || !isDeepStrictEqual(call.metrics, proof.metrics) || proof.outputSnippet !== (call.outputSnippet ?? call.summary ?? "")) return;
  // The handoff gate normalizes failure output (even if a wrapper exits 0)
  // and interprets completed enhance_job results. Reuse that classification.
  if (call.toolName === "enhance_job") {
    // A successful poll is not evidence of execution. Bind the observation
    // to the actual job and mandate. Older short replies may still contain its ID.
    const reported = jobResult(call.outputSnippet);
    const id = call.jobId ?? reported?.jobId;
    const job = id && store.getJob(id);
    if (!job || !stage.envelope || job.mandateId !== stage.envelope.mandateId || job.mandateRev !== stage.envelope.mandateRev
        || job.command.trim() !== proof.command || job.exitCode !== call.exitCode
        || (reported && (reported.status !== job.status || reported.exitCode !== job.exitCode || reported.jobId !== id))) return;
  }
  const result = classifyTestCall(call, store, new Set([extractUnderlyingTestCmd(proof.command)]), true);
  if (result.command !== proof.command || result.exitCode !== proof.exitCode) return;
  return result.kind === "passed" || result.kind === "failed" ? result.kind : undefined;
}

type TrailClaim = { phase: string; decision: string; why: string; result: string };
type Issue = (message: string) => void;

export function createTrailVerifier(store: EnhanceStore, flowId: string, formatCell: (value: string) => string) {
  const checkpoint = store.getFlowCheckpoint(flowId);
  let stages: FlowStageTrace[] = [];
  if (checkpoint) {
    try {
      const parsed = JSON.parse(checkpoint.snapshotJson).stages;
      if (Array.isArray(parsed)) stages = parsed;
    } catch { /* report missing observations below */ }
  }
  let gates: ReturnType<EnhanceStore["listFlowBoardEvents"]> | undefined;
  const executions = new Set<string>(), failures = new Set<string>();

  function verifyGate(env: HandoffEnvelope, row: TrailClaim, issue: Issue) {
    gates ??= store.listFlowBoardEvents(flowId).filter(e => e.kind === "gate_result");
    const observed = gates.filter(e => (e.metadata?.receipt as { handoffId?: string })?.handoffId === env.id);
    const record = observed.length === 1 ? observed[0] : undefined;
    const proof = env.verificationEvidence?.[0], passed = env.verdict === "ready";
    if (!checkpoint || !Number.isInteger(env.mandateRev) || !["ready", "rejected"].includes(env.verdict)
        || !record || record.speaker !== record.nodeId || record.nodeId !== env.fromRole || !proof || env.verificationEvidence?.length !== 1
        || !proof.stageId || proof.toolCallId !== 'gate-' + proof.stageId || !proof.testedTreeFingerprint
        || !isDeepStrictEqual(record.metadata?.receipt, gateReceipt(env, proof, passed))
        || (row.phase !== "settled" && (row.phase !== "gate" || row.decision !== "gate:" + record.nodeId
          || row.why !== formatCell(proof.command) || row.result !== (passed ? "pass" : "fail(exit=" + proof.exitCode + ")")))) {
      issue("无法核对门禁执行记录 " + env.id);
    } else {
      executions.add(env.id);
      if (!passed) failures.add(env.id);
    }
  }

  function verify(id: string, row: TrailClaim, report: Issue) {
    const { phase, decision } = row;
    let linked = true;
    const issue = (reason: string) => { linked = false; report(reason); };
    const env = id && store.getHandoff(id);
    if (!env) return issue('Unverifiable handoff evidence "handoff:' + id + '" not found in store.');
    const mandate = store.getMandate(env.mandateId);
    if (!mandate || mandate.rev < env.mandateRev || env.mandateRev < 1) issue("交接修订不可核验 " + id);
    if (checkpoint ? checkpoint.mandateId !== env.mandateId : mandate?.flowId !== flowId) issue('交接 ' + id + ' 属于另一项委托');
    if (isGateEnvelope(env)) return linked ? verifyGate(env, row, issue) : undefined;
    if (phase === "gate" || decision.startsWith("gate:")) issue("交接缺少门禁执行标识 " + id);
    if (env.nodeId && decision.startsWith("node:") && decision.slice(5) !== env.nodeId) issue('交接节点不匹配 ' + env.nodeId);
    const matches = stages.filter(s => s.stageId === env.stageId || s.envelope?.id === env.id);
    const stage = matches.length === 1 ? matches[0] : undefined;
    if (checkpoint && env.stageId && !stage) issue("未找到唯一交接阶段 stage_id=" + env.stageId);
    if (stage?.nodeId && env.nodeId && stage.nodeId !== env.nodeId) issue("交接阶段与节点不匹配 " + stage.stageId);
    const proofs = env.verificationEvidence ?? [];
    if (!proofs.length && !stage?.envelope?.verificationEvidence?.length) return;
    // Bind historical rows to the revision they executed, even after a later
    // mandate revision. Never compare historical commands to today's disk.
    if (!checkpoint || !stage || !env.stageId || !env.nodeId || stage.nodeId !== env.nodeId || stage.roleId !== env.fromRole
        || stage.envelope?.id !== env.id || stage.envelope.nodeId !== env.nodeId || stage.envelope.stageId !== env.stageId
        || stage.envelope.fromRole !== env.fromRole || !Number.isInteger(env.mandateRev)
        || stage.envelope.mandateId !== env.mandateId || stage.envelope.mandateRev !== env.mandateRev
        || !isDeepStrictEqual(stage.envelope.verificationEvidence, env.verificationEvidence)) {
      issue("无法核对交接的阶段、修订或证据 " + id);
    }
    for (const proof of proofs) {
      const outcome = stage && observedResult(store, stage, proof);
      if (!outcome) issue("无法核对工具证据 " + proof.toolCallId);
      else if (linked) {
        const key = id + "/" + proof.toolCallId;
        executions.add(key);
        if (outcome === "failed") failures.add(key);
      }
    }
  }
  return { verify, failures, executions };
}
