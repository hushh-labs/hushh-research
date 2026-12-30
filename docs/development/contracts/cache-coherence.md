# Cache Coherence Reference

[Architecture](../../architecture/README.md)


## Visual Map

```mermaid
flowchart TB
  subgraph runtime["Client runtime"]
    ui["UI hooks / resources"]
    mem["Memory L1<br/>CacheService"]
    coordinator["PkmWriteCoordinator"]
    sync["CacheSyncService"]
  end

  subgraph device["Device persistence"]
    secure["Encrypted IndexedDB<br/>secure resource cache"]
    ownerui["Encrypted Owner UI Cache<br/>hushh-owner-ui-cache (0ms - 150ms)"]
    plain["Plain IndexedDB<br/>non-sensitive resource cache"]
  end

  subgraph backend["Backend"]
    pkm["PKM routes and services"]
    market["Market / consent / RIA APIs"]
  end

  subgraph boundary["Security invariants"]
    key["Vault key<br/>memory-only"]
    plaintext["Decrypted PKM<br/>memory-only"]
  end

  ui --> mem
  ui --> ownerui
  mem --> secure
  mem --> plain
  mem --> pkm
  mem --> market
  pkm --> mem
  market --> mem
  pkm --> secure
  market --> plain
  coordinator --> pkm
  coordinator --> sync
  sync --> mem
  sync --> secure
  sync --> plain
  key --> secure
  key --> ownerui
  plaintext --> mem
```

## Purpose

Hussh frontend cache is split by sensitivity and runtime role:

- decrypted PKM stays **memory-only**
- encrypted PKM-derived snapshots can persist in **encrypted IndexedDB**
- encrypted owner UI read-plane snapshots (`hushh-owner-ui-cache`) persist in **encrypted IndexedDB** for `0ms - 150ms` (`<100ms` target) passive UI reads across Chats, `/one/files`, and Personal Wiki
- non-sensitive read models can use resource-specific memory/device caches

Every DB-backed mutation must still pass through `CacheSyncService` so views stay coherent without ad-hoc invalidation.

## Bounded L1 Core and Component Cache Map

`CacheService` enforces an `O(1)` bounded LRU entry ceiling (`512` entries via `Map` insertion-order promotion), `O(1)` single-flight async deduplication (`dedupe`), fingerprint-guarded writes (`setIfChanged` so unchanged background revalidations emit zero redundant renders), and on-demand expired sweeps (`evictExpired`).

Alongside the top-level App Router screen manifest (`cache-coherence-screen-manifest.generated.json`), interactive drawers, side panes, modal panels, and retained surfaces without their own `page.tsx` are governed in `hushh-webapp/lib/cache/component-cache-registry.ts` and verified by `audit-cache-coherence.mjs`:

| Sub-Surface | Module / Owner | Tier & Fresh Window | Prewarm Trigger | Invalidation / Purge Boundary |
| --- | --- | --- | --- | --- |
| Private Google Connectors | `lib/cache/connector-status-cache.ts` | Memory L1 SWR (`60s` fresh / `10m` stale, metadata only, zero secrets) | Unlock warm orchestrator + Profile pane prewarm | Vault epoch advance, user invalidation, connect/disconnect mutation, explicit Check connection |
| Private Stripe Connector | `lib/cache/connector-status-cache.ts` | Memory L1 SWR (`60s` fresh / `10m` stale, enum only) | Panel snapshot load | Vault epoch advance, `runtime_secrets` PKM change, window focus |
| Private Plaid Connector | `lib/pkm/pkm-domain-resource.ts` | PKM domain resource (`5m` fresh / `15m` stale) | Unlock warm orchestrator | Vault epoch advance, financial PKM mutation |
| Left Chat History Drawer | `lib/agent/agent-chat-history-cache.ts` | Encrypted IndexedDB SWR (`5m` fresh / `30m` stale) | Unlock warm orchestrator | Vault epoch advance, thread create/rename/delete |
| Right Profile Side Pane | `components/app-ui/profile-pane.tsx` | Retained DOM + Memory L1 SWR (`60s` fresh) | Avatar pointer/focus prewarm | Vault epoch advance, user invalidation |
| Puppy saved chats | `lib/agent/puppy-conversations.ts` | Owner-encrypted `chat-history:puppy:v1` index and latest per-thread page | On Puppy selection, revalidate on the private pod | Owner or vault epoch change clears rendered state. Delete evicts the thread page. Wait for the pod revision before sending. |
| Cloud / Local (Puppy One) Stage | `components/agent/agent-chat-workspace.tsx` | Retained zero-network DOM shell (`active=false`) | Idle callback when enabled on build | `active=false` stops loopback polling; owner change remounts |
| One Voice Readiness | `lib/one-voice/readiness.ts` | Live readiness store (event-driven). A ready agent's answer is reused for 5 minutes, any other for 10 seconds | Root shell boot + hosting switch | Auth / hosting transition |
| Scope Pricing Badges | `lib/services/scope-commerce-service.ts` | Batched Memory L1 SWR (`5m` fresh) | Batched catalog read | Consent mutation (`CacheSyncService`) |

## Protected document copies

Hosted document terms, entitlement, packages and ciphertext use private/no-store
requests. Decrypted PDF bytes, manifest and file keys stay in the current unlocked
session; they are never written to CacheService, localStorage, sessionStorage or
IndexedDB. Existing encrypted connector-key records in PKM retain historical keys
needed by paid copies. A paid reader never silently creates a replacement key.

The reader rechecks current entitlement before each preview/download and on focus.
Expiry, vault/session change and unmount abort operations, clear decrypted bytes
and canvas, and release the feature Back layer. Remote revoke fences future reads;
bytes already returned or explicitly saved remain outside that guarantee. Hosted
mutations notify the existing consent cache coordinator and refresh request views.

## Calendar invitation snapshots

Calendar Invitations reuses `calendar_invitations_` snapshots for
60 seconds, scoped to owner, connected account, vault epoch, connection revision,
time zone and query. Fresh tab returns skip authentication and provider reads;
expired snapshots remain visible during revalidation. Confirmed calendar changes
invalidate all owner invitation snapshots before broadcasting the refresh signal,
including when the tab is unmounted. Sign-out and vault epoch changes purge them.
No invitation contents or credentials are persisted to device storage. RSVP review
and confirmation, along with explicit invitation requests in chat, continue to
use live provider requests.

## Calendar warm reads and the hub read copy

Once the Schedule has painted, Calendar reads the other two tabs quietly. It reads
the next 60 days of invitations and the first Insights page for each connected
account (at most three) and keeps them in the same snapshots, keyed
by owner, account, time zone and window. Invitations and Insights then open on
real data. A read of the same key already in flight is shared, never repeated.
Confirmed Calendar changes, vault epoch changes and sign-out purge these
snapshots like the rest of the Calendar stores. The
[last copy](#last-copy-of-each-screen) rules decide what is sealed on the device.

On the hub, identical display reads in flight share one Google call, and a short
in-process copy (`CALENDAR_READ_CACHE_TTL_SECONDS`, default 30, `0` turns it off)
answers repeats. The copy applies only to the display read routes
(`board/day`, `board/range`, `schedule/today`, `invitations`,
`invitations/day-view`, `insights`), never to write preparation. Its key carries
the owner and the exact account grant, so one owner's or account's answer is
never served to another. Every Calendar write drops that owner's copies before
and after it lands. Because the hub can run several instances, the browser adds
`?refresh=1` to display reads for 60 seconds after its own change, so a read that
lands on another instance skips the copy. Calendar routes report their hops in a
`Server-Timing` header (`auth`, `token`, `authority`, `google_api`, `cache`,
`total`) so a slow screen can be attributed from the network panel.

## Calendar follow-up snapshots

Follow-ups uses the existing memory cache for the selected account’s first page.
Keys include authenticated-session generation, owner, account, provider binding
and connection revision. Saved presentation can render while live status/list
reads revalidate; it never authorizes mutations. Authentication withdrawal purges
snapshots. Grant or monitor rejection clears rows, details, links and drafts and
exposes recovery. No follow-up content persists in device storage. Visible online
polling continues after initial completion, with focus/online refresh; each read
uses the selected account’s current Mail authority on the server.

## People message snapshots

`DirectMessagesResourceService` keeps owner-scoped presentation snapshots in
`CacheService` memory for five minutes: up to 24 selection aliases, 600 messages
per transcript and 64 verified route-token mappings. The inbox and the last 40
messages of the last eight conversations are also kept as sealed
[last copies](#last-copy-of-each-screen). Route mappings never reach device storage.
Cached send permission is always false;
the existing authenticated history/relationship request checks it on each entry.

Selecting an inbox person updates the thread immediately, before route-token
minting. The server-verified token mapping is retained in owner-scoped memory
before navigation, avoiding a second resolution request. A newer tap or Back
retires the pending opening; an earlier client transition cannot replace a newer
selection. New chat carries the selected connection's known name and photo as
presentation only.

Revisits render the matching transcript while revalidation runs. Without a
transcript, the authenticated inbox's latest message is presentation only until
history arrives. It never narrows the initial history page or replaces newer
cached edits or deletions, including confirmed empty transcripts. Tapping the
active conversation refreshes history directly while retaining the transcript.
Cold entries
retain the shell and known contact header without a blocking loading panel or
premature empty state. Transport failures retain readable history; authoritative
401/403/404 responses clear it. Focus, resume, polling and message signals use
the existing bounded history reconciliation, including remote edits/deletions.
Pending optimistic reactions are excluded from snapshot publication.

`CacheSyncService` invalidates transcript snapshots and outstanding writers on
received message-change signals and connection changes. Read receipts keep them warm. Sign-out,
account deletion and cache clear purge snapshots and verified route mappings;
request-session fences prevent late responses from restoring purged entries.

## Circle message working state

The Messages Circles pane retains up to four recently visited threads in React
memory, including their history, sequence/version fences and uncertain send state.
Each thread keeps its original session object. Switching back shows its latest
available transcript while the existing state/history requests revalidate it.
Cold entries keep the circle header and an accessible busy state without separate
connection or message-loading panels.

Only the selected thread polls and acknowledges reads. Hidden threads release
file/video viewers and keep the existing revocation listener. Owner, owner-token
or vault-key changes synchronously discard the retained working set; directory
removal prunes a thread, and a changed membership incarnation resets its editor
and transcript. No thread contents or credentials are added to device storage.
Existing live membership, roster and mutation checks remain authoritative.

## Mail receipt snapshots

Legacy read-only history is a separate owner archive, not a Google-account
snapshot. `MailReceiptHistoryService` shares one recovery flight and restores the
closed encrypted `mail_receipt_history.v1` resource before any authorized history
request. Its unknown-account records retain individual identities and exact
four-decimal amounts; the UI never folds them into current-account grouping or
analytical totals. Only bounded merchant, order, date, currency and amount fields
persist, with hashed internal receipt references. Email prose, provider identifiers,
source locators and checkpoints are excluded. Private placement may restore this
ciphertext locally but cannot request hub history. Reset/lock fences publication
after hashing and clears session memory; owner-generation CAS protects writes.
The whole recovery is bounded at 120 seconds and local restoration at 15 seconds.

The Mail toolbar derives opening, checking and saving progress from the live
resource rather than retired server-run metrics. Unavailable processing never
promises automatic updates. View details explains availability, Manage Mail opens
the existing connector pane with a persistent focus return target, and Got it
closes only the explanation. Saved restoration has its own bounded retry action.


Detailed canonical receipt rows belong to Mail's encrypted device snapshot.
PKM receives only the existing bounded aggregate observations, without detailed
transactions, email content, logo URLs or raw links. Branding is restored from
stable reviewed merchant keys using the shared render-time registry.

Printed transaction and attention dates remain bounded verbatim document evidence;
only snapshot freshness and coverage timestamps require ISO dates. Capture does
not infer a year, change grouping, or normalize the displayed date.

`MailReceiptResourceService` owns an owner/account-scoped, session-memory read
model. A successful local restore precedes provider work. Connected and unlocked
Mail Receipts updates automatically on entry; a fresh collection skips provider
work for five minutes. A stale return, foreground or online wake renders the
existing collection immediately and quietly reconciles it. Failed local restore,
locked vaults and unknown accounts never initiate mailbox reads. Credential renewal
fences obsolete requests while preserving authorized display continuity.

The current closed `mail_receipt_snapshot.v2` adds normalized per-event facts,
opaque continuity, source availability and verified partial-page progress in the
same encrypted resource as v1. V1 groups remain readable and are retained as
unresolved archive entries until their events can be reconciled. Those archive
entries are excluded from exact analytical totals. They are never reconstructed
as provider facts. Only encrypted ciphertext persists; owner sign-out, vault lock,
key changes and Reset clear decrypted session projections.

Bootstrap captures a Gmail history baseline before its bounded listing. Later
returns use authenticated `history.list` deltas and stable owner/account event
identities. Missing items do not delete receipts. An explicit source deletion or
source 404 marks that source unavailable; saved receipts remain. Expired history
allows one bounded bootstrap recovery which also retains existing rows. Each
verified page saves its continuation atomically with receipt facts; only completed
reconciliation advances the completed checkpoint. Fifty-page batches retain a
rollover continuation rather than repeating their first 300 changes. Continuations
remain subject to the existing two-hour lifetime and provider token validity;
expired continuations recover through the bounded bootstrap path.

Each candidate is encrypted, committed, read back, decrypted with its
owner/account/generation/revision binding, and validated before atomic promotion.
Reset generation, prior revision and current authority are checked again at
promotion. Cancellation aborts an active staging/promotion transaction. Failed
capture, encryption, quota, transactions, or read-back preserve the last verified
snapshot. Provisional page rows are display-only and never claim saved completion.
An empty successful delta retains saved receipts. Owner Reset removes authoritative
and pending ciphertext and fences old scans.

Concurrent consumers share one restore/refresh. A force burst queues at most one
follow-up inside the same 120-second operation budget, including authentication,
provider retries, cryptography, read-back and saves. Restore has a 15-second budget;
retryable page errors get at most two retries. Normal UI requires no Start sync or
refresh control. A fixed-height status line reports background activity; settled
failures offer Retry. Existing list identity, focus and reading position survive
refreshes, and refreshed rows do not repeat entrance motion. Display snapshots and
opaque routing locators never authorize live reads or submissions.

One's chat welcome Mail stack is a read-only consumer of this resource. It
subscribes to `MailReceiptResourceService`, hydrates from memory or the
encrypted device copy only after unlock with Gmail connected, and never starts
provider work. Its Remind me later / Mark as done choices are device-local per
owner and are cleared by Reset and account deletion, not by sign-out. Each
choice re-reads the stored record before writing, and open tabs follow another
tab's change through storage events, so one tab never overwrites another's
choice or resurrects a Reset.

Provider semantics: [Gmail synchronization](https://developers.google.com/workspace/gmail/api/guides/sync)
and [history.list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.history/list).

## Feed and payout updates

The authenticated app shares one `/api/consent/document-feed/{uid}` stream per
owner in each tab. Web uses a fixed same-origin proxy; native uses the existing
streaming transport. Firebase authentication authorizes metadata hints only.
Payout and private document snapshots still require their existing owner/vault
authorization. No vault key, document content, amount, or bank detail enters a
notification payload. This does not change which payment metadata the server
must process for Stripe.

Migration 313 emits a committed `feed_changed` hint for Feed inserts, updates,
and deletes, including changes to read state. General hints invalidate Feed
list/unread caches through `CacheSyncService.onFeedChanged`. Document hints keep
their validated request UUID; bank changes and reset hints reconcile the relevant
owner snapshots. Notifications are lossy wake-ups, never payment authority or a
durable transaction journal. Initial connection, listener recovery, and Feed
queue overflow send `feed_reset`; authenticated reads recover the current state.
Legacy consent queues remain separate from Feed-only burst/reset handling.

UAT migration 459 emits a Feed wake after a committed change to a connection
request, a request-linked Drive search or delivery, or a Drive checkout or
refund. The stream sends a fixed reason to the participants. The client
rereads the authorized snapshots and refreshes incoming connections
separately from consent and Drive. Visible request outcomes join Feed
history while the reader stays on the same row.

Deleting a participant chat emits the owner-only `history_mutated` reason on a
general Feed hint. The stream admits a fixed set of reasons and discards other
producer fields. `CacheSyncService.onFeedHistoryMutated` advances the Feed
presentation revision, evicts its saved pages, and invalidates list/count reads.
The next authoritative page drops previously loaded deleted rows; a stale
unmount cannot save them again. An opaque `history_revision` from existing
owner received-message deletion flags repairs missed hints on reread, including
off-page removals. It is captured before reading the page, so it cannot bless
older rows with a newer deletion revision. Both local and server revision
changes fence pending older-page responses. Ordinary arrivals and read receipts
leave this revision unchanged and retain reading continuity. The indexed
revision aggregate scans that owner's direct-message Feed sources; it creates
no new persistence store.

The backend shares its existing LISTEN connection, expires Feed streams after
120 seconds, rechecks authentication every 30 seconds using the existing verifier
(including its revocation-cache policy), and bounds a stalled send to 10 seconds.
Clients bound token/header/silent-read waits to 10/15/45 seconds, reconnect with
jitter and backoff, stop in the background, and repair on return. Unhealthy streams
retain a visible-page 45-second fallback. Bursts are coalesced with a trailing
snapshot; briefings separately limit provider refreshes to once per 15 seconds.
These are recovery bounds, not a zero-latency or bank-arrival guarantee.

Bank display status uses a process-local 30-second cache (at most 256 entries),
keyed by owner, Stripe mode, provider-configuration digest, and connected-account
binding. Reads still resolve the current binding. Concurrent readers share the
provider request. Verified bank webhooks and their cross-process DB notifications
invalidate it; Stripe return, foreground, and explicit retry can request a fresh
provider snapshot. The display loader does not write readiness or resume work.
Redemption and transfer authorization always use fresh provider verification.
The cache holds only masked display metadata in memory; it does not persist
decrypted vault content or keys. Client responses remain `private, no-store` and
are fenced to their owner and vault generation.

Protocol references: [SSE lifecycle](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events)
and [Stripe webhook verification and delivery behavior](https://docs.stripe.com/webhooks).

Source files:
- `hushh-webapp/lib/services/cache-service.ts`
- `hushh-webapp/lib/cache/cache-sync-service.ts`
- `hushh-webapp/lib/cache/cache-context.tsx`
- `hushh-webapp/lib/cache/use-stale-resource.ts`
- `hushh-webapp/cache-coherence-screen-manifest.generated.json`
- `hushh-webapp/scripts/architecture/audit-cache-coherence.mjs`
- `hushh-webapp/lib/services/secure-resource-cache-service.ts`
- `hushh-webapp/lib/storage/encrypted-owner-ui-cache.ts`
- `hushh-webapp/lib/files/files-cache.ts`
- `hushh-webapp/lib/agent/agent-chat-history-cache.ts`
- `hushh-webapp/lib/pkm/pkm-domain-resource.ts`
- `hushh-webapp/lib/services/pkm-write-coordinator.ts`
- `consent-protocol/hushh_mcp/services/market_insights_cache.py`
- `consent-protocol/hushh_mcp/services/market_cache_store.py`

## Key Taxonomy

Fixed user keys:
- PKM metadata cache key for the user
- PKM encrypted blob cache key for the user
- encrypted secure-resource cache entries for PKM-derived resources
- `vault_status_${userId}`
- `vault_check_${userId}`
- `active_consents_${userId}`
- `pending_consents_${userId}`
- `consent_audit_log_${userId}`
- `consent_center_summary_${userId}_${actor}`
- `portfolio_data_${userId}`

Dynamic user keys:
- `domain_data_${userId}_${domain}`
- `domain_blob_${userId}_${domain}`
- `stock_context_${userId}_${ticker}`
- `consent_center_list_${userId}_${actor}_${surface}_${query}_${page}_${limit}`
- `consent_center_preview_${userId}_${actor}_${surface}_${top}` for retained dedicated preview-only callers that explicitly choose `top=n`; the mounted top app bar has no Shield inbox consumer

Summary metadata write-through fields (when available):
- `attribute_count`
- `item_count`
- `holdings_count` (financial/portfolio-like domains)
- `portfolio_total_value`

Backend Kai market cache tiers (generalized modules):
- L1 memory cache: `market_insights_cache`
- L2 Postgres cache table: `kai_market_cache_entries`
- L3 live provider fetch

Runtime DB information classes:
- `provider_cache` tables are refreshable operational state, not durable user memory.
- `workflow_state` tables can hold active approval or status state, but terminal sensitive drafts/previews should be compacted or redacted by the family retention policy.
- durable personal memory must be written through the encrypted PKM path, not by promoting provider cache rows into long-lived app DB truth.

## Mutation -> Cache Sync Matrix

- PKM store domain: `CacheSyncService.onPkmDomainStored(...)`
- PKM clear domain: `CacheSyncService.onPkmDomainCleared(...)`
- Portfolio upsert/save: `CacheSyncService.onPortfolioUpserted(...)`
- Vault setup/check state changes: `CacheSyncService.onVaultStateChanged(...)`
- Consent approve/deny/revoke: `CacheSyncService.onConsentMutated(...)`
- Analysis history write/delete: `CacheSyncService.onAnalysisHistoryMutated(...)`
- Sign out: `CacheSyncService.onAuthSignedOut(...)`
- Account delete: `CacheSyncService.onAccountDeleted(...)`

## Sign-out And Delete Purge Policy

- Sign-out should purge all user-scoped cache keys through `onAuthSignedOut(userId)`.
- Account delete should call `onAccountDeleted(userId)` before final sign-out/redirect.
- When user id is unavailable, full cache clear is allowed (`onAuthSignedOut(null)`).

## Rules

Do:
- Centralize invalidation/write-through in `CacheSyncService`.
- Write through encrypted blob keys when CRUD payloads already include ciphertext.
- Patch cached PKM metadata in-place when safe summary fields are provided.
- Treat backend `pkm_index` updates as cloud discovery projections. Local memory,
  secure device cache, and encrypted-domain write-through remain first-class
  state for local-first and on-device flows; failed projection sync should
  invalidate or retry the projection lane, not erase local encrypted cache.
- Keep `CacheContext` as a state mirror only.
- Use `invalidateUser(userId)` when purging a full user session.
- Keep domain blob + metadata reconciliation aligned with PKM index semantics.
- Consent summary and list caches may keep a sealed [last copy](#last-copy-of-each-screen).
  It only paints. Every approve, deny or revoke uses the live read.
- `ConnectedSystemsResourceService` owns Connected Systems caching. L1 memory
  holds registry, normalized schema, binding status, and live record state. L2
  device cache holds only safe registry and normalized ready-schema metadata
  for 24 hours; schema keys include CRM, primary object, and configuration
  revision. An unavailable mapping is memory-only for one minute. CRM bindings,
  record IDs, values, intents, and staged edits never enter L2. Auth startup
  hydrates registry metadata, vault unlock warms one batch of binding statuses,
  vault lock synchronously clears protected L1 state, and sign-out/account
  deletion purges both tiers.
- Use `one:consents` as the canonical cache identity for the default One
  consent view. The One dashboard and `/one/consent` share the summary and
  pending-page cache; only the RIA persona uses its own `ria:consents` lane.
- An unresolved consent summary is unknown, not zero. Do not render `0` in
  consent tabs, badges, or roster metrics until the canonical summary resolves.
- Keep the mounted Consent Center on its shared pending-page cache; do not introduce a browser cache lane for an unmounted top-shell preview.
- On every successful vault unlock, warm the canonical `one:consents` summary
  and pending-page cache in the background, regardless of the route that
  opened the vault. This preserves an immediate same-session render without
  persisting consent list entries.
- After every successful vault unlock, the vault runtime starts Agent Chat's
  protected conversation-history warmup before optional Firebase-authenticated
  work. `UnlockWarmOrchestrator` starts the redacted PKM working set and joins
  the same single-flight history resource for route-level warming. Neither
  warmup blocks the unlock UI; the Agent workspace joins in-flight work or
  starts a fallback when needed. The working set remains process-memory-only
  and is cleared synchronously when the vault locks, the user changes, or PKM
  changes.
- Agent Chat treats the working-set TTL as a revalidation age, not an eviction
  deadline. Once decrypted records are loaded in the current unlocked session,
  the prior bounded projection answers the next turn immediately while one
  user-scoped refresh checks metadata and reloads ciphertext only when its
  revision changed. No decrypted working set survives vault lock or process exit.
- Agent Chat conversation metadata and message history pair a process-memory
  decrypted RAM cache with an owner-scoped AES-256-GCM encrypted IndexedDB
  read replica (`chat-history:v1` inside `hushh-owner-ui-cache`). Vault unlock
  single-flights a bounded warm of the recent conversation list and latest thread;
  opening Agent Chat renders the composer first and restores authorized snapshots
  immediately (from RAM or encrypted IndexedDB in `0ms - 150ms`), including
  snapshots older than five minutes. Expiry starts one shared background
  list/transcript refresh; failure retains readable history without blocking the
  composer. Fresh settled returns make no history request. Owner, vault, chat,
  restoration and cache generations fence every deferred publication. Successful
  deletion invalidates the cache generation before warming again, so an older
  in-flight list cannot restore the deleted conversation. The workspace defers
  a cold history request to an idle beat. Direct Ask One handoffs never wait for
  or get overwritten by restoration. Selecting another thread loads only that
  thread. Idle `lockVault()` clears decrypted RAM plaintext synchronously while
  retaining the AES-256-GCM encrypted `chat-history:v1` IndexedDB replica across
  reload and idle lock (`includeDevice: false`); only explicit sign-out,
  confirmed owner mismatch, or explicit vault reset/erasure purges IndexedDB.
- A loaded Connected Systems record follows the same protected L1 rule: show the
  current-session record immediately, then re-read it silently after binding and
  schema authority settle. Record values, binding IDs, and staged changes never
  enter the device cache; only safe registry and normalized schema metadata may
  provide a cold-start render. An explicit CRM record refresh may keep the
  route ready, but its editable field table stays withheld until that read
  settles so a person never edits values known to be in flight.
- FCM consent request, resolution, and connection events must invalidate the
  canonical in-memory consent cache and trigger one retained-data background
  refresh for an open Consent Center. Cached rows and counts stay visible until
  that refresh settles; the single top-right refresh control is the only
  in-page loading signal. When push is unavailable, the visible
  fallback reconciler uses the same cache keys and event path.
- A person's own consent change is read back, not guessed. For 60 seconds after
  `CacheSyncService.onConsentMutated`, Consent Center summary and list reads send
  `Cache-Control: no-cache`, and the `/api/consent/center/{list,summary}` web
  proxies then skip their 30-second hot copy, skip any load already in flight,
  and never fall back to a stale copy (`hushh-webapp/lib/cache/consent-read-after-write.ts`).
  Stop sharing removes the row from Active on the confirming tap and restores it
  only if the stop fails. Outside that window, polls keep the proxy cache.
- Keep passive background refresh copy human-readable:
  - `Getting your portfolio data ready`
  - `Refreshing your profile details`
  - `Refreshing your consent list`
  - `Updating market snapshots`
  - `Refreshing advisor workspace summaries`
- Keep BYOK/ZK boundaries explicit:
  - vault key stays memory-only
  - `VAULT_OWNER` stays memory-only
  - decrypted PKM stays memory-only
  - only ciphertext may persist to encrypted IndexedDB
- Treat performance as a cache-coherence contract, not an afterthought:
  - warm cache should reach usable UI without a blocking full-page loader
  - stale safe information should remain visible while refresh runs
  - cold or unsafe states may show loaders, but must emit route-readiness metadata
  - route/cache performance events must use route IDs, resource classes, cache tiers, duration buckets, and result state only
  - never emit raw cache keys, user IDs, workflow IDs, PKM payloads, portfolio values, prompts, or decrypted values in analytics

Don't:
- Add ad-hoc `CacheService.getInstance().invalidate(...)` calls in mutation flows.
- Mix component-level DB mutation and cache operations.
- Reintroduce plaintext browser persistence for PKM-derived user information.

## Performance KPI Contract

Every cacheable route should be able to explain its best available UX path from the generated screen manifest:

1. fresh memory render when the resource is valid
2. secure device stale render for encrypted user information when revision/TTL permits
3. plain device stale render for non-sensitive app resources
4. background refresh after a safe stale render
5. cold loader only when the information is missing, locked, unsafe, or first-use

The standard KPI set is:

- warm-cache time to usable UI
- cold unlock-to-usable time
- stale render rate versus blocking loader rate
- cache hit, stale-hit, miss, and locked/unsafe rate by route and resource class
- refresh duration, retry count, and error rate
- warmup duration and usefulness by resource class
- approximate footprint bucket by cache tier and sensitivity class

Use these internal observability events for the contract:

- `route_readiness_completed`
- `cache_resource_resolved`
- `route_refresh_completed`
- `warmup_completed`

The events are metadata-only. They are for UX and reliability decisions; they are not a reason to retain decrypted PKM longer or broaden warmup.

## Route Family Coherence

### Setup Journey Admission

The authenticated setup journey uses the redacted pre-vault bootstrap record
as a session resource plus a user-scoped, positive-only persistent completion
hint. The first unresolved entry may wait for the authoritative record. Once
setup completes, returning sessions may admit synchronously from that one-bit
hint while route changes reuse the full in-memory record. An authoritative
incomplete response, sign-out, account deletion, or fixture reset clears the
hint. Setup tiles prefetch their static target on intent; they must not show a
full-page loader or force a new bootstrap request on every navigation. Durable
settlement, callback recovery, explicit retry, and cache invalidation remain
the only paths that refresh the mutable journey record authoritatively.
Decrypted vault material, vault-owner tokens, OAuth artifacts, and OTPs are
never part of either cache.

Load-time admission follows one ordered path: resolve the client host first,
then use the cached bootstrap record, then join its non-forced single-flight
read when cold. Phone-mandate, vault-presence, and setup guards must not start
independent network reads before that host decision or alongside that shared
read. A nullable legacy phone hint may use the identity cache as a bounded
fallback; callback and terminal settlement retain explicit forced refreshes.
This prevents transient localhost policy from bouncing a setup route through
phone verification and keeps a cold session to one authenticated admission
request.

The `POST /api/vault/bootstrap-state` BFF is intentionally uncached at the
server layer. Setup completion and active journey state are mutable admission
facts; process-local stale-while-revalidate entries cannot be invalidated
reliably across runtime instances. Client-side single-flight and the
session-safe bootstrap cache retain the performance benefit without allowing a
stale server response to admit or block a setup transition.

Nested routes that render one workspace must share one cache contract and still appear as distinct route IDs in the generated screen manifest. Profile settings are the current reference case:

- `/one/profile/account`, `/one/profile/preferences`, `/one/profile/security`, `/one/profile/my-data`, `/one/profile/access`, `/one/profile/connected-systems`, `/one/profile/gmail`, and `/one/profile/support` render through the shared profile workspace.
- Identifier-bearing detail routes stay static-export-safe with query-backed detail keys, for example `/one/profile/my-data/domain?key=<domain_key>` and `/one/profile/access/connection?id=<connection_id>`.
- All profile nested routes inherit the profile cache posture: vault and PKM readiness gate sensitive panels; stale safe metadata may render while background refresh runs; decrypted PKM and raw cache keys never enter analytics or realtime voice context.
- Same-session Profile transitions do not use the root generic skeleton: `app/one/profile/loading.tsx` preserves the route-transition envelope, and `PhoneMandateGuard` hydrates cached vault and phone-mandate hints before its first paint. A cold or unsafe mandate state still owns its explicit guard feedback.
- Route splits must regenerate `cache-coherence-screen-manifest.generated.json` and keep route readiness/resource classes aligned with `CacheSyncService` invalidation paths.

Phone display follows the committed account identity, which can differ from the
primary social Firebase user's phone. AuthProvider retains a known number for
the current session across view-cache expiry and same-user provider updates.
If the provider already supplies a number but canonical cache evidence is
missing, stale or hint-only, the same bounded background recovery revalidates
it. Failed reads retain that display; fresh backend evidence can replace an
older provider number without another OTP.
It subscribes to exact-owner identity cache writes; verified full records heal
the display, while full unverified records establish absence. Bootstrap hints,
foreign records and stale cache entries cannot establish a displayed number.
A failed or empty read is unavailable, never evidence that the number was removed.
An authoritative full negative after a real binding transfer does clear the
display. That absence is retained for the current auth session so an expired
cache or old native provider number cannot resurrect the transferred claim.
Degraded legacy projections and bootstrap hints cannot revoke a known phone.

Unknown phone reads have a ten-second wait budget and at most three scheduled
retries (2, 5 and 15 seconds). Online/visible/native-active wakes can start a new
bounded recovery episode; overlapping wakes share one request. Background,
offline and disposed consumers stop scheduled work. Confirmed absence stops
automatic retries, and recovery cannot reset an active OTP editor. Identity
requests are fenced by auth generation and publication order, so a late read
cannot overwrite a newer read or committed phone save. A concurrent name/photo
mutation still runs; its superseded identity snapshot is reconciled by a new
read rather than replacing the newer phone claim.
AuthProvider also rechecks fresh canonical phone evidence after an awaited read
returns, including authoritative absence, so a claim published between service
completion and consumer continuation cannot be reverted by the returned snapshot.

The One setup family follows the same retained-surface rule. Its parent
`app/one/loading.tsx` and `app/one/setup/loading.tsx` boundaries intentionally
render no generic placeholder during a same-session switch. A capability adapter
owns the only cold wait for the redacted journey record; auth, vault, and phone
guards own their own unsafe states. This prevents hub-to-capability navigation
from replacing a usable shell with stacked skeletons.

## Verification

Run:
- `cd hushh-webapp && npm run verify:cache`
- `cd hushh-webapp && npm run audit:cache-coherence`
- `cd hushh-webapp && npm run verify:analytics`
- `./bin/hushh native ios --mode uat`

The `verify:cache` script hard-fails when critical mutation/auth paths bypass `CacheSyncService`.
The `audit:cache-coherence` script hard-fails when the screen cache manifest is stale or when a physical screen is missing route/surface-map coverage.

## Reconciliation Notes

### Encrypted Owner UI Read Replica (0ms - 150ms Read Plane, 2026-11-23)

- **Storage and cryptography:** `hushh-webapp/lib/storage/encrypted-owner-ui-cache.ts`
  stores encrypted read-plane snapshots in IndexedDB database `hushh-owner-ui-cache`
  (`RECORD_STORE = "encrypted_records"`, `OWNER_INDEX = "by_owner"`) using
  AES-256-GCM with an HKDF-SHA256 subkey derived in RAM from `vaultKey` (salt
  `ownerId`, info `hussh-ui-read-cache-v1`), AEAD
  `additionalData = "hussh-ui-read-cache-v1|<ownerId>|<namespace>"`, and a
  `2 MiB` max plaintext guard.
- **Covered namespaces:** `chat-history:v1` (Chats sidebar and Rolling Main Chat via
  `hushh-webapp/lib/agent/agent-chat-history-cache.ts`), plus `files:hosting:v1`,
  `files:settings:v1`, `files:wiki:overview:v1`, and `files:list:<parent>:live`
  (`/one/files` and Personal Wiki via `hushh-webapp/lib/files/files-cache.ts`).
- **Reload and idle lock retention:** Pending-auth initialization
  (`publishPendingAuthSessionIdentity` in `hushh-webapp/lib/firebase/auth-context.tsx`)
  and idle `lockVault()` (`hushh-webapp/lib/vault/vault-context.tsx`) clear only
  RAM caches (`includeDevice: false`), preserving encrypted IndexedDB records so
  return-from-idle and reload render in `0ms - 150ms` (`<100ms` target for Chats
  sidebar and `/one/files`) without grey skeleton hangs while sandboxes pre-warm
  silently. Transient hub errors retain `files:hosting:v1`.
- **Permitted IndexedDB wipe conditions only:** Explicit sign-out
  (`onAuthSignedOut`), confirmed owner mismatch, or explicit vault reset/erasure
  (`deleteEncryptedOwnerUiRecords`).
- **Tracking:** [#9744](https://github.com/hushh-labs/hushh-research/issues/9744) ·
  [#9370](https://github.com/hushh-labs/hushh-research/issues/9370).

### Last copy of each screen

Owner decision, 29 December 2026. A screen shows loading shapes only the first
time a person ever opens it. After that it opens on its last copy and refreshes
behind it, also after the app was closed.

- **Where:** `hushh-webapp/lib/cache/last-copy-store.ts` seals the `CacheService`
  entries named in `SCREEN_PREFIXES` with the unlocked vault key in
  `hushh-owner-ui-cache`, at most 96 per owner. They come back right after unlock.
- **Always old:** a restored copy is expired. `peek()` paints it, `get()` returns
  nothing, and the screen must start its refresh.
- **It paints, nothing else:** it never answers a permission, identity, balance,
  free time or who is sharing. It never enables an action, starts a write, feeds the
  agent or gets a new saved time. A failed refresh stays visible.
- **Names say nothing:** record names are stored unsealed, so each copy has a random
  name and only the sealed index knows its key.
- **Gone at once:** removing a cache key while unlocked deletes its copy, also when
  memory does not hold it or the copies are still being restored.
  Disconnecting an account or losing access must remove its entries. Sign-out and
  vault reset delete everything, and an unfinished delete is finished before any copy
  returns. A lock clears memory and keeps the sealed copies.
- **Fences:** display follows the unlock generation, so a silent token renewal does
  not blank a screen. Writes and responses follow the vault session epoch.
- **Never saved:** Location (positions, who shares, invite codes), Calendar
  invitations and follow-ups, tokens, sessions, vault facts, route mappings and drafts.
- **Not saved yet:** Mail. It stays in memory until every way to disconnect Gmail
  removes its copies.
- **In memory only:** use `useUnlockedDisplay` for a copy that must not reach the
  device, such as Circles, analysis history and details of people or places nearby.
  It ends with a lock or an owner change. Use `useSealedDisplay` when the copy may
  return after a restart. Both hooks only paint.
- **One sign, only for newer data:** a read shows nothing. When a visit's own read
  replaces what is on screen with something different, one thin line runs left to
  right at the very top (`step-progress-bar.tsx`, `lib/progress/refresh-activity.ts`).
  Only Chat with One shows it on its header instead, never both. The same answer
  again, a first load and a background poll stay quiet. A store outside
  `CacheService` calls `noteNewData()`. A screen never adds its own refresh pill, bar,
  spinner or "Updating" words. A button may spin for the person's own tap.

### Market session refresh

`KaiMarketHomeProvider` owns the shared Market/Stocks resource and registers
`useMarketLiveRefresh` on the shared idle scheduler. Visible, online screens
request fresh information on the two-minute clock during scheduled US regular
hours (weekdays, 09:30 to 16:00 America/New_York), including opening and return from
the background. Scheduled requests bypass the client freshness TTL, reuse valid
owner credentials, and retain the rendered snapshot while awaiting a response.
Hidden/offline screens make no scheduled requests. Failed attempts are bounded
to the cadence, and owner changes remove the old scheduled work.

Backend provider, memory and Postgres caches reject pre-open price snapshots
once that session opens. Postgres freshness is also capped by the current
market-hours TTL rather than its stored off-hours deadline. In-flight builds
spanning opening revalidate before caching their assembled result; provider
cache age starts when its request began. Stale-on-error remains available. The
background warmer recomputes its cadence and wakes by the next scheduled open.
This schedule controls refresh only, has no holiday/early-close calendar, and
does not replace provider market status or guarantee real-time quote delivery.

### Business Review freshness and recovery

Explicit Review forces both metadata and domain ciphertext reads. A normal
background read may join an authoritative read, but not the reverse. Per-domain
publication tickets and the existing PKM mutation epoch prevent an older response
(including an empty response) from replacing the newer encrypted cache. Domain
resources also discard late decrypted results after the vault-session epoch
changes. In-flight reads and working sets are epoch-scoped, and device writes
serialize stale cleanup before a successor session can publish. Working-context
warm-up failures do not consume a current session's
explicit Review attempt. All keys and decrypted context remain memory-only;
existing secure device snapshots remain encrypted.

### Cross-route PKM freshness and warm-revisit bounds

A domain stored on one route (Wallet, the Kai statement import, chat) used to
reach Memory only if Memory was mounted at that moment: `pkm-domain-changed` is
a fire-and-forget window event, and the metadata write-through patch reset the
TTL, so `getMetadata(force=false)` on the next mount served the patch for up to
five minutes. `lib/cache/pkm-invalidation-epoch.ts` closes that gap without
trapping later revisits in permanent cold reloads:

- `CacheSyncService` bumps the per-owner epoch on every stored / cleared /
  restored emit and invalidates cached domain scope availability alongside
  metadata.
- `usePkmDomainChangeRevision` reads the epoch so mounted surfaces react
  immediately when a write occurs.
- `usePkmNaturalModel` seeds metadata synchronously from
  `CacheService.peek(CACHE_KEYS.PKM_METADATA(...))` so warm `/one/pkm` revisits
  paint without `Opening Memory...` loaders, and forces a cold metadata/card
  reload only when `pkmChangeRevision` advances while mounted or on explicit
  refresh. Profile my-data retains `refreshPkmMetadata(true)`.
- `audit-cache-coherence.mjs` invariant 0 fails the build if either side of the
  epoch link is removed.

### Paid scope commerce, Memory earnings, and hub traffic hygiene (2026-11-22)

- **Single-catalog tariff pricing:** `ScopeTariffEditor` hydrates from the
  batched owner `tariffCatalog` snapshot (`peekOwnerTariff` plus single-flight
  `GET /api/one/scope-commerce/tariffs`) and treats handles absent from a
  settled catalog as `Free` instead of firing per-row `N x 2` tariff/readiness
  lookups. Backend `GET /api/one/scope-commerce/tariffs` coalesces tariff
  listing and seller/environment/retention readiness into one DB transaction
  (`list_tariffs_with_readiness`) and one consolidated readiness query.
- **Cached domain scope discovery and Memory earnings:**
  `PersonalKnowledgeModelService.getAvailableScopes` caches per owner at
  `CACHE_TTL.MEDIUM` with vault-session-epoch fencing and inflight coalescing,
  invalidated on PKM domain store/clear through `CacheSyncService`.
  `useCommerceRead` supports opt-in memory-only SWR warm snapshots
  (`warmSnapshot` for `memory-earnings`), fenced by owner, vault session epoch,
  and `CONSENT_STATE_CHANGED_EVENT`, with zero plaintext device persistence.
- **Navigation and hub traffic-storm guards:** `ConsentNotificationProvider`
  keys web SSE lifecycle on the boolean `prioritizeConsentRealtime` predicate
  rather than raw `pathname` and caches `?capabilities=1` per owner for five
  minutes so routine tab switches do not tear down SSE or repeat capability
  probes. `ConsentCenterService.getSummary` coalesces concurrent cold
  foreground reads per `(cacheKey, generation, version)`. Connect defers
  multi-degree `preloadNetworkDiscovery` and preview reads until the `Discover`
  view is active, and `PublicProfileDiscoveryService` negative-caches `404`
  status probes per auth session generation and token key for five minutes.

- Domain metadata patches should preserve canonical summary counters (`attribute_count`, `item_count`, `holdings_count`).
- Raw `total_value` is not retained in index summary cache patches; numeric values should map to `portfolio_total_value`.
- If patch inputs are insufficient, invalidate metadata and force a clean re-fetch rather than persisting partial summaries.
- PKM writes are version-aware:
  - `POST /api/pkm/store-domain` remains canonical
  - first-party writes should use `PkmWriteCoordinator`
  - stale domains can trigger resumable client-side PKM upgrade before save
  - bounded optimistic conflict retries rebuild writes from the latest decrypted domain state
- Debate/analysis history writes attach explicit non-sensitive `write_projections[]`:
  - encrypted `financial.analysis_history` stays canonical
  - backend `decision_projection` events stay aligned with the encrypted history after save, refresh, and hard reload
  - first-party readers should treat `projection_mode=replace_all` as canonical for upgraded users
  - current retention stays `3` saved analyses per ticker (newest first)
- Save compatibility policy:
  - first-party financial/one/profile/portfolio/history writes must go through `PkmWriteCoordinator`
  - stale manifests/domains should resume the client-side PKM upgrade before save when the vault is unlocked
  - if the vault is locked and the domain is stale, the UI should surface an upgrade-required/read-only state instead of attempting a legacy plaintext fallback

### Profile and Feed state ownership (2026-10-21)

Feed opts into `useStaleResource` version-aware single flight using the existing
Feed invalidation epoch and auth generation. A forced invalidation during a read
coalesces into one forced successor; publication waits for the current version.
Same-version slow backend results are accepted. Token acquisition and final
transport dispatch are session-fenced; a post-sign-out result cannot refill cache.
Consent mutations now invalidate Feed as well as their existing projections.
The existing consent read-after-write owner also increments a monotonic epoch,
including multiple changes in one millisecond. Feed's five consent resources
use that epoch with an auth-scoped request lifetime. Summary/list services keep
returning complete responses but publish to memory/device caches only while
their captured epoch and auth generation remain current. A confirmed no-charge
Drive completion records the consent mutation before notifying/refetching Feed,
so a pre-completion Pay projection cannot win an in-flight read.

Feed return-position memory is separate from canonical list/count information and never
authorizes actions. Confirmed history mutations invalidate its revision so later
cleanup cannot restore raw dismissed/cleared rows. Sign-out clears owner memory.

Person profile uses cached public identity for display, independent lightweight
relationship and owner-feature readiness reads, and the existing complete viewer
payload for all catalog, grants and history information. Retained labels/drafts are
separate from current permission authority. Revalidation keeps workflow owners
mounted, gates new submits while uncertain and accepts already dispatched server
receipts under the original session guard. No backend response fields are removed.
