"""End-to-end backend regression tests covering all 3 final Finance QA reports."""

from __future__ import annotations

import pytest

from hushh_mcp.finance_import.asset_classification import (
    ASSET_BUCKET_LABELS,
    classify_holding_asset_bucket,
)
from hushh_mcp.finance_import.normalize_v2 import _allocation_mix_from_holdings
from hushh_mcp.one_adk import finance_live_valuation
from hushh_mcp.one_adk.finance_domain_toolset import _normalize_holding_row
from hushh_mcp.services.advisor_review_directory import format_numeric_fee_summary
from hushh_mcp.services.market_news_images import publisher_logo_url
from hushh_mcp.services.one_portfolio_review import (
    Allocation,
    PortfolioReview,
    ReviewInput,
    _has_factual_contradiction,
    _reconcile_contradiction,
)


def test_canonical_asset_classification_never_misclassifies_mcd_or_equities():
    assert classify_holding_asset_bucket(symbol="MCD", name="McDonald's Corp") == "equities"
    assert classify_holding_asset_bucket(symbol="CDNS", name="Cadence Design Systems") == "equities"
    assert classify_holding_asset_bucket(symbol="SPY", name="SPDR S&P 500 ETF Trust") == "equities"
    assert classify_holding_asset_bucket(symbol="NFLX", name="Netflix Inc") == "equities"
    assert (
        classify_holding_asset_bucket(symbol="BND", name="Vanguard Total Bond Market ETF")
        == "fixed_income"
    )
    assert (
        classify_holding_asset_bucket(symbol="", name="Brokered CD 5.10%", asset_type="CD")
        == "cash_equivalent"
        or classify_holding_asset_bucket(symbol="", name="Brokered CD 5.10%", asset_type="CD")
        == "fixed_income"
    )
    assert classify_holding_asset_bucket(symbol="SPAXX", name="Government Money Market") == (
        "cash_equivalent"
    )
    assert (
        classify_holding_asset_bucket(
            symbol=None,
            name="Pending Dividends Receivable",
            asset_type="Receivable",
        )
        == "receivables"
    )
    assert ASSET_BUCKET_LABELS["equities"] == "Equities"
    assert ASSET_BUCKET_LABELS["receivables"] == "Receivables"


def test_allocation_mix_includes_cash_and_receivables_summing_to_100():
    holdings = [
        {"symbol": "MCD", "name": "McDonald's Corp", "market_value": 60000.0},
        {"symbol": "BND", "name": "Vanguard Total Bond Market ETF", "market_value": 25000.0},
    ]
    rows = _allocation_mix_from_holdings(
        holdings,
        total_value=100000.0,
        cash_balance=10000.0,
        pending_receivables=5000.0,
    )
    by_bucket = {row["bucket"]: row for row in rows}
    assert by_bucket["equity"]["value"] == pytest.approx(60000.0)
    assert by_bucket["fixed_income"]["value"] == pytest.approx(25000.0)
    assert by_bucket["cash_equivalent"]["value"] == pytest.approx(10000.0)
    assert by_bucket["receivables"]["value"] == pytest.approx(5000.0)
    total_pct = sum(float(row["pct"]) for row in rows)
    assert total_pct == pytest.approx(100.0, abs=0.2)


def test_normalize_holding_row_preserves_null_ticker_holdings():
    row = _normalize_holding_row(
        {
            "symbol": None,
            "name": "Pending Dividends Receivable",
            "market_value": 1420.50,
            "asset_type": "Receivable",
        }
    )
    assert row is not None
    assert row["name"] == "Pending Dividends Receivable"
    assert row["market_value"] == pytest.approx(1420.50)


@pytest.mark.asyncio
async def test_live_valuation_supports_100_symbols_and_resorts_by_live_value(monkeypatch):
    assert finance_live_valuation.MAX_LIVE_SYMBOLS >= 100

    async def fake_quotes(symbols: list[str]) -> dict[str, dict[str, float]]:
        return {
            "NVDA": {"price": 180.0, "change_pct": 2.0, "as_of": "2026-12-27T10:00:00Z"},
            "AAPL": {"price": 90.0, "change_pct": -1.0, "as_of": "2026-12-27T10:00:00Z"},
        }

    monkeypatch.setattr(finance_live_valuation, "live_quotes", fake_quotes)

    mirror = {
        "holdings": [
            {
                "symbol": "AAPL",
                "name": "Apple Inc.",
                "quantity": 10,
                "price": 150.0,
                "market_value": 1500.0,
            },
            {
                "symbol": "NVDA",
                "name": "NVIDIA Corp",
                "quantity": 10,
                "price": 100.0,
                "market_value": 1000.0,
            },
        ]
    }
    priced = await finance_live_valuation.mark_mirror_live(mirror)
    symbols_ordered = [h["symbol"] for h in priced["holdings"]]
    assert symbols_ordered == ["NVDA", "AAPL"]
    assert priced["holdings"][0]["market_value"] == pytest.approx(1800.0)


def test_portfolio_review_contradiction_guard_rewrites_false_cap_claim():
    summary = ReviewInput(
        allow_model_processing=True,
        position_count=52,
        top_positions=[
            Allocation(name="LLY", percent=12.5),
            Allocation(name="NVDA", percent=9.1),
        ],
        allocation=[
            Allocation(name="Equities", percent=91.1),
            Allocation(name="Cash", percent=8.9),
        ],
        history_available=False,
        persona="balanced",
        persona_source="stated",
        horizon="long_term",
        loss_capacity="flexible",
        assessable=True,
    )
    contradictory = PortfolioReview(
        score=74,
        takeaway="Your portfolio is well spread out and no single holding exceeds 5% of total value.",
        reason="Balanced equity allocation with no single holding above 5%.",
        next_step="Review top concentration with an advisor.",
        advisor_reason="An advisor can help manage single-stock concentration.",
    )
    assert _has_factual_contradiction(summary, contradictory) is True
    fixed = _reconcile_contradiction(summary, contradictory)
    assert _has_factual_contradiction(summary, fixed) is False
    assert "LLY" in fixed.takeaway
    assert "12.5%" in fixed.takeaway


def test_advisor_fee_summary_never_fabricates_aum_estimates():
    summary = format_numeric_fee_summary(None, fee_structure=["Fee-only"])
    assert "0.85%" not in summary
    assert "1.10%" not in summary
    assert "Est." not in summary


def test_publisher_logo_url_falls_back_to_source_name_domain():
    logo = publisher_logo_url(
        "https://news.google.com/rss/articles/CBMiWWh0dHBzOi8vZXhhbXBsZS5jb20",
        source_name="Reuters",
    )
    assert logo is not None
    assert "reuters.com" in logo
