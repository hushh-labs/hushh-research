"""Colleagues' free/busy for Propose a new time: the right connected account asks, and suggestions fit everyone.

A personal address invited to a work meeting cannot see its colleagues' calendars, while the owner's
own connected work account can. These tests pin who asks, whom they may ask about, what the screen is
told when nobody can, and that a suggested time is free for every colleague who can be read.
"""

from __future__ import annotations

from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.services import calendar_account_board_service as board_module
from hushh_mcp.services.calendar_account_board_service import (
    CalendarAccountBoardService,
    workspace_domain,
)
from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService
from hushh_mcp.services.google_connection_service import GoogleConnectionError
from tests.services.test_calendar_account_board_service import _INVITE
from tests.services.test_calendar_day_openings import _AccountSchedule, _at, _clock, _schedules

PERSONAL = "sharuk@gmail.com"
WORK = "sharuk@hushh.ai"
DAY = "2030-10-14"
VIEW = {
    "complete": True,
    "accounts": [],
    "busy": [],
    "window": {"start_at": f"{DAY}T00:00:00Z", "end_at": "2030-10-15T00:00:00Z"},
    "original": {"start_at": f"{DAY}T10:00:00Z", "end_at": f"{DAY}T10:30:00Z"},
}
HIDDEN = {"status": "unknown", "reason": "not_shared", "busy": []}


def _known(*spans: tuple[int, int]):
    return {
        "status": "known",
        "reason": None,
        "busy": [
            (
                datetime(2030, 10, 14, left, tzinfo=UTC),
                datetime(2030, 10, 14, right, tzinfo=UTC),
            )
            for left, right in spans
        ],
    }


class _Connections:
    """The owner's connected Google accounts as the board lists them, invited account first."""

    def __init__(
        self, *accounts: tuple[str, str, bool], limit: int | None = None, unlisted: bool = False
    ):
        self.account_id = accounts[0][0]
        self.limit = limit
        self.unlisted = unlisted
        self.accounts = [
            {
                "account_id": account_id,
                "google_email": email,
                "status": "connected" if connected else "needs_reauth",
                "connected": connected,
            }
            for account_id, email, connected in accounts
        ]

    async def calendar_accounts_status(self, *, user_id, include_pictures=True):
        if self.unlisted:
            raise GoogleConnectionError("down", status_code=503)
        status: dict = {"accounts": [dict(item) for item in self.accounts]}
        if self.limit is not None:
            status["account_limit"] = self.limit
        return status


def _attendee(email, name=None, status="accepted", **over):
    return {
        "email": email,
        **({"displayName": name} if name else {}),
        "responseStatus": status,
        **over,
    }


def _event(attendees, organizer="jhumma@hushh.ai"):
    return {
        "id": "invite",
        "etag": '"v1"',
        "summary": "Hussh Growth Sync",
        "start": {"dateTime": f"{DAY}T10:00:00Z"},
        "end": {"dateTime": f"{DAY}T10:30:00Z"},
        "organizer": {"email": organizer},
        "attendees": attendees,
    }


class _Asked:
    """Which credential asked Google about whom, in order."""

    def __init__(self):
        self.calls: list[tuple[str, list[str]]] = []


def _world(monkeypatch, event, connections, *, invited, work=None, fail_work=False):
    """A schedule on the invited account and one fake schedule per other connected account."""
    asked = _Asked()

    async def invited_freebusy(**kwargs):
        asked.calls.append(("invited", list(kwargs["emails"])))
        return {email: invited.get(email, HIDDEN) for email in kwargs["emails"]}

    service = CalendarScheduleService.__new__(CalendarScheduleService)
    service.calendar = SimpleNamespace(
        connections=connections,
        attendee_freebusy=invited_freebusy,
        _check_read_binding=AsyncMock(),
    )

    async def read_binding(user_id):
        return ("binding",)

    async def read_event(user_id, event_id, calendar_id, binding, response_status):
        return event, {}, connections.accounts[0]["google_email"]

    async def focus(**_):
        return {"id": "invite"}

    service._read_binding = read_binding  # type: ignore[method-assign]
    service._event = read_event  # type: ignore[method-assign]
    service._invitation_focus = focus  # type: ignore[method-assign]

    def account_schedule(account_id, _owner):
        async def attendee_freebusy(**kwargs):
            asked.calls.append((account_id, list(kwargs["emails"])))
            if fail_work:
                raise GoogleConnectionError("down", status_code=503)
            return {email: (work or {}).get(email, HIDDEN) for email in kwargs["emails"]}

        async def binding(user_id):
            return (account_id,)

        return SimpleNamespace(
            _read_binding=binding,
            calendar=SimpleNamespace(
                attendee_freebusy=attendee_freebusy, _check_read_binding=AsyncMock()
            ),
        )

    monkeypatch.setattr(board_module, "account_schedule", account_schedule)

    async def day_view(self, **_):
        return VIEW

    monkeypatch.setattr(CalendarAccountBoardService, "day_view", day_view)
    return service, asked


async def _view(service):
    return await service.invitation_day_view(
        user_id="owner", event_id="invite", calendar_id="primary", time_zone="UTC", date=DAY
    )


TEAM = [
    _attendee("ankit@hushh.ai", "Ankit"),
    _attendee("divya@hushh.ai", "Divya", status="needsAction"),
    _attendee("outside@partner.example", "Outside Guest", status="needsAction"),
]


def test_only_a_work_address_names_an_organisation():
    assert workspace_domain("Ankit@Hushh.AI") == "hushh.ai"
    assert workspace_domain("someone@gmail.com") is None
    assert workspace_domain("someone@googlemail.com") is None
    assert workspace_domain("not-an-address") is None
    assert workspace_domain("@hushh.ai") is None
    assert workspace_domain(None) is None


async def test_a_connected_work_account_shows_the_colleagues_a_personal_invite_cannot_see(
    monkeypatch,
):
    connections = _Connections(("default", PERSONAL, True), ("work", WORK, True))
    event = _event([*TEAM, _attendee(WORK, "Sharuk (work)", status="needsAction")])
    service, asked = _world(
        monkeypatch,
        event,
        connections,
        invited={"outside@partner.example": _known((13, 14))},
        work={
            "jhumma@hushh.ai": _known((11, 12)),
            "ankit@hushh.ai": _known(),
            "divya@hushh.ai": _known((15, 16)),
        },
    )
    view = await _view(service)
    # The invited (personal) account asks first and asks about everyone the owner is not.
    # The owner's own work address is "You", never a colleague column, and is asked about by nobody.
    assert asked.calls[0] == (
        "invited",
        ["jhumma@hushh.ai", "ankit@hushh.ai", "divya@hushh.ai", "outside@partner.example"],
    )
    # The work account is asked only about colleagues on its own domain that stayed hidden.
    assert asked.calls[1:] == [("work", ["jhumma@hushh.ai", "ankit@hushh.ai", "divya@hushh.ai"])]
    people = {person["label"]: person for person in view["people"]}
    assert set(people) == {"jhumma@hushh.ai", "Ankit", "Divya", "Outside Guest"}
    assert [people[name]["status"] for name in ("jhumma@hushh.ai", "Ankit", "Divya")] == [
        "known"
    ] * 3
    assert people["jhumma@hushh.ai"]["organizer"] is True
    assert people["jhumma@hushh.ai"]["busy"] == [
        {"start_at": f"{DAY}T11:00:00Z", "end_at": f"{DAY}T12:00:00Z"}
    ]
    assert people["Divya"]["busy"] == [
        {"start_at": f"{DAY}T15:00:00Z", "end_at": f"{DAY}T16:00:00Z"}
    ]
    # What the personal account could see of an outside guest is kept as it was.
    assert people["Outside Guest"]["status"] == "known"
    # Nothing but names and times, and nobody to sign in as: the work account is already connected.
    assert set(people["Ankit"]) == {"key", "label", "organizer", "status", "reason", "busy"}
    assert view["workspace_domain"] is None


async def test_busy_time_is_named_as_the_owners_own_account_sees_it(monkeypatch):
    connections = _Connections(("default", PERSONAL, True), ("work", WORK, True))
    service, _ = _world(
        monkeypatch,
        _event(TEAM),
        connections,
        invited={"outside@partner.example": _known((13, 14))},
        work={"jhumma@hushh.ai": _known((7, 9), (11, 12)), "ankit@hushh.ai": _known((8, 9))},
    )

    def meeting(title, left, right, **over):
        return {
            "title": title,
            "start": {"dateTime": f"{DAY}T{left:02d}:00:00Z"},
            "end": {"dateTime": f"{DAY}T{right:02d}:00:00Z"},
            "status": "confirmed",
            **over,
        }

    calendars = {
        ("work", "jhumma@hushh.ai"): [
            meeting("Investor call", 7, 9),
            # Google sends no name for a meeting this account may not see.
            meeting("Untitled event", 11, 12, location="Room 9"),
            meeting("Declined", 7, 8, self_response_status="declined"),
            meeting("Office", 7, 9, transparency="transparent"),
            meeting("Not busy then", 15, 16),
        ],
    }
    listed = []

    def lists(account_id):
        async def list_events(**kwargs):
            listed.append((account_id, kwargs["calendar_id"]))
            events = calendars.get((account_id, kwargs["calendar_id"]))
            if events is None:
                raise GoogleConnectionError("not shared", status_code=404)
            return {"events": events, "time_zone": "UTC"}

        return list_events

    service.calendar.list_events = lists("default")
    plain = board_module.account_schedule

    def account_schedule(account_id, owner):
        schedule = plain(account_id, owner)
        schedule.calendar.list_events = lists(account_id)
        return schedule

    monkeypatch.setattr(board_module, "account_schedule", account_schedule)
    people = {person["label"]: person for person in (await _view(service))["people"]}
    # Each colleague is read through the owner's account in their organisation, anyone else through the invited one.
    assert sorted(listed) == [
        ("default", "outside@partner.example"),
        ("work", "ankit@hushh.ai"),
        ("work", "jhumma@hushh.ai"),
    ]
    assert people["jhumma@hushh.ai"]["events"] == [
        {
            "title": "Investor call",
            "start_at": f"{DAY}T07:00:00Z",
            "end_at": f"{DAY}T09:00:00Z",
        },
        {"title": "Busy", "start_at": f"{DAY}T11:00:00Z", "end_at": f"{DAY}T12:00:00Z"},
    ]
    # A calendar that cannot be listed keeps its busy time, only unnamed.
    assert people["Ankit"]["status"] == "known" and len(people["Ankit"]["busy"]) == 1
    assert "events" not in people["Ankit"] and "events" not in people["Outside Guest"]


async def test_colleagues_stay_unknown_and_the_screen_is_told_which_account_to_sign_in_with(
    monkeypatch,
):
    connections = _Connections(("default", PERSONAL, True))
    event = _event([_attendee("ankit@hushh.ai"), _attendee("divya@hushh.ai")])
    service, asked = _world(monkeypatch, event, connections, invited={})
    view = await _view(service)
    # Only the invited account exists, so only it asked; nobody is guessed free.
    assert [name for name, _ in asked.calls] == ["invited"]
    assert [(p["status"], p["reason"], p["busy"]) for p in view["people"]] == [
        ("unknown", "not_shared", [])
    ] * 3
    assert view["workspace_domain"] == "hushh.ai"


async def test_there_is_nothing_to_sign_in_with_when_it_could_not_help(monkeypatch):
    event = _event([_attendee("ankit@hushh.ai"), _attendee("divya@hushh.ai")])

    # At the three-account cap another account cannot be added.
    full = _Connections(
        ("default", PERSONAL, True),
        ("two", "a@gmail.com", True),
        ("three", "b@gmail.com", True),
    )
    service, _ = _world(monkeypatch, event, full, invited={})
    assert (await _view(service))["workspace_domain"] is None

    # The work account is connected but still cannot see them: signing in would change nothing.
    service, _ = _world(
        monkeypatch,
        event,
        _Connections(("default", PERSONAL, True), ("work", WORK, True)),
        invited={},
        work={},
    )
    assert (await _view(service))["workspace_domain"] is None

    # One outside guest among mostly visible people never prompts a sign-in.
    service, _ = _world(
        monkeypatch,
        _event([_attendee("ankit@hushh.ai"), _attendee("a@x.example"), _attendee("b@y.example")]),
        _Connections(("default", PERSONAL, True)),
        invited={"ankit@hushh.ai": _known(), "jhumma@hushh.ai": _known()},
    )
    assert (await _view(service))["workspace_domain"] is None

    # An account list that cannot be read says nothing about accounts at all.
    service, asked = _world(
        monkeypatch, event, _Connections(("default", PERSONAL, True), unlisted=True), invited={}
    )
    view = await _view(service)
    assert view["workspace_domain"] is None
    assert [name for name, _ in asked.calls] == ["invited"]
    assert all(person["status"] == "unknown" for person in view["people"])


async def test_an_account_that_cannot_answer_never_fails_the_day_or_makes_anyone_free(monkeypatch):
    connections = _Connections(("default", PERSONAL, True), ("work", WORK, True))
    event = _event([_attendee("ankit@hushh.ai")])
    service, asked = _world(monkeypatch, event, connections, invited={}, fail_work=True)
    view = await _view(service)
    assert ("work", ["jhumma@hushh.ai", "ankit@hushh.ai"]) in asked.calls
    assert [(p["status"], p["reason"]) for p in view["people"]] == [("unknown", "not_shared")] * 2
    assert view["you"]["busy"] == VIEW["busy"]

    # A work account that needs signing in again is not asked at all: it cannot answer.
    stale = _Connections(("default", PERSONAL, True), ("work", WORK, False))
    service, asked = _world(monkeypatch, event, stale, invited={})
    await _view(service)
    assert [name for name, _ in asked.calls] == ["invited"]


async def test_a_personal_account_is_never_used_to_ask_about_other_people(monkeypatch):
    # Two personal accounts say nothing about anyone's organisation, so neither asks for the other.
    connections = _Connections(("default", PERSONAL, True), ("two", "second@gmail.com", True))
    service, asked = _world(
        monkeypatch, _event([_attendee("friend@gmail.com")]), connections, invited={}
    )
    await _view(service)
    assert [name for name, _ in asked.calls] == ["invited"]


async def test_people_the_invited_account_already_sees_are_not_asked_again(monkeypatch):
    connections = _Connections(("default", PERSONAL, True), ("work", WORK, True))
    event = _event([_attendee("ankit@hushh.ai"), _attendee("divya@hushh.ai")])
    service, asked = _world(
        monkeypatch,
        event,
        connections,
        invited={"jhumma@hushh.ai": _known((9, 10)), "ankit@hushh.ai": _known()},
        work={"divya@hushh.ai": _known((14, 15))},
    )
    view = await _view(service)
    assert asked.calls[1:] == [("work", ["divya@hushh.ai"])]
    assert all(person["status"] == "known" for person in view["people"])


async def test_the_work_account_may_ask_only_about_its_own_domain(monkeypatch):
    connections = _Connections(("default", PERSONAL, True), ("work", WORK, True))
    event = _event([_attendee("ankit@hushh.ai"), _attendee("lawyer@firm.example")])
    service, asked = _world(monkeypatch, event, connections, invited={})
    await _view(service)
    (_, emails) = asked.calls[1]
    assert asked.calls[1][0] == "work"
    assert "lawyer@firm.example" not in emails and "ankit@hushh.ai" in emails


# --- Suggested times: free for the owner and for every colleague who can be read -------------------


def _openings_at(day):
    return [item["start_at"] for item in day["openings"]]


async def test_a_suggestion_is_never_inside_a_colleagues_busy_time(monkeypatch):
    # The owner is free all day; a colleague is busy 11:00-12:30. The original request is 10:00-11:00.
    _schedules(monkeypatch, default=_AccountSchedule([]))
    _clock(monkeypatch, 8)
    connections = _Connections(("default", WORK, True))
    alone = await CalendarAccountBoardService(connections).day_openings(
        user_id="owner", focus=_INVITE, time_zone="UTC", date=DAY
    )
    group = await CalendarAccountBoardService(connections).day_openings(
        user_id="owner",
        focus=_INVITE,
        time_zone="UTC",
        date=DAY,
        people_busy=[(_at(11), _at(12, 30))],
    )
    assert "2030-10-14T11:00:00Z" in _openings_at(alone)
    assert "2030-10-14T11:00:00Z" not in _openings_at(group)
    # Every offered hour clears the colleague's busy time, and each is still the full length.
    for item in group["openings"]:
        start = datetime.fromisoformat(item["start_at"].replace("Z", "+00:00"))
        end = datetime.fromisoformat(item["end_at"].replace("Z", "+00:00"))
        assert not (start < _at(12, 30) and end > _at(11))
        assert (end - start).total_seconds() == 3600
    assert group["complete"] is True


async def _decide(service, monkeypatch):
    """Run the invitation's availability check for a chosen day against a stubbed owner side."""
    captured: dict = {}

    async def invitations(**_):
        return {
            "events": [{"id": "invite", "calendar_id": "primary", "conflicts": []}],
            "account_email": PERSONAL,
            "calendars": [],
            "unreadable_calendars": [],
        }

    async def focus(**_):
        return {**_INVITE, "calendar_id": "primary"}

    async def coverage(self, **_):
        return {"accounts": []}

    async def openings(self, **kwargs):
        captured.update(kwargs)
        return {"date": DAY, "openings": [], "complete": True, "limited": False, "accounts": []}

    service.invitations = invitations  # type: ignore[method-assign]
    service._invitation_focus = focus  # type: ignore[method-assign]
    monkeypatch.setattr(CalendarAccountBoardService, "invitation_coverage", coverage)
    monkeypatch.setattr(CalendarAccountBoardService, "day_openings", openings)
    result = await service._invitation_availability(
        user_id="owner",
        event=_event([_attendee("ankit@hushh.ai"), _attendee("divya@hushh.ai")]) | {"id": "invite"},
        calendar_id="primary",
        time_zone="UTC",
        binding=("binding",),
        suggest=True,
        opening_date=DAY,
    )
    return captured, result


async def test_the_chosen_days_openings_are_asked_for_with_every_readable_colleagues_busy_time(
    monkeypatch,
):
    connections = _Connections(("default", PERSONAL, True), ("work", WORK, True))
    service, asked = _world(
        monkeypatch,
        _event([]),
        connections,
        invited={},
        work={
            "jhumma@hushh.ai": _known((11, 12)),
            "ankit@hushh.ai": _known((15, 16)),
            # Divya cannot be read: unknown adds nothing, and is never taken as free or as busy.
        },
    )
    captured, result = await _decide(service, monkeypatch)
    busy = sorted((left.hour, right.hour) for left, right in captured["people_busy"])
    assert busy == [(11, 12), (15, 16)]
    # The colleagues were asked about through the work account, for the whole local day.
    assert any(name == "work" for name, _ in asked.calls)
    assert result["availability"]["openings_date"] == DAY


async def test_openings_are_still_offered_for_the_owner_when_colleagues_cannot_be_read(
    monkeypatch,
):
    connections = _Connections(("default", PERSONAL, True))
    service, _ = _world(monkeypatch, _event([]), connections, invited={})

    async def down(**_):
        raise GoogleConnectionError("down", status_code=503)

    service.calendar.attendee_freebusy = down
    captured, result = await _decide(service, monkeypatch)
    assert captured["people_busy"] == []
    assert result["availability"]["openings_complete"] is True


async def test_a_bad_date_is_still_the_callers_mistake(monkeypatch):
    connections = _Connections(("default", PERSONAL, True))
    service, _ = _world(monkeypatch, _event([]), connections, invited={})
    with pytest.raises(GoogleConnectionError) as refused:
        await service._people_busy(
            user_id="owner",
            event=_event([]),
            owner_email=PERSONAL,
            binding=("binding",),
            date="2030-13-45",
            time_zone="UTC",
        )
    assert refused.value.status_code == 422
