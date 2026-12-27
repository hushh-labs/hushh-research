"""Calendar slots and bounded recovery for an owner-approved recurring schedule."""

from dataclasses import dataclass

from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused, next_run_after

DELIVERY_GRACE_SECONDS = 5 * 60
LATEST_RUN_WINDOW_SECONDS = 24 * 60 * 60
MAX_CALENDAR_STEPS = 367  # A schedule's authorization lasts at most 366 days.
MAX_OCCURRENCE_OVERRIDES = 32
EDITABLE_RECURRING_CAPABILITIES = frozenset(
    {
        "agent_files.organize_file.v1",
        "agent_one.execute_task.v1",
    }
)


def update_ended_approval(row: dict, incarnation: str, now: float) -> bool:
    """An agent update ended this approval, and nothing else about the schedule is open.

    An unfinished review or a run whose outcome is unknown must be settled first, and an
    approval past its end date is never extended.
    """
    return (
        row["incarnation"] != incarnation
        and row["authorization_expires_at"] > now
        and row["state"] not in {"cancelled", "completed", "cancelling", "running"}
        and row.get("checkpoint") is None
        and (row.get("last_run") or {}).get("state") not in {"running", "outcome_uncertain"}
    )


def needs_approval_again(row: dict, incarnation: str, now: float) -> bool:
    """The owner can approve the same work again. An email is reviewed again before it is sent."""
    return row["capability"] in EDITABLE_RECURRING_CAPABILITIES and update_ended_approval(
        row, incarnation, now
    )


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
            monthly_rule=row.get("monthly_rule"),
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


def schedule_occurrence_options(row: dict, now: int) -> list[RecurrenceSlot]:
    if (
        row["state"] != "scheduled"
        or row["repeat"] == "once"
        or row["capability"] not in EDITABLE_RECURRING_CAPABILITIES
        or row.get("regular_run_at") is not None
        or row.get("checkpoint") is not None
    ):
        return []
    horizon = row["authorization_expires_at"]
    head = scheduled_slot(row)
    # Legacy next-run moves can put the first delivery earlier on the same calendar day.
    slot: RecurrenceSlot | None = RecurrenceSlot(
        max(head.original_at, row["first_run_at"]), head.effective_at
    )
    options: list[RecurrenceSlot] = []
    for _ in range(MAX_CALENDAR_STEPS):
        if slot is None or slot.effective_at >= horizon:
            return options
        if slot.effective_at > now:
            options.append(slot)
        slot = following_slot(row, slot, slot.effective_at)
    if slot is None or slot.effective_at >= horizon:
        return options
    raise ScheduleRefused("SCHEDULE_CLOCK_RANGE_REFUSED")


def apply_occurrence_exception(row: dict, original_at: int, run_at: int | None, now: int) -> None:
    options = schedule_occurrence_options(row, now)
    position = next((i for i, slot in enumerate(options) if slot.original_at == original_at), None)
    if position is None:
        raise ScheduleRefused("SCHEDULE_OCCURRENCE_REFUSED")
    target = options[position]
    before = options[position - 1].effective_at if position else row["next_run_at"]
    editing_head = target.effective_at == row["next_run_at"]
    if editing_head:
        before = now
    next_slot = options[position + 1] if position + 1 < len(options) else None
    after = next_slot.effective_at if next_slot else row["authorization_expires_at"]
    if run_at is not None and (
        type(run_at) is not int
        or run_at == target.effective_at
        or not now + 60 <= run_at < after
        or run_at <= before
    ):
        raise ScheduleRefused("SCHEDULE_RESCHEDULE_OUTSIDE_OCCURRENCE")
    overrides = {
        item["original_run_at"]: item["run_at"] for item in row.get("occurrence_overrides") or ()
    }
    overrides[original_at] = run_at
    if len(overrides) > MAX_OCCURRENCE_OVERRIDES:
        raise ScheduleRefused("SCHEDULE_OCCURRENCE_LIMIT_REACHED")
    row["occurrence_overrides"] = [
        {"original_run_at": original, "run_at": due} for original, due in sorted(overrides.items())
    ]
    row["revision"] += 1
    if not editing_head:
        return
    row["delivery_revision"] = row["revision"]
    replacement = RecurrenceSlot(original_at, run_at) if run_at is not None else next_slot
    if replacement is None:
        row.pop("occurrence_anchor_at", None)
        row.pop("occurrence_overrides", None)
        row["state"] = "completed"
        return
    set_scheduled_slot(row, replacement)
    row["state"] = "pending_delivery"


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
