"""One reads the Insights week from the live calendar and never writes or leaks guests."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

from hushh_mcp.agents.calendar import tools
from hushh_mcp.services.google_connection_service import GoogleConnectionError

BINDING = ("user-1", "calendar", "sub", "at", "rev", "grant")


def _event(identity: str, start: str, end: str, **extra: object) -> dict[str, object]:
    return {
        "id": identity,
        "calendar_id": "primary",
        "title": f"Meeting {identity}",
        "status": "confirmed",
        "start": {"dateTime": start},
        "end": {"dateTime": end},
        "attendees": [{"email": "guest@example.com", "response_status": "accepted"}],
        **extra,
    }


class _Calendar:
    """The calendar port the Insights window reads, with Google's paging and roles."""

    def __init__(self, events: list[dict[str, object]], *, role: str = "owner") -> None:
        self.db = SimpleNamespace()
        self.events = events
        self.role = role
        self.writes: list[str] = []
        self.connections = SimpleNamespace(read_grant_binding=self._binding)

    async def _binding(self, **_: object) -> tuple[str, ...]:
        return BINDING

    async def _check_read_binding(self, *_: object) -> None:
        return None

    async def list_calendars(self, **_: object) -> dict[str, object]:
        return {"calendars": [{"id": "primary", "access_role": self.role}], "truncated": False}

    async def list_events(self, **kwargs: object) -> dict[str, object]:
        assert kwargs.get("calendar_id") == "primary"
        return {"events": list(self.events), "truncated": False}


def _context() -> SimpleNamespace:
    return SimpleNamespace(
        state={"hussh:user_id": "user-1", "hussh:timezone": "UTC", "hussh:conversation_id": "c-1"}
    )


# A Tuesday week: 2030-10-14 is a Monday.
def _week() -> list[dict[str, object]]:
    return [
        _event("a", "2030-10-15T10:00:00Z", "2030-10-15T11:00:00Z"),
        _event("b", "2030-10-15T11:00:00Z", "2030-10-15T11:30:00Z"),
        _event(
            "c",
            "2030-10-16T14:00:00Z",
            "2030-10-16T15:00:00Z",
            recurring_event_id="series-1",
            title="Weekly planning",
        ),
        _event("d", "2030-10-16T14:30:00Z", "2030-10-16T15:30:00Z"),
        _event(
            "declined",
            "2030-10-17T09:00:00Z",
            "2030-10-17T10:00:00Z",
            attendees=[{"email": "me@example.com", "self": True, "response_status": "declined"}],
        ),
    ]


def test_the_week_is_reported_from_the_live_calendar_without_guests(monkeypatch) -> None:
    monkeypatch.setattr(tools, "get_google_calendar_service", lambda: _Calendar(_week()))

    result = asyncio.run(tools.calendar_insights(_context(), week_of="2030-10-16"))

    assert result["status"] == "ok" and result["week_of"] == "2030-10-16"
    assert result["complete"] is True
    assert result["meeting_count"] == 4, "the declined meeting is not counted"
    assert result["back_to_back"] == 1 and result["overlaps"] == 1
    assert result["meeting_minutes"] == 60 + 30 + 60 + 60
    by_day = {day["date"]: (day["meetings"], day["minutes"]) for day in result["days"]}
    assert by_day["2030-10-15"] == (2, 90) and by_day["2030-10-16"] == (2, 120)
    assert result["recurring"] == [{"title": "Weekly planning", "minutes": 60.0}]
    assert result["focus"], "weekday gaps of an hour or more are offered"
    assert "guest@example.com" not in json.dumps(result), "guests never leave the calendar port"


def test_it_never_writes_or_asks_for_a_proposal(monkeypatch) -> None:
    calendar = _Calendar(_week())
    monkeypatch.setattr(tools, "get_google_calendar_service", lambda: calendar)
    context = _context()

    asyncio.run(tools.calendar_insights(context, week_of="2030-10-15"))

    assert calendar.writes == []
    assert not [key for key in context.state if "proposal" in key or "opening_offer" in key]


def test_focus_time_is_withheld_when_a_calendar_could_not_be_read(monkeypatch) -> None:
    unreadable = _Calendar(_week(), role="freeBusyReader")
    monkeypatch.setattr(tools, "get_google_calendar_service", lambda: unreadable)

    result = asyncio.run(tools.calendar_insights(_context(), week_of="2030-10-15"))

    assert result["status"] == "ok" and result["complete"] is False
    assert result["focus"] == [], "an incomplete week is never reported as free"
    assert result["meeting_count"] == 0


def test_the_week_defaults_to_the_turns_local_today(monkeypatch) -> None:
    from datetime import UTC, datetime

    monkeypatch.setattr(tools, "get_google_calendar_service", lambda: _Calendar(_week()))
    monkeypatch.setattr(
        "hushh_mcp.agents.calendar.read_projection.turn_instant",
        lambda _: datetime(2030, 10, 15, 23, 30, tzinfo=UTC),
    )
    context = _context()
    context.state["hussh:timezone"] = "Asia/Kolkata"  # already Wednesday 2030-10-16 there

    result = asyncio.run(tools.calendar_insights(context))

    assert result["week_of"] == "2030-10-16"
    assert result["time_zone"] == "Asia/Kolkata"


def test_a_bad_date_asks_for_a_valid_one_without_reading(monkeypatch) -> None:
    calendar = _Calendar(_week())
    calls: list[str] = []
    monkeypatch.setattr(tools, "get_google_calendar_service", lambda: calendar)
    monkeypatch.setattr(calendar, "list_calendars", lambda **_: calls.append("read"))

    result = asyncio.run(tools.calendar_insights(_context(), week_of="next tuesday"))

    assert result["status"] == "input_required" and calls == []


def test_a_hosted_pod_answers_only_from_its_owner_cloud_agent(monkeypatch) -> None:
    monkeypatch.setattr(tools, "get_google_calendar_service", lambda: _Calendar(_week()))
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_connector_tools.calendar_reads_via_door", lambda: True
    )

    result = asyncio.run(tools.calendar_insights(_context(), week_of="2030-10-15"))

    assert result["status"] == "unavailable"
    assert "owner-cloud" in result["message"]


def test_a_provider_failure_is_clean_and_carries_no_provider_text(monkeypatch) -> None:
    class _Down(_Calendar):
        async def list_calendars(self, **_: object) -> dict[str, object]:
            raise GoogleConnectionError("private provider text", status_code=429)

    monkeypatch.setattr(tools, "get_google_calendar_service", lambda: _Down([]))

    result = asyncio.run(tools.calendar_insights(_context(), week_of="2030-10-15"))

    assert result["status"] == "rate_limited"
    assert "private provider text" not in json.dumps(result)
