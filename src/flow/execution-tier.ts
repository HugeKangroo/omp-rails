import path from "node:path";
import { isWorkPackageNodeSpec, type FlowGraphSpec } from "../core/graph-types.ts";
import type { Mandate, RoleSpec } from "../core/types.ts";

export type TaskExecutionTier = "light" | "strict";
export type DispatchTierHint = "light_eligible" | "strict";

export const HIGH_RISK_PATH_RE = /(?:^|\/)(?:auth|security|crypto|billing|payment|migration|schema|policy|sandbox|permissions)\b/i;
export const PLAIN_DOC_EXT_RE = /\.(?:md|markdown|txt|rst|adoc)$/i;
export const CONTRACT_DOC_BASENAME_RE = /^(?:AGENTS|CLAUDE|SKILL|REPORT)\.md$/i;

export function isHighRiskPath(relPath: string): boolean {
  return HIGH_RISK_PATH_RE.test(relPath.replaceAll("\\", "/"));
}

export function isContractDocPath(relPath: string): boolean {
  return CONTRACT_DOC_BASENAME_RE.test(path.posix.basename(relPath.replaceAll("\\", "/")));
}

export function isPlainProseDocPath(relPath: string): boolean {
  const norm = relPath.replaceAll("\\", "/");
  return PLAIN_DOC_EXT_RE.test(norm) && !isContractDocPath(norm) && !isHighRiskPath(norm);
}

export function hasStrictRoleExit(role: RoleSpec): boolean {
  return Boolean(
    role.exit.requireAlgoDeliverables
    || role.exit.requireTestExecution
    || role.exit.requireCommandVerification
    || (role.exit.expectedCoverage?.length ?? 0) > 0
    || (role.exit.evidenceContracts?.length ?? 0) > 0
    || (role.exit.checkAssertions?.length ?? 0) > 0,
  );
}

export function hasMandateVerificationContract(mandate?: Pick<Mandate, "expectedCoverage" | "evidenceContracts" | "checkAssertions"> | null): boolean {
  return Boolean(
    mandate && (
      (mandate.expectedCoverage?.length ?? 0) > 0
      || (mandate.evidenceContracts?.length ?? 0) > 0
      || (mandate.checkAssertions?.length ?? 0) > 0
    ),
  );
}

export interface TaskTierClassification {
  tier: TaskExecutionTier;
  reasons: string[];
}

export function classifyTaskExecutionTier(input: {
  role: RoleSpec;
  changedPaths: readonly string[];
  isMultiRoleOrGraph?: boolean;
  hasExplicitVerificationContract?: boolean;
  hasPriorRetry?: boolean;
}): TaskTierClassification {
  const reasons: string[] = [];
  if (input.isMultiRoleOrGraph) reasons.push("multi_node_graph");
  if (hasStrictRoleExit(input.role)) reasons.push("strict_role_exit");
  if (input.hasExplicitVerificationContract) reasons.push("explicit_verification_contract");
  if (input.hasPriorRetry) reasons.push("prior_retry");
  for (const rel of input.changedPaths) {
    if (isHighRiskPath(rel)) {
      if (!reasons.includes("high_risk_path")) reasons.push("high_risk_path");
    } else if (isContractDocPath(rel)) {
      if (!reasons.includes("contract_doc")) reasons.push("contract_doc");
    } else if (!isPlainProseDocPath(rel)) {
      if (!reasons.includes("non_prose_artifact")) reasons.push("non_prose_artifact");
    }
  }
  if (reasons.length > 0) return { tier: "strict", reasons };
  return { tier: "light", reasons: ["plain_prose_or_readonly_solo"] };
}

export function classifyDispatchTierHint(input: {
  spec: FlowGraphSpec;
  roles: readonly RoleSpec[];
  hasExplicitVerificationContract?: boolean;
}): DispatchTierHint {
  const topLevelNodes = input.spec.nodes.filter((n) => !isWorkPackageNodeSpec(n));
  if (topLevelNodes.length > 1) return "strict";
  if (input.spec.policies.soloBlindCritiqueMode === "always") return "strict";
  if (input.hasExplicitVerificationContract) return "strict";
  if (input.roles.some(hasStrictRoleExit)) return "strict";
  return "light_eligible";
}
