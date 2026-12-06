import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { detectDocDrift, loadProjectDocSyncRules } from "../../src/core/doc-drift.ts";
import { snapshotSinglePathSync } from "../../src/core/fs.ts";
import type { ArtifactRecord, FlowRunResult, HandoffEnvelope } from "../../src/core/types.ts";
import { listBundledSkills } from "../../src/omp/commands.ts";
import { enrichAuthoritativeFlowPayload } from "../../src/omp/flow-delivery.ts";
import { formatFlowEventReport } from "../../src/omp/hub-helpers.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function project() {
  const cwd = mkdtempSync(path.join(tmpdir(), "phase70-docs-"));
  cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

function write(cwd: string, rel: string, content = "example\n") {
  const file = path.join(cwd, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function configure(cwd: string, rules: unknown) {
  write(cwd, ".omp/plugin-overrides.json", JSON.stringify({ settings: { "omp-enhance": { docSyncRules: rules } } }));
}

test("default hints use existing doc targets, normalize contract paths and stay silent on synchronized or internal changes", () => {
  const cwd = project();
  const detect = (...changedFiles: string[]) => detectDocDrift({ cwd, changedFiles });
  expect(detect("package.json")).toBeNull();
  write(cwd, "README.md");
  expect(detect("package.json")?.suggestedDocs).toEqual(["README.md"]);
  write(cwd, "docs/usage.md");
  const hint = detect("package.json", "./roles/worker.yml", "roles\\worker.yml", "src/compute.ts");
  expect(hint?.triggers.slice().sort()).toEqual(["package.json", "roles/worker.yml"]);
  expect(hint?.suggestedDocs.slice().sort()).toEqual(["README.md", "docs/"]);
  expect(hint?.approvalRequiredDocs).toEqual([]);
  expect(detect("package.json", "docs/team/AGENTS.md")?.suggestedDocs).toContain("README.md");
  expect(detect("package.json", "docs/team/agents.md")?.suggestedDocs).toContain("README.md");
  expect(detect("package.json", "docs/Claude.md")?.suggestedDocs).toContain("README.md");
  expect(detect("agents.md", "sub/Claude.md")).toBeNull();
  for (const contract of ["skills/demo/SKILL.md", "bin/demo", "src/schema.ts", "src/commands.ts", "cli.ts"]) {
    expect(detect(contract)?.triggers).toEqual([contract]);
  }
  for (const changes of [[], ["package.json", "README.md"], ["roles/a.yml", "docs/usage.md"], ["src/math.ts"],
    ["test/schema.ts", "src/command.test.ts", "src/cli.spec.ts"], ["README.md", "docs/cli.ts", "AGENTS.md"]]) {
    expect(detect(...changes)).toBeNull();
  }
});

test("trusted parent overrides validate each rule, isolate untrusted projects and mute only synchronized rules", () => {
  const cwd = project(), child = path.join(cwd, "app");
  mkdirSync(path.join(cwd, ".git"));
  mkdirSync(child);
  const routes = { when: ["src/routes/**"], docs: ["docs/routes.md"], label: "Routes" };
  const policy = { when: ["src/routes/**"], docs: ["policy/notes.md"], requireApproval: true };
  const invalid = [
    { when: [], docs: ["docs/a.md"] }, { when: ["src/**"], docs: [" "] }, { when: ["../**"], docs: ["notes.md"] },
    { when: ["src/**"], docs: ["/tmp/rules.md"] }, { when: ["src/**"], docs: ["docs/../../outside/**"] },
    { when: ["C:\\repo\\*"], docs: ["notes.md"] }, { when: ["src/**"], docs: [42] },
  ];
  configure(cwd, [routes, ...invalid, policy]);
  const warnings: string[] = [];
  const loaded = loadProjectDocSyncRules(child, true, (msg) => warnings.push(msg));
  expect(loaded).toHaveLength(2);
  expect(warnings).toHaveLength(invalid.length);
  const detect = (changedFiles: string[], isProjectTrusted = true) => detectDocDrift({ cwd: child, changedFiles, isProjectTrusted });
  const changed = ["src/routes/new.ts"];
  expect(detect(changed)?.suggestedDocs).toEqual(["docs/routes.md"]);
  expect(detect([...changed, "docs/routes.md"])?.approvalRequiredDocs).toEqual(["policy/notes.md"]);
  expect(detect([...changed, "docs/routes.md"])?.suggestedDocs).toEqual([]);
  expect(detect([...changed, "docs/routes.md", "policy/notes.md"])).toBeNull();
  write(child, "README.md");
  expect(detect(["package.json"])).toBeNull();
  expect(detect(changed, false)).toBeNull();
  configure(child, [{ when: [], docs: ["invalid.md"] }]);
  expect(detect(changed)?.suggestedDocs).toEqual(["docs/routes.md"]);
  configure(child, [{ when: ["src/routes/**"], docs: ["docs/child.md"] }]);
  expect(detect(changed)?.suggestedDocs).toEqual(["docs/child.md"]);
  configure(child, []);
  expect(loadProjectDocSyncRules(child, true)).toEqual([]);
  expect(detect(changed)).toBeNull();
  expect(detect(["package.json"])).toBeNull();
  expect(detect(["package.json"], false)?.suggestedDocs).toEqual(["README.md"]);
  write(cwd, ".omp/plugin-overrides.json", "{");
  const untrustedWarnings: string[] = [];
  expect(loadProjectDocSyncRules(child, false, (msg) => untrustedWarnings.push(msg))).toBeUndefined();
  expect(untrustedWarnings).toEqual([]);
});

test("instruction targets and explicitly approved targets stay separate from ordinary docs", () => {
  const cwd = project();
  const when = ["interfaces/**"];
  const instructions = ["AGENTS.md", "**/AGENTS.md", "CLAUDE.md", "packages/*/CLAUDE.md"];
  const rules = [
    { when, docs: ["README.md", ...instructions] },
    { when, docs: ["docs/release.md"], requireApproval: true },
  ];
  const changedFiles = ["interfaces/api.ts"];
  const hint = detectDocDrift({ cwd, changedFiles, rules });
  expect(hint?.approvalRequiredDocs.slice().sort()).toEqual([...instructions, "docs/release.md"].sort());
  expect(hint?.suggestedDocs).toEqual(["README.md"]);
  expect(hint?.summary).toBeTruthy();
  const synced = detectDocDrift({ cwd, changedFiles: [...changedFiles, "packages/ui/CLAUDE.md"], rules });
  expect(synced?.suggestedDocs).toEqual([]);
  expect(synced?.approvalRequiredDocs).toEqual(["docs/release.md"]);
  const overlap = detectDocDrift({ cwd, changedFiles, rules: [
    { when, docs: ["docs/*.md", "docs/guide.md"] }, { when, docs: ["docs/guide.md"], requireApproval: true },
  ] });
  expect(overlap?.approvalRequiredDocs.slice().sort()).toEqual(["docs/*.md", "docs/guide.md"]);
  expect(overlap?.suggestedDocs).toEqual([]);
});

function reportingFixture(isTrusted = true) {
  const cwd = project(), flowId = "flow-doc-sync";
  const hub = createWorkspaceHub({ cwd }, {
    globalRolesDir: path.join(cwd, "global-roles"), pluginLockPath: path.join(cwd, "plugin-lock.json"),
  });
  cleanup.push(() => hub.disposeAll());
  const ctx = { cwd, isProjectTrusted: () => isTrusted, sessionManager: { getSessionId: () => "docs-test" } };
  const ws = hub.getWorkspace(ctx);
  const originCtx = { ...ctx, cwd: project(), isProjectTrusted: () => !isTrusted };
  const originWs = hub.getWorkspace(originCtx);
  const mandate = ws.store.upsertMandate({ goal: "Deliver a change", flowId });
  const artifact = (rel: string, role: ArtifactRecord["role"] = "changed"): ArtifactRecord => {
    write(cwd, rel);
    return { path: rel, role, ...snapshotSinglePathSync(path.join(cwd, rel))! };
  };
  function reports(status: FlowRunResult["status"], artifacts: ArtifactRecord[], deletedFiles: string[] = [], earlierWrites: ArtifactRecord[] = []) {
    const finalEnvelope: HandoffEnvelope = {
      id: "handoff-docs", mandateId: mandate.id, mandateRev: mandate.rev, parentHandoffId: null, fromRole: "worker",
      toTarget: "user", verdict: "ready", summary: "Change delivered", artifacts, deletedFiles, verifiedFacts: [],
      openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: new Date().toISOString(),
    };
    const steps = earlierWrites.length ? [{ stepIndex: 0, roleId: "worker", round: 1,
      envelope: { ...finalEnvelope, id: "earlier-handoff", artifacts: earlierWrites, deletedFiles: [] } }] : [];
    const result: FlowRunResult = { status, steps, finalEnvelope };
    const payload = enrichAuthoritativeFlowPayload(ws, result, { flowId, mandateId: mandate.id });
    const report = formatFlowEventReport({ targetWs: ws, originWs, ctx: originCtx, flowId, mandate, roleChain: ["worker"], result });
    return { payload, hints: report.split("\n").filter(line => line.includes("Doc sync hint")) };
  }
  return { cwd, artifact, reports };
}

test("completed payload and event report agree on verified changes and deletions, with silence for other statuses", () => {
  const { cwd, artifact, reports } = reportingFixture();
  const readme = artifact("README.md"), manifest = artifact("package.json"), internal = artifact("src/math.ts");
  function silent(status: FlowRunResult["status"], artifacts: ArtifactRecord[], deletedFiles?: string[]) {
    const { payload, hints } = reports(status, artifacts, deletedFiles);
    expect(Object.hasOwn(payload, "docDrift")).toBe(false);
    expect(hints).toEqual([]);
  }
  const changed = reports("completed", [manifest]);
  expect(changed.payload.docDrift).toMatchObject({ triggers: ["package.json"], suggestedDocs: ["README.md"], approvalRequiredDocs: [] });
  expect(changed.hints).toHaveLength(1);
  expect(changed.hints[0]).toContain("/coord skill doc-sync");
  expect(changed.hints[0]).toContain((changed.payload.docDrift as { summary: string }).summary);
  silent("failed", [manifest]);
  silent("waiting_input", [manifest]);
  silent("completed", []);
  silent("completed", [internal]);
  silent("completed", [manifest, readme]);
  silent("completed", [{ ...manifest, role: "inspected" }]);
  const verified = reports("completed", [{ ...manifest, role: "inspected" }], [], [manifest]);
  expect(verified.payload.docDrift).toEqual(changed.payload.docDrift);
  expect(verified.hints).toEqual(changed.hints);
  const synced = reports("completed", [manifest], [], [readme]);
  expect(Object.hasOwn(synced.payload, "docDrift")).toBe(false);
  expect(synced.hints).toEqual([]);
  write(cwd, manifest.path, "later edit");
  silent("completed", [manifest]);
  silent("completed", [], [manifest.path]);
  unlinkSync(path.join(cwd, manifest.path));
  const deleted = reports("completed", [], [manifest.path]);
  expect(deleted.payload.docDrift).toMatchObject({ triggers: ["package.json"] });
  expect(deleted.hints).toHaveLength(1);
});

test("both delivery surfaces use the target workspace trust for project-only rules and honor explicit disable", () => {
  for (const trusted of [true, false]) {
    const { cwd, artifact, reports } = reportingFixture(trusted);
    configure(cwd, [{ when: ["src/math.ts"], docs: ["AGENTS.md"] }]);
    const { payload, hints } = reports("completed", [artifact("src/math.ts")]);
    if (trusted) {
      expect(payload.docDrift).toMatchObject({ approvalRequiredDocs: ["AGENTS.md"], suggestedDocs: [] });
      expect(hints).toHaveLength(1);
    } else {
      expect(Object.hasOwn(payload, "docDrift")).toBe(false);
      expect(hints).toEqual([]);
    }
    write(cwd, "README.md");
    configure(cwd, []);
    const disabled = reports("completed", [artifact("package.json")]);
    if (trusted) {
      expect(Object.hasOwn(disabled.payload, "docDrift")).toBe(false);
      expect(disabled.hints).toEqual([]);
    } else {
      expect(disabled.payload.docDrift).toMatchObject({ suggestedDocs: ["README.md"] });
      expect(disabled.hints).toHaveLength(1);
    }
  }
});

test("doc-sync is discoverable as an explicitly invoked skill", () => {
  const skill = listBundledSkills().find(entry => entry.name === "doc-sync");
  expect(skill?.disableModelInvocation).toBe(true);
  expect(skill?.body).toContain("writableScope");
  expect(skill?.body).toContain("AGENTS.md");
});
