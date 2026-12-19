# People calling

Status: disabled review implementation integrated with the current application.
This does not complete the agreed E2EE messages/native calling release.

## Visual Map

```mermaid
flowchart LR
    UI[Messages phone control] --> Device[Existing trusted-device signing authority]
    Device --> API[Participant call commands]
    API --> DB[Durable busy slots and answer CAS]
    UI --> Verify[Compare endpoint security codes]
    Verify --> RTC[Fresh WebRTC DTLS-SRTP connection]
    RTC --> TURN[Environment-specific encrypted media relay]
    RTC --> Peer[Verified peer device]
```

## Implemented boundary

The `/one/messages` phone control attaches to `DirectCallSession`, the existing
platform-aware API transport and the hub `one/calls.py` router. Web uses the
existing `/api/one/[...path]` proxy. No second signaling service, account registry
or agent router is introduced. No audio or plaintext SDP reaches the backend.

Preparation reserves durable account slots before microphone permission. Only a
complete encrypted offer rings the recipient. A revision compare-and-set selects
one answering device; losing devices cannot receive later signals or credentials.
Both endpoints must report transport connection before the backend marks a call
active. The browser displays Connected from its actual peer connection.

Each command binds owner, operation, device, nonce, expiration and the SHA-256 of
canonical payload bytes through registered-device ECDSA. Proofs expire within
120 seconds; consumed nonces cannot replay. Active relationship, both-direction
block and device-revocation checks gate signaling and credentials. End remains
available after a block/disconnect. Canonical graph locks precede call/device
locks; busy admission, state, signals and proof consumption share transactions.

The existing rate limiter permits 180 commands/minute. Without a shared limiter
URI, this remains process-local; it is not distributed quota or capacity proof.

## Encryption and verification

Purpose-separated, nonextractable P-256 encryption handles live beside the
existing installation signing key. They are not shared Circle keys or vault keys.
Public enrollment bindings are signed by the canonical device identity. A
mismatched existing key cannot silently be replaced and strand ciphertext.

SDP uses RFC 9180 HPKE through pinned `@hpke/core` 1.9.0: DHKEM(P-256,
HKDF-SHA256), HKDF-SHA256 and AES-256-GCM. Every envelope uses a fresh single-shot
sender context. This version is beyond the affected range in
[CVE-2025-64767](https://github.com/dajiaji/hpke-js/security/advisories/GHSA-73g8-5h73-26h4).
No custom ratchet is introduced.

Signatures cover exact ciphertext and recipient key IDs. Authenticated encryption
binds call, conversation, both devices, description kind and sequence. Each party
anchors its actual local encryption/signing tuple, then compares the two winning
endpoints' security code over a trusted independent channel. A directory-only
fingerprint would not protect against directory substitution. Verification is
remembered only for that endpoint pair in the current browser UI session. iOS
stores bounded public verified-pair fingerprints in its owner-bound calling
Keychain record so a previously verified pair can answer while locked.

Media uses a new peer connection per call and standard DTLS-SRTP. Only relay ICE
candidates are accepted. Signed/encrypted SDP fingerprints are verified before
remote descriptions are used. TURN forwards ciphertext; it never terminates media
or performs inference. See [WebRTC security architecture](https://www.rfc-editor.org/rfc/rfc8827.html).

Web and iOS bound gathering to ten seconds. At that deadline an already gathered
relay candidate may proceed while another transport remains unavailable. Missing
relay candidates or any host/server-reflexive/peer-reflexive candidate still fail
closed. One failed alternate transport must not discard a working relay.

## Real media rehearsal

`npm run test:calling:realtime` in `hushh-webapp` runs two independent browser
owners through the actual phone control, Firebase authentication, trusted-device
enrollment, signed API commands, HPKE signaling, PostgreSQL and DTLS-SRTP audio.
It checks both directions' RTP counters and selected relay candidate types,
explicit security-code comparison, mute/unmute, hangup and decline without
recipient capture. Database inspection then requires no live calls, busy slots,
signals or retained offers. It uses synthetic microphone input; no person is
recorded.

Prerequisites are the installed frontend/backend dependencies, Chromium from
Playwright, Go 1.25 or newer, a local `firebase-tools@15.34.0` installation, and
the disposable `command_test` PostgreSQL fixture. Set:

```text
CALLING_FIREBASE_CLI=<absolute path to firebase-tools/lib/bin/firebase.js>
CALLING_GO_BIN=<go executable, optional when on PATH>
ONE_COMMAND_TEST_DATABASE_URL=postgresql+psycopg2://command_test:<fixture password>@127.0.0.1:<fixture port>/command_test
```

The driver rejects remote databases and connection-query overrides, creates its
own database, and uses a minimal child environment. Emulator project
`demo-hushh-calling`, all HTTP listeners, and the test-only Pion TURN adapter are
local. TURN binds UDP 3478 on loopback, permits only loopback peers and uses a new
in-memory REST secret per run. The test adapter pins
[`github.com/pion/turn/v5` v5.1.2](https://github.com/pion/turn/tree/v5.1.2), under
its MIT license; it is not bundled with the application. Chromium's
[loopback peer-connection flag](https://chromium.googlesource.com/chromium/src/+/refs/tags/133.0.6893.1/content/public/common/content_switches.cc)
allows this isolated relay. The unavailable TLS alternative deliberately
exercises bounded gathering with a working UDP relay.

The dedicated Playwright configuration records no trace, screenshot or video;
private handles, credentials, security codes, SDP and media are not evidence
artifacts. The driver stops owned process trees and removes its database/temp
files on completion, failure or handled interruption. This repeatable local
proof does not qualify deployed TLS, independent networks, real microphones,
physical iPhone background/locked answer or historical message recovery.

## Lifetime and maintenance

Browser calls acquire the existing exclusive foreground voice lease. Late permission,
playback and HTTP results cannot restart or overwrite superseded calls.
Microphone loss, lease revocation, backgrounding, page exit, hangup and owner
teardown stop tracks/audio locally without waiting for HTTP cleanup. One modal
owns call/verification state. Verification is the top Back layer; failures are
visible and announced.

## iOS native calling

`CallingCoordinator` owns call lifetime from application launch, independently of
React. The Capacitor adapter exposes intents and public state only. Swift-native
signing/agreement keys enroll as a purpose-separated iOS installation through the
existing trusted-device authority; browser IndexedDB private keys are never
exported or silently replaced. Physical devices use Secure Enclave P-256 keys;
the simulator uses synthetic/software P-256 keys. The dedicated calling Keychain
record is environment/owner bound and uses `AfterFirstUnlockThisDeviceOnly`.
Before the first unlock after reboot, calling fails closed. Vault and PKM key
accessibility is unchanged.

Native CryptoKit uses the same HPKE suite, canonical command proofs, DER SPKI and
DER signatures as web. CI compiles the actual native wire source and exchanges
synthetic encrypted offers and signatures in both directions with browser code.
The app pins WebRTC 149.0.0 at `ff4647dc67f00d037c199c69e1a1ee8ceda88236`;
the binary checksum is
`79c5a3e49a68de30a99baabaf5b4c0067dd7a0b66fdd4b8afb8ec337e746abba`.
Its exact BSD license is bundled with the app.

PushKit and CallKit are initialized outside the WebView. Incoming pushes report
promptly to CallKit, then fetch authenticated canonical state before answering.
Only opaque call/device/key identifiers and the deadline travel in the push.
First/new-key calls require foreground security-code comparison; a push never
grants trust. Native WebRTC permits relay candidates only, waits for the actual
DTLS peer connection, and keeps audio disabled until peer verification and
CallKit audio activation. Native calls and One Voice share microphone ownership.
Native UI intents and comparison results bind the exact call identifier; delayed
actions cannot affect a replacement call. App and system mute actions share the
CallKit transaction and its UUID-fenced callback. First-conversation changes
refresh Messages through its existing owner-scoped domain event.
Media open, verification and mute additionally bind a call-specific generation
lease. CallKit activation is provider-global OS state; its callbacks carry no
call UUID. A replacement lease cannot inherit peer verification or mute intent.
Provider reset retires even a reserved call whose start transaction has not yet
returned, and late transaction completion cannot report that retired call.
After that genuine reset, the provider/controller are rebuilt once; callbacks
from the retired provider cannot activate replacement media. Normal calls retain
the single app-lifetime provider.
The coordinator survives navigation; terminal state, owner changes,
revocation, negotiation timeout and prolonged disconnect stop local media.
Cold recovery ends an orphaned call only when this installation was its selected
endpoint; ephemeral DTLS media is never silently resumed or assigned to another
device. This releases abandoned busy admission before a person starts a new call.

PushKit tokens are distinct from ordinary FCM tokens. Signed registration binds
an active iOS trusted device and communication key. The server selects the APNs
topic/environment; a mismatched Debug sandbox/Release production build is
rejected. Token reuse transfers ownership to one installation. Token invalidation
removes registration; normal native sign-out stops media/PushKit immediately and
attempts authenticated unregister for at most two seconds before Firebase
sign-out. Offline cleanup can fail; revocation and local owner checks still fence
audio, and invalid-token provider responses remove stale registrations.

The offer-to-ringing transaction also creates a durable push outbox. Dispatch
rechecks relationship, blocks, caller and exact target device, token generation,
deadline and ringing state under the existing lock order. APNs provider authorization tokens are reused
for 40 minutes, delivery retries are bounded, and no update/cancellation-only
VoIP pushes are sent. Telemetry suppresses HTTP instrumentation and redacts APNs
device paths. Aggregate provider acceptance is not device-delivery proof.

APNs provider configuration is server-only: `DIRECT_CALLS_APNS_TEAM_ID`,
`DIRECT_CALLS_APNS_KEY_ID`, `DIRECT_CALLS_APNS_PRIVATE_KEY`,
`DIRECT_CALLS_APNS_BUNDLE_ID`, and `DIRECT_CALLS_APNS_ENVIRONMENT`
(`sandbox` or `production`). iOS capability additionally requires
`DIRECT_CALLS_VOIP_WORKER_QUALIFIED=1` and valid provider configuration. No keys,
provisioning profiles, secrets or deployment flags are installed by this PR.
The existing legacy configuration supervises the retry worker in the same
environment/backend authority:

```bash
cd consent-protocol
python -m hushh_mcp.services.direct_call_voip --watch
```

With `DIRECT_CALLS_TASKS_ENABLED=1`, the API commits the signed offer and outbox
while the call remains `preparing`. It creates an initial and a delayed recovery
Cloud Task outside database transactions, then revalidates authority and the
device roster before marking the call `ringing`. If either task fails, terminal
cleanup clears the call and outbox; an early task cannot ring a preparing call.
Each publication attempt uses a fresh delivery ID. A crash before task creation
can leave the call preparing until expiration and maintenance. Tasks recheck
canonical state and stop at the call deadline. Both tasks and provider
attempts are bounded: prolonged outages can exhaust them before a wake succeeds,
so this is not a guaranteed independent recovery sweep. Delivery is at least once:
an APNs acceptance followed by a database failure can produce a duplicate push,
and a worker request can outlive its Cloud Tasks deadline while processing a
batch. Duplicate delivery, prolonged outage and actual device behavior must be
qualified before rollout. Task and retention endpoints accept
only their respective environment-bound Google OIDC identities. Configure the
reviewed origin with `DIRECT_CALLS_TASK_ORIGIN`; install the separate scheduler
only after its endpoint and identity are deployed. Neither configuration alone nor
provider acceptance proves APNs receipt. The legacy threadpool and worker remain
the default until the serverless path is qualified. Qualify retry, crash, restart
and device receipt before enabling the native capability.
Physical two-account iPhone foreground/background/locked/cold answer,
interruption, logout, changed keys, revocation and relay failure remain required;
an Xcode/simulator pass cannot establish those outcomes.

This integration preserves the application's existing prohibition on the iOS
`audio` background mode. The native calling sources do not qualify locked or
background audio in this build. The typed native audio owner now distinguishes
foreground One Voice from CallKit. Only the current CallKit owner may forward
audio activation; peer verification remains independently required. Native
inactive/background transitions stop current WebView camera/microphone capture
and suspend playback without waiting for JavaScript. Foreground resumes playback
only after UIKit is active; it never restores capture. Late WebKit completions
reconcile against the current lifecycle and cannot change a replacement host.
SMS-player pause precedes identity/grant eligibility checks during handoff.

This is groundwork, not permission to enable background audio. Stopping current
WebView capture does not qualify a delayed new media-permission request while
inactive. Native permission admission, real-device lifecycle tests and narrow
CallKit-only negative controls are still needed before changing either privacy
validator or the absent `audio` background mode. Foreground-only One Voice and
system-owned SMS alarm handoff remain required; native release remains disabled.

Preparation/ringing expires after 45 seconds. Calls and opaque relay credentials
have an absolute one-hour maximum from creation. Credentials remain memory-only;
the deployment TURN secret never reaches clients. Real allocation expiry and
long-call behavior require independent relay qualification.

Accepting starts a bounded 120-second negotiation period. Connecting and active
calls require a fresh server-observed heartbeat from each selected endpoint
within 60 seconds. Each endpoint renews only its own lease every ten seconds,
independently of security-code and permission dialogs, without changing the CAS
revision. A local 45-second acknowledgement watchdog stops media even if token
refresh stalls before HTTP starts. Late responses and replaced timers are fenced
by call and session generation. Expired signed reads/heartbeats, new admission
and maintenance commit erasure of signaling/outbox entries and release slots.
No heartbeat can revive an expired call. Signed participant end and device-scoped
VoIP unregister remain available when release, TURN or APNs configuration is removed.

Terminal actions erase offers/proofs/signals and release slots. The bounded
maintenance entrypoint expires abandoned calls, clears their ciphertext and
compacts terminal metadata after 24 hours:

```bash
cd consent-protocol
python -m hushh_mcp.services.direct_call_retention --limit 100
```

Only aggregate counts are printed. Governed scheduler installation and live
erasure verification are rollout prerequisites; this change installs no cloud
job. Expiry is admission closure, not evidence that unscheduled maintenance ran.
Existing account-erasure guards and actor/device/conversation FK cascades apply.

## Release gates and remaining agreed scope

Capability admission requires `DIRECT_CALLS_ENABLED` and
`DIRECT_CALLS_NATIVE_QUALIFIED` both equal `1`, plus an explicitly valid relay.
The legacy relay uses `DIRECT_CALLS_TURN_HOST` and `DIRECT_CALLS_TURN_SECRET`.
When `DIRECT_CALLS_TURN_PROVIDER=cloudflare`, the server instead needs the
environment's `DIRECT_CALLS_CLOUDFLARE_TURN_KEY_ID` and
`DIRECT_CALLS_CLOUDFLARE_TURN_API_TOKEN`. The server requests bounded short-lived
credentials, filters the response to approved TURN endpoints and rechecks the
device, relationship and live call before returning them. Provider credentials
and identifiers never appear in application logs. A request timeout does not
cancel a DNS lookup already running in the resolver executor; saturation and
shutdown behavior need operational qualification. Leave the existing UAT relay
unchanged until managed TURN is qualified on the deployed candidate. Defaults
remain unavailable. These are admission
controls, not qualification evidence. Message encryption qualification is tracked
separately and does not attest to voice security. Deployment workflows do not set
these calling controls here. Before deployment, review the effective calling
settings: an environment with these controls already qualified and a valid relay
can become available when the unrelated message gate is removed.

People text and attachment E2EE, historical migration, recovery, previews and
navigation-key compatibility remain separate People Messaging work. Existing
messages remain server-readable and their history is unchanged.

Remaining calling release blockers:
- Qualify the implemented iOS media/signaling, CallKit/PushKit and native auth
  recovery on physical devices after the scoped background-audio integration
  above. Implement Android Telecom plus foreground-service
  integration. Android remains unavailable; no WebView fallback claims native
  locked-screen support.
- Prove trusted relay TLS/renewal, invalid/expired allocations, independent-network
  media, physical-device background/locked answer, interruption/revocation,
  capacity/cost, telemetry privacy and scheduled retention.
- Optional named private-agent participation requires both people's exact
  scope/provider approvals and qualified owner-pod inference. It is currently
  false. No recording, transcription, PKM ingestion or Live Memory source is added.

## Schema and integration

The authenticated app mounts one owner-and-validation-episode-bound calling host
above route and retained-tab lifetimes. The People header registers its current
destination and button placement without creating another transport. Incoming
calls and first-pair verification remain available on signed-in Home and Profile;
Back dismisses the active verifier or call before leaving the current route.
Pending or withdrawn account admission cannot enroll an installation. Android
and unqualified environments retain the unavailable control.

Migration 452 owns public device-key bindings, calls, busy slots, replay nonces,
encrypted signals, purpose-bound PushKit registrations and the delivery outbox.
Its manifest, rollback and environment schema contracts
are aligned with the current migration sequence. Rollback refuses live calls and never
touches message/attachment tables.

Before retiring the legacy message key, preserve the exact existing 32-byte
navigation key under the independent, server-only `DIRECT_MESSAGE_ROUTE_KEY_V1`
setting (base64). Existing `dm1` links then remain usable without message-key
custody. An unset setting retains the legacy derivation; an explicitly invalid
setting fails closed. This is a custody transition, not a navigation-key
rotation, and does not qualify message migration. No live secrets are changed
by this implementation.

This integrates the calling delta from PR #8230 without importing unrelated
private-pod changes. Browser and native keys use the canonical admitted account
owner; Firebase UID remains the external authentication identity. Browser
requests also capture the validation episode, so returning to the same owner
does not revive requests or devices from an earlier episode. Native admission
resolves `/api/account/session-status` before opening owner-bound key storage.

The disposable media rehearsal uses the production app-wide host with test-only
auth and route-shell adapters. One recipient leaves Messages before answering
and verifying the first call from Profile; the reverse direction exercises
declining without capture. It enables generation admission and exercises
canonical owners distinct from Firebase UIDs through the real session-status
and device-enrollment routes. This proves the calling control and backend, not
the entire Messages route or physical native behavior.

Read-only UAT inspection on 4 November 2026 found the Messages phone control
disabled on the serving application, with no calling environment bindings. The
existing TURN VM and DNS resolve, but TLS/TCP port 443 refuses connections.
Authenticated deployed allocation, trusted TLS/renewal, scheduled maintenance
and physical-device qualification remain release work. Issued TURN allocations
are bounded by credential expiry; ending a call does not revoke an already-issued
allocation immediately. No cloud resources, secrets or admission flags are
changed by this source integration. Dev, UAT and production follow their separate
governed source/release approvals; source and CI are not deployment receipts.
