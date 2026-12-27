"""The schedule table answers a question about the calendar. A review card stands alone."""

from __future__ import annotations

import json
from unittest.mock import AsyncMock

import pytest
from google.adk.events import Event, EventActions
from google.genai import types

from hushh_mcp.one_adk.native_chat_stream import native_chat_frames
from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission

READ = {
    "status": "ok",
    "events": [
        {
            "title": "Design review",
            "start": {"dateTime": "2026-12-29T18:00:00Z"},
            "end": {"dateTime": "2026-12-29T18:30:00Z"},
        }
    ],
}
KEY = "hussh:pending_directive:"


def _event(part, *, role="user", **actions):
    return Event(
        author="one",
        invocation_id="turn-1",
        content=types.Content(role=role, parts=[part]),
        actions=EventActions(**actions),
    )


def _result(name, response, **state):
    part = types.Part(
        function_response=types.FunctionResponse(id=name, name=name, response=response)
    )
    return _event(part, state_delta={f"{KEY}{key}": value for key, value in state.items()})


def _directive(kind, **payload):
    owner = {"delegateAgentId": "agent_calendar"} if kind.startswith("calendar.") else {}
    return {"kind": "action", **owner, "payload": {"type": kind, **payload}}


def _proposal(action):
    card = _directive("calendar.execute_proposal", proposalId="gcal_1", action=action)
    return {"status": "confirmation_required", "directive": card}, {"calendar": card}


READS = _result("calendar_events", READ)
INVITATIONS = _directive("calendar.invitations", review={"card": "x"})
BOOKING = {"status": "success", "directive": _directive("calendar.review_booking", reviewId="r1")}


async def _stream(*events, answer="Here you go."):
    async def source():
        for event in events:
            yield event
        yield _event(types.Part(text=answer), role="model")

    return [
        frame.decode()
        async for frame in native_chat_frames(
            source,
            owner_id="owner",
            conversation_id="chat",
            require_access=AsyncMock(),
            settle=AsyncMock(),
            admission=PodUpgradeAdmission(log_resolver=lambda: None),
            incarnation="schedule-table-test",
            announce_start=True,
        )
    ]


def _tables(frames):
    return sum(frame.count("Schedule overview") for frame in frames)


async def test_a_plain_calendar_answer_gets_the_table_before_the_turn_settles():
    frames = await _stream(READS)
    assert _tables(frames) == 1
    table = next(i for i, frame in enumerate(frames) if "Schedule overview" in frame)
    settling = next(i for i, frame in enumerate(frames) if frame.startswith("event: settling"))
    assert table < settling and frames[-1].startswith("event: done")
    parts = json.loads(frames[table].removeprefix("data: "))["content"]["parts"]
    assert [part["functionResponse"]["name"] for part in parts] == ["send_a2ui_json_to_client"]


@pytest.mark.parametrize(
    ("tool", "action"),
    [
        ("propose_calendar_event", "create"),
        ("propose_calendar_reschedule", "reschedule"),
        ("propose_calendar_cancellation", "cancel"),
    ],
)
@pytest.mark.parametrize("read_first", [True, False])
async def test_a_proposal_card_replaces_the_table(tool, action, read_first):
    response, state = _proposal(action)
    card = _result(tool, response, **state)
    frames = await _stream(*([READS, card] if read_first else [card, READS]))
    assert _tables(frames) == 0
    assert sum(f.startswith("event: client_directive") for f in frames) == 1
    assert any("Here you go." in frame for frame in frames)


@pytest.mark.parametrize(
    "card",
    [
        _result("open_calendar_invitation", {"status": "ok"}, calendar_invitations=INVITATIONS),
        _result("propose_calendar_booking_link", BOOKING),
    ],
)
async def test_other_calendar_cards_replace_it_too(card):
    assert _tables(await _stream(READS, card)) == 0


async def test_a_proposal_that_only_asks_keeps_the_table():
    asked = {"status": "input_required", "message": "Which event?"}
    assert _tables(await _stream(READS, _result("propose_calendar_event", asked))) == 1


async def test_a_card_from_another_area_keeps_the_table():
    task = _directive("tasks.created", actionId="tasks.create", task={"task_id": "t1"})
    created = _result("create_task", {"status": "ok"}, tasks_create=task)
    assert _tables(await _stream(READS, created)) == 1


async def test_a_turn_that_fails_after_the_read_still_shows_the_table():
    failed = Event(author="one", error_code="MODEL", error_message="stopped")
    frames = await _stream(READS, failed)
    assert _tables(frames) == 1 and frames[-1].startswith("event: error")
