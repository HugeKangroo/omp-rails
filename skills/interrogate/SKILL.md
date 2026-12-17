---
name: interrogate
description: Read-only audit for diffs, change impact or regression safety proofs ("will changing X break callers/tests?"), git-history 'why' archaeology, and SPEC.md conflict or code-vs-spec drift checks.
---

# Interrogate (Empirical Audit, Blast-Radius Proof & History Archaeology)

Stay **strictly read-only** (zero code edits). Pick the mode matching the user's question:

## Mode A · Adversarial Diff / Module Audit
1. **Lock Intent & Contract**: Identify the target diff, module, or workflow and its expected behavior.
2. **Parallel Read-Only Inspection**: When `dag_run` is available for multi-file or high-risk diffs, dispatch 2–3 parallel read-only steps (`mode="read"`, distinct adversarial `instructions`) feeding one synthesis step (`mode="read"`); otherwise run read-only inspection directly in the main session.
   - `mode="read"` subagents are static-only (no `bash`) and cite concrete `file:line` traces; when isolated local commands, tests, or `git log` checks are needed without editing files, use `mode="check"` (use `mode="action"` only for browser, MCP, or remote external checks).
   - For retry, timeout, or concurrent flows, enumerate states/invariants first and search for concrete state-transition counterexamples.
   - Drop every speculative claim not backed by source code or an executed read-only verification command.

## Mode B · Blast-Radius Safety Proof (5-Level Evidence Ladder)
Listing callers grep already finds is not enough. Find the **1–2 load-bearing facts** the change's safety depends on (and look where grep stops: wire JSON, DB columns, library internals, teardown/microtask order, feature flags, downstream consumers). Push each safety fact as far down this ladder as available read-only tools allow, and state explicitly where it stopped:
1. **Asserted** — worthless on its own.
2. **Line-cited** — concrete `file:line` in repo or dependency source.
3. **Traced unreachable** — step-by-step path proof why the failure cannot trigger.
4. **Script-proven** — run a read-only script/test (directly when `bash` is available, or via a `dag_run` `mode="check"` step when main-session `bash` is disabled, e.g. `strict_coordinator`).
5. **Reproduced live** — verified in the actual running application or command.

## Mode C · Git-History "Why" Archaeology
When asked *why* code or a threshold exists: answer from **the record** (`git log` directly when `bash` is available, or via `mode="check"` in a Git repo, plus repo PR/ADR/docs), not by guessing intent from code alone. If neither is available, inspect docs/code only and explicitly state that Git history was not queried. Quote recorded rationale, label inferences explicitly, and state what the record does not answer.

## Mode D · Spec Self-Audit & Code↔Spec Drift Check
When asked to review `SPEC.md` / `docs/SPEC.md` (if indexed, read global invariants plus only the relevant `docs/spec/*.md` sub-docs) or check whether code matches it:
- **Spec Self-Audit**: Flag internal contradictions (between goals, non-goals, global invariants, and feature rules), vague adjectives lacking observable acceptance checks, missing failure/edge cases, bloated >300-line monoliths ready for 2-layer split (`docs/spec/<domain>.md`), or leaked implementation `How` details.
- **Code↔Spec Drift**: Compare implemented behavior against `SPEC.md` and list verified gaps (`spec requires X, code lacks X` or `code does Y, spec omits/forbids Y`) with `file:line` pointers — never edit the spec or code silently; let the user decide whether to fix code or update the spec.

## Delivery Format
- **Target & Intent**: One-line summary.
- **Load-Bearing Safety Fact(s)** (Mode B): Stated with exact evidence level (`1–5`) and output proof, or marked `UNPROVEN`.
- **Verified Findings**: Severity, `file:line`, and concrete trace, history citation, or repro command + observed vs expected output.
- **Cleared & Dropped**: What was checked and cleared, plus count/reason of unverified claims dropped.
