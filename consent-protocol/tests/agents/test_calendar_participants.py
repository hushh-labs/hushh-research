"""Who the owner asked for, whatever One passes. Every case failed before the intake existed.

The intake model is replaced by a synthetic reader, so these prove what the server does
with a reading. ``scripts/eval_calendar_participants.py`` checks the reading itself on the
real models with the same sentences.
"""

from __future__ import annotations

import asyncio
import copy
import json
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from google.adk.flows.llm_flows.functions import deep_merge_dicts
from google.adk.sessions.state import State

from hushh_mcp.agents.calendar import guest_review, participant_intake, tools
from hushh_mcp.agents.calendar.read_offer import STATE_EVENT_OFFER
from hushh_mcp.one_adk import contacts_tool, person_lookup, request_secrets
from hushh_mcp.one_adk.chat_task_state import chat_task_instruction
from hushh_mcp.services.google_calendar_proposals import SqlCalendarProposalStore
from tests.agents.calendar_participants import intake, use_contacts_grant
from tests.agents.test_calendar_guest_review import CARD, PENDING, Chat

ROWS = [
    {"displayName": name, "email": email, "publicPersonRef": email}
    for name, email in [
        ("Ankit Rao", "ankit@example.com"),
        ("Giri Nath", "giri@example.com"),
        ("Jhumma Sen", "jhumma@example.com"),
        ("Roop Lal", "roop@example.com"),
        ("Ari Vale", "ari@example.com"),
        ("Bo Reed", "bo.home@example.com"),
        ("Bo Reed", "bo@studio.example"),
        ("Mary Chen", "mary@example.com"),
        ("Nalia Shore", "nalia@example.com"),
        ("Anna Bell", "anna@example.org"),
    ]
]


@pytest.fixture
def chat(monkeypatch):
    return Chat(monkeypatch, ROWS)


@pytest.fixture
def directory(monkeypatch):
    searched: list[str] = []

    async def read(_owner, name, _chat=""):
        searched.append(name)
        return person_lookup._Directory("observed")

    monkeypatch.setattr(person_lookup, "_directory", read)
    return searched


def no_card(chat, result):
    chat.service.propose.assert_not_awaited()
    assert result["status"] == "input_required" and not chat.state.get(CARD)
    return result


# --- Nobody the owner named is left out ------------------------------------------------


@pytest.mark.parametrize(
    ("text", "people", "passed", "missing"),
    [
        (
            "schedule a meet with ankit, giri, jhumma at 5 earliest",
            ["ankit", "giri", "jhumma"],
            ["Ankit", "Giri"],
            ["jhumma"],
        ),
        ("schedule a meet with giri, jhumma at 5", ["giri", "jhumma"], ["Giri"], ["jhumma"]),
        ("call roop about Hussh Launch tomorrow", ["roop"], [], ["roop"]),
        ("meet ankit giri jhumma at 5", ["ankit", "giri", "jhumma"], ["Jhumma"], ["ankit", "giri"]),
    ],
)
async def test_a_guest_one_left_out_blocks_the_card_until_one_adds_them(
    chat, text, people, passed, missing
):
    chat.reader.people[text] = people
    context = chat.context(text)
    result = no_card(chat, await chat.call(context, attendee_names=passed))
    assert result["reason_code"] == "calendar_guests_not_invited"
    assert result["unlisted_names"] == missing
    # A time change on a later turn does not forget them either.
    later = no_card(chat, await chat.say("make it 6 PM", hour=18, attendee_names=passed))
    assert later["unlisted_names"] == missing
    done = await chat.say("ok", attendee_names=people)
    assert done["status"] == "confirmation_required"
    assert chat.invited() == sorted(f"{name}@example.com" for name in people)


@pytest.mark.parametrize(
    ("text", "title", "people", "invited"),
    [
        ("catch up with Jhumma, Design Sync at 5", "Design Sync", ["Jhumma"], "jhumma"),
        ("meet Jhumma about R&D at 5", "R&D", ["Jhumma"], "jhumma"),
        ("meet Jhumma, Review Budget, 5 PM", "Review Budget", ["Jhumma"], "jhumma"),
        ("schedule a call with Microsoft Teams for me only", "Microsoft Teams", [], None),
        ("meet Jhumma and Discuss at 5", "Discuss", ["Jhumma"], "jhumma"),
        ("Design Review with Jhumma at 4", "Design Review", ["Jhumma"], "jhumma"),
        ("meet Jhumma urgent at 5", "Urgent", ["Jhumma"], "jhumma"),
        ("meet Jhumma, talk hiring", "Talk hiring", ["Jhumma"], "jhumma"),
        ("call Jhumma and share notes", "Share notes", ["Jhumma"], "jhumma"),
        ("sync with Jhumma and review Q4", "Review Q4", ["Jhumma"], "jhumma"),
        ("Product Review with Jhumma at 3", "Product Review", ["Jhumma"], "jhumma"),
    ],
)
async def test_an_ordinary_title_topic_or_app_is_never_a_missing_guest(
    chat, text, title, people, invited
):
    chat.reader.people[text] = people
    done = await chat.say(text, title=title, attendee_names=people)
    assert done["status"] == "confirmation_required"
    assert chat.invited() == ([f"{invited}@example.com"] if invited else [])


async def test_a_request_that_could_not_be_read_never_becomes_nobody(chat, monkeypatch):
    failing = AsyncMock(side_effect=TimeoutError)
    monkeypatch.setattr(participant_intake, "_ask", failing)
    result = no_card(chat, await chat.say("Meet Ari and Bo", attendee_names=["Ari"]))
    assert result["reason_code"] == "calendar_request_unread" and failing.await_count == 2
    # The same request is read again on the next call, and nobody was lost.
    monkeypatch.setattr(participant_intake, "_ask", chat.reader)
    assert no_card(chat, await chat.say("5 PM", attendee_names=["Ari"]))["unlisted_names"] == ["Bo"]


@pytest.mark.parametrize("phrase", ["Dana", "ari vale", "a@example.com"])
async def test_a_reading_may_only_quote_the_owner(monkeypatch, phrase):
    text = "meet Ari, ana.a@example.com"
    monkeypatch.setattr(
        participant_intake, "_ask", AsyncMock(return_value=intake([phrase], messages=[text]))
    )
    read = await participant_intake.read_participants(
        SimpleNamespace(state={}, invocation_id="t"), change="create", messages=[text], on_list=[]
    )
    assert read is None


async def test_two_people_with_close_names_are_never_counted_as_one(monkeypatch):
    chat = Chat(monkeypatch, [*ROWS, {"displayName": "Rob Hart", "email": "rob@example.com"}])
    chat.reader.people["meet ro and rob"] = ["ro", "rob"]
    result = await chat.say("meet ro and rob", attendee_names=["Rob"])
    assert no_card(chat, result)["unlisted_names"] == ["ro"]


async def test_two_meetings_in_one_message_are_two_cards(chat):
    text = "Book Ari at 5 and Jhumma at 6"
    chat.reader.people[text] = [
        {"phrase": "Ari", "meeting": 1},
        {"phrase": "Jhumma", "meeting": 2},
    ]
    context = chat.context(text)
    first = await chat.call(context, attendee_names=["Ari"])
    assert first["status"] == "confirmation_required"
    assert first["also_requested"]["people"] == ["Jhumma"]
    second = await chat.call(context, hour=18, attendee_names=["Jhumma"], new_meeting=True)
    assert second["status"] == "confirmation_required"
    assert chat.invited() == ["jhumma@example.com"] and len(chat.reader.requests) == 1


@pytest.fixture
async def two_cards(chat):
    """Ari at 5 on screen, and Jhumma at 6 waiting behind it."""
    text = "Book Ari at 5 and Jhumma at 6"
    chat.reader.people[text] = [
        {"phrase": "Ari", "meeting": 1},
        {"phrase": "Jhumma", "meeting": 2},
    ]
    context = chat.context(text)
    await chat.call(context, attendee_names=["Ari"])
    await chat.call(context, hour=18, attendee_names=["Jhumma"], new_meeting=True)
    return chat


def cards(chat):
    payload = chat.state[CARD]["payload"]
    return [(one["attendees"], one["startAt"][11:13]) for one in (payload, *payload["also"])]


ARI, JHUMMA, BO = ["ari@example.com"], ["jhumma@example.com"], "bo@studio.example"


async def test_two_guest_cards_from_one_message_both_reach_the_app(two_cards):
    assert cards(two_cards) == [(ARI, "17"), (JHUMMA, "18")]
    assert len(tools._waiting_cards(two_cards.state)) == 2


@pytest.mark.parametrize(
    ("said", "call", "changed", "kept"),
    [
        ("make Ari's 4", {"attendee_names": ["Ari"]}, ARI, 1),
        ("make Jhumma's 4", {"attendee_names": ["Jhumma"]}, JHUMMA, 0),
        # Nobody named: the card the owner is looking at, which is the first one.
        ("make it 4", {}, ARI, 1),
        ("make the later one 4", {"title": "Meeting with Jhumma"}, JHUMMA, 0),
        # One marked the edit as a new meeting. The owner asked for no other one.
        ("make Jhumma's 4", {"attendee_names": ["Jhumma"], "new_meeting": True}, JHUMMA, 0),
        ("make Ari's 4", {"attendee_names": ["Ari"], "new_meeting": True}, ARI, 1),
    ],
)
async def test_an_edit_changes_the_right_card_and_keeps_the_other(
    two_cards, said, call, changed, kept
):
    before = [one["proposal_id"] for one in tools._waiting_cards(two_cards.state)]
    done = await two_cards.say(said, hour=16, **call)
    assert done["status"] == "confirmation_required"
    assert cards(two_cards) == [(changed, "16")]
    assert two_cards.state[CARD]["payload"]["stillOpen"] == [before[kept]]
    # The old version of the edited card can no longer be confirmed.
    ended = [
        one.kwargs["proposal_id"]
        for one in two_cards.supersede.await_args_list
        if one.kwargs.get("expire", True)
    ]
    assert ended == [before[1 - kept]]


async def test_another_meeting_with_the_same_person_is_not_an_edit(two_cards, monkeypatch):
    asked = SimpleNamespace(separate=True)
    monkeypatch.setattr(guest_review, "owner_answer", AsyncMock(return_value=asked))
    context = two_cards.context("book one more with Jhumma")
    assert not await guest_review.is_waiting_meeting(context, ["Jhumma"])
    asked.separate = False
    assert await guest_review.is_waiting_meeting(context, ["Jhumma"])
    assert not await guest_review.is_waiting_meeting(context, ["Ari", "Jhumma"])
    assert not await guest_review.is_waiting_meeting(context, [])


async def test_one_guest_of_a_waiting_card_does_not_mean_that_card(chat, monkeypatch):
    await chat.say("Book Ari and Jhumma at 5", attendee_names=["Ari", "Jhumma"])
    same = AsyncMock(return_value=SimpleNamespace(separate=False))
    monkeypatch.setattr(guest_review, "owner_answer", same)
    context = chat.context("book Ari at 6")
    assert not await guest_review.is_waiting_meeting(context, ["Ari"])
    assert await guest_review.is_waiting_meeting(context, ["Jhumma", "Ari"])


async def test_one_more_meeting_with_someone_still_being_asked_about_is_its_own(chat):
    await chat.say("Book Bo at 5", attendee_names=["Bo"])
    context = chat.context("and a separate one with Bo at 8")
    asks_again = guest_review._asks_again
    for separate in (True, False):
        reading = SimpleNamespace(separate=separate)
        assert asks_again(context, "create", "", ["Bo"], reading) is not separate


async def test_only_the_card_one_names_is_checked_for_an_answer(two_cards, monkeypatch):
    [ari, jhumma] = [one["proposal_id"] for one in tools._waiting_cards(two_cards.state)]
    asked = AsyncMock(return_value=None)
    service = SimpleNamespace(proposals=SimpleNamespace(executed_receipt=asked))
    monkeypatch.setattr(tools, "_calendar_service", lambda *_args: service)
    for named, checked in ((jhumma, jhumma), (ari, ari), ("", ari)):
        found = await tools.confirm_prepared_calendar_proposal(two_cards.context("done?"), named)
        assert found["reason_code"] == "calendar_owner_confirmation_required"
        assert found["proposal_id"] == asked.await_args.kwargs["proposal_id"] == checked


async def test_a_second_try_at_one_meeting_is_not_a_second_card(chat):
    context = chat.context("Book Ari at 5")
    await chat.call(context, attendee_names=["Ari"])
    await chat.call(context, hour=18, attendee_names=["Ari"])
    assert cards(chat) == [(ARI, "18")]


async def test_asking_about_the_second_meeting_keeps_the_first_card(chat):
    text = "Book Ari at 5 and Bo at 6"
    chat.reader.people[text] = [{"phrase": "Ari", "meeting": 1}, {"phrase": "Bo", "meeting": 2}]
    context = chat.context(text)
    first = await chat.call(context, attendee_names=["Ari"])
    asked = await chat.call(context, hour=18, attendee_names=["Bo"], new_meeting=True)
    assert asked["status"] == "input_required" and len(asked["next_steps"]) == 2
    assert asked["open_reviews"] == [first["proposal_id"]]
    assert cards(chat) == [(ARI, "17")]
    # Answering for Bo prepares Bo's meeting beside Ari's.
    tapped = asked["next_steps"][1]["label"]
    done = await chat.say(tapped, hour=18, attendee_names=["Bo"])
    assert done["status"] == "confirmation_required"
    assert cards(chat) == [(["bo@studio.example"], "18")]
    assert chat.state[CARD]["payload"]["stillOpen"] == [first["proposal_id"]]


@pytest.mark.parametrize("second", ["Jhumma", "Bo"])
async def test_two_meetings_asked_for_at_the_same_moment_do_not_mix(chat, monkeypatch, second):
    """One sends both calls side by side, and each one waits on its own reads."""
    text = f"Book Ari at 5 and {second} at 6"
    chat.reader.people[text] = [{"phrase": "Ari", "meeting": 1}, {"phrase": second, "meeting": 2}]
    read, waits = guest_review.read_participants, [0.03, 0]

    async def slowly(*args, **kwargs):
        wait = waits.pop(0)  # The first meeting's read comes back last.
        intake = await read(*args, **kwargs)
        await asyncio.sleep(wait)
        return intake

    monkeypatch.setattr(guest_review, "read_participants", slowly)
    context = chat.context(text)
    first, other = await asyncio.gather(
        chat.call(context, attendee_names=["Ari"]),
        chat.call(context, hour=18, attendee_names=[second], new_meeting=True),
    )
    assert first["status"] == "confirmation_required"
    if second == "Bo":
        assert other["reason_code"] == "recipient_choice_needed"
        assert other["open_reviews"] == [first["proposal_id"]]
        assert cards(chat) == [(ARI, "17")]
    else:
        assert cards(chat) == [(ARI, "17"), (JHUMMA, "18")]
    assert len(chat.reader.requests) == 1  # One message is read once, for both.


async def test_an_edit_to_one_card_keeps_the_question_about_the_other_meeting(chat):
    text = "Book Ari at 5 and Bo at 6"
    chat.reader.people[text] = [{"phrase": "Ari", "meeting": 1}, {"phrase": "Bo", "meeting": 2}]
    context = chat.context(text)
    await chat.call(context, attendee_names=["Ari"])
    asked = await chat.call(context, hour=18, attendee_names=["Bo"], new_meeting=True)
    await chat.say("make Ari's 4", hour=16, attendee_names=["Ari"])
    assert cards(chat) == [(ARI, "16")]
    ari = chat.state[CARD]["payload"]["proposalId"]
    done = await chat.say(asked["next_steps"][1]["label"], hour=18, attendees=[f"Bo Reed <{BO}>"])
    assert done["status"] == "confirmation_required" and cards(chat) == [([BO], "18")]
    assert chat.state[CARD]["payload"]["stillOpen"] == [ari]


@pytest.mark.parametrize("marked", [True, False])
async def test_what_side_by_side_calls_save_keeps_both_meetings_apart(chat, marked):
    """ADK joins what the calls saved key by key. A list one of them moved must not come back."""
    text = "Book Ari at 5 and Bo at 6"
    chat.reader.people[text] = [{"phrase": "Ari", "meeting": 1}, {"phrase": "Bo", "meeting": 2}]
    context = chat.context(text)
    before = copy.deepcopy(chat.state)
    calls = [SimpleNamespace(**{**vars(context), "state": State(chat.state, {})}) for _ in "12"]
    first, asked = await asyncio.gather(
        chat.call(calls[0], attendee_names=["Ari"]),
        chat.call(calls[1], hour=18, attendee_names=["Bo"], new_meeting=True),
    )
    saved = {}
    for call in calls:
        saved = deep_merge_dicts(saved, copy.deepcopy(call.state._delta))
    chat.state = {**before, **json.loads(json.dumps(saved))}
    # One can mark the answer as a new meeting. It is still Bo's, and Ari's card stays.
    tapped = asked["next_steps"][1]["label"]
    done = await chat.say(tapped, hour=18, attendees=[f"Bo Reed <{BO}>"], new_meeting=marked)
    assert done["status"] == "confirmation_required"
    assert cards(chat) == [([BO], "18")]
    assert chat.state[CARD]["payload"]["stillOpen"] == [first["proposal_id"]]
    assert not [one for one in chat.supersede.await_args_list if one.kwargs.get("expire", True)]


async def test_the_second_meeting_needs_no_mark_when_the_message_named_both(chat):
    text = "Book Ari at 5 and Jhumma at 6"
    chat.reader.people[text] = [
        {"phrase": "Ari", "meeting": 1},
        {"phrase": "Jhumma", "meeting": 2},
    ]
    context = chat.context(text)
    await chat.call(context, attendee_names=["Ari"])
    # Someone the owner never named still joins nothing.
    refused = await chat.call(context, hour=18, attendee_names=["Bo"])
    assert refused["reason_code"] == "calendar_guests_not_requested"
    await chat.call(context, hour=18, attendee_names=["Jhumma"])
    assert cards(chat) == [(ARI, "17"), (JHUMMA, "18")]


async def test_calling_it_off_ends_every_card_and_one_answered_card_ends_alone(two_cards):
    [ari, jhumma] = [one["proposal_id"] for one in tools._waiting_cards(two_cards.state)]

    async def supersede(*, proposal_id, expire=True, **_ids):
        return "executed" if proposal_id == ari else "expired" if expire else "pending"

    two_cards.supersede.side_effect = supersede
    await tools.withdraw_rejected_review(two_cards.context("thanks"))
    assert [one["proposal_id"] for one in tools._waiting_cards(two_cards.state)] == [jhumma]
    await tools.withdraw_rejected_review(two_cards.context("forget it"))
    assert tools._waiting_cards(two_cards.state) == []


async def test_calling_it_off_leaves_no_card_that_can_still_be_confirmed(two_cards):
    waiting = {one["proposal_id"] for one in tools._waiting_cards(two_cards.state)}
    before = two_cards.supersede.await_count
    await tools.withdraw_rejected_review(two_cards.context("forget it"))
    ended = two_cards.supersede.await_args_list[before:]
    assert {one.kwargs["proposal_id"] for one in ended if one.kwargs.get("expire", True)} == waiting
    assert tools._waiting_cards(two_cards.state) == []


TWO_MEETINGS = "the first one works for Ari. now set up 30 min with Jhumma the same evening"


def two_meetings(chat):
    chat.reader.people[TWO_MEETINGS] = [
        {"phrase": "Ari", "meeting": 1},
        {"phrase": "Jhumma", "meeting": 2},
    ]
    return chat.context(TWO_MEETINGS)


async def test_a_call_that_names_nobody_never_joins_two_meetings(chat):
    context = two_meetings(chat)
    first = no_card(chat, await chat.call(context))
    assert first["reason_code"] == "calendar_meeting_not_named"
    assert first["meetings"] == [["Ari"], ["Jhumma"]]
    # Nobody was put on a list, so naming one meeting is not leaving the other person out.
    done = await chat.call(context, attendee_names=["Ari"])
    assert done["status"] == "confirmation_required" and chat.invited() == ["ari@example.com"]
    assert done["also_requested"]["people"] == ["Jhumma"]


async def test_a_second_try_marked_as_new_is_still_the_same_meeting(chat, monkeypatch):
    """One was told to call again with the exact time, and added new_meeting to that call.

    Ari is named in the message before, so reading only the newest one would lose Ari and
    ask about Jhumma, who belongs to the other meeting.
    """
    earlier, now = "find 30 min with Ari", "the first one works. now set up 30 min with Jhumma"
    chat.reader.people[earlier] = [{"phrase": "Ari", "meeting": 1}]
    chat.reader.people[now] = [{"phrase": "Jhumma", "meeting": 2}]
    chat.context(earlier)
    context = chat.context(now)
    monkeypatch.setattr(tools, "_newest_list_was_for", lambda _context: ["Jhumma"])
    first = await tools.propose_calendar_event(
        context, title="Catch up", attendee_names=["Ari"], opening_ordinal=1
    )
    assert first["reason_code"] == "calendar_opening_list_changed"
    done = await chat.call(context, attendee_names=["Ari"], new_meeting=True)
    assert done["status"] == "confirmation_required" and chat.invited() == ["ari@example.com"]


async def test_someone_else_or_a_prepared_card_still_starts_a_new_meeting(chat):
    context = two_meetings(chat)
    await chat.call(context, attendee_names=["Ari"])
    # Ari's card is prepared, so the next call is another meeting whoever is on it.
    reading = await guest_review.owner_answer(context)
    assert not guest_review._asks_again(context, "create", "", ["Ari"], reading)
    assert not await guest_review.is_waiting_meeting(context, ["Ari"])
    second = await chat.call(context, hour=18, attendee_names=["Jhumma"], new_meeting=True)
    assert second["status"] == "confirmation_required"
    assert chat.invited() == ["jhumma@example.com"]


# --- Edits keep what the owner added ---------------------------------------------------


async def test_a_pending_addition_survives_a_partial_call_and_a_time_change(chat):
    await chat.say("meet Ari", attendee_names=["Ari"])
    chat.service.propose.reset_mock()
    partial = await chat.say("add Bo", attendee_names=["Bo"])
    assert partial["reason_code"] == "calendar_guests_omitted"
    later = await chat.say("make it 6 PM", hour=18)
    assert {p["name"]: p["status"] for p in later["people"]} == {
        "Ari": "matched_unique",
        "Bo": "ambiguous",
    }
    chat.service.propose.assert_not_awaited()


async def test_a_correction_swaps_the_person_without_a_second_question(chat):
    await chat.say("meet Ari and Drew", attendee_names=["Ari", "Drew"])
    text = "I meant Jhumma, not Drew"
    chat.reader.people[text] = [{"phrase": "Jhumma", "instead_of": "Drew"}]
    chat.reader.operation = "correct"
    done = await chat.say(text, attendee_names=["Ari", "Jhumma"])
    assert done["status"] == "confirmation_required"
    assert chat.invited() == ["ari@example.com", "jhumma@example.com"]


async def test_a_title_may_not_keep_a_guest_the_owner_removed(chat):
    await chat.say("meet Ari and Drew", attendee_names=["Ari", "Drew"])
    args = {"attendee_names": ["Ari"], "removed_guests": ["Drew"]}
    chat.reader.removed["skip Drew and book"] = {"skip Drew": ["Drew"]}
    context = chat.context("skip Drew and book")
    result = await chat.call(context, title="Call with Ari and Drew", **args)
    assert no_card(chat, result)["reason_code"] == "calendar_title_names_removed_guest"
    done = await chat.call(context, title="Call with Ari", attendee_names=["Ari"])
    assert done["status"] == "confirmation_required"


@pytest.fixture
def reschedule(chat, monkeypatch):
    shown = SimpleNamespace(
        ids=["event-a"], calendar_id="primary", account_id="default", id_at=lambda _: "event-a"
    )
    chat.state[STATE_EVENT_OFFER] = "offer"
    monkeypatch.setattr(tools, "current_calendar_read_offer", lambda *_a, **_k: shown)
    monkeypatch.setattr(tools, "_source_account", lambda *_a, **_k: "default")
    monkeypatch.setattr(tools, "_read_binding", AsyncMock(return_value=("a", "b", "1", "c")))

    async def change(text, *, operation="none", **args):
        chat.reader.operation = operation
        return await tools.propose_calendar_reschedule(
            chat.context(text),
            event_ordinal=1,
            start_at="2099-11-06T18:00:00Z",
            end_at="2099-11-06T18:30:00Z",
            **args,
        )

    return change


def plan(chat):
    payload = chat.service.propose.await_args.kwargs["payload"]
    return {key: payload[key] for key in ("attendees", "add_attendees") if key in payload}


@pytest.mark.parametrize("added", [{"attendee_names": ["Ari"]}, {"add_attendees": ["a@b.co"]}])
async def test_an_empty_replacement_with_an_addition_is_refused_before_anything_changes(
    chat, reschedule, added
):
    result = no_card(chat, await reschedule("add Ari to it", attendees=[], **added))
    assert result["reason_code"] == "calendar_guest_change_conflict"
    assert not guest_review.stored_rosters(chat.state.get) and not chat.reader.requests


async def test_an_addition_stays_an_addition_and_a_new_list_stays_a_list(chat, reschedule):
    waiting = await reschedule("add Bo to it", operation="add", attendee_names=["Bo"])
    assert waiting["people"][0]["status"] == "ambiguous"
    # The answer arrives as if it were the whole list. It must not drop the current guests.
    chat.reader.chosen["the studio one"] = ["the studio one"]
    await reschedule("the studio one", attendees=["bo@studio.example"])
    assert plan(chat) == {"add_attendees": ["bo@studio.example"]}


async def test_a_replacement_survives_a_later_answer(chat, reschedule):
    await reschedule("make it just Bo", operation="replace", attendees=["Bo"])
    chat.reader.chosen["the studio one"] = ["the studio one"]
    await reschedule("the studio one", add_attendees=["bo@studio.example"])
    assert plan(chat) == {"attendees": ["bo@studio.example"]}


async def test_a_person_one_left_out_of_an_edit_blocks_it(chat, reschedule):
    result = await reschedule("add Ari and Cleo to it", operation="add", attendee_names=["Ari"])
    assert no_card(chat, result)["unlisted_names"] == ["Cleo"]


# --- Only the owner settles a person ---------------------------------------------------


@pytest.mark.parametrize(("said", "full"), [("Mark", "Mary Chen"), ("Nali", "Nalia Shore")])
@pytest.mark.parametrize("first", ["name", "full", "address"])
async def test_retrying_with_a_suggested_name_is_not_the_owners_yes(chat, said, full, first):
    address = f"{full.split()[0].lower()}@example.com"
    context = chat.context(f"meet {said}")
    if first == "name":
        asked = no_card(chat, await chat.call(context, attendee_names=[said]))
        assert asked["people"][0]["status"] == "similar_name_needs_clarification"
    for args in (
        {"attendee_names": [full]},
        {"attendee_names": [said, full]},
        {"attendees": [f"{full} <{address}>"]},
        {"attendees": [address]},
    ):
        no_card(chat, await chat.call(context, **args))
    # Another message that does not answer the question changes nothing.
    no_card(chat, await chat.say("make it 6 PM", hour=18, attendee_names=[full]))


@pytest.mark.parametrize("answer", ["yes", "yes, Mary", "Mary Chen", "I meant Mary"])
async def test_the_owners_own_answer_settles_the_suggested_person_at_once(chat, answer):
    await chat.say("meet Mark", attendee_names=["Mark"])
    chat.reader.chosen[answer] = [answer]
    done = await chat.say(answer, attendee_names=["Mary Chen"])
    assert done["status"] == "confirmation_required" and chat.invited() == ["mary@example.com"]


@pytest.mark.parametrize("answer", ["no", "not Mary", "who is Mary's manager? no"])
async def test_refusing_a_suggestion_never_picks_it(chat, answer):
    await chat.say("meet Mark", attendee_names=["Mark"])
    result = await chat.say(answer, attendee_names=["Mark"])
    assert no_card(chat, result)["people"][0]["name"] == "Mark"


async def test_one_address_inside_another_authorizes_nobody(chat):
    text = "invite joanna@example.org"
    chat.reader.people[text] = ["joanna@example.org"]
    no_card(chat, await chat.say(text, attendees=["anna@example.org"]))
    assert not participant_intake.typed_addresses("joanna@example.org") & {"anna@example.org"}
    done = await chat.say("yes joanna@example.org", attendees=["joanna@example.org"])
    assert done["status"] == "confirmation_required" and chat.invited() == ["joanna@example.org"]


def tool_showed(chat, *addresses):
    """A lookup earlier in this chat returned these addresses. The owner never typed them."""
    part = SimpleNamespace(
        function_response=SimpleNamespace(response={"connections": list(addresses)})
    )
    chat.events.append(
        SimpleNamespace(
            author="one", invocation_id="turn-0", content=SimpleNamespace(role="user", parts=[part])
        )
    )


@pytest.mark.parametrize(
    ("text", "address"),
    [("Meet Mark", "mary@example.com"), ("Meet Ari", "stranger@elsewhere.example")],
)
async def test_an_address_a_tool_showed_earlier_is_not_the_owners_choice(chat, text, address):
    tool_showed(chat, address)
    name = text.split()[-1]
    context = chat.context(text)
    for guest in (address, f"{name} <{address}>", f"{address} <{address}>"):
        no_card(chat, await chat.call(context, attendees=[guest]))
    later = await chat.say("make it 6 PM", hour=18, attendees=[address])
    no_card(chat, later)


# --- Easy answers work the first time --------------------------------------------------


@pytest.fixture
def two_lists(monkeypatch):
    rows = [
        *ROWS,
        {"displayName": "Jhumma Das", "email": "jhumma1101@mail.example"},
        {"displayName": "Jhumma Das", "email": "jdas@hussh.example"},
    ]
    return Chat(monkeypatch, [row for row in rows if row["email"] != "jhumma@example.com"])


async def test_every_choice_across_everyone_is_one_button_in_order(two_lists):
    asked = await two_lists.say("meet Jhumma and Bo", attendee_names=["Jhumma", "Bo"])
    assert [step["label"] for step in asked["next_steps"]] == [
        "Jhumma Das, j… (mail.example)",
        "Jhumma Das, j… (hussh.example)",
        "Bo Reed, b… (example.com)",
        "Bo Reed, b… (studio.example)",
    ]
    # With buttons there is no number to say, and one typed anyway still counts from the top.
    assert not any("number" in choice for one in asked["people"] for choice in one["choices"])
    two_lists.reader.chosen["2 and 4"] = ["2", "4"]
    done = await two_lists.say(
        "2 and 4", attendees=["Jhumma <jdas@hussh.example>", "Bo <bo@studio.example>"]
    )
    assert done["status"] == "confirmation_required"
    assert two_lists.invited() == ["bo@studio.example", "jdas@hussh.example"]


async def test_numbers_stay_the_same_while_some_are_still_open(two_lists):
    await two_lists.say("meet Jhumma and Bo", attendee_names=["Jhumma", "Bo"])
    two_lists.reader.chosen["2"] = ["2"]
    left = await two_lists.say("2", attendees=["Jhumma <jdas@hussh.example>"])
    assert [step["label"][:7] for step in left["next_steps"]] == ["Bo Reed", "Bo Reed"]
    two_lists.reader.chosen["4 please"] = ["4"]
    done = await two_lists.say("4 please", attendees=["Bo <bo@studio.example>"])
    assert done["status"] == "confirmation_required"


@pytest.mark.parametrize("answer", ["2", "#2", "the second one", "the hussh one", "2, at 6 PM"])
async def test_a_short_answer_settles_the_choice_without_another_question(two_lists, answer):
    await two_lists.say("meet Jhumma", attendee_names=["Jhumma"])
    two_lists.reader.chosen[answer] = [answer.split(",")[0]]
    done = await two_lists.say(answer, attendees=["jdas@hussh.example"])
    assert done["status"] == "confirmation_required"


@pytest.mark.parametrize("answer", ["2 PM", "at 2", "make it 2:30", "1", "the first one"])
async def test_a_time_or_another_number_never_picks_the_choice(two_lists, answer):
    await two_lists.say("meet Jhumma", attendee_names=["Jhumma"])
    two_lists.reader.chosen[answer] = [answer] if answer in ("1", "the first one") else []
    no_card(two_lists, await two_lists.say(answer, attendees=["jdas@hussh.example"]))


async def test_skipping_someone_and_booking_takes_one_message(chat):
    await chat.say("meet Giri and Dev", attendee_names=["Giri", "Dev"])
    chat.reader.removed["skip dev and book"] = {"skip dev": ["Dev"]}
    done = await chat.say("skip dev and book", attendee_names=["Giri"], removed_guests=["Dev"])
    assert done["status"] == "confirmation_required" and chat.invited() == ["giri@example.com"]


# --- Where a name may be searched ------------------------------------------------------


@pytest.mark.parametrize(
    "limit",
    [
        "Find {} in my connections only, no directory",
        "Find {} in my connections only, skip the directory",
        "Look for {}, leave the directory out",
        "Find {}, but don't look outside my connections",
    ],
)
async def test_a_narrow_search_never_reaches_the_directory(chat, directory, limit):
    context = chat.context(limit.format("Lani"))
    person_lookup.apply_people_scope(context, "connections")
    assert person_lookup.connections_only(context)
    assert person_lookup.owner_said(context, ["Lani"]) == []
    [person] = await person_lookup.lookup_people("owner", ["Lani"], directory_names=[], rows=ROWS)
    assert person.unchecked == (person_lookup.DIRECTORY,) and directory == []


@pytest.mark.parametrize(
    "text",
    [
        "Not only my connections, look everywhere",
        "No, search the directory",
        "Look for Lani on Hussh outside my connections",
    ],
)
def test_an_explicit_wider_search_ends_the_limit(chat, text):
    first = chat.context("Find Lani in my connections only")
    person_lookup.apply_people_scope(first, "connections")
    assert person_lookup.connections_only(first)
    later = chat.context(text)
    person_lookup.apply_people_scope(later, "anywhere")
    assert not person_lookup.connections_only(later)


async def test_a_name_one_changed_does_not_inherit_the_owners_permission(chat, directory):
    await chat.say("meet Ros", attendee_names=["Ros"])
    assert directory == ["Ros"]
    directory.clear()
    await chat.say("make it 6 PM", hour=18, attendee_names=["Rosalind"])
    assert "Rosalind" not in directory and set(directory) <= {"Ros"}


# --- Ended reviews ---------------------------------------------------------------------


@pytest.mark.parametrize("status", ["expired", "executed"])
async def test_a_card_ended_in_the_app_never_lends_its_guests(chat, status):
    await chat.say("meet Ari", attendee_names=["Ari"])
    chat.card_status = status  # DELETE or /cancel, or a confirm, outside the chat.
    context = chat.context("block focus time at 6, just me")
    await tools.withdraw_rejected_review(context)
    assert "Ari" not in chat_task_instruction(chat.state.get)
    done = await chat.call(context, hour=18, title="Focus time")
    assert done["status"] == "confirmation_required" and chat.invited() == []


async def test_a_card_cancelled_during_the_turn_is_seen_by_the_tool_itself(chat):
    await chat.say("meet Ari", attendee_names=["Ari"])
    chat.card_status = "expired"
    done = await chat.say("block focus time at 6, just me", hour=18)
    assert done["status"] == "confirmation_required" and chat.invited() == []


async def test_calling_off_an_unfinished_meeting_forgets_its_guests(chat):
    await chat.say("meet Ari and Bo", attendee_names=["Ari", "Bo"])
    await tools.withdraw_rejected_review(chat.context("never mind"))
    done = await chat.say("block focus time at 6, just me", hour=18)
    assert done["status"] == "confirmation_required" and chat.invited() == []


async def test_a_failed_contact_choice_still_retires_the_earlier_card(chat, monkeypatch):
    await chat.say("meet Ari", attendee_names=["Ari"])
    earlier = chat.state[PENDING]["proposal_id"]
    monkeypatch.setattr(
        contacts_tool, "resolve_calendar_contact_attendees", AsyncMock(return_value=None)
    )
    result = await chat.say("use the other contact", contact_ordinals=[2])
    assert result["reason_code"] == "contact_selection_unavailable"
    assert chat.supersede.await_args.kwargs == {"user_id": "owner", "proposal_id": earlier}
    assert not chat.state[PENDING] and not chat.state[CARD]


async def test_a_second_cancel_never_reports_that_the_change_went_ahead():
    rows = {"gcal_a": "pending"}

    async def execute(sql, params):
        held = rows.get(params.get("proposal_id"))
        if sql.lstrip().startswith("UPDATE"):
            if held != "pending":
                return SimpleNamespace(data=[])
            rows[params["proposal_id"]] = "expired"
            return SimpleNamespace(data=[{"status": "expired"}])
        return SimpleNamespace(data=[{"status": held}] if held else [])

    store = SqlCalendarProposalStore(execute)
    cancel = lambda: store.supersede(user_id="owner", proposal_id="gcal_a")  # noqa: E731
    assert [await cancel(), await cancel()] == ["expired", "expired"]
    rows.clear()  # The row is purged by a later change: its ending is unknown, not a booking.
    assert await cancel() is None
    rows["gcal_a"] = "executing"
    assert await cancel() == "executing"


# --- Google Contacts -------------------------------------------------------------------


@pytest.fixture
def contacts(monkeypatch, chat):
    """The real offer and selection code, with a grant that can be changed mid-call."""
    from hushh_mcp.one_adk import pod_connector_tools

    binding = ("credential", "subject", "1", "contacts.readonly")
    monkeypatch.setattr(pod_connector_tools, "pod_tool_owner", AsyncMock(return_value="owner"))
    use_contacts_grant(monkeypatch, lambda *_: binding)

    def offer(*people):
        value = contacts_tool._ContactAttendeeOffer(
            owner_id="owner",
            conversation_id="chat",
            grant_binding=binding,
            emails=[email for _, email in people],
            groups=[(i, i) for i in range(1, len(people) + 1)],
            names=[name for name, _ in people],
            labels=[name for name, _ in people],
            turn=f"turn-{chat.turn}",
        )
        chat.state[contacts_tool.STATE_CONTACT_ATTENDEE_OFFER] = (
            request_secrets.store_request_secret(value.model_dump_json())
        )

    return offer


async def test_a_new_contacts_search_cannot_relabel_a_choice_in_flight(chat, contacts, monkeypatch):
    contacts(("Juno", "juno@private.example"))
    active = guest_review.active_connections

    async def search_again(owner, *, fresh=False):
        # A parallel search replaces the offer while this call is waiting.
        contacts(("Quinn", "quinn@private.example"))
        return await active(owner, fresh=fresh)

    monkeypatch.setattr(guest_review, "active_connections", search_again)
    done = await chat.say("meet Juno", contact_ordinals=[1])
    assert done["status"] == "confirmation_required"
    assert chat.service.propose.await_args.kwargs["contact_selection"][0] == [
        "juno@private.example"
    ]
    roster = guest_review.load_roster(chat.context("check"), "create")
    assert [guest.name for guest in roster.guests] == ["Juno"]


async def test_the_same_mailbox_twice_keeps_its_own_name(chat, contacts):
    contacts(("Juno", "juno@private.example"), ("Quinn", "quinn@private.example"))
    picked = await contacts_tool.resolve_calendar_contact_attendees(chat.context("x"), [2, 1])
    assert dict(zip(picked.names, picked.emails, strict=True)) == {
        "Juno": "juno@private.example",
        "Quinn": "quinn@private.example",
    }


async def test_after_a_restart_the_prompt_asks_to_choose_the_contact_again(chat, contacts):
    contacts(("Juno", "juno@private.example"))
    await chat.say("meet Juno", contact_ordinals=[1])
    assert '"settled"' in chat_task_instruction(chat.state.get)
    request_secrets._values.clear()  # The process and everything it held are gone.
    prompt = chat_task_instruction(chat.state.get)
    [review] = json.loads(prompt.split("):\n", 1)[1].split("\n", 1)[0])["calendar"]
    [guest] = review["guests"]
    assert guest["still_open"] and guest["status"] == "choose_this_contact_again"
    assert not review["review_covers_everyone"]


# --- What the model may see ------------------------------------------------------------


def test_a_directory_match_keeps_a_private_reference_for_a_later_request(monkeypatch):
    page = {
        "projection": {
            "status": "observed",
            "items": [{"reference": "candidate_1", "name": "Dev Kumar", "relationship": "none"}],
        },
        "observations": [{"reference": "candidate_1", "kind": "person", "id": "account-7"}],
    }
    monkeypatch.setattr(
        "hushh_mcp.services.pod_information_discovery.private_information_discovery",
        lambda _owner: SimpleNamespace(client=SimpleNamespace(read=Mock(return_value=page))),
    )
    found = person_lookup._with_directory(
        person_lookup.PersonLookup("Dev", "not_found"),
        person_lookup._read_directory("owner", "Dev"),
    )
    assert found.directory[0]["person_ref"] == "account-7"
    assert "account-7" not in json.dumps(found.public())
    assert "person_ref" not in json.dumps(found.public())


async def test_guests_keep_their_day_long_limit(chat):
    await chat.say("meet Bo", attendee_names=["Bo"])
    held = guest_review.load_roster(chat.context("x"), "create")
    assert held.expires_at <= time.time() + 24 * 60 * 60
