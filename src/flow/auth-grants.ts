import { applyAuthorizationGrants } from "../core/authority.ts";
import type { AuthorizationGrant, AuthorizationPause, FlowMachineState } from "../core/graph-types.ts";
import type { RoleSpec } from "../core/types.ts";

export const AUTH_PAUSE_OPTIONS = ["放行本次操作", "仅给建议不执行", "取消任务"] as const;

export function formatAuthorizationQuestion(req: AuthorizationPause): string {
  const targets = req.targetPaths?.length ? `（目标路径: ${req.targetPaths.join(", ")}）` : "";
  const label = req.category === "protected_path"
    ? `专员 ${req.roleId} 请求修改受保护路径${targets}`
    : req.category === "writable_scope"
      ? `专员 ${req.roleId} 请求写入当前作用域外路径${targets}`
      : `专员 ${req.roleId} 请求临时启用工具 "${req.toolName}"${targets}`;
  return `${label}，已暂停并保留现场。请回复：「放行本次操作」、「仅给建议不执行」或「取消任务」。原因：${req.reason}`;
}

export function buildGrantFromAuthorization(req: AuthorizationPause, nowIso: string): AuthorizationGrant {
  return {
    nodeId: req.nodeId,
    roleId: req.roleId,
    category: req.category,
    toolName: req.toolName,
    ...(req.targetPaths?.length ? { paths: [...req.targetPaths] } : {}),
    grantedAt: nowIso,
  };
}

export function applyNodeTemporaryGrants(role: RoleSpec, state: FlowMachineState, nodeId: string): RoleSpec {
  const grants = state.temporaryGrants?.filter((g) => g.nodeId === nodeId && !g.consumedAt);
  return grants?.length ? applyAuthorizationGrants(role, grants) : role;
}

export function consumeTemporaryGrants(state: FlowMachineState, nowIso: string, nodeId?: string): void {
  if (!state.temporaryGrants?.length) return;
  for (const g of state.temporaryGrants) {
    if (!g.consumedAt && (nodeId === undefined || g.nodeId === nodeId)) {
      g.consumedAt = nowIso;
    }
  }
}
