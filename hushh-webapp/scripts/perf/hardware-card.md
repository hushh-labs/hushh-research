# One hardware card

Run from hushh-webapp with Node 22, Python 3 and zsh. No package install required.
The existing no-argument card commands still use their original build and login flows.
Always specify `--hardware` for this separate, attach-only path.

## Offline checks

```sh
node --test scripts/perf/__tests__/hardware-card.test.mjs
npm run perf:android:card -- --hardware --dry-run
npm run perf:ios:card -- --hardware --dry-run
node scripts/perf/parse-gfxinfo.mjs --in frames.txt --hz 120 --name tabs --out android.json --md android.md
node scripts/perf/parse-xctrace-hitches.mjs --in lifetimes.xml --hz 60 --duration-ms 20000 --name tabs --out ios.json --md ios.md
node scripts/perf/summarize-probe-runs.mjs --hardware android.json ios.json --json paired.json --md paired.md
```

The parsers accept raw HWUI framestats or one exported Instruments table. Supply
the actual trace duration and measured active cadence. The rates in these examples
are illustrative. Omit output paths for JSON on stdout and Markdown on stderr.

## Authorized captures only

The owner installs, authenticates, and verifies the expected signed build, source,
asset hash, environment, renderer and disabled test bridge. Match account content,
orientation, network, thermal conditions and accessibility settings. Do not record
the screen or type credentials while capturing. Confirm each prompt only on the
intended foreground app. Use a new output directory each time.

```sh
# With ANDROID_SERIAL and BUILD (installed versionCode) set locally
npm run perf:android:card -- --hardware --execute --build "$BUILD" --out tmp/perf/android-a
# With IOS_DEVICE_ID, BUILD (CFBundleVersion) and measured HZ set locally
npm run perf:ios:card -- --hardware --execute --build "$BUILD" --hz "$HZ" --out tmp/perf/ios-a
node scripts/perf/summarize-probe-runs.mjs --hardware tmp/perf/{android-a,ios-a}/hardware.json --md paired.md --json paired.json
```

Use `--phase tabs`, `feed`, `resume-cold` or `resume-warm` to isolate a block.
Otherwise run all four. Cold starts after the owner opens a cold process and
unlocks to Chat. For warm resume visit all tabs, return to Chat, let the real lock
timeout expire and unlock. Both measure **post-unlock** Feed → Chat only.
They do not time biometrics or prove the first enabled touch. Start tabs on Chat,
then Dashboard → Connect → Feed → Chat → Feed → Connect → Dashboard → Chat → Feed → Chat.
Feed alone starts on Chat. Observe each transition. Reject missing content, stale
selection, overlays or unfinished transitions. Repeat matched warm pairs at least
three times and keep cold results separate.

- Android requires adb, portrait and one selected, accessible row of four buttons.
  The runner reads package, focus, geometry and active display, records prior counts,
  resets only the app's gfxinfo and checks the new epoch. It sends actual adb taps
  at 1,500 ms targets using device uptime, stopping on more than 150 ms driver drift.
  Overlapping polls merge by window and intended vsync. Final selection is checked
  automatically. Intermediate destinations require operator confirmation.
- iOS requires Xcode, a running paired app and Animation Hitches. Use
  `--template "Core Animation"` only where installed. devicectl checks build and
  PID. Follow host cues after the trace-start notification. Human reaction is
  unmeasured. Simulator requires explicit `--simulator` and IOS_SIMULATOR_ID with
  a booted UDID. It never substitutes for an unavailable phone.
- Numeric cards are checkpointed per phase. No saved UI hierarchy, serial, account,
  credential or raw trace in the cards. Instruments creates a private temporary
  trace cleaned on normal completion and handled errors. Check the host temporary
  directory after a forced termination. Refuse unsupported schemas and repeat
  failed captures. Keep recordings and local output out of source control.

## Reading hardware-card/v1

Percentiles use nearest rank before display rounding. Android measures FrameCompleted
minus IntendedVsync in ms. Each valid row uses its own FrameInterval when available,
otherwise 1000 / active Hz. The median interval supplies a representative rate for
offline captures without explicit Hz. Preserve vendor counters independently.
For complete coverage, pass requires strictly under 2% over budget and p95 within
the period, including normalized per-row budgets. Missing or inconsistent evidence
means eligible=false and pass=false (UNVERIFIED). A card measures a sample,
not release readiness. HWUI cannot supply Apple's hitch duration.

Xcode's hitches-lifetime-interval selects stalls. coreanimation-lifetime-interval
can omit short lifetimes. Both describe display windows and may include other
processes. iOS frameCount and p50/p95/p99 summarize **only returned lifetime rows**.
Jank and budget ratios stay null. Sum numeric hitch-duration values in ns,
convert to ms and divide by actual recording seconds, including cue padding.
Unknown hitch durations yield null. This window ratio is diagnostic. Do not
infer a per-app smoothness pass or compare lifetime p95 directly with HWUI p95.
A complete, app-attributed presentation stream is needed for that claim.
