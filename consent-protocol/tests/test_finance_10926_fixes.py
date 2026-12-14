"""Regression tests for Issue #10926 P0 Finance fixes."""

from __future__ import annotations

import pytest
from fastapi import HTTPException

from api.routes.kai.stream import (
    _context_row_analyze_eligibility,
    _require_known_ticker_or_422,
    _resolve_symbol_eligibility,
)
from hushh_mcp.agents.kai.debate_engine import DebateEngine
from hushh_mcp.agents.kai.fundamental_agent import FundamentalInsight
from hushh_mcp.agents.kai.sentiment_agent import SentimentInsight
from hushh_mcp.agents.kai.valuation_agent import ValuationInsight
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
