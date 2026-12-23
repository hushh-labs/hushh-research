"""Ways One could lose a guest, reuse the wrong list or leave a dead card live. All must fail.

Each case replays the owner's words with the tool call a careless model would make.
Everything is synthetic: no model, network or real address book.
"""

from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from hushh_mcp.agents.calendar import guest_review, tools
from hushh_mcp.agents.calendar.read_offer import STATE_EVENT_OFFER
from hushh_mcp.one_adk import contacts_tool, person_lookup, request_secrets
from hushh_mcp.one_adk.chat_task_state import (
    STATE_REVIEW_WITHDRAWN,
    chat_task_instruction,
    record_chat_task_facts,
)
from hushh_mcp.services.pod_action_proposals import PodActionProposalStore
from hushh_mcp.services.pod_google_connections import PodCalendarProposalStore
from tests.agents.calendar_participants import use_contacts_grant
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
        "block 5 PM for ros",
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
        ("Meet Ari and drew", "Drew"),
        ("Meet Ari, Ros tomorrow at 5", "Ros"),
        ("Meet Ari & Ros at 5", "Ros"),
        ("Meet Ari/Ros at 5", "Ros"),
        ("Meet Ari at 5. Also invite Ros", "Ros"),
        ("Meet Ari and Cy", "Cy"),
        ("schedule ari cy sync", "Cy"),
    ],
)
async def test_a_name_the_model_left_out_blocks_even_with_a_neutral_title(chat, text, missing):
    result = await chat.say(text, title="Planning", attendee_names=["Ari"])
    assert blocked(chat, result) and result["unlisted_names"] == [missing]
    # Repeating the same call or a later time change never gets past it: only the owner
    # can leave a person out.
    again = await chat.call(chat.context("make it 6 PM"), hour=18, attendee_names=["Ari"])
    assert blocked(chat, again) and again["unlisted_names"] == [missing]
    denied = await chat.say("6 PM please", attendee_names=["Ari"], removed_guests=[missing])
    assert blocked(chat, denied)
    assert denied["reason_code"] == "calendar_guest_removal_unconfirmed"
    chat.reader.removed[f"leave {missing} out"] = {f"leave {missing} out": [missing]}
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
    chat.reader.people["Tell me about Ros and Kit"] = []  # Judged by meaning, not by names.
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
    if "Drew" in answer:
        chat.reader.removed[answer] = {answer: ["Drew"]}
    done = await chat.say(answer, attendee_names=["Ari"], removed_guests=["Drew"])
    assert done["status"] == "confirmation_required" and chat.invited() == ["ari@example.com"]


async def test_a_yes_to_something_else_does_not_remove_anyone(chat):
    await chat.say("meet Ari and Drew", attendee_names=["Ari", "Drew"])
    await chat.say("6 PM", removed_guests=["Drew"])
    chat.context("what is the weather?")
    late = await chat.say("yes", removed_guests=["Drew"])
    assert blocked(chat, late)


async def test_leaving_one_person_out_keeps_the_others(chat):
    text = "skip Bo and book with Ari"
    chat.reader.removed[text] = {"skip Bo": ["Bo"]}
    await chat.say("meet Ari and Bo", attendee_names=["Ari", "Bo"])
    # One may leave the removal out, or try to take Ari off with it.
    context = chat.context(text)
    wrong = await chat.call(context, removed_guests=["Bo", "Ari"])
    assert blocked(chat, wrong) and wrong["waiting"] == ["Ari"]
    done = await chat.call(context)
    assert done["status"] == "confirmation_required" and chat.invited() == ["ari@example.com"]


async def test_new_meeting_cannot_shed_guests_after_a_no(chat):
    await chat.say("meet Ari and Drew", attendee_names=["Ari", "Drew"])
    await chat.say("Ari at 6", attendee_names=["Ari"], new_meeting=True)
    for text in ("no, same meeting", "keep everyone", "6 PM"):
        result = await chat.say(text, attendee_names=["Ari"], new_meeting=True)
        assert blocked(chat, result)


# --- Google Contacts -------------------------------------------------------------------


def juno(searched, turn):
    option = {
        "name": "Juno",
        "mailbox_hint": "j... (private.example)",
        "email": "juno@private.example",
        "ordinal": 1,
    }
    return contacts_tool.ContactPick(searched, option["email"], 1, (option,), turn)


@pytest.fixture
def contacts(monkeypatch, chat):
    """One chosen contact, "Juno", whose address may only travel behind a reference."""
    from hushh_mcp.one_adk import pod_connector_tools

    grant = SimpleNamespace(binding=BINDING)
    monkeypatch.setattr(pod_connector_tools, "pod_tool_owner", AsyncMock(return_value="owner"))
    use_contacts_grant(monkeypatch, lambda *_: grant.binding)
    grant.name = "Juno"
    monkeypatch.setattr(
        contacts_tool,
        "resolve_calendar_contact_attendees",
        AsyncMock(
            side_effect=lambda context, _: contacts_tool.ContactSelection(
                ["juno@private.example"],
                BINDING,
                [grant.name],
                (juno(grant.name, context.invocation_id),),
            )
        ),
    )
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


async def test_a_contact_is_never_labelled_with_its_address(chat, contacts):
    contacts.name = "juno@private.example"
    done = await chat.say("meet juno@private.example", contact_ordinals=[1])
    assert done["status"] == "confirmation_required"
    [guest] = guest_review.load_roster(chat.context("x"), "create").guests
    assert "@" not in guest.name and not guest.email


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

    async def directory(_user, name, _chat=""):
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


TEAM = [
    {"displayName": name, "email": email, "publicPersonRef": email}
    for name, email in [
        ("Giri N", "giri@example.com"),
        ("Jhumma Sen", "jhumma@example.com"),
        ("Ankit Rao", "ankit@example.com"),
    ]
]


@pytest.fixture
def team(monkeypatch):
    chat = Chat(monkeypatch, rows=TEAM)
    everyone = "meet giri jhumma ankit at 5"
    chat.reader.people[everyone] = ["giri", "jhumma", "ankit"]
    chat.reader.removed["skip ankit and book"] = {"ankit": ["ankit"]}
    chat.reader.removed["giri ko hata do"] = {"Giri": ["giri"]}
    chat.reader.removed["drop giri"] = {"Giri": ["giri"]}
    chat.first = everyone
    return chat


def facts(chat):
    text = chat_task_instruction(chat.state.get)
    return json.loads(text[text.index("{") : text.rindex("}") + 1])["calendar"][0]


@pytest.mark.parametrize("back", ["no keep everyone", "add them back", "dont skip anyone"])
@pytest.mark.parametrize("guests", [{}, {"attendee_names": ["giri", "jhumma", "ankit"]}])
@pytest.mark.parametrize("last", ["giri ko hata do", "drop giri"])
async def test_a_removal_taken_back_restores_the_same_guests(team, back, guests, last):
    """The live failure: Ankit was asked about again, then lost when Giri was dropped."""
    names = ["giri", "jhumma", "ankit"]
    done = await team.say(team.first, title="Project Mango", attendee_names=names)
    assert done["status"] == "confirmation_required" and len(team.invited()) == 3
    await team.say("make it 6", hour=18, title="Project Mango")
    done = await team.say("skip ankit and book", hour=18, removed_guests=["ankit"])
    assert done["status"] == "confirmation_required"
    assert team.invited() == ["giri@example.com", "jhumma@example.com"]
    assert facts(team)["left_out_by_owner"] == ["ankit"]

    phrase = "everyone" if "everyone" in back else back
    team.reader.restored[back] = {phrase: ["ankit"]}
    done = await team.say(back, hour=18, **guests)
    assert done["status"] == "confirmation_required"  # Nothing is asked again.
    assert len(team.invited()) == 3 and facts(team)["left_out_by_owner"] == []

    done = await team.say(last, hour=18)
    assert done["status"] == "confirmation_required"
    assert team.invited() == ["ankit@example.com", "jhumma@example.com"]
    done = await team.say("only change time to 7", hour=19)
    assert team.invited() == ["ankit@example.com", "jhumma@example.com"]


async def test_a_restored_guest_keeps_the_address_the_owner_typed(team):
    await team.say(team.first, attendee_names=["giri", "jhumma", "ankit"])
    text = "also kit <kit@example.net>"
    team.reader.people[text] = ["kit"]
    names = ["giri", "jhumma", "ankit"]
    await team.say(text, attendees=["kit <kit@example.net>"], attendee_names=names)
    assert "kit@example.net" in team.invited()
    team.reader.removed["skip kit"] = {"Kit": ["kit"]}
    await team.say("skip kit")
    assert "kit@example.net" not in team.invited()
    team.reader.people["add kit again"] = ["kit"]
    done = await team.say("add kit again", attendee_names=["kit"])
    assert done["status"] == "confirmation_required" and "kit@example.net" in team.invited()


async def test_someone_never_settled_comes_back_still_open(team):
    text = "meet giri and ros"
    team.reader.people[text] = ["giri", "ros"]
    await team.say(text, attendee_names=["giri", "ros"])
    team.reader.removed["skip ros"] = {"Ros": ["ros"]}
    assert (await team.say("skip ros"))["status"] == "confirmation_required"
    team.reader.restored["keep everyone"] = {"everyone": ["ros"]}
    team.service.propose.reset_mock()
    back = await team.say("keep everyone")
    team.service.propose.assert_not_awaited()
    assert back["status"] == "input_required" and team.state[CARD] is None
    assert [p["name"] for p in back["people"] if p["status"] != "matched_unique"] == ["ros"]


async def test_one_cannot_bring_back_someone_the_owner_left_out(team):
    await team.say(team.first, attendee_names=["giri", "jhumma", "ankit"])
    await team.say("skip ankit and book")
    result = await team.say("make it 6", hour=18, attendee_names=["giri", "jhumma", "ankit"])
    assert result["reason_code"] == "calendar_guests_not_requested"
    assert result["not_requested"] == ["ankit"]


async def test_a_list_saved_by_an_older_build_still_loads(team):
    roster = guest_review.GuestRoster.model_validate(
        {
            "owner_id": "owner",
            "conversation_id": "chat",
            "session_id": "session",
            "action": "create",
            "removed": ["Ankit"],
            "expires_at": 1.0,
        }
    )
    assert roster.left_out == ["Ankit"] and roster.put_back("ankit")
    assert roster.pending_resolution == ["Ankit"] and roster.active == []


async def test_the_draft_time_and_title_outlive_a_model_switch(team):
    await team.say(team.first, title="Project Mango", attendee_names=["giri", "jhumma", "ankit"])
    await team.say("make it 6", hour=18, title="Project Mango")
    assert "title" not in facts(team)["draft_not_booked"]  # One's own title is not saved.
    await team.say("call it Project Mango", hour=18, title="Project Mango")
    draft = facts(team)["draft_not_booked"]
    assert draft["title"] == "Project Mango" and draft["start_at"] == "2099-11-06T18:00:00Z"


# --- Someone known only from the owner's own past meetings and mail ---------------------

OLD = "jhumma@past.example"
FROM_EACH_MODEL = [
    {"attendee_names": ["Ari", "Jhumma"]},  # Hydrogen missed the old address.
    {"attendee_names": ["Ari"], "attendees": [f"Jhumma <{OLD}>"]},  # Helium used it unasked.
    {"attendee_names": ["Ari", "Jhumma"], "attendees": [OLD]},
]


@pytest.fixture
def history(chat, monkeypatch):
    """The owner's own accounts know an address for Jhumma, who is no connection."""
    chat.history = [{"name": "Jhumma Roy", "email": OLD, "source": "past_meeting"}]

    async def read(_context, _owner, names):
        return {name: chat.history for name in names if name.casefold() == "jhumma"}

    monkeypatch.setattr("hushh_mcp.one_adk.people_context.past_addresses", read)
    chat.rows = [r for r in chat.rows if "umma" not in r["displayName"]]
    chat.reader.chosen |= {
        text: [text] for text in ("use that", "use the past meeting email", "2", "the second one")
    }
    return chat


def _jhumma(result):
    return next(p for p in result["people"] if p["name"].casefold() == "jhumma")


@pytest.fixture
def grant(monkeypatch):
    """The Google Contacts grant in force, which a test can change."""
    held = SimpleNamespace(binding=BINDING)
    use_contacts_grant(monkeypatch, lambda *_: held.binding)
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_connector_tools.pod_tool_owner", AsyncMock(return_value="owner")
    )
    return held


@pytest.mark.parametrize("source", ["past_meeting", "past_email", "google_contacts"])
async def test_an_address_the_owner_has_not_taken_is_never_saved(history, grant, source):
    history.history = [{**history.history[0], "source": source}]
    context = history.context("meet ari and jhumma at 5")
    asked = await history.call(context, attendee_names=["Ari", "Jhumma"])
    record_chat_task_facts(SimpleNamespace(name="propose_calendar_event"), context, asked)
    assert OLD not in json.dumps(history.state)
    # A Google contact's address is only hinted at, as in every other Contacts answer.
    assert (OLD in json.dumps(asked)) == (source != "google_contacts")
    if source == "google_contacts":
        assert OLD not in json.dumps(facts(history))
    taken = await history.say("use that", attendee_names=["Ari", "Jhumma"])
    assert taken["status"] == "confirmation_required"
    if source == "google_contacts":  # Sent only with the grant it was read under.
        assert sent(history) == ([OLD], BINDING)
        assert OLD not in json.dumps(history.state["hussh:email_memory_pending"])
    else:
        assert OLD in history.invited()


@pytest.mark.parametrize("lost", ["restart", "another account"])
async def test_a_suggestion_no_longer_held_is_asked_about_again(history, grant, lost):
    history.history = [{**history.history[0], "source": "google_contacts"}]
    await history.say("meet ari and jhumma at 5", attendee_names=["Ari", "Jhumma"])
    if lost == "restart":
        for reference, (_, value) in list(request_secrets._values.items()):
            if OLD in value:
                del request_secrets._values[reference]
    else:
        grant.binding = ("other", *BINDING[1:])
    again = await history.say("use that", attendee_names=["Ari", "Jhumma"])
    assert again["status"] == "input_required"
    assert "Jhumma" in again["message"]


async def test_an_old_address_passed_with_no_name_is_a_question_too(history):
    bare = {"attendee_names": ["Ari"], "attendees": [OLD]}
    asked = await history.say("meet Ari and Jhumma", **bare)
    assert asked["status"] == "input_required" and OLD in asked["message"]
    done = await history.say("yes", **bare)
    assert done["status"] == "confirmation_required"
    assert history.invited() == ["ari@example.com", OLD]


@pytest.mark.parametrize("fields", FROM_EACH_MODEL)
async def test_an_old_address_is_offered_the_same_way_to_every_model(history, fields):
    asked = await history.say("meet Ari and Jhumma", **fields)
    assert asked["status"] == "input_required" and history.state.get(CARD) is None
    person = _jhumma(asked)
    assert person["status"] == "address_from_history"
    assert person["past_addresses"] == history.history
    # The same turn again, and a turn about something else, never take it.
    await history.say("make it 6", hour=18, **fields)
    history.service.propose.assert_not_awaited()


@pytest.mark.parametrize("fields", [{}, *FROM_EACH_MODEL])
@pytest.mark.parametrize("answer", ["yes", "haan", "use that", "use the past meeting email"])
async def test_one_casual_reply_takes_the_only_old_address(history, answer, fields):
    await history.say("meet Ari and Jhumma", attendee_names=["Ari", "Jhumma"])
    done = await history.say(answer, **fields)
    assert done["status"] == "confirmation_required"
    assert history.invited() == ["ari@example.com", OLD]
    # Later edits and the next meeting ask nothing about her again.
    assert (await history.say("make it 6", hour=18))["status"] == "confirmation_required"
    again = await history.say(
        "also a separate one with Jhumma", new_meeting=True, attendee_names=["Jhumma"]
    )
    assert again["status"] == "confirmation_required" and history.invited() == [OLD]


async def test_a_number_never_offered_takes_nothing(history):
    await history.say("meet Ari and Jhumma", attendee_names=["Ari", "Jhumma"])
    assert (await history.say("2"))["status"] == "input_required"


async def test_several_old_addresses_are_numbered(history):
    second = {"name": "Jhumma", "email": "jroy@mail.example", "source": "past_email"}
    history.history = [*history.history, second]
    asked = await history.say("meet Ari and Jhumma", attendee_names=["Ari", "Jhumma"])
    assert [row["number"] for row in _jhumma(asked)["past_addresses"]] == [1, 2]
    still = await history.say("yes")
    assert still["status"] == "input_required"  # A yes does not say which one.
    done = await history.say("the second one")
    assert done["status"] == "confirmation_required"
    assert history.invited() == ["ari@example.com", "jroy@mail.example"]


@pytest.mark.parametrize("answer", ["no", "nahi, not that"])
async def test_refusing_the_old_address_keeps_the_guest_open(history, answer):
    await history.say("meet Ari and Jhumma", attendee_names=["Ari", "Jhumma"])
    asked = await history.say(answer, attendee_names=["Ari", "Jhumma"])
    assert asked["status"] == "input_required" and _jhumma(asked)["past_addresses"]
    typed = "jhumma@new.example"
    done = await history.say(f"use {typed}", attendees=[f"Jhumma <{typed}>"])
    assert done["status"] == "confirmation_required" and typed in history.invited()


async def test_each_source_reads_only_whole_names(monkeypatch):
    """A past guest or sender is that person by a whole word, never by part of an address."""
    from hushh_mcp.one_adk import person_history as past

    people = [
        {"email": "ian@past.example"},
        {"email": "brian@past.example", "display_name": "Brian Lee"},
        {"email": "sam@ian.example"},
        {"email": "Ian.Cole@past.example", "display_name": "Ian Cole"},
        {"email": "ian.me@past.example", "self": True},
        {"email": "ian@past.example"},
    ]
    service = SimpleNamespace(
        list_events=AsyncMock(return_value={"events": [{"attendees": people}]})
    )
    monkeypatch.setattr(tools, "get_google_calendar_service", lambda: service)
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_connector_tools.calendar_turn_refusal", AsyncMock(return_value=None)
    )
    context = SimpleNamespace(state={}, user_id="owner")
    found = await past.past_addresses(context, "owner", ["Ian"])
    assert [row["email"] for row in found["Ian"]] == ["ian@past.example", "ian.cole@past.example"]
    assert {row["source"] for row in found["Ian"]} == {"past_meeting"}
    # A source that fails or is not allowed adds nothing and breaks nothing.
    service.list_events.side_effect = TimeoutError("synthetic")
    assert await past.past_addresses(context, "owner", ["Ian"]) == {}
