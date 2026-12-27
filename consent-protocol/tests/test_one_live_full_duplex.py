# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Full-duplex contracts for One Live: owner turns, captions, timings, and tools (#10386)."""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest
from google.adk.agents.invocation_context import InvocationContext
from google.adk.agents.live_request_queue import LiveRequestQueue
from google.adk.flows.llm_flows.tools import _agent_tools
from google.adk.models.llm_request import LlmRequest
from google.adk.sessions import InMemorySessionService
from google.genai import types

from api.routes.one import adk_live
from hushh_mcp.one_adk import agent_tree
from hushh_mcp.one_adk.live_tool_behavior import (
    BACKGROUND_LIVE_TOOLS,
    LiveToolBehaviorToolset,
    live_tool_behavior,
)
from hushh_mcp.operons.voice.live_plugins import _CHANGES_NOTHING
from hushh_mcp.services import live_voice_context

READ = SimpleNamespace(name="gmail_read_thread")
WRITE = SimpleNamespace(name="save_to_my_memory")


def _event(**over: Any) -> SimpleNamespace:
    base: dict[str, Any] = {
        "live_session_resumption_update": None,
        "go_away": None,
        "interrupted": False,
        "input_transcription": None,
        "output_transcription": None,
        "content": None,
        "actions": None,
        "turn_complete": False,
        "partial": False,
    }
    return SimpleNamespace(**{**base, **over})


def _heard(text: str, *, partial: bool = False) -> SimpleNamespace:
    return _event(input_transcription=SimpleNamespace(text=text), partial=partial)


def _said(text: str, *, partial: bool = False) -> SimpleNamespace:
    return _event(output_transcription=SimpleNamespace(text=text), partial=partial)


class _Call:
    """One real relay session with a scripted browser and a scripted provider."""

    def __init__(self) -> None:
        self.browser: asyncio.Queue[str] = asyncio.Queue()
        self.provider: asyncio.Queue[Any] = asyncio.Queue()
        self.sent: list[dict[str, Any]] = []
        self.plugins: tuple[Any, ...] = ()
        self.cleared: list[str] = []

    async def receive_text(self) -> str:
        return await self.browser.get()

    async def send_text(self, data: str) -> None:
        self.sent.append(json.loads(data))

    async def close(self, code: int = 1000, reason: str = "") -> None:
        del code, reason

    async def _settle(self) -> None:
        for _ in range(20):
            await asyncio.sleep(0)

    async def browser_sends(self, **message: Any) -> None:
        await self.browser.put(json.dumps(message))
        await self._settle()

    async def provider_sends(self, event: Any) -> None:
        await self.provider.put(event)
        await self._settle()

    async def tool_finishes(self, tool: Any) -> None:
        for plugin in self.plugins:
            await plugin.after_tool_callback(tool=tool, tool_args={}, tool_context=None, result={})

    async def write_is_blocked(self) -> bool:
        refused = await self.plugins[0].before_tool_callback(
            tool=WRITE, tool_args={}, tool_context=None
        )
        return refused is not None

    def captions(self, side: str) -> list[tuple[str, bool]]:
        key = f"{side}Transcription"
        return [(f[key]["text"], f[key]["final"]) for f in self.sent if key in f]


@pytest.fixture
def open_call(monkeypatch: pytest.MonkeyPatch) -> Any:
    @asynccontextmanager
    async def _open() -> AsyncIterator[_Call]:
        call = _Call()

        def _runner(**kwargs: Any) -> Any:
            call.plugins = kwargs["extra_plugins"]

            async def _run_live(**_kw: Any) -> AsyncIterator[Any]:
                while True:
                    yield await call.provider.get()

            return SimpleNamespace(
                session_service=SimpleNamespace(
                    create_session=AsyncMock(return_value=SimpleNamespace(state={}, events=[])),
                    append_event=AsyncMock(),
                    get_session=AsyncMock(return_value=None),
                    delete_session=AsyncMock(),
                ),
                memory_service=None,
                run_live=_run_live,
            )

        def _clear_completed_actions(session_id: str) -> None:
            call.cleared.append(session_id)
            live_voice_context.clear_completed_actions(session_id)

        monkeypatch.setattr(adk_live, "build_one_live_runner", _runner)
        monkeypatch.setattr(adk_live, "_INITIAL_CONTEXT_WAIT_SECONDS", 0.05)
        monkeypatch.setattr(adk_live, "clear_completed_actions", _clear_completed_actions)
        await call.browser.put(
            json.dumps(
                {
                    "type": "runtime_bootstrap",
                    "runtime_credential_mode": "hushh_managed_vertex",
                }
            )
        )
        await call.browser.put(
            json.dumps({"type": "app_context", "appContext": {"route_family": "/one"}})
        )
        task = asyncio.create_task(
            adk_live.run_one_live_session(
                call, uid=None, persona_tier="guest", directive_store=AsyncMock()
            )
        )
        try:
            async with asyncio.timeout(5):
                while not any("setupComplete" in frame for frame in call.sent):
                    assert not task.done(), "the session ended before it was ready"
                    await asyncio.sleep(0.01)
            await asyncio.sleep(0.1)
            yield call
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    return _open


@pytest.mark.asyncio
async def test_the_relay_says_it_treats_local_speech_as_a_hint(open_call: Any) -> None:
    """The app sends ``voice_activity_start`` only to a relay that says so."""
    async with open_call() as call:
        ready = next(frame for frame in call.sent if "setupComplete" in frame)
        ready = json.loads(ready) if isinstance(ready, str) else ready
        assert ready["setupComplete"] == {"voiceActivityHint": True}


@pytest.mark.asyncio
async def test_a_new_spoken_request_lifts_the_write_block(open_call: Any) -> None:
    async with open_call() as call:
        await call.tool_finishes(READ)
        assert await call.write_is_blocked()

        await call.browser_sends(type="voice_activity_start")
        assert await call.write_is_blocked(), "loudness alone must not lift the block"
        await call.provider_sends(_event(interrupted=True))
        assert await call.write_is_blocked()

        await call.provider_sends(_heard("Yes, save that"))
        assert not await call.write_is_blocked()
        assert len(call.cleared) == 1


@pytest.mark.asyncio
async def test_speaking_after_the_answer_ended_also_counts(open_call: Any) -> None:
    async with open_call() as call:
        await call.tool_finishes(READ)
        await call.provider_sends(_event(turn_complete=True))
        await call.browser_sends(type="voice_activity_start")
        await call.provider_sends(_heard("Now remember my flight"))
        assert not await call.write_is_blocked()


@pytest.mark.asyncio
@pytest.mark.parametrize("missing", ["onset", "boundary", "words", "blank words"])
async def test_any_missing_step_keeps_the_write_block(open_call: Any, missing: str) -> None:
    async with open_call() as call:
        await call.tool_finishes(READ)
        if missing != "boundary":
            await call.provider_sends(_event(turn_complete=True))
        if missing != "onset":
            await call.browser_sends(type="voice_activity_start")
        if missing == "blank words":
            await call.provider_sends(_heard("  "))
        elif missing != "words":
            await call.provider_sends(_heard("Save that"))
        assert await call.write_is_blocked()
        assert call.cleared == []


@pytest.mark.asyncio
async def test_a_lookup_that_finishes_after_the_onset_blocks_again(open_call: Any) -> None:
    async with open_call() as call:
        await call.provider_sends(_event(turn_complete=True))
        await call.browser_sends(type="voice_activity_start")
        # A background read lands between the onset and the words.
        await call.tool_finishes(READ)
        await call.provider_sends(_heard("Save that"))
        assert await call.write_is_blocked()


@pytest.mark.asyncio
async def test_one_onset_opens_one_request_only(open_call: Any) -> None:
    async with open_call() as call:
        await call.browser_sends(type="voice_activity_start")
        await call.provider_sends(_heard("Share with", partial=True))
        # The finished line of the same speech is not a second request: resetting
        # again would forget an action that already ran, and let One repeat it.
        await call.provider_sends(_heard("Share with Sarah"))
        assert len(call.cleared) == 1

        await call.provider_sends(_event(turn_complete=True))
        await call.browser_sends(type="voice_activity_start")
        await call.provider_sends(_heard("Share with Sarah"))
        assert len(call.cleared) == 2


@pytest.mark.asyncio
async def test_interim_captions_reach_only_a_client_that_asked(open_call: Any) -> None:
    async with open_call() as call:
        await call.provider_sends(_said("Good ", partial=True))
        await call.provider_sends(_said("Good morning."))
        assert call.captions("output") == [("Good morning.", True)]

        await call.browser_sends(type="client_capabilities", interim_transcripts=True)
        await call.provider_sends(_said("You ", partial=True))
        await call.provider_sends(_said("You have two."))
        await call.provider_sends(_heard("Wh", partial=True))
        await call.provider_sends(_heard("Which two?"))
        assert call.captions("output")[1:] == [("You ", False), ("You have two.", True)]
        assert call.captions("input") == [("Wh", False), ("Which two?", True)]


@pytest.mark.asyncio
async def test_timings_are_logged_without_anything_the_client_wrote(
    open_call: Any, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.INFO, logger=adk_live.__name__)
    async with open_call() as call:
        good = {"type": "perf", "metric": "endpointing_client", "duration_ms": 240}
        await call.browser_sends(**good, turn_id="secret words")
        for bad in (
            {"metric": "secret words"},
            {"metric": ["endpointing_client"]},
            {"duration_ms": True},
            {"duration_ms": -1},
            {"duration_ms": 120_001},
            {"duration_ms": "240"},
        ):
            await call.browser_sends(**{**good, **bad})
        lines = [r.getMessage() for r in caplog.records if "client_perf" in r.getMessage()]
        assert lines == ["one_adk_live_client_perf metric=endpointing_client duration_ms=240"]
        assert "secret words" not in caplog.text


def test_background_tools_are_only_known_lookups() -> None:
    assert BACKGROUND_LIVE_TOOLS <= _CHANGES_NOTHING
    assert not [n for n in BACKGROUND_LIVE_TOOLS if n.startswith(("ask_", "propose_", "open_"))]
    assert live_tool_behavior("gmail_search_mail") is types.Behavior.NON_BLOCKING
    for held in ("save_to_my_memory", "ask_calendar", "propose_app_action", "a_tool_added_later"):
        assert live_tool_behavior(held) is types.Behavior.BLOCKING


async def _declared(agent: Any, *, live: bool = True) -> dict[str, types.Behavior | None]:
    """The declarations ADK itself assembles for the connection, before it opens."""
    service = InMemorySessionService()
    session = await service.create_session(app_name="one", user_id="owner")
    request = LlmRequest()
    await _agent_tools.process_agent_tools(
        InvocationContext(
            invocation_id="inv",
            agent=agent,
            session=session,
            session_service=service,
            # Present on a live run only; it makes ADK apply its own marking last.
            live_request_queue=LiveRequestQueue() if live else None,
        ),
        request,
    )
    return {
        str(declaration.name): declaration.behavior
        for entry in request.config.tools or []
        for declaration in getattr(entry, "function_declarations", None) or []
    }


@pytest.mark.asyncio
async def test_every_live_tool_is_declared_and_the_text_head_is_untouched(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(agent_tree, "resolve_active_live_model", lambda: "gemini-3.8-live")
    build = agent_tree.build_one_text_agent
    live = await _declared(build(model="gemini-2.5-flash", is_live_audio=True))
    assert len(live) > 20
    background = {n for n, b in live.items() if b is types.Behavior.NON_BLOCKING}
    assert background and background <= BACKGROUND_LIVE_TOOLS
    assert {b for n, b in live.items() if n not in background} == {types.Behavior.BLOCKING}
    # Built after the live head, so a mark left on a shared tool would show here.
    text = await _declared(build(model="gemini-2.5-flash"), live=False)
    assert text and set(text.values()) == {None}


@pytest.mark.asyncio
async def test_a_model_without_background_tools_sees_no_new_field(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        agent_tree, "resolve_active_live_model", lambda: "gemini-live-2.5-flash-native-audio"
    )
    declared = await _declared(
        agent_tree.build_one_text_agent(model="gemini-2.5-flash", is_live_audio=True)
    )
    assert declared and set(declared.values()) == {None}


@pytest.mark.asyncio
async def test_marking_leaves_the_shared_declaration_alone() -> None:
    shared = types.FunctionDeclaration(name="gmail_search_mail")
    request = LlmRequest()
    request.config.tools = [
        types.Tool(function_declarations=[shared]),
        types.Tool(google_search=types.GoogleSearch()),
    ]
    toolset = LiveToolBehaviorToolset(model_id="gemini-3.8-live")
    await toolset.process_llm_request(tool_context=None, llm_request=request)  # type: ignore[arg-type]
    marked = request.config.tools[0].function_declarations[0]  # type: ignore[union-attr,index]
    assert marked.behavior is types.Behavior.NON_BLOCKING
    assert shared.behavior is None
    assert request.config.tools[1].google_search is not None  # type: ignore[union-attr]
