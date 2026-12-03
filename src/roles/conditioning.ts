import { canRoleDelegateTo, canRoleDispatch, isHostToolPermitted, isInternalRole, isRoleReadOnly } from "../core/policy.ts";
import { isVisionSpecialistRole } from "../core/settings.ts";
import type { EpistemicItem, FlowUserSteer, HandoffEnvelope, Mandate, RoleSpec } from "../core/types.ts";

const DEFAULT_MAX_EPISTEMIC_ITEMS = 50;
const EXTERNAL_PROBE_TOOLS = ["web_search", "search_web", "read", "web_fetch", "fetch", "bash"] as const;

export const sanitizeConditioningText = (text: string): string =>
  text.replace(/<\/?omp-enhance-conditioning\s*>/gi, (tag) => tag.replaceAll("<", "&lt;").replaceAll(">", "&gt;"));

const bullets = (title: string, values: readonly string[]): string[] =>
  [title, ...(values.length ? values.map((v) => `- ${sanitizeConditioningText(v)}`) : ["- (none)"])];

export function formatExternalLookupHint(role: RoleSpec, availableTools?: readonly string[]): string {
  const ro = isRoleReadOnly(role), disp = canRoleDispatch(role);
  const tools = new Set(
    availableTools !== undefined
      ? availableTools
      : EXTERNAL_PROBE_TOOLS.filter((t) => isHostToolPermitted(role, t, "stage", ro, disp)),
  );
  const search = ["web_search", "search_web"].filter((t) => tools.has(t));
  const fullText = [
    ...(tools.has("read") ? ["read(url)"] : []),
    ...["web_fetch", "fetch"].filter((t) => tools.has(t)),
    ...(tools.has("bash") ? ["bash(curl)"] : []),
  ];
  if (search.length === 0 && fullText.length === 0) {
    return "ExternalLookup: unavailable (restricted by role/project policy — do not invent external facts; disclose missing external access in openRisks/environmentGaps)";
  }
  return `ExternalLookup: search=[${search.join(", ") || "none"}]; full_text=[${fullText.join(", ") || "none"}]`;
}

export function formatRuntimeVisionHint(visionCapable: boolean | null | undefined, roleOrId?: RoleSpec | string): string | null {
  const isVis = typeof roleOrId === "string" ? roleOrId === "vision" : isVisionSpecialistRole(roleOrId);
  if (visionCapable === true) {
    return isVis
      ? "RuntimeVision: native-multimodal (current model sees images directly via read — inspect target images with read and report objective pixel/coordinate evidence)"
      : 'RuntimeVision: native-multimodal (current model sees images directly via read — inspect key plots/images with your own eyes; delegate to role "vision" only for large-batch screening or independent blind review)';
  }
  if (visionCapable === false) {
    return isVis
      ? 'RuntimeVision: text-only (WARNING: no multimodal @vision model is configured; current model CANNOT see image pixels — do NOT guess image contents and do NOT self-delegate; submit verdict="blocked" requesting an authenticated vision-capable model)'
      : 'RuntimeVision: text-only (current model CANNOT see image pixels — read strips images; you MUST delegate image inspection to role "vision" via enhance_handoff with toTarget="vision", delegateNow=true)';
  }
  return null;
}

export interface TrustedPeerRoleGroup { cwd: string; roles: readonly { id: string; name: string; description: string }[]; }
export interface RenderConditioningBlockInput {
  role: RoleSpec; mandate?: Mandate | null; epistemicItems?: readonly EpistemicItem[];
  upstreamHandoff?: HandoffEnvelope | null; upstreamHandoffs?: readonly HandoffEnvelope[];
  visionCapable?: boolean | null; availableTools?: readonly string[]; userSteers?: readonly FlowUserSteer[];
  availableRoles?: readonly RoleSpec[]; enabledPacks?: readonly string[]; trustedPeerRoles?: readonly TrustedPeerRoleGroup[];
  activeWorkloads?: readonly string[]; downstreamObligations?: readonly string[]; maxEpistemicItems?: number;
  workPackageScope?: { brief: string; acceptance?: readonly string[] };
}

function partitionRolesByPacks(candidates: readonly RoleSpec[], enabledPacks: readonly string[]): { active: RoleSpec[]; packHint: string[] } {
  const enabledSet = new Set(enabledPacks.map((p) => p.trim().toLowerCase()).filter(Boolean));
  const active = candidates.filter((c) => !c.pack || enabledSet.has(c.pack.toLowerCase()));
  const optionalPacks = new Map<string, string[]>();
  for (const c of candidates) {
    if (c.pack && !enabledSet.has(c.pack.toLowerCase())) optionalPacks.set(c.pack, [...(optionalPacks.get(c.pack) ?? []), c.id]);
  }
  const packHint = optionalPacks.size > 0
    ? [`Optional specialized role packs (dispatchable on demand by role id, or enable via enabledPacks): ${[...optionalPacks.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([p, ids]) => (ids.length > 6 ? `${p} (${ids.length} roles: ${ids.slice(0, 4).join(", ")}, …)` : `${p} (${ids.join(", ")})`)).join(" · ")}`]
    : [];
  return { active, packHint };
}

export function renderConditioningBlock(input: RenderConditioningBlockInput): string {
  const { role, mandate = null, epistemicItems = [], upstreamHandoff = null, upstreamHandoffs, visionCapable, availableTools, userSteers = [], availableRoles = [], enabledPacks = [], trustedPeerRoles = [], activeWorkloads = [], downstreamObligations = [], maxEpistemicItems = DEFAULT_MAX_EPISTEMIC_ITEMS, workPackageScope } = input;
  const permissions = role.permissions, visionHint = formatRuntimeVisionHint(visionCapable, role);
  const externalLookupHint = formatExternalLookupHint(role, availableTools);
  const lines = [
    "<omp-enhance-conditioning>", `## Active Role: ${role.id}`, `Name: ${sanitizeConditioningText(role.name)}`, `Source: ${role.source}`,
    ...(role.model || role.thinking ? [`ModelPref: model=${role.model ?? "inherit"}; thinking=${role.thinking ?? "inherit"}`] : []),
    ...(visionHint ? [visionHint] : []), externalLookupHint, "Stance:", sanitizeConditioningText(role.stance.trim()),
    "Method:", ...role.method.map((step, index) => `${index + 1}. ${sanitizeConditioningText(step)}`),
    `Permissions: ${permissions.capabilities ? `capabilities=${permissions.capabilities.join(", ") || "(none)"}; ` : ""}tools=${permissions.tools?.join(", ") || (permissions.tools ? "(none)" : (permissions.capabilities ? "(by-capability)" : "(unrestricted)"))}${permissions.denyTools?.length ? `; deny=${permissions.denyTools.join(", ")}` : ""}; writable=${permissions.writable?.join(", ") || (permissions.writable ? "(none)" : "(unrestricted)")}; protected=${permissions.protected?.join(", ") || "(none)"}${permissions.dispatch ? "; dispatch=true" : ""}${permissions.mcp ? "; mcp=true" : ""}`,
    `Exit: require_tool_evidence=${role.exit.requireToolEvidence}`,
    "Research rule: Verify locally when workspace primary sources suffice (skip unnecessary web searches). When external standards/APIs/practices affect a decision and local evidence is missing, stale, or conflicting, read primary sources directly: one clear authoritative rule closes a factual question (stop researching once the authoritative primary text closes the question — avoid secondary specs or speculative detours unless a concrete conflict remains); compare multiple sources only for open design choices or conflicts. Search snippets, HTTP 200 status, or thin/truncated page reads (<1KB or TOC-only) are NOT full-text proof.",
    ...(!canRoleDispatch(role) ? [
      "Key-premise self-check: Before final handoff, re-read every premise justifying narrowing scope, skipping a feature/format, or rejecting an option; test one concrete counterexample against the primary source and verify exact entity/pair scope (never extrapolate a constraint written for pair A+B onto C+B, or promise external platform permanence without citing its retention policy). Cite full accessed URL + section in verifiedFacts[].evidenceRef (with impact=\"what changed/kept/pending\"); mark unverified assumptions basis=\"executor_inference\" and disclose in openRisks. When pausing with verdict=\"needs_input\", do NOT overwrite formal target deliverable paths with tentative multi-option notes before the user replies; once the user clarifies, call enhance_mandate(action=\"set\", acceptance=[...], constraints=[...]) if needed to replace any superseded exploratory stage-draft items.",
      "VerificationScope rule: Put ONLY unsatisfied mandate-required acceptance checks or missing prerequisites blocking required checks in verificationScope.unchecked / environmentGaps; put unrequested FYI notes in openRisks. Prompt/spec text is NEVER proof — verify actual measured outputs/files.",
    ] : []),
    ...(!canRoleDispatch(role) && !workPackageScope && !isVisionSpecialistRole(role) && mandate && mandate.acceptance.length === 0 && !(mandate.stageDraft?.baseRev === mandate.rev && mandate.stageDraft.acceptance.length > 0) ? ['Acceptance-Draft rule: Mandate acceptance is currently empty. Before your first file edit or render, call enhance_mandate(action="set", acceptance=[...], constraints=[...]) once to persist concrete, measurable stage-draft acceptance criteria (file paths, media/spec targets, visual/check gates) without modifying the user goal.'] : []),
    ...(role.exit.requiredChecks?.length ? bullets("Required checks (must run and pass before verdict=ready):", role.exit.requiredChecks) : []),
    ...bullets("Exit criteria:", role.exit.criteria),
  ];

  if (canRoleDispatch(role)) {
    const allSpecialists = availableRoles
      .filter((candidate) => !isInternalRole(candidate) && !canRoleDispatch(candidate) && candidate.id !== role.id)
      .sort((a, b) => a.id.localeCompare(b.id));
    const { active: specialists, packHint } = partitionRolesByPacks(allSpecialists, enabledPacks);
    lines.push(
      "",
      "## Available Specialists (Universal Primitives × Project Context/Skills)",
      "Note: Every dispatched specialist automatically inherits the target `cwd`'s `AGENTS.md`, project tools, and workspace skills.",
      ...(specialists.length > 0
        ? specialists.map((spec) => {
            const w = spec.permissions.writable
              ? spec.permissions.writable.join(", ") || "read-only"
              : "unrestricted";
            const t = spec.permissions.tools?.join(", ") || (spec.permissions.capabilities ? `caps:${spec.permissions.capabilities.join(",")}` : "unrestricted");
            const pTag = spec.pack ? ` [pack:${spec.pack}]` : "";
            return `- ${spec.id}${pTag} (${sanitizeConditioningText(spec.name)}): ${sanitizeConditioningText(spec.description)} [writable=${w}; tools=${t}]`;
          })
        : ["- (none)"]),
      ...packHint,
      "Composition patterns (domain-agnostic outer Flow):",
      "- worker (with wait=true for bounded single-stage tasks): fast single-executor short path for edits, scripts, creative drafts, data processing & self-verified direct delivery in 1 turn",
      "- worker → verifier (or → reviewer): independent empirical command verification & blind audit when independent proof adds clear value",
      "- planner or planner → reviewer: research blueprints, route comparisons, contracts & cross-project audits",
      "- vision: objective pixel/coordinate evidence from renders, keyframes, plots & layouts",
      "- DAG presets (fan_out_join / contract_parallel_verify / experiment_loop / interrogate / nodes): use for genuinely independent multi-module work, blind adversarial verification, or scorer-gated optimization; keep small/coupled tasks on a simple linear chain",
      "- Mid-flight scope changes: call enhance_flow(action=\"steer\", message=..., goal=..., constraints=[...], acceptance=[...], nonGoals=[...]) to atomically replace superseded constraints & steer active/downstream stages",
      "- Pending follow-ups: open pending_verification items are listed under Multi-Project Active Workloads below (and in enhance_flow status pendingFollowUps); match them automatically via verifyFromFlowId without asking the user for internal IDs",
      ...(trustedPeerRoles.length > 0
        ? [
            "",
            "## Trusted Peer Project Roles",
            "Note: Project-local specialists discovered in other trusted managed projects (specify their `cwd` when dispatching):",
            ...trustedPeerRoles.flatMap((group) => [
              `- Project ${sanitizeConditioningText(group.cwd)}:`,
              ...group.roles.map(
                (r) =>
                  `  - ${r.id} (${sanitizeConditioningText(r.name)}): ${sanitizeConditioningText(r.description)}`,
              ),
            ]),
          ]
        : []),
      "",
      "## Coordinator Safety Gate & Human-Language Surface",
      'Host Advisor Note: Pre-dispatch conversational confirmation with the user before calling enhance_flow(action="start") is a mandatory user-configured safety gate — do NOT skip confirmation unless the user already explicitly told you to execute immediately.',
      '- Do NOT make redundant enhance_mandate calls before enhance_flow(action="start", goal=...) — enhance_flow creates and binds the Flow mandate automatically.',
      '- When speaking to the user, ALWAYS use natural names/arrows (e.g. `worker → verifier` or `执行 → 核验`), and NEVER expose JSON brackets (`["worker", "verifier"]`), tool names (`enhance_flow`, `enhance_mandate`, `enhance_job`), or internal IDs (`flow-...`, `mandateId`) unless the user explicitly asks for technical IDs.',
      "",
      ...bullets("## Multi-Project Active Workloads", activeWorkloads),
    );
  } else {
    const consultableAll = availableRoles
      .filter((c) => !isInternalRole(c) && !canRoleDispatch(c) && c.id !== role.id && canRoleDelegateTo(role, c).allowed)
      .sort((a, b) => a.id.localeCompare(b.id));
    const { active: consultable, packHint: childPackHint } = partitionRolesByPacks(consultableAll, enabledPacks);
    if (consultable.length > 0 || childPackHint.length > 0) {
      lines.push(
        "",
        "## Consultable Specialists (via enhance_handoff delegateNow=true)",
        'Delegation modes: delegationMode="advisory" (default; quick single-turn consult — does NOT count as full independent sign-off) | delegationMode="work_package" (formal sub-DAG work package executing the target role\'s full workflow & exit gates).',
        ...(consultable.length > 0 ? consultable.map((c) => `- ${c.id}${c.pack ? ` [pack:${c.pack}]` : ""} (${sanitizeConditioningText(c.name)}): ${sanitizeConditioningText(c.description)}`) : ["- (none in active default catalog)"]),
        ...childPackHint,
      );
    }
    if (downstreamObligations.length > 0) {
      lines.push(
        "",
        "## Downstream Planned Verification (already scheduled in outer Flow — do NOT duplicate unless checking a distinct local gap)",
        ...downstreamObligations.map((d) => `- ${sanitizeConditioningText(d)}`),
      );
    }
  }

  if (workPackageScope) {
    lines.push(
      "",
      "## Work Package Scope (LOCAL assignment — your ONLY acceptance target; do NOT reject solely because parent-only final files such as handoff.md are not yet written)",
      `Brief: ${sanitizeConditioningText(workPackageScope.brief)}`,
      ...bullets("Local Acceptance:", workPackageScope.acceptance ?? []),
    );
  }

  lines.push(
    "",
    workPackageScope
      ? "## Parent Flow Context (read-only background handled by parent owner; honor constraints, do NOT enforce parent-only final files here)"
      : mandate && mandate.rev > 1
        ? `## Active Mandate (rev ${mandate.rev} — authoritative latest scope; supersedes earlier drafts)`
        : "## Original Mandate",
  );

  if (mandate) {
    const activeDraft = mandate.stageDraft?.baseRev === mandate.rev ? mandate.stageDraft : null;
    lines.push(
      ...(mandate.rev === 1 && mandate.userPrompt && mandate.userPrompt.trim() !== mandate.goal.trim()
        ? [`User Request (verbatim — fulfill ALL deliverables & exclusions stated here): ${sanitizeConditioningText(mandate.userPrompt)}`]
        : []),
      `Goal: ${sanitizeConditioningText(mandate.goal)}`,
      ...bullets("Constraints:", mandate.constraints),
      ...bullets("Acceptance:", mandate.acceptance),
      ...(activeDraft?.constraints.length ? bullets("Stage-Draft Constraints (additive):", activeDraft.constraints) : []),
      ...(activeDraft?.acceptance.length ? bullets("Stage-Draft Acceptance (additive):", activeDraft.acceptance) : []),
    );
  } else {
    lines.push("(none)");
  }

  lines.push("", "## Epistemic Board");
  const activeItems = epistemicItems.filter((item) => item.status !== "falsified" && item.status !== "deferred");
  const falsifiedItems = epistemicItems.filter((item) => item.status === "falsified");
  if (activeItems.length === 0 && falsifiedItems.length === 0) {
    lines.push("- (none)");
  } else {
    const omittedCount = maxEpistemicItems > 0 && activeItems.length > maxEpistemicItems ? activeItems.length - maxEpistemicItems : 0;
    const visibleItems = omittedCount > 0 ? activeItems.slice(-maxEpistemicItems) : activeItems;
    if (omittedCount > 0) lines.push(`- (... ${omittedCount} older item(s) omitted ...)`);
    for (const item of visibleItems) {
      const ev = item.evidenceRef ? ` (evidence: ${sanitizeConditioningText(item.evidenceRef)})` : "";
      const plan = item.verificationPlan ? ` (plan: ${sanitizeConditioningText(item.verificationPlan)})` : "";
      lines.push(`- [${item.kind}/${item.status}] ${sanitizeConditioningText(item.statement)}${ev}${plan}`);
    }
    if (falsifiedItems.length > 0) {
      const falsifiedCap = maxEpistemicItems > 0 ? Math.min(10, maxEpistemicItems) : 10;
      lines.push("Ruled-out / falsified paths (do NOT repeat without contradicting evidence):");
      for (const item of falsifiedItems.slice(-falsifiedCap)) {
        const ev = item.evidenceRef ? ` (evidence: ${sanitizeConditioningText(item.evidenceRef)})` : "";
        lines.push(`- [${item.kind}/falsified] ${sanitizeConditioningText(item.statement)}${ev}`);
      }
    }
  }

  const allUpstreams = upstreamHandoffs && upstreamHandoffs.length > 0
    ? upstreamHandoffs
    : (upstreamHandoff ? [upstreamHandoff] : []);
  lines.push("", allUpstreams.length > 1 ? "## Upstream Handoffs (fan-in branches)" : "## Upstream Handoff");
  if (allUpstreams.length > 0) {
    const renderSingleUpstream = (ho: HandoffEnvelope, prefix = ""): string[] => [
      `${prefix}fromRole: ${sanitizeConditioningText(ho.nodeId ? `${ho.fromRole} (node=${ho.nodeId})` : ho.fromRole)}`,
      `${prefix}verdict: ${ho.verdict}`,
      `${prefix}summary: ${sanitizeConditioningText(ho.summary)}`,
      ...bullets(`${prefix}artifacts:`, ho.artifacts.map((a) => `${a.path} [${a.role}] sha256=${a.sha256}`)),
      ...(ho.deletedFiles?.length ? bullets(`${prefix}deletedFiles:`, ho.deletedFiles) : []),
      ...bullets(`${prefix}upstreamClaimedFacts (evidenceRef existence checked; claim content is self-reported — inspect source before trusting completeness):`, ho.verifiedFacts.map((f) => `${f.basis === "executor_inference" ? "[executor_inference] " : ""}${f.claim} (evidence: ${f.evidenceRef}${f.impact ? `; impact: ${f.impact}` : ""})`)),
      ...(ho.externalSources?.length ? bullets(`${prefix}externalSources (host-observed; re-open URL to audit primary text):`, ho.externalSources.map((s) => `${s.url}${s.canonicalUrl ? ` -> ${s.canonicalUrl}` : ""} [${s.kind}, accessed=${s.accessedAt}${s.bodyChars !== undefined ? `, ${s.bodyChars} chars` : ""}${s.shownLineStart !== undefined && s.shownLineEnd !== undefined ? `, lines=${s.shownLineStart}-${s.shownLineEnd}${s.totalLines ? `/${s.totalLines}` : ""}` : ""}${s.truncated ? ", TRUNCATED" : ""}${s.thinContent ? ", THIN_CONTENT" : ""}] (call=${s.toolCallId})`)) : []),
      ...bullets(`${prefix}openRisks:`, ho.openRisks),
      ...(ho.verificationScope ? [
        ...bullets(`${prefix}verificationScope.checked:`, ho.verificationScope.checked),
        ...(ho.verificationScope.unchecked?.length ? bullets(`${prefix}verificationScope.unchecked:`, ho.verificationScope.unchecked) : []),
        ...(ho.verificationScope.environmentGaps?.length ? bullets(`${prefix}verificationScope.environmentGaps:`, ho.verificationScope.environmentGaps) : []),
      ] : []),
      ...(ho.reworkCategory ? [`${prefix}reworkCategory: ${ho.reworkCategory}`] : []),
      ...(ho.questionsForUser?.length ? bullets(`${prefix}questionsForUser:`, ho.questionsForUser) : []),
      `${prefix}feedbackForUpstream: ${ho.feedbackForUpstream ? sanitizeConditioningText(ho.feedbackForUpstream) : "(none)"}`,
    ];
    if (allUpstreams.length === 1) lines.push(...renderSingleUpstream(allUpstreams[0]!));
    else allUpstreams.forEach((ho, idx) => lines.push(`### Branch ${idx + 1}: ${sanitizeConditioningText(ho.nodeId ?? ho.fromRole)}`, ...renderSingleUpstream(ho)));
  } else lines.push("(none)");
  const relevantSteers = userSteers.filter((s) => !s.targetRole || s.targetRole === role.id);
  if (relevantSteers.length > 0) {
    lines.push("", "## User Interjections", ...relevantSteers.map((s) => `- ${s.targetRole ? `[@${s.targetRole}] ` : ""}${sanitizeConditioningText(s.text)}`));
  }
  lines.push("</omp-enhance-conditioning>");
  return lines.join("\n");
}
