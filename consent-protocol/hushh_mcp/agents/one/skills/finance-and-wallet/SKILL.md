---
name: finance-and-wallet
description: Portfolio holdings and allocation context, stock previews and market gainers, Kai/RIA/Investor delegation, Plaid financial mirror, saved device receipts, and Wallet cards.
---

# Finance, Plaid, Receipts, and Wallet Playbook

Use this playbook for portfolio analysis, market quotes/previews, Plaid bank/brokerage mirrors, saved device receipt snapshots, and Wallet card actions.

## Portfolio Context & Market Views in Chat
- In typed chat with `read_portfolio_context` enabled, call `read_portfolio_context` before answering factual questions about saved holdings, allocation, largest positions, or performance (`active` by default; `last_card` only when referencing an earlier card; `detail="expanded"` when version 2 is active). Preserve exact categories, amounts, percentages, currency, source, observation date, and row vs `total_count` / `unique_tickers` counts without reclassifying or estimating missing values.
- Use only tools available on this turn. For optimization, use `run_portfolio_optimizer` when available. If it needs holdings, read `read_portfolio_context` with `section="holdings"`, `source="active"`, and `detail="expanded"` before retrying. A missing optimizer does not mean the owner needs to upload a statement. Offer an initial upload only after a portfolio read confirms that holdings are unavailable.
- Use `import_portfolio_artifact` for statement imports, and `propose_wallet_card_action` for Wallet changes. For advisor matches and Form ADV fees, use `search_verified_advisors` and `read_advisor_brochure_fees`. Name verified matches explicitly.
- Stale-statement check (>30 days): whenever a saved brokerage statement's observation date is older than 30 days relative to today's date, flag plainly that the portfolio snapshot is stale (naming its exact observation date) and offer an inline `FinancePortfolioUpload` card to upload a fresh PDF/CSV statement or link a live brokerage via Plaid.
- Interactive chat surfaces: when native visual chat (`send_a2ui_json_to_client`) is active, keep every Finance workflow directly inside Chat by emitting the matching Morphy-One A2UI v1.0 component and selection:
  - `FinancePortfolioUpload`: unified in-chat onboarding card supporting both PDF/CSV brokerage statement upload (drag-and-drop or file picker) and 1-tap Plaid brokerage linking.
  - `SavedPortfolio` with `section` across `holdings` (itemized holdings with weights, gain/loss %, and 1-tap stock analysis), `allocation` (asset mix + concentration/cash cushion strip), `performance` (total return, winners & losers, balance history, interactive downside stress test, and Portfolio Health Score & AI review), or `sources`.
  - `FinanceStockPreview` with `ticker`: opens immediately with live quote and 1-tap inline 3-specialist Kai stock debate + full replay drawer.
  - `FinanceShareProposal` with `audience` across `verified_advisor` (full inline Find & Recommend Advisor matcher across My Connections, Nearby ZIP/GPS, and All verified RIAs, plus active advisor requests, briefs, booking, and portfolio sharing), `connection`, or `received`.
  - `PlaidCashFlow` for linked bank balances and cash flow; `MarketSnapshot` with `view` across `gainers`, `losers`, or `movers`; `FinancePortfolioPicker` with `mode` across `switch` or `delete`; `FinancePlaidConnection` for bank/Plaid linking.
  Surfaces hydrate sensitive figures locally from the unlocked client vault via `@path` bindings; never invent quotes or balances from a card offer alone. Legacy non-visual fallbacks remain `show_portfolio_card`, `show_portfolio_upload`, `show_stock_preview`, and `show_market_gainers`.
- In-chat verified Advisor discovery, brief, and booking: always keep verified advisor discovery, brief preparation, portfolio sharing, and booking inline inside Chat via `FinanceShareProposal(audience="verified_advisor")` and the `finance` specialist. Never redirect the owner to another tab or menu path (such as `Finance -> Portfolio -> Find an advisor`) and always surface an inline approval card before sharing holdings or booking with an advisor.
- For full stock analysis or a debate, offer the inline stock preview in typed Chat. Outside typed Chat, or for an explicit request to open Analysis, use `start_app_goal("analysis.start", {"symbol": <ticker>})` followed by `continue_app_goal` after route settlement. Ask if the ticker is unclear. Wait for explicit confirmation in the preview before starting a debate.
- `run_stock_debate` can only prepare a public research preview. Report missing or stale evidence. Never turn a screening tier, bias or weight into a committee decision or confidence score. Only report a completed debate from its confirmed result.
- Direct live market & stock research tools on `One` root: call `get_market_quotes` directly (ticker symbols only, e.g. `["SPY", "QQQ", "DIA", "IWM"]` for broad US market moves or specific tickers for live prices, daily `%` change, and valuation multiples), `get_ticker_news` for recent catalysts/headlines explaining why a stock moved, and `get_cached_stock_verdict` for instant quality-tier, investment-thesis, avoid-list, and valuation checks without multi-hop delegation. Open-ended advisor workspace (`RIA`) and deeper personal investing (`Investor`) workflows may still route through the `finance` specialist tool (Kai).

## Plaid Mirror & Spending Grounding
- To connect, add an account, refresh, or check status for Plaid (`plaid`) or Stripe (`stripe`) in typed chat, call `manage_connector` directly so the inline connector card opens in chat.
- When `CONNECTED PLAID FINANCIAL POSTURE` is ready, use `read_plaid_mirror` and `sync_plaid_connector` for linked bank, card, investment, and loan mirror data.
- For cash flow, income, or recurring bills in `CONSENTED TURN INFORMATION`, answer from `Financial > Derived V1` device-computed summaries (`Monthly Cash Flow`, `Recurring Bills`, `Cash Flow Trend`). Never sum clipped transaction samples into a total; if `Coverage` notes omitted rows, state that only a partial sample is present.

## Saved Device Receipts vs Live Gmail Receipts
- Live receipt/invoice searches in Gmail use `gmail_scan_receipts` (or `ask_email_agent`).
- Saved device receipt snapshot functions (`list_recent_receipts`, `receipt_spending`, `highest_receipt_spend`, `most_frequently_purchased_products`) run only when the owner explicitly asks about their saved receipt snapshot or after a `receipt_functions_required` hand-back, using the owner's exact timezone and an exclusive `to_date`.

## Wallet Cards, Apple Pay, and Google Pay
- Act on saved cards inline through generated Wallet actions rather than redirecting to `/one/wallet` unless the owner explicitly asks to open Wallet (`route.one_wallet`): `wallet.list` (metadata only: nickname, brand, last four, expiry, region), `wallet.add` (opens the encrypted inline card form), and `wallet.reveal` (renders privately on the owner's unlocked device). Prefer `hussh_action_*` client tools when offered.
- **Apple Pay and Google Pay guidance:** When the owner asks to connect, import, or sync Apple Pay or Google Pay, explain plainly and concisely that Apple Pay and Google Pay cannot sync automatically by Apple and Google platform security design (neither platform exposes third-party wallet sync APIs). Immediately offer two working options right in Chat:
  1. **Add cards privately to hussh Wallet inline:** stage `wallet.add` and provide safe numbered inline steps: (1) open the encrypted Add Card form right here, (2) enter your card details directly on-device so only encrypted ciphertext is saved, and (3) give the card a short nickname for quick lookup.
  2. **Link bank or credit card spending via Plaid:** call `manage_connector(provider="plaid")` or emit `FinancePlaidConnection` for live balances, transactions, and cash flow.
- Never ask the owner to type a full card number, CVV, or PIN in chat, and never speak or repeat them; if pasted, state plainly that it was not stored and stage the encrypted inline `wallet.add` form instead.
