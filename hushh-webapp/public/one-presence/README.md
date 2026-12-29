# One activity artwork

The chat header and One Feed/Profile sheet receive the same presentation state
from `AgentChatWorkspace`. This observes current work; it does not classify
message text or change agent decisions.

| Activity | State | Video | Label in the header |
| --- | --- | --- | --- |
| No foreground work | `connected` | `video/idle.mp4` (turns right and left at 0.75 speed, rests facing front for 1.5 s before and after each turn) | Ready, or Connected |
| The app has just opened | `connecting` | `video/connecting.mp4` (plays once, then hands over to idle) | Connecting |
| Accepted turn preparing memory or waiting for a response | `thinking` | `video/thinking.mp4` (loops) | Thinking |
| Tool, drafting, searching, checking or writing a reply | `working` | `video/working.mp4` (loops) | the specific job, for example Writing |
| Voice speaking, or a reply that has just finished | `answering` | `video/answering.mp4` (loops) | Speaking, or Done |
| Waiting on a helper such as Google sign-in | `waiting` | `video/waiting.mp4` (loops) | Waiting |
| Something meaningful was just finished or built (rare) | `milestone` | `video/milestone.mp4` (2 s, plays once, then hands over to idle) | Done |

The chat header and One Feed/Profile sheet receive the same presentation state
from `AgentChatWorkspace`. This observes current work; it does not classify
message text or change agent decisions. A label such as Summarising or Writing
is a job name, not a video: the video is the broad state and the label says
what the job is. The header carries the one label. The transcript shows only
three dots while a turn loads, so the same words never appear in both places.

Each broad state is one pre-rendered MP4 on a white background (`video/<name>.mp4`) plus an Apple-native HEVC-with-Alpha companion (`video/alpha/<name>.mov`) encoded with matching BT.709 colorimetry via VideoToolbox (`swift scripts/design/build-one-presence-alpha-ios.swift`). iOS WKWebView and Safari composite hardware-decoded `<video>` planes outside the CSS SVG filter pipeline, so Apple WebKit engines play the native HEVC-with-Alpha `.mov` directly with `bg-transparent` and zero SVG filter, while Chromium/Android/Firefox play the H.264 `.mp4` through the SVG white-key filter. The first frame of each clip (`poster/compact/<state>.png` at 256px for the header and `poster/<state>.png` at 720px for the profile sheet) is pre-keyed to true transparent RGBA PNG so every browser and reduced-motion view floats with zero white box even before video hydration. The small resting still is also written into the bundle (`lib/motion/one-presence-resting-still.ts`). After replacing any clip, run
`node scripts/design/build-one-presence-posters.mjs` and `swift scripts/design/build-one-presence-alpha-ios.swift`.

An open editor, completed draft, queued proposal or pending confirmation is
not drafting. Draft activity comes from `EmailDraftCard`'s actual generation
request and clears on completion, failure and unmount. Written output starts
Working on the current turn's first nonempty response delta. Loading,
provisional progress messages and a restored partial answer remain thinking.
New and reattached turns reset the output marker. Background memory persistence
does not keep the artwork busy.

Working takes priority while a visible server tool, governed local action or
specialist task executes. Server tool activity is bounded by the current turn,
so a failed or finished stream cannot leave a stale working pose.

## Video layers

Every pose is a long-lived `<video>` layer inside one surface. A layer is never
unmounted, swapped or re-keyed when the state changes; that is the contract
PR #10590 established, because replacing a video element flashes a blank frame.
A change of state is a crossfade between layers that are already playing: the
incoming layer fades in on top (180 ms) over layers that stay opaque until it
covers them. One still picture lies over the layers until the shown clip has
presented a real frame, so a cold file never shows black or white, and then it
fades out over the moving clip. The still opens on the resting pose that the
bundle carries, so the mascot is in the first painted frame with no request.
While a later pose is late the still stands in for it: the resting pose first,
then that pose's own still if its file arrives before the clip does.

Each layer is `muted`, `playsInline`, `preload="auto"` and has no controls. The
thinking, working, answering and waiting layers loop natively. The opening clip
plays once. The idle clip turns right and left and starts and ends facing the
person, so it rests on that first frame for 1.5 seconds (`restSec` in
`lib/motion/one-presence-motion.ts`) before the first turn and again after every
turn, then plays again on its own timer, at 0.75 speed (`rate`) so the turn is
calmer without re-rendering the clip. The end rest is the only pause at the
loop point, so the mascot looks at the person for 1.5 seconds between turns,
and hiding the surface cancels a pending rest. The clips are rendered on white and H.264 has no
alpha channel, so the surface paints nothing itself and applies one SVG filter
(`one-presence-white-key`) to the finished frame: alpha falls from opaque to
clear as the darkest channel of a pixel rises from 0.965 to 0.992 (the clips'
background decodes to 0.996), so only the flat background goes. The eye glints
and the white card in the answering clip stay as rendered, and the page never
touches the colour (the tone is graded offline, see Tone). A pixel on the silhouette's own rim
that is as bright as the background cannot be told apart by colour and clears
with it; at the displayed size that is under one pixel. The mascot therefore floats on any
surface, in either theme, with no tile behind it and no dependence on blend
modes (a blend cannot reach the page from inside an isolated header button).
The filter runs on a surface a few dozen pixels wide. The root keeps its CSS
size, so a pose change never shifts layout.

Opening the app starts from the resting pose. `connecting.mp4` begins with a
blank lead-in, so it fades in over the idle pose (400 ms) from its first
non-blank frame instead of showing the blank frames, plays once, and the layer
underneath is already idle when it ends. It never loops.

## Tone

`idle.mp4` is the reference render: a deeper, more saturated gold with soft
highlights that nothing blows out (the earlier render was too bright, and its
white highlights fell inside the key so they punched see-through holes in the
head on a dark page). The other six clips are the earlier render, graded offline
to the same tone so every state looks like one character:

- Gold areas are mapped by brightness rank onto the gold ramp measured from
  `idle.mp4`, so the mean colour, saturation and the 5th to 99th percentile
  brightness of every clip match the idle clip.
- Props keep their own colour (headphones, laptop, cape, star); they only lose
  brightness above the same curve.
- Eye glints stay a neutral cream, and the white background is left at 255 so
  the key still clears it. After grading, no clip has a highlight bright enough
  to be keyed out.
- Clips are re-encoded as H.264 High 1080x1080 at 60 fps, keyframe every 60
  frames, CRF 16, BT.709 limited range, with the white held at 255 through an
  exact colour conversion (a default swscale conversion darkens white to 253 and
  leaves a faint haze under the key). The idle clip is the supplied file,
  unchanged.

Regrading is a one-off offline step; the app loads the finished files. After
replacing any clip, run `node scripts/design/build-one-presence-posters.mjs`.

## Milestone

`milestone.mp4` is a 2 second star and nod. It is never looped, trimmed or
re-timed, and it is rare by design: it plays only when something meaningful has
just been finished or built, never for an ordinary answer, never while thinking,
working or waiting, and never on an error.

- **Trigger:** `emitOneMilestone` in `lib/agent/use-one-presence-moments.ts`,
  called from a real completion, never from a timer or from reply text. Today
  that is `recordPlanningOutcome` in `AgentChatWorkspace`, for the outcomes
  `oneMilestoneKindForOutcome` accepts: a goal saved, or a file or schedule run
  completed. Anything else can be added by mapping its typed outcome there.
- **Guard:** a completion is ignored while one is playing and for 10 seconds
  after it starts, and the same event never plays twice, so two completions at
  once play once and milestones never stack or repeat.
- **Presentation:** the header shows the clip and the label Done, and the
  transcript shows nothing. It yields to thinking, working and answering, and it
  wins over the ordinary Done pose. The clip fades in over whatever is showing
  (180 ms), plays once, and crossfades back to idle when it ends.
- **Missing clip:** if `milestone.mp4` cannot be loaded the avatar shows
  `answering.mp4` with the same label, with no error and no blank box
  (`ONE_PRESENCE_FALLBACK`).
- **Reduced motion:** the answering still, and no video.

Files are requested one at a time in idle time, starting with the visible pose,
so opening the app never waits on seven downloads. A pose that is not ready yet
waits at most 150 ms while the outgoing pose keeps moving. The
latest state always wins, and a pose stays at least 320 ms once shown so quick
back-and-forth activity never flickers. Nothing is requested until the
reduced-motion preference has been read, and reduced motion never requests a
video.

Playback starts only on visible surfaces when the app is active and reduced
motion is off. Every layer pauses offscreen or in the background and keeps the
frame it is on. Opening chat or coming back to it shows that frame, or the
still, at once; playback starts two animation frames later and goes on from
there, so the arrival itself has no seek and no new decode. A pose that is no
longer shown rewinds to its first frame, so its next start needs no seek.
`idle-backup.mp4` is the earlier resting clip, kept in case the idle loop point
ever needs to change.

The Rive files and the earlier stills (`compact/*`, `hd/*`, `*-hd.png`,
`*.webp`) stay in the repository because the asset builder regenerates and
checks them (`npm run verify:brand-assets`), but nothing in the app loads or
shows them any more.

The `hd/manifest.json` and `compact/manifest.json` files record the active asset
hashes, source dimensions and motion parameters. The builder also emits the
embedded stills. Rebuild with `node scripts/design/build-one-presence-hd.mjs`.
`--check` verifies reproducibility and runs through `npm run verify:brand-assets`.

The legacy `rive-manifest.json` and `rive-validation.json` describe the 128px
compatibility exports. `hd/working-validation.json` verifies all 72 active
rendered frames and 146 state-machine frames across two loop boundaries.
Its premultiplied RGBA comparison allows one 8-bit level for float32 scaling
from 314px to 128 units. The legacy comparison remains exact.

## Rebuilding the typing frames

The transparent 4x4 source sheet and full generation prompt live at
`assets/one-presence/working-keyframes.png` and `working-keyframes.md`.
The exporter applies one union crop and one scale to all poses, preserving
registration, and records the exact sequence in `working-animation.json`.
The existing HD builder owns its manifest and composes the typing exporter:

```sh
node scripts/design/build-one-presence-hd.mjs
node scripts/design/build-one-presence-hd.mjs --check
node scripts/design/verify-one-working-presence.mjs --write
node scripts/design/verify-one-working-presence.mjs --hd --write
```

The verifiers use the real self-hosted WASM renderer in installed Playwright
Chromium. Omit `--write` for read-only verification. A failed assertion never
updates evidence. Runtime state mapping, geometry, lifecycle and reduced-motion behavior remain owned by the existing avatar component.

The artwork, canvas and owning avatar surfaces have no opaque background disk.
The compact header artwork fills its responsive trigger. The name occupies
the common transparent lower inset, keeping it immediately beneath the
mascot without covering its feet or moving when a native loop replaces a
portrait. This artwork-only control has no Material ripple, hover fill, press
fill or tap flash; keyboard focus uses a thin outline without a filled halo.
The panel uses a responsive square 208–224px surface by default, bounded by its available
width; `--one-presence-size` can resize that owning container without changing
the native instance. Canvas and fallback portraits share
the same bounds, including when playback pauses or reduced motion is enabled.

## Current Rive input boundary

Runtime inspection of all four deployed files reports
`stateMachineNames: ["State Machine 1"]` and
`stateMachineInputs("State Machine 1"): []`. Each file contains one activity
artboard and no boolean, number or trigger inputs. These exports cannot drive
hover/tap behavior or four activities through one persistent input-driven
instance. That requires an authored combined asset with explicit inputs;
changing the React adapter or reloading the canvas does not supply them.
The existing activity mapping and painted crossfades remain the compatibility
path until such an asset is available.

## HD variant provenance

The 1254px transparent `thinking-hd.png` and `drafting-hd.png` were made with the
built-in `image_gen` tool, using `profile-hd.png` as the identity reference and
the corresponding existing sprite sheet as a pose reference. The idle artwork
was preserved unchanged.

Shared prompt: preserve the same glossy gold full-body mascot, oval dark eyes,
material, lighting, camera and proportions. Produce one centered square cutout
with transparent alpha, head near 16% and feet near 89% of the canvas; retain
padding and crisp Retina detail. No grid, sprite-sheet artifacts, ground plane,
text, background or extra characters.

- Thinking variant: one hand under the chin with a thoughtful expression; other
  arm relaxed. No shushing finger, headphones or laptop.
- Drafting variant: charcoal over-ear headphones and a small dark laptop at
  waist height, actively typing; full body and both feet visible. No shushing
  finger or additional props.
- Answering variant: generated with built-in `image_gen`, using `profile-hd.png`
  as identity and `answering-poster.png` as pose references. Preserve the same
  glossy gold full-body mascot, proportions, lighting and camera; one hand
  presents palm up and the other holds a small blank ivory note card. One
  centered 1254px transparent cutout, with both feet visible; no headphones,
  laptop, text, background or extra characters.
