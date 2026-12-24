# Finance: Portfolio and Stocks

Source owners: `components/finance/finance-market-hub-page.tsx`,
`components/finance/views/dashboard-master-view.tsx`,
`components/finance/views/finance-stocks-view.tsx` and their imported feature components.
Evidence date: 2026-10-23. This contract describes source behavior; browser
fixtures use synthetic holdings and prices, not a signed-in account.

## Back navigation

The shared top-left Back arrow closes an open detail sheet first. From a saved,
completed or running analysis it returns to Stocks on the same mounted Finance
page. Retained results cannot reopen that workspace after its query selection
is cleared. A running analysis continues in the task manager and can be reopened
with Open active analysis; only Cancel cancels it. Debate, Summary and Detailed
view selections each return to Stocks before the next Back leaves Finance.
Statement import opened from Portfolio preserves its opening Finance screen.
Focused evidence: `kai-analysis-back.test.tsx`, `top-shell-back.test.ts` and the
authored route Back cases; this is not deployed or physical-device acceptance.

## Visual Map

```mermaid
flowchart LR
  Finance["Finance"]
  Portfolio["Portfolio"]
  Stocks["Stocks"]
  Holdings["Holdings"]
  Allocation["Allocation"]
  Performance["Performance"]
  Sources["Sources"]
  HoldingDetail["Holding details"]
  StockDetail["Stock details"]
  History["Analysis history"]
  AnalysisPreview["Analysis preview"]
  SavedAnalysis["Saved analysis"]
  Finance --> Portfolio
  Finance --> Stocks
  Portfolio --> Holdings
  Portfolio --> Allocation
  Portfolio --> Performance
  Portfolio --> Sources
  Holdings --> HoldingDetail
  Stocks --> StockDetail
  Stocks --> History
  StockDetail --> AnalysisPreview
  History --> SavedAnalysis
```

The canonical `/one/finance?tab=market`, `/one/finance?tab=portfolio`, and `/one/finance?tab=analysis` query panels retain
one Finance header, registered tab rail, mounted pager and shared Back owner, alongside `/one/finance/import` and legacy `/one/kai` compatibility redirects.
Portfolio details remain finite `/one/finance/portfolio/{holdings,allocation,performance,sources}`
routes. The shared shell owns the outer gutter and the canonical 880px header/tab
column, including the portfolio import flow. Finance uses the compact title beside
Back, with an assistive-only page heading. Portfolio and Stocks fill that column
and use Plus Jakarta Sans roles. Market retains its panel typography;
styles do not change on hidden mounted panels when the selected tab changes. Rows use 14/21/550,
support 12/18/400, section labels 14/22/600, and compact actions 12/18/550.
Financial totals retain their larger type. Paired overview cards share a height;
analysis, performance and allocation actions align at the bottom right. Dedicated
Holdings, Allocation and Performance cards replace the repeated navigation list.

Portfolio value, period change, holdings, allocations and sources still come
from the existing owner-scoped dashboard mapper. Overview and Performance share
the same chart of genuine `historical_values`; absent history produces no
manufactured trend. `Holdings`, `Allocation`, `Performance`, and `Portfolio source`
retain their existing destinations. Share PDF, source selection, statement
import/review, statement editing, Save/Cancel/Delete/Restore, and read-only
brokerage restrictions retain their current handlers and vault admission.
Visible dashboard CTAs keep those destinations and expose the matching voice
control IDs; graph reachability changes deprecate older revisions fail-closed.
The holding drawer uses a flat definition list and the existing public price-history
read. Opening it performs no holding mutation; entry controls retain the draft/save flow.
At 1024px and wider, the holding sheet is centered with a 1120px maximum width:
value and price history sit left, facts and individual entries sit right. A single
scroll area retains the existing footer and dismissal owner. Mobile stays stacked
with the same text sizes; cash and CUSIP positions leave no empty chart column.
The shared 44px close control sits in the company header row, centered with the
logo/name block and aligned to the same right inset as the content.

Holdings browse as one derived position per compatible security, source, account,
currency and position side. The position retains its original entries; edits and
pending removals target the selected entry, and Save persists the individual rows.
Opening a position shows its shared chart/facts once, then **Your entries** with
shares, cost basis and acquisition date when supplied. In Edit mode, Add entry,
Edit, Remove and Restore reuse the existing editor and draft/save confirmation.
The group drawer closes while the entry editor is open; closing the editor returns
to the group. Back then closes details, cancels edit mode, and reaches the route parent.

Normalized read projections preserve entries rather than merging them by ticker.
Save updates the selected statement snapshot (including legacy statement storage)
or the existing V7 position map. It preserves unrelated records and artifact
references through the existing encrypted coordinator and revision checks. A
changed source or stale edit is rejected before saving. Different statement
snapshots are never added together; no prior entry breakdown is invented.
Position cost/gain remains unavailable when constituent coverage is incomplete;
different reported prices/times never become an invented common quote. Position
counts and concentration use the same grouping as mobile and desktop lists.

Stocks exposes `Search stocks` (placeholder `Symbol or company`) beside
`History`. Tier, Sector, Rows per page, and the source selector when alternatives
exist retain local filtering/pagination and the existing source-selection owner.
Failed reads offer Retry through the same shared Finance resource, with the
current source selection preserved. Saved rows remain visible during refresh and
after a refresh failure, with a quiet loading/update-availability status. A partial
refresh failure never relabels all visible quotes as cached. Retry is disabled while
the resource is busy; History stays available during an initial load failure.
Searching, choosing a chart range, and closing History make no API calls.
History contents use the existing encrypted history service only when
opened with an unlocked vault. The existing history action/route intent opens
the same sheet, including while a debate continues. Close/Escape/Back dismiss
the shared sheet before route navigation; the inactive pane releases its Back layer.

A stock row opens the existing shared detail sheet/dialog. The header shows
its symbol and company/sector/list description, then USD quote/change/time.
The sheet also shows an observed daily price chart, Company facts, and Summary.
It reads the selected symbol through the existing public `/api/market/quotes`
service. This read uses the shared provider cache and closed-market policy; it
requires no vault authority and never requests the full stock list. Late results
are aborted/ignored on dismissal, selection change or inactive pane. A successful
list refresh also updates an open detail instead of leaving a copied row frozen.
An unavailable quote has its own Retry action; known prices stay visible during
recovery. Provider quote time, unknown time, cached and delayed observations remain
distinct. History observations are never promoted into a spot quote.
Facts retain market
cap, P/E (TTM), P/B, debt/equity, list free cash flow, financial period, retrieval
time and source. Missing facts say `Unavailable`. `Analyze {symbol}` closes
details and enters the existing preview; starting a debate retains confirmation
and vault guards. Public browsing/facts/history require signed-in owner identity,
but no decrypted portfolio or vault key is sent to the new history endpoint.
The hub inventory classifies this endpoint as `SUPPORT`: its explicit public
symbol read carries no owner-private content, matching public company facts.

History reads once on stock selection through
`ApiService.getKaiStockPriceHistory` → the Kai proxy →
`api/routes/kai/price_history.py`; dismissal aborts/ignores late results.
The service retains cache/retrieval metadata and the sheet distinguishes
`Cached history` from `Daily observations`. Failed/empty history shows
`Price history is unavailable for this source.` while quote and facts remain.
Only supplied ranges are selectable (month history supports 1W/1M where covered).
No 1D candles, synthetic series, provider swap, earnings or trading action is implied.

Focused proof owners: `renaissance-market-detail.test.tsx`,
`portfolio-workspace.contract.test.ts`, `dashboard-data-mapper.test.ts`,
`price-history.test.ts`, backend `test_kai_market_public_cache.py`, and the
production-component `finance-interactions.layout.spec.ts` browser fixture.
Authenticated sequential vault continuity, live provider availability and
physical iPhone behavior require separate runtime acceptance.

## Implementation verification: 2026-10-23

The production UI revision `e73f1f4a93eb47dab0215c2c0ea5396352974dc6`
was exercised through the optimized production-component browser fixture.
Identity and observations in that fixture are synthetic; it does not represent
an authenticated portfolio or independently reconciled provider prices.

| Evidence | Result |
| --- | --- |
| Chart layout at 360, 393, 430, 768, 1024 and 1440px, both themes | All 12 combinations pass in Chromium and all 12 pass in WebKit |
| Existing iPhone stock/news/index layout checks | Pass |
| History intent, dismissal/abort, company facts, portfolio mapping and chart ranges | 15 focused frontend cases pass |
| Authenticated API transport, including cached-history metadata | 103 cases pass |
| Existing cache contracts | 102 cases pass |
| Shared Back/navigation behavior | 500 cases pass; Back/Search regenerated and verified |
| Backend market cache, owner/currency admission and closed-history guard | 10 cases pass |
| TypeScript, full ESLint, design system, render performance, service boundary and docs | Pass |
| Architecture ratchet | Zero new or worsened findings; baseline unchanged |

The local core mirror stops in the existing Windows Python `/bin/bash`
subprocess boundary in `test_secret_scan_ranges.py`; hosted Linux checks remain
required. The signed-in route sweep also requires the canonical reviewer UID
and vault passphrase. Neither limitation was bypassed. Physical devices, live
provider acceptance and UAT remain unverified. A later documentation-only CI
correction does not change the production UI revision described here.

The branch subsequently integrated main at
`6fa2ace8f38527b988834725c0a2defd6498f174` (functional PR #8357).
Combined verification passes 119 frontend/API cases and 33 backend cache/session
cases. The new history read consumes the provider port's existing degradation
signal: a failed provider refresh retains the outer cache's original timestamp
and stale flag; without prior history it remains unavailable. This avoids
reclassifying stale provider observations as a successful fresh history read.

After that integration, eight focused chart layout cases also pass at 393px
and 1440px in Chromium/WebKit and both themes. TypeScript, scoped lint and
regenerated Back/Search verification pass on the combined source. The history
transport case lives in the existing authentication recovery suite (five cases
pass), keeping the large generic API test module within its ratchet.

## Market quote presentation

Market observation times use the existing local-date formatter, so index tiles,
index details and movers follow the viewer's device timezone and locale. Market
keeps three Movers and three Losers slots. Each uses a valid provider observation;
a missing rank is a noninteractive `Quote unavailable` row, never a synthetic
company or percentage. Matching observation times share one line; differing
times stay with their rows. Market omits cache labels while preserving actual
quote times, delayed/closed/unavailable states and the underlying cache policy.
Stocks detail and Portfolio source/history disclosures retain their own wording.

Finance interaction feedback uses the shared Material ripple on actionable market,
news and holding rows, matching existing stock, import and card actions. Financial
figures and chart series remain stable. Local sharing steps and newly revealed
fields use the existing 150ms content-entry utility; selection layers fade with
the shared 100ms motion token. Reduced motion removes positional entrances and
keeps immediate selection feedback. Route, tab and sheet motion retain their
shared owners; no separate Finance page transition is introduced.

Finance sharing uses one bounded desktop frame: the connection roster scrolls
inside the left card, with What and How cards stacked to the same total height
on the right. Options scroll within their own cards. Below 768px, connections
come first, then sharing options; Preview follows those two steps. Back preserves
selections through preview, options and connections before closing. Continue and
Preview are right-aligned accent actions. Only the final reviewed confirmation
publishes a share; amount and private-agent permissions remain off by default.


## Optional advisor recommendations

In Finance → Find an advisor, **My connections**, **Nearby** and **All** keep
connection, location and directory browsing separate. All lists eligible platform
RIAs alphabetically with automatic scrolling and no pagination controls. Its
search filters the directory by name. **Recommend advisor**, beside search,
switches that list to optional service matches. It
asks one missing fixed-choice answer: managing investments, retirement, tax, or
estate planning. Closing leaves recommendations off. A saved answer skips the
question on the next open; Change choice offers the same four answers.

Show up to five service matches with factual reasons and profile links. Search
is applied on the server before selecting matches; recommendations do not depend
on which All rows have been loaded. Equally evidenced matches remain tied. Missing
advisor approach evidence is not described as persona/portfolio compatibility.
The app reads verified, directory-eligible RIA accounts and their saved services;
it does not use the sample-preview records. Open reviews remain in the existing
workspace instead of being offered as new introductions. Profile Back returns
to Finance analysis. An unlocked vault and a saved portfolio are required.
Prices, meeting logistics and availability are excluded. Finance owns all
typography; Connect supplies the compact row structure. Selecting Review opens the existing approval flow without sending or sharing.
Back closes recommendations before route navigation, and is consumed during
preference persistence. Auth/vault changes retire results and selected advisors.
The same shared UI and API transport apply on web, iOS and Android; physical
native verification remains separate from browser evidence.

For a sample-only UI preview, run `node scripts/testing/build-advisor-preview.mjs`
from `hushh-webapp`, then serve the generated preview directory locally. The fixture aliases
are confined to this preview and the browser diagnostics. The production matcher
can be measured independently with `node scripts/testing/benchmark-advisor-matching.mjs`;
that probe excludes database/network time and recommendation-quality validation.
