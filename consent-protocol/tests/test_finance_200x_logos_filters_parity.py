"""Regression tests for Finance 200x QA polish: logo recoloring, ticker cleanup, and advisor parity."""

from __future__ import annotations

import io
from types import SimpleNamespace

import pytest
from PIL import Image

from api.routes.market_quotes import _prepare_logo_for_light_badge
from hushh_mcp.one_adk.advisor_tools import pod_advisor_scope, search_verified_advisors
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.native_portfolio_context import STATE_IN_POD_PORTFOLIO_MIRROR
from hushh_mcp.one_adk.state_keys import STATE_USER_ID
from hushh_mcp.services.ticker_cache import _is_placeholder_ticker_row


def _make_png(size: tuple[int, int], fill: tuple[int, int, int, int], box=None) -> bytes:
    img = Image.new("RGBA", size, (0, 0, 0, 0))
    if box is None:
        img.paste(fill, (0, 0, size[0], size[1]))
    else:
        img.paste(fill, box)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_prepare_logo_recolors_white_on_transparent_wordmark() -> None:
    # Genuine white-on-transparent corporate mark (like BLK, AIG, UNH, V, HSY)
    raw = _make_png((64, 64), (255, 255, 255, 255), box=(16, 16, 48, 48))
    prepared = _prepare_logo_for_light_badge(raw, "image/png")
    assert prepared is not None
    out_bytes, ctype = prepared
    assert ctype == "image/png"
    with Image.open(io.BytesIO(out_bytes)) as out_img:
        rgba = out_img.convert("RGBA")
        # Transparent corner stays transparent; white foreground recolored to dark slate #0F172A
        assert rgba.getpixel((2, 2))[3] == 0
        assert rgba.getpixel((32, 32)) == (15, 23, 42, 255)


def test_prepare_logo_rejects_solid_white_blank_square() -> None:
    blank = _make_png((64, 64), (255, 255, 255, 255))
    assert _prepare_logo_for_light_badge(blank, "image/png") is None


def test_prepare_logo_preserves_colorful_brand_mark() -> None:
    colorful = _make_png((64, 64), (220, 38, 38, 255), box=(10, 10, 54, 54))
    prepared = _prepare_logo_for_light_badge(colorful, "image/png")
    assert prepared is not None
    out_bytes, ctype = prepared
    assert ctype == "image/png"
    assert out_bytes == colorful


def test_placeholder_ticker_row_filtered() -> None:
    assert _is_placeholder_ticker_row(
        {"ticker": "AAPLB", "title": "New Holding", "cik": None, "exchange": None, "tradable": True}
    )
    assert _is_placeholder_ticker_row({"ticker": "DEAD", "title": "Dead Corp", "tradable": False})
    assert not _is_placeholder_ticker_row(
        {"ticker": "AAPL", "title": "Apple Inc.", "cik": "0000320193", "exchange": "NASDAQ"}
    )


class _FakeAdvisorsPort:
    async def read_advisors(self, owner_id: str) -> dict:
        return {
            "advisors": [
                {
                    "name": "Marcus Sterling, CFP",
                    "crd": "873059",
                    "firm": "Sterling Wealth",
                    "bio": "Fee-only CFP focusing on tax planning, estate and retirement.",
                    "specialties": ["Tax Planning", "Estate Planning", "Retirement"],
                    "feeSummary": "0.85%-1.10% AUM or $2,500 flat (Form ADV)",
                    "ready": True,
                    "verified": True,
                },
                {
                    "name": "Elena Vance, CFA",
                    "crd": "847934",
                    "firm": "Vance Capital",
                    "bio": "Fiduciary CFA specializing in equity concentration, growth and portfolio construction.",
                    "specialties": ["Portfolio Management", "Equity Concentration"],
                    "feeSummary": "0.75%-1.00% AUM (Form ADV)",
                    "ready": True,
                    "verified": True,
                },
            ],
            "setupStatus": {},
            "activeRequests": [],
        }


@pytest.mark.asyncio
async def test_chat_advisor_ranking_matches_finance_growth_order() -> None:
    tool_ctx = SimpleNamespace(
        state={
            STATE_EXECUTION_SURFACE: "typed_chat",
            STATE_USER_ID: "owner-1",
            STATE_IN_POD_PORTFOLIO_MIRROR: {
                "total_value": 500000.0,
                "cash_value": 18000.0,
                "holdings": [
                    {
                        "symbol": "AAPL",
                        "name": "Apple Inc.",
                        "sector": "Technology",
                        "shares": 500,
                        "price": 340.0,
                        "market_value": 170000.0,
                        "cost_basis": 100000.0,
                        "unrealized_gain_loss": 70000.0,
                    },
                    {
                        "symbol": "MSFT",
                        "name": "Microsoft Corp",
                        "sector": "Technology",
                        "shares": 400,
                        "price": 450.0,
                        "market_value": 180000.0,
                        "cost_basis": 120000.0,
                        "unrealized_gain_loss": 60000.0,
                    },
                    {
                        "symbol": "VOO",
                        "name": "Vanguard S&P 500 ETF",
                        "sector": "Broad Market ETF",
                        "shares": 200,
                        "price": 660.0,
                        "market_value": 132000.0,
                        "cost_basis": 100000.0,
                        "unrealized_gain_loss": 32000.0,
                    },
                ],
            },
        }
    )
    with pod_advisor_scope(advisors_port=_FakeAdvisorsPort()):
        res = await search_verified_advisors(tool_ctx)
    assert res["status"] == "ok"
    names = [item["name"] for item in res["advisors"]]
    assert names[0] == "Elena Vance, CFA"
