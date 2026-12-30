# Render Performance Charter

## Visual Context

Canonical visual owner: [Mobile Reference Index](./README.md). That map holds the native shell top-down; this page is the frame-pacing contract beneath it.

```mermaid
flowchart LR
  surface["New surface\n(components/README rule 7)"] --> lint["verify:render-performance\n(ratchet, in CI)"]
  lint --> probe["In-app probe\n?perf=1 / launch argument"]
  probe --> sim["Simulator\nattribution only"]
  probe --> phone["Phone, Release\nxctrace hitches + probe"]
  sim --> report["Dated baseline\nperf/baseline-*.md"]
  phone --> report
  report --> bar["The bar\n≤ 5 ms/s, 0 frames > 50 ms"]
```

The bar for how the private agent moves on a phone, in numbers, and the
program that measures and defends it. It complements the motion duration
contract (the 150ms ceiling in `hushh-webapp/app/globals.css` and
`.agents/skills/improve-animations/AUDIT.md`): that contract says how long an
animation may run; this one says whether the frames inside it arrive. For
route-readiness, warm-cache revisit, single-flight catalog, and hub traffic
hygiene budgets across Web and native clients, see the
[Cache Coherence Reference](../contracts/cache-coherence.md).

## The bar

Measured on a real phone with the gestures below, three runs, median.

**Adaptive native-display refresh smoothness (`60 Hz` / `120 Hz` ProMotion and LTPO):** Never hardcode a `60 Hz` ceiling when designing, profiling, or verifying motion. Every surface targets and is measured against each device's native maximum display refresh rate (`<= 16.67 ms` per frame at `60 Hz`; `<= 8.33 ms` per frame on `120 Hz` ProMotion and LTPO panels) using compositor-only `transform` and `opacity` animations, zero forced synchronous layouts or layout thrash, zero dropped frames relative to native VSync, and real hardware verification on physical devices.

| KPI | Source | Target | Release gate |
|---|---|---|---|
| Hitch time ratio per gesture | Instruments *Animation Hitches* (`xctrace`) | ≤ 5 ms/s (Apple's "good") | ≤ 10 ms/s |
| p95 / p99 frame interval at native display rate (`16.67 ms` at `60 Hz`; `8.33 ms` at `120 Hz` ProMotion/LTPO) | in-app probe | ≤ native VSync budget / ≤ 2× budget (0 dropped frames) | p99 ≤ 50 ms |
| Touch to paint (the `0ms` start): finger down until the first frame that can show its effect is done | in-app probe, `input_to_paint_ms` | ≤ 2 frame budgets (`33.3 ms` at `60 Hz`, `16.7 ms` at `120 Hz`): no frame missed | ≤ 50 ms |
| Frames over 50 ms during any gesture | in-app probe | 0 | ≤ 1 per gesture |
| Forced synchronous layouts per second of scroll | Web Inspector (iOS), CDP tracing (Android, CI) | 0 | 0 |
| Tab switch, tap to settled | probe `→route` window + the 150ms token | ≤ 150 ms and no frame over 33 ms | |
| Chat streaming, frames over 33 ms per 10 s | probe idle bucket on `/one` | 0 | ≤ 2 |
| Android floor phone, janky frames | `dumpsys gfxinfo` | < 5% | < 10% |
| Threads web, same simulator, same gestures | reference session | meet or beat | |

Both native shells request the panel's peak refresh rate (`CADisableMinimumFrameDurationOnPhone`
in iOS `Info.plist` for ProMotion-capable iPhones and `preferHighRefreshDisplayMode()` in Android
`MainActivity.kt` locked to the active physical resolution), while WebKit's effective
`requestAnimationFrame` cadence still varies by device model and Low Power Mode. The probe measures
the real rate at boot and derives the budget from it (`8.33 ms` at `120 Hz` ProMotion/LTPO, `16.67 ms` at `60 Hz`) rather
than hardcoding a `60 Hz` ceiling or assuming `120 Hz` blindly. The boot reading is the **median**
frame interval over the first second, snapped to 30 / 60 / 80 / 90 / 120 Hz:
boot is when frames drop, and an average over it read a 120 Hz Android panel
as 102 Hz and judged it against a 90 Hz budget. The export keeps the mean as
`raf_hz.mean` for comparison, and a summary takes the rate most launches
agreed on.

**What `0ms` means.** No display can change sooner than its next frame. A `0ms`
start is a visible response on the first frame after the finger lands, with no
timer, network reply or route load in front of it. The probe times that frame;
it cannot see whether anything moved, so a new shared part also needs one
screen recording.

**Before believing a card, read its window kinds.** A flick, swipe, pan, tab
switch or pane opens `scroll`, `pager` or route windows. When every window
of such a gesture is a plain `tap`, the finger landed on a screen that does
not move (on 2026-09-22 a whole Android card measured the vault gate this
way and read 8 ms at 120 Hz); the summary marks the gesture "not measured"
and the card certifies nothing (mobile bug log B52).

## What costs frames here (and what does not)

`transition-all` is already at zero and CSS-only scans are saturated. The
cost on a phone is JavaScript and compositing:

1. **Non-passive touch listeners on `window`.** One makes WebKit wait for the
   main thread on every scroll frame in the app. Edge gestures stay passive.
2. **Custom-property writes on `<html>` per frame.** Each one invalidates
   style for the whole document. Per-frame writers write on the element that
   consumes the value (the pattern in `hushh-webapp/lib/navigation/top-shell-tab-swipe-progress.ts`).
   The same holds for a one-time write, and for any large container: a custom
   property is inherited, so one value on the chat restyled every message. If
   it must sit high in the tree, register it with `@property` and
   `inherits: false`.
3. **Body-wide subtree `MutationObserver`s.** They wake on every streamed
   token and every marker move. Observe the owning element or use explicit
   triggers (route settle, theme flip, resize, scroll idle).
4. **Blanket layer promotion.** A wildcard `will-change` held 170 glass
   surfaces as compositor layers; `backdrop-filter` already composites.
5. **Per-frame React state.** Audio meters, scroll progress and streamed
   text drive a CSS variable or a leaf store, never a `setState` per frame.
6. **Default chart animation and tooltip.** Recharts animates every series
   for 1500 ms on mount and on each information change, and its default tooltip
   trigger attaches `touchmove`, reading the container rect and re-rendering
   the chart on every frame of a flick that crosses it; series pass
   `CHART_ANIMATION_ACTIVE` and tooltips pass `CHART_TOOLTIP_TRIGGER` (tap
   inside the native shell).
7. **Layer order.** Floating primitives take their z-index from the `--z-*`
   ladder; a menu that opens behind a sheet is a ladder bug.
8. **Anything that rides a gesture on a property other than `transform` or
   `opacity`.** A bar that follows the scroll by recomputing its `height`
   pays one layout per frame, and under a `backdrop-filter` it repaints the
   blur with it. The travel goes on a transform and the part that leaves the
   screen simply leaves it.
9. **Delayed touch-feedback wrappers and pre-paint transition holds.** Web
   components that hold touch ripples behind `100-150 ms` scroll-disambiguation
   timers or attach per-button `MutationObserver`s, and route transitions that
   hold `startViewTransition` behind multi-frame timeouts, add perceived lag to
   every tap. Controls paint a `0 ms` `pointerdown` GPU ripple and press scale
   on Frame 1; route pushes commit immediately without exit holds.
10. **Capture-phase focus interception and whole-workspace composer state.**
    When bottom chrome is scroll-compacted (`--bottom-chrome-progress > 0`),
    tapping the composer must reveal chrome without capture-phase
    `preventDefault` eating input focus; header presence compaction responds
    directionally to upward/downward scroll deltas anywhere in a thread; and
    keystroke state stays isolated in leaf composer components. Restored
    transcript items, structured cards, and dynamic chunks render inside bounded
    error boundaries with guarded `ChunkLoadError` recovery so no malformed
    record or rollout skew wedges `GlobalError`.
11. **Selectors that make every small change recheck the page.** Tailwind's
    `group-has-*`, `peer-has-*` and `group-last` helpers, a page-wide `:has()`,
    and `[class~="..."]` leave the browser unable to tell what changed, so it
    restyles everything below. On an S24 a short chat reply caused 11 rounds of
    5,100 to 6,470 elements, 66 to 99 ms each. Use a plain class or a data
    attribute on the element itself; page state goes through
    `hushh-webapp/lib/ui/page-marks.ts`. After removing them, a class change on
    `<html>` touched 5 elements instead of 1,123 in a local browser.
12. **Starting work inside a gesture.** Saving, loading or mounting while
    something moves costs frames. Pass it to `afterMotion` from the shared
    `motion-activity` module, which runs it once nothing is moving.

To find the cause of a slow frame, record a Chrome trace with
`disabled-by-default-devtools.timeline.invalidationTracking` and its `.stack`
category. It names the element, the selector and the function that caused each
restyle. The first long task in a trace is the recording starting.

**Leaving and coming back.** A screen that slides away keeps its own header
height and top space until it is gone, or its content jumps. The way back uses
the same spring as the way in. A screen seen before opens on its last saved
copy and refreshes behind it. One sign shows, and only when newer data really
arrives: the edge of the header on Chat with One, the thin line at the very top
everywhere else. A saved copy only paints. It never answers a permission, a balance or free time,
and it never enables a button.

Load-bearing settings this program never touches: the Keyboard
`resize: "none"` contract and `--kb-height`, `ios.scrollEnabled: false` and
the DOM scroll root, the motion duration tokens, the single route-transition
engine, and `SwipeViews` as the only pager.

Two things the pager owes its hubs, both measured rather than assumed. A
gesture surface is the whole body below the tabs, not the rendered list:
`viewportMinHeight="fill"` measures the scroll root's remaining height once
per resize (root visible height, minus the pager's layout offset through the
`offsetParent` chain, minus what the root and each ancestor reserve below
it) and never per gesture frame. And a live pathname on native carries a
trailing slash that an authored href does not, so any comparison between the
two normalises first, or a re-tap of the current tab runs an exit beat with
no enter to pair with it (B51).

## Browser CI ownership

Absolute editor latency and History drawer timing run in the mandatory serial macOS
performance lane in Chromium and WebKit. History retains the 100 ms first-movement
limit and 360/260 ms entry/exit observation windows. The Linux layout lane retains
open/close endpoints, whole-panel displacement, stationary chat, interrupted pulls
and touch cancellation. Its software compositor is not the latency authority.
Neither runner replaces the physical-device frame-pacing checks above.

## Measuring

### The in-app probe

`hushh-webapp/lib/perf/frame-pacing.ts`, mounted by `hushh-webapp/components/app-ui/render-perf-probe.tsx`
and inert unless asked for. It records the interval between animation frames
and buckets them by gesture (sheet, drawer, pager, bottom nav, top tabs,
scroll, tap; a tap that changes route becomes `kind→route`; `type` while
keyboard input keeps coming; `viewport` when the visual viewport resizes,
which is the keyboard rising or falling with no pointer window open;
`stream` while an assistant reply carries `data-agent-streaming`) and by
route. Output has no personal information: no text, no element content, no
full URLs, no identifiers.

**React commit attribution.** A `Profiler` around the shell
(`hushh-webapp/components/app-ui/render-perf-profiler.tsx`) hands every commit
to the probe through `hushh-webapp/lib/perf/render-commit-sink.ts`. Production
React never calls it; `npm run cap:build:profile` (`next build --profile`)
aliases react-dom to its profiling build for attribution runs, which the
summary marks as such and never certifies. Each window then carries
`commits` (count, total, max, top three) and a window that crossed a route
change carries `route_enter` (the destination's first commit and its first
frame, also left as the `hushh:route-enter` and `hushh:route-first-frame`
performance marks for Web Inspector); the summariser prints the route-enter
attribution table. First reading (simulator, attribution only): a tab switch
to `/one` ran 11 commits totalling 13 ms inside a window whose worst frame
was 81 ms; `/one/feed` 38 commits, `/one/connect` 51. The first frame is not
one render; it is many small state updates after mount, each forcing style
and layout.

**The idle clock.** Periodic work at rest goes through
`hushh-webapp/lib/perf/idle-scheduler.ts` (`registerPeriodicTask`, and
`useCoarseClock` / `usePeriodicTask` in `lib/perf/use-periodic-task.ts`): a
task with interval N runs at multiples of N on the wall clock, so every task
sharing an interval shares one wake; the wake runs after an animation frame
and a macrotask, never while the document is hidden, and catches up on
return. The feed's three 45 s pollers, the consent reconciles, the Puppy
link poll, the location map's marker and share-count refreshes, the visible
grant refresh and the 1 s, 5 s, 10 s, 15 s, and 30 s clocks ride it. The
`interval-state-tick` rule flags a private `setInterval` that only does
`setX(Date.now())`.

Switch it on with `?perf=1` (or `?perf=hud` for an on-screen readout) on any
URL; the session remembers it. Inside the iOS shell, launch with the
argument `-CapacitorStorage.hushh_perf_probe 1`:

```bash
xcrun simctl launch booted com.hushh.app -CapacitorStorage.hushh_perf_probe 1
xcrun devicectl device process launch --device <id> --terminate-existing com.hushh.app -CapacitorStorage.hushh_perf_probe 1
```

Read it back with `window.__hushhPerf.export()` (also printed to the console
behind the `HUSHH_RENDER_PERF_JSON=` marker), from the `sr-only`
`[data-testid="hushh-perf-status"]` element, or on native from
`Documents/hushh-perf/<run>.json` in the app container (`Data/` on Android),
written every 10 s while no gesture is in flight.

### Native instruments

- iOS presentation truth: `xcrun xctrace record --template 'Animation Hitches' --device <id> --attach App --time-limit 90s --no-prompt --output <trace>`. Attach the app: WKWebView compositing is UI-process side.
- iOS attribution: Safari Web Inspector Timelines (Rendering Frames, Layout & Rendering, JavaScript & Events) on a Debug build, or on a Release build made inspectable with `xcodebuild -configuration Release CAPACITOR_DEBUG=true`. A Layout record with a call stack is a forced synchronous layout; count them per second of scrolling.
- iOS JavaScript cost: `xcrun xctrace record --template 'Time Profiler' --all-processes` (the JavaScript thread lives in the WebContent process).
- Android: `adb shell dumpsys gfxinfo com.hussh.app reset`, gestures, then `dumpsys gfxinfo com.hussh.app framestats`; Chrome DevTools over `chrome://inspect` shows forced reflows for the same JavaScript, which is the cheapest attribution even for iOS findings.

Metric summaries (`summarize-xcresult-metrics.mjs`) preserve original numeric
samples and medians: a measured `0.004 s` hitch must not become report zero.
An export with positive FPS but zero rendered frames does not establish
compositor acceptance; preserving precision cannot recover missing frames.

Simulator numbers are attribution only. A simulator renders through the
Mac's GPU and reports the Mac's refresh rate; it finds causes and cannot
certify a frame rate. Sign-off numbers come from a phone, Release build,
test mode off, probe HUD off.

### The gesture card

Three runs each, median reported: feed flick (five down, five up), bottom
nav switch (One → Feed → Kai → Location → Connect → One, 1.5 s dwell), top
shell pager swipe (Kai market/portfolio/analysis; Location tabs), profile
pane open and drag-dismiss, holdings drawer open and drag-close, chat stream
for 30 s, Kai chart flick, Location map pan (native map: hitches only), and
cold start to the first interactive tab.

### The truth lane

`PERF_ATTACHED=1 PERF_CONFIGURATION=Release IOS_DEVICE_ID=<udid> HUSHH_PERF_TIER=<tier> npm run perf:ios:card`
runs the same card with test mode off on a Release build: each surface is
its own launch with only the probe argument and a route argument the probe
honours (`-CapacitorStorage.hushh_perf_route /one/kai`), the vault is
unlocked with the passphrase method from the process environment (never
Face ID; the value is never logged and the log is discarded if it contains
it), and the reviewer bridge and its status poll are absent. This is the
certifying run; the summary says so only when all three hold (phone,
Release, test mode off). `PERF_SECTION=feed|chat|kai|location|all` runs one
surface or all four; `chat` launches at `/` (the Chat tab, the only route
where the composer mounts), sends a fixed prompt and holds a 30 s window
named `chat-stream-30s`.
The Release build sets `ENABLE_TESTABILITY=YES` because the scheme's
unit-test target does `@testable import App`; it keeps `-O`.
The unlock step closes the system passkey sheet if it appears (the gate no
longer starts the passkey by itself on a device where it has not yet
succeeded, so on a fresh phone it does not), retypes after a mismatch, and
the card deletes the run's `.xcresult` bundles as soon as the test exits
(XCTest records typed strings in them). The chat section is a keyboard
exchange in four named gestures: `chat-keyboard-show` (composer tap, the
keyboard's presence asserted), `chat-keyboard-type` (the prompt typed
through the keyboard), `chat-stream-30s` (send and the reply, a real
stream since HushhStream, bug log B39) and `chat-keyboard-dismiss`. After
the rise has settled, and outside any measured window (an accessibility
snapshot of the WebView blocks the page's main thread, so the lane never
polls while frames are being counted), the test reads the composer field's
bottom edge and the keyboard's top edge and the summary carries the gap in
points (`keyboard_geometry`). The composer belongs just above the keyboard's
edge; on the phone it once sat 138 pt above it (bug log B44).

Every window also keeps its three longest frames with their offset from the
window's start, the three longest Event Timing entries by name (with the
handler's own processing time), and the document's element count at close.
The summary prints these as a "Stalls" table for every window with a frame
over 50 ms: it is what tells a React commit from a style pass from an event
handler from a stall the page did not cause (a 614-element document cannot
spend 80 ms in a style pass; a frame with no event and no commit under it
is the system, or a layout the size of the change explains).

Two things that must move as one are measured as one: on the chat route,
every scroll-window frame reads the navigation stack's and the composer's
transforms and the window keeps their largest vertical divergence
(`bottom_chrome_sync`, a "Bottom chrome sync" table in the summary; keyboard-up
frames are skipped because the composer lifts on `translate` while the hidden
navigation does not lift at all). Two bars on one clock read 0 px; the phone
read 73 px, the navigation's whole travel, before bug log B46.

When the table cannot decide, a one-launch experiment can: `PERF_EXPERIMENT=<name>`
on the card (native launch argument `hushh_perf_experiment`, applied by the
probe, named in the export; such a run never certifies). `autocorrect-off`
and `spellcheck-off` change the chat composer's text-input traits before it
is focused; `kb-inset-off` makes KeyboardInsetManager leave `--kb-height`
alone. Measured on the iPhone 16e (bug log B43): the typing stall is
WebKit's autocorrection and spell-check work for the system keyboard (gone
with `autocorrect-off`), and the keyboard-show stall is the system
keyboard's presentation (unchanged with `kb-inset-off`). The keyboard is
the same for every app; the lane records these so they are never chased
as page defects again.

On a native shell the keyboard never resizes the WebView, so the root chat
composer lifts itself: `--kb-height` lands once at `keyboardWillShow` with
the keyboard's final height, and the composer form moves on the CSS
`translate` property with the keyboard's own duration and curve
(`--kb-motion-duration`, `--kb-motion-curve` in `globals.css`), composited
and independent of the nav-ride `transform`; its padding stays at the resting
value, so no layout runs during the rise.

### Android

The same card, the same two lanes, one phone over adb. The probe is the same
module; it reads its switch from the Capacitor Preferences keys
`hushh_perf_probe` and `hushh_perf_route` (the Preferences plugin stores them
in `SharedPreferences("CapacitorStorage")`), which is how the iOS launch
argument reaches it. On Android:

- **Extras, debuggable builds only.** `MainActivity` honours the intent extras
  `HUSHH_PERF_PROBE` (boolean) and `HUSHH_PERF_ROUTE` (app-relative path) and
  seeds the two keys before the WebView loads; a debuggable launch without
  the extras removes them, so nothing persists past the run. A non-debuggable
  build never touches them (`PerfProbeLaunchPolicy`, pinned by
  `hushh-webapp/android/app/src/test/java/com/hussh/app/PerfProbeLaunchPolicyTest.kt`).
  `adb shell am start -n com.hussh.app/.MainActivity --ez HUSHH_PERF_PROBE true --es HUSHH_PERF_ROUTE /one/kai`.
- **Attribution card:** `ANDROID_SERIAL=<serial> npm run perf:android:card`
  (`hushh-webapp/scripts/perf/android-perf-card.sh`). Builds the web export into
  `.next-native-android` (its own dist dir, under a build lock shared with the
  iOS lane, through `hushh-webapp/scripts/native/with-android-native-env.mjs`),
  syncs it, assembles the debug APK, installs it in place, and launches each
  surface through the native test bridge (reviewer login, vault passphrase as
  intent extras, exactly as the cold UI audit does) plus the probe extras.
  `hushh-webapp/scripts/perf/android-perf-gestures.mjs` drives the gestures
  with `adb shell input`, finds the bottom-bar tabs and the pane controls
  through `uiautomator dump`, stamps every `PERF_GESTURE` line with the
  phone's clock (the probe's windows are stamped there too), and wraps each
  gesture group in `dumpsys gfxinfo com.hussh.app reset` / `framestats`
  (`hushh-webapp/scripts/perf/parse-gfxinfo.mjs`). The summary carries both:
  the probe's rAF intervals inside the WebView and HWUI's janky share and
  percentiles for the app window (`hushh-webapp/scripts/perf/merge-android-gfxinfo.mjs`).
  Debug build, bridge on: attribution only.
- **Truth lane:** `PERF_ATTACHED=1 ANDROID_SERIAL=<serial> npm run perf:android:card`
  runs `hushh-webapp/android/app/src/androidTest/java/com/hussh/app/AttachedRenderPerfTest.kt`
  (UIAutomator, `androidx.test.uiautomator:uiautomator:2.3.0`) under
  `am instrument`: each surface is its own launch with only the probe keys
  seeded, the vault is unlocked with the passphrase method typed into the
  `Vault passphrase` field (never biometrics), the reviewer bridge and its
  status poll are absent, and the same gestures run through `UiDevice`. With
  `PERF_CONFIGURATION=Release` it builds the `perf` build type (release
  settings, `debuggable false`, signed with the debug key so it installs
  without release material; `-PhushhTestBuildType=perf` points the test APK at
  it) and the summary says `certifies=true`. Because `run-as` needs a
  debuggable build, the test copies the probe exports and gfxinfo dumps into
  `Download/hushh-perf` through MediaStore for the card to pull and delete.
  The instrumentation lives in the app's own process, so the app is never
  force-stopped between surfaces; `FLAG_ACTIVITY_CLEAR_TASK` boots a fresh
  activity, WebView and probe run instead.
- **Passphrase rule.** The value reaches the phone only on a command line a
  script builds (`am start --es`, `am instrument -e`), never a file, gradle
  property or `setprop`; every file the card keeps is grepped for it and
  removed if it appears; no `env` dump anywhere.
- **The screen.** The card sets `svc power stayon true` for the run and
  restores the setting; a secure keyguard cannot be passed from adb, so a
  locked phone fails fast (`PERF_BLOCKED reason=keyguard`) instead of
  measuring the lock screen.
- **Refresh rate.** `dumpsys display` while the app is in front reports the
  active mode; the probe reports what the WebView actually delivers
  (`raf_hz`). The two can differ: a 120 Hz panel is only a 120 Hz WebView if
  Chromium and the frame-rate policy agree, and that is a Phase 3 platform
  question (`Window.attributes.preferredDisplayModeId`,
  `Surface.setFrameRate`), not something the card changes.
- **Threads and X on the same phone:** `PERF_THIRD_PARTY=1` flicks their feeds
  with the same swipes and records `dumpsys gfxinfo` for each (HWUI only;
  there is no probe inside them). Native lists there against a DOM scroller
  here, same phone, same flick, same HWUI unit.

### Threads on the same phone

Native Threads is an App Store binary, which Instruments cannot attach to,
but XCUITest can drive it by bundle identifier and
`XCTOSSignpostMetric.scrollDecelerationMetric` scores its UIScrollView
deceleration in Apple's own hitch unit (`testThirdPartyFeedScrollBenchmarkThreads`,
opt-in with `HUSHH_ENABLE_THIRD_PARTY_SCROLL_BENCHMARK=true`; read the result
with `hushh-webapp/scripts/perf/summarize-xcresult-metrics.mjs`). X aborts
itself under any XCUITest-driven session and cannot be measured this way.
Beyond the flick, `testThirdPartyPagerSwipeBenchmarkThreads` scores the
home pager drag (dragging and deceleration signposts),
`testThirdPartyBottomNavBenchmarkThreads` records the clock and CPU of a
round of tab switches (a UIKit tab bar does not animate, so Apple has no
hitch signpost for it) and `testThirdPartyOpenDismissBenchmarkThreads`
records `navigationTransitionMetric`, which only fires for a
UINavigationController push/pop (Threads' post open is not one). On Android
the same four gestures are driven on Threads and X with HWUI counted per
group (`PERF_SECTION=reference`); see the Android baseline.
One's feed scrolls a DOM element that instrument cannot see, so One's number
is the probe's frame-interval hitch on the identical flick. Two further
symmetric methods, same phone, same gesture, same session:

1. **Threads web in Safari, same sampler.** Enable Web Inspector on the phone
   (Settings > Safari > Advanced > Web Inspector), sign in to threads.com in
   Safari, then on the Mac: Safari > Develop > the phone > the threads.com
   tab > Console. Paste `hushh-webapp/scripts/perf/web-frame-sampler.js`, run
   `__frameSampler.start("feed-flick")`, do the card step, `__frameSampler.stop()`.
   It prints the same p95/p99/max/frames-over-50/hitch numbers the in-app
   probe reports, computed the same way. It records frame intervals only.
2. **Native Threads and One, screen recording.** Control Center > Screen
   Recording, ten seconds of the same flick in each app, AirDrop both files
   to the Mac, then `hushh-webapp/scripts/perf/video-frame-drops.sh <file> <label>`
   for each. A frame the app failed to deliver is a repeat of the previous one
   on the recording; the script reports delivered %, repeated frames and the
   worst stall. Crude, but applied identically to both apps.

The device's native maximum refresh rate is always the bar: never hardcode a
`60 Hz` ceiling when designing or verifying motion. A `60 Hz` panel carries a
`16.67 ms` frame budget, while a `120 Hz` ProMotion or LTPO panel carries an
`8.33 ms` frame budget with high-refresh display mode enabled
(`CADisableMinimumFrameDurationOnPhone` on iOS and
`preferHighRefreshDisplayMode()` on Android) and is judged against native VSync
with compositor-only `transform`/`opacity` animations, zero layout thrash, and
real physical-device verification.

### Threads web as the reference

Same simulator, Mobile Safari, the founder signed in, Web Inspector only,
metrics only: frames over budget, forced layouts per second, layer count,
JavaScript share of the main thread, for the same gestures where they
exist. Also recorded, from the DOM and stylesheets: which element scrolls,
`content-visibility` and `contain` use, `will-change` count, backdrop filters
active while scrolling, listener passivity, virtualisation. The comparison
table lives in the baseline report and re-ranks the remaining work.

## Defending it

- `npm run verify:render-performance` (also the fourth link of
  `verify:design-system`, so CI runs it): fifteen rules with an allowlist
  that only tightens, including `backdrop-filter-on-list-row` (a
  `backdrop-blur` class on a keyed list element; a row that moves under a
  flick re-samples its backdrop every frame, so blur stays on fixed chrome). `hushh-webapp/scripts/architecture/render-performance-allowlist.json`
  carries today's debt; `--write-allowlist` rewrites it after debt is paid.
- `hushh-webapp/__tests__/ui/layer-order.contract.test.ts` pins the `--z-*` ladder;
  `hushh-webapp/e2e/profile-pane-layer-order.spec.ts` proves the browser stacks it.
- `hushh-webapp/__tests__/morphy-ux/blur-promotion.contract.test.ts`,
  `hushh-webapp/__tests__/components/finance-charts-animation.contract.test.ts`,
  `hushh-webapp/__tests__/components/profile-pane-contract.test.ts` (passive gestures),
  `hushh-webapp/__tests__/components/profile-pane-admission.test.tsx` (the pane
  commits only its header and a static shell for the first slide frame and
  builds the Profile page after it; `hushh:profile-pane-first-frame` and
  `hushh:profile-pane-content` performance marks time the two on a device),
  `hushh-webapp/__tests__/lib/ambient-chrome.test.ts` (no `<html>` writes, no body
  observer), `hushh-webapp/__tests__/components/agent-voice-edge-glow.test.tsx` (idle
  glow does nothing) each hold one fix in place.
- `hushh-webapp/__tests__/lib/ui/page-marks.test.ts` refuses the selectors in
  point 11.
- Any change to the shell scroll engines, sheets, streaming or the masks
  ships with before/after probe numbers in the commit message.

## Reports

Dated baselines live beside this file under `perf/` as
`baseline-YYYY-MM-DD-<tier>.md` with the machine copy as JSON. The tier is
redacted (`ios-mid-2024`, `android-floor-2023`); no device names or serials.
`ios-sim` is never a sign-off tier.
