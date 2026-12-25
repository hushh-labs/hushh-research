"""The owner's message is saved while the model starts, never instead of being saved.

Live UAT 2026-12-23: the save held every first model call for about half a second. These
run the real ADK runner over the real encrypted store with a slow, failing or contended
database, and check what a person could lose: the message, its order, or a tool that ran
for a message nobody stored.
"""

from __future__ import annotations

import asyncio
import time
from contextlib import nullcontext

import pytest
from google.adk.agents import LlmAgent, RunConfig
from google.adk.agents.run_config import StreamingMode
from google.adk.apps import App, ResumabilityConfig
from google.adk.events import Event
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.adk.runners import Runner
from google.genai import types

from hushh_mcp.one_adk.encrypted_session_service import EncryptedAdkSessionService
from tests.helpers.chat_keys import static_chat_cipher
from tests.test_encrypted_adk_session_service import _Rows

pytestmark = pytest.mark.asyncio

SAVE = 0.05
IDS = {"app_name": "one", "user_id": "owner"}


class _SlowRows(_Rows):
    """The chat table with slow writes. ``held`` keeps the first until the model has started,

    so the order under test never depends on how fast this machine is.
    """

    def __init__(self, log: list[str]) -> None:
        super().__init__()
        self.log = log
        self.slow = False
        self.fail = False
        self.held = False
        self.before_write = None

    async def execute(self, sql: str, params: dict):
        if " ".join(sql.split()).startswith("SELECT"):
            self.log.append("read")
            return await super().execute(sql, params)
        if not self.slow:
            return await super().execute(sql, params)
        self.log.append("save started")
        if self.held:
            self.held = False
            async with asyncio.timeout(5):
                while "model started" not in self.log:
                    await asyncio.sleep(0.001)
        await asyncio.sleep(SAVE)
        if self.before_write is not None:
            hook, self.before_write = self.before_write, None
            await hook()
        if self.fail:
            self.log.append("save failed")
            raise RuntimeError("storage down")
        result = await super().execute(sql, params)
        self.log.append("saved")
        return result


class _Model(BaseLlm):
    model: str = "save-test"
    log: object = None  # shared, not copied
    script: list[types.Part] = []

    async def generate_content_async(self, llm_request, stream: bool = False):
        del llm_request, stream
        self.log.append("model started")
        part = self.script.pop(0)
        if part.text:
            yield LlmResponse(
                partial=True, content=types.Content(role="model", parts=[types.Part(text="Hel")])
            )
        yield LlmResponse(content=types.Content(role="model", parts=[part]))


@pytest.fixture
async def chat(monkeypatch):
    monkeypatch.setenv("APP_SIGNING_KEY", "a" * 32)
    # These rows stand in for the shared store. A pod is handed its own.
    monkeypatch.delenv("HUSSH_POD_MODE", raising=False)
    log: list[str] = []
    rows = _SlowRows(log)
    monkeypatch.setattr(EncryptedAdkSessionService, "_execute", lambda _self, *a: rows.execute(*a))
    await _service().create_session(session_id="chat", **IDS)
    rows.slow = True
    log.clear()
    return rows, log


def _service() -> EncryptedAdkSessionService:
    """Each request has its own service, as in the pod."""
    return EncryptedAdkSessionService(static_chat_cipher())


async def _turn(log, script, *, beside: bool = True, stop_after_first: bool = False) -> list[str]:
    """One pod turn: what the person sees, in order, with storage and tools in ``log``."""

    def send() -> str:
        """Do something outside the chat."""
        log.append("tool ran")
        return "done"

    def check(callback_context) -> None:
        callback_context.state["temp:hussh:connected_workspace_providers"] = ["gmail"]

    service = _service()
    agent = LlmAgent(
        name="one",
        model=_Model(log=log, script=list(script)),
        instruction="Reply.",
        tools=[send],
        before_agent_callback=check,
    )
    app = App(
        name="one", root_agent=agent, resumability_config=ResumabilityConfig(is_resumable=True)
    )
    shown: list[str] = []
    async with (
        service.saving_beside_model() if beside else nullcontext(),
        Runner(app=app, session_service=service) as runner,
    ):
        async for event in runner.run_async(
            user_id="owner",
            session_id="chat",
            new_message=types.Content(role="user", parts=[types.Part(text="hi")]),
            run_config=RunConfig(
                streaming_mode=StreamingMode.SSE, custom_metadata={"runId": "run-1"}
            ),
        ):
            await service.owner_message_saved(event)
            shown += [p.text for p in (event.content.parts if event.content else []) if p.text]
            if event.content:
                log.append("shown")
            if stop_after_first:
                break
    return shown


async def _stored() -> list[str]:
    session = await _service().get_session(session_id="chat", **IDS)
    return [p.text for e in session.events if e.content for p in e.content.parts if p.text]


HELLO = types.Part(text="Hello.")
CALL = types.Part(function_call=types.FunctionCall(name="send", args={}))


async def test_the_model_starts_before_the_save_ends_and_nothing_shows_until_it_does(chat) -> None:
    rows, log = chat
    rows.held = True

    assert "Hello." in await _turn(log, [HELLO])

    assert log.index("save started") < log.index("model started") < log.index("saved")
    assert log.index("saved") < log.index("shown")
    assert await _stored() == ["hi", "Hello."]


async def test_negative_control_without_the_overlap_the_model_waits(chat) -> None:
    _, log = chat

    await _turn(log, [HELLO], beside=False)

    assert log.index("saved") < log.index("model started")


async def test_a_message_that_could_not_be_saved_shows_no_answer(chat) -> None:
    rows, log = chat
    rows.fail = True

    with pytest.raises(Exception, match="storage down"):
        await _turn(log, [HELLO])

    assert "shown" not in log


async def test_a_failed_save_fails_a_turn_that_had_nothing_to_show(chat) -> None:
    rows, _ = chat
    service = _service()
    session = await service.get_session(session_id="chat", **IDS)
    rows.fail = True
    said = types.Content(role="user", parts=[types.Part(text="hi")])

    with pytest.raises(Exception, match="storage down"):
        async with service.saving_beside_model():
            await service.append_event(session, Event(author="user", content=said))


async def test_no_tool_runs_for_a_message_that_was_not_saved(chat) -> None:
    rows, log = chat
    rows.fail = rows.held = True

    with pytest.raises(Exception, match="storage down"):
        await _turn(log, [CALL, HELLO])

    assert "model started" in log
    assert "tool ran" not in log


async def test_a_tool_runs_only_after_the_message_is_saved(chat) -> None:
    rows, log = chat
    rows.held = True

    await _turn(log, [CALL, HELLO])

    assert log.index("saved") < log.index("tool ran")
    assert await _stored() == ["hi", "Hello."]


async def test_stop_in_the_middle_of_the_save_keeps_the_message(chat) -> None:
    rows, log = chat
    rows.held = True
    turn = asyncio.create_task(_turn(log, [HELLO]))
    async with asyncio.timeout(5):
        while "model started" not in log:
            await asyncio.sleep(0.001)
    assert "saved" not in log

    turn.cancel()
    with pytest.raises(asyncio.CancelledError):
        await turn

    assert "shown" not in log
    assert await _stored() == ["hi"]


async def test_a_stop_with_nothing_else_to_write_still_waits_for_the_save(chat) -> None:
    """The agent library writes a note of its own on a stop. The save must not rely on it."""
    _rows, log = chat
    service = _service()
    session = await service.get_session(session_id="chat", **IDS)
    hi = types.Content(role="user", parts=[types.Part(text="hi")])
    with pytest.raises(asyncio.CancelledError):
        async with service.saving_beside_model():
            await service.append_event(session, Event(author="user", content=hi))
            assert log[-1] == "save started"
            raise asyncio.CancelledError

    assert log[-1] == "saved"
    assert await _stored() == ["hi"]


async def test_another_devices_message_saved_meanwhile_is_kept_in_order(chat) -> None:
    """The save is rebased onto the other message; neither is lost."""
    rows, log = chat

    async def other_device() -> None:
        rows.slow = False
        service = _service()
        session = await service.get_session(session_id="chat", **IDS)
        await service.append_event(
            session,
            Event(
                author="user",
                content=types.Content(role="user", parts=[types.Part(text="from my phone")]),
            ),
        )
        rows.slow = True

    rows.before_write = other_device
    rows.held = True

    await _turn(log, [HELLO])

    assert await _stored() == ["from my phone", "hi", "Hello."]


async def test_a_new_chats_first_message_is_saved_before_the_model_is_asked(chat) -> None:
    """That write decides whether the chat may exist at all."""
    service = _service()
    log = chat[1]
    session = await service.create_session(session_id="new", **IDS)
    object.__setattr__(session, "_hushh_unsaved", True)
    log.clear()

    async with service.saving_beside_model():
        await service.append_event(
            session, Event(author="user", content=types.Content(role="user", parts=[HELLO]))
        )

        assert log[-1] == "saved"


async def test_reopening_the_chat_in_the_same_request_waits_for_the_message(chat) -> None:
    service = _service()
    session = await service.get_session(session_id="chat", **IDS)
    message = Event(author="user", content=types.Content(role="user", parts=[HELLO]))

    async with service.saving_beside_model():
        started = time.perf_counter()
        await service.append_event(session, message)
        returned = time.perf_counter() - started
        reopened = await service.get_session(session_id="chat", **IDS)

    assert returned < SAVE / 2
    assert [event.id for event in reopened.events] == [message.id]
