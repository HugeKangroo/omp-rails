---
name: reframe
description: Stress-test a problem statement before building — surface hidden assumptions, invert the framing, and test whether the real bottleneck sits upstream.
disable-model-invocation: true
---

# Reframe (Problem Stress-Test)

Explicit opt-in pre-design challenge. Stay **100% read-only** — do NOT edit files or dispatch write steps via `dag_run` until the user selects a framing.

## Protocol

1. **Restate the Problem & Constraints**: Compress the user's request into one crisp problem sentence plus the assumed constraints.
2. **Surface Load-Bearing Assumptions (3–5)**: Inspect local repo/context first so you only list real unstated premises. Mark which assumption, if false, collapses the proposed approach.
3. **Propose 2–3 Distinct Framings**:
   - **Direct framing**: Solve as stated (and note its real cost/risk).
   - **Inversion / Subtraction framing**: What happens if we remove, simplify, or avoid building a new layer?
   - **Upstream / Root-Cause framing**: Is this symptom caused by a smaller contract/data/invariant fix upstream?
4. **Recommend One Framing + Discriminating Probe & Pivot Rule**: Name the single highest-uncertainty risk, design the cheapest probe that separates competing routes with concrete evidence, and state the explicit pivot criterion (when to switch routes instead of sinking rounds patching a structurally failing route).
