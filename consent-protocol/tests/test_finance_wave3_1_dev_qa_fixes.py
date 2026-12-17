# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Regression tests for Wave 3.1 live Dev QA & Jhumma PDF fixes."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from hushh_mcp.agents.finance.stock_committee_adk import _scrub_user_prose
from hushh_mcp.one_adk.finance_domain_toolset import (
    _compute_portfolio_optimizer_payload,
    _infer_observed_risk_profile,
    _normalize_financial_mirror,
)
from hushh_mcp.one_adk.semantic_prerouter import FINANCE_ROUTE_SPECS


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


def test_finance_skill_and_prerouter_ground_upload_and_stock_holding_checks() -> None:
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

    specs_by_id: dict[str, Any] = {spec.route_id: spec for spec in FINANCE_ROUTE_SPECS}
    statement_slice = specs_by_id["finance.statement_import"].layer3_slice
    verdict_slice = specs_by_id["finance.stock_verdict_debate"].layer3_slice
    assert "FinancePortfolioUpload" in statement_slice
    assert "show_portfolio_upload" not in statement_slice
    assert "read_portfolio_context" in verdict_slice
    assert "detail='expanded'" in verdict_slice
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
