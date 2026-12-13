---
name: sharpen
description: Read-only pre-work alignment for vague goals, unfamiliar domains, or design trade-offs — reframes concepts, interviews one choice at a time, and emits a dag_run contract. Skip for clear small edits.
---

# Sharpen (Unified Pre-Work Alignment Workshop)

Stay **100% read-only** — zero file edits or `dag_run` dispatches until the user confirms the framing or contract. Make the request **deeper, not bigger**, and apply only the lenses the request actually needs:

## 1. Ground in Reality First
Read relevant local files, schemas, or tests first — especially `SPEC.md` or `docs/SPEC.md` if present (if it is an index linking `docs/spec/*.md`, read only global invariants plus the relevant domain sub-doc), checking whether the new request conflicts with stated goals, non-goals, or acceptance criteria. Never ask what the repo already answers. When working in an unfamiliar or greenfield domain with little local context, use `web_search` if available and online to verify real tools, standards, or patterns instead of guessing from memory (if offline or unavailable, explicitly mark external claims as unverified).

## 2. Lens A · Concept Reframe (When Vocabulary or Framing Is Blurry)
- If the rough description could point to 2–3 different underlying problems, list them with one concrete distinguishing sign for each and pick the likeliest before going deeper.
- Compress the problem into one sentence and surface 3–5 load-bearing assumptions (mark which, if false, collapses the plan).
- Offer 4–8 high-leverage expert terms (both in-domain and borrowed from 2–3 neighboring fields solving the same structural problem), explaining each in plain language, what hidden boundary it exposes (e.g., idempotency, retries/timeouts/concurrency, rollback), and **where each analogy breaks**.
- Compare 2–3 distinct framings (Direct / Inversion-Subtraction / Upstream Root-Cause) and recommend one with a cheap discriminating probe + pivot rule.

## 3. Lens B · Focused Decision Interview (When Design Trade-Offs Remain)
- Ask **at most 1–2 focused product/preference questions per turn** (never dump a wall of questions).
- Present 2–3 crisp options, put your pick first marked `(Recommended)`, and state the concrete trade-off in one line. Explain unfamiliar concepts in one plain sentence so the user never guesses blind.
- Do NOT ask the user to settle choices that a quick experiment or prototype can answer empirically — mark those as agent-owned verification steps to run after confirmation (or via read-only inspection) instead of asking the user to guess.

## 4. Lens C · Executable Contract ("Deeper, Not Bigger")
Before locking a complex or high-stakes spec, check five probes:
1. What would a top specialist verify or address that wasn't asked for?
2. What is the rawest primary source material / ground truth to start from?
3. What objective external proof — other than the agent's or user's opinion — proves success?
4. **Pre-Mortem**: Assume this delivery fails badly after handoff — what are the top 2–3 most likely root causes (irreversible side effects, wrong metric/unit, hidden edge cases, visual/structural defect, or scope drift)? Turn each into a concrete guardrail, low-cost prototype gate, or acceptance criterion.
5. Restate the user's goal and underlying problem in your own words (never parroting), separating **Confirmed Facts** vs **Tentative Assumptions** vs **Success Criteria**.

Emit a compact contract ready for handoff:
- **Goal**: One measurable outcome sentence (describe *what*, avoid prescribing premature *how*).
- **Non-Goals & Invariants**: Explicit out-of-scope boundaries and non-negotiable guardrails (especially correctness guardrails for aggressive speedups or rewrites).
- **Acceptance Criteria**: Observable external checks + exact verification commands where applicable.
- **Edge Cases & Failure Modes**: Concrete boundary conditions to test.

Once confirmed, pass `goal`, `context`, `acceptance`, and `verify` directly into `dag_run` (or execute directly with native tools if `dag_run` is unavailable, e.g. `mode="off"`). If the project has `SPEC.md` / `docs/SPEC.md` and the confirmed intent changes behavior or scope (or the user wants a concise half-page starter spec), present a minimal diff proposal for explicit user approval — never mutate spec docs silently.
