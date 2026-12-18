"""Calendar civil schedules and deterministic one-to-one opening calculation."""

from __future__ import annotations

from collections import Counter
from datetime import date, datetime, timedelta
from typing import Annotated, Literal
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, field_validator, model_validator

from hushh_mcp.services.calendar_insights_service import WorkingHoursConfig
from hushh_mcp.services.calendar_schedule_service import day_window, local_day_window
from hushh_mcp.services.google_calendar_account_status import MAX_CALENDAR_ACCOUNTS
from hushh_mcp.services.google_connection_contract import GoogleConnectionError

Clock = Annotated[str, Field(pattern=r"^(?:[01]\d|2[0-3]):[0-5]\d$")]
Key = Annotated[str, Field(pattern=r"^[a-zA-Z0-9_-]{1,128}$")]
Text = Annotated[str, Field(min_length=1, max_length=120, pattern=r"^[^\x00-\x1f]+$")]
Window = tuple[datetime, datetime]
# Guests may book any time of day until the owner chooses hours: the whole civil day, stored as 00:00 to 23:59
# because `Clock` (and pods running an older build) does not accept 24:00. That exact range is read as the full
# day, so the closing minute is bookable and a 23 or 25 hour daylight-saving day is still one whole day.
BOOKING_OPENS = "00:00"
BOOKING_CLOSES = "23:59"
# The default stored before guests could book around the clock. Treated as "never configured" and widened.
LEGACY_BOOKING_OPENS = "08:00"
LEGACY_BOOKING_CLOSES = "22:00"


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, allow_inf_nan=False)


def zone(value: str) -> str:
    try:
        ZoneInfo(value)
    except (ValueError, ZoneInfoNotFoundError) as exc:
        raise ValueError("Choose an IANA timezone") from exc
    return value


class Shift(Model):
    start: Clock
    end: Clock


class AvailabilitySchedule(Model):
    id: Key = "default"
    name: Text = "Working Hours"
    time_zone: str
    weekly: dict[int, list[Shift]] = Field(max_length=7)
    overrides: dict[date, list[Shift]] = Field(default_factory=dict, max_length=366)

    @field_validator("time_zone")
    @classmethod
    def valid_zone(cls, value):
        return zone(value)

    @model_validator(mode="after")
    def valid_ranges(self):
        if not set(self.weekly).issubset(range(7)):
            raise ValueError("Weekdays run from Monday 0 through Sunday 6")
        for shifts in [*self.weekly.values(), *self.overrides.values()]:
            if len(shifts) > 12:
                raise ValueError("Too many shifts")
            previous = ""
            for shift in shifts:
                if shift.start < previous or shift.start >= shift.end:
                    raise ValueError("Use ordered non-overlapping working hours")
                previous = shift.end
        return self

    @classmethod
    def standard(cls, tz: str, hours: WorkingHoursConfig | None = None):
        hours = hours or WorkingHoursConfig()
        return cls(
            time_zone=hours.time_zone or tz,
            weekly={i: [Shift(start=hours.start_time, end=hours.end_time)] for i in hours.days},
        )

    @classmethod
    def booking_default(cls, tz: str):
        """Hours guests may book when the owner has set none: every day, all 24 hours, local."""
        return cls(
            time_zone=tz,
            weekly={day: [Shift(start=BOOKING_OPENS, end=BOOKING_CLOSES)] for day in range(7)},
        )

    @classmethod
    def legacy_booking_default(cls, tz: str):
        """The 08:00 to 22:00 guest hours stored before the default became the whole day."""
        return cls(
            time_zone=tz,
            weekly={
                day: [Shift(start=LEGACY_BOOKING_OPENS, end=LEGACY_BOOKING_CLOSES)]
                for day in range(7)
            },
        )

    @classmethod
    def is_legacy_booking_default(cls, saved: dict) -> bool:
        """True only for the exact 08:00 to 22:00 daily default; any other hours are the owner's choice."""
        try:
            schedule = cls.model_validate(saved)
        except ValueError:
            return False
        return schedule == cls.legacy_booking_default(schedule.time_zone)

    @classmethod
    def is_first_provisioned(cls, saved: dict) -> bool:
        """True for the weekday 09:00 to 17:00 schedule first stored on the owner's behalf.

        Only that exact value counts as never configured. Any other hours, an override or
        another name or id is the owner's own choice and is never rewritten.
        """
        try:
            schedule = cls.model_validate(saved)
        except ValueError:
            return False
        return schedule == cls.standard(schedule.time_zone)

    def is_booking_default(self) -> bool:
        """True for the wide guest hours stored when the owner never chose any.

        Booking links need them so guests can book evenings and weekends. They are not the
        owner's working hours, so Insights focus time and suggested openings must not read them.
        """
        return self in (
            type(self).booking_default(self.time_zone),
            type(self).legacy_booking_default(self.time_zone),
        )

    def ranges(self, day: date):
        for shift in self.overrides.get(day, self.weekly.get(day.weekday(), [])):
            if (shift.start, shift.end) == (BOOKING_OPENS, BOOKING_CLOSES):
                try:
                    yield local_day_window(day.isoformat(), self.time_zone)
                except GoogleConnectionError:
                    continue
                continue
            try:
                yield day_window(day.isoformat(), self.time_zone, shift.start, shift.end)
            except GoogleConnectionError:
                # A gap or ambiguous wall-clock boundary must never widen availability.
                continue

    def windows(self, start: datetime, end: datetime):
        tz = ZoneInfo(self.time_zone)
        day = start.astimezone(tz).date()
        while day <= end.astimezone(tz).date():
            for a, b in self.ranges(day):
                if a < end and b > start:
                    yield a, b
            day += timedelta(days=1)


class Location(Model):
    kind: Literal["google_meet", "in_person", "phone", "custom_link"] = "google_meet"
    value: str = Field(default="", max_length=500, pattern=r"^[^\x00-\x1f]*$")

    @model_validator(mode="after")
    def valid(self):
        if self.kind != "google_meet" and not self.value:
            raise ValueError("Enter the meeting location")
        if self.kind == "custom_link":
            url = urlsplit(self.value)
            if url.scheme != "https" or not url.hostname or url.username or url.password:
                raise ValueError("Use an HTTPS meeting URL")
        return self


def default_link_title(minutes: int) -> str:
    """The title a new booking link carries until the owner names it; the web dialog derives the same words."""
    return f"{minutes} Min Meeting"


class EventType(Model):
    title: Text = "30 Min Meeting"
    slug: str = Field(default="meeting", pattern=r"^[a-z0-9-]{1,80}$")
    description: str = Field(default="", max_length=1000)
    duration_minutes: int = Field(default=30, ge=10, le=240)
    slot_interval_minutes: int | None = Field(default=None, ge=5, le=240)
    location_config: Location = Field(default_factory=Location)
    schedule_id: Key | None = None
    destination_account_id: Key | None = None
    conflict_account_ids: list[Key] | None = Field(
        default=None, min_length=1, max_length=MAX_CALENDAR_ACCOUNTS
    )
    before_buffer_minutes: int = Field(default=0, ge=0, le=240)
    after_buffer_minutes: int = Field(default=0, ge=0, le=240)
    minimum_notice_minutes: int = Field(default=15, ge=0, le=525600)
    booking_window_days: int = Field(default=30, ge=1, le=365)
    daily_booking_limit: int | None = Field(default=None, ge=1, le=144)
    is_active: bool = True
    max_uses: Literal[1] | None = None
    expires_at: AwareDatetime | None = None
    custom_questions: list[Text] = Field(default_factory=list, max_length=8)
    requires_owner_confirmation: bool = False

    @model_validator(mode="after")
    def unique(self):
        for values in (self.custom_questions, self.conflict_account_ids or []):
            if len(set(values)) != len(values):
                raise ValueError("Duplicate selection")
        return self


def candidate_slots(
    schedule: AvailabilitySchedule,
    event: EventType,
    start: datetime,
    end: datetime,
    now: datetime,
    busy: list[Window],
    reservations: list[Window],
    guest_zone: str,
) -> dict:
    tz = ZoneInfo(schedule.time_zone)
    guest = ZoneInfo(zone(guest_zone))
    left = max(start, now + timedelta(minutes=event.minimum_notice_minutes))
    right = min(end, now + timedelta(days=event.booking_window_days))
    duration = timedelta(minutes=event.duration_minutes)
    step = timedelta(minutes=event.slot_interval_minutes or event.duration_minutes)
    before = timedelta(minutes=event.before_buffer_minutes)
    after = timedelta(minutes=event.after_buffer_minutes)
    blocked = sorted((a - before, b + after) for a, b in busy + reservations)
    limits = Counter(a.astimezone(tz).date() for a, _ in reservations)
    counts: Counter[str] = Counter()
    slots = []
    index = 0
    for opening, close in schedule.windows(left, right):
        point = opening
        while point + duration <= min(close, right):
            finish = point + duration
            while index < len(blocked) and blocked[index][1] <= point:
                index += 1
            if (
                point >= left
                and (index == len(blocked) or blocked[index][0] >= finish)
                and (
                    not event.daily_booking_limit
                    or limits[point.astimezone(tz).date()] < event.daily_booking_limit
                )
            ):
                day = point.astimezone(guest).date().isoformat()
                counts[day] += 1
                slots.append(
                    {"date": day, "start_at": point.isoformat(), "end_at": finish.isoformat()}
                )
            point += step
    return {
        "slots": slots,
        "day_counts": dict(counts),
        "first_available_date": next(iter(counts), None),
    }
