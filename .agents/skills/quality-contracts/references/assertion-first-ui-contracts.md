# Assertion-First Responsive and UI Contracts

Distilled into canonical `.agents/` verification policy from the retired `skillsagentic/` UI testing and responsive guard bundles. Complements `browser-verification-contract.md`.

## 1. Non-Negotiable Verification Rules

1. Never claim responsiveness or native shell readiness from screenshots, a clean build, or unit tests alone; prove geometry and semantics with deterministic automated assertions.
2. Never treat a manual screenshot tour as the primary QA strategy.
3. Never weaken, delete, skip, or rewrite a valid layout or behavior contract merely to make CI green.
4. Never synchronize tests with fixed sleeps (`waitForTimeout`); wait for an observable DOM state, network settlement, route transition, or explicit ready signal.
5. Prefer role, accessible name, label, and explicit stable contract attributes over brittle DOM-path selectors or raw coordinate taps.
6. Stub third-party external services and wrap Capacitor/native plugins behind typed adapters so PR tests stay deterministic.
7. Discover available iOS simulators dynamically rather than hardcoding one simulator model.
8. A retry that passes is evidence of flakiness, not proof of correctness; diagnose and eliminate the race.
9. Instrument shared layout primitives once rather than hand-wiring every page, and register or explicitly exclude every route in the contract matrix.

## 2. Deterministic Responsive Contracts (`RES-001` to `RES-011`)

When creating or modifying screens, headers, toolbars, modals, drawers, tabs, forms, or responsive shells, verify the applicable contracts in real browser layout checks across mobile (`360px` to `390px`) and desktop viewports:

| Contract | Requirement |
| --- | --- |
| `RES-001` Overflow | Zero unintended horizontal overflow (`scrollWidth <= clientWidth`). |
| `RES-002` Viewport bounds | Primary controls and CTAs stay inside the usable viewport without edge clipping. |
| `RES-003` Non-overlap | Named regions (header pills, content cards, floating composers, bottom navigation) never intersect unintentionally. |
| `RES-004` Breakpoint continuity | Semantic meaning, product title integrity, and essential actions survive width transitions without vanishing or mutating grammar. |
| `RES-005` Touch targets | Essential interactive controls maintain usable `>= 44px` hit areas. |
| `RES-006` Text clipping | Critical labels, amounts, and headings do not clip or truncate silently into unreadable fragments. |
| `RES-007` Keyboard reachability | Primary inputs and submit/confirm actions remain visible and reachable when the software keyboard is open. |
| `RES-008` Orientations | Supported portrait and landscape layouts remain operable without overlapping chrome. |
| `RES-009` Content extremes | Long names, dense currency amounts, empty states (`0`), singular counts (`1`), and large counts render cleanly. |
| `RES-010` Accessibility semantics | Landmarks, labels, focus restoration after modal/sheet dismissal, and keyboard navigation run alongside layout checks. |
| `RES-011` Native safe areas | iOS and Android status bars, notches, and home indicators never obscure interactive controls or headers. |

## 3. Adaptation Order When a Layout Contract Fails

Fix responsive defects in this order of preference rather than shrinking fonts indiscriminately or adding brittle overrides:

1. Remove redundant copy or decorative clutter.
2. Adjust spacing, container wrap/stack rules, or shared shell tokens.
3. Move secondary controls into a single existing overflow menu or grouped sheet.
4. Only introduce breakpoint-specific structural variants when the shared layout cannot preserve clarity.

## 4. First-Frame and Settled-Frame Transitions

Every UI verification in a browser, simulator or physical device judges each transition (route change, tab switch, sheet or drawer open, unlock, theme switch, cold launch) twice: by its **first frame** as a person sees it, and by its **settled frame**. A correct settled frame does not excuse a broken first frame.

1. **Capture a timeline per transition.** Take frames at the input (`t0`), about `100ms`, about `300ms`, about `1s`, and settle. Settle is the first frame after which geometry and content stop changing for `500ms` with the network idle. In a browser, use screenshots plus a `PerformanceObserver` for `layout-shift` and `getBoundingClientRect()` of named regions at each mark. On a simulator or device, use a screen recording or timed screenshots, not one capture after the fact.
2. **Fail on any of these at any mark:**

| Defect | What it looks like |
| --- | --- |
| Blank or white flash | Any frame where the surface is empty, white or the wrong theme before content paints |
| Layout shift | A named region moves or resizes after first paint without the person causing it |
| Placeholder pop | A placeholder, fallback or empty state swaps for content with a visible jump |
| Spinner replaces content | Content that was already on screen unmounts behind a spinner or loading toast |
| Skeleton mismatch | Skeleton geometry differs from the settled layout (row count, heights, radii, insets) |
| Late lazy section | A lazily loaded section arrives after settle starts and pushes visible content |
| Native and web depth mismatch | Native chrome and the web layer disagree for a frame: wrong z-order, a dim or header layer that arrives after content, or a sheet that paints behind its backdrop |

3. **Report time to settle** for each transition (`t0` to settle, in ms) next to the captures, with the build, surface and theme. A transition with no measured settle time is unverified.
4. **Keep the experimental native renderer off.** Every QA run (browser, simulator, TestFlight, physical device) uses the React path: the `experimentalNativeInterface` setting is unset or `false`. Only explicitly named native qualification tests (`testLocalNative*`) opt in.
5. Fix the owning layer (render order, reserved geometry, retained state, preloading) rather than hiding the frame with a longer transition or a delay.

## 5. Micro-Interactions and Gesture Motion

Every touch-driven or tap-driven motion (drawers, panes, sheets, swipe pagers, swipe-to-dismiss rows, toggles, pills, press states) must feel like the platform's own. A gesture that settles in the right place but stutters on the way fails.

1. **Track the finger 1:1.** From the point a gesture is recognized, the surface follows the pointer with no catch-up jump, at most one compositor write (`transform` or `opacity`) per animation frame, no React state change, layout read or non-compositor style write during the move, and rubber-banding past the ends.
2. **One motion source.** All interactive motion comes from the spring engine (`hushh-webapp/packages/morphy/src/physics/closed-form-spring.ts`): gestures run its compositor spring, and CSS or Tailwind transitions use only the spring tokens it generates. The motion gate refuses raw `cubic-bezier`, `ease-*` and literal durations on interactive motion. Exempt: keyboard-synced motion, indefinite loops, reduced motion.
3. **Settle with a velocity-seeded spring.** Release, tap open and tap close use one critically damped spring (no bounce) whose initial velocity equals the release velocity, so motion is continuous from finger to rest. Tap and gesture share the same spring. Fixed-duration curves are not a substitute. Animations are interruptible: a new touch continues from the current position. Linked layers (scrim, chrome) derive from the same progress, never from a separate timer.
4. **Measure on the device, not by eye.** Record rAF frame gaps during the drag and the settle on a physical device or simulator with the perf probe. The bar at 60 Hz is zero frames over `16.7ms` during the drag, p95 at or under `16.7ms` overall, and a hitch ratio at or under `5ms/s`. A desktop browser reading cannot certify a mobile gesture.
5. **Press feedback within the first frame.** Every pressable shows its pressed state on `pointerdown`, before any work it triggers.
6. Report per interaction: surface, build, drag p95 and frames over budget, settle duration, and whether it was interrupted cleanly.
