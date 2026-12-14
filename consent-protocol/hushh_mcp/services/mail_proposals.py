"""Bounded, owner-local proposal labels. No event titles or calendar IDs enter Mail."""

from __future__ import annotations

import asyncio
import re
from collections.abc import Awaitable, Callable
from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo

Lookup = Callable[[str, str], Awaitable[list[dict[str, str]]]]


async def options(now: dict[str, str], lookup: Lookup | None) -> list[str]:
    zone = ZoneInfo(now["timezone"])
    day = date.fromisoformat(now["date"])
    labels: list[str] = []
    # Prefer distinct days. A successful empty result is busy, never a fallback.
    for _ in range(7):
        day += timedelta(days=1)
        if day.weekday() >= 5:
            continue
        try:
            windows = (
                await asyncio.wait_for(lookup(day.isoformat(), zone.key), 3) if lookup else None
            )
            gaps = (
                [
                    (
                        datetime.fromisoformat(w["start_at"]).astimezone(zone),
                        datetime.fromisoformat(w["end_at"]).astimezone(zone),
                    )
                    for w in windows
                ]
                if windows is not None
                else None
            )
        except Exception:
            # Tentative alternatives only. The writer must never assert availability.
            gaps = None
            lookup = None
        for hour in (10, 14, 11, 15, 9, 13, 16):
            start = datetime.combine(day, time(hour), zone)
            if gaps is None or any(
                a <= start and start + timedelta(minutes=30) <= b for a, b in gaps
            ):
                labels.append(start.strftime("%a %d %b %H:%M %Z"))
                break
        if len(labels) == 2:
            break
    return labels


def valid(body: str, labels: list[str]) -> bool:
    """Check the writer honoured the explicit rescheduling contract."""
    if labels and (
        "?" not in body or re.search(r"\bI (?:can offer|am free|am available)\b", body, re.I)
    ):
        return False
    return bool(re.search(r"\b(sorry|apologi[sz]e|apologies)\b", body, re.I)) and all(
        label in body for label in labels
    )
