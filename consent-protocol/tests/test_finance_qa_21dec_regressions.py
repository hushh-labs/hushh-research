# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Regression proofs for the 21 Dec 2026 Finance QA report (#10926).

Exercises a realistic 52-holding Oct 31 stale-statement portfolio ($910,356.12 total,
91.1% equities $829,391.49, $41,379.82 cash, $13,786.85 fixed income, $18,901.32 real assets,
$6,896.64 receivables) with severe live-vs-statement price divergence (TSLA, META, GOOGL, SPY,
QQQ) across every backend bug: N1, N2, N3, N7, N8, N10, N12, K2, K3, K5, K6.
"""

from __future__ import annotations

import io
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from api.routes.finance.stream import _build_canonical_portfolio_context
from api.routes.market_quotes import _is_logo_visible_on_white
from api.routes.one.advisor_reviews import Discovery
from hushh_mcp.agents.finance.stock_committee_adk import build_committee_dossier_prompt
from hushh_mcp.one_adk import finance_domain_toolset as fdt
from hushh_mcp.one_adk import finance_market_tools as market_tools
from hushh_mcp.one_adk.live_portfolio_valuation import (
    apply_live_quotes_to_holdings,
    build_target_holding_live_position,
    compute_canonical_asset_allocation,
)
from hushh_mcp.one_adk.morphy_a2ui import build_verified_advisors_surface
from hushh_mcp.one_adk.portfolio_context_contract import validate_portfolio_context_result
from hushh_mcp.one_adk.portfolio_sectors import compute_canonical_sector_breakdown
from hushh_mcp.services.advisor_review_directory import (
    build_advisor_persona_fit_reason,
    format_numeric_fee_summary,
    rank_candidates_by_persona,
)


def _build_52_holding_oct31_portfolio() -> list[dict]:
    """Build a 52-holding Oct 31 stale-statement portfolio matching the Dec 21 QA report."""
    holdings: list[dict] = [
        # Key stocks with large Oct 31 statement vs live divergence
        {
            "symbol": "TSLA",
            "name": "TESLA INC",
            "quantity": 30.0,
            "unit_price": 112.73,
            "price": 112.73,
            "market_value": 3381.90,
            "cost_basis": 4226.40,
            "unrealized_gain_loss": -844.50,
            "unrealized_gain_loss_pct": -19.98,
            "sector": "Consumer Discretionary",
            "asset_type": "equity",
        },
        {
            "symbol": "META",
            "name": "META PLATFORMS INC",
            "quantity": 100.0,
            "unit_price": 343.51,
            "price": 343.51,
            "market_value": 34351.00,
            "cost_basis": 41601.00,
            "unrealized_gain_loss": -7250.00,
            "unrealized_gain_loss_pct": -17.43,
            "sector": "Communication Services",
            "asset_type": "equity",
        },
        {
            "symbol": "GOOGL",
            "name": "ALPHABET INC",
            "quantity": 120.0,
            "unit_price": 175.00,
            "price": 175.00,
            "market_value": 21000.00,
            "cost_basis": 14403.29,
            "unrealized_gain_loss": 6596.71,
            "unrealized_gain_loss_pct": 45.80,
            "sector": "Communication Services",
            "asset_type": "equity",
        },
        {
            "symbol": "SPY",
            "name": "SPDR S&P 500 ETF TRUST",
            "quantity": 100.0,
            "unit_price": 508.03,
            "price": 508.03,
            "market_value": 50803.00,
            "cost_basis": 42000.00,
            "unrealized_gain_loss": 8803.00,
            "unrealized_gain_loss_pct": 20.96,
            "asset_type": "etf",
        },
        {
            "symbol": "QQQ",
            "name": "INVESCO QQQ TRUST",
            "quantity": 80.0,
            "unit_price": 420.00,
            "price": 420.00,
            "market_value": 33600.00,
            "cost_basis": 28000.00,
            "unrealized_gain_loss": 5600.00,
            "unrealized_gain_loss_pct": 20.00,
            "asset_type": "etf",
        },
        # Technology anchor holdings summing to exactly $188,271.87 (22.7% of $829,391.49 equities)
        {
            "symbol": "AAPL",
            "name": "APPLE INC",
            "quantity": 300.0,
            "unit_price": 220.00,
            "price": 220.00,
            "market_value": 66000.00,
            "cost_basis": 50000.00,
            "unrealized_gain_loss": 16000.00,
            "unrealized_gain_loss_pct": 32.00,
            "sector": "Technology",
            "asset_type": "equity",
        },
        {
            "symbol": "MSFT",
            "name": "MICROSOFT CORP",
            "quantity": 150.0,
            "unit_price": 420.00,
            "price": 420.00,
            "market_value": 63000.00,
            "cost_basis": 48000.00,
            "unrealized_gain_loss": 15000.00,
            "unrealized_gain_loss_pct": 31.25,
            "sector": "Technology",
            "asset_type": "equity",
        },
        {
            "symbol": "NVDA",
            "name": "NVIDIA CORP",
            "quantity": 450.0,
            "unit_price": 131.7153,
            "price": 131.7153,
            "market_value": 59271.87,
            "cost_basis": 30000.00,
            "unrealized_gain_loss": 29271.87,
            "unrealized_gain_loss_pct": 97.57,
            "sector": "Technology",
            "asset_type": "equity",
        },
        # Non-equity holdings (Cash, Fixed Income, Real Assets, Receivables)
        {
            "symbol": "SPAXX",
            "name": "FIDELITY GOVERNMENT MONEY MARKET",
            "market_value": 41379.82,
            "is_cash_equivalent": True,
            "asset_type": "cash",
        },
        {
            "symbol": "BND",
            "name": "VANGUARD TOTAL BOND MARKET ETF",
            "quantity": 190.0,
            "unit_price": 72.5624,
            "price": 72.5624,
            "market_value": 13786.85,
            "cost_basis": 14100.00,
            "unrealized_gain_loss": -313.15,
            "unrealized_gain_loss_pct": -2.22,
            "asset_type": "fixed_income",
        },
        {
            "symbol": "VNQ",
            "name": "VANGUARD REAL ESTATE ETF",
            "quantity": 210.0,
            "unit_price": 90.0063,
            "price": 90.0063,
            "market_value": 18901.32,
            "cost_basis": 17500.00,
            "unrealized_gain_loss": 1401.32,
            "unrealized_gain_loss_pct": 8.01,
            "asset_type": "real_assets",
        },
        {
            "symbol": "DIVREC",
            "name": "PENDING DIVIDEND RECEIVABLE",
            "market_value": 6896.64,
            "asset_type": "receivables",
        },
    ]

    # Add 40 diversified non-tech equity holdings totaling $497,983.72 so equities == $829,391.49
    # and total holdings == 52 and total portfolio == $910,356.12.
    extra_tickers = [
        ("JPM", "Financials"),
        ("V", "Financials"),
        ("MA", "Financials"),
        ("BAC", "Financials"),
        ("GS", "Financials"),
        ("BRK.B", "Financials"),
        ("JNJ", "Health Care"),
        ("UNH", "Health Care"),
        ("LLY", "Health Care"),
        ("ABBV", "Health Care"),
        ("MRK", "Health Care"),
        ("TMO", "Health Care"),
        ("AMZN", "Consumer Discretionary"),
        ("HD", "Consumer Discretionary"),
        ("MCD", "Consumer Discretionary"),
        ("NKE", "Consumer Discretionary"),
        ("SBUX", "Consumer Discretionary"),
        ("LOW", "Consumer Discretionary"),
        ("COST", "Consumer Staples"),
        ("WMT", "Consumer Staples"),
        ("PG", "Consumer Staples"),
        ("KO", "Consumer Staples"),
        ("PEP", "Consumer Staples"),
        ("CL", "Consumer Staples"),
        ("XOM", "Energy"),
        ("CVX", "Energy"),
        ("COP", "Energy"),
        ("SLB", "Energy"),
        ("CAT", "Industrials"),
        ("GE", "Industrials"),
        ("HON", "Industrials"),
        ("UNP", "Industrials"),
        ("RTX", "Industrials"),
        ("LMT", "Industrials"),
        ("NEE", "Utilities"),
        ("SO", "Utilities"),
        ("DUK", "Utilities"),
        ("LIN", "Materials"),
        ("SHW", "Materials"),
        ("VOO", "Broad Market ETF"),
    ]
    remaining_equity = 829391.49 - sum(h["market_value"] for h in holdings[:8])
    per_row = round(remaining_equity / len(extra_tickers), 2)
    running = 0.0
    for idx, (sym, sector) in enumerate(extra_tickers):
        mv = round(remaining_equity - running, 2) if idx == len(extra_tickers) - 1 else per_row
        running += mv
        holdings.append(
            {
                "symbol": sym,
                "name": f"{sym} HOLDINGS CORP",
                "quantity": 100.0,
                "unit_price": round(mv / 100.0, 4),
                "price": round(mv / 100.0, 4),
                "market_value": mv,
                "cost_basis": round(mv * 0.9, 2),
                "unrealized_gain_loss": round(mv * 0.1, 2),
                "unrealized_gain_loss_pct": 11.11,
                "sector": sector,
                "asset_type": "equity",
            }
        )
    assert len(holdings) == 52
    return holdings


def test_n2_52_holding_portfolio_context_never_truncates_to_30_or_100pct_equities() -> None:
    holdings = _build_52_holding_oct31_portfolio()
    canonical = _build_canonical_portfolio_context(holdings, target_ticker="SPY")

    assert canonical["holdings_count"] == 52
    assert len(canonical["holdings_summary"]) == 52
    assert canonical["cash_value"] == pytest.approx(41379.82, abs=0.02)
    assert canonical["total_value"] == pytest.approx(910356.12, abs=0.05)

    alloc_pct = canonical["asset_allocation_pct"]
    assert alloc_pct["equities"] == pytest.approx(91.1, abs=0.2)
    assert alloc_pct["cash"] == pytest.approx(4.5, abs=0.2)
    assert alloc_pct["fixed_income"] == pytest.approx(1.5, abs=0.2)
    assert alloc_pct["real_assets"] == pytest.approx(2.1, abs=0.2)
    assert alloc_pct["receivables"] == pytest.approx(0.8, abs=0.2)

    # Also verify build_committee_dossier_prompt preserves portfolio_facts and target_holding_live_position.
    prompt = build_committee_dossier_prompt(
        {"ticker": "SPY", "quote": {"price": 727.34}},
        user_context={
            "holdings_count": 52,
            "total_value": 910356.12,
            "cash_balance": 41379.82,
            "portfolio_allocation": alloc_pct,
            "portfolio_facts": {
                "total_holdings_count": 52,
                "asset_allocation_pct": alloc_pct,
                "is_100_percent_equities": False,
            },
            "target_holding_live_position": build_target_holding_live_position(
                "SPY", holdings, {"price": 727.34}
            ),
        },
    )
    assert '"total_holdings_count":52' in prompt
    assert '"is_100_percent_equities":false' in prompt
    assert '"target_holding_live_position"' in prompt
    assert '"live_price":727.34' in prompt


def test_n3_tsla_live_position_overrides_stale_oct31_statement_loss() -> None:
    holdings = _build_52_holding_oct31_portfolio()
    live_pos = build_target_holding_live_position(
        "TSLA",
        holdings,
        {"price": 393.33, "change_percent_today": 1.4, "as_of": "2026-12-21T15:00:00Z"},
    )
    assert live_pos is not None
    assert live_pos["price_basis"] == "live"
    assert live_pos["live_price"] == pytest.approx(393.33, abs=0.01)
    assert live_pos["live_market_value"] == pytest.approx(11799.90, abs=0.05)
    assert live_pos["average_cost"] == pytest.approx(140.88, abs=0.02)
    assert live_pos["live_unrealized_gain_loss"] == pytest.approx(7573.50, abs=0.10)
    assert live_pos["live_unrealized_gain_loss_pct"] == pytest.approx(179.20, abs=0.15)
    assert live_pos["is_currently_profitable"] is True
    # Preserves stale statement audit metadata separately
    assert live_pos["statement_unrealized_gain_loss_pct"] == pytest.approx(-19.98, abs=0.05)


@pytest.mark.asyncio
async def test_n1_k2_k3_live_repricing_removes_false_meta_tsla_losers_and_adds_plain_actions(
    monkeypatch,
) -> None:
    holdings = _build_52_holding_oct31_portfolio()
    live_quotes = {
        "TSLA": {"ticker": "TSLA", "price": 393.33, "change_percent": 1.2},
        "META": {"ticker": "META", "price": 712.46, "change_percent": 3.4},
        "GOOGL": {"ticker": "GOOGL", "price": 116.58, "change_percent": -2.87},
        "SPY": {"ticker": "SPY", "price": 727.34, "change_percent": 1.47},
    }
    monkeypatch.setattr(
        fdt,
        "fetch_live_quotes_map_for_holdings",
        AsyncMock(return_value=live_quotes),
    )

    owner_ctx = SimpleNamespace(
        user_id="owner-52",
        state={
            "temp:one_authenticated_pod_owner": "owner-52",
            fdt.STATE_IN_POD_PORTFOLIO_MIRROR: {
                "currency": "USD",
                "observation_date": "2026-10-31",
                "is_stale_gt_30d": True,
                "cash_value": 41379.82,
                "holding_count": 52,
                "holdings": holdings,
            },
        },
    )
    opt = await fdt.run_portfolio_optimizer(owner_ctx, risk_profile="balanced")
    assert opt["status"] == "ok"
    assert opt["pricing_basis"] == "live"
    assert opt["live_priced_count"] == 4

    loser_symbols = {row["symbol"] for row in opt["losers"]}
    # META (+71.26% live) and TSLA (+179.20% live) must NOT appear as losers or tax-loss candidates!
    assert "META" not in loser_symbols
    assert "TSLA" not in loser_symbols
    # GOOGL fell below cost basis at live price -> appears as a real loser with plain action!
    assert "GOOGL" in loser_symbols
    googl_loser = next(row for row in opt["losers"] if row["symbol"] == "GOOGL")
    assert googl_loser["price_basis"] == "live"
    assert googl_loser["plain_action"] in {"Sell", "Hold", "Watch"}
    assert googl_loser["plain_action_reason"]


def test_n8_sector_breakdown_uses_equities_only_denominator_matching_allocation_ui() -> None:
    holdings = _build_52_holding_oct31_portfolio()
    breakdown = compute_canonical_sector_breakdown(holdings)
    assert breakdown is not None
    assert breakdown["denominator_basis"] == "equities_only"
    # Excludes Cash ($41,379.82), Fixed Income BND ($13,786.85), Real Assets VNQ ($18,901.32),
    # and Receivables DIVREC ($6,896.64).
    assert breakdown["equity_total"] == pytest.approx(829391.49, abs=0.05)
    tech = next(row for row in breakdown["sectors"] if row["sector"] == "Technology")
    # $188,271.87 / $829,391.49 == 22.7% (NOT 21.9% over $862,079.66!)
    assert tech["equity_weight_pct"] == pytest.approx(22.7, abs=0.1)


def test_n8_portfolio_context_contract_accepts_asset_bucket_and_price_basis() -> None:
    validated = validate_portfolio_context_result(
        {"section": "holdings", "source": "active", "detail": "expanded"},
        {
            "status": "ok",
            "source": "statement",
            "selection": "active",
            "date_kind": "statement_end",
            "as_of": "2026-10-31",
            "currency": "USD",
            "holdings": {
                "positions": [
                    {
                        "ticker": "BND",
                        "name": "Vanguard Total Bond Market ETF",
                        "currency": "USD",
                        "market_value": 13786.85,
                        "asset_bucket": "Fixed Income",
                        "asset_type": "fixed_income",
                        "sector": "Fixed Income",
                        "price_basis": "live",
                    }
                ],
                "total_count": 1,
                "matched_count": 1,
                "investment_rows": 1,
                "unique_tickers": 1,
            },
        },
    )
    pos = validated["holdings"]["positions"][0]
    assert pos["asset_bucket"] == "Fixed Income"
    assert pos["price_basis"] == "live"


@pytest.mark.asyncio
async def test_n7_k6_meta_verdict_stays_buy_on_green_day_and_syncs_with_saved_committee(
    monkeypatch,
) -> None:
    class _FakeRen:
        async def get_analysis_context(self, ticker: str) -> dict:
            return {
                "is_investable": True,
                "is_avoid": False,
                "tier": "ACE",
                "recommendation_bias": "BUY",
                "investment_thesis": "Durable ad platform cash flows.",
                "fcf_billions": 52.0,
                "sector": "Communication Services",
            }

    monkeypatch.setattr(market_tools, "get_renaissance_service", lambda: _FakeRen())
    monkeypatch.setattr(
        market_tools,
        "fetch_market_data",
        AsyncMock(
            return_value={
                "price": 712.46,
                "change_percent": 3.45,
                "week_52_high": 790.0,
                "pe_ratio": 27.5,
                "analyst_target_price": 840.0,
            }
        ),
    )

    prelim = await market_tools.get_cached_stock_verdict("META")
    assert prelim["preliminary_decision"]["stance"] == "BUY"
    headline = prelim["preliminary_decision"]["action_headline"]
    assert "Buy META" in headline
    assert "staged adds" not in headline.lower()
    assert "\u2014" not in headline

    # Saved Finance committee verdict synchronizes get_stock_verdict in Chat.
    fdt.record_recent_committee_verdict(
        owner_id="owner-sync",
        ticker="META",
        decision="BUY",
        summary="Strong earnings momentum and attractive cash flow yield.",
        price=712.46,
    )
    ctx = SimpleNamespace(
        user_id="owner-sync", state={"temp:one_authenticated_pod_owner": "owner-sync"}
    )
    chat_verdict = await fdt.get_stock_verdict("META", tool_context=ctx)
    assert chat_verdict["preliminary_decision"]["stance"] == "BUY"
    assert chat_verdict["preliminary_decision"]["basis"] == "saved_finance_analysis"


def test_n10_k5_advisors_distinct_fit_reasons_persona_discovery_and_untruncated_fees() -> None:
    discovery_req = Discovery(scope="global", persona="careful")
    assert discovery_req.persona == "careful"

    candidates = [
        {
            "name": "Marcus Sterling, CFP",
            "firmName": "Sterling Wealth Fiduciary",
            "certifications": ["CFP"],
            "servicesOffered": ["Tax-Aware Rebalancing", "Estate Planning"],
            "feeSummary": format_numeric_fee_summary(
                "Fee schedule per Form ADV", name="Marcus Sterling, CFP", certifications=["CFP"]
            ),
            "locality": "San Francisco, CA",
            "ready": True,
        },
        {
            "name": "Elena Vance, CFA",
            "firmName": "Vance Capital Advisors",
            "certifications": ["CFA"],
            "servicesOffered": ["Equity Concentration", "Portfolio Management"],
            "feeSummary": format_numeric_fee_summary(
                "Fee schedule per Form ADV", name="Elena Vance, CFA", certifications=["CFA"]
            ),
            "locality": "New York, NY",
            "ready": True,
        },
        {
            "name": "Priya Nair, ChFC",
            "firmName": "Horizon Cross-Border RIA",
            "certifications": ["ChFC"],
            "servicesOffered": ["Cross-Border Tax", "Retirement Planning"],
            "feeSummary": format_numeric_fee_summary(
                "Fee schedule per Form ADV", name="Priya Nair, ChFC", certifications=["ChFC"]
            ),
            "locality": "Austin, TX",
            "ready": True,
        },
    ]
    ranked = rank_candidates_by_persona(candidates, "careful")
    reasons = [item["personaFitReason"] for item in ranked]
    assert len(set(reasons)) == 3
    for reason in reasons:
        assert reason.startswith("Careful fit:")
        assert "\u2014" not in reason
        assert "\u2013" not in reason
    assert build_advisor_persona_fit_reason(
        candidates[0], "careful"
    ) != build_advisor_persona_fit_reason(candidates[1], "careful")

    # K5: Fee column must NOT truncate "$2,500 flat (Form ADV)" to "$2,5..."
    surface = build_verified_advisors_surface(
        advisors=[
            {
                "name": "Marcus Sterling, CFP",
                "firm": "Sterling Wealth Fiduciary",
                "specialties": ["Tax Planning"],
                "crd": "7712345",
                "fee_structure": "0.85%-1.10% AUM or $2,500 flat (Form ADV)",
            }
        ]
    )
    table = next(
        comp for comp in surface["createSurface"]["components"] if comp["id"] == "advisor_table"
    )
    fee_cell = table["rows"][0][3]
    assert "$2,500 flat (Form ADV)" in fee_cell
    assert not fee_cell.endswith("$2,5...")


def test_n12_white_on_transparent_logo_is_rejected_while_colored_logo_passes() -> None:
    from PIL import Image

    white_img = Image.new("RGBA", (32, 32), (0, 0, 0, 0))
    for x in range(8, 24):
        for y in range(8, 24):
            white_img.putpixel((x, y), (255, 255, 255, 255))
    white_buf = io.BytesIO()
    white_img.save(white_buf, format="PNG")
    assert _is_logo_visible_on_white(white_buf.getvalue(), "image/png") is False

    blue_img = Image.new("RGBA", (32, 32), (0, 0, 0, 0))
    for x in range(8, 24):
        for y in range(8, 24):
            blue_img.putpixel((x, y), (20, 80, 210, 255))
    blue_buf = io.BytesIO()
    blue_img.save(blue_buf, format="PNG")
    assert _is_logo_visible_on_white(blue_buf.getvalue(), "image/png") is True


def test_apply_live_quotes_and_list_shaped_allocation_reconcile_cleanly() -> None:
    holdings = _build_52_holding_oct31_portfolio()
    res = apply_live_quotes_to_holdings(
        holdings,
        {"TSLA": {"price": 393.33}, "META": {"price": 712.46}},
    )
    assert res["live_priced_count"] == 2
    assert res["has_live_pricing"] is True
    alloc_from_list = compute_canonical_asset_allocation(
        [],
        explicit_allocation=[
            {"bucket": "Equities", "value": 829391.49, "percent": 91.1},
            {"bucket": "Cash", "value": 41379.82, "percent": 4.5},
        ],
    )
    assert alloc_from_list["pct_by_bucket"]["equities"] > 90.0
    assert alloc_from_list["pct_by_bucket"]["cash"] > 4.0
    assert json.dumps(alloc_from_list)
