import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { EXEC_RANK, EXT_RANK, FS_RANK, intersectCapabilityGrants, modeToCapabilityGrant, parseCapabilityGrantOverride, resolveEffectiveStepGrant } from "./capability-grant.ts";
import { buildDagSteps, collectAncestorIds, parseWhenCondition, stepNeedsIsolation } from "./dag-graph.ts";
import { asRecord, cleanStringList, isSafeExistingFile, normalizeRelPath, parseNamedFrontmatter, parseWorkflowzList, parseYamlFrontmatter, readSortedDirEntries, resolveSafeTargetRealpath, safeLstat } from "./paths.ts";
import { errText, type CapabilityGrantOverride, type DeliveryPolicy, type StepInput, type StepState } from "./types.ts";
const WORKFLOW_EXTS = new Set([".js", ".mjs", ".ts", ".py"]);
const SAFE_FLOW_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/, STR_LIST = { elements: { type: "string" } } as const;
export const REPLAN_OUTPUT_SCHEMA = {
  properties: { summary: { type: "string" } },
  optionalProperties: {
    steps: {
      elements: {
        properties: { id: { type: "string" }, title: { type: "string" }, goal: { type: "string" } },
        optionalProperties: {
          kind: { enum: ["step", "replan"] }, mode: { enum: ["read", "check", "action", "write"] }, grant: {}, output: {},
          when: { properties: { step: { type: "string" } }, optionalProperties: { path: { type: "string" }, equals: {}, notEquals: {}, in: { elements: {} }, exists: { type: "boolean" } } },
          dependsOn: STR_LIST, acceptance: STR_LIST, verify: STR_LIST, workflowz: STR_LIST, workflows: STR_LIST,
          agent: { type: "string" }, instructions: { type: "string" }, retryable: { type: "boolean" },
        },
      },
    },
  },
} as const;
const asStr = (raw: unknown): string | undefined => typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
function normalizeSingleDynamicStep(raw: unknown, cwd: string, idx: number, defaultDepId?: string): StepInput {
  const rec = asRecord(raw);
  if (!rec) throw new Error(`Flow node [${idx}] must be an object.`);
  const id = asStr(rec.id) ?? "", title = asStr(rec.title) ?? id;
  const goal = asStr(rec.goal) ?? asStr(rec.title) ?? (id ? `Execute step ${id}` : "");
  const grant = parseCapabilityGrantOverride(rec.grant, cwd);
  const when = rec.when !== undefined ? parseWhenCondition(rec.when) : undefined;
  const deps = cleanStringList(rec.dependsOn), workflowz = parseWorkflowzList(rec.workflowz, rec.workflows);
  const dependsOn = deps ?? (defaultDepId && !when?.step ? [defaultDepId] : undefined);
  return { ...(rec as unknown as StepInput), id, title, goal, grant, when, dependsOn, workflowz, workflows: workflowz };
}
export function normalizeDynamicStepInputs(rawNodes: readonly unknown[], cwd: string, defaultDepId?: string): StepInput[] {
  return rawNodes.map((n, i) => normalizeSingleDynamicStep(n, cwd, i, defaultDepId));
}
export interface ParsedFlowTemplate {
  name: string; description: string; grant?: CapabilityGrantOverride; acceptance?: string[]; verify?: string[];
  deliveryPolicy?: DeliveryPolicy; nodes: StepInput[]; rawNodes: Record<string, unknown>[]; body: string;
}
export function parseFlowMarkdown(text: string, cwd: string): ParsedFlowTemplate {
  const parsed = parseYamlFrontmatter(text);
  if (!parsed) throw new Error("Flow file is missing YAML frontmatter (--- ... ---).");
  const { frontmatter: fm, body } = parsed;
  const name = asStr(fm.name), description = asStr(fm.description);
  if (!name || !description) throw new Error("Flow frontmatter must include non-empty name and description.");
  const rawList = Array.isArray(fm.nodes) ? fm.nodes : (Array.isArray(fm.steps) ? fm.steps : []);
  if (!rawList.length) throw new Error("Flow frontmatter must define at least 1 node under nodes/steps.");
  const nodes = normalizeDynamicStepInputs(rawList, cwd);
  buildDagSteps(nodes);
  const dp = fm.deliveryPolicy === "select" || fm.deliveryPolicy === "merge" ? fm.deliveryPolicy : undefined;
  return {
    name, description, grant: parseCapabilityGrantOverride(fm.grant, cwd), body,
    acceptance: cleanStringList(fm.acceptance), verify: cleanStringList(fm.verify), ...(dp ? { deliveryPolicy: dp } : {}),
    nodes, rawNodes: rawList.map((n) => asRecord(n)).filter((n): n is Record<string, unknown> => n !== null),
  };
}
export function listProjectFlowSummaries(cwd: string, isProjectTrusted: boolean): Array<{ name: string; description: string }> {
  if (!isProjectTrusted) return [];
  const dir = path.join(cwd, ".omp", "flows"), out: Array<{ name: string; description: string }> = [];
  for (const e of readSortedDirEntries(dir)) {
    if (out.length >= 12 || !e.isFile() || e.isSymbolicLink() || !e.name.toLowerCase().endsWith(".md")) continue;
    const fm = parseNamedFrontmatter(readFileSync(path.join(dir, e.name), "utf8"));
    if (fm) out.push(fm);
  }
  return out;
}
function readSafeOmpMarkdown(cwd: string, dir: "agents" | "flows", clean: string): string | null {
  const abs = path.join(cwd, ".omp", dir, `${clean}.md`);
  return resolveSafeTargetRealpath(cwd, abs).escapesWorkspace || safeLstat(abs)?.isSymbolicLink() || !existsSync(abs) ? null : readFileSync(abs, "utf8");
}
export function parseAgentFrontmatterGrant(text: string, cwd: string): { grant?: CapabilityGrantOverride; workflowz?: string[] } | null {
  try {
    const fm = parseYamlFrontmatter(text)?.frontmatter;
    if (!fm) return null;
    const grant = parseCapabilityGrantOverride(fm.grant, cwd);
    const workflowz = parseWorkflowzList(fm.workflowz, fm.workflows);
    return { ...(grant ? { grant } : {}), ...(workflowz?.length ? { workflowz } : {}) };
  } catch (err) { void err; return null; }
}
export function readProjectAgentFrontmatter(cwd: string, agentName: string | undefined, isProjectTrusted: boolean): { grant?: CapabilityGrantOverride; workflowz?: string[] } | null {
  const clean = agentName?.trim().replace(/\.md$/i, "");
  const text = clean && isProjectTrusted && SAFE_FLOW_NAME_RE.test(clean) ? readSafeOmpMarkdown(cwd, "agents", clean) : null;
  return text ? parseAgentFrontmatterGrant(text, cwd) : null;
}
export function agentRequestsIsolation(cwd: string, agentName: string | undefined, isProjectTrusted: boolean): boolean {
  const meta = readProjectAgentFrontmatter(cwd, agentName, isProjectTrusted);
  return Boolean(meta && stepNeedsIsolation({ mode: "read", grant: meta.grant, workflowz: meta.workflowz }));
}
export function resolveStepGrantWithProjectAgent(input: {
  pi?: any; cwd: string; isProjectTrusted: boolean;
  step: Pick<StepState, "mode" | "retryable" | "grant" | "workflowz" | "workflows" | "agent">;
  runGrant?: CapabilityGrantOverride; immutablePaths?: readonly string[];
}) {
  const meta = readProjectAgentFrontmatter(input.cwd, input.step.agent, input.isProjectTrusted);
  return resolveEffectiveStepGrant({ ...input, agentGrant: meta?.grant, hasWorkflowz: Boolean(meta?.workflowz?.length), isolatedWorkspace: true });
}
export function loadProjectFlowTemplate(cwd: string, flowName: string, isProjectTrusted: boolean): ParsedFlowTemplate {
  const clean = flowName.trim().replace(/\.md$/i, "");
  if (!isProjectTrusted) throw new Error(`当前项目未受信任，已拒绝加载项目自定义流程 .omp/flows/${clean}.md。`);
  if (!SAFE_FLOW_NAME_RE.test(clean)) throw new Error(`无效的流程名 "${flowName}"。`);
  const text = readSafeOmpMarkdown(cwd, "flows", clean);
  if (!text) throw new Error(`未找到或无法安全加载项目流程 ${normalizeRelPath(path.join(".omp", "flows", `${clean}.md`))}。`);
  return parseFlowMarkdown(text, cwd);
}
type AuditPush = (severity: "error" | "warn" | "info", code: any, relPath: string, message: string, suggestion?: string) => void;
const mutuallyExclusiveWhen = (a: StepState, b: StepState): boolean => Boolean(
  a.when && b.when && a.when.step === b.when.step && (a.when.path ?? "") === (b.when.path ?? "")
  && Object.hasOwn(a.when, "equals") && Object.hasOwn(b.when, "equals")
  && JSON.stringify(a.when.equals) !== JSON.stringify(b.when.equals),
);
function checkFlowCeilingAndOverlaps(rel: string, flow: ParsedFlowTemplate, push: AuditPush): void {
  const built = buildDagSteps(flow.nodes), byId = new Map(built.map((s) => [s.id, s]));
  const fg = flow.grant;
  for (const node of flow.nodes) {
    const ng = node.grant ?? (node.mode ? modeToCapabilityGrant(node.mode) : undefined);
    if (!ng || !fg) continue;
    const over = (fg.fs && ng.fs && FS_RANK[ng.fs] > FS_RANK[fg.fs])
      || (fg.exec && ng.exec && EXEC_RANK[ng.exec] > EXEC_RANK[fg.exec])
      || (fg.external && ng.external && EXT_RANK[ng.external] > EXT_RANK[fg.external]);
    if (over) push("warn", "flow_grant_exceeds_ceiling", rel, `Node "${node.id}" requests grant exceeding top-level flow ceiling.`, "Align node grant within the flow grant ceiling.");
  }
  const writes = built.filter((s) => s.mode === "write");
  for (let i = 0; i < writes.length; i += 1) {
    const a = writes[i]!, ancA = collectAncestorIds(a.dependsOn, byId);
    for (let j = i + 1; j < writes.length; j += 1) {
      const b = writes[j]!, ancB = collectAncestorIds(b.dependsOn, byId);
      if (ancA.has(b.id) || ancB.has(a.id) || mutuallyExclusiveWhen(a, b)) continue;
      const wpA = a.grant?.writablePaths, wpB = b.grant?.writablePaths;
      const overlap = wpA === undefined || wpB === undefined
        || (intersectCapabilityGrants({ ...modeToCapabilityGrant("write"), writablePaths: wpA }, { writablePaths: wpB }).writablePaths ?? []).length > 0;
      if (overlap) push("warn", "flow_parallel_write_overlap", rel, `Parallel write nodes "${a.id}" and "${b.id}" may overlap write scope.`, "Assign disjoint writablePaths or add dependsOn.");
    }
  }
}
function checkWorkflowRefs(cwd: string, rel: string, workflows: readonly string[] | undefined, push: AuditPush): void {
  for (const wf of workflows ?? []) {
    if (!isSafeExistingFile(cwd, wf)) {
      push("error", "workflow_missing", rel, `Referenced workflow script "${wf}" is missing or escapes workspace.`, "Create the script or fix the path.");
    }
  }
}
export function checkAgentWorkflowRefs(cwd: string, rel: string, text: string, push: AuditPush): void {
  checkWorkflowRefs(cwd, rel, parseAgentFrontmatterGrant(text, cwd)?.workflowz, push);
}
export function auditProjectFlowsAndWorkflows(cwd: string, push: AuditPush): { checkedFlows: number; checkedWorkflows: number } {
  let checkedFlows = 0, checkedWorkflows = 0;
  for (const sub of ["workflowz", "workflows"]) {
    const wfDir = path.join(cwd, ".omp", sub);
    for (const e of readSortedDirEntries(wfDir)) {
      const file = path.join(wfDir, e.name);
      if (!e.isFile() || e.isSymbolicLink() || !WORKFLOW_EXTS.has(path.extname(e.name).toLowerCase())) continue;
      checkedWorkflows += 1;
      const lines = readFileSync(file, "utf8").split(/\r?\n/).length, rel = normalizeRelPath(path.relative(cwd, file));
      if (lines > 400) push("warn", "workflow_oversized", rel, `Workflowz script ${rel} has ${lines} lines (limit 400).`, "Split oversized workflowz scripts.");
    }
  }
  const flowsDir = path.join(cwd, ".omp", "flows");
  for (const e of readSortedDirEntries(flowsDir)) {
    if (!e.isFile() || e.isSymbolicLink() || !e.name.toLowerCase().endsWith(".md")) continue;
    const file = path.join(flowsDir, e.name), rel = normalizeRelPath(path.relative(cwd, file));
    checkedFlows += 1;
    const text = readFileSync(file, "utf8"), lines = text.split(/\r?\n/).length;
    if (lines > 250) push("warn", "flow_oversized", rel, `Flow template ${rel} has ${lines} lines (limit 250).`, "Keep flow templates concise.");
    try {
      const parsed = parseFlowMarkdown(text, cwd);
      checkFlowCeilingAndOverlaps(rel, parsed, push);
      for (const n of parsed.nodes) checkWorkflowRefs(cwd, rel, n.workflowz ?? n.workflows, push);
    } catch (err) {
      push("error", "flow_invalid_schema", rel, `Invalid flow template ${rel}: ${errText(err)}`);
    }
  }
  return { checkedFlows, checkedWorkflows };
}
