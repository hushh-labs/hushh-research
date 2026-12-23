# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Regression proofs for the 21 Dec 2026 Finance QA report (#10926, Finance lane).

Exercises a realistic 52-holding Oct 31 stale-statement portfolio ($910,356.12 total,
91.1% equities $829,391.49, $41,379.82 cash, $13,786.85 fixed income, $18,901.32 real assets,
$6,896.64 receivables) with severe live-vs-statement price divergence (TSLA, META, GOOGL, SPY,
QQQ) across Finance backend modules owned by PR #11534 (zero file overlap with PR #11533/#11535).
"""

from __future__ import annotations

import io
import json

import pytest

from api.routes.finance.stream import _build_canonical_portfolio_context
from api.routes.market_quotes import _is_logo_visible_on_white, _prepare_logo_for_light_badge
from api.routes.one.advisor_reviews import Discovery
from hushh_mcp.agents.finance.stock_committee_adk import build_committee_dossier_prompt
from hushh_mcp.one_adk.live_portfolio_valuation import (
    apply_live_quotes_to_holdings,
    build_target_holding_live_position,
    compute_canonical_asset_allocation,
    get_recent_committee_verdict,
    plain_loser_action,
    record_recent_committee_verdict,
)
from hushh_mcp.one_adk.portfolio_context_contract import validate_portfolio_context_result
from hushh_mcp.one_adk.portfolio_sectors import compute_canonical_sector_breakdown
from hushh_mcp.services.advisor_review_directory import (
    build_advisor_persona_fit_reason,
    format_numeric_fee_summary,
    normalize_advisor_persona_key,
    rank_candidates_by_persona,
    score_advisor_for_persona,
)


def _build_52_holding_oct31_portfolio() -> list[dict]:
    """Build a 52-holding Oct 31 stale-statement portfolio matching the Dec 21 QA report."""
    holdings: list[dict] = [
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
    assert live_pos["statement_unrealized_gain_loss_pct"] == pytest.approx(-19.98, abs=0.05)


def test_n1_live_repricing_flips_meta_tsla_to_gains_and_gives_plain_loser_action() -> None:
    holdings = _build_52_holding_oct31_portfolio()
    res = apply_live_quotes_to_holdings(
        holdings,
        {
            "TSLA": {"price": 393.33, "change_percent": 1.2},
            "META": {"price": 712.46, "change_percent": 3.4},
            "GOOGL": {"price": 116.58, "change_percent": -2.87},
            "SPY": {"price": 727.34, "change_percent": 1.47},
        },
    )
    assert res["live_priced_count"] == 4
    by_sym = {row["symbol"]: row for row in res["holdings"]}
    assert by_sym["META"]["unrealized_gain_loss_pct"] == pytest.approx(71.26, abs=0.1)
    assert by_sym["TSLA"]["unrealized_gain_loss_pct"] == pytest.approx(179.20, abs=0.15)
    assert by_sym["GOOGL"]["unrealized_gain_loss_pct"] < 0
    action = plain_loser_action(by_sym["GOOGL"])
    assert action["action"] in {"Sell", "Hold", "Watch"}
    assert "live prices" in action["reason"]

    record_recent_committee_verdict(
        owner_id="owner-52",
        ticker="META",
        decision="BUY",
        summary="Strong earnings momentum.",
        price=712.46,
    )
    cached = get_recent_committee_verdict(owner_id="owner-52", ticker="META")
    assert cached is not None
    assert cached["stance"] == "BUY"


def test_n8_sector_breakdown_uses_equities_only_denominator_matching_allocation_ui() -> None:
    holdings = _build_52_holding_oct31_portfolio()
    breakdown = compute_canonical_sector_breakdown(holdings)
    assert breakdown is not None
    assert breakdown["denominator_basis"] == "equities_only"
    assert breakdown["equity_total"] == pytest.approx(829391.49, abs=0.05)
    tech = next(row for row in breakdown["sectors"] if row["sector"] == "Technology")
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


def test_n10_r25_canonical_advisor_ranking_and_distinct_fit_reasons() -> None:
    from pydantic import ValidationError

    # Hub /candidates stays zero-knowledge (never accepts private persona over the wire).
    with pytest.raises(ValidationError):
        Discovery.model_validate({"scope": "global", "persona": "careful"})
    assert normalize_advisor_persona_key("conservative") == "careful"
    assert normalize_advisor_persona_key("Growth-oriented") == "growth"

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
    assert ranked[0]["name"] == "Marcus Sterling, CFP"
    assert score_advisor_for_persona(candidates[0], "careful") > score_advisor_for_persona(
        candidates[1], "careful"
    )
    assert score_advisor_for_persona(candidates[1], "growth") > score_advisor_for_persona(
        candidates[0], "growth"
    )
    reasons = [item["personaFitReason"] for item in ranked]
    assert len(set(reasons)) == 3
    for reason in reasons:
        assert reason.startswith("Careful fit:")
        assert "\u2014" not in reason
        assert "\u2013" not in reason
    assert build_advisor_persona_fit_reason(
        candidates[0], "careful"
    ) != build_advisor_persona_fit_reason(candidates[1], "careful")


def test_n12_white_on_transparent_logo_is_recolored_and_blank_white_is_rejected() -> None:
    from PIL import Image

    white_img = Image.new("RGBA", (32, 32), (0, 0, 0, 0))
    for x in range(8, 24):
        for y in range(8, 24):
            white_img.putpixel((x, y), (255, 255, 255, 255))
    white_buf = io.BytesIO()
    white_img.save(white_buf, format="PNG")
    prepared = _prepare_logo_for_light_badge(white_buf.getvalue(), "image/png")
    assert prepared is not None
    with Image.open(io.BytesIO(prepared[0])) as recolored:
        assert recolored.convert("RGBA").getpixel((16, 16)) == (15, 23, 42, 255)
        assert recolored.convert("RGBA").getpixel((0, 0))[3] == 0

    blank_buf = io.BytesIO()
    Image.new("RGBA", (32, 32), (255, 255, 255, 255)).save(blank_buf, format="PNG")
    assert _is_logo_visible_on_white(blank_buf.getvalue(), "image/png") is False

    blue_img = Image.new("RGBA", (32, 32), (0, 0, 0, 0))
    for x in range(8, 24):
        for y in range(8, 24):
            blue_img.putpixel((x, y), (20, 80, 210, 255))
    blue_buf = io.BytesIO()
    blue_img.save(blue_buf, format="PNG")
    assert _is_logo_visible_on_white(blue_buf.getvalue(), "image/png") is True


def test_list_shaped_allocation_reconciles_cleanly() -> None:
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


@pytest.mark.asyncio
async def test_r25_finance_and_chat_rank_same_top_advisor_on_high_equity_portfolio() -> None:
    """Finance directory and Chat advisor search pick the exact same #1 advisor even when persona is omitted."""
    from types import SimpleNamespace

    from hushh_mcp.one_adk import advisor_tools
    from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
    from hushh_mcp.one_adk.native_portfolio_context import STATE_IN_POD_PORTFOLIO_MIRROR
    from hushh_mcp.one_adk.state_keys import STATE_USER_ID

    uat_like_advisors = [
        {
            "name": "Andrew Garrett Kirkland",
            "firm": "YOUR WEALTH ADVISORS",
            "firmName": "YOUR WEALTH ADVISORS",
            "crd": "7413463",
            "verified": True,
            "ready": True,
            "connected": False,
            "feeStructure": "Fee-only · $500K min",
            "feeSummary": "Fee-only · $500K min",
            "specialties": [],
            "servicesOffered": [],
            "certifications": [],
            "bio": "Official IAPD records list Andrew Garrett Kirkland under CRD 7413463.",
        },
        {
            "name": "Elena Vance, CFA",
            "firm": "Vance Capital Advisors",
            "firmName": "Vance Capital Advisors",
            "crd": "847934",
            "verified": True,
            "ready": True,
            "connected": False,
            "certifications": ["CFA"],
            "specialties": ["Portfolio Management", "Retirement Planning"],
            "servicesOffered": ["Portfolio Management", "Retirement Planning"],
            "bio": "Fiduciary portfolio construction, equity concentration review, and multi-account retirement planning.",
        },
        {
            "name": "Marcus Sterling, CFP",
            "firm": "Sterling Wealth Fiduciary",
            "firmName": "Sterling Wealth Fiduciary",
            "crd": "873059",
            "verified": True,
            "ready": True,
            "connected": False,
            "certifications": ["CFP"],
            "specialties": ["Tax Planning", "Estate Planning"],
            "servicesOffered": ["Tax Planning", "Estate Planning"],
            "bio": "Tax-aware rebalancing, capital-gains harvesting, and cross-generational estate planning.",
        },
    ]

    class _Port:
        async def read_advisors(self, owner_id: str) -> dict:
            return {"setupStatus": {}, "advisors": uat_like_advisors, "activeRequests": []}

    mirror = {
        "currency": "USD",
        "total_value": 910_356.12,
        "cash_value": 41_379.82,
        "allocation": [
            {"bucket": "Equities", "percent": 91.1, "value": 829_391.49},
            {"bucket": "Cash", "percent": 4.5, "value": 41_379.82},
        ],
        "holdings": [
            {
                "symbol": "SPY",
                "name": "SPDR S&P 500 ETF",
                "market_value": 40_134.37,
                "cost_basis": 39_000.0,
                "unrealized_gain_loss": 1_134.37,
                "unrealized_gain_loss_pct": 2.91,
            },
        ],
    }
    ctx = SimpleNamespace(
        user_id="owner-r25",
        state={
            STATE_EXECUTION_SURFACE: "typed_chat",
            STATE_USER_ID: "owner-r25",
            STATE_IN_POD_PORTFOLIO_MIRROR: mirror,
        },
    )
    finance_ranked = rank_candidates_by_persona(uat_like_advisors, "careful")
    with advisor_tools.pod_advisor_scope(advisors_port=_Port()):
        chat_out = await advisor_tools.search_verified_advisors(ctx)

    assert finance_ranked[0]["name"] == "Marcus Sterling, CFP"
    assert chat_out["advisors"][0]["name"] == "Marcus Sterling, CFP"
    assert finance_ranked[0]["name"] == chat_out["advisors"][0]["name"]
    assert "trim" not in chat_out["advisors"][0]["call_script"].lower()


@pytest.mark.asyncio
async def test_n7_meta_buy_parity_and_r26_sell_badge(monkeypatch: pytest.MonkeyPatch) -> None:
    """N7: Chat keeps BUY for META on +3%+ green days and honors recent Finance committee verdicts; R26 uses Sell badge."""
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from hushh_mcp.one_adk import finance_domain_toolset as fdt
    from hushh_mcp.one_adk import finance_market_tools as fmt
    from hushh_mcp.one_adk import native_chat_output as nco
    from hushh_mcp.one_adk.live_portfolio_valuation import record_recent_committee_verdict
    from hushh_mcp.one_adk.state_keys import STATE_USER_ID

    prelim = fmt._build_preliminary_decision(
        "META",
        {
            "price": 712.46,
            "change_percent": 3.85,
            "week_52_high": 740.0,
            "pe_ratio": 27.1,
            "analyst_target_price": 820.0,
        },
        {
            "is_investable": True,
            "is_avoid": False,
            "tier": "ACE",
            "recommendation_bias": "BUY",
        },
    )
    assert prelim["stance"] == "BUY"
    assert "Buy META" in prelim["action_headline"]
    assert "staged" not in prelim["action_headline"].lower()

    record_recent_committee_verdict(
        owner_id="owner-n7",
        ticker="META",
        decision="BUY",
        summary="Strong earnings and free cash flow support buying META.",
    )
    monkeypatch.setattr(
        fdt,
        "get_cached_stock_verdict",
        AsyncMock(
            return_value={
                "status": "ok",
                "ticker": "META",
                "preliminary_decision": {
                    "stance": "HOLD",
                    "action_headline": "Hold META.",
                    "basis": "preliminary_public_research",
                },
            }
        ),
    )
    ctx = SimpleNamespace(user_id="owner-n7", state={STATE_USER_ID: "owner-n7"})
    verdict = await fdt.get_stock_verdict("META", tool_context=ctx)
    assert verdict["preliminary_decision"]["stance"] == "BUY"
    assert verdict["preliminary_decision"]["basis"] == "recent_finance_analysis"

    surfaces = nco._finance_tool_a2ui_surfaces(
        "get_cached_stock_verdict",
        {
            "status": "ok",
            "ticker": "TSLA",
            "screening": {
                "tier": "CORE",
                "recommendation_bias": "REDUCE",
                "quality_verdict": "Sell",
            },
            "quote": {"price": 393.33, "change_percent": 1.2},
            "preliminary_decision": {"stance": "REDUCE", "action_headline": "Sell TSLA."},
        },
        "ok",
    )
    serialized = json.dumps(surfaces)
    assert '"Sell"' in serialized
    assert '"Reduce"' not in serialized


def test_r25_active_sec_finra_advisor_outranks_unregistered_record() -> None:
    ranked = rank_candidates_by_persona(
        [
            {
                "name": "Andrew Stephen Williams",
                "firmName": "Not Currently Registered",
                "certifications": ["CFP"],
                "servicesOffered": ["Tax-Aware Rebalancing", "Estate Planning"],
                "feeSummary": "0.85%-1.10% AUM or $2,500 flat (Form ADV)",
                "ready": True,
            },
            {
                "name": "Marcus Sterling, CFP",
                "firmName": "Sterling Wealth Fiduciary",
                "certifications": ["CFP"],
                "servicesOffered": ["Tax-Aware Rebalancing", "Estate Planning"],
                "feeSummary": "0.85%-1.10% AUM or $2,500 flat (Form ADV)",
                "ready": True,
            },
        ],
        "careful",
    )
    assert ranked[0]["name"] == "Marcus Sterling, CFP"
