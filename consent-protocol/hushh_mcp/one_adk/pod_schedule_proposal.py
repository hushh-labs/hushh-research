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
) -> dict[str, Any]:
    """Propose a general scheduled or recurring private-pod task for owner review.

    Use when the owner asks One to run a recurring briefing, inbox digest,
    calendar prep, portfolio check, or scheduled reminder inside their private
    pod. Resolve relative times with get_current_time first. Nothing runs on a
    schedule until the owner confirms the proposal card in Chat.
    """
    clean_title = " ".join(str(title or "").split()).strip()[:120]
    clean_instruction = " ".join(str(instruction or "").split()).strip()[:360]
    if not clean_title or not clean_instruction:
        return {"status": "invalid_argument", "message": "title and instruction are required."}
    chosen_repeat = repeat if repeat in _POD_SCHEDULE_REPEATS else "daily"
    clean_tz = " ".join(str(timezone_name or "UTC").split()).strip()[:64] or "UTC"
    instant: str | None = None
    if isinstance(run_at, str) and 0 < len(run_at.strip()) <= 40:
        try:
            parsed = datetime.fromisoformat(run_at.strip())
            if parsed.utcoffset() is not None:
                instant = parsed.astimezone(timezone.utc).isoformat(timespec="seconds")
        except (ValueError, OverflowError):
            instant = None
    return {
        "status": "proposal_ready",
        "type": "pod.scheduled_task",
        "title": clean_title,
        "instruction": clean_instruction,
        "repeat": chosen_repeat,
        "run_at": instant,
        "timezone": clean_tz,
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
        or not 0 < len(title.strip()) <= 120
        or not isinstance(instruction, str)
        or not 0 < len(instruction.strip()) <= 360
        or not isinstance(repeat, str)
        or repeat not in _POD_SCHEDULE_REPEATS
        or not isinstance(tz, str)
        or not 0 < len(tz.strip()) <= 64
    ):
        return None
    instant = payload.get("run_at")
    if instant is not None:
        if not isinstance(instant, str) or len(instant) != 25:
            return None
        try:
            parsed = datetime.fromisoformat(instant)
            if (
                parsed.utcoffset() is None
                or parsed.astimezone(timezone.utc).isoformat(timespec="seconds") != instant
            ):
                return None
        except (ValueError, OverflowError):
            return None
    return {
        "status": "proposal_ready",
        "type": "pod.scheduled_task",
        "title": title.strip(),
        "instruction": instruction.strip(),
        "repeat": repeat,
        "run_at": instant,
        "timezone": tz.strip(),
    }
