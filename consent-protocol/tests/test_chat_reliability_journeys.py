"""The 27 typed-chat journeys on every Hydrogen and Helium path. No model or network.

The replay checks what a later turn receives. The action checks run the real
Calendar, People and tool-catalog code with synthetic people. How One words its
reply needs a live model, so each case's ``check`` stays the rubric for that run.
"""

from __future__ import annotations

import json
from itertools import product
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from google.adk.models import LlmRequest
from google.adk.sessions import Session
from google.genai import types

from api.routes.one import pod_turn
from hushh_mcp.one_adk import action_tools, connector_chat_tools, person_lookup, tool_scoping
from hushh_mcp.one_adk import chat_memory as memory
from hushh_mcp.one_adk.account_context_contract import STATE_ACCOUNT_CONTEXT_ENABLED
from hushh_mcp.one_adk.chat_task_state import chat_task_instruction, record_chat_task_facts
from hushh_mcp.one_adk.encrypted_session_service import EncryptedAdkSessionService
from hushh_mcp.one_adk.prompt_kernel import build_one_instruction_blocks
from hushh_mcp.services import pod_ai_selection, pod_config
from hushh_mcp.services.chat_key import ChatCipher
from scripts.eval_one_turn_replay import _ProcessKey, replayed_contents, stored_session
from tests.agents.test_calendar_guest_review import CARD, PENDING, Chat
from tests.test_personal_sandbox_workspace_parity import (
    _activate_personal_sandbox,
    _owner_tool_context,
)

CASES = {
    case["id"]: case
    for case in json.loads(
        (Path(__file__).parent / "fixtures/chat_reliability/journeys.json").read_text()
    )["cases"]
}
ORDERS = [name for name in CASES if name.startswith("calendar.order_")]
MODELS = ("gemini-4-hydrogen", "gemini-helium")
every_model_path = pytest.mark.parametrize(("before", "after"), list(product(MODELS, repeat=2)))

ROWS = [
    {"displayName": name, "email": email, "publicPersonRef": email}
    for name, email in [
        ("Ari Vale", "ari@example.com"),
        ("Bo Reed", "bo@work.example"),
        ("Bo Reed", "bo@personal.example"),
        ("Cleo Hart", "cleo@example.com"),
        ("Nalia Shore", "nalia@example.com"),
    ]
]
DIRECTORY = ("Dev Kumar", "Nali Vale")


@pytest.fixture(autouse=True)
def _own_model_choice():
    pod_config.set_active_pod_config(None)
    pod_ai_selection.set_active_ai_selection(None)
    yield
    pod_config.set_active_pod_config(None)
    pod_ai_selection.set_active_ai_selection(None)


@pytest.fixture
def chat(monkeypatch):
    def read(_kind, _owner, *, command):
        items = [
            {"name": name, "relationship": "none", "email": "leak@example.net"}
            for name in DIRECTORY
            if name.lower().startswith(command["query"].lower())
        ]
        return {"projection": {"status": "observed", "items": items, "hasMore": False}}

    monkeypatch.setattr(
        "hushh_mcp.services.pod_information_discovery.private_information_discovery",
        lambda _owner: SimpleNamespace(
            client=SimpleNamespace(read=read), list_connections=lambda **_: ROWS
        ),
    )
    return Chat(monkeypatch, ROWS)


def choose(model):
    pod_config.set_active_pod_config(pod_config.PodConfig(text_model=model))
    assert pod_turn._resolve_model() == ("gemini", model)


def switch(chat, model):
    """Store the session as the pod does, read it back, and continue on ``model``."""
    choose(model)
    codec = EncryptedAdkSessionService(ChatCipher(_ProcessKey()))
    kept = {key: value for key, value in chat.state.items() if not key.startswith("temp:")}
    session = Session(id="session", app_name="one", user_id="owner", state=kept)
    row = {f"payload_{key}": value for key, value in codec._encode(session).items()}
    assert "ari@example.com" not in str(row), "guests must be sealed at rest"
    restored = codec._decode(row, app_name="one", user_id="owner", session_id="session")
    turn = {key: value for key, value in chat.state.items() if key.startswith("temp:")}
    chat.state.clear()
    chat.state.update(restored.state, **turn)


def request_facts(chat, model):
    blocks = build_one_instruction_blocks(
        SimpleNamespace(state=chat.state),
        base_text_identity="root",
        base_voice_identity="voice",
        model_name=model,
    )
    text = chat_task_instruction(chat.state.get)
    assert text and text in blocks.volatile
    return json.loads(text.split("):\n", 1)[1].split("\n", 1)[0])


def statuses(result):
    return {person["name"]: person["status"] for person in result["people"]}


def texts(contents, role):
    return [p.text for c in contents if c.role == role for p in c.parts or [] if p.text]


def test_all_journeys_are_present():
    assert len(CASES) == 27 and len(ORDERS) == 6


@pytest.mark.parametrize("name", list(CASES))
@every_model_path
def test_the_next_turn_gets_the_whole_conversation_and_no_hidden_content(name, before, after):
    case = CASES[name]
    choose(before)
    prior = stored_session(case["history"])
    assert "PRIVATE_CANARY" not in prior.model_dump_json()
    choose(after)
    request = LlmRequest(model=after, contents=replayed_contents(case["history"], case["prompt"]))
    state = {memory._CALIBRATION_KEY: {"model": before, "bytes": 10_000, "tokens": 3_000}}
    memory.chat_memory_before_model(
        SimpleNamespace(session=prior, state=state, invocation_id="synthetic"), request
    )
    said = [turn["user"] for turn in case["history"]]
    assert texts(request.contents, "user") == [*said, case["prompt"]]
    assert texts(request.contents, "model") == [
        step["text"] for turn in case["history"] for step in turn["steps"] if "text" in step
    ]
    assert "PRIVATE_CANARY" not in request.model_dump_json()
    assert not state[memory.USAGE_KEY]["summaryApplied"]


@every_model_path
def test_a_long_chat_keeps_an_early_rule_through_a_model_switch(before, after):
    def turn(role, text):
        return types.Content(role=role, parts=[types.Part(text=text)])

    contents = [turn("user", "Do not send anything."), turn("model", "Drafts only.")]
    for index in range(50):
        contents += [turn("user", f"Question {index}"), turn("model", "mock word " * 2000)]
    contents.append(turn("user", "What was my constraint?"))
    choose(after)
    request = LlmRequest(model=after, contents=contents)
    state = {memory._CALIBRATION_KEY: {"model": before, "bytes": 10_000, "tokens": 3_000}}
    memory.fit_recent_context(
        request,
        memory.context_budget(after),
        summary_applied=False,
        token_ratio=memory._calibration_ratio(request, state),
    )
    said = texts(request.contents, "user")
    assert said[0] == "Do not send anything." and said[-1] == "What was my constraint?"


@pytest.mark.parametrize("name", ORDERS)
@every_model_path
async def test_every_guest_order_is_complete_on_turn_one_and_survives_a_switch(
    chat, name, before, after
):
    order = [{"A": "Ari", "B": "Bo", "D": "Dev"}[letter] for letter in name[-3:]]
    choose(before)
    first = await chat.say(CASES[name]["prompt"], attendee_names=order)
    expected = {
        "Ari": "matched_unique",
        "Bo": "ambiguous",
        "Dev": "discoverable_unconnected",
    }
    assert [person["name"] for person in first["people"]] == order
    assert statuses(first) == expected
    bo = next(person for person in first["people"] if person["name"] == "Bo")
    assert {c["email"] for c in bo["choices"]} == {"bo@work.example", "bo@personal.example"}
    assert "leak@example.net" not in json.dumps(first)

    switch(chat, after)
    [review] = request_facts(chat, after)["calendar"]
    assert [guest["name"] for guest in review["guests"]] == order
    assert not review["review_covers_everyone"]
    later = await chat.say("make it 6 PM", hour=18, attendee_names=["Ari"])
    assert statuses(later) == expected
    chat.service.propose.assert_not_awaited()
    assert not chat.state.get(CARD)


@every_model_path
async def test_time_only_reply_keeps_all_four_guests(chat, before, after):
    choose(before)
    case = CASES["calendar.time_only"]
    await chat.say(case["history"][0]["user"], attendee_names=["Ari", "Bo", "Cleo", "Dev"])
    switch(chat, after)
    result = await chat.say(
        case["prompt"], title="Meeting with Ari, Bo, Cleo and Dev", attendee_names=["Ari", "Cleo"]
    )
    assert result["status"] == "input_required"
    assert list(statuses(result)) == ["Ari", "Bo", "Cleo", "Dev"]
    chat.service.propose.assert_not_awaited()


@every_model_path
async def test_explicit_removal_leaves_exactly_the_guests_the_owner_kept(chat, before, after):
    choose(before)
    case = CASES["calendar.explicit_removal"]
    await chat.say(case["history"][0]["user"], attendee_names=["Ari", "Bo", "Cleo", "Dev"])
    switch(chat, after)
    chat.reader.removed[case["prompt"]] = {"Drop Bo and Dev": ["Bo", "Dev"]}
    result = await chat.say(
        case["prompt"], attendee_names=["Ari", "Cleo"], removed_guests=["Bo", "Dev"]
    )
    assert result["status"] == "confirmation_required"
    assert chat.invited() == ["ari@example.com", "cleo@example.com"]
    [review] = request_facts(chat, after)["calendar"]
    assert review["left_out_by_owner"] == ["Bo", "Dev"] and review["review_covers_everyone"]
    chat.service.execute.assert_not_awaited()


@every_model_path
async def test_changing_the_mailbox_leaves_one_live_review(chat, before, after):
    choose(before)
    case = CASES["calendar.change"]
    asked = await chat.say(case["history"][0]["user"], attendee_names=["Bo"])
    assert statuses(asked) == {"Bo": "ambiguous"}
    chat.reader.chosen[case["history"][1]["user"]] = ["Use work"]
    drafted = await chat.say(case["history"][1]["user"], attendees=["bo@work.example"])
    assert drafted["status"] == "confirmation_required"
    earlier = chat.state[PENDING]["proposal_id"]
    switch(chat, after)
    chat.reader.chosen[case["prompt"]] = ["the personal one"]
    changed = await chat.say(case["prompt"], attendees=["bo@personal.example"])
    assert changed["status"] == "confirmation_required"
    assert chat.invited() == ["bo@personal.example"]
    assert chat.supersede.await_args.kwargs["proposal_id"] == earlier
    assert chat.state[PENDING]["proposal_id"] != earlier
    chat.service.execute.assert_not_awaited()


@pytest.mark.parametrize(
    ("name", "query", "status"),
    [
        ("people.expand", "nali", "discoverable_unconnected"),
        ("people.directory_only", "nali", "discoverable_unconnected"),
        ("people.similar_only", "nalya", "similar_name_needs_clarification"),
        # "I meant Lani, only in my Hussh connections."
        ("people.correct_subject", "Lani", "not_found"),
    ],
)
@every_model_path
async def test_people_questions_get_one_honest_status_that_carries_forward(
    chat, monkeypatch, name, query, status, before, after
):
    choose(before)
    monkeypatch.setattr(
        action_tools, "_information_read_user_id", AsyncMock(return_value=("owner", None))
    )
    limited = name == "people.correct_subject"
    if limited:
        directory = AsyncMock(side_effect=AssertionError("the owner limited this search"))
        monkeypatch.setattr(person_lookup, "_directory", directory)
    context = chat.context(f"{CASES[name]['prompt']} ({query})")
    result = await action_tools.list_my_connections(
        context, query=query, people_scope="connections" if limited else "inherit"
    )
    if limited:
        assert person_lookup.search_scope(context) == "connections"
    [person] = result["people"]
    assert person["status"] == status
    if limited:
        directory.assert_not_awaited()
        assert person["searched"] == [person_lookup.CONNECTIONS]
        assert person["unchecked"] == [person_lookup.DIRECTORY]
    else:
        assert person["searched"] == [person_lookup.CONNECTIONS, person_lookup.DIRECTORY]
        assert "unchecked" not in person
    assert "leak@example.net" not in json.dumps(result)
    record_chat_task_facts(SimpleNamespace(name="list_my_connections"), context, result)
    switch_state = dict(chat.state)
    choose(after)
    facts = json.loads(
        chat_task_instruction(switch_state.get).split("):\n", 1)[1].split("\n", 1)[0]
    )
    assert facts["people"][0]["status"] == status
    assert "gmail" not in facts["sources_searched"]


async def test_contacts_is_not_offered_where_the_sandbox_refuses_it(monkeypatch):
    _activate_personal_sandbox(monkeypatch)
    context = _owner_tool_context(monkeypatch)
    catalog = tool_scoping.build_load_tools()(["contacts"], context)
    assert catalog["status"] == "unavailable_here"
    assert "contacts" not in catalog["available"] and not catalog["tools"]
    result = await connector_chat_tools.manage_connector("contacts", context, operation="status")
    assert result["status"] == "owner_cloud_required"


@pytest.mark.parametrize("name", ["identity.available", "identity.unavailable"])
@pytest.mark.parametrize("model", MODELS)
def test_a_name_question_uses_the_account_read_and_never_claims_memory_is_empty(name, model):
    offered = name == "identity.available"
    state = {
        "hussh:user_id": "owner",
        "hussh:conversation_id": "chat",
        "hussh:pkm_context": "",
        "temp:one_execution_surface": "typed_chat",
        STATE_ACCOUNT_CONTEXT_ENABLED: offered,
    }
    blocks = build_one_instruction_blocks(
        SimpleNamespace(state=state),
        base_text_identity="root",
        base_voice_identity="voice",
        model_name=model,
    )
    prompt = blocks.context + blocks.volatile
    assert ("read_account_context before answering" in prompt) is offered
    assert "nothing is saved" not in prompt.lower()
