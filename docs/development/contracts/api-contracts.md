# API Contracts

[Architecture](../../architecture/README.md)

## Visual Map

Which credential plane authorizes which FastAPI route family, and how first-party
clients reach them through the Next.js proxy layer.

```mermaid
flowchart TB
  subgraph creds["Credential planes"]
    fb["Firebase ID Token<br/>bootstrap, account/financial operations and pilot metadata"]
    vo["VAULT_OWNER Token, 24h<br/>POST /api/consent/vault-owner-token"]
    devtok["Developer Token<br/>Authorization Bearer"]
    hct["Consent Token HCT<br/>app-bound scoped grant"]
    maint["Cloud Scheduler / Pub/Sub OIDC<br/>(scheduler_identity.py)"]
    anon["No auth<br/>public reads"]
  end

  subgraph client["First-party client transport"]
    svc["hushh-webapp/lib/services<br/>snake_case to camelCase"]
    proxy["hushh-webapp/app/api route handlers<br/>proxy to BACKEND_URL"]
  end

  subgraph api["FastAPI route families in consent-protocol/api/routes"]
    pub["health.py, investors.py,<br/>tickers.py, agents.py"]
    con["consent.py and sse.py<br/>/api/consent"]
    pkm["pkm.py and pkm_routes_shared.py<br/>/api/pkm"]
    vault["db_proxy.py<br/>/db/vault wrappers"]
    kai["kai/ package<br/>chat, analyze, portfolio, plaid, agent chat"]
    one["one/ package<br/>pod_agent_chat.py, location, a2a, voice, feed"]
    fabric["pwm.py and fabric.py<br/>/api/pwm and /api/fabric"]
    ria["ria.py and account.py<br/>/api/ria and /api/account"]
    dev["developer.py<br/>/api/v1 and /api/developer"]
    commerce["scope_commerce.py<br/>/api/scope-commerce"]
  end

  fb --> vo
  fb --> dev
  fb --> commerce
  anon --> pub
  vo --> svc
  svc --> proxy
  proxy --> con
  proxy --> pkm
  proxy --> vault
  proxy --> kai
  proxy --> one
  proxy --> fabric
  proxy --> ria
  proxy --> commerce
  devtok --> dev
  devtok --> fabric
  con --> hct
  hct --> dev
  maint --> one
```

---

## Modular API Contract Modules

This overview page holds the core token hierarchy, Kai Market Insights v2 additive payload markers, standard response envelopes, and endpoint authoring rules. Domain-specific route tables and deep feature contracts are split into focused sibling modules in this directory:

| Module | Scope |
| --- | --- |
| [API Route Catalog](api-route-catalog.md) | Complete route categories across public, owner, consent, PKM, Wallet, One, Kai, and internal endpoints. |
| [Personal Mail, Drive & External Developer API](api-connectors-and-external.md) | Personal Mail/Drive connector lifecycles, owner-local calendar/email tasks, External Developer API, and HushhTech client contracts. |
| [One Feature & Sharing API Contracts](api-one-capabilities.md) | Connections discovery, finance sharing, private memory preparation, Puppy cancellation, phone retention, Circle Wars, and pod processing consent. |
| [Referrals & PLG Evidence Contracts](api-referrals-and-plg.md) | Referral dashboard reads and One PLG pilot task evidence contracts. |

## Token Hierarchy

### Independent web email login

`/api/auth/email/*` uses browser-bound public authentication challenges, separately
from vault/consent access. Thin Next proxies preserve the same paths and no-store
responses for `capabilities`, `request`, `verify`, and `enroll` (backend `email_auth.py`
also accepts `/resend` as an alias for `/request` with a fresh `request_key`).
See [Independent Email Authentication](../../architecture/identity/independent-email-auth.md).

| Endpoint | Request and result |
| --- | --- |
| `GET /api/auth/email/capabilities` | Runtime availability; no credentials or private policy evidence. |
| `POST /api/auth/email/request` | `email`, memory-held `browser_binding`, idempotent `request_key`; current domain approval creates an opaque challenge and encrypted outbox. |
| `POST /api/auth/email/resend` | Backend alias for `/request` with a new `request_key` after cooldown; web clients call `POST /api/auth/email/request` directly; aggregate budgets remain. |
| `POST /api/auth/email/verify` | `challenge_id`, six-digit `code`, `browser_binding`; atomic proof returns a Firebase custom token for the same verified primary-email UID (or enrollment ticket when account creation review is required). |
| `POST /api/auth/email/enroll` | `challenge_id`, `browser_binding`, `enrollment_ticket`, `accepted_review_digest`, `confirmed: true`; completes explicit first-time independent email enrollment. |

Pending domain review returns `202` with no sendable challenge, a denied domain `403`,
rate limits `429` and unavailable dependencies `503`. No response before mailbox proof
reveals account existence. Validation errors never echo input secrets. Successful
login grants identity only; the vault and scoped consent retain their own gates.

All information access is gated by consent tokens. Firebase auth is only used to bootstrap the initial VAULT_OWNER token.

Founder-language note:

- `Capability Tokens` are the architecture headline
- this file keeps the runtime labels `VAULT_OWNER`, `consent-token`, and `developer token` because readers need the exact wire contract
- `PCHP` maps here to the `/api/v1/request-consent`, `/api/v1/consent-status`, and `/api/v1/scoped-export` flow

```
Firebase Sign-In
      │
      ▼
POST /api/consent/vault-owner-token  (Firebase Bearer)
      │
      ▼
  VAULT_OWNER Token (24h)
      │
      ├── All vault/data operations
      ├── Agent operations
      └── Can delegate scoped tokens to MCP agents (7d)
```

| Token Type         | Purpose                            | Duration | Auth Format                                    |
| ------------------ | ---------------------------------- | -------- | ---------------------------------------------- |
| Firebase ID Token  | Identity verification only         | 1 hour   | `Bearer <firebase-id-token>`                   |
| VAULT_OWNER Token  | Consent + identity for all information    | 24 hours | `Bearer <vault-owner-token>`                   |
| Agent Scoped Token | Delegated MCP agent access         | 7 days   | `Bearer <consent-token>`                       |
| Developer Token    | External API and remote MCP access | N/A      | `Authorization: Bearer <developer-token>` only |

---

### Hosting management and update compatibility

Completed owners entering cloud setup directly receive a same-route Hosting
return target. Explicit invitation/setup origins are preserved; unfinished
onboarding still uses the setup hub. Finish appears only after verified hosting
and AI readiness. The changed `setup.finish_cloud` meaning retires its exact
previous capability revision; a stale action resumes through a fresh assessment.

Personal-agent status may include `updateBlockedReason`: `UPDATE_IN_PROGRESS`,
`RELEASE_UNVERIFIED`, `INSTALLED_RELEASE_UNVERIFIED`, or
`PREDECESSOR_NOT_QUALIFIED`. This explains an existing installation refusal; it
does not grant upgrade authority. A verified private AI check displays its actual
model/deployment. The hub's Shared model catalog is not an Azure pod catalog.

### Owner cloud removal and inspection

- `GET /api/one/personal-agent/removal`: Firebase-owner, no-store discovery.
  Returns `{available, provider}` only for the installed schema and recorded
  GCP/Azure home, including qualified interrupted Azure setup. No provider calls,
  reservations or mutations; missing/old schema does not offer the control.
- `POST /api/one/personal-agent/removal`: current vault-owner authority. Strict
  phases `inspect`, `status`, `approve`, `execute`, `finalize`; exact operation and
  plan digest plus explicit contents/retention confirmation are required for
  destructive work. Uses the existing erasure executor; never calls full account
  deletion. Successful finalization returns `{status:"cloud_removed",
  operationId, accountRetained:true, hostingMode:"unplaced"}` only for that exact
  released identity. A stale replacement, uncertain outcome or changed approval
  returns a bounded 409 and retains recovery custody.
  Historical recovery status may include `nextEligibleAt`, a UTC recheck hint
  derived from complete native retention observations bound to the recorded
  resource identities. It never establishes absence, approval or completion.
  The interface retains verified progress and defers repeat approval while that
  wait is active. Historical operator recovery retains its separate executor
  qualification; status and refresh do not start or replay provider work.
- `GET /api/one/personal-agent/hosting/inspection`: Firebase-owner, read-only
  control-plane observation of the recorded service and historical receipt
  coverage. Returns `connected`, `starting`, `absent`, `ownership_unverified`,
  `cleanup_pending` or `unverified`, plus bounded previous-home metadata. A denied
  read is never absence. This neither wakes nor repairs/deletes the pod.

These routes use the existing One proxy and exact owner authority. Inspection and
removal remain available when new provisioning is disabled. GCP destructive work
still requires the independent substrate-teardown control before reservation or
provider effects. Cloud removal requires the installed lifecycle schema; native
execution and broad orphan scanning are not qualified. See the [deletion runbook](../../operations/identity/account-deletion-rollout.md#remove-cloud-while-keeping-the-account).

## Kai Market Insights v2 Payload (Additive)

`GET /api/kai/market/insights/{user_id}` returns additive sections for `/kai`:

- `layout_version`
- `hero`
- `watchlist`
- `movers`
- `sector_rotation`
- `news_tape`
- `signals`
- `meta.symbol_quality`
- `meta.filtered_symbols`
- `meta.provider_status`

Backward-compatible sections remain present while migration is active:

- `market_overview`
- `spotlights`
- `themes`

The Market benchmark strip uses index levels: S&P 500 (`^GSPC`), NASDAQ
Composite (`^IXIC`), Dow Jones (`^DJI`) and Russell 2000 (`^RUT`). Volatility
uses `^VIX`. These symbols use the public Yahoo chart adapter; an unavailable
index never falls through to Finnhub/FMP equity plans or affects their cooldowns.

Each benchmark row includes `symbol`, `as_of` (provider quote time, nullable),
`retrieved_at`, `is_delayed`, optional `quote_delay_minutes`, and `market_state`
(`open`, `closed`, or null). Retrieval time does not imply a live quote.
`delta_pct` stays null when the previous close is missing. Unknown delay stays
null; a delay flag may also reflect a quote over ten minutes old during its
reported regular session. Closed sessions are labeled separately. Index
sparklines use the same response's observed intraday closes; missing history
remains unavailable. Cached levels retain their original quote time and are
labeled as cached. Server home v5, macro v2 and client market-home v5 cache
names exclude earlier ETF snapshots. Web and native use the same response
contract through `ApiService`.

### Market company facts and sector periods

Stock browsing now lives in Finance's **Stocks** tab (`/one/kai?tab=analysis`),
alongside the existing research preview and saved analysis. Market keeps indices,
news, sectors, and movers. Both tabs share one resource/source-selection owner;
the stock list is absent from active debates and saved-result drill-ins.
Public browsing and company facts remain available while Vault is locked;
saved analysis and starting a debate retain their existing unlock requirements.
Stock facts load separately through
`GET /api/kai/market/company-facts/{user_id}?symbols=AAPL,MSFT`. Firebase
authentication must match the path owner. At most eight validated symbols are
accepted per request, with four provider calls in flight; the existing
`ApiService` splits visible stock pages into bounded batches on web/native.
Opening a Market mover requests facts for the selected stock. For an Indian
mover, pass its display ticker and `market=IN`, for example
`?symbols=SBILIFE,ETERNAL&market=IN`. Unqualified tickers default to US
listings. Existing callers that supply a qualified ticker without a market
keep that listing. The server resolves the NSE provider symbol and returns
facts keyed by the display ticker. Each result identifies the listing and
the observed `currency` of its market cap. A missing ratio can coexist with
a reported market cap, financial period or company profile.
When the provider returns quote fields alone, the API serves the last complete
profile within its retention window with its original retrieval time. On a
cold read, it returns the observed fields with `partial: true` and makes a new
provider read eligible after ten minutes.
Public company facts use a separate six-hour fresh/24-hour stale cache, so a
price-only quote cache cannot suppress market cap, P/E (TTM), P/B, total
debt/equity, or the provider company description. Unknown ratios are null.
Debt/equity is a multiple (Yahoo's reported percentage divided by 100).
Provider retrieval time and financial period end remain separate.

Stock detail reads `GET /api/kai/market/history/{user_id}?symbol=AAPL`
through the existing Kai catch-all proxy and platform-aware `ApiService`.
Firebase authentication must match the path owner before any cache/provider
work. The default US market admits recognized master listings. When the master
lacks exchange metadata, a bounded US symbol or A/B share class requires an
exact USD equity on a supported US exchange in the historical provider response.
A verified rejection returns 422. Missing provider evidence or a timeout yields
`provider_unavailable` and can be retried. A cold verification that exceeds the
owner's request budget returns 429. India uses `market=IN` and the NSE roster.

The response contains `symbol`, `currency` (USD or INR), `interval: "1d"`,
up to 32 `points: [{t, p}]` (Unix seconds and observed closes), `source`,
`retrieved_at`, `stale`, `cached`, `unavailable`, and `unavailable_reason`.
Two distinct observations are required for a chart. With a single observed
close the API returns that point with its provenance and
`unavailable_reason: "insufficient_observations"`. A provider failure returns
a previously valid cached chart when available.

`history_basis: "current_listing"` identifies a series bounded by a verified
listing transition. `listing_start_date` and `listing_start_source` give its
effective date and public source. Otherwise the basis is `provider_continuity`,
which may include predecessor trading, and the two listing fields are null.
On-demand daily backfills may run while the exchange is closed. US caches share
concurrent reads, fence verified listings and transition dates, and follow the
exchange calendar for freshness without initiating spot-price polling.

Sector rows now include `change_1w_pct`, `period_start_1d`, `period_start_1w`,
`period_end` and `basis`. Both periods use observed sector ETF closes; one
week spans five trading-session returns. Missing weekly observations stay
unavailable. Daily fallback feeds do not acquire a synthetic weekly value.
`sectors:v2:us` excludes prior daily-only snapshots. News rows preserve an
optional HTTPS `image_url`; unavailable or broken images use a neutral cover.

Market news preserves NewsAPI article images. When Finnhub supplies a Yahoo
publisher logo, fixed-host Yahoo search and RSS metadata enrich exact matching
article URLs, UUIDs, or Finnhub publisher-URL digests. Headlines, source, ordering
and story links stay unchanged; no title matching or article HTML scraping is
used. `image_url` carries the original photo and optional `image_thumbnail_url`
carries its smaller provider resolution for compact mobile rows. Unmatched
articles keep an empty image rather than a channel logo. Home/news/feed v5
cache names exclude earlier image-less snapshots.

### Kai Market News Feed (Cursor Snapshot)

`GET /api/kai/market/news/baseline/{user_id}` serves the authenticated public baseline feed. `GET /api/kai/market/news/{user_id}` serves a vault-owner-scoped feed for up to three validated symbols. Both return the same bounded envelope:

- `items`: normalized provider headlines only (`symbol`, `title`, optional `summary`, `url`, `published_at`, `source_name`, `provider`)
- `next_cursor` and `has_more`: opaque cursor pagination over one server-side snapshot
- `snapshot_id`: must match the snapshot encoded in `next_cursor`; a changed snapshot returns `409`, so a client restarts at page one instead of mixing editions
- `cache`: bounded cache tier/age/hit metadata and `stale`
- `provider_status`: provider health metadata only

The server resolves at most three symbols with bounded fanout, caches the normalized bundle for ten minutes fresh and thirty minutes stale, and slices later pages from that cached bundle. Paging must not trigger a second provider fanout. Provider resolution is strict priority fallback (Finnhub, then PMP/FMP, NewsAPI, Google News RSS); PMP/FMP news calls share the FMP request budget and honor provider cooldowns.

### Ticker Enrichment Fields (`/api/tickers/search`, `/api/tickers/all`)

Each ticker row can include:

- `sic_code`
- `sic_description`
- `sector_primary`
- `industry_primary`
- `sector_tags`
- `metadata_confidence`
- `tradable`

### Analyze Stream Terminal Decision Metadata

Terminal `decision` events from `/api/kai/analyze/stream` include:

- `short_recommendation`
- `analysis_degraded`
- `degraded_agents`
- `company_strength_score` (0-10 deterministic score)
- `market_trend_label`
- `market_trend_score` (0-10 deterministic score)
- `fair_value_label`
- `fair_value_score` (0-10 deterministic score)
- `fair_value_gap_pct`
- `analysis_updated_at` (UTC ISO-8601)
- `stream_id`
- `llm_calls_count`
- `provider_calls_count`
- `retry_counts`
- `analysis_mode`

These fields are additive to the canonical decision payload and mirrored in `raw_card` where applicable.

### Active portfolio reads in Chat

An unlocked owner session can answer from the active saved statement or linked
portfolio through the existing device-side portfolio read. Updated clients
advertise expanded reads and receive up to 64 holdings plus counts for the
whole saved portfolio. The counts distinguish investment rows, grouped
positions, and distinct tickers when every position has a known ticker.
Clients without the expanded contract keep the 40-row response. Detailed
holdings are used for the authorized turn and omitted from durable receipts.

Dev native Finance capability version 2 accepts `portfolioContext: true` on
a fresh, keyed `finance-dev` turn. An admitted portfolio tool call emits a
`portfolio_context` SSE event carrying only the closed query and a short-lived
request ID. The browser resolves the current vault selection and posts the
result to `/api/one/pod/agent-chat/portfolio-context` using the same pod session
and chat key. The return binds the owner, trusted app, thread, run, and query.
It accepts one result within the live turn and limits submissions to 64 KiB.
For allocation, native Sandbox runtimes can include `allocationValues: true`
in the event. The browser then returns each saved bucket value and the same
portfolio total used by the Allocation card. The runtime verifies currency,
positive values, and consistency with the supplied percentages. Clients that
do not negotiate this field continue to return only bucket names and percentages.
The private answer is available live. Reopening Chat restores a receipt and
the next question can read the current active portfolio through a fresh tool call.

### Saved receipt reads in private Chat

Saved Mail receipts are sealed on the owner's device, so the private agent asks
that device. An agent that supports this advertises `nativeReceiptReadVersion: 1`
in its Chat capabilities. The app then sends `receiptContext: true` on a fresh
turn, and never sends it to an older agent, which would refuse the field.

Each receipt function call emits a `receipt_context` SSE event with the function
name, its closed request and a short-lived request ID. A turn can ask for at most
four reads. The app reads its own receipts, syncing once first if none are saved,
and posts the result to `/api/one/pod/agent-chat/receipt-context`. The return binds
the owner, trusted app, chat key, thread, run and request. It accepts one result of
at most 64 KiB within 60 seconds. A missing or invalid result becomes the closed
"could not be read" answer. The values reach one model step with every tool off,
and are never written to chat history.

### Account identity in typed private chat

The pod advertises `nativeAccountReadVersion: 1` independently of saved receipts.
Only fresh turns with `accountContext: true` may offer `read_account_context`.
The private device channel above carries the existing closed identity request
and one masked, validated result. The app verifies the current owner and session
before and after reading. A missing account response means unavailable. No
profile values enter the initial prompt, saved memory or directory search.
Only the requesting device receives the handoff and subsequent answer. Other
observers receive the terminal event. Older clients and pods leave the capability disabled.

### Portfolio Import Stream Terminal Diagnostics (V2)

Terminal payload from `POST /api/kai/portfolio/import/stream` now includes:

- `portfolio_data_v2` (canonical app-consumed portfolio payload)
- `raw_extract_v2` (raw single-pass LLM extraction snapshot)
- `analytics_v2` (materialized dashboard/debate/optimize metrics)
- `quality_report_v2` (deterministic quality report and gate output)
- `timings_ms` (phase timings, includes `total_ms`)
- `token_counts` (phase -> `{chunks, thoughts}`; import thoughts are suppressed for investor-facing output)
- `coverage_metrics` (positions availability coverage checks)
- `quality_gate`:
  - `passed`
  - `holdings_count`
  - `placeholder_symbol_count`
  - `account_header_row_count`
  - `core_keys_present`
  - `rows_with_symbol_pct`
  - `rows_with_market_value_pct`

If import cannot proceed, terminal events are:

- terminal `error` with `code=IMPORT_JSON_INVALID` (invalid/non-JSON extractor output)
- terminal `error` with `code=IMPORT_SCHEMA_INVALID` (missing required top-level keys)
- terminal `error` or `aborted` with `code=IMPORT_NO_HOLDINGS` (no confirmed holdings available)

No silent success is emitted on terminal failures.

---

## Browser saved-login and history boundaries

Website logins use the existing owner-encrypted `secrets.items` format;
`attr.secrets.items.<sec_id>` grants are exact owner-started item shares, never a
wildcard Secrets read or model-processing grant. New `credentials` domain writes
and old standing password-custody paths are refused. Existing encrypted legacy
snapshots remain owner-readable for explicit unlocked-device import.

| Door | Authority and payload |
| --- | --- |
| `POST /api/one/pod/browser-approval/credential-source` | Signed, current owner-pod metadata check of exact `sec_` item source revisions. No password, seed or login lease passes through the Hub. |
| `POST /api/one/pod/browser/tasks/{task_id}/credentials/use` | Owner control prepares the exact human review; it does not fill or submit. |
| `POST /api/one/pod/browser/tasks/{task_id}/credentials/transient` | Explicit human Allow, current review and task/control-epoch/origin-bound one-use lease. Its ephemeral recipient key belongs to the active Browser worker. |
| `POST /api/one/pod/browser/sessions/forget` | Current owner app with `browser.control`, held custody and current pod/incarnation. Closed body: `sec_id` and 1–16 distinct canonical public HTTPS `origins`. Erases only those exact saved-login sessions without a live task, Browser/model launch, password read or qualification bypass. The receipt separates fencing, durable tombstone and deletion requests; website logout and immediate physical deletion are not claimed. |
| `POST /api/one/pod/agent-chat/browser-activity` | Owner app, `pkm.read`, `browser.observe` and current chat key. Body contains only `conversation_id` and `task_id`. The server reads the actual task outcome and verifies its accepted creation in that conversation before persisting a content-free receipt to the existing encrypted ADK journal. |

`compactActivityReceipts` contains at most eight closed, enum/opaque-ID records,
each at most 256 UTF-8 bytes. History may recover a missed terminal prompt receipt
from the existing encrypted task checkpoint. This is one metadata read during
history restoration, with no Browser launch, live historical controller, idle
polling, model call or GET-triggered write. Receipt metadata grants no execution
or information authority.

## Puppy conversations

The private pod admits the owner app session with the vault chat key. The Puppy
application namespace is separate from Cloud history. Device credentials cannot
read or write conversations.

- `GET /api/one/pod/puppy/conversations` returns the owner's saved Puppy sidebar.
- `GET /api/one/pod/puppy/conversations/{thread}` returns up to 50 messages. Pass the returned `before` cursor for an older page. The thread identifier is a UUID.
- `PATCH` on that item accepts a title. `DELETE` records a logical deletion.
- `POST /api/one/pod/turn/stream` with `runtimeProvider=puppy` and `puppyThreadRevision` uses the pod transcript. Send revision zero for a new thread and omit browser history. A successful terminal event carries the saved `conversation`. Reopen on `PUPPY_THREAD_CHANGED`. Omitting the revision preserves the temporary protocol.

See [Puppy conversation context](../../architecture/modules/puppy.md#conversation-context) for model residency and idle release.

## Private-agent scheduled tasks

`POST /api/one/pod/tasks` accepts `once`, `daily`, `weekly`, and `monthly` in
`repeat`. Weekly schedules may include `weekdays`, a sorted list of distinct
integers from Monday (`0`) to Sunday (`6`). The first run must fall on one of
the selected days in the schedule timezone. Omitting `weekdays` preserves the
weekly cadence anchored at the first run. Monthly schedules use the first run's
local date and skip months that lack that date. Each recurring schedule has an
explicit authorization end time. Recurring schedules skip elapsed runs on resume.
An owner can confirm `skip_next` on a scheduled recurring task via
`POST /api/one/pod/tasks/control`. The new delivery revision fences the skipped
occurrence before the next eligible run is offered.
`run_now` confirms a distinct due-now occurrence while retaining the recurring
schedule's regular due time. It requires at least one minute before the next
regular run. Clients use `run_now_available` and `run_now_pending` to display
the action and the delivery state.

`GET /api/one/pod/tasks` advertises `mail_send_later` when any approved email can wait for
a chosen time. The app prepares the email through `POST /api/one/pod/actions/gmail/proposals`,
then creates a one-time `agent_email.send_followup.v1` task whose `parameters` are only
`{proposal, due, review_hash?}` and whose `request_id` is the proposal id. Scheduling uses up that
approval. The agent checks the mailbox, permission and exact draft again at the chosen time and
sends once, at most an hour late. An unclear outcome ends as `needs_review` with a last run of
`outcome_uncertain` and is never sent again. `mail_send_later_files` says the agent can keep the
email's reviewed files until then: it seals them in the owner's own storage under
`mail/scheduled-files/` when the email is scheduled, and deletes them once it was sent, cancelled or
can no longer go out. An email whose files cannot be read back unchanged is not sent. A tracked
follow-up names its files in `parameters.attachments` as `{id, size, sha256}`.
`SCHEDULE_MAIL_FILES_EXPIRED` and `SCHEDULE_MAIL_FILES_NOT_KEPT` schedule nothing and leave the
approval unused.

`GET /api/one/pod/tasks` advertises `repeat_modes` when scheduling is available.
Its task records include an optional `weekdays` selection and up to
five `recent_runs` per task, newest first, from the sealed schedule journal.
Each history row contains an occurrence identifier, state, and timestamps.
Task terms, grants, and worker credentials remain private to the agent.
Dev Tasks can confirm one-time or recurring `agent_one.execute_task.v1` runs
with `parameters: {goal}` through the same create contract. Repeat choices
follow the advertised modes. Recurring confirmation includes the repeat pattern
and the explicit authorization end time. Model work uses the private agent's
existing permissions and approval gates.
`GET /api/one/pod/tasks?result_for=<schedule_id>&occurrence_id=<run_id>` on Dev
returns the validated `{result: {outcome, summary}}` for a retained terminal
occurrence with an exact checkpoint binding. The admitted owner must have
`pod.status` and `pkm.read`. This response is private and no-store. It never
includes the underlying model session, instructions, or grants.
When one connector action is parked for owner approval, the schedule exposes
`review_available`. On Dev, Tasks can call `POST /api/one/pod/tasks/review`
with `schedule_id`, `revision`, and `occurrence_id` to obtain the
exact action preview. The owner confirms the preview through the private
connector confirmation contract. `POST /api/one/pod/tasks/continue` requires
the pending handle, exact revision and occurrence, and the resulting approval
receipt. Both schedule requests require `pod.act` and `pkm.read`.
An agent update ends the approval of every active schedule, so the updated agent runs none
of them by itself. The next due run sends one generic notice where scheduled notices are on. A
file or One schedule then carries `approval_needed`; a waiting email must be reviewed again. `approve_again` on
`POST /api/one/pod/tasks/control` requires `confirmed` and the owner's current app session. It
keeps the work, title, times and end date, never adds access, and offers the next regular run
without making up missed ones. A one-time schedule whose time has passed runs about a minute
after approval. While approval is needed, the schedule also carries `approval_model`, the name of
the model it will run on. Every run reads the linked goal as it stands at that moment, so an edited
goal is not a reason to refuse. Approving again is refused when the linked goal is no longer active,
when the file, the AI provider or an AI the owner set up changed, when a run is unfinished or its
outcome is unknown, and after the end date.
Session-only lockdown pauses a due offline occurrence before its claim. An
interrupted active claim requires review. The owner can explicitly resume a
paused schedule after turning off lockdown.

Sequence recurrence changes so every serving worker can read and honor the
new sealed journal fields before the create and control endpoints can write
them. The compatible reader is the rollback floor once the first new-format
row is written. Clearing an exception later still leaves it in journal history.
The reader preserves existing schedules' behavior when the fields are absent.

The qualified Dev Sandbox advertises `monthly_last_day_available`. Eligible
private-agent and Files schedules may confirm `repeat: monthly` with
`monthly_rule: last_day`. The first run must fall on the last day in the
schedule timezone. Each following run falls on its month's last day at the
approved local time. The confirmed rule is sealed and returned in Tasks.
Verify compatible readers are serving and available for rollback before
deploying this writer.

For schedules with an explicit missed-run policy, a delivery that is at least
five minutes late counts as missed. Skip advances to the next eligible slot.
Run latest once delivers only the newest eligible missed slot within 24 hours.
Both enforce the existing authorization end time and never replay a backlog.
An explicitly paused series still skips elapsed slots on resume.

Dev and UAT Private Sandbox environments advertise `recurrence_controls_available`
when scheduled background delivery is enabled (`HUSSH_SANDBOX_SCHEDULED_DELIVERY_ENABLED`
defaults on in Dev and UAT and off in Production until native cross-device sign-off).
Owners can plan, create and review edits to saved goals in typed Chat in every environment.
The delivery switch still gates unattended runs and schedule proposals after a connector read.
After a connector read, Chat may offer to complete a saved step. Only the owner's tap
completes it. The planning guide is the `planning-in-chat.md` reference of the
`goals-and-schedules` skill, loaded only when the owner plans a goal.
Unattended scheduled private-agent runs hydrate the owner's Core Files, Personal Wiki
hot digest, Pod Memory digest, Pod-local PKM grounding, and Agent-Custody active Goals
and Tasks projection ephemerally in memory after verifying `session_only_lockdown` is off.
When the sandbox holds the owner's `memory.md` copy, that copy replaces the Personal Wiki
and Pod Memory digests.

The owner app updates this copy through `PUT /api/one/pod/memory/document` with
`pod.config` on a held Pod session. Omitting `pending_facts` preserves legacy behavior.
The optional values `1` (allow and collect reviewed additions) and `0` (pause) also
require `pkm.read` for the same owner. Only a successful opted-in exchange can return
`pendingFacts`. Fetching additions does not acknowledge them. The Pod retains them
until a later synced document includes them or the owner deletes them. A stale copy
can pause capture but cannot replace newer text or enable capture.

After a scheduled task completes without pending approvals, the Pod may review a
matching, current owner-indexed fact. It can select at most one fact at confidence
0.72 or higher. The model cannot author a new fact in this step. The Pod checks the
owner's capture setting, review policy, lockdown and deletion fences before storage.
Ask before saving pauses this exchange when the preference reaches the Pod.

`GET /api/one/pod/feed/for-you` and `POST /api/one/pod/feed/for-you/refresh` open
strictly through the owner-local app-role Pod session with `pkm.read` (held for the
refresh). The refresh returns `fresh`, `started` or `running` at once; one generation runs
at a time. It reads the `feed` page of the sealed `memory.md` copy, under the same
background gate as scheduled tasks (no text when `session_only_lockdown` is on or
`background_prep_enabled` is off). Until a `feed` page exists it reads instead the pages
in the career, education, projects, preferences, lifestyle and notes folders, never the
core, identity, financial, health or relationship pages. It writes cards to one sealed
object (`feed/for-you-cards.sealed`, erased with the Pod). Cards are made on the owner's
chosen AI; a news card links only a URL its own Search returned. The app refreshes when
the cards are older than six hours.

After a run that made or tried to make cards, a Private Sandbox books its next morning
(07:00 to 07:30 owner time) with `POST /api/one/pod/feed/for-you/wake-offer` on the Hub.
That route admits only a current-key, owner-bound sandbox signature on a provisioned
hosted placement, accepts only `{"due_at"}` within 36 hours, and creates one Cloud Task
per owner and due time on the sandbox schedule queue. The task calls
`POST /api/one/pod/feed/for-you/wake` through the edge with the sandbox task worker's
OIDC identity, which the edge and the Pod both verify as they verify
`/api/one/pod/tasks/worker`. The wake has no body and grants nothing else: it books the
following morning first, then makes the day's cards and waits for them. Lockdown,
background work off or no memory ends the chain until the app opens again.

`GET /api/one/pod/goals-plan`, `PUT /api/one/pod/goals-plan`, and
`DELETE /api/one/pod/goals-plan` open strictly through the owner-local app-role Pod
session (`pkm.read` for reads, `pod.config` with a held incarnation for writes and
clears, refusing hub-relayed consent tokens). They project bounded active Goals and
Tasks planning records into `pod_goals_projection_v1` inside the Pod's encrypted commit
log, reject Plane C secret markers and card numbers fail-closed, and suppress background
reads immediately whenever `session_only_lockdown` is enabled or `background_prep_enabled`
is off.

`POST /api/one/pod/tasks/review` and `POST /api/one/pod/tasks/continue` support both
external private MCP approvals (`directiveId` with `mcp_*` tools) and first-party
Private Pod action proposals (`proposalId` with `gcal_*` Calendar, `gmod_*` Gmail
mailbox, `gdrv_*` Drive, and non-production `gsbx_*` verification proposals). First-party
proposals mint an epoch-bound one-time receipt inside the Pod's AEAD-sealed schedule
checkpoint on `/review`, transition the checkpoint to `dispatching` before executing
the side effect on `/continue`, and claim the `PodActionProposalStore` entry once with
zero central Hub database dependency. Unattended scheduled claims and offline `/pod/tick`
preparation wakes share the Pod's durable daily wakeup budget (`background_daily_wake_cap`),
pausing excess unattended wakes cleanly when the daily cap is reached.
Recurring Files and private-agent schedules accept `missed_run_policy`
(`skip` or `run_latest_once`) on creation. The accepted value is returned with
the schedule and is part of the immutable confirmation. Existing schedules
without a value retain their original behavior.

`occurrence_options_available` also requires the caller's `pkm.read` scope.
`GET /api/one/pod/tasks?occurrences_for=<schedule_id>` returns the current
revision and bounded upcoming slots with original and effective timestamps.
The owner can confirm `skip_occurrence` or `reschedule_occurrence` via the
existing control endpoint. Both take `original_run_at` and the reviewed
revision. A move takes `run_at`, must leave at least one minute of lead time,
and must stay between adjacent runs and within the authorized horizon. An edit
to a later slot leaves the current queued delivery in place. A change to the
next slot fences the old delivery before issuing its replacement.

### Dev scheduled-run notices

An admitted primary Dev Sandbox can publish an opaque transition to
`POST /api/one/pod/schedule-delivery/notice`. The Hub derives the recipient
from the signed placement and commits the intent in the existing system-push
outbox. Its receipt acknowledges durable enqueue. Device provider acceptance
is recorded separately by the system-push worker.

The Pod publishes from sealed history. A lost enqueue response retries the
same notice. Before an owner-approved continuation can consume its receipt,
the scheduler arms a repair-only delivery in the qualified Dev queue. That
wake reads the original occurrence without acquiring a new execution claim.
Web notifications carry opaque schedule and occurrence IDs and open the
exact retained occurrence after unlock. Expired results and stale approvals
are shown as unavailable in Tasks.
Cold notification repair uses the qualified Dev Cloud Tasks delivery. The
resident fallback surfaces its run result through Tasks.

Enable the Dev Pod switch `HUSHH_SCHEDULE_RUN_NOTIFICATIONS_ENABLED` only
after the compatible Hub route, outbox migration and web destination have
been verified. Safe rollback begins by disabling the switch. The outbox
constraint can be rolled back after its scheduled-run rows have expired and
the normal retention worker has removed them.

An activated Dev Private Sandbox can advertise `files_via_schedule`
when its schedule worker is configured and the owner has a current action grant.
This flag applies to reviewed Files schedules. The normal Files background queue
still has its own availability and consent rules. The signed Sandbox publishes
only the schedule identifier, revision, occurrence identifier and due time to
the Hub. The queue delivers the identifiers to the owner's Sandbox, where the
worker verifies the sealed schedule, current Files consent and approved AI binding.

## Response Format

### Circle member chat

Ordinary named Circles expose member chat through the existing One JSON proxy
on web and `ApiService.apiFetch` / Capacitor HTTP on iOS and Android. Trusted
and SMS system Circles are excluded because their rosters have different
visibility contracts. Every endpoint requires a current `VAULT_OWNER` token;
the authenticated owner determines the user, and an active Circle membership
must match the recipient envelope's current `joined_at` generation. Joining
or rejoining starts a new history window.

| Method | Endpoint | Contract |
| --- | --- | --- |
| GET | `/api/one/circles/{circle}/chat` | Current public-key roster/version, unread count, latest sequence and mute state |
| GET | `/api/one/circles/{circle}/chat/messages` | Ascending visible messages; exclusive `before` or `after` sequence cursor; 40 default, 50 maximum |
| POST | `/api/one/circles/{circle}/chat/messages` | Client UUID, roster version, encrypted content/image and exactly one key wrap per current member, including sender |
| POST | `/api/one/circles/{circle}/chat/messages/resolve` | 1–40 message UUIDs; returns only independently authorized encrypted originals, without attachment bytes or identity photos |
| POST | `/api/one/circles/{circle}/chat/messages/updates` | 1–600 loaded/quoted message UUIDs; bounded revision, hidden and tombstone metadata plus unavailable IDs; repairs missed mutation doorbells |
| PATCH | `/api/one/circles/{circle}/chat/messages/{message}` | Original sender only; encrypted content, fresh IV and expected revision; retains original key envelopes, audience and attachment bytes |
| DELETE | `/api/one/circles/{circle}/chat/messages/{message}` | `scope: me` hides only the caller's copy; `scope: everyone` requires the sender's encrypted tombstone and expected revision |
| GET | `/api/one/circles/{circle}/chat/messages/{message}/image` | Separately authorized encrypted image bytes; images are omitted from transcript pages |
| GET | `/api/one/circles/{circle}/chat/wait?after={sequence}` | Twenty-second JSON long poll over the existing PostgreSQL user-state event bus; subscribe before revision read, reauthorize before response, disconnect cleanup, four waits per user per worker; `changed` distinguishes matching doorbells from idle timeouts |
| GET | `/api/one/circles/{circle}/chat/keys/{key}` | Owner-only vault-encrypted historical key backup, only for an accessible current-generation message; active/rotated keys, never revoked keys |
| POST | `/api/one/circles/{circle}/chat/read` | Visible sequence watermark; atomically marks recipient messages and derived Feed rows read |
| PUT | `/api/one/circles/{circle}/chat/preferences` | `muted` disables queued system pushes while preserving chat and Feed |
| PUT / DELETE | `/api/one/circles/{circle}/chat/messages/{message}/reactions/{emoji}` | Add/remove the caller's exact emoji on a currently visible message; idempotent, multiple choices per caller; returns authoritative counts and viewer flags |
| PUT | `/api/one/circles/{circle}/photo` | Current owner of an active ordinary circle saves/removes a normalized PNG/JPEG/WebP information URL; bounded private overview response |

Transcript pages deduplicate identity photos in `senders` and cap their combined
UTF-8 size at 2 MB, falling back to initials without dropping messages. The
optional paired `receiptAfter` / `receiptThrough` range refreshes sender-only
receipt metadata for the loaded window even when no new messages arrive.
Messages may carry `replyToMessageId`, authenticated inside encrypted content.
The server validates that target against the sender's original recipient epoch.
Pages include one-level `replyTargets` only when each viewer independently has
access to the original; hidden, erased or inaccessible targets show an unavailable
preview. No plaintext quote or copy of historical content is sent to new members.
The UUID reference remains after source erasure so surviving replies still decrypt.

Migration 357 must precede backend/client message-action rollout. Content edits
use the original v1 key and AAD with a fresh IV; no current-roster resealing occurs.
Strict mutation bodies cannot replace recipient envelopes, attachments or sender
identity. Revision comparison rejects concurrent stale edits; an identical sealed
retry succeeds. Original send fingerprints remain unchanged, and a delayed send
retry projects the current edited/deleted state. Delete-for-everyone replaces
content with a client-encrypted tombstone readable by older v1 clients and removes
attachment bytes, reactions and pending previews. Delete-for-me retains recipient
epochs and existing read timestamps, without fabricating a read receipt. Both
delete scopes remove the matching Feed projection and reconcile the specific
notification/badge without clearing other unread messages. Mutation doorbells
contain metadata only; clients also reconcile loaded history every five seconds
and fence delayed responses by revision/visibility. Already downloaded copies
cannot be recalled. Schema rollback refuses to drop action metadata once used;
keep migration 357 in place when rolling back application code. Empty feature
storage can roll back without changing existing ciphertext or recipient envelopes.

Reaction choices use the fully qualified Unicode Emoji 17.0 catalogue in
`consent-protocol/hushh_mcp/data/emoji-reactions.v1.json`; the frontend projection
is generated by `consent-protocol/scripts/generate_emoji_reactions.py`. Standalone components,
arbitrary text and multiple emoji sequences return a private 422. Skin tones,
flags and joined sequences are supported. Migration 350 must precede the full
picker/backend rollout. Rollback refuses to discard newer reaction choices.
New messages persist the original non-sender recipient count; legacy audiences
remain unknown. Blue double checks mean every original recipient acknowledged
the message. Partial reads and unknown/empty audiences remain sent. Removed
accounts cannot shrink the denominator. Receipt doorbells reach only senders
whose current membership generation still authorizes that message.

Chat and Members share a retained conversation: switching panes preserves
drafts and uncertain retries. Sender avatars/names, automatically loaded inline
images, an attachment preview and an in-app viewer use shared UI primitives.
Visible foreground thumbnails own their decrypted blobs and revoke URLs when
hidden or access is lost; downloads have two scheduler slots. Native physical
requests remain awaited after logical cancellation. Open owned dialogs block
read acknowledgements, as do unresolved incoming decryption failures, including
after the rendered 300-message window trims older rows.

Circle chat `messages` also returns current-membership activity in `events`.
Migration 362 adds nullable `batch_id` to membership events. One reviewed
multi-person add writes a fresh batch UUID across its members, including actions
processed in several 20-person chunks; the response exposes it as optional
`batchId` for the client to show one line with each authorized member's safe
display label. The server includes the complete oldest returned batch when the
200-event window cuts through it. Separate actions and historical rows with no
batch marker remain separate. Existing clients ignore the extra field, while
new clients accept responses without it. Deploy migration 362 before the backend;
rolling back the app is safe, but rolling back the migration discards grouping
markers and restores the earlier trigger before dropping the column.

Circle photos reuse the 256px profile picker but mutate the circle identity.
The API verifies and decodes a single PNG, JPEG or WebP frame up to 512 by 512
pixels and 300 KiB (410,000 encoded characters), bounds the request to 430,000
bytes and never echoes rejected
input. Private list/detail/overview projections carry the photo; public invite
previews do not. Photo doorbells refresh circle state without creating Feed
activity. List projections cap their combined photo bytes at 2 MB and retain
all circles with a fallback icon; single-circle overview returns the full photo.
Soft deletion clears the photo; account lifecycle erasure removes the
owned circle. Photos are private circle metadata, separate from encrypted chat
attachments. This bounded photo action remains separate from reviewed rename
commands and their immutable command bindings.

The new chat wire uses camelCase directly on all surfaces. Clients encrypt a
fresh AES-256-GCM content key per message, wrap it to every recipient using the
existing vault-synced P-256 recipient keys, and authenticate Circle, client
message ID, sender, recipient and payload kind as additional information. Text, image
bytes, filename and MIME metadata remain encrypted. Feed carries Circle identifiers
and generic activity. System pushes may carry a sender-sealed bounded snippet
and server-sealed canonical identity, both encrypted to independent installation
preview keys. Missing keys retain a generic alert. This reuses the existing authenticated
key directory; it does not introduce key verification or a ratcheting protocol.

Native push token teardown uses `HushhNotifications.deletePushToken()`, which
resolves after the Firebase SDK completes deletion on iOS and Android. Native
token retrieval waits for an already-started deletion so a rapid account switch
cannot register an installation token that logout later invalidates. Preview key
removal remains immediate and independent of network completion.

Native registration also reports optional `registered`/`degraded` provider
results and chat-preview custody readiness. Generic registration can survive
preview preparation failure, but the client must retry rather than advertise
working chat push. Android exposes optional `chatAlertsEnabled` and
`chatSoundsEnabled` independently of ordinary activity/emergency channels.

Direct-message SSE emits a metadata-only `resync` frame (`{}`) immediately after
subscribing and after listener recovery/overflow. Consumers reload their current
authorized inbox/thread; no queued content or actor identity travels in a reset.
Circle long polling likewise treats a reset as invalidation of all chat snapshots,
and rechecks current membership before responding. The direct push worker reuses
its committed doorbell, respects the existing two-second read grace, and drains
full batches without an idle poll. A chat intent is sent only when an owner/event
acceptance receipt exists; no-device/all-stale attempts retain bounded retry.

Images are passive JPEG/PNG/WebP files up to 5 MiB and messages contain at most
4,000 characters. Both API layers bound chat requests to 7,250,000 bytes.
Validation and database errors never echo rejected payloads. Responses are
private/no-store. Native long polling receives complete JSON, so it does not
depend on streamed fetch through the native bridge. Five-second foreground
polling repairs missing events; native lifecycle and browser visibility suspend
work, with catch-up on resume. Busy doorbells coalesce at a 250 ms cadence with
one trailing refresh; gaps beyond five pages continue immediately. Automatic
state/message/wait/read budgets are 1,200 per minute per authenticated owner
(four sessions at four refreshes per second, plus manual headroom). Sending
retains 30/minute and 1,000/day; automatic image downloads allow 120/minute. These are
bounded budgets, not an unlimited throughput or global latency guarantee.
Native waits stay awaited after a pause because Capacitor cannot cancel the
underlying request. Read doorbells expose only `readChanged` metadata and
invalidate subset-read Feed projections; pre-read responses cannot restore
cleared cache or clear unrelated unread activity.

Identical retries return the existing message; altered payloads or membership
generations reject that UUID. Membership and nonblocking key locks serialize
send authorization without inverting the key-registration lock order. Message,
recipient wraps, Feed rows and event doorbells commit together. Pushes use a
bounded five-attempt lease with generic content; provider acceptance is not a
recipient read receipt. Leaving suppresses old unread Feed activity and pushes;
deleting a Circle erases its message/image store. Reset/full-account cleanup
also erases authored messages and recipient-owned wraps/preferences.

Migrations `265_circle_chat.sql` and `266_circle_chat_presentation.sql`, their rollbacks, the release manifest and UAT
schema contract travel together. Deploy the migration before the updated
backend, then the web/native bundle. The rollback removes chat and its derived
Feed projections; restoring erased history requires a database backup.

Core proofs: `tests/test_circle_chat.py` runs against the existing isolated
PostgreSQL CI service and tests concurrent retry, membership-generation privacy,
image authorization, key contention, cursor pagination, leases, mute, deletion,
tombstones and migration replay. The existing encryption, native notification
routing and Feed-renderer tests cover authenticated client encryption, recovery
and safe destinations. Native simulator/device verification remains a separate
release check; browser WebKit is not an iOS device test.

Backend returns **snake_case**. Frontend transforms to **camelCase** in the service layer.

```
Backend:  { "user_id": "abc", "domain_summaries": {...} }
Service:  { userId: "abc", domainSummaries: {...} }
React:    Uses camelCase throughout
```

Plugins requiring camelCase transformation: PersonalKnowledgeModel, Kai.

---

## How to Add a New Endpoint

1. Create route function in `consent-protocol/api/routes/{module}.py`
2. Add auth dependency (`require_vault_owner_token` / `verify_firebase_bearer`)
3. Use service layer for all DB access (never direct SQL)
4. Register router in `server.py`: `app.include_router(router)`
5. Create Next.js proxy: `hushh-webapp/app/api/{path}/route.ts`
6. Create Capacitor plugin: iOS Swift + Android Kotlin
7. Add service method: `hushh-webapp/lib/services/{name}-service.ts`
8. Update app navigation truth when needed: `hushh-webapp/lib/navigation/routes.ts`
9. Verify route/docs alignment: `bash scripts/ci/docs-parity-check.sh`

See [Tri-flow parity](../mobile/tri-flow-parity.md) for the full pattern, the
declaration contract, and the gates that enforce it. The earlier link targeted
a nonexistent anchor; the parity document is now the canonical definition.

---

## See Also

- [Personal contact invitations](../../product/connections/contact-invitations.md) — client-only recipient callback and native composer contract; contact-sync HTTP payloads remain unchanged.

The invitation bridge preserves `composeSms({ recipient, body })` and adds
`composeSmsBatch({ recipients, body })` for one user-confirmed native draft with
1–15 unique E.164 numbers and a common body (maximum 2,000 UTF-16 units).
`getCapabilities()` adds optional `maxSmsRecipients`; only affirmative SMS support
and an integer maximum of at least 15 enable the batch path. Legacy binaries
remain unsupported for batch, with copy/update recovery. Web uses one in-memory
BCC email draft for 1–15 validated email destinations. Composer launch/Send
results never establish delivery. No new HTTP endpoint or backend SMS provider
is involved; see the guide for privacy, cancellation and compatibility contracts.


- [Architecture](../../architecture/system.md) -- System overview and tri-flow
- [Personal Knowledge Model](../../../consent-protocol/docs/reference/personal-knowledge-model.md) -- Information storage endpoints
- [Consent Protocol](../../../consent-protocol/docs/reference/consent-protocol.md) -- Token lifecycle

### Connect directory request budgets

Directory browsing (empty or whitespace query) and nonempty searches have
separate daily budgets per caller: 3,000 per day for browsing and 500 per day for
search. Both modes share the 60-per-minute ceiling. The existing visibility rules
and 50-profile page bound are unchanged. Browsing pages the list the person
already sees and is not a lookup by email or phone, so it carries the larger
budget; it has to outlast a foregrounded client that refreshes the list on a timer
(two pages a minute is 2,880 a day).

Idle Connect repair polls refresh connections without issuing another directory
search. Passive triggers (window focus, reconnect, returning to the app) reread the
directory only when its last read is more than two minutes old; graph changes,
mutations and explicit actions always refresh it. The client keeps the last
browse first page for the session, paints it on a revisit, and keeps it on screen
when a refresh is refused (HTTP 429), so people already shown are never replaced
by an error. The People list is never padded with the person's own connections:
it lists people they are not yet connected to. With nothing saved, a refused read
shows a neutral "taking a moment" row and is retried quietly with growing pauses;
there is no retry button for a rate limit. Only a real failure shows an
unavailable row with a retry action.

### Connect directory mutual connections

Directory rows additionally return `mutualConnectionCount` and optional
`mutualConnectionPreview` (`displayName`, `photoUrl`, `publicPersonRef`), plus
`mutualConnectionPreviews` containing up to two eligible public identities. The
singular field remains the first eligible preview for existing clients. The same
metadata is returned on mutual-list and network-list rows, with viewer-relative
`relationship` (`none`, `pending_outgoing`, `pending_incoming`, `connected`).
Preview reads are batched across at most 50 page rows and 100 selected identities;
final graph, block, profile and reference checks reject mid-read changes with 503.
Counts use distinct shared
neighbors across active canonical connections, scoped to the returned page,
excluding blocked relationships. A bounded batch lookup resolves shared peers
through the canonical directory's live visibility and account checks, independent
of the current page or search. Eligible previews show an avatar and name; the
public person reference opens the existing profile route. If the selected peer
is hidden or disabled, only the count is shown. No raw peer IDs or contact details
are added. Existing
masked email/phone visibility remains unchanged. The Next proxy and native HTTP
transport forward these additive fields. Older servers omit them; clients omit
the badge rather than inventing a mutual relationship. No migration is required.

The authenticated, private/no-store person-context lookup also returns the
canonical `publicPersonRef`. UID-only portrait entry points use this reference
to open the existing shared profile preview; they never reinterpret a UID as a
public reference. Connection requests continue through the existing authenticated
`POST /api/one/people/{person_ref}/connection` endpoint.

### Private email send recovery

An admitted owner app session may read `GET /api/one/pod/actions/{gmod_id}/status`
with `pod.act` authority and the current held incarnation. The response contains
only the matching proposal ID, `gmail_mailbox` kind and prepared, expired, sent,
scheduled or outcome-unknown state. It reads the existing sealed proposal ledger and never
contacts Google, dispatches an action or falls back to the hub. Executing or failed
settlement remains uncertain; only durable executed settlement proves delivery.
Unknown, foreign and non-send proposals are unavailable.


## UAT Feed attention preview

`GET /api/one/feed/attention/capabilities` is authenticated and owner-specific,
with `Cache-Control: private, no-store`. Preview requires an unambiguous UAT
runtime identity, all required columns of the four migration 489 tables, the
operator's global `attention_v1.enabled=true`, and the authenticated Firebase UID
in `feed_attention_activations`. The global switch defaults false and the
activation list defaults empty. There is no public activation endpoint.

Page, detail, presentation feedback and `attention_proof=true` search enforce the
same admission on every request. Missing/partial schema, including a schema race,
returns disabled (`FEED_ATTENTION_DISABLED` for preview operations); the client
uses ordinary legacy Feed and search without an error notice. Capabilities
returns `enabled=false`. Other operational failures retain their error contract.
Legacy endpoints and the default `attention_proof=false` search remain unchanged.

Remove an activation to return that account to legacy on its next request. Set
`feed_attention_runtime.enabled=false` for one-switch rollback for all accounts;
retain activation, case, preference, source and proof records. No preview tap or
presentation feedback grants access, sends a message, or initiates payment.

### Calendar account coverage and Schedule review

The Calendar workspace reuses the selected account across Schedule, Invitations,
and Insights. Private Calendar invitation and meeting reads accept `account_id`
(`default` or the opaque ID listed for the owner). An invalid or unheld selector
fails before reading Google. A failed account leaves the other account reads
available and leaves shared availability incomplete.

Schedule Add and Move use the existing Calendar proposal and one-time
confirmation doors. A private Move identifies the occurrence by its
account-bound Schedule digest and original civil day. Timed Schedule proposals
verify the connected account inventory and Calendar availability at both review
and confirmation. Verified overlaps prevent confirmation. The provider's event
version also fences Move and Cancel.

Insights uses Calendar-only overview and history reads. History pages search a
90-day window across each selected account, including available deleted events.
Confirmed cancellations retain the person's one-line reason, when they gave one,
and minimal meeting details in the owner-scoped cancellation history. The private agent reads these
receipts from its sealed action log. The Hub keeps the minimized receipt encrypted
in the existing sealed Calendar review-receipt store and expires the executable plan.
Reconnecting the same Google identity preserves access to its receipts. Switching
the selected account to a different Google identity never exposes prior receipts.

## Calendar Insights workspace

The Calendar account switcher applies one scope to Schedule, Invitations and
Insights. Insights reads up to three Google accounts concurrently and displays
weekly activity and history as each becomes available. It identifies the account
and section whose coverage is incomplete. On the Hub, the owner-bound
`POST /api/one/calendar/meetings` accepts `mode: activity | archive`.
The private agent serves these Calendar-only reads through
`POST /api/one/pod/calendar/insights`, which requires a held owner app session
with `pkm.read`. The optional `account_id` defaults to `default`.
Malformed identifiers are refused with 422. An identifier without a held grant
is refused with 409. Both modes use the selected Calendar grant.

Older agents can still answer supported private Insights reads at
`POST /api/one/pod/calendar/meetings/library`. When that door is also unavailable,
the web client can show partial activity from the same account's Schedule range.
That range supplies neither cancellation history nor verified coverage for focus
writes. Meeting-file requests retain their dedicated rollout and permissions.

Activity covers the prior week, current week and upcoming health window.
History requests include Google Calendar deletions and page backwards using
`history_offset` in 90-day windows. A provider deletion may contain only its
event ID. The archive can show full details when the provider supplies them or
the application has a saved cancellation receipt.

Protecting focus uses the existing Calendar review and confirmation endpoints.
The two-hour focus review checks availability across every held account and
rechecks it before creating a private busy event on the selected writable
primary calendar. Agenda, shorten and Undo checks bind the proposed mutation to
the live event revision. Undo restores the saved times of the exact Calendar
occurrence. The private agent returns opaque, account-bound event references.

An owner-authorized write saves a completed meeting outcome through
`POST /api/one/calendar/meetings/outcome` on the hub, or
`action: outcome` at `POST /api/one/pod/actions/calendar/proposals` in private
custody. Outcomes, cancellation reasons and change receipts use the existing
sealed Calendar review store on the hub and the owner’s encrypted commit log
on the private agent. They are scoped to the owner, account, provider subject
and event. Calendar Insights uses the existing Calendar OAuth permissions and
storage schemas.

## Reporting and blocking in Messages

Use POST on `/api/one/messages/conversations/{conversation_id}/safety` with
Firebase authentication or `/api/one/circles/{circle}/chat/safety` with
the vault owner token. Send `messageId` and `action`. Only `report` takes a
required `reason` from `spam`, `harassment`, `inappropriate` or `other`.
The server derives the sender from a visible received message. Circle access
requires the current membership epoch. The caller cannot supply another account.

A report sends the reason and account, thread and message identifiers to
the configured support mailbox. No message body, key or attachment is sent.
`reported: true` means provider acceptance with a receipt. A 504 is uncertain.
Do not replay it automatically. Verify support routing and human triage before rollout.

`blocked: true` requires a stored directed block. Either direction prevents
new direct messages and excludes the pair from new shared Circle message
deliveries, including feed and push. History, membership and separate location
shares stay intact. Pending connection requests use the request rejection
and reporting flow instead. A public profile alone gives no DM block authority.
