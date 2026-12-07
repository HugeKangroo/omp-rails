import { existsSync, statSync } from "node:fs";
import path from "node:path";
import type { FlowGraphSpec } from "../core/graph-types.ts";
import { isRoleReadOnly } from "../core/policy.ts";
import type { RoleSpec } from "../core/types.ts";
import { detectProjectCustomizations } from "./trust.ts";
import type { ManagedWorkspace } from "./workspace.ts";

export type PreflightBlockedCategory = "invalid_target" | "trust" | "capability";

export interface PreflightWarning {
  category: "trust";
  skippedCustomizations: string[];
  message: string;
}

export interface PreflightBlockedResult {
  ok: false;
  payload: {
    started: false;
    preflightBlocked: true;
    blockedCategory: PreflightBlockedCategory;
    cwd: string;
    roleId?: string;
    nodeId?: string;
    skippedCustomizations?: string[];
    actionHint?: string;
    error: string;
  };
}

export type PreflightCheckResult =
  | { ok: true; warnings: PreflightWarning[] }
  | PreflightBlockedResult;

function hasUntrustedLocalRoleFile(cwd: string, roleId: string): boolean {
  const rolesDir = path.join(path.resolve(cwd), ".omp", "roles");
  return existsSync(path.join(rolesDir, `${roleId}.yaml`))
    || existsSync(path.join(rolesDir, `${roleId}.yml`));
}

export function evaluateStartPreflight(input: {
  targetWs: Pick<ManagedWorkspace, "cwd" | "isTrusted" | "trustNotice" | "roles">;
  requestedRoleIds: ReadonlySet<string>;
}): PreflightCheckResult {
  const { targetWs, requestedRoleIds } = input;
  const resolvedCwd = path.resolve(targetWs.cwd);
  if (!existsSync(resolvedCwd)) {
    return {
      ok: false,
      payload: {
        started: false,
        preflightBlocked: true,
        blockedCategory: "invalid_target",
        cwd: resolvedCwd,
        error: `Target workspace directory does not exist: ${resolvedCwd}.`,
      },
    };
  }
  try {
    if (!statSync(resolvedCwd).isDirectory()) {
      return {
        ok: false,
        payload: {
          started: false,
          preflightBlocked: true,
          blockedCategory: "invalid_target",
          cwd: resolvedCwd,
          error: `Target workspace path is not a directory: ${resolvedCwd}.`,
        },
      };
    }
  } catch (err) {
    return {
      ok: false,
      payload: {
        started: false,
        preflightBlocked: true,
        blockedCategory: "invalid_target",
        cwd: resolvedCwd,
        error: `Target workspace is inaccessible (${resolvedCwd}): ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }

  const skipped = targetWs.isTrusted ? [] : detectProjectCustomizations(resolvedCwd);
  if (!targetWs.isTrusted) {
    for (const roleId of requestedRoleIds) {
      if (!targetWs.roles.has(roleId) && hasUntrustedLocalRoleFile(resolvedCwd, roleId)) {
        return {
          ok: false,
          payload: {
            started: false,
            preflightBlocked: true,
            blockedCategory: "trust",
            cwd: resolvedCwd,
            roleId,
            skippedCustomizations: skipped,
            actionHint: `/coord trust ${resolvedCwd}`,
            error: `Target project ${resolvedCwd} is not trusted, so project-local role "${roleId}" in .omp/roles/ was not loaded. Trust the project (/coord trust ${resolvedCwd}) or dispatch a built-in role.`,
          },
        };
      }
    }
  }

  const warnings: PreflightWarning[] = [];
  if (!targetWs.isTrusted && skipped.length > 0 && targetWs.trustNotice) {
    warnings.push({
      category: "trust",
      skippedCustomizations: skipped,
      message: targetWs.trustNotice,
    });
  }
  return { ok: true, warnings };
}

export function evaluateGraphCapabilityPreflight(input: {
  cwd: string;
  spec: FlowGraphSpec;
  rolesMap: ReadonlyMap<string, RoleSpec>;
}): PreflightBlockedResult | null {
  for (const node of input.spec.nodes) {
    if (node.kind !== "role" || !node.role) continue;
    const role = input.rolesMap.get(node.role);
    if (!role) continue;
    if (isRoleReadOnly(role) && (node.writableScope?.length ?? 0) > 0) {
      return {
        ok: false,
        payload: {
          started: false,
          preflightBlocked: true,
          blockedCategory: "capability",
          cwd: path.resolve(input.cwd),
          nodeId: node.id,
          roleId: role.id,
          error: `Preflight capability mismatch: node "${node.id}" assigns writableScope [${node.writableScope!.join(", ")}] to read-only role "${role.id}". Assign a writable role (e.g. "worker") or remove writableScope.`,
        },
      };
    }
  }
  return null;
}
