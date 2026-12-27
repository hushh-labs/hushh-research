"""Exact Calendar opening facts shared by private offers and confirmed plans."""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass, replace
from datetime import UTC, date, datetime, timedelta
from typing import Literal, NotRequired, Self, TypedDict
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from hushh_mcp.services.calendar_time_zone import normalize_time_zone
from hushh_mcp.services.google_calendar_account_status import CALENDAR_ACCOUNT_LIMIT
from hushh_mcp.services.google_connection_contract import GoogleConnectionError


def instant(value: str) -> datetime:
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("Opening times require an offset")
    return parsed.astimezone(UTC)


class OpeningOptions(TypedDict):
    openings: list[dict[str, str]]
    available_slot_count: int
    suggestion_limit: int
    suggestions_limited: bool
    searched_from: NotRequired[str]
    skipped_holidays: NotRequired[list[str]]
    requested_start_free: NotRequired[bool]


def opening_options(
    gaps: Iterable[tuple[datetime, datetime]], duration_minutes: int, limit: int
) -> OpeningOptions:
    """Expand verified free intervals into bounded, non-overlapping UTC options.

    This computes suggestion counts only. The caller owns provider coverage.
    """
    if type(duration_minutes) is not int or not 1 <= duration_minutes <= 1440:
        raise ValueError("Invalid slot duration")
    if type(limit) is not int or not 1 <= limit <= 20:
        raise ValueError("Invalid suggestion limit")
    duration = timedelta(minutes=duration_minutes)
    slots: list[dict[str, str]] = []
    count = 0
    previous_end: datetime | None = None
    for left, right in gaps:
        if left.tzinfo is None or right.tzinfo is None:
            raise ValueError("Free intervals require qualified instants")
        left, right = left.astimezone(UTC), right.astimezone(UTC)
        if right < left or (previous_end is not None and left < previous_end):
            raise ValueError("Free intervals must be ordered and non-overlapping")
        previous_end = right
        count += (right - left) // duration
        while left + duration <= right and len(slots) < limit:
            slots.append(
                {
                    "start_at": left.isoformat().replace("+00:00", "Z"),
                    "end_at": (left + duration).isoformat().replace("+00:00", "Z"),
                    "available_until": right.isoformat().replace("+00:00", "Z"),
                }
            )
            left += duration
    return {
        "openings": slots,
        "available_slot_count": count,
        "suggestion_limit": limit,
        "suggestions_limited": count > limit,
    }


def next_minute() -> datetime:
    """The earliest whole minute a meeting can still start."""
    return (datetime.now(UTC) + timedelta(minutes=1)).replace(second=0, microsecond=0)


def upcoming_opening_options(
    gaps: Iterable[tuple[datetime, datetime]],
    duration_minutes: int,
    limit: int,
    *,
    window_start: datetime,
) -> OpeningOptions:
    """``opening_options`` without time that has already passed.

    Free gaps are cut at the next whole minute before slots are laid out, so a
    call "right now" gets the earliest feasible start. ``searched_from`` is
    present only when that cut moved the start of the requested window.
    """
    earliest = next_minute()
    if window_start >= earliest:
        return opening_options(gaps, duration_minutes, limit)
    ahead = [(max(left, earliest), right) for left, right in gaps if right > earliest]
    options = opening_options(ahead, duration_minutes, limit)
    options["searched_from"] = earliest.isoformat().replace("+00:00", "Z")
    return options


Interval = tuple[datetime, datetime]
# A window longer than this names days, not hours, so it is kept to the owner's daytime.
_NAMED_HOURS = timedelta(hours=12)
_SEVERAL_DAYS = timedelta(hours=36)
_DAYTIME = (9, 21)
# An owner with something on after eight is working that evening, so times until eleven suit
# them too. Nothing later is offered unless they name those hours.
_LATE = (20, 23)
# One block this long is time off or a hold, and says nothing about when somebody works.
_WHOLE_DAY = timedelta(hours=12)
# Busy for longer than this without a break is time away, not a meeting to plan around.
_LONG_BLOCK = timedelta(hours=36)
_WAKING = (8, 21)
_THEIR_WAKING = (7, 22)
# More choices than this is a list of what is free, not a few times to pick from.
_MAX_SPACED = 5
# Closed nearly everywhere. A search over several days passes one with nothing on the owner's
# calendar. A day they are working, or a search for the day itself, is answered.
_HOLIDAYS = {(12, 25): "Christmas Day", (1, 1): "New Year's Day"}


@dataclass(frozen=True)
class SpacedSearch:
    """How to turn free time into a few times worth offering."""

    time_zone: str
    # Times already put to someone else in this chat. Used only when nothing else is left.
    avoid: tuple[Interval, ...] = ()
    their_time_zone: str | None = None
    # False when the owner's own weekly hours have already cut the free time.
    daytime_only: bool = True
    # What is on the owner's own calendar, never a guest's: it shows when the owner works.
    own_busy: tuple[Interval, ...] = ()


def _utc(value: datetime) -> str:
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _within(start: datetime, length: timedelta, zone: ZoneInfo, hours: tuple[int, int]) -> bool:
    """Whether the meeting starts and ends on one local day between these hours."""
    first, last = start.astimezone(zone), (start + length).astimezone(zone)
    return (
        first.hour >= hours[0]
        and first.date() == last.date()
        and last.hour * 60 + last.minute <= hours[1] * 60
    )


def _meets(begin: datetime, end: datetime, busy: Iterable[Interval]) -> bool:
    return any(left < end and right > begin for left, right in busy)


def _hour(day: date, hour: int, zone: ZoneInfo) -> datetime:
    return datetime(day.year, day.month, day.day, hour, tzinfo=zone).astimezone(UTC)


def _works_late(day: date, zone: ZoneInfo, busy: Iterable[Interval]) -> bool:
    evening = _hour(day, _LATE[0], zone), _hour(day + timedelta(days=1), 0, zone)
    return _meets(*evening, (one for one in busy if one[1] - one[0] < _WHOLE_DAY))


def split_long_blocks(busy: Iterable[Interval]) -> tuple[list[Interval], list[Interval]]:
    """A guest's busy time as meetings to plan around, and blocks that last for days.

    Planning around a block of days would quietly move every choice to the week after.
    """
    joined: list[Interval] = []
    for left, right in sorted(busy):
        if joined and left <= joined[-1][1]:
            joined[-1] = (joined[-1][0], max(joined[-1][1], right))
        else:
            joined.append((left, right))
    long = [one for one in joined if one[1] - one[0] >= _LONG_BLOCK]
    return [one for one in joined if one not in long], long


def _daytime(
    start: datetime, end: datetime, zone: ZoneInfo, busy: tuple[Interval, ...]
) -> list[Interval]:
    """The owner's daytime on every local day this window touches, and evenings they work."""
    day, last = start.astimezone(zone).date(), end.astimezone(zone).date()
    windows = []
    while day <= last:
        opens = _hour(day, _DAYTIME[0], zone)
        closes = _hour(day, (_LATE if _works_late(day, zone, busy) else _DAYTIME)[1], zone)
        if max(opens, start) < min(closes, end):
            windows.append((max(opens, start), min(closes, end)))
        day += timedelta(days=1)
    return windows


def _cut(gaps: Iterable[Interval], windows: list[Interval]) -> list[Interval]:
    gaps = list(gaps)
    return [
        (max(left, opens), min(right, closes))
        for opens, closes in windows
        for left, right in gaps
        if left < closes and right > opens
    ]


def _starts(left: datetime, right: datetime, length: timedelta, zone: ZoneInfo) -> list[datetime]:
    """Round clock times that fit this gap, or its own start when no round time does."""
    step = 15 if length <= timedelta(minutes=15) else 30
    local = left.astimezone(zone)
    past = timedelta(minutes=local.minute % step, seconds=local.second)
    at = left + timedelta(minutes=step) - past if past else left
    found = []
    while at + length <= right:
        found.append(at)
        at += timedelta(minutes=step)
    return found or ([left] if left + length <= right else [])


def _overlaps(start: datetime, length: timedelta, held: Iterable[Interval]) -> bool:
    return any(start < end and start + length > begin for begin, end in held)


def _apart(
    tiers: list[list[Interval]], spaces: list[timedelta], length: timedelta, limit: int
) -> list[Interval]:
    """Up to ``limit`` times, the best tier first and as far apart as there is room for.

    Two well spaced times are a better choice than three in a row, so the space between
    them only shrinks when there would be a single one.
    """
    picked: list[Interval] = []
    for space in spaces:
        if len(picked) > 1:
            break
        for tier in tiers:
            for one in tier:
                if len(picked) < limit and all(
                    abs(one[0] - other[0]) >= max(space, length) for other in picked
                ):
                    picked.append(one)
    return sorted(picked)


def spaced_opening_options(
    gaps: Iterable[Interval],
    duration_minutes: int,
    limit: int,
    *,
    window_start: datetime,
    window_end: datetime,
    spread: SpacedSearch,
) -> OpeningOptions:
    """A few round, separate times in the owner's day, instead of the first ones back to back.

    Hours the owner named are kept, waking ones first. A longer window is kept to daytime.
    ``requested_start_free`` is False when something on the calendar pushed the first time later.
    """
    zone, length = ZoneInfo(spread.time_zone), timedelta(minutes=duration_minutes)
    window_start, window_end = window_start.astimezone(UTC), window_end.astimezone(UTC)
    earliest = max(window_start, next_minute())
    named_hours = window_end - earliest <= _NAMED_HOURS
    several_days = window_end - earliest > _SEVERAL_DAYS
    windows = (
        _daytime(earliest, window_end, zone, spread.own_busy)
        if spread.daytime_only and not named_hours
        else [(earliest, window_end)]
        if earliest < window_end
        else []
    )
    skipped = {}
    if several_days and spread.daytime_only:
        days = {opens: opens.astimezone(zone).date() for opens, _ in windows}
        skipped = {
            day: name
            for day in days.values()
            if (name := _HOLIDAYS.get((day.month, day.day))) is not None
            and not _meets(
                _hour(day, 0, zone), _hour(day + timedelta(days=1), 0, zone), spread.own_busy
            )
        }
        windows = [one for one in windows if days[one[0]] not in skipped]
    free = _cut([(left.astimezone(UTC), right.astimezone(UTC)) for left, right in gaps], windows)
    options = opening_options(free, duration_minutes, limit)
    begins = windows[0][0] if windows else earliest
    options["requested_start_free"] = any(left <= begins < right for left, right in free)
    if begins > window_start:
        options["searched_from"] = _utc(begins)
    if skipped:
        options["skipped_holidays"] = [
            f"{day:%a, %b} {day.day} ({name})" for day, name in sorted(skipped.items())
        ]
    if limit > _MAX_SPACED:
        return options

    found: list[Interval] = []
    for left, right in free:
        starts = _starts(left, right, length, zone)
        if left == window_start and left + length <= right:
            starts.insert(0, left)  # The exact minute the owner named.
        found.extend((start, right) for start in dict.fromkeys(starts))
    kept = [one for one in found if not _overlaps(one[0], length, spread.avoid)]
    best = kept or found
    tiers = [best]
    if named_hours:
        tiers.insert(0, [one for one in best if _within(one[0], length, zone, _WAKING)])
    elif spread.daytime_only:
        # Tonight is as good as tomorrow for someone working tonight. A later evening is not.
        today = next_minute().astimezone(zone).date()
        tiers.insert(
            0,
            [
                one
                for one in best
                if one[0].astimezone(zone).date() == today
                or _within(one[0], length, zone, _DAYTIME)
            ],
        )
    if spread.their_time_zone:
        theirs = ZoneInfo(spread.their_time_zone)
        tiers.insert(0, [o for o in tiers[0] if _within(o[0], length, theirs, _THEIR_WAKING)])
    hour = timedelta(hours=1)
    spaces = [3 * hour, hour, length] if several_days else [hour, length]
    picked = _apart(tiers, spaces, length, limit)
    if kept or len(picked) >= len(options["openings"]):
        options["openings"] = [
            {"start_at": _utc(start), "end_at": _utc(start + length), "available_until": _utc(end)}
            for start, end in picked
        ]
    return options


def choose_openings(
    gaps: Iterable[Interval],
    duration_minutes: int,
    limit: int,
    *,
    window_start: datetime,
    window_end: datetime,
    spread: SpacedSearch | None = None,
    own_busy: Iterable[Interval] = (),
) -> OpeningOptions:
    """Separate daytime times when asked for, otherwise the earliest ones as they come."""
    if spread is None:
        return upcoming_opening_options(gaps, duration_minutes, limit, window_start=window_start)
    return spaced_opening_options(
        gaps,
        duration_minutes,
        limit,
        window_start=window_start,
        window_end=window_end,
        spread=replace(spread, own_busy=tuple(own_busy)),
    )


class CalendarOpening(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    start_at: str
    end_at: str
    available_until: str

    @field_validator("start_at", "end_at", "available_until")
    @classmethod
    def utc_instant(cls, value: str) -> str:
        return instant(value).isoformat().replace("+00:00", "Z")

    @model_validator(mode="after")
    def ordered(self) -> Self:
        if not instant(self.start_at) < instant(self.end_at) <= instant(self.available_until):
            raise ValueError("Opening boundaries are invalid")
        return self


class CalendarOpeningRange(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    query_start: str
    query_end: str
    duration_minutes: int = Field(ge=5, le=720)
    time_zone: str = Field(min_length=1, max_length=128)

    @field_validator("query_start", "query_end")
    @classmethod
    def utc_instant(cls, value: str) -> str:
        return instant(value).isoformat().replace("+00:00", "Z")

    @field_validator("time_zone")
    @classmethod
    def iana_zone(cls, value: str) -> str:
        try:
            return normalize_time_zone(value, default="")
        except GoogleConnectionError as exc:
            raise ValueError("Opening timezone is invalid") from exc

    @model_validator(mode="after")
    def valid_window(self) -> Self:
        if instant(self.query_start) >= instant(self.query_end):
            raise ValueError("Opening window is invalid")
        return self

    def validate_slot(self, slot: CalendarOpening) -> None:
        if (
            not instant(self.query_start) <= instant(slot.start_at)
            or instant(slot.available_until) > instant(self.query_end)
            or instant(slot.end_at) - instant(slot.start_at)
            != timedelta(minutes=self.duration_minutes)
        ):
            raise ValueError("Opening does not fit its original window and duration")


class CalendarOpeningWindow(CalendarOpeningRange):
    calendar_id: str = Field(min_length=1, max_length=1024)
    calendar_ids: list[str] = Field(min_length=1, max_length=100)
    coverage_policy: Literal["legacy_primary", "board_default"] = "legacy_primary"

    @model_validator(mode="after")
    def valid_coverage(self) -> Self:
        if (
            len(set(self.calendar_ids)) != len(self.calendar_ids)
            or any(not value.strip() for value in self.calendar_ids)
            or self.calendar_id not in self.calendar_ids
        ):
            raise ValueError("Opening coverage is invalid")
        return self


class CalendarAvailabilityAccount(BaseModel):
    """Private source evidence; never project the opaque grant to the model."""

    model_config = ConfigDict(extra="forbid", strict=True)
    account_id: str = Field(min_length=1, max_length=128)
    account_email: str = Field(min_length=1, max_length=320)
    binding: list[str] = Field(min_length=1, max_length=64)
    calendar_ids: list[str] = Field(min_length=1, max_length=250)

    @model_validator(mode="after")
    def unique_calendars(self) -> Self:
        if len(set(self.calendar_ids)) != len(self.calendar_ids) or any(
            not value.strip() for value in self.calendar_ids
        ):
            raise ValueError("Opening coverage is invalid")
        return self


class CalendarSharedOpeningWindow(CalendarOpeningRange):
    board_accounts: list[CalendarAvailabilityAccount] = Field(
        min_length=1, max_length=CALENDAR_ACCOUNT_LIMIT
    )

    @model_validator(mode="after")
    def unique_accounts(self) -> Self:
        ids = [item.account_id for item in self.board_accounts]
        if len(set(ids)) != len(ids):
            raise ValueError("Opening account coverage is invalid")
        return self


class CalendarSharedOpeningSelection(CalendarSharedOpeningWindow):
    slot: CalendarOpening
    offer_created_at_ms: int = Field(ge=1)

    @model_validator(mode="after")
    def exact_slot(self) -> Self:
        self.validate_slot(self.slot)
        return self


class CalendarOpeningSelection(CalendarOpeningWindow):
    slot: CalendarOpening

    @model_validator(mode="after")
    def exact_slot(self) -> Self:
        self.validate_slot(self.slot)
        return self
