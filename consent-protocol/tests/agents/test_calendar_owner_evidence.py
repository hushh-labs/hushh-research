"""Only the owner's words may add, swap or leave out a Calendar guest.

The first group are whole SDK turns: One's own steps are scripted, and the reading of who
was asked for goes through the real gene, its schema and its checks. Nothing here reaches
a real model, provider or address book.
"""

from __future__ import annotations

import asyncio
import json
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from google.adk.models.llm_response import LlmResponse
from google.adk.sessions import InMemorySessionService
from google.genai import types
from pydantic import PrivateAttr

from hushh_mcp.agents.calendar import guest_review, participant_intake, tools
from hushh_mcp.agents.calendar.read_offer import STATE_EVENT_OFFER
from hushh_mcp.one_adk import contacts_tool, request_secrets
from hushh_mcp.one_adk.chat_task_state import chat_task_instruction, record_chat_task_facts
from tests.agents.calendar_participants import intake, use_contacts_grant
from tests.agents.test_calendar_guest_clarification import GuestModel, agent, run_turn
from tests.agents.test_calendar_guest_review import CARD, PENDING, Chat
from tests.agents.test_calendar_participants import ROWS, no_card
from tests.agents.test_calendar_request_scope import call
from tests.turn_plan_fixture import turn_plan_response

REAL_ASK = participant_intake._ask
WHEN = {
    "title": "Planning",
    "start_at": "2099-11-06T17:00:00Z",
    "end_at": "2099-11-06T17:30:00Z",
}


@pytest.fixture
def chat(monkeypatch):
    return Chat(monkeypatch, ROWS)


# --- Whole turns through the real reading ----------------------------------------------


class Script(GuestModel):
    """A model whose reading can be broken on purpose."""

    _reading: dict | None = PrivateAttr(default=None)
    _asked: int = PrivateAttr(default=0)

    async def generate_content_async(self, llm_request, stream=False):
        if (plan := turn_plan_response(llm_request)) is not None:
            yield plan
            return
        if self._reading is not None and llm_request.config.response_schema:
            self._asked += 1
            content = types.Content(
                role="model", parts=[types.Part(text=json.dumps(self._reading))]
            )
            yield LlmResponse(content=content)
            return
        async for response in super().generate_content_async(llm_request, stream):
            yield response


@pytest.fixture
def turns(monkeypatch, chat):
    """Runs one conversation through the SDK, with the calendar service of ``Chat``."""
    monkeypatch.setattr(participant_intake, "_ask", REAL_ASK)
    monkeypatch.setenv("ENVIRONMENT", "test")
    store = InMemorySessionService()
    started = False

    async def run(text, *calls, reading=None, reader=None):
        nonlocal started
        if not started:
            await store.create_session(app_name="one", user_id="owner", session_id="guests")
            started = True
        steps = [[call("propose_calendar_event", **{**WHEN, **args})] for args in calls]
        model = Script([*steps, [types.Part(text="Done.")]], [])
        model._reading = reading
        if reader:
            model._reader = reader
        return await run_turn(store, agent(model), text), model

    return run


FULL = intake(messages=["schedule a meet with at 5"]).model_dump(mode="json")
READINGS = [
    {},
    {"participants": []},
    # Complete in shape, and silent about the people in the message.
    FULL,
    {**FULL, "attendance": "only_owner"},
]


@pytest.mark.parametrize("reading", READINGS)
@pytest.mark.parametrize(
    ("text", "passed"),
    [
        ("schedule a meet with giri, jhumma at 5", ["Giri"]),
        ("call roop about Hussh Launch tomorrow", []),
    ],
)
async def test_an_incomplete_reading_never_makes_a_card(chat, turns, reading, text, passed):
    calls = [{"attendee_names": passed}, {}, {"attendees": []}, {"attendee_names": passed}]
    results, model = await turns(text, *calls, reading=reading)
    assert [result["reason_code"] for result in results] == ["calendar_request_unread"] * 4
    assert not any(result.get("directive") for result in results)
    assert model._asked == 2  # One budget for the turn, however many times One calls.
    chat.service.propose.assert_not_awaited()


async def test_an_address_from_an_earlier_lookup_is_refused_through_the_whole_turn(chat, turns):
    calls = [{"attendees": ["mary@example.com"]}, {"attendees": ["Mark <mary@example.com>"]}]
    results, _model = await turns("Meet Mark", *calls)
    assert {result["status"] for result in results} == {"input_required"}
    chat.service.propose.assert_not_awaited()


@pytest.mark.parametrize(
    ("text", "passed", "extra", "right", "invited"),
    [
        ("Block focus time, just me", ["Ari"], ["Ari"], [], []),
        ("Meet Ari", ["Ari", "Giri"], ["Giri"], ["Ari"], ["ari@example.com"]),
        ("Meet Ari", ["Ari", "giri@example.com"], ["Giri Nath"], ["Ari"], ["ari@example.com"]),
    ],
)
async def test_someone_only_one_named_is_never_invited(
    chat, turns, text, passed, extra, right, invited
):
    names = [one for one in passed if "@" not in one]
    addresses = [one for one in passed if "@" in one]
    results, _model = await turns(
        text,
        {"attendee_names": names, "attendees": addresses},
        {"attendee_names": right},
    )
    assert results[0]["status"] == "input_required"
    if addresses:  # A bare address One brought is asked about before anything else.
        assert results[0]["reason_code"] in {
            "calendar_guest_address_unconfirmed",
            "calendar_guests_not_requested",
        }
    else:
        assert results[0]["not_requested"] == extra
    assert results[1]["status"] == "confirmation_required"
    chat.service.propose.assert_awaited_once()
    assert chat.invited() == invited


async def test_a_yes_to_the_question_about_an_extra_guest_invites_them(chat):
    first = await chat.say("Meet Ari", attendee_names=["Ari", "Giri"])
    assert first["not_requested"] == ["Giri"]
    # Asking for them again in the same turn, or a reply about the time, is not a yes.
    no_card(chat, await chat.call(chat.context("6 PM"), attendee_names=["Ari", "Giri"]))
    done = await chat.say("yes", attendee_names=["Ari", "Giri"])
    assert done["status"] == "confirmation_required"
    assert chat.invited() == ["ari@example.com", "giri@example.com"]


# --- One budget for reading ------------------------------------------------------------


async def test_a_slow_reading_costs_one_bounded_wait(chat, monkeypatch):
    started = []

    async def stuck(_context, _request, *, seconds):
        started.append(seconds)
        await asyncio.sleep(60)

    monkeypatch.setattr(participant_intake, "_ask", stuck)
    monkeypatch.setattr(participant_intake, "_SECOND_AFTER_SECONDS", 0.02)
    monkeypatch.setattr(participant_intake, "_TOTAL_SECONDS", 0.1)
    context = chat.context("Meet Ari and Bo")
    began = time.monotonic()
    for _ in range(4):
        result = no_card(chat, await chat.call(context, attendee_names=["Ari", "Bo"]))
        assert result["reason_code"] == "calendar_request_unread"
    assert len(started) == 2 and time.monotonic() - began < 5


def test_the_reading_budget_stays_well_under_the_old_forty_seconds():
    assert participant_intake._READINGS == 2 and participant_intake._TOTAL_SECONDS <= 15


async def test_a_settled_request_is_not_read_again(chat):
    context = chat.context("Meet Ari")
    for _ in range(3):
        await chat.call(context, attendee_names=["Ari"])
    assert len(chat.reader.requests) == 1


async def test_a_bare_number_needs_no_reading(chat):
    await chat.say("Meet Bo", attendee_names=["Bo"])
    done = await chat.say("2", attendees=["bo@studio.example"])
    assert done["status"] == "confirmation_required" and len(chat.reader.requests) == 1


# --- Adding, swapping and leaving out --------------------------------------------------


@pytest.mark.parametrize("operation", ["add", "correct", "replace"])
async def test_adding_someone_never_drops_a_guest(chat, operation):
    await chat.say("Meet Ari", attendee_names=["Ari"])
    text = "Add Giri"
    chat.reader.people[text] = [{"phrase": "Giri", "instead_of": "Ari"}]
    chat.reader.operation = operation
    chat.service.propose.reset_mock()
    result = await chat.say(text, attendee_names=["Giri"])
    assert result["status"] == "input_required" and result["waiting"] == ["Ari"]
    chat.service.propose.assert_not_awaited()
    done = await chat.say("ok", attendee_names=["Ari", "Giri"])
    assert done["status"] == "confirmation_required"
    assert chat.invited() == ["ari@example.com", "giri@example.com"]


async def test_not_two_use_one_picks_only_the_first(chat):
    text = "not 2, use 1"
    chat.reader.chosen[text] = ["1"]
    await chat.say("Meet Bo", attendee_names=["Bo"])
    context = chat.context(text)
    no_card(chat, await chat.call(context, attendees=["bo@studio.example"]))
    done = await chat.call(context, attendees=["bo.home@example.com"])
    assert done["status"] == "confirmation_required" and chat.invited() == ["bo.home@example.com"]


@pytest.mark.parametrize(
    ("text", "removed", "kept"),
    [
        ("skip Bo and book with Ari", {"skip Bo": ["Bo"]}, ["ari", "giri"]),
        ("leave roop, book with others", {"leave roop": ["Roop"]}, ["ari", "giri"]),
        (
            "ohh i don;t have mail ids of both please schedule with remaings",
            {"both": ["Roop", "Kit"]},
            ["ari", "giri"],
        ),
    ],
)
@pytest.mark.parametrize("one_says_so", [True, False])
async def test_leaving_out_the_open_guests_books_the_rest_at_once(
    chat, text, removed, kept, one_says_so
):
    [names] = removed.values()
    chat.rows = [row for row in ROWS if not row["displayName"].startswith("Roop")]
    first = f"Meet Ari, Giri, {' and '.join(names)}"
    chat.reader.people[first] = everyone = ["Ari", "Giri", *names]
    assert no_card(chat, await chat.say(first, attendee_names=everyone))
    chat.reader.removed[text] = removed
    args = {"attendee_names": ["Ari", "Giri"], "removed_guests": names} if one_says_so else {}
    done = await chat.say(text, **args)
    assert done["status"] == "confirmation_required"
    assert chat.invited() == [f"{name}@example.com" for name in kept]


async def test_a_pointing_word_never_drops_someone_settled(chat):
    await chat.say("Meet Ari, Giri and Kit", attendee_names=["Ari", "Giri", "Kit"])
    text = "leave them out"
    chat.reader.removed[text] = {"leave them out": ["Ari", "Kit"]}
    result = no_card(chat, await chat.say(text))
    assert [person["name"] for person in result["people"]] == ["Ari", "Giri", "Kit"]


# --- Google Contacts and mail selections -----------------------------------------------


@pytest.fixture
def contacts(monkeypatch, chat):
    """Real contact choices for one searched name, shown in the turn that searched."""
    from hushh_mcp.one_adk import pod_connector_tools

    binding = ("credential", "subject", "1", "contacts.readonly")
    monkeypatch.setattr(pod_connector_tools, "pod_tool_owner", AsyncMock(return_value="owner"))
    use_contacts_grant(monkeypatch, lambda *_: binding)

    def show(searched, *people):
        value = contacts_tool._ContactAttendeeOffer(
            owner_id="owner",
            conversation_id="chat",
            grant_binding=binding,
            emails=[email for _, email in people],
            groups=[(1, len(people))],
            names=[searched],
            labels=[name for name, _ in people],
            turn=f"turn-{chat.turn}",
        )
        chat.state[contacts_tool.STATE_CONTACT_ATTENDEE_OFFER] = (
            request_secrets.store_request_secret(value.model_dump_json())
        )

    return show


NALI = [("Nalia Shore", "nalia@contacts.example"), ("Nali Lee", "nlee@contacts.example")]


async def test_one_may_not_choose_between_several_contacts(chat, contacts):
    chat.rows = []
    context = chat.context("Meet Nali")
    contacts("Nali", *NALI)
    for ordinal in (1, 2, 1):
        asked = no_card(chat, await chat.call(context, contact_ordinals=[ordinal]))
    [person] = asked["people"]
    assert person["status"] == "ambiguous"
    assert [choice["name"] for choice in person["choices"]] == ["Nalia Shore", "Nali Lee"]
    assert "@" not in json.dumps(asked["people"])
    # A reply about something else settles nobody. The owner's own pick does.
    no_card(chat, await chat.say("make it 6 PM", hour=18, contact_ordinals=[1]))
    done = await chat.say("2", contact_ordinals=[2])
    assert done["status"] == "confirmation_required"
    assert chat.service.propose.await_args.kwargs["contact_selection"][0] == [
        "nlee@contacts.example"
    ]


async def test_the_owners_pick_refuses_the_other_contact(chat, contacts):
    chat.rows = []
    context = chat.context("Meet Nali")
    contacts("Nali", *NALI)
    await chat.call(context, contact_ordinals=[1])
    no_card(chat, await chat.say("2", contact_ordinals=[1]))


async def test_a_contact_with_another_spelling_is_a_question(chat, contacts):
    chat.rows = []
    context = chat.context("Meet Nali")
    contacts("Nali", NALI[0])
    asked = no_card(chat, await chat.call(context, contact_ordinals=[1]))
    assert asked["people"][0]["status"] == "similar_name_needs_clarification"
    done = await chat.say("yes", contact_ordinals=[1])
    assert done["status"] == "confirmation_required"


async def test_an_expired_mail_selection_is_never_an_address_the_owner_typed(chat, monkeypatch):
    address = "dana@mail.example"
    chat.reader.people["Meet whoever wrote that email"] = []
    monkeypatch.setattr(tools, "_gmail_selection", lambda *_a: ([address], ()), raising=False)
    context = chat.context("Meet whoever wrote that email")
    review = await guest_review.review_guests(
        context, user_id="owner", action="create", selected=[address]
    )
    assert review.question is None
    # The selection is gone. One still remembers the mailbox and passes it back.
    for args in ({"attendees": [address]}, {"attendees": [f"Dana <{address}>"]}, {}):
        for turn in (context, chat.context("make it 6 PM")):
            result = no_card(chat, await chat.call(turn, **args))
            assert result["reason_code"] in {
                "calendar_guest_reselect",
                "calendar_guest_address_unconfirmed",
            }
            assert address not in result.get("waiting", ())
    assert address not in chat_task_instruction(chat.state.get)


# --- Changing an event that exists -----------------------------------------------------


@pytest.fixture
def events(chat, monkeypatch):
    shown = SimpleNamespace(
        ids=["event-1", "event-2"],
        calendar_id="primary",
        account_id="default",
        id_at=lambda position: f"event-{position}",
    )
    chat.state[STATE_EVENT_OFFER] = "offer"
    monkeypatch.setattr(tools, "current_calendar_read_offer", lambda *_a, **_k: shown)
    monkeypatch.setattr(tools, "_source_account", lambda *_a, **_k: "default")
    monkeypatch.setattr(tools, "_read_binding", AsyncMock(return_value=("a", "b", "1", "c")))
    prepare, count = chat.service.propose.side_effect, iter(range(1, 100))

    async def propose(**request):
        made = await prepare(**request)
        plan = {"title": "Planning", "attendees": [], **made["plan"]}
        return {**made, "plan": plan, "proposal_id": f"gcal_{next(count):024d}"}

    chat.service.propose = AsyncMock(side_effect=propose)

    async def change(text, position=1, *, operation="none", context=None, **args):
        chat.reader.operation = operation
        return await tools.propose_calendar_reschedule(
            context or chat.context(text),
            event_ordinal=position,
            start_at="2099-11-06T18:00:00Z",
            end_at="2099-11-06T18:30:00Z",
            **args,
        )

    return change


def fields(chat):
    payload = chat.service.propose.await_args.kwargs["payload"]
    return {key: payload[key] for key in ("attendees", "add_attendees") if key in payload}


@pytest.mark.parametrize(
    "args",
    [
        {},
        {"attendees": []},
        {"add_attendees": []},
        {"attendees": ["ari@example.com"]},
        {"attendee_names": ["Ari"]},
    ],
)
async def test_a_time_change_never_carries_a_guest_field(chat, events, args):
    done = await events("Move it to 6", **args)
    assert done["status"] == "confirmation_required" and fields(chat) == {}


@pytest.mark.parametrize(
    "args", [{"attendees": ["Ari"]}, {"attendee_names": ["Ari"]}, {"add_attendees": ["Ari"]}]
)
async def test_an_explicit_new_list_replaces_however_one_passes_it(chat, events, args):
    done = await events("Make it just Ari", operation="replace", **args)
    assert done["status"] == "confirmation_required"
    assert fields(chat) == {"attendees": ["ari@example.com"]}


async def test_taking_someone_off_needs_the_list_of_who_stays(chat, events, monkeypatch):
    invited = [{"email": f"{name}@example.com"} for name in ("ari", "bo.home")]
    chat.service.get_event = AsyncMock(return_value={"event": {"attendees": invited}})
    text = "take Bo off it"
    chat.reader.removed[text] = {"take Bo off": []}
    chat.reader.people[text] = []
    context = chat.context(text)
    asked = await events(text, operation="replace", context=context, attendees=[])
    assert asked["reason_code"] == "calendar_guest_list_needed"
    # Nobody else may slip in with the people who are already on the event.
    extra = ["ari@example.com", "giri@example.com"]
    no_card(chat, await events(text, operation="replace", context=context, attendees=extra))
    done = await events(text, operation="replace", context=context, attendees=extra[:1])
    assert done["status"] == "confirmation_required"
    assert fields(chat) == {"attendees": ["ari@example.com"]}


async def test_changing_one_event_leaves_the_other_events_card_alone(chat, events):
    await events("Move the first one to 6", 1)
    first = chat.state[PENDING]["proposal_id"]
    await events("Move the second one to 6", 2)
    second = chat.state[PENDING]["proposal_id"]
    assert not [c for c in chat.supersede.await_args_list if c.kwargs.get("expire", True)]
    # A new change to the first event retires the first event's own card, and only that.
    await events("Actually the first one at 7", 1)
    [ended] = [
        c.kwargs["proposal_id"]
        for c in chat.supersede.await_args_list
        if c.kwargs.get("expire", True)
    ]
    assert ended == first and second != first


async def test_a_refused_change_has_already_retired_the_card_it_replaces(chat, events):
    await events("Move it to 6")
    earlier = chat.state[PENDING]["proposal_id"]
    result = await events("add Ari to it", attendees=[], attendee_names=["Ari"], operation="add")
    assert result["reason_code"] == "calendar_guest_change_conflict"
    assert chat.supersede.await_args.kwargs == {"user_id": "owner", "proposal_id": earlier}
    assert not chat.state[PENDING] and not chat.state[CARD]


async def test_a_card_whose_row_was_cleaned_up_never_lends_its_guests(chat):
    await chat.say("Meet Ari", attendee_names=["Ari"])
    chat.card_status = None  # Carried out in the app, then removed by the store.
    context = chat.context("block focus time at 6, just me")
    done = await chat.call(context, hour=18, title="Focus time")
    assert done["status"] == "confirmation_required" and chat.invited() == []
    assert "Ari" not in chat_task_instruction(chat.state.get)


async def test_an_edit_after_the_card_was_cleaned_up_does_not_guess_the_guests(chat):
    await chat.say("Meet Ari", attendee_names=["Ari"])
    chat.card_status = None
    result = await chat.say("Meet Giri at 6", hour=18, attendee_names=["Giri"])
    assert result["status"] == "confirmation_required" and chat.invited() == ["giri@example.com"]


# --- Someone the owner knows never hides among the other words --------------------------

_FILLER = "the launch slipped and we need to agree on the new date before friday so please"


def _long(words):
    """One ordinary request of exactly this many words that names three people."""
    ask = "schedule a meet with giri, jhumma and ankit at five".split()
    filler = (_FILLER.split() * words)[: words - len(ask)]
    return " ".join([*filler, *ask])


def _reading(text, people, *, hidden=()):
    """A reading that files the rest, and anyone in ``hidden``, under other_words."""
    rest = [w for w in text.replace(",", " ").split() if w.casefold() not in people]
    assert set(hidden) <= {word.casefold() for word in rest}
    return intake(people, messages=rest).model_dump(mode="json")


@pytest.mark.parametrize("size", [81, 94, 200])
async def test_a_long_message_still_accounts_for_every_guest(monkeypatch, turns, size):
    """Ankit is nobody the owner knows here, so only the word check can notice him."""
    chat = Chat(monkeypatch, [row for row in ROWS if "Ankit" not in row["displayName"]])
    monkeypatch.setattr(participant_intake, "_ask", REAL_ASK)
    text = _long(size)
    assert len(participant_intake._words(text)) == size
    reading = _reading(text, ["giri", "jhumma"], hidden=["ankit"])
    reading["other_words"].remove("ankit")
    results, _model = await turns(text, {"attendee_names": ["Giri", "Jhumma"]}, reading=reading)
    assert results[0]["reason_code"] == "calendar_request_unread"
    chat.service.propose.assert_not_awaited()


@pytest.mark.parametrize(
    ("text", "read", "hidden", "passed"),
    [
        ("schedule a meet with giri, jhumma at 5", ["giri"], "jhumma", ["Giri"]),
        ("call roop about Hussh Launch tomorrow", [], "roop", []),
        (_long(94), ["giri", "jhumma"], "ankit", ["Giri", "Jhumma"]),
        # Too long to have every word repeated back. The people are still looked for.
        (_long(600), ["giri", "ankit"], "jhumma", ["Giri", "Ankit"]),
    ],
)
async def test_a_known_person_filed_as_an_ordinary_word_blocks_the_card(
    chat, turns, text, read, hidden, passed
):
    reading = _reading(text, read, hidden=[hidden])
    results, model = await turns(text, {"attendee_names": passed}, reading=reading)
    assert results[0]["reason_code"] == "calendar_request_unread"
    assert not results[0].get("directive") and model._asked == 2
    chat.service.propose.assert_not_awaited()


async def test_a_person_this_chat_found_earlier_is_known_too(monkeypatch):
    """Roop is on Hussh and not a connection. A people question already found them."""
    chat = Chat(monkeypatch, [row for row in ROWS if "Roop" not in row["displayName"]])
    asked = "is roop on hushh?"
    found = {"name": "Roop", "status": "discoverable_unconnected"}
    record_chat_task_facts(
        SimpleNamespace(name="list_my_connections"),
        chat.context(asked),
        {"status": "ok", "people": [found]},
    )
    text = "call roop about Hussh Launch tomorrow"
    reading = participant_intake.ParticipantIntake(
        **_reading(f"{asked} {text}", [], hidden=["roop"])
    )
    monkeypatch.setattr(participant_intake, "_ask", AsyncMock(return_value=reading))
    assert no_card(chat, await chat.say(text))["reason_code"] == "calendar_request_unread"


@pytest.mark.parametrize(
    ("text", "people", "known", "words"),
    [
        ("catch up with giri, Design Sync at 5", ["giri"], ["Giri Nath"], ["giri"]),
        ("meet giri about R&D", ["giri"], ["Dee Rao"], []),
        ("schedule a call with Microsoft Teams for me only", [], ["Micah Lee"], []),
        ("meet giri, Review Budget, 5 PM", ["giri"], ["Bud Getty"], []),
        ("will you book giri at 5", ["giri"], ["Will Hart"], ["will"]),
        ("call roop", ["roop"], ["Roopman Lal"], ["roop"]),
    ],
)
def test_only_words_that_match_a_known_person_need_an_answer(text, people, known, words):
    assert participant_intake._known_words([text], known, []) == words
    rest = [w for w in participant_intake._words(text) if w not in people]
    not_guests = [{"word": w, "quote": text, "message_index": 0} for w in words if w not in people]
    said = intake(people, messages=rest, not_guests=not_guests)
    assert participant_intake._problem(said, [text], [], words) == ""
    silent = intake(people, messages=rest)
    assert bool(participant_intake._problem(silent, [text], [], words)) == bool(not_guests)


# --- Setting a known person aside as "no guest" -----------------------------------------

JHUMMA = "schedule a meet with giri, jhumma at 5"
ROOP = "call roop about Hussh Launch tomorrow"


def _aside(text, people, word, quote):
    """A reading that says ``word`` is no guest, quoting the words around it."""
    one = {"word": word, "quote": quote, "message_index": 0}
    rest = [w for w in participant_intake._words(text) if w not in [*people, word]]
    return intake(people, messages=rest, not_guests=[one]).model_dump(mode="json")


@pytest.mark.parametrize(
    ("text", "people", "word", "quote", "passed"),
    [
        (JHUMMA, ["giri"], "jhumma", "notes about jhumma", ["Giri"]),
        (JHUMMA, ["giri"], "jhumma", "jhumma", ["Giri"]),  # No context at all.
        (JHUMMA, ["giri"], "jhumma", "giri, Jhumma at 5", ["Giri"]),  # Not copied exactly.
        (JHUMMA, ["giri"], "jhumma", "a meet with giri", ["Giri"]),  # Not about this word.
        (ROOP, [], "roop", "a note about roop", []),
        (ROOP, [], "roop", "roop", []),
    ],
)
async def test_a_no_guest_answer_needs_the_owners_exact_words(
    chat, turns, text, people, word, quote, passed
):
    reading = _aside(text, people, word, quote)
    results, model = await turns(text, {"attendee_names": passed}, reading=reading)
    assert results[0]["reason_code"] == "calendar_request_unread"
    assert not results[0].get("directive") and model._asked == 2
    chat.service.propose.assert_not_awaited()


def _second_look(monkeypatch, *roles):
    """Stand in for the second reading: (name, role) pairs, or the error it ends in."""
    asked = []

    async def look(_context, request):
        asked.append(request)
        if roles and isinstance(roles[0], Exception):
            raise roles[0]
        return participant_intake.SecondLook(names=[{"name": n, "role": r} for n, r in roles])

    monkeypatch.setattr(participant_intake, "_look_again", look)
    return asked


@pytest.mark.parametrize("role", ["guest", "unclear", "silent", "late"])
@pytest.mark.parametrize(
    ("text", "people", "word", "quote", "passed"),
    [
        (JHUMMA, ["giri"], "jhumma", "giri, jhumma at 5", ["Giri"]),
        (JHUMMA, ["giri"], "jhumma", "jhumma at 5", ["Giri"]),
        (ROOP, [], "roop", "call roop about", []),
        (ROOP, [], "roop", "roop about Hussh Launch", []),
    ],
)
async def test_a_known_person_in_a_guests_place_is_never_set_aside_quietly(
    monkeypatch, chat, turns, text, people, word, quote, passed, role
):
    answers = {"silent": [], "late": [TimeoutError()]}.get(role, [(word, role)])
    asked = _second_look(monkeypatch, *answers)
    reading = _aside(text, people, word, quote)
    calls = [{"attendee_names": passed}, {}, {"attendee_names": passed}]
    results, _model = await turns(text, *calls, reading=reading)
    # One look a turn, and it is never told what the first reading said.
    assert asked == [
        {"change": "create", "messages": [{"index": 0, "text": text}], "names": [word]}
    ]
    assert {result["status"] for result in results} == {"input_required"}
    assert results[0]["reason_code"] == "calendar_guest_mentioned"
    assert [n.casefold() for n in results[0]["unlisted_names"]] == [word]
    assert not any(result.get("directive") for result in results)
    # A later time-only message doesn't lose them either.
    [later], _model = await turns("make it 6 PM", {"attendee_names": passed})
    assert later["status"] == "input_required"
    chat.service.propose.assert_not_awaited()


async def test_the_owner_can_say_a_known_person_was_only_mentioned(monkeypatch, chat, turns):
    _second_look(monkeypatch, ("jhumma", "guest"))
    reading = _aside(JHUMMA, ["giri"], "jhumma", "giri, jhumma at 5")
    await turns(JHUMMA, {"attendee_names": ["Giri"]}, reading=reading)
    [done], _model = await turns("no", {"attendee_names": ["Giri"]})
    assert done["status"] == "confirmation_required" and chat.invited() == ["giri@example.com"]


@pytest.mark.parametrize(
    ("text", "people", "word", "quote", "known"),
    [
        ("will you book it", [], "will", "will you book it", "Will Hart"),
        ("will you book giri at 5", ["giri"], "will", "will you book", "Will Hart"),
        ("meet giri about jhumma's onboarding", ["giri"], "jhumma", "about jhumma's", "Jhumma K"),
        ("meet giri in may 5", ["giri"], "may", "in may 5", "May Lin"),
    ],
)
async def test_ordinary_words_that_match_a_known_name_still_pass(
    monkeypatch, text, people, word, quote, known
):
    asked = _second_look(monkeypatch, (word.title(), "no_guest"))
    one = {"word": word, "quote": quote, "message_index": 0}
    rest = [w for w in participant_intake._words(text) if w not in [*people, word]]
    said = intake(people, messages=rest, not_guests=[one])
    assert participant_intake._problem(said, [text], [], [word]) == ""
    context = SimpleNamespace(state={}, invocation_id="turn")
    unsure = await participant_intake.left_unsure(
        context, said, [text], known=[known], on_list=[], change="create"
    )
    assert unsure == [] and len(asked) == 1


@pytest.mark.parametrize("whole_word", [True, False])
@pytest.mark.parametrize(
    ("text", "known"),
    [
        ("block 3pm to read Ankit's doc", "Ankit Rao"),
        ("block 3pm to read Ankit’s doc", "Ankit Rao"),
        ("bloque 15h pour le doc d'Ankit", "Ankit Rao"),
        ("block 3pm for राहुल's doc", "राहुल शर्मा"),
    ],
)
def test_a_known_persons_thing_is_a_whole_reading(text, known, whole_word):
    """Guards the people check: it refused "Ankit's", so nothing could be booked."""
    [said] = [piece for piece in text.split() if "'" in piece or "’" in piece]
    [name] = participant_intake._words(said)
    assert participant_intake._known_words([text], [known], []) == [name]
    quote = " ".join(text.split()[-2:])
    one = {"word": said if whole_word else name, "quote": quote, "message_index": 0}
    rest = [piece for piece in text.split() if piece != said]
    whole = intake([], messages=rest, not_guests=[one], attendance="only_owner")
    assert participant_intake._problem(whole, [text], [], [name]) == ""
    # The name still has to be placed. Listing it as just another word is not enough.
    hidden = intake([], messages=text.split(), attendance="only_owner")
    assert name in participant_intake._problem(hidden, [text], [], [name])


async def test_a_second_look_happens_only_when_a_known_person_was_set_aside(monkeypatch):
    asked = _second_look(monkeypatch, ("jhumma", "no_guest"), ("jhumma", "guest"))
    context = SimpleNamespace(state={}, invocation_id="turn")
    aside = [{"word": "jhumma", "quote": "giri, jhumma at 5", "message_index": 0}]

    async def look(said, known=("Jhumma Sen",), on_list=()):
        return await participant_intake.left_unsure(
            context, said, [JHUMMA], known=list(known), on_list=list(on_list), change="create"
        )

    assert await look(intake(["giri", "jhumma"])) == []
    assert await look(intake(["giri"], not_guests=aside), known=["Dee Rao"]) == []
    assert await look(intake(["giri"], not_guests=aside), on_list=["Jhumma Sen"]) == []
    assert await look(intake([], not_guests=aside, attendance="only_owner")) == []
    assert asked == []
    # Two answers about one name clear nobody, and a second call this turn asks nothing.
    for _call in range(2):
        assert await look(intake(["giri"], not_guests=aside)) == ["jhumma"]
    assert len(asked) == 1
    context.invocation_id = "next"
    await look(intake(["giri"], not_guests=aside))
    assert len(asked) == 2


async def test_will_you_book_it_makes_a_card_although_will_is_a_connection(monkeypatch, turns):
    will = {**ROWS[0], "displayName": "Will Hart", "email": "will@example.com"}
    chat = Chat(monkeypatch, [*ROWS, will])
    monkeypatch.setattr(participant_intake, "_ask", REAL_ASK)
    _second_look(monkeypatch, ("will", "no_guest"))
    text = "will you book it"
    reading = _aside(text, [], "will", "will you book")
    [done], _model = await turns(text, {"attendee_names": []}, reading=reading)
    assert done["status"] == "confirmation_required" and chat.invited() == []


@pytest.mark.parametrize(
    "text",
    [
        "catch up with giri, Design Sync at 5",
        "meet giri about R&D",
        "schedule a call with Microsoft Teams with giri",
        "meet giri, Review Budget, 5 PM",
    ],
)
async def test_casual_titles_and_apps_pass_on_the_first_call(chat, turns, text):
    rest = [w for w in participant_intake._words(text) if w != "giri"]
    reading = intake(["giri"], messages=rest).model_dump(mode="json")
    [done], model = await turns(text, {"attendee_names": ["Giri"]}, reading=reading)
    assert done["status"] == "confirmation_required" and model._asked == 1
    assert chat.invited() == ["giri@example.com"]
