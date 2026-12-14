"""Other people's free/busy: times only, one answer per person, unknown is never free."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime

import pytest

from hushh_mcp.services.google_calendar_service import GoogleCalendarService
from hushh_mcp.services.google_connection_service import GoogleConnectionError
from tests.services.test_google_calendar_service import (
    _Connections,
    _Db,
    _provider_response,
    _record_calendar_provider,
)

START, END = "2026-12-11T00:00:00Z", "2026-12-12T00:00:00Z"


def _ask(service, emails):
    return asyncio.run(
        service.attendee_freebusy(user_id="owner", start_at=START, end_at=END, emails=emails)
    )


def _answer(monkeypatch, calendars, status=200):
    return _record_calendar_provider(
        monkeypatch, _provider_response(status, {"calendars": calendars})
    )


def test_a_known_person_is_their_busy_times_and_nothing_else(monkeypatch):
    service = GoogleCalendarService(db=_Db(), connections=_Connections())
    requests = _answer(
        monkeypatch,
        {
            "maya@example.com": {
                "busy": [
                    {"start": "2026-12-11T10:00:00Z", "end": "2026-12-11T10:30:00Z"},
                    {"start": "2026-12-11T10:30:00Z", "end": "2026-12-11T11:00:00Z"},
                    {"start": "2026-12-10T23:00:00Z", "end": "2026-12-11T01:00:00Z"},
                ],
                # Whatever else Google might attach is never read or returned.
                "summary": "Private dentist",
                "location": "Clinic",
            }
        },
    )
    answers = _ask(service, ["maya@example.com"])
    assert answers["maya@example.com"]["status"] == "known"
    assert answers["maya@example.com"]["reason"] is None
    # Touching blocks merge, and a block that began the day before is cut to the window.
    assert answers["maya@example.com"]["busy"] == [
        (datetime(2026, 12, 11, 0, tzinfo=UTC), datetime(2026, 12, 11, 1, tzinfo=UTC)),
        (datetime(2026, 12, 11, 10, tzinfo=UTC), datetime(2026, 12, 11, 11, tzinfo=UTC)),
    ]
    assert "Private dentist" not in str(answers) and "Clinic" not in str(answers)
    # One request, asking only for the people named and only for the window.
    (sent,) = requests
    assert sent["json"]["items"] == [{"id": "maya@example.com"}]
    assert sent["json"]["timeMin"] == START and sent["json"]["timeMax"] == END


def test_a_person_who_cannot_be_read_is_unknown_never_free_and_never_blocks_the_others(monkeypatch):
    service = GoogleCalendarService(db=_Db(), connections=_Connections())
    _answer(
        monkeypatch,
        {
            "maya@example.com": {
                "busy": [{"start": "2026-12-11T09:00:00Z", "end": "2026-12-11T09:30:00Z"}]
            },
            "shy@example.com": {"errors": [{"domain": "global", "reason": "notFound"}], "busy": []},
            "locked@example.com": {"errors": [{"reason": "forbidden"}]},
            "flaky@example.com": {"errors": [{"reason": "backendError"}]},
            "odd@example.com": {"busy": "not-a-list"},
        },
    )
    answers = _ask(
        service,
        [
            "maya@example.com",
            "shy@example.com",
            "locked@example.com",
            "flaky@example.com",
            "odd@example.com",
            "absent@example.com",
        ],
    )
    assert answers["maya@example.com"]["status"] == "known"
    for email in ("shy@example.com", "locked@example.com"):
        assert answers[email] == {"status": "unknown", "reason": "not_shared", "busy": []}
    # A provider problem is plainly unavailable, a malformed answer too, and so is no answer at all.
    for email in ("flaky@example.com", "odd@example.com", "absent@example.com"):
        assert answers[email] == {"status": "unknown", "reason": "unavailable", "busy": []}


def test_an_answer_keyed_in_another_case_is_still_that_person(monkeypatch):
    service = GoogleCalendarService(db=_Db(), connections=_Connections())
    _answer(monkeypatch, {"maya@example.com": {"busy": []}})
    answers = _ask(service, ["Maya@Example.com"])
    assert answers["Maya@Example.com"]["status"] == "known"


def test_no_one_named_asks_google_nothing(monkeypatch):
    service = GoogleCalendarService(db=_Db(), connections=_Connections())
    requests = _answer(monkeypatch, {})
    assert _ask(service, []) == {} and _ask(service, ["  ", ""]) == {}
    assert requests == []


def test_a_request_that_fails_as_a_whole_raises_so_the_caller_can_say_everyone_is_unknown(
    monkeypatch,
):
    service = GoogleCalendarService(db=_Db(), connections=_Connections())
    _record_calendar_provider(monkeypatch, _provider_response(503, {"error": {"message": "down"}}))
    with pytest.raises(GoogleConnectionError):
        _ask(service, ["maya@example.com"])
    with pytest.raises(GoogleConnectionError) as too_many:
        _ask(service, [f"p{index}@example.com" for index in range(21)])
    assert too_many.value.status_code == 422
