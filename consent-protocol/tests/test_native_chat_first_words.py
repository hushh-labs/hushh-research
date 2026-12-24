"""First words and first step reach the app before the rest of the turn.

Runs the real ADK ``Runner`` (SSE streaming) under ``native_chat_frames`` with
a scripted model. Each scenario holds the model or tool on a gate that only the
app-side reader can open, so the test can pass only if the frame is delivered
while the turn is still running, not buffered until the end.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncGenerator
from typing import Any
from unittest.mock import AsyncMock

from google.adk.agents import LlmAgent
from google.adk.agents.run_config import RunConfig, StreamingMode
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.adk.tools import FunctionTool
from google.genai import types
from pydantic import PrivateAttr

from hushh_mcp.one_adk.native_chat_stream import native_chat_frames
from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission

_GATE_SECONDS = 5.0


class _ScriptedModel(BaseLlm):
    """Streams text, or calls a tool, then answers; waits on gates between steps."""

    _call_tool: bool = PrivateAttr(default=False)
    _answer_gate: asyncio.Event = PrivateAttr(default_factory=asyncio.Event)

    def configure(self, *, call_tool: bool, answer_gate: asyncio.Event) -> None:
        self._call_tool = call_tool
        self._answer_gate = answer_gate

    async def generate_content_async(
        self, llm_request: LlmRequest, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        already_called = any(
            part.function_response is not None
            for content in llm_request.contents
            for part in content.parts or []
        )
        if self._call_tool and not already_called:
            yield LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(
                                id="call-1", name="look_up_week", args={}
                            )
                        )
                    ],
                )
            )
            return
        yield LlmResponse(
            content=types.Content(role="model", parts=[types.Part(text="Your week ")]),
            partial=True,
        )
        await asyncio.wait_for(self._answer_gate.wait(), _GATE_SECONDS)
        yield LlmResponse(
            content=types.Content(role="model", parts=[types.Part(text="looks clear.")]),
            partial=True,
        )
        yield LlmResponse(
            content=types.Content(role="model", parts=[types.Part(text="Your week looks clear.")]),
        )


async def _run(*, call_tool: bool) -> list[str]:
    answer_gate = asyncio.Event()
    tool_gate = asyncio.Event()

    async def look_up_week() -> dict[str, Any]:
        """Read the week."""
        await asyncio.wait_for(tool_gate.wait(), _GATE_SECONDS)
        return {"status": "ok", "count": 0}

    model = _ScriptedModel(model="scripted")
    model.configure(call_tool=call_tool, answer_gate=answer_gate)
    agent = LlmAgent(name="one", model=model, tools=[FunctionTool(look_up_week)])
    sessions = InMemorySessionService()
    session = await sessions.create_session(app_name="one", user_id="owner")
    runner = Runner(app_name="one", agent=agent, session_service=sessions)

    async def source() -> AsyncGenerator[Any, None]:
        async for event in runner.run_async(
            user_id="owner",
            session_id=session.id,
            new_message=types.Content(role="user", parts=[types.Part(text="How is my week?")]),
            run_config=RunConfig(streaming_mode=StreamingMode.SSE),
        ):
            yield event

    received: list[str] = []
    async for frame in native_chat_frames(
        source,
        owner_id="owner",
        conversation_id=session.id,
        require_access=AsyncMock(),
        settle=AsyncMock(),
        admission=PodUpgradeAdmission(log_resolver=lambda: None),
        incarnation="first-words-test",
        announce_start=True,
    ):
        text = frame.decode()
        received.append(text)
        # The app opens each gate only after it has seen the earlier output.
        if '"phase":"start"' in text and '"tool":"look_up_week"' in text:
            tool_gate.set()
        if '"partial":true' in text and "Your week " in text:
            answer_gate.set()
    return received


def test_chat_only_turn_streams_first_words_before_the_answer_finishes() -> None:
    frames = asyncio.run(_run(call_tool=False))
    joined = "".join(frames)
    first_words = next(i for i, f in enumerate(frames) if "Your week " in f)
    rest = next(i for i, f in enumerate(frames) if "looks clear." in f)
    assert first_words < rest
    assert "event: done" in joined


def test_tool_turn_shows_the_step_before_the_tool_finishes() -> None:
    frames = asyncio.run(_run(call_tool=True))
    step = next(i for i, f in enumerate(frames) if '"phase":"start"' in f)
    result = next(i for i, f in enumerate(frames) if '"phase":"result"' in f)
    first_words = next(i for i, f in enumerate(frames) if "Your week " in f)
    assert step < result < first_words
    assert "event: done" in "".join(frames)
