# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Regression tests for Wave 3.1 live Dev QA & Jhumma PDF fixes."""

from __future__ import annotations

from pathlib import Path

from hushh_mcp.agents.finance.stock_committee_adk import _scrub_user_prose
from hushh_mcp.one_adk.finance_domain_toolset import (
    _compute_portfolio_optimizer_payload,
    _infer_observed_risk_profile,
    _normalize_financial_mirror,
)


def test_scrub_user_prose_never_truncates_mid_word_or_mid_sentence() -> None:
    ko_narrative = (
        "Hold off on buying Coca-Cola right now, or simply hold if you already own it. "
        "While the company is steadily growing sales and profits and pays a reliable 2.25% dividend, "
        "the stock price at $92.97 is sitting near its yearly high after a strong three-month run, "
        "making it an expensive entry point for a balanced investor. "
        "Our analysts are split: fundamental and valuation specialists prefer waiting for a better entry, "
        "while sentiment notes positive near-term momentum."
    )
    # Full narrative fits cleanly inside the updated 720-char budget without truncation.
    full = _scrub_user_prose(ko_narrative, max_len=720)
    assert full == ko_narrative
    assert full.endswith(".")

    # Under a tighter budget, trim cleanly at a sentence boundary rather than mid-clause.
    tight = _scrub_user_prose(ko_narrative, max_len=360)
    assert len(tight) <= 360
    assert tight.endswith(".")
    assert "fundamental and" not in tight

    # Single run-on sentence without a period trims cleanly at a word boundary with ellipsis.
    run_on = "word " * 80
    trimmed = _scrub_user_prose(run_on, max_len=120)
    assert len(trimmed) <= 123
    assert trimmed.endswith("...")
    assert not trimmed.endswith("w...")


def test_optimizer_excludes_cash_from_single_position_concentration() -> None:
    """CASH (48.5%) must be measured in Cash buffer, never flagged as top concentrated stock."""
    mirror = _normalize_financial_mirror(
        {
            "currency": "USD",
            "cash_balance": 12461.25,
            "holdings": [
                {
                    "symbol": "CASH",
                    "name": "U S Dollar",
                    "market_value": 12345.67,
                    "is_cash_equivalent": True,
                },
                {
                    "symbol": "SBSI",
                    "name": "Southside Bancshares Inc.",
                    "market_value": 7397.00,
                    "cost_basis": 6800.00,
                    "unrealized_gain_loss": 597.00,
                    "unrealized_gain_loss_pct": 8.78,
                },
                {
                    "symbol": "NHX105509",
                    "name": "NH Portfolio 1055",
                    "market_value": 1373.00,
                    "cost_basis": 1500.06,
                    "unrealized_gain_loss": -127.06,
                    "unrealized_gain_loss_pct": -8.47,
                },
                {
                    "symbol": "EWZ",
                    "name": "iShares MSCI Brazil ETF",
                    "market_value": 4230.73,
                    "cost_basis": 4120.00,
                    "unrealized_gain_loss": 110.73,
                    "unrealized_gain_loss_pct": 2.69,
                },
            ],
        }
    )
    payload = _compute_portfolio_optimizer_payload(mirror, risk_profile="balanced")
    conc_row = next(row for row in payload["health_radar"] if row["dimension"] == "Concentration")
    cash_row = next(row for row in payload["health_radar"] if row["dimension"] == "Cash buffer")

    # Top non-cash position is SBSI (~29.2%), NOT CASH (~48.7%).
    assert "48.7%" not in conc_row["detail"]
    assert "48.5%" not in conc_row["detail"]
    assert "29.2%" in conc_row["detail"]
    assert any("SBSI" in plan["title"] for plan in payload["plans"])
    assert not any("Trim concentration in CASH" in plan["title"] for plan in payload["plans"])
    assert "49.2% cash" == cash_row["detail"]
    assert payload["position_count"] == 4


def test_infer_observed_risk_profile_distinguishes_growth_vs_conservative() -> None:
    aggressive_mirror = _normalize_financial_mirror(
        {
            "currency": "USD",
            "holdings": [
                {"symbol": "NVDA", "name": "NVIDIA Corp", "market_value": 164436.0},
                {"symbol": "CCL", "name": "Carnival Corp", "market_value": 92890.0},
                {"symbol": "TSLA", "name": "Tesla Inc", "market_value": 56365.0},
                {"symbol": "META", "name": "Meta Platforms", "market_value": 34351.0},
                {
                    "symbol": "CASH",
                    "name": "Cash Sweep",
                    "market_value": 20000.0,
                    "is_cash_equivalent": True,
                },
            ],
        }
    )
    assert _infer_observed_risk_profile(aggressive_mirror) == "growth"

    conservative_mirror = _normalize_financial_mirror(
        {
            "currency": "USD",
            "holdings": [
                {"symbol": "BND", "name": "Vanguard Total Bond", "market_value": 60000.0},
                {
                    "symbol": "CASH",
                    "name": "Cash Sweep",
                    "market_value": 20000.0,
                    "is_cash_equivalent": True,
                },
                {"symbol": "JNJ", "name": "Johnson & Johnson", "market_value": 20000.0},
            ],
        }
    )
    assert _infer_observed_risk_profile(conservative_mirror) == "conservative"


def test_finance_skill_grounds_upload_and_stock_holding_checks() -> None:
    skill_path = (
        Path(__file__).resolve().parents[1]
        / "hushh_mcp"
        / "agents"
        / "one"
        / "skills"
        / "finance-and-wallet"
        / "SKILL.md"
    )
    content = skill_path.read_text(encoding="utf-8")
    assert "\u2014" not in content
    assert "\u2013" not in content
    assert "FinancePortfolioUpload" in content
    assert "read_portfolio_context" in content

    assert 'detail="expanded"' in content

    from hushh_mcp.one_adk.portfolio_context_contract import (
        portfolio_context_parameters,
        validate_portfolio_context_request,
    )

    assert "detail" in portfolio_context_parameters(2)["required"]
    validated = validate_portfolio_context_request(
        {"section": "holdings", "source": "active", "detail": "expanded", "ticker": "META"}
    )
    assert validated["detail"] == "expanded"
    assert validated["ticker"] == "META"


def _finance_skill_text() -> str:
    skill_path = (
        Path(__file__).resolve().parents[1]
        / "hushh_mcp"
        / "agents"
        / "one"
        / "skills"
        / "finance-and-wallet"
        / "SKILL.md"
    )
    return skill_path.read_text(encoding="utf-8")


def test_finance_skill_sources_a_standalone_public_limit_question() -> None:
    """A public figure such as a 401(k) contribution limit must carry a named
    source and the year it applies to, with no portfolio or Plaid data in the
    turn at all."""
    content = _finance_skill_text()
    assert (
        "Name its source with `google_search` and the year it applies to; "
        "never state it as current with no source and no date."
    ) in content


def test_finance_skill_still_sources_a_public_limit_next_to_a_portfolio_read() -> None:
    """The citation rule for a public figure holds even when the same turn
    also answers a personal portfolio or Plaid question, so reading
    `read_portfolio_context` must never excuse skipping the public figure's
    own source and year."""
    content = _finance_skill_text()
    assert (
        "Source and date the public figure even when the same turn also answers "
        "from `read_portfolio_context` or Plaid data for a different, personal "
        "part of the reply"
    ) in content


def test_finance_skill_never_sources_the_owners_own_private_figures() -> None:
    """A private figure from Plaid or a saved receipt must never be looked up
    or cited externally; it is grounded only in the owner's own authorized
    record, not something to verify online."""
    content = _finance_skill_text()
    assert (
        "Never source or look up the owner's own private figures "
        "(Plaid balances, portfolio holdings, receipt totals, account values) "
        "externally."
    ) in content
