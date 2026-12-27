"""End-to-end backend regression tests covering all 3 final Finance QA reports."""

from __future__ import annotations

from unittest.mock import AsyncMock

import pytest

from hushh_mcp.finance_import.asset_classification import (
    ASSET_BUCKET_LABELS,
    classify_holding_asset_bucket,
)
from hushh_mcp.finance_import.normalize_v2 import _allocation_mix_from_holdings
from hushh_mcp.market_data.ports import MarketDataRequest
from hushh_mcp.one_adk import finance_live_valuation
from hushh_mcp.one_adk.finance_domain_toolset import _normalize_holding_row
from hushh_mcp.services.advisor_review_directory import format_numeric_fee_summary
from hushh_mcp.services.legacy_market_data_adapter import LegacyMarketDataAdapter
from hushh_mcp.services.market_news_images import publisher_logo_url
from hushh_mcp.services.one_portfolio_review import (
    Allocation,
    PortfolioReview,
    ReviewInput,
    _generate_review,
    _has_factual_contradiction,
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


@pytest.mark.asyncio
async def test_us_daily_history_1y_preserves_more_than_32_points_and_1mo_stays_capped(monkeypatch):
    from api.routes.finance import market_insights, price_history
    from hushh_mcp.operons.finance import fetchers

    # 120 observed daily closes (well above the 32-point 1mo cap and below 260-point 1y cap)
    base_ts = 1_700_000_000
    observations = [
        {"t": float(base_ts + idx * 86400), "p": 100.0 + idx * 0.5} for idx in range(120)
    ]
    seen_ranges: list[str] = []

    async def fake_yahoo_quotes(symbols: list[str], *, range_period: str = "1d"):
        seen_ranges.append(range_period)
        return [
            {
                "ticker": symbols[0],
                "currency": "USD",
                "instrument_type": "EQUITY",
                "exchange": "NASDAQ",
                "sparkline_points": list(observations),
                "fetched_at": "2026-12-27T16:00:00Z",
                "source": "Yahoo Chart (Batch)",
            }
        ]

    monkeypatch.setattr(fetchers, "_fetch_yahoo_quotes", fake_yahoo_quotes)

    adapter = LegacyMarketDataAdapter()
    one_year_snapshot = await adapter.fetch(
        MarketDataRequest("daily_history", ("AAPL",), days_back=365, require_us_listing=True)
    )
    assert seen_ranges[-1] == "1y"
    assert len(one_year_snapshot["points"]) == 120

    one_month_snapshot = await adapter.fetch(
        MarketDataRequest("daily_history", ("AAPL",), days_back=30, require_us_listing=True)
    )
    assert seen_ranges[-1] == "1mo"
    assert len(one_month_snapshot["points"]) == 32

    # End-to-end route check: 1y and 1mo must use distinct cache keys and enforce 260 vs 32 caps.
    seen_cache_keys: list[str] = []

    async def passthrough_cache(*, key: str, fetcher, **kwargs):
        seen_cache_keys.append(key)
        return await fetcher(), False, None, None, False

    monkeypatch.setattr(market_insights, "_get_or_refresh_public_module", passthrough_cache)

    res_1y = await price_history.get_stock_price_history(
        user_id="user-1",
        symbol="AAPL",
        firebase_uid="user-1",
        market="US",
        period="1y",
    )
    res_1mo = await price_history.get_stock_price_history(
        user_id="user-1",
        symbol="AAPL",
        firebase_uid="user-1",
        market="US",
        period="1mo",
    )
    assert len(res_1y["points"]) == 120
    assert len(res_1mo["points"]) == 32
    assert seen_cache_keys[0].endswith(":1y")
    assert seen_cache_keys[1].endswith(":1mo")
    assert seen_cache_keys[0] != seen_cache_keys[1]


@pytest.mark.asyncio
async def test_portfolio_review_contradiction_retries_and_fails_closed(monkeypatch, caplog):
    from hushh_mcp.hushh_adk import single_turn

    summary = ReviewInput(
        allow_model_processing=True,
        position_count=52,
        top_positions=[
            Allocation(name="LLY", percent=25.0),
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
    # Mixed true/false pair (40% is true for a 25% holding; 10% is false) + near-160-char takeaway.
    mixed_contradiction = {
        "score": 74,
        "takeaway": (
            "Your diversified portfolio stays balanced where no single position exceeds 40% "
            "and no single holding exceeds 10% across your equity sleeves today."
        ),
        "reason": "Balanced equity mix with no single holding above 10% of total assets.",
        "next_step": "Review top concentration with an advisor.",
        "advisor_reason": "An advisor can help manage single-stock concentration.",
    }
    true_claim_only = {
        "score": 74,
        "takeaway": "Broadly spread portfolio where no single position exceeds 40% of total value.",
        "reason": "LLY leads at 25.0%, staying below the 40% cap while equity share is high.",
        "next_step": "Review whether 25.0% in LLY fits your target.",
        "advisor_reason": None,
    }
    assert (
        _has_factual_contradiction(summary, PortfolioReview.model_validate(mixed_contradiction))
        is True
    )
    assert (
        _has_factual_contradiction(summary, PortfolioReview.model_validate(true_claim_only))
        is False
    )

    monkeypatch.setattr(single_turn, "build_single_turn_agent", lambda *args, **kwargs: object())
    monkeypatch.setattr(
        "hushh_mcp.services.one_portfolio_review._load_portfolio_review_gene",
        lambda: object(),
    )

    token = "synthetic"
    # Case 1: Both attempts contradict -> fail closed with explicit ValueError and warning logs.
    run = AsyncMock(side_effect=[mixed_contradiction, mixed_contradiction])
    monkeypatch.setattr(single_turn, "run_single_turn", run)
    check_current = AsyncMock()
    with (
        caplog.at_level("WARNING"),
        pytest.raises(ValueError, match="contradictory portfolio review"),
    ):
        await _generate_review(
            summary,
            prompt='{"saved_portfolio_summary":{}}',
            user_id="owner-1",
            consent_token=token,
            check_current=check_current,
        )
    assert run.await_count == 2
    retry_prompt = run.await_args_list[1].kwargs["prompt_parts"]
    assert isinstance(retry_prompt, list)
    assert "25.0%" in retry_prompt[1]
    assert "portfolio_review.factual_contradiction_retry" in caplog.text
    assert "portfolio_review.factual_contradiction_rejected" in caplog.text

    # Case 2: True threshold claim (40% when largest is 25%) passes untouched on first attempt.
    run_true = AsyncMock(side_effect=[true_claim_only])
    monkeypatch.setattr(single_turn, "run_single_turn", run_true)
    accepted_true = await _generate_review(
        summary,
        prompt='{"saved_portfolio_summary":{}}',
        user_id="owner-1",
        consent_token=token,
        check_current=AsyncMock(),
    )
    assert run_true.await_count == 1
    assert accepted_true.takeaway == true_claim_only["takeaway"]

    # Case 3: Contradiction on attempt 0 followed by consistent response on attempt 1 succeeds verbatim.
    run_recover = AsyncMock(side_effect=[mixed_contradiction, true_claim_only])
    monkeypatch.setattr(single_turn, "run_single_turn", run_recover)
    recovered = await _generate_review(
        summary,
        prompt='{"saved_portfolio_summary":{}}',
        user_id="owner-1",
        consent_token=token,
        check_current=AsyncMock(),
    )
    assert run_recover.await_count == 2
    assert recovered.takeaway == true_claim_only["takeaway"]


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
