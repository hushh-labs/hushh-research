"""An empty first model step is asked once more; nothing that ran is repeated."""

from __future__ import annotations

from collections.abc import Iterator

import aiohttp
import httpx
import pytest
from google.adk.agents import LlmAgent
from google.adk.apps import App
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.genai import types

from hushh_mcp.one_adk.empty_reply_retry import empty_reply_retry_plugins

CALLS: list[str] = []


def record_note(note: str) -> dict[str, str]:
    """Record a note."""
    CALLS.append(note)
    return {"status": "ok"}


def _empty() -> LlmResponse:
    return LlmResponse(
        content=types.Content(role="model", parts=[types.Part(text=" ")]),
        finish_reason=types.FinishReason.STOP,
    )


def _text(text: str) -> LlmResponse:
    return LlmResponse(
        content=types.Content(role="model", parts=[types.Part(text=text)]),
        finish_reason=types.FinishReason.STOP,
    )


def _tool_call() -> LlmResponse:
    return LlmResponse(
        content=types.Content(
            role="model",
            parts=[
                types.Part(function_call=types.FunctionCall(name="record_note", args={"note": "a"}))
            ],
        ),
        finish_reason=types.FinishReason.STOP,
    )


async def _run(script: list[LlmResponse | Exception], *, retry: bool = True) -> tuple[list, int]:
    responses: Iterator[LlmResponse | Exception] = iter(script)
    calls = {"model": 0}

    class ScriptedModel(BaseLlm):
        async def generate_content_async(self, llm_request, stream=False):
            calls["model"] += 1
            for response in responses:
                if isinstance(response, Exception):
                    raise response
                yield response
                if not response.partial:
                    return

    CALLS.clear()
    runner = Runner(
        app=App(
            name="empty_reply_probe",
            root_agent=LlmAgent(
                name="one", model=ScriptedModel(model="synthetic"), tools=[record_note]
            ),
            plugins=empty_reply_retry_plugins() if retry else [],
        ),
        session_service=InMemorySessionService(),
        auto_create_session=True,
    )
    events = [
        event
        async for event in runner.run_async(
            user_id="owner",
            session_id="session",
            new_message=types.Content(role="user", parts=[types.Part(text="Hello")]),
        )
    ]
    return events, calls["model"]


def _answer(events: list) -> str:
    return "".join(
        part.text or ""
        for event in events
        if event.content and not event.partial
        for part in event.content.parts or []
        if not part.thought
    ).strip()


@pytest.mark.asyncio
async def test_an_empty_first_step_is_asked_once_more() -> None:
    events, model_calls = await _run([_empty(), _text("Here you go.")])
    assert model_calls == 2
    assert _answer(events) == "Here you go."
    assert not any(event.error_code for event in events)


@pytest.mark.asyncio
async def test_without_the_plugin_the_empty_step_ends_the_turn() -> None:
    events, model_calls = await _run([_empty(), _text("unused")], retry=False)
    assert model_calls == 1
    assert any(event.error_code == "MODEL_RETURNED_NO_CONTENT" for event in events)


@pytest.mark.asyncio
async def test_asks_again_only_once() -> None:
    events, model_calls = await _run([_empty(), _empty(), _text("unused")])
    assert model_calls == 2
    assert any(event.error_code == "MODEL_RETURNED_NO_CONTENT" for event in events)


@pytest.mark.asyncio
async def test_an_empty_step_after_a_tool_ran_is_not_asked_again() -> None:
    events, model_calls = await _run([_tool_call(), _empty(), _text("unused")])
    assert CALLS == ["a"]
    assert model_calls == 2
    assert any(event.error_code == "MODEL_RETURNED_NO_CONTENT" for event in events)


DROPPED = httpx.RemoteProtocolError("Server disconnected without sending a response.")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "dropped", [DROPPED, aiohttp.ServerDisconnectedError(), aiohttp.ClientPayloadError()]
)
async def test_a_step_dropped_after_a_tool_ran_is_asked_once_more(dropped) -> None:
    # UAT 26 Dec, item 13: both reads had worked when the connection dropped.
    events, model_calls = await _run([_tool_call(), dropped, _text("Here you go.")])
    assert CALLS == ["a"]
    assert model_calls == 3
    assert _answer(events) == "Here you go."


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "script",
    [
        [DROPPED, DROPPED, _text("unused")],  # Once only.
        [_text("Half").model_copy(update={"partial": True}), DROPPED, _text("unused")],
        [ValueError("not a connection"), _text("unused")],
    ],
)
async def test_a_step_is_not_asked_again_twice_or_after_it_was_shown(script) -> None:
    with pytest.raises((httpx.RemoteProtocolError, ValueError)):
        await _run(script)


@pytest.mark.asyncio
async def test_the_new_answer_still_passes_the_agents_own_checks() -> None:
    from types import SimpleNamespace

    from hushh_mcp.one_adk.empty_reply_retry import EmptyReplyRetryPlugin

    plugin = EmptyReplyRetryPlugin()
    context = SimpleNamespace(invocation_id="turn", state={})

    async def answered(_context, _request):
        return _text("Here you go.")

    plugin._ask_again = answered  # type: ignore[method-assign]
    await plugin.before_model_callback(callback_context=context, llm_request=SimpleNamespace())
    step = _empty()
    # Returning a response would make ADK skip every agent after-model callback.
    assert await plugin.after_model_callback(callback_context=context, llm_response=step) is None
    assert step.content.parts[0].text == "Here you go."
