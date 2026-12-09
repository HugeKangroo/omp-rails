import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { compileRoleAuthority } from "../../src/core/authority.ts";
import { isHostToolPermitted } from "../../src/core/capabilities.ts";
import { classifyDocumentTargets } from "../../src/core/doc-approval.ts";
import { findBoundaryViolations, snapshotWorkspace } from "../../src/core/fs.ts";
import {
  auditProjectKnowledge,
  formatKnowledgeAuditReport,
  invalidateKnowledgeAuditCache,
  summarizeKnowledgeMaintenanceHint,
} from "../../src/core/knowledge-audit.ts";
import { TurnTracker } from "../../src/core/policy.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import install from "../../src/entry.ts";
import { listBundledSkills } from "../../src/omp/commands.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { formatFlowEventReport } from "../../src/omp/hub-helpers.ts";
import { classifyPolicyAuthorization } from "../../src/omp/session-delegation.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const STATE_MUTATE_TOOLS = ["manage_skill", "learn", "memory_edit", "retain", "context_notes", "new_context"] as const;

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function loadRoles(cwd: string) {
  return discoverRoles({ cwd, builtinRolesDir: BUILTIN_ROLES_DIR, globalRolesDir: path.join(cwd, "__no_global") });
}

describe("Phase 92: Batch B — Defensive Skill Governance & Zero-Cost Project Knowledge Audit", () => {
  test("B1: background stages strip state_mutate tools by default while preserving foreground and explicit opt-in", () => {
    const cwd = makeTempDir("phase92-b1-");
    try {
      const roles = loadRoles(cwd);
      const worker = roles.get("worker")!;
      const hostTools = ["read", "write", "edit", "bash", ...STATE_MUTATE_TOOLS];

      // Background stage worker NEVER inherits global state_mutate tools (manage_skill/learn/memory_edit/retain).
      const compiled = compileRoleAuthority(worker, hostTools, "stage");
      for (const tool of STATE_MUTATE_TOOLS) {
        expect(compiled.allowedTools).not.toContain(tool);
        expect(isHostToolPermitted(worker, tool, "stage", false, false)).toBe(false);
      }
      expect(compiled.allowedTools).toContain("read");
      expect(compiled.allowedTools).toContain("write");
      expect(compiled.allowedTools).toContain("bash");

      // Runtime call check also denies manage_skill in stage mode for unrestricted worker.
      const tracker = new TurnTracker();
      const decision = tracker.checkToolCallAllowed(cwd, worker, { toolName: "manage_skill", input: { action: "create" } }, roles, "stage");
      expect(decision.block).toBe(true);

      // Control 1: foreground mode does not block an unrestricted custom foreground role.
      expect(isHostToolPermitted(worker, "manage_skill", "foreground", false, false)).toBe(true);

      // Control 2: explicit role YAML opt-in to a specific tool or state_mutate capability is respected.
      const explicitToolRole = { ...worker, permissions: { ...worker.permissions, tools: ["read", "context_notes"] } };
      expect(isHostToolPermitted(explicitToolRole, "context_notes", "stage", false, false)).toBe(true);
      expect(isHostToolPermitted(explicitToolRole, "manage_skill", "stage", false, false)).toBe(false);

      const explicitCapRole = { ...worker, permissions: { ...worker.permissions, capabilities: ["fs_read", "state_mutate"] as any } };
      expect(isHostToolPermitted(explicitCapRole, "manage_skill", "stage", false, false)).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("B2: .omp/skills/** requires human approval in doc-approval, policy write checks, breakpoint auth, and post-turn audit", () => {
    const cwd = makeTempDir("phase92-b2-");
    const store = new EnhanceStore(path.join(cwd, "state.sqlite"));
    try {
      mkdirSync(path.join(cwd, ".omp", "skills", "existing"), { recursive: true });
      mkdirSync(path.join(cwd, "docs"), { recursive: true });
      writeFileSync(path.join(cwd, ".omp", "skills", "existing", "SKILL.md"), "---\nname: existing\ndescription: test\n---\nbody\n");
      symlinkSync("../.omp/skills/existing/SKILL.md", path.join(cwd, "docs", "linked-skill.md"));

      // 1. doc-approval classifies direct .omp/skills paths AND symlinks to .omp/skills as approvalRequiredDocs
      const classified = classifyDocumentTargets(cwd, new Map([
        ["docs/guide.md", false],
        [".omp/skills/existing/SKILL.md", false],
        [".omp/skills/**", false],
        ["docs/linked-skill.md", false],
      ]));
      expect(classified.suggestedDocs).toEqual(["docs/guide.md"]);
      expect(classified.approvalRequiredDocs).toContain(".omp/skills/existing/SKILL.md");
      expect(classified.approvalRequiredDocs).toContain(".omp/skills/**");
      expect(classified.approvalRequiredDocs).toContain("docs/linked-skill.md");

      // 2. Stage write to .omp/skills/** is blocked and routed to human Breakpoint Authorization (protected_path)
      const roles = loadRoles(cwd);
      const worker = roles.get("worker")!;
      const tracker = new TurnTracker();
      const targetRel = ".omp/skills/sneaky/SKILL.md";
      const blocked = tracker.checkToolCallAllowed(cwd, worker, { toolName: "write", input: { path: targetRel, content: "x" } }, roles, "stage");
      expect(blocked.block).toBe(true);
      expect(blocked.reason).toContain("project skills require explicit user approval");

      const authPause = classifyPolicyAuthorization({
        cur: {
          stepCtx: { cwd, store, role: worker, flowId: "flw-1", nodeId: "n-worker", mandate: store.upsertMandate({ goal: "task" }), epistemicItems: [], upstreamHandoff: null, toTarget: "user", conditioningPrompt: "", taskPrompt: "" },
          childTracker: tracker, baselineSnap: null, baselineConfigSnap: null, stageId: "s1", turnStartMessageIndex: 0,
          stageStartedJobIds: new Set(), submittedEnvelope: null, boundaryViolations: [], touchActivity: () => {},
          activeConsultation: null, consultations: [], visionCapable: null,
        },
        toolName: "write",
        toolInput: { path: targetRel, content: "x" },
        reason: blocked.reason!,
      });
      expect(authPause).not.toBeNull();
      expect(authPause!.category).toBe("protected_path");
      expect(authPause!.targetPaths).toEqual([targetRel]);

      // 3. After explicit human grant, ONLY that concrete skill path is permitted
      const grantedWorker = { ...worker, permissions: { ...worker.permissions, grantedPaths: [targetRel] } };
      expect(tracker.checkToolCallAllowed(cwd, grantedWorker, { toolName: "write", input: { path: targetRel, content: "x" } }, roles, "stage").block).toBe(false);
      expect(tracker.checkToolCallAllowed(cwd, grantedWorker, { toolName: "write", input: { path: ".omp/skills/other/SKILL.md", content: "x" } }, roles, "stage").block).toBe(true);

      // 4. Post-turn findBoundaryViolations catches rogue bash writes to .omp/skills/** even for unrestricted worker
      const before = snapshotWorkspace(cwd);
      mkdirSync(path.join(cwd, ".omp", "skills", "rogue"), { recursive: true });
      writeFileSync(path.join(cwd, ".omp", "skills", "rogue", "SKILL.md"), "rogue\n");
      const after = snapshotWorkspace(cwd);
      expect(findBoundaryViolations({ cwd, before, after, permissions: worker.permissions })).toEqual([".omp/skills/rogue/SKILL.md"]);
      expect(findBoundaryViolations({
        cwd, before, after, permissions: { ...worker.permissions, grantedPaths: [".omp/skills/rogue/SKILL.md"] },
      })).toEqual([]);
    } finally {
      store.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("B3: auditProjectKnowledge detects missing/bloated AGENTS.md, broken links, root sprawl, and overlapping skills with zero false positives on clean projects", () => {
    const cleanDir = makeTempDir("phase92-clean-");
    const messyDir = makeTempDir("phase92-messy-");
    try {
      // Clean project: lean AGENTS.md, valid link, fenced code example link ignored
      mkdirSync(path.join(cleanDir, "docs"), { recursive: true });
      writeFileSync(path.join(cleanDir, "docs", "guide.md"), "# Guide\nAll good.\n");
      writeFileSync(
        path.join(cleanDir, "AGENTS.md"),
        [
          "# Project Guide",
          "See [Guide](docs/guide.md) and [External](https://example.com/ok).",
          "```md",
          "Example only: [Fake](does/not/exist.md)",
          "```",
          "Inline code `[AlsoFake](nope.md)` is ignored.",
        ].join("\n"),
      );
      const cleanReport = auditProjectKnowledge(cleanDir);
      expect(cleanReport.findings).toEqual([]);
      expect(formatKnowledgeAuditReport(cleanReport)).toContain("✓ 未发现");

      // Messy project: bloated AGENTS.md, broken link, workspace-escaping link, 4 extra root .md files,
      // plus .omp/skills with missing frontmatter, oversized body, and near-duplicate skills.
      mkdirSync(path.join(messyDir, "docs"), { recursive: true });
      writeFileSync(path.join(messyDir, "AGENTS.md"), [
        "# Bloated",
        "Bad link: [Missing](docs/missing.md) and [Escape](../outside.md)",
        ...Array.from({ length: 195 }, (_, i) => `- rule ${i}`),
      ].join("\n"));
      for (const f of ["notes1.md", "notes2.md", "scratch.md", "plan-old.md"]) {
        writeFileSync(path.join(messyDir, f), `# ${f}\n`);
      }
      mkdirSync(path.join(messyDir, ".omp", "skills", "bad-fm"), { recursive: true });
      writeFileSync(path.join(messyDir, ".omp", "skills", "bad-fm", "SKILL.md"), "# No frontmatter\njust prose\n");
      mkdirSync(path.join(messyDir, ".omp", "skills", "vps-route-a"), { recursive: true });
      writeFileSync(
        path.join(messyDir, ".omp", "skills", "vps-route-a", "SKILL.md"),
        ["---", "name: vps-route-audit", "description: Audit VPS network routes latency and DNS leak diagnostics", "---", ...Array.from({ length: 360 }, (_, i) => `line ${i}`)].join("\n"),
      );
      mkdirSync(path.join(messyDir, ".omp", "skills", "vps-route-b"), { recursive: true });
      writeFileSync(
        path.join(messyDir, ".omp", "skills", "vps-route-b", "SKILL.md"),
        ["---", "name: vps-route-check", "description: Audit VPS network routes latency and DNS leak checks", "---", "short body"].join("\n"),
      );

      const messyReport = auditProjectKnowledge(messyDir, {
        compareSkills: [{ name: "vps-route-audit", description: "Audit VPS network routes latency and DNS leak diagnostics", source: "global" }],
      });
      const codes = messyReport.findings.map((f) => f.code);
      expect(codes).toContain("agents_md_bloated");
      expect(codes).toContain("broken_doc_link");
      expect(codes).toContain("root_doc_sprawl");
      expect(codes).toContain("skill_missing_frontmatter");
      expect(codes).toContain("skill_oversized");
      expect(codes).toContain("duplicate_skill_overlap");
      expect(messyReport.findings.filter((f) => f.code === "broken_doc_link")).toHaveLength(2);

      // Missing AGENTS.md info check
      const emptyDir = makeTempDir("phase92-empty-");
      try {
        const emptyReport = auditProjectKnowledge(emptyDir);
        expect(emptyReport.findings.map((f) => f.code)).toEqual(["missing_agents_md"]);
      } finally {
        rmSync(emptyDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(cleanDir, { recursive: true, force: true });
      rmSync(messyDir, { recursive: true, force: true });
    }
  });

  test("B3 & B4: /coord audit runs read-only without breaking /coord completions, and doc-sync enforces scripts-and-docs-first rules", async () => {
    const cwd = makeTempDir("phase92-cmd-");
    try {
      const commands = new Map<string, any>();
      const sent: string[] = [];
      const pi: any = {
        cwd,
        registerCommand: (name: string, def: any) => commands.set(name, def),
        registerTool: () => {},
        registerShortcut: () => {},
        on: () => {},
        getAllTools: () => [{ name: "read" }],
        sendMessage: (msg: any) => sent.push(String(msg?.content ?? "")),
      };
      install(pi, { globalRolesDir: path.join(cwd, "g-roles"), builtinRolesDir: BUILTIN_ROLES_DIR, pluginLockPath: path.join(cwd, "no-lock.json") });
      const coord = commands.get("coord")!;
      expect(coord.getArgumentCompletions("").map((c: any) => c.value)).toEqual(["on", "off", "status", "toggle"]);
      expect(coord.getArgumentCompletions("au").map((c: any) => c.value)).toEqual(["audit"]);

      await coord.handler("audit", { cwd, hasUI: false });
      expect(sent.at(-1)).toContain("项目知识库只读体检");
      expect(sent.at(-1)).toContain("missing_agents_md");

      const docSync = listBundledSkills().find((s) => s.name === "doc-sync")!;
      expect(docSync.disableModelInvocation).toBe(true);
      expect(docSync.body).toContain("Do NOT auto-generate Skills by default");
      expect(docSync.body).toContain(".omp/skills/**");
      expect(docSync.body).toContain("/coord audit");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("B5: proactive maintenance stays silent on early evolving projects without AGENTS.md and injects once-per-session notice only on real rot", async () => {
    const earlyDir = makeTempDir("phase92-early-");
    const rotDir = makeTempDir("phase92-rot-");
    try {
      // Early evolving project (no AGENTS.md, only 1 README.md): zero nagging upfront OR on delivery.
      writeFileSync(path.join(earlyDir, "README.md"), "# WIP Idea\nStill evolving.\n");
      expect(summarizeKnowledgeMaintenanceHint(auditProjectKnowledge(earlyDir), { includeMissingAgents: false })).toBeNull();
      expect(summarizeKnowledgeMaintenanceHint(auditProjectKnowledge(earlyDir), { includeMissingAgents: true })).toBeNull();

      // Project with a real broken link in AGENTS.md: coordinator receives ONE-TIME notice inside single conditioning block.
      writeFileSync(path.join(rotDir, "AGENTS.md"), "# Guide\nSee [Broken](docs/gone.md).\n");
      invalidateKnowledgeAuditCache(rotDir);
      const handlers = new Map<string, Array<(...args: any[]) => any>>();
      const commands = new Map<string, any>();
      const pi: any = {
        cwd: rotDir,
        registerCommand: (name: string, def: any) => commands.set(name, def),
        registerTool: () => {},
        registerShortcut: () => {},
        on: (ev: string, fn: any) => { const list = handlers.get(ev) ?? []; list.push(fn); handlers.set(ev, list); },
        getAllTools: () => [{ name: "read" }, { name: "ask" }],
        sendMessage: () => {},
      };
      install(pi, { globalRolesDir: path.join(rotDir, "g-roles"), builtinRolesDir: BUILTIN_ROLES_DIR, pluginLockPath: path.join(rotDir, "no-lock.json") });
      const ctx = { cwd: rotDir, hasUI: false, sessionManager: { getSessionId: () => "s-maint-1" } };

      // 1) With defaultRole=off, zero injection (native OMP untouched).
      const beforeStart = handlers.get("before_agent_start")![0]!;
      expect(await beforeStart({ systemPrompt: "base" }, ctx)).toBeUndefined();

      const asText = (sp: unknown) => (Array.isArray(sp) ? sp.join("\n") : String(sp ?? ""));
      // 2) Turn on coordinator: first turn injects one-time ProjectKnowledgeMaintenance inside the single conditioning block.
      await commands.get("coord")!.handler("on", ctx);
      const turn1 = await beforeStart({ systemPrompt: "base" }, ctx);
      const turn1Text = asText(turn1.systemPrompt);
      expect(turn1Text).toContain("ProjectKnowledgeMaintenance (one-time notice):");
      expect(turn1Text).toContain("broken_doc_link(1)");
      expect((turn1Text.match(/<omp-enhance-conditioning>/g) ?? []).length).toBe(1);

      // 3) Second turn with unchanged findings injects NO duplicate maintenance notice.
      const turn2 = await beforeStart({ systemPrompt: "base" }, ctx);
      expect(asText(turn2.systemPrompt)).not.toContain("ProjectKnowledgeMaintenance (one-time notice):");

      // 4) Completed delivery report automatically appends proactive maintenance hint on real rot, and stays silent on clean project.
      const hub = createWorkspaceHub(pi, { builtinRolesDir: BUILTIN_ROLES_DIR });
      try {
        const ws = hub.getWorkspace(rotDir);
        const mandate = ws.store.upsertMandate({ goal: "Ship feature", flowId: "flw-maint" });
        const now = new Date().toISOString();
        const report = formatFlowEventReport({
          targetWs: ws, originWs: ws, ctx, flowId: "flw-maint", mandate, roleChain: ["worker"],
          result: { status: "completed", finalEnvelope: { id: "h1", mandateId: mandate.id, mandateRev: 1, parentHandoffId: null, fromRole: "worker", toTarget: "user", verdict: "ready", summary: "Done", artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: now }, steps: [] } as any,
        }, { flowId: "flw-maint", mandateId: mandate.id, goal: mandate.goal, cwd: rotDir, roleChain: ["worker"], status: "completed", startedAt: now, endedAt: now, updatedAt: now, activeStageId: null, entries: [], stages: [] });
        expect(report).toContain("Project knowledge maintenance hint (non-blocking):");
        expect(report).toContain("broken_doc_link(1)");

        const cleanWs = hub.getWorkspace(earlyDir);
        const m2 = cleanWs.store.upsertMandate({ goal: "Explore idea", flowId: "flw-clean" });
        const cleanReport = formatFlowEventReport({
          targetWs: cleanWs, originWs: cleanWs, ctx: { ...ctx, cwd: earlyDir }, flowId: "flw-clean", mandate: m2, roleChain: ["worker"],
          result: { status: "completed", finalEnvelope: { id: "h2", mandateId: m2.id, mandateRev: 1, parentHandoffId: null, fromRole: "worker", toTarget: "user", verdict: "ready", summary: "Done", artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: now }, steps: [] } as any,
        }, { flowId: "flw-clean", mandateId: m2.id, goal: m2.goal, cwd: earlyDir, roleChain: ["worker"], status: "completed", startedAt: now, endedAt: now, updatedAt: now, activeStageId: null, entries: [], stages: [] });
        expect(cleanReport).not.toContain("Project knowledge maintenance hint");
      } finally {
        await hub.disposeAll();
      }
    } finally {
      rmSync(earlyDir, { recursive: true, force: true });
      rmSync(rotDir, { recursive: true, force: true });
    }
  });
});
