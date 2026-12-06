---
name: frontend-design-system
description: Use when changing Hussh UI architecture, shared components, shell chrome, or styling rules inside the frontend owner family.
---
# Hussh Frontend Design System Skill
## Purpose and Trigger
- Primary scope: `frontend-design-system`
- Trigger on shared UI architecture, reusable surface primitives, shell chrome, styling rules, and design-system policy changes.
- Avoid overlap with `frontend-architecture` and `frontend-surface-placement`.

## Coverage and Ownership

- Role: `spoke`
- Owner family: `frontend`

Owned repo surfaces:

1. `hushh-webapp/components/ui`
2. `hushh-webapp/lib/morphy-ux`
3. `hushh-webapp/components/app-ui`
4. `docs/development/quality/design-system.md`

Non-owned surfaces:

1. `frontend`
2. `mobile-native`
3. `docs-governance`

## Do Use
1. Shared component, shell chrome, Morphy UX, and app-ui work.
2. Design-system rules that require docs or verification updates.
3. Reusable visual, layout, interaction, form, and copy primitives.

## Do Not Use
1. Broad frontend intake where the correct spoke is unclear.
2. Native plugin or mobile parity work.
3. Route-contract and package-convention work without a design-system rule change.
## Read First
1. `docs/development/quality/design.md`
2. `docs/development/quality/design-system.md`
3. `docs/development/quality/frontend-ui-architecture-map.md`
4. `docs/development/quality/app-surface-design-system.md`
5. `docs/development/quality/frontend-pattern-catalog.md`
6. `.agents/skills/frontend-design-system/references/design-review-kernel.md`
7. `docs/development/mobile/render-performance-charter.md`
8. `hushh-webapp/docs/ios-native-surface-adoption.md`

## Workflow
Hybrid iOS renderer, overlap and first-paint gates: `hushh-webapp/docs/ios-native-surface-adoption.md`. Verify changed overlay geometry against production-optimized CSS in the nearest browser layout test: development CSS and mocked rectangles cannot prove that independent transforms survive optimization. Keep a negative control for a reproduced displacement; do not weaken native geometry admission to conceal a web-layout defect.
1. Read design-system and frontend architecture docs before touching shared UI.
2. Decide the owning layer first: stock UI, Morphy UX, or app-ui.
3. Keep route-container ownership with shared shells.
4. Update docs or verification commands when the design rule itself changes. For native chrome, prove feasible layer composition and one renderer per control lifetime through the adoption reference; audit shared-family route coverage, computed CSS under negotiated capability states and transition frames. Bounded radio selectors share a primitive; route/swipe tabs retain their pager and routing owner, not a second selector authority.
5. Keep persona-facing labels plain-language and route action ids aligned to One/Kai/Nav ownership. For One consent/vault copy, frame user-held knowledge/information as safewords and avoid generic `your information` onboarding language. Onboarding is One-first with downstream sub-onboardings (Kai/RIA/KYC): model every flow via the registry in `hushh-webapp/lib/navigation/onboarding-registry.ts` (One is the only account-scoped gate, reappearing only on reset/delete; subs are surface-scoped, independently re-enterable), gate on the authoritative store not the deprecated `kai_onboarding_required` cookie, and await server completion sync before navigating. See `docs/development/quality/one-onboarding-architecture.md`. Follow *Shell and navigation ownership* in `docs/development/quality/app-surface-design-system.md`: a `standard` route declares a breadcrumb, which is what mints its back control.
6. Keep consumer notifications, Email Helper rows, and background-task rows free of implementation diagnostics. Do not show `PKM`, manifests, schemas, tokens, thread ids, workflow ids, consent ids, hashes, timings, correlation ids, route names, raw errors, or dummy-save language outside developer-only surfaces.
7. For signed-in route shell, header, search/filter, or hover changes, verify shared `AppPageShell`, `PageHeader`, and app-ui interaction contracts before adding route-local chrome.
8. Use shadcn Sonner for transient success/error/loading feedback and shadcn AlertDialog for destructive confirmation. Do not add route-local inline error banners for row actions, saves, deletes, refreshes, or short-lived failures; reserve inline errors for stable page-blocking states. For async actionables that wait for a backend ack/status (deletes, resets, disconnects, sends), use the branded `morphyToast.promise` from `@/lib/morphy-ux/morphy` tied to the real action promise so one toast morphs loading -> success/error in place; never pair a manual loading toast with a separate success/error toast or fire success before the promise resolves. Confirmation buttons (`AlertDialogAction`/`AlertDialogCancel`) carry the shared Material ripple from `components/ui/alert-dialog.tsx`; do not swap them to the plain `@/components/ui/button` or strip the ripple host. See the Consumer Copy Contract and Ripple Ownership and Clipping sections in `app-surface-design-system.md`.
9. When changing approval-gated Email Helper drafts or preview templates, use the canonical `agent_kyc.approved_disclosure_formatter.v1` client renderer in `hushh-webapp/lib/services/one-kyc-approved-disclosure-renderer.ts` through the strict-ZK service. Do not hand-roll route-local email HTML, and keep plaintext/HTML output derived from the same render model.
10. Gmail-safe dense information tables must live in an inline-styled horizontal scroll wrapper with a fixed/minimum table width. Do not squeeze holdings or financial tables into mobile width if that causes overlap, truncation, or unreadable numeric columns.
11. Signed-in Email Helper, PKM, and consent UI proof must use the reviewer-mode vault-owner identity resolved from runtime env. Do not treat counterparty labels, copied recipients, thread ids, or admin fixtures as the active information owner.
12. Profile sharing controls must present the three visibility postures as plain language: `Private`, `Ask first`, and `Available by default`. Do not show `visibility_posture`, `default_available`, `scope`, `manifest`, `registry`, or `non-consented export` in consumer copy.
13. Review composition, hierarchy, responsive layout, interaction, form geometry, copy, contrast, and accessible semantics through `design-review-kernel.md`. Apply its readability, predictability, cohesion, and coupling lenses to the implementation; challenge asymmetric or noisy UI before shipping.
14. Form controls have an explicit shared contract: `Input`, `InputGroup`, `Textarea`, `SelectTrigger`, `CommandInput`, and combobox field shells use `--app-input-radius`; compound controls keep inner inputs square. Use `--app-form-field-gap`, `--app-form-related-gap`, and `--app-form-section-gap` for label, related-action, and section rhythm. A secondary recovery link may be visually small but must retain a transparent 44px hit area. Credential fallback groups keep the “Can’t get in?” descriptor on one centered line and all available quiet actions on the next centered row inside a capped form measure; separate multiple actions with middle-dot separators and use no second primary CTA, pill, column, or vertical divider. If only one action is available, keep it as the single centered element without a separator. Use `--app-form-section-gap` for the larger pause after the primary unlock action and `--app-form-related-gap` to keep the descriptor close to its action row. Keep visible text close to the descriptor and avoid pill padding, `self-start` offsets, or left-anchored rows. Recovery, alternate unlock, and Sign out share the same quiet escape row when present.
15. Match all standalone buttons, pill triggers, and icon controls to the gold-standard flat-control recipe owned by the agent bar, bottom nav, and top-app-bar buttons. Reuse `ShellActionSurface` (`SHELL_ICON_BUTTON_CLASSNAME` / `SHELL_PILL_TRIGGER_CLASSNAME`) rather than re-deriving `rounded-full` + `bg-black/[0.05] dark:bg-white/[0.07]` + flat hover/press per surface. Sibling controls in one group must share one `morphy-ux` effect (do not mix `glass` and `fade`). See the Control Surface Contract in `app-surface-design-system.md`.
16. Enforce the Pixel Grid And Symmetry Contract in `app-surface-design-system.md`: shared start lines and fixed launcher tracks, centering a finite roster but left-anchoring a larger collection. Route headers use the lean shared `PageHeader`; `SettingsGroup`/`SettingsRow` own responsive insets. Never stretch a few icons across a wide card or duplicate route chrome.
17. Give every modal floating surface the shared backdrop thump. Dialogs/sheets/drawers/command palette/vault dialog inherit it from `DialogOverlay`; modal popovers opt in with `PopoverContent withBackdrop` (renders `data-slot="popover-scrim"` animated by the shared `overlay-scrim-*` keyframes). Do not hand-roll per-surface scrim opacity, blur, or duration. Bottom navigation is the four-item signed-in sequence `Chat`, `One`, `Connect`, `Feed`, with `Chat` rooted at `/`; App-wide Search is disabled and archived; Finance/RIA contextual tabs are route-driven inside the unified top shell, never route-local or bottom-navigation tabs. Profile is the rightmost signed-in top-bar control with the shared image/generic fallback. The voice control is a narrower slot in the same bottom surface, with no divider, nested material, or chat-overlay launcher. There is one route-motion owner: `useRouteTransition`, mounted once in `app/providers.tsx`. It captures route content through browser View Transitions while shell controls stay live, with a CSS fallback; contextual selections stay instant. Keep synchronous History writes under the current committing intent until settlement. Never add a parallel per-route engine or replay entrances on retained content. Popover portals need one DOM-backed child each so Radix can observe dismissal. Ordinary sheet openers use the shared registered trigger so dismissal restores focus. Keep hook timers and CSS motion tokens aligned. See the Overlay Backdrop Contract and Bottom Navigation Contract in `app-surface-design-system.md` and the Route transitions section in `lib/morphy-ux/README.md`.
18. Agent Chat and portfolio import streaming surfaces use `components/app-ui/stream-progress-panel.tsx` as the shared primitive. Active assistant stream panels must be full-width, progress/thinking/response sections stay distinct, marketplace opportunity accordions preload when possible, and mobile chat history drawers use shared glass chrome rather than flat white desktop panes. Composer `+` attachment menus use a single modular trigger (`Popover` on desktop, grouped `Sheet` on mobile, `ConnectorBrandMark` for Drive, and one shared `ComposerAttachmentChip` across attachment types) with no standalone sibling camera icon outside `+`. Scroll-compacted bottom composers must reveal and focus on first tap without capture-phase focus interception; header presence avatars expand directionally on upward scroll anywhere in a thread; and every restored transcript item and structured card renders inside an isolated error boundary with `ChunkLoadError` recovery so a bad record or deploy skew never crashes `GlobalError`. In-flow Chat banners and notification prompts mount inside the header-padded transcript clearance region (never as a bare sibling immediately after an `absolute`/`fixed` floating header), drop outer horizontal gutter padding when already inside a padded column, and mobile drawer headers never repeat `Chats` beneath a pinned row. See the Agent Chat Stream Surface Contract in `app-surface-design-system.md`.
19. Batch geometry and style reads before publishing chrome changes; do not invalidate style between measurements. New content and deliberate wizard steps may use the shared `.motion-step-enter` utility (`app/globals.css`, motion tokens, reduced-motion safe). Retained tabs and restored transcripts stay visible immediately. Never stack content fades beneath a parent entrance or pager, or add ad-hoc `animate-in fade-in slide-in-* duration-N`. Dark chrome tints (bar glass, chrome-glass-surface, morphy-app-bg, route palettes like `--one-bg`/`--one-card`) derive from `color-mix(in oklab, var(--background) N%, transparent)`, never hardcoded `rgb(28,28,30)`/`#1c1c1e` (lighter than true `--background` = milky band / "double card" partition). Full-window mobile drawers whose outer container owns top safe-area padding must keep inner header rows transparent on the shared canvas so no lighter wash starts below the status bar and makes the status-bar band read darker. Visualizations are honest: sparklines only from real series scaled to their own min/max, degraded rows get a `Delayed` chip + flat dashed baseline, never invented always-green paths. Drawer flows (vault unlock) keep ONE surface: no opaque card inside `DrawerContent` (morphy `Card effect="fill"` needs `!bg-transparent`).
20. Frame pacing and `0ms` Frame-1 tactile feedback are contracts, not audits: follow `references/render-performance-kernel.md` (`0ms` `pointerdown` GPU ripple/press scale with zero touch-hold timers or DOM `MutationObserver` wrappers, zero pre-paint `startViewTransition` holds, transform/opacity only, leaf composer state isolation, `CHART_ANIMATION_ACTIVE`, the `--z-*` ladder) and ship shell/sheet/streaming changes with probe numbers.
21. Initial source/import decisions are short task selectors, not dashboards: use `PageHeader` plus one `SettingsGroup`/`SettingsRow` list at the reading measure. The first mobile viewport must contain the choices and deferral action; do not add badge clusters, drag-and-drop panels, duplicate CTA buttons, or a setup-terminal action until the user completes or defers a source choice.
22. Ambient shell material has one owner: `AmbientChromeMask` and `lib/morphy-ux/ambient-chrome.ts`; both edges render on desktop/mobile with no route gradients or second engine. The top mask spans resolved shell height, stays solid through the `bar-with-tabs` underline, and stops there with a hard edge: the top has no fade band or gradient tail. Use the route-layout body-offset contract for additional reading space; never add a second mask or route-local gradient.
23. Finance is one query-tabbed One workspace: Profile's `AppPageShell width="reading"` owns the gutter and the top shell owns tabs; render one primary `PageHeader`, never route-local tabs, second fixed headers, or a wider dashboard canvas.
24. **Single Canonical Tab Grammar, Side-Pane Space Efficiency & Theme Order:** Every signed-in hub, card, modal, and side drawer (`Connect`, `Finance`, `Calendar`, `Location`, `Wallet`, `Consent`, `Circles`, and `One` Profile `Activity / Tasks / Profile`) uses the canonical `Connect` segmented strip (`36px` `rounded-[10px]` track, `rounded-[8px]` elevated active pill, `--app-accent` active label, GPU `translate3d` glide). Quiet inline filter chips are reserved strictly for genuine sub-filters. Never mutate tab bar style, layout geometry, or drawer width when switching sibling tabs. Mirrored left/right drawers (`430px` flush desktop width, shared `side-pane-surface.ts` GPU timing, immediate `pointerdown` activation with trailing-click dedup) use a compact inline header on the unified `20px` rail, a single flat canvas (zero card-inside-card nesting), and zero `both-edges` scrollbar gutter waste. Keep full verbose `Action logs` runs and durations intact inside `One` Profile `Activity` for diagnostic visibility while enforcing crisp alignment. Every persistent bottom dock maintains equal twin `48px` Agent Bar (`44px` hit targets with `36px` concentric bookend orbs, `24px` capsule ends) + `4px` gap + `48px` bottom navigation pill across both mobile stacked and desktop inline styles (`0px` breakpoint height drift). Every web, native, and labs theme selector orders options `Light | System | Dark` with `System` centered.
## Handoff Rules
1. Broad or ambiguous frontend work routes back to `frontend`.
2. Route contracts or verification ownership route to `frontend-architecture`.
3. File placement or layer ownership routes to `frontend-surface-placement`.
4. Cross-domain scans start with `repo-context`. Hybrid native shell changes follow the complete-composition inventory in `hushh-webapp/docs/ios-native-surface-adoption.md`: authored adapters, not DOM inference; verify overlapping menus/forms/query panels as a family.
## Required Checks
```bash
cd hushh-webapp && npm run verify:design-system
cd hushh-webapp && npm run verify:render-performance
cd hushh-webapp && npm run verify:cache
cd hushh-webapp && npm run verify:docs
cd hushh-webapp && npm run typecheck
```
