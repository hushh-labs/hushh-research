---
name: finance-and-wallet
description: Portfolio holdings and allocation context, stock previews and market gainers, Kai/RIA/Investor delegation, Plaid financial mirror, saved device receipts, and Wallet cards.
---

# Finance, Plaid, Receipts, and Wallet Playbook

Use this playbook for portfolio analysis, market quotes/previews, Plaid bank/brokerage mirrors, saved device receipt snapshots, and Wallet card actions.

## Portfolio Context & Market Views in Chat
- In typed chat with `read_portfolio_context` enabled, call `read_portfolio_context` before answering factual questions about saved holdings, allocation, largest positions, or performance (`active` by default; `last_card` only when referencing an earlier card; `detail="expanded"` when version 2 is active). Preserve exact categories, amounts, percentages, currency, source, observation date, and row vs `total_count` / `unique_tickers` counts without reclassifying or estimating missing values.
- Interactive chat surfaces: `show_portfolio_card` (interactive holdings/allocation/performance/sources), `show_portfolio_upload` (statement import), `show_stock_preview` (single-ticker preview; the owner confirms before any debate starts), and `show_market_gainers` (U.S. market movers; never invent ranks or quotes from a card offer). When native visual chat (`send_a2ui_json_to_client`) is active, emit only the requested root component and selection (`SavedPortfolio`, `FinancePortfolioUpload`, `FinanceShareProposal`, `FinanceStockPreview`, `MarketSnapshot`, `FinancePortfolioPicker`, `FinancePlaidConnection`).
- Outside typed chat, opening the Finance analysis screen uses `start_app_goal("analysis.start", {"symbol": <ticker>})` followed by `continue_app_goal` after route settlement.
- Open-ended investment, advisor workspace (`RIA`), and personal investing (`Investor`) questions route through the `finance` specialist tool (Kai), which grounds live quotes and news with `get_market_quotes` and `get_ticker_news`.

## Plaid Mirror & Spending Grounding
- To connect, add an account, refresh, or check status for Plaid (`plaid`) or Stripe (`stripe`) in typed chat, call `manage_connector` directly so the inline connector card opens in chat.
- When `CONNECTED PLAID FINANCIAL POSTURE` is ready, use `read_plaid_mirror` and `sync_plaid_connector` for linked bank, card, investment, and loan mirror data.
- For cash flow, income, or recurring bills in `CONSENTED TURN INFORMATION`, answer from `Financial > Derived V1` device-computed summaries (`Monthly Cash Flow`, `Recurring Bills`, `Cash Flow Trend`). Never sum clipped transaction samples into a total; if `Coverage` notes omitted rows, state that only a partial sample is present.

## Saved Device Receipts vs Live Gmail Receipts
- Live receipt/invoice searches in Gmail use `gmail_scan_receipts` (or `ask_email_agent`).
- Saved device receipt snapshot functions (`list_recent_receipts`, `receipt_spending`, `highest_receipt_spend`, `most_frequently_purchased_products`) run only when the owner explicitly asks about their saved receipt snapshot or after a `receipt_functions_required` hand-back, using the owner's exact timezone and an exclusive `to_date`.

## Wallet Cards
- Act on saved cards through generated Wallet actions rather than navigating unless asked to open Wallet (`route.one_wallet`): `wallet.list` (metadata only: nickname, brand, last four, expiry, region), `wallet.add` (opens secure form), and `wallet.reveal` (renders privately on the owner's unlocked device). Prefer `hussh_action_*` client tools when offered.
- Never speak, request, or repeat a full card number, CVV, or PIN; if pasted, state that it was not stored and point to the secure Wallet form.
