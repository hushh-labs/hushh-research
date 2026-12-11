"""The day for proposing a new time: whose day is shown, and that one person never blocks it."""

from __future__ import annotations

from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.services import calendar_account_board_service as board_module
from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService
from hushh_mcp.services.google_connection_service import GoogleConnectionError

OWNER = "owner@example.com"
VIEW = {
    "complete": True,
    "accounts": [
        {
            "account_id": "default",
            "account_email": OWNER,
            "status": "checked",
            "reason_code": None,
            "unchecked_calendars": [],
        }
    ],
    "busy": [{"start_at": "2026-12-11T09:00:00Z", "end_at": "2026-12-11T10:00:00Z"}],
    "window": {"start_at": "2026-12-11T00:00:00Z", "end_at": "2026-12-12T00:00:00Z"},
    "original": {"start_at": "2026-12-11T10:00:00Z", "end_at": "2026-12-11T10:30:00Z"},
}


def _person(email, *, name=None, status="accepted", **over):
    return {
        "email": email,
        **({"displayName": name} if name else {}),
        "responseStatus": status,
        **over,
    }


def _event(attendees, organizer=None):
    return {
        "id": "invite",
        "etag": '"v1"',
        "summary": "Design review",
        "start": {"dateTime": "2026-12-11T10:00:00Z"},
        "end": {"dateTime": "2026-12-11T10:30:00Z"},
        "organizer": organizer or {"email": "maya@example.com", "displayName": "Maya Desai"},
        "attendees": attendees,
    }


def test_the_people_shown_come_from_the_invitation_with_the_organizer_first():
    people = CalendarScheduleService.day_view_people(
        _event(
            [
                _person("late@example.com", name="Late", status="needsAction"),
                _person(OWNER, status="needsAction", self=True),
                _person("zed@example.com", name="Zed", status="tentative"),
                _person("room@example.com", name="Room 4", resource=True),
                _person("away@example.com", name="Away", status="declined"),
                _person("amy@example.com", name="Amy", status="accepted"),
                _person("MAYA@example.com", name="Maya Desai", status="accepted", organizer=True),
            ]
        ),
        OWNER,
    )
    # The owner, a room and someone who declined are not columns; the organizer leads.
    assert [(p["email"], p["organizer"]) for p in people] == [
        ("MAYA@example.com", True),
        ("amy@example.com", False),
        ("zed@example.com", False),
        ("late@example.com", False),
    ]
    assert people[0]["label"] == "Maya Desai"


def test_an_organizer_missing_from_the_guest_list_is_still_there_and_one_who_declined_stays():
    people = CalendarScheduleService.day_view_people(
        _event(
            [_person("amy@example.com", name="Amy")],
            organizer={"email": "boss@example.com", "displayName": "The Boss"},
        ),
        OWNER,
    )
    assert [p["email"] for p in people] == ["boss@example.com", "amy@example.com"]
    declined = CalendarScheduleService.day_view_people(
        _event([_person("maya@example.com", status="declined", organizer=True)]), OWNER
    )
    assert [p["email"] for p in declined] == ["maya@example.com"]
    # A label falls back to the address, and nothing but the first eight people are shown.
    assert declined[0]["label"] == "maya@example.com"
    many = CalendarScheduleService.day_view_people(
        _event([_person(f"p{i}@example.com", name=f"P{i:02d}") for i in range(30)]), OWNER
    )
    assert len(many) == 8 and many[0]["email"] == "maya@example.com"


def _service(event, *, freebusy, expected_email=OWNER):
    service = CalendarScheduleService.__new__(CalendarScheduleService)
    asked: list[list[str]] = []

    async def attendee_freebusy(**kwargs):
        asked.append(kwargs["emails"])
        return await freebusy(**kwargs)

    service.calendar = SimpleNamespace(
        connections=SimpleNamespace(),
        attendee_freebusy=attendee_freebusy,
        _check_read_binding=AsyncMock(),
    )

    async def read_binding(user_id):
        return ("binding",)

    async def read_event(user_id, event_id, calendar_id, binding, response_status):
        return event, {}, expected_email

    async def focus(**_):
        return {"id": "invite"}

    service._read_binding = read_binding  # type: ignore[method-assign]
    service._event = read_event  # type: ignore[method-assign]
    service._invitation_focus = focus  # type: ignore[method-assign]
    service.asked = asked
    return service


@pytest.fixture(autouse=True)
def _owner_day(monkeypatch):
    async def day_view(self, **_):
        return VIEW

    monkeypatch.setattr(board_module.CalendarAccountBoardService, "day_view", day_view)


async def _view(service, **kwargs):
    return await service.invitation_day_view(
        user_id="owner",
        event_id="invite",
        calendar_id="primary",
        time_zone="UTC",
        date="2026-12-11",
        **kwargs,
    )


async def test_each_person_is_known_with_their_busy_times_or_unknown_with_a_reason():
    async def freebusy(**kwargs):
        return {
            "maya@example.com": {
                "status": "known",
                "reason": None,
                "busy": [
                    (datetime(2026, 12, 11, 10, tzinfo=UTC), datetime(2026, 12, 11, 11, tzinfo=UTC))
                ],
            },
            "amy@example.com": {"status": "unknown", "reason": "not_shared", "busy": []},
        }

    service = _service(
        _event([_person("amy@example.com", name="Amy"), _person(OWNER, self=True)]),
        freebusy=freebusy,
    )
    view = await _view(service)
    # Only people the invitation names were asked about: the caller cannot name anyone else.
    assert service.asked == [["maya@example.com", "amy@example.com"]]
    assert view["you"] == VIEW and view["date"] == "2026-12-11"
    maya, amy = view["people"]
    assert (maya["key"], maya["label"], maya["organizer"], maya["status"]) == (
        "p0",
        "Maya Desai",
        True,
        "known",
    )
    assert maya["busy"] == [{"start_at": "2026-12-11T10:00:00Z", "end_at": "2026-12-11T11:00:00Z"}]
    assert (amy["status"], amy["reason"], amy["busy"]) == ("unknown", "not_shared", [])
    # Nothing but names and times: no title, place or id of anyone else's calendar.
    assert set(maya) == {"key", "label", "organizer", "status", "reason", "busy"}


async def test_a_request_that_fails_as_a_whole_makes_everyone_unknown_but_keeps_the_owners_day():
    async def freebusy(**_):
        raise GoogleConnectionError("down", status_code=503, reason_code="calendar_unreadable")

    service = _service(_event([_person("amy@example.com", name="Amy")]), freebusy=freebusy)
    view = await _view(service)
    assert view["you"]["busy"] == VIEW["busy"]
    assert [(p["status"], p["reason"], p["busy"]) for p in view["people"]] == [
        ("unknown", "unavailable", []),
        ("unknown", "unavailable", []),
    ]


async def test_a_caller_mistake_is_reported_not_hidden_as_unknown():
    async def freebusy(**_):
        raise GoogleConnectionError("Choose up to twenty people", status_code=422)

    service = _service(_event([_person("amy@example.com")]), freebusy=freebusy)
    with pytest.raises(GoogleConnectionError) as refused:
        await _view(service)
    assert refused.value.status_code == 422


async def test_the_day_is_refused_for_another_account_than_the_one_on_screen():
    async def freebusy(**_):
        return {}

    service = _service(
        _event([_person("amy@example.com")]), freebusy=freebusy, expected_email="else@example.com"
    )
    with pytest.raises(GoogleConnectionError):
        await _view(service, expected_account_email=OWNER)
    assert service.asked == []
