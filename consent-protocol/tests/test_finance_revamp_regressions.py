"""Regression tests for the Finance Agent backend revamp."""

from __future__ import annotations

import asyncio
import time
from contextlib import nullcontext
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any

import pytest

from api.routes.finance import _public_market_cache as public_market_cache_module
from api.routes.finance import losers as losers_routes
from api.routes.finance._public_market_cache import PublicModuleCache
from hushh_mcp.agents.finance.debate_engine import DebateEngine
from hushh_mcp.agents.finance.fundamental_agent import FundamentalInsight
from hushh_mcp.agents.finance.sentiment_agent import SentimentInsight
from hushh_mcp.agents.finance.valuation_agent import (
    ValuationAgent,
    ValuationInsight,
    _deep_valuation_insight,
)
from hushh_mcp.operons.finance import fetchers
from hushh_mcp.services import market_insights_cache as cache_module
from hushh_mcp.services.market_insights_cache import MarketInsightsCache
from hushh_mcp.services.market_refresh_policy import (
    MarketPriceRefreshPaused,
    us_market_session_opened_at,
)
from hushh_mcp.services.renaissance_service import RenaissanceService


def test_market_insights_cache_excludes_internal_refresh_cooldowns_by_default():
    cache = MarketInsightsCache(max_entries=64)
    cache.mark_provider_cooldown("refresh:home:us", 30)
    cache.mark_provider_cooldown("finnhub:quote", 45)

    public_snapshot = cache.provider_cooldown_snapshot()
    assert "refresh:home:us" not in public_snapshot
    assert "finnhub:quote" in public_snapshot

    full_snapshot = cache.provider_cooldown_snapshot(include_internal=True)
    assert "refresh:home:us" in full_snapshot
    assert "finnhub:quote" in full_snapshot


def test_market_insights_cache_evicts_lru_entries_when_bounded():
    cache = MarketInsightsCache(max_entries=64)
    now = time.time()
    for idx in range(64):
        cache.seed_entry(f"k{idx}", {"v": idx}, now - (64 - idx))
    # Touch k0 so k1 becomes least-recently used.
    assert cache._get_entry("k0") is not None
    cache.seed_entry("k64", {"v": 64}, now)

    assert cache.peek("k0") is not None
    assert cache.peek("k1") is None
    assert cache.peek("k64") is not None


@pytest.mark.asyncio
async def test_public_module_cache_uses_swr_for_composite_home_but_sync_for_raw_quotes(
    monkeypatch: pytest.MonkeyPatch,
):
    # Regular US market hours: Wednesday 2026-06-10 15:00 UTC (11:00 ET)
    now_dt = datetime(2026, 6, 10, 15, 0, 0, tzinfo=timezone.utc)
    now_ts = now_dt.timestamp()
    opened_at = us_market_session_opened_at(now_dt)
    assert opened_at is not None

    monkeypatch.setattr(cache_module.time, "time", lambda: now_ts)
    monkeypatch.setattr(
        public_market_cache_module, "market_price_refresh_scope", lambda: nullcontext()
    )

    cache = MarketInsightsCache()
    # Seed both keys inside the current trading session, past fresh TTL (30s)
    # but well within stale TTL (600s).
    stale_in_session_ts = max(opened_at + 5.0, now_ts - 120.0)
    cache.seed_entry("home:us", {"version": "cached_home"}, stale_in_session_ts)
    cache.seed_entry("quotes:us", {"version": "cached_quotes"}, stale_in_session_ts)

    module_cache = PublicModuleCache(
        cache=cache,
        get_store=lambda: None,
        clock=lambda: now_ts,
        is_open=lambda: True,
        fresh_ttl=lambda _k, base: base,
        safe_float=lambda v: float(v) if v is not None else None,
        refresh_prefixes=("home:", "quotes:"),
        sensitive_prefixes=("home:", "quotes:"),
    )

    home_refresh_started = asyncio.Event()

    async def fetch_home() -> dict[str, Any]:
        home_refresh_started.set()
        await asyncio.sleep(0.05)
        return {"version": "fresh_home"}

    async def fetch_quotes() -> dict[str, Any]:
        return {"version": "fresh_quotes"}

    home_val, home_stale, _, _, _ = await module_cache.read(
        key="home:us",
        fresh_ttl_seconds=30,
        stale_ttl_seconds=600,
        fetcher=fetch_home,
    )
    # Composite home serves stale immediately via SWR while background refreshes.
    assert home_val == {"version": "cached_home"}
    assert home_stale is True
    await asyncio.wait_for(home_refresh_started.wait(), timeout=1.0)

    quotes_val, quotes_stale, _, _, _ = await module_cache.read(
        key="quotes:us",
        fresh_ttl_seconds=30,
        stale_ttl_seconds=600,
        fetcher=fetch_quotes,
    )
    # Raw spot quotes refresh synchronously on TTL expiry.
    assert quotes_val == {"version": "fresh_quotes"}
    assert quotes_stale is False


class _CountingQuery:
    def __init__(self, rows: list[dict[str, Any]], *, raise_error: bool = False):
        self._rows = rows
        self._raise_error = raise_error

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, *_args, **_kwargs):
        return self

    def order(self, *_args, **_kwargs):
        return self

    def execute(self):
        if self._raise_error:
            raise RuntimeError("db unavailable")
        return SimpleNamespace(data=list(self._rows))


class _CountingDB:
    def __init__(
        self,
        tables: dict[str, list[dict[str, Any]]],
        *,
        fail_tables: set[str] | None = None,
    ):
        self._tables = tables
        self._fail_tables = fail_tables or set()
        self.calls: dict[str, int] = {}

    def table(self, name: str):
        self.calls[name] = self.calls.get(name, 0) + 1
        return _CountingQuery(self._tables.get(name, []), raise_error=name in self._fail_tables)

    def execute_raw(self, _sql: str):
        self.calls["renaissance_screening_criteria"] = (
            self.calls.get("renaissance_screening_criteria", 0) + 1
        )
        return SimpleNamespace(data=list(self._tables.get("renaissance_screening_criteria", [])))


@pytest.mark.asyncio
async def test_renaissance_service_caches_reference_tables_and_fails_closed_without_caching_errors(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(
        RenaissanceService,
        "_is_supported_symbol",
        classmethod(lambda cls, _ticker: True),
    )
    db = _CountingDB(
        {
            "renaissance_universe": [
                {
                    "ticker": "AAPL",
                    "company_name": "Apple Inc.",
                    "sector": "Technology",
                    "tier": "ACE",
                    "fcf_billions": 100.0,
                    "investment_thesis": "Durable ecosystem cash flows",
                    "tier_rank": 1,
                },
                {
                    "ticker": "MSFT",
                    "company_name": "Microsoft Corp.",
                    "sector": "Technology",
                    "tier": "ACE",
                    "fcf_billions": 75.0,
                    "investment_thesis": "Enterprise cloud leader",
                    "tier_rank": 2,
                },
            ],
            "renaissance_avoid": [
                {"ticker": "BADCO", "reason": "Negative FCF"},
            ],
            "renaissance_screening_criteria": [
                {
                    "section": "fundamentals",
                    "rule_index": 1,
                    "title": "FCF",
                    "detail": "Positive free cash flow",
                    "value_text": "> 0",
                },
            ],
        }
    )
    service = RenaissanceService()
    service._db = db

    first = await service.get_all_investable()
    second = await service.get_all_investable()
    ctx = await service.get_analysis_context("AAPL")
    ctx_again = await service.get_analysis_context("MSFT")

    assert len(first) == 2
    assert len(second) == 2
    assert ctx["is_investable"] is True
    assert "MSFT" in ctx["sector_peers"]
    assert ctx_again["is_investable"] is True
    assert db.calls["renaissance_universe"] == 1
    assert db.calls["renaissance_avoid"] == 1
    assert db.calls["renaissance_screening_criteria"] == 1

    # Fail-closed check: DB failure raises RuntimeError and is NOT cached.
    failing_db = _CountingDB({}, fail_tables={"renaissance_avoid"})
    service._db = failing_db
    service.invalidate_cache()
    with pytest.raises(RuntimeError):
        await service.get_avoid_context("AAPL")
    assert service._avoid_cache is None


@pytest.mark.asyncio
async def test_debate_engine_discounts_degraded_specialist_fallback_weight():
    engine = DebateEngine(risk_profile="balanced")
    fundamental = FundamentalInsight(
        summary="Strong gross margins and free cash flow conversion.",
        key_metrics={"fcf": 1.8e9},
        quant_metrics={},
        business_moat="Strong consumer brands",
        financial_resilience="Manageable leverage",
        growth_efficiency="Steady pricing power",
        bull_case="Margin recovery",
        bear_case="Cocoa inflation",
        sources=["sec_edgar"],
        confidence=0.85,
        recommendation="buy",
    )
    sentiment = SentimentInsight(
        summary="Sentiment coverage limited.",
        sentiment_score=0.0,
        key_catalysts=[],
        news_highlights=[],
        sources=["deterministic_fallback"],
        confidence=0.25,
        recommendation="neutral",
        analysis_degraded=True,
    )
    valuation = ValuationInsight(
        summary="Trading below historical P/E with 15% upside to consensus target.",
        valuation_metrics={"pe_ratio": 19.2},
        peer_comparison={},
        price_targets={"conservative": 180.0, "base_case": 215.0, "optimistic": 240.0},
        sources=["yahoo_finance"],
        confidence=0.82,
        recommendation="undervalued",
    )

    decision, confidence = engine._calculate_weighted_decision(fundamental, sentiment, valuation)
    assert decision == "buy"
    assert confidence > 0.70

    result = await engine._build_consensus(fundamental, sentiment, valuation)
    assert not result.consensus_reached
    assert not any("Sentiment agent dissents" in opinion for opinion in result.dissenting_opinions)

    fundamental.analysis_degraded = True
    valuation.analysis_degraded = True
    result = await engine._build_consensus(fundamental, sentiment, valuation)
    assert result.confidence == 0
    assert not result.consensus_reached
    assert result.dissenting_opinions == []
    assert (
        result.final_statement
        == "Kai could not complete a reliable stock recommendation for this run."
    )


@pytest.mark.asyncio
async def test_legacy_price_target_consensus_uses_yahoo_facts_and_handles_absence(
    monkeypatch: pytest.MonkeyPatch,
):
    async def fake_facts(symbol: str) -> dict[str, Any]:
        if symbol == "HSY":
            return {
                "target_low_price": 175.0,
                "target_mean_price": 205.5,
                "target_median_price": 204.0,
                "target_high_price": 235.0,
                "analyst_count": 21,
            }
        return {}

    monkeypatch.setattr(fetchers, "_legacy_fetch_market_company_facts", fake_facts)
    monkeypatch.setattr(fetchers, "is_budget_critical", lambda: True)

    available = await fetchers._legacy_fetch_price_target_consensus("HSY")
    assert available["status"] == "available"
    assert available["base_case"] == 205.5
    assert available["conservative"] == 175.0
    assert available["optimistic"] == 235.0
    assert available["analyst_count"] == 21

    unavailable = await fetchers._legacy_fetch_price_target_consensus("UNKNOWN")
    assert unavailable["status"] == "unavailable"


def test_losers_replacement_pool_bounds_prompt_universe_size():
    replacement_pool = [
        {
            "ticker": f"SYM{i}",
            "company_name": f"Company {i}",
            "sector": f"Sector {i % 6}",
            "tier": ("ACE" if i < 20 else "KING" if i < 60 else "QUEEN"),
            "fcf_billions": float(100 - i),
            "investment_thesis": "Strong cash flow",
            "tier_rank": i,
        }
        for i in range(120)
    ]
    per_loser_context = [{"symbol": "SYM0"}, {"symbol": "SYM1"}]
    selected = losers_routes._select_prompt_replacement_pool(
        replacement_pool,
        per_loser_context,
        limit=24,
    )
    assert len(selected) <= 24
    assert all(row["ticker"] not in {"SYM0", "SYM1"} for row in selected)


@pytest.mark.asyncio
async def test_valuation_retains_analyst_targets_without_a_closed_session_quote(
    monkeypatch: pytest.MonkeyPatch,
):
    async def fetch_market_data(*args):
        raise MarketPriceRefreshPaused("market_closed_no_cached_price")

    async def fetch_target_consensus(*args):
        return {
            "status": "available",
            "conservative": 175.0,
            "base_case": 205.5,
            "optimistic": 235.0,
            "source": "Yahoo Finance",
            "analyst_count": 21,
            "base_case_basis": "mean",
            "currency": "USD",
        }

    async def fetch_peers(*args):
        pytest.fail("Peer comparisons need a quote with valuation metrics")

    monkeypatch.setattr(fetchers, "fetch_market_data", fetch_market_data)
    monkeypatch.setattr(fetchers, "fetch_price_target_consensus", fetch_target_consensus)
    monkeypatch.setattr(fetchers, "fetch_peer_data", fetch_peers)
    insight = await ValuationAgent.__new__(ValuationAgent).analyze("HSY", "owner", "consent")

    assert insight.analysis_degraded
    assert insight.market_snapshot is None
    assert insight.price_targets == {"conservative": 175.0, "base_case": 205.5, "optimistic": 235.0}
    assert insight.price_target_consensus == {
        "source": "Yahoo Finance",
        "analyst_count": 21,
        "base_case_basis": "mean",
        "currency": "USD",
    }


def test_deep_valuation_insight_not_degraded_on_closed_session_quote_or_missing_peers():
    gemini_analysis = {
        "summary": "Trading modestly below consensus targets.",
        "valuation_metrics": {"pe_ratio": 26.5},
        "peer_comparison": {},
        "price_targets": {"conservative": 175.0, "base_case": 205.5, "optimistic": 235.0},
        "confidence": 0.78,
        "recommendation": "undervalued",
    }
    closed_session_quote = {
        "price": 181.89,
        "pe_ratio": 26.5,
        "is_stale": True,
        "peer_coverage": "unavailable",
        "target_consensus": {"target_mean": 205.5, "analyst_count": 21},
    }
    insight = _deep_valuation_insight("HSY", gemini_analysis, closed_session_quote)
    assert insight.analysis_degraded is False

    no_quote = _deep_valuation_insight(
        "HSY", gemini_analysis, {**closed_session_quote, "quote_unavailable": True}
    )
    assert no_quote.analysis_degraded is True

    no_anchors = _deep_valuation_insight(
        "HSY",
        {"summary": "Limited data.", "price_targets": {}},
        {"price": 181.89, "is_stale": False, "target_consensus": {}},
    )
    assert no_anchors.analysis_degraded is True


@pytest.mark.asyncio
async def test_company_facts_filters_near_zero_valuation_multiples_like_brk_b(
    monkeypatch: pytest.MonkeyPatch,
):
    async def fake_yfinance_quote(symbol: str, **_kwargs):
        return {
            "currency": "USD",
            "company_name": "Berkshire Hathaway Inc.",
            "market_cap": 1_050_000_000_000.0,
            "pe_ratio": 21.4,
            "pb_ratio": 0.0005,
            "debt_to_equity": 0.0,
        }

    monkeypatch.setattr(fetchers, "_fetch_yfinance_quote", fake_yfinance_quote)
    facts = await fetchers._legacy_fetch_market_company_facts("BRK-B")
    assert facts["pb_ratio"] is None
    assert facts["pe_ratio"] == 21.4
    assert facts["debt_to_equity"] == 0.0
