"""Shared market-session cache cadence for provider-backed quote data.

The offline exchange calendar controls cache cadence, including holidays and
early closes. Provider market status remains the preferred displayed source.
"""

from __future__ import annotations

import math
import os
import time
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import datetime, timedelta
from datetime import time as dt_time
from typing import Iterable
from zoneinfo import ZoneInfo


@dataclass(frozen=True)
class MarketProviderTierPolicy:
    """Declarative cache and quota policy by market-data provider tier.

    Keep all session-aware TTLs and quota budgets behind one policy profile so
    upgrading from free/basic feeds (Finnhub, FMP, Yahoo) to institutional
    feeds (such as Bloomberg or BlackRock Aladdin) is a single tier selection
    rather than scattered route constants.
    """

    tier_name: str
    live_quote_open_ttl_seconds: int
    live_quote_extended_ttl_seconds: int
    batch_quote_open_ttl_seconds: int
    quote_closed_ttl_seconds: int
    news_open_ttl_seconds: int
    news_closed_ttl_seconds: int
    company_facts_ttl_seconds: int
    logo_ttl_seconds: int
    negative_quote_ttl_seconds: int
    movers_open_ttl_seconds: int
    fmp_prod_budget_share: float


_PROVIDER_TIER_POLICIES: dict[str, MarketProviderTierPolicy] = {
    "standard": MarketProviderTierPolicy(
        tier_name="standard",
        live_quote_open_ttl_seconds=15,
        live_quote_extended_ttl_seconds=60,
        batch_quote_open_ttl_seconds=120,
        quote_closed_ttl_seconds=1_800,
        news_open_ttl_seconds=900,
        news_closed_ttl_seconds=3_600,
        company_facts_ttl_seconds=86_400,
        logo_ttl_seconds=86_400,
        negative_quote_ttl_seconds=900,
        movers_open_ttl_seconds=1_200,
        fmp_prod_budget_share=0.80,
    ),
    "institutional": MarketProviderTierPolicy(
        tier_name="institutional",
        live_quote_open_ttl_seconds=5,
        live_quote_extended_ttl_seconds=15,
        batch_quote_open_ttl_seconds=30,
        quote_closed_ttl_seconds=900,
        news_open_ttl_seconds=300,
        news_closed_ttl_seconds=1_800,
        company_facts_ttl_seconds=43_200,
        logo_ttl_seconds=86_400,
        negative_quote_ttl_seconds=300,
        movers_open_ttl_seconds=300,
        fmp_prod_budget_share=0.80,
    ),
}


def get_market_provider_tier_policy() -> MarketProviderTierPolicy:
    tier = str(os.getenv("KAI_MARKET_PROVIDER_TIER", "standard") or "standard").strip().lower()
    return _PROVIDER_TIER_POLICIES.get(tier, _PROVIDER_TIER_POLICIES["standard"])


US_MARKET_OPEN_CACHE_TTL_SECONDS = 120
US_MARKET_CLOSED_CACHE_TTL_SECONDS = 1_800
LAST_CLOSE_RETENTION_SECONDS = 7 * 24 * 60 * 60
PRICE_MARKET_OPERATIONS = frozenset(
    {"quote", "quotes", "intraday", "session_history", "movers", "most_active", "sector_rotation"}
)
CACHED_NON_PRICE_MARKET_OPERATIONS = frozenset({"news", "ratios", "price_targets"})
_price_refresh_exchange: ContextVar[str | None] = ContextVar("price_refresh_exchange", default=None)

_INDIA_INDICES = frozenset({"^NSEI", "^BSESN", "^NSEBANK", "^CNXIT"})
_EXCHANGE_HOURS_LOCAL: dict[str, tuple[str, dt_time, dt_time]] = {
    "IN": ("Asia/Kolkata", dt_time(9, 15), dt_time(15, 30)),
    "UK": ("Europe/London", dt_time(8, 0), dt_time(16, 30)),
    "EU": ("Europe/Paris", dt_time(9, 0), dt_time(17, 30)),
    "JP": ("Asia/Tokyo", dt_time(9, 0), dt_time(15, 30)),
    "HK": ("Asia/Hong_Kong", dt_time(9, 30), dt_time(16, 0)),
    "CA": ("America/Toronto", dt_time(9, 30), dt_time(16, 0)),
    "SA": ("Asia/Riyadh", dt_time(10, 0), dt_time(15, 0)),
    "CN": ("Asia/Shanghai", dt_time(9, 30), dt_time(15, 0)),
}


def infer_symbol_exchange(symbol: str) -> str:
    """Classify a ticker symbol's primary market session clock."""
    cleaned = str(symbol or "").strip().upper()
    if not cleaned:
        return "US"
    if cleaned in _INDIA_INDICES or cleaned.endswith((".NS", ".BO")):
        return "IN"
    if cleaned.endswith("=X") or (
        "-" in cleaned and cleaned.endswith(("-USD", "-USDT", "-EUR", "-INR"))
    ):
        return "24X7"
    if cleaned.endswith(".L"):
        return "UK"
    if cleaned.endswith((".PA", ".DE", ".AS", ".MI", ".MC")):
        return "EU"
    if cleaned.endswith(".T"):
        return "JP"
    if cleaned.endswith(".HK"):
        return "HK"
    if cleaned.endswith((".TO", ".V")):
        return "CA"
    if cleaned.endswith(".SR"):
        return "SA"
    if cleaned.endswith((".SS", ".SZ")):
        return "CN"
    return "US"


def _eastern_now(now: datetime | None = None) -> datetime:
    zone = ZoneInfo("America/New_York")
    return (now or datetime.fromtimestamp(time.time(), tz=zone)).astimezone(zone)


class MarketPriceRefreshPaused(RuntimeError):
    """A closed exchange forbids a provider refresh, not a failed provider."""


def ensure_market_price_request_allowed() -> None:
    if _price_refresh_exchange.get() == "US" and not us_market_is_open():
        raise MarketPriceRefreshPaused("market_closed_no_price_refresh")


@contextmanager
def market_price_refresh_scope(exchange: str = "US"):
    """Rechecked by each HTTP/SDK send, including work continued in a thread."""
    token = _price_refresh_exchange.set(exchange.upper())
    try:
        ensure_market_price_request_allowed()
        yield
        # A refresh may finish with partial results after queued sends were
        # paused at closing. Preserve the previous complete cached snapshot.
        ensure_market_price_request_allowed()
    finally:
        _price_refresh_exchange.reset(token)


def prewarm_market_calendar() -> None:
    """Load the offline XNYS calendar before any request needs it.

    The first use imports ``exchange_calendars`` and builds the calendar, which
    the library then reuses. On live Dev 2026-12-21 that first use ran on the
    pod's event loop inside a finance turn and froze the pod for 2.8 s. Called
    from the idle warm-pool standby, so it runs before an owner claims the pod.
    """
    import exchange_calendars

    exchange_calendars.get_calendar("XNYS")


def us_market_session_window(now: datetime | None = None) -> tuple[float, float] | None:
    """Offline XNYS calendar includes exchange holidays and shortened sessions."""
    import exchange_calendars

    eastern_now = _eastern_now(now)
    calendar = exchange_calendars.get_calendar("XNYS")
    day = eastern_now.date().isoformat()
    if not calendar.is_session(day):
        return None
    return calendar.session_open(day).timestamp(), calendar.session_close(day).timestamp()


def us_market_session_opened_at(now: datetime | None = None) -> float | None:
    moment = _eastern_now(now)
    window = us_market_session_window(moment)
    timestamp = moment.timestamp()
    return window[0] if window and window[0] <= timestamp < window[1] else None


def seconds_until_us_market_open(now: datetime | None = None) -> float:
    eastern_now = _eastern_now(now)
    for offset in range(15):
        candidate = eastern_now + timedelta(days=offset)
        window = us_market_session_window(candidate)
        if window and window[0] > eastern_now.timestamp():
            return window[0] - eastern_now.timestamp()
    raise ValueError("exchange_calendar_has_no_upcoming_session")


def us_market_is_open(now: datetime | None = None) -> bool:
    return us_market_session_opened_at(now) is not None


def price_cache_retention_seconds(base: int, now: datetime | None = None) -> int:
    """Keep the last session through weekends/holidays without making it fresh."""
    return max(
        base, math.ceil(seconds_until_us_market_open(now)) + US_MARKET_OPEN_CACHE_TTL_SECONDS
    )


def closed_price_snapshot_usable(fetched_at: float, now: datetime | None = None) -> bool:
    moment = _eastern_now(now)
    for offset in range(15):
        window = us_market_session_window(moment - timedelta(days=offset))
        if window and window[1] <= moment.timestamp():
            return window[0] <= fetched_at <= moment.timestamp()
    return False


def last_close_snapshot_usable(fetched_at: float, now_ts: float) -> bool:
    """A shared last-close entry outlives the session calendar and is replaced at the next open."""
    return now_ts - fetched_at <= LAST_CLOSE_RETENTION_SECONDS


def provider_quote_cache_ttl_seconds(
    base_ttl_seconds: int,
    *,
    now: datetime | None = None,
) -> int:
    """Tighten quote TTL during the session and relax it while it is closed."""
    policy = get_market_provider_tier_policy()
    base_ttl = max(60, int(base_ttl_seconds))
    if us_market_is_open(now):
        return min(base_ttl, policy.batch_quote_open_ttl_seconds)
    return max(base_ttl, policy.quote_closed_ttl_seconds)


def us_extended_hours_is_open(now: datetime | None = None) -> bool:
    """True during US pre-market (04:00-09:30 ET) or after-hours (16:00-20:00 ET) on XNYS sessions."""
    eastern_now = _eastern_now(now)
    window = us_market_session_window(eastern_now)
    if window is None:
        return False
    ts = eastern_now.timestamp()
    if window[0] <= ts < window[1]:
        return False
    pre_open = datetime.combine(
        eastern_now.date(), dt_time(4, 0), tzinfo=eastern_now.tzinfo
    ).timestamp()
    post_close = datetime.combine(
        eastern_now.date(), dt_time(20, 0), tzinfo=eastern_now.tzinfo
    ).timestamp()
    return (pre_open <= ts < window[0]) or (window[1] <= ts < post_close)


def symbol_market_session_state(symbol: str, now: datetime | None = None) -> str:
    """Return ``'open'``, ``'extended'``, or ``'closed'`` for ``symbol``'s primary exchange."""
    exchange = infer_symbol_exchange(symbol)
    if exchange == "24X7":
        return "open"
    if exchange == "US":
        if us_market_is_open(now):
            return "open"
        if us_extended_hours_is_open(now):
            return "extended"
        return "closed"
    spec = _EXCHANGE_HOURS_LOCAL.get(exchange)
    if spec is None:
        return "open" if us_market_is_open(now) else "closed"
    tz_name, open_t, close_t = spec
    zone = ZoneInfo(tz_name)
    local_now = (now or datetime.fromtimestamp(time.time(), tz=zone)).astimezone(zone)
    # Saudi Tadawul trades Sun-Thu (weekday 6,0,1,2,3); most exchanges trade Mon-Fri (0..4).
    trading_weekdays = {6, 0, 1, 2, 3} if exchange == "SA" else {0, 1, 2, 3, 4}
    if local_now.weekday() not in trading_weekdays:
        return "closed"
    current_t = local_now.timetz().replace(tzinfo=None)
    return "open" if open_t <= current_t < close_t else "closed"


def provider_live_quote_ttl_seconds(
    symbols: Iterable[str] = (),
    *,
    now: datetime | None = None,
) -> int:
    """Session-aware fresh TTL for live quote views across US, extended, and global symbols."""
    policy = get_market_provider_tier_policy()
    states = {symbol_market_session_state(sym, now) for sym in symbols if str(sym or "").strip()}
    if not states:
        states = {
            "open"
            if us_market_is_open(now)
            else ("extended" if us_extended_hours_is_open(now) else "closed")
        }
    if "open" in states:
        return policy.live_quote_open_ttl_seconds
    if "extended" in states:
        return policy.live_quote_extended_ttl_seconds
    return policy.quote_closed_ttl_seconds


def provider_news_cache_ttl_seconds(*, now: datetime | None = None) -> int:
    """Session-aware fresh TTL for ticker/market news and article thumbnail metadata."""
    policy = get_market_provider_tier_policy()
    if us_market_is_open(now) or us_extended_hours_is_open(now):
        return policy.news_open_ttl_seconds
    return policy.news_closed_ttl_seconds


def provider_company_facts_ttl_seconds() -> int:
    return get_market_provider_tier_policy().company_facts_ttl_seconds


def provider_logo_ttl_seconds() -> int:
    return get_market_provider_tier_policy().logo_ttl_seconds


def provider_negative_quote_ttl_seconds() -> int:
    return get_market_provider_tier_policy().negative_quote_ttl_seconds


def provider_movers_open_ttl_seconds() -> int:
    return get_market_provider_tier_policy().movers_open_ttl_seconds
