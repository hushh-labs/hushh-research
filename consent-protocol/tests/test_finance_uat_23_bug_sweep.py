# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Regression tests for the 23-bug UAT Finance & One Chat sweep (23 Dec 2026)."""

from __future__ import annotations

import pytest

from api.routes.finance.market_insights import _normalize_market_news_rows
from api.routes.finance.stream import (
    _build_canonical_portfolio_context,
    _clean_display_text,
    _insights_from_stream_committee,
)
from api.routes.market_quotes import _render_monogram_logo_svg
from hushh_mcp.agents.finance.stock_committee_adk import normalize_risk_profile
from hushh_mcp.one_adk import finance_market_tools as market_tools
from hushh_mcp.one_adk.finance_domain_toolset import (
    _compute_portfolio_optimizer_payload,
    _normalize_financial_mirror,
)
from hushh_mcp.one_adk.follow_up_suggestions import synthesize_finance_follow_ups
from hushh_mcp.one_adk.morphy_a2ui import (
    build_stock_preview_surface,
    build_verified_advisors_surface,
)
from hushh_mcp.one_adk.native_chat_output import (
    _finance_tool_a2ui_surfaces,
    project_durable_post_tool_a2ui_surfaces,
)


def test_bug01_and_bug08_persona_normalization_counts_and_prose_scrub() -> None:
    assert normalize_risk_profile("growth_oriented") == "aggressive"
    assert normalize_risk_profile("Growth") == "aggressive"
    assert normalize_risk_profile("careful") == "conservative"

    holdings = [
        {"symbol": f"STK{i}", "name": f"Stock {i}", "market_value": 1000.0, "asset_type": "equity"}
        for i in range(12)
    ] + [
        {
            "symbol": "CASH",
            "name": "U S Dollar",
            "market_value": 500.0,
            "is_cash_equivalent": True,
            "asset_type": "cash",
        }
    ]
    canonical = _build_canonical_portfolio_context(holdings, target_ticker="STK0")
    assert canonical["non_cash_holdings_count"] == 12
    assert canonical["cash_positions_count"] == 1

    cleaned = _clean_display_text(
        "  Revenue grew 12% &amp; margins held steady.  \r\n\r\n\r\n  Dissent: valuation remains rich.  "
    )
    assert cleaned == "Revenue grew 12% & margins held steady.\n\nDissent: valuation remains rich."


def test_bug04_market_news_relevance_filter_and_reattribution() -> None:
    rows = [
        {
            "title": "RMX Industries announces reverse stock split",
            "url": "https://example.com/rmx",
            "published_at": "2026-12-23T14:00:00Z",
            "symbol": "NVDA",
        },
        {
            "title": "SpaceX and Anthropic explore orbital compute",
            "url": "https://example.com/spacex",
            "published_at": "2026-12-23T14:05:00Z",
            "symbol": "NVDA",
        },
        {
            "title": "Amazon Web Services expands custom Trainium AI chips",
            "url": "https://example.com/amzn",
            "published_at": "2026-12-23T14:10:00Z",
            "symbol": "MSFT",
        },
        {
            "title": "Nvidia Blackwell demand accelerates across data centers",
            "url": "https://example.com/nvda",
            "published_at": "2026-12-23T14:15:00Z",
            "symbol": "NVDA",
        },
    ]
    filtered = _normalize_market_news_rows(
        rows,
        symbol="NVDA",
        allowed_symbols={"NVDA", "MSFT", "AMZN"},
        require_symbol_relevance=True,
    )
    titles = [item["title"] for item in filtered]
    assert "RMX Industries announces reverse stock split" not in titles
    assert "SpaceX and Anthropic explore orbital compute" not in titles
    by_title = {item["title"]: item["symbol"] for item in filtered}
    assert by_title["Nvidia Blackwell demand accelerates across data centers"] == "NVDA"
    assert by_title["Amazon Web Services expands custom Trainium AI chips"] == "AMZN"


def test_bug06_monogram_svg_fallback_is_valid_svg() -> None:
    svg_bytes = _render_monogram_logo_svg("MET")
    svg_text = svg_bytes.decode("utf-8")
    assert svg_text.startswith("<svg ")
    assert ">ME<" in svg_text


def test_bug12_p0_plaid_not_connected_with_first_step_or_redacted_never_emits_connect_card() -> (
    None
):
    turn5_live_payload = {
        "status": "not_connected",
        "connected": False,
        "explicit_connect_prompt": False,
        "first_step": {"text": "Trim AAPL concentration first."},
    }
    assert (
        project_durable_post_tool_a2ui_surfaces("read_plaid_financial_posture", turn5_live_payload)
        == []
    )

    # Secondary re-save after external_read_projection redacts the Plaid response:
    turn5_redacted_payload = {"content_redacted": True, "status": "not_connected"}
    assert (
        project_durable_post_tool_a2ui_surfaces(
            "read_plaid_financial_posture", turn5_redacted_payload
        )
        == []
    )


def test_bug13_reload_preserves_portfolio_optimizer_surface_instead_of_overview() -> None:
    read_resp = {
        "status": "read_complete",
        "content_redacted": True,
        "section": "holdings",
        "optimizer_history_meta": {
            "overall_score": 68,
            "risk_profile": "growth",
            "currency": "USD",
            "observation_date": "2026-10-31",
        },
    }
    surfaces = project_durable_post_tool_a2ui_surfaces("read_portfolio_context", read_resp)
    assert len(surfaces) == 1
    dm = surfaces[0]["createSurface"]["dataModel"]
    assert dm["surfaceKind"] == "portfolio_optimizer"
    assert dm["overallScore"] == 68
    assert dm["riskProfile"] == "growth"

    opt_surfaces = project_durable_post_tool_a2ui_surfaces(
        "run_portfolio_optimizer",
        {
            "status": "ok",
            "overall_score": 71,
            "risk_profile": "growth",
            "currency": "USD",
            "observation_date": "2026-10-31",
            "total_value": 506600.88,
        },
    )
    assert len(opt_surfaces) == 1
    opt_dm = opt_surfaces[0]["createSurface"]["dataModel"]
    assert opt_dm["surfaceKind"] == "portfolio_optimizer"
    assert opt_dm["healthRadar"] == []
    assert "506600" not in str(opt_surfaces)


@pytest.mark.asyncio
async def test_bug14_invalid_ticker_returns_unavailable_no_preview_card_no_chips(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def _no_quote(sym: str):
        return None

    async def _unrated_screen(sym: str):
        return {
            "quality_verdict": "unrated_public_equity",
            "is_investable": False,
            "is_avoid": False,
        }

    monkeypatch.setattr(market_tools, "_fetch_quote", _no_quote)
    monkeypatch.setattr(market_tools, "_fetch_screening_verdict", _unrated_screen)

    res = await market_tools.get_cached_stock_verdict("INVALIDXYZ123")
    assert res["status"] == "unavailable"
    assert _finance_tool_a2ui_surfaces("get_cached_stock_verdict", res, "unavailable") == []

    # Defense-in-depth if an unquoted unrated payload ever reached _finance_tool_a2ui_surfaces:
    stale_unrated = {
        "status": "ok",
        "ticker": "INVALIDXYZ123",
        "quote": None,
        "screening": {
            "quality_verdict": "unrated_public_equity",
            "is_investable": False,
            "is_avoid": False,
        },
    }
    assert _finance_tool_a2ui_surfaces("get_cached_stock_verdict", stale_unrated, "ok") == []

    # Follow-up chips are suppressed on invalid-ticker prose:
    chips = synthesize_finance_follow_ups(
        [("get_cached_stock_verdict", {"ticker": "INVALIDXYZ123"})],
        answer_text="I cannot find data for INVALIDXYZ123 right now. Please check the ticker symbol.",
    )
    assert chips == []


def test_bug15_and_bug20_stock_preview_watch_alert_position_delta_and_xom_name() -> None:
    row = market_tools._quote_row(
        "XOM",
        {
            "company_name": "ExxonMobil Holdings Corporation",
            "price": 115.20,
            "change_percent": 0.45,
        },
    )
    assert row is not None
    assert row["name"] == "Exxon Mobil Corp"

    surface = build_stock_preview_surface(
        ticker="NVDA",
        company_name="NVIDIA Corp",
        price_label="$188.63",
        change_label="+1.40%",
        watch_price=181.30,
    )
    components = surface["createSurface"]["components"]
    action_row = next(c for c in components if c["component"] == "ActionRow")
    intents = [a["intent"] for a in action_row["actions"]]
    labels = [a["label"] for a in action_row["actions"]]
    assert "finance.set_price_alert:nvda:181.30" in intents
    assert "Alert at $181.30" in labels

    metric_strip = next(c for c in components if c["component"] == "MetricStrip")
    holding_metric = next(item for item in metric_strip["items"] if item["label"] == "Your holding")
    assert holding_metric["delta"] == {"@path": "/stock/positionDelta"}

    chips = synthesize_finance_follow_ups(
        [("get_cached_stock_verdict", {"ticker": "NVDA", "peers": ["AMD"], "watch_price": 181.30})],
        answer_text="My view: Buy NVDA. Consider waiting for a dip near $181.30 as a watch price.",
    )
    assert chips[0] == "Set a price alert for NVDA at $181.30"


def test_bug17_advisor_table_keeps_full_focus_without_36_char_clip() -> None:
    long_focus = "Vance Capital Advisors · Equity Concentration, Portfolio Construction"
    surface = build_verified_advisors_surface(
        advisors=[
            {
                "name": "Elena Vance, CFA",
                "firm": "Vance Capital Advisors",
                "specialties": ["Equity Concentration", "Portfolio Construction"],
                "crd": "847934",
                "fee_structure": "0.75%-1.00% AUM",
            }
        ]
    )
    table = next(c for c in surface["createSurface"]["components"] if c["component"] == "DataTable")
    assert table["columns"] == ["Advisor", "Focus", "CRD", "Fees"]
    assert table["rows"][0][1] == long_focus


def test_bug19_and_bug21_thin_cash_score_plain_jargon_and_zero_loser_tax_note() -> None:
    mirror = _normalize_financial_mirror(
        {
            "currency": "USD",
            "cash_balance": 18450.25,
            "holdings": [
                {
                    "symbol": "AAPL",
                    "name": "Apple Inc",
                    "market_value": 240000.0,
                    "cost_basis": 150000.0,
                    "unrealized_gain_loss": 90000.0,
                    "unrealized_gain_loss_pct": 60.0,
                },
                {
                    "symbol": "NVDA",
                    "name": "NVIDIA Corp",
                    "market_value": 248150.63,
                    "cost_basis": 154418.75,
                    "unrealized_gain_loss": 93731.88,
                    "unrealized_gain_loss_pct": 60.7,
                },
            ],
        }
    )
    payload = _compute_portfolio_optimizer_payload(mirror, risk_profile="growth")
    radar_by_dim = {row["dimension"]: row for row in payload["health_radar"]}
    assert "Cash buffer" in radar_by_dim
    # 3.64% cash vs 5% target should score amber (<70), not 97/100 green.
    assert radar_by_dim["Cash buffer"]["score"] < 70
    assert "Downside protection" in radar_by_dim
    assert "Drawdown control" not in radar_by_dim
    assert "look-through" not in radar_by_dim["Concentration"]["detail"].lower()

    tax_note = payload["analytics"]["taxable_rebalancing_note"]
    assert "+$183,731.88" in tax_note
    assert "selling holdings that are down can offset" not in tax_note.lower()


@pytest.mark.asyncio
async def test_bug22_turn_quote_snapshot_prevents_intra_turn_price_drift(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    prices = iter([188.63, 189.40])

    async def _changing_fetch(symbol, audience, token, allow_slow_fallbacks=False):
        return {
            "symbol": symbol,
            "company_name": "NVIDIA Corp",
            "price": next(prices),
            "change_percent": 1.25,
            "quoted_at": "2026-12-23T15:00:00Z",
            "market_state": "regular",
        }

    monkeypatch.setattr(market_tools, "fetch_market_data", _changing_fetch)
    with market_tools.turn_quote_snapshot_scope():
        first = await market_tools._fetch_quote("NVDA")
        second = await market_tools.get_market_quotes(["NVDA"])
    assert first is not None
    assert first["price"] == 188.63
    assert second["quotes"][0]["price"] == 188.63


@pytest.mark.asyncio
async def test_bug23c_profile_discovery_disabled_returns_200_instead_of_404(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from api.routes.one import profile_discovery
    from hushh_mcp.services.public_profile_discovery_service import ProfileDiscoveryError

    class _DisabledService:
        async def status(self, *, user_id: str):
            raise ProfileDiscoveryError(
                "feature_unavailable",
                "Public profile discovery is disabled.",
                status_code=404,
            )

    monkeypatch.setattr(profile_discovery, "_service", lambda: _DisabledService())
    result = await profile_discovery.get_profile_discovery(firebase_uid="uid_test")
    assert result == {"job": None, "enabled": False}


def test_stream_insights_never_fabricate_missing_market_metadata() -> None:
    _, _, valuation_missing = _insights_from_stream_committee(
        committee_payload={"pillars": []},
        dossier={"quote": {"price": 188.63}},
    )
    assert valuation_missing.market_snapshot is not None
    assert valuation_missing.market_snapshot["last_price"] == 188.63
    assert "observed_at" not in valuation_missing.market_snapshot
    assert "source" not in valuation_missing.market_snapshot
    assert valuation_missing.sources == []

    _, _, valuation_present = _insights_from_stream_committee(
        committee_payload={"pillars": []},
        dossier={
            "quote": {
                "price": 188.63,
                "quoted_at": "2026-12-23T15:30:00Z",
                "source": "finnhub",
            }
        },
    )
    assert valuation_present.market_snapshot is not None
    assert valuation_present.market_snapshot["observed_at"] == "2026-12-23T15:30:00Z"
    assert valuation_present.market_snapshot["source"] == "finnhub"
    assert valuation_present.sources == ["finnhub"]


def test_kushal_review_paired_observation_and_single_currency_gbp() -> None:
    # fetched_at must never be treated as market observation time (as_of).
    row_no_quoted_at = market_tools._quote_row(
        "NVDA",
        {"price": 188.63, "fetched_at": "2026-12-23T21:00:00Z"},
    )
    assert row_no_quoted_at is not None
    assert row_no_quoted_at["as_of"] is None

    # VOD.L without explicit currency must emit one single GBP decision across label, chart, and dataModel.
    vod_surface = build_stock_preview_surface(
        ticker="VOD.L",
        company_name="Vodafone Group Plc",
        price_label="£0.74",
        change_label="+0.50%",
        currency=None,
        watch_price=0.70,
    )
    dm = vod_surface["createSurface"]["dataModel"]
    assert dm["currency"] == "GBP"
    action_row = next(
        c for c in vod_surface["createSurface"]["components"] if c["component"] == "ActionRow"
    )
    assert any(a["label"] == "Alert at £0.70" for a in action_row["actions"])


@pytest.mark.asyncio
async def test_kushal_review_turn_quote_cache_coalesces_concurrent_misses_and_isolates_turns(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio

    fetch_calls = 0

    async def _slow_fetch(symbol, audience, token, allow_slow_fallbacks=False):
        nonlocal fetch_calls
        fetch_calls += 1
        current = fetch_calls
        await asyncio.sleep(0.02)
        return {
            "symbol": symbol,
            "company_name": "NVIDIA Corp",
            "price": 188.0 + current,
            "quoted_at": "2026-12-23T15:00:00Z",
            "market_state": "regular",
        }

    monkeypatch.setattr(market_tools, "fetch_market_data", _slow_fetch)

    async def _run_turn() -> tuple[float, float]:
        with market_tools.turn_quote_snapshot_scope():
            a, b = await asyncio.gather(
                market_tools._fetch_quote("NVDA"),
                market_tools._fetch_quote("NVDA"),
            )
            assert a is not None and b is not None
            return float(a["price"]), float(b["price"])

    turn1, turn2 = await asyncio.gather(_run_turn(), _run_turn())
    # Each turn coalesced its 2 concurrent misses into 1 fetch, and the 2 turns stayed isolated.
    assert turn1[0] == turn1[1]
    assert turn2[0] == turn2[1]
    assert turn1[0] != turn2[0]
    assert fetch_calls == 2


def test_kushal_review3_unknown_timestamps_and_observed_at_only_inputs() -> None:
    from api.routes.finance._market_presentation import stock_preview_quote

    # Missing provider observation time must remain None even when fetched_at and wall-clock exist.
    preview_missing = stock_preview_quote(
        {"price": 188.63, "fetched_at": "2026-12-23T21:00:00Z", "source": "finnhub"},
        "NVDA",
        lambda v: float(v) if isinstance(v, (int, float)) else None,
        lambda v: int(v) if isinstance(v, int) else None,
        lambda: "2099-01-01T00:00:00Z",
    )
    assert preview_missing["as_of"] is None

    # observed_at-only inputs are preserved cleanly across stock_preview_quote and _quote_row.
    preview_observed = stock_preview_quote(
        {"price": 188.63, "observed_at": "2026-12-23T19:45:00Z", "source": "finnhub"},
        "NVDA",
        lambda v: float(v) if isinstance(v, (int, float)) else None,
        lambda v: int(v) if isinstance(v, int) else None,
    )
    assert preview_observed["as_of"] == "2026-12-23T19:45:00Z"

    row_observed = market_tools._quote_row(
        "NVDA",
        {"price": 188.63, "observed_at": "2026-12-23T19:45:00Z"},
    )
    assert row_observed is not None
    assert row_observed["as_of"] == "2026-12-23T19:45:00Z"


def test_kushal_review3_crypto_unknown_buckets_and_200_holding_consistency() -> None:
    from api.routes.finance.stream import _reconcile_validated_portfolio_counts_and_allocation
    from hushh_mcp.one_adk.live_portfolio_valuation import classify_holding_asset_bucket

    assert classify_holding_asset_bucket({"symbol": "BTC", "name": "Bitcoin"}) == "Other"
    assert (
        classify_holding_asset_bucket(
            {"symbol": "IBIT", "name": "iShares Bitcoin Trust ETF", "asset_type": "etf"}
        )
        == "Other"
    )
    assert (
        classify_holding_asset_bucket({"symbol": "MYSTERY99", "name": "Private LP Fund"}) == "Other"
    )
    assert classify_holding_asset_bucket({"symbol": "AAPL", "name": "Apple Inc"}) == "Equities"
    assert classify_holding_asset_bucket({"symbol": "ACME", "sector": "Technology"}) == "Equities"

    sample_64 = [
        {"symbol": f"STK{i}", "name": f"Stock {i}", "market_value": 1000.0, "asset_type": "equity"}
        for i in range(64)
    ]
    canonical = _build_canonical_portfolio_context(sample_64, target_ticker="STK0")
    full_user_context: dict = {
        "holdings_summary": canonical["holdings_summary"],
        "holdings_count": canonical["holdings_count"],
        "portfolio_allocation": dict(canonical["asset_allocation_pct"]),
        "portfolio_snapshot": {
            "holdings_count": canonical["holdings_count"],
            "non_cash_holdings_count": canonical["non_cash_holdings_count"],
            "cash_positions_count": canonical["cash_positions_count"],
            "total_value": canonical["total_value"],
            "cash_value": canonical["cash_value"],
        },
    }
    request_context = {
        "holdings": sample_64,
        "holdings_count": 199,
        "total_value": 1_000_000.0,
        "cash_balance": 50_000.0,
        "debate_context": {
            "portfolio_snapshot": {
                "holdings_count": 200,
                "non_cash_holdings_count": 199,
                "cash_positions_count": 1,
                "total_value": 1_000_000.0,
                "cash_balance": 50_000.0,
                "equity_allocation_pct": 60.0,
                "fixed_income_allocation_pct": 20.0,
                "real_assets_allocation_pct": 5.0,
                "cash_allocation_pct": 5.0,
                "other_allocation_pct": 10.0,
            }
        },
    }
    _reconcile_validated_portfolio_counts_and_allocation(
        full_user_context=full_user_context,
        request_context=request_context,
        request_holdings=sample_64,
    )
    assert full_user_context["holdings_count"] == 200
    assert full_user_context["portfolio_snapshot"]["holdings_count"] == 200
    assert full_user_context["portfolio_snapshot"]["non_cash_holdings_count"] == 199
    assert full_user_context["portfolio_snapshot"]["cash_positions_count"] == 1
    assert full_user_context["portfolio_snapshot"]["sample_holdings_count"] == 64
    assert full_user_context["portfolio_facts"]["total_holdings_count"] == 200
    assert full_user_context["portfolio_facts"]["non_cash_holdings_count"] == 199
    assert full_user_context["portfolio_facts"]["is_100_percent_equities"] is False
    assert full_user_context["portfolio_allocation"] == {
        "equities": 60.0,
        "cash": 5.0,
        "fixed_income": 20.0,
        "real_assets": 5.0,
        "receivables": 0.0,
        "other": 10.0,
    }


@pytest.mark.asyncio
async def test_kushal_review3_concurrent_waiter_holds_through_single_symbol_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio

    batch_started = asyncio.Event()
    uncached_calls = 0

    async def _empty_batch(symbols, audience, token):
        batch_started.set()
        await asyncio.sleep(0.03)
        return {}

    async def _single_fallback(symbol: str):
        nonlocal uncached_calls
        uncached_calls += 1
        await asyncio.sleep(0.03)
        return {
            "ticker": symbol,
            "name": "NVIDIA Corp",
            "price": 188.63,
            "change_percent": 1.25,
            "currency": "USD",
            "as_of": "2026-12-23T15:00:00Z",
            "source": "finnhub",
            "is_stale": False,
        }

    monkeypatch.setattr(market_tools, "pod_mode", lambda: False)
    monkeypatch.setattr(market_tools, "fetch_market_data_batch", _empty_batch)
    monkeypatch.setattr(market_tools, "_fetch_quote_uncached", _single_fallback)
    monkeypatch.setattr(
        market_tools,
        "_enrich_quote_with_company_facts",
        lambda row: asyncio.sleep(0, result=row),
    )

    with market_tools.turn_quote_snapshot_scope():
        batch_task = asyncio.create_task(market_tools.get_market_quotes(["NVDA"]))
        await batch_started.wait()
        # Concurrent waiter arrives while batch is in-flight; batch will miss and fall back.
        waiter_row = await market_tools._fetch_quote("NVDA")
        batch_result = await batch_task

    assert waiter_row is not None
    assert waiter_row["price"] == 188.63
    assert batch_result["status"] == "ok"
    assert batch_result["quotes"][0]["price"] == 188.63
    assert uncached_calls == 1


@pytest.mark.asyncio
async def test_ankit_review_missing_quote_settles_promptly_without_self_deadlock(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio

    batch_started = asyncio.Event()
    waiter_ready = asyncio.Event()
    uncached_calls = 0

    async def _empty_batch(symbols, audience, token):
        batch_started.set()
        await waiter_ready.wait()
        return {}

    async def _missing_single(symbol: str):
        nonlocal uncached_calls
        uncached_calls += 1
        return None

    monkeypatch.setattr(market_tools, "pod_mode", lambda: False)
    monkeypatch.setattr(market_tools, "fetch_market_data_batch", _empty_batch)
    monkeypatch.setattr(market_tools, "_fetch_quote_uncached", _missing_single)

    # Ensure the waiter joins the in-flight quote before the batch responds.
    # The outer timeout catches an actual cycle even if the waiter never returns.
    async with asyncio.timeout(5):
        with market_tools.turn_quote_snapshot_scope():
            batch_task = asyncio.create_task(market_tools.get_market_quotes(["NOQUOTE"]))
            try:
                await batch_started.wait()
                waiter_ready.set()
                waiter_row = await market_tools._fetch_quote("NOQUOTE")
                batch_result = await batch_task
                snapshot = market_tools._TURN_QUOTE_SNAPSHOT.get()
                assert snapshot is not None
                assert "NOQUOTE" not in snapshot.inflight
            finally:
                if not batch_task.done():
                    batch_task.cancel()
                    await asyncio.gather(batch_task, return_exceptions=True)

    assert waiter_row is None
    assert batch_result["status"] == "unavailable"
    assert batch_result["unavailable"] == ["NOQUOTE"]
    assert uncached_calls == 1


def test_kushal_review4_goldman_not_gold_and_mutual_fund_classification() -> None:
    from api.routes.finance.portfolio import _bucket_from_holding, _infer_instrument_kind_light
    from hushh_mcp.one_adk.live_portfolio_valuation import classify_holding_asset_bucket

    # 1. "Goldman" must NEVER trip real-asset "gold" matching across classifiers.
    assert (
        classify_holding_asset_bucket(
            {"symbol": "GS", "name": "Goldman Sachs Group Inc", "sector": "Financials"}
        )
        == "Equities"
    )
    assert (
        classify_holding_asset_bucket({"symbol": "GS", "name": "Goldman Sachs Group Inc"})
        == "Equities"
    )
    assert (
        classify_holding_asset_bucket(
            {
                "symbol": "GSLC",
                "name": "Goldman Sachs ActiveBeta U.S. Large Cap Equity ETF",
                "asset_type": "etf",
            }
        )
        == "Equities"
    )
    assert (
        _bucket_from_holding(
            {"symbol": "GS", "name": "Goldman Sachs Group Inc", "asset_type": "stock"}
        )
        == "Equities"
    )
    assert _infer_instrument_kind_light(
        symbol="GS", name="Goldman Sachs Group Inc", asset_type=""
    ) == ("equity", False)
    # Genuine gold ETFs still classify as Real Assets.
    assert (
        classify_holding_asset_bucket(
            {"symbol": "AAAU", "name": "Goldman Sachs Physical Gold ETF", "asset_type": "etf"}
        )
        == "Real Assets"
    )
    assert (
        classify_holding_asset_bucket({"symbol": "GLD", "name": "SPDR Gold Shares"})
        == "Real Assets"
    )

    # 2. Holdings typed "mutual fund" / "mutual_fund" with no other evidence must NOT fall to Other.
    assert (
        classify_holding_asset_bucket({"symbol": "VFIAX", "asset_type": "mutual fund"})
        == "Equities"
    )
    assert (
        classify_holding_asset_bucket({"symbol": "FXAIX", "asset_type": "mutual_fund"})
        == "Equities"
    )
    assert (
        classify_holding_asset_bucket(
            {
                "symbol": "MIPTX",
                "name": "Matthews Pacific Tiger Fund Insti Class",
                "asset_type": "mutual fund",
                "symbol_kind": "plaid_brokerage_symbol",
            }
        )
        == "Equities"
    )
    # Non-equity mutual funds keep their explicit Fixed Income / Cash / Real Assets buckets.
    assert (
        classify_holding_asset_bucket(
            {
                "symbol": "DBLFX",
                "name": "DoubleLine Core Fixed Income Fund I",
                "asset_type": "mutual fund",
            }
        )
        == "Fixed Income"
    )
    assert (
        classify_holding_asset_bucket(
            {
                "symbol": "VMFXX",
                "name": "Vanguard Federal Money Market",
                "asset_type": "mutual fund",
            }
        )
        == "Cash"
    )
    assert (
        classify_holding_asset_bucket(
            {
                "symbol": "VGSLX",
                "name": "Vanguard Real Estate Index Fund",
                "asset_type": "mutual fund",
            }
        )
        == "Real Assets"
    )
    # Truly unclassified holdings without mutual-fund / equity evidence remain Other.
    assert (
        classify_holding_asset_bucket({"symbol": "MYSTERY99", "name": "Private LP Fund"}) == "Other"
    )


def test_ankit_review_holdings_count_no_cash_double_counting_and_prompt_contract() -> None:
    """PR #11851 review blockers: cash-inclusive holdings_count must not inflate non-cash count."""
    import inspect

    from api.routes.finance.stream import _reconcile_validated_portfolio_counts_and_allocation
    from hushh_mcp.agents.finance.stock_committee_adk import build_kai_stock_committee_agent

    sample_12 = [
        {"symbol": f"EQ{i}", "name": f"Equity {i}", "market_value": 1000.0, "asset_type": "equity"}
        for i in range(10)
    ] + [
        {
            "symbol": "CASH",
            "name": "U S Dollar",
            "market_value": 500.0,
            "asset_type": "cash_equivalent",
            "is_cash_equivalent": True,
        },
        {
            "symbol": "SPAXX",
            "name": "Fidelity Government Money Market",
            "market_value": 500.0,
            "asset_type": "cash_equivalent",
            "is_cash_equivalent": True,
        },
    ]
    canonical = _build_canonical_portfolio_context(sample_12, target_ticker="SPY")
    full_user_context: dict = {
        "holdings_count": canonical["holdings_count"],
        "portfolio_snapshot": {
            "holdings_count": canonical["holdings_count"],
            "non_cash_holdings_count": canonical["non_cash_holdings_count"],
            "cash_positions_count": canonical["cash_positions_count"],
        },
        "portfolio_allocation": canonical["asset_allocation_pct"],
    }
    request_context = {
        "holdings_count": 12,
        "total_value": 11_000.0,
        "cash_balance": 1_000.0,
        "debate_context": {
            "portfolio_snapshot": {
                "holdings_count": 12,
                "non_cash_holdings_count": 10,
                "cash_positions_count": 2,
                "total_value": 11_000.0,
                "cash_balance": 1_000.0,
                "equity_allocation_pct": 90.91,
                "cash_allocation_pct": 9.09,
            }
        },
    }
    _reconcile_validated_portfolio_counts_and_allocation(
        full_user_context=full_user_context,
        request_context=request_context,
        request_holdings=sample_12,
    )

    assert full_user_context["portfolio_snapshot"]["non_cash_holdings_count"] == 10
    assert full_user_context["portfolio_snapshot"]["cash_positions_count"] == 2
    assert full_user_context["portfolio_snapshot"]["holdings_count"] == 12
    assert full_user_context["portfolio_facts"]["non_cash_holdings_count"] == 10
    assert full_user_context["portfolio_facts"]["cash_positions_count"] == 2
    assert full_user_context["portfolio_facts"]["total_holdings_count"] == 12
    # Must not falsely mark a full 12-of-12 sample as truncated.
    assert full_user_context["portfolio_facts"]["sample_holdings_count"] == 12
    assert (
        full_user_context["portfolio_facts"]["total_holdings_count"]
        == full_user_context["portfolio_facts"]["sample_holdings_count"]
    )

    # Also verify missing-snapshot fallback does not conflate holdings_count with non_cash count.
    no_snap_ctx: dict = {
        "holdings_count": 12,
        "non_cash_holdings_count": 10,
        "cash_positions_count": 2,
    }
    _reconcile_validated_portfolio_counts_and_allocation(
        full_user_context=no_snap_ctx,
        request_context={"holdings_count": 12},
        request_holdings=sample_12,
    )
    assert no_snap_ctx["portfolio_facts"]["non_cash_holdings_count"] == 10
    assert no_snap_ctx["portfolio_facts"]["cash_positions_count"] == 2
    assert no_snap_ctx["portfolio_facts"]["total_holdings_count"] == 12

    # Fundamental specialist instruction must reference non_cash_holdings_count explicitly.
    source = inspect.getsource(build_kai_stock_committee_agent)
    assert "portfolio_facts.non_cash_holdings_count" in source
    assert "portfolio_facts.cash_positions_count" in source
    assert "cite ONLY portfolio_facts.total_holdings_count" not in source


@pytest.mark.asyncio
async def test_dev_qa_polish_jargon_scrub_invalid_debate_and_watch_price_text_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from hushh_mcp.agents.finance.stock_committee_adk import _scrub_user_prose
    from hushh_mcp.one_adk.follow_up_suggestions import extract_watch_price_alert_from_text
    from hushh_mcp.one_adk.native_chat_output import _scrub_finance_chat_jargon

    # BUG-08: _scrub_user_prose removes 'are insufficient data', 'unavailable (null)', 'dossier'.
    scrubbed = _scrub_user_prose(
        "Moat metrics are insufficient data in the supplied dossier; fair value is unavailable (null)."
    )
    assert "insufficient data" not in scrubbed.lower()
    assert "dossier" not in scrubbed.lower()
    assert "null" not in scrubbed.lower()

    # BUG-21: chat jargon normalizer replaces P/E Ratio, P/B Ratio, Forward P/E, look-through.
    chat_out = _scrub_finance_chat_jargon(
        "| Metric | SPY | QQQ |\n"
        "| P/E Ratio | 22.28 | 25.44 |\n"
        "| P/B Ratio | 1.71 | 1.89 |\n"
        "P/E / Forward P/E is 8.58 / 8.09 and Price-to-Book (P/B) is 1.01 with look-through exposure."
    )
    assert "P/E Ratio" not in chat_out
    assert "P/B Ratio" not in chat_out
    assert "Price-to-Book (P/B)" not in chat_out
    assert "Forward P/E" not in chat_out
    assert "look-through" not in chat_out
    assert "exposure exposure" not in chat_out.lower()
    assert "Price vs earnings" in chat_out
    assert "Price vs book value" in chat_out
    assert "with total exposure including ETFs." in chat_out
    # Non-Finance plain English 'look through' must remain verbatim.
    assert _scrub_finance_chat_jargon("I'll look through your emails.") == (
        "I'll look through your emails."
    )

    # BUG-14: run_stock_debate preview_only/partial without price or rated screening emits NO card.
    assert (
        _finance_tool_a2ui_surfaces(
            "run_stock_debate",
            {
                "status": "preview_only",
                "ticker": "INVALIDXYZ123",
                "decision": "HOLD",
                "quote": {"ticker": "INVALIDXYZ123", "price": None},
                "screening": {"quality_verdict": "unrated_public_equity", "is_investable": False},
            },
            "preview_only",
        )
        == []
    )

    # BUG-14: get_cached_stock_verdict rejects quote dict with price=None and unrated screening.
    async def _null_price_quote(symbol: str):
        return {"ticker": symbol, "price": None, "source": "finnhub"}

    async def _unrated_screen(symbol: str):
        return {
            "quality_verdict": "unrated_public_equity",
            "is_investable": False,
            "is_avoid": False,
        }

    monkeypatch.setattr(market_tools, "_fetch_quote", _null_price_quote)
    monkeypatch.setattr(market_tools, "_fetch_screening_verdict", _unrated_screen)
    res = await market_tools.get_cached_stock_verdict("INVALIDXYZ123")
    assert res["status"] == "unavailable"

    # BUG-15 & Ankit PR #11867 review: watch-price extraction handles pronouns safely and rejects non-stock prose.
    watch_prose = "Watch $132.71 as a plain pullback price for NVDA before adding more shares."
    assert extract_watch_price_alert_from_text(watch_prose) == ("NVDA", 132.71)
    assert extract_watch_price_alert_from_text("I'd watch AAPL for a pullback near $180.") == (
        "AAPL",
        180.0,
    )
    assert (
        extract_watch_price_alert_from_text("I'll send an alert if the flight drops below $300.")
        is None
    )
    assert (
        extract_watch_price_alert_from_text("I'll set an alert if the hotel drops below $250.")
        is None
    )
    chips = synthesize_finance_follow_ups(
        [("get_market_quotes", {"ticker": "NVDA"})],
        answer_text=watch_prose,
    )
    assert chips[0] == "Set a price alert for NVDA at $132.71"
    # Unscoped empty finance_tools must NEVER emit Finance chips.
    assert synthesize_finance_follow_ups((), answer_text=watch_prose) == []


@pytest.mark.asyncio
async def test_ankit_pr11867_non_finance_turn_emits_no_finance_alert_chips() -> None:
    """PR #11867 blocker #2: non-Finance turns in native_chat_frames never emit Finance follow-up chips."""
    from google.adk.events import Event
    from google.genai import types

    from hushh_mcp.one_adk.native_chat_stream import native_chat_frames
    from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission

    async def _source():
        yield Event(
            author="one",
            content=types.Content(
                role="model",
                parts=[
                    types.Part(
                        text="I'll set an alert if the hotel drops below $250. Let me know if you want to check dates."
                    )
                ],
            ),
        )

    async def _noop() -> None:
        return None

    frames: list[bytes] = []
    async for frame in native_chat_frames(
        open_source=_source,
        require_access=_noop,
        settle=_noop,
        admission=PodUpgradeAdmission(),
        owner_id="owner-non-finance",
        conversation_id="conv-non-finance-1",
        incarnation="inc-test",
    ):
        frames.append(frame)

    joined = b"".join(frames).decode("utf-8", errors="replace")
    assert "suggest_follow_ups" not in joined
    assert "Set a price alert" not in joined
    assert "Run a full analysis" not in joined
    assert "event: done" in joined


def test_uat_pass_ab_fixes_reload_cards_persona_jargon_and_multi_ticker_watch_price() -> None:
    """Verify all 4 live UAT Pass A/B findings stay fixed with zero regressions."""
    from google.adk.events import Event
    from google.adk.sessions import Session
    from google.genai import types

    from api.routes.finance.stream import _resolve_effective_risk_profile
    from hushh_mcp.agents.finance.stock_committee_adk import _scrub_user_prose
    from hushh_mcp.one_adk.external_read_projection import durable_external_read_projection
    from hushh_mcp.one_adk.history_descriptors import _safe_agent_history_metadata
    from hushh_mcp.one_adk.morphy_a2ui_toolset import sanitize_a2ui_surfaces_for_history

    # 1. BUG-13: stock preview, live market quotes, and verified advisors survive reload
    #    PII-free and idempotently (no duplicate cards when projected across subsequent turns).
    stock_resp = {
        "status": "ok",
        "ticker": "AAPL",
        "quote": {
            "ticker": "AAPL",
            "name": "Apple Inc.",
            "price": 345.19,
            "change_percent_today": 0.81,
            "as_of": "2026-12-24 17:51",
            "currency": "USD",
        },
        "screening": {"recommendation_bias": "BUY", "is_investable": True},
        "preliminary_decision": {"stance": "BUY", "pullback_entry_price": 331.38},
        "private_user_note": "DO_NOT_PERSIST_SECRET_123",
    }
    quotes_resp = {
        "status": "ok",
        "quotes": [
            {
                "ticker": "SPY",
                "name": "State Street SPDR S&P 500 ETF Trust",
                "price": 739.31,
                "change_percent_today": 0.66,
                "as_of": "2026-12-24 17:51",
                "currency": "USD",
                "source": "Market Data",
            },
            {
                "ticker": "QQQ",
                "name": "Invesco QQQ Trust",
                "price": 680.83,
                "change_percent_today": 0.53,
                "as_of": "2026-12-24 17:51",
                "currency": "USD",
                "source": "Market Data",
            },
        ],
    }
    advisors_resp = {
        "status": "ok",
        "count": 2,
        "query": "private user query with email user@example.com",
        "advisors": [
            {
                "name": "Elena Vance, CFA",
                "firm": "Vance Fiduciary",
                "crd": "847934",
                "specialties": ["Portfolio Management"],
                "fee_structure": "0.75%-1.00% AUM",
                "private_contact": "secret@example.com",
            },
            {
                "name": "Priya Nair, ChFC",
                "firm": "Nair Advisory",
                "crd": "6102945",
                "specialties": ["Tax Planning"],
                "fee_structure": "$2,500 flat",
            },
        ],
    }

    stock_surfaces = project_durable_post_tool_a2ui_surfaces("get_cached_stock_verdict", stock_resp)
    assert len(stock_surfaces) == 1
    assert "DO_NOT_PERSIST_SECRET_123" not in str(stock_surfaces)
    # Inject a fake private holding value and confirm sanitizer resets holding fields while keeping public quote.
    stock_surfaces[0]["createSurface"]["dataModel"]["stock"]["positionSummary"] = "$63,860.15"
    stock_surfaces[0]["createSurface"]["dataModel"]["stock"]["positionDelta"] = "+$32,021.65"
    scrubbed_stock = sanitize_a2ui_surfaces_for_history({"validated_a2ui_json": stock_surfaces})
    assert len(scrubbed_stock) == 1
    stock_dm = scrubbed_stock[0]["createSurface"]["dataModel"]["stock"]
    assert stock_dm["price"] == "$345.19"
    assert stock_dm["change"] == "+0.81%"
    assert stock_dm["watchPrice"] == 331.38
    assert stock_dm["positionSummary"] == "Checking vault"
    assert stock_dm["positionDelta"] == ""
    assert "63,860.15" not in str(scrubbed_stock)

    quotes_surfaces = project_durable_post_tool_a2ui_surfaces("get_market_quotes", quotes_resp)
    assert len(quotes_surfaces) == 1
    assert quotes_surfaces[0]["createSurface"]["dataModel"]["surfaceKind"] == "market_quotes"

    advisor_surfaces = project_durable_post_tool_a2ui_surfaces(
        "search_verified_advisors", advisors_resp
    )
    assert len(advisor_surfaces) == 1
    assert advisor_surfaces[0]["createSurface"]["dataModel"]["surfaceKind"] == "verified_advisors"
    assert "user@example.com" not in str(advisor_surfaces)
    assert "secret@example.com" not in str(advisor_surfaces)

    # Full session projection twice must stay idempotent with zero duplicate cards on reload.
    ev_stock = Event(
        id="ev-stock-1",
        invocation_id="inv-1",
        author="one",
        content=types.Content(
            role="model",
            parts=[
                types.Part.from_function_response(
                    name="get_cached_stock_verdict", response=stock_resp
                ),
                types.Part.from_function_response(name="get_market_quotes", response=quotes_resp),
                types.Part.from_function_response(
                    name="search_verified_advisors", response=advisors_resp
                ),
            ],
        ),
    )
    session = Session(id="sess-reload-1", app_name="one", user_id="u1", events=[ev_stock])
    proj1 = durable_external_read_projection(session)
    proj2 = durable_external_read_projection(proj1)
    meta = _safe_agent_history_metadata(proj2.events[0])
    assert meta is not None
    restored_kinds = [
        item["content"]["message"]["createSurface"]["dataModel"]["surfaceKind"]
        for item in meta["structuredExperiences"]
    ]
    assert restored_kinds == ["stock_preview", "market_quotes", "verified_advisors"]

    # 2. BUG-01: schema-default 'balanced' without explicit persona answers never overrides Growth/Careful.
    assert _resolve_effective_risk_profile(
        preferences={"risk_profile": "balanced"},
        financial_profile_summary={
            "risk_profile": "balanced",
            "has_drawdown_response": False,
            "has_volatility_preference": False,
        },
        request_context={"investor_persona_label": "Growth-oriented"},
        portfolio_allocation={"equities": 96.41, "cash": 3.59, "fixed_income": 0.0},
        request_risk_profile="aggressive",
    ) == ("aggressive", "Growth-oriented")
    assert _resolve_effective_risk_profile(
        preferences={"risk_profile": "balanced"},
        financial_profile_summary={"risk_profile": "balanced"},
        request_context={},
        portfolio_allocation={"equities": 96.41, "cash": 3.59, "fixed_income": 0.0},
        request_risk_profile="balanced",
    ) == ("aggressive", "Growth-oriented")
    assert _resolve_effective_risk_profile(
        preferences={
            "risk_profile": "balanced",
            "drawdown_response": "stay",
            "volatility_preference": "moderate",
        },
        financial_profile_summary={"risk_profile": "balanced"},
        request_context={},
        portfolio_allocation={"equities": 96.41, "cash": 3.59, "fixed_income": 0.0},
        request_risk_profile="balanced",
    ) == ("balanced", "Balanced")
    assert _resolve_effective_risk_profile(
        preferences={"risk_profile": "balanced"},
        financial_profile_summary={},
        request_context={},
        portfolio_allocation={"equities": 44.2, "cash": 51.3, "fixed_income": 4.5},
        request_risk_profile="balanced",
    ) == ("conservative", "Careful")

    # 3. BUG-08: grammatical data-gap prose & zero P/E or P/B ratio jargon in Stock Analysis.
    scrubbed_spy = _scrub_user_prose(
        "Revenue growth and gross margin are insufficient data; SPY trades at a P/E ratio of 22.46, "
        "a P/B ratio of 1.72, and Forward P/E of 20.1 with look-through exposure."
    )
    assert "do not have enough data" in scrubbed_spy
    assert "there is not enough data" not in scrubbed_spy
    assert "P/E" not in scrubbed_spy
    assert "P/B" not in scrubbed_spy
    assert "look-through" not in scrubbed_spy

    # 4. Turn 3 multi-ticker watch-price pairing: META chip must use META's $707.49, not SPY's $709.74.
    multi_chips = synthesize_finance_follow_ups(
        [
            ("get_cached_stock_verdict", {"ticker": "SPY", "watch_price": 709.74}),
            ("get_cached_stock_verdict", {"ticker": "QQQ", "watch_price": 653.60}),
            (
                "get_cached_stock_verdict",
                {"ticker": "META", "watch_price": 707.49, "peers": ["AAPL"]},
            ),
        ],
        answer_text=(
            "My views right now: Hold SPY, Hold QQQ, and Buy META. "
            "I can set a price-watch alert at $709.74 (SPY), $653.60 (QQQ), or $707.49 (META)."
        ),
    )
    assert multi_chips[0] == "Set a price alert for META at $707.49"
    assert "$709.74" not in " ".join(multi_chips)


def test_bug13_reload_deduplicates_same_ticker_stock_preview_keeping_verdict_card() -> None:
    """When one turn calls both get_cached_stock_verdict and single-ticker get_market_quotes,
    reloading history must restore exactly one stock_preview card per ticker (preferring the
    richer verdict + watch-price card regardless of tool order)."""
    from google.adk.events import Event
    from google.adk.sessions import Session
    from google.genai import types

    from hushh_mcp.one_adk.external_read_projection import durable_external_read_projection
    from hushh_mcp.one_adk.history_descriptors import _safe_agent_history_metadata
    from hushh_mcp.one_adk.history_projection import project_conversation_history

    verdict_resp = {
        "status": "ok",
        "ticker": "AAPL",
        "quote": {
            "ticker": "AAPL",
            "name": "Apple Inc.",
            "price": 345.15,
            "change_percent_today": 0.79,
            "as_of": "2026-12-24 17:51",
            "currency": "USD",
        },
        "screening": {"recommendation_bias": "BUY", "is_investable": True},
        "preliminary_decision": {"stance": "BUY", "pullback_entry_price": 331.34},
    }
    single_quote_resp = {
        "status": "ok",
        "quotes": [
            {
                "ticker": "AAPL",
                "name": "Apple Inc.",
                "price": 345.15,
                "change_percent_today": 0.79,
                "as_of": "2026-12-24 17:51",
                "currency": "USD",
                "source": "Market Data",
            }
        ],
    }

    for order_idx, tool_pair in enumerate(
        [
            [
                ("get_cached_stock_verdict", verdict_resp),
                ("get_market_quotes", single_quote_resp),
            ],
            [
                ("get_market_quotes", single_quote_resp),
                ("get_cached_stock_verdict", verdict_resp),
            ],
        ]
    ):
        ev_user = Event(
            id=f"u-{order_idx}",
            invocation_id=f"inv-{order_idx}",
            author="user",
            content=types.Content(
                role="user", parts=[types.Part(text="Should I buy or hold AAPL right now?")]
            ),
        )
        ev_tools = Event(
            id=f"t-{order_idx}",
            invocation_id=f"inv-{order_idx}",
            author="one",
            content=types.Content(
                role="model",
                parts=[
                    types.Part.from_function_response(name=name, response=resp)
                    for name, resp in tool_pair
                ],
            ),
        )
        ev_answer = Event(
            id=f"a-{order_idx}",
            invocation_id=f"inv-{order_idx}",
            author="one",
            content=types.Content(
                role="model", parts=[types.Part(text="My view: Buy AAPL near $331.34.")]
            ),
        )
        sess = Session(
            id=f"sess-dedupe-{order_idx}",
            app_name="one",
            user_id="u1",
            events=[ev_user, ev_tools, ev_answer],
        )
        projected_sess = durable_external_read_projection(sess)
        history = project_conversation_history(
            projected_sess.events,
            conversation_id=sess.id,
            limit=20,
            project_event=lambda ev: (
                "".join(p.text for p in (ev.content.parts or []) if p.text) if ev.content else "",
                _safe_agent_history_metadata(ev),
            ),
        )
        assistant_msgs = [m for m in history["messages"] if m["role"] == "assistant"]
        assert len(assistant_msgs) == 1
        cards = assistant_msgs[0]["metadata"]["structuredExperiences"]
        assert len(cards) == 1
        create = cards[0]["content"]["message"]["createSurface"]
        assert create["dataModel"]["ticker"] == "AAPL"
        assert create["dataModel"]["stock"]["watchPrice"] == 331.34
        card_comp = next(c for c in create["components"] if c.get("component") == "SurfaceCard")
        assert "Buy" in card_comp["subtitle"]
