"""Regression tests covering backend fixes for all 15 live UAT Finance & One Chat bugs."""

from __future__ import annotations

import pytest


def test_bug10_crypto_classifies_as_other_in_python_import_classifier() -> None:
    from hushh_mcp.finance_import.asset_classification import classify_holding_asset_bucket

    assert classify_holding_asset_bucket(symbol="BTC", name="Bitcoin") == "other"
    assert classify_holding_asset_bucket(symbol="CUR:BTC", name="Bitcoin") == "other"
    assert classify_holding_asset_bucket(symbol="CURBTC", name="Bitcoin") == "other"
    assert classify_holding_asset_bucket(symbol="SBSI", name="Southside Bancshares") == "equities"


def test_bug07_no_double_bond_subtraction_and_filtered_mirror_not_poisoned() -> None:
    from hushh_mcp.one_adk.finance_domain_toolset import (
        _infer_observed_risk_profile,
        _normalize_financial_mirror,
        compute_portfolio_analytics,
    )
    from hushh_mcp.one_adk.native_portfolio_context import (
        cache_ephemeral_portfolio_mirror,
        get_ephemeral_portfolio_mirror,
    )

    mirror = _normalize_financial_mirror(
        {
            "total_value": 24478.19,
            "cash_value": 12345.68,
            "holdings": [
                {"symbol": "SBSI", "name": "Southside Bancshares", "market_value": 6113.10},
                {"symbol": "EWZ", "name": "iShares MSCI Brazil ETF", "market_value": 2450.00},
                {"symbol": "CAMYX", "name": "Cambria Equity ETF", "market_value": 2400.00},
                {
                    "symbol": "DBLTX",
                    "name": "DoubleLine Total Return Bond Fund",
                    "market_value": 955.00,
                    "asset_type": "fixed_income",
                },
                {"symbol": "BTC", "name": "Bitcoin", "market_value": 120.00},
                {
                    "symbol": "CASH",
                    "name": "USD Cash",
                    "market_value": 12345.68,
                    "is_cash_equivalent": True,
                },
            ],
        }
    )
    analytics = compute_portfolio_analytics(mirror)
    equity_pct = round(analytics["single_stock_pct"] + analytics["etf_pct"], 2)
    # Must match (6113.10 + 2450 + 2400) / 24478.19 = 44.79%, NOT minus bond_pct again,
    # and BTC must stay out of Equities.
    assert 44.0 <= equity_pct <= 45.5
    assert _infer_observed_risk_profile(mirror) in {"conservative", "balanced"}

    # Full mirror must not be overwritten by a single-stock filtered slice.
    owner = "owner-filter-guard"
    thread = "thread-filter-guard"
    cache_ephemeral_portfolio_mirror(
        owner,
        thread,
        {
            "status": "ok",
            "holdings": {
                "total_count": 6,
                "matched_count": 6,
                "positions": [
                    {"ticker": "SBSI", "market_value": 6113.10},
                    {"ticker": "EWZ", "market_value": 2450.0},
                ],
            },
        },
    )
    cache_ephemeral_portfolio_mirror(
        owner,
        thread,
        {
            "status": "ok",
            "holdings": {
                "total_count": 6,
                "matched_count": 1,
                "filter_ticker": "SBSI",
                "positions": [{"ticker": "SBSI", "market_value": 6113.10}],
            },
        },
    )
    cached = get_ephemeral_portfolio_mirror(owner, thread)
    assert cached is not None
    assert cached["holdings"]["matched_count"] == 6
    assert len(cached["holdings"]["positions"]) == 2


def test_bug07_canonical_sectors_resolve_sbsi_ewz_camyx_without_collapsing_to_other_equity() -> (
    None
):
    from hushh_mcp.one_adk.portfolio_sectors import compute_canonical_sector_breakdown

    breakdown = compute_canonical_sector_breakdown(
        [
            {"ticker": "SBSI", "name": "Southside Bancshares Inc", "market_value": 6113.10},
            {"ticker": "EWZ", "name": "iShares MSCI Brazil ETF", "market_value": 2450.00},
            {"ticker": "CAMYX", "name": "Cambria Equity Fund", "market_value": 2400.00},
        ]
    )
    assert breakdown is not None
    sector_names = {row["sector"] for row in breakdown["sectors"]}
    assert "Financials" in sector_names
    assert "International Equity ETF" in sector_names
    assert "Broad Market ETF" in sector_names
    assert "Other Equity" not in sector_names


def test_bug06_agent_context_allows_mixed_and_prompt_kernel_injects_investor_persona() -> None:
    from api.routes.one.agent_context import sanitize_agent_context
    from hushh_mcp.one_adk.prompt_kernel import _render_voice_context_tail

    sanitized = sanitize_agent_context({"investor_persona": "mixed", "screen": "/one/finance"})
    assert sanitized.get("investor_persona") == "mixed"

    _, _, _, screen_state_note, _ = _render_voice_context_tail(
        {"investor_persona": "conservative"},
        is_typed_chat=True,
        location_review=False,
    )
    assert "investor_persona=Careful" in screen_state_note


@pytest.mark.asyncio
async def test_bug08_get_cached_stock_verdict_aligns_with_recent_committee_verdict(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace

    from hushh_mcp.one_adk import finance_market_tools as fmt
    from hushh_mcp.one_adk.agent_tree import _after_one_tool
    from hushh_mcp.one_adk.live_portfolio_valuation import record_recent_committee_verdict

    record_recent_committee_verdict(
        owner_id="owner-sbsi",
        ticker="SBSI",
        decision="BUY",
        summary="Strong regional banking fundamentals.",
        price=28.73,
        confidence=0.72,
    )

    async def _fake_quote(sym: str):
        return {"symbol": sym, "price": 28.73, "change_pct": 0.1, "as_of": "2026-12-28T20:00:00Z"}

    async def _fake_screen(sym: str):
        return {
            "symbol": sym,
            "is_investable": False,
            "is_avoid": False,
            "recommendation_bias": "CAUTION",
        }

    monkeypatch.setattr(fmt, "_fetch_quote", _fake_quote)
    monkeypatch.setattr(fmt, "_fetch_screening_verdict", _fake_screen)

    result = await fmt.get_cached_stock_verdict("SBSI")
    assert result["status"] == "ok"
    ctx = SimpleNamespace(state={"hussh:user_id": "owner-sbsi"}, user_id="owner-sbsi")
    tool = SimpleNamespace(name="get_cached_stock_verdict")
    _after_one_tool(tool, {"ticker": "SBSI"}, ctx, result)
    assert result["preliminary_decision"]["stance"] == "BUY"
    assert result["preliminary_decision"]["basis"] == "recent_finance_analysis"


@pytest.mark.asyncio
async def test_bug13_plaid_brokerage_connected_does_not_emit_not_connected_card() -> None:
    from types import SimpleNamespace

    from hushh_mcp.one_adk.finance_domain_toolset import read_plaid_financial_posture
    from hushh_mcp.one_adk.native_chat_output import _enriched_tool_a2ui_surfaces

    ctx = SimpleNamespace(
        state={
            "hussh:user_id": "owner-plaid",
            "hussh:owner_id": "owner-plaid",
            "hussh:voice_context": {
                "screen_state": {"plaid_connected": True, "plaid_institution_count": 1},
            },
        },
        user_id="owner-plaid",
    )
    res = await read_plaid_financial_posture(ctx)
    assert res["status"] == "ok"
    assert res["connected"] is True
    assert res["explicit_connect_prompt"] is False

    surfaces = _enriched_tool_a2ui_surfaces(
        "read_plaid_financial_posture",
        {"status": "not_connected", "explicit_connect_prompt": False},
    )
    assert surfaces == []


def test_bug12_pod_data_door_preserves_numeric_fee_summary() -> None:
    from hushh_mcp.services.pod_data_door import _normalize_fee_structure

    out = _normalize_fee_structure(
        ["Fee-only"],
        fallback="0.75%–1.00% AUM · $250K min (Fee-only)",
    )
    assert "0.75%" in out
    assert "$250K min" in out
