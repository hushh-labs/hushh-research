"""Backend regression tests for the 10-section Finance testing report."""

from __future__ import annotations

import pytest

from api.routes.finance.market_insights import _fallback_recommendation_from_quote
from hushh_mcp.integrations.plaid.config import PlaidRuntimeConfig
from hushh_mcp.market_data.india_market import build_india_sectors
from hushh_mcp.one_adk import finance_live_valuation, finance_market_tools
from hushh_mcp.one_adk.morphy_a2ui import build_portfolio_upload_surface
from hushh_mcp.one_adk.native_chat_output import project_post_tool_a2ui_surfaces


def test_plaid_default_brand_is_hussh_one(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PLAID_CLIENT_NAME", raising=False)
    assert PlaidRuntimeConfig.from_env().client_name == "Hussh One"
    monkeypatch.setenv("PLAID_CLIENT_NAME", "AgentOne")
    assert PlaidRuntimeConfig.from_env().client_name == "Hussh One"


def test_india_sector_reconciles_with_index_quotes() -> None:
    sector_quotes = {
        "^NSEBANK": {
            "sparkline_points": [
                {"t": 1766500000, "p": 50000.0},
                {"t": 1766586400, "p": 49500.0},
            ]
        },
        "^CNXIT": {
            "sparkline_points": [
                {"t": 1766500000, "p": 40000.0},
                {"t": 1766586400, "p": 40400.0},
            ]
        },
    }
    index_quotes = {
        "^NSEBANK": {
            "price": 50500.0,
            "change_percent": 1.25,
            "quoted_at": "2026-12-24T10:00:00+00:00",
        }
    }
    rows, _ = build_india_sectors(sector_quotes, index_quotes=index_quotes)
    bank = next(row for row in rows if row["symbol"] == "^NSEBANK")
    assert bank["change_pct"] == pytest.approx(1.25)
    assert bank["period_end"] == "2026-12-24"


def test_stale_closed_quote_never_says_today() -> None:
    rec = _fallback_recommendation_from_quote(
        "SPY",
        {
            "change_percent": 2.1,
            "market_state": "closed",
            "is_stale": True,
            "quoted_at": "2026-12-24T21:00:00Z",
        },
    )
    assert "today" not in rec["detail"].lower()
    assert "Dec 24" in rec["detail"]


def test_preliminary_hold_verdict_does_not_assume_ownership() -> None:
    decision = finance_market_tools._build_preliminary_decision(
        "SPY",
        {"price": 600.0, "change_percent_today": 0.4},
        None,
    )
    assert decision is not None
    assert decision["stance"] == "HOLD"
    assert "keep what you have" not in decision["action_headline"].lower()
    assert "based on your portfolio" not in decision["disclaimer"].lower()


@pytest.mark.asyncio
async def test_live_valuation_propagates_daily_change_guards_splits_and_discloses_mixed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def _fake_quotes(_symbols: list[str]) -> dict[str, dict[str, object]]:
        return {
            "NVDA": {
                "price": 145.0,
                "change_percent_today": 2.35,
                "as_of": "2026-12-24T21:00:00Z",
                "currency": "USD",
            },
            "AMZN": {
                "price": 218.5,
                "change_percent_today": 0.5,
                "as_of": "2026-12-24T21:00:00Z",
                "currency": "USD",
            },
        }

    monkeypatch.setattr(finance_live_valuation, "live_quotes", _fake_quotes)
    rows = [
        {
            "ticker": "NVDA",
            "quantity": 10,
            "unit_price": 140.0,
            "market_value": 1400.0,
            "cost_basis": 1000.0,
            "currency": "USD",
        },
        {
            "ticker": "AMZN",
            "quantity": 30,
            "unit_price": 3094.08,
            "market_value": 92822.4,
            "cost_basis": 101830.9,
            "currency": "USD",
        },
    ]
    priced, valuation = await finance_live_valuation._price_rows(
        rows,
        symbol_key="ticker",
        gain_key="unrealized_gain",
        pct_key="unrealized_gain_pct",
        fallback_currency="USD",
    )
    nvda = next(r for r in priced if r["ticker"] == "NVDA")
    amzn = next(r for r in priced if r["ticker"] == "AMZN")
    assert nvda["change_percent_today"] == pytest.approx(2.35)
    assert nvda["price_as_of"] == "2026-12-24T21:00:00Z"
    # Pre-split AMZN ($3094 vs $218.50) must NOT be repriced into a fake crash.
    assert amzn["market_value"] == pytest.approx(92822.4)
    assert valuation["basis"] == "mixed"
    assert "mixed_basis_disclosure" in valuation


def test_single_quote_surface_omits_fake_two_point_straight_line_chart() -> None:
    surfaces = project_post_tool_a2ui_surfaces(
        "get_market_quotes",
        {
            "status": "ok",
            "quotes": [
                {
                    "ticker": "SPY",
                    "name": "SPDR S&P 500 ETF Trust",
                    "price": 601.25,
                    "change_percent_today": 0.45,
                    "as_of": "2026-12-24T21:00:00Z",
                    "currency": "USD",
                }
            ],
        },
    )
    assert surfaces
    serialized = str(surfaces[0])
    assert "TimeSeriesChart" not in serialized


def test_portfolio_upload_a2ui_surface_includes_xlsx_25mb_and_replace_warning() -> None:
    surface = build_portfolio_upload_surface()
    serialized = str(surface)
    assert "XLSX" in serialized
    assert "25 MB" in serialized
    assert "replaces your active portfolio" in serialized.lower()
