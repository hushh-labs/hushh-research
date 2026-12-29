# hushh_mcp/operons/finance/fetchers.py

"""
Kai Fetcher Operons

External data retrieval with per-source consent validation.
Each fetcher validates a specific consent token scope for the data source.

Runtime provider priority (for realtime market/news flows):
1) Finnhub
2) PMP (Financial Modeling Prep)
3) Existing free/public fallbacks (NewsAPI/Google RSS, yfinance/Yahoo)
"""

import asyncio
import logging
import math
import os
import sys
import threading
import time
import urllib.parse
import weakref
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from typing import Any, Dict, List

import httpx
from defusedxml import ElementTree as DefusedET

from hushh_mcp.consent.token import validate_token
from hushh_mcp.constants import ConsentScope
from hushh_mcp.market_data.http_pool import market_http_client
from hushh_mcp.market_data.runtime import get_market_runtime
from hushh_mcp.market_data.yahoo_chart import add_chart_history, yahoo_listing_symbol
from hushh_mcp.observability.market_provider_calls import record_provider_url
from hushh_mcp.services.fmp_call_budget import is_budget_critical, record_fmp_call
from hushh_mcp.services.market_refresh_policy import (
    US_MARKET_OPEN_CACHE_TTL_SECONDS,
    ensure_market_price_request_allowed,
    infer_symbol_exchange,
    provider_negative_quote_ttl_seconds,
    provider_quote_cache_ttl_seconds,
    us_market_session_opened_at,
)
from hushh_mcp.types import UserID


async def record_provider_request(request: httpx.Request) -> None:
    ensure_market_price_request_allowed()
    record_provider_url(str(request.url))


logger = logging.getLogger(__name__)
_PROVIDER_COOLDOWNS: dict[str, float] = {}
_PROVIDER_COOLDOWNS_LOCK = threading.RLock()
_PROVIDER_COOLDOWNS_MAX = max(
    1,
    int(os.getenv("KAI_PROVIDER_COOLDOWNS_MAX", "1000") or "1000"),
)
_PROVIDER_COOLDOWN_BY_STATUS: dict[int, int] = {
    401: 15 * 60,
    402: 15 * 60,
    403: 10 * 60,
    404: 20 * 60,
    429: 5 * 60,
}


@dataclass(frozen=True)
class _MarketDataCacheEntry:
    expires_at: float
    fetched_at: float
    payload: Dict[str, Any]


_MARKET_DATA_CACHE: dict[str, _MarketDataCacheEntry] = {}
_MARKET_DATA_LOCKS: dict[str, asyncio.Lock] = {}
_MARKET_DATA_CACHE_LOCK = threading.RLock()
_MARKET_DATA_CACHE_MAX = max(
    1,
    int(os.getenv("KAI_MARKET_DATA_CACHE_MAX", "5000") or "5000"),
)
_MARKET_DATA_LOCKS_MAX = max(
    1,
    int(os.getenv("KAI_MARKET_DATA_LOCKS_MAX", "10000") or "10000"),
)
_MARKET_DATA_CACHE_TTL_SECONDS = max(
    60,
    int(os.getenv("KAI_MARKET_DATA_CACHE_TTL_SECONDS", "600") or "600"),
)
_YFINANCE_TIMEOUT_COOLDOWN_SECONDS = max(
    60,
    int(os.getenv("KAI_YFINANCE_TIMEOUT_COOLDOWN_SECONDS", "180") or "180"),
)
_YAHOO_FAST_TIMEOUT_SECONDS = max(
    3.0,
    float(os.getenv("KAI_YAHOO_FAST_TIMEOUT_SECONDS", "8") or "8"),
)
_YAHOO_FAST_TIMEOUT_COOLDOWN_SECONDS = max(
    60,
    int(os.getenv("KAI_YAHOO_FAST_TIMEOUT_COOLDOWN_SECONDS", "180") or "180"),
)
# The chart endpoint takes one symbol per request, so a batch fans out. Bounded so a 27-symbol
# marquee finishes quickly without arriving at Yahoo as a burst.
_YAHOO_CHART_CONCURRENCY = max(
    1,
    int(os.getenv("KAI_YAHOO_CHART_CONCURRENCY", "6") or "6"),
)
_FINNHUB_CONCURRENCY = max(
    1,
    int(os.getenv("KAI_FINNHUB_CONCURRENCY", "8") or "8"),
)
_PMP_CONCURRENCY = max(
    1,
    int(os.getenv("KAI_PMP_CONCURRENCY", "3") or "3"),
)
_SEC_EDGAR_CONCURRENCY = max(
    1,
    int(os.getenv("KAI_SEC_EDGAR_CONCURRENCY", "5") or "5"),
)

_LOOP_PROVIDER_SEMAPHORES: weakref.WeakKeyDictionary[
    asyncio.AbstractEventLoop, dict[str, asyncio.Semaphore]
] = weakref.WeakKeyDictionary()
_NEGATIVE_QUOTE_CACHE: dict[str, float] = {}
_NEGATIVE_QUOTE_CACHE_LOCK = threading.RLock()
_NEGATIVE_QUOTE_CACHE_MAX = 2000


def _get_provider_semaphore(provider_name: str, limit: int) -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    sems = _LOOP_PROVIDER_SEMAPHORES.get(loop)
    if sems is None:
        sems = {}
        _LOOP_PROVIDER_SEMAPHORES[loop] = sems
    key = f"{provider_name}:{limit}"
    sem = sems.get(key)
    if sem is None:
        sem = asyncio.Semaphore(max(1, int(limit)))
        sems[key] = sem
    return sem


def _parse_retry_after_seconds(response: httpx.Response | None) -> int | None:
    if response is None:
        return None
    headers = getattr(response, "headers", None)
    if not headers:
        return None
    raw_retry = headers.get("Retry-After")
    if raw_retry:
        cleaned = str(raw_retry).strip()
        if cleaned.isdigit():
            return max(1, min(3600, int(cleaned)))
        try:
            dt = parsedate_to_datetime(cleaned)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            delta = math.ceil((dt - datetime.now(timezone.utc)).total_seconds())
            if delta > 0:
                return min(3600, delta)
        except Exception:  # noqa: BLE001
            pass
    raw_reset = headers.get("X-RateLimit-Reset")
    if raw_reset:
        cleaned_reset = str(raw_reset).strip()
        try:
            reset_val = float(cleaned_reset)
            now_ts = time.time()
            delta = (
                math.ceil(reset_val - now_ts) if reset_val > 1_000_000_000 else math.ceil(reset_val)
            )
            if delta > 0:
                return min(3600, delta)
        except ValueError:
            pass
    return None


def _is_symbol_negatively_cached(symbol: str) -> bool:
    now = time.time()
    with _NEGATIVE_QUOTE_CACHE_LOCK:
        until = _NEGATIVE_QUOTE_CACHE.get(symbol)
        if until is None:
            return False
        if until <= now:
            _NEGATIVE_QUOTE_CACHE.pop(symbol, None)
            return False
        return True


def _mark_symbol_negative_quote(symbol: str) -> None:
    ttl = provider_negative_quote_ttl_seconds()
    now = time.time()
    with _NEGATIVE_QUOTE_CACHE_LOCK:
        if len(_NEGATIVE_QUOTE_CACHE) >= _NEGATIVE_QUOTE_CACHE_MAX:
            expired = [k for k, v in _NEGATIVE_QUOTE_CACHE.items() if v <= now]
            for k in expired:
                _NEGATIVE_QUOTE_CACHE.pop(k, None)
            while len(_NEGATIVE_QUOTE_CACHE) >= _NEGATIVE_QUOTE_CACHE_MAX:
                _NEGATIVE_QUOTE_CACHE.pop(next(iter(_NEGATIVE_QUOTE_CACHE)), None)
        _NEGATIVE_QUOTE_CACHE[symbol] = now + ttl


def _drop_expired_provider_cooldowns_locked(now: float) -> None:
    expired_keys = [key for key, until in _PROVIDER_COOLDOWNS.items() if until <= now]
    for key in expired_keys:
        _PROVIDER_COOLDOWNS.pop(key, None)


def _provider_in_cooldown(key: str) -> bool:
    now = time.time()
    with _PROVIDER_COOLDOWNS_LOCK:
        until = _PROVIDER_COOLDOWNS.get(key)
        if until is None:
            return False
        if until <= now:
            _PROVIDER_COOLDOWNS.pop(key, None)
            return False
        return True


def _set_provider_cooldown(key: str, duration_seconds: int) -> None:
    if duration_seconds <= 0:
        return
    now = time.time()
    with _PROVIDER_COOLDOWNS_LOCK:
        _drop_expired_provider_cooldowns_locked(now)
        if key not in _PROVIDER_COOLDOWNS:
            while len(_PROVIDER_COOLDOWNS) >= _PROVIDER_COOLDOWNS_MAX:
                _PROVIDER_COOLDOWNS.pop(next(iter(_PROVIDER_COOLDOWNS)), None)
        _PROVIDER_COOLDOWNS[key] = now + int(duration_seconds)


def _mark_provider_cooldown(
    key: str,
    status_code: int | None,
    *,
    response: httpx.Response | None = None,
    symbol: str | None = None,
) -> None:
    if status_code is None:
        return
    code = int(status_code)
    # Never let a single unknown/delisted symbol's 404 blacklist a global provider key.
    target_key = key
    if code == 404 and key.endswith(":global") and symbol:
        provider_prefix = key.split(":", 1)[0]
        target_key = f"{provider_prefix}:not_found:{symbol.upper().strip()}"
    retry_after = _parse_retry_after_seconds(response) if code == 429 else None
    duration = retry_after or _PROVIDER_COOLDOWN_BY_STATUS.get(code)
    if not duration:
        return
    _set_provider_cooldown(target_key, duration)


def _mark_provider_cooldown_for_duration(key: str, duration_seconds: int) -> None:
    _set_provider_cooldown(key, duration_seconds)


def _provider_cooldown_key(provider_name: str, symbol: str) -> str | None:
    if provider_name == "yfinance":
        return f"yfinance:{symbol}"
    if provider_name == "yahoo_quote_fast":
        return "yahoo_quote_fast:global"
    if provider_name == "finnhub":
        return "finnhub:global"
    if provider_name == "pmp":
        return "pmp:global"
    return None


def _provider_symbol_not_found(provider_name: str, symbol: str) -> bool:
    return _provider_in_cooldown(f"{provider_name}:not_found:{symbol.upper().strip()}")


def _market_data_cache_key(symbol: str, *, finnhub_enabled: bool, pmp_enabled: bool) -> str:
    return f"{symbol}|fh:{int(finnhub_enabled)}|pmp:{int(pmp_enabled)}"


def _get_market_data_lock(cache_key: str) -> asyncio.Lock:
    with _MARKET_DATA_CACHE_LOCK:
        lock = _MARKET_DATA_LOCKS.get(cache_key)
        if lock is None:
            now = time.time()
            stale_keys = []
            for key, existing_lock in _MARKET_DATA_LOCKS.items():
                cached = _MARKET_DATA_CACHE.get(key)
                expired = cached is not None and cached.expires_at <= now
                if not existing_lock.locked() and (cached is None or expired):
                    stale_keys.append(key)
            for key in stale_keys:
                _MARKET_DATA_LOCKS.pop(key, None)
                cached = _MARKET_DATA_CACHE.get(key)
                if cached is not None and cached.expires_at <= now:
                    _MARKET_DATA_CACHE.pop(key, None)
            while len(_MARKET_DATA_LOCKS) >= _MARKET_DATA_LOCKS_MAX:
                evicted = False
                for key, existing_lock in list(_MARKET_DATA_LOCKS.items()):
                    if not existing_lock.locked():
                        _MARKET_DATA_LOCKS.pop(key, None)
                        evicted = True
                        break
                if not evicted:
                    break
            lock = asyncio.Lock()
            _MARKET_DATA_LOCKS[cache_key] = lock
        return lock


def _get_cached_market_data(cache_key: str) -> Dict[str, Any] | None:
    now = time.time()
    opened_at = us_market_session_opened_at(datetime.fromtimestamp(now, tz=timezone.utc))
    with _MARKET_DATA_CACHE_LOCK:
        cached = _MARKET_DATA_CACHE.get(cache_key)
        if not cached:
            return None
        if cached.expires_at <= now or (
            opened_at is not None
            and (
                cached.fetched_at < opened_at
                or now - cached.fetched_at >= US_MARKET_OPEN_CACHE_TTL_SECONDS
            )
        ):
            _MARKET_DATA_CACHE.pop(cache_key, None)
            return None
        return dict(cached.payload)


def _drop_expired_market_data_locked(now: float) -> None:
    expired_keys = [key for key, cached in _MARKET_DATA_CACHE.items() if cached.expires_at <= now]
    for key in expired_keys:
        _MARKET_DATA_CACHE.pop(key, None)


def _set_cached_market_data(
    cache_key: str, payload: Dict[str, Any], ttl_seconds: int, requested_at: float | None = None
) -> None:
    ttl = max(60, int(ttl_seconds))
    with _MARKET_DATA_CACHE_LOCK:
        now = time.time()
        if cache_key not in _MARKET_DATA_CACHE:
            _drop_expired_market_data_locked(now)
            while len(_MARKET_DATA_CACHE) >= _MARKET_DATA_CACHE_MAX:
                _MARKET_DATA_CACHE.pop(next(iter(_MARKET_DATA_CACHE)), None)
        # A request spanning the opening must not make a pre-open quote look
        # newly fetched merely because its response arrived after 09:30.
        _MARKET_DATA_CACHE[cache_key] = _MarketDataCacheEntry(
            now + ttl, now if requested_at is None else requested_at, dict(payload)
        )


class RealtimeDataUnavailable(RuntimeError):
    """Raised when a required realtime external signal is unavailable."""

    code = "REALTIME_DATA_UNAVAILABLE"

    def __init__(self, source: str, detail: str, *, retryable: bool = True):
        super().__init__(detail)
        self.source = source
        self.detail = detail
        self.retryable = retryable

    def to_payload(self) -> Dict[str, Any]:
        return {
            "code": self.code,
            "source": self.source,
            "detail": self.detail,
            "retryable": self.retryable,
        }


_HUB_PUBLIC_QUOTE_TIMEOUT = httpx.Timeout(connect=2.5, read=4.0, write=3.0, pool=2.5)


def _normalize_hub_public_quote_row(row: Any) -> Dict[str, Any] | None:
    """Normalize one public `/api/market/quotes` row without fabricating missing metrics."""
    if not isinstance(row, dict):
        return None
    symbol = str(row.get("symbol") or row.get("ticker") or "").strip().upper()
    if not symbol:
        return None
    raw_price = row.get("price")
    if (
        isinstance(raw_price, bool)
        or not isinstance(raw_price, (int, float))
        or not math.isfinite(float(raw_price))
        or float(raw_price) <= 0
    ):
        return None

    # Prefer `change_pct` (preserves None for unknown change) over zero-filled `change_percent`.
    raw_change = row.get("change_pct") if "change_pct" in row else row.get("change_percent")
    if (
        isinstance(raw_change, bool)
        or not isinstance(raw_change, (int, float))
        or not math.isfinite(float(raw_change))
    ):
        change_percent: float | None = None
    else:
        change_percent = float(raw_change)

    now_iso = datetime.now(timezone.utc).isoformat()
    as_of = str(row.get("as_of") or row.get("quoted_at") or "").strip() or None
    absent_fundamental = None if symbol.startswith("^") else 0
    return {
        "ticker": symbol,
        "symbol": symbol,
        "price": float(raw_price),
        "change_percent": change_percent,
        **(
            {"currency": str(row["currency"]).strip().upper()[:12]}
            if isinstance(row.get("currency"), str) and row["currency"].strip()
            else {}
        ),
        "volume": None,
        "market_cap": absent_fundamental,
        "pe_ratio": absent_fundamental,
        "pb_ratio": absent_fundamental,
        "dividend_yield": absent_fundamental,
        "company_name": str(row.get("company_name") or symbol).strip(),
        "sector": "Unknown",
        "industry": "Unknown",
        "source": str(row.get("source") or "Hub Market Cache").strip(),
        "instrument_type": str(
            row.get("instrument_type") or ("INDEX" if symbol.startswith("^") else "EQUITY")
        ),
        "fetched_at": as_of or now_iso,
        "quoted_at": as_of,
        "market_state": row.get("market_state"),
        "is_delayed": bool(row.get("is_delayed", False)),
        "ttl_seconds": 60,
        "is_stale": bool(row.get("is_stale", False)),
    }


async def _fetch_hub_public_quotes(
    symbols: List[str],
    *,
    live: bool = False,
    force_refresh: bool = False,
) -> Dict[str, Dict[str, Any]]:
    """Read public shared L1/L2 quotes from the Hub inside Private Pods (zero PII/identity).

    Private Pods hold no Postgres credentials and no paid Finnhub/FMP API keys.
    The Hub's `/api/market/quotes` route is deliberately public and zero-consent,
    serving the shared L1/L2 Postgres cache (including last-close replays when
    US markets are closed) using only the requested ticker symbols.
    """
    from hushh_mcp.runtime_settings import pod_mode
    from hushh_mcp.services.pod_hub_client import hub_base_url

    if not pod_mode():
        return {}
    base = hub_base_url()
    if not base:
        return {}
    normalized = list(
        dict.fromkeys(str(sym or "").strip().upper() for sym in symbols if str(sym or "").strip())
    )[:50]
    if not normalized:
        return {}

    url = f"{base}/api/market/quotes"
    headers = {"User-Agent": "Hushh-Research/1.0 (eng@hush1one.com)"}
    params: dict[str, str] = {"symbols": ",".join(normalized)}
    if live:
        params["live"] = "true"
    if force_refresh:
        params["refresh"] = "true"
    try:
        async with market_http_client(
            profile="hub_public_quotes",
            timeout=_HUB_PUBLIC_QUOTE_TIMEOUT,
            headers=headers,
            client_cls=httpx.AsyncClient,
        ) as client:
            res = await client.get(url, params=params)
        if res.status_code != 200:
            logger.debug(
                "[Market Data Fetcher] Hub public quotes returned HTTP %s for %d symbols",
                res.status_code,
                len(normalized),
            )
            return {}
        payload = res.json() or {}
    except Exception as exc:  # noqa: BLE001 - fail soft to keyless fallback
        logger.debug("[Market Data Fetcher] Hub public quotes unavailable: %s", type(exc).__name__)
        return {}

    rows = payload.get("quotes") if isinstance(payload, dict) else None
    if not isinstance(rows, list):
        return {}
    resolved: Dict[str, Dict[str, Any]] = {}
    for row in rows:
        parsed = _normalize_hub_public_quote_row(row)
        if parsed and parsed["ticker"] not in resolved:
            resolved[parsed["ticker"]] = parsed
    return resolved


async def _fetch_hub_public_quote(ticker: str) -> Dict[str, Any]:
    """Single-ticker wrapper over `_fetch_hub_public_quotes` for the pod provider ladder."""
    symbol = ticker.upper().strip()
    resolved = await _fetch_hub_public_quotes([symbol])
    return resolved.get(symbol, {})


async def _fetch_yahoo_quote_fast(ticker: str) -> Dict[str, Any]:
    """Use the same public chart transport and provider quote time as batch reads."""
    if _provider_in_cooldown("yahoo_quote_fast:global"):
        raise RuntimeError("yahoo_quote_fast_provider_cooldown")
    symbol = ticker.upper().strip()
    try:
        rows = await asyncio.wait_for(
            _fetch_yahoo_quotes([symbol]), timeout=_YAHOO_FAST_TIMEOUT_SECONDS
        )
    except asyncio.TimeoutError as exc:
        _mark_provider_cooldown_for_duration(
            "yahoo_quote_fast:global", _YAHOO_FAST_TIMEOUT_COOLDOWN_SECONDS
        )
        raise RuntimeError("yahoo_quote_fast_timeout") from exc
    except httpx.HTTPStatusError as exc:
        _mark_provider_cooldown("yahoo_quote_fast:global", exc.response.status_code)
        raise
    return next((row for row in rows if row.get("ticker") == symbol), {})


def _parse_google_news_rss(xml_text: str, ticker: str) -> List[Dict[str, Any]]:
    """Parse Google News RSS payload into normalized article dictionaries."""
    if not xml_text.strip():
        return []

    try:
        root = DefusedET.fromstring(xml_text)
    except DefusedET.ParseError:
        logger.warning("Skipping malformed Google News RSS payload for %s", ticker)
        return []
    items: list[Dict[str, Any]] = []
    for item in root.findall(".//item"):
        title = (item.findtext("title") or "").strip()
        link = (item.findtext("link") or "").strip()
        published_at = (item.findtext("pubDate") or "").strip()
        source_name = "Google News"
        source_node = item.find("source")
        if source_node is not None and (source_node.text or "").strip():
            source_name = (source_node.text or "").strip()

        if not title or not link:
            continue

        # Strip redundant trailing " - Publisher" suffix that Google News appends.
        if source_name and source_name != "Google News":
            suffix = f" - {source_name}"
            if title.endswith(suffix) and len(title) > len(suffix) + 8:
                title = title[: -len(suffix)].strip()

        items.append(
            {
                "title": title,
                "description": None,
                "url": link,
                "publishedAt": published_at or None,
                "source": {
                    "name": source_name,
                    "url": source_node.get("url") if source_node is not None else None,
                },
                "provider": "google_news_rss",
            }
        )
    return items


async def fetch_yahoo_finance_news(query: str, *, news_count: int = 15) -> List[Dict[str, Any]]:
    """Fetch public market/ticker headlines with publisher metadata and thumbnails from Yahoo Finance."""
    cleaned_query = str(query or "").strip()
    if not cleaned_query:
        return []
    if _provider_in_cooldown("yahoo_news:global"):
        return []

    timeout = httpx.Timeout(connect=3.5, read=6.0, write=6.0, pool=3.5)
    headers = {
        "User-Agent": "Mozilla/5.0 (compatible; Hushh-Research/1.0)",
        "Accept": "application/json",
    }
    params = {
        "q": cleaned_query,
        "quotesCount": "0",
        "newsCount": str(max(1, min(int(news_count), 30))),
        "enableFuzzyQuery": "false",
    }
    try:
        async with market_http_client(
            profile="yahoo_news",
            timeout=timeout,
            headers=headers,
            client_cls=httpx.AsyncClient,
        ) as client:
            res = await client.get(
                "https://query1.finance.yahoo.com/v1/finance/search",
                params=params,
            )
            if res.status_code == 429 or res.status_code >= 500:
                _mark_provider_cooldown("yahoo_news:global", res.status_code)
            res.raise_for_status()
            payload = res.json() or {}
    except Exception as exc:
        logger.debug("[Yahoo News] Fetch skipped for %s: %s", cleaned_query, exc)
        return []

    articles: list[Dict[str, Any]] = []
    if not isinstance(payload, dict) or not isinstance(payload.get("news"), list):
        return []
    for row in payload["news"]:
        if not isinstance(row, dict):
            continue
        title = str(row.get("title") or "").strip()
        url = str(row.get("link") or "").strip()
        if not title or not url:
            continue
        image_url: str | None = None
        thumbnail = row.get("thumbnail")
        if isinstance(thumbnail, dict):
            resolutions = thumbnail.get("resolutions") or []
            if isinstance(resolutions, list) and resolutions:
                # Prefer a medium-width crisp thumbnail (<= 640px) when available.
                preferred = sorted(
                    (
                        item
                        for item in resolutions
                        if isinstance(item, dict) and str(item.get("url") or "").startswith("http")
                    ),
                    key=lambda item: abs(int(item.get("width") or 400) - 420),
                )
                if preferred:
                    image_url = str(preferred[0]["url"]).strip()
        related = [
            str(sym).strip().upper()
            for sym in (row.get("relatedTickers") or [])
            if isinstance(sym, str) and str(sym).strip()
        ]
        publisher = str(row.get("publisher") or "Yahoo Finance").strip() or "Yahoo Finance"
        published_at = _quote_time_iso(row.get("providerPublishTime"))
        articles.append(
            {
                "title": title,
                "description": None,
                "url": url,
                "publishedAt": published_at,
                "source": {"name": publisher},
                "provider": "yahoo_finance",
                "image_url": image_url,
                "related_tickers": related[:6],
            }
        )
    return articles


def _newsapi_key() -> str:
    return (os.getenv("NEWSAPI_KEY") or "").strip()


def _finnhub_api_key() -> str:
    return (os.getenv("FINNHUB_API_KEY") or "").strip()


def _pmp_api_key() -> str:
    # Support both explicit aliases.
    return (os.getenv("PMP_API_KEY") or os.getenv("FMP_API_KEY") or "").strip()


async def _fetch_newsapi_articles(ticker: str, days_back: int) -> List[Dict[str, Any]]:
    api_key = _newsapi_key()
    if not api_key:
        return []

    since = (datetime.utcnow() - timedelta(days=max(1, days_back))).date().isoformat()
    params = {
        "q": f"{ticker} stock",
        "sortBy": "publishedAt",
        "language": "en",
        "pageSize": "25",
        "from": since,
        "apiKey": api_key,
    }
    timeout = httpx.Timeout(connect=4.0, read=8.0, write=8.0, pool=4.0)
    async with market_http_client(
        profile="newsapi",
        timeout=timeout,
        price_request_hook=record_provider_request,
        client_cls=httpx.AsyncClient,
    ) as client:
        res = await client.get("https://newsapi.org/v2/everything", params=params)
        res.raise_for_status()
        payload = res.json() or {}
        rows = payload.get("articles") or []
        articles: list[Dict[str, Any]] = []
        for row in rows:
            title = str(row.get("title") or "").strip()
            url = str(row.get("url") or "").strip()
            if not title or not url:
                continue
            articles.append(
                {
                    "title": title,
                    "description": str(row.get("description") or "").strip(),
                    "url": url,
                    "publishedAt": row.get("publishedAt") or None,
                    "source": {"name": str((row.get("source") or {}).get("name") or "NewsAPI")},
                    "provider": "newsapi",
                    "image_url": row.get("urlToImage"),
                }
            )
        return articles


async def _fetch_google_news_rss(ticker: str, days_back: int) -> List[Dict[str, Any]]:
    query = urllib.parse.quote_plus(f"{ticker} stock when:{max(1, days_back)}d")
    url = f"https://news.google.com/rss/search?q={query}&hl=en-US&gl=US&ceid=US:en"
    timeout = httpx.Timeout(connect=4.0, read=8.0, write=8.0, pool=4.0)
    headers = {"User-Agent": "Hushh-Research/1.0 (eng@hush1one.com)"}
    async with market_http_client(
        profile="google_news_rss",
        timeout=timeout,
        headers=headers,
        price_request_hook=record_provider_request,
        client_cls=httpx.AsyncClient,
    ) as client:
        res = await client.get(url)
        res.raise_for_status()
        return _parse_google_news_rss(res.text or "", ticker)


def _provider_error(provider: str, exc: Exception) -> str:
    if isinstance(exc, httpx.HTTPStatusError):
        return f"{provider}:http_{exc.response.status_code}"
    return f"{provider}:{type(exc).__name__}"


def _emit_realtime_telemetry(event: str, **fields: Any) -> None:
    """
    Emit structured telemetry for realtime provider reliability.

    This intentionally logs compact JSON-like dictionaries so downstream log sinks
    can aggregate p50/p95 latencies, source failures, and staleness rates.
    """
    payload = {"event": event, **fields}
    logger.info("[RealtimeTelemetry] %s", payload)


async def _fetch_finnhub_quote(ticker: str) -> Dict[str, Any]:
    api_key = _finnhub_api_key()
    if not api_key:
        raise RuntimeError("FINNHUB_API_KEY not configured")

    symbol = ticker.upper().strip()
    timeout = httpx.Timeout(connect=4.0, read=8.0, write=8.0, pool=4.0)
    headers = {"User-Agent": "Hushh-Research/1.0 (eng@hush1one.com)"}
    semaphore = _get_provider_semaphore("finnhub", _FINNHUB_CONCURRENCY)
    async with (
        semaphore,
        market_http_client(
            profile="finnhub",
            timeout=timeout,
            headers=headers,
            price_request_hook=record_provider_request,
            client_cls=httpx.AsyncClient,
        ) as client,
    ):
        quote_res = await client.get(
            "https://finnhub.io/api/v1/quote", params={"symbol": symbol, "token": api_key}
        )
        quote_res.raise_for_status()
        quote = (quote_res.json() if quote_res.content else {}) or {}

        price = float(quote.get("c") or 0)
        if price <= 0:
            raise ValueError(f"invalid Finnhub quote payload for {symbol}")

        profile = {}
        profile_res = await client.get(
            "https://finnhub.io/api/v1/stock/profile2",
            params={"symbol": symbol, "token": api_key},
        )
        profile_res.raise_for_status()
        profile = (profile_res.json() if profile_res.content else {}) or {}

        market_cap_millions = float(profile.get("marketCapitalization") or 0)
        market_cap = market_cap_millions * 1_000_000 if market_cap_millions > 0 else 0

        return {
            "ticker": symbol,
            "price": price,
            "change_percent": float(quote["dp"]) if quote.get("dp") is not None else None,
            "volume": None,
            "market_cap": market_cap,
            "pe_ratio": None,
            "pb_ratio": None,
            "dividend_yield": None,
            "company_name": str(profile.get("name") or symbol),
            "sector": str(profile.get("finnhubIndustry") or "Unknown"),
            "industry": str(profile.get("finnhubIndustry") or "Unknown"),
            "instrument_type": "INDEX" if symbol.startswith("^") else "EQUITY",
            "source": "Finnhub",
            "quoted_at": _quote_time_iso(quote.get("t")),
            "fetched_at": datetime.utcnow().isoformat(),
            "ttl_seconds": 60,
            "is_stale": False,
        }


async def _fetch_pmp_quote(ticker: str) -> Dict[str, Any]:
    api_key = _pmp_api_key()
    if not api_key:
        raise RuntimeError("PMP_API_KEY/FMP_API_KEY not configured")
    if _provider_in_cooldown("pmp:global"):
        raise RuntimeError("pmp_provider_cooldown")
    if is_budget_critical():
        raise RuntimeError("pmp_daily_budget_critical")

    symbol = ticker.upper().strip()
    if _provider_symbol_not_found("pmp", symbol):
        raise RuntimeError("pmp_symbol_not_found_cached")
    timeout = httpx.Timeout(connect=4.0, read=8.0, write=8.0, pool=4.0)
    headers = {"User-Agent": "Hushh-Research/1.0 (eng@hush1one.com)"}
    semaphore = _get_provider_semaphore("pmp", _PMP_CONCURRENCY)
    async with (
        semaphore,
        market_http_client(
            profile="pmp_fmp",
            timeout=timeout,
            headers=headers,
            price_request_hook=record_provider_request,
            client_cls=httpx.AsyncClient,
        ) as client,
    ):
        try:
            quote_res = await client.get(
                "https://financialmodelingprep.com/stable/quote",
                params={"symbol": symbol, "apikey": api_key},
            )
        except httpx.RequestError:
            record_fmp_call(endpoint="/stable/quote", status_code=None)
            raise
        record_fmp_call(endpoint="/stable/quote", status_code=quote_res.status_code)
        if not quote_res.is_success:
            _mark_provider_cooldown(
                "pmp:global", quote_res.status_code, response=quote_res, symbol=symbol
            )
        quote_res.raise_for_status()
        quote_payload = (quote_res.json() if quote_res.content else []) or []
        row = quote_payload[0] if isinstance(quote_payload, list) and quote_payload else {}
        price = float(row.get("price") or 0)
        if price <= 0:
            raise ValueError(f"invalid PMP/FMP quote payload for {symbol}")

        try:
            details_res = await client.get(
                "https://financialmodelingprep.com/stable/profile",
                params={"symbol": symbol, "apikey": api_key},
            )
        except httpx.RequestError:
            record_fmp_call(endpoint="/stable/profile", status_code=None)
            raise
        record_fmp_call(endpoint="/stable/profile", status_code=details_res.status_code)
        if not details_res.is_success:
            _mark_provider_cooldown(
                "pmp:global", details_res.status_code, response=details_res, symbol=symbol
            )
        details_res.raise_for_status()
        details_payload = (details_res.json() if details_res.content else []) or []
        details = (
            details_payload[0] if isinstance(details_payload, list) and details_payload else {}
        )

        def _positive_metric(*candidates: Any) -> float | None:
            for candidate in candidates:
                if isinstance(candidate, (int, float)) and not isinstance(candidate, bool):
                    val = float(candidate)
                    if math.isfinite(val) and val > 0:
                        return val
            return None

        raw_last_div = (
            details.get("lastDividend")
            if details.get("lastDividend") is not None
            else details.get("lastDiv")
        )
        resolved_div_yield = _positive_metric(
            row.get("dividendYield"), details.get("dividendYield")
        )
        if (
            resolved_div_yield is None
            and isinstance(raw_last_div, (int, float))
            and not isinstance(raw_last_div, bool)
            and float(raw_last_div) > 0
            and price > 0
        ):
            computed_yield = float(raw_last_div) / price
            if math.isfinite(computed_yield) and 0 < computed_yield < 1.0:
                resolved_div_yield = computed_yield

        return {
            "ticker": symbol,
            "price": price,
            "change_percent": float(row["changePercentage"])
            if row.get("changePercentage") is not None
            else None,
            "volume": int(row["volume"]) if row.get("volume") is not None else None,
            "market_cap": float(row.get("marketCap") or details.get("marketCap") or 0),
            "pe_ratio": _positive_metric(row.get("pe"), details.get("pe")),
            "pb_ratio": _positive_metric(row.get("priceToBook"), details.get("priceToBook")),
            "dividend_yield": resolved_div_yield,
            "company_name": str(details.get("companyName") or row.get("name") or symbol),
            "sector": str(details.get("sector") or "Unknown"),
            "industry": str(details.get("industry") or "Unknown"),
            "source": "PMP/FMP",
            "quoted_at": _quote_time_iso(row.get("timestamp")),
            "fetched_at": datetime.utcnow().isoformat(),
            "ttl_seconds": 60,
            "is_stale": False,
        }


async def _fetch_finnhub_company_news(ticker: str, days_back: int) -> List[Dict[str, Any]]:
    api_key = _finnhub_api_key()
    if not api_key:
        return []

    end_date = datetime.utcnow().date().isoformat()
    start_date = (datetime.utcnow() - timedelta(days=max(1, days_back))).date().isoformat()
    timeout = httpx.Timeout(connect=4.0, read=8.0, write=8.0, pool=4.0)
    headers = {"User-Agent": "Hushh-Research/1.0 (eng@hush1one.com)"}
    async with market_http_client(
        profile="finnhub",
        timeout=timeout,
        headers=headers,
        price_request_hook=record_provider_request,
        client_cls=httpx.AsyncClient,
    ) as client:
        res = await client.get(
            "https://finnhub.io/api/v1/company-news",
            params={
                "symbol": ticker.upper(),
                "from": start_date,
                "to": end_date,
                "token": api_key,
            },
        )
        res.raise_for_status()
        rows = res.json() or []
        articles: list[Dict[str, Any]] = []
        for row in rows:
            title = str((row or {}).get("headline") or "").strip()
            url = str((row or {}).get("url") or "").strip()
            if not title or not url:
                continue
            published_at = _quote_time_iso((row or {}).get("datetime"))
            articles.append(
                {
                    "title": title,
                    "description": str((row or {}).get("summary") or "").strip(),
                    "url": url,
                    "publishedAt": published_at,
                    "source": {"name": str((row or {}).get("source") or "Finnhub")},
                    "provider": "finnhub",
                    "image_url": (row or {}).get("image"),
                }
            )
        return articles


async def _fetch_pmp_news(ticker: str) -> List[Dict[str, Any]]:
    api_key = _pmp_api_key()
    if not api_key:
        return []
    if _provider_in_cooldown("pmp:global") or is_budget_critical():
        return []

    timeout = httpx.Timeout(connect=4.0, read=8.0, write=8.0, pool=4.0)
    headers = {"User-Agent": "Hushh-Research/1.0 (eng@hush1one.com)"}
    async with market_http_client(
        profile="pmp_fmp",
        timeout=timeout,
        headers=headers,
        price_request_hook=record_provider_request,
        client_cls=httpx.AsyncClient,
    ) as client:
        res = await client.get(
            "https://financialmodelingprep.com/stable/news/stock",
            params={
                "symbols": ticker.upper(),
                "limit": "25",
                "apikey": api_key,
            },
        )
        # This is a real FMP request, so include it in the shared daily quota
        # record exactly once. Cached feed pages never reach this function.
        record_fmp_call(endpoint="/stable/news/stock", status_code=res.status_code)
        if not res.is_success:
            _mark_provider_cooldown("pmp:global", res.status_code)
        res.raise_for_status()
        rows = (res.json() if res.content else []) or []
        cutoff = datetime.now(timezone.utc) - timedelta(days=14)
        articles: list[Dict[str, Any]] = []
        for row in rows:
            title = str((row or {}).get("title") or "").strip()
            url = str((row or {}).get("url") or "").strip()
            if not title or not url:
                continue
            raw_pub = (row or {}).get("publishedDate")
            pub_iso: Any = raw_pub
            if isinstance(raw_pub, str) and raw_pub.strip():
                try:
                    parsed_pub = datetime.fromisoformat(raw_pub.strip().replace("Z", "+00:00"))
                    if parsed_pub.tzinfo is None:
                        parsed_pub = parsed_pub.replace(tzinfo=timezone.utc)
                    else:
                        parsed_pub = parsed_pub.astimezone(timezone.utc)
                    if parsed_pub < cutoff:
                        continue
                    pub_iso = parsed_pub.isoformat()
                except ValueError:
                    pass
            publisher_name = (
                str((row or {}).get("publisher") or (row or {}).get("site") or "").strip()
                or "Financial Modeling Prep"
            )
            articles.append(
                {
                    "title": title,
                    "description": str(
                        (row or {}).get("text") or (row or {}).get("description") or ""
                    ).strip(),
                    "url": url,
                    "publishedAt": pub_iso,
                    "source": {"name": publisher_name},
                    "provider": "pmp_fmp",
                    "image_url": (row or {}).get("image"),
                }
            )
        return articles


async def _fetch_finnhub_peers(ticker: str) -> List[str]:
    api_key = _finnhub_api_key()
    if not api_key:
        return []

    timeout = httpx.Timeout(connect=4.0, read=6.0, write=6.0, pool=4.0)
    headers = {"User-Agent": "Hushh-Research/1.0 (eng@hush1one.com)"}
    async with market_http_client(
        profile="finnhub",
        timeout=timeout,
        headers=headers,
        price_request_hook=record_provider_request,
        client_cls=httpx.AsyncClient,
    ) as client:
        res = await client.get(
            "https://finnhub.io/api/v1/stock/peers",
            params={"symbol": ticker.upper(), "token": api_key},
        )
        res.raise_for_status()
        rows = res.json() or []
        peers: list[str] = []
        for row in rows:
            symbol = str(row or "").upper().strip()
            if symbol and symbol != ticker.upper() and symbol not in peers:
                peers.append(symbol)
        return peers


def _import_yfinance() -> Any:
    import yfinance  # noqa: PLC0415

    return yfinance


async def _yfinance_module() -> Any:
    """yfinance, imported on a worker thread the first time.

    Its first import loads pandas and takes seconds; done on the event loop it
    froze every other request on the agent (2.6 s on Dev, 21 Dec).
    """
    loaded = sys.modules.get("yfinance")
    if loaded is not None and hasattr(loaded, "Ticker"):
        return loaded
    try:
        return await asyncio.to_thread(_import_yfinance)
    except ImportError as exc:
        raise RuntimeError("yfinance_not_installed") from exc


async def _fetch_yfinance_quote(
    ticker: str, *, timeout_seconds: float = 3.5, require_price: bool = True
) -> Dict[str, Any]:
    yf = await _yfinance_module()

    async def _get_info() -> Dict[str, Any]:
        def _blocking_fetch() -> Dict[str, Any]:

            stock = yf.Ticker(ticker, session=get_market_runtime().yahoo_session())
            return stock.info or {}

        return await asyncio.to_thread(_blocking_fetch)

    try:
        info = await asyncio.wait_for(_get_info(), timeout=timeout_seconds)
    except asyncio.TimeoutError as exc:
        raise RuntimeError("yfinance_timeout") from exc

    if not info:
        raise RuntimeError("yfinance_empty_payload")
    reported_symbol = str(info.get("symbol") or "").strip().upper()
    if reported_symbol and yahoo_listing_symbol(reported_symbol) != yahoo_listing_symbol(
        ticker.upper()
    ):
        raise RuntimeError("yfinance_symbol_mismatch")

    payload = {
        "ticker": ticker.upper(),
        "price": info.get("currentPrice") or info.get("regularMarketPrice", 0),
        "change_percent": info.get("regularMarketChangePercent"),
        "volume": info.get("volume"),
        "market_cap": info.get("marketCap"),
        "pe_ratio": info.get("trailingPE"),
        "pb_ratio": info.get("priceToBook"),
        "forward_pe": info.get("forwardPE"),
        "ps_ratio": info.get("priceToSalesTrailing12Months"),
        "ev_ebitda": info.get("enterpriseToEbitda"),
        "enterprise_value": info.get("enterpriseValue"),
        "52w_low": info.get("fiftyTwoWeekLow"),
        "52w_high": info.get("fiftyTwoWeekHigh"),
        "dividend_yield": info.get("trailingAnnualDividendYield"),
        "company_name": info.get("longName", ticker.upper()),
        "currency": info.get("currency"),
        "instrument_type": info.get("quoteType"),
        "quoted_at": (
            datetime.fromtimestamp(info["regularMarketTime"], tz=timezone.utc).isoformat()
            if isinstance(info.get("regularMarketTime"), (int, float))
            and info["regularMarketTime"] > 0
            else None
        ),
        "sector": info.get("sector", "Unknown"),
        "industry": info.get("industry", "Unknown"),
        "business_summary": info.get("longBusinessSummary"),
        "target_low_price": info.get("targetLowPrice"),
        "target_mean_price": info.get("targetMeanPrice"),
        "target_median_price": info.get("targetMedianPrice"),
        "target_high_price": info.get("targetHighPrice"),
        "analyst_count": info.get("numberOfAnalystOpinions"),
        "recommendation_key": info.get("recommendationKey"),
        # Yahoo reports debt/equity as a percentage. The Market contract uses a multiple.
        "debt_to_equity": (
            float(info["debtToEquity"]) / 100
            if isinstance(info.get("debtToEquity"), (int, float))
            and math.isfinite(info["debtToEquity"])
            else None
        ),
        "financial_period_end": (
            datetime.fromtimestamp(info["mostRecentQuarter"], tz=timezone.utc).date().isoformat()
            if isinstance(info.get("mostRecentQuarter"), (int, float))
            and info["mostRecentQuarter"] > 0
            else None
        ),
        "source": "yfinance (Real-time)",
        "fetched_at": datetime.utcnow().isoformat(),
        "ttl_seconds": 60,
        "is_stale": False,
    }
    if require_price and (not payload["price"] or payload["price"] <= 0):
        raise RuntimeError("yfinance_invalid_quote")
    return payload


async def _fetch_yahoo_recommendation_peers(ticker: str) -> List[str]:
    url = f"https://query1.finance.yahoo.com/v6/finance/recommendationsbysymbol/{ticker.upper()}"
    timeout = httpx.Timeout(connect=4.0, read=6.0, write=6.0, pool=4.0)
    headers = {"User-Agent": "Hushh-Research/1.0 (eng@hush1one.com)"}
    async with market_http_client(
        profile="yahoo_peers",
        timeout=timeout,
        headers=headers,
        price_request_hook=record_provider_request,
        client_cls=httpx.AsyncClient,
    ) as client:
        res = await client.get(url)
        res.raise_for_status()
        payload = res.json() or {}
        result = payload.get("finance", {}).get("result") or []
        if not result:
            return []
        symbols = result[0].get("recommendedSymbols") or []
        cleaned: list[str] = []
        for row in symbols:
            symbol = str((row or {}).get("symbol") or "").upper().strip()
            if symbol and symbol != ticker.upper() and symbol not in cleaned:
                cleaned.append(symbol)
        return cleaned


async def _fetch_yahoo_search_peers(ticker: str) -> List[str]:
    url = "https://query1.finance.yahoo.com/v1/finance/search"
    timeout = httpx.Timeout(connect=4.0, read=6.0, write=6.0, pool=4.0)
    headers = {"User-Agent": "Hushh-Research/1.0 (eng@hush1one.com)"}
    params = {"q": ticker.upper(), "quotesCount": 8, "newsCount": 0}
    async with market_http_client(
        profile="yahoo_peers",
        timeout=timeout,
        headers=headers,
        price_request_hook=record_provider_request,
        client_cls=httpx.AsyncClient,
    ) as client:
        res = await client.get(url, params=params)
        res.raise_for_status()
        payload = res.json() or {}
        quotes = payload.get("quotes") or []
        peers: list[str] = []
        for row in quotes:
            if str((row or {}).get("quoteType") or "").upper() != "EQUITY":
                continue
            symbol = str((row or {}).get("symbol") or "").upper().strip()
            if symbol and symbol != ticker.upper() and symbol not in peers:
                peers.append(symbol)
        return peers


def _quote_time_iso(value: Any) -> str | None:
    if (
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or not math.isfinite(value)
        or value <= 0
    ):
        return None
    try:
        return datetime.fromtimestamp(value, tz=timezone.utc).isoformat()
    except (OverflowError, OSError, ValueError):
        return None


def _parse_yahoo_chart_meta(meta: Dict[str, Any]) -> Dict[str, Any] | None:
    """Map one v8 chart `meta` block onto the row shape the batch fetcher returns."""
    symbol = str(meta.get("symbol") or "").upper().strip()
    if not symbol:
        return None
    price = meta.get("regularMarketPrice")
    if (
        isinstance(price, bool)
        or not isinstance(price, (int, float))
        or not math.isfinite(float(price))
        or price <= 0
    ):
        return None

    # Unknown change is distinct from a measured flat session.
    previous_close = meta.get("chartPreviousClose") or meta.get("previousClose")
    try:
        previous_close = float(previous_close)
    except (TypeError, ValueError):
        previous_close = 0.0
    change_percent = (
        ((float(price) - previous_close) / previous_close) * 100
        if math.isfinite(previous_close) and previous_close > 0
        else None
    )

    now = datetime.now(timezone.utc)
    quote_time = meta.get("regularMarketTime")
    quoted_at = _quote_time_iso(quote_time)
    delay = meta.get("exchangeDataDelayedBy")
    delay = (
        float(delay)
        if isinstance(delay, (int, float)) and math.isfinite(delay) and delay >= 0
        else None
    )
    regular = (meta.get("currentTradingPeriod") or {}).get("regular") or {}
    start, end = regular.get("start"), regular.get("end")
    market_state = None
    if isinstance(start, (int, float)) and isinstance(end, (int, float)):
        market_state = "open" if start <= now.timestamp() < end else "closed"
    is_delayed = bool(delay and delay > 0) or bool(
        market_state == "open" and quoted_at and now.timestamp() - quote_time > 10 * 60
    )
    # The shared equity cache still feeds the legacy analysis calculator, which
    # expects numeric placeholders. Keep that contract until analysis is migrated.
    absent_fundamental = None if symbol.startswith("^") else 0

    return {
        "ticker": symbol,
        "instrument_type": meta.get("instrumentType"),
        "currency": meta.get("currency"),
        "exchange": meta.get("exchangeName"),
        "price": float(price),
        "change_percent": change_percent,
        "volume": meta.get("regularMarketVolume"),
        "market_cap": absent_fundamental,
        "pe_ratio": absent_fundamental,
        "pb_ratio": absent_fundamental,
        "dividend_yield": absent_fundamental,
        "company_name": str(meta.get("longName") or meta.get("shortName") or symbol).strip(),
        "sector": "Unknown",
        "industry": "Unknown",
        "source": "Yahoo Chart (Batch)",
        "fetched_at": now.isoformat(),
        "quoted_at": quoted_at,
        "quote_delay_minutes": delay,
        "market_state": market_state,
        "is_delayed": is_delayed,
        "ttl_seconds": 60,
        "is_stale": False,
    }


async def _fetch_yahoo_quotes(
    symbols: List[str], *, range_period: str = "1d"
) -> List[Dict[str, Any]]:
    """Free-rung batch quotes, from the chart endpoint rather than the quote endpoint.

    `v7/finance/quote` answers 401 Unauthorized to any client without Yahoo credentials
    ("User is unable to access this feature"), so this rung had been dead: every batch raised,
    `fetch_market_data_batch` swallowed it and returned only what was already cached. Nothing
    surfaced it because Finnhub and FMP sit in front, and both are keyed.

    `v8/finance/chart` is still open to an unauthenticated client and its `meta` block carries the
    price and the previous close. The cost is one symbol per request instead of a list, so the
    fan-out is bounded and the L1/L2 cache in front of it is what keeps that off the provider.
    """
    if not symbols:
        return []

    # Yahoo uses dashes for US A/B share classes. Exchange suffixes such as
    # .L and .NS are part of the provider symbol and must retain their dots.
    provider_symbols = {symbol: yahoo_listing_symbol(symbol) for symbol in symbols}
    timeout = httpx.Timeout(connect=4.0, read=_YAHOO_FAST_TIMEOUT_SECONDS, write=8.0, pool=4.0)
    headers = {"User-Agent": "Hushh-Research/1.0 (eng@hush1one.com)"}
    semaphore = _get_provider_semaphore("yahoo_chart", _YAHOO_CHART_CONCURRENCY)

    async with market_http_client(
        profile="yahoo_chart",
        timeout=timeout,
        headers=headers,
        price_request_hook=record_provider_request,
        client_cls=httpx.AsyncClient,
    ) as client:

        async def fetch_one(symbol: str) -> Dict[str, Any] | None:
            async with semaphore:
                if _provider_in_cooldown("yahoo_quote_fast:global"):
                    raise RuntimeError("yahoo_quote_fast_provider_cooldown")
                if _is_symbol_negatively_cached(symbol):
                    return None
                params = {
                    "range": range_period,
                    "interval": "5m" if symbol.startswith("^") and range_period == "1d" else "1d",
                }
                encoded_symbol = urllib.parse.quote(symbol)
                res = await client.get(
                    f"https://query1.finance.yahoo.com/v8/finance/chart/{encoded_symbol}",
                    params=params,
                )
                # If query1 rejects an egress IP or header with 403, try the allowlisted query2
                # mirror once without disturbing 429 rate-limit cooldown behavior.
                if res.status_code == 403:
                    res = await client.get(
                        f"https://query2.finance.yahoo.com/v8/finance/chart/{encoded_symbol}",
                        params=params,
                        headers={"Accept": "application/json"},
                    )
                # One delisted or mistyped symbol must not fail the whole batch. A 429 or 5xx is
                # the provider talking, so that one is raised for the caller's cooldown to see.
                if res.status_code == 429 or res.status_code >= 500:
                    # A partial batch must still stop queued sends after throttling.
                    _mark_provider_cooldown(
                        "yahoo_quote_fast:global", res.status_code, response=res, symbol=symbol
                    )
                    res.raise_for_status()
                if res.status_code == 404:
                    _mark_symbol_negative_quote(symbol)
                    return None
                if res.status_code >= 400:
                    return None
                payload = res.json() or {}
                results = (payload.get("chart") or {}).get("result") or []
                if not results:
                    return None
                chart = results[0]
                row = _parse_yahoo_chart_meta(chart.get("meta") or {})
                if not row or row["ticker"] != symbol:
                    return None
                if symbol.startswith("^") or range_period != "1d":
                    add_chart_history(row, chart, range_period)
                return row

        settled = await asyncio.gather(
            *(fetch_one(symbol) for symbol in dict.fromkeys(provider_symbols.values())),
            return_exceptions=True,
        )

    parsed: dict[str, Dict[str, Any]] = {}
    provider_error: BaseException | None = None
    for outcome in settled:
        if isinstance(outcome, BaseException):
            provider_error = provider_error or outcome
            continue
        if outcome:
            parsed[outcome["ticker"]] = outcome

    # Only raise when the provider said so and nothing at all came back; a partial batch is a
    # better answer than an exception the caller turns into an empty strip.
    if provider_error is not None and not parsed:
        raise provider_error
    # Cache and return prices under the caller's symbol, even if both spellings
    # shared one provider observation.
    return [
        {**parsed[provider_symbol], "ticker": symbol}
        for symbol, provider_symbol in provider_symbols.items()
        if provider_symbol in parsed
    ]


async def _legacy_fetch_market_company_facts(symbol: str) -> Dict[str, Any]:
    """Public company facts, independent of the price-only quote cache."""
    quote = await _fetch_yfinance_quote(symbol, timeout_seconds=8.0, require_price=False)

    def finite(
        field: str, *, positive: bool = False, min_value: float | None = None
    ) -> float | None:
        value = quote.get(field)
        if (
            not isinstance(value, (int, float))
            or isinstance(value, bool)
            or not math.isfinite(value)
        ):
            return None
        if positive and value <= 0:
            return None
        if min_value is not None and value < min_value:
            return None
        return float(value)

    return {
        "symbol": symbol,
        "currency": quote.get("currency") or None,
        "company_name": str(quote.get("company_name") or "").strip() or None,
        "sector": str(quote.get("sector") or "").strip() or None,
        "industry": str(quote.get("industry") or "").strip() or None,
        "market_cap": finite("market_cap", positive=True),
        "pe_ratio": finite("pe_ratio", positive=True, min_value=0.01),
        "forward_pe": finite("forward_pe", positive=True, min_value=0.01),
        "pb_ratio": finite("pb_ratio", positive=True, min_value=0.01),
        "ps_ratio": finite("ps_ratio", positive=True, min_value=0.01),
        "ev_ebitda": finite("ev_ebitda", positive=True, min_value=0.01),
        "enterprise_value": finite("enterprise_value", positive=True),
        "52w_low": finite("52w_low", positive=True),
        "52w_high": finite("52w_high", positive=True),
        "dividend_yield": finite("dividend_yield"),
        "debt_to_equity": finite("debt_to_equity"),
        "target_low_price": finite("target_low_price", positive=True),
        "target_mean_price": finite("target_mean_price", positive=True),
        "target_median_price": finite("target_median_price", positive=True),
        "target_high_price": finite("target_high_price", positive=True),
        "analyst_count": (
            int(quote["analyst_count"])
            if isinstance(quote.get("analyst_count"), (int, float))
            and not isinstance(quote.get("analyst_count"), bool)
            and quote["analyst_count"] > 0
            else None
        ),
        "recommendation_key": str(quote.get("recommendation_key") or "").strip() or None,
        "summary": str(quote.get("business_summary") or "").strip() or None,
        "financial_period_end": quote.get("financial_period_end"),
        "ratio_basis": "P/E trailing twelve months; P/B latest reported book value; total debt/equity multiple",
        "source": "Yahoo Finance",
        "retrieved_at": datetime.now(timezone.utc).isoformat(),
    }


async def _legacy_fetch_price_target_consensus(symbol: str) -> Dict[str, Any]:
    """Fetch observed Wall Street analyst price-target consensus (never fabricated)."""
    normalized = str(symbol or "").strip().upper()
    if not normalized or normalized.startswith("^"):
        return {"status": "unavailable", "reason": "consensus_not_applicable"}

    def _positive(value: Any) -> float | None:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return None
        parsed = float(value)
        return round(parsed, 2) if math.isfinite(parsed) and parsed > 0 else None

    # 1. Primary keyless source: Yahoo Finance analyst consensus via company facts.
    try:
        facts = await _legacy_fetch_market_company_facts(normalized)
        mean_target = _positive(facts.get("target_mean_price"))
        base_case = mean_target or _positive(facts.get("target_median_price"))
        conservative = _positive(facts.get("target_low_price"))
        optimistic = _positive(facts.get("target_high_price"))
        if base_case is not None:
            payload: Dict[str, Any] = {
                "status": "available",
                "base_case": base_case,
                "base_case_basis": "mean" if mean_target is not None else "median",
                "source": "Yahoo Finance Analyst Consensus",
                "retrieved_at": facts.get("retrieved_at"),
            }
            if conservative is not None:
                payload["conservative"] = conservative
            if optimistic is not None:
                payload["optimistic"] = optimistic
            if facts.get("analyst_count"):
                payload["analyst_count"] = int(facts["analyst_count"])
            if facts.get("recommendation_key"):
                payload["recommendation_key"] = facts["recommendation_key"]
            return payload
    except Exception as exc:
        logger.debug("[Price Targets] Yahoo consensus unavailable for %s: %s", normalized, exc)

    # 2. Secondary paid fallback: FMP price-target consensus (only if budget healthy).
    api_key = _pmp_api_key()
    if api_key and not _provider_in_cooldown("pmp:global") and not is_budget_critical():
        timeout = httpx.Timeout(connect=3.5, read=6.0, write=6.0, pool=3.5)
        try:
            async with market_http_client(
                profile="pmp_fmp",
                timeout=timeout,
                headers={"User-Agent": "Hushh-Research/1.0 (eng@hush1one.com)"},
                client_cls=httpx.AsyncClient,
            ) as client:
                res = await client.get(
                    "https://financialmodelingprep.com/stable/price-target-consensus",
                    params={"symbol": normalized, "apikey": api_key},
                )
                record_fmp_call(
                    endpoint="/stable/price-target-consensus", status_code=res.status_code
                )
                if not res.is_success:
                    _mark_provider_cooldown("pmp:global", res.status_code)
                else:
                    rows = (res.json() if res.content else []) or []
                    row = (
                        rows[0]
                        if isinstance(rows, list) and rows and isinstance(rows[0], dict)
                        else {}
                    )
                    mean_target = _positive(row.get("targetConsensus"))
                    base_case = mean_target or _positive(row.get("targetMedian"))
                    conservative = _positive(row.get("targetLow"))
                    optimistic = _positive(row.get("targetHigh"))
                    if base_case is not None:
                        payload = {
                            "status": "available",
                            "base_case": base_case,
                            "base_case_basis": "mean" if mean_target is not None else "median",
                            "source": "FMP Analyst Consensus",
                            "retrieved_at": datetime.now(timezone.utc).isoformat(),
                        }
                        if conservative is not None:
                            payload["conservative"] = conservative
                        if optimistic is not None:
                            payload["optimistic"] = optimistic
                        return payload
        except Exception as exc:
            logger.debug("[Price Targets] FMP consensus unavailable for %s: %s", normalized, exc)

    return {"status": "unavailable", "reason": "no_analyst_consensus_available"}


async def _legacy_fetch_market_session_history(
    symbols: List[str],
) -> Dict[str, List[Dict[str, float]]]:
    """Observed daily closes for period comparisons; never stored as spot quotes."""
    rows = await _fetch_yahoo_quotes(symbols, range_period="1mo")
    return {row["ticker"]: row.get("sparkline_points") or [] for row in rows}


def _cache_batch_quotes(batch_rows, cached, *, finnhub_enabled, pmp_enabled, requested_at):
    for payload in batch_rows:
        symbol = str(payload.get("ticker") or "").strip().upper()
        if not symbol or float(payload.get("price") or 0) <= 0:
            continue
        cache_key = _market_data_cache_key(
            symbol,
            finnhub_enabled=finnhub_enabled,
            pmp_enabled=pmp_enabled,
        )
        ttl_seconds = provider_quote_cache_ttl_seconds(
            max(int(payload.get("ttl_seconds") or 0), _MARKET_DATA_CACHE_TTL_SECONDS)
        )
        normalized_payload = dict(payload)
        normalized_payload["ticker"] = symbol
        normalized_payload["ttl_seconds"] = ttl_seconds
        normalized_payload["source"] = str(payload.get("source") or "Yahoo Quote (Batch)")
        _set_cached_market_data(cache_key, normalized_payload, ttl_seconds, requested_at)
        cached[symbol] = normalized_payload


async def _legacy_fetch_market_data_batch(
    tickers: List[str],
    user_id: UserID,
    consent_token: str | None = None,
) -> Dict[str, Dict[str, Any]]:
    """Fetch a batch of market quotes using one public Yahoo request before per-symbol fallbacks."""
    if consent_token:
        _validate_market_invocation(user_id, consent_token)

    normalized_symbols = list(
        dict.fromkeys(
            str(symbol or "").strip().upper() for symbol in tickers if str(symbol or "").strip()
        )
    )
    if not normalized_symbols:
        return {}

    finnhub_enabled = bool(_finnhub_api_key())
    pmp_enabled = bool(_pmp_api_key())
    cached: Dict[str, Dict[str, Any]] = {}
    missing: List[str] = []

    for symbol in normalized_symbols:
        cache_key = _market_data_cache_key(
            symbol,
            finnhub_enabled=finnhub_enabled,
            pmp_enabled=pmp_enabled,
        )
        cached_payload = _get_cached_market_data(cache_key)
        if cached_payload and float(cached_payload.get("price") or 0) > 0:
            cached[symbol] = cached_payload
        else:
            missing.append(symbol)

    if not missing:
        return cached

    from hushh_mcp.runtime_settings import pod_mode
    from hushh_mcp.services.pod_hub_client import hub_base_url

    if pod_mode() and not finnhub_enabled and not pmp_enabled and hub_base_url():
        hub_started_at = time.perf_counter()
        hub_requested_at = time.time()
        hub_resolved = await _fetch_hub_public_quotes(missing, live=True)
        if hub_resolved:
            _cache_batch_quotes(
                list(hub_resolved.values()),
                cached,
                finnhub_enabled=finnhub_enabled,
                pmp_enabled=pmp_enabled,
                requested_at=hub_requested_at,
            )
            missing = [sym for sym in missing if sym not in cached]
            if not missing:
                _emit_realtime_telemetry(
                    "market_data_batch_success",
                    ticker_count=len(normalized_symbols),
                    resolved_count=len(cached),
                    missing_count=0,
                    duration_ms=int((time.perf_counter() - hub_started_at) * 1000),
                )
                return cached

    if _provider_in_cooldown("yahoo_quote_fast:global"):
        _emit_realtime_telemetry(
            "market_data_batch_skipped_cooldown",
            ticker_count=len(missing),
        )
        return cached

    started_at = time.perf_counter()
    requested_at = time.time()
    try:
        batch_rows = await _fetch_yahoo_quotes(missing)
    except Exception as exc:
        if isinstance(exc, httpx.HTTPStatusError):
            _mark_provider_cooldown(
                "yahoo_quote_fast:global",
                exc.response.status_code if exc.response is not None else None,
            )
        _emit_realtime_telemetry(
            "market_data_batch_failure",
            ticker_count=len(missing),
            error=_provider_error("upstream", exc),
            duration_ms=int((time.perf_counter() - started_at) * 1000),
        )
        return cached

    _cache_batch_quotes(
        batch_rows,
        cached,
        finnhub_enabled=finnhub_enabled,
        pmp_enabled=pmp_enabled,
        requested_at=requested_at,
    )

    _emit_realtime_telemetry(
        "market_data_batch_success",
        ticker_count=len(normalized_symbols),
        resolved_count=len(cached),
        missing_count=max(0, len(normalized_symbols) - len(cached)),
        duration_ms=int((time.perf_counter() - started_at) * 1000),
    )
    return cached


# ============================================================================
# OPERON: fetch_sec_filings
# ============================================================================


async def fetch_sec_filings(
    ticker: str,
    user_id: UserID,
    consent_token: str,
) -> Dict[str, Any]:
    """Annual SEC facts; cache extracted public measurements, never owner context."""
    _validate_market_invocation(user_id, consent_token)
    if not consent_token:
        raise PermissionError("SEC data access requires an invocation token")
    from hushh_mcp.market_data.sec_facts import extract_annual_facts

    cached_public_information = get_market_runtime().public_information

    headers = {"User-Agent": "Hushh-Research/1.0 (eng@hush1one.com)", "Accept": "application/json"}
    sec_semaphore = _get_provider_semaphore("sec_edgar", _SEC_EDGAR_CONCURRENCY)
    async with market_http_client(
        profile="sec_edgar",
        timeout=25.0,
        headers=headers,
        price_request_hook=record_provider_request,
        client_cls=httpx.AsyncClient,
    ) as client:

        async def read_json(url: str) -> dict[str, Any]:
            async with sec_semaphore:
                response = await client.get(url, timeout=25.0)
            response.raise_for_status()
            return response.json()

        mapping = await cached_public_information(
            "sec:tickers:v1",
            fresh=86400,
            stale=86400,
            fetcher=lambda: read_json("https://www.sec.gov/files/company_tickers.json"),
        )
        cik = next(
            (
                str(row["cik_str"]).zfill(10)
                for row in mapping.values()
                if str(row.get("ticker", "")).upper() == ticker.upper()
            ),
            None,
        )
        if cik is None:
            raise ValueError(f"SEC-unavailable: CIK not found for {ticker}")

        async def read_submissions() -> dict[str, Any]:
            raw = await read_json(f"https://data.sec.gov/submissions/CIK{cik}.json")
            return {"cik": raw.get("cik"), "filings": raw.get("filings", {}).get("recent", {})}

        submissions = await cached_public_information(
            f"sec:submissions:{cik}",
            fresh=3600,
            stale=86400,
            fetcher=read_submissions,
        )
        filings = submissions["filings"]
        forms = filings.get("form", [])
        candidates = [i for i, form in enumerate(forms) if form in {"10-K", "10-K/A"}]
        successor_cik = cik
        # SEC Rule 12g-3 successor filing 0002115436-26-000003 documents this
        # exact 1:1 lineage. Never infer lineage from similar company names.
        predecessor = {"0002115436": "0000034088"}.get(cik)
        if not candidates and predecessor:
            cik = predecessor
            submissions = await cached_public_information(
                f"sec:submissions:{cik}",
                fresh=3600,
                stale=86400,
                fetcher=read_submissions,
            )
            filings = submissions["filings"]
            forms = filings.get("form", [])
            candidates = [i for i, form in enumerate(forms) if form in {"10-K", "10-K/A"}]
        if not candidates:
            reason = (
                "20-F filer; US-GAAP 10-K extraction unavailable" if "20-F" in forms else "no 10-K"
            )
            raise ValueError(f"SEC-unavailable: {ticker}: {reason}")
        latest = max(candidates, key=lambda i: filings["filingDate"][i])
        accession = filings["accessionNumber"][latest]

        async def extracted_facts() -> dict[str, Any]:
            raw = await read_json(f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json")
            return {"entity_name": raw.get("entityName"), "latest_10k": extract_annual_facts(raw)}

        result = await cached_public_information(
            f"sec:facts:v2:{cik}:{accession}",
            fresh=86400,
            stale=604800,
            fetcher=extracted_facts,
        )
        return {
            **result,
            "ticker": ticker,
            "cik": cik,
            "successor_cik": successor_cik if successor_cik != cik else None,
            "source": "SEC EDGAR",
            "filing_date": filings["filingDate"][latest],
            "latest_10k": {
                **result["latest_10k"],
                "accession_number": accession,
                "filing_date": filings["filingDate"][latest],
            },
        }


# ============================================================================
# OPERON: fetch_market_news
# ============================================================================


async def _fetch_priority_news(ticker, providers):
    errors: list[str] = []
    # This really is priority/fallback. A useful first source ends the request;
    # an all-provider aggregation multiplied cold-cache quota usage without
    # improving a paginated feed, whose pages are served from its server cache.
    for provider, error_name, fetcher in providers:
        cooldown_key = f"{provider}:news"
        if _provider_in_cooldown(cooldown_key):
            errors.append(f"{error_name}:cooldown")
            continue
        try:
            articles = await fetcher()
            if not articles:
                errors.append(f"{error_name}:empty")
                continue
            deduped: list[Dict[str, Any]] = []
            seen: set[str] = set()
            for row in articles:
                key = f"{str(row.get('title') or '').strip().lower()}::{str(row.get('url') or '').strip()}"
                if not key or key in seen:
                    continue
                seen.add(key)
                deduped.append(row)
            if not deduped:
                errors.append(f"{error_name}:empty")
                continue
            _emit_realtime_telemetry(
                "news_provider_success",
                ticker=ticker.upper(),
                provider=provider,
                rows=len(deduped[:25]),
            )
            return deduped[:25]
        except Exception as exc:
            if isinstance(exc, httpx.HTTPStatusError) and exc.response is not None:
                _mark_provider_cooldown(cooldown_key, exc.response.status_code)
            errors.append(_provider_error(error_name, exc))
            _emit_realtime_telemetry(
                "news_provider_failure",
                ticker=ticker.upper(),
                provider=provider,
                error=_provider_error("upstream", exc),
            )

    if not errors:
        errors.append("no_news_provider_configured")
    _emit_realtime_telemetry(
        "news_all_providers_failed",
        ticker=ticker.upper(),
        errors=errors,
    )
    raise RealtimeDataUnavailable(
        "news",
        f"No realtime news data available for {ticker}. providers={'; '.join(errors) or 'none'}",
        retryable=True,
    )


async def _legacy_fetch_market_news(
    ticker: str,
    user_id: UserID,
    consent_token: str | None = None,
    days_back: int = 7,
) -> List[Dict[str, Any]]:
    """Fetch recent public news in provider priority order after invocation validation."""
    if consent_token:
        # Validate consent token
        valid, reason, token = validate_token(
            consent_token,
            ConsentScope.AGENT_KAI_ANALYZE,
        )

        if not valid:
            logger.error("[News Fetcher] consent_token_check_failed")
            raise PermissionError(f"News data access denied: {reason}")

        if token.user_id != user_id:
            raise PermissionError("Token user mismatch")

    logger.info("[News Fetcher] Fetching news for %s (user=[redacted])", ticker)

    providers: list[tuple[str, str, Any]] = [
        (
            "finnhub",
            "finnhub_news",
            lambda: _fetch_finnhub_company_news(ticker, days_back),
        ),
        ("pmp_fmp", "pmp_news", lambda: _fetch_pmp_news(ticker)),
        (
            "newsapi",
            "newsapi",
            lambda: _fetch_newsapi_articles(ticker, days_back),
        ),
        (
            "google_news_rss",
            "google_news_rss",
            lambda: _fetch_google_news_rss(ticker, days_back),
        ),
    ]

    return await _fetch_priority_news(ticker, providers)


# ============================================================================
# OPERON: fetch_market_data
# ============================================================================


def _quote_provider_plan(symbol, finnhub_enabled, pmp_enabled, allow_slow_fallbacks):
    from hushh_mcp.runtime_settings import pod_mode
    from hushh_mcp.services.pod_hub_client import hub_base_url

    providers: list[tuple[str, Any]] = []

    # Index symbols are not supported by the equity plans. A rejected index
    # request must never put stock quotes into a global provider cooldown.
    if finnhub_enabled and not symbol.startswith("^"):
        providers.append(("finnhub", _fetch_finnhub_quote))
    if pmp_enabled and not symbol.startswith("^"):
        providers.append(("pmp", _fetch_pmp_quote))
    # Inside Private Pods without paid provider keys:
    # 1. Read the Hub's public, zero-PII shared L1/L2 cache first (warm Finnhub/FMP/Postgres).
    # 2. Fall back to the allowlisted keyless Yahoo v8 chart endpoint (<1s, no crumb).
    if pod_mode() and not finnhub_enabled and not pmp_enabled:
        if hub_base_url():
            providers.append(("hub_public_quote", _fetch_hub_public_quote))
        providers.append(("yahoo_quote_fast", _fetch_yahoo_quote_fast))
        if allow_slow_fallbacks:
            providers.append(("yfinance", _fetch_yfinance_quote))
        return providers
    # In fast-only mode we still use yfinance when rescue is explicitly requested
    # or when no paid providers are configured at all.
    should_include_yfinance = allow_slow_fallbacks or (not finnhub_enabled and not pmp_enabled)
    if should_include_yfinance:
        providers.append(("yfinance", _fetch_yfinance_quote))
    providers.append(("yahoo_quote_fast", _fetch_yahoo_quote_fast))

    return providers


def _accept_quote(payload, symbol, cache_key, provider_name, requested_at, started_at):
    fetched_at = payload.get("fetched_at")
    ttl_seconds = int(payload.get("ttl_seconds") or 0)
    cache_ttl_seconds = provider_quote_cache_ttl_seconds(
        max(ttl_seconds, _MARKET_DATA_CACHE_TTL_SECONDS)
    )
    is_stale = bool(payload.get("is_stale", False))
    normalized_payload = dict(payload)
    normalized_payload["ticker"] = symbol
    normalized_payload["ttl_seconds"] = cache_ttl_seconds
    _set_cached_market_data(cache_key, normalized_payload, cache_ttl_seconds, requested_at)
    _emit_realtime_telemetry(
        "market_data_provider_success",
        ticker=symbol,
        provider=provider_name,
        source=normalized_payload.get("source"),
        fetched_at=fetched_at,
        ttl_seconds=cache_ttl_seconds,
        is_stale=is_stale,
        duration_ms=int((time.perf_counter() - started_at) * 1000),
    )
    return normalized_payload


def _quote_attempt_failed(
    exc, provider_name, provider_cooldown_key, allow_slow_fallbacks, symbol, started_at, errors
):
    skip_yahoo_fast = False
    if provider_name == "yfinance" and "yfinance_timeout" in str(exc) and provider_cooldown_key:
        _mark_provider_cooldown_for_duration(
            provider_cooldown_key,
            _YFINANCE_TIMEOUT_COOLDOWN_SECONDS,
        )
        # Keep yahoo_quote_fast eligible after a yfinance timeout: v8/finance/chart
        # uses a separate lightweight keyless transport and resolves without crumbs.
    if isinstance(exc, httpx.HTTPStatusError) and provider_cooldown_key:
        _mark_provider_cooldown(
            provider_cooldown_key,
            exc.response.status_code if exc.response is not None else None,
            response=exc.response,
            symbol=symbol,
        )
    errors.append(_provider_error(provider_name, exc))
    _emit_realtime_telemetry(
        "market_data_provider_failure",
        ticker=symbol,
        provider=provider_name,
        error=_provider_error("upstream", exc),
        duration_ms=int((time.perf_counter() - started_at) * 1000),
    )

    return skip_yahoo_fast


async def _fetch_priority_quote(symbol, cache_key, providers, allow_slow_fallbacks):
    if _is_symbol_negatively_cached(symbol):
        raise RealtimeDataUnavailable(
            "market_data",
            f"Realtime quote unavailable for {symbol} (negative cache).",
            retryable=False,
        )
    errors: list[str] = []
    skip_yahoo_fast_for_symbol = False
    saw_transient_throttle_or_timeout = False
    for provider_name, provider_fetch in providers:
        if provider_name == "yahoo_quote_fast" and skip_yahoo_fast_for_symbol:
            errors.append("yahoo_quote_fast:skipped_after_yfinance_timeout")
            _emit_realtime_telemetry(
                "market_data_provider_skipped",
                ticker=symbol,
                provider=provider_name,
                reason="yfinance_timeout_fast_mode",
            )
            continue
        if _provider_symbol_not_found(provider_name, symbol):
            errors.append(f"{provider_name}:symbol_not_found_cached")
            continue
        started_at = time.perf_counter()
        provider_cooldown_key = _provider_cooldown_key(provider_name, symbol)
        if provider_cooldown_key and _provider_in_cooldown(provider_cooldown_key):
            saw_transient_throttle_or_timeout = True
            errors.append(f"{provider_name}:provider_cooldown")
            _emit_realtime_telemetry(
                "market_data_provider_skipped_cooldown",
                ticker=symbol,
                provider=provider_name,
            )
            continue
        try:
            requested_at = time.time()
            payload = await provider_fetch(symbol)
            if payload and float(payload.get("price") or 0) > 0:
                return _accept_quote(
                    payload, symbol, cache_key, provider_name, requested_at, started_at
                )
            errors.append(f"{provider_name}:invalid_price")
            _emit_realtime_telemetry(
                "market_data_provider_invalid",
                ticker=symbol,
                provider=provider_name,
                duration_ms=int((time.perf_counter() - started_at) * 1000),
            )
        except Exception as exc:
            err_text = str(exc).lower()
            if (
                (
                    isinstance(exc, httpx.HTTPStatusError)
                    and exc.response is not None
                    and (exc.response.status_code == 429 or exc.response.status_code >= 500)
                )
                or "timeout" in err_text
                or "cooldown" in err_text
                or "budget" in err_text
            ):
                saw_transient_throttle_or_timeout = True
            skip_yahoo_fast_for_symbol = (
                _quote_attempt_failed(
                    exc,
                    provider_name,
                    provider_cooldown_key,
                    allow_slow_fallbacks,
                    symbol,
                    started_at,
                    errors,
                )
                or skip_yahoo_fast_for_symbol
            )

    if errors and not saw_transient_throttle_or_timeout:
        _mark_symbol_negative_quote(symbol)

    _emit_realtime_telemetry(
        "market_data_all_providers_failed",
        ticker=symbol,
        errors=errors,
    )
    raise RealtimeDataUnavailable(
        "market_data",
        f"Realtime quote unavailable for {symbol}. providers={'; '.join(errors) or 'none'}",
        retryable=True,
    )


async def _legacy_fetch_market_data(
    ticker: str,
    user_id: UserID,
    consent_token: str | None = None,
    *,
    allow_slow_fallbacks: bool = True,
) -> Dict[str, Any]:
    """Fetch current public quotes using provider fallback and a per-symbol cache lock."""
    if consent_token:
        # Validate consent token
        valid, reason, token = validate_token(
            consent_token,
            ConsentScope.AGENT_KAI_ANALYZE,
        )

        if not valid:
            logger.error("[Market Data Fetcher] consent_token_check_failed")
            raise PermissionError(f"Market data access denied: {reason}")

        if token.user_id != user_id:
            raise PermissionError("Token user mismatch")

    symbol = ticker.upper().strip()
    finnhub_enabled = bool(_finnhub_api_key())
    pmp_enabled = bool(_pmp_api_key())
    cache_key = _market_data_cache_key(
        symbol, finnhub_enabled=finnhub_enabled, pmp_enabled=pmp_enabled
    )

    cached_payload = _get_cached_market_data(cache_key)
    if cached_payload and float(cached_payload.get("price") or 0) > 0:
        _emit_realtime_telemetry(
            "market_data_cache_hit",
            ticker=symbol,
            source=cached_payload.get("source"),
            ttl_seconds=cached_payload.get("ttl_seconds"),
        )
        return cached_payload

    lock = _get_market_data_lock(cache_key)
    async with lock:
        cached_payload = _get_cached_market_data(cache_key)
        if cached_payload and float(cached_payload.get("price") or 0) > 0:
            _emit_realtime_telemetry(
                "market_data_cache_hit_after_wait",
                ticker=symbol,
                source=cached_payload.get("source"),
                ttl_seconds=cached_payload.get("ttl_seconds"),
            )
            return cached_payload

        logger.info(
            "[Market Data Fetcher] Fetching market data for %s - user %s (priority: Finnhub -> PMP -> yfinance -> Yahoo)",
            symbol,
            user_id,
        )

        providers = _quote_provider_plan(symbol, finnhub_enabled, pmp_enabled, allow_slow_fallbacks)
        return await _fetch_priority_quote(symbol, cache_key, providers, allow_slow_fallbacks)


# ============================================================================
# OPERON: fetch_peer_data
# ============================================================================


async def _legacy_fetch_peer_symbols(ticker: str) -> list[str]:
    peers: list[str] = []
    errors: list[str] = []

    if _finnhub_api_key():
        try:
            peers.extend(await _fetch_finnhub_peers(ticker))
        except Exception as exc:
            errors.append(_provider_error("finnhub_peers", exc))

    if not peers:
        try:
            peers.extend(await _fetch_yahoo_recommendation_peers(ticker))
        except Exception as exc:
            errors.append(_provider_error("yahoo_recommendations", exc))

    if not peers:
        try:
            peers.extend(await _fetch_yahoo_search_peers(ticker))
        except Exception as exc:
            errors.append(_provider_error("yahoo_search", exc))

    deduped_peers: list[str] = []
    for peer in peers:
        cleaned = peer.upper().strip()
        if cleaned and cleaned != ticker.upper() and cleaned not in deduped_peers:
            deduped_peers.append(cleaned)

    if not deduped_peers:
        _emit_realtime_telemetry(
            "peer_data_all_providers_failed",
            ticker=ticker.upper(),
            errors=errors,
        )
        raise RealtimeDataUnavailable(
            "peer_data",
            f"No realtime peers available for {ticker}. providers={'; '.join(errors) or 'none'}",
            retryable=True,
        )

    return deduped_peers[:8]


async def fetch_peer_data(
    ticker: str,
    user_id: UserID,
    consent_token: str,
    sector: str = None,
) -> List[Dict[str, Any]]:
    """
    Operon: Fetch peer company data for comparison.

    Invocation scope: agent.kai.analyze. Market quotes are public provider data.

    Args:
        ticker: Stock ticker symbol
        user_id: User ID for audit
        consent_token: Valid consent token
        sector: Industry sector (optional, auto-detected if None)

    Returns:
        List of peer company dicts with market data

    Raises:
        PermissionError: If consent token validation fails
    """
    # Validate consent token
    valid, reason, token = validate_token(
        consent_token,
        ConsentScope.AGENT_KAI_ANALYZE,
    )

    if not valid:
        raise PermissionError(f"Market data access denied: {reason}")

    if token.user_id != user_id:
        raise PermissionError("Token user mismatch")

    logger.info("[Peer Data Fetcher] Fetching peers for %s (user=[redacted])", ticker)

    from hushh_mcp.market_data.ports import MarketDataRequest

    peer_universe = await _fetch_through_market_port(
        MarketDataRequest("peers", (ticker.upper().strip(),)), cached=True
    )
    errors: list[str] = []
    quotes: list[Dict[str, Any]] = []
    normalized_peers = [
        str(sym).strip().upper() for sym in (peer_universe or []) if str(sym).strip()
    ]
    batch_quotes: Dict[str, Dict[str, Any]] = {}
    if normalized_peers:
        try:
            batch_quotes = await fetch_market_data_batch(normalized_peers, user_id, consent_token)
        except Exception as exc:
            errors.append(_provider_error("peer_batch", exc))
            batch_quotes = {}

    missing_peers = [sym for sym in normalized_peers if sym not in batch_quotes]
    fallback_quotes: Dict[str, Dict[str, Any]] = {}
    if missing_peers:
        peer_sem = asyncio.Semaphore(4)

        async def _fetch_missing_peer(peer_symbol: str) -> tuple[str, Dict[str, Any] | None]:
            async with peer_sem:
                try:
                    data = await fetch_market_data(peer_symbol, user_id, consent_token)
                    return peer_symbol, data
                except Exception as exc:
                    errors.append(_provider_error(f"peer_quote:{peer_symbol}", exc))
                    return peer_symbol, None

        for peer_symbol, data in await asyncio.gather(
            *(_fetch_missing_peer(sym) for sym in missing_peers)
        ):
            if data:
                fallback_quotes[peer_symbol] = data

    for peer_symbol in normalized_peers:
        quote = batch_quotes.get(peer_symbol) or fallback_quotes.get(peer_symbol)
        if quote and str(quote.get("instrument_type") or "").upper() in {
            "EQUITY",
            "COMMON_STOCK",
        }:
            quotes.append(quote)

    if not quotes:
        _emit_realtime_telemetry(
            "peer_quote_fetch_failed",
            ticker=ticker.upper(),
            peers=peer_universe,
            errors=errors,
        )
        raise RealtimeDataUnavailable(
            "peer_data",
            f"Peer quotes unavailable for {ticker}. peers={','.join(peer_universe)}",
            retryable=True,
        )
    _emit_realtime_telemetry(
        "peer_data_fetch_success",
        ticker=ticker.upper(),
        peer_count=len(quotes),
        requested_peers=len(peer_universe),
    )
    return quotes


async def _fetch_through_market_port(request, *, cached: bool = False):
    return await get_market_runtime().fetch(request, cached=cached)


def _validate_market_invocation(user_id: UserID, consent_token: str | None) -> None:
    if consent_token is None:
        return
    valid, reason, token = validate_token(consent_token, ConsentScope.AGENT_KAI_ANALYZE)
    if not valid:
        raise PermissionError(f"Market data access denied: {reason}")
    if token.user_id != user_id:
        raise PermissionError("Token user mismatch")


async def fetch_market_data(
    ticker: str,
    user_id: UserID,
    consent_token: str | None = None,
    *,
    allow_slow_fallbacks: bool = True,
) -> Dict[str, Any]:
    from hushh_mcp.market_data.ports import MarketDataRequest

    _validate_market_invocation(user_id, consent_token)
    clean_symbol = ticker.upper().strip()
    return await _fetch_through_market_port(
        MarketDataRequest(
            "quote",
            (clean_symbol,),
            exchange=infer_symbol_exchange(clean_symbol),
            allow_slow_fallbacks=allow_slow_fallbacks,
        ),
        cached=bool(consent_token),
    )


async def fetch_market_data_batch(
    tickers: List[str],
    user_id: UserID,
    consent_token: str | None = None,
) -> Dict[str, Dict[str, Any]]:
    from hushh_mcp.market_data.ports import MarketDataRequest

    _validate_market_invocation(user_id, consent_token)
    symbols = tuple(dict.fromkeys(str(s).strip().upper() for s in tickers if str(s).strip()))
    exchanges = {infer_symbol_exchange(sym) for sym in symbols}
    batch_exchange = (
        next(iter(exchanges)) if len(exchanges) == 1 else ("US" if not exchanges else "GLOBAL")
    )
    return await _fetch_through_market_port(
        MarketDataRequest("quotes", symbols, exchange=batch_exchange),
        cached=bool(consent_token),
    )


async def fetch_market_news(
    ticker: str,
    user_id: UserID,
    consent_token: str | None = None,
    days_back: int = 7,
) -> List[Dict[str, Any]]:
    from hushh_mcp.market_data.ports import MarketDataRequest

    _validate_market_invocation(user_id, consent_token)
    return await _fetch_through_market_port(
        MarketDataRequest(
            "news",
            (ticker.upper().strip(),),
            days_back=days_back,
        ),
        cached=True,
    )


async def fetch_market_company_facts(symbol: str) -> Dict[str, Any]:
    from hushh_mcp.market_data.ports import MarketDataRequest

    return await _fetch_through_market_port(
        MarketDataRequest("ratios", (symbol.upper().strip(),)),
        cached=True,
    )


async def fetch_price_target_consensus(
    ticker: str, user_id: UserID, consent_token: str
) -> Dict[str, Any]:
    from hushh_mcp.market_data.ports import MarketDataRequest

    _validate_market_invocation(user_id, consent_token)
    return await _fetch_through_market_port(
        MarketDataRequest("price_targets", (ticker.upper().strip(),)),
        cached=True,
    )


async def fetch_market_session_history(symbols: List[str]) -> Dict[str, List[Dict[str, float]]]:
    from hushh_mcp.market_data.ports import MarketDataRequest

    return await _fetch_through_market_port(MarketDataRequest("session_history", tuple(symbols)))
