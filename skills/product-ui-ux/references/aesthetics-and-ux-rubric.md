# Aesthetics, Taste Translation & UX Rubric

Use this reference with `skill://product-ui-ux` to translate abstract user intent into concrete visual choices, apply quantitative restraint tokens when a project lacks a design system, and reject AI-template clutter before handoff.

---

## 1. Plain-Language Product Archetype Menu (For `ask` Translation)

When the user is not a designer, never ask *"what style/palette do you want?"*. Offer 2–3 distinct archetypes below adapted to their real product goal, describing **feel and trade-offs in plain language** and marking one `(Recommended)`.

| Archetype | Recognizable Feel | Best For | Visual & Layout Signature | Avoid |
| --- | --- | --- | --- | --- |
| **Precision Workbench** | Linear / Raycast / VS Code | Daily pro tools, dev/ops consoles, desktop productivity, power workflows | High information density, crisp 1px dividers, tight 4px/8px rhythm, keyboard shortcut hints, restrained chrome, monochrome base + 1 sharp accent | Oversized hero banners, fluffy card padding, mouse-only hidden actions |
| **Calm Editorial & Reading** | Apple Notes / Notion / Readwise | Knowledge bases, docs, writing, research summaries, calm consumer tools | Generous whitespace, comfortable `60–75ch` reading measure, strong typographic hierarchy, almost zero borders, warm/neutral paper surfaces | Dense dashboards, competing badges, harsh pure-black/white glare |
| **Quantitative & Analytical** | Stripe Dashboard / Financial Terminal | Analytics, finance, monitoring, trading/research tools, comparisons | High data-ink ratio, tabular monospaced numbers, right-aligned numeric columns, direct chart labels, compact KPI strip above detail table | 3D/gradient charts, rainbow category colors, KPI cards with identical huge weights |
| **Guided Consumer Flow** | Wise / Apple Pay / Airbnb checkout | Onboarding, forms, wizards, booking/payment, mobile quick tasks | One clear task/question per step, clear progress indicator, plain inline validation, smart defaults, prominent single primary CTA | Wall-of-text mega forms, 2-option dropdowns, vague `"Submit"` buttons |
| **Tactile Native Utility** | macOS HIG / Things 3 / iOS native | Native desktop/mobile apps, single-purpose utilities, personal trackers | Follows OS navigation patterns (sidebar/tab bar/sheet), system fonts & native dark/light tokens, generous touch targets, crisp subtle motion | Ported web hamburger menus on desktop, fake OS window buttons, cramped tap targets |
| **Crisp Terminal / TUI** | `omp` / Lazygit / btop | CLIs, TUIs, SSH/server tools, batch scripts | Clean header/status line, scannable aligned columns, footer keybinding legend, semantic ANSI accent only, clean `NO_COLOR` & pipe fallback | Box-drawing soup on every line, unaligned CJK widths, flashing colors |

---

## 2. Quantitative Aesthetic Ratios (Default Tokens When None Exist)

Apply these ratios whenever `docs/design-spec.md` or existing repo tokens do not specify values:

### Surface Elevation & Contrast
- **Light mode (3 neutral tiers max)**:
  - Canvas/page background: soft neutral (e.g. `#FAFAFA` or `#F7F7F8`, never harsh `#FFFFFF` everywhere).
  - Primary surface: crisp `#FFFFFF` (or subtle `#F2F2F4` recessed sidebar/table header).
  - Subtle hairline divider: low-alpha neutral (`rgba(0,0,0,0.08)`–`0.12`).
  - Body text: dark charcoal (e.g. `#17171A`, not jarring `#000000`), secondary text `>= 4.5:1` contrast (e.g. `#52525B`).
- **Dark mode (3 neutral tiers max)**:
  - Canvas/page background: deep slate/graphite (e.g. `#0F1115`, avoid pure `#000000` halation).
  - Elevated surface: `+4%`–`+8%` lightness (`#161920`, `#1E222B`).
  - Hairline divider: low-alpha white (`rgba(255,255,255,0.08)`–`0.12`).
  - Primary text: off-white (`#EAECEF`, avoid `#FFFFFF` glare), secondary text `>= 4.5:1` contrast (e.g. `#9AA1AE`).
- **Accent & Semantic Colors**:
  - Exactly **1** functional accent occupying `< 10%` of visible pixels (primary CTA, active nav/tab, focus ring).
  - Status hues (`green` ok, `amber` warning, `red` error/destructive) reserved strictly for real semantic state — never for decorative badges or avatars.
  - Non-text UI borders/icons/charts must meet `>= 3:1` contrast against adjacent surfaces.

### Typography Scale (Max 4 Size Steps)
| Role | Typical Size (Web/Desktop) | Weight | Line Height | Key Rule |
| --- | --- | --- | --- | --- |
| **Title / Display** | `24–28px` (or `20–24px` workbench) | `600` | `1.2` | 1 per screen; tight letter-spacing (`-0.02em` Latin) |
| **Section Heading** | `16–18px` | `600` | `1.3` | Clearly subordinate to Title |
| **Body / Control** | `14–15px` (mobile `15–16px`) | `400` / `500` | `1.5` (CJK `1.6`) | `60–75ch` max measure for prose; never `<12px` body |
| **Caption / Meta** | `12px` | `400` / `500` | `1.4` | Secondary labels, timestamps, table headers |

- **Numeric discipline**: apply `font-variant-numeric: tabular-nums` (or monospaced font) to every metric, price, percentage, countdown, version, and numeric table column; right-align numbers in tables.
- **Hierarchy lever**: differentiate peer items via **weight + contrast + spacing** before inventing a 5th font size.

### Spacing & Grouping Rhythm (`4px`/`8px` Grid)
- Stick to a tight scale: `4, 8, 12, 16, 24, 32, 48px`.
- **Law of Proximity**: spacing inside a group (`gap-in`) must be **<= half** the spacing between distinct groups (`gap-out`). Example: label-to-input `6–8px`, field-to-field `16px`, section-to-section `32–40px`.
- **Border Restraint**: a section needs **at most 1** separation mechanism (whitespace **OR** tonal background shift **OR** 1px hairline border) — never all three stacked together.

### Form & Control UX Rules
- **Smart choices**: 2–4 mutually exclusive short options → inline segmented control / radio group (never a hidden dropdown). Dropdowns/comboboxes only for 5+ options.
- **Actionable labels**: write specific verb-noun buttons (`"Save rule"`, `"Export CSV"`, `"Delete workspace"`) — never vague `"OK"` or `"Submit"`.
- **Input preservation**: validation errors must show inline next to the offending field, explain how to fix in plain language, and **never clear valid user input**.
- **Sensible defaults & destructive safety**: pre-fill safe defaults; reversible toggles apply immediately with subtle confirmation/undo rather than modal dialogs; irreversible deletes require explicit confirmation naming the exact target.

---

## 3. 12 Instant-Reject "AI Slop" Smells (Pre-Handoff Checklist)

Fail and fix immediately if **any** rendered view shows these defects:

1. **Box-in-box soup**: 3+ nested visible borders/cards wrapping simple text or lists.
2. **Decorative gradient sprawl**: purple-to-blue / neon glow hero backgrounds, glassmorphism blur stacked on unread text, or gradient text where flat high-contrast type belongs.
3. **Equal-weight grid**: 4–8 identical KPI or feature cards all fighting for attention with zero clear primary anchor.
4. **Rainbow badge confetti**: every tag, category, and status painted in unrelated bright pastel chips.
5. **Happy-path-only shell**: missing empty state, loading feedback, or inline error state (or raw `"Error 500"` / `"No data"` dead ends).
6. **Backend-schema form dump**: ungrouped flat grid exposing internal IDs, raw JSON knobs, or 15 fields upfront without progressive disclosure.
7. **Unaligned numbers**: currencies, percentages, or table stats jittering horizontally instead of using `tabular-nums` + right alignment.
8. **Low-contrast whisper text**: pale gray labels disappearing on white or dark-gray backgrounds (`< 4.5:1`).
9. **Tiny or crammed touch/click targets**: mobile tap targets `< 44×44px` / `48×48dp` or tightly packed destructive actions beside primary actions.
10. **Generic stock icons / emoji noise**: slapping unrelated emojis on every heading/button in a precision or analytical tool instead of restrained 1-color line icons or clean text.
11. **Clipped / overflowing CJK & narrow views**: wrapped button text, truncated headings without tooltip/expansion, horizontal scrollbars at `390px` / `80` cols.
12. **Dead-focus accessibility**: mouse-only clickable `<div>`s with no keyboard navigation (`Tab` / `Enter` / `Esc`) or invisible focus rings.
