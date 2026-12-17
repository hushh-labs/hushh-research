"""Public batch market quotes, and the free provider rung it depends on.

Two things are under test here. The route, which is the shared door onto a cache that was always
common — no user in its key, `consent_token` optional on the batch fetcher, "public provider data"
in `fetch_market_data`'s own docstring. And `_fetch_yahoo_quotes`, which had been calling
`v7/finance/quote`: that endpoint now answers 401 to any client without Yahoo credentials, so the
free rung raised on every batch and the failure was invisible behind two keyed providers.
"""

from __future__ import annotations

from datetime import datetime

import httpx
import pytest

from api.routes import market_quotes
from api.routes.finance import market_insights
from hushh_mcp.operons.finance import fetchers
from hushh_mcp.services.market_insights_cache import MarketInsightsCache


@pytest.fixture(autouse=True)
def regular_session_clock(monkeypatch):
    now = datetime.fromisoformat("2026-07-14T14:00:00+00:00").timestamp()
    monkeypatch.setattr(fetchers.time, "time", lambda: now)
    monkeypatch.setattr(market_insights, "time", lambda: now)
    monkeypatch.setattr(fetchers, "_PROVIDER_COOLDOWNS", {})


# ---------------------------------------------------------------------------
# Symbol handling
# ---------------------------------------------------------------------------


def test_symbols_are_upper_cased_deduped_and_keep_the_callers_order():
    assert market_quotes.normalize_symbols(" aapl , MSFT,aapl ") == ["AAPL", "MSFT"]


def test_real_ticker_punctuation_survives_normalisation():
    # The marquee carries international listings and a share class. Stripping "." or "-" would
    # quietly drop Berkshire, Saudi Aramco and the Shanghai listings.
    assert market_quotes.normalize_symbols("BRK-B,2222.SR,601939.SS,^GSPC") == [
        "BRK-B",
        "2222.SR",
        "601939.SS",
        "^GSPC",
    ]


def test_symbols_that_are_not_tickers_are_dropped_before_any_provider_call():
    assert market_quotes.normalize_symbols("AAPL,../etc/passwd,<script>,,A" * 1) == ["AAPL", "A"]


def test_the_symbol_list_is_bounded():
    # A public endpoint that fans out per symbol is an amplifier if it is unbounded.
    over = ",".join(f"SYM{index}" for index in range(200))
    assert len(market_quotes.normalize_symbols(over)) == market_quotes.MAX_SYMBOLS


def test_the_same_set_in_a_different_order_shares_one_cache_entry():
    # Otherwise two callers asking for the same marquee warm two Postgres rows and double the
    # provider traffic the cache exists to prevent.
    assert market_quotes.quotes_cache_key(["AAPL", "MSFT"]) == market_quotes.quotes_cache_key(
        ["MSFT", "AAPL"]
    )
    assert market_quotes.quotes_cache_key(["AAPL"]) != market_quotes.quotes_cache_key(["MSFT"])


def test_the_cache_key_keeps_the_price_sensitive_prefix():
    # `quotes:` is what makes _market_aware_fresh_ttl tighten the window to 120s while the US
    # session is open and relax it to 1800s when it is closed. Lose the prefix, lose the cadence.
    key = market_quotes.quotes_cache_key(["AAPL"])
    assert key.startswith(market_insights.MARKET_PRICE_SENSITIVE_PREFIXES)
    assert market_insights._market_aware_fresh_ttl(key, 600) in {120, 1800}


# ---------------------------------------------------------------------------
# The free provider rung
# ---------------------------------------------------------------------------


def _mock_client(handler):
    """A stand-in for httpx.AsyncClient that serves `handler`.

    The real class is captured here, before monkeypatch replaces the name: a factory that reaches
    for `httpx.AsyncClient` at call time would find its own replacement and recurse.
    """
    real_client = httpx.AsyncClient

    def factory(**kwargs):
        kwargs.pop("transport", None)
        return real_client(transport=httpx.MockTransport(handler), **kwargs)

    return factory


def _chart(symbol: str, price: float, previous_close: float | None) -> dict:
    meta: dict = {"symbol": symbol, "regularMarketPrice": price}
    if previous_close is not None:
        meta["chartPreviousClose"] = previous_close
    return {"chart": {"result": [{"meta": meta}]}}


def test_chart_meta_derives_the_move_from_the_previous_close():
    row = fetchers._parse_yahoo_chart_meta(
        {"symbol": "AAPL", "regularMarketPrice": 332.27, "chartPreviousClose": 326.57}
    )
    assert row["ticker"] == "AAPL"
    assert row["price"] == pytest.approx(332.27)
    assert row["change_percent"] == pytest.approx(1.745, abs=0.01)


def test_chart_meta_preserves_unknown_change_instead_of_a_flat_session():
    row = fetchers._parse_yahoo_chart_meta({"symbol": "X", "regularMarketPrice": 10})
    assert row["change_percent"] is None
    assert row["volume"] is None
    assert row["pe_ratio"] == 0  # Preserve the legacy equity-analysis cache contract.
    assert row["quoted_at"] is None


def test_chart_meta_drops_a_row_with_no_usable_price():
    # A zero price rendered as a quote is the same defect as a random one: plausible and wrong.
    assert fetchers._parse_yahoo_chart_meta({"symbol": "AAPL"}) is None
    assert fetchers._parse_yahoo_chart_meta({"regularMarketPrice": 10}) is None
    assert fetchers._parse_yahoo_chart_meta({"symbol": "^GSPC", "regularMarketPrice": 0}) is None


def test_index_quote_keeps_provider_time_and_delay_separate_from_retrieval():
    row = fetchers._parse_yahoo_chart_meta(
        {
            "symbol": "^RUT",
            "longName": " Russell 2000 Index",
            "regularMarketPrice": 2773.42,
            "chartPreviousClose": 2728.298,
            "regularMarketTime": 1792528217,
            "exchangeDataDelayedBy": 15,
        }
    )
    assert row["company_name"] == "Russell 2000 Index"
    assert row["quoted_at"] == "2026-10-20T20:30:17+00:00"
    assert row["fetched_at"] != row["quoted_at"]
    assert row["is_delayed"] is True
    assert row["quote_delay_minutes"] == 15
    assert row["pe_ratio"] is None
    assert row["change_percent"] == pytest.approx(1.65, abs=0.01)


@pytest.mark.asyncio
async def test_index_batch_keeps_real_candles_and_never_fabricates_missing_points(monkeypatch):
    def handler(request):
        assert request.url.params["interval"] == "5m"
        payload = _chart("^GSPC", 7712.57, 7690.73)
        payload["chart"]["result"][0].update(
            {
                "timestamp": [2, 1, 3, 4],
                "indicators": {"quote": [{"close": [7712.57, 7700, None, 0]}]},
            }
        )
        return httpx.Response(200, json=payload)

    monkeypatch.setattr(httpx, "AsyncClient", _mock_client(handler))
    rows = await fetchers._fetch_yahoo_quotes(["^GSPC"])
    assert rows[0]["sparkline"] == [7700, 7712.57]
    assert rows[0]["sparkline_points"] == [{"t": 1, "p": 7700}, {"t": 2, "p": 7712.57}]


@pytest.mark.asyncio
async def test_daily_history_counts_sessions_instead_of_duplicate_live_bars(monkeypatch):
    base = 1791898200
    timestamps = [base + day * 86400 for day in range(6)]

    def handler(request):
        payload = _chart("XLK", 110, 100)
        chart = payload["chart"]["result"][0]
        chart["meta"]["exchangeTimezoneName"] = "America/New_York"
        chart.update(
            {
                "timestamp": [*timestamps, timestamps[-1] + 3600],
                "indicators": {"quote": [{"close": [100, 102, 104, 106, 108, 109, 110]}]},
            }
        )
        return httpx.Response(200, json=payload)

    monkeypatch.setattr(httpx, "AsyncClient", _mock_client(handler))
    history = await fetchers.fetch_market_session_history(["XLK"])
    assert len(history["XLK"]) == 6
    assert history["XLK"][-1]["p"] == 110
    assert history["XLK"][-2]["p"] == 108


@pytest.mark.asyncio
async def test_batch_uses_the_chart_endpoint_and_not_the_401_quote_endpoint(monkeypatch):
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        symbol = str(request.url).rsplit("/", 1)[-1].split("?")[0]
        return httpx.Response(200, json=_chart(symbol, 10.0, 8.0))

    monkeypatch.setattr(httpx, "AsyncClient", _mock_client(handler))
    rows = await fetchers._fetch_yahoo_quotes(["AAPL", "MSFT"])

    assert {row["ticker"] for row in rows} == {"AAPL", "MSFT"}
    assert all("/v8/finance/chart/" in url for url in seen)
    assert not any("/v7/finance/quote" in url for url in seen)


@pytest.mark.asyncio
async def test_brk_class_quotes_reach_the_public_route_under_each_requested_symbol(
    monkeypatch, isolated_cache, regular_session_clock
):
    requested = ["BRK.B", "BRK-B", "BRK.A", "2222.SR", "RELIANCE.NS", "VOD.L", "BAD"]
    seen = []

    def handler(request):
        symbol = request.url.path.rsplit("/", 1)[-1]
        seen.append(symbol)
        if symbol in ("BRK.B", "BRK.A"):
            return httpx.Response(404)
        # A successful response for a different instrument must never supply BAD's price.
        meta_symbol = "OTHER" if symbol == "BAD" else symbol
        return httpx.Response(200, json=_chart(meta_symbol, 10.0, 8.0))

    monkeypatch.setattr(httpx, "AsyncClient", _mock_client(handler))
    monkeypatch.setattr(fetchers, "_get_cached_market_data", lambda key: None)
    cached_symbols = []
    monkeypatch.setattr(
        fetchers,
        "_set_cached_market_data",
        lambda key, quote, ttl, timestamp: cached_symbols.append(quote["ticker"]),
    )
    monkeypatch.setattr(
        market_quotes, "fetch_market_data_batch", fetchers._legacy_fetch_market_data_batch
    )
    result = await market_quotes.public_market_quotes(symbols=",".join(requested))

    assert [row["symbol"] for row in result["quotes"]] == requested[:-1]
    assert sorted(seen) == sorted(["BRK-B", "BRK-A", "2222.SR", "RELIANCE.NS", "VOD.L", "BAD"])
    assert cached_symbols == requested[:-1]
    assert [row["price"] for row in result["quotes"]] == [10.0] * 6
    assert (await fetchers._fetch_yahoo_quote_fast("BRK.B"))["ticker"] == "BRK.B"


@pytest.mark.asyncio
async def test_one_bad_symbol_does_not_blank_the_batch(monkeypatch):
    def handler(request: httpx.Request) -> httpx.Response:
        if "BAD" in str(request.url):
            return httpx.Response(404, json={})
        return httpx.Response(200, json=_chart("AAPL", 5.0, 4.0))

    monkeypatch.setattr(httpx, "AsyncClient", _mock_client(handler))
    rows = await fetchers._fetch_yahoo_quotes(["AAPL", "BAD"])
    assert [row["ticker"] for row in rows] == ["AAPL"]


@pytest.mark.asyncio
async def test_a_provider_outage_raises_so_the_cooldown_engages(monkeypatch):
    # The caller marks a cooldown from the raised status. Swallowing it would keep hammering a
    # provider that is already rate-limiting us.
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(429, json={})

    monkeypatch.setattr(httpx, "AsyncClient", _mock_client(handler))
    with pytest.raises(httpx.HTTPStatusError):
        await fetchers._fetch_yahoo_quotes(["AAPL"])


@pytest.mark.asyncio
async def test_partial_throttling_keeps_success_and_stops_queued_requests(monkeypatch):
    seen = []

    def handler(request):
        symbol = request.url.path.rsplit("/", 1)[-1]
        seen.append(symbol)
        return (
            httpx.Response(200, json=_chart(symbol, 100, 90))
            if symbol == "AAPL"
            else httpx.Response(429)
        )

    monkeypatch.setattr(fetchers, "_YAHOO_CHART_CONCURRENCY", 1)
    monkeypatch.setattr(httpx, "AsyncClient", _mock_client(handler))
    rows = await fetchers._fetch_yahoo_quotes(["AAPL", "ADBE", "MSFT", "NVDA"])
    assert [row["ticker"] for row in rows] == ["AAPL"]
    assert seen == ["AAPL", "ADBE"]
    assert fetchers._provider_in_cooldown("yahoo_quote_fast:global")
    with pytest.raises(RuntimeError, match="cooldown"):
        await fetchers._fetch_yahoo_quote_fast("NVDA")
    assert seen == ["AAPL", "ADBE"]


# ---------------------------------------------------------------------------
# The route
# ---------------------------------------------------------------------------


class _FakeStore:
    def __init__(self) -> None:
        self.entries: dict = {}

    async def get_entry(self, cache_key: str):
        return self.entries.get(cache_key)

    async def set_entry(self, **kwargs) -> None:
        self.entries[kwargs["cache_key"]] = None


@pytest.fixture()
def isolated_cache(monkeypatch):
    monkeypatch.setattr(market_insights, "get_market_cache_store_service", lambda: _FakeStore())
    monkeypatch.setattr(market_insights, "market_insights_cache", MarketInsightsCache())


@pytest.mark.asyncio
async def test_quotes_are_served_without_a_consent_token(monkeypatch, isolated_cache):
    calls: list[tuple] = []

    async def fake_batch(symbols, user_id, consent_token):
        calls.append((list(symbols), user_id, consent_token))
        return {
            symbol: {"price": 10.0, "change_percent": 1.5, "company_name": symbol}
            for symbol in symbols
        }

    monkeypatch.setattr(market_quotes, "fetch_market_data_batch", fake_batch)
    body = await market_quotes.public_market_quotes(symbols="AAPL,MSFT")

    assert body["success"] is True
    assert [row["symbol"] for row in body["quotes"]] == ["AAPL", "MSFT"]
    # No token, and an audience that does not name a person.
    assert calls[0][2] is None
    assert calls[0][1] == market_quotes.PUBLIC_AUDIENCE


@pytest.mark.asyncio
async def test_a_repeat_request_is_served_from_cache(monkeypatch, isolated_cache):
    count = {"n": 0}

    async def fake_batch(symbols, user_id, consent_token):
        count["n"] += 1
        return {symbol: {"price": 1.0, "change_percent": 0.0} for symbol in symbols}

    monkeypatch.setattr(market_quotes, "fetch_market_data_batch", fake_batch)
    first = await market_quotes.public_market_quotes(symbols="AAPL")
    second = await market_quotes.public_market_quotes(symbols="AAPL")

    assert count["n"] == 1
    assert first["cache"]["hit"] is False
    assert second["cache"]["hit"] is True


@pytest.mark.asyncio
async def test_quote_metadata_and_last_good_price_survive_an_empty_refresh(
    monkeypatch, isolated_cache
):
    quote_time = "2026-07-14T13:55:00+00:00"

    async def available(*_args):
        return {
            "ADBE": {
                "price": 273.0,
                "quoted_at": quote_time,
                "fetched_at": "2026-07-14T14:00:00+00:00",
                "is_stale": False,
            }
        }

    monkeypatch.setattr(market_quotes, "fetch_market_data_batch", available)
    initial = await market_quotes.public_market_quotes(symbols="ADBE")
    assert initial["quotes"][0]["quoted_at"] == quote_time
    assert initial["quotes"][0]["change_pct"] is None
    now = market_insights.time()
    monkeypatch.setattr(market_insights, "time", lambda: now + 300)
    monkeypatch.setattr(fetchers.time, "time", lambda: now + 300)

    async def unavailable(*_args):
        return {}

    monkeypatch.setattr(market_quotes, "fetch_market_data_batch", unavailable)
    retained = await market_quotes.public_market_quotes(symbols="ADBE")
    assert retained["quotes"][0]["price"] == 273
    assert retained["quotes"][0]["quoted_at"] == quote_time
    assert retained["quotes"][0]["is_stale"] is True


@pytest.mark.asyncio
async def test_closed_cold_quote_makes_no_provider_calls(monkeypatch, isolated_cache):
    closed = datetime.fromisoformat("2026-07-18T14:00:00+00:00").timestamp()
    monkeypatch.setattr(market_insights, "time", lambda: closed)
    monkeypatch.setattr(fetchers.time, "time", lambda: closed)
    calls = []

    async def forbidden(*args):
        calls.append(args)
        raise AssertionError("closed market must not fetch quotes")

    monkeypatch.setattr(market_quotes, "fetch_market_data_batch", forbidden)
    with pytest.raises(Exception) as error:
        await market_quotes.public_market_quotes(symbols="ADBE")
    assert error.value.status_code == 503
    assert not calls


@pytest.mark.asyncio
async def test_nested_provider_stale_batch_is_not_relabelled_fresh(monkeypatch, isolated_cache):
    from hushh_mcp.services import market_provider_cache
    from hushh_mcp.services.market_data_provider import MarketDataRequest
    from tests.helpers.market_public_cache import _FakeStore as ProviderStore

    monkeypatch.setattr(market_provider_cache, "market_insights_cache", MarketInsightsCache())
    store = ProviderStore()
    monkeypatch.setattr(market_provider_cache, "get_market_cache_store_service", lambda: store)
    now = [market_insights.time()]
    monkeypatch.setattr(fetchers.time, "time", lambda: now[0])
    monkeypatch.setattr(market_insights, "time", lambda: now[0])
    failing = False
    observed = "2026-07-14T13:55:00+00:00"

    async def fetch():
        if failing:
            raise RuntimeError("provider offline")
        return {"ADBE": {"price": 273, "quoted_at": observed, "is_stale": False}}

    async def batch(symbols, *_args):
        return await market_provider_cache.cached_market_provider_read(
            MarketDataRequest("quotes", tuple(symbols)),
            provider_identity="test-provider",
            fetcher=fetch,
        )

    monkeypatch.setattr(market_quotes, "fetch_market_data_batch", batch)
    assert (await market_quotes.public_market_quotes(symbols="ADBE"))["quotes"][0][
        "is_stale"
    ] is False
    now[0] += 300
    failing = True
    retained = (await market_quotes.public_market_quotes(symbols="ADBE"))["quotes"][0]
    assert retained["price"] == 273 and retained["quoted_at"] == observed
    assert retained["is_stale"] is True
    assert (
        market_insights.market_insights_cache.peek(
            market_quotes.quotes_cache_key(["ADBE"])
        ).fetched_at
        == now[0]
    )


@pytest.mark.asyncio
async def test_a_symbol_with_no_price_is_omitted_rather_than_zero_filled(
    monkeypatch, isolated_cache
):
    # A rendered zero is indistinguishable from a real one, which is how a strip ends up lying.
    async def fake_batch(symbols, user_id, consent_token):
        return {"AAPL": {"price": 10.0}, "MSFT": {"price": 0}}

    monkeypatch.setattr(market_quotes, "fetch_market_data_batch", fake_batch)
    body = await market_quotes.public_market_quotes(symbols="AAPL,MSFT")
    assert [row["symbol"] for row in body["quotes"]] == ["AAPL"]
    assert body["requested"] == 2
    assert body["count"] == 1


@pytest.mark.asyncio
async def test_a_request_with_no_usable_symbol_is_rejected_before_any_provider_call(
    monkeypatch, isolated_cache
):
    async def fake_batch(symbols, user_id, consent_token):  # pragma: no cover - must not run
        raise AssertionError("provider must not be called")

    monkeypatch.setattr(market_quotes, "fetch_market_data_batch", fake_batch)
    with pytest.raises(Exception) as excinfo:
        await market_quotes.public_market_quotes(symbols="<script>,../etc")
    assert getattr(excinfo.value, "status_code", None) == 400


@pytest.mark.asyncio
async def test_company_facts_dont_inherit_price_cache_placeholders(monkeypatch):
    from types import SimpleNamespace

    import yfinance

    monkeypatch.setattr(
        yfinance,
        "Ticker",
        lambda _symbol, **_kwargs: SimpleNamespace(
            info={
                "currentPrice": 200,
                "marketCap": 3_000_000_000,
                "trailingPE": 28.5,
                "priceToBook": 9.2,
                "debtToEquity": 42,
                "longBusinessSummary": "A public company description.",
                "mostRecentQuarter": 1782518400,
            }
        ),
    )
    facts = await fetchers.fetch_market_company_facts("AAPL")
    assert facts["market_cap"] == 3_000_000_000
    assert facts["pe_ratio"] == 28.5
    assert facts["pb_ratio"] == 9.2
    assert facts["debt_to_equity"] == 0.42
    assert facts["financial_period_end"] == "2026-06-27"
    assert facts["summary"] == "A public company description."


@pytest.mark.asyncio
async def test_listing_profile_without_price_keeps_native_currency_and_reported_facts(monkeypatch):
    from types import SimpleNamespace

    import yfinance

    info = {
        "symbol": "ETERNAL.NS",
        "currency": "INR",
        "financialCurrency": "USD",
        "marketCap": 1_250_000_000,
        "longBusinessSummary": "Provider company profile.",
    }
    monkeypatch.setattr(yfinance, "Ticker", lambda *args, **kwargs: SimpleNamespace(info=info))
    facts = await fetchers.fetch_market_company_facts("ETERNAL.NS")
    assert facts["currency"] == "INR"
    assert facts["market_cap"] == 1_250_000_000
    assert facts["summary"] == "Provider company profile."
    assert facts["debt_to_equity"] is None
    assert facts["financial_period_end"] is None
    with pytest.raises(RuntimeError, match="yfinance_invalid_quote"):
        await fetchers._fetch_yfinance_quote("ETERNAL.NS")
    with pytest.raises(RuntimeError, match="yfinance_symbol_mismatch"):
        await fetchers.fetch_market_company_facts("SBILIFE.NS")


@pytest.mark.asyncio
async def test_closed_quote_replays_observed_bar_with_postgres_cache_age(
    monkeypatch, isolated_cache
):
    from hushh_mcp.services import market_provider_cache, market_refresh_policy
    from tests.helpers.market_public_cache import _FakeEntry, _FakeStore

    now = datetime.fromisoformat("2026-07-18T14:00:00+00:00")
    observed = datetime.fromisoformat("2026-07-17T20:00:00+00:00")
    stored = datetime.fromisoformat("2026-07-17T22:00:00+00:00")

    class FrozenDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return now

    monkeypatch.setattr(market_quotes, "datetime", FrozenDateTime)
    monkeypatch.setattr(market_refresh_policy, "datetime", FrozenDateTime)
    monkeypatch.setattr(market_insights, "time", now.timestamp)
    monkeypatch.setattr(fetchers.time, "time", now.timestamp)
    monkeypatch.setattr(market_provider_cache, "market_insights_cache", MarketInsightsCache())
    store = _FakeStore()
    store.entries["stock_history:v1:ADBE:1mo"] = _FakeEntry(
        {
            "retrieved_at": "2026-07-17T21:00:00+00:00",
            "points": [
                {"t": 1e20, "p": 999},
                {"t": observed.timestamp(), "p": 105},
                {"t": observed.timestamp() - 86400, "p": 100},
            ],
        },
        stored.timestamp(),
        stored.timestamp(),
        now.timestamp() + 86400,
    )
    monkeypatch.setattr(market_quotes, "get_market_cache_store_service", lambda: store)
    monkeypatch.setattr(market_insights, "get_market_cache_store_service", lambda: store)

    async def no_live_request(*args):
        pytest.fail("A closed market must use the saved quote")

    monkeypatch.setattr(market_quotes, "fetch_market_data_batch", no_live_request)
    result = await market_quotes.public_market_quotes(symbols="ADBE")
    assert result["cache"] == {"tier": "postgres", "hit": True, "age_seconds": 57600}
    row = result["quotes"][0]
    assert row["price"] == 105
    assert row["change_pct"] == 5
    assert row["as_of"] == row["quoted_at"] == observed.isoformat()
    assert row["is_stale"] is True


@pytest.mark.asyncio
async def test_live_quote_mode_uses_fast_key_and_forwards_index_sparklines(
    monkeypatch, isolated_cache
):
    live_key = market_quotes.quotes_cache_key(["^GSPC", "AAPL"], live=True)
    batch_key = market_quotes.quotes_cache_key(["^GSPC", "AAPL"], live=False)
    assert live_key != batch_key
    assert live_key.startswith(market_insights.MARKET_PRICE_SENSITIVE_PREFIXES)

    async def fake_batch(symbols, user_id, consent_token):
        return {
            "^GSPC": {
                "price": 7082.5,
                "change_percent": -2.41,
                "sparkline": [7250.0, 7082.5],
                "sparkline_points": [
                    {"t": 1791000000, "p": 7250.0},
                    {"t": 1791000300, "p": 7082.5},
                ],
            },
            "AAPL": {"price": 344.25, "change_percent": -2.27},
        }

    monkeypatch.setattr(market_quotes, "fetch_market_data_batch", fake_batch)
    result = await market_quotes.public_market_quotes(symbols="^GSPC,AAPL", live=True)
    assert result["success"] is True
    assert result["quotes"][0]["symbol"] == "^GSPC"
    assert result["quotes"][0]["sparkline"] == [7250.0, 7082.5]
    assert len(result["quotes"][0]["sparkline_points"]) == 2
    assert "sparkline" not in result["quotes"][1]


@pytest.mark.asyncio
async def test_intraday_1d_stock_history_uses_fast_quote_aware_cache_and_2m_interval(
    monkeypatch, isolated_cache
):
    from api.routes.finance import price_history

    async def fake_intraday(symbol: str, *, require_us_listing: bool = False):
        assert symbol == "AAPL"
        return {
            "points": [
                {"t": 1791000000.0, "p": 345.10},
                {"t": 1791000120.0, "p": 344.80},
                {"t": 1791000240.0, "p": 344.25},
            ],
            "retrieved_at": "2026-10-22T15:04:00+00:00",
            "source": "Yahoo Chart (Intraday)",
        }

    monkeypatch.setattr(price_history, "_fetch_intraday_session_history", fake_intraday)
    res = await price_history.get_stock_price_history(
        user_id="user_123",
        symbol="AAPL",
        firebase_uid="user_123",
        market="US",
        period="1d",
    )
    assert res["symbol"] == "AAPL"
    assert res["currency"] == "USD"
    assert res["interval"] == "2m"
    assert res["source"] == "Yahoo Chart (Intraday)"
    assert len(res["points"]) == 3
    assert res["points"][-1]["p"] == 344.25
