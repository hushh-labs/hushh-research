# Route Contracts

[Architecture](../../architecture/README.md)

> Governance for Next.js proxy routes, native plugin parity, and app navigation truth.

`/one/goals` opens the vault-backed Goals workspace from the private agent
dashboard. Back cancels an open editor, then returns from goal detail to the
list, then returns to the dashboard. Goals and their task links use the existing
encrypted task domain.

Typed Chat can offer a goal and proposed tasks for review in the same editor.
Back dismisses the review before leaving Chat. The owner's Save commits the goal,
its confirmed new tasks and its links in one encrypted revision. Organizing a
private Files upload later requires its own schedule confirmation.

## Visual Map

```mermaid
flowchart TD
  contracts["Route Contracts"]
  standard["standard routes"]
  flow["flow routes"]
  hidden["hidden / redirect routes"]
  parity["Web / iOS / Android parity"]
  contracts --> standard
  contracts --> flow
  contracts --> hidden
  standard --> parity
  flow --> parity
  hidden --> parity
```

Hussh uses a code-owned route contract plus docs/runtime checks to keep the declared runtime surface aligned across:

- Next.js API route handlers under `hushh-webapp/app/api/**/route.ts`
- backend router prefixes and path families
- Capacitor TypeScript, iOS, and Android plugin surfaces
- mobile parity guidance for the visible page tree

The lost-vault deletion journey is a state inside the existing locked-vault view, not a new app page. Its `GET /api/account/delete-lost-vault/options` and `POST /api/account/delete-lost-vault` calls use the account API proxy on web and the existing platform-aware API transport on native. A native client that cannot mint fresh provider and linked-phone proof shows the web/support route instead of offering a weaker deletion path. See [Lost vault access](../../architecture/one/lost-vault-account-deletion.md).

For One Voice onboarding, middleware remains route protection and static
redirect infrastructure only. It cannot be the mutable journey planner because
it cannot reliably observe Firebase callback settlement or browser-local UI
state. The browser publishes the canonical redacted route state derived by
`deriveVoiceRouteScreen`; the generated action gateway and `/api/one/[...path]`
BFF validate and execute the permitted action. See
[One Voice Onboarding Journey](../../architecture/one/one-voice-onboarding-journey.md).

The UAT business suggestion is a post-setup main-chat detail surface, not an
onboarding redirect or a new page. It uses the existing `/api/one/[...path]`
proxy and native `ApiService` transport for `GET /api/one/business/suggestion`.
It adds no native plugin or navigation authority; current owner and unlocked
vault admission fence discovery, review and explicit memory confirmation. See
[the B2B suggestion contract](./api-route-catalog.md#b2b-profile-suggestion--directory-discovery-review-and-confirmation).

Every physical page also has one required `voicePlaybook` in
`app-route-layout.contract.json`. The surface-map and route-index generators reject
missing, duplicate, structurally ambiguous, or action-incompatible entries. Playbooks
are prompt posture only; generated actions and their guards remain execution authority.

## Files

- Canonical app route source: `hushh-webapp/lib/navigation/routes.ts`
- Route governance reference: `docs/development/contracts/route-contracts.md`
- Frontend/native surface mapper: `docs/development/contracts/frontend-native-surface-map.md`
- Mobile parity reference: `docs/development/mobile/capacitor-parity-audit.md`
- Docs/runtime verification:
  - `bash scripts/ci/docs-parity-check.sh`
  - `node scripts/verify-doc-runtime-parity.cjs`

## Canonical App Routes

Keep navigation documentation aligned with `hushh-webapp/lib/navigation/routes.ts`:

App-wide Search is disabled and archived under `archive/app-wide-search/`.
The shell no longer mounts the palette or handles its keyboard/events. Legacy
`?search=1` links neither open Search nor change the selected navigation tab.
Shared voice/action contracts and page-local filters remain active.

- `/`
- `/welcome?tab=<research|blog|developers>`
- `/login`
- `/register-phone`
- `/logout`
- `/agent`
- `/people/[personRef]`
- `/one/profile`
- `/one/profile/discovery`
- `/one/profile/regulatory`
- `/one/profile/account`
- `/one/profile/account/phone`
- `/one/profile/preferences`
- `/one/profile/preferences/kai`
- `/one/profile/preferences/device`
- `/one/profile/preferences/gemini`
- `/one/profile/security`
- `/one/profile/security/vault`
- `/one/profile/security/session`
- `/one/profile/security/devices/authorize`
- `/one/profile/my-data`
- `/one/profile/my-data/domain?key=<domain_key>`
- `/one/profile/access`
- `/one/profile/access/connection?id=<connection_id>`
- `/one/profile/connected-systems`
- `/one/connected-systems`
- `/one/connected-systems/[systemId]`
- `/one/profile/connectors`
- `/one/profile/connectors/oauth/return`
- `/one/profile/gmail`
- `/one/profile/gmail/connection`
- `/one/profile/gmail/actions`
- `/one/profile/support`
- `/one/profile/support/routing`
- `/one/profile/support/compose?kind=<support_kind>`

`/people/[personRef]` is the deliberate exception: it is the sole canonical,
unguessable public person URL and cannot be reduced to a directory or a finite
identifier set. Web renders it server-side so invalid and suppressed profiles
produce a non-enumerating `404`. The Capacitor export emits one inert route
fixture so the shared dynamic client bundle is available; actual profile reads
use `ApiService.apiFetch` and never embed a real person reference at build time.
- `/one/profile/receipts`
- `/one/profile/gmail/oauth/return`
- `/one/connect`
  - The Connections introduction offers Family, Finance, Investor/RIA, Business, Location, and SMS circle starters inside the existing card. Selecting an idea only previews it; an explicit Create action uses the existing circle service, then opens `?tab=circles&action=circle-detail&circleId=<id>` for the existing member-add flow. Ordinary starters are names using current `family`/`other` kinds, not new agent capabilities or permission grants. SMS uses the canonical system roster provisioning service, never an ordinary named-circle substitute.
  - The existing Circles tab owns list fetching and realtime reconciliation; it relays session-scoped summaries to the introduction. Trusted is provisioned as an empty, manually curated default Circle: accepting a connection never adds anyone to it. Owners add existing connections through the same Circle member flow used by named Circles. Owned starter matches show Open circle; renamed/custom circles remain in the full list. New users can create an empty circle or find people, send a request, and add them after acceptance. This is the same shared web/Capacitor view; navigation and consent review are unchanged.
  - Custom creation stays in one two-step layer: Next saves name/type once, then the shared SMS contact rows select existing Circle-eligible connections. Add people completes the member add; Add people later opens the saved owner-only Circle without `circleSetup=1`. Back retains the saved Circle and selection; changing name/type updates it rather than creating another. New named starters still open Circle detail with `circleSetup=1`, selecting Members and the inline add-people flow. Setup offers Open chat only after the refreshed server roster includes another member; sharing an invite code alone does not complete it. Opening chat consumes the setup marker with replace. Reopening an owner-only named circle defaults to Members while retaining access to existing chat history. Explicit `circleChat=1` entry remains on Chat after its transient marker is consumed. System circles keep their existing member flow.
  - The mobile introduction uses a compact radial layout and inline Create action. Browser contracts cover 375×812, 390×844, and 430×932 viewports with top safe-area and bottom-chrome allowances; very short viewports and enlarged text retain the shell's normal scrolling instead of clipping content. Entry motion uses the shared `motion-step-enter` treatment with staggered category reveals and respects reduced motion.
  - `?reviewPerson=<exact-person-id>` opens Connect's existing scope review after an authenticated directory-bounded lookup. Loading the route sends nothing. Incoming requests open their exact Consent Center review; outgoing requests remain pending. A Location prerequisite retains its original person and task until the owner returns with Continue and current Location eligibility is checked again. Closing the review consumes this query so the same target can be reopened.
- `/one/connect/settings`
- `/one/consent`
- `/one/feed`
- `/one/setup`
- `/one/setup/finance`
- `/one/setup/finance/import`
- `/one/setup/kai`
- `/one/setup/calendar`
- `/one/setup/[capability]`
- `/one/calendar`
- `/one/files` — encrypted BYOC Files; direct admitted pod transport, initially web-only
- `/one/tasks` hosts the existing encrypted owner items, Calendar, owner-confirmed Gmail follow-ups and pending work from the Feed publishers. `/one/todos` redirects here on web and native. Both the Tasks workspace and the profile preview use the same manual item editor and encrypted task writer. Calendar remains the event source of truth and Gmail message identifiers stay outside saved tasks. Completing or dismissing a task only updates the owner's list.
  One profile's To-do tab uses the same live-task projection and encrypted completion state. Partial source failures offer retry instead of an empty success; reads and mutation settlements are fenced to the current owner and vault session.
  Coverage follows the nine visible One capabilities: Messages, Finance, Wallet, Location, Advisor, Mail, Calendar, Memory and Consent. Read-only metadata inventories augment existing Feed task projections; unavailable or capped sources remain explicitly incomplete. Opt-in One suggestions process at most 100 loaded summaries, remain ephemeral, and enter encrypted `one_todos` only through Add task. The shared-runtime suggestion gene is default-off; private placement refuses shared processing.
- `/one/wallet` (Wallet, formerly Cards; naming map in `docs/architecture/one/wallet.md`)
- `/one/wallet-card` (Wallet Profile management; also composed inside Profile/NWS card details in Wallet, with automatic owner-session provisioning)
- `/one/pkm` hosts the Memory workspace; `/one/pkm/recent` redirects here on web and native.
- `/one/pkm/location` — readable saved places, visits and Location memory details
- `/one/pkm/location/detail?memory=<opaque-selector>` — existing actions for a current Location memory field; Back returns to Location memory
- `/one/gmail`
- `/one/email`
- `/one/kyc`
- `/one/career`
- `/one/referrals` — authenticated referral dashboard; `/one/profile/referrals` redirects here. Account totals and milestone cards come from the referral API, with explicit unavailable states and no sample balances.
  - The standard shared shell provides Back, the top-right profile avatar, Talk to One, and the four-item bottom navigation on web and Capacitor. Invite opens the device share sheet directly, falling back to copying the invite link. Individual and Circle rankings show ten entries per page. How it works opens the existing coins and rules view; Back closes that view before returning to `/one`. Viewing the dashboard never completes setup, qualifies a referral, or awards points.
- `/one/location`
- `/one/location/map`
- `/one/location/check-in`
- `/one/location/check-in/hotel?stay=<opaque_stay_id>` — eligibility-gated and fail-closed until a supported hotel stay provider exists
- `/one/marketplace`
- `/marketplace`
- `/marketplace/ria`
- `/ria/profile`
- `/ria/onboarding`
- `/ria/clients`
- `/ria/picks`
- `/ria/requests`
- `/ria/settings`
- `/one/kai?tab=market` — market overview, news, sectors, and movers. Sector rotation starts with the three highest and three lowest returns for the selected period; All sectors restores the full available list. Tap, Search, and voice use the same period and list-size controls.
- `/one/kai?tab=analysis` — displayed as **Stocks**, with company browsing and the existing analysis workflow; the query value remains `analysis` for compatibility
- `/one/kai/news`
- `/one/kai/import`
- `/one/kai/plaid/oauth/return`
- `/one/kai?tab=portfolio`
- `/one/kai/portfolio/holdings`
- `/one/kai/portfolio/allocation`
- `/one/kai/portfolio/performance`
- `/one/kai/portfolio/sources`
- `/one/kai/analysis`

`/kai/optimize` and `/one/kai/optimize` are one-release compatibility
redirects to the canonical Portfolio tab. They are not product, native,
command, or voice surfaces.

Detail entrypoints that require an identifier use query-backed static routes so Capacitor export stays compatible:

- `/marketplace/ria?riaId=<ria_id>`
- `/ria/workspace?clientId=<investor_user_id>`
- `/one/profile/my-data/domain?key=<domain_key>`
- `/one/profile/access/connection?id=<connection_id>`
- `/one/profile/support/compose?kind=<support_kind>`

Shared invitations keep their existing recipient entrypoints: `/circle/join?code=<code>`
for a Circle and `/one/location/invite/<token>` for Invite to One. Both wait for
auth restoration and show guests the shared three-screen `GuestPreview` before
sign-in, retaining the original invitation as the login redirect. The native
token transport `/circle/join?invite=<token>` uses the same invitation client.
Opening or previewing an invitation does not claim it or grant sharing access.
The hosted token route renders per request, with an inert build probe that
prevents unseen tokens from receiving a static fallback; Capacitor retains a
static fixture and skips the server request boundary.

Legacy `/kai` and `/one/kai/onboarding` remain compatibility redirect surfaces only. They must not be documented as canonical navigation surfaces or reintroduced as primary routes without updating both `routes.ts` and this reference.

`/ria/profile` is the canonical RIA home. `/ria` is a compatibility redirect for
saved links and native intents; it must not become a second RIA workspace. The
RIA shell exposes `Profile`, `Clients`, and `Picks`. `profile_regulatory` is a
legacy telemetry identifier for this screen, not a separate product route.

`/developers`, `/research`, and `/blog` are also compatibility redirects. Their
canonical public-workspace destinations are `/welcome?tab=developers`,
`/welcome?tab=research`, and `/welcome?tab=blog`. Query-backed workspace tabs
are semantic routes: they are individually indexed by the runtime topology
maintenance contract even when Next.js mounts one physical page file.

Canonical `/one/kai?tab=<market|portfolio|analysis>` is the One-owned finance workspace, not a persona shell route. Its shared top-shell back control returns to `/one`; page-level role mismatch guards must not block it just because the active persona is RIA. Generated action contracts remain responsible for enforcing finance action guards, consent, and any required persona settlement. Portfolio overview is the tab scene; its finite detail routes live under `/one/kai/portfolio/*` and intentionally suppress the Finance swipe tabs. Legacy `/kai/*` aliases remain redirect-only.

`/one/kai/news` is a finite Market workspace, not a fourth Finance tab. The Market preview's **All news** control opens it, and its shared top-shell back control returns to Market. Its opaque server cursor addresses one cached market-news snapshot: requesting another page must slice that snapshot rather than initiate another provider fetch.

Legacy `/profile?panel=...&detail=...` URLs remain compatibility inputs only.
They redirect into the canonical `/one/profile/<panel>` family, which is owned
by `hushh-webapp/lib/navigation/profile-routes.ts`.

`/one/calendar` is a first-class One agent workspace. The former
`/one/profile/integrations` address is a compatibility redirect only and must
not be reintroduced as a Connected apps settings surface. Calendar OAuth
returns through `/one/profile/google/oauth/return` and routes back to Calendar.

The connected workspace defaults to Schedule → Today and uses Location's
agent shell, Inter heading and segmented main tabs. Invitations and Insights
are Coming soon. Disconnected onboarding remains unchanged. The standalone
`/calendar/reschedule` recipient page is public, onboarding/analytics exempt,
noindex and web-only, with no persistent signed-in chrome. Its fragment
capability is consumed into memory and scrubbed before requests; it permits
only reviewed alternatives and an email reply, never a booking or event write.


`/one/profile/connectors` is the authenticated connector-management surface.
Its curated OAuth return route is a transient web callback: it consumes only
the opaque, same-tab handoff and redirects to Connector Settings after
completion. Native clients may use an already connected curated connector but
must complete the initial curated OAuth grant on the web until a native callback
contract is added.

The access manager is the One-owned `/one/consent` workspace. Legacy
`/consents` links redirect there while preserving transient query state such as
the selected review tab and request identifier.

## Hierarchical Back verification

The runtime parent authority remains `resolveTopShellBackAction`. Shell Back and iOS edge gestures call `navigateTopShellBack`; Android calls the same owner after overlay and feature handling. Precedence is top overlay, deepest matching feature layer, route parent, then native root minimise. An overlay refusing Escape consumes Back. A same-path query climb uses replace/contextual navigation.

Memory registers card, nested path and category unwind without putting private details or queries in URLs. Wallet closes edit, preview or success before the selected card, then returns to all cards; inactive panes release their layers and busy card mutations consume Back. Location Share/Ask unwind their selection steps before leaving the flow; Share also clears its consent-review flag. SMS Circle retains Settings/SOS origin. Circle-owned tasks retain their Circle parent. Profile keeps a validated origin through detail, panel and root.

A fresh Profile open from the shell or edge gesture starts at the Profile home.
Closing the pane ends that navigation session; reopening does not restore a
previous Hosting, settings panel or detail. Explicit links to a Profile setting
still open their authored destination and retain their Back origin. An already
open pane keeps its current URL during session recovery or vault readmission.

`backVerification` in the existing route layout contract is verification metadata, not a second runtime router. Its cases exercise production parent resolution, canonical targets, query replacements and eventual root reachability. Every physical route needs coverage, every Location action needs cases for Now/People/Links, and new history bypasses fail. Existing entry, redirect and hidden surfaces explicitly describe their shell boundary; this gate does not invent a parent for them.

Before UI edits, follow the [UI contract contributor scaffold](./ui-contract-contributor-guide.md) and run `npm run ui:doctor`. After reviewing changed behavior and updating cases, run `npm run build:ui-contracts` (Back before Search). It runs the shared hierarchy regressions before stamping the source revision. The mandatory UI Contracts job runs `npm run verify:ui-contracts` read-only, including stale-source checks, AST bypass checks, generated mirrors and mutation controls. Required frontend lanes retain Memory integration and native gesture regressions. Both Preflight Gate and CI Status Gate require success, including on documentation-only PRs. Authenticated browser and physical-device certification remains a separate release check.

## Shell and navigation

The standard navigation is four layers and one law, defined once in
`docs/development/quality/app-surface-design-system.md` under *Shell and navigation
ownership*. The part route authors get wrong most often: **the back control is
derived from the breadcrumb**, so a `standard` route with no breadcrumb entry has
no back button and no native edge-back gesture. Declare the breadcrumb, or declare
an `exemptionReason` in the route layout contract.

## Route Contract Cascade

Every added, removed, or renamed app route must update the route contract cascade in one change:

- `hushh-webapp/lib/navigation/routes.ts`, route builders, breadcrumbs, bottom navigation, and signed-in route coverage
- `hushh-webapp/lib/navigation/app-route-layout.contract.json`
- `hushh-webapp/frontend-native-surface-map.generated.json`
- `hushh-webapp/cache-coherence-screen-manifest.generated.json`
- `hushh-webapp/native-route-inventory.json`
- local `.voice-action-contract.json` files and generated voice gateway artifacts when route/action reachability changes
- route docs, cache-coherence docs, One Voice docs, mobile parity docs, and owning Codex skill reads/checks

Preserve query params for transient state such as OAuth callbacks, filters, pagination, `unlock_vault`, `return_to`, redirects, and static-export-sensitive identifiers. Do not use query params as durable panel/detail navigation when a finite nested route exists.

## Visible Route Coverage

`hushh-webapp/lib/navigation/routes.ts` is the declared inventory for the canonical app navigation surface. The mobile parity docs must classify visible routes as:

- native-supported
- intentionally web-only

If a route is added to the navigation contract, the corresponding architecture/mobile docs must be updated in the same change.

Auth-only routes can still be mandatory even when they intentionally bypass the standard shell. Current hidden auth routes include:

- `/login`
- `/register-phone`
- `/logout`

## Phone onboarding admission

`/register-phone` is the phone step for unfinished new-account onboarding after
provider authentication. `PostAuthRouteService` and `PhoneMandateGuard` share
`shouldRequirePhoneMandate`: an existing vault or completed root setup exempts
an established account on every route, including invitation returns. This is
an onboarding decision, not a replacement for backend verified-phone, consent,
or vault authorization on individual operations.

Firebase phone absence alone does not establish an unverified account: backend
phone claims and newer positive identity-cache claims also count. A missing
bootstrap phone claim is resolved through identity refresh; a failed or null
lookup presents retry recovery instead of starting verification. The phone page
checks admission before showing its form, including direct links and refreshes.
Once admitted, token revalidation must preserve the pending OTP; an owner change
must discard it. Incomplete new accounts still resume the phone step.

## Public SEO and answer-engine projection

Route playbooks and public search semantics share stable route and playbook identifiers,
not prose. `hushh-webapp/lib/seo/site.ts` owns the public index allowlist and editorial
title/description/schema projection; a parity test requires each entry to resolve to its
typed route playbook. Sitemap and public `WebPage`/`CollectionPage` JSON-LD are generated
from that allowlist.

Never copy runtime recovery guidance, action aliases, trust-boundary details, journey
state, or private-route playbooks into crawler metadata. Authenticated routes and Login
remain non-indexable. This keeps SEO/AEO aligned with the same route ontology without
turning orchestration prompts into public content or making search markup an execution
authority.

## When To Update Route Governance

Update the route contract docs whenever you:

- add a new Next.js API route under `hushh-webapp/app/api/`
- change a backend router prefix or supported backend path family
- add, remove, or rename a Capacitor plugin method that must exist in TS, iOS, and Android
- intentionally retire an old proxy or plugin surface

## Contract Shape

The practical contract is split across:

- `hushh-webapp/lib/navigation/routes.ts` for app-visible routes
- backend route modules and Next.js proxy handlers for API surfaces
- mobile parity docs for platform-specific expectations and exceptions
- `hushh-webapp/frontend-native-surface-map.generated.json` for the
  route-to-API/native/plugin/voice scaffold used by Codex agents and parity audits
- `contracts/architecture/runtime-topology-index.v1.json` for the generated
  physical-route, semantic-route, compatibility, agent, and database-family
  maintenance projection

Connections-owned runtime configuration is intentionally a non-agent route pair:
`/one/setup/connections` is the setup preface and `/one/connect/settings` is its
management re-entry point. They publish no voice action contract because a
provider-secret mutation must remain a direct, vault-gated UI action.
The setup preface is admitted as a non-capability root-setup navigation route.
An explicit managed/BYOK choice writes a bounded non-secret marker plus the
strict `one_runtime_setup_choice` enum to existing pre-vault state. Its only
values are `hushh_managed_vertex` and `byok_pending_vault`; it cannot contain a
credential, credential reference, vault key, or access token. The root setup
cannot Skip or Finish until that preference is freshly verified. A pending BYOK
choice is applied only after setup, when the person creates or opens their
private vault and saves the encrypted key through the existing settings route.

## Relationship To Other Docs

- [api-contracts.md](./api-contracts.md) describes the API surface itself.
- `hushh-webapp/lib/navigation/routes.ts` is the code-owned navigation source of truth.
- [../mobile/capacitor-parity-audit.md](../mobile/capacitor-parity-audit.md) defines the stricter mobile release gate layered on top of route contracts.


### Shared action/control contract gate (Search tooling)

App-wide Search is archived. Its existing contract tooling remains active for the shared voice action gateway, control coverage, and generated route index. Do not maintain a separate action list. Declare labels, aliases, reachability, execution targets and public query defaults in the owning web voice action contract. RIA Picks declares `source` and `category` defaults; partial route targets compare only the dimensions they change.

Every PR runs **UI Contracts**, independently of changed-path filtering. Both **Preflight Gate** and **CI Status Gate** require combined Back/Search success and reject skips. The read-only gate checks route coverage, source revisions, all generated gateway mirrors and route-index freshness. UI revisions include pages, layouts, templates and their transitive local modules and authored JSON, normalized across Windows/Linux line endings. Generated contracts are excluded from their own source digest. Follow the [contributor scaffold](./ui-contract-contributor-guide.md) before editing.

After reviewing changed screen actions/context, run `cd hushh-webapp && npm run build:search-contracts` and commit authored edits and changed runtime mirrors together. The owner build refreshes ignored local review caches; the tracked commit hook carries source and canonical-receipt fingerprints in compact technical commit trailers. Generated review JSON files and historical run reports are not source. Run `npm run verify:search-contracts` locally; CI never repairs stale files and requires matching reachable commit proof or verified unchanged-base inheritance. See the [contributor scaffold](./ui-contract-contributor-guide.md) for merge, squash and cache handling. A fingerprint proves freshness, not semantic correctness: authors remain responsible for changed interactions. New route coverage, action/control checks, authored Back cases and generated runtime reachability validation remain mandatory.

The gate also validates literal `data-voice-control-id` values against authored action `control_ids`. New controls require action coverage before regeneration succeeds. Existing 28 uncovered controls are explicitly listed as legacy coverage debt in the global command-bar contract. Dynamic or unannotated interactions still require author review; the checker cannot infer their meaning. Suggestion subview priorities live in authored `search.subview_action_boost` metadata rather than a Search source-code map.

### Messages workspace layout

The `/one/messages` workspace hides the shared top profile header and retains
persistent bottom navigation with no route-specific footer styling. Its One
tab stays selected in both People and Circles, matching other One subagents;
the root `/` conversation retains Chat. The inbox
provides a Home link; its Chat title matches the conversation contact title.
Outgoing bubbles use light Apple Blue (`#EAF4FF`), incoming bubbles `#F2F2F7`,
and both use dark text. Apple Blue (`#0071E3`) identifies actions, read states and
voice progress. Inter message text is 16px/22px, bubbles have an 18px radius,
and the flat white transcript has 16px gutters with a centered 820px reading
measure. Date labels and the latest-message control use compact centered tints.
The header provides Back, avatar, name and connection status, an unavailable
voice-call control, and contact Info with message search; no video-call control.
Editing uses a compact dialog with a separate inner message field.
In a selected writable conversation the mic records a bounded voice note,
staging its WAV for explicit sending. Playback uses actual sampled waveform
peaks and releases its lease on backgrounding, navigation or another voice
interaction. File cards retain authenticated download/share actions; legacy
video files remain downloadable without video-message UI. Quoted previews have
a blue accent, at most two lines, and fetch older history before scrolling to
the original without replacing live updates. The message composer projects into
the existing viewport-centered Agent Dock above navigation, using the same
width cap and safe-area insets as other pages. Both panes reserve the full
dock height, while keyboard lift reserves only navigation and outer insets.
Every bubble shows its timestamp beside the existing delivery status. The inbox
keeps the message-shaped dock visible, with typing and sending disabled until a
writable conversation is selected. Its mic opens the existing private-agent
voice entry; an engaged voice or command surface retains the inbox dock. Active
global commands and voice controls remain available and measured. On
mobile, a selected conversation replaces the inbox and Back to chats restores
it. Inbox filtering matches contact names and message previews; an empty inbox
links to the existing Connect entry point. Browser selection restoration uses
the authenticated encrypted-token contract described in
[API Contracts](./api-contracts.md). After validation, the token is kept in
owner-scoped browser history state and the address becomes `/one/messages`.
Refresh and history navigation revalidate the token; invalid selections return
to the inbox. The disconnected notice sits directly above the input in the
shared composer column.
