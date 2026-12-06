import { normalizeRelPath } from "../core/fs.ts";
import type { FlowMachineState, HandoffEnvelope, PersistedFlowCheckpoint } from "../core/types.ts";
import { readUndo } from "../flow/change-refs.ts";
import { publishedEnvelopes } from "../flow/delivery-verify.ts";
import type { PublishedTarget } from "../flow/delivery-target.ts";
import { describeCommitDiff } from "../flow/git-delivery.ts";
import { filterActiveRevisionEnvelopes } from "../flow/verification-ledger.ts";
import { snapshotFromCheckpoint, type FlowRoomSnapshot } from "../flow/state-helpers.ts";
import type { ManagedWorkspace } from "./workspace.ts";

interface RecordedTarget extends PublishedTarget {
  netChangedFiles?: readonly string[];
}

interface ReportResult extends RecordedTarget {
  status?: string; mainWorkspaceModified?: boolean; graphSnapshot?: RecordedTarget | null;
  steps?: { envelope?: HandoffEnvelope | null }[]; stages?: { envelope?: HandoffEnvelope | null }[];
  finalEnvelope?: HandoffEnvelope | null; reusedHandoffIds?: string[];
}

function recordedMachine(raw?: string | null): FlowMachineState | null {
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

function hasVersion(target?: RecordedTarget | null): target is RecordedTarget {
  return Boolean(target?.mergedRef || target?.mergedCommitSha);
}

function compatible(a: RecordedTarget, b: RecordedTarget) {
  return (a.mergedRef ?? null) === (b.mergedRef ?? null)
    && (!a.mergedCommitSha || !b.mergedCommitSha || a.mergedCommitSha === b.mergedCommitSha);
}

export function dedupeEnvelopes(list: readonly (HandoffEnvelope | null | undefined)[]): HandoffEnvelope[] {
  const seen = new Set<string>(), out: HandoffEnvelope[] = [];
  for (const env of list) {
    if (!env || seen.has(env.id)) continue;
    seen.add(env.id);
    out.push(env);
  }
  return out;
}

function repeatedReceiptPaths(receipts: readonly HandoffEnvelope[]) {
  const seen = new Set<string>(), repeated = new Set<string>();
  for (const receipt of receipts) {
    const changed = (receipt.artifacts ?? []).filter(a => a.role !== "inspected").map(a => a.path);
    for (const raw of new Set([...changed, ...(receipt.deletedFiles ?? [])])) {
      const file = normalizeRelPath(raw);
      if (seen.has(file)) repeated.add(file);
      seen.add(file);
    }
  }
  return repeated;
}

// Bind both delivery surfaces to the same completed version. A running checkpoint can
// supply history but cannot select main over the preview in the settlement being emitted.
export function projectReportDelivery(args: {
  ws: ManagedWorkspace; flowId?: string; result?: ReportResult; room: FlowRoomSnapshot; rev?: number;
  checkpoint?: PersistedFlowCheckpoint | null; extra?: readonly (HandoffEnvelope | null | undefined)[]; settlingQuestion?: boolean;
}) {
  const { ws, flowId, result } = args;
  const status = result?.status ?? args.room.status;
  const room = args.room.flowId === flowId || !args.room.flowId ? args.room : undefined;
  const current = room && ws.room.getPersistedMachineState?.();
  const live = current?.flowId === flowId ? current : undefined;
  // Atomic background settlement formats its event before saving the final row.
  // When the live room is elsewhere, read this Flow's own waiting checkpoint.
  const needsCheckpoint = status === "completed" || status === "waiting_input";
  const cp = args.checkpoint !== undefined ? args.checkpoint
    : flowId && needsCheckpoint && ws.store?.isClosed() === false ? ws.store.getFlowCheckpoint(flowId) : null;
  const snap = cp ? snapshotFromCheckpoint(cp, ws.cwd) : undefined;
  const stored = recordedMachine(cp?.machineStateJson);
  const persisted = stored?.flowId && stored.flowId !== flowId ? undefined : stored;
  const machine = status === "waiting_input" && cp?.status === status && !args.settlingQuestion ? persisted ?? live
    : live?.status === status ? live : persisted ?? live;
  const completed = (result?.status ?? snap?.status ?? room?.status) === "completed";
  const attestations = [{ record: result, status: result?.status }, { record: result?.graphSnapshot, status: result?.status },
    { record: room?.graphSnapshot, status: room?.status }, { record: machine, status: machine?.status },
    { record: snap?.graphSnapshot, status: snap?.status }];
  const versions = attestations.filter(a => !completed || a.status === "completed").map(a => a.record)
    .filter((v): v is RecordedTarget => Boolean(v));
  const pinned = versions.filter(hasVersion);
  const chosen = pinned.find(v => v.mergedCommitSha) ?? pinned[0];
  const matching = chosen ? pinned.filter(other => compatible(chosen, other)) : versions;
  const recorded = matching.flatMap(v => Array.isArray(v.netChangedFiles) ? [new Set<string>(v.netChangedFiles.filter(f => typeof f === "string").map(normalizeRelPath))] : []);
  let net = recorded[0];
  let issue: string | undefined;
  if (chosen && matching.length !== pinned.length) issue = "Conflicting delivery versions";
  else if (chosen?.mergedRef && !chosen.mergedCommitSha) issue = "Missing pinned delivery commit";
  else if (net && recorded.some(other => other.size !== net?.size || [...other].some(file => !net?.has(file)))) issue = "Conflicting net changes for delivery";
  else if (completed && !chosen && attestations.some(a => a.status !== "completed" && a.record?.mergedRef)
    && !result?.mainWorkspaceModified && !versions.some(v => v.mergedRef === null)) issue = "Missing completed delivery target";
  const target: PublishedTarget | undefined = issue ? { unavailable: issue } : chosen;

  const final = result?.finalEnvelope ?? (cp?.lastHandoffId && !ws.store.isClosed() ? ws.store.getHandoff(cp.lastHandoffId) : null);
  const steps = [...(snap?.stages ?? []), ...(room?.stages ?? []), ...(result?.steps ?? []), ...(result?.stages ?? [])];
  const history = dedupeEnvelopes([...(args.extra ?? []), ...steps.map(s => s.envelope), final]);
  const reused = new Set([...(result?.reusedHandoffIds ?? []), ...(snap?.reusedHandoffIds ?? []), ...(room?.reusedHandoffIds ?? [])]);
  for (const att of machine?.reuseAttestations ?? []) {
    const id = machine?.nodes?.[att.nodeId]?.lastHandoff?.id;
    if (att.toRev === args.rev && id) reused.add(id);
  }
  const active = filterActiveRevisionEnvelopes(history, args.rev, reused);
  const receipts = publishedEnvelopes(machine ? JSON.stringify(machine) : null, active);

  if (!net && completed && !issue && chosen?.mergedCommitSha) {
    // Older settlements may still have a frozen, owned base. Never infer one
    // from HEAD or from the first parent of an arbitrary merge commit.
    try {
      let base = machine?.status === "completed" && hasVersion(machine) && compatible(machine, chosen) ? machine.previewBase?.base : undefined;
      if (!base && !chosen.mergedRef && flowId) {
        const undo = readUndo(ws.cwd, flowId);
        if (undo?.after === chosen.mergedCommitSha) base = undo.before;
      }
      if (base) net = new Set(describeCommitDiff({ cwd: ws.cwd, baseRef: base, commitSha: chosen.mergedCommitSha }).map(c => c.path));
    } catch { net = new Set(); }
  }
  const uncertain = net ? undefined : repeatedReceiptPaths(receipts);
  return { history, receipts, target, snap, net, uncertain, machine };
}

export type ReportDelivery = ReturnType<typeof projectReportDelivery>;
