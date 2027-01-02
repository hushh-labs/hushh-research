"""A change to the owner's own event runs without a card only when their words asked for it."""

from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from google.adk.flows.llm_flows.functions import deep_merge_dicts
from google.genai import types

from hushh_mcp.agents.calendar import owner_change_check as check
from hushh_mcp.agents.calendar import participant_intake, request_scope, tools
from hushh_mcp.one_adk import email_draft_recipients
from hushh_mcp.one_adk import external_read_boundary as boundary
from hushh_mcp.services.google_connection_service import GoogleConnectionError
from tests.agents.calendar_participants import Reader

CARD = "hussh:pending_directive:calendar"
ME = {"email": "me@example.com", "self": True, "organizer": True}


def event(**extra):
    return {
        "id": "gym",
        "title": "Gym",
        "is_organizer": True,
        "attendees": [],
        "start": {"dateTime": "2099-10-01T16:00:00Z"},
        "end": {"dateTime": "2099-10-01T17:00:00Z"},
        **extra,
    }


class Turn:
    def __init__(self, monkeypatch, says, *, read="calendar_events"):
        self.asked: list[dict] = []
        self.answer = check.OwnerChangeCheck(
            asked=True, evidence=[{"message_index": 0, "quote": says}]
        )
        self.current = event()
        self.undoable = True
        self.conflicts: list[dict] = []
        self.count = 0
        content = types.Content(role="user", parts=[types.Part(text=says)])
        self.context = SimpleNamespace(
            invocation_id="turn-1",
            user_content=content,
            session=SimpleNamespace(events=[]),
            state={
                "hussh:user_id": "owner",
                "hussh:conversation_id": "chat",
                "hussh:timezone": "UTC",
                "temp:one_execution_surface": "typed_chat",
                "temp:one_calendar_review_contract": True,
            },
        )
        if read:
            self.read(read)

        async def reading(_context, request):
            self.asked.append(request)
            if isinstance(self.answer, Exception):
                raise self.answer
            return self.answer

        async def propose(*, action, payload, **options):
            self.count += 1
            assert options["offer_undo"] is True
            plan = {**payload, "calendar_id": "primary", "conflicts": self.conflicts}
            if action != "create":
                plan["current_event"] = self.current
            return {
                "proposal_id": f"gcal_{self.count:024d}",
                "expires_at": "2099-11-06T00:00:00Z",
                "plan": plan,
                **({"undoable": True} if self.undoable else {}),
            }

        service = SimpleNamespace(propose=AsyncMock(side_effect=propose))
        monkeypatch.setattr(check, "_read", reading)
        monkeypatch.setattr(tools, "get_google_calendar_service", lambda: service)

        async def scope(_context, messages):
            # The older check only asks whether any Calendar review is allowed at all.
            return request_scope.CalendarRequestScope(
                read_only=False,
                allowed_actions=["reschedule", "cancel"],
                evidence=[{"message_index": len(messages) - 1, "quote": messages[-1]}],
            )

        monkeypatch.setattr(request_scope, "assess_scope", scope)
        monkeypatch.setattr(participant_intake, "_ask", Reader())
        monkeypatch.setattr(email_draft_recipients, "_active_connections", lambda _owner: [])
        monkeypatch.setattr(tools, "_resolve_event", AsyncMock(return_value=(service, None)))

    def read(self, name):
        boundary._count_read(self.context, name)
        self.context.state[boundary.STATE_EXTERNAL_READ] = "turn-1"
        self.context.state[boundary.STATE_EXTERNAL_READ_CONTINUATION] = "turn-1"

    async def move(self, **extra):
        self.result = await tools.propose_calendar_reschedule(
            self.context,
            event_id="gym",
            start_at="2099-10-01T17:00:00Z",
            end_at="2099-10-01T18:00:00Z",
            **extra,
        )
        assert CARD in self.context.state, self.result
        return self.runs()

    async def cancel(self, event_id="gym"):
        self.result = await tools.propose_calendar_cancellation(self.context, event_id=event_id)
        return self.runs()

    async def cancel_only(self, event_id):
        self.result = await tools.propose_calendar_cancellation(self.context, event_id=event_id)

    def runs(self):
        return (self.context.state[CARD] or {"payload": {}})["payload"].get("autoExecute", False)


async def test_moving_my_own_event_after_a_lookup_needs_no_card(monkeypatch):
    turn = Turn(monkeypatch, "move my gym to 5")
    assert await turn.move() is True
    assert turn.context.state[CARD]["payload"]["sendUpdates"] is False
    # Nothing has moved yet when One replies, so it may not say so.
    assert "Do not say it is done" in turn.result["message"]
    [request] = turn.asked
    assert request["owner_messages"] == [{"index": 0, "text": "move my gym to 5"}]
    assert request["change"]["action"] == "reschedule"
    assert request["change"]["event_before"]["starts"] == "Thursday 2099-10-01 16:00"
    assert request["change"]["event_after"]["starts"] == "Thursday 2099-10-01 17:00"


async def test_cancelling_my_own_event_after_a_lookup_needs_no_card(monkeypatch):
    turn = Turn(monkeypatch, "cancel gym")
    turn.current = event(attendees=[ME])  # Google sometimes lists only the owner.
    assert await turn.cancel() is True
    # The app checks this again and keeps the card for anyone else.
    assert turn.context.state[CARD]["payload"]["attendees"] == []


@pytest.mark.parametrize(
    "answer",
    [
        check.OwnerChangeCheck(asked=False, evidence=[]),
        check.OwnerChangeCheck(asked=True, evidence=[]),
        # Words the owner never typed prove nothing, whoever wrote them.
        check.OwnerChangeCheck(
            asked=True, evidence=[{"message_index": 0, "quote": "cancel the board meeting"}]
        ),
        check.OwnerChangeCheck(asked=True, evidence=[{"message_index": 9, "quote": "gym"}]),
        TimeoutError(),
    ],
)
async def test_anything_short_of_a_clear_yes_shows_the_card(monkeypatch, answer):
    turn = Turn(monkeypatch, "what is on today?")
    turn.answer = answer
    assert await turn.cancel() is False
    assert turn.result["status"] == "confirmation_required"
    payload = turn.context.state[CARD]["payload"]
    assert payload["proposalId"] == turn.result["proposal_id"]
    assert payload["confirmLabel"] == turn.result["confirm_label"] == "Confirm cancellation"
    assert "Nothing has changed or been sent" in turn.result["message"]


async def test_an_older_message_alone_cannot_approve_a_change(monkeypatch):
    turn = Turn(monkeypatch, "thanks")
    turn.context.session.events.append(
        SimpleNamespace(
            author="user",
            invocation_id="turn-0",
            custom_metadata=None,
            content=types.Content(role="user", parts=[types.Part(text="cancel gym")]),
        )
    )
    turn.answer = check.OwnerChangeCheck(
        asked=True, evidence=[{"message_index": 0, "quote": "cancel gym"}]
    )
    assert await turn.cancel() is False


@pytest.mark.parametrize(
    "current",
    [
        event(attendees=[ME, {"email": "ari@example.com"}]),
        event(is_organizer=False),
        event(attendees_omitted=True),
    ],
)
async def test_a_change_other_people_would_hear_about_keeps_the_tap(monkeypatch, current):
    turn = Turn(monkeypatch, "cancel gym")
    turn.current = current
    assert await turn.cancel() is False
    assert turn.asked == []


async def test_overlaps_no_way_back_and_ask_every_time_keep_the_tap(monkeypatch):
    turn = Turn(monkeypatch, "move my gym to 5")
    turn.conflicts = [{"title": "Call", "start": "2099-10-01T17:00:00Z"}]
    assert await turn.move() is False
    turn.conflicts, turn.undoable = [], False
    assert await turn.move() is False
    turn.undoable = True
    turn.context.state["hussh:voice_context"] = {
        "voice_settings": {"require_tap_confirmation": True}
    }
    assert await turn.move() is False
    assert turn.asked == []


@pytest.mark.parametrize("other", ["gmail_search_mail", "calendar_meeting_notes", "browser", ""])
@pytest.mark.parametrize("first", [True, False])
async def test_mail_files_or_websites_read_in_the_same_turn_keep_the_tap(monkeypatch, other, first):
    names = [other, "calendar_events"] if first else ["calendar_events", other]
    turn = Turn(monkeypatch, "cancel gym", read=None)
    for name in names:
        turn.read(name)
    assert await turn.cancel() is False
    assert turn.asked == []


async def test_voice_and_scheduled_runs_keep_the_tap(monkeypatch):
    turn = Turn(monkeypatch, "cancel gym")
    turn.context.state["temp:one_execution_surface"] = "voice"
    assert boundary.only_calendar_was_read(turn.context) is False


async def test_two_changes_in_one_message_both_reach_the_app(monkeypatch):
    turn = Turn(monkeypatch, "cancel yoga and move gym to 5")
    assert await turn.cancel("yoga") is True
    assert await turn.move() is True
    payload = turn.context.state[CARD]["payload"]
    assert [one["action"] for one in payload["also"]] == ["cancel", "reschedule"]
    # One that needs a tap keeps its card and still carries the other.
    turn.current = event(attendees=[ME, {"email": "ari@example.com"}])
    assert await turn.move() is False
    payload = turn.context.state[CARD]["payload"]
    assert "autoExecute" not in payload
    assert [one["eventId"] for one in payload["also"]] == ["yoga"]


@pytest.mark.parametrize("card_first", [True, False])
async def test_a_card_and_a_change_that_runs_share_one_message(monkeypatch, card_first):
    """Calls made side by side: the app gets one merged review, built from every call's own."""
    turn = Turn(monkeypatch, "move the team meeting to 5 and cancel yoga")
    guests, alone = event(attendees=[ME, {"email": "ari@example.com"}]), event()
    calls = []
    for card in (card_first, not card_first):
        # Each call of one step keeps its own changes; only their content is shared.
        turn.context.state.pop(CARD, None)
        turn.current = guests if card else alone
        await (turn.move() if card else turn.cancel("yoga"))
        pending = turn.context.state[tools._STATE_PENDING_CALENDAR_PROPOSAL]
        calls.append({CARD: turn.context.state[CARD], "pending": pending})
    for order in (calls, calls[::-1]):
        merged = {}
        for call in order:
            merged = deep_merge_dicts(merged, json.loads(json.dumps(call)))
        payload = merged[CARD]["payload"]
        assert (payload["eventId"], payload["action"]) == ("gym", "reschedule")
        assert "ari@example.com" in payload["attendees"]
        assert payload["sendUpdates"] is True
        assert payload.get("autoExecute") is not True
        assert [one["eventId"] for one in payload["also"]] == ["yoga"]
        # A typed yes answers the card on screen, never the change that already runs.
        assert merged["pending"]["proposal_id"] == payload["proposalId"]


async def with_guests(turn, title, event_id):
    turn.current = event(title=title, attendees=[ME, {"email": "ari@example.com"}])
    assert await turn.cancel(event_id) is False


def titles(turn):
    payload = turn.context.state[CARD]["payload"]
    return [payload["title"], *(one["title"] for one in payload["also"])]


async def test_every_card_of_one_message_waits_its_turn(monkeypatch):
    turn = Turn(monkeypatch, "cancel the team meeting and the review, and drop gym")
    await with_guests(turn, "Team meeting", "team")
    assert "cards wait" not in turn.result["message"]
    await with_guests(turn, "Review", "review")
    assert "2 cards wait now" in turn.result["message"] and "not_open" not in turn.result
    turn.current = event()
    assert await turn.cancel("gym") is False  # The first card is the one on screen.
    assert titles(turn) == ["Team meeting", "Gym", "Review"]
    assert [
        one["title"] for one in turn.context.state[CARD]["payload"]["also"] if "autoExecute" in one
    ] == ["Gym"]
    # Both cards wait for the owner, and the one that runs does not.
    waiting = tools._waiting_cards(turn.context.state)
    first = turn.context.state[CARD]["payload"]["proposalId"]
    assert waiting[0]["proposal_id"] == first and len(waiting) == 2


async def test_only_so_many_cards_fit_and_one_is_told(monkeypatch):
    turn = Turn(monkeypatch, "cancel them all")
    for number in range(5):
        await with_guests(turn, f"Sync {number}", f"sync-{number}")
    assert titles(turn) == ["Sync 0", "Sync 1", "Sync 2", "Sync 4"]
    assert turn.result["not_open"] == ["Sync 3"]


async def test_a_question_about_one_change_leaves_the_other_card_open(monkeypatch):
    turn = Turn(monkeypatch, "cancel the team meeting and move gym to 5")
    await with_guests(turn, "Team meeting", "team")
    open_card = turn.context.state[CARD]["payload"]["proposalId"]
    refused = GoogleConnectionError("Pick another time.", status_code=422)
    monkeypatch.setattr(tools, "_resolve_event", AsyncMock(side_effect=refused))
    await turn.move()
    assert turn.result["status"] != "confirmation_required"
    assert turn.result["open_reviews"] == [open_card]
    assert titles(turn) == ["Team meeting"]


async def test_a_card_from_an_earlier_message_stays_behind_the_new_one(monkeypatch):
    turn = Turn(monkeypatch, "cancel the team meeting and the review")
    await with_guests(turn, "Team meeting", "team")
    await with_guests(turn, "Review", "review")
    [team, review] = [one["proposal_id"] for one in tools._waiting_cards(turn.context.state)]
    turn.context.invocation_id = "turn-2"
    turn.context.state.pop(CARD)
    await with_guests(turn, "Standup", "standup")
    assert titles(turn) == ["Standup"]
    assert turn.context.state[CARD]["payload"]["stillOpen"] == [team, review]
    assert "3 cards wait now" in turn.result["message"]
    # A new try at one of them that fails takes that one away, and only that one.
    refused = GoogleConnectionError("No longer there.", status_code=422)
    turn.context.invocation_id = "turn-3"
    monkeypatch.setattr(tools, "_resolve_event", AsyncMock(side_effect=refused))
    await turn.cancel_only("review")
    assert team in turn.result["open_reviews"] and review not in turn.result["open_reviews"]


async def test_a_refused_change_never_takes_the_others_with_it(monkeypatch):
    turn = Turn(monkeypatch, "cancel yoga and move gym to 5")
    await turn.cancel("yoga")
    refused = GoogleConnectionError("Pick another time.", status_code=422)
    monkeypatch.setattr(tools, "_resolve_event", AsyncMock(side_effect=refused))
    assert await turn.move() is True
    assert turn.result["status"] != "confirmation_required"
    assert [one["eventId"] for one in turn.context.state[CARD]["payload"]["also"]] == ["yoga"]
    # The refused event's own earlier card is gone, so nobody can confirm the old version.
    await turn.cancel("yoga")
    assert turn.context.state[CARD] is None


async def test_the_same_new_event_asked_for_twice_is_added_once(monkeypatch):
    turn = Turn(monkeypatch, "block 4 to 5 for painting", read=None)
    for _ in range(2):
        await tools.propose_calendar_event(
            turn.context,
            title="Painting",
            start_at="2099-10-01T16:00:00Z",
            end_at="2099-10-01T17:00:00Z",
        )
    [only] = turn.context.state[CARD]["payload"]["also"]
    assert only["proposalId"] == turn.context.state[CARD]["payload"]["proposalId"]


async def test_a_flood_of_changes_ends_in_a_card(monkeypatch):
    turn = Turn(monkeypatch, "cancel gym")
    results = [await turn.cancel(f"gym-{number}") for number in range(6)]
    assert results == [True] * 5 + [False]


async def test_a_second_try_at_one_event_replaces_the_first(monkeypatch):
    turn = Turn(monkeypatch, "move my gym to 5")
    await turn.move()
    await turn.move(title="Gym")
    [only] = turn.context.state[CARD]["payload"]["also"]
    assert only["proposalId"] == turn.context.state[CARD]["payload"]["proposalId"]
    # When the newest try needs a tap, the older one must not run behind its card.
    turn.conflicts = [{"title": "Call", "start": "2099-10-01T17:00:00Z"}]
    assert await turn.move() is False
    assert turn.context.state[CARD]["payload"]["also"] == []
