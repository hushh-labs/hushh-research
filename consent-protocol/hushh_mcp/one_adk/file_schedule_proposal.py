"""Present a one-file schedule review in Chat. Grant no execution authority."""

from datetime import datetime, timezone
from typing import Literal

FILE_SCHEDULE_TOOL = "propose_file_schedule"
_FILE_SCHEDULE_REPEAT = frozenset({"daily", "weekdays", "weekly", "monthly"})


def propose_file_schedule(
    run_at: str = "",
    repeat: Literal["once", "daily", "weekdays", "weekly", "monthly"] = "once",
    monthly_rule: Literal["last_day"] | None = None,
) -> dict[str, str | None]:
    """Offer a review for organizing one private Files library upload later.

    Use only for an explicit request to organize a private Files upload later.
    Resolve relative times with get_current_time. Supply the first run in ISO
    8601 with an explicit offset or leave it empty when unknown. Supply the
    requested recurrence. Use weekdays for Monday through Friday, or weekly
    for another weekly pattern and let the owner choose days in review.
    Use monthly with monthly_rule set to last_day for an explicit month-end
    request. Leave monthly_rule unset for a fixed numbered day.
    The owner picks the file and confirms the timing and end in Chat. Say the draft is
    ready for review. This tool reads and schedules nothing. Never substitute
    immediate organization or Google Drive. If unavailable, explain that the
    current runtime cannot prepare the schedule.
    """
    if not isinstance(repeat, str) or (repeat != "once" and repeat not in _FILE_SCHEDULE_REPEAT):
        return {"status": "invalid_argument"}
    if monthly_rule is not None and (repeat != "monthly" or monthly_rule != "last_day"):
        return {"status": "invalid_argument"}
    instant = None
    if isinstance(run_at, str) and len(run_at) <= 40:
        try:
            parsed = datetime.fromisoformat(run_at)
            if parsed.utcoffset() is not None:
                instant = parsed.astimezone(timezone.utc).isoformat(timespec="seconds")
        except (ValueError, OverflowError):
            pass
    result = {"status": "proposal_ready", "type": "files.schedule_organization", "run_at": instant}
    if repeat in _FILE_SCHEDULE_REPEAT:
        result["repeat"] = repeat
    if monthly_rule is not None:
        result["monthly_rule"] = monthly_rule
    return result


def file_schedule_proposal_from_result(result: object) -> dict[str, str | None] | None:
    """Project only the time and recurrence of an admitted Files review draft."""
    if not isinstance(result, dict):
        return None
    wrapped = result.get("result")
    payload = wrapped if isinstance(wrapped, dict) else result
    if (
        payload.get("status") != "proposal_ready"
        or payload.get("type") != "files.schedule_organization"
        or "run_at" not in payload
    ):
        return None
    instant = payload["run_at"]
    if instant is not None:
        if not isinstance(instant, str) or len(instant) != 25:
            return None
        try:
            parsed = datetime.fromisoformat(instant)
            if parsed.utcoffset() is None:
                return None
            canonical = parsed.astimezone(timezone.utc)
        except (ValueError, OverflowError):
            return None
        if canonical.isoformat(timespec="seconds") != instant:
            return None
    proposal = {
        "status": "proposal_ready",
        "type": "files.schedule_organization",
        "run_at": instant,
    }
    if "repeat" in payload:
        repeat = payload["repeat"]
        if not isinstance(repeat, str) or repeat not in _FILE_SCHEDULE_REPEAT:
            return None
        proposal["repeat"] = repeat
    if "monthly_rule" in payload:
        if proposal.get("repeat") != "monthly" or payload["monthly_rule"] != "last_day":
            return None
        proposal["monthly_rule"] = "last_day"
    return proposal
