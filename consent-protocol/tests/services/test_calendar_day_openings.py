"""A chosen day for proposing a new time: openings, who could not be read and why, free/busy only."""

from __future__ import annotations

from datetime import UTC, datetime

import pytest

from hushh_mcp.services import calendar_account_board_service as board_module
from hushh_mcp.services.calendar_account_board_service import CalendarAccountBoardService
from hushh_mcp.services.google_connection_service import GoogleConnectionError
from tests.services.test_calendar_account_board_service import (
    _INVITE,
    _BusySchedule,
    _Connections,
    _CoverageConnections,
    _window_event,
)


def _at(hour, minute=0, day=14):
    return datetime(2030, 10, day, hour, minute, tzinfo=UTC)


def _instant(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def _clock(monkeypatch, hour, minute=0, day=1):
    """Pin 'now' inside the board service, so past time is a fact of the test."""
    moment = _at(hour, minute, day)
    monkeypatch.setattr(
        board_module,
        "datetime",
        type("D", (board_module.datetime,), {"now": classmethod(lambda cls, tz=None: moment)}),
    )


class _AccountSchedule(_BusySchedule):
    """One account's schedule that can fail the way real accounts fail."""

    def __init__(self, busy=(), *, calendars=None, refuse=(), selection_empty=False, error=None):
        super().__init__(list(busy))
        self.calendars = calendars or [{"id": "primary", "primary": True, "name": "Work"}]
        self.refuse, self.selection_empty, self.error = set(refuse), selection_empty, error

    async def _included_calendars(self, user_id, *, binding):
        return self.calendars

    def _availability_selection(self, calendars):
        if self.selection_empty:
            raise GoogleConnectionError(
                "Choose at least one calendar for availability in settings.",
                status_code=422,
                reason_code="calendar_selection_empty",
            )
        return calendars, calendars

    async def _busy_intervals(self, *, user_id, start, end, calendar_ids, binding):
        if self.error:
            raise self.error
        if self.refuse & set(calendar_ids):
            raise GoogleConnectionError(
                "Google cannot read an included calendar",
                status_code=502,
                reason_code="calendar_unreadable",
            )
        return await super()._busy_intervals(
            user_id=user_id, start=start, end=end, calendar_ids=calendar_ids, binding=binding
        )


def _schedules(monkeypatch, **named):
    """Each named account is its own schedule; any other connected account is simply free."""
    monkeypatch.setattr(
        board_module,
        "account_schedule",
        lambda account_id, _owner: named.get(account_id, _AccountSchedule()),
    )


async def _day(connections, date="2030-10-14", focus=None, **kwargs):
    return await CalendarAccountBoardService(connections).day_openings(
        user_id="owner", focus=focus or _INVITE, time_zone="UTC", date=date, **kwargs
    )


async def test_day_openings_are_offered_even_when_the_original_request_is_free(monkeypatch):
    """The reported bug: a free original gave 'No openings'. A chosen day is answered on its own."""
    _schedules(
        monkeypatch,
        default=_AccountSchedule([(_at(9), _at(10))]),
        second=_AccountSchedule([(_at(12), _at(13, 30))]),
    )
    _clock(monkeypatch, 8)
    # 14 Oct 10:00-11:00 is free on both accounts, so the original shows no conflict at all.
    day = await _day(_Connections(2))
    starts = [item["start_at"] for item in day["openings"]]
    assert day["complete"] is True and day["date"] == "2030-10-14"
    # The original 10-11 slot is never offered back; the nearest free full hour is right after it.
    assert "2030-10-14T10:00:00Z" not in starts and "2030-10-14T11:00:00Z" in starts
    # Busy time on either account is skipped.
    assert all(
        not (_at(9) <= _instant(s) < _at(10) or _at(12) <= _instant(s) < _at(13, 30))
        for s in starts
    )
    # Every offered slot is the invitation's full length, and they come back in time order.
    assert all(
        (_instant(o["end_at"]) - _instant(o["start_at"])).total_seconds() == 3600
        for o in day["openings"]
    )
    assert starts == sorted(starts)
    # The twenty nearest the original's time of day, and it says there were more.
    assert len(starts) == 20 and day["limited"] is True
    assert all(item["status"] == "checked" for item in day["accounts"])


async def test_an_evening_invitation_can_be_moved_to_another_evening_time(monkeypatch):
    """The window is the whole day: an 11 pm invitation is offered evening times, not only 9 to 5."""
    _schedules(monkeypatch, default=_AccountSchedule([(_at(20), _at(21))]))
    _clock(monkeypatch, 8)
    late = {
        **_window_event("late", "2030-10-14T23:00:00Z", "2030-10-14T23:30:00Z", uid="late"),
        "calendar_id": "primary",
    }
    day = await _day(_Connections(1), focus=late)
    starts = [item["start_at"] for item in day["openings"]]
    assert day["complete"] is True
    assert "2030-10-14T22:30:00Z" in starts and "2030-10-14T23:30:00Z" in starts
    # Neither the original slot nor any time over the busy 20:00 hour is offered.
    assert "2030-10-14T23:00:00Z" not in starts and "2030-10-14T20:30:00Z" not in starts
    assert "2030-10-14T20:00:00Z" not in starts


async def test_day_openings_never_offer_past_time(monkeypatch):
    _schedules(monkeypatch)
    # 12:07 on the day itself: the next whole quarter hour is the earliest anything can start.
    _clock(monkeypatch, 12, 7, day=14)
    day = await _day(_Connections(1))
    assert day["complete"] is True
    assert day["openings"][0]["start_at"] == "2030-10-14T12:15:00Z"
    # Once less than the invitation's length is left, nothing is left, which is known, not unread.
    _clock(monkeypatch, 23, 5, day=14)
    over = await _day(_Connections(1))
    assert over["openings"] == [] and over["complete"] is True


async def test_day_openings_name_the_account_that_could_not_be_read_and_why(monkeypatch):
    _clock(monkeypatch, 8)
    cases = {
        "calendar_selection_empty": _AccountSchedule(selection_empty=True),
        "calendar_invalid_response": _AccountSchedule(
            error=GoogleConnectionError(
                "missing", status_code=502, reason_code="calendar_invalid_response"
            )
        ),
        "calendar_reauthorization_required": _AccountSchedule(
            error=GoogleConnectionError("expired", status_code=401)
        ),
        "calendar_provider_unavailable": _AccountSchedule(
            error=GoogleConnectionError(
                "later", status_code=503, reason_code="calendar_provider_unavailable"
            )
        ),
        # A code the screen cannot act on is reported as plainly unavailable, never invented.
        "calendar_unavailable": _AccountSchedule(
            error=GoogleConnectionError("odd", status_code=500, reason_code="some_internal_detail")
        ),
    }
    for expected, schedule in cases.items():
        _schedules(monkeypatch, second=schedule)
        day = await _day(_Connections(2))
        assert day["complete"] is False and day["openings"] == [], expected
        by_id = {item["account_id"]: item for item in day["accounts"]}
        assert by_id["default"]["status"] == "checked"
        assert by_id["second"]["status"] == "unavailable", expected
        assert by_id["second"]["reason_code"] == expected
        assert by_id["second"]["account_email"] == "second@example.com"


async def test_day_openings_name_an_account_that_needs_signing_in_again(monkeypatch):
    _schedules(monkeypatch)
    _clock(monkeypatch, 8)
    connections = _CoverageConnections()
    lapsed_id = connections.accounts[3]["account_id"]
    day = await _day(connections)
    lapsed = next(item for item in day["accounts"] if item["account_id"] == lapsed_id)
    assert day["complete"] is False and day["openings"] == []
    assert lapsed["status"] == "unavailable"
    assert lapsed["reason_code"] == "calendar_reauthorization_required"
    # The other accounts were still read, so only the lapsed one is named.
    assert [item["status"] for item in day["accounts"]].count("checked") == 3


async def test_day_openings_name_the_calendar_google_would_not_show(monkeypatch):
    _schedules(
        monkeypatch,
        second=_AccountSchedule(
            [(_at(11), _at(12))],
            calendars=[
                {"id": "primary", "primary": True, "name": "Work"},
                {"id": "holidays", "name": "Holidays"},
            ],
            refuse={"holidays"},
        ),
    )
    _clock(monkeypatch, 8)
    day = await _day(_Connections(2))
    second = next(item for item in day["accounts"] if item["account_id"] == "second")
    assert day["complete"] is False and day["openings"] == []
    assert second["status"] == "incomplete" and second["reason_code"] == "calendar_unreadable"
    assert second["unchecked_calendars"] == [{"id": "holidays", "name": "Holidays"}]


async def test_day_openings_say_the_accounts_could_not_be_listed_instead_of_assuming_free(
    monkeypatch,
):
    _schedules(monkeypatch)
    _clock(monkeypatch, 8)

    class _Unlisted(_Connections):
        async def calendar_accounts_status(self, **_):
            raise GoogleConnectionError("down", status_code=503)

    day = await _day(_Unlisted(2))
    assert day["complete"] is False and day["openings"] == []
    assert day["accounts"][0]["account_id"] == "*"
    assert day["accounts"][0]["reason_code"] == "calendar_accounts_unavailable"
    # A genuinely full day is complete with none, and is not mistaken for an unread one.
    _schedules(monkeypatch, default=_AccountSchedule([(_at(0), _at(23, 59))]))
    full = await _day(_Connections(1))
    assert full["openings"] == [] and full["complete"] is True


async def test_day_view_is_free_busy_only_and_names_what_it_could_not_read(monkeypatch):
    _schedules(
        monkeypatch,
        default=_AccountSchedule([(_at(9), _at(10)), (_at(10), _at(10, 30))]),
        second=_AccountSchedule([(_at(14), _at(15))], selection_empty=True),
    )
    view = await CalendarAccountBoardService(_Connections(2)).day_view(
        user_id="owner", focus=_INVITE, time_zone="UTC", date="2030-10-14"
    )
    assert view["complete"] is False
    assert {item["account_id"]: item["status"] for item in view["accounts"]} == {
        "default": "checked",
        "second": "unavailable",
    }
    # Only times: the merged busy block, with no title, place or id of anything.
    assert view["busy"] == [{"start_at": "2030-10-14T09:00:00Z", "end_at": "2030-10-14T10:30:00Z"}]
    assert view["window"] == {"start_at": "2030-10-14T00:00:00Z", "end_at": "2030-10-15T00:00:00Z"}
    assert view["original"] == {
        "start_at": "2030-10-14T10:00:00Z",
        "end_at": "2030-10-14T11:00:00Z",
    }
    assert set(view) == {"complete", "accounts", "busy", "window", "original"}


async def test_day_openings_reject_a_bad_date_as_a_caller_mistake(monkeypatch):
    _clock(monkeypatch, 8)
    with pytest.raises(GoogleConnectionError) as refused:
        await _day(_Connections(1), date="2030-13-45")
    assert refused.value.status_code == 422
