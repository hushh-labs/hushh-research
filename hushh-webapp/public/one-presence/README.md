# One activity artwork

The chat header and One Feed/Profile sheet receive the same presentation state
from `AgentChatWorkspace`. This observes current work; it does not classify
message text or change agent decisions.

| Activity | State | Native-alpha clips (`video/alpha/`) | Label in the header |
| --- | --- | --- | --- |
| No foreground work | `connected` | `idle.{mov,webm,webp}` (turns right and left at 0.75 speed, rests facing front for 1.5 s before and after each turn) | Ready, or Connected |
| The app has just opened | `connecting` | `connecting.{mov,webm,webp}` (plays once, then hands over to idle) | Connecting |
| Accepted turn preparing memory or waiting for a response | `thinking` | `thinking.{mov,webm,webp}` (loops) | Thinking |
| Tool, drafting, searching, checking or writing a reply | `working` | `working.{mov,webm,webp}` (loops) | the specific job, for example Writing |
| Voice speaking, or a reply that has just finished | `answering` | `answering.{mov,webm,webp}` (loops) | Speaking, or Done |
| Waiting on a helper such as Google sign-in | `waiting` | `waiting.{mov,webm,webp}` (loops) | Waiting |
| Something meaningful was just finished or built (rare) | `milestone` | `milestone.{mov,webm,webp}` (2 s, plays once, then hands over to idle) | Done |

The chat header and One Feed/Profile sheet receive the same presentation state
from `AgentChatWorkspace`. This observes current work; it does not classify
message text or change agent decisions. A label such as Summarising or Writing
is a job name, not a video: the video is the broad state and the label says
what the job is. The header carries the one label. The transcript shows only
three dots while a turn loads, so the same words never appear in both places.

Each broad state ships as two native-alpha `512x512` video streams and one animated image under `video/alpha/`: an Apple-native HEVC-with-Alpha `.mov` (hardware-decoded via VideoToolbox on iOS WKWebView, iOS browsers, and macOS Safari) and a VP9-with-Alpha `.webm` (`yuva420p`, `alpha_mode=1` for desktop Chromium, Chrome, Edge, Firefox, and Opera), and an animated `.webp` for Android (see [Android](#android)). Every `<video>` layer uses `bg-transparent` with zero CSS SVG filter and zero opaque MP4 fallback. Desktop engines that support neither alpha-video codec (as well as reduced-motion sessions) render only the pre-keyed transparent RGBA stills (`poster/compact/<state>.png` at 256px for the header and `poster/<state>.png` at 720px for the profile sheet) with zero `<video>` tags. The small resting still is also written into the bundle (`lib/motion/one-presence-resting-still.ts`) as an alpha WebP so the mascot floats with zero background box on first paint.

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
and hiding the surface cancels a pending rest. Both `.mov` (HEVC-with-Alpha) and
`.webm` (VP9-with-Alpha) carry a real alpha channel, so every `<video>` layer
uses `bg-transparent` with zero CSS SVG filter and zero blend-mode dependence.
The mascot therefore floats cleanly on any surface in Light or Dark mode with no
tile behind it. The root keeps its CSS size, so a pose change never shifts layout.

Opening the app starts from the resting pose. `connecting.{mov,webm,webp}` fades in
over the idle pose (400 ms) once its first decoded frame is presented, plays
once, and the layer underneath is already idle when it ends. It never loops.

## Android

The Android app and Android browsers play `video/alpha/*.webp` in an `<img>`,
not the `.webm`. On a Samsung S24 Ultra the `.webm` showed a dark square with a
dark ring behind the mascot in Light mode. The likely cause is the phone's
hardware VP9 decoder ignoring the alpha plane, and no browser probe reports that.
An image never goes through the video decoder. A browser on a touch device that
calls itself Linux counts as Android too, because that is what an Android tablet
sends.

An image cannot be paused, sought or asked where it is, so this tier differs from
the videos in three ways:

- **Start:** the file is requested once and kept as bytes. Every start gives the
  image a new address for those bytes, which makes the browser begin at the first
  frame. The still stays on top until that frame is decoded and painted.
- **Stop:** a layer that is not shown, or is offscreen or in the background, holds
  no picture, so it cannot decode. Coming back shows the still, then the clip from
  its first frame.
- **Timing:** loops, the 1.5 second rest and the 0.75 speed of the idle clip are
  inside the files. A clip that plays once stops on its last frame, and the avatar
  hands over after its length (`ONE_PRESENCE_WEBP_PASS_MS`). A change to `loop`,
  `restSec` or `rate` needs new files; the unit test compares the two.

The files are `224x224` at 30 fps, enough for the 64px header mascot at 3.5x, and
2.7 MB together (the `.webm` files are 3.8 MB). To rebuild one from its `.webm`:

1. Take every second frame at 224px, keeping the alpha (`-c:v libvpx-vp9` is
   required) and scaling premultiplied so no dark edge appears: `ffmpeg -c:v
   libvpx-vp9 -i <clip>.webm -fps_mode passthrough -vf
   "select=not(mod(n\,2)),format=gbrap,premultiply=inplace=1,scale=224:224:flags=lanczos,unpremultiply=inplace=1,format=rgba"
   %03d.png`
2. Encode each frame: `cwebp -q 75 -alpha_q 60 -m 6 <n>.png -o <n>.webp`
3. Join them: `webpmux -frame <n>.webp +<ms>+0+0+0-b ... -loop <0 or 1> -bgcolor
   0,0,0,0 -o <clip>.webp`. Frames last 33 or 34 ms so the sum is exact. For idle
   they last 44 or 45 ms (0.75 speed) and the first one 1500 ms longer. `-loop 1`
   is for `connecting` and `milestone`.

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

`milestone.{mov,webm,webp}` is a 2 second star and nod. It is never looped, trimmed or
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
- **Missing clip:** if `milestone.{mov,webm,webp}` cannot be loaded the avatar shows
  `answering.{mov,webm,webp}` with the same label, with no error and no blank box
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
