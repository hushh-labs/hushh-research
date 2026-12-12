# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Present a recurring or deferred private-pod task proposal in Chat."""

from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone
from typing import Any, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from google.adk.tools.tool_context import ToolContext

POD_SCHEDULE_TOOL = "propose_pod_schedule"
POD_SCHEDULE_CONTROL_TOOL = "review_pod_schedule_control"
_POD_SCHEDULE_REPEATS = frozenset({"once", "daily", "weekdays", "weekly", "monthly"})


def propose_pod_schedule(
    title: str,
    instruction: str,
    repeat: Literal["once", "daily", "weekdays", "weekly", "monthly"] = "daily",
    run_at: str = "",
    timezone_name: str = "UTC",
    ends_at: str = "",
    goal_title: str = "",
) -> dict[str, Any]:
    """Propose a general scheduled or recurring private-pod task for owner review.

    Use when the owner asks One to run a recurring briefing, inbox digest,
    calendar prep, portfolio check, or scheduled reminder inside their private
    pod. Resolve relative times with get_current_time first. Nothing runs on a
    schedule until the owner confirms the exact terms in Chat. For recurring
    work ask when it should end. Pass run_at as an ISO 8601 instant with offset.
    For an inclusive final date, pass ends_at as YYYY-MM-DD and timezone_name
    as the owner's IANA zone. For an exact cutoff, pass an ISO 8601 instant
    with offset. Runs at or after that instant are excluded. Never set expiry
    equal to a run the owner wants included. Leave ends_at empty for a one-time run. Pass goal_title
    only when the owner explicitly wants to link to an existing saved goal.
    """
    clean_title = " ".join(str(title or "").split()).strip()[:80]
    clean_instruction = " ".join(str(instruction or "").split()).strip()[:360]
    if not clean_title or not clean_instruction:
        return {"status": "invalid_argument", "message": "title and instruction are required."}
    if repeat not in _POD_SCHEDULE_REPEATS:
        return {"status": "invalid_argument", "message": "Choose a supported recurrence."}
    clean_tz = " ".join(str(timezone_name or "UTC").split()).strip()[:64] or "UTC"
    instant = _instant(run_at)
    end = _schedule_expiry(ends_at, clean_tz) if repeat != "once" else None
    linked_goal = " ".join(str(goal_title or "").split()).strip()
    if len(linked_goal) > 240:
        return {"status": "invalid_argument", "message": "Choose a saved goal by its title."}
    return {
        "status": "proposal_ready",
        "type": "pod.scheduled_task",
        "title": clean_title,
        "instruction": clean_instruction,
        "repeat": repeat,
        "run_at": instant,
        "timezone": clean_tz,
        **({"ends_at": end} if end else {}),
        **({"goal_title": linked_goal} if linked_goal else {}),
    }


def _schedule_expiry(value: str, zone: str) -> str | None:
    """Convert an inclusive local date to the scheduler's exclusive cutoff."""
    if not isinstance(value, str) or len(value) != 10:
        return _instant(value)
    try:
        last_day = date.fromisoformat(value)
        if last_day.isoformat() != value:
            return None
        boundary = datetime.combine(last_day + timedelta(days=1), time.min, ZoneInfo(zone))
        return boundary.astimezone(timezone.utc).isoformat(timespec="seconds")
    except (OverflowError, ValueError, ZoneInfoNotFoundError):
        return None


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


def review_pod_schedule_control(
    operation: Literal["view", "pause", "resume"],
    query: str = "",
    refer_to_last: bool = False,
    tool_context: ToolContext | None = None,
) -> dict[str, Any]:
    """Show a saved run or review a pause or resume inside Dev Chat.

    Pass a short title or phrase the owner gave. Set refer_to_last only when
    the owner refers to a schedule just used in this conversation, such as
    "resume it" or "pause the daily reminder" after scheduling it. Leave query
    empty for that reference. Use view for the status, result, or pending
    approval of a run. The review tool cannot inspect or change a schedule.
    """
    from hushh_mcp.one_adk.goal_plan_proposal import goal_conversation_enabled

    if tool_context is None or not goal_conversation_enabled(tool_context.state.get):
        return {"status": "invalid_proposal"}
    offer = {
        "status": "review_requested",
        "type": "pod.schedule_control",
        "operation": operation,
        "query": query,
        "refer_to_last": refer_to_last,
    }
    return pod_schedule_control_from_result(offer) or {"status": "invalid_proposal"}


def pod_schedule_control_from_result(result: object) -> dict[str, Any] | None:
    if not isinstance(result, dict):
        return None
    wrapped = result.get("result")
    payload = wrapped if isinstance(wrapped, dict) else result
    operation = payload.get("operation")
    query = payload.get("query")
    recent = payload.get("refer_to_last")
    if (
        payload.get("status") != "review_requested"
        or payload.get("type") != "pod.schedule_control"
        or operation not in ("view", "pause", "resume")
        or not isinstance(query, str)
        or len(query) > 160
        or not all(ch.isprintable() for ch in query)
        or not isinstance(recent, bool)
        or (recent and query.strip())
    ):
        return None
    return {
        "status": "review_requested",
        "type": "pod.schedule_control",
        "operation": operation,
        "query": query.strip(),
        "refer_to_last": recent,
    }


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
        or not 0 < len(title.strip()) <= 80
        or not isinstance(instruction, str)
        or not 0 < len(instruction.strip()) <= 360
        or not isinstance(repeat, str)
        or repeat not in _POD_SCHEDULE_REPEATS
        or not isinstance(tz, str)
        or not 0 < len(tz.strip()) <= 64
    ):
        return None
    instant, end = payload.get("run_at"), payload.get("ends_at")
    goal_title = payload.get("goal_title")
    if goal_title is not None and (
        not isinstance(goal_title, str)
        or not 0 < len(goal_title.strip()) <= 240
        or not all(ch.isprintable() for ch in goal_title)
    ):
        return None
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
        **({"goal_title": goal_title.strip()} if goal_title else {}),
    }
