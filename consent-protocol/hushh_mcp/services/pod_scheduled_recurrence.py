"""Calendar slots and bounded recovery for an owner-approved recurring schedule."""

from dataclasses import dataclass

from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused, next_run_after

DELIVERY_GRACE_SECONDS = 5 * 60
LATEST_RUN_WINDOW_SECONDS = 24 * 60 * 60
MAX_CALENDAR_STEPS = 367  # A schedule's authorization lasts at most 366 days.


@dataclass(frozen=True)
class RecurrenceSlot:
    original_at: int
    effective_at: int


def scheduled_slot(row: dict) -> RecurrenceSlot:
    effective_at = row.get("regular_run_at") or row["next_run_at"]
    return RecurrenceSlot(row.get("occurrence_anchor_at") or effective_at, effective_at)


def following_slot(row: dict, previous: RecurrenceSlot, after: int) -> RecurrenceSlot | None:
    def next_original(due: int, cutoff: int) -> int | None:
        return next_run_after(
            due,
            row["repeat"],
            row["timezone"],
            cutoff,
            anchor_at=row["first_run_at"],
            weekdays=row.get("weekdays"),
        )

    overrides = {
        entry["original_run_at"]: entry["run_at"] for entry in row.get("occurrence_overrides") or ()
    }
    original_at = previous.original_at
    if not overrides:
        following = next_original(original_at, after)
        return RecurrenceSlot(following, following) if following is not None else None

    for _ in range(MAX_CALENDAR_STEPS):
        following = next_original(original_at, original_at)
        if following is None or following >= row["authorization_expires_at"]:
            return None
        original_at = following
        effective_at = overrides.get(original_at, original_at)
        if effective_at is not None and effective_at > after:
            return RecurrenceSlot(original_at, effective_at)
    raise ScheduleRefused("SCHEDULE_CLOCK_RANGE_REFUSED")


def set_scheduled_slot(row: dict, slot: RecurrenceSlot) -> None:
    row["next_run_at"] = slot.effective_at
    if slot.original_at != slot.effective_at:
        row["occurrence_anchor_at"] = slot.original_at
    else:
        row.pop("occurrence_anchor_at", None)
    if row.get("occurrence_overrides"):
        remaining = [
            entry
            for entry in row["occurrence_overrides"]
            if entry["original_run_at"] >= slot.original_at
        ]
        if remaining:
            row["occurrence_overrides"] = remaining
        else:
            row.pop("occurrence_overrides", None)


def replacement_for_missed_slot(row: dict, now: int) -> tuple[bool, RecurrenceSlot | None]:
    policy = row.get("missed_run_policy")
    head = scheduled_slot(row)
    if not policy or row.get("regular_run_at") or now - head.effective_at < DELIVERY_GRACE_SECONDS:
        return False, None
    if policy == "skip":
        return True, following_slot(row, head, now)

    latest = head
    for _ in range(MAX_CALENDAR_STEPS):
        following = following_slot(row, latest, latest.effective_at)
        if following is None or following.effective_at > now:
            if now - latest.effective_at > LATEST_RUN_WINDOW_SECONDS:
                return True, following
            return (False, None) if latest == head else (True, latest)
        latest = following
    raise ScheduleRefused("SCHEDULE_CLOCK_RANGE_REFUSED")
