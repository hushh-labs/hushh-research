"""Openings never start in the past (QA report item UAT-16)."""

from __future__ import annotations

from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.agents.calendar import tools
from hushh_mcp.services import calendar_opening_selection as selection
from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService
from hushh_mcp.services.google_calendar_service import GoogleCalendarService
from hushh_mcp.services.google_connection_contract import GoogleConnectionError

# The reported case: 5:04 AM in India, asked to schedule a call "right now".
NOW = datetime(2026, 12, 16, 23, 34, 20, tzinfo=UTC)
DAY = {"start_at": "2026-12-17T00:00:00+05:30", "end_at": "2026-12-18T00:00:00+05:30"}


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    class _Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return NOW.astimezone(tz) if tz else NOW.replace(tzinfo=None)

    monkeypatch.setattr(selection, "datetime", _Clock)


def _service(monkeypatch, busy=()):
    service = GoogleCalendarService(db=object(), connections=object())

    async def freebusy(**kwargs):
        return {
            "time_min": datetime.fromisoformat(kwargs["start_at"]).astimezone(UTC).isoformat(),
            "time_max": datetime.fromisoformat(kwargs["end_at"]).astimezone(UTC).isoformat(),
            "calendars": {"primary": {"busy": list(busy)}},
        }

    monkeypatch.setattr(service, "freebusy", freebusy)
    return service


async def test_openings_start_now_not_at_midnight(monkeypatch):
    result = await _service(monkeypatch).find_openings(
        user_id="owner", duration_minutes=30, limit=3, **DAY
    )
    assert [item["start_at"] for item in result["openings"]] == [
        "2026-12-16T23:35:00Z",  # 5:05 AM in India, not 12:00 AM
        "2026-12-17T00:05:00Z",
        "2026-12-17T00:35:00Z",
    ]
    assert result["searched_from"] == "2026-12-16T23:35:00Z"


async def test_past_time_is_left_out_of_the_count(monkeypatch):
    result = await _service(monkeypatch).find_openings(
        user_id="owner",
        duration_minutes=30,
        limit=20,
        start_at="2026-12-16T22:00:00Z",
        end_at="2026-12-17T00:35:00Z",
    )
    assert result["available_slot_count"] == 2
    assert result["suggestions_limited"] is False


async def test_a_meeting_in_progress_pushes_the_first_opening_back(monkeypatch):
    busy = [{"start": "2026-12-16T23:30:00Z", "end": "2026-12-17T00:00:00Z"}]
    result = await _service(monkeypatch, busy).find_openings(
        user_id="owner", duration_minutes=15, limit=1, **DAY
    )
    assert result["openings"][0]["start_at"] == "2026-12-17T00:00:00Z"


async def test_a_future_window_is_unchanged(monkeypatch):
    result = await _service(monkeypatch).find_openings(
        user_id="owner",
        duration_minutes=30,
        limit=1,
        start_at="2026-12-17T09:00:00Z",
        end_at="2026-12-17T10:00:00Z",
    )
    assert result["openings"][0]["start_at"] == "2026-12-17T09:00:00Z"
    assert "searched_from" not in result


async def test_a_finished_window_has_no_openings(monkeypatch):
    result = await _service(monkeypatch).find_openings(
        user_id="owner",
        duration_minutes=30,
        limit=3,
        start_at="2026-12-16T18:30:00Z",
        end_at="2026-12-16T20:30:00Z",
    )
    assert result["openings"] == []
    assert result["available_slot_count"] == 0
    assert result["searched_from"] == "2026-12-16T23:35:00Z"


async def test_all_calendar_search_skips_past_time_too(monkeypatch):
    calendar = GoogleCalendarService(db=object(), connections=object())
    monkeypatch.setattr(calendar, "_check_read_binding", AsyncMock())
    board = CalendarScheduleService(calendar=calendar)
    monkeypatch.setattr(board, "_read_binding", AsyncMock(return_value=("grant",)))
    monkeypatch.setattr(board, "_included_calendars", AsyncMock(return_value=[{"id": "primary"}]))
    monkeypatch.setattr(board, "_availability_selection", lambda rows: (rows, None))
    monkeypatch.setattr(board, "opening_calendar_ids", lambda rows: ["primary"])
    monkeypatch.setattr(board, "_busy_intervals", AsyncMock(return_value=[]))
    monkeypatch.setattr(
        "hushh_mcp.services.calendar_booking_store.internal_schedule", AsyncMock(return_value=None)
    )
    result = await board.openings_in_window(user_id="owner", duration_minutes=30, limit=1, **DAY)
    assert result["openings"][0]["start_at"] == "2026-12-16T23:35:00Z"
    assert result["searched_from"] == "2026-12-16T23:35:00Z"


async def _ask(monkeypatch, **window):
    service = _service(monkeypatch)
    service.connections = SimpleNamespace(has_service_scope=AsyncMock(return_value=False))
    events = AsyncMock(return_value={"events": [{"title": "Finished meeting"}]})
    monkeypatch.setattr(service, "list_events", events)
    monkeypatch.setattr("hushh_mcp.one_adk.pod_connector_tools.owner_cloud_agent", lambda: True)
    monkeypatch.setattr(tools, "_read_binding", AsyncMock(return_value=None))
    monkeypatch.setattr(tools, "_check_stable_binding", AsyncMock())

    async def run(_context, call, **_kwargs):
        return await call("owner", service, "default")

    monkeypatch.setattr(tools, "_run_calendar_read", run)
    context = SimpleNamespace(state={"hussh:timezone": "Asia/Kolkata"}, session=None)
    result = await tools.calendar_free_slots(context, duration_minutes=30, **window)
    return result, events


async def test_chat_does_not_name_finished_meetings_as_conflicts(monkeypatch):
    result, events = await _ask(monkeypatch, as_soon_as_possible=True, **DAY)
    assert result["openings"][0]["start_at"] == "2026-12-16T23:35:00Z"
    assert "blocking_events" not in result and result["rolls_to_next_day"] is False
    events.assert_not_awaited()


async def test_chat_offers_nine_in_the_morning_when_asked_for_the_day_before_dawn(monkeypatch):
    # It is 5:04 AM in India. Only "as soon as possible" would offer 5:05.
    result, events = await _ask(monkeypatch, **DAY)
    assert result["openings"][0]["local_window"] == "9:00 AM - 9:30 AM IST"
    assert "blocking_events" not in result and "requested_start_free" not in result
    events.assert_not_awaited()


async def test_chat_explains_a_finished_window_as_past_not_busy(monkeypatch):
    result, events = await _ask(
        monkeypatch, start_at="2026-12-17T00:00:00+05:30", end_at="2026-12-17T02:00:00+05:30"
    )
    assert result["openings"] == []
    assert "already passed" in result["no_slots_note"]
    events.assert_not_awaited()


@pytest.mark.parametrize(("status_code", "asked"), [(429, 1), (401, 1), (503, 3)])
async def test_a_refusal_that_covers_every_calendar_is_not_repeated(status_code, asked):
    # Google limits and signs in the owner, not one calendar. Asking the rest only adds load.
    refused = AsyncMock(side_effect=GoogleConnectionError("refused", status_code=status_code))
    named = await tools._blocking_events_for_openings(
        service=SimpleNamespace(list_events=refused),
        user_id="owner",
        query_start="2026-12-17T09:00:00+05:30",
        query_end="2026-12-17T18:00:00+05:30",
        openings=[],
        calendar_ids=["primary", "work", "family"],
        time_zone="Asia/Kolkata",
        expected_binding=None,
    )
    assert named == []
    assert refused.await_count == asked
