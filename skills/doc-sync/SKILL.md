---
name: doc-sync
description: Align repository documentation with an accepted delivery, or propose evidence-backed changes to AGENTS.md, CLAUDE.md, and project structure for explicit user approval.
disable-model-invocation: true
---

# Doc Sync & Project Knowledge Governance

Follow the first-principles knowledge hierarchy:
1. **Reproducible scripts & config first** (`scripts/`, `.omp/plugin-overrides.json` `fastVerifyCommands` / `docSyncRules`) for any repeatable check or transformation.
2. **Two-layer single-source docs second** (`README.md`, `SPEC.md`/`docs/SPEC.md`, `docs/`): one canonical home per topic, current truth only; stay single-file when small, split into 2 layers (lean Layer-1 index + focused Layer-2 topic/domain docs, never 3+ layers) once oversized; separate conventions from verified facts.
3. **Lean `AGENTS.md` map third** (strict line budget, hard boundaries + trigger pointers only; delete any sentence that fails the No-Op Test).
4. **Do NOT auto-generate project `.omp/skills/**` by default.** Only propose a project `.omp/skills/**` entry when the user explicitly requests a recurring, non-scriptable interactive SOP and after checking for overlap (OMP's own `~/.omp/agent/managed-skills` is managed separately via `manage_skill` / `skill-distill`).

Keep unrelated working-tree changes outside the task. Never write unverified assumptions as project facts.

## Mode A · Post-Delivery Docs Sync

1. Start from the actual Git diff or `dag_apply(action="preview")` changed files and `文档同步提示` (`docDriftSummary`) highlights. Treat drift hints as leads to verify.
2. Read the relevant passages in `README.md` or `docs/**`. If the text already agrees with verified evidence, report that finding and finish.
3. Keep ordinary documentation edits scoped strictly to the affected docs; exclude unrelated source, tests, `AGENTS.md`, `CLAUDE.md`, `SPEC.md`, `docs/SPEC.md`, `docs/spec/**`, `.omp/agents/**`, `.omp/skills/**`, and `.omp/plugin-overrides.json` unless the user explicitly approves them.
4. Make the smallest factual edit. Verify changed examples and relative links, then report edited paths with supporting evidence.

## Mode B · Protected Governance & Spec Changes (`AGENTS.md`, `CLAUDE.md`, `SPEC.md`, `docs/SPEC.md`, `docs/spec/**`, `.omp/**`)

All protected paths forbid direct main-session edits and always require isolated `dag_run` verification + independent blind review:
- For `SPEC.md` / `docs/SPEC.md`: keep only human-aligned goals, non-goals, observable behavior & acceptance criteria, global invariants, status (`verified` vs `planned`), and brief decision changelog (no implementation `How` details; mark unconfirmed forks `[待确认]`, never bake open guesses into hard rules; split `>300`-line monoliths into a thin `SPEC.md` index + `docs/spec/<domain>.md`).
- For `AGENTS.md` / `CLAUDE.md`: add or revise a rule only when it applies across future tasks and is backed by verified paths, scripts, or command outputs; prune redundant rules first.
- **Delivery tier**: `.omp/skills/**`, `.omp/agents/**`, `.omp/flows/**`, `.omp/workflowz/**` and user-requested `AGENTS.md`/`CLAUDE.md`/`SPEC.md` edits (pass `authorizedProtectedPaths` in `dag_run`) auto-apply after blind review — explain every changed rule and default assumption at the start of your reply. Hard-approval configs (`.omp/plugin-overrides.json`, `.omp/model-instructions/**`, custom `requireApproval: true`, or rule-alias symlinks) and unrequested proposals pause at `ready_to_apply`: run `dag_apply(action="preview")`, explain the diff & reason plainly, and end your turn to wait for user confirmation before applying.

## Mode C · Controlled Project Bootstrap & Health Remediation

When initializing governance for a project or fixing `project_audit` findings (missing/bloated `AGENTS.md`, `doc_oversized` monolith docs, broken links, root doc sprawl, duplicate skills or project agents):
1. Inspect existing directory layout, scripts, docs, and `project_audit` findings read-only.
2. Ask at most 1 concise alignment question (with short options) if project boundaries, canonical doc folders, or verification commands are ambiguous.
3. Propose a minimal, evidence-backed plan covering: (a) repeatable scripts / optional `fastVerifyCommands` & `docSyncRules`, (b) single-source doc consolidation or dead-link fixes, and (c) a lean `AGENTS.md` routing map. Present unified diffs for every protected target and wait for explicit user approval before applying.

## Mode D · Repeated Error to Mechanical Check (`correct` / `no-prose` Loop)

When the same mistake recurs across tasks (mine recent commits, reverts, review notes, or workaround comments; any pattern seen `>= 2` times is a mistake class), or a prose rule in `AGENTS.md` / `docs/` can be mechanically enforced, convert it in strict red-then-green order:
1. **Classify & capture a failing counterexample first**: group repeated mistakes into classes and isolate a minimal reproducing input, test case, or sample violation.
2. **Eliminate at the highest enforceable level**: prefer (a) architecture/API/module boundary so the bad state cannot be written, then (b) types, then (c) lint/static check (`scripts/`) whose error message names the replacement, then (d) targeted behavior regression test or `.omp/plugin-overrides.json` `fastVerifyCommands`, and docs only last for irreducible judgment calls.
3. **Prove red-then-green (mandatory)**: run the new check against the counterexample and verify it **actually fails** (non-zero exit / flags the exact violation), then verify it passes on the fixed codebase. Never treat an untested always-green check as enforcement.
4. **Prune superseded prose & track enforcement**: only AFTER step 3 succeeds, propose removing or trimming the redundant prose reminder in `AGENTS.md` / docs (keeping any un-automated policy, risk, or judgment constraints, and noting what enforces each retained hard rule) and wait for explicit user approval on protected diffs.
