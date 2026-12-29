"""Typed scheduled-task requests, recovery records and bounded calendar calculation.

These are pod-local contracts, not a second persistence or approval authority.
"""

from __future__ import annotations

import json
from calendar import monthrange
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Annotated, Literal, Protocol, runtime_checkable
from uuid import NAMESPACE_URL, uuid5
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Field, model_validator

from hushh_mcp.services.pod_scheduled_checkpoint import (
    ScheduledCheckpoint,
    validate_schedule_checkpoint,
)

if TYPE_CHECKING:
    from hushh_mcp.services.pod_scheduled_lease import ScheduledExecutionLease


class ScheduleRefused(RuntimeError):
    def __init__(self, code: str, *, schedule_id: str | None = None):
        self.code = code
        # The owner's own existing schedule, named only where a refusal is about that schedule.
        self.schedule_id = schedule_id
        super().__init__(code)


INBOX = "agent_email.check_inbox.v1"
ScheduleRepeat = Literal["once", "daily", "weekly", "monthly"]
# Recovery can see future inbox rows. Do not widen ScheduleRequest or advertised modes.
StoredRepeat = ScheduleRepeat | Literal["every_4_hours"]
MonthlyRule = Literal["last_day"]
MissedRunPolicy = Literal["skip", "run_latest_once"]
Weekday = Annotated[int, Field(strict=True, ge=0, le=6)]


def validate_weekdays(
    repeat: StoredRepeat, weekdays: list[int] | None, first_run_at: int, zone: ZoneInfo
) -> None:
    if weekdays is None:
        return
    first = datetime.fromtimestamp(first_run_at, UTC).astimezone(zone)
    if repeat != "weekly" or weekdays != sorted(set(weekdays)) or first.weekday() not in weekdays:
        raise ValueError("Invalid schedule weekdays")


def validate_monthly_rule(
    repeat: StoredRepeat, rule: MonthlyRule | None, first_run_at: int, zone: ZoneInfo
) -> None:
    if rule is None:
        return
    first = datetime.fromtimestamp(first_run_at, UTC).astimezone(zone)
    if repeat != "monthly" or first.day != monthrange(first.year, first.month)[1]:
        raise ValueError("Invalid month-end schedule")


class ScheduleRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, hide_input_in_errors=True)
    request_id: str = Field(pattern=r"^[a-zA-Z0-9_-]{8,128}$")
    title: str = Field(min_length=1, max_length=80, repr=False)
    capability: str = Field(pattern=r"^agent_[a-z_]+\.[a-z_]+\.v[1-9][0-9]*$")
    parameters: dict = Field(repr=False)
    first_run_at: int = Field(gt=0)
    timezone: str = Field(min_length=1, max_length=64)
    repeat: ScheduleRepeat = "once"
    weekdays: list[Weekday] | None = Field(default=None, min_length=1, max_length=7)
    monthly_rule: MonthlyRule | None = None
    missed_run_policy: MissedRunPolicy | None = None
    authorization_expires_at: int = Field(gt=0)
    confirmed: Literal[True]

    @model_validator(mode="after")
    def bounded_terms(self):
        try:
            zone = ZoneInfo(self.timezone)
            validate_weekdays(self.repeat, self.weekdays, self.first_run_at, zone)
            validate_monthly_rule(self.repeat, self.monthly_rule, self.first_run_at, zone)
            encoded = json.dumps(self.parameters, allow_nan=False)
        except (ValueError, TypeError, OverflowError, OSError, ZoneInfoNotFoundError):
            raise ValueError("Invalid schedule terms") from None
        if (
            len(encoded.encode()) > 4096
            or self.first_run_at >= self.authorization_expires_at
            or (self.repeat == "once" and self.missed_run_policy is not None)
        ):
            raise ValueError("Invalid schedule terms")
        return self


@dataclass(frozen=True)
class ScheduleAccess:
    owner_id: str
    pod_id: str
    incarnation: str
    check: Callable[[], Awaitable[None]] = field(repr=False)


class ScheduledCapability(Protocol):
    # Trusted adapter limit, never a model/request-supplied authority extension.
    max_active_seconds: int
    required_scopes: tuple[str, ...]

    async def prepare(self, parameters: dict) -> dict:
        """Exact current capability terms. No model/client assertion of authority."""
        ...

    async def run(
        self, terms: dict, occurrence_id: str, check: Callable[[], Awaitable[None]]
    ) -> str:
        """Execute through the effect owner; stop all work before returning/raising."""
        ...


class ScheduledDelivery(Protocol):
    def require_ready(self) -> None: ...

    async def offer(self, schedule_id: str, revision: int, occurrence_id: str, due_at: int) -> None:
        """Identifier-only, named/deduplicated due-time delivery."""
        ...


@runtime_checkable
class ClaimedScheduledCapability(Protocol):
    async def run_claimed(self, lease: ScheduledExecutionLease) -> str:
        """Use the actual claimed authority, never an inferred callback owner."""
        ...


@dataclass(frozen=True)
class ScheduledContinuation:
    pending_handle: str
    confirmation_id: str
    approval: dict = field(repr=False)


@runtime_checkable
class ResumableScheduledCapability(Protocol):
    max_active_seconds: int

    async def check_continuation(self, row: dict) -> None:
        """Fresh model/capability admission; cannot confirm or dispatch an effect."""
        ...

    async def continue_claimed(
        self, lease: ScheduledExecutionLease, continuation: ScheduledContinuation
    ) -> str: ...


def capability_scopes(capability: ScheduledCapability) -> list[str]:
    scopes = capability.required_scopes
    if (
        not isinstance(scopes, tuple)
        or not 1 <= len(scopes) <= 32
        or any(not isinstance(s, str) or not s or len(s) > 64 for s in scopes)
        or len(set(scopes)) != len(scopes)
        or "pod.act" not in scopes
    ):
        raise ScheduleRefused("SCHEDULE_CAPABILITY_GRANT_INVALID")
    return list(scopes)


def next_monthly_date(local: datetime, day: int | None) -> datetime:
    year, month = local.year, local.month
    while True:
        year, month = (year + 1, 1) if month == 12 else (year, month + 1)
        last_day = monthrange(year, month)[1]
        if day is None:
            return local.replace(year=year, month=month, day=last_day)
        if day <= last_day:
            return local.replace(year=year, month=month, day=day)


def next_run_after(
    due_at: int,
    repeat: str,
    timezone: str,
    now: int,
    *,
    anchor_at: int | None = None,
    weekdays: list[int] | None = None,
    monthly_rule: MonthlyRule | None = None,
) -> int | None:
    if repeat == "once":
        return None
    if repeat == "every_4_hours":
        # Elapsed UTC intervals, strictly after both the previous slot and the cutoff.
        interval = 4 * 60 * 60
        return due_at + (max(0, now - due_at) // interval + 1) * interval
    zone = ZoneInfo(timezone)
    local = datetime.fromtimestamp(due_at, UTC).astimezone(zone)
    anchor = datetime.fromtimestamp(anchor_at or due_at, UTC).astimezone(zone)
    # Coalesce missed occurrences; never catch up by issuing a burst of effects.
    for _ in range(367):
        if repeat == "monthly":
            local = next_monthly_date(local, None if monthly_rule == "last_day" else anchor.day)
        elif weekdays:
            local += timedelta(days=min((day - local.weekday()) % 7 or 7 for day in weekdays))
        else:
            local += timedelta(days=1 if repeat == "daily" else 7)
        local = local.replace(
            hour=anchor.hour, minute=anchor.minute, second=anchor.second, fold=anchor.fold
        )
        candidate = int(local.timestamp())
        # Resolve nonexistent DST times forward; retain the chosen fold for
        # an ambiguous time and deliver one occurrence, not both folds.
        if candidate > now:
            return candidate
    raise ScheduleRefused("SCHEDULE_CLOCK_RANGE_REFUSED")


def schedule_id_for(owner_id: str, request_id: str) -> str:
    """One approval has one schedule, so asking again finds the same one."""
    return "schedule_" + uuid5(NAMESPACE_URL, f"{owner_id}:{request_id}").hex


def occurrence_id(schedule_id: str, revision: int, due_at: int) -> str:
    return uuid5(NAMESPACE_URL, f"{schedule_id}:{revision}:{due_at}").hex


class _RunReceipt(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)
    id: str = Field(pattern=r"^[a-f0-9]{32}$")
    state: Literal[
        "running", "completed", "failed", "needs_review", "cancelled", "outcome_uncertain"
    ]
    started_at: int = Field(gt=0)
    lease_until: int = Field(gt=0)
    claim_id: str | None = Field(default=None, pattern=r"^[a-f0-9]{32}$")
    deadline_at: int | None = Field(default=None, gt=0)
    sent_source: str | None = Field(default=None, pattern=r"^ms1\.[A-Za-z0-9_-]{16,2044}$")
    finished_at: int | None = Field(default=None, gt=0)
    active_seconds: int = Field(default=0, ge=0, le=900)
    active_limit_seconds: int | None = Field(default=None, ge=1, le=900)
    segment_started_at: int | None = Field(default=None, gt=0)

    @model_validator(mode="after")
    def bounded_lease(self):
        if (self.claim_id is None) != (self.deadline_at is None):
            raise ValueError("Invalid recovered lease")
        segment = self.segment_started_at or self.started_at
        limit = self.active_limit_seconds or 900
        if self.deadline_at is not None and not (
            self.started_at <= segment < self.deadline_at <= segment + limit - self.active_seconds
            and self.lease_until <= self.deadline_at
        ):
            raise ValueError("Invalid recovered lease")
        return self


class _OccurrenceOverride(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)
    original_run_at: int = Field(gt=0, le=253402300799)
    run_at: int | None = Field(gt=0, le=253402300799)


class _PreparedMail(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    claim_id: str = Field(pattern=r"^[a-f0-9]{32}$")
    summary: str = Field(min_length=1, max_length=2000, repr=False)
    progress: dict = Field(repr=False)


class _ScheduleRecord(BaseModel):
    """Validate recovered state before it can select an effect or delivery."""

    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)
    id: str = Field(pattern=r"^schedule_[a-f0-9]{32}$")
    owner_id: str = Field(min_length=1, max_length=256)
    pod_id: str = Field(min_length=1, max_length=256)
    incarnation: str = Field(min_length=1, max_length=256)
    title: str = Field(min_length=1, max_length=80, repr=False)
    capability: str = Field(pattern=r"^agent_[a-z_]+\.[a-z_]+\.v[1-9][0-9]*$")
    terms: dict = Field(repr=False)
    grant: dict = Field(repr=False)
    repeat: StoredRepeat
    weekdays: list[Weekday] | None = Field(default=None, min_length=1, max_length=7)
    monthly_rule: MonthlyRule | None = None
    timezone: str = Field(min_length=1, max_length=64)
    first_run_at: int = Field(gt=0)
    next_run_at: int = Field(gt=0)
    regular_run_at: int | None = Field(default=None, gt=0)
    occurrence_anchor_at: int | None = Field(default=None, gt=0, le=253402300799)
    occurrence_overrides: list[_OccurrenceOverride] | None = Field(default=None, max_length=32)
    missed_run_policy: MissedRunPolicy | None = None
    authorization_expires_at: int = Field(gt=0)
    request_fingerprint: str = Field(pattern=r"^[a-f0-9]{64}$")
    revision: int = Field(ge=1)
    delivery_revision: int = Field(ge=1)
    state: Literal[
        "pending_delivery",
        "scheduled",
        "running",
        "cancelling",
        "paused",
        "cancelled",
        "completed",
        "needs_review",
    ]
    last_run: _RunReceipt | None
    mail_result: _PreparedMail | None = Field(default=None, repr=False)
    checkpoint: ScheduledCheckpoint | None = Field(default=None, repr=False)

    @model_validator(mode="after")
    def bounded(self):
        zone = ZoneInfo(self.timezone)
        try:
            validate_weekdays(self.repeat, self.weekdays, self.first_run_at, zone)
            validate_monthly_rule(self.repeat, self.monthly_rule, self.first_run_at, zone)
        except (OverflowError, OSError):
            raise ValueError("Invalid recovered schedule date") from None
        if self.mail_result and (
            self.capability != INBOX
            or self.checkpoint
            or len(json.dumps(self.mail_result.progress, allow_nan=False)) >= 16384
        ):
            raise ValueError("Invalid mail result")
        if self.checkpoint is not None:
            validate_schedule_checkpoint(self.model_dump(), self.checkpoint)
        scopes = self.grant.get("scopes")
        if (
            self.delivery_revision > self.revision
            or len(json.dumps({"terms": self.terms, "grant": self.grant}, allow_nan=False).encode())
            > 8192
            or (
                scopes is not None
                and (
                    not isinstance(scopes, list)
                    or not 1 <= len(scopes) <= 32
                    or any(not isinstance(s, str) or not s or len(s) > 64 for s in scopes)
                    or len(set(scopes)) != len(scopes)
                    or "pod.act" not in scopes
                )
            )
        ):
            raise ValueError("Invalid recovered schedule")
        if self.state == "running" and (self.last_run is None or self.last_run.state != "running"):
            raise ValueError("Invalid recovered claim")
        if self.regular_run_at is not None and not (
            self.next_run_at < self.regular_run_at < self.authorization_expires_at
        ):
            raise ValueError("Invalid recovered on-demand run")
        overrides = self.occurrence_overrides or []
        originals = [override.original_run_at for override in overrides]
        effective = self.regular_run_at or self.next_run_at
        original = self.occurrence_anchor_at or effective
        head = next(
            (override for override in overrides if override.original_run_at == original), None
        )
        has_recurrence_options = bool(
            overrides or self.occurrence_anchor_at or self.missed_run_policy
        )
        if (
            originals != sorted(set(originals))
            or (self.repeat == "once" and has_recurrence_options)
            or (
                self.repeat == "every_4_hours"
                and (self.capability != INBOX or has_recurrence_options)
            )
            or any(
                not self.first_run_at <= override.original_run_at < self.authorization_expires_at
                or (
                    override.run_at is not None and override.run_at >= self.authorization_expires_at
                )
                for override in overrides
            )
            or (self.occurrence_anchor_at is not None and head is None)
            or (head is not None and head.run_at != effective)
        ):
            raise ValueError("Invalid recovered recurrence exceptions")
        if (
            self.last_run is not None
            and self.last_run.deadline_at is not None
            and self.last_run.deadline_at > self.authorization_expires_at
        ):
            raise ValueError("Invalid recovered lease")
        return self


class ExistingSchedule(Exception):
    def __init__(self, row: dict):
        self.row = row
