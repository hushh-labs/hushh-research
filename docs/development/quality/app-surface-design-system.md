# App Surface Design System

## Visual Context

Canonical visual owner: [Quality and Design System Index](README.md). Use that map for the top-down system view; this page is the narrower detail beneath it.

This document is the canonical contract for app-facing surfaces across Kai, RIA, Marketplace, Consent, and Profile.

Profile remains the reference implementation for settings rows. This document expands that language into the broader page-shell, header, and content-surface system.

## Visual Map

Tokens in `globals.css` feed one shell composition, which feeds shared
primitives. Route surfaces consume primitives and never re-derive the recipe.

```mermaid
flowchart TB
  subgraph tokens["Token layer: hushh-webapp/app/globals.css"]
    accent["--app-accent family<br/>iOS Blue default, Molten Gold opt-in<br/>lib/theme/accent.ts"]
    metrics["--app-shell-reading, -standard, -expanded<br/>--top-shell-reserved-height, --page-top-start"]
    surfacetok["--app-card-surface, -shadow, -radius, -border<br/>--ambient-chrome top and bottom"]
  end

  subgraph shell["Shell layer"]
    frame["AppShellFrame + AmbientChromeController<br/>app/providers.tsx"]
    top["AppTopShell: hidden, bar, bar-with-tabs<br/>components/app-ui/top-app-bar.tsx"]
    page["AppPageShell and FullscreenFlowShell<br/>components/app-ui/app-page-shell.tsx"]
    bottom["AppBottomShell: bottom nav plus Agent Bar<br/>components/app-ui/app-bottom-shell.tsx"]
  end

  subgraph primitives["Shared primitives"]
    surfaces["SurfaceCard, SurfaceStack, SurfaceInset<br/>packages/morphy/src/ui/surfaces.tsx"]
    control["ShellActionSurface + MaterialRipple<br/>components/app-ui/shell-action-surface.tsx"]
    headers["PageHeader, SectionHeader<br/>components/app-ui/page-sections.tsx"]
    settings["SettingsGroup, SettingsRow, AdaptiveDetailSurface<br/>components/app-ui/settings-ui.tsx"]
    feedback["morphyToast, DialogOverlay scrim<br/>AppStreamPanel"]
  end

  subgraph nav["Navigation contract: hushh-webapp/lib/navigation"]
    bottomnav["app-bottom-nav.ts, top-shell-back.ts"]
    routecontract["app-route-layout.contract.json"]
  end

  routes["Route surfaces<br/>/one/kai, /one/consent, /one/feed, RIA, Profile, Marketplace"]

  subgraph gates["Enforcement"]
    gaccent["npm run verify:accent-tokens"]
    groutes["npm run verify:routes"]
    gcache["npm run audit:cache-coherence"]
  end

  accent --> frame
  metrics --> frame
  surfacetok --> frame
  frame --> top
  frame --> page
  frame --> bottom
  top --> control
  bottom --> control
  page --> surfaces
  bottomnav --> bottom
  routecontract --> page
  surfaces --> headers
  surfaces --> settings
  surfaces --> feedback
  control --> routes
  headers --> routes
  settings --> routes
  feedback --> routes
  routes --> gaccent
  routes --> groutes
  routes --> gcache
```

## Agent Copy Ownership

The app uses the Hussh / One / Kai / Nav / KYC ontology from [../../vision/agent-ontology.md](../../product/principles/agent-ontology.md).

Rules:

1. Hussh is the platform and should not speak as a character in product UI.
2. One owns shared shell copy:
   - greetings
   - general empty states
   - memory framing
   - background-task notifications
   - specialist handoff copy
3. Kai owns finance copy:
   - portfolio analysis
   - market intelligence
   - investment debate
   - decision receipts
   - RIA/investor finance workflows
4. Nav owns privacy and consent copy:
   - consent requests
   - scope review
   - vault and key friction
   - deletion and revocation
   - suspicious-access or trust-state warnings
5. Route navigation action ids use `route.*`. The `nav.*` namespace is reserved for true Nav guardian actions, not navigation.
6. Email Helper owns approval-gated email replies:
   - plain-language information-needed state
   - selectable information sections
   - approval-gated drafts
   - sent-reply summaries
   - hidden workflow/writeback metadata
   - Gmail-safe plaintext and HTML generated through the shared client renderer
7. Local voice/action contracts must set `speaker_persona` to `one`, `kai`, `nav`, or `kyc` using the same ownership rules.
8. Actions executed by a specialist on behalf of One should set `delegate_agent_id` to the wired runtime specialist id while keeping public `speaker_persona` as `one`, `kai`, `nav`, or `kyc`.
9. Persona switching changes the workspace context. It does not change the top relationship agent; One stays the default shell voice.
10. Canonical app copy uses neutral voice descriptors. Do not encode celebrity references or personal numeric preferences in maintained UI copy or docs.

## Consumer Copy Contract

Persona-facing surfaces are for everyday users, not implementers.

Rules:

1. Use plain labels such as `Personal information`, `saved details`, `sharing`, and `access`.
2. Do not expose implementation terms in consumer UI, including `PKM`, `manifest`, `schema`, `export`, `token`, `runtime`, `debug`, `dummy save`, route names, correlation ids, thread ids, workflow ids, consent ids, hashes, timings, or raw provider errors.
3. Background notifications must summarize what the user can understand or do. Diagnostics belong in logs, metadata, developer routes, or an explicit debug-only view.
4. Error copy should explain the next user action. Keep low-level failure details out of visible app text unless the route is explicitly developer-facing.
5. Route links from consumer notifications must point to consumer surfaces such as Profile, Personal information, Access Center, or the relevant workspace, not labs or raw explorer tools.
6. Row-level saves, deletes, refreshes, and short-lived failures must use the shadcn Sonner notification stack. Do not add inline route banners for transient row actions because they shift page layout and create loading bounce.
7. Destructive actions must use the shadcn AlertDialog confirmation pattern before mutation. Keep the in-flight state inside the dialog or the initiating row action, not as a page-level loader.
8. Async actionables (deletes, resets, disconnects, sends, and any mutation that waits for a backend ack or status) must surface a single branded loading -> success/error lifecycle through `morphyToast.promise` from `@hushh/morphy/ui/morphy`, tied to the real action promise. The toast stays in its loading state while the promise is pending and morphs in place to success or error once the ack lands. Do not hand-roll a `loading` toast plus a separate `success`/`error` toast, and do not fire a success toast before the promise resolves. Pre-flight guards that are not failures of the action itself (for example a required vault unlock) stay outside the promise as an `info`/`error` toast. Use `variant: "destructive"` for destructive actionables so the toast accent matches the action.
9. Email Helper draft previews must not expose raw information structure terms such as `changes`, `entities`, hashes, provenance, parser metadata, or internal ids. Use readable sections, facts, and tables from the approved render model.
10. Dense email tables, especially portfolios and holdings, should remain complete and readable on mobile through horizontal scrolling. Do not force all table columns to fit the viewport when that creates overlap.

## Concise Product Copy Contract

Signed-in product UI should feel minimal, calm, and easy to understand in a few seconds.

Rules:

1. Headlines should usually be 2-6 words.
2. Supporting text is optional. When present, keep it to one short sentence that helps the next action.
3. Button labels should usually be 1-3 words.
4. Do not repeat the same idea in the title, subtitle, row body, and button.
5. Do not explain what a visible control already communicates.
6. Prefer `View details`, `Request sent`, `Profile updated`, and similarly direct phrases over procedural copy.
7. Empty states should name what happens next, not describe the full system.
8. Use whitespace for hierarchy. Do not fill quiet space with helper text, badges, chips, or extra cards.
9. Preserve required compliance, consent, security, and destructive-action warnings, but write them as short user-facing decisions.
10. Every shared component should render concise copy by default so route screens do not solve clarity with local typography overrides.

## Shell and navigation ownership

The standard navigation is four layers, not one component. Every signed-in
surface uses all four, and a surface that skips one is the reason a back button
goes missing.

| Layer | What owns it | Where |
| --- | --- | --- |
| Persistent chrome | `AppTopShell` / `AppBottomShell`, mounted once above the route Suspense boundary | `hushh-webapp/app/providers.tsx` |
| Route mode (`standard`, `flow`, `redirect`, `hidden`, plus `persistentChrome`) | The route layout contract | `hushh-webapp/lib/navigation/app-route-layout.contract.json` |
| Container and width | `AppPageShell` with its header and content regions, or `FullscreenFlowShell` for a `flow` | `hushh-webapp/components/app-ui/` |
| Trail, back target, title | `resolveTopShellBreadcrumb`, then `resolveTopShellBackAction`, then `PageHeader` | `hushh-webapp/lib/navigation/top-shell-breadcrumbs.ts` |

The law, which holds for every signed-in route:

1. A screen has exactly **one** back control and **one** visible title. A
   nested route's last breadcrumb crumb is that title; an agent root may keep
   only an implicit `One` root to mint its back action and draw the visible
   title as its body `PageHeader`.
2. **The back control is derived from the breadcrumb, not from the page.** A
   `standard` route with no breadcrumb entry gets no back button and no native
   left-edge back gesture, on web and on device. Declaring the breadcrumb is
   therefore not decoration; it is how the route becomes navigable.
3. A `standard` route declares a breadcrumb, or carries an explicit
   `exemptionReason` in the route layout contract saying why it does not.
4. The top bar owns back. A route-local back button is reserved for a surface
   that genuinely sits outside the shared shell, and never appears alongside the
   shell's own.
5. A `flow` renders through `FullscreenFlowShell` and draws no back control of
   its own. Never hand-roll a full-height wrapper to clear the header; the top
   shell is the single authority for header clearance.
6. `shellVerification` in the route layout contract must name the file that
   really renders the primitives. When a shell moves into a client component,
   the declaration moves with it.
7. **A trail is never replaced on scroll.** A nested route keeps its back arrow
   and trail at rest and scrolled; the scroll-collapsed title chip only fills a
   bar with no trail (`resolveTopShellTitleSlot`). An agent root that owns a
   visible body heading suppresses that fallback chip, so its title remains in
   one place below the back-only bar. Nested pages whose trail already names
   the screen pass `titleVisuallyHidden` and draw the title once, in the bar.
8. Browser Back dismisses a Reset/Delete confirmation above Profile before
   moving the pane underneath. `useWebHistoryBack` registers during layout,
   delegates dismissal to the owning alert, and restores the original pane
   entry by history traversal. Cancel, Escape, and popup dismissal preserve
   the pane's metadata and existing Forward history.

`PkmSettingsShell` is not a second shell. It is a composition of exactly these
primitives, and surfaces that use it are conformant.

## Shell Contract

Agent workspace headings opt into `AppPageShell headerContentSpacing="compact"`.
Their next content or tab slot consumes `--page-header-section-gap` once: 0px
on phones and 6px from 640px upward. Nested hub stacks, body tab rails and
custom heading/action layouts use this same token instead of adding local
margins or padding. The 56px segmented rail retains its 10px inset above the
visible pill, giving a 10px/16px heading-to-pill gap. Calendar's connection
hero centers its action 24px below the heading. Its collage keeps a 420px cap
on mobile and grows to 480px from the desktop breakpoint. Unknown Calendar
connection evidence renders a neutral checking state; only confirmed
disconnection shows the connect hero. A failed check offers retry, and the
disconnect action uses `--app-destructive`. General page headers retain their
standard spacing.

1. The top shell is the single authority for header clearance.
2. The top shell is one public visual component with three route-declared
   modes: `hidden`, `bar`, and `bar-with-tabs`. A fixed-shell tab row cannot
   exist without its parent bar; agent-workspace rails live beneath their
   route-owned headers.
3. Standard routes must reserve top space through `--top-shell-reserved-height`, not raw `env(safe-area-inset-top)`.
4. Standard page roots own their own start spacing through `padding-top: var(--page-top-start)`.
5. Do not solve overlap by adding bottom padding to the fixed top bar or by inserting route-local spacer nodes above page content.
6. Shared page-shell wrappers such as `RiaPageShell` and consent/profile/Kai route roots must apply the same page-start token.
7. Raw safe-area math is allowed only for true fullscreen or overlay surfaces that do not participate in the normal shell.
8. Native iOS stays aligned with:
   - `ios.contentInset = "never"`
   - `SystemBars.insetsHandling = "css"`

The shared app scroll root also owns bottom clearance. Standard signed-in
surfaces reserve `--bottom-chrome-stack-height`; hidden-shell and onboarding
surfaces reserve the existing Agent Bar through
`--onboarding-agent-bar-clearance`. Route content must not reposition the Agent
Bar or recreate that safe-area calculation locally. Terminal setup actions stay
in normal flow and use the shared scroll tail so their final control can be
scrolled fully above fixed chrome on compact viewports. 9. Decorative glass fade is visual-only and must never add extra content spacing. 10. Signed-in app pages default to `compact` density through `AppPageShell`; route-level spacing overrides are the exception, not the norm. 11. Compact density tightens page headers, section headers, card padding, list/table rows, and pagination spacing through shared CSS variables rather than page-local class tweaks. 12. Back, persona, shield, and bell interactions must use the shared shell action surface so ripple, focus, contrast, and badge positioning stay consistent. 13. Dropdown-triggered shell actions must accept a wrapper or render-trigger contract when the shell owns interaction behavior. 14. `AppPageShell` owns route width and horizontal gutters for signed-in routes. 15. The canonical shell widths are:

- `reading`
- `agent`
- `standard`
- `expanded`

16. The canonical container tokens are:

- `--app-shell-reading: 47.5rem`
- `--app-shell-agent: 55rem`
- `--app-shell-standard: 90rem`
- `--app-shell-expanded: 96rem`

17. Signed-in app routes default to `standard`. Use `reading` for detail and
    settings pages, `agent` for bounded agent roots, and `expanded` for
    dashboard and table-heavy routes. Web workspaces with
    `inlineMeasure: "bottom-chrome"` in the route layout contract align their
    tabs and content to the persistent dock's width and inline inset. The account
    Profile drawer sits flush right.
18. Route files must not add their own outer `max-w-* mx-auto px-*` shells when `AppPageShell` or `FullscreenFlowShell` already owns the page container.
19. The top row is the same on every signed-in screen, Chat included. From 1024px, Back or the menu
    and the account photo sit on the screen-edge gutters with the title centred between them. Below
    1024px they use the page gutters. Attached tabs and search align to the owning page's shell measure.
20. Mobile uses page gutters, not a second outer card container. Surface padding belongs inside cards, lists, sheets, and insets.
21. `SurfaceStack` overscan is allowed only as shared shell breathing on tablet/desktop; mobile defaults stay edge-aware and minimal.
22. Signed-in nested routes must expose a back affordance through the shared top bar when they drill below a parent workspace route.
23. Route-local inline back buttons are reserved for contexts that do not participate in the shared shell, such as modal, sheet, or fullscreen-flow surfaces.
24. Signed-in route verification is contract-driven. `hushh-webapp/lib/navigation/app-route-layout.contract.json` is the browser coverage source of truth for `npm run verify:routes`.
25. Signed-in route work is not complete until the route-contract Playwright sweep passes with the reviewer login and vault-unlock path.
26. Top-shell menus and popovers use the shared top-shell content wrappers. They share width, collision padding, visual treatment, and mobile centering; a centered trigger must not own a route-local panel offset.
27. The Agent Bar binds to the shared bottom-chrome motion state and measures its own viewport-clear distance. Do not subscribe the voice tree to scroll frames or calculate a second route-local bottom offset.
28. The top shell remains fixed at the safe-area origin and never subscribes to
    bottom-chrome scroll-hide progress. Query-backed workspace tab selection is
    also the shared scroll-reset key, so click, swipe, history, and direct query
    entry cannot inherit another panel's scroll depth.
29. Back navigation has one authored contract in
    `lib/navigation/top-shell-back.ts`. The visible top-bar back control and
    native iOS left-edge gesture must invoke that same action; neither may use
    browser history as its parent resolver. The left edge wins over contextual
    tab swipes, appears only when the route exposes a back action, and never
    runs over a modal surface. Android preserves platform system-back behavior.
30. Persistent signed-in top chrome uses `AmbientChromeMask` as its single
    compositor. The top edge paints one pixel-anchored neutral canvas dissolve
    (`44px` dissolve window anchored to the bottom of the visible mask: `22px`
    across the lower half of the lowest active control or segmented tab row
    plus a `22px` `--top-fade-active` trailing skirt below it), matched in
    compact height and dissolve length on Agent `One` Chat; the bottom
    navigation and Agent Bar float without a page-wide mask.
    The sampling engine remains limited to publishing the top surface tone for
    native system-bar icon contrast and must not recolor web chrome. Do not set
    global `--background` from a sample or add a route-local blur/tint recipe.
    From `y = 0` through the native status-bar safe area and down to
    `max(var(--top-inset, 0px), calc(100% - 44px))`, the mask stays 100% opaque
    in the page's own base (`--app-layout-surface`, which is
    `--app-grouped-background` in both themes) so scrolled content never ghosts
    behind system status icons or between the top bar and attached tabs; never
    mix the accent into that base. Web and iOS WKWebView pair the `44px`
    raised-cosine dissolve with subtle glyph-softening diffusion, while
    blur-free Android WebView runs a matched `100%`-to-`0%` raised-cosine
    canvas dissolve across the exact same `44px` span. Plain and `bar-with-tabs`
    shells both reserve the `22px` `--top-fade-active` clearance skirt so
    resting first cards start crisply below the dissolve tail and move with
    partial or full header collapse.
    Tabbed managers may use
    a positive route-local body offset when they need additional reading space;
    they must not compensate with a second mask or route-local gradient.
    Sticky route labels align to `--top-shell-live-height`, never raw
    `top: 0`, so they remain below the same live mask boundary as the bar
    collapses.
    The top row, contextual tabs, and top mask all follow the same live scroll
    progress variables directly; do not add an independent CSS transition that
    continues after the gesture or makes the edge lag the bottom compositor.
    On the `/one` Agents dashboard, desktop widths from 768px keep the One
    brand and Profile control visible while content scrolls. Mobile retains
    the existing scroll collapse and upward-scroll restoration.
31. `AppBottomShell` is the only persistent bottom compositor. It owns the
    safe-area stack and scroll-hide transform, and renders bottom navigation
    and Agent Bar as separate accessible slots without a full-width fade. Keep route
    visibility in its route-derived model; never recreate fixed bottom wrappers
    or move either slot inside a page Suspense boundary.
32. `FoundationPublicAmbient` is the canonical Foundation canvas for every
    route, signed in or signed out. Routes may place opaque cards or fullscreen
    experiences above it, but must not introduce a competing page-level canvas.
    Light mode is a neutral white canvas with a visible technical grain at
    ordinary display brightness; it is a shared canvas treatment, not an
    accent wash or route-local gradient.
33. Finance is a shared workspace at `/one/finance?tab=`. Its Market, Portfolio,
    and Analysis content uses the workspace shell measure. The top shell hosts
    the contextual tabs, and each tab may have one primary `PageHeader`.
34. A query-owned tab selection is a `contextual` interaction intent: it
    commits immediately, settles against `pathname + search`, and never plays
    the full screen route crossfade. Full pathname changes use the shared
    `300ms` exit and `360ms` enter envelope. `SwipeViews` publishes selection
    on Embla `select`; `settle` may only reconcile a different final snap.
    A top-tab press requests compositor motion before query settlement, and
    drag progress writes only to the owning tab strip—not an inherited root
    variable that invalidates the whole document. Vertical pane-content
    changes must not reinitialize the horizontal pager; only viewport-width
    changes may do so. Every shared tab strip uses the Location-proven Morphy
    rail and one moving solid selection surface attached to the same live swipe
    position; route-specific underline variants are not allowed.
    Normalize terminal snap geometry before releasing pager ownership; never
    reposition a live drag to repair a settled pixel residual. Mail's Overview,
    KYC, and Receipts share this pager, including disconnected/loading content.
    Inactive panes stay mounted for draft continuity but remain inert and cannot
    publish voice actions. Onboarding remains a separate receipts-only flow.

## Pixel Grid And Symmetry Contract

Repeated visual systems must sit on explicit gridlines. Treat broken symmetry as a correctness defect, not a style preference.

Rules:

1. Section headings, progress strips, app-icon launchers, repeated tabs, and their first visible item must share the same horizontal inset inside a route section.
2. App-icon launcher cells use fixed tracks; center a finite launcher roster on a wide canvas and use `justify-start` only when it belongs to a larger, left-anchored collection. Do not stretch a small number of app icons across a wide card with `grid-cols-3 sm:grid-cols-4 ...` when that causes uneven starts.
3. The tile cell owns a stable width; the icon well, label, and status text align within that cell. Agent-roster status is expressed by its text, not a badge protruding from the icon well; the base tile geometry must remain equal across rows.
4. Content-aware tabs and dropdowns should appear only where they add navigation value. If the route body already shows the same launcher choices, hide the duplicate top selector.
5. Progress and setup strips must be full-width within the same content column and use `overflow-hidden` only on the strip itself when needed to prevent visual bleed.
6. When changing a shared visual pattern, update the owning component test to lock the layout primitive that prevents drift, such as fixed cell width, shared inset, or selector visibility.
7. A primary completion action below a bounded list or table sits in its own
   centered action row. It uses the Morphy CTA grammar (`min-h-14`, full width
   within a `30rem` reading cap); table utilities stay in the toolbar and must
   not pull the completion action to an edge.
8. On narrow screens, every paginated-table footer row is a full-width,
   edge-paired control: interactive controls on the left, their status text on
   the right. That means rows-per-page left / range right, then page navigation
   left / page count right. Do not split either pair into separate alignment
   groups or distribute them inconsistently across the row.
   The shared `Table` container owns the only horizontal scroll region inside
   a `DataTable` surface, contains wide columns within the route, and opts out
   of route-tab swipe gestures. Use the existing mobile-card renderer when a
   table can be reflowed without losing actions or labels; preserve horizontal
   scrolling for dense comparisons that cannot fit legibly on a phone.
9. Repeated table action cells use one fixed icon-well geometry. A read-only
   state keeps the same `size-8` rounded neutral well as its editable peer;
   only interaction semantics and foreground tone change. Do not mix bare
   status glyphs with circular icon controls in the same column.
10. A manager whose PageHeader already names its primary collection renders a
    live summary/action row directly above the grouped list; it does not add a
    second generic section title or restate the header's purpose. Breadcrumbs
    provide location, the PageHeader provides the single route title, and list
    rows provide the information.
11. New-chat starters use three equal-width, equal-height desktop tracks within
    the greeting's reading column. On phones, use one track with natural row
    heights, no inter-row gap, and at least 44px touch targets. Keep text left
    aligned, surfaces borderless, and press feedback flat. Response follow-ups
    remain compact text rows. Both fill the composer for review; neither sends.
12. Bounded settings/navigation lists prefer concise, single-line supporting
    copy—or title-only rows when a subtitle adds nothing. If related siblings
    need mixed line counts, `SettingsGroup rowSizing="uniform"` gives them the
    tallest readable sibling's height at the current width and text size. The
    real inner action/ripple surface must fill that height. Do not add filler
    descriptions, fixed maximum heights or global truncation to force symmetry.
    Information-heavy lists retain the default `content` sizing and wrapping.

## Agent Chat Stream Surface Contract

Agent Chat uses the portfolio import progress pattern as the canonical stream interface. The shared primitive lives in `hushh-webapp/components/app-ui/stream-progress-panel.tsx`.

Rules:

1. Active assistant stream panels use the full available chat-column width (`w-full max-w-none`). Do not cap active stream panels with the normal assistant bubble width. Completed historical assistant messages may keep a readable max width.
2. The stream surface has three distinct regions:
   - `Activity` for app-owned tool, route, stage, cancellation, settlement, and
     bounded specialist events. AG-UI `ACTIVITY_SNAPSHOT`/`ACTIVITY_DELTA`
     content enters this surface only through the versioned app registry.
   - `Thinking` only for optional provider telemetry when available.
   - `Response` only for real assistant/model text from SSE `token` frames or explicit final assistant text.
3. Do not show placeholder text such as `Preparing response` inside the `Response` region. Waiting states belong to `Progress` or a small status line outside the response body.
4. Do not nest cards inside cards. The active stream panel is one flat surface; progress, thinking, marketplace opportunities, and response content are sections inside it. Chat Activity is a plain disclosure without a permanent fill, border or elevation. `AppStreamPanel` defaults Activity to this plain appearance so chat callers do not need a presentation override. Keep its count, event list, keyboard focus and 44px target; preserve the shared surface default for other progress sections.
5. Progress, thinking, and marketplace opportunity lists must use bounded internal scroll with `max-height`, `min-height: 0`, `overflow-y: auto`, and `overscroll-contain`. Long assistant answers use the main chat scroll, not a tiny nested response box.
6. Marketplace opportunity accordions in Agent Chat receive workspace-preloaded information. The accordion may show a lightweight loading row only while the workspace fetch is genuinely pending.
7. Chat history titles wrap completely, including long unbroken labels, while preserving age and action targets. Mobile chat history and Profile use the opaque theme canvas for their reading surfaces, with shared pane geometry and flat bottom-nav/top-bar control recipes. Keep the modal scrim behind the pane; do not let it tint the reading background or show desktop collapse controls in mobile mode. New chat is a plain action with no resting fill, border or elevation; retain its 44px target, press feedback and keyboard focus.
8. Agent Chat session continuity is a surface contract: a cold app launch opens
   a blank Chat without selecting the latest saved conversation. In-app route
   navigation resumes the selected `conversationId` for that browser runtime;
   consecutive commands reuse it. New chat and selecting history change that
   selection explicitly. Owner identity and vault changes clear the visible
   turn until current authority is re-established; selection remains
   owner-isolated. Saved history stays available in the Chat sidebar.
9. Structured model responses use a versioned, app-owned component registry.
   AG-UI transports typed tool results and activity snapshots/deltas; Morphy
   owns the visual component. Unknown activity types fail closed. Never mount
   model-authored React, HTML, classes, routes, or arbitrary action identifiers.
10. Tool-based generative UI must preserve the readable assistant response and
    add inspectable evidence rather than replacing the answer with a dashboard.
    Consumer surfaces show labels, descriptions, grouping, sensitivity, and one
    governed next action; raw tool names, arguments, opaque references, and
    backend payloads remain hidden.
11. An AG-UI interrupt is an awaiting-review lifecycle, not completion. Keep
    the turn and its Activity visible until the person resolves or cancels the
    authored HITL surface and the resumed run reaches a terminal event.

12. Puppy One shares One's opening-copy recipe, message bubble primitive,
    768px reading measure, 20px turn gap, and compact composer field typography.
    Keep connection-state copy at the opening chat scale and its paragraph gap
    at 12px. Verify computed fonts, line heights and insets in Chromium and
    WebKit; class-name checks cannot prove visual parity. Conversations, device
    authority and streaming state remain owned by their existing runtimes.
    Opening Puppy selects an empty owner-scoped chat without a second Start
    step. Local and relay editors occupy the same retained footer seat as One;
    blocked hosting states show a disabled Puppy composer, never One's voice.
13. One and Puppy's browser and recovery Chat headers retain the portrait above their names:
    104px on desktop, 52–64px on phones. On the narrowest phones, shift it only
    enough to avoid the existing 44px action targets. Keep the mode toggle
    anchored across One/Puppy switches, the phone model picker in One's profile,
    and coherent native chrome on its existing compact header reservation.
    Circle selection rows show available connection date/time, contact source
    and verified-advisor context without exposing contact strings. Missing
    context says `Connection details unavailable`; identical metadata does not
    establish a person's identity.

## Page Header Contract

Use `PageHeader` and `SectionHeader` for all top-level and section-level headings.

Rules:

1. The icon sits on the left and is centered against the full header block:
   - eyebrow
   - title
2. On mobile, description becomes a full-width third row aligned with the page content edge, not nested under the icon.
3. The icon well should feel sized for the title block, not stretched to a full three-row mobile stack.
4. Titles and descriptions stay compact and readable on mobile first.
5. Do not stack a second decorative icon inside the same header block.
6. If a section already has a header icon, omit redundant per-row decorative icons unless the row needs them for real semantic distinction.
7. Accent divider lines stay constant across the full width; do not fade them to transparent.
8. Header accents must come from the shared semantic accent map, not route-local color recipes.
9. Approved route-role accents are:
   - `kai`
   - `ria`
   - `consent`
   - `marketplace`
   - `developers`
   - `neutral`
10. Success, warning, and critical accents are reserved for explicit status communication, not page identity.
11. Standard route headers must use `PageHeader`'s `icon` slot for the leading visual by default.
12. `leading` is reserved for semantic non-icon content such as badges, avatars, or endpoint method pills; it must not be used to recreate a custom route-header icon well.
13. The chosen `accent` must match the surface identity, not the broader product parent. For example, a market workspace uses `marketplace`, not `kai`.
14. Standard mobile route headers should default to a three-row composition when they include both description and actions:

- title block
- actions
- full-width description

15. `actionsInlineMobile` is reserved for short utility headers; do not use it on primary route headers with full-width descriptive copy.
16. The three-part eyebrow/title/description composition belongs to the primary page header only. Body sections must not recreate page-header hierarchy.
17. Body section subheaders must use the shared compact section scale through `SectionHeader` or `SettingsGroup`: larger than row/body text, smaller than the page title, and independent of global `h1`/`h2` element rules.
18. Shared body section primitives must expose accessible compact headings with `role="heading"` and `aria-level`; they must not render raw `h2` elements that can inherit page-scale global heading rules.
19. Settings-style body sections may show a short eyebrow inline with the section title and one optional supporting line. They must not stack eyebrow, title, and description as three separate lines.

## Search and Filter Surface Contract

App-wide Search is disabled and archived under `archive/app-wide-search/`.
Existing page-local filters remain available.

Rules:

1. Do not mount the archived global palette or add replacement app-wide Search launchers.
2. Route-local search is allowed only when it filters a visible local collection such as a table, receipt list, holdings list, CRM record list, or settings list.
3. Local filters must stay inside the surface they filter.
4. Persist query state only when it is part of the route contract, shareable URL, or recovery path; otherwise keep transient filter state local to the component.
5. Search empty/loading/error states should use existing list/table/surface primitives and Sonner for transient failures, not page-level banners that shift layout.
6. Mobile search overlays must respect `--top-shell-reserved-height`, bottom command chrome, and the shared scroll root; do not add raw viewport or safe-area math in route files.
7. Search inputs, command pickers, and filter controls must use shared app-ui or Morphy primitives before adding feature-local styling.

## Bottom Navigation Contract

The signed-in bottom navigation is a shared shell surface, not a route-local tab bar.

The four segments use compact container padding while retaining 22px web glyphs,
24pt native artwork and at least 44px touch targets. The shared message/voice bar
has a 60px DOM minimum (68pt in the iOS native dock), sits above the shorter navigation and keeps the same column
edges. Empty Chat presents `Message One` with one accent-filled waveform action;
a draft presents Send, and an active stoppable turn keeps Stop. The retained
outer bar owns the glass material in every mode.

The iOS 26+ native wrapper is the presentation exception: Apple's standard
`UITabBar` replaces the DOM segments only after native acknowledgement. The
same React action resolver and four-item sequence remain authoritative; web,
Android and older wrappers retain the segmented control. The native bar and
web voice slot remain pinned, with measured bottom clearance and one home
inset. Shared overlay mounts, vault/session gates, keyboard and native privacy
state must isolate native controls as well as DOM controls. See the
[native bottom-navigation contract](../mobile/README.md#ios-native-bottom-navigation).

Rules:

1. The primary bottom navigation is fixed and constant on all signed-in standard routes: `Chat`, `One`, `Connect`, and `Feed`, in that order. `Chat` is the canonical `/` route. App-wide Search is disabled: no palette mount, Search segment, keyboard/event launcher, or URL-based activation remains. Inert source snapshots live in `archive/app-wide-search/`.
2. Profile remains the rightmost signed-in top-bar action, using the signed-in image or shared generic fallback.
3. Finance owns `Market`, `Portfolio`, and `Analysis`; RIA owns `Home`,
   `Clients`, and `Picks`. The central route registry remains the selection
   authority, while their route bodies render the registered rail directly
   beneath the module header; it never becomes bottom-navigation chrome.
4. Consent Center owns `Requests`, `Active`, `History`, and `Connections` in
   the same central registry. Its route body renders that one registered rail
   below the agent heading; tab changes clear transient search, pagination, and
   detail selection while preserving valid advisor context.
5. Finance uses one canonical workspace pathname: `/one/kai`. Portfolio
   and Analysis are URL-backed selections at
   `/one/kai?tab=portfolio` and
   `/one/kai?tab=analysis`; route inventories normalize those URLs to
   the shared pathname without discarding their tab state.
6. Use canonical route constants through `lib/navigation/app-bottom-nav.ts` and `lib/navigation/*-route-tabs.ts`; route files must not build their own shell navigation arrays.
7. The Agent Bar and bottom navigation share the measured bottom-chrome stack with a 6px resting join. Navigation segments use the shared frame and remain centered with equal widths. Messages uses a consistent 30% list / 70% conversation split from 768px upward, using `--app-messages-sidebar-width` for both People and Circles. Narrow split panes put the list title and its actions on separate rows with aligned pane headers. Short landscape phone viewports below 1024px wide and 500px high retain one pane at a time. Messages keeps the shared width cap and safe-area insets. In split-pane mode its composer and navigation share one stack centered within the conversation pane, using the same sidebar-width token as the workspace. In single-pane mode that stack stays viewport-centered. The selected conversation's message composer replaces the launcher; attachment, text, emoji and voice/send occupy one responsive grid, with reply/attachment previews and active recording controls spanning their own row. Both lists and conversations reserve the measured dock so their last rows remain reachable above it and the keyboard. Do not offset individual bars or create route-local fixed chrome.
   Emoji pickers align category tabs, recent choices and emoji columns on one responsive grid. Categories wrap with 44px targets instead of exposing a horizontal scrollbar. The direct-message picker anchors above the full composer, focuses the panel on opening, and opens the search keyboard only on explicit search focus; selection returns focus and the caret to the draft. Reactions retain their message trigger anchor and fresh-access checks.
8. Bottom active state uses fill and icon-color contrast. Avoid hover bounce, active icon scaling, or springy overshoot that shifts attention away from the current route.
9. Use familiar symmetric icons for global anchors. Agent/search entry points should read as search or conversation access, not decorative sparkle automation.
10. The pending-consent count belongs on the One utility only; never duplicate it onto Profile or a workspace tab.
11. The top shell uses the neutral readability feather. The bottom controls
    retain their own glass surface and foreground contrast, without a
    full-width fade or a milky light band over dark content.

## Row and Card Interaction Contract

Rules:

1. If a row or card is actionable, the entire surface owns hover, press, and ripple.
2. Inner text blocks must not create a second hover state.
3. The trailing slot stays pinned right unless the design explicitly calls for a stacked mobile layout.
4. Use one interaction layer per surface.
5. `SettingsRow` is the default interactive list row contract and should be reused outside Profile when the surface is row-like.
   Inset separators align beneath a real leading icon/visual; a text-only row
   uses a symmetric full-width hairline rather than a fabricated icon inset.
   Profile nested routes inherit `separatorInset` and compact row density from
   their stack boundary through `SettingsPresentationProvider`; child panels
   must not fall back to the older full-width-divider or comfortable-density
   treatment merely because they are rendered below Account, Appearance,
   Security, Memory, Access, Support, Gmail, or Connected Systems.
6. Standalone actions should use the shared `Button` primitive so ripple, loading, and emphasis stay consistent across the app. Use `plain` for unfilled actions, `text` for accent-colored text actions, and `link` for links. Their hover feedback comes from the foreground, with press ripple and a visible keyboard focus indicator.
7. Do not ship raw clickable pills or text links for primary app actions when a shared button or row primitive already exists.
8. Browse-heavy managers should prefer compact row/tape treatments over card-per-item layouts when the user is scanning lists, holdings, picks, requests, or rosters.
9. A browse-heavy manager with top-shell tabs must bound its grouped list to the
   visible workspace. Keep the toolbar and pagination pinned within the group;
   the row rail, not the document, owns vertical scrolling. Consent request
   review uses the canonical adaptive detail surface with a flat definition
   list and decision controls, with no duplicate request heading, supporting copy,
   or nested detail card.
10. A detail overlay is its own raised surface. Its evidence sections use flat
    headings and hairline-separated rows inside that surface; do not put a
    `SettingsGroup`, card, or rounded inset around each section unless it is a
    separately actionable task.
11. Compact rows (`320-380px` drawer and phone widths) carry at most one compact
    trailing control or short value beside a chevron. Never stack multiple pill
    badges horizontally in `trailing` against a row's title or description, and
    never apply `textOverflow="truncate"` to authored product, hosting tier, or
    capability names; place secondary status/provider chips on a wrapping
    sub-row beneath the untruncated description.
12. Never place a standalone status card immediately beneath a selected radio or
    choice card when it repeats the exact same product heading and descriptive
    paragraph; render a single compact status line instead.

## Route Loading Contract

1. Cold App Router segment fallbacks use `RouteLoadingState` from
   `components/app-ui`, choosing `app`, `onboarding`, or `ambient` shell
   geometry. Do not use a route-local blank or centered-text fallback.
2. `HushhLoader` remains for transition-only and action-local status. Route
   transitions and cold guards use a compact labeled loading indicator, not
   skeleton cards that replace a usable app surface.
3. A safe warm or stale cache render remains visible during refresh. A fallback
   must never replace it with a page-wide loader, and it must never expose
   protected or vault-backed content before the existing guards settle.

## Control Surface Contract

The agent bar, bottom nav, and top-app-bar action buttons define the gold-standard flat-control aesthetic. All standalone buttons, pill triggers, and icon controls should match it.

Rules:

1. `ShellActionSurface` (`components/app-ui/shell-action-surface.tsx`) is the canonical control primitive. It exports `SHELL_ICON_BUTTON_CLASSNAME` and `SHELL_PILL_TRIGGER_CLASSNAME` and embeds `MaterialRipple variant="blue" effect="glass"`. Reuse these instead of re-deriving the recipe per surface.
2. The flat-control recipe is: `rounded-full` shape, base fill `bg-black/[0.05] dark:bg-white/[0.07]`, hover fill `hover:bg-black/[0.08] dark:hover:bg-white/[0.1]`, press feedback `active:scale-90` for icon controls and `active:scale-[0.97]` for pill controls, and `transition-[color,background-color,transform] duration-200`. Do not add visible borders, drop shadows, or per-control backdrop blur to flat controls.
3. Icon controls use `h-9 w-9` and color contrast (`text-muted-foreground hover:text-foreground`). Pill controls use `h-9 px-3.5 text-[14px]` with platform text color (`text-[#1d1d1f] dark:text-[#f5f5f7]`).
4. When using `morphy-ux` `Button`, a flat control maps to `variant="none" effect="fade"`. Do not mix `effect="glass"` and `effect="fade"` between sibling controls in the same group. Vault's primary and fallback method buttons share one effect; a low-emphasis recovery escape may use the canonical link treatment and must not be styled as a second primary CTA. When Sign out is offered by the hard gate, Recovery key belongs beside it in the same quiet escape group rather than under the preceding primary button.
5. Persistent top chrome uses `AmbientChromeMask` through `AppTopShell`; the controller is mounted once in `AppShellFrame`. Bottom navigation and Agent Bar keep their own glass surfaces without a page-wide mask. Foundation/onboarding presentation may add toggles, but may not fork a local bar, blur, tint, or width recipe. Cards use the `--app-card-*` tokens. Controls live on top of those surfaces and stay flat.
6. Focus state is the shared Foundation ring `focus-visible:ring-2 focus-visible:ring-accent/70` (gold, theme-aware via the accent token). Do not invent per-control focus styling and do not reintroduce off-palette `ring-sky-*`/`ring-blue-*`.

## Foundation Color Contract

The app's color identity is the **Foundation** system with ONE switchable
accent. The `--app-accent-*` family in `hushh-webapp/app/globals.css` is the
single accent source of truth: **iOS Blue by default**, **Molten Gold** when
the user opts in (Profile → Preferences → Accent; persisted at
`hushh.app.accent.v1`, applied pre-paint via `html[data-accent="gold"]` by the
inline script in `app/layout.tsx`, managed by `lib/theme/accent.ts`). All
legacy accent names (`--foundation-gold-*`, `--color-accent-*`, `--brand-*`,
`--morphy-primary-*`, `--tone-blue*`, `--accent`, `--ring`) alias the family
and flip automatically in `.dark`, so existing consumers follow the preference
with zero churn. RIA compatibility aliases resolve through this same family;
RIA must not override the shared shell or impose a separate persona palette.
This contract governs how the tokens are USED in component code.

### The Foundation law

1. **Accent is emphasis ONLY — never decoration and never primary.** Ink
   (near-black, `--primary`/`text-foreground`) carries primary; gray
   (`text-muted-foreground`) carries support. The accent marks the ONE thing
   that deserves attention on a surface (active state, key metric, brand chrome).
2. **Use semantic tokens, not raw hex.** Prefer `text-accent-strong`,
   `bg-accent`, `bg-accent-surface`, `border-accent-border`, `ring-accent`, or
   the neutral family directly (`text-[color:var(--app-accent)]`,
   `bg-[color:var(--app-accent-tint)]`, `text-[color:var(--app-accent-deep)]`,
   …) over literal accent hexes. Raw hexes break BOTH dark mode and the accent
   preference; `npm run verify:accent-tokens` fails the build on them.
3. **`text-accent-strong` / `--app-accent-deep` already flip for dark.** Use
   them WITHOUT a `dark:` variant — adding one fights the token.
4. **No off-palette accent colors.** `blue-*`, `sky-*`, `indigo-*`, `cyan-*`
   Tailwind classes and hardcoded hexes from either accent palette are NOT
   allowed as brand accent in component source. New code consumes the token
   family; the enforcement script allowlists only `globals.css`, the static
   Foundation reference, absence tests, and two documented runtime exceptions.
5. **Token roles:** `--app-accent` = solid fills/CTAs, `--app-accent-deep` =
   text/icons on light (bright partner on dark), `--app-accent-bright` =
   gradient/dark partner, `--app-accent-tint`/`-surface`/`-surface-strong` =
   fills, `--app-accent-border`/`-ring` = hairlines and focus, `--app-accent-fg`
   = text on solid accent, `--app-accent-hero-*` = hero gradient stops.

### Brand-accent vs semantic-status (the one rule that governs every color sweep)

When removing off-palette color, every usage is EITHER brand chrome (→ accent
tokens) OR a semantic status/data-viz color (→ LEAVE IT). Accent-ifying a status
color actively breaks the color language (e.g. under the gold accent it would
collide with the amber/warning semantic).

- **Brand accent → ACCENT TOKENS:** buttons, links, active tab/indicator, focus
  ring, brand gradient, a lone decorative panel/icon accent, a category "info"
  chip that is NOT part of a status set.
- **Semantic status / data-viz → LEAVE:** an "info" state sitting in a
  success(green)/warning(amber)/error(red) set, a distinct chart-series color,
  bullish/bearish/neutral, a tier/persona category color, an
  in-progress/refreshing status (sky paired with emerald=done/rose=failed).
- **The fast tell:** look at what the color is grouped WITH in the same
  map/ternary/object. Grouped with emerald+red+amber → STATUS → leave. The only
  accent on a header/icon/border/active-indicator, or paired with category chips
  → BRAND CHROME → accent tokens. When unsure, LEAVE a clearly-semantic status
  color: a missed brand accent is cosmetic, an accent-ified status color is a
  broken semantic.

### Mapping cheat-sheet

| Off-palette (from)                                         | Foundation (to)                                                                  |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `bg-blue-50`, `dark:bg-blue-950/40`                        | `bg-accent-surface` (no `dark:` needed)                                          |
| `text-blue-500/600/700`                                    | `text-accent-strong`                                                             |
| `bg-blue-500/600` accent fill                              | `bg-accent` (gold) — OR `bg-primary` (ink) if it's a PRIMARY CTA                 |
| `hover:bg-blue-600`                                        | `hover:opacity-90`                                                               |
| `border-blue-*`                                            | `border-accent-border`                                                           |
| `ring-blue-*`, `focus:ring-blue-*`                         | `ring-accent` / `focus-visible:ring-accent/70`                                   |
| `from-blue-500 to-purple-600` brand gradient               | `from-[var(--morphy-primary-start)] to-[var(--morphy-primary-end)]`              |
| brand hex `#0071e3`/`#0066cc` (+ dark `#0a84ff`/`#2997ff`) | `text-[color:var(--app-accent-deep)]` text / `bg-[color:var(--app-accent)]` fill |

NOTE: `MaterialRipple variant="blue"` and the `morphy-ux` `gradients.primary`
already resolve to `var(--morphy-primary-*)` (gold) — these are legacy NAMES, not
off-palette bugs; leave them unless renaming the whole API.

### Verification + reporting for a color sweep

1. Find hits: `rg -n -e 'blue-[0-9]' -e 'sky-[0-9]' -e 'indigo-[0-9]' -e 'cyan-[0-9]' -e '#0071e3' -e '#0066cc' -e '#3b82f6' <files>`.
2. Edit with exact string replacement; colors only — never touch layout, spacing,
   logic, or copy.
3. Gate a className-only sweep with `npx tsc --noEmit` (exit 0, your files clean).
   `npm run build` is NOT needed for color strings (it needs backend env). Do NOT
   touch `app/globals.css` during a component sweep — the tokens are already done.
4. Report per file: what you CHANGED, what you deliberately LEFT and WHY (name the
   status set it belongs to), and any genuine uncertainty. A report that lists only
   changes is incomplete — the LEFT list with semantic justification is the proof
   judgment was applied rather than blind find-replace.

The component-level playbook with the full CHANGED/LEFT catalog from the
`components/kai/**` finance sweep lives in the `hushh-workspace-and-governance`
skill at `references/foundation-design-system.md`.

## Overlay Backdrop Contract

Every floating surface that takes modal focus shares one backdrop language so opening a surface gives the same dimming and blur thump.

App-owned `NativeFeaturePage` content uses the shared feature-page layer below
sheets and dialogs, even though it reuses Dialog for focus and Back ownership.
Its page/scrim consume `--z-feature-page`/`--z-feature-page-overlay`; nested
primitives keep their normal tokens. Do not lift all sheets or create local
z-index overrides to correct an incorrectly layered parent page.

Rules:

1. The canonical scrim is `bg-[color:var(--app-scrim-color)]` with `backdrop-filter` and `-webkit-backdrop-filter` set to `var(--app-scrim-filter)`, sitting directly below its surface. Desktop gets a 24% dim with a 12px blur; touch screens (`pointer: coarse`) get a 40% dim with a lighter 4px blur. The smaller touch radius keeps the background visibly out of focus without restoring the full-screen 12px filter that starved sheet motion in the Galaxy S24 Ultra trace (2026-09-22). Radix overlays (`DialogOverlay`, sheet, drawer, alert dialog) and `PopoverContent withBackdrop` all carry it; never restate the values.
2. Dialogs, sheets, drawers, and the command palette inherit the scrim through `DialogOverlay`; do not add a second hand-rolled scrim on top. Vault create, unlock, recovery, passkey, and biometric credential surfaces are the focused credential exception: every entry point uses one opaque neutral theme canvas without blur, suppressing persistent top chrome, bottom navigation, and the Agent Bar so route content never competes beneath the form. The non-dismissible `VaultLockGuard` uses the same canvas but also suppresses backdrop animation; contextual vault prompts remain dismissible and retain their standard enter/exit motion except while a newly generated one-time recovery key is disclosed. That disclosure blocks Escape and outside-pointer dismissal until the person explicitly confirms the key was saved.
   Passkey or biometric enrollment is an explicit choice within vault setup or Security; never auto-open that prompt merely because a person navigated to a signed-in route.
3. Modal popovers inherit the same backdrop by default; non-modal anchored popovers stay flat. `PopoverContent withBackdrop` remains an explicit override. The scrim renders as `data-slot="popover-scrim"` and animates through the shared `overlay-scrim-in` / `overlay-scrim-out` keyframes registered in `globals.css`. Do not hand-roll a popover scrim with ad hoc opacity or blur values.
4. Scrim animation tokens (`--motion-overlay-*`) are shared. Do not override per-surface enter/exit durations, and honor the reduced-motion media query already wired in `globals.css`. Sheets (`sheet-content`, `sheet-overlay`) use the shared `--motion-sheet-*` tier instead (300ms enter on the iOS sheet curve, 200ms exit), because they travel most of the screen; that tier is also app-wide, never per surface. The sheet surface slides on its own `sheet-surface-enter` / `sheet-surface-exit` keyframes, which animate only `transform` and `opacity`; the shared tw-animate `enter` / `exit` keyframes also animate `filter`, so sheets do not use them.
5. Non-modal helper popovers (tooltips, inline hint bubbles, hover cards) do not take a backdrop. Reserve `withBackdrop` for surfaces that should pull focus away from the page.
   The shared place-saving modal suppresses persistent DOM and native chrome
   throughout its map, address, and summary steps using the existing scoped
   chrome-suppression hook. Native Maps requires a transparent picker surface,
   so layering alone cannot conceal the Agent Bar underneath. Closing the modal
   releases its own suppression without releasing an enclosing onboarding flow.
   This focused flow keeps its primary action first and its quiet secondary
   action below it on phone and desktop: Confirm pin, then Skip for now; Save
   location, then Skip for now. The surface or pinned footer owns the bottom
   safe-area padding once; action groups do not add another inset.
   The Agent Chat history drawer (`AgentConnectionsDrawer`) uses this same scrim. Its panel and scrim portal to the body above the chat header and fixed bottom bar; opening it must not move the transcript or navigation. Chats and Profile share the bounded side-pane geometry: a safe-area-aware 12–18px outer inset, 560px maximum width, 820px maximum height, and 25px corners. Chats mirrors Profile at the left edge; its close control uses the same 44px target and navigation-aligned 22px glyph. Header hamburger, back, and close actions use neutral foreground colour in both themes; Connectors, Profile, One profile, and Drive sharing use the same glyph sizing. Profile Back and Close retain 44px hit targets with 34.32px painted circles (22% smaller), with independently sized 22px glyphs. Their slots only position controls; they do not paint a second background or rotate on hover. Ripples clip to the smaller circular surface. Screen gaps remain covered by the modal scrim. Both frames share an opaque light/dark theme canvas and Profile's border, sheen, and row hover/focus feedback. The canvas stays opaque so the dimmed page cannot wash through it. Chats' inner controls and portaled actions menu use the same material tokens; reduced transparency and motion retain the shared accessibility fallbacks. Native Android keeps the same theme canvas and solid card tokens under its existing blur-free policy. Conversation selection uses the existing Profile ripple without changing its navigation owner. The mounted Chats frame clips decoration without becoming a focus-scroll container and retires rendering after its exit; its gesture owner temporarily exposes the frame during a pull.
   `AppChatHistoryEdgeGesture` owns both directions: pull right on the Chat
   body to open, or left on the drawer/list or backdrop to close. The panel
   transform and scrim opacity follow the finger; release settles through the
   existing controlled open state. Incomplete/cancelled pulls return to their
   starting state. Vertical list scrolling, editable controls, horizontal
   content and nested overlays retain their gestures. A dragged chat row must
   not receive a synthetic release click. Gesture frames do not update React
   state or move the conversation/bottom chrome.
6. The shared `SheetContent` owns bottom-sheet physics: the mobile drag handle,
   4px engagement threshold, scroll-top handoff, distance/velocity dismissal,
   and non-flashing spring-back. Bottom sheets inherit this behavior by default;
   do not reimplement pointer handlers in a feature sheet. Surface colors and
   content spacing remain feature-owned.
7. `AdaptiveDetailSurface` is the single cross-app record-detail container. It
   owns responsive Drawer/Dialog transport, close affordance, header, body,
   footer, keyboard clearance, and portal-safe surface tokens. Do not create a
   Kai-, CRM-, consent-, or route-local detail shell. Activity is the deliberate
   exception in transport only: its desktop view remains a non-modal anchored
   dropdown and its mobile view remains the shared Sheet, while both retain the
   same surface tokens and compact header/body anatomy. Entity details place
   supplied identity media in the shared `leading` header slot, followed by one
   entity title and one concise metadata line. The body begins with new evidence;
   it must not repeat that identity block, title, subtitle, or implementation
   diagnostics in a nested card.

### Task surface anatomy

`packages/morphy/src/ui/task-surfaces.tsx` composes the stock Sheet, Drawer, Dialog
and AlertDialog families. Those primitives retain focus, open state, gestures,
Back handling, native isolation, motion and portal ownership. New task layouts
use shared header, toolbar, scrolling body and footer regions; features supply
controlled content and existing action callbacks. `components/app-ui/sheet-parts`
provides search, counts and controlled person rows using the existing controls.
Use the canonical SegmentedTabs for local views.

The task canvas is opaque in both themes. The previous screen is obscured by
the existing shared blurred/dimmed scrim; do not replace it with a dim-only
artifact overlay or put glass on the foreground. Native Android retains its
measured blur-free fallback, credential gates retain their opaque backdrop,
and non-modal map surfaces retain their explicit overlay policy.

Task corners are 24px, insets are 16px on phones and 24px from 768px, titles
are 20/28 semibold, descriptions 14/20, and controls have 44px targets. People
rows use 36px avatars and 20px selection marks. `AdaptiveSheetContent` explicitly
opts a bottom Sheet into desktop centering at 768px without remounting the
form; ordinary anchored sheets retain their side. People pickers opt into a
stable bounded height. Small forms remain content-sized. Keyboard/native
seats cap the frame; short or enlarged-content tasks scroll the whole frame
with reachable actions rather than clipping the body. Footer safe-area
padding is applied once. Existing drag options must be passed through;
inner-scroll pickers keep their existing drag opt-out.

AdaptiveDetailSurface adopts this anatomy for its Sheet and desktop Dialog
presentations; its default phone fullscreen Drawer transport remains owned
by that component. Reference examples do not authorize new routes, mutations,
relationship semantics, navigation chrome or a parallel overlay implementation.

## Activity And Notification Contract

The dropdown-based `ActivityInbox` this section used to specify no longer exists.
It was replaced by a dedicated route, and `__tests__/components/top-app-bar.contract.test.ts`
actively asserts that `top-app-bar.tsx` contains no `<ActivityInbox`,
`<ConsentInboxDropdown`, or `<DebateTaskCenter`.

Rules:

1. `/one/feed` is the one signed-in activity surface. It owns presentation only:
   a fixed header, a scrolling list, sticky day dividers, and inline actions. It
   does not own either domain's information or actions.
2. The consent adapter remains the authority for active-persona summary information,
   cached pending previews, consent-change events, and manager routing. Its
   pending count must never be derived from feed-local counters.
3. The task adapter remains the authority for background-task subscriptions,
   navigation, cancellation, retry, dismissal, and vault checks. Do not turn task
   activity into consent state or invent an acknowledgement model for it.
4. The feed uses the canonical list system (`SettingsGroup` / `SettingsRow`), not
   a card stack, so it reads as one continuous descending stream.
5. Rows are ordered newest-first by wall-clock time and grouped into day
   sections. Items that need the user appear above history.
6. Irreversible inline actions (deny, decline, cancel) require a confirming
   second tap and auto-disarm; a stray tap must not reject a request.
7. Consent, Profile, and compatibility aliases must converge on the same
   `/one/consent` manager when the user opens the full workspace.
8. Delivery diagnostics do not belong in the feed. Task notifications remain
   visible until dismissed.
9. Consent-review actions triggered from toasts or push taps must use in-app
   router navigation for internal app routes so vault-backed sessions are not
   cold-restarted.
10. Passive background work should only surface after a short threshold and
    autoclear after success. Failed passive work must promote into the primary
    list and remain visible until dismissed.
11. A request for the owner's information is one "Needs you" row per request,
    never one per item: "<Name> wants your <items>", the reason beneath, then
    Details, Don't allow (armed) and Allow. The Feed, the decision sheet, the
    Active row and the owner's chat card word it through
    `lib/consent/consent-owner-copy.ts` and decide it through the one shared
    approve path (`useOwnerConsentDecision` over `useConsentActions`). An inline
    Allow on a locked vault opens the unlock first and then runs the same
    decision; closing the unlock sends nothing. The sheet previews what an
    Allow shares as labels and counts computed on the device, never values and
    never sent to the server.

## Scroll Stability Contract

Rules:

1. Desktop standard signed-in scroll roots must reserve stable scrollbar space.
2. Variable-height tab/content changes must not cause page-width drift.
3. Solve this in the shared shell scroll container, not with route-local hacks.

## Surface Card Contract

Rules:

1. Shared app cards must originate from the `surface` card preset, not page-level radius/shadow recipes.
2. The primitive source of truth lives in `packages/morphy/src/ui/surfaces.tsx`.
3. App pages should consume `SurfaceCard`, `ChartSurfaceCard`, `FallbackSurfaceCard`, and `SurfaceInset` through `components/app-ui/surfaces.tsx`.
4. `Card` remains the low-level primitive. App pages should not re-specify:
   - outer radius
   - outer shadow
   - border opacity
   - glass background treatment
5. Standard header/content spacing for app-facing cards must come from:
   - `SurfaceCardHeader`
   - `SurfaceCardContent`
   - `SurfaceCardTitle`
6. Page files may control layout width and grid placement, but not reinvent card chrome.
7. Nested content should use `SurfaceInset` or another semantic surface helper instead of raw `rounded-[..] border bg ...` blocks where possible.
8. Feature/hero summary cards may use the `surface-feature` preset, but they must stay in the same visual family as default information surfaces.
9. Standard Kai, RIA, and consent routes should use `SurfaceStack` to provide shared horizontal overscan and vertical spacing for card sections.
10. `AppPageShell` owns route start and shared page gutter. Card breathing comes from `SurfaceStack`, not from per-page inline padding hacks.
11. Outer app-facing surface shells must not rely on `overflow-hidden`; clipping is allowed only on inner media/chart/inset containers.
12. Do not stack glass-inside-glass for list managers. Row-based managers should use one outer shell and flatter rows inside it.
13. Compact density is the default for signed-in surface cards; if a route needs more space, opt into `comfortable` density explicitly instead of hardcoding larger padding at the page level.
14. On mobile, do not wrap entire routes in a passive outer card just to create breathing room. Use page gutters plus real inner surfaces.
15. Prefer flatter list/tape layouts for browse-heavy signed-in surfaces. Reserve cards for premium summaries, carousels, charts, and clearly grouped information.

### Card Depth Model

Use the `Subtle Apple` depth model:

1. Outer cards stay neutral in both light and dark mode.
2. Shared depth comes from two root tokens only:
   - `--app-card-shadow-standard`
   - `--app-card-shadow-feature`
3. Shared surface/background tokens come from:
   - `--app-card-surface-data`
   - `--app-card-surface-compact`
   - `--app-card-surface-default`
   - `--app-card-surface-surface`
   - `--app-card-surface-hero`
4. Shared border tokens exist for inner insets and grouped structure:
   - `--app-card-border-standard`
   - `--app-card-border-strong`
5. Feature emphasis belongs inside the card:
   - icon wells
   - badges
   - insets
   - copy hierarchy
6. Default outer shells are borderless glass. Do not add visible outline borders to make cards pop.
7. Do not tint outer card chrome to communicate state.
8. If a surface needs more presence, move from `surface` to `surface-feature` or `hero`; do not invent a new route-local shadow recipe.
9. Analysis/workspace sections should avoid duplicate summary chrome. Use one primary card for the main read and then secondary cards only when they add new information.
10. `SettingsGroup` is the shared grouped-list card: it uses `--app-card-shadow-standard` so every settings surface receives the same depth. Route callers must not supply a local shadow replacement.

### Information Density And Evidence

1. Concrete detail beats vague summary.
2. If a surface says `44 names`, the detail state should reveal the names cleanly.
3. Counts are only useful when they open into inspectable evidence.
4. One idea per card. Do not mix primary read, secondary status, and supporting explanation in the same card unless the grouping is essential.
5. Avoid stacked framing chrome:
   - header inside header
   - card inside card without semantic separation
   - repeated helper copy above and inside the same module
6. Text grouping must communicate meaning, not just fit information. Avoid arbitrary line-broken symbol dumps and vague “read” summaries when clearer structured presentation is available.
7. Modals and control surfaces should be information-dense, focused, and interaction-smooth:
   - narrower than full page shells by default
   - content remains mounted through close animation
   - close affordances stay tactile and reliable
8. Responsive composition is not width-only responsiveness. Recompose boards for tablet and desktop instead of stretching mobile stacks.
9. Persona-facing surfaces should bias toward shorter, clearer, more descriptive copy over decorative narrative.
10. The design system should challenge poor UX proactively; weak hierarchy, vague detail, or obvious asymmetry should be treated as design defects, not stylistic preferences.
11. Voice or agent-aware controls must not advertise executable action ids unless the generated gateway can execute or route them. If a control is local-only, coming soon, incompatible on the route, or not wired to the gateway, show it as state/context only and omit the executable action id.

### Local Time Display Contract

1. Product UI formats timestamp instants through
   `lib/utils/local-date-time.ts`, which uses the device locale and local clock
   settings without showing a zone label.
2. Do not set `timeZone` or `timeZoneName` in user-facing application UI.
   Backend/agent request context may continue to carry the device zone when it
   needs it to reason about the user’s local time.
3. Calendar-only dates (`YYYY-MM-DD`, statement periods, transaction dates)
   are not timestamp instants. Keep them in a calendar-date formatter so an
   offset never silently moves their day.

### Ripple Ownership and Clipping

1. Every actionable shell should show Material ripple. The animated private-agent
   artwork is the narrow exception: `ShellActionSurface ripple={false}` preserves
   its transparent no-halo surface; keyboard focus and the 44px target remain.
2. The ripple host owns clipping.
3. Rounded interactive shells must clip ripple to the exact visible radius.
4. Outer cards remain `overflow-visible`; ripple, media, code panes, and chart plots clip inside their own inner boundaries.
5. Standard shared actionables include:
   - `Button`
   - `AlertDialogAction` / `AlertDialogCancel` (confirmation buttons)
   - dropdown/select rows
   - segmented controls / bottom nav items
   - actionable settings rows
   - actionable cards or list rows
6. Do not add route-level ripple wrappers when a shared primitive already provides one.
7. The top shell uses `components/app-ui/shell-action-surface.tsx` as its canonical interaction host.
8. Confirmation buttons get their ripple from the shared `components/ui/alert-dialog.tsx` primitive: `AlertDialogAction` and `AlertDialogCancel` host a clipped `MaterialRipple` (palette mapped from the shadcn variant) while preserving their appearance via the caller `className` (for example `app-critical-action`). Do not re-import the plain `@/components/ui/button` for confirmation actions or strip the ripple host; keep the action label inside the `z-10` content span so the ripple stays behind it.

## Labs Boundary

1. `app/labs`, `components/labs`, and `lib/labs` are experimental.
2. Labs may inform production patterns, but they do not define the Kai shell baseline.
3. A lab pattern must graduate through accessibility, mobile, token, and verification review before it moves into stock, Morphy, or app-ui ownership.

### Cache-First Vault UX

1. Vault-backed routes should prefer cache-first rendering after unlock.
2. The standard behavior is `SWR by route/session key`:
   - render cached information immediately when valid
   - refresh silently in the background only when the cache is stale
   - dedupe in-flight refreshes
   - do not re-fetch because of unchanged token churn
3. Cache keys should be based on:
   - `userId`
   - route scope
   - source selection
   - critical params
4. Visibility and interval refreshes should be stale-aware, not unconditional.
5. Unlock warmup can seed cache, but route loaders must still own stale-refresh policy.
6. New or changed screens must stay covered by `cd hushh-webapp && npm run audit:cache-coherence`.
7. Performance is part of the UX contract:
   - use the safest available render path before showing a blocking loader
   - preserve stale safe content while refresh runs
   - avoid bounce or blank reload effects when a warm snapshot exists
   - emit bounded route/cache KPI metadata for route readiness and refresh outcomes
8. Cache and performance events must be consumer-safe metadata only. Never log raw user values, PKM payloads, workflow IDs, portfolio values, prompts, or cache keys.
9. If a route cannot render from cache safely, the loading state must explain the real user-facing reason, such as locked vault, first setup, or reconnect needed.

## Icon Policy

Rules:

1. Use the canonical Phosphor icon registry with meaning-first selection.
2. Choose icons for what they depict, not for a vague use case:
   - use the registry's `Target`, `ChartBar`, `Buildings`, `Newspaper`, `UserCircle`, `Shield`, `Wallet`, etc. exports when they describe the surface directly
   - do not use generic `Sparkles` as a fallback for AI, optimize, onboarding, or premium semantics
3. For application-owned surfaces, import icons from `@/components/icons`. The registry owns official Phosphor geometry, native viewBoxes, and default weight so that shell, route, and Profile treatments stay visually aligned. Do not use dynamic icon loading for normal page chrome.
4. Icon emphasis must match text emphasis in active and highlighted states.
   All key aliases, password fields and the shell's vault unlock control use `AccentedKeyIcon`:
   the original canonical outline key artwork with Profile ink and a blue accent
   pinpoint. Keys have no translucent interior fill and ignore legacy yellow/gray
   colour overrides.
   Field keys remain 18px and the shell key remains 20px.
   Chat's To-do, Get the app and Connectors shortcuts reuse Profile's
   `--ios-account-label` structural ink and `--ios-account-accent` action details.
   To-do keeps its 850ms paper fold/text redraw; Get the app keeps its 850ms
   masked arrow/tray animation. Connectors uses the approved kit's four-loop
   Weave, preserving its 1040ms unfold, quarter-turn, interlace and settling.
   Two blue and two ink loops alternate, carrying their colour assignment
   between quarter-turns so completion and replay have no colour reset.
   Whole-row hover, keyboard focus and activation/tap play one finite cycle;
   labels and glyph bounds stay anchored. Re-entry during playback is ignored.
   Reduced motion is static, including live preference changes. Actions remain
   immediate. The paper's soft hover circle is a separate layer. Dark mode
   follows the same Profile tokens.
5. Prefer relative icons that describe the section or action directly.
6. When building custom icon wells or icon-bearing surfaces, preserve the canonical Phosphor assumptions:
   - native `viewBox="0 0 256 256"` and the registry's regular outline geometry, without translucent interior fills
   - visually centered composition
   - similar optical weight across sibling headers and actions
7. Refer to:
   - `.agents/skills/hushh-icon-theme/SKILL.md`

Agent accents never override semantic interaction, error, success or warning colors.
Use neutral icons for peer settings rows; service branding belongs only to actual
service rows with approved bundled assets. Keep the registry as the source of truth;
do not copy its configuration into page-local CSS or add another icon package.
Motion follows the existing tiered timing and reduced-motion contracts, including
the approved sheet entrance; there is no blanket 150 ms limit.

## Market-Specific Rules

1. `RIA’s picks` uses compact list rows, not oversized cards.
2. News rows do not get a second per-row news icon when the section header already carries that meaning.
3. Market overview should only promote metrics backed by providers that are actually configured in the active environment.
4. Degraded or delayed states should read as intentional status, not as broken empty cards.
5. Long browse lists must expose backend-backed pagination metadata and use explicit browse controls once the result set stops being comfortably scannable in one pass.
6. Root browse surfaces must not rely on load-all-then-slice page contracts when the result set can grow without bound.
7. Preview widgets should prefer a shared first-page cache when they open the same underlying manager surface; use `top=n` only for dedicated preview-only fetches.
8. Empty or single-page list views must not render pagination chrome.
9. Shared paginated list primitives should provide direct page-number navigation plus optional instant list-level swipe. Do not reimplement carousel-like paging per route.
10. A stock-analysis preview is a reversible decision state. It must retain a
    visible path to the recommendations/history view and research starters;
    a selected ticker must never trap a person in a preview or require
    browser navigation to research a different stock.

## RIA Information Architecture

1. `RIA` is a lightweight workspace shell, not a second dense operations dashboard.
2. RIA workspace navigation lives in the top shell: `Home / Clients / Picks`. The fixed bottom navigation remains `Chat / One / Connect / Feed`; Profile remains the rightmost top-bar action.
3. `/one/consent` is the single consent/request workspace for both investor and RIA personas.
4. `/ria/requests` remains only as a compatibility alias into `/one/consent`, not as a second consent system.
5. The shell contextualizes `/one/consent` as `One > Consent Center`; legacy `/consents` preserves inbound links by redirecting to that canonical URL.
6. Advanced PKM tools such as `PKM Agent Lab` should inherit the standard profile/privacy shell contract instead of introducing a separate hidden-route layout language.
7. Relationship views should stay grouped around:
   - relationship state
   - next action
   - available scope metadata
   - current grants
8. Workspace information views should open only after consent is active; pre-consent relationship surfaces stay metadata-only.
9. Persona-facing profile copy should use plain-language terms such as `Personal information`; keep `PKM` for developer-only surfaces.
10. Profile-family vault actions should live in the shared top app bar instead of route-local hero chrome.
11. Settings/menu group treatment should stay compositionally consistent from mobile through desktop rather than switching into a separate desktop card language.

## Documentation References

1. `docs/development/quality/design-system.md`
2. `docs/development/quality/profile-settings-design-system.md`
3. `docs/development/quality/app-surface-audit-matrix.md`
