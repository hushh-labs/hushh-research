"""Typed Chat proposal for an owner-reviewed goal and its task steps."""

from calendar import monthrange
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from google.adk.tools.tool_context import ToolContext

from hushh_mcp.agents.calendar.read_projection import turn_instant

GOAL_PLAN_TOOL = "propose_goal_plan"


def propose_goal_plan(
    title: str,
    outcome: str,
    steps: list[str],
    category: str = "",
    target_date: str = "",
    target_after_count: int = 0,
    target_after_unit: str = "",
    tool_context: ToolContext | None = None,
) -> dict:
    """Draft a goal when the person wants to plan or create one in Chat.

    Use a concise title, an observable outcome, and up to eight concrete task
    steps. Supply a short category that reflects the person's goal, preferring
    their wording when they provide one. Use General if no category fits.
    Suggest useful first actions from the outcome and the person's stated
    preferences, even if they supplied no steps. Keep steps neutral and
    owner-actionable. Never recommend specific lenders, interest rates,
    securities, tax positions, or medical or legal actions. Prefer collecting
    facts, defining requirements, and preparing questions for professionals.

    Pass target_date as YYYY-MM-DD, or use target_after_count and
    target_after_unit (days, weeks, months, or years) for an exact offset from
    today. Use only one form. Leave a fuzzy or unspecified timeframe undated.
    A missing trusted local date leaves the proposal undated. For a proposed
    date earlier than the person's local today, use a future date they gave,
    ask one focused question if timing materially matters, or leave it undated.

    Open a review for the owner to edit and save. Say the plan is ready for
    review. This tool saves and schedules nothing. For an explicit private Files
    scheduling request, offer its separate review through propose_file_schedule.
    """
    today = _owner_local_today(tool_context)
    try:
        if target_after_unit:
            if target_date:
                raise ValueError("Choose one target date form")
            resolved_date = _relative_target_date(target_after_count, target_after_unit, today)
        elif target_after_count != 0:
            raise ValueError("Missing target date unit")
        elif target_date:
            requested = _parse_target_date(target_date)
            if requested is None or (today is not None and requested < today):
                raise ValueError("Invalid or past goal date")
            resolved_date = requested.isoformat() if today is not None else None
        else:
            resolved_date = None
    except (OverflowError, ValueError):
        return {"status": "invalid_proposal"}
    return _build_goal_plan(title, outcome, steps, category, resolved_date)


def _owner_local_today(context: ToolContext | None) -> date | None:
    if context is None:
        return None
    instant = turn_instant(context)
    zone_name = context.state.get("hussh:timezone")
    if not isinstance(instant, datetime) or not isinstance(zone_name, str) or not zone_name:
        return None
    try:
        return instant.astimezone(ZoneInfo(zone_name)).date()
    except (OverflowError, ValueError, ZoneInfoNotFoundError):
        return None


def _relative_target_date(count: int, unit: str, today: date | None) -> str | None:
    if type(count) is not int or count < 0 or unit not in ("days", "weeks", "months", "years"):
        raise ValueError("Invalid goal date interval")
    if today is None:
        return None
    if unit in ("days", "weeks"):
        return (today + timedelta(days=count * (7 if unit == "weeks" else 1))).isoformat()
    months = count * (12 if unit == "years" else 1)
    year, month_from_zero = divmod(today.year * 12 + today.month - 1 + months, 12)
    month = month_from_zero + 1
    return date(year, month, min(today.day, monthrange(year, month)[1])).isoformat()


def _parse_target_date(value: object) -> date | None:
    if not isinstance(value, str) or len(value) != 10:
        return None
    try:
        parsed = date.fromisoformat(value)
    except ValueError:
        return None
    return parsed if parsed.isoformat() == value else None


def _build_goal_plan(
    title: object, outcome: object, steps: object, category: object, target_date: object = None
) -> dict:
    if (
        not isinstance(title, str)
        or not title.strip()
        or len(title) > 240
        or not isinstance(outcome, str)
        or not outcome.strip()
        or len(outcome) > 4_000
        or not isinstance(category, str)
        or len(category) > 80
        or (target_date is not None and _parse_target_date(target_date) is None)
        or not isinstance(steps, list)
        or len(steps) > 8
        or any(not isinstance(step, str) or not step.strip() or len(step) > 240 for step in steps)
    ):
        return {"status": "invalid_proposal"}
    return {
        "status": "proposal_ready",
        "type": "goals.plan",
        "title": title.strip(),
        "outcome": outcome.strip(),
        "category": category.strip() or None,
        "steps": [step.strip() for step in steps],
        **({"target_date": target_date} if target_date is not None else {}),
    }


def goal_plan_proposal_from_result(result: object) -> dict | None:
    """Project only displayable draft fields from the admitted tool result."""
    if not isinstance(result, dict):
        return None
    wrapped = result.get("result")
    payload = wrapped if isinstance(wrapped, dict) else result
    if payload.get("status") != "proposal_ready" or payload.get("type") != "goals.plan":
        return None
    category = payload.get("category")
    proposal = _build_goal_plan(
        payload.get("title"),
        payload.get("outcome"),
        payload.get("steps"),
        category if category is not None else "",
        payload.get("target_date"),
    )
    return proposal if proposal["status"] == "proposal_ready" else None
