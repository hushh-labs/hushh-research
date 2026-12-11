# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Present a recurring or deferred private-pod task proposal in Chat."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Literal

POD_SCHEDULE_TOOL = "propose_pod_schedule"
_POD_SCHEDULE_REPEATS = frozenset({"once", "daily", "weekdays", "weekly", "monthly"})


def propose_pod_schedule(
    title: str,
    instruction: str,
    repeat: Literal["once", "daily", "weekdays", "weekly", "monthly"] = "daily",
    run_at: str = "",
    timezone_name: str = "UTC",
    ends_at: str = "",
) -> dict[str, Any]:
    """Propose a general scheduled or recurring private-pod task for owner review.

    Use when the owner asks One to run a recurring briefing, inbox digest,
    calendar prep, portfolio check, or scheduled reminder inside their private
    pod. Resolve relative times with get_current_time first. Nothing runs on a
    schedule until the owner confirms the exact terms in Chat. For recurring
    work ask when it should end. Pass run_at and ends_at as ISO 8601 instants
    with offsets. Leave ends_at empty for a one-time run.
    """
    clean_title = " ".join(str(title or "").split()).strip()[:120]
    clean_instruction = " ".join(str(instruction or "").split()).strip()[:360]
    if not clean_title or not clean_instruction:
        return {"status": "invalid_argument", "message": "title and instruction are required."}
    if repeat not in _POD_SCHEDULE_REPEATS:
        return {"status": "invalid_argument", "message": "Choose a supported recurrence."}
    clean_tz = " ".join(str(timezone_name or "UTC").split()).strip()[:64] or "UTC"
    instant = _instant(run_at)
    end = _instant(ends_at) if repeat != "once" else None
    return {
        "status": "proposal_ready",
        "type": "pod.scheduled_task",
        "title": clean_title,
        "instruction": clean_instruction,
        "repeat": repeat,
        "run_at": instant,
        "timezone": clean_tz,
        **({"ends_at": end} if end else {}),
    }


def _instant(value: object) -> str | None:
    if not isinstance(value, str) or not 0 < len(value.strip()) <= 40:
        return None
    try:
        parsed = datetime.fromisoformat(value.strip())
        if parsed.utcoffset() is not None:
            return parsed.astimezone(timezone.utc).isoformat(timespec="seconds")
    except (OverflowError, ValueError):
        pass
    return None


def pod_schedule_proposal_from_result(result: object) -> dict[str, Any] | None:
    """Validate and project a general pod schedule proposal without untrusted fields."""
    if not isinstance(result, dict):
        return None
    wrapped = result.get("result")
    payload = wrapped if isinstance(wrapped, dict) else result
    if payload.get("status") != "proposal_ready" or payload.get("type") != "pod.scheduled_task":
        return None
    title = payload.get("title")
    instruction = payload.get("instruction")
    repeat = payload.get("repeat")
    tz = payload.get("timezone", "UTC")
    if (
        not isinstance(title, str)
        or not 0 < len(title.strip()) <= 120
        or not isinstance(instruction, str)
        or not 0 < len(instruction.strip()) <= 360
        or not isinstance(repeat, str)
        or repeat not in _POD_SCHEDULE_REPEATS
        or not isinstance(tz, str)
        or not 0 < len(tz.strip()) <= 64
    ):
        return None
    instant, end = payload.get("run_at"), payload.get("ends_at")
    if (instant is not None and _instant(instant) != instant) or (
        end is not None and (_instant(end) != end or repeat == "once")
    ):
        return None
    return {
        "status": "proposal_ready",
        "type": "pod.scheduled_task",
        "title": title.strip(),
        "instruction": instruction.strip(),
        "repeat": repeat,
        "run_at": instant,
        "timezone": tz.strip(),
        **({"ends_at": end} if end else {}),
    }
