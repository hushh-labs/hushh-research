"""Tests for encrypted per-message pod delete tombstones and noisy A2UI guards."""

from __future__ import annotations

import json
import logging
import secrets
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from google.adk.agents import LlmAgent
from google.adk.events import Event, EventActions
from google.adk.models import BaseLlm, LlmResponse
from google.adk.runners import Runner
from google.adk.sessions import Session
from google.genai import types

from api.middlewares.pod_ingress import is_app_surface
from api.routes.one import pod_agent_chat
from hushh_mcp.one_adk import native_chat_output
from hushh_mcp.one_adk.agent_tree import ONE_APP_NAME
from hushh_mcp.one_adk.chat_memory import (
    CHECKPOINT_KEY,
    chat_memory_before_model,
    checkpoint_prefix,
    summary_snapshot,
)
from hushh_mcp.one_adk.conversation_search import ConversationSearchRequest, search_conversations
from hushh_mcp.one_adk.encrypted_session_service import EncryptedAdkSessionService
from hushh_mcp.one_adk.pod_adk_session_repository import (
    PodAdkSessionProjection,
    PodAdkSessionRepository,
)
from hushh_mcp.one_adk.rolling_horizon import (
    ROLLING_DIGEST_TURN_COUNT_KEY,
    ROLLING_THREAD_DIGEST_STATE_KEY,
)
from hushh_mcp.services.pod_chat_message_delete import (
    CHAT_CARD_ANSWERED_KIND,
    CHAT_MESSAGE_DELETED_KIND,
    chat_marks_for_conversation,
    deleted_message_ids_for_conversation,
    record_answered_card,
    reset_deleted_message_projections,
    tombstone_chat_message,
)
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
from tests.helpers.chat_keys import bound_request_chat_key


@pytest.mark.asyncio
async def test_tombstone_persists_encrypted_and_survives_pod_restart(tmp_path) -> None:
    key = secrets.token_bytes(32)
    store = LocalObjectStore(str(tmp_path / "pod-store"))
    log = PodCommitLog(store, seal_key=key, owner_id="ha1_owner")
    reset_deleted_message_projections()

    receipt = await tombstone_chat_message(
        log,
        owner_id="owner_1",
        conversation_id="conv_abc",
        message_id="msg_secret_42",
    )
    assert receipt["conversation_id"] == "conv_abc"
    assert receipt["message_id"] == "msg_secret_42"
    assert receipt["deleted"] is True
    assert receipt["deleted_at"]

    # Sealed records on disk must not leak plaintext message or conversation ids.
    record_files = list((tmp_path / "pod-store" / "records").glob("*.bin"))
    assert record_files
    for blob_path in record_files:
        raw = blob_path.read_bytes()
        assert b"msg_secret_42" not in raw
        assert b"conv_abc" not in raw
        assert CHAT_MESSAGE_DELETED_KIND.encode() not in raw

    # Same-process read sees the tombstone and isolates conversations/owners.
    assert await deleted_message_ids_for_conversation(
        log, owner_id="owner_1", conversation_id="conv_abc"
    ) == {"msg_secret_42"}
    assert (
        await deleted_message_ids_for_conversation(
            log, owner_id="owner_1", conversation_id="conv_other"
        )
        == set()
    )
    assert (
        await deleted_message_ids_for_conversation(
            log, owner_id="owner_2", conversation_id="conv_abc"
        )
        == set()
    )

    # Simulate a pod restart: fresh projection cache + fresh PodCommitLog over same store.
    reset_deleted_message_projections()
    restarted_log = PodCommitLog(
        LocalObjectStore(str(tmp_path / "pod-store")), seal_key=key, owner_id="ha1_owner"
    )
    assert await deleted_message_ids_for_conversation(
        restarted_log, owner_id="owner_1", conversation_id="conv_abc"
    ) == {"msg_secret_42"}


@pytest.mark.asyncio
async def test_tombstone_rejects_invalid_identifiers(tmp_path) -> None:
    log = PodCommitLog(
        LocalObjectStore(str(tmp_path / "store")),
        seal_key=secrets.token_bytes(32),
        owner_id="ha1_owner",
    )
    for bad in ("", "   ", "../escape", "has space", "a" * 300):
        with pytest.raises(ValueError):
            await tombstone_chat_message(
                log, owner_id="owner_1", conversation_id=bad, message_id="msg_1"
            )
        with pytest.raises(ValueError):
            await tombstone_chat_message(
                log, owner_id="owner_1", conversation_id="conv_1", message_id=bad
            )


@pytest.mark.asyncio
async def test_an_answered_card_is_saved_encrypted_and_survives_a_pod_restart(tmp_path) -> None:
    key = secrets.token_bytes(32)
    path = str(tmp_path / "pod-store")
    log = PodCommitLog(LocalObjectStore(path), seal_key=key, owner_id="ha1_owner")
    reset_deleted_message_projections()

    for _ in range(2):  # The app may send the same answer twice.
        await record_answered_card(
            log, owner_id="owner_1", conversation_id="conv_abc", card_id="connector_gmail_1"
        )
    await tombstone_chat_message(
        log, owner_id="owner_1", conversation_id="conv_abc", message_id="msg_1"
    )

    records = list((tmp_path / "pod-store" / "records").glob("*.bin"))
    assert len(records) == 2
    for record in records:
        raw = record.read_bytes()
        assert b"gmail" not in raw
        assert b"conv_abc" not in raw
        assert CHAT_CARD_ANSWERED_KIND.encode() not in raw

    reset_deleted_message_projections()
    log = PodCommitLog(LocalObjectStore(path), seal_key=key, owner_id="ha1_owner")

    async def marks(owner: str, conversation: str):
        return await chat_marks_for_conversation(log, owner_id=owner, conversation_id=conversation)

    assert await marks("owner_1", "conv_abc") == ({"msg_1"}, {"connector_gmail_1"})
    assert await marks("owner_1", "conv_other") == (set(), set())
    assert await marks("owner_2", "conv_abc") == (set(), set())

    for bad in ("", "../escape", "has space", "a" * 300):
        with pytest.raises(ValueError):
            await record_answered_card(
                log, owner_id="owner_1", conversation_id="conv_1", card_id=bad
            )


@pytest.mark.asyncio
async def test_answered_card_route_seals_the_answer_and_history_returns_it(
    tmp_path, monkeypatch
) -> None:
    reset_deleted_message_projections()
    log = PodCommitLog(
        LocalObjectStore(str(tmp_path / "route-store")),
        seal_key=secrets.token_bytes(32),
        owner_id="ha1_owner",
    )
    session = SimpleNamespace(id="conv_1", events=[], state={}, last_update_time=123456.0)
    owner = SimpleNamespace(
        owner="owner_1",
        hushh_id="ha1_owner",
        log=log,
        projection=SimpleNamespace(
            snapshot=AsyncMock(return_value=(None, {(ONE_APP_NAME, "conv_1"): {"deleted": False}}))
        ),
        sessions=SimpleNamespace(get_session=AsyncMock(return_value=session)),
        require_access=AsyncMock(return_value=None),
    )
    for conversation, card, status in (("missing", "card_1", 404), ("conv_1", "bad/id", 400)):
        with pytest.raises(HTTPException) as refused:
            await pod_agent_chat.answer_card(conversation, card, owner=owner)
        assert refused.value.status_code == status

    await pod_agent_chat.answer_card("conv_1", "card_1", owner=owner)
    owner.require_access.assert_awaited()

    monkeypatch.setattr(
        "hushh_mcp.one_adk.consent_chat_admission.consent_history_access",
        AsyncMock(return_value=({}, False)),
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.browser_activity_history.browser_activity_snapshots",
        AsyncMock(return_value={}),
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_mcp_restore.pending_reviews", AsyncMock(return_value=[])
    )
    history = await pod_agent_chat.history("conv_1", limit=50, before=None, owner=owner)
    assert history["answeredCards"] == ["card_1"]

    # An owner whose access ended cannot write to the chat.
    owner.require_access = AsyncMock(side_effect=HTTPException(status_code=403))
    with pytest.raises(HTTPException):
        await pod_agent_chat.answer_card("conv_1", "card_2", owner=owner)
    assert (await chat_marks_for_conversation(log, owner_id="owner_1", conversation_id="conv_1"))[
        1
    ] == {"card_1"}


@pytest.mark.asyncio
async def test_delete_message_route_and_history_filtering(tmp_path, monkeypatch) -> None:
    reset_deleted_message_projections()
    log = PodCommitLog(
        LocalObjectStore(str(tmp_path / "route-store")),
        seal_key=secrets.token_bytes(32),
        owner_id="ha1_owner",
    )

    class _FakeProjection:
        async def snapshot(self):
            return None, {(ONE_APP_NAME, "conv_1"): {"deleted": False}}

    fake_session = SimpleNamespace(
        id="conv_1",
        events=[],
        state={},
        last_update_time=123456.0,
    )
    fake_owner = SimpleNamespace(
        owner="owner_1",
        hushh_id="ha1_owner",
        log=log,
        projection=_FakeProjection(),
        sessions=SimpleNamespace(get_session=AsyncMock(return_value=fake_session)),
        require_access=AsyncMock(return_value=None),
    )

    # Deleting from a non-existent conversation returns 404.
    with pytest.raises(HTTPException) as exc_404:
        await pod_agent_chat.delete_message("conv_missing", "msg_1", owner=fake_owner)
    assert exc_404.value.status_code == 404

    # Deleting an invalid message id returns 400.
    with pytest.raises(HTTPException) as exc_400:
        await pod_agent_chat.delete_message("conv_1", "bad/id", owner=fake_owner)
    assert exc_400.value.status_code == 400

    # Valid delete appends encrypted tombstone and returns exact contract.
    response = await pod_agent_chat.delete_message("conv_1", "msg_2", owner=fake_owner)
    assert response == {
        "conversation_id": "conv_1",
        "message_id": "msg_2",
        "deleted_message_ids": ["msg_2"],
        "deleted_invocation_ids": [],
        "deleted": True,
    }

    # History read filters out tombstoned message ids.
    monkeypatch.setattr(
        pod_agent_chat,
        "project_conversation_history",
        lambda *args, **kwargs: {
            "conversation_id": "conv_1",
            "messages": [
                {"id": "msg_1", "role": "user", "content": "Hello"},
                {"id": "msg_2", "role": "assistant", "content": "Delete me"},
                {"message_id": "msg_3", "role": "assistant", "content": "Keep me"},
            ],
        },
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.consent_chat_admission.consent_history_access",
        AsyncMock(return_value=({}, False)),
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.browser_activity_history.browser_activity_snapshots",
        AsyncMock(return_value={}),
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_mcp_restore.pending_reviews",
        AsyncMock(return_value=[]),
    )
    history = await pod_agent_chat.history("conv_1", owner=fake_owner)
    assert [m.get("id") or m.get("message_id") for m in history["messages"]] == [
        "msg_1",
        "msg_3",
    ]


def test_pod_ingress_allows_per_message_delete_path() -> None:
    assert is_app_surface("/api/one/pod/agent-chat/conversations/conv_123/messages/msg_abc-1.2")
    assert not is_app_surface("/api/one/pod/agent-chat/conversations/conv_123/messages/a/b")
    assert not is_app_surface("/api/one/pod/agent-chat/conversations/conv_123/messages/")


def test_pod_ingress_allows_the_answered_card_path() -> None:
    base = "/api/one/pod/agent-chat/conversations/conv_123/answered-cards"
    assert is_app_surface(f"{base}/0b6f6a1e-2f4c-5d1a-9a59-5f1f3c1e2d3b")
    assert not is_app_surface(f"{base}/a/b")
    assert not is_app_surface(f"{base}/")


def test_a2ui_guards_suppress_empty_advisor_silent_calendar_and_disconnected_plaid() -> None:
    # 1. Empty advisor search/list must NOT emit finance_share surface.
    for tool_name in ("search_verified_advisors", "list_verified_advisors"):
        surfaces = native_chat_output.project_post_tool_a2ui_surfaces(
            tool_name, {"status": "ok", "advisors": []}
        )
        assert surfaces == []

    # Explicit prepare_advisor_brief or share_ready=True still emits finance_share.
    brief_surfaces = native_chat_output.project_post_tool_a2ui_surfaces(
        "prepare_advisor_brief", {"status": "ok"}
    )
    assert len(brief_surfaces) == 1
    assert brief_surfaces[0]["createSurface"]["dataModel"]["surfaceKind"] == "finance_share"

    share_ready_surfaces = native_chat_output.project_post_tool_a2ui_surfaces(
        "prepare_advisor_review_brief", {"status": "ok", "share_ready": True}
    )
    assert len(share_ready_surfaces) == 1
    assert share_ready_surfaces[0]["createSurface"]["dataModel"]["surfaceKind"] == "finance_share"

    # 2. Calendar suppress_surface / silent / invalid events must emit nothing.
    for payload in (
        {"status": "ok", "suppress_surface": True, "events": [{"summary": "Standup"}]},
        {"status": "ok", "silent": True, "events": [{"summary": "Standup"}]},
        {"status": "ok", "events": ["not-a-dict", 123]},
        {"status": "ok", "events": []},
    ):
        assert native_chat_output.project_post_tool_a2ui_surfaces("calendar_events", payload) == []
    valid_cal = native_chat_output.project_post_tool_a2ui_surfaces(
        "calendar_summary", {"status": "ok", "events": [{"summary": "Design Review"}]}
    )
    assert len(valid_cal) == 1
    assert valid_cal[0]["createSurface"]["dataModel"]["surfaceKind"] == "calendar_schedule"

    # 3. Disconnected Plaid with zero institutions/accounts must emit nothing unless explicit.
    for plaid_tool in (
        "read_plaid_mirror",
        "sync_plaid_connector",
        "read_plaid_financial_posture",
    ):
        assert (
            native_chat_output.project_post_tool_a2ui_surfaces(
                plaid_tool,
                {"status": "ok", "connected": False, "institution_count": 0, "account_count": 0},
            )
            == []
        )
        assert (
            native_chat_output.project_durable_post_tool_a2ui_surfaces(
                plaid_tool,
                {"status": "ok", "connected": False, "institution_count": 0, "account_count": 0},
            )
            == []
        )
        explicit = native_chat_output.project_post_tool_a2ui_surfaces(
            plaid_tool,
            {
                "status": "ok",
                "connected": False,
                "institution_count": 0,
                "account_count": 0,
                "explicit_connect_prompt": True,
            },
        )
        assert len(explicit) == 1
        assert explicit[0]["createSurface"]["dataModel"]["surfaceKind"] == "plaid_cashflow"


def test_a2ui_value_error_is_logged_without_crashing(caplog, monkeypatch) -> None:
    def _boom(*args, **kwargs):
        raise ValueError("malformed payload")

    monkeypatch.setattr(native_chat_output, "build_calendar_schedule_surface", _boom)
    monkeypatch.setattr(native_chat_output, "_sanitize_directive_value", _boom)

    with caplog.at_level(logging.WARNING, logger=native_chat_output.__name__):
        assert (
            native_chat_output.project_post_tool_a2ui_surfaces(
                "calendar_events", {"status": "ok", "events": [{"summary": "Broken"}]}
            )
            == []
        )
        assert (
            native_chat_output._structured_review_response(
                "propose_drive_share", {"status": "proposal_ready"}
            )
            is None
        )

    warnings = [
        record.getMessage()
        for record in caplog.records
        if "one_adk.a2ui_projection_value_error" in record.getMessage()
    ]
    assert len(warnings) == 2
    assert any("tool=calendar_events" in msg for msg in warnings)
    assert any("tool=propose_drive_share" in msg for msg in warnings)


# ── Deleting a message removes the whole exchange from the saved conversation ──

SECRET = "zanzibar"


def _said(turn: str, author: str, *parts: types.Part, **fields) -> Event:
    return Event(
        id=f"{turn}-{author}{fields.pop('suffix', '')}",
        invocation_id=turn,
        author=author,
        content=types.Content(role="user" if author == "user" else "model", parts=list(parts)),
        timestamp=time.time(),
        **fields,
    )


def _exchange(turn: str, asked: str, answered: str) -> list[Event]:
    return [
        _said(turn, "user", types.Part(text=asked), custom_metadata={"runId": f"run-{turn}"}),
        _said(turn, "one", types.Part(text=answered)),
    ]


def _secret_exchange() -> list[Event]:
    call = types.FunctionCall(id="call-1", name="search_mail", args={"query": SECRET})
    reply = types.FunctionResponse(id="call-1", name="search_mail", response={"mail": SECRET})
    asked, answered = _exchange("t2", f"Plan my {SECRET} trip", f"Booked {SECRET}")
    return [
        asked,
        _said("t2", "one", types.Part(function_call=call), suffix="-call"),
        _said(
            "t2",
            "one",
            types.Part(function_response=reply),
            suffix="-reply",
            actions=EventActions(state_delta={"hussh:mail_read_offer": {"about": SECRET}}),
        ),
        answered,
    ]


def _conversation() -> Session:
    events = [
        *_exchange("t1", "Say hello", "Hello"),
        *_secret_exchange(),
        *(e for n in range(3, 9) for e in _exchange(f"t{n}", f"Question {n}", f"Answer {n}")),
    ]
    return Session(
        app_name=ONE_APP_NAME,
        user_id="owner",
        id="conv_1",
        events=events,
        state={
            "hussh:is_main_chat": False,
            "hussh:thread_summary_title": "Greeting",
            "hussh:mail_read_offer": {"about": SECRET},
            "hussh:consent_invocations:bundle": ["t1", "t2"],
        },
        last_update_time=time.time(),
    )


@pytest.fixture
async def saved(tmp_path, monkeypatch):
    """One owner with a real encrypted conversation in a real commit log."""
    reset_deleted_message_projections()
    log = PodCommitLog(LocalObjectStore(str(tmp_path / "log")), b"k" * 32, owner_id="pod")
    projection = PodAdkSessionProjection(owner_id="owner", hushh_id="pod", log=log)
    access = AsyncMock(return_value=None)
    sessions = EncryptedAdkSessionService(
        repository=PodAdkSessionRepository(projection=projection, require_access=access)
    )
    for target, value in (
        ("consent_chat_admission.consent_history_access", ({}, {})),
        ("browser_activity_history.browser_activity_snapshots", ()),
        ("pod_mcp_restore.pending_reviews", []),
    ):
        monkeypatch.setattr(f"hushh_mcp.one_adk.{target}", AsyncMock(return_value=value))
    with bound_request_chat_key("owner"):
        assert await sessions.commit_complete_snapshot(_conversation(), create=True)
        yield SimpleNamespace(
            owner="owner",
            hushh_id="pod",
            log=log,
            projection=projection,
            sessions=sessions,
            require_access=access,
        )


async def _stored(owner) -> Session:
    return await owner.sessions.get_session(
        app_name=ONE_APP_NAME, user_id="owner", session_id="conv_1"
    )


async def _shown(owner) -> list[str]:
    history = await pod_agent_chat.history("conv_1", limit=50, before=None, owner=owner)
    return [row["id"] for row in history["messages"]]


async def _delete(owner, message_id: str) -> dict:
    return await pod_agent_chat.delete_message("conv_1", message_id, owner=owner)


class _CapturingModel(BaseLlm):
    model: str = "gemini-4-hydrogen"
    seen: list = []

    async def generate_content_async(self, llm_request, stream=False):
        self.seen.append([c.model_copy(deep=True) for c in llm_request.contents])
        yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text="Done")]))


async def _next_request(owner) -> list[types.Content]:
    """What the model really receives on the next turn, through the ADK runner."""
    model = _CapturingModel(seen=[])
    agent = LlmAgent(name="one", model=model, before_model_callback=chat_memory_before_model)
    runner = Runner(app_name=ONE_APP_NAME, agent=agent, session_service=owner.sessions)
    asked = types.Content(role="user", parts=[types.Part(text="What next?")])
    async for _ in runner.run_async(user_id="owner", session_id="conv_1", new_message=asked):
        pass
    return model.seen[0]


def _everything(contents) -> str:
    return json.dumps([c.model_dump(mode="json", exclude_none=True) for c in contents])


@pytest.mark.parametrize("either_side", ["t2-user", "t2-one", "run-t2"])
async def test_deleting_either_side_removes_the_whole_exchange_everywhere(saved, either_side):
    before = _everything(await _next_request(saved))
    assert SECRET in before  # Control: the model does receive it until it is deleted.

    receipt = await _delete(saved, either_side)
    assert receipt["deleted"] is True
    assert receipt["deleted_invocation_ids"] == ["t2"]
    assert {"t2-user", "t2-one"} <= set(receipt["deleted_message_ids"])

    stored = await _stored(saved)
    assert SECRET not in stored.model_dump_json()
    assert "t1" in stored.state["hussh:consent_invocations:bundle"]  # Guards stay.
    assert stored.state["hussh:thread_summary_title"] == "Greeting"
    shown = await _shown(saved)
    assert not any(row.startswith("t2") for row in shown)
    assert {"t1-user", "t1-one", "t3-user", "t8-one"} <= set(shown)

    contents = await _next_request(saved)
    assert SECRET not in _everything(contents)
    roles = [content.role for content in contents]
    assert roles[0] == "user"
    assert all(first != second for first, second in zip(roles, roles[1:], strict=False))


async def test_a_summary_and_digest_that_covered_the_exchange_are_rebuilt(saved):
    session = await _stored(saved)
    snapshot = summary_snapshot(session)
    keep = ("version", "cutoff", "prefixDigest", "consentDigest")
    session.state[CHECKPOINT_KEY] = {k: snapshot[k] for k in keep} | {
        "summary": f"Went to {SECRET}"
    }
    session.state[ROLLING_THREAD_DIGEST_STATE_KEY] = f"Older: {SECRET}"
    session.state[ROLLING_DIGEST_TURN_COUNT_KEY] = 3
    assert await saved.sessions.commit_complete_snapshot(session, create=False)
    stale = (await _stored(saved)).state[CHECKPOINT_KEY]
    assert checkpoint_prefix(await _stored(saved), stale)  # Control: valid before the delete.

    await _delete(saved, "t2-one")

    stored = await _stored(saved)
    assert CHECKPOINT_KEY not in stored.state
    assert ROLLING_THREAD_DIGEST_STATE_KEY not in stored.state
    assert checkpoint_prefix(stored, stale) is None
    rebuilt = summary_snapshot(stored)
    assert rebuilt["previousSummary"] == ""
    assert SECRET not in json.dumps(rebuilt["messages"])
    # A summary that was still being written cannot land afterwards.
    identity = {"app_name": ONE_APP_NAME, "user_id": "owner", "session_id": "conv_1"}
    assert not await saved.sessions.commit_chat_summary(
        **identity, expected_checkpoint=None, checkpoint=stale
    )


async def test_deleting_a_newer_exchange_keeps_a_summary_that_never_covered_it(saved):
    session = await _stored(saved)
    snapshot = summary_snapshot(session)
    keep = ("version", "cutoff", "prefixDigest", "consentDigest")
    session.state[CHECKPOINT_KEY] = {k: snapshot[k] for k in keep} | {"summary": "Older chat"}
    assert await saved.sessions.commit_complete_snapshot(session, create=False)
    await _delete(saved, "t8-user")
    stored = await _stored(saved)
    assert checkpoint_prefix(stored, stored.state[CHECKPOINT_KEY])


async def _find(owner, query: str) -> list[dict]:
    async def readable(session):
        return (
            await pod_agent_chat._without_deleted_messages(
                owner, session.id, session, settled=False
            )
        )[:2]

    found = await search_conversations(
        ConversationSearchRequest(query=query),
        owner="owner",
        sessions=owner.sessions,
        consent=AsyncMock(return_value=({}, {})),
        check_access=AsyncMock(),
        disconnected=AsyncMock(return_value=False),
        without_deleted=readable,
    )
    return found["results"]


async def test_search_no_longer_finds_the_exchange_or_counts_it(saved):
    assert len(await _find(saved, SECRET)) == 2
    count = (await _find(saved, "Hello"))[0]["conversation"]["message_count"]
    await _delete(saved, "t2-user")
    assert await _find(saved, SECRET) == []
    assert (await _find(saved, "Hello"))[0]["conversation"]["message_count"] == count - 4


async def test_a_reply_saving_at_the_same_time_cannot_bring_the_exchange_back(saved):
    running = await _stored(saved)  # A turn read the chat before the delete.
    await _delete(saved, "t2-user")
    await saved.sessions.append_event(running, _exchange("t9", "Late question", "Late")[0])
    stored = await _stored(saved)
    assert SECRET not in stored.model_dump_json()
    assert stored.events[-1].id == "t9-user"


@pytest.mark.parametrize("restarted", [False, True])
async def test_a_delete_while_one_replies_is_finished_before_the_next_turn(
    saved, monkeypatch, restarted
):
    monkeypatch.setattr(pod_agent_chat, "_turn_running", lambda *_: True)
    assert (await _delete(saved, "t2-one"))["deleted"] is True
    assert SECRET in (await _stored(saved)).model_dump_json()

    if restarted:
        reset_deleted_message_projections()
    monkeypatch.setattr(pod_agent_chat, "_turn_running", lambda *_: False)
    monkeypatch.setattr(pod_agent_chat, "_legacy_chat", AsyncMock(return_value="stream"))
    turn = SimpleNamespace(thread_id="conv_1")
    assert await pod_agent_chat.chat(turn, owner=saved) == "stream"
    assert SECRET not in (await _stored(saved)).model_dump_json()


async def test_an_app_without_the_chat_key_still_deletes_and_opening_the_chat_finishes(
    saved, monkeypatch
):
    with monkeypatch.context() as old_app:
        old_app.setattr("hushh_mcp.services.chat_key.request_has_chat_key", lambda _: False)
        assert (await _delete(saved, "t2-one"))["deleted_message_ids"] == ["t2-one"]
    reset_deleted_message_projections()  # The pod restarted before the chat was opened.
    assert await _find(saved, SECRET) == []
    assert not any(row.startswith("t2") for row in await _shown(saved))
    assert SECRET not in (await _stored(saved)).model_dump_json()


async def test_an_older_one_sided_delete_removes_only_the_words_the_owner_deleted(saved):
    await saved.log.append(
        CHAT_MESSAGE_DELETED_KIND,
        {
            "format": 1,
            "owner_id": "owner",
            "conversation_id": "conv_1",
            "message_id": "t2-one",
            "deleted_at": "2026-12-24T00:00:00+00:00",
        },
    )
    shown = await _shown(saved)
    assert "t2-user" in shown and "t2-one" not in shown
    stored = await _stored(saved)
    text = stored.model_dump_json()
    assert f"Plan my {SECRET} trip" in text  # Still on the owner's screen.
    assert f"Booked {SECRET}" not in text and f'"mail":"{SECRET}"' not in text
    revision = saved.sessions._revision(stored)
    await _shown(saved)
    assert saved.sessions._revision(await _stored(saved)) == revision  # Done once.


async def test_a_tool_result_saved_by_a_later_turn_leaves_with_its_call(saved):
    call = types.FunctionCall(id="ask-1", name="send_mail", args={"to": SECRET})
    reply = types.FunctionResponse(id="ask-1", name="send_mail", response={"ok": True})
    session = await _stored(saved)
    session.events += [
        _said("t9", "user", types.Part(text="Send it")),
        _said("t9", "one", types.Part(function_call=call)),
        _said("t10", "user", types.Part(function_response=reply)),
        _said("t10", "one", types.Part(text="Sent")),
    ]
    assert await saved.sessions.commit_complete_snapshot(session, create=False)
    receipt = await _delete(saved, "t9-user")
    assert receipt["deleted_invocation_ids"] == ["t10", "t9"]
    assert (await _stored(saved)).events[-1].id == "t8-one"


async def test_the_sealed_delete_record_keeps_ids_and_never_words(saved):
    await _delete(saved, "t2-user")
    [record] = [r for r in await saved.log.replay() if r["kind"] == CHAT_MESSAGE_DELETED_KIND]
    assert record["payload"]["format"] == 2
    assert record["payload"]["deleted_invocation_ids"] == ["t2"]
    assert SECRET not in json.dumps(record)


async def test_reused_call_id_does_not_link_independent_exchanges(saved):
    session = await _stored(saved)
    session.events.extend(
        [
            _said("t9", "user", types.Part(text="Independent lookup")),
            _said(
                "t9",
                "one",
                types.Part(
                    function_call=types.FunctionCall(name="search_mail", id="call-1", args={})
                ),
                suffix="-call",
            ),
            _said(
                "t9",
                "one",
                types.Part(
                    function_response=types.FunctionResponse(
                        name="search_mail", id="call-1", response={"ok": True}
                    )
                ),
                suffix="-response",
            ),
            _said("t9", "one", types.Part(text="Independent reply")),
        ]
    )
    assert await saved.sessions.commit_complete_snapshot(session, create=False)
    assert (await _delete(saved, "t2-user"))["deleted_invocation_ids"] == ["t2"]
    assert (await _stored(saved)).events[-1].id == "t9-one"


async def test_legacy_last_covered_reply_invalidates_digest(saved):
    from hushh_mcp.one_adk.chat_exchange_removal import without_deleted

    session = await _stored(saved)
    session.state[ROLLING_DIGEST_TURN_COUNT_KEY] = 2
    session.state[ROLLING_THREAD_DIGEST_STATE_KEY] = SECRET
    clean, _ = without_deleted(session, single_messages={"t2-one"})
    assert ROLLING_THREAD_DIGEST_STATE_KEY not in clean.state
    newer, _ = without_deleted(session, exchanges={"t3-user"})
    assert newer.state[ROLLING_THREAD_DIGEST_STATE_KEY] == SECRET


async def test_chat_tools_cannot_find_a_deferred_delete_before_reopen(saved, monkeypatch):
    from hushh_mcp.one_adk import pod_chat_tools as tools

    monkeypatch.setattr(pod_agent_chat, "_turn_running", lambda *_: True)
    monkeypatch.setattr(tools, "current_deletion_fence", AsyncMock(return_value=None))
    context = SimpleNamespace(
        state={tools.STATE_USER_ID: "owner", tools.STATE_EXECUTION_SURFACE: "typed_chat"}
    )
    access = tools.PodChatSessionAccess(
        owner_id="owner",
        sessions=saved.sessions,
        require_access=saved.require_access,
        log=saved.log,
    )
    with tools.pod_chat_session_scope(access):
        assert (await tools.search_chats("Question 3", context))["count"] == 1
        await _delete(saved, "t3-one")
        assert (await tools.search_chats("Question 3", context))["count"] == 0
        assert "Question 3" in (await _stored(saved)).model_dump_json()


async def test_new_delete_after_empty_fold_is_not_skipped(saved):
    from hushh_mcp.services.pod_chat_message_delete import finish_deletes

    assert not await finish_deletes(saved, app_name=ONE_APP_NAME, conversation_id="conv_1")
    # Emulate another writer. It cannot invalidate a reader's process-local flag.
    await tombstone_chat_message(
        saved.log, owner_id="owner", conversation_id="conv_1", message_id="t2-one"
    )
    assert await finish_deletes(saved, app_name=ONE_APP_NAME, conversation_id="conv_1")
    assert SECRET not in (await _stored(saved)).model_dump_json()
