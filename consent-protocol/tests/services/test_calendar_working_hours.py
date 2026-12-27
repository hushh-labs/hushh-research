from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.services import calendar_booking_store
from hushh_mcp.services.calendar_availability_rules import AvailabilitySchedule, Shift
from hushh_mcp.services.calendar_booking_store import internal_schedule
from hushh_mcp.services.calendar_insights_service import CalendarInsightsService, WorkingHoursConfig
from hushh_mcp.services.google_connection_service import GoogleConnectionService


async def test_working_hours_local_week_and_minimum():
    service = CalendarInsightsService(SimpleNamespace(calendar=None))
    service.events = AsyncMock(return_value=([], True))
    args = dict(user_id="owner", date="2030-03-10", time_zone="UTC")
    default = await service.overview(**args)
    assert len(default["focus"]) == 5
    assert default["focus"][0]["start_at"].startswith("2030-03-04T09:00")
    assert default["focus"][-1]["end_at"].startswith("2030-03-08T17:00")
    hours = dict(days={6}, start_time="10:00", end_time="10:45", time_zone="America/New_York")
    assert not (await service.overview(**args, working_hours=WorkingHoursConfig(**hours)))["focus"]
    result = await service.overview(
        **args, working_hours=WorkingHoursConfig(**hours, minimum_focus_minutes=45)
    )
    assert result["time_zone"] == "America/New_York"
    assert result["focus"] == [
        {"start_at": "2030-03-10T14:00:00+00:00", "end_at": "2030-03-10T14:45:00+00:00"}
    ]


@pytest.mark.parametrize(
    "kwargs",
    [
        {"days": {7}},
        {"minimum_focus_minutes": 0},
        {"time_zone": "missing/zone"},
        {"start_time": "18:00"},
    ],
)
def test_invalid_hours(kwargs):
    with pytest.raises(ValueError):
        WorkingHoursConfig(**kwargs)


def _stored(monkeypatch, schedule):
    """A hosted owner whose stored default schedule is `schedule`."""
    monkeypatch.setattr(calendar_booking_store, "saved_schedule", AsyncMock(return_value=schedule))
    return SimpleNamespace(connections=object.__new__(GoogleConnectionService))


def _whole_day(tz):
    return AvailabilitySchedule.retired_booking_defaults(tz)[0]


def _eight_to_ten(tz):
    return AvailabilitySchedule.retired_booking_defaults(tz)[1]


_GUEST_DEFAULTS = pytest.mark.parametrize(
    "guest_default",
    [_whole_day, _eight_to_ten],
    ids=["whole_day", "legacy_08_to_22"],
)


@_GUEST_DEFAULTS
async def test_wide_guest_hours_are_not_the_owners_working_hours(monkeypatch, guest_default):
    """Earlier builds stored wide daily guest hours (the whole day, before that 08:00 to 22:00).
    Insights must not suggest focus time there."""
    calendar = _stored(monkeypatch, guest_default("UTC"))
    service = CalendarInsightsService(SimpleNamespace(calendar=calendar))
    service.events = AsyncMock(return_value=([], True))
    result = await service.overview(user_id="owner", date="2030-03-10", time_zone="UTC")
    assert len(result["focus"]) == 5
    assert result["focus"][0]["start_at"].startswith("2030-03-04T09:00")
    assert result["focus"][-1]["end_at"].startswith("2030-03-08T17:00")
    assert not [
        block for block in result["focus"] if block["start_at"][:10] in ("2030-03-09", "2030-03-10")
    ]
    assert await internal_schedule(calendar, "owner") is None


async def test_the_owners_own_saved_hours_still_drive_focus_time(monkeypatch):
    chosen = AvailabilitySchedule(
        time_zone="UTC",
        weekly={day: [Shift(start="10:00", end="15:00")] for day in (0, 1, 2, 3, 4, 5)},
    )
    calendar = _stored(monkeypatch, chosen)
    service = CalendarInsightsService(SimpleNamespace(calendar=calendar))
    service.events = AsyncMock(return_value=([], True))
    result = await service.overview(user_id="owner", date="2030-03-10", time_zone="UTC")
    assert len(result["focus"]) == 6
    assert result["focus"][0]["start_at"].startswith("2030-03-04T10:00")
    assert result["focus"][-1]["end_at"].startswith("2030-03-09T15:00")
    assert await internal_schedule(calendar, "owner") == chosen


async def test_a_weekday_default_and_no_stored_hours_read_the_same(monkeypatch):
    weekday = AvailabilitySchedule.standard("UTC")
    assert await internal_schedule(_stored(monkeypatch, weekday), "owner") == weekday
    assert await internal_schedule(_stored(monkeypatch, None), "owner") is None


@pytest.mark.parametrize(
    ("guest_default", "opens", "last_end"),
    [
        # 23:59 is stored as the end of the civil day, so the last block runs to midnight.
        (_whole_day, "00:00", "2030-03-10T00:00"),
        (_eight_to_ten, "08:00", "2030-03-09T22:00"),
    ],
    ids=["whole_day", "legacy_08_to_22"],
)
async def test_without_the_guard_the_wide_hours_would_reach_insights(
    monkeypatch, guest_default, opens, last_end
):
    """Negative control: with the guard off, the guest hours (weekends included) reach insights."""
    monkeypatch.setattr(AvailabilitySchedule, "is_retired_booking_default", lambda self: False)
    calendar = _stored(monkeypatch, guest_default("UTC"))
    service = CalendarInsightsService(SimpleNamespace(calendar=calendar))
    service.events = AsyncMock(return_value=([], True))
    result = await service.overview(user_id="owner", date="2030-03-10", time_zone="UTC")
    assert result["focus"][0]["start_at"].startswith(f"2030-03-04T{opens}")
    assert result["focus"][-1]["start_at"].startswith(f"2030-03-09T{opens}")
    assert result["focus"][-1]["end_at"].startswith(last_end)
