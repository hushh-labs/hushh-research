"""Regression and unit tests for #10747 Finance sub-agent turnaround (Phase 1 & Phase 2)."""

from __future__ import annotations

import sys
from types import SimpleNamespace

if sys.platform == "win32" and "fcntl" not in sys.modules:
    sys.modules["fcntl"] = SimpleNamespace(
        LOCK_EX=2,
        LOCK_SH=1,
        LOCK_NB=4,
        LOCK_UN=8,
        flock=lambda *_args, **_kwargs: None,
    )

import httpx
import pytest

import hushh_mcp.operons.finance.fetchers as fetchers
from api.routes.finance import stream as kai_stream
from hushh_mcp.agents.finance import tools as kai_tools
from hushh_mcp.agents.finance.debate_engine import DebateEngine
from hushh_mcp.agents.finance.fundamental_agent import FundamentalInsight
from hushh_mcp.agents.finance.sentiment_agent import SentimentInsight
from hushh_mcp.agents.finance.valuation_agent import ValuationInsight
from hushh_mcp.agents.portfolio_import.agent import (
    EnhancedHolding,
    EnhancedPortfolio,
    PortfolioImportAgent,
)
from hushh_mcp.constants import ConsentScope
from hushh_mcp.hushh_adk.context import HushhContext
from hushh_mcp.one_adk import agent_tree
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.operons.finance.valuation_prompt import valuation_prompt
from hushh_mcp.services.finance_chat_service import KaiChatService


def _make_insights(
    *,
    f_rec: str = "buy",
    s_rec: str = "bullish",
    v_rec: str = "undervalued",
    conf: float = 0.80,
    degraded: bool = False,
) -> tuple[FundamentalInsight, SentimentInsight, ValuationInsight]:
    fundamental = FundamentalInsight(
        summary="Strong recurring cash flows and durable ecosystem moat.",
        business_moat="Wide ecosystem switching costs.",
        financial_resilience="Fortress balance sheet.",
        growth_efficiency="High ROIC.",
        bull_case="Services margin expansion.",
        bear_case="Hardware cycle slowdown.",
        key_metrics={"revenue_growth": 0.08},
        quant_metrics={"revenue_cagr_3y": 0.09},
        sources=["SEC EDGAR"],
        confidence=conf,
        recommendation=f_rec,
        analysis_degraded=degraded,
    )
    sentiment = SentimentInsight(
        summary="Constructive institutional positioning ahead of product cycle.",
        sentiment_score=0.62,
        key_catalysts=["AI services upgrade", "Buyback authorization"],
        news_highlights=[{"title": "Strong demand", "sentiment": "bullish"}],
        sources=["Finnhub"],
        confidence=conf,
        recommendation=s_rec,
        analysis_degraded=degraded,
    )
    valuation = ValuationInsight(
        summary="Trades at a reasonable multiple relative to free cash flow quality.",
        valuation_metrics={"pe_ratio": 28.4, "pb_ratio": 9.1},
        peer_comparison={"peer_median_pe": 31.0},
        price_targets={"base": 235.0, "bull": 260.0, "bear": 185.0},
        sources=["PMP/FMP"],
        confidence=conf,
        recommendation=v_rec,
        analysis_degraded=degraded,
    )
    return fundamental, sentiment, valuation


def test_cold_start_zero_holdings_identifying_pkm_holdings_allows_public_only_tier():
    empty_ctx = {
        "risk_profile": "aggressive",
        "holdings_summary": [],
        "holdings_count": 0,
        "request_context": {},
    }
    pkm_missing = kai_stream._validate_pkm_context_requirements(empty_ctx)
    assert "pkm_holdings" in pkm_missing
    is_cold_start_public_only = "pkm_holdings" in pkm_missing and not bool(
        empty_ctx["request_context"].get("require_portfolio_context")
    )
    assert is_cold_start_public_only is True


def test_valuation_prompt_honors_risk_profile_when_risk_tolerance_absent():
    prompt = valuation_prompt(
        "AAPL",
        {"price": 210.0, "pe_ratio": 28.5, "dividend_yield": 0.005},
        [{"ticker": "MSFT", "pe_ratio": 32.1, "growth": "14%"}],
        {"risk_profile": "aggressive"},
    )
    assert "aggressive" in prompt.lower()


@pytest.mark.asyncio
async def test_pmp_quote_extracts_real_multiples_and_uses_none_when_absent(monkeypatch):
    monkeypatch.setenv("PMP_API_KEY", "fixture-key")
    monkeypatch.setattr(fetchers, "_provider_in_cooldown", lambda _key: False)
    monkeypatch.setattr(fetchers, "_mark_provider_cooldown", lambda *_args: None)
    monkeypatch.setattr(fetchers, "record_fmp_call", lambda **_kwargs: None)

    def respond(request: httpx.Request) -> httpx.Response:
        endpoint = request.url.path.rsplit("/", 1)[-1]
        if endpoint == "quote":
            return httpx.Response(
                200,
                json=[
                    {
                        "price": 200.0,
                        "pe": 29.5,
                        "changePercentage": 1.25,
                        "marketCap": 3_000_000_000_000,
                    }
                ],
            )
        return httpx.Response(
            200,
            json=[
                {
                    "companyName": "Apple Inc.",
                    "sector": "Technology",
                    "industry": "Consumer Electronics",
                    "lastDividend": 1.0,
                }
            ],
        )

    original = httpx.AsyncClient
    monkeypatch.setattr(
        fetchers.httpx,
        "AsyncClient",
        lambda **kwargs: original(transport=httpx.MockTransport(respond), **kwargs),
    )

    quote = await fetchers._fetch_pmp_quote("AAPL")
    assert quote["pe_ratio"] == 29.5
    assert quote["pb_ratio"] is None
    assert quote["dividend_yield"] == pytest.approx(0.005)


@pytest.mark.asyncio
async def test_kai_tools_align_with_sentiment_and_valuation_insights(monkeypatch):
    _, sentiment_insight, valuation_insight = _make_insights()

    async def _fake_sentiment(**_kwargs):
        return sentiment_insight

    async def _fake_valuation(**_kwargs):
        return valuation_insight

    async def _fake_validate_token_with_db(*_args, **_kwargs):
        return (True, None, SimpleNamespace(user_id="user_1"))

    monkeypatch.setattr(kai_tools.sentiment_engine, "analyze", _fake_sentiment)
    monkeypatch.setattr(kai_tools.valuation_engine, "analyze", _fake_valuation)
    monkeypatch.setattr(
        "hushh_mcp.hushh_adk.tools.validate_token_with_db",
        _fake_validate_token_with_db,
    )

    fixture_grant = "_".join(("valid", "fixture", "grant"))
    with HushhContext(user_id="user_1", consent_token=fixture_grant):
        s_out = await kai_tools.perform_sentiment_analysis("AAPL")
        v_out = await kai_tools.perform_valuation_analysis("AAPL")

    assert "error" not in s_out
    assert s_out["key_catalysts"] == ["AI services upgrade", "Buyback authorization"]
    assert len(s_out["news_highlights"]) == 1
    assert "error" not in v_out
    assert v_out["valuation_metrics"]["pe_ratio"] == 28.4
    assert v_out["price_targets"]["base"] == 235.0


@pytest.mark.asyncio
async def test_portfolio_import_agent_enforces_consent_and_preserves_two_holding_csv(monkeypatch):
    agent = PortfolioImportAgent()

    denied = await agent.import_document(
        "user_1", "", b"Symbol,Quantity,Market Value\nAAPL,10,2000\n", "stmt.csv"
    )
    assert denied.success is False
    assert "Access denied" in (denied.error or "")

    monkeypatch.setattr(
        "hushh_mcp.agents.portfolio_import.agent.validate_token",
        lambda tok, scope: (
            (True, None, SimpleNamespace(user_id="user_1", scope=ConsentScope.VAULT_OWNER))
            if tok == "valid_owner_token" and scope == ConsentScope.VAULT_OWNER
            else (False, "invalid", None)
        ),
    )
    llm_called = False

    async def _unexpected_llm(*_args, **_kwargs):
        nonlocal llm_called
        llm_called = True
        return EnhancedPortfolio()

    monkeypatch.setattr(agent, "_enhance_with_llm", _unexpected_llm)
    monkeypatch.setattr(
        agent.csv_parser,
        "parse",
        lambda _raw: EnhancedPortfolio(
            holdings=[
                EnhancedHolding("AAPL", "Apple", 10, 200.0, 2000.0, 1500.0, 500.0, 33.3),
                EnhancedHolding("MSFT", "Microsoft", 5, 400.0, 2000.0, 1800.0, 200.0, 11.1),
            ],
            ending_value=4000.0,
            source="generic_csv",
        ),
    )

    ok = await agent.import_document("user_1", "valid_owner_token", b"csv", "stmt.csv")
    assert ok.success is True
    assert ok.holdings_count == 2
    assert llm_called is False


def test_kai_chat_component_detection_ignores_uppercase_stopwords_and_filters_trivial_learning():
    svc = KaiChatService()
    comp = svc._detect_component("I want to analyze AAPL stock right now", "Sure")
    assert comp is not None
    assert comp.type == "analysis"
    assert comp.data["ticker"] == "AAPL"

    brk_comp = svc._detect_component("Can I analyze BRK.B stock?", "Sure")
    assert brk_comp is not None
    assert brk_comp.data["ticker"] == "BRK.B"

    assert svc._should_learn_attributes("hi") is False
    assert svc._should_learn_attributes("AAPL price?") is False
    assert svc._should_learn_attributes("I have a 10-year horizon and prefer low risk") is True


@pytest.mark.asyncio
async def test_debate_engine_short_circuits_round2_on_unanimous_high_conviction_and_runs_on_split(
    monkeypatch,
):
    f_unanimous, s_unanimous, v_unanimous = _make_insights(
        f_rec="buy", s_rec="bullish", v_rec="undervalued", conf=0.82
    )
    round2_calls = 0

    async def _fake_stream_turn(self, round_num, agent_name, *_args, **_kwargs):
        nonlocal round2_calls
        if round_num == 2:
            round2_calls += 1
        yield {"event": "agent_complete", "data": {"agent": agent_name, "round": round_num}}

    monkeypatch.setattr(DebateEngine, "_stream_agent_turn", _fake_stream_turn)

    fast_engine = DebateEngine(risk_profile="balanced")
    events = [
        ev
        async for ev in fast_engine.orchestrate_debate_stream(f_unanimous, s_unanimous, v_unanimous)
    ]
    assert round2_calls == 0
    assert len(fast_engine.rounds) == 1
    assert any(
        ev["event"] == "debate_round" and ev["data"]["is_final_round"] is True for ev in events
    )

    # Disagreement across desks MUST trigger full Round 2 rebuttal
    f_split, s_split, v_split = _make_insights(
        f_rec="buy", s_rec="bullish", v_rec="overvalued", conf=0.82
    )
    deep_engine = DebateEngine(risk_profile="balanced")
    _ = [ev async for ev in deep_engine.orchestrate_debate_stream(f_split, s_split, v_split)]
    assert round2_calls == 3
    assert len(deep_engine.rounds) == 2


def test_one_root_carries_direct_market_tools_and_typed_chat_finance_avoids_voice_cap():
    one_agent = agent_tree.build_one_text_agent()
    root_tool_names = {
        getattr(t, "name", getattr(t, "__name__", type(t).__name__)) for t in one_agent.tools
    }
    assert {"get_market_quotes", "get_ticker_news", "get_cached_stock_verdict"} <= root_tool_names

    typed_ctx = SimpleNamespace(
        state={
            STATE_EXECUTION_SURFACE: "typed_chat",
            "hussh:user_id": "owner-1",
        }
    )
    typed_instr = agent_tree._finance_runtime_instruction(typed_ctx)
    assert "ignore the 40-word spoken limit above" in typed_instr

    one_typed_instr = agent_tree._one_runtime_instruction(typed_ctx)
    assert "FINANCE AND MARKETS" in one_typed_instr
    assert "get_cached_stock_verdict" in one_typed_instr

    voice_ctx = SimpleNamespace(state={STATE_EXECUTION_SURFACE: "voice"})
    voice_instr = agent_tree._finance_runtime_instruction(voice_ctx)
    assert "ignore the 40-word spoken limit above" not in voice_instr


def test_production_sentinel_allows_keyless_public_market_and_news_hosts_without_wildcard():
    from hushh_mcp.services.agent_sandbox.sentinel_proxy_server import (
        build_base_lease_rules_from_env,
    )

    prod_rules = build_base_lease_rules_from_env({"HUSHH_DEPLOY_ENV": "production"})
    assert "*" not in prod_rules
    assert prod_rules.get("query1.finance.yahoo.com") == "allow"
    assert prod_rules.get("query2.finance.yahoo.com") == "allow"
    assert prod_rules.get("news.google.com") == "allow"


def test_private_pod_keyless_quote_prioritizes_yahoo_fast_and_rescues_yfinance_timeout(monkeypatch):
    import hushh_mcp.runtime_settings as runtime_settings

    monkeypatch.setattr(runtime_settings, "pod_mode", lambda: True)
    monkeypatch.delenv("HUSSH_HUB_BASE_URL", raising=False)
    pod_fast_plan = fetchers._quote_provider_plan("NVDA", False, False, False)
    assert [name for name, _fn in pod_fast_plan] == ["yahoo_quote_fast"]

    pod_full_plan = fetchers._quote_provider_plan("NVDA", False, False, True)
    assert [name for name, _fn in pod_full_plan] == ["yahoo_quote_fast", "yfinance"]

    monkeypatch.setenv("HUSSH_HUB_BASE_URL", "https://uat.one.hussh.ai")
    pod_hub_plan = fetchers._quote_provider_plan("NVDA", False, False, False)
    assert [name for name, _fn in pod_hub_plan] == ["hub_public_quote", "yahoo_quote_fast"]

    # Even outside pod mode, a yfinance timeout must NOT skip yahoo_quote_fast rescue.
    monkeypatch.setattr(runtime_settings, "pod_mode", lambda: False)
    hub_plan = fetchers._quote_provider_plan("NVDA", False, False, False)
    assert [name for name, _fn in hub_plan] == ["yfinance", "yahoo_quote_fast"]
    errors: list[str] = []
    skip_yahoo = fetchers._quote_attempt_failed(
        RuntimeError("yfinance_timeout"),
        "yfinance",
        "yfinance:global",
        False,
        "NVDA",
        0.0,
        errors,
    )
    assert skip_yahoo is False


def test_xlsx_converter_and_csv_parser_reconciliation_multi_brokerage():
    import io

    from openpyxl import Workbook

    from hushh_mcp.agents.portfolio_import.parsers.csv_parser import CSVParser
    from hushh_mcp.agents.portfolio_import.parsers.xlsx_converter import (
        InvalidXlsxStatementError,
        convert_xlsx_to_csv_bytes,
    )

    wb = Workbook()
    ws_summary = wb.active
    ws_summary.title = "Summary"
    ws_summary.append(["Account Summary", "Value"])
    ws_summary.append(["Total", "$15,000.00"])

    ws_holdings = wb.create_sheet("Holdings")
    ws_holdings.append(["Zerodha / Multi-Brokerage Statement Export"])
    ws_holdings.append(["Instrument", "Qty.", "Avg. cost", "LTP", "Cur. val", "P&L"])
    ws_holdings.append(["NVDA", 10, "$120.00", "$140.00", "$1,400.00", "$200.00"])
    ws_holdings.append(["AAPL", 5, "", "$200.00", "$1,000.00", ""])
    ws_holdings.append(["CASH", 1, "$1.00", "$1.00", "$500.00", "$0.00"])

    buf = io.BytesIO()
    wb.save(buf)
    xlsx_bytes = buf.getvalue()

    csv_bytes = convert_xlsx_to_csv_bytes(xlsx_bytes)
    parsed = CSVParser().parse(csv_bytes)
    by_sym = {h.symbol: h for h in parsed.holdings}
    assert set(by_sym.keys()) >= {"NVDA", "AAPL", "CASH"}
    assert by_sym["NVDA"].cost_basis == pytest.approx(1200.0)
    assert by_sym["NVDA"].unrealized_gain_loss == pytest.approx(200.0)
    # Missing cost basis must not fabricate cost_basis == market_value
    assert by_sym["AAPL"].cost_basis == 0.0
    assert by_sym["AAPL"].unrealized_gain_loss == 0.0
    # Cash row must be preserved as cash equivalent
    assert by_sym["CASH"].asset_type == "cash"
    assert by_sym["CASH"].market_value == pytest.approx(500.0)
    assert parsed.ending_value == pytest.approx(2900.0)

    with pytest.raises(InvalidXlsxStatementError):
        convert_xlsx_to_csv_bytes(b"not-a-valid-xlsx-zip")


def test_cross_agent_flywheel_feature_flag_and_prompt_kernel_gating(monkeypatch):
    from hushh_mcp.one_adk.prompt_kernel import _build_finance_cue
    from hushh_mcp.services.connector_feature_admission import FEATURES

    assert "one_finance_cross_agent_flywheel" in FEATURES

    monkeypatch.setenv("ENVIRONMENT", "uat")
    monkeypatch.delenv("ONE_FINANCE_CROSS_AGENT_FLYWHEEL", raising=False)
    monkeypatch.setenv("CONNECTOR_INTERNAL_OWNER_COHORT", "owner-flywheel-1")
    state = {STATE_EXECUTION_SURFACE: "typed_chat", "hussh:user_id": "owner-flywheel-1"}
    cue_off = _build_finance_cue(state.get, typed_finance_chat=True)
    assert "CROSS-AGENT MONEY FLYWHEEL" not in cue_off

    monkeypatch.setenv("ONE_FINANCE_CROSS_AGENT_FLYWHEEL", "true")
    cue_on = _build_finance_cue(state.get, typed_finance_chat=True)
    assert "CROSS-AGENT MONEY FLYWHEEL" in cue_on

    # Fail-closed for users outside the cohort and in production
    other_state = {STATE_EXECUTION_SURFACE: "typed_chat", "hussh:user_id": "owner-outside-cohort"}
    assert "CROSS-AGENT MONEY FLYWHEEL" not in _build_finance_cue(
        other_state.get, typed_finance_chat=True
    )
    monkeypatch.setenv("ENVIRONMENT", "production")
    assert "CROSS-AGENT MONEY FLYWHEEL" not in _build_finance_cue(
        state.get, typed_finance_chat=True
    )


@pytest.mark.asyncio
async def test_private_pod_closed_market_replays_hub_public_quotes_and_seeds_l1(monkeypatch):
    """PR-1A: Closed US market inside a cold Private Pod replays Hub L2 via public /api/market/quotes."""
    from datetime import datetime, timezone
    from unittest.mock import AsyncMock

    import httpx

    import hushh_mcp.runtime_settings as runtime_settings
    from hushh_mcp.market_data.ports import MarketDataRequest
    from hushh_mcp.services import market_provider_cache
    from hushh_mcp.services.market_insights_cache import MarketInsightsCache
    from hushh_mcp.services.market_refresh_policy import MarketPriceRefreshPaused

    # Sunday 2026-12-13 15:00 UTC -> US market closed.
    closed_ts = datetime(2026, 12, 13, 15, 0, 0, tzinfo=timezone.utc).timestamp()
    monkeypatch.setattr(market_provider_cache.time, "time", lambda: closed_ts)
    monkeypatch.setattr(market_provider_cache, "us_market_is_open", lambda _m=None: False)

    class _NoDbPodStore:
        async def get_entry(self, _key: str):
            return None

        async def find_latest_by_prefix(self, _prefix: str, *, limit: int = 6):
            return []

    local_cache = MarketInsightsCache()
    monkeypatch.setattr(market_provider_cache, "market_insights_cache", local_cache)
    monkeypatch.setattr(
        market_provider_cache, "get_market_cache_store_service", lambda: _NoDbPodStore()
    )

    seen_requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_requests.append(request)
        return httpx.Response(
            200,
            json={
                "success": True,
                "quotes": [
                    {
                        "symbol": "NVDA",
                        "price": 127.95,
                        "change_percent": 1.895,
                        "change_pct": 1.895,
                        "as_of": "2026-12-11T20:55:24+00:00",
                        "is_stale": True,
                        "market_state": "closed",
                        "company_name": "NVIDIA Corporation",
                        "source": "Yahoo Chart (Batch)",
                    }
                ],
            },
        )

    original_client = httpx.AsyncClient
    monkeypatch.setattr(
        fetchers.httpx,
        "AsyncClient",
        lambda **kwargs: original_client(transport=httpx.MockTransport(handler), **kwargs),
    )

    req = MarketDataRequest("quote", ("NVDA",), allow_slow_fallbacks=False)

    # Negative control: non-pod Hub mode must NOT call Hub public quotes on closed cold miss.
    monkeypatch.setattr(runtime_settings, "pod_mode", lambda: False)
    monkeypatch.setenv("HUSSH_HUB_BASE_URL", "https://uat.one.hussh.ai")
    with pytest.raises(MarketPriceRefreshPaused):
        await market_provider_cache.cached_market_provider_read(
            req,
            provider_identity="legacy:fh0:fmp0",
            fetcher=AsyncMock(side_effect=AssertionError("live external fetcher must not run")),
        )
    assert seen_requests == []

    # Positive path: Private Pod reads Hub's public last-close cache with zero PII/auth headers.
    monkeypatch.setattr(runtime_settings, "pod_mode", lambda: True)
    quote = await market_provider_cache.cached_market_provider_read(
        req,
        provider_identity="legacy:fh0:fmp0",
        fetcher=AsyncMock(side_effect=AssertionError("live external fetcher must not run")),
    )
    assert quote["ticker"] == "NVDA"
    assert quote["price"] == pytest.approx(127.95)
    assert quote["change_percent"] == pytest.approx(1.895)
    assert quote["is_stale"] is True
    assert quote["stale_reason"] == "market_closed"
    assert quote["quoted_at"] == "2026-12-11T20:55:24+00:00"
    assert len(seen_requests) == 1
    assert str(seen_requests[0].url) == "https://uat.one.hussh.ai/api/market/quotes?symbols=NVDA"
    req_header_keys = {k.lower() for k in seen_requests[0].headers.keys()}
    assert "authorization" not in req_header_keys
    assert "x-hushh-pod-id" not in req_header_keys
    assert "x-hushh-pod-space" not in req_header_keys

    # Repeat read inside the same pod hits seeded L1 memory with zero Hub HTTP hops.
    second = await market_provider_cache.cached_market_provider_read(
        req,
        provider_identity="legacy:fh0:fmp0",
        fetcher=AsyncMock(side_effect=AssertionError("live external fetcher must not run")),
    )
    assert second["price"] == pytest.approx(127.95)
    assert len(seen_requests) == 1


@pytest.mark.asyncio
async def test_yahoo_chart_403_falls_back_to_query2_and_quote_row_preserves_none_change(
    monkeypatch,
):
    """PR-1A: 403 on query1 fails over to query2; unknown change_pct stays None (never 0.0)."""
    import httpx

    from hushh_mcp.one_adk import finance_market_tools

    hosts: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        hosts.append(request.url.host)
        if request.url.host == "query1.finance.yahoo.com":
            return httpx.Response(403, json={})
        return httpx.Response(
            200,
            json={
                "chart": {
                    "result": [
                        {
                            "meta": {
                                "symbol": "NVDA",
                                "regularMarketPrice": 127.95,
                                "longName": "NVIDIA Corporation",
                                "currency": "USD",
                                "regularMarketTime": 1797022524,
                            }
                        }
                    ]
                }
            },
        )

    original_client = httpx.AsyncClient
    monkeypatch.setattr(fetchers, "_provider_in_cooldown", lambda _k: False)
    monkeypatch.setattr(
        fetchers.httpx,
        "AsyncClient",
        lambda **kwargs: original_client(transport=httpx.MockTransport(handler), **kwargs),
    )

    rows = await fetchers._fetch_yahoo_quotes(["NVDA"])
    assert hosts == ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]
    assert len(rows) == 1
    assert rows[0]["price"] == pytest.approx(127.95)
    assert rows[0]["change_percent"] is None

    normalized = finance_market_tools._quote_row("NVDA", rows[0])
    assert normalized is not None
    assert normalized["change_percent_today"] is None
    assert normalized["as_of"] == rows[0]["quoted_at"]


def test_native_chat_projects_one_finance_card_without_changing_the_tool_result(monkeypatch):
    import json

    from google.adk.events import Event
    from google.genai import types

    from hushh_mcp.one_adk.native_chat_output import encode_native_chat_output

    result = {
        "status": "ok",
        "quotes": [
            {"ticker": "NVDA", "name": "NVIDIA", "price": 142.5, "change_percent_today": 1.2}
        ],
    }

    event = Event(
        author="one",
        content=types.Content(
            role="user",
            parts=[types.Part.from_function_response(name="get_market_quotes", response=result)],
        ),
    )
    original = event.model_dump()
    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "false")
    assert encode_native_chat_output(event) == b""

    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")
    frame = json.loads(encode_native_chat_output(event).removeprefix(b"data: "))
    [part] = frame["content"]["parts"]
    response = part["functionResponse"]
    assert response["name"] == "send_a2ui_json_to_client"
    [message] = response["response"]["validated_a2ui_json"]
    surface = message["createSurface"]
    assert surface["catalogId"] == "hussh.ai:morphy-one/v1"
    assert surface["dataModel"]["ticker"] == "NVDA"
    assert surface["dataModel"]["stock"]["price"] == "$142.50"
    assert event.model_dump() == original


def test_tool_scoping_suppresses_legacy_finance_cards_and_preserves_declaration_order(monkeypatch):
    from types import SimpleNamespace

    from google.genai import types as genai_types

    from hushh_mcp.one_adk.tool_scoping import (
        LEGACY_FINANCE_CARD_TOOLS,
        scope_leaf_tools_before_model,
    )

    def _make_request():
        names = [
            "get_market_quotes",
            "show_portfolio_card",
            "read_portfolio_context",
            "show_portfolio_upload",
            "show_market_gainers",
            "search_verified_advisors",
            "show_stock_preview",
            "gmail_search_mail",
        ]
        decls = [genai_types.FunctionDeclaration(name=n, description=n) for n in names]
        return SimpleNamespace(
            model="gemini-3.8-flash",
            contents=[],
            tools_dict={n: object() for n in names},
            config=SimpleNamespace(tools=[genai_types.Tool(function_declarations=decls)]),
        )

    # Negative control: flag OFF leaves declarations untouched.
    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "false")
    req_off = _make_request()
    scope_leaf_tools_before_model(
        SimpleNamespace(state={"temp:one_native_visual_chat": True}), req_off
    )
    assert len(req_off.config.tools[0].function_declarations) == 8

    # Negative control: non-visual chat leaves declarations untouched.
    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")
    req_non_visual = _make_request()
    scope_leaf_tools_before_model(
        SimpleNamespace(state={"temp:one_native_visual_chat": False}), req_non_visual
    )
    assert len(req_non_visual.config.tools[0].function_declarations) == 8

    # Flag ON + STATE_NATIVE_VISUAL_CHAT removes all 4 legacy show_* tools in exact order.
    req_on = _make_request()
    scope_leaf_tools_before_model(
        SimpleNamespace(state={"temp:one_native_visual_chat": True}), req_on
    )
    remaining = [d.name for d in req_on.config.tools[0].function_declarations]
    assert remaining == [
        "get_market_quotes",
        "read_portfolio_context",
        "search_verified_advisors",
        "gmail_search_mail",
    ]
    assert LEGACY_FINANCE_CARD_TOOLS.isdisjoint(set(remaining))
    assert LEGACY_FINANCE_CARD_TOOLS.isdisjoint(set(req_on.tools_dict.keys()))


@pytest.mark.asyncio
async def test_finance_semantic_prerouter_baking_principle9_and_prefetch_cancellation(
    monkeypatch, tmp_path
):
    import asyncio
    import json
    import math
    import time
    from types import SimpleNamespace

    from google.genai import types as genai_types

    from hushh_mcp.one_adk import agui_turn_timing
    from hushh_mcp.one_adk.finance_accelerator_plugin import (
        FinanceLatencyBudgetPlugin,
        FinanceSemanticAcceleratorPlugin,
    )
    from hushh_mcp.one_adk.prompt_kernel import (
        STATE_FINANCE_LAYER3_PREWARM,
        build_one_instruction_blocks,
    )
    from hushh_mcp.one_adk.semantic_prerouter import (
        FINANCE_ROUTE_SPECS,
        FinanceSemanticPreRouter,
        load_baked_finance_vectors,
        write_baked_finance_vectors,
    )

    dim = len(FINANCE_ROUTE_SPECS) + 1
    route_index = {spec.route_id: idx for idx, spec in enumerate(FINANCE_ROUTE_SPECS)}

    class _CoordinateFinanceEncoder:
        def __call__(self, docs: list[str]) -> list[list[float]]:
            out: list[list[float]] = []
            for doc in docs:
                vec = [0.0] * dim
                matched = False
                for spec in FINANCE_ROUTE_SPECS:
                    if doc in spec.exemplars:
                        vec[route_index[spec.route_id]] = 1.0
                        matched = True
                        break
                if not matched:
                    lower = doc.lower()
                    if "nvda" in lower and "email" in lower:
                        vec[route_index["finance.market_quote"]] = 0.96
                        vec[dim - 1] = 0.28
                    elif "full debate" in lower:
                        vec[route_index["finance.stock_verdict_debate"]] = 1.0
                    elif "apple pay" in lower:
                        vec[route_index["finance.wallet_cards"]] = 1.0
                    elif "weekly money" in lower:
                        vec[route_index["finance.cross_domain_money"]] = 1.0
                    else:
                        vec[dim - 1] = 1.0
                norm = math.sqrt(sum(v * v for v in vec)) or 1.0
                out.append([v / norm for v in vec])
            return out

    encoder = _CoordinateFinanceEncoder()
    # 1. Build-time SHA-256 vector baking + tamper-detection negative control.
    vectors_path = tmp_path / "finance-router-vectors.v1.json"
    vectors_by_route = {
        spec.route_id: encoder(list(spec.exemplars)) for spec in FINANCE_ROUTE_SPECS
    }
    checksum = write_baked_finance_vectors(vectors_path, vectors_by_route=vectors_by_route)
    loaded = load_baked_finance_vectors(vectors_path)
    assert loaded is not None and loaded.artifact_sha256 == checksum

    tampered_path = tmp_path / "tampered.json"
    raw = json.loads(vectors_path.read_text(encoding="utf-8"))
    raw["vectors"][0][0] = 0.123456
    tampered_path.write_text(json.dumps(raw), encoding="utf-8")
    assert load_baked_finance_vectors(tampered_path) is None

    # 2. Sub-15ms classification, adaptive ThinkingConfig, wallet no-prefetch, Phase 4 gating.
    router = FinanceSemanticPreRouter(encoder=encoder, vectors_path=vectors_path)
    quote_decision = await router.classify("check NVDA and email Neelesh")
    assert quote_decision.matched
    assert quote_decision.route_id == "finance.market_quote"
    assert quote_decision.thinking_level == "MINIMAL"
    assert "NVDA" in quote_decision.extracted_tickers
    assert quote_decision.elapsed_ms < 15.0

    debate_decision = await router.classify("run a full debate on AAPL")
    assert debate_decision.route_id == "finance.stock_verdict_debate"
    assert debate_decision.thinking_level == "MEDIUM"
    assert "FinanceStockPreview for confirmation" in debate_decision.layer3_slice

    wallet_decision = await router.classify("can I sync Apple Pay?")
    assert wallet_decision.route_id == "finance.wallet_cards"
    assert wallet_decision.thinking_level == "MINIMAL"
    assert wallet_decision.prefetch_targets == ()

    # Phase 4 cross-domain route stays closed when flywheel is disabled.
    assert not (
        await router.classify("give me my weekly money summary", allow_phase4_flywheel=False)
    ).matched
    assert (
        await router.classify("give me my weekly money summary", allow_phase4_flywheel=True)
    ).route_id == "finance.cross_domain_money"

    # Non-finance query falls back cleanly without false positive.
    unmatched = await router.classify("write a poem about mountains")
    assert not unmatched.matched and unmatched.fallback_reason == "low_confidence"

    # 3. Principle 9 non-hiding + Layer 1 byte-stability + shield-free prefetch cancellation.
    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")
    cancelled_event = asyncio.Event()
    started_event = asyncio.Event()

    async def _slow_quote_prefetch(_owner: str, _decision):
        started_event.set()
        try:
            await asyncio.sleep(30)
        except asyncio.CancelledError:
            cancelled_event.set()
            raise

    plugin = FinanceSemanticAcceleratorPlugin(
        router=router,
        prefetchers={"yahoo_quote_fast": _slow_quote_prefetch},
    )
    budget_plugin = FinanceLatencyBudgetPlugin()

    timing = agui_turn_timing.TurnTiming(head="one", run="prer0001", started_at=time.perf_counter())
    token = agui_turn_timing._CURRENT_TURN.set(timing)
    try:
        session_state: dict[str, object] = {"hussh:user_id": "owner-1"}
        inv_ctx = SimpleNamespace(
            invocation_id="inv-finance-1",
            user_content=SimpleNamespace(
                parts=[SimpleNamespace(text="check NVDA and email Neelesh")]
            ),
            session=SimpleNamespace(user_id="owner-1", state=session_state),
        )
        await plugin.before_run_callback(invocation_context=inv_ctx)
        await asyncio.wait_for(started_event.wait(), timeout=2.0)

        assert STATE_FINANCE_LAYER3_PREWARM in session_state
        assert timing.preroute_route == "finance.market_quote"
        assert timing.preroute_score >= 0.78

        # Layer 1 stable prompt stays 100% byte-identical with or without Layer 3 prewarm.
        blocks_without = build_one_instruction_blocks(
            SimpleNamespace(
                state={"hussh:user_id": "owner-1", "temp:one_execution_surface": "typed_chat"}
            ),
            base_text_identity="One text identity",
            base_voice_identity="One voice identity",
        )
        blocks_with = build_one_instruction_blocks(
            SimpleNamespace(
                state={
                    "hussh:user_id": "owner-1",
                    "temp:one_execution_surface": "typed_chat",
                    STATE_FINANCE_LAYER3_PREWARM: session_state[STATE_FINANCE_LAYER3_PREWARM],
                }
            ),
            base_text_identity="One text identity",
            base_voice_identity="One voice identity",
        )
        assert blocks_with.stable == blocks_without.stable
        assert "[PRE-WARMED L2 FINANCE SLICE: market_quote]" in blocks_with.volatile

        # Principle 9: non-Finance tools (Mail, Calendar, Drive) stay 100% visible!
        all_tools = [
            "get_market_quotes",
            "gmail_search_mail",
            "calendar_events",
            "read_google_drive",
        ]
        decls = [genai_types.FunctionDeclaration(name=n, description=n) for n in all_tools]
        llm_req = SimpleNamespace(
            config=SimpleNamespace(
                system_instruction="BYTE_STABLE_LAYER_1",
                thinking_config=None,
                tools=[genai_types.Tool(function_declarations=decls)],
            )
        )
        await plugin.before_model_callback(
            callback_context=SimpleNamespace(invocation_id="inv-finance-1"),
            llm_request=llm_req,
        )
        assert llm_req.config.system_instruction == "BYTE_STABLE_LAYER_1"
        assert [d.name for d in llm_req.config.tools[0].function_declarations] == all_tools
        assert timing.thinking_level == "MINIMAL"

        # LatencyBudgetPlugin records stage timings cleanly.
        tctx = SimpleNamespace(function_call_id="call-q-1")
        await budget_plugin.before_tool_callback(
            tool=SimpleNamespace(name="get_market_quotes"), tool_args={}, tool_context=tctx
        )
        await asyncio.sleep(0.01)
        await budget_plugin.after_tool_callback(
            tool=SimpleNamespace(name="get_market_quotes"),
            tool_args={},
            tool_context=tctx,
            result={"status": "ok"},
        )
        assert timing.quote_fetch_ms >= 5.0

        # Unused prefetch task is cancelled cleanly on after_run_callback.
        await plugin.after_run_callback(invocation_context=inv_ctx)
        await asyncio.wait_for(cancelled_event.wait(), timeout=2.0)
        assert STATE_FINANCE_LAYER3_PREWARM not in session_state
    finally:
        agui_turn_timing._CURRENT_TURN.reset(token)


@pytest.mark.asyncio
async def test_pr2b_sentinel_context_cache_consent_safe_compaction_and_stub_retirement(
    monkeypatch,
):
    """PR-2B: Sentinel cache opt-in, consent-safe compaction negative controls, 4-plugin order, retired stubs."""
    from types import SimpleNamespace

    from google.adk.agents import LlmAgent
    from google.adk.events.event import Event
    from google.adk.events.event_actions import EventActions
    from google.genai import types as genai_types

    from hushh_mcp.one_adk import agent_tree, chat_adk_app
    from hushh_mcp.one_adk.consent_safe_summarizer import ConsentSafeEventSummarizer
    from hushh_mcp.one_adk.finance_accelerator_plugin import (
        FinanceLatencyBudgetPlugin,
        FinanceSemanticAcceleratorPlugin,
    )
    from hushh_mcp.one_adk.multimodal_attachments import PodMultimodalAttachmentPlugin
    from hushh_mcp.one_adk.tool_retry_plugin import SafeSchemaRetryToolPlugin

    # 1. Empty hollow stubs (_build_ria_agent, _build_wallet_agent) are retired.
    assert not hasattr(agent_tree, "_build_ria_agent")
    assert not hasattr(agent_tree, "_build_wallet_agent")

    # 2. Sentinel ContextCacheConfig stays OFF by default and activates on SENTINEL_CONTEXT_CACHE_ENABLED=1.
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("HUSSH_MODEL_GATEWAY_URL", "http://127.0.0.1:8082")
    monkeypatch.setenv("HUSSH_MODEL_GATEWAY_TOKEN", "test-gateway-token")
    monkeypatch.setenv("HUSHH_ADK_CONTEXT_CACHE_FORCE_TEST", "1")
    monkeypatch.delenv("HUSHH_ADK_CONTEXT_CACHE_DISABLED", raising=False)
    monkeypatch.delenv("SENTINEL_CONTEXT_CACHE_ENABLED", raising=False)

    dummy_root = SimpleNamespace(model="gemini-2.5-flash")
    assert chat_adk_app._adk_context_cache_config(dummy_root) is None

    monkeypatch.setenv("SENTINEL_CONTEXT_CACHE_ENABLED", "1")
    sentinel_cache = chat_adk_app._adk_context_cache_config(dummy_root)
    assert sentinel_cache is not None
    assert sentinel_cache.min_tokens == 2048
    assert sentinel_cache.ttl_seconds == 900
    assert sentinel_cache.cache_intervals == 10

    dossier_cache = chat_adk_app._adk_context_cache_config(dummy_root, ttl_seconds=300)
    assert dossier_cache is not None and dossier_cache.ttl_seconds == 300

    # Kill switch still dominates.
    monkeypatch.setenv("HUSHH_ADK_CONTEXT_CACHE_DISABLED", "1")
    assert chat_adk_app._adk_context_cache_config(dummy_root) is None
    monkeypatch.delenv("HUSHH_ADK_CONTEXT_CACHE_DISABLED", raising=False)

    # 3. build_native_visual_chat_app wires the finance plugins & ConsentSafeEventSummarizer.
    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")
    monkeypatch.setenv("HUSHH_ADK_EVENTS_COMPACTION_FORCE_TEST", "1")
    monkeypatch.delenv("HUSHH_ADK_EVENTS_COMPACTION_DISABLED", raising=False)
    root = LlmAgent(name="one", model="gemini-2.5-flash", instruction="Test root")
    app = chat_adk_app.build_native_visual_chat_app(root, app_name="one")

    plugin_types = [type(p) for p in app.plugins]
    assert plugin_types == [
        SafeSchemaRetryToolPlugin,
        PodMultimodalAttachmentPlugin,
        FinanceSemanticAcceleratorPlugin,
        FinanceLatencyBudgetPlugin,
    ]
    assert app.events_compaction_config is not None
    assert app.events_compaction_config.compaction_interval == 12
    assert app.events_compaction_config.overlap_size == 2
    assert app.events_compaction_config.token_threshold == 48000
    assert app.events_compaction_config.event_retention_size == 8
    assert isinstance(app.events_compaction_config.summarizer, ConsentSafeEventSummarizer)

    # 4. Revoked tagged_bundles + PAN/CVV/Plaid redaction + A2UI receipt + date/currency preservation.
    revoked_bundle = "bundle-revoked-01"
    events = [
        Event(
            author="user",
            invocation_id="inv-revoked",
            timestamp=100.0,
            content=genai_types.Content(
                role="user",
                parts=[genai_types.Part(text="What did Alice share with me?")],
            ),
            actions=EventActions(
                state_delta={
                    f"hussh:consent_invocations:{revoked_bundle}": ["inv-revoked"],
                }
            ),
        ),
        Event(
            author="one",
            invocation_id="inv-revoked",
            timestamp=101.0,
            content=genai_types.Content(
                role="model",
                parts=[genai_types.Part(text="Alice's private restaurant favorite is Nopa.")],
            ),
            actions=EventActions(
                state_delta={
                    f"hussh:consent_access_ended:{revoked_bundle}": "revoked",
                }
            ),
        ),
        Event(
            author="user",
            invocation_id="inv-finance-safe",
            timestamp=102.0,
            content=genai_types.Content(
                role="user",
                parts=[
                    genai_types.Part(
                        text=(
                            "My USD portfolio as_of=2026-12-11 card 4111-2222-3333-4444 "
                            "cvv: 987 token access-production-abc123456789 "
                            "account_number=987654321012"
                        )
                    )
                ],
            ),
        ),
        Event(
            author="one",
            invocation_id="inv-finance-safe",
            timestamp=103.0,
            content=genai_types.Content(
                role="model",
                parts=[
                    genai_types.Part(
                        function_call=genai_types.FunctionCall(
                            name="send_a2ui_json_to_client",
                            args={
                                "surfaceId": "kai-portfolio-1",
                                "components": [{"id": "root", "component": {"SavedPortfolio": {}}}],
                                "root": "root",
                            },
                        )
                    ),
                    genai_types.Part(
                        text="Your USD portfolio observation_date=2026-12-11 is $410,018.75."
                    ),
                ],
            ),
        ),
    ]

    summarizer = ConsentSafeEventSummarizer(max_output_tokens=768)
    compacted = await summarizer.maybe_summarize_events(events=events)
    assert compacted is not None
    assert compacted.actions.compaction is not None
    summary_text = compacted.actions.compaction.compacted_content.parts[0].text
    # Revoked consent content MUST NEVER survive compaction.
    assert "Nopa" not in summary_text
    assert "Alice" not in summary_text
    # PAN, CVV, Plaid token, and 12-digit account number MUST NEVER survive compaction.
    assert "4111" not in summary_text
    assert "987" not in summary_text
    assert "access-production-abc123456789" not in summary_text
    assert "987654321012" not in summary_text
    # A2UI JSON is compacted to a 1-line receipt, and observation_date + USD currency are preserved.
    assert "[A2UI receipt:" in summary_text
    assert "2026-12-11" in summary_text
    assert "USD" in summary_text

    # Negative control: if ALL events belong to revoked bundles, return None (no compaction written).
    only_revoked = await summarizer.maybe_summarize_events(events=events[:2])
    assert only_revoked is None


@pytest.mark.asyncio
async def test_pr3a_finance_domain_toolset_optimizer_brochure_wallet_and_a2ui(monkeypatch):
    """PR-3A: 1-hop FinanceDomainToolset, owner-mismatch fail-closed, Optimizer, Form ADV, Wallet, A2UI."""
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from hushh_mcp.one_adk import finance_domain_toolset as fdt
    from hushh_mcp.one_adk.native_chat_output import _finance_tool_a2ui_surfaces
    from hushh_mcp.one_adk.native_portfolio_context import STATE_IN_POD_PORTFOLIO_MIRROR

    toolset = fdt.FinanceDomainToolset()
    # Exercise the ENVIRONMENT fallback even on an activated local Dev profile.
    monkeypatch.delenv("HUSHH_DEPLOY_ENV", raising=False)
    # Flag OFF in Production (and via instant kill-switch in UAT) -> returns empty tool list.
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.delenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", raising=False)
    assert await toolset.get_tools() == []

    monkeypatch.setenv("ENVIRONMENT", "uat")
    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "false")
    assert await toolset.get_tools() == []

    # Default ON in UAT (or explicit true) -> returns full 1-hop Finance toolset.
    monkeypatch.delenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", raising=False)
    tools = await toolset.get_tools()
    tool_names = {t.name for t in tools}
    assert {
        "get_market_quotes",
        "get_stock_verdict",
        "read_portfolio_snapshot",
        "read_plaid_financial_posture",
        "run_portfolio_optimizer",
        "run_stock_debate",
        "search_verified_advisors",
        "read_advisor_brochure_fees",
        "import_portfolio_artifact",
        "propose_wallet_card_action",
        "get_earnings_summary",
    } <= tool_names

    # Owner mismatch negative control fails closed on every owner-scoped tool.
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("HUSSH_ID", "owner-real")
    bad_ctx = SimpleNamespace(user_id="attacker-uid", state={"hussh:user_id": "attacker-uid"})
    assert (await fdt.run_portfolio_optimizer(bad_ctx))["status"] == "owner_mismatch"
    assert (await fdt.propose_wallet_card_action(bad_ctx, "list"))["status"] == "owner_mismatch"
    assert (await fdt.import_portfolio_artifact(bad_ctx, "art-1"))["status"] == "owner_mismatch"

    # Positive path: Portfolio Optimizer computes radar + losers + 1-tap advisor brief + A2UI card.
    owner_state = {
        "hussh:user_id": "owner-real",
        STATE_IN_POD_PORTFOLIO_MIRROR: {
            "currency": "USD",
            "observation_date": "2026-12-11",
            "is_stale_gt_30d": False,
            "total_value": 100_000.0,
            "cash_value": 5_000.0,
            "holding_count": 3,
            "holdings": [
                {
                    "symbol": "NVDA",
                    "name": "NVIDIA",
                    "market_value": 50_000.0,
                    "unrealized_gain_loss": 12_000.0,
                    "unrealized_gain_loss_pct": 31.5,
                },
                {
                    "symbol": "VOO",
                    "name": "Vanguard S&P 500",
                    "market_value": 30_000.0,
                    "unrealized_gain_loss": 4_000.0,
                    "unrealized_gain_loss_pct": 15.3,
                },
                {
                    "symbol": "JNJ",
                    "name": "Johnson & Johnson",
                    "market_value": 15_000.0,
                    "unrealized_gain_loss": -1_450.0,
                    "unrealized_gain_loss_pct": -8.8,
                },
            ],
        },
        "temp:finance_staged_imports": {
            "art_stmt_01": {
                "added": [{"symbol": "MSFT", "shares": 10}],
                "changed": [{"symbol": "NVDA", "shares": 25}],
                "removed": [],
                "observation_date": "2026-12-12",
                "currency": "USD",
            }
        },
    }
    confirmations: list[dict[str, object]] = []
    owner_ctx = SimpleNamespace(
        user_id="owner-real",
        state=owner_state,
        tool_confirmation=None,
        request_confirmation=lambda *, hint, payload: confirmations.append(
            {"hint": hint, "payload": payload}
        ),
    )

    opt = await fdt.run_portfolio_optimizer(owner_ctx, risk_profile="balanced")
    assert opt["status"] == "ok"
    assert opt["currency"] == "USD"
    assert opt["observation_date"] == "2026-12-11"
    assert opt["losers"][0]["symbol"] == "JNJ"
    assert "JNJ" in opt["advisor_brief"]["prompt"]
    opt_surfaces = _finance_tool_a2ui_surfaces("run_portfolio_optimizer", opt, "ok")
    assert len(opt_surfaces) == 1
    assert (
        opt_surfaces[0]["createSurface"]["components"][0]["component"]
        == "PortfolioOptimizerSurface"
    )

    # Public research can prepare a preview. Only the confirmed workflow runs a debate.
    monkeypatch.setattr(
        fdt,
        "get_cached_stock_verdict",
        AsyncMock(
            return_value={
                "status": "ok",
                "ticker": "NVDA",
                "quote": {
                    "name": "NVIDIA Corporation",
                    "price": 127.95,
                    "pe_ratio": 42.5,
                    "market_cap": 3_150_000_000_000.0,
                    "source": "fixture",
                    "change_percent_today": 1.9,
                    "as_of": "2026-12-11T20:55:24Z",
                },
                "screening": {
                    "is_investable": True,
                    "is_avoid": False,
                    "tier": "KING",
                    "recommendation_bias": "BUY",
                    "investment_thesis": "Leading AI silicon moat.",
                    "sector_peers": ["AMD", "AVGO"],
                },
            }
        ),
    )
    monkeypatch.setattr(
        fdt,
        "fetch_shared_sec_facts",
        AsyncMock(
            return_value={
                "ticker": "NVDA",
                "source": "SEC EDGAR",
                "filing_date": "2026-02-26",
                "latest_10k": {
                    "revenue": 130_497_000_000,
                    "net_income": 72_880_000_000,
                    "free_cash_flow": 60_850_000_000,
                },
            }
        ),
    )
    monkeypatch.setattr(
        fdt,
        "fetch_shared_news",
        AsyncMock(
            return_value=[
                {
                    "title": "NVIDIA expands data-center platform partnerships",
                    "source": "Reuters",
                    "published_at": "2026-12-11T16:00:00Z",
                }
            ]
        ),
    )
    monkeypatch.setattr(
        fdt,
        "fetch_shared_peer_quotes",
        AsyncMock(
            return_value={
                "AMD": {"ticker": "AMD", "price": 141.2, "pe_ratio": 36.1},
                "AVGO": {"ticker": "AVGO", "price": 182.4, "pe_ratio": 34.8},
            }
        ),
    )
    monkeypatch.setattr(
        fdt,
        "enrich_quote_with_shared_company_facts",
        AsyncMock(side_effect=lambda _sym, q: dict(q) if isinstance(q, dict) else None),
    )
    from google.adk.agents import BaseAgent
    from google.adk.events import Event, EventActions
    from google.genai import types as genai_types

    from hushh_mcp.agents.finance.stock_committee_adk import (
        TEMP_KEY_DECISION_CARD,
        TEMP_KEY_FUNDAMENTAL,
        TEMP_KEY_SENTIMENT,
        TEMP_KEY_VALUATION,
    )

    class _ScriptedSpecialist(BaseAgent):
        state_key: str
        payload: dict

        async def _run_async_impl(self, ctx):
            ctx.session.state[self.state_key] = dict(self.payload)
            yield Event(
                author=self.name,
                invocation_id=ctx.invocation_id,
                content=genai_types.Content(role="model", parts=[genai_types.Part(text="ok")]),
                actions=EventActions(state_delta={self.state_key: dict(self.payload)}),
            )

    owner_ctx.state["temp:kai_committee_subagents"] = {
        "stage1": [
            _ScriptedSpecialist(
                name="kai_fundamental_analyst",
                state_key=TEMP_KEY_FUNDAMENTAL,
                payload={
                    "recommendation": "buy",
                    "confidence": 0.84,
                    "summary": "High gross margins and strong cash flow growth.",
                },
            ),
            _ScriptedSpecialist(
                name="kai_sentiment_analyst",
                state_key=TEMP_KEY_SENTIMENT,
                payload={
                    "recommendation": "bullish",
                    "confidence": 0.78,
                    "summary": "Constructive AI data-center demand momentum.",
                },
            ),
            _ScriptedSpecialist(
                name="kai_valuation_analyst",
                state_key=TEMP_KEY_VALUATION,
                payload={
                    "recommendation": "undervalued",
                    "confidence": 0.76,
                    "valuation_verdict": "undervalued",
                    "summary": "Forward earnings growth supports current multiple.",
                },
            ),
        ],
        "synthesis": _ScriptedSpecialist(
            name="kai_synthesis_agent",
            state_key=TEMP_KEY_DECISION_CARD,
            payload={
                "thesis": "Buy NVDA on durable data-center fundamentals and unanimous specialist conviction.",
                "action_plan": ["Scale in gradually on pullbacks."],
            },
        ),
    }
    debate = await fdt.run_stock_debate(owner_ctx, ticker="NVDA", depth="standard")
    assert debate["status"] == "ok"
    assert debate["decision"] == "BUY"
    assert debate["short_circuited_round2"] is True
    assert debate["artifact_id"].startswith("kai_committee_nvda_")
    assert debate["artifact_version"] == 0
    debate_surfaces = _finance_tool_a2ui_surfaces("run_stock_debate", debate, "ok")
    assert len(debate_surfaces) == 1
    assert (
        debate_surfaces[0]["createSurface"]["components"][0]["component"] == "FinanceStockDecision"
    )

    # Form ADV Part 2A brochure reader marks untrusted_data=True and keeps absent min as None (never 0).
    monkeypatch.setattr(
        fdt,
        "_search_verified_advisors",
        AsyncMock(
            return_value={
                "status": "ok",
                "advisors": [
                    {
                        "id": "adv-1",
                        "crdNumber": "123456",
                        "displayName": "Elena Vance, CFA",
                        "servicesOffered": ["Portfolio Management", "Tax Planning"],
                        "feeStructure": ["AUM percentage"],
                        "minEngagementAmount": 0,
                        "secIapdUrl": "https://adviserinfo.sec.gov/firm/summary/123456",
                    }
                ],
            }
        ),
    )
    adv = await fdt.read_advisor_brochure_fees(owner_ctx, advisor_id="123456")
    assert adv["status"] == "ok"
    assert adv["untrusted_data"] is True
    assert adv["min_engagement_amount"] is None

    # Statement artifact commit requires native ADK ToolConfirmation (fail-closed until confirmed).
    staged = await fdt.import_portfolio_artifact(owner_ctx, "art_stmt_01", commit=False)
    assert staged["status"] == "staged" and staged["committed"] is False
    unconfirmed = await fdt.import_portfolio_artifact(owner_ctx, "art_stmt_01", commit=True)
    assert unconfirmed["status"] == "confirmation_required" and unconfirmed["committed"] is False
    assert len(confirmations) == 1

    # Wallet directive rejects PAN pasted in card_ref and requires ToolConfirmation on reveal.
    rejected_pan = await fdt.propose_wallet_card_action(
        owner_ctx, "reveal", card_ref="4111-2222-3333-4444"
    )
    assert rejected_pan["status"] == "rejected_sensitive_input"
    wallet_reveal = await fdt.propose_wallet_card_action(owner_ctx, "reveal", card_ref="visa-chase")
    assert wallet_reveal["status"] == "confirmation_required"
    assert wallet_reveal["directive"]["zero_llm_secrets"] is True
    wallet_list = await fdt.propose_wallet_card_action(owner_ctx, "list")
    assert wallet_list["status"] == "directive_ready"
    assert wallet_list["action_id"] == "wallet.list"


@pytest.mark.asyncio
async def test_ephemeral_browser_portfolio_mirror_bridges_to_optimizer_with_owner_isolation(
    monkeypatch,
):
    """Browser read_portfolio_context payloads hydrate run_portfolio_optimizer safely per owner+thread."""
    from types import SimpleNamespace

    from hushh_mcp.one_adk import finance_domain_toolset as fdt
    from hushh_mcp.one_adk.native_chat_output import _finance_tool_a2ui_surfaces
    from hushh_mcp.one_adk.native_portfolio_context import (
        STATE_PORTFOLIO_THREAD_ID,
        cache_ephemeral_portfolio_mirror,
    )
    from hushh_mcp.one_adk.portfolio_context_contract import STATE_PORTFOLIO_CONTEXT_ENABLED

    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")
    monkeypatch.setenv("HUSSH_POD_MODE", "0")

    # Before any portfolio read, device-bridge-enabled turn requests read_portfolio_context instead of failing.
    cold_ctx = SimpleNamespace(
        user_id="owner-uat-1",
        state={
            "hussh:user_id": "owner-uat-1",
            STATE_PORTFOLIO_THREAD_ID: "thread-cold-1",
            STATE_PORTFOLIO_CONTEXT_ENABLED: 2,
        },
    )
    cold = await fdt.run_portfolio_optimizer(cold_ctx)
    assert cold["status"] == "needs_portfolio_context"
    assert cold["next_tool"] == "read_portfolio_context"

    # Once browser read_portfolio_context returns the _Available payload, optimizer computes real losers & A2UI card.
    browser_payload = {
        "status": "ok",
        "source": "statement",
        "selection": "active",
        "date_kind": "statement_end",
        "as_of": "2026-11-30",
        "statement_date": "2026-11-30",
        "currency": "USD",
        "total_value": 410018.75,
        "cash_value": 18450.25,
        "holdings": {
            "total_count": 2,
            "matched_count": 2,
            "positions": [
                {
                    "ticker": "VOO",
                    "name": "Vanguard S&P 500 ETF",
                    "currency": "USD",
                    "market_value": 72052.50,
                    "cost_basis": 58317.50,
                    "unrealized_gain": 13735.0,
                },
                {
                    "ticker": "JNJ",
                    "name": "Johnson & Johnson",
                    "currency": "USD",
                    "market_value": 18100.0,
                    "cost_basis": 19552.0,
                    "unrealized_gain": -1452.0,
                },
            ],
        },
    }
    cache_ephemeral_portfolio_mirror("owner-uat-1", "thread-warm-1", browser_payload)

    warm_ctx = SimpleNamespace(
        user_id="owner-uat-1",
        state={
            "hussh:user_id": "owner-uat-1",
            STATE_PORTFOLIO_THREAD_ID: "thread-warm-1",
            STATE_PORTFOLIO_CONTEXT_ENABLED: 2,
        },
    )
    opt = await fdt.run_portfolio_optimizer(warm_ctx, risk_profile="growth")
    assert opt["status"] == "ok"
    assert opt["currency"] == "USD"
    assert opt["observation_date"] == "2026-11-30"
    assert len(opt["losers"]) == 1
    assert opt["losers"][0]["symbol"] == "JNJ"
    assert opt["losers"][0]["unrealized_gain_loss"] == -1452.0
    assert opt["losers"][0]["unrealized_gain_loss_pct"] == pytest.approx(-7.43, abs=0.05)

    surfaces = _finance_tool_a2ui_surfaces("run_portfolio_optimizer", opt, "ok")
    assert any("PortfolioOptimizerSurface" in str(s) for s in surfaces)

    # Owner isolation: a different user on the exact same thread ID cannot read owner-uat-1's mirror.
    other_ctx = SimpleNamespace(
        user_id="other-user",
        state={
            "hussh:user_id": "other-user",
            STATE_PORTFOLIO_THREAD_ID: "thread-warm-1",
        },
    )
    other_res = await fdt.run_portfolio_optimizer(other_ctx)
    assert other_res["status"] == "no_portfolio"


@pytest.mark.asyncio
async def test_live_uat_fixes_thinking_coercion_ha1_owner_and_real_sparkline(monkeypatch):
    """Verify the 3 live UAT fixes: MINIMAL->LOW coercion, ha1_ pod handle auth, real price points."""
    from types import SimpleNamespace

    from google.genai import types as genai_types

    from hushh_mcp.one_adk import finance_domain_toolset as fdt
    from hushh_mcp.one_adk.finance_accelerator_plugin import (
        FinanceSemanticAcceleratorPlugin,
        _TurnPrefetchState,
    )
    from hushh_mcp.one_adk.morphy_a2ui import build_stock_preview_surface
    from hushh_mcp.one_adk.native_chat_output import _finance_tool_a2ui_surfaces
    from hushh_mcp.one_adk.semantic_prerouter import FinancePreRouteDecision

    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")

    # 1. MINIMAL thinking level is coerced to LOW for gemini-4-hydrogen (never rejected by Vertex).
    plugin = FinanceSemanticAcceleratorPlugin()
    plugin._turns["inv-h4"] = _TurnPrefetchState(
        owner_id="uid-1",
        decision=FinancePreRouteDecision(
            route_id="finance.market_quote",
            matched_routes=("finance.market_quote",),
            score=0.95,
            threshold=0.78,
            thinking_level="MINIMAL",
            layer3_slice="",
            prefetch_targets=(),
            extracted_tickers=("NVDA", "AAPL"),
            elapsed_ms=0.2,
            fallback_reason=None,
        ),
    )
    llm_req = SimpleNamespace(
        model="gemini-4-hydrogen",
        config=SimpleNamespace(thinking_config=None),
    )
    await plugin.before_model_callback(
        callback_context=SimpleNamespace(invocation_id="inv-h4"),
        llm_request=llm_req,
    )
    assert llm_req.config.thinking_config is not None
    assert llm_req.config.thinking_config.thinking_level == genai_types.ThinkingLevel.LOW

    # 2. Live warm-pool pod HUSSH_ID=ha1_... does not falsely trigger owner_mismatch for Firebase UID.
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("HUSSH_ID", "ha1_v7iao5teqy7yc4xwbjzz74qeo2z3iw6k")
    live_ctx = SimpleNamespace(
        user_id="firebase-uid-neelesh",
        state={
            "hussh:user_id": "firebase-uid-neelesh",
            "temp:one_authenticated_pod_owner": "firebase-uid-neelesh",
        },
    )
    resolved_uid, err = fdt._resolve_owner_authority(live_ctx)
    assert resolved_uid == "firebase-uid-neelesh" and err is None

    # Mismatched attacker UID still fails closed against authenticated pod owner.
    bad_ctx = SimpleNamespace(
        user_id="attacker-uid",
        state={
            "hussh:user_id": "attacker-uid",
            "temp:one_authenticated_pod_owner": "firebase-uid-neelesh",
        },
    )
    resolved_bad, bad_err = fdt._resolve_owner_authority(bad_ctx)
    assert resolved_bad is None and bad_err == "pod_owner_mismatch"

    # 3. Single-ticker quote A2UI card emits real Prior close -> Latest points (never hardcoded $100).
    surfaces = _finance_tool_a2ui_surfaces(
        "get_market_quotes",
        {
            "status": "ok",
            "quotes": [
                {
                    "ticker": "NVDA",
                    "name": "NVIDIA Corporation",
                    "price": 127.95,
                    "change_percent_today": 1.90,
                    "as_of": "2026-12-11T20:55:00Z",
                }
            ],
        },
        "ok",
    )
    assert len(surfaces) == 1
    dm_points = surfaces[0]["createSurface"]["dataModel"]["stock"]["points"]
    assert dm_points == [
        {"label": "Prior close", "value": 125.56},
        {"label": "Latest", "value": 127.95},
    ]

    # Without real price points, stock_chart is omitted instead of rendering fake $100 points.
    no_price_surface = build_stock_preview_surface(ticker="NVDA")
    comp_ids = {c["id"] for c in no_price_surface["createSurface"]["components"]}
    assert "stock_chart" not in comp_ids
    assert no_price_surface["createSurface"]["dataModel"]["stock"]["points"] == []


@pytest.mark.asyncio
async def test_uat_live_fixes_portfolio_routing_advisor_table_and_wallet_directive(monkeypatch):
    """Regression suite for UAT #2872 live QA fixes (Q3/Q4 portfolio, Q6 advisors, Q8 wallet)."""
    from types import SimpleNamespace

    from hushh_mcp.one_adk import finance_domain_toolset as fdt
    from hushh_mcp.one_adk.finance_accelerator_plugin import STATE_FINANCE_ROUTE_ID
    from hushh_mcp.one_adk.native_chat_output import (
        _client_directive_frames,
        _finance_tool_a2ui_surfaces,
        project_durable_post_tool_a2ui_surfaces,
    )
    from hushh_mcp.one_adk.native_portfolio_context import (
        STATE_PORTFOLIO_THREAD_ID,
        _maybe_stage_optimizer_surface,
        cache_ephemeral_portfolio_mirror,
        get_ephemeral_portfolio_mirror,
    )
    from hushh_mcp.one_adk.portfolio_context_contract import STATE_PORTFOLIO_CONTEXT_ENABLED

    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")
    monkeypatch.setenv("HUSSH_POD_MODE", "0")

    # 1. Cold and warm device-bridge turns expose identical byte-stable Finance tool declarations
    # so Vertex prompt prefix caching stays hot across Turn 1 -> Turn 2+. Cold snapshot/optimizer
    # calls return fail-safe `needs_portfolio_context` inside tool execution per Principle 9.
    toolset = fdt.FinanceDomainToolset()
    cold_ro = SimpleNamespace(
        state={
            "hussh:user_id": "owner-q3-test",
            STATE_PORTFOLIO_THREAD_ID: "thread-q3-cold",
            STATE_PORTFOLIO_CONTEXT_ENABLED: 2,
        }
    )
    cold_names = [t.name for t in await toolset.get_tools(cold_ro)]
    assert "read_portfolio_snapshot" in cold_names
    assert "run_portfolio_optimizer" in cold_names
    assert "read_plaid_financial_posture" in cold_names
    assert "get_market_quotes" in cold_names

    # Partial in-pod financial mirror (e.g. financial.derived_v1 WITHOUT portfolio_snapshot)
    # MUST NOT swallow event: portfolio_context; it must fall back cleanly to the browser vault.
    from google.genai import types as genai_types

    from hushh_mcp.one_adk.native_portfolio_context import NativePortfolioContext

    partial_mirror = {
        "source": "pod_pkm_store",
        "owner_id": "owner-q3-test",
        "financial.derived_v1": {"accounts": []},
    }
    partial_ctx = NativePortfolioContext(
        "owner-q3-test",
        "thread-q3-cold",
        "run-partial-1",
        b"binding",
        prefetched_mirror=partial_mirror,
    )
    fake_call_event = SimpleNamespace(
        author="one",
        partial=False,
        get_function_calls=lambda: [
            genai_types.FunctionCall(
                id="call-partial-1",
                name="read_portfolio_context",
                args={"section": "holdings", "source": "active", "detail": "expanded"},
            )
        ],
    )
    offered = partial_ctx.offer(fake_call_event)
    assert offered is not None and offered.startswith(b"event: portfolio_context\n")
    partial_ctx.finish()

    # Once browser holdings hydrate RAM mirror (and even after a performance-only merge),
    # holdings stay intact and both snapshot + optimizer reappear immediately.
    holdings_payload = {
        "status": "ok",
        "currency": "USD",
        "as_of": "2026-11-30",
        "total_value": 410018.75,
        "cash_value": 18450.25,
        "holdings": {
            "positions": [
                {
                    "ticker": "VOO",
                    "name": "Vanguard S&P 500 ETF",
                    "currency": "USD",
                    "market_value": 72052.50,
                    "cost_basis": 58317.50,
                    "unrealized_gain": 13735.0,
                },
                {
                    "ticker": "JNJ",
                    "name": "Johnson & Johnson",
                    "currency": "USD",
                    "market_value": 18148.0,
                    "cost_basis": 19600.0,
                    "unrealized_gain": -1452.0,
                },
            ],
            "total_count": 2,
            "matched_count": 2,
        },
    }
    cache_ephemeral_portfolio_mirror("owner-q3-test", "thread-q3-cold", holdings_payload)
    cache_ephemeral_portfolio_mirror(
        "owner-q3-test",
        "thread-q3-cold",
        {"status": "ok", "performance": {"value": 410018.75, "unrealized_gain": 87150.0}},
    )
    merged = get_ephemeral_portfolio_mirror("owner-q3-test", "thread-q3-cold")
    assert merged is not None and "holdings" in merged and "performance" in merged
    warm_names = [t.name for t in await toolset.get_tools(cold_ro)]
    assert warm_names == cold_names

    # Cold portfolio_optimize route stages one-shot PortfolioOptimizerSurface for live SSE only.
    opt_ctx = SimpleNamespace(state={STATE_FINANCE_ROUTE_ID: "finance.portfolio_optimize"})
    call_id = _maybe_stage_optimizer_surface(opt_ctx, merged, "call-opt-q4")
    assert call_id == "call-opt-q4"
    # Durable history remains strictly PII-free (SavedPortfolio only, never raw optimizer payload).
    durable_surfaces = project_durable_post_tool_a2ui_surfaces(
        "read_portfolio_context",
        {
            "status": "read_complete",
            "section": "holdings",
            "optimizer_surface_call_id": call_id,
        },
    )
    assert durable_surfaces[0]["createSurface"]["dataModel"]["surfaceKind"] == "finance_portfolio"
    # Live SSE consumes the staged PortfolioOptimizerSurface with real JNJ loser.
    live_surfaces = _finance_tool_a2ui_surfaces(
        "read_portfolio_context",
        {
            "status": "read_complete",
            "section": "holdings",
            "optimizer_surface_call_id": call_id,
        },
        "read_complete",
    )
    assert (
        live_surfaces[0]["createSurface"]["components"][0]["component"]
        == "PortfolioOptimizerSurface"
    )
    assert any(
        row["symbol"] == "JNJ" for row in live_surfaces[0]["createSurface"]["dataModel"]["losers"]
    )

    # 2. Verified advisor search projects DataTable card with exact names & Form ADV fee honesty.
    adv_surfaces = _finance_tool_a2ui_surfaces(
        "search_verified_advisors",
        {
            "status": "ok",
            "count": 2,
            "advisors": [
                {
                    "name": "Elena Vance, CFA",
                    "firm": "Vance Fiduciary Partners",
                    "crd": "847934",
                    "specialties": ["Portfolio Management"],
                    "fee_structure": "Disclosed in advisor plan prior to engagement",
                },
                {
                    "name": "Marcus Sterling, CFP",
                    "firm": "Sterling Wealth",
                    "crd": "873059",
                    "specialties": ["Tax Planning"],
                    "fee_structure": "$0",
                },
            ],
        },
        "ok",
    )
    assert adv_surfaces[0]["createSurface"]["dataModel"]["surfaceKind"] == "verified_advisors"
    table_comp = next(
        c for c in adv_surfaces[0]["createSurface"]["components"] if c["component"] == "DataTable"
    )
    assert table_comp["rows"][0][0] == "Elena Vance, CFA"
    assert table_comp["rows"][0][2] == "CRD 847934"
    # Never fabricate "$0" as a fee disclosure, and keep table cell compact to avoid scrollbars.
    assert table_comp["rows"][1][3] == "Form ADV"

    # 3. propose_wallet_card_action("list") emits canonical client_directive SSE frame for wallet.list.
    wallet_state: dict[str, object] = {"hussh:user_id": "owner-q8-test"}
    wallet_ctx = SimpleNamespace(user_id="owner-q8-test", state=wallet_state)
    wallet_res = await fdt.propose_wallet_card_action(wallet_ctx, "list")
    assert wallet_res["status"] == "directive_ready"
    fake_event = SimpleNamespace(
        id="evt-wallet-q8",
        partial=False,
        actions=SimpleNamespace(state_delta=wallet_state),
        content=None,
    )
    frames = _client_directive_frames(fake_event)
    assert len(frames) == 1
    assert "event: client_directive" in frames[0]
    assert '"actionId":"wallet.list"' in frames[0]

    # 4. Browser readPortfolioContext payloads carrying unrealized_gain_pct on holdings
    # and holdings_market_value/cash_value/receivables_value on performance pass strict validation.
    import json

    from hushh_mcp.one_adk.portfolio_context_contract import validate_portfolio_context_result

    js_holdings = json.loads(
        json.dumps(
            {
                "status": "ok",
                "source": "statement",
                "selection": "active",
                "as_of": "2026-11-30",
                "date_kind": "statement_end",
                "stale_days": 14,
                "is_stale": False,
                "is_synthetic_test": False,
                "currency": "USD",
                "holdings": {
                    "positions": [
                        {
                            "ticker": "JNJ",
                            "name": "JOHNSON & JOHNSON",
                            "currency": "USD",
                            "market_value": 18148,
                            "quantity": 120,
                            "unit_price": 151.23,
                            "cost_basis": 19600,
                            "unrealized_gain": -1452,
                            "unrealized_gain_pct": -7.41,
                        }
                    ],
                    "total_count": 1,
                    "matched_count": 1,
                    "investment_rows": 1,
                    "unique_tickers": 1,
                },
            }
        )
    )
    validated_h = validate_portfolio_context_result(
        {"section": "holdings", "source": "active", "detail": "expanded"}, js_holdings
    )
    assert validated_h["holdings"]["positions"][0]["unrealized_gain_pct"] == -7.41

    js_perf = json.loads(
        json.dumps(
            {
                "status": "ok",
                "source": "statement",
                "selection": "active",
                "as_of": "2026-11-30",
                "date_kind": "statement_end",
                "stale_days": 14,
                "is_stale": False,
                "is_synthetic_test": False,
                "currency": "USD",
                "performance": {
                    "value": 410018.75,
                    "holdings_market_value": 391568.5,
                    "cash_value": 18450.25,
                    "receivables_value": 0,
                    "unrealized_gain": 87149.75,
                    "unrealized_percent": 28.63,
                    "covered": 12,
                    "eligible": 12,
                    "history_available": False,
                },
            }
        )
    )
    validated_p = validate_portfolio_context_result(
        {"section": "performance", "source": "active", "detail": "expanded"}, js_perf
    )
    assert validated_p["performance"]["holdings_market_value"] == 391568.5
    assert validated_p["performance"]["cash_value"] == 18450.25


@pytest.mark.asyncio
async def test_wave1_market_refresh_policy_delta_quotes_and_logo_proxy(monkeypatch):
    """Wave 1 (#10829/#10926): Exchange-aware session TTLs, per-symbol quote delta caching, and Hub logo proxy."""
    import time

    import httpx

    from api.routes import market_quotes as mq
    from hushh_mcp.services.market_insights_cache import market_insights_cache
    from hushh_mcp.services.market_refresh_policy import (
        CACHED_NON_PRICE_MARKET_OPERATIONS,
        get_market_provider_tier_policy,
        infer_symbol_exchange,
        provider_company_facts_ttl_seconds,
        provider_logo_ttl_seconds,
    )

    # 1. Exchange inference & declarative provider tier policy (positive + negative controls).
    assert infer_symbol_exchange("INDIGO.NS") == "IN"
    assert infer_symbol_exchange("RELIANCE.BO") == "IN"
    assert infer_symbol_exchange("^NSEI") == "IN"
    assert infer_symbol_exchange("VOD.L") == "UK"
    assert infer_symbol_exchange("BTC-USD") == "24X7"
    assert infer_symbol_exchange("AAPL") == "US"
    assert CACHED_NON_PRICE_MARKET_OPERATIONS == frozenset({"news", "ratios", "price_targets"})
    assert provider_company_facts_ttl_seconds() == 86400
    assert provider_logo_ttl_seconds() == 86400

    monkeypatch.setenv("KAI_MARKET_PROVIDER_TIER", "standard")
    std_policy = get_market_provider_tier_policy()
    monkeypatch.setenv("KAI_MARKET_PROVIDER_TIER", "institutional")
    inst_policy = get_market_provider_tier_policy()
    monkeypatch.setenv("KAI_MARKET_PROVIDER_TIER", "standard")
    assert std_policy.live_quote_open_ttl_seconds == 15
    assert inst_policy.live_quote_open_ttl_seconds < std_policy.live_quote_open_ttl_seconds

    # 2. Per-symbol delta caching: 2 pre-seeded symbols + 1 missing symbol fetches ONLY the 1 missing symbol.
    now_ts = time.time()
    market_insights_cache.seed_entry(
        mq.symbol_quote_cache_key("AAPL"),
        {"symbol": "AAPL", "price": 231.5, "change_percent": 1.2, "source": "Finnhub"},
        now_ts,
    )
    market_insights_cache.seed_entry(
        mq.symbol_quote_cache_key("MSFT"),
        {"symbol": "MSFT", "price": 448.0, "change_percent": 0.6, "source": "Finnhub"},
        now_ts,
    )
    monkeypatch.setattr(mq, "_is_symbol_entry_fresh", lambda *_a, **_kw: True)
    fetched_batches: list[list[str]] = []

    async def _fake_fetch_batch(symbols, _aud, _tok):
        fetched_batches.append(list(symbols))
        return {
            sym: {"symbol": sym, "price": 139.25, "change_percent": 2.4, "source": "Finnhub"}
            for sym in symbols
        }

    monkeypatch.setattr(mq, "fetch_market_data_batch", _fake_fetch_batch)
    delta_payload = await mq._load_delta_backed_quotes(["AAPL", "MSFT", "NVDA"], fresh_ttl=15)
    assert fetched_batches == [["NVDA"]]
    assert set(delta_payload["quotes"].keys()) == {"AAPL", "MSFT", "NVDA"}
    assert delta_payload["quotes"]["NVDA"]["price"] == 139.25

    # 3. First-party Hub logo proxy (/api/market/logo/{symbol}) caches 24h PNGs without leaking client IP.
    png_bytes = b"\x89PNG\r\n\x1a\n" + (b"\x00" * 120)
    upstream_calls: list[str] = []

    class _FakeLogoClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_exc):
            return False

        async def get(self, url: str):
            upstream_calls.append(url)
            return httpx.Response(
                200,
                content=png_bytes,
                headers={"content-type": "image/png"},
            )

    monkeypatch.setattr(mq, "market_http_client", lambda *_a, **_kw: _FakeLogoClient())
    resp1 = await mq.public_market_logo("BRK.B.png")
    resp2 = await mq.public_market_logo("BRK-B")
    assert resp1.status_code == 200
    assert resp2.status_code == 200
    assert resp1.body == png_bytes
    assert len(upstream_calls) == 1
    assert "BRK-B.png" in upstream_calls[0]


def test_wave1_symbol_scoped_404_cooldown_and_retry_after_parsing():
    """Wave 1 (#10829): A single symbol's 404 never blacklists Finnhub/FMP globally, while 429 honors Retry-After."""
    import httpx

    from hushh_mcp.operons.finance import fetchers

    with fetchers._PROVIDER_COOLDOWNS_LOCK:
        fetchers._PROVIDER_COOLDOWNS.clear()

    # Negative control: 404 on an unknown ticker scopes cooldown to pmp:not_found:BADTICKER, NOT pmp:global.
    fetchers._mark_provider_cooldown("pmp:global", 404, symbol="BADTICKER")
    assert not fetchers._provider_in_cooldown("pmp:global")
    assert fetchers._provider_in_cooldown("pmp:not_found:BADTICKER")

    # Positive control: 429 with Retry-After header sets global provider cooldown using server retry window.
    resp_429 = httpx.Response(429, headers={"Retry-After": "47"})
    assert fetchers._parse_retry_after_seconds(resp_429) == 47
    fetchers._mark_provider_cooldown("finnhub:global", 429, response=resp_429, symbol="AAPL")
    assert fetchers._provider_in_cooldown("finnhub:global")

    with fetchers._PROVIDER_COOLDOWNS_LOCK:
        fetchers._PROVIDER_COOLDOWNS.clear()


@pytest.mark.asyncio
async def test_wave1_accelerator_prefetch_openai_safety_brochure_fees_and_compaction_scrub(
    monkeypatch,
):
    """Wave 1 (#10829/#10926): Prefetch consumption, non-Gemini ThinkingConfig safety, fee coercion, and compaction scrub."""
    from types import SimpleNamespace

    from google.adk.events.event import Event
    from google.adk.events.event_actions import EventActions
    from google.genai import types as genai_types

    from hushh_mcp.one_adk.consent_safe_summarizer import scrub_events_for_compaction
    from hushh_mcp.one_adk.finance_accelerator_plugin import (
        FinanceSemanticAcceleratorPlugin,
        consume_active_finance_prefetch,
    )
    from hushh_mcp.one_adk.finance_domain_toolset import _coerce_string_list
    from hushh_mcp.one_adk.semantic_prerouter import FinancePreRouteDecision

    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")

    # 1. _coerce_string_list splits comma/semicolon strings into phrases instead of single characters.
    assert _coerce_string_list("1.00% AUM up to $2M, $250/hr planning", limit=8) == [
        "1.00% AUM up to $2M",
        "$250/hr planning",
    ]

    # 2. FinanceSemanticAcceleratorPlugin deduplicates shared Pod PKM prefetch, delivers quotes to tools,
    # and skips Gemini ThinkingConfig cleanly on non-Gemini / BYOK OpenAI models (negative control).
    pkm_calls = 0

    async def _fake_quote_prefetch(_owner_id: str, _dec: FinancePreRouteDecision):
        # Verify deadlock guard: calling consume_active_finance_prefetch inside prefetch returns None immediately.
        assert await consume_active_finance_prefetch("public_quotes") is None
        return {"NVDA": {"symbol": "NVDA", "price": 141.75}}

    async def _fake_pkm_prefetch(_owner_id: str, _dec: FinancePreRouteDecision):
        nonlocal pkm_calls
        pkm_calls += 1
        return {"portfolio_snapshot": {"total_value": 100_000}}

    class _StaticRouter:
        async def classify(self, _query: str, *, allow_phase4_flywheel: bool = False):
            return FinancePreRouteDecision(
                route_id="finance.market_quote",
                matched_routes=("finance.market_quote",),
                score=0.94,
                threshold=0.78,
                thinking_level="LOW",
                layer3_slice="market_quote",
                prefetch_targets=("public_quotes", "pod_pkm_portfolio"),
                extracted_tickers=("NVDA",),
                elapsed_ms=1.2,
            )

    plugin = FinanceSemanticAcceleratorPlugin(
        router=_StaticRouter(),  # type: ignore[arg-type]
        prefetchers={
            "public_quotes": _fake_quote_prefetch,
            "pod_pkm_portfolio": _fake_pkm_prefetch,
        },
    )
    inv_ctx = SimpleNamespace(
        invocation_id="inv-wave1-test",
        user_id="owner-wave1",
        user_content=genai_types.Content(
            role="user", parts=[genai_types.Part.from_text(text="NVDA live quote")]
        ),
        session=SimpleNamespace(user_id="owner-wave1", state={"hussh:user_id": "owner-wave1"}),
    )
    await plugin.before_run_callback(invocation_context=inv_ctx)

    # Negative control: BYOK/Managed OpenAI model must NOT receive Gemini ThinkingConfig.
    openai_req = SimpleNamespace(model="gpt-4o", config=genai_types.GenerateContentConfig())
    await plugin.before_model_callback(
        callback_context=SimpleNamespace(invocation_id="inv-wave1-test"),
        llm_request=openai_req,
    )
    assert openai_req.config.thinking_config is None

    # Positive control: supported Gemini 4 model DOES receive ThinkingConfig, and tool consumes prefetched quote.
    gemini_req = SimpleNamespace(
        model="gemini-4-hydrogen", config=genai_types.GenerateContentConfig()
    )
    await plugin.before_model_callback(
        callback_context=SimpleNamespace(invocation_id="inv-wave1-test"),
        llm_request=gemini_req,
    )
    assert gemini_req.config.thinking_config is not None
    prefetched = await consume_active_finance_prefetch("public_quotes")
    assert prefetched == {"NVDA": {"symbol": "NVDA", "price": 141.75}}
    assert pkm_calls == 1
    await plugin.after_run_callback(invocation_context=inv_ctx)

    # 3. ConsentSafeEventSummarizer drops private Pod finance tool invocations while keeping public market turns.
    private_inv_event = Event(
        invocation_id="inv-private-pod-1",
        author="one",
        content=genai_types.Content(
            role="model",
            parts=[
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="fc-priv-1",
                        name="read_portfolio_snapshot",
                        args={},
                    )
                )
            ],
        ),
        actions=EventActions(),
    )
    private_follow_text = Event(
        invocation_id="inv-private-pod-1",
        author="one",
        content=genai_types.Content(
            role="model",
            parts=[genai_types.Part.from_text(text="Secret portfolio net worth $910,356.12")],
        ),
    )
    public_market_event = Event(
        invocation_id="inv-public-mkt-2",
        author="one",
        content=genai_types.Content(
            role="model",
            parts=[genai_types.Part.from_text(text="NVDA closed at $141.75 USD as_of=2026-12-14.")],
        ),
    )
    lines, obs_dates, currencies = scrub_events_for_compaction(
        [private_inv_event, private_follow_text, public_market_event]
    )
    assert len(lines) == 1
    assert "910,356.12" not in lines[0]
    assert "NVDA closed at $141.75 USD" in lines[0]
    assert "2026-12-14" in obs_dates
    assert "USD" in currencies
