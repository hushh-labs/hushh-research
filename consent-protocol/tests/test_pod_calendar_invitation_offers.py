"""A private agent's email draft, offered time, holds and withdrawal, on the owner's own session."""

from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from api.routes.one import pod_calendar_invitations as doors
from hushh_mcp.services.google_connection_contract import GoogleConnectionError
from tests.services.test_pod_calendar_holds import FakeGoogle
from tests.test_pod_calendar_invitations import ACCOUNT, DAY, OWNER, WINDOW, _digest, _Schedule

OFFER_DAY = (datetime.fromisoformat(f"{DAY}T00:00:00+00:00") + timedelta(days=1)).date().isoformat()
OFFER = {"offer_start": f"{OFFER_DAY}T15:00:00+00:00", "offer_end": f"{OFFER_DAY}T15:30:00+00:00"}


class _OfferSchedule(_Schedule):
    def __init__(self, google):
        super().__init__()
        self.google, self.busy, self.decline_fails = google, [], False
        self.google.events["invite-1"] = {"id": "invite-1", "status": "confirmed"}

    async def _read_binding(self, user_id):
        return ("binding",)

    async def _proposed_time(self, *, user_id, date, time_zone, start_time, end_time):
        self.proposed = (date, time_zone, start_time, end_time)
        return {
            "start_at": f"{date}T{start_time}:00Z",
            "end_at": f"{date}T{end_time}:00Z",
            "duration_minutes": 30,
            "conflicts": self.busy,
        }

    async def respond_direct(self, **kwargs):
        if self.decline_fails:
            raise GoogleConnectionError("down", status_code=503, reason_code="calendar_unavailable")
        return await super().respond_direct(**kwargs)


@pytest.fixture
def served(monkeypatch):
    google = FakeGoogle()
    google.connections = SimpleNamespace(
        require_current=lambda: SimpleNamespace(account_subject=ACCOUNT)
    )
    schedule = _OfferSchedule(google)
    monkeypatch.setattr(doors, "_schedule", lambda _account_id: (google, schedule))

    async def admitted(_door):
        return OWNER

    monkeypatch.setattr(doors, "_admit_act", admitted)
    monkeypatch.setattr(doors, "_admit", admitted)
    schedule.composed = []

    async def compose(**kwargs):
        schedule.composed.append(kwargs)
        return SimpleNamespace(
            reason="I have another commitment.",
            subject="Another time for Design review",
            body="Hi Maya,\n\nI have another commitment, so I can't make that time.",
        )

    monkeypatch.setattr(
        "hushh_mcp.services.calendar_response_writer.compose_calendar_response", compose
    )
    return SimpleNamespace(google=google, schedule=schedule)


def _offer(**over):
    return doors.InvitationOffer(
        **WINDOW, id=_digest(), reason="I have another commitment.", **OFFER, **over
    )


async def test_the_draft_is_the_organizers_email_written_from_one_line_and_names_no_one_else(
    served,
):
    draft = await doors.run_invitation_draft(
        doors.InvitationDraft(**WINDOW, id=_digest(), reason="I have another commitment.")
    )
    assert draft == {
        "recipient": "maya@example.com",
        "subject": "Another time for Design review",
        "body": "Hi Maya,\n\nI have another commitment, so I can't make that time.",
        "reason": "I have another commitment.",
        "hold_hours": None,
    }
    (call,) = served.schedule.composed
    assert call["organizer_name"] == "Maya Desai" and call["offer_times"] is False
    assert call["title"] == "Design review" and call["reason"] == "I have another commitment."
    # The guest list and the other invitation never reach the writer.
    assert "guest-one" not in str(call) and "invite-2" not in str(call)


async def test_an_offer_draft_states_the_exact_time_and_the_hold_in_the_same_words_as_the_hub(
    served,
):
    draft = await doors.run_invitation_draft(
        doors.InvitationDraft(**WINDOW, id=_digest(), reason="I have another commitment.", **OFFER)
    )
    assert "Proposed time: " in draft["body"] and "(UTC), 30 minutes." in draft["body"]
    assert "Please confirm and update your invitation." in draft["body"]
    assert "I am holding this time for 24 hours." in draft["body"] and draft["hold_hours"] == 24
    assert served.schedule.composed[0]["offer_times"] is True


async def test_a_draft_needs_a_known_invitation_with_an_organizer_and_a_sensible_offer(served):
    with pytest.raises(HTTPException) as unknown:
        await doors.run_invitation_draft(doors.InvitationDraft(**WINDOW, id="e" * 64, reason="x"))
    assert unknown.value.status_code == 404
    # The owner types both ends, so the length is theirs to set, within reason.
    for nonsense in (
        {"offer_start": f"{OFFER_DAY}T15:00:00+00:00", "offer_end": f"{OFFER_DAY}T15:03:00+00:00"},
        {"offer_start": f"{OFFER_DAY}T08:00:00+00:00", "offer_end": f"{OFFER_DAY}T21:00:00+00:00"},
    ):
        with pytest.raises(HTTPException) as refused:
            await doors.run_invitation_draft(
                doors.InvitationDraft(**WINDOW, id=_digest(), reason="x", **nonsense)
            )
        assert refused.value.status_code == 422
    longer = await doors.run_invitation_draft(
        doors.InvitationDraft(
            **WINDOW,
            id=_digest(),
            reason="x",
            offer_start=f"{OFFER_DAY}T15:00:00+00:00",
            offer_end=f"{OFFER_DAY}T15:45:00+00:00",
        )
    )
    assert "(UTC), 45 minutes." in longer["body"]
    with pytest.raises(Exception):  # noqa: B017 - pydantic: both ends or neither
        doors.InvitationDraft(**WINDOW, id=_digest(), reason="x", offer_start=OFFER["offer_start"])


async def test_an_offer_holds_the_time_then_declines_with_the_owners_reason(served):
    result = await doors.run_invitation_offer(_offer())
    assert result["calendar"] == "declined" and result["email"] == "not_sent"
    assert result["hold"]["state"] == "active" and result["hold"]["invitation"] == {"id": _digest()}
    assert result["hold"]["start_at"] == f"{OFFER_DAY}T15:00:00Z"
    (event,) = [e for e in served.google.events.values() if e.get("summary")]
    assert event["summary"] == "Hold: Design review" and "attendees" not in event
    (reply,) = served.schedule.replies
    assert (
        reply["response_status"] == "declined" and reply["reason"] == "I have another commitment."
    )
    assert reply["event_id"] == "invite-1" and reply["calendar_id"] == "primary"
    # The time was checked in the owner's zone on the day it falls on.
    assert served.schedule.proposed == (OFFER_DAY, "UTC", "15:00", "15:30")


async def test_a_time_the_owner_lengthens_is_held_as_typed(served):
    """Typed Ends: a 45 minute offer for a 30 minute invitation is held for exactly that long."""
    longer = {
        "offer_start": f"{OFFER_DAY}T15:00:00+00:00",
        "offer_end": f"{OFFER_DAY}T15:45:00+00:00",
    }
    result = await doors.run_invitation_offer(
        doors.InvitationOffer(**WINDOW, id=_digest(), reason="Needs longer.", **longer)
    )
    assert result["calendar"] == "declined" and result["hold"]["state"] == "active"
    assert result["hold"]["start_at"] == f"{OFFER_DAY}T15:00:00Z"
    assert result["hold"]["end_at"] == f"{OFFER_DAY}T15:45:00Z"
    assert served.schedule.proposed == (OFFER_DAY, "UTC", "15:00", "15:45")


async def test_a_busy_offered_time_is_refused_before_anything_is_held_or_declined(served):
    served.schedule.busy = [{"title": "Client call"}]
    with pytest.raises(HTTPException) as busy:
        await doors.run_invitation_offer(_offer())
    assert busy.value.status_code == 409
    assert served.schedule.replies == []
    assert [e for e in served.google.events.values() if e.get("summary")] == []


async def test_a_decline_that_fails_releases_the_hold_so_nothing_is_reserved_for_an_offer_not_made(
    served,
):
    served.schedule.decline_fails = True
    with pytest.raises(HTTPException):
        await doors.run_invitation_offer(_offer())
    assert [e for e in served.google.events.values() if e.get("summary")] == []


async def test_an_offer_needs_an_open_invitation_and_a_sensible_time_in_the_future(
    served,
):
    async def refused(offer):
        with pytest.raises(HTTPException) as error:
            await doors.run_invitation_offer(offer)
        return error.value.status_code

    answered = doors.InvitationOffer(**WINDOW, id=_digest("invite-2"), **OFFER)
    assert await refused(answered) == 409
    too_short = {
        "offer_start": f"{OFFER_DAY}T15:00:00+00:00",
        "offer_end": f"{OFFER_DAY}T15:03:00+00:00",
    }
    too_long = {
        "offer_start": f"{OFFER_DAY}T08:00:00+00:00",
        "offer_end": f"{OFFER_DAY}T21:00:00+00:00",
    }
    assert await refused(doors.InvitationOffer(**WINDOW, id=_digest(), **too_short)) == 422
    assert await refused(doors.InvitationOffer(**WINDOW, id=_digest(), **too_long)) == 422
    past = {"offer_start": "2020-01-01T10:00:00+00:00", "offer_end": "2020-01-01T10:30:00+00:00"}
    assert await refused(doors.InvitationOffer(**WINDOW, id=_digest(), **past)) == 422
    assert await refused(doors.InvitationOffer(**WINDOW, id="e" * 64, **OFFER)) == 404
    assert served.schedule.replies == []


async def test_the_holds_door_lists_what_is_open_and_the_release_door_takes_one_back(served):
    await doors.run_invitation_offer(_offer())
    listed = await doors.run_holds(doors.HoldsRead())
    assert listed["enabled"] is True and listed["hold_hours"] == 24
    (hold,) = listed["holds"]
    assert hold["state"] == "active" and hold["invitation"] == {"id": _digest()}
    released = await doors.run_hold_release(doors.HoldRelease(hold_id=hold["hold_id"]))
    assert released["hold"]["state"] == "released"
    assert (await doors.run_holds(doors.HoldsRead()))["holds"] == []
    with pytest.raises(Exception):  # noqa: B017 - pydantic: a hold id, nothing else
        doors.HoldRelease(hold_id="../primary")
