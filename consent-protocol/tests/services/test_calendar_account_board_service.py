"""The combined Calendar board must not invent complete cross-account time."""

from copy import deepcopy

import pytest

from hushh_mcp.services import calendar_account_board_service as board_module
from hushh_mcp.services.calendar_account_board_service import (
    CalendarAccountBoardService,
    _conflicts,
)
from hushh_mcp.services.google_connection_service import GoogleConnectionError


def _event(account, event_id, start, end, *, uid=None, response="accepted", source_zone="UTC"):
    return {
        "account_id": account,
        "calendar_id": "primary",
        "id": event_id,
        "ical_uid": uid,
        "original_start_time": None,
        "start": {"dateTime": start},
        "end": {"dateTime": end},
        "source_time_zone": source_zone,
        "status": "confirmed",
        "attendees": [{"email": f"{account}@example.com", "response_status": response}],
    }


def test_mirrored_invitation_is_not_a_cross_account_conflict():
    first = _event("a", "one", "2026-10-21T10:00:00Z", "2026-10-21T11:00:00Z", uid="shared")
    mirror = _event(
        "b", "two", "2026-10-21T15:30:00+05:30", "2026-10-21T16:30:00+05:30", uid="shared"
    )
    actual = _event("c", "three", "2026-10-21T10:30:00Z", "2026-10-21T11:30:00Z", uid="other")
    accounts = [
        {"status": "complete", "google_email": f"{name}@example.com", "events": [event]}
        for name, event in (("a", first), ("b", mirror), ("c", actual))
    ]
    pairs = _conflicts(accounts, "UTC")
    assert len(pairs) == 2
    assert all(
        {pair["left"]["event_id"], pair["right"]["event_id"]} != {"one", "two"} for pair in pairs
    )


_NAMES = ("default", "second", "third", "fourth", "fifth", "sixth")


class _Connections:
    def __init__(self, count=3, limit=None):
        self.limit = limit
        self.accounts = [
            {
                "account_id": name,
                "google_email": f"{name}@example.com",
                "status": "connected",
                "connected": True,
            }
            for name in _NAMES[:count]
        ]

    async def calendar_accounts_status(self, *, user_id, include_pictures=True):
        assert user_id == "owner"
        status = {"accounts": deepcopy(self.accounts)}
        if self.limit is not None:
            status["account_limit"] = self.limit
        return status


class _Schedule:
    def __init__(self, account_id, *, fail=False, change_binding=False):
        self.account_id = account_id
        self.fail = fail
        self.change_binding = change_binding
        self.reads = 0

    async def _read_binding(self, user_id):
        self.reads += 1
        return (
            user_id,
            self.account_id,
            "new" if self.change_binding and self.reads > 1 else "old",
        )

    async def today(self, **kwargs):
        assert kwargs["include_hidden_invitations"] is True
        return {"events": [], "calendars": [{"id": "primary"}], "unreadable_calendars": []}

    async def free_windows(self, **kwargs):
        assert kwargs["max_windows"] is None
        if self.fail:
            raise GoogleConnectionError("Provider unavailable", status_code=503)
        bounds = {
            "default": ("2026-10-21T10:00:00+00:00", "2026-10-21T12:00:00+00:00"),
            "second": ("2026-10-21T10:30:00+00:00", "2026-10-21T11:30:00+00:00"),
            "third": ("2026-10-21T11:00:00+00:00", "2026-10-21T13:00:00+00:00"),
            "fourth": ("2026-10-21T10:00:00+00:00", "2026-10-21T12:00:00+00:00"),
            "fifth": ("2026-10-21T10:45:00+00:00", "2026-10-21T11:45:00+00:00"),
            "sixth": ("2026-10-21T10:00:00+00:00", "2026-10-21T12:00:00+00:00"),
        }[self.account_id]
        return {
            "windows": [{"start_at": bounds[0], "end_at": bounds[1]}],
            "calendars": [{"id": "primary"}],
            "calendar_options": [{"id": "primary", "availability_included": True}],
        }


@pytest.mark.asyncio
async def test_three_account_shared_time_is_exact_intersection(monkeypatch):
    schedules = {name: _Schedule(name) for name in ("default", "second", "third")}
    monkeypatch.setattr(
        board_module, "account_schedule", lambda account_id, connections: schedules[account_id]
    )
    result = await CalendarAccountBoardService(_Connections()).day(
        user_id="owner",
        date="2026-10-21",
        time_zone="UTC",
        duration_minutes=30,
    )
    assert result["complete"] is True
    assert result["conflicts_complete"] is True
    assert result["shared_free_windows"] == [
        {
            "start_at": "2026-10-21T11:00:00Z",
            "end_at": "2026-10-21T11:30:00Z",
        }
    ]
    assert all(schedule.reads == 2 for schedule in schedules.values())


@pytest.mark.asyncio
@pytest.mark.parametrize("count", [1, 3, 4, 5])
async def test_availability_covers_every_connected_account_up_to_the_limit(monkeypatch, count):
    schedules = {name: _Schedule(name) for name in _NAMES}
    monkeypatch.setattr(
        board_module, "account_schedule", lambda account_id, connections: schedules[account_id]
    )
    result = await CalendarAccountBoardService(_Connections(count)).availability(
        user_id="owner", date="2026-10-21", time_zone="UTC", duration_minutes=30
    )
    assert result["complete"] is True
    assert [item["account_id"] for item in result["accounts"]] == list(_NAMES[:count])
    assert [item["account_id"] for item in result["board_accounts"]] == list(_NAMES[:count])
    if count >= 3:
        assert result["shared_free_windows"] == [
            {"start_at": "2026-10-21T11:00:00Z", "end_at": "2026-10-21T11:30:00Z"}
        ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "count,limit",
    [(0, None), (6, None), (6, 5), (3, 2), (2, 1)],
    ids=["none", "sixth", "six-of-five", "private-2", "private-1"],
)
async def test_availability_refuses_accounts_beyond_the_runtime_limit(monkeypatch, count, limit):
    schedules = {name: _Schedule(name) for name in _NAMES}
    monkeypatch.setattr(
        board_module, "account_schedule", lambda account_id, connections: schedules[account_id]
    )
    with pytest.raises(GoogleConnectionError) as refused:
        await CalendarAccountBoardService(_Connections(count, limit)).availability(
            user_id="owner", date="2026-10-21", time_zone="UTC"
        )
    assert refused.value.status_code == (403 if count == 0 else 409)
    assert all(schedule.reads == 0 for schedule in schedules.values())


@pytest.mark.asyncio
async def test_board_resolves_hussh_profiles_for_verified_accounts_without_events(monkeypatch):
    schedules = {name: _Schedule(name) for name in ("default", "second", "third")}
    monkeypatch.setattr(
        board_module, "account_schedule", lambda account_id, connections: schedules[account_id]
    )
    seen = {}

    async def portraits(*, owner_user_id, events, account_emails=()):
        seen["owner"] = owner_user_id
        seen["account_emails"] = account_emails
        assert events == []
        return {"manish@hushh.ai": {"userId": "m", "displayName": "Manish", "photoUrl": "p"}}

    monkeypatch.setattr(board_module, "calendar_directory_portraits", portraits)
    connections = _Connections()
    connections.accounts[0]["google_email_verified"] = True
    connections.accounts[1]["google_email_verified"] = False
    connections.accounts[2]["google_email_verified"] = True
    connections.accounts[2]["connected"] = False
    result = await CalendarAccountBoardService(connections).day(
        user_id="owner", date="2026-10-21", time_zone="UTC"
    )
    assert seen == {"owner": "owner", "account_emails": ["default@example.com"]}
    assert result["people"]["manish@hushh.ai"]["displayName"] == "Manish"


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["provider", "generation"])
async def test_incomplete_account_never_produces_shared_free_time(monkeypatch, failure):
    schedules = {
        name: _Schedule(
            name,
            fail=name == "third" and failure == "provider",
            change_binding=name == "third" and failure == "generation",
        )
        for name in ("default", "second", "third")
    }
    monkeypatch.setattr(
        board_module, "account_schedule", lambda account_id, connections: schedules[account_id]
    )
    result = await CalendarAccountBoardService(_Connections()).day(
        user_id="owner",
        date="2026-10-21",
        time_zone="UTC",
    )
    assert result["complete"] is False
    assert result["conflicts_complete"] is False
    assert result["shared_free_windows"] == []
    assert result["accounts"][2]["status"] == "incomplete"


class _RangeSchedule(_Schedule):
    seen: dict

    async def today(self, **kwargs):
        assert kwargs["through"] == "2026-10-25"
        if self.fail:
            raise GoogleConnectionError("Provider unavailable", status_code=503)
        event = _event(
            self.account_id, f"{self.account_id}-1", "2026-10-21T10:00:00Z", "2026-10-21T11:00:00Z"
        )
        return {"events": [event], "calendars": [{"id": "primary"}], "unreadable_calendars": []}


@pytest.mark.asyncio
async def test_range_read_tags_every_account_and_reports_an_unreadable_one(monkeypatch):
    schedules = {
        name: _RangeSchedule(name, fail=name == "third") for name in ("default", "second", "third")
    }
    monkeypatch.setattr(
        board_module, "account_schedule", lambda account_id, connections: schedules[account_id]
    )
    result = await CalendarAccountBoardService(_Connections()).events_between(
        user_id="owner", start_date="2026-10-19", end_date="2026-10-25", time_zone="UTC"
    )
    assert result["complete"] is False
    assert [a["status"] for a in result["accounts"]] == ["complete", "complete", "incomplete"]
    assert result["accounts"][1]["events"][0]["account_email"] == "second@example.com"
    # An account that failed is reported as unchecked, never as an empty week.
    assert result["accounts"][2]["events"] == [] and result["accounts"][2]["error"]


@pytest.mark.asyncio
async def test_range_read_refuses_more_than_six_weeks():
    with pytest.raises(GoogleConnectionError):
        await CalendarAccountBoardService(_Connections()).events_between(
            user_id="owner", start_date="2026-10-01", end_date="2026-12-31", time_zone="UTC"
        )


def _meeting(
    account, event_id, guests, *, organiser="host@example.com", uid="shared", omitted=False
):
    """One copy of a meeting. ``guests`` maps address -> (response, note)."""
    event = _event(account, event_id, "2026-10-21T10:00:00Z", "2026-10-21T10:30:00Z", uid=uid)
    event["organizer"] = {"email": organiser}
    event["attendees_omitted"] = omitted
    event["attendees"] = [{"email": organiser, "response_status": "accepted"}] + [
        {"email": email, "response_status": response, "comment": note}
        for email, (response, note) in guests.items()
    ]
    return event


def _accounts(*pairs):
    return [
        {"status": "complete", "google_email": email, "account_id": email, "events": events}
        for email, events in pairs
    ]


def test_one_to_one_decline_dims_both_sides_and_names_who_declined():
    guest = ("declined", "Clashes with a board review")
    host = _meeting("host", "h", {"guest@example.com": guest})
    invitee = _meeting("guest", "g", {"guest@example.com": guest})
    board_module._mark_declines(
        _accounts(("host@example.com", [host]), ("guest@example.com", [invitee]))
    )
    assert host["decline_view"]["kind"] == "only_guest"
    assert host["decline_view"]["email"] == "guest@example.com"
    assert host["decline_view"]["comment"] == "Clashes with a board review"
    assert invitee["decline_view"]["kind"] == "self"
    assert invitee["decline_view"]["comment"] == "Clashes with a board review"


def test_group_decline_dims_only_the_person_who_declined():
    guests = {
        "ann@example.com": ("declined", "On leave"),
        "bob@example.com": ("accepted", None),
        "cy@example.com": ("needsAction", None),
    }
    host = _meeting("host", "h", guests)
    ann = _meeting("ann", "a", guests)
    bob = _meeting("bob", "b", guests)
    board_module._mark_declines(
        _accounts(
            ("host@example.com", [host]), ("ann@example.com", [ann]), ("bob@example.com", [bob])
        )
    )
    assert "decline_view" not in host  # the others can still meet
    assert "decline_view" not in bob
    assert ann["decline_view"]["kind"] == "self"


def test_five_person_meeting_with_two_declines_keeps_the_organiser_active():
    guests = {
        "a@example.com": ("declined", "Clash"),
        "b@example.com": ("declined", None),
        "c@example.com": ("accepted", None),
        "d@example.com": ("accepted", None),
    }
    host = _meeting("host", "h", guests)
    board_module._mark_declines(_accounts(("host@example.com", [host])))
    assert "decline_view" not in host


def test_large_meetings_with_hidden_guests_are_never_treated_as_one_to_one():
    host = _meeting("host", "h", {"guest@example.com": ("declined", None)}, omitted=True)
    board_module._mark_declines(_accounts(("host@example.com", [host])))
    assert "decline_view" not in host


def test_a_declined_one_to_one_no_longer_conflicts_with_the_meeting_that_is_kept():
    guest = ("declined", "Clash")
    host = _meeting("host", "h", {"guest@example.com": guest}, uid="declined-one")
    kept = _event("host", "kept", "2026-10-21T10:00:00Z", "2026-10-21T10:30:00Z", uid="kept")
    other = _event("other", "o", "2026-10-21T10:00:00Z", "2026-10-21T10:30:00Z", uid="other")
    accounts = _accounts(("host@example.com", [host, kept]), ("other@example.com", [other]))
    assert len(_conflicts(accounts, "UTC")) == 2  # both host meetings clash with `other`
    board_module._mark_declines(accounts)
    assert len(_conflicts(accounts, "UTC")) == 1  # only the meeting still being attended


def _window_event(identifier, start, end, *, uid=None, transparency=None, attendees=None):
    return {
        "id": identifier,
        "etag": f'"{identifier}"',
        "title": identifier,
        "calendar_id": "primary",
        "ical_uid": uid or identifier,
        "original_start_time": None,
        "start": {"dateTime": start},
        "end": {"dateTime": end},
        "source_time_zone": "UTC",
        "status": "confirmed",
        "transparency": transparency,
        "attendees": attendees or [],
    }


_INVITE = {
    **_window_event("invite", "2030-10-14T10:00:00Z", "2030-10-14T11:00:00Z", uid="shared-invite"),
    "calendar_id": "primary",
}


class _CoverageConnections(_Connections):
    """Four accounts; the last needs reauthorization until a test reconnects it."""

    def __init__(self):
        super().__init__(4)
        self.accounts[3]["connected"] = False


@pytest.mark.asyncio
async def test_invitation_coverage_names_other_account_conflicts_and_never_calls_gaps_free(
    monkeypatch,
):
    reads = {
        "second": {
            "account_email": "second@example.com",
            "calendars": [{"id": "primary", "name": "Personal"}],
            "unreadable_calendars": [],
            "window_events": [
                _window_event("clash", "2030-10-14T10:30:00Z", "2030-10-14T11:30:00Z"),
                # The same invitation copied to this account is not a conflict with itself.
                _window_event(
                    "copy", "2030-10-14T10:00:00Z", "2030-10-14T11:00:00Z", uid="shared-invite"
                ),
                _window_event(
                    "free",
                    "2030-10-14T10:00:00Z",
                    "2030-10-14T11:00:00Z",
                    uid="f",
                    transparency="transparent",
                ),
                _window_event("later", "2030-10-14T11:00:00Z", "2030-10-14T12:00:00Z"),
                _window_event(
                    "declined",
                    "2030-10-14T10:00:00Z",
                    "2030-10-14T11:00:00Z",
                    attendees=[{"email": "second@example.com", "response_status": "declined"}],
                ),
            ],
        },
        "third": {
            "account_email": "third@example.com",
            "calendars": [{"id": "primary", "name": "Personal"}, {"id": "work", "name": "Work"}],
            "unreadable_calendars": [{"id": "work", "name": "Work"}],
            "window_events": [],
        },
    }

    async def snapshot(schedule, **kwargs):
        assert kwargs["include_window_events"] is True
        if schedule == "fourth":
            raise GoogleConnectionError("Provider unavailable", status_code=503)
        return reads[schedule]

    monkeypatch.setattr(board_module, "account_schedule", lambda account_id, _owner: account_id)
    monkeypatch.setattr(board_module, "invitation_snapshot", snapshot)
    connections = _CoverageConnections()
    connections.accounts[3]["connected"] = True
    result = await CalendarAccountBoardService(connections).invitation_coverage(
        user_id="owner", focus=_INVITE, invited_account_id="default", time_zone="UTC"
    )
    by_id = {item["account_id"]: item for item in result["accounts"]}
    assert set(by_id) == {"second", "third", "fourth"}  # the invited account is checked elsewhere
    assert [
        (c["id"], c["account_id"], c["account_email"]) for c in by_id["second"]["conflicts"]
    ] == [("clash", "second", "second@example.com")]
    assert by_id["second"]["status"] == "checked"
    assert by_id["third"]["status"] == "incomplete"
    assert [c["id"] for c in by_id["third"]["unchecked_calendars"]] == ["work"]
    assert by_id["fourth"]["status"] == "unavailable" and by_id["fourth"]["conflicts"] == []


@pytest.mark.asyncio
async def test_invitation_coverage_refuses_more_accounts_than_the_runtime_admits(monkeypatch):
    monkeypatch.setattr(board_module, "account_schedule", lambda *_: pytest.fail("read"))
    with pytest.raises(GoogleConnectionError) as refused:
        await CalendarAccountBoardService(_Connections(3, limit=2)).invitation_coverage(
            user_id="owner", focus=_INVITE, invited_account_id="default", time_zone="UTC"
        )
    assert refused.value.status_code == 409


class _BusySchedule:
    def __init__(self, busy, *, fail=False):
        self.busy, self.fail = busy, fail
        self.calendar = type("Calendar", (), {"_check_read_binding": staticmethod(_noop)})()

    async def _read_binding(self, user_id):
        return ("owner", "binding")

    async def _included_calendars(self, user_id, *, binding):
        return [{"id": "primary", "primary": True}]

    def _availability_selection(self, calendars):
        return calendars, calendars

    async def _busy_intervals(self, *, user_id, start, end, calendar_ids, binding):
        if self.fail:
            raise GoogleConnectionError("Provider unavailable", status_code=503)
        return [(max(a, start), min(b, end)) for a, b in self.busy if a < end and b > start]


async def _noop(*_):
    return None


def _utc(hour, day=14):
    from datetime import UTC, datetime

    return datetime(2030, 10, day, hour, tzinfo=UTC)


@pytest.mark.asyncio
async def test_shared_openings_fit_the_full_meeting_on_every_account(monkeypatch):
    schedules = {
        "default": _BusySchedule([(_utc(9), _utc(14))]),
        "second": _BusySchedule([(_utc(13), _utc(15))]),
    }
    monkeypatch.setattr(
        board_module, "account_schedule", lambda account_id, _owner: schedules[account_id]
    )
    monkeypatch.setattr(
        board_module,
        "datetime",
        type("D", (board_module.datetime,), {"now": classmethod(lambda cls, tz=None: _utc(8, 1))}),
    )
    focus = {**_INVITE, "end": {"dateTime": "2030-10-14T11:00:00Z"}}
    openings = await CalendarAccountBoardService(_Connections(2)).shared_openings(
        user_id="owner", focus=focus, time_zone="UTC", limit=1
    )
    assert [(o["start_at"], o["end_at"]) for o in openings] == [
        ("2030-10-14T15:00:00Z", "2030-10-14T16:00:00Z")
    ]
    # An unreadable or disconnected account means no opening is claimed.
    schedules["second"].fail = True
    assert (
        await CalendarAccountBoardService(_Connections(2)).shared_openings(
            user_id="owner", focus=focus, time_zone="UTC"
        )
        == []
    )
    assert (
        await CalendarAccountBoardService(_CoverageConnections()).shared_openings(
            user_id="owner", focus=focus, time_zone="UTC"
        )
        == []
    )


def _clock(monkeypatch, hour, minute=0, day=1):
    """Pin 'now' inside the board service, so past time is a fact of the test."""
    from datetime import UTC, datetime

    moment = datetime(2030, 10, day, hour, minute, tzinfo=UTC)
    monkeypatch.setattr(
        board_module,
        "datetime",
        type("D", (board_module.datetime,), {"now": classmethod(lambda cls, tz=None: moment)}),
    )


def _instant(value):
    from datetime import datetime

    return datetime.fromisoformat(value.replace("Z", "+00:00"))


@pytest.mark.asyncio
async def test_day_openings_are_offered_even_when_the_original_request_is_free(monkeypatch):
    """The reported bug: a free original gave 'No openings'. A chosen day is answered on its own."""
    schedules = {
        "default": _BusySchedule([(_utc(9), _utc(10))]),
        "second": _BusySchedule([(_utc(12), _utc(13, 30))]),
    }
    monkeypatch.setattr(
        board_module, "account_schedule", lambda account_id, _owner: schedules[account_id]
    )
    _clock(monkeypatch, 8)
    # 14 Oct 10:00-11:00 is free on both accounts, so the original shows no conflict at all.
    day = await CalendarAccountBoardService(_Connections(2)).day_openings(
        user_id="owner", focus=_INVITE, time_zone="UTC", date="2030-10-14"
    )
    starts = [item["start_at"] for item in day["openings"]]
    assert day["complete"] is True and day["date"] == "2030-10-14"
    # The original 10-11 slot is never offered back, and the first opening follows it.
    assert "2030-10-14T10:00:00Z" not in starts
    assert starts[0] == "2030-10-14T11:00:00Z"
    # Busy time on either account is skipped.
    assert all(
        not (_utc(9) <= _instant(s) < _utc(10) or _utc(12) <= _instant(s) < _utc(13, 30))
        for s in starts
    )
    # Every offered slot is the invitation's full length, inside the 09:00-17:00 day.
    assert all(
        (_instant(o["end_at"]) - _instant(o["start_at"])).total_seconds() == 3600
        for o in day["openings"]
    )
    assert _instant(day["openings"][-1]["end_at"]) <= _utc(17)


@pytest.mark.asyncio
async def test_day_openings_never_offer_past_time(monkeypatch):
    schedules = {"default": _BusySchedule([])}
    monkeypatch.setattr(
        board_module, "account_schedule", lambda account_id, _owner: schedules[account_id]
    )
    # 12:07 on the day itself: the next whole quarter hour is the earliest anything can start.
    _clock(monkeypatch, 12, 7, day=14)
    day = await CalendarAccountBoardService(_Connections(1)).day_openings(
        user_id="owner", focus=_INVITE, time_zone="UTC", date="2030-10-14"
    )
    assert day["complete"] is True
    assert day["openings"][0]["start_at"] == "2030-10-14T12:15:00Z"
    # After the working day has ended nothing is left, which is known, not unread.
    _clock(monkeypatch, 17, 30, day=14)
    over = await CalendarAccountBoardService(_Connections(1)).day_openings(
        user_id="owner", focus=_INVITE, time_zone="UTC", date="2030-10-14"
    )
    assert over["openings"] == [] and over["complete"] is True


@pytest.mark.asyncio
async def test_day_openings_say_not_checked_instead_of_none_when_coverage_is_incomplete(
    monkeypatch,
):
    schedules = {"default": _BusySchedule([]), "second": _BusySchedule([], fail=True)}
    monkeypatch.setattr(
        board_module, "account_schedule", lambda account_id, _owner: schedules[account_id]
    )
    _clock(monkeypatch, 8)
    unread = await CalendarAccountBoardService(_Connections(2)).day_openings(
        user_id="owner", focus=_INVITE, time_zone="UTC", date="2030-10-14"
    )
    assert unread["openings"] == [] and unread["complete"] is False
    # A disconnected account is also unknown, never free.
    disconnected = await CalendarAccountBoardService(_CoverageConnections()).day_openings(
        user_id="owner", focus=_INVITE, time_zone="UTC", date="2030-10-14"
    )
    assert disconnected["openings"] == [] and disconnected["complete"] is False
    # A genuinely full day is complete with none.
    schedules["second"] = _BusySchedule([(_utc(9), _utc(17))])
    full = await CalendarAccountBoardService(_Connections(2)).day_openings(
        user_id="owner", focus=_INVITE, time_zone="UTC", date="2030-10-14"
    )
    assert full["openings"] == [] and full["complete"] is True


@pytest.mark.asyncio
async def test_day_openings_reject_a_bad_date_as_a_caller_mistake(monkeypatch):
    _clock(monkeypatch, 8)
    with pytest.raises(GoogleConnectionError) as refused:
        await CalendarAccountBoardService(_Connections(1)).day_openings(
            user_id="owner", focus=_INVITE, time_zone="UTC", date="2030-13-45"
        )
    assert refused.value.status_code == 422
