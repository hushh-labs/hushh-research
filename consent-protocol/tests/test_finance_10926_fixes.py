"""Regression tests for Issue #10926 P0 Finance fixes."""

from __future__ import annotations

import pytest
from fastapi import HTTPException

from api.routes.finance.stream import (
    _context_row_analyze_eligibility,
    _require_known_ticker_or_422,
    _resolve_symbol_eligibility,
)
from hushh_mcp.agents.finance.debate_engine import DebateEngine
from hushh_mcp.agents.finance.fundamental_agent import FundamentalInsight
from hushh_mcp.agents.finance.sentiment_agent import SentimentInsight
from hushh_mcp.agents.finance.valuation_agent import ValuationInsight
from hushh_mcp.market_data.history import (
    UnsupportedHistoryListing,
    require_us_equity_listing,
)
from hushh_mcp.one_adk.morphy_a2ui import build_verified_advisors_surface
from hushh_mcp.services.portfolio_import_service import PortfolioImportService


def test_us_history_listing_admits_stocks_etfs_and_mutual_funds() -> None:
    require_us_equity_listing(
        {"ticker": "TSLA", "currency": "USD", "instrument_type": "EQUITY", "exchange": "NMS"},
        "TSLA",
    )
    require_us_equity_listing(
        {"ticker": "SPY", "currency": "USD", "instrument_type": "ETF", "exchange": "PCX"},
        "SPY",
    )
    require_us_equity_listing(
        {"ticker": "VOO", "currency": "USD", "instrument_type": "ETF", "exchange": "NYSE ARCA"},
        "VOO",
    )
    require_us_equity_listing(
        {"ticker": "VFIAX", "currency": "USD", "instrument_type": "MUTUALFUND", "exchange": "MUTF"},
        "VFIAX",
    )
    with pytest.raises(UnsupportedHistoryListing):
        require_us_equity_listing(
            {"ticker": "SPY", "currency": "EUR", "instrument_type": "ETF", "exchange": "PCX"},
            "SPY",
        )


def test_stream_ticker_gate_and_eligibility_cover_all_security_types() -> None:
    for sym in ("TSLA", "SPY", "VOO", "QQQ", "VFIAX", "SCHD", "GLD", "CCL", "KO", "RELIANCE.NS"):
        assert _require_known_ticker_or_422(sym) == sym

    for bad in ("YOUR", "BUY", "SELL"):
        with pytest.raises(HTTPException) as exc_info:
            _require_known_ticker_or_422(bad)
        assert exc_info.value.status_code == 422

    eligible_etf, _ = _context_row_analyze_eligibility(
        {"symbol": "SPY", "security_listing_status": "non_sec_common_equity", "is_investable": True}
    )
    assert eligible_etf is True

    eligible_cash, reason_cash = _context_row_analyze_eligibility(
        {"symbol": "CASH", "is_cash_equivalent": True, "is_investable": False}
    )
    assert eligible_cash is False
    assert reason_cash == "excluded_cash"

    res = _resolve_symbol_eligibility(ticker="SPY", request_context={})
    assert res["symbol_eligibility"] is True


def test_debate_engine_respects_two_of_three_hold_majority_and_short_circuits() -> None:
    engine = DebateEngine(risk_profile="balanced")
    fundamental = FundamentalInsight(
        summary="Steady cash flows.",
        key_metrics={},
        quant_metrics={},
        business_moat="Strong brand.",
        financial_resilience="Solid balance sheet.",
        growth_efficiency="Moderate growth.",
        bull_case="Pricing power.",
        bear_case="Mature volume.",
        sources=["SEC"],
        confidence=0.72,
        recommendation="buy",
    )
    sentiment = SentimentInsight(
        summary="Neutral coverage.",
        sentiment_score=0.05,
        key_catalysts=[],
        news_highlights=[],
        sources=["News"],
        confidence=0.65,
        recommendation="neutral",
    )
    valuation = ValuationInsight(
        summary="Fairly valued.",
        valuation_metrics={},
        peer_comparison={},
        price_targets={},
        sources=["Market"],
        confidence=0.68,
        recommendation="fair",
    )

    decision, _ = engine._calculate_weighted_decision(fundamental, sentiment, valuation)
    assert decision == "hold"
    assert (
        engine._should_short_circuit_round2(
            fundamental_insight=fundamental,
            sentiment_insight=sentiment,
            valuation_insight=valuation,
        )
        is True
    )


def test_verified_advisors_surface_compact_table_fits_without_overflow() -> None:
    surface = build_verified_advisors_surface(
        advisors=[
            {
                "name": "Elena Vance, CFA",
                "firm": "Vance Capital Advisors",
                "specialties": ["Portfolio Management", "Retirement Planning"],
                "crd": "8841201",
                "fee_structure": None,
            }
        ]
    )
    table = next(
        comp for comp in surface["createSurface"]["components"] if comp["id"] == "advisor_table"
    )
    assert table["columns"] == ["Advisor", "Focus", "CRD", "Fees"]
    assert table["rows"][0][2] == "CRD 8841201"
    assert table["rows"][0][3] == "Form ADV"


def test_backend_portfolio_risk_bucket_matches_portfolio_posture() -> None:
    conservative_dividend = [
        {"symbol": sym, "name": sym, "market_value": 10000.0, "sector": sec, "asset_type": "equity"}
        for sym, sec in [
            ("JNJ", "Health Care"),
            ("PG", "Consumer Staples"),
            ("KO", "Consumer Staples"),
            ("VZ", "Communication Services"),
            ("T", "Communication Services"),
            ("DUK", "Utilities"),
        ]
    ]
    assert (
        PortfolioImportService._classify_portfolio_risk_bucket(conservative_dividend)
        == "conservative"
    )

    aggressive_growth = [
        {
            "symbol": sym,
            "name": sym,
            "market_value": 39000.0,
            "sector": "Technology",
            "asset_type": "equity",
        }
        for sym in (["TSLA", "NVDA", "META"] * 10)
    ]
    assert PortfolioImportService._classify_portfolio_risk_bucket(aggressive_growth) == "aggressive"

    fifty_two_equities = [
        {
            "symbol": "CCL" if i == 0 else ("GOOGL" if i % 2 == 0 else "MSFT"),
            "name": "Eq",
            "market_value": 17500.0,
            "asset_type": "equity",
        }
        for i in range(52)
    ]
    assert (
        PortfolioImportService._classify_portfolio_risk_bucket(fifty_two_equities) != "conservative"
    )


def test_project_advisors_state_accepts_fee_structure_list_without_crashing() -> None:
    from hushh_mcp.services.pod_data_door import project_advisors_state

    projected = project_advisors_state(
        {
            "setupStatus": {"ready": True},
            "advisors": [
                {
                    "personRef": "person_1",
                    "name": "Andrew Garrett Kirkland",
                    "firm": "Kirkland Advisory",
                    "crd": "6480964",
                    "verified": True,
                    "specialties": ["Portfolio Management", "Retirement Planning"],
                    "feeStructure": ["Fee-only", "AUM %"],
                    "bio": "Fiduciary RIA",
                }
            ],
            "activeRequests": [],
        }
    )
    assert len(projected["advisors"]) == 1
    assert projected["advisors"][0]["feeStructure"] == "Fee-only, AUM %"
    assert projected["advisors"][0]["firm"] == "Kirkland Advisory"


def test_derive_fair_value_reconciles_with_valuation_recommendation() -> None:
    from api.routes.finance.stream import _derive_fair_value

    label_over, score_over, gap_over = _derive_fair_value(
        price_targets={"base_case": 440.0},
        valuation_metrics={"pe_ratio": 404.0},
        valuation_recommendation="reduce",
        provider_snapshot={"last_price": 400.0, "currency": "USD"},
    )
    assert label_over == "Overvalued"
    assert score_over is not None and score_over <= 3.6
    assert gap_over == 10.0

    label_fair, score_fair, _ = _derive_fair_value(
        price_targets={"base_case": 85.0},
        valuation_metrics={"pe_ratio": 24.0},
        valuation_recommendation="hold",
        provider_snapshot={"last_price": 78.0, "currency": "USD"},
    )
    assert label_fair == "Fairly Valued"
    assert score_fair is not None and 4.2 <= score_fair <= 5.8


def test_fundamental_agent_detects_etf_and_avoids_degraded_flag() -> None:
    from hushh_mcp.agents.finance.fundamental_agent import FundamentalAgent

    agent = FundamentalAgent()
    assert agent._is_etf_or_fund_security("SPY", {}) is True
    assert agent._is_etf_or_fund_security("VFIAX", {}) is True
    assert agent._is_etf_or_fund_security("AAPL", {"sector": "Technology"}) is False

    etf = agent._build_etf_fund_analysis("SPY", {"price": 700.0, "52w_high": 715.0})
    assert etf["confidence"] >= 0.6
    assert "10-K" in etf["summary"]
    assert etf["key_metrics"]["security_structure"] == "ETF / Index Fund"


def test_optimizer_payload_includes_cash_balance_and_total_denominator() -> None:
    from hushh_mcp.one_adk.finance_domain_toolset import (
        _compute_portfolio_optimizer_payload,
        _normalize_financial_mirror,
    )

    mirror = _normalize_financial_mirror(
        {
            "currency": "USD",
            "cash_balance": 18450.25,
            "holdings": [
                {"symbol": "VOO", "name": "Vanguard S&P 500 ETF", "market_value": 300000.0},
                {
                    "symbol": "JNJ",
                    "name": "Johnson & Johnson",
                    "market_value": 91568.50,
                    "unrealized_gain_loss": -1452.0,
                    "unrealized_gain_loss_pct": -7.36,
                },
            ],
        }
    )
    assert mirror["cash_value"] == 18450.25
    assert mirror["total_value"] == 410018.75

    payload = _compute_portfolio_optimizer_payload(mirror, risk_profile="balanced")
    assert payload["total_value"] == 410018.75
    assert payload["cash_value"] == 18450.25
    assert abs(payload["cash_pct"] - 4.5) < 0.1
    cash_row = next(row for row in payload["health_radar"] if row["dimension"] == "Cash buffer")
    assert cash_row["detail"] == "4.5% cash"
    assert any(row["symbol"] == "JNJ" for row in payload["losers"])


def test_etf_committee_evidence_admits_spy_without_sec_10k_or_screening() -> None:
    from hushh_mcp.agents.finance.stock_committee_adk import assess_committee_evidence

    spy_dossier = {
        "ticker": "SPY",
        "is_etf_or_fund": True,
        "quote": {
            "symbol": "SPY",
            "name": "SPDR S&P 500 ETF Trust",
            "quote_type": "ETF",
            "price": 595.4,
            "week_52_high": 612.0,
            "week_52_low": 495.0,
        },
        "peer_quotes": {
            "VOO": {"symbol": "VOO", "price": 546.2},
            "IVV": {"symbol": "IVV", "price": 597.1},
        },
        "sec_facts": None,
        "screening": None,
        "news": [{"title": "S&P 500 ETF inflows accelerate into year-end"}],
    }
    evidence = assess_committee_evidence(spy_dossier)
    assert evidence["fundamental"]["available"] is True
    assert evidence["valuation"]["available"] is True
    assert evidence["sentiment"]["available"] is True

    empty_spy = assess_committee_evidence(
        {
            "ticker": "SPY",
            "is_etf_or_fund": True,
            "quote": None,
            "peer_quotes": {},
            "sec_facts": None,
            "screening": None,
            "news": [],
        }
    )
    assert empty_spy["fundamental"]["available"] is False
    assert "ETF quote" in str(empty_spy["fundamental"]["reason"])
    assert "10-K" not in str(empty_spy["fundamental"]["reason"])

    corp_without_sec = assess_committee_evidence(
        {
            "ticker": "TSLA",
            "is_etf_or_fund": False,
            "quote": {"symbol": "TSLA", "name": "Tesla, Inc.", "price": 349.0, "pe_ratio": 90.0},
            "peer_quotes": {},
            "sec_facts": None,
            "screening": None,
            "news": [{"title": "Tesla deliveries update"}],
        }
    )
    assert corp_without_sec["fundamental"]["available"] is False
    assert "SEC filing" in str(corp_without_sec["fundamental"]["reason"])


@pytest.mark.asyncio
async def test_fetch_shared_peer_quotes_seeds_etf_benchmark_peers_for_spy(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from hushh_mcp.agents.finance.stock_committee_adk import fetch_shared_peer_quotes
    from hushh_mcp.one_adk import finance_market_tools

    captured: list[list[str]] = []

    async def fake_get_market_quotes(tickers: list[str]) -> dict[str, object]:
        captured.append(list(tickers))
        return {
            "quotes": [{"ticker": sym, "price": 500.0 + idx} for idx, sym in enumerate(tickers)]
        }

    monkeypatch.setattr(finance_market_tools, "get_market_quotes", fake_get_market_quotes)
    peers = await fetch_shared_peer_quotes("SPY")
    assert captured and "VOO" in captured[0] and "IVV" in captured[0]
    assert "SPY" not in peers
    assert "VOO" in peers and peers["VOO"]["price"] > 0
