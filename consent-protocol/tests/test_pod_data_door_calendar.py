"""The calendar data door: a keyless pod reads UPCOMING EVENTS through the hub.

Calendar is the third specialist wired through the pod data door (location, then
email). Before it, a calendar question on a user-owned pod hit the keyless DB
wall: the calendar tools read the person's OAuth token from the hub's vault, a
pod has no vault credential, and the turn degraded (and, on an older image,
502'd). These tests pin what makes the door safe and useful:

  * the projection is FAIL-CLOSED -- no event id, no description (dial-ins and
    private notes live there), no location, no attendee address, no link crosses;
  * the reader answers the EXPECTED "no live read" cases (not connected / needs
    reauth, which is also what an insufficient scope means to the person) with a
    coded marker, and lets configuration faults propagate;
  * the scope, the broker, the relay and the pod's specialist map agree on one
    name ("calendar") and one scope ("cap.calendar.events.view");
  * the pod's summary is built from titles and times only, and says where a
    change is made, because the door is read-only by construction.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from hushh_mcp.consent.scope_helpers import resolve_scope_to_enum
from hushh_mcp.one_adk import pod_data_door_specialist as pod_side
from hushh_mcp.services import pod_data_door as door
from hushh_mcp.services.google_connection_service import GoogleConnectionError

# ruff: noqa: S105,S106 -- fixture strings, not credentials


def _event(**overrides):
    base = {
        "id": "evt_abc123",
        "etag": '"33445566"',
        "title": "Board prep",
        "description": "Dial-in 555-0100, PIN 4242. Discuss the Acme term sheet.",
        "location": "12 Private Lane, Kirkland",
        "start": {"dateTime": "2026-09-03T09:00:00-07:00", "timeZone": "America/Los_Angeles"},
        "end": {"dateTime": "2026-09-03T10:00:00-07:00", "timeZone": "America/Los_Angeles"},
        "status": "confirmed",
        "attendees": [{"email": "cfo@corp.example", "response_status": "accepted"}],
        "html_link": "https://calendar.google.com/event?eid=secret",
        "updated": "2026-09-01T12:00:00Z",
    }
    base.update(overrides)
    return base


def _raw(**overrides):
    base = {"connected": True, "time_zone": "America/Los_Angeles", "events": [_event()]}
    base.update(overrides)
    return base


# -- projection: fail-closed egress ---------------------------------------------


def test_projection_keeps_only_title_times_status_and_all_day() -> None:
    p = door.project_calendar_state(_raw())
    assert p["connected"] is True and p["time_zone"] == "America/Los_Angeles"
    e = p["events"][0]
    assert e["title"] == "Board prep"
    assert e["start"] == {"dateTime": "2026-09-03T09:00:00-07:00"}, "zone name dropped"
    assert e["end"] == {"dateTime": "2026-09-03T10:00:00-07:00"}
    assert e["status"] == "confirmed" and e["all_day"] is False
    for leaked in ("id", "etag", "description", "location", "attendees", "html_link", "updated"):
        assert leaked not in e, f"{leaked} must be dropped by omission"
    assert set(e) == {"title", "start", "end", "status", "all_day"}


def test_projection_never_carries_an_address_or_link_anywhere() -> None:
    flat = repr(door.project_calendar_state(_raw()))
    for secret in ("cfo@corp.example", "555-0100", "Private Lane", "eid=secret", "evt_abc123"):
        assert secret not in flat


def test_projection_marks_all_day_events_and_defaults_a_missing_title() -> None:
    p = door.project_calendar_state(
        _raw(events=[_event(title=None, start={"date": "2026-09-04"}, end={"date": "2026-09-05"})])
    )
    e = p["events"][0]
    assert e["title"] == "Untitled event"
    assert e["all_day"] is True and e["start"] == {"date": "2026-09-04"}


def test_projection_of_garbage_is_unavailable_not_a_crash() -> None:
    assert door.project_calendar_state(None) == {  # type: ignore[arg-type]
        "connected": False,
        "reason": "unavailable",
        "time_zone": None,
        "events": [],
    }
    p = door.project_calendar_state({"events": ["nope", 3, None]})
    assert p["events"] == [] and p["connected"] is True


def test_projection_carries_the_coded_reason_only_as_a_string() -> None:
    p = door.project_calendar_state({"connected": False, "reason": "needs_reauth", "events": []})
    assert p == {"connected": False, "reason": "needs_reauth", "time_zone": None, "events": []}
    assert door.project_calendar_state({"connected": False, "reason": {"x": 1}})["reason"] is None


# -- reader: the expected no-read cases are markers, faults propagate ---------------


class _FakeCalendar:
    def __init__(
        self,
        *,
        raise_status: int | None = None,
        listed: dict | None = None,
        raise_message: str = "nope",
    ):
        self.raise_status = raise_status
        self.raise_message = raise_message
        self.listed = listed if listed is not None else {"events": [_event()], "time_zone": "UTC"}
        self.calls: list[dict] = []

    async def list_events(self, *, user_id, start_at, end_at, max_results=50):
        self.calls.append(
            {"user_id": user_id, "start_at": start_at, "end_at": end_at, "max_results": max_results}
        )
        if self.raise_status is not None:
            raise GoogleConnectionError(self.raise_message, status_code=self.raise_status)
        return self.listed


@pytest.fixture
def fake_calendar(monkeypatch):
    holder: dict[str, _FakeCalendar] = {}

    def _install(fake: _FakeCalendar) -> _FakeCalendar:
        holder["fake"] = fake
        monkeypatch.setattr(
            "hushh_mcp.services.google_calendar_service.get_google_calendar_service",
            lambda: fake,
        )
        return fake

    return _install


@pytest.mark.asyncio
async def test_reader_lists_a_bounded_forward_window_for_the_owner(fake_calendar) -> None:
    fake = fake_calendar(_FakeCalendar())
    raw = await door._read_calendar("u-owner")
    assert raw["connected"] is True and raw["events"][0]["title"] == "Board prep"
    call = fake.calls[0]
    assert call["user_id"] == "u-owner" and call["max_results"] == 20
    assert call["start_at"] < call["end_at"]
    # A projection of what the reader returned still drops everything sensitive.
    assert "cfo@corp.example" not in repr(door.project_calendar_state(raw))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "message", "reason"),
    [
        (404, "nope", "not_connected"),
        # The connection service says 403 for both of these; the message decides.
        (403, "Connect Google Calendar first", "not_connected"),
        (403, "Additional Google Calendar permission is required", "needs_reauth"),
        (401, "Google Calendar connection needs reauthorization", "needs_reauth"),
    ],
)
async def test_reader_turns_expected_failures_into_coded_markers(
    fake_calendar, status, message, reason
):
    fake_calendar(_FakeCalendar(raise_status=status, raise_message=message))
    raw = await door._read_calendar("u-owner")
    assert raw == {"connected": False, "reason": reason, "events": []}


@pytest.mark.asyncio
async def test_reader_lets_configuration_faults_propagate(fake_calendar) -> None:
    fake_calendar(_FakeCalendar(raise_status=503))
    with pytest.raises(GoogleConnectionError):
        await door._read_calendar("u-owner")


@pytest.mark.asyncio
async def test_run_read_projects_the_calendar_door(fake_calendar) -> None:
    fake_calendar(_FakeCalendar())
    out = await door.run_pod_data_door_read("calendar", owner_id="u-owner")
    assert out["events"][0]["title"] == "Board prep"
    assert "attendees" not in out["events"][0]


# -- one name, one scope, across the hub, the relay and the pod ----------------------


def test_registry_broker_relay_and_pod_agree_on_the_calendar_door() -> None:
    from api.routes.one import pod_specialist

    assert door.POD_DATA_DOOR_READS["calendar"].project is door.project_calendar_state
    assert door._READERS["calendar"] is door._read_calendar
    assert pod_specialist._REQUIRED_SCOPE["calendar"] == "cap.calendar.events.view"
    assert resolve_scope_to_enum("cap.calendar.events.view").value == "cap.calendar.events.view"
    assert pod_side._SPECIALIST_DOOR_NAMES["agent_calendar"] == "calendar"
    assert pod_side._SUMMARIZERS["calendar"] is pod_side._format_calendar_summary


# -- the pod's summary: titles and times only, read-only by construction --------------


def test_summary_renders_titles_and_times_and_says_where_changes_are_made() -> None:
    text = pod_side._format_calendar_summary(door.project_calendar_state(_raw()))
    assert text.startswith("Coming up on your calendar: Board prep (Sep 03 at 09:00)")
    assert "Calendar screen" in text
    for secret in ("cfo@corp.example", "555-0100", "Private Lane", "eid=secret"):
        assert secret not in text


def test_summary_renders_all_day_events_and_caps_the_list() -> None:
    events = [_event(title=f"Event {i}") for i in range(10)]
    events.append(_event(title="Offsite", start={"date": "2026-09-04"}, end={"date": "2026-09-05"}))
    text = pod_side._format_calendar_summary(door.project_calendar_state(_raw(events=events)))
    assert "Event 0 (" in text and "Event 7 (" in text and "Event 8" not in text
    assert "and 3 more" in text


def test_summary_answers_connect_reconnect_and_empty_as_next_steps() -> None:
    f = pod_side._format_calendar_summary
    assert "isn't connected" in f({"connected": False, "reason": "not_connected", "events": []})
    assert "reconnecting" in f({"connected": False, "reason": "needs_reauth", "events": []})
    assert "couldn't reach" in f({"connected": False, "reason": "unavailable", "events": []})
    assert f({"connected": True, "events": []}) == (
        "Nothing is on your calendar for the next day and a half."
    )
    assert f("garbage") == "I could not read your calendar just now."  # type: ignore[arg-type]


def test_summary_survives_a_hostile_projection_without_leaking_it() -> None:
    hostile = {
        "connected": True,
        "events": [
            {"title": "Lunch", "start": {"dateTime": "not a time"}, "attendees": ["x@y.z"]},
            {"title": "Standup", "start": "2026-09-03"},
        ],
    }
    text = pod_side._format_calendar_summary(hostile)
    assert "Lunch (time unknown)" in text and "Standup (time unknown)" in text
    assert "x@y.z" not in text


# -- the bridge: an in-process tool that reaches the door in pod mode ----------------


class _Ctx:
    def __init__(self, state: dict | None = None) -> None:
        self.state = dict(state or {})


@pytest.fixture
def bridge(monkeypatch):
    """Control pod mode and the door from one place; record what the tool did."""
    state: dict = {
        "pod_mode": True,
        "payload": {"text": "Coming up: Board prep (Sep 03 at 09:00)."},
        "door_calls": [],
    }

    monkeypatch.setattr("hushh_mcp.runtime_settings.pod_mode", lambda: state["pod_mode"])

    async def _serve(agent_id, tool_context, *, broker=None):
        state["door_calls"].append(agent_id)
        return state["payload"]

    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_data_door_specialist.serve_specialist_via_data_door", _serve
    )
    return state


@pytest.mark.asyncio
async def test_calendar_summary_reads_through_the_door_in_pod_mode(bridge) -> None:
    from hushh_mcp.agents.calendar import tools

    db_calls: list[str] = []

    async def _db_call(user_id: str, service, account_id: str):
        db_calls.append(user_id)
        return {"status": "ok"}

    ctx = _Ctx({tools._STATE_USER_ID: "u-owner"})
    out = await tools._run_calendar_read(ctx, _db_call)

    assert bridge["door_calls"] == ["agent_calendar"]
    assert db_calls == [], "the keyless pod never touches the database"
    assert out["source"] == "data_door" and out["status"] == "ok"
    assert out["summary"].startswith("Coming up: Board prep")


@pytest.mark.asyncio
async def test_private_door_refusal_never_reads_in_process(bridge) -> None:
    from hushh_mcp.agents.calendar import tools

    bridge["payload"] = None
    seen: list[str] = []

    async def _db_call(user_id: str, service, account_id: str):
        seen.append(user_id)
        return {"status": "ok", "events": []}

    out = await tools._run_calendar_read(_Ctx({tools._STATE_USER_ID: "u-owner"}), _db_call)
    assert bridge["door_calls"] == ["agent_calendar"] and seen == []
    assert out["status"] == "failed"


@pytest.mark.asyncio
async def test_the_hub_never_consults_the_door(bridge, monkeypatch) -> None:
    from hushh_mcp.agents.calendar import tools

    bridge["pod_mode"] = False
    service = SimpleNamespace(connections=SimpleNamespace())
    monkeypatch.setattr(tools, "get_google_calendar_service", lambda: service)

    async def _db_call(user_id: str, selected_service, account_id: str):
        assert user_id == "u-owner" and selected_service is service and account_id == "default"
        return {"status": "ok", "events": ["hub read"]}

    out = await tools._run_calendar_read(_Ctx({tools._STATE_USER_ID: "u-owner"}), _db_call)
    assert bridge["door_calls"] == [] and out["events"] == ["hub read"]


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["events", "availability", "openings"])
async def test_explicit_calendar_read_preserves_window_operation_and_projection(
    monkeypatch, operation
):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from hushh_mcp.agents.calendar import tools
    from hushh_mcp.services import google_calendar_service, pod_hub_client

    service = SimpleNamespace(
        list_events=AsyncMock(return_value={"events": [], "has_more": True, "secret": "drop"}),
        freebusy=AsyncMock(return_value={"calendars": {"primary": {"busy": []}}, "secret": "drop"}),
        find_openings=AsyncMock(return_value={"openings": [], "secret": "drop"}),
    )
    monkeypatch.setattr(google_calendar_service, "get_google_calendar_service", lambda: service)

    # Exercise the actual hub reader after a synthetic authenticated owner binding.
    class Client:
        def read_specialist(self, name, scope_token, *, calendar_read):
            import asyncio

            assert scope_token == "synthetic-scope"
            return asyncio.run(
                door.run_pod_data_door_read(
                    name,
                    owner_id="synthetic-owner",
                    calendar_read=door.CalendarReadOptions.model_validate(calendar_read),
                )
            )

    monkeypatch.setattr(pod_hub_client, "PodHubClient", Client)
    monkeypatch.setattr("hushh_mcp.runtime_settings.pod_mode", lambda: True)
    ctx = _Ctx(
        {
            tools._STATE_USER_ID: "synthetic-owner",
            pod_side.STATE_DATA_DOOR_GRANTS: {"calendar": "synthetic-scope"},
        }
    )
    kwargs = {"start_at": "2026-10-01T09:00:00+05:30", "end_at": "2026-10-03T09:00:00+05:30"}
    call = {
        "events": tools.calendar_events,
        "availability": tools.calendar_availability,
        "openings": tools.calendar_free_slots,
    }[operation]
    if operation == "events":
        kwargs.update(query="board review", limit=7)
    if operation == "openings":
        # Only "as soon as possible" asks the hub for its first openings as they come.
        kwargs.update(duration_minutes=45, limit=2, as_soon_as_possible=True)
    result = await call(ctx, **kwargs)
    assert result["status"] == "ok" and result["operation"] == operation
    assert result["range_start"] == kwargs["start_at"] and result["range_end"] == kwargs["end_at"]
    assert "secret" not in result
    chosen = {
        "events": service.list_events,
        "availability": service.freebusy,
        "openings": service.find_openings,
    }[operation]
    assert chosen.await_args.kwargs["user_id"] == "synthetic-owner"
    assert chosen.await_args.kwargs["start_at"] == kwargs["start_at"]
    assert (
        sum(
            method.await_count
            for method in (service.list_events, service.freebusy, service.find_openings)
        )
        == 1
    )
    if operation == "events":
        assert result["coverage_complete"] is False
        assert result["truncated"] is True
        assert chosen.await_args.kwargs["query"] == "board review"
        assert chosen.await_args.kwargs["max_results"] == 7


@pytest.mark.asyncio
async def test_a_hosted_pod_makes_the_same_choice_of_times_from_what_is_busy(monkeypatch):
    """An older hub only knows the first openings, so the pod asks what is busy instead."""
    from unittest.mock import AsyncMock

    from hushh_mcp.agents.calendar import tools

    asked = AsyncMock(
        return_value={
            "status": "ok",
            "state": {
                "operation": "availability",
                "busy": [{"start": "2030-10-01T17:00:00Z", "end": "2030-10-01T17:30:00Z"}],
            },
        }
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_connector_tools.calendar_reads_via_door", lambda: True
    )
    monkeypatch.setattr(pod_side, "serve_specialist_via_data_door", asked)
    result = await tools.calendar_free_slots(
        _Ctx({tools._STATE_USER_ID: "synthetic-owner", tools._STATE_TIMEZONE: "UTC"}),
        start_at="2030-10-01T17:00:00Z",
        end_at="2030-10-01T21:00:00Z",
    )

    assert asked.await_args.kwargs["calendar_read"]["operation"] == "availability"
    assert [one["local_window"] for one in result["openings"]] == [
        "5:30 PM - 6:00 PM UTC",
        "6:30 PM - 7:00 PM UTC",
        "7:30 PM - 8:00 PM UTC",
    ]
    assert "busy" not in result and "requested_start_free" not in result


@pytest.mark.parametrize(
    "change",
    [
        {"start_at": "2026-10-01T09:00:00"},
        {"end_at": "2026-12-01T09:00:00Z"},
        {"end_at": "2026-09-01T09:00:00Z"},
        {"operation": "openings"},
        {"owner_id": "foreign-owner"},
        {"query": "x" * 513},
        {"event_limit": 251},
        {"operation": "availability", "query": "board"},
    ],
)
def test_calendar_options_reject_unbounded_or_ambient_authority(change):
    from pydantic import ValidationError

    with pytest.raises(ValidationError):
        door.CalendarReadOptions.model_validate(
            {"start_at": "2026-10-01T09:00:00Z", "end_at": "2026-10-02T09:00:00Z", **change}
        )


@pytest.mark.asyncio
async def test_day_brief_door_filters_private_facts_before_egress_and_preserves_offer(monkeypatch):
    import asyncio
    import json
    from unittest.mock import AsyncMock

    from hushh_mcp.agents.calendar import tools
    from hushh_mcp.services import google_calendar_service, pod_hub_client

    def event(uid, **more):
        return {
            "id": "private-id",
            "ical_uid": uid,
            "title": "Interview",
            "start": {"dateTime": "2026-12-25T16:00:00Z"},
            "end": {"dateTime": "2026-12-25T17:00:00Z"},
            "description": "private-description",
            "attendees": [{"email": "private@example.test"}],
            **more,
        }

    def service(events, truncated):
        return SimpleNamespace(
            list_events=AsyncMock(return_value={"events": events, "truncated": truncated})
        )

    primary = service(
        [event("private-shared"), event("private-free", transparency="transparent")], False
    )
    secondary = service(
        [
            event("private-shared"),
            event("private-other"),
            event("private-lost", self_response_status="declined"),
        ],
        True,
    )
    inventory = [
        {"account_id": k, "status": "connected", "account_email": "private@example.test"}
        for k in ("default", "private-other")
    ]
    monkeypatch.setattr(tools, "_read_accounts", AsyncMock(return_value=inventory))
    monkeypatch.setattr(tools, "_calendar_service", lambda *a, **kw: secondary)
    monkeypatch.setattr(google_calendar_service, "get_google_calendar_service", lambda: primary)
    emitted = []

    class Client:
        def read_specialist(self, name, scope_token, *, calendar_read):
            assert scope_token == "synthetic-scope"
            assert calendar_read["all_accounts"] is True
            state = asyncio.run(
                door.run_pod_data_door_read(
                    name,
                    owner_id="synthetic-owner",
                    calendar_read=door.CalendarReadOptions.model_validate(calendar_read),
                )
            )
            emitted.append(state)
            return state

    monkeypatch.setattr(pod_hub_client, "PodHubClient", Client)
    monkeypatch.setattr("hushh_mcp.runtime_settings.pod_mode", lambda: True)
    offers = {tools.STATE_EVENT_OFFER: {"previous": 1}, tools.STATE_EVENTS_PAGE: "preserve"}
    ctx = _Ctx(
        {
            tools._STATE_USER_ID: "synthetic-owner",
            pod_side.STATE_DATA_DOOR_GRANTS: {"calendar": "synthetic-scope"},
            **offers,
        }
    )
    result = await tools.day_events(ctx, "2026-12-25T08:00:00Z", "2026-12-27T00:00:00Z")
    assert result["status"] == "ok" and result["source"] == "data_door"
    assert len(result["events"]) == 2 and result["complete"] is False
    assert result["accounts"] == [{"status": "checked"}, {"status": "partial"}]
    assert "private" not in json.dumps(emitted)
    assert all(ctx.state[key] == value for key, value in offers.items())
    for provider in (primary, secondary):
        assert provider.list_events.await_args.kwargs["user_id"] == "synthetic-owner"


@pytest.mark.parametrize(
    "overrides",
    [
        {"query": "private"},
        {"event_limit": 101},
        {"operation": "availability"},
        {"end_at": "2026-12-29T00:00:00Z"},
        {"account_id": "outside"},
    ],
)
def test_all_accounts_door_is_bounded_to_the_owner_day_brief(overrides):
    with pytest.raises(ValueError):
        door.CalendarReadOptions.model_validate(
            {
                "all_accounts": True,
                "start_at": "2026-12-25T00:00:00Z",
                "end_at": "2026-12-27T00:00:00Z",
                **overrides,
            }
        )
