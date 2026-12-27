---
name: product-ui-ux
description: UI/UX & aesthetic design workflow across Web, desktop, mobile, TUI/CLI, and charts — translates taste into plain choices, locks 1-screen prototypes, enforces visual restraint & 5-state UX, and verifies renders.
---

# Product UI/UX & Aesthetic Design Workflow

Eliminate "gacha" UI guessing across **Web, Desktop, Mobile, CLI/TUI, and Charts/PDFs**. Replace vague style prompts with design translation, single-screen prototypes, measurable visual/UX floors, and real rendered visual checks.

## Stage 1 · Design Translation Before Pixels
1. **Inspect existing truth first**: check `SPEC.md`, `docs/design-spec.md`, theme tokens, and existing UI components. If a locked design spec already covers the change, follow it directly without re-interviewing.
2. **Never dump design jargon on the user** (never ask *"what color palette, grid, or design language?"*), and never jump straight into multi-screen UI coding when taste or UX flow is undecided.
3. **Ground unfamiliar verticals in mature prior art first**: when no locked design spec exists and the product domain or surface is unfamiliar, survey mature reference products and platform UX conventions/pitfalls first (via `task(agent="scout")` or `investigate` from the main session, or `web_search` inside a worker) before inventing layouts from memory.
4. **Deduce the usage posture first**: identify the 1 primary high-frequency user task (high-density daily workbench, quick 10s utility, single-thumb mobile flow, keyboard-first CLI/TUI, or analytical chart/report) and the **1** primary focal anchor per view.
5. **Offer 2–3 concrete product-archetype choices via `ask`** (put `(Recommended)` first with a concrete reason in plain language, referencing real product feel and why it fits this task). Use the archetype menu in `skill://product-ui-ux/references/aesthetics-and-ux-rubric.md` ([references/aesthetics-and-ux-rubric.md](references/aesthetics-and-ux-rubric.md)).

## Stage 2 · Single-Screen Visual Lock Before Full-Stack Fan-Out
- On new interfaces or major redesigns with no proven visual baseline, **build ONLY 1 core screen/view first**.
- When 2–3 distinct layout/aesthetic directions are genuinely plausible, run `dag_run(template="swarm_explore", branchMode="write", deliveryPolicy="select")` to produce competing 1-screen prototypes with real rendered captures so the user picks by eye instead of re-rolling a full app.
- After the user picks or blends a direction, record surface/color/type/spacing tokens and state rules in `docs/design-spec.md` (and propose a 1-line pointer in `AGENTS.md` if recurring) before fanning out parallel full-stack feature steps.
- On every UI/UX `dag_run` step, pass `useSkills: ["product-ui-ux"]` and concrete visual + 5-state `acceptance` criteria.

## Stage 3 · Universal Aesthetic Restraint & 5-State UX Floor
Read `skill://product-ui-ux/references/aesthetics-and-ux-rubric.md` ([references/aesthetics-and-ux-rubric.md](references/aesthetics-and-ux-rubric.md)) before building or reviewing any UI surface.

**Aesthetic Hard Rules (All Surfaces):**
1. **Squint Test (1 Primary Focal Anchor)**: blur your view — exactly **1** element (core metric, headline, or primary action) must lead the screen. Equal visual weight everywhere = missing hierarchy.
2. **Proximity Over Border Soup**: do NOT wrap every section in nested rounded cards/borders. Group elements with spacing ratio (**inner gap <= 1/2 outer gap**) and subtle tonal steps.
3. **Color & Typography Budget**: max **3** neutral surface tiers + **1** functional accent (`< 10%` area, primary action & active state only; red/amber/green strictly for real status; zero decorative purple-blue SaaS gradients or rainbow pills). Max **3–4** font size steps differentiated by weight and contrast. **Tabular/monospaced numerals** for all metrics, prices, progress, and tables.

**UX 5-State Floor (Never Ship Happy-Path-Only Shells):**
1. **Progressive Disclosure**: keep the 80%-case primary path upfront; move low-frequency filters/settings behind secondary disclosure. Never dump raw DB schemas as flat forms.
2. **Actionable Empty / First-Run**: guide the user's first step or offer sample/example data (never a dead `"No data"` string).
3. **Latency & Optimistic Feedback**: show skeleton, spinner, or instant local feedback for any operation `>150ms`.
4. **Inline Recoverable Error**: state plain-language cause + exact next recovery action in place (no raw stack/error codes or modal spam).
5. **Native Ergonomics & Proportional Friction**: keyboard navigation & visible focus rings on desktop/TUI; thumb-zone & `>=44px`/`48dp` targets on mobile; zero confirm modals on reversible actions, explicit confirmation only on destructive/irreversible actions.

## Stage 4 · Real-Render Self-Audit & `@vision` Handoff
Never ship UI blind from code intuition alone. Read `skill://product-ui-ux/references/cross-platform-verification.md` ([references/cross-platform-verification.md](references/cross-platform-verification.md)) for your exact target surface (Web/Hybrid Desktop, Native Desktop/Mobile, CLI/TUI, or Charts/PDFs).

- Capture **at least 2 representative viewports/widths & states** (e.g., populated desktop + narrow/empty or `80×24` + `120×40` terminal).
- Save `.png` visual captures under `.omp-rails/ui-verify/` (e.g. `.omp-rails/ui-verify/desktop.png`, `.omp-rails/ui-verify/mobile.png`) so `omp-rails` automatically archives them for `@vision` blind review and `swarm_explore` comparison without polluting delivered source trees (ensure background dev servers exit cleanly after capture so no stray processes linger).
- `read` every rendered capture yourself first to fix clipping, CJK double-width wrapping/overflow, alignment drift, muddy contrast, or console errors **before** handing off.
- Leave saved `.png` paths in `.omp-rails/ui-verify/` and mention them in your summary so `omp-rails` blind review audits the archived previews directly via `@vision` (mark unrenderable native surfaces explicitly under `UNVERIFIED:`).
