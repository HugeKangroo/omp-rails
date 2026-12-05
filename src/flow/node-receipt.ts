import { flowRefPrefix, safeToken } from "./change-refs.ts";

export class MergeInputDrift extends Error {}

// Older worktree writers stored only a content-addressed ref. Its exact
// namespace and full object ID are the receipt, independent of mutable refs.
export function pinnedNodeCommit(flowId: string, nodeId: string, ref: string) {
  const prefix = flowRefPrefix(flowId) + "/nodes/" + safeToken(nodeId) + "-";
  const oid = ref.slice(prefix.length);
  return ref.startsWith(prefix) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid) ? oid : undefined;
}
