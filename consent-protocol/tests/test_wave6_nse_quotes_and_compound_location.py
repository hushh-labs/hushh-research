"""Wave 6 regression tests: NSE/BSE non-US market quotes, currency/source hygiene, and compound location guidance."""

from __future__ import annotations

from unittest.mock import AsyncMock

import pytest

from hushh_mcp.market_data.ports import (
    FixtureMarketDataProvider,
    MarketDataRequest,
    bind_market_data_provider,
)
from hushh_mcp.types import UserID


@pytest.mark.asyncio
async def test_fetch_market_data_infers_india_exchange_for_nse_and_bse() -> None:
    from hushh_mcp.operons.finance.fetchers import fetch_market_data, fetch_market_data_batch

    provider = FixtureMarketDataProvider(
        {
            MarketDataRequest(
                "quote", ("RELIANCE.NS",), exchange="IN", allow_slow_fallbacks=False
            ): {
                "ticker": "RELIANCE.NS",
                "price": 1285.5,
                "currency": "INR",
                "source": "Yahoo Chart (Batch)",
            },
            MarketDataRequest("quotes", ("RELIANCE.NS", "TCS.NS"), exchange="IN"): {
                "RELIANCE.NS": {"ticker": "RELIANCE.NS", "price": 1285.5, "currency": "INR"},
                "TCS.NS": {"ticker": "TCS.NS", "price": 4120.0, "currency": "INR"},
            },
            MarketDataRequest("quotes", ("NVDA", "RELIANCE.NS"), exchange="GLOBAL"): {
                "NVDA": {"ticker": "NVDA", "price": 137.25, "currency": "USD"},
                "RELIANCE.NS": {"ticker": "RELIANCE.NS", "price": 1285.5, "currency": "INR"},
            },
        }
    )
    with bind_market_data_provider(provider):
        single = await fetch_market_data(
            "RELIANCE.NS", UserID("one-finance-public-market"), None, allow_slow_fallbacks=False
        )
        batch_in = await fetch_market_data_batch(
            ["RELIANCE.NS", "TCS.NS"], UserID("one-finance-public-market"), None
        )
        batch_mix = await fetch_market_data_batch(
            ["NVDA", "RELIANCE.NS"], UserID("one-finance-public-market"), None
        )

    assert single["price"] == 1285.5
    assert single["currency"] == "INR"
    assert batch_in["TCS.NS"]["price"] == 4120.0
    assert set(batch_mix.keys()) == {"NVDA", "RELIANCE.NS"}
    assert [req.exchange for req in provider.calls] == ["IN", "IN", "GLOBAL"]


@pytest.mark.asyncio
async def test_public_market_quotes_serves_nse_symbols_when_us_market_is_closed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from api.routes import market_quotes
    from hushh_mcp.services.market_refresh_policy import MarketPriceRefreshPaused

    async def closed_us_module(**_kwargs):
        raise MarketPriceRefreshPaused("market_closed_no_cached_price")

    async def fake_delta_load(requested: list[str], *, fresh_ttl: int):
        assert fresh_ttl > 0
        return {
            "quotes": {
                sym: {
                    "ticker": sym,
                    "price": 1285.5 if sym == "RELIANCE.NS" else 4120.0,
                    "change_percent": 1.25,
                    "company_name": "Reliance Industries" if sym == "RELIANCE.NS" else "TCS",
                    "currency": "INR",
                    "source": "Yahoo Chart (Batch)",
                }
                for sym in requested
            }
        }

    monkeypatch.setattr(market_quotes, "_get_or_refresh_public_module", closed_us_module)
    monkeypatch.setattr(market_quotes, "_load_delta_backed_quotes", fake_delta_load)

    result = await market_quotes.public_market_quotes(symbols="RELIANCE.NS,TCS.NS")
    assert result["success"] is True
    assert [row["symbol"] for row in result["quotes"]] == ["RELIANCE.NS", "TCS.NS"]
    assert all(row["currency"] == "INR" for row in result["quotes"])
    assert all(row["source"] == "Market Data" for row in result["quotes"])


def test_build_market_quotes_surface_formats_inr_and_sanitizes_yahoo() -> None:
    from hushh_mcp.one_adk.morphy_a2ui import build_market_quotes_surface

    surface = build_market_quotes_surface(
        quotes=[
            {
                "ticker": "RELIANCE.NS",
                "name": "Reliance Industries",
                "price": 1246.0,
                "currency": "INR",
                "change_percent_today": 0.16,
                "source": "Yahoo Chart (Batch)",
            },
            {
                "ticker": "NVDA",
                "name": "NVIDIA",
                "price": 137.25,
                "currency": "USD",
                "change_percent_today": -0.37,
                "source": "Market Data",
            },
        ]
    )
    surface_components = surface["createSurface"]["components"]
    metric_strip = next(c for c in surface_components if c["component"] == "MetricStrip")
    table = next(c for c in surface_components if c["component"] == "DataTable")
    assert metric_strip["items"][0]["value"] == "₹1,246.00"
    assert metric_strip["items"][1]["value"] == "$137.25"
    assert table["rows"][0][2] == "₹1,246.00"
    assert table["rows"][0][4] == "Market Data"
    assert table["rows"][1][2] == "$137.25"


def test_finance_market_tools_quote_row_sanitizes_yahoo_and_infers_inr() -> None:
    from hushh_mcp.one_adk.finance_market_tools import _quote_row

    row = _quote_row(
        "RELIANCE.NS",
        {
            "company_name": "Reliance Industries Limited",
            "price": 1285.5,
            "change_percent": 0.75,
            "source": "Yahoo Chart (Batch)",
        },
    )
    assert row is not None
    assert row["currency"] == "INR"
    assert row["source"] == "Market Data"


@pytest.mark.asyncio
async def test_finance_market_tools_quote_reuses_cached_verdict_when_live_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from hushh_mcp.one_adk import finance_market_tools as tools

    monkeypatch.setattr(tools, "pod_mode", lambda: False)
    monkeypatch.setattr(tools, "fetch_market_data_batch", AsyncMock(return_value={}))
    monkeypatch.setattr(tools, "_fetch_quote", AsyncMock(return_value=None))
    monkeypatch.setattr(
        tools,
        "get_cached_stock_verdict",
        AsyncMock(
            return_value={
                "status": "ok",
                "ticker": "TSLA",
                "company_name": "Tesla, Inc.",
                "quote": {"price": 367.36, "change_percent": 0.32, "source": "Yahoo Chart"},
            }
        ),
    )

    result = await tools.get_market_quotes(["TSLA"])
    assert result["status"] == "ok"
    assert result["unavailable"] == []
    assert result["quotes"][0]["ticker"] == "TSLA"
    assert result["quotes"][0]["price"] == 367.36
    assert result["quotes"][0]["source"] == "Market Data"
    assert result["quotes"][0]["is_stale"] is True


def test_location_chat_instruction_directs_parallel_compound_proposals() -> None:
    from hushh_mcp.one_adk.location_chat_proposal import LOCATION_CHAT_INSTRUCTION

    assert "TOGETHER in the same parallel tool turn" in LOCATION_CHAT_INSTRUCTION
