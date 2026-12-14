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
