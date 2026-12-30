# Render Performance Kernel

Frame pacing is a contract, not an audit. The bar in numbers, the in-app
probe, the native instruments and the gesture card live in
`docs/development/mobile/render-performance-charter.md`; this is the working
rule set a surface inherits when it is built.

## Every new surface

1. Animates only `transform` and `opacity`. Height, width, top, left, margin
   and padding relayout every frame; use a transform or `grid-template-rows`.
2. Never writes a custom property on `<html>` per frame. A write there
   invalidates style for the whole document; write on the element that
   consumes the value, as `lib/navigation/top-shell-tab-swipe-progress.ts` does.
3. Never registers a non-passive `touchmove`/`touchstart`/`wheel` listener on
   `window` or `document`. WebKit then waits for the main thread on every
   scroll frame in the app. `touch-action` on the scroll root refuses a pan.
4. Never watches `document.body` with a subtree `MutationObserver`. It wakes
   on every streamed token and marker move; observe the owning element or use
   explicit triggers (route settle, theme flip, resize, scroll idle).
5. Sets `will-change` only for the gesture that needs it, and clears it after.
   No wildcard selectors, no permanent `will-change` on a fixed overlay.
6. Never drives a React state update from an audio, scroll or streaming
   frame. A CSS variable written from the loop, or a leaf store with
   `useSyncExternalStore`, carries per-frame values; React commits at
   boundaries. `components/agent/agent-voice-waveform.tsx` is the pattern.
7. Passes `CHART_ANIMATION_ACTIVE` (from `components/ui/chart.tsx`) to every
   Recharts series and `CHART_TOOLTIP_TRIGGER` to every Recharts tooltip; the
   defaults are a 1500ms animation on mount and on each data change, and a
   tooltip that re-renders the chart on every touch frame of a flick.
8. Takes any z-index from the `--z-*` ladder in `app/globals.css`: transient
   menus above dialogs above sheets above chrome. A menu that opens behind a
   sheet is a ladder bug, never a reason for a new number.
9. Uses the `.motion-step-enter` utility or the single route transition; no
   second motion engine, no per-node GSAP on high-churn surfaces.
10. Paints `0ms` Frame-1 tactile feedback on `pointerdown`: the next frame the
    display can draw, measured as `input_to_paint_ms` at two frame budgets or
    less. Never use web
    components or ripple wrappers that hold touch feedback behind a `100-150ms`
    scroll-disambiguation timer or attach per-button `MutationObserver`s. Use
    lightweight CSS/GPU `pointerdown` ripple + flat opacity press state
    (`active:enabled:opacity-[0.86]`, no press-scale bounce per
    `press-ripple.contract.test.tsx`) with `touch-action: manipulation` across
    interactive controls.
11. Commits route transitions immediately. `useRouteTransition` must never block
    `startViewTransition` behind multi-frame `setTimeout` holds or delay
    `router.push` behind exit animations. Isolate `usePathname`/`useSearchParams`
    consumers to leaf chrome components rather than root provider wrappers.
12. Isolates high-frequency input state (such as `<ChatComposer>`) into leaf
    components so keystrokes never re-render full transcript workspaces.
13. Preserves first-tap composer focus and directional scroll motion in Chat:
    when bottom chrome is compacted (`--bottom-chrome-progress > 0`), tapping the
    composer reveals bottom chrome without capture-phase `preventDefault`
    blocking native input focus. Header character compaction responds
    directionally to upward/downward scroll deltas anywhere in the conversation,
    not only at `scrollTop === 0`.
14. Isolates restored transcript rows, structured experience cards, and dynamic
    chunks inside bounded React error boundaries, and handles `ChunkLoadError`
    skew with a guarded one-shot reload so no single malformed record or deploy
    rollout wedges `GlobalError`.
15. Retains the four primary signed-in workspaces (`Chat`, `One`, `Connect`,
    `Feed`) and admitted Profile drawer DOM inside React 19 `<Activity>`
    boundaries (`components/app-ui/retained-primary-tab-deck.tsx` and
    `components/app-ui/profile-pane.tsx`) with per-workspace CSS layout
    containment (`contain: layout style`), immediate teardown on vault relock or
    owner switch, and `stripTransientOverlaySearchString` query isolation so
    opening or closing drawers never re-renders covered workspaces.
16. Drives spring indicators on the GPU compositor thread via the Web Animations
    API (`runCompositorTransformSpring` in `packages/morphy/src/physics/closed-form-spring.ts`)
    rather than per-frame JavaScript `requestAnimationFrame` loops during route
    commits, retains Next.js 16 client router segments (`staleTimes`) to avoid
    redundant `?_rsc=` trips on `/one/*` drill-ins, and verifies `?perf=1`
    frame pacing against the local runtime + Floci stack before promoting to
    `dev`.

## Proving it

- `cd hushh-webapp && npm run verify:render-performance` refuses a violation;
  the allowlist beside it carries today's debt and only shrinks
  (`--write-allowlist` after paying debt down; `// perf-lint: allow <rule> -- <reason>`
  for a justified site).
- A change to the shell scroll engines, sheets, streaming or the chrome masks
  ships with before/after numbers from the in-app probe: `?perf=1` on the
  web, `-CapacitorStorage.hushh_perf_probe 1` as an iOS launch argument;
  `window.__hushhPerf.export()` returns the JSON.
- Simulator numbers attribute; a phone certifies. The sign-off report is a
  dated file under `docs/development/mobile/perf/`.

## Do not touch

The Keyboard `resize: "none"` contract and `--kb-height`, `ios.scrollEnabled:
false` and the DOM scroll root, the motion duration tokens, the single route
transition engine, and `SwipeViews` as the only pager. Each is load-bearing
and documented where it lives.
