import asyncio
from types import SimpleNamespace

import pytest
from google.adk.events import Event, EventActions
from google.adk.sessions import Session
from google.adk.sessions.base_session_service import GetSessionConfig
from google.genai import types
from pydantic import ConfigDict
from pydantic_core import PydanticSerializationError

from db.db_client import DatabaseExecutionError
from db.query_telemetry import (
    begin_query_telemetry,
    query_telemetry_snapshot,
    reset_query_telemetry,
)
from hushh_mcp.one_adk.encrypted_session_service import (
    EncryptedAdkSessionService,
    EncryptedAdkSessionUnavailableError,
    session_payload_aad,
)
from tests.helpers.chat_keys import static_chat_cipher


@pytest.mark.asyncio
@pytest.mark.parametrize("has_answer", [True, False])
async def test_browser_activity_is_bound_static_encrypted_history_not_model_content(
    tmp_path, has_answer
):
    import json
    from contextlib import nullcontext
    from unittest.mock import AsyncMock

    from hushh_mcp.one_adk.agent_tree import ONE_APP_NAME
    from hushh_mcp.one_adk.browser_activity_history import record_browser_activity
    from hushh_mcp.one_adk.pod_adk_session_repository import (
        PodAdkSessionProjection,
        PodAdkSessionRepository,
    )
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

    owner_id, pod_id, incarnation = "owner-browser", "ha1_browser-test", "incarnation-test"
    task_id = "browser_" + "a" * 32
    access = AsyncMock()
    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"b" * 32, owner_id=pod_id)
    projection = PodAdkSessionProjection(owner_id=owner_id, hushh_id=pod_id, log=log)
    service = EncryptedAdkSessionService(
        static_chat_cipher(),
        repository=PodAdkSessionRepository(
            projection=projection,
            require_access=access,
        ),
    )
    session = await service.create_session(
        app_name=ONE_APP_NAME, user_id=owner_id, session_id="browser-thread"
    )
    binding = {
        "owner_id": owner_id,
        "pod_id": pod_id,
        "incarnation": incarnation,
        "task_id": task_id,
    }
    creation = Event(
        id="browser-created",
        author="one",
        invocation_id="browser-turn",
        content=types.Content(
            role="user",
            parts=[
                types.Part(
                    function_response=types.FunctionResponse(
                        name="start_browser_task",
                        id="browser-call",
                        response={"status": "accepted", "binding": binding},
                    )
                )
            ],
        ),
    )
    await service.append_event(session, creation)
    if has_answer:
        await service.append_event(
            session,
            Event(
                id="browser-answer",
                author="one",
                invocation_id="browser-turn",
                content=types.Content(
                    role="model", parts=[types.Part(text="The browser task is ready.")]
                ),
            ),
        )
    # Never attach a delayed Browser receipt to this newer unrelated answer.
    await service.append_event(
        session,
        Event(
            id="unrelated-answer",
            author="one",
            invocation_id="another-turn",
            content=types.Content(role="model", parts=[types.Part(text="Another answer.")]),
        ),
    )
    owner = SimpleNamespace(
        owner=owner_id,
        subject_id="",
        hushh_id=pod_id,
        _browser_incarnation=incarnation,
        sessions=service,
        projection=projection,
        require_access=access,
        runtime_scope=nullcontext,
    )
    receipt = {
        "v": 1,
        "kind": "browser_sign_in",
        "state": "completed",
        "task_id": task_id,
        "operation_id": "credential_operation_1",
    }
    snapshot = SimpleNamespace(binding=SimpleNamespace(**binding), activity_receipt=receipt)
    first = await record_browser_activity(owner, session.id, snapshot)
    second = await record_browser_activity(owner, session.id, snapshot)
    assert (
        first
        == second
        == {
            "conversation_id": session.id,
            "message_id": "browser-answer" if has_answer else "browser-created",
            "receipt": receipt,
        }
    )
    restored = await service.get_session(
        app_name=ONE_APP_NAME, user_id=owner_id, session_id=session.id
    )
    receipt_events = [event for event in restored.events if event.author == "browser_activity"]
    assert len(receipt_events) == 1
    assert receipt_events[0].content is None and not receipt_events[0].actions.state_delta
    assert len(json.dumps(receipt, separators=(",", ":")).encode()) <= 256
    # A delayed request observed Allow before the completion but commits later.
    # Both its response and history retain the real final result.
    delayed = SimpleNamespace(
        binding=snapshot.binding, activity_receipt={**receipt, "state": "allowed"}
    )
    assert await record_browser_activity(owner, session.id, delayed) == first
    restored = await service.get_session(
        app_name=ONE_APP_NAME, user_id=owner_id, session_id=session.id
    )
    # If the app missed a later supersession, a read of the actual sealed task
    # checkpoint restores that fact without a controller, write or new model call.
    from hushh_mcp.one_adk.browser_activity_history import browser_activity_snapshots
    from hushh_mcp.one_adk.history_descriptors import _event_text, _safe_agent_history_metadata
    from hushh_mcp.one_adk.history_projection import project_conversation_history

    terminal = SimpleNamespace(
        binding=snapshot.binding, activity_receipt={**receipt, "state": "superseded"}
    )
    read_metadata = AsyncMock(return_value={task_id: terminal})
    owner.browser_runtime = SimpleNamespace(read_activity_receipts=read_metadata)
    owner.claims = {"exp": 2_000_000_000}
    owner.authority = SimpleNamespace(environment="development")
    owner._browser_history_access = AsyncMock()
    checkpoints = await browser_activity_snapshots(owner, restored.events)
    assert checkpoints == (terminal,)
    read_metadata.assert_awaited_once()
    assert read_metadata.await_args.args[1] == [task_id]
    history = project_conversation_history(
        restored.events,
        session.id,
        100,
        browser_activity_snapshots=checkpoints,
        project_event=lambda e: (_event_text(e), _safe_agent_history_metadata(e)),
    )
    anchor = next(item for item in history["messages"] if item["id"] == first["message_id"])
    assert anchor["metadata"]["compactActivityReceipts"] == [terminal.activity_receipt]
    assert not any(
        item["metadata"] and item["metadata"].get("compactActivityReceipts")
        for item in history["messages"]
        if item["id"] == "unrelated-answer"
    )
    older_checkpoint = project_conversation_history(
        restored.events,
        session.id,
        100,
        browser_activity_snapshots=(delayed,),
        project_event=lambda e: (_event_text(e), _safe_agent_history_metadata(e)),
    )
    final_anchor = next(
        item for item in older_checkpoint["messages"] if item["id"] == first["message_id"]
    )
    assert final_anchor["metadata"]["compactActivityReceipts"] == [receipt]
    # Existing owner-key sealing, log recovery and idempotent append are used.
    rows = await log.replay()
    assert rows
    assert "browser_sign_in" not in json.dumps(rows)
    for file in tmp_path.rglob("*"):
        if file.is_file():
            assert b"browser_sign_in" not in file.read_bytes()

    original_count = len(restored.events)
    foreign = SimpleNamespace(
        binding=SimpleNamespace(**{**binding, "owner_id": "foreign-owner"}),
        activity_receipt=receipt,
    )
    with pytest.raises(ValueError, match="NOT_ADMITTED"):
        await record_browser_activity(owner, session.id, foreign)
    with pytest.raises(ValueError, match="CONVERSATION_NOT_FOUND"):
        await record_browser_activity(owner, "foreign-thread", snapshot)
    # Closed fields reject a forged URL/password payload instead of persisting it.
    malformed = SimpleNamespace(
        binding=snapshot.binding, activity_receipt={**receipt, "password": "synthetic-private"}
    )
    with pytest.raises(ValueError, match="NOT_ADMITTED"):
        await record_browser_activity(owner, session.id, malformed)
    final = await service.get_session(
        app_name=ONE_APP_NAME, user_id=owner_id, session_id=session.id
    )
    assert len(final.events) == original_count

    # On a non-turn pod HTTP request (such as POST /browser-activity), owner.runtime
    # is None and PodChatContext.runtime_scope() would raise RuntimeError if entered.
    def _unprepared_runtime_scope():
        raise RuntimeError("Pod chat runtime is unavailable.")

    owner_without_turn_runtime = SimpleNamespace(
        owner=owner_id,
        subject_id="",
        hushh_id=pod_id,
        _browser_incarnation=incarnation,
        sessions=service,
        projection=projection,
        require_access=access,
        runtime=None,
        runtime_scope=_unprepared_runtime_scope,
    )
    assert await record_browser_activity(owner_without_turn_runtime, session.id, snapshot) == first


def _decode_as(service, session, row):
    return service._decode(
        row, app_name=session.app_name, user_id=session.user_id, session_id=session.id
    )


def test_session_document_encrypts_state_and_messages(monkeypatch) -> None:
    monkeypatch.setenv("APP_SIGNING_KEY", "a" * 32)
    service = EncryptedAdkSessionService(static_chat_cipher())
    session = Session(
        id="thread-1",
        app_name="hussh_one",
        user_id="owner-1",
        state={"private": "sensitive profile value"},
        events=[],
    )
    encoded = service._encode(session)
    assert "sensitive profile value" not in encoded["ciphertext"]
    decoded = _decode_as(
        service,
        session,
        {
            "payload_ciphertext": encoded["ciphertext"],
            "payload_iv": encoded["iv"],
            "payload_tag": encoded["tag"],
            "payload_algorithm": encoded["algorithm"],
        },
    )
    assert decoded.state == session.state


def test_database_failure_never_exposes_sql_or_bound_values(monkeypatch) -> None:
    service = EncryptedAdkSessionService(static_chat_cipher())
    private_value = "owner-secret-ciphertext"

    def fail_execute(*_args, **_kwargs):
        raise DatabaseExecutionError(
            table_name="<raw_sql>",
            operation="execute_raw",
            details=f"INSERT INTO one_adk_sessions [parameters: {private_value}]",
        )

    monkeypatch.setattr(
        "hushh_mcp.one_adk.encrypted_session_service.get_db",
        lambda: type(
            "FailingDatabase",
            (),
            {"execute_raw": staticmethod(fail_execute)},
        )(),
    )

    with pytest.raises(EncryptedAdkSessionUnavailableError) as caught:
        asyncio.run(service._execute("INSERT secret", {"payload": private_value}))

    rendered = str(caught.value)
    assert rendered == "Conversation storage is temporarily unavailable."
    assert private_value not in rendered
    assert "INSERT" not in rendered


@pytest.mark.asyncio
async def test_async_session_query_uses_pool_telemetry_and_one_transient_retry(monkeypatch):
    service = EncryptedAdkSessionService(static_chat_cipher())
    calls: list[tuple[str, tuple[object, ...]]] = []

    class Connection:
        async def fetch(self, query, *values):
            calls.append((query, values))
            if len(calls) == 1:
                raise ConnectionError("synthetic connection reset")
            return [{"revision": 7}]

    class Acquire:
        async def __aenter__(self):
            return Connection()

        async def __aexit__(self, *_args):
            return False

    class Pool:
        def acquire(self):
            return Acquire()

    async def pool():
        return Pool()

    monkeypatch.setattr("hushh_mcp.one_adk.encrypted_session_service.get_pool", pool)
    token = begin_query_telemetry()
    try:
        result = await service._execute(
            "SELECT revision FROM one_adk_sessions WHERE user_id = :owner OR user_id = :owner",
            {"owner": "private-owner"},
        )
        telemetry = query_telemetry_snapshot()
    finally:
        reset_query_telemetry(token)

    assert result.data == [{"revision": 7}]
    assert calls == [
        (
            "SELECT revision FROM one_adk_sessions WHERE user_id = $1 OR user_id = $2",
            ("private-owner", "private-owner"),
        ),
        (
            "SELECT revision FROM one_adk_sessions WHERE user_id = $1 OR user_id = $2",
            ("private-owner", "private-owner"),
        ),
    ]
    assert telemetry["sql_count"] == 2
    assert telemetry["repeated_sql_count"] == 1


@pytest.mark.parametrize("placement", ["output", "state", "actions"])
def test_deferred_genai_models_roundtrip_without_mutating_live_objects(placement):
    # Per-test subclasses preserve GenAI's real serializer behavior without
    # changing global SDK classes or depending on another test's import order.
    class DeferredResponse(types.GenerateContentResponse):
        model_config = ConfigDict(defer_build=True)

    class DeferredCandidate(types.Candidate):
        model_config = ConfigDict(defer_build=True)

    candidate = DeferredCandidate.model_construct(index=3)
    response = DeferredResponse.model_construct(candidates=[candidate], model_version="fixture")
    event = Event(author="finance")
    session = Session(id="thread", app_name="one", user_id="owner", events=[event])
    if placement == "output":
        event.output = response
    elif placement == "state":
        session.state["response"] = response
    else:
        event.actions = EventActions(agent_state={"response": response})
    assert not DeferredResponse.__pydantic_complete__
    with pytest.raises(PydanticSerializationError, match="MockValSer"):
        session.model_dump_json(by_alias=True)

    service = EncryptedAdkSessionService(static_chat_cipher())
    encoded = service._encode(session)
    assert "fixture" not in encoded["ciphertext"]
    decoded = _decode_as(
        service, session, {f"payload_{key}": value for key, value in encoded.items()}
    )
    if placement == "output":
        restored = decoded.events[0].output
        assert event.output is response
    elif placement == "state":
        restored = decoded.state["response"]
        assert session.state["response"] is response
    else:
        restored = decoded.events[0].actions.agent_state["response"]
        assert event.actions.agent_state["response"] is response
    assert restored["modelVersion"] == "fixture"
    assert restored["candidates"][0]["index"] == 3
    assert response.candidates[0] is candidate


def test_session_serializer_preserves_sdk_bytes_and_event_types():
    content = types.Content(role="model", parts=[types.Part(thought_signature=b"\xff\x00\x81")])
    session = Session(
        id="thread", app_name="one", user_id="owner", events=[Event(author="one", content=content)]
    )
    service = EncryptedAdkSessionService(static_chat_cipher())
    encoded = service._encode(session)
    decoded = _decode_as(
        service, session, {f"payload_{key}": value for key, value in encoded.items()}
    )
    assert isinstance(decoded.events[0], Event)
    assert decoded.events[0].content.parts[0].thought_signature == b"\xff\x00\x81"


def test_drive_result_is_available_live_but_not_retained_in_session():
    private_value = "PRIVATE_DRIVE_SENTINEL"
    response = types.FunctionResponse(
        name="read_google_drive",
        id="drive-call-1",
        response={"source": "google_drive_mcp", "status": "ok", "result": private_value},
    )
    event = Event(
        author="one",
        content=types.Content(role="tool", parts=[types.Part(function_response=response)]),
    )
    session = Session(id="thread", app_name="one", user_id="owner", events=[event])
    service = EncryptedAdkSessionService(static_chat_cipher())
    encoded = service._encode(session)
    decoded = _decode_as(
        service, session, {f"payload_{key}": value for key, value in encoded.items()}
    )

    assert event.content.parts[0].function_response.response["result"] == private_value
    assert private_value not in decoded.model_dump_json(by_alias=True)
    restored = decoded.events[0].content.parts[0].function_response
    assert restored.name == "read_google_drive"
    assert restored.response == {
        "status": "ok",
        "private_result": "not_retained",
        "truncated": False,
    }


def test_drive_call_arguments_remain_live_but_not_retained():
    private_value = "PRIVATE_DRIVE_SEARCH_SENTINEL"
    call = types.FunctionCall(
        name="read_google_drive", id="drive-call-1", args={"query": private_value}
    )
    session = Session(
        id="thread",
        app_name="one",
        user_id="owner",
        events=[Event(author="one", content=types.Content(parts=[types.Part(function_call=call)]))],
    )
    service = EncryptedAdkSessionService(static_chat_cipher())
    encoded = service._encode(session)
    decoded = _decode_as(
        service, session, {f"payload_{key}": value for key, value in encoded.items()}
    )
    assert call.args == {"query": private_value}
    assert private_value not in decoded.model_dump_json(by_alias=True)
    restored = decoded.events[0].content.parts[0].function_call
    assert restored.name == "read_google_drive"
    assert restored.id == "drive-call-1"
    assert restored.args == {}


def test_unrelated_serialization_failure_is_not_repaired(monkeypatch):
    def unexpected_repair(_session):
        pytest.fail("Unrelated failures must not invoke deferred-model repair")

    monkeypatch.setattr(
        "hushh_mcp.one_adk.encrypted_session_service._prepare_deferred_model_serializers",
        unexpected_repair,
    )
    session = Session(id="thread", app_name="one", user_id="owner", state={"invalid": object()})
    with pytest.raises(PydanticSerializationError, match="unknown type"):
        EncryptedAdkSessionService(static_chat_cipher())._encode(session)


@pytest.mark.asyncio
async def test_overlapping_snapshots_preserve_both_committed_events(monkeypatch):
    service = EncryptedAdkSessionService(static_chat_cipher())
    row = None

    def encode(session):
        return {
            "ciphertext": session.model_dump_json(by_alias=True),
            "iv": "",
            "tag": "",
            "algorithm": "fixture",
        }

    monkeypatch.setattr(service, "_encode", encode)
    monkeypatch.setattr(
        service,
        "_decode",
        lambda stored, **_identity: Session.model_validate_json(stored["payload_ciphertext"]),
    )

    async def execute(sql, params):
        nonlocal row
        if "INSERT INTO one_adk_sessions" in sql:
            row = {
                "revision": 1,
                **{
                    f"payload_{key}": value
                    for key, value in params.items()
                    if key in {"ciphertext", "iv", "tag", "algorithm"}
                },
            }
            return SimpleNamespace(data=[{"revision": 1}])
        if "SELECT payload_ciphertext" in sql:
            return SimpleNamespace(data=[dict(row)] if row else [])
        if "UPDATE one_adk_sessions" in sql:
            if row is None or row["revision"] != params["revision"]:
                return SimpleNamespace(data=[])
            row = {
                "revision": row["revision"] + 1,
                **{
                    f"payload_{key}": value
                    for key, value in params.items()
                    if key in {"ciphertext", "iv", "tag", "algorithm"}
                },
            }
            return SimpleNamespace(data=[{"revision": row["revision"]}])
        raise AssertionError("Unexpected SQL")

    monkeypatch.setattr(service, "_execute", execute)
    await service.create_session(app_name="one", user_id="owner", session_id="thread")
    first = await service.get_session(app_name="one", user_id="owner", session_id="thread")
    second = await service.get_session(app_name="one", user_id="owner", session_id="thread")
    assert first is not None and second is not None

    await service.append_event(first, Event(author="first", timestamp=1.0))
    await service.append_event(second, Event(author="second", timestamp=2.0))

    recent = await service.get_session(
        app_name="one",
        user_id="owner",
        session_id="thread",
        config=GetSessionConfig(num_recent_events=1),
    )
    assert recent is not None
    assert [event.author for event in recent.events] == ["second"]
    await service.append_event(recent, Event(author="third", timestamp=3.0))

    since = await service.get_session(
        app_name="one",
        user_id="owner",
        session_id="thread",
        config=GetSessionConfig(after_timestamp=2.5),
    )
    assert since is not None
    assert [event.author for event in since.events] == ["third"]
    await service.append_event(since, Event(author="fourth", timestamp=4.0))

    none = await service.get_session(
        app_name="one",
        user_id="owner",
        session_id="thread",
        config=GetSessionConfig(num_recent_events=0),
    )
    assert none is not None and none.events == []
    await service.append_event(none, Event(author="fifth", timestamp=5.0))

    persisted = await service.get_session(app_name="one", user_id="owner", session_id="thread")
    assert persisted is not None
    assert [event.author for event in persisted.events] == [
        "first",
        "second",
        "third",
        "fourth",
        "fifth",
    ]
    assert "_hushh_revision" not in persisted.model_dump_json()
    assert "_hushh_partial_history" not in persisted.model_dump_json()

    receipt = Event(
        id="request_submission_source_1",
        author="one",
        custom_metadata={"kind": "information_request_submission_v1", "sourceCardId": "source_1"},
    )
    await asyncio.gather(
        *(
            service.append_event_once(
                app_name="one", user_id="owner", session_id="thread", event=receipt
            )
            for _ in range(3)
        )
    )
    after_retry = await service.get_session(app_name="one", user_id="owner", session_id="thread")
    assert after_retry is not None
    assert [event.id for event in after_retry.events].count("request_submission_source_1") == 1


async def test_explicit_repository_keeps_owner_cipher_and_never_uses_hub_database(monkeypatch):
    from unittest.mock import AsyncMock

    from hushh_mcp.services.chat_key import ChatKeyMismatchError

    class EmptyRepository:
        def __bool__(self):
            return False

    repository = EmptyRepository()
    repository.create = AsyncMock(return_value=SimpleNamespace(data=[{"revision": 1}]))
    repository.get = AsyncMock()
    monkeypatch.setattr(
        "hushh_mcp.one_adk.encrypted_session_service.get_db",
        lambda: pytest.fail("explicit runtime repository reached hub database"),
    )
    shared_outbox = AsyncMock(side_effect=AssertionError("Private session reached shared outbox"))
    monkeypatch.setattr(
        "hushh_mcp.one_adk.adk_session_repository._replace_with_reply_usage", shared_outbox
    )
    service = EncryptedAdkSessionService(
        static_chat_cipher(), repository=repository, referral_usage_app_name="one"
    )
    session = await service.create_session(
        app_name="one",
        user_id="owner",
        session_id="thread",
        state={"note": "synthetic private note"},
    )
    sealed = repository.create.call_args.kwargs
    assert sealed["user"] == "owner"
    assert "synthetic private note" not in str(sealed)
    repository.get.return_value = SimpleNamespace(
        data=[
            {
                "session_id": "thread",
                "revision": 1,
                **{
                    "payload_" + key: sealed[key]
                    for key in ("ciphertext", "iv", "tag", "algorithm")
                },
            }
        ]
    )
    restored = await service.get_session(app_name="one", user_id="owner", session_id="thread")
    assert restored.state == session.state
    foreign = EncryptedAdkSessionService(static_chat_cipher("ab" * 32), repository=repository)
    with pytest.raises(ChatKeyMismatchError):
        await foreign.get_session(app_name="one", user_id="owner", session_id="thread")

    phases = []
    monkeypatch.setattr(service, "_record_phase", lambda phase, _started: phases.append(phase))
    repository.replace = AsyncMock(return_value=SimpleNamespace(data=[{"revision": 2}]))
    await service.append_event(restored, Event(author="one", timestamp=1.0))
    assert phases == ["append", "persistence"]
    replaced = repository.replace.call_args.kwargs
    assert replaced["user"] == "owner" and replaced["session"] == "thread"
    assert "synthetic private note" not in str(replaced)

    await service.append_event(
        restored,
        Event(
            author="user",
            timestamp=3.0,
            invocation_id="private-turn",
            content=types.Content(role="user", parts=[types.Part(text="synthetic private prompt")]),
        ),
    )
    await service.append_event(
        restored,
        Event(
            author="one",
            timestamp=4.0,
            invocation_id="private-turn",
            content=types.Content(role="model", parts=[types.Part(text="synthetic private reply")]),
        ),
    )
    assert "reply_usage" not in repository.replace.call_args.kwargs
    shared_outbox.assert_not_awaited()

    phases.clear()
    repository.replace.side_effect = RuntimeError("synthetic persistence failure")
    with pytest.raises(RuntimeError, match="synthetic persistence failure"):
        await service.append_event(restored, Event(author="one", timestamp=2.0))
    assert phases == ["append", "persistence"]


@pytest.mark.asyncio
async def test_pod_repository_recovers_owner_cipher_and_rejects_stale_or_revoked_access(
    tmp_path, monkeypatch
):
    from hushh_mcp.one_adk import pod_adk_checkpoint
    from hushh_mcp.one_adk.pod_adk_session_repository import (
        PodAdkSessionProjection,
        PodAdkSessionRepository,
        PodAdkSessionUnavailable,
    )
    from hushh_mcp.services.chat_key import CHAT_CIPHERTEXT_LIKE
    from hushh_mcp.services.pod_commit_log import (
        LocalObjectStore,
        PodCommitLog,
        PodLogFenced,
        PodLogTampered,
    )

    monkeypatch.setattr(pod_adk_checkpoint, "INTERVAL", 1)

    monkeypatch.setattr(
        "hushh_mcp.one_adk.encrypted_session_service.get_db",
        lambda: pytest.fail("private conversation reached hub database"),
    )
    log = PodCommitLog(LocalObjectStore(str(tmp_path / "log")), b"k" * 32, owner_id="HA1fixture")
    admitted = True

    async def access():
        if not admitted:
            raise PermissionError("session expired")

    def repository():
        return PodAdkSessionRepository(
            projection=PodAdkSessionProjection(owner_id="owner", hushh_id="HA1fixture", log=log),
            require_access=access,
        )

    repo = repository()
    service = EncryptedAdkSessionService(static_chat_cipher(), repository=repo)
    identity = {"app_name": "hussh_one", "user_id": "owner", "session_id": "fixture-chat"}
    session = await service.create_session(**identity, state={"fixture": "synthetic private text"})
    old = await service.get_session(**identity)
    await service.append_event(
        session,
        Event(
            author="user",
            content=types.Content(role="user", parts=[types.Part(text="synthetic message")]),
        ),
    )
    # A second request gets a fresh admission callback and may share only sealed records.
    restarted_repo = repository()
    restarted = EncryptedAdkSessionService(static_chat_cipher(), repository=restarted_repo)
    restored = await restarted.get_session(**identity)
    assert restored.state["fixture"] == "synthetic private text"
    assert len(restored.events) == 1
    assert "synthetic private text" not in repr(restarted_repo._projection._entries)
    # Turn completion checkpoints even a short tail below the periodic interval.
    with monkeypatch.context() as patch:
        patch.setattr(pod_adk_checkpoint, "INTERVAL", 10000)
        await log.append("unrelated", {"synthetic": True})
        await restarted_repo._projection.snapshot(force_save=True)
        assert restarted_repo._projection._checkpoint_seq == restarted_repo._projection._cursor.seq
    # A lost optimization write cannot erase the authoritative conversation.
    with monkeypatch.context() as patch:
        from unittest.mock import AsyncMock

        patch.setattr(log._store, "put_if_generation", AsyncMock(side_effect=OSError("synthetic")))
        seq, entries = await restarted_repo._projection.snapshot(force_save=True)
        assert seq and entries and not restarted_repo._projection._loaded
    # Once checkpointed, cold recovery reads no historic record objects.
    with monkeypatch.context() as patch:

        async def no_history_read(_key):
            pytest.fail("checkpoint recovery replayed old records")

        patch.setattr(log._store, "get", no_history_read)
        cold = EncryptedAdkSessionService(static_chat_cipher(), repository=repository())
        assert len((await cold.get_session(**identity)).events) == 1
    coords = {
        "app": "hussh_one",
        "user": "owner",
        "session": "fixture-chat",
        "chat_marker": CHAT_CIPHERTEXT_LIKE,
    }
    assert not (
        await repo.replace(**coords, revision=service._revision(old), **service._encode(old))
    ).data
    with pytest.raises(PodAdkSessionUnavailable, match="owner mismatch"):
        await repo.get(**{**coords, "user": "foreign"})
    admitted = False
    with pytest.raises(PermissionError, match="expired"):
        await restarted.get_session(**identity)  # warm cache does not confer authority
    admitted = True
    await restarted.delete_session(**identity)
    assert await service.get_session(**identity) is None
    assert not (
        await repo.replace(
            **coords, revision=service._revision(restored), **service._encode(restored)
        )
    ).data
    assert (
        await EncryptedAdkSessionService(static_chat_cipher(), repository=repository()).get_session(
            **identity
        )
        is None
    )
    blob, generation = await log._store.get_with_generation(pod_adk_checkpoint.KEY)
    assert b"synthetic message" not in blob
    # A stale cache publisher cannot replace the current encrypted checkpoint.
    stale = str(int(generation) - 1 or "")  # the version before the current one
    assert await log._store.put_if_generation(pod_adk_checkpoint.KEY, blob, stale) is None
    corrupted_generation = await log._store.put_if_generation(
        pod_adk_checkpoint.KEY, blob[:-1] + bytes([blob[-1] ^ 1]), generation
    )
    with pytest.raises(PodLogTampered):
        await repository().get(**coords)
    await log._store.put_if_generation(pod_adk_checkpoint.KEY, blob, corrupted_generation)
    # Erasure can race after a valid projection read; a warm result must still
    # pass the final log fence before leaving the request-bound repository.
    snapshot = restarted_repo._projection.snapshot

    async def erased_after_snapshot():
        result = await snapshot()
        await log.fence_for_erasure(owner_id="HA1fixture", attempt_id="fixture-erasure")
        return result

    with monkeypatch.context() as patch:
        patch.setattr(restarted_repo._projection, "snapshot", erased_after_snapshot)
        with pytest.raises(PodLogFenced):
            await restarted.get_session(**identity)
    with pytest.raises(PodLogFenced):
        await restarted.get_session(**identity)


@pytest.mark.asyncio
async def test_pod_chat_recovers_across_more_than_ten_thousand_unrelated_commits():
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from hushh_mcp.one_adk.pod_adk_session_repository import PodAdkSessionProjection
    from hushh_mcp.services.pod_commit_log import PodCommitLog, _canonical, _record_sha

    objects = {}
    store = SimpleNamespace(
        get=AsyncMock(side_effect=lambda key: objects.get(key)),
        get_with_generation=AsyncMock(side_effect=lambda key: (objects.get(key), "1")),
        get_bounded_with_generation=AsyncMock(side_effect=lambda key, **_: (objects.get(key), "1")),
        put_if_generation=AsyncMock(return_value="2"),
    )
    log = PodCommitLog(store, b"k" * 32, owner_id="HA1fixture")
    previous_key = previous_sha = None
    for seq in range(1, 10002):
        kind, payload = "unrelated", {}
        if seq == 1:
            kind = "pod.adk.session.v1"
            payload = {
                "format": 1,
                "owner": "owner",
                "hushhId": "HA1fixture",
                "app": "one",
                "session": "fixture",
                "previous": 0,
                "operation": "delete",
            }
        digest = _record_sha(seq, kind, payload, previous_sha)
        key = f"records/{seq:012d}-abcdef12.bin"
        objects[key] = log._seal(
            {
                "seq": seq,
                "kind": kind,
                "payload": payload,
                "prev_key": previous_key,
                "prev_sha": previous_sha,
                "sha": digest,
            }
        )
        previous_key, previous_sha = key, digest
    objects[log.HEAD] = _canonical({"seq": seq, "key": key, "sha": digest})
    projection = PodAdkSessionProjection(owner_id="owner", hushh_id="HA1fixture", log=log)
    observed_seq, entries = await projection.snapshot()
    assert observed_seq == 10001
    assert entries == {
        ("one", "fixture"): {"revision": 1, "deleted": True, "session_id": "fixture"}
    }
    assert (
        store.get.await_count == 10001
    )  # Verification visits every link without retaining the chain.


def test_a_row_sealed_with_invocation_state_opens_without_it(monkeypatch) -> None:
    """Rows sealed before 2026-09-28 hold an answer turn's ``temp:`` record; a
    new invocation must never start with it (the same-chat consent leak)."""
    monkeypatch.setenv("APP_SIGNING_KEY", "a" * 32)
    service = EncryptedAdkSessionService(static_chat_cipher())
    session = Session(
        id="thread-1",
        app_name="hussh_one",
        user_id="owner-1",
        state={"hussh:kept": 1, "temp:hussh:consent_continuation": {"shared": "ref"}},
        events=[],
    )
    legacy = service._cipher.seal(
        session.model_dump_json(by_alias=True),
        owner_id=session.user_id,
        aad=session_payload_aad(session.app_name, session.id),
    )
    row = {
        "payload_ciphertext": legacy.ciphertext,
        "payload_iv": legacy.iv,
        "payload_tag": legacy.tag,
        "payload_algorithm": legacy.algorithm,
    }
    assert _decode_as(service, session, row).state == {"hussh:kept": 1}
    # And nothing new is sealed with it, while the live session keeps it.
    fresh = _decode_as(
        service,
        session,
        {f"payload_{key}": value for key, value in service._encode(session).items()},
    )
    assert fresh.state == {"hussh:kept": 1}
    assert "temp:hussh:consent_continuation" in session.state


class _Rows:
    """``one_adk_sessions`` for the statements the store issues, over real sealing."""

    def __init__(self) -> None:
        self.rows: dict[str, dict] = {}

    async def execute(self, sql: str, params: dict):
        statement = " ".join(sql.split())
        fields = {
            f"payload_{key}": params[key]
            for key in ("ciphertext", "iv", "tag", "algorithm")
            if key in params
        }
        if statement.startswith("INSERT"):
            self.rows[params["session"]] = {**fields, "revision": 1}
            return SimpleNamespace(data=[{"revision": 1}])
        if statement.startswith("SELECT session_id"):
            return SimpleNamespace(
                data=[{"session_id": key, **row} for key, row in self.rows.items()]
            )
        if statement.startswith("SELECT"):
            row = self.rows.get(params["session"])
            return SimpleNamespace(data=[dict(row)] if row else [])
        row = self.rows[params["session"]]
        if row["revision"] != params["revision"]:
            return SimpleNamespace(data=[])
        row.update(fields, revision=row["revision"] + 1)
        return SimpleNamespace(data=[{"revision": row["revision"]}])


def _stale_temp_records(caplog) -> list:
    return [r for r in caplog.records if "sealed_temp_state_dropped" in r.getMessage()]


@pytest.mark.asyncio
async def test_stale_temp_state_is_reported_once_per_legacy_row_and_never_for_a_live_turn(
    monkeypatch, caplog
) -> None:
    """Measured 2026-09-28: 277 INFO lines, about 14 per turn, all from every
    conversation-list poll re-reading the same legacy rows (reads never reseal)."""
    from collections import OrderedDict

    from hushh_mcp.one_adk import encrypted_session_service

    monkeypatch.setenv("APP_SIGNING_KEY", "a" * 32)
    monkeypatch.setattr(encrypted_session_service, "_REPORTED_STALE_TEMP_STATE", OrderedDict())
    service = EncryptedAdkSessionService(static_chat_cipher())
    rows = _Rows()
    monkeypatch.setattr(service, "_execute", rows.execute)
    caplog.set_level("DEBUG", logger=encrypted_session_service.__name__)

    # A normal turn: the running invocation holds ``temp:`` values in memory.
    live = await service.create_session(app_name="one", user_id="owner", session_id="live")
    await service.append_event(
        live,
        Event(
            author="one",
            timestamp=1.0,
            actions=EventActions(state_delta={"temp:hussh:turn": 1, "hussh:kept": 1}),
        ),
    )
    assert live.state["temp:hussh:turn"] == 1
    for _poll in range(3):
        await service.list_sessions(app_name="one", user_id="owner")
    assert (
        await service.get_session(app_name="one", user_id="owner", session_id="live")
    ).state == {"hussh:kept": 1}
    assert _stale_temp_records(caplog) == []

    # A legacy row sealed with an earlier turn's ``temp:`` values.
    legacy = Session(
        id="legacy",
        app_name="one",
        user_id="owner",
        state={"hussh:kept": 2, "temp:hussh:consent_continuation": {"shared": "ref"}},
        events=[],
    )
    sealed = service._cipher.seal(
        legacy.model_dump_json(by_alias=True),
        owner_id="owner",
        aad=session_payload_aad("one", "legacy"),
    )
    rows.rows["legacy"] = {
        "payload_ciphertext": sealed.ciphertext,
        "payload_iv": sealed.iv,
        "payload_tag": sealed.tag,
        "payload_algorithm": sealed.algorithm,
        "revision": 1,
    }
    for _poll in range(3):
        listed = await service.list_sessions(app_name="one", user_id="owner")
        # Behaviour is unchanged: every read drops the stale value.
        assert {s.id: s.state for s in listed.sessions}["legacy"] == {"hussh:kept": 2}

    records = _stale_temp_records(caplog)
    assert [record.levelname for record in records] == ["INFO", "DEBUG", "DEBUG"]
    assert all(record.getMessage().endswith("count=1") for record in records)


def test_reactions_never_enter_sealed_history_but_live_tool_results_remain():
    from hushh_mcp.one_adk.message_reactions import REACTION_TOOL_NAME
    from hushh_mcp.one_adk.turn_completion import newest_turn_answered

    service = EncryptedAdkSessionService(static_chat_cipher())
    call = types.Part(
        function_call=types.FunctionCall(name=REACTION_TOOL_NAME, args={"emoji": "💛"})
    )
    result = types.Part.from_function_response(
        name=REACTION_TOOL_NAME, response={"status": "shown", "emoji": "💛"}
    )
    session = Session(
        id="reaction-test",
        app_name="hussh_one",
        user_id="owner-1",
        state={"temp:message_reaction_shown": True},
        events=[
            Event(
                author="one",
                content=types.Content(role="model", parts=[types.Part(text="Your answer"), call]),
            ),
            Event(
                author="one",
                content=types.Content(role="user", parts=[result]),
                actions=EventActions(
                    state_delta={"temp:message_reaction_shown": True}, skip_summarization=True
                ),
            ),
        ],
    )
    encoded = service._encode(session)
    decoded = _decode_as(
        service,
        session,
        {
            "payload_ciphertext": encoded["ciphertext"],
            "payload_iv": encoded["iv"],
            "payload_tag": encoded["tag"],
            "payload_algorithm": encoded["algorithm"],
        },
    )
    durable = decoded.model_dump_json()
    assert REACTION_TOOL_NAME not in durable
    assert "💛" not in durable
    assert "message_reaction_shown" not in durable
    assert "Your answer" in durable
    assert newest_turn_answered(decoded.events)
    assert session.events[0].content.parts[1].function_call.name == REACTION_TOOL_NAME
    assert session.events[1].content.parts[0].function_response.response["emoji"] == "💛"


def test_calendar_opening_offer_round_trip_keeps_original_expiry_and_account():
    import time

    from hushh_mcp.agents.calendar.read_offer import (
        STATE_OPENING_OFFER,
        CalendarOpeningOffer,
        current_calendar_opening_offer,
    )

    binding = (
        "owner-1",
        "calendar",
        "account-c",
        "subject",
        "connected",
        "generation",
        "scope-tail",
    )
    offer = CalendarOpeningOffer.model_validate(
        {
            "owner_id": "owner-1",
            "conversation_id": "thread-1",
            "account_id": "account-c",
            "grant_binding": list(binding),
            "created_at_ms": int(time.time() * 1000),
            "window": {
                "calendar_id": "primary",
                "calendar_ids": ["primary"],
                "query_start": "2099-11-04T09:00:00Z",
                "query_end": "2099-11-04T17:00:00Z",
                "duration_minutes": 30,
                "time_zone": "Asia/Kolkata",
            },
            "slots": [
                {
                    "start_at": "2099-11-04T10:00:00Z",
                    "end_at": "2099-11-04T10:30:00Z",
                    "available_until": "2099-11-04T11:00:00Z",
                }
            ],
        }
    )
    service = EncryptedAdkSessionService(static_chat_cipher())
    session = Session(
        id="thread-1",
        app_name="hussh_one",
        user_id="owner-1",
        state={STATE_OPENING_OFFER: offer.model_dump(mode="json")},
        events=[],
    )
    encoded = service._encode(session)
    assert "account-c" not in encoded["ciphertext"]
    decoded = _decode_as(
        service,
        session,
        {
            "payload_ciphertext": encoded["ciphertext"],
            "payload_iv": encoded["iv"],
            "payload_tag": encoded["tag"],
            "payload_algorithm": encoded["algorithm"],
        },
    )
    assert decoded.state[STATE_OPENING_OFFER] == session.state[STATE_OPENING_OFFER]
    kwargs = {"owner_id": "owner-1", "conversation_id": "thread-1", "grant_binding": binding}
    restored = current_calendar_opening_offer(
        decoded.state[STATE_OPENING_OFFER], **kwargs, now_ms=offer.created_at_ms + 300_000
    )
    assert (
        restored
        and restored.account_id == "account-c"
        and restored.slot_at(1).start_at == "2099-11-04T10:00:00Z"
    )
    assert (
        current_calendar_opening_offer(
            decoded.state[STATE_OPENING_OFFER], **kwargs, now_ms=offer.created_at_ms + 300_001
        )
        is None
    )
    for index in range(len(binding)):
        changed = list(binding)
        changed[index] += "changed"
        assert (
            current_calendar_opening_offer(
                decoded.state[STATE_OPENING_OFFER], **{**kwargs, "grant_binding": tuple(changed)}
            )
            is None
        )


def _stm_events(count=7, width=20):
    return [
        Event(
            id=f"event-{index}-{role}",
            author=author,
            invocation_id=f"turn-{index}",
            content=types.Content(
                role=role, parts=[types.Part(text=f"{index} {role} " + "x" * width)]
            ),
        )
        for index in range(count)
        for role, author in (("user", "user"), ("model", "one"))
    ]


def test_stm_resolves_configured_azure_deployment_budget():
    from hushh_mcp.one_adk import chat_memory as stm

    canonical = stm.context_budget("gpt-5.4-mini")
    assert (canonical.context, canonical.output) == (400_000, 128_000)
    assert stm.context_budget("one-search-gpt-54-mini-eval") == canonical
    assert stm.context_budget("unregistered-azure-deployment").kind == "unknown_model_fallback"


@pytest.mark.asyncio
async def test_stm_azure_background_binds_owner_and_refuses_revoked_authority(monkeypatch):
    import json
    from contextlib import nullcontext
    from unittest.mock import AsyncMock

    from hushh_mcp.adk_bridge import delegation
    from hushh_mcp.one_adk import chat_memory as stm
    from hushh_mcp.one_adk import request_secrets
    from hushh_mcp.runtime_providers.managed_text import (
        ManagedPrimaryTextModel,
        ManagedTextAgent,
        managed_text_policy,
    )
    from hushh_mcp.services import chat_key
    from tests.services.test_azure_adk import message, model, response

    monkeypatch.setenv("ENVIRONMENT", "uat")
    monkeypatch.delenv("HUSHH_DEPLOY_ENV", raising=False)
    monkeypatch.setenv("HUSHH_UAT_MANAGED_AI_PROVIDER", "azure_openai")
    monkeypatch.delenv("HUSHH_UAT_MANAGED_TEXT_PROVIDER", raising=False)
    monkeypatch.setattr(chat_key, "retain_request_chat_key", nullcontext)
    authority = AsyncMock(return_value={"owner": "owner"})
    monkeypatch.setattr(delegation, "validate_first_party_owner_token", authority)
    monkeypatch.setattr(request_secrets, "resolve_request_secret", lambda value: value)
    session = Session(
        id="azure-stm",
        app_name="one",
        user_id="owner",
        events=_stm_events(),
        state={"hussh:user_id": "owner", "hussh:consent_token": "synthetic-owner-authority"},
    )
    snapshot = stm.summary_snapshot(session)
    adapter, client, factory, supplier = model(
        [
            response(
                message(
                    json.dumps({"summary": "Earlier owner goals.", "cutoff": snapshot["cutoff"]})
                )
            )
        ]
    )
    original = ManagedPrimaryTextModel(
        model=adapter.model,
        endpoint=adapter.endpoint,
        client_factory=factory,
        token_supplier=supplier,
        processing_scope="one_text_chat",
        policy_generation=managed_text_policy()["generation"],
        allow_fallback=False,
    )
    agent = ManagedTextAgent(name="one", mode="chat", model=original)
    service = SimpleNamespace(commit_chat_summary=AsyncMock(return_value=True))
    invocation = SimpleNamespace(
        session=session,
        state=session.state,
        agent=agent,
        session_service=service,
    )
    context = SimpleNamespace(get_invocation_context=lambda: invocation)
    try:
        assert original.require_current is None
        assert stm._schedule(context, snapshot)
        assert not client.requests  # Scheduling never waits for model or owner checks.
        await asyncio.gather(*stm._PENDING.values())
        await asyncio.sleep(0)
        service.commit_chat_summary.assert_awaited_once()
        assert len(client.requests) == 1
        assert client.requests[0]["text"]["format"]["type"] == "json_schema"
        assert client.requests[0]["store"] is False
        assert original.require_current is None  # Shared model was never mutated.

        service.commit_chat_summary.reset_mock()
        authority.return_value = None
        assert stm._schedule(context, snapshot)
        await asyncio.gather(*stm._PENDING.values())
        await asyncio.sleep(0)
        assert len(client.requests) == 1
        service.commit_chat_summary.assert_not_awaited()
        assert stm.CHECKPOINT_KEY not in session.state
    finally:
        for task in list(stm._PENDING.values()):
            task.cancel()
        if stm._PENDING:
            await asyncio.gather(*stm._PENDING.values(), return_exceptions=True)


def test_stm_counts_system_tools_and_ltm_and_never_cuts_a_tool_pair():
    from google.adk.models.llm_request import LlmRequest

    from hushh_mcp.one_adk.chat_memory import (
        ContextBudget,
        estimate_request_tokens,
        fit_recent_context,
    )

    request = LlmRequest(
        model="fixture",
        contents=[
            types.Content(role="user", parts=[types.Part(text="old " * 100)]),
            types.Content(
                role="model",
                parts=[types.Part(function_call=types.FunctionCall(name="read", args={}))],
            ),
            types.Content(
                role="user",
                parts=[
                    types.Part(
                        function_response=types.FunctionResponse(name="read", response={"ok": True})
                    )
                ],
            ),
            types.Content(role="user", parts=[types.Part(text="newest")]),
        ],
        config=types.GenerateContentConfig(
            system_instruction="LTM packet " * 10,
            tools=[
                types.Tool(
                    function_declarations=[
                        types.FunctionDeclaration(name="read", description="schema")
                    ]
                )
            ],
        ),
    )
    full = estimate_request_tokens(request)
    no_config = request.model_copy(update={"config": types.GenerateContentConfig()})
    assert full > estimate_request_tokens(no_config)
    fit_recent_context(request, ContextBudget(500, 100), summary_applied=False)
    assert [part.text for content in request.contents for part in content.parts] == ["newest"]


def test_stm_keeps_the_running_turn_whole_when_private_facts_follow_its_tool_results():
    """Trimming drops the older turn, never this turn's question or search result."""
    from types import SimpleNamespace

    from google.adk.models.llm_request import LlmRequest

    from hushh_mcp.one_adk.chat_memory import ContextBudget, fit_recent_context

    def said(role, text):
        return types.Content(role=role, parts=[types.Part(text=text)])

    old, question = said("user", "old " * 100), said("user", "my total and the rate?")
    call = types.Part(function_call=types.FunctionCall(id="s", name="google_search", args={}))
    result = types.Part(
        function_response=types.FunctionResponse(
            id="s", name="google_search", response={"result": "6.1%"}
        )
    )
    running = [
        question,
        types.Content(role="model", parts=[call]),
        types.Content(role="user", parts=[result]),
        said("user", "private facts for this answer"),
    ]
    session = SimpleNamespace(
        events=[
            SimpleNamespace(author="user", invocation_id="turn-1", content=old),
            SimpleNamespace(author="user", invocation_id="turn-2", content=question),
        ]
    )
    request = LlmRequest(model="fixture", contents=[old, said("model", "ok"), *running])
    fit_recent_context(
        request,
        # Smaller than the running turn alone, so trimming goes as far as it can.
        ContextBudget(200, 100),
        summary_applied=False,
        session=session,
        invocation_id="turn-2",
    )
    assert request.contents == running


@pytest.mark.parametrize(
    ("asked_times", "summarized"),
    # The rolling horizon trims the 30-turn chats before the checkpoint is applied.
    [(6, 1), (30, 0), (30, 26)],
)
def test_stm_keeps_the_running_turn_when_the_same_question_is_repeated(
    monkeypatch, asked_times, summarized
):
    """Older repeats leave the request; the running one keeps its question and results."""
    from google.adk.events import Event
    from google.adk.models.llm_request import LlmRequest

    from hushh_mcp.one_adk import chat_memory as stm
    from hushh_mcp.one_adk.rolling_horizon import compact_horizon_before_model

    def said(role, text):
        return types.Content(role=role, parts=[types.Part(text=text)])

    asked = "my total and the rate?"
    events, contents = [], []
    for turn in range(1, asked_times + 1):
        for author, role, text in (("user", "user", asked), ("one", "model", f"answer {turn}")):
            if (turn, author) == (asked_times, "one"):
                continue
            events.append(
                Event(
                    id=f"{author}-{turn}",
                    author=author,
                    invocation_id=f"turn-{turn}",
                    content=said(role, text),
                )
            )
            contents.append(said(role, text))
    call = types.Part(function_call=types.FunctionCall(id="s", name="google_search", args={}))
    result = types.Part(
        function_response=types.FunctionResponse(
            id="s", name="google_search", response={"result": "6.1%"}
        )
    )
    contents += [
        types.Content(role="model", parts=[call]),
        types.Content(role="user", parts=[result]),
        said("user", "private facts for this answer"),
    ]
    running = contents[-4:]
    covered = events[: summarized * 2]
    session = SimpleNamespace(
        app_name="one", user_id="owner", id="repeated", events=events, state={}
    )
    if covered:
        session.state[stm.CHECKPOINT_KEY] = {
            "version": 1,
            "cutoff": stm._event_identity(covered[-1]),
            "prefixDigest": stm.prefix_digest(covered),
            "consentDigest": stm._consent_digest(session.state, covered),
            "summary": "Asked before.",
        }
    context = SimpleNamespace(
        session=session, state=session.state, invocation_id=f"turn-{asked_times}"
    )
    # Smaller than the running turn alone, so trimming goes as far as it can.
    monkeypatch.setattr(stm, "context_budget", lambda _model: stm.ContextBudget(200, 100))
    monkeypatch.setattr(stm, "_schedule", lambda *_args: False)
    request = LlmRequest(model="fixture", contents=contents)

    compact_horizon_before_model(context, request)
    stm.chat_memory_before_model(context, request)

    if covered:
        assert "Asked before." in request.contents.pop(0).parts[0].text
    assert request.contents == running


def test_azure_usage_reconciles_input_once_without_adding_cached_or_reasoning_tokens(monkeypatch):
    from hushh_mcp.one_adk import chat_memory as stm
    from hushh_mcp.runtime_providers.azure_response_codec import _response
    from tests.services.test_azure_adk import message, response

    native = response(message("Synthetic answer."))
    native.usage.input_tokens_details = SimpleNamespace(cached_tokens=7)
    native.usage.output_tokens_details = SimpleNamespace(reasoning_tokens=3)
    adapted = _response(native, allowed_names=set())
    session = Session(id="usage", app_name="one", user_id="owner")
    session.state[stm.USAGE_KEY] = {
        "invocationId": "turn",
        "modelCallId": "same-call",
        "inputTokens": 100,
        "outputReserveTokens": 128000,
        "contextBudgetTokens": 400000,
    }
    recorded = []
    monkeypatch.setattr(stm, "_record_usage", recorded.append)
    stm.chat_memory_after_model(SimpleNamespace(session=session, state=session.state), adapted)
    assert adapted.usage_metadata.cached_content_token_count == 7
    assert adapted.usage_metadata.thoughts_token_count == 3
    assert recorded[-1]["inputTokens"] == native.usage.input_tokens == 12
    assert recorded[-1]["modelCallId"] == "same-call"
    assert recorded[-1]["tokenCountMethod"] == "provider_usage"


def test_stm_snapshot_rolls_forward_and_excludes_consent_tagged_turns():
    from hushh_mcp.one_adk import chat_memory as stm
    from hushh_mcp.one_adk.consent_redaction import consent_invocations_state_key

    session = Session(id="s", app_name="one", user_id="owner", events=_stm_events())
    session.state[consent_invocations_state_key("bundle")] = ["turn-1"]
    first = stm.summary_snapshot(session)
    assert first and all(not row["content"].startswith("1 ") for row in first["messages"])
    checkpoint = {key: first[key] for key in ("version", "cutoff", "prefixDigest", "consentDigest")}
    checkpoint["summary"] = "Kept the earlier owner context."
    session.state[stm.CHECKPOINT_KEY] = checkpoint
    session.events.extend(_stm_events(9)[14:])
    second = stm.summary_snapshot(session)
    assert second["previousSummary"] == checkpoint["summary"]
    assert second["cutoff"] != first["cutoff"]
    assert all(not row["content"].startswith("0 ") for row in second["messages"])
    # A newly tagged old turn invalidates the prior untagged summary.
    session.state[consent_invocations_state_key("bundle")] = ["turn-0", "turn-1"]
    assert stm.checkpoint_prefix(session, checkpoint) is None


@pytest.mark.asyncio
async def test_stm_summary_commit_keeps_arrivals_and_fences_stale_summary(monkeypatch):
    from hushh_mcp.one_adk import chat_memory as stm

    service = EncryptedAdkSessionService(static_chat_cipher())
    rows = _Rows()
    monkeypatch.setattr(service, "_execute", rows.execute)
    identity = {"app_name": "one", "user_id": "owner", "session_id": "stm-thread"}
    session = await service.create_session(**identity)
    for event in _stm_events():
        await service.append_event(session, event)
    snapshot = stm.summary_snapshot(session)
    checkpoint = {
        key: snapshot[key] for key in ("version", "cutoff", "prefixDigest", "consentDigest")
    }
    checkpoint["summary"] = "Synthetic summarized owner context."
    # An arrival wins the storage CAS between the summary's read and write.
    arrival = _stm_events(8)[14]
    original_replace = service._repository.replace
    raced = False

    async def replace_with_arrival(**kwargs):
        nonlocal raced
        if not raced:
            raced = True
            await service.append_event(session, arrival)
        return await original_replace(**kwargs)

    monkeypatch.setattr(service._repository, "replace", replace_with_arrival)
    assert await service.commit_chat_summary(
        **identity, expected_checkpoint=None, checkpoint=checkpoint
    )
    restored = await service.get_session(**identity)
    assert len(restored.events) == 15 and restored.events[-1].id == arrival.id
    assert restored.state[stm.CHECKPOINT_KEY] == checkpoint
    assert checkpoint["summary"] not in str(rows.rows)
    # A stale model result cannot replace a newer checkpoint.
    stale = {**checkpoint, "summary": "Stale replacement"}
    assert not await service.commit_chat_summary(
        **identity, expected_checkpoint=None, checkpoint=stale
    )
    assert (await service.get_session(**identity)).state[stm.CHECKPOINT_KEY] == checkpoint


@pytest.mark.asyncio
async def test_stm_background_failure_never_waits_or_advances_checkpoint(monkeypatch):
    from unittest.mock import AsyncMock

    from google.adk.models.llm_request import LlmRequest

    from hushh_mcp.one_adk import chat_memory as stm
    from hushh_mcp.one_adk.agui_turn_timing import _CURRENT_TURN, TurnTiming

    session = Session(id="s", app_name="one", user_id="owner", events=_stm_events(width=1000))
    service = SimpleNamespace(commit_chat_summary=AsyncMock())
    started, release = asyncio.Event(), asyncio.Event()

    async def failing(**_kwargs):
        started.set()
        await release.wait()
        raise ValueError("synthetic failed summary")

    monkeypatch.setattr(stm, "generate_summary", failing)
    monkeypatch.setattr(stm, "context_budget", lambda _: stm.ContextBudget(8000, 1000))
    context = SimpleNamespace(
        session=session,
        state=session.state,
        invocation_id="new-turn",
        get_invocation_context=lambda: SimpleNamespace(
            session=session, session_service=service, agent=SimpleNamespace(model=object())
        ),
    )
    request = LlmRequest(model="fixture", contents=[event.content for event in session.events])
    timing = TurnTiming(head="one", run="fixture", started_at=0)
    token = _CURRENT_TURN.set(timing)
    try:
        # Returns synchronously; the provider coroutine has not even started.
        stm.chat_memory_before_model(context, request)
        assert not started.is_set()
        assert stm.CHECKPOINT_KEY not in session.state
        assert len(request.contents) < len(session.events)
        assert len(session.events) == 14
        await started.wait()
        assert len(stm._PENDING) == 1
        # Same conversation cannot spawn a second competing summary.
        stm.chat_memory_before_model(context, request)
        assert len(stm._PENDING) == 1
        release.set()
        await asyncio.gather(*stm._PENDING.values())
        await asyncio.sleep(0)
        assert not stm._PENDING
        service.commit_chat_summary.assert_not_awaited()
        assert stm.CHECKPOINT_KEY not in session.state
        usage = timing.context_usage_events[-1]
        assert usage["tokenCountMethod"] == "conservative_utf8_bytes"
        response = SimpleNamespace(
            partial=False, usage_metadata=SimpleNamespace(prompt_token_count=321)
        )
        stm.chat_memory_after_model(context, response)
        actual = timing.context_usage_events[-1]
        assert actual["modelCallId"] == usage["modelCallId"]
        assert actual["inputTokens"] == 321 and actual["tokenCountMethod"] == "provider_usage"
    finally:
        release.set()
        for task in list(stm._PENDING.values()):
            task.cancel()
        if stm._PENDING:
            await asyncio.gather(*stm._PENDING.values(), return_exceptions=True)
        _CURRENT_TURN.reset(token)


@pytest.mark.asyncio
async def test_stm_owner_model_gene_and_encrypted_checkpoint_cover_only_snapshot(monkeypatch):
    import json
    from unittest.mock import AsyncMock

    from google.adk.models.base_llm import BaseLlm
    from google.adk.models.llm_response import LlmResponse

    from hushh_mcp.one_adk import chat_memory as stm

    requests = []
    gate = asyncio.Event()

    class OwnerModel(BaseLlm):
        async def generate_content_async(self, llm_request, stream=False):
            requests.append(llm_request)
            await gate.wait()
            text = llm_request.contents[-1].parts[0].text
            payload = json.loads(text)
            yield LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            text=json.dumps(
                                {
                                    "summary": "Earlier owner goals and decisions.",
                                    "cutoff": payload["cutoff"],
                                }
                            )
                        )
                    ],
                )
            )

    service = EncryptedAdkSessionService(static_chat_cipher())
    rows = _Rows()
    monkeypatch.setattr(service, "_execute", rows.execute)
    identity = {"app_name": "one", "user_id": "owner", "session_id": "gene-thread"}
    session = await service.create_session(**identity)
    for event in _stm_events():
        await service.append_event(session, event)
    snapshot = stm.summary_snapshot(session)
    job = asyncio.create_task(
        stm._summarize(service, identity, OwnerModel(model="fixture"), snapshot)
    )
    try:
        for _ in range(100):
            if requests:
                break
            await asyncio.sleep(0.01)
        assert requests, "summary must execute the supplied owner model through the real ADK gene"
        arrival = _stm_events(8)[14]
        await service.append_event(session, arrival)
        gate.set()
        await job
        restored = await service.get_session(**identity)
        checkpoint = restored.state[stm.CHECKPOINT_KEY]
        assert checkpoint["cutoff"] == snapshot["cutoff"]
        assert restored.events[-1].id == arrival.id
        request = SimpleNamespace(contents=[event.content for event in restored.events])
        assert stm._apply_checkpoint(request, restored)
        texts = [part.text for content in request.contents for part in content.parts]
        assert texts[0].endswith(checkpoint["summary"])
        assert texts[-1] == arrival.content.parts[0].text
        assert all(not text.startswith("0 ") for text in texts)
        assert all(any(text.startswith(f"{turn} ") for text in texts) for turn in range(3, 8))
        # A provider failure preserves the previous summary and its exact cutoff.
        monkeypatch.setattr(stm, "generate_summary", AsyncMock(side_effect=ValueError("failed")))
        next_snapshot = stm.summary_snapshot(restored)
        assert next_snapshot
        await stm._summarize(service, identity, OwnerModel(model="fixture"), next_snapshot)
        assert (await service.get_session(**identity)).state[stm.CHECKPOINT_KEY] == checkpoint
    finally:
        gate.set()
        if not job.done():
            job.cancel()
        await asyncio.gather(job, return_exceptions=True)


def test_stm_never_swallows_queued_or_resumed_messages_from_a_covered_invocation():
    from hushh_mcp.one_adk import chat_memory as stm

    session = SimpleNamespace(events=_stm_events(), state={})
    # A queued user input shares the previous turn's invocation. Keep that
    # whole invocation verbatim rather than splitting at the queued message.
    session.events[6].invocation_id = session.events[4].invocation_id
    snapshot = stm.summary_snapshot(session)
    assert snapshot["cutoff"] == session.events[3].id
    checkpoint = {
        key: snapshot[key] for key in ("version", "cutoff", "prefixDigest", "consentDigest")
    }
    checkpoint["summary"] = "Previously validated summary."
    assert stm.checkpoint_prefix(session, checkpoint) is not None
    # A late resumption with the covered invocation invalidates application;
    # no newer message can disappear just because its invocation matches.
    arrival = _stm_events(8)[14]
    arrival.invocation_id = session.events[0].invocation_id
    session.events.append(arrival)
    assert stm.checkpoint_prefix(session, checkpoint) is None


def test_stm_uses_documented_model_window_and_calibrates_whole_request():
    from google.adk.models.llm_request import LlmRequest

    from hushh_mcp.one_adk import chat_memory as stm

    assert stm.context_budget("gemini-4-hydrogen").context == 1048576
    # Helium's limits (Orchestrator-supplied, Vertex model card) replace the 8,192 fallback.
    helium = stm.context_budget("gemini-helium")
    assert (helium.context, helium.output, helium.kind) == (
        1048576,
        65536,
        "provider_documentation",
    )
    assert stm.context_budget("gpt-5.1").context == 400000
    assert stm.context_budget("gpt-6-luna").context == 1050000
    assert stm.context_budget("unknown-local").kind == "unknown_model_fallback"
    request = LlmRequest(
        model="gemini-4-hydrogen",
        contents=[types.Content(role="user", parts=[types.Part(text="a message")])],
    )
    state = {stm._CALIBRATION_KEY: {"model": request.model, "bytes": 10000, "tokens": 3000}}
    assert stm._calibration_ratio(request, state) == pytest.approx(0.345)
    state[stm._CALIBRATION_KEY]["model"] = "other-model"
    assert stm._calibration_ratio(request, state) == 1.0


@pytest.mark.asyncio
async def test_legacy_secondary_needs_unique_main_in_current_owner_snapshot(tmp_path, monkeypatch):
    from unittest.mock import AsyncMock, Mock

    from fastapi import HTTPException

    from api.routes.one import pod_agent_chat
    from hushh_mcp.one_adk.conversation_identity import MAIN_CHAT, main_chat_role
    from hushh_mcp.one_adk.pod_adk_session_repository import (
        PodAdkSessionProjection,
        PodAdkSessionRepository,
        PodAdkSessionUnavailable,
    )
    from hushh_mcp.services.chat_key import ChatKeyMismatchError
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
    from tests.helpers.chat_keys import OTHER_CHAT_KEY

    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"x" * 32, owner_id="HA1legacy")
    projection = PodAdkSessionProjection(owner_id="owner", hushh_id="HA1legacy", log=log)

    def client(cipher=None):
        repo = PodAdkSessionRepository(projection=projection, require_access=AsyncMock())
        return EncryptedAdkSessionService(cipher or static_chat_cipher(), repository=repo)

    service = client()
    scope = dict(app_name="hussh_one", user_id="owner")

    async def seed(name, state, app="hussh_one", cipher=None):
        row = Session(id=name, app_name=app, user_id="owner", state=state)
        await service._repository.create(
            app=app, user="owner", session=name, **client(cipher)._encode(row)
        )

    await seed("legacy", {"hussh:thread_title": "One"})
    await seed("foreign", {MAIN_CHAT: True}, "puppy")
    owner = SimpleNamespace(owner="owner", sessions=service, prepare_first_reply=lambda: None)
    assert main_chat_role(await service.get_session(**scope, session_id="legacy")) is None
    with pytest.raises(HTTPException):
        await pod_agent_chat.delete("legacy", owner)
    await seed("home", {MAIN_CHAT: True, "hussh:thread_title": "Home"})
    for i in range(12):
        await seed(f"extra-{i}", {})
    cold = client()
    cold_decode = Mock(wraps=cold._decode_timed)
    monkeypatch.setattr(cold, "_decode_timed", cold_decode)
    unresolved = await cold.get_session(**scope, session_id="legacy")
    assert main_chat_role(unresolved, "unverified-hint") is None
    assert cold_decode.call_count <= 6
    listing = await pod_agent_chat.conversations("owner", limit=20, owner=owner)
    roles = {item["id"]: item["is_main_chat"] for item in listing["conversations"]}
    assert roles["legacy"] is False and roles["home"] is True and "foreign" not in roles
    reader = client()
    decode = Mock(wraps=reader._decode_timed)
    monkeypatch.setattr(reader, "_decode_timed", decode)
    legacy = await reader.get_session(**scope, session_id="legacy")
    assert main_chat_role(legacy) is False and MAIN_CHAT not in legacy.state
    assert decode.call_count <= 2
    with pytest.raises(PodAdkSessionUnavailable):
        await reader.get_session(**{**scope, "user_id": "other"}, session_id="legacy")
    with pytest.raises(ChatKeyMismatchError):
        await client(static_chat_cipher(OTHER_CHAT_KEY)).get_session(**scope, session_id="legacy")
    renamed = await pod_agent_chat.rename("legacy", pod_agent_chat.Rename(title="Renamed"), owner)
    assert renamed["is_main_chat"] is False
    page, _, _ = await reader.scan_sessions_page(**scope, after_session_id="home")
    assert main_chat_role(next(row for row in page if row.id == "legacy")) is False
    await pod_agent_chat.delete("extra-0", owner)
    assert await reader.get_session(**scope, session_id="extra-0") is None
    await seed("broken", {MAIN_CHAT: "true"})
    assert main_chat_role(await reader.get_session(**scope, session_id="legacy")) is None
    await service.delete_session(**scope, session_id="broken")
    await seed("unreadable", {}, cipher=static_chat_cipher(OTHER_CHAT_KEY))
    assert main_chat_role(await reader.get_session(**scope, session_id="legacy")) is None
    await service.delete_session(**scope, session_id="unreadable")
    assert main_chat_role(await reader.get_session(**scope, session_id="legacy")) is False
    await seed("second", {MAIN_CHAT: True})
    assert main_chat_role(await reader.get_session(**scope, session_id="legacy")) is None
    with pytest.raises(HTTPException):
        await pod_agent_chat.delete("legacy", owner)
    assert MAIN_CHAT not in (await service.get_session(**scope, session_id="legacy")).state


@pytest.mark.asyncio
async def test_pod_chat_role_survives_restart_conflicting_turns_and_two_devices(tmp_path):
    from unittest.mock import AsyncMock

    from hushh_mcp.one_adk.pod_adk_session_repository import (
        PodAdkSessionProjection,
        PodAdkSessionRepository,
    )
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"s" * 32, owner_id="HA1roles")

    def device():
        repo = PodAdkSessionRepository(
            projection=PodAdkSessionProjection(owner_id="owner", hushh_id="HA1roles", log=log),
            require_access=AsyncMock(),
        )
        return EncryptedAdkSessionService(static_chat_cipher(), repository=repo)

    scope = dict(app_name="hussh_one", user_id="owner")
    key = "hussh:is_main_chat"

    async def claim(name):
        client = device()
        client.request_main_chat(user_id="owner", session_id=name)
        return await client.create_session(**scope, session_id=name)

    # Both devices converge onto the one winning canonical Main chat without spawning
    # an orphaned secondary chat.
    results = await asyncio.gather(claim("a"), claim("b"))
    assert [result.state[key] for result in results] == [True, True]
    assert len({result.id for result in results}) == 1
    main = results[0]
    service = device()
    side = await service.create_session(
        **scope, session_id="c", state={"hussh:thread_title": "One"}
    )
    again = await claim(side.id)
    assert again.id == "c"
    assert again.state[key] is False
    for target in (main, side):
        await service.append_event(
            target, Event(author="user", actions=EventActions(state_delta={key: target is side}))
        )
    reopened = await device().list_sessions(**scope)
    assert {row.id: row.state[key] for row in reopened.sessions} == {
        main.id: True,
        "c": False,
    }


@pytest.mark.asyncio
async def test_keyed_search_traverses_old_sessions_and_old_message_pages_without_plaintext_index(
    tmp_path,
):
    from unittest.mock import AsyncMock

    from hushh_mcp.one_adk.agent_tree import ONE_APP_NAME
    from hushh_mcp.one_adk.conversation_search import (
        ConversationSearchRequest,
        search_conversations,
    )
    from hushh_mcp.one_adk.pod_adk_session_repository import (
        PodAdkSessionProjection,
        PodAdkSessionRepository,
        PodAdkSessionUnavailable,
    )
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

    access = AsyncMock()
    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"s" * 32, owner_id="HA1search")
    repository = PodAdkSessionRepository(
        projection=PodAdkSessionProjection(owner_id="owner", hushh_id="HA1search", log=log),
        require_access=access,
    )
    service = EncryptedAdkSessionService(static_chat_cipher(), repository=repository)
    old = await service.create_session(
        app_name=ONE_APP_NAME,
        user_id="owner",
        session_id="zz-old",
        state={"hussh:thread_title": "Quiet conversation"},
    )
    for index in range(121):
        await service.append_event(
            old,
            Event(
                id=f"message-{index}",
                author="user",
                timestamp=index + 1,
                content=types.Content(
                    role="user",
                    parts=[
                        types.Part(
                            text="needle private phrase" if index == 0 else "ordinary message"
                        )
                    ],
                ),
            ),
        )
    service.request_main_chat(user_id="owner", session_id="main-before-window")
    await service.create_session(
        app_name=ONE_APP_NAME, user_id="owner", session_id="main-before-window"
    )
    for index in range(101):
        await service.create_session(
            app_name=ONE_APP_NAME, user_id="owner", session_id=f"chat-{index:03}"
        )
    recent = (await service.list_sessions(app_name=ONE_APP_NAME, user_id="owner")).sessions
    assert old.id not in {session.id for session in recent}
    assert [row.id for row in recent if row.state.get("hussh:is_main_chat")] == [
        "main-before-window"
    ]
    cursor = None
    hits = []
    visited = set()
    while True:
        page = await search_conversations(
            ConversationSearchRequest(query="needle", cursor=cursor),
            owner="owner",
            sessions=service,
            consent=AsyncMock(return_value=({}, {})),
            check_access=access,
            disconnected=AsyncMock(return_value=False),
        )
        hits.extend(page["results"])
        assert not page["incomplete"]
        cursor = page["nextCursor"]
        if cursor is None:
            break
        assert cursor not in visited
        visited.add(cursor)
    assert [(hit["conversation"]["id"], hit["messageId"]) for hit in hits] == [
        ("zz-old", "message-0")
    ]
    assert hits[0]["excerpt"] == "needle private phrase"
    with pytest.raises(PodAdkSessionUnavailable, match="owner mismatch"):
        await service.scan_sessions_page(app_name=ONE_APP_NAME, user_id="foreign")
    access.side_effect = PermissionError("revoked")
    with pytest.raises(PermissionError):
        await service.scan_sessions_page(app_name=ONE_APP_NAME, user_id="owner")
    for path in tmp_path.rglob("*"):
        if path.is_file():
            assert b"needle private phrase" not in path.read_bytes()


@pytest.mark.asyncio
async def test_puppy_completed_pairs_reopen_on_another_device_and_never_rebase(tmp_path):
    from unittest.mock import AsyncMock
    from uuid import uuid4

    from fastapi import HTTPException

    from api.routes.one import puppy_conversations as puppy
    from hushh_mcp.one_adk.pod_adk_session_repository import (
        PodAdkSessionProjection,
        PodAdkSessionRepository,
    )
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"b" * 32, owner_id="ha1_puppy")

    def device():
        access = AsyncMock()
        return SimpleNamespace(
            owner="owner",
            require_access=access,
            sessions=EncryptedAdkSessionService(
                static_chat_cipher(),
                repository=PodAdkSessionRepository(
                    projection=PodAdkSessionProjection(
                        owner_id="owner", hushh_id="ha1_puppy", log=log
                    ),
                    require_access=access,
                ),
            ),
        )

    a, b = device(), device()
    key = uuid4()
    cloud = dict(app_name="hussh_one", user_id="owner", session_id=str(key))
    await a.sessions.create_session(**cloud, state={"cloud": "private"})
    first = await puppy.SavedTurn.prepare(a, str(key), 0, "first")
    assert first.history() == []
    assert await puppy.conversations(b) == {"conversations": []}
    await first.commit("remember apricot", "OK", "qwen", "v1")
    page = await puppy.history(key, before=None, owner=b)
    assert page["conversation"]["model"] == "qwen"
    assert [m["text"] for m in page["turns"]] == ["remember apricot", "OK"]
    assert "apricot" not in str(await a.sessions._repository._snapshot("owner"))
    with pytest.raises(HTTPException) as duplicate:
        await puppy.SavedTurn.prepare(a, str(key), 1, "first")
    assert duplicate.value.status_code == 409
    stale = await puppy.SavedTurn.prepare(a, str(key), 1, "stale")
    next_turn = await puppy.SavedTurn.prepare(b, str(key), 1, "next")
    assert next_turn.history() == [
        {"role": "user", "content": "remember apricot"},
        {"role": "assistant", "content": "OK"},
    ]
    await next_turn.commit("which fruit?", "apricot", "qwen", "v1")
    with pytest.raises(HTTPException) as conflict:
        await stale.commit("wrong branch", "discard", "qwen", "v1")
    assert conflict.value.status_code == 409
    await puppy.rename(key, puppy.Rename(title="Shopping"), a)
    assert (await puppy.conversations(b))["conversations"][0]["title"] == "Shopping"
    late = await puppy.SavedTurn.prepare(a, str(key), 2, "late")
    await puppy.delete(key, b)
    with pytest.raises(HTTPException):
        await late.commit("late", "discard", "qwen", "v1")
    assert (await puppy.conversations(a))["conversations"] == []
    # Same ID, separate app namespaces. Puppy writes cannot change either cloud field.
    assert (await b.sessions.get_session(**cloud)).state == {
        "cloud": "private",
        "hussh:is_main_chat": False,
    }


async def test_pod_rename_refuses_unverified_replace_and_stale_undo(tmp_path, monkeypatch):
    from unittest.mock import AsyncMock

    from hushh_mcp.one_adk.encrypted_session_service import (
        ConversationTitleConflict,
        title_revision,
    )
    from hushh_mcp.one_adk.pod_adk_session_repository import (
        PodAdkSessionProjection,
        PodAdkSessionRepository,
        SessionRows,
    )
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"x" * 32, owner_id="pod")
    projection = PodAdkSessionProjection(owner_id="owner", hushh_id="pod", log=log)
    repository = PodAdkSessionRepository(projection=projection, require_access=AsyncMock())
    service = EncryptedAdkSessionService(static_chat_cipher(), repository=repository)
    scope = dict(app_name="hussh_one", user_id="owner", session_id="other")
    await service.create_session(**scope, state={"hussh:thread_title": "Old name"})
    with monkeypatch.context() as patch:
        # A success-shaped write response alone cannot establish a new title.
        patch.setattr(repository, "replace", AsyncMock(return_value=SessionRows([{"revision": 2}])))
        with pytest.raises(ConversationTitleConflict):
            await service.set_title(**scope, title="Unverified")
    renamed = await service.set_title(**scope, title="Current")
    revision = title_revision(renamed)
    assert revision
    replace = repository.replace
    with monkeypatch.context() as patch:

        async def race(**fields):
            patch.setattr(repository, "replace", replace)
            await service.set_title(**scope, title="Newer")
            return await replace(**fields)

        patch.setattr(repository, "replace", race)
        with pytest.raises(ConversationTitleConflict):
            await service.update_conversation_metadata(**scope, undo_title_revision=revision)
    latest = await service.get_session(**scope)
    assert latest.state["hussh:thread_title"] == "Newer"
    assert title_revision(latest) != revision


@pytest.mark.asyncio
async def test_a_resent_turn_keeps_one_user_message_across_pods(tmp_path):
    """2026-12-18 UAT: a pod restart ends the turn and the app resends it once.

    The resend carries the same request runId. The new pod must reuse the user
    message the first pod saved, not save it again, and still run the turn.
    """
    from collections.abc import AsyncGenerator
    from unittest.mock import AsyncMock

    from google.adk.agents import BaseAgent
    from google.adk.agents.run_config import RunConfig
    from google.adk.runners import Runner

    from hushh_mcp.one_adk.agent_tree import ONE_APP_NAME
    from hushh_mcp.one_adk.native_pod_chat import native_turn_run_config
    from hushh_mcp.one_adk.pod_adk_session_repository import (
        PodAdkSessionProjection,
        PodAdkSessionRepository,
    )
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

    seen: list[list[str]] = []

    class _Answer(BaseAgent):
        async def _run_async_impl(self, ctx) -> AsyncGenerator[Event, None]:
            seen.append(
                [
                    part.text or ""
                    for event in ctx.session.events
                    if event.author == "user" and event.content is not None
                    for part in event.content.parts or []
                ]
            )
            yield Event(
                author=self.name,
                invocation_id=ctx.invocation_id,
                content=types.Content(role="model", parts=[types.Part(text="Here it is.")]),
            )

    owner_id, pod_id, thread = "owner-resend", "ha1_resend-test", "resend-thread"
    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"r" * 32, owner_id=pod_id)

    def pod_service() -> EncryptedAdkSessionService:
        # Each call is a fresh pod process over the same durable commit log.
        return EncryptedAdkSessionService(
            static_chat_cipher(),
            repository=PodAdkSessionRepository(
                projection=PodAdkSessionProjection(owner_id=owner_id, hushh_id=pod_id, log=log),
                require_access=AsyncMock(),
            ),
        )

    first_pod = pod_service()
    await first_pod.create_session(app_name=ONE_APP_NAME, user_id=owner_id, session_id=thread)

    async def send(service, run_id: str, text: str, run_config: RunConfig) -> None:
        runner = Runner(app_name=ONE_APP_NAME, agent=_Answer(name="one"), session_service=service)
        async for _event in runner.run_async(
            user_id=owner_id,
            session_id=thread,
            new_message=types.Content(role="user", parts=[types.Part(text=text)]),
            state_delta={"temp:hussh:turn_marker": run_id},
            run_config=run_config,
        ):
            pass

    def run_config(run_id: str) -> RunConfig:
        return native_turn_run_config(SimpleNamespace(run_id=run_id, decision=None))

    await send(first_pod, "run-aaaaaaaa", "What is on my calendar?", run_config("run-aaaaaaaa"))
    # The first pod was preempted; the replacement pod receives the same request.
    await send(pod_service(), "run-aaaaaaaa", "What is on my calendar?", run_config("run-aaaaaaaa"))
    # A new turn with its own runId is a new message, even with the same words.
    await send(pod_service(), "run-bbbbbbbb", "What is on my calendar?", run_config("run-bbbbbbbb"))

    stored = await pod_service().get_session(
        app_name=ONE_APP_NAME, user_id=owner_id, session_id=thread
    )
    assert stored is not None
    user_texts = [
        part.text
        for event in stored.events
        if event.author == "user" and event.content is not None
        for part in event.content.parts or []
    ]
    assert user_texts == ["What is on my calendar?", "What is on my calendar?"]
    answers = [event for event in stored.events if event.author == "one"]
    assert len(answers) == 3
    # The resent turn still ran with the saved message as its prompt.
    assert seen[1] == ["What is on my calendar?"]
    # A connector decision is never matched to an earlier message.
    decision = native_turn_run_config(SimpleNamespace(run_id="run-cccccccc", decision=object()))
    assert not decision.custom_metadata


class _TurnStack:
    """The real pod chat turn path over a commit log that counts storage calls."""

    def __init__(self, tmp_path, monkeypatch, *, require_concurrent_memory_reads: bool) -> None:
        from contextlib import nullcontext
        from unittest.mock import AsyncMock

        from google.adk.agents import BaseAgent

        import hushh_mcp.one_adk.wiki_recall_tools as wiki
        from hushh_mcp.one_adk.agent_tree import ONE_APP_NAME
        from hushh_mcp.one_adk.agui_turn_timing import TurnTiming, timed_one_before_agent
        from hushh_mcp.one_adk.chat_adk_app import build_chat_adk_app
        from hushh_mcp.one_adk.pod_adk_session_repository import (
            PodAdkSessionProjection,
        )
        from hushh_mcp.one_adk.pod_chat_memory import PodChatMemory
        from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

        stack = self
        self.calls = 0
        self.calls_before_agent: list[int] = []
        self.seen: list[list[str]] = []
        self.timings: list[TurnTiming] = []
        self.after_memory = None

        class _Store(LocalObjectStore):
            """Every call stands for one storage round trip on a deployed pod."""

            async def get_with_generation(self, key):
                stack.calls += 1
                return await super().get_with_generation(key)

            async def get(self, key):
                stack.calls += 1
                return await super().get(key)

            async def put(self, key, data):
                stack.calls += 1
                return await super().put(key, data)

            async def put_if_generation(self, key, data, expected):
                stack.calls += 1
                return await super().put_if_generation(key, data, expected)

        class _Answer(BaseAgent):
            async def _run_async_impl(self, ctx):
                stack.calls_before_agent.append(stack.calls)
                stack.seen.append(
                    [
                        part.text or ""
                        for event in ctx.session.events
                        if event.content is not None
                        for part in event.content.parts or []
                    ]
                )
                if stack.streams:
                    yield Event(
                        author=self.name,
                        invocation_id=ctx.invocation_id,
                        partial=True,
                        content=types.Content(role="model", parts=[types.Part(text="Noted.")]),
                    )
                yield Event(
                    author=self.name,
                    invocation_id=ctx.invocation_id,
                    content=types.Content(role="model", parts=[types.Part(text="Noted.")]),
                )

        # The two Wiki reads each wait until both started, so reads made one
        # after another never finish.
        started: list[asyncio.Event] = []
        self.streams = False
        self.digests = 0
        self.wiki_hot, self.wiki_state = "", "v1_markdown_only"

        async def concurrent_read(value):
            if not require_concurrent_memory_reads:
                return value
            gate = started[-1] if started and len(started) % 2 else asyncio.Event()
            started.append(gate)
            if len(started) % 2 == 0:
                gate.set()
            await asyncio.wait_for(gate.wait(), 2)
            return value

        class _Memory:
            def unreviewed_count(self) -> int:
                return 0

            async def digest(self, _max_chars: int) -> str:
                stack.digests += 1
                return "digest"

        async def hot_digest(**_kwargs) -> str:
            return await concurrent_read(self.wiki_hot)

        async def migration_state(*_args) -> str:
            return await concurrent_read(self.wiki_state)

        monkeypatch.setenv("HUSSH_POD_MODE", "1")
        monkeypatch.setattr(
            "hushh_mcp.one_adk.pod_custody_mcp.custody_configurations", AsyncMock(return_value=[])
        )
        monkeypatch.setattr(wiki, "read_fenced_pod_wiki_hot_digest", hot_digest)
        monkeypatch.setattr(wiki, "read_pod_wiki_migration_state", migration_state)
        original_log = TurnTiming.log

        def keep(timing):
            self.timings.append(timing)
            return original_log(timing)

        monkeypatch.setattr(TurnTiming, "log", keep)

        self.owner_id, self.thread = "owner-turn-reads", "turn-reads-thread"
        self.log = PodCommitLog(
            _Store(str(tmp_path)),
            b"t" * 32,
            owner_id="ha1_turn-reads",
            open_lease_seconds=2.0,
            cache_immutable_records=True,
        )
        self.projection = PodAdkSessionProjection(
            owner_id=self.owner_id, hushh_id="ha1_turn-reads", log=self.log
        )

        async def require_access() -> None:
            await self.log.require_open()

        self.owner = SimpleNamespace(
            owner=self.owner_id,
            subject_id="",
            hushh_id="ha1_turn-reads",
            runtime_scope=nullcontext,
            require_access=require_access,
            _mcp_owner_admission=AsyncMock(return_value=False),
            sessions=self.service(),
        )
        memory = PodChatMemory(self.owner, _Memory())
        self.app_name = ONE_APP_NAME

        async def prepare():
            app = build_chat_adk_app(
                _Answer(name="one", before_agent_callback=timed_one_before_agent),
                app_name=ONE_APP_NAME,
            )

            async def prepare_memory(turn) -> None:
                await memory.prepare(turn, model=None, provider="vertex", model_id="fixture")
                self.memory_state = dict(turn.state)
                if self.after_memory is not None:
                    await self.after_memory()

            return app, memory, prepare_memory

        self.prepare = prepare

    def service(self) -> EncryptedAdkSessionService:
        from unittest.mock import AsyncMock

        from hushh_mcp.one_adk.pod_adk_session_repository import PodAdkSessionRepository

        return EncryptedAdkSessionService(
            static_chat_cipher(),
            repository=PodAdkSessionRepository(
                projection=self.projection, require_access=AsyncMock()
            ),
        )

    async def send(self, run_id: str, text: str) -> list[bytes]:
        from unittest.mock import AsyncMock

        from hushh_mcp.one_adk.native_pod_chat import AdmittedNativePodTurn, run_native_pod_chat
        from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission

        state = {"hussh:user_id": self.owner_id, "hussh:conversation_id": self.thread}
        turn = AdmittedNativePodTurn(self.thread, run_id, state, text)
        self.calls = 0
        return [
            frame
            async for frame in run_native_pod_chat(
                self.owner,
                turn,
                prepare=self.prepare,
                settle=AsyncMock(),
                admission=PodUpgradeAdmission(log_resolver=lambda: self.log),
                incarnation="turn-reads",
            )
        ]

    async def stored_texts(self) -> list[str]:
        stored = await self.service().get_session(
            app_name=self.app_name, user_id=self.owner_id, session_id=self.thread
        )
        assert stored is not None
        return [
            part.text or ""
            for event in stored.events
            if event.content is not None
            for part in event.content.parts or []
        ]


@pytest.mark.asyncio
async def test_a_pod_turn_streams_nothing_for_a_message_it_could_not_save(tmp_path, monkeypatch):
    """The save now runs beside the model, so the answer can be ready first."""
    stack = _TurnStack(tmp_path, monkeypatch, require_concurrent_memory_reads=False)
    assert any(b"Noted." in frame for frame in await stack.send("run-first", "First message."))

    async def refused(*_args) -> None:
        await asyncio.sleep(0.05)
        raise RuntimeError("storage down")

    monkeypatch.setattr(EncryptedAdkSessionService, "_save_event", refused)
    # Streamed pieces are never stored, so only this turn's own wait holds them back.
    stack.streams = True
    frames = await stack.send("run-second", "Second message.")

    assert not any(b"Noted." in frame for frame in frames)


@pytest.mark.asyncio
async def test_a_private_turn_reads_its_chat_once_and_saves_a_new_chat_in_one_write(
    tmp_path, monkeypatch
):
    """Dev 2026-12-18: 3 reads and 2 writes (4,175 ms) passed before the model call.

    Memory preparation, the existence check and ADK's runner each read the
    conversation, and a new chat was created by its own write before the
    message was saved. Each turn now reads it once and saves it once, and the
    memory reads run together instead of one after another.
    """
    stack = _TurnStack(tmp_path, monkeypatch, require_concurrent_memory_reads=True)

    for run_id, text in (("run-new", "First message."), ("run-warm", "Second message.")):
        frames = await stack.send(run_id, text)
        assert frames[-1].startswith(b"event: done"), frames[-1:]
        timing = stack.timings[-1]
        assert (timing.session_read_count, timing.session_persistence_count) == (1, 1)
    # The new chat had nothing to open; the warm turn opened it once.
    assert [timing.session_decrypt_count for timing in stack.timings] == [0, 1]
    # Storage round trips before the agent ran: the upgrade admission's log
    # read, one log head read for the conversation, then the three calls of one
    # conditional log append, which reuses that head. A new log has no head to
    # reuse, and its first turn also confirms the log is open.
    assert stack.calls_before_agent == [7, 5]
    assert stack.seen[-1] == ["First message.", "Noted.", "Second message."]
    assert await stack.stored_texts() == [
        "First message.",
        "Noted.",
        "Second message.",
        "Noted.",
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("existing", [True, False], ids=["warm_chat", "new_chat"])
async def test_a_reused_turn_read_never_hides_a_concurrent_write(tmp_path, monkeypatch, existing):
    """Another writer commits between the turn's one read and its first write.

    The turn's write is conditional on the revision it read, so it fails,
    rereads from storage and keeps both: the model sees the other writer's
    event and nothing is overwritten. For a new chat the other writer created
    the conversation first; the turn's message joins it.
    """
    stack = _TurnStack(tmp_path, monkeypatch, require_concurrent_memory_reads=False)
    if existing:
        assert (await stack.send("run-first", "First message."))[-1].startswith(b"event: done")

    async def other_writer() -> None:
        stack.after_memory = None
        other = stack.service()
        session = await other.get_session(
            app_name=stack.app_name, user_id=stack.owner_id, session_id=stack.thread
        )
        if session is None:
            session = await other.create_session(
                app_name=stack.app_name, user_id=stack.owner_id, session_id=stack.thread
            )
        await other.append_event(
            session,
            Event(
                author="one",
                invocation_id="other-device",
                content=types.Content(
                    role="model", parts=[types.Part(text="From another device.")]
                ),
            ),
        )

    stack.after_memory = other_writer
    frames = await stack.send("run-second", "Second message.")

    assert frames[-1].startswith(b"event: done"), frames[-1:]
    before = ["First message.", "Noted."] if existing else []
    assert stack.seen[-1] == [*before, "From another device.", "Second message."]
    assert await stack.stored_texts() == [
        *before,
        "From another device.",
        "Second message.",
        "Noted.",
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("wiki_hot", "wiki_state", "digests"),
    [("Wiki notes.", "wiki_primary", 0), ("", "wiki_primary", 1), ("Wiki notes.", "v1", 1)],
    ids=["wiki_primary", "wiki_primary_without_digest", "classic_primary"],
)
async def test_the_classic_memory_digest_is_read_only_when_the_turn_uses_it(
    tmp_path, monkeypatch, wiki_hot, wiki_state, digests
):
    """A primary Personal Wiki replaces the classic digest; it is never read to be dropped."""
    from hushh_mcp.one_adk.agent_tree import STATE_MEMORY_AVAILABLE, STATE_MEMORY_DIGEST

    stack = _TurnStack(tmp_path, monkeypatch, require_concurrent_memory_reads=True)
    stack.wiki_hot, stack.wiki_state = wiki_hot, wiki_state

    assert (await stack.send("run-digest", "Hello."))[-1].startswith(b"event: done")

    assert stack.digests == digests
    assert stack.memory_state[STATE_MEMORY_AVAILABLE] is bool(digests)
    assert stack.memory_state[STATE_MEMORY_DIGEST] == ("digest" if digests else "")


@pytest.mark.asyncio
async def test_a_new_chat_on_a_retired_id_ends_with_the_conversation_unavailable_error(
    tmp_path, monkeypatch, caplog
):
    """The id was read as absent, so the message's own write creates the chat.

    A deleted conversation keeps its id. The create is refused, nothing is
    written, and the app gets the same typed error the existence check gave.
    """
    from hushh_mcp.one_adk.encrypted_session_service import LegacyAdkSessionError
    from hushh_mcp.one_adk.native_chat_stream import _exception_frame

    stack = _TurnStack(tmp_path, monkeypatch, require_concurrent_memory_reads=False)
    other = stack.service()
    await other.create_session(
        app_name=stack.app_name, user_id=stack.owner_id, session_id=stack.thread
    )
    assert await other.delete_owned_session(
        app_name=stack.app_name, user_id=stack.owner_id, session_id=stack.thread
    )
    head = (await stack.projection.snapshot())[0]

    frames = await stack.send("run-retired", "Hello again.")

    # The typed error reaches the stream, which ends before any start frame.
    assert frames == [_exception_frame(LegacyAdkSessionError("unavailable"))]
    assert "pod_chat.stream_failed err=LegacyAdkSessionError" in caplog.text
    assert stack.seen == []
    assert (await stack.projection.snapshot())[0] == head
    assert (
        await stack.service().get_session(
            app_name=stack.app_name, user_id=stack.owner_id, session_id=stack.thread
        )
        is None
    )


@pytest.mark.asyncio
async def test_a_second_main_chat_request_continues_the_canonical_main_chat(tmp_path, monkeypatch):
    """The app asks for Main before it has seen one; another device already made it."""
    from hushh_mcp.one_adk.conversation_identity import MAIN_CHAT, main_chat_role

    stack = _TurnStack(tmp_path, monkeypatch, require_concurrent_memory_reads=False)
    other = stack.service()
    other.request_main_chat(user_id=stack.owner_id, session_id="main-elsewhere")
    existing_main = await other.create_session(
        app_name=stack.app_name, user_id=stack.owner_id, session_id="main-elsewhere"
    )
    await other.append_event(
        existing_main,
        Event(
            author="user",
            content=types.Content(role="user", parts=[types.Part(text="Earlier main turn.")]),
        ),
    )
    stack.owner.sessions.request_main_chat(user_id=stack.owner_id, session_id=stack.thread)

    frames = await stack.send("run-main", "Hello.")

    assert frames[-1].startswith(b"event: done"), frames[-1:]
    reader = stack.service()
    orphaned = await reader.get_session(
        app_name=stack.app_name, user_id=stack.owner_id, session_id=stack.thread
    )
    main = await reader.get_session(
        app_name=stack.app_name, user_id=stack.owner_id, session_id="main-elsewhere"
    )
    assert orphaned is None
    assert main is not None
    assert main_chat_role(main) is True
    assert main.state[MAIN_CHAT] is True
    user_texts = [
        part.text
        for ev in main.events
        if ev.author == "user" and ev.content and ev.content.parts
        for part in ev.content.parts
        if part.text
    ]
    assert user_texts == ["Earlier main turn.", "Hello."]
    assert stack.seen[-1] == ["Earlier main turn.", "Hello."]


@pytest.mark.asyncio
async def test_concurrent_lazy_main_create_rebases_onto_canonical_main_without_demotion(
    tmp_path, monkeypatch
):
    """If a concurrent device creates Main after turn_reads saw absence, append_event rebases."""
    from hushh_mcp.one_adk.conversation_identity import MAIN_CHAT, main_chat_role

    stack = _TurnStack(tmp_path, monkeypatch, require_concurrent_memory_reads=False)
    late_service = stack.service()
    late_service.request_main_chat(user_id=stack.owner_id, session_id="late-main")
    with late_service.turn_reads(
        app_name=stack.app_name, user_id=stack.owner_id, session_id="late-main"
    ):
        # Step 1: late device reads absence before winning device writes Main.
        assert (
            await late_service.get_session(
                app_name=stack.app_name, user_id=stack.owner_id, session_id="late-main"
            )
            is None
        )
        unsaved = await late_service.create_session(
            app_name=stack.app_name, user_id=stack.owner_id, session_id="late-main"
        )
        assert getattr(unsaved, "_hushh_unsaved", False) is True
        # Step 2: winning device commits canonical Main before late device appends.
        winner = stack.service()
        winner.request_main_chat(user_id=stack.owner_id, session_id="winner-main")
        winning_main = await winner.create_session(
            app_name=stack.app_name, user_id=stack.owner_id, session_id="winner-main"
        )
        await winner.append_event(
            winning_main,
            Event(
                author="user",
                content=types.Content(role="user", parts=[types.Part(text="First device turn.")]),
            ),
        )
        # Step 3: late device appends its owner turn; PodAdkMainChatExists rebases onto winner.
        await late_service.append_event(
            unsaved,
            Event(
                author="user",
                content=types.Content(role="user", parts=[types.Part(text="Second device turn.")]),
            ),
        )
    assert unsaved.id == "winner-main"
    reader = stack.service()
    assert (
        await reader.get_session(
            app_name=stack.app_name, user_id=stack.owner_id, session_id="late-main"
        )
        is None
    )
    canonical = await reader.get_session(
        app_name=stack.app_name, user_id=stack.owner_id, session_id="winner-main"
    )
    assert canonical is not None and main_chat_role(canonical) is True
    assert canonical.state[MAIN_CHAT] is True
    texts = [
        part.text
        for ev in canonical.events
        if ev.content and ev.content.parts
        for part in ev.content.parts
        if part.text
    ]
    assert texts == ["First device turn.", "Second device turn."]


@pytest.mark.asyncio
async def test_the_chat_count_covers_chats_beyond_the_hundred_listed(tmp_path):
    from unittest.mock import AsyncMock

    from hushh_mcp.one_adk.conversation_identity import MAIN_CHAT, chat_counts
    from hushh_mcp.one_adk.pod_adk_session_repository import (
        PodAdkSessionProjection,
        PodAdkSessionRepository,
    )
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"c" * 32, owner_id="HA1fixture")
    repository = PodAdkSessionRepository(
        projection=PodAdkSessionProjection(owner_id="owner", hushh_id="HA1fixture", log=log),
        require_access=AsyncMock(),
    )
    service = EncryptedAdkSessionService(static_chat_cipher(), repository=repository)
    scope = {"app_name": "hussh_one", "user_id": "owner"}
    # Main is the oldest, so it is outside the newest hundred.
    await service.create_session(**scope, session_id="main", state={MAIN_CHAT: True})
    for number in range(104):
        await service.create_session(**scope, session_id=f"chat-{number}")
    await service.create_session(app_name="puppy", user_id="owner", session_id="other-app")
    await service.delete_session(**scope, session_id="chat-0")

    listed = await service.list_sessions(**scope)
    assert len(listed.sessions) == 101  # The newest hundred, and Main kept with them.
    assert chat_counts(listed) == {"total_count": 104, "focused_count": 103}

    # Two legacy Main claims still resolve deterministically to one canonical Main
    # plus all remaining conversations as readable secondary/focused chats.
    claimed = next(item for item in listed.sessions if item.id == "chat-103")
    claimed.state[MAIN_CHAT] = True
    assert chat_counts(listed) == {"total_count": 104, "focused_count": 103}
