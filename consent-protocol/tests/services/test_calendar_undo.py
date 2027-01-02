"""One tap puts a Calendar change back, once, and only if nobody touched the event since."""

from __future__ import annotations

import copy
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from urllib.parse import unquote

import pytest

from hushh_mcp.services.google_calendar_service import GoogleCalendarService
from hushh_mcp.services.google_connection_service import GoogleConnectionError

BINDING = ("owner", "calendar", "sub", "at", "rev", "grant")
ME = {"email": "me@example.com", "self": True, "organizer": True, "responseStatus": "accepted"}
ARI = {"email": "ari@example.com", "responseStatus": "accepted"}


class Google:
    """Just enough of the Calendar API: versions, sent mail, and Google's own late edits."""

    def __init__(self):
        self.events: dict[str, dict] = {}
        self.mailed: list[str] = []
        self.version = 0
        self.writes: list[str] = []

    def put(self, event):
        self.version += 1
        self.events[event["id"]] = {**event, "etag": f'"{self.version}"'}
        return copy.deepcopy(self.events[event["id"]])

    async def request(self, *, method, path, params=None, headers=None, payload=None, **_):
        name = unquote(path.rsplit("/", 1)[-1])
        if method == "POST":
            self.writes.append("create")
            if name != "events" or payload["id"] in self.events:
                raise GoogleConnectionError(
                    "x", status_code=409, reason_code="calendar_event_exists"
                )
            event = {**payload, "status": "confirmed", "organizer": {"self": True}}
            self._mail(event, params)
            return self.put(event)
        if name == "events":
            return {"timeZone": "Asia/Kolkata"}
        event = self.events[name]
        if method == "GET":
            return copy.deepcopy(event)
        if headers["If-Match"] != event["etag"]:
            raise GoogleConnectionError("x", status_code=412)
        self.writes.append(method.lower())
        self._mail(event, params)
        if method == "DELETE":
            self.put({**event, "status": "cancelled"})
            return {}
        self._mail(payload, params)
        return self.put({**event, **payload})

    def _mail(self, event, params):
        if params["sendUpdates"] == "all":
            others = [a["email"] for a in event.get("attendees") or [] if not a.get("self")]
            self.mailed = sorted({*self.mailed, *others})


class Reviews:
    def __init__(self):
        self.held: dict[str, dict] = {}
        self.issued = 0

    async def purge(self, **_):
        return None

    async def issue(self, *, user_id, action, plan, expected_etag):
        self.issued += 1
        name = f"gcal_{self.issued:024d}"
        self.held[name] = {"action": action, "plan": plan, "expected_event_etag": expected_etag}
        return name, datetime.now(UTC) + timedelta(minutes=10)

    async def claim(self, *, user_id, proposal_id):
        return self.held.pop(proposal_id, None)

    async def finish(self, **_):
        return None

    forget_executed = finish


async def _async(value):
    return value


@pytest.fixture
def calendar():
    connections = SimpleNamespace(
        account_id="default",
        access_token=lambda **_: _async("token"),
        read_grant_binding=lambda **_: _async(BINDING),
        has_service_scope=lambda **_: _async(False),
    )
    service = GoogleCalendarService(db=SimpleNamespace(), connections=connections)
    service.google = Google()
    service.proposals = Reviews()
    service._request = service.google.request
    service.busy = []
    service._find_conflicts = lambda **_: _async(list(service.busy))
    return service


async def change(calendar, action, **payload):
    review = await calendar.propose(user_id="me", action=action, payload=payload, offer_undo=True)
    return review, await run(calendar, review["proposal_id"])


async def run(calendar, proposal_id):
    return await calendar.execute(user_id="me", proposal_id=proposal_id, client_review_contract=1)


def gym(calendar, **extra):
    return calendar.google.put(
        {
            "id": "gym",
            "status": "confirmed",
            "summary": "Gym",
            "description": "Leg day",
            "location": "Fit Club",
            "visibility": "private",
            "organizer": {"self": True},
            "start": {"dateTime": "2099-10-01T16:00:00+05:30", "timeZone": "Asia/Kolkata"},
            "end": {"dateTime": "2099-10-01T17:00:00+05:30", "timeZone": "Asia/Kolkata"},
            "reminders": {"useDefault": False, "overrides": [{"method": "popup", "minutes": 5}]},
            **extra,
        }
    )


FIVE = {"start_at": "2099-10-01T17:00:00+05:30", "end_at": "2099-10-01T18:00:00+05:30"}
TITLE = {"title": "Gym", "time_zone": "Asia/Kolkata"}


async def test_a_legacy_guest_undo_cannot_dispatch_during_rollout(calendar):
    """Stale signed proposals must be refused before a second guest email."""
    gym(calendar, attendees=[ME, ARI])
    review = await calendar.propose(user_id="me", action="cancel", payload={"event_id": "gym"})
    calendar.proposals.held[review["proposal_id"]]["plan"]["undo_of"] = "old"
    with pytest.raises(GoogleConnectionError) as exc:
        await run(calendar, review["proposal_id"])
    assert exc.value.reason_code == "calendar_undo_not_allowed"
    assert not calendar.google.writes


async def test_undo_takes_a_new_event_off_even_after_google_edits_it_itself(calendar):
    review, done = await change(calendar, "create", **TITLE, **FIVE)
    assert review["undoable"] is True
    undo = done["undo"]
    assert (undo["action"], undo["tells_guests"]) == ("cancel", False)
    # Google finishes the Meet link a moment later and gives the event a new version.
    calendar.google.put(calendar.google.events[done["event"]["id"]])
    assert done["event"]["etag"] != calendar.google.events[done["event"]["id"]]["etag"]
    result = await run(calendar, undo["proposal_id"])
    assert calendar.google.events[done["event"]["id"]]["status"] == "cancelled"
    # An undo is the end of it, and a second tap finds nothing left to run.
    assert "undo" not in result
    with pytest.raises(GoogleConnectionError):
        await run(calendar, undo["proposal_id"])
    assert calendar.google.writes == ["create", "delete"]


async def test_undo_moves_an_event_back_and_leaves_the_rest_alone(calendar):
    before = gym(calendar)
    review, done = await change(
        calendar, "reschedule", event_id="gym", time_zone="Asia/Kolkata", title="Swim", **FIVE
    )
    assert review["undoable"] is True
    moved = calendar.google.events["gym"]
    assert (moved["summary"], moved["start"]["dateTime"][11:13]) == ("Swim", "11")
    # The old time was free before, so what is there now does not block putting it back.
    calendar.busy = [{"id": "other", "etag": '"9"', "start": {}, "end": {}}]
    await run(calendar, done["undo"]["proposal_id"])
    after = calendar.google.events["gym"]
    assert after["summary"] == "Gym" and after["description"] == "Leg day"
    assert datetime.fromisoformat(after["start"]["dateTime"]) == datetime.fromisoformat(
        before["start"]["dateTime"]
    )


async def test_an_all_day_event_goes_back_to_its_own_days(calendar):
    gym(calendar, start={"date": "2099-10-01"}, end={"date": "2099-10-02"})
    _, done = await change(
        calendar,
        "reschedule",
        event_id="gym",
        time_zone="Asia/Kolkata",
        start_at="2099-10-05T00:00:00+05:30",
        end_at="2099-10-06T00:00:00+05:30",
    )
    assert calendar.google.events["gym"]["start"] == {"date": "2099-10-05"}
    await run(calendar, done["undo"]["proposal_id"])
    assert calendar.google.events["gym"]["start"] == {"date": "2099-10-01"}


async def test_a_cancelled_event_can_be_booked_again_with_everything_it_had(calendar):
    gym(calendar)
    _, done = await change(calendar, "cancel", event_id="gym")
    assert done["undo"]["action"] == "create"
    booked = (await run(calendar, done["undo"]["proposal_id"]))["event"]
    event = calendar.google.events[booked["id"]]
    assert booked["id"] != "gym" and event["status"] == "confirmed"
    assert (event["summary"], event["description"]) == ("Gym", "Leg day")
    # A private event must not come back visible to everyone who can see the calendar.
    assert event["visibility"] == "private"
    assert event["reminders"]["overrides"] == [{"method": "popup", "minutes": 5}]
    assert "conferenceData" not in event


async def test_an_event_one_booked_can_be_cancelled_and_booked_again(calendar):
    _, made = await change(calendar, "create", **TITLE, **FIVE)
    first = made["event"]["id"]
    _, done = await change(calendar, "cancel", event_id=first)
    booked = (await run(calendar, done["undo"]["proposal_id"]))["event"]
    # The cancelled event still holds its id at Google, so the new one needs its own.
    assert booked["id"] != first
    assert calendar.google.events[booked["id"]]["status"] == "confirmed"


async def test_an_event_changed_since_is_not_overwritten(calendar):
    gym(calendar)
    _, done = await change(calendar, "reschedule", event_id="gym", time_zone="Asia/Kolkata", **FIVE)
    calendar.google.put({**calendar.google.events["gym"], "summary": "Gym with Bo"})
    with pytest.raises(GoogleConnectionError) as refused:
        await run(calendar, done["undo"]["proposal_id"])
    assert refused.value.reason_code == "calendar_undo_out_of_date"
    assert calendar.google.events["gym"]["summary"] == "Gym with Bo"


async def test_an_undo_says_when_it_will_email_guests(calendar):
    gym(calendar, attendees=[ME, ARI])
    review, done = await change(
        calendar, "reschedule", event_id="gym", time_zone="Asia/Kolkata", **FIVE
    )
    assert "undoable" not in review
    assert "undo" not in done
    assert done["dispatch_state"] == "sent"
    assert done["affordances"]["allow_undo"] is False

    quiet_review, quiet_done = await change(calendar, "cancel", event_id="gym", send_updates=False)
    assert "undoable" not in quiet_review
    assert "undo" not in quiet_done
    assert quiet_done["affordances"]["allow_undo"] is False


@pytest.mark.parametrize(
    "extra",
    [
        {"attachments": [{"fileId": "f"}]},
        {"conferenceData": {"conferenceSolution": {"key": {"type": "addOn"}}}},
        {"organizer": {"email": "boss@example.com"}},
        {"eventType": "focusTime"},
        {"description": "x" * 8001},
    ],
)
async def test_a_cancel_that_could_not_be_put_back_says_so(calendar, extra):
    gym(calendar, **extra)
    review, done = await change(calendar, "cancel", event_id="gym")
    assert "undoable" not in review and "undo" not in done


async def test_the_change_still_succeeds_when_no_undo_can_be_kept(calendar, monkeypatch):
    gym(calendar)
    review = await calendar.propose(
        user_id="me", action="cancel", payload={"event_id": "gym"}, offer_undo=True
    )

    async def broken(**_):
        raise RuntimeError("store is down")

    monkeypatch.setattr(calendar.proposals, "issue", broken)
    done = await run(calendar, review["proposal_id"])
    assert done["status"] == "confirmed" and "undo" not in done


async def test_only_chat_asks_for_an_undo(calendar):
    gym(calendar)
    review = await calendar.propose(user_id="me", action="cancel", payload={"event_id": "gym"})
    assert "undoable" not in review
    assert "undo" not in await run(calendar, review["proposal_id"])


def test_cancelling_a_secondary_calendar_event_suppresses_book_again_undo():
    from hushh_mcp.services import calendar_undo

    private_event = {
        "id": "team-1",
        "status": "confirmed",
        "summary": "Team Solo Hold",
        "organizer": {"self": True},
        "attendees": [],
        "start": {"dateTime": "2099-10-01T16:00:00+05:30", "timeZone": "Asia/Kolkata"},
        "end": {"dateTime": "2099-10-01T17:00:00+05:30", "timeZone": "Asia/Kolkata"},
    }
    assert calendar_undo.can_be_undone("cancel", {"calendar_id": "primary"}, private_event) is True
    assert (
        calendar_undo.can_be_undone(
            "cancel", {"calendar_id": "team@group.calendar.google.com"}, private_event
        )
        is False
    )
    affordances, _ = calendar_undo.settled_execution_affordances(
        action="cancel",
        plan={"calendar_id": "team@group.calendar.google.com", "offer_undo": True},
        before=private_event,
        after={"id": "team-1", "status": "cancelled"},
        dispatched_to_guests=False,
    )
    assert affordances.allow_undo is False
    assert affordances.rendered_actions == ()


async def test_active_cancellation_requires_a_named_review_and_rechecks_at_dispatch(
    calendar, monkeypatch
):
    """A generic request or an old confirmation cannot cancel a meeting that has started."""
    from hushh_mcp.services import google_calendar_booking as booking

    now = datetime.now(UTC)
    gym(
        calendar,
        start={"dateTime": (now - timedelta(minutes=5)).isoformat()},
        end={"dateTime": (now + timedelta(minutes=40)).isoformat()},
    )
    args = dict(user_id="me", action="cancel", payload={"event_id": "gym"}, offer_undo=True)
    with pytest.raises(GoogleConnectionError) as exc:
        await calendar.propose(**args, owner_cancel_messages=("Cancel my meeting",))
    assert exc.value.reason_code == "calendar_meeting_in_progress"
    named = await calendar.propose(**args, owner_cancel_messages=("Cancel Gym, please",))
    assert named["plan"]["active_cancel_reviewed"] is True

    class Early(datetime):
        @classmethod
        def now(cls, tz=None):
            return now - timedelta(hours=1)

    with monkeypatch.context() as earlier:
        earlier.setattr(booking, "datetime", Early)
        earlier.setattr(booking.guest_notice, "datetime", Early)
        old = await calendar.propose(**args)
    with pytest.raises(GoogleConnectionError) as exc:
        await run(calendar, old["proposal_id"])
    assert exc.value.reason_code == "calendar_meeting_in_progress"
    assert not calendar.google.writes
    await run(calendar, named["proposal_id"])
    assert calendar.google.writes == ["delete"]
