# Pillar 1: Quiet Precision Foundation (Canonical hussh One System)

This is the single visual source of truth for `hussh One` web, hybrid iOS/Android, and `hussh.ai:morphy-one/v1` generative A2UI surfaces. When any external or legacy skill conflicts with these numbers, this document and the live verified tokens win. Never mix metrics across competing archetypes.

## 1. Typography (One Variable Family, One Ladder)

- **Product typeface:** Self-hosted variable `Google Sans Flex` (`100..1000`, `font-optical-sizing: auto`, served from `hushh-webapp/public/fonts/GoogleSansFlex/`).
- **Wordmark typeface:** `Plus Jakarta Sans` (`400 / 600 / 700` static) reserved exclusively for the `hussh` brand mark and legacy static wordmark spans. Never claim `Plus Jakarta Sans` or `Inter` or `system-ui` as the primary product UI face.
- **Weight ladder:** `400` (regular body and metadata), `500` (quiet emphasis and row labels on variable `Google Sans Flex`), `600` (headings, hero figures, and buttons), `700` (wordmark only). Retire arbitrary fractional literals (`550`, `560`, `650`, `800`).
- **Minimum floor:** `11.5px` (`0.71875rem`). Never introduce `9px` or `10px` body or row descriptions on product cards.
- **Scale:**
  - Hero figure / metric: `28px to 38px`, weight `600`, line-height `1.02`, tracking `-0.035em`
  - Section title: `20px`, weight `600`, line-height `1.15`, tracking `-0.025em`
  - Card title: `15px to 16.5px`, weight `600`, line-height `1.3`, tracking `-0.015em`
  - Body / assistant prose: `14.5px to 15px`, weight `400`, line-height `1.5`, tracking `-0.005em`
  - Control label: `13px to 14px`, weight `600`, line-height `1.2`
  - Meta / supporting line: `11.5px to 12.5px`, weight `400`, line-height `1.4`
- **Numerals:** Mandatory `font-variant-numeric: tabular-nums` on every currency amount, coin count, date, time, page count, file size, counter input, OTP slot, and chart tick.
- **Casing:** Natural sentence case everywhere. Never shout in `uppercase` on headings, eyebrow labels, pills, or metric labels (and never trigger monospace via accidental CSS selector collisions).

## 2. Color Matrix (Light / Obsidian Dark x Molten Gold / iOS Blue)

Derive chrome via semantic tokens and `color-mix(in oklab, var(--background) N%, transparent)`. Never hardcode milky grays (`#1c1c1e`, `#2c2c2e`), pitch-black child wells (`#0A0A0C` inside `#161619`), or raw `rgb()`/`rgba()` accent leaks.

| Token role | Light | Obsidian Dark |
| --- | --- | --- |
| Primary canvas (`--background`) | `#f7f6f3` (warm alabaster) | `#0e0e10` |
| Flat elevated card (`--app-card-surface-default-solid`) | `#ffffff` | `#161619` |
| Quiet inset well (`--app-card-surface-inset`) | `#f1efe9` | `#1f1f24` |
| Primary ink | `#141416` | `#f4f3ef` |
| Secondary ink | `#525156` | `#aeaca6` |
| Muted meta ink (`>= 4.5:1` where required) | `#68676c` | `#8f8e8a` |
| Hairline separator | `rgba(20, 20, 22, 0.08)` | `rgba(255, 255, 255, 0.08)` |
| Molten Gold accent / user bubble | `#b88952` / `#9a6f3d` | `#d4a66f` / `#8f6738` |
| iOS Blue accent / user bubble | `#0071e3` / `#0071e3` | `#3b9eff` / `#0066cc` |
| Primary CTA surface / text | `#141416` / `#ffffff` | `#f4f3ef` / `#111113` |

- **State beats category:** Reserve color strictly for active selection, primary action, and semantic state (`SEMANTIC_ROLE_CLASSES`: `action`, `success`, `warning`, `danger`, `people`, `neutral`). Ban multi-color rainbow top-border gradients (`emerald`, `violet`, `orange`, `rose`, `sky`, `cyan`) on generic cards.

## 3. Flat Single-Layer Surfaces & Radii

- **Maximum 1 elevated card layer.** Nested framed cards (`Card` inside `Card`, bordered `SettingsGroup` inside `SurfaceCard`, or a second stacked sibling card for the same request) are banned (`SurfaceCard` nesting depth `<= 1`).
- **Hybrid host-wrapper slot contract:** When a client host wraps an A2UI surface alongside device-local controls (such as vault file pickers, encryption state, or counter-offer inputs), mount everything inside **one** shared flat card shell (`18px` radius standard, `20px` feature). Do not use `!important` CSS strip hacks to erase an inner card frame where composable slots apply. Omit inline inner footers (`include_actions=False` on new requests, while keeping server defaults rolling-deploy safe) and hoist the single commitment footer cleanly below device-local inputs.
- **Declare elevation once:** Either a soft layered shadow OR a single hairline border, never a hard 1px border under a heavy diffuse shadow ("ghost card").
- **Zero decorative chrome bans** (distilled from `pbakaus/impeccable` `Operate` mode, Apache-2.0):
  - No uppercase kicker or eyebrow dot-pill above card headings (`• CONSENT`, `• MAIL`). Let the heading speak.
  - No one-sided accent border stripe (`border-t-[1.5px]`, `border-l-2`) on rounded boxes.
  - No subtitle that merely restates the title or explains obvious approval controls.
  - No repeated status word inside one card (never say "agreed" twice, let alone four times).
- **Radii:** Outer cards `16px` (compact), `18px` (standard), `20px` (feature). Inner inset wells follow concentric math: `R_inner = max(8px, R_outer - padding)` (typically `12px` inside `20px`). Standalone buttons and chips: `rounded-full` (`999px`).

## 4. Unified Action Grammar

- **One control primitive:** Use stock pill `<Button>` (`hushh-webapp/components/ui/button.tsx`, `rounded-full`) for card/dialog/sheet actions and `<ShellActionSurface>` strictly for floating shell controls. Do not ship square `rounded-md` `28px` buttons or raw unstyled `<button>`/`<input>` elements inside chat cards.
- **Core symmetry:** Every sibling button inside an `ActionRow` or card footer shares uniform `density` (default `"default"`), matched height, and matched pill radius. Paired decision footers use a balanced 50/50 `grid-cols-2` track when labels fit cleanly (`secondary` / `outline` left, `primary` right), and default `ActionRow.align` is `"end"` across all surfaces (never mix `"start"` and `"end"` between sibling cards).
- **Top-to-bottom reading order:** Every structured card reads strictly `Header -> Evidence/Body -> Optional Inputs/Steering -> Single Commitment Footer (ActionRow)`. Never place a premature `ActionRow` above input controls inside `root.children`.
- **Touch targets:** Minimum `36px` desktop default, expanding to `40px to 44px` on coarse touch devices (`@media (pointer: coarse)`).
- **One primary CTA per card:** Maximum 1 `primary` action per `ActionRow`. All sibling actions take `secondary` (soft neutral fill), `outline`, or `ghost` treatment.
- **Flat press:** Opacity state change plus GPU `MaterialRipple`, zero press-scale bounce (enforced by `press-ripple.contract.test.tsx`).
- **Async lifecycle:** Every mutating action shows a pending/disabled state on click to prevent double submission and surfaces errors next to the action or via `morphyToast.promise`.

## 5. Icons & Shell Chrome

- **Icons:** Official Phosphor icons (`weight="regular"`, `currentColor`, transparent well) across capabilities and chat. Profile pane keeps its dedicated scoped `PaneIcon` / `AccountIcon` set without leaking into chat.
- **Top header clearance:** The floating `One` header mask must always clear the full height of the compact status pill (`>= 104px + safe-area-inset-top` cushion) plus `scroll-pt-*` on the transcript scroller so interactive chips and cards never hide beneath `One · Ready`.
- **Bottom chrome:** Twin `48px` Agent Bar + `4px` gap + `48px` bottom navigation pill (`Light | System | Dark` theme ordering with `System` centered).
