"""A Calendar review appears only when every requested guest is settled."""

from __future__ import annotations

import asyncio
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from google.genai import types

from hushh_mcp.agents.calendar import guest_review, tools
from hushh_mcp.agents.calendar.guest_review import unlisted_names
from hushh_mcp.one_adk import email_draft_recipients
from hushh_mcp.services.google_calendar_service import GoogleCalendarService
from hushh_mcp.services.pod_action_proposals import PodActionProposalStore
from hushh_mcp.services.pod_google_connections import PodCalendarProposalStore

PENDING = "hussh:pending_calendar_proposal"
CARD = "hussh:pending_directive:calendar"
ROWS = [
    {"displayName": name, "email": email, "publicPersonRef": email}
    for name, email in [
        ("Ari Vale", "ari@example.com"),
        ("Bo Reed", "bo.home@example.com"),
        ("Bo Reed", "bo@studio.example"),
        ("Cy Hale", "cy@example.com"),
    ]
]


class Chat:
    """One typed conversation: each turn is new owner words plus the tool call One made."""

    def __init__(self, monkeypatch, rows=ROWS):
        self.rows = rows
        self.events: list = []
        self.state = {
            "hussh:user_id": "owner",
            "hussh:conversation_id": "chat",
            "hussh:timezone": "UTC",
            "temp:one_execution_surface": "typed_chat",
            "temp:one_calendar_review_contract": True,
        }
        self.turn = 0
        self.supersede = AsyncMock(return_value="expired")
        validator = GoogleCalendarService(db=SimpleNamespace(), connections=SimpleNamespace())

        async def propose(*, user_id, action, payload, **_kwargs):
            plan = validator._validate_plan(action=action, payload=payload)
            return {
                "proposal_id": f"gcal_{self.turn:024d}",
                "expires_at": "2099-11-06T00:00:00Z",
                "plan": plan,
            }

        self.service = SimpleNamespace(
            propose=AsyncMock(side_effect=propose),
            execute=AsyncMock(return_value={"action": "create", "event": {}}),
            proposals=SimpleNamespace(supersede=self.supersede),
        )
        monkeypatch.setattr(tools, "get_google_calendar_service", lambda: self.service)
        monkeypatch.setattr(email_draft_recipients, "_active_connections", lambda _o: self.rows)

    def context(self, text):
        self.turn += 1
        content = types.Content(role="user", parts=[types.Part(text=text)])
        invocation = f"turn-{self.turn}"
        self.events.append(
            SimpleNamespace(
                author="user", content=content, invocation_id=invocation, custom_metadata=None
            )
        )
        return SimpleNamespace(
            state=self.state,
            user_content=content,
            invocation_id=invocation,
            session=SimpleNamespace(
                id="session", user_id="owner", app_name="one", events=self.events
            ),
            tool_confirmation=None,
        )

    async def say(self, text, *, hour=17, title="Planning", **args):
        return await self.call(self.context(text), hour=hour, title=title, **args)

    async def call(self, context, *, hour=17, title="Planning", **args):
        return await tools.propose_calendar_event(
            context,
            title=title,
            start_at=f"2099-11-06T{hour:02d}:00:00Z",
            end_at=f"2099-11-06T{hour:02d}:30:00Z",
            **args,
        )

    def invited(self):
        return sorted(self.service.propose.await_args.kwargs["payload"]["attendees"])


@pytest.fixture
def chat(monkeypatch):
    return Chat(monkeypatch)


async def test_time_only_follow_up_keeps_everyone_and_shows_no_card(chat):
    first = await chat.say("meet Ari, Bo and Drew", attendee_names=["Ari", "Bo", "Drew"])
    assert first["status"] == "input_required"
    for args in ({}, {"attendee_names": ["Ari"]}, {"attendees": ["ari@example.com"]}):
        later = await chat.say("make it 6 PM", hour=18, **args)
        assert later["status"] == "input_required", args
        assert {p["name"]: p["status"] for p in later["people"]} == {
            "Ari": "matched_unique",
            "Bo": "ambiguous",
            "Drew": "not_found",
        }
    chat.service.propose.assert_not_awaited()
    assert CARD not in chat.state


async def test_settling_each_guest_produces_one_review_with_all_of_them(chat):
    await chat.say("meet Ari, Bo and Drew", attendee_names=["Ari", "Bo", "Drew"])
    waiting = await chat.say("the studio one for Bo", attendees=["bo@studio.example"])
    assert [p["name"] for p in waiting["people"] if p["status"] != "matched_unique"] == ["Drew"]
    done = await chat.say(
        "Drew is drew@example.net", attendees=["Drew <drew@example.net>"], hour=18
    )
    assert done["status"] == "confirmation_required"
    assert chat.invited() == ["ari@example.com", "bo@studio.example", "drew@example.net"]
    # A later change of time still invites all three.
    assert (await chat.say("7 PM instead", hour=19))["status"] == "confirmation_required"
    assert len(chat.invited()) == 3


async def test_an_address_without_a_name_is_not_guessed_onto_a_waiting_guest(chat):
    await chat.say("meet Ari and Drew", attendee_names=["Ari", "Drew"])
    result = await chat.say("add sam@example.net", attendees=["sam@example.net"])
    assert result["reason_code"] == "calendar_guest_address_unbound"
    assert result["waiting"] == ["Drew"]


async def test_an_ambiguous_mailbox_is_never_preselected(chat):
    guessed = await chat.say("book Bo", attendees=["bo@studio.example"])
    assert guessed["people"][0]["status"] == "ambiguous"
    assert len(guessed["people"][0]["choices"]) == 2
    # An indirect answer is read back once, and only a later turn settles it.
    context = chat.context("the second one")
    for _ in range(2):
        again = await chat.call(context, attendees=["bo@studio.example"])
        assert again["status"] == "input_required"
    done = await chat.say("yes", attendees=["bo@studio.example"])
    assert done["status"] == "confirmation_required"
    assert chat.invited() == ["bo@studio.example"]


async def test_a_word_of_the_name_does_not_pick_a_mailbox(monkeypatch):
    rows = [
        {"displayName": "Juno", "email": "juno1101@example.com"},
        {"displayName": "Juno", "email": "juno@studio.example"},
    ]
    chat = Chat(monkeypatch, rows)
    await chat.say("meet Juno", attendee_names=["Juno"])
    result = await chat.say("Juno at 6", hour=18, attendees=["juno@studio.example"])
    assert result["reason_code"] == "calendar_guest_address_unconfirmed"
    done = await chat.say("use the 1101 one", attendees=["juno1101@example.com"])
    assert done["status"] == "confirmation_required"


async def test_only_the_owner_can_remove_a_guest(chat):
    await chat.say("meet Ari and Drew", attendee_names=["Ari", "Drew"])
    guessed = await chat.say("6 PM works", hour=18, removed_guests=["Drew"])
    assert guessed["reason_code"] == "calendar_guest_removal_unconfirmed"
    done = await chat.say("yes, leave them out", removed_guests=["Drew"])
    assert done["status"] == "confirmation_required"
    assert chat.invited() == ["ari@example.com"]


async def test_a_new_name_with_an_omitted_guest_is_corrected_in_the_same_turn(chat):
    await chat.say("meet Ari", attendee_names=["Ari"])
    context = chat.context("add Cy too")
    result = await chat.call(context, attendee_names=["Cy"])
    assert result["reason_code"] == "calendar_guests_omitted" and result["waiting"] == ["Ari"]
    done = await chat.call(context, attendee_names=["Ari", "Cy"])
    assert done["status"] == "confirmation_required"
    assert chat.invited() == ["ari@example.com", "cy@example.com"]


async def test_a_separate_meeting_starts_clean_and_keeps_the_earlier_card(chat):
    await chat.say("meet Ari", attendee_names=["Ari"])
    chat.supersede.return_value = "pending"
    done = await chat.say("also book Cy at 6", hour=18, attendee_names=["Cy"], new_meeting=True)
    assert done["status"] == "confirmation_required" and chat.invited() == ["cy@example.com"]
    assert chat.supersede.await_args.kwargs["expire"] is False


async def test_new_meeting_cannot_be_used_to_drop_a_waiting_guest(chat):
    await chat.say("meet Ari and Drew", attendee_names=["Ari", "Drew"])
    result = await chat.say("Ari at 6", hour=18, attendee_names=["Ari"], new_meeting=True)
    assert result["reason_code"] == "calendar_new_meeting_unconfirmed"
    chat.service.propose.assert_not_awaited()


async def test_a_correction_retires_the_earlier_card_before_anything_else(chat):
    await chat.say("meet Ari", attendee_names=["Ari"])
    first = chat.state[PENDING]["proposal_id"]
    result = await chat.say("add Bo", attendee_names=["Ari", "Bo"])
    assert result["status"] == "input_required"
    assert chat.supersede.await_args.kwargs == {
        "user_id": "owner",
        "proposal_id": first,
        "expire": True,
    }
    assert chat.state[PENDING] is None and chat.state[CARD] is None
    refused = await tools.confirm_prepared_calendar_proposal(chat.context("yes"), first)
    assert refused["reason_code"] == "calendar_review_superseded"
    chat.service.execute.assert_not_awaited()


async def test_a_booked_meeting_closes_its_guest_list(chat):
    await chat.say("meet Ari", attendee_names=["Ari"])
    chat.supersede.return_value = "executed"
    done = await chat.say("now book Cy", attendee_names=["Cy"])
    assert done["status"] == "confirmation_required" and chat.invited() == ["cy@example.com"]


async def test_an_ended_connection_is_rechecked_before_a_new_review(chat):
    await chat.say("meet Ari", attendee_names=["Ari"])
    chat.rows = [row for row in ROWS if row["displayName"] != "Ari Vale"]
    result = await chat.say("6 PM", hour=18)
    assert result["people"][0]["status"] == "not_found"


async def test_a_roster_from_another_owner_conversation_or_day_is_ignored(chat):
    await chat.say("meet Drew", attendee_names=["Drew"])
    context = chat.context("hello")
    assert guest_review.load_roster(context, "create") is not None
    for key, value in (("hussh:user_id", "other"), ("hussh:conversation_id", "other")):
        held = chat.state[key]
        chat.state[key] = value
        assert guest_review.load_roster(context, "create") is None
        chat.state[key] = held
    chat.state[guest_review.STATE_GUEST_ROSTER]["create"]["expires_at"] = time.time() - 1
    assert guest_review.load_roster(context, "create") is None


async def test_an_unproven_address_is_asked_about(chat):
    result = await chat.say("meet the new person", attendees=["invented@example.net"])
    assert result["reason_code"] == "calendar_guest_address_unconfirmed"
    chat.service.propose.assert_not_awaited()


async def test_the_title_may_not_list_someone_who_is_not_invited(monkeypatch, chat):
    context = chat.context("meet Ari, Cy and Drew tomorrow")
    result = await chat.call(
        context, title="Call with Ari, Cy and Drew", attendee_names=["Ari", "Cy"]
    )
    assert result["reason_code"] == "calendar_guests_not_invited"
    assert result["unlisted_names"] == ["Drew"]
    # The owner's own list is checked even when the title is neutral.
    neutral = await Chat(monkeypatch).say("meet Ari and Cy tomorrow", attendee_names=["Ari"])
    assert neutral["unlisted_names"] == ["Cy"]


@pytest.mark.parametrize(
    "title",
    [
        "Call with Ari about Cy",
        "Ari, Q3 budget and hiring",
        "Planning",
        "Ari and planning review",
        "Meeting with Ari",
        "Ari and the team",
    ],
)
def test_an_ordinary_title_is_not_read_as_a_guest_list(title):
    owner = "book Ari to talk Q3 budget, hiring and planning review about Cy"
    rows = [*ROWS, {"displayName": "Theo Park", "email": "theo@example.com"}]
    assert unlisted_names(title, ["Ari Vale"], rows, owner_text=owner) == []


class _Log:
    def __init__(self):
        self.records: list[dict] = []

    async def append(self, kind, payload, expected_seq=None):
        assert expected_seq in (None, len(self.records))
        self.records.append({"seq": len(self.records) + 1, "kind": kind, "payload": payload})


async def test_a_replaced_proposal_can_never_be_claimed():
    log = _Log()

    async def history():
        return list(log.records), len(log.records)

    store = PodActionProposalStore(
        log_resolver=lambda: log, hushh_id="pod", verified_history=history
    )
    calendar = PodCalendarProposalStore(store=store, connections=Mock())
    ids = [
        (await store.issue(kind="calendar", owner_id="owner", payload={"plan": {}}))["proposal_id"]
        for _ in range(2)
    ]
    assert await calendar.supersede(user_id="other", proposal_id=ids[0]) is None
    assert await calendar.supersede(user_id="owner", proposal_id=ids[0], expire=False) == "pending"
    assert await calendar.supersede(user_id="owner", proposal_id=ids[0]) == "expired"
    assert await store.claim(proposal_id=ids[0], owner_id="owner", kind="calendar") is None
    # One already being carried out is reported, never expired.
    assert await store.claim(proposal_id=ids[1], owner_id="owner", kind="calendar") is not None
    assert await calendar.supersede(user_id="owner", proposal_id=ids[1]) == "executing"


async def test_parallel_calls_share_one_roster(chat):
    context = chat.context("meet Ari, Bo and Drew")
    names = ["Ari", "Bo", "Drew"]
    results = await asyncio.gather(*(chat.call(context, attendee_names=names) for _ in range(3)))
    assert {result["status"] for result in results} == {"input_required"}
    assert len(chat.state[guest_review.STATE_GUEST_ROSTER]["create"]["guests"]) == 3
