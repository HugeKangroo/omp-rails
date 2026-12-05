import path from "node:path";
import { EnhanceStore, type PersistedFlowCheckpoint } from "../core/store.ts";
import type { FlowMachineState } from "../core/graph-types.ts";
import { deliveryEvidence } from "./delivery-verify.ts";

export interface PublicationAuthority {
  store?: EnhanceStore;
  runnerLeaseToken?: string | null;
  authorize?: (store: EnhanceStore) => void;
}

export function withPublicationAuthority<T>(
  cwd: string, id: string, authority: PublicationAuthority, write: (verify: () => void) => T,
): T {
  const store = authority.store ?? new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
  try {
    return store.withPublication(id, verifyLease => {
      const verify = () => { verifyLease(); authority.authorize?.(store); };
      verify();
      return write(verify);
    }, authority.runnerLeaseToken);
  } finally { if (!authority.store) store.close(); }
}

export function verifyPreviewAuthority(
  store: EnhanceStore, cp: PersistedFlowCheckpoint, state: FlowMachineState,
) {
  const binding = state.previewBase?.authorization;
  const current = store.getFlowCheckpoint(cp.flowId);
  if (!binding || !current || current.status !== "completed" || current.stateVersion !== cp.stateVersion
    || current.mandateId !== binding.mandateId || cp.mandateId !== binding.mandateId || current.machineStateJson !== cp.machineStateJson) {
    throw new Error("任务或已核验的候选证据已变化，请重新核验。");
  }
  const mandate = store.getMandate(binding.mandateId);
  if (!mandate || mandate.rev !== binding.rev || mandate.status !== "completed" || (mandate.flowId && mandate.flowId !== cp.flowId)) {
    throw new Error("当前委托与预览终验时的授权不一致，请重新核验。");
  }
  if (store.listOpenPendingFlowInputs(cp.flowId).length) throw new Error("仍有待裁定输入，暂不能应用预览。");
  if (deliveryEvidence(state) !== binding.evidence) throw new Error("预览交接证据已变化，请重新核验。");
}
