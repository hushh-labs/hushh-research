"""Public Market cache orchestration with request-resolved dependencies."""

import hashlib
import logging
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Callable

from hushh_mcp.market_data.movers import (
    MOVERS_COVERAGE_VERSION,
    MOVERS_REFRESH_SECONDS,
    complete_movers,
    mover_payload,
    mover_refresh_regressed,
)
from hushh_mcp.market_data.ports import MarketDataUnavailable
from hushh_mcp.services.market_history_policy import daily_history_cache_window
from hushh_mcp.services.market_refresh_policy import (
    LAST_CLOSE_RETENTION_SECONDS,
    MarketPriceRefreshPaused,
    closed_price_snapshot_usable,
    last_close_snapshot_usable,
    market_price_refresh_scope,
    price_cache_retention_seconds,
    us_market_session_opened_at,
)

from ._shared_last_close import merge_index_quotes

logger = logging.getLogger(__name__)


@dataclass
class PublicModuleCache:
    cache: Any
    get_store: Callable
    clock: Callable
    is_open: Callable
    fresh_ttl: Callable
    safe_float: Callable
    refresh_prefixes: tuple[str, ...]
    sensitive_prefixes: tuple[str, ...]
    # Shared price entries kept past the last session: they are price modules, so a
    # closed exchange never refreshes them, and they replay for the retention window.
    last_close_prefixes: tuple[str, ...] = ()
    shared_refresh_keys: frozenset[str] = frozenset()
    index_keys: frozenset[str] = frozenset()

    async def read(
        self,
        *,
        key: str,
        fresh_ttl_seconds: int,
        stale_ttl_seconds: int,
        fetcher: Any,
        warm_source: str = "request",
        serve_stale_while_revalidate: bool = True,
    ) -> tuple[Any, bool, int, str, bool]:
        now_ts = self.clock()
        moment = datetime.fromtimestamp(now_ts, tz=timezone.utc)
        last_close = key.startswith(self.last_close_prefixes)
        price_module = last_close or key.startswith(self.refresh_prefixes)
        closed = price_module and not self.is_open()
        if key.startswith(self.sensitive_prefixes):
            stale_ttl_seconds = price_cache_retention_seconds(stale_ttl_seconds, moment)
        if last_close:
            stale_ttl_seconds = max(stale_ttl_seconds, LAST_CLOSE_RETENTION_SECONDS)
        # Tighten the fresh window during US market hours and relax it when closed,
        # for price-sensitive modules. Stale TTL is preserved so degradation and
        # serve-stale-while-revalidate behavior are unchanged.
        fresh_ttl_seconds = self.fresh_ttl(key, fresh_ttl_seconds)
        fresh_after_ts = (
            us_market_session_opened_at(datetime.fromtimestamp(now_ts, tz=timezone.utc))
            if key.startswith(self.sensitive_prefixes)
            else None
        )
        if key.startswith("stock_history:"):
            fresh_ttl_seconds, fresh_after_ts = daily_history_cache_window(moment)

        hit, store, l2_entry = await self.lookup(
            key, now_ts, moment, closed, fresh_ttl_seconds, fresh_after_ts, last_close
        )
        if hit is not None:
            return hit

        # Enable true stale-while-revalidate during regular market hours for
        # assembled/composite views (home, movers, sectors, macro, news, sparklines)
        # once they have already been refreshed in the current trading session.
        # Keep raw spot-quote/index/pick bundles synchronous on TTL expiry so
        # callers explicitly requesting live quote refreshes never receive expired
        # spot prices, and always rebuild synchronously across the 09:30 ET open.
        existing_for_swr = self.cache.peek(key)
        is_raw_quote_key = key.startswith(("quotes:", "picks:", "indices:"))
        in_current_session = fresh_after_ts is None or (
            existing_for_swr is not None and existing_for_swr.fetched_at >= fresh_after_ts
        )
        allow_swr = (
            serve_stale_while_revalidate
            and in_current_session
            and (fresh_after_ts is None or not is_raw_quote_key)
        )

        result = await self.cache.get_or_refresh(
            key,
            fresh_ttl_seconds=fresh_ttl_seconds,
            stale_ttl_seconds=stale_ttl_seconds,
            fetcher=lambda: self.refresh(
                key, price_module, fetcher, store, fresh_ttl_seconds, stale_ttl_seconds
            ),
            serve_stale_while_revalidate=allow_swr,
            fresh_after_ts=fresh_after_ts,
            should_refresh=lambda value: self.has_recoverable_degradation(key, value),
        )
        tier = "live"
        cache_hit = False
        if result.stale:
            if l2_entry and l2_entry.is_stale_servable(now_ts):
                tier = "postgres"
                cache_hit = True
            else:
                tier = "memory"
                cache_hit = True
        logger.debug(
            "[Kai Market] module=%s warm_source=%s tier=%s hit=%s stale=%s age=%ss",
            key,
            warm_source,
            tier,
            cache_hit,
            result.stale,
            result.age_seconds,
        )
        return (result.value, result.stale, result.age_seconds, tier, cache_hit)

    def has_recoverable_degradation(self, key: str, payload: Any) -> bool:
        if key.startswith("movers:"):
            # Retire old sampled payloads once. New incomplete observations still
            # obey the normal session TTL, instead of retrying for every viewer.
            return mover_payload(payload).get("coverage_version") != MOVERS_COVERAGE_VERSION
        # Incomplete indices are retried on the next scheduled or on-demand window.
        if key in self.index_keys or not isinstance(payload, dict):
            return False
        provider_status = payload.get("provider_status")
        applies_to_key = (
            key.startswith("quotes:")
            or key.startswith("picks:")
            or key.startswith("home:")
            or key.startswith("home:baseline:")
            or key.startswith("home:personalized:")
        )
        if not applies_to_key:
            return False
        is_home_key = key.startswith("home:")
        if isinstance(provider_status, dict):
            if not is_home_key:
                if any(str(value or "partial") != "ok" for value in provider_status.values()):
                    return True
            else:
                # Optional sub-modules (sparklines, analyst recommendations, single-pick
                # gaps, or partial news) must not invalidate a healthy Market Home cache
                # on every request and cause perpetual rebuild storms. Only retry when
                # core index quotes failed.
                core_index_keys = ("quote:^GSPC", "quote:^IXIC", "quote:^DJI", "quote:^RUT")
                if any(
                    str(provider_status.get(idx_key) or "ok") == "failed"
                    for idx_key in core_index_keys
                    if idx_key in provider_status
                ):
                    return True
        if is_home_key:
            # Only treat home as degraded when watchlist or spotlight cards lack
            # usable prices; a single unquoted pick among ~150 symbols is normal.
            for row_key in ("watchlist", "spotlights"):
                rows = payload.get(row_key)
                if not isinstance(rows, list):
                    continue
                for row in rows:
                    if not isinstance(row, dict):
                        continue
                    if str(row.get("filtered_out_reason") or "").strip():
                        continue
                    if str(row.get("quote_status") or "").strip().lower() == "unsupported":
                        continue
                    if row.get("degraded") and self.safe_float(row.get("price")) is None:
                        return True
        return False

    async def lookup(
        self, key, now_ts, moment, closed, fresh_ttl_seconds, fresh_after_ts, last_close=False
    ):
        def usable(fetched_at: float) -> bool:
            if last_close:
                return last_close_snapshot_usable(fetched_at, now_ts)
            return closed_price_snapshot_usable(fetched_at, moment)

        existing_l1 = self.cache.peek(key)
        if (
            not closed
            and existing_l1
            and (now_ts - existing_l1.fetched_at) <= fresh_ttl_seconds
            and (fresh_after_ts is None or existing_l1.fetched_at >= fresh_after_ts)
            and not self.has_recoverable_degradation(key, existing_l1.value)
        ):
            return (
                (
                    existing_l1.value,
                    False,
                    max(0, int(now_ts - existing_l1.fetched_at)),
                    "memory",
                    True,
                ),
                None,
                None,
            )

        store = None
        l2_entry = None
        try:
            store = self.get_store()
            l2_entry = await store.get_entry(key)
        except Exception as exc:
            # L2 is optional. Never fail the request path when Postgres cache is unavailable.
            logger.warning("[Kai Market] L2 cache read skipped for %s: %s", key, type(exc).__name__)
            store = None
            l2_entry = None
        if (
            not closed
            and l2_entry
            and l2_entry.is_fresh(now_ts)
            and now_ts - l2_entry.updated_at_ts <= fresh_ttl_seconds
            and (fresh_after_ts is None or l2_entry.updated_at_ts >= fresh_after_ts)
            and not self.has_recoverable_degradation(key, l2_entry.payload)
        ):
            self.cache.seed_entry(key, l2_entry.payload, l2_entry.updated_at_ts)
            return (
                (l2_entry.payload, False, l2_entry.age_seconds(now_ts), "postgres", True),
                store,
                l2_entry,
            )

        # Seed stale L2 into L1 so L1 stale-on-error can serve fallback.
        if (
            l2_entry
            and (l2_entry.is_stale_servable(now_ts) or (closed and usable(l2_entry.updated_at_ts)))
            and (existing_l1 is None or l2_entry.updated_at_ts > existing_l1.fetched_at)
        ):
            self.cache.seed_entry(key, l2_entry.payload, l2_entry.updated_at_ts)

        if closed:
            saved = self.cache.peek(key)
            if saved and usable(saved.fetched_at):
                tier = (
                    "postgres"
                    if l2_entry and saved.fetched_at == l2_entry.updated_at_ts
                    else "memory"
                )
                return (
                    (saved.value, True, max(0, int(now_ts - saved.fetched_at)), tier, True),
                    store,
                    l2_entry,
                )
            raise MarketPriceRefreshPaused("market_closed_no_cached_price")

        return None, store, l2_entry

    async def refresh(
        self, key, price_module, fetcher, store, fresh_ttl_seconds, stale_ttl_seconds
    ) -> Any:
        async def publish() -> Any:
            return await self.fetch_and_publish(
                key, price_module, fetcher, store, fresh_ttl_seconds, stale_ttl_seconds
            )

        if key not in self.shared_refresh_keys or fresh_ttl_seconds <= 0:
            return await publish()

        retry_key = f"refresh:{key}"
        if self.cache.is_provider_in_cooldown(retry_key):
            raise MarketDataUnavailable("shared_market_refresh_cooldown")
        retry_seconds = MOVERS_REFRESH_SECONDS if key.startswith("movers:") else fresh_ttl_seconds
        if store is None:
            self.cache.mark_provider_cooldown(retry_key, retry_seconds)
            return await publish()

        # Coordinate request and scheduled refreshes across replicas. A failed
        # provider attempt consumes the window as well, so retries stay bounded.
        # Mark local cooldown only after acquiring the advisory lock (or observing
        # an active shared cooldown), so lock contention never self-blocks a replica
        # from reading the fresh entry published by the peer holding the lock.
        result: Any = None

        async def refresh_if_due() -> None:
            nonlocal result
            attempt = await store.get_entry(retry_key)
            if attempt and attempt.is_fresh(self.clock()):
                remaining = max(1, int(attempt.fresh_until_ts - self.clock()))
                self.cache.mark_provider_cooldown(retry_key, min(retry_seconds, remaining))
                raise MarketDataUnavailable("shared_market_refresh_cooldown")
            self.cache.mark_provider_cooldown(retry_key, retry_seconds)
            await store.set_entry(
                cache_key=retry_key,
                payload={"attempted": True},
                fresh_ttl_seconds=retry_seconds,
                stale_ttl_seconds=retry_seconds,
            )
            result = await publish()

        lock_key = int.from_bytes(
            hashlib.sha256(retry_key.encode()).digest()[:8], "big", signed=True
        )
        if not await store.try_with_advisory_lock(lock_key=lock_key, callback=refresh_if_due):
            raise MarketDataUnavailable("shared_market_refresh_in_progress")
        return result

    async def fetch_and_publish(
        self, key, price_module, fetcher, store, fresh_ttl_seconds, stale_ttl_seconds
    ) -> Any:
        requested_at = self.clock()
        if price_module:
            with market_price_refresh_scope():
                value = await fetcher()
        else:
            value = await fetcher()
        completed_session = (
            us_market_session_opened_at(datetime.fromtimestamp(self.clock(), tz=timezone.utc))
            if key.startswith(self.sensitive_prefixes)
            else None
        )
        if key.startswith("stock_history:"):
            completed_session = daily_history_cache_window(
                datetime.fromtimestamp(self.clock(), tz=timezone.utc)
            )[1]
        if completed_session is not None and requested_at < completed_session:
            # Nested caches may have been read before opening. Rebuild once
            # under the new session before stamping this assembled snapshot.
            if price_module:
                with market_price_refresh_scope():
                    value = await fetcher()
            else:
                value = await fetcher()
        previous = self.cache.peek(key)
        if key.startswith("movers:") and previous and complete_movers(previous.value):
            if not complete_movers(value):
                raise MarketDataUnavailable("movers_incomplete_refresh")
            now = datetime.fromtimestamp(self.clock(), tz=timezone.utc)
            if mover_refresh_regressed(previous.value, value, now):
                raise MarketDataUnavailable("movers_regressed_refresh")
        if key in self.index_keys and previous:
            quotes = merge_index_quotes(previous.value.get("quotes") or {}, value["quotes"])
            value = {
                **value,
                "quotes": quotes,
                "provider_status": {
                    **value.get("provider_status", {}),
                    **{
                        f"quote:{symbol}": "partial"
                        for symbol, quote in quotes.items()
                        if isinstance(quote, dict) and quote.get("is_stale")
                    },
                },
            }
        provider_status = {}
        if isinstance(value, dict) and isinstance(value.get("provider_status"), dict):
            provider_status = value.get("provider_status") or {}
        if store is not None:
            try:
                await store.set_entry(
                    cache_key=key,
                    payload=value,
                    fresh_ttl_seconds=fresh_ttl_seconds,
                    stale_ttl_seconds=stale_ttl_seconds,
                    provider_status=provider_status,
                )
            except Exception as exc:
                logger.warning(
                    "[Kai Market] L2 cache write skipped for %s: %s", key, type(exc).__name__
                )
        return value
