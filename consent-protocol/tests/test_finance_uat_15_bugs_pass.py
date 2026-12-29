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


def test_blocker1_unpublished_advisor_fees_show_not_published_yet_including_demo_crds(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace

    from hushh_mcp.services import advisor_review_directory as ard

    demo_rows = [
        {
            "ria_profile_id": f"rid-{crd}",
            "user_id": f"adv-{crd}",
            "public_person_ref": f"ref-{crd}",
            "display_name": name,
            "advisory_status": "verified",
            "bio": "Fiduciary advisor.",
            "services_offered": ["portfolio_review"],
            "fee_structure": [],
            "certifications": [cert],
            "crd": crd,
            "regulator": "SEC",
            "min_engagement_amount": None,
            "min_engagement_currency": "USD",
            "key_id": "k1",
            "public_key_jwk": {"kty": "EC"},
        }
        for crd, name, cert in (
            ("847934", "Elena Vance, CFA", "CFA"),
            ("873059", "Marcus Sterling, CFP", "CFP"),
            ("6102945", "Priya Nair, ChFC", "ChFC"),
        )
    ]

    class _FakeResult:
        def __init__(self, rows: list[dict]):
            self._rows = rows

        def scalars(self):
            return SimpleNamespace(all=lambda: [r["user_id"] for r in self._rows])

        def mappings(self):
            return SimpleNamespace(all=lambda: self._rows)

    class _FakeConn:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def execute(self, stmt, params=None):
            sql = str(stmt)
            if "FROM ria_profiles r" in sql:
                return _FakeResult(demo_rows)
            if "FROM ria_profiles" in sql:
                return _FakeResult(demo_rows)
            return _FakeResult([])

    fake_engine = SimpleNamespace(connect=lambda: _FakeConn(), begin=lambda: _FakeConn())
    monkeypatch.setattr(ard, "get_db", lambda: SimpleNamespace(engine=fake_engine))
    monkeypatch.setattr(
        ard,
        "_get_schema_capabilities",
        lambda _conn, _eng: {
            "iam_ready": True,
            "has_contacts": False,
            "has_mp": False,
            "has_firms": False,
        },
    )
    monkeypatch.setattr(
        ard.OneLocationAgentService,
        "search_directory_candidates",
        lambda self, **kwargs: {
            "items": [{"userId": r["user_id"]} for r in demo_rows],
        },
    )

    out = ard.candidates(
        viewer="viewer-1",
        crds=["847934", "873059", "6102945"],
    )
    items = out["items"]
    assert len(items) == 3
    for item in items:
        fee_summary = str(item.get("feeSummary") or "")
        assert "not published yet" in fee_summary.lower(), (item["crd"], fee_summary)
        assert "%" not in fee_summary, (item["crd"], fee_summary)
        assert "$3,500" not in fee_summary and "$2,500" not in fee_summary


def test_blocker3_stage1_early_agent_complete_preserves_metrics_targets_sources_and_omits_missing_stance() -> (
    None
):
    from api.routes.finance.stream import _build_stage1_agent_complete_payload

    dossier = {
        "sec_facts": {
            "source": "SEC EDGAR",
            "latest_10k": {"revenue": 130_497_000_000, "net_income": 72_880_000_000},
        },
        "news": [
            {"title": "NVDA ships next-gen chips", "source": "Reuters"},
            {"title": "AI datacenter demand grows", "source": "Bloomberg"},
        ],
        "quote": {
            "price": 138.25,
            "pe_ratio": 42.1,
            "forward_pe": 31.5,
            "market_cap": 3_400_000_000_000,
            "analyst_target_price": 165.0,
            "source": "Yahoo Finance",
        },
        "peer_quotes": {
            "AMD": {"price": 124.0, "pe_ratio": 34.0},
            "AVGO": {"price": 232.0, "pe_ratio": 39.5},
        },
    }

    fund_ev = _build_stage1_agent_complete_payload(
        desk="fundamental",
        raw_desk={
            "summary": "Revenue doubled on data-center demand.",
            "stance": "BUY",
            "confidence": 0.84,
            "business_moat": "CUDA ecosystem moat.",
            "bull_case": "Sustained hyperscaler capex.",
            "bear_case": "Customer concentration risk.",
        },
        dossier=dossier,
    )
    assert fund_ev["key_metrics"]["revenue"] == 130_497_000_000
    assert fund_ev["bull_case"] == "Sustained hyperscaler capex."
    assert fund_ev["bear_case"] == "Customer concentration risk."
    assert fund_ev["sources"] == ["SEC EDGAR"]
    assert fund_ev["recommendation"] == "buy"
    assert fund_ev["confidence"] == pytest.approx(0.84)

    # Missing recommendation and confidence must be omitted rather than defaulted to hold / 0.65.
    sent_ev = _build_stage1_agent_complete_payload(
        desk="sentiment",
        raw_desk={
            "summary": "Headlines are mixed across supply chain reports.",
            "key_catalysts": ["Next-gen chip ramp"],
        },
        dossier=dossier,
    )
    assert "recommendation" not in sent_ev
    assert "confidence" not in sent_ev
    assert sent_ev["key_catalysts"] == ["Next-gen chip ramp"]
    assert sent_ev["sources"] == ["Bloomberg", "Reuters"]

    val_ev = _build_stage1_agent_complete_payload(
        desk="valuation",
        raw_desk={
            "summary": "Attractive forward multiple vs peers.",
            "valuation_verdict": "undervalued",
            "confidence": 78,
        },
        dossier=dossier,
    )
    assert val_ev["valuation_metrics"]["price"] == pytest.approx(138.25)
    assert val_ev["valuation_metrics"]["pe_ratio"] == pytest.approx(42.1)
    assert val_ev["price_targets"]["base_case"] == pytest.approx(165.0)
    assert "AMD" in val_ev["peer_comparison"] and "AVGO" in val_ev["peer_comparison"]
    assert val_ev["sources"] == ["Yahoo Finance"]
    assert val_ev["recommendation"] == "undervalued"
    assert val_ev["confidence"] == pytest.approx(0.78)
