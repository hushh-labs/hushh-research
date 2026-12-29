"""Regression tests covering backend fixes for all 15 live UAT Finance & One Chat bugs."""

from __future__ import annotations

from types import SimpleNamespace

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


def test_residual_bug08_saved_stock_verdicts_reconcile_chat_prose_and_bias_over_public_buy() -> (
    None
):
    from api.routes.one.agent_context import sanitize_agent_context
    from hushh_mcp.one_adk import live_portfolio_valuation as lpv
    from hushh_mcp.one_adk.agent_tree import _reconcile_cached_verdict_with_owner_analysis

    sanitized = sanitize_agent_context(
        {
            "route_family": "/one/chat",
            "saved_stock_verdicts": {
                "amzn": {
                    "decision": "hold",
                    "summary": "Balanced valuation after recent run-up.",
                    "updated_at": "2026-12-29T07:10:00Z",
                },
                "nvda": {
                    "decision": "buy",
                    "summary": "Strong datacenter demand and margin expansion.",
                    "updated_at": "2026-12-29T07:12:00Z",
                },
                "tsla": {
                    "decision": "reduce",
                    "summary": "Contact owner@example.com for details",
                    "updated_at": "2026-12-29T07:11:00Z",
                },
                "INVALID TICKER!": {"decision": "BUY"},
            },
        }
    )
    verdicts = sanitized.get("saved_stock_verdicts")
    assert isinstance(verdicts, dict)
    assert verdicts["AMZN"]["decision"] == "HOLD"
    assert verdicts["AMZN"]["summary"] == "Balanced valuation after recent run-up."
    assert verdicts["NVDA"]["decision"] == "BUY"
    assert verdicts["TSLA"]["decision"] == "SELL"
    assert "summary" not in verdicts["TSLA"]  # PII email stripped
    assert "INVALID TICKER!" not in verdicts

    ctx = SimpleNamespace(
        user_id="owner-amzn-retest",
        state={
            "hussh:user_id": "owner-amzn-retest",
            "hussh:voice_context": sanitized,
        },
    )

    # 1. HOLD verdict: forbids Buy/Sell phrases, never forbids Hold, shows saved date.
    tool_resp = {
        "status": "ok",
        "ticker": "AMZN",
        "screening": {
            "is_investable": True,
            "is_avoid": False,
            "recommendation_bias": "BUY",
        },
        "preliminary_decision": {
            "stance": "BUY",
            "action_headline": "Buy AMZN. Strong business and cash-flow profile.",
            "basis": "preliminary_public_research",
        },
    }
    _reconcile_cached_verdict_with_owner_analysis(ctx, tool_resp)
    assert tool_resp["preliminary_decision"]["stance"] == "HOLD"
    assert tool_resp["preliminary_decision"]["basis"] == "recent_finance_analysis"
    assert tool_resp["preliminary_decision"]["saved_verdict_date"] == "2026-12-29"
    assert tool_resp["preliminary_decision"]["action_headline"].startswith(
        "Hold AMZN (saved 2026-12-29)."
    )
    assert "Buy AMZN" not in tool_resp["preliminary_decision"]["action_headline"]
    hold_rule = tool_resp["preliminary_decision"]["plain_wording_rule"]
    assert "NEVER write 'Buy AMZN', 'Why It Is a Buy', 'Sell AMZN', 'Why It Is a Sell'" in hold_rule
    assert "'Hold AMZN'" in hold_rule.split("NEVER write")[0]
    assert "'Hold AMZN'" not in hold_rule.split("NEVER write")[1]
    assert tool_resp["screening"]["recommendation_bias"] == "HOLD"

    # 2. BUY verdict: leads with Buy NVDA and forbids Hold/Sell, NEVER forbids Buy NVDA;
    #    when live screening raises is_avoid=True, the live avoid flag MUST STAY True with saved date shown.
    nvda_resp = {
        "status": "ok",
        "ticker": "NVDA",
        "screening": {
            "recommendation_bias": "HOLD",
            "is_avoid": True,
            "avoid_reason": "Active SEC accounting inquiry",
        },
        "preliminary_decision": {
            "stance": "HOLD",
            "action_headline": "Hold NVDA. Wait for pullback.",
        },
    }
    _reconcile_cached_verdict_with_owner_analysis(ctx, nvda_resp)
    assert nvda_resp["preliminary_decision"]["stance"] == "BUY"
    assert nvda_resp["preliminary_decision"]["saved_verdict_date"] == "2026-12-29"
    assert nvda_resp["preliminary_decision"]["action_headline"].startswith(
        "Buy NVDA (saved 2026-12-29)."
    )
    assert nvda_resp["screening"]["recommendation_bias"] == "BUY"
    assert nvda_resp["screening"]["is_avoid"] is True
    assert (
        "Active SEC accounting inquiry"
        in nvda_resp["preliminary_decision"]["live_screening_warning"]
    )
    buy_rule = nvda_resp["preliminary_decision"]["plain_wording_rule"]
    buy_forbidden = buy_rule.split("NEVER write")[1]
    assert "'Hold NVDA'" in buy_forbidden and "'Sell NVDA'" in buy_forbidden
    assert "'Buy NVDA'" not in buy_forbidden
    assert "'Why It Is a Buy'" not in buy_forbidden
    assert "IMPORTANT LIVE WARNING" in buy_rule and "saved 2026-12-29" in buy_rule

    # 3. SELL (from REDUCE) with empty summary: leads with Sell TSLA and forbids Buy/Hold, NEVER forbids Sell TSLA.
    tsla_resp = {
        "status": "ok",
        "ticker": "TSLA",
        "screening": {"recommendation_bias": "BUY", "is_avoid": False},
        "preliminary_decision": {
            "stance": "BUY",
            "action_headline": "Buy TSLA. Strong momentum.",
        },
    }
    _reconcile_cached_verdict_with_owner_analysis(ctx, tsla_resp)
    assert tsla_resp["preliminary_decision"]["stance"] == "SELL"
    assert tsla_resp["preliminary_decision"]["action_headline"].startswith("Sell TSLA")
    assert tsla_resp["screening"]["recommendation_bias"] == "SELL"
    sell_rule = tsla_resp["preliminary_decision"]["plain_wording_rule"]
    sell_forbidden = sell_rule.split("NEVER write")[1]
    assert "'Buy TSLA'" in sell_forbidden and "'Why It Is a Buy'" in sell_forbidden
    assert "'Hold TSLA'" in sell_forbidden
    assert "'Sell TSLA'" not in sell_forbidden
    assert "'Why It Is a Sell'" not in sell_forbidden

    # 4. Stale saved_stock_verdicts timestamp must NOT overwrite a newer in-pod committee verdict or reset TTL.
    stale_owner = "owner-stale-verdict-guard"
    lpv.record_recent_committee_verdict(
        owner_id=stale_owner,
        ticker="MSFT",
        decision="SELL",
        summary="Fresh completed in-pod analysis",
        updated_at="2026-12-29T09:00:00Z",
    )
    ts_before = lpv._RECENT_COMMITTEE_VERDICTS[(stale_owner, "MSFT")][0]
    lpv.record_recent_committee_verdict(
        owner_id=stale_owner,
        ticker="MSFT",
        decision="BUY",
        summary="Older stale-first PKM snapshot",
        updated_at="2026-12-20T10:00:00Z",
    )
    ts_after = lpv._RECENT_COMMITTEE_VERDICTS[(stale_owner, "MSFT")][0]
    cached = lpv.get_recent_committee_verdict(owner_id=stale_owner, ticker="MSFT")
    assert cached is not None
    assert cached["stance"] == "SELL"
    assert cached["summary"] == "Fresh completed in-pod analysis"
    assert ts_after == ts_before

    # Undated stale client entry must also not overwrite a newer timestamped committee verdict.
    lpv.record_recent_committee_verdict(
        owner_id=stale_owner,
        ticker="MSFT",
        decision="BUY",
        summary="Undated stale entry",
        updated_at="",
    )
    cached_after_undated = lpv.get_recent_committee_verdict(owner_id=stale_owner, ticker="MSFT")
    assert cached_after_undated is not None and cached_after_undated["stance"] == "SELL"

    # resolve_owner_stock_verdict also chooses the newer in-pod verdict over a stale turn entry.
    stale_ctx = SimpleNamespace(
        user_id=stale_owner,
        state={
            "hussh:user_id": stale_owner,
            "hussh:voice_context": {
                "saved_stock_verdicts": {
                    "MSFT": {
                        "decision": "BUY",
                        "summary": "Older stale-first PKM snapshot",
                        "updated_at": "2026-12-20T10:00:00Z",
                    }
                }
            },
        },
    )
    chosen = lpv.resolve_owner_stock_verdict(stale_ctx, owner_id=stale_owner, ticker="MSFT")
    assert chosen is not None and chosen["stance"] == "SELL"


def test_residual_bug05_live_voice_pod_handle_authorizes_owner_and_bridges_mirror(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from hushh_mcp.one_adk import finance_domain_toolset as fdt
    from hushh_mcp.one_adk.native_portfolio_context import (
        cache_ephemeral_portfolio_mirror,
        get_latest_ephemeral_portfolio_mirror_for_owner,
    )

    monkeypatch.setenv("HUSSH_ID", "ha1_live_voice_pod_owner")
    monkeypatch.setattr(fdt, "pod_mode", lambda: True)

    # Live Voice binds ADK session.user_id to HUSSH_ID (ha1_...) while STATE_USER_ID
    # and temp:one_authenticated_pod_owner hold the verified Firebase UID.
    voice_ctx = SimpleNamespace(
        user_id="ha1_live_voice_pod_owner",
        state={
            "hussh:user_id": "email_voice_owner_1",
            "temp:one_authenticated_pod_owner": "email_voice_owner_1",
        },
    )
    resolved_uid, err = fdt._resolve_owner_authority(voice_ctx)
    assert err is None
    assert resolved_uid == "email_voice_owner_1"

    # Foreign / spoofed user_id must still fail closed.
    spoofed_ctx = SimpleNamespace(
        user_id="email_attacker_999",
        state={
            "hussh:user_id": "email_voice_owner_1",
            "temp:one_authenticated_pod_owner": "email_voice_owner_1",
        },
    )
    bad_uid, bad_err = fdt._resolve_owner_authority(spoofed_ctx)
    assert bad_uid is None
    assert bad_err == "pod_owner_mismatch"

    # Owner-scoped ephemeral mirror bridges chat -> voice on the same pod without leaking cross-user.
    cache_ephemeral_portfolio_mirror(
        "email_voice_owner_1",
        "conv_chat_thread_1",
        {
            "status": "ok",
            "total_value": 1752848.73,
            "holdings": {"positions": [{"ticker": "AMZN", "market_value": 164460.0}]},
        },
    )
    bridged = get_latest_ephemeral_portfolio_mirror_for_owner("email_voice_owner_1")
    assert bridged is not None
    assert bridged["total_value"] == pytest.approx(1752848.73)
    assert get_latest_ephemeral_portfolio_mirror_for_owner("email_other_owner_2") is None


@pytest.mark.asyncio
async def test_kushal_blocker1_real_adk_create_session_and_live_plugin_reads_owner_in_finance_tool(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Proves real ADK 2.15 InMemorySessionService.create_session drops temp: keys and
    LiveOwnerFinanceStatePlugin restores them per invocation so read_portfolio_snapshot
    resolves the owner cleanly inside a real ToolContext."""
    from google.adk.agents import LlmAgent
    from google.adk.agents.invocation_context import InvocationContext
    from google.adk.sessions import InMemorySessionService
    from google.adk.tools.tool_context import ToolContext

    from hushh_mcp.one_adk import finance_domain_toolset as fdt
    from hushh_mcp.one_adk.agent_tree import ONE_APP_NAME, STATE_USER_ID
    from hushh_mcp.operons.voice import LiveOwnerFinanceStatePlugin

    monkeypatch.setenv("HUSSH_ID", "ha1_live_voice_pod_owner")
    monkeypatch.setattr(fdt, "pod_mode", lambda: True)

    async def _passthrough_live(mirror: dict) -> dict:
        return mirror

    monkeypatch.setattr(fdt, "mark_mirror_live", _passthrough_live)

    session_service = InMemorySessionService()
    # Negative control: ADK 2.15 create_session strips temp: keys from initial state.
    probe_session = await session_service.create_session(
        app_name=ONE_APP_NAME,
        user_id="ha1_live_voice_pod_owner",
        session_id="voice_drop_probe",
        state={
            STATE_USER_ID: "email_voice_owner_real",
            "temp:one_authenticated_pod_owner": "email_voice_owner_real",
        },
    )
    assert "temp:one_authenticated_pod_owner" not in probe_session.state
    probe_inv = InvocationContext(
        invocation_id="inv_voice_drop_probe",
        agent=LlmAgent(name="voice_probe_agent", model="gemini-2.0-flash"),
        session=probe_session,
        session_service=session_service,
    )
    probe_snapshot = await fdt.read_portfolio_snapshot(ToolContext(invocation_context=probe_inv))
    assert probe_snapshot["status"] == "owner_mismatch"

    # Real flow: create_session holds only persistent session state; LiveOwnerFinanceStatePlugin
    # injects temp: pod owner, thread id, and portfolio mirror per invocation.
    session = await session_service.create_session(
        app_name=ONE_APP_NAME,
        user_id="ha1_live_voice_pod_owner",
        session_id="voice_live_real_1",
        state={STATE_USER_ID: "email_voice_owner_real"},
    )
    plugin = LiveOwnerFinanceStatePlugin(
        owner_user_id="email_voice_owner_real",
        session_id="voice_live_real_1",
        portfolio_mirror={
            "status": "ok",
            "currency": "USD",
            "total_value": 1752848.73,
            "cash_value": 900226.92,
            "holdings": {
                "positions": [
                    {
                        "ticker": "AMZN",
                        "name": "Amazon.com Inc.",
                        "quantity": 600,
                        "market_value": 164460.0,
                        "cost_basis": 118500.0,
                        "sector": "Consumer Discretionary",
                    }
                ]
            },
        },
    )
    inv_ctx = InvocationContext(
        invocation_id="inv_voice_real_1",
        agent=LlmAgent(name="voice_test_agent", model="gemini-2.0-flash"),
        session=session,
        session_service=session_service,
    )
    await plugin.before_run_callback(invocation_context=inv_ctx)
    tool_ctx = ToolContext(invocation_context=inv_ctx)
    await plugin.before_tool_callback(
        tool=SimpleNamespace(name="read_portfolio_snapshot"),
        tool_args={},
        tool_context=tool_ctx,
    )

    snapshot = await fdt.read_portfolio_snapshot(tool_ctx)
    assert snapshot["status"] == "ok", snapshot
    assert snapshot["total_value"] == pytest.approx(1752848.73)
    assert any(row.get("symbol") == "AMZN" for row in snapshot.get("top_holdings", []))


def test_kushal_blocker2_old_saved_buy_never_suppresses_live_avoid_warning() -> None:
    """Proves a year-old saved Buy preserves live screening is_avoid=True and shows saved date."""
    from hushh_mcp.one_adk.live_portfolio_valuation import (
        apply_owner_verdict_to_cached_stock_response,
    )

    resp = {
        "status": "ok",
        "ticker": "XYZ",
        "screening": {
            "is_investable": False,
            "is_avoid": True,
            "avoid_reason": "Material restatement warning issued this week",
            "recommendation_bias": "AVOID",
        },
        "preliminary_decision": {
            "stance": "AVOID",
            "action_headline": "Sell XYZ.",
        },
    }
    applied = apply_owner_verdict_to_cached_stock_response(
        resp,
        {
            "ticker": "XYZ",
            "stance": "BUY",
            "summary": "Prior strong margin expansion.",
            "updated_at": "2025-12-01T10:00:00Z",
        },
    )
    assert applied is True
    assert resp["screening"]["is_avoid"] is True
    assert resp["screening"]["avoid_reason"] == "Material restatement warning issued this week"
    assert resp["preliminary_decision"]["saved_verdict_date"] == "2025-12-01"
    assert "saved 2025-12-01" in resp["preliminary_decision"]["action_headline"]
    assert "saved 2025-12-01" in resp["preliminary_decision"]["disclaimer"]
    assert (
        resp["preliminary_decision"]["live_screening_warning"]
        == "Material restatement warning issued this week"
    )
    assert "IMPORTANT LIVE WARNING" in resp["preliminary_decision"]["plain_wording_rule"]


@pytest.mark.asyncio
async def test_in_pod_financial_mirror_fails_closed_on_store_faults_and_bridges_when_absent(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Proves _load_in_pod_financial_mirror fails closed (never serving the 900s RAM cache)
    when durable store access raises PermissionError, PodLogFenced, PodPkmOwnerMismatch, or
    a store error, while still bridging the owner RAM mirror when no durable mirror exists yet."""
    import logging

    from hushh_mcp.one_adk import finance_domain_toolset as fdt
    from hushh_mcp.one_adk.native_portfolio_context import cache_ephemeral_portfolio_mirror
    from hushh_mcp.services import pod_pkm_resolver as ppr
    from hushh_mcp.services.pod_commit_log import PodLogFenced
    from hushh_mcp.services.pod_pkm_resolver import PodPkmOwnerMismatch

    owner_id = "email_fail_closed_mirror_owner"
    cache_ephemeral_portfolio_mirror(
        owner_id,
        "conv_prior_chat_thread",
        {
            "status": "ok",
            "total_value": 1752848.73,
            "holdings": {"positions": [{"ticker": "AMZN", "market_value": 164460.0}]},
        },
    )

    async def _passthrough_live(mirror: dict) -> dict:
        return mirror

    monkeypatch.setattr(fdt, "mark_mirror_live", _passthrough_live)

    # New voice/chat thread with no thread-local mirror in state or thread cache.
    tool_ctx = SimpleNamespace(
        user_id=owner_id,
        state={"hussh:portfolio_thread_id": "voice_fresh_session_99"},
    )

    class _FailingStore:
        def __init__(self, exc: Exception) -> None:
            self._exc = exc

        async def read_financial_mirror(
            self, *, owner_user_id: str, expected_owner_id: str
        ) -> dict | None:
            raise self._exc

    # Negative controls: security, authority, erasure-fence, and store faults MUST fail closed.
    for fault in (
        PermissionError("owner access revoked"),
        PodLogFenced("pod log fenced for erasure"),
        PodPkmOwnerMismatch("foreign owner requested"),
        RuntimeError("sqlite store unreadable"),
    ):
        failing_store = _FailingStore(fault)

        async def _resolve_failing(
            _owner: str, _store: _FailingStore = failing_store
        ) -> _FailingStore:
            return _store

        monkeypatch.setattr(ppr, "resolve_pod_pkm_store", _resolve_failing)
        caplog.clear()
        with caplog.at_level(logging.WARNING, logger=fdt.__name__):
            result = await fdt._load_in_pod_financial_mirror(tool_ctx, owner_id=owner_id)
        assert result is None, f"Must fail closed on {type(fault).__name__}, got {result!r}"
        assert any(type(fault).__name__ in rec.message for rec in caplog.records)
        # Sensitive details must not be logged.
        assert all(owner_id not in rec.message for rec in caplog.records)

    # Also fail closed if resolve_pod_pkm_store itself raises PodPkmOwnerMismatch / PodLogFenced.
    async def _resolve_raises(_owner: str) -> object:
        raise PodPkmOwnerMismatch("resolver owner mismatch")

    monkeypatch.setattr(ppr, "resolve_pod_pkm_store", _resolve_raises)
    assert await fdt._load_in_pod_financial_mirror(tool_ctx, owner_id=owner_id) is None

    # Positive control 1: resolve_pod_pkm_store cleanly returns None (store not ready / disabled)
    # -> bridges the same-owner RAM mirror.
    async def _resolve_none(_owner: str) -> None:
        return None

    monkeypatch.setattr(ppr, "resolve_pod_pkm_store", _resolve_none)
    bridged_when_no_store = await fdt._load_in_pod_financial_mirror(tool_ctx, owner_id=owner_id)
    assert bridged_when_no_store is not None
    assert bridged_when_no_store["total_value"] == pytest.approx(1752848.73)

    # Positive control 2: store exists and read_financial_mirror cleanly returns None (no durable
    # mirror persisted yet) -> bridges the same-owner RAM mirror.
    class _EmptyStore:
        async def read_financial_mirror(
            self, *, owner_user_id: str, expected_owner_id: str
        ) -> None:
            return None

    async def _resolve_empty(_owner: str) -> _EmptyStore:
        return _EmptyStore()

    monkeypatch.setattr(ppr, "resolve_pod_pkm_store", _resolve_empty)
    bridged_when_empty = await fdt._load_in_pod_financial_mirror(tool_ctx, owner_id=owner_id)
    assert bridged_when_empty is not None
    assert bridged_when_empty["total_value"] == pytest.approx(1752848.73)
