# One account entry and first chat

[Quality](README.md)

## Current entry contract

`/` serves both the signed-out introduction and signed-in One chat.
`PostAuthRouteService` and `OnboardingJourneyGuard` carry a validated internal
destination through phone verification. The web proxy redirects the exact
`/one/setup` bookmark to `/`. The static page does the same for Capacitor.
Child workspaces and OAuth callbacks retain their own routes and authority.
The persisted journey resume literal stays compatible with old clients.

```mermaid
flowchart TD
  Login[Sign in] --> Phone{Verified phone required?}
  Phone -->|Yes| Verify[Register phone]
  Verify --> Entry[Protected entry at /]
  Phone -->|No| Entry
  Bookmark[Legacy setup bookmark] --> Entry
  Entry --> Vault[Create or unlock the owner vault]
  Vault --> Pending{Root completion pending?}
  Pending -->|Yes| Runtime[Verify hosting and runtime, finalize encrypted drafts]
  Runtime --> Commit[Record root completion]
  Commit --> Destination[Finance handoff, safe return or chat]
  Pending -->|No| Destination
  Destination --> Chat[One chat]
  Chat --> Eligible{Server issued a pending first chat?}
  Eligible -->|Yes| Choice[Optional name or ordinary task]
  Choice --> Settled[Settle first chat]
```

`ProtectedChatEntry` runs inside the existing vault and phone guards. It
reuses the bootstrap read. Only an unresolved owner needs the hosting and
runtime checks. A pending BYOK choice requires the stored key. Sensitive
drafts, Finance and the onboarding buffer must finish before root completion.
A stale owner, missing key or incomplete migration stops entry and keeps
recovery available. A pending callback keeps its own journey authority.

## First chat preferences

Only a new vault row receives `one_chat_onboarding.firstChat`. Existing rows,
including null and earlier in-progress records, remain ineligible. The server
strips client attempts to mint this marker. The first settled answer wins a
conditional update. The progress record stores question IDs and dates only.
Migration 506 adds nullable per-owner minute and count fields. Name and
progress writes share a limit of 30 per database minute. Apply the migration
before serving the new API. Revert the API before rolling back the columns.

The greeting offers One, Jack, Sam and Custom. Confirming One settles the
default without changing identity. Other choices use the encrypted identity
writer with a 16-character limit. A normal task immediately enters the same
chat stream and settles the prompt. The first message carries the visible
question in screen context. Shared and pod entry admit only the fixed
question as a turn-scoped flag. The model interprets bare names and tasks. Reply style follows the owner's language and requested
depth, subject to explicit Settings and Memory. Connector cards appear on
demand. An explicit [Contacts request](../../product/connections/initial-signup-contacts.md)
can still open the optional welcome and its saved return path.

## Guest introduction and invitation continuity

Before sign-in, `/?invite=one`, `/circle/join?code=…`, and
`/one/location/invite/[token]` share `GuestPreview`: the existing welcome,
followed by the mentor's four V7.2 product stories in order: **Big plans. Less
busywork.**, **Find answers. Not more tabs.**, **Your people. Right here.**, and
**Your information. Your call.** `Create your One` opens the first story without
signing in. The supplied PNG/WebP assets, illustration geometry, Inter tokens,
copy and responsive layout live in `components/onboarding/mentor-onboarding`
and `public/onboarding/mentor-v72`.
These stories are examples only. They do not create an account, join a Circle,
connect a provider, or grant access. Back and progress sit above the action row;
Skip stays left and compact Next stays right. Skip or the final Get started
action opens sign-in. Voice sign-in remains gated to the final story. The host
preserves the original invitation
as its internal redirect target. Already-authenticated recipients skip this
introduction and use the existing invitation confirmation and prerequisites.
An ordinary signed-out visit to `/` shows the public Claim your One introduction,
not an automatic login redirect. Its account action opens `/login` with the
validated destination preserved; login Back returns to this public entry.
Session-recovery and already-authenticated admission guards remain separate.
The generic Invite to One share URL carries `invite=one` only as a presentation
marker; it is not an invite token and grants no connection or Circle authority.

One story mounts at a time. Its supplied mascot plays one three-second cycle
and returns to its still image; reduced motion and hidden pages show the still.
Below 800px the art and copy stack; wider layouts use the supplied two-column
composition. Effective app safe areas supplement browser insets, and short
windows or enlarged text can scroll vertically rather than clipping content.

Named Circle previews use the anonymous, rate-limited
`POST /api/one/location/circle-codes/public-preview` metadata allowlist (Circle
name and owner display name only). Invalid, expired, disabled, exhausted, and
system-Circle codes remain unavailable. Authenticated previews and joining keep
their existing Firebase and vault-owner boundaries.
The One API mounts this presentation endpoint on Location's separate public
router, outside the protected workflow catalog; existing setup semantics and
in-progress workflow revision compatibility remain unchanged.
Public metadata is optional presentation, not admission: a slow response, 429,
or temporary outage never blocks the final sign-in action. Definite invalid or
expired responses disable the invitation CTA and offer recovery. This matters
for launch traffic where anonymous web requests can share a proxy IP bucket;
the authenticated confirmation still validates the code before joining.

The existing post-auth route service carries invitation intent through phone
verification, setup, and Profile unlock. Setup links preserve a sanitized
`return_to`; completing AI choice and the outer setup guard use that same
destination. The final Connect join/Invite to One confirmation remains explicit:
opening a link or completing the guest introduction never grants membership.

A pending memory-only Finance source takes precedence over that return target.
Both root-completion paths resume `/one/setup/finance/import?return_to=…`; the
source chooser retains the validated continuation until its existing explicit
Finish or skip succeeds. A source result does not revive the completed root
journey, and extraction cancellation still returns to the chooser. Failed
capability persistence cannot navigate to the invitation; unsafe or setup-loop
return targets fall back to the normal Finance destination.

Guest routes own their viewport without persistent app chrome. The shared UI
uses existing typography, icons, motion, and safe-area tokens; enlarged text and
short landscape viewports may scroll to keep actions reachable.

The existing native link handler admits the shared HTTPS root with its
`invite=one` query (generic Invite
to One), `/circle/join?code=…`, and legacy `/one/location/invite/<token>` links.
The legacy token becomes `/circle/join?invite=…` inside the native app: a static
export cannot emit every future token. The same client owns both token entry
points, including phone, setup and unlock return paths. A delayed launch URL
cannot overwrite a newer live link. No custom-scheme invitation or auto-join
authority is introduced. The generic root invite has no inviter or code and
therefore cannot create a connection; signed-in people reach their usual home.

Release sequencing is required: ship and test the rebuilt iOS/Android bundle
before enabling `NATIVE_INVITATION_LINKS_ENABLED=true` on the hosted web domain.
Association files cannot select an installed app version: publishing a new
binary alone does not upgrade existing installations. Keep the switch off
until the supported installed versions can handle these links, or an enforced
update path has been verified.
It defaults off so a web rollout cannot strand older iOS installations on an
unexported token route. iOS already declares the associated domains; Android's
new path filters require a new binary. Verify served AASA/team/bundle identity
and Android signing association, plus cold/warm taps from another app, on each
release domain. Same-domain Safari navigation may remain in Safari by OS policy.
Installing the app later is not deferred-link recovery: reopen the original
message link; no cross-install tracking or token persistence is added.

## Earlier setup contract

The following sections document older installed clients and their stored
journey fields. The current entry contract above supersedes the hub, wizard,
first-run routing, completion and voice controls described below.

<details>
<summary>Historical setup and capability behavior</summary>

## Visual Map

The end‑to‑end setup journey stays inside static setup workspaces. Feature bodies
are reused there; adapters own only journey state, voice publication, logical
return to the hub, and the terminal footer. Capability setup stays vault-free
until the root journey finishes. The hub then requires private-vault creation
or unlock before it resolves the account setup gate; no capability route can
create the first vault. Vault keys and owner tokens remain in memory only.

```mermaid
flowchart TD
  Hub["/one/setup (hub)<br/>tiles + live status<br/>Continue → optional memory import → Finish setup"]
  Placement["/one/setup/cloud<br/>verify hosting first"]
  Sandbox["Hussh Private Sandbox<br/>isolated single-owner pod (ace)"]
  Byoc["BYOC<br/>owner's Google Cloud or Azure pod"]
  Hosted["Hussh Pods<br/>legacy hosted adapter; new assignments gated"]
  Connections["AI access inside the cloud wizard<br/>save verified provider and credential"]
  Pod["Assigned private-agent pod"]
  Gmail["/one/setup/gmail (workspace)<br/>Connect, review receipt signals, Finish Gmail setup"]
  Static["/one/setup/location | email | ria | connected-systems<br/>reused feature workspace + terminal footer"]
  Wizard["/one/setup/finance<br/>Market, Portfolio and Stocks demo"]
  Import["Portfolio source + explicit completion<br/>Plaid, statement, sample, or later<br/>direct resume: /one/setup/finance/import"]
  Dash["/ (Chat)<br/>after memory import or Skip and vault success"]

  Hub --> Placement
  Placement -->|default pooled single-owner pod| Sandbox
  Placement -->|verified owner-cloud setup| Byoc
  Placement -->|only when the hosted gate opens| Hosted
  Sandbox -.-> Pod
  Byoc -.-> Pod
  Hosted -.-> Pod
  Placement -->|verified hosting| Connections
  Connections -->|Finish agent setup| Hub
  Connections -.->|"verified model access may start assigned-pod provisioning"| Pod
  Hub -->|Connect Gmail| Gmail
  Gmail -->|verified connection + Finish Gmail setup| Hub
  Hub -->|choose capability| Static
  Hub -->|Finance| Wizard --> Import
  Static -->|verified Finish or Skip| Hub
  Import -->|verified Finish or Skip| Hub
  Hub -->|after both saved choices: Continue, optional memory import, then required vault| Dash
```

The evidenced legacy Shared cohort retains Shared. An account with unknown placement
must choose explicitly; missing or pending setup is never silently moved.
The hosting selector offers BYOC and Hussh Pods as alternatives; new Hussh Pods
assignments remain server-gated. Existing pod assignments and pending setup are
preserved. Model provider and credential remain a separate decision in the same wizard.

The dotted edges are deliberately dotted: provisioning does not block the setup
journey. A verified model connection can start pod provisioning only when an
owner-cloud or hosted pod target is already assigned. Hussh Shared never creates
a pod as a side effect of connecting a model.

The setup catalog is a deliberate subset of the broader One capability catalog
(single source of truth:
[`lib/onboarding/one-capabilities.ts`](../../../hushh-webapp/lib/onboarding/one-capabilities.ts)):

Each catalog entry also owns a presentation-admission switch. A `paused`
capability is omitted from the One launcher, agent selector, previews, and
setup journey, and its legacy One/setup route returns to the appropriate hub.
This does not unregister its product agent, revoke a connection, or remove its
Profile recovery controls. Gmail is currently paused while its connector is
being repaired; re-enable that one catalog value only after its focused flow
has passed again.

| Order | Setup step            | Kind                           | Destination                          | Vault           |
| ----- | --------------------- | ------------------------------ | ------------------------------------ | --------------- |
| 1     | Set up location       | workflow                       | `/one/setup/location`                | `requiresVault` |
| 2     | Let One draft for you | workflow                       | `/one/setup/email`                   | `requiresVault` |
| 3     | Set up your finances  | introduction and source picker | `/one/setup/finance` → `/one/setup/finance/import` | `requiresVault` |
| 4     | Set up RIA            | advisor verification           | `/one/setup/ria`                     | `requiresVault` |
| 5     | Link your record      | CRM registry and profile setup | `/one/setup/connected-systems`       | `requiresVault` |

The hub keeps this authored order within two explicit sections: **Remaining**
first, then **Complete**. The Complete section is absent until at least one
capability reaches its durable terminal acknowledgement; completed rows move to
that bottom section without re-ranking either section. Setup rows reuse the same
capability icon and tone colors as the `/one` dashboard. Memory,
Consent, and Information Marketplace remain available in One,
but are not onboarding requirements and are not published as setup-hub actions.
Every unfinished row names its actual next action (for example, `Choose location`
or `Verify RIA`); a vault prerequisite never collapses the list into repeated
generic instructions.
The authored capability copy explains the outcome before the route handoff:
Location covers sharing with chosen trusted people, and KYC covers invoking drafting at
`one@hushh.ai`; Connected Systems covers linking a record to chosen external
systems. The visible label, per-step CTA, local voice contract, generated gateway,
and route-orchestration index must use that same authored meaning.
The setup screen reports `completed` only after the capability's durable terminal
acknowledgement. A connector or preferences record without that acknowledgement is
`in-progress`, never a fabricated Ready state.

### Capability entry presentation

Each authored capability journey may begin with exactly one shared cinematic
introduction from `CapabilityCinematicIntroGate`: one plain-language premise,
one consent-safe promise, and one **Continue** action. The text is semantic on
first render; its shared `motion-step-enter` reveal is visual-only and respects
reduced-motion. The shown latch is session-scoped per capability and never
writes durable setup, consent, connector, or OAuth state. A verified callback
therefore resumes the existing feature body without replaying the introduction.
Do not add a second wizard, route-local intro, or durable completion marker for
presentation alone.

Calendar and Mail enter their feature bodies directly, without a cinematic
introduction. Calendar's connection illustration appears only during unfinished root onboarding,
while Calendar is absent from the existing durable `setupCapabilityIds` and
its verified connection status is `disconnected`. Completed setup, normal
workspace visits, and reauthorization use the compact Calendar body. A deliberate
disconnect also keeps that compact body for the remainder of the owner's visit.
The existing Finish/Skip coordinator remains the completion authority; this
presentation does not add a persistent shown marker or change OAuth behavior.

## 1. The hierarchy

```mermaid
flowchart TD
  One["One setup (ROOT)<br/>/one/setup<br/>once per account"]
  Kai["Finance introduction + source (SUB)<br/>/one/setup/finance"]
  Cap["Static capability setup (SUB)<br/>/one/setup/&lt;capability&gt;"]
  Ria["RIA advisor verification (SUB)<br/>/one/setup/ria"]
  Kyc["KYC identity workflow (SUB)<br/>/one/setup/email"]
  One --> Kai
  One --> Cap
  One --> Ria
  One --> Kyc
```

The hierarchy is declared once in
[`lib/navigation/onboarding-registry.ts`](../../../hushh-webapp/lib/navigation/onboarding-registry.ts).
Guards, reset flows, chrome, and this doc all read from that registry so the
shape can never silently drift. **Never hand‑roll setup gating outside the
registry — add or extend an `OnboardingDefinition` instead.**

| Flow                        | Tier   | Route                     | Reset scope | Resumable | Skippable |
| --------------------------- | ------ | ------------------------- | ----------- | --------- | --------- |
| One (setup hub)             | `root` | `/one/setup`              | `account`   | yes       | no — vault is required after Finish setup |
| Finance introduction/source | `sub`  | `/one/setup/finance`      | `surface`   | yes       | yes       |
| Static capability setup     | `sub`  | `/one/setup/<capability>` | `surface`   | yes       | yes       |

Note on routes: `/one/setup` is the hub and resolves the **master** account
gate only after its Finish setup action and successful private-vault creation
or unlock. The action remains disabled until the hosting choice and AI access
prerequisites are complete. `/one/setup/cloud` selects Hussh Shared, BYOC, or
the gated Hussh Pods option, then reuses the existing AI selector within that
same wizard. Existing assignments and pending setup remain intact. There is
no separate AI tile on the hub. The hosting and `connections` markers remain
independent durable prerequisites; the older AI route remains a compatibility
entrypoint; its legacy action remains hidden from the hub. AI access is a root prerequisite, not an
agent capability: it does not change the capability count or publish a generated
voice action. `/one/setup/finance` presents an illustrative Market → Portfolio → Stocks demo,
then the portfolio source picker and an explicit completion action. The demo
never saves answers or completes setup. `/one/setup/finance/import` resumes
directly at source selection. Plaid, PDF/CSV and sample choices reuse the
existing guarded import/review paths; only a verified source result or explicit
later choice enables completion. A persisted successful callback resumes at
completion after refresh. The desktop layout puts copy beside the phone; mobile
stacks it above the phone. Motion respects reduced-motion preferences. Saved
Finance preferences remain editable in Profile; the former first-run question
actions are unavailable in the new introduction. Every other first-run
capability has its own static setup route. The legacy `/one/setup/[capability]`
and `/one/setup/kai` routes are redirect-only compatibility paths with no
completion authority or executable controls.

## 2. Who gates onboarding (and who does not)

- `proxy.ts` (Next 16 — **not** `middleware.ts`) does **not** gate setup.
  It only performs static compatibility redirects and passes everything else
  through. It cannot read the
  client setup cookies, by design.
- The authenticated app-wide `OnboardingJourneyGuard`
  (`components/onboarding/onboarding-journey-guard.tsx`) is authoritative for
  unfinished root setup. It verifies the durable pre-vault row and admits only
  the active capability's authored route family. Query parameters are navigation
  history, not admission authority. `VaultLockGuard` and `PostAuthRouteService`
  retain their narrower vault and post-auth responsibilities.
- Pre-vault mutations invalidate the shared BFF bootstrap cache for that user.
  A route transition therefore cannot keep enforcing an old journey snapshot
  until the cache TTL expires.

## 3. State stores, in trust order

The One root resolves completion from one durable authority plus local mirrors:

1. **Server pre‑vault state** (`PreVaultUserStateService`) — authoritative for
   non-sensitive progress, selected runtime method, and resume metadata only.
   `setupCompleted === true` (persisted as the `setup_completed` column) means
   the One gate is satisfied.
2. **Volatile setup drafts** (`PreVaultSensitiveDraftService` plus the owning
   KYC/Finance draft services) — credentials, identity details, a selected
   statement file, and connector intents live only in this browser process.
   Refresh, lock, sign-out, and deletion discard them. Gemini credentials,
   OAuth artifacts, vault keys, and raw statement files never enter browser
   persistence before a vault exists.
3. **Reviewed Finance staging** (`FinanceSetupDraftService`) — after a person
   confirms a reviewed sample portfolio during setup, the bounded structured
   portfolio record (never raw PDFs, Plaid tokens, credentials, or vault
   material) is retained in their user-scoped IndexedDB resource cache for at
   most seven days. The Continue → optional memory import → Finish setup action commits it to the encrypted
   Financial PKM domain, then erases the staged origin. A failed commit keeps
   the draft for an explicit retry; sign-out and account deletion erase it.
4. **Legacy Preferences + localStorage** (`PreVaultOnboardingService`) —
   compatibility-read and post-encrypted-receipt cleanup only; fresh setup
   values are never written there.
5. **Session hint** (`sessionStorage`): per-tab fast-path cache only; never
   authoritative or sensitive. On the web, the setup resume record
   (`hushh_setup_resume_v1`) keeps the chosen agent name and current step for
   30 minutes so a full-page sign-in redirect returns to the same step. It is
   bound to the signed-in owner and removed when setup finishes or on sign-out.
   Style notes, connected apps, tokens and keys are never written to it.

The encrypted Kai profile describes Finance preferences. It does not resolve root
setup and does not prove Finance reached its portfolio-source and terminal finish.

### Cookies: `hushh_setup_*`

The client setup cookies are `hushh_setup_required`, `hushh_setup_flow_active`,
and `hushh_setup_complete` (renamed from the legacy `kai_onboarding_*` cookies).
`hushh_setup_required` is a client‑only cookie with **no reader** — it is dead
state retained only because contract tests assert its presence. Do not build
new gating on it. The live cookie is `hushh_setup_flow_active` (read by
`kai-chrome-state` and `AuthStep` to route to the import step after Continue).
See the note in
[`lib/services/onboarding-route-cookie.ts`](../../../hushh-webapp/lib/services/onboarding-route-cookie.ts)
(the file keeps its `onboarding-route-cookie` name; the cookie **values** are
`hushh_setup_*`).

## 4. Lifecycle semantics

### Complete / Skip the One gate

The master account gate is resolved at the protected chat entry
[`components/onboarding/protected-chat-entry.tsx`](../../../hushh-webapp/components/onboarding/protected-chat-entry.tsx).
Once the phone is verified and the vault is open, it checks hosting and AI
access, saves the sensitive drafts, Finance and the onboarding buffer, then
records root completion and primes the local completion latch. A missing AI key
or a failed save keeps the gate open and offers a retry. Back navigation
never acknowledges root setup. Static setup adapters at
`app/one/setup/{gmail,location,email,finance,ria,connected-systems}` record
only their own capability signal; none can write the master account gate.
Root acknowledgement never writes Finance completion into the Kai profile.
The embedded AI selector writes only the bounded `connections` marker in
the existing pre-vault setup-state set. BYOK material remains encrypted in the
vault and is never present in that marker.

Historical cloud-workflow cursors that cannot satisfy the combined finish gate
are rejected by exact graph revision in the owning capability evolution manifest.
Re-entering setup preserves the saved hosting assignment; no owner resource or
setup marker is reset.

### Hosting placement and AI access are separate decisions

Hosting placement determines whether a person has a personal pod. Shared is
explicitly selected or retained for the evidenced legacy cohort; unplaced
accounts and unreadable placement never default into it. The selected deployment
target is authoritative for BYOC (`user_gcp` or `user_azure`) and Hussh Pods (`gcp`). The model provider and credential are a separate axis.

When a pod target is already assigned, the model connection is verified before
provisioning begins:

| Choice | Route | What proves it |
| --- | --- | --- |
| Hussh-managed | `POST /api/one/runtime/managed/select` | a real generation against the managed provider |
| Bring your own key | `POST /api/one/runtime/gemini/validate` | a real generation against the person's own key |

These endpoints report whether pod provisioning was scheduled. An absent or
failed model connection does not create a pod. A successful connection on Hussh
Shared also does not create one; pending placement or unreadable setup evidence
fails closed rather than silently switching tiers.

That ordering is the correction of a real defect, and the reason is worth
keeping. Provisioning used to fire on phone verification, which put billable,
warm, heart-beating compute behind an event that says nothing about whether the
agent could ever answer a question. Signing in is not evidence of a working
agent; a successful model call is.

The consequence is that hosting placement is not inferred from model access.
The setup map shows the placement and credential steps separately. The pod
journey itself lives in
[Architecture § 1a](../../architecture/system.md) and the dynamic view in the
[Architecture View Catalog](../../architecture/views/README.md);
do not restate its internals here.

### Static capability workspaces

Every first-run capability is an explicit physical setup route. The shared
`useSetupCapabilityCoordinator` claims or switches the active capability,
returns stale/unknown work to the hub, and owns only durable terminal
settlement. Feature bodies retain all existing business, consent, vault,
connector, and native behavior. The dynamic `[capability]` route is
compatibility-only and redirects known old links; `?finish=1` has no meaning.

- **Gmail** reuses `GmailReceiptsPage`; its finish predicate is a verified
  connector.
- **Location** reuses the location workspace and a four-screen first-run flow:
  welcome, consolidated use cases, required contact selection, and a timed
  circle confirmation. Opening the use-case screen requests missing Location
  and notification permissions from the initiating user gesture. Location is
  required before root setup can continue; notifications remain best-effort.
  Once Location is ready, the journey captures a candidate saved place and
  lets the owner replace it through authenticated place search before choosing
  Home, Work, or Other. Saving writes only the encrypted Location PKM; capture
  failure remains on the use-case screen with an explicit retry. At least one
  contact must be selected. Every screen retains a Back control.
  The final circle has no terminal completion button: after its four-second,
  reduced-motion-safe confirmation, it invokes
  the coordinator's durable finish action. While root setup remains active,
  completion returns to `/one/setup`. Re-entering the completed Location tile
  shows a brief completion acknowledgement and returns to the hub without
  replaying permissions, contacts, saved-place capture, or circle confirmation.
  After the master setup acknowledgement, completed Location entry opens
  `/one/location`. Settlement retries automatically on a transient failure.
  The first share remains optional. A dismissed or failed vault setup leaves
  Location pending.
- **KYC** reuses the email workspace; it becomes finishable after a verified
  identity and initialized client connector. Sending a draft remains optional.
- **Finance** uses `/one/setup/finance` for preferences and
  `/one/setup/finance/import` for Plaid, statement, sample brokerage, or an
  explicit later choice. Sample brokerage information loads and can be
  reviewed immediately without a vault. Its confirmed structured portfolio is
  staged for the Continue → optional memory import → Finish setup transaction, which encrypts it into the
  Financial PKM before root setup exits. Statement parsing, Plaid Link,
  background snapshots, and their external persistence remain after that vault
  boundary; raw files and connection credentials are never staged in IndexedDB.
  Preferences alone never finish Finance.
- **RIA** reuses the advisor flow and becomes finishable only after a
  non-rejected profile submission.
- **Linked Systems** reuses the CRM panel and remains optional. The CRM list is
  the only screen that shows **Finish CRM setup**, and it may finish with zero
  or more linked profiles. Each detail first offers **Find existing profile**
  using server-verified email and phone. Only after no match does a separate
  reviewable **Create profile** action appear when the registry allows create.
  Linked profiles remain manageable later from `/one/connected-systems`.
- **Shared terminal presentation**: every verified capability finish normally uses
  `SetupCompletionFooter`: one full-width terminal action in normal route flow
  above the Agent Bar. The shared hidden-shell scroll root owns
  `--onboarding-agent-bar-clearance` for safe areas and
  keyboard-resized native viewports. The Agent Bar and setup terminal controls
  therefore use the same measured geometry rather than independent fallbacks.
  An unfinished capability publishes a visible **Skip
  `<capability>` setup** action that returns to the hub without adding a
  completed capability; once its verified goal is reached, that action becomes
  **Finish `<capability>` setup** and records completion before the same return.
  It keeps the same busy state, control metadata, and settled return-to-hub
  policy. It never presents Finish while input or a connector callback is still
  pending. Location is the bounded exception: its final circle is the terminal
  presentation, publishes only its Back navigation control, and auto-settles
  after the fixed confirmation interval.
- **Finance source boundary**. The animated introduction offers **Continue** on
  every slide and leads to one form with four persona questions. After saving the answers, the person can connect Plaid,
  upload a statement, try a sample, or defer. A new vault stores staged answers
  when root setup finishes. Completion requires the source decision to settle.
  Returning to the completed introduction entry opens Finance or returns to
  the setup hub if root setup is still active. Explicit import continuations
  use `/one/setup/finance/import`.
- **Gmail boundary**: OAuth success retains active Gmail state and reaches the
  completion-ready Gmail setup route. Until Gmail reports a verified connection,
  its shared bottom action is **Skip Gmail setup**; the verified connection
  swaps it to **Finish Gmail setup**. OAuth success alone never records
capability completion. Desktop web opens Gmail OAuth in a named popup before
the asynchronous connector-start call, then uses the existing backend-owned
callback URI. The parent page retains its memory-only vault session. The popup
holds only an opaque attempt and setup correlation; on verified settlement it
posts a same-origin terminal result to the exact opener, which refreshes the
connector before rendering Finish. Settlement waits only for the encrypted
OAuth grant and durable initial-sync record to persist; Gmail watch registration
and the scan worker continue after the callback response. It never transfers a vault key, owner token,
Firebase token, OAuth artifact, or receipt content between windows. A blocked
popup never falls back to a same-tab redirect. Shopping-summary PKM persistence
is an explicit action; Gmail does not auto-save inferred memory.
- **External callback correlation**: Gmail and Plaid begin a fresh opaque
  attempt identifier only after the durable journey accepts `pending`. A
  callback may change setup state only when both that identifier and the
  observed journey revision still match. The record contains no OAuth code,
  provider token, email address, voice turn, or private page content. A stale
  callback may complete its provider operation, but it cannot claim onboarding
  progress or replace a newer setup goal.
- **RIA boundary**: setup-originated advisor onboarding retains the active RIA
  goal and returns to **Finish RIA setup** after successful profile submission.
- **Link your tools boundary**: the live CRM registry is the source for available
  systems. Each row states whether profile creation is supported; One never
  invents a CRM or offers profile creation for a read-only system.
- **Agent progress context**: the onboarding specialist filters the durable
  completed ids against the six-item setup catalog and returns ordered
  `setup_completed_ids` and `setup_remaining_ids`. Stale ids from broader One
  surfaces cannot enter the setup action set.

### Reset / come back to onboarding

`handleResetAccount` in
[`components/profile/profile-workspace-page.tsx`](../../../hushh-webapp/components/profile/profile-workspace-page.tsx)
returns the account to the state right after sign-up. Profile and Voice both use
[`lib/flows/reset-account.ts`](../../../hushh-webapp/lib/flows/reset-account.ts):

1. `POST /api/account/reset/prepare` runs every refusal check, erases nothing and
   returns a five minute proof tied to the owner and the current vault. Profile
   and the Voice card take it when they open, and the tap submits that same proof.
   A vault created in between makes the server refuse.
2. `POST /api/account/reset` needs that proof and the typed confirmation. An older
   app that sends no body gets a `409`. The server checks again under the owner
   lock, erases, commits, and only then disconnects banks and connected apps. The
   device says whether it could read the whole bank list. If not, the receipt says
   `unconfirmed`, never `complete`.
3. After a lost response, `GET /api/account/reset/{operation_id}` returns the
   receipt, with `cleanup_now` for what is still being cleaned up. Sending the same
   proof again returns that receipt and erases nothing. The device keeps the
   operation id until one of these answers, and asks before it starts another reset.
4. The device locks the vault first, then clears its copies. If a store or an
   unlock key cannot be removed, the person is told and the next start retries. A
   late cleanup stops as soon as a new vault is being created on the device.
   A receipt also says whether a new vault exists (`vault_replaced`). When it does
   and the session that asked is over, the device locks and removes nothing.

An upload in progress refuses the reset. Otherwise the transaction closes the file
library, and its objects are erased after the commit, in batches. The library row
and the receipt record what is left, and the cleanup worker finishes it. Files
stays closed until then. A setup write or a vault request that began before the
reset is refused by the database, in the same statement or transaction that writes.
Setup writes compare the setup revision they read. A device that is refused this way
locks the vault it had open before it forgets the rest.

Home then asks for a new vault password. A reset erases what a deletion erases,
including the vault and private agent, and keeps the sign-in and phone. The
records a reset keeps, with reasons, are
`RESET_RETAINED_TABLES` in
[`account_reset_erasure.py`](../../../consent-protocol/hushh_mcp/services/account_reset_erasure.py).
A reset also erases the referrals the owner sent, their points and sign-up
source, returns email choices to off, and removes unused coin wallets. It leaves
another person's referral credit, a wallet that holds money, usage counters for
the current window, and completion history, which the database keeps immutable
until the account is deleted.

An account that already opened a vault reports `phoneMandateExempt`, so a reset
does not ask for the phone again. For accounts on the chat journey, creating a
vault finishes root setup only: each dashboard feature that is still
`not-started` opens its own setup first.

### Resume gracefully

Re‑entering a half‑finished flow restores the last saved draft + step from its
draft store (`PreVaultOnboardingService.saveDraft` for One/Kai;
`RiaOnboardingDraft` for RIA). Resumable flows are marked `resumable: true` in
the registry.

### Skip and come back

A skipped sub‑onboarding stays re‑enterable from its own surface independently of
the One gate. Completing or skipping a sub‑onboarding never re‑locks the One
gate, and a satisfied One gate never force‑completes a sub‑onboarding.

## 5. Rules for contributors

1. Model every new setup flow as an `OnboardingDefinition` in the registry.
2. One is the only `account`‑scoped gate. Everything else is `surface`‑scoped.
3. Read the authoritative store; never gate on the dead `required` cookie.
4. Await any server completion sync before navigating away from a flow.
5. Keep the `isOneSetup*` route helpers and `/one/setup*` routes canonical;
   remaining `*Onboarding*` symbol names are back‑compat aliases.
6. Persist via `setup_*` / `nav_setup_*` columns and `hushh_setup_*` cookies;
   the KaiProfile blob uses `setup.*` keys (schema_version 3) with read‑compat
   for legacy `onboarding.*` / `nav_tour_*`.

## 6. Voice/UI parity

Every tap-only control on the pre-auth and setup surfaces (`/getting-started`
→ `/login`, `/register-phone`, the `/one/setup` hub, static capability
workspaces, and the Finance preferences/import flow) has a matching governed `action_id` in the
generated gateway (`contracts/kai/kai-action-gateway.vnext.json`), authored
via colocated `*.voice-action-contract.json` files next to each surface and
regenerated with `npm run build:voice-gateway`. One's ADK agent tree treats
guiding a new user through setup as an ordinary `run_app_action`/`open_screen`
job (see [One Voice Runtime Architecture](../../architecture/one/one-voice-runtime-architecture.md#outcomes-and-authority)
for the full mechanism, including the `local_handler` execution path for
in‑place state changes like answering a wizard question).

When adding a new setup screen or control:

1. Author (or extend) a `*.voice-action-contract.json` next to the surface;
   do not hand‑edit the generated gateway JSON.
2. If the control is pure navigation, use `execution_target.path: "route"`.
   If it changes in‑place component state (a radio answer, a form submit,
   a master ack) with no direct route, use `"local_handler"` and register a
   handler via `useLocalOnboardingActionHandler`
   (`hushh-webapp/lib/agent/local-onboarding-actions.ts`).
3. Set `reachability.screens` to the exact route-derived static screen id
   (`deriveVoiceRouteScreen()` in `route-screen-derivation.ts`). The browser
   publishes only mounted visible action IDs; a nonempty list is an exact
   backend prompt allowlist, not a ranking hint.
4. Regenerate and verify: `npm run build:voice-gateway && npm run
verify:voice-gateway`.

</details>
