"""A private agent's holds: the marked Calendar event is the whole record."""

from __future__ import annotations

from copy import deepcopy
from datetime import UTC, datetime, timedelta
from urllib.parse import unquote

import pytest

from hushh_mcp.services.calendar_holds import HOLD_MARKER, organizer_digest
from hushh_mcp.services.google_connection_contract import GoogleConnectionError
from hushh_mcp.services.pod_calendar_holds import HOLD_KIND, PodCalendarHolds

NOW = datetime(2030, 10, 14, 9, 0, tzinfo=UTC)
START, END = "2030-10-15T11:00:00Z", "2030-10-15T11:30:00Z"


def _missing():
    return GoogleConnectionError("nf", status_code=404, reason_code="calendar_not_found")


class FakeGoogle:
    """Just enough of Calendar: events by id, a private-property filter, and a time listing."""

    def __init__(self):
        self.events: dict[str, dict] = {}
        self.log: list[tuple[str, str, dict | None]] = []

    async def _request(self, *, user_id, method, path, access, params=None, payload=None, **_):
        self.log.append((method, path, params))
        parts = path.strip("/").split("/")
        event_id = unquote(parts[3]) if len(parts) > 3 else None
        if method == "GET" and event_id is None:
            key, _, value = (params or {})["privateExtendedProperty"].partition("=")
            return {
                "items": [
                    deepcopy(e)
                    for e in self.events.values()
                    if e.get("extendedProperties", {}).get("private", {}).get(key) == value
                ]
            }
        if method == "GET":
            if event_id not in self.events:
                raise _missing()
            return deepcopy(self.events[event_id])
        if method == "POST":
            assert params == {"sendUpdates": "none"}
            if payload["id"] in self.events:
                raise GoogleConnectionError(
                    "x", status_code=409, reason_code="calendar_event_exists"
                )
            self.events[payload["id"]] = deepcopy(payload)
            return deepcopy(payload)
        if method == "DELETE":
            assert params == {"sendUpdates": "none"}
            if event_id not in self.events:
                raise _missing()
            del self.events[event_id]
            return {}
        raise AssertionError(method)

    async def list_events(self, *, user_id, start_at, end_at, calendar_id, max_results, **_):
        return {
            "events": [
                e
                for e in self.events.values()
                if not e.get("extendedProperties", {}).get("private")
            ]
        }


def _holds(google: FakeGoogle, now: datetime = NOW) -> PodCalendarHolds:
    return PodCalendarHolds(calendar=google, account="acct", clock=lambda: now)


async def _place(holds: PodCalendarHolds, **over):
    args = dict(
        user_id="owner",
        invitation="a" * 64,
        source_calendar_id="primary",
        source_event_id="src",
        organizer_email="maya@example.test",
        title="Design review",
        start_at=START,
        end_at=END,
        time_zone="UTC",
        binding=("b",),
    )
    return await holds.place(**{**args, **over})


async def test_a_hold_is_one_private_busy_event_with_no_guests_and_nothing_is_mailed():
    google = FakeGoogle()
    hold = await _place(_holds(google))
    (event,) = google.events.values()
    assert event["summary"] == "Hold: Design review" and event["visibility"] == "private"
    assert event["transparency"] == "opaque" and "attendees" not in event
    private = event["extendedProperties"]["private"]
    assert private[HOLD_MARKER] == event["id"] == hold["hold_id"] and private[HOLD_KIND] == "1"
    # The organizer is kept only as a digest; no address, no message.
    assert private["hushhHoldOrganizer"] == organizer_digest("maya@example.test")
    assert "maya@example.test" not in str(event)
    assert hold["state"] == "active" and hold["invitation"] == {"id": "a" * 64}
    assert hold["start_at"] == START and hold["end_at"] == END


async def test_asking_twice_for_the_same_offer_reads_the_first_back_and_never_makes_a_second():
    google = FakeGoogle()
    first = await _place(_holds(google))
    second = await _place(_holds(google))
    assert second["hold_id"] == first["hold_id"] and len(google.events) == 1
    assert [m for m, *_ in google.log].count("POST") == 1


async def test_a_second_time_for_the_same_invitation_must_wait_for_the_first_to_be_withdrawn():
    google = FakeGoogle()
    await _place(_holds(google))
    with pytest.raises(GoogleConnectionError) as refused:
        await _place(_holds(google), start_at="2030-10-15T12:00:00Z", end_at="2030-10-15T12:30:00Z")
    assert refused.value.reason_code == "calendar_hold_exists" and len(google.events) == 1


async def test_a_hold_that_google_does_not_show_exactly_is_not_reported_as_held():
    google = FakeGoogle()
    original = google._request

    async def wrong(**kwargs):
        event = await original(**kwargs)
        if kwargs["method"] == "POST":
            event["attendees"] = [{"email": "someone@example.test"}]
        return event

    google._request = wrong  # type: ignore[method-assign]
    with pytest.raises(GoogleConnectionError) as refused:
        await _place(_holds(google))
    assert refused.value.reason_code == "calendar_hold_unconfirmed"


async def test_withdrawing_removes_only_the_hold_that_carries_its_own_marker():
    google = FakeGoogle()
    holds = _holds(google)
    hold = await _place(holds)
    google.events["other"] = {
        "id": "other",
        "summary": "Real meeting",
        "start": {"dateTime": START},
        "end": {"dateTime": END},
    }
    with pytest.raises(GoogleConnectionError) as foreign:
        await holds.release(user_id="owner", hold_id="other", reason="withdrawn", binding=("b",))
    assert foreign.value.reason_code == "calendar_hold_not_found" and "other" in google.events
    closed = await holds.release(
        user_id="owner", hold_id=hold["hold_id"], reason="withdrawn", binding=("b",)
    )
    assert closed["state"] == "released" and hold["hold_id"] not in google.events
    again = await holds.release(
        user_id="owner", hold_id=hold["hold_id"], reason="withdrawn", binding=("b",)
    )
    assert again["state"] == "released"


async def test_an_expired_hold_is_removed_when_the_holds_are_read():
    google = FakeGoogle()
    await _place(_holds(google))
    later = NOW + timedelta(hours=25)
    open_holds = await _holds(google, later).reconcile(user_id="owner", binding=("b",))
    assert open_holds == [] and google.events == {}


async def test_a_hold_stays_while_the_organizer_has_not_answered():
    google = FakeGoogle()
    google.events["src"] = {"id": "src", "status": "confirmed"}
    await _place(_holds(google))
    open_holds = await _holds(google).reconcile(user_id="owner", binding=("b",))
    assert [hold["state"] for hold in open_holds] == ["active"] and len(google.events) == 2


async def test_a_hold_is_released_when_the_organizer_cancels_the_invitation_it_was_for():
    google = FakeGoogle()
    google.events["src"] = {"id": "src", "status": "cancelled"}
    await _place(_holds(google))
    assert await _holds(google).reconcile(user_id="owner", binding=("b",)) == []
    assert list(google.events) == ["src"]
    # An invitation that no longer exists at all reads the same way.
    other = FakeGoogle()
    await _place(_holds(other))
    assert await _holds(other).reconcile(user_id="owner", binding=("b",)) == []


async def test_the_organizers_own_accepted_event_at_the_held_time_confirms_it_and_removes_the_hold():
    google = FakeGoogle()
    google.events["src"] = {"id": "src", "status": "confirmed"}
    await _place(_holds(google))
    google.events["moved"] = {
        "id": "moved",
        "status": "confirmed",
        "organizer": {"email": "Maya@Example.test"},
        "attendees": [{"self": True, "response_status": "accepted"}],
        "start": {"dateTime": START},
        "end": {"dateTime": END},
    }
    assert await _holds(google).reconcile(user_id="owner", binding=("b",)) == []
    # Only the confirming meeting remains: the owner has one meeting, not a meeting and a hold.
    assert sorted(google.events) == ["moved", "src"]
    # Someone else's event at the same time, or one the owner has not accepted, confirms nothing.
    stranger = FakeGoogle()
    stranger.events["src"] = {"id": "src", "status": "confirmed"}
    await _place(_holds(stranger))
    stranger.events["x"] = {
        "id": "x",
        "status": "confirmed",
        "organizer": {"email": "someone-else@example.test"},
        "attendees": [{"self": True, "response_status": "accepted"}],
        "start": {"dateTime": START},
        "end": {"dateTime": END},
    }
    assert len(await _holds(stranger).reconcile(user_id="owner", binding=("b",))) == 1


async def test_new_holds_can_be_switched_off_without_stranding_existing_ones(monkeypatch):
    google = FakeGoogle()
    await _place(_holds(google))
    monkeypatch.setenv("CALENDAR_HOLDS_ENABLED", "false")
    with pytest.raises(GoogleConnectionError) as off:
        await _place(_holds(google), invitation="b" * 64)
    assert off.value.reason_code == "calendar_holds_disabled"
    # An existing hold is still readable and withdrawable while creation is off.
    (hold_id,) = list(google.events)
    closed = await _holds(google).release(
        user_id="owner", hold_id=hold_id, reason="withdrawn", binding=("b",)
    )
    assert closed["state"] == "released"
