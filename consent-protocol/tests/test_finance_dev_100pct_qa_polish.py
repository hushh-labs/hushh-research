# SPDX-License-Identifier: Apache-2.0
"""Regression tests for converged Dev Finance + One Chat 100% QA polish (#10926)."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from hushh_mcp.agents.finance.stock_committee_adk import (
    _scrub_user_prose,
    prepare_ticker_dossier,
)
from hushh_mcp.one_adk.advisor_tools import pod_advisor_scope, search_verified_advisors
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.finance_market_tools import _build_preliminary_decision
from hushh_mcp.one_adk.state_keys import STATE_USER_ID


class _StubAdvisorsPort:
    def __init__(self, advisors: list[dict[str, Any]]) -> None:
        self._advisors = advisors

    async def read_advisors(self, owner_id: str) -> dict[str, Any]:
        assert owner_id
        return {
            "setupStatus": {"hasActiveAdvisor": False},
            "activeRequests": [],
            "advisors": list(self._advisors),
        }


def _typed_ctx(owner: str = "owner-qa-1") -> Any:
    return SimpleNamespace(
        user_id=owner,
        state={
            STATE_EXECUTION_SURFACE: "typed_chat",
            STATE_USER_ID: owner,
        },
    )


@pytest.mark.asyncio
async def test_search_verified_advisors_falls_back_when_inferred_specialty_misses() -> None:
    """R25: Inferred query/specialty tags must never hide real directory advisors."""
    port = _StubAdvisorsPort(
        [
            {
                "name": "Andrew Stephen Williams",
                "firm": "Not Currently Registered",
                "crd": "1037916",
                "verified": True,
                "ready": True,
                "specialties": ["Portfolio Management", "Retirement Planning"],
                "feeStructure": "0.85%-1.10% AUM or $2,500 flat (Form ADV)",
                "locality": "Naples, FL",
            }
        ]
    )
    with pod_advisor_scope(advisors_port=port):
        result = await search_verified_advisors(
            _typed_ctx(),
            query="tax-loss harvesting concentration",
            specialty="tax-loss harvesting",
        )

    assert result["status"] == "ok"
    assert result["count"] == 1
    assert result["filter_fallback"] is True
    assert result["advisors"][0]["name"] == "Andrew Stephen Williams"
    assert result["advisors"][0]["crd"] == "1037916"
    assert "$2,500 flat" in result["advisors"][0]["fee_structure"]


def test_meta_preliminary_buy_decision_leads_unambiguously_with_buy() -> None:
    """N7 + R26: BUY stance leads with Buy directly and forbids Hold-hedging."""
    decision = _build_preliminary_decision(
        "META",
        quote={
            "price": 724.28,
            "change_percent_today": 1.66,
            "week_52_high": 779.82,
            "pe_ratio": 24.65,
            "analyst_target_price": 841.31,
        },
        screening={
            "is_investable": True,
            "is_avoid": False,
            "recommendation_bias": "STRONG_BUY",
            "fcf_billions": 54.1,
        },
    )
    assert decision is not None
    assert decision["stance"] == "BUY"
    assert decision["action_headline"].startswith("Buy META.")
    assert "never hedge" in decision["plain_wording_rule"].lower()
    assert "staged" not in decision["action_headline"].lower()


@pytest.mark.asyncio
async def test_stock_committee_scrubs_caution_token_and_normalizes_bias() -> None:
    """R26: Unscreened CAUTION bias must never leak uppercase CAUTION into dossier/prose."""
    cleaned = _scrub_user_prose(
        "TSLA carries a quantitative CAUTION bias and staged adds in this committee debate."
    )
    assert "CAUTION" not in cleaned
    assert "staged adds" not in cleaned.lower()
    assert "committee debate" not in cleaned.lower()

    async def _screening(_sym: str) -> dict[str, Any]:
        return {
            "is_investable": False,
            "is_avoid": False,
            "recommendation_bias": "CAUTION",
            "investment_thesis": "Watch valuation with CAUTION bias.",
            "sector_peers": [],
        }

    dossier = await prepare_ticker_dossier(
        "TSLA",
        screening_fetcher=_screening,
        use_dossier_cache=False,
    )
    assert dossier["screening"]["recommendation_bias"] == "neutral"
    assert "CAUTION" not in (dossier["screening"]["summary"] or "")
