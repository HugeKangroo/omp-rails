---
name: doc-sync
description: Align repository documentation with an accepted delivery, or propose evidence-backed changes to AGENTS.md, CLAUDE.md, and project structure for explicit user approval.
disable-model-invocation: true
---

# Doc Sync & Project Knowledge Governance

Follow the first-principles knowledge hierarchy:
1. **Reproducible scripts & config first** (`scripts/`, `.omp/plugin-overrides.json` `fastVerifyCommands` / `docSyncRules`) for any repeatable check or transformation.
2. **Single-source docs second** (`docs/`), one canonical home per topic; separate design conventions from verified facts.
3. **Lean `AGENTS.md` map third** (strict line budget, hard boundaries + trigger pointers only; delete any sentence that fails the No-Op Test).
4. **Do NOT auto-generate Skills by default.** Only propose a `.omp/skills/**` entry when the user explicitly requests a recurring, non-scriptable interactive SOP and after checking for overlap.

Keep unrelated working-tree changes outside the task. Never write unverified assumptions as project facts.

## Mode A · Post-Delivery Docs Sync

1. Start from the actual Git diff or `dag_apply(action="preview")` changed files and `文档同步提示` (`docDriftSummary`) highlights. Treat drift hints as leads to verify.
2. Read the relevant passages in `README.md` or `docs/**`. If the text already agrees with verified evidence, report that finding and finish.
3. Keep ordinary documentation edits scoped strictly to the affected docs; exclude unrelated source, tests, `AGENTS.md`, `CLAUDE.md`, `.omp/agents/**`, `.omp/skills/**`, and `.omp/plugin-overrides.json` unless the user explicitly approves them.
4. Make the smallest factual edit. Verify changed examples and relative links, then report edited paths with supporting evidence.

## Mode B · Protected Governance Proposal (`AGENTS.md`, `CLAUDE.md`, `.omp/agents/**`, `.omp/skills/**`, `.omp/plugin-overrides.json`)

Use proposal-only review for every `AGENTS.md`, `CLAUDE.md`, `.omp/agents/**`, `.omp/skills/**`, and `.omp/plugin-overrides.json`.
- Propose an instruction only when it applies across future tasks and is backed by a verified file path, script, or command output.
- Revise, merge, or prune existing instructions first; keep one-off findings in the task report.
- Present the smallest unified diff via `dag_apply(action="preview")` or in chat with concrete evidence. Wait for explicit user approval before applying.

## Mode C · Controlled Project Bootstrap & Health Remediation

When initializing governance for a project or fixing `project_audit` findings (missing/bloated `AGENTS.md`, broken links, root doc sprawl, duplicate skills or project agents):
1. Inspect existing directory layout, scripts, docs, and `project_audit` findings read-only.
2. Ask at most 1 concise alignment question (with short options) if project boundaries, canonical doc folders, or verification commands are ambiguous.
3. Propose a minimal, evidence-backed plan covering: (a) repeatable scripts / optional `fastVerifyCommands` & `docSyncRules`, (b) single-source doc consolidation or dead-link fixes, and (c) a lean `AGENTS.md` routing map. Present unified diffs for every protected target and wait for explicit user approval before applying.

## Mode D · Repeated Error to Mechanical Check (`no-prose` Loop)

When the same mistake recurs across tasks, or a prose rule in `AGENTS.md` / `docs/` can be mechanically enforced, convert it in strict red-then-green order:
1. **Capture a failing counterexample first**: isolate a minimal reproducing input, test case, or sample violation that exhibits the mistake.
2. **Build the smallest enforceable check**: prefer module/API/type boundaries, lint or static checks (`scripts/`), targeted regression tests, or `.omp/plugin-overrides.json` `fastVerifyCommands` over adding more prose.
3. **Prove red-then-green (mandatory)**: run the new check against the counterexample and verify it **actually fails** (non-zero exit / flags the exact violation), then verify it passes on the fixed codebase. Never treat an untested always-green check as enforcement.
4. **Prune superseded prose last**: only AFTER step 3 succeeds, propose removing or trimming the redundant prose reminder in `AGENTS.md` / docs (keeping any un-automated policy, risk, or judgment constraints) and wait for explicit user approval on protected diffs.
