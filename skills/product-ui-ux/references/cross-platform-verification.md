# Cross-Platform Real-Render Verification Guide

Never declare UI/UX work complete from static code reading alone. Use the procedure matching the target surface, inspect every rendered capture yourself via `read`, fix visual/ergonomic defects before finishing, and leave saved `.png` artifacts so `omp-rails` blind review audits them directly with `@vision`.

> **Process cleanup rule**: any temporary dev server, preview host, or watcher started only to take screenshots **must be stopped cleanly before the command exits** (prefer running start → wait ready → capture → `trap` kill in a single shell invocation so no orphaned servers linger).

---

## 1. Web & Hybrid Desktop Apps (Browser / Electron / Tauri / WebView)

### Required Capture Matrix
Capture `.png` files into `.omp-rails/ui-verify/` (e.g. `.omp-rails/ui-verify/desktop.png` — automatically excluded from repo diffs/apply and archived by `omp-rails` for `@vision` blind review; never pollute tracked source trees unless requested):
1. **Desktop populated**: `1440×900` (primary task flow with realistic data, **including long CJK strings & large numbers**).
2. **Narrow / mobile populated**: `390×844` (or minimum supported desktop window width for Electron/Tauri).
3. **Edge state(s)**: at least **1** non-happy state — empty/first-run state, inline validation/error state, or loading skeleton.
4. **Dark mode** (if the app supports or defaults to both themes).

### Automated Capture & Sanity Checks
- Prefer existing project Playwright/browser tooling; start the dev/preview server inside a single command with `trap 'kill $PID 2>/dev/null || true; wait $PID 2>/dev/null || true' EXIT` and redirect child stdout/stderr to a log file so the shell exits immediately after capture.
- Assert deterministically inside the capture script:
  - Zero `console.error` and zero uncaught `pageerror` events.
  - Zero horizontal overflow (`document.documentElement.scrollWidth <= window.innerWidth + 1`) at both desktop and mobile viewports.
  - Every `<img>` loads (`complete && naturalWidth > 0`) and interactive controls expose accessible labels (`aria-label` or visible text).
  - Keyboard smoke check: press `Tab` to verify a visible focus indicator moves across primary controls, and `Esc` closes any open modal/popover/drawer.
- For interactive flows (submit, filter, modal, error recovery), capture before/after states proving the interaction actually updates the UI.

### Self-Audit via `read`
Open every captured `.png` with `read` and verify against the 12 instant-reject smells in `references/aesthetics-and-ux-rubric.md`: squint hierarchy, border restraint, accent area `< 10%`, contrast, `tabular-nums`, CJK line breaks, clipped labels, and touch target spacing.

---

## 2. Native Desktop & Mobile Apps (SwiftUI / AppKit / Jetpack Compose / Flutter / Qt)

### Platform-Native Ergonomics First
- **macOS / Windows / Linux desktop**: native window resizing (narrow + default), menu/keyboard shortcuts (`Cmd/Ctrl+K`, `Esc`, arrow nav), system light/dark appearance, clean toolbar density without fake web chrome.
- **iOS / Android mobile**: safe-area insets (notch, home indicator, keyboard avoidance), thumb-zone primary CTA, `>= 44×44pt` (iOS) / `48×48dp` (Android) hit targets, Dynamic Type / large font scaling without clipping.

### Capture Methods
- **iOS Simulator**: `xcrun simctl io booted screenshot <out.png>` (light + dark: `xcrun simctl ui booted appearance dark`).
- **Android Emulator / Device**: `adb exec-out screencap -p > <out.png>`.
- **Jetpack Compose Previews**: `android preview render` (when installed) or Roborazzi/Paparazzi snapshot tests.
- **Flutter**: golden tests (`flutter test --update-goldens`) or headless widget pump exporting `.png`.
- **Qt / GTK / Tauri**: offscreen/Xvfb render capture (`QT_QPA_PLATFORM=offscreen` or `xvfb-run`).

### When Host Lacks Native SDK / Simulator
Do **not** fake visual verification. Run typecheck/build/unit tests that exist, explicitly state which visual/device states could not be rendered, and list them under `UNVERIFIED:` (with exact instructions for the user to inspect in Xcode/Android Studio/device).

---

## 3. CLI & Terminal TUI Applications

### Required Matrix
Run the real binary/command across:
1. **Standard compact terminal**: `COLUMNS=80 LINES=24` (catches brutal wrapping, truncated menus, and overflowed borders).
2. **Wide terminal**: `COLUMNS=120 LINES=40` (verifies layout stretches cleanly without awkward empty gaps or misaligned columns).
3. **Non-TTY / pipe mode**: `<cmd> | cat` and `NO_COLOR=1 <cmd>` (must strip ANSI escape codes cleanly, stay readable without color, and avoid spinner spam).
4. **Realistic CJK + long-token input**: verify full-width CJK characters align cleanly in tables/boxes (using display-width calculation, not JS `.length`).

### Visual & Ergonomic Checks
- First-run / missing-arg UX prints a clear, scannable help message with 1–2 copyable examples (never a raw stack trace).
- Interactive TUIs expose a quiet keybinding legend in the footer (e.g. `↑/↓ move · Enter open · q quit`), support `q` / `Esc` / `Ctrl+C` cleanly, and restore terminal cursor/alt-screen on exit or error.
- For complex TUI layouts, render the captured ANSI screen buffer to `.png` (or HTML/SVG → `.png`) when available so `@vision` blind review can inspect spacing, alignment, and contrast directly.

---

## 4. Data Visualizations, Charts, Slides & PDF Reports

### Design Checks
- **Conclusion-led title + unit/timeframe subtitle**: state the takeaway in the title (e.g. *"Latency dropped 38% after batching"*) and exact unit/period/sample in the subtitle (e.g. *"p95 ms · n=5 trials · 2026-12"*).
- **Direct labeling over legend hunting**: label series/bars directly whenever `<= 5` series; reserve distinct high-contrast colorblind-safe hues (Okabe-Ito or restrained muted palette + 1 highlight hue for the focal series).
- **Zero deceptive axes**: bar charts start at `0`; line charts that break/truncate Y-axis must mark it explicitly.

### Raster Capture & Self-Audit
- Export SVG/HTML/PDF pages to `.png` under `.omp-rails/ui-verify/` (e.g. `pdftoppm -png -r 150 report.pdf .omp-rails/ui-verify/page`, Playwright screenshot for HTML/ECharts/Vega/Recharts, or LibreOffice → PDF → `pdftoppm` for slides/docs).
- `read` **every** rendered page/chart `.png` and check for: overlapping tick/data labels, clipped CJK glyphs (missing font fallback tofu boxes `□□□`), cut-off legends/footnotes, unreadable small text, or awkward orphan page breaks.
