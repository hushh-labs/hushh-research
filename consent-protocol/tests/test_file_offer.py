# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Download buttons appear when the person asked for a file, in any language."""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest
from google.adk.events import Event, EventActions
from google.genai import types

from hushh_mcp.one_adk import external_read_boundary as erb
from hushh_mcp.one_adk import turn_completion, unfinished_turn
from hushh_mcp.one_adk.file_offer import FILE_OFFER_TOOL_NAME, offer_file_download
from hushh_mcp.one_adk.follow_up_suggestions import FOLLOW_UP_TOOL_NAME, suggest_follow_ups
from hushh_mcp.one_adk.history_projection import project_conversation_history
from hushh_mcp.one_adk.native_chat_output import encode_native_chat_output

LIST = "Aquí está tu lista:\n- Pan\n- Leche\n- Huevos"
TABLE = "| Item | Amount |\n| --- | --- |\n| Hotel | $420 |"


def _call(name: str, **args) -> types.FunctionCall:
    return types.FunctionCall(id=f"c-{name}", name=name, args=args)


def _reply(text: str, *calls: types.FunctionCall) -> Event:
    return Event(
        id="e-reply",
        invocation_id="t1",
        author="one",
        content=types.Content(
            role="model",
            parts=[types.Part(text=text), *(types.Part(function_call=call) for call in calls)],
        ),
    )


def _context(reply: Event, name: str = FILE_OFFER_TOOL_NAME, surface: str = "typed_chat"):
    return SimpleNamespace(
        function_call_id=f"c-{name}",
        invocation_id="t1",
        state={erb.STATE_EXECUTION_SURFACE: surface},
        actions=SimpleNamespace(skip_summarization=None),
        session=SimpleNamespace(events=[reply]),
    )


def _results(*results: tuple[str, dict]) -> Event:
    return Event(
        id="e-results",
        invocation_id="t1",
        author="one",
        actions=EventActions(skip_summarization=True),
        content=types.Content(
            role="user",
            parts=[
                types.Part.from_function_response(name=name, response=response)
                for name, response in results
            ],
        ),
    )


ASKED = Event(
    id="e-user",
    invocation_id="t1",
    author="user",
    content=types.Content(role="user", parts=[types.Part(text="Ponlo en un archivo")]),
)


@pytest.mark.asyncio
@pytest.mark.parametrize("text", [LIST, TABLE])
async def test_a_requested_file_ends_the_turn_without_another_model_call(text: str) -> None:
    reply = _reply(text, _call(FILE_OFFER_TOOL_NAME))
    context = _context(reply)
    assert await offer_file_download(context) == {"status": "shown"}
    assert context.actions.skip_summarization is True
    result = _results((FILE_OFFER_TOOL_NAME, {"status": "shown"}))
    assert turn_completion.successful_answer_completion(result, [ASKED, reply, result]) is True


@pytest.mark.asyncio
async def test_next_steps_and_a_file_can_close_the_same_answer() -> None:
    steps = ["Add more items", "Share the list with Maya"]
    reply = _reply(LIST, _call(FILE_OFFER_TOOL_NAME), _call(FOLLOW_UP_TOOL_NAME, suggestions=steps))
    offer, follow = _context(reply), _context(reply, FOLLOW_UP_TOOL_NAME)
    assert (await offer_file_download(offer))["status"] == "shown"
    assert (await suggest_follow_ups(steps, follow))["status"] == "shown"
    assert offer.actions.skip_summarization and follow.actions.skip_summarization


@pytest.mark.asyncio
async def test_a_file_asked_for_first_waits_for_the_answer_and_never_shows_in_voice() -> None:
    reply = _reply("", _call("list_tasks"), _call(FILE_OFFER_TOOL_NAME))
    early = _context(reply)
    ready = await offer_file_download(early)
    assert ready["status"] == "ready" and early.actions.skip_summarization is None
    result = _results((FILE_OFFER_TOOL_NAME, ready))
    result.actions.skip_summarization = None
    # The turn is not over: its answer is still to come, and the buttons belong to that.
    assert turn_completion.successful_answer_completion(result, [ASKED, reply, result]) is False
    assert unfinished_turn._is_completed_skip_summarization_event(result) is False
    assert b'{"status": "shown"}' in encode_native_chat_output(result).replace(b'":"', b'": "')
    [_, answer] = _project(ASKED, reply, result, _reply(TABLE))
    assert answer["metadata"]["fileOffered"] is True
    voice = _context(_reply(LIST, _call(FILE_OFFER_TOOL_NAME)), surface="voice")
    assert (await offer_file_download(voice))["status"] == "unavailable"


@pytest.mark.asyncio
async def test_a_file_offer_beside_a_real_tool_lets_the_turn_go_on() -> None:
    reply = _reply(LIST, _call(FILE_OFFER_TOOL_NAME), _call("list_tasks"))
    context = _context(reply)
    assert (await offer_file_download(context))["status"] == "shown"
    assert context.actions.skip_summarization is None


def _project(*events: Event) -> list[dict]:
    def words(event: Event) -> tuple[str, None]:
        return "\n".join(p.text for p in event.content.parts if p.text), None

    return project_conversation_history(list(events), "conv", 50, project_event=words)["messages"]


def test_the_buttons_are_sent_live_and_come_back_after_a_reload() -> None:
    reply = _reply(LIST, _call(FILE_OFFER_TOOL_NAME))
    result = _results((FILE_OFFER_TOOL_NAME, {"status": "shown", "note": "never sent"}))
    [frame] = [
        json.loads(line[6:])
        for line in encode_native_chat_output(result).decode().splitlines()
        if line.startswith("data: ")
    ]
    assert frame["content"]["parts"] == [
        {"functionResponse": {"name": FILE_OFFER_TOOL_NAME, "response": {"status": "shown"}}}
    ]
    [_, answer] = _project(ASKED, reply, result)
    assert answer["metadata"]["fileOffered"] is True


def test_an_ignored_offer_shows_nothing_live_or_later() -> None:
    result = _results((FILE_OFFER_TOOL_NAME, {"status": "ignored"}))
    assert FILE_OFFER_TOOL_NAME.encode() not in encode_native_chat_output(result)
    [_, answer] = _project(ASKED, _reply("I can put that in a file."), result)
    assert "fileOffered" not in (answer.get("metadata") or {})
