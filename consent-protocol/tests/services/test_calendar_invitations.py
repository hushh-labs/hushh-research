"""Real invitation service contracts with synthetic Google/DB/Mail boundaries."""

from __future__ import annotations

import asyncio
import copy
from types import SimpleNamespace

import pytest

from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService
from hushh_mcp.services.google_calendar_service import GoogleCalendarService
from hushh_mcp.services.google_connection_service import GoogleConnectionError
from tests.services.test_calendar_attendance_service import _confirm, _service


def event(identifier="invite", response="needsAction", **changes):
    return {
        "id": identifier,
        "etag": '"v1"',
        "title": identifier,
        "status": "confirmed",
        "ical_uid": identifier,
        "organizer": {"email": "organizer@example.com"},
        "start": {"dateTime": "2030-10-14T10:00:00Z"},
        "end": {"dateTime": "2030-10-14T10:45:00Z"},
        "attendees": [{"email": "owner@example.com", "response_status": response, "self": True}],
        **changes,
    }


class Reader:
    def __init__(self):
        self.db = object()
        self.binding = ("owner", "calendar", "google", "connected", "revision", "grant")

        async def status(**_):
            return {"google_email": "owner@example.com"}

        async def binding(**_):
            return self.binding

        self.connections = SimpleNamespace(status=status, read_grant_binding=binding)
        self.calls = []
        self.pages = {
            ("primary", None): {
                "events": [
                    event(),
                    event("responded", "declined"),
                    event("organized", organizer={"email": "OWNER@example.com", "self": True}),
                    event("cancelled", status="cancelled"),
                ],
                "next_page_token": "page2",
            },
            ("primary", "page2"): {
                "events": [
                    event(
                        "recurring_20301014",
                        recurring_event_id="series",
                        original_start_time={"dateTime": "2030-10-14T10:00:00Z"},
                    )
                ]
            },
            ("work", None): {
                "events": [
                    event("copy", ical_uid="invite"),
                    event(
                        "shared-foreign", attendees=[{"email": "someone@example.com", "self": True}]
                    ),
                    event("conflict", attendees=[]),
                    event("transparent", attendees=[], transparency="transparent"),
                ]
            },
        }

    async def _check_read_binding(self, user_id, expected):
        assert user_id == "owner"
        if expected != self.binding:
            raise GoogleConnectionError("Connection changed", status_code=409)

    async def list_calendars(self, **kwargs):
        return {
            "calendars": [
                {
                    "id": "owner@example.com",
                    "primary": True,
                    "access_role": "owner",
                    "name": "Personal",
                },
                {"id": "work", "access_role": "reader", "name": "Work"},
            ]
        }

    async def list_events(self, **kwargs):
        self.calls.append(kwargs)
        return copy.deepcopy(self.pages[(kwargs["calendar_id"], kwargs.get("page_token"))])


def test_upcoming_received_invites_expand_pages_keep_instances_and_exclude_organized_and_foreign():
    calendar = Reader()
    result = asyncio.run(
        CalendarScheduleService(calendar=calendar).invitations(
            user_id="owner", start_at="2030-10-14T00:00:00Z", end_at="2030-10-15T00:00:00Z"
        )
    )
    assert {e["id"] for e in result["events"]} == {"invite", "responded", "recurring_20301014"}
    assert result["pending_count"] == 2
    assert all(call["include_hidden_invitations"] for call in calendar.calls)
    invitation = next(e for e in result["events"] if e["id"] == "invite")
    assert invitation["calendar_id"] == "primary"
    assert {c["id"] for c in invitation["conflicts"]} == {
        "organized",
        "recurring_20301014",
        "shared-foreign",
        "conflict",
    }
    assert result["complete"] is True


def test_repeated_provider_page_is_not_reported_as_complete():
    calendar = Reader()
    calendar.pages[("primary", "page2")]["next_page_token"] = "page2"
    with pytest.raises(GoogleConnectionError, match="fully check"):
        asyncio.run(
            CalendarScheduleService(calendar=calendar).invitations(
                user_id="owner", start_at="2030-10-14T00:00:00Z", end_at="2030-10-15T00:00:00Z"
            )
        )


def test_binding_change_during_inventory_closes_read():
    calendar = Reader()
    original = calendar.list_events

    async def changed(**kwargs):
        calendar.binding = (*calendar.binding[:-1], "changed")
        return await original(**kwargs)

    calendar.list_events = changed
    with pytest.raises(GoogleConnectionError, match="Connection changed"):
        asyncio.run(
            CalendarScheduleService(calendar=calendar).invitations(
                user_id="owner", start_at="2030-10-14T00:00:00Z", end_at="2030-10-15T00:00:00Z"
            )
        )


def _availability(conflicts=(), unchecked=()):
    async def stub(**_):
        return {
            "conflicts": copy.deepcopy(list(conflicts)),
            "unchecked": list(unchecked),
            "availability": None,
        }

    return stub


@pytest.mark.parametrize("calendar_id", ["primary", "work/id"])
@pytest.mark.parametrize("response", ["accepted", "declined", "tentative"])
def test_rsvp_updates_only_connected_owners_attendee_on_selected_calendar(
    monkeypatch, calendar_id, response
):
    service, calendar, db, mail = _service(monkeypatch)
    calendar.event["attendees"][1]["self"] = calendar_id == "primary"
    calendar.event["attendees"][1]["responseStatus"] = "needsAction"

    async def inventory(*args, **kwargs):
        return [{"id": calendar_id, "access_role": "owner"}]

    service._included_calendars = inventory
    service._invitation_availability = _availability()
    calendar._reject_new_conflicts = GoogleCalendarService._reject_new_conflicts
    original = calendar._request

    async def provider(**kwargs):
        result = await original(**kwargs)
        if kwargs["method"] == "PATCH":
            calendar.event["attendees"][1]["responseStatus"] = kwargs["payload"]["attendees"][0][
                "responseStatus"
            ]
            result = copy.deepcopy(calendar.event)
        return result

    calendar._request = provider
    before = copy.deepcopy(calendar.event)
    review = asyncio.run(
        service.review(
            user_id="owner", event_id="event/id", calendar_id=calendar_id, response_status=response
        )
    )
    assert not [r for r in calendar.requests if r["method"] == "PATCH"]
    result = _confirm(service, review)
    assert result["calendar"] == response and result["email"] == "not_sent"
    assert _confirm(service, review) == result
    patches = [r for r in calendar.requests if r["method"] == "PATCH"]
    assert len(patches) == 1
    assert patches[0]["payload"] == {
        "attendeesOmitted": True,
        "attendees": [{"email": "owner@example.com", "responseStatus": response}],
    }
    assert patches[0]["path"] == f"/calendars/{calendar_id.replace('/', '%2F')}/events/event%2Fid"
    assert patches[0]["headers"] == {"If-Match": before["etag"]}
    assert calendar.event["attendees"][0] == before["attendees"][0]
    assert calendar.event["attendees"][2] == before["attendees"][2]
    assert calendar.event["start"] == before["start"]
    assert not mail.sends


def test_accept_rechecks_conflicts_and_never_replaces_overlapping_meeting(monkeypatch):
    service, calendar, _, mail = _service(monkeypatch)
    calendar._reject_new_conflicts = GoogleCalendarService._reject_new_conflicts
    conflicts = [
        {
            "id": "existing",
            "calendar_id": "work",
            "title": "Existing meeting",
            "start": {"dateTime": "2030-10-14T10:00:00Z"},
            "end": {"dateTime": "2030-10-14T11:00:00Z"},
        }
    ]

    async def overlaps(**_):
        return {"conflicts": copy.deepcopy(conflicts), "unchecked": [], "availability": None}

    service._invitation_availability = overlaps
    review = asyncio.run(
        service.review(user_id="owner", event_id="event/id", response_status="accepted")
    )
    assert review["conflicts"] == conflicts
    conflicts.append({**conflicts[0], "id": "new"})
    result = _confirm(service, review)
    assert result["calendar"] == "failed"
    assert not [r for r in calendar.requests if r["method"] != "GET"]
    assert not mail.sends


@pytest.mark.parametrize("change", ["recurrence", "organizer", "foreign", "omitted"])
def test_attendance_rejects_series_masters_organizer_and_shared_calendar_self(monkeypatch, change):
    service, calendar, _, _ = _service(monkeypatch)
    if change == "recurrence":
        calendar.event["recurrence"] = ["RRULE:FREQ=WEEKLY"]
    if change == "organizer":
        calendar.event["organizer"]["email"] = "owner@example.com"
    if change == "foreign":
        calendar.event["attendees"][1]["email"] = "other-owner@example.com"
    if change == "omitted":
        calendar.event["attendeesOmitted"] = True
    with pytest.raises(GoogleConnectionError):
        asyncio.run(service.review(user_id="owner", event_id="event/id"))
    assert not [r for r in calendar.requests if r["method"] == "PATCH"]


def test_copy_identity_normalizes_recurring_instants_and_single_event_uids():
    from hushh_mcp.services.calendar_invitations import occurrence_key

    original = event(
        "instance", ical_uid="series", original_start_time={"dateTime": "2030-10-14T10:00:00Z"}
    )
    copy_event = {
        **original,
        "id": "another-copy",
        "original_start_time": {"dateTime": "2030-10-14T15:30:00+05:30"},
    }
    assert occurrence_key(original) == occurrence_key(copy_event)
    assert occurrence_key(event()) == occurrence_key(
        event(start={"dateTime": "2030-10-14T15:30:00+05:30"})
    )


def test_all_day_conflicts_use_source_calendar_zone():
    from hushh_mcp.services.calendar_invitations import conflicts_for

    invitation = event(
        start={"dateTime": "2030-10-16T00:00:00Z"}, end={"dateTime": "2030-10-16T01:00:00Z"}
    )
    tokyo = event(
        "tokyo",
        attendees=[],
        source_time_zone="Asia/Tokyo",
        start={"date": "2030-10-16"},
        end={"date": "2030-10-17"},
    )
    assert [
        e["id"]
        for e in conflicts_for(invitation, [tokyo], "owner@example.com", "America/Los_Angeles")
    ] == ["tokyo"]


def test_explicit_selected_copy_survives_deduplication_without_promoting_calendar_access():
    result = asyncio.run(
        CalendarScheduleService(calendar=Reader()).invitations(
            user_id="owner",
            start_at="2030-10-14T00:00:00Z",
            end_at="2030-10-15T00:00:00Z",
            selected_calendar_id="work",
            selected_event_id="copy",
        )
    )
    selected = next(e for e in result["events"] if e["ical_uid"] == "invite")
    assert (selected["calendar_id"], selected["id"]) == ("work", "copy")
    assert selected["can_respond"] is False
    assert result["pending_count"] == 2


def _second_account(monkeypatch, service, calendar, *, clashes=(), unavailable=False):
    """Account `default` holds the invitation; `second` is read by the shared board service."""
    from hushh_mcp.services import calendar_account_board_service as board

    async def inventory(*args, **kwargs):
        return [{"id": "primary", "primary": True, "access_role": "owner", "name": "Personal"}]

    async def own_snapshot(**kwargs):
        return {
            "events": [{"id": "event/id", "calendar_id": "primary", "conflicts": []}],
            "account_email": "owner@example.com",
            "unreadable_calendars": [],
            "calendars": await inventory(),
        }

    async def accounts(*, user_id, include_pictures=True):
        return {
            "accounts": [
                {"account_id": "default", "google_email": "owner@example.com", "connected": True},
                {"account_id": "second", "google_email": "second@example.com", "connected": True},
            ]
        }

    async def second_snapshot(schedule, **kwargs):
        if unavailable:
            raise GoogleConnectionError("Provider unavailable", status_code=503)
        return {
            "account_email": "second@example.com",
            "calendars": await inventory(),
            "unreadable_calendars": [],
            "window_events": [
                {
                    "id": identifier,
                    "etag": f'"{identifier}"',
                    "title": "Board meeting",
                    "calendar_id": "primary",
                    "ical_uid": identifier,
                    "start": {"dateTime": "2030-10-14T10:30:00Z"},
                    "end": {"dateTime": "2030-10-14T11:30:00Z"},
                    "source_time_zone": "UTC",
                    "status": "confirmed",
                    "attendees": [],
                }
                for identifier in clashes
            ],
        }

    async def openings(self, **kwargs):
        return [{"start_at": "2030-10-14T12:00:00Z", "end_at": "2030-10-14T13:00:00Z"}]

    service._included_calendars = inventory
    service.invitations = own_snapshot
    calendar._event_summary = GoogleCalendarService._event_summary
    calendar._reject_new_conflicts = GoogleCalendarService._reject_new_conflicts
    calendar.connections.owner = SimpleNamespace(calendar_accounts_status=accounts)
    monkeypatch.setattr(board, "account_schedule", lambda account_id, _owner: account_id)
    monkeypatch.setattr(board, "invitation_snapshot", second_snapshot)
    monkeypatch.setattr(board.CalendarAccountBoardService, "shared_openings", openings)


def _accept(service):
    return asyncio.run(
        service.review(user_id="owner", event_id="event/id", response_status="accepted")
    )


def test_accept_review_names_the_other_accounts_conflict_and_still_writes_only_the_invited_one(
    monkeypatch,
):
    service, calendar, _, mail = _service(monkeypatch)
    calendar.event["attendees"][1]["responseStatus"] = "needsAction"
    _second_account(monkeypatch, service, calendar, clashes=["board"])
    review = _accept(service)
    assert [(c["id"], c["account_id"]) for c in review["conflicts"]] == [("board", "second")]
    availability = review["availability"]
    assert availability["state"] == "busy" and availability["complete"] is True
    assert [a["account_id"] for a in availability["accounts"]] == ["default", "second"]
    assert availability["suggested_openings"][0]["start_at"] == "2030-10-14T12:00:00Z"
    assert not [r for r in calendar.requests if r["method"] == "PATCH"]  # review writes nothing
    result = _confirm(service, review)
    assert result["calendar"] == "accepted" and not mail.sends
    patches = [r for r in calendar.requests if r["method"] == "PATCH"]
    assert len(patches) == 1 and patches[0]["path"].endswith("/events/event%2Fid")


def test_accept_review_is_free_only_when_every_account_was_read(monkeypatch):
    service, calendar, _, _ = _service(monkeypatch)
    _second_account(monkeypatch, service, calendar)
    free = _accept(service)
    assert free["availability"]["state"] == "free" and free["conflicts"] == []
    assert free["availability"]["suggested_openings"] == []

    service, calendar, _, _ = _service(monkeypatch)
    _second_account(monkeypatch, service, calendar, unavailable=True)
    unknown = _accept(service)
    assert unknown["availability"]["state"] == "unknown"
    assert unknown["availability"]["complete"] is False
    assert unknown["unchecked_calendars"] == ["second:*"]
    assert unknown["availability"]["suggested_openings"] == []


def test_new_conflict_on_another_account_invalidates_the_approved_accept(monkeypatch):
    service, calendar, _, mail = _service(monkeypatch)
    calendar.event["attendees"][1]["responseStatus"] = "needsAction"
    _second_account(monkeypatch, service, calendar)
    review = _accept(service)
    assert review["availability"]["state"] == "free"
    # A meeting lands on the other account between review and confirmation.
    _second_account(monkeypatch, service, calendar, clashes=["board"])
    result = _confirm(service, review)
    assert result["calendar"] == "failed" and "availability changed" in result["calendar_error"]
    assert not [r for r in calendar.requests if r["method"] == "PATCH"]
    assert not mail.sends


@pytest.mark.asyncio
async def test_pending_series_projection_uses_actual_masters_and_one_conflict_set():
    import json
    from datetime import datetime, timedelta

    from api.routes.one.pod_calendar_invitations import _invitation
    from hushh_mcp.agents.calendar.tools import _listed_invitation

    reader = Reader()
    start = datetime.fromisoformat("2030-10-14T00:00:00+05:30")
    items = []
    for n, count in enumerate((90, 90, 65, 82)):
        for d in range(count):
            day = start + timedelta(days=d if n != 2 else 7 * (d // 5) + d % 5)
            first = day + timedelta(minutes=[0, 1140, 1380, 1410][n])
            last = first + timedelta(minutes=[1440, 150, 60, 90][n])
            left, right = (
                {"date": t.date().isoformat()} if n == 0 else {"dateTime": t.isoformat()}
                for t in (first, last)
            )
            e = event(
                f"{n}_{d}",
                title=["Daily block", "Launch", "Optional", "Standup"][n],
                ical_uid=f"series{n}",
                recurring_event_id=f"series{n}",
                start=left,
                end=right,
                original_start_time=left,
                organizer={"email": "manish.singh@example.test"},
            )
            e["attendees"].append(
                {
                    "email": "manish.singh@example.test",
                    "organizer": True,
                    "response_status": "accepted",
                }
            )
            e["attendees"].extend(
                {
                    "email": f"member{i}@example.test",
                    "response_status": ["tentative", "declined", "needsAction"][i % 3],
                }
                for i in range(9)
            )
            items.append(e)
    assert len(items) == 327
    for title, offset in [("Growth", 23), ("Launch room", 24), ("Free", 23), ("Declined", 23)]:
        items.append(
            event(
                title,
                "declined" if title == "Declined" else "accepted",
                title=title,
                attendees=[{"email": "owner@example.com", "response_status": "declined"}]
                if title == "Declined"
                else [],
                transparency="transparent" if title == "Free" else "opaque",
                start={"dateTime": (start + timedelta(hours=offset)).isoformat()},
                end={"dateTime": (start + timedelta(hours=offset + 1)).isoformat()},
            )
        )
    reader.pages = {
        ("primary", None): {"events": items[:250], "next_page_token": "two"},
        ("primary", "two"): {"events": items[250:]},
        ("work", None): {"events": []},
    }
    calls = []

    async def master(**kw):
        name = kw["event_id"]
        calls.append(name)
        return {
            "event": event(
                name,
                recurrence=[
                    "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"
                    if name == "series2"
                    else "RRULE:FREQ=DAILY"
                ],
            )
        }

    reader.get_event = master
    result = await CalendarScheduleService(calendar=reader).invitations(
        user_id="owner",
        start_at=start.isoformat(),
        end_at=(start + timedelta(days=90)).isoformat(),
        time_zone="Asia/Kolkata",
    )
    pending = [item for item in result["events"] if item["response_status"] == "needsAction"]
    assert result["pending_count"] == len(pending) == 4
    assert len(set(calls)) == len(calls) == 4
    assert [e["instance_count"] for e in pending] == [90, 90, 65, 82]
    assert all(e["series_available"] for e in pending)
    assert pending[0]["daily_block"] and not pending[0]["conflicts"]
    assert pending[1]["conflict_summary"] == "No conflicts"
    assert pending[2]["recurrence_summary"] == "Weekdays"
    assert {x["title"] for x in pending[3]["conflicts"]} == {"Optional", "Growth", "Launch room"}
    card = _invitation(pending[3], "owner", "subject")
    tool = _listed_invitation(pending[3], 4)
    assert card["conflict_summary"] == tool["conflict_summary"]
    assert "Optional" in tool["conflict_summary"] and "Launch room" in card["conflict_summary"]
    assert card["next_time"] == tool["next_time"] == "Mon, Oct 14 · 11:30 PM - 1:00 AM IST"
    assert len(card["attendees"]) == card["attendee_count"] == 11
    assert "@" not in json.dumps([card["attendees"], tool])
    assert card["attendees"][1]["display_name"] == "Manish Singh"
    assert card["attendees"][1]["response_status"] == "accepted"


@pytest.mark.asyncio
async def test_all_day_exception_before_pending_does_not_lose_series_identity():
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from hushh_mcp.services.calendar_invitation_review import mark_daily_blocks

    events = [
        {
            "id": str(i),
            "calendar_id": "primary",
            "recurring_event_id": "same",
            "start": {"date": "2030-01-0" + str(i + 1)},
            "response_status": status,
        }
        for i, status in enumerate(["accepted", "needsAction"])
    ]
    master = {
        "id": "same",
        "etag": "one",
        "recurrence": ["RRULE:FREQ=DAILY"],
        "attendees": [{"email": "owner@example.test", "response_status": "needsAction"}],
    }
    get = AsyncMock(return_value={"event": master})
    service = SimpleNamespace(calendar=SimpleNamespace(get_event=get))
    await mark_daily_blocks(service, events, "person", ("bound",), "owner@example.test")
    get.assert_awaited_once()
    assert events[1]["master_revision"] and "master_revision" not in events[0]
    assert all(e["_daily_block"] for e in events)
    for item in events:
        item.pop("_daily_block")
    master["recurrence"] = ["RRULE:FREQ=DAILY;INTERVAL=2"]
    await mark_daily_blocks(service, events, "person", ("bound",), "owner@example.test")
    assert all(not e.get("_daily_block") for e in events)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("recurrence", "busy"),
    [
        (["RRULE:FREQ=DAILY;COUNT=5"], True),
        (["RRULE:UNTIL=20300105;FREQ=DAILY"], True),
        (["RRULE:FREQ=DAILY;BYDAY=MO"], True),
        (["RRULE:FREQ=DAILY", "EXDATE;VALUE=DATE:20300105"], True),
        (["RRULE:FREQ=DAILY;INTERVAL=1"], False),
        (["RRULE:FREQ=DAILY"], False),
        ([], True),
    ],
)
async def test_only_unbounded_daily_blocks_can_hide_a_busy_overlap(recurrence, busy):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from hushh_mcp.services.calendar_invitation_review import mark_daily_blocks
    from hushh_mcp.services.calendar_invitations import conflicts_for

    leave = {
        "calendar_id": "primary",
        "id": "leave-1",
        # An old read must not hide leave when the fresh master is unavailable.
        "_daily_block": True,
        "recurrence": ["RRULE:FREQ=DAILY"],
        "title": "Annual leave",
        "recurring_event_id": "leave",
        "start": {"date": "2030-01-01"},
        "end": {"date": "2030-01-02"},
    }
    invite = {
        "id": "review",
        "calendar_id": "primary",
        "start": {"dateTime": "2030-01-01T10:00:00Z"},
        "end": {"dateTime": "2030-01-01T11:00:00Z"},
    }
    get = AsyncMock(return_value={"id": "leave", "recurrence": recurrence})
    service = SimpleNamespace(calendar=SimpleNamespace(get_event=get))
    events = [invite, leave]
    await mark_daily_blocks(service, events, "person", ("bound",), "owner@example.test")
    conflicts = conflicts_for(invite, events, "owner@example.test", "UTC")
    assert [c["title"] for c in conflicts] == (["Annual leave"] if busy else [])
    assert bool(conflicts_for(leave, events, "owner@example.test", "UTC")) is busy


@pytest.mark.parametrize(
    ("rules", "words"),
    [
        (["RRULE:FREQ=DAILY;UNTIL=20270111T182959Z"], "Daily"),
        (["RRULE:FREQ=WEEKLY;WKST=SU;UNTIL=20270111T182959Z;BYDAY=MO,TU,WE,TH,FR"], "Weekdays"),
        (["RRULE:FREQ=WEEKLY;BYDAY=FR,MO"], "Weekly on Mon, Fri"),
        (["RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO"], "Every 2 weeks on Mon"),
        (["RRULE:FREQ=MONTHLY;BYDAY=2TU"], "Monthly"),
        (["EXDATE:20270101T000000Z", "RRULE:FREQ=YEARLY;COUNT=3"], "Yearly"),
        (["RRULE:FREQ=HOURLY;INTERVAL=6"], "Recurring"),
        (["RRULE:FREQ=DAILY;INTERVAL=x"], "Recurring"),
        (["RDATE:20270101T000000Z"], "Recurring"),
        ([], "Recurring"),
    ],
)
def test_a_repeat_is_always_plain_words_and_never_the_rule_itself(rules, words):
    from hushh_mcp.services.calendar_invitation_review import recurrence_label

    assert recurrence_label(rules) == words
