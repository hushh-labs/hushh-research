"""The first model call must not wait on a save that stores nothing.

Live Dev, 2026-12-21: every chat turn made two sequential session saves before the
model was called (320 to 530 ms each). The second was an ADK event built only for
``temp:`` state (the turn-start connected-apps check), which never reaches storage,
yet the whole conversation was resealed and written for it.
"""

import time

import pytest
from google.adk.agents import LlmAgent, RunConfig
from google.adk.apps import App, ResumabilityConfig
from google.adk.events import Event, EventActions
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.adk.runners import Runner
from google.genai import types

from hushh_mcp.one_adk import agui_turn_timing
from hushh_mcp.one_adk.encrypted_session_service import (
    CLIENT_RUN_ID_KEY,
    EncryptedAdkSessionService,
)
from tests.helpers.chat_keys import static_chat_cipher
from tests.test_encrypted_adk_session_service import _Rows

pytestmark = pytest.mark.asyncio

_TEMP_KEY = "temp:hussh:connected_workspace_providers"


class _CountingRows(_Rows):
    """``_Rows`` that counts every stored write (create or replace)."""

    def __init__(self) -> None:
        super().__init__()
        self.writes = 0

    async def execute(self, sql: str, params: dict):
        statement = " ".join(sql.split())
        if not statement.startswith("SELECT"):
            self.writes += 1
        return await super().execute(sql, params)


class _ReplyModel(BaseLlm):
    """Answers once and records how many stored writes had happened by then."""

    model: str = "reply-test"
    writes_at_call: list[int] = []
    rows: object = None

    async def generate_content_async(self, llm_request, stream: bool = False):
        del llm_request, stream
        self.writes_at_call.append(self.rows.writes)
        yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text="Hello.")]))


async def _run_one_turn(monkeypatch, before_agent):
    monkeypatch.setenv("APP_SIGNING_KEY", "a" * 32)
    service = EncryptedAdkSessionService(static_chat_cipher())
    rows = _CountingRows()
    monkeypatch.setattr(service, "_execute", rows.execute)
    await service.create_session(app_name="one", user_id="owner", session_id="chat")
    created = rows.writes
    model = _ReplyModel(rows=rows, writes_at_call=[])
    agent = LlmAgent(
        name="one", model=model, instruction="Reply.", before_agent_callback=before_agent
    )
    app = App(
        name="one", root_agent=agent, resumability_config=ResumabilityConfig(is_resumable=True)
    )
    async with Runner(app=app, session_service=service) as runner:
        async for _event in runner.run_async(
            user_id="owner",
            session_id="chat",
            new_message=types.Content(role="user", parts=[types.Part(text="hi")]),
            # The pod stamps every event of a turn with its runId (native_pod_chat).
            run_config=RunConfig(custom_metadata={CLIENT_RUN_ID_KEY: "run-1"}),
        ):
            pass
    stored = await service.get_session(app_name="one", user_id="owner", session_id="chat")
    return model.writes_at_call[0] - created, stored


def _connected_apps_check(callback_context) -> None:
    callback_context.state[_TEMP_KEY] = ["gmail", "calendar"]


async def test_the_model_waits_only_on_the_user_message_save(monkeypatch) -> None:
    writes_before_model, stored = await _run_one_turn(monkeypatch, _connected_apps_check)

    assert writes_before_model == 1  # the person's message; dev made 2
    texts = [p.text for e in stored.events if e.content for p in e.content.parts if p.text]
    assert texts == ["hi", "Hello."]
    assert _TEMP_KEY not in stored.state


async def test_a_stored_state_change_before_the_model_is_still_saved_first(monkeypatch) -> None:
    def remember(callback_context) -> None:
        callback_context.state["hussh:kept"] = 1

    writes_before_model, stored = await _run_one_turn(monkeypatch, remember)

    assert writes_before_model == 2
    assert stored.state["hussh:kept"] == 1


def _with_temp(**fields) -> Event:
    """An event that also carries a ``temp:`` value, so the skip rule is consulted."""
    actions = fields.pop("actions", EventActions())
    actions.state_delta = {**actions.state_delta, _TEMP_KEY: ["gmail"]}
    return Event(author="one", actions=actions, **fields)


@pytest.mark.parametrize(
    "event",
    [
        _with_temp(actions=EventActions(state_delta={"hussh:kept": 1})),
        _with_temp(content=types.Content(role="model", parts=[types.Part(text="x")])),
        _with_temp(error_code="MODEL_ERROR"),
        _with_temp(actions=EventActions(artifact_delta={"file": 1})),
        _with_temp(actions=EventActions(end_of_agent=True)),
        _with_temp(actions=EventActions(transfer_to_agent="finance")),
        _with_temp(long_running_tool_ids={"call-1"}),
        _with_temp(custom_metadata={"k": "v"}),
        _with_temp(custom_metadata={CLIENT_RUN_ID_KEY: "run-1", "k": "v"}),
        _with_temp(turn_complete=True),
    ],
    ids=[
        "state",
        "content",
        "error",
        "artifact",
        "agent_state",
        "transfer",
        "long_running",
        "metadata",
        "run_id_plus_metadata",
        "turn_complete",
    ],
)
async def test_any_event_that_carries_something_is_saved(monkeypatch, event) -> None:
    monkeypatch.setenv("APP_SIGNING_KEY", "a" * 32)
    service = EncryptedAdkSessionService(static_chat_cipher())
    rows = _CountingRows()
    monkeypatch.setattr(service, "_execute", rows.execute)
    session = await service.create_session(app_name="one", user_id="owner", session_id="chat")
    before = rows.writes

    await service.append_event(session, event)

    assert rows.writes == before + 1


async def test_a_temp_only_event_stamped_with_the_run_id_is_not_saved(monkeypatch) -> None:
    """The pod stamps every event with its runId; that stamp alone is not worth a save."""
    monkeypatch.setenv("APP_SIGNING_KEY", "a" * 32)
    service = EncryptedAdkSessionService(static_chat_cipher())
    rows = _CountingRows()
    monkeypatch.setattr(service, "_execute", rows.execute)
    session = await service.create_session(app_name="one", user_id="owner", session_id="chat")
    before = rows.writes

    await service.append_event(session, _with_temp(custom_metadata={CLIENT_RUN_ID_KEY: "run-1"}))

    assert rows.writes == before


async def test_a_temp_only_event_is_kept_in_memory_and_sealed_by_the_next_save(
    monkeypatch,
) -> None:
    monkeypatch.setenv("APP_SIGNING_KEY", "a" * 32)
    service = EncryptedAdkSessionService(static_chat_cipher())
    rows = _CountingRows()
    monkeypatch.setattr(service, "_execute", rows.execute)
    session = await service.create_session(app_name="one", user_id="owner", session_id="chat")
    before = rows.writes

    temp_only = Event(author="one", actions=EventActions(state_delta={_TEMP_KEY: ["gmail"]}))
    await service.append_event(session, temp_only)
    assert rows.writes == before
    assert session.state[_TEMP_KEY] == ["gmail"]  # this turn still reads it

    reply = Event(author="one", content=types.Content(role="model", parts=[types.Part(text="ok")]))
    await service.append_event(session, reply)
    assert rows.writes == before + 1
    stored = await service.get_session(app_name="one", user_id="owner", session_id="chat")
    assert [e.id for e in stored.events] == [temp_only.id, reply.id]
    assert _TEMP_KEY not in stored.state


async def test_a_new_conversation_is_still_created_by_its_first_event(monkeypatch) -> None:
    """``_hushh_unsaved``: the first save is the create, whatever the event holds."""
    monkeypatch.setenv("APP_SIGNING_KEY", "a" * 32)
    service = EncryptedAdkSessionService(static_chat_cipher())
    rows = _CountingRows()
    monkeypatch.setattr(service, "_execute", rows.execute)
    session = await service.create_session(app_name="one", user_id="owner", session_id="chat")
    object.__setattr__(session, "_hushh_unsaved", True)
    before = rows.writes

    temp_only = Event(author="one", actions=EventActions(state_delta={_TEMP_KEY: ["gmail"]}))
    await service.append_event(session, temp_only)

    assert rows.writes == before + 1


async def test_a_bare_event_without_temp_state_is_still_saved(monkeypatch) -> None:
    """Only events made solely for ``temp:`` state skip the save; nothing else changes."""
    monkeypatch.setenv("APP_SIGNING_KEY", "a" * 32)
    service = EncryptedAdkSessionService(static_chat_cipher())
    rows = _CountingRows()
    monkeypatch.setattr(service, "_execute", rows.execute)
    session = await service.create_session(app_name="one", user_id="owner", session_id="chat")
    before = rows.writes

    await service.append_event(session, Event(author="one", timestamp=1.0))

    assert rows.writes == before + 1


async def test_the_turn_line_names_every_step_before_the_model() -> None:
    now = time.perf_counter()
    timing = agui_turn_timing.TurnTiming(head="one", run="run", started_at=now)
    token = agui_turn_timing._CURRENT_TURN.set(timing)
    try:
        agui_turn_timing.record_session_phase("persistence", 400)  # user message save
        timing.agent_started_at = now + 0.5
        agui_turn_timing.record_workspace_settle(300)
        agui_turn_timing.record_session_phase("persistence", 350)  # waited on by the model
        agui_turn_timing.record_session_phase("write_skipped", 0)
        timing.instruction_ms = 10
        timing.first_model_call_at = now + 1.7
        agui_turn_timing.record_session_phase("persistence", 900)  # after the call: not counted
    finally:
        agui_turn_timing._CURRENT_TURN.reset(token)

    assert timing.session_persistence_ms == 400
    assert timing.workspace_settle_ms == 300
    assert (timing.pre_model_write_ms, timing.pre_model_write_count) == (350, 1)
    assert timing.session_write_skipped_count == 1
    assert timing.request_build_ms() == 1200
    assert timing.request_build_other_ms() == 1200 - 10 - 300 - 350
