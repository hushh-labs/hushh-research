# Morphy (`@hushh/morphy`)

Morphy UX is the frontend design-system root for reusable UI primitives and interaction behavior.

## Owns

- design tokens
- shared card and surface primitives
- motion helpers
- ripple/state layers
- reusable low-level UI utilities

## Does not own

- app shell composition
- route-level page chrome
- feature-local UI structure

Those stay in:

- `hushh-webapp/components/app-ui/*` for semantic shared app composition
- `hushh-webapp/components/<feature>/*` for feature composition

## Package layout (`@hushh/morphy`)

Morphy ships as the in-repo workspace package `hushh-webapp/packages/morphy`,
versioned with the uniform `YY.M.N` release (`./bin/hushh release
verify-versions` checks `packages/morphy/package.json`). Import it by subpath;
there are no compatibility re-exports at the old `lib/morphy-ux` paths.

| Subpath | Owns |
| --- | --- |
| `@hushh/morphy/tokens` | Color, surface, typography and motion tokens, plus the generated spring easing tokens (`src/tokens/motion-springs.generated.css`) |
| `@hushh/morphy/physics` | Springs (critically damped by default, one small `press` bounce preset), the one pan recognizer, momentum and snap points |
| `@hushh/morphy/ui` | Primitive components: buttons, comboboxes, sheets and drawers (`task-surfaces`), the `SwipeViews` pager, segmented controls, ripple |
| `@hushh/morphy` | The legacy root barrel (utilities, GSAP presets, streaming text) |

The package may use stock primitives (`@/components/ui`, `@/components/icons`)
and small host contracts (`@/lib/capacitor/app-haptics`, `@/lib/utils`), but
never app routes, services or `app-ui` composition; ESLint enforces that.

### Motion

1. Springs live in `src/physics/closed-form-spring.ts` (`SPRING_PRESETS`):
   `default` and `drawer` are critically damped; `press` carries the only
   bounce and is reserved for press-release of small controls. Releases are
   seeded with the finger's velocity and every spring is interruptible.
2. `src/physics/gesture-recognizer.ts` is the single pan recognizer (scroll-first
   lockout, horizontal cone, 1:1 tracking from the recognition point,
   velocity, rubber-band, edge lane). `src/physics/decay.ts` adds momentum and
   snap points.
3. CSS runs the same curves: `node packages/morphy/scripts/generate-motion-tokens.mjs`
   samples the presets into `linear()` tokens (`--morphy-spring-<name>-duration`
   / `-ease`), with an `@supports` fallback to the previous duration and curve
   for WebKit without `linear()`. Tailwind's default transition duration and
   timing function resolve to `--morphy-spring-default-*`, so every bare
   `transition-*` class is spring-driven. The default spring is pinned to
   Tailwind's 150ms so timers that wait on a transition keep their timing.
4. `npm run verify:design-system` runs `scripts/design/verify-motion-tokens.mjs`,
   which refuses new raw `cubic-bezier(`, Tailwind `ease-*` or arbitrary easing,
   and literal transition durations outside this package. Today's debt is the
   allowlist in `scripts/design/motion-token-allowlist.json`, which can only
   shrink. Keyboard-synced motion, indefinite loops and reduced-motion
   branches are exempt; mark any other deliberate exception with
   `motion-gate: allow <rule-id> -- <reason>`.

## Start Here

- `card.tsx`
- `surfaces.tsx`
- `button.tsx`
- `motion.ts`
- `tokens/*`

Page-entry animation excludes switch controls and their descendants on both
initial and deferred mounts. Switches own their thumb movement; applying a GSAP
transform on top of CSS translation can double the thumb's travel. Animate the
surrounding section instead.

## Accent system (single switchable identity)

All accent color flows through the `--app-accent-*` CSS family declared in
`app/globals.css`: Blue by default, Molten Gold under
`html[data-accent="gold"]` (user preference in Profile → Preferences → Accent,
managed by `lib/theme/accent.ts`, applied pre-paint by the inline script in
`app/layout.tsx`). Rules:

1. Never hardcode an accent hex in a primitive or component. Consume
   `var(--app-accent)`, `var(--app-accent-deep)` (text on light),
   `var(--app-accent-tint)`/`-surface` (fills), `var(--app-accent-ring)`
   (focus/hairlines), `var(--app-accent-fg)` (text on solid accent).
   `npm run verify:accent-tokens` enforces this.
2. Legacy names (`--morphy-primary-*`, `--brand-*`, `--foundation-gold-*`,
   `--tone-blue*`) are aliases of the family; both dark mode and the accent
   preference flip automatically.
3. Promoted surface grammar lives in `tokens/surfaces.ts` (className constants)
   and `ui/surface-primitives.tsx` (StatusPill, SectionCard, TaskFlowHeader,
   QuickPathRow, EmptyState, banners, AvatarBubble). Feature routes re-export
   from these instead of forking their own copies; the One Location redesign
   was the reference implementation and now consumes the promoted modules.

## Apple design grammar (material effects)

Morphy adopts the Apple web design principles as enforceable grammar
(`npm run verify:accent-tokens` fails violations):

1. **Press physics.** A press is flat: a colour or opacity state change plus
   the md-ripple from the pointerdown point, clipped to the control's shape.
   No press scale, spring, or bounce anywhere (`active:scale-*` included).
   Both Buttons (`components/ui/button.tsx`, `packages/morphy/src/ui/button.tsx`) ship
   the ripple on by default; a plain `<button>` adds `<MaterialRipple />` and
   `relative`. Under `prefers-reduced-motion` the ripple becomes an
   opacity-only press layer. The legacy `.press-scale` utility is now a flat
   opacity dim. Guarded by `__tests__/components/press-ripple.contract.test.tsx`.
2. **Radius grammar.** `--app-radius-pill` = action signal and direct-entry
   field geometry through `--app-input-radius`; `--app-radius-lg` = compact
   utility cards; `--app-radius-sm` = compact utility rects. The shipped
   `--app-card-radius-*` contract stays canonical for app cards. Compound
   fields keep their inner controls square while the outer shell owns the
   capsule. No in-between radii in new primitives.
3. **Weight ladder.** 300 / 400 / 600 / 700 only; `font-medium` (500) is
   deliberately absent from this folder. Labels 400, emphasis 600, weight 300
   is the rare "airy" cue.
4. **Elevation doctrine.** No shadows on chrome; elevation = surface change +
   backdrop blur (`--app-blur-frosted`). The single photographic shadow is
   `--app-shadow-product`, reserved for imagery resting on a surface.
5. **Product text uses Inter Variable (SIL OFL 1.1).** `--font-app-*` loads the
   self-hosted `Google Sans Flex` variable font (`100` to `1000`, optical
   sizing, including true `500` Medium); unsupported glyphs use the platform
   fallback, and `Plus Jakarta Sans` remains loaded for the hussh wordmark. Code
   and uppercase metadata use the system monospace stack. Never bundle Apple
   font files.

## Motion system (single source of truth)

All motion in the app is driven by CSS custom properties declared once in
`app/globals.css` and mirrored in `motion.ts`. Never hand-pick durations or
easings in a component — reference the tokens so the whole app shares one frame.

### Tokens

- Durations: `--motion-duration-xs|sm|md|lg|xl|xxl` (75 → 150ms).
- Easings: `--motion-ease-standard|accelerate|decelerate|emphasized`.
- Overlay set (dialog/popover/sheet/menu/tooltip):
  - `--motion-overlay-enter-duration` / `--motion-overlay-enter-ease`
    (decelerate — surfaces settle in).
  - `--motion-overlay-exit-duration` / `--motion-overlay-exit-ease`
    (slightly quicker accelerate — dismissal stays responsive, never snaps).

### Rules

1. **Enter and exit are both first-class.** Every appearing element must also
   define its disappearing animation. Open/close are symmetric: if open slides
   from a side, close slides back to that side.
2. **Open = decelerate, close = accelerate.** Close is a touch faster than open
   so dismissal feels crisp without reading as a hard cut.
3. **Animate only `opacity` and `transform`** so frames stay GPU-composited.
4. **One driver per concern.** Overlay enter/exit is centralized in globals.css
   under "UNIFORM OVERLAY MOTION" via the Radix `data-slot` + `data-state`
   attributes — components keep their directional `slide-*`/`zoom-*` utilities
   but inherit uniform duration + easing. Do not re-specify timing per overlay.
5. **Scrims fade with their surface.** Dialog/sheet/drawer/alert-dialog put the
   blur/tint on the Radix `*-overlay` (which owns the open/close lifecycle), not
   a static sibling `<div>` — otherwise the backdrop vanishes instantly and the
   surface looks like it snaps shut.
6. **Respect `prefers-reduced-motion`.** Every motion block has a reduced-motion
   guard that collapses animation to ~0ms.

### Route transitions

`useRouteTransition`, mounted once in `app/providers.tsx`, owns route motion.
It uses the existing browser View Transitions API when supported, capturing
only route content while shell chrome stays live. The fallback uses
60 ms exit and 160 ms enter tokens. Keep hook timers and CSS tokens aligned.
Do not add per-route transition engines or an app-wide GSAP entrance.

- Full navigation releases the capture when React commits the destination.
  If it has not committed within 120 ms, skip the snapshot and keep the old
  canvas live. Deadline cleanup belongs to that capture, even if query state
  has already settled the logical intent. A new shell interaction cancels
  the visual transition without consuming the action.
- Contextual navigation, such as bottom-tab selections and query-owned panes,
  commits immediately. Do not fade the shell for these frequent interactions.
- History writes remain synchronous. Next may write history after the
  `router.push` microtask; the current committing intent owns that
  matching destination until settlement. Stale or unrelated intents do not
  suppress another route's motion.
- Query, hash and same-path writes stay shallow. Reduced motion skips route
  animation. Authored Back still uses the shared Back hierarchy.

Persistent controls and generated actions use the interaction coordinator.
The link interceptor and compatibility History observer feed the same owner.
Use Next navigation rather than full-document refreshes for internal journeys.

### Content and overlay motion

Use `.motion-step-enter` for new information or a deliberate wizard step, with
shared motion tokens and reduced-motion behavior. Existing transcript rows,
retained tabs and warm lists should be visible immediately. Do not stack a
second fade beneath a parent entrance or controlled pager. Chat's entrance
eligibility is presentation state; history/restoration metadata continues to
own its existing action and authorization semantics.

Shared popovers need one DOM-backed child per Radix portal so Presence can
observe the exit animation. Keep optional scrim and content in separate portals
with their existing sibling order. Verify dismissal, trigger focus restoration
and a usable underlying page; do not apply this workaround to portal primitives
that already handle children independently.
