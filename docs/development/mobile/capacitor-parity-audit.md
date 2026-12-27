# Capacitor Parity Audit

[Mobile](README.md)


## Visual Map

```mermaid
flowchart TD
  routes["Route Contracts"]
  registry["Parity Registry"]
  wrappers["Wrappers / Plugins"]
  audits["verify:capacitor:* gates"]
  release["Release Readiness"]
  routes --> registry --> wrappers --> audits --> release
```

This is the release-gate contract for calling iOS/Android parity complete.

Founder-language note: this audit is one of the concrete proofs behind the platform's `Separation of Duties` claim. It shows that changing the transport boundary from Next.js proxy to native plugin does not change the visible product contract.

## Source Of Truth

- Canonical app routes: `hushh-webapp/lib/navigation/routes.ts`
- Route governance reference: `docs/development/contracts/route-contracts.md`
- Frontend/native surface map: `hushh-webapp/frontend-native-surface-map.generated.json`
- Native route inventory: `hushh-webapp/native-route-inventory.json`
- Native route evidence (generated, ignored local files or sanitized CI artifacts; never commit run reports):
  - `generated output: hushh-webapp/native-ios-parity-report.json`
  - `generated output: hushh-webapp/native-android-parity-report.json`
- Mobile parity reference: `docs/development/mobile/capacitor-parity-audit.md`
- Docs/runtime verification: `bash scripts/ci/docs-parity-check.sh`
- Full CI lane: `bash scripts/ci/orchestrate.sh all`

## Required Local Commands

Non-destructive contract check:

```bash
cd hushh-webapp && npm run verify:capacitor:static
```

Intentional destructive cold-start audit:

```bash
cd hushh-webapp && npm run verify:capacitor:cold:audit
```

The cold audit resets native app state and signs in the governed reviewer fixture. It is route/parity evidence only, never vault or route-continuity evidence. For a non-destructive same-session rehearsal, start the already-installed app with `npm run ios:continuity:local` or `npm run android:continuity:local`, then drive the specified interactions in the device. iOS stays headless by default; append `-- --visible` only when a desktop window is requested.

## Route Classification Policy

The inventory assigns each visible page a required functional or callback check,
a web-only or compatibility exemption, or a conditional handoff. A conditional
handoff names its environment, device, entry and return in the route ledger.

On the packaged iPhone, check the first tab tap after an ordinary vault unlock.
Confirm the committed path and visible destination together. A tab can highlight
while the old page is still visible. Warm packaged routes using their exported
segments. Full server prefetch requires a server that serves route information.

The visible app surface includes

- product routes
- `/developers`
- public/auth content routes

Calendar is native-required in `native-route-inventory.json`. Its iOS and
Android Google authorization uses the registered `HushhAuth.connectCalendar`
bridge, so the provider flow does not depend on an embedded WebView or a
browser/deep-link return. The Calendar workspace content remains React-owned;
native controls, nested states, operation outcomes and return paths still need
current-candidate qualification under the adoption guide.

Eligible nonproduction accounts can open the existing Files workspace from One
on iPhone. Its handoff check covers entry, using the available controls, and
authored return. Record the hosting connection state alongside that result.
Native encrypted transfer, the system picker, owner key continuity and direct-pod
admission have separate device checks. The conditional handoff stays outside the
unconditional cross-platform route sweep.

Current inventory policy:

- Route counts and the complete exclusions list are owned by
  `native-route-inventory.json`; `/circle/join` is now native-required.
- Explicit exclusions include `/blog`, `/blog/[slug]`,
  `/developers`, `/kai/optimize`, `/oauth/authorize`,
  `/one/kai/optimize`, `/one/location/check-in/hotel`, `/one/profile/google/oauth/return`,
  `/one/profile/integrations`, `/one/profile/pkm-agent-lab`, `/one/puppy`,
  `/research`, `/research/protocol`, and `/welcome`.
- All non-redirect layouts need a classification, including hidden pages and
  flows. Wallet scans (`/c/[token]`), email unsubscribe links
  (`/email/unsubscribe/[token]`), public location views
  (`/one/location/view/[token]`), referral introductions (`/r/[slug]`) and the
  browser sign-in handoff (`/products/hushh-tech/launch`) stay on the web.
  Legacy `/one/location/request/[token]` links forward to the public view.
  Native apps translate `/one/location/invite/[token]` to the required
  `/circle/join` surface with the token in the `invite` query parameter.
- New parity exceptions are not accepted unless this document and the route inventory change in the same PR.

Nested route families are classified explicitly even when they render through a shared web workspace. The profile family uses `/one/profile/<panel>` routes with the shared `native-route-profile` marker; dynamic detail identifiers remain query-backed fixtures in `native-route-inventory.json` so Capacitor static export does not require unbounded dynamic paths.

The consent-aware public person surface is the narrow exception. Its sole
product route remains `/people/[personRef]`; Capacitor emits one inert UUID
fixture to include the dynamic client bundle, then resolves the actual opaque
reference through the shared native-aware API transport. No public identity,
scope metadata, grant, or plaintext value is compiled into the application.

Shared invitations use the existing static `/circle/join` surface. Native
HTTPS `/one/location/invite/<token>` arrivals normalize to
`/circle/join?invite=<token>` before routing, without claiming the invitation.
The generic Invite to One URL is the exact root and carries no inviter identity.
See [invitation continuity and release sequencing](../quality/one-onboarding-architecture.md#guest-introduction-and-invitation-continuity)
for the iOS association rollout switch and the required real-device checks.

`/one/referrals` is native-required and shares the web dashboard through the
existing native-aware `ApiService` transport. `/one/profile/referrals` is its
compatibility redirect. Static inventory coverage does not establish device
runtime parity; real authenticated device verification remains required.

## Browser API Policy

Route-facing code must not directly own browser-only APIs when a shared wrapper should exist.
Internal route changes must use Next.js routing (`router.push` / `router.replace`) or the shared internal navigation event handled by `app/providers.tsx`; direct `window.location` mutation is reserved for wrapper-owned external navigation because it can discard the in-memory BYOK vault key.
Before changing a route that calls a service or plugin, run
`cd hushh-webapp && npm run verify:surface-map` and update the generated map
when the route's Next.js proxy, backend endpoint family, native transport, or
voice/action contract changes.

Current shared wrappers:

- clipboard: `hushh-webapp/lib/utils/clipboard.ts`
- navigation mutations / external open: `hushh-webapp/lib/utils/browser-navigation.ts`
- local/session storage access: `hushh-webapp/lib/utils/session-storage.ts`
- download/export: `hushh-webapp/lib/utils/native-download.ts`
- foreground location: `hushh-webapp/lib/capacitor/index.ts` via
  `HushhLocation`

Direct usage is allowed only in:

- the wrapper files above
- explicitly exempt web-only plugin implementations
- documented accepted exceptions in the mobile docs

## Notification Lifecycle Parity

Web, iOS, and Android share one notification lifecycle contract. While the app
is active, receipt refreshes `/one/feed` and the owning domain state without a
popup toast, foreground system banner, or sound. While
an iOS or Android app is backgrounded or terminated, the operating system owns
the notification; the same applies when no visible web client can claim it. A
notification body tap normally opens `/one/feed`. Incoming `location_share_created`
and `location_access_approved` alerts instead open `/one/location?section=shared`
(Shared with me). This list-only destination drops historical grant/request IDs;
current received-share state still controls whether location can be viewed.
Warm taps use the shared internal navigation event, preserving the memory-only
vault; startup taps retain that destination until the router mounts and follow
the normal auth/unlock recovery path. Silent location lifecycle updates remain
silent, and owner-facing requests and unrelated notifications retain Feed routing.
On iOS, registered consent action buttons remain confirmation-only deep links. Save My
Soul is the sole foreground presentation exception and must not produce both a
native banner and the shared emergency alarm. Capacitor's Firebase Messaging
router remains the iOS notification delegate and presents only the badge in the
foreground, while the shared UI owns the emergency card and the native
notification bridge owns repeating foreground sound/vibration. Recipient
dismissal, opening/unwatching, sender cancellation and lifecycle cleanup stop
the cue. SOS cancellation is silent on every platform. Background notification
sounds retain their platform limits; this is not a persistent locked-screen
alarm implementation. Its explicit
iOS `Open live location` safety action retains a validated direct One Location
route. Consent request identity survives the Feed handoff so the backend can stop reminders after the
user attends the system notification.

## Gemini runtime configuration parity

Connections setup and settings use the shared web vault/PKM path inside both
native WebViews. No Capacitor secret-storage plugin or native preference is
added for a Gemini API key. The shared One voice client sends provider mode and,
only for BYOK, a one-time first authenticated relay bootstrap frame; native code
does not log, persist, or replay the credential. iOS and Android therefore use
the same lock, background, reconnect, and managed-mode fallback behavior as web.
During first-run setup, the explicit provider choice is a required root-setup
prerequisite. Its non-secret completion marker is written through the same
authenticated pre-vault API on web and the native direct-backend mapping; no
platform plugin owns a second copy. The setup gate revalidates the marker before
Skip/Finish can settle, while BYOK credentials remain vault-only.

## Accepted Exceptions

Current accepted parity exceptions are:

- None.

Cloud-backed vault preference flows are the canonical cross-platform behavior, and Android passkey PRF is part of the parity contract rather than an exception. If a new exception is ever needed, document it in the mobile docs in the same change.

## Render Performance

This audit checks routes, plugins, markers and auth states. It does not
measure frame pacing. That bar, the in-app probe, the native instruments and
the gesture card live in [render-performance-charter.md](./render-performance-charter.md);
`npm run verify:render-performance` is its static gate, and a dated device
baseline under `perf/` is its evidence.

## Native Project Sanity

Parity is not complete until both projects still load structurally:

- iOS: `xcodebuild -list -project ios/App/App.xcodeproj`
- Android: `./gradlew tasks --all`

Cold route parity is not complete until the native reports are fresh against the current inventory:

- `cd hushh-webapp && npm run ios:cold:audit`
- `cd hushh-webapp && npm run android:cold:audit`
- `cd hushh-webapp && HUSHH_ALLOW_DESTRUCTIVE_NATIVE_AUDIT=true npm run ios:voice:test`
- `cd hushh-webapp && HUSHH_ALLOW_DESTRUCTIVE_NATIVE_AUDIT=true npm run android:voice:test`
- `cd hushh-webapp && npm run verify:capacitor:reports`

`verify:capacitor:reports` fails when either platform audits fewer native-required routes than the current inventory, or when an `ok: true` result lacks `ready=1`, `found=1`, the expected marker, route match, auth match, or allowed information state.

`ios:voice:test` and `android:voice:test` run the shared
`native-one-voice-control-smoke` flow. The flow signs in with the native test
bridge, opens `/one/kai`, verifies the stable One Voice control hook, starts the
realtime voice surface, waits for a recognized voice state or simulator-safe
permission/provider fallback, and ends the active session when possible. These
tests verify control wiring and recovery; live microphone quality, latency, and
provider ranking still require device/provider benchmark artifacts.

## Continuity Evidence

Before treating a native change as safe for an active user, run the matching non-destructive continuity lane against a normal app session. Confirm rapid tab taps settle to the final destination, background/resume retains the valid vault and route, and a second voice start does not acquire a competing session. Do not use test-mode launches, injected credentials, an uninstall, a clear-data operation, or a cold route report as continuity evidence.

## Native Test Runtime Safety

Cold audits are a controlled test runtime, not a resident app mode. The host
must require explicit destructive authority before it resolves reviewer state;
it must stop the test package on normal completion, exception, `SIGINT`, and
`SIGTERM`. The page runner independently has a 45-second bootstrap deadline,
which writes a sanitized terminal `timeout` report and clears the bootstrap
interval. This dual termination is intentional: a stopped host can never leave
the simulator repeatedly routing in test mode.

iOS and Android use the same checkpoint model: each UI cold run receives a
unique metadata-only flow-run ID, so a partial session checkpoint cannot be
reused by another launch. Android accepts native-test extras only when the
installed app is debuggable; release builds do not install the bridge. The
obsolete Android `resetAppState` extra has no meaning and must not be added
back—cold scripts own explicit uninstall/clear behavior.

Run source and generated-runner consistency as part of static verification.
Then compile the host-native tests before considering device execution:

```bash
cd hushh-webapp && npm run verify:capacitor:static
cd hushh-webapp && ./android/gradlew -p android :app:testDebugUnitTest --no-daemon
cd hushh-webapp && xcodebuild -project ios/App/App.xcodeproj -scheme App -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' -derivedDataPath ios/App/build/DerivedData build-for-testing
```

Only then, and only with explicit authority, run the destructive audit. Do not
run a cold audit merely to inspect a normally unlocked session.

## Authentication Provider Parity

Native parity for authenticated flows now includes the verified phone mandate after login.

- `HushhSessionPrivacy` is the native resume privacy boundary on both iOS and
  Android. The host must cover the WebView before inactivity, expose the
  current process-local generation through `getState`, and accept
  `completeSessionValidation` only for the same generation while active.
  This acknowledgement releases the screenshot/privacy cover; it is not an
  account/session validation request, and neither platform may auto-release
  its cover from a resume callback.
- The shield must block more than taps. iOS keeps the cover accessibility-modal;
  Android applies `FLAG_SECURE`, hides the underlying WebView descendants from
  TalkBack, and restores the exact prior accessibility mode only after an
  accepted release or activity destruction.
- The TypeScript bridge remains a web-safe no-op. `AuthProvider` is the sole
  caller that may acknowledge a native generation after the resumed document
  is ready; route and vault components do not release the native cover.

- `FirebaseAuthentication.providers` must include `"phone"` alongside the existing provider list.
- `/register-phone` is a contract route even though it bypasses the standard shell.
- One Voice/Kai compatibility surfaces require native microphone permission metadata:
  `NSMicrophoneUsageDescription` on iOS and `android.permission.RECORD_AUDIO` on Android.
- Siri/App Shortcuts is an explicit iOS system-surface specialization. Its
  `HushhVoiceInvocation` bridge exposes metadata-only pending/claim/complete
  handoff methods on iOS; Android and web return unsupported/no pending
  invocation and do not create a parallel assistant integration.
- One Location Agent requires foreground-only location parity:
  `NSLocationWhenInUseUsageDescription` on iOS,
  `android.permission.ACCESS_FINE_LOCATION` / `ACCESS_COARSE_LOCATION` on
  Android, and the `HushhLocation` plugin on web, iOS, and Android.
- One Location Agent v1 must not add iOS background location mode or Android
  background location permission.
- `/one/kai/funding-trade` is part of the native route inventory because voice/action parity can
  land users on the funding trade surface.
- `/one/location` is part of the native route inventory because live location is
  a platform permission surface, not a web-only route.
- `/one/location/check-in/hotel` is explicitly excluded until a supported hotel
  stay provider exists. The route fails closed and must not become a native
  functional screen without updating the provider, inventory, and route
  contracts together.
- Web, iOS, and Android use the verified app-level backend claim, which need
  not appear on the primary `FirebaseAuth.currentUser.phoneNumber`. Established
  vault/setup accounts do not repeat signup verification; unknown reads remain
  retryable. New incomplete accounts still require a verified phone. Explicit
  OTP completion requires fresh exact-owner persistence proof, including native
  finalization with the exact requested E.164 phone in the refresh body. The
  backend checks the current provider UID/phone and persists through the
  serialized phone writer. Ordinary metadata refreshes cannot replace a saved
  phone. Ship the updated shared JavaScript with this backend for native
  replacement; older clients fail exact-number completion safely. A cached
  phone hint alone cannot complete verification.
- Android still requires a documented OTP smoke on device or UAT because the repo does not
  currently ship a dedicated Android OTP automation harness.

## Plaid Link (native SDK on both platforms)

Bank linking on the native shell opens Plaid's own SDK through the
`HushhPlaidLink` plugin, never web Link inside the WebView. Web Link cannot
finish an OAuth bank there: the bank's OAuth leg leaves for the external
browser, the redirect chain ends on the https frontend origin, and neither
Universal Links nor App Links can catch a redirect chain. The native SDK owns
that leg and the return into the app.

- **iOS** uses LinkKit. **Android** uses `com.plaid.link:sdk-core` (pinned
  exactly in `android/app/build.gradle`) through Capacitor's
  `startActivityForResult` and the SDK's `OpenPlaidLink` contract. Both return
  the same shape: `{ publicToken, metadata }` or `{ exit: true, error?, metadata }`,
  with the same error codes (`MISSING_TOKEN`, `ALREADY_OPEN`, `CREATE_FAILED`)
  and events on `plaidLinkEvent`. Nothing is stored natively.
- Plaid documents Android 8.0 (API 26) as the SDK minimum while the app
  installs on API 24. The manifest overrides the SDK's minSdk; on older devices
  the plugin's `isAvailable` returns false and the page uses web Link.
- The link token is shaped by the Link runtime. The app sends `platform`
  (`web`, `ios`, `android`) on `/api/kai/plaid/link-token`,
  `/api/kai/plaid/link-token/update` and `/api/kai/plaid/funding/link-token`.
  `android` is sent only when the native SDK will open the token; the backend
  then sends `android_package_name` (from `PLAID_ANDROID_PACKAGE_NAME`, default
  `com.hussh.app`) and **omits** `redirect_uri`, as Plaid requires. Web and iOS
  keep `redirect_uri`. A client that omits `platform` is treated as web.
- The Android SDK merges `READ_BASIC_PHONE_STATE`, a `plaid://` redirect
  activity and a file provider into the app manifest; account for them in the
  Play data-safety declaration.

Plaid Dashboard actions (founder, per Plaid environment, production and
sandbox): under **Developers > API**, add `com.hussh.app` to **Allowed
Android package names**, and keep the https redirect URIs used by web and iOS
(for example `https://uat.one.hushh.ai/one/kai/plaid/oauth/return` and
`https://one.hushh.ai/one/kai/plaid/oauth/return`) on the **Allowed redirect
URIs** list. A token minted for a package name or redirect URI that is not
allowlisted fails at `/link/token/create`.

## Release Standard

Treat docs/runtime drift as a blocker. A route, native contract, or browser-sensitive flow is not parity-ready if the docs and audit registry do not describe it correctly.

Native plugin drift is also a blocker. `cd hushh-webapp && npm run verify:capacitor:plugins` compares TypeScript `registerPlugin` contracts with iOS `CAPBridgedPlugin` metadata and Android `@CapacitorPlugin` / `@PluginMethod` declarations.
