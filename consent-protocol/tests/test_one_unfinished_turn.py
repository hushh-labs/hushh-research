"""A stopped reply must not be resumed by the owner's next message."""

from __future__ import annotations

import asyncio
import inspect
from types import SimpleNamespace

import pytest
from google.adk.agents import LlmAgent
from google.adk.agents.run_config import RunConfig, StreamingMode
from google.adk.events import Event
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.adk.runners import InMemoryRunner
from google.genai import types

from hushh_mcp.one_adk.unfinished_turn import (
    UNFINISHED_TURN_MARKER,
    close_unfinished_turns_before_model,
)


def _content(role: str, text: str) -> types.Content:
    return types.Content(role=role, parts=[types.Part(text=text)])


def _event(author: str, text: str, invocation: str) -> Event:
    role = "user" if author == "user" else "model"
    return Event(author=author, invocation_id=invocation, content=_content(role, text))


def _outgoing(events: list[Event], contents: list[types.Content] | None = None):
    request = SimpleNamespace(contents=contents or [event.content for event in events])
    close_unfinished_turns_before_model(
        SimpleNamespace(session=SimpleNamespace(events=events)), request
    )
    return [(item.role, item.parts[0].text) for item in request.contents]


class _StoppableModel(BaseLlm):
    """Streams forever on the first call, answers on the second."""

    model: str = "stoppable"
    requests: list = []
    writing: asyncio.Event | None = None

    async def generate_content_async(self, llm_request, stream=False):
        self.requests.append([(c.role, c.parts[0].text) for c in llm_request.contents])
        if len(self.requests) == 1:
            yield LlmResponse(content=_content("model", "1. Test your soil"), partial=True)
            self.writing.set()
            await asyncio.Event().wait()
        yield LlmResponse(content=_content("model", "Lima."))


async def _stop_then_ask(callbacks: list) -> list:
    model = _StoppableModel(requests=[], writing=asyncio.Event())
    runner = InMemoryRunner(
        agent=LlmAgent(name="one", model=model, before_model_callback=callbacks), app_name="one"
    )
    session = await runner.session_service.create_session(app_name="one", user_id="owner")

    async def turn(text: str) -> None:
        async for _ in runner.run_async(
            user_id="owner",
            session_id=session.id,
            new_message=_content("user", text),
            run_config=RunConfig(streaming_mode=StreamingMode.SSE),
        ):
            pass

    stopped = asyncio.create_task(turn("Write 40 garden tips"))
    await asyncio.wait_for(model.writing.wait(), 10)
    stopped.cancel()
    with pytest.raises(asyncio.CancelledError):
        await stopped
    await turn("What is the capital of Peru?")
    return model.requests[1]


async def test_stopped_reply_is_closed_before_the_next_message():
    assert await _stop_then_ask([close_unfinished_turns_before_model]) == [
        ("user", "Write 40 garden tips"),
        ("model", UNFINISHED_TURN_MARKER),
        ("user", "What is the capital of Peru?"),
    ]


async def test_without_the_repair_both_requests_reach_the_model_together():
    """Negative control: this is what UAT sent on 2026-12-20."""
    assert [role for role, _ in await _stop_then_ask([])] == ["user", "user"]


def test_finished_turns_are_unchanged():
    events = [
        _event("user", "Hello", "a"),
        _event("one", "Hi", "a"),
        _event("user", "Thanks", "b"),
    ]
    assert _outgoing(events) == [("user", "Hello"), ("model", "Hi"), ("user", "Thanks")]


def test_messages_queued_into_one_running_turn_stay_together():
    events = [_event("user", "Plan my day", "a"), _event("user", "Skip lunch", "a")]
    assert _outgoing(events) == [("user", "Plan my day"), ("user", "Skip lunch")]


def test_turn_stopped_after_a_tool_result_is_closed():
    call = Event(
        author="one",
        invocation_id="a",
        content=types.Content(
            role="model",
            parts=[types.Part(function_call=types.FunctionCall(id="1", name="read", args={}))],
        ),
    )
    result = Event(
        author="one",
        invocation_id="a",
        content=types.Content(
            role="user",
            parts=[
                types.Part(
                    function_response=types.FunctionResponse(id="1", name="read", response={})
                )
            ],
        ),
    )
    events = [_event("user", "Read my mail", "a"), call, result, _event("user", "Hello", "b")]
    roles = [(role, text) for role, text in _outgoing(events)]
    assert roles[-2:] == [("model", UNFINISHED_TURN_MARKER), ("user", "Hello")]


def test_every_stopped_turn_in_a_row_is_closed():
    events = [_event("user", text, text) for text in ("one", "two", "three")]
    assert _outgoing(events) == [
        ("user", "one"),
        ("model", UNFINISHED_TURN_MARKER),
        ("user", "two"),
        ("model", UNFINISHED_TURN_MARKER),
        ("user", "three"),
    ]


def test_an_existing_model_boundary_is_not_doubled():
    events = [_event("user", "one", "a"), _event("user", "two", "b")]
    contents = [_content("user", "one"), _content("model", "closed"), _content("user", "two")]
    assert _outgoing(events, contents) == [("user", "one"), ("model", "closed"), ("user", "two")]


def test_one_head_runs_the_repair_before_queued_messages_join():
    from hushh_mcp.one_adk import agent_tree

    source = inspect.getsource(agent_tree)
    order = source[source.index("before_model_callback=[\n            finance_before_model") :]
    assert (
        order.index("heal_unanswered_function_calls_before_model,")
        < order.index("close_unfinished_turns_before_model,")
        < order.index("club_queued_input,")
    )
