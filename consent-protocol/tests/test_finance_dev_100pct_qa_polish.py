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


def test_is_dummy_advisor_profile_excludes_dasd_and_keeps_real_advisors() -> None:
    """Dev QA Pass A: dummy lowercase test profiles without CRD/firm must never leak into discovery."""
    from hushh_mcp.services.advisor_review_directory import is_dummy_advisor_profile

    assert is_dummy_advisor_profile(name="dasd", crd=None, firm_name=None) is True
    assert is_dummy_advisor_profile(name="test", crd="", firm_name="") is True
    assert is_dummy_advisor_profile(name="", crd=None, firm_name=None) is True
    assert (
        is_dummy_advisor_profile(
            name="Andrew Stephen Williams",
            crd="1037916",
            firm_name="Not Currently Registered",
        )
        is False
    )
    assert is_dummy_advisor_profile(name="Bob", crd="123456", firm_name=None) is False
    assert is_dummy_advisor_profile(name="Marcus Sterling, CFP", crd=None, firm_name=None) is False


@pytest.mark.asyncio
async def test_read_advisors_falls_back_to_service_directory_when_global_has_only_dummy(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Dev QA Pass B: One Chat Suggest an advisor must see verified service advisors if global only has dummy rows."""
    from hushh_mcp.services import advisor_review_directory, advisor_review_service
    from hushh_mcp.services.pod_data_door import _read_advisors

    def _fake_candidates(viewer: str, **kwargs: Any) -> dict[str, Any]:
        if kwargs.get("connected"):
            return {"items": [], "hasMore": False}
        if kwargs.get("service") == "portfolio_management":
            return {
                "items": [
                    {
                        "userId": "adv-1037916",
                        "riaProfileId": "ria-1037916",
                        "personRef": "11111111-1111-4111-8111-111111111111",
                        "name": "Andrew Stephen Williams",
                        "crd": "1037916",
                        "firmName": "Not Currently Registered",
                        "locality": "Naples, FL",
                        "feeSummary": "0.85%-1.10% AUM or $2,500 flat (Form ADV)",
                        "servicesOffered": ["Portfolio Management"],
                        "verified": True,
                        "ready": True,
                    }
                ],
                "hasMore": False,
            }
        if kwargs.get("service") is None:
            return {
                "items": [
                    {
                        "userId": "adv-dasd",
                        "personRef": "22222222-2222-4222-8222-222222222222",
                        "name": "dasd",
                        "crd": None,
                        "firmName": None,
                        "verified": True,
                        "ready": True,
                    }
                ],
                "hasMore": False,
            }
        return {"items": [], "hasMore": False}

    class _EmptyHistory:
        def history(self, _owner: str, current_ui: bool = True) -> dict[str, Any]:
            assert current_ui is True
            return {"items": []}

    monkeypatch.setattr(advisor_review_directory, "candidates", _fake_candidates)
    monkeypatch.setattr(advisor_review_service, "AdvisorReviewService", _EmptyHistory)

    state = await _read_advisors("owner-qa-1")
    names = [adv["name"] for adv in state["advisors"]]
    assert "dasd" not in names
    assert "Andrew Stephen Williams" in names
    assert state["advisors"][0]["crd"] == "1037916"


@pytest.mark.asyncio
async def test_stream_dossier_merges_closed_market_public_quote_parity(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """N5: Stream analysis must use resolve_public_market_quote (including closed-market fallback)."""
    from api.routes import market_quotes
    from api.routes.finance import stream as finance_stream
    from hushh_mcp.one_adk import finance_market_tools

    async def _fake_verdict(_ticker: str) -> dict[str, Any]:
        return {
            "status": "ok",
            "ticker": "SPY",
            "quote": {"ticker": "SPY", "price": 730.72, "change_percent_today": 0.46},
            "screening": {"is_investable": False, "is_avoid": False},
        }

    async def _fake_resolve(symbol: str, *, live: bool = True) -> dict[str, Any] | None:
        assert symbol == "SPY"
        assert live is True
        return {
            "symbol": "SPY",
            "price": 731.82,
            "change_percent": 0.61,
            "change_pct": 0.61,
            "quoted_at": "2026-12-21T20:55:00Z",
            "is_stale": True,
            "market_state": "closed",
        }

    async def _empty_async(*_args: Any, **_kwargs: Any) -> dict[str, Any]:
        return {}

    monkeypatch.setattr(finance_market_tools, "get_cached_stock_verdict", _fake_verdict)
    monkeypatch.setattr(market_quotes, "resolve_public_market_quote", _fake_resolve)
    monkeypatch.setattr(finance_stream, "fetch_shared_sec_facts", _empty_async)
    monkeypatch.setattr(finance_stream, "fetch_shared_news", _empty_async)

    dossier = await finance_stream._load_stream_committee_dossier(
        "SPY",
        user_id="owner-qa-1",
        consent_token="tok-test",  # noqa: S106
        renaissance_context={},
    )
    assert dossier["quote"]["price"] == 731.82
    assert dossier["quote"]["change_percent_today"] == 0.61


def test_compute_portfolio_analytics_detects_bond_funds_and_international_etfs() -> None:
    """Dev QA Pass B: DBLTX/Fixed Income and EWZ must not trigger false 'no bonds or intl' claims."""
    from hushh_mcp.one_adk.finance_domain_toolset import compute_portfolio_analytics

    analytics = compute_portfolio_analytics(
        {
            "total_value": 24274.88,
            "cash_value": 12345.68,
            "allocation": [
                {"bucket": "Equities", "value": 10854.16, "percent": 44.7},
                {"bucket": "Fixed Income", "value": 965.04, "percent": 4.0},
                {"bucket": "Cash", "value": 12345.68, "percent": 50.9},
            ],
            "holdings": [
                {"symbol": "SBSI", "name": "Southside Bancshares Inc.", "market_value": 6083.28},
                {
                    "symbol": "DBLTX",
                    "name": "DoubleLine Total Return Bond Fund",
                    "asset_type": "Fixed Income",
                    "market_value": 16.96,
                },
                {
                    "symbol": "EWZ",
                    "name": "iShares MSCI Brazil ETF",
                    "asset_type": "Equity",
                    "market_value": 149.40,
                },
            ],
        }
    )
    assert analytics["has_bonds"] is True
    assert analytics["has_international"] is True


@pytest.mark.asyncio
async def test_mark_portfolio_read_live_preserves_already_live_priced_pennies(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Dev QA Pass B: client-repriced price_basis='live' rows keep exact penny totals ($24,274.88)."""
    from hushh_mcp.one_adk import finance_live_valuation

    called = False

    async def _should_not_fetch(_symbols: list[str]) -> dict[str, Any]:
        nonlocal called
        called = True
        return {}

    monkeypatch.setattr(finance_live_valuation, "live_quotes", _should_not_fetch)
    result = await finance_live_valuation.mark_portfolio_read_live(
        {
            "status": "ok",
            "total_value": 24274.88,
            "holdings": {
                "positions": [
                    {
                        "ticker": "SBSI",
                        "quantity": 213.0,
                        "market_value": 6083.28,
                        "unrealized_gain": -306.72,
                        "unrealized_gain_pct": -4.8,
                        "price_basis": "live",
                    }
                ]
            },
        }
    )
    assert called is False
    assert result["total_value"] == 24274.88
    assert result["valuation"]["basis"] == "live"
    assert result["valuation"]["priced_live"] == 1


@pytest.mark.asyncio
async def test_reconcile_freshest_symbol_quotes_upgrades_older_batch_from_picks_cache(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """N5: Single-symbol stale blobs (SPY $730.72, META $724.28) upgrade to newer picks:us:* observations."""
    from api.routes import market_quotes
    from api.routes.finance import market_insights

    seeded: dict[str, dict[str, Any]] = {}

    class _FakeL1:
        def peek(self, key: str) -> Any:
            return None

        def items_with_prefix(self, prefixes: tuple[str, ...]) -> list[tuple[str, Any]]:
            assert prefixes == ("picks:us:",)
            return [
                (
                    "picks:us:test:v1",
                    SimpleNamespace(
                        fetched_at=1_798_000_000.0,
                        value={
                            "quotes": {
                                "SPY": {
                                    "symbol": "SPY",
                                    "price": 731.82,
                                    "change_percent": 0.61,
                                    "quoted_at": "2026-12-21T20:55:00Z",
                                },
                                "META": {
                                    "symbol": "META",
                                    "price": 723.81,
                                    "change_percent": 1.59,
                                    "quoted_at": "2026-12-21T20:44:00Z",
                                },
                            }
                        },
                    ),
                )
            ]

        def seed_entry(self, key: str, value: dict[str, Any], _ts: float) -> None:
            seeded[key] = dict(value)

    class _FakeStore:
        async def get_entry(self, _key: str) -> Any:
            return None

        async def find_latest_by_prefix(self, _prefix: str, limit: int = 6) -> list[Any]:
            assert limit >= 1
            return []

        async def set_entry(self, **_kwargs: Any) -> None:
            return None

    monkeypatch.setattr(market_insights, "market_insights_cache", _FakeL1())
    monkeypatch.setattr(market_insights, "get_market_cache_store_service", lambda: _FakeStore())

    resolved = {
        "SPY": {
            "symbol": "SPY",
            "price": 730.72,
            "change_percent": 0.46,
            "quoted_at": "2026-12-21T18:00:00Z",
        },
        "META": {
            "symbol": "META",
            "price": 724.28,
            "change_percent": 1.66,
            "quoted_at": "2026-12-21T18:07:00Z",
        },
    }
    await market_quotes._reconcile_freshest_symbol_quotes(
        ["SPY", "META"],
        resolved,
        fresh_ttl=120,
        stale=True,
    )
    assert resolved["SPY"]["price"] == 731.82
    assert resolved["SPY"]["change_percent"] == 0.61
    assert resolved["META"]["price"] == 723.81
    assert resolved["META"]["change_percent"] == 1.59
    assert seeded["quotes:sym:v1:SPY"]["price"] == 731.82
    assert seeded["quotes:sym:v1:META"]["price"] == 723.81


@pytest.mark.asyncio
async def test_overlay_us_priority_snapshots_reconciles_pick_rows_from_l2_symbol_cache(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """N5: Warm home cache hits must upgrade pick_rows/renaissance_list from L2 quotes:sym:v1:{SYM}."""
    from api.routes.finance import market_insights

    class _FakeSharedQuotes:
        async def load_indices(
            self, _warm_source: str
        ) -> tuple[dict[str, Any], bool, int, str, bool]:
            return ({"quotes": {}, "provider_status": {}}, False, 0, "memory", True)

    async def _fake_movers(_warm_source: str) -> tuple[dict[str, Any], bool, int, str, bool]:
        return ({"gainers": [], "losers": [], "active": []}, False, 0, "memory", True)

    class _FakeL1:
        def peek(self, key: str) -> Any:
            if key == "quotes:sym:v1:META":
                # Simulate an older L1 value on one Cloud Run instance while L2 has newer $724.65.
                return SimpleNamespace(
                    value={
                        "symbol": "META",
                        "price": 723.81,
                        "change_percent": 1.59,
                        "quoted_at": "2026-12-21T20:44:00Z",
                    }
                )
            return None

    class _FakeStore:
        async def get_entries(self, keys: list[str]) -> dict[str, Any]:
            assert "quotes:sym:v1:META" in keys
            return {
                "quotes:sym:v1:META": SimpleNamespace(
                    payload={
                        "symbol": "META",
                        "price": 724.65,
                        "change_percent": 1.71,
                        "quoted_at": "2026-12-21T20:55:00Z",
                    }
                )
            }

    monkeypatch.setattr(market_insights, "_shared_quotes", lambda: _FakeSharedQuotes())
    monkeypatch.setattr(market_insights, "_load_us_movers", _fake_movers)
    monkeypatch.setattr(market_insights, "market_insights_cache", _FakeL1())
    monkeypatch.setattr(market_insights, "get_market_cache_store_service", lambda: _FakeStore())

    meta_row = {
        "symbol": "META",
        "quote_symbol": "META",
        "price": 723.81,
        "change_pct": 1.59,
        "quoted_at": "2026-12-21T20:44:00Z",
        "as_of": "2026-12-21T20:44:00Z",
    }
    payload: dict[str, Any] = {
        "market_overview": [],
        "pick_rows": [dict(meta_row)],
        "renaissance_list": [dict(meta_row)],
        "watchlist": [dict(meta_row)],
        "spotlights": [dict(meta_row)],
        "provider_status": {},
        "meta": {},
    }

    await market_insights._overlay_us_priority_snapshots(payload, "request")
    for field in ("pick_rows", "renaissance_list", "watchlist", "spotlights"):
        assert payload[field][0]["price"] == 724.65
        assert payload[field][0]["change_pct"] == 1.71
        assert payload[field][0]["quoted_at"] == "2026-12-21T20:55:00Z"
