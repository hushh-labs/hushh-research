# Hussh Frontend Design System

## Visual Context

Canonical visual owner: [Quality and Design System Index](README.md). Use that map for the top-down system view; this page is the narrower detail beneath it.

The cross-layer visual, shell, material, and AX rules are maintained in
[One UX and AX Design Contract](./design.md). This document owns implementation
layering and primitive placement beneath that contract.

## Purpose

This contract keeps shadcn as the vendor primitive layer, makes Morphy UX the standalone design-system root, and makes app-ui the semantic composition layer above it.

## Component Layering Contract

| Layer                   | Location                                                             | Ownership       | Rules                                                                                                                                      |
| ----------------------- | -------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Stock primitives        | `hushh-webapp/components/ui/*`                                       | shadcn registry | Registry-backed only. Treat as vendor code.                                                                                                |
| Morphy UX               | `hushh-webapp/packages/morphy/src/*` and `hushh-webapp/packages/morphy/src/ui/*` | Hussh           | Own reusable design-system primitives, motion, tokens, and surface shells. Must compose stock primitives; do not fork primitive internals. |
| App reusable components | `hushh-webapp/components/app-ui/*`                                   | Hussh           | App-specific semantic composition belongs here, never in `components/ui`.                                                                  |
| Feature composition     | `hushh-webapp/components/<feature>/*`, `hushh-webapp/app/**`         | Hussh           | Compose Morphy and app-ui layers; do not create parallel primitives.                                                                       |

## Canonical Policies

The shushing brand mark is authored in
`hushh-webapp/assets/brand/hushh-mark-source.svg`. Run `npm run build:brand-assets`
in `hushh-webapp` to regenerate the shared raster mark, browser icons, native
launcher and splash assets, and Wallet artwork. It also writes
`app/boot-mark.css`, which draws the mark on the loading screen from the
stylesheet, so it paints in the same frame as the rings. The historical source PNG is a
generated compatibility projection. Welcome artwork uses `HushhMark` in both
themes; never render the brand as an operating-system emoji.

1. Default to stock shadcn imports for baseline controls.
2. Use Morphy when the change belongs to the reusable design-system layer.
3. Keep `components/ui` overwrite-safe with `npx shadcn@latest add ... --overwrite`.
4. Do not place app-specific components inside `components/ui`.
5. Tab ownership is semantic and canonical. Route/query-owned workspace navigation uses `TopShellTabs` backed by `TOP_SHELL_TAB_REGISTRY`; locally selectable views and filters use `SegmentedTabs` from `@hushh/morphy/ui/segmented-tabs`. Do not introduce compatibility names or route-local tab primitives. `SegmentedTabs` owns `tablist`/`tab` semantics, selected state, and roving Arrow/Home/End keyboard focus. The paired swipeable content pager is `SwipeViews` at `@hushh/morphy/ui/swipe-views` (see Lean Route Headers And Responsive Lists below) — use it instead of a new carousel/tab-content implementation whenever a page has more than one locally-selectable view.
6. Morphy button, card, and surface primitives must compose stock primitives.
7. The liquid-glass lab is experimental and not part of the Kai production design contract.
8. `AppPageShell` and `FullscreenFlowShell` own the route container contract; feature files must not replace that contract with route-local `max-w-* mx-auto px-*` wrappers.
9. The canonical width model is semantic, not Tailwind-sized:
   - `reading`
   - `standard`
   - `expanded`
10. The canonical header accent model is semantic, not raw color-family naming:

- `neutral`
- `kai`
- `ria`
- `consent`
- `marketplace`
- `developers`

11. Email draft HTML is not route UI. Email Helper drafts must use the shared `agent_kyc.approved_disclosure_formatter.v1` strict-ZK renderer so plaintext and Gmail-safe HTML stay synchronized, responsive, and free of consumer-facing implementation noise. Dense email tables need horizontal scroll wrappers with fixed minimum widths instead of squeezed mobile columns.
12. Agent-aware dialogs, popovers, sheets, menus, and confirmations publish authored
    interaction-layer metadata from app-level composition. Stock primitives remain
    registry-safe and contain no app action ids or voice semantics.
13. Interactive menu and option rows expose the pointer affordance at the shared
    primitive layer (`DropdownMenuItem`, checkbox/radio/submenu items, `CommandItem`,
    `SelectItem`, and `ComboboxItem`). Disabled rows retain their disabled pointer
    behavior and cannot be activated.

## Morphy Extension Allowlist

1. CTA-level behavior on top of stock button semantics.
2. Shared card and surface treatment on top of stock card structure.
3. Ripple, motion hooks, icon wrappers, and toast helpers.
4. Confirmation and notification composition must stay on stock shadcn primitives: `alert-dialog` for destructive confirmation and `sonner` for transient status.
5. Morphy AX may derive redacted layer posture, action availability, and Agent
   continuity; it never owns visual styling or primitive behavior.

## Import Rules

Use stock shadcn by default for baseline primitives:

```tsx
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
```

Use Morphy for reusable shared UI behavior and app-wide segmented controls:

```tsx
import { Button as MorphyButton } from "@hushh/morphy/ui/button";
import { Card as MorphyCard } from "@hushh/morphy/ui/card";
import { SegmentedTabs } from "@hushh/morphy/ui";
```

Forbidden:

1. Importing moved custom components from `@/components/ui/*` paths that no longer belong to registry ownership.
2. Editing `components/ui/*` for app-specific behavior.
3. Creating primitive forks in Morphy that bypass stock components.
4. Route-local inline banners for transient row actions, saves, deletes, refreshes, or short-lived failures.
5. Global synthetic close actions, DOM-inferred controls, or app-specific voice logic
   inside `components/ui`.

## Interaction-layer stacking and continuity

1. Use shared stacking tokens for route content, scrim, layer content, Agent Bar, and
   security-critical overlays; do not solve individual screens with arbitrary z-index
   escalation.
2. Legal and informational layers may place Agent Bar above the scrim when the layer
   explicitly declares `interactive` continuity and reserves content clearance.
3. Credential, OTP, vault, and destructive layers declare `ambient` or `suppressed`
   continuity. They remain visually and interactively authoritative.
4. Nested confirmation outranks its parent. Closing restores focus and the previous
   interaction inventory before ordinary route controls return.
5. Every dismissible layer supports the appropriate visible, keyboard, outside-click,
   and generated-action paths. Nondismissible layers advertise none.
6. Firebase provider popups remain browser-owned windows. Their lifecycle belongs to
   authentication settlement, not app z-index or dialog composition.

## Charts Contract

1. `hushh-webapp/components/ui/chart.tsx` is the canonical chart primitive layer.
2. Build chart screens with `ChartContainer`, `ChartTooltip`, `ChartTooltipContent`, `ChartLegend`, and `ChartLegendContent` from stock chart.
3. Keep feature chart files focused on information mapping and presentation, not primitive duplication.
4. Use semantic chart config keys and CSS chart tokens first; avoid ad-hoc per-chart hardcoded palettes.

## Visual Tokens

Agents home artwork uses `AgentSectionIcon treatment="app"`: one native SVG
tile with continuous corners and an optically centered glyph. The 40px list and
68px grid share the same 64-unit vector artwork; gradients have instance-unique
IDs. Opaque capability colours and white glyphs retain their identity in both
themes, with only the surrounding elevation adapting. Mail uses a provider-neutral
envelope. Keep the glyphs in `components/icons/agents/app-icons.tsx` and colours
in `AGENT_APP_ICON_PALETTE` in `lib/design/home-icon-palette.ts`; embedded raster
images, emoji, and provider logos are not home-agent artwork.

Share actions use the official Phosphor ShareNetwork shape through
`AccentedShareNetworkIcon`: the source node follows the active app accent and
the two destination nodes and links use theme-aware label ink. Profile, row,
and legacy `Share2` aliases resolve to that same treatment.
On solid accent buttons, the full glyph uses the button's contrasting ink so
the source node remains visible.

1. Keep color, typography, radius, and motion centralized through existing tokens and CSS variables.
   Motion timing comes from `@hushh/morphy`: springs in `@hushh/morphy/physics` (critically damped by default; the `press` preset is the only one with bounce), the generated `--morphy-spring-*` easing tokens, and Tailwind's default transition timing, which resolves to the default spring. `npm run verify:motion-tokens` (part of `verify:design-system`) refuses new raw `cubic-bezier(`, Tailwind `ease-*` and literal transition durations outside the package; today's debt is the shrink-only `hushh-webapp/scripts/design/motion-token-allowlist.json`.
2. Avoid legacy references and hardcoded old theme narratives in feature code.
3. Keep backgrounds and surfaces aligned with the current neutral app direction.
4. Shared shell and surface layout tokens live in `hushh-webapp/app/globals.css`.
5. Color identity is the **Foundation** system with ONE switchable accent: the `--app-accent-*` family in `hushh-webapp/app/globals.css` (iOS Blue by default, Molten Gold under `html[data-accent="gold"]`, toggled in Profile → Preferences → Accent and persisted at `hushh.app.accent.v1` via `lib/theme/accent.ts`). Accent is emphasis ONLY; ink (`--primary`) carries primary, gray carries support. Legacy names (`--foundation-gold-*`, `--color-accent-*`, `--brand-*`, `--morphy-primary-*`, `--tone-blue*`) alias the accent family, so consumers written against them follow the preference automatically. Never hardcode an accent hex in component source; `npm run verify:accent-tokens` (part of `verify:design-system`) enforces this. RIA compatibility tokens must resolve through that same family; no persona may retint shared app chrome or bypass the active accent. The full Foundation Color Contract lives in [app-surface-design-system.md](./app-surface-design-system.md#foundation-color-contract).
5a. Promotion path for feature design systems: when a route (e.g. One Location) proves out a surface grammar, promote its tokens to `packages/morphy/src/tokens/surfaces.ts` and its primitives to `packages/morphy/src/ui/surface-primitives.tsx`, leave a re-export shim at the feature path, and consume the `--app-accent-*` family for any accent usage so the promoted pieces stay accent-neutral.
5b. Portable PDF artifacts use the Morphy-owned
    `packages/morphy/src/tokens/pdf-document-formatter.mjs`. The Markdown/PDF script is a
    generator only: it reads Foundation tokens from `app/globals.css` and uses
    a named `technical`, `partner`, `founder`, or `executive` formatter profile. Light and
    dark wordmarks use the same `hu` ink and `ssh` foil tokens as the app;
    `molten-gold-light` and `molten-gold` are the explicit light and dark Gold
    variants. Diagram labels inherit the profile's print-safe type scale, and
    Mermaid is rendered locally to SVG before PDF generation. Protocol code
    blocks retain the Sublime Monokai surface in every profile.
6. Use the container tokens below instead of ad hoc `max-w-*` route wrappers:
   - `--app-shell-reading`
   - `--app-shell-standard`
   - `--app-shell-expanded`
7. Use shared gutter tokens instead of route-local page padding:
   - `--page-inline-gutter-standard`
   - `--page-surface-overscan`
8. **Apple design grammar** (adopted principles; enforced by shared primitive tests and `verify:design-system` where applicable):
   - Radius grammar: shapes carry meaning. `--app-radius-pill` = action signal (CTAs, chips, search, toggles); `--app-radius-lg` (18px) = compact utility cards (the shipped `--app-card-radius-*` 20/22/24 contract remains canonical for app cards); `--app-radius-sm` (8px) = compact utility rects. Do not invent radii between the stops in new components.
   - Field geometry: direct-entry controls use `--app-input-radius`, which resolves to the capsule stop `--app-radius-pill`. `Input`, `InputGroup`, `Textarea`, `SelectTrigger`, `CommandInput`, and combobox field shells use it; compound controls keep only their outer shell rounded. Use `--app-form-field-gap` (label/control), `--app-form-related-gap` (label/related action), and `--app-form-section-gap` (primary/secondary sections) instead of local spacing guesses. Credential fallback groups keep the “Can’t get in?” descriptor on one centered line and all available quiet actions on the next centered row inside a capped `max-w-[21rem]` measure. Separate multiple actions with middle-dot separators; never add a second primary CTA, pill, column, or vertical divider. If only one action is available, keep it as the single centered element without a separator. Use `--app-form-section-gap` for the larger pause after the primary unlock action and `--app-form-related-gap` to keep the descriptor close to its action row. Visible link text stays close to the descriptor while the transparent control retains a 44px hit area; do not add pill padding, `self-start`, or a left-anchored row. Recovery, alternate unlock, and Sign out share the same quiet escape row when present.
   - Press physics: the shared pressed state is a flat opacity/color change with the md-ripple; no scale, spring or bounce. The compatibility `--motion-press-scale` token is `1`, and `.press-scale` no longer transforms. Use the shared Button/segmented primitives rather than per-component press styles.
   - Weight ladder: self-hosted Plus Jakarta Sans 400 / 600 / 700. CSS navigation weight 550 resolves to the 600 face; CSS primary-action weight 650 resolves to the 700 face. The airy lead uses regular 400.
   - Typography rungs: `.type-lead` (28/400), `.type-lead-airy` (24/400), `.type-tagline` (21/600), `.type-dense-link` (17/400/2.41) join the Foundation scale for editorial/marketing surfaces.
   - Elevation doctrine: UI elevation comes from surface change and backdrop blur, not chrome shadows. `--app-shadow-product` is the single photographic drop-shadow, reserved for imagery resting on a surface; `--app-blur-frosted` is the frosted-chrome baseline.
   - Tile system: full-bleed marketing/onboarding tiles alternate light and near-black (`--app-tile-dark-1/2/3`); the color change is the divider (no borders, no rounding, no shadows between tiles). In-copy links on dark tiles use `--app-accent-link-on-dark`.
   - Legal note: the product faces are OFL-licensed Plus Jakarta Sans in `public/fonts/PlusJakartaSans`. Emoji and unsupported glyphs use the platform fallback. Never bundle Apple font files.

### Product font map

The careers type hierarchy is the app-wide source for web and native WebView
content. Use `--font-app-display` and `--font-app-body` for product text, and
`--font-app-mono` for uppercase metadata and code. The shipped faces are 400,
600 and 700, in normal and italic styles.

| Placement | CSS weight | Shipped face |
| --- | ---: | ---: |
| Hussh wordmark, page H1, section heading | 600 | 600 |
| Header navigation and agent tabs | 550 | 600 |
| Highlighted hero phrase | 700 | 700 |
| Primary CTA and button label | 650 | 700 |
| Paragraph, card title, FAQ question, job-detail heading, footer copy/link | 400 | 400 |
| Form label and pay amount | 600 | 600 |
| Uppercase section label, footer column heading, copyright | 400 system monospace | platform |

Keep the **role** distinction: a section heading is semibold, while a card
title or FAQ question can be regular even when marked up as a heading. Use the
semantic roles in `components/app-ui/typography.tsx` rather than applying a
weight by element name alone. Technical code and third-party email remain in
their appropriate portable font stacks.

## Typography and CTA contract

This contract is mandatory for One Location, Connect, their sheets, dialogs,
drawers, empty states, and responsive variants. It standardizes hierarchy and
action composition without changing the Foundation color system.

1. Use semantic typography roles from `components/app-ui/typography.tsx`.
   Screen titles, section labels, row labels, helper copy, button labels, compact
   button labels, and eyebrows must not be recreated with route-local arbitrary
   font sizes or weights.
2. Text buttons use exactly three interaction sizes:
   - `compact`: a 44px target with the compact 15/20/650 label (shipped 700 face). Use for dense
     row and toolbar actions.
   - `standard`: a 44px target with the standard button label. Use for ordinary
     actions, retry controls, secondary actions, and pagination.
   - `prominent`: a 50px target. Reserve it for the final commitment in a flow,
     such as Start sharing, Send request, Save, Create, Join, or Check in.
3. Icon-only actions use `icon-touch` (44px). A visually smaller icon control is
   allowed only when its invisible hit area remains at least 44 by 44 pixels.
4. Button labels never wrap. If a label cannot fit, widen the action, stack the
   group, shorten the copy, or move a third action into a menu.
5. Use `FlowActionGroup` for two-action and three-action decisions:
   - phone: full-width stack, secondary first and primary last;
   - tablet/desktop: content-width row, secondary left and primary right;
   - narrow sheets and cards may opt into an always-stacked group;
   - a third low-priority action is tertiary, not a third competing filled CTA.
6. Selection-driven flows show a `FlowSelectionSummary` immediately above the
   final action. It states what will be acted on (people, duration, destination,
   or other committed value) before the prominent CTA becomes the decision.
7. Disabled primary actions retain their position and label. Put one concise
   explanation next to the action instead of hiding it or silently changing the
   hierarchy.
8. Responsive action groups are authored once. Do not render separate mobile,
   tablet, and desktop button trees; CSS layout changes the composition while
   DOM order and semantics remain stable.

## Guardrails

Use these commands from `hushh-webapp`:

```bash
npm run verify:design-system
npm run verify:cache
npm run verify:docs
```

What they enforce:

1. `components/ui` folder purity and stale-import protection.
2. Strict registry parity for registry-backed UI files.
3. Cache mutation coherence hooks.
4. Documentation/runtime contract parity.

## Regeneration Workflow

When updating registry-backed components:

```bash
npx shadcn@latest add accordion alert-dialog avatar badge breadcrumb button card carousel chart checkbox collapsible combobox command dialog drawer dropdown-menu input input-group kbd label pagination popover progress radio-group scroll-area select separator sheet sidebar skeleton sonner spinner table tabs textarea tooltip --overwrite
```

After regeneration:

1. Re-run all verification commands.
2. Keep Morphy wrappers compositional and API-stable.
3. Update docs only when rules actually change.

## Repo-Owned Skills

Project-local UI skills live in `.agents/skills/`:

1. `frontend`
2. `frontend-design-system`
3. `frontend-architecture`
4. `frontend-surface-placement`
5. `frontend-native-surface-mapper`
6. `morphy-ax`

These skills must stay aligned with this document, `frontend-ui-architecture-map.md`, and the runtime verification commands.

Morphy UX owns reusable visual primitives. The narrower `morphy-ax` spoke owns pure redacted agent-state derivation and compatibility; see [Morphy Agent Experience](./morphy-agent-experience.md).

## Settings Surfaces

The Profile page is the canonical settings implementation for the app.

Reference:

1. `hushh-webapp/components/app-ui/settings-ui.tsx`
2. `hushh-webapp/components/profile/profile-workspace-page.tsx`
3. [Profile Settings Design System](./profile-settings-design-system.md)
4. [App Surface Design System](./app-surface-design-system.md)
5. [App Surface Audit Matrix](./app-surface-audit-matrix.md)

Use that companion doc when building any Apple-like settings surface so spacing, grouping, responsive behavior, and action-row semantics stay consistent.

Body section headings are not page headers. `SectionHeader` and `SettingsGroup` must use compact accessible headings above row text, below page-title scale, and independent from global `h1`/`h2` element rules. `SettingsGroup` must keep eyebrow text inline with the section title and avoid a separate eyebrow/title/description three-line stack inside page content.

## Lean Route Headers And Responsive Lists

Signed-in routes use `AppPageHeaderRegion` with the shared `PageHeader`: a compact title, an optional single-line description, and no route-local hero or duplicate agent selector. A registry-resolved customer mark may appear as the shared header's right-aligned action only when it identifies the record currently being managed; keep its asset path in the public CRM logo registry, not in route code. RIA uses the same shell and resolves its accent through the Foundation `--app-accent-*` family.

Finance follows the Location agent-workspace geometry: `AppPageShell` at the
`agent` measure and one shared outer gutter. Market, Portfolio, and Analysis
are query-selected content inside `/one/kai`; the route body owns one stable
agent `PageHeader` followed by the registry-backed `TopShellTabs` rail. The
fixed top shell keeps only navigation, and a tab may own only an assistive
heading inside its swipe panel.

Persistent top chrome uses one pixel-anchored neutral canvas dissolve in
`components/app-ui/ambient-chrome-mask.tsx` across plain and attached-tab
shells (`44px` dissolve window starting midway through the lowest active header
or segmented tab row and dissolving across a `22px` trailing skirt below it,
matched in length on Agent `One` Chat). Bottom navigation and the Agent Bar
remain separate floating controls; no full-width bottom mask fades the page
behind them. This applies uniformly across Web, Mobile Web, Native iOS
WKWebView, and blur-free Native Android WebView.

Persistent chrome text and icons inherit the neutral theme foreground through
`currentColor`; do not pin descendant `text-foreground` or
`text-muted-foreground` classes. Generic icons come from the canonical
`@/components/icons` Phosphor registry and preserve their native viewBox and
weight. Use the registry's regular outline weight for capabilities and utility
icons, without translucent interior shading; do not add per-surface stroke
overrides. Key aliases share the neutral outline and blue accent pinpoint used
by password fields.

Location, Finance, Consent Center, and RIA route bodies render equal fixed
tracks from the central registry below their module headers. The fixed top
shell does not duplicate them; public Explore remains the fixed-shell tab set.
Every paired pager consumes the same registry definition.

`TopShellTabs` and `SegmentedTabs` keep distinct navigation semantics but share
one Morphy visual anatomy: a quiet neutral rail, one moving solid selection
surface, readable active/inactive labels, and the same focus and motion
grammar. Location is the visual reference for every tab set; route-specific
underlines, borders, and alternate active pills are prohibited.

Selected labels use `--app-accent` in both light and dark mode, including
Location, Connect, and Consent Center. Label typography must preserve that
selected colour rather than override it with the neutral text token. Dense
four-tab strips keep every label readable at the supported phone widths.

`SwipeViews` (`@hushh/morphy/ui/swipe-views`) is that paired pager and the
one canonical primitive for any route or panel with more than one
locally-selectable content view, whether the selection is query-backed
(Finance, Location, Consent Center, the Analysis workspace's Debate/Summary/
Detailed split) or purely local state (Marketplace, Profile's PKM Agent Lab).
It keeps every pane mounted (`aria-hidden`, never unmounted) and reports
selection in two stages — `onSelectionChange` fires immediately for the
visible selection pill, `onSelectionCommit` fires after the drag settles for
the URL or state write that should not sit in the pointer/scroll hot path.
Use `panelInset="page"` only when a surrounding layout intentionally cancels
its own gutter. Use `panelInset="none"` when the shared route shell already
provides normal padding (Finance, Location, Marketplace, Profile, Analysis,
and Consent Center). Do not build a new
swipeable-pane implementation, and do not reach for the stock shadcn
`components/ui/carousel` for tab content — `SwipeViews` is the only one with
the tab-selection swipe-progress sync (`lib/navigation/top-shell-tab-swipe-progress.ts`)
that the registered rail's pill relies on.

Motion has one standard content-enter expression across One and every
specialist surface: opacity `0 → 1`, vertical settle `8px → 0`,
`--motion-page-enter-duration`, and `--motion-ease-emphasized`. The shared
GSAP route/async-mount hook owns automatic semantic mounts; `.motion-step-enter`
is the matching declarative utility for controlled component and layout swaps.
Do not create a second route-transition engine or shorten a component-local
fallback into a separate motion language. High-churn rails, tables and virtual
lists opt out of automatic enters with `data-no-auto-fade="true"` on their
owning container and may animate a stable layout root only. A
virtualizer owns each row's positioning transform; page-enter must never tween
or clear that transform when scrolling mounts a new row. Verify virtual lists
with the page-enter observer active, including selection and scroll reversal.

`SettingsGroup` and `SettingsRow` are the standard responsive list system for Profile, agents, and Connected Systems. Groups use the compact utility radius, inset separators, text truncation, and mobile-stacked trailing controls. Do not make a desktop `DataTable` the only way to operate a narrow route.

## Layer Ladder

Every floating primitive in `components/ui` takes its z-index from the
`--z-*` tokens declared at the top of `app/globals.css`, never from a literal.
The order is: persistent chrome, then sheets and drawers, then dialogs, then
the Location onboarding takeover, then the system banner, then the transient
tier (menus, popovers, selects, comboboxes, tooltips). Transient surfaces
portal to `<body>`, so the ladder is the only thing that decides whether a
menu opened inside a sheet is visible; when the dialog tier was lifted above
sheets and the transient tier was left at its shadcn defaults, every dropdown
inside the profile pane rendered behind the pane. `__tests__/ui/layer-order.contract.test.ts`
pins the token order and which primitive consumes which token, and
`e2e/profile-pane-layer-order.spec.ts` proves the browser stacks them that way
by opening the Accent picker inside the pane. A surface that must sit above a
sheet passes a higher token, never a fresh number.

## Bounded Managers And Decision Sheets

Tabbed managers with a dense row rail (including Consent Center) keep their list
surface within the available viewport between the shared top tabs and bottom
chrome. The toolbar and pagination are fixed inside that surface; only the row
rail scrolls with `overscroll-contain`. Keep server pagination authoritative and
reachable, rather than expanding a page of rows beyond a mobile viewport.

Consent request review uses `AdaptiveDetailSurface`/`SettingsDetailPanel` as the
single record-detail owner. On mobile, a direct decision may opt into the
canonical bottom `SheetContent` transport: it retains the drag handle, scroll
handoff, velocity dismissal, focus, Escape, and outside-click behavior. Such a
sheet may omit the redundant X only when those paths remain available. Its body
is a flat key/value definition list followed by the decision controls—never a
second `Request details` heading, explanatory subheader, or nested detail card.
Canonical detail headers use the Morphy active glass material and standard blur
token across dialog, drawer, and sheet transports. Decision actions stay direct
under the request details; do not add a `Your decision` heading, helper copy,
or a second rounded card around Allow/Don't allow.

Counterparty identity media uses the supplied image when available; the fallback
is a compact type-specific glyph with initials inside a token-based, theme-safe
well. Do not use light-only hard-coded brand hues, favicon inference, or status
color as the sole identifier.

CRM field editors use one responsive table surface, never a second settings
card or an `Information` heading. Put field view, schema refresh, and record
refresh in one compact toolbar; keep reset and the one red icon-only destructive
control together at its trailing edge. The field/value columns must fit the
route width without horizontal action-column scrolling, editable rows use a
compact right-aligned trailing edit control, and pagination fixes the table to
the selected row count. While an explicit record refresh is in flight, withhold
the editable values until the read settles. Never render a second leading trash
icon or a wrapping raw record identifier.

Data-table pagination uses two symmetric paired groups: rows-per-page with its
visible range, and current-page status with its page-jump controls. The shared
bottom ambient material stays inside the measured fixed chrome footprint; its
blur is clipped by the same edge dissolve as the tint and must never extend over
the final route component.


## Document + PDF Artifact Contract (canonical)

Document generation has **exactly one lane**. `app/globals.css` is the single source of
truth for tokens; the PDF pipeline reads it rather than restating it, so a token change
reaches documents without a second edit.

| Concern | Canonical path |
|---|---|
| Portable artifact procedure | `.agents/skills/pdf-artifact-generation/SKILL.md` |
| Codex routing + curation | `.agents/skills/founder-brief-curation/SKILL.md` |
| Claude discovery bridge | `.claude/skills/pdf-artifact-generation/SKILL.md` |
| Formatter + theme contract | `hushh-webapp/packages/morphy/src/tokens/pdf-document-formatter.mjs` |
| Exporter (CLI) | `hushh-webapp/scripts/reports/export-markdown-pdf.mjs` |
| Design tokens | `hushh-webapp/app/globals.css` |
| Design system rules | this document |

### The four themes

Two Foundation grounds crossed with two accents. These names are a **published contract** —
documents already in circulation name them, and the DocuSign document is
`molten-gold-light` — so they may not be renamed without migrating those call sites.

| Theme | Ground | Accent | Accent source in `globals.css` |
|---|---|---|---|
| `light` | light | iOS Blue | `:root` |
| `dark` | dark | iOS Blue | `:root` + every `.dark` block, merged in order |
| `molten-gold-light` | light | Molten Gold | `html[data-accent="gold"]` |
| `molten-gold` | dark | Molten Gold | `html[data-accent="gold"].dark` |

```bash
cd hushh-webapp
node scripts/reports/export-markdown-pdf.mjs \
  --input <doc.md> --output <doc.pdf> \
  --theme light|dark|molten-gold-light|molten-gold \
  --profile technical|partner|founder|executive
```

Guard: `hushh-webapp/__tests__/morphy-ax/pdf-theme-canon.test.ts`. It drives the **real**
`resolveFormatter`, not a copy — an earlier version reimplemented the resolution logic and
passed against broken code, which is how the `dark` theme stayed broken through every
prior run. `scripts/ops/verify_pdf_artifact_contract.py` additionally protects the
canonical skill and both platform bridges from drifting back into separate procedures.

### Full-bleed executive cover

An executive cover is assigned to the named `pdf-cover` A4 page, which has zero physical
page margin. The shared exporter keeps ordinary reading margins on all other pages and
lets CSS, not global browser margin options, own that geometry. A cover must be the first
semantic block and be immediately followed by `<!-- pdf:page-break -->`; a white perimeter
or corner bar around its dark ground is a release blocker.

### Monthly executive calendar

Monthly executive reports use the shared `pdf:table=calendar-list` semantic, rendered as a
source-linked local-date progress list rather than a generic table or dense month grid. It is
calendar-ready only when every date falls within the stated local IANA timezone/month and nearby
prose defines the event measures.
The timezone must be explicit; a PDF artifact must never fall back to UTC or its build machine's
timezone for calendar labels. Individual delivery reports give each person a dedicated progress
list; an organisation calendar never substitutes for that evidence. The seven-day
`pdf:table=calendar` semantic remains available only when its spatial view is materially useful.
The
portable collector and monthly cadence live under
`.agents/skills/pdf-artifact-generation/`; calendar event density is never a proxy for hours,
compensation, or individual performance.

### One portable artifact contract

The historical `morphy-pdf` alias is retired. Every coding tool uses
`.agents/skills/pdf-artifact-generation/` and the same Foundation formatter.
A host discovery link cannot introduce another renderer, stylesheet or token vocabulary.

### Connect and Location workspace typography

Connect v14 is owned by `hushh-webapp/packages/morphy/src/ui/connect-type-scale.module.css`.
`ConnectTypeScale` marks the page with `data-connect-type-scale="page"` and supplies
an opt-in React presentation context. Dialog, sheet, drawer, popover, menu, select,
and tooltip content repeat that scope on the real portal host. Location's route
layout covers map, check-in, public invite/view/request routes as well as the main
workspace. Profile previews preserve the initiating presentation in their existing
in-memory visit state. Contact feedback captures the scope when the action starts;
route presence must not restyle unrelated global notifications.

Rows use 14/21/550, supporting text 12/18/400, sections 14/22/600, form labels
15/22/550, compact actions 12/18/550, and dialog titles 20/28/600 (size/line/weight).
Options a person taps inside a card (duration ladder and Custom wheel, Reason
picker) use `data-connect-role="duration-option"` or `"choice-option"`: 14/21/550.
A flow's step eyebrow ("Step 2 of 2") is supporting text: 12/18/400 in the product
font, not the shared monospace eyebrow, inside a Location scope.
Inputs use 16/22 through 620px and 14/22 above it. Geometry, focus rings, hover,
disabled behavior, destructive treatment, and touch targets remain owned by the
existing shared controls. Specialized display numerals and icon glyphs retain
their display roles. Outside the opt-in scope, shared controls retain their
existing typography.

Verify with the Connect grid, Circle invitation picker, and SMS browser suites;
the picker checks the 620/621 breakpoint and selected state in a real portal.

## Core Color Tokens, Interactive Event States, and A2UI Governance

Every interactive primitive across Core UI (`components/ui/*`), Morphy UX (`packages/morphy/src/*`), Shell surfaces (`components/app-ui/*`), and Agent UI (`components/a2ui/*`) shares one token and event state contract anchored in `hushh-webapp/app/globals.css`.

### 1. Core Accent and Surface Token Matrix

| Role | Light Blue (default) | Dark Blue | Light Molten Gold | Dark Molten Gold | Intended surface |
| --- | --- | --- | --- | --- | --- |
| `--app-accent` | `#007aff` (`#0071e3` chat) | `#007aff` (`#0a84ff` chat) | `#d4a574` | `#d4a574` | Solid primary CTAs, Send/Stop pills, active badges |
| `--app-accent-hover` | `#0070ea` (`#0066d6` chat) | `#0070ea` (`#409cff` chat) | `#c79a5e` | `#e0b382` | Fine-pointer hover state on solid accent controls |
| `--app-accent-fg` | `#ffffff` | `#ffffff` | `#ffffff` | `#1d1d1f` | Text and icons rendered on solid `--app-accent` fills |
| `--app-accent-tint` | `rgba(0, 122, 255, 0.10)` | `rgba(0, 122, 255, 0.15)` | `rgba(212, 165, 116, 0.10)` | `rgba(212, 165, 116, 0.15)` | Ghost hover washes and subtle tinted accent fills |
| `--app-accent-surface-strong` | `#d4e5ff` (`#d7ebff` chat) | `rgba(0, 122, 255, 0.24)` | `#efe4d2` | `rgba(212, 165, 116, 0.20)` | Fine-pointer hover on tinted/fade accent pills |
| `--app-neutral-fill` / `-strong` | Neutral glass step 1 / 2 | Dark neutral step 1 / 2 | Neutral glass step 1 / 2 | Dark neutral step 1 / 2 | Secondary, outline hover, and subdued utility buttons |
| `--app-focus-ring` | `--app-accent-ring` | `--app-accent-ring` | `--app-accent-ring` | `--app-accent-ring` | Keyboard `focus-visible` ring (never removed) |

### 2. Interactive Event State Contract

All interactive controls MUST honor the following six event states without stacking duplicate layers:

1. **Rest:** Crisp geometry (`rounded-full` for pills/buttons, `rounded-[8px]` for compact row action pills, `--app-card-radius-*` for cards) with zero decorative drop shadows on flat chrome.
2. **Hover (fine-pointer only):** Gate hover backgrounds behind `[@media(hover:hover)_and_(pointer:fine)]:hover:*` so touch devices never suffer sticky hover artifacts. Solid accent buttons darken to `--app-accent-hover` while preserving `--app-accent-fg` contrast; never let a base `ghost` or neutral glass rule override a solid accent fill.
3. **Active (Frame-1 `0ms` press):** Apply `active:enabled:duration-0` with crisp opacity feedback (`0.84` to `0.86`) plus a single clipped press ripple when enabled. No spring bounce or scale jitter on navigation or repeated row controls.
4. **Focus-visible:** Paint a clear `focus-visible` ring using `--app-focus-ring` (or `--app-accent`) with inset containment inside clipped rows.
5. **Disabled:** `pointer-events-none` and calibrated muted contrast (`opacity-50` or neutral disabled fill) with zero hover reaction.
6. **Open / Selected:** Menu triggers and segmented options hold a steady elevated neutral or accent surface (`data-[state=open]` / `aria-selected`) without adding a second outer halo.

> [!IMPORTANT]
> **Zero Double-Halo and Hover-Specificity Invariant:** Never compose a button variant that emits a `[@media(hover:hover)_and_(pointer:fine)]:hover:bg-*` rule underneath a caller that tries to override it with plain `hover:bg-*` or wraps a second inner hover pill. Use `Button variant="bare"` for composite icon wrappers (such as chat history row action menus) and Morphy custom fills, and use `ShellActionSurface variant="accent"` for solid accent shell triggers (such as Chat Send/Stop and Conversation Send).

### 3. Product Typography and Font Licensing

- **Product UI typeface:** Self-hosted `Google Sans Flex` variable font (`public/fonts/GoogleSansFlex/google-sans-flex-latin-variable.woff2` and `google-sans-flex-latin-ext-variable.woff2`) licensed under **SIL Open Font License 1.1** (`public/fonts/GoogleSansFlex/OFL.txt`, zero Reserved Font Names), exposed through `--font-family-product: "Google Sans Flex", "Google Sans Flex Fallback", system-ui, sans-serif` with `<link rel="preload">` and metric-matched fallback metrics for zero layout shift. Continuous variable weights (`100` to `1000`) and optical sizing (`opsz 6..144`) keep UI headings, navigation chrome, and dense metadata sharp.
- **Monospace metadata and code:** System monospace stack via `--font-app-mono`.
- **Brand wordmark:** `Plus Jakarta Sans` remains self-hosted solely for the `HushhWordmark` vector SVG and legacy canvas export parity. Closed-license proprietary fonts (such as Product Sans) are strictly excluded from redistribution.

### 4. Overlay Scrims, Side-Pane Rails, and Tactile Ripples

- **Two-tier scrim contract:** Modal sheets (`Attach to One`, document sheets), modal dialogs, and modal popovers render the canonical scrim (`--app-scrim-color: rgb(0 0 0 / 0.24)` + `--app-scrim-filter: blur(4px)`) with zero scroll-lock horizontal shift (`body[data-scroll-locked]` locks `padding-right: 0` and `margin-right: 0`). Edge-anchored side panes (`ProfilePane`, `AgentConnectionsDrawer`, `OneAgentProfileSheet`) override locally to a clean dim-only scrim (`--app-scrim-color: rgb(0 0 0 / 0.22); --app-scrim-filter: none`) so sliding panels never pay full-screen blur wash overhead.
- **Unified `20px` side-pane rail:** Flush edge-anchored `430px` drawers (`12px` inner edge radius, zero floating outer gap) share one `20px` internal rail (`--app-side-pane-rail: 20px`) aligning Header Title, Identity Hero, Net Worth Score Card, Section Headings, Row Icons (`20px`), Row Titles (`52px`), and Hairline Dividers (`left: 52px` to `right: 20px`).
- **Tactile press ripples:** Core interactive controls (primary/accent buttons, `ShellActionSurface`, `SettingsRow`, `AttachSourceRow`, interactive model triggers, and composer controls) provide GPU-composited `<MaterialRipple>` with Frame-1 `0ms` active states and zero main-thread spring loops.

### 5. Frame-1 `0ms` Drawer and Sheet Responsiveness

- **Profile Pane:** Opening from any top-bar or chat trigger flips presentation synchronously on Frame 0 (never blocking on Next.js concurrent `useSearchParams` transitions), prewarms the retained DOM after short idle (`750ms`) or on trigger `pointerenter`/`pointerdown`/`focus`, and seats warm retained DOM immediately on Frame 0 with zero skeleton flash. Cold first opens preserve the 2-frame admission guard so FocusScope and slide frames stay smooth.
- **Chat History Sidebar:** Opens on a GPU-composited layer (`transform-gpu`, CSS layout/style/paint containment, zero permanent idle `will-change`) using shared sheet timings (`210ms` enter with `cubic-bezier(0.22, 1, 0.36, 1)`, `150ms` exit), deferring background list revalidation until after the opening glide settles when cached rows are already present. History lists stay chronological (`One` main stream, time buckets, and search) without smart auto-category pill strips.

### 6. Unified A2UI Component Governance

A2UI surfaces (`hushh-webapp/components/a2ui/*` and `hushh-webapp/lib/a2ui/*`) are a strict composition layer above Core UI, Morphy UX, and `app-ui`:

1. **Zero primitive forks:** A2UI action rows, form fields, selects, popovers, dialogs, charts, and tables render exclusively through `components/ui/*`, `packages/morphy/src/*`, and `components/app-ui/*`.
2. **Primary and semantic actions:** Primary actions resolve through solid `--app-accent` / `--app-accent-hover` / `--app-accent-fg` surfaces; destructive, secondary, outline, and ghost actions map 1:1 to `buttonVariants`. Inline interactive pills (`CitationList`, `TooltipHint`) inherit fine-pointer hover, `0ms` active feedback, and `--app-focus-ring`.
3. **Capability accents and semantic roles:** Surface cards map capability accents (`finance`, `ria`, `consent`, `mail`, `calendar`, `wallet`, `location`, `pkm`, `marketplace`, `browser`) and semantic tones (`action`, `success`, `warning`, `danger`, `people`, `neutral`) strictly through `lib/a2ui/theme.ts` and `SEMANTIC_ROLE_CLASSES` with zero ad hoc accent hexes.
4. **Device-only secret isolation:** `OtpField` and `PasswordField` stay strictly device-local via `secretRef` bindings and never serialize values into agent prompts or action logs.
5. **Turn-local lifecycle:** Ephemeral A2UI surfaces stay scoped to admitted turns and never leak private payloads into persistent history or unencrypted storage.
