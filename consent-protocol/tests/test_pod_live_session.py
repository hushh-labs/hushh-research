"""Private Live session identity and transcription-backed memory handoff."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from google.adk.events import Event
from google.adk.sessions import Session
from google.genai import types

from api.routes.one import pod_live_session as module
from hushh_mcp.one_adk.agent_tree import ONE_APP_NAME, STATE_DATA_DOOR_GRANTS, STATE_USER_ID
from hushh_mcp.services import pod_memory_document


@pytest.fixture
def private(monkeypatch):
    monkeypatch.setenv("HUSSH_ID", "pod-owner")
    monkeypatch.setattr(module, "_resolve_log", lambda: AsyncMock())
    monkeypatch.setattr(module, "_require_enabled", lambda: None)
    monkeypatch.setattr(
        module, "_validate_consent", AsyncMock(return_value={"user_id": "firebase-owner"})
    )
    monkeypatch.setattr(pod_memory_document, "read_memory_document", AsyncMock(return_value=None))
    return module.PodLiveSession(
        "firebase-owner",
        "pod-owner",
        "voice_test",
        "synthetic-secret",
        {"email": "synthetic-email-read"},
    )


def session(events, owner="pod-owner"):
    return Session(id="voice_test", app_name=ONE_APP_NAME, user_id=owner, events=events)


def transcribed_events():
    return [
        Event(
            author="user", input_transcription=types.Transcription(text="Remember synthetic fact.")
        ),
        Event(
            author="one",
            output_transcription=types.Transcription(text="I heard the synthetic fact."),
        ),
        Event(
            author="one", partial=True, output_transcription=types.Transcription(text="unfinished")
        ),
        Event(author="one", turn_complete=True),
    ]


@pytest.mark.asyncio
async def test_final_transcripts_reach_existing_memory_once_with_pod_identity(private):
    original = session(transcribed_events())
    runner = SimpleNamespace(session_service=AsyncMock(), memory_service=AsyncMock())
    runner.session_service.get_session.return_value = original
    assert await module.persist_live_session(runner, private)
    runner.memory_service.add_session_to_memory.assert_awaited_once()
    projected = runner.memory_service.add_session_to_memory.call_args.args[0]
    assert projected.user_id == "pod-owner"
    assert [event.content.parts[0].text for event in projected.events] == [
        "Remember synthetic fact.",
        "I heard the synthetic fact.",
    ]
    assert [event.author for event in projected.events] == ["user", "model"]
    assert original.events[0].content is None
    assert len(original.events) == 4
    assert "synthetic-secret" not in repr(private)


@pytest.mark.asyncio
async def test_single_memory_owner_keeps_voice_out_of_the_pods_old_memory(private, monkeypatch):
    document = pod_memory_document.MemoryDocument(markdown="# memory.md", updated_at="")
    monkeypatch.setattr(
        pod_memory_document, "read_memory_document", AsyncMock(return_value=document)
    )
    runner = SimpleNamespace(session_service=AsyncMock(), memory_service=AsyncMock())
    assert await module.persist_live_session(runner, private)
    runner.memory_service.add_session_to_memory.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("owner", ["foreign", ""])
async def test_changed_consent_owner_prevents_memory_access(private, monkeypatch, owner):
    monkeypatch.setattr(module, "_validate_consent", AsyncMock(return_value={"user_id": owner}))
    runner = SimpleNamespace(session_service=AsyncMock(), memory_service=AsyncMock())
    assert not await module.persist_live_session(runner, private)
    runner.session_service.get_session.assert_not_called()
    runner.memory_service.add_session_to_memory.assert_not_called()


@pytest.mark.asyncio
async def test_storage_failure_is_not_reported_as_saved_or_logged_verbatim(private, caplog):
    runner = SimpleNamespace(session_service=AsyncMock(), memory_service=AsyncMock())
    runner.session_service.get_session.return_value = session(transcribed_events())
    runner.memory_service.add_session_to_memory.side_effect = RuntimeError(
        "synthetic-private-provider-detail"
    )
    assert not await module.persist_live_session(runner, private)
    assert "synthetic-private-provider-detail" not in caplog.text
    assert "RuntimeError" in caplog.text
    runner.memory_service.add_session_to_memory.assert_awaited_once()


@pytest.mark.asyncio
async def test_wrong_session_owner_never_reaches_memory(private):
    runner = SimpleNamespace(session_service=AsyncMock(), memory_service=AsyncMock())
    runner.session_service.get_session.return_value = session(transcribed_events(), owner="foreign")
    assert not await module.persist_live_session(runner, private)
    runner.memory_service.add_session_to_memory.assert_not_called()


@pytest.mark.asyncio
async def test_private_runtime_builds_separate_tool_and_memory_identity(private, monkeypatch):
    from api.routes.one import adk_live

    class StopBeforeProvider(RuntimeError):
        pass

    create = AsyncMock(side_effect=StopBeforeProvider())
    factory = Mock(
        return_value=SimpleNamespace(session_service=SimpleNamespace(create_session=create))
    )
    monkeypatch.setattr(adk_live, "build_one_live_runner", factory)
    monkeypatch.setattr(
        adk_live,
        "_receive_runtime_bootstrap",
        AsyncMock(return_value=("managed", None, "developer_api", None, None, None, None)),
    )
    with pytest.raises(StopBeforeProvider):
        await adk_live.run_one_live_session(
            AsyncMock(),
            uid=private.user_id,
            persona_tier="signed_locked",
            directive_store=object(),
            pod_session=private,
        )
    assert factory.call_args.kwargs["public_intro_only"] is False
    assert factory.call_args.kwargs["require_access"] == private.require_access
    assert create.call_args.kwargs["user_id"] == private.hushh_id
    assert create.call_args.kwargs["session_id"] == private.session_id
    assert create.call_args.kwargs["state"][STATE_USER_ID] == private.user_id
    assert create.call_args.kwargs["state"][STATE_DATA_DOOR_GRANTS] == {
        "email": "synthetic-email-read"
    }


@pytest.mark.asyncio
async def test_owner_conflict_refuses_before_bootstrap(private, monkeypatch):
    from api.routes.one import adk_live

    monkeypatch.setenv("HUSSH_ID", "foreign-pod")
    bootstrap = AsyncMock()
    monkeypatch.setattr(adk_live, "_receive_runtime_bootstrap", bootstrap)
    socket = AsyncMock()
    await adk_live.run_one_live_session(
        socket,
        uid=private.user_id,
        persona_tier="signed_locked",
        directive_store=object(),
        pod_session=private,
    )
    bootstrap.assert_not_called()
    socket.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_erasure_fence_refuses_before_bootstrap(private, monkeypatch):
    from api.routes.one import adk_live
    from hushh_mcp.services.pod_commit_log import PodLogFenced

    log = AsyncMock()
    log.require_open.side_effect = PodLogFenced("synthetic fence")
    monkeypatch.setattr(module, "_resolve_log", lambda: log)
    bootstrap = AsyncMock()
    monkeypatch.setattr(adk_live, "_receive_runtime_bootstrap", bootstrap)
    await adk_live.run_one_live_session(
        AsyncMock(),
        uid=private.user_id,
        persona_tier="signed_locked",
        directive_store=object(),
        pod_session=private,
    )
    bootstrap.assert_not_called()


def test_memory_projection_discards_audio_and_session_authority():
    original = session(
        [
            Event(
                author="user",
                content=types.Content(
                    role="user",
                    parts=[
                        types.Part(text="synthetic remembered text"),
                        types.Part(
                            inline_data=types.Blob(data=b"synthetic-audio", mime_type="audio/pcm")
                        ),
                    ],
                ),
            )
        ]
    )
    original.state["consent_token"] = "synthetic-secret"
    projected = module.memory_session(original)
    assert projected.state == {}
    assert len(projected.events[0].content.parts) == 1
    assert projected.events[0].content.parts[0].text == "synthetic remembered text"
    assert len(original.events[0].content.parts) == 2


@pytest.mark.asyncio
async def test_pod_entrypoint_revocation_stops_live_work(private, monkeypatch):
    import asyncio

    from fastapi import HTTPException

    from api.routes.one import adk_live, pod_turn, relay_auth

    monkeypatch.delenv("CONTAINER_APP_NAME", raising=False)
    monkeypatch.setenv("K_SERVICE", "synthetic-gcp-pod")
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "synthetic-owner-project")
    monkeypatch.setenv("AGENT_ONE_ADK_MODEL", "gemini-live-2.5-flash-native-audio")
    monkeypatch.setattr(pod_turn, "_require_enabled", lambda: None)
    monkeypatch.setattr(relay_auth, "one_voice_enabled", lambda: True)
    validator = AsyncMock(
        side_effect=[
            {"user_id": private.user_id},
            {"user_id": private.user_id},
            HTTPException(status_code=403, detail="revoked"),
        ]
    )
    monkeypatch.setattr(pod_turn, "_validate_consent", validator)
    monkeypatch.setattr(module, "_validate_consent", validator)
    cancelled = asyncio.Event()
    captured = {}

    async def live(socket, **kwargs):
        captured.update(kwargs)
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    monkeypatch.setattr(adk_live, "run_one_live_session", live)
    socket = AsyncMock()
    socket.headers = {
        "x-consent-token": "synthetic-secret",
        "x-hussh-voice-session": "voice_" + "a" * 32,
    }
    socket.receive_text.side_effect = lambda: None

    async def receive():
        await asyncio.Event().wait()

    socket.receive_text.side_effect = receive
    await asyncio.wait_for(pod_turn.pod_live_route(socket), 3)
    assert cancelled.is_set()
    assert captured["uid"] == private.user_id
    assert captured["pod_session"].hushh_id == private.hushh_id
    socket.accept.assert_awaited_once()
    socket.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_pod_entrypoint_denial_does_not_accept_or_read(private, monkeypatch):
    from fastapi import HTTPException

    from api.routes.one import pod_turn, relay_auth

    monkeypatch.setattr(pod_turn, "_require_enabled", lambda: None)
    monkeypatch.setattr(relay_auth, "one_voice_enabled", lambda: True)
    monkeypatch.setattr(
        pod_turn, "_validate_consent", AsyncMock(side_effect=HTTPException(status_code=403))
    )
    socket = AsyncMock()
    socket.headers = {
        "x-consent-token": "synthetic-secret",
        "x-hussh-voice-session": "voice_" + "a" * 32,
    }
    await pod_turn.pod_live_route(socket)
    socket.accept.assert_not_called()
    socket.receive_text.assert_not_called()
    socket.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_live_tool_guard_rechecks_revocation_and_sanitizes_refusal():
    from hushh_mcp.one_adk.agent_tree import _PrivateLiveAccessPlugin

    authority = AsyncMock(side_effect=[None, RuntimeError("synthetic-private-token")])
    guard = _PrivateLiveAccessPlugin(authority)
    assert await guard.before_tool_callback(tool=None, tool_args={}, tool_context=None) is None
    assert await guard.before_tool_callback(tool=None, tool_args={}, tool_context=None) == {
        "error": "private_voice_access_unavailable"
    }
    assert authority.await_count == 2


@pytest.mark.asyncio
async def test_revoked_live_guard_prevents_adk_memory_tool_execution():
    from google.adk.agents import LlmAgent
    from google.adk.apps import App
    from google.adk.models.base_llm import BaseLlm
    from google.adk.models.llm_response import LlmResponse
    from google.adk.runners import Runner
    from google.adk.sessions import InMemorySessionService
    from google.genai import types

    from hushh_mcp.one_adk.agent_tree import _PrivateLiveAccessPlugin

    retrieval = AsyncMock(return_value={"fact": "synthetic"})

    async def load_memory() -> dict:
        return await retrieval()

    responses = iter(
        [
            LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(function_call=types.FunctionCall(name="load_memory", args={}))
                    ],
                )
            ),
            LlmResponse(
                content=types.Content(role="model", parts=[types.Part(text="Access unavailable.")])
            ),
        ]
    )

    class ScriptedModel(BaseLlm):
        async def generate_content_async(self, llm_request, stream=False):
            yield next(responses)

    authority = AsyncMock(side_effect=RuntimeError("synthetic-private-token"))
    runner = Runner(
        app=App(
            name="guard_probe",
            root_agent=LlmAgent(
                name="one", model=ScriptedModel(model="synthetic"), tools=[load_memory]
            ),
            plugins=[_PrivateLiveAccessPlugin(authority)],
        ),
        session_service=InMemorySessionService(),
        auto_create_session=True,
    )
    events = [
        event
        async for event in runner.run_async(
            user_id="synthetic-owner",
            session_id="synthetic-session",
            new_message=types.Content(role="user", parts=[types.Part(text="Recall a fact.")]),
        )
    ]
    retrieval.assert_not_awaited()
    authority.assert_awaited_once()
    tool_results = [
        part.function_response.response
        for event in events
        for part in (event.content.parts if event.content else [])
        if part.function_response
    ]
    assert tool_results == [{"error": "private_voice_access_unavailable"}]


@pytest.mark.parametrize("pod,checker", [(True, None), (False, AsyncMock())])
def test_private_live_builder_refuses_missing_guard_or_shared_topology(monkeypatch, pod, checker):
    from hushh_mcp.one_adk import agent_tree

    monkeypatch.setattr(agent_tree, "pod_mode", lambda: pod)
    monkeypatch.setattr(
        agent_tree, "get_one_runner", lambda: pytest.fail("private session reached shared runner")
    )
    with pytest.raises(ValueError, match="private_live_access_required"):
        agent_tree.build_one_live_runner(
            runtime_mode="hushh_managed_vertex", require_access=checker
        )


@pytest.mark.asyncio
async def test_private_live_runner_omits_unbound_frontend_tools(monkeypatch):
    from ag_ui_adk import AGUIToolset

    from hushh_mcp.one_adk import agent_tree, turn_warmup

    monkeypatch.setattr(agent_tree, "pod_mode", lambda: True)
    monkeypatch.setattr(
        agent_tree,
        "_build_one_live_model",
        lambda: turn_warmup._WarmupLlm(model=agent_tree._SPECIALIST_MODEL),
    )
    monkeypatch.setattr(agent_tree, "_build_one_memory_service", lambda: None)
    runner = agent_tree.build_one_live_runner(
        runtime_mode="hushh_managed_vertex", require_access=AsyncMock()
    )
    try:
        assert not any(isinstance(tool, AGUIToolset) for tool in runner.app.root_agent.tools)
        assert any(
            getattr(tool, "name", "") == "google_search" for tool in runner.app.root_agent.tools
        )
    finally:
        await runner.close()


@pytest.mark.asyncio
async def test_private_voice_is_grounded_in_the_one_memory_copy(private, monkeypatch):
    from api.routes.one import adk_live
    from hushh_mcp.one_adk.agent_tree import STATE_PKM_CONTEXT

    class StopBeforeProvider(RuntimeError):
        pass

    document = pod_memory_document.MemoryDocument(markdown="- Prefers window seats", updated_at="")
    monkeypatch.setattr(
        pod_memory_document, "read_memory_document", AsyncMock(return_value=document)
    )
    create = AsyncMock(side_effect=StopBeforeProvider())
    factory = Mock(
        return_value=SimpleNamespace(session_service=SimpleNamespace(create_session=create))
    )
    monkeypatch.setattr(adk_live, "build_one_live_runner", factory)
    monkeypatch.setattr(
        adk_live,
        "_receive_runtime_bootstrap",
        AsyncMock(return_value=("managed", None, "developer_api", None, None, None, None)),
    )
    with pytest.raises(StopBeforeProvider):
        await adk_live.run_one_live_session(
            AsyncMock(),
            uid=private.user_id,
            persona_tier="signed_locked",
            directive_store=object(),
            pod_session=private,
        )
    assert factory.call_args.kwargs["single_memory"] is True
    assert create.call_args.kwargs["state"][STATE_PKM_CONTEXT] == "- Prefers window seats"
