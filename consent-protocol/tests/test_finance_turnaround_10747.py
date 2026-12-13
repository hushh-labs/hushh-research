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

import hushh_mcp.operons.kai.fetchers as fetchers
from api.routes.kai import stream as kai_stream
from hushh_mcp.agents.kai import tools as kai_tools
from hushh_mcp.agents.kai.debate_engine import DebateEngine
from hushh_mcp.agents.kai.fundamental_agent import FundamentalInsight
from hushh_mcp.agents.kai.sentiment_agent import SentimentInsight
from hushh_mcp.agents.kai.valuation_agent import ValuationInsight
from hushh_mcp.agents.portfolio_import.agent import (
    EnhancedHolding,
    EnhancedPortfolio,
    PortfolioImportAgent,
)
from hushh_mcp.constants import ConsentScope
from hushh_mcp.hushh_adk.context import HushhContext
from hushh_mcp.one_adk import agent_tree
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.operons.kai.valuation_prompt import valuation_prompt
from hushh_mcp.services.kai_chat_service import KaiChatService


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
    pod_fast_plan = fetchers._quote_provider_plan("NVDA", False, False, False)
    assert [name for name, _fn in pod_fast_plan] == ["yahoo_quote_fast"]

    pod_full_plan = fetchers._quote_provider_plan("NVDA", False, False, True)
    assert [name for name, _fn in pod_full_plan] == ["yahoo_quote_fast", "yfinance"]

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
