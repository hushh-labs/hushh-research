"""Conversation facts survive turns, trimming and model switches, and never reach logs."""

from __future__ import annotations

import json
import logging
import time
from types import SimpleNamespace

import pytest

from hushh_mcp.agents.calendar.guest_review import STATE_GUEST_ROSTER
from hushh_mcp.one_adk import chat_memory, chat_task_state
from hushh_mcp.one_adk.output_privacy import _public_state
from hushh_mcp.one_adk.prompt_kernel import build_one_instruction_blocks

PEOPLE = [
    {
        "name": "Bo",
        "status": "ambiguous",
        "choices": [
            {"name": "Bo Reed", "email": "bo.home@example.com"},
            {"name": "Bo Reed", "email": "bo@studio.example"},
        ],
        "searched": ["connections"],
    },
    {
        "name": "Dev",
        "status": "discoverable_unconnected",
        "directory_matches": [{"name": "Dev Kumar", "relationship": "none"}],
        "searched": ["connections", "hussh_directory"],
    },
]


def _state(**extra):
    return {
        "hussh:user_id": "owner",
        "hussh:conversation_id": "conversation-1",
        "temp:one_execution_surface": "typed_chat",
        **extra,
    }


def _record(state, name="list_my_connections", **response):
    chat_task_state.record_chat_task_facts(
        SimpleNamespace(name=name), SimpleNamespace(state=state), response
    )


def _facts(state) -> dict:
    text = chat_task_state.chat_task_instruction(state.get)
    return json.loads(text.split("):\n", 1)[1].split("\n", 1)[0]) if text else {}


def test_people_and_sources_reach_the_next_turn_as_data():
    state = _state()
    _record(state, people=PEOPLE)
    _record(state, name="gmail_search_mail", status="ok")
    facts = _facts(state)
    assert [person["name"] for person in facts["people"]] == ["Bo", "Dev"]
    assert facts["people"][0]["choices"] == PEOPLE[0]["choices"]
    assert facts["sources_searched"] == ["connections", "hussh_directory", "gmail"]
    # A newer lookup replaces the older answer for the same person.
    _record(state, people=[{"name": "bo", "status": "matched_unique", "matched_name": "Bo Reed"}])
    assert [person["status"] for person in _facts(state)["people"]] == [
        "discoverable_unconnected",
        "matched_unique",
    ]


@pytest.mark.parametrize("model", ["gemini-4-hydrogen", "gemini-helium"])
def test_both_models_get_the_same_facts_in_the_request(model):
    state = _state()
    _record(state, people=PEOPLE)
    blocks = build_one_instruction_blocks(
        SimpleNamespace(state=state),
        base_text_identity="root",
        base_voice_identity="voice",
        model_name=model,
    )
    assert chat_task_state.chat_task_instruction(state.get) in blocks.volatile
    assert "CHAT TASK STATE" not in blocks.stable


@pytest.mark.parametrize(
    "change",
    [
        {"hussh:user_id": "someone-else"},
        {"hussh:conversation_id": "conversation-2"},
        {"temp:one_execution_surface": "voice"},
    ],
)
def test_facts_stay_with_their_owner_conversation_and_surface(change):
    state = _state()
    _record(state, people=PEOPLE)
    assert chat_task_state.chat_task_instruction({**state, **change}.get) == ""


def test_facts_expire_and_never_leave_in_public_state():
    state = _state()
    _record(state, people=PEOPLE)
    public = _public_state(state)
    assert chat_task_state.STATE_CHAT_TASK not in public
    assert chat_task_state.STATE_CHAT_TRACE not in public
    state[chat_task_state.STATE_CHAT_TASK]["expires_at"] = time.time() - 1
    assert chat_task_state.chat_task_instruction(state.get) == ""


def test_the_turn_trace_holds_counts_and_codes_but_no_personal_data(caplog):
    roster = {
        "owner_id": "owner",
        "conversation_id": "conversation-1",
        "expires_at": time.time() + 60,
        "guests": [
            {"name": "Ari", "email": "ari@example.com"},
            {"name": "Bo", "email": "", "lookup": PEOPLE[0]},
        ],
        "revision": 2,
        "proposal_id": "",
    }
    state = _state(
        **{
            STATE_GUEST_ROSTER: {"create": roster},
            "hussh:pkm_context": "PRIVATE MEMORY",
            chat_memory._REQUEST_BYTES_KEY: {"model": "gemini-helium", "bytes": 1},
        }
    )
    _record(state, people=PEOPLE)
    with caplog.at_level(logging.INFO, logger=chat_task_state.__name__):
        chat_task_state.log_turn_trace(SimpleNamespace(state=state, invocation_id="turn-12345678"))
    [line] = [r.getMessage() for r in caplog.records if "one.chat_turn_trace" in r.getMessage()]
    for expected in (
        "model=gemini-helium",
        "status.ambiguous:1",
        "searched.hussh_directory:1",
        "memory=supplied",
        "account_read=not_offered",
        "review_gate=blocked open_guests=1 guest_revision=2",
    ):
        assert expected in line
    assert "conversation=- " not in line and "turn=- " not in line
    for private in ("@", "Bo", "Ari", "Dev", "PRIVATE", "owner"):
        assert private not in line


def test_a_gemini_switch_keeps_the_history_estimate_with_a_wider_margin():
    state = {chat_memory._CALIBRATION_KEY: {"model": "gemini-helium", "bytes": 100, "tokens": 30}}

    def ratio(model):
        return chat_memory._calibration_ratio(SimpleNamespace(model=model), state)

    assert ratio("gemini-helium") == pytest.approx(0.345)
    assert ratio("gemini-4-hydrogen") == pytest.approx(0.345 * 1.25)
    assert ratio("another-provider-model") == 1.0
