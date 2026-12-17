# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Sub-15ms offline ONNX Finance semantic pre-router (strictly advisory, Principle 9).

Reuses the exact pinned BAAI/bge-small-en-v1.5 ONNX model already baked into
Dockerfile.pod for Email routing under HF_HUB_OFFLINE=1. Pre-warms bounded L2
finance-and-wallet guidance into Layer 3 volatile context, selects adaptive
ThinkingConfig depth, and cues strictly zero-LLM read-only prefetchers.

Principle 9 hard invariant:
- Never computes a user-facing answer.
- Never skips Root One or removes non-Finance tools (Mail, Calendar, Drive, Career).
- Never downloads weights at runtime or logs raw user prompt text.
- Import-safe with zero secrets so scripts/ops/bake_finance_router_vectors.py can
  run at Docker image build time.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import math
import os
import re
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import numpy as np

from hushh_mcp.services.email_oss.routing import (
    BAKED_MODEL_CACHE,
    MODEL_NAME,
    MODEL_REPOSITORY,
    MODEL_REVISION,
    get_shared_offline_bge_encoder,
)

MODEL_CACHE_DIR = BAKED_MODEL_CACHE
BAKED_VECTORS = "/opt/hushh/models/finance-router-vectors.v1.json"
BAKED_VECTORS_PATH = Path(BAKED_VECTORS)
BAKED_VECTORS_ENV = "HUSHH_FINANCE_ROUTER_VECTORS_PATH"
MAX_QUERY_CHARS = 4096
SOFT_TIMEOUT_MS = 40
FORMAT_VERSION = 1

ThinkingLevel = Literal["MINIMAL", "LOW", "MEDIUM", "HIGH"]
_THINKING_RANK: dict[ThinkingLevel, int] = {"MINIMAL": 0, "LOW": 1, "MEDIUM": 2, "HIGH": 3}


@dataclass(frozen=True)
class FinanceRouteSpec:
    route_id: str
    threshold: float
    thinking_level: ThinkingLevel
    layer3_slice: str
    prefetch_targets: tuple[str, ...]
    exemplars: tuple[str, ...]
    phase4_flywheel_only: bool = False


FINANCE_ROUTE_SPECS: tuple[FinanceRouteSpec, ...] = (
    FinanceRouteSpec(
        route_id="finance.market_quote",
        threshold=0.78,
        thinking_level="MINIMAL",
        layer3_slice=(
            "[PRE-WARMED L2 FINANCE SLICE: market_quote]\n"
            "Call get_market_quotes (ticker symbols only; pass ['SPY','QQQ','DIA','IWM'] for broad "
            "US market checks) and get_ticker_news for catalysts. For top gainers, losers, or market "
            "movers, call get_market_movers and cite ONLY tickers returned by the tool (never call "
            "google_search for movers). Report live spot price, today's percent change, valuation "
            "multiples when present, quote source, and timestamp; keep live spot prices strictly "
            "distinct from saved statement prices. In typed_chat when suggest_follow_ups is "
            "available and not waiting for confirmation or setup, end with suggest_follow_ups "
            "(2 concrete next steps)."
        ),
        prefetch_targets=("yahoo_quote_fast",),
        exemplars=(
            "What is NVDA trading at right now?",
            "Check the current stock price of AAPL and MSFT",
            "How is Nvidia stock doing today and what is the latest news?",
            "Show me today's top market gainers and losers",
            "Give me a live quote for GOOGL, AMZN, and META",
            "Why is Tesla stock moving up or down today?",
            "What is the S&P 500 and Nasdaq doing right now?",
            "Check live price and daily percent change for BRK.B",
            "Get current market prices for my watchlist tickers",
            "What happened to Apple shares in the market today?",
            "Pull real-time spot price for Costco and Johnson & Johnson",
            "How did US stocks open today across SPY and QQQ?",
            "Give me the latest price and news headlines for AMD",
            "Check market movers and active stocks today",
            "What is the current share price of VOO right now?",
            "Show live spot quote and valuation multiples for MSFT",
        ),
    ),
    FinanceRouteSpec(
        route_id="finance.stock_verdict_debate",
        threshold=0.80,
        thinking_level="LOW",
        layer3_slice=(
            "[PRE-WARMED L2 FINANCE SLICE: stock_verdict_debate]\n"
            "Answer ONLY the user's latest message; prior turns shown as a redacted portfolio "
            "placeholder were already answered and must never be re-answered or re-queried. "
            "Open Line 1 with a clear, decisive plain-English preliminary view (e.g. 'My view: "
            "Hold META. Do not chase today' or 'My view: Buy NVDA') — never refuse to give a "
            "directional view and never use internal card-tier labels like ACE, KING, QUEEN, or "
            "JACK. CRITICAL TOOL ORDER: ALWAYS call get_cached_stock_verdict (for BOTH tickers when "
            "comparing two stocks like NVDA vs AMD), get_market_quotes, and get_ticker_news FIRST "
            "BEFORE any read_portfolio_context call, because read_portfolio_context locks the rest "
            "of the turn read-only. Only AFTER market and verdict tools return, if checking whether "
            "the user owns the stock and read_portfolio_context is available, call "
            "read_portfolio_context(section='holdings', source='active', detail='expanded', "
            "ticker=<TICKER>) ALONE as your final tool call so your answer reconciles their exact "
            "shares, cost basis, and statement price against the live market quote (or states "
            "plainly 'Not held in your active portfolio'). Keep uploaded statement file prices "
            "strictly separate from live market spot prices and state breakeven percent when a "
            "held position is at a loss. Ground your view in live price, 52-week range, valuation "
            "multiples, fundamentals, risks, and staged pullback/entry levels; on comparisons "
            "always close with a clear side-by-side winner. Note briefly that this is a preliminary "
            "research view (not a completed 3-specialist committee debate or personal financial "
            "advice) and offer FinanceStockPreview for confirmation to run the full committee "
            "debate. In typed_chat when suggest_follow_ups is available and not waiting for "
            "confirmation or setup, ALWAYS end with suggest_follow_ups (2 concrete next steps)."
        ),
        prefetch_targets=("renaissance_verdict", "yahoo_quote_fast", "sec_cache_check"),
        exemplars=(
            "Is NVDA worth buying right now? Give me your investment verdict",
            "Run a full 3-specialist stock debate on Apple",
            "Should I buy, hold, or sell Microsoft stock?",
            "Analyze AAPL fundamental moat, sentiment, and DCF valuation",
            "Check the Renaissance quality tier and avoid-list status for TSLA",
            "Give me a deep stock research report on Amazon",
            "What is Kai's investment thesis and valuation call on GOOGL?",
            "Compare NVDA vs AMD fundamentals and valuation multiples",
            "Is Costco overvalued right now or a good long-term buy?",
            "Run the fundamental, sentiment, and valuation analysts on META",
            "Give me the bull and bear case for JNJ stock",
            "Does Berkshire Hathaway pass the quality investment screen?",
            "Should I add more NVDA at today's price?",
            "Evaluate the balance sheet resilience and free cash flow of MSFT",
            "What is the cached verdict and conviction tier for VOO?",
            "Debate whether to hold or trim my position in Netflix",
        ),
    ),
    FinanceRouteSpec(
        route_id="finance.portfolio_inspection",
        threshold=0.78,
        thinking_level="LOW",
        layer3_slice=(
            "[PRE-WARMED L2 FINANCE SLICE: portfolio_inspection]\n"
            "Answer ONLY the user's latest message; prior turns shown as a redacted portfolio "
            "placeholder were already answered and must never be re-answered or re-queried. "
            "Call read_portfolio_context ALONE as the final tool call of its turn with the exact "
            "requested section ('holdings', 'allocation', 'performance', or 'sources'), "
            "source='active', detail='expanded' before answering or offering upload — EXCEPT for "
            "sector allocation / sector breakdown questions, ALWAYS call section='holdings' so you "
            "receive every position and the canonical GICS equity sector breakdown. NEVER cite "
            "older portfolio totals or holdings from AGENT MEMORY when live portfolio results "
            "exist. Never claim the user has no portfolio unless read_portfolio_context returns "
            "unavailable. Preserve exact native currency, observation date, and totals; surface "
            "look-through ETF tech overlap, separate dollar vs percent losers with breakeven "
            "percent, flag synthetic QA test files honestly, never repeat prior turns in a "
            "multi-turn rollup, and in typed_chat (when suggest_follow_ups is available and not "
            "waiting for upload or confirmation) end with suggest_follow_ups (2 concrete next "
            "steps). Inline cards render below your text."
        ),
        prefetch_targets=("pod_pkm_portfolio",),
        exemplars=(
            "Show my top 5 holdings and portfolio value",
            "How is my investment portfolio performing since I bought it?",
            "What is my current asset allocation across equities and cash?",
            "Show my portfolio winners and losers",
            "How much cash do I have in my brokerage account?",
            "What is my biggest gain and biggest loss position?",
            "Break down my portfolio concentration and sector weights",
            "List all positions in my saved brokerage statement",
            "What is my total portfolio value and unrealized gain?",
            "How many shares of VOO and AAPL do I own?",
            "Check when my saved brokerage portfolio statement was last updated",
            "Switch my active portfolio source to my other statement",
            "Show my portfolio holdings card right here in chat",
            "What percentage of my portfolio is invested in tech stocks?",
            "Summarize my current holdings and cost basis",
            "Review my saved portfolio performance and cash cushion",
        ),
    ),
    FinanceRouteSpec(
        route_id="finance.portfolio_optimize",
        threshold=0.80,
        thinking_level="MEDIUM",
        layer3_slice=(
            "[PRE-WARMED L2 FINANCE SLICE: portfolio_optimize]\n"
            "When the live portfolio has not been decrypted yet in this session, call "
            "read_portfolio_context ALONE (section='holdings', source='active', detail='expanded') "
            "directly — it decrypts live holdings, returns deterministic optimizer analytics and "
            "canonical GICS sectors, automatically renders the inline Portfolio Health & Optimizer "
            "card, and locks the rest of the turn read-only (do NOT call run_portfolio_optimizer "
            "or any other tool afterward). Only call run_portfolio_optimizer directly when the "
            "portfolio was already decrypted earlier in this session. Treat live portfolio/optimizer "
            "tool figures as the SOLE authoritative source of truth — NEVER cite older portfolio "
            "totals, tickers, or losses from AGENT MEMORY or load_memory, and NEVER invent sample "
            "statements. Never offer FinancePortfolioUpload unless read_portfolio_context returns "
            "unavailable. Highlight look-through tech concentration and tax-aware rebalancing, "
            "separate biggest dollar losses vs worst percent losses, proactively offer "
            "prepare_advisor_review_brief right in chat (nothing shared without approval), and in "
            "typed_chat (when suggest_follow_ups is available and not waiting for approval or "
            "upload) end with suggest_follow_ups (2 steps)."
        ),
        prefetch_targets=("pod_pkm_portfolio", "advisors_feed"),
        exemplars=(
            "Optimize my portfolio and flag anything dragging my returns down",
            "Which losing holdings should I review or rebalance?",
            "Suggest replacement ideas for my underperforming stocks",
            "How can I improve my portfolio health score and reduce concentration risk?",
            "Build a minimal, standard, and maximal rebalancing plan for my holdings",
            "Diagnose what is hurting my portfolio returns right now",
            "Compare my top holdings against my risk profile and flag losers",
            "Help me rebalance my overweight tech allocation safely",
            "Show my portfolio health radar and optimization recommendations",
            "Flag my worst performing positions and prepare an advisor review brief",
            "How do I diversify my concentrated equity holdings?",
            "Check if my cash allocation is too high or too low for my risk profile",
            "Audit my losing stocks and suggest stronger quality replacements",
            "Give me a portfolio turnaround plan with tax-aware considerations",
            "What changes would raise my projected portfolio health score?",
            "Review my lagging holdings and match me with an advisor to discuss them",
        ),
    ),
    FinanceRouteSpec(
        route_id="finance.plaid_cashflow_nws",
        threshold=0.78,
        thinking_level="LOW",
        layer3_slice=(
            "[PRE-WARMED L2 FINANCE SLICE: plaid_cashflow_nws]\n"
            "Call read_plaid_financial_posture / read_plaid_mirror for linked bank balances, "
            "financial.derived_v1 monthly cash flow, recurring bills, and verbatim nws_report "
            "(never recompute Net Worth Score). When the owner asks how much cash they have or "
            "whether their cash covers a goal/purchase and Plaid returns connect_required or "
            "not_connected, ALWAYS ALSO call read_portfolio_context(section='holdings', "
            "source='active', detail='expanded') ALONE as your final tool call (when available) "
            "BEFORE answering so you report their exact saved brokerage cash balance and exact "
            "goal gap/surplus while noting no checking/savings bank is linked via Plaid yet, and "
            "offer manage_connector(provider='plaid') inline. When reporting cash, cash flow, or "
            "NWS in typed_chat with suggest_follow_ups available, end with suggest_follow_ups "
            "(2 steps)."
        ),
        prefetch_targets=("pod_pkm_plaid_nws",),
        exemplars=(
            "Show my linked bank balances and monthly cash flow",
            "What is my Net Worth Score and how is it calculated?",
            "Check my Plaid checking and savings accounts",
            "How much did I spend vs earn over the last 30 days?",
            "List my recurring bills and subscriptions from Plaid",
            "Connect my bank account via Plaid",
            "Refresh my linked Plaid bank and brokerage balances",
            "What is my liquidity runway and savings rate in my NWS report?",
            "Show my credit card balances and loan liabilities from Plaid",
            "Explain the factors contributing to my Net Worth Score",
            "How much liquid cash cushion do I have across my linked banks?",
            "Summarize my 30-day inflows and outflows from linked accounts",
            "Check my Plaid financial posture and debt-to-asset ratio",
            "Sync my bank accounts and update my net worth snapshot",
            "What are my biggest monthly recurring charges in Plaid?",
            "Show my linked bank cashflow card inline",
        ),
    ),
    FinanceRouteSpec(
        route_id="finance.statement_import",
        threshold=0.80,
        thinking_level="LOW",
        layer3_slice=(
            "[PRE-WARMED L2 FINANCE SLICE: statement_import]\n"
            "Keep brokerage statement import inline via FinancePortfolioUpload (supporting PDF, "
            "CSV, and XLSX statements plus 1-tap Plaid linking). Always call "
            "send_a2ui_json_to_client(component='FinancePortfolioUpload') "
            "in the same turn whenever the owner asks to upload or import a brokerage statement, "
            "before referring to the uploader below. Stage files via PodEncryptedArtifactService, "
            "preview holding diffs, and require explicit confirmation before committing to the "
            "owner's vault. Inline cards render below your text (never say 'card above')."
        ),
        prefetch_targets=("artifact_staging_slots",),
        exemplars=(
            "Import my brokerage statement PDF into my portfolio",
            "I want to upload a CSV or Excel file of my stock holdings",
            "Parse this Charles Schwab brokerage statement for me",
            "Upload my Fidelity or Robinhood portfolio export",
            "Add a new brokerage statement to update my holdings",
            "Replace my outdated 2021 statement with a fresh PDF upload",
            "How do I import my Zerodha or IBKR XLSX holdings spreadsheet?",
            "Open the portfolio statement upload card in chat",
            "Extract holdings and cash balance from my attached statement file",
            "Import my investment positions without leaving chat",
            "Update my portfolio by uploading my latest monthly statement",
            "Scan my brokerage statement image and preview the holdings diff",
            "Upload my Vanguard CSV holdings report",
            "Remove an old imported brokerage statement from my vault",
            "Import my retirement account statement PDF",
            "Let me upload a fresh brokerage statement or link Plaid",
        ),
    ),
    FinanceRouteSpec(
        route_id="finance.advisor_ria",
        threshold=0.78,
        thinking_level="MEDIUM",
        layer3_slice=(
            "[PRE-WARMED L2 FINANCE SLICE: advisor_ria]\n"
            "Answer ONLY the user's latest message; prior turns shown as a redacted portfolio "
            "placeholder were already answered and must never be re-answered or re-queried. "
            "Lead with the safety rule: nothing is shared or booked until the owner approves. "
            "CRITICAL TOOL ORDER: ALWAYS call get_advisor_setup_status, search_verified_advisors "
            "(ranked by persona, holdings, and locality), prepare_advisor_review_brief (with "
            "grounded snapshot, 7-day read-only revocable consent scope, what will/will not be "
            "shared, 6 questions, and a ready call script), read_advisor_brochure_fees, or "
            "propose_advisor_enquiry_or_booking FIRST BEFORE any read_portfolio_context call, "
            "because read_portfolio_context locks the rest of the turn read-only. Only AFTER "
            "advisor tools return, if you still need current vault holdings or losing positions "
            "for this reply, call read_portfolio_context(section='holdings', source='active', "
            "detail='expanded') ALONE as your final tool call. Explicitly list each matched "
            "advisor's full name, CRD number, and honest Form ADV fee disclosure with FINRA "
            "BrokerCheck and SEC IAPD links (never invent $0 minimums). In typed_chat when "
            "suggest_follow_ups is available and not waiting for confirmation, approval, or review "
            "action, end with suggest_follow_ups (2 steps)."
        ),
        prefetch_targets=("advisors_feed", "brochure_index"),
        exemplars=(
            "Find a verified financial advisor to review my portfolio",
            "Recommend a fiduciary RIA near me for tax and estate planning",
            "Search verified advisors and show their CRD numbers and fees",
            "Prepare an advisor review brief for my losing holdings",
            "Check this advisor's Form ADV Part 2A fee structure and minimum",
            "Book a consultation with a verified financial advisor",
            "Share my portfolio summary with my financial advisor",
            "Show advisors in my connections or nearby my zip code",
            "Compare verified wealth advisors and their AUM fee schedules",
            "Draft questions to ask a fiduciary advisor before booking",
            "Check my active advisor review requests and setup status",
            "Send an enquiry to a verified RIA in chat",
            "Verify an advisor's registration on FINRA BrokerCheck and SEC IAPD",
            "Who are the verified RIAs specializing in portfolio management?",
            "Show portfolios shared with me or share mine with an advisor",
            "Connect me with a fiduciary financial planner without leaving chat",
        ),
    ),
    FinanceRouteSpec(
        route_id="finance.wallet_cards",
        threshold=0.82,
        thinking_level="MINIMAL",
        layer3_slice=(
            "[PRE-WARMED L2 FINANCE SLICE: wallet_cards]\n"
            "Act on saved Wallet cards inline via wallet.list, wallet.add, and wallet.reveal "
            "directives (never request or repeat full PAN, CVV, or PIN in chat). For Apple Pay "
            "or Google Pay sync requests, state plainly they cannot auto-sync by platform "
            "security design and offer inline wallet.add + Plaid bank linking."
        ),
        prefetch_targets=(),  # Hard invariant: card metadata is NEVER pre-loaded.
        exemplars=(
            "Show my saved cards in hussh Wallet",
            "Add a new credit card to my private Wallet",
            "Can I connect or sync Apple Pay with hussh?",
            "How do I import my cards from Google Pay?",
            "Reveal my saved Chase Sapphire card details securely",
            "List the credit and debit cards stored in my Wallet",
            "I want to save a card nickname and expiry in my encrypted Wallet",
            "Why can't hussh sync my Apple Wallet passes automatically?",
            "Open the encrypted add card form right here in chat",
            "Check which cards I have stored in my hussh Wallet",
            "Show card metadata like brand and last four digits from my Wallet",
            "Help me add my Amex card safely to Wallet",
            "Does hussh integrate with Apple Pay or Google Wallet?",
            "Open Wallet to view my saved payment cards",
            "Can I link my Apple Pay transactions or add cards manually?",
            "Reveal the card number for my travel card on my unlocked device",
        ),
    ),
    FinanceRouteSpec(
        route_id="finance.earnings",
        threshold=0.80,
        thinking_level="LOW",
        layer3_slice=(
            "[PRE-WARMED L2 FINANCE SLICE: earnings]\n"
            "Check upcoming corporate earnings dates, EPS estimates, and recent earnings "
            "surprises for requested tickers or the owner's active portfolio holdings using "
            "EarningsToolset, citing exact report dates and consensus figures."
        ),
        prefetch_targets=("earnings_calendar",),
        exemplars=(
            "When is NVDA reporting earnings next?",
            "Which stocks in my portfolio have upcoming earnings this month?",
            "Show the latest quarterly earnings results and EPS surprise for AAPL",
            "Give me the earnings calendar for my top holdings",
            "Did Microsoft beat revenue and EPS estimates last quarter?",
            "What are the upcoming earnings dates for big tech stocks?",
            "Summarize Amazon's most recent earnings call highlights",
            "Check if any of my holdings report earnings this week",
            "What is Wall Street expecting for Tesla's next quarterly earnings?",
            "Show earnings dates and guidance updates for GOOGL and META",
            "Prepare an earnings preview for my portfolio companies",
            "When is Apple's next quarterly financial results release?",
            "Track upcoming earnings announcements for my watchlist",
            "How did NVIDIA perform on its last earnings report?",
            "Check corporate earnings schedule for US holdings this quarter",
            "Remind me which stocks I own have earnings coming up soon",
        ),
    ),
    FinanceRouteSpec(
        route_id="finance.cross_domain_money",
        threshold=0.80,
        thinking_level="MEDIUM",
        layer3_slice=(
            "[PRE-WARMED L2 FINANCE SLICE: cross_domain_money]\n"
            "Join ONLY sources already consented and active on this turn: saved holdings/Plaid "
            "cash flow, Mail receipts/bills (when Gmail reads are active), Drive brokerage PDFs "
            "(when Drive is active), and Calendar advisor/earnings reminders (when Calendar is "
            "active). Never claim data from any unconnected source."
        ),
        prefetch_targets=("pod_pkm_portfolio", "pod_pkm_plaid_nws"),
        exemplars=(
            "Give me a weekly money briefing across my bills, bank cash flow, and portfolio",
            "Compare my upcoming email bills and invoices against my Plaid cash cushion",
            "Check my Gmail receipts and Plaid recurring bills for subscription creep",
            "Find brokerage statements in my Google Drive and compare with my portfolio",
            "Prepare me for tomorrow's calendar meeting with my financial advisor",
            "Cross-check my upcoming earnings calendar with my holdings and cash balance",
            "What bills are due this week in my email vs my checking account balance?",
            "Audit my monthly spending across Gmail receipts and linked bank accounts",
            "Combine my portfolio performance, cash runway, and upcoming bills this month",
            "Check if I have any brokerage PDFs in Drive newer than my saved statement",
            "Review my weekly financial obligations across mail, calendar, and bank accounts",
            "Summarize my total money picture: holdings, cashflow, bills, and advisor prep",
            "Do I have enough liquid cash in Plaid to cover my emailed invoices this week?",
            "Prep an agenda from my portfolio losers for my scheduled RIA call on Calendar",
            "Check my Drive tax and brokerage files alongside my current holdings",
            "Build my weekly personal CFO summary from my consented accounts",
        ),
        phase4_flywheel_only=True,
    ),
)

FINANCE_ROUTES_BY_ID: dict[str, FinanceRouteSpec] = {
    spec.route_id: spec for spec in FINANCE_ROUTE_SPECS
}
FINANCE_ROUTE_EXEMPLARS: dict[str, tuple[str, ...]] = {
    spec.route_id: spec.exemplars for spec in FINANCE_ROUTE_SPECS
}

_DEBATE_CUE_RE = re.compile(
    r"\b(debate|deep\s+dive|bull\s+and\s+bear|3[- ]?specialist|committee|full\s+analysis|dcf)\b",
    re.IGNORECASE,
)
_EXPLICIT_TICKER_RE = re.compile(r"\$([A-Z]{1,5}(?:\.[A-Z])?)\b|\b([A-Z]{2,5}(?:\.[A-Z])?)\b")
_TICKER_STOPWORDS: frozenset[str] = frozenset(
    {
        "A",
        "AI",
        "ALL",
        "AM",
        "AN",
        "AND",
        "API",
        "ARE",
        "AS",
        "AT",
        "AUM",
        "BE",
        "BY",
        "CAN",
        "CFO",
        "CRD",
        "CSV",
        "CVV",
        "DCF",
        "DO",
        "EPS",
        "ETF",
        "FINRA",
        "FOR",
        "GET",
        "HAS",
        "HOW",
        "IAPD",
        "IF",
        "IN",
        "INR",
        "IS",
        "IT",
        "ME",
        "MY",
        "NO",
        "NOT",
        "NWS",
        "OF",
        "ON",
        "ONE",
        "OR",
        "PAN",
        "PAY",
        "PDF",
        "PIN",
        "PM",
        "RIA",
        "SEC",
        "SHOW",
        "SO",
        "TAX",
        "THE",
        "TO",
        "UP",
        "US",
        "USA",
        "USD",
        "VS",
        "WHAT",
        "WHO",
        "WHY",
        "WITH",
        "XLSX",
        "YOU",
        "YOUR",
    }
)


def extract_public_tickers(query: str, *, limit: int = 5) -> tuple[str, ...]:
    """Extract bounded public ticker candidates from a query without private lookups."""
    if not isinstance(query, str) or not query.strip():
        return ()
    seen: dict[str, None] = {}
    for match in _EXPLICIT_TICKER_RE.finditer(query[:MAX_QUERY_CHARS]):
        raw = match.group(1) or match.group(2) or ""
        sym = raw.strip().upper()
        if not sym or sym in _TICKER_STOPWORDS:
            continue
        # Only accept dollar-prefixed 1-char tickers or 2-5 char uppercase tokens.
        if len(sym) == 1 and not match.group(1):
            continue
        seen.setdefault(sym, None)
        if len(seen) >= limit:
            break
    return tuple(seen)


def exemplars_digest() -> str:
    """Deterministic SHA-256 digest of all curated route exemplars and thresholds."""
    canonical = json.dumps(
        [
            {
                "route_id": spec.route_id,
                "threshold": spec.threshold,
                "exemplars": list(spec.exemplars),
            }
            for spec in FINANCE_ROUTE_SPECS
        ],
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _normalize_matrix(raw_vectors: list[list[float]] | np.ndarray) -> np.ndarray:
    matrix = np.asarray(raw_vectors, dtype=np.float32)
    if matrix.ndim != 2 or matrix.shape[0] == 0 or not np.isfinite(matrix).all():
        raise ValueError("Finance router vectors must be a finite 2D matrix")
    norms = np.linalg.norm(matrix, axis=1, keepdims=True)
    norms = np.where(norms > 1e-12, norms, 1.0)
    return (matrix / norms).astype(np.float32, copy=False)


def _artifact_checksum(payload_without_checksum: dict[str, Any]) -> str:
    canonical = json.dumps(payload_without_checksum, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def write_baked_finance_vectors(
    path: Path,
    *,
    vectors_by_route: dict[str, list[list[float]]],
) -> str:
    """Write normalized float32 Finance route vectors atomically with SHA-256 checksum."""
    route_ids: list[str] = []
    flat_vectors: list[list[float]] = []
    for spec in FINANCE_ROUTE_SPECS:
        vecs = vectors_by_route.get(spec.route_id)
        if not vecs or len(vecs) != len(spec.exemplars):
            raise ValueError(f"Missing or mismatched vectors for route {spec.route_id}")
        normed = _normalize_matrix(vecs)
        for row in normed.tolist():
            route_ids.append(spec.route_id)
            flat_vectors.append([round(float(v), 6) for v in row])

    body: dict[str, Any] = {
        "format_version": FORMAT_VERSION,
        "model_name": MODEL_NAME,
        "model_repository": MODEL_REPOSITORY,
        "model_revision": MODEL_REVISION,
        "exemplars_sha256": exemplars_digest(),
        "count": len(flat_vectors),
        "dim": len(flat_vectors[0]) if flat_vectors else 0,
        "route_ids": route_ids,
        "vectors": flat_vectors,
    }
    checksum = _artifact_checksum(body)
    envelope = {**body, "artifact_sha256": checksum}
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(envelope, separators=(",", ":")), encoding="utf-8")
    tmp.replace(path)
    return checksum


@dataclass(frozen=True)
class BakedFinanceVectors:
    route_ids: tuple[str, ...]
    matrix: np.ndarray  # shape (N, D), float32 L2-normalized
    artifact_sha256: str


def load_baked_finance_vectors(path: Path | None = None) -> BakedFinanceVectors | None:
    """Load and SHA-256-verify baked Finance route vectors; return None on any mismatch."""
    target = path or Path(os.getenv(BAKED_VECTORS_ENV) or BAKED_VECTORS)
    try:
        raw = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(raw, dict):
        return None
    expected_sha = raw.get("artifact_sha256")
    if not isinstance(expected_sha, str) or not expected_sha:
        return None
    body = {k: v for k, v in raw.items() if k != "artifact_sha256"}
    if _artifact_checksum(body) != expected_sha:
        return None
    if (
        body.get("format_version") != FORMAT_VERSION
        or body.get("model_name") != MODEL_NAME
        or body.get("model_revision") != MODEL_REVISION
        or body.get("exemplars_sha256") != exemplars_digest()
    ):
        return None
    route_ids = body.get("route_ids")
    vectors = body.get("vectors")
    if (
        not isinstance(route_ids, list)
        or not isinstance(vectors, list)
        or len(route_ids) != len(vectors)
        or not route_ids
    ):
        return None
    try:
        matrix = _normalize_matrix(vectors)
    except ValueError:
        return None
    return BakedFinanceVectors(
        route_ids=tuple(str(r) for r in route_ids),
        matrix=matrix,
        artifact_sha256=expected_sha,
    )


@dataclass(frozen=True)
class FinancePreRouteDecision:
    route_id: str
    matched_routes: tuple[str, ...]
    score: float
    threshold: float
    thinking_level: ThinkingLevel | Literal["default"]
    layer3_slice: str
    prefetch_targets: tuple[str, ...]
    extracted_tickers: tuple[str, ...]
    elapsed_ms: float
    fallback_reason: Literal["low_confidence", "input_bounds", "timeout", "unavailable"] | None = (
        None
    )

    @property
    def matched(self) -> bool:
        return self.route_id != "none" and self.fallback_reason is None


def _no_match(
    started: float,
    reason: Literal["low_confidence", "input_bounds", "timeout", "unavailable"],
    *,
    best_score: float = 0.0,
) -> FinancePreRouteDecision:
    return FinancePreRouteDecision(
        route_id="none",
        matched_routes=(),
        score=round(min(1.0, max(0.0, best_score)), 4),
        threshold=0.0,
        thinking_level="default",
        layer3_slice="",
        prefetch_targets=(),
        extracted_tickers=(),
        elapsed_ms=round((time.perf_counter() - started) * 1000.0, 2),
        fallback_reason=reason,
    )


class FinanceSemanticPreRouter:
    """Strictly advisory sub-15ms offline ONNX cosine router over baked Finance exemplars."""

    def __init__(
        self,
        *,
        encoder: Any | None = None,
        baked_vectors: BakedFinanceVectors | None = None,
        vectors_path: Path | None = None,
        soft_timeout_ms: float = SOFT_TIMEOUT_MS,
    ) -> None:
        self._encoder = encoder
        self._baked = baked_vectors
        self._vectors_path = vectors_path
        self._soft_timeout_ms = max(5.0, float(soft_timeout_ms))
        self._lock = threading.Lock()

    def _ensure_ready(self) -> tuple[Any, BakedFinanceVectors]:
        with self._lock:
            encoder = self._encoder or get_shared_offline_bge_encoder()
            self._encoder = encoder
            if self._baked is None:
                loaded = load_baked_finance_vectors(self._vectors_path)
                if loaded is None:
                    # Live build from curated exemplars if baked JSON is absent (e.g. unit tests).
                    route_ids: list[str] = []
                    texts: list[str] = []
                    for spec in FINANCE_ROUTE_SPECS:
                        for utt in spec.exemplars:
                            route_ids.append(spec.route_id)
                            texts.append(utt)
                    raw_vecs = encoder(texts)
                    matrix = _normalize_matrix(raw_vecs)
                    loaded = BakedFinanceVectors(
                        route_ids=tuple(route_ids),
                        matrix=matrix,
                        artifact_sha256="in_memory",
                    )
                self._baked = loaded
            return self._encoder, self._baked

    def classify_sync(
        self,
        query: str,
        *,
        allow_phase4_flywheel: bool = False,
    ) -> FinancePreRouteDecision:
        started = time.perf_counter()
        if not isinstance(query, str) or not query.strip():
            return _no_match(started, "input_bounds")
        bounded_query = query.strip()[:MAX_QUERY_CHARS]
        try:
            encoder, baked = self._ensure_ready()
            raw_query_vec = encoder([bounded_query])
            q_vec = _normalize_matrix(raw_query_vec)[0]
            scores = baked.matrix @ q_vec
        except Exception:  # noqa: BLE001 - advisory router falls back cleanly to OneSkillToolset
            return _no_match(started, "unavailable")

        best_per_route: dict[str, float] = {}
        for route_id, raw_score in zip(baked.route_ids, scores.tolist(), strict=True):
            if not math.isfinite(raw_score):
                continue
            val = min(1.0, max(0.0, float(raw_score)))
            prev = best_per_route.get(route_id)
            if prev is None or val > prev:
                best_per_route[route_id] = val

        matched_specs: list[tuple[float, FinanceRouteSpec]] = []
        overall_best = max(best_per_route.values(), default=0.0)
        for spec in FINANCE_ROUTE_SPECS:
            if spec.phase4_flywheel_only and not allow_phase4_flywheel:
                continue
            score = best_per_route.get(spec.route_id, 0.0)
            if score >= spec.threshold:
                matched_specs.append((score, spec))

        if not matched_specs:
            return _no_match(started, "low_confidence", best_score=overall_best)

        matched_specs.sort(key=lambda item: item[0], reverse=True)
        top_score, primary = matched_specs[0]

        # Compound query support: pick the highest thinking tier among matched routes,
        # upgrade stock_verdict_debate to MEDIUM on explicit full-debate phrasing,
        # combine bounded Layer-3 slices (max 2), and merge zero-LLM prefetch targets.
        thinking: ThinkingLevel = primary.thinking_level
        for _, spec in matched_specs[1:]:
            if _THINKING_RANK[spec.thinking_level] > _THINKING_RANK[thinking]:
                thinking = spec.thinking_level
        if (
            any(spec.route_id == "finance.stock_verdict_debate" for _, spec in matched_specs)
            and _DEBATE_CUE_RE.search(bounded_query)
            and _THINKING_RANK["MEDIUM"] > _THINKING_RANK[thinking]
        ):
            thinking = "MEDIUM"

        slices = [spec.layer3_slice for _, spec in matched_specs[:2]]
        prefetch_targets = tuple(
            dict.fromkeys(
                target for _, spec in matched_specs[:2] for target in spec.prefetch_targets
            )
        )
        tickers = (
            extract_public_tickers(bounded_query)
            if any(
                t in prefetch_targets
                for t in ("yahoo_quote_fast", "renaissance_verdict", "sec_cache_check")
            )
            else ()
        )
        return FinancePreRouteDecision(
            route_id=primary.route_id,
            matched_routes=tuple(spec.route_id for _, spec in matched_specs),
            score=round(top_score, 4),
            threshold=primary.threshold,
            thinking_level=thinking,
            layer3_slice="\n\n".join(slices),
            prefetch_targets=prefetch_targets,
            extracted_tickers=tickers,
            elapsed_ms=round((time.perf_counter() - started) * 1000.0, 2),
            fallback_reason=None,
        )

    async def classify(
        self,
        query: str,
        *,
        allow_phase4_flywheel: bool = False,
    ) -> FinancePreRouteDecision:
        """Run offline ONNX classification off the event loop within SOFT_TIMEOUT_MS."""
        started = time.perf_counter()
        if not isinstance(query, str) or not query.strip():
            return _no_match(started, "input_bounds")
        try:
            return await asyncio.wait_for(
                asyncio.to_thread(
                    self.classify_sync,
                    query,
                    allow_phase4_flywheel=allow_phase4_flywheel,
                ),
                timeout=self._soft_timeout_ms / 1000.0,
            )
        except TimeoutError:
            return _no_match(started, "timeout")
        except Exception:  # noqa: BLE001
            return _no_match(started, "unavailable")


_DEFAULT_ROUTER: FinanceSemanticPreRouter | None = None
_DEFAULT_ROUTER_LOCK = threading.Lock()


def get_finance_semantic_prerouter() -> FinanceSemanticPreRouter:
    """Return the process-singleton FinanceSemanticPreRouter."""
    global _DEFAULT_ROUTER
    with _DEFAULT_ROUTER_LOCK:
        if _DEFAULT_ROUTER is None:
            _DEFAULT_ROUTER = FinanceSemanticPreRouter()
        return _DEFAULT_ROUTER


__all__ = [
    "BAKED_VECTORS",
    "BAKED_VECTORS_ENV",
    "BAKED_VECTORS_PATH",
    "BakedFinanceVectors",
    "FINANCE_ROUTES_BY_ID",
    "FINANCE_ROUTE_EXEMPLARS",
    "FINANCE_ROUTE_SPECS",
    "FinancePreRouteDecision",
    "FinanceRouteSpec",
    "FinanceSemanticPreRouter",
    "MAX_QUERY_CHARS",
    "MODEL_CACHE_DIR",
    "MODEL_NAME",
    "MODEL_REPOSITORY",
    "MODEL_REVISION",
    "SOFT_TIMEOUT_MS",
    "exemplars_digest",
    "extract_public_tickers",
    "get_finance_semantic_prerouter",
    "load_baked_finance_vectors",
    "write_baked_finance_vectors",
]
