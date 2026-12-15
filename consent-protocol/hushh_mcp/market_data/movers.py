"""Observed mover selection shared by the producer and its cache admission check."""

import math
from datetime import datetime, timedelta
from typing import Any

MIN_MOVERS = 3
MOVERS_COVERAGE_VERSION = 1
MOVERS_REFRESH_SECONDS = 1200
MOVER_OBSERVATION_WINDOW = timedelta(minutes=20)
MAX_US_MOVER_CHANGE_PCT = 250.0
MIN_US_MOVER_CHANGE_PCT = -95.0


def number(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return None
    return parsed if math.isfinite(parsed) else None


def observation_time(value: Any) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        stamp = datetime.fromisoformat(value)
    except ValueError:
        return None
    return stamp if stamp.tzinfo is not None else None


def select_movers(rows: Any, bucket: str, limit: int = 8) -> list[dict]:
    if not isinstance(rows, (list, tuple)):
        return []
    selected: dict[str, dict] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        symbol = str(row.get("symbol") or "").strip().upper()
        price, change = number(row.get("price")), number(row.get("change_pct"))
        if not symbol or symbol.startswith("^") or price is None or price <= 0:
            continue
        if change is None or (bucket == "gainers" and change <= 0):
            continue
        if bucket == "losers" and change >= 0:
            continue
        # Reject unadjusted reverse-split / corrupt quote outliers (e.g. +2157%).
        if change > MAX_US_MOVER_CHANGE_PCT or change < MIN_US_MOVER_CHANGE_PCT:
            continue
        if row.get("isEtf") or row.get("isFund"):
            continue
        selected.setdefault(symbol, {**row, "symbol": symbol})
    return sorted(
        selected.values(),
        key=lambda row: (
            number(row.get("volume")) or 0
            if bucket == "active"
            else number(row.get("change_pct")) or 0
        ),
        reverse=bucket != "losers",
    )[:limit]


def mover_payload(value: Any) -> dict:
    if isinstance(value, (tuple, list)) and value:
        value = value[0]
    return value if isinstance(value, dict) else {}


def complete_movers(value: Any) -> bool:
    payload = mover_payload(value)
    if payload.get("universe") == "tracked_watchlist" or "Watchlist Fallback" in (
        payload.get("source_tags") or []
    ):
        return False
    return all(
        len(select_movers(payload.get(bucket) or [], bucket)) >= MIN_MOVERS
        for bucket in ("gainers", "losers")
    )


def mover_refresh_regressed(previous: Any, candidate: Any, now: datetime) -> bool:
    """Compare the provider's timestamps independently for each directional ranking."""

    def latest_observation(payload: dict, bucket: str) -> datetime | None:
        return max(
            (
                stamp
                for row in select_movers(payload.get(bucket), bucket)
                if (stamp := observation_time(row.get("as_of"))) is not None
            ),
            default=None,
        )

    saved, incoming = mover_payload(previous), mover_payload(candidate)
    for bucket in ("gainers", "losers"):
        saved_at = latest_observation(saved, bucket)
        if saved_at is None:
            continue
        incoming_at = latest_observation(incoming, bucket)
        if incoming_at is None:
            # FMP may omit timestamps. Resume using it when the last dated list
            # is outside the observation window, without inferring a quote time.
            if now - saved_at < MOVER_OBSERVATION_WINDOW:
                return True
        elif incoming_at < saved_at:
            return True
    return False


def stale_movers(value: Any) -> dict:
    """Annotate a retained snapshot without mutating its observations or cache entry."""
    payload = mover_payload(value)
    return {
        **payload,
        "stale": True,
        "degraded": True,
        **{
            bucket: [
                {**row, "is_stale": True, "degraded": True}
                for row in payload.get(bucket, [])
                if isinstance(row, dict)
            ]
            for bucket in ("gainers", "losers", "active")
        },
    }


def assemble_movers(primary: dict, fallback: dict, retrieved_at: str | None) -> tuple[dict, dict]:
    buckets = {
        bucket: select_movers((primary.get(bucket) or []) + (fallback.get(bucket) or []), bucket)
        for bucket in ("gainers", "losers", "active")
    }
    observations = [
        stamp
        for rows in buckets.values()
        for row in rows
        if (stamp := observation_time(row.get("as_of"))) is not None
    ]
    payload = {
        **buckets,
        "as_of": max(observations).isoformat() if observations else None,
        "retrieved_at": retrieved_at,
        "coverage_version": MOVERS_COVERAGE_VERSION,
        "source_tags": sorted(
            {tag for rows in buckets.values() for row in rows for tag in row.get("source_tags", [])}
        ),
        "degraded": not complete_movers(buckets),
    }
    statuses = {
        f"movers:{bucket}": "ok"
        if len(rows) >= (1 if bucket == "active" else MIN_MOVERS)
        else "partial"
        for bucket, rows in buckets.items()
    }
    return payload, statuses
