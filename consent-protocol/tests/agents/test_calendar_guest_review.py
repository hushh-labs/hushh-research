"""A Calendar review appears only when every requested guest is settled."""

from __future__ import annotations

import asyncio
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from google.genai import types

from hushh_mcp.agents.calendar import guest_review, participant_intake, tools
from hushh_mcp.one_adk import choice_answer, email_draft_recipients
from hushh_mcp.services.google_calendar_service import GoogleCalendarService
from hushh_mcp.services.pod_action_proposals import PodActionProposalStore
from hushh_mcp.services.pod_google_connections import PodCalendarProposalStore
from tests.agents.calendar_participants import Reader, agrees, ones_question, spoken
from tests.helpers.choice_reader import ChoiceReader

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
        self.reader = Reader()
        monkeypatch.setattr(participant_intake, "_ask", self.reader)
        monkeypatch.setattr(participant_intake, "_look_again", agrees)
        self.answers = ChoiceReader()
        monkeypatch.setattr(choice_answer, "_ask", self.answers)
        self.events: list = []
        self.result = None
        self.state = {
            "hussh:user_id": "owner",
            "hussh:conversation_id": "chat",
            "hussh:timezone": "UTC",
            "temp:one_execution_surface": "typed_chat",
            "temp:one_calendar_review_contract": True,
        }
        self.turn = 0
        self.proposed: list[dict] = []
        # Where the last card stands before this chat changes it.
        self.card_status = "pending"

        async def supersede(*, expire=True, **_ids):
            if self.card_status == "pending" and expire:
                return "expired"
            return self.card_status

        self.supersede = AsyncMock(side_effect=supersede)
        validator = GoogleCalendarService(db=SimpleNamespace(), connections=SimpleNamespace())

        async def propose(*, user_id, action, payload, **_kwargs):
            plan = validator._validate_plan(action=action, payload=payload)
            earlier = [one["turn"] for one in self.proposed]
            self.proposed.append({"turn": self.turn, **payload})
            nth = earlier.count(self.turn)
            return {
                "proposal_id": f"gcal_{nth:012d}{self.turn:012d}",
                "expires_at": "2099-11-06T00:00:00Z",
                "plan": plan,
                "undoable": True,
            }

        self.service = SimpleNamespace(
            propose=AsyncMock(side_effect=propose),
            execute=AsyncMock(return_value={"action": "create", "event": {}}),
            proposals=SimpleNamespace(supersede=self.supersede),
        )
        monkeypatch.setattr(tools, "get_google_calendar_service", lambda: self.service)
        monkeypatch.setattr(email_draft_recipients, "_active_connections", lambda _o: self.rows)

    def context(self, text):
        # One asked what the last call told it to, unless the test says what it said instead.
        last = f"turn-{self.turn}"
        if question := ones_question(self.result):
            if not any(e.author != "user" and e.invocation_id == last for e in self.events):
                self.events.append(spoken(question, last))
        self.result = None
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
        self.result = await tools.propose_calendar_event(
            context,
            title=title,
            start_at=f"2099-11-06T{hour:02d}:00:00Z",
            end_at=f"2099-11-06T{hour:02d}:30:00Z",
            **args,
        )
        return self.result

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
    chat.reader.chosen["the studio one for Bo"] = ["the studio one for Bo"]
    waiting = await chat.say("the studio one for Bo", attendees=["bo@studio.example"])
    assert [p["name"] for p in waiting["people"] if p["status"] != "matched_unique"] == ["Drew"]
    done = await chat.say(
        "Drew is drew@example.net", attendees=["Drew <drew@example.net>"], hour=18
    )
    assert chat.invited() == ["ari@example.com", "bo@studio.example", "drew@example.net"]
    # A new time keeps all three guests on the draft without sending an invitation.
    revised = await chat.say("7 PM instead", hour=19)
    assert len(chat.invited()) == 3
    for review in (done, revised):
        assert review["status"] == "confirmation_required"
        assert review["message"].startswith("Draft only.")
        assert review["confirm_label"] in review["message"]
    assert not chat.state[CARD]["payload"].get("autoExecute")
    chat.service.execute.assert_not_awaited()


async def test_only_an_event_with_no_guests_is_added_without_a_question(chat):
    def runs():
        return chat.state[CARD]["payload"].get("autoExecute", False)

    alone = await chat.say("block 5 PM for planning")
    assert runs() and chat.state[CARD]["payload"]["sendUpdates"] is False
    # Nothing has been added yet when One replies, so it may not say so.
    assert "Do not say it is done" in alone["message"]
    assert "meet.google.com" not in str(alone)
    chat.service.execute.assert_not_awaited()
    await chat.say("meet Ari at 5", attendee_names=["Ari"])
    assert not runs()
    chat.state["hussh:voice_context"] = {"voice_settings": {"require_tap_confirmation": True}}
    await chat.say("block 6 PM for planning", hour=18)
    assert not runs()


@pytest.mark.parametrize("field", ["title", "description", "location"])
async def test_chat_cannot_supply_its_own_meet_link_before_booking(chat, field):
    link = "https://meet.google.com/abc-defg-hij"
    result = await chat.say("block 5 PM for planning", **{field: link})
    assert result["reason_code"] == "calendar_unverified_meet_link"
    assert link not in str(result)
    chat.service.propose.assert_not_awaited()
    chat.service.execute.assert_not_awaited()


async def test_an_address_without_a_name_is_not_guessed_onto_waiting_guests(chat):
    await chat.say("meet Drew and Ros", attendee_names=["Drew", "Ros"])
    result = await chat.say("it is sam@example.net", attendees=["sam@example.net"])
    assert result["reason_code"] == "calendar_guest_address_unbound"
    assert result["waiting"] == ["Drew", "Ros"]


async def test_the_address_one_guest_was_waiting_for_settles_them_at_once(chat):
    await chat.say("meet Ari and Drew", attendee_names=["Ari", "Drew"])
    done = await chat.say("use d.lane@example.net", attendees=["d.lane@example.net"])
    assert done["status"] == "confirmation_required"
    assert chat.invited() == ["ari@example.com", "d.lane@example.net"]


async def test_an_address_that_is_someone_new_leaves_the_waiting_guest_open(chat):
    await chat.say("meet Ari and Drew", attendee_names=["Ari", "Drew"])
    text = "also add sam@example.net"
    chat.reader.people[text] = ["sam@example.net"]
    waiting = await chat.say(text, attendee_names=["Ari", "Drew"], attendees=["sam@example.net"])
    assert {p["name"]: p["status"] for p in waiting["people"]} == {
        "Ari": "matched_unique",
        "Drew": "not_found",
        "sam@example.net": "matched_unique",
    }


async def test_an_ambiguous_mailbox_is_never_preselected(chat):
    guessed = await chat.say("book Bo", attendees=["bo@studio.example"])
    assert guessed["people"][0]["status"] == "ambiguous"
    assert len(guessed["people"][0]["choices"]) == 2
    # Words that single out neither mailbox are read back once, and only a later turn settles it.
    context = chat.context("the usual one")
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
    chat.reader.chosen["use the 1101 one"] = ["the 1101 one"]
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
    done = await chat.say("also book Cy at 6", hour=18, attendee_names=["Cy"], new_meeting=True)
    assert done["status"] == "confirmation_required" and chat.invited() == ["cy@example.com"]
    assert all(call.kwargs.get("expire") is False for call in chat.supersede.await_args_list)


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
    }
    assert chat.state[PENDING] is None and chat.state[CARD] is None
    refused = await tools.confirm_prepared_calendar_proposal(chat.context("yes"), first)
    assert refused["reason_code"] == "calendar_review_superseded"
    chat.service.execute.assert_not_awaited()


async def test_a_booked_meeting_closes_its_guest_list(chat):
    await chat.say("meet Ari", attendee_names=["Ari"])
    chat.card_status = "executed"
    done = await chat.say("now book Cy", attendee_names=["Cy"])
    assert done["status"] == "confirmation_required" and chat.invited() == ["cy@example.com"]


async def test_an_ended_connection_is_rechecked_before_a_new_review(chat, monkeypatch):
    from hushh_mcp.services import pod_information_discovery

    await chat.say("meet Ari", attendee_names=["Ari"])
    # A just-ended connection can still be in the cached owner feed.
    current = [row for row in ROWS if row["displayName"] != "Ari Vale"]
    discovery = SimpleNamespace(
        list_connections=lambda *, user_id, fresh=False: current if fresh else ROWS
    )
    monkeypatch.setattr(
        pod_information_discovery, "private_information_discovery", lambda _owner: discovery
    )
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
    guest_review.stored_rosters(chat.state.get)["create"]["expires_at"] = time.time() - 1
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
    assert len(guest_review.stored_rosters(chat.state.get)["create"]["guests"]) == 3


async def test_guests_are_looked_up_while_the_request_is_read_within_the_same_limits(
    chat, monkeypatch
):
    """The two waits overlap, and starting sooner never searches for anyone else."""
    from hushh_mcp.one_adk import person_lookup

    searched: list[str] = []
    looking = asyncio.Event()
    read = chat.reader

    async def directory(_owner, name, _chat=""):
        searched.append(name)
        looking.set()
        return person_lookup._Directory("observed", ())

    async def ask(*args, **kwargs):
        # Finishes only once the lookup has started, so a serial order would time out.
        await asyncio.wait_for(looking.wait(), 2)
        return await read(*args, **kwargs)

    monkeypatch.setattr(person_lookup, "_directory", directory)
    monkeypatch.setattr(participant_intake, "_ask", ask)
    asked = await chat.say("meet Ari and Drew", attendee_names=["Ari", "Drew", "Zed Invented"])
    assert asked["status"] == "input_required"
    # Each person once. A name only One produced is never searched.
    assert [name.casefold() for name in searched] == ["drew"]


async def test_an_early_lookup_keeps_to_my_connections_when_asked(chat, monkeypatch):
    from hushh_mcp.one_adk import person_lookup

    directory = AsyncMock()
    monkeypatch.setattr(person_lookup, "_directory", directory)
    text = "meet Ari and Drew, only my connections"
    chat.reader.people[text] = ["Ari", "Drew"]
    asked = await chat.say(text, attendee_names=["Ari", "Drew"], people_scope="connections")
    assert asked["status"] == "input_required"
    directory.assert_not_awaited()


async def test_a_new_time_keeps_everyone_without_reading_the_guests_again(monkeypatch):
    rows = [*ROWS, {"displayName": "Kal Moss", "email": "kal@example.com"}]
    chat = Chat(monkeypatch, rows)
    await chat.say("meet Ari and Cy", attendee_names=["Ari", "Cy"])
    read = len(chat.reader.requests)
    for text in ("make it 6", "6:30 pm instead"):
        assert (await chat.say(text, hour=18))["status"] == "confirmation_required"
        assert chat.invited() == ["ari@example.com", "cy@example.com"]
    assert len(chat.reader.requests) == read
    # A guest One adds by itself is still refused when the owner only changed the time.
    added = await chat.say("make it 7", hour=19, attendee_names=["Kit"])
    assert added["status"] != "confirmation_required"
    # "kal" is tomorrow in Hindi, and here it is also someone the owner knows.
    await chat.say("make it 6 kal", hour=18)
    assert len(chat.reader.requests) > read


async def test_a_number_that_could_be_a_choice_is_read(chat):
    await chat.say("meet Bo", attendee_names=["Bo"])
    read = len(chat.reader.requests)
    await chat.say("make it 2", hour=14)
    assert len(chat.reader.requests) == read + 1


async def test_missing_lookup_key_never_crashes_and_preserves_settled_guests(monkeypatch):
    from hushh_mcp.one_adk import chat_task_state

    rows = [
        {"displayName": "Girisangar J", "email": "giri@example.com", "publicPersonRef": "giri"},
        {"displayName": "Sharu Khan", "email": "sharu@example.com", "publicPersonRef": "sharu"},
    ]
    chat = Chat(monkeypatch, rows)
    first_msg = "Book a meeting tomorrow with Girisangar, Sharukh, and Ankit"
    chat.reader.people[first_msg] = ["Girisangar", "Sharukh", "Ankit"]
    first = await chat.say(
        first_msg,
        attendee_names=["Girisangar", "Sharukh", "Ankit"],
    )
    assert first["status"] == "input_required"
    task = chat_task_state.get_held_task(chat.state.get)
    assert task is not None and task.connector == "calendar"
    assert any(p["name"] == "Girisangar J" and p["status"] == "settled" for p in task.people)

    # Even if lookup_people drops a normalized key on retry, guest_review falls back cleanly.
    original_lookup = guest_review.lookup_people

    async def partial_lookup(owner, names, **kwargs):
        res = await original_lookup(owner, names, **kwargs)
        return [item for item in res if item.name != "Sharu Khan"]

    monkeypatch.setattr(guest_review, "lookup_people", partial_lookup)
    chat.reader.chosen["Yes, invite Sharu Khan"] = ["Sharu Khan"]
    second = await chat.say(
        "Yes, invite Sharu Khan",
        attendee_names=["Girisangar J", "Sharu Khan", "Ankit"],
    )
    assert second["status"] == "input_required"
    statuses = {p["name"]: p["status"] for p in second["people"]}
    assert statuses["Girisangar"] == "matched_unique"
    assert statuses["Sharu Khan"] == "matched_unique"
    assert statuses["Ankit"] == "not_found"

    held_after = chat_task_state.get_held_task(chat.state.get)
    assert held_after is not None
    settled_names = {p["name"] for p in held_after.people if p["status"] == "settled"}
    assert {"Girisangar J", "Sharu Khan"} <= settled_names
    assert held_after.missing_field == "guests: Ankit"


async def test_unexpected_guest_review_error_recovers_without_losing_settled_guests(monkeypatch):
    from hushh_mcp.one_adk import chat_task_state

    chat = Chat(monkeypatch)
    await chat.say("meet Ari and Drew", attendee_names=["Ari", "Drew"])
    monkeypatch.setattr(
        guest_review,
        "lookup_people",
        AsyncMock(side_effect=RuntimeError("synthetic edge failure")),
    )
    recovered = await chat.say("add Drew", attendee_names=["Ari", "Drew"])
    assert recovered["status"] == "input_required"
    assert recovered["reason_code"] == "calendar_guest_review_recovered"
    assert recovered["waiting"] == ["Drew"]
    held = chat_task_state.get_held_task(chat.state.get)
    assert held is not None
    assert any(p["name"] == "Ari Vale" and p["status"] == "settled" for p in held.people)


@pytest.mark.parametrize("arg", [[], ["Sharukh"], ["Sharu Khan"]])
async def test_taken_suggestion_is_bound_to_the_owner_and_held_time(monkeypatch, arg):
    """A guest-only correction cannot replace the meeting time or release an incomplete roster."""
    import json

    from hushh_mcp.one_adk import people_context, person_lookup
    from hushh_mcp.one_adk.chat_task_state import get_held_task, record_chat_task_facts

    monkeypatch.setattr(
        person_lookup, "_read_directory", lambda *a, **k: person_lookup._Directory("observed")
    )
    monkeypatch.setattr(people_context, "past_addresses", AsyncMock(return_value={}))
    chat = Chat(
        monkeypatch,
        [
            {
                "displayName": "Sharu Khan",
                "email": "sharu@example.invalid",
                "publicPersonRef": "sharu",
            },
            {
                "displayName": "Girisangar J",
                "email": "giri@example.invalid",
                "publicPersonRef": "giri",
            },
        ],
    )
    first, reply = "Meet Sharukh, Giri and Ankit tonight", "Yes, invite Sharu Khan"
    names = ["Sharukh", "Giri", "Ankit"]
    chat.reader.people[first] = names
    chat.reader.chosen[reply] = ["Sharu Khan"]
    await chat.say(first, hour=22, attendee_names=names)
    chat.state = json.loads(json.dumps(chat.state))
    context = chat.context(reply)
    result = await chat.call(context, hour=17, attendee_names=arg)
    record_chat_task_facts(
        SimpleNamespace(name="propose_calendar_event"),
        context,
        result,
        args={
            "title": "Planning",
            "start_at": "2099-11-06T17:00:00Z",
            "end_at": "2099-11-06T17:30:00Z",
            "attendee_names": arg,
        },
    )
    task = get_held_task(context.state.get)
    assert result["status"] == "input_required"
    assert task is not None and task.connector == "calendar"
    roster = guest_review.saved_rosters(context.state.get)[-1]
    assert roster.active == ["Sharu Khan", "Giri"]
    assert roster.pending_resolution == ["Ankit"]
    assert roster.draft == {
        "start_at": "2099-11-06T22:00:00Z",
        "end_at": "2099-11-06T22:30:00Z",
    }
    assert task.event["start_at"] == roster.draft["start_at"]
    assert task.event["end_at"] == roster.draft["end_at"]
    chat.service.propose.assert_not_awaited()
    chat.service.execute.assert_not_awaited()


async def test_guest_review_reopens_only_while_the_same_grant_and_proposal_are_live(
    chat, monkeypatch
):
    """Review recovery uses a sealed pending proposal and cannot claim a write."""
    import json
    from datetime import UTC, datetime

    from google.adk.sessions import Session

    from hushh_mcp.one_adk.external_read_projection import durable_external_read_projection
    from hushh_mcp.one_adk.pending_chat_reviews import active_reviews
    from hushh_mcp.services import pod_action_proposals, pod_google_connections
    from tests.test_action_card_history import _answer, _live, _tool, _user

    log = _Log()

    async def history():
        return list(log.records), len(log.records)

    store = PodActionProposalStore(
        log_resolver=lambda: log, hushh_id="pod", verified_history=history
    )
    monkeypatch.setattr(pod_action_proposals, "pod_action_proposals", lambda: store)
    binding = ("owner", "calendar", "cred1", "subject", "1", "calendar.write")
    current = AsyncMock(return_value=binding)
    monkeypatch.setattr(pod_google_connections.PodGoogleConnections, "read_grant_binding", current)
    propose = chat.service.propose.side_effect

    async def issue(**kwargs):
        result = await propose(**kwargs)
        plan = {
            **result["plan"],
            "connection_binding": list(binding),
            "account_id": "default",
            "chat_conversation_id": "chat",
        }
        issued = await store.issue(
            kind="calendar",
            owner_id="owner",
            payload={"action": "create", "plan": plan, "credential_id": "cred1"},
        )
        return {
            **result,
            "plan": plan,
            "proposal_id": issued["proposal_id"],
            "expires_at": datetime.fromtimestamp(
                issued["expires_at_ms"] / 1000, tz=UTC
            ).isoformat(),
        }

    chat.service.propose.side_effect = issue
    prompt = "Meet Ari at 10 PM"
    context = chat.context(prompt)
    context.session.id = "chat"
    result = await chat.call(context, hour=22, attendee_names=["Ari"])
    card = chat.state[CARD]
    turn = context.invocation_id
    event = _tool(turn, "propose_calendar_event", result, **{CARD: card})
    assert card["payload"]["attendeeNames"] == {"ari@example.com": "Ari Vale"}
    assert "attendeeNames" in json.dumps(_live(event))
    assert "cy@example.com" not in json.dumps(card)
    session = durable_external_read_projection(
        Session(
            id="chat",
            app_name="one",
            user_id="owner",
            state=chat.state,
            events=[_user(turn, prompt), event, _answer(turn, "Draft ready.")],
        )
    )
    assert CARD not in session.state
    restored = await active_reviews(session, "owner", "chat")
    assert restored["sourceId"] == "a-turn-1"
    assert restored["calendar"]["proposalId"] == result["proposal_id"]
    assert restored["calendar"]["attendees"] == ["ari@example.com"]
    assert "autoExecute" not in restored["calendar"] and "cred1" not in json.dumps(restored)
    assert not await active_reviews(session, "other", "chat")
    assert not await active_reviews(session, "owner", "other")
    assert not await active_reviews(
        session.model_copy(update={"events": session.events[:-1]}), "owner", "chat"
    )
    current.return_value = (*binding[:-1], "different")
    assert not await active_reviews(session, "owner", "chat")
    current.return_value = binding
    assert len(log.records) == 1
    await store.supersede(proposal_id=result["proposal_id"], owner_id="owner", kind="calendar")
    assert not await active_reviews(session, "owner", "chat")
    chat.service.execute.assert_not_awaited()
