# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Chat portfolio answers read today's prices and plain next steps (Finance report, 21 Dec)."""

from __future__ import annotations

import json

import pytest

from hushh_mcp.one_adk import finance_domain_toolset as toolset
from hushh_mcp.one_adk import finance_live_valuation as live
from hushh_mcp.one_adk.finance_market_tools import _build_preliminary_decision
from hushh_mcp.one_adk.morphy_a2ui import build_verified_advisors_surface

pytestmark = pytest.mark.asyncio

# The tester's case: the 31 Oct statement shows META down $7,250; live it is up $29,645.
META_STATEMENT = {
    "symbol": "META",
    "name": "Meta Platforms",
    "currency": "USD",
    "quantity": 100,
    "market_value": 34350.0,
    "cost_basis": 41600.0,
    "unrealized_gain_loss": -7250.0,
}


def _quotes(monkeypatch, payload):
    live.clear_live_quotes_for_tests()
    calls: list[list[str]] = []

    async def fetch(symbols):
        calls.append(list(symbols))
        return payload

    monkeypatch.setattr(live, "_fetch_quote_payload", fetch)
    return calls


async def test_a_statement_loss_that_is_a_live_gain_reads_as_a_gain(monkeypatch):
    _quotes(monkeypatch, {"META": {"price": 712.45, "currency": "USD"}})
    mirror = toolset._normalize_financial_mirror(
        {"total_value": 34350.0, "holdings": [META_STATEMENT], "observation_date": "2026-10-31"}
    )

    marked = await live.mark_mirror_live(mirror)

    meta = marked["holdings"][0]
    assert meta["market_value"] == 71245.0
    assert meta["unrealized_gain_loss"] == 29645.0
    assert meta["unrealized_gain_loss_pct"] == 71.26
    assert meta["statement_unrealized_gain_loss"] == -7250.0
    assert marked["total_value"] == 71245.0
    assert marked["valuation"]["basis"] == "live"
    analytics = toolset.compute_portfolio_analytics(marked)
    assert analytics["losing_count"] == 0


async def test_cost_comes_from_the_statement_when_it_is_missing(monkeypatch):
    _quotes(monkeypatch, {"META": {"price": 712.45, "currency": "USD"}})
    row = {**META_STATEMENT, "cost_basis": None}

    marked = await live.mark_mirror_live(toolset._normalize_financial_mirror({"holdings": [row]}))

    assert marked["holdings"][0]["unrealized_gain_loss"] == 29645.0


async def test_no_quote_or_another_currency_keeps_statement_figures(monkeypatch):
    _quotes(monkeypatch, {"META": {"price": 600.0, "currency": "EUR"}})
    mirror = toolset._normalize_financial_mirror({"holdings": [META_STATEMENT]})

    marked = await live.mark_mirror_live(mirror)

    assert marked["holdings"][0]["unrealized_gain_loss"] == -7250.0
    assert marked["valuation"]["basis"] == "statement"


async def test_a_failed_quote_read_keeps_statement_figures(monkeypatch):
    live.clear_live_quotes_for_tests()

    async def broken(symbols):
        raise TimeoutError

    monkeypatch.setattr(live, "_fetch_quote_payload", broken)
    mirror = toolset._normalize_financial_mirror({"holdings": [META_STATEMENT]})

    marked = await live.mark_mirror_live(mirror)

    assert marked["holdings"][0]["unrealized_gain_loss"] == -7250.0
    assert marked["valuation"]["basis"] == "statement"


async def test_only_ticker_symbols_are_sent_and_quotes_are_reused(monkeypatch):
    calls = _quotes(monkeypatch, {"META": {"price": 712.45, "currency": "USD"}})
    mirror = toolset._normalize_financial_mirror({"holdings": [META_STATEMENT]})

    await live.mark_mirror_live(mirror)
    await live.mark_mirror_live(mirror)

    assert calls == [["META"]]


async def test_the_portfolio_read_handed_to_the_model_is_priced_live(monkeypatch):
    _quotes(monkeypatch, {"META": {"price": 712.45, "currency": "USD"}})
    read = {
        "status": "ok",
        "source": "statement",
        "total_value": 34350.0,
        "holdings": {
            "positions": [
                {
                    "ticker": "META",
                    "name": "Meta Platforms",
                    "currency": "USD",
                    "market_value": 34350.0,
                    "quantity": 100.0,
                    "cost_basis": 41600.0,
                    "unrealized_gain": -7250.0,
                    "unrealized_gain_pct": -17.43,
                }
            ],
            "total_count": 1,
            "matched_count": 1,
        },
    }

    marked = await live.mark_portfolio_read_live(read)

    position = marked["holdings"]["positions"][0]
    assert position["unrealized_gain"] == 29645.0
    assert position["unrealized_gain_pct"] == 71.26
    assert marked["valuation"]["basis"] == "live"
    json.dumps(marked, allow_nan=False)


def test_each_loser_gets_one_plain_step():
    analytics = toolset.compute_portfolio_analytics(
        {
            "total_value": 100000.0,
            "holdings": [
                {
                    "symbol": "AAA",
                    "market_value": 9500.0,
                    "cost_basis": 10000.0,
                    "unrealized_gain_loss": -500.0,
                    "unrealized_gain_loss_pct": -5.0,
                },
                {
                    "symbol": "BBB",
                    "market_value": 12000.0,
                    "cost_basis": 20000.0,
                    "unrealized_gain_loss": -8000.0,
                    "unrealized_gain_loss_pct": -40.0,
                },
            ],
        }
    )

    steps = {
        row["symbol"]: row["next_step"]
        for row in analytics["losers_summary"]["top_losses_by_amount"]
    }
    assert steps["AAA"]["action"] == "hold"
    assert steps["BBB"]["action"] == "watch"
    assert "66.7%" in steps["BBB"]["text"] and "12.0% of your portfolio" in steps["BBB"]["text"]
    assert all(step["action"] in {"hold", "watch"} for step in steps.values())


def test_the_first_step_is_grounded_in_this_portfolio():
    payload = toolset._compute_portfolio_optimizer_payload(
        {
            "total_value": 100000.0,
            "cash_value": 2000.0,
            "observation_date": "2026-10-31",
            "is_stale_gt_30d": True,
            "holdings": [
                {
                    "symbol": sym,
                    "market_value": 14000.0,
                    "cost_basis": 12000.0,
                    "unrealized_gain_loss": 2000.0,
                    "unrealized_gain_loss_pct": 16.7,
                }
                for sym in ("AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "TSLA")
            ]
            + [
                {
                    "symbol": "INTC",
                    "market_value": 14000.0,
                    "cost_basis": 20000.0,
                    "unrealized_gain_loss": -6000.0,
                    "unrealized_gain_loss_pct": -30.0,
                }
            ],
        },
        risk_profile="balanced",
    )

    assert payload["first_step"]["kind"] == "stock_share"
    assert "98.0% of your money is in stocks" in payload["first_step"]["text"]
    assert any("INTC is down 30.0%" in line for line in payload["also_consider"])
    assert "Link your bank" not in json.dumps(payload)


def test_plans_use_plain_words():
    payload = toolset._compute_portfolio_optimizer_payload(
        {
            "total_value": 100000.0,
            "holdings": [
                {
                    "symbol": "NVDA",
                    "market_value": 60000.0,
                    "unrealized_gain_loss": -1.0,
                    "unrealized_gain_loss_pct": -0.1,
                },
                {"symbol": "VOO", "market_value": 40000.0},
            ],
        },
        risk_profile="balanced",
    )
    text = json.dumps(payload["plans"]) + json.dumps(payload["first_step"])
    for word in ("Trim", "staging", "harvesting", "dollar-cost", "cadence", "fiduciary"):
        assert word not in text


@pytest.mark.parametrize(
    "screening",
    [{"is_avoid": True}, {"recommendation_bias": "BUY", "is_investable": True}, {}],
)
def test_stock_views_say_buy_hold_or_sell(screening):
    decision = _build_preliminary_decision(
        "TSLA", {"price": 400.0, "change_percent_today": 0.5}, screening
    )

    headline = decision["action_headline"]
    assert headline.split()[0] in {"Buy", "Hold", "Sell"}
    for word in ("Reduce", "Avoid", "staged", "tranche", "conviction", "committee", "\u2014"):
        assert word not in headline + decision["disclaimer"]


def test_the_advisor_fee_is_shown_in_full():
    surface = build_verified_advisors_surface(
        advisors=[
            {
                "name": "Andrew Example",
                "firm": "Example Wealth",
                "crd": "1234567",
                "fee_structure": "0.85%\u20131.10% AUM or $2,500 flat (Form ADV)",
            }
        ]
    )

    assert "$2,500 flat" in json.dumps(surface, ensure_ascii=False)
