from __future__ import annotations

import asyncio
from datetime import datetime

import pytest

from api.routes.finance import market_insights
from hushh_mcp.services import market_insights_cache as cache_module
from hushh_mcp.services.market_insights_cache import MarketInsightsCache
from tests.helpers.market_public_cache import (  # noqa: F401
    _FakeEntry,
    _FakeStore,
    _payload_fetcher,
    regular_session_clock,
)


@pytest.mark.asyncio
async def test_public_module_reads_back_from_l2_when_l1_is_cold(monkeypatch):
    fake_store = _FakeStore()
    cold_l1 = MarketInsightsCache()
    fetch_count = {"count": 0}

    async def _counted_fetcher():
        fetch_count["count"] += 1
        return await _payload_fetcher()

    monkeypatch.setattr(market_insights, "get_market_cache_store_service", lambda: fake_store)
    monkeypatch.setattr(market_insights, "market_insights_cache", cold_l1)

    payload, stale, _age, tier, cache_hit = await market_insights._get_or_refresh_public_module(
        key="quotes:AAPL,MSFT",
        fresh_ttl_seconds=600,
        stale_ttl_seconds=1800,
        fetcher=_counted_fetcher,
        serve_stale_while_revalidate=False,
    )

    assert payload["rows"][0]["symbol"] == "AAPL"
    assert stale is False
    assert tier == "live"
    assert cache_hit is False
    assert fetch_count["count"] == 1

    monkeypatch.setattr(market_insights, "market_insights_cache", MarketInsightsCache())

    payload, stale, _age, tier, cache_hit = await market_insights._get_or_refresh_public_module(
        key="quotes:AAPL,MSFT",
        fresh_ttl_seconds=600,
        stale_ttl_seconds=1800,
        fetcher=_counted_fetcher,
        serve_stale_while_revalidate=False,
    )

    assert payload["rows"][0]["symbol"] == "AAPL"
    assert stale is False
    assert tier == "postgres"
    assert cache_hit is True
    assert fetch_count["count"] == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("tier", ["memory", "postgres"])
@pytest.mark.parametrize("failure", [False, True])
async def test_fresh_degraded_quotes_retry_without_losing_fallback(monkeypatch, tier, failure):
    now = datetime.fromisoformat("2026-07-14T14:00:00+00:00").timestamp()
    monkeypatch.setattr(market_insights, "time", lambda: now)
    monkeypatch.setattr(cache_module.time, "time", lambda: now)
    store, cache = _FakeStore(), MarketInsightsCache()
    key = "quotes:AAPL"
    degraded = {"rows": [], "provider_status": {"quote:AAPL": "failed"}}
    if tier == "memory":
        cache.seed_entry(key, degraded, now - 1)
    else:
        store.entries[key] = _FakeEntry(degraded, now - 1, now + 1800, now + 3600)
    monkeypatch.setattr(market_insights, "market_insights_cache", cache)
    monkeypatch.setattr(market_insights, "get_market_cache_store_service", lambda: store)
    calls = []

    async def fetch():
        calls.append(True)
        if failure:
            raise RuntimeError("provider unavailable")
        return {"rows": [{"symbol": "AAPL", "price": 100}], "provider_status": {"quote:AAPL": "ok"}}

    result = await market_insights._get_or_refresh_public_module(
        key=key,
        fresh_ttl_seconds=600,
        stale_ttl_seconds=1800,
        fetcher=fetch,
        serve_stale_while_revalidate=False,
    )
    assert calls == [True]
    assert result[1] is failure
    if failure:
        assert result[0] == degraded
    else:
        assert result[0]["rows"][0]["price"] == 100
        await market_insights._get_or_refresh_public_module(
            key=key,
            fresh_ttl_seconds=600,
            stale_ttl_seconds=1800,
            fetcher=fetch,
            serve_stale_while_revalidate=False,
        )
        assert calls == [True]


@pytest.mark.asyncio
async def test_market_refresh_failure_uses_one_shared_retry_window(monkeypatch):
    from unittest.mock import AsyncMock

    from hushh_mcp.market_data.ports import MarketDataUnavailable

    store = _FakeStore()
    monkeypatch.setattr(market_insights, "get_market_cache_store_service", lambda: store)
    fetch = AsyncMock(side_effect=RuntimeError("provider throttled"))

    async def read():
        monkeypatch.setattr(market_insights, "market_insights_cache", MarketInsightsCache())
        return await market_insights._get_or_refresh_public_module(
            key=market_insights.INDIA_MOVERS_KEY,
            fresh_ttl_seconds=300,
            stale_ttl_seconds=600,
            fetcher=fetch,
            serve_stale_while_revalidate=False,
        )

    with pytest.raises(RuntimeError, match="provider throttled"):
        await read()
    # The next process has a cold memory cache, but sees the same recent attempt.
    with pytest.raises(MarketDataUnavailable, match="shared_market_refresh_cooldown"):
        await read()
    fetch.assert_awaited_once()


@pytest.mark.asyncio
async def test_index_refresh_retains_unavailable_or_regressed_benchmarks(monkeypatch):
    from api.routes.finance._shared_last_close import INDEX_LAST_CLOSE_KEY

    now = market_insights.time()
    store = _FakeStore()
    old = "2026-07-14T13:55:00+00:00"
    observed = "2026-07-14T13:59:00+00:00"
    store.entries[INDEX_LAST_CLOSE_KEY] = _FakeEntry(
        {
            "quotes": {
                symbol: {"price": 100, "quoted_at": old} for symbol in ("^GSPC", "^DJI", "^IXIC")
            }
        },
        now - 130,
        now - 10,
        now + 600,
    )
    monkeypatch.setattr(market_insights, "market_insights_cache", MarketInsightsCache())
    monkeypatch.setattr(market_insights, "get_market_cache_store_service", lambda: store)

    async def fetch():
        return {
            "quotes": {
                "^GSPC": {"price": 75, "quoted_at": "2026-07-13T20:00:00Z"},
                "^IXIC": {"price": 115, "quoted_at": observed},
            },
            "provider_status": {},
        }

    value, *_ = await market_insights._get_or_refresh_public_module(
        key=INDEX_LAST_CLOSE_KEY,
        fresh_ttl_seconds=120,
        stale_ttl_seconds=600,
        fetcher=fetch,
        serve_stale_while_revalidate=False,
    )
    assert value["quotes"]["^GSPC"] == {"price": 100, "quoted_at": old, "is_stale": True}
    assert value["quotes"]["^DJI"] == {"price": 100, "quoted_at": old, "is_stale": True}
    assert value["quotes"]["^IXIC"] == {"price": 115, "quoted_at": observed}
    assert store.entries[INDEX_LAST_CLOSE_KEY].payload == value


def test_market_home_cache_key_uses_shared_baseline_and_user_scoped_personalization():
    baseline_user_a = market_insights._market_home_cache_key(
        user_id="user_a",
        canonical_watchlist_key="AAPL,MSFT",
        days_back=7,
        active_pick_source="default",
        roster_signature="none",
        personalized=False,
    )
    baseline_user_b = market_insights._market_home_cache_key(
        user_id="user_b",
        canonical_watchlist_key="AAPL,MSFT",
        days_back=7,
        active_pick_source="default",
        roster_signature="none",
        personalized=False,
    )
    personalized_user_a = market_insights._market_home_cache_key(
        user_id="user_a",
        canonical_watchlist_key="AAPL,MSFT",
        days_back=7,
        active_pick_source="default",
        roster_signature="ria:alpha",
        personalized=True,
    )

    assert baseline_user_a == baseline_user_b
    assert baseline_user_a.startswith("home:v6:baseline:")
    assert personalized_user_a.startswith("home:v6:user_a:")


def test_repair_quote_symbol_normalizes_known_provider_aliases():
    assert market_insights._repair_quote_symbol("BRKB") == ("BRK-B", True)
    assert market_insights._repair_quote_symbol("CMCS1") == ("CMCSA", True)
    assert market_insights._repair_quote_symbol("MSFT") == ("MSFT", False)


def test_market_overview_uses_index_levels_and_provider_quote_evidence():
    quote = {
        "price": 7712.57,
        "change_percent": 1.25,
        "quoted_at": "2026-10-20T20:45:45Z",
        "fetched_at": "2026-10-21T01:00:00Z",
        "is_delayed": True,
        "sparkline": [7700, 7712.57],
    }
    overview = market_insights._build_market_overview(
        quote,
        quote,
        quote,
        quote,
        {
            "label": "Volatility",
            "value": 18.0,
            "delta_pct": 0.2,
            "as_of": None,
            "source": "test",
            "degraded": False,
        },
        {
            "label": "Market Status",
            "value": "Open",
            "delta_pct": None,
            "as_of": None,
            "source": "test",
            "degraded": False,
        },
    )

    by_label = {row["label"]: row for row in overview}
    assert [row["symbol"] for row in overview[:4]] == ["^GSPC", "^IXIC", "^DJI", "^RUT"]
    assert by_label["NASDAQ Composite"]["symbol"] == "^IXIC"
    assert by_label["Dow Jones"]["value"] == 7712.57
    assert by_label["Dow Jones"]["as_of"] == quote["quoted_at"]
    assert by_label["Dow Jones"]["is_delayed"] is True
    assert by_label["Dow Jones"]["sparkline"] == [7700, 7712.57]
    assert by_label["Russell 2000"]["delta_pct"] == 1.25


@pytest.mark.asyncio
async def test_concurrent_public_module_failure_degrades_without_collapsing_home(monkeypatch):
    async def _fake_resolve_pick_source_rows(*_args, **_kwargs):
        return [], [market_insights._default_pick_source()], market_insights.DEFAULT_PICK_SOURCE_ID

    async def _fake_public_module(**kwargs):
        key = str(kwargs["key"])
        if key.startswith("home:"):
            return await kwargs["fetcher"](), False, 0, "live", False
        if key.startswith(("quotes:", "indices:")):
            raise RuntimeError("quote provider unavailable")
        if key == "macro:v2:us":
            return (
                {
                    "vix": {
                        "label": "Volatility",
                        "value": None,
                        "delta_pct": None,
                        "as_of": None,
                        "source": "Unavailable",
                        "degraded": True,
                    },
                    "market_status": market_insights._scheduled_market_status_fallback(),
                    "provider_status": {"volatility": "partial", "market_status": "partial"},
                },
                False,
                0,
                "live",
                False,
            )
        if key == "movers:v2:us":
            return ({}, {"movers:gainers": "partial"}), False, 0, "live", False
        if key == "sectors:v2:us":
            return ([], "partial"), False, 0, "live", False
        if key.startswith("sparklines:"):
            return {}, False, 0, "live", False
        if key.startswith("recommendation:"):
            symbol = key.split(":", 1)[1]
            return (
                {
                    "recommendation": market_insights._fallback_recommendation_from_quote(
                        symbol, None
                    ),
                    "status": "partial",
                    "provider_status": {f"recommendation:{symbol}": "partial"},
                },
                False,
                0,
                "live",
                False,
            )
        if key.startswith("news:"):
            return {"rows": [], "provider_status": {}}, False, 0, "live", False
        raise AssertionError(f"unexpected cache key {key}")

    monkeypatch.setattr(
        market_insights,
        "_resolve_pick_source_rows",
        _fake_resolve_pick_source_rows,
    )
    monkeypatch.setattr(
        market_insights,
        "_get_or_refresh_public_module",
        _fake_public_module,
    )

    payload = await market_insights._get_market_insights_payload(
        user_id="test-user",
        requested_watchlist_symbols=["AAPL"],
        filtered_symbols=[],
        watchlist_symbols=["AAPL"],
        days_back=7,
        active_pick_source=market_insights.DEFAULT_PICK_SOURCE_ID,
        consent_token=None,
        personalized=False,
    )

    assert payload["stale"] is True
    assert {payload["provider_status"][f"quote:{s}"] for s in ("AAPL", "^GSPC")} == {"failed"}
    assert payload["watchlist"][0]["symbol"] == "AAPL"
    assert payload["watchlist"][0]["degraded"] is True
    assert payload["movers"]["degraded"] is True
    assert payload["provider_status"]["sectors"] == "partial"


@pytest.mark.asyncio
async def test_startup_warm_seeds_shared_baseline_home_after_public_modules(monkeypatch):
    call_order: list[str] = []
    captured: dict[str, object] = {}

    async def _fake_public_refresh():
        call_order.append("public")

    async def _fake_market_payload(**kwargs):
        call_order.append("baseline")
        captured.update(kwargs)
        return {
            "meta": {
                "cache_tier": "memory",
                "stale": False,
                "cache_age_seconds": 0,
            }
        }

    monkeypatch.setattr(market_insights, "_run_refresh_with_advisory_lock", _fake_public_refresh)
    monkeypatch.setattr(market_insights, "_get_market_insights_payload", _fake_market_payload)
    monkeypatch.setenv("KAI_MARKET_BACKGROUND_REFRESH", "true")
    monkeypatch.setenv("KAI_MARKET_STARTUP_WARM_TIMEOUT_SECONDS", "2")

    await market_insights.warm_market_insights_startup_once()

    assert call_order == ["public", "baseline"]
    assert captured == {
        "user_id": "startup",
        "requested_watchlist_symbols": list(market_insights.DEFAULT_SYMBOLS),
        "filtered_symbols": [],
        "watchlist_symbols": list(market_insights.DEFAULT_SYMBOLS),
        "days_back": 7,
        "active_pick_source": market_insights.DEFAULT_PICK_SOURCE_ID,
        "consent_token": None,
        "personalized": False,
        "warm_source": "startup",
    }


@pytest.mark.asyncio
async def test_company_facts_require_matching_identity_before_provider_work(monkeypatch):
    from fastapi import HTTPException

    called = []

    async def public_module(**kwargs):
        called.append(kwargs["key"])
        return {"symbol": "AAPL", "market_cap": 100}, False, 0, "live", False

    monkeypatch.setattr(market_insights, "_get_or_refresh_public_module", public_module)
    with pytest.raises(HTTPException) as error:
        await market_insights.get_market_company_facts("owner", "AAPL", "someone-else")
    assert error.value.status_code == 403
    assert called == []
    result = await market_insights.get_market_company_facts("owner", "AAPL", "owner")
    assert result["facts"]["AAPL"]["market_cap"] == 100
    assert called == ["company_facts:v2:US:AAPL"]


@pytest.mark.asyncio
async def test_company_facts_respect_listing_and_reuse_provider_cache_identity(monkeypatch):
    lookups = []
    cache = {}

    async def fetch(symbol):
        lookups.append(symbol)
        return {
            "symbol": symbol,
            "summary": "Observed company profile.",
            "financial_period_end": "2026-06-30",
        }

    async def cached(**kwargs):
        key = kwargs["key"]
        if key not in cache:
            cache[key] = await kwargs["fetcher"]()
        return cache[key], False, 0, "live", False

    monkeypatch.setattr(market_insights, "fetch_market_company_facts", fetch)
    monkeypatch.setattr(market_insights, "_get_or_refresh_public_module", cached)
    for market, symbol, provider_symbol in (
        ("IN", "SBILIFE", "SBILIFE.NS"),
        ("IN", "ETERNAL", "ETERNAL.NS"),
        ("IN", "M&M", "M&M.NS"),
        ("IN", "INFY", "INFY.NS"),
        ("US", "INFY", "INFY"),
        ("US", "BRK.B", "BRK-B"),
        ("US", "BRK-B", "BRK-B"),
        (None, "ETERNAL.NS", "ETERNAL.NS"),
    ):
        result = await market_insights.get_market_company_facts("owner", symbol, "owner", market)
        assert result["facts"][symbol] == {
            "symbol": symbol,
            "market": market or "IN",
            "provider_symbol": provider_symbol,
            "summary": "Observed company profile.",
            "financial_period_end": "2026-06-30",
            "partial": False,
            "stale": False,
        }
    assert lookups == ["SBILIFE.NS", "ETERNAL.NS", "M&M.NS", "INFY.NS", "INFY", "BRK-B"]
    before = set(cache)
    for market, invalid in (("IN", "AAPL"), ("IN", "INFY.NS"), ("US", "INFY.NS")):
        with pytest.raises(market_insights.HTTPException) as error:
            await market_insights.get_market_company_facts("owner", invalid, "owner", market)
        assert error.value.status_code == 422
    assert before == set(cache)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "provider_record", [{"symbol": "INFY", "pe_ratio": 20.0}, {"symbol": "INFY.NS"}]
)
async def test_company_facts_reject_wrong_listing_or_empty_profile(monkeypatch, provider_record):
    async def fetch(symbol):
        return provider_record

    async def cached(**kwargs):
        return await kwargs["fetcher"](), False, 0, "live", False

    monkeypatch.setattr(market_insights, "fetch_market_company_facts", fetch)
    monkeypatch.setattr(market_insights, "_get_or_refresh_public_module", cached)
    result = await market_insights.get_market_company_facts("owner", "INFY", "owner", "IN")
    assert result["facts"]["INFY"] == {
        "symbol": "INFY",
        "market": "IN",
        "provider_symbol": "INFY.NS",
        "unavailable": True,
    }


@pytest.mark.asyncio
async def test_company_facts_bound_provider_work_during_background_stale_refresh(monkeypatch):
    pending = []
    gate = asyncio.Event()
    running = 0
    peak = 0

    async def fetch_facts(symbol):
        nonlocal running, peak
        running += 1
        peak = max(peak, running)
        await gate.wait()
        running -= 1
        return {
            "symbol": symbol,
            "summary": "Issuer profile.",
            "financial_period_end": "2026-06-30",
        }

    async def stale_module(**kwargs):
        if kwargs["key"].endswith(":observation"):
            return await kwargs["fetcher"](), False, 0, "live", False
        pending.append(asyncio.create_task(kwargs["fetcher"]()))
        return {"symbol": kwargs["key"].split(":")[-1]}, True, 60, "memory", True

    monkeypatch.setattr(market_insights, "fetch_market_company_facts", fetch_facts)
    monkeypatch.setattr(market_insights, "_get_or_refresh_public_module", stale_module)
    result = await market_insights.get_market_company_facts(
        "owner", "AAPL,MSFT,NVDA,GOOG,AMZN,META,TSLA,AVGO", "owner"
    )
    gate.set()
    await asyncio.gather(*pending)
    assert len(result["facts"]) == 8
    assert peak == 4
    assert all(row["stale"] for row in result["facts"].values())


@pytest.mark.asyncio
async def test_company_facts_partial_retry_recovers_and_preserves_last_good_profile(monkeypatch):
    from api.routes.finance._company_facts import OBSERVATION_FRESH_SECONDS, PROFILE_FRESH_SECONDS

    now = [market_insights.time()]
    monkeypatch.setattr(cache_module.time, "time", lambda: now[0])
    store = _FakeStore()
    reads = []
    get_entry = store.get_entry

    async def count_read(key):
        reads.append(key)
        return await get_entry(key)

    monkeypatch.setattr(store, "get_entry", count_read)
    l1 = MarketInsightsCache()
    monkeypatch.setattr(market_insights, "get_market_cache_store_service", lambda: store)
    monkeypatch.setattr(market_insights, "market_insights_cache", l1)
    samples = []
    partial = {
        "symbol": "SBILIFE.NS",
        "currency": "INR",
        "market_cap": 100,
        "retrieved_at": "partial",
    }
    complete = {
        **partial,
        "summary": "Observed issuer profile.",
        "financial_period_end": "2026-09-30",
        "debt_to_equity": None,
        "retrieved_at": "full",
    }

    async def fetch(symbol):
        samples.append(symbol)
        return complete if len(samples) == 2 else partial

    async def read():
        result = await market_insights.get_market_company_facts("owner", "SBILIFE", "owner", "IN")
        return result["facts"]["SBILIFE"]

    monkeypatch.setattr(market_insights, "fetch_market_company_facts", fetch)
    cold = await read()
    assert cold["market_cap"] == 100 and cold["partial"] and not cold["stale"]
    assert set(store.entries) == {"company_facts:v2:IN:SBILIFE.NS:observation"}
    cold_reads = len(reads)
    assert cold_reads > 0
    assert await read() == cold
    assert len(reads) == cold_reads
    now[0] += OBSERVATION_FRESH_SECONDS - 1
    monkeypatch.setattr(market_insights, "market_insights_cache", MarketInsightsCache())
    assert await read() == cold
    assert len(samples) == 1
    now[0] += 2
    healthy = await read()
    assert healthy["summary"] == complete["summary"] and not healthy["partial"]
    assert healthy["debt_to_equity"] is None and not healthy["stale"]
    assert len(samples) == 2
    now[0] += PROFILE_FRESH_SECONDS + 1
    # A new process must also retain the observed L2 profile if a refresh regresses.
    l1 = MarketInsightsCache()
    monkeypatch.setattr(market_insights, "market_insights_cache", l1)
    retained = await read()
    await asyncio.gather(*l1._refresh_tasks.values())
    assert len(samples) == 3
    assert retained == {**healthy, "stale": True}
    assert (await read())["retrieved_at"] == "full"
    await asyncio.gather(*l1._refresh_tasks.values())
    assert len(samples) == 3
    assert store.entries["company_facts:v2:IN:SBILIFE.NS"].payload == complete


@pytest.mark.asyncio
async def test_sector_periods_use_distinct_observed_session_closes(monkeypatch):
    async def histories(symbols):
        return {
            symbols[0]: [{"t": 1791849600 + day * 86400, "p": 100 + day * 2} for day in range(6)]
        }

    monkeypatch.setattr(market_insights, "fetch_market_session_history", histories)
    rows, status = await market_insights._fetch_sector_rotation_snapshot("public", None)
    assert status == "partial"
    assert rows[0]["change_pct"] == pytest.approx((110 / 108 - 1) * 100)
    assert rows[0]["change_1w_pct"] == pytest.approx(10)
    assert rows[0]["period_start_1d"] != rows[0]["period_start_1w"]
    assert rows[0]["basis"] == "Sector ETF price return"


@pytest.mark.asyncio
async def test_stock_history_closed_backfill_cache_fences_and_stale_fallback(monkeypatch):
    from types import SimpleNamespace

    from fastapi import HTTPException

    from api.routes.finance import price_history
    from hushh_mcp.market_data.ports import bind_market_data_provider

    now = [datetime.fromisoformat("2026-07-19T16:00:00+00:00").timestamp()]
    monkeypatch.setattr(cache_module.time, "time", lambda: now[0])
    monkeypatch.setattr(market_insights, "time", lambda: now[0])
    cache, store = MarketInsightsCache(), _FakeStore()
    monkeypatch.setattr(market_insights, "market_insights_cache", cache)
    monkeypatch.setattr(market_insights, "get_market_cache_store_service", lambda: store)
    supported = {"exchange": "Nasdaq"}
    monkeypatch.setattr(
        price_history,
        "get_symbol_master_service",
        lambda: SimpleNamespace(get_ticker_metadata=lambda _: supported),
    )

    from tests.helpers.market_public_cache import RecordedHistoryProvider

    provider = RecordedHistoryProvider(now)
    with bind_market_data_provider(provider):
        with pytest.raises(HTTPException) as error:
            await price_history.get_stock_price_history("owner", "AAPL", "another-owner")
        assert error.value.status_code == 403
        supported["exchange"] = "NSE"
        with pytest.raises(HTTPException) as error:
            await price_history.get_stock_price_history("owner", "AAPL", "owner")
        assert error.value.status_code == 422 and provider.calls == []
        supported["exchange"] = "Nasdaq"
        first, second = await asyncio.gather(
            *[price_history.get_stock_price_history("owner", "AAPL", "owner") for _ in range(2)]
        )
        assert len(provider.calls) == 1 and provider.calls[0].operation == "daily_history"
        assert first["points"] == second["points"] and not first["unavailable"]
        assert first["currency"] == "USD" and first["interval"] == "1d"
        assert list(store.entries) == ["stock_history:v1:AAPL:1mo"]
        # Monday before opening retains Sunday's backfill; cold L1 also reuses L2.
        now[0] = datetime.fromisoformat("2026-07-20T13:29:00+00:00").timestamp()
        monkeypatch.setattr(market_insights, "market_insights_cache", MarketInsightsCache())
        cached = await price_history.get_stock_price_history("owner", "AAPL", "owner")
        assert cached["cached"] and cached["retrieved_at"] == first["retrieved_at"]
        assert len(provider.calls) == 1
        for edge in ("2026-07-20T13:30:00+00:00", "2026-07-20T20:01:00+00:00"):
            now[0] = datetime.fromisoformat(edge).timestamp()
            refreshed = await price_history.get_stock_price_history("owner", "AAPL", "owner")
            assert not refreshed["stale"]
        assert len(provider.calls) == 3
        # Next opening fails: keep actual saved points and provenance, not a new stamp.
        now[0] = datetime.fromisoformat("2026-07-21T13:30:00+00:00").timestamp()
        provider.fail = True
        fallback = await price_history.get_stock_price_history("owner", "AAPL", "owner")
        assert (
            fallback["stale"] and fallback["cached"] and fallback["points"] == refreshed["points"]
        )
        assert (
            fallback["source"] == refreshed["source"]
            and fallback["retrieved_at"] == refreshed["retrieved_at"]
        )
        unavailable = await price_history.get_stock_price_history("owner", "MSFT", "owner")
        assert (
            unavailable["unavailable_reason"] == "provider_unavailable"
            and unavailable["points"] == []
        )


@pytest.mark.asyncio
async def test_catalog_miss_verifies_one_daily_chart_and_excludes_predecessor(monkeypatch):
    from types import SimpleNamespace

    import httpx
    from fastapi import HTTPException

    from api.routes.finance import price_history
    from hushh_mcp.operons.finance import fetchers

    monkeypatch.setattr(
        price_history,
        "get_symbol_master_service",
        lambda: SimpleNamespace(get_ticker_metadata=lambda _symbol: None),
    )
    store = _FakeStore()
    monkeypatch.setattr(market_insights, "market_insights_cache", MarketInsightsCache())
    monkeypatch.setattr(market_insights, "get_market_cache_store_service", lambda: store)
    monkeypatch.setattr(fetchers, "_provider_in_cooldown", lambda _: False)
    monkeypatch.setattr(price_history, "consume_shared_rate_limit_budget", lambda **kwargs: True)
    sent = []
    listing = {"currency": "USD", "instrumentType": "EQUITY", "exchangeName": "NGM"}

    async def yahoo_get(self, url, *, params):
        symbol = url.rsplit("/", 1)[-1]
        sent.append((symbol, params))
        chart = {
            "meta": {"symbol": symbol, "regularMarketPrice": 22, **listing},
            "timestamp": [1796135400, 1796221800, 1796308200],  # Dec 1, 2, 3 UTC
            "indicators": {"quote": [{"close": [20, 21, 22]}]},
        }
        return httpx.Response(
            200, json={"chart": {"result": [chart]}}, request=httpx.Request("GET", url)
        )

    monkeypatch.setattr(httpx.AsyncClient, "get", yahoo_get)
    first, second = await asyncio.gather(
        *(price_history.get_stock_price_history("owner", "AGXI", "owner") for _ in range(2))
    )
    assert sent == [("AGXI", {"range": "1mo", "interval": "1d"})]
    assert (
        first["points"]
        == second["points"]
        == [{"t": 1796221800, "p": 21}, {"t": 1796308200, "p": 22}]
    )
    assert (
        first["history_basis"] == "current_listing" and first["listing_start_date"] == "2026-12-02"
    )
    assert first["listing_start_source"].endswith("ECA2026-889")
    assert len(store.entries) == 1
    listing["exchangeName"] = "NYQ"
    for alias in ("BRK.B", "BRK-B"):
        result = await price_history.get_stock_price_history("owner", alias, "owner")
        assert result["symbol"] == alias and len(result["points"]) == 3
        assert result["history_basis"] == "provider_continuity"
    assert [symbol for symbol, _ in sent] == ["AGXI", "BRK-B"]

    for symbol, overrides in (
        ("OTHER", {"exchangeName": "TOR"}),
        ("FUTR", {"instrumentType": "FUTURE"}),
        ("EURO", {"currency": "EUR"}),
    ):
        listing.update(currency="USD", instrumentType="EQUITY", exchangeName="NGM")
        listing.update(overrides)
        with pytest.raises(HTTPException) as rejected:
            await price_history.get_stock_price_history("owner", symbol, "owner")
        assert rejected.value.status_code == 422
    assert len(store.entries) == 2
    # A provider mismatch is discarded at transport; an empty reply cannot prove
    # that the symbol is unsupported.
    listing["symbol"] = "OTHER"
    missing = await price_history.get_stock_price_history("owner", "WRONG", "owner")
    assert missing["unavailable_reason"] == "provider_unavailable" and not missing["points"]
    count = len(sent)
    with pytest.raises(HTTPException) as foreign_suffix:
        await price_history.get_stock_price_history("owner", "VOD.L", "owner")
    assert foreign_suffix.value.status_code == 422
    monkeypatch.setattr(price_history, "consume_shared_rate_limit_budget", lambda **kwargs: False)
    cached = await price_history.get_stock_price_history("owner", "BRK.B", "owner")
    assert cached["points"] == result["points"] and len(sent) == count
    with pytest.raises(HTTPException) as throttled:
        await price_history.get_stock_price_history("owner", "NEW", "owner")
    assert throttled.value.status_code == 429 and len(sent) == count

    # The live master uses the SEC legal exchange name for Berkshire Class B.
    monkeypatch.setattr(
        price_history,
        "get_symbol_master_service",
        lambda: SimpleNamespace(
            get_ticker_metadata=lambda _: {
                "ticker": "BRK.B",
                "exchange": "NEW YORK STOCK EXCHANGE, INC.",
            }
        ),
    )
    listing.pop("symbol")
    listing.update(currency="USD", instrumentType="EQUITY", exchangeName="NYQ")
    result = await price_history.get_stock_price_history("owner", "BRK-B", "owner")
    assert len(result["points"]) == 3 and sent[-1][0] == "BRK-B"


@pytest.mark.asyncio
async def test_listing_transition_with_one_current_close_stays_insufficient(monkeypatch):
    from types import SimpleNamespace

    from api.routes.finance import price_history

    monkeypatch.setattr(
        price_history,
        "get_symbol_master_service",
        lambda: SimpleNamespace(get_ticker_metadata=lambda _: {"exchange": "Nasdaq"}),
    )
    store = _FakeStore()
    monkeypatch.setattr(market_insights, "market_insights_cache", MarketInsightsCache())
    monkeypatch.setattr(market_insights, "get_market_cache_store_service", lambda: store)

    async def observed(symbol, *, require_us_listing):
        assert symbol == "AGXI" and not require_us_listing
        return {
            "points": [{"t": 1796135400, "p": 20}, {"t": 1796221800, "p": 21}],
            "source": "recorded",
            "retrieved_at": "2026-12-02T21:30:00Z",
        }

    monkeypatch.setattr(price_history, "fetch_daily_history", observed)
    result = await price_history.get_stock_price_history("owner", "AGXI", "owner")
    assert result["unavailable"] and result["unavailable_reason"] == "insufficient_observations"
    assert result["points"] == [{"t": 1796221800, "p": 21}]
    assert result["source"] == "recorded" and result["retrieved_at"] == "2026-12-02T21:30:00Z"
    assert not store.entries


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["empty", "timeout", "missing_exchange"])
async def test_unverified_history_can_retry_a_provider_failure(monkeypatch, failure):
    from types import SimpleNamespace

    import httpx

    from api.routes.finance import price_history
    from hushh_mcp.operons.finance import fetchers

    store = _FakeStore()
    monkeypatch.setattr(market_insights, "market_insights_cache", MarketInsightsCache())
    monkeypatch.setattr(market_insights, "get_market_cache_store_service", lambda: store)
    monkeypatch.setattr(
        price_history,
        "get_symbol_master_service",
        lambda: SimpleNamespace(get_ticker_metadata=lambda _: None),
    )
    calls = []

    async def quotes(symbols, *, range_period):
        calls.append(symbols)
        if len(calls) == 1:
            if failure == "empty":
                return []
            if failure == "timeout":
                raise httpx.ReadTimeout("provider timeout")
        return [
            {
                "ticker": "NEW",
                "currency": "USD",
                "instrument_type": "EQUITY",
                "exchange": None if len(calls) == 1 else "NGM",
                "sparkline_points": [{"t": 1796221800, "p": 15}],
            }
        ]

    monkeypatch.setattr(fetchers, "_fetch_yahoo_quotes", quotes)
    unavailable = await price_history.get_stock_price_history("owner", "NEW", "owner")
    assert unavailable["unavailable_reason"] == "provider_unavailable"
    retried = await price_history.get_stock_price_history("owner", "NEW", "owner")
    assert retried["unavailable_reason"] == "insufficient_observations"
    assert retried["points"] == [{"t": 1796221800, "p": 15}] and not store.entries


@pytest.mark.asyncio
async def test_india_stock_history_is_owner_checked_and_nse_roster_scoped(monkeypatch):
    from fastapi import HTTPException

    from api.routes.finance import price_history
    from hushh_mcp.operons.finance import fetchers

    calls = []

    async def fetch(symbols, *, range_period):
        calls.append((symbols, range_period))
        return [
            {
                "sparkline_points": [{"t": 1762000000, "p": 100}, {"t": 1762086400, "p": 101}],
                "source": "fixture",
                "fetched_at": "2026-11-12T10:00:00Z",
            }
        ]

    monkeypatch.setattr(fetchers, "_fetch_yahoo_quotes", fetch)
    monkeypatch.setattr(market_insights, "market_insights_cache", MarketInsightsCache())
    monkeypatch.setattr(market_insights, "get_market_cache_store_service", lambda: _FakeStore())
    with pytest.raises(HTTPException) as wrong_owner:
        await price_history.get_stock_price_history("owner", "TCS", "other", "IN")
    assert wrong_owner.value.status_code == 403
    with pytest.raises(HTTPException) as invalid:
        await price_history.get_stock_price_history("owner", "UNKNOWN", "owner", "IN")
    assert invalid.value.status_code == 422 and calls == []
    result = await price_history.get_stock_price_history("owner", "TCS", "owner", "IN")
    assert result["currency"] == "INR" and len(result["points"]) == 2
    assert calls == [(["TCS.NS"], "1mo")]


def test_daily_snapshot_keeps_only_real_observations():
    from hushh_mcp.market_data.history import daily_history_snapshot
    from hushh_mcp.market_data.ports import MarketDataUnavailable

    points = [
        {"t": 3, "p": 230},
        {"t": 2, "p": 231},
        {"t": 3, "p": 232},
        {"t": 4, "p": float("nan")},
        {"t": True, "p": 5},
        {"t": 5, "p": -1},
    ]
    assert daily_history_snapshot(points, source="recorded")["points"] == [
        {"t": 2.0, "p": 231.0},
        {"t": 3.0, "p": 232.0},
    ]
    with pytest.raises(MarketDataUnavailable, match="insufficient_observations"):
        daily_history_snapshot(points[:1], source="recorded")
