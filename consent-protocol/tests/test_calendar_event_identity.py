"""A shared occurrence can appear twice, but a title cannot prove it."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.agents.calendar import tools
from hushh_mcp.services.calendar_event_facts import clashes, same_events_once


def meeting(**extra):
    return {
        "title": "Interview",
        "start": {"dateTime": "2026-12-26T11:00:00Z"},
        "end": {"dateTime": "2026-12-26T12:00:00Z"},
        **extra,
    }


@pytest.mark.parametrize(
    ("one", "two"),
    [
        (meeting(ical_uid="a"), meeting(ical_uid="b")),
        (meeting(), meeting()),
        (meeting(id="a", account_id="home"), meeting(id="a", account_id="work")),
        (
            meeting(ical_uid="series", original_start_time={"dateTime": "2026-12-15T11:00:00Z"}),
            meeting(ical_uid="series", original_start_time={"dateTime": "2026-12-16T11:00:00Z"}),
        ),
    ],
)
def test_distinct_or_unproven_occurrences_both_count(one, two):
    for events in ([one, two], [two, one]):
        assert same_events_once(events) == events
        assert len(clashes(events)) == 1


@pytest.mark.parametrize(
    "excluded",
    [
        {"status": "cancelled"},
        {"self_response_status": "declined"},
        {"transparency": "transparent"},
    ],
)
def test_inactive_copy_cannot_hide_a_meeting(excluded):
    active = meeting(ical_uid="shared")
    inactive = meeting(ical_uid="shared", **excluded)
    for events in ([inactive, active], [active, inactive]):
        assert same_events_once(events) == [active]


def test_same_local_id_only_collapses_inside_its_account_and_calendar():
    event = meeting(event_id="local", account_id="home", calendar_id="primary")
    other = dict(event, calendar_id="other")
    assert same_events_once([event, dict(event), other]) == [event, other]


def test_shared_occurrence_keeps_one_copy_even_if_renamed():
    first = meeting(ical_uid="shared", account_id="home")
    second = meeting(ical_uid="shared", account_id="work", title="Renamed")
    for events in ([first, second], [second, first]):
        assert len(same_events_once(events)) == 1
        assert clashes(events) == []


async def test_multi_account_count_uses_private_identity_before_projection(monkeypatch):
    accounts = [{"account_id": name, "status": "connected"} for name in ("default", "work")]
    monkeypatch.setattr(tools, "_read_accounts", AsyncMock(return_value=accounts))
    monkeypatch.setattr(tools, "_read_binding", AsyncMock(return_value=None))
    monkeypatch.setattr(tools, "_check_stable_binding", AsyncMock())

    def calendar(*events):
        return SimpleNamespace(list_events=AsyncMock(return_value={"events": events}))

    work = calendar(meeting(id="private-b", ical_uid="shared", title="Other name"))
    monkeypatch.setattr(tools, "_calendar_service", lambda *a, **kw: work)
    primary = calendar(
        meeting(id="private-a", ical_uid="shared"),
        meeting(id="private-c", ical_uid="independent"),
        meeting(transparency="transparent"),
        meeting(event_type="workingLocation"),
        meeting(self_response_status="declined"),
        meeting(attendees=[{"self": True, "response_status": "declined"}]),
    )

    ctx = SimpleNamespace(state={})

    async def read(**kwargs):
        return await tools._events_across_accounts(
            ctx,
            "owner",
            primary,
            start_at="2026-12-26T00:00:00Z",
            end_at="2026-12-27T00:00:00Z",
            query=None,
            limit=25,
            **kwargs,
        )

    public = await read()
    assert public["schedule_conflict_count"] == 1
    assert all("id" not in event and "ical_uid" not in event for event in public["events"])
    offers = {tools.STATE_EVENT_OFFER: {"id": "previous"}, tools.STATE_EVENTS_PAGE: "cursor"}
    ctx.state.update(offers)
    private = await read(for_day_brief=True)
    assert ctx.state == offers
    assert len(clashes(private["events"])) == 1
    assert len(same_events_once(private["events"])) == 2
