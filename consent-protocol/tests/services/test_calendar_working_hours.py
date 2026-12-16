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


async def test_wide_guest_hours_are_not_the_owners_working_hours(monkeypatch):
    """Booking links store Mon to Sun 08:00 to 22:00. Insights must not suggest focus time there."""
    calendar = _stored(monkeypatch, AvailabilitySchedule.booking_default("UTC"))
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


async def test_without_the_guard_the_wide_hours_would_reach_insights(monkeypatch):
    """Negative control: this is what the weekend suggestions looked like before."""
    monkeypatch.setattr(AvailabilitySchedule, "is_booking_default", lambda self: False)
    calendar = _stored(monkeypatch, AvailabilitySchedule.booking_default("UTC"))
    service = CalendarInsightsService(SimpleNamespace(calendar=calendar))
    service.events = AsyncMock(return_value=([], True))
    result = await service.overview(user_id="owner", date="2030-03-10", time_zone="UTC")
    assert result["focus"][0]["start_at"].startswith("2030-03-04T08:00")
    assert result["focus"][-1]["start_at"].startswith("2030-03-09T08:00")
    assert result["focus"][-1]["end_at"].startswith("2030-03-09T22:00")
