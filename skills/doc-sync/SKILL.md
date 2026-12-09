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

1. Start from the accepted Git diff or delivered/deleted artifacts for the specific Flow and revision (`enhance_flow_status`, or `enhance_mandate(action="read_transcript")` inside a specialist stage). Treat `docDrift` as a lead to verify.
2. Read the relevant passages in `README.md` or `docs/**`. If the text already agrees with verified evidence, report that finding and finish.
3. When dispatching a specialist, limit `writableScope` to the exact ordinary document paths and retain inherited protected paths. Exclude source, tests, root and nested `AGENTS.md` / `CLAUDE.md`, `.omp/skills/**`, and paths matching `approvalRequiredDocs`.
4. Make the smallest factual edit. Verify changed examples and relative links, then report edited paths with supporting evidence.

## Mode B · Protected Governance Proposal (`AGENTS.md`, `CLAUDE.md`, `.omp/skills/**`)

Use proposal-only review for every `AGENTS.md`, `CLAUDE.md` (including copies under `docs/`), `.omp/skills/**`, and `approvalRequiredDocs` (`requireApproval: true`).
- Propose an instruction only when it applies across future tasks and is backed by a verified file path, script, or command output.
- Revise, merge, or prune existing instructions first; keep one-off findings in the task report.
- Present the smallest unified diff in chat with file path, intended scope, and concrete evidence. Wait for explicit user approval before writing or dispatching a writer.

## Mode C · Controlled Project Bootstrap & Health Remediation

When initializing governance for a project or fixing `/coord audit` findings (missing/bloated `AGENTS.md`, broken links, root doc sprawl, duplicate skills):
1. Inspect existing directory layout, scripts, docs, and `/coord audit` findings read-only.
2. Ask at most 1 concise alignment question (with short options) if project boundaries, canonical doc folders, or verification commands are ambiguous.
3. Propose a minimal, evidence-backed plan covering: (a) repeatable scripts / optional `fastVerifyCommands` & `docSyncRules`, (b) single-source doc consolidation or dead-link fixes, and (c) a lean `AGENTS.md` routing map. Present unified diffs for every protected target and wait for explicit user approval before applying.
