"""Regression tests for live Chat portfolio normalization, R24 first step, R25 advisor parity, and R26 wording."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.one_adk import advisor_tools
from hushh_mcp.one_adk import finance_domain_toolset as fdt
from hushh_mcp.one_adk import finance_market_tools as fmt
from hushh_mcp.one_adk import native_chat_output as nco
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.state_keys import STATE_USER_ID


def test_normalize_financial_mirror_rejects_stale_cross_source_total_value() -> None:
    """When all holdings are present, a stale $804k envelope total cannot override $24k holdings sum."""
    raw = {
        "currency": "USD",
        "total_value": 804892.24,
        "cash_value": 12345.68,
        "holding_count": 3,
        "holdings": [
            {
                "symbol": "CASH",
                "name": "Cash",
                "market_value": 12345.68,
                "is_cash_equivalent": True,
            },
            {
                "symbol": "SBSI",
                "name": "Southside Bancshares Inc.",
                "market_value": 6083.28,
                "cost_basis": 6390.0,
            },
            {
                "symbol": "CAMYX",
                "name": "Calamos Market Neutral",
                "market_value": 2391.43,
                "cost_basis": 1666.5,
            },
        ],
    }
    norm = fdt._normalize_financial_mirror(raw)
    assert norm["total_value"] == pytest.approx(20820.39, abs=0.05)


@pytest.mark.asyncio
async def test_r24_read_plaid_financial_posture_returns_grounded_first_step_without_connect_card(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    mirror = {
        "currency": "USD",
        "observation_date": "2026-12-21",
        "total_value": 24262.04,
        "cash_value": 12345.68,
        "holding_count": 3,
        "holdings": [
            {
                "symbol": "CASH",
                "name": "Cash",
                "market_value": 12345.68,
                "is_cash_equivalent": True,
            },
            {
                "symbol": "SBSI",
                "name": "Southside Bancshares Inc.",
                "market_value": 6500.0,
                "cost_basis": 6890.0,
                "unrealized_gain_loss": -390.0,
                "unrealized_gain_loss_pct": -5.66,
            },
            {
                "symbol": "MIPTX",
                "name": "Matthews Pacific Tiger Fund",
                "market_value": 5416.36,
                "cost_basis": 6920.0,
                "unrealized_gain_loss": -1503.64,
                "unrealized_gain_loss_pct": -21.73,
            },
        ],
    }
    monkeypatch.setattr(fdt, "_load_in_pod_financial_mirror", AsyncMock(return_value=mirror))
    ctx = SimpleNamespace(
        user_id="owner-r24",
        state={STATE_USER_ID: "owner-r24", STATE_EXECUTION_SURFACE: "typed_chat"},
    )
    out = await fdt.read_plaid_financial_posture(ctx)
    assert out["status"] == "not_connected"
    assert out["explicit_connect_prompt"] is False
    assert out["saved_portfolio_total_value"] == pytest.approx(24262.04, abs=0.05)
    assert isinstance(out.get("first_step"), dict)
    assert out["first_step"]["text"]
    assert "SBSI" in out["first_step"]["text"] or "MIPTX" in out["first_step"]["text"]

    # Must not emit a blocking "Connect Bank & Investments to continue" surface when first_step is ready.
    surfaces = nco.project_post_tool_a2ui_surfaces("read_plaid_financial_posture", out)
    assert surfaces == []


@pytest.mark.asyncio
async def test_r25_advisor_search_ranks_crd_backed_advisor_above_dummy_profile(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake_state = {
        "advisors": [
            {
                "personRef": "ref-dummy",
                "name": "dasd",
                "firm": None,
                "crd": None,
                "verified": True,
                "specialties": [],
                "connected": True,
                "ready": True,
            },
            {
                "personRef": "ref-andrew",
                "name": "Andrew Stephen Williams",
                "firm": "Not Currently Registered",
                "crd": "1037916",
                "verified": True,
                "specialties": ["Portfolio Management", "Retirement Planning"],
                "connected": False,
                "ready": True,
            },
            {
                "personRef": "ref-marcus",
                "name": "Marcus Sterling, CFP",
                "firm": "Sterling Wealth Fiduciary",
                "crd": "6543210",
                "verified": True,
                "specialties": ["Tax-Aware Rebalancing", "Estate Planning"],
                "connected": False,
                "ready": True,
            },
        ],
        "activeRequests": [],
    }
    monkeypatch.setattr(advisor_tools, "_load_advisors_state", AsyncMock(return_value=fake_state))
    ctx = SimpleNamespace(
        user_id="owner-r25",
        state={STATE_USER_ID: "owner-r25", STATE_EXECUTION_SURFACE: "typed_chat"},
    )
    res = await advisor_tools.search_verified_advisors(ctx, investor_persona="careful")
    assert res["status"] == "ok"
    names = [row["name"] for row in res["advisors"]]
    assert names[0] == "Marcus Sterling, CFP"
    assert names.index("Andrew Stephen Williams") < names.index("dasd")


def test_r26_preliminary_decision_exposes_plain_pullback_price_and_wording_rule() -> None:
    view = fmt.screening_view(
        {"is_investable": True, "is_avoid": False, "tier": "ACE", "recommendation_bias": "BUY"}
    )
    assert view is not None
    assert view["quality_label"] == "Strong business and cash-flow quality"

    decision = fmt._build_preliminary_decision(
        "META",
        {"price": 731.13, "change_percent": 2.62, "pe_ratio": 27.0, "analyst_target_price": 820.0},
        view,
    )
    assert decision is not None
    assert decision["stance"] == "BUY"
    assert decision["pullback_entry_price"] == decision["staged_pullback_level"]
    assert "staged entry level" in decision["plain_wording_rule"].lower()


@pytest.mark.asyncio
async def test_r24_cash_equivalent_never_priced_as_nasdaq_cash_stock(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Cash sweep rows (symbol=CASH, qty=12345.67) must NEVER be priced as NASDAQ:CASH ($64.50)."""
    from hushh_mcp.one_adk import finance_live_valuation as flv

    flv.clear_live_quotes_for_tests()
    fetched_symbols: list[str] = []

    async def _fake_fetch(symbols: list[str]) -> dict[str, dict[str, object]]:
        fetched_symbols.extend(symbols)
        return {
            "CASH": {"price": 64.50, "currency": "USD"},
            "SBSI": {"price": 28.56, "currency": "USD"},
        }

    monkeypatch.setattr(flv, "_fetch_quote_payload", _fake_fetch)
    mirror = {
        "currency": "USD",
        "total_value": 19743.16,
        "cash_value": 12345.67,
        "holding_count": 2,
        "holdings": [
            {
                "symbol": "CASH",
                "name": "U S Dollar",
                "quantity": 12345.67,
                "price": 1.0,
                "market_value": 12345.67,
                "is_cash_equivalent": True,
            },
            {
                "symbol": "SBSI",
                "name": "Southside Bancshares Inc.",
                "quantity": 213.0,
                "price": 34.73,
                "market_value": 7397.49,
                "cost_basis": 6390.0,
            },
        ],
    }
    live = await flv.mark_mirror_live(mirror)
    assert "CASH" not in fetched_symbols
    assert fetched_symbols == ["SBSI"]
    assert live["total_value"] == pytest.approx(18428.95, abs=0.05)
    cash_row = next(row for row in live["holdings"] if row["symbol"] == "CASH")
    assert cash_row["market_value"] == pytest.approx(12345.67, abs=0.01)


def test_r26_unrated_stock_card_uses_preliminary_hold_badge_not_unrated_public_equity() -> None:
    import json

    surfaces = nco._finance_tool_a2ui_surfaces(
        "get_cached_stock_verdict",
        {
            "status": "ok",
            "ticker": "TSLA",
            "screening": {
                "tier": None,
                "recommendation_bias": None,
                "quality_verdict": "unrated_public_equity",
            },
            "quote": {"price": 394.27, "change_percent_today": 0.24},
            "preliminary_decision": {"stance": "HOLD", "action_headline": "Hold TSLA."},
        },
        "ok",
    )
    serialized = json.dumps(surfaces)
    assert '"Hold"' in serialized
    assert "Unrated Public Equity" not in serialized
