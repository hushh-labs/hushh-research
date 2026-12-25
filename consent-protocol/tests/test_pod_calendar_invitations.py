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
        return {
            "events": [_raw(), _raw("invite-2", response_status="accepted", conflicts=[])],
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
                    "email": "maya@example.com",
                },
                {
                    "key": "p1",
                    "label": "Guest One",
                    "organizer": False,
                    "status": "unknown",
                    "reason": "not_shared",
                    "busy": [{"start_at": f"{DAY}T11:00:00Z", "end_at": f"{DAY}T12:00:00Z"}],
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
    # No guest list, no guest address, no provider id of an event or a conflict.
    assert "guest-one@example.com" not in text and "provider-secret" not in text
    assert '"invite-1"' not in text and "attendees" not in first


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


def test_a_reply_cannot_carry_anything_but_an_answer_a_reason_and_a_clash_acknowledgement():
    for bad in (
        {"response_status": "maybe"},
        {"response_status": "accepted", "send_email": True},
        {"response_status": "accepted", "reason": "x" * 501},
        {"response_status": "accepted", "accept_conflicts": "yes"},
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
    # No title, place, address or provider id of anyone's calendar leaves the pod.
    text = answered.text
    for secret in ("Dentist", "Interview", "Room 9", "maya@example.com", "provider-secret"):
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
async def test_the_answer_on_an_opened_meeting_can_be_changed_and_sends_no_email(day_door, answer):
    result = await doors.run_meeting_reply(
        doors.MeetingReply(
            time_zone="UTC", event_ref=_meeting_ref(), date=DAY, response_status=answer
        )
    )

    assert day_door.replies == [
        {
            "user_id": OWNER,
            "event_id": "meeting-1",
            "calendar_id": "primary",
            "response_status": answer,
            "time_zone": "UTC",
            "accept_conflicts": True,
            "allow_change": True,
        }
    ]
    assert result["calendar"] == answer and result["email"] == "not_sent"
    assert day_door.days[-1]["include_hidden_invitations"] is True


async def test_a_second_answer_uses_the_name_the_first_read_saved(day_door):
    for answer in ("declined", "accepted"):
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
    for name in ("meeting_response", "invitation_response", "invitation_offer"):
        assert f"api.routes.one.pod_calendar_invitations.pod_actions_calendar_{name}" in limited
