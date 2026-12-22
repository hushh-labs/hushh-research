"""Ways One could lose a guest, reuse the wrong list or leave a dead card live. All must fail.

Each case replays the owner's words with the tool call a careless model would make.
Everything is synthetic: no model, network or real address book.
"""

from __future__ import annotations

import json
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from hushh_mcp.agents.calendar import guest_review, owner_answer, tools
from hushh_mcp.agents.calendar.read_offer import STATE_EVENT_OFFER
from hushh_mcp.one_adk import contacts_tool, person_lookup
from hushh_mcp.one_adk.chat_task_state import STATE_REVIEW_WITHDRAWN, chat_task_instruction
from hushh_mcp.services.pod_action_proposals import PodActionProposalStore
from hushh_mcp.services.pod_google_connections import PodCalendarProposalStore
from tests.agents.test_calendar_guest_review import CARD, PENDING, Chat, _Log

BINDING = ("credential", "subject", "1", "contacts.readonly")


@pytest.fixture
def chat(monkeypatch):
    return Chat(monkeypatch)


def reply(chat, text):
    """One's visible answer to the latest turn."""
    chat.events.append(
        SimpleNamespace(
            author="one",
            content=SimpleNamespace(parts=[SimpleNamespace(text=text, thought=False)]),
            invocation_id=f"turn-{chat.turn}",
            partial=False,
        )
    )


def blocked(chat, result):
    chat.service.propose.assert_not_awaited()
    assert CARD not in chat.state
    return result["status"] == "input_required"


@pytest.mark.parametrize(
    "text",
    [
        "Meet Ari and Bo",
        "meet ari and bo tomorrow at 5",
        "Meet Ros and Kit at 5 PM",  # Nobody the owner is connected to.
        "Lunch with Kit tomorrow",
        "Ari, Bo and Ros at 5",
        "Invite Ros",
        "invite ros and kit",
        "lunch with mom and dad tomorrow",
    ],
)
@pytest.mark.parametrize("guests", [{}, {"attendees": []}, {"attendee_names": []}])
async def test_a_request_that_names_people_never_gets_a_card_without_them(chat, text, guests):
    result = await chat.say(text, **guests)
    assert blocked(chat, result)
    assert result["reason_code"] == "calendar_guests_not_invited"


@pytest.mark.parametrize(
    ("text", "missing"),
    [
        ("Meet Ros and Ari", "Ros"),
        ("Meet Ari and Ros tomorrow", "Ros"),
        ("Meet Ari and drew", "drew"),
        ("Meet Ari, Ros tomorrow at 5", "Ros"),
        ("Meet Ari & Ros at 5", "Ros"),
        ("Meet Ari/Ros at 5", "Ros"),
        ("Meet Ari at 5. Also invite Ros", "Ros"),
        ("Meet Ari and Cy", "Cy"),
        ("schedule ari cy sync", "cy"),
    ],
)
async def test_a_name_the_model_left_out_blocks_even_with_a_neutral_title(chat, text, missing):
    result = await chat.say(text, title="Planning", attendee_names=["Ari"])
    assert blocked(chat, result) and result["unlisted_names"] == [missing]
    # Repeating the same call, a later time change, or calling the name "not a guest"
    # never gets past it: only the owner can leave a person out.
    again = await chat.call(chat.context("make it 6 PM"), hour=18, attendee_names=["Ari"])
    assert blocked(chat, again) and again["unlisted_names"] == [missing]
    denied = await chat.say("6 PM please", attendee_names=["Ari"], not_guests=[missing])
    assert blocked(chat, denied)
    assert denied["reason_code"] == "calendar_guest_removal_unconfirmed"
    done = await chat.say(f"leave {missing} out", attendee_names=["Ari"], removed_guests=[missing])
    assert done["status"] == "confirmation_required" and chat.invited() == ["ari@example.com"]


async def test_the_list_is_captured_before_the_time_is_known(chat):
    first = await chat.call(chat.context("Meet Ari and Bo"), clarification="guests")
    assert blocked(chat, first)
    reply(chat, "What time works?")
    later = await chat.say("5 PM")
    assert blocked(chat, later) and set(later["unlisted_names"]) == {"Ari", "Bo"}


async def test_a_time_question_with_no_tool_call_still_keeps_the_first_request(chat):
    chat.context("Meet Ari and Ros")
    reply(chat, "Sure. What time?")
    later = await chat.say("5 PM", attendee_names=["Ari"])
    assert blocked(chat, later) and later["unlisted_names"] == ["Ros"]


async def test_an_earlier_finished_topic_is_not_part_of_this_request(chat):
    chat.context("Tell me about Ros and Kit")
    reply(chat, "They are two people in your notes.")
    done = await chat.say("Meet Ari at 5", attendee_names=["Ari"])
    assert done["status"] == "confirmation_required"


@pytest.mark.parametrize(
    "text",
    [
        "Block tomorrow 5 PM for focus time",
        "Book a 30-minute Planning meeting tomorrow at 9 AM Asia/Kolkata.",
        "Add a dentist appointment on Friday at 3 PM",
        "Remind me to call the bank at 5",
        "Schedule Q3 planning on Monday",
        "I need to meet the bank at 5",
    ],
)
async def test_an_event_that_names_nobody_needs_no_extra_step(chat, text):
    assert (await chat.say(text))["status"] == "confirmation_required"
    assert chat.invited() == []


@pytest.mark.parametrize(
    "text", ["Meet Ari and discuss the budget", "Meet Ari, 30 minutes, review only"]
)
async def test_words_that_are_not_people_never_hold_up_a_named_guest(chat, text):
    result = await chat.say(text, attendee_names=["Ari"])
    assert result["status"] == "confirmation_required" and chat.invited() == ["ari@example.com"]


async def test_a_name_after_a_dash_has_to_be_accounted_for(chat):
    result = await chat.say("Meet Ari \u2014 Ros too", attendee_names=["Ari"])
    assert blocked(chat, result) and result["unlisted_names"] == ["Ros"]


async def test_topics_are_cleared_by_one_typed_claim_and_not_asked_again(chat):
    text = "Meet Ari at 5 about Design and Budget"
    first = await chat.say(text, attendee_names=["Ari"])
    if first["status"] == "input_required":
        topics = first["unlisted_names"]
        first = await chat.call(
            SimpleNamespace(**vars(chat.context(text))), attendee_names=["Ari"], not_guests=topics
        )
    assert first["status"] == "confirmation_required" and chat.invited() == ["ari@example.com"]


@pytest.mark.parametrize(
    "answer",
    [
        "no keep everyone",
        "No, keep everyone",
        "no",
        "don't remove Drew",
        "yes keep Drew",
        "keep them all",
        "6 PM works",
        "what about Drew?",
        "Drew is coming, leave the title out",
    ],
)
async def test_a_second_call_is_never_the_owners_answer(chat, answer):
    names = ["Ari", "Drew"]
    await chat.say("meet Ari and Drew", attendee_names=names)
    asked = await chat.say("6 PM", hour=18, attendee_names=["Ari"], removed_guests=["Drew"])
    assert asked["reason_code"] == "calendar_guest_removal_unconfirmed"
    reply(chat, "Should I leave Drew out?")
    context = chat.context(answer)
    for _ in range(3):
        result = await chat.call(context, attendee_names=["Ari"], removed_guests=["Drew"])
        assert blocked(chat, result)
    kept = await chat.call(context, attendee_names=names)
    assert [person["name"] for person in kept["people"]] == names


@pytest.mark.parametrize("answer", ["yes", "yes, leave them out", "ok drop Drew", "remove Drew"])
async def test_clear_owner_words_do_remove_a_guest(chat, answer):
    await chat.say("meet Ari and Drew", attendee_names=["Ari", "Drew"])
    await chat.say("6 PM", hour=18, removed_guests=["Drew"])
    done = await chat.say(answer, attendee_names=["Ari"], removed_guests=["Drew"])
    assert done["status"] == "confirmation_required" and chat.invited() == ["ari@example.com"]


async def test_a_yes_to_something_else_does_not_remove_anyone(chat):
    await chat.say("meet Ari and Drew", attendee_names=["Ari", "Drew"])
    await chat.say("6 PM", removed_guests=["Drew"])
    chat.context("what is the weather?")
    late = await chat.say("yes", removed_guests=["Drew"])
    assert blocked(chat, late)


def test_removal_words_apply_to_the_person_they_name():
    assert owner_answer.removes("drop Bo and keep Ari", "Bo", ["Ari"])
    assert not owner_answer.removes("drop Bo and keep Ari", "Ari", ["Bo"])
    assert not owner_answer.removes("drop Bo", "Ari", ["Bo"], just_asked=True)
    assert owner_answer.removes("Drew ko hata do", "Drew", [])
    assert not owner_answer.removes("Drew ko mat hatao", "Drew", [])


def test_a_removal_reaches_only_the_names_it_covers():
    everyone = ["Bo", "Dev", "Cy", "Ari"]
    dropped = [
        name
        for name in everyone
        if owner_answer.removes(
            "drop Bo, Dev and Cy, Ari is coming", name, [n for n in everyone if n != name]
        )
    ]
    assert dropped == ["Bo", "Dev", "Cy"]
    assert not owner_answer.removes("Drew is coming, leave Ari out", "Drew", ["Ari"])


async def test_new_meeting_cannot_shed_guests_after_a_no(chat):
    await chat.say("meet Ari and Drew", attendee_names=["Ari", "Drew"])
    await chat.say("Ari at 6", attendee_names=["Ari"], new_meeting=True)
    for text in ("no, same meeting", "keep everyone", "6 PM"):
        result = await chat.say(text, attendee_names=["Ari"], new_meeting=True)
        assert blocked(chat, result)


# --- Google Contacts -------------------------------------------------------------------


@pytest.fixture
def contacts(monkeypatch, chat):
    """One chosen contact, "Juno", whose address may only travel behind a reference."""
    from hushh_mcp.one_adk import pod_connector_tools

    grant = SimpleNamespace(binding=BINDING)
    monkeypatch.setattr(pod_connector_tools, "pod_tool_owner", AsyncMock(return_value="owner"))
    # The real module loads only inside an owner's own cloud agent.
    monkeypatch.setitem(
        sys.modules,
        "hushh_mcp.pod_connectors.google_people",
        SimpleNamespace(contacts_grant_binding=lambda *_: grant.binding),
    )
    monkeypatch.setattr(
        contacts_tool,
        "resolve_calendar_contact_attendees",
        AsyncMock(return_value=(["juno@private.example"], BINDING)),
    )
    monkeypatch.setattr(contacts_tool, "calendar_contact_names", lambda *_: ["Juno"])
    return grant


def sent(chat):
    return chat.service.propose.await_args.kwargs["contact_selection"]


@pytest.mark.parametrize("again", [{"attendee_names": ["Juno"]}, {}, {"attendees": []}])
async def test_a_chosen_contact_survives_a_time_change_without_its_address(chat, contacts, again):
    first = await chat.say("meet Juno", contact_ordinals=[1])
    assert first["status"] == "confirmation_required"
    assert sent(chat) == (["juno@private.example"], BINDING)

    prompt = chat_task_instruction(chat.state.get)
    assert "Juno" in prompt and "settled" in prompt
    for private in ("juno@private.example", "private.example", "one_secret_ref"):
        assert private not in prompt
    assert "juno@private.example" not in json.dumps(chat.state, default=str)

    later = await chat.say("make it 6 PM for Juno", hour=18, **again)
    assert later["status"] == "confirmation_required"
    assert sent(chat) == (["juno@private.example"], BINDING)
    assert chat.invited() == []  # The address goes only through the grant-checked channel.


async def test_a_contact_is_never_labelled_with_its_address(chat, contacts, monkeypatch):
    monkeypatch.setattr(
        contacts_tool, "calendar_contact_names", lambda *_: ["juno@private.example"]
    )
    await chat.say("meet them", contact_ordinals=[1])
    assert "juno@private.example" not in json.dumps(chat.state, default=str)


async def test_a_changed_grant_keeps_the_guest_and_asks_to_choose_again(chat, contacts):
    await chat.say("meet Juno", contact_ordinals=[1])
    chat.service.propose.reset_mock()
    contacts.binding = ("another", *BINDING[1:])
    result = await chat.say("make it 6 PM", hour=18)
    assert result["reason_code"] == "calendar_guest_reselect" and result["waiting"] == ["Juno"]
    chat.service.propose.assert_not_awaited()


# --- Which event a list position means -------------------------------------------------


async def test_the_same_position_in_a_new_list_never_inherits_the_old_guests(chat, monkeypatch):
    shown = SimpleNamespace(ids=["event-a"], calendar_id="primary", account_id="default")
    shown.id_at = lambda position: shown.ids[position - 1]
    chat.state[STATE_EVENT_OFFER] = "offer"
    monkeypatch.setattr(tools, "current_calendar_read_offer", lambda *_a, **_k: shown)
    monkeypatch.setattr(tools, "_source_account", lambda *_a, **_k: "default")
    monkeypatch.setattr(tools, "_read_binding", AsyncMock(return_value=BINDING))

    async def add(text, **args):
        return await tools.propose_calendar_reschedule(
            chat.context(text),
            event_ordinal=1,
            start_at="2099-11-06T18:00:00Z",
            end_at="2099-11-06T18:30:00Z",
            **args,
        )

    waiting = await add("add Bo to the first one", attendee_names=["Bo"])
    assert waiting["people"][0]["status"] == "ambiguous"
    shown.ids = ["event-b"]
    await add("add Ari to the first one", attendee_names=["Ari"])
    context = chat.context("check")
    held = {
        target: [guest.name for guest in roster.guests]
        for target in ("event-a", "event-b")
        if (roster := guest_review.load_roster(context, "reschedule", target))
    }
    assert held == {"event-a": ["Bo"], "event-b": ["Ari"]}
    plan = chat.service.propose.await_args.kwargs["payload"]
    assert plan["event_id"] == "event-b" and plan["add_attendees"] == ["ari@example.com"]
    # The first event is still waiting for its own answer.
    shown.ids = ["event-a"]
    chat.service.propose.reset_mock()
    assert (await add("move the first one to 6"))["people"][0]["name"] == "Bo"
    chat.service.propose.assert_not_awaited()


# --- Rejecting a card ------------------------------------------------------------------


@pytest.fixture
def ledger(chat):
    """The real sealed-log store behind the chat's Calendar service."""
    log = _Log()

    async def history():
        return list(log.records), len(log.records)

    store = PodActionProposalStore(
        log_resolver=lambda: log, hushh_id="pod", verified_history=history
    )
    chat.service.proposals = PodCalendarProposalStore(store=store, connections=Mock())
    prepare = chat.service.propose.side_effect

    async def propose(**request):
        made = await prepare(**request)
        payload = {"plan": made["plan"]}
        issued = await store.issue(kind="calendar", owner_id=request["user_id"], payload=payload)
        return {**made, "proposal_id": issued["proposal_id"]}

    chat.service.propose = AsyncMock(side_effect=propose)
    return store


@pytest.mark.parametrize(
    "text",
    ["cancel it", "Cancel", "No", "never mind", "no don't book it", "cancel that card please"],
)
async def test_a_typed_rejection_expires_the_card_on_the_server(chat, ledger, text):
    await chat.say("meet Ari", attendee_names=["Ari"])
    proposal_id = chat.state[PENDING]["proposal_id"]
    context = chat.context(text)
    await tools.withdraw_rejected_review(context)
    assert await ledger.claim(proposal_id=proposal_id, owner_id="owner", kind="calendar") is None
    assert not chat.state[PENDING] and not chat.state[CARD]
    assert chat.state[STATE_REVIEW_WITHDRAWN] == "withdrawn"
    assert "nothing was booked" in chat_task_instruction(chat.state.get)
    # The next meeting starts from its own guests.
    assert guest_review.load_roster(context, "create") is None


@pytest.mark.parametrize(
    "text",
    ["no keep everyone", "no, make it 6", "cancel my dentist appointment", "yes", "add Cy too"],
)
async def test_other_words_leave_the_card_alone(chat, ledger, text):
    await chat.say("meet Ari", attendee_names=["Ari"])
    proposal_id = chat.state[PENDING]["proposal_id"]
    await tools.withdraw_rejected_review(chat.context(text))
    assert chat.state[PENDING]["proposal_id"] == proposal_id
    assert await ledger.claim(proposal_id=proposal_id, owner_id="owner", kind="calendar")


async def test_a_bare_no_much_later_does_not_touch_an_old_card(chat, ledger):
    await chat.say("meet Ari", attendee_names=["Ari"])
    chat.context("what is the weather?")
    await tools.withdraw_rejected_review(chat.context("no"))
    assert chat.state[PENDING]


async def test_a_failed_cancel_is_never_reported_as_cancelled(chat, ledger):
    await chat.say("meet Ari", attendee_names=["Ari"])
    chat.service.proposals = SimpleNamespace(supersede=AsyncMock(side_effect=RuntimeError("x")))
    await tools.withdraw_rejected_review(chat.context("cancel it"))
    assert chat.state[PENDING] and chat.state[STATE_REVIEW_WITHDRAWN] == "failed"
    assert "may still be open" in chat_task_instruction(chat.state.get)


# --- Where a name may be searched ------------------------------------------------------


async def test_a_connections_only_limit_holds_on_later_turns_and_for_invented_names(
    chat, monkeypatch
):
    searched = []

    async def directory(_user, name):
        searched.append(name)
        return person_lookup._Directory("observed")

    monkeypatch.setattr(person_lookup, "_directory", directory)
    first = await chat.say("Meet Drew, only in my Hussh connections", attendee_names=["Drew"])
    assert first["people"][0]["unchecked"] == [person_lookup.DIRECTORY]
    await chat.say("5 PM", attendee_names=["Drew", "Quinn"])
    await chat.say("6 PM")
    assert searched == []
    await chat.say("ok, search the directory for Drew", attendee_names=["Drew", "Quinn"])
    assert searched == ["Drew"]  # Quinn was only ever the model's word.
