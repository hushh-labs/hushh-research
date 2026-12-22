"""Shared public L1/L2 reads for analysis; no owner context is persisted."""

from __future__ import annotations

import logging
import math
import time
from contextlib import nullcontext
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable

from hushh_mcp.services.market_cache_store import get_market_cache_store_service
from hushh_mcp.services.market_data_provider import MarketDataRequest
from hushh_mcp.services.market_insights_cache import market_insights_cache
from hushh_mcp.services.market_refresh_policy import (
    PRICE_MARKET_OPERATIONS,
    MarketPriceRefreshPaused,
    closed_price_snapshot_usable,
    last_close_snapshot_usable,
    market_price_refresh_scope,
    price_cache_retention_seconds,
    provider_company_facts_ttl_seconds,
    provider_news_cache_ttl_seconds,
    provider_quote_cache_ttl_seconds,
    us_market_is_open,
    us_market_session_opened_at,
)

logger = logging.getLogger(__name__)


def _symbol_variants(symbol: str) -> tuple[str, ...]:
    cleaned = str(symbol or "").strip().upper()
    if not cleaned:
        return ()
    variants = [cleaned]
    if "." in cleaned:
        variants.append(cleaned.replace(".", "-"))
    elif "-" in cleaned:
        variants.append(cleaned.replace("-", "."))
    return tuple(dict.fromkeys(variants))


def _has_positive_price(quote: Any) -> bool:
    if not isinstance(quote, dict):
        return False
    price = quote.get("price")
    return (
        isinstance(price, (int, float))
        and not isinstance(price, bool)
        and math.isfinite(price)
        and price > 0
    )


def _quote_observation_ts(row: dict[str, Any] | None, *, fallback_ts: float = 0.0) -> float:
    """Parse the quote's observed market timestamp into UTC epoch seconds for monotonic comparison."""
    if not isinstance(row, dict):
        return fallback_ts
    for key in ("quoted_at", "fetched_at", "as_of"):
        raw = row.get(key)
        if not raw:
            continue
        if isinstance(raw, (int, float)) and not isinstance(raw, bool) and math.isfinite(raw):
            return float(raw)
        if isinstance(raw, str):
            text = raw.strip()
            if not text:
                continue
            try:
                parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
                if parsed.tzinfo is None:
                    parsed = parsed.replace(tzinfo=timezone.utc)
                return parsed.timestamp()
            except ValueError:
                continue
    return fallback_ts


def _extract_symbol_quote_from_payload(payload: Any, symbol: str) -> dict[str, Any] | None:
    if not isinstance(payload, dict):
        return None
    variants = _symbol_variants(symbol)
    if not variants:
        return None
    nested_quotes = payload.get("quotes")
    if isinstance(nested_quotes, dict):
        for variant in variants:
            candidate = nested_quotes.get(variant)
            if isinstance(candidate, dict) and _has_positive_price(candidate):
                return dict(candidate)
    for variant in variants:
        candidate = payload.get(variant)
        if isinstance(candidate, dict) and _has_positive_price(candidate):
            return dict(candidate)
    if _has_positive_price(payload):
        payload_symbol = str(payload.get("ticker") or payload.get("symbol") or "").strip().upper()
        if not payload_symbol or payload_symbol in variants:
            return dict(payload)
    return None


def _quote_from_history_payload(symbol: str, payload: Any) -> dict[str, Any] | None:
    if not isinstance(payload, dict):
        return None
    raw_points = payload.get("points")
    if not isinstance(raw_points, list) or not raw_points:
        return None
    valid: dict[float, float] = {}
    for point in raw_points:
        if not isinstance(point, dict):
            continue
        t_val, p_val = point.get("t"), point.get("p")
        if (
            isinstance(t_val, (int, float))
            and not isinstance(t_val, bool)
            and math.isfinite(t_val)
            and isinstance(p_val, (int, float))
            and not isinstance(p_val, bool)
            and math.isfinite(p_val)
            and p_val > 0
        ):
            try:
                observed = datetime.fromtimestamp(t_val, tz=timezone.utc)
            except (ValueError, OverflowError, OSError):
                continue
            if observed.year >= 1970:
                valid[float(t_val)] = float(p_val)
    if not valid:
        return None
    closes = sorted(valid.items())
    last_t, last_p = closes[-1]
    prev_p = closes[-2][1] if len(closes) >= 2 else None
    change = round(last_p - prev_p, 4) if prev_p is not None else None
    change_pct = round((last_p / prev_p - 1) * 100.0, 4) if prev_p else None
    quoted_at = datetime.fromtimestamp(last_t, tz=timezone.utc).isoformat()
    normalized = str(symbol).strip().upper()
    return {
        "ticker": normalized,
        "symbol": normalized,
        "price": round(last_p, 4),
        "close": round(last_p, 4),
        "previous_close": round(prev_p, 4) if prev_p is not None else None,
        "change": change,
        "change_percent": change_pct,
        "instrument_type": "EQUITY",
        "market_state": "closed",
        "quoted_at": quoted_at,
        "source": "cached_last_close_history",
        "is_stale": True,
        "stale_reason": "market_closed",
    }


@dataclass(frozen=True)
class ClosedQuoteReplay:
    value: Any
    cache_tier: str
    cached_at: float


async def _resolve_closed_shared_quote_fallback(
    request: MarketDataRequest,
    *,
    key: str,
    moment: datetime,
    store: Any,
) -> ClosedQuoteReplay | None:
    """Resolve a closed-market US quote from shared L1/L2 last-close caches (no live HTTP)."""
    if request.exchange != "US" or request.operation not in {"quote", "quotes"}:
        return None
    symbols = [str(sym).strip().upper() for sym in request.symbols if str(sym).strip()]
    if not symbols:
        return None

    now_ts = moment.timestamp()

    # 1. Sibling allow_slow_fallbacks provider key (:0 vs :1) in L1 or L2.
    sibling_key = (
        key[:-2] + (":0" if key.endswith(":1") else ":1") if key.endswith((":0", ":1")) else None
    )
    if sibling_key:
        sibling_l1 = market_insights_cache.peek(sibling_key)
        if sibling_l1 and (
            closed_price_snapshot_usable(sibling_l1.fetched_at, moment)
            or last_close_snapshot_usable(sibling_l1.fetched_at, now_ts)
        ):
            return ClosedQuoteReplay(
                _quote_stale_view(
                    sibling_l1.value, "market_closed", batch=request.operation == "quotes"
                ),
                "memory",
                sibling_l1.fetched_at,
            )
        try:
            sibling_l2 = await store.get_entry(sibling_key)
            if sibling_l2 and (
                closed_price_snapshot_usable(sibling_l2.updated_at_ts, moment)
                or last_close_snapshot_usable(sibling_l2.updated_at_ts, now_ts)
            ):
                return ClosedQuoteReplay(
                    _quote_stale_view(
                        sibling_l2.payload, "market_closed", batch=request.operation == "quotes"
                    ),
                    "postgres",
                    sibling_l2.updated_at_ts,
                )
        except Exception:
            pass

    # 2. Shared L1 entries (picks:us:*, quotes:*, provider:*) within 7-day last-close window.
    l1_entries = market_insights_cache.items_with_prefix(("picks:us:", "quotes:", "provider:"))
    l1_entries.sort(key=lambda pair: pair[1].fetched_at, reverse=True)
    l2_picks_entries: list[Any] | None = None

    resolved: dict[str, dict[str, Any]] = {}
    cache_tier = "memory"
    oldest_cached_at = now_ts
    for sym in symbols:
        found: dict[str, Any] | None = None
        found_tier = "memory"
        found_at = 0.0
        found_obs_ts = 0.0

        def _consider(candidate: dict[str, Any] | None, *, tier: str, cached_ts: float) -> None:
            nonlocal found, found_tier, found_at, found_obs_ts
            if not candidate:
                return
            obs_ts = _quote_observation_ts(candidate, fallback_ts=cached_ts)
            if found is None or obs_ts > found_obs_ts + 0.5:
                found = candidate
                found_tier = tier
                found_at = cached_ts
                found_obs_ts = obs_ts

        for _, cached_entry in l1_entries:
            if not last_close_snapshot_usable(cached_entry.fetched_at, now_ts):
                continue
            _consider(
                _extract_symbol_quote_from_payload(cached_entry.value, sym),
                tier="memory",
                cached_ts=cached_entry.fetched_at,
            )

        if hasattr(store, "find_latest_by_prefix"):
            if l2_picks_entries is None:
                try:
                    l2_picks_entries = await store.find_latest_by_prefix("picks:us:", limit=6)
                except Exception:
                    l2_picks_entries = []
            for entry in l2_picks_entries:
                if not last_close_snapshot_usable(entry.updated_at_ts, now_ts):
                    continue
                _consider(
                    _extract_symbol_quote_from_payload(entry.payload, sym),
                    tier="postgres",
                    cached_ts=entry.updated_at_ts,
                )

        # 2b. Per-symbol L2 Postgres quote row (`quotes:sym:v1:{SYM}`) within 7-day last-close window.
        if hasattr(store, "get_entry"):
            for variant in _symbol_variants(sym):
                sym_l2_key = f"quotes:sym:v1:{variant}"
                try:
                    sym_l2 = await store.get_entry(sym_l2_key)
                    if sym_l2 and last_close_snapshot_usable(sym_l2.updated_at_ts, now_ts):
                        _consider(
                            _extract_symbol_quote_from_payload(sym_l2.payload, sym),
                            tier="postgres",
                            cached_ts=sym_l2.updated_at_ts,
                        )
                except Exception:
                    continue

        # 3. Cached daily close history (stock_history:v1:{SYM}:{period}) in L1 or L2.
        if found is None:
            for variant in _symbol_variants(sym):
                for period in ("1mo", "1w", "3mo", "1y", "max"):
                    hist_key = f"stock_history:v1:{variant}:{period}"
                    hist_l1 = market_insights_cache.peek(hist_key)
                    if hist_l1 and last_close_snapshot_usable(hist_l1.fetched_at, now_ts):
                        found = _quote_from_history_payload(sym, hist_l1.value)
                        if found:
                            found_at = hist_l1.fetched_at
                            break
                    try:
                        hist_l2 = await store.get_entry(hist_key)
                        if hist_l2 and last_close_snapshot_usable(hist_l2.updated_at_ts, now_ts):
                            found = _quote_from_history_payload(sym, hist_l2.payload)
                            if found:
                                found_at = hist_l2.updated_at_ts
                                found_tier = "postgres"
                                break
                    except Exception:
                        continue
                if found:
                    break

        if found:
            resolved[sym] = _quote_stale_view(found, "market_closed", batch=False)
            oldest_cached_at = min(oldest_cached_at, found_at)
            if found_tier == "postgres":
                cache_tier = found_tier

    # 4. Private Pods have no Postgres credentials for shared L2 cache reads.
    #    When US markets are closed and local L1 is cold, read the Hub's public,
    #    zero-PII `/api/market/quotes` last-close replay (which itself obeys the
    #    closed-market rule and serves from Hub Postgres L2 without hitting live
    #    external providers) and seed pod-local L1 for sub-millisecond repeat reads.
    still_missing = [sym for sym in symbols if sym not in resolved]
    if still_missing:
        from hushh_mcp.runtime_settings import pod_mode

        if pod_mode():
            from hushh_mcp.operons.finance.fetchers import _fetch_hub_public_quotes

            try:
                hub_quotes = await _fetch_hub_public_quotes(still_missing)
            except Exception:
                hub_quotes = {}
            for sym in still_missing:
                hub_row = hub_quotes.get(sym)
                if not _has_positive_price(hub_row):
                    continue
                stale_row = _quote_stale_view(hub_row, "market_closed", batch=False)
                resolved[sym] = stale_row
                market_insights_cache.seed_entry(f"quotes:pod_hub:{sym}", stale_row, now_ts)
                if cache_tier == "memory":
                    cache_tier = "hub_public_cache"

    if not resolved:
        return None
    if request.operation == "quotes":
        return ClosedQuoteReplay(resolved, cache_tier, oldest_cached_at)
    return ClosedQuoteReplay(resolved[symbols[0]], cache_tier, oldest_cached_at)


async def cached_market_provider_read(
    request: MarketDataRequest,
    *,
    provider_identity: str,
    fetcher: Callable[[], Awaitable[Any]],
) -> Any:
    # Include source configuration and all query dimensions; never include tokens.
    key = (
        f"provider:{provider_identity}:{request.operation}:"
        f"{','.join(request.symbols)}:{request.days_back}:{request.exchange}:"
        f"{int(request.allow_slow_fallbacks)}"
    )
    price_sensitive = request.operation in PRICE_MARKET_OPERATIONS and request.exchange == "US"
    if price_sensitive:
        fresh = provider_quote_cache_ttl_seconds(600)
    elif request.operation == "news":
        fresh = provider_news_cache_ttl_seconds()
    elif request.operation in {"ratios", "price_targets"}:
        fresh = provider_company_facts_ttl_seconds()
    else:
        fresh = 21_600
    stale = max(fresh * 4, 3_600)
    fence = us_market_session_opened_at() if price_sensitive else None
    return await cached_public_information(
        key,
        fresh=fresh,
        stale=stale,
        fence=fence,
        fetcher=fetcher,
        provider_identity=provider_identity,
        session_sensitive=price_sensitive,
        quote_batch=request.operation == "quotes",
        fallback_request=request,
    )


def _quote_stale_view(value: Any, reason: str | None, *, batch: bool = False) -> Any:
    if isinstance(value, dict) and "price" in value:
        return {**value, "is_stale": True, "stale_reason": reason}
    if batch and isinstance(value, dict):
        return {symbol: _quote_stale_view(quote, reason) for symbol, quote in value.items()}
    return value


def _closed_public_price(key: str, moment: datetime, *, quote_batch: bool = False) -> Any:
    saved = market_insights_cache.peek(key)
    if saved and closed_price_snapshot_usable(saved.fetched_at, moment):
        return _quote_stale_view(saved.value, "market_closed", batch=quote_batch)
    raise MarketPriceRefreshPaused("market_closed_no_cached_price")


async def cached_public_information(
    key: str,
    *,
    fresh: int,
    stale: int,
    fetcher: Callable[[], Awaitable[Any]],
    fence: float | None = None,
    provider_identity: str = "SEC EDGAR",
    session_sensitive: bool = False,
    quote_batch: bool = False,
    fallback_request: MarketDataRequest | None = None,
) -> Any:
    now = time.time()
    moment = datetime.fromtimestamp(now, tz=timezone.utc)
    closed = session_sensitive and not us_market_is_open(moment)
    if session_sensitive:
        stale = price_cache_retention_seconds(stale, moment)
    l1 = market_insights_cache.peek(key)
    if (
        not closed
        and l1
        and now - l1.fetched_at <= fresh
        and (fence is None or l1.fetched_at >= fence)
    ):
        return l1.value

    store = get_market_cache_store_service()
    try:
        entry = await store.get_entry(key)
        if (
            entry
            and (
                entry.is_stale_servable(now)
                or (closed and closed_price_snapshot_usable(entry.updated_at_ts, moment))
            )
            and (l1 is None or entry.updated_at_ts > l1.fetched_at)
        ):
            market_insights_cache.seed_entry(key, entry.payload, entry.updated_at_ts)
    except Exception:
        logger.warning("market_provider_cache_read_failed operation=%s", key)

    if closed:
        try:
            return _closed_public_price(key, moment, quote_batch=quote_batch)
        except MarketPriceRefreshPaused:
            if fallback_request is not None:
                shared_fallback = await _resolve_closed_shared_quote_fallback(
                    fallback_request,
                    key=key,
                    moment=moment,
                    store=store,
                )
                if shared_fallback is not None:
                    return shared_fallback.value
            raise

    async def refresh() -> Any:
        requested_at = time.time()
        with market_price_refresh_scope() if session_sensitive else nullcontext():
            value = await fetcher()
        opening = us_market_session_opened_at() if session_sensitive else None
        if opening is not None and requested_at < opening:
            with market_price_refresh_scope():
                value = await fetcher()
        try:
            await store.set_entry(
                cache_key=key,
                payload=value,
                fresh_ttl_seconds=fresh,
                stale_ttl_seconds=stale,
                provider_status={"provider": provider_identity},
            )
        except Exception:
            logger.warning("market_provider_cache_write_failed operation=%s", key)
        return value

    result = await market_insights_cache.get_or_refresh(
        key,
        fresh_ttl_seconds=fresh,
        stale_ttl_seconds=stale,
        fetcher=refresh,
        serve_stale_while_revalidate=False,
        fresh_after_ts=fence,
    )
    if result.stale:
        from hushh_mcp.services.market_provider_telemetry import record_provider_degradation

        record_provider_degradation(key)
        return _quote_stale_view(result.value, result.stale_reason, batch=quote_batch)
    return result.value
