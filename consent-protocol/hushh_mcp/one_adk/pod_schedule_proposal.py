# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Present a recurring or deferred private-pod task proposal in Chat."""

from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone
from typing import Any, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from google.adk.tools.tool_context import ToolContext

from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE

POD_SCHEDULE_TOOL = "propose_pod_schedule"
POD_SCHEDULE_CONTROL_TOOL = "review_pod_schedule_control"
_POD_SCHEDULE_REPEATS = frozenset({"once", "daily", "weekdays", "weekly", "monthly"})
_POD_SCHEDULE_CONTROL_OPS = frozenset({"view", "pause", "resume", "cancel"})

# A truthfulness rule, not a feature rollout: typed Chat on every environment.
# The review control is shown only with the reply whose turn produced it and
# closes when the owner sends another message, so One must never point at a
# card it did not produce in this reply (#10928, UAT 2026-12-14).
SCHEDULE_REVIEW_INSTRUCTION = (
    "\n\nFor a scheduled private-agent run, explain what will happen and when in plain Chat. "
    "Ask one question at a time about required missing details, including the end of "
    "a repeating schedule. For an inclusive final day pass ends_at as YYYY-MM-DD in the "
    "schedule timezone. A precise expiry excludes a run at that instant. For email, "
    "distinguish text for the owner to copy from a request to send after approval. "
    "If unclear, ask which before proposing. Keep schedule titles to 80 characters. When the "
    "terms are ready use propose_pod_schedule. Only in a reply where propose_pod_schedule "
    "returned proposal_ready, invite the owner to select 'Confirm schedule' here in Chat. "
    "Never mention a card or a control above or below, and never claim the run is scheduled "
    "until the app confirms it. If no proposal was ready in this reply, say nothing is "
    "scheduled yet and give the one next step you can take, such as the detail you still "
    "need. An earlier review closes when the owner sends a new message. If the owner "
    "confirms or agrees in words, call propose_pod_schedule once with the agreed terms "
    "instead of pointing to an earlier review. If the owner asks to check, pause, resume, "
    "or cancel a saved run, call review_pod_schedule_control with that same operation "
    "instead of creating a new schedule. A reference such as 'resume it' can use the run "
    "just reviewed in this conversation. Wait for the app to confirm any change."
)


def schedule_review_instruction(state_getter: object) -> str:
    """The schedule review rule for typed Chat only; voice and background runs never see it."""
    if callable(state_getter) and state_getter(STATE_EXECUTION_SURFACE) == "typed_chat":
        return SCHEDULE_REVIEW_INSTRUCTION
    return ""


def format_schedule_local_time(
    instant_iso: str | None, timezone_name: str
) -> tuple[str | None, str | None]:
    """Render an ISO instant in the owner's local timezone with an explicit timezone label."""
    if not instant_iso:
        return None, None
    try:
        parsed = datetime.fromisoformat(instant_iso.strip().replace("Z", "+00:00"))
        if parsed.utcoffset() is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
    except (OverflowError, ValueError):
        return None, None
    clean_tz = " ".join(str(timezone_name or "UTC").split()).strip()[:64] or "UTC"
    try:
        zone = ZoneInfo(clean_tz)
        resolved_zone = clean_tz
    except ZoneInfoNotFoundError:
        zone = ZoneInfo("UTC")
        resolved_zone = "UTC"
    local_dt = parsed.astimezone(zone)
    local_iso = local_dt.isoformat(timespec="seconds")
    tz_abbr = local_dt.tzname() or resolved_zone
    hour_12 = local_dt.hour % 12 or 12
    ampm = "AM" if local_dt.hour < 12 else "PM"
    tz_label = f"{tz_abbr} ({resolved_zone})" if tz_abbr != resolved_zone else resolved_zone
    display = (
        f"{local_dt.strftime('%a, %b')} {local_dt.day}, {local_dt.year} "
        f"at {hour_12}:{local_dt.minute:02d} {ampm} {tz_label}"
    )
    return local_iso, display


def propose_pod_schedule(
    title: str,
    instruction: str,
    repeat: Literal["once", "daily", "weekdays", "weekly", "monthly"] = "daily",
    run_at: str = "",
    timezone_name: str = "",
    ends_at: str = "",
    goal_title: str = "",
    tool_context: ToolContext | None = None,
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
    owner_zone = tool_context.state.get("hussh:timezone") if tool_context else None
    clean_tz = str(timezone_name or "").strip() or str(owner_zone or "UTC").strip()
    try:
        ZoneInfo(clean_tz)
    except (ValueError, ZoneInfoNotFoundError):
        return {"status": "invalid_argument", "message": "Choose a valid IANA time zone."}
    instant = _instant(run_at)
    end = _schedule_expiry(ends_at, clean_tz) if repeat != "once" else None
    run_at_local, display_time = format_schedule_local_time(instant, clean_tz)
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
        **({"run_at_local": run_at_local} if run_at_local else {}),
        **({"display_time": display_time} if display_time else {}),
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
    operation: Literal["view", "pause", "resume", "cancel"],
    query: str = "",
    refer_to_last: bool = False,
    tool_context: ToolContext | None = None,
) -> dict[str, Any]:
    """Show a saved reminder or schedule, or review a pause, resume, or cancel action in Chat.

    Works across all environments in typed Chat. Pass a short title or phrase
    the owner gave. Set refer_to_last only when the owner refers to a schedule
    just used in this conversation, such as "resume it", "pause the daily
    reminder", or "cancel that reminder". Leave query empty for that reference.
    Use view for the status, result, or pending approval of a run.
    """
    if tool_context is None or tool_context.state.get(STATE_EXECUTION_SURFACE) != "typed_chat":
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
        or operation not in _POD_SCHEDULE_CONTROL_OPS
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
    try:
        ZoneInfo(tz.strip())
    except (ValueError, ZoneInfoNotFoundError):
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
    run_at_local, display_time = format_schedule_local_time(instant, tz.strip())
    return {
        "status": "proposal_ready",
        "type": "pod.scheduled_task",
        "title": title.strip(),
        "instruction": instruction.strip(),
        "repeat": repeat,
        "run_at": instant,
        "timezone": tz.strip(),
        **({"run_at_local": run_at_local} if run_at_local else {}),
        **({"display_time": display_time} if display_time else {}),
        **({"ends_at": end} if end else {}),
        **({"goal_title": goal_title.strip()} if goal_title else {}),
    }
