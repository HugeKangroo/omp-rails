---
name: interrogate
description: Skeptical read-only verification for diffs, blast-radius safety checks, and git-history 'why' archaeology — proves safety facts or defects empirically and drops speculative claims.
---

# Interrogate (Empirical Audit, Blast-Radius Proof & History Archaeology)

Stay **strictly read-only** (zero code edits). Pick the mode matching the user's question:

## Mode A · Adversarial Diff / Module Audit
1. **Lock Intent & Contract**: Identify the target diff, module, or workflow and its expected behavior.
2. **Parallel Read-Only Inspection**: For multi-file or high-risk diffs, dispatch `dag_run` with 2–3 parallel read-only steps (`mode="read"`, distinct adversarial `instructions`) feeding one synthesis step (`mode="read"`).
   - Inspect real code (`file:line`), never speculate.
   - For retry, timeout, or concurrent flows, enumerate states/invariants first and search for concrete state-transition counterexamples.
   - Drop every speculative claim not backed by source code or an executed read-only verification command.

## Mode B · Blast-Radius Safety Proof (5-Level Evidence Ladder)
Listing callers grep already finds is not enough. Find the **1–2 load-bearing facts** the change's safety depends on (and look where grep stops: wire JSON, DB columns, library internals, teardown/microtask order, feature flags, downstream consumers). Push each safety fact as far down this ladder as is cheap, and state explicitly where it stopped:
1. **Asserted** — worthless on its own.
2. **Line-cited** — concrete `file:line` in repo or dependency source.
3. **Traced unreachable** — step-by-step path proof why the failure cannot trigger.
4. **Script-proven** — ran a small script/test calling the real code that fails loud if wrong.
5. **Reproduced live** — verified in the actual running application or command.

## Mode C · Git-History "Why" Archaeology
When asked *why* code or a threshold exists: answer from **the record** (`git log`, commit messages, PR/ADR/docs), not by guessing intent from code alone. Quote or summarize what authors recorded, label your own inferences explicitly, and state what the record does not answer.

## Delivery Format
- **Target & Intent**: One-line summary.
- **Load-Bearing Safety Fact(s)** (Mode B): Stated with exact evidence level (`1–5`) and output proof, or marked `UNPROVEN`.
- **Verified Findings**: Severity, `file:line`, and concrete trace, history citation, or repro command + observed vs expected output.
- **Cleared & Dropped**: What was checked and cleared, plus count/reason of unverified claims dropped.
