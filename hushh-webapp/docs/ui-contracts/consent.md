# Consent UI contract

Current reconciliation: fetched `origin/main` at `163ddb96a33e05cae95d3329f396e6373590cce4` on 24 October 2026. The previous Consent presentation change is already on main through PR #8414. The newer main changes concern deployment, managed AI readiness and release recovery; they do not replace the Consent route, decision or payment owners. The follow-up below is a working-tree presentation change on that SHA. Earlier verification numbers below describe the earlier candidate, not automatic acceptance of this follow-up.

Source baseline: `6e6563f32ed2360bdb008cc6daaf82e180b7e598` (fetched `origin/main`, 24 October 2026). Reference supplied for comparison: `dcc4f611e39c80a0001df0ada3f47e85b445421e`. The Consent owners listed below have no source diff between those revisions; the governance tree moved from `.codex` to `.agents` on current main. The presentation branch was rebased onto `origin/main` `689b4c9d35afb8c478a75641b247bd657d013341` and then merged `4f1dd4a4aea16c103a8395b1c04758f9ff9ec30a`, retaining the newer Drive packet, Mail and Calendar presentation work. This ledger was recorded before presentation code changes. It describes mounted source and conditions; browser-computed values and device acceptance require separate evidence.

## Current Access behavior

Profile and Dashboard put **Access** first and show pending requests when the
count is known. The three tabs are **Requests**, **Shared** and **History**.
The stored route keys and legacy deep links remain compatible. Memory sharing
is a separate settings panel, opened from one button beside search; its Back
returns to Access. The primary four navigation tabs stay unchanged.

The page opens on the list. Search, Memory sharing and Refresh sit in the top
bar under the tabs, and no summary card repeats the counts above the rows.

- **Requests** has one **Received | Sent** control above its list. It moves on
  the press, keeps the search, and clears the page and any open request. Sent
  rows never offer a decision.
- **Rows** show the person, the information, the time and one quiet status with
  a small coloured dot. A row that can be stopped shows **Stop sharing** in
  place of a status. Contact details stay on rows that can decide or stop;
  elsewhere they are in the sheet.
- **History** is grouped into Today, This week (from Monday) and Earlier, in the
  reader's own time zone. An entry with no readable time is Earlier.
- **Pagination** sits in normal flow as a grouped card beneath the list rows so
  it never floats over a section card, and clears the floating bottom dock
  through the scroll root's bottom padding.
- **Sheets** carry the exact request ID and every recorded step. A Shared sheet
  lists only the steps of that access. A Shared row that groups several items
  expands first, because each item stays separately revocable.
- **Swiping** works from the whole page body: rows, gutters and the empty space
  below a short list. The page is the only vertical scroller. The section that
  holds the pager stays `relative`, because the pager measures its stops from
  the nearest positioned box.
- A list that failed to load shows the retry note and never an empty message.

Shared rows, groups, individual items, details and History confirm the person
and information before **Stop sharing**. Confirmation begins a five-second
**Undo** window. A group has one Undo action. No revoke is sent during the
window. Undo restores the items. A different signed-in owner cannot execute a
previous decision. After dispatch only confirmed grants leave Shared. Failed
items return for review. Closing the browser before dispatch can leave access
active. Check Shared again after returning.

The dated inventory below describes the earlier baseline.

## Visual Map

| Placement | Visible composition | Presentation owner |
| --- | --- | --- |
| `/one/consent` | Shared Back and Profile shell above Requests, Active, History and Connections | `ConsentCenterPage` and `TopShellTabs` |
| Selected request | Detail content beside or above the active list according to the existing responsive layout | `SettingsDetailPanel` and the selected specialized review |
| Profile, Person, Drive, Mail and Chat | Embedded Consent review within each host's existing navigation | Host component marked `.consent-presentation-surface` |
| Dialog, select and feedback portals | Review and feedback content outside the route subtree | The portalled owner or workspace-scoped Sonner rules |

## Authority and entry

`/one/consent` is the only Consent workspace. `app/one/consent/page.tsx` mounts `ConsentCenterPage` behind the signed-in guard and shows “Loading access manager…” while its Suspense branch loads. `/consents` shows “Opening access manager…” while preserving supported query parameters and replacing the route. `consent-sheet-controller.tsx` translates retained legacy sheet and Profile entry parameters into this route. No Shield inbox or separate modal workspace is mounted in `top-app-bar.tsx`.

The route uses the shared Back, Profile and navigation owners. The active actor is One for missing `actor`, `actor=one` and legacy investor input. Only exact `actor=ria&view=outgoing` admits the supported advisor context. The selected tab is `requests`, `active`, `history` or `connections`; `pending`, `previous` and `relationships` are compatibility aliases. `requestView=sent` selects Sent outside the RIA compatibility route. `requestId` or `selected`, with `bundleId` fallback, selects the detail. `page`, deferred `q`, `notificationAction`, `commerceRequestId` and validated internal `from` have their existing owners. Tab switches clear list/search/detail state while retaining the supported RIA and `from` context; detail close removes its own selection parameters and preserves tab/page/search. See `lib/navigation/top-shell-tabs.ts`, `lib/consent/consent-sheet-route.ts` and `components/consent/consent-center-page.tsx`.

### Pre-edit page/state/action ledger

The table distinguishes a component being mounted from its pane being visible or its information read being enabled. `SwipeViews` keeps all four panes mounted; `visitedSurfaces` gates lazy reads. Source locations are anchors, not evidence that a browser state was exercised.

| Route, host and state | Mounted owner and visible text or template | Control, local transition and authority | Loading, recovery, terminal and dismissal |
| --- | --- | --- | --- |
| `/one/consent`, One or supported RIA | `consent-center-page.tsx:3734`; “Consent Center”, Requests, Active, History, Connections | Shared Back/Profile; `TopShellTabs` changes `tab` through its query/pager owner. No direct API for a tab tap; active-pane reads may follow. | Auth/vault guards remain outside the page; shell Back unwinds top overlay, registered feature layer, selected detail, then `/one` or validated origin. |
| Root toolbar, every tab | `consent-center-page.tsx:3745`; “Search requests”, “Search active access”, “Search history”, “Search connections”; Refresh has aria “Refresh consent entries” and a phone icon-only form. | Search changes deferred `q` and resets page/selection. Refresh calls existing list/graph/summary resource refresh; a shared read is not a call per row. | Loading, retained “Showing saved consent information”, “Consent service is unavailable”, session recovery, and quiet refresh differ. Failure is not empty success; toolbar owns recovery when a generic banner omits Retry. |
| Requests, Received | `consent-center-page.tsx:3843`, `ConsentSurfaceListSection:1882`, `consent-pending-row.tsx:177`; server counterpart, information summary, purpose, duration, price, status. Bundle template: “{first label} and {N} more”. | Received and Sent are one local/query direction control; each row opens its actual detail. Complete, eligible generic incoming rows alone show icon-only “Don’t allow” and “Allow”. | “Loading consent entries”, “No requests need your review.”, dynamic no-match, page footer “Page {page} of {count}”, Previous and Next. Partial bundles have no quick decision. |
| Requests, Sent | Same list owner, `requestView=sent`; document, answer, Drive and other specialized projections stay distinct. | Direction change resets page and selection. Opening uses the specialized review selected by the entry kind. | “Nothing you sent is waiting for a response.” and current error/paging branches. |
| Active | `consent-center-page.tsx:842,3916`; grouped request rows and per-field Shared rows with recipient/system, information, duration and expiry. | Row opens existing detail; eligible owner access exposes exact Stop sharing. Opening itself grants or reads no secret. | “No one currently has active access.”, stale/partial/paging and expired access remain distinct. Paid but unprepared is not active. |
| History | `consent-center-page.tsx:916,1813,3932`; counterpart scope chains, Recent changes, Access timeline and `HandshakeTimeline`. | Row opens lifecycle. History “Stop active access” invokes its exact-scope action directly, distinct from Active detail’s confirmation. | “No history to show.”, real server times, opened audit events, error and paging. |
| Connections | `consent-center-page.tsx:2765,3947`; live connection graph, relationship fields and proposal groups. Selected legacy request lookup is a deep-link supplement. | Row opens detail; offered scopes require deliberate opt-in, requested scopes keep selected defaults. Accept/reject uses the connection service, not generic consent approval. | “Could not check connections”, Retry, “No connections are available yet.” and pagination; request logs never replace the live graph. |
| Selected generic detail | `ConsentEntryDetail:1132` inside `SettingsDetailPanel:4013`; counterpart, information, purpose, requested time, duration, bundle items, preview and lifecycle. | Exact selected request/bundle; “What they’ll see” is local preview only. Selection, duration and model-processing choice change local state, no direct API. | Selected loading, “Unlock vault to review”, “Could not load request”, “Request not found” / View list, “Nothing to review here” / Open History. `closeDetailPanel` clears owned selection and is not itself busy-guarded; deeper owners enforce their own dismissal rules. |
| Pending generic decision | `consent-center-page.tsx:1641–1754`; Allow/Allowing…, Accept/Accepting…, count labels, Don’t allow/Decline, Sure?, Rejecting…/Declining…. | Allow dispatches eligible selected members; unselected bundle members are declined. Optional model-processing checkbox is off by default and bound to the exact review/selection/duration/vault epoch. First detail decline tap arms for 3.5 seconds and sends nothing; second tap commits. | Zero selected disables Allow. Changed context/timeout disarms. Independent member settlement can be partial; no atomic rollback or duplicate settled-item replay. |
| Quick row decision | `consent-pending-row.tsx:131`; icon-only Don’t allow/Allow are siblings of row-open button. | `use-owner-consent-decision.ts` gates vault unlock. Quick decline removes row and starts five-second deferred decision; Undo restores with no API call; expiry, unmount or pagehide flushes once. | Closing unlock cancels the bound waiting action. Failed dispatch restores optimistic row. Toast hover does not extend expiry. |
| Active-detail revocation | `consent-center-page.tsx:1759`, `consent-sharing-revoke-dialog.tsx`; “Stop sharing with {counterpartLabel}?”, Keep sharing, Stop sharing and the paid-access refund/processing-cost warning. | First tap opens AlertDialog, no revoke. “Keep sharing” or Escape dismisses without mutation; Radix prevents outside dismissal and this dialog has no X. Confirm posts exact request/scope/recipient through existing revoke owner. | Optimistic Active removal, failure restoration and focus return. History is retained. |
| Notification ingress | `notification-provider.tsx`, `fcm-service.ts`; notification Allow/Don’t allow links display a banner explaining the decision is still below. | Push wakes/invalidates; opening can acknowledge “opened”. No notification tap grants access. | Historical hydration cannot replay actions; native OS notification UI is external. |
| Memory answer | `AnswerRequestCard` → `AnswerRequestReview` → answer price sheet; “Request scope”, Memory, availability, model permission, Set a price and answer/payment/read states. | Matched available scopes, explicit Gemini permission, recheck and exact request identity gate owner approval. Preparation, requester payment, delivery and read are separate service operations. | Missing/changed coverage, locked, unknown payment, prepared/no-content, retry and expiry remain distinct. |
| Drive question/document | `DriveQueryRequestCard` or `DocumentShareReview` → requester/price/payment/packet and sharing owners. | Query Allow/Deny shares answer/file names; Viewer file access is separate, reviewed, revision/digest-bound confirmation. Removal prepares and confirms exact recorded grants. | Pending/running/answered/expired/error, partial delivery and provider reconciliation. Provider Google UI remains external. |
| Sharing commerce handoff | Valid `commerceRequestId` mounts `ScopeCommerceRequestPanel:3798`; owner prepare, buyer quote/purchase, timeline and end/cancel confirmation. | Owner, vault, terms, quote, price, balance and readiness gates remain in the commerce hooks and service. Cancel/close never proves payment cancellation. | Waiting/checking, unknown acknowledgement, paid/unprepared, active, ended and refund branches stay separate. |
| Profile payments and earnings | `profile-workspace-page.tsx:4307` mounts `PaymentsAndEarnings`, payout/account/activity/receipt stack. It is related Profile ownership, not a fifth Consent tab. | Existing bank setup, redeem and receipts retain their financial service and authenticated hosted return; Payouts does not mount Information access or load its account state. | Sandbox/live, pending/reserved/sent/deposit/refund/reversal, popup-blocked, unavailable/retry and linked-receipt stack remain distinct. |
| Related handoffs and embeds | `consent-center-page.tsx:1779–1812`; Mail reply, Location, Circle invitation, original request and supported RIA client workspace. Person, Chat, Feed, Drive, Mail and Location mount their own review/launcher/inline controls. | Local links use existing normalized destinations and role guards; embedding must not acquire a second route header. A Circle invitation only hands off to Location. | External OS permission, Stripe and Google provider pages are explicitly outside web CSS. Native `/one/consent` uses shared React/WebView and `HushhConsent` transport; a route beacon is not device acceptance. |

### Action and API provenance

`F` = Firebase ID token, `V` = vault-owner token, `K` = memory-only client vault key. Metadata reads neither decrypt nor decide. All paths below are current service paths; the owner method shapes, selected fields and response projections remain authoritative. This table records **direct** calls separately from host reconciliation.

| Visible action or trigger | Owner and exact endpoint family | Inputs/response/effects to preserve |
| --- | --- | --- |
| Summary/list/search/page/refresh | `ConsentCenterService` GET `/api/consent/center/summary` and `/api/consent/center/list`, F; mode `consents`, actor, surface, page, limit `20`, deferred `q`, request view. | Typed owner/counts/entries/`allowed_next_action`, server `has_more`/`total`. Summary/list failures remain independent. Cache and event invalidation reuse the existing resource owner. |
| Connections visit/refresh | `ConnectionsService.listConnectionsPage`, GET `/api/one/connections?page&limit&query?&audience=all`, F. | Live relationship graph; selected compatibility center/handshake lookup stays bounded. |
| Selected pending lookup / opened | `ConsentCenterService` / existing `ApiService`: GET `/api/consent/pending/lookup`, V; POST `/api/consent/pending/opened`, V. | Exact owner/request IDs; opened is an audit event, not a grant. Selection itself is local but can cause these existing reads/effects. |
| Generic Allow | `useConsentActions`/`ApiService` POST `/api/consent/pending/approve`, V; K prepares scoped encrypted export and envelope. | Exact request, selected scopes/members, revision, capped duration and explicit model-processing flag. Result invalidates existing Consent resources/events. |
| Generic Don’t allow | POST `/api/consent/pending/deny`, V. | Detail Sure? second tap or deferred row timer expiry alone dispatches; Undo/cancel/first tap have no direct API. Duplicate taps cannot double-dispatch. |
| Generic Stop sharing | POST `/api/consent/revoke`, V. | Exact scope/request/recipient and account-scoped lockVault handling; confirmed result invalidates access/read resources. Cancel has no direct API. |
| Connection Accept/Decline | POST `/api/one/connections/requests/{id}/accept` or `/reject`, F. | Accept includes selected requested and offered scope handles; reconcile graph and counts without subtracting unrelated Consent pending actions. |
| Location decision | `/api/one/location/requests/{id}/approve` or `/deny`, V; grant/invite-specific revoke. | Owner state reread, manual approval mode, requested/capped duration, capture/encrypt/publish steps. Approval alone is not delivered envelope. |
| Marketplace decision | `/api/one/marketplace/requests/{id}/{approve,deny,revoke}`, V; paid approval uses `/api/scope-commerce/requests/{id}/approve`. | Sealed owner slice versus paid terms/checkout/preparation; paid approval can remain inactive. Session/request fences retire late responses. |
| Answer/Drive/commerce/payout | Existing `AnswerRequestService`, `DriveSharingService`, `ScopeCommerceService` and payout owners retain their own endpoint/auth contracts. | Exact question/selection, revision/digest, price/quote, idempotency and preparation/payment/receipt status must be traced at each mounted child owner before a visual change is certified. |

Navigation, tab, selection, Back, first Sure? tap, Undo, close, preview, Show/Hide, date cells and purely local filters make **no direct API call**. They may trigger the listed lazy reads, acknowledgement, refresh or pending-decline flush through their existing hosts. SSE/FCM only triggers authoritative rereads.

## Presentation baseline and target

Computed values are to be captured in a production-optimized browser after the shipped Plus Jakarta Sans faces load; a CSS declaration alone is not computed evidence. The pre-edit source inventory below is the basis for those measurements. Requested CSS weights `550`/`650` resolve through shipped `600`/`700` assets, respectively. Do not add fonts, zoom or text transforms.

| Role | Source baseline | Target CSS size/line/weight |
| --- | --- | --- |
| Current shell title | Consent `back-navigation-graph.ts:706` suppresses it; body `PageHeader` uses agent title | Beside shared Back, 17/22/600; surrounding navigation 550 |
| Workspace tabs | `TopShellTabs` uses shared 15/20/550 tokens but four-tab `usesCompactLabels` overrides 11/12/14/15 by width | Consent-local complete labels at 15/20/550, with phone fit |
| Sections / secondary groups | Shared Settings tokens plus local document/answer/commerce overrides | 14/22/600 and 12/18/600 |
| Row title / support | Shared Settings slots; document flow can narrow to 13/11 and below | 14/21/550 and 12/18/400 |
| Forms / ordinary inputs | Shared form/Input/Select tokens and local sizes | 15/22/550; input 16/22/400 at ≤620px, 14/22/400 above where appropriate |
| Compact CTA / utility / helper / status | Mixed Morphy/stock Button and raw utility classes | 12/18/550; 13/21/550 (phone utility 12); 13/18/400; 13/18/600 |
| Task/dialog | `SettingsDetailPanel` portal owns dialog/sheet title, description and footer; illustrated flows have separate sizes | 20/28/600, 14/20/400, 13/20/600; full primary action 17/22/650 where authored |
| Toast | Sonner portal outside route ancestry | title 13/20/500, description 12/20/shared weight |

The agent-width shell (`--app-shell-agent`, 880px/55rem), centered column, 16/20/24/28px responsive gutters, 16px local top offset, toolbar min-height 56px, inner list scroller and fixed pager footer are Consent composition owners. Main detail remains phone bottom Sheet with `contentDragDismiss=false` and desktop bounded Task Dialog; illustrated request, Person, Profile, account and receipt hosts retain their own measured bounds. The Connect header, font roles and ordinary command anatomy are references, not permission to replace those containers.

Equivalent quiet commands use one transparent outer wrapper and a single 44px rounded inner pill, 1px border, accent ink/icons, solid card interior and `color-mix(in srgb, var(--app-accent) 32%, var(--app-card-surface-default-solid))` border. Short row actions have 88px/15px inline padding; at ≤620px 78px/11px; at ≤350px 72px/9px. Long, busy and money labels grow or wrap. Approval, destructive, icon-only decisions, selected controls, checkboxes, radios, date cells and links retain their semantic treatments. The status palette and disabled contrast remain token based.

## Coverage and evidence boundaries

| Owner family | Mount / condition | Presentation check | Authority check |
| --- | --- | --- | --- |
| Root + four panes + detail | One and exact RIA context, pending/active/history/connections, selected/invalid/locked/terminal | Source ledger above; computed browser proof pending | Focused Consent center/deeplink/decision tests pending |
| Answer, Drive, document, packet, location, marketplace | Specialized entry and source-specific review mounts | Source ledger above; portalled and embedded browser proof pending | Existing specialized owner tests pending |
| Person, Chat, Feed, Mail and Profile | Embedded review or handoff, including Profile payments/earnings | Source ledger above; host-specific browser proof pending | Existing owner tests pending |
| Native/OS/provider | Shared WebView route; Capacitor decision transport; OS prompts and Stripe/Google pages | Static inventory; physical device/provider proof pending | Static native/transport checks pending |

No browser or device state is claimed exercised by this pre-edit inventory. Dynamic names, field labels, reasons, prices, dates, expiry and errors project server information through the cited owners; they must be checked as templates with synthetic fixtures. Current documentation that describes a Shield inbox or first-five popup is stale and must be reconciled against the mounted `top-app-bar.tsx` source.

Related owners: [Connect](./connect.md), [Profile](./profile.md), [Person Profile](./person-profile.md), [Drive](./drive.md), [Mail](./mail.md), [Location](./location.md), [Finance](./finance.md), [Navigation](./navigation.md).

## Implemented presentation and exact-copy supplement

The pre-edit ledger above remains the source baseline. The implementation keeps the shared shell as the sole route header: `back-navigation-graph.ts` now supplies `One › Consent Center` beside shared Back and retains the existing Profile action. The duplicate body `PageHeader` is removed. `TopShellTabs` still owns Requests, Active, History and Connections, its query values, pager handoff and Arrow/Home/End behavior. The four labels are complete at the requested 15/20/550; the Consent strip alone grows within the existing 56px top-tab band to provide 44px tab targets. Narrow Connections wraps at a word boundary without changing its accessible name. No extra fixed bar, mask or route transition was added.

`data-consent-presentation` marks the root; `.consent-presentation-surface` marks portalled or embedded owners that cannot inherit the route marker. Role attributes mark the intended exception where a stock utility class or Profile rule otherwise wins. `app/globals.css` is bounded to these marks. The requested CSS 550/650 weights resolve through shipped 600/700 Plus Jakarta Sans face files; computed CSS weight and selected loaded face are separate facts. Review disclosure retains 14/20 body size and does not become metadata.

### Exact strings and conditional projections

The following are literal English copies or explicit templates at the current source anchors. Server-provided counterpart names, field labels, purposes, amounts, expiry, reasons and errors occupy the braces. The source remains authoritative for conditional branches and locale-formatted dates. `role=status`/`role=alert` rows retain their live semantics; an aria label is named as such.

| State / host | Exact copy, template or accessibility text | Source owner |
| --- | --- | --- |
| Route entry and redirect | “Loading access manager…”; “Opening access manager…” | `app/one/consent/page.tsx`; `app/consents/page.tsx` |
| Shell and tabs | “Access”, “Requests”, “Shared”, “History” | `lib/navigation/back-navigation-graph.ts`; `lib/navigation/top-shell-tabs.ts` |
| Search and refresh | “Search requests”; “Search active access”; “Search history”; “Search connections”; refresh aria “Refresh consent entries” | `components/consent/consent-center-page.tsx` toolbar |
| List and paging | “Loading consent entries”; “No requests need your review.”; “Nothing you sent is waiting for a response.”; “No one currently has active access.”; “No history to show.”; “No connections are available yet.”; “Page {page} of {count}”; “Previous”; “Next” | `ConsentSurfaceListSection`, root pane projections |
| Recovery and live announcements | “Showing saved consent information”; “Consent service is unavailable”; “Session expired”; “Sign in again”; “Could not check connections”; “Retry”; live “Consent entries are loading.” / “Consent entries are refreshing.” / “Consent entries failed to refresh.” | `consent-center-page.tsx` resource and connection branches |
| Selected title | “Request scope”; “Drive question”; “Document request”; `{resolveCounterpartLabel(entry)}`; “Consent details” | `consent-center-page.tsx` selected `SettingsDetailPanel` |
| Selected description | “Memory”; “A question about Google Drive.”; “Google Drive”; “Connection details”; “Active access”; “{formatStatus(status)} access”; “Request awaiting your decision”; “{formatStatus(status)} request”; “Resolving the selected consent request.”; “Choose a consent entry from the list to review details and next actions.” | same selected owner |
| Notification entry | “Opened from a notification. Review the request below.”; “Allow was selected in the notification. Access changes only when you choose Allow below.”; “Don’t allow was selected in the notification. Nothing changes until you decide below.” | `consent-center-page.tsx` notification branch |
| Invalid or pending selection | “Invalid document request”; “Open this request from the list again.”; “Request status”; “We’re loading the consent request from this link.”; “Loading request”; “Fetching the latest details.” | `consent-center-page.tsx` selected states |
| Locked, error or terminal selection | “Unlock vault to review”; “Unlock your vault to load this request securely.”; “Could not load request”; “Refresh the list and try opening the request again.”; “Request not found”; “View list”; “Nothing to review here”; “This was already handled. History shows what happened.”; “Open History” | same selected states |
| Generic and bundle decision | “Allow” / “Allowing…”; “Accept” / “Accepting…”; “Don’t allow” / “Decline”; “Sure?”; “Rejecting…” / “Declining…”; “Allow {chosen} of {total}”; “Only {labels} will be shared.” | `ConsentEntryDetail`, `ConsentBundleChoice`, `ConsentPendingRequestRow` |
| Model disclosure | “Allow this recipient’s private agent and selected model to use these approved details for the stated purpose, including personal identifiers. This does not allow further sharing.” | `consent-center-page.tsx` optional, initially unchecked |
| Revoke | “Stop sharing with {counterpartLabel}?”; “Keep sharing”; “Stop sharing”; paid refund and processing-cost warning | `consent-sharing-revoke-dialog.tsx` |
| Commerce end | “End this sharing agreement?” / “Cancel before access starts?”; “Keep sharing”; “Confirm end of sharing”; refund/debt disclosure | `scope-commerce-request-panel.tsx` |
| Tariff | “Price for {label}”; “Confirm free sharing terms” / “Confirm sharing price”; “Confirm free” / “Save price”; “Cancel”; price, duration, readiness and error projections | `scope-tariff-editor.tsx` |
| Hosted provider return | “Returning to your payment screen…”; “Return to your original One window. It will check payment status securely. You can close this window.” | `scope-commerce-hosted-return.tsx` |
| Chat pending and receipts | `{requester} wants {labels}`; “Details”; “Don’t allow” → “Sure?”; “Allow”; “Request sent”; “Waiting for your decision”; “Consent approved”; “Mixed outcomes; see each item below”; “Status unavailable” | `specialist-directive-card.tsx`; `agent-structured-experience.tsx` |
| Drive pre-share | “Share Drive files with {personName}”; “Choose the files to share.”; “Files to share with {personName}”; “Select all”; “Find files”; “Share {count} files”; “{personName} gets Viewer access. Google emails new access links. You can remove access anytime.” | `drive-owner-share-card.tsx`; Trusted-circle variant in `drive-circle-share-card.tsx` |
| Mail information requests | “Information requested”; “Draft with One”; “Review”; “Review request”; “Choose the exact private details to include, then review the reply before sending.”; monitoring confirmations and their distinct irreversible effects | `gmail-information-requests-section.tsx` |

Payout copy stays separately mapped in `components/consent/payouts/payout-copy.ts`, `redemption-copy.ts`, `receipts/activity-copy.ts` and `receipts/receipt-sections.tsx`. These source maps preserve **Sent to Stripe**, **Bank payout completed**, **Checking transfer**, **Recovery pending** and **Status updating** as distinct projections; a pending/unknown status is never recast as paid or complete. Receipt dates, masked bank text, signed amounts and running balance are source formatted. The literal and templated text above supplements the source-backed family ledger; it is not a claim that every server string or provider-owned page was browser exercised.

### Action, confirmation and cancellation trace

| Sequence | First action, subsequent effect and no-op boundary | Authority / retirement |
| --- | --- | --- |
| Row decline → Undo | Eligible quick “Don’t allow” removes the row and starts the existing five-second timer. Undo restores it with **no direct API call**. Expiry, unmount or pagehide flushes the exact deny once. | `use-owner-consent-decision.ts`, deferred decline owner; failure restores the optimistic row. |
| Detail decline → Sure? → timeout | First detail tap arms for 3.5 seconds and sends nothing. Second tap commits; changed selection or timeout disarms. | Exact selected request, vault epoch and bundle member identity remain bound. |
| Allow → unlock → cancel | A locked eligible decision opens `OwnerConsentUnlockPrompt`. Closing unlock cancels the waiting decision and sends no approval; successful unlock resumes only the bound action. | Vault key stays client-memory only; export preparation and owner token stay in existing service hooks. |
| Partial bundle Allow | Chosen members approve, unselected members decline independently, with bounded concurrency three. Zero chosen disables Allow; partial failure retains independently settled results. | No invented atomic rollback, generic fallback, or replay of settled members. |
| Share → unknown acknowledgement → retry | Drive/answer/commerce preparation and provider handoff retain exact request/revision/digest/idempotency guards. Unknown outcome triggers authoritative reread before any retry. | A successful local click or hosted return alone is not a confirmed grant/payment. |
| Shared or History → Stop sharing | Keep sharing or Escape cancels. Confirm offers five seconds to Undo. | The existing owner sends the exact revoke after the deadline and rereads access. |
| Hosted payment → return | Opening a secure Stripe session is a separate owner action; close returns to One without claiming cancellation. Authenticated return reconciles payment, preparation and receipt status. | Quote, preview token, idempotency key, live/test state and pending/unknown outcomes retain financial service authority. |
| Tab, selection, Back and local controls | No new direct API for tab, search typing, selection, first confirmation tap, preview, Show/Hide or dismiss. Deferred search and visited-pane changes may trigger existing shared reads; selected request may trigger lookup/opened audit. | Tab change drops list/search/selection but retains supported RIA/from context. Detail close drops only owned selection. Feature layer and overlay Back precede route parent. |

Voice and Search retain their generated owners: `agent_nav` publishes `route.consents`, `consent.request`, `consent.deny`, `consent.revoke` and `consent.cancel_request` under existing guards. Page metadata exposes `actions=[]`; a `data-voice-control-id` is not a voice approval executor.

### Exact service provenance for specialized and financial actions

Service calls retain their existing authenticated owners and no new fetch layer. Drive streaming preparation uses its existing `nativeStreamFetch` path for POST `/api/connectors/google_drive/sharing/requests/{id}/prepare/stream`; other listed service methods use their declared request helpers. `F`, `V` and memory-only `K` retain the meanings above. The following table expands the family row in the pre-edit ledger; caller guards remain decisive.

| Mounted action family | Existing method / HTTP path / auth | Inputs, consumed response and reconciliation |
| --- | --- | --- |
| Answer review and delivery | `AnswerRequestService` uses `/api/one/answer-requests/availability`, `/inbox`, `/answerable`, `/{id}/state`, `/{id}/resolve`, `/{id}/approve`, `/{id}/decline`, `/{id}/cancel`, `/{id}/compose`, `/{id}/deliver`, `/{id}/payment`, `/{id}/payment/checkout`, and `/{id}/answer` through typed methods. F authenticates owner approve/decline, answerable, compose/deliver and requester payment/checkout. V and memory-only K separately gate owner Memory retrieval. | Exact request ID, matched available scopes, explicit Gemini/model permission, price, terms digest, composition receipt and encrypted requester binding. The consumed state distinguishes preparation, payment, delivery, read, expiry and unknown. See `lib/services/answer-request-service.ts` and `answer-request-card.tsx`. |
| Drive request / question / share | `DriveSharingService` routes `/api/connectors/google_drive/sharing` create/status/review/search/prepare/approve/allow/price/decline/cancel/delivery/context/revocation and query methods through typed request helpers; Drive checkout uses its separate F-authenticated payment owner. | Exact person/request/file selection, revision/digest, Viewer confirmation, prepared grant and provider status. A query answer/file-name response is not Viewer access. See `lib/services/drive-sharing-service.ts`. |
| Sharing tariff and review | `ScopeCommerceService.tariff` GET `/api/scope-commerce/tariffs?scope_handle&machine_scope`; `saveTariff` POST `/tariffs`; `scopeRequest` GET `/requests/{id}`; `approveInactive` POST `/requests/{id}/approve`; `quote` POST `/quotes`; `purchase` POST `/purchases`; `purchaseStatus` GET `/purchases/{id}`. F for price/account/quote/buyer actions; exact owner consent and preparation retain V. | Tariff body includes scope handle, machine scope, price cents, base duration seconds, idempotency key. Approval includes duration, idempotency and explicit model-processing flag. Quote includes request/duration/key; confirmed purchase includes quote ID/key. Response verifies request/role, exact scope/handle, quote duration, purchase status and deadline before use. |
| Sharing preparation/end | `ScopeCommerceService.getPurchase` GET `/purchases/{id}/export-context`; `preparePurchase` POST `/purchases/{id}/prepare`; `stagePurchase` POST `/purchases/{id}/stage`; `cancelPurchase` POST `/purchases/{id}/cancel`; `revokePurchase` POST `/purchases/{id}/revoke`, V for owner export/revoke. | Source content/manifest revisions, bound preparation ID, recipient key fingerprint, encrypted envelope and negative-net acknowledgement where required. Read-after-write fences and expected revisions retire stale results. |
| Funding, account and transfers | `ScopeCommerceService.account` GET `/api/scope-commerce/account`, `readiness` GET `/readiness`, `activity` GET `/activity?view&limit=25&cursor?`, `checkout` POST `/funding/checkout`, `onboarding` POST `/onboarding`, `withdrawalPreview` GET `/withdrawals/preview`, `withdraw` POST `/withdrawals`, `refundPreview` POST `/funding/{id}/refund-preview`, `refund` POST `/funding/{id}/refund`, and `managePayoutAccount` POST `/payouts/manage`, F in the commerce account service. | Funds amount/country/preview token and idempotency key stay explicit. Account response carries balance, earnings, seller readiness, funding lots and recent withdrawals; activity carries `items` and `next_cursor`. Hosted URL is validated; return is only a signal to reconcile. |
| Profile payout and receipt | `DocumentPayoutService` GET `/api/one/payouts/hashcoins`, POST `/hashcoins/redeem`, GET `/account`, POST `/account/onboard`, GET `/account/balance`, POST `/account/manage`, GET `/account/earnings`, GET `/account/bank-payouts`; `PayoutActivityService` GET `/api/one/payouts/activity` and `/activity/{itemId}`, V. Answer payout account methods stay separate. | Redeem has amount coins, mode and client request ID; account/onboard/manage returns verified account and hosted link; receipt/running balance comes from typed payout item. Live/test, pending/reserved/sent/deposit/refund/reversal and linked receipts retain separate statuses. |

### Portal, embedded and external ownership

| Owner | Actual rendering identity and mounted condition | Scope / dismissal and exclusion |
| --- | --- | --- |
| Main selected detail | `SettingsDetailPanel` mounts phone Sheet or desktop Task Dialog when selected. | Actual portalled content has `.consent-presentation-surface`; `contentDragDismiss=false`. Selected close uses its existing callback; inner busy owners may consume Back separately. |
| Answer/document price and illustrated request | Price owner mounts adaptive Sheet/Dialog at maximum 520px. `IllustratedRequestDialog` remains a Dialog with bottom-positioned phone CSS. | Portalled content marked; each owner keeps its own cancel/busy guard. A phone bottom position does not turn the illustrated Dialog into a Sheet. |
| Duration, tariff, revoke and account | `SelectContent`, `DialogContent` and `AlertDialogContent` each render in their own portal. | Each actual content node is marked; options and task title/description/footer receive scoped roles. First review tap and final mutation remain distinct. |
| Packet, activity, receipt and In Stripe | `AdaptiveDetailSurface` owns phone Sheet/desktop Dialog with 520px maximum where authored. | Receipt stack keeps captured opener and linked parent. Provider window content is external. |
| Inline calendar | Mobile document date picker is inline; month/year use browser/OS select UI. | It is not a sheet or dialog. Seven day targets remain 44px; browser/OS picker chrome is not styled by web CSS. |
| Chat, Person, Drive, Mail and Feed | Their request/review cards remain inline or host-owned. Subsequent review/unlock portals are marked independently. | No embedded instance receives a second route Back/Profile header. Connection graph and Mail/Location host routing stay with their owners. |
| Legacy and native | `ConsentSheetProvider` redirects compatibility context into `/one/consent`; iOS/Android `HushhConsent` bridge shares the web route and decision transport. | No second workspace, native body or transport was created. A route beacon or static bridge check is not physical device acceptance. |
| External OS/provider | Native permission prompts, notification UI, hosted Stripe and Google pages. | Outside app CSS. Their return and reconciliation paths remain in existing owners. |

### Geometry and verification record

These are **source-derived formulas** unless explicitly marked browser-computed. The browser fixture uses production-compiled Tailwind CSS, loads the shipped 400/600/700 face files and waits for `document.fonts.check` before measuring. It is a synthetic mounted component harness, not an authenticated route or physical device.

| Element | Before source baseline | Implemented / measured result |
| --- | --- | --- |
| Header title | Consent suppresses the shell title and places body `PageHeader` in the page. | Shared breadcrumb now renders “Consent Center” next to Back; target 17/22/600 and parent 550 follow the Connect shell owner. Authenticated full-shell rectangle remains unmeasured. |
| Four top tabs | Shared compact-label branch applies 11/12/14/15px by width; inner segmented bar was 36px high (32px button after padding). | Browser fixture: complete 15/20/550 labels at 320,350,360,390,400,430,768,1440px; button rectangle at least 44px high, no horizontal overflow; 8/8 cases passed. |
| Request row title/support | Shared row slots plus document-specific 13/11px shrink, to 12.5/10px below 360px. | Browser fixture: 14/21/550 title and 12/18/400 support at twelve widths from 320–1440px, light/dark; no row/title/decision overlap. 24/24 cases passed. |
| Quiet row action | Stock button shape and size varied by owner. | Browser fixture: transparent outer, 1px rounded solid-card pseudo pill, 12/18/550, minimum 44px hit area and at least 88px width for the exercised label. CSS sets 78px minimum at ≤620px and 72px at ≤350px; long labels wrap. |
| Profile composition | Profile pane high-specificity slot rules can override generic row variables. | Browser fixture: scoped Consent heading 14/22/600, row title 14/21/550, support 12/18/400 at 390/1440px light/dark; 4/4 passed. |
| Inputs and disclosures | Mixed shared classes; document helper 11px/10px in source. | Scoped form label 15/22/550, helper 13/18/400, disclosure 14/20/400. Browser-computed document request title 20/28/600, helper 13/18/400 and purpose input 16/22 on 320/390px, 14/22 on 768/1440px; shipped Plus Jakarta Sans faces loaded. Marked custom price/Access period inputs and hosted vault inputs use the scoped phone 16px input token. Other specialized computed rectangles remain pending. |
| Shell and detail bounds | Agent shell max 880px; gutters 16/20/24/28px at base/640/1024/1280; local top offset16 once; toolbar minimum56; two-column facts at `sm`, gap24 horizontal/16 vertical. | Layout owners retained. Desktop Task Dialog source width `calc(100% - 32px)`, selected 400/512/720px max, radius24 and safe-area/keyboard maximum height. Phone Sheet/illustrated request keep separate seat formulas. Authenticated root and portalled computed x/y remain pending. |
| Short frame and mobile keyboard | Task body scrolls within max-height; short ≤440px frame becomes scrollable and footer sticky. Illustrated Dialog phone seats above keyboard or acknowledged native overlay. | No structure or seat rule changed. Keyboard-open, text zoom, landscape and device acceptance remain pending. |

### Executed checks and remaining acceptance

| Evidence | Result and boundary |
| --- | --- |
| Chromium mounted fixtures | 80/80: Consent rows, four-tab strip, document request/share/review, and requester cards at 320–1440px, light/dark where exercised. Includes tab fit, 44px targets, chat draft continuity, date-picker bounds, document approval/retry and partial sharing. |
| WebKit mounted fixtures | 50/50: Consent rows and four-tab strip, including the real Wallet/Profile CSS module cascade at 390/1440px light/dark. The composed section heading computes 14/22/600; row title 14/21/550; support 12/18/400; inline receipt action 12/19/550. |
| Behavior and contracts | `npm run typecheck`; Drive/Consent web suite 698/698; Back hierarchy 500/500; cache suite 102/102; `npm run verify:ui-contracts` after Back then Search regeneration; docs verification, cache coherence, design/accent/hierarchy/restraint and render-performance checks passed. |
| Local environment limit | `verify:brand-assets` reports unchanged tracked SVG/asset bytes stale in this Windows checkout. Git's global `core.autocrlf=true` is one possible cause; it was not isolated. No brand asset or generator is part of the Consent diff; authoritative Linux CI remains required. |
| Acceptance still requiring its owner | Authenticated full route and portalled browser navigation, real OS keyboard/text zoom/landscape, physical iOS/Android device, and external Google/Stripe screens were not exercised. No real consent, information request, payment, refund, redemption or payout mutation was made for visual proof. Source and synthetic fixture passes do not establish these device/provider outcomes. |

The selected row fixture checks Tap/Enter/Space, separate icon decisions, partial bundle choice and widened text. Before-edit browser-computed rectangles were not captured, so baseline values above are labelled source rather than presented as measured pixels. The font family measurement proves the shipped face was loaded in the synthetic document; requested CSS 550/650 values are still represented by the shipped 600/700 files.

## Follow-up: explicit roles and composed hosts

The pre-edit inventory now has a [source companion](./consent-source-inventory.md), generated with `node scripts/reports/consent-presentation-inventory.mjs` from the web package. Its fenced JSON quotes existing runtime copy and expressions exactly, including legacy brand spellings, under the repository's source-quotation convention. It enumerates 93 source files, 1,280 text/control element records, 396 **source control candidates**, and 1,183 copy/projection records. IDs identify file, enclosing function, tag and ordinal; records retain the pre-edit role/class, current line, current role/class, exact JSX text or expression, visible attributes, handlers, guards and lexical conditions. Source control candidates are not a count of simultaneously mounted controls: shared wrappers, conditional children and retained exports are explicitly not independent UI authority. `status-bar.tsx` remains unmounted. Notification-provider copy remains ingress/notification infrastructure.

The companion was first captured before these role annotations. It supplements the page/state/action ledger and canonical presenters above; it is **not** a runtime mount census, per-element computed-style report or executable API registry. JSX render expressions and presenter strings remain projections. Early returns, caller gates, host reads, cancellation and late-response retirement must be read with their existing owner. No source-expression extraction establishes a new control. Every new attribute in this follow-up is presentation-only; event handlers, disabled/busy/checked expressions, request bodies, service methods and timing ceremonies retain their existing source.

| Covered source family | Follow-up presentation | Existing authority and local transitions |
| --- | --- | --- |
| Requests, Active, History, Connections and selected detail | Explicit status/fact/action roles, direction labels and task actions; shared row and tab roles remain in place. | Same query/pager owner, lazy reads, exact RIA/from normalization, opened audit, selection cleanup, five-second Undo, 3.5-second Sure?, unlock cancellation and scope-bound revoke. No new route or header. |
| Flat/nested catalogs and information review | Form/field labels, counts, empty/recovery text and existing date/select inputs. | Listing, search, selection and preview stay local; host reads and request confirmation retain their original owners. |
| Answer, document and Drive question reviews | Disclosure, primary/compact action, ordinary recovery and input roles; long labels can wrap within their container. | Exact Gemini permission, request/duration/selection/vault binding, quote/revision/digest, provider review, price validation and preparation/payment separation. |
| Drive package, owner/Circle sharing, packet pages and requester payment | Review headings/facts, price input, pagination/recovery and dynamic action emphasis. | Reviewed originals, exact recipients, selected files, accepted background work, partial/unknown reconciliation and removal authority are unchanged. |
| Commerce request, owner/buyer review, tariff and account | Task/primary actions, negative earnings and cost acknowledgement remain readable; actual portalled confirmation/menu/select owners retain their scopes. | Human purchase, stable operation/quote/preview identity, reserve/prepare/activate separation, refund/debt rules and authenticated hosted return remain in the service hooks. |
| Profile pricing, answer account, earnings, bank, activity and receipts | Standalone pricing/payout roots opt in; price input escapes Profile's dense field lock; facts, receipt values and commands receive explicit roles. | Default-price version conflict, retained draft, independent reads, source-specific account setup, original redeem retry identity, live/test separation, linked receipts and focus return remain unchanged. |
| Chat proposal/requester/shared-information cards | Explicit body/status/fact/disclosure roles and readable model-use/sensitivity text. Loading skeleton matches the new value line height. | Show/Hide remains local; masked values cannot be copied. Access-ended redaction, per-grant decrypt revalidation and exact proposal confirmation are unchanged. |
| Unlock, ingress, related workspaces and native/provider handoffs | Existing marked surfaces inherit the same roles; no additional shell or native renderer was introduced. | Original Profile/Person/Feed/Chat/Drive/Mail/Location hosts, notification recovery, vault ceremony and OS/Stripe/Google ownership remain as documented above. |

### Cascade and measured corrections

Consent role selectors account for the composed Profile host while still requiring a Consent marker. Profile's dense input/placeholder rule excludes only explicitly marked `data-consent-input` controls. Other Profile fields keep their existing scale. Actual task footers use `data-task-region="footer"`; they now join the Dialog/Sheet/Drawer/AlertDialog footer selectors, so task actions win over the full-primary role. No primitive, ripple, ref, `asChild`, link target or button handler was replaced.

| Element / evidence | Before or reproduced defect | Final target / verified behavior |
| --- | --- | --- |
| Profile default-price field | Browser-computed 13px even after an input marker, because the Profile lock won. | 16/22/400 at 350 and 620px; 14/22/400 at 621 and 768px, Chromium/WebKit. Resizing retains the same input and the `12.50` draft; it does not save. |
| Illustrated request footer | The old Consent footer selector omitted TaskSurfaceFooter. An intermediate stronger primary role reproduced 17px in the task footer. | Send/Cancel compute 13/20/600 at 320/390/1440px after fonts load; existing guarded submit, busy close and success state remain exercised. |
| Shared-information model disclosure and values | Disclosure authored at 11px; value line authored at 24px. | Disclosure computes 14/20/400 and value 14/21/400 in Chat/Profile fixtures. Skeleton value reserve changes from 24px to 21px; loading/final row difference remains ≤2px. |
| Long encrypted-preparation action | The 320px synthetic cost review overflowed its padded container even though the button stayed within the viewport. | Primary action computes 17/22/650, max-width 100%, minimum height 44px and wrapping. Cost/debt acknowledgement stays visible and initially unchecked; the exact bound acknowledgement is required. Verified at 320/430/768px in both engines. |
| Ordinary commands | Some recovery, paging and edit-price commands retained unrelated button styles. | Existing commands opt into the quiet pill where equivalent. Decisions, destructive warnings, selected controls, icon decisions, dates and links retain their anatomy. |

Font checks use optimized Tailwind CSS and wait for the shipped Plus Jakarta Sans faces. Requested 550/650 still resolve to shipped 600/700 assets; these are separate from the requested CSS weights. No font assets, browser zoom, transform scale or provider UI was changed.

### Follow-up verification and remaining evidence

The final browser run passes **178/178** cases across Chromium and WebKit. The focused consent/answer/document/commerce/payout/export suite passes **585/585**; the generated Back build's owning hierarchy suite passes **500/500**; cache tests pass **102/102**. Final typecheck, UI-contract verification (Back/Search coverage and freshness, surface map, gateway, Siri, route orchestration and validator regressions), design-system rules, accent, hierarchy, restraint, render-performance, documentation and cache-coherence checks pass. The aggregate design-system command still stops at the pre-existing brand-asset byte check in this Windows checkout; no brand assets were changed.

Back then Search generation used the bundled Python through `HUSHH_CAPABILITY_GRAPH_PYTHON` after the host's missing `python3` interrupted capability generation. Its raw-byte capability hashes differed on unchanged CRLF sources: the evolution ledger's LF hash matches main's `25a7bb6a…`, while its CRLF hash is `10166375…`; the compiler's LF hash matches main's `c5858ad6…`, while its CRLF hash is `b1a174ca…`. The accepted main capability graph mirrors and Location workflow catalog were restored, with no resulting diff, to avoid unrelated routing/authority revisions from line endings. No generator policy or gate was weakened. Back/Search review receipts were regenerated in order and final UI verification passed. The isolated LF publication checks below resolve these artifact-byte checks without changing application sources or generated authority.

An AST comparison against main also confirms **902 unchanged event, guard, value, ref, key and link attributes across 51 production component files**. This is preservation evidence, not behavioral proof by itself.

Browser evidence remains synthetic and scoped. Phone-safe font size does not prove physical iOS focus-zoom behavior. The tests check optimized font/geometry, tab fit and keyboard selection, date/request review, long disclosures/actions, masking, copy gates, partial sharing and draft continuity. The date-clarification screenshot uses Playwright's owned output directory instead of the Unix-only `/tmp` path. Fixtures contain no real consent, information request, checkout, refund, redemption or payout operation.

Still pending: an authenticated full-shell and full-route journey, a runtime census with computed x/y and focus/scroll outcomes for every inventory record, the complete landscape/text-zoom/OS-keyboard matrix, physical iOS/Android renderer acceptance, and real hosted-provider return acceptance. The source companion and passing fixtures must not be presented as pixel-perfect completeness or as proof that every conditional payment, receipt, vault or native branch was mounted. Profile/Person/Drive/Mail/Location/Wallet/Messages and commerce keep their canonical contracts and authority.

### Publication preflight

The existing branch was rebased onto fetched main `7b499ae4e38afbd31908ca0f86a5e1fa18cd5f8c`. Its three newer commits change the managed Azure/One search runtime and do not overlap the Consent presentation files. In an isolated checkout with the repository's tracked LF endings, the complete `verify:design-system` command passes, including canonical brand assets, typing poses and HD/Rive exports. CapabilityGraphV1 and the Location workflow catalog both pass their canonical `--check` commands with no generated diff. Typecheck, lint, UI contracts, DCO and the actual gitleaks history scan also pass.

The required local `scripts/ci/orchestrate.sh core` invocation was attempted and stops in `test_secret_scan_ranges.py`: Windows Python cannot execute the regression fixture's absolute Linux `/bin/bash` path. This is an environment limitation, not a successful full core run. The existing production alert reader reports unavailable secret-scanning inventory under the local account; the protected GitHub security worker remains the authority. No skip flags, permission changes, pipeline edits or validation bypasses were introduced. Full hosted Linux PR checks remain required before merge; the device/provider acceptance limits above remain separate.

The architecture audit initially found growth in the existing oversized document-review layout spec. The cohesive question, default-price and cost-disclosure cases now register through `e2e/fixtures/consent-presentation-cases.ts`, using the same built production fixture and assertions. All 20 moved cases pass again across Chromium/WebKit; typecheck and focused lint pass. The architecture ratchet reports zero new or worsened findings, without a baseline change.
