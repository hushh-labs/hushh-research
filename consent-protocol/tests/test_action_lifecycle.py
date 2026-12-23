"""Only a receipt makes an action real. A draft never becomes a memory of something done."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from google.adk.events import Event
from google.adk.sessions import Session
from google.genai import types

from hushh_mcp.hushh_adk.manifest import ManifestLoader
from hushh_mcp.one_adk.action_lifecycle import (
    PAST_ACTIONS_RULE,
    lasting_events,
    stage_note,
    turn_stages,
)
from hushh_mcp.one_adk.agent_memory_instruction import agent_memory_instruction
from hushh_mcp.one_adk.chat_memory import summary_snapshot
from hushh_mcp.one_adk.rolling_horizon import compile_rolling_thread_digest


def said(turn, author, text):
    role = "user" if author == "user" else "model"
    return Event(
        id=f"{turn}-{author}-{abs(hash(text)) % 10**8}",
        author=author,
        invocation_id=turn,
        content=types.Content(role=role, parts=[types.Part(text=text)]),
    )


def used(turn, tool, response, **args):
    return [
        Event(
            author="one",
            invocation_id=turn,
            content=types.Content(
                role="model",
                parts=[types.Part(function_call=types.FunctionCall(name=tool, args=args))],
            ),
        ),
        Event(
            author="one",
            invocation_id=turn,
            content=types.Content(
                role="user",
                parts=[
                    types.Part(
                        function_response=types.FunctionResponse(name=tool, response=response)
                    )
                ],
            ),
        ),
    ]


READY = {"status": "confirmation_required"}
MANGO = [
    said("t1", "user", "meet giri jhumma ankit at 5"),
    *used("t1", "propose_calendar_event", READY),
    said("t1", "one", "Project Mango is ready for 5 PM."),
    said("t2", "user", "giri ko hata do"),
    *used("t2", "propose_calendar_event", READY),
    said("t2", "one", "Project Mango is with Jhumma and Ankit."),
    said("t3", "user", "what's the capital of Peru?"),
    said("t3", "one", "Lima. Project Mango is still waiting for you."),
]


def texts(events):
    return [p.text for e in events for p in e.content.parts if p.text]


@pytest.mark.parametrize(
    ("tool", "args", "response", "stage"),
    [
        ("propose_calendar_event", {}, READY, ("calendar", "draft_prepared")),
        (
            "propose_calendar_event",
            {},
            {"status": "input_required"},
            ("calendar", "pending_clarification"),
        ),
        ("propose_calendar_event", {}, {"status": "failed"}, ("calendar", "discussed")),
        # A preparing tool can't make its own draft real, whatever word it returns.
        ("propose_calendar_event", {}, {"status": "confirmed"}, ("calendar", "draft_prepared")),
        ("open_gmail_email_draft", {}, {"status": "sent"}, ("email", "draft_prepared")),
        (
            "confirm_prepared_calendar_proposal",
            {},
            {"status": "confirmed"},
            ("calendar", "completed"),
        ),
        (
            "propose_app_action",
            {"action_id": "connect.send_request"},
            {"status": "confirm_pending"},
            ("connections", "draft_prepared"),
        ),
        (
            "propose_app_action",
            {"action_id": "location.share_selected"},
            {"status": "cancelled"},
            ("location", "cancelled"),
        ),
    ],
)
def test_the_stage_comes_from_the_tool_and_never_from_words(tool, args, response, stage):
    events = [said("t", "one", "Done, it is booked and sent!"), *used("t", tool, response, **args)]
    assert turn_stages(events) == {"t": stage}


def test_opening_a_screen_is_not_an_outside_action():
    events = used("t", "propose_app_action", {"status": "ok"}, action_id="connect.open_people")
    assert turn_stages(events) == {}


def test_a_draft_never_reaches_what_other_chats_remember():
    assert texts(lasting_events(MANGO)) == ["what's the capital of Peru?"]


def test_a_receipt_is_remembered_and_ends_the_draft():
    done = [
        *MANGO,
        said("t4", "user", "yes book it"),
        *used("t4", "confirm_prepared_calendar_proposal", {"status": "confirmed"}),
        said("t4", "one", "Project Mango is booked."),
        said("t5", "one", "Anything else?"),
    ]
    assert texts(lasting_events(done))[-2:] == ["Project Mango is booked.", "Anything else?"]


def test_chats_without_actions_are_kept_unchanged():
    events = [said("a", "user", "I am vegetarian"), said("a", "one", "Got it, vegetarian.")]
    assert lasting_events(events) is events


async def test_private_pod_memory_never_stores_the_draft(monkeypatch):
    from hushh_mcp.one_adk import pod_chat_memory

    stored = []

    class Service:
        async def add_session_to_memory(self, session):
            stored.extend(texts(session.events))

    async def allowed():
        return None

    memory = SimpleNamespace(
        context=SimpleNamespace(owner="owner", hushh_id="one", require_access=allowed),
        service=Service(),
    )
    session = Session(id="s", app_name="one", user_id="owner", events=MANGO, state={})
    add = pod_chat_memory.PodChatMemory._add_session_to_memory_with_status
    assert await add(memory, session) is True
    assert stored == ["what's the capital of Peru?"]


def _long_chat():
    chatter = [
        event
        for index in range(40)
        for event in (
            said(f"c{index}", "user", f"question {index}"),
            said(f"c{index}", "one", f"answer {index}"),
        )
    ]
    return [*MANGO, *chatter]


def test_the_chat_summary_reads_each_draft_with_its_stage():
    session = Session(id="s", app_name="one", user_id="owner", events=_long_chat(), state={})
    messages = [m["content"] for m in summary_snapshot(session)["messages"]]
    draft = stage_note("draft_prepared", "calendar")
    assert f"{draft} Project Mango is ready for 5 PM." in messages
    assert "meet giri jhumma ankit at 5" in messages  # The owner's words are not changed.


def test_the_rolling_digest_never_calls_a_reply_an_outcome():
    digest, _ = compile_rolling_thread_digest(_long_chat(), {})
    assert "Outcome:" not in digest
    line = next(one for one in digest.splitlines() if "Project Mango is ready" in one)
    assert "not booked, sent, shared or connected here" in line


def test_every_reader_of_saved_memory_is_told_it_is_no_proof():
    assert PAST_ACTIONS_RULE in agent_memory_instruction(True, "The owner likes tea.")
    assert agent_memory_instruction(False, "") == ""


@pytest.mark.parametrize(
    ("agent", "words"),
    [
        ("chat_memory_manager", ["[Verified receipt]", "[Unfinished request]"]),
        ("chat_stm", ["done, with a receipt", "asked for or"]),
    ],
)
def test_the_memory_writers_know_a_request_is_not_an_event(agent, words):
    import hushh_mcp.agents as agents

    manifest = ManifestLoader.load(f"{agents.__path__[0]}/{agent}/agent.yaml")
    assert all(word in manifest.system_instruction for word in words)
