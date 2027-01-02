"""Guests hear once about a change they can see, and never about anything else."""

from __future__ import annotations

import pytest

from hushh_mcp.services.google_connection_service import GoogleConnectionError
from tests.services.test_calendar_undo import ARI, FIVE, ME, TITLE, change, gym, run
from tests.services.test_calendar_undo import calendar as calendar

KEEP = {"event_id": "gym", "time_zone": "Asia/Kolkata"}
SAME_TIME = {"start_at": "2099-10-01T10:30:00Z", "end_at": "2099-10-01T11:30:00Z"}
MEET = {
    "hangoutLink": "https://meet.google.com/abc-defg-hij",
    "conferenceData": {"conferenceSolution": {"key": {"type": "hangoutsMeet"}}},
}


@pytest.fixture
def sent(calendar):
    """Every write Google accepted, in order. Only one marked ``all`` emails anybody."""
    writes: list[dict] = []
    google = calendar.google.request

    async def request(**call):
        answer = await google(**call)
        if call["method"] != "GET":
            writes.append(
                {
                    "method": call["method"],
                    "body": call.get("payload"),
                    "tells": call["params"]["sendUpdates"],
                    "params": call["params"],
                }
            )
        return answer

    calendar._request = request
    return writes


def told(sent):
    return [(write["method"], write["tells"]) for write in sent]


async def test_a_booking_is_one_write_with_everything_in_it_and_repeats_add_none(calendar, sent):
    # A repeated phrase in a title is the owner's own text. It goes to Google exactly as typed.
    title = "Team sync Team sync Team sync"
    asked = {
        **TITLE,
        **FIVE,
        "title": title,
        "description": "Agenda",
        "location": "Room 4",
        "attendees": ["ari@example.com"],
        "reminder_minutes": [10],
    }
    review, created = await change(calendar, "create", **asked)
    assert created["guests_notified"] is True and created["dispatch_state"] == "sent"
    assert "undo" not in created and created["affordances"]["allow_undo"] is False
    assert told(sent) == [("POST", "all")]
    assert sent[0]["params"] == {"sendUpdates": "all", "conferenceDataVersion": 1}
    body = sent[0]["body"]
    assert (body["summary"], body["description"], body["location"]) == (title, "Agenda", "Room 4")
    assert body["attendees"] == [{"email": "ari@example.com"}]
    assert body["reminders"]["overrides"] == [{"method": "popup", "minutes": 10}]
    assert body["start"]["timeZone"] == body["end"]["timeZone"] == "Asia/Kolkata"
    assert body["conferenceData"]["createRequest"]["requestId"]
    # A second tap has nothing left to run, and the same booking reviewed again finds the first.
    with pytest.raises(GoogleConnectionError):
        await run(calendar, review["proposal_id"])
    _, again = await change(calendar, "create", **asked)
    assert again["event"]["id"] == body["id"]
    assert "guests_notified" not in again and again["dispatch_state"] != "sent"
    assert "undo" not in again and again["affordances"]["allow_undo"] is False
    assert told(sent) == [("POST", "all")]


async def test_a_move_tells_guests_once_and_the_same_move_again_is_silent(calendar, sent):
    gym(calendar, attendees=[ME, ARI])
    _, moved = await change(calendar, "reschedule", **KEEP, **FIVE)
    assert told(sent) == [("PATCH", "all")]
    assert sent[0]["body"].keys() == {"start", "end"}
    # Once Google accepts a guest-notifying write, Undo is no longer offered.
    assert "undo" not in moved
    assert moved["dispatch_state"] == "sent" and moved["guests_notified"] is True
    assert moved["affordances"]["allow_undo"] is False
    _, again = await change(calendar, "reschedule", **KEEP, **FIVE)
    assert again["status"] == "confirmed" and again["event"]["id"] == "gym"
    assert "undo" not in again and "guests_notified" not in again
    assert told(sent) == [("PATCH", "all")]


@pytest.mark.parametrize(
    "asked, event",
    [
        (SAME_TIME, {}),
        ({**SAME_TIME, "title": "Gym", "location": "Fit Club"}, {}),
        ({"description": ""}, {"description": None}),
        ({"add_meet_link": True}, MEET),
        ({"add_attendees": ["ari@example.com"]}, {}),
        ({"add_reminder_minutes": [5]}, {}),
        (
            {"start_at": "2099-10-01T00:00:00+05:30", "end_at": "2099-10-02T00:00:00+05:30"},
            {"start": {"date": "2099-10-01"}, "end": {"date": "2099-10-02"}},
        ),
    ],
)
async def test_an_edit_that_changes_nothing_never_reaches_google(calendar, sent, asked, event):
    gym(calendar, attendees=[ME, ARI], **event)
    _, done = await change(calendar, "reschedule", **KEEP, **asked)
    assert done["status"] == "confirmed"
    assert sent == [] and calendar.google.mailed == []


async def test_the_owners_own_reminder_is_saved_without_telling_guests(calendar, sent):
    gym(calendar, attendees=[ME, ARI])
    _, done = await change(calendar, "reschedule", **KEEP, add_reminder_minutes=[30])
    assert told(sent) == [("PATCH", "none")] and sent[0]["body"].keys() == {"reminders"}
    # Any event with guests offers no post-dispatch Undo (even when silent to guests).
    assert "undo" not in done
    assert done["affordances"]["allow_undo"] is False

    # A guestless private event keeps Undo and puts its reminder back silently.
    gym(calendar)
    _, private_done = await change(calendar, "reschedule", **KEEP, add_reminder_minutes=[30])
    assert private_done["affordances"]["allow_undo"] is True
    assert private_done["undo"]["tells_guests"] is False
    await run(calendar, private_done["undo"]["proposal_id"])
    assert told(sent) == [("PATCH", "none")] * 3
    assert calendar.google.events["gym"]["reminders"]["overrides"] == [
        {"method": "popup", "minutes": 5}
    ]


@pytest.mark.parametrize(
    "asked",
    [
        {**SAME_TIME, "end_at": "2099-10-01T11:45:00Z"},
        {"title": "Swim"},
        {"location": "Pool"},
        {"description": "Arm day"},
        {"add_attendees": ["bo@example.com"]},
        {"remove_attendees": ["ari@example.com"]},
        {"add_meet_link": True},
        {"title": "Swim", "add_reminder_minutes": [30]},
    ],
)
async def test_every_change_a_guest_can_see_tells_them_exactly_once(calendar, sent, asked):
    gym(calendar, attendees=[ME, ARI])
    await change(calendar, "reschedule", **KEEP, **asked)
    assert told(sent) == [("PATCH", "all")]
    assert "start" in sent[0]["body"] or "start_at" not in asked


async def test_the_first_guest_added_to_a_meeting_gets_the_invitation(calendar, sent):
    gym(calendar)
    await change(calendar, "reschedule", **KEEP, add_attendees=["ari@example.com"])
    assert told(sent) == [("PATCH", "all")]


async def test_a_cancel_notifies_guests_once_without_a_reverse(calendar, sent):
    gym(calendar, attendees=[ME, ARI])
    review, done = await change(calendar, "cancel", event_id="gym")
    assert "undoable" not in review
    assert "undo" not in done
    assert done["dispatch_state"] == "sent" and done["guests_notified"] is True
    assert done["affordances"]["allow_undo"] is False
    assert told(sent) == [("DELETE", "all")]


async def test_an_event_with_no_guests_never_asks_google_to_email_anyone(calendar, sent):
    gym(calendar, attendees=[ME])
    await change(calendar, "create", **TITLE, **FIVE)
    await change(calendar, "reschedule", **KEEP, **FIVE)
    await change(calendar, "cancel", event_id="gym")
    assert told(sent) == [("POST", "none"), ("PATCH", "none"), ("DELETE", "none")]


async def test_leaving_someone_elses_meeting_still_tells_them(calendar, sent):
    # Google can hide the other guests, so the organizer is the only sign anyone is waiting.
    gym(calendar, attendees=[{**ME, "organizer": False}], organizer={"email": "bo@example.com"})
    await change(calendar, "cancel", event_id="gym")
    assert told(sent) == [("DELETE", "all")]


async def test_a_change_the_owner_asked_to_keep_quiet_stays_quiet(calendar, sent):
    gym(calendar, attendees=[ME, ARI])
    await change(calendar, "reschedule", **KEEP, **FIVE, send_updates=False)
    assert told(sent) == [("PATCH", "none")]
