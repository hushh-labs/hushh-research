"""When waiting mail may be read with AI, and with what. No model, no storage, no clock of its own.

One group read is one request. It runs on its own only with Mail open, 30 minutes after the last
read, an hour after a failure, and at most 5 times a day for one owner across their mailboxes.
A day is a UTC day. The owner's Read now ignores those limits, but never runs twice at once.
The record passed in is what was written before the last request was made, so the limits hold
across tabs, devices and restarts.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

GROUP_GAP_SECONDS = 1800
FAILURE_PAUSE_SECONDS = 3600
AUTOMATIC_READS_PER_DAY = 5
# How long one read may keep others out. A process that died releases itself this way. It must
# outlast the slowest read: the model's own 240 s limit and the Gmail reads before it.
READ_LEASE_SECONDS = 330
_DAY = 86400


@dataclass(frozen=True)
class GroupDecision:
    run: bool
    # What to read: the waiting conversations, starred and important first, then the longest waiting.
    threads: tuple[str, ...] = ()
    requests: int = 1
    # The earliest moment an automatic read may run, when this one may not.
    next_at: float | None = None
    reason: str = ""


def _day(now: float) -> str:
    return datetime.fromtimestamp(now, timezone.utc).date().isoformat()


def reading_order(waiting: dict[str, list]) -> tuple[str, ...]:
    return tuple(sorted(waiting, key=lambda t: (-waiting[t][0], waiting[t][1])))


def may_read_group(
    *,
    waiting: dict[str, list],
    record: dict[str, Any],
    others: list[dict[str, Any]],
    read_after: float,
    now: float,
    read_now: bool,
    mail_open: bool,
) -> GroupDecision:
    """May the waiting mail be read now? `others` are the records of the owner's other mailboxes."""
    if not waiting:
        return GroupDecision(False, reason="nothing_waiting")
    if record.get("busy", 0) > now:
        return GroupDecision(False, reason="already_reading")
    threads = reading_order(waiting)
    if read_now:
        return GroupDecision(True, threads)
    if not mail_open:
        return GroupDecision(False, reason="mail_closed")
    after, reason = read_after, "too_soon"
    if record.get("last"):
        after = max(after, record["last"] + GROUP_GAP_SECONDS)
    if record.get("failed") and record["failed"] + FAILURE_PAUSE_SECONDS > after:
        after, reason = record["failed"] + FAILURE_PAUSE_SECONDS, "after_failure"
    used = sum(int(r.get("auto", 0)) for r in [record, *others] if r.get("day") == _day(now))
    if used >= AUTOMATIC_READS_PER_DAY:
        after, reason = max(after, (now // _DAY + 1) * _DAY), "daily_limit"
    if after > now:
        return GroupDecision(False, next_at=after, reason=reason)
    return GroupDecision(True, threads)


def claimed(record: dict[str, Any], *, now: float, read_now: bool) -> dict[str, Any]:
    """The record to write before asking."""
    day = _day(now)
    used = int(record.get("auto", 0)) if record.get("day") == day else 0
    return {
        **record,
        "day": day,
        "auto": used + (0 if read_now else 1),
        "last": now,
        "busy": now + READ_LEASE_SECONDS,
    }


def released(
    record: dict[str, Any], before: dict[str, Any], *, now: float, asked: bool, failed: bool
) -> dict[str, Any]:
    """The record once the read is over. One that asked nothing costs nothing."""
    if not asked:
        kept = {key: value for key, value in record.items() if key not in ("day", "auto", "last")}
        kept.update({key: before[key] for key in ("day", "auto", "last") if key in before})
    else:
        kept = dict(record)
        if failed:
            kept["failed"] = now
        else:
            kept.pop("failed", None)
    kept.pop("busy", None)
    return kept
