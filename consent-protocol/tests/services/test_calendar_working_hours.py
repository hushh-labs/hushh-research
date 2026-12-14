from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.services.calendar_insights_service import CalendarInsightsService, WorkingHoursConfig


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
