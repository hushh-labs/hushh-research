"""Invitations for a private custody: the owner's own session, the agent's own login, allowlisted answers."""

from types import SimpleNamespace
from typing import Any

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from api.routes.one import pod_calendar_invitations as doors
from api.routes.one.pod_todo_sources import _key
from hushh_mcp.services.calendar_read_runtime import invalidate_event_digests
from tests import pod_connector_harness as h
from tests.test_pod_calendar_schedule import (
    DAY,
    LIST_SCOPE,
    _post,
    _serve,
)

LIST = "/api/one/pod/calendar/invitations"
DECISION = "/api/one/pod/calendar/invitations/decision"
DAY_VIEW = "/api/one/pod/calendar/invitations/day-view"
REPLY = "/api/one/pod/actions/calendar/invitation-response"
OWNER = h.OWNER_UID
ACCOUNT = "account-subject"
START = f"{DAY}T10:00:00+00:00"
END = f"{DAY}T10:30:00+00:00"
WINDOW = {
    "time_zone": "UTC",
    "start_at": f"{DAY}T00:00:00+00:00",
    "end_at": f"{DAY}T23:59:00+00:00",
}


def _raw(identity="invite-1", **over):
    return {
        "id": identity,
        "calendar_id": "primary",
        "calendar_name": "Owner",
        "title": "Design review",
        "status": "confirmed",
        "start": {"dateTime": START, "timeZone": "UTC"},
        "end": {"dateTime": END, "timeZone": "UTC"},
        "description": "Maya Desai invited you to review the latest designs." + " x" * 3000,
        "location": "Room 4",
        "conference_url": "https://meet.google.com/abc-defg-hij",
        "conference_name": "Google Meet",
        "organizer": {"email": "maya@example.com", "displayName": "Maya Desai"},
        "attendees": [
            {
                "email": "guest-one@example.com",
                "display_name": "Guest One",
                "response_status": "accepted",
            },
            {"email": "owner@example.com", "self": True, "response_status": "needsAction"},
        ],
        "response_status": "needsAction",
        "can_respond": True,
        "recurring_event_id": None,
        "conflicts": [
            {
                "title": "Client call",
                "start": {"dateTime": START},
                "end": {"dateTime": END},
                "id": "provider-secret",
            }
        ],
        **over,
    }


class _Schedule:
    # What the service says about the one organisation whose calendars stayed hidden.
    workspace_domain: Any = "Example.COM"

    def __init__(self):
        self.reads, self.decisions, self.replies, self.day_views = [], [], [], []

    async def invitations(self, **kwargs):
        self.reads.append(kwargs)
        events = [_raw(), _raw("invite-2", response_status="accepted", conflicts=[])]
        if kwargs.get("include_window_events"):
            # The list folds a repeating meeting into its first open date; this read does not.
            events.append(_raw("invite-1-later-date"))
        return {
            "events": events,
            "account_email": "owner@example.com",
            "pending_count": 1,
            "time_zone": kwargs["time_zone"],
            "start_at": kwargs["start_at"],
            "end_at": kwargs["end_at"],
            "unreadable_calendars": [
                {"id": "holidays", "name": "Holidays", "reason": "free_busy_only", "secret": 1}
            ],
        }

    async def invitation_decision(self, **kwargs):
        self.decisions.append(kwargs)
        return {
            "account_email": "owner@example.com",
            "conflicts": [
                {
                    "title": "Client call",
                    "start": {"dateTime": START},
                    "end": {"dateTime": END},
                    "account_email": "owner@example.com",
                    "id": "provider-secret",
                }
            ],
            "availability": {
                "state": "busy",
                "complete": True,
                "checked_at": "2026-12-03T00:00:00Z",
                "accounts": [
                    {
                        "account_id": "provider-account",
                        "account_email": "owner@example.com",
                        "invited": True,
                        "status": "checked",
                        "calendars": [{"id": "primary", "name": "Owner", "access_role": "owner"}],
                        "unchecked_calendars": [],
                    }
                ],
                "suggested_openings": [
                    {"start_at": f"{DAY}T11:00:00Z", "end_at": f"{DAY}T11:30:00Z"}
                ],
            },
        }

    async def invitation_day_view(self, **kwargs):
        self.day_views.append(kwargs)
        return {
            "date": kwargs["date"],
            "time_zone": kwargs["time_zone"],
            "workspace_domain": self.workspace_domain,
            "you": {
                "complete": False,
                "accounts": [
                    {
                        "account_id": "ab" * 16,
                        "account_email": "second@example.com",
                        "status": "incomplete",
                        "reason_code": "calendar_unreadable",
                        "unchecked_calendars": [{"id": "holidays", "name": "Holidays"}],
                        "token": "provider-secret",
                    },
                    {
                        "account_id": "acct/with space",
                        "account_email": None,
                        "status": "made-up",
                        "reason_code": "not-a-public-reason",
                        "unchecked_calendars": [],
                    },
                ],
                "busy": [
                    {
                        "start_at": f"{DAY}T09:00:00Z",
                        "end_at": f"{DAY}T10:00:00Z",
                        "title": "Dentist",
                    }
                ],
                "events": [
                    {
                        "title": "Team standup",
                        "start_at": f"{DAY}T09:00:00Z",
                        "end_at": f"{DAY}T10:00:00Z",
                        "id": "provider-secret",
                    }
                ],
                "window": {"start_at": f"{DAY}T00:00:00Z", "end_at": f"{DAY}T23:59:00Z"},
                "original": {"start_at": START, "end_at": END},
            },
            "people": [
                {
                    "key": "p0",
                    "label": "Maya Desai",
                    "organizer": True,
                    "status": "known",
                    "reason": None,
                    "busy": [
                        {
                            "start_at": f"{DAY}T10:00:00Z",
                            "end_at": f"{DAY}T10:30:00Z",
                            "summary": "Interview",
                            "location": "Room 9",
                        }
                    ],
                    "events": [
                        {
                            "title": "Hiring sync with maya@example.com",
                            "start_at": f"{DAY}T10:00:00Z",
                            "end_at": f"{DAY}T10:30:00Z",
                            "location": "Room 9",
                            "description": "provider-secret",
                        }
                    ],
                    "email": "maya@example.com",
                },
                {
                    "key": "p1",
                    "label": "Guest One",
                    "organizer": False,
                    "status": "unknown",
                    "reason": "not_shared",
                    "busy": [{"start_at": f"{DAY}T11:00:00Z", "end_at": f"{DAY}T12:00:00Z"}],
                    "events": [
                        {
                            "title": "Hidden plan",
                            "start_at": f"{DAY}T11:00:00Z",
                            "end_at": f"{DAY}T12:00:00Z",
                        }
                    ],
                },
            ],
        }

    async def respond_direct(self, **kwargs):
        self.replies.append(kwargs)
        return {
            "calendar": kwargs["response_status"],
            "email": "not_sent",
            "calendar_error": None,
            "email_error": None,
        }


@pytest.fixture
def served(monkeypatch, tmp_path):
    served = _serve(monkeypatch, tmp_path, (*h.SCOPES["calendar"], LIST_SCOPE))
    served.client.app.include_router(doors.router)
    schedule = _Schedule()
    calendar = SimpleNamespace(
        connections=SimpleNamespace(
            require_current=lambda: SimpleNamespace(account_subject=ACCOUNT)
        )
    )
    monkeypatch.setattr(doors, "_schedule", lambda _account_id: (calendar, schedule))
    served.schedule = schedule
    try:
        with served.client:
            yield served
    finally:
        h.uninstall()


def _digest(identity="invite-1"):
    return _key(OWNER, ACCOUNT, f"primary:{identity}")


def test_the_list_names_invitations_by_digest_and_carries_only_allowlisted_fields(served):
    response = _post(served, LIST, WINDOW)
    assert response.status_code == 200
    body = response.json()
    first = body["events"][0]
    assert first["id"] == _digest() and len(first["id"]) == 64
    assert first["title"] == "Design review" and first["response_status"] == "needsAction"
    assert first["organizer"] == {"email": "maya@example.com", "display_name": "Maya Desai"}
    assert first["can_respond"] is True and first["conference_name"] == "Google Meet"
    assert len(first["description"]) == 4000 and first["location"] == "Room 4"
    assert first["conflicts"] == [
        {"title": "Client call", "start": {"dateTime": START}, "end": {"dateTime": END}}
    ]
    assert body["pending_count"] == 1 and body["account_email"] == "owner@example.com"
    assert body["unreadable_calendars"] == [
        {"id": "holidays", "name": "Holidays", "reason": "free_busy_only"}
    ]
    text = response.text
    # Names and states only. No guest address or provider event IDs.
    assert "guest-one@example.com" not in text and "provider-secret" not in text
    assert '"invite-1"' not in text and first["attendee_count"] == 3
    assert first["attendees"][1]["display_name"] == "Guest One"
    assert first["attendees"][1]["response_status"] == "accepted"
    assert all("email" not in guest for guest in first["attendees"])


def test_private_invitation_preserves_agenda_links_and_at_signs(served, monkeypatch):
    original = served.schedule.invitations
    maps = "https://www.google.com/maps/place/Square/@37.776,-122.427,15z"

    async def invitations(**kwargs):
        result = await original(**kwargs)
        result["events"][0].update(
            title="Dinner@8 with Sam",
            location=maps,
            description=(
                'Ask <a href="mailto:sam@example.test">Sam</a> first. '
                "Please bring the signed contract and the deck today<br>"
                "Monday &amp; Tuesday\nNext steps: sam+notes&#64;example.test"
            ),
        )
        return result

    monkeypatch.setattr(served.schedule, "invitations", invitations)
    response = _post(served, LIST, WINDOW)
    assert response.status_code == 200
    first = response.json()["events"][0]
    assert first["title"] == "Dinner@8 with Sam"
    assert first["location"] == maps
    assert first["description"] == (
        "Ask Sam first. Please bring the signed contract and the deck today\n"
        "Monday & Tuesday\nNext steps:"
    )


def test_every_door_needs_the_owners_own_session(served):
    for path, body in (
        (LIST, WINDOW),
        (DECISION, {**WINDOW, "id": _digest()}),
        (DAY_VIEW, {**WINDOW, "id": _digest(), "date": DAY}),
        (REPLY, {**WINDOW, "id": _digest(), "response_status": "declined"}),
        (
            "/api/one/pod/actions/calendar/meeting-response",
            {
                "time_zone": "UTC",
                "event_ref": _meeting_ref(),
                "date": DAY,
                "response_status": "accepted",
            },
        ),
    ):
        assert served.client.post(path, json=body).status_code in {401, 403}
    assert served.schedule.reads == [] and served.schedule.replies == []


def test_a_window_is_bounded_and_complete(served):
    for bad in (
        {"time_zone": "UTC", "start_at": WINDOW["start_at"]},
        {**WINDOW, "end_at": "2027-12-01T00:00:00+00:00"},
        {**WINDOW, "extra": 1},
    ):
        assert _post(served, LIST, bad).status_code == 422
    assert served.schedule.reads == []


def test_the_decision_is_read_for_the_invitation_the_list_named_and_for_no_other(served):
    response = _post(served, DECISION, {**WINDOW, "id": _digest()})
    assert response.status_code == 200
    body = response.json()
    assert served.schedule.decisions == [
        {
            "user_id": OWNER,
            "event_id": "invite-1",
            "calendar_id": "primary",
            "time_zone": "UTC",
            "opening_date": None,
        }
    ]
    assert body["availability"]["state"] == "busy"
    # Without a chosen day the answer carries the next openings only and says nothing of a day.
    assert "openings_date" not in body["availability"]
    assert body["availability"]["suggested_openings"] == [
        {"start_at": f"{DAY}T11:00:00Z", "end_at": f"{DAY}T11:30:00Z"}
    ]
    assert body["availability"]["accounts"][0]["calendars"] == [{"id": "primary", "name": "Owner"}]
    assert "provider-secret" not in response.text and "provider-account" not in response.text
    missing = _post(served, DECISION, {**WINDOW, "id": "f" * 64})
    assert missing.status_code == 404 and len(served.schedule.decisions) == 1


def test_a_chosen_day_is_passed_on_and_its_openings_and_coverage_come_back(served):
    answered = _post(served, DECISION, {**WINDOW, "id": _digest(), "opening_date": DAY})
    assert answered.status_code == 200
    assert served.schedule.decisions[-1]["opening_date"] == DAY
    # The pod keeps only an exact local day; anything else is refused before it reaches Calendar.
    for bad in ("tomorrow", "2026-12-04T00:00:00", "04/12/2026"):
        refused = _post(served, DECISION, {**WINDOW, "id": _digest(), "opening_date": bad})
        assert refused.status_code == 422
    assert len(served.schedule.decisions) == 1


def test_a_days_openings_are_not_cut_to_the_next_three_and_never_claim_coverage_unread():
    many = [
        {"start_at": f"{DAY}T{hour:02d}:00:00Z", "end_at": f"{DAY}T{hour:02d}:30:00Z", "secret": 1}
        for hour in range(9, 17)
    ]
    day = doors._availability(
        {
            "state": "free",
            "complete": True,
            "suggested_openings": many,
            "openings_date": DAY,
            "openings_complete": True,
            "openings_limited": False,
        }
    )
    assert len(day["suggested_openings"]) == 8 and "secret" not in str(day["suggested_openings"])
    assert (day["openings_date"], day["openings_complete"]) == (DAY, True)
    # An answer that did not read every calendar for the day says so, so it is never "no openings".
    unread = doors._availability(
        {"state": "free", "complete": True, "openings_date": DAY, "openings_complete": False}
    )
    assert unread["openings_complete"] is False and unread["suggested_openings"] == []
    # Without a chosen day the answer stays the next three.
    assert len(doors._availability({"suggested_openings": many})["suggested_openings"]) == 3


async def test_a_reply_changes_only_the_owners_answer_on_the_invitation_the_digest_names(
    monkeypatch,
):
    schedule = _Schedule()
    calendar = SimpleNamespace(
        connections=SimpleNamespace(
            require_current=lambda: SimpleNamespace(account_subject=ACCOUNT)
        )
    )
    monkeypatch.setattr(doors, "_schedule", lambda _account_id: (calendar, schedule))

    async def admitted(_door):
        return OWNER

    monkeypatch.setattr(doors, "_admit_act", admitted)
    reply = doors.InvitationReply(
        **WINDOW,
        id=_digest(),
        response_status="declined",
        reason="I have another commitment.",
        accept_conflicts=False,
    )
    result = await doors.run_invitation_reply(reply)
    # The provider ids come from the owner's own list read, never from the caller.
    assert schedule.replies == [
        {
            "user_id": OWNER,
            "event_id": "invite-1",
            "calendar_id": "primary",
            "response_status": "declined",
            "time_zone": "UTC",
            "reason": "I have another commitment.",
            "accept_conflicts": False,
            "expected_account_email": None,
        }
    ]
    assert result == {
        "calendar": "declined",
        "email": "not_sent",
        "calendar_error": None,
        "email_error": None,
    }
    unknown = doors.InvitationReply(**WINDOW, id="e" * 64, response_status="accepted")
    with pytest.raises(HTTPException) as refused:
        await doors.run_invitation_reply(unknown)
    assert refused.value.status_code == 404 and len(schedule.replies) == 1

    change = doors.InvitationReply(
        **WINDOW, id=_digest(), response_status="accepted", allow_change=True
    )
    await doors.run_invitation_reply(change)
    assert "allow_change" not in schedule.replies[-1]
    assert not schedule.replies[-1]["accept_conflicts"]


async def test_a_reply_finds_a_later_date_that_the_list_folds_away(monkeypatch):
    """A restarted pod remembers no ids, so it reads the window again and must see every date."""
    schedule = _Schedule()
    calendar = SimpleNamespace(
        connections=SimpleNamespace(
            require_current=lambda: SimpleNamespace(account_subject=ACCOUNT)
        )
    )
    monkeypatch.setattr(doors, "_schedule", lambda _account_id: (calendar, schedule))

    async def admitted(_door):
        return OWNER

    monkeypatch.setattr(doors, "_admit_act", admitted)
    invalidate_event_digests()
    later = doors.InvitationReply(
        **WINDOW, id=_digest("invite-1-later-date"), response_status="accepted"
    )
    await doors.run_invitation_reply(later)
    assert [reply["event_id"] for reply in schedule.replies] == ["invite-1-later-date"]

    # An id that is on no date in the window still answers nothing.
    with pytest.raises(HTTPException) as refused:
        await doors.run_invitation_reply(later.model_copy(update={"id": _digest("elsewhere")}))
    assert refused.value.status_code == 404
    assert len(schedule.replies) == 1


def test_a_reply_cannot_carry_anything_but_an_answer_a_reason_and_a_clash_acknowledgement():
    for bad in (
        {"response_status": "maybe"},
        {"response_status": "accepted", "send_email": True},
        {"response_status": "accepted", "reason": "x" * 501},
        {"response_status": "accepted", "accept_conflicts": "yes"},
        {"response_status": "accepted", "allow_change": "yes"},
    ):
        with pytest.raises(ValidationError):
            doors.InvitationReply(**WINDOW, id=_digest(), **bad)


def test_the_day_view_is_read_for_the_invitation_the_list_named_and_carries_only_times_and_names(
    served,
):
    answered = _post(served, DAY_VIEW, {**WINDOW, "id": _digest(), "date": DAY})
    assert answered.status_code == 200
    assert served.schedule.day_views == [
        {
            "user_id": OWNER,
            "event_id": "invite-1",
            "calendar_id": "primary",
            "time_zone": "UTC",
            "date": DAY,
        }
    ]
    body = answered.json()
    maya, guest = body["people"]
    assert (maya["label"], maya["organizer"], maya["status"]) == ("Maya Desai", True, "known")
    assert maya["busy"] == [{"start_at": f"{DAY}T10:00:00Z", "end_at": f"{DAY}T10:30:00Z"}]
    # A person who cannot be read is unknown and shows no busy time, whatever was attached.
    assert (guest["status"], guest["reason"], guest["busy"]) == ("unknown", "not_shared", [])
    # A meeting the owner may see is named, with nothing else about it and no address in the name.
    assert maya["events"] == [
        {
            "title": "Hiring sync with",
            "start_at": f"{DAY}T10:00:00Z",
            "end_at": f"{DAY}T10:30:00Z",
        }
    ]
    assert [item["title"] for item in body["you"]["events"]] == ["Team standup"]
    assert guest["events"] == []
    # No place, address or provider id of anyone's calendar leaves the pod, and no name on busy time.
    text = answered.text
    for secret in (
        "Dentist",
        "Interview",
        "Hidden plan",
        "Room 9",
        "maya@example.com",
        "provider-secret",
    ):
        assert secret not in text
    assert body["you"]["busy"] == [{"start_at": f"{DAY}T09:00:00Z", "end_at": f"{DAY}T10:00:00Z"}]
    assert body["you"]["complete"] is False
    # Which of the owner's accounts was not read, why, and which calendar, with nothing invented.
    named, odd = body["you"]["accounts"]
    assert named == {
        "account_id": "ab" * 16,
        "account_email": "second@example.com",
        "status": "incomplete",
        "reason_code": "calendar_unreadable",
        "unchecked_calendars": [{"name": "Holidays"}],
    }
    assert (odd["account_id"], odd["status"], odd["reason_code"]) == ("", "unavailable", None)
    missing = _post(served, DAY_VIEW, {**WINDOW, "id": "f" * 64, "date": DAY})
    assert missing.status_code == 404 and len(served.schedule.day_views) == 1
    for refused in (
        {"date": "tomorrow"},
        {"date": "2026-12-04T00:00:00"},
        {"date": DAY, "extra": 1},
    ):
        assert _post(served, DAY_VIEW, {**WINDOW, "id": _digest(), **refused}).status_code == 422
    assert len(served.schedule.day_views) == 1


def test_the_day_view_names_the_hidden_work_domain_only_as_a_bare_domain(served):
    first = _post(served, DAY_VIEW, {**WINDOW, "id": _digest(), "date": DAY})
    assert first.status_code == 200 and first.json()["workspace_domain"] == "example.com"
    # Anything that is an address, a path, free text or not text at all is dropped, never relayed to the owner.
    for value in (
        None,
        "",
        7,
        "someone@example.com",
        "example.com/login",
        "two words.com",
        "example",
        "x" * 300 + ".com",
    ):
        served.schedule.workspace_domain = value
        answered = _post(served, DAY_VIEW, {**WINDOW, "id": _digest(), "date": DAY})
        assert answered.status_code == 200
        assert answered.json()["workspace_domain"] is None, value


def test_a_chosen_days_openings_carry_the_accounts_and_never_a_provider_id():
    day = doors._availability(
        {
            "state": "free",
            "complete": True,
            "openings_date": DAY,
            "openings_complete": False,
            "openings_accounts": [
                {
                    "account_id": "ab" * 16,
                    "account_email": "second@example.com",
                    "status": "unavailable",
                    "reason_code": "calendar_reauthorization_required",
                    "unchecked_calendars": [],
                    "token": "provider-secret",
                }
            ],
        }
    )
    assert day["openings_accounts"] == [
        {
            "account_id": "ab" * 16,
            "account_email": "second@example.com",
            "status": "unavailable",
            "reason_code": "calendar_reauthorization_required",
            "unchecked_calendars": [],
        }
    ]
    assert "provider-secret" not in str(day)


class _Day(_Schedule):
    """The owner's day, as the Schedule lists it: one meeting they were invited to."""

    def __init__(self):
        super().__init__()
        self.days = []

    async def today(self, **kwargs):
        self.days.append(kwargs)
        return {"events": [_raw("meeting-1")]}


@pytest.fixture
def day_door(monkeypatch):
    schedule = _Day()
    calendar = SimpleNamespace(
        connections=SimpleNamespace(
            require_current=lambda: SimpleNamespace(account_subject=ACCOUNT)
        )
    )
    monkeypatch.setattr(doors, "_schedule", lambda _account_id: (calendar, schedule))

    async def admitted(_door):
        return OWNER

    monkeypatch.setattr(doors, "_admit_act", admitted)
    invalidate_event_digests(OWNER)
    yield schedule
    invalidate_event_digests(OWNER)


def _meeting_ref(identity="meeting-1"):
    # The name the day read gives a meeting: its calendar and provider id, keyed to the owner.
    return _key(OWNER, ACCOUNT, f"primary:{identity}")


@pytest.mark.parametrize("answer", ["accepted", "declined", "tentative"])
async def test_an_open_meeting_uses_the_same_reply_rules_and_sends_no_email(day_door, answer):
    result = await doors.run_meeting_reply(
        doors.MeetingReply(
            time_zone="UTC", event_ref=_meeting_ref(), date=DAY, response_status=answer
        )
    )

    # The owner is checked again right before the write.
    assert callable(day_door.replies[0].pop("before_write"))
    assert day_door.replies == [
        {
            "user_id": OWNER,
            "event_id": "meeting-1",
            "calendar_id": "primary",
            "response_status": answer,
            "time_zone": "UTC",
            "accept_conflicts": True,
        }
    ]
    assert result["calendar"] == answer and result["email"] == "not_sent"
    assert day_door.days[-1]["include_hidden_invitations"] is True


async def test_a_second_answer_uses_the_name_the_first_read_saved(day_door):
    for answer in ("tentative", "accepted"):
        await doors.run_meeting_reply(
            doors.MeetingReply(
                time_zone="UTC", event_ref=_meeting_ref(), date=DAY, response_status=answer
            )
        )

    assert len(day_door.days) == 1
    assert [reply["event_id"] for reply in day_door.replies] == ["meeting-1", "meeting-1"]


async def test_a_meeting_that_is_not_on_that_day_is_never_answered(day_door):
    with pytest.raises(HTTPException) as refused:
        await doors.run_meeting_reply(
            doors.MeetingReply(
                time_zone="UTC", event_ref="f" * 64, date=DAY, response_status="accepted"
            )
        )

    assert refused.value.status_code == 404 and day_door.replies == []


def test_a_meeting_answer_names_only_the_meeting_and_the_answer():
    for bad in (
        {"response_status": "maybe"},
        {"response_status": "accepted", "reason": "x"},
        {"response_status": "accepted", "event_id": "provider-id"},
    ):
        with pytest.raises(ValidationError):
            doors.MeetingReply(time_zone="UTC", event_ref=_meeting_ref(), date=DAY, **bad)
    # A zone or a day that does not exist is refused before any Calendar read.
    good = {"event_ref": _meeting_ref(), "response_status": "accepted"}
    for bad in (
        {"time_zone": "Mars/Base", "date": DAY},
        {"time_zone": "UTC", "date": "2026-02-30"},
    ):
        with pytest.raises(ValidationError):
            doors.MeetingReply(**good, **bad)


def test_every_owner_action_door_is_rate_limited():
    from api.middlewares.rate_limit import limiter

    limited = set(limiter._route_limits)
    for name in ("meeting_response", "invitation_response", "invitation_offer", "invitation_batch"):
        assert f"api.routes.one.pod_calendar_invitations.pod_actions_calendar_{name}" in limited


@pytest.mark.asyncio
async def test_batch_only_retries_confirmed_failures_and_rechecks_series_and_owner():
    import asyncio
    import copy
    import time
    from unittest.mock import AsyncMock

    from hushh_mcp.services import calendar_rsvp_batch as batch
    from hushh_mcp.services.calendar_invitation_review import digest, sign_review
    from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService
    from hushh_mcp.services.google_connection_service import GoogleConnectionError

    owner = "person"
    email = "owner@example.test"
    binding = (owner, "calendar", "grant", "subject", "1", "read")
    card = f"{int(time.time())}." + "a" * 24
    events = []
    items = []
    for n in range(4):
        ref = digest(n)
        rev = digest("revision", n)
        events.append(
            dict(
                id=f"i{n}",
                can_respond=True,
                calendar_id="primary",
                etag="v1",
                response_status="needsAction",
                recurring_event_id=f"s{n}",
                series_available=True,
                master_revision=digest("v1"),
                review_ref=ref,
                review_revision=rev,
                conflicts=[{}],
            )
        )
        items.append(
            dict(
                ref=ref,
                revision=rev,
                proof=sign_review(
                    owner,
                    "chat",
                    card,
                    "default",
                    email,
                    WINDOW["start_at"],
                    WINDOW["end_at"],
                    "UTC",
                    ref,
                    rev,
                    binding,
                ),
                response="accepted" if n < 2 else "declined",
                scope="instance" if n == 1 else "series",
                note="Thanks",
                acknowledge_conflicts=True,
            )
        )

    def request(rows):
        return doors.InvitationBatch(**WINDOW, card=card, chat="chat", items=rows)

    class Log:
        def __init__(self):
            self.rows = []

        async def replay(self):
            return self.rows.copy()

        async def append(self, kind, payload, expected_seq=None):
            if expected_seq is not None and expected_seq != len(self.rows):
                raise batch.PodLogConflict()
            self.rows.append(
                dict(seq=len(self.rows) + 1, kind=kind, payload=copy.deepcopy(payload))
            )

    writes = []
    answered = {}

    async def provider(**kw):
        target = kw["path"].split("/")[-1]
        assert kw["expected_binding"] == binding
        if target == "events":  # The series alone: no date was ever answered on its own.
            return {"items": [{"id": kw["params"]["iCalUID"]}]}
        series = target if target.startswith("s") else "s" + target[1]
        person = {"email": email, "responseStatus": answered.get(series, "needsAction")}
        if kw["method"] == "GET":
            return {
                "id": target,
                "attendees": [person],
                "etag": "v1",
                **(
                    {"recurrence": ["RRULE:FREQ=DAILY"], "iCalUID": target}
                    if target == series
                    else {"recurringEventId": series}
                ),
            }
        assert kw["headers"] == {"If-Match": "v1"}
        assert kw["payload"]["attendeesOmitted"] is True
        assert kw["payload"]["attendees"][0]["comment"] == "Thanks"
        await kw["before_write"]()
        writes.append(target)
        if target == "s3" and writes.count(target) == 1:
            raise GoogleConnectionError("Busy", status_code=429)
        answered[target] = kw["payload"]["attendees"][0]["responseStatus"]
        return {"id": target, "attendees": kw["payload"]["attendees"]}

    log = Log()
    current = AsyncMock()
    schedule = SimpleNamespace(
        _read_binding=AsyncMock(return_value=binding),
        invitations=AsyncMock(
            return_value={"events": events, "complete": True, "account_email": email}
        ),
        attendance_patch=CalendarScheduleService.attendance_patch,
        calendar=SimpleNamespace(
            _request=provider,
            connections=SimpleNamespace(status=AsyncMock(return_value={"google_email": email})),
        ),
    )

    async def run(rows, store=log):
        return (await batch.execute(store, owner, request(rows), schedule, current))["results"]

    with pytest.raises(ValidationError):
        request([items[0], items[0]])
    with pytest.raises(batch.ReviewRefused):
        await run([{**items[0], "proof": "0" * 64}])
    with pytest.raises(batch.ReviewRefused):
        await run(items, None)
    assert not writes

    class Contended(Log):
        async def append(self, kind, payload, expected_seq=None):
            assert expected_seq is not None
            raise batch.PodLogConflict("another worker reserved first")

    with pytest.raises(batch.ReviewRefused) as unavailable:
        await run(items, Contended())
    assert unavailable.value.status == 503
    assert not writes
    first, duplicate = await asyncio.gather(run(items), run(items))
    assert sorted(writes) == ["i1", "s0", "s2", "s3"]
    assert sorted(row["status"] for row in first) == ["accepted", "accepted", "declined", "failed"]
    assert len(duplicate) == 4
    assert await run(items) == first
    assert len(writes) == 4
    retry = await run([{**items[3], "attempt": 1}])
    assert retry[0]["status"] == "declined" and writes.count("s3") == 2
    assert len(writes) == 5
    assert (await run([{**items[0], "acknowledge_conflicts": False}], Log()))[0][
        "status"
    ] == "changed"
    events[0]["recurring_event_id"] = "changed"
    assert (await run(items[:1], Log()))[0]["status"] == "changed"
    events[0]["recurring_event_id"] = "s0"
    events[0]["master_revision"] = digest("changed")
    assert (await run(items[:1], Log()))[0]["status"] == "changed"
    assert len(writes) == 5
    events[0]["master_revision"] = digest("v1")
    for field, changed in [
        ("can_respond", False),
        ("review_revision", "different"),
        ("etag", "stale"),
        ("series_available", False),
        ("response_status", "accepted"),
    ]:
        old = events[0][field]
        events[0][field] = changed
        assert (await run(items[:1], Log()))[0]["status"] == "changed", field
        events[0][field] = old
    assert (await run([{**items[0], "scope": "instance", "response": "declined"}]))[0] == first[0]
    with pytest.raises(batch.ReviewRefused):
        await run([{**items[0], "attempt": 1}], Log())
    old_request = request(items[:1])
    with pytest.raises(batch.ReviewRefused):
        batch.verify(old_request, "different", binding, email)
    with pytest.raises(batch.ReviewRefused):
        batch.verify(old_request, owner, (*binding, "replaced"), email)
    with pytest.raises(batch.ReviewRefused):
        batch.verify(old_request, owner, binding, None)
    old_request.card = f"{int(time.time()) - 1801}." + "b" * 24
    with pytest.raises(batch.ReviewRefused):
        await batch.claim(Log(), owner, old_request)
    schedule.invitations.return_value["complete"] = False
    assert (await run(items[:1], Log()))[0]["status"] == "changed"
    schedule.invitations.return_value["complete"] = True
    assert len(writes) == 5
    view = doors.InvitationList(**WINDOW, review_card=card, review_chat="chat")
    assert len(await batch.restore_receipts(log, owner, view, [])) == 4
    assert not await batch.restore_receipts(log, "another", view, [])
    view.review_chat = "elsewhere"
    assert not await batch.restore_receipts(log, owner, view, [])

    answered.clear()  # The rest starts again from an unanswered meeting.

    async def refused(**kw):
        if kw["method"] == "GET":
            return await provider(**kw)
        await kw["before_write"]()
        raise GoogleConnectionError("Denied", status_code=403)

    schedule.calendar._request = refused
    assert (await run(items[:1], Log()))[0]["status"] == "failed"

    async def changed(**kw):
        raw = await provider(**kw)
        if kw["method"] == "GET":
            raw["attendees"][0]["responseStatus"] = "declined"
        return raw

    schedule.calendar._request = changed
    assert (await run(items[:1], Log()))[0]["status"] == "changed"
    assert len(writes) == 5

    async def no_confirmation(**kw):
        if kw["method"] == "GET":
            return await provider(**kw)
        await kw["before_write"]()
        return {"id": "i1", "attendees": [{"email": email, "responseStatus": "accepted"}]}

    schedule.calendar._request = no_confirmation
    assert (await run(items[1:2], Log()))[0]["status"] == "unknown"

    async def timeout(**kw):
        if kw["method"] == "GET":
            if "timeout" in writes:
                raise TimeoutError()
            return await provider(**kw)
        await kw["before_write"]()
        writes.append("timeout")
        raise TimeoutError()

    schedule.calendar._request = timeout
    uncertain = Log()
    assert (await run(items[1:2], uncertain))[0]["status"] == "unknown"
    calls = len(uncertain.rows)
    blocked = await run([{**items[1], "attempt": 1}], uncertain)
    assert blocked[0]["status"] == "unknown" and blocked[0]["attempt"] == 0
    assert len(uncertain.rows) == calls and writes.count("timeout") == 1

    for landed, expected in [
        ("accepted", "accepted"),
        ("needsAction", "failed"),
        ("changed", "unknown"),
        ("wrong_target", "unknown"),
        ("different_response", "unknown"),
    ]:
        sent = []
        answered.clear()

        async def uncertain_patch(sent=sent, landed=landed, **kw):
            if kw["method"] == "GET":
                result = await provider(**kw)
                if sent and landed != "needsAction":
                    if landed == "wrong_target":
                        result["id"] = "another"
                    elif landed == "different_response":
                        result["attendees"][0]["responseStatus"] = "declined"
                    else:
                        result["etag"] = "v2"
                        if landed == "accepted":
                            result["attendees"] = sent[0]["attendees"]
                return result
            await kw["before_write"]()
            sent.append(kw["payload"])
            raise GoogleConnectionError("Timeout", status_code=504)

        schedule.calendar._request = uncertain_patch
        store = Log()
        assert (await run(items[:1], store))[0]["status"] == expected
        assert (await run(items[:1], store))[0]["status"] == expected
        assert len(sent) == 1
        if expected == "failed":
            schedule.calendar._request = provider
            assert (await run([{**items[0], "attempt": 1}], store))[0]["status"] == "accepted"
    for chat, limit in [(digest(owner, "chat"), 50), ("other", 80)]:
        limited = Log()
        await limited.append(
            batch.KIND, {"time": int(time.time()), "chat": chat, "claimed": limit, "rows": {}}
        )
        with pytest.raises(batch.ReviewRefused) as refused:
            await run(items, limited)
        assert refused.value.status == 429


def test_batch_is_not_admitted_on_a_read_only_pod_session(served, monkeypatch):
    import time

    from api.routes.one import pod_session

    def read_only(authorization, *, role, scope):
        assert role == "app" and scope == "pod.act"
        raise HTTPException(status_code=403, detail="scope_not_granted")

    monkeypatch.setattr(pod_session, "verified_session", read_only)

    payload = {
        **WINDOW,
        "chat": "one",
        "card": str(int(time.time())) + "." + "a" * 24,
        "items": [
            dict(
                ref="a" * 64,
                revision="b" * 64,
                proof="c" * 64,
                response="declined",
                scope="instance",
            )
        ],
    }
    url = "/api/one/pod/actions/calendar/invitation-batch"
    assert served.client.post(url, json=payload).status_code in {401, 403}
    assert _post(served, url, payload).status_code in {401, 403}
    assert served.schedule.reads == [] and served.schedule.replies == []


def test_tool_to_pod_series_reply_and_sealed_receipt_across_new_requests(monkeypatch, tmp_path):
    import asyncio
    from dataclasses import replace

    from api.routes.one import pod_session
    from hushh_mcp.agents.calendar import tools
    from hushh_mcp.one_adk.native_chat_output import client_directives

    app = _serve(monkeypatch, tmp_path, (*h.SCOPES["calendar"], LIST_SCOPE))
    app.client.app.include_router(doors.router)
    login = replace(
        h.credential("calendar", (*h.SCOPES["calendar"], LIST_SCOPE)), account_email=h.EMAIL
    )
    h.store.set_active_connector_credentials({"calendar": login})
    read = pod_session.verified_session

    def session(authorization, *, role, scope):
        auth, claims = read(authorization, role=role, scope="pkm.read")
        assert scope in {"pkm.read", "pod.act"}
        return auth, {**claims, "scopes": [scope]}

    monkeypatch.setattr(pod_session, "verified_session", session)
    url = h.CALENDAR + "/calendars/primary/events"
    common = dict(
        summary="Standup",
        etag='"v1"',
        status="confirmed",
        start={"dateTime": START},
        end={"dateTime": END},
        attendees=[
            {"email": h.EMAIL, "self": True, "responseStatus": "needsAction"},
            {"email": "host@example.test", "organizer": True, "responseStatus": "accepted"},
        ],
        organizer={"email": "host@example.test"},
    )
    item = dict(common, id="instance", recurringEventId="series", originalStartTime=common["start"])
    master = dict(common, id="series", recurrence=["RRULE:FREQ=DAILY"], iCalUID="series@google")

    def listing(req):
        # Asked for one series, Google lists it and the dates that differ from it. Here, none do.
        return {"items": [master if "iCalUID" in h.query(req) else item], "timeZone": "UTC"}

    app.google.on("GET", url, listing)
    app.google.on("GET", url + "/series", master)
    # Google answers every date with its series, so the date itself is never written.
    app.google.on(
        "GET",
        url + "/instance",
        lambda req: (
            {
                **item,
                "attendees": [
                    {**item["attendees"][0], "responseStatus": "accepted"},
                    item["attendees"][1],
                ],
            }
            if app.google.calls("PATCH", url + "/series")
            else item
        ),
    )
    app.google.on(
        "PATCH", url + "/series", lambda req: {**master, "attendees": h.body(req)["attendees"]}
    )
    try:
        with app.client:

            async def review_turn():
                context = h.tool_context()
                service = tools.get_google_calendar_service()
                assert await service.connections.read_grant_binding(
                    user_id=OWNER, service="calendar"
                ), type(service)
                assert (await service.connections.status(user_id=OWNER, service="calendar"))[
                    "google_email"
                ] == h.EMAIL
                return context, await tools.calendar_invitations(context, **WINDOW)

            ctx, answer = asyncio.run(review_turn())
            assert answer.get("pending_count") == 1, answer.get("reason_code")
            key = "hussh:pending_directive:calendar_invitations"
            directive = client_directives(
                SimpleNamespace(
                    partial=False, actions=SimpleNamespace(state_delta={key: ctx.state[key]})
                )
            )[0]
            payload = directive["payload"]
            review = payload["review"]
            window = {
                "start_at": payload["startAt"],
                "end_at": payload["endAt"],
                "time_zone": payload["timeZone"],
            }
            query = {**window, "review_chat": review["chat"], "review_card": review["card"]}
            initial = _post(app, LIST, query)
            assert initial.status_code == 200, initial.text[:200]
            card = initial.json()["events"][0]
            assert card["series_available"] and len(card["attendees"]) == 2
            row = review["rows"][0]
            assert card["review_revision"] == row["revision"]
            request = {
                **window,
                "chat": review["chat"],
                "card": review["card"],
                "items": [{**row, "response": "accepted", "scope": "series"}],
            }
            endpoint = "/api/one/pod/actions/calendar/invitation-batch"
            assert not app.google.calls("PATCH", url + "/series")
            response = _post(app, endpoint, request)
            assert response.status_code == 200, response.text[:220]
            assert response.json()["results"][0]["status"] == "accepted"
            assert _post(app, endpoint, request).json() == response.json()
            assert _post(app, LIST, query).json()["receipts"] == response.json()["results"]
            assert len(app.google.calls("PATCH", url + "/series")) == 1
            assert not app.google.calls("PATCH", url + "/instance")
            app.state["held"] = False
            assert _post(app, endpoint, request).status_code == 409
    finally:
        h.uninstall()
