"""FMP (Financial Modeling Prep) daily call-budget tracking.

Purpose: give us a real, on-disk record of every outbound FMP call so we can
study actual usage against the plan's daily call limit (Basic plan = 250
calls/day) and drive an adaptive throttle instead of guessing.

- Every recorded call appends one JSON line to
  `consent-protocol/tmp/fmp_call_budget/<UTC-date>.jsonl` (gitignored `tmp/`,
  never committed - local/UAT-runtime study data only).
- An in-memory daily counter (reset at UTC midnight) backs cheap budget
  checks (`get_calls_used_today`, `is_budget_critical`) so hot request paths
  never have to read the snapshot file back.
- Day boundary is UTC. FMP does not publish a documented per-account reset
  timezone; UTC is the conservative, verifiable default (matches virtually
  every metered API convention) - if FMP's actual reset differs, this only
  affects when the in-memory counter rolls over, not correctness of the
  recorded snapshots themselves (each row carries its own UTC timestamp).
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from hushh_mcp.services.market_refresh_policy import get_market_provider_tier_policy

logger = logging.getLogger(__name__)

_LOCK = threading.RLock()
_DAILY_COUNTS: dict[str, int] = {}
_SHARED_SYNC_TS: dict[str, float] = {}
_SNAPSHOT_DIR = Path(__file__).resolve().parents[2] / "tmp" / "fmp_call_budget"
_SHARED_SYNC_INTERVAL_SECONDS = 30.0


def _environment_tier() -> str:
    env = (
        str(
            os.getenv("ENVIRONMENT")
            or os.getenv("HUSHH_ENVIRONMENT")
            or os.getenv("NODE_ENV")
            or "development"
        )
        .strip()
        .lower()
    )
    if env in {"prod", "production"}:
        return "production"
    if env in {"uat", "staging"}:
        return "uat"
    return "development"


def _default_daily_limit() -> int:
    explicit_env_limit = str(os.getenv("FMP_ENV_DAILY_CALL_LIMIT", "") or "").strip()
    if explicit_env_limit:
        try:
            return max(1, int(explicit_env_limit))
        except ValueError:
            pass
    raw = str(os.getenv("FMP_DAILY_CALL_LIMIT", "250")).strip()
    try:
        total = max(1, int(raw))
    except ValueError:
        total = 250
    # When FMP_DAILY_CALL_LIMIT is explicitly overridden in unit tests, honor it directly.
    if "FMP_DAILY_CALL_LIMIT" in os.environ:
        return total
    # Partition shared 250/day Basic quota so non-Production (UAT/Dev) never starves Production.
    prod_share = get_market_provider_tier_policy().fmp_prod_budget_share
    if _environment_tier() == "production":
        return max(1, int(round(total * prod_share)))
    non_prod_pool = max(10, total - int(round(total * prod_share)))
    return max(5, non_prod_pool // 2)


def _today_key(now: datetime | None = None) -> str:
    moment = now or datetime.now(timezone.utc)
    return moment.strftime("%Y-%m-%d")


def _append_snapshot(
    *,
    now: datetime,
    day_key: str,
    endpoint: str,
    status_code: int | None,
    cache_key: str | None,
    running_count: int,
) -> None:
    try:
        _SNAPSHOT_DIR.mkdir(parents=True, exist_ok=True)
        row: dict[str, Any] = {
            "ts": now.isoformat(),
            "endpoint": endpoint,
            "status_code": status_code,
            "cache_key": cache_key,
            "running_count_today": running_count,
        }
        path = _SNAPSHOT_DIR / f"{day_key}.jsonl"
        with path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(row) + "\n")
    except Exception as exc:
        logger.debug("[FMP Budget] snapshot write skipped: %s", exc)


def record_fmp_call(
    *,
    endpoint: str,
    status_code: int | None = None,
    cache_key: str | None = None,
) -> int:
    """Record one real outbound FMP HTTP call. Returns today's running count.

    Call this exactly once per actual network request sent to FMP (not per
    cache hit) so the counter and snapshots reflect real quota consumption.
    """
    now = datetime.now(timezone.utc)
    day_key = _today_key(now)
    with _LOCK:
        count = _DAILY_COUNTS.get(day_key, 0) + 1
        _DAILY_COUNTS[day_key] = count
        # Bound memory: drop any counters for days other than today/yesterday.
        if len(_DAILY_COUNTS) > 4:
            for stale_key in [k for k in _DAILY_COUNTS if k < day_key][:-1]:
                _DAILY_COUNTS.pop(stale_key, None)

    _append_snapshot(
        now=now,
        day_key=day_key,
        endpoint=endpoint,
        status_code=status_code,
        cache_key=cache_key,
        running_count=count,
    )

    limit = _default_daily_limit()
    milestone = max(1, limit // 10)
    if count >= limit or count % milestone == 0:
        logger.warning(
            "[FMP Budget] %s/%s calls used today (%s) - last endpoint=%s",
            count,
            limit,
            day_key,
            endpoint,
        )
    _schedule_shared_budget_sync(day_key, local_count=count)
    return count


async def _sync_shared_budget_entry(day_key: str, local_count: int) -> None:
    """Synchronize replica-local FMP counts through Postgres L2 `kai_market_cache_entries`."""
    if os.getenv("TESTING", "").strip().lower() in {"1", "true", "yes"}:
        return
    try:
        from db.connection import get_pool
        from hushh_mcp.services.market_cache_store import get_market_cache_store_service

        store = get_market_cache_store_service()
        await store.ensure_table()
        cache_key = f"budget:fmp:v1:{_environment_tier()}:{day_key}"
        pool = await get_pool()
        async with pool.acquire() as conn:
            row = await conn.fetchrow(
                """
                INSERT INTO kai_market_cache_entries (
                    cache_key, payload_json, fresh_until, stale_until, provider_status_json, updated_at
                )
                VALUES (
                    $1,
                    jsonb_build_object('calls', $2::int),
                    NOW() + INTERVAL '2 days',
                    NOW() + INTERVAL '3 days',
                    '{"provider":"fmp_budget"}'::jsonb,
                    NOW()
                )
                ON CONFLICT (cache_key) DO UPDATE SET
                    payload_json = jsonb_build_object(
                        'calls',
                        GREATEST(
                            COALESCE((kai_market_cache_entries.payload_json->>'calls')::int, 0) + 1,
                            $2::int
                        )
                    ),
                    updated_at = NOW()
                RETURNING (payload_json->>'calls')::int AS calls
                """,
                cache_key,
                int(local_count),
            )
        shared_calls = int(row["calls"]) if row and row["calls"] is not None else local_count
        with _LOCK:
            _DAILY_COUNTS[day_key] = max(_DAILY_COUNTS.get(day_key, 0), shared_calls)
            _SHARED_SYNC_TS[day_key] = time.time()
    except Exception as exc:  # noqa: BLE001 - fail-safe fallback to process-local counter
        logger.debug("[FMP Budget] shared DB sync skipped: %s", type(exc).__name__)


def _schedule_shared_budget_sync(day_key: str, *, local_count: int) -> None:
    if os.getenv("TESTING", "").strip().lower() in {"1", "true", "yes"}:
        return
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    loop.create_task(_sync_shared_budget_entry(day_key, local_count))


def get_calls_used_today() -> int:
    with _LOCK:
        return _DAILY_COUNTS.get(_today_key(), 0)


def get_daily_limit() -> int:
    return _default_daily_limit()


def get_calls_remaining_today() -> int:
    return max(0, get_daily_limit() - get_calls_used_today())


def is_budget_critical(*, reserve_ratio: float = 0.1) -> bool:
    """True once remaining calls drop to/below `reserve_ratio` of the daily
    limit (default: last 10%). Callers use this as a safety valve to skip
    non-essential background refreshes and preserve headroom for real user
    requests."""
    limit = get_daily_limit()
    if limit <= 0:
        return False
    return get_calls_remaining_today() <= max(1, int(limit * reserve_ratio))


def budget_status_snapshot() -> dict[str, Any]:
    """Cheap status dict for logging/diagnostics endpoints."""
    used = get_calls_used_today()
    limit = get_daily_limit()
    return {
        "date_utc": _today_key(),
        "calls_used_today": used,
        "daily_limit": limit,
        "calls_remaining_today": max(0, limit - used),
        "is_critical": is_budget_critical(),
    }
